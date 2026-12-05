import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { wrapAsD1 } from './test-utils.mjs';
import { onRequestPost as login } from '../functions/api/auth/login.js';
import { onRequestPost as logout } from '../functions/api/auth/logout.js';
import { onRequestDelete as revoke, onRequestGet as list } from '../functions/api/auth/sessions.js';
import { onRequestPost as passkeyAction } from '../functions/api/auth/passkey.js';
import { onRequestGet as check } from '../functions/api/auth/check.js';
import { onRequest as manage } from '../functions/api/manage/_middleware.js';
import { onRequestPost as uploadChunk } from '../functions/api/chunked-upload/chunk.js';
import {
  onRequestGet as getSettings,
  onRequestPost as postSettings,
  onRequestDelete as deleteSettings,
} from '../functions/api/manage/settings.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { checkAuthentication, createSession } from '../functions/utils/auth.js';
import '../assets/js/vault-sync.js';

const username = 'session-test';
const password = 'synthetic-session-test-password';
const origin = 'https://sessions.test';

function context(env, path, cookie, options = {}) {
  const request = new Request(new URL(path, origin), {
    ...options,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...options.headers },
  });
  return { env, request, data: {}, next: () => new Response('protected') };
}

async function signIn(env, userAgent, { remember, expectedMaxAge = 86400 } = {}) {
  const payload = { username, password: env.BASIC_PASS };
  if (remember !== undefined) payload.remember = remember;
  const response = await login(context(env, '/api/auth/login', null, {
    method: 'POST', body: JSON.stringify(payload),
    headers: { 'User-Agent': userAgent },
  }));
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get('Set-Cookie');
  if (expectedMaxAge === null) {
    assert.match(cookie, /^k_vault_session=[a-f0-9]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  } else {
    assert.match(cookie, new RegExp(`^k_vault_session=[a-f0-9]{64}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${expectedMaxAge}$`));
  }
  return cookie.split(';')[0];
}

test('D1 login, read-only verify, remember-me, configurable TTL, API denial and password rotation', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    invalidateRuntimeConfigCache();
    db.close();
  });
  const binding = wrapAsD1(db);
  const queries = [];
  const kv = new Map();
  const env = {
    DB: {
      ...binding,
      prepare(sql) {
        queries.push(sql);
        return binding.prepare(sql);
      },
    },
    img_url: {
      get: async (key, options) => options?.type === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key) ?? null,
      put: async (key, value) => kv.set(key, value),
      delete: async key => kv.delete(key),
    },
    BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true',
  };
  const sessions = '/api/auth/sessions';
  const vault = '/api/manage/vault';
  const listFor = async cookie => (await list(context(env, sessions, cookie))).json();
  const remove = (query, cookie, headers) => revoke(context(env, sessions + query, cookie, { method: 'DELETE', headers }));
  const protectedRequest = cookie => manage[1](context(env, vault, cookie));
  async function confirm(target, cookie) {
    const result = await passkeyAction(context(env, '/api/auth/passkey', cookie, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'step-password', password, target }),
    }));
    assert.equal(result.status, 200, await result.clone().text());
    return { Origin: origin, 'X-KVault-Step-Up': (await result.json()).grant };
  }

  const primary = await signIn(env, 'Test Desktop');
  const phone = await signIn(env, 'Test Phone');
  db.prepare(`INSERT INTO auth_passkeys (id, username, rp_id, public_key, counter, label, created_at)
    VALUES ('test-key', ?, 'sessions.test', '', 0, 'Test Passkey', 0)`).run(username);
  const passkey = 'k_vault_session=' + await createSession(username, env,
    context(env, sessions, null, { headers: { 'User-Agent': 'Test Passkey' } }).request, { method: 'passkey', passkeyId: 'test-key' });
  const { sessions: devices } = await listFor(primary);
  assert.equal(devices.length, 3);
  const [current] = devices.filter(device => device.current);
  assert.equal(current.userAgent, 'Test Desktop');
  assert.equal(devices.find(device => device.userAgent === 'Test Passkey').method, 'passkey');
  assert.equal(current.expiresAt - current.createdAt, 86400000);
  assert.ok(!JSON.stringify(devices).includes('digest'));
  const stored = db.prepare('SELECT token_digest FROM auth_sessions WHERE id = ?').get(current.id);
  assert.match(stored.token_digest, /^[a-f0-9]{64}$/);
  assert.notEqual(stored.token_digest, primary.split('=')[1]);

  // Read-only session verification: zero UPDATE writes to auth_sessions.
  queries.length = 0;
  const sameRequest = context(env, vault, primary);
  const checks = await Promise.all([checkAuthentication(sameRequest), checkAuthentication(sameRequest)]);
  assert.ok(checks.every(auth => auth.authenticated));
  assert.equal(queries.length, 1);
  db.prepare('UPDATE auth_sessions SET last_seen_at = 0 WHERE id = ?').run(current.id);
  await protectedRequest(primary);
  await protectedRequest(primary);
  assert.equal(queries.filter(sql => sql.includes('UPDATE auth_sessions')).length, 0);

  // Remember-me disabled issues a browser session cookie (no Max-Age) with <=12h server TTL.
  const ephemeral = await signIn(env, 'Ephemeral Browser', { remember: false, expectedMaxAge: null });
  assert.equal((await protectedRequest(ephemeral)).status, 200);
  const ephemeralRow = (await listFor(ephemeral)).sessions.find(s => s.current);
  assert.equal(ephemeralRow.expiresAt - ephemeralRow.createdAt, 12 * 60 * 60 * 1000);

  // Configurable login session duration via /api/manage/settings.
  const badSet = await postSettings(context(env, '/api/manage/settings', primary, {
    method: 'POST', body: JSON.stringify({ session: { rememberHours: 0 } }),
  }));
  assert.equal(badSet.status, 400);
  const savedSet = await postSettings(context(env, '/api/manage/settings', primary, {
    method: 'POST', body: JSON.stringify({ session: { rememberHours: 168 } }),
  }));
  assert.equal(savedSet.status, 200);
  const savedView = await savedSet.json();
  assert.equal(savedView.session.rememberHours, 168);
  assert.equal(savedView.session.source, 'kv');

  const weekCookie = await signIn(env, 'Week Device', { remember: true, expectedMaxAge: 168 * 3600 });
  const weekRow = (await listFor(weekCookie)).sessions.find(s => s.current);
  assert.equal(weekRow.expiresAt - weekRow.createdAt, 168 * 3600 * 1000);

  // Short configured duration also caps ephemeral remember=false server expiry.
  const shortSet = await postSettings(context(env, '/api/manage/settings', primary, {
    method: 'POST', body: JSON.stringify({ session: { rememberHours: 4 } }),
  }));
  assert.equal(shortSet.status, 200);
  const shortEphemeral = await signIn(env, 'Short Ephemeral', { remember: false, expectedMaxAge: null });
  const shortRow = (await listFor(shortEphemeral)).sessions.find(s => s.current);
  assert.equal(shortRow.expiresAt - shortRow.createdAt, 4 * 3600 * 1000);

  // Resetting session setting reverts to 24h baseline.
  const resetRes = await deleteSettings(context(env, '/api/manage/settings?group=session', primary, { method: 'DELETE' }));
  assert.equal(resetRes.status, 200);
  const resetView = await (await getSettings(context(env, '/api/manage/settings', primary))).json();
  assert.equal(resetView.session.rememberHours, 24);
  assert.equal(resetView.session.source, 'env');

  const phoneID = devices.find(device => device.userAgent === 'Test Phone').id;
  assert.equal((await remove('?id=' + phoneID, primary, { Origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await remove('?id=' + current.id, primary)).status, 400);
  assert.equal((await remove('?id=' + phoneID, primary)).status, 403);
  assert.deepEqual(await (await remove('?id=' + phoneID, primary, await confirm('session:revoke:' + phoneID, primary))).json(), { revoked: 1 });
  assert.equal((await protectedRequest(phone)).status, 401);
  assert.equal((await uploadChunk(context(env, '/api/chunked-upload/chunk', phone, { method: 'POST' }))).status, 401);
  assert.equal((await (await check(context(env, '/api/auth/check', phone))).json()).authenticated, false);
  assert.equal((await remove('?scope=others', phone)).status, 401);
  assert.deepEqual(await (await remove('?scope=others', primary, await confirm('session:revoke:others', primary))).json(), { revoked: 4 });
  assert.equal((await protectedRequest(passkey)).status, 401);
  assert.equal((await protectedRequest(primary)).status, 200);

  const basic = { Authorization: 'Basic ' + btoa(username + ':' + password) };
  assert.equal((await manage[1](context(env, vault, null, { headers: basic }))).status, 200);
  assert.equal((await manage[1](context(env, vault, phone, { headers: basic }))).status, 401);

  env.BASIC_PASS = 'new-synthetic-session-test-password';
  assert.equal((await protectedRequest(primary)).status, 401);
  const replacement = await signIn(env, 'New login');
  assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 1);
  assert.deepEqual((await listFor(replacement)).sessions.map(device => device.userAgent), ['New login']);
  db.prepare('UPDATE auth_sessions SET expires_at = 0').run();
  assert.equal((await protectedRequest(replacement)).status, 401);
  const final = await signIn(env, 'Logout device');
  assert.equal((await logout(context(env, '/api/auth/logout', final, { method: 'POST' }))).status, 200);
  assert.equal((await protectedRequest(final)).status, 401);
  assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 0);

  // KV-only installations can log in, but adding D1 or losing its service cannot use KV as an auth fallback.
  const kvEnv = { ...env, DB: undefined };
  const kvCookie = await signIn(kvEnv, 'KV device');
  assert.equal((await checkAuthentication(context(kvEnv, vault, kvCookie))).authenticated, true);
  assert.equal((await list(context(kvEnv, sessions, kvCookie))).status, 503);
  assert.equal((await protectedRequest(kvCookie)).status, 401);
  const outageEnv = { ...env, DB: { prepare() { throw new Error('simulated D1 outage'); } } };
  assert.equal((await manage[1](context(outageEnv, vault, kvCookie))).status, 503);
  assert.equal((await logout(context(kvEnv, '/api/auth/logout', kvCookie, { method: 'POST' }))).status, 200);
  assert.equal((await checkAuthentication(context(kvEnv, vault, kvCookie))).authenticated, false);
  assert.equal((await protectedRequest('katelya_session=' + 'a'.repeat(64))).status, 401);
});

test('Vault stops future requests and cancels ongoing sync when a protected request returns 401', async () => {
  let calls = 0;
  let revoked = 0;
  let inFlightSignal;
  const client = VaultSync.createClient({
    deviceId: 'synthetic-device',
    onUnauthorized: () => { revoked++; },
    fetchImpl: async (url, { signal, method }) => {
      calls++;
      if (method === 'DELETE') return Response.json({ ok: false }, { status: 401 });
      inFlightSignal = signal;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const pending = assert.rejects(client.pull(), { name: 'AbortError' });
  await assert.rejects(client.deleteCloud(1), { code: 'SESSION_INVALID', status: 401 });
  await pending;
  assert.equal(inFlightSignal.aborted, true);
  assert.equal(revoked, 1);
  await assert.rejects(client.pull(), { name: 'AbortError' });
  assert.equal(calls, 2);
});
