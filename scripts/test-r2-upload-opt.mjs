import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { classifyR2Error, computeBackoffDelay, retryR2Op } from '../functions/utils/r2-retry.js';
import {
  recordUploadedPart,
  listUploadedParts,
  deletePartStates,
  cleanupExpiredUploadParts,
  cleanupTaskState,
} from '../functions/utils/chunk-state.js';
import { onRequestPost as initChunks, onRequestGet as getChunkStatus } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as uploadChunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as urlChunk } from '../functions/api/chunked-upload/url-chunk.js';
import { onRequestPost as completeChunks } from '../functions/api/chunked-upload/complete.js';
import { onRequestPost as abortChunks } from '../functions/api/chunked-upload/abort.js';
import { onRequestPost as directUpload } from '../functions/upload.js';
import { onRequestPost as mirrorUpload } from '../functions/api/upload-from-url.js';
import { makeMigratedEnv } from './test-utils.mjs';
import './test-r2-adaptive-upload.mjs';

const MB = 1024 * 1024;
const AUTH_HEADER = 'Basic ' + btoa('admin:secret');

function hexId(n) {
  return String(n).padStart(32, 'a');
}

function makeKv() {
  const entries = new Map();
  let putCount = 0;
  let getCount = 0;
  let deleteCount = 0;
  const putKeys = [];
  return {
    entries,
    get stats() {
      return { putCount, getCount, deleteCount, putKeys: putKeys.slice() };
    },
    async get(key, options) {
      getCount++;
      const value = entries.get(key)?.value ?? null;
      return options?.type === 'json' && value ? JSON.parse(value) : value;
    },
    async getWithMetadata(key) {
      getCount++;
      return entries.get(key) ?? { value: null, metadata: null };
    },
    async put(key, value, options) {
      putCount++;
      putKeys.push(key);
      entries.set(key, {
        value,
        metadata: options?.metadata,
        expiration: options?.expiration,
        expirationTtl: options?.expirationTtl,
      });
    },
    async delete(key) {
      deleteCount++;
      entries.delete(key);
    },
    async list({ prefix = '', cursor } = {}) {
      const keys = [...entries.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: cursor || undefined };
    },
  };
}

function makeAuthHeaders(extra = {}) {
  return { Authorization: AUTH_HEADER, ...extra };
}

function makeChunkRequest(uploadId, chunkIndex, byteLength) {
  return new Request(
    `https://example.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=${chunkIndex}`,
    {
      method: 'POST',
      headers: makeAuthHeaders({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(byteLength),
      }),
      body: new Uint8Array(byteLength),
    }
  );
}

function makeWaitUntil() {
  const pending = [];
  return {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.allSettled(pending.splice(0));
    },
  };
}

test('r2-retry: classifyR2Error, computeBackoffDelay, and retryR2Op behavior', async () => {
  assert.equal(classifyR2Error(new Error('NoSuchUpload: upload does not exist')), 'expired');
  assert.equal(classifyR2Error(new Error('InvalidPart: etag mismatch')), 'client');
  assert.equal(classifyR2Error(new Error('EntityTooSmall: part smaller than 5MB')), 'client');
  assert.equal(classifyR2Error(Object.assign(new Error('bad'), { status: 400 })), 'client');
  assert.equal(classifyR2Error(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'aborted');
  assert.equal(classifyR2Error(new Error('503 Service Unavailable')), 'transient');

  for (let i = 1; i <= 5; i++) {
    const d = computeBackoffDelay(i, 50, 400);
    assert.ok(d >= 0 && d <= 400);
  }

  let transientAttempts = 0;
  const okResult = await retryR2Op(async () => {
    transientAttempts++;
    if (transientAttempts < 3) throw new Error('temporary network reset');
    return 'recovered';
  }, { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 });
  assert.equal(okResult, 'recovered');
  assert.equal(transientAttempts, 3);

  let clientAttempts = 0;
  await assert.rejects(
    retryR2Op(async () => {
      clientAttempts++;
      throw new Error('EntityTooSmall');
    }, { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 10 }),
    /EntityTooSmall/
  );
  assert.equal(clientAttempts, 1);

  let expiredAttempts = 0;
  await assert.rejects(
    retryR2Op(async () => {
      expiredAttempts++;
      throw new Error('NoSuchUpload');
    }, { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 10 }),
    /NoSuchUpload/
  );
  assert.equal(expiredAttempts, 1);

  const ac = new AbortController();
  ac.abort();
  let abortedAttempts = 0;
  await assert.rejects(
    retryR2Op(async () => {
      abortedAttempts++;
      return 'never';
    }, { maxAttempts: 3, signal: ac.signal }),
    (err) => err.name === 'AbortError'
  );
  assert.equal(abortedAttempts, 0);
});

test('D1 upload_parts end-to-end: 0 KV part-state writes, resume via D1, complete & cleanup', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const wu = makeWaitUntil();

  const objects = new Map();
  const multipartParts = new Map();
  let headCalls = 0;

  const r2 = {
    async put() {},
    async list() { return { objects: [], truncated: false }; },
    async createMultipartUpload(key) {
      const uploadId = `r2-mp-${Date.now()}`;
      multipartParts.set(uploadId, { key, parts: new Map(), aborted: false });
      return { uploadId };
    },
    resumeMultipartUpload(key, r2UploadId) {
      return {
        async uploadPart(partNumber, body) {
          const state = multipartParts.get(r2UploadId);
          const size = body.byteLength ?? body.size ?? 0;
          const etag = `etag-p${partNumber}-${size}`;
          state.parts.set(partNumber, size);
          return { partNumber, etag };
        },
        async complete(parts) {
          const state = multipartParts.get(r2UploadId);
          let totalSize = 0;
          for (const p of parts) {
            totalSize += state.parts.get(p.partNumber) || 0;
          }
          objects.set(key, { size: totalSize, key });
          return { key, etag: 'final-etag', size: totalSize };
        },
        async abort() {
          const state = multipartParts.get(r2UploadId);
          if (state) state.aborted = true;
        },
      };
    },
    async head(key) {
      headCalls++;
      return objects.get(key) || null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };

  const env = {
    ...migrated,
    img_url: kv,
    R2_BUCKET: r2,
    BASIC_USER: 'admin',
    BASIC_PASS: 'secret',
  };

  const chunkSize = 8 * MB;
  const fileSize = 16 * MB + 1024;
  const totalChunks = Math.ceil(fileSize / chunkSize); // 3 chunks

  // 1. Init
  const initRes = await initChunks({
    request: new Request('https://example.test/api/chunked-upload/init', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        fileName: 'video.mp4',
        fileSize,
        fileType: 'video/mp4',
        totalChunks,
        chunkSize,
        storageMode: 'r2',
        uploadProtocol: 2,
        fileId: 'fp-video-1',
        resume: true,
      }),
    }),
    env,
    waitUntil: wu.waitUntil,
  });
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();
  assert.equal(initData.resumed, false);
  assert.equal(initData.chunkSize, chunkSize);
  assert.equal(initData.r2AdaptiveMultipart, undefined, 'R2 adaptive multipart is disabled by default');
  const uploadId = initData.uploadId;

  // 2. Upload chunks 0 and 1
  for (const idx of [0, 1]) {
    const res = await uploadChunk({
      request: makeChunkRequest(uploadId, idx, chunkSize),
      env,
      waitUntil: wu.waitUntil,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.partNumber, idx + 1);
  }

  // Verify 0 KV part-state writes, 2 D1 upload_parts rows
  const kvPartStateWrites = kv.stats.putKeys.filter((k) => k.startsWith('part-state:'));
  assert.equal(kvPartStateWrites.length, 0);
  const d1Rows = migrated._db
    .prepare('SELECT chunk_index, part_number, etag, size FROM upload_parts WHERE upload_id = ? ORDER BY chunk_index')
    .all(uploadId);
  assert.equal(d1Rows.length, 2);
  assert.deepEqual(d1Rows.map((r) => r.chunk_index), [0, 1]);

  // 3. Resume via init POST and GET status
  env.R2_ADAPTIVE_UPLOAD = 'true';
  const resumeRes = await initChunks({
    request: new Request('https://example.test/api/chunked-upload/init', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        fileName: 'video.mp4',
        fileSize,
        fileType: 'video/mp4',
        totalChunks,
        chunkSize,
        storageMode: 'r2',
        uploadProtocol: 2,
        fileId: 'fp-video-1',
        resume: true,
        uploadId,
      }),
    }),
    env,
    waitUntil: wu.waitUntil,
  });
  assert.equal(resumeRes.status, 200);
  const resumeData = await resumeRes.json();
  assert.equal(resumeData.resumed, true);
  assert.equal(resumeData.r2AdaptiveMultipart, true);
  assert.equal(resumeData.chunkSize, chunkSize, 'adaptive admission does not alter the established part size');
  assert.deepEqual(resumeData.uploadedChunks, [0, 1]);
  assert.equal(resumeData.parts.length, 2);

  const statusRes = await getChunkStatus({
    request: new Request(`https://example.test/api/chunked-upload/init?uploadId=${uploadId}`, {
      method: 'GET',
      headers: makeAuthHeaders(),
    }),
    env,
  });
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.deepEqual(statusData.uploadedChunks, [0, 1]);

  // 4. Upload final chunk 2
  const lastRes = await uploadChunk({
    request: makeChunkRequest(uploadId, 2, 1024),
    env,
    waitUntil: wu.waitUntil,
  });
  assert.equal(lastRes.status, 200);

  // 5. Complete (even passing empty parts array, server recovers all 3 from D1!)
  const completeRes = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId, parts: [] }),
    }),
    env,
    waitUntil: wu.waitUntil,
  });
  assert.equal(completeRes.status, 200);
  const completeData = await completeRes.json();
  assert.equal(completeData.success, true);
  assert.ok(typeof completeData.src === 'string' && completeData.src.startsWith('/file/'));
  assert.equal(headCalls, 0, 'matching R2 Complete result makes a second size read unnecessary');

  await wu.flush();

  const retryAfterLostResponse = (overrides = {}, currentEnv = env) => initChunks({
    request: new Request('https://example.test/api/chunked-upload/init', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + btoa(`${currentEnv.BASIC_USER}:${currentEnv.BASIC_PASS}`) },
      body: JSON.stringify({
        fileName: 'video.mp4',
        fileId: 'fp-video-1',
        fileSize,
        totalChunks,
        chunkSize,
        storageMode: 'r2',
        uploadProtocol: 2,
        uploadId,
        recoverCompleted: true,
        ...overrides,
      }),
    }),
    env: currentEnv,
    waitUntil: wu.waitUntil,
  });

  const recovered = await retryAfterLostResponse();
  assert.deepEqual(await recovered.json(), { success: true, completed: true, result: completeData });
  const differentOwner = await retryAfterLostResponse({}, { ...env, BASIC_USER: 'other' });
  const otherResult = await differentOwner.json();
  assert.equal(otherResult.completed, undefined);
  assert.notEqual(otherResult.uploadId, uploadId);

  const fresh = await retryAfterLostResponse({ resume: false });
  const freshResult = await fresh.json();
  assert.equal(freshResult.resumed, false);
  assert.notEqual(freshResult.uploadId, uploadId);
  assert.deepEqual(freshResult.uploadedChunks, []);

  // Verify D1 upload_parts cleaned up after complete
  const remainingRows = migrated._db
    .prepare('SELECT COUNT(*) as cnt FROM upload_parts WHERE upload_id = ?')
    .get(uploadId);
  assert.equal(remainingRows.cnt, 0);

  // Verify cleanupExpiredUploadParts removes expired rows only
  const nowSec = Math.floor(Date.now() / 1000);
  await recordUploadedPart(env, hexId(91), 0, { partNumber: 1, etag: 'e1', size: 10 }, { expiresAt: nowSec - 60 });
  await recordUploadedPart(env, hexId(92), 0, { partNumber: 1, etag: 'e2', size: 10 }, { expiresAt: nowSec + 3600 });
  await cleanupExpiredUploadParts(env);
  assert.equal((await listUploadedParts(env, hexId(91))).length, 0);
  assert.equal((await listUploadedParts(env, hexId(92))).length, 1);
  await deletePartStates(env, hexId(92), 1);
  assert.equal((await listUploadedParts(env, hexId(92))).length, 0);
});

test('KV fallback parallel listUploadedParts & R2-native cleanupTaskState avoids chunk-upload deletes', async () => {
  const kv = makeKv();
  const r2Deletes = [];
  const env = {
    img_url: kv,
    R2_BUCKET: {
      async delete(key) { r2Deletes.push(key); },
    },
  };

  const id = hexId(101);
  for (let i = 0; i < 25; i++) {
    await recordUploadedPart(env, id, i, { partNumber: i + 1, etag: `e-${i + 1}`, size: 1024 });
  }
  const parts = await listUploadedParts(env, id);
  assert.equal(parts.length, 25);
  assert.equal(parts[0].partNumber, 1);
  assert.equal(parts[24].partNumber, 25);

  await cleanupTaskState(env, id, {
    storageMode: 'r2',
    chunkBackend: 'r2',
    totalChunks: 25,
    r2Multipart: { key: 'real-object.bin', uploadId: 'mp-1' },
  });
  assert.equal(r2Deletes.length, 0);
  assert.equal((await listUploadedParts(env, id)).length, 0);
});

// Fault injection targets only upload_parts, not the separate deployment gate or
// the provider. Every request goes through the real chunked-upload handlers.
function d1PartFixture(t, { remote = false, fileId = 'receipt-fixture' } = {}) {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv(), counters = {creates: 0, puts: [], completes: 0, aborts: 0, deletes: 0, sourceReads: 0};
  let fault = null, readReply = null, completedKey, multipartKey;
  const receipts = new Map();
  const fileSize = 5 * MB + 3;
  const source = {url: 'https://origin.example/file.bin', validator: '"v1"'};
  const payload = {fileName: 'file.bin', fileSize, totalChunks: 2, chunkSize: 5 * MB,
    storageMode: 'r2', fileType: 'application/octet-stream', fileId, uploadProtocol: 2,
    ...(remote ? {rangeSource: source} : {})};
  const env = {img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret',
    DB: {...migrated.DB, prepare(sql) {
      if (fault === 'read' && /SELECT[\s\S]*FROM upload_parts/i.test(sql)) throw new Error('fixture: D1 part read unavailable');
      if (fault === 'write' && /INSERT OR REPLACE INTO upload_parts/i.test(sql)) throw new Error('fixture: D1 part write unavailable');
      const statement = migrated.DB.prepare(sql);
      if (readReply && /SELECT[\s\S]*FROM upload_parts/i.test(sql)) {
        return {...statement, bind(...args) {
          const bound = statement.bind(...args);
          return {...bound, async all() { return readReply; }};
        }};
      }
      if (fault === 'lost-ack' && /INSERT OR REPLACE INTO upload_parts/i.test(sql)) {
        return {...statement, bind(...args) {
          const bound = statement.bind(...args);
          return {...bound, async run() { await bound.run(); throw new Error('fixture: lost D1 acknowledgement'); }};
        }};
      }
      return statement;
    }}, R2_BUCKET: {
      async createMultipartUpload(key) { counters.creates++; multipartKey = key; return {key, uploadId: 'fixture-multipart'}; },
      resumeMultipartUpload(key, id) {
        assert.equal(key, multipartKey); assert.equal(id, 'fixture-multipart');
        return {
          async uploadPart(partNumber, body) {
            const bytes = typeof body?.getReader === 'function' ? await new Response(body).arrayBuffer() : body;
            counters.puts.push({partNumber, size: bytes.byteLength, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex')});
            return {partNumber, etag: 'fixture-etag-' + partNumber};
          },
          async complete(parts) { counters.completes++; completedKey = key; return {key, size: fileSize, etag: 'completed'}; },
          async abort() { counters.aborts++; },
        };
      },
      async head(key) { return key === completedKey ? {key, size: fileSize, etag: 'completed'} : null; },
      async get(key) { return receipts.has(key) ? {json: () => JSON.parse(receipts.get(key))} : null; },
      async put(key, value) { receipts.set(key, value); return {key, etag: 'receipt'}; },
      async delete() { counters.deletes++; },
    }};
  if (remote) t.mock.method(globalThis, 'fetch', async (_url, options) => {
    counters.sourceReads++;
    const [, start, end] = options.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
    return new Response(new Uint8Array(end - start + 1), {status: 206, headers: {
      ETag: source.validator, 'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    }});
  });
  const post = (path, body) => ({request: new Request(`https://example.test/api/chunked-upload/${path}`, {
    method: 'POST', headers: makeAuthHeaders({'Content-Type': 'application/json'}), body: JSON.stringify(body),
  }), env});
  const init = async () => {
    const r = await initChunks(post('init', payload)); assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()).uploadId;
  };
  return {init, initialResponse: () => initChunks(post('init', payload)), env, kv, counters, migrated, fault: value => { fault = value; }, readReply: value => { readReply = value; },
    local: (id, i, {fill = 0, sha256, bytes, length = i ? 3 : 5 * MB, signal} = {}) => uploadChunk({request: new Request(
      `https://example.test/api/chunked-upload/chunk?uploadId=${id}&chunkIndex=${i}`, {method: 'POST', signal,
        headers: makeAuthHeaders({'Content-Type':'application/octet-stream', 'Content-Length':String(length),
          ...(sha256 ? {'X-Chunk-SHA256':sha256} : {})}), body: bytes ?? new Uint8Array(length).fill(fill),
        ...(bytes?.getReader ? {duplex:'half'} : {}),
      }), env}),
    remote: (id, i, overrides = {}) => urlChunk(post('url-chunk', {uploadId: id, chunkIndex: i, ...source, ...overrides})),
    status: id => getChunkStatus({request: new Request(`https://example.test/api/chunked-upload/init?uploadId=${id}`, {headers: makeAuthHeaders()}), env}),
    resume: id => initChunks(post('init', {...payload, uploadId: id, resumeOnly: true})),
    complete: id => completeChunks(post('complete', {uploadId: id, parts: [1, 2].map(partNumber => ({partNumber, etag: 'fixture-etag-' + partNumber}))})),
    partCount: id => migrated._db.prepare('SELECT COUNT(*) AS n FROM upload_parts WHERE upload_id=?').get(id).n,
  };
}

async function assertPartUnavailable(response, code = 'R2_PART_RETRY') {
  assert.equal(response.status, 503, await response.clone().text());
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json();
  assert.equal(body.code, code);
  assert.equal(body.retryable, true);
  assert.notEqual(body.success, true);
}

test('D1-backed R2 part read/write outage never acknowledges an unrecorded part or changes the session', async t => {
  const f = d1PartFixture(t);
  f.fault('read');
  await assertPartUnavailable(await f.initialResponse(), 'R2_RESUME_RETRY');
  assert.equal(f.counters.creates, 0, 'an unavailable D1 part table cannot open a provider multipart');
  f.fault(null);
  const id = await f.init();
  f.fault('read');
  await assertPartUnavailable(await f.local(id, 0));
  assert.deepEqual(f.counters.puts, []);
  f.fault('write');
  await assertPartUnavailable(await f.local(id, 0));
  assert.equal(f.partCount(id), 0);
  assert.equal(await f.kv.get(`part-state:${id}:0`), null);
  assert.ok(await f.kv.get(`upload:${id}`));
  f.fault('read');
  await assertPartUnavailable(await f.status(id), 'R2_RESUME_RETRY');
  await assertPartUnavailable(await f.resume(id), 'R2_RESUME_RETRY');
  await assertPartUnavailable(await f.complete(id), 'R2_COMPLETE_RETRY');
  assert.deepEqual([f.counters.creates, f.counters.completes, f.counters.aborts, f.counters.deletes], [1, 0, 0, 0]);
  f.fault(null);
  assert.equal((await f.local(id, 0)).status, 200);
  assert.equal(f.partCount(id), 1);
  // A guessed/client-supplied ETag cannot stand in for a missing D1 receipt.
  const beforeComplete = await f.complete(id);
  assert.equal(beforeComplete.status, 409, await beforeComplete.clone().text());
  assert.equal((await beforeComplete.json()).code, 'CHUNKS_INCOMPLETE');
  assert.equal(f.counters.completes, 0);
  assert.equal((await f.local(id, 1)).status, 200);
  assert.equal(f.partCount(id), 2);
  const resumed = await f.status(id);
  assert.equal(resumed.status, 200);
  assert.deepEqual((await resumed.json()).uploadedChunks, [0, 1]);
  const completed = await f.complete(id);
  assert.equal(completed.status, 200, await completed.clone().text());
  assert.deepEqual(f.counters.puts.map(p => p.partNumber), [1, 1, 2]);
  assert.deepEqual([f.counters.creates, f.counters.completes, f.counters.aborts, f.counters.deletes], [1, 1, 0, 0]);
});

test('D1-backed local R2 retry recovers a lost write acknowledgement without overwriting a recorded part', async t => {
  const f = d1PartFixture(t);
  const id = await f.init();
  f.fault('lost-ack');
  await assertPartUnavailable(await f.local(id, 0));
  assert.equal(f.partCount(id), 1);
  assert.equal(await f.kv.get(`part-state:${id}:0`), null);
  assert.equal(f.counters.puts.length, 1);
  f.fault(null);
  const retry = await f.local(id, 0);
  assert.equal(retry.status, 200, await retry.clone().text());
  assert.equal((await retry.json()).etag, 'fixture-etag-1');
  assert.equal(f.counters.puts.length, 1);
  const db = f.env.DB;
  f.env.DB = undefined;
  await assertPartUnavailable(await f.local(id, 1));
  assert.equal(f.counters.puts.length, 1);
  f.env.DB = db;
});

test('pinned local R2 requires actual matching replay bytes, not equal size or a repeated client digest', async t => {
  const f = d1PartFixture(t);
  const id = await f.init();
  const expected = createHash('sha256').update(Buffer.alloc(3, 65)).digest('hex');
  const first = await f.local(id, 1, {fill: 65});
  assert.equal(first.status, 200);
  assert.equal((await first.json()).sha256, expected);
  assert.equal(f.migrated._db.prepare('SELECT sha256 FROM upload_parts WHERE upload_id=? AND chunk_index=1').get(id).sha256, expected);
  const wrong = await f.local(id, 1, {fill: 66});
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).code, 'R2_PART_INVALID');
  const same = await f.local(id, 1, {fill: 65});
  assert.equal(same.status, 200);
  assert.equal((await same.json()).reused, true);
  assert.equal(f.counters.puts.length, 1);
  assert.equal(f.counters.puts[0].sha256, expected);
  const short = await f.local(id, 1, {bytes:new Uint8Array(2)});
  assert.equal(short.status, 400);
  assert.equal((await short.json()).code, 'CHUNK_BYTES_MISMATCH');
  assert.equal(f.counters.puts.length, 1);

  // An anomalous new pinned row without a trustworthy digest is not proof
  // of equal content and cannot authorize replacement of its old ETag.
  f.migrated._db.prepare('UPDATE upload_parts SET sha256=NULL WHERE upload_id=? AND chunk_index=1').run(id);
  const unknown = await f.local(id, 1, {fill: 65});
  assert.equal(unknown.status, 409);
  assert.equal((await unknown.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(unknown.headers.get('Cache-Control'), 'no-store');
  assert.equal(f.counters.puts.length, 1);
  assert.equal(f.partCount(id), 1);
  assert.ok(await f.kv.get(`upload:${id}`));
  assert.deepEqual([f.counters.creates,f.counters.aborts,f.counters.deletes],[1,0,0]);
});

test('pinned R2 streaming replay validates actual bytes; unsupported incremental hash never PUTs', async t => {
  // Portable harness for required CI: actual Workerd native streams are
  // separately verified by scripts/verify/r2-pinned-local-stream.mjs.
  const fixedDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  const digestDescriptor = Object.getOwnPropertyDescriptor(crypto, 'DigestStream');
  class TestFixedLengthStream extends TransformStream {
    constructor(size) {
      let written=0;
      super({
        transform(value, controller) {
          written += value.byteLength;
          if (written > size) throw new Error('FixedLengthStream exceeded');
          controller.enqueue(value);
        },
        flush() { if (written !== size) throw new Error('FixedLengthStream ended prematurely'); },
      });
    }
  }
  class TestDigestStream extends WritableStream {
    constructor() {
      const hash = createHash('sha256');
      let finish, fail;
      const digest = new Promise((resolve,reject) => { finish=resolve; fail=reject; });
      super({
        write(value) { hash.update(value); },
        close() { finish(Uint8Array.from(hash.digest()).buffer); },
        abort(reason) { fail(reason); },
      });
      this.digest=digest;
    }
  }
  Object.defineProperty(globalThis,'FixedLengthStream',{value:TestFixedLengthStream,configurable:true});
  Object.defineProperty(crypto,'DigestStream',{value:TestDigestStream,configurable:true});
  t.after(() => {
    if (fixedDescriptor) Object.defineProperty(globalThis,'FixedLengthStream',fixedDescriptor); else delete globalThis.FixedLengthStream;
    if (digestDescriptor) Object.defineProperty(crypto,'DigestStream',digestDescriptor); else delete crypto.DigestStream;
  });
  const legacy = d1PartFixture(t);
  const id = await legacy.init();
  const bytes = () => new Uint8Array(3).fill(65);
  const sha256 = createHash('sha256').update(bytes()).digest('hex');
  const first = await legacy.local(id,1,{bytes:bytes()});
  assert.equal(first.status,200);
  assert.equal((await first.json()).sha256,sha256);
  assert.equal((await legacy.local(id,1,{fill:66})).status,400);
  const reuse = await legacy.local(id,1,{bytes:bytes()});
  assert.equal((await reuse.json()).reused,true);
  assert.equal(legacy.counters.puts.length,1);
  const sampled = d1PartFixture(t,{fileId:'sha256-sample-v1-'+'f'.repeat(64)});
  const sid = await sampled.init();
  // The current sampled client SHA remains the first-write contract; no
  // native digest is needed in that hot path, but a replay must digest.
  Object.defineProperty(crypto,'DigestStream',{value:undefined,configurable:true});
  await assertPartUnavailable(await legacy.local(id,0));
  assert.equal(legacy.counters.puts.length,1);
  assert.equal((await sampled.local(sid,1,{bytes:bytes(),sha256})).status,200);
  await assertPartUnavailable(await sampled.local(sid,1,{bytes:bytes(),sha256}));
  assert.equal(sampled.counters.puts.length,1);
  Object.defineProperty(crypto,'DigestStream',{value:TestDigestStream,configurable:true});
  const wrong = await sampled.local(sid,1,{fill:66,sha256});
  assert.equal(wrong.status,400);
  assert.equal((await wrong.json()).code,'R2_PART_INVALID');
  assert.equal((await (await sampled.local(sid,1,{bytes:bytes(),sha256})).json()).reused,true);
  assert.equal(sampled.counters.puts.length,1);
});

test('pre-pin local R2 legacy same-index upload behavior remains compatible', async t => {
  const f = d1PartFixture(t);
  const id = await f.init();
  const task = JSON.parse(await f.kv.get(`upload:${id}`));
  delete task.r2PartReceiptStore;
  await f.kv.put(`upload:${id}`, JSON.stringify(task));
  assert.equal((await f.local(id, 1, {fill:65})).status, 200);
  assert.equal((await f.local(id, 1, {fill:66})).status, 200);
  assert.equal(f.counters.puts.length, 2);
  assert.notEqual(f.counters.puts[0].sha256, f.counters.puts[1].sha256);
});

test('D1-backed URL R2 chunk refuses a receipt outage before source fetch; stale KV cannot become an ACK', async t => {
  const f = d1PartFixture(t, {remote: true});
  const id = await f.init();
  await f.kv.put(`part-state:${id}:0`, JSON.stringify({partNumber: 1, size: 5 * MB, etag: 'legacy-witness'}));
  f.fault('read');
  await assertPartUnavailable(await f.remote(id, 0));
  assert.equal(f.counters.sourceReads, 0);
  assert.deepEqual(f.counters.puts, []);
  f.fault(null);
  const sent = await f.remote(id, 0);
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal((await sent.json()).etag, 'fixture-etag-1');
  assert.equal(f.partCount(id), 1);
  assert.equal(f.counters.sourceReads, 1);
  const replay = await f.remote(id, 0);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).reused, true);
  assert.equal(f.counters.sourceReads, 1);
  assert.equal(f.counters.puts.length, 1);
  // The legacy witness was neither promoted nor removed by request-time read.
  assert.ok(await f.kv.get(`part-state:${id}:0`));
  // An existing pre-pin task can still reconcile that old witness, but only
  // on a definitive healthy D1 miss (and the validated task/source/part size).
  const task = JSON.parse(await f.kv.get(`upload:${id}`));
  delete task.r2PartReceiptStore;
  await f.kv.put(`upload:${id}`, JSON.stringify(task));
  f.migrated._db.prepare('DELETE FROM upload_parts WHERE upload_id=?').run(id);
  const legacy = await f.remote(id, 0);
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).etag, 'legacy-witness');
  f.fault('read');
  await assertPartUnavailable(await f.remote(id, 0));
  assert.equal(f.counters.sourceReads, 1);
  assert.equal(f.counters.puts.length, 1);
});

test('a pinned R2 URL receipt reuses only the original strong validator and fixed source geometry', async t => {
  const f = d1PartFixture(t, {remote:true});
  const id = await f.init();
  assert.equal((await f.remote(id, 0)).status, 200);
  assert.equal((await (await f.remote(id, 0)).json()).reused, true);
  for (const overrides of [{url:'https://origin.example/other.bin'}, {validator:'"v2"'}, {validator:'W/"v1"'}]) {
    const changed = await f.remote(id, 0, overrides);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).code, 'SOURCE_CHANGED');
  }
  assert.equal(f.counters.sourceReads, 1);
  assert.equal(f.counters.puts.length, 1);
  // A missing part must not follow a different resource using the same
  // validator string. ETags are scoped to the original resource.
  let redirectReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    redirectReads++;
    assert.equal(options.headers['If-Range'], '"v1"');
    if (url === 'https://origin.example/file.bin') return new Response(null,
      {status:302, headers:{Location:'https://origin.example/other.bin'}});
    assert.equal(url, 'https://origin.example/other.bin');
    return new Response(new Uint8Array(3), {status:206, headers:{ETag:'"v1"',
      'Content-Range':`bytes ${5*MB}-${5*MB+2}/${5*MB+3}`}});
  });
  const redirected = await f.remote(id, 1);
  assert.equal(redirected.status, 409);
  assert.equal((await redirected.json()).code, 'SOURCE_CHANGED');
  assert.equal(redirectReads, 2);
  assert.equal(f.counters.puts.length, 1);
  assert.equal(f.partCount(id), 1);
});

test('required D1 R2 readers cannot turn an unacknowledged or malformed SELECT into a legacy miss', async t => {
  const f = d1PartFixture(t, {remote: true});
  const id = await f.init();
  const task = JSON.parse(await f.kv.get(`upload:${id}`));
  delete task.r2PartReceiptStore; // explicit pre-pin compatibility path
  await f.kv.put(`upload:${id}`, JSON.stringify(task));
  await f.kv.put(`part-state:${id}:0`, JSON.stringify({partNumber: 1, size: 5 * MB, etag: 'legacy-witness'}));
  const get = f.kv.get.bind(f.kv);
  let legacyReads = 0;
  t.mock.method(f.kv, 'get', async (key, options) => {
    if ((Array.isArray(key) ? key : [key]).some(k => String(k).startsWith('part-state:'))) legacyReads++;
    return get(key, options);
  });
  for (const reply of [{results: []}, {success: false, results: []}, {success: true, results: {}}, {success: true, results: [null]}]) {
    f.readReply(reply);
    await assertPartUnavailable(await f.remote(id, 0));
    await assertPartUnavailable(await f.status(id), 'R2_RESUME_RETRY');
    await assertPartUnavailable(await f.resume(id), 'R2_RESUME_RETRY');
    await assertPartUnavailable(await f.complete(id), 'R2_COMPLETE_RETRY');
  }
  assert.equal(legacyReads, 0);
  assert.equal(f.counters.sourceReads, 0);
  assert.deepEqual(f.counters.puts, []);
  assert.deepEqual([f.counters.creates, f.counters.completes, f.counters.aborts, f.counters.deletes], [1, 0, 0, 0]);
  f.readReply(null);
  const recovered = await f.remote(id, 0);
  assert.equal((await recovered.json()).etag, 'legacy-witness');
  assert.equal(legacyReads, 1);
});

test('required D1 R2 readers reject wrong coordinates, invalid sizes, duplicate and out-of-order receipts', async t => {
  const f = d1PartFixture(t);
  const id = await f.init();
  const row = (chunkIndex, fields = {}) => ({chunk_index: chunkIndex, part_number: chunkIndex + 1,
    etag: `fixture-etag-${chunkIndex + 1}`, size: chunkIndex === 0 ? 5 * MB : 3, uploaded_at: Date.now(), ...fields});
  for (const invalid of [row(0, {part_number: 2}), row(0, {chunk_index: 1}), row(0, {size: 0}),
    row(0, {size: -1}), row(0, {size: 1.5}), row(0, {size: undefined}), row(0, {size: '5242880'})]) {
    f.readReply({success: true, results: [invalid]});
    await assertPartUnavailable(await f.local(id, 0));
  }
  for (const rows of [[row(0, {part_number: 2})], [row(0, {size: 0})], [row(0), row(0)], [row(1), row(0)], [row(2)]]) {
    f.readReply({success: true, results: rows});
    await assertPartUnavailable(await f.status(id), 'R2_RESUME_RETRY');
    await assertPartUnavailable(await f.complete(id), 'R2_COMPLETE_RETRY');
  }
  assert.deepEqual(f.counters.puts, []);
  assert.deepEqual([f.counters.creates, f.counters.completes, f.counters.aborts, f.counters.deletes], [1, 0, 0, 0]);
});

test('pre-pin R2 compatibility retains only exact legacy unknown-size evidence and never invents a verified byte count', async t => {
  const f = d1PartFixture(t, {remote: true});
  const id = await f.init();
  const task = JSON.parse(await f.kv.get(`upload:${id}`));
  delete task.r2PartReceiptStore;
  await f.kv.put(`upload:${id}`, JSON.stringify(task));
  // A pre-pin D1 row with the actual historical schema default size=0 is
  // retained as a locator, not guessed to have the task's expected byte count.
  f.migrated._db.prepare('INSERT INTO upload_parts(upload_id,chunk_index,part_number,etag,uploaded_at) VALUES(?,0,1,?,?)')
    .run(id, 'legacy-d1', Date.now());
  let status = await f.status(id);
  assert.equal(status.status, 200);
  assert.deepEqual((await status.json()).parts, [{partNumber: 1, etag: 'legacy-d1'}]);
  f.migrated._db.prepare('DELETE FROM upload_parts WHERE upload_id=?').run(id);
  await f.kv.put(`part-state:${id}:0`, JSON.stringify({partNumber: 1, etag: 'legacy-kv'}));
  status = await f.status(id);
  assert.equal(status.status, 200);
  assert.deepEqual((await status.json()).parts, [{partNumber: 1, etag: 'legacy-kv'}]);
  await f.kv.put(`part-state:${id}:0`, JSON.stringify({partNumber: 2, etag: 'wrong-index'}));
  await assertPartUnavailable(await f.status(id), 'R2_RESUME_RETRY');
  await assertPartUnavailable(await f.remote(id, 0));
  assert.deepEqual(f.counters.puts, []);
  await f.kv.put(`part-state:${id}:0`, JSON.stringify({partNumber: 1, etag: 'legacy-kv'}));
  // Exact original Range validator and geometry let the old task request the
  // same part again; unknown size alone cannot authorize a reused HTTP ACK.
  const recovered = await f.remote(id, 0);
  assert.equal(recovered.status, 200);
  const data = await recovered.json();
  assert.equal(data.reused, false);
  assert.equal(data.size, 5 * MB);
  assert.equal(f.counters.sourceReads, 1);
  assert.equal(f.counters.puts.length, 1);
  assert.equal(f.partCount(id), 1);
  assert.ok(await f.kv.get(`part-state:${id}:0`));
});

test('chunk.js: retries transient R2 uploadPart and classifies expired/invalid/retry errors', async () => {
  const kv = makeKv();
  const ownerId = 'admin';
  const makeTask = (uploadId) => ({
    uploadId,
    ownerId,
    fileName: 'a.bin',
    fileSize: 10 * MB,
    totalChunks: 2,
    chunkSize: 5 * MB,
    storageMode: 'r2',
    chunkBackend: 'r2',
    r2Multipart: { key: `k-${uploadId}`, uploadId: `mp-${uploadId}` },
    uploadProtocol: 2,
    createdAt: Date.now(),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });

  // Case 1: transient error succeeds on 2nd attempt
  let attempts1 = 0;
  const id1 = hexId(201);
  await kv.put(`upload:${id1}`, JSON.stringify(makeTask(id1)));
  const res1 = await uploadChunk({
    request: makeChunkRequest(id1, 0, 5 * MB),
    env: {
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        resumeMultipartUpload() {
          return {
            async uploadPart(partNumber) {
              attempts1++;
              if (attempts1 === 1) throw new Error('R2 temporary timeout');
              return { partNumber, etag: 'ok-etag' };
            },
          };
        },
      },
    },
  });
  assert.equal(res1.status, 200);
  assert.equal(attempts1, 2);

  // Case 2: NoSuchUpload -> 404 R2_UPLOAD_EXPIRED (fast-fail, 1 attempt)
  let attempts2 = 0;
  const id2 = hexId(202);
  await kv.put(`upload:${id2}`, JSON.stringify(makeTask(id2)));
  const res2 = await uploadChunk({
    request: makeChunkRequest(id2, 0, 5 * MB),
    env: {
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        resumeMultipartUpload() {
          return {
            async uploadPart() {
              attempts2++;
              throw new Error('NoSuchUpload: expired');
            },
          };
        },
      },
    },
  });
  assert.equal(res2.status, 404);
  assert.equal((await res2.json()).code, 'R2_UPLOAD_EXPIRED');
  assert.equal(attempts2, 1);

  // Case 3: Persistent transient error -> 503 R2_PART_RETRY + Retry-After: 1
  const id3 = hexId(203);
  await kv.put(`upload:${id3}`, JSON.stringify(makeTask(id3)));
  const res3 = await uploadChunk({
    request: makeChunkRequest(id3, 0, 5 * MB),
    env: {
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        resumeMultipartUpload() {
          return {
            async uploadPart() {
              throw new Error('503 Internal Error');
            },
          };
        },
      },
    },
  });
  assert.equal(res3.status, 503);
  assert.equal(res3.headers.get('Retry-After'), '1');
  assert.equal((await res3.json()).code, 'R2_PART_RETRY');

  // Case 4: InvalidPart client error -> 400 R2_PART_INVALID (fast-fail, 1 attempt)
  let attempts4 = 0;
  const id4 = hexId(204);
  await kv.put(`upload:${id4}`, JSON.stringify(makeTask(id4)));
  const res4 = await uploadChunk({
    request: makeChunkRequest(id4, 0, 5 * MB),
    env: {
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        resumeMultipartUpload() {
          return {
            async uploadPart() {
              attempts4++;
              throw new Error('InvalidPart: malformed part');
            },
          };
        },
      },
    },
  });
  assert.equal(res4.status, 400);
  assert.equal((await res4.json()).code, 'R2_PART_INVALID');
  assert.equal(attempts4, 1);
});

test('complete.js: transient complete preserves parts, mismatch size fails cleanly, head reused, metadata retryable', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const ownerId = 'admin';

  // Case A: mp.complete transient error when object does not exist -> 503 R2_COMPLETE_RETRY WITHOUT abort, retry succeeds!
  let abortCallsA = 0;
  let completeAttemptsA = 0;
  let headCallsA = 0;
  const objectsA = new Map();
  const idA = hexId(301);
  const taskBase = {
    ownerId,
    fileName: 't.bin',
    fileSize: 5 * MB,
    totalChunks: 1,
    chunkSize: 5 * MB,
    storageMode: 'r2',
    chunkBackend: 'r2',
    uploadProtocol: 2,
    createdAt: Date.now(),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  await kv.put(`upload:${idA}`, JSON.stringify({
    ...taskBase,
    uploadId: idA,
    r2Multipart: { key: 'k-transient.bin', uploadId: 'mp-transient' },
  }));
  const envA = {
    ...migrated,
    img_url: kv,
    BASIC_USER: 'admin',
    BASIC_PASS: 'secret',
    R2_BUCKET: {
      async put() {},
      resumeMultipartUpload(key) {
        return {
          async complete() {
            completeAttemptsA++;
            if (completeAttemptsA === 1) throw new Error('503 transient complete error');
            objectsA.set(key, { size: 5 * MB });
            return { key, etag: 'done' };
          },
          async abort() { abortCallsA++; },
        };
      },
      async head(key) { headCallsA++; return objectsA.get(key) || null; },
      async delete(key) { objectsA.delete(key); },
    },
  };

  const resA1 = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idA, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: envA,
  });
  assert.equal(resA1.status, 503);
  assert.equal((await resA1.json()).code, 'R2_COMPLETE_RETRY');
  assert.equal(abortCallsA, 0);

  const resA2 = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idA, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: envA,
  });
  assert.equal(resA2.status, 200);
  assert.equal(completeAttemptsA, 2);
  assert.equal(headCallsA, 2, 'ambiguous acknowledgment and missing completion size each require head');

  // Case B: a mismatched object might belong to a different attempt. Preserve it and the task.
  let abortCallsB = 0;
  let deleteCallsB = 0;
  const idB = hexId(302);
  await kv.put(`upload:${idB}`, JSON.stringify({
    ...taskBase,
    uploadId: idB,
    r2Multipart: { key: 'k-mismatch.bin', uploadId: 'mp-mismatch' },
  }));
  const resB = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idB, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: {
      ...migrated,
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        resumeMultipartUpload() {
          return {
            async complete() { throw new Error('already completed'); },
            async abort() { abortCallsB++; },
          };
        },
        async head() { return { size: 12345 }; }, // mismatched!
        async delete() { deleteCallsB++; },
      },
    },
  });
  assert.equal(resB.status, 409);
  assert.equal((await resB.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(deleteCallsB, 0);
  assert.equal(abortCallsB, 0);
  assert.ok(await kv.get('upload:' + idB));

  // Case C: mp.complete throws & headObj exists with MATCHING size -> head called ONLY ONCE, succeeds!
  let headCallsC = 0;
  const idC = hexId(303);
  await kv.put(`upload:${idC}`, JSON.stringify({
    ...taskBase,
    uploadId: idC,
    r2Multipart: { key: 'k-reuse.bin', uploadId: 'mp-reuse' },
  }));
  const resC = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idC, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: {
      ...migrated,
      img_url: kv,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        async put() {},
        resumeMultipartUpload() {
          return {
            async complete() { throw new Error('already completed by concurrent retry'); },
            async abort() {},
          };
        },
        async head() {
          headCallsC++;
          return { size: 5 * MB };
        },
        async delete() {},
      },
    },
  });
  assert.equal(resC.status, 200);
  assert.equal(headCallsC, 1);

  // Case D: object_ready metadata failure -> keeps object + retryable: true; 2nd complete skips mp.complete and succeeds!
  let completeCallsD = 0;
  let headCallsD = 0;
  let deleteCallsD = 0;
  let failMetaWrite = true;
  const idD = hexId(304);
  const kvD = makeKv();
  const origPut = kvD.put.bind(kvD);
  kvD.put = async (key, value, options) => {
    if (failMetaWrite && key.startsWith('r2:')) {
      failMetaWrite = false;
      throw new Error('KV temporary write outage');
    }
    return origPut(key, value, options);
  };
  await kvD.put(`upload:${idD}`, JSON.stringify({
    ...taskBase,
    uploadId: idD,
    r2Multipart: { key: 'k-meta.bin', uploadId: 'mp-meta' },
  }));
  const envD = {
    img_url: kvD,
    BASIC_USER: 'admin',
    BASIC_PASS: 'secret',
    R2_BUCKET: {
      async put() {},
      resumeMultipartUpload(key) {
        return {
          async complete() {
            completeCallsD++;
            return { key, etag: 'e-meta', size: 1 }; // Inconsistent metadata must be checked against HEAD.
          },
          async abort() {},
        };
      },
      async head() { headCallsD++; return { size: 5 * MB }; },
      async delete() { deleteCallsD++; },
    },
  };

  const resD1 = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idD, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: envD,
  });
  assert.equal(resD1.status, 500);
  const bodyD1 = await resD1.json();
  assert.equal(bodyD1.code, 'METADATA_WRITE_FAILED');
  assert.equal(bodyD1.retryable, true);
  assert.equal(deleteCallsD, 0);
  assert.equal(completeCallsD, 1);
  assert.equal(headCallsD, 1);

  const resD2 = await completeChunks({
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId: idD, parts: [{ partNumber: 1, etag: 'e1' }] }),
    }),
    env: envD,
  });
  assert.equal(resD2.status, 200);
  assert.equal(completeCallsD, 1); // Did NOT re-call mp.complete!
  assert.equal(headCallsD, 2);
});

test('abort.js: deduplicates R2 aborts and cleans D1 upload_parts', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const ownerId = 'admin';
  const uploadId = hexId(401);
  const abortTargets = [];

  const env = {
    ...migrated,
    img_url: kv,
    BASIC_USER: 'admin',
    BASIC_PASS: 'secret',
    R2_BUCKET: {
      async head() { return null; },
      resumeMultipartUpload(key, r2UploadId) {
        return {
          async abort() {
            abortTargets.push(`${key}::${r2UploadId}`);
          },
        };
      },
    },
  };

  await kv.put(`upload:${uploadId}`, JSON.stringify({
    uploadId,
    ownerId,
    uploadProtocol: 2,
    totalChunks: 2,
    storageMode: 'r2',
    r2Multipart: { key: 'dup.bin', uploadId: 'mp-dup' },
  }));
  await kv.put(`user-multiparts:${ownerId}`, JSON.stringify([
    { uploadId, key: 'dup.bin', r2UploadId: 'mp-dup', totalChunks: 2, createdAt: Date.now() },
  ]));
  await recordUploadedPart(env, uploadId, 0, { partNumber: 1, etag: 'e1', size: 5 * MB });
  await recordUploadedPart(env, uploadId, 1, { partNumber: 2, etag: 'e2', size: 1024 });

  const res = await abortChunks({
    request: new Request('https://example.test/api/chunked-upload/abort', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uploadId }),
    }),
    env,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(abortTargets, ['dup.bin::mp-dup']);
  assert.equal((await listUploadedParts(env, uploadId)).length, 0);
  assert.equal(await kv.get(`upload:${uploadId}`), null);
});

test('upload.js direct R2 upload: retries transient put and rolls back orphan R2 object on metadata failure', async () => {
  // 1. Transient R2 put recovers on retry
  let putAttempts = 0;
  const kvOk = makeKv();
  const fd1 = new FormData();
  fd1.set('file', new File(['hello r2'], 'hello.txt', { type: 'text/plain' }));
  fd1.set('storageMode', 'r2');
  const res1 = await directUpload({
    request: new Request('https://example.test/upload', {
      method: 'POST',
      headers: makeAuthHeaders(),
      body: fd1,
    }),
    env: {
      img_url: kvOk,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        async put() {
          putAttempts++;
          if (putAttempts === 1) throw new Error('R2 temporary put error');
        },
        async delete() {},
      },
    },
  });
  assert.equal(res1.status, 200);
  assert.equal(putAttempts, 2);

  // 2. Metadata write fails after R2 put -> deletes orphan R2 object
  const deletedKeys = [];
  const kvFail = makeKv();
  const origPut = kvFail.put.bind(kvFail);
  kvFail.put = async (key, value, options) => {
    if (key.startsWith('r2:')) throw new Error('KV write failed');
    return origPut(key, value, options);
  };
  const fd2 = new FormData();
  fd2.set('file', new File(['orphan check'], 'orphan.txt', { type: 'text/plain' }));
  fd2.set('storageMode', 'r2');
  const res2 = await directUpload({
    request: new Request('https://example.test/upload', {
      method: 'POST',
      headers: makeAuthHeaders(),
      body: fd2,
    }),
    env: {
      img_url: kvFail,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        async put() {},
        async delete(key) { deletedKeys.push(key); },
      },
    },
  });
  assert.equal(res2.status, 500);
  assert.equal(deletedKeys.length, 1);
});

test('upload-from-url.js R2 mirroring: retries transient uploadPart, retains object after unconfirmed registration', async (t) => {
  // 1. Transient uploadPart failure recovers on 2nd attempt (9MB > 8MB R2_STREAM_PART_SIZE -> multipart)
  let partAttempts = 0;
  let firstPartFinished = false;
  let finalPartOverlapped = false;
  let remaining1 = 9;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (remaining1-- > 0) controller.enqueue(new Uint8Array(MB));
      else controller.close();
    },
  })));
  const res1 = await mirrorUpload({
    request: new Request('https://example.test/api/upload-from-url', {
      method: 'POST',
      headers: makeAuthHeaders({ Accept: 'application/json' }),
      body: JSON.stringify({ url: 'https://origin.example/sample.bin', storageMode: 'r2' }),
    }),
    env: {
      img_url: makeKv(),
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        async createMultipartUpload() {
          return {
            async uploadPart(partNumber) {
              partAttempts++;
              if (partNumber === 1 && partAttempts === 1) throw new Error('503 R2 part busy');
              if (partNumber === 1) firstPartFinished = true;
              if (partNumber === 2) finalPartOverlapped = !firstPartFinished;
              return { partNumber, etag: `etag-${partNumber}` };
            },
            async complete() {},
            async abort() {},
          };
        },
        async put() {},
        async delete() {},
      },
    },
  });
  assert.equal(res1.status, 200);
  assert.ok(finalPartOverlapped, "last part can finish while the first is retrying");
  assert.ok(partAttempts >= 3); // 1 failed + 1 succeeded for part 1 + 1 for part 2

  // 2. An index write exception is not proof that publication failed.
  const deletedKeys = [];
  let remaining2 = 9;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (remaining2-- > 0) controller.enqueue(new Uint8Array(MB));
      else controller.close();
    },
  })));
  const kvFail = makeKv();
  const origPut = kvFail.put.bind(kvFail);
  kvFail.put = async (key, value, options) => {
    if (key.startsWith('r2:')) throw new Error('KV outage');
    return origPut(key, value, options);
  };
  const res2 = await mirrorUpload({
    request: new Request('https://example.test/api/upload-from-url', {
      method: 'POST',
      headers: makeAuthHeaders({ Accept: 'application/json' }),
      body: JSON.stringify({ url: 'https://origin.example/sample2.bin', storageMode: 'r2' }),
    }),
    env: {
      img_url: kvFail,
      BASIC_USER: 'admin',
      BASIC_PASS: 'secret',
      R2_BUCKET: {
        async createMultipartUpload() {
          return {
            async uploadPart(partNumber) { return { partNumber, etag: `e-${partNumber}` }; },
            async complete() {},
            async abort() {},
          };
        },
        async put() {},
        async delete(key) { deletedKeys.push(key); },
      },
    },
  });
  assert.equal(res2.status, 409);
  assert.equal((await res2.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(deletedKeys.length, 0);
});

test('init returns while expired multipart cleanup is blocked and retains the new index entry', { timeout: 3000 }, async () => {
  const kv = makeKv();
  const wu = makeWaitUntil();
  const indexKey = 'user-multiparts:admin';
  const oldId = hexId(42);
  await kv.put(indexKey, JSON.stringify([{
    uploadId: oldId, key: 'old-key', r2UploadId: 'old-multipart',
    expiresAt: Math.floor(Date.now() / 1000) - 60,
  }]));
  await kv.put(`upload:${oldId}`, JSON.stringify({ ownerId: 'admin',
    r2Multipart: { key: 'old-key', uploadId: 'old-multipart' } }));

  let startAbort;
  const abortStarted = new Promise(resolve => { startAbort = resolve; });
  let releaseAbort;
  const abortGate = new Promise(resolve => { releaseAbort = resolve; });
  const env = {
    BASIC_USER: 'admin',
    BASIC_PASS: 'secret',
    img_url: kv,
    R2_BUCKET: {
      async list() { return { objects: [], truncated: false }; },
      async createMultipartUpload() { return { uploadId: 'new-multipart' }; },
      async head() { return null; },
      resumeMultipartUpload(key, id) {
        assert.equal(id, 'old-multipart');
        return { async abort() { startAbort(); await abortGate; } };
      },
    },
  };

  const init = initChunks({
    env,
    waitUntil: wu.waitUntil,
    request: new Request('https://example.test/api/chunked-upload/init', {
      method: 'POST',
      headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        fileName: 'new.bin', fileSize: 16 * MB, chunkSize: 8 * MB,
        totalChunks: 2, storageMode: 'r2', uploadProtocol: 2,
      }),
    }),
  });

  try {
    await abortStarted;
    const response = await Promise.race([
      init,
      new Promise(resolve => setImmediate(() => resolve(null))),
    ]);
    assert.ok(response, 'init must resolve without waiting for abort');
    assert.equal(response.status, 200);
    const { uploadId } = await response.json();
    assert.ok((await kv.get(indexKey, { type: 'json' })).some(entry => entry.uploadId === uploadId));
    assert.ok(await kv.get(`upload:${oldId}`));
    const writesBeforeCleanup = kv.stats.putCount;
    releaseAbort();
    await wu.flush();
    assert.equal(kv.stats.putCount, writesBeforeCleanup);
    assert.equal(await kv.get(`upload:${oldId}`), null);
    assert.ok((await kv.get(indexKey, { type: 'json' })).some(entry => entry.uploadId === uploadId));
  } finally {
    releaseAbort();
    await init;
    await wu.flush();
  }
});

test('KV-only multipart completion indexes the exact selected folder', async () => {
  const kv = makeKv(), partSize = 5 * MB, fileSize = partSize + 17;
  const folderPath = '课程/数学 #2 & 资料';
  const pieces = new Map();
  let object; const receipts = new Map();
  const env = {
    img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret',
    R2_BUCKET: {
      async get(key) { const saved = receipts.get(key); return saved && { json: async () => saved }; },
      async put(key, text, opts) {
        if (opts?.onlyIf?.etagDoesNotMatch === '*' && receipts.has(key)) return null;
        receipts.set(key, JSON.parse(text)); return { key, etag: 'receipt' };
      },
      async list() { return { objects: [], truncated: false }; },
      async createMultipartUpload() { return { uploadId: 'folder-multipart' }; },
      resumeMultipartUpload(key) {
        return {
          async uploadPart(partNumber, body) {
            pieces.set(partNumber, (await new Response(body).arrayBuffer()).byteLength);
            return { partNumber, etag: 'part-' + partNumber };
          },
          async complete(parts) {
            object = { key, etag: 'done', size: parts.reduce((sum, part) => sum + pieces.get(part.partNumber), 0) };
            return { ...object, etag: 'done' };
          },
          async abort() {},
        };
      },
      async head() { return object || null; },
      async delete() { object = undefined; },
    },
  };
  const request = (path, body) => new Request('https://example.test/api/chunked-upload/' + path, {
    method: 'POST',
    headers: makeAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const initRes = await initChunks({ request: request('init', {
    fileName: 'nested.bin', fileSize, fileType: 'application/octet-stream', totalChunks: 2,
    chunkSize: partSize, storageMode: 'r2', folderPath, uploadProtocol: 2, fileId: 'fp-kv-folder',
  }), env });
  assert.equal(initRes.status, 200);
  const { uploadId } = await initRes.json();
  assert.match(uploadId, /^52[a-f0-9]{32}$/);
  const parts = [];
  for (let i = 0; i < 2; i++) {
    const res = await uploadChunk({ request: makeChunkRequest(uploadId, i, i ? 17 : partSize), env });
    assert.equal(res.status, 200);
    const part = await res.json();
    parts.push({ partNumber: part.partNumber, etag: part.etag });
  }
  const result = await completeChunks({ request: request('complete', { uploadId, parts }), env });
  assert.equal(result.status, 200);
  const { src } = await result.json();
  const { value, metadata } = await kv.getWithMetadata(src.slice('/file/'.length));
  assert.equal(JSON.parse(value).folderPath, folderPath);
  assert.equal(metadata.folderPath, folderPath);
});

test('a completion journal read failure preserves the multipart session and its task', async () => {
  const kv = makeKv();
  const id = hexId(781);
  const env = { BASIC_USER: 'admin', BASIC_PASS: 'secret', img_url: kv,
    R2_BUCKET: { async get() { throw new Error('journal unavailable'); },
      resumeMultipartUpload() { throw new Error('unexpected provider mutation'); } } };
  const task = { uploadId: id, ownerId: 'admin', uploadProtocol: 2, storageMode: 'r2',
    r2Multipart: { key: 'fixture', uploadId: 'mp' }, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  await kv.put('upload:' + id, JSON.stringify(task));
  const response = await completeChunks({ env, request: new Request('https://example.test/api/chunked-upload/complete', {
    method: 'POST', headers: makeAuthHeaders(), body: JSON.stringify({ uploadId: id }),
  }) });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'R2_COMPLETE_RETRY');
  assert.deepEqual(await kv.get('upload:' + id, { type: 'json' }), task);
});

test('a live staged task replays its completed result before accessing its provider', async () => {
  const kv = makeKv();
  const id = hexId(782);
  const task = { uploadId: id, ownerId: 'admin', uploadProtocol: 2, storageMode: 'discord',
    expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const body = { src: '/file/discord:fixture' };
  await kv.put('upload:' + id, JSON.stringify(task));
  await kv.put('upload-done:' + id, JSON.stringify({ ownerId: 'admin', body, expiresAt: Date.now() + 600000 }));
  const response = await completeChunks({ env: { BASIC_USER: 'admin', BASIC_PASS: 'secret', img_url: kv },
    request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST', headers: makeAuthHeaders(), body: JSON.stringify({ uploadId: id }),
    }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), body);
});

test('a source-bound R2 task rejects local bytes before accessing the bucket', async () => {
  const kv = makeKv();
  const id = hexId(783);
  await kv.put('upload:' + id, JSON.stringify({ uploadId: id, ownerId: 'admin', storageMode: 'r2', uploadProtocol: 2,
    fileSize: 2, chunkSize: 2, totalChunks: 1, remoteSourceId: 'fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600 }));
  const response = await uploadChunk({ env: { BASIC_USER: 'admin', BASIC_PASS: 'secret', img_url: kv },
    request: makeChunkRequest(id, 0, 2) });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'URL_CHUNK_REQUIRED');
});

function finalizationPost(endpoint, env, body) {
  const route = { complete: completeChunks, abort: abortChunks }[endpoint];
  return route({ env, request: new Request('https://example.test/api/chunked-upload/' + endpoint, {
    method: 'POST', headers: makeAuthHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
  }) });
}

async function putR2Task(env, uploadId, patch = {}) {
  const task = {
    uploadId, ownerId: 'admin', fileName: 'original.bin', fileSize: 7, totalChunks: 1, chunkSize: 7,
    storageMode: 'r2', chunkBackend: 'r2', uploadProtocol: 2, createdAt: Date.now(),
    expiresAt: Math.floor(Date.now() / 1000) + 3600, r2Multipart: { key: 'fixture.bin', uploadId: 'mp-fixture' },
    ...patch,
  };
  await env.img_url.put('upload:' + uploadId, JSON.stringify(task));
  return task;
}

// The final object exists even though complete() lost its acknowledgement.
// Use one short tail so a second read cannot accidentally hash the first range.
for (const mode of ['match', 'fallback', 'wrong', 'short', 'changed-etag', 'source-error', 'sink-error', 'ack']) {
  test('R2 sampled multipart recovery: ' + mode, async t => {
    const kv = makeKv(), uploadId = hexId(9010), key = 'fixture.bin', etag = 'object-etag';
    const parts = [Buffer.from('abcd'), Buffer.from('efg')];
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const partChecksums = parts.map(hash), ranges = [], object = { key, size: 7, etag };
    let completes = 0, heads = 0, aborts = 0, cancels = 0, sinkAborts = 0;
    let receipt = null, directPipes = 0, bufferReads = 0;
    const original = Object.getOwnPropertyDescriptor(crypto, 'DigestStream');
    class TestDigest extends WritableStream {
      constructor(algorithm) {
        assert.equal(algorithm, 'SHA-256');
        const h = createHash('sha256');
        let finish, fail;
        const digest = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
        super({
          write(bytes) {
            if (mode === 'sink-error') {
              const error = new Error('fixture: digest sink unavailable');
              fail(error);
              throw error;
            }
            h.update(bytes);
          },
          close() { finish(Uint8Array.from(h.digest()).buffer); },
          abort(error) { sinkAborts++; fail(error); },
        });
        this.digest = digest;
      }
    }
    Object.defineProperty(crypto, 'DigestStream', { value: mode === 'fallback' ? undefined : TestDigest, configurable: true });
    t.after(() => { if (original) Object.defineProperty(crypto, 'DigestStream', original); else delete crypto.DigestStream; });
    const env = { img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret', R2_BUCKET: {
      resumeMultipartUpload(k, id) {
        assert.equal(k, key); assert.equal(id, 'mp-fixture');
        return { async complete(list) {
          completes++;
          assert.deepEqual(list, parts.map((_, i) => ({ partNumber: i + 1, etag: 'p' + i })));
          if (mode === 'ack') return object;
          throw new Error('fixture: persisted but reply lost');
        }, async abort() { aborts++; } };
      },
      async head(k) { assert.equal(k, key); heads++; return object; },
      async get(k, options) {
        if (k !== key) return receipt && { json: async () => receipt };
        const i = ranges.length;
        ranges.push(options);
        if (i === 1 && mode === 'changed-etag') return { key, size: 7, etag: 'new-etag' }; // failed precondition: no body
        let bytes = parts[i];
        if (i === 1 && mode === 'wrong') bytes = Buffer.from('Efg');
        if (i === 1 && mode === 'short') bytes = bytes.subarray(0, 2);
        let n = 0;
        const body = new ReadableStream({
          pull(c) {
            if (mode === 'source-error' && n === 1) { c.error(new Error('fixture: range lost')); return; }
            if (n === bytes.length) c.close(); else c.enqueue(bytes.subarray(n, ++n));
          },
          cancel() { cancels++; },
        }, { highWaterMark: 0 });
        const pipeTo = body.pipeTo.bind(body);
        body.pipeTo = (sink, options) => { if (sink instanceof TestDigest) directPipes++; return pipeTo(sink, options); };
        return { body, async arrayBuffer() { bufferReads++; return new Response(body).arrayBuffer(); } };
      },
      async put(_k, raw) { receipt = JSON.parse(raw); return { etag: 'receipt-etag' }; },
    } };
    const task = await putR2Task(env, uploadId, { totalChunks: 2, chunkSize: 4, fileId: 'sha256-sample-v1-' + 'f'.repeat(64) });
    for (const i of [1, 0]) {
      await recordUploadedPart(env, uploadId, i, { partNumber: i + 1, etag: 'p' + i, size: parts[i].length, sha256: partChecksums[i] }, task);
    }
    const complete = () => finalizationPost('complete', env, { uploadId, partChecksums });
    const response = await complete(), reply = await response.json();
    const ok = ['match', 'ack', 'fallback'].includes(mode), failedStream = mode.endsWith('-error');
    assert.equal(response.status, ok ? 200 : failedStream ? 503 : 409);
    if (ok) {
      assert.equal(reply.src, '/file/r2:' + key);
      assert.deepEqual(receipt.body, reply); assert.equal(receipt.completionSha256, hash(partChecksums.join('')));
      assert.deepEqual(await (await complete()).json(), reply);
    } else {
      assert.equal(reply.code, failedStream ? 'R2_COMPLETE_RETRY' : 'UPLOAD_CONTENT_CHANGED');
      assert.equal(receipt, null);
      assert.deepEqual(await kv.get('upload:' + uploadId, { type: 'json' }), task);
    }
    assert.equal(kv.stats.putKeys.filter(k => k === 'r2:' + key).length, ok ? 1 : 0);
    assert.equal(completes, 1); assert.equal(aborts, 0); assert.equal(heads, mode === 'ack' ? 0 : 1);
    const count = mode === 'ack' ? 0 : failedStream ? 1 : 2;
    assert.deepEqual(ranges, parts.slice(0, count).map((p, i) => ({
      range: { offset: 4 * i, length: p.length }, onlyIf: { etagMatches: etag },
    })));
    assert.equal(bufferReads, mode === 'fallback' ? 2 : 0);
    assert.equal(cancels, mode === 'sink-error' ? 1 : 0);
    assert.equal(sinkAborts, mode === 'source-error' ? 1 : 0);
    if (mode === 'match') assert.equal(directPipes, 2, 'hash the original ranges without relaying the bytes through JS');
  });
}

for (const useD1 of [false, true]) test('R2 completion receipt retry preserves edits and never republishes (' + (useD1 ? 'D1' : 'KV') + ')', async t => {
  const migrated = useD1 ? makeMigratedEnv() : {};
  if (useD1) t.after(() => migrated._db.close());
  const kv = makeKv();
  let stored = null, receipt = null, completes = 0, aborts = 0, putReceipts = 0;
  const env = { ...migrated, BASIC_USER: 'admin', BASIC_PASS: 'secret', img_url: kv, R2_BUCKET: {
    async get() { return receipt && { json: async () => receipt }; },
    async put(_key, text) {
      if (++putReceipts === 1) throw new Error('fixture: receipt unavailable');
      receipt = JSON.parse(text);
    },
    resumeMultipartUpload(key) { return {
      async complete() { completes++; return stored = { key, size: 7, etag: 'fixture-etag' }; },
      async abort() { aborts++; }, }; },
    async head() { return stored; },
  } };
  const uploadId = hexId(9001), key = 'r2:fixture.bin';
  await putR2Task(env, uploadId);
  const complete = () => finalizationPost('complete', env, { uploadId, parts: [{ partNumber: 1, etag: 'p1' }] });
  assert.equal((await complete()).status, 503);
  const edited = { fileName: 'renamed.bin', liked: true, sharePasswordHash: 'hash-fixture', sharePasswordSalt: 'salt-fixture' };
  if (useD1) {
    const { getRecordWithKey, registerFileRecord } = await import('../functions/utils/file-record.js');
    const old = (await getRecordWithKey(env, key, { fresh: true })).record.metadata;
    assert.ok((await registerFileRecord(env, key, { ...old, ...edited })).ok);
  } else {
    const meta = { ...(await kv.get(key, { type: 'json' })), ...edited };
    await kv.put(key, JSON.stringify(meta), { metadata: { ...meta } });
  }
  const before = kv.stats.putKeys.filter(k => k === key).length;
  assert.equal((await (await finalizationPost('abort', env, { uploadId })).json()).alreadyCompleted, true);
  const retry = await complete();
  assert.equal(retry.status, 200);
  const body = await retry.json();
  assert.equal(body.fileName, edited.fileName);
  assert.equal(body.sharePasswordProtected, true);
  const { getRecordWithKey } = await import('../functions/utils/file-record.js');
  const saved = (await getRecordWithKey(env, key, { fresh: true })).record.metadata;
  for (const [field, value] of Object.entries(edited)) assert.equal(saved[field], value, field);
  assert.equal(kv.stats.putKeys.filter(k => k === key).length, before);
  assert.equal(completes, 1); assert.equal(aborts, 0);
  assert.equal((await (await finalizationPost('abort', env, { uploadId })).json()).alreadyCompleted, true);
});

test('R2 abort keeps pending state on unknown abort, on ambiguous HEAD, or when object is already ready', async () => {
  const kv = makeKv(), uploadId = hexId(9002);
  let headMode = 'absent', abortMode = 'reject', aborts = 0;
  const env = { img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret', R2_BUCKET: {
    async head() {
      if (headMode === 'error') throw new Error('injected HEAD failure');
      return headMode === 'merged' ? { key: 'fixture.bin', size: 7 } : null;
    },
    resumeMultipartUpload() { return { async abort() {
      aborts++;
      if (abortMode === 'reject') throw new Error('injected unknown abort');
      headMode = 'merged'; // another isolate completed before the abort response
    } }; },
  } };
  const task = await putR2Task(env, uploadId);
  await kv.put('user-multiparts:admin', JSON.stringify([{ key: task.r2Multipart.key, r2UploadId: task.r2Multipart.uploadId, uploadId }]));
  const cancel = () => finalizationPost('abort', env, { uploadId });
  assert.equal((await cancel()).status, 503);
  headMode = 'error';
  assert.equal((await cancel()).status, 503);
  headMode = 'absent'; abortMode = 'race';
  const raced = await cancel();
  assert.equal(raced.status, 409);
  assert.equal((await raced.json()).code, 'R2_FINALIZATION_PENDING');
  await putR2Task(env, uploadId, { completionPhase: 'object_ready' });
  headMode = 'absent';
  assert.equal((await cancel()).status, 409);
  assert.equal(aborts, 2);
  assert.ok(await kv.get('upload:' + uploadId));
  assert.ok((await kv.get('user-multiparts:admin', { type: 'json' })).length);
});

test('D1 task guard: overlapping R2 complete and abort cannot destroy a finalizing task', async t => {
  const migrated = makeMigratedEnv(); t.after(() => migrated._db.close());
  const kv = makeKv(), uploadId = hexId(9003);
  let entered, finish; const started = new Promise(r => entered = r), gate = new Promise(r => finish = r);
  const env = { ...migrated, img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret', R2_BUCKET: {
    resumeMultipartUpload(key) { return { async complete() { entered(); await gate; return { key, size: 7, etag: 'e' }; },
      async abort() { assert.fail('must not abort'); } }; }, async put() {}, async head() { return null; },
  } };
  await putR2Task(env, uploadId);
  const pending = finalizationPost('complete', env, { uploadId, parts: [{ partNumber: 1, etag: 'e' }] });
  await started;
  try {
    assert.equal((await finalizationPost('abort', env, { uploadId })).status, 503);
    assert.ok(await kv.get('upload:' + uploadId));
  } finally { finish(); }
  assert.equal((await pending).status, 200);
});

for (const mode of ['confirmed', 'foreign', 'unavailable']) test('R2 URL lost Complete reply: ' + mode, async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(9 * MB), { headers: { 'Content-Length': String(9 * MB) } }));
  const kv = makeKv();
  let stored, completes = 0, aborts = 0;
  const bucket = {
    async createMultipartUpload(key, opts) { return {
      async uploadPart(partNumber) { return { partNumber, etag: 'fixture-' + partNumber }; },
      async complete() {
        completes++; stored = { key, size: 9 * MB, customMetadata: opts.customMetadata };
        throw new Error('fixture: completed, reply lost');
      }, async abort() { aborts++; },
    }; },
    async head() {
      if (mode === 'unavailable') throw new Error('fixture: temporarily unavailable');
      return mode === 'foreign' ? { ...stored, customMetadata: { transferId: 'another-attempt' } } : stored;
    },
  };
  const env = { img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret', R2_BUCKET: bucket };
  const res = await mirrorUpload({ env, request: new Request('https://example.test/api/upload-from-url', {
    method: 'POST', headers: makeAuthHeaders({ Accept: 'application/json' }),
    body: JSON.stringify({ url: 'https://origin.example/fixture.bin', storageMode: 'r2' }),
  }) });
  const data = await res.json();
  if (mode === 'confirmed') {
    assert.equal(res.status, 200);
    assert.equal(data[0].size, 9 * MB);
    assert.equal(kv.stats.putKeys.filter(k => k.startsWith('r2:')).length, 1);
  } else {
    assert.equal(res.status, 409);
    assert.equal(data.code, 'UPLOAD_RESULT_UNKNOWN');
    assert.equal(data.retryable, false);
    assert.equal(kv.stats.putKeys.filter(k => k.startsWith('r2:')).length, 0);
  }
  assert.equal(completes, 1); assert.equal(aborts, 0);
});

for (const mode of ['same', 'digest', 'replaced', 'wrong-session', 'trashed']) {
  test('R2 sampled object_ready replay with expired part receipts: ' + mode, async () => {
    const { chunkSha256 } = await import('../functions/utils/upload-integrity.js');
    const kv = makeKv(), uploadId = hexId(9004), fileId = 'sha256-sample-v1-' + 'b'.repeat(64);
    const partHash = 'a'.repeat(64), digest = await chunkSha256(new TextEncoder().encode(partHash));
    let receipt, providerCalls = 0;
    const env = { img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'secret', R2_BUCKET: {
      async head(key) { return { key, size: 7, etag: mode === 'replaced' ? 'other-etag' : 'saved-etag',
        customMetadata: { uploadId: mode === 'wrong-session' ? 'foreign' : uploadId } }; },
      async get() { return receipt && { json: async () => receipt }; },
      async put(key, body) { receipt = JSON.parse(body); },
      async delete() { providerCalls++; },
      resumeMultipartUpload() { providerCalls++; throw new Error('must not reopen upload'); },
    } };
    await putR2Task(env, uploadId, { fileId, completionPhase: 'object_ready', completionSha256: digest, r2ObjectEtag: 'saved-etag' });
    const meta = { fileName: 'edited.bin', fileSize: 7, storageType: 'r2', r2Key: 'fixture.bin',
      completionSha256: mode === 'digest' ? '0'.repeat(64) : digest, ...(mode === 'trashed' ? { trashedAt: 123 } : {}) };
    await kv.put('r2:fixture.bin', '', { metadata: meta });
    const res = await finalizationPost('complete', env, { uploadId, partChecksums: [partHash] });
    const data = await res.json();
    if (mode === 'same') {
      assert.equal(res.status, 200);
      assert.equal(data.fileName, 'edited.bin');
      assert.equal(receipt.requestedFileName, 'original.bin');
      assert.equal(receipt.completionSha256, digest);
    } else {
      assert.equal(res.status, 409); assert.equal(data.code, 'UPLOAD_RESULT_UNKNOWN'); assert.equal(data.retryable, false);
      assert.ok(await kv.get('upload:' + uploadId)); assert.equal(receipt, undefined);
    }
    assert.equal(kv.stats.putKeys.filter(k => k === 'r2:fixture.bin').length, 1);
    assert.equal(providerCalls, 0);
  });
}

test('init expiry sweep retains merged/unknown/renewed state and rechecks physical writes after abort', async () => {
  const kv = makeKv(), wu = makeWaitUntil(), now = Math.floor(Date.now() / 1000);
  const modes = ['merged', 'unavailable', 'raced', 'renewed'];
  const entries = modes.map((mode, i) => ({ key: mode, uploadId: hexId(9100 + i), r2UploadId: 'mp-' + mode, expiresAt: now - 60 }));
  let raceHeads = 0;
  const aborted = [];
  let env = { BASIC_USER: 'admin', BASIC_PASS: 'secret', img_url: kv, R2_BUCKET: {
    async head(key) {
      if (key === 'unavailable') throw new Error('HEAD deliberately unavailable');
      if (key === 'merged' || (key === 'raced' && ++raceHeads > 1)) return { key, size: 7 };
      return null;
    },
    async list() { return { objects: [], truncated: false }; },
    async createMultipartUpload() { return { uploadId: 'new-mp' }; },
    resumeMultipartUpload(key) { return { async abort() { aborted.push(key); } }; },
  } };
  for (const e of entries) await putR2Task(env, e.uploadId, { r2Multipart: { key: e.key, uploadId: e.r2UploadId },
    expiresAt: e.expiresAt + (e.key === 'renewed' ? 3600 : 0) });
  await kv.put('user-multiparts:admin', JSON.stringify(entries));
  const res = await initChunks({ env, waitUntil: wu.waitUntil, request: new Request('https://example.test/api/chunked-upload/init', {
    method: 'POST', headers: makeAuthHeaders({ 'Content-Type':'application/json' }),
    body: JSON.stringify({ fileName:'new.bin', fileSize:16*MB, chunkSize:8*MB, totalChunks:2, storageMode:'r2', uploadProtocol:2 }),
  }) });
  assert.equal(res.status, 200);
  await wu.flush();
  for (const e of entries) assert.ok(await kv.get('upload:' + e.uploadId), e.key);
  assert.deepEqual(aborted, ['raced']);
});

for (const mode of ['put-reply-lost', 'index-reply-lost', 'index-unavailable', 'index-written-stale-negative']) {
  test('R2 single-PUT URL transfer reconciles writes: ' + mode, async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(7)));
    const kv = makeKv(), origPut = kv.put.bind(kv);
    kv.put = async (key, value, options) => {
      if (mode === 'index-unavailable' && key.startsWith('r2:')) throw new Error('index unavailable');
      await origPut(key, value, options);
      if (['index-reply-lost', 'index-written-stale-negative'].includes(mode) && key.startsWith('r2:')) throw new Error('index written, response lost');
    };
    const get = kv.getWithMetadata.bind(kv);
    kv.getWithMetadata = async (key) => mode === 'index-written-stale-negative' && key.startsWith('r2:')
      ? { value: null, metadata: null } : get(key);
    let object, puts = 0, deletes = 0;
    const env = { BASIC_USER:'admin', BASIC_PASS:'secret', img_url:kv, R2_BUCKET: {
      async put(key, content, options) {
        puts++; object = { key, size: content.byteLength, customMetadata: options.customMetadata };
        if (mode === 'put-reply-lost') throw new Error('R2 written, response lost');
      },
      async head() { return object; },
      async delete() { deletes++; throw new Error('delete response lost'); },
    } };
    const res = await mirrorUpload({ env, request:new Request('https://example.test/api/upload-from-url', {
      method:'POST', headers:makeAuthHeaders({ Accept:'application/json' }),
      body:JSON.stringify({ url:'https://origin.example/note.txt', storageMode:'r2' }),
    }) });
    const data = await res.json();
    assert.equal(puts, 1);
    if (['index-unavailable', 'index-written-stale-negative'].includes(mode)) {
      assert.equal(res.status, 409); assert.equal(data.code, 'UPLOAD_RESULT_UNKNOWN'); assert.equal(data.retryable, false);
      assert.equal(data.reference, object.customMetadata.transferId);
      assert.ok(!JSON.stringify(data).includes(object.key)); assert.equal(deletes, 0);
      if (mode === 'index-written-stale-negative') assert.ok(kv.entries.has('r2:' + object.key));
    } else {
      assert.equal(res.status, 200); assert.equal(deletes, 0); assert.equal(data[0].size, 7);
      assert.equal(kv.stats.putKeys.filter(k => k.startsWith('r2:')).length, 1);
    }
  });
}

for (const mode of ['normal', 'claim-not-written', 'claim-ack-lost', 'index-ack-lost', 'index-not-visible', 'done-not-written']) {
  test('KV-only R2 publication fence: ' + mode, async () => {
    const uploadId = '52' + hexId(9019), kv = makeKv(), dataKey = 'r2:fixture.bin';
    const bucketRecords = new Map(); let object, merges = 0, claimed = 0, attempts = 0, indexWrites = 0, doneWrites = 0;
    let missRecord = false;
    const origPut = kv.put.bind(kv), origGet = kv.getWithMetadata.bind(kv);
    kv.put = async (key, text, opts) => {
      await origPut(key, text, opts);
      if (key === dataKey && ++indexWrites === 1 && ['index-ack-lost', 'index-not-visible'].includes(mode)) {
        missRecord = mode === 'index-not-visible';
        throw new Error('KV acknowledged write lost');
      }
    };
    kv.getWithMetadata = (key) => key === dataKey && missRecord
      ? { value:null, metadata:null } : origGet(key);
    const env = { BASIC_USER:'admin', BASIC_PASS:'secret', img_url:kv, R2_BUCKET:{
      async get(key) { const saved = bucketRecords.get(key); return saved && { json:async () => saved }; },
      async put(key, text, opts) {
        const item = JSON.parse(text);
        if (opts?.onlyIf?.etagDoesNotMatch === '*') {
          attempts++;
          if (attempts === 1 && mode === 'claim-not-written') throw new Error('unavailable before write');
          if (bucketRecords.has(key)) return null;
          assert.equal(item.phase, 'kv_publishing_v1');
          assert.equal(item.ownerId, 'admin'); assert.ok(!text.includes('private-password'));
          bucketRecords.set(key, item); claimed++;
          if (attempts === 1 && mode === 'claim-ack-lost') throw new Error('R2 claimed; acknowledgement lost');
        } else {
          if (++doneWrites === 1 && mode === 'done-not-written') throw new Error('receipt unavailable');
          assert.equal(item.phase, 'done');
          bucketRecords.set(key, item);
        }
        return { key, etag:'stored' };
      },
      resumeMultipartUpload(key) { return { async complete() { merges++; return object = { key, etag:'fixed-etag', size:7 }; } }; },
      async head() { return object; },
    } };
    await putR2Task(env, uploadId, { fileId:'legacy-fingerprint', shareOptions:{ password:'private-password' } });
    const complete = () => finalizationPost('complete', env, { uploadId, parts:[{ partNumber:1, etag:'e' }] });
    let res = await complete();
    if (mode === 'claim-not-written') {
      assert.equal(res.status, 503); assert.equal(indexWrites, 0); assert.equal(claimed, 0);
      res = await complete();
    } else if (['index-ack-lost', 'index-not-visible', 'done-not-written'].includes(mode)) {
      assert.equal(res.status, mode === 'done-not-written' ? 503 : 409);
      const old = (await origGet(dataKey)).metadata;
      const edited = { ...old, fileName:'edited.bin', liked:true, sharePasswordHash:'updated-hash' };
      await origPut(dataKey, '', { metadata:edited });
      await kv.delete('upload:' + uploadId); // simulate KV task expiry or negative edge cache
      missRecord = true;
      res = await complete();
      assert.equal(res.status, 409); assert.equal((await res.json()).code, 'UPLOAD_RESULT_UNKNOWN');
      const cancel = await finalizationPost('abort', env, { uploadId });
      assert.equal(cancel.status, 409);
      const status = await getChunkStatus({ env, request:new Request('https://example.test/api/chunked-upload/init?uploadId=' + uploadId,
        { headers:makeAuthHeaders() }) });
      assert.equal(status.status, 409);
      const reinit = await initChunks({ env, request:new Request('https://example.test/api/chunked-upload/init', {
        method:'POST', headers:makeAuthHeaders({ 'Content-Type':'application/json' }), body:JSON.stringify({
          uploadProtocol:2, uploadId, resume:false, fileId:'legacy-fingerprint', fileName:'original.bin', storageMode:'r2',
          fileSize:7, totalChunks:1, chunkSize:5*MB,
        }),
      }) });
      assert.equal(reinit.status, 409);
      assert.equal((await reinit.json()).code, 'UPLOAD_RESULT_UNKNOWN');
      assert.equal(indexWrites, 1);
      missRecord = false;
      res = await complete();
      const now = (await origGet(dataKey)).metadata;
      assert.deepEqual(now, edited);
    }
    assert.equal(res.status, 200); assert.equal((await res.json()).sharePasswordProtected, true);
    assert.equal(merges, 1); assert.equal(claimed, 1); assert.equal(indexWrites, 1);
    assert.equal([...bucketRecords.values()][0].phase, 'done');
  });
}
