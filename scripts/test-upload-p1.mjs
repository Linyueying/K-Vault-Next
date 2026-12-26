import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { onRequestPost as directUpload } from '../functions/upload.js';
import { onRequestPost as upload } from '../functions/api/v1/upload.js';
import { onRequest as uploadSiteMiddleware } from '../functions/_middleware.js';
import { onRequest as uploadV1Middleware } from '../functions/api/v1/_middleware.js';
import { createApiToken as createUploadReceiptToken } from '../functions/utils/api-token.js';
import { parseSignedTelegramFileId } from '../functions/utils/telegram.js';
import { onRequestPost as mirror } from '../functions/api/upload-from-url.js';
import { onRequestPost as initChunks } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as uploadChunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as completeChunks } from '../functions/api/chunked-upload/complete.js';
import { writeBufferedObject } from '../functions/utils/buffered-upload.js';
import { checkUploadPolicy } from '../functions/utils/policy-enforce.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { seedExplicitDedupAuthority } from './fixtures/explicit-dedup-authority.mjs';
import { getRecordWithKey } from '../functions/utils/file-record.js';
import { findDuplicate } from '../functions/utils/dedup-index.js';

const MB = 1024 * 1024;

function makeKv() {
  const entries = new Map();
  return {
    entries,
    async get(key, options) {
      const value = entries.get(key)?.value ?? null;
      return (options === 'json' || options?.type === 'json') && value ? JSON.parse(value) : value;
    },
    async getWithMetadata(key) {
      return entries.get(key) ?? { value: null, metadata: null };
    },
    async put(key, value, options) {
      entries.set(key, { value, metadata: options?.metadata, expiration: options?.expiration, expirationTtl: options?.expirationTtl });
    },
    async delete(key) { entries.delete(key); },
    async list({ prefix }) {
      return { keys: [...entries.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })) };
    },
  };
}

function uploadRequest(fields, query = '') {
  const body = new FormData();
  body.set('file', new File(['test data'], 'file.txt', { type: 'text/plain' }));
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return new Request(`https://example.test/api/v1/upload${query}`, { method: 'POST', body });
}

function mirrorRequest(storageMode, accept = 'application/json') {
  return new Request('https://example.test/api/upload-from-url', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('test:test'), Accept: accept },
    body: JSON.stringify({ url: 'https://origin.example/file.bin', storageMode }),
  });
}

test('folder aliases persist the same canonical directory used by the policy', async () => {
  const env = { img_url: makeKv(), R2_BUCKET: { async put() {} } };
  const apiToken = { id: 'folder', policies: { folderPrefix: 'docs' } };

  assert.equal(checkUploadPolicy(apiToken, { folderPath: 'other' }).ok, false);
  for (const [fields, query, expected] of [
    [{ folder: ' /docs//reports/ ' }, '', 'docs/reports'],
    [{}, '?folder=docs%2Fnotes', 'docs/notes'],
  ]) {
    const request = uploadRequest({ storage: 'r2', ...fields }, query);
    const response = await upload({ request, env, data: { apiToken } });
    assert.equal(response.status, 200);
    const { file } = await response.json();
    assert.equal((await env.img_url.getWithMetadata(file.id)).metadata.folderPath, expected);
  }
});

test('protected uploads get a new record with all requested settings in D1', async (t) => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const env = { ...migrated, img_url: makeKv(), KV_LEGACY_WRITE: 'false', R2_BUCKET: { async put() {} } };
  const data = { apiToken: { id: 'share' } };
  const original = await upload({ request: uploadRequest({ storage: 'r2' }), env, data });
  assert.equal(original.status, 200);
  const originalId = (await original.json()).file.id;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('test data'));
  const sha = Buffer.from(digest).toString('hex');
  const result = migrated._db.prepare('UPDATE files SET content_sha = ? WHERE kv_key = ?').run(sha, originalId);
  assert.equal(result.changes, 1);
  const response = await upload({
    request: uploadRequest({
      storage: 'r2', deduplicate: 'true', password: 'test-pass',
      expires_in: '120', max_downloads: '2', slug: 'protected-upload',
    }),
    env, data,
  });

  assert.equal(response.status, 200);
  const { file, links } = await response.json();
  assert.notEqual(file.id, originalId);
  assert.match(links.share, /\/s\/protected-upload$/);
  const stored = migrated._db.prepare('SELECT * FROM files WHERE kv_key = ?').get(file.id);
  assert.equal(stored.share_slug, 'protected-upload');
  assert.equal(stored.share_max_downloads, 0);
  assert.ok(stored.share_password_hash);
  assert.ok(stored.share_expires_at > Date.now());
});

test('protected Telegram uploads report unavailable metadata before uploading', async () => {
  const response = await upload({
    request: uploadRequest({ storage: 'telegram', password: 'test-pass' }),
    env: { img_url: makeKv(), TELEGRAM_METADATA_MODE: 'off' },
    data: { apiToken: { id: 'share' } },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'SHARE_METADATA_UNAVAILABLE');
});

// Independent body hash at the S3 boundary; count only digest calls over these
// exact bytes, not the SigV4 canonical request, token or idempotency hashes.
function observeS3Upload(t, bytes, { rejectFirstHash = false } = {}) {
  const counters = { fileHashes: 0, puts: 0 };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'digest', (alg, input) => {
    if (alg === 'SHA-256' && input.byteLength === bytes.length && Buffer.from(input).equals(bytes)) {
      counters.fileHashes++;
      if (rejectFirstHash && counters.fileHashes === 1) return Promise.reject(new Error('fixture digest unavailable'));
    }
    return digest(alg, input);
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'PUT');
    assert.ok(init.body instanceof ArrayBuffer);
    assert.deepEqual(Buffer.from(init.body), bytes);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-amz-content-sha256'), sha256);
    assert.equal(headers.get('content-length'), String(bytes.length));
    assert.equal(init.redirect, undefined);
    counters.puts++;
    return new Response(null, { headers: { 'x-amz-version-id': 'fixture-version' } });
  });
  const env = { S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'fixture', S3_REGION: 'us-east-1',
    S3_ACCESS_KEY_ID: 'fixture-id', S3_SECRET_ACCESS_KEY: 'fixture-secret', img_url: makeKv() };
  return { env, counters, sha256 };
}

test('v1 S3 signs the original bytes once and never uses a request-supplied fingerprint', async t => {
  const { env, counters, sha256 } = observeS3Upload(t, Buffer.from('test data'));
  const migrated=makeMigratedEnv();t.after(()=>migrated._db.close());Object.assign(env,migrated);
  await seedExplicitDedupAuthority(migrated._db,env.img_url);
  const data = { apiToken: { id: 'fixture' } };
  const wrong = '0'.repeat(64);
  const req = fields => {
    const request = uploadRequest({ storage: 's3', sha256: wrong, contentSha256: wrong, ...fields });
    request.headers.set('x-amz-content-sha256', wrong);
    return request;
  };
  const request = req({});
  request.headers.set('Idempotency-Key', 'once');
  const response = await upload({ request, env, data });
  assert.equal(response.status, 200);
  const { file } = await response.json();
  assert.deepEqual(counters, { fileHashes: 1, puts: 1 });
  const {record:{metadata}} = await getRecordWithKey(env,file.id,{fresh:true});
  assert.equal(migrated._db.prepare('SELECT content_sha FROM files WHERE kv_key=?').get(file.id).content_sha,sha256);
  assert.equal(metadata.s3VersionId, 'fixture-version');
  const replayRequest = req({});
  replayRequest.headers.set('Idempotency-Key', 'once');
  const replay = await upload({ request: replayRequest, env, data });
  assert.equal(replay.headers.get('Idempotency-Replayed'), 'true');
  assert.deepEqual((await replay.json()).file, file);
  assert.deepEqual(counters, { fileHashes: 2, puts: 1 });
  const dedup = await upload({ request: req({ deduplicate: 'true' }), env, data });
  assert.equal(dedup.status, 200);
  assert.equal((await dedup.json()).deduplicated, true);
  assert.deepEqual(counters, { fileHashes: 3, puts: 1 });
  for (const [target, fields] of [[env, { expires_in: '60' }], [{ ...env, img_url: undefined }, {}]]) {
    // Both bypass the v1 fingerprint; S3 must still compute its own body hash.
    const before = { ...counters };
    assert.equal((await upload({ request: req(fields), env: target, data })).status, 200);
    assert.deepEqual(counters, { fileHashes: before.fileHashes + 1, puts: before.puts + 1 });
  }
});

test('v1 S3 passes its original fingerprint buffer to the signed PUT body', async t => {
  const bytes = Buffer.from('test data');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const env = { S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'fixture', S3_REGION: 'us-east-1',
    S3_ACCESS_KEY_ID: 'fixture-id', S3_SECRET_ACCESS_KEY: 'fixture-secret', img_url: makeKv() };
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let fingerprintBuffer;
  let fileReads = 0;
  const read = File.prototype.arrayBuffer;
  t.mock.method(File.prototype, 'arrayBuffer', function () {
    fileReads++;
    return read.call(this);
  });
  t.mock.method(crypto.subtle, 'digest', (alg, input) => {
    if (alg === 'SHA-256' && input.byteLength === bytes.length && Buffer.from(input).equals(bytes)) {
      fingerprintBuffer = input;
    }
    return digest(alg, input);
  });
  const forwarded = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'PUT');
    assert.deepEqual(Buffer.from(init.body), bytes);
    assert.equal(new Headers(init.headers).get('x-amz-content-sha256'), sha256);
    forwarded.push(init.body);
    return new Response(null, { headers: { 'x-amz-version-id': 'fixture-version' } });
  });
  const response = await upload({ request: uploadRequest({ storage: 's3' }), env, data: { apiToken: { id: 'fixture' } } });
  assert.equal(response.status, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(fileReads, 1);
  assert.equal(forwarded[0], fingerprintBuffer);
});

test('failed v1 fingerprint falls back to hashing the S3 PUT body', async t => {
  const { env, counters } = observeS3Upload(t, Buffer.from('test data'), { rejectFirstHash: true });
  const response = await upload({ request: uploadRequest({ storage: 's3' }), env, data: { apiToken: { id: 'fixture' } } });
  assert.equal(response.status, 200);
  const { file } = await response.json();
  assert.equal((await env.img_url.getWithMetadata(file.id)).metadata.contentSha, undefined);
  assert.deepEqual(counters, { fileHashes: 2, puts: 1 });
});

test('direct S3 rehashes for a different File, mutable file-like or malformed internal fingerprint', async t => {
  const bytes = Buffer.from('new bytes');
  const { env, counters } = observeS3Upload(t, bytes);
  const file = new File([bytes], 'same.txt');
  const other = new File(['old bytes'], file.name);
  const mutable = { name: file.name, size: file.size, type: file.type, arrayBuffer: () => file.arrayBuffer() };
  const customFile = new File(['old bytes'], file.name);
  customFile.arrayBuffer = () => file.arrayBuffer();
  const wrong = createHash('sha256').update('old bytes').digest('hex');
  for (const [body, fingerprint] of [[file, { file: other, sha256: wrong }], [mutable, { file: mutable, sha256: wrong }],
    [customFile, { file: customFile, sha256: wrong }], [file, { file, sha256: 'invalid' }], [file, { file, sha256: [wrong] }]]) {
    const before = { ...counters };
    const request = new Request('https://example.test/upload', { method: 'POST' });
    const response = await directUpload({ request, env, data: { apiToken: { id: 'fixture' } } }, {
      parsedForm: new Map([['file', body], ['storageMode', 's3']]),
      s3Fingerprint: { ...fingerprint, body: new TextEncoder().encode('old bytes').buffer },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(counters, { fileHashes: before.fileHashes + 1, puts: before.puts + 1 });
  }
});

test('direct WebDAV upload reuses the native multipart File and commits its exact size and ETag', async t => {
  const env = { img_url: makeKv(), WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'fixture' };
  const data = new Uint8Array([0, 127, 255, 13, 10, 42]);
  const form = new FormData();
  form.set('file', new File([data], 'exact.bin', { type: 'application/x-test-bytes' }));
  form.set('storageMode', 'webdav');
  form.set('folderPath', 'docs');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(init.method);
    if (init.method === 'MKCOL') return new Response(null, { status: 201 });
    assert.equal(init.method, 'PUT');
    assert.ok(init.body instanceof File, 'the already-parsed File must reach fetch without another arrayBuffer()');
    assert.equal(init.body.name, 'exact.bin');
    assert.equal(init.redirect, undefined, 'a replayable body keeps the usual redirect policy');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('content-type'), 'application/x-test-bytes');
    assert.equal(headers.get('content-length'), String(data.length));
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), data);
    return new Response(null, { status: 201, headers: { ETag: '"fixture-etag"' } });
  });
  const request = new Request('https://app.example/upload', { method: 'POST', body: form });
  const response = await directUpload({ request, env, data: { apiToken: { id: 'fixture' } } });
  assert.equal(response.status, 200);
  const [receipt] = await response.json();
  assert.match(receipt.src, /^\/file\/webdav:wd_/);
  const key = receipt.src.slice('/file/'.length);
  const { metadata } = await env.img_url.getWithMetadata(key);
  assert.equal(metadata.fileSize, data.byteLength);
  assert.equal(metadata.fileName, 'exact.bin');
  assert.equal(metadata.folderPath, 'docs');
  assert.equal(metadata.webdavPath, 'docs/' + key.slice('webdav:'.length));
  assert.equal(metadata.webdavEtag, '"fixture-etag"');
  assert.deepEqual(calls, ['MKCOL', 'PUT']);
});

test('the WebDAV native Blob fast path cannot override the actual size or the existing cap', async () => {
  const blob = new Blob([new Uint8Array(4)]);
  // A declared byteLength is for streams; it must not understate a fixed body.
  const limits = { fileName: 'file.bin', extension: 'bin', byteLength: 1, maxBytes: 2 };
  await assert.rejects(writeBufferedObject({}, 'webdav', blob, limits), RangeError);
  // Other buffered adapters still reject Blob, even when its size would fit.
  await assert.rejects(writeBufferedObject({}, 's3', blob, { ...limits, maxBytes: 4 }), RangeError);
});

test('direct WebDAV keeps the non-Blob fallback, default MIME and conditional rollback', async t => {
  const env = { img_url: makeKv(), WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'fixture', WEBDAV_PASSWORD: 'fixture' };
  const data = new Uint8Array([23, 4, 0]);
  let reads = 0;
  const parsedForm = new Map([['storageMode', 'webdav'], ['file', {
    name: 'compat.bin', size: data.byteLength, type: '', async arrayBuffer() { reads++; return data.buffer; },
  }]]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({ method: init.method, path: new URL(url).pathname, ifMatch: headers.get('if-match') });
    if (init.method === 'PUT') {
      assert.equal(init.body, data.buffer);
      assert.equal(headers.get('content-type'), 'application/octet-stream');
      assert.equal(headers.get('content-length'), String(data.byteLength));
      return new Response(null, { status: 201, headers: { ETag: '"specific"' } });
    }
    assert.equal(init.method, 'DELETE');
    return new Response(null, { status: 204 });
  });
  const request = new Request('https://app.example/upload', { method: 'POST' });
  const response = await directUpload({ request, env, data: { apiToken: { id: 'fixture' } } }, {
    parsedForm, writeMetadata: async () => { throw new Error('fixture metadata write failed'); },
  });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /fixture metadata write failed/);
  assert.equal(reads, 1);
  assert.deepEqual(calls.map(c => c.method), ['PUT', 'DELETE']);
  assert.equal(calls[0].path, calls[1].path);
  assert.equal(calls[1].ifMatch, '"specific"');
  assert.equal(env.img_url.entries.size, 0);
});

test('URL mirroring rejects a declared size before consuming the response', async (t) => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull() { reads += 1; },
  }, { highWaterMark: 0 }), { headers: { 'Content-Length': String(21 * MB) } }));
  const response = await mirror({
    request: mirrorRequest('telegram'),
    env: { BASIC_USER: 'test', BASIC_PASS: 'test' },
  });

  assert.equal(response.status, 413);
  assert.equal(reads, 0);
});

test('URL mirroring cancels a response that crosses the backend limit while reading', async (t) => {
  const chunk = new Uint8Array(MB);
  let reads = 0;
  let canceled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (++reads <= 25) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 })));
  const response = await mirror({
    request: mirrorRequest('telegram'),
    env: { BASIC_USER: 'test', BASIC_PASS: 'test', TG_BOT_TOKEN: 'fixture', TG_CHAT_ID: 'fixture' },
  });

  assert.equal(response.status, 413);
  assert.equal(reads, 21);
  assert.equal(canceled, true);
});

test('R2 URL mirroring uses bounded parts and commits after the final byte', async (t) => {
  const parts = [];
  let complete = false;
  let remaining = 9;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (remaining-- > 0) controller.enqueue(new Uint8Array(MB));
      else controller.close();
    },
  })));
  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    R2_BUCKET: {
      async createMultipartUpload() {
        return {
          async uploadPart(partNumber, bytes) {
            parts.push(bytes.byteLength);
            return { partNumber, etag: String(partNumber) };
          },
          async complete() { complete = true; },
          async abort() { assert.fail('successful upload aborted'); },
        };
      },
    },
  };
  const response = await mirror({ request: mirrorRequest('r2'), env });
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].size, 9 * MB);
  assert.deepEqual(parts, [8 * MB, MB]);
  assert.equal(complete, true);
});

test('URL mirroring streams real byte counts before confirming storage', { timeout: 3000 }, async (t) => {
  let upstream;
  let fetches = 0;
  const saved = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    fetches += 1;
    return new Response(new ReadableStream({ start(controller) { upstream = controller; } }), {
      headers: { 'Content-Length': '4' },
    });
  });
  const response = await mirror({
    request: mirrorRequest('auto', 'application/x-ndjson'),
    env: { BASIC_USER: 'test', BASIC_PASS: 'test', R2_BUCKET: { put: () => saved.promise } },
  });
  assert.match(response.headers.get('Content-Type'), /^application\/x-ndjson/);
  const reader = response.body.getReader();
  t.after(async () => {
    saved.resolve();
    await reader.cancel();
  });
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal((await next()).phase, 'connecting');
  const transfer = await next();
  assert.equal(transfer.storage, 'r2');
  assert.equal(transfer.totalBytes, 4);
  upstream.enqueue(new Uint8Array(2));
  const progress = await next();
  assert.equal(progress.type, 'progress');
  assert.equal(progress.receivedBytes, 2);
  upstream.enqueue(new Uint8Array(2));
  upstream.close();
  const saving = await next();
  assert.equal(saving.phase, 'saving');
  assert.equal(saving.receivedBytes, 4);
  saved.resolve();
  assert.equal((await next()).phase, 'finalizing');
  const result = await next();
  assert.equal(result.status, 200);
  assert.equal(result.data[0].size, 4);
  assert.equal(fetches, 1);
});

test('URL mirroring treats encoded lengths as unknown and reports truncated files as errors', async (t) => {
  let writes = 0;
  const env = { BASIC_USER: 'test', BASIC_PASS: 'test', R2_BUCKET: { async put() { writes += 1; } } };
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('hello', {
    headers: { 'Content-Length': '10', 'Content-Encoding': 'gzip' },
  }));
  const mirrorEvents = async () => {
    const response = await mirror({ request: mirrorRequest('r2', 'application/x-ndjson'), env });
    return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  };
  const compressed = await mirrorEvents();
  assert.equal(compressed.find(event => event.phase === 'transferring').totalBytes, null);
  assert.equal(compressed.at(-1).data[0].size, 5);

  upstream.mock.mockImplementation(async () => new Response('hello', { headers: { 'Content-Length': '10' } }));
  const truncated = await mirrorEvents();
  assert.equal(truncated.at(-1).status, 502);
  assert.equal(writes, 1);
});

test('R2 multipart preserves a common deadline across slow uploads and resume', async (t) => {
  const start = 1_800_000_000_000;
  const deadline = start / 1000 + 24 * 60 * 60;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const kv = makeKv();
  let aborts = 0;
  let created = 0;
  const merged = new Map();
  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    img_url: kv,
    R2_BUCKET: {
      async get() { return null; }, // no publication claim for an incomplete upload
      async createMultipartUpload() { return { uploadId: `multipart-${++created}` }; },
      resumeMultipartUpload(key) {
        return {
          async abort() { aborts++; },
          async uploadPart(partNumber, data) {
            assert.equal(data.byteLength, 1);
            return { partNumber, etag: 'part-etag' };
          },
          async complete(parts) {
            assert.deepEqual(parts, [{ partNumber: 1, etag: 'part-etag' }]);
            merged.set(key, { size: 1 });
          },
        };
      },
      // Uncompleted multipart uploads are invisible to HEAD. A visible object
      // is a different recovery case; it must not be aborted by the sweeper.
      async head(key) { return merged.get(key) || null; },
    },
  };
  const headers = { Authorization: 'Basic ' + btoa('test:test') };
  const background = [];
  const post = (path, body) => ({
    env,
    waitUntil(job) { background.push(job); },
    request: new Request(`https://example.test/api/chunked-upload/${path}`, {
      method: 'POST', headers,
      body: JSON.stringify(path === 'init' ? { uploadProtocol: 2, ...body } : body),
    }),
  });
  const file = {
    fileName: 'slow.bin', fileSize: 1, totalChunks: 1,
    chunkSize: 5 * MB, storageMode: 'r2', fileId: 'slow-file-id',
  };

  const initial = await initChunks(post('init', file));
  assert.equal(initial.status, 200);
  const { uploadId } = await initial.json();
  const taskKey = `upload:${uploadId}`;
  const mapKey = [...kv.entries.keys()].find(key => key.startsWith('resume-map:'));
  assert.equal(kv.entries.get(taskKey).expiration, deadline);
  assert.equal(kv.entries.get(mapKey).expiration, deadline);

  now = start + 91 * 60 * 1000;
  const second = await initChunks(post('init', { ...file, fileId: 'another-file-id' }));
  assert.equal(second.status, 200);
  assert.equal(aborts, 0);

  const chunkRequest = () => ({
    env,
    request: new Request(`https://example.test/api/chunked-upload/chunk?uploadId=${uploadId}&chunkIndex=0`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
      body: new Uint8Array([42]),
    }),
  });
  const part = await uploadChunk(chunkRequest());
  assert.equal(part.status, 200);
  assert.equal(kv.entries.get(`part-state:${uploadId}:0`).expiration, deadline);

  const resumed = await initChunks(post('init', file));
  assert.equal(resumed.status, 200);
  const state = await resumed.json();
  assert.equal(state.uploadId, uploadId);
  assert.deepEqual(state.uploadedChunks, [0]);
  assert.deepEqual(state.parts, [{ partNumber: 1, etag: 'part-etag', size: 1 }]);

  now = deadline * 1000;
  // Simulate a stale KV read after the deadline.
  assert.equal((await uploadChunk(chunkRequest())).status, 404);
  assert.equal((await completeChunks(post('complete', { uploadId }))).status, 404);

  const fresh = await initChunks(post('init', file));
  assert.equal(fresh.status, 200);
  assert.notEqual((await fresh.json()).uploadId, uploadId);
  await Promise.all(background);
  assert.equal(aborts, 1);
});

test('new non-R2 uploads stage chunks in expiring KV and sweep abandoned R2 staging objects', async () => {
  const kv = makeKv();
  const oldId = 'a'.repeat(32);
  const activeId = 'b'.repeat(32);
  const recentId = 'c'.repeat(32);
  const oldObject = (uploadId, uploaded = new Date(Date.now() - 25 * 60 * 60 * 1000)) => ({
    key: `chunk-upload/${uploadId}/0`,
    uploaded,
    customMetadata: { type: 'chunk', uploadId, chunkIndex: '0' },
  });
  kv.entries.set(`upload:${activeId}`, { value: JSON.stringify({
    uploadId: activeId, ownerId: 'test', uploadProtocol: 2, fileName: 'legacy.bin', fileSize: 1,
    totalChunks: 1, chunkSize: 50 * MB, storageMode: 's3', chunkBackend: 'r2',
    createdAt: Date.now(),
  }) });
  const deleted = [];
  const background = [];
  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    CHUNK_BACKEND: 'r2',
    S3_ENDPOINT: 'https://example.test',
    S3_ACCESS_KEY_ID: 'test',
    img_url: kv,
    R2_BUCKET: {
      async list(options) {
        if (options.prefix === `chunk-upload/${activeId}/`) return { objects: [oldObject(activeId)] };
        assert.equal(options.prefix, 'chunk-upload/');
        return { objects: [
          oldObject(oldId), oldObject(activeId), oldObject(recentId, new Date(Date.now())),
          { ...oldObject('d'.repeat(32)), key: 'chunk-upload/r2_permanent.bin' },
        ] };
      },
      async delete(keys) { deleted.push(...keys); },
      async put() { assert.fail('new staged chunks should not be written to R2'); },
    },
  };
  const headers = { Authorization: 'Basic ' + btoa('test:test') };
  const init = (body) => initChunks({
    env,
    waitUntil(job) { background.push(job); },
    request: new Request('https://example.test/api/chunked-upload/init', {
      method: 'POST', headers,
      body: JSON.stringify({ uploadProtocol: 2, ...body }),
    }),
  });
  const file = { fileName: 'new.bin', fileSize: 1, totalChunks: 1, chunkSize: 10 * MB, storageMode: 's3' };
  const initial = await init(file);
  assert.equal(initial.status, 200);
  const task = await initial.json();
  assert.equal(task.chunkBackend, 'kv');
  await Promise.all(background);
  assert.deepEqual(deleted, [`chunk-upload/${oldId}/0`]);

  const part = await uploadChunk({
    env,
    request: new Request(`https://example.test/api/chunked-upload/chunk?uploadId=${task.uploadId}&chunkIndex=0`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
      body: new Uint8Array([42]),
    }),
  });
  assert.equal(part.status, 200);
  assert.equal(kv.entries.get(`chunk:${task.uploadId}:0`).expirationTtl, 90 * 60);

  const resumed = await init({ ...file, uploadId: activeId, fileName: 'legacy.bin', chunkSize: 50 * MB });
  assert.equal(resumed.status, 200);
  const state = await resumed.json();
  assert.equal(state.uploadId, activeId);
  assert.equal(state.chunkBackend, 'r2');
  assert.deepEqual(state.uploadedChunks, [0]);
  await Promise.all(background);
});

test('URL mirroring completes cleanly via EOF grace when origin hangs after sending 100% Content-Length', { timeout: 5000 }, async (t) => {
  let savedBytes = 0;
  let canceled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(
    new ReadableStream({
      start(controller) {
        // Send exact Content-Length bytes and deliberately never call controller.close()
        // to simulate an origin holding an HTTP/1.1 keep-alive connection open at 100%.
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]));
      },
      cancel() {
        canceled = true;
      },
    }),
    { headers: { 'Content-Length': '6', 'Content-Type': 'application/octet-stream' } }
  ));

  const env = {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    R2_BUCKET: {
      async put(_key, body) {
        savedBytes = body.byteLength;
      },
    },
  };
  const startedAt = Date.now();
  const response = await mirror({ request: mirrorRequest('r2', 'application/x-ndjson'), env });
  const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  const elapsed = Date.now() - startedAt;

  const finalEvent = events.at(-1);
  assert.equal(finalEvent.type, 'result');
  assert.equal(finalEvent.status, 200);
  assert.equal(finalEvent.data[0].size, 6);
  assert.equal(savedBytes, 6);
  assert.equal(canceled, true);
  assert.ok(elapsed < 4000, `expected EOF grace completion well under 4s, got ${elapsed}ms`);
});

function telegramMirrorNoticeEnv() {
  return {
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    TG_BOT_TOKEN: '123456:test-token',
    TG_CHAT_ID: '-1001234567890',
    TG_UPLOAD_NOTICE: 'true',
    SIGNED_LINK_SECRET: 'test-signing-secret-for-unit-test',
  };
}

test('URL mirroring to Telegram does not retry an unconfirmed non-JSON 502', { timeout: 5000 }, async (t) => {
  let uploadCalls = 0;
  let noticeCalls = 0;
  const background = [];

  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url);
    if (target.startsWith('https://origin.example/')) {
      return new Response('hello-tg', {
        headers: { 'Content-Length': '8', 'Content-Type': 'application/octet-stream' },
      });
    }
    if (target.includes('/sendDocument')) {
      uploadCalls += 1;
      return new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (target.includes('/sendMessage')) {
      noticeCalls += 1;
      return Response.json({ ok: true, result: { message_id: 100 } });
    }
    throw new Error(`Unexpected fetch URL: ${target}`);
  });

  const response = await mirror({
    request: mirrorRequest('telegram', 'application/json'),
    env: telegramMirrorNoticeEnv(),
    waitUntil(job) {
      background.push(job);
    },
  });

  assert.equal(response.status, 409);
  const data = await response.json();
  assert.equal(data.code, 'TG_RESULT_UNKNOWN');
  assert.notEqual(data.retryable, true);
  assert.equal(uploadCalls, 1);
  assert.equal(noticeCalls, 0);
  assert.equal(background.length, 0);
});

test('URL mirroring to Telegram offloads upload notice to waitUntil after a confirmed upload', { timeout: 5000 }, async (t) => {
  let tgUploadCalls = 0;
  let noticeStarted = false;
  const releaseNotice = Promise.withResolvers();
  const background = [];

  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url);
    if (target.startsWith('https://origin.example/')) {
      return new Response('hello-tg', {
        headers: { 'Content-Length': '8', 'Content-Type': 'application/octet-stream' },
      });
    }
    if (target.includes('/sendDocument')) {
      tgUploadCalls += 1;
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 99,
          document: { file_id: 'BQACAgUAAxkBAAI_test_file_id' },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/sendMessage')) {
      noticeStarted = true;
      await releaseNotice.promise;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${target}`);
  });

  t.after(() => releaseNotice.resolve());

  const response = await mirror({
    request: mirrorRequest('telegram', 'application/json'),
    env: telegramMirrorNoticeEnv(),
    waitUntil(job) {
      background.push(job);
    },
  });

  // Response must return immediately without blocking on the slow Telegram sendMessage notice
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data[0].size, 8);
  assert.equal(tgUploadCalls, 1);
  assert.equal(background.length, 1);
  assert.equal(noticeStarted, true);

  releaseNotice.resolve();
  await Promise.all(background);
});


for (const entrypoint of ['direct', 'mirror']) {
  test(entrypoint + ' registers a password on the first file write', async t => {
    const { onRequestPost: direct } = await import('../functions/upload.js');
    const kv = makeKv();
    const fileWrites = [];
    const put = kv.put.bind(kv);
    kv.put = async (key, value, options) => {
      if (key.startsWith('r2:')) fileWrites.push(options.metadata);
      await put(key, value, options);
    };
    const env = { img_url: kv, BASIC_USER: 'test', BASIC_PASS: 'test', R2_BUCKET: { async put() {} } };
    const body = new FormData();
    body.set('file', new File(['abc'], 'fixture.txt'));
    body.set('storageMode', 'r2');
    body.set('password', 'fixture-password');
    t.mock.method(globalThis, 'fetch', async () => new Response('abc', { headers: { 'Content-Length': '3' } }));
    const directPath = entrypoint === 'direct';
    const request = new Request('https://example.test/' + (directPath ? 'upload' : 'api/upload-from-url'), {
      method: 'POST', headers: { Authorization: 'Basic ' + btoa('test:test') },
      body: directPath ? body : JSON.stringify({ url: 'https://origin.example/file', storageMode: 'r2', password: 'fixture-password' }),
    });
    const response = await (directPath ? direct : mirror)({ env, request });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(fileWrites.length, 1);
    assert.ok(fileWrites[0].sharePasswordHash);
    assert.equal(result[0].sharePasswordProtected, true);
  });
}

test('v1 rejects oversized multipart framing even without a declared length and cancels the source', async () => {
  const block = new Uint8Array(MB);
  let pulls = 0, canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(new TextEncoder().encode('--boundary\r\nContent-Disposition: form-data; name="file"; filename="file"\r\n\r\n'));
      else if (pulls <= 44) controller.enqueue(block);
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const response = await upload({ env: { img_url: makeKv() }, data: { apiToken: { id: 'fixture' } },
    request: new Request('https://example.test/api/v1/upload', { method: 'POST', body, duplex: 'half',
      headers: { 'Content-Type': 'multipart/form-data; boundary=boundary' } }) });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'FILE_TOO_LARGE');
  assert.equal(canceled, true);
  assert.ok(pulls < 44);
});

for (const storage of ['s3', 'discord', 'huggingface', 'webdav', 'github']) {
  test('v1 image import publishes the ' + storage + ' provider locator', async t => {
    const { onRequestPost: importImage } = await import('../functions/api/v1/import.js');
    const png = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,0);
    const kv = makeKv();
    const env = { img_url: kv, S3_ENDPOINT: 'https://s3.example', S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'fixture',
      S3_BUCKET: 'fixture', DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/fixture', HF_REPO: 'demo/data', HF_TOKEN: 'fixture',
      WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'demo', WEBDAV_PASSWORD: 'fixture',
      GITHUB_REPO: 'demo/data', GITHUB_TOKEN: 'fixture', GITHUB_MODE: 'contents', GITHUB_BRANCH: 'main' };
    t.mock.method(globalThis, 'fetch', async (target, options) => {
      if (new URL(target).hostname === 'origin.example') return new Response(png, { headers: { 'Content-Type': 'image/png' } });
      if (storage === 'discord') {
        assert.equal(options.body.get('files[0]').name, 'test.png');
        return Response.json({ id: 'msg', channel_id: 'channel', attachments: [{ id: 'attachment', url: 'https://cdn.example/fixture' }] });
      }
      if (storage === 'huggingface') return Response.json(String(target).includes('preupload') ? { files: [] } : { commitOid: 'fixture' });
      if (storage === 'github') return options.method === 'PUT' ? Response.json({ content: { sha: 'fixture' } }) : new Response(null, { status: 404 });
      return new Response(null, { status: 201, headers: { ETag: '"fixture"', 'x-amz-version-id': 'version' } });
    });
    const response = await importImage({ request: new Request('https://vault.example/api/v1/import', {
      method: 'POST', body: JSON.stringify({ url: 'https://origin.example/test.png', storage, folder: 'photos' }),
    }), env, data: { apiToken: { id: 'fixture' } } });
    const data = await response.json();
    assert.equal(response.status, 201, JSON.stringify(data));
    const key = decodeURIComponent(new URL(data.data.links.download).pathname.slice('/file/'.length));
    const { metadata } = await kv.getWithMetadata(key);
    assert.equal(metadata.fileName, 'test.png');
    assert.equal(metadata.storageType, storage);
    assert.equal(metadata.fileSize, png.length);
    assert.equal(metadata.folderPath, 'photos');
    assert.equal(data.data.file.id, key.slice(key.indexOf(':') + 1));
    const field = { s3:'s3VersionId', discord:'discordAttachmentId', huggingface:'hfPath', webdav:'webdavEtag', github:'githubSha' }[storage];
    assert.ok(metadata[field]);
  });
}

test('an unconfirmed Discord bot send never resends through the webhook', async t => {
  const { uploadToDiscord } = await import('../functions/utils/discord.js');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(null, { status: 502 }); });
  const result = await uploadToDiscord(new Uint8Array(3), 'test.bin', 'application/octet-stream', {
    DISCORD_BOT_TOKEN: 'fixture', DISCORD_CHANNEL_ID: '123', DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/fixture',
  });
  assert.equal(result.success, false);
  assert.equal(calls, 1);
});

test('staged commits serialize simultaneous D1 writers and recover metadata without a second WebDAV PUT', async t => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = makeKv();
  const env = { ...migrated, KVAULT_REQUIRE_D1: 'true', img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'fixture',
    WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'demo', WEBDAV_PASSWORD: 'fixture' };
  const id = 'aaaabbbbccccdddd';
  await kv.put('upload:' + id, JSON.stringify({ uploadId: id, ownerId: 'admin', fileSize: 3, fileName: 'test.bin',
    chunkSize: 3, totalChunks: 1, storageMode: 'webdav', chunkBackend: 'kv', commitBackend: 'd1', uploadProtocol: 2 }));
  await kv.put('chunk:' + id + ':0', new Uint8Array(3).buffer);
  let finishPut, onPut, puts = 0;
  const sending = new Promise(resolve => { onPut = resolve; });
  const gate = new Promise(resolve => { finishPut = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'PUT');
    puts++;
    onPut();
    await gate;
    return new Response(null, { status: 201, headers: { ETag: '"fixture"' } });
  });
  const complete = () => completeChunks({ env, request: new Request('https://vault.example/api/chunked-upload/complete', {
    method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:fixture') }, body: JSON.stringify({ uploadId: id }),
  }) });
  const first = complete();
  await Promise.race([sending, first.then(async r => { throw new Error(await r.text()); })]);
  const second = await complete();
  assert.equal(second.status, 409);
  migrated._db.exec("CREATE TRIGGER fail_staged_record BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'fixture metadata failure'); END");
  finishPut();
  assert.equal((await first).status, 500);
  migrated._db.exec('DROP TRIGGER fail_staged_record');
  const resumed = await complete();
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.match((await resumed.json()).src, /^\/file\/webdav:/);
  assert.equal(puts, 1);
});

const stagedId = 'abcdabcdabcdabcd';
async function stagedRig(t, backend) {
  const kv = makeKv();
  const migrated = backend === 'd1' ? makeMigratedEnv() : null;
  if (migrated) t.after(() => migrated._db.close());
  const env = { ...migrated, img_url: kv, BASIC_USER: 'admin', BASIC_PASS: 'fixture',
    WEBDAV_BASE_URL: 'https://dav.example', WEBDAV_USERNAME: 'demo', WEBDAV_PASSWORD: 'fixture' };
  const task = { uploadId: stagedId, ownerId: 'admin', fileSize: 3, fileName: 'test.bin', folderPath: '',
    chunkSize: 3, totalChunks: 1, storageMode: 'webdav', chunkBackend: 'kv', commitBackend: backend,
    uploadProtocol: 2, createdAt: Date.now() };
  await kv.put('upload:' + stagedId, JSON.stringify(task));
  await kv.put('chunk:' + stagedId + ':0', new Uint8Array(3).buffer);
  const complete = (bindings = env) => completeChunks({ env: bindings, request: new Request('https://vault.example/api/chunked-upload/complete', {
    method: 'POST', headers: { Authorization: 'Basic ' + btoa(bindings.BASIC_USER + ':fixture') }, body: JSON.stringify({ uploadId: stagedId }),
  }) });
  return { kv, env, task, complete, db: migrated?._db };
}

for (const backend of ['kv', 'd1']) {
  test(backend + ': lost provider response stays unknown across pause, task loss, and retention', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { kv, env, task, complete, db } = await stagedRig(t, backend);
    let puts = 0;
    t.mock.method(globalThis, 'fetch', async (_, opt) => {
      assert.equal(opt.method, 'PUT'); puts++;
      throw new Error('fake: accepted remotely, response lost');
    });
    async function expectUnknown() {
      const res = await complete();
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.equal(body.code, 'UPLOAD_RESULT_UNKNOWN');
      assert.equal(body.retryable, false);
      assert.doesNotMatch(body.error, /accepted remotely/);
    }
    await expectUnknown();
    t.mock.timers.tick(16 * 60_000); // no takeover at the normal API lease's stale threshold
    await expectUnknown();
    await kv.delete('upload:' + stagedId);
    await expectUnknown();
    assert.equal((await complete({ ...env, BASIC_USER: 'other' })).status, 404);
    // Simulate real retention/sweep followed by restoration of a stale KV task.
    t.mock.timers.tick(25 * 3600_000);
    for (const key of kv.entries.keys()) if (key.startsWith('staged-write:')) await kv.delete(key);
    db?.exec("DELETE FROM api_idempotency WHERE token_id='staged-upload:admin'");
    assert.equal((await complete()).status, 404);
    await kv.put('upload:' + stagedId, JSON.stringify(task));
    await expectUnknown();
    assert.equal(puts, 1);
  });
}

for (const saved of [false, true]) {
  test('KV receipt persistence fails ' + (saved ? 'after' : 'before') + ' the write; the provider is not replayed', async t => {
    const { kv, complete } = await stagedRig(t, 'kv');
    let puts = 0;
    t.mock.method(globalThis, 'fetch', async () => { puts++; return new Response(null, { status: 201 }); });
    const put = kv.put.bind(kv);
    t.mock.method(kv, 'put', async (k, ...args) => {
      if (!k.endsWith(':stored')) return put(k, ...args);
      if (saved) await put(k, ...args);
      throw new Error('injected receipt persistence failure');
    });
    const first = await complete();
    assert.equal(first.status, 409); assert.equal((await first.json()).code, 'UPLOAD_RESULT_UNKNOWN');
    await kv.delete('chunk:' + stagedId + ':0');
    const retry = await complete();
    assert.equal(retry.status, saved ? 200 : 409, await retry.clone().text());
    assert.equal(puts, 1);
    if (saved) assert.equal(kv.entries.get('upload-done:' + stagedId).expirationTtl, 86400);
  });
}

test('a missing/replaced D1 or different WebDAV namespace cannot publish the previous physical write', async t => {
  const { kv, env, db, complete } = await stagedRig(t, 'd1');
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async () => { puts++; return new Response(null, { status: 201 }); });
  db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'metadata failure'); END");
  assert.equal((await complete()).status, 500);
  await kv.delete('chunk:' + stagedId + ':0'); // recovery after a saved receipt must not depend on staged bytes
  assert.equal((await complete()).status, 500);
  const wrong = makeMigratedEnv(); t.after(() => wrong._db.close());
  for (const DB of [null, wrong.DB]) {
    const res = await complete({ ...env, DB });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'STAGED_COMMIT_UNAVAILABLE');
  }
  assert.equal((await complete({ ...env, WEBDAV_BASE_URL: 'https://another.example' })).status, 409);
  db.exec('DROP TRIGGER fail_index');
  assert.equal((await complete()).status, 200);
  assert.equal(puts, 1);
});

test('a lost completion snapshot does not replace a published, edited file or reset its share password', async t => {
  const { kv, db, task, complete } = await stagedRig(t, 'd1');
  await kv.put('upload:' + stagedId, JSON.stringify({ ...task, shareOptions: { password: 'private' } }));
  let puts = 0, failSnapshot = true;
  t.mock.method(globalThis, 'fetch', async () => { puts++; return new Response(null, { status: 201 }); });
  const put = kv.put.bind(kv);
  t.mock.method(kv, 'put', async (k, ...args) => {
    if (k === 'upload-done:' + stagedId && failSnapshot) { failSnapshot = false; throw new Error('snapshot failure'); }
    return put(k, ...args);
  });
  const missed = await complete();
  assert.equal(missed.status, 503); assert.equal((await missed.json()).code, 'STAGED_COMMIT_UNAVAILABLE');
  const row = () => db.prepare('SELECT file_name, share_password_salt, share_password_hash FROM files').get();
  const original = row();
  assert.ok(original.share_password_hash);
  db.exec("UPDATE files SET file_name='edited.bin'");
  assert.equal((await complete()).status, 200);
  assert.deepEqual({ ...row() }, { ...original, file_name: 'edited.bin' });
  assert.equal(puts, 1);
});

test('isolated KV readers can produce two provider objects; metadata-only recovery cannot repair the orphan', async t => {
  const { kv, env, complete } = await stagedRig(t, 'kv');
  let visible = false, failIndex = true;
  const isolated = () => ({ ...env, img_url: { ...kv, async get(k, opt) {
    if (!visible && k.endsWith(':pending')) return null; // common KV backing store, independently stale reads
    return kv.get(k, opt);
  }, async put(k, ...args) {
    if (failIndex && k.startsWith('webdav:')) throw new Error('index unavailable');
    return kv.put(k, ...args);
  } } });
  const a = isolated(), b = isolated(), both = Promise.withResolvers(), objects = new Set();
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    assert.equal(opt.method, 'PUT'); objects.add(String(url));
    if (objects.size === 2) both.resolve();
    await both.promise;
    return new Response(null, { status: 201 });
  });
  assert.deepEqual((await Promise.all([complete(a), complete(b)])).map(r => r.status), [500, 500]);
  visible = true; failIndex = false;
  assert.equal((await complete(a)).status, 200);
  assert.equal((await complete(b)).status, 200);
  assert.equal(objects.size, 2);
  assert.equal([...kv.entries.keys()].filter(k => k.startsWith('webdav:')).length, 1);
});

test('D1 receipt persistence failure leaves an untakeable processing claim', async t => {
  const { db, complete } = await stagedRig(t, 'd1');
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async () => { puts++; return new Response(null, { status: 201 }); });
  db.exec("CREATE TRIGGER fail_ack BEFORE UPDATE ON api_idempotency WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT, 'receipt loss'); END");
  assert.equal((await complete()).status, 409);
  db.exec('DROP TRIGGER fail_ack');
  assert.equal((await complete()).status, 409);
  assert.equal(db.prepare('SELECT state FROM api_idempotency WHERE idem_key=?').get(stagedId).state, 'processing');
  assert.equal(puts, 1);
});

for (const rejected of [false, true]) {
  test('legacy staged Telegram audio falls back only after definite rejection: ' + rejected, async t => {
    const { kv, env, task, complete } = await stagedRig(t, 'kv');
    await kv.put('upload:' + stagedId, JSON.stringify({ ...task, storageMode: 'telegram', fileType: 'audio/mpeg', fileName: 'test.mp3' }));
    const bindings = { ...env, TG_CHAT_ID: 'test-chat', TG_BOT_TOKEN: '123:fixture', TG_UPLOAD_NOTIFY: 'false' };
    const sends = [];
    t.mock.method(globalThis, 'fetch', async url => {
      const method = new URL(url).pathname.split('/').at(-1); sends.push(method);
      if (method === 'sendAudio') return Response.json({ ok: false, description: 'fixture' }, { status: rejected ? 400 : 500 });
      assert.equal(method, 'sendDocument');
      return Response.json({ ok: true, result: { message_id: 23, document: { file_id: 'fixture_file_id' } } });
    });
    const first = await complete(bindings);
    assert.equal(first.status, rejected ? 200 : 409, await first.clone().text());
    assert.equal((await complete(bindings)).status, first.status);
    assert.deepEqual(sends, rejected ? ['sendAudio', 'sendDocument'] : ['sendAudio']);
  });
}

test('explicit staged resume replays a saved result or stops on missing tasks with unresolved writes', async t => {
  const { kv, env, task, complete } = await stagedRig(t, 'kv');
  const fileId = '0123456789abcdef';
  await kv.put('upload:' + stagedId, JSON.stringify({ ...task, fileId }));
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async () => { puts++; return new Response(null, { status: 201 }); });
  const saved = await complete();
  assert.equal(saved.status, 200);
  const reopen = () => initChunks({ env, request: new Request('https://vault.example/api/chunked-upload/init', {
    method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:fixture') }, body: JSON.stringify({
      uploadProtocol: 2, uploadId: stagedId, fileId, resume: true, recoverCompleted: true,
      fileName: task.fileName, fileSize: task.fileSize, fileType: 'application/octet-stream', totalChunks: 1,
      chunkSize: 5 * MB, storageMode: task.storageMode,
    }),
  }) });
  const replay = await reopen();
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.deepEqual((await replay.json()).result, await saved.json());
  await kv.delete('upload-done:' + stagedId);
  const unresolved = await reopen();
  assert.equal(unresolved.status, 409, await unresolved.clone().text());
  assert.equal((await unresolved.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal([...kv.entries.keys()].filter(k => k.startsWith('upload:')).length, 0);
  assert.equal(puts, 1);
});

for (const mode of ['github', 'discord']) {
  test(mode + ' staged recovery is pinned to the original target but not its credentials', async t => {
    const { db, env, task, kv, complete } = await stagedRig(t, 'd1');
    await kv.put('upload:' + stagedId, JSON.stringify({ ...task, storageMode: mode }));
    const bindings = { ...env, GITHUB_REPO: 'demo/files', GITHUB_TOKEN: 'token-one', GITHUB_MODE: 'contents', GITHUB_BRANCH: 'main',
      DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/token-one' };
    let writes = 0;
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      if (mode === 'github' && (!options.method || options.method === 'GET')) return new Response(null, { status: 404 });
      assert.ok(['POST', 'PUT'].includes(options.method)); writes++;
      return Response.json(mode === 'github' ? { content: { sha: 'fixture-sha' } }
        : { id: 'msg', channel_id: 'channel', attachments: [{ id: 'attachment', url: 'https://cdn.example/fixture' }] });
    });
    db.exec("CREATE TRIGGER fail_target_index BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'index unavailable'); END");
    assert.equal((await complete(bindings)).status, 500);
    db.exec('DROP TRIGGER fail_target_index');
    const journal = db.prepare('SELECT response_json FROM api_idempotency WHERE idem_key=?').get(stagedId).response_json;
    assert.doesNotMatch(journal, /token-one/);
    const moved = mode === 'github' ? { GITHUB_MODE: 'releases' } : { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/456/token-two' };
    assert.equal((await complete({ ...bindings, ...moved })).status, 409);
    assert.equal((await complete({ ...bindings, GITHUB_TOKEN: 'token-two', DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/token-two' })).status, 200);
    assert.equal(writes, 1);
  });
}

import './test-staged-upload-sessions.mjs';

// Native R2 direct is a negotiated browser optimisation. The REST/multipart
// routes, including password-protected files, keep their original contracts.
test('R2 raw direct: actual exact bytes, one put, current owner, directory and share expiry', async t => {
  const { onRequestPost: direct } = await import('../functions/upload.js');
  const { installFixedLengthStream } = await import('./test-utils.mjs');
  const original = globalThis.FixedLengthStream;
  installFixedLengthStream();
  t.after(() => { if (original) globalThis.FixedLengthStream = original; else delete globalThis.FixedLengthStream; });
  const body = new TextEncoder().encode('raw fixture');
  const headers = (len, fields) => ({ Authorization: 'Basic ' + btoa('test:test'),
    'Content-Type': 'application/octet-stream', 'Content-Length': String(len),
    'X-R2-File': encodeURIComponent(JSON.stringify({ name: '记录.bin', size: len, type: 'application/octet-stream', fields })) });
  const make = async (bytes, declared, fault, extraHeaders, fields = { folderPath: '测试', expires_in: '120' }, envOverrides = {}) => {
    const kv = makeKv();
    let puts = 0, headCalls = 0, committed;
    const bucket = {
      async put(key, stream, options) {
        puts++;
        assert.ok(stream instanceof ReadableStream);
        const saved = new Uint8Array(await new Response(stream).arrayBuffer());
        assert.deepEqual(saved, bytes);
        committed = { key, etag: 'receipt', size: saved.length, customMetadata: options.customMetadata };
        if (fault) throw new Error('fixture lost response');
        return committed;
      },
      async head() {
        headCalls++;
        if (fault === 'unconfirmed') return null;
        if (fault === 'wrong') return { ...committed, customMetadata: { uploadWriteId: 'other' } };
        return committed;
      },
    };
    const response = await direct({ env: { img_url: kv, R2_BUCKET: bucket, BASIC_USER: 'test', BASIC_PASS: 'test', ...envOverrides },
      request: new Request('https://example.test/upload', { method: 'POST', body: bytes,
        headers: { ...headers(declared, fields), ...extraHeaders } }) });
    return { response, result: await response.json(), kv, puts, headCalls };
  };
  for (const fault of [null, 'lost']) {
    const { response, result, kv, puts, headCalls } = await make(body, body.length, fault);
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(puts, 1);
    assert.equal(headCalls, fault ? 1 : 0);
    const key = result[0].src.slice('/file/'.length);
    const record = kv.entries.get(key).metadata;
    assert.equal(record.fileName, '记录.bin');
    assert.equal(record.folderPath, '测试');
    assert.equal(record.fileSize, body.length);
    assert.ok(record.shareExpiresAt > Date.now());
  }
  for (const [size, fault] of [[body.length+1, null], [body.length-1, null], [body.length, 'unconfirmed'], [body.length, 'wrong']]) {
    const { response, result, kv, puts } = await make(body, size, fault);
    assert.equal(response.status, 409);
    assert.equal(result.code, 'UPLOAD_RESULT_UNKNOWN');
    assert.equal(result.retryable, false);
    assert.equal(puts, 1);
    assert.ok(![...kv.entries.keys()].some(k => k.startsWith('r2:')));
  }
  for (const [size, hdr, fields, expected] of [
    [41 * MB + 1, {}, {}, 413],
    [40 * MB + 1, {}, {}, 413],
    [body.length, {}, { password: 'not-in-a-header' }, 400],
    [body.length, { 'X-Telegram-File': 'x' }, {}, 400],
    [body.length, { Authorization: '' }, {}, 401],
    [body.length, { 'Content-Length': '' }, {}, 415],
  ]) {
    const { response, puts } = await make(body, size, null, hdr, fields);
    assert.equal(response.status, expected);
    assert.equal(puts, 0);
  }
  const { invalidateRuntimeConfigCache } = await import('../functions/utils/runtime-config.js');
  invalidateRuntimeConfigCache('guest');
  t.after(() => invalidateRuntimeConfigCache('guest'));
  // Guest policy is now evaluated against a usable current D1 ledger.
  const guestDB=makeMigratedEnv(),guestKV=makeKv();
  t.after(()=>guestDB._db.close());
  await seedExplicitDedupAuthority(guestDB._db,guestKV,'guest-raw-r2-fixture');
  const guest = await make(body, body.length, null, { Authorization: '' }, {}, {
    ...guestDB, img_url:guestKV, GUEST_UPLOAD: 'true'
  });
  assert.equal(guest.response.status, 403);
  assert.equal(guest.puts, 0);
});

test('R2 raw direct: abort while reading leaves no published record and stops the origin', async t => {
  const { onRequestPost: direct } = await import('../functions/upload.js');
  const { installFixedLengthStream } = await import('./test-utils.mjs');
  const original = globalThis.FixedLengthStream;
  installFixedLengthStream();
  t.after(() => { if (original) globalThis.FixedLengthStream = original; else delete globalThis.FixedLengthStream; });
  const canceled = Promise.withResolvers(), received = Promise.withResolvers(), ctrl = new AbortController();
  const body = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1)); }, cancel() { canceled.resolve(); } });
  let puts = 0;
  const kv = makeKv();
  const response = direct({ env: { BASIC_USER: 'test', BASIC_PASS: 'test', img_url: kv, R2_BUCKET: {
    async put(k, stream) {
      puts++;
      for await (const bytes of stream) { assert.equal(bytes[0], 1); received.resolve(); }
      throw new Error('a truncated stream cannot be stored');
    },
  } }, request: new Request('https://example.test/upload', { method: 'POST', body, duplex: 'half', signal: ctrl.signal,
    headers: { Authorization: 'Basic ' + btoa('test:test'), 'Content-Type': 'application/octet-stream', 'Content-Length': '3',
      'X-R2-File': encodeURIComponent(JSON.stringify({ name: 'a.bin', type: 'application/octet-stream', size: 3, fields: {} })) } }) });
  await received.promise;
  ctrl.abort();
  assert.equal((await response).status, 409);
  await canceled.promise;
  assert.equal(puts, 1);
  assert.ok(![...kv.entries.keys()].some(k => k.startsWith('r2:')));
});

for (const target of ['webdav', 'github']) {
  test(target + ' staged stream verifies the last part before opening the provider body', async t => {
    const { installFixedLengthStream } = await import('./test-utils.mjs');
    const original = globalThis.FixedLengthStream;
    installFixedLengthStream();
    t.after(() => { if (original) globalThis.FixedLengthStream = original; else delete globalThis.FixedLengthStream; });
    const { env, task, kv } = await stagedRig(t, 'kv');
    Object.assign(env, { GITHUB_MODE: 'releases', GITHUB_REPO: 'test/repo', GITHUB_TOKEN: 'fixture' });
    const id = task.uploadId;
    await kv.put('upload:' + id, JSON.stringify({ ...task, storageMode: target, fileSize: 6,
      totalChunks: 2, fileId: 'sha256-sample-v1-' + 'a'.repeat(64) }));
    const sha = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const sums = [await sha(Uint8Array.of(0, 0, 0)), await sha(Uint8Array.of(4, 5, 6))];
    const finalize = () => completeChunks({ env, request: new Request('https://example.test/api/chunked-upload/complete', {
      method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:fixture') },
      body: JSON.stringify({ uploadId: id, partChecksums: sums }),
    }) });
    let calls = 0, writes = 0;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      calls++;
      if (target === 'github' && !opts.method) {
        if (String(url).includes('/assets?')) return Response.json([]);
        return Response.json({ id: 1, upload_url: 'https://assets.example/upload{?name,label}' });
      }
      assert.equal(opts.method, target === 'github' ? 'POST' : 'PUT');
      writes++;
      assert.equal(opts.headers['Content-Length'], '6');
      assert.ok(opts.body instanceof ReadableStream);
      assert.deepEqual(new Uint8Array(await new Response(opts.body).arrayBuffer()), Uint8Array.of(0,0,0,4,5,6));
      return target === 'github' ? Response.json({ id: 4, name: 'stored' }, { status: 201 })
        : new Response(null, { status: 201, headers: { ETag: '"fixture OK"' } });
    });
    await kv.put('chunk:' + id + ':1', Uint8Array.of(0,0,0).buffer);
    let response = await finalize();
    assert.deepEqual((await response.json()).missingChunks, [1]);
    assert.equal(calls, 0);
    await kv.put('chunk:' + id + ':1', Uint8Array.of(4,5,6).buffer);
    response = await finalize();
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.ok(result.src.includes(target + ':'));
    assert.equal(writes, 1);
    assert.equal((await finalize()).status, 200);
    assert.equal(writes, 1);
  });
}

test('v1 ordinary duplicates retain independent records and optional dedup hits them in authoritative D1', async t => {
  const digest = createHash('sha256').update('test data').digest('hex');
  for (const storage of ['telegram', 'r2', 's3']) {
    await t.test(storage, async t => {
      const migrated = makeMigratedEnv();
      t.after(() => migrated._db.close());
      const env = { ...migrated, img_url: makeKv(), KVAULT_REQUIRE_D1: '1',
        KV_LEGACY_WRITE: 'false' };
      await seedExplicitDedupAuthority(migrated._db,env.img_url);
      let puts = 0;
      if (storage === 'r2') env.R2_BUCKET = { async put(key, file) {
        assert.equal(await file.text(), 'test data'); puts++;
      } };
      if (storage === 'telegram') {
        Object.assign(env, { TG_BOT_TOKEN: 'fixture', TG_CHAT_ID: 'fixture',
          CUSTOM_BOT_API_URL: 'https://telegram.example', TG_UPLOAD_NOTIFY: 'false' });
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          assert.ok(String(url).startsWith('https://telegram.example/'));
          if (String(url).endsWith('/sendMessage')) return Response.json({ ok: true });
          assert.ok(String(url).endsWith('/sendDocument'));
          const file = init.body.get('document');
          assert.equal(await file.text(), 'test data'); puts++;
          return Response.json({ ok: true, result: { message_id: puts,
            document: { file_id: 'telegram-test-' + puts, file_size: file.size } } });
        });
      }
      if (storage === 's3') {
        Object.assign(env, { S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'fixture',
          S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: 'fixture-id', S3_SECRET_ACCESS_KEY: 'fixture-secret' });
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          assert.ok(String(url).startsWith('https://s3.example/'));
          assert.equal(init.method, 'PUT');
          assert.deepEqual(Buffer.from(init.body), Buffer.from('test data'));
          assert.equal(new Headers(init.headers).get('x-amz-content-sha256'), digest);
          puts++; return new Response(null, { headers: { 'x-amz-version-id': 'fixture-version' } });
        });
      }
      const data = { apiToken: { id: 'fixture', policies: { folderPrefix: 'docs' } } };
      const send = async (folder, { deduplicate, idemKey } = {}) => {
        const request = uploadRequest({ storage, folder, ...(deduplicate ? { deduplicate: 'true' } : {}) });
        if (idemKey) request.headers.set('Idempotency-Key', idemKey);
        const response = await upload({ request, env, data });
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        return { response, body };
      };
      const a = (await send('docs/one')).body.file.id;
      const b = (await send('docs/two')).body.file.id;
      const c = (await send('docs/two', { idemKey: 'repeat-one-task' })).body.file.id;
      assert.equal(new Set([a, b, c]).size, 3);
      const replay = await send('docs/two', { idemKey: 'repeat-one-task' });
      assert.equal(replay.response.headers.get('Idempotency-Replayed'), 'true');
      assert.equal(replay.body.file.id, c);
      assert.equal(puts, 3);
      const reused = await send('docs/one', { deduplicate: true });
      assert.equal(reused.body.deduplicated, true);
      assert.equal(reused.body.file.id, a);
      assert.equal(puts, 3);
      const rows = migrated._db.prepare('SELECT kv_key, content_sha FROM files WHERE is_folder=0').all();
      assert.equal(rows.length, 3);
      assert.ok(rows.every(row => row.content_sha === digest));
      assert.deepEqual(new Set(rows.map(row => row.kv_key)), new Set([a,b,c]));
    });
  }
});

// Full Pages -> v1 Token middleware -> handler, with a matching authoritative
// D1 identity and real SQLite rows. Only the content lookup is faulted.
async function dedupAuthorityFixture(t, kind) {
  const { onRequest: site } = await import('../functions/_middleware.js');
  const { onRequest: v1 } = await import('../functions/api/v1/_middleware.js');
  const { createApiToken } = await import('../functions/utils/api-token.js');
  const { onRequestPost: importImage } = await import('../functions/api/v1/import.js');
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv=makeKv(), stored=new Map();
  let mode='healthy', puts=0, deletes=0, queries=0, legacyReads=0, origins=0, faultAfterPut=false;
  let originTransition=null,failMarker=false,markerReads=0,identityReads=0,legacyMetadataReads=0;
  const lookup=/SELECT \* FROM files WHERE content_sha = \?/i;
  const originalGet=kv.get.bind(kv);
  kv.get=async (key, options) => {
    if (String(key).startsWith('sha_dup:')) legacyReads++;
    if(key==='config:d1-authority'||key==='config:d1-migration')markerReads++;
    if(failMarker&&key==='config:d1-authority')throw new Error('fixture: current authority unreadable');
    return originalGet(key, typeof options==='string' ? {type:options} : options);
  };
  const originalMetadata=kv.getWithMetadata.bind(kv);
  kv.getWithMetadata=async key=>{if(key==='r2:stale-decoy')legacyMetadataReads++;return originalMetadata(key);};
  const dbId='dedup-fixture-db';
  migrated._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run(dbId,Date.now());
  await kv.put('config:d1-authority',JSON.stringify({databaseId:dbId,activatedAt:Date.now()}));
  const bytes=kind==='import' ? Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,0) : Buffer.from('test data');
  const sha=createHash('sha256').update(bytes).digest('hex');
  const env={...migrated, img_url:kv, KVAULT_REQUIRE_D1:'1', KV_LEGACY_WRITE:'false',
    DB:{...migrated.DB,prepare(sql){
      if(/SELECT database_id, ready_at, CASE WHEN json_type/i.test(sql))identityReads++;
      const statement=migrated.DB.prepare(sql);
      if (!lookup.test(sql)) return statement;
      queries++;
      return {...statement,bind(...params){
        const bound=statement.bind(...params);
        return {...bound,async first(){
          if (mode==='error') {
            // SQLite itself raises a read error; unrelated writes and Token
            // verification still succeed, like a scoped query outage.
            migrated._db.prepare('SELECT * FROM fixture_missing_content_index').get();
          }
          if (mode==='undefined') return undefined;
          if (mode==='malformed') return {success:false};
          const row=await bound.first();
          if (mode==='wrong-row' && row) return {...row,content_sha:'wrong-content'};
          return row;
        }};
      }};
    }},
    R2_BUCKET:{
      async put(key, body) {
        const actual=new Uint8Array(await new Response(body).arrayBuffer());
        assert.deepEqual(actual,new Uint8Array(bytes));
        stored.set(key,actual); puts++;
        if (faultAfterPut) mode='error';
      },
      async delete(key) { deletes++; stored.delete(key); },
    },
  };
  if (kind==='import') t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(new URL(url).hostname,'origin.example');
    origins++;
    if(originTransition)await originTransition();
    return new Response(bytes,{headers:{'Content-Type':'image/png','Content-Length':String(bytes.length)}});
  });
  const {token,record}=await createApiToken({name:'dedup-fixture',scopes:['upload'],
    policies:{folderPrefix:'docs',allowedStorages:['r2']}},env);
  // This old witness must not be used by an authoritative lookup failure or
  // a genuine scoped miss.
  await kv.put('sha_dup:'+sha,JSON.stringify({publicId:'r2:stale-decoy',size:bytes.length,storage:'r2'}));
  const send=async ({deduplicate=true,folder='docs/one',key,extra={}}={})=>{
    let request;
    if(kind==='upload') {
      request=uploadRequest({storage:'r2',folder,...(deduplicate?{deduplicate:'true'}:{}),...extra});
      if(key) request.headers.set('Idempotency-Key',key);
    } else {
      request=new Request('https://example.test/api/v1/import',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({storage:'r2',folder,deduplicate,
          url:'https://origin.example/photo.png',...extra})});
    }
    request.headers.set('Authorization','Bearer '+token);
    const pending=[];
    const context={request,env,data:{},waitUntil(job){pending.push(Promise.resolve(job));}};
    const handler=kind==='upload'?upload:importImage;
    context.next=()=>v1({...context,next:()=>handler(context)});
    // v1 shares and fills data on the context, never inject a fake token.
    const response=await site(context);
    await Promise.allSettled(pending);
    return {response,body:await response.json()};
  };
  const lease=key=>migrated._db.prepare('SELECT state,status,response_json FROM api_idempotency WHERE token_id=? AND idem_key=?').get(record.id,key);
  return {env,send,stored,sha,lease,setMode(value){mode=value;},setAfterPut(value){faultAfterPut=value;},
    setOriginTransition(fn){originTransition=fn;},setMarkerFailure(value){failMarker=value;},
    rowCount:()=>migrated._db.prepare('SELECT count(*) AS n FROM files WHERE is_folder=0').get().n,
    counters:()=>({puts,deletes,queries,legacyReads,origins,markerReads,identityReads,legacyMetadataReads})};
}

for (const kind of ['upload','import']) {
  test('v1 '+kind+' explicit dedup D1 outage is not a healthy miss or permission to publish another object', async t => {
    const f=await dedupAuthorityFixture(t,kind);
    const idempotencyKey=kind==='upload'?'confirmed-original':undefined;
    const seed=await f.send({key:idempotencyKey});
    assert.equal(seed.response.status,kind==='upload'?200:201,JSON.stringify(seed.body));
    const firstId=kind==='upload'?seed.body.file.id:seed.body.data.file.id;
    const providerKey=kind==='upload'?firstId.slice('r2:'.length):firstId;
    assert.ok(f.stored.has(providerKey));
    assert.equal(f.rowCount(),1);
    assert.equal(f.counters().puts,1);
    const saved=kind==='upload'?f.lease(idempotencyKey):undefined;
    f.setMode('error');
    if(kind==='upload'){
      const before=f.counters().queries;
      const replay=await f.send({key:idempotencyKey});
      assert.equal(replay.response.status,200);
      assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
      assert.deepEqual(replay.body,seed.body);
      assert.equal(f.counters().queries,before);
    }
    for(const fault of ['error','undefined','malformed','wrong-row']){
      f.setMode(fault);
      const beforeOrigins=f.counters().origins;
      const rejected=await f.send({key:kind==='upload'?'retry-original':undefined});
      assert.equal(rejected.response.status,503,JSON.stringify({body:rejected.body,counts:f.counters(),rows:f.rowCount()}));
      assert.equal(rejected.response.headers.get('Cache-Control'),'no-store');
      assert.equal(rejected.response.headers.get('Retry-After'),'1');
      assert.equal(rejected.body.error.code,'DEDUP_INDEX_UNAVAILABLE');
      assert.equal(rejected.body.error.retryable,true);
      assert.equal(f.counters().puts,1);
      assert.equal(f.counters().deletes,0);
      assert.equal(f.counters().legacyReads,0);
      assert.equal(f.counters().origins,beforeOrigins+(kind==='import'?1:0));
      assert.equal(f.stored.size,1);
      assert.ok(f.stored.has(providerKey));
      assert.equal(f.rowCount(),1);
      if(kind==='upload'){
        assert.equal(f.lease('retry-original'),undefined);
        assert.deepEqual(f.lease(idempotencyKey),saved);
      }
    }
    // Ordinary duplicates are deliberately separate logical files and do
    // not depend on this optional index. No query even when the index fails.
    const beforeOrdinary=f.counters().queries;
    const independent=await f.send({deduplicate:false});
    assert.equal(independent.response.status,kind==='upload'?200:201,JSON.stringify(independent.body));
    assert.notEqual(kind==='upload'?independent.body.file.id:independent.body.data.file.id,firstId);
    assert.equal(f.counters().queries,beforeOrdinary);
    assert.equal(f.counters().puts,2);
    assert.equal(f.rowCount(),2);
    f.setMode('healthy');
    const recovered=await f.send({key:kind==='upload'?'retry-original':undefined});
    assert.equal(recovered.response.status,200);
    assert.equal((kind==='upload'?recovered.body:recovered.body.data).deduplicated,true);
    assert.equal(f.counters().puts,2);
    if(kind==='upload') assert.equal(f.lease('retry-original').state,'completed');
    // A real miss in another policy-authorized directory is allowed. If
    // the index becomes unavailable only after dispatch, the existing
    // publication/receipt path still completes; no fallback resend/delete.
    f.setAfterPut(true);
    const miss=await f.send({folder:'docs/two',key:kind==='upload'?'new-folder-task':undefined});
    assert.equal(miss.response.status,kind==='upload'?200:201,JSON.stringify(miss.body));
    assert.equal(f.counters().puts,3);
    assert.equal(f.counters().deletes,0);
    assert.equal(f.counters().legacyReads,0);
    assert.equal(f.rowCount(),3);
    if(kind==='upload'){
      assert.equal(f.lease('new-folder-task').state,'completed');
      const replay=await f.send({folder:'docs/two',key:'new-folder-task'});
      assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
      assert.deepEqual(replay.body,miss.body);
      assert.equal(f.counters().puts,3);
    }
  });
}

// A source may take longer than the isolated authority-cache lifetime. The
// root admission was legal when it began; test only normal D1 consistency if
// deployment configuration becomes unavailable/changes during that read.
for(const mode of ['stable','missing','changed','unreadable']) {
  for(const result of ['hit','miss'])test('v1 explicit import dedup rechecks current D1 after a long source read: '+mode+' '+result,async t=>{
    let now=Date.now();t.mock.method(Date,'now',()=>now);
    const f=await dedupAuthorityFixture(t,'import');delete f.env.KVAULT_REQUIRE_D1;
    const seed=await f.send({folder:'docs/one'});assert.equal(seed.response.status,201);
    const initialId=seed.body.data.file.id;assert.ok(f.stored.has(initialId));assert.equal(f.rowCount(),1);
    await f.env.img_url.put('r2:stale-decoy','',{metadata:{folderPath:'docs/two',fileName:'stale.png',storageType:'r2',fileSize:12,TimeStamp:now}});
    f.setOriginTransition(async()=>{
      now+=11000;
      if(mode==='missing')await f.env.img_url.delete('config:d1-authority');
      if(mode==='changed')await f.env.img_url.put('config:d1-authority',JSON.stringify({databaseId:'different-fixture-db',activatedAt:now}));
      if(mode==='unreadable')f.setMarkerFailure(true);
    });
    const before=f.counters(),final=await f.send({folder:result==='hit'?'docs/one':'docs/two'}),after=f.counters();
    assert.equal(after.origins-before.origins,1,'the authorized handler actually read its synthetic source');
    assert.equal(after.deletes,before.deletes);assert.equal(after.legacyReads,before.legacyReads);
    assert.equal(after.legacyMetadataReads,before.legacyMetadataReads);assert.ok(f.stored.has(initialId));
    assert.equal(final.response.headers.get('Cache-Control'),'no-store');
    if(mode==='stable') {
      assert.equal(final.response.status,result==='hit'?200:201,JSON.stringify(final.body));
      assert.equal(final.body.data.deduplicated,result==='hit');
      if(result==='hit')assert.equal(final.body.data.file.id,initialId);
      assert.equal(after.puts-before.puts,result==='hit'?0:1);
      assert.equal(f.rowCount(),result==='hit'?1:2);
      assert.equal(after.markerReads-before.markerReads,4,'root admission plus one fresh parallel pair');
      assert.equal(after.identityReads-before.identityReads,2,'root admission plus one fresh identity SELECT');
      assert.equal(after.queries-before.queries,1);
    } else {
      assert.equal(final.response.status,503,JSON.stringify(final.body));assert.equal(final.body.error.code,'DEDUP_INDEX_UNAVAILABLE');
      assert.equal(final.body.error.retryable,true);assert.equal(final.response.headers.get('Retry-After'),'1');
      assert.equal(after.puts,before.puts);assert.equal(after.queries,before.queries);
      assert.equal(f.rowCount(),1);assert.equal(f.stored.size,1);
    }
  });
}


test('v1 real metadata failure never becomes a confirmed receipt or an undeclared durable duplicate', async t => {
  for (const authoritative of [true,false]) {
    const migrated = makeMigratedEnv();
    t.after(() => migrated._db.close());
    const stored = new Map(), removed = [];
    const env = { ...migrated, img_url: makeKv(), KVAULT_REQUIRE_D1: authoritative ? '1' : '0',
      KV_LEGACY_WRITE: 'false', R2_BUCKET: {
        async put(key, file) { stored.set(key, await file.text()); },
        async delete(key) { removed.push(key); stored.delete(key); },
      }};
    migrated._db.exec("CREATE TRIGGER fixture_reject_file BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'fixture write denied'); END");
    const response = await upload({
      request: uploadRequest({ storage: 'r2' }), env, data: { apiToken: { id: 'fixture' } },
    });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error.code, 'UPLOAD_METADATA_FAILED');
    assert.equal(migrated._db.prepare('SELECT count(*) AS n FROM files').get().n, 0);
    assert.equal(removed.length, 1);
    assert.equal(stored.size, 0);
  }
});

test('legacy internal v1 invocation preserves independent records but explicit dedup requires operational D1', async t => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  for (const DB of [undefined, migrated.DB]) {
    const kv = makeKv();
    let puts = 0;
    const env = { img_url: kv, DB, R2_BUCKET: { async put() { puts++; } } };
    const data = { apiToken: { id: 'fixture' } };
    const send = async fields => {
      const result = await upload({ request: uploadRequest({ storage:'r2', ...fields }), env, data });
      assert.equal(result.status, 200);
      return result.json();
    };
    const first = await send({}), second = await send({});
    assert.notEqual(first.file.id, second.file.id);
    assert.equal(puts, 2);
    const rejected=await upload({request:uploadRequest({storage:'r2',deduplicate:'true'}),env,data});
    assert.equal(rejected.status,503);assert.equal((await rejected.json()).error.code,'DEDUP_INDEX_UNAVAILABLE');
    assert.equal(puts,2);
    // Old compatibility-only index callers are retained, but the ordinary
    // v1 header/body opt-in cannot enter that path.
    const legacy=await findDuplicate(env,createHash('sha256').update('test data').digest('hex'));
    assert.ok([first.file.id,second.file.id].includes(legacy?.kvKey));
    assert.equal((await kv.getWithMetadata(first.file.id)).metadata.contentSha,
      (await kv.getWithMetadata(second.file.id)).metadata.contentSha);
  }
});

test('v1 signed Telegram metadata-off remains a successful signed-link-only receipt', async t => {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const env = { ...migrated, img_url:makeKv(), KVAULT_REQUIRE_D1:'1', TELEGRAM_LINK_MODE:'signed',
    SIGNED_LINK_SECRET:'test-signing-secret-for-unit-test', TELEGRAM_METADATA_MODE:'off',
    TG_BOT_TOKEN:'fixture', TG_CHAT_ID:'fixture', TG_UPLOAD_NOTIFY:'false',
    CUSTOM_BOT_API_URL:'https://telegram.example' };
  t.mock.method(globalThis,'fetch',async (url,init) => {
    assert.ok(String(url).endsWith('/sendDocument'));
    return Response.json({ ok:true, result:{ message_id:1, document:{
      file_id:'telegram-test-signed', file_size:init.body.get('document').size } } });
  });
  const res = await upload({ request:uploadRequest({storage:'telegram'}), env, data:{apiToken:{id:'fixture'}} });
  assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.links.delete,null);
  assert.ok(body.links.download.includes('/file/'));
  assert.equal(migrated._db.prepare('SELECT count(*) n FROM files').get().n,0);
});

test('v1 D1 idempotency lease rejects simultaneous same-key calls; distinct concurrent dedup misses can store same content', async t => {
  const migrated=makeMigratedEnv();
  t.after(()=>migrated._db.close());
  let puts=0, entered, resume;
  const started=new Promise(resolve=>{entered=resolve}), paused=new Promise(resolve=>{resume=resolve});
  const env={...migrated,img_url:makeKv(),KVAULT_REQUIRE_D1:'1',R2_BUCKET:{async put(){
    puts++; if(puts===1){entered();await paused;}
  }}};
  await seedExplicitDedupAuthority(migrated._db,env.img_url);
  const send=key=>{
    const request=uploadRequest({storage:'r2',deduplicate:'true'});
    request.headers.set('Idempotency-Key',key);
    return upload({request,env,data:{apiToken:{id:'fixture'}}});
  };
  const first=send('one-task');
  try{
    await started;
    const same=await send('one-task');
    assert.equal(same.status,409);
    assert.equal((await same.json()).error.code,'IDEMPOTENCY_IN_PROGRESS');
    assert.equal(puts,1);
    const independent=await send('other-task');
    assert.equal(independent.status,200);
    assert.equal(puts,2);
  } finally { resume(); await first; }
  assert.equal((await first).status,200);
  assert.equal(migrated._db.prepare('SELECT COUNT(content_sha) n FROM files').get().n,2);
});

test('internal direct route invocation without KV preserves the provider receipt shape', async () => {
  // The external v1 middleware requires KV; this is the existing lower-level route fixture.
  let writes = 0;
  const result = await upload({ request: uploadRequest({ storage: 'r2' }),
    env: { R2_BUCKET: { async put() { writes++; } } }, data: { apiToken: { id: 'fixture' } } });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(writes, 1);
  assert.equal(body.file.storage, 'r2');
  assert.equal(body.success, true);
});

test('v1 S3 registration failure rolls back the written object version only if absence is confirmed', async t => {
  const migrated=makeMigratedEnv();
  t.after(()=>migrated._db.close());
  migrated._db.exec("CREATE TRIGGER fixture_reject_file BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'fixture write denied'); END");
  const env={...migrated,img_url:makeKv(),KVAULT_REQUIRE_D1:'1',S3_ENDPOINT:'https://s3.example',
    S3_BUCKET:'fixture',S3_REGION:'us-east-1',S3_ACCESS_KEY_ID:'fixture-id',S3_SECRET_ACCESS_KEY:'fixture-secret'};
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const target=new URL(url); assert.equal(target.hostname,'s3.example');
    calls.push({method:init.method, path:target.pathname, version:target.searchParams.get('versionId')});
    if(init.method==='PUT')return new Response(null,{headers:{'x-amz-version-id':'test-version'}});
    assert.equal(init.method,'DELETE');
    return new Response(null,{status:204});
  });
  const res=await upload({request:uploadRequest({storage:'s3'}),env,data:{apiToken:{id:'fixture'}}});
  assert.equal(res.status,500);
  assert.equal((await res.json()).error.code,'UPLOAD_METADATA_FAILED');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{method:'DELETE',path:calls[0].path,version:'test-version'});
  assert.equal(migrated._db.prepare('SELECT count(*) n FROM files').get().n,0);
});


let receiptFixtureNumber = 0;

// Exercise the public site and v1 entry with a real scoped token, actual
// multipart bytes and an operational D1 marker; all providers and KV are local.
async function authoritativeV1ReceiptFixture(t, storage, { signed = false, metadata = 'on', receipt = 'normal' } = {}) {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const fixture = ++receiptFixtureNumber;
  const marker = `upload-receipt-fixture-${fixture}`;
  const kv = makeKv();
  const originalGet = kv.get.bind(kv);
  const metadataReads = [], legacyShaReads = [], legacyWrites = [];
  kv.get = (key, options) => {
    if (key.startsWith('sha_dup:')) legacyShaReads.push(key);
    return originalGet(key, options === 'json' ? {type:'json'} : options);
  };
  const originalMetadata = kv.getWithMetadata.bind(kv);
  const originalPut = kv.put.bind(kv);
  kv.getWithMetadata = async key => { metadataReads.push(key); return originalMetadata(key); };
  kv.put = async (key, value, options) => {
    if (options?.metadata?.storageType || key.startsWith('sha_dup:')) legacyWrites.push(key);
    return originalPut(key, value, options);
  };
  migrated._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,?,?)')
    .run(marker, Date.now());
  await kv.put('config:d1-authority', JSON.stringify({databaseId:marker, activatedAt:Date.now()}));
  let writes = 0, fileQueries = 0;
  const tgId = `telegram-receipt-fixture-${fixture}`;
  const env = {
    ...migrated, img_url:kv, KV_LEGACY_WRITE:'false',
    DB:{ ...migrated.DB, prepare(sql) {
      if (/^SELECT \* FROM files WHERE id = \? LIMIT 1/i.test(sql.trim())) fileQueries++;
      return migrated.DB.prepare(sql);
    }},
    R2_BUCKET:{ async put(key, file) {
      assert.equal(await file.text(), 'test data'); writes++;
    }},
    S3_ENDPOINT:'https://s3.example', S3_BUCKET:'fixture', S3_REGION:'us-east-1',
    S3_ACCESS_KEY_ID:'fixture-key', S3_SECRET_ACCESS_KEY:'fixture-secret',
    TG_BOT_TOKEN:'fixture', TG_CHAT_ID:'fixture', TG_UPLOAD_NOTIFY:'false',
    CUSTOM_BOT_API_URL:'https://telegram.example', FILE_URL_SECRET:'fixture-signed-local',
    TELEGRAM_LINK_MODE:signed ? 'signed' : 'plain', TELEGRAM_METADATA_MODE:metadata,
  };
  const {token} = await createUploadReceiptToken({name:'local upload receipt fixture', scopes:['upload'],
    policies:{folderPrefix:'docs', allowedStorages:[storage]}}, env);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    if (storage === 's3') {
      assert.equal(target.hostname, 's3.example');
      assert.equal(init.method, 'PUT');
      assert.equal(Buffer.from(init.body).toString(), 'test data');
      writes++; return new Response(null, {headers:{'x-amz-version-id':'fixture-version'}});
    }
    assert.equal(storage, 'telegram');
    assert.equal(target.hostname, 'telegram.example');
    assert.ok(target.pathname.endsWith('/sendDocument'));
    const file = init.body.get('document');
    assert.equal(await file.text(), 'test data');
    writes++;
    if (receipt === 'missing-provider-id') {
      return Response.json({ok:true,result:{message_id:writes, document:{file_size:file.size}}});
    }
    // Fault injection at the provider boundary: force the already-admitted
    // internal call to omit its expected metadata writer. This is not claiming
    // that normal Pages request bindings change in the middle of a request.
    if (receipt === 'missing-metadata-callback') env.TELEGRAM_METADATA_MODE = 'off';
    return Response.json({ok:true,result:{message_id:writes,
      document:{file_id:tgId,file_size:file.size}}});
  });
  async function send(idempotencyKey, fields = {}, name = 'file.txt') {
    const body = new FormData();
    body.set('file', new File(['test data'], name, {type:'text/plain'}));
    body.set('storage', storage);
    body.set('folderPath', 'docs');
    for (const [key,value] of Object.entries(fields)) body.set(key,value);
    const request = new Request('https://example.test/api/v1/upload',{
      method:'POST', body, headers:{Authorization:'Bearer '+token,
        'CF-Connecting-IP':`203.0.113.${100+fixture}`, ...(idempotencyKey ? {'Idempotency-Key':idempotencyKey} : {})},
    });
    const pending = [];
    const context = {request,env,data:{},waitUntil(promise){pending.push(Promise.resolve(promise));}};
    context.next = () => uploadV1Middleware({...context,next:()=>upload(context)});
    const response = await uploadSiteMiddleware(context);
    await Promise.allSettled(pending);
    return {response,body:await response.json()};
  }
  const rows = () => migrated._db.prepare('SELECT * FROM files WHERE is_folder=0 ORDER BY kv_key').all();
  const idem = key => migrated._db.prepare('SELECT state,status FROM api_idempotency WHERE idem_key=?').get(key);
  const counts = () => ({writes,fileQueries,metadataReads:metadataReads.length,legacyShaReads:legacyShaReads.length,legacyWrites:legacyWrites.length});
  return {env,kv,db:migrated._db,tgId,send,rows,idem,counts};
}

test('operational v1 metadata-on receipts come from the committed writer, not a KV or D1 readback', async t => {
  for (const [storage,signed] of [['r2',false],['s3',false],['telegram',false],['telegram',true]]) {
    await t.test(`${storage} ${signed ? 'signed' : 'ordinary'}`,async t=>{
      const f = await authoritativeV1ReceiptFixture(t,storage,{signed});
      const result = await f.send('same-task');
      assert.equal(result.response.status,200,JSON.stringify(result.body));
      assert.equal(result.response.headers.get('Cache-Control'),'no-store');
      assert.equal(result.body.file.name,'file.txt');
      assert.equal(result.body.file.size,9);
      assert.equal(result.body.file.type,'text/plain');
      assert.equal(result.body.file.storage,storage);
      assert.equal(f.rows().length,1);
      assert.equal(f.rows()[0].kv_key,result.body.file.id);
      assert.equal(f.rows()[0].file_size,9);
      assert.equal(f.rows()[0].content_sha,createHash('sha256').update('test data').digest('hex'));
      assert.equal(result.body.links.delete,`https://example.test/api/v1/file/${encodeURIComponent(result.body.file.id)}`);
      if (signed) {
        const id=decodeURIComponent(new URL(result.body.links.download).pathname.slice('/file/'.length));
        const parsed=await parseSignedTelegramFileId(id,f.env);
        assert.equal(parsed.fileId,f.tgId);
        assert.equal(parsed.fileSize,9);
      }
      assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
      const replay=await f.send('same-task');
      assert.equal(replay.response.status,200);
      assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
      assert.deepEqual(replay.body,result.body);
      assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
    });
  }
});

test('v1 signed metadata-off keeps the unindexed signed-only receipt and exact replay', async t => {
  const f=await authoritativeV1ReceiptFixture(t,'telegram',{signed:true,metadata:'off'});
  const result=await f.send('signed-only');
  assert.equal(result.response.status,200);
  assert.equal(result.body.file.name,'file.txt');
  assert.equal(result.body.file.size,9);
  assert.equal(result.body.file.storage,'telegram');
  assert.equal(result.body.links.delete,null);
  assert.equal(result.body.links.download,`https://example.test/file/${encodeURIComponent(result.body.file.id)}`);
  assert.equal(result.body.links.share,`https://example.test/s/${encodeURIComponent(result.body.file.id)}`);
  const parsed=await parseSignedTelegramFileId(result.body.file.id,f.env);
  assert.equal(parsed.fileId,f.tgId);
  assert.equal(parsed.fileSize,9);
  assert.equal(f.rows().length,0);
  assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
  // A completed signed receipt remains valid even after an operator switches the
  // configuration to unsigned; a new upload must not manufacture an index.
  f.env.TELEGRAM_LINK_MODE='plain';
  const replay=await f.send('signed-only');
  assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
  assert.deepEqual(replay.body,result.body);
  assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
  const denied=await f.send('new-task');
  assert.equal(denied.response.status,409);
  assert.equal(denied.body.error.code,'TELEGRAM_METADATA_REQUIRED');
  assert.equal(f.counts().writes,1);
  assert.equal(f.idem('new-task'),undefined);
});

test('v1 legacy metadata-off and minimized-write flags still produce the signed-only receipt',async t=>{
  const f=await authoritativeV1ReceiptFixture(t,'telegram');
  delete f.env.TELEGRAM_METADATA_MODE;
  f.env.TELEGRAM_SKIP_METADATA='1';
  f.env.MINIMIZE_KV_WRITES='true';
  const result=await f.send('legacy-signed-only');
  assert.equal(result.response.status,200,JSON.stringify(result.body));
  assert.equal(result.body.links.delete,null);
  assert.equal((await parseSignedTelegramFileId(result.body.file.id,f.env)).fileId,f.tgId);
  assert.equal(f.rows().length,0);
  assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
});

test('v1 unsigned metadata-off refuses new sends without consulting old KV receipts or creating file rows', async t => {
  const f=await authoritativeV1ReceiptFixture(t,'telegram',{metadata:'off'});
  const oldKey=f.tgId+'.txt';
  const historical={fileName:'previous-name.txt',fileSize:9,storageType:'telegram',
    telegramFileId:f.tgId,folderPath:'docs',TimeStamp:Date.now()-1000};
  await f.kv.put(oldKey,'',{metadata:historical});
  const before=f.counts();
  for (const [key,fields] of [['ordinary',{}],['check-then-miss',{deduplicate:'true'}]]) {
    const denied=await f.send(key,fields);
    assert.equal(denied.response.status,409,JSON.stringify(denied.body));
    assert.equal(denied.response.headers.get('Cache-Control'),'no-store');
    assert.equal(denied.body.error.code,'TELEGRAM_METADATA_REQUIRED');
    assert.equal(f.idem(key),undefined,'no unused processing lease is left after pre-dispatch rejection');
    assert.equal(f.rows().length,0);
    assert.deepEqual(f.counts(),before);
  }
  assert.deepEqual(f.kv.entries.get(oldKey).metadata,historical,'legacy receipts are not purged or rewritten');
});

test('v1 unsigned metadata-off still returns an existing D1 dedup hit and prior task receipt', async t => {
  const f=await authoritativeV1ReceiptFixture(t,'telegram');
  const seed=await f.send('original',{},'previous-name.txt');
  assert.equal(seed.response.status,200);
  const saved=f.rows();
  f.env.TELEGRAM_METADATA_MODE='off';
  const before=f.counts();
  const replay=await f.send('original',{},'previous-name.txt');
  assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
  assert.deepEqual(replay.body,seed.body);
  const reused=await f.send('explicit-reuse',{deduplicate:'true'});
  assert.equal(reused.response.status,200);
  assert.equal(reused.body.deduplicated,true);
  assert.equal(reused.body.file.id,seed.body.file.id);
  assert.equal(reused.body.file.name,'previous-name.txt');
  const denied=await f.send('new-ordinary');
  assert.equal(denied.response.status,409);
  assert.equal(denied.body.error.code,'TELEGRAM_METADATA_REQUIRED');
  assert.deepEqual(f.rows(),saved);
  assert.deepEqual(f.counts(),before);
});

test('v1 previously completed protected task is replayed despite subsequent metadata-off configuration', async t => {
  const f=await authoritativeV1ReceiptFixture(t,'telegram');
  const share={slug:'local-protected-receipt',password:'fixture-pass'};
  const seed=await f.send('protected-past',share);
  assert.equal(seed.response.status,200,JSON.stringify(seed.body));
  f.env.TELEGRAM_METADATA_MODE='off';
  const before=f.counts();
  const replay=await f.send('protected-past',share);
  assert.equal(replay.response.status,200);
  assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
  assert.deepEqual(replay.body,seed.body);
  const denied=await f.send('protected-new',share);
  assert.equal(denied.response.status,409);
  assert.equal(denied.body.error.code,'SHARE_METADATA_UNAVAILABLE');
  assert.deepEqual(f.counts(),before);
  assert.equal(f.rows().length,1);
});

test('v1 successful provider response without expected metadata callback is not a success or blind retry', async t => {
  for (const failJournal of [false,true]) {
    await t.test(failJournal?'journal write unavailable':'unknown receipt journaled',async t=>{
      const f=await authoritativeV1ReceiptFixture(t,'telegram',{receipt:'missing-metadata-callback'});
      const oldKey=f.tgId+'.txt';
      await f.kv.put(oldKey,'',{metadata:{fileName:'previous-name.txt',fileSize:9,
        storageType:'telegram',folderPath:'docs',TimeStamp:Date.now()-1000}});
      if(failJournal) f.db.exec("CREATE TRIGGER fixture_reject_unknown BEFORE UPDATE ON api_idempotency WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'fixture receipt journal unavailable'); END");
      const before=f.counts();
      const result=await f.send('unknown-task');
      assert.equal(result.response.status,409,JSON.stringify(result.body));
      assert.equal(result.response.headers.get('Cache-Control'),'no-store');
      assert.equal(result.body.error.code,'UPLOAD_RESULT_UNKNOWN');
      assert.equal(result.body.error.retryable,false);
      assert.equal(f.rows().length,0,'a successfully sent object is not a confirmed D1 file');
      assert.deepEqual(f.counts(),{...before,writes:before.writes+1});
      assert.equal(f.idem('unknown-task')?.state,failJournal?'processing':'completed');
      if(!failJournal) assert.equal(f.idem('unknown-task').status,409);
      // Restore the otherwise legal configuration and immediately retry the
      // same task. No new provider send is made, including on journal failure.
      f.env.TELEGRAM_METADATA_MODE='on';
      const replay=await f.send('unknown-task');
      assert.equal(replay.response.status,409);
      if(failJournal) assert.equal(replay.body.error.code,'IDEMPOTENCY_IN_PROGRESS');
      else {
        assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
        assert.deepEqual(replay.body,result.body);
      }
      assert.deepEqual(f.counts(),{...before,writes:before.writes+1});
    });
  }
});

test('v1 genuine Telegram unknown result retains its existing replay contract',async t=>{
  const f=await authoritativeV1ReceiptFixture(t,'telegram',{receipt:'missing-provider-id'});
  const first=await f.send('provider-unknown');
  assert.equal(first.response.status,409);
  assert.equal(first.body.error.code,'TG_RESULT_UNKNOWN');
  assert.equal(f.idem('provider-unknown').state,'completed');
  assert.equal(f.idem('provider-unknown').status,409);
  const replay=await f.send('provider-unknown');
  assert.equal(replay.response.headers.get('Idempotency-Replayed'),'true');
  assert.deepEqual(replay.body,first.body);
  assert.equal(f.rows().length,0);
  assert.deepEqual(f.counts(),{writes:1,fileQueries:0,metadataReads:0,legacyShaReads:0,legacyWrites:0});
});

import './test-v1-idempotency-authority.mjs';


let ordinaryTelegramFixtureNumber = 0;
const ordinaryTelegramImage = Uint8Array.of(137,80,78,71,13,10,26,10,1,2,3,4);

// The public site's required bindings and real authenticated entry are used.
// All origin and provider bodies are synthetic, with no external fetch.
async function ordinaryTelegramEntryFixture(t,{mode='off',signed=false,bytes=ordinaryTelegramImage}={}) {
  const [{onRequest:site},{onRequest:v1},{onRequestPost:importImage},{createApiToken},{parseSignedTelegramFileId:parseSigned}] =
    await Promise.all([import('../functions/_middleware.js'),import('../functions/api/v1/_middleware.js'),
      import('../functions/api/v1/import.js'),import('../functions/utils/api-token.js'),import('../functions/utils/telegram.js')]);
  const m=makeMigratedEnv();
  t.after(()=>m._db.close());
  const n=++ordinaryTelegramFixtureNumber, marker='ordinary-tg-mode-'+n, kv=makeKv();
  const get=kv.get.bind(kv),put=kv.put.bind(kv);
  const fileWrites=[];
  kv.get=(key,options)=>get(key,options==='json'?{type:'json'}:options);
  kv.put=async(key,value,options)=>{
    if(options?.metadata?.storageType||key.startsWith('sha_dup:'))fileWrites.push(key);
    return put(key,value,options);
  };
  m._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES(1,?,?)').run(marker,Date.now());
  await kv.put('config:d1-authority',JSON.stringify({databaseId:marker,activatedAt:Date.now()}));
  const observed={telegram:0,r2:0,s3:0,origins:0,readBytes:0,cancels:0,rawReadBytes:0};
  const tgId='ordinary-tg-mode-file-'+n;
  const env={...m,img_url:kv,KV_LEGACY_WRITE:'false',BASIC_USER:'local-admin',BASIC_PASS:'fixture',
    TG_BOT_TOKEN:'fixture',TG_CHAT_ID:'fixture',CUSTOM_BOT_API_URL:'https://telegram.example',TG_UPLOAD_NOTIFY:'false',
    FILE_URL_SECRET:'fixture-only-link-secret',TELEGRAM_METADATA_MODE:mode,TELEGRAM_LINK_MODE:signed?'signed':'plain',
    R2_BUCKET:{async put(key,body){
      assert.deepEqual(new Uint8Array(await new Response(body).arrayBuffer()),bytes);observed.r2++;
    }},
    S3_ENDPOINT:'https://s3.example',S3_BUCKET:'fixture',S3_REGION:'us-east-1',
    S3_ACCESS_KEY_ID:'fixture-id',S3_SECRET_ACCESS_KEY:'fixture-secret'};
  const {token}=await createApiToken({name:'ordinary local import fixture',scopes:['upload'],
    policies:{folderPrefix:'docs',allowedStorages:['telegram','r2','s3']}},env);
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const host=new URL(url).hostname;
    if(host==='origin.example'){
      observed.origins++;
      let offset=0;
      return new Response(new ReadableStream({
        pull(controller){
          if(offset===bytes.length){controller.close();return;}
          const part=bytes.subarray(offset,offset+512*1024);
          offset+=part.length;observed.readBytes+=part.length;controller.enqueue(part);
        },
        cancel(){observed.cancels++;}
      },{highWaterMark:0}),{headers:{'Content-Type':'image/png','Content-Length':String(bytes.length)}});
    }
    if(host==='s3.example'){
      assert.equal(init.method,'PUT');
      assert.equal(await new Response(init.body).arrayBuffer().then(x=>createHash('sha256').update(Buffer.from(x)).digest('hex')),
        createHash('sha256').update(bytes).digest('hex'));
      observed.s3++;
      return new Response(null,{headers:{'x-amz-version-id':'ordinary-fixture-version'}});
    }
    assert.equal(host,'telegram.example');
    assert.ok(String(url).endsWith('/sendDocument'));
    const form=init.body instanceof FormData?init.body:await new Response(init.body,{headers:init.headers}).formData();
    const file=form.get('document');
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()),bytes);
    observed.telegram++;
    return Response.json({ok:true,result:{message_id:observed.telegram,document:{file_id:tgId,file_size:bytes.length}}});
  });
  async function send(route,{fields={},progress=false,raw=false}={}){
    const headers={Authorization:route==='import'?'Bearer '+token:'Basic '+btoa('local-admin:fixture'),
      'CF-Connecting-IP':`203.0.113.${50+n}`,Accept:progress?'application/x-ndjson':'application/json'};
    const path={direct:'/upload',mirror:'/api/upload-from-url',import:'/api/v1/import'}[route];
    let body, duplex;
    if(raw){
      assert.equal(route,'direct');
      headers['Content-Type']='application/octet-stream';
      headers['Content-Length']=String(bytes.length);
      headers['X-Telegram-File']=encodeURIComponent(JSON.stringify({
        name:'photo.png',size:bytes.length,type:'image/png',fields:{folderPath:'docs'},
      }));
      let sent=false;
      body=new ReadableStream({pull(controller){
        if(sent){controller.close();return;}sent=true;
        observed.rawReadBytes+=bytes.length;controller.enqueue(bytes);
      }},{highWaterMark:0});
      duplex='half';
    }else if(route==='direct'){
      body=new FormData();body.set('file',new File([bytes],'photo.png',{type:'image/png'}));
      body.set('storageMode','telegram');body.set('folderPath','docs');
      for(const [key,value] of Object.entries(fields))body.set(key,value);
    }else{
      headers['Content-Type']='application/json';
      body=JSON.stringify({url:'https://origin.example/photo.png',storage:'telegram',storageMode:'telegram',folderPath:'docs',...fields});
    }
    const request=new Request('https://example.test'+path,{method:'POST',headers,body,...(duplex?{duplex}:{})});
    const pending=[],ctx={request,env,data:{},waitUntil(p){pending.push(Promise.resolve(p));}};
    const handler={direct:directUpload,mirror,import:importImage}[route];
    ctx.next=route==='import'?()=>v1({...ctx,next:()=>handler(ctx)}):()=>handler(ctx);
    const response=await site(ctx);
    const data=progress?(await response.text()).trim().split('\n').map(line=>JSON.parse(line)):await response.json();
    await Promise.allSettled(pending);
    return {response,data};
  }
  return {env,send,parseSigned,tgId,observed,fileWrites,
    rows:()=>m._db.prepare('SELECT * FROM files WHERE is_folder=0 ORDER BY kv_key').all()};
}

test('ordinary Telegram entries require a usable file-reference mode before a new provider send',async t=>{
  for(const route of ['direct','mirror','import']){
    await t.test(route,async t=>{
      for(const mode of ['on','off-unsigned','off-signed']) await t.test(mode,async t=>{
        const f=await ordinaryTelegramEntryFixture(t,{mode:mode==='on'?'on':'off',signed:mode==='off-signed'});
        const result=await f.send(route);
        if(mode==='off-unsigned'){
          assert.equal(result.response.status,409,JSON.stringify(result.data));
          assert.equal(result.response.headers.get('Cache-Control'),'no-store');
          const err=result.data.error;
          assert.equal(typeof err==='object'?err.code:result.data.code,'TELEGRAM_METADATA_REQUIRED');
          assert.equal(f.observed.telegram,0);
          assert.equal(f.rows().length,0);
          assert.equal(f.fileWrites.length,0);
          if(route==='mirror'){
            assert.equal(f.observed.origins,1);
            assert.equal(f.observed.readBytes,0);
            assert.equal(f.observed.cancels,1);
          }
        }else{
          assert.equal(result.response.status,route==='import'?201:200,JSON.stringify(result.data));
          assert.equal(f.observed.telegram,1);
          const src=result.data[0]?.src||result.data.data.links.download;
          const directId=decodeURIComponent(new URL(src,'https://example.test').pathname.slice('/file/'.length));
          if(mode==='off-signed'){
            assert.equal((await f.parseSigned(directId,f.env)).fileId,f.tgId);
            assert.equal(f.rows().length,0);
            assert.equal(f.fileWrites.length,0);
          }else{
            assert.equal(directId,f.tgId+'.png');
            assert.equal(f.rows().length,1);
            assert.equal(f.rows()[0].kv_key,directId);
            assert.equal(f.rows()[0].file_size,ordinaryTelegramImage.length);
          }
        }
      });
    });
  }
});

test('raw direct Telegram configuration error does not consume the body or fall back to another send',async t=>{
  const {installFixedLengthStream}=await import('./test-utils.mjs');
  const original=globalThis.FixedLengthStream;
  installFixedLengthStream();
  t.after(()=>{if(original)globalThis.FixedLengthStream=original;else delete globalThis.FixedLengthStream;});
  const f=await ordinaryTelegramEntryFixture(t);
  // Only the configuration gate is in scope; no provider send or stream pump
  // is allowed. The normal raw descriptor and declared length are supplied.
  const result=await f.send('direct',{raw:true});
  assert.equal(result.response.status,409);
  assert.equal(result.data.code,'TELEGRAM_METADATA_REQUIRED');
  assert.equal(f.observed.rawReadBytes,0);
  assert.equal(f.observed.telegram,0);
  assert.equal(f.rows().length,0);
});

test('URL mirror auto selected Telegram refusal keeps the terminal NDJSON result and cancels source',async t=>{
  const f=await ordinaryTelegramEntryFixture(t);
  const result=await f.send('mirror',{fields:{storageMode:'auto'},progress:true});
  assert.equal(result.response.status,200,'the progress stream retains its outer HTTP contract');
  assert.match(result.response.headers.get('Cache-Control'),/no-store/);
  const terminal=result.data.at(-1);
  assert.equal(terminal.type,'result');
  assert.equal(terminal.status,409);
  assert.equal(terminal.data.code,'TELEGRAM_METADATA_REQUIRED');
  assert.equal(terminal.data.retryable,false);
  assert.equal(f.observed.readBytes,0);
  assert.equal(f.observed.cancels,1);
  assert.equal(f.observed.telegram,0);
  assert.equal(f.rows().length,0);
});

test('Telegram configuration is not applied to the actual R2 or S3 target selected by the ordinary route',async t=>{
  for(const [route,fields,target] of [
    ['direct',{storageMode:'r2'},'r2'],
    ['mirror',{storageMode:'auto',smartLargeMode:'r2',smartThreshold:1},'r2'],
    ['import',{storage:'s3'},'s3'],
  ]) await t.test(`${route} -> ${target}`,async t=>{
    const f=await ordinaryTelegramEntryFixture(t);
    const result=await f.send(route,{fields});
    assert.equal(result.response.status,route==='import'?201:200,JSON.stringify(result.data));
    assert.equal(f.observed.telegram,0);
    assert.equal(f.observed[target],1);
    assert.equal(f.rows().length,1);
    assert.equal(f.rows()[0].storage,target);
    assert.equal(f.rows()[0].file_size,ordinaryTelegramImage.length);
  });
  await t.test('explicit oversized Telegram mirror with configured S3 overflow',async t=>{
    const bytes=new Uint8Array(21*MB);
    bytes.set(ordinaryTelegramImage);bytes[bytes.length-1]=23;
    const f=await ordinaryTelegramEntryFixture(t,{bytes});
    const result=await f.send('mirror',{fields:{storageMode:'telegram',overflowFallback:true,overflowFallbackMode:'s3'}});
    assert.equal(result.response.status,200,JSON.stringify(result.data));
    assert.equal(f.observed.telegram,0);
    assert.equal(f.observed.s3,1);
    assert.equal(f.observed.readBytes,bytes.length);
    assert.equal(f.rows()[0].storage,'s3');
    assert.equal(f.rows()[0].file_size,bytes.length);
  });
});

test('v1 import explicit existing D1 content hit is preserved before unsigned metadata-off new-send rejection',async t=>{
  const f=await ordinaryTelegramEntryFixture(t,{mode:'on'});
  const seed=await f.send('import',{fields:{deduplicate:true}});
  assert.equal(seed.response.status,201,JSON.stringify(seed.data));
  const saved=f.rows();
  f.env.TELEGRAM_METADATA_MODE='off';
  const hit=await f.send('import',{fields:{deduplicate:true}});
  assert.equal(hit.response.status,200,JSON.stringify(hit.data));
  assert.equal(hit.data.data.deduplicated,true);
  assert.equal(hit.data.data.links.download,seed.data.data.links.download);
  const denied=await f.send('import');
  assert.equal(denied.response.status,409);
  assert.equal(denied.data.error.code,'TELEGRAM_METADATA_REQUIRED');
  assert.equal(f.observed.telegram,1);
  assert.deepEqual(f.rows(),saved);
});

import './test-upload-publication-authority.mjs';
