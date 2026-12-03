import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as upgrade } from '../functions/api/admin/d1-upgrade.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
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
  await env.img_url.put('token_stat:fixture', JSON.stringify({ requestCount: 4 }));
  await env.img_url.put('paste:fixture', JSON.stringify({ content: 'legacy', createdAt: file.TimeStamp }));
  await env.img_url.put('vault:record:fixture', JSON.stringify({ envelope: vault, revision: 3 }));
  await env.img_url.put('audit:fixture', JSON.stringify({ event: 'FIXTURE', timestamp: Date.now() }));
  assert.equal((await request(env, 'start', false)).status, 401);
  assert.equal((await request(env)).phase, 'idle');
  assert.equal((await request(env, 'continue')).phase, 'idle');
  assert.equal((await request(env, 'start')).phase, 'checking');
  await assert.rejects(requireOperationalD1(env), { code: 'D1_UNAVAILABLE' });
  assert.equal((await request(env, 'pause')).phase, 'idle');
  await requireOperationalD1(env);

  assert.equal((await request(env, 'start')).phase, 'checking');
  const completed = await finishMigration(env);
  assert.equal(completed.phase, 'ready');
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
  await requireOperationalD1(env);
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

test('D1 outage permits compatibility but blocks an active migration or cutover', async t => {
  const env = fixture(t);
  const failing = { ...env, DB: { prepare() { throw new Error('simulated D1 outage'); } } };
  await requireOperationalD1(failing);
  await request(env, 'start');
  await assert.rejects(requireOperationalD1(failing), { code: 'D1_UNAVAILABLE' });
  await request(env, 'pause');
  await requireOperationalD1(failing);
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
