// @ts-check
import { validAuthOrigin } from './auth-request.js';
import { ensureAuthSchema } from './schema.js';
import { requireAuthD1Identity } from './auth-d1-identity.js';
import { generateSessionToken, hasSessionDatabase } from './auth-sessions.js';

/** @typedef {import('./auth-sessions.js').AuthDatabase} AuthDatabase */
/** @typedef {import('./auth-sessions.js').AuthEnv} AuthEnv */
/** @typedef {import('./core-contracts.js').PasskeyErrorCode|'SESSION_REQUIRED'} PasskeyStoreErrorCode */
/** @typedef {{origin: string, rpID: string, user: string}} PasskeySite */
/** @typedef {'login'|'register'|'step'|'grant'} PasskeyPurpose */
/** @typedef {{purpose: PasskeyPurpose, sessionId?: string, target?: string}} PasskeyTransactionScope */
/** @typedef {PasskeyTransactionScope & {challenge?: string, passkeyId?: string|null}} PasskeyIssueOptions */
/** @typedef {PasskeyTransactionScope & {token: unknown}} PasskeyConsumeOptions */
/** @typedef {{challenge: string}} ConsumedPasskeyTransaction */
/** @typedef {{id: string, label: string, createdAt: number, lastUsedAt: number|null}} PasskeySummary */
/** @typedef {{publicKey: string, counter: number}} StoredPasskey */
/** @typedef {{id: string, publicKey: Iterable<number>, counter: number}} NewPasskey */

const encoder = new TextEncoder();
const TRANSACTION_TTL = 5 * 60_000;
const GRANT_TTL = 2 * 60_000;
const secretPattern = /^[a-f0-9]{64}$/;
export const credentialIdPattern = /^[A-Za-z0-9_-]{1,1366}$/;

/**
 * @param {number} status
 * @param {PasskeyStoreErrorCode} code
 * @param {string} message
 * @returns {Error & {status: number, code: PasskeyStoreErrorCode}}
 */
export function passkeyError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/** @param {Request} request @param {AuthEnv} env @returns {PasskeySite|null} */
export function passkeySite(request, env) {
  if (!env.BASIC_USER || !env.BASIC_PASS || !hasSessionDatabase(env)) return null;
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) return null;
  return { origin: url.origin, rpID: url.hostname, user: env.BASIC_USER };
}

/** @param {Request} request @param {string} origin @returns {void} */
export function requirePasskeyOrigin(request, origin) {
  if (!validAuthOrigin(request, origin)) {
    throw passkeyError(403, 'PASSKEY_ORIGIN', '请求来源无效。');
  }
}

/** @param {AuthEnv} env @returns {Promise<AuthDatabase>} */
export async function passkeyDb(env) {
  try { await requireAuthD1Identity(env); }
  catch { throw passkeyError(503, 'PASSKEY_UNAVAILABLE', 'Passkey 服务暂不可用。'); }
  if (!await ensureAuthSchema(env)) throw passkeyError(503, 'PASSKEY_UNAVAILABLE', 'Passkey 服务暂不可用。');
  return /** @type {AuthDatabase} */ (env.DB);
}

/** @param {Iterable<number>} bytes @returns {string} */
export function toBase64url(bytes) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** @param {string} value @returns {Uint8Array} */
export function fromBase64url(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

/** @param {string} value @returns {Promise<string>} */
async function digest(value) {
  return toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

/** @param {PasskeySite} site @returns {Promise<Uint8Array>} */
export async function passkeyUserHandle(site) {
  return fromBase64url(await digest(JSON.stringify(['K-Vault-Next WebAuthn', site.rpID, site.user])));
}

/** @param {AuthDatabase} db @param {PasskeySite} site @param {PasskeyIssueOptions} options @returns {Promise<string>} */
export async function issuePasskeyTransaction(db, site, { purpose, sessionId = '', target = '', challenge = '', passkeyId = null }) {
  const token = generateSessionToken();
  const key = await digest(token);
  const now = Date.now();
  const expiry = now + (purpose === 'grant' ? GRANT_TTL : TRANSACTION_TTL);
  const insert = db.prepare(`INSERT INTO auth_passkey_transactions
    (digest, purpose, username, origin, session_id, target, challenge, passkey_id, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (? = '' OR EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM auth_passkeys WHERE id = ? AND revoked_at IS NULL))`)
    .bind(key, purpose, site.user, site.origin, sessionId, target, challenge, passkeyId, expiry,
      sessionId, sessionId, now, passkeyId, passkeyId);
  const [, result] = await db.batch([
    db.prepare(`DELETE FROM auth_passkey_transactions WHERE digest IN (
      SELECT digest FROM auth_passkey_transactions WHERE expires_at <= ? LIMIT 50
    )`).bind(now),
    insert,
  ]);
  if (result.meta.changes !== 1) throw passkeyError(403, 'PASSKEY_REAUTH', '会话或凭据已失效。');
  return token;
}

/** @param {AuthDatabase} db @param {PasskeySite} site @param {PasskeyConsumeOptions} options @returns {Promise<ConsumedPasskeyTransaction|null>} */
export async function consumePasskeyTransaction(db, site, { token, purpose, sessionId = '', target = '' }) {
  if (typeof token !== 'string' || !secretPattern.test(token)) return null;
  const now = Date.now();
  // DELETE RETURNING makes challenge/grant consumption atomic across isolates.
  return /** @type {Promise<ConsumedPasskeyTransaction|null>} */ (db.prepare(`DELETE FROM auth_passkey_transactions
    WHERE digest = ? AND purpose = ? AND username = ? AND origin = ?
      AND session_id = ? AND target = ? AND expires_at > ?
      AND (session_id = '' OR EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?))
      AND (passkey_id IS NULL OR EXISTS (
        SELECT 1 FROM auth_passkeys WHERE id = auth_passkey_transactions.passkey_id AND revoked_at IS NULL
      ))
    RETURNING challenge`).bind(await digest(token), purpose, site.user, site.origin,
      sessionId, target, now, sessionId, now).first());
}

/** @param {AuthDatabase} db @param {PasskeySite} site @returns {Promise<{results: PasskeySummary[]}>} */
export function activePasskeys(db, site) {
  return /** @type {Promise<{results: PasskeySummary[]}>} */ (db.prepare(`SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt
    FROM auth_passkeys WHERE username = ? AND rp_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC`).bind(site.user, site.rpID).all());
}

/** @param {AuthDatabase} db @param {PasskeySite} site @param {string} id @returns {Promise<StoredPasskey|null>} */
export function findPasskey(db, site, id) {
  return /** @type {Promise<StoredPasskey|null>} */ (db.prepare(`SELECT public_key AS publicKey, counter FROM auth_passkeys
    WHERE id = ? AND username = ? AND rp_id = ? AND revoked_at IS NULL`).bind(id, site.user, site.rpID).first());
}

/**
 * @param {AuthDatabase} db
 * @param {PasskeySite} site
 * @param {string} sessionId
 * @param {NewPasskey} credential
 * @param {string} label
 * @returns {Promise<boolean>}
 */
export async function savePasskey(db, site, sessionId, credential, label) {
  const now = Date.now();
  const result = await db.prepare(`INSERT INTO auth_passkeys
    (id, username, rp_id, public_key, counter, label, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?)
      AND (SELECT COUNT(*) FROM auth_passkeys WHERE username = ? AND rp_id = ? AND revoked_at IS NULL) < 20
    ON CONFLICT(id) DO NOTHING`).bind(credential.id, site.user, site.rpID, toBase64url(credential.publicKey),
    credential.counter, label, now, sessionId, now, site.user, site.rpID).run();
  return result.meta.changes === 1;
}

/**
 * @param {AuthDatabase} db
 * @param {string} id
 * @param {number} previousCounter
 * @param {number} nextCounter
 * @returns {Promise<boolean>}
 */
export async function recordPasskeyUse(db, id, previousCounter, nextCounter) {
  const result = await db.prepare(`UPDATE auth_passkeys SET counter = ?, last_used_at = ?
    WHERE id = ? AND counter = ? AND revoked_at IS NULL`).bind(nextCounter, Date.now(), id, previousCounter).run();
  return result.meta.changes === 1;
}

/** @param {AuthDatabase} db @param {PasskeySite} site @param {string} sessionId @param {string} id @returns {Promise<boolean>} */
export async function revokePasskey(db, site, sessionId, id) {
  const now = Date.now();
  // D1's change count can include the sessions deleted by the trigger.
  const result = await db.prepare(`UPDATE auth_passkeys SET revoked_at = ?
    WHERE id = ? AND username = ? AND rp_id = ? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?)
    RETURNING id`).bind(now, id, site.user, site.rpID, sessionId, now).first();
  return Boolean(result);
}
