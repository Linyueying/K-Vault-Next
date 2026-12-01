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
  const env = {
    DB, img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'password', DISABLE_RATE_LIMIT: 'true',
    R2_BUCKET: { async delete() { backendDeletes++; } },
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
  assert.equal((await hardDelete({ env, request: new Request(origin + '/api/manage/delete'), params: { id } })).status, 404);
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
  assert.equal(_db.prepare("SELECT id FROM files WHERE content_sha = 'same-content'").get().id, 'copy.png');
  assert.deepEqual(kv.records.get(id), { value: JSON.stringify({ metadata }), metadata });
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
    telegramFileId: 'telegram-stalled', telegramMessageId: 590, shareSlug: 'telegram-archive',
  };
  const signedId = await createSignedTelegramFileId({ fileId: 'telegram-stalled', fileExtension: 'zip' }, env);
  assert.ok(signedId);
  assert.equal((await registerFileRecord(env, id, metadata)).ok, true);
  await kv.put(id, '', { metadata });
  await kv.put('share_slug:telegram-archive', id);
  await kv.put('thumb:' + id, 'thumbnail');
  const { entry } = await (await manage(env, { id, action: 'trash' })).json();
  _db.prepare(`UPDATE files SET purge_started = 1,
    storage_extra = json_set(storage_extra, '$.trashPendingTelegram', json('[590]')) WHERE id = ?`).run(id);
  const purge = { id, action: 'purge', trashedAt: entry.trashedAt };
  const response = await manage(env, purge);
  assert.equal(response.status, 200);
  const { telegramCleanup } = await response.json();
  assert.deepEqual(telegramCleanup, { confirmed: 0, unconfirmed: 1, shared: 0, incomplete: false, reasons: ['rejected'] });
  assert.deepEqual((await (await manage(env, purge)).json()).telegramCleanup, telegramCleanup);
  assert.equal(kv.records.has(id), false);
  assert.equal(kv.records.has('share_slug:telegram-archive'), false);
  assert.equal(kv.records.has('thumb:' + id), false);
  _db.prepare('UPDATE files SET updated_at = 1 WHERE id = ?').run(id);
  assert.deepEqual((await (await manage(env)).json()).entries, []);
  assert.deepEqual((await listFilesPage(env)).keys, []);
  const tombstone = _db.prepare('SELECT purge_started, storage_extra, file_name FROM files WHERE id = ?').get(id);
  assert.equal(tombstone.purge_started, 2);
  assert.deepEqual(JSON.parse(tombstone.storage_extra), { trashTelegramCleanup: telegramCleanup });
  assert.equal(tombstone.file_name, '');
  assert.equal((await fileRequest(download, env, id)).status, 404);
  assert.equal((await fileRequest(download, env, signedId)).status, 404);
  assert.equal(kv.records.has(id), false);
  assert.deepEqual(requests, ['https://api.telegram.org/botfixture-token/deleteMessage']);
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
    telegramChunked: true, telegramChunks: [{ msgId: 589 }, { msgId: 590 }], TimeStamp: start,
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
