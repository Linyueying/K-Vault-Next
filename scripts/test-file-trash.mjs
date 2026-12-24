import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequestGet, onRequestPost } from '../functions/api/manage/trash.js';
import { onRequest as authMiddleware } from '../functions/api/manage/_middleware.js';
import { onRequest as download } from '../functions/file/[[path]].js';
import { onRequest as shareInfo } from '../functions/api/share-info.js';
import { onRequest as downloadThumb } from '../functions/thumb/[[path]].js';
import { onRequest as hardDelete } from '../functions/api/manage/delete/[id].js';
import { listFilesPage } from '../functions/utils/file-list.js';
import { listRecordsInFolder, registerFileRecord } from '../functions/utils/file-record.js';
import { createSignedTelegramFileId } from '../functions/utils/telegram.js';
import { showFiles } from '../functions/utils/show.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { findDuplicate } from '../functions/utils/dedup-index.js';

const origin = 'https://example.test';

function fakeKv() {
  const records = new Map();
  return {
    records,
    getWithMetadata: async key => records.get(key) || { metadata: null, value: null },
    get: async (key, type) => {
      const value = records.get(key)?.value ?? null;
      return type === 'json' && value != null ? JSON.parse(value) : value;
    },
    put: async (key, value, { metadata } = {}) => records.set(key, { metadata, value }),
    delete: async key => records.delete(key),
    list: async ({ prefix = '' } = {}) => ({
      keys: [...records].filter(([key]) => key.startsWith(prefix))
        .map(([name, { metadata }]) => ({ name, metadata })),
      list_complete: true,
    }),
  };
}

function manage(env, body, { loggedIn = true, source = origin, offset = 0 } = {}) {
  const headers = new Headers({ 'Content-Type': 'application/json', Origin: source });
  if (loggedIn) headers.set('Authorization', 'Basic ' + btoa('admin:password'));
  const request = new Request(origin + '/api/manage/trash?offset=' + offset, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  });
  const context = { env, request, data: {} };
  context.next = () => (body ? onRequestPost(context) : onRequestGet(context));
  return authMiddleware[0]({ ...context, next: () => authMiddleware[1](context) });
}

function fileRequest(handler, env, id, prefix = '/file/') {
  return handler({ env, request: new Request(origin + prefix + encodeURIComponent(id)), params: { path: id } });
}

test('D1 trash preserves the original row and prevents cached downloads until restored', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const kv = fakeKv();
  let backendDeletes = 0;
  const deletedObjects = [];
  const env = {
    DB, img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'password', DISABLE_RATE_LIMIT: 'true',
    R2_BUCKET: { async delete(key) { backendDeletes++; deletedObjects.push(key); } },
  };
  const id = 'r2:trash-test.png';
  const metadata = {
    fileName: '原始.png', fileSize: 5, TimeStamp: 12345, folderPath: 'photos/archive',
    storageType: 'r2', r2Key: 'trash-test.png', shareSlug: 'original-link', shareTitle: '原始分享', contentSha: 'same-content',
  };
  assert.equal((await registerFileRecord(env, id, metadata)).ok, true);
  _db.prepare("UPDATE files SET share_download_count = 4 WHERE id = 'trash-test.png'").run();
  await kv.put(id, JSON.stringify({ metadata }), { metadata });

  // Simulate cached bytes at a different edge location. The local purge cannot remove them.
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: {
    async match() { return new Response('bytes', { headers: { 'Content-Type': 'image/png' } }); },
    async delete() { return false; },
  } };
  t.after(() => { globalThis.caches = oldCaches; });
  assert.equal((await fileRequest(download, env, id)).headers.get('X-KVault-Byte-Cache'), 'HIT');

  assert.equal((await manage(env, { id, action: 'trash' }, { loggedIn: false })).status, 401);
  assert.equal((await manage(env, { id, action: 'trash' }, { source: 'https://other.test' })).status, 403);
  _db.exec(`CREATE TRIGGER fail_trash BEFORE UPDATE OF trashed_at ON files
    WHEN NEW.trashed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'Injected D1 failure'); END`);
  assert.equal((await manage(env, { id, action: 'trash' })).status, 500);
  assert.equal(kv.records.get(id).metadata.trashedAt, undefined);
  _db.exec('DROP TRIGGER fail_trash');

  const put = kv.put;
  kv.put = async (key, ...args) => {
    if (key === id) throw new Error('Injected KV failure');
    return put(key, ...args);
  };
  const moved = await (await manage(env, { id, action: 'trash' })).json();
  assert.equal(kv.records.get(id).metadata.trashedAt, undefined);
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.equal(_db.prepare('SELECT pending FROM file_trash_mirror WHERE file_id = ?').get('trash-test.png').pending, 1);
  kv.put = put;
  const { trashedAt } = moved.entry;
  assert.equal(moved.entry.folderPath, metadata.folderPath);
  assert.equal((await (await manage(env, { id, action: 'trash' })).json()).entry.trashedAt, trashedAt);
  assert.deepEqual((await (await manage(env)).json()).entries, [{ ...moved.entry, purging: false }]);
  assert.deepEqual((await listFilesPage(env)).keys, []);
  assert.deepEqual((await listRecordsInFolder(env, metadata.folderPath)).files, []);
  assert.equal((await showFiles(env, [id])).get(id), null);
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.equal((await fileRequest(download, env, 'trash-test.png')).status, 404);
  assert.equal((await fileRequest(downloadThumb, env, id, '/thumb/')).status, 404);
  const share = () => shareInfo({ env, request: new Request(origin + '/api/share-info?s=original-link') });
  assert.equal((await share()).status, 404);
  assert.equal((await hardDelete({ env, request: new Request(origin + '/api/manage/delete', { method: 'DELETE' }), params: { id } })).status, 409);
  assert.equal(backendDeletes, 0);
  assert.equal((await registerFileRecord(env, 'r2:copy.png', {
    ...metadata, fileName: 'copy.png', r2Key: 'copy.png', shareSlug: null,
  })).ok, true);
  assert.equal((await manage(env, { id, action: 'restore', trashedAt: trashedAt + 1 })).status, 409);
  assert.equal((await manage(env, { id, action: 'restore', trashedAt })).status, 200);
  assert.equal((await manage(env, { id, action: 'restore', trashedAt })).status, 200);
  assert.deepEqual((await (await manage(env)).json()).entries, []);
  assert.equal((await listFilesPage(env)).keys.find(key => key.name === id).metadata.folderPath, metadata.folderPath);
  assert.equal((await fileRequest(download, env, id)).status, 200);
  assert.equal((await share()).status, 200);
  const restored = _db.prepare("SELECT * FROM files WHERE id = 'trash-test.png'").get();
  assert.equal(restored.share_download_count, 4);
  assert.equal(restored.share_title, metadata.shareTitle);
  assert.equal(restored.trashed_at, null);
  assert.deepEqual(_db.prepare("SELECT id FROM files WHERE content_sha = 'same-content' ORDER BY id").all().map(row => row.id),
    ['copy.png', 'trash-test.png']);
  assert.equal((await findDuplicate(env, 'same-content')).kvKey, 'r2:copy.png');
  assert.deepEqual(kv.records.get(id), { value: JSON.stringify({ metadata }), metadata });
  const again = await manage(env, { id, action: 'trash' });
  assert.equal(again.status, 200);
  const nextTrash = (await again.json()).entry.trashedAt;
  assert.equal((await manage(env, { id, action: 'purge', trashedAt: nextTrash })).status, 200);
  assert.equal(backendDeletes, 1);
  assert.deepEqual(deletedObjects, ['trash-test.png']);
  assert.equal((await findDuplicate(env, 'same-content')).kvKey, 'r2:copy.png');
});

test('KV-only trash can be restored using the bare ID while preserving the raw payload', async () => {
  const kv = fakeKv();
  const env = { img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'password', DISABLE_RATE_LIMIT: 'true' };
  const id = 's3:legacy.txt';
  const metadata = { fileName: '遗留文件.txt', TimeStamp: 54321, storageType: 's3', folderPath: 'old/folder' };
  const value = JSON.stringify({ s3Key: 'original-object' });
  await kv.put(id, value, { metadata });

  const moved = await (await manage(env, { id: 'legacy.txt', action: 'trash' })).json();
  assert.equal(moved.success, true);
  assert.equal(moved.entry.id, id);
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.deepEqual((await listFilesPage(env)).keys, []);
  assert.deepEqual((await (await manage(env)).json()).entries, [moved.entry]);

  assert.equal((await manage(env, { id, action: 'restore', trashedAt: moved.entry.trashedAt })).status, 200);
  assert.deepEqual(kv.records.get(id), { value, metadata });
  assert.deepEqual((await (await manage(env)).json()).entries, []);
  assert.equal((await listFilesPage(env)).keys[0].name, id);
});

test('D1 purge revokes the signed link even when Telegram rejects deletion', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const kv = fakeKv();
  const env = {
    DB, img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'password', DISABLE_RATE_LIMIT: 'true',
    TG_BOT_TOKEN: 'fixture-token', TG_CHAT_ID: '-10012345',
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input));
    return Response.json({ ok: false, description: "Bad Request: message can't be deleted" }, { status: 400 });
  });
  const id = 'telegram-stalled.zip';
  const metadata = {
    storageType: 'telegram', fileName: 'archive.zip', fileSize: 5, TimeStamp: 12345,
    telegramFileId: 'telegram-stalled', telegramMessageId: 590, telegramChatId: env.TG_CHAT_ID, shareSlug: 'telegram-archive',
  };
  const signedId = await createSignedTelegramFileId({ fileId: 'telegram-stalled', fileExtension: 'zip' }, env);
  assert.ok(signedId);
  assert.equal((await registerFileRecord(env, id, metadata)).ok, true);
  await kv.put(id, '', { metadata });
  await kv.put('share_slug:telegram-archive', id);
  await kv.put('thumb:' + id, 'thumbnail');
  const { entry } = await (await manage(env, { id, action: 'trash' })).json();
  const purge = { id, action: 'purge', trashedAt: entry.trashedAt };
  const response = await manage(env, purge);
  assert.equal(response.status, 502);
  const { telegramCleanup } = await response.json();
  assert.deepEqual(telegramCleanup, { confirmed: 0, unconfirmed: 1, shared: 0, incomplete: false, reasons: ['rejected'] });
  assert.equal((await (await manage(env)).json()).entries[0].purging, true);
  assert.deepEqual((await listFilesPage(env)).keys, []);
  const pending = _db.prepare('SELECT purge_started, storage_extra, file_name FROM files WHERE id = ?').get(id);
  assert.equal(pending.purge_started, 1);
  assert.equal(JSON.parse(pending.storage_extra).telegramMessageId, 590);
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.equal((await fileRequest(download, env, signedId)).status, 404);
  assert.deepEqual(requests, ['https://api.telegram.org/botfixture-token/deleteMessage']);

  globalThis.fetch = async () => Response.json({ ok: true, result: true });
  assert.equal((await manage(env, purge)).status, 200);
  assert.equal((await manage(env, purge)).status, 200);
  assert.equal(kv.records.has(id), false);
  assert.equal(kv.records.has('share_slug:telegram-archive'), false);
  assert.equal(kv.records.has('thumb:' + id), false);
  assert.equal((await fileRequest(download, env, signedId)).status, 404);

});

test('KV folder purge reports successful Telegram cleanup and still removes R2 objects', async t => {
  const kv = fakeKv();
  const blobDeletes = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input));
    return Response.json({ ok: true, result: true });
  });
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const env = {
    img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'password', DISABLE_RATE_LIMIT: 'true',
    TG_BOT_TOKEN: 'fixture-token', TG_CHAT_ID: '-10012345',
    R2_BUCKET: { async delete(key) { blobDeletes.push(key); } },
  };
  const operation = 'tree:00000000-0000-4000-8000-000000000001';
  const id = 'telegram-folder.zip';
  const signedId = await createSignedTelegramFileId({ fileId: 'telegram-folder', fileExtension: 'zip' }, env);
  assert.ok(signedId);
  const writes = [];
  const put = kv.put;
  kv.put = async (key, value, options) => {
    if (key === id) writes.push(options);
    return put(key, value, options);
  };
  await kv.put(id, 'manifest', { metadata: {
    storageType: 'telegram', fileName: 'archive.zip', fileSize: 10, folderPath: 'mixed',
    telegramChunked: true, telegramChunks: [{ msgId: 589 }, { msgId: 590 }], telegramChatId: env.TG_CHAT_ID, TimeStamp: start,
  } });
  await kv.put('r2:folder-object', '', { metadata: {
    storageType: 'r2', r2Key: 'folder-object', fileName: 'r2.txt', fileSize: 2, folderPath: 'mixed', TimeStamp: start,
  } });
  const cleanupResults = [];
  async function finish(body) {
    for (let step = 0; step < 40; step += 1) {
      now += 2000;
      const response = await manage(env, body);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      if (result.telegramCleanup) cleanupResults.push(result.telegramCleanup);
      if (!result.pending) return result;
      body = { kind: 'folder', id: operation, action: 'resume', trashedAt: result.entry.trashedAt };
    }
    assert.fail('Folder operation did not complete');
  }
  const { entry } = await finish({ kind: 'folder', id: 'mixed', action: 'trash', operation });
  assert.equal((await finish({ kind: 'folder', id: operation, action: 'purge', trashedAt: entry.trashedAt })).completedAction, 'purge');
  assert.deepEqual(blobDeletes, ['folder-object']);
  assert.deepEqual((await (await manage(env)).json()).entries, []);
  assert.equal(writes.at(-1).expirationTtl, undefined);
  assert.equal(kv.records.get(id).value, '');
  assert.equal((await fileRequest(download, env, signedId)).status, 404);
  assert.deepEqual(cleanupResults, [{ confirmed: 2, unconfirmed: 0, shared: 0, incomplete: false }]);
  assert.deepEqual(requests, ['https://api.telegram.org/botfixture-token/deleteMessages']);
});

test('direct DELETE claims the row before contacting R2 and retries the same object after a failure', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const id = 'r2:delete-retry.bin';
  const kv = fakeKv();
  const attempts = [];
  let fail = true;
  const env = {
    DB, img_url: kv, KVAULT_REQUIRE_D1: 'true',
    R2_BUCKET: {
      async delete(key) {
        attempts.push(key);
        assert.equal((await fileRequest(download, env, id)).status, 404);
        assert.equal((await registerFileRecord(env, 'r2:new-reference.bin', metadata)).ok, false);
        if (fail) throw new Error('temporary upstream error');
      },
    },
  };
  const metadata = { fileName: 'retry.bin', storageType: 'r2', r2Key: 'delete-retry.bin' };
  assert.equal((await registerFileRecord(env, id, metadata)).ok, true);
  const remove = (method = 'DELETE', headers = {}) => hardDelete({
    env, request: new Request(origin + '/api/manage/delete', { method, headers }), params: { id },
  });
  assert.equal((await remove('GET')).status, 405);
  assert.equal((await remove('DELETE', { Origin: 'https://other.test' })).status, 403);
  assert.equal((await remove()).status, 502);
  assert.equal(_db.prepare('SELECT storage_key FROM files WHERE purge_started = 1').get().storage_key, 'delete-retry.bin');
  fail = false;
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 200);
  assert.deepEqual(attempts, ['delete-retry.bin', 'delete-retry.bin']);
});

test('storage deletion survives a failed D1 tombstone write without deleting the object twice', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const id = 'r2:delete-index-failure.bin';
  const key = 'delete-index-failure.bin';
  const unrelated = 'unrelated.bin';
  const objects = new Map([[key, Uint8Array.of(1, 2)], [unrelated, Uint8Array.of(3)]]);
  const attempts = [];
  const env = {
    DB, img_url: fakeKv(), KVAULT_REQUIRE_D1: 'true',
    R2_BUCKET: { async delete(object) {
      attempts.push(object);
      assert.equal(objects.delete(object), true, 'storage acknowledgement follows actual deletion');
    } },
  };
  for (const name of [key, unrelated]) {
    assert.equal((await registerFileRecord(env, 'r2:' + name, {
      storageType: 'r2', r2Key: name, fileName: name,
    })).ok, true);
  }
  const remove = () => hardDelete({
    env, request: new Request(origin + '/api/manage/delete/' + encodeURIComponent(id), { method: 'DELETE' }), params: { id },
  });
  const row = () => _db.prepare('SELECT purge_started, purge_payload_done, purge_lease_until, storage_key FROM files WHERE id=?').get(key);
  _db.exec(`CREATE TRIGGER fail_tombstone BEFORE UPDATE OF purge_started ON files
    WHEN NEW.purge_started = 2 BEGIN SELECT RAISE(ABORT, 'fixture: index unavailable'); END`);
  const failed = await remove();
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).success, false);
  assert.deepEqual({ ...row() }, { purge_started: 1, purge_payload_done: 1, purge_lease_until: 0, storage_key: key });
  assert.deepEqual([...objects.keys()], [unrelated]);
  assert.deepEqual(attempts, [key]);
  assert.equal((await fileRequest(download, env, id)).status, 404);

  _db.exec('DROP TRIGGER fail_tombstone');
  for (let i = 0; i < 2; i++) {
    const done = await remove();
    assert.equal(done.status, 200);
    const outcome = await done.json();
    assert.equal(outcome.deletion, 'complete');
    assert.equal(outcome.payloadOutcome, 'confirmed');
  }
  assert.deepEqual({ ...row() }, { purge_started: 2, purge_payload_done: 1, purge_lease_until: 0, storage_key: null });
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.equal(_db.prepare('SELECT count(*) AS n FROM files').get().n, 2, 'one tombstone and one unrelated index row');
  assert.equal(_db.prepare('SELECT storage_key FROM files WHERE id=? AND purge_started=0').get(unrelated).storage_key, unrelated);
  assert.deepEqual([...objects.keys()], [unrelated]);
  assert.deepEqual(attempts, [key]);
});

test('direct DELETE retains shared bytes and keeps KV-only records recoverable', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const kv = fakeKv();
  const attempts = [];
  const env = { DB, img_url: kv, R2_BUCKET: { async delete(key) { attempts.push(key); } } };
  const metadata = { fileName: 'shared.bin', storageType: 'r2', r2Key: 'shared.bin' };
  await registerFileRecord(env, 'r2:alias-a.bin', metadata);
  await registerFileRecord(env, 'r2:alias-b.bin', metadata);
  const remove = id => hardDelete({
    env, request: new Request(origin + '/api/manage/delete', { method: 'DELETE' }), params: { id },
  });
  assert.equal((await remove('r2:alias-a.bin')).status, 200);
  assert.deepEqual(attempts, []);
  assert.equal((await remove('r2:alias-b.bin')).status, 200);
  assert.deepEqual(attempts, ['shared.bin']);

  await kv.put('r2:legacy.bin', '', { metadata: { ...metadata, r2Key: 'legacy.bin', TimeStamp: 12345 } });
  const response = await remove('r2:legacy.bin');
  assert.equal(response.status, 202);
  assert.equal((await response.json()).deletion, 'trashed');
  assert.ok(kv.records.get('r2:legacy.bin').metadata.trashedAt);
  assert.deepEqual(attempts, ['shared.bin']);
});

test('WebDAV purge keeps the original node and requires unambiguous deletion', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const env = {
    DB, img_url: fakeKv(), WEBDAV_BASE_URL: 'https://storage.example/dav',
    WEBDAV_ROOT_PATH: 'files', WEBDAV_USERNAME: 'writer', WEBDAV_PASSWORD: 'secret',
  };
  const id = 'webdav:unique.bin';
  assert.equal((await registerFileRecord(env, id, {
    storageType: 'webdav', fileName: 'unique.bin', webdavPath: 'unique.bin', webdavEtag: '"original"',
  })).ok, true);
  const calls = [];
  let status = 207;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push([String(url), request.headers['If-Match']]);
    return new Response(null, { status });
  });
  const remove = () => hardDelete({
    env, request: new Request(origin + '/api/manage/delete', { method: 'DELETE' }), params: { id },
  });
  env.WEBDAV_BASE_URL = 'https://different.example/dav';
  assert.equal((await remove()).status, 502);
  assert.deepEqual(calls, []);
  env.WEBDAV_BASE_URL = 'https://storage.example/dav';
  assert.equal((await remove()).status, 502);
  status = 204;
  assert.equal((await remove()).status, 200);
  assert.deepEqual(calls, Array(2).fill(['https://storage.example/dav/files/unique.bin', '"original"']));
});

test('provider deletion targets the recorded S3 version, GitHub SHA and Discord webhook', async t => {
  const { S3Client } = await import('../functions/utils/s3client.js');
  const { deleteGitHubFile } = await import('../functions/utils/github.js');
  const { deleteDiscordMessage } = await import('../functions/utils/discord.js');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    calls.push({ url, method: options.method });
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ sha: 'current' });
  });

  const s3 = new S3Client({
    endpoint: 'https://s3.example', bucket: 'files', accessKeyId: 'fixture', secretAccessKey: 'fixture',
  });
  assert.equal(await s3.deleteObject('example.bin', { versionId: 'a/b+c' }), true);
  assert.equal(calls[0].url.searchParams.get('versionId'), 'a/b+c');
  await assert.rejects(s3.deleteObject('prefix/../other.bin'), /safely resolved/);
  assert.equal(calls.length, 1);

  const github = { GITHUB_REPO: 'example/files', GITHUB_TOKEN: 'fixture' };
  assert.equal(await deleteGitHubFile('example.bin', {
    githubMode: 'contents', githubPath: 'example.bin', githubBranch: 'original', githubSha: 'previous',
  }, github), false);
  assert.equal(calls[1].url.searchParams.get('ref'), 'original');
  assert.equal(calls[1].method, undefined);
  assert.equal(await deleteGitHubFile('example.bin', { githubMode: 'releases' }, github), false);
  assert.equal(calls.length, 2);

  const discord = { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1234/fixture' };
  assert.equal(await deleteDiscordMessage('10', '20', discord, { mode: 'webhook', webhookId: '9999' }), false);
  assert.equal(calls.length, 2);
  assert.equal(await deleteDiscordMessage('10', '20', discord, { mode: 'webhook', webhookId: '1234' }), true);
  assert.match(calls[2].url.pathname, /\/messages\/20$/);
});

test('remote confirmation survives ancillary cleanup failure without repeating DELETE', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const id = 'r2:artifact-test.bin';
  const kv = fakeKv();
  const removeKey = kv.delete;
  let failThumb = true;
  let backendDeletes = 0;
  kv.delete = async key => {
    if (failThumb && key === 'thumb:' + id) throw new Error('thumbnail store unavailable');
    return removeKey(key);
  };
  const env = { DB, img_url: kv, R2_BUCKET: { async delete() { backendDeletes++; } } };
  await registerFileRecord(env, id, { storageType: 'r2', r2Key: 'artifact-test.bin', fileName: 'test.bin' });
  const remove = () => hardDelete({
    env, request: new Request(origin + '/api/manage/delete', { method: 'DELETE' }), params: { id },
  });

  assert.equal((await remove()).status, 500);
  assert.equal(_db.prepare('SELECT purge_payload_done FROM files').get().purge_payload_done, 1);
  assert.equal((await fileRequest(download, env, id)).status, 404);
  failThumb = false;
  assert.equal((await remove()).status, 200);
  assert.equal(backendDeletes, 1);
});

test('rollback mode protects objects referenced by KV-only records', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const kv = fakeKv();
  const id = 'r2:indexed-alias.bin';
  const metadata = { storageType: 'r2', r2Key: 'same-object.bin', fileName: 'shared.bin', TimeStamp: 12345 };
  let backendDeletes = 0;
  const env = { DB, img_url: kv, R2_BUCKET: { async delete() { backendDeletes++; } } };
  await registerFileRecord(env, id, metadata);
  await kv.put('r2:legacy-alias.bin', '', { metadata });
  const response = await hardDelete({
    env, request: new Request(origin + '/api/manage/delete', { method: 'DELETE' }), params: { id },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).payloadOutcome, 'shared');
  assert.equal(backendDeletes, 0);
});

test('provider delete and native S3 decline redirects without sending a second request', async t => {
  const { S3Client } = await import('../functions/utils/s3client.js');
  const { deleteWebDAVFile } = await import('../functions/utils/webdav.js');
  const { deleteDiscordMessage } = await import('../functions/utils/discord.js');
  const targets = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    targets.push(new URL(input).hostname);
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 307, headers: { Location: 'https://redirect.test/' } });
  });
  const s3 = new S3Client({
    endpoint: 'https://s3.example', bucket: 'files', accessKeyId: 'fixture', secretAccessKey: 'fixture',
  });
  await assert.rejects(s3.deleteObject('object.bin'), /307/);
  await assert.rejects(s3.createMultipart('object.bin', 'task-id', 'application/octet-stream'),
    { code: 'S3_REDIRECT_REJECTED' });
  const dav = { WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'fixture' };
  await assert.rejects(deleteWebDAVFile('object.bin', dav), /307/);
  assert.equal(await deleteDiscordMessage('123', '456', { DISCORD_BOT_TOKEN: 'fixture' }), false);
  assert.deepEqual(targets, ['s3.example', 's3.example', 'dav.example', 'discord.com']);
});

test('same-content files stay independent across indexed folder trash and restore', async t => {
  const { DB, _db } = makeMigratedEnv();
  t.after(()=>_db.close());
  const kv=fakeKv();
  const env={DB,img_url:kv,BASIC_USER:'admin',BASIC_PASS:'password',DISABLE_RATE_LIMIT:'true'};
  // Two legacy entries and one already-active D1 copy. The folder path must import
  // and trash both originals without clearing their checksums or slug identities.
  const timestamp=Date.now(), operation='tree:00000000-0000-4000-8000-000000000002';
  let now=timestamp;
  t.mock.method(Date,'now',()=>now);
  for(const id of ['folder-a','folder-b']) await kv.put('r2:'+id,'',{
    metadata:{fileName:id,fileSize:1,folderPath:'same-content-folder',storageType:'r2',
      TimeStamp:timestamp,r2Key:id,contentSha:'same-folder-content',shareSlug:id} });
  assert.equal((await registerFileRecord(env,'r2:outside-copy',{
    fileName:'outside-copy',fileSize:1,storageType:'r2',TimeStamp:timestamp+1,
    r2Key:'outside-copy',contentSha:'same-folder-content',
  })).ok,true);
  const finish=async initial=>{
    let body=initial;
    for(let i=0;i<40;i++){
      now+=2000;
      const response=await manage(env,body), result=await response.json();
      assert.equal(response.status,200,JSON.stringify(result));
      if(!result.pending)return result;
      body={kind:'folder',id:operation,action:'resume',trashedAt:result.entry.trashedAt};
    }
    assert.fail('folder operation not completed');
  };
  const removed=await finish({kind:'folder',id:'same-content-folder',action:'trash',operation});
  const rows=()=>_db.prepare("SELECT id,content_sha,trashed_at,share_slug FROM files WHERE is_folder=0 ORDER BY id").all();
  assert.equal(rows().length,3);
  assert.ok(rows().slice(0,2).every(row=>row.trashed_at&&row.share_slug===row.id));
  assert.equal((await findDuplicate(env,'same-folder-content')).kvKey,'r2:outside-copy');
  const restored=await finish({kind:'folder',id:operation,action:'restore',trashedAt:removed.entry.trashedAt});
  assert.ok(restored.restoredPath);
  assert.ok(rows().every(row=>row.content_sha==='same-folder-content'&&row.trashed_at===null));
  assert.equal((await findDuplicate(env,'same-folder-content',{folderPath:restored.restoredPath})).kvKey,'r2:folder-a');
});
