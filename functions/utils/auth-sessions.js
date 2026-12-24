// @ts-check
import { ensureAuthSchema } from './schema.js';
import { getSessionConfig, DEFAULT_SESSION_REMEMBER_HOURS } from './runtime-config.js';

/** @typedef {import('./core-contracts.js').SessionMethod} SessionMethod */
/** @typedef {string|number|null} AuthSqlValue */
/** @typedef {{meta: {changes: number}}} AuthDbWriteResult */
/**
 * Minimal D1 adapter used by the auth owners. Query rows are unknown at the
 * binding boundary and the SQL projection owns each assertion below.
 * @typedef {{
 *   bind: (...args: AuthSqlValue[]) => AuthStatement,
 *   first: () => Promise<unknown>,
 *   all: () => Promise<{results: unknown[]}>,
 *   run: () => Promise<AuthDbWriteResult>
 * }} AuthStatement
 */
/** @typedef {{prepare: (sql: string) => AuthStatement, batch: (statements: AuthStatement[]) => Promise<AuthDbWriteResult[]>}} AuthDatabase */
/**
 * @typedef {{
 *   get: (key: string, options: {type: 'json'}) => Promise<unknown>,
 *   put: (key: string, value: string, options: {expirationTtl: number}) => Promise<unknown>,
 *   delete: (key: string) => Promise<unknown>
 * }} AuthKvBinding
 */
/**
 * @typedef {{
 *   BASIC_USER?: string,
 *   BASIC_PASS?: string,
 *   CF_PAGES_URL?: string,
 *   PREVIEW_DEPLOYMENT_PUBLIC?: string,
 *   DISABLE_RATE_LIMIT?: string,
 *   DB?: AuthDatabase,
 *   img_url?: AuthKvBinding
 * }} AuthEnv
 */
/** @typedef {AuthEnv & ({DB: AuthDatabase} | {img_url: AuthKvBinding})} SessionIssueEnv */
/** @typedef {{method?: Extract<SessionMethod, 'password'>, passkeyId?: null} | {method: Extract<SessionMethod, 'passkey'>, passkeyId: string}} SessionCredential */
/** @typedef {SessionCredential & {remember?: boolean, durationMs?: number|null}} SessionIssueOptions */
/** @typedef {{durationMs: number, maxAge: number|null}} SessionPolicy */
/** @typedef {{user: string, createdAt: number, expiresAt: number, method?: string}} KvSession */
/**
 * The persisted method remains a string: historical data isn't a newly
 * issued SessionMethod. SQL always supplies the additional D1 fields.
 * @typedef {KvSession & {id: string, method: string, passkeyId: string|null, lastSeenAt: number, credentialTag: string}} D1Session
 */
/** @typedef {KvSession & {id?: never, passkeyId?: never, credentialTag?: never}} LegacySession */
/** @typedef {D1Session|LegacySession} VerifiedSession */
/** @typedef {{user: string, credentialTag: string, sessionId: string}} SessionActor */
/** @typedef {{id: string, method: string, userAgent: string, createdAt: number, lastSeenAt: number, expiresAt: number}} DeviceRow */
/** @typedef {DeviceRow & {current: boolean}} SessionDevice */

export const SESSION_DURATION = DEFAULT_SESSION_REMEMBER_HOURS * 60 * 60 * 1000;
export const EPHEMERAL_SESSION_DURATION = 12 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const tokenPattern = /^[a-f0-9]{64}$/;

/** @param {ArrayBuffer|Uint8Array} buffer @returns {string} */
function hex(buffer) {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @returns {string} A random, unpersisted session token. */
export function generateSessionToken() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

/** @param {AuthEnv} env @returns {env is AuthEnv & {DB: AuthDatabase}} */
export function hasSessionDatabase(env) {
  return typeof env.DB?.prepare === 'function';
}

/** @param {AuthEnv} env @param {{remember?: boolean}} [options] @returns {Promise<SessionPolicy>} */
export async function resolveSessionPolicy(env, { remember = true } = {}) {
  // This runtime-config group has already normalized the configured hours.
  const cfg = /** @type {{rememberHours: number}} */ (await getSessionConfig(env));
  const rememberMs = cfg.rememberHours * 60 * 60 * 1000;
  if (remember === false) {
    const durationMs = Math.min(rememberMs, EPHEMERAL_SESSION_DURATION);
    return { durationMs, maxAge: null };
  }
  return { durationMs: rememberMs, maxAge: Math.floor(rememberMs / 1000) };
}

/** @param {AuthEnv} env @returns {Promise<AuthDatabase>} */
async function sessionDatabase(env) {
  if (!await ensureAuthSchema(env)) throw new Error('Session schema unavailable');
  // These operations use the primary binding directly, without replica bookmarks.
  return /** @type {AuthDatabase} */ (env.DB);
}

/** @param {string} token @param {AuthEnv} env @returns {Promise<string>} */
async function tokenDigest(token, env) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(env.BASIC_PASS || ''), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return hex(await crypto.subtle.sign('HMAC', key,
    encoder.encode(JSON.stringify(['k-vault-session', env.BASIC_USER, token]))));
}

// The account tag lets sessions from an earlier password be pruned on login.
// Stretch it only for issuance, outside the per-request lookup path.
/** @param {AuthEnv} env @returns {Promise<string>} */
async function credentialTag(env) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.BASIC_PASS), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 100_000,
    salt: encoder.encode(JSON.stringify(['k-vault-session-account', env.BASIC_USER])),
  }, key, 256));
}

/**
 * @param {string} user
 * @param {SessionIssueEnv} env
 * @param {Request|null|undefined} request
 * @param {SessionIssueOptions} [options]
 * @returns {Promise<string|null>} The token, or null if the D1 insert did not take effect.
 */
export async function createSession(user, env, request, { method = 'password', passkeyId = null, remember = true, durationMs = null } = {}) {
  if (user !== env.BASIC_USER || !env.BASIC_PASS) throw new Error('Invalid session account');

  if (method === 'passkey' && (!passkeyId || !hasSessionDatabase(env))) {
    throw new Error('Passkey sessions require an active credential');
  }

  const ttlMs = (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 60_000)
    ? Math.round(durationMs)
    : (await resolveSessionPolicy(env, { remember })).durationMs;

  const token = generateSessionToken();
  const digest = await tokenDigest(token, env);
  const now = Date.now();
  const expiresAt = now + ttlMs;

  if (!hasSessionDatabase(env)) {
    await env.img_url.put(`session:v2:${digest}`, JSON.stringify({ user, createdAt: now, expiresAt, method }), {
      expirationTtl: Math.max(60, Math.floor(ttlMs / 1000)),
    });
    return token;
  }

  const db = await sessionDatabase(env);
  const tag = await credentialTag(env);
  const agent = (request?.headers.get('User-Agent') || '').slice(0, 512);
  const [, , created] = await db.batch([
    db.prepare(`DELETE FROM auth_sessions
      WHERE id IN (SELECT id FROM auth_sessions WHERE expires_at <= ? LIMIT 100)`).bind(now),
    db.prepare(`DELETE FROM auth_sessions WHERE username = ? AND credential_tag <> ?`).bind(user, tag),
    db.prepare(`INSERT INTO auth_sessions
      (id, token_digest, username, credential_tag, auth_method, user_agent, created_at, last_seen_at, expires_at, passkey_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? IS NULL OR EXISTS (
        SELECT 1 FROM auth_passkeys WHERE id = ? AND username = ? AND revoked_at IS NULL
      )`).bind(crypto.randomUUID(), digest, user, tag, method, agent, now, now, expiresAt,
        passkeyId, passkeyId, passkeyId, user),
  ]);
  return created.meta.changes === 1 ? token : null;
}

/**
 * @param {string} token
 * @param {AuthEnv} env
 * @param {{readOnly?: boolean}} [options]
 * @returns {Promise<VerifiedSession|null>}
 */
export async function verifySession(token, env, { readOnly = false } = {}) {
  if (!tokenPattern.test(token) || !env.BASIC_USER || !env.BASIC_PASS) return null;
  const now = Date.now();
  const digest = await tokenDigest(token, env);
  if (!hasSessionDatabase(env)) {
    const session = /** @type {LegacySession|null|undefined} */ (await env.img_url?.get(`session:v2:${digest}`, { type: 'json' }));
    return session?.user === env.BASIC_USER && session.expiresAt > now ? session : null;
  }

  const db = readOnly ? env.DB : await sessionDatabase(env);
  // 只读校验：不再周期性 UPDATE last_seen_at，减少 D1 写入额度消耗。
  return /** @type {D1Session|null} */ (await db.prepare(`SELECT id, username AS user, auth_method AS method, passkey_id AS passkeyId,
    created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt, credential_tag AS credentialTag
    FROM auth_sessions WHERE token_digest = ? AND username = ? AND expires_at > ?`)
    .bind(digest, env.BASIC_USER, now).first()) || null;
}

/** @param {string} token @param {AuthEnv} env @returns {Promise<void>} */
export async function deleteSession(token, env) {
  if (!tokenPattern.test(token) || !env.BASIC_USER || !env.BASIC_PASS) return;
  const digest = await tokenDigest(token, env);
  if (hasSessionDatabase(env)) {
    const db = await sessionDatabase(env);
    await db.prepare('DELETE FROM auth_sessions WHERE token_digest = ?').bind(digest).run();
  } else {
    await env.img_url?.delete(`session:v2:${digest}`);
  }
}

/** @param {AuthEnv} env @param {SessionActor} auth @returns {Promise<SessionDevice[]>} */
export async function listSessions(env, auth) {
  const db = await sessionDatabase(env);
  const { results } = /** @type {{results: DeviceRow[]}} */ (await db.prepare(`SELECT id, auth_method AS method, user_agent AS userAgent,
    created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt
    FROM auth_sessions WHERE username = ? AND credential_tag = ? AND expires_at > ?
    ORDER BY last_seen_at DESC, id`).bind(auth.user, auth.credentialTag, Date.now()).all());
  return results.map(row => ({ ...row, current: row.id === auth.sessionId }));
}

/** @param {AuthEnv} env @param {SessionActor} auth @param {string|null} id @returns {Promise<number>} */
export async function revokeSessions(env, auth, id) {
  const db = await sessionDatabase(env);
  const result = await db.prepare(`DELETE FROM auth_sessions
    WHERE username = ? AND credential_tag = ? AND id ${id ? '=' : '<>'} ?
      AND EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?)`)
    .bind(auth.user, auth.credentialTag, id || auth.sessionId, auth.sessionId, Date.now()).run();
  return result.meta.changes;
}
