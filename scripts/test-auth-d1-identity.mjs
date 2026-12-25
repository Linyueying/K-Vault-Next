import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { wrapAsD1 } from './test-utils.mjs';
import { onRequest as root } from '../functions/_middleware.js';
import { onRequestPost as login } from '../functions/api/auth/login.js';
import { onRequestPost as logout } from '../functions/api/auth/logout.js';
import { onRequestGet as check } from '../functions/api/auth/check.js';
import { onRequestGet as sessions, onRequestDelete as revoke } from '../functions/api/auth/sessions.js';
import { onRequestGet as passkeys, onRequestPost as passkey } from '../functions/api/auth/passkey.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as dbStatus } from '../functions/api/admin/db-status.js';
import { onRequest as upgrade } from '../functions/api/admin/d1-upgrade.js';

const origin = 'https://auth-identity-fixture.test';
const username = 'identity-fixture-admin';
const password = 'disposable-synthetic-password';
const basic = 'Basic ' + btoa(username + ':' + password);
const authorityKey = 'config:d1-authority';
const migrationKey = 'config:d1-migration';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queries = [];
  const records = new Map();
  const binding = wrapAsD1(db);
  const env = {
    BASIC_USER: username, BASIC_PASS: password, DISABLE_RATE_LIMIT: 'true',
    DB: { ...binding, prepare(sql) { queries.push(sql); return binding.prepare(sql); } },
    img_url: {
      async get(key, type) {
        const value = records.get(key) ?? null;
        return type === 'json' || type?.type === 'json' ? JSON.parse(value) : value;
      },
      async put(key, value) { records.set(key, value); },
      async delete(key) { records.delete(key); },
      async list() { return { keys: [], list_complete: true }; },
      async getWithMetadata() { return null; },
    },
  };
  const mark = (authority = null, maintenance = null) => {
    if (authority === null) records.delete(authorityKey);
    else records.set(authorityKey, JSON.stringify({ databaseId: authority }));
    if (maintenance === null) records.delete(migrationKey);
    else records.set(migrationKey, maintenance);
  };
  const identity = (id, ready = null, state = {}) => db.prepare(
    'INSERT OR REPLACE INTO deployment_d1_upgrade (singleton,database_id,ready_at,state) VALUES (1,?,?,?)'
  ).run(id, ready, JSON.stringify(state));
  const schema = () => db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
  return { db, env, queries, records, mark, identity, schema };
}

async function call(env, route, handler, { method = 'GET', body, cookie, authorization, sessionOnly } = {}) {
  const request = new Request(origin + route, {
    method, headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(method !== 'GET' && { Origin: origin }),
      ...(cookie && { Cookie: cookie }),
      ...(authorization && { Authorization: authorization }),
      ...(sessionOnly && { 'X-KVault-Session-Only': '1' }),
    }, body: body && JSON.stringify(body),
  });
  const context = { env, request, data: {} };
  return root({ ...context, next: () => route.startsWith('/api/admin/')
    ? admin({ ...context, next: () => handler(context) })
    : handler(context) });
}
const signIn = (env, cookie) => call(env, '/api/auth/login', login,
  { method: 'POST', body: { username, password }, cookie });
const verify = (env, cookie) => call(env, '/api/auth/check', check, { cookie, sessionOnly: true });
const options = env => call(env, '/api/auth/passkey', passkey, { method: 'POST', body: { action: 'login-options' } });
const diagnostic = (env, cookie, authorization = basic) => call(env, '/api/admin/db-status?counts=0', dbStatus, { cookie, authorization });
const repair = (env, cookie) => call(env, '/api/admin/db-status?apply=1&counts=0', dbStatus,
  { method: 'POST', body: {}, cookie, authorization: basic });
const upgradeCheck = (env, cookie) => call(env, '/api/admin/d1-upgrade', upgrade, { cookie, authorization: basic });

async function loggedIn(env) {
  const response = await signIn(env);
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get('Set-Cookie'), /^k_vault_session=[a-f0-9]{64};/);
  return response.headers.get('Set-Cookie').split(';')[0];
}
async function unavailable(response, code) {
  assert.equal(response.status, 503, await response.clone().text());
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json();
  assert.equal(body.code ?? body.error?.code, code);
}
function onlyIdentityReads(queries) {
  assert.ok(queries.every(sql => /^\s*SELECT\b/i.test(sql) &&
    (/FROM deployment_d1_upgrade\b/i.test(sql) || /FROM sqlite_master\b/i.test(sql))),
    'wrong database must not be read/written beyond identity probes: ' + queries.join('\n'));
}

test('existing authority and a wrong empty D1 cannot initialize session, challenge or repair schema', async t => {
  const target = fixture(t);
  target.mark('owner-db');
  const cookie = 'k_vault_session=' + 'b'.repeat(64);
  const before = target.schema();
  const markers = [...target.records.entries()];
  await unavailable(await signIn(target.env, cookie), 'SESSION_UNAVAILABLE');
  await unavailable(await options(target.env), 'PASSKEY_UNAVAILABLE');
  await unavailable(await verify(target.env, cookie), 'SESSION_UNAVAILABLE');
  await unavailable(await call(target.env, '/api/auth/logout', logout, { method: 'POST', cookie }), 'SESSION_UNAVAILABLE');
  await unavailable(await repair(target.env, cookie), 'D1_UNAVAILABLE');
  onlyIdentityReads(target.queries);
  assert.deepEqual(target.schema(), before);
  // Actual authorized diagnostics remain reachable without lazy writes to the wrong D1.
  assert.equal((await diagnostic(target.env, cookie)).status, 200);
  assert.equal((await (await upgradeCheck(target.env, cookie)).json()).phase, 'binding_mismatch');
  assert.deepEqual(target.schema(), before);
  assert.deepEqual([...target.records.entries()].filter(([key]) => [authorityKey,migrationKey].includes(key)), markers);
});

test('warm wrong initialized D1 rejects even its valid cookie and cannot mutate auth data; original DB resumes', async t => {
  const owner = fixture(t);
  const cookie = await loggedIn(owner.env);
  owner.identity('owner-db', Date.now(), { active: false });
  owner.mark('owner-db');
  assert.equal((await (await verify(owner.env, cookie)).json()).authenticated, true);
  const wrong = fixture(t);
  const wrongCookie = await loggedIn(wrong.env);
  wrong.identity('other-db', Date.now(), { active: false });
  const wrongEnv = { ...owner.env, DB: wrong.env.DB };
  const snapshot = () => ['auth_sessions', 'auth_passkeys', 'auth_passkey_transactions'].map(name =>
    wrong.db.prepare('SELECT * FROM ' + name).all());
  const before = snapshot();
  wrong.queries.length = 0;
  for (const token of [wrongCookie, cookie]) {
    await unavailable(await verify(wrongEnv, token), 'SESSION_UNAVAILABLE');
    await unavailable(await diagnostic(wrongEnv, token, null), 'SESSION_UNAVAILABLE');
    await unavailable(await call(wrongEnv, '/api/auth/sessions', sessions, { cookie: token }), 'SESSIONS_UNAVAILABLE');
    await unavailable(await call(wrongEnv, '/api/auth/sessions?scope=others', revoke, { method: 'DELETE', cookie: token }), 'SESSIONS_UNAVAILABLE');
    await unavailable(await call(wrongEnv, '/api/auth/passkey', passkeys, { cookie: token }), 'PASSKEY_UNAVAILABLE');
    await unavailable(await call(wrongEnv, '/api/auth/passkey', passkey, {
      method: 'POST', cookie: token, body: { action: 'step-password', target: 'passkey:add', password },
    }), 'PASSKEY_UNAVAILABLE');
    await unavailable(await call(wrongEnv, '/api/auth/logout', logout, { method: 'POST', cookie: token }), 'SESSION_UNAVAILABLE');
  }
  await unavailable(await options(wrongEnv), 'PASSKEY_UNAVAILABLE');
  await unavailable(await signIn(wrongEnv, cookie), 'SESSION_UNAVAILABLE');
  await unavailable(await repair(wrongEnv, cookie), 'D1_UNAVAILABLE');
  onlyIdentityReads(wrong.queries);
  assert.deepEqual(snapshot(), before);
  assert.equal((await diagnostic(wrongEnv, wrongCookie)).status, 200);
  assert.equal((await (await upgradeCheck(wrongEnv, wrongCookie)).json()).phase, 'binding_mismatch');
  assert.deepEqual(snapshot(), before);
  assert.equal((await (await verify(owner.env, cookie)).json()).authenticated, true);
  assert.equal((await call(owner.env, '/api/auth/logout', logout, { method: 'POST', cookie })).status, 200);
  assert.equal((await (await verify(owner.env, cookie)).json()).authenticated, false);
});

test('only verified bootstrap, matching maintenance and ready identities admit the auth store', async t => {
  const target = fixture(t);
  target.env.KVAULT_REQUIRE_D1 = 'true';
  const primary = await loggedIn(target.env); // Both bindings, no markers, brand-new database.
  assert.equal((await options(target.env)).status, 200);
  assert.equal((await diagnostic(target.env, primary)).status, 200);
  assert.equal((await repair(target.env, primary)).status, 200);
  const readyAt = Date.now();
  async function accepted(id, ready, state, authority, maintenance) {
    target.identity(id, ready, state);
    target.mark(authority, maintenance);
    assert.equal((await (await verify(target.env, primary)).json()).authenticated, true);
    assert.equal((await options(target.env)).status, 200);
    assert.equal((await loggedIn(target.env)).startsWith('k_vault_session='), true);
  }
  await accepted('owner-db', null, { active: false }, null, null);
  await accepted('owner-db', null, { active: true }, null, 'owner-db');
  await accepted('owner-db', readyAt, { active: false }, null, 'owner-db'); // staged cutover
  await accepted('owner-db', readyAt, { active: false }, 'owner-db', 'owner-db');
  await accepted('owner-db', readyAt, { active: false }, 'owner-db', null);
  const cases = [
    ['owner-db', null, { active: true }, null, null], // no marker while active
    ['owner-db', readyAt, { active: false }, null, null], // no marker after staged/ready
    ['other-db', null, { active: true }, null, 'owner-db'],
    ['owner-db', readyAt, { active: false }, 'owner-db', 'other-db'],
    ['owner-db', null, { active: false }, 'owner-db', null],
    ['owner-db', readyAt, { active: true }, 'owner-db', null],
    ['owner-db', 0, {}, 'owner-db', null],
    ['owner-db', null, { active: 'invalid' }, null, 'owner-db'],
  ];
  for (const [id, ready, state, authority, maintenance] of cases) {
    target.identity(id, ready, state);
    target.mark(authority, maintenance);
    target.queries.length = 0;
    await unavailable(await verify(target.env, primary), 'SESSION_UNAVAILABLE');
    await unavailable(await options(target.env), 'PASSKEY_UNAVAILABLE');
    await unavailable(await repair(target.env, primary), 'D1_UNAVAILABLE');
    onlyIdentityReads(target.queries);
  }
  target.identity('owner-db', readyAt, { active: false });
  target.mark('owner-db');
  for (const overrides of [
    { img_url: { ...target.env.img_url, async get(key, type) {
      if (key === authorityKey) throw new Error('synthetic KV marker read unavailable');
      return target.env.img_url.get(key,type);
    } } },
    { img_url: { ...target.env.img_url, async get(key,type) {
      return key === authorityKey ? { databaseId: '' } : target.env.img_url.get(key,type);
    } } },
    { DB: { ...target.env.DB, prepare() { throw new Error('synthetic D1 identity read unavailable'); } } },
  ]) {
    const env = { ...target.env, ...overrides };
    await unavailable(await verify(env, primary), 'SESSION_UNAVAILABLE');
    await unavailable(await options(env), 'PASSKEY_UNAVAILABLE');
    await unavailable(await repair(env, primary), 'D1_UNAVAILABLE');
  }
  assert.equal((await (await verify(target.env, primary)).json()).authenticated, true);
});
