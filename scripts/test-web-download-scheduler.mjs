import { readAdminOptions } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const core = readFileSync(new URL('../assets/js/app-core.js', import.meta.url), 'utf8');
const downloadEngine = readFileSync(new URL('../assets/js/download-engine.js', import.meta.url), 'utf8');
const origin = 'https://vault.test';
const password = 'synthetic + & 密码';
const totalBytes = 9;
const largeFile = 300 * 1024 * 1024;
const etag = '"synthetic-v1"';

function testPage({ respond, picker, path = '/share.html', center, navigator = {}, clock = Date, beforeHandoff = () => {}, keepBatchDelayReferenced = false } = {}) {
  const anchors = [], calls = [], objects = new Map();
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      const url = 'blob:' + origin + '/test-' + objects.size;
      objects.set(url, blob);
      return url;
    }
    static revokeObjectURL(url) { objects.delete(url); }
  }
  const window = { location: new URL(origin + path), showSaveFilePicker: picker, KVaultTransferCenter: center };
  const document = {
    readyState: 'loading', addEventListener() {}, body: { appendChild() {} },
    createElement(tag) {
      assert.equal(tag, 'a');
      return {
        style: {}, setAttribute() {}, remove() {},
        click() { beforeHandoff(); anchors.push({ href: this.href, download: this.download, target: this.target }); },
      };
    },
  };
  const ctx = vm.createContext({
    window, document, navigator, crypto, URL: BrowserURL, Blob, DOMException, AbortController, ReadableStream, Date: clock,
    setTimeout(fn, delay) {
      const timer = setTimeout(fn, delay);
      // Opt in when the test awaits the real native handoff pacing timer.
      return keepBatchDelayReferenced && delay === 500 ? timer : timer.unref();
    }, clearTimeout,
    fetch(url, options) {
      calls.push({ url: new URL(url), ...options });
      return respond ? respond(calls.at(-1)) : assert.fail('download must not use fetch');
    },
  });
  vm.runInContext(core, ctx);
  vm.runInContext(downloadEngine, ctx);
  const quiet = input => ({ quiet: true, ...input });
  return { window, anchors, calls, objects, run: input => window.KVault.scheduleDownload(Array.isArray(input) ? input.map(quiet) : quiet(input)) };
}

function fileUrl() {
  const url = new URL('/file/sample.bin', origin);
  for (const [name, value] of Object.entries({ b: 'synthetic-bundle', password, preview: '1', dl: '1' })) {
    url.searchParams.set(name, value);
  }
  return url.href;
}

function assertAuth(target) {
  const url = new URL(target);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, '/file/sample.bin');
  assert.equal(url.searchParams.get('b'), 'synthetic-bundle');
  assert.equal(url.searchParams.get('password'), password);
  assert.equal(url.searchParams.has('preview'), false);
  return url;
}

function telegramResponse({ method, headers }) {
  const common = { ETag: etag, 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
  if (method === 'HEAD') return new Response(null, { headers: {
    ...common, 'Content-Length': String(totalBytes), 'X-KVault-Chunk-Lengths': '2,4,3',
  } });
  assert.equal(method, 'GET');
  assert.equal(headers['If-Range'], etag);
  const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
  assert.ok(range, 'Telegram GET must use a bounded range');
  const start = Number(range[1]), end = Number(range[2]);
  const bytes = Uint8Array.from({ length: end - start + 1 }, (_, i) => start + i);
  return new Response(bytes, { status: 206, headers: {
    ...common, 'Content-Length': String(bytes.length), 'Content-Range': `bytes ${start}-${end}/${totalBytes}`,
  } });
}

function oversizedTelegramProbe({ method }) {
  assert.equal(method, 'HEAD');
  return new Response(null, { headers: {
    'X-KVault-Storage': 'telegram-chunked', 'Accept-Ranges': 'bytes',
    'X-KVault-Chunk-Size': String(18 * 1024 * 1024), 'Content-Length': String(largeFile),
  } });
}

function liveScheduler({ supported = true, job, path = '/file/sample.bin', center } = {}) {
  const page = testPage({ path, center, picker: () => assert.fail('live mode must not open a picker') });
  page.window.KVaultTelegramLiveSession = { supported: () => supported };
  let prepared = 0;
  const launches = [];
  const scheduler = page.window.KVaultDownloadEngine.createScheduler({
    prepareResumableDownload(url) { prepared++; return { url, writable: null }; },
    downloadResumable(url, options) {
      launches.push({ url, options });
      return job?.(options) || { promise: Promise.resolve(options.liveTelegram
        ? { liveStream: true, size: 9 } : { size: 9 }), cancel() {}, pause() {}, resume() {} };
    },
  });
  const input = { url: fileUrl(), fileName: 'safe.bin', source: 'direct', telegram: true,
    liveTelegram: true, quiet: true, size: largeFile, headers: { 'X-Test-Scope': 'local-only' }, credentials: 'same-origin' };
  return { ...page, scheduler, input, launches, prepared: () => prepared };
}

test('explicit live single-file handoff skips legacy prepare/OPFS, deduplicates and waits for the job’s EOF', async () => {
  let finish;
  const center = downloadHistory();
  const page = liveScheduler({ center, job: () => ({
    cancel() {}, pause() {}, resume() {}, promise: new Promise(resolve => { finish = resolve; }),
  }) });
  const schedule = page.scheduler.scheduleDownload;
  let settled = false;
  const result = schedule({ ...page.input, trackTransfer: true }).then(outcome => { settled = true; return outcome; });
  assert.equal(page.prepared(), 0);
  assert.equal(page.launches.length, 1);
  const { url, options } = page.launches[0];
  assert.equal(assertAuth(url).searchParams.get('downloadMode'), 'tg-live');
  assert.equal(new URL(url).searchParams.get('downloadSource'), 'direct');
  assert.equal(options.writable, null);
  assert.equal(options.liveTelegram, true);
  assert.equal(options.headers, page.input.headers);
  assert.equal(options.credentials, 'same-origin');
  assert.equal((await schedule(page.input)).kind, 'duplicate');
  assert.equal(settled, false);
  finish({ liveStream: true, size: 9 });
  const outcome = await result;
  assert.deepEqual([outcome.kind, outcome.method, outcome.size], ['handed-off', 'telegram-live', 9]);
  assert.deepEqual(center.events, [], 'even an authenticated share must not publish to admin history');
  assert.deepEqual(page.anchors, [], 'the scheduler never hands off the authorized source URL');
  assert.equal(page.launches.length, 1);
  assert.equal(page.scheduler.getState().activeCount, 0);
});

test('Android handoff probes once and submits a clean HTTP URL only after the server confirms support', async () => {
  const path = '/file/sample.bin';
  const input = { url: origin + path + '?dl=1&preview=1&unrelated=private#fragment', source: 'direct',
    telegram: true, liveTelegram: true, liveAttachment: true, fileName: '演讲.mp4', size: totalBytes };
  for (const supported of [true, false]) {
    const page = testPage({ path, navigator: { userAgent: 'Android; wv) Via/5.0' }, respond(call) {
      assert.equal(call.method, 'HEAD');
      assert.equal(call.url.searchParams.get('downloadMode'), 'tg-attachment');
      const response = telegramResponse(call);
      if (supported) response.headers.set('X-KVault-Telegram-Attachment', '1');
      return response;
    } });
    page.window.isSecureContext = true;
    const result = await page.run(input);
    assert.equal(page.calls.length, 1);
    if (!supported) {
      assert.equal(result.kind, 'live-unavailable');
      assert.deepEqual(page.anchors, []);
      continue;
    }
    assert.deepEqual([result.kind, result.method], ['handed-off', 'telegram-attachment']);
    const [anchor] = page.anchors;
    const url = new URL(anchor.href);
    assert.equal(url.origin + url.pathname, origin + path);
    assert.equal(url.hash, '');
    assert.deepEqual(Object.fromEntries(url.searchParams), { dl: '1', downloadMode: 'tg-attachment', tgVersion: etag });
    assert.equal(anchor.download, input.fileName);
    assert.equal((await page.run(input)).kind, 'duplicate');
    assert.equal(page.anchors.length, 1);
    assert.equal(page.calls.length, 1);
  }
});

test('live unsupported, aborted and uncertain attempts never automatically choose another method', async () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  for (const [error, kind, attempted] of [
    [{ code: 'LIVE_STREAM_UNAVAILABLE', attachmentAttempted: false, reason: 'disabled' }, 'live-unavailable', false],
    [{ code: 'LIVE_STREAM_UNAVAILABLE', attachmentAttempted: true }, 'interrupted', true],
    [{ name: 'AbortError', attachmentAttempted: true }, 'cancelled', true],
    [{ kind: 'version', attachmentAttempted: true }, 'interrupted', true],
    [{ status: 403, attachmentAttempted: false }, 'failed', false],
  ]) {
    const page = liveScheduler({ job: options => ({ cancel() {}, promise: options.liveTelegram
      ? Promise.reject(Object.assign(new Error(fileUrl() + ' · 下载编号 ' + id), error))
      : Promise.resolve({ size: 9 }) }) });
    const result = await page.scheduler.scheduleDownload(page.input);
    assert.equal(result.kind, kind);
    assert.equal(result.attachmentAttempted, attempted);
    assert.equal(result.feedback.id, id);
    assert.doesNotMatch(result.feedback.message, /password|https?:|synthetic/i);
    assert.deepEqual([page.prepared(), page.launches.length, page.anchors.length], [0, 1, 0]);
    assert.equal(page.scheduler.getState().activeCount, 0);
    // A separate click can use an old mode; a stale URL marker can't poison its HEAD.
    const plain = await page.scheduler.scheduleDownload({ ...page.input, liveTelegram: false, url: fileUrl() + '&downloadMode=tg-live' });
    assert.equal(plain.kind, 'saved');
    assert.equal(page.prepared(), 1);
    assert.equal(new URL(page.launches[1].url).searchParams.has('downloadMode'), false);
  }
  const noStream = liveScheduler({ supported: false });
  assert.equal((await noStream.scheduler.scheduleDownload(noStream.input)).kind, 'live-unavailable');
  assert.deepEqual([noStream.prepared(), noStream.launches.length], [0, 0]);
  const invalidSuccess = liveScheduler({ job: () => ({ cancel() {}, promise: Promise.resolve({ fallbackNative: true }) }) });
  assert.equal((await invalidSuccess.scheduler.scheduleDownload(invalidSuccess.input)).kind, 'interrupted');
  assert.equal(invalidSuccess.anchors.length, 0);
});

test('ordinary buttons, review, non-landing pages and selections including one-element batches stay on legacy paths', async () => {
  for (const [path, type] of [
    ['/file/sample.bin', 'no-option'], ['/file/sample.bin', 'one-in-array'], ['/file/sample.bin', 'two-in-array'],
    ['/share.html', 'not-landing'], ['/api/manage/collect', 'review'],
  ]) {
    const page = liveScheduler({ path });
    const input = { ...page.input };
    if (type === 'review') input.url = origin + '/api/manage/collect?download=fixture';
    if (type === 'no-option') delete input.liveTelegram;
    const selection = type === 'one-in-array' ? [input] : type === 'two-in-array' ? [input, input] : input;
    await page.scheduler.scheduleDownload(selection);
    assert.equal(page.prepared(), type === 'two-in-array' ? 2 : 1);
    assert.ok(page.launches.every(entry => !entry.options.liveTelegram && !new URL(entry.url).searchParams.has('downloadMode')));
  }
});

test('known ordinary storage is handed directly to the browser with authorization intact', async () => {
  const page = testPage();
  const result = await page.run({ url: fileUrl(), file: { metadata: { storageType: 'r2' } }, fileName: 'saved.bin' });
  assert.equal(result.kind, 'handed-off');
  assert.equal(result.method, 'native');
  assert.equal(page.calls.length, 0);
  assert.equal(page.anchors.length, 1);
  assert.equal(page.anchors[0].download, 'saved.bin');
  assert.equal(assertAuth(page.anchors[0].href).searchParams.get('dl'), '1');
});

test('unknown storage probes once and saves Telegram bytes using the manifest boundaries', async () => {
  const page = testPage({ respond: telegramResponse });
  const result = await page.run({ url: fileUrl(), source: 'share', fileName: 'complete.bin', maxConcurrency: 1 });
  assert.equal(result.kind, 'saved');
  assert.equal(result.size, totalBytes);
  assert.deepEqual(page.calls.map(({ method, headers }) => [method, headers.Range]), [
    ['HEAD', undefined], ['GET', 'bytes=0-1'], ['GET', 'bytes=2-5'], ['GET', 'bytes=6-8'],
  ]);
  for (const call of page.calls) {
    const url = assertAuth(call.url);
    assert.equal(url.searchParams.has('dl'), false);
    assert.equal(url.searchParams.get('downloadSource'), 'share');
    assert.equal(call.credentials, 'include');
  }
  assert.equal(page.anchors.length, 1);
  assert.equal(page.anchors[0].download, 'complete.bin');
  const blob = page.objects.get(page.anchors[0].href);
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('batch downloads of unclassified history files release payloads but retain their receipts', async () => {
  const page = testPage({ path: '/?view=transfers', respond: ({ url, method }) => {
    const body = url.pathname.endsWith('/a') ? 'first' : 'second';
    return new Response(method === 'HEAD' ? null : body, { headers: {
      'X-KVault-Storage': 'r2', 'Content-Length': String(body.length),
    } });
  } });
  const files = ['a', 'b'].map(name => ({
    url: '/file/' + name, fileName: name, file: { storageMode: '' }, source: 'home',
  }));
  const batch = await page.run(files);
  assert.equal(batch.kind, 'batch');
  assert.equal(batch.notStarted, 0);
  assert.deepEqual(page.anchors.map(a => a.download), ['a', 'b']);
  assert.deepEqual(page.calls.map(c => c.method), ['HEAD', 'GET', 'HEAD', 'GET']);
  for (const [i, expected] of ['first', 'second'].entries()) {
    const receipt = batch.outcomes[i];
    assert.equal(receipt.kind, 'saved');
    assert.equal(receipt.size, expected.length);
    assert.equal(receipt.details.metrics.receivedBytes, expected.length);
    assert.equal(await page.objects.get(page.anchors[i].href).text(), expected);
    assert.equal(receipt.details.blob, null, 'the batch receipt must not pin its saved payload');
  }
  const single = await page.run(files[0]);
  assert.equal(single.kind, 'saved');
  assert.equal(await single.details.blob.text(), 'first', 'single downloads keep their existing result');
});

test('authorization failures during HEAD or Range GET never fall back to a native GET', async () => {
  for (const deniedMethod of ['HEAD', 'GET']) {
    const status = deniedMethod === 'HEAD' ? 401 : 403;
    const page = testPage({ respond: request => request.method === deniedMethod
      ? new Response(null, { status }) : telegramResponse(request) });
    const result = await page.run({ url: fileUrl(), telegram: true, maxConcurrency: 1 });
    assert.equal(result.kind, 'failed');
    assert.equal(result.error.status, status);
    assert.deepEqual(page.calls.map(({ method }) => method), deniedMethod === 'HEAD' ? ['HEAD'] : ['HEAD', 'GET']);
    assert.equal(page.anchors.length, 0);
    for (const call of page.calls) assertAuth(call.url);
  }
});

test('a successful ordinary-storage probe allows fallback without dropping protected query fields', async () => {
  const page = testPage({ respond: ({ method }) => {
    assert.equal(method, 'HEAD');
    return new Response(null, { headers: { 'X-KVault-Storage': 'r2', 'Content-Length': '9' } });
  } });
  const result = await page.run({ url: fileUrl(), telegram: true, source: 'preview' });
  assert.equal(result.kind, 'handed-off');
  assert.equal(result.reason, 'storage-moved');
  assert.deepEqual(page.calls.map(({ method }) => method), ['HEAD']);
  assert.equal(page.anchors.length, 1);
  const url = assertAuth(page.anchors[0].href);
  assert.equal(url.searchParams.get('dl'), '1');
  assert.equal(url.searchParams.get('downloadSource'), 'preview');
});

test('oversized Telegram cannot fall back to an unbounded browser request', async () => {
  const page = testPage({ respond: oversizedTelegramProbe });
  const result = await page.run({ url: fileUrl() });
  assert.equal(result.kind, 'needs-location');
  assert.equal(result.retry, null);
  assert.deepEqual(page.calls.map(({ method }) => method), ['HEAD']);
  assert.equal(page.anchors.length, 0);
});

test('batch stops before the next file when the current Telegram file requires a save location', async () => {
  const page = testPage({ respond: oversizedTelegramProbe });
  const result = await page.run([
    { url: fileUrl(), fileName: 'large.bin' },
    { url: '/file/ordinary.bin', file: { storageType: 'r2' } },
  ]);
  assert.equal(result.kind, 'batch');
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].kind, 'needs-location');
  assert.equal(result.notStarted, 1);
  assert.deepEqual(page.calls.map(({ method }) => method), ['HEAD']);
  assert.equal(page.anchors.length, 0, 'no later item or unsafe fallback is handed to the browser');
});

test('collect review handoff navigates once; its direct Telegram landing saves through bounded ranges', async () => {
  const review = new URL('/api/manage/collect', origin);
  review.searchParams.set('download', '0123456789abcdef0123456789abcdef');
  const button = testPage();
  const handoff = await button.run({ url: review.href, fileName: 'review.bin' });
  assert.equal(handoff.kind, 'handed-off');
  assert.equal(handoff.method, 'native');
  assert.equal(button.calls.length, 0);
  assert.deepEqual(button.anchors, [{ href: review.href, download: undefined, target: '_blank' }]);

  const direct = testPage({ respond: telegramResponse });
  const result = await direct.run({ url: button.anchors[0].href, source: 'direct', telegram: true,
    fileName: 'review.bin', maxConcurrency: 1 });
  assert.equal(result.kind, 'saved');
  assert.equal(result.size, totalBytes);
  assert.deepEqual(direct.calls.map(({ method, headers }) => [method, headers.Range]), [
    ['HEAD', undefined], ['GET', 'bytes=0-1'], ['GET', 'bytes=2-5'], ['GET', 'bytes=6-8'],
  ]);
  for (const call of direct.calls) {
    assert.equal(call.url.origin, origin);
    assert.equal(call.url.pathname, review.pathname);
    assert.equal(call.url.searchParams.get('download'), review.searchParams.get('download'));
    assert.equal(call.url.searchParams.get('downloadSource'), 'direct');
    assert.equal(call.credentials, 'include');
  }
  assert.equal(direct.anchors.length, 1);
  assert.ok(direct.objects.has(direct.anchors[0].href), 'save a local blob rather than reopening review');

  const denied = testPage({ respond: ({ method }) => {
    assert.equal(method, 'HEAD');
    return new Response(null, { status: 401 });
  } });
  const failure = await denied.run({ url: review.href, source: 'direct', telegram: true });
  assert.equal(failure.kind, 'failed');
  assert.equal(failure.error.status, 401);
  assert.equal(denied.calls.length, 1);
  assert.equal(denied.anchors.length, 0);
});

test('local blob and a cancelled picker never make a network request', async () => {
  let picked = 0;
  const page = testPage({ picker: async () => { picked++; throw new DOMException('closed', 'AbortError'); } });
  const blob = new Blob(['fixture']);
  const local = await page.run({ blob, fileName: 'local.bin' });
  assert.equal(local.kind, 'handed-off');
  assert.equal(local.method, 'blob');
  assert.equal(page.anchors[0].download, 'local.bin');
  assert.equal(page.objects.get(page.anchors[0].href), blob);
  const transfer = page.run({ telegram: true, size: largeFile, url: fileUrl() });
  assert.equal(picked, 1, 'picker begins in the initiating call, before any network probe');
  const cancelled = await transfer;
  assert.equal(cancelled.kind, 'save-cancelled');
  assert.equal(page.calls.length, 0);
  assert.equal(page.anchors.length, 1);
});

test('download-engine bridges onto KVault regardless of script load order and binds click guard once', () => {
  let listeners = 0;
  const document = {
    readyState: 'complete',
    body: { appendChild() {} },
    createElement() { return { style: {}, setAttribute() {}, className: '' }; },
    addEventListener(type) { if (type === 'click') listeners++; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  const window = { location: new URL(origin + '/upload.html') };
  const ctx = vm.createContext({ window, document, navigator: {}, URL, setTimeout: () => 0, clearTimeout() {} });
  // Load download-engine.js BEFORE app-core.js to verify reverse load order.
  vm.runInContext(downloadEngine, ctx);
  vm.runInContext(core, ctx);
  assert.equal(typeof window.KVaultDownloadEngine?.createScheduler, 'function');
  assert.equal(window.KVault.scheduleDownload, window.KVaultDownloadEngine.scheduleDownload);
  assert.equal(window.KVault.downloadResumable, window.KVaultDownloadEngine.downloadResumable);
  assert.equal(window.KVault.guardDownload, window.KVaultDownloadEngine.guardDownload);
  // Repeated installDownloadGuard calls on the same document must be idempotent.
  window.KVault.installDownloadGuard(document);
  window.KVaultDownloadEngine.installDownloadGuard(document);
  assert.equal(listeners, 1, 'installDownloadGuard must bind click listener at most once per document');
});

test('createScheduler instances isolate active download state and expose clean getState/reset', async () => {
  const window = { location: new URL(origin + '/admin.html') };
  const document = { readyState: 'loading', addEventListener() {}, body: { appendChild() {} } };
  const ctx = vm.createContext({ window, document, navigator: {}, URL, Blob, AbortController, setTimeout, clearTimeout });
  vm.runInContext(downloadEngine, ctx);
  let release;
  const schedulerA = window.KVaultDownloadEngine.createScheduler({
    prepareResumableDownload: async url => ({ url, writable: null }),
    downloadResumable: () => ({ promise: new Promise(resolve => { release = resolve; }), cancel() {} }),
    notify() {},
  });
  const schedulerB = window.KVaultDownloadEngine.createScheduler({
    prepareResumableDownload: async url => ({ url, writable: null }),
    downloadResumable: () => ({ promise: Promise.resolve({ ok: true, size: 1 }), cancel() {} }),
    notify() {},
  });
  const pending = schedulerA.scheduleDownload({ url: '/file/telegram:a.bin', telegram: true, quiet: true });
  await new Promise(setImmediate);
  assert.deepEqual({ ...schedulerA.getState() }, { activeCount: 1, batchActive: false });
  assert.deepEqual({ ...schedulerB.getState() }, { activeCount: 0, batchActive: false });
  assert.equal((await schedulerA.scheduleDownload({ url: '/file/telegram:b.bin', telegram: true, quiet: true })).kind, 'duplicate');
  assert.equal((await schedulerB.scheduleDownload({ url: '/file/telegram:b.bin', telegram: true, quiet: true })).kind, 'saved');
  release({ ok: true, size: 2 });
  assert.equal((await pending).kind, 'saved');
  assert.deepEqual({ ...schedulerA.getState() }, { activeCount: 0, batchActive: false });
});

// Observe the scheduler's public presentation contract, not an alternate transport.
function downloadHistory() {
  const rows = [], events = [];
  return { rows, events, begin(seed) {
    const row = { ...seed };
    rows.push(row);
    events.push({ type: 'begin', ...seed });
    return { update(patch) { Object.assign(row, patch); events.push({ type: 'update', ...patch }); },
      finish(patch) { Object.assign(row, patch); events.push({ type: 'finish', ...patch }); } };
  } };
}

test('admin file and collection actions reuse the scheduler; native handoffs stay unconfirmed and deduplicated', async () => {
  const center = downloadHistory();
  const { window, calls, anchors } = testPage({ path: '/admin/files', center });
  const notices = [];
  const admin = Object.assign(readAdminOptions({ KVault: window.KVault }).methods, {
    baseURL: origin, telegramDownload: null, entryName: f => f.metadata.fileName, showToast: msg => notices.push(msg),
  });
  const file = { name: 'storage-key', metadata: { storageType: 'r2', fileName: '目录清单.txt', fileSize: 42 } };
  const promise = admin.downloadEntry(file);
  assert.equal(anchors.length, 1, 'click is handed off synchronously without waiting for history');
  assert.equal((await promise).kind, 'handed-off');
  assert.equal(notices.length, 0, 'the center already announces the browser handoff');
  assert.equal((await admin.downloadEntry(file)).kind, 'duplicate');
  assert.equal(notices.length, 1, 'deduplicated attempts still explain why no new task was added');
  vm.runInNewContext(readFileSync(new URL('../assets/js/collect-admin.js', import.meta.url), 'utf8'), { window });
  assert.equal((await window.KVaultCollectAdmin.methods.downloadCollectEntry({ id: 'private-review-key', name: '审核.pdf' })).kind, 'handed-off');
  assert.deepEqual(center.rows.map(r => [r.kind, r.name, r.status, r.progress]), [
    ['download', '目录清单.txt', 'handed-off', null], ['download', '审核.pdf', 'handed-off', null],
  ]);
  assert.match(center.rows[1].detail, /检查.*新标签页/);
  assert.deepEqual(center.events.map(e => e.type), ['begin', 'finish', 'begin', 'finish']);
  assert.doesNotMatch(JSON.stringify(center.events), /storage-key|private-review-key|https?:|\/api\//);
  assert.equal(calls.length, 0);
  assert.equal(anchors.length, 2);
});

test('ordinary native handoffs keep a listed empty file distinct from an unknown size', async () => {
  const center = downloadHistory();
  const page = testPage({ path: '/admin/files', center });
  for (const [name, metadata, expected] of [
    ['empty.bin', { storageType: 'r2', fileSize: 0 }, 0],
    ['empty-text.bin', { storageType: 's3', fileSize: '0' }, 0],
    ['known.bin', { storageType: 'r2', fileSize: 42 }, 42],
    ['unknown.bin', { storageType: 'r2' }, null],
    ['unset.bin', { storageType: 'r2', fileSize: null }, null],
  ]) {
    // Some callers supply size: 0 to mean that no length has been established.
    const result = await page.run({ url: '/file/' + name, fileName: name, size: 0, file: { metadata } });
    assert.equal(result.kind, 'handed-off');
    const row = center.rows.at(-1);
    assert.deepEqual([row.name, row.total, row.status, row.progress], [name, expected, 'handed-off', null]);
    assert.match(row.detail, /浏览器下载记录/);
  }
  assert.deepEqual(page.anchors.map(a => a.download), ['empty.bin', 'empty-text.bin', 'known.bin', 'unknown.bin', 'unset.bin']);
  assert.equal(page.calls.length, 0, 'no extra network request or completion claim for a native handoff');
});

test('the admin card cannot finish until the file writer closes; switching sections sends no requests', async () => {
  const center = downloadHistory();
  let picked = 0, closing, release;
  const atClose = new Promise(resolve => { closing = resolve; });
  const canClose = new Promise(resolve => { release = resolve; });
  const page = testPage({ path: '/admin', center, respond: telegramResponse, picker: () => {
    picked++;
    return { createWritable: () => ({ write() {}, truncate() {}, async close() { closing(); await canClose; } }) };
  } });
  const done = page.run({ url: fileUrl(), fileName: '带 空格.bin', size: largeFile, telegram: true, maxConcurrency: 1 });
  assert.equal(picked, 1);
  assert.equal(center.rows.length, 1);
  await atClose;
  const row = center.rows[0], requests = page.calls.length;
  assert.equal(row.status, 'running');
  assert.equal(row.total, totalBytes, 'the authoritative HEAD replaces the stale listing size');
  assert.ok(row.progress < 100);
  assert.equal(row.onCancel, null, 'do not offer an impossible cancellation during local commit');
  page.window.location.pathname = '/admin/transfers';
  await new Promise(setImmediate);
  assert.equal(page.calls.length, requests);
  release();
  assert.equal((await done).kind, 'saved');
  assert.equal(center.rows.length, 1);
  assert.deepEqual([row.bytes, row.total, row.progress, row.status], [9, 9, 100, 'done']);
  assert.match(row.detail, /已写入所选文件/);
  assert.doesNotMatch(JSON.stringify(center.events), /synthetic-bundle|password|sample\.bin/i);
  assert.deepEqual(page.calls.map(call => call.method), ['HEAD', 'GET', 'GET', 'GET']);
});

test('single Telegram web downloads grow only on pinned bodies and respect transport and caller limits', async () => {
  const MiB = 1024 ** 2, span = 18 * MiB, size = 13 * span;
  for (const [source, protocol, cap, expected, pinned = true] of [
    ['share', 'http/1.1', undefined, 6],
    ['share', 'h2', undefined, 3, false],
    ['preview', 'h2', undefined, 12],
    ['show', 'h3', 5, 5],
    ['admin', 'h3', undefined, 12],
    ['home', '', undefined, 6],
  ]) {
    const readers = [];
    const page = testPage({ respond(req) {
      const common = { ...(pinned && { ETag: etag }), 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
        'X-KVault-Path-Prefetch': '1' };
      if (req.method === 'HEAD') return new Response(null, { headers: {
        ...common, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span),
      } });
      const start = readers.length * span;
      return new Response(new ReadableStream({ start(c) { readers.push(c); } }), { status: 206,
        headers: { ...common, 'Content-Range': `bytes ${start}-${start + span - 1}/${size}` } });
    } });
    page.window.performance = { getEntriesByType: type => type === 'navigation' ? [{ nextHopProtocol: protocol }] : [] };
    let job;
    const result = page.run({ url: fileUrl(), source, telegram: source !== 'show', maxConcurrency: cap,
      onJob(handle) { job = handle; } });
    await new Promise(setImmediate);
    try {
      assert.equal(readers.length, 3, 'no extra requests before data arrives');
      // No body finishes. Each newly admitted lane has to provide its own sample.
      for (let i = 0; i < readers.length; i++) {
        readers[i].enqueue(new Uint8Array(MiB));
        await new Promise(setImmediate);
      }
      assert.equal(readers.length, expected, source);
      assert.equal(page.calls[0].headers['X-KVault-Download-Start'], source === 'show' ? undefined : '1');
      for (const [i, req] of page.calls.slice(1).entries()) {
        assertAuth(req.url);
        assert.equal(req.headers.Range, `bytes=${i * span}-${(i + 1) * span - 1}`);
        assert.equal(req.headers['If-Range'], pinned ? etag : undefined);
        const distance = req.headers['X-KVault-Path-Prefetch'];
        if (distance !== undefined) assert.match(distance, /^[1-6]$/);
      }
    } finally { job.cancel(); }
    assert.equal((await result).kind, 'cancelled');
    assert.ok(page.calls.slice(1).every(call => call.signal.aborted));
    assert.equal(page.anchors.length, 0);
  }
});

test('a single Telegram download in the transfer list overlaps 18 MiB parts on low-memory devices', async () => {
  const MiB = 1024 ** 2, span = 18 * MiB, size = 4 * span;
  for (const source of ['admin', 'home']) {
    const center = downloadHistory(), readers = [];
    const page = testPage({ path: '/admin/files', center, navigator: { deviceMemory: 4 }, respond(req) {
      const common = { ETag: etag, 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
        'X-KVault-Path-Prefetch': '1' };
      if (req.method === 'HEAD') return new Response(null, { headers: {
        ...common, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span),
      } });
      const start = readers.length * span, end = start + span - 1;
      assert.equal(req.headers.Range, `bytes=${start}-${end}`);
      assert.equal(req.headers['If-Range'], etag);
      return new Response(new ReadableStream({ start(c) { readers.push(c); } }), { status: 206,
        headers: { ...common, 'Content-Range': `bytes ${start}-${end}/${size}` } });
    } });
    page.window.performance = { getEntriesByType: () => [{ nextHopProtocol: 'h2' }] };
    page.window.document = { getElementById: () => ({ dataset: { authState: 'admin' }, hasAttribute: () => true }) };
    const input = { url: '/file/telegram:large.bin', source, file: { storageMode: 'telegram', size },
      maxConcurrency: 3, allowStart: () => true, observeNativeAdmin: () => true };
    const job = page.run(source === 'home' ? [input] : input);
    await new Promise(setImmediate);
    page.window.location.pathname = '/admin/transfers';
    const row = center.rows[0];
    try {
      assert.equal(readers.length, 1, 'offset the two cold starts until the first response produces bytes');
      readers[0].enqueue(new Uint8Array(MiB));
      await new Promise(setImmediate);
      assert.equal(row.bytes, MiB);
      assert.equal(readers.length, 2, 'start the adjacent Range without waiting for the first EOF');
      assert.equal(page.calls[0].headers['X-KVault-Path-Prefetch'], '2');
      assert.equal(page.calls[1].headers['X-KVault-Path-Prefetch'], '2', 'warm the next window, not the delayed sibling');
      assert.equal(center.rows.length, 1);
    } finally { row.onCancel(); }
    assert.equal((await job).kind, 'cancelled');
    assert.ok(page.calls.slice(1).every(call => call.signal.aborted));
    assert.equal(page.anchors.length, 0);
  }
});

test('the admin card pauses, resumes and cancels the same Range job without falling back to a browser GET', async () => {
  const center = downloadHistory();
  let started;
  const atRange = new Promise(resolve => { started = resolve; });
  const page = testPage({ path: '/admin/files', center, respond: req => {
    if (req.method === 'HEAD') return telegramResponse(req);
    const response = telegramResponse(req);
    return new Response(new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(0)); started(); } }),
      { status: response.status, headers: response.headers });
  } });
  const first = page.run({ url: fileUrl(), telegram: true, fileName: '控制.bin', maxConcurrency: 1 });
  await atRange;
  await new Promise(setImmediate);
  const row = center.rows[0];
  assert.equal(row.bytes, 1);
  assert.equal(row.total, totalBytes);
  row.onPause();
  assert.equal(row.status, 'paused');
  await new Promise(setImmediate);
  row.onResume();
  assert.equal(row.status, 'running');
  row.onCancel();
  assert.equal((await first).kind, 'cancelled');
  assert.equal(row.status, 'cancelled');
  assert.equal(center.rows.length, 1);
  assert.equal(page.anchors.length, 0);
  assert.equal(page.calls.filter(r => r.method === 'HEAD').length, 1);
});

test('ordinary browser fallback shows the confirmed size instead of stale listing metadata', async () => {
  const center = downloadHistory();
  const page = testPage({ path: '/admin/files', center, respond: req => {
    assert.equal(req.method, 'HEAD');
    return new Response(null, { headers: { 'Content-Length': String(largeFile), 'X-KVault-Storage': 'r2' } });
  } });
  const result = await page.run({ url: '/file/ordinary-large.bin', fileName: 'ordinary-large.bin',
    accelerated: true, size: 42, file: { metadata: { storageType: 'r2', fileSize: 42 } } });
  assert.deepEqual([result.kind, result.method, result.reason], ['handed-off', 'native', 'exceeds-blob-budget']);
  assert.equal(Object.hasOwn(result, 'size'), false, 'presentation does not change the native handoff outcome');
  assert.deepEqual(page.calls.map(call => call.method), ['HEAD']);
  assert.equal(page.anchors.length, 1);
  assert.equal(page.anchors[0].download, 'ordinary-large.bin');
  assert.equal(center.rows.length, 1);
  const row = center.rows[0];
  assert.deepEqual([row.total, row.status, row.progress], [largeFile, 'handed-off', null]);
  assert.equal(row.bytes, undefined, 'no managed bytes were received');
  assert.match(row.detail, /浏览器下载记录/);
});

test('fallback handoff limit remembers only successful identical browser URLs and settles queued repeats', async () => {
  const center = downloadHistory();
  let fail = true;
  const page = testPage({
    path: '/admin/files', center, clock: class extends Date { static now() { return 123456; } },
    keepBatchDelayReferenced: true,
    beforeHandoff() { if (fail) throw new Error('browser refused dispatch'); },
    respond: req => {
      assert.equal(req.method, 'HEAD');
      return new Response(null, { headers: { 'X-KVault-Storage': 'r2', 'Content-Length': '9' } });
    },
  });
  const file = { url: fileUrl(), fileName: 'same.bin', source: 'admin', telegram: true };
  assert.equal((await page.run(file)).kind, 'failed');
  assert.equal(page.anchors.length, 0);
  fail = false;
  const different = new URL(file.url);
  different.searchParams.set('b', 'other-synthetic-bundle');
  const result = await page.run([file, file, { ...file, url: different.href, fileName: 'other.bin' }]);
  assert.deepEqual(Array.from(result.outcomes, item => item.kind), ['handed-off', 'duplicate', 'handed-off']);
  assert.equal(result.notStarted, 0);
  assert.deepEqual(page.calls.map(c => c.method), ['HEAD', 'HEAD', 'HEAD', 'HEAD']);
  assert.deepEqual(page.anchors.map(a => a.download), ['same.bin', 'other.bin']);
  assert.equal(new URL(page.anchors[0].href).searchParams.get('b'), 'synthetic-bundle');
  assert.equal(new URL(page.anchors[1].href).searchParams.get('b'), 'other-synthetic-bundle');
  assert.ok(page.anchors.every(a => new URL(a.href).searchParams.get('password') === password));
  assert.deepEqual(center.rows.map(r => r.status), ['failed', 'handed-off', 'cancelled', 'handed-off']);
  assert.match(center.rows[2].detail, /未重复启动/);
});

test('ordinary local writer failure preserves the known save error in transfer feedback', async () => {
  for (const [fault, detail] of [
    [new DOMException('local fixture pressure', 'QuotaExceededError'), /可用存储不足.*保存位置/],
    [new Error('private-fixture-path'), /本地文件写入失败.*保存位置/],
  ]) {
    const center = downloadHistory();
    let writes = 0, aborts = 0, closes = 0, picks = 0;
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const headers = { ETag: '"ordinary-file"', 'Content-Length': String(bytes.length) };
    const page = testPage({ path: '/admin/files', center, picker: () => {
      picks++;
      return { createWritable: () => ({ write() { writes++; throw fault; }, abort() { aborts++; }, close() { closes++; } }) };
    }, respond: req => {
      assert.ok(req.method === 'HEAD' || req.method === 'GET');
      return new Response(req.method === 'HEAD' ? null : bytes, { headers });
    } });
    const result = await page.run({ url: '/file/ordinary.bin', fileName: 'ordinary.bin',
      accelerated: true, size: largeFile, file: { metadata: { storageType: 'r2' } } });
    assert.equal(result.kind, 'failed');
    assert.equal(result.error.kind, 'disk');
    assert.deepEqual([picks, writes, aborts, closes, page.anchors.length], [1, 1, 1, 0, 0]);
    assert.deepEqual(page.calls.map(call => call.method), ['HEAD', 'GET']);
    assert.equal(center.rows.length, 1);
    const row = center.rows[0];
    assert.equal(row.status, 'failed');
    assert.notEqual(row.progress, 100);
    assert.equal(typeof row.onRetry, 'function', 'retry is still an explicit user action');
    assert.match(row.detail, detail);
    assert.doesNotMatch(row.detail, /private-fixture-path|local fixture pressure|网络/);
  }
});

test('ordinary download reports a confirmed version change instead of an unrelated network failure', async () => {
  const center = downloadHistory();
  let version = 1;
  const page = testPage({ path: '/admin/files', center, respond: req => {
    // The same ordinary file is replaced between each HEAD and GET. Each reply
    // is a complete valid representation with its own stable version.
    if (req.method === 'GET') version++;
    const bytes = Uint8Array.of(1, 2, 3, version);
    const headers = { ETag: '"ordinary-v' + version + '"', 'Content-Length': String(bytes.length) };
    return new Response(req.method === 'HEAD' ? null : bytes, { headers });
  } });
  const result = await page.run({ url: '/file/changing.bin', fileName: 'changing.bin',
    accelerated: true, size: 4, file: { metadata: { storageType: 'r2', fileSize: 4 } } });
  assert.equal(result.kind, 'failed');
  assert.equal(result.error.kind, 'version');
  assert.equal(result.error.message, '下载期间文件版本已改变');
  assert.deepEqual(page.calls.map(call => call.method), ['HEAD', 'GET', 'HEAD', 'GET']);
  assert.equal(page.anchors.length, 0);
  assert.equal(page.objects.size, 0);
  assert.equal(center.rows.length, 1);
  assert.equal(center.rows[0].status, 'failed');
  assert.notEqual(center.rows[0].progress, 100);
  assert.equal(typeof center.rows[0].onRetry, 'function');
  assert.match(center.rows[0].detail, /文件版本已改变.*刷新.*下载/);
});

test('managed ordinary downloads show offline waits and recover without changing their GET', { timeout: 5000 }, async () => {
  const center = downloadHistory(), navigator = { onLine: false }, listeners = new Map();
  const head = Promise.withResolvers(), reading = Promise.withResolvers();
  const data = Uint8Array.of(1, 2, 3, 4);
  const page = testPage({ path: '/admin/files', center, navigator, respond: async req => {
    const headers = { 'X-KVault-Storage': 'r2', 'Content-Length': String(data.length) };
    if (req.method === 'HEAD') { await head.promise; return new Response(null, { headers }); }
    return new Response(new ReadableStream({ start(controller) { reading.resolve(controller); } }), { headers });
  } });
  page.window.addEventListener = (name, fn) => { (listeners.get(name) || listeners.set(name, new Set()).get(name)).add(fn); };
  page.window.removeEventListener = (name, fn) => listeners.get(name)?.delete(fn);
  const connection = online => {
    navigator.onLine = online;
    for (const fn of listeners.get(online ? 'online' : 'offline') || []) fn();
  };
  const request = { url: fileUrl(), fileName: 'fixture.bin', size: 4, accelerated: true,
    file: { metadata: { storageType: 'r2', fileSize: 4 } } };
  const tick = () => new Promise(setImmediate);
  const first = page.run(request);
  try {
    await tick();
    const row = center.rows[0];
    assert.match(row.detail, /网络已断开/);
    assert.deepEqual(page.calls, []);
    row.onPause();
    assert.equal(row.status, 'paused');
    row.onResume();
    assert.match(row.detail, /网络已断开/);
    assert.deepEqual(page.calls, []);
  } finally { center.rows[0].onCancel(); await first; }
  assert.equal(center.rows[0].status, 'cancelled');
  assert.ok([...listeners.values()].every(set => set.size === 0));

  const second = page.run(request);
  try {
    await tick();
    const row = center.rows[1];
    assert.match(row.detail, /网络已断开/);
    connection(true);
    await tick();
    assert.match(row.detail, /正在准备下载/);
    assert.deepEqual(page.calls.map(c => c.method), ['HEAD']);
    head.resolve();
    const reader = await reading.promise;
    reader.enqueue(data.subarray(0, 2)); await tick();
    assert.equal(row.bytes, 2);
    connection(false);
    assert.match(row.detail, /网络已断开/);
    assert.equal(row.bytes, 2);
    assert.equal(row.speedBps, null);
    assert.equal(row.etaSeconds, null);
    assert.equal(page.calls.at(-1).signal.aborted, false, 'ordinary requests keep their existing transport lifecycle');
    connection(true);
    assert.match(row.detail, /正在准备下载/);
    assert.deepEqual([row.bytes, row.total, row.progress, row.speedBps, row.etaSeconds], [2, 4, 50, null, null]);
    reader.enqueue(data.subarray(2)); reader.close();
    const result = await second;
    assert.equal(result.kind, 'saved');
    assert.deepEqual([...new Uint8Array(await result.details.blob.arrayBuffer())], [...data]);
    assert.deepEqual(page.calls.map(c => c.method), ['HEAD', 'GET']);
    assert.equal(center.rows[0].status, 'cancelled');
    assert.equal(row.status, 'done');
    assert.ok([...listeners.values()].every(set => set.size === 0));
  } finally { head.resolve(); center.rows[1]?.onCancel?.(); await second; }
});

test('an unknown length shows received bytes but never an invented total or completed progress', async () => {
  const center = downloadHistory();
  let accept;
  const reader = new Promise(resolve => { accept = resolve; });
  const page = testPage({ path: '/admin/files', center, respond: req => {
    if (req.method === 'HEAD') return new Response(null);
    return new Response(new ReadableStream({ start(c) { accept(c); } }));
  } });
  const transfer = page.run({ url: fileUrl(), accelerated: true, fileName: 'stream.bin' });
  const source = await reader;
  source.enqueue(Uint8Array.of(1, 2));
  await new Promise(setImmediate);
  const row = center.rows[0];
  assert.deepEqual([row.bytes, row.total, row.progress, row.status], [2, null, null, 'running']);
  source.close();
  await transfer;
  assert.deepEqual([row.bytes, row.total, row.progress, row.status], [2, 2, 100, 'done']);
});

test('bulk selections show queued downloads; removing one queued file never requests any of its bytes', async () => {
  const center = downloadHistory();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const page = testPage({ path: '/admin/files', center, respond: async req => {
    if (req.url.pathname === '/file/first' && req.method === 'HEAD') await gate;
    return telegramResponse(req);
  } });
  const transfer = page.run(['first', 'second', 'third'].map(name => ({ url: '/file/' + name, fileName: name, telegram: true })));
  assert.deepEqual(center.rows.map(r => r.status), ['running', 'queued', 'queued']);
  center.rows[1].onCancel();
  assert.equal(center.rows[1].status, 'cancelled');
  release();
  const result = await transfer;
  assert.deepEqual(Array.from(result.outcomes, r => r.kind), ['saved', 'cancelled', 'saved']);
  assert.deepEqual(center.rows.map(r => r.status), ['done', 'cancelled', 'done']);
  assert.ok(page.calls.every(r => r.url.pathname !== '/file/second'));
  assert.deepEqual(center.events.filter(e => e.type === 'begin').map(e => e.name), ['first', 'second', 'third']);
});

test('Telegram batches reuse one authenticated HEAD in a free lane without starting the next body', async () => {
  const center = downloadHistory();
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const page = testPage({ path: '/admin/files', center, respond: async req => {
    if (req.method === 'GET' && req.url.pathname === '/file/first') {
      const index = ['bytes=0-1', 'bytes=2-5', 'bytes=6-8'].indexOf(req.headers.Range);
      await gates[index].promise;
    }
    return telegramResponse(req);
  } });
  const names = ['first', 'sample.bin', 'last'];
  const transfer = page.run(names.map(name => ({
    url: name === 'sample.bin' ? fileUrl() : '/file/' + name,
    fileName: name, file: { metadata: { storageType: 'telegram', telegramChunked: true } }, source: 'admin',
  })));
  await new Promise(setImmediate);
  assert.deepEqual(page.calls.map(c => c.method), ['HEAD', 'GET', 'GET', 'GET'], 'all three lanes in use');
  gates[2].resolve();
  await new Promise(setImmediate);
  try {
    assert.equal(page.calls.length, 5, 'one free lane prepares only the adjacent file');
    const head = page.calls.at(-1);
    assert.equal(head.method, 'HEAD');
    assert.equal(head.headers['X-KVault-Download-Start'], '1');
    assert.equal(head.credentials, 'include');
    assert.equal(head.cache, 'no-store');
    assert.equal(assertAuth(head.url).searchParams.get('downloadSource'), 'admin');
    assert.deepEqual(center.rows.map(r => r.status), ['running', 'queued', 'queued']);
    assert.equal(page.anchors.length, 0);
  } finally {
    gates.forEach(g => g.resolve());
  }
  const result = await transfer;
  assert.deepEqual(Array.from(result.outcomes, r => r.kind), ['saved', 'saved', 'saved']);
  assert.deepEqual(page.anchors.map(a => a.download), names);
  for (const name of names) {
    const calls = page.calls.filter(c => c.url.pathname === '/file/' + name);
    assert.deepEqual(calls.map(c => c.method), ['HEAD', 'GET', 'GET', 'GET']);
    assert.ok(calls.every(c => c.url.href === calls[0].url.href));
  }
});

test('a queued removal or active cancellation aborts an in-flight Telegram batch HEAD, never a later GET', async () => {
  for (const removeQueued of [true, false]) {
    const center = downloadHistory(), gate = Promise.withResolvers();
    const page = testPage({ path: '/admin/files', center, respond: async req => {
      if (req.url.pathname === '/file/next') {
        await new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason)));
      }
      if (req.method === 'GET' && req.headers.Range !== 'bytes=6-8') await gate.promise;
      return telegramResponse(req);
    } });
    const transfer = page.run(['first', 'next'].map(name => ({ url: '/file/' + name, telegram: true, fileName: name })));
    await new Promise(setImmediate);
    const head = page.calls.find(c => c.url.pathname === '/file/next');
    assert.equal(head?.method, 'HEAD');
    center.rows[removeQueued ? 1 : 0].onCancel();
    gate.resolve();
    assert.equal(head.signal.aborted, true);
    const result = await transfer;
    assert.deepEqual(Array.from(result.outcomes, r => r.kind), removeQueued ? ['saved', 'cancelled'] : ['cancelled']);
    assert.equal(result.notStarted, removeQueued ? 0 : 1);
    assert.equal(page.calls.filter(c => c.url.pathname === '/file/next').length, 1);
    assert.equal(page.anchors.length, removeQueued ? 1 : 0);
  }
});

test('ordinary Telegram batch probes respect start guards and propagate early permission failures only to their file', async () => {
  for (const mode of ['denied', 'guarded', 'revoked', 'single-lane', 'other-backend']) {
    let allowed = mode !== 'guarded';
    const gate = Promise.withResolvers();
    const page = testPage({ respond: async req => {
      if (req.url.pathname === '/file/next') return new Response(null, { status: 403 });
      const body = req.method === 'HEAD' ? null : new ReadableStream({
        async start(controller) {
          await gate.promise;
          controller.enqueue(Uint8Array.of(1, 2));
          controller.close();
        },
      });
      return new Response(body, { headers: { ETag: etag, 'Content-Length': '2' } });
    } });
    const file = { storageMode: 'telegram', size: 2 };
    const transfer = page.run([
      { url: '/file/first', file, maxConcurrency: mode === 'single-lane' ? 1 : 3 },
      { url: '/file/next', file: mode === 'other-backend' ? { storageType: 'r2' } : file,
        allowStart: () => allowed },
    ]);
    await new Promise(setImmediate);
    const early = page.calls.map(c => c.method);
    if (mode === 'revoked') allowed = false;
    gate.resolve();
    const result = await transfer;
    assert.deepEqual(early, ['denied', 'revoked'].includes(mode) ? ['HEAD', 'GET', 'HEAD'] : ['HEAD', 'GET'], mode);
    assert.equal(result.outcomes[0].kind, 'saved');
    const next = result.outcomes[1];
    if (!allowed) assert.equal(next.kind, 'cancelled');
    else if (mode === 'other-backend') assert.equal(next.kind, 'handed-off');
    else {
      assert.equal(next.kind, 'failed');
      assert.equal(next.error.status, 403);
      assert.equal(page.calls.length, 3);
      assert.equal(page.anchors.length, 1);
    }
  }
});

// Leave a third lane available from the outset, even for instant mock bodies.
function twoPartTelegramResponse(req) {
  const response = telegramResponse(req);
  if (req.method === 'HEAD') response.headers.set('X-KVault-Chunk-Lengths', '6,3');
  return response;
}

function listedTelegram(fileName) {
  return { url: '/file/' + fileName, fileName, source: 'admin',
    file: { metadata: { fileSize: totalBytes, storageType: 'telegram', telegramChunked: true } } };
}

test('listed Telegram downloads share the tail lanes, keep one foreground control and save in order', async () => {
  const center = downloadHistory(), gate = Promise.withResolvers(), controls = [];
  let active = 0, peak = 0;
  const page = testPage({ path: '/admin/files', center, respond: async req => {
    peak = Math.max(peak, ++active);
    if (req.url.pathname === '/file/a' && req.method === 'GET') await gate.promise;
    active--;
    return twoPartTelegramResponse(req);
  } });
  const names = ['a', 'b', 'c'];
  const transfer = page.run(names.map(name => ({
    ...listedTelegram(name), onJob: () => controls.push(name), onSettled: () => controls.push('-' + name),
  })));
  await new Promise(setImmediate);
  try {
    assert.deepEqual(page.calls.map(c => [c.url.pathname, c.headers.Range || c.method]), [
      ['/file/a', 'HEAD'], ['/file/a', 'bytes=0-5'], ['/file/a', 'bytes=6-8'],
      ['/file/b', 'HEAD'], ['/file/b', 'bytes=0-5'],
    ]);
    assert.deepEqual(center.rows.map(r => r.status), ['running', 'running', 'queued']);
    assert.deepEqual(controls, ['a']);
    assert.equal(page.anchors.length, 0);
  } finally { gate.resolve(); }
  const result = await transfer;
  assert.equal(peak, 3);
  assert.deepEqual(controls, ['a', '-a', 'b', '-b', 'c', '-c']);
  assert.deepEqual(page.anchors.map(a => a.download), names);
  assert.deepEqual(center.rows.map(r => r.status), ['done', 'done', 'done']);
  for (const [index, item] of result.outcomes.entries()) {
    assert.equal(item.kind, 'saved');
    assert.equal(item.details.metrics.receivedBytes, totalBytes);
    assert.ok(!item.details.blob, 'a batch result must not pin every saved Blob');
    const blob = page.objects.get(page.anchors[index].href);
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0,1,2,3,4,5,6,7,8]);
  }
  assert.equal(page.calls.length, 9, 'no replay of the first window');
});

test('an overlapping Telegram range is cancelled by either control and cannot save a later file', async () => {
  for (const which of [0, 1]) {
    const center = downloadHistory(), gate = Promise.withResolvers();
    const page = testPage({ path: '/admin/files', center, respond: async req => {
      if (req.method === 'GET') await gate.promise;
      return twoPartTelegramResponse(req);
    } });
    const transfer = page.run(['a', 'b'].map(listedTelegram));
    await new Promise(setImmediate);
    const pending = page.calls.find(c => c.url.pathname === '/file/b' && c.method === 'GET');
    center.rows[which].onCancel();
    gate.resolve();
    const result = await transfer;
    assert.equal(pending?.signal.aborted, true);
    assert.equal(result.notStarted, which === 0 ? 1 : 0);
    assert.deepEqual(page.anchors.map(a => a.download), which === 0 ? [] : ['a']);
    assert.equal(center.rows[1].status, 'cancelled');
  }
});

test('large adjacent Telegram files need spare OPFS quota and an open writer before borrowing a lane', async () => {
  for (const quota of [largeFile - 1, largeFile * 2]) {
    const center = downloadHistory(), gate = Promise.withResolvers(), events = [];
    const folder = {
      async getFileHandle() {
        return { async createWritable() {
          events.push('open');
          return {
            async write({ position, data }) { events.push([position, data.size ?? data.byteLength]); },
            async abort() { events.push('abort'); },
          };
        } };
      },
      async removeEntry() { events.push('remove'); },
    };
    const navigator = {
      deviceMemory: 8,
      storage: { async estimate() { return { quota, usage: 0 }; },
        async getDirectory() { return { async getDirectoryHandle() { return folder; } }; } },
      serviceWorker: { async register() { return { active: { state: 'activated' } }; } },
    };
    const page = testPage({ path: '/admin/files', center, navigator, respond: async req => {
      if (req.url.pathname === '/file/a') {
        if (req.method === 'GET') await gate.promise;
        return twoPartTelegramResponse(req);
      }
      if (req.method === 'HEAD') {
        const response = oversizedTelegramProbe(req);
        response.headers.set('ETag', etag);
        response.headers.set('X-KVault-Chunk-Size', '4');
        return response;
      }
      events.push(req.headers.Range);
      return new Response(Uint8Array.of(1,2,3,4), { status: 206, headers: {
        ETag: etag, 'Content-Range': 'bytes 0-3/' + largeFile, 'Content-Length': '4',
      } });
    } });
    const transfer = page.run([listedTelegram('a'), { ...listedTelegram('b'), size: largeFile }]);
    await new Promise(setImmediate);
    center.rows[0].onCancel();
    gate.resolve();
    await transfer;
    await new Promise(setImmediate);
    assert.deepEqual(events, quota < largeFile ? [] : ['open', 'bytes=0-3', [0, 4], 'abort', 'remove']);
    assert.equal(page.anchors.length, 0);
  }
});

test('only fresh, size-matched, authorized Telegram manifests can start a second body', async () => {
  for (const mode of ['revoked', 'size', 'missing-etag', 'moved', 'single-lane']) {
    const gate = Promise.withResolvers();
    let allowed = true, probed = false;
    const page = testPage({ respond: async req => {
      if (req.url.pathname === '/file/a' && req.method === 'GET') await gate.promise;
      const response = twoPartTelegramResponse(req);
      if (req.url.pathname === '/file/b' && req.method === 'HEAD' && !probed) {
        probed = true;
        if (mode === 'revoked') allowed = false;
        if (mode === 'missing-etag') response.headers.delete('ETag');
        if (mode === 'moved') response.headers.set('X-KVault-Storage', 'r2');
      }
      return response;
    } });
    const transfer = page.run([listedTelegram('a'), { ...listedTelegram('b'),
      size: mode === 'size' ? 12 : totalBytes, maxConcurrency: mode === 'single-lane' ? 1 : 3,
      allowStart: () => allowed }]);
    await new Promise(setImmediate);
    const early = page.calls.filter(c => c.url.pathname === '/file/b' && c.method === 'GET');
    gate.resolve();
    const result = await transfer;
    assert.equal(early.length, 0, mode);
    assert.equal(result.outcomes[1].kind, mode === 'revoked' ? 'cancelled' : 'saved');
  }
});

test('paused prefix stays paused across handoff and resumes with its original validator', async () => {
  const center = downloadHistory(), gate = Promise.withResolvers();
  const page = testPage({ path: '/admin/files', center, respond: async req => {
    if (req.url.pathname === '/file/a' && req.method === 'GET') await gate.promise;
    return twoPartTelegramResponse(req);
  } });
  const transfer = page.run(['a', 'b'].map(listedTelegram));
  await new Promise(setImmediate);
  const row = center.rows[1];
  row.onPause();
  gate.resolve();
  await new Promise(setImmediate);
  const status = row.status;
  row.onResume();
  const result = await transfer;
  assert.equal(status, 'paused');
  assert.equal(result.outcomes[1].kind, 'saved');
  assert.deepEqual(page.calls.filter(c => c.url.pathname === '/file/b').map(c => c.headers.Range || c.method),
    ['HEAD', 'bytes=0-5', 'bytes=6-8']);
});

test('a changed or throttled prefix never causes a speculative retry or mixed file', async () => {
  for (const status of [412, 429]) {
    const center = downloadHistory(), gate = Promise.withResolvers();
    let failed = false;
    const page = testPage({ path: '/admin/files', center, respond: async req => {
      if (req.url.pathname === '/file/a' && req.method === 'GET') await gate.promise;
      if (req.url.pathname !== '/file/b' || req.method === 'HEAD' && !failed) return twoPartTelegramResponse(req);
      if (!failed) {
        failed = true;
        return new Response(null, { status, headers: status === 412
          ? { 'X-KVault-Download-Error': 'version-changed' } : { 'Retry-After': '60' } });
      }
      if (req.method === 'HEAD') {
        const response = twoPartTelegramResponse(req);
        response.headers.set('ETag', '"new"');
        return response;
      }
      assert.equal(req.headers['If-Range'], '"new"');
      const [,start,end] = /bytes=(\d+)-(\d+)/.exec(req.headers.Range).map(Number);
      return new Response(new Uint8Array(end - start + 1).fill(42), { status: 206,
        headers: { ETag: '"new"', 'Content-Range': 'bytes ' + start + '-' + end + '/9' } });
    } });
    const transfer = page.run(['a', 'b', 'c'].map(listedTelegram));
    await new Promise(setImmediate);
    const early = page.calls.filter(c => c.url.pathname === '/file/b').map(c => c.method);
    gate.resolve();
    await new Promise(setImmediate);
    if (status === 429) {
      assert.match(center.rows[1].detail, /限流/);
      center.rows[1].onCancel();
    }
    const result = await transfer;
    assert.deepEqual(early, ['HEAD', 'GET']);
    if (status === 429) {
      assert.equal(result.notStarted, 1);
      assert.deepEqual(page.anchors.map(a => a.download), ['a']);
      assert.equal(page.calls.length, 5);
    } else {
      assert.equal(result.outcomes[1].details.etag, '"new"');
      const blob = page.objects.get(page.anchors[1].href);
      assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], Array(9).fill(42));
    }
  }
});

test('short files do not reset Telegram congestion recovery at every batch boundary', async () => {
  const active = {}, peak = {};
  let limited = false;
  const page = testPage({ respond: async req => {
    if (req.method === 'HEAD') return twoPartTelegramResponse(req);
    if (!limited) {
      limited = true;
      return new Response(null, { status: 503 });
    }
    const name = req.url.pathname;
    active[name] = (active[name] || 0) + 1;
    peak[name] = Math.max(active[name], peak[name] || 0);
    await new Promise(setImmediate);
    active[name]--;
    return twoPartTelegramResponse(req);
  } });
  let timeout;
  try {
    const result = await Promise.race([
      page.run(['a', 'b', 'c', 'd'].map(listedTelegram)),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('recovery stalled')), 3000); }),
    ]);
    assert.deepEqual(Array.from(result.outcomes, item => item.kind), Array(4).fill('saved'));
    assert.equal(result.outcomes[0].details.metrics.retries, 1);
    assert.deepEqual([peak['/file/b'], peak['/file/c'], peak['/file/d']], [1, 1, 2]);
  } finally { clearTimeout(timeout); }
});

test('a Telegram batch rechecks a storage move before handoff and can pause during an inherited HEAD', async () => {
  for (const mode of ['moved', 'paused']) {
    const center = downloadHistory();
    let early;
    const page = testPage({ path: '/admin/files', center, respond: req => {
      if (req.url.pathname === '/file/next' && !early) {
        early = req;
        if (mode === 'paused') return new Promise((_, reject) =>
          req.signal.addEventListener('abort', () => reject(req.signal.reason)));
        return new Response(null, { headers: { ETag: etag, 'X-KVault-Storage': 'r2', 'Content-Length': '9' } });
      }
      return twoPartTelegramResponse(req);
    } });
    const transfer = page.run(['first', 'next'].map(name => ({ url: '/file/' + name, telegram: true })));
    if (mode === 'paused') {
      await new Promise(setImmediate);
      assert.deepEqual(center.rows.map(r => r.status), ['done', 'running']);
      center.rows[1].onPause();
      assert.equal(early.signal.aborted, true);
      center.rows[1].onResume();
    }
    const result = await transfer;
    assert.deepEqual(Array.from(result.outcomes, r => r.kind), ['saved', 'saved']);
    assert.deepEqual(page.calls.filter(c => c.url.pathname === '/file/next').map(c => c.method),
      ['HEAD', 'HEAD', 'GET', 'GET']);
    assert.ok(page.anchors.every(a => page.objects.has(a.href)), 'no direct handoff from a queued probe');
  }
});

test('an early 429 installs the shared cooldown without retrying in the queue', async () => {
  const center = downloadHistory();
  let statusAtLimit;
  const page = testPage({ path: '/admin/files', center, respond: req => {
    if (req.url.pathname !== '/file/next') return twoPartTelegramResponse(req);
    statusAtLimit = center.rows[1].status;
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  } });
  const transfer = page.run(['first', 'next', 'last'].map(name => ({ url: '/file/' + name, telegram: true })));
  await new Promise(setImmediate);
  assert.deepEqual(center.rows.map(r => r.status), ['done', 'running', 'queued']);
  assert.match(center.rows[1].detail, /限流等待/);
  assert.equal(statusAtLimit, 'queued');
  center.rows[1].onCancel();
  const result = await transfer;
  assert.equal(result.notStarted, 1);
  assert.deepEqual(page.calls.filter(c => c.url.pathname !== '/file/first').map(c => c.method), ['HEAD']);
  assert.equal(page.anchors.length, 1);
});

test('when a batch stops for a save location, untouched rows do not stay queued or claim completion', async () => {
  const center = downloadHistory();
  const page = testPage({ path: '/admin/files', center, respond: oversizedTelegramProbe });
  const transfer = page.run([
    { url: fileUrl(), telegram: true, fileName: 'large.bin' },
    { url: '/file/later', file: { storage: 'r2' }, fileName: 'later' },
  ]);
  assert.equal((await transfer).notStarted, 1);
  assert.deepEqual(center.rows.map(r => r.status), ['failed', 'cancelled']);
  assert.match(center.rows[1].detail, /未开始/);
  assert.equal(page.anchors.length, 0);
  assert.equal(page.calls.length, 1);
});

test('failure has an explicit origin-page retry; the card neither replays requests nor stores access URLs', async () => {
  const center = downloadHistory();
  let allowed = false;
  const page = testPage({ path: '/admin/transfers', center, respond: req => allowed
    ? telegramResponse(req) : new Response(null, { status: 403 }) });
  const opts = { url: fileUrl(), telegram: true, fileName: fileUrl(), maxConcurrency: 1 };
  assert.equal((await page.run(opts)).kind, 'failed');
  const row = center.rows[0];
  assert.deepEqual([row.name, row.status], ['下载文件', 'failed']);
  assert.match(row.detail, /权限/);
  assert.equal(page.calls.length, 1);
  allowed = true;
  assert.equal((await row.onRetry()).kind, 'saved');
  assert.equal(center.rows[1].status, 'done');
  assert.equal(center.rows[1].bytes, totalBytes);
  assert.match(center.rows[1].detail, /完整文件.*浏览器/);
  assert.equal(page.anchors.length, 1);
  assert.doesNotMatch(JSON.stringify(center.events), /synthetic-bundle|password|https?:/i);
});

test('only admin or explicitly authenticated workbench clicks enter transfer history; a broken history never blocks delivery', async () => {
  const base = { url: fileUrl(), fileName: 'history.bin', file: { storage: 'r2' } };
  for (const [path, trackTransfer, expected] of [
    ['/share.html', true, 0], ['/preview.html', true, 0], ['/upload', false, 0],
    ['/api/manage/collect', false, 0], ['/file/telegram-landing', true, 0],
    ['/api/manage/collect', true, 1], ['/upload.html', true, 1], ['/admin.html', false, 1],
  ]) {
    const center = downloadHistory();
    const page = testPage({ path, center });
    assert.equal((await page.run({ ...base, trackTransfer, source: 'direct' })).kind, 'handed-off');
    assert.equal(center.rows.length, expected);
  }
  const broken = testPage({ path: '/admin', center: { begin() { throw Error('storage unavailable'); } } });
  assert.equal((await broken.run(base)).kind, 'handed-off');
  assert.equal(broken.anchors.length, 1);
});

test('primary native download history is explicit administrator opt-in, never pathname or a guest/public share',async()=>{
  for(const [path,role,optIn,started,expected] of [
    ['/','admin',true,true,1],['/','admin',false,true,0],['/admin/files','guest',true,true,0],
    ['/upload','open',true,true,0],['/','admin',true,false,0],['/share.html','admin',true,true,0],
  ]){
    const center=downloadHistory(),p=testPage({path,center});
    p.window.document={getElementById:()=>({dataset:{authState:role},hasAttribute:k=>k==='data-workspace-ready'})};
    await p.run({url:fileUrl(),fileName:'native.bin',file:{storage:'r2'},source:'admin',trackTransfer:true,
      allowStart:()=>started,...(optIn&&{observeNativeAdmin:()=>true})});
    assert.equal(center.rows.length,expected,path+':'+role+':'+optIn+':'+started);
    assert.doesNotMatch(JSON.stringify(center.events),/synthetic-bundle|password|https?:/i);
  }
});
