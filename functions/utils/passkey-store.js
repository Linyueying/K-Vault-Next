import { ensureSchema } from './schema.js';
import { generateSessionToken, hasSessionDatabase } from './auth-sessions.js';

const encoder = new TextEncoder();
const TRANSACTION_TTL = 5 * 60_000;
const GRANT_TTL = 2 * 60_000;
const secretPattern = /^[a-f0-9]{64}$/;
export const credentialIdPattern = /^[A-Za-z0-9_-]{1,1366}$/;

export function passkeyError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function passkeySite(request, env) {
  if (!env.BASIC_USER || !env.BASIC_PASS || !hasSessionDatabase(env)) return null;
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) return null;
  return { origin: url.origin, rpID: url.hostname, user: env.BASIC_USER };
}

export function requirePasskeyOrigin(request, origin) {
  if (request.headers.get('Origin') !== origin ||
      ['cross-site', 'same-site'].includes(request.headers.get('Sec-Fetch-Site'))) {
    throw passkeyError(403, 'PASSKEY_ORIGIN', '请求来源无效。');
  }
}

export async function passkeyDb(env) {
  if (!(await ensureSchema(env)).ok) throw passkeyError(503, 'PASSKEY_UNAVAILABLE', 'Passkey 服务暂不可用。');
  return env.DB;
}

export function toBase64url(bytes) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

async function digest(value) {
  return toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

export async function passkeyUserHandle(site) {
  return fromBase64url(await digest(JSON.stringify(['K-Vault-Next WebAuthn', site.rpID, site.user])));
}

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

export async function consumePasskeyTransaction(db, site, { token, purpose, sessionId = '', target = '' }) {
  if (typeof token !== 'string' || !secretPattern.test(token)) return null;
  const now = Date.now();
  // DELETE RETURNING makes challenge/grant consumption atomic across isolates.
  return db.prepare(`DELETE FROM auth_passkey_transactions
    WHERE digest = ? AND purpose = ? AND username = ? AND origin = ?
      AND session_id = ? AND target = ? AND expires_at > ?
      AND (session_id = '' OR EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?))
      AND (passkey_id IS NULL OR EXISTS (
        SELECT 1 FROM auth_passkeys WHERE id = auth_passkey_transactions.passkey_id AND revoked_at IS NULL
      ))
    RETURNING challenge`).bind(await digest(token), purpose, site.user, site.origin,
      sessionId, target, now, sessionId, now).first();
}

export function activePasskeys(db, site) {
  return db.prepare(`SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt
    FROM auth_passkeys WHERE username = ? AND rp_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC`).bind(site.user, site.rpID).all();
}

export function findPasskey(db, site, id) {
  return db.prepare(`SELECT public_key AS publicKey, counter FROM auth_passkeys
    WHERE id = ? AND username = ? AND rp_id = ? AND revoked_at IS NULL`).bind(id, site.user, site.rpID).first();
}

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

export async function recordPasskeyUse(db, id, previousCounter, nextCounter) {
  const result = await db.prepare(`UPDATE auth_passkeys SET counter = ?, last_used_at = ?
    WHERE id = ? AND counter = ? AND revoked_at IS NULL`).bind(nextCounter, Date.now(), id, previousCounter).run();
  return result.meta.changes === 1;
}

export async function revokePasskey(db, site, sessionId, id) {
  const now = Date.now();
  // D1's change count can include the sessions deleted by the trigger.
  const result = await db.prepare(`UPDATE auth_passkeys SET revoked_at = ?
    WHERE id = ? AND username = ? AND rp_id = ? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?)
    RETURNING id`).bind(now, id, site.user, site.rpID, sessionId, now).first();
  return Boolean(result);
}
