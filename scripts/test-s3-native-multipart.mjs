import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { installFixedLengthStream, makeMigratedEnv } from './test-utils.mjs';
import { getUploadLimits } from '../functions/utils/upload-capabilities.js';
import { advanceD1Upgrade } from '../functions/utils/d1-upgrade.js';
import { requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { onRequest as download } from '../functions/file/[[path]].js';
import { getRecordWithKey } from '../functions/utils/file-record.js';
import { onRequestPost as init, onRequestGet as status } from '../functions/api/chunked-upload/init.js';
import { onRequestPost as chunk } from '../functions/api/chunked-upload/chunk.js';
import { onRequestPost as complete } from '../functions/api/chunked-upload/complete.js';
import { onRequestPost as abort } from '../functions/api/chunked-upload/abort.js';
import { onRequest as manageGate } from '../functions/api/manage/_middleware.js';
import { onRequestGet as adminUploadOptions } from '../functions/api/manage/upload/[operation].js';
import { onRequestGet as authCheck } from '../functions/api/auth/check.js';
import { onRequest as saveShare } from '../functions/api/manage/share/[id].js';

installFixedLengthStream();
const origin = 'https://kvault-startup-fixture.invalid';
const provider = 'https://s3-fixture.invalid';
const fileId = 'sha256-sample-v1-' + '1'.repeat(64);
const MB = 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const basic = user => 'Basic ' + btoa(user + ':fixture-auth');
const safeXML = text => text.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
const xml = (name, payload, status = 200) => new Response(
  `<?xml version="1.0" encoding="UTF-8"?> <${name} xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${payload}</${name}>`,
  { status, headers: { 'content-type': 'application/xml' } }
);
const failure = (code, status) => xml('Error', '<Code>' + code + '</Code>', status);
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());

function verifySignature(url, { headers, method }) {
  const scheme = headers.Authorization.match(/^AWS4-HMAC-SHA256 Credential=fixture-id\/([^ ]+), SignedHeaders=([^ ]+), Signature=([a-f0-9]{64})$/);
  assert.ok(scheme, 'fixture authorization header and scope must be present');
  const [, scope, signed, signature] = scheme;
  const canonicalQuery = [...url.searchParams.entries()].map(([name, value]) => encode(name) + '=' + encode(value)).sort().join('&');
  const canonicalHeaders = signed.split(';').map(name => name + ':' + headers[name] + '\n').join('');
  const canonical = [method, url.pathname, canonicalQuery, canonicalHeaders, signed, headers['x-amz-content-sha256']].join('\n');
  const { 0: date, 1: region, 2: service, 3: terminator } = scope.split('/');
  assert.equal(region, 'us-east-1');
  assert.equal(service, 's3');
  assert.equal(terminator, 'aws4_request');
  const signingKey = [date, region, service, terminator].reduce(
    (key, value) => createHmac('sha256', key).update(value).digest(), 'AWS4fixture-secret'
  );
  const sign = ['AWS4-HMAC-SHA256', headers['x-amz-date'], scope, hash(canonical)].join('\n');
  assert.equal(createHmac('sha256', signingKey).update(sign).digest('hex'), signature);
}

function mockKV() {
  const entries = new Map(), puts = [];
  return {
    entries, puts, rejectNext: null, rejectNextRead: null,
    async put(key, value, options) {
      if (this.rejectNext?.(key)) { this.rejectNext = null; throw new Error('fixture write interrupted'); }
      puts.push({ key, bytes: value instanceof ArrayBuffer ? value.byteLength : 0 });
      entries.set(key, { value, metadata: options?.metadata });
    },
    async delete(key) { entries.delete(key); },
    async get(key, options) {
      if (this.rejectNextRead?.(key)) { this.rejectNextRead = null; throw new Error('fixture read unavailable'); }
      const value = entries.get(key)?.value ?? null;
      return value !== null && (options === 'json' || options?.type === 'json') ? JSON.parse(value) : value;
    },
    async getWithMetadata(key) { return entries.get(key) || { value: null, metadata: null }; },
    async list({prefix = ''} = {}) {
      return { list_complete: true, keys: [...entries].filter(([key]) => key.startsWith(prefix))
        .map(([name, value]) => ({ name, metadata: value.metadata })) };
    },
  };
}

function emulateS3(t) {
  const sessions = new Map(), objects = new Map(), calls = [];
  let sequence = 0;
  const state = { sessions, objects, calls, completeFault: null, omitUploadMarker: false, pagination: true,
    firstBodyAt: null, providerBytes: 0 };
  t.mock.method(globalThis, 'fetch', async (uri, opts) => {
    const url = new URL(uri);
    assert.equal(url.origin, provider, 'fixture forbids outbound network');
    const wireKey = url.pathname.match(/^\/(?:storage-api\/)?fixture-bucket\/(.+)$/)?.[1], q = url.searchParams;
    const key = wireKey && decodeURIComponent(wireKey);
    assert.ok(key, 'fixture expects canonical-path provider namespace');
    const { method, headers, body } = opts;
    calls.push({ method, key, wireKey, q, headers });
    if (q.size || method === 'HEAD') {
      assert.equal(opts.redirect, 'manual');
      verifySignature(url, opts);
    }
    const sessionId = q.get('uploadId'), task = sessions.get(sessionId), object = objects.get(key);
    if (method === 'POST' && q.has('uploads')) {
      const id = 'fixture+/=' + ++sequence;
      sessions.set(id, { key, marker: headers['x-amz-meta-kvault-upload-id'], parts: new Map() });
      return xml('InitiateMultipartUploadResult', `<Bucket>fixture-bucket</Bucket><Key>${key}</Key><UploadId>${id}</UploadId>`);
    }
    if (method === 'HEAD') {
      if (!object) return new Response(null, { status: 404 });
      return new Response(null, { headers: {
        'content-length': String(object.bytes.length), etag: object.etag, 'x-amz-version-id':'fixture-version',
        ...(state.omitUploadMarker ? {} : { 'x-amz-meta-kvault-upload-id': object.marker }),
      } });
    }
    if (method === 'GET' && headers.range) {
      assert.equal(headers['if-match'], object.etag);
      assert.equal(q.get('versionId'), 'fixture-version');
      const [, start, end] = headers.range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
      return new Response(object.bytes.subarray(start, end + 1), { status: 206, headers: {
        'content-range': `bytes ${start}-${end}/${object.bytes.length}`, 'content-length': String(end - start + 1),
      } });
    }
    if (method === 'GET' && !q.size) {
      verifySignature(url, opts);
      return object ? new Response(object.bytes, { headers: { 'content-length': String(object.bytes.length) } })
        : new Response(null, { status: 404 });
    }
    if (method === 'PUT' && !q.size) {
      state.firstBodyAt ??= performance.now();
      const bytes = Buffer.from(body);
      assert.equal(headers['x-amz-content-sha256'], hash(bytes));
      state.providerBytes += bytes.length;
      objects.set(key, { bytes, marker: null, etag: '"legacy-etag"' });
      return new Response(null, { headers: { etag: '"legacy-etag"' } });
    }
    if (!task) return failure('NoSuchUpload', 404);
    assert.equal(task.key, key);
    if (method === 'PUT') {
      assert.ok(body instanceof ReadableStream, 'proxy must not prebuffer part');
      const parts = [];
      for await (const block of body) {
        state.firstBodyAt ??= performance.now();
        parts.push(Buffer.from(block));
      }
      const bytes = Buffer.concat(parts);
      assert.equal(Number(headers['content-length']), bytes.length);
      if (headers['x-amz-content-sha256'] !== hash(bytes)) return failure('XAmzContentSHA256Mismatch', 400);
      const partNumber = Number(q.get('partNumber')), etag = '"' + hash(bytes).slice(0, 32) + '"';
      state.providerBytes += bytes.length;
      task.parts.set(partNumber, { bytes, etag });
      return new Response(null, { headers: { etag } });
    }
    if (method === 'GET') {
      const cutoff = Number(q.get('part-number-marker'));
      const all = [...task.parts].sort(([a],[b]) => a - b).filter(([n]) => n > cutoff);
      const size = state.pagination ? 1 : all.length;
      const page = all.slice(0, size), truncated = all.length > size;
      const parts = page.map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><Size>${p.size ?? p.bytes.length}</Size><ETag>${safeXML(p.etag)}</ETag></Part>`).join('');
      return xml('ListPartsResult', `<Bucket>fixture-bucket</Bucket><Key>${key}</Key><UploadId>${sessionId}</UploadId>` +
        `<IsTruncated>${truncated}</IsTruncated>` + (truncated ? `<NextPartNumberMarker>${page.at(-1)[0]}</NextPartNumberMarker>` : '') + parts);
    }
    if (method === 'POST') {
      if (state.completeFault === 'HTTP200Error') {
        // AWS may already have sent status 200 and keep-alive whitespace.
        return failure('InternalError', 200);
      }
      const expected = [...task.parts].sort(([a],[b]) => a - b);
      const selected = [...body.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)];
      assert.deepEqual(selected.map(match => [Number(match[1]), match[2]]),
        expected.map(([number, part]) => [number, safeXML(part.etag)]));
      const bytes = Buffer.concat(expected.map(([, part]) => part.bytes));
      const etag = '"fixture-composite"';
      objects.set(key, { bytes, marker: task.marker, etag });
      sessions.delete(sessionId);
      if (state.completeFault === 'lost') throw new TypeError('fixture lost the Complete response after publication');
      const completed = xml('CompleteMultipartUploadResult', `<Bucket>fixture-bucket</Bucket><Key>${key}</Key><ETag>${safeXML(etag)}</ETag>`);
      completed.headers.set('x-amz-version-id', 'fixture-version');
      return completed;
    }
    assert.equal(method, 'DELETE');
    sessions.delete(sessionId);
    return new Response(null, { status: 204 });
  });
  return state;
}

function setup(t, { native = true, d1 = false } = {}) {
  const image = mockKV();
  const env = {
    BASIC_USER: 'fixture-owner', BASIC_PASS: 'fixture-auth', img_url: image,
    S3_ENDPOINT: provider, S3_BUCKET: 'fixture-bucket', S3_ACCESS_KEY_ID: 'fixture-id',
    S3_SECRET_ACCESS_KEY: 'fixture-secret', S3_NATIVE_MULTIPART: String(native),
    ...(d1 ? makeMigratedEnv() : {}),
  };
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  return { env, image, remote: emulateS3(t) };
}

// Ordinary D1 fixtures use the real empty-database takeover procedure.
async function readyD1(env) {
  let result = await advanceD1Upgrade(env, 'start');
  for (let i = 0; i < 5 && result.phase === 'checking'; i++) {
    result = await advanceD1Upgrade(env, 'continue');
  }
  assert.equal(result.phase, 'ready', JSON.stringify(result));
  await requireOperationalD1(env);
}

const partSize = 5 * MB;
const fileName = 'fixture.pdf';
function payload(parts, overrides = {}) {
  return { uploadProtocol: 2, fileName, fileType:'application/pdf', fileSize: parts.reduce((sum, part) => sum + part.length, 0),
    totalChunks: parts.length, chunkSize: partSize, storageMode: 's3', folderPath: 'documents',
    fileId, ...overrides };
}
const post = (fn, env, body, user = env.BASIC_USER) => fn({ env, request: new Request(origin + '/api/chunked-upload/action', {
  method: 'POST', headers: { authorization: basic(user), 'content-type':'application/json' }, body: JSON.stringify(body),
}) });
const stateRequest = (env, id) => status({ env, request: new Request(origin + '/api/chunked-upload/init?uploadId=' + id,
  { headers: { authorization: basic(env.BASIC_USER) } }) });
const sending = (env, id, index, bytes, opts = {}) => {
  const headers = new Headers({ authorization: basic(opts.user ?? env.BASIC_USER), 'content-type': 'application/octet-stream',
    'content-length': opts.length ?? bytes.length, 'x-chunk-sha256': opts.sha256 ?? hash(bytes) });
  const body = opts.body ?? bytes;
  const req = new Request(origin + '/api/chunked-upload/chunk?' + new URLSearchParams({ uploadId: id, chunkIndex: index }), {
    method: 'POST', headers, body, duplex: 'half',
  });
  if (opts.forbidBuffer) req.arrayBuffer = () => assert.fail('route must not buffer streamed part bytes');
  return chunk({ env, request: req });
};
const standardParts = () => [Buffer.alloc(partSize, 13), Buffer.alloc(97, 31)];
const finish = (env, id, parts) => post(complete, env, { uploadId: id, partChecksums: parts.map(hash) });
async function begin(env, parts, overrides) {
  const response = await post(init, env, payload(parts, overrides));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
async function upload(env, id, parts) {
  for (const [i, bytes] of parts.entries()) {
    const response = await sending(env, id, i, bytes, { forbidBuffer: id.startsWith('53') && id.length === 34 });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.sha256, hash(bytes));
  }
}

test('existing owner browser routes stream parts, resume from paginated provider receipts, and publish one ordinary protected-storage record', async t => {
  const { env, image, remote } = setup(t, { d1: true });
  t.after(() => env._db.close());
  await readyD1(env);
  const parts = standardParts();
  const shareOptions = { slug: 'native-fixture', password: 'fixture-password', expiresIn: 600 };
  const initial = await begin(env, parts, { shareOptions });
  assert.match(initial.uploadId, /^53[a-f0-9]{32}$/);
  assert.equal(initial.chunkBackend, 's3-native');
  assert.ok(!JSON.stringify(initial).includes('fixture+/='));
  assert.ok(!image.entries.has('upload:' + initial.uploadId), 'old build must not see a native task');
  assert.equal((await sending(env, initial.uploadId, 0, parts[0], { user: 'other' })).status, 401);
  assert.equal((await sending({ ...env, BASIC_USER:'different-owner' }, initial.uploadId, 0, parts[0])).status, 403);
  const beforeMismatch = remote.calls.length;
  assert.equal((await sending({ ...env, S3_BUCKET:'other-bucket' }, initial.uploadId, 0, parts[0])).status, 503);
  assert.equal(remote.calls.length, beforeMismatch, 'changed provider cannot receive a part');
  await upload(env, initial.uploadId, parts);
  const query = await (await stateRequest(env, initial.uploadId)).json();
  assert.deepEqual(query.uploadedChunks, [0, 1]);
  assert.equal(query.parts[1].sha256, hash(parts[1]));
  assert.ok(remote.calls.some(call => call.q.get('part-number-marker') === '1'));
  const resumed = await (await post(init, { ...env, S3_NATIVE_MULTIPART: 'false' }, payload(parts, {
    uploadId: initial.uploadId,
  }))).json();
  assert.equal(resumed.chunkBackend, 's3-native', 'disable flag affects new tasks, not in-flight native task');
  assert.deepEqual(resumed.partChecksums, { 0: hash(parts[0]), 1: hash(parts[1]) });
  const response = await finish(env, initial.uploadId, parts);
  const done = await response.json();
  assert.equal(response.status, 200, JSON.stringify(done));
  assert.match(done.src, /^\/file\/s3:documents\/s3_53[0-9a-f]{32}\.pdf$/);
  const stored = (await getRecordWithKey(env, done.src.slice('/file/'.length), { fresh: true })).record?.metadata;
  assert.ok(stored?.sharePasswordHash);
  assert.ok(stored.shareExpiresAt > Date.now());
  assert.ok(!JSON.stringify(stored).includes('fixture-password'));
  const [object] = [...remote.objects.values()];
  assert.equal(hash(object.bytes), hash(Buffer.concat(parts)));
  assert.ok(!image.puts.some(write => write.key.startsWith('chunk:')));
  const calls = remote.calls.length;
  assert.deepEqual(await (await finish(env, initial.uploadId, parts)).json(), done);
  const reload = await begin(env, parts, { uploadId: initial.uploadId, shareOptions });
  assert.equal(reload.completed, true, 'older S3 browser does not send recoverCompleted');
  assert.deepEqual(reload.result, done);
  assert.match(reload.completionSha256, /^[a-f0-9]{64}$/);
  assert.equal(done.sharePath, '/s/native-fixture');
  assert.equal((await post(init, env, payload(parts, { shareOptions }))).status, 409);
  assert.equal((await post(init, { ...env, BASIC_USER: 'different-owner' },
    payload(parts, { uploadId: initial.uploadId, shareOptions }))).status, 409);
  assert.equal(remote.calls.length, calls, 'lost browser reply replays durable receipt');
  assert.equal((await finish(env, initial.uploadId, [Buffer.alloc(partSize, 9), parts[1]])).status, 409);
  assert.equal((await post(abort, env, { uploadId: initial.uploadId })).status, 200);
  assert.equal(remote.objects.size, 1);
});

test('length or signed body digest mismatch never creates a part receipt; stale remote size/ETag never completes', async t => {
  const { env, remote } = setup(t);
  const parts = standardParts(), { uploadId } = await begin(env, parts);
  assert.equal((await sending(env, uploadId, 0, parts[0], { length: parts[0].length + 1 })).status, 400);
  assert.equal((await sending(env, uploadId, 0, parts[0], { length: parts[0].length, body: parts[1] })).status, 400);
  assert.equal((await sending(env, uploadId, 0, parts[0], { sha256: '2'.repeat(64) })).status, 400);
  assert.deepEqual((await (await stateRequest(env, uploadId)).json()).parts, []);
  await upload(env, uploadId, parts);
  const [task] = [...remote.sessions.values()];
  task.parts.get(2).size = 9;
  const wrongSize = await finish(env, uploadId, parts);
  assert.equal(wrongSize.status, 409);
  const sizeResult = await wrongSize.json();
  assert.equal(sizeResult.code, 'CHUNKS_INCOMPLETE');
  assert.deepEqual(sizeResult.missingChunks, [1]);
  delete task.parts.get(2).size;
  task.parts.get(1).etag = '"stale-etag"';
  const wrongETag = await finish(env, uploadId, parts);
  assert.equal(wrongETag.status, 409);
  const etagResult = await wrongETag.json();
  assert.equal(etagResult.code, 'CHUNKS_INCOMPLETE');
  assert.deepEqual(etagResult.missingChunks, [0]);
  assert.deepEqual((await (await stateRequest(env, uploadId)).json()).uploadedChunks, [1]);
  assert.equal(remote.calls.filter(call => call.method === 'POST' && call.q.has('uploadId')).length, 0);
});

for (const outage of ['KV read', 'mixed D1/KV read', 'D1 read', 'failed D1 result']) {
  test(`native S3 receipt outage (${outage}) retries the same task instead of reporting missing parts`, async t => {
    const { env, image, remote } = setup(t, { d1: outage !== 'KV read' });
    if (env._db) t.after(() => env._db.close());
    const mixed = outage === 'mixed D1/KV read';
    if (env._db && !mixed) await readyD1(env);
    // The mixed case models a historical optional-D1 contract, not an
    // admitted ordinary production init today. Start that explicitly new
    // contract in the old fixture, then test its unchanged known-ID receipts.
    const parts = standardParts(), { uploadId } = await begin(env, parts, mixed ? { resume: false } : undefined);
    if (mixed) {
      // Optional D1: one interrupted receipt write really falls back to KV.
      env._db.exec("CREATE TEMP TRIGGER miss_receipt BEFORE INSERT ON upload_parts WHEN NEW.chunk_index=1 BEGIN SELECT RAISE(ABORT,'fixture'); END");
    }
    await upload(env, uploadId, parts);
    if (mixed) {
      assert.equal(env._db.prepare('SELECT count(*) AS n FROM upload_parts WHERE upload_id=?').get(uploadId).n, 1);
      assert.ok(image.entries.has(`part-state:${uploadId}:1`));
    }
    const uploadedBytes = remote.providerBytes;
    let offline = true;
    if (outage === 'KV read' || mixed) {
      const get = image.get.bind(image);
      t.mock.method(image, 'get', (key, options) => {
        if (offline && [key].flat().some(k => k.startsWith(`part-state:${uploadId}:`))) {
          throw new Error('fixture: part receipts temporarily unavailable');
        }
        return get(key, options);
      });
    } else {
      const prepare = env.DB.prepare.bind(env.DB);
      t.mock.method(env.DB, 'prepare', sql => {
        if (offline && /SELECT part_number, etag, size, sha256\s+FROM upload_parts/.test(sql)) {
          return { bind: () => ({ all: async () => {
            if (outage === 'D1 read') throw new Error('fixture: part receipts temporarily unavailable');
            return { success: false, results: [] };
          } }) };
        }
        return prepare(sql);
      });
    }

    // The storage backend has acknowledged all bytes. A receipt read outage is
    // not evidence that either piece is absent; never instruct the client to repair.
    const observed = [];
    for (const res of [
      await stateRequest(env, uploadId),
      await post(init, env, payload(parts, { uploadId })),
      await finish(env, uploadId, parts),
    ]) {
      const data = await res.json();
      observed.push([res.status, data.code, data.retryable, data.uploadedChunks, data.missingChunks]);
    }
    assert.deepEqual(observed, [
      [503, 'S3_RESUME_RETRY', true, undefined, undefined],
      [503, 'S3_RESUME_RETRY', true, undefined, undefined],
      [503, 'S3_COMPLETE_RETRY', true, undefined, undefined],
    ]);
    assert.equal(remote.objects.size, 0);
    assert.equal(remote.sessions.size, 1);

    offline = false;
    const recovered = await (await stateRequest(env, uploadId)).json();
    assert.deepEqual(recovered.uploadedChunks, [0, 1]);
    assert.equal((await finish(env, uploadId, parts)).status, 200);
    assert.equal(remote.objects.size, 1);
    assert.equal(remote.providerBytes, uploadedBytes, 'recovery does not resend acknowledged bytes');
    assert.deepEqual([...remote.objects.values()][0].bytes, Buffer.concat(parts));
    assert.equal(remote.calls.filter(call => call.method === 'PUT').length, 2);
    assert.equal(remote.calls.filter(call => call.method === 'POST' && call.q.has('uploadId')).length, 1);
    assert.ok(!remote.calls.some(call => call.method === 'DELETE'));
  });
}

test('HTTP 200 embedded S3 Error does not publish, delete or discard the resumable task', async t => {
  const { env, image, remote } = setup(t);
  const parts = standardParts(), { uploadId } = await begin(env, parts);
  await upload(env, uploadId, parts);
  remote.completeFault = 'HTTP200Error';
  const retry = await finish(env, uploadId, parts);
  assert.equal(retry.status, 503);
  assert.equal((await retry.json()).code, 'S3_COMPLETE_RETRY');
  assert.equal(remote.objects.size, 0);
  assert.equal(remote.sessions.size, 1);
  assert.ok(image.entries.has('s3-native-upload:' + uploadId));
  assert.ok(!remote.calls.some(call => call.method === 'DELETE'));
});

test('lost Complete and failed metadata/snapshot reconcile signed ranges without resending body, publishing wrong bytes or deleting', async t => {
  const { env, image, remote } = setup(t);
  const parts = standardParts(), { uploadId } = await begin(env, parts);
  await upload(env, uploadId, parts);
  remote.completeFault = 'lost';
  image.rejectNext = key => key.startsWith('s3:');
  const failure = await finish(env, uploadId, parts);
  assert.equal(failure.status, 500);
  assert.equal((await failure.json()).code, 'METADATA_WRITE_FAILED');
  assert.equal(remote.objects.size, 1);
  assert.ok(image.entries.has('s3-native-upload:' + uploadId));
  remote.omitUploadMarker = true;
  const markerConflict = await finish(env, uploadId, parts);
  assert.equal(markerConflict.status, 409);
  assert.equal((await markerConflict.json()).code, 'S3_COMPLETE_CONFLICT');
  remote.omitUploadMarker = false;
  const [object] = [...remote.objects.values()];
  object.bytes[3] ^= 1;
  const byteConflict = await finish(env, uploadId, parts);
  assert.equal(byteConflict.status, 409);
  assert.equal((await byteConflict.json()).code, 'S3_COMPLETE_CONFLICT');
  object.bytes[3] ^= 1;
  image.rejectNext = key => key.startsWith('upload-done:');
  assert.equal((await finish(env, uploadId, parts)).status, 503);
  const key = [...image.entries.keys()].find(key => key.startsWith('s3:'));
  const entry = image.entries.get(key);
  entry.value = JSON.stringify({ ...JSON.parse(entry.value), liked: true });
  const done = await finish(env, uploadId, parts);
  assert.equal(done.status, 200, JSON.stringify(await done.clone().json()));
  assert.equal(JSON.parse(image.entries.get(key).value).liked, true, 'native retry must not overwrite committed metadata');
  assert.equal(remote.calls.filter(call => call.method === 'PUT').length, 2);
  assert.ok(remote.calls.filter(call => call.method === 'GET' && call.headers.range).length >= 4);
  assert.ok(!remote.calls.some(call => call.method === 'DELETE'));
});

test('a partial KV short-link write is never reported published and the normal owner settings path repairs it', async t => {
  const { env, image, remote } = setup(t);
  const parts = standardParts();
  const shareOptions = { slug: 'short-fixture', password: 'fixture-password', expiresIn: 600 };
  const { uploadId } = await begin(env, parts, { shareOptions });
  await upload(env, uploadId, parts);
  const alias = 'share_slug:' + shareOptions.slug;
  image.rejectNext = key => key === alias;
  assert.equal((await finish(env, uploadId, parts)).status, 500);
  assert.equal(remote.objects.size, 1);
  assert.ok(!image.entries.has(alias));
  const key = [...image.entries.keys()].find(key => key.startsWith('s3:'));
  assert.ok(key);
  const metadata = image.entries.get(key).metadata;
  const pending = await finish(env, uploadId, parts);
  assert.equal(pending.status, 409);
  const rejected = await pending.json();
  assert.equal(rejected.code, 'S3_SHARE_PUBLISH_PENDING');
  assert.equal(rejected.retryable, false);
  assert.ok(!rejected.sharePath && !image.entries.has(alias));
  await image.put(alias, 's3:unrelated-fixture.pdf');
  const occupied = await finish(env, uploadId, parts);
  assert.equal((await occupied.json()).code, 'S3_SHARE_PUBLISH_PENDING');
  assert.equal(await image.get(alias), 's3:unrelated-fixture.pdf');
  // Admin chooses a new unoccupied slug via the ordinary protected management
  // route, leaving the other file's mapping untouched.
  const replacement = 'short-fixed-fixture';
  const request = new Request(origin + '/api/manage/share/' + encodeURIComponent(key), {
    method: 'POST', headers: { authorization: basic(env.BASIC_USER), 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'update', slug: replacement }),
  });
  const operations = [...manageGate, saveShare];
  let step = 0;
  const context = { env, request, params: { id: encodeURIComponent(key) }, next: () => operations[step++](context) };
  const settings = await context.next();
  assert.equal(settings.status, 200, JSON.stringify(await settings.clone().json()));
  assert.equal(await image.get('share_slug:' + replacement), key);
  assert.equal(await image.get(alias), 's3:unrelated-fixture.pdf');
  // The upload page retries through Init with the original, now-occupied
  // form alias. It must keep this task and skip all already confirmed parts.
  const originalForm = payload(parts, { uploadId, shareOptions });
  const current = await post(init, env, originalForm);
  assert.equal(current.status, 200, JSON.stringify(await current.clone().json()));
  const resumed = await current.json();
  assert.equal(resumed.uploadId, uploadId);
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.uploadedChunks, [0, 1]);
  assert.equal((await post(init, env, payload(parts, { shareOptions }))).status, 409, 'fresh task does not inherit the old alias');
  assert.equal((await post(init, { ...env, BASIC_USER: 'other' }, originalForm)).status, 409, 'another owner cannot bypass collision');
  await image.put('share_slug:foreign-fixture', 's3:different-fixture.pdf');
  assert.equal((await post(init, env, { ...originalForm, shareOptions: { slug: 'foreign-fixture' } })).status, 409);
  const done = await finish(env, resumed.uploadId, parts);
  assert.equal(done.status, 200, JSON.stringify(await done.clone().json()));
  const finished = await done.json();
  assert.equal(finished.sharePath, '/s/' + replacement);
  const reload = await post(init, env, originalForm);
  assert.equal(reload.status, 200);
  const replay = await reload.json();
  assert.equal(replay.completed, true);
  assert.deepEqual(replay.result, finished);
  assert.ok(!Object.hasOwn(replay, 'requestedShareSlug'));
  assert.equal(remote.calls.filter(call => call.method === 'POST' && call.q.has('uploads')).length, 1);
  assert.equal(image.entries.get(key).metadata.sharePasswordHash, metadata.sharePasswordHash);
  assert.equal(image.entries.get(key).metadata.shareExpiresAt, metadata.shareExpiresAt);
  assert.ok(!remote.calls.some(call => call.method === 'DELETE'));
  assert.equal(remote.calls.filter(call => call.method === 'PUT').length, 2);
});

test('normal owner abort only cancels the bound session; create-record failure also attempts provider cleanup', async t => {
  const { env, image, remote } = setup(t);
  const parts = standardParts(), { uploadId } = await begin(env, parts);
  assert.equal((await post(abort, { ...env, BASIC_USER:'different-owner' }, { uploadId })).status, 403);
  assert.equal(remote.sessions.size, 1);
  assert.equal((await post(abort, env, { uploadId })).status, 200);
  assert.equal(remote.sessions.size, 0);
  assert.ok(!image.entries.has('s3-native-upload:' + uploadId));
  assert.equal((await sending(env, uploadId, 0, parts[0])).status, 404);
  image.rejectNext = key => key.startsWith('s3-native-upload:');
  assert.equal((await post(init, env, payload(parts))).status, 503);
  assert.equal(remote.sessions.size, 0);
  assert.equal(remote.calls.filter(call => call.method === 'DELETE').length, 2);
});

test('legacy S3 KV byte staging still resumes after native feature is enabled', async t => {
  const { env, image, remote } = setup(t, { native: false });
  const parts = standardParts(), prior = await begin(env, parts);
  assert.equal(prior.chunkBackend, 'kv');
  assert.equal((await sending(env, prior.uploadId, 0, parts[0])).status, 200);
  const enabled = { ...env, S3_NATIVE_MULTIPART: 'true' };
  const resume = await (await post(init, enabled, payload(parts, { uploadId: prior.uploadId }))).json();
  assert.equal(resume.chunkBackend, 'kv');
  assert.deepEqual(resume.uploadedChunks, [0]);
  assert.equal((await sending(enabled, prior.uploadId, 1, parts[1])).status, 200);
  assert.equal((await finish(enabled, prior.uploadId, parts)).status, 200);
  assert.ok(image.puts.some(write => write.key.startsWith('chunk:')));
  assert.equal(remote.calls.filter(call => call.method === 'PUT' && !call.q.size).length, 1);
  assert.ok(!remote.calls.some(call => call.q.has('uploads')));
});

test('canonical provider base prefixes sign correctly; encoded paths stay on the unchanged legacy route', async t => {
  const { env, remote } = setup(t);
  const parts = standardParts();
  const legacy = await begin({ ...env, S3_ENDPOINT: provider + '/storage%20api' }, parts, { resume: false });
  assert.equal(legacy.chunkBackend, 'kv');
  assert.equal(remote.calls.length, 0);
  const enabled = { ...env, S3_ENDPOINT: provider + '/storage-api/' };
  const initial = await begin(enabled, parts, { resume: false });
  assert.equal(initial.chunkBackend, 's3-native');
  await upload(enabled, initial.uploadId, parts);
  assert.equal((await finish(enabled, initial.uploadId, parts)).status, 200);
  assert.equal(remote.objects.size, 1);
});

test('native resume-map outage does not create another provider session and retry resumes the original', async t => {
  const { env, image, remote } = setup(t);
  const parts = standardParts();
  const original = await begin(env, parts);
  const countCreates = () => remote.calls.filter(call => call.method === 'POST' && call.q.has('uploads')).length;
  const failMapOnce = () => { image.rejectNextRead = key => key.startsWith('resume-map:'); };
  failMapOnce();
  const unknown = await post(init, env, payload(parts));
  assert.equal(unknown.status, 503);
  assert.equal((await unknown.json()).code, 'S3_RESUME_RETRY');
  assert.equal(countCreates(), 1);
  const resumed = await begin(env, parts);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.uploadId, original.uploadId);
  assert.equal(countCreates(), 1);
  failMapOnce();
  const disabled = await post(init, { ...env, S3_NATIVE_MULTIPART: 'false' }, payload(parts));
  assert.equal(disabled.status, 503, 'temporarily unreadable resume map must not switch to staging');
  assert.equal((await disabled.json()).code, 'S3_RESUME_RETRY');
  assert.equal(countCreates(), 1);
});

test('controlled S3 route A/B: early provider bytes, no KV staging, same final bytes', async t => {
  const samples = { legacy: [], native: [] };
  const parts = [Buffer.alloc(20 * MB, 13), Buffer.alloc(12 * MB, 31)];
  const normalized = hash(Buffer.concat(parts));
  const counter = Number(process.env.KVAULT_S3_LAB_REPEAT || 1);
  assert.ok(Number.isInteger(counter) && counter > 0 && counter <= 8);
  const delay = 6;
  for (let run = 0; run < counter; run++) {
    for (const native of [false, true, true, false]) {
      const { env, image, remote } = setup(t, { native });
      try {
        remote.pagination = false;
        const { uploadId } = await begin(env, parts, { chunkSize: 20 * MB });
        const start = performance.now();
        let ingressEnd = null;
        for (const [index, part] of parts.entries()) {
          let offset = 0;
          const body = new ReadableStream({ async pull(controller) {
            if (offset === part.length) {
              if (index === parts.length - 1) ingressEnd = performance.now();
              controller.close();
              return;
            }
            await new Promise(resolve => setTimeout(resolve, delay));
            const bound = Math.min(part.length, offset + MB);
            controller.enqueue(part.subarray(offset, bound));
            offset = bound;
          } }, {highWaterMark: 0});
          const result = await sending(env, uploadId, index, part, { body, forbidBuffer: native });
          assert.equal(result.status, 200, JSON.stringify(await result.json()));
        }
        const final = await finish(env, uploadId, parts);
        assert.equal(final.status, 200, JSON.stringify(await final.json()));
        const stagedBytes = image.puts.filter(entry => entry.key.startsWith('chunk:')).reduce((n, entry) => n + entry.bytes, 0);
        const [object] = [...remote.objects.values()];
        assert.equal(hash(object.bytes), normalized);
        assert.equal(remote.providerBytes, object.bytes.length);
        assert.equal(stagedBytes, native ? 0 : object.bytes.length);
        assert.equal(remote.calls.filter(call => call.method === 'PUT').length, native ? parts.length : 1);
        assert.ok(ingressEnd !== null && (native ? remote.firstBodyAt < ingressEnd : remote.firstBodyAt >= ingressEnd),
          'native relays bytes while ingress still runs; legacy starts provider bytes after ingress');
        samples[native ? 'native' : 'legacy'].push({
          bytes: object.bytes.length, stagedBytes, firstProviderByteMs: Math.round(remote.firstBodyAt - start),
          finalReceiptMs: Math.round(performance.now() - start)
        });
      } finally {
        t.mock.restoreAll();
      }
    }
  }
  console.log(JSON.stringify({ lab: 'mock-S3/Node; 6ms per 1MiB ingress block; ABBA', digest: normalized, samples }));
});

test('S3 publishes separate direct/staged and optional native limits; task-specific rejection precedes any provider data', async t => {
  const { env, remote, image } = setup(t);
  const cap = getUploadLimits(env).s3;
  assert.equal(cap.stagedMaxBytes, 40 * MB);
  assert.equal(cap.maxBytes, 256 * MB);
  assert.deepEqual(cap.nativeMultipart, { maxBytes: 256 * MB, minPartBytes: 5 * MB, maxPartBytes: 20 * MB, maxParts: 32 });
  assert.equal(cap.urlMaxBytes, 40 * MB);
  const auth = await authCheck({ env, request:new Request(origin + '/api/auth/check?upload=1',
    { headers:{ authorization:basic(env.BASIC_USER) } }) });
  assert.equal(auth.status, 200);
  assert.deepEqual((await auth.json()).uploadBootstrap.storage.uploadLimits.s3.nativeMultipart, cap.nativeMultipart);
  const admin = await adminUploadOptions({ env, params:{ operation:'options' }, data:{ manageAuth:{ authenticated:true } } });
  assert.equal(admin.status, 200);
  const option = (await admin.json()).options.find(node => node.id === 's3');
  assert.equal(option.stagedMaxBytes, cap.stagedMaxBytes);
  assert.deepEqual(option.nativeMultipart, cap.nativeMultipart);
  for (const plan of [getUploadLimits(env, { allowChunked: false }).s3,
    getUploadLimits({ ...env, S3_NATIVE_MULTIPART: 'false' }).s3,
    getUploadLimits({ ...env, S3_ENDPOINT: '' }).s3, getUploadLimits({ ...env, img_url: undefined }).s3]) {
    assert.equal(plan.maxBytes, 40 * MB);
    assert.equal(plan.nativeMultipart, undefined);
  }
  const input = { fileSize: 40 * MB + 1, totalChunks: 3, chunkSize: 20 * MB, resume: false };
  for (const extra of [{ fileId:'old-fingerprint' }, { rangeSource: {} }, { folderPath:'图'.repeat(150) },
    { storageMode:'webdav' }, { fileSize: 256 * MB + 1 }]) {
    assert.equal((await post(init, env, payload([], { ...input, ...extra }))).status, 413);
  }
  for (const extra of [{ totalChunks:33 }, { chunkSize:4 * MB }, { chunkSize:21 * MB }]) {
    assert.equal((await post(init, env, payload([], { ...input, ...extra }))).status, 400);
  }
  assert.equal(remote.calls.length, 0);
  const maximum = await begin(env, [], { fileSize: cap.maxBytes, chunkSize: 8 * MB, totalChunks: 32 });
  assert.equal(maximum.chunkBackend, 's3-native');
  assert.equal((await sending(env, maximum.uploadId, 0, Buffer.alloc(8 * MB, 13))).status, 200);
  assert.equal((await post(abort, env, { uploadId: maximum.uploadId })).status, 200);
  assert.equal(remote.sessions.size, 0);
  assert.equal(remote.objects.size, 0);
  assert.equal(remote.providerBytes, 8 * MB);
  assert.equal(image.entries.has('s3-native-upload:' + maximum.uploadId), false);
  assert.ok(!image.puts.some(entry => entry.bytes > 0), 'aborted native parts were not staged in KV');
});

test('large S3 upload in a Chinese directory resumes, reconciles lost completion, downloads same bytes and never switches to staging', async t => {
  const { env, remote, image } = setup(t);
  const parts = [Buffer.alloc(20 * MB, 3), Buffer.alloc(20 * MB, 7), Buffer.from([11])];
  const opts = { folderPath:'归档/十二 月', chunkSize:20 * MB };
  const task = await begin(env, parts, opts);
  assert.equal(task.chunkBackend, 's3-native');
  assert.equal((await sending(env, task.uploadId, 0, parts[0])).status, 200);
  const disabled = { ...env, S3_NATIVE_MULTIPART:'false' };
  const resumed = await begin(disabled, parts, { ...opts, uploadId: task.uploadId });
  assert.equal(resumed.uploadId, task.uploadId);
  assert.deepEqual(resumed.uploadedChunks, [0]);
  for (const i of [1,2]) assert.equal((await sending(disabled, task.uploadId, i, parts[i])).status, 200);
  remote.completeFault = 'lost';
  const finished = await finish(disabled, task.uploadId, parts);
  assert.equal(finished.status, 200, await finished.clone().text());
  const { src } = await finished.json();
  assert.ok(src.includes(opts.folderPath));
  const url = new URL(src, origin);
  const out = await download({ env:disabled, request:new Request(url, { headers:{ Authorization:basic(env.BASIC_USER) } }),
    params:{ path:url.pathname.slice('/file/'.length).split('/') } });
  assert.equal(out.status, 200);
  assert.equal(hash(new Uint8Array(await out.arrayBuffer())), hash(Buffer.concat(parts)));
  assert.ok(remote.calls.every(c => c.wireKey.startsWith(encode('归档') + '/' + encode('十二 月') + '/')));
  assert.equal(remote.calls.filter(c => c.method === 'PUT').length, 3);
  assert.equal(remote.calls.filter(c => c.headers.range).length, 3, 'verify every part after a lost Complete');
  assert.equal(remote.objects.size, 1);
  assert.ok(!image.puts.some(entry => entry.key.startsWith('chunk:')));
  assert.equal((await post(abort, disabled, { uploadId:task.uploadId })).status, 200);
  assert.equal(remote.objects.size, 1);
  // Do not replace an explicit original task with a second session if both
  // the task and its completion receipt are unavailable after publication.
  image.entries.delete('upload-done:' + task.uploadId);
  const unknown = await post(init, disabled, payload(parts, { ...opts, uploadId:task.uploadId }));
  assert.equal(unknown.status, 409);
  assert.equal((await unknown.json()).code, 'UPLOAD_RESULT_UNKNOWN');
  assert.equal(remote.calls.filter(c => c.q.has('uploads')).length, 1);
});
