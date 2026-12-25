import './test-auth-d1-identity.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { wrapAsD1 } from './test-utils.mjs';
import { onRequest as middleware } from '../functions/_middleware.js';
import { unusedKV, unusedD1 } from './fixtures/deployment-binding-shapes.mjs';
import { onRequestPost as login } from '../functions/api/auth/login.js';
import { onRequestPost as logout } from '../functions/api/auth/logout.js';
import { onRequestDelete as revoke, onRequestGet as list } from '../functions/api/auth/sessions.js';
import { onRequestPost as passkeyAction } from '../functions/api/auth/passkey.js';
import { onRequestGet as check } from '../functions/api/auth/check.js';
import { onRequest as manage } from '../functions/api/manage/_middleware.js';
import { onRequest as manageLogin } from '../functions/api/manage/login.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as thumb } from '../functions/api/thumb/_middleware.js';
import { onRequest as dav } from '../functions/dav/[[path]].js';
import { authClientIp, authFailureGuard, manageAnonymousRetryAfter } from '../functions/utils/auth-failure-guard.js';
import { verifySitePassword } from '../functions/utils/auth-password.js';
import { onRequestPost as uploadChunk } from '../functions/api/chunked-upload/chunk.js';
import {
  onRequestGet as getSettings,
  onRequestPost as postSettings,
  onRequestDelete as deleteSettings,
} from '../functions/api/manage/settings.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { ensureAuthSchema, ensureSchema } from '../functions/utils/schema.js';
import { checkAuthentication, createSession } from '../functions/utils/auth.js';
import '../assets/js/vault-sync.js';

const username = 'session-test';
const password = 'synthetic-session-test-password';
const origin = 'https://sessions.test';
const emptyAuthKv = () => ({ async get() { return null; }, async put() {}, async delete() {} });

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
    headers: { 'User-Agent': userAgent, 'Content-Type': 'application/json' },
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

test('protected password entries share a cooldown without blocking established sessions or DAV challenges', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    invalidateRuntimeConfigCache();
    db.close();
  });
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const records = new Map();
  const env = {
    DB: wrapAsD1(db),
    img_url: {
      get: async (key, opts) => opts?.type === 'json' ? JSON.parse(records.get(key) ?? 'null') : records.get(key) ?? null,
      put: async (key, value) => { records.set(key, value); },
      delete: async key => { records.delete(key); },
    },
    BASIC_USER: username, BASIC_PASS: password,
    WEBDAV_SERVER_ENABLED: 'true', WEBDAV_SERVER_USERNAME: 'fixture-dav', WEBDAV_SERVER_PASSWORD: 'fixture-dav-secret',
  };
  const ip = '192.0.2.21';
  const right = 'Basic ' + btoa(username + ':' + password);
  const wrong = 'Basic ' + btoa(username + ':invalid-fixture');
  const make = (path, options = {}) => context(env, path, options.cookie, {
    ...options,
    headers: { 'CF-Connecting-IP': ip, ...options.headers },
  });
  const sessionRequest = make('/api/manage/list', { headers: { 'User-Agent': 'Synthetic browser' } }).request;
  const cookie = 'k_vault_session=' + await createSession(username, env, sessionRequest);
  const loginForm = () => make('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'unknown-fixture', password: 'invalid-fixture' }),
  });
  const davWrong = () => make('/dav/', { method: 'OPTIONS', headers: { Authorization: wrong } });
  const adminWrong = () => make('/api/admin/tokens', { headers: { Authorization: wrong } });
  const goToManageLogin = (options = {}) => {
    const helper = make('/api/manage/login', options);
    helper.next = () => manageLogin(helper);
    return manage[1](helper);
  };
  async function redirectTo(response, path) {
    const res = await response;
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Location'), origin + path);
  }
  await redirectTo(goToManageLogin(), '/login.html?redirect=%2Fadmin%2Ffiles');
  await redirectTo(goToManageLogin({ headers: { Authorization: right } }), '/admin/files');
  assert.equal((await manage[1](make('/api/manage/list', { headers: { Authorization: right } }))).status, 200);
  assert.equal((await admin(make('/api/admin/d1-upgrade', { headers: { Authorization: right } }))).status, 200);

  // Bring the deterministic rate-store fixture near its limit, then verify actual route behavior.
  const fixture = authFailureGuard(sessionRequest, env);
  for (let i = 0; i < 26; i++) assert.equal(await fixture.recordFailure(), 0);
  assert.equal((await login(loginForm())).status, 401);
  await redirectTo(goToManageLogin({ headers: { Authorization: wrong } }), '/login.html?redirect=%2Fadmin%2Ffiles');
  assert.equal((await admin(adminWrong())).status, 401);
  const finalDav = await dav(davWrong());
  assert.equal(finalDav.status, 401);
  assert.match(finalDav.headers.get('WWW-Authenticate'), /^Basic /);

  for (const response of [
    await login(loginForm()),
    await passkeyAction(make('/api/auth/passkey', {
      method: 'POST', cookie, headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'step-password', target: 'passkey:add', password }),
    })),
    await manage[1](make('/api/manage/list', { headers: { Authorization: wrong } })),
    await admin(adminWrong()),
    await admin(make('/api/admin/d1-upgrade', {
      cookie: 'k_vault_session=' + 'a'.repeat(64), headers: { Authorization: wrong },
    })),
    await goToManageLogin({ headers: { Authorization: wrong } }),
    await dav(davWrong()),
  ]) {
    assert.equal(response.status, 429);
    assert.match(response.headers.get('Retry-After'), /^[1-9]\d*$/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('WWW-Authenticate'), null);
  }
  // A challenge-only request and established sessions remain usable during a password cooldown.
  const challenge = await dav(make('/dav/', { method: 'OPTIONS' }));
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('WWW-Authenticate'), /^Basic /);
  assert.equal((await manage[1](make('/api/manage/list', { cookie, headers: { 'User-Agent': 'Synthetic browser' } }))).status, 200);
  await redirectTo(goToManageLogin(), '/login.html?redirect=%2Fadmin%2Ffiles');
  await redirectTo(goToManageLogin({ cookie, headers: { 'User-Agent': 'Synthetic browser' } }), '/admin/files');
  assert.equal((await admin(make('/api/admin/d1-upgrade', {
    cookie, headers: { Authorization: wrong, 'User-Agent': 'Synthetic browser' },
  }))).status, 200);
  assert.equal((await admin(make('/api/admin/tokens', { method: 'OPTIONS' }))).status, 204);

  const unavailableEnv = {
    ...env, DB: { prepare() { throw new Error('Synthetic session-store outage'); } },
  };
  const upgrade = make('/api/admin/d1-upgrade', { cookie, headers: { Authorization: wrong } });
  const unavailable = await admin({ ...upgrade, env: unavailableEnv });
  assert.equal(unavailable.status, 429);
  assert.equal(unavailable.headers.get('Cache-Control'), 'no-store');
  assert.match(unavailable.headers.get('Retry-After'), /^[1-9]\d*$/);
  const ordinaryOutage = make('/api/admin/d1-upgrade', { cookie });
  const sessionResult = await checkAuthentication(
    { ...ordinaryOutage, env: unavailableEnv }, { guardBasic: true, recoveryBasic: true },
  );
  assert.equal(sessionResult.reason, 'session-unavailable');
  assert.equal(sessionResult.retryAfterMs, 0);

  for (const envOverrides of [
    { WEBDAV_SERVER_ENABLED: 'false' },
    { WEBDAV_SERVER_USERNAME: '', WEBDAV_SERVER_PASSWORD: '' },
  ]) {
    invalidateRuntimeConfigCache();
    const hidden = await dav({ ...davWrong(), env: { ...env, ...envOverrides } });
    assert.equal(hidden.status, 404);
    assert.equal(hidden.headers.get('WWW-Authenticate'), null);
    assert.equal(hidden.headers.get('Retry-After'), null);
  }
  invalidateRuntimeConfigCache();

  // A successful password check must not be made during the same-IP cooldown.
  assert.equal((await admin(make('/api/admin/db-status', { headers: { Authorization: right } }))).status, 429);
  const otherIp = make('/api/admin/tokens', {
    headers: { 'CF-Connecting-IP': '192.0.2.22', Authorization: right },
  });
  assert.equal((await admin(otherIp)).status, 200);
  now += 60_001;
  assert.equal((await admin(make('/api/admin/db-status', { headers: { Authorization: right } }))).status, 200);
  const davValid = await dav(make('/dav/', {
    method: 'OPTIONS', headers: { Authorization: 'Basic ' + btoa('fixture-dav:fixture-dav-secret') },
  }));
  assert.equal(davValid.status, 200);
  assert.match(davValid.headers.get('DAV'), /^1, 2$/);
});

test('previously unguarded Basic entry points share the password-failure budget', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    invalidateRuntimeConfigCache();
    db.close();
  });
  const records = new Map();
  const env = {
    DB: wrapAsD1(db),
    img_url: {
      get: async (key, opts) => opts?.type === 'json' ? JSON.parse(records.get(key) ?? 'null') : records.get(key) ?? null,
      put: async (key, value) => { records.set(key, value); },
      delete: async key => { records.delete(key); },
    },
    BASIC_USER: username, BASIC_PASS: password,
  };
  const ip = '192.0.2.41';
  const wrong = 'Basic ' + btoa(username + ':invalid-fixture');
  const make = (path, options = {}) => context(env, path, options.cookie, {
    ...options,
    headers: { 'CF-Connecting-IP': ip, ...options.headers },
  });
  // /api/auth/check and the thumbnail write middleware used to call
  // checkAuthentication() without guardBasic, so wrong passwords there were
  // verified but never counted. 15 failures on each entry point must consume
  // the same shared budget...
  for (let i = 0; i < 15; i++) {
    const res = await check(make('/api/auth/check', { headers: { Authorization: wrong } }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).authenticated, false);
  }
  for (let i = 0; i < 15; i++) {
    assert.equal((await thumb(make('/api/thumb/put', { method: 'POST', headers: { Authorization: wrong } }))).status, 401);
  }
  // ...so the next wrong attempt on a guarded route answers 429.
  const limited = await manage[1](make('/api/manage/list', { headers: { Authorization: wrong } }));
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('Retry-After'), /^[1-9]\d*$/);
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');
});

test('a garbage session cookie cannot bypass Basic failure counting', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    invalidateRuntimeConfigCache();
    db.close();
  });
  const records = new Map();
  const env = {
    DB: wrapAsD1(db),
    img_url: {
      get: async (key, opts) => opts?.type === 'json' ? JSON.parse(records.get(key) ?? 'null') : records.get(key) ?? null,
      put: async (key, value) => { records.set(key, value); },
      delete: async key => { records.delete(key); },
    },
    BASIC_USER: username, BASIC_PASS: password,
  };
  const ip = '192.0.2.42';
  const garbage = 'k_vault_session=' + 'f'.repeat(64);
  const right = 'Basic ' + btoa(username + ':' + password);
  const wrong = 'Basic ' + btoa(username + ':invalid-fixture');
  const make = (path, options = {}) => context(env, path, options.cookie, {
    ...options,
    headers: { 'CF-Connecting-IP': ip, ...options.headers },
  });
  // A garbage cookie alone still answers 401 SESSION_INVALID, unchanged.
  assert.equal((await manage[1](make('/api/manage/list', { cookie: garbage }))).status, 401);
  // ...but behind the same garbage cookie a valid Basic password authenticates.
  assert.equal((await manage[1](make('/api/manage/list', { cookie: garbage, headers: { Authorization: right } }))).status, 200);
  // 30 consecutive wrong passwords behind a garbage cookie are counted...
  for (let i = 0; i < 30; i++) {
    assert.equal((await manage[1](make('/api/manage/list', { cookie: garbage, headers: { Authorization: wrong } }))).status, 401);
  }
  // ...so the 31st answers 429 with Retry-After + no-store.
  const limited = await manage[1](make('/api/manage/list', { cookie: garbage, headers: { Authorization: wrong } }));
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('Retry-After'), /^[1-9]\d*$/);
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');
});

test('ordinary unauthorized management requests retain the separate fixed-window limit', async t => {
  let now = 1_803_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const env = {
    img_url: { get: async () => null, put: async () => {} },
    BASIC_USER: username, BASIC_PASS: password,
  };
  const request = (path, headers = {}) => context(env, path, null, {
    headers: { 'CF-Connecting-IP': '192.0.2.25', ...headers },
  });
  const manageList = request('/api/manage/list');
  for (let i = 0; i < 28; i++) {
    assert.equal(await manageAnonymousRetryAfter(manageList.request, env), 0);
  }
  assert.equal((await manage[1](manageList)).status, 401);
  const nonBasic = () => request('/api/manage/list', { Authorization: 'Bearer synthetic-fixture' });
  assert.equal((await manage[1](nonBasic())).status, 401);
  const limited = await manage[1](nonBasic());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');

  const helper = request('/api/manage/login');
  helper.next = () => manageLogin(helper);
  assert.equal((await manage[1](helper)).status, 302);
  assert.equal(authFailureGuard(manageList.request, env).retryAfterMs(), 0);
  const basic = request('/api/manage/list', {
    Authorization: 'Basic ' + btoa(username + ':' + password),
  });
  assert.equal((await manage[1](basic)).status, 200);
  now += 60_000;
  assert.equal((await manage[1](nonBasic())).status, 401);
});

test('isolate password-failure budget still applies without a KV binding', async t => {
  let now = 1_801_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const request = new Request(origin, { headers: { 'CF-Connecting-IP': '192.0.2.23' } });
  const guard = authFailureGuard(request, {});
  const results = await Promise.all(Array.from({ length: 31 }, () => guard.recordFailure()));
  assert.equal(results.filter(delay => delay === 0).length, 30);
  assert.equal(guard.retryAfterMs(), 60_000);
  assert.equal(authFailureGuard(request, { DISABLE_RATE_LIMIT: 'true' }).retryAfterMs(), 0);
  now += 60_000;
  assert.equal(guard.retryAfterMs(), 0);
});

test('a cross-isolate KV cooldown hint is cached without further KV accesses', async t => {
  let now = 1_802_000_040_000;
  t.mock.method(Date, 'now', () => now);
  let reads = 0;
  let writes = 0;
  const request = new Request(origin, { headers: { 'CF-Connecting-IP': '192.0.2.24' } });
  const env = {
    img_url: {
      async get() { reads++; return { count: 30 }; },
      async put() { writes++; },
    },
  };
  const guard = authFailureGuard(request, env);
  assert.equal(guard.retryAfterMs(), 0);
  const delay = await guard.recordFailure();
  assert.ok(delay > 0 && delay <= 60_000);
  assert.equal(authFailureGuard(request, env).retryAfterMs(), delay);
  assert.equal(await guard.recordFailure(), delay);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  now += delay;
  assert.equal(guard.retryAfterMs(), 0);
});

test('password-failure protection does not trust application-layer forwarded headers', () => {
  const request = ip => new Request(origin, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(authClientIp(request('192.0.2.31')), 'unknown');
  assert.equal(authClientIp(request('192.0.2.32')), 'unknown');
  assert.equal(authClientIp(new Request(origin, {
    headers: { 'CF-Connecting-IP': '2001:DB8::42', 'X-Forwarded-For': '192.0.2.31' },
  })), '2001:db8::42');
});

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
  assert.equal(queries.length, 2);
  assert.equal(queries.filter(sql => /FROM deployment_d1_upgrade/.test(sql)).length, 1);
  assert.equal(queries.filter(sql => /FROM auth_sessions/.test(sql)).length, 1);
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
  // A revoked session cookie no longer blocks valid Basic credentials: the
  // invalid-session fallback verifies Basic (see the bypass regression
  // below), so the same password authenticates with or without the cookie.
  // An attacker gains nothing from this — Basic alone already authenticates.
  assert.equal((await manage[1](context(env, vault, phone, { headers: basic }))).status, 200);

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

  assert.equal((await protectedRequest('katelya_session=' + 'a'.repeat(64))).status, 401);
});

test('only D1 owns sessions: a legacy KV cookie stays invalid and database outages preserve cookies', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  // Seed a historical session using exclusively synthetic site credentials.
  const legacyToken = 'c'.repeat(64);
  const digest = createHmac('sha256', password)
    .update(JSON.stringify(['k-vault-session', username, legacyToken])).digest('hex');
  const legacyKey = 'session:v2:' + digest;
  const legacyValue = JSON.stringify({ user: username, method: 'password', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const store = new Map([[legacyKey, legacyValue]]);
  const sessionIO = [];
  function observe(method, key) { if (key.startsWith('session:v2:')) sessionIO.push([method, key]); }
  const binding = wrapAsD1(db);
  const env = {
    DB: binding, BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true',
    img_url: {
      get: async (key, options) => { observe('get', key); return options?.type === 'json' ? JSON.parse(store.get(key) ?? 'null') : store.get(key) ?? null; },
      put: async (key, value) => { observe('put', key); store.set(key, value); },
      delete: async key => { observe('delete', key); store.delete(key); },
    },
  };
  const legacy = 'k_vault_session=' + legacyToken;
  const current = await signIn(env, 'Healthy D1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 1);
  const logoutContext = (target, cookie) => context(target, '/api/auth/logout', cookie, { method: 'POST' });
  const proof = { 'X-KVault-Session-Only': '1' };
  assert.equal((await checkAuthentication(context(env, '/api/manage/list', legacy))).reason, 'session-invalid');
  assert.equal((await manage[1](context(env, '/api/manage/list', legacy))).status, 401);
  assert.equal((await admin(context(env, '/api/admin/db-status', legacy))).status, 401);
  assert.equal((await (await check(context(env, '/api/auth/check', legacy, { headers: proof }))).json()).authenticated, false);
  assert.equal((await logout(logoutContext(env, legacy))).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 1);

  // Distinguish a genuinely absent row (401) from either an absent or broken D1 binding (503).
  for (const target of [
    { ...env, DB: undefined },
    { ...env, DB: { ...binding, prepare() { throw new Error('synthetic D1 failure'); } } },
  ]) {
    const attempted = await login(context(target, '/api/auth/login', current, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }));
    assert.equal(attempted.status, 503, 'missing or unavailable D1 cannot issue a KV session');
    assert.equal((await attempted.json()).code, 'SESSION_UNAVAILABLE');
    assert.equal(attempted.headers.get('Set-Cookie'), null);
    for (const cookie of [legacy, current]) {
      assert.equal((await checkAuthentication(context(target, '/', cookie))).reason, 'session-unavailable');
      for (const headers of [proof, {}]) {
        const response = await check(context(target, '/api/auth/check', cookie, { headers }));
        assert.equal(response.status, 503);
        assert.equal((await response.json()).authenticated, false);
      }
      for (const response of [
        await manage[1](context(target, '/api/manage/list', cookie)),
        await admin(context(target, '/api/admin/db-status', cookie)),
        await list(context(target, '/api/auth/sessions', cookie)),
        await logout(logoutContext(target, cookie)),
      ]) {
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
        assert.equal(response.headers.get('Set-Cookie'), null);
      }
    }
    const recovered = await admin(context(target, '/api/admin/db-status', current, {
      headers: { Authorization: 'Basic ' + btoa(username + ':' + password) },
    }));
    assert.equal(recovered.status, 200, 'authenticated Basic-first operator recovery stays available');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 1);
  }
  assert.equal((await checkAuthentication(context(env, '/', current))).authenticated, true);
  assert.equal((await logout(logoutContext(env, current))).status, 200);
  assert.equal((await manage[1](context(env, '/api/manage/list', current))).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 0);
  assert.deepEqual(sessionIO, []);
  assert.deepEqual([...store.entries()].filter(([key])=>key.startsWith('session:v2:')), [[legacyKey, legacyValue]]);
});

test('logout needs a confirmed D1 delete receipt, including an acknowledged zero-row result', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const binding = wrapAsD1(db);
  const env = { DB: binding, img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const cookie = await signIn(env, 'Logout receipt');
  const quit = target => logout(context(target, '/api/auth/logout', cookie, { method: 'POST' }));
  for (const receipt of [
    {success:false,meta:{changes:0}},
    undefined,
    {meta:{changes:0}},
    {success:true,meta:{}},
    {success:true,meta:{changes:-1}},
  ]) {
    let attempted = 0;
    const target = { ...env, DB: { ...binding, prepare(sql) {
      const stmt = binding.prepare(sql);
      if (sql !== 'DELETE FROM auth_sessions WHERE token_digest = ?') return stmt;
      return { ...stmt, bind(...args) {
        return { ...stmt.bind(...args), run: async () => { attempted++; return receipt; } };
      }};
    } } };
    const response = await quit(target);
    assert.equal(attempted,1);
    assert.equal(response.status,503,'unconfirmed deletion must not be treated as successful logout');
    assert.equal((await response.json()).code,'SESSION_UNAVAILABLE');
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    assert.equal(response.headers.get('Set-Cookie'),null);
    assert.equal((await checkAuthentication(context(env, '/', cookie))).authenticated,true);
  }
  const confirmed = await quit(env);
  assert.equal(confirmed.status,200);
  assert.match(confirmed.headers.get('Set-Cookie'),/k_vault_session=;/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n,0);
  const alreadyRevoked = await quit(env); // D1 acknowledges success with 0 changed rows.
  assert.equal(alreadyRevoked.status,200);
  assert.match(alreadyRevoked.headers.get('Set-Cookie'),/k_vault_session=;/);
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

test('password login returns a retryable service error without replacing the session if issuance fails', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const env = { DB: wrapAsD1(db), img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const existing = await signIn(env, 'Existing browser');
  // An unsuccessful session insert must not send an invalid cookie to either browser.
  const original = env.DB.batch;
  const tryLogin = () => login(context(env, '/api/auth/login', existing, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  }));
  for (const failure of [() => [{}, {}, { meta: { changes: 0 } }], () => { throw new Error('fixture unavailable'); }]) {
    env.DB.batch = async () => failure();
    const response = await tryLogin();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.equal(response.headers.get('Retry-After'), '30');
    assert.equal((await response.json()).code, 'SESSION_UNAVAILABLE');
    const admitted = await check(context(env, '/api/auth/check', existing));
    assert.equal((await admitted.json()).authenticated, true);
  }
  env.DB.batch = original;
  assert.equal((await tryLogin()).status, 200);
});

test('a cold deployment reuses the complete auth schema even while unrelated migration writes are unavailable', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const env = { DB: wrapAsD1(db), img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const existing = await signIn(env, 'Before a new deployment');
  const binding = wrapAsD1(db);
  let migrationWrites = 0;
  env.DB = {
    ...binding,
    prepare(sql) {
      if (/CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql)) {
        migrationWrites++;
        throw new Error('fixture: unrelated migration path is not accepting writes');
      }
      return binding.prepare(sql);
    },
  };
  const result = await check(context(env, '/api/auth/check', existing));
  assert.equal((await result.json()).authenticated, true);
  const next = await signIn(env, 'After a new deployment');
  assert.notEqual(next, existing);
  const reopened = await check(context(env, '/api/auth/check', next));
  assert.equal((await reopened.json()).authenticated, true);
  assert.equal(migrationWrites, 0);
  // Missing auth migration evidence must not be treated as an initialized auth schema.
  db.prepare("DELETE FROM schema_migrations WHERE version = '0027_passkeys'").run();
  const incomplete = { ...env, DB: { ...env.DB } };
  const denied = await check(context(incomplete, '/api/auth/check', next));
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).authenticated, false);
  assert.equal(migrationWrites, 1);
});

function holdGeneralMigration(binding, { holdProbe = false } = {}) {
  let started, release, probeStarted, releaseProbe;
  const gate = new Promise(resolve => { release = resolve; });
  const startedWaiting = new Promise(resolve => { started = resolve; });
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  const probeWaiting = new Promise(resolve => { probeStarted = resolve; });
  let probes = 0;
  const DB = { ...binding, prepare(sql) {
    if (/CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql)) {
      return { async run() {
        started();
        await gate;
        throw new Error('fixture: general migration paused and did not finish');
      } };
    }
    const stmt = binding.prepare(sql);
    if (/SELECT COUNT\(\*\) AS present FROM schema_migrations/i.test(sql)) {
      return { bind(...args) { return { async first() {
        probes++;
        const result = await stmt.bind(...args).first();
        probeStarted();
        if (holdProbe) await probeGate;
        return result;
      } }; } };
    }
    return stmt;
  } };
  return { DB, startedWaiting, release, probeWaiting, releaseProbe, get probes() { return probes; } };
}

test('existing cookies and fresh login work while an unrelated upgrade is still running', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const env = { DB: wrapAsD1(db), img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const existing = await signIn(env, 'Existing same-origin browser');
  const held = holdGeneralMigration(wrapAsD1(db));
  const deployment = { ...env, DB: held.DB };
  const migration = ensureSchema(deployment);
  let timer;
  await held.startedWaiting;
  // A same-origin session from before deployment and a new sign-in should both
  // complete while the unrelated write is still gated, not after it fails.
  const auth = (async () => {
    const response = await check(context(deployment, '/api/auth/check', existing));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).authenticated, true);
    const next = await signIn(deployment, 'New browser after deployment');
    assert.notEqual(next, existing);
    assert.equal((await (await check(context(deployment, '/api/auth/check', next))).json()).authenticated, true);
    assert.equal(held.probes, 1);
  })();
  try {
    await Promise.race([
      auth,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Authentication waited on the unrelated migration')), 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
    held.release();
    await Promise.allSettled([migration, auth]);
  }
  assert.equal((await migration).ok, false);
});

test('incomplete auth waits for the in-flight upgrade and fails closed if it fails', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const env = { DB: wrapAsD1(db), img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const cookie = await signIn(env, 'Browser before a migration');
  db.prepare("DELETE FROM schema_migrations WHERE version = '0027_passkeys'").run();
  const held = holdGeneralMigration(wrapAsD1(db));
  const deployment = { ...env, DB: held.DB };
  const migration = ensureSchema(deployment);
  try {
    await held.startedWaiting;
    let finished = false;
    const checkPending = check(context(deployment, '/api/auth/check', cookie)).then(value => { finished = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    held.release();
    const result = await checkPending;
    assert.equal(result.status, 503);
    assert.equal((await result.json()).authenticated, false);
  } finally { held.release(); await migration; }
});

test('explicit repair retains the barrier even when a complete marker read started first', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const initial = { DB: wrapAsD1(db) };
  assert.equal((await ensureSchema(initial)).ok, true);
  const held = holdGeneralMigration(wrapAsD1(db), { holdProbe: true });
  const env = { DB: held.DB };
  let earlySettled = false;
  const early = ensureAuthSchema(env).then(value => { earlySettled = true; return value; });
  await held.probeWaiting;
  const repair = ensureSchema(env, { force: true });
  try {
    await held.startedWaiting;
    let laterSettled = false;
    const later = ensureAuthSchema(env).then(value => { laterSettled = true; return value; });
    held.releaseProbe();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(earlySettled, false);
    assert.equal(laterSettled, false);
    assert.equal(held.probes, 1);
    held.release();
    assert.equal(await early, false);
    assert.equal(await later, false);
    assert.equal((await repair).ok, false);
  } finally { held.releaseProbe(); held.release(); await repair; }
});

test('workspace continuity is opt-in, per verified cookie and never authenticates a request', async t => {
  invalidateRuntimeConfigCache();
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const records = new Map();
  const local = {
    BASIC_USER: username, BASIC_PASS: password,
    img_url: {
      get: async (key, opts) => opts?.type === 'json' ? JSON.parse(records.get(key) ?? 'null') : records.get(key) ?? null,
      put: async (key, value) => { records.set(key, value); },
      delete: async key => { records.delete(key); },
    },
  };
  const opt = { 'X-KVault-Continuity':'1' };
  const scoped = '/api/auth/check?upload=1';
  const read = async (env,cookie,headers=opt,path=scoped) => {
    const response = await check(context(env,path,cookie,{headers}));
    assert.equal(response.status,200);
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    return response.json();
  };
  assert.equal('viewerTag' in await read({},null),false);
  {
    const env = {...local,DB:wrapAsD1(db)};
    const first = await signIn(env,'first');
    const second = await signIn(env,'second');
    const ordinary = await read(env,first,{});
    const tagged = await read(env,first);
    const {viewerTag,...unchanged} = tagged;
    assert.equal(ordinary.authenticated,true);
    assert.deepEqual(unchanged,ordinary);
    assert.match(viewerTag,/^[a-f0-9]{64}$/);
    assert.notEqual(viewerTag,first.split('=')[1]);
    assert.equal((await read(env,first)).viewerTag,viewerTag);
    assert.notEqual((await read(env,second)).viewerTag,viewerTag);
    const legacy = second.replace('k_vault_session=','katelya_session=');
    assert.equal((await read(env,legacy+'; '+first)).viewerTag,viewerTag);
    assert.equal((await read(env,first+'; '+legacy)).viewerTag,viewerTag);
    assert.equal('viewerTag' in await read(env,first,opt,'/api/auth/check'),false);
    assert.equal('viewerTag' in await read(env,null),false);
    const basic = await read(env,null,{...opt,Authorization:'Basic '+btoa(username+':'+password)});
    assert.equal(basic.authenticated,true);
    assert.equal('viewerTag' in basic,false);
    const denied = await read(env,'k_vault_session='+viewerTag);
    assert.equal(denied.authenticated,false);
    assert.equal('viewerTag' in denied,false);
    const rows = db.prepare('SELECT id, token_digest, credential_tag FROM auth_sessions').all();
    for (const row of rows) for (const value of Object.values(row)) assert.ok(!JSON.stringify(tagged).includes(value));
    const current = db.prepare("SELECT id FROM auth_sessions WHERE user_agent = 'first'").get();
    const expected = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['k-vault/workspace-continuity/v1', 'd1', current.id])));
    assert.equal(viewerTag, Buffer.from(expected).toString('hex'), 'existing D1 continuity tag format is preserved');
    assert.ok([...records.keys()].every(key=>!key.startsWith('session:v2:')));
  }
});

test('login and logout validate request origin, JSON size and credential types before changing sessions', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  const env = { DB: wrapAsD1(db), img_url: emptyAuthKv(), BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true' };
  const payload = JSON.stringify({ user: username, pass: password, remember: false });
  const post = (body, headers = {}) => login(context(env, '/api/auth/login', null, {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', Origin: origin, ...headers }, body,
  }));
  for (const [status, body, headers] of [
    [403, payload, { Origin: 'https://other.test' }],
    [403, payload, { Origin: 'null' }],
    [403, payload, { 'Sec-Fetch-Site': 'same-site' }],
    [415, payload, { 'Content-Type': 'text/plain' }],
    [400, '{'], [400, '[]'], [400, JSON.stringify({ username, password: [password] })],
    [400, JSON.stringify({ username, password, remember: 'false' })],
    [413, payload + ' '.repeat(32768)],
  ]) {
    const response = await post(body, headers);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const result = await post(payload);
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.headers.get('set-cookie'), /Max-Age/);
  const cookie = result.headers.get('set-cookie').split(';')[0];
  const denied = await logout(context(env, '/api/auth/logout', cookie, { method: 'POST', headers: { Origin: 'https://other.test' } }));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('set-cookie'), false);
  const confirmed = await check(context(env, '/api/auth/check', cookie, { headers: { 'X-KVault-Session-Only': '1' } }));
  assert.deepEqual(await confirmed.json(), { authenticated: true, authRequired: true, passkeyAvailable: true });
});

test('concurrent password failures lock login and password step-up when KV counters fail, and allow recovery', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const user = 'local-lock-fixture';
  const env = { DB: wrapAsD1(db), BASIC_USER: user, BASIC_PASS: password, img_url: {
    async get(key) {
      if (key === 'config:d1-authority' || key === 'config:d1-migration') return null;
      throw new Error('synthetic counter and config KV read failure');
    },
    async put() { throw new Error('synthetic counter KV write failure'); },
    async delete() { throw new Error('synthetic counter KV delete failure'); },
  } };
  const cookie = 'k_vault_session=' + await createSession(user, env);
  const post = (value, step = false) => {
    const body = step ? { action: 'step-password', target: 'passkey:add', password: value } : { username: user, password: value };
    return (step ? passkeyAction : login)(context(env, step ? '/api/auth/passkey' : '/api/auth/login', cookie, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.190' },
      body: JSON.stringify(body),
    }));
  };
  const attempts = await Promise.all(Array.from({length: 5}, (_, i) => post('invalid-fixture', i === 0)));
  assert.equal(attempts.filter(r => r.status === 429).length, 1);
  for (const step of [true, false]) {
    const response = await post(password, step);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '900');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.ok((await checkAuthentication(context(env, '/', cookie))).authenticated);
  now += 900_000;
  assert.equal((await post(password)).status, 200);
});

test('account lock state is indistinguishable to unauthenticated callers and polling costs IP budget', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => { invalidateRuntimeConfigCache(); db.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const user = 'lock-leak-fixture';
  const env = { DB: wrapAsD1(db), BASIC_USER: user, BASIC_PASS: password };
  const attempt = (ip, body) => login(context(env, '/api/auth/login', null, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  }));

  // A missing username is a plain 400 before any lock exists...
  const missingBefore = await attempt('192.0.2.201', { password: 'invalid-fixture' });
  assert.equal(missingBefore.status, 400);

  // Five failures on the configured account trigger the lock. The triggering
  // attempt already answers with the generic rate-limit shape.
  for (let i = 0; i < 4; i++) {
    assert.equal((await attempt('192.0.2.202', { username: user, password: 'invalid-fixture' })).status, 401);
  }
  const triggering = await attempt('192.0.2.202', { username: user, password: 'invalid-fixture' });
  assert.equal(triggering.status, 429);
  const triggeringBody = await triggering.json();
  assert.equal(triggeringBody.code, 'RATE_LIMITED');
  assert.equal(triggeringBody.retryAfterMs % 60_000, 0);

  // Part-way through the lock the remaining time must only be visible in
  // whole minutes, and wrong username / wrong password / correct password
  // must all receive the identical response.
  now += 61_234;
  const duringLock = [];
  for (const [ip, body] of [
    ['192.0.2.203', { username: 'no-such-user', password: 'invalid-fixture' }],
    ['192.0.2.204', { username: user, password: 'invalid-fixture' }],
    ['192.0.2.205', { username: user, password }],
  ]) {
    const response = await attempt(ip, body);
    duringLock.push({
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: await response.json(),
    });
  }
  assert.deepEqual(duringLock[1], duringLock[0]);
  assert.deepEqual(duringLock[2], duringLock[0]);
  assert.equal(duringLock[0].status, 429);
  assert.equal(duringLock[0].body.code, 'RATE_LIMITED');
  assert.equal(duringLock[0].body.retryAfterMs, 840_000);
  assert.equal(duringLock[0].retryAfter, '840');

  // ...and a missing username stays the same 400 while locked, revealing nothing.
  const missingDuring = await attempt('192.0.2.206', { password: 'invalid-fixture' });
  assert.equal(missingDuring.status, 400);
  assert.deepEqual(await missingDuring.json(), await missingBefore.json());

  // Polling during the lock consumes the shared IP failure budget: after 30
  // locked attempts from one address the guard itself starts throttling it.
  const pollIp = '192.0.2.207';
  const pollContext = () => context(env, '/api/auth/login', null, {
    method: 'POST', headers: { 'CF-Connecting-IP': pollIp },
  });
  for (let i = 0; i < 30; i++) {
    const result = await verifySitePassword(pollContext(), 'no-such-user', 'invalid-fixture');
    assert.equal(result.accepted, false);
    assert.ok(result.retryAfterMs > 0);
  }
  assert.ok(authFailureGuard(pollContext().request, env).retryAfterMs() > 0);
});

test('browser session confirmation ignores Basic credentials and malformed Basic is rejected', async () => {
  const env = { BASIC_USER: username, BASIC_PASS: password };
  const authorization = 'Basic ' + btoa(username + ':' + password);
  const make = headers => context(env, '/api/auth/check', null, { headers: { Authorization: authorization, ...headers } });
  assert.equal((await (await check(make({ 'X-KVault-Session-Only': '1' }))).json()).authenticated, false);
  assert.equal((await checkAuthentication(make({ Authorization: authorization + ' extra' }))).authenticated, false);
  assert.equal((await checkAuthentication(make({}))).authenticated, true);
});

test('login page blocks framing, inline scripts, form submissions and caching', async () => {
  for (const path of ['/login', '/login.html']) {
    const response = await middleware(context({DB:unusedD1(),img_url:unusedKV()}, path));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
    assert.match(response.headers.get('Content-Security-Policy'), /script-src 'self';/);
    assert.match(response.headers.get('Content-Security-Policy'), /form-action 'none'/);
  }
});
