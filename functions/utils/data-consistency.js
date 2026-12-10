// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { readD1Authority } from './d1-authority.js';
import { VALID_STORAGES } from './api-token.js';

/** @typedef {'records'|'sessions'|'parts'|'objects'} Scope */
/** @typedef {'complete'|'partial'|'not_checked'|'unavailable'} Coverage */
/** @typedef {{prepare: (sql: string) => ReadStatement}} ReadDatabase */
/** @typedef {{bind: (...args: (number|string|null)[]) => ReadStatement, first: () => Promise<any>, all: () => Promise<{results?: any[], success?: boolean}>}} ReadStatement */
/** @typedef {{key: string, etag: string, version: string, uploaded: Date, customMetadata?: Record<string,string>}} R2Summary */
/** @typedef {{head?: (key: string) => Promise<R2Summary|null>, list?: (options: {prefix: string, limit: number, include: string[], cursor?: string}) => Promise<{objects: R2Summary[], truncated: boolean, cursor?: string}>}} R2Read */
/** @typedef {{DB?: ReadDatabase, img_url?: {get: (key: string, type: string) => Promise<unknown>, getWithMetadata?: (key: string, type: string) => Promise<{value: ReadableStream|null, metadata?: unknown}>}, R2_BUCKET?: R2Read}} Bindings */
/** @typedef {{kind: string, locator: string}} Example */
/** @typedef {{scope: Scope, coverage: Coverage, scanned: number, notChecked: number, findings: Record<string, number>, examples: Example[], next: string|null, reason?: string}} Check */

const PAGE = 12;
const OBJECT_PAGE = 6;
const EXAMPLES = 8;
// A long grace period and a narrow producer fingerprint exclude normal in-flight publication.
// Multipart receipts, Collect, AirDrop, move objects and arbitrary bucket objects are not inventoried.
const MIN_AGE = 3 * 24 * 60 * 60 * 1000;
const STORAGE_TYPES = new Set([...VALID_STORAGES, 'kv']);
const SCOPES = /** @type {const} */ (['records', 'sessions', 'parts', 'objects']);

/**
 * Only continuation tokens returned by the same selector are reusable. The
 * provider cursor is opaque and is never treated as a bucket name or object key.
 * @param {URLSearchParams} query
 * @returns {{scope: Scope|'all', after: string}|null}
 */
export function parseConsistencyQuery(query) {
  const scope = query.get('scope') ?? 'all';
  const after = query.get('after') ?? '';
  if (scope === 'all') return after ? null : { scope, after };
  const known = SCOPES.find(value => value === scope);
  if (!known) return null;
  if (after) {
    if (known === 'objects') {
      if (!/^[A-Za-z0-9+_=/.-]{1,4096}$/.test(after)) return null;
    } else if (!/^\d{1,16}$/.test(after) || !Number.isSafeInteger(Number(after))) return null;
  }
  return { scope: known, after };
}

/**
 * @param {Scope} scope
 * @returns {Check}
 */
function newCheck(scope) {
  return { scope, coverage: 'complete', scanned: 0, notChecked: 0, findings: {}, examples: [], next: null };
}

/**
 * @param {Check} check
 * @param {Coverage} coverage
 * @param {string} reason
 * @returns {Check}
 */
function incomplete(check, coverage, reason) {
  check.coverage = coverage;
  check.reason = reason;
  return check;
}

/**
 * @param {Check} check
 * @param {string} kind
 * @param {string} identity
 */
async function note(check, kind, identity) {
  check.findings[kind] = (check.findings[kind] || 0) + 1;
  if (check.examples.length === EXAMPLES) return;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const locator = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  check.examples.push({ kind, locator });
}

/**
 * Do not invoke the normal lazy schema upgrader on this diagnostic.
 * @param {Bindings} env
 * @returns {Promise<{db: ReadDatabase}|{reason: string}>}
 */
async function authoritativeDb(env) {
  if (!env.DB?.prepare) return { reason: 'd1_not_bound' };
  try {
    const authority = await readD1Authority(env);
    if (!authority?.databaseId) return { reason: 'd1_not_authoritative' };
    const row = await env.DB.prepare(
      'SELECT database_id, ready_at FROM deployment_d1_upgrade WHERE singleton = 1'
    ).first();
    if (row?.database_id !== authority.databaseId) return { reason: 'd1_binding_mismatch' };
    return row.ready_at > 0 ? { db: env.DB } : { reason: 'd1_not_authoritative' };
  } catch {
    return { reason: 'd1_read_failed' };
  }
}

/** @param {ReadStatement} statement */
async function rows(statement) {
  const result = await statement.all();
  if (!Array.isArray(result?.results) || result.success === false) throw new Error('diagnostic query failed');
  return result.results;
}

/**
 * Rowid paging bounds SQL reads even when issues are rare. This is a live
 * scan, not a cross-request snapshot. Only the current R2 binding is probed.
 * @param {ReadDatabase} db
 * @param {R2Read|undefined} bucket
 * @param {number} after
 * @param {number} now
 * @param {Check} check
 */
async function scanRecords(db, bucket, after, now, check) {
  const batch = await rows(db.prepare(`SELECT rowid AS seq, id, storage, storage_key, uploaded_at, updated_at,
    file_size, is_folder, purge_started, trashed_at, length(trim(file_name)) AS has_name,
    CASE WHEN storage_extra IS NULL OR json_valid(storage_extra) THEN 1 ELSE 0 END AS metadata_valid
    FROM files WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, PAGE + 1));
  for (const row of batch.slice(0, PAGE)) {
    check.scanned++;
    if (row.is_folder === 1 || row.purge_started === 2) continue;
    if (!row.has_name || !row.metadata_valid || !STORAGE_TYPES.has(row.storage) ||
        !Number.isSafeInteger(row.file_size) || row.file_size < 0 ||
        !Number.isSafeInteger(row.uploaded_at) || row.uploaded_at <= 0) {
      await note(check, 'abnormal_file_record', row.id);
    }
    if (row.storage !== 'r2') {
      check.notChecked++;
      continue;
    }
    if (typeof row.storage_key !== 'string' || !row.storage_key.trim()) {
      await note(check, 'missing_r2_object_key', row.id);
      continue;
    }
    // An in-flight purge or recent upload/move can intentionally have a brief gap.
    if (!bucket?.head || row.purge_started !== 0 ||
        Math.max(row.uploaded_at, row.updated_at || 0, row.trashed_at || 0) > now - MIN_AGE) {
      check.notChecked++;
      continue;
    }
    try {
      const object = await bucket.head(row.storage_key);
      if (object === null) {
        const stillIndexed = await db.prepare(`SELECT 1 FROM files
          WHERE rowid = ? AND id = ? AND storage = 'r2' AND storage_key = ?
          AND is_folder = 0 AND purge_started = 0 AND updated_at IS ? AND trashed_at IS ?`
        ).bind(row.seq, row.id, row.storage_key, row.updated_at, row.trashed_at).first();
        if (stillIndexed) await note(check, 'indexed_r2_object_missing', row.id);
        else check.notChecked++;
      }
    } catch {
      check.notChecked++;
    }
  }
  if (batch.length > PAGE) check.next = String(batch[PAGE - 1].seq);
  if (check.next || check.notChecked) incomplete(check, 'partial', 'bounded_or_unverified');
}

/**
 * Expired non-terminal D1 sessions and expired D1 part records are separate:
 * many parts may belong to one upload. Retention does not itself imply loss.
 * @param {ReadDatabase} db
 * @param {number} after
 * @param {number} now
 * @param {Check} check
 */
async function scanExpiry(db, after, now, check) {
  const sessions = check.scope === 'sessions';
  const sql = sessions
    ? 'SELECT rowid AS seq, upload_id, expires_at, phase FROM staged_upload_sessions WHERE rowid > ? ORDER BY rowid LIMIT ?'
    : 'SELECT rowid AS seq, upload_id, expires_at, chunk_index FROM upload_parts WHERE rowid > ? ORDER BY rowid LIMIT ?';
  const batch = await rows(db.prepare(sql).bind(after, PAGE + 1));
  for (const row of batch.slice(0, PAGE)) {
    check.scanned++;
    if ((sessions && (row.phase === 'done' || row.phase === 'canceled')) || row.expires_at == null) continue;
    if (!Number.isSafeInteger(row.expires_at) || row.expires_at <= 0) {
      await note(check, 'abnormal_expiry', sessions ? row.upload_id : `${row.upload_id}:${row.chunk_index}`);
    } else if (row.expires_at <= Math.floor(now / 1000)) {
      await note(check, sessions ? 'expired_active_session' : 'expired_part',
        sessions ? row.upload_id : `${row.upload_id}:${row.chunk_index}`);
    }
  }
  if (batch.length > PAGE) {
    check.next = String(batch[PAGE - 1].seq);
    incomplete(check, 'partial', 'bounded_or_unverified');
  }
}

/**
 * Only root R2 keys from a recognised direct writer qualify. Existence plus
 * no reference in D1, an R2 move, or either known KV file-key shape is a
 * point-in-time mismatch, not proof of deletion safety (KV is eventually consistent).
 * @param {Bindings} env
 * @param {ReadDatabase} db
 * @param {string} after
 * @param {number} now
 * @param {Check} check
 */
async function scanObjects(env, db, after, now, check) {
  const bucket = env.R2_BUCKET;
  const kv = env.img_url;
  if (!bucket?.list || !bucket.head) return incomplete(check, 'not_checked', 'r2_not_bound');
  if (!kv?.getWithMetadata) return incomplete(check, 'not_checked', 'legacy_index_unavailable');
  const page = await bucket.list({ prefix: 'r2_', limit: OBJECT_PAGE, include: ['customMetadata'], ...(after ? { cursor: after } : {}) });
  if (!Array.isArray(page?.objects) || page.objects.length > OBJECT_PAGE || (page.truncated && (!page.cursor || page.cursor === after))) {
    return incomplete(check, 'unavailable', 'r2_read_failed');
  }
  for (const object of page.objects) {
    check.scanned++;
    const key = object.key;
    const metadata = object.customMetadata;
    const written = Number(metadata?.uploadTime);
    if (!/^r2_\d{13}_[a-z0-9]{1,6}\.[a-z0-9]+$/.test(key) || !metadata?.fileName ||
        metadata.uploadId || !Number.isSafeInteger(written) || written <= 0 || written > now - MIN_AGE ||
        !(object.uploaded?.getTime() <= now - MIN_AGE)) {
      check.notChecked++;
      continue;
    }
    try {
      const references = () => db.prepare(`SELECT 1 FROM files
          WHERE storage = 'r2' AND storage_key = ? AND is_folder = 0 AND purge_started < 2
          UNION ALL SELECT 1 FROM file_r2_moves WHERE object_key = ? LIMIT 1`).bind(key, key).first();
      if (await references()) continue;
      let legacyRecord = false;
      for (const lookup of ['r2:' + key, key]) {
        const result = await kv.getWithMetadata(lookup, 'stream');
        if (result.value) await result.value.cancel();
        if (result.value != null || result.metadata != null) {
          legacyRecord = true;
          break;
        }
      }
      if (legacyRecord) continue;
      const current = await bucket.head(key);
      if (!current || !current.version || current.version !== object.version || current.etag !== object.etag) {
        check.notChecked++;
        continue;
      }
      if (!await references()) await note(check, 'unreferenced_r2_object', key);
    } catch {
      check.notChecked++;
    }
  }
  if (page.truncated) check.next = page.cursor;
  if (check.next || check.notChecked) incomplete(check, 'partial', 'bounded_or_unverified');
  return check;
}

/**
 * Report-only; no migration, repair, body retrieval, or namespace-wide scan.
 * @param {Bindings} env
 * @param {{scope: Scope|'all', after: string}} options
 * @returns {Promise<{checkedAt: number, checks: Check[]}>}
 */
export async function readDataConsistency(env, options) {
  const now = Date.now();
  const source = await authoritativeDb(env);
  const scopes = options.scope === 'all' ? SCOPES : [options.scope];
  const checks = await Promise.all(scopes.map(async scope => {
    const check = newCheck(scope);
    if (!('db' in source)) {
      return incomplete(check, source.reason === 'd1_read_failed' ? 'unavailable' : 'not_checked', source.reason);
    }
    try {
      if (scope === 'objects') await scanObjects(env, source.db, options.after, now, check);
      else if (scope === 'records') await scanRecords(source.db, env.R2_BUCKET, Number(options.after), now, check);
      else await scanExpiry(source.db, Number(options.after), now, check);
    } catch {
      incomplete(check, 'unavailable', scope === 'objects' ? 'r2_read_failed' : 'd1_read_failed');
    }
    return check;
  }));
  let d1ReadFailed = false;
  for (const check of checks) {
    if (check.reason === 'd1_read_failed') d1ReadFailed = true;
    if (Object.keys(check.findings).length) emitOperationalEvent('consistency_anomaly', check.scope);
  }
  if (d1ReadFailed) emitOperationalEvent('d1_unavailable', 'consistency');
  return { checkedAt: now, checks };
}
