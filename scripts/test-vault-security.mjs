import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../assets/js/vault-envelope.js';
import '../assets/js/vault-core.js';
import '../assets/js/vault-sync.js';
import * as route from '../functions/api/manage/vault.js';
import { createSession } from '../functions/utils/auth.js';
import { onRequest as middleware } from '../functions/api/manage/_middleware.js';
import { onRequest as globalHeaders } from '../functions/_middleware.js';
import { onRequest as file } from '../functions/file/[[path]].js';
import { makeMigratedEnv } from './test-utils.mjs';
import { registerFileRecord } from '../functions/utils/file-record.js';

const { VaultCore, VaultEnvelope, VaultSync } = globalThis;
const origin = 'https://vault.test';
const endpoint = origin + '/api/manage/vault';
const password = 'synthetic test password for Vault';
const basic = 'Basic ' + btoa('test:synthetic-site-password');
const exampleDoc = (items = [], deleted = []) => ({ schema: 1, items, folders: [], deleted, purged: [], updatedAt: 1 });
const item = (secret, timestamp = 1) => ({
  id: 'test-item', name: 'Synthetic item', type: 'login', login: { password: secret, totp: 'synthetic-seed' }, updatedAt: timestamp,
});
function storage(map = new Map()) {
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
  };
}

function testEnv(t) {
  const env = { ...makeMigratedEnv(), BASIC_USER: 'test', BASIC_PASS: 'synthetic-site-password', DISABLE_RATE_LIMIT: 'true' };
  t.after(() => env._db.close());
  const map = new Map();
  env.img_url = {
    async get(key, opts) {
      const value = map.get(key);
      return value == null ? null : opts?.type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
    async list() { return { keys: [], list_complete: true }; },
    async getWithMetadata() { return null; },
  };
  return env;
}

function vaultFetch(env, auth = basic) {
  return async (url, init = {}) => {
    const headers = new Headers(init.headers);
    if (auth) headers.set('Authorization', auth);
    const request = new Request(new URL(url, origin), { ...init, headers });
    const context = { request, env, data: {} };
    const method = request.method.toLowerCase();
    const handler = route['onRequest' + method[0].toUpperCase() + method.slice(1)];
    const dispatch = i => middleware[i]
      ? middleware[i](Object.assign(context, { next: () => dispatch(i + 1) }))
      : handler(context);
    return dispatch(0);
  };
}

const request = (method, body, headers = {}) => ({
  method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('v2 backup authenticates its context and bounds KDF before derivation', async () => {
  const doc = exampleDoc([item('backup value')]);
  const context = { purpose: 'backup', id: VaultCore.uuid(), generation: 1, revision: 0, parent: '' };
  const sealed = await VaultCore.sealVault(doc, password, VaultCore.KDF_ITERATIONS, context);
  assert.equal(sealed.key.extractable, false);
  assert.equal(sealed.envelope.meta, undefined);
  assert.deepEqual((await VaultCore.openVault(password, sealed.envelope)).doc, doc);
  const other = expected => structuredClone(expected);
  const tampered = other(sealed.envelope);
  tampered.context.id = VaultCore.uuid();
  await assert.rejects(VaultCore.decryptVault(tampered, sealed.key));
  const badCipher = other(sealed.envelope);
  badCipher.ct = (badCipher.ct[0] === 'A' ? 'B' : 'A') + badCipher.ct.slice(1);
  await assert.rejects(VaultCore.decryptVault(badCipher, sealed.key));
  const badKdf = other(sealed.envelope);
  badKdf.kdf.iterations = VaultEnvelope.MAX_ITERATIONS + 1;
  await assert.rejects(VaultCore.openVault(password, badKdf), /信封无效/);
  await assert.rejects(VaultCore.openVault('different synthetic password', sealed.envelope));
});

test('SQLite v1 to v2 migration, versioned writes, legacy downgrade, stale DELETE and request controls', async t => {
  const env = testEnv(t);
  const fetch = vaultFetch(env);
  const doc = exampleDoc([item('legacy')]);
  const legacy = await VaultCore.sealVault(doc, password, 1000);
  assert.equal((await vaultFetch(env, null)(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://elsewhere.test' } })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'PUT', body: 'text', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await fetch(endpoint, request('PUT', { expectedRevision: '0' }))).status, 400);
  assert.equal((await fetch(endpoint, request('PUT', { expectedRevision: 0, pad: 'a'.repeat(3 * 1024 * 1024) }))).status, 413);
  assert.equal((await fetch(endpoint, request('PUT', { expectedRevision: 0, envelope: legacy.envelope }))).status, 200);
  const client = VaultSync.createClient({ storage: storage(), fetchImpl: fetch, protocol: 2 });
  const upgrade = await VaultCore.sealVault(doc, password);
  const r = await client.sync({ doc, key: legacy.key, kdf: legacy.kdf, revision: 1, upgrade });
  assert.equal(r.envelope.v, 2);
  assert.equal(r.revision, 2);
  assert.equal(r.envelope.context.parent, await VaultEnvelope.digest(legacy.envelope));
  assert.deepEqual((await VaultCore.openVault(password, r.envelope)).doc, doc);
  const meta = await (await fetch(endpoint + '?metaOnly=1')).json();
  assert.equal(meta.revision, r.revision);
  assert.equal(meta.digest, await VaultEnvelope.digest(r.envelope));
  assert.equal(Object.hasOwn(meta, 'envelope'), false);
  const beforePoll = client.readLocalState();
  const poll = await client.sync({ doc, key: upgrade.key, kdf: upgrade.kdf, revision: r.revision });
  assert.equal(poll.action, 'noop');
  assert.deepEqual(client.readLocalState(), beforePoll);
  const replay = await fetch(endpoint, request('PUT', { expectedRevision: 2, envelope: r.envelope }));
  assert.equal((await replay.json()).code, 'VAULT_CHAIN');
  const downgrade = await fetch(endpoint, request('PUT', { expectedRevision: 2, envelope: legacy.envelope }));
  assert.equal((await downgrade.json()).code, 'VAULT_UPGRADE_REQUIRED');
  assert.equal((await fetch(endpoint, request('DELETE', { expectedRevision: 1, confirm: 'delete' }))).status, 409);
  assert.equal((await fetch(endpoint, request('DELETE', { expectedRevision: 2 }))).status, 400);
  const olderSession = await createSession('test', env);
  env._db.prepare('UPDATE auth_sessions SET created_at = ?').run(Date.now() - 600_001);
  const cookieFetch = vaultFetch(env, null);
  const oldAuth = await cookieFetch(endpoint, request('DELETE', { expectedRevision: 2, confirm: 'delete' }, { Cookie: 'k_vault_session=' + olderSession }));
  assert.equal((await oldAuth.json()).code, 'VAULT_REAUTH');
  assert.equal((await fetch(endpoint, request('DELETE', { expectedRevision: 2, confirm: 'delete' }))).status, 200);
  assert.equal((await client.pull()).deleted, true);
});

test('client high-water detects stale headers and same-revision mismatches without overwriting last trusted state', async t => {
  const env = testEnv(t);
  const stock = vaultFetch(env);
  const local = storage();
  const doc = exampleDoc();
  const sealed = await VaultCore.sealVault(doc, password);
  let responseOverride;
  const fetchImpl = async (...args) => responseOverride ? Response.json(responseOverride) : stock(...args);
  const client = VaultSync.createClient({ storage: local, fetchImpl, protocol: 2 });
  const args = { doc, key: sealed.key, kdf: sealed.kdf, revision: 0, hasLocalChanges: true };
  const written = await client.sync(args);
  const before = client.readLocalState();
  responseOverride = { ok: true, exists: true, revision: 1, digest: '0'.repeat(64) };
  await assert.rejects(client.sync({ ...args, revision: written.revision, hasLocalChanges: false }), { code: 'VAULT_REPLAY' });
  responseOverride = { ok: true, exists: false, revision: 0 };
  await assert.rejects(client.sync({ ...args, revision: written.revision, hasLocalChanges: false }), { code: 'VAULT_REPLAY' });
  assert.deepEqual(client.readLocalState(), before);
});

test('concurrent secret edits retain both values and delete/edit retains a recoverable variant', async t => {
  const fetchImpl = vaultFetch(testEnv(t));
  const a = VaultSync.createClient({ storage: storage(), fetchImpl, protocol: 2 });
  const b = VaultSync.createClient({ storage: storage(), fetchImpl, protocol: 2 });
  const base = exampleDoc([item('before')]);
  const sealed = await VaultCore.sealVault(base, password);
  const args = { key: sealed.key, kdf: sealed.kdf };
  const initial = await a.sync({ ...args, doc: base, revision: 0, hasLocalChanges: true });
  await b.sync({ ...args, doc: base, revision: initial.revision });
  await a.sync({ ...args, doc: exampleDoc([item('first edit', 90000)]), revision: 1, hasLocalChanges: true });
  const merged = await b.sync({ ...args, doc: exampleDoc([item('second edit', 2)]), revision: 1, hasLocalChanges: true });
  assert.deepEqual(merged.doc.items.map(i => i.login.password).sort(), ['first edit', 'second edit']);
  const deletion = exampleDoc([], [{ ...item('before'), deletedAt: 100 }]);
  const conflict = VaultCore.mergeProtected(exampleDoc([item('edit', 2)]), deletion, base);
  assert.equal(conflict.deleted[0].id, 'test-item');
  assert.equal(conflict.items[0].login.password, 'edit');
  assert.notEqual(conflict.items[0].id, 'test-item');
});

test('security response headers and active upload MIME isolation preserve inert file delivery', async t => {
  const env = testEnv(t);
  const page = await globalHeaders({
    env, request: new Request(origin + '/vault.html'), next: () => new Response('Vault'),
  });
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-eval|script-src[^;]*unsafe-inline/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const content = 'Synthetic format isolation fixture';
  env.R2_BUCKET = { async get() { return { size: content.length, body: new Response(content).body }; } };
  await registerFileRecord(env, 'r2:sample.html', { storageType: 'r2', r2Key: 'sample.html', fileName: 'sample.html', fileSize: content.length, TimeStamp: 1 });
  const downloaded = await file({ request: new Request(origin + '/file/r2:sample.html'), env, params: { path: 'r2:sample.html' } });
  assert.equal(downloaded.headers.get('content-type'), 'application/octet-stream');
  assert.match(downloaded.headers.get('content-disposition'), /^attachment/);
  assert.match(downloaded.headers.get('content-security-policy'), /^sandbox/);
  assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await downloaded.text(), content);
});

test('offline draft survives a device key change and an unpersistable draft is reported', async t => {
  const fetchImpl = vaultFetch(testEnv(t));
  const a = VaultSync.createClient({ storage: storage(), fetchImpl, protocol: 2 });
  const bStore = storage();
  let offline = false;
  const b = VaultSync.createClient({ storage: bStore, protocol: 2, fetchImpl: (...args) => {
    if (offline) throw new TypeError('Synthetic offline state');
    return fetchImpl(...args);
  } });
  const doc = exampleDoc([item('original')]);
  const sealed = await VaultCore.sealVault(doc, password);
  const initial = await a.sync({ doc, key: sealed.key, kdf: sealed.kdf, revision: 0, hasLocalChanges: true });
  await b.sync({ doc, key: sealed.key, kdf: sealed.kdf, revision: initial.revision });
  const pendingDoc = exampleDoc([item('draft')]);
  const change = { doc: pendingDoc, key: sealed.key, kdf: sealed.kdf, revision: initial.revision, hasLocalChanges: true };
  offline = true;
  await assert.rejects(b.sync(change), /Synthetic offline/);
  assert.equal(b.readLocalState().pendingPush, true);
  const rotated = await VaultCore.sealVault(doc, 'Different synthetic main passphrase');
  await a.commitEnvelope(doc, rotated.key, rotated.kdf, await a.pull());
  offline = false;
  const conflict = await b.sync(change);
  assert.equal(conflict.action, 'reauth_required');
  assert.equal((await VaultCore.openVault(password, b.readRecovery().at(-1))).doc.items[0].login.password, 'draft');
  assert.equal(b.readLocalState().pendingPush, true);
  const failingStorage = {
    ...storage(),
    setItem(key) { if (key.endsWith(':pending')) throw Error('Synthetic quota'); },
  };
  const quota = VaultSync.createClient({ storage: failingStorage, fetchImpl, protocol: 2 });
  await assert.rejects(quota.sync(change), /无法保存本地密文/);
});

test('authenticated duplicate commits are idempotent in D1', async t => {
  const fetchImpl = vaultFetch(testEnv(t));
  const doc = exampleDoc();
  const sealed = await VaultCore.sealVault(doc, password);
  const client = VaultSync.createClient({ storage: storage(), fetchImpl, protocol: 2 });
  const first = await client.sync({ doc, key: sealed.key, kdf: sealed.kdf, revision: 0, hasLocalChanges: true });
  const repeated = await client.push({ envelope: first.envelope, expectedRevision: 0 });
  assert.equal(repeated.revision, 1);
  assert.equal((await client.pull()).revision, 1);
});
