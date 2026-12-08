import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { clearTgFilePathMemoryCache, handleTelegramFile, onRequest } from '../functions/file/[[path]].js';

import { registerFileRecord } from '../functions/utils/file-record.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as shareInfo } from '../functions/api/share-info.js';
import { writeBundle } from '../functions/utils/share-bundle.js';

const appCore = readFileSync(new URL('../assets/js/app-core.js', import.meta.url), 'utf8');
const spoolWorker = readFileSync(new URL('../assets/telegram-download/stream.js', import.meta.url), 'utf8');

function loadDownloader(fetch, globals = {}) {
  const window = globals.window || { location: { href: 'https://vault.test/' } };
  vm.runInNewContext(appCore, {
    window, fetch, URL, Blob, ReadableStream, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
  });
  return window.KVault.downloadResumable;
}

function telegramHead(size) {
  return new Response(null, { headers: {
    'Content-Length': String(size), 'Accept-Ranges': 'bytes',
    'X-KVault-Storage': 'telegram-chunked', 'X-KVault-Chunk-Size': '4',
  } });
}

function segmentResponse(range, size) {
  const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
  return new Response(Uint8Array.from({ length: end - start + 1 }, (_, i) => start + i), {
    status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${size}` },
  });
}

test('concurrent 429 responses share the latest cooldown before any lane makes a new request', async () => {
  const calls = [];
  const pending = [];
  let blockedAt;
  let activeCooldown = false;
  let successes = 0;
  let activeRetries = 0;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(24);
    const range = options.headers.Range;
    calls.push({ range, at: performance.now() });
    if (calls.length <= 3) {
      return new Promise(resolve => {
        pending.push(resolve);
        if (pending.length === 3) {
          blockedAt = performance.now();
          pending.forEach((respond, index) => respond(new Response(null, {
            status: 429, headers: { 'Retry-After': index === 1 ? '2' : '1' },
          })));
        }
      });
    }
    activeRetries += 1;
    if (successes < 4) assert.equal(activeRetries, 1, '429 must reduce active retries to one lane');
    await new Promise(resolve => setTimeout(resolve, 15));
    activeRetries -= 1;
    successes += 1;
    return segmentResponse(range, 24);
  });

  const result = await download('https://vault.test/file/sample', {
    autoSave: false, maxConcurrency: 3,
    onProgress(progress) { activeCooldown ||= progress.status === 'cooldown'; },
  }).promise;
  assert.equal(new Set(calls.slice(0, 3).map(({ range }) => range)).size, 3);
  assert.equal(calls.length, 9);
  assert.ok(activeCooldown);
  assert.ok(calls.slice(3).every(({ at }) => at >= blockedAt + 2000), 'shorter Retry-After must not let a lane start early');
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], Array.from({ length: 24 }, (_, i) => i));
});

test('oversize Telegram downloads without disk support do not issue an unbounded GET', async () => {
  const download = loadDownloader(async (_url, options) => {
    assert.equal(options.method, 'HEAD');
    return telegramHead(24);
  });
  await assert.rejects(download('https://vault.test/file/sample', { maxBlobBytes: 4 }).promise, /无法暂存/);
});

function testSpool() {
  const data = new Uint8Array(24);
  const files = new Map();
  const removed = [];
  const listeners = new Map();
  let saved;
  const directory = {
    async getFileHandle(name, options) {
      if (options?.create) files.set(name, true);
      if (!files.has(name)) throw new Error("missing");
      return {
        async createWritable() {
          return {
            async write({ position, data: part }) { data.set(new Uint8Array(await part.arrayBuffer()), position); },
            async truncate(size) { assert.equal(size, data.length); },
            async close() {},
            async abort() {},
          };
        },
        async getFile() { return new Blob([data]); },
      };
    },
    async removeEntry(name) { removed.push(name); files.delete(name); },
    async *entries() { for (const name of files.keys()) yield [name, { kind: 'file' }]; },
  };
  const storage = { async getDirectory() { return { async getDirectoryHandle() { return directory; } }; } };
  vm.runInNewContext(spoolWorker, {
    self: { addEventListener(name, listener) { listeners.set(name, listener); } },
    navigator: { storage }, setTimeout, clearTimeout, URL, Response, ReadableStream,
  });
  const worker = {
    state: 'activated',
    postMessage(data, ports) { listeners.get('message')({ data, ports, waitUntil() {} }); },
  };
  const globals = {
    crypto, MessageChannel,
    navigator: { storage, serviceWorker: { async register() { return { active: worker }; } } },
    document: {
      readyState: 'loading', addEventListener() {},
      body: {
        appendChild(frame) {
          listeners.get('fetch')({
            request: new Request('https://vault.test' + frame.src),
            respondWith(response) {
              saved = Promise.resolve(response).then(res => {
                assert.equal(res.status, 200);
                return res.arrayBuffer();
              });
            },
          });
        },
      },
      createElement() { return { remove() {} }; },
    },
  };
  return { files, removed, globals, getSaved: () => saved };
}

test('OPFS stages bounded ranges, streams the attachment, and removes the spool on completion', async () => {
  const spool = testSpool();
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(24);
    assert.ok(options.headers.Range);
    return segmentResponse(options.headers.Range, 24);
  }, spool.globals);
  await download('https://vault.test/file/sample', { maxBlobBytes: 4 }).promise;
  assert.deepEqual([...new Uint8Array(await spool.getSaved())], Array.from({ length: 24 }, (_, i) => i));
  assert.equal(spool.files.size, 0);
  assert.ok(spool.removed.length > 0);
});

test('failure and cancellation discard partial OPFS files', async () => {
  for (const cancel of [false, true]) {
    const spool = testSpool();
    let started;
    const inFlight = new Promise(resolve => { started = resolve; });
    const download = loadDownloader(async (_url, options) => {
      if (options.method === 'HEAD') return telegramHead(24);
      started();
      if (!cancel) return new Response(null, { status: 404 });
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }, spool.globals);
    const job = download('https://vault.test/file/sample', { maxBlobBytes: 4 });
    if (cancel) {
      await inFlight;
      job.cancel();
    }
    await assert.rejects(job.promise, cancel ? /__CANCELLED__/ : /404/);
    assert.equal(spool.files.size, 0);
    assert.equal(spool.removed.length, 1);
  }
});

test('homepage initialization removes expired OPFS files and keeps recent ones', async () => {
  const spool = testSpool();
  const old = `${Date.now() - 25 * 60 * 60 * 1000}-${crypto.randomUUID()}`;
  const recent = `${Date.now()}-${crypto.randomUUID()}`;
  spool.files.set(old, true);
  spool.files.set(recent, true);
  let boot;
  spool.globals.document.addEventListener = (name, listener) => { if (name === 'DOMContentLoaded') boot = listener; };
  spool.globals.window = { location: { pathname: '/' } };
  spool.globals.document.createElement = () => ({ setAttribute() {} });
  spool.globals.document.body.appendChild = () => {};
  loadDownloader(() => {}, spool.globals);
  boot();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...spool.files.keys()], [recent]);
});

function fileRequest(headers = {}, count = 5) {
  return handleTelegramFile({
    request: new Request('https://vault.test/file/sample?password=DO_NOT_LOG', { headers }),
    env: { TG_BOT_TOKEN: '12345:DO_NOT_LOG' },
  }, 'sample', { metadata: {
    telegramChunked: true,
    fileSize: count * 4,
    telegramChunks: Array.from({ length: count }, (_, i) => ({ i, fileId: `sample-${i}`, size: 4 })),
  } });
}

for (const prefetch of [false, true]) {
  test('sequential download resolves at most the next path while the first body is open, opt-in=' + prefetch, async t => {
    clearTgFilePathMemoryCache();
    const paths = [], files = [], backgroundTasks = [];
    let finishFirst;
    const env = { TG_BOT_TOKEN: '12345:TEST', TG_DOWNLOAD_PATH_PREFETCH: prefetch ? '1' : '0' };
    const record = { metadata: { telegramChunked: true, fileSize: 12,
      telegramChunks: [0, 1, 2].map(i => ({ i, size: 4, fileId: 'warm-' + i })),
    } };
    t.mock.method(console, 'info', () => {});
    t.mock.method(globalThis, 'fetch', async url => {
      const address = new URL(url);
      if (address.pathname.endsWith('/getFile')) {
        const id = address.searchParams.get('file_id');
        paths.push(id);
        return Response.json({ ok: true, result: { file_path: id } });
      }
      const id = address.pathname.split('/').pop();
      files.push(id);
      if (id !== 'warm-0') return new Response(Uint8Array.of(1, 2, 3, 4));
      return new Response(new ReadableStream({ start(controller) {
        finishFirst = () => { controller.enqueue(Uint8Array.of(1, 2, 3, 4)); controller.close(); };
      } }));
    });
    const download = loadDownloader((url, init) => handleTelegramFile({
      env, request: new Request(url, init), waitUntil(task) { backgroundTasks.push(task); },
    }, 'warm', record));
    const job = download('https://vault.test/file/warm', { autoSave: false, maxConcurrency: 1 });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(files, ['warm-0']);
      assert.deepEqual(paths, prefetch ? ['warm-0', 'warm-1'] : ['warm-0']);
      finishFirst();
      const result = await job.promise;
      assert.equal(result.blob.size, 12);
      await Promise.all(backgroundTasks);
      assert.deepEqual(files, ['warm-0', 'warm-1', 'warm-2']);
      assert.deepEqual(paths, files);
    } finally { job.cancel(); }
  });
}

test('wide requests are rejected before Telegram and the suggested range remains downloadable', async t => {
  clearTgFilePathMemoryCache();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    const address = new URL(url);
    if (address.pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: address.searchParams.get('file_id') } });
    }
    return new Response(Uint8Array.of(1, 2, 3, 4));
  });
  t.mock.method(console, 'warn', () => {});
  {
    const rejection = await fileRequest();
    assert.equal(rejection.status, 422);
    assert.equal(rejection.headers.get('X-KVault-Download-Error'), 'range-required');
    // 一次请求只处理一个分片：提示区间是第一片的末尾，而不是第四片
    assert.equal(rejection.headers.get('X-KVault-Max-Range-End'), '3');
    assert.match(await rejection.text(), /bounded Range/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const range of ['bytes=0-', 'bytes=0-19']) {
    clearTgFilePathMemoryCache();
    const result = await fileRequest({ Range: range });
    assert.equal(result.status, 206);
    // 开放式 Range 在首片末尾截断，客户端按 Content-Range 续传
    assert.equal(result.headers.get('Content-Range'), 'bytes 0-3/20');
    assert.equal(result.headers.get('Content-Length'), '4');
    assert.equal((await result.arrayBuffer()).byteLength, 4);
  }
  assert.equal(fetch.mock.callCount(), 4);
  const remainder = await fileRequest({ Range: 'bytes=16-' });
  assert.equal(remainder.headers.get('Content-Range'), 'bytes 16-19/20');
  assert.equal((await remainder.arrayBuffer()).byteLength, 4);
});

test('first or later Telegram 429/404 retain their status in sanitized diagnostics', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  // 一次请求只打开一个分片，所以「后面的片」要靠 Range 直接定位过去
  for (const [index, range] of [[0, 'bytes=0-'], [1, 'bytes=4-']]) {
    for (const status of [429, 404]) {
      clearTgFilePathMemoryCache();
      const mock = t.mock.method(globalThis, 'fetch', async url => {
        const address = new URL(url);
        if (address.pathname.endsWith('/getFile')) {
          return Response.json({ ok: true, result: { file_path: address.searchParams.get('file_id') } });
        }
        if (address.pathname.endsWith(`/sample-${index}`)) {
          return new Response(`upstream error for ${url}`, { status, headers: { 'Retry-After': '30' } });
        }
        return new Response(Uint8Array.of(1, 2, 3, 4));
      });
      const response = await fileRequest({ Range: range }, 4);
      const id = response.headers.get('X-KVault-Download-Id');
      // 头发出前就失败：保留上游状态码，便于客户端按 429/404 分流
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Retry-After'), status === 429 ? '30' : null);
      assert.match(await response.text(), new RegExp(id));
      const { arguments: args } = warnings.mock.calls.at(-1);
      assert.equal(args[1].downloadId, id);
      assert.equal(args[1].stage, 'before_headers');
      assert.equal(args[1].upstreamStatus, status);
      assert.equal(args[1].sentBytes, 0);
      assert.equal(args[1].chunkIndex, index);
      assert.doesNotMatch(JSON.stringify(args), /DO_NOT_LOG|api\.telegram\.org/);
      mock.mock.restore();
    }
  }
});

test('a single slice keeps its own cold retry allowance', async t => {
  clearTgFilePathMemoryCache();
  const counts = new Map();
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const address = new URL(url);
    const api = address.pathname.endsWith('/getFile');
    const key = api ? address.searchParams.get('file_id') : address.pathname.split('/').at(-1);
    const counterKey = `${api}:${key}`;
    const attempt = (counts.get(counterKey) || 0) + 1;
    counts.set(counterKey, attempt);
    if (api) {
      if (attempt < 3) return Response.json({}, { status: 502 });
      return Response.json({ ok: true, result: { file_path: key } });
    }
    if (attempt === 1) return new Response(null, { status: 503 });
    return new Response(Uint8Array.of(1, 2, 3, 4));
  });

  const result = await fileRequest({ Range: 'bytes=0-3' });
  assert.equal(result.status, 206);
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2, 3, 4]);
  // 单片预算 8：getFile 重试 3 次 + 文件体 503 后退避成功 1 次
  assert.equal(fetch.mock.callCount(), 5);
});

test('fetch exceptions containing a Telegram URL are excluded from diagnostics', async t => {
  clearTgFilePathMemoryCache();
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: 'private-path' } });
    }
    throw new Error(`fetch failed at ${url}`);
  });
  const warnings = t.mock.method(console, 'warn', () => {});
  const result = await fileRequest({ 'CF-Ray': '0123456789abcdef-HKG' }, 1);
  assert.equal(result.status, 503);
  const body = await result.text();
  const [, event] = warnings.mock.calls.at(-1).arguments;
  assert.equal(event.ray, '0123456789abcdef-HKG');
  assert.equal(result.headers.get('X-KVault-Download-Id'), event.downloadId);
  assert.doesNotMatch(`${body} ${JSON.stringify(event)}`, /DO_NOT_LOG|api\.telegram\.org|private-path/);
});

function assertDownloadNavigationCache(response) {
  for (const header of ['Cache-Control', 'CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control']) {
    assert.equal(response.headers.get(header), 'no-store', header);
  }
  const vary = response.headers.get('Vary').toLowerCase().split(',').map(value => value.trim());
  for (const header of ['accept', 'sec-fetch-dest', 'user-agent']) assert.ok(vary.includes(header), header);
}

test('wide Telegram links serve HTML only for browser navigation and retain the binary paths', async t => {
  const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:TEST' };
  const key = 'telegram:direct-test.mp4';
  const fileName = 'Video </h1><script>alert(1)</script>.mp4';
  const metadata = {
    fileName, storageType: 'telegram', telegramChunked: true, fileSize: 24, shareMaxDownloads: 1,
    telegramChunks: Array.from({ length: 6 }, (_, i) => ({ i, fileId: `direct-${i}`, size: 4 })),
  };
  await registerFileRecord(env, key, metadata);
  env._db.prepare('UPDATE files SET share_download_count = 1 WHERE kv_key = ?').run(key);
  const small = 'telegram:direct-small.mp4';
  await registerFileRecord(env, small, {
    ...metadata, fileName: 'small.mp4', fileSize: 4, shareMaxDownloads: 0,
    telegramChunks: [{ i: 0, fileId: 'direct-0', size: 4 }],
  });

  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const address = new URL(url);
    if (address.pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: address.searchParams.get('file_id') } });
    }
    return new Response(Uint8Array.of(0, 1, 2, 3));
  });
  t.mock.method(console, 'warn', () => {});

  function request(headers, method = 'GET', path = key, query = '') {
    return onRequest({
      request: new Request(`https://vault.test/file/${encodeURIComponent(path)}${query}`, { headers, method }),
      params: { path }, env, waitUntil() {},
    });
  }

  const navigation = { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' };
  const via = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Mobile Safari/537.36 Via/5.0';
  for (const headers of [
    { ...navigation, 'User-Agent': via },
    { Accept: 'application/xhtml+xml', 'User-Agent': via },
    { Accept: '*/*', 'User-Agent': 'Mozilla/5.0 (Linux; Android 14)' },
    { Accept: '*/*', 'User-Agent': via, 'X-Requested-With': 'mark.via.gp' },
    { Accept: '*/*', 'User-Agent': via, 'X-Requested-With': 'mark.via.gp', 'Sec-Fetch-Mode': 'cors' },
    { Accept: 'application/json, */*;q=0.8', 'User-Agent': via },
    { Accept: 'application/octet-stream, text/html', 'User-Agent': via },
    { Accept: 'text/html', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'navigate', 'User-Agent': via },
    { Accept: '*/*', 'Sec-Fetch-Mode': 'no-cors', 'User-Agent': via },
    { Accept: '*/*', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'no-cors',
      'User-Agent': 'Mozilla/5.0 Chrome/125.0' },
  ]) {
    const page = await request(headers);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('Content-Type'), /^text\/html/);
    assertDownloadNavigationCache(page);
    assert.equal(page.headers.get('Content-Disposition'), null);
    const html = await page.text();
    assert.match(html, /Video &lt;\/h1&gt;&lt;script&gt;/);
    assert.match(html, /data-kind="video"/);
    assert.match(html, /<span>24 B<\/span>\s*<span>MP4<\/span>/);
    assert.match(html, /\/assets\/css\/direct-download\.css/);
    assert.match(html, /<html\b[^>]*\sdata-product-corners(?=[\s=>])/);
    assert.match(html, /<script type="module" src="\/assets\/js\/product-corner-path\.js"><\/script>/);
    assert.doesNotMatch(html, /<script>alert/);
  }
  assert.equal(env._db.prepare('SELECT share_download_count FROM files WHERE kv_key = ?').get(key).share_download_count, 1);

  for (const headers of [
    { Accept: '*/*' },
    { Accept: 'text/html', 'User-Agent': 'curl/8.12.0' },
    { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 IDM/6.42' },
    ...['wget', 'aria2', 'FDM', 'Thunder', 'python-requests', 'okhttp', 'Go-http-client', 'Node', 'undici', 'axios']
      .map(tool => ({ Accept: '*/*', 'User-Agent': `Mozilla/5.0 ${tool}/1.0` })),
    { Accept: 'text/html', 'User-Agent': '' },
    { Accept: 'text/html', 'User-Agent': 'unrecognized-client/1.0' },
    { Accept: 'application/octet-stream', 'User-Agent': via },
    { Accept: 'application/json, application/octet-stream;q=0.9', 'User-Agent': via },
    { Accept: 'text/html', 'X-Requested-With': 'xMlHtTpReQuEsT', 'User-Agent': via },
    { Accept: 'text/html', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'User-Agent': via },
    { Accept: '*/*', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'same-origin', 'User-Agent': via },
  ]) {
    const response = await request(headers);
    assert.equal(response.status, 422);
    assert.doesNotMatch(response.headers.get('Content-Type'), /text\/html/);
    assertDownloadNavigationCache(response);
  }
  const firstError = await request({ Accept: '*/*' });
  const secondError = await request({ Accept: '*/*' });
  assert.notEqual(firstError.headers.get('X-KVault-Download-Id'), secondError.headers.get('X-KVault-Download-Id'));

  const head = await request(navigation, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '24');
  assert.equal(fetch.mock.callCount(), 0);
  const range = await request({ ...navigation, Range: 'bytes=0-' });
  assert.equal(range.status, 206);
  // 开放式 Range 只覆盖首片
  assert.equal(range.headers.get('Content-Range'), 'bytes 0-3/24');
  assert.equal((await range.arrayBuffer()).byteLength, 4);
  // 单片的虚拟对象仍可直接整包下载（>1 片才会改成下载页 / 422）
  const direct = await request(navigation, 'GET', small);
  assert.equal(direct.status, 200);
  assert.doesNotMatch(direct.headers.get('Content-Type'), /text\/html/);
  assert.equal((await direct.arrayBuffer()).byteLength, 4);
});

function withDownloadPolicy(KVault) {
  const window = { location: { href: 'https://vault.test/' } };
  loadDownloader(() => {}, { window });
  return {
    downloadErrorFeedback: window.KVault.downloadErrorFeedback,
    canFallbackToNativeDownload: window.KVault.canFallbackToNativeDownload,
    ...KVault,
  };
}

function mountDirectDownload(KVault, fileSize = 1024, windowOptions = {}) {
  KVault = withDownloadPolicy(KVault);
  const script = readFileSync(new URL('../assets/js/direct-download.js', import.meta.url), 'utf8');
  const elements = Object.fromEntries([
    'file-name', ...[
      'progress', 'fill', 'percent', 'bytes', 'detail', 'status', 'start', 'start-label', 'browser-save', 'pause', 'pause-label', 'cancel',
      'feedback', 'feedback-title', 'feedback-message', 'reference', 'reference-id', 'copy', 'copy-status',
    ].map(name => 'download-' + name),
  ].map(id => [id, {
    style: {}, dataset: {}, addEventListener(_event, handler) { this.click = handler; },
  }]));
  elements['file-name'].textContent = 'video.mp4';
  vm.runInNewContext(script, {
    URL, window: { KVault, location: { href: 'https://vault.test/file/video?dl=1&password=secret' }, ...windowOptions },
    document: {
      querySelector: () => ({ dataset: { fileSize: String(fileSize) } }),
      getElementById: id => elements[id],
    },
  });
  return (name) => elements['download-' + name];
}

test('the direct page starts on click, retains authentication, and shows progress and completion', async () => {
  let onProgress;
  let finish;
  const size = 512 * 1024 * 1024;
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => true,
    async prepareResumableDownload(url, name, bytes, source) {
      assert.equal(new URL(url).searchParams.get('password'), 'secret');
      assert.equal(new URL(url).searchParams.has('dl'), false);
      assert.equal(name, 'video.mp4');
      assert.equal(bytes, size);
      assert.equal(source, 'direct');
      return { url, writable: null };
    },
    downloadResumable(_url, options) {
      assert.equal(options.requireTelegramChunks, true);
      onProgress = options.onProgress;
      return { promise: new Promise(resolve => { finish = resolve; }) };
    },
  }, size);
  assert.equal(onProgress, undefined);
  const download = ui('start').click();
  assert.equal(ui('status').textContent, '正在准备…');
  await new Promise(setImmediate);
  assert.equal(ui('start').hidden, true);
  assert.equal(ui('cancel').hidden, false);

  onProgress({ status: 'downloading', loaded: size / 4, total: size });
  assert.equal(ui('percent').textContent, '25%');
  assert.equal(ui('bytes').textContent, '128.0 MB / 512.0 MB');
  assert.equal(ui('fill').style.transform, 'scaleX(0.25)');
  onProgress({ status: 'retrying', segment: 4, loaded: size / 4, total: size });
  assert.match(ui('status').textContent, /正在重试第 4 片/);
  onProgress({ status: 'downloading', loaded: size, total: size });
  assert.equal(ui('status').textContent, '正在保存到本地…');
  assert.equal(ui('percent').textContent, '99%');

  finish({ ok: true, size });
  await download;
  assert.equal(ui('percent').textContent, '100%');
  assert.equal(ui('feedback').dataset.tone, 'success');
  assert.equal(ui('start-label').textContent, '重新下载');
  assert.equal(ui('cancel').hidden, true);
});

test('direct mocked picker interruption requires a separate browser-save click', async () => {
  const size = 500 * 1024 * 1024;
  let pickerCalls = 0, starts = 0;
  const window = {
    location: { href: 'https://vault.test/file/video?dl=1&password=secret' },
    async showSaveFilePicker() { pickerCalls++; throw new DOMException('picker closed', 'AbortError'); },
  };
  loadDownloader(() => assert.fail('only the mocked downloader may start'), {
    window, navigator: { storage: { getDirectory() {} }, serviceWorker: {} },
  });
  window.KVault.detectInAppBrowser = () => null;
  window.KVault.downloadResumable = (url, options) => {
    starts++;
    assert.equal(options.requireTelegramChunks, true);
    assert.equal(options.writable, null);
    assert.equal(new URL(url).searchParams.get('password'), 'secret');
    assert.equal(new URL(url).searchParams.get('downloadSource'), 'direct');
    return { promise: Promise.resolve({ ok: true, size }) };
  };
  const ui = mountDirectDownload(window.KVault, size, window);
  assert.equal(ui('browser-save').hidden, false);
  const first = ui('start').click();
  assert.equal(pickerCalls, 1, 'picker opens during the original click');
  await first;
  assert.equal(ui('status').textContent, '未选择保存位置，下载未开始');
  assert.equal(starts, 0, 'dismissing the picker does not start a download');
  await ui('browser-save').click();
  assert.equal(pickerCalls, 1, 'explicit browser-save does not reopen the picker');
  assert.equal(starts, 1);
  assert.equal(ui('status').textContent, '下载完成');
});

test('the direct page hides browser-save if staging is unavailable', async () => {
  const size = 500 * 1024 * 1024;
  const cancelled = new DOMException('picker closed', 'AbortError');
  const ui = mountDirectDownload({
    downloadBlobBudget: 256 * 1024 * 1024,
    detectInAppBrowser: () => null, canStageTelegramDownload: () => false,
    async prepareResumableDownload() { throw cancelled; },
    downloadResumable: () => assert.fail('a cancelled chooser cannot start a job'),
  }, size, { showSaveFilePicker() {} });
  assert.equal(ui('browser-save').hidden, true);
  await ui('start').click();
  assert.equal(ui('status').textContent, '未选择保存位置，下载未开始');
  assert.equal(ui('browser-save').hidden, true);
});

test('the direct page offers one browser-save action when there is no native picker', async () => {
  const size = 500 * 1024 * 1024;
  let starts = 0;
  const ui = mountDirectDownload({
    downloadBlobBudget: 256 * 1024 * 1024, detectInAppBrowser: () => null,
    canStageTelegramDownload: () => true,
    prepareResumableDownload: async url => ({ url, writable: null }),
    downloadResumable(_url, options) {
      starts++;
      assert.equal(options.requireTelegramChunks, true);
      return { promise: Promise.resolve({ ok: true, size }) };
    },
  }, size);
  assert.equal(ui('start-label').textContent, '由浏览器保存');
  assert.equal(ui('browser-save').hidden, true);
  await ui('start').click();
  assert.equal(starts, 1);
});

// Exercise the actual buttons, counter and scheduler; only the network and local writer are simulated.
for (const resumeImmediately of [false, true]) {
  test('direct page reports retained bytes after ' + (resumeImmediately ? 'rapid' : 'settled') + ' pause/resume', { timeout: 5000 }, async () => {
    const MiB = 1024 * 1024, block = 18 * MiB, size = 40 * MiB, recovered = MiB / 16;
    let now = 123456;
    const streams = [], ranges = [], writes = [];
    const run = loadDownloader(async (_url, req) => {
      if (req.method === 'HEAD') return new Response(null, { headers: {
        'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
        'X-KVault-Chunk-Size': String(block), ETag: '"v1"',
      } });
      const [_, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.Range).map(Number);
      ranges.push(start);
      const body = (start === block || start === block + 12 * MiB)
        ? new ReadableStream({ start(controller) { streams.push(controller); } })
        : new Uint8Array(end - start + 1);
      return new Response(body, { status: 206, headers: {
        'Content-Range': `bytes ${start}-${end}/${size}`, ETag: '"v1"',
      } });
    }, { Date: class extends Date { static now() { return now; } } });
    const ui = mountDirectDownload({
      downloadBlobBudget: size, detectInAppBrowser: () => null,
      prepareResumableDownload: async url => ({ url, writable: {
        write({ position, data }) { writes.push([position, data.size]); },
        truncate() {}, close() {}, abort() {},
      } }),
      downloadResumable: (url, options) => run(url, { ...options, maxConcurrency: 1 }),
    }, size);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const transfer = ui('start').click();
    try {
      await tick();
      now += 1000;
      streams[0].enqueue(new Uint8Array(12 * MiB + 128));
      await tick();
      assert.equal(ui('progress').value, 30 * MiB + 128);
      ui('pause').click();
      assert.equal(ui('pause-label').textContent, '继续下载');
      if (!resumeImmediately) {
        await tick();
        assert.equal(ui('progress').value, 30 * MiB, 'completed batches survive pause');
      }
      ui('pause').click();
      await tick();
      assert.equal(ui('progress').value, 30 * MiB, 'a quick resume must still publish the asynchronous rollback');
      now += 1000;
      streams[1].enqueue(new Uint8Array(recovered));
      await tick();
      assert.equal(ui('progress').value, 30 * MiB + recovered, 'the next range continues from the saved offset');
      assert.equal(ui('fill').style.transform, `scaleX(${(30 * MiB + recovered) / size})`);
      assert.match(ui('detail').textContent, /KB\/s/);
      streams[1].enqueue(new Uint8Array(block - 12 * MiB - recovered));
      streams[1].close();
      await transfer;
      assert.equal(ui('percent').textContent, '100%');
      assert.deepEqual(ranges, [0, block, 30 * MiB, 2 * block]);
      assert.deepEqual(writes, Array.from({ length: 40 }, (_, i) => [i * MiB, MiB]));
    } finally {
      ui('cancel').click();
      await transfer;
    }
  });
}

function mountAdminDownload(KVault) {
  KVault = withDownloadPolicy(KVault);
  const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  const start = html.indexOf('    async startTelegramDownload(');
  const end = html.indexOf('    /* ================= 下载（交给浏览器原生下载栏）', start);
  assert.ok(start >= 0 && end > start);
  const methods = vm.runInNewContext('({' + html.slice(start, end) + '})', { KVault });
  const messages = [];
  return Object.assign(methods, {
    telegramDownload: null, messages,
    showToast(...args) { messages.push(args); },
  });
}

test('admin shows chooser interruption and browser-save only starts on its explicit action', async () => {
  const size = 500 * 1024 * 1024;
  const cancelled = new DOMException('picker closed', 'AbortError');
  let capable = true, prepared = 0, started = 0;
  const admin = mountAdminDownload({
    guardDownload: () => false, downloadBlobBudget: 256 * 1024 * 1024,
    canStageTelegramDownload: () => capable,
    async prepareResumableDownload(url, _name, _size, source, options) {
      prepared++;
      assert.equal(source, 'admin');
      if (!options?.useBrowserStorage) throw cancelled;
      return { url, writable: null };
    },
    downloadResumable(_url, options) {
      started++;
      assert.equal(options.requireTelegramChunks, true);
      return { promise: Promise.resolve({ ok: true }) };
    },
  });
  await admin.startTelegramDownload('https://vault.test/file/demo', 'demo', size);
  assert.equal(admin.telegramDownload, null);
  assert.equal(started, 0);
  assert.match(admin.messages.at(-1)[0], /未选择保存位置/);
  const action = admin.messages.at(-1)[2];
  assert.equal(action.actionLabel, '由浏览器保存');
  await action.action();
  assert.equal(prepared, 2);
  assert.equal(started, 1);
  assert.equal(admin.messages.at(-1)[1], 'success');

  capable = false;
  await admin.startTelegramDownload('https://vault.test/file/demo', 'demo', size);
  assert.match(admin.messages.at(-1)[0], /未选择保存位置/);
  assert.equal(admin.messages.at(-1)[2], undefined);
  assert.equal(started, 1);
});

test('admin reports interruption after a download starts without offering the picker alternative', async () => {
  let aborted = 0;
  const admin = mountAdminDownload({
    guardDownload: () => false, downloadBlobBudget: 1, canStageTelegramDownload: () => true,
    prepareResumableDownload: async url => ({ url, writable: { async abort() { aborted++; } } }),
    downloadResumable(_url, options) {
      return { promise: Promise.reject(new DOMException('interrupted', 'AbortError'))
        .finally(() => options.writable.abort()) };
    },
  });
  await admin.startTelegramDownload('https://vault.test/file/demo', 'demo', 10);
  assert.deepEqual(admin.messages.at(-1).slice(0, 2), ['下载已中断，请重试', 'error']);
  assert.equal(admin.telegramDownload, null);
  assert.equal(aborted, 1);
});

function holdDownloadProgressReport() {
  let sample;
  return {
    get pending() { return Boolean(sample); },
    flush() {
      const callback = sample.callback;
      sample = null;
      callback();
    },
    globals: {
      Date: class extends Date { static now() { return 500; } },
      setTimeout(callback, delay) {
        if (delay !== 100) return setTimeout(callback, delay);
        const token = {};
        sample = { token, callback };
        return token;
      },
      clearTimeout(token) {
        if (token && token === sample?.token) sample = null;
        else clearTimeout(token);
      },
    },
  };
}

test('admin download paints the latest bytes before the first Telegram slice finishes', { timeout: 5000 }, async () => {
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const clock = holdDownloadProgressReport();
  let firstSlice;
  const run = loadDownloader(async (_url, req) => {
    if (req.method === 'HEAD') return telegramHead(8);
    if (req.headers.Range === 'bytes=0-3') {
      const body = new ReadableStream({ start(controller) { firstSlice = controller; } });
      return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } });
    }
    return segmentResponse(req.headers.Range, 8);
  }, clock.globals);
  const admin = mountAdminDownload({
    guardDownload: () => false,
    formatBytes: n => n + ' B',
    prepareResumableDownload: async url => ({ url, writable: { write() {}, close() {}, async abort() {} } }),
    downloadResumable: (url, options) => run(url, { ...options, maxConcurrency: 1 }),
  });
  const transfer = admin.startTelegramDownload('https://vault.test/file/demo', 'demo', 6);
  try {
    await tick();
    firstSlice.enqueue(Uint8Array.of(0));
    await tick();
    assert.equal(admin.telegramDownload.loaded, 1);
    assert.equal(admin.telegramDownload.total, 8);
    firstSlice.enqueue(Uint8Array.of(1));
    await tick();
    assert.ok(clock.pending, 'the coalesced byte update needs a trailing paint even while the stream waits');
    clock.flush();
    assert.equal(admin.telegramDownload.loaded, 2);
    assert.equal(admin.telegramDownload.status, '2 B / 8 B');
    firstSlice.enqueue(Uint8Array.of(2, 3));
    firstSlice.close();
    await transfer;
    assert.equal(admin.messages.at(-1)[1], 'success');
    assert.equal(clock.pending, false, 'successful completion cancels any scheduled trailing paint');
  } finally {
    admin.telegramDownload?.cancel();
    await transfer;
  }
});

for (const action of ['pause', 'cancel']) {
  test(action + ' cancels a pending trailing download progress update', { timeout: 5000 }, async () => {
    const clock = holdDownloadProgressReport();
    const tick = () => new Promise(resolve => setImmediate(resolve));
    let slice;
    const run = loadDownloader(async (_url, req) => {
      if (req.method === 'HEAD') return telegramHead(8);
      const body = new ReadableStream({ start(controller) { slice = controller; } });
      return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } });
    }, clock.globals);
    const events = [];
    const job = run('https://vault.test/file/demo', {
      autoSave: false, maxConcurrency: 1, onProgress: p => events.push(p.status),
    });
    const cancelled = assert.rejects(job.promise, /__CANCELLED__/);
    try {
      await tick();
      slice.enqueue(Uint8Array.of(0));
      await tick();
      slice.enqueue(Uint8Array.of(1));
      await tick();
      assert.equal(clock.pending, true);
      job[action]();
      await tick();
      assert.equal(clock.pending, false);
      assert.equal(events.at(-1), action === 'pause' ? 'paused' : 'downloading');
    } finally {
      job.cancel();
      await cancelled;
    }
  });
}

test('admin download clamps overreported bytes against the latest valid total', async () => {
  let report, finish;
  const admin = mountAdminDownload({
    guardDownload: () => false,
    formatBytes: n => n + ' B',
    prepareResumableDownload: async url => ({ url, writable: null }),
    downloadResumable(_url, { onProgress }) {
      report = onProgress;
      return { promise: new Promise(resolve => { finish = resolve; }), cancel() {} };
    },
  });
  const transfer = admin.startTelegramDownload('https://vault.test/file/demo', 'demo', 12);
  await new Promise(resolve => setImmediate(resolve));
  try {
    report({ loaded: 15, total: 8 });
    assert.equal(admin.telegramDownload.loaded, 8);
    assert.equal(admin.telegramDownload.total, 8);
    report({ status: 'cooldown', cooldownSec: 3, loaded: 4, total: 0 });
    assert.equal(admin.telegramDownload.total, 8, 'an absent size must not restore the stale listing size');
    assert.equal(admin.telegramDownload.status, '限流等待 3 秒 · 4 B / 8 B');
    report({ loaded: -1, total: NaN });
    assert.equal(admin.telegramDownload.loaded, 0);
    assert.equal(admin.telegramDownload.total, 8);
  } finally {
    finish({ ok: true });
    await transfer;
  }
});

test('the direct page displays the download error and reference separately', async () => {
  const id = '12345678-abcd-efab-1234-1234567890ab';
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => true,
    async prepareResumableDownload(url) { return { url, writable: null }; },
    downloadResumable() {
      return { promise: Promise.reject(new Error('分段失败 (HTTP 503) · 下载编号 ' + id)) };
    },
  });
  await ui('start').click();
  assert.equal(ui('feedback').dataset.tone, 'error');
  assert.match(ui('feedback-message').textContent, /^分段失败 \(HTTP 503\)/);
  assert.doesNotMatch(ui('feedback-message').textContent, /下载编号/);
  assert.equal(ui('reference').hidden, false);
  assert.equal(ui('reference-id').textContent, id);
});

test('the direct page offers system-browser guidance and copying in an in-app browser', async () => {
  let copied;
  let opened;
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => ({ key: 'wechat' }), canStageTelegramDownload: () => false,
    async copy(url) { copied = url; return true; },
    guardDownload(url) { opened = url; },
  });
  assert.equal(ui('feedback').dataset.tone, 'notice');
  assert.match(ui('feedback-message').textContent, /右上角菜单/);
  assert.equal(ui('copy').hidden, false);
  await ui('copy').click();
  assert.match(copied, /password=secret/);
  assert.equal(ui('copy-status').textContent, '链接已复制');
  await ui('start').click();
  assert.equal(opened, copied);
});

test('legacy KV shares and D1 bundles remain downloadable after their historical limit', async t => {
  const key = 'telegram:legacy-share.mp4';
  const metadata = {
    fileName: 'legacy-share.mp4', fileSize: 4, storageType: 'telegram',
    telegramChunked: true, telegramChunks: [{ i: 0, fileId: 'legacy-share-chunk', size: 4 }],
    shareMaxDownloads: 1, shareDownloadCount: 4,
  };
  const img_url = {
    async get(keyName) {
      assert.ok(!keyName.startsWith('dlc:'), 'downloads must not read retired counters');
      return null;
    },
    async getWithMetadata(keyName) {
      return keyName === key ? { value: '', metadata } : { value: null, metadata: null };
    },
  };
  const env = { img_url, TG_BOT_TOKEN: 'test' };
  const d1 = { ...env, ...makeMigratedEnv() };
  await registerFileRecord(d1, key, metadata);
  await writeBundle(d1, { slug: 'legacy-bundle', type: 'files', fileIds: [key] });
  d1._db.prepare('UPDATE bundles SET max_downloads = 1, download_count = 4 WHERE slug = ?').run('legacy-bundle');

  t.mock.method(globalThis, 'fetch', async url => new URL(url).pathname.endsWith('/getFile')
    ? Response.json({ ok: true, result: { file_path: 'legacy-chunk' } })
    : new Response(Uint8Array.of(1, 2, 3, 4)));

  for (const [bindings, query] of [[env, '?s=' + encodeURIComponent(key)], [d1, '?b=legacy-bundle']]) {
    const info = await shareInfo({ env: bindings, request: new Request('https://vault.test/api/share-info' + query) });
    assert.equal(info.status, 200);
    const data = await info.json();
    for (const name of ['maxDownloads', 'downloadCount', 'remainingDownloads']) assert.ok(!(name in data));
    const url = new URL(data.fileUrl || data.files[0].fileUrl, 'https://vault.test');
    url.searchParams.set('dl', '1');
    if (data.bundle) url.searchParams.set('b', data.slug);
    for (let i = 0; i < 2; i++) {
      const result = await onRequest({ request: new Request(url), env: bindings, params: { path: key } });
      assert.equal(result.status, 200);
      assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2, 3, 4]);
    }
  }
  assert.equal(d1._db.prepare('SELECT download_count FROM bundles WHERE slug = ?').get('legacy-bundle').download_count, 4);
});

const fastRetryTimers = { setInterval: (callback) => setInterval(callback, 1) };
const diagnosticId = '41e06ffa-487c-42cd-84f5-47fbd6eaffa0';

test('a 503 slows Telegram to one lane and recovers after four clean transfers', async () => {
  const size = 68;
  let cleanTransfers = 0;
  const initial = [];
  const calls = [];
  let active = 0;
  let peakRetries = 0;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(size);
    const range = options.headers.Range;
    calls.push(range);
    if (calls.length <= 3) {
      return new Promise(resolve => {
        initial.push({ range, resolve });
        if (initial.length === 3) {
          for (const [index, request] of initial.entries()) {
            request.resolve(index === 0
              ? new Response(null, { status: 503 })
              : segmentResponse(request.range, size));
          }
        }
      });
    }
    active++;
    if (cleanTransfers < 4) assert.equal(active, 1);
    peakRetries = Math.max(peakRetries, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    cleanTransfers++;
    return segmentResponse(range, size);
  }, fastRetryTimers);

  const result = await download('https://vault.test/file/sample', { autoSave: false }).promise;
  assert.equal(calls.filter(range => range === initial[0].range).length, 2);
  assert.equal(calls.length, 18);
  assert.ok(peakRetries >= 2 && peakRetries <= 3);
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], Array.from({ length: size }, (_, i) => i));
});

test('Telegram retries only the interrupted irregular slice at the original boundary', async () => {
  const requests = [];
  const etag = '"known-version"';
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return new Response(null, { headers: {
      'Content-Length': '10', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
      'X-KVault-Chunk-Lengths': '4,2,4', ETag: etag,
    } });
    const range = options.headers.Range;
    const firstRequest = !requests.includes(range);
    requests.push(range);
    assert.equal(options.headers['If-Range'], etag);
    if (range === 'bytes=0-3' && firstRequest) {
      let started = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (started) controller.error(new TypeError('network error'));
          else {
            started = true;
            controller.enqueue(Uint8Array.of(0, 1));
          }
        },
      }), { status: 206, headers: {
        'Content-Range': 'bytes 0-3/10', ETag: etag, 'X-KVault-Download-Id': diagnosticId,
      } });
    }
    const response = segmentResponse(range, 10);
    response.headers.set('ETag', etag);
    return response;
  }, fastRetryTimers);

  const result = await download('https://vault.test/file/sample', { autoSave: false, maxConcurrency: 1 }).promise;
  assert.deepEqual(requests, ['bytes=0-3', 'bytes=0-3', 'bytes=4-5', 'bytes=6-9']);
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], Array.from({ length: 10 }, (_, i) => i));
});

for (const mode of ['resume', 'legacy', 'replace']) {
  test('Telegram disk recovery after a near-complete slice: ' + mode, async () => {
    const MiB = 1024 * 1024;
    const size = 18 * MiB;
    const first = Buffer.alloc(size, 0x43);
    const replacement = Buffer.alloc(size - 19, 0x58);
    const saved = Buffer.alloc(size);
    const ranges = [];
    let source = first;
    let probes = 0;
    let savedLength;
    const tag = () => source === first ? '"v1"' : '"v2"';
    const download = loadDownloader(async (_url, req) => {
      if (req.method === 'HEAD') {
        probes++;
        const res = telegramHead(source.length);
        res.headers.set('X-KVault-Chunk-Size', String(size));
        if (mode !== 'legacy') res.headers.set('ETag', tag());
        return res;
      }
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.Range).map(Number);
      ranges.push(start);
      const responseHeaders = { 'Content-Range': `bytes ${start}-${end}/${source.length}` };
      if (mode !== 'legacy') responseHeaders.ETag = tag();
      if (ranges.length === 1) {
        // A short body can end normally even though its Range promised a full slice.
        return new Response(first.subarray(0, 17 * MiB + 53), { status: 206, headers: responseHeaders });
      }
      if (mode === 'replace' && ranges.length === 2) {
        source = replacement;
        return new Response(null, { status: 412, headers: { 'X-KVault-Download-Error': 'version-changed' } });
      }
      if (mode !== 'legacy') assert.equal(req.headers['If-Range'], tag());
      return new Response(source.subarray(start, end + 1), { status: 206, headers: responseHeaders });
    });
    const result = await download('https://vault.test/file/large', { maxConcurrency: 1, writable: {
      async write({ position, data }) {
        assert.ok(data.size <= MiB);
        Buffer.from(await data.arrayBuffer()).copy(saved, position);
      },
      async truncate(length) { savedLength = length; }, async close() {},
    } }).promise;
    assert.equal(probes, mode === 'replace' ? 2 : 1);
    assert.deepEqual(ranges, mode === 'legacy' ? [0, 0] : mode === 'replace' ? [0, 17 * MiB, 0] : [0, 17 * MiB]);
    assert.equal(savedLength, source.length);
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(saved.subarray(0, savedLength)), hash(source));
    assert.equal(result.metrics.receivedBytes - result.size, mode === 'resume' ? 53 : 17 * MiB + 53);
    assert.equal(result.metrics.retries, 1);
  });
}

test('replacing a same-size later part invalidates the previous If-Range before opening Telegram', async t => {
  const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:TEST' };
  const key = 'telegram:changed.bin';
  const metadata = { fileName: 'changed.bin', storageType: 'telegram', fileSize: 8,
    telegramChunked: true, telegramFileId: 'first', uploadTime: 12345,
    telegramChunks: [{ i: 0, fileId: 'first', size: 4 }, { i: 1, fileId: 'second', size: 4 }],
  };
  const request = (init) => onRequest({ env, params: { path: key },
    request: new Request('https://vault.test/file/changed.bin', init), waitUntil() {},
  });
  const origin = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected fetch'); });
  t.mock.method(console, 'warn', () => {});
  await registerFileRecord(env, key, metadata);
  const oldTag = (await request({ method: 'HEAD' })).headers.get('ETag');
  assert.ok(oldTag);
  metadata.telegramChunks[1].fileId = 'replacement';
  await registerFileRecord(env, key, metadata);
  const res = await request({ headers: { Range: 'bytes=6-7', 'If-Range': oldTag } });
  assert.equal(res.status, 412);
  assert.equal(res.headers.get('X-KVault-Download-Error'), 'version-changed');
  assert.equal(origin.mock.callCount(), 0);
});

test('ordinary Telegram files preserve Retry-After without refetching a valid path', async t => {
  clearTgFilePathMemoryCache();
  let fileCalls = 0, pathCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/getFile')) {
      pathCalls++;
      if (pathCalls === 1) return Response.json({ parameters: { retry_after: 1 } }, { status: 429 });
      return Response.json({ ok: true, result: { file_path: 'documents/test' } });
    }
    if (++fileCalls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '6' } });
    return new Response('ok');
  });
  const get = () => handleTelegramFile({ request: new Request('https://vault.test/file/test'),
    env: { TG_BOT_TOKEN: '12345:TEST' } }, 'test');
  const throttledPath = await get();
  assert.equal(throttledPath.status, 429);
  assert.equal(throttledPath.headers.get('Retry-After'), '1');
  assert.equal(fileCalls, 0);
  const throttledFile = await get();
  assert.equal(throttledFile.status, 429);
  assert.equal(throttledFile.headers.get('Retry-After'), '6');
  assert.equal(await (await get()).text(), 'ok');
  assert.equal(pathCalls, 2);
  assert.equal(fileCalls, 2);
});

test('retry exhaustion identifies the failed slice and latest available download ID', async () => {
  let failures = 0;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(8);
    if (options.headers.Range === 'bytes=0-3') return segmentResponse(options.headers.Range, 8);
    failures++;
    if (failures === 1) return new Response(null, { status: 502 });
    if (failures === 2) return new Response(null, { status: 504 });
    if (failures === 3) return new Response(null, { status: 503, headers: {
      'X-KVault-Download-Id': diagnosticId,
    } });
    throw new TypeError('network error');
  }, fastRetryTimers);
  await assert.rejects(download('https://vault.test/file/sample', { autoSave: false }).promise,
    new RegExp('第 2 片.*' + diagnosticId));
  assert.equal(failures, 7);
});

test('Telegram refuses an unaligned fallback when the HEAD manifest boundaries are missing', async () => {
  const download = loadDownloader(async (_url, options) => {
    assert.equal(options.method, 'HEAD');
    const response = telegramHead(24);
    response.headers.delete('X-KVault-Chunk-Size');
    return response;
  });
  await assert.rejects(download('https://vault.test/file/sample', { autoSave: false }).promise, /无法确认 Telegram 分片边界/);
});

test('repeated body errors recover within the existing concurrency cap', async () => {
  const size = 64;
  const initial = [];
  let failedReads = 0;
  let active = 0;
  let peakAfterFailures = 0;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(size);
    const range = options.headers.Range;

    function respond() {
      if (range === 'bytes=0-3' && failedReads < 2) {
        failedReads++;
        return new Response(new ReadableStream({
          pull(controller) { controller.error(new TypeError('network error')); },
        }), { status: 206, headers: { 'Content-Range': 'bytes 0-3/64' } });
      }
      return segmentResponse(range, size);
    }

    if (initial.length < 3) {
      return new Promise(resolve => {
        initial.push(() => resolve(respond()));
        if (initial.length === 3) initial.forEach(send => send());
      });
    }

    active++;
    if (failedReads === 2) peakAfterFailures = Math.max(peakAfterFailures, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    return respond();
  }, fastRetryTimers);

  const result = await download('https://vault.test/file/sample', { autoSave: false }).promise;
  assert.equal(failedReads, 2);
  assert.ok(peakAfterFailures >= 1 && peakAfterFailures <= 3);
  assert.equal(result.blob.size, size);
});

test('a full 18 MiB Telegram slice passes the original body through the public route', async t => {
  clearTgFilePathMemoryCache();
  const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:TEST' };
  const key = 'telegram:full-passthrough.flac';
  const chunkSize = 18 * 1024 * 1024;
  const totalSize = 5 * chunkSize;
  await registerFileRecord(env, key, {
    fileName: 'full-passthrough.flac', storageType: 'telegram', telegramChunked: true, fileSize: totalSize,
    telegramChunks: Array.from({ length: 5 }, (_, i) => ({ i, fileId: `passthrough-${i}`, size: chunkSize })),
  });

  const upstream = new Response(new Uint8Array(chunkSize).fill(23), {
    headers: { 'Content-Length': String(chunkSize) },
  });
  const pull = t.mock.method(upstream.body, 'getReader');
  const tee = t.mock.method(upstream.body, 'tee');
  const pipe = t.mock.method(upstream.body, 'pipeTo');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: class {
    constructor() { assert.fail('an exact Telegram slice must not use a FixedLengthStream'); }
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'FixedLengthStream', original);
    else delete globalThis.FixedLengthStream;
  });

  const requests = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const address = new URL(url);
    if (address.pathname.endsWith('/getFile')) {
      assert.equal(address.searchParams.get('file_id'), 'passthrough-3');
      return Response.json({ ok: true, result: { file_path: 'full-chunk' } });
    }
    assert.equal(new Headers(options.headers).get('Range'), null);
    return upstream;
  });

  const response = await onRequest({
    request: new Request(`https://vault.test/file/${encodeURIComponent(key)}?downloadSource=direct`, {
      headers: { Range: 'bytes=56623104-75497471' },
    }),
    env, params: { path: key }, waitUntil() {},
  });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), `bytes 56623104-75497471/${totalSize}`);
  assert.equal(response.headers.get('Content-Length'), String(chunkSize));
  assert.ok(response.headers.get('ETag'));
  assert.ok(response.headers.get('X-KVault-Download-Id'));
  assert.equal(response.body, upstream.body);
  assert.equal(requests.mock.callCount(), 2);
  for (const mock of [pull, tee, pipe]) assert.equal(mock.mock.callCount(), 0);
  assert.equal((await response.arrayBuffer()).byteLength, chunkSize);
});

test('admin list and preview both use the shared downloader for a large Telegram file', async () => {
  const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  function extract(begin, end) {
    return html.slice(html.indexOf(begin), html.indexOf(end, html.indexOf(begin)));
  }

  const window = { location: { href: 'https://vault.test/admin', origin: 'https://vault.test' } };
  loadDownloader(() => {}, { window });
  const KVault = window.KVault;
  const size = 324 * 1024 * 1024;
  const large = { name: 'telegram:large.flac', metadata: {
    fileName: 'large.flac', fileSize: size, storageType: 'telegram', telegramChunked: true,
  } };
  const small = { name: 'small.flac', metadata: {
    fileName: 'small.flac', fileSize: 1024, storageType: 'telegram',
  } };
  const segmented = [];
  const native = [];
  const notices = [];
  let previewFile;
  let failDownload = false;
  let finishDownload;
  let aborted = false;
  KVault.prepareResumableDownload = async (url, name, bytes, source) => {
    assert.equal(name, large.metadata.fileName);
    assert.equal(bytes, size);
    assert.equal(source, 'admin');
    return { url, writable: { async abort() { aborted = true; } } };
  };
  KVault.downloadResumable = (url, options) => {
    segmented.push(url);
    assert.equal(options.requireTelegramChunks, true);
    options.onProgress({ loaded: size / 2, total: size });
    return {
      promise: failDownload ? Promise.reject(new Error('Telegram HTTP 503')).finally(() => options.writable.abort())
        : new Promise(resolve => { finishDownload = resolve; }),
      cancel() {},
    };
  };
  const admin = vm.runInNewContext('({' +
    extract('    downloadEntry(', '    /* ================= 下载（') +
    extract('    openPreview(item, source) {', '    onSearchEscape(') +
    '})', {
      KVault, KVaultQuickLook: { open(files, index, _source, describe) { previewFile = describe(files[index]); }, close() {} },
    });
  const menu = vm.runInNewContext('({' + extract('    fileActionGroups() {', '    allPageSelected() {') + '})');
  Object.assign(admin, {
    baseURL: 'https://vault.test', fileActionItem: large, pageEntries: [large, small],
    entryName: file => file.metadata.fileName,
    triggerDownload: (...args) => native.push(args),
    showToast: (...args) => notices.push(args),
    isShowMedia: () => false,
  });

  const click = menu.fileActionGroups.call(admin).flat().find(action => action.id === 'download').run;
  const job = click();
  await new Promise(setImmediate);
  assert.equal(admin.telegramDownload.loaded, size / 2);
  finishDownload();
  await job;
  assert.equal(admin.telegramDownload, null);
  assert.equal(segmented.length, 1);
  assert.deepEqual(native, []);

  failDownload = true;
  admin.openPreview(large);
  await previewFile.download();
  assert.equal(segmented.length, 2);
  assert.ok(aborted);
  assert.deepEqual(notices.at(-1).slice(0, 2), ['Telegram HTTP 503', 'error']);
  admin.downloadEntry(small);
  assert.deepEqual(native, [['https://vault.test/file/small.flac', 'small.flac']]);
});

test('upload preview uses the real item-aware path during the click and preserves ordinary downloads', async () => {
  const source = readFileSync(new URL('../assets/js/index.js', import.meta.url), 'utf8');
  const section = source.slice(source.indexOf('      async startResumableDownload('), source.indexOf('      /* ===== 历史管理 ===== */'));
  const size = 500 * 1024 * 1024;
  const large = { url: 'https://vault.test/file/telegram%3Alarge.mp4', name: 'large.mp4',
    metadata: { fileSize: size, storageType: 'telegram', telegramChunked: true } };
  const ordinary = { url: 'https://vault.test/file/r2.mp4', name: 'r2.mp4', size, storageType: 'r2' };
  const calls = [], notices = [];
  let preview;
  const window = { location: { href: 'https://vault.test/upload' } };
  loadDownloader(() => assert.fail('network must be mocked'), { window });
  const KVault = window.KVault;
  KVault.guardDownload = () => false;
  KVault.canStageTelegramDownload = () => true;
  KVault.prepareResumableDownload = async (url, name, bytes, source, options) => {
    calls.push(['prepare', url, name, bytes, source]);
    if (!options?.useBrowserStorage) throw new DOMException('chooser closed', 'AbortError');
    return { url, writable: null };
  };
  KVault.downloadResumable = (_url, options) => {
    calls.push(['segmented']);
    assert.equal(options.requireTelegramChunks, true);
    return { promise: Promise.resolve({ ok: true, size }) };
  };
  const app = Object.assign(vm.runInNewContext('({' + section + '})', {
    window, KVaultQuickLook: {
      open(files, index, _source, describe) { preview = describe(files[index]); },
      close() { calls.push(['close']); },
    },
  }), {
    uploadedFiles: [large, ordinary], downloadProgress: { active: false },
    getCleanFileUrl: file => file.url, getDisplayName: file => file.name, buildDownloadUrl: url => url,
    triggerDownload(...args) { calls.push(['native', ...args]); },
    showToast(...args) { notices.push(args); },
  });

  app.openPreview(large);
  const originalClick = preview.download();
  assert.deepEqual(calls, [['close'], ['prepare', large.url, large.name, size, 'home']],
    'close the modal and open the picker in the same click, not a later task');
  await originalClick;
  assert.match(notices.at(-1)[0], /未选择保存位置/);
  assert.equal(calls.length, 2);
  await notices.at(-1)[2].action();
  assert.deepEqual(calls.slice(2), [['prepare', large.url, large.name, size, 'home'], ['segmented']]);

  app.openPreview(ordinary);
  preview.download();
  assert.deepEqual(calls.at(-1), ['native', ordinary.url, ordinary.name]);
  assert.equal(calls.filter(call => call[0] === 'close').length, 1);
});
