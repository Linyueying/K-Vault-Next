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

function testPage({ respond, picker } = {}) {
  const anchors = [], calls = [], objects = new Map();
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      const url = 'blob:' + origin + '/test-' + objects.size;
      objects.set(url, blob);
      return url;
    }
    static revokeObjectURL(url) { objects.delete(url); }
  }
  const window = { location: new URL(origin + '/share.html'), showSaveFilePicker: picker };
  const document = {
    readyState: 'loading', addEventListener() {}, body: { appendChild() {} },
    createElement(tag) {
      assert.equal(tag, 'a');
      return {
        style: {}, setAttribute() {}, remove() {},
        click() { anchors.push({ href: this.href, download: this.download, target: this.target }); },
      };
    },
  };
  const ctx = vm.createContext({
    window, document, navigator: {}, URL: BrowserURL, Blob, DOMException, AbortController, ReadableStream,
    setTimeout(fn, delay) { return setTimeout(fn, delay).unref(); }, clearTimeout,
    fetch(url, options) {
      calls.push({ url: new URL(url), ...options });
      return respond ? respond(calls.at(-1)) : assert.fail('download must not use fetch');
    },
  });
  vm.runInContext(core, ctx);
  vm.runInContext(downloadEngine, ctx);
  const quiet = input => ({ quiet: true, ...input });
  return { anchors, calls, objects, run: input => window.KVault.scheduleDownload(Array.isArray(input) ? input.map(quiet) : quiet(input)) };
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
