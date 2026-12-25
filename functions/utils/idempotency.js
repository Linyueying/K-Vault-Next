// @ts-check
import { d1Unavailable, isD1Required } from './d1-authority.js';

/** @typedef {import('./d1-result.js').D1ChangeResult & {success?: boolean}} IdemD1Result */
/** @typedef {{bind: (...values: (string|number|null)[]) => IdemStatement, run: () => Promise<IdemD1Result>,
 *   first: <Row = Record<string, unknown>>() => Promise<Row|null>}} IdemStatement */
/** @typedef {{ DB?: { prepare: (sql: string) => IdemStatement }, KVAULT_REQUIRE_D1?: string,
 *   img_url?: {get: <Value = unknown>(key: string, options?: string|{type:'json'}) => Promise<Value|null>,
 *   put: (key: string, value: string, options: {expirationTtl: number}) => Promise<unknown>,
 *   delete: (key: string) => Promise<unknown>} }} IdempotencyEnv */
/** @typedef {{request_hash: string, state: string, status: number|null,
 *   response_json: string|null, updated_at: number, expires_at: number}} D1Snapshot */
/** @typedef {{requestHash?: string, state?: string, status?: number|null, body?: unknown,
 *   updatedAt?: number, expiresAt?: number}} KvSnapshot */
/** Missing/empty key or requestHash disables the operation before any write.
 * @typedef {{tokenId?: string, key?: string, requestHash?: string, now?: number}} BeginOptions */
/** @typedef {BeginOptions & {status?: number, body?: unknown, lease?: number|null}} CompleteOptions */
/** @typedef {Omit<BeginOptions, 'now'> & {lease?: number|null}} ReleaseOptions */
/** Only an acquired reservation carries a lease; only a replay carries a snapshot.
 * @typedef {{state:'acquired', backend:'d1'|'kv', lease:number} |
 *   {state:'disabled', backend:'none'} | {state:'conflict'|'processing', backend:'d1'|'kv'} |
 *   {state:'completed', backend:'d1'|'kv', status:number, body:unknown}} BeginResult */

export const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
export const PROCESSING_STALE_MS = 15 * 60 * 1000;

const TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;
const KV_KEY_PREFIX = 'idem:v2:sha256:';

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS api_idempotency (
    token_id TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    status INTEGER,
    response_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(token_id, idem_key)
  )
`;

function hasD1(env) {
  return Boolean(env?.DB && typeof env.DB.prepare === 'function');
}

function hasKv(env) {
  return Boolean(env?.img_url && typeof env.img_url.get === 'function');
}

function timestamp(value) {
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function kvStoreKey(tokenId, key) {
  return `${KV_KEY_PREFIX}${await sha256Hex(`${String(tokenId)}\0${String(key)}`)}`;
}

/** @param {{response_json?: string|null, body?: unknown, status?: number|null}} row
 * @param {'d1'|'kv'} backend
 * @returns {Extract<BeginResult, {state:'completed'}>} */
function completedResult(row, backend) {
  let body = null;
  try {
    body = typeof row.response_json === 'string' ? JSON.parse(row.response_json) : row.body;
  } catch {
    body = null;
  }
  return {
    state: 'completed',
    status: Number(row.status) || 200,
    body,
    backend,
  };
}

/** Ensure the standalone table exists; the migration remains the production source of truth.
 * @param {Pick<IdempotencyEnv,'DB'>} env
 * @returns {Promise<boolean>} */
export async function ensureSchema(env) {
  if (!hasD1(env)) return false;
  await env.DB.prepare(CREATE_TABLE_SQL).run();
  return true;
}

/** @param {IdempotencyEnv} env @param {string} tokenId @param {string} key @returns {Promise<D1Snapshot|null>} */
async function selectD1(env, tokenId, key) {
  return env.DB.prepare(`
    SELECT token_id, idem_key, request_hash, state, status, response_json,
           created_at, updated_at, expires_at
    FROM api_idempotency
    WHERE token_id = ? AND idem_key = ?
  `).bind(tokenId, key).first();
}

// An ambiguous change receipt cannot prove acquisition, completion, or
// release of an idempotency lease. D1's actual run() confirms success and
// the count of changed rows; only a confirmed zero is an atomic miss.
/** @param {IdemD1Result|null|undefined} result @returns {number} */
function confirmedChangeCount(result) {
  const changes = result?.meta?.changes;
  if (result?.success !== true || (changes !== 0 && changes !== 1)) throw d1Unavailable();
  return changes;
}

async function insertD1(env, tokenId, key, requestHash, now) {
  const result = await env.DB.prepare(`
    INSERT INTO api_idempotency (
      token_id, idem_key, request_hash, state, status, response_json,
      created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, 'processing', NULL, NULL, ?, ?, ?)
    ON CONFLICT(token_id, idem_key) DO NOTHING
  `).bind(tokenId, key, requestHash, now, now, now + TTL_MS).run();
  return confirmedChangeCount(result) === 1;
}

/** @param {IdempotencyEnv} env @param {string} tokenId @param {string} key @param {string} requestHash
 * @param {number} now @param {number} [staleAfter] @returns {Promise<BeginResult>} */
async function beginD1(env, tokenId, key, requestHash, now, staleAfter = PROCESSING_STALE_MS) {
  // Each retry follows a lost conditional takeover/delete, never a blind retry.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await insertD1(env, tokenId, key, requestHash, now)) {
      return { state: 'acquired', backend: 'd1', lease: now };
    }

    const row = await selectD1(env, tokenId, key);
    if (!row) continue;

    if (row.state === 'completed') {
      if (Number(row.expires_at) > now) {
        if (row.request_hash !== requestHash) {
          return { state: 'conflict', backend: 'd1' };
        }
        return completedResult(row, 'd1');
      }

      // Expired snapshots no longer reserve the key. Only one racer can delete it.
      const expired = await env.DB.prepare(`
        DELETE FROM api_idempotency
        WHERE token_id = ? AND idem_key = ? AND state = 'completed' AND expires_at <= ?
      `).bind(tokenId, key, now).run();
      confirmedChangeCount(expired);
      continue;
    }

    if (row.request_hash !== requestHash) {
      return { state: 'conflict', backend: 'd1' };
    }
    if (row.state !== 'processing') {
      return { state: 'processing', backend: 'd1' };
    }

    const updatedAt = Number(row.updated_at) || 0;
    if (now - updatedAt <= staleAfter) {
      return { state: 'processing', backend: 'd1' };
    }

    // updated_at doubles as the lease: a stale owner cannot complete/release a takeover.
    const lease = Math.max(now, updatedAt + 1);
    const takeover = await env.DB.prepare(`
      UPDATE api_idempotency
      SET request_hash = ?, state = 'processing', status = NULL, response_json = NULL,
          created_at = ?, updated_at = ?, expires_at = ?
      WHERE token_id = ? AND idem_key = ? AND request_hash = ?
        AND state = 'processing' AND updated_at = ?
    `).bind(
      requestHash, now, lease, now + TTL_MS,
      tokenId, key, requestHash, updatedAt
    ).run();
    if (confirmedChangeCount(takeover) === 1) {
      return { state: 'acquired', backend: 'd1', lease };
    }
  }

  return { state: 'processing', backend: 'd1' };
}

/** @param {IdempotencyEnv} env @param {string} storeKey @returns {Promise<KvSnapshot|null>} */
async function readKv(env, storeKey) {
  /** @type {KvSnapshot|string|null} */
  const value = await env.img_url.get(storeKey, { type: 'json' });
  if (!value) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

/** @param {IdempotencyEnv} env @param {string} tokenId @param {string} key @param {string} requestHash
 * @param {number} now @returns {Promise<BeginResult>} */
async function beginKv(env, tokenId, key, requestHash, now) {
  if (!hasKv(env)) return { state: 'disabled', backend: 'none' };
  try {
    const storeKey = await kvStoreKey(tokenId, key);
    const row = await readKv(env, storeKey);

    if (row?.state === 'completed' && Number(row.expiresAt) > now) {
      if (row.requestHash !== requestHash) return { state: 'conflict', backend: 'kv' };
      return completedResult(row, 'kv');
    }
    if (row && row.state !== 'completed' && row.requestHash !== requestHash) {
      return { state: 'conflict', backend: 'kv' };
    }
    if (row?.state === 'processing' && now - (Number(row.updatedAt) || 0) <= PROCESSING_STALE_MS) {
      return { state: 'processing', backend: 'kv' };
    }

    // KV has no conditional put. This path is intentionally best-effort only.
    const next = {
      requestHash,
      state: 'processing',
      status: null,
      body: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + TTL_MS,
    };
    await env.img_url.put(storeKey, JSON.stringify(next), { expirationTtl: IDEMPOTENCY_TTL_SECONDS });
    return { state: 'acquired', backend: 'kv', lease: now };
  } catch (error) {
    console.warn('idempotency KV begin failed:', error?.message || error);
    return { state: 'disabled', backend: 'none' };
  }
}

/**
 * Atomically acquire an idempotency key, or return its current conflict/replay state.
 * @param {IdempotencyEnv} env
 * @param {BeginOptions} [options]
 * @returns {Promise<BeginResult>}
 */
export async function begin(env, { tokenId = 'anon', key, requestHash, now } = {}) {
  if (!key || !requestHash) return { state: 'disabled', backend: 'none' };
  const at = timestamp(now);
  const normalizedToken = String(tokenId || 'anon');
  const normalizedKey = String(key);
  const normalizedHash = String(requestHash);

  if (hasD1(env)) {
    try {
      await ensureSchema(env);
      return await beginD1(env, normalizedToken, normalizedKey, normalizedHash, at);
    } catch (error) {
      console.warn('idempotency D1 begin failed:', error?.message || error);
      throw d1Unavailable();
    }
  }
  if (await isD1Required(env)) throw d1Unavailable();
  return beginKv(env, normalizedToken, normalizedKey, normalizedHash, at);
}

async function completeD1(env, tokenId, key, requestHash, status, body, lease, now) {
  const leaseClause = lease == null ? '' : ' AND updated_at = ?';
  const responseJson = JSON.stringify(body ?? null);
  const params = [
    status, responseJson, now, now + TTL_MS,
    tokenId, key, requestHash,
  ];
  if (lease != null) params.push(lease);
  const result = await env.DB.prepare(`
    UPDATE api_idempotency
    SET state = 'completed', status = ?, response_json = ?, updated_at = ?, expires_at = ?
    WHERE token_id = ? AND idem_key = ? AND request_hash = ? AND state = 'processing'${leaseClause}
  `).bind(...params).run();
  if (confirmedChangeCount(result) === 1) return { ok: true, state: 'completed', backend: 'd1' };

  const row = await selectD1(env, tokenId, key);
  // A completed row proves this call's exact receipt only if the stored
  // response matches. A stale owner cannot advertise a different result
  // simply because another owner has completed the same request hash.
  if (row?.state === 'completed' && row.request_hash === requestHash &&
      row.status === status && row.response_json === responseJson) {
    return { ok: true, state: 'completed', backend: 'd1' };
  }
  return {
    ok: false,
    state: row?.request_hash === requestHash ? row.state : 'conflict',
    backend: 'd1',
  };
}

async function completeKv(env, tokenId, key, requestHash, status, body, lease, now) {
  if (!hasKv(env)) return { ok: false, state: 'disabled', backend: 'none' };
  try {
    const storeKey = await kvStoreKey(tokenId, key);
    const row = await readKv(env, storeKey);
    if (row?.state === 'completed' && row.requestHash === requestHash) {
      return { ok: true, state: 'completed', backend: 'kv' };
    }
    if (!row || row.state !== 'processing' || row.requestHash !== requestHash) {
      return { ok: false, state: row?.requestHash === requestHash ? row.state : 'conflict', backend: 'kv' };
    }
    if (lease != null && Number(row.updatedAt) !== Number(lease)) {
      return { ok: false, state: 'processing', backend: 'kv' };
    }

    await env.img_url.put(storeKey, JSON.stringify({
      ...row,
      state: 'completed',
      status,
      body: body ?? null,
      updatedAt: now,
      expiresAt: now + TTL_MS,
    }), { expirationTtl: IDEMPOTENCY_TTL_SECONDS });
    return { ok: true, state: 'completed', backend: 'kv' };
  } catch (error) {
    console.warn('idempotency KV complete failed:', error?.message || error);
    return { ok: false, state: 'disabled', backend: 'none' };
  }
}

/** Save the exact successful response body for 24-hour replay.
 * @param {IdempotencyEnv} env
 * @param {CompleteOptions} [options]
 */
export async function complete(env, {
  tokenId = 'anon', key, requestHash, status = 200, body, lease, now,
} = {}) {
  if (!key || !requestHash) return { ok: false, state: 'disabled', backend: 'none' };
  const at = timestamp(now);
  const normalizedToken = String(tokenId || 'anon');
  const normalizedKey = String(key);
  const normalizedHash = String(requestHash);
  const normalizedStatus = Number(status) || 200;

  if (hasD1(env)) {
    try {
      await ensureSchema(env);
      return await completeD1(
        env, normalizedToken, normalizedKey, normalizedHash,
        normalizedStatus, body, lease, at
      );
    } catch (error) {
      console.warn('idempotency D1 complete failed:', error?.message || error);
      throw d1Unavailable();
    }
  }
  if (await isD1Required(env)) throw d1Unavailable();
  return completeKv(
    env, normalizedToken, normalizedKey, normalizedHash,
    normalizedStatus, body, lease, at
  );
}

async function releaseD1(env, tokenId, key, requestHash, lease) {
  const leaseClause = lease == null ? '' : ' AND updated_at = ?';
  const params = [tokenId, key, requestHash];
  if (lease != null) params.push(lease);
  const result = await env.DB.prepare(`
    DELETE FROM api_idempotency
    WHERE token_id = ? AND idem_key = ? AND request_hash = ?
      AND state = 'processing'${leaseClause}
  `).bind(...params).run();
  return { ok: confirmedChangeCount(result) === 1, state: 'released', backend: 'd1' };
}

async function releaseKv(env, tokenId, key, requestHash, lease) {
  if (!hasKv(env)) return { ok: false, state: 'disabled', backend: 'none' };
  try {
    const storeKey = await kvStoreKey(tokenId, key);
    const row = await readKv(env, storeKey);
    if (!row || row.state !== 'processing' || row.requestHash !== requestHash) {
      return { ok: false, state: row?.state || 'missing', backend: 'kv' };
    }
    if (lease != null && Number(row.updatedAt) !== Number(lease)) {
      return { ok: false, state: 'processing', backend: 'kv' };
    }
    await env.img_url.delete(storeKey);
    return { ok: true, state: 'released', backend: 'kv' };
  } catch (error) {
    console.warn('idempotency KV release failed:', error?.message || error);
    return { ok: false, state: 'disabled', backend: 'none' };
  }
}

/** Release only the caller's processing lease so a failed upload can be retried.
 * @param {IdempotencyEnv} env
 * @param {ReleaseOptions} [options]
 */
export async function release(env, { tokenId = 'anon', key, requestHash, lease } = {}) {
  if (!key || !requestHash) return { ok: false, state: 'disabled', backend: 'none' };
  const normalizedToken = String(tokenId || 'anon');
  const normalizedKey = String(key);
  const normalizedHash = String(requestHash);

  if (hasD1(env)) {
    try {
      await ensureSchema(env);
      return await releaseD1(env, normalizedToken, normalizedKey, normalizedHash, lease);
    } catch (error) {
      console.warn('idempotency D1 release failed:', error?.message || error);
      throw d1Unavailable();
    }
  }
  if (await isD1Required(env)) throw d1Unavailable();
  return releaseKv(env, normalizedToken, normalizedKey, normalizedHash, lease);
}
