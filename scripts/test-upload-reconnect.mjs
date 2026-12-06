import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import uploadEngine from '../assets/js/upload-engine.js';

const source = readFileSync(new URL('../assets/js/index.js', import.meta.url), 'utf8');
const chunkSize = 5 * 1024 * 1024;

function setup(t, { mode = 'github', chunked = false, failAt = 'direct', httpError, prepareWait, interruptedResponse, firstPartPending = false, receiptHint } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const browser = Object.assign(new EventTarget(), {
    KVaultUploadEngine: uploadEngine,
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
      assert.equal(JSON.parse(options.body).uploadId, 'existing-session');
      request(phase);
      const firstAttempt = requests.indexOf(phase) === requests.length - 1;
      if (firstAttempt && phase === interruptedResponse) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError('Response stream interrupted')); },
        }));
      }
      if (phase === 'init') {
        return Response.json({ uploadId: 'existing-session', chunkSize, totalChunks: 2, uploadedChunks: firstPartPending ? [] : [0] });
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
        return { success: true, partNumber: 1, etag: 'part-1', nextPrepareWaitMs: receiptHint };
      }
      return { success: true, partNumber: 2, etag: 'part-2' };
    },
  });
  const file = new File([new Uint8Array(chunked ? chunkSize + 1 : 1)], 'test.bin');
  const item = app.createUploadTask(file, mode);
  if (chunked) Object.assign(item, { fileId: 'legacy-file-id', uploadId: 'existing-session', chunkSize });
  app.uploadingFiles.push(item);
  return { app, item, browser, navigator, connection, requests };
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
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['init', 'prepare']);
  assert.match(item.statusText, /等待频道可用/);
  t.mock.timers.tick(1000);
  await flush();
  t.mock.timers.tick(200);
  await upload;
  assert.deepEqual(requests, ['init', 'prepare', 'prepare', 'part', 'complete']);
  assert.equal(item.status, 'success');
});

test('Telegram retries an interrupted completion response in the existing session', async t => {
  const { app, item, requests } = setup(t, { mode: 'telegram', chunked: true, interruptedResponse: 'complete' });
  await app.drainUploadScheduler();
  assert.equal(item.status, 'success');
  assert.deepEqual(requests, ['init', 'prepare', 'part', 'complete', 'complete']);
});

for (const [label, receiptHint, expectedPrepareCount] of [
  ['hinted', 1200, 2], ['old server', undefined, 3], ['invalid hint', 100_000, 3],
]) {
  test(`Telegram ${label} upload preserves the channel wait and issues ${expectedPrepareCount} prepares`, async t => {
    const {app, item, requests} = setup(t, {mode:'telegram', chunked:true, firstPartPending:true, receiptHint});
    const upload = app.drainUploadScheduler();
    await flush();
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(requests.filter(x => x === 'part').length, 1);
    assert.equal(requests.filter(x => x === 'prepare').length, expectedPrepareCount - 1);
    t.mock.timers.tick(200);
    await upload;
    assert.equal(item.status, 'success');
    assert.equal(requests.filter(x => x === 'part').length, 2);
    assert.equal(requests.filter(x => x === 'prepare').length, expectedPrepareCount);
  });
}

test('pausing during a Telegram pacing hint sends no more requests', async t => {
  const {app, item, requests} = setup(t, {mode:'telegram', chunked:true, firstPartPending:true, receiptHint:1200});
  const upload = app.drainUploadScheduler();
  await flush();
  assert.deepEqual(requests, ['init','prepare','part']);
  app.pauseUpload(item);
  await upload;
  t.mock.timers.tick(2000);
  assert.equal(item.status, 'paused');
  assert.deepEqual(requests, ['init','prepare','part']);
});
