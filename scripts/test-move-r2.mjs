import assert from 'node:assert/strict';
import test from 'node:test';
import { makeMigratedEnv } from './test-utils.mjs';
import { registerFileRecord } from '../functions/utils/file-record.js';
import { createSignedTelegramFileId } from '../functions/utils/telegram.js';
import { onRequest as download } from '../functions/file/[[path]].js';
import { deleteManagedFile, listTrash } from '../functions/utils/file-trash.js';
import { onRequestPost as move } from '../functions/api/manage/files/move-r2.js';

const origin = 'https://example.test';
function request(env, id, options = {}) {
  const request = new Request(origin + '/api/manage/files/move-r2', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers },
    body: JSON.stringify({ id, start: options.start }),
  });
  return move({ env, request });
}

function fixture(t) {
  const { DB, _db } = makeMigratedEnv();
  t.after(() => _db.close());
  const objects = new Map();
  const source = new Map();
  const uploads = new Map();
  const reads = [];
  const bucket = {
    async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null; },
    async put(key, stream) { objects.set(key, new Uint8Array(await new Response(stream).arrayBuffer())); },
    async get(key) { return { size: objects.get(key).length, body: new Response(objects.get(key)).body }; },
    async delete(key) { objects.delete(key); },
    async createMultipartUpload(key) {
      const id = crypto.randomUUID();
      const data = new Map();
      const upload = {
        uploadId: id,
        async uploadPart(partNumber, stream) {
          data.set(partNumber, new Uint8Array(await new Response(stream).arrayBuffer()));
          return { partNumber, etag: String(partNumber) };
        },
        async complete(parts) {
          objects.set(key, Buffer.concat(parts.map(part => data.get(part.partNumber))));
          uploads.delete(id);
        },
        async abort() { uploads.delete(id); },
      };
      uploads.set(id, upload);
      return upload;
    },
    resumeMultipartUpload(key, id) {
      const upload = uploads.get(id);
      if (!upload) throw new Error('NoSuchUpload');
      return upload;
    },
  };
  const env = { DB, TG_BOT_TOKEN: 'test-move', R2_BUCKET: bucket };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: url.searchParams.get('file_id') } });
    }
    const id = url.pathname.split('/').pop();
    const data = source.get(id);
    reads.push(id);
    return new Response(data, { headers: { 'Content-Length': String(data.length) } });
  });
  // Workers' fixed-length stream contract, including truncation detection.
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(size) {
      let bytes = 0;
      super({
        transform(chunk, ctrl) {
          bytes += chunk.byteLength;
          if (bytes > size) throw new Error('excess bytes');
          ctrl.enqueue(chunk);
        },
        flush() { if (bytes !== size) throw new Error('short read'); },
      });
    }
  };
  t.after(() => { delete globalThis.FixedLengthStream; });
  const row = id => _db.prepare('SELECT * FROM files WHERE id = ?').get(id);
  return { env, _db, source, objects, uploads, reads, row };
}

test('single move preserves links and controls, archives the source once, and serves signed links from R2', async t => {
  const { env, source, objects, reads, row, _db } = fixture(t);
  const id = 'tgmove.bin';
  source.set('tgmove', Uint8Array.of(4, 3, 2, 1));
  await registerFileRecord(env, id, {
    fileName: 'sample.bin', fileSize: 4, folderPath: 'folder', shareSlug: 'permalink', telegramMessageId: 44,
  });
  _db.prepare('UPDATE files SET share_download_count = 3 WHERE id = ?').run(id);
  const signed = await createSignedTelegramFileId({ fileId: 'tgmove', fileExtension: 'bin', fileSize: 4 }, env);
  const result = await (await request(env, id)).json();
  assert.equal(result.done, true);
  const active = row(id);
  assert.equal(active.storage, 'r2');
  assert.equal(active.share_slug, 'permalink');
  assert.equal(active.share_download_count, 3);
  assert.equal(active.folder_path, 'folder');
  assert.deepEqual(objects.get(active.storage_key), source.get('tgmove'));
  const archive = _db.prepare('SELECT * FROM files WHERE trashed_at IS NOT NULL').get();
  assert.equal(archive.storage, 'telegram');
  assert.equal(JSON.parse(archive.storage_extra).telegramFileId, 'tgmove');
  assert.equal(JSON.parse(archive.storage_extra).telegramMessageId, 44);
  assert.equal((await request(env, id)).status, 200);
  for (const path of [id, signed]) {
    const response = await download({ env, params: { path }, request: new Request(origin + '/file/' + path) });
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), source.get('tgmove'));
  }
  assert.deepEqual(reads, ['tgmove']);
  assert.equal(_db.prepare('SELECT count(*) AS n FROM files').get().n, 2);
  assert.equal((await deleteManagedFile(env, { id, origin })).status, 200);
  _db.prepare('UPDATE files SET updated_at = 1 WHERE id = ?').run(id);
  await listTrash(env, 0);
  assert.equal(row(id).purge_started, 2);
  const removed = await download({ env, params: { path: signed }, request: new Request(origin + '/file/' + signed) });
  assert.equal(removed.status, 404);
  assert.deepEqual(reads, ['tgmove']);
});

test('multipart resumes from persisted parts and switches only after verified completion', async t => {
  const { env, source, objects, uploads, row, reads, _db } = fixture(t);
  const firstSize = 5 * 1024 * 1024;
  const id = 'movie.mp4';
  source.set('part-one', new Uint8Array(firstSize).fill(23));
  source.set('part-two', Uint8Array.of(91));
  await registerFileRecord(env, id, {
    fileName: id, fileSize: firstSize + 1, telegramChunked: true,
    telegramChunks: [{ i: 0, fileId: 'part-one', size: firstSize }, { i: 1, fileId: 'part-two', size: 1 }],
  });
  const job = () => _db.prepare('SELECT * FROM file_r2_moves WHERE file_id=?').get(id);
  const archives = () => _db.prepare('SELECT * FROM files WHERE trashed_at IS NOT NULL').all();
  const sourceBefore = row(id);

  assert.equal((await (await request(env, id)).json()).bytes, firstSize);
  assert.equal(row(id).storage, 'telegram');
  assert.equal(objects.size, 0);
  const checkpoint = job();
  assert.equal(JSON.parse(checkpoint.parts).length, 1);
  const upload = uploads.get(checkpoint.upload_id);
  const writePart = upload.uploadPart;
  upload.uploadPart = async (number, stream) => {
    assert.equal(number, 2);
    await new Response(stream).arrayBuffer();
    throw new Error('fixture: interrupted before second part commit');
  };
  const interrupted = await request(env, id, { start: true });
  assert.equal(interrupted.status, 502);
  assert.equal((await interrupted.json()).success, false);
  assert.deepEqual(row(id), sourceBefore);
  assert.equal(job().object_key, checkpoint.object_key);
  assert.equal(job().upload_id, checkpoint.upload_id);
  assert.equal(job().parts, checkpoint.parts);
  assert.equal(job().lease_until, 0);
  assert.equal(objects.size, 0);
  assert.deepEqual(archives(), []);

  upload.uploadPart = writePart;
  assert.equal((await (await request(env, id, { start: true })).json()).bytes, firstSize + 1);
  assert.deepEqual(reads, ['part-one', 'part-two', 'part-two']);
  _db.exec("CREATE TRIGGER inject BEFORE UPDATE OF storage ON files WHEN NEW.storage = 'r2' BEGIN SELECT RAISE(ABORT, 'test'); END");
  assert.equal((await request(env, id)).status, 502);
  assert.deepEqual(row(id), sourceBefore);
  assert.equal(objects.size, 1);
  assert.ok(objects.has(checkpoint.object_key));
  assert.deepEqual(archives(), []);
  assert.equal(job().lease_until, 0);
  _db.exec('DROP TRIGGER inject');
  assert.equal((await (await request(env, id)).json()).done, true);
  assert.equal(row(id).storage, 'r2');
  assert.equal(row(id).storage_key, checkpoint.object_key);
  assert.deepEqual(objects.get(row(id).storage_key), Buffer.concat([...source.values()]));
  assert.equal(job(), undefined);
  assert.equal((await (await request(env, id)).json()).done, true);
  assert.equal(objects.size, 1);
  assert.equal(archives().length, 1);
  assert.equal(archives()[0].storage, 'telegram');
  assert.equal(_db.prepare('SELECT count(*) AS n FROM files').get().n, 2);
  assert.deepEqual(reads, ['part-one', 'part-two', 'part-two']);
});

test('configuration, stale source, and length failures leave the source active', async t => {
  const { env, source, objects, row, _db } = fixture(t);
  const id = 'legacy.txt';
  source.set('legacy', Uint8Array.of(1));
  await registerFileRecord(env, id, { fileName: id, fileSize: 3 });
  assert.equal((await request(env, id, { headers: { Origin: 'https://other.test' } })).status, 403);
  assert.equal((await request({ ...env, R2_BUCKET: null }, id)).status, 503);
  assert.equal((await request(env, id)).status, 502);
  assert.equal(objects.size, 0);
  _db.prepare('UPDATE files SET file_size = 1 WHERE id = ?').run(id);
  assert.equal((await request(env, id)).status, 409);
  assert.equal(row(id).storage, 'telegram');
  assert.equal((await request(env, id)).status, 200);
});

test('concurrent requests share one transfer and a rename survives the storage switch', async t => {
  const { env, source, row, _db } = fixture(t);
  const id = 'collide.txt';
  source.set('collide', Uint8Array.of(1, 2));
  await registerFileRecord(env, id, { fileName: id, fileSize: 2 });
  const originalPut = env.R2_BUCKET.put;
  const { promise: entered, resolve: markEntered } = Promise.withResolvers();
  const { promise: resume, resolve: resumeWrite } = Promise.withResolvers();
  env.R2_BUCKET.put = async (...args) => {
    markEntered();
    await resume;
    return originalPut(...args);
  };

  const first = request(env, id);
  await entered;
  try {
    assert.equal((await request(env, id)).status, 409);
    _db.prepare("UPDATE files SET file_name = 'renamed.txt' WHERE id = ?").run(id);
    assert.equal(row(id).storage, 'telegram');
  } finally {
    resumeWrite();
  }
  assert.equal((await (await first).json()).done, true);
  assert.equal(row(id).file_name, 'renamed.txt');
  assert.equal(_db.prepare('SELECT count(*) AS n FROM files').get().n, 2);
});

test('ordinary Telegram move reuses an exact PUT receipt but retains HEAD recovery', async t => {
  const { env, source, row, _db } = fixture(t);
  const bucket = env.R2_BUCKET;
  const originalHead = bucket.head;
  const originalPut = bucket.put;
  let heads = 0;
  let puts = 0;
  let receipt = object => object;
  bucket.head = function (...args) { heads++; return originalHead.call(this, ...args); };
  bucket.put = async function (key, body) {
    puts++;
    await originalPut.call(this, key, body);
    return receipt({ key, size: 4, etag: 'etag', version: 'version' });
  };
  async function seed(name, storageType = 'telegram') {
    const id = name + '.bin';
    source.set(name, Uint8Array.of(4, 3, 2, 1));
    await registerFileRecord(env, id, { storageType, fileName: id, fileSize: 4, telegramMessageId: 23 });
    return id;
  }
  const normal = await seed('receipt-ok');
  assert.equal((await (await request(env, normal)).json()).done, true);
  assert.equal(row(normal).storage, 'r2');
  assert.equal(heads, 1, 'the initial recovery HEAD is the only HEAD after a matching native PUT receipt');
  assert.equal(puts, 1);

  for (const degrade of [
    () => null,
    object => ({ ...object, key: 'different' }),
    object => ({ ...object, size: 3 }),
    object => ({ ...object, etag: ' ' }),
  ]) {
    receipt = degrade;
    heads = puts = 0;
    const id = await seed('receipt-degrade-' + crypto.randomUUID());
    assert.equal((await (await request(env, id)).json()).done, true);
    assert.equal(row(id).storage, 'r2');
    assert.deepEqual([heads, puts], [2, 1]);
  }

  // A committed PUT whose response was lost is found by the next step's
  // original preflight HEAD before another GET or PUT can be attempted.
  receipt = () => { throw new TypeError('synthetic lost acknowledgement'); };
  heads = puts = 0;
  const retry = await seed('receipt-retry');
  assert.equal((await request(env, retry)).status, 502);
  assert.equal(row(retry).storage, 'telegram');
  assert.deepEqual([heads, puts], [1, 1]);
  assert.equal((await (await request(env, retry)).json()).done, true);
  assert.deepEqual([heads, puts], [2, 1]);
  assert.equal(_db.prepare('SELECT COUNT(*) AS n FROM files WHERE trashed_at IS NOT NULL').get().n, 6);

  receipt = object => object;
  heads = puts = 0;
  const legacy = await seed('receipt-legacy', 'kv');
  assert.equal((await (await request(env, legacy)).json()).done, true);
  assert.deepEqual([heads, puts], [2, 1]);
});
