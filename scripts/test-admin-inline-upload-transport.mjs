import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const engine = await read('assets/js/upload-engine.js');
const folderPath = '课程/资料 + & #';
const origin = 'https://vault.example';
const prefix = '/api/manage/upload/';
const MiB = 1024 * 1024;
const nodes = [
  { id: 'r2', label: 'R2', maxBytes: 10 * 1024 * MiB, directThreshold: 1 * MiB, supportsChunkUpload: true },
  { id: 'telegram', label: 'Telegram', maxBytes: 2048 * MiB, directThreshold: 1 * MiB, supportsChunkUpload: true },
];

function fixture({ setup, write, optionsStatus = 200, optionsReply } = {}) {
  const calls = [], prefs = new Map();
  let loads = 0;
  const document = {
    hidden: false,
    createElement: () => { ++loads; throw new Error('admin upload must not inject external scripts'); },
    head: { append() { ++loads; throw new Error('admin upload must not inject external scripts'); } },
  };
  const ctx = {
    document, location: new URL('/admin/files', origin), URL, URLSearchParams, Blob, FormData,
    setInterval, clearInterval, setTimeout, clearTimeout, AbortController, DOMException, navigator: { onLine: true },
    performance, crypto,
    KVault: { errorMessage: (data, fallback) => data?.error || fallback },
    localStorage: {
      getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value),
      removeItem: key => prefs.delete(key),
    },
    async fetch(rawUrl, options) {
      const url = new URL(rawUrl, origin);
      assert.equal(url.origin, origin);
      assert.ok(url.pathname.startsWith(prefix));
      const operation = url.pathname.slice(prefix.length);
      const data = options.body ? JSON.parse(options.body) : null;
      calls.push({ operation, data });
      if (operation === 'options') {
        assert.equal(options.credentials, 'same-origin');
        if (optionsReply) return optionsReply(options);
        return Response.json(optionsStatus === 200 ? { options: nodes } : { error: 'Unauthorized' }, { status: optionsStatus });
      }
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'include');
      return setup(operation, data);
    },
    XMLHttpRequest: class {
      upload = {}; headers = new Headers();
      setRequestHeader(key, val) { this.headers.set(key, val); }
      getResponseHeader() { return null; }
      open(method, rawUrl) {
        assert.equal(method, 'POST');
        this.url = new URL(rawUrl);
        assert.equal(this.url.origin, origin);
        assert.ok(this.url.pathname.startsWith(prefix));
      }
      send(body) {
        assert.equal(this.withCredentials, true);
        const operation = this.url.pathname.slice(prefix.length);
        calls.push({ operation, body });
        return write(this, operation, body);
      }
      reply(data, status = 200) {
        this.status = status;
        this.responseText = JSON.stringify(data);
        this.onload?.();
      }
      abort() { this.onabort?.(); }
    },
  };
  ctx.window = ctx;
  runInNewContext(engine, ctx);
  const uploader = ctx.KVaultUploadEngine.createAdminFilesUploader();
  return { uploader, calls, prefs, get loads() { return loads; } };
}

test('admin direct upload runs directly inside upload-engine without injecting index.js or Vue', async () => {
  const progress = [];
  let request;
  const rig = fixture({ write(xhr, action, body) {
    assert.equal(action, 'direct');
    assert.equal(body.get('folderPath'), folderPath);
    assert.equal(body.get('storageMode'), 'r2');
    assert.equal(body.get('file').name, '小文件.txt');
    request = xhr;
    xhr.upload.onprogress({ lengthComputable: true, loaded: 4, total: 4 });
  } });
  const options = await rig.uploader.getOptions();
  assert.equal(options[0].id, 'r2');
  assert.equal(rig.loads, 0);
  const result = rig.uploader.upload(new File(['test'], '小文件.txt'), {
    folderPath, storage: 'r2', onProgress: event => progress.push(event),
  });
  for (let tries = 0; !request && tries < 100; tries++) await delay(2);
  assert.ok(request);
  assert.ok(progress.every(event => event.percent < 100 && event.phase !== 'success'));
  assert.ok(progress.every(event => !event.bodySent), 'display progress alone is not a sent-body signal');
  request.upload.onload({ lengthComputable: false, loaded: 4, total: 0 });
  assert.equal(progress.at(-1).bodySent, true);
  assert.equal(progress.at(-1).phase, 'processing');
  assert.ok(progress.at(-1).percent < 100);
  request.reply([{ src: '/file/test-direct' }]);
  const completed = await result;
  assert.equal(completed.url, origin + '/file/test-direct');
  assert.equal(progress.at(-1).percent, 100);
  assert.equal(progress.at(-1).phase, 'success');
  assert.equal(rig.loads, 0);
  assert.equal(rig.calls.filter(x => x.operation === 'direct').length, 1);
});

test('concurrent getOptions shares one in-flight request and user abort during direct upload cancels cleanly without replay', async () => {
  let releaseOptions;
  let request;
  const rig = fixture({
    optionsReply() {
      return new Promise(resolve => {
        releaseOptions = () => resolve(Response.json({ options: nodes }));
      });
    },
    write(xhr) { request = xhr; },
  });
  const first = rig.uploader.getOptions();
  const second = rig.uploader.getOptions();
  assert.equal(rig.calls.filter(x => x.operation === 'options').length, 1);
  releaseOptions();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a[0].id, 'r2');
  assert.equal(b[0].id, 'r2');

  const controller = new AbortController();
  const pending = rig.uploader.upload(new File(['cancel-me'], 'cancel.txt'), {
    folderPath, storage: 'r2', signal: controller.signal,
  });
  for (let tries = 0; !request && tries < 100; tries++) await delay(2);
  assert.ok(request);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(rig.calls.filter(x => x.operation === 'direct').length, 1);
});

test('authorization failure and uncertain direct receipts never fall back or replay', async () => {
  const anonymous = fixture({ optionsStatus: 401 });
  await assert.rejects(anonymous.uploader.upload(new File(['file'], 'x'), { folderPath, storage: 'r2' }), { status: 401 });
  assert.equal(anonymous.loads, 0);
  assert.equal(anonymous.calls.length, 1);
  const expired = fixture({ write(xhr) { xhr.reply(null, 401); } });
  await assert.rejects(expired.uploader.upload(new File(['file'], 'x'), { folderPath, storage: 'r2' }), { status: 401, retryable: false });
  assert.equal(expired.calls.filter(x => x.operation === 'direct').length, 1);
  const lost = fixture({ write(xhr) { xhr.onerror(); } });
  await assert.rejects(lost.uploader.upload(new File(['file'], 'x'), { folderPath, storage: 'r2' }),
    { outcomeUnknown: true, retryable: false });
  assert.equal(lost.calls.filter(x => x.operation === 'direct').length, 1);
});

test('admin R2 uses the real resumable browser protocol, validating receipts before one completion', async () => {
  const parts = new Map(), progress = [];
  const size = 8 * MiB + 37;
  const objectKey = 'r2:课程/资料 #?%+/r2.bin';
  const rig = fixture({
    setup(action, data) {
      if (action === 'init') {
        assert.equal(data.folderPath, folderPath);
        assert.equal(data.fileSize, size);
        assert.equal(data.storageMode, 'r2');
        assert.equal(data.uploadProtocol, 2);
        assert.ok(data.fileId.startsWith('sha256-sample-v1-'));
        return Response.json({ uploadId: '1'.repeat(32), chunkSize: 8 * MiB, totalChunks: 2, storageMode: 'r2' });
      }
      assert.equal(action, 'complete');
      assert.deepEqual(data.parts, [{ partNumber: 1, etag: 'part-1' }, { partNumber: 2, etag: 'part-2' }]);
      assert.deepEqual(data.partChecksums, [parts.get(1).hash, parts.get(2).hash]);
      assert.equal(parts.get(1).bodyLength + parts.get(2).bodyLength, size);
      return Response.json({ src: '/file/' + objectKey });
    },
    write(xhr, action, body) {
      assert.equal(action, 'chunk');
      assert.equal(xhr.url.searchParams.get('uploadId'), '1'.repeat(32));
      const number = Number(xhr.url.searchParams.get('chunkIndex')) + 1;
      const hash = xhr.headers.get('X-Chunk-SHA256');
      assert.match(hash, /^[a-f0-9]{64}$/);
      parts.set(number, { hash, bodyLength: body.size });
      xhr.upload.onprogress({ lengthComputable: true, loaded: body.size, total: body.size });
      xhr.reply({ success: true, partNumber: number, etag: 'part-' + number, sha256: hash });
    },
  });
  const file = new File([new Uint8Array(size)], 'r2.bin');
  const result = await rig.uploader.upload(file, { folderPath, storage: 'r2', onProgress: event => progress.push(event) });
  assert.equal(result.url, origin + '/file/' + encodeURIComponent(objectKey));
  assert.equal(rig.loads, 0);
  assert.deepEqual(rig.calls.map(item => item.operation), ['options', 'init', 'chunk', 'chunk', 'complete']);
  assert.equal(progress.at(-1).percent, 100);
  assert.ok(progress.slice(0, -1).every(event => event.percent < 100));
  assert.equal(rig.prefs.size, 0);
});

test('Telegram cancel before publish retains a scoped resume checkpoint and reuses the first receipt', async () => {
  const uploadId = '74' + 'a'.repeat(32);
  const controller = new AbortController();
  const partSize = 2 * MiB, size = partSize + 4;
  const parts = [], uploaded = [], preparePayloads = [];
  let blockOnce = true;
  const rig = fixture({
    setup(action, data) {
      if (action === 'init') {
        assert.equal(data.folderPath, folderPath);
        assert.equal(data.storageMode, 'telegram');
        if (uploaded.length) assert.equal(data.uploadId, uploadId);
        return Response.json({
          uploadId, chunkSize: partSize, totalChunks: 2, storageMode: 'telegram',
          telegramChunked: true, uploadedChunks: uploaded.map(p => p.partNumber - 1), parts: uploaded,
          partChecksums: Object.fromEntries(uploaded.map(p => [p.partNumber - 1, p.sha256])),
        });
      }
      if (action === 'prepare') {
        assert.equal(data.uploadId, uploadId);
        preparePayloads.push(data);
        return Response.json({ state: 'send', ticket: 'one-ticket-' + data.chunkIndex, validForMs: 15000 });
      }
      assert.equal(action, 'complete');
      assert.equal(data.parts.length, 2);
      return Response.json({ src: '/file/test-telegram' });
    },
    write(xhr, action, body) {
      assert.equal(action, 'chunk');
      const index = Number(xhr.url.searchParams.get('chunkIndex'));
      assert.equal(xhr.headers.get('X-Upload-Permit'), 'one-ticket-' + index);
      parts.push(index);
      if (index === 1 && blockOnce) {
        blockOnce = false;
        controller.abort();
        return;
      }
      const sha256 = xhr.headers.get('X-Chunk-SHA256');
      const receipt = { success: true, partNumber: index + 1, etag: 'tg-' + index, sha256, size: body.size };
      uploaded.push(receipt);
      xhr.reply(receipt);
    },
  });
  const file = new File([new Uint8Array(size)], 'telegram.bin');
  await assert.rejects(rig.uploader.upload(file, { folderPath, storage: 'telegram', signal: controller.signal }),
    { name: 'AbortError' });
  assert.deepEqual(parts, [0, 1]);
  assert.ok([...rig.prefs.keys()].every(key => key.startsWith('adminChunkResume:')));
  assert.equal(rig.prefs.size, 1);
  assert.ok(!rig.calls.some(call => call.operation === 'complete'));
  const done = await rig.uploader.upload(file, { folderPath, storage: 'telegram' });
  assert.equal(done.url, origin + '/file/test-telegram');
  assert.deepEqual(parts, [0, 1, 1]);
  assert.deepEqual(preparePayloads.at(-1).abortedAttempt, {
    attemptId: preparePayloads[1].attemptId, chunkIndex: 1, allowSending: true,
  });
  assert.equal(rig.prefs.size, 0);
});

test('ambiguous multipart completion never implicitly creates a second upload session', async () => {
  const uploadId = '2'.repeat(32);
  let completeRequests = 0;
  const rig = fixture({
    setup(action) {
      if (action === 'init') return Response.json({ uploadId, chunkSize: 8 * MiB, totalChunks: 1, storageMode: 'r2' });
      assert.equal(action, 'complete');
      completeRequests++;
      // The first attempt could have published; even if its receipt disappears,
      // the retry may not rebuild and publish from a fresh session.
      if (completeRequests === 1) return Response.json({ code: 'R2_COMPLETE_RETRY' }, { status: 503 });
      return Response.json({ code: 'UPLOAD_EXPIRED' }, { status: 404 });
    },
    write(xhr) {
      xhr.reply({ success: true, partNumber: 1, etag: 'part', sha256: xhr.headers.get('X-Chunk-SHA256') });
    },
  });
  const file = new File([new Uint8Array(MiB + 1)], 'ambiguous-r2.bin');
  await assert.rejects(rig.uploader.upload(file, { folderPath, storage: 'r2' }),
    { outcomeUnknown: true, retryable: false });
  assert.equal(rig.calls.filter(item => item.operation === 'init').length, 1);
  assert.equal(completeRequests, 2);
  assert.equal(rig.prefs.size, 1);
});
