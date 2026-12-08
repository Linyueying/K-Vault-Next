import { ensureSchema } from './schema.js';
import { getSessionConfig, DEFAULT_SESSION_REMEMBER_HOURS } from './runtime-config.js';

export const SESSION_DURATION = DEFAULT_SESSION_REMEMBER_HOURS * 60 * 60 * 1000;
export const EPHEMERAL_SESSION_DURATION = 12 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const tokenPattern = /^[a-f0-9]{64}$/;

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function generateSessionToken() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export function hasSessionDatabase(env) {
  return typeof env.DB?.prepare === 'function';
}

export async function resolveSessionPolicy(env, { remember = true } = {}) {
  const cfg = await getSessionConfig(env);
  const rememberMs = cfg.rememberHours * 60 * 60 * 1000;
  if (remember === false) {
    const durationMs = Math.min(rememberMs, EPHEMERAL_SESSION_DURATION);
    return { durationMs, maxAge: null };
  }
  return { durationMs: rememberMs, maxAge: Math.floor(rememberMs / 1000) };
}

async function sessionDatabase(env) {
  if (!(await ensureSchema(env)).ok) throw new Error('Session schema unavailable');
  // These operations use the primary binding directly, without replica bookmarks.
  return env.DB;
}

async function tokenDigest(token, env) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(env.BASIC_PASS || ''), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return hex(await crypto.subtle.sign('HMAC', key,
    encoder.encode(JSON.stringify(['k-vault-session', env.BASIC_USER, token]))));
}

// The account tag lets sessions from an earlier password be pruned on login.
// Stretch it only for issuance, outside the per-request lookup path.
async function credentialTag(env) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.BASIC_PASS), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 100_000,
    salt: encoder.encode(JSON.stringify(['k-vault-session-account', env.BASIC_USER])),
  }, key, 256));
}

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

export async function verifySession(token, env, { readOnly = false } = {}) {
  if (!tokenPattern.test(token) || !env.BASIC_USER || !env.BASIC_PASS) return null;
  const now = Date.now();
  const digest = await tokenDigest(token, env);
  if (!hasSessionDatabase(env)) {
    const session = await env.img_url?.get(`session:v2:${digest}`, { type: 'json' });
    return session?.user === env.BASIC_USER && session.expiresAt > now ? session : null;
  }

  const db = readOnly ? env.DB : await sessionDatabase(env);
  // 只读校验：不再周期性 UPDATE last_seen_at，减少 D1 写入额度消耗。
  return await db.prepare(`SELECT id, username AS user, auth_method AS method, passkey_id AS passkeyId,
    created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt, credential_tag AS credentialTag
    FROM auth_sessions WHERE token_digest = ? AND username = ? AND expires_at > ?`)
    .bind(digest, env.BASIC_USER, now).first() || null;
}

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

export async function listSessions(env, auth) {
  const db = await sessionDatabase(env);
  const { results } = await db.prepare(`SELECT id, auth_method AS method, user_agent AS userAgent,
    created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt
    FROM auth_sessions WHERE username = ? AND credential_tag = ? AND expires_at > ?
    ORDER BY last_seen_at DESC, id`).bind(auth.user, auth.credentialTag, Date.now()).all();
  return results.map(row => ({ ...row, current: row.id === auth.sessionId }));
}

export async function revokeSessions(env, auth, id) {
  const db = await sessionDatabase(env);
  const result = await db.prepare(`DELETE FROM auth_sessions
    WHERE username = ? AND credential_tag = ? AND id ${id ? '=' : '<>'} ?
      AND EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?)`)
    .bind(auth.user, auth.credentialTag, id || auth.sessionId, auth.sessionId, Date.now()).run();
  return result.meta.changes;
}
