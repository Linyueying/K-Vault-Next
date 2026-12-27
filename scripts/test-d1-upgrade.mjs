import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as upgrade } from '../functions/api/admin/d1-upgrade.js';
import { requireOperationalD1, readD1Authority, recordD1Authority } from '../functions/utils/d1-authority.js';
import { prepareFileRecord } from '../functions/utils/metadata-d1.js';
import { resetSchemaCache } from '../functions/utils/schema.js';
import { clearShareOptions, patchShareOptions } from '../functions/utils/share-options.js';
import { makeMigratedEnv } from './test-utils.mjs';

function fixture(t) {
  resetSchemaCache();
  const env = { ...makeMigratedEnv(), BASIC_USER: 'admin', BASIC_PASS: 'local-fixture' };
  t.after(() => env._db.close());
  const records = new Map();
  env.img_url = {
    async get(key, type) {
      const value = records.get(key)?.value ?? null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async getWithMetadata(key) { return records.get(key) || { value: null, metadata: null }; },
    async put(key, value, { metadata } = {}) { records.set(key, { value, metadata }); },
    async delete(key) { records.delete(key); },
    async list({ cursor, limit }) {
      const names = [...records.keys()].sort().filter(name => !cursor || name > cursor);
      const keys = names.slice(0, limit).map(name => ({ name, metadata: records.get(name).metadata }));
      return { keys, list_complete: names.length <= limit, cursor: keys.at(-1)?.name };
    },
  };
  return env;
}

async function request(env, action, authenticated = true) {
  const request = new Request('https://example.test/api/admin/d1-upgrade', {
    method: action ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(authenticated ? { Authorization: 'Basic ' + btoa('admin:local-fixture') } : {}),
    },
    body: action && JSON.stringify({ action }),
  });
  const response = await admin({ request, env, next: () => upgrade({ request, env }) });
  if (response.status === 200) assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return { status: response.status, ...await response.json() };
}

async function advance(env, action, inProgress) {
  for (let step = 0; step < 30; step += 1) {
    const result = await request(env, action);
    assert.equal(result.status, 200, JSON.stringify(result));
    if (!inProgress(result)) return result;
  }
  assert.fail('Migration or cleanup did not reach a terminal state');
}

const file = {
  storageType: 'r2', r2Key: 'old.txt', fileName: 'old.txt', fileSize: 5,
  TimeStamp: 1700000000000, folderPath: 'notes', shareSlug: 'old-link', shareMaxDownloads: 10,
};
const vault = {
  v: 1,
  kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 10, salt: Buffer.alloc(16).toString('base64') },
  enc: { name: 'AES-GCM', tagLength: 128, iv: Buffer.alloc(12).toString('base64') },
  ct: Buffer.alloc(32).toString('base64'),
};
const finishMigration = env => advance(env, 'continue', status => status.phase === 'checking');
const finishCleanup = env => advance(env, 'cleanup', status => status.cleanup?.phase === 'running');

test('manual start, pause, multi-page migration, authority and cleanup', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  for (let i = 0; i < 251; i += 1) await env.img_url.put('config:fixture:' + i, 'keep');
  await env.img_url.put('r2:old.txt', '', { metadata: file });
  await env.img_url.put('dlc:r2:old.txt', '7');
  await env.img_url.put('share_slug:old-link', 'r2:old.txt');
  await env.img_url.put('folder:notes', '', { metadata: { folderMarker: true, folderPath: 'notes' } });
  await env.img_url.put('bundle:collection', '', { metadata: { fileIds: ['old.txt'], createdAt: file.TimeStamp } });
  await env.img_url.put('api_token:fixture', JSON.stringify({ tokenHash: 'hash', tokenSalt: 'salt', createdAt: file.TimeStamp }));
  await env.img_url.put('token_stat:fixture', JSON.stringify({ usageCount: 4 }));
  await env.img_url.put('paste:fixture', JSON.stringify({ content: 'legacy', createdAt: file.TimeStamp }));
  await env.img_url.put('vault:record:fixture', JSON.stringify({ envelope: vault, revision: 3 }));
  await env.img_url.put('audit:fixture', JSON.stringify({ event: 'FIXTURE', timestamp: Date.now() }));
  assert.equal((await request(env, 'start', false)).status, 401);
  const initial = await request(env);
  assert.equal(initial.phase, 'idle');
  assert.equal(initial.canConfigureLegacyWrite, false);
  assert.equal((await request({ ...env, KVAULT_REQUIRE_D1: '1' })).canConfigureLegacyWrite, false);
  const kvOnly = await request({ ...env, DB: undefined });
  assert.equal(kvOnly.phase, 'kv');
  assert.equal(kvOnly.canConfigureLegacyWrite, false);
  assert.equal((await request(env, 'continue')).phase, 'idle');
  const started = await request(env, 'start');
  assert.equal(started.phase, 'checking');
  assert.equal(started.canConfigureLegacyWrite, false);
  await assert.rejects(requireOperationalD1(env), { code: 'D1_UNAVAILABLE' });
  const paused = await request(env, 'pause');
  assert.equal(paused.phase, 'idle');
  assert.equal(paused.canConfigureLegacyWrite, false);
  await assert.rejects(requireOperationalD1(env), { code: 'D1_UNAVAILABLE' });

  assert.equal((await request(env, 'start')).phase, 'checking');
  const completed = await finishMigration(env);
  assert.equal(completed.phase, 'ready');
  assert.equal(completed.canConfigureLegacyWrite, false);
  assert.ok(completed.readyAt > 0);
  await requireOperationalD1(env);
  assert.equal(env._db.prepare('SELECT share_download_count FROM files WHERE id = ?').get('old.txt').share_download_count, 0);
  assert.equal(env._db.prepare('SELECT file_id FROM bundle_files').get().file_id, 'old.txt');
  assert.equal(env._db.prepare('SELECT request_count FROM token_stats').get().request_count, 4);
  assert.equal(env._db.prepare('SELECT content FROM pastes').get().content, 'legacy');
  assert.equal(env._db.prepare('SELECT revision FROM vault_records').get().revision, 3);
  assert.equal(env._db.prepare('SELECT event FROM audit_logs').get().event, 'FIXTURE');

  const cleanup = await finishCleanup(env);
  assert.deepEqual([cleanup.cleanup.phase, cleanup.cleanup.deleted, cleanup.cleanup.retained], ['done', 8, 0]);
  assert.equal(await env.img_url.get('r2:old.txt'), null);
  assert.equal(await env.img_url.get('dlc:r2:old.txt'), null);
  assert.equal(await env.img_url.get('share_slug:old-link'), null);
  assert.equal(await env.img_url.get('config:fixture:0'), 'keep');
});

test('unknown file origin, changed metadata and conflicting vault block cutover', async t => {
  const env = fixture(t);
  await prepareFileRecord(env, 'old.txt', 'r2:old.txt', file).run();
  await env.img_url.put('r2:old.txt', '', { metadata: { ...file, folderPath: 'new', sharePasswordHash: 'changed' } });
  await env.img_url.put('r2:missing.txt', '', { metadata: { ...file, fileName: 'missing.txt' } });
  for (const [id, revision] of [['newer', 2], ['same-revision', 1]]) {
    env._db.prepare('INSERT INTO vault_records (vault_key,revision,envelope,updated_at,byte_size) VALUES (?,1,?,1,1)')
      .run(id, JSON.stringify(vault));
    await env.img_url.put('vault:record:' + id, JSON.stringify({
      revision, envelope: { ...vault, ct: Buffer.alloc(32, 1).toString('base64') },
    }));
  }
  await request(env, 'start');
  const result = await finishMigration(env);
  assert.equal(result.phase, 'review');
  assert.deepEqual(result.conflicts, { file_metadata: 1, file_origin: 1, vault_revision: 2 });
  assert.equal(env._db.prepare('SELECT id FROM files WHERE id = ?').get('missing.txt'), undefined);
  assert.notEqual(await env.img_url.get('r2:old.txt'), null);
  await assert.rejects(requireOperationalD1(env), { code: 'D1_UNAVAILABLE' });
});

test('empty D1 bundles keep unproven KV members in review, even with trusted source enabled', async t => {
  for (const trusted of [false, true]) await t.test(trusted ? 'trusted original namespace' : 'dual-bound namespace', async t => {
    const env = fixture(t);
    if (trusted) env.KVAULT_LEGACY_KV_IMPORT = '1';
    await prepareFileRecord(env, 'old.txt', 'r2:old.txt', file).run();
    const candidates = ['missing-member', 'present-member'];
    for (const [i, slug] of candidates.entries()) {
      env._db.prepare("INSERT INTO bundles (slug, type, created_at) VALUES (?, 'files', ?)").run(slug, file.TimeStamp);
      await env.img_url.put('bundle:' + slug, '', {
        metadata: { fileIds: [i ? 'old.txt' : 'missing.txt'], createdAt: file.TimeStamp },
      });
      await env.img_url.put('bundle_slug:' + slug, slug);
    }
    await env.img_url.put('bundle:new-pure-kv', '', {
      metadata: { fileIds: ['old.txt'], createdAt: file.TimeStamp },
    });

    assert.equal((await request(env, 'start')).phase, 'checking');
    assert.equal((await request(env, 'continue', false)).status, 401);
    const result = await finishMigration(env);
    assert.equal(result.phase, 'review');
    assert.deepEqual(result.conflicts, trusted
      ? { bundle_members_unverified: 2 } : { bundle_members_unverified: 2, bundle_origin: 1 });
    assert.deepEqual(result.locators.filter(item => item.kind === 'bundle_members_unverified').map(item => item.locator).sort(),
      candidates.map(slug => createHash('sha256').update('bundle:' + slug).digest('hex').slice(0, 16)).sort());
    assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM bundles').get().n, trusted ? 3 : 2);
    const members = env._db.prepare('SELECT bundle_slug, file_id FROM bundle_files').all();
    assert.deepEqual(members.map(row => [row.bundle_slug, row.file_id]),
      trusted ? [['new-pure-kv', 'old.txt']] : []);
    assert.equal(await env.img_url.get('config:d1-authority'), null);
    assert.equal((await request(env, 'cleanup')).phase, 'review');
    for (const slug of candidates) {
      assert.equal(await env.img_url.get('bundle:' + slug), '');
      assert.equal(await env.img_url.get('bundle_slug:' + slug), slug);
    }
  });
});

test('old pending or staged authority is re-audited; confirmed authority is left alone', async t => {
  for (const [mode, staged, confirmed] of [
    ['pending v3 batch', false, false],
    ['staged v3 without authority', true, false],
    ['confirmed v3 authority', true, true],
    ['staged v3 with stale positive authority cache', true, false],
  ]) await t.test(mode, async t => {
    const env = fixture(t);
    const databaseId = 'fixture-database';
    env._db.prepare("INSERT INTO bundles (slug, type, created_at) VALUES ('ambiguous', 'files', ?)").run(file.TimeStamp);
    await env.img_url.put('bundle:ambiguous', '', {
      metadata: { fileIds: ['old.txt'], createdAt: file.TimeStamp },
    });
    await env.img_url.put('config:d1-migration', databaseId);
    if (confirmed || mode.includes('stale positive')) await env.img_url.put('config:d1-authority', JSON.stringify({ databaseId }));
    if (mode.includes('stale positive')) {
      assert.equal((await readD1Authority(env)).databaseId,databaseId);
      await env.img_url.delete('config:d1-authority');
    }
    const pending = [{ type: 'bundle', id: 'ambiguous', key: 'bundle:ambiguous', repairMembers: true }];
    const state = JSON.stringify({
      manual: true, active: !staged, complete: staged, lastPage: true,
      pending: staged ? [] : pending, verificationVersion: 3,
    });
    env._db.prepare(
      'INSERT INTO deployment_d1_upgrade (singleton, database_id, state, ready_at) VALUES (1, ?, ?, ?)'
    ).run(databaseId, state, staged ? file.TimeStamp : null);

    const result = await finishMigration(env);
    assert.equal(result.phase, confirmed ? 'ready' : 'review');
    assert.equal(env._db.prepare('SELECT ready_at FROM deployment_d1_upgrade').get().ready_at,
      confirmed ? file.TimeStamp : null);
    if (confirmed) await requireOperationalD1(env);
    else {
      assert.deepEqual(result.conflicts, { bundle_members_unverified: 1 });
      assert.equal(await env.img_url.get('config:d1-authority'), null);
    }
    assert.deepEqual(env._db.prepare('SELECT file_id FROM bundle_files').all(), []);
    assert.equal(await env.img_url.get('bundle:ambiguous'), '');
  });
});

test('cleanup retains conflicting metadata and can rescan after reconciliation', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  await env.img_url.put('r2:old.txt', '', { metadata: file });
  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  env._db.exec("UPDATE files SET folder_path = 'changed'");
  const first = await finishCleanup(env);
  assert.equal(first.cleanup.retained, 1);
  assert.notEqual(await env.img_url.get('r2:old.txt'), null);
  env._db.exec("UPDATE files SET folder_path = 'notes'");
  assert.equal((await request(env, 'cleanup_restart')).cleanup.phase, 'running');
  const second = await finishCleanup(env);
  assert.equal(second.cleanup.deleted, 1);
  assert.equal(await env.img_url.get('r2:old.txt'), null);
});

test('cleanup retains file metadata and its old count if the KV short link has another owner', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  await env.img_url.put('r2:old.txt', '', { metadata: file });
  await env.img_url.put('dlc:r2:old.txt', '7');
  await env.img_url.put('share_slug:old-link', 'r2:other.txt');
  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  const { cleanup } = await finishCleanup(env);
  assert.deepEqual([cleanup.deleted, cleanup.retained], [0, 1]);
  assert.notEqual(await env.img_url.get('r2:old.txt'), null);
  assert.equal(await env.img_url.get('dlc:r2:old.txt'), '7');
  assert.equal(await env.img_url.get('share_slug:old-link'), 'r2:other.txt');
});

test('cleanup removes only equivalent legacy bundle definitions and their own indexes', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  const expiresAt = Date.now() + 86_400_000;
  const folder = {
    type: 'folder', folderPath: 'notes', includeSubfolders: true, expiresAt,
    createdAt: file.TimeStamp, passwordSalt: 'fixture-salt', passwordHash: 'fixture-hash',
    label: '旧标题', description: '说明',
  };
  const files = { type: 'files', fileIds: ['one', 'two'], expiresAt, createdAt: file.TimeStamp };
  const mirrors = {
    exact: folder,
    'different-path': folder,
    'different-recursion': folder,
    'different-expiry': folder,
    'different-password': folder,
    'different-title': folder,
    'extra-member': files,
    'different-order': files,
    'different-index': files,
  };
  for (const [slug, metadata] of Object.entries(mirrors)) {
    await env.img_url.put('bundle:' + slug, '', { metadata });
    await env.img_url.put('bundle_slug:' + slug, slug);
  }
  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  env._db.exec(`
    UPDATE bundles SET folder_path = 'archive' WHERE slug = 'different-path';
    UPDATE bundles SET include_subfolders = 0 WHERE slug = 'different-recursion';
    UPDATE bundles SET expires_at = expires_at + 1000 WHERE slug = 'different-expiry';
    UPDATE bundles SET password_hash = 'replacement' WHERE slug = 'different-password';
    UPDATE bundles SET title = '另一标题' WHERE slug = 'different-title';
    INSERT INTO bundle_files (bundle_slug, position, file_id) VALUES ('extra-member', 2, 'extra');
    UPDATE bundle_files SET position = 1 - position WHERE bundle_slug = 'different-order';
  `);
  await env.img_url.put('bundle_slug:different-index', 'other-owner');

  const { cleanup } = await finishCleanup(env);
  assert.deepEqual([cleanup.deleted, cleanup.retained], [1, Object.keys(mirrors).length - 1]);
  assert.equal(await env.img_url.get('bundle:exact'), null);
  assert.equal(await env.img_url.get('bundle_slug:exact'), null);
  for (const slug of Object.keys(mirrors).filter(slug => slug !== 'exact')) {
    assert.notEqual(await env.img_url.get('bundle:' + slug), null, slug);
    assert.notEqual(await env.img_url.get('bundle_slug:' + slug), null, slug);
  }
  assert.equal(await env.img_url.get('bundle_slug:different-index'), 'other-owner');
  assert.equal(env._db.prepare("SELECT password_hash FROM bundles WHERE slug = 'different-password'").get().password_hash, 'replacement');
});

test('cleanup preserves changed credentials, paste settings, usage, folders, and disappeared audit rows', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  const ts = file.TimeStamp;
  const secret = 'fixture-token-hash-must-not-appear';
  const body = 'fixture-paste-body-must-not-appear';
  const token = {
    tokenHash: secret, tokenSalt: 'fixture-salt', createdAt: ts, enabled: true,
    scopes: ['read'], policies: { paths: ['notes'] },
  };
  const paste = { content: body, language: 'text', size: body.length, passwordSalt: 'salt',
    passwordHash: 'hidden', createdAt: ts };
  await env.img_url.put('api_token:changed', JSON.stringify(token));
  await env.img_url.put('api_token:aligned', JSON.stringify(token));
  await env.img_url.put('api_token:newer', JSON.stringify(token));
  await env.img_url.put('paste:changed', JSON.stringify(paste));
  await env.img_url.put('paste:aligned', JSON.stringify(paste));
  await env.img_url.put('token_stat:changed', JSON.stringify({
    usageCount: 12, lastUsedAt: ts + 2, lastFailureAt: ts, lastTouchAt: ts + 2, lastOperation: 'read',
  }));
  await env.img_url.put('token_stat:newer', JSON.stringify({ requestCount: 4, lastUsedAt: ts, lastOperation: 'read' }));
  await env.img_url.put('folder:notes', '', { metadata: { folderMarker: true, folderPath: 'notes' } });
  await env.img_url.put('audit:missing', JSON.stringify({ event: 'RECEIPT_ONLY', timestamp: Date.now() }));

  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  assert.equal(env._db.prepare("SELECT request_count FROM token_stats WHERE token_id = 'changed'").get().request_count, 12);
  env._db.exec(`
    UPDATE api_tokens SET scopes = '[]', enabled = 0 WHERE token_id = 'changed';
    UPDATE pastes SET password_salt = NULL, password_hash = NULL WHERE paste_id = 'changed';
    UPDATE token_stats SET last_failure_at = 0 WHERE token_id = 'changed';
    UPDATE token_stats SET request_count = 5, last_used_at = last_used_at + 1,
      last_operation = 'write' WHERE token_id = 'newer';
    UPDATE files SET trashed_at = 1 WHERE is_folder = 1;
    DELETE FROM audit_logs WHERE event = 'RECEIPT_ONLY';
  `);

  const conflicting = ['api_token:changed', 'paste:changed', 'token_stat:changed', 'folder:notes', 'audit:missing'];
  const gone = ['api_token:aligned', 'api_token:newer', 'paste:aligned', 'token_stat:newer'];
  const { cleanup } = await finishCleanup(env);
  assert.deepEqual([cleanup.deleted, cleanup.retained], [gone.length, conflicting.length]);
  for (const key of conflicting) assert.notEqual(await env.img_url.get(key), null, key);
  for (const key of gone) assert.equal(await env.img_url.get(key), null, key);
  const expected = conflicting.map(key => createHash('sha256').update(key).digest('hex').slice(0, 16)).sort();
  assert.deepEqual(cleanup.locators.map(item => item.locator).sort(), expected);
  const output = JSON.stringify(await request(env));
  for (const material of [...conflicting, body, secret]) assert.ok(!output.includes(material));
});

test('upgrade diagnostics give bounded opaque references only through the authenticated endpoint', async t => {
  const env = fixture(t);
  const keys = new Map();
  async function seed(key, kind, record, metadata) {
    keys.set(key, kind);
    await env.img_url.put(key, record ? JSON.stringify(record) : '', { metadata });
  }
  for (let i = 0; i < 12; i += 1) {
    const name = 'private-example-' + i;
    await seed('api_token:' + name, 'token_origin', { tokenHash: 'private-credential-digest', tokenSalt: 'salt' });
    await seed('bundle:' + name, 'bundle_origin', null, { createdAt: file.TimeStamp, fileIds: ['old.txt'] });
    await seed('folder:' + name, 'folder_origin', null, { folderMarker: true, folderPath: name });
    await seed('paste:' + name, 'paste_origin', { content: 'private-message-body' });
    await seed('r2:' + name, 'file_origin', null, { ...file, fileName: name, shareSlug: null });
  }
  const unauthenticated = await request(env, undefined, false);
  assert.equal(unauthenticated.status, 401);
  assert.ok(!('locators' in unauthenticated));
  await request(env, 'start');
  const status = await finishMigration(env);
  assert.equal(status.phase, 'review');
  assert.deepEqual(status.conflicts, {
    token_origin: 12, bundle_origin: 12, folder_origin: 12, paste_origin: 12, file_origin: 12,
  });
  assert.equal(status.locators.length, 16);
  assert.equal(status.locators.filter(item => item.kind === 'token_origin').length, 4);
  const known = new Map([...keys].map(([key, kind]) => [createHash('sha256').update(key).digest('hex').slice(0, 16), kind]));
  for (const { kind, locator } of status.locators) assert.equal(known.get(locator), kind);
  assert.equal(new Set(status.locators.map(item => item.locator)).size, status.locators.length);
  assert.deepEqual((await request(env)).locators, status.locators);
  const denied = await request(env, undefined, false);
  assert.equal(denied.status, 401);
  assert.doesNotMatch(JSON.stringify(denied), /locators|private-example|private-credential-digest/);
  const output = JSON.stringify(status);
  assert.doesNotMatch(output, /private-example|private-credential-digest|private-message-body/);
});

test('D1 outage blocks ordinary business before migration, after pause and after cutover', async t => {
  const env = fixture(t);
  const failing = { ...env, DB: { prepare() { throw new Error('simulated D1 outage'); } } };
  await assert.rejects(requireOperationalD1(failing), { code: 'D1_UNAVAILABLE' });
  await request(env, 'start');
  await assert.rejects(requireOperationalD1(failing), { code: 'D1_UNAVAILABLE' });
  await request(env, 'pause');
  await assert.rejects(requireOperationalD1(failing), { code: 'D1_UNAVAILABLE' });
  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  await assert.rejects(requireOperationalD1(failing), { code: 'D1_UNAVAILABLE' });
});

test('share edits and revocation preserve content hash and historical data after cutover', async t => {
  const env = fixture(t);
  await prepareFileRecord(env, 'old.txt', 'r2:old.txt', { ...file, contentSha: 'fixture-sha' }).run();
  env._db.exec('UPDATE files SET share_download_count = 7');
  await request(env, 'start');
  assert.equal((await finishMigration(env)).phase, 'ready');
  const patched = await patchShareOptions(env, 'r2:old.txt', file, { title: 'new title' });
  let row = env._db.prepare('SELECT * FROM files').get();
  assert.equal(row.share_title, 'new title');
  assert.equal(row.content_sha, 'fixture-sha');
  assert.equal(row.share_download_count, 7);
  await clearShareOptions(env, 'r2:old.txt', patched);
  row = env._db.prepare('SELECT * FROM files').get();
  assert.equal(row.share_slug, null);
  assert.equal(row.share_max_downloads, 0);
  assert.equal(row.content_sha, 'fixture-sha');
  assert.equal(row.share_download_count, 7);
});

test('legacy same-content files preserve independent fingerprints and identity during migration', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  for (const [id, slug] of [['r2:duplicate-a','copy-a'], ['r2:duplicate-b','copy-b']]) {
    await env.img_url.put(id, '', { metadata: { ...file, r2Key: id.slice(3), fileName: id.slice(3),
      shareSlug: slug, contentSha: 'fixture-duplicate-sha' } });
  }
  assert.equal((await request(env, 'start')).phase, 'checking');
  assert.equal((await finishMigration(env)).phase, 'ready');
  const rows = env._db.prepare('SELECT kv_key,share_slug,content_sha FROM files ORDER BY kv_key').all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => [row.kv_key,row.share_slug,row.content_sha]), [
    ['r2:duplicate-a','copy-a','fixture-duplicate-sha'], ['r2:duplicate-b','copy-b','fixture-duplicate-sha'],
  ]);
});

test('authority confirmation reads fresh markers and cannot overwrite or claim with stale cache',async t=>{
  const id='fixture-original';
  const marker='config:d1-authority',maintenance='config:d1-migration';
  const ready=env=>env._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run(id,file.TimeStamp);
  {
    const env=fixture(t);ready(env);
    await env.img_url.put(marker,JSON.stringify({databaseId:id}));
    await env.img_url.put(maintenance,id);
    assert.equal((await readD1Authority(env)).databaseId,id);
    await env.img_url.delete(marker);
    // Explicit confirmation must not mistake the old positive cache for an
    // actually persisted marker. The matching maintenance and ready row prove this owner.
    await recordD1Authority(env,id);
    assert.equal((await env.img_url.get(marker,'json')).databaseId,id);
    const originalMarker=await env.img_url.get(marker);
    await recordD1Authority(env,id);
    assert.equal(await env.img_url.get(marker),originalMarker);
    await requireOperationalD1(env);
  }
  {
    const env=fixture(t);ready(env);
    assert.equal(await readD1Authority(env),null);
    await env.img_url.put(maintenance,id);
    const conflict=JSON.stringify({databaseId:'other-fixture'});
    await env.img_url.put(marker,conflict);
    await assert.rejects(recordD1Authority(env,id),{code:'D1_UNAVAILABLE'});
    assert.equal(await env.img_url.get(marker),conflict);
  }
  {
    const env=fixture(t);ready(env);
    await assert.rejects(recordD1Authority(env,id),{code:'D1_UNAVAILABLE'});
    await env.img_url.put(maintenance,'other-fixture');
    await assert.rejects(recordD1Authority(env,id),{code:'D1_UNAVAILABLE'});
    await env.img_url.put(maintenance,id);
    env._db.prepare('UPDATE deployment_d1_upgrade SET ready_at=NULL').run();
    await assert.rejects(recordD1Authority(env,id),{code:'D1_UNAVAILABLE'});
    assert.equal(await env.img_url.get(marker),null);
  }
});

const telegramFixtureId = character => character.repeat(48);
const telegramIndex = (extra = {}) => ({
  storageType: 'telegram', fileName: 'clip.bin', fileSize: 48,
  chunked: true, TimeStamp: 1700000000000, folderPath: 'photos', ...extra,
});

test('Telegram migration admits complete long value manifests and independently readable ordinary legacy IDs', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  const index = telegramIndex({fileSize: 192});
  const telegramChunks = Array.from({length: 48}, (_, i) => ({
    i, size: 4, fileId: telegramFixtureId(String(i % 10)) + i,
  }));
  const complete = {
    ...index, telegramChunked: true, telegramChunks, telegramChunkSize: 4,
    telegramFileId: telegramChunks[0].fileId,
  };
  const serialized = JSON.stringify(complete);
  assert.ok(Buffer.byteLength(serialized) > 1024);
  await env.img_url.put('telegram:tg_fixture.bin', serialized, {metadata: index});
  // Old ordinary direct link and an assembled (not virtual) chunk upload.
  // Neither needs a message ID that would make it deletable.
  const ordinary = telegramIndex();
  const ordinaryKey = telegramFixtureId('A') + '.bin';
  await env.img_url.put(ordinaryKey, '', {metadata: ordinary});
  const explicitOrdinaryKey = telegramFixtureId('Z') + '.bin';
  await env.img_url.put(explicitOrdinaryKey, '', {metadata: {...ordinary, telegramChunked:false}});
  const providerFileId = 'tg_' + 'L'.repeat(45);
  const providerKey = providerFileId + '.bin';
  await env.img_url.put(providerKey, '', {
    metadata:{...ordinary, telegramChunked:false, telegramFileId:providerFileId},
  });
  await env.img_url.put('doc:assembled.bin', '', {
    metadata: telegramIndex({telegramFileId: telegramFixtureId('B')}),
  });
  assert.equal((await request(env, 'start')).phase, 'checking');
  const completed = await finishMigration(env);
  assert.equal(completed.phase, 'ready');
  const row = env._db.prepare("SELECT storage_extra FROM files WHERE id='tg_fixture.bin'").get();
  assert.deepEqual(JSON.parse(row.storage_extra).telegramChunks, telegramChunks);
  assert.equal(env._db.prepare('SELECT kv_key FROM files WHERE id=?').get(ordinaryKey).kv_key, ordinaryKey);
  assert.equal(JSON.parse(env._db.prepare("SELECT storage_extra FROM files WHERE id='assembled.bin'").get().storage_extra).telegramFileId,
    telegramFixtureId('B'));
  assert.equal(JSON.parse(env._db.prepare('SELECT storage_extra FROM files WHERE id=?')
    .get(explicitOrdinaryKey).storage_extra).telegramChunked, false, 'validate a copy; preserve the recorded false marker');
  assert.equal(JSON.parse(env._db.prepare('SELECT storage_extra FROM files WHERE id=?')
    .get(providerKey).storage_extra).telegramFileId, providerFileId,
    'a real ordinary locator may start with tg_ without having a generated virtual ID shape');
  const cleanup = await finishCleanup(env);
  assert.deepEqual([cleanup.cleanup.deleted, cleanup.cleanup.retained], [5, 0]);
});

test('Telegram migration cannot promote erased manifests, virtual first-part locators or invalid manifests', async t => {
  const env = fixture(t);
  env.KVAULT_LEGACY_KV_IMPORT = '1';
  const index = telegramIndex();
  const bad = [
    ['doc:fixture-chunk.bin', '', index],
    ['telegram:tg_erased.bin', '', {...index, telegramFileId: telegramFixtureId('C')}],
    ['telegram:tg_wrong-size.bin', JSON.stringify({...index, telegramChunked: true,
      telegramChunks: [{i: 0, size: 32, fileId: telegramFixtureId('D')}]}), index],
    ['telegram:tg_bad-index.bin', JSON.stringify({...index, telegramChunked: true,
      telegramChunks: [{i: 1, size: 48, fileId: telegramFixtureId('E')}]}), index],
    ['telegram:tg_false.bin', '', {...index, telegramChunked:false, telegramFileId:telegramFixtureId('I')}],
    ['doc:tg_' + 'a'.repeat(32) + '.bin', '', {...index, telegramChunked:false, telegramFileId:telegramFixtureId('M')}],
    ['doc:tg_1700000000000_abcdef.bin', '', {...index, telegramFileId:telegramFixtureId('N')}],
    [telegramFixtureId('J') + '.bin', JSON.stringify({...index, telegramChunked:false,
      telegramChunks:[{i:0,size:48,fileId:telegramFixtureId('J')}]}), index],
    [telegramFixtureId('K') + '.bin', '', {...index, telegramChunked:false, telegramChunkSize:48,
      telegramFileId:telegramFixtureId('K')}],
  ];
  for (const [key, value, metadata] of bad) await env.img_url.put(key, value, {metadata});
  await request(env, 'start');
  const completed = await finishMigration(env);
  assert.equal(completed.phase, 'review');
  assert.equal(completed.conflicts.file_metadata, bad.length);
  assert.equal(env._db.prepare('SELECT ready_at FROM deployment_d1_upgrade').get().ready_at, null);
  assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 0);
  assert.equal(await env.img_url.get('config:d1-authority'), null);
  assert.equal((await request(env, 'cleanup')).phase, 'review');
  for (const [key, value, metadata] of bad)
    assert.deepEqual(await env.img_url.getWithMetadata(key), {value, metadata});
});

test('v4 interrupted Telegram verification is rechecked before publishing authority', async t => {
  for (const staged of [false, true]) await t.test(staged ? 'ready timestamp without authority' : 'already scanned but incomplete', async t => {
    const env = fixture(t);
    const databaseId = 'telegram-fixture-db';
    const key = 'doc:fixture-chunk.bin', metadata = telegramIndex();
    // Old implementation had already accepted this incomplete row: a
    // pending batch or a lost authority publication must not skip rechecking.
    await prepareFileRecord(env, 'fixture-chunk.bin', key, metadata).run();
    await env.img_url.put(key, '', {metadata});
    await env.img_url.put('config:d1-migration', databaseId);
    env._db.prepare(
      'INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,?,?)'
    ).run(databaseId, JSON.stringify({
      manual:true, active:!staged, complete:true, lastPage:true,
      pending:[], verificationVersion:4,
    }), staged ? file.TimeStamp : null);
    const result = await finishMigration(env);
    assert.equal(result.phase, 'review');
    assert.deepEqual(result.conflicts, {file_metadata:1});
    assert.equal(await env.img_url.get('config:d1-authority'), null);
    assert.equal(env._db.prepare('SELECT ready_at FROM deployment_d1_upgrade').get().ready_at, null);
    assert.deepEqual(await env.img_url.getWithMetadata(key), {value:'',metadata});
  });
});

test('already-ready cleanup retains damaged Telegram sources and an unequal D1 locator without changing readiness', async t => {
  const env = fixture(t);
  // Reproduce an old version that had already accepted the damaged mirror.
  // This does not restart or rewrite the established cutover state.
  assert.equal((await request(env, 'start')).phase, 'checking');
  const ready = await finishMigration(env);
  assert.equal(ready.phase, 'ready');
  const damaged = telegramIndex({shareSlug:'legacy-source'});
  const damagedKey = 'doc:fixture-chunk.bin';
  await prepareFileRecord(env, 'fixture-chunk.bin', damagedKey, damaged).run();
  await env.img_url.put(damagedKey, '', {metadata: damaged});
  await env.img_url.put('share_slug:legacy-source', damagedKey);
  await env.img_url.put('dlc:'+damagedKey, '3');
  const ordinaryKey = telegramFixtureId('F') + '.bin';
  const ordinary = telegramIndex({chunked:false});
  await prepareFileRecord(env, ordinaryKey, ordinaryKey,
    {...ordinary, telegramFileId: telegramFixtureId('G')}).run();
  await env.img_url.put(ordinaryKey, '', {metadata: ordinary});
  // The same Telegram file_id, but different provider scoping (an added
  // Collect pin that the ordinary legacy source does not contain).
  const pinnedKey = telegramFixtureId('H') + '.bin';
  const pinned = telegramIndex({telegramFileId: telegramFixtureId('H'), chunked:false});
  await prepareFileRecord(env, pinnedKey, pinnedKey,
    {...pinned, collectTelegram:{botId:'123456',chatId:'-999999'}}).run();
  await env.img_url.put(pinnedKey, '', {metadata:pinned});
  const final = await finishCleanup(env);
  assert.equal(final.phase, 'ready');
  assert.equal(final.readyAt, ready.readyAt);
  assert.deepEqual([final.cleanup.deleted, final.cleanup.retained], [0, 3]);
  assert.deepEqual(await env.img_url.getWithMetadata(damagedKey), {value:'', metadata:damaged});
  assert.equal(await env.img_url.get('share_slug:legacy-source'), damagedKey);
  assert.equal(await env.img_url.get('dlc:'+damagedKey), '3');
  assert.deepEqual(await env.img_url.getWithMetadata(ordinaryKey), {value:'', metadata:ordinary});
  assert.deepEqual(await env.img_url.getWithMetadata(pinnedKey), {value:'', metadata:pinned});
});
