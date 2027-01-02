import { readUploadAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import uploadEngine from '../assets/js/upload-engine.js';

const source = readUploadAppSource();
const chunkSize = 5 * 1024 * 1024;

function setup(t, { mode = 'github', chunked = false, failAt = 'direct', httpError, prepareWait, interruptedResponse,
  firstPartPending = false, receiptHint, receiptTransitMs = 0, totalChunks = 2, telegramPipeline, XMLHttpRequest, onControl, firstCompleteReply, laterCompleteReply } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const browser = Object.assign(new EventTarget(), {
    KVaultUploadEngine: XMLHttpRequest ? {
      ...uploadEngine, xhrJson: (url, options) => uploadEngine.xhrJson(url, { ...options, XMLHttpRequest }),
    } : uploadEngine,
    location: { search: '' },
  });
  const navigator = { onLine: true };
  const connection = { online: true };
  const requests = [];
  const request = phase => {
    requests.push(phase);
    if (phase !== failAt) return;
    if (httpError && requests.length === 1) throw httpError;
    if (connection.online) return;
    if (phase === 'init' || phase === 'complete' || phase === 'prepare') throw new TypeError('Failed to fetch');
    throw Object.assign(new Error('Network connection failed'), { networkError: true });
  };
  let methods, readyAt = 0;
  runInNewContext(source, {
    window: browser, navigator, document: { hidden: false },
    Date, URLSearchParams, crypto, performance: { now: () => Date.now() }, AbortController, DOMException, FormData, TypeError, Error,
    setInterval, clearInterval, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(),
    KVault: { errorMessage: (_, fallback) => fallback },
    Vue: {
      reactive: value => value, markRaw: value => value,
      createApp(options) { methods = options.methods; return { mount() {} }; },
    },
    async fetch(url, options) {
      const phase = url.split('/').at(-1);
      const payload = JSON.parse(options.body);
      assert.equal(payload.uploadId, 'existing-session');
      const controlWait = onControl?.(phase, payload);
      if (controlWait) await controlWait;
      request(phase);
      const firstAttempt = requests.indexOf(phase) === requests.length - 1;
      if (firstAttempt && phase === interruptedResponse) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError('Response stream interrupted')); },
        }));
      }
      if (phase === 'complete' && firstAttempt && firstCompleteReply) return firstCompleteReply;
      if (phase === 'complete' && !firstAttempt && laterCompleteReply) return laterCompleteReply;
      if (phase === 'init') {
        return Response.json({ uploadId: 'existing-session', chunkSize, totalChunks, telegramPipeline, uploadedChunks: firstPartPending ? [] : [0] });
      }
      if (phase === 'prepare' && firstAttempt && prepareWait) return Response.json(prepareWait);
      if (phase === 'prepare' && firstPartPending && Date.now() < readyAt) {
        return Response.json({ state: 'wait', retryAfterMs: readyAt - Date.now(), reason: 'channel' });
      }
      if (phase === 'prepare') return Response.json({ state: 'send', ticket: 'permit', validForMs: 30_000 });
      return Response.json({ src: '/file/uploaded' });
    },
  });
  const app = Object.assign({}, methods, {
    baseURL: 'https://vault.test', folderPath: '', uploadingFiles: [], uploadedFiles: [], uploadConfig: {},
    uploadEpoch: 0, concurrencyForPool: () => 1,
    getUploadLimit: () => ({ supportsChunkUpload: chunked, directThreshold: chunkSize }),
    resolveChunkSizeForMode: () => chunkSize, buildShareOptions: () => null,
    applyShareResult() {}, addToHistory() {}, submitThumbnail() {},
    writeResumeState() {}, clearResumeState() {}, scheduleQueueCleanup() {},
    computeRetryDelay: (_, __, ___, retryAfterMs) => retryAfterMs || 0,
    xhrUpload: async (url, _body, _progress, _timeout, _task, _type, _sha, ticket) => {
      if (url.endsWith('/upload')) {
        request('direct');
        return [{ src: '/file/uploaded' }];
      }
      const params = new URL(url).searchParams;
      assert.equal(params.get('uploadId'), 'existing-session');
      const index = Number(params.get('chunkIndex'));
      if (!firstPartPending) assert.equal(index, 1);
      if (mode === 'telegram') assert.equal(ticket, 'permit');
      request('part');
      if (firstPartPending && index === 0) {
        readyAt = Date.now() + 1200;
        t.mock.timers.tick(receiptTransitMs);
        return { success: true, partNumber: 1, etag: 'part-1', nextPrepareWaitMs: receiptHint };
      }
      return { success: true, partNumber: 2, etag: 'part-2' };
    },
  });
  if (XMLHttpRequest) app.xhrUpload = methods.xhrUpload;
  const file = new File([new Uint8Array(chunked ? (totalChunks - 1) * chunkSize + 1 : 1)], 'test.bin');
  const item = app.createUploadTask(file, mode);
  if (chunked) Object.assign(item, { fileId: 'legacy-file-id', uploadId: 'existing-session', chunkSize });
  app.uploadingFiles.push(item);
  return { app, item, browser, navigator, connection, requests, chooseSize: methods.resolveChunkSizeForMode };
}

async function passOfflineTime(t) {
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(61_000);
    await flush();
  }
}

for (const phase of ['direct', 'init', 'prepare', 'part', 'complete']) {
  test(`${phase} resumes after a long disconnect without exhausting retries`, async t => {
    const { app, item, browser, navigator, connection, requests } = setup(t, {
      mode: phase === 'prepare' ? 'telegram' : 'r2', chunked: phase !== 'direct', failAt: phase,
    });
    navigator.onLine = connection.online = false;
    const upload = app.drainUploadScheduler();
    await flush();
    await passOfflineTime(t);
    assert.equal(item.status, phase === 'complete' ? 'processing' : 'uploading');
    assert.equal(item.inFlight, true);
    assert.equal(item.autoRetryExhausted, undefined);
    if (phase === 'part') assert.equal(item.uploadedBytes, chunkSize);

    navigator.onLine = connection.online = true;
    if (phase === 'part') t.mock.timers.tick(200);
    else browser.dispatchEvent(new Event('online'));
    await upload;
    assert.equal(item.status, 'success');
    assert.equal(app.uploadedFiles.length, 1);
    if (phase === 'part' || phase === 'complete') assert.equal(requests.filter(phase => phase === 'init').length, 1);
    assert.equal(getEventListeners(browser, 'online').length, 0);
  });
}

test('Telegram direct upload stops automatic replay after losing the confirmation', async t => {
  const r = setup(t, { mode: 'telegram', httpError: Object.assign(new Error('connection lost'), {
    bodySent: true, networkError: true,
  }) });
  await r.app.drainUploadScheduler();
  assert.deepEqual(r.requests, ['direct']);
  assert.equal(r.item.autoRetryExhausted, true);
  assert.equal(r.item.statusText, '上传结果待确认');
});

test('pausing an offline upload prevents it from restarting on reconnect', async t => {
  const { app, item, browser, navigator, connection, requests } = setup(t);
  navigator.onLine = connection.online = false;
  const upload = app.drainUploadScheduler();
  await flush();
  app.pauseUpload(item);
  t.mock.timers.tick(200);
  await upload;

  navigator.onLine = connection.online = true;
  browser.dispatchEvent(new Event('online'));
  assert.equal(item.status, 'paused');
  assert.deepEqual(requests, ['direct']);
  assert.equal(getEventListeners(browser, 'online').length, 0);
});

test('the upload probes the connection if the browser stays offline after reconnecting', async t => {
  const { app, item, navigator, connection, requests } = setup(t);
  navigator.onLine = connection.online = false;
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['direct']);

  connection.online = true;
  t.mock.timers.tick(10_000);
  await upload;
  assert.equal(item.status, 'success');
  assert.deepEqual(requests, ['direct', 'direct']);
});

test('an HTTP response uses Retry-After even if the browser reports offline', async t => {
  const httpError = Object.assign(new Error('Storage unavailable'), { status: 503, retryAfterMs: 1500 });
  const { app, item, navigator, requests, browser } = setup(t, { httpError });
  navigator.onLine = false;
  const upload = app.drainUploadScheduler();
  await flush();
  assert.match(item.statusText, /上传重试/);
  assert.equal(getEventListeners(browser, 'online').length, 0);
  t.mock.timers.tick(1200);
  await flush();
  assert.deepEqual(requests, ['direct']);

  t.mock.timers.tick(500);
  await upload;
  assert.deepEqual(requests, ['direct', 'direct']);
  assert.equal(item.status, 'success');
});

test('persistent failures while online still exhaust the retry budget', async t => {
  const { app, item, connection, requests } = setup(t);
  connection.online = false;
  const upload = app.drainUploadScheduler();
  await flush();
  await passOfflineTime(t);
  await upload;
  assert.equal(requests.length, 9);
  assert.equal(item.autoRetryExhausted, true);
  assert.equal(item.status, 'error');
});

test('Telegram uses the server wait duration even when the browser clock is behind', async t => {
  const { app, item, requests } = setup(t, {
    mode: 'telegram', chunked: true,
    prepareWait: { state: 'wait', reason: 'cooldown', retryAt: Date.now() + 600_000, retryAfterMs: 1200 },
  });
  let speedClears = 0;
  const makeContext = app.buildFileUploadContext;
  app.buildFileUploadContext = function (...args) {
    const context = makeContext.call(this, ...args);
    const clear = context.onClearSpeed;
    context.onClearSpeed = () => { speedClears++; clear(); };
    return context;
  };
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['init', 'prepare']);
  assert.match(item.statusText, /等待频道可用/);
  assert.equal(speedClears, 1);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(speedClears, 1, "countdown ticks do not repeatedly clear the rate");
  t.mock.timers.tick(200);
  await upload;
  assert.deepEqual(requests, ['init', 'prepare', 'prepare', 'part', 'complete']);
  assert.equal(item.status, 'success');
  assert.equal(speedClears, 1, 'the terminal zero tick does not clear another speed sample');
});

test('Telegram requests the next permit as soon as a short pacing wait expires', async t => {
  const { app, item, requests } = setup(t, {
    mode: 'telegram', chunked: true, firstPartPending: true, receiptTransitMs: 1100,
  });
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['init', 'prepare', 'part', 'prepare']);
  t.mock.timers.tick(100);
  await upload;
  assert.equal(item.status, 'success');
});

test('Telegram retries an interrupted completion response in the existing session', async t => {
  const { app, item, requests } = setup(t, { mode: 'telegram', chunked: true, interruptedResponse: 'complete' });
  await app.drainUploadScheduler();
  assert.equal(item.status, 'success');
  assert.deepEqual(requests, ['init', 'prepare', 'part', 'complete', 'complete']);
});

for (const [label, receiptHint] of [['stale hint', 1200], ['no hint', undefined], ['invalid hint', 100_000]]) {
  test(`Telegram local upload with ${label} immediately requests the next permit and obeys the server's remaining wait`, async t => {
    const {app, item, requests} = setup(t, {mode:'telegram', chunked:true, firstPartPending:true,
      receiptHint, receiptTransitMs: 800});
    const upload = app.drainUploadScheduler();
    await flush();
    assert.deepEqual(requests, ['init', 'prepare', 'part', 'prepare']);
    assert.match(item.statusText, /等待频道可用/);
    t.mock.timers.tick(399);
    await flush();
    assert.deepEqual(requests, ['init', 'prepare', 'part', 'prepare']);
    t.mock.timers.tick(1);
    await upload;
    assert.equal(item.status, 'success');
    assert.deepEqual(requests, ['init', 'prepare', 'part', 'prepare', 'prepare', 'part', 'complete']);
  });
}

test('pausing during the server Telegram pace wait sends no more requests', async t => {
  const {app, item, requests} = setup(t, {mode:'telegram', chunked:true, firstPartPending:true, receiptHint:1200});
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['init','prepare','part','prepare']);
  app.pauseUpload(item);
  await upload;
  t.mock.timers.tick(2000);
  assert.equal(item.status, 'paused');
  assert.deepEqual(requests, ['init','prepare','part','prepare']);
});

// Only XHR events, the local digest, and the control-plane responses are faked.
// The page adapter, hash queue, permit logic and receipt validation are real.
const digest = index => (index + 1).toString(16).repeat(64);
function controlledParts(t, { totalChunks = 3, mode = 'telegram', telegramPipeline, read, onControl } = {}) {
  const writes = [], controls = [], reads = [];
  class PartXHR {
    upload = {}; headers = new Headers();
    open(method, raw) {
      const url = new URL(raw);
      assert.equal(method, 'POST');
      assert.equal(url.origin + url.pathname, 'https://vault.test/api/chunked-upload/chunk');
      this.index = Number(url.searchParams.get('chunkIndex'));
    }
    setRequestHeader(name, value) { this.headers.set(name, value); }
    getResponseHeader() { return null; }
    send(body) { this.bytes = body.size; writes.push(this); }
    sent() { this.upload.onload({ lengthComputable: true, total: this.bytes, loaded: this.bytes }); }
    refused() {
      this.status = 409;
      this.responseText = JSON.stringify({ code: 'PREPARE_REQUIRED', retryable: true });
      this.onload();
    }
    reply(overrides = {}) {
      this.status = 200;
      this.responseText = JSON.stringify({ success: true, partNumber: this.index + 1,
        etag: 'part-' + this.index, sha256: this.headers.get('X-Chunk-SHA256'), ...overrides });
      this.onload();
    }
    abort() { this.aborted = true; this.onabort(); }
  }
  const rig = setup(t, { mode, chunked: true, firstPartPending: true, totalChunks, telegramPipeline,
    XMLHttpRequest: PartXHR, onControl(action, payload) {
      controls.push({ action, payload });
      return onControl?.(action, payload);
    } });
  const { app, item } = rig;
  item.fileId = 'sha256-sample-v1-fixture';
  const slice = item.file.slice.bind(item.file);
  item.file.slice = (start, end) => Object.assign(slice(start, end), { index: start / chunkSize });
  app.hashFileBlob = blob => {
    reads.push(blob.index);
    return read?.(blob.index) ?? digest(blob.index);
  };
  // The tests explicitly start each run after changing its pause/resume intent.
  app.restartUploadNow = app.requestUploadScheduling = () => {};
  return { ...rig, writes, controls, reads, start: () => app.uploadOne(item, item.runToken),
    prepares: () => controls.filter(c => c.action === 'prepare').map(c => c.payload.chunkIndex) };
}

test('Telegram pipeline starts on upload.load, caps at two and commits receipts in order', async t => {
  const r = controlledParts(t, { telegramPipeline: true });
  const work = r.start();
  await flush();
  const [first] = r.writes;
  first.upload.onprogress({ lengthComputable: true, loaded: first.bytes, total: first.bytes });
  await flush();
  assert.equal(r.writes.length, 1);
  first.sent();
  await flush();
  assert.equal(r.writes.length, 2);
  const second = r.writes[1];
  assert.equal(second.headers.get('X-Telegram-Pipeline'), '1');
  assert.equal(second.headers.has('X-Upload-Permit'), false);
  second.sent();
  await flush();
  assert.equal(r.writes.length, 2);
  second.reply();
  await flush();
  assert.deepEqual([...r.item.chunkDone], []);
  assert.equal(r.writes.length, 2);
  first.reply();
  await flush();
  assert.deepEqual([...r.item.chunkDone], [0, 1]);
  assert.equal(r.writes.length, 3);
  r.writes[2].reply();
  await work;
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, [0,1,2].map(digest));
  assert.deepEqual(r.controls.at(-1).payload.parts.map(p => p.partNumber), [1,2,3]);
});

test('Telegram pipeline cannot retry a refused successor until the first receipt is trusted', async t => {
  const r = controlledParts(t, { telegramPipeline: true });
  const work = r.start();
  await flush();
  r.writes[0].sent();
  await flush();
  r.writes[1].refused();
  await flush();
  assert.deepEqual(r.prepares(), [0]);
  r.writes[0].reply();
  await flush();
  assert.deepEqual(r.prepares(), [0,1]);
  assert.deepEqual(r.writes.map(w => w.index), [0,1,1]);
  r.writes[2].sent();
  await flush();
  assert.equal(r.writes.length, 3);
  r.writes[2].reply();
  await flush();
  r.writes[3].reply();
  await work;
  assert.deepEqual(r.prepares(), [0,1,2]);
});

test('Telegram pipeline preserves the original session on a bad predecessor, without retry or complete', async t => {
  const r = controlledParts(t, { telegramPipeline: true });
  const work = assert.rejects(r.start(), { code: 'TG_RESULT_UNKNOWN', retryable: false });
  await flush();
  r.writes[0].sent();
  await flush();
  r.writes[1].sent();
  r.writes[0].reply({sha256: 'wrong'});
  r.writes[1].refused();
  await work;
  assert.equal(r.item.reconcileOnly, true);
  assert.equal(r.item.uploadId, 'existing-session');
  assert.deepEqual([...r.item.chunkDone], []);
  assert.deepEqual(r.writes.map(w => w.index), [0,1]);
  assert.deepEqual(r.controls.map(c => c.action), ['init','prepare']);
});

test('pausing a Telegram pipeline cancels both XHRs and cannot advance a checkpoint', async t => {
  const r = controlledParts(t, { telegramPipeline: true });
  const work = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  r.writes[0].sent();
  await flush();
  r.app.pauseUpload(r.item);
  await work;
  assert.deepEqual(r.writes.map(w => w.aborted), [true,true]);
  assert.equal(r.item._abortedTelegramAttempt.chunkIndex, 1);
  assert.equal(r.item.status, 'paused');
  assert.deepEqual([...r.item.chunkDone], []);
});

for (const pause of [false, true]) {
  test(`Telegram paced permit ${pause ? 'can be paused' : 'skips both prepare requests without sending early'}`, async t => {
    const r = controlledParts(t, { totalChunks: 2 });
    const upload = r.start();
    await flush();
    assert.equal(r.writes[0].headers.get('X-Telegram-Paced-Permit'), '1');
    r.writes[0].reply({ nextPermit: { chunkIndex: 1, ticket: 'paced', validForMs: 15000, waitMs: 1200 } });
    await flush();
    t.mock.timers.tick(1000);
    await flush();
    t.mock.timers.tick(199);
    await flush();
    assert.equal(r.writes.length, 1);
    assert.deepEqual(r.prepares(), [0]);
    if (pause) {
      r.app.pauseUpload(r.item);
      await assert.rejects(upload, /__ABORTED__/);
      t.mock.timers.tick(2000);
      assert.equal(r.writes.length, 1);
    } else {
      t.mock.timers.tick(1);
      await flush();
      assert.equal(r.writes[1].headers.get('X-Upload-Permit'), 'paced');
      r.writes[1].reply();
      await upload;
    }
    assert.deepEqual(r.prepares(), [0]);
  });
}

test('Telegram reads at most two parts ahead and sends only confirmed successors', async t => {
  const indices = [0, 1, 2, 3, 4];
  const r = controlledParts(t, { totalChunks: indices.length });
  const upload = r.start();
  for (const index of indices) {
    await flush();
    assert.deepEqual(r.reads, indices.slice(0, index + 3));
    assert.deepEqual(r.prepares(), indices.slice(0, index + 1));
    assert.deepEqual(r.writes.map(w => w.index), r.prepares());
    assert.deepEqual(Array.from(r.item.chunkDone), indices.slice(0, index));
    r.writes[index].reply();
  }
  await upload;
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, indices.map(digest));
});

for (const late of [false, true]) {
  test(`four Telegram parts with an asynchronously ${late ? 'late' : 'ready'} next digest`, async t => {
    const firstPermit = Promise.withResolvers();
    const secondDigestReady = Promise.withResolvers();
    const thirdDigest = Promise.withResolvers();
    const fourthDigestReady = Promise.withResolvers();
    const r = controlledParts(t, {
      totalChunks: 4,
      async read(index) {
        await flush();
        if (index === 2) await thirdDigest.promise;
        if (index === 1) secondDigestReady.resolve();
        if (index === 3) fourthDigestReady.resolve();
        return digest(index);
      },
      onControl(action, part) {
        if (action === 'prepare' && part.chunkIndex === 0) return firstPermit.promise;
      },
    });
    const upload = r.start();
    // Hold the first control RTT until digest 1 can accompany the first body.
    await secondDigestReady.promise;
    await flush();
    firstPermit.resolve();
    for (let i = 0; i < 4; i++) {
      await flush();
      const write = r.writes[i];
      assert.equal(write.index, i);
      assert.equal(write.headers.get('X-Upload-Permit'), i === 0 || (late && i === 2) ? 'permit' : 'ticket-' + i);
      const next = write.headers.get('X-Telegram-Next-Part');
      assert.equal(next, i === 3 || (late && i === 1) ? null : digest(i + 1));
      if (i === (late ? 1 : 0)) thirdDigest.resolve();
      if (i === 1) await fourthDigestReady.promise;
      await flush();
      write.reply(next ? { nextPermit: { chunkIndex: i + 1, ticket: 'ticket-' + (i + 1), validForMs: 15000 } } : {});
    }
    await upload;
    assert.deepEqual(r.prepares(), late ? [0, 2] : [0]);
    assert.deepEqual(r.reads, [0, 1, 2, 3]);
    assert.deepEqual(r.controls.at(-1).payload.partChecksums, r.reads.map(digest));
  });
}

test('five Telegram parts resume carried permits after one speculative digest fails', async t => {
  const indices = [0, 1, 2, 3, 4];
  const thirdDigest = Promise.withResolvers();
  let failNextRead = true;
  const r = controlledParts(t, { totalChunks: indices.length, read(index) {
    if (index === 2 && failNextRead) {
      failNextRead = false;
      return thirdDigest.promise;
    }
  } });
  const upload = r.start();
  for (const index of indices) {
    await flush();
    assert.deepEqual(r.writes.map(w => w.index), indices.slice(0, index + 1));
    const write = r.writes[index];
    const ticket = index === 0 || index === 2 ? 'permit' : 'ticket-' + index;
    assert.equal(write.headers.get('X-Upload-Permit'), ticket);
    const next = write.headers.get('X-Telegram-Next-Part');
    assert.equal(next, index === 1 || index === 4 ? null : digest(index + 1));
    if (index === 1) {
      // Part 1 is already sending. Release the queued read for part 3 while
      // the required retry for part 2 still waits for part 1's receipt.
      assert.deepEqual(r.reads, [0, 1, 2]);
      thirdDigest.reject(new Error('temporary speculative read failure'));
      await flush();
      assert.deepEqual(r.reads, [0, 1, 2, 3]);
    }
    write.reply(next ? { nextPermit: { chunkIndex: index + 1, ticket: 'ticket-' + (index + 1), validForMs: 15000 } } : {});
  }
  await upload;
  assert.deepEqual(r.prepares(), [0, 2]);
  assert.deepEqual(r.writes.map(w => w.index), indices);
  assert.deepEqual(r.reads, [0, 1, 2, 3, 2, 4]);
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, indices.map(digest));
});

test('Telegram uses a carried permit and sizes future uploads from confirmed transfer time', async t => {
  const r = controlledParts(t, { totalChunks: 2 });
  const MB = 1024 * 1024;
  assert.equal(r.chooseSize('telegram', 2 ** 31), 18 * MB);
  const upload = r.start();
  await flush();
  const attempt = r.controls.find(c => c.action === 'prepare').payload.attemptId;
  assert.ok(attempt);
  assert.equal(r.writes[0].headers.get('X-Telegram-Upload-Attempt'), attempt);
  assert.equal(r.writes[0].headers.get('X-Telegram-Next-Part'), digest(1));
  t.mock.timers.tick(90000);
  r.writes[0].reply({ nextPermit: { ticket: 'next-ticket', chunkIndex: 1, validForMs: 15000 } });
  await flush();
  assert.deepEqual(r.prepares(), [0]);
  assert.equal(r.writes[1].headers.get('X-Upload-Permit'), 'next-ticket');
  assert.equal(r.writes[1].headers.get('X-Telegram-Upload-Attempt'), attempt);
  assert.equal(r.item.chunkSize, chunkSize);
  r.writes[1].reply();
  await upload;
  assert.equal(r.chooseSize('telegram', 2 ** 31), 8 * MB);
  t.mock.timers.tick(300001);
  assert.equal(r.chooseSize('telegram', 2 ** 31), 18 * MB);
});

test('Telegram does not send or finalize a pre-read part after an invalid preceding receipt', async t => {
  const r = controlledParts(t);
  const rejected = assert.rejects(r.start(), {code:'TG_RESULT_UNKNOWN', retryable:false});
  await flush();
  assert.deepEqual(r.reads, [0, 1, 2]);
  assert.equal(r.writes[0].index, 0);
  r.writes[0].reply({sha256:'wrong'});
  await rejected;
  // A bad success receipt does not authorize another provider write.
  assert.deepEqual(r.prepares(), [0]);
  assert.equal(r.writes.length, 1);
  assert.equal(r.item.reconcileOnly, true);
  assert.deepEqual(Array.from(r.item.chunkDone), []);
  assert.equal(r.controls.some(c => c.action === 'complete'), false);
});

test('a speculative digest rejected after the foreground joined is recomputed once on demand', async t => {
  const pending = Promise.withResolvers();
  let first = true;
  const r = controlledParts(t, { totalChunks: 2, read(index) {
    if (index === 1 && first) { first = false; return pending.promise; }
  } });
  const upload = r.start();
  await flush();
  assert.deepEqual(r.reads, [0, 1]);
  r.writes[0].reply();
  await flush();
  assert.deepEqual(Array.from(r.item.chunkDone), [0]);
  assert.deepEqual(r.prepares(), [0]);
  pending.reject(new Error('temporary speculative read failure'));
  await flush();
  assert.deepEqual(r.reads, [0, 1, 1]);
  assert.deepEqual(r.prepares(), [0, 1]);
  r.writes[1].reply();
  await upload;
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, [0, 1].map(digest));
});

test('pausing with a digest in flight discards its late result; resume obtains fresh permits in order', async t => {
  const stale = Promise.withResolvers();
  let first = true;
  const r = controlledParts(t, { totalChunks: 3, read(index) {
    if (index === 1 && first) { first = false; return stale.promise; }
  } });
  const stopped = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  assert.deepEqual(r.reads, [0, 1]);
  r.app.pauseUpload(r.item);
  await stopped;
  assert.deepEqual(Array.from(r.item.chunkDone), []);
  assert.deepEqual(r.prepares(), [0]);
  r.app.resumeUpload(r.item);
  const resumed = r.start();
  stale.resolve('f'.repeat(64));
  await flush();
  assert.deepEqual(r.prepares(), [0, 0]);
  r.writes[1].reply();
  await flush();
  assert.deepEqual(r.prepares(), [0, 0, 1]);
  assert.deepEqual(r.reads, [0, 1, 0, 1, 2]);
  r.writes[2].reply();
  await flush();
  assert.deepEqual(r.prepares(), [0, 0, 1, 2]);
  r.writes[3].reply();
  await resumed;
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, [0, 1, 2].map(digest));
});

test('R2 still reads only its two active lanes, with no Telegram lookahead', async t => {
  const r = controlledParts(t, { mode: 'r2' });
  const upload = r.start();
  await flush();
  assert.deepEqual(r.reads, [0, 1]);
  assert.deepEqual(r.writes.map(w => w.index), [0, 1]);
  r.writes[1].reply();
  await flush();
  assert.deepEqual(r.reads, [0, 1, 2]);
  r.writes[2].reply();
  r.writes[0].reply();
  await upload;
  assert.deepEqual(r.prepares(), []);
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, [0, 1, 2].map(digest));
});

test('the page counts 1s of multipart XHR sending and 0.5s of receipt wait only once', async t => {
  const r = controlledParts(t, { totalChunks: 1 });
  const reports = [];
  runInNewContext(readFileSync(new URL('../assets/js/upload-metrics.js', import.meta.url), 'utf8'), {
    window: r.browser, performance: { now: () => Date.now() },
    fetch: async (url, options) => { assert.equal(url, '/api/upload-metrics'); reports.push(JSON.parse(options.body)); },
  });
  const upload = r.app.drainUploadScheduler();
  await flush();
  assert.equal(r.writes.length, 1);
  t.mock.timers.tick(1000);
  r.writes[0].sent();
  t.mock.timers.tick(500);
  r.writes[0].reply();
  await upload;
  assert.equal(r.item.status, 'success');
  assert.equal(reports.length, 1);
  const { elapsedMs, transferMs, confirmMs, sentBytes } = reports[0];
  assert.deepEqual({ elapsedMs, transferMs, confirmMs, sentBytes },
    { elapsedMs: 1500, transferMs: 1000, confirmMs: 500, sentBytes: 1 });
});

test('pausing a Telegram virtual chunk mid-body sends abortedAttempt on resume; post-bodySent pause does not force sending release', async t => {
  const r = controlledParts(t, { totalChunks: 2 });
  const firstRun = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  assert.equal(r.writes.length, 1);
  const firstAttempt = r.controls.find(c => c.action === 'prepare').payload.attemptId;
  // Pause mid-body (loaded < size, bodySent === false).
  r.app.pauseUpload(r.item);
  await firstRun;
  assert.equal(r.item.status, 'paused');
  assert.equal(r.item.statusText, '已暂停');

  // Resume: prepare must carry abortedAttempt with allowSending=true for the aborted chunk.
  r.app.resumeUpload(r.item);
  const secondRun = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  const prepareCalls = r.controls.filter(c => c.action === 'prepare');
  assert.equal(prepareCalls.length, 2);
  assert.deepEqual(prepareCalls[1].payload.abortedAttempt, {
    attemptId: firstAttempt, chunkIndex: 0, allowSending: true,
  });
  assert.notEqual(prepareCalls[1].payload.attemptId, firstAttempt);

  // Now simulate all bytes already sent (bodySent === true) before pausing.
  r.writes[1].sent();
  r.app.pauseUpload(r.item);
  await secondRun;
  assert.equal(r.item.status, 'paused');

  // Resume again: must NOT pass allowSending=true because chunk bytes had already left the browser.
  r.app.resumeUpload(r.item);
  const thirdRun = r.start();
  await flush();
  const allPrepares = r.controls.filter(c => c.action === 'prepare');
  assert.equal(allPrepares.length, 3);
  assert.equal(allPrepares[2].payload.abortedAttempt, undefined);
  r.writes[2].reply();
  await flush();
  r.writes[3].reply();
  await thirdRun;
  assert.deepEqual(r.controls.at(-1).payload.partChecksums, [0, 1].map(digest));
});


test('staged completion retries an unavailable journal only on the same session', async t => {
  const { app, item, requests } = setup(t, { mode: 'webdav', chunked: true,
    firstCompleteReply: Response.json({ code: 'STAGED_COMMIT_UNAVAILABLE',
      retryable: true, error: 'journal unavailable' }, { status: 503 }) });
  const upload = app.drainUploadScheduler();
  await flush();
  t.mock.timers.tick(20_000);
  await upload;
  assert.deepEqual(requests, ['init', 'part', 'complete', 'complete']);
  assert.equal(item.status, 'success');
});

test('staged completion does not automatically replay a provider result unknown', async t => {
  const { app, item, requests } = setup(t, { mode: 'webdav', chunked: true,
    firstCompleteReply: Response.json({ code: 'UPLOAD_RESULT_UNKNOWN',
      retryable: false, error: 'check provider' }, { status: 409 }) });
  await app.drainUploadScheduler();
  assert.deepEqual(requests, ['init', 'part', 'complete']);
  assert.equal(item.status, 'error');
  assert.equal(item.outcomeUnknown, true);
  assert.equal(item.uploadId, 'existing-session');
});

test('workbench complete body stalls; missing original on same-ID replay stops instead of retransmitting', async t => {
  const manifests = [];
  const {app,item,requests} = setup(t, {mode:'r2',chunked:true,
    onControl(phase, payload) { if (phase === 'complete') manifests.push(structuredClone(payload)); },
    firstCompleteReply: {ok:true,json:()=>new Promise(()=>{})},
    laterCompleteReply: Response.json({code:'UPLOAD_EXPIRED'}, {status:404}),
  });
  const upload=app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests,['init','part','complete']);
  assert.equal(item.pendingComplete.uploadId, 'existing-session');
  t.mock.timers.tick(120000);
  await flush();
  await upload;
  assert.deepEqual(requests,['init','part','complete','complete']);
  assert.deepEqual(manifests[0],manifests[1]);
  assert.equal(item.outcomeUnknown,true);
  assert.equal(item.uploadId,'existing-session');
  assert.equal(item.abortControllers.size,0);
  assert.equal(item.inFlight,false);
});
