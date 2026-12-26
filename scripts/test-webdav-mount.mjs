import assert from 'node:assert/strict';
import { onRequest as dav } from '../functions/dav/[[path]].js';
import { onRequestGet, onRequestPut } from '../functions/api/manage/webdav-root.js';
import { onRequestDelete as deleteFolder } from '../functions/api/manage/folders.js';
import { upsertFolderMarker, moveFolderTree, putFileRecord } from '../functions/utils/metadata-d1.js';
import { installFixedLengthStream, makeMigratedEnv } from './test-utils.mjs';
import { davPutFile } from '../functions/utils/webdav-server.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { recordTelegramCooldown } from '../functions/utils/telegram-cooldown.js';

const origin = 'https://vault.example';
const auth = 'Basic ' + btoa('backup:example-password');
const env = makeMigratedEnv();
const objects = new Map();
let beforePut;
env.WEBDAV_SERVER_ENABLED = 'true';
env.WEBDAV_SERVER_USERNAME = 'backup';
env.WEBDAV_SERVER_PASSWORD = 'example-password';
env.WEBDAV_SERVER_BACKEND = 'r2';
env.img_url = {
  async get() { return null; },
  async getWithMetadata() { return { value: null, metadata: null }; },
  async put() {},
  async delete() {},
};
env.R2_BUCKET = {
  async put(key, bytes) {
    assert.ok(bytes instanceof ArrayBuffer, 'R2 keeps its existing byte-buffer input');
    if (beforePut) await beforePut();
    objects.set(key, bytes);
  },
  async head(key) {
    const bytes = objects.get(key);
    return bytes ? { size: bytes.byteLength } : null;
  },
  async get(key) {
    const bytes = objects.get(key);
    if (!bytes) return null;
    return {
      size: bytes.byteLength, httpMetadata: { contentType: 'text/plain' },
      arrayBuffer: async () => bytes, body: new Response(bytes).body,
    };
  },
  async delete(key) { objects.delete(key); },
};

function request(method, path, options = {}) {
  return new Request(origin + path, {
    method, body: options.body, headers: { Authorization: auth, ...options.headers },
  });
}
function call(method, path, options) {
  return dav({ request: request(method, path, options), env });
}
async function expectStatus(promise, status) {
  const response = await promise;
  assert.equal(response.status, status, await response.clone().text());
  return response;
}
async function select(rootPath, status = 200) {
  const response = await expectStatus(onRequestPut({
    request: request('PUT', '/api/manage/webdav-root', { body: JSON.stringify({ rootPath }) }),
    env,
  }), status);
  return response.json();
}
async function mkdir(path) {
  assert.equal((await upsertFolderMarker(env, path)).ok, true);
}
async function removeFolder(path, recursive = false) {
  await expectStatus(deleteFolder({
    request: request('DELETE', '/api/manage/folders?' + new URLSearchParams({ path, recursive: recursive ? '1' : '0' })),
    env,
  }), 200);
}

const root = '备份';
await mkdir(root);
await mkdir('普通文件');
const rootView = await expectStatus(call('PROPFIND', '/dav/'), 207);
assert.match(await rootView.text(), new RegExp(encodeURIComponent('普通文件')));
assert.equal((await select(root)).status, 'ready');
assert.ok((await select('不存在', 409)).error);
await expectStatus(call('PROPFIND', '/dav/', { headers: { Authorization: '' } }), 401);
await expectStatus(call('MKCOL', '/dav/phone'), 201);
await expectStatus(call('PUT', '/dav/missing/item.txt', { body: 'new' }), 409);
await expectStatus(call('PUT', '/dav/phone/file%23%20%25.txt', { body: 'backup content' }), 201);
const items = await expectStatus(call('PROPFIND', '/dav/phone/'), 207);
const xml = await items.text();
assert.match(xml, /<d:href>\/dav\/phone\/file%23%20%25\.txt<\/d:href>/);
assert.doesNotMatch(xml, new RegExp(encodeURIComponent(root)));
const rootItems = await expectStatus(call('PROPFIND', '/dav/'), 207);
assert.doesNotMatch(await rootItems.text(), new RegExp(encodeURIComponent('普通文件')));
await expectStatus(call('DELETE', '/dav/'), 403);
await expectStatus(call('GET', '/dav/'), 404);
await expectStatus(call('MKCOL', '/dav/'), 405);
await expectStatus(call('PROPFIND', '/dav/%2fetc'), 400);
const record = env._db.prepare('SELECT folder_path, file_name FROM files WHERE is_folder = 0').get();
assert.equal(record.folder_path, root + '/phone');
assert.equal(record.file_name, 'file# %.txt');

const source = '/dav/phone/file%23%20%25.txt';
// Observe actual D1 result columns: the name lookup is only a locator; /file reads the whole row again.
const prepare = env.DB.prepare;
const reads = [];
let afterLookup;
env.DB.prepare = sql => {
  const statement = prepare(sql);
  if (!/FROM files WHERE /i.test(sql) || !/^\s*SELECT /i.test(sql)) return statement;
  return { ...statement, bind(...args) {
    const bound = statement.bind(...args);
    return { ...bound, async first() {
      const row = await bound.first();
      if (row) reads.push(Object.keys(row).sort());
      if (args[0] === 'folder:' + root + '/phone/file# %.txt') afterLookup?.();
      return row;
    } };
  } };
};
try {
  for (const method of ['GET', 'HEAD']) {
    reads.length = 0;
    const response = await expectStatus(call(method, source), 200);
    assert.equal(await response.text(), method === 'GET' ? 'backup content' : '');
    assert.equal(response.headers.get('Content-Length'), '14');
    assert.equal(reads.length, 2);
    assert.deepEqual(reads[0], ['id', 'is_folder', 'kv_key']);
    assert.ok(reads[1].includes('storage_extra') && reads[1].includes('share_expires_at'));
  }
  reads.length = 0;
  const props = await expectStatus(call('PROPFIND', source, { headers: { Depth: '0' } }), 207);
  assert.match(await props.text(), /<d:getcontentlength>14<\/d:getcontentlength>/);
  assert.ok(reads[0].includes('file_size'));
  // A share expiring after the locator and before /file's fresh read must reject both this GET and a replay.
  afterLookup = () => {
    env._db.prepare('UPDATE files SET share_expires_at = 1 WHERE folder_path = ? AND file_name = ?')
      .run(root + '/phone', 'file# %.txt');
    afterLookup = null;
  };
  await expectStatus(call('GET', source), 410);
  await expectStatus(call('HEAD', source), 410);
  env._db.prepare('UPDATE files SET share_expires_at = NULL WHERE folder_path = ? AND file_name = ?')
    .run(root + '/phone', 'file# %.txt');
} finally {
  env.DB.prepare = prepare;
}

await expectStatus(call('MOVE', source, { headers: { Destination: '/ordinary' } }), 403);
await expectStatus(call('COPY', source, { headers: { Destination: 'https://other.example/dav/copy.txt' } }), 403);
await expectStatus(call('COPY', source, { headers: { Destination: '/dav/copied.txt' } }), 201);
await expectStatus(call('MOVE', source, { headers: { Destination: '/dav/phone/renamed.txt' } }), 201);
await expectStatus(call('GET', source), 404);
assert.equal(await (await expectStatus(call('GET', '/dav/phone/renamed.txt'), 200)).text(), 'backup content');
await expectStatus(call('DELETE', '/dav/copied.txt'), 204);
await expectStatus(call('GET', '/dav/copied.txt'), 404);
assert.ok(env._db.prepare("SELECT trashed_at FROM files WHERE file_name = 'copied.txt'").get().trashed_at);

const live = '/dav/phone/renamed.txt';
const passwordHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('salt:share-test'))).toString('hex');
const shareHeaders = { headers: { 'X-File-Password': 'share-test' } };
env._db.exec(`UPDATE files SET share_slug = 'backup-share', share_max_downloads = 9,
  share_download_count = 2, share_password_salt = 'salt', share_password_hash = '${passwordHash}',
  share_expires_at = 2000000000000 WHERE file_name = 'renamed.txt'`);
env._db.exec(`CREATE TRIGGER fail_dav_replace BEFORE UPDATE OF storage_key ON files
  WHEN OLD.file_name = 'renamed.txt'
  BEGIN SELECT RAISE(ABORT, 'Injected DAV commit failure'); END`);
await expectStatus(call('PUT', live, { body: 'replacement' }), 500);
assert.equal(await (await expectStatus(call('GET', live, shareHeaders), 200)).text(), 'backup content');
env._db.exec("DROP TRIGGER fail_dav_replace; UPDATE files SET share_download_count = 2 WHERE file_name = 'renamed.txt'");
await expectStatus(call('PUT', '/dav/move-source.txt', { body: 'replacement' }), 201);
await expectStatus(call('MOVE', '/dav/move-source.txt', { headers: { Destination: live } }), 204);
await expectStatus(call('GET', '/dav/move-source.txt'), 404);
const preserved = env._db.prepare("SELECT * FROM files WHERE file_name = 'renamed.txt' AND trashed_at IS NULL").get();
assert.equal(preserved.share_slug, 'backup-share');
assert.equal(preserved.share_password_hash, passwordHash);
assert.equal(preserved.share_max_downloads, 9);
assert.equal(preserved.share_download_count, 2);
assert.equal(preserved.share_expires_at, 2000000000000);
assert.equal(await (await expectStatus(call('GET', live, shareHeaders), 200)).text(), 'replacement');
const archived = env._db.prepare("SELECT * FROM files WHERE id LIKE 'replaced-%' AND file_name = 'renamed.txt'").get();
assert.ok(archived.trashed_at);
assert.notEqual(archived.storage_key, preserved.storage_key);
assert.equal(archived.share_slug, null);

await mkdir(root + '/telegram');
env.TG_BOT_TOKEN = 'test-token';
env.TG_CHAT_ID = '1';
const fragments = new Map([['first', 'first fragment'], ['last', ' and last fragment']]);
await putFileRecord(env, 'virtual.bin', 'virtual.bin', {
  storageType: 'telegram', telegramFileId: 'first', telegramChunked: true,
  telegramChunks: [...fragments].map(([fileId, bytes], i) => ({ fileId, i, size: bytes.length })),
  fileSize: [...fragments.values()].join('').length,
  fileName: 'virtual.bin', folderPath: root + '/telegram', TimeStamp: Date.now(),
});
const previousFetch = globalThis.fetch;
let failLastPart = false;
let shortLastPart = false;
let shortOrdinary = false;
let tempId = 0;
const partReads = [];
const deletedParts = [];
try {
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: url.searchParams.get('file_id') } });
    }
    if (url.pathname.endsWith('/sendDocument')) {
      const resultId = 'part-' + ++tempId;
      const file = options.body.get('document');
      if (file.name.endsWith('.part')) assert.equal(file.type, 'application/octet-stream');
      fragments.set(resultId, await file.text());
      return Response.json({ ok: true, result: { document: { file_id: resultId }, message_id: tempId } });
    }
    if (url.pathname.endsWith('/deleteMessage')) {
      deletedParts.push(JSON.parse(options.body).message_id);
      return Response.json({ ok: true, result: true });
    }
    const id = url.pathname.split('/').at(-1);
    if (id === 'last' && failLastPart) return new Response(null, { status: 502 });
    const body = fragments.get(id);
    const result = new Response((id === 'last' && shortLastPart || id === 'ordinary-source' && shortOrdinary) ? body.slice(0, -1) : body, {
      headers: { 'Content-Type': 'text/plain' },
    });
    for (const method of ['blob', 'arrayBuffer']) {
      const read = result[method].bind(result);
      result[method] = () => {
        if (id === 'first' || id === 'last' || id === 'ordinary-source') partReads.push([id, method]);
        return read();
      };
    }
    return result;
  };
  await expectStatus(call('PUT', '/dav/old.bin', { body: 'precious' }), 201);
  failLastPart = true;
  await expectStatus(call('COPY', '/dav/telegram/virtual.bin', { headers: { Destination: '/dav/old.bin' } }), 500);
  assert.equal(await (await expectStatus(call('GET', '/dav/old.bin'), 200)).text(), 'precious');
  failLastPart = false;
  shortLastPart = true;
  const acknowledged = tempId;
  await expectStatus(call('COPY', '/dav/telegram/virtual.bin', { headers: { Destination: '/dav/old.bin' } }), 500);
  assert.equal(tempId, acknowledged + 1, 'a short part is not sent');
  assert.equal(deletedParts.at(-1), acknowledged + 1, 'an earlier acknowledged part is deleted');
  assert.equal(await (await expectStatus(call('GET', '/dav/old.bin'), 200)).text(), 'precious');
  shortLastPart = false;
  partReads.length = 0;
  await expectStatus(call('COPY', '/dav/telegram', { headers: { Destination: '/dav/telegram-copy' } }), 201);
  assert.deepEqual(partReads, [['first', 'blob'], ['last', 'blob']]);

  const copy = env._db.prepare("SELECT storage_extra FROM files WHERE folder_path = ? AND is_folder = 0").get(root + '/telegram-copy');
  const bytes = JSON.parse(copy.storage_extra).telegramChunks.map(part => fragments.get(part.fileId)).join('');
  const hash = value => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  assert.deepEqual(await hash(bytes), await hash(fragments.get('first') + fragments.get('last')));

  await mkdir(root + '/ordinary');
  fragments.set('ordinary-source', 'ordinary Telegram payload');
  await putFileRecord(env, 'ordinary.bin', 'ordinary.bin', {
    storageType: 'telegram', telegramFileId: 'ordinary-source',
    fileSize: fragments.get('ordinary-source').length,
    mime: 'application/octet-stream', fileName: 'ordinary.bin', folderPath: root + '/ordinary', TimeStamp: Date.now(),
  });
  partReads.length = 0;
  const ordinaryDest = '/dav/ordinary-mirror/ordinary.bin';
  await expectStatus(call('COPY', '/dav/ordinary', { headers: { Destination: '/dav/ordinary-mirror' } }), 201);
  assert.deepEqual(partReads, [['ordinary-source', 'blob']]);
  assert.equal(await (await expectStatus(call('GET', ordinaryDest), 200)).text(), fragments.get('ordinary-source'));

  const ordinaryWrites = tempId;
  shortOrdinary = true;
  await expectStatus(call('COPY', '/dav/ordinary/ordinary.bin', { headers: { Destination: ordinaryDest } }), 500);
  assert.equal(tempId, ordinaryWrites, 'a short ordinary source is never sent');
  assert.equal(await (await expectStatus(call('GET', ordinaryDest), 200)).text(), fragments.get('ordinary-source'));
  shortOrdinary = false;
  await expectStatus(call('COPY', '/dav/ordinary/ordinary.bin', { headers: { Destination: ordinaryDest } }), 204);
  assert.equal(await (await expectStatus(call('GET', ordinaryDest), 200)).text(), fragments.get('ordinary-source'));
} finally {
  globalThis.fetch = previousFetch;
}

// A Telegram PUT reads exactly one Blob. A confirmed HTTP 400 format rejection
// is the only case that tries the same immutable bytes as a document.
{
  const payload = new Uint8Array([0, 255, 2, 13, 10]);
  const name = '测试 clip.mp3';
  const storedPath = root + '/' + name;
  const send = async (type, backend, replies) => {
    const req = request('PUT', '/dav/' + encodeURIComponent(name), {
      body: payload, headers: type ? { 'Content-Type': type } : {},
    });
    const reads = [];
    for (const method of ['blob', 'arrayBuffer']) {
      const original = req[method].bind(req);
      req[method] = () => { reads.push(method); return original(); };
    }
    const sent = [];
    globalThis.fetch = async (url, { method, body }) => {
      const field = [...body.keys()].find(k => k !== 'chat_id');
      const file = body.get(field);
      assert.equal(method, 'POST');
      assert.equal(body.get('chat_id'), '1');
      assert.equal(file.name, name);
      assert.equal(file.type, (type || 'application/octet-stream').toLowerCase());
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), payload);
      sent.push([new URL(url).pathname.split('/').pop(), field]);
      const reply = replies[sent.length - 1];
      return reply instanceof Response ? reply : Response.json(reply);
    };
    try {
      const result = await davPutFile(env, storedPath, req, backend, root);
      return { result, reads, sent };
    } catch (error) {
      return { error, reads, sent };
    } finally {
      globalThis.fetch = previousFetch;
    }
  };
  const receipt = { ok: true, result: { message_id: 81, document: { file_id: 'test-upload' } } };
  const noId = { ok: true, result: { message_id: 80 } };
  const formatRejected = Response.json({ ok: false, error_code: 400, description: 'fixture format rejected' }, { status: 400 });
  const audio = await send('Audio/MPEG; Tag=Mixed', ' TELEGRAM ', [formatRejected, receipt]);
  assert.ifError(audio.error);
  assert.equal(audio.result.created, true);
  assert.deepEqual(audio.sent, [['sendAudio', 'audio'], ['sendDocument', 'document']]);
  assert.deepEqual(audio.reads, ['blob']);
  const unchangedKey = audio.result.kvKey;
  const binary = await send(null, 'telegram', [receipt]);
  assert.ifError(binary.error);
  assert.deepEqual(binary.result, { created: false, kvKey: unchangedKey });
  assert.deepEqual(binary.sent, [['sendDocument', 'document']]);
  assert.deepEqual(binary.reads, ['blob']);
  const row = env._db.prepare('SELECT file_size, mime, storage_extra FROM files WHERE kv_key = ?').get(unchangedKey);
  assert.equal(row.file_size, payload.length);
  assert.equal(row.mime, 'application/octet-stream');
  assert.equal(JSON.parse(row.storage_extra).telegramFileId, 'test-upload');
  const rejected = await send('audio/mpeg', 'telegram', [Response.json({ ok: false, error_code: 403, description: 'rejected' }, { status: 403 })]);
  assert.match(rejected.error.message, /rejected/);
  assert.deepEqual(rejected.sent, [['sendAudio', 'audio']]);
  const unknownAudio = await send('audio/mpeg', 'telegram', [noId]);
  assert.match(unknownAudio.error.message, /结果未知/);
  assert.deepEqual(unknownAudio.sent, [['sendAudio', 'audio']]);
  assert.deepEqual(unknownAudio.reads, ['blob']);
  assert.deepEqual(env._db.prepare('SELECT file_size, mime, storage_extra FROM files WHERE kv_key = ?').get(unchangedKey), row);
  const missing = await send('video/mp4', 'telegram', [noId]);
  assert.match(missing.error.message, /结果未知/);
  assert.deepEqual(missing.sent, [['sendVideo', 'video']]);
  const unsupported = await send('audio/mpeg', 's3', []);
  assert.match(unsupported.error.message, /当前仅支持 telegram \/ r2/);
  assert.deepEqual(unsupported.reads, ['arrayBuffer']);
  assert.deepEqual(unsupported.sent, []);
}

// Mounted R2 COPY can stream the complete body while a short source or a
// final read failure leaves the pre-existing target untouched.
{
  const bytes = new Uint8Array(24 * 1024 * 1024).fill(61);
  const body = bytes.buffer;
  const original = env.R2_BUCKET;
  const previousFixed = globalThis.FixedLengthStream;
  const byob = ReadableStreamBYOBReader.prototype;
  const previousRead = Object.getOwnPropertyDescriptor(byob, 'readAtLeast');
  await expectStatus(call('PUT', '/dav/fixed-source.txt', { body }), 201);
  await expectStatus(call('PUT', '/dav/fixed-old.txt', { body: 'older' }), 201);
  const sourceKey = env._db.prepare("SELECT storage_key FROM files WHERE file_name = 'fixed-source.txt'").get().storage_key;
  const reads = [], writes = [];
  let mode = 'exact';
  installFixedLengthStream();
  // Every fixture pull supplies the requested width on successful reads.
  Object.defineProperty(byob, 'readAtLeast', { configurable: true, value(_size, view) { return this.read(view); } });
  env.R2_BUCKET = {
    ...original,
    async get(key, options) {
      if (key !== sourceKey || options?.range) return original.get(key, options);
      let at = 0;
      const length = bytes.byteLength - (mode === 'short' ? 1 : 0);
      const stream = new ReadableStream({
        type: 'bytes',
        pull(controller) {
          if (at < length) {
            const end = Math.min(at + 1024 * 1024, length);
            controller.enqueue(bytes.slice(at, end));
            at = end;
          } else if (mode === 'error-at-eof') {
            throw new Error('source read interrupted');
          } else {
            const pending = controller.byobRequest;
            controller.close();
            pending?.respond(0);
          }
        },
      }, { highWaterMark: 0 });
      return {
        key, size: bytes.byteLength, bodyUsed: false,
        ...(mode === 'legacy' ? {} : { body: stream }),
        async arrayBuffer() {
          reads.push('buffer');
          return new Response(stream).arrayBuffer();
        },
      };
    },
    async put(key, value, options) {
      const streaming = value instanceof ReadableStream;
      writes.push(streaming ? 'stream' : 'buffer');
      if (!streaming) return original.put(key, value, options);
      // Simulate a length-aware sink: it can commit when exactly enough
      // bytes arrive, rather than waiting for the wrapper's own EOF.
      const reader = value.getReader();
      const output = new Uint8Array(bytes.byteLength);
      try {
        let offset = 0;
        while (offset < output.byteLength) {
          const part = await reader.read();
          assert.equal(part.done, false);
          output.set(part.value, offset);
          offset += part.value.byteLength;
        }
        return original.put(key, output.buffer, options);
      } finally { reader.releaseLock(); }
    },
  };
  try {
    const send = name => call('COPY', '/dav/fixed-source.txt', { headers: { Destination: '/dav/' + name } });
    await expectStatus(send('fixed-new.txt'), 201);
    assert.deepEqual(writes, ['stream']);
    assert.deepEqual(reads, []);
    const copied = await (await expectStatus(call('GET', '/dav/fixed-new.txt'), 200)).arrayBuffer();
    assert.ok(Buffer.from(copied).equals(Buffer.from(body)));
    const committed = [...objects.keys()];
    for (const [fault, expected] of [['short', '读取源文件失败或长度不匹配。'], ['error-at-eof', 'source read interrupted']]) {
      mode = fault;
      assert.equal(await (await expectStatus(send('fixed-old.txt'), 500)).text(), expected);
      assert.deepEqual([...objects.keys()], committed);
      assert.equal(await (await expectStatus(call('GET', '/dav/fixed-old.txt'), 200)).text(), 'older');
    }
    mode = 'legacy';
    await expectStatus(send('fixed-fallback.txt'), 201);
    assert.equal(writes.at(-1), 'buffer');
    assert.deepEqual(reads, ['buffer']);
  } finally {
    env.R2_BUCKET = original;
    if (previousRead) Object.defineProperty(byob, 'readAtLeast', previousRead);
    else delete byob.readAtLeast;
    if (previousFixed === undefined) delete globalThis.FixedLengthStream;
    else globalThis.FixedLengthStream = previousFixed;
  }
}

await expectStatus(call('MKCOL', '/dav/from-folder'), 201);
await expectStatus(call('MKCOL', '/dav/to-folder'), 201);
await expectStatus(call('MKCOL', '/dav/from-folder/nested'), 201);
await expectStatus(call('PUT', '/dav/from-folder/nested/file.txt', { body: 'nested' }), 201);
await expectStatus(call('PUT', '/dav/from-folder/common.txt', { body: 'new bytes' }), 201);
await expectStatus(call('PUT', '/dav/to-folder/common.txt', { body: 'old bytes' }), 201);
env._db.prepare("UPDATE files SET share_slug = 'dir-share' WHERE folder_path = ? AND file_name = 'common.txt'").run(root + '/to-folder');
env._db.exec(`CREATE TRIGGER fail_directory_copy BEFORE INSERT ON files
  WHEN NEW.file_name = 'common.txt' AND NEW.folder_path LIKE '%/to-folder'
  BEGIN SELECT RAISE(ABORT, 'Injected DAV batch failure'); END`);
await expectStatus(call('COPY', '/dav/from-folder', { headers: { Destination: '/dav/to-folder' } }), 500);
env._db.exec('DROP TRIGGER fail_directory_copy');
assert.equal(await (await expectStatus(call('GET', '/dav/to-folder/common.txt'), 200)).text(), 'old bytes');
await expectStatus(call('GET', '/dav/to-folder/nested/file.txt'), 404);
await expectStatus(call('MOVE', '/dav/from-folder', { headers: { Destination: '/dav/to-folder' } }), 204);
assert.equal(await (await expectStatus(call('GET', '/dav/to-folder/common.txt'), 200)).text(), 'new bytes');
assert.equal(await (await expectStatus(call('GET', '/dav/to-folder/nested/file.txt'), 200)).text(), 'nested');
assert.equal(env._db.prepare("SELECT file_name FROM files WHERE share_slug = 'dir-share'").get().file_name, 'common.txt');
await expectStatus(call('GET', '/dav/from-folder/common.txt'), 404);

await removeFolder(root, true);
assert.equal(env._db.prepare("SELECT folder_path FROM files WHERE file_name = 'renamed.txt' AND trashed_at IS NULL").get().folder_path, null);
for (const method of ['OPTIONS', 'PROPFIND', 'GET', 'HEAD', 'PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY']) {
  await expectStatus(call(method, '/dav/ordinary.txt'), 503);
}
assert.equal((await (await onRequestGet({ env })).json()).status, 'missing');
await mkdir(root);
await expectStatus(call('PROPFIND', '/dav/'), 503);
assert.equal((await select(root)).status, 'ready');
assert.equal((await moveFolderTree(env, root, '改名后的备份')).updatedMarkers, 1);
await expectStatus(call('PROPFIND', '/dav/'), 503);
assert.equal((await select('改名后的备份')).status, 'ready');
const objectCount = objects.size;
beforePut = () => removeFolder('改名后的备份');
await expectStatus(call('PUT', '/dav/interrupted.txt', { body: 'do not register' }), 503);
beforePut = undefined;
assert.equal(objects.size, objectCount);
assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM files WHERE file_name = 'interrupted.txt'").get().n, 0);
await mkdir('parent');
await mkdir('parent/mount');
await mkdir('Parent/disjoint');
await select('parent/mount');
await removeFolder('parent', true);
assert.equal((await (await onRequestGet({ env })).json()).status, 'missing');
assert.ok(env._db.prepare("SELECT id FROM files WHERE id = 'folder:Parent/disjoint'").get());
assert.equal((await select('')).status, 'library');
await expectStatus(call('PROPFIND', '/dav/'), 207);
env._db.close();
// Telegram PUT/COPY share the channel cooldown with the upload handlers.
// Use a migrated, explicitly ready D1 and only local simulated provider calls.
{
  const tg = makeMigratedEnv();
  const chat = '-100123456789';
  const bytes = Uint8Array.of(1, 2, 3);
  const kv = new Map([['config:d1-authority', { databaseId: 'dav-cooldown-fixture' }]]);
  tg._db.prepare(`INSERT INTO deployment_d1_upgrade (singleton, database_id, state, ready_at)
                  VALUES (1, ?, '{}', 1)`).run('dav-cooldown-fixture');
  Object.assign(tg, {
    WEBDAV_SERVER_ENABLED: 'true', WEBDAV_SERVER_USERNAME: 'backup',
    WEBDAV_SERVER_PASSWORD: 'example-password', WEBDAV_SERVER_BACKEND: 'telegram',
    TG_BOT_TOKEN: '123456:LOCAL_FIXTURE_ONLY', TG_CHAT_ID: chat,
    CUSTOM_BOT_API_URL: 'https://dav-fixture.invalid', TG_API_BASE: 'https://dav-fixture.invalid',
    KV_LEGACY_WRITE: 'false', TELEGRAM_METADATA_MODE: 'on',
    img_url: {
      async get(key) { return kv.get(key) ?? null; },
      async getWithMetadata() { return { value: null, metadata: null }; },
      async put(key, value) { kv.set(key, value); },
      async delete(key) { kv.delete(key); },
      async list() { return { keys: [], list_complete: true }; },
    },
  });
  await requireOperationalD1(tg);
  invalidateRuntimeConfigCache();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = Date.now();
  let sends = 0;
  let deletions = 0;
  let rejectSend = false;
  let audioScenario = null;
  const audioCalls = [], audioAccepted = [];
  const tgCall = (method, path, options) => dav({ env: tg, request: request(method, path, options), waitUntil() {} });
  const put = (name, body = bytes) => tgCall('PUT', '/dav/' + name, {
    body, headers: { 'Content-Type': 'application/octet-stream' },
  });
  const copy = name => tgCall('COPY', '/dav/ordinary.bin', { headers: { Destination: '/dav/' + name } });
  const row = name => tg._db.prepare('SELECT * FROM files WHERE file_name = ? AND trashed_at IS NULL').get(name);
  const rateLimit = async (pending, seconds) => {
    const result = await expectStatus(pending, 429);
    assert.equal(result.headers.get('Retry-After'), String(seconds));
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(result.headers.get('DAV'), '1, 2');
    assert.equal(result.headers.has('WWW-Authenticate'), false);
  };
  try {
    Date.now = () => now;
    globalThis.fetch = async (url, init) => {
      const target = new URL(String(url));
      assert.equal(target.host, 'dav-fixture.invalid');
      if (target.pathname.endsWith('/getFile')) {
        return Response.json({ ok: true, result: { file_path: 'fixture/ordinary.bin' } });
      }
      if (target.pathname.endsWith('/fixture/ordinary.bin')) return new Response(bytes);
      if (/\/deleteMessages?$/.test(target.pathname)) {
        ++deletions;
        return Response.json({ ok: true, result: true });
      }
      if (audioScenario !== null) {
        const method = target.pathname.split('/').at(-1);
        assert.ok(['sendAudio','sendDocument'].includes(method));
        const field = method === 'sendAudio' ? 'audio' : 'document';
        const part = init.body.get(field);
        assert.equal(init.body.get('chat_id'), chat);
        assert.equal(part.type, 'audio/mpeg');
        audioCalls.push({ method, name: part.name, bytes: [...new Uint8Array(await part.arrayBuffer())] });
        const message_id = 1000 + audioCalls.length;
        const accepted = (result, ok = true, status = 200) => {
          audioAccepted.push([method, message_id]);
          return Response.json({ ok, result: { message_id, ...result } }, { status });
        };
        if (method === 'sendDocument') {
          if (audioScenario === 'reject-400-doc-missing') return accepted({});
          return accepted({ document: { file_id: 'audio-fixture-' + message_id, file_size: 3 } });
        }
        if (audioScenario === 'missing-id') return accepted({});
        if (audioScenario === 'numeric-id') return accepted({ audio: { file_id: 123 } });
        if (audioScenario === 'blank-id') return accepted({ audio: { file_id: '  ' } });
        if (audioScenario === 'space-id') return accepted({ audio: { file_id: 'bad id' } });
        if (audioScenario === 'contradictory-ok') return Response.json({ ok: true, error_code: 400, result: { message_id, audio: { file_id: 'ambiguous' } } });
        if (audioScenario === 'string-ok') return accepted({ audio: { file_id: 'not-confirmed' } }, 'true');
        if (audioScenario === 'bad-json') return new Response('malformed reply', { status: 200 });
        if (audioScenario === 'network') throw new Error('fixture response lost');
        if (audioScenario === 'unavailable') return Response.json({ ok: false, error_code: 503 }, { status: 503 });
        if (audioScenario === 'rate-429') return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 23 } }, { status: 429 });
        if (audioScenario === 'reject-403-valid') return Response.json({ ok: false, error_code: 403, description: 'fixture forbidden' }, { status: 403 });
        if (audioScenario === 'reject-400-contradiction') return accepted({ audio: { file_id: 'ambiguous' } }, false, 400);
        if (audioScenario === 'reject-400-mismatch') return Response.json({ ok: false, error_code: 403 }, { status: 400 });
        if (audioScenario === 'reject-400-no-code') return Response.json({ ok: false }, { status: 400 });
        if (audioScenario === 'reject-400-cooldown') await recordTelegramCooldown(tg, chat, 19);
        if (audioScenario.startsWith('reject-400')) return Response.json({ ok: false, error_code: 400, description: 'fixture format rejected' }, { status: 400 });
        assert.equal(audioScenario, 'valid');
        return accepted({ audio: { file_id: 'audio-fixture-' + message_id, file_size: 3 } });
      }
      assert.ok(target.pathname.endsWith('/sendDocument'));
      assert.equal(init.body.get('chat_id'), chat);
      assert.equal(init.body.get('document').size, 3);
      ++sends;
      if (rejectSend) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 37 } }, { status: 429 });
      return Response.json({ ok: true, result: {
        message_id: sends, chat: { id: Number(chat) },
        document: { file_id: 'dav-fixture-' + sends, file_size: 3 },
      } });
    };
    tg._db.prepare('INSERT INTO telegram_upload_cooldowns (chat_id, until_ms) VALUES (?, ?)').run(chat, now + 60_000);
    await rateLimit(put('ordinary.bin'), 60);
    assert.equal(sends, 0);
    assert.equal(row('ordinary.bin'), undefined);
    now += 60_001;
    await expectStatus(put('ordinary.bin'), 201);
    assert.equal(sends, 1);
    const original = row('ordinary.bin');
    assert.ok(original);
    rejectSend = true;
    await rateLimit(put('ordinary.bin', Uint8Array.of(4, 5, 6)), 37);
    assert.equal(sends, 2);
    assert.deepEqual(row('ordinary.bin'), original);
    assert.equal(tg._db.prepare('SELECT until_ms FROM telegram_upload_cooldowns WHERE chat_id = ?').get(chat).until_ms, now + 37_000);
    rejectSend = false;
    await rateLimit(put('ordinary.bin'), 37);
    await rateLimit(put('another.bin'), 37);
    await rateLimit(copy('copied.bin'), 37);
    assert.deepEqual(row('ordinary.bin'), original);
    assert.equal(row('another.bin'), undefined);
    assert.equal(row('copied.bin'), undefined);
    assert.equal(sends, 2);
    assert.equal(deletions, 0);
    now += 37_001;
    await expectStatus(copy('copied.bin'), 201);
    assert.equal(sends, 3);
    assert.ok(row('copied.bin'));
    assert.deepEqual(row('ordinary.bin'), original);
    await expectStatus(put('ordinary.bin', Uint8Array.of(4, 5, 6)), 204);
    assert.equal(sends, 4);
    assert.equal(row('ordinary.bin').id, original.id);
    assert.equal(JSON.parse(row('ordinary.bin').storage_extra).telegramFileId, 'dav-fixture-4');
    assert.notEqual(row('ordinary.bin').storage_extra, original.storage_extra);

    // A successful audio POST without a trustworthy receipt is not a format
    // rejection. The old audio fallback actually sent another object and
    // replaced the original DAV target in this ordinary overwrite path.
    const putAudio = (name, body = bytes) => tgCall('PUT', '/dav/' + name, {
      body, headers: { 'Content-Type': 'audio/mpeg' },
    });
    const failedChecks = [];
    let checked = 0;
    for (const scenario of ['missing-id','numeric-id','blank-id','space-id','contradictory-ok','string-ok','bad-json','network','unavailable',
      'rate-429','reject-403-valid','reject-400-contradiction','reject-400-mismatch','reject-400-no-code','reject-400-doc-missing',
      'reject-400-cooldown','reject-400-valid']) {
      const name = scenario + '.mp3';
      audioScenario = 'valid';
      await expectStatus(putAudio(name), 201);
      const before = row(name);
      const start = audioCalls.length, acceptedBefore = audioAccepted.length, deletedBefore = deletions;
      audioScenario = scenario;
      const response = await putAudio(name, Uint8Array.of(4,5,6));
      const answer = await response.text();
      const methods = audioCalls.slice(start).map(call => call.method);
      try {
        if (scenario === 'reject-400-valid') {
          assert.equal(response.status, 204);
          assert.deepEqual(methods, ['sendAudio','sendDocument']);
          assert.equal(audioAccepted.length - acceptedBefore, 1);
          assert.equal(row(name).id, before.id);
          assert.notEqual(row(name).storage_extra, before.storage_extra);
          assert.deepEqual(audioCalls.slice(start).map(call => call.bytes), [[4,5,6],[4,5,6]]);
        } else {
          assert.equal(response.status, ['reject-400-cooldown','rate-429'].includes(scenario) ? 429 : 500);
          if (scenario === 'reject-400-cooldown') assert.equal(response.headers.get('Retry-After'), '19');
          else if (scenario === 'rate-429') assert.equal(response.headers.get('Retry-After'), '23');
          else if (scenario === 'reject-403-valid') assert.match(answer, /上传失败/);
          else assert.match(answer, /结果未知|未确认/);
          assert.deepEqual(methods, scenario === 'reject-400-doc-missing' ? ['sendAudio','sendDocument'] : ['sendAudio']);
          assert.deepEqual(row(name), before);
        }
        assert.equal(deletions, deletedBefore);
        checked++;
      } catch (error) {
        failedChecks.push(error);
        console.error('Audio regression ' + scenario + ': status=' + response.status + ', POST=' + methods.join(',') +
          ', providerAccepted=' + (audioAccepted.length-acceptedBefore) + ', originalRowUnchanged=' + (JSON.stringify(row(name))===JSON.stringify(before)) + ', ' + error.message);
      }
      if (scenario === 'reject-400-cooldown') now += 19_001;
      if (scenario === 'rate-429') now += 23_001;
    }
    audioScenario = 'valid';
    await expectStatus(putAudio('source.mp3'), 201);
    await expectStatus(putAudio('target.mp3'), 201);
    const originalSource = row('source.mp3'), originalTarget = row('target.mp3');
    const copyStart = audioCalls.length, copyDeleted = deletions;
    audioScenario = 'missing-id';
    const copied = await tgCall('COPY', '/dav/source.mp3', { headers: { Destination: '/dav/target.mp3' } });
    try {
      assert.equal(copied.status, 500, await copied.clone().text());
      assert.deepEqual(audioCalls.slice(copyStart).map(call => call.method), ['sendAudio']);
      assert.deepEqual(row('source.mp3'), originalSource);
      assert.deepEqual(row('target.mp3'), originalTarget);
      assert.equal(deletions, copyDeleted);
      checked++;
    } catch (error) {
      failedChecks.push(error);
      console.error('Audio COPY regression: status=' + copied.status + ', POST=' + audioCalls.slice(copyStart).map(call => call.method).join(',') +
        ', targetUnchanged=' + (JSON.stringify(row('target.mp3'))===JSON.stringify(originalTarget)));
    }
    console.log('WebDAV audio receipt scenarios: ' + checked + ' passed / ' + failedChecks.length + ' failed.');
    if (failedChecks.length) throw new AggregateError(failedChecks, 'WebDAV audio receipt regressions failed');

  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    tg._db.close();
  }
  console.log('WebDAV Telegram cooldown and explicit retry passed.');
}
console.log('WebDAV mount lifecycle and DAV operation tests passed.');
