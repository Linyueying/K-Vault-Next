import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { clearTgFilePathMemoryCache, getTelegramFilePathCached, handleTelegramFile, onRequest, telegramDownloadPage } from '../functions/file/[[path]].js';

import { registerFileRecord } from '../functions/utils/file-record.js';
import { makeMigratedEnv, readAdminOptions } from './test-utils.mjs';
import { onRequest as shareInfo } from '../functions/api/share-info.js';
import { writeBundle } from '../functions/utils/share-bundle.js';
import { buildPasswordFields } from '../functions/utils/share-options.js';
import { saveRuntimeConfig } from '../functions/utils/runtime-config.js';

const appCore = readFileSync(new URL('../assets/js/app-core.js', import.meta.url), 'utf8');
const downloadEngine = readFileSync(new URL('../assets/js/download-engine.js', import.meta.url), 'utf8');
const spoolWorker = readFileSync(new URL('../assets/telegram-download/stream.js', import.meta.url), 'utf8');

function loadDownloader(fetch, globals = {}) {
  const window = globals.window || { location: { href: 'https://vault.test/' } };
  const ctx = vm.createContext({
    window, fetch, URL, Blob, ReadableStream, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
  });
  vm.runInContext(appCore, ctx);
  vm.runInContext(downloadEngine, ctx);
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

test('Telegram memory lanes seal bounded Blob batches and discard sealed bytes on a short replay', async () => {
  const MiB = 1024 * 1024, span = 5 * MiB, size = span * 2;
  const rangeAttempts = new Map();
  const rawSizes = [];
  const headers = {
    ETag: '"memory-v1"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
    'X-KVault-Chunk-Size': String(span),
  };

  class TracedBlob extends Blob {
    constructor(parts, options) {
      super(parts, options);
      const raw = parts.reduce((n, part) => n + (ArrayBuffer.isView(part) ? part.byteLength : 0), 0);
      if (raw) rawSizes.push(raw);
    }
  }

  const download = loadDownloader(async (_url, opts) => {
    if (opts.method === 'HEAD') {
      return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
    }
    const range = opts.headers.Range;
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
    assert.equal(end + 1 - start, span);
    const attempt = 1 + (rangeAttempts.get(range) || 0);
    rangeAttempts.set(range, attempt);
    const short = start === 0 && attempt === 1;
    let i = 0;
    const data = new ReadableStream({
      pull(controller) {
        if (i === (short ? 4 : 5)) return controller.close();
        controller.enqueue(new Uint8Array(MiB).fill(short ? 255 : i + start / MiB));
        i++;
      },
    });
    return new Response(data, {
      status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}` },
    });
  }, { Blob: TracedBlob });

  const { blob } = await download('https://vault.test/file/sample', { autoSave: false }).promise;
  assert.equal(rangeAttempts.get(`bytes=0-${span - 1}`), 2, 'resume the memory lane from its original starting byte');
  assert.equal(rangeAttempts.get(`bytes=${span}-${size - 1}`), 1);
  const expected = Buffer.alloc(size);
  for (let i = 0; i < 10; i++) expected.fill(i, i * MiB, (i + 1) * MiB);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), expected);
  assert.ok(rawSizes.includes(4 * MiB));
  assert.ok(rawSizes.every(n => n <= 4 * MiB), 'do not materialize a complete streamed memory lane all at once');
});

test('large Telegram direct links expand during healthy bodies, bound the window and abort all lanes', async () => {
  const MiB = 1024 ** 2, span = 18 * MiB, size = 12 * span + 37;
  const url = 'https://vault.test/file/large?downloadSource=direct';
  for (const [deviceMemory, maxConcurrency, expected] of [[8, 6, 6], [4, 6, 2], [8, 4, 4], [8, 1, 1]]) {
    const requests = [], streams = [];
    let width;
    const download = loadDownloader(async (_, init) => {
      const headers = { ETag: '"large"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
      if (init.method === 'HEAD') {
        width = init.headers['X-KVault-Path-Prefetch'];
        return new Response(null, { headers: {
          ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span),
        } });
      }
      const start = requests.length * span;
      requests.push(init);
      return new Response(new ReadableStream({ start(c) { streams.push(c); } }), { status: 206, headers: {
        ...headers, 'Content-Range': `bytes ${start}-${start + span - 1}/${size}`,
      } });
    }, { navigator: { deviceMemory }, window: { location: new URL(url) } });
    const job = download(url, { autoSave: false, requireTelegramChunks: true, maxConcurrency });
    await new Promise(setImmediate);
    const initial = streams.length;
    // Keep every body open. More slots should become available without waiting for EOF.
    for (const stream of streams.slice()) stream.enqueue(new Uint8Array(4 * MiB));
    await new Promise(setImmediate);
    job.cancel();
    await assert.rejects(job.promise, /__CANCELLED__/);
    assert.equal(initial, Math.min(3, expected));
    assert.equal(width, initial === 1 ? undefined : String(initial));
    assert.equal(requests.length, expected);
    for (const [i, init] of requests.entries()) {
      assert.equal(init.headers.Range, `bytes=${i * span}-${(i + 1) * span - 1}`);
      assert.equal(init.headers['If-Range'], '"large"');
      assert.ok(init.signal.aborted);
    }
  }
});

// Hold each response open so admission and backpressure are observable without timers.
function stalledDirectDownload(t, { writable, clock = Date } = {}) {
  const span = 18 * 1024 ** 2, size = 12 * span;
  const url = 'https://vault.test/file/stalled', streams = [], warm = [];
  const window = Object.assign(new EventTarget(), { location: new URL(url) });
  const navigator = { onLine: true };
  const download = loadDownloader(async (_, init) => {
    const headers = { ETag: '"pinned"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
    if (init.method === 'HEAD') return new Response(null, { headers: {
      ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span), 'X-KVault-Path-Prefetch': '1',
    } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    const distance = init.headers['X-KVault-Path-Prefetch'];
    if (distance) warm.push(Math.floor(start / span) + Number(distance));
    return new Response(new ReadableStream({ start(c) { streams.push(c); } }), { status: 206, headers: {
      ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`,
    } });
  }, { window, navigator, Date: clock });
  const job = download(url, { requireTelegramChunks: true, autoSave: false, writable });
  t.after(async () => {
    job.cancel();
    await assert.rejects(job.promise, /__CANCELLED__/);
  });
  return { streams, warm, span, job, window, navigator };
}

test('large direct Blob ramps on sealed MiB, warms consecutive paths and bounds a slow leading part', async t => {
  const MiB = 1024 ** 2;
  const { streams, warm, span } = stalledDirectDownload(t);
  await new Promise(setImmediate);
  for (let i = 0; i < 3; i++) {
    streams[i].enqueue(new Uint8Array(MiB));
    await new Promise(setImmediate);
    assert.equal(streams.length, 4 + i);
  }
  assert.deepEqual(warm, [3, 4, 5, 6, 7, 8]);
  streams[1].enqueue(new Uint8Array(span - MiB));
  streams[1].close();
  await new Promise(setImmediate);
  assert.equal(streams.length, 6, 'a completed sibling still counts against the 108 MiB window');
});

test('only a manual pause lets a large direct download ramp again on fresh data', async t => {
  const MiB = 1024 ** 2;
  const { streams, job, window, navigator } = stalledDirectDownload(t);
  await new Promise(setImmediate);
  job.pause();
  await new Promise(setImmediate);
  job.resume();
  await new Promise(setImmediate);
  assert.equal(streams.length, 3 + 3);
  streams.at(-1).enqueue(new Uint8Array(MiB));
  await new Promise(setImmediate);
  assert.equal(streams.length, 3 + 4);
  navigator.onLine = false;
  window.dispatchEvent(new Event('offline'));
  await new Promise(setImmediate);
  navigator.onLine = true;
  window.dispatchEvent(new Event('online'));
  await new Promise(setImmediate);
  streams.at(-1).enqueue(new Uint8Array(4 * MiB));
  await new Promise(setImmediate);
  assert.equal(streams.length, 3 + 4 + 3);
});

test('large direct Blob resumes only sealed bytes of a pinned irregular part after pause', async () => {
  const MiB = 1024 ** 2, span = 13 * MiB + 11, size = span + 6 * MiB;
  const url = 'https://vault.test/file/resume', requests = [];
  const source = Buffer.alloc(size);
  for (let i = 0; i < size; i += MiB) source.fill(1 + i / MiB, i, Math.min(size, i + MiB));
  let stream;
  const download = loadDownloader(async (_, init) => {
    const headers = { ETag: '"v1"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
    if (init.method === 'HEAD') return new Response(null, { headers: {
      ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Lengths': [span, size - span].join(','),
    } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    requests.push([start, end, init.headers['If-Range']]);
    const body = requests.length === 1 ? new ReadableStream({ start(c) { stream = c; } }) : source.subarray(start, end + 1);
    return new Response(body, { status: 206, headers: {
      ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`,
    } });
  }, { window: { location: new URL(url) } });
  const job = download(url, { autoSave: false, requireTelegramChunks: true, maxConcurrency: 1 });
  await new Promise(setImmediate);
  stream.enqueue(source.subarray(0, 12345));
  stream.enqueue(source.subarray(12345, 7 * MiB));
  stream.enqueue(new Uint8Array(37).fill(255)); // Unsealed tail must be discarded.
  await new Promise(setImmediate);
  job.pause();
  job.resume();
  const result = await job.promise;
  assert.deepEqual(requests, [[0, span - 1, '"v1"'], [7 * MiB, span - 1, '"v1"'], [span, size - 1, '"v1"']]);
  assert.equal(result.metrics.receivedBytes, size + 37);
  assert.equal(result.metrics.retries, 0);
  assert.ok(source.equals(Buffer.from(await result.blob.arrayBuffer())));
});

test('interrupted direct Blob replays a short suffix and discards all checkpoints on a version change', async () => {
  const MiB = 1024 ** 2, span = 18 * MiB, size = span + 1;
  const url = 'https://vault.test/file/replaced', requests = [];
  let stream, version = 0;
  const download = loadDownloader(async (_, init) => {
    if (init.method === 'HEAD') return new Response(null, { headers: {
      'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
      'X-KVault-Chunk-Size': String(span), ETag: `"v${++version}"`,
    } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    requests.push([start, init.headers['If-Range']]);
    if (requests.length === 3) return new Response(null, { status: 412, headers: {
      'X-KVault-Download-Error': 'version-changed',
    } });
    const body = requests.length === 1 ? new ReadableStream({ start(c) { stream = c; } })
      : requests.length === 2 ? new Uint8Array(MiB).fill(255) : new Uint8Array(end - start + 1).fill(version);
    return new Response(body, { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${size}`, ETag: `"v${version}"`,
    } });
  }, { window: { location: new URL(url) } });
  const job = download(url, { autoSave: false, requireTelegramChunks: true, maxConcurrency: 1 });
  await new Promise(setImmediate);
  stream.enqueue(new Uint8Array(MiB).fill(1));
  await new Promise(setImmediate);
  stream.error(new Error('connection reset'));
  const result = await job.promise;
  assert.deepEqual(requests, [[0, '"v1"'], [MiB, '"v1"'], [MiB, '"v1"'], [0, '"v2"'], [span, '"v2"']]);
  assert.equal(result.metrics.retries, 2);
  assert.ok(Buffer.from(await result.blob.arrayBuffer()).equals(Buffer.alloc(size, 2)));
});

test('direct disk ramp uses observed write overlap without multiplying queue latency by the lane count', async t => {
  const MiB = 1024 ** 2;
  let now = 100;
  const { streams } = stalledDirectDownload(t, {
    writable: { async write() { now += 10; } },
    clock: class extends Date { static now() { return now; } },
  });
  await new Promise(setImmediate);
  const send = async () => { streams[0].enqueue(new Uint8Array(MiB)); await new Promise(setImmediate); };
  await send();
  await send();
  assert.equal(streams.length, 3, 'no spare writer capacity yet');
  now += 30;
  await send();
  assert.equal(streams.length, 4, 'writes used half of the observed time');
});

test('direct native file writes wait for the disk before adding lanes and retain exact BYOB bytes', async () => {
  const MiB = 1024 ** 2, span = 5 * MiB, size = 5 * span + 37;
  const url = 'https://vault.test/file/direct', gate = Promise.withResolvers(), saved = Buffer.alloc(size);
  const requests = [], writes = [];
  class NativeWriter {
    async write({ position, data }) {
      assert.ok(ArrayBuffer.isView(data) && data.byteLength <= MiB);
      writes.push(position);
      await gate.promise;
      saved.set(data, position);
    }
  }
  const download = loadDownloader(async (_, init) => {
    const headers = { ETag: '"disk"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
    if (init.method === 'HEAD') return new Response(null, { headers: {
      ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span),
    } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    requests.push(start);
    const part = new Uint8Array(end - start + 1);
    for (let i = 0; i < part.length; i += MiB) part.fill(1 + (start + i) / MiB, i, i + MiB);
    return new Response(spoolTestStream(part, true), { status: 206, headers: {
      ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`,
    } });
  }, { window: { location: new URL(url) }, FileSystemWritableFileStream: NativeWriter });
  const job = download(url, { requireTelegramChunks: true, writable: new NativeWriter() });
  await new Promise(setImmediate);
  const stalled = [requests.length, writes.length];
  gate.resolve();
  const result = await job.promise;
  assert.deepEqual(stalled, [3, 3]);
  assert.equal(result.metrics.receivedBytes, size);
  assert.ok(result.metrics.peakWindowBytes <= 2 * MiB * result.metrics.peakLanes);
  assert.equal(requests.length, 6);
  assert.equal(writes.length, 26);
  for (let i = 0; i < size; i += MiB) {
    assert.ok(saved.subarray(i, i + MiB).equals(Buffer.alloc(Math.min(MiB, size - i), 1 + i / MiB)));
  }
});

test('oversize Telegram downloads without disk support do not issue an unbounded GET', async () => {
  const download = loadDownloader(async (_url, options) => {
    assert.equal(options.method, 'HEAD');
    return telegramHead(24);
  });
  await assert.rejects(download('https://vault.test/file/sample', { maxBlobBytes: 4 }).promise, /无法暂存/);
});

function testSpool(size = 24, beforeWrite) {
  const data = new Uint8Array(size);
  const writes = [];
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
            async write({ position, data: part }) {
              if (beforeWrite) await beforeWrite({ position, data: part });
              const isView = ArrayBuffer.isView(part);
              const bytes = isView ? part : new Uint8Array(await part.arrayBuffer());
              writes.push({ position, size: bytes.byteLength, isView });
              await Promise.resolve(); // The caller must retain the backing through the write.
              data.set(bytes, position);
            },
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
  return { files, removed, writes, globals, data, getSaved: () => saved };
}

test('Telegram startup opens the OPFS directory during worker activation without creating a file early', async () => {
  const spool = testSpool();
  const { storage, serviceWorker } = spool.globals.navigator;
  const ready = Promise.withResolvers();
  const register = serviceWorker.register;
  const getDirectory = storage.getDirectory;
  let opened = false;
  serviceWorker.register = async () => { await ready.promise; return register(); };
  storage.getDirectory = () => { opened = true; return getDirectory(); };
  const calls = [];
  const download = loadDownloader(async (_url, init) => {
    calls.push(init.method);
    return init.method === 'HEAD' ? telegramHead(24) : segmentResponse(init.headers.Range, 24);
  }, spool.globals);
  const job = download('https://vault.test/file/sample', { maxBlobBytes: 4, requireTelegramChunks: true });
  await new Promise(setImmediate);
  const before = { opened, files: spool.files.size, calls: calls.slice() };
  ready.resolve();
  await job.promise;
  assert.deepEqual(before, { opened: true, files: 0, calls: ['HEAD'] });
  assert.equal((await spool.getSaved()).byteLength, 24);
});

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

test('desktop OPFS starts the second lane after one healthy slice, keeping the mobile ramp conservative', async () => {
  for (const deviceMemory of [8, 4]) {
    const spool = testSpool(), gate = Promise.withResolvers(), seen = [];
    spool.globals.navigator.deviceMemory = deviceMemory;
    const download = loadDownloader(async (_url, options) => {
      const range = options.headers.Range;
      if (range) {
        seen.push(range);
        if (seen.length > 1) await gate.promise;
      }
      const response = range ? segmentResponse(range, 24) : telegramHead(24);
      response.headers.set('ETag', '"spool"');
      return response;
    }, spool.globals);
    const job = download('https://vault.test/file/sample', { maxBlobBytes: 4 });
    await new Promise(setImmediate);
    const initial = seen.slice();
    gate.resolve();
    await job.promise;
    assert.deepEqual(initial, deviceMemory > 4 ? ['bytes=0-3','bytes=4-7','bytes=8-11'] : ['bytes=0-3','bytes=4-7']);
    assert.equal(seen.length, 6);
    assert.deepEqual([...new Uint8Array(await spool.getSaved())], Array.from({ length: 24 }, (_, i) => i));
  }
});

test('going offline releases stalled Telegram headers, resumes once and cancels a late body', async () => {
  const window = Object.assign(new EventTarget(), { location: new URL('https://vault.test/') });
  const navigator = { onLine: true }, pending = Promise.withResolvers(), states = [], signals = [];
  let discarded = false;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(4);
    signals.push(options.signal);
    return signals.length === 1 ? pending.promise : segmentResponse(options.headers.Range, 4);
  }, { window, navigator });
  const job = download('/file/slow', { autoSave: false, requireTelegramChunks: true,
    onProgress: p => states.push(p.status) });
  await new Promise(setImmediate);
  navigator.onLine = false;
  window.dispatchEvent(new Event('offline'));
  await new Promise(setImmediate);
  const offline = { calls: signals.length, aborted: signals[0].aborted, status: states.at(-1) };
  navigator.onLine = true;
  window.dispatchEvent(new Event('online'));
  await new Promise(setImmediate);
  const resumed = signals.length;
  pending.resolve(new Response(new ReadableStream({ cancel() { discarded = true; } }), { status: 503 }));
  const result = await job.promise;
  assert.deepEqual(offline, { calls: 1, aborted: true, status: 'offline' });
  assert.equal(resumed, 2);
  assert.equal(result.metrics.retries, 0);
  assert.equal(discarded, true);
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], [0,1,2,3]);
});

function spoolTestStream(bytes, byteMode) {
  return new ReadableStream({
    ...(byteMode ? { type: 'bytes' } : {}),
    start(controller) {
      for (let i = 0; i < bytes.length; i += 317810) {
        controller.enqueue(bytes.slice(i, i + 317810));
      }
      controller.close();
    },
  });
}

test('OPFS uses exact BYOB batches with byte streams, retaining fallback and rejecting extra bytes before the final write', async () => {
  const batch = 1024 * 1024, size = batch + 173;
  const expected = Uint8Array.from({ length: size }, (_, i) => (i * 31) ^ (i >>> 8));
  for (const [byteMode, extra] of [[true, 0], [false, 0], [true, 1]]) {
    const spool = testSpool(size);
    const download = loadDownloader(async (_url, options) => {
      const headers = { ETag: '"v1"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
      if (options.method === 'HEAD') return new Response(null, { headers: {
        ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(size),
      } });
      assert.equal(options.headers.Range, `bytes=0-${size - 1}`);
      const output = new Uint8Array(size + extra);
      output.set(expected);
      return new Response(spoolTestStream(output, byteMode), { status: 206, headers: {
        ...headers, 'Content-Range': `bytes 0-${size - 1}/${size}`,
      } });
    }, spool.globals);
    const job = download('https://vault.test/file/sample', { maxBlobBytes: 4 });
    if (extra) {
      await assert.rejects(job.promise, /分段响应超出请求长度/);
      assert.equal(spool.getSaved(), undefined);
      assert.ok(spool.writes.every(write => write.position < batch));
    } else {
      await job.promise;
      assert.deepEqual(new Uint8Array(await spool.getSaved()), expected);
      assert.deepEqual(spool.writes, [
        { position: 0, size: batch, isView: byteMode },
        { position: batch, size: 173, isView: byteMode },
      ]);
    }
    assert.equal(spool.files.size, 0);
  }
});

for (const spoolMode of [false, true]) {
  test('Telegram disk pipeline reads one batch ahead and honours write backpressure, OPFS=' + spoolMode, async () => {
    const batch = 1024 * 1024, size = 3 * batch + 19;
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const positions = [];
    let reads = 0;
    const writer = {
      async write({ position }) {
        positions.push(position);
        if (!position) { started.resolve(); await release.promise; }
      },
      async close() {},
    };
    const spool = testSpool(size, writer.write);
    const download = loadDownloader(async (_url, req) => {
      if (req.method === 'HEAD') {
        const head = telegramHead(size);
        head.headers.set('X-KVault-Chunk-Size', String(size));
        return head;
      }
      const body = new ReadableStream({
        ...(spoolMode ? { type: 'bytes' } : {}),
        pull(controller) {
          const n = Math.min(batch, size - reads * batch);
          controller.enqueue(new Uint8Array(n).fill(++reads));
          if (n < batch) controller.close();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: 206, headers: { 'Content-Range': `bytes 0-${size - 1}/${size}` } });
    }, spool.globals);
    const job = download('https://vault.test/file/sample', spoolMode ? { maxBlobBytes: 4 } : { writable: writer });
    await started.promise;
    await new Promise(setImmediate);
    const stalled = { reads, positions: positions.slice() };
    release.resolve();
    await job.promise;
    assert.deepEqual(stalled, { reads: 2, positions: [0] });
    assert.deepEqual(positions, [0, batch, 2 * batch, 3 * batch]);
    if (spoolMode) {
      const bytes = new Uint8Array(await spool.getSaved());
      assert.ok(bytes.every((value, i) => value === Math.floor(i / batch) + 1));
    }
  });
}

test('Telegram disk pipeline cancels an idle reader immediately on write failure', { timeout: 3000 }, async () => {
  const batch = 1024 * 1024, size = 3 * batch;
  let reads = 0, cancelled = 0, aborted = 0, requests = 0;
  const download = loadDownloader(async (_url, req) => {
    if (req.method === 'HEAD') {
      const head = telegramHead(size);
      head.headers.set('X-KVault-Chunk-Size', String(size));
      return head;
    }
    requests++;
    const body = new ReadableStream({
      pull(controller) { if (++reads === 1) controller.enqueue(new Uint8Array(batch)); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    return new Response(body, { status: 206, headers: { 'Content-Range': `bytes 0-${size - 1}/${size}` } });
  });
  const job = download('/file/sample', { writable: {
    async write() { await new Promise(setImmediate); throw new DOMException('full', 'QuotaExceededError'); },
    async abort() { aborted++; },
  } });
  try { await assert.rejects(job.promise, /存储不足/); } finally { job.cancel(); }
  assert.deepEqual({ reads, cancelled, aborted, requests }, { reads: 2, cancelled: 1, aborted: 1, requests: 1 });
});

test('pausing during a pending write resumes at the committed offset, discarding read-ahead', async () => {
  const batch = 1024 * 1024, size = 3 * batch;
  const seen = [], writes = [], gate = Promise.withResolvers(), writing = Promise.withResolvers();
  const download = loadDownloader(async (_url, req) => {
    if (req.method === 'HEAD') {
      const head = telegramHead(size);
      head.headers.set('X-KVault-Chunk-Size', String(size));
      head.headers.set('ETag', '"disk-v1"');
      return head;
    }
    const start = Number(req.headers.Range.match(/\d+/)[0]);
    seen.push(start);
    return new Response(new Uint8Array(size - start).fill(seen.length), { status: 206, headers: {
      'Content-Range': `bytes ${start}-${size - 1}/${size}`, ETag: '"disk-v1"',
    } });
  });
  const job = download('/file/sample', { writable: {
    async write({ position, data }) {
      writes.push([position, new Uint8Array(await data.arrayBuffer())[0]]);
      if (!position) { writing.resolve(); await gate.promise; }
    },
    async close() {},
  } });
  await writing.promise;
  job.pause();
  job.resume();
  await new Promise(setImmediate);
  assert.deepEqual(seen, [0]);
  gate.resolve();
  await job.promise;
  assert.deepEqual(seen, [0, batch]);
  assert.deepEqual(writes, [[0, 1], [batch, 2], [2 * batch, 2]]);
});

for (const mode of ['success', 'unsupported', 'failed-write', 'cancel', 'storage-moved']) {
  test('dedicated OPFS writer transfers bounded batches and releases its lock: ' + mode, async () => {
    const batch = 1024 * 1024, size = 3 * batch + 19, spool = testSpool(size);
    const source = Uint8Array.from({ length: size }, (_, i) => (i >>> 9) + i);
    const events = [];
    let terminated = 0;
    const file = {
      write(bytes, { at }) {
        assert.ok(bytes.byteLength <= batch);
        // Simulate a partial write. A zero-length result must fail closed.
        if (mode === 'failed-write') return 0;
        const n = Math.min(bytes.byteLength, batch / 2);
        spool.data.set(bytes.subarray(0, n), at);
        return n;
      },
      truncate(length) { assert.equal(length, size); },
      getSize() { return size; },
      flush() { events.push('flush'); },
      close() { events.push('unlocked'); },
    };
    const handle = { async createSyncAccessHandle() {
      if (mode === 'unsupported') throw new Error('not supported');
      return file;
    } };
    const writing = Promise.withResolvers();
    spool.globals.Worker = class {
      constructor(url) {
        assert.equal(url, '/assets/js/telegram-spool-worker.js');
        this.scope = { Uint8Array, ArrayBuffer, postMessage: (message, transfer) => {
          const data = structuredClone(message, { transfer });
          queueMicrotask(() => this.onmessage?.({ data }));
        } };
        vm.runInNewContext(readFileSync(new URL('..' + url, import.meta.url), 'utf8'), this.scope);
      }
      postMessage(message, transfer) {
        events.push(message.type);
        const data = message.type === 'open' ? { ...message, handle } : structuredClone(message, { transfer });
        if (message.type === 'write') {
          assert.equal(transfer[0].byteLength, 0);
          writing.resolve();
        }
        queueMicrotask(() => this.scope.onmessage({ data }));
      }
      terminate() { terminated++; }
    };
    const requests = [];
    const download = loadDownloader(async (_url, req) => {
      requests.push(req.method);
      if (mode === 'storage-moved' && requests.length > 1) {
        if (req.method === 'HEAD') return new Response(null, { headers: {
          'X-KVault-Storage': 'r2', 'Content-Length': String(size),
        } });
        if (requests.length === 2) return new Response(null, { status: 412, headers: {
          'X-KVault-Download-Error': 'version-changed',
        } });
        return new Response(source);
      }
      if (req.method === 'HEAD') {
        const head = telegramHead(size);
        head.headers.set('X-KVault-Chunk-Size', String(size));
        return head;
      }
      return new Response(spoolTestStream(source, true), { status: 206, headers: {
        'Content-Range': `bytes 0-${size - 1}/${size}`,
      } });
    }, spool.globals);
    const job = download('/file/sample', { maxBlobBytes: 4 });
    if (mode === 'cancel') {
      await Promise.race([writing.promise, job.promise]);
      job.cancel();
      await assert.rejects(job.promise, /__CANCELLED__/);
      assert.equal(spool.getSaved(), undefined);
    } else if (mode === 'storage-moved') {
      const result = await job.promise;
      assert.equal(result.reason, 'storage-moved');
      assert.equal(result.fallbackNative, true);
      assert.deepEqual(requests, ['HEAD', 'GET', 'HEAD']);
      assert.deepEqual(events, ['open', 'abort', 'unlocked']);
      assert.equal(spool.getSaved(), undefined);
    } else if (mode === 'failed-write') {
      await assert.rejects(job.promise, /无法写入/);
      assert.equal(spool.getSaved(), undefined);
    } else {
      await job.promise;
      assert.deepEqual(new Uint8Array(await spool.getSaved()), source);
    }
    assert.equal(terminated, 1);
    assert.equal(spool.files.size, 0);
    assert.equal(spool.writes.length, mode === 'unsupported' ? 4 : 0);
    if (mode === 'success') assert.deepEqual(events, [
      'open', 'write', 'write', 'write', 'write', 'truncate', 'close', 'flush', 'unlocked',
    ]);
    if (mode !== 'unsupported') assert.equal(events.at(-1), 'unlocked');
  });
}

test('cancelling an OPFS transfer releases its pending byte reader and removes the spool', async () => {
  const spool = testSpool();
  let startRead;
  const reading = new Promise(resolve => { startRead = resolve; });
  let cancelled = false;
  const download = loadDownloader(async (_url, options) => {
    if (options.method === 'HEAD') return telegramHead(24);
    return new Response(new ReadableStream({
      type: 'bytes',
      pull() { startRead(); },
      cancel() { cancelled = true; },
    }), { status: 206, headers: { 'Content-Range': 'bytes 0-3/24' } });
  }, spool.globals);
  const job = download('https://vault.test/file/sample', { maxBlobBytes: 4 });
  await reading;
  job.cancel();
  await assert.rejects(job.promise, /__CANCELLED__/);
  assert.equal(cancelled, true);
  assert.equal(spool.getSaved(), undefined);
  assert.deepEqual(spool.writes, []);
  assert.equal(spool.files.size, 0);
  assert.equal(spool.removed.length, 1);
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

test('Telegram startup overlaps first getFile with HEAD delivery and shares it with the first Range', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const paths = [], bodies = [], jobs = [], hints = [];
  const releaseHead = Promise.withResolvers(), releasePath = Promise.withResolvers();
  const record = { metadata: { telegramChunked: true, fileSize: 8,
    telegramChunks: [0, 1].map(i => ({ i, size: 4, fileId: 'start-' + i })),
  } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const address = new URL(url);
    assert.equal(options.redirect, 'manual');
    if (address.pathname.endsWith('/getFile')) {
      const id = address.searchParams.get('file_id');
      paths.push(id);
      await releasePath.promise;
      return Response.json({ ok: true, result: { file_path: id } });
    }
    bodies.push(address.pathname.split('/').at(-1));
    return new Response(Uint8Array.of(1, 2, 3, 4));
  });
  const download = loadDownloader(async (url, init) => {
    const request = new Request(url, init);
    hints.push([request.method, request.headers.get('X-KVault-Download-Start')]);
    const response = await handleTelegramFile({
      env: { TG_BOT_TOKEN: '12345:TEST' }, request, waitUntil(task) { jobs.push(task); },
    }, 'start', record);
    if (init.method === 'HEAD') await releaseHead.promise;
    return response;
  });
  const job = download('https://vault.test/file/start', { autoSave: false, maxConcurrency: 1, requireTelegramChunks: true });
  await new Promise(setImmediate);
  const beforeHead = paths.slice();
  releaseHead.resolve();
  await new Promise(setImmediate);
  const beforePath = { calls: hints.length, paths: paths.slice(), bodies: bodies.slice() };
  releasePath.resolve();
  const result = await job.promise;
  await Promise.all(jobs);
  assert.deepEqual(beforeHead, ['start-0']);
  assert.deepEqual(beforePath, { calls: 2, paths: ['start-0'], bodies: [] });
  assert.deepEqual(hints, [['HEAD', '1'], ['GET', null], ['GET', null]]);
  assert.deepEqual(paths, ['start-0', 'start-1']);
  assert.deepEqual(bodies, paths);
  assert.equal(result.blob.size, 8);
});

for (const status of [200, 429]) {
  test(`Telegram startup reuses a ${status} path lookup completed during the Range cache read`, async t => {
    clearTgFilePathMemoryCache();
    const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    t.after(() => {
      clearTgFilePathMemoryCache();
      if (original) Object.defineProperty(globalThis, 'caches', original);
      else delete globalThis.caches;
    });
    const path = Promise.withResolvers(), edge = Promise.withResolvers();
    let matches = 0;
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
      async match() { return ++matches === 1 ? null : edge.promise; },
      async put() {},
    } } });
    const jobs = [];
    const lookups = [];
    t.mock.method(console, 'warn', () => {});
    t.mock.method(globalThis, 'fetch', async url => {
      if (!new URL(url).pathname.endsWith('/getFile')) return new Response(Uint8Array.of(1, 2, 3, 4));
      lookups.push(new URL(url).searchParams.get('file_id'));
      await path.promise;
      return status === 429 ? Response.json({ parameters: { retry_after: 30 } }, { status })
        : Response.json({ ok: true, result: { file_path: 'test.bin' } });
    });
    const request = (method, headers) => handleTelegramFile({
      env: { TG_BOT_TOKEN: '12345:TEST' }, request: new Request('https://vault.test/file/start', { method, headers }),
      waitUntil(p) { jobs.push(p); },
    }, 'start', { metadata: { telegramChunked: true, fileSize: 4, telegramChunks: [{ i: 0, size: 4, fileId: 'cold' }] } });
    // Start both L2 reads before the HEAD lookup reaches getFile.
    const head = request('HEAD', { 'X-KVault-Download-Start': '1' });
    const first = request('GET', { Range: 'bytes=0-3' });
    assert.equal((await head).status, 200);
    await new Promise(setImmediate);
    assert.equal(matches, 2);
    path.resolve();
    await Promise.all(jobs);
    edge.resolve(null);
    const response = await first;
    assert.equal(response.status, status === 429 ? 429 : 206);
    if (status === 429) assert.ok(Number(response.headers.get('Retry-After')) > 0);
    await response.arrayBuffer();
    assert.deepEqual(lookups, ['cold']);
  });
}

test('Telegram startup joins the active getFile without another edge lookup', async t => {
  clearTgFilePathMemoryCache();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    clearTgFilePathMemoryCache();
    if (old) Object.defineProperty(globalThis, 'caches', old);
    else delete globalThis.caches;
  });
  let reads = 0, writes = 0;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match() { reads++; return null; },
    async put() { writes++; },
  } } });
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), jobs = [];
  const api = t.mock.method(globalThis, 'fetch', () => { started.resolve(); return gate.promise; });
  const get = prefetch => getTelegramFilePathCached({}, 'joining', {
    request: new Request('https://vault.test/file/x'), waitUntil(p) { jobs.push(p); },
  }, { useKv: false, prefetch });
  const warming = get(true);
  await started.promise;
  const foreground = get(false);
  gate.resolve(Response.json({ ok: true, result: { file_path: 'file.bin' } }));
  assert.deepEqual(await Promise.all([warming, foreground]), ['file.bin', 'file.bin']);
  await Promise.all(jobs);
  assert.deepEqual([reads, api.mock.callCount(), writes], [1, 1, 1]);
});

test('Telegram startup retains foreground retries when a shared speculative lookup fails', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const gate = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (!new URL(url).pathname.endsWith('/getFile')) return new Response(Uint8Array.of(1, 2, 3, 4));
    if (++attempts === 1) return gate.promise;
    return Response.json({ ok: true, result: { file_path: 'test.bin' } });
  });
  const jobs = [];
  const request = (method, headers) => handleTelegramFile({
    env: { TG_BOT_TOKEN: '12345:TEST' }, request: new Request('https://vault.test/file/start', { method, headers }),
    waitUntil(p) { jobs.push(p); },
  }, 'start', { metadata: { telegramChunked: true, fileSize: 4, telegramChunks: [{ i: 0, size: 4, fileId: 'retry' }] } });
  await request('HEAD', { 'X-KVault-Download-Start': '1' });
  const first = request('GET', { Range: 'bytes=0-3' });
  gate.resolve(Response.json({}, { status: 503 }));
  const response = await first;
  await Promise.all(jobs);
  assert.equal(response.status, 206);
  assert.equal((await response.arrayBuffer()).byteLength, 4);
  assert.equal(attempts, 2);
});

test('Telegram startup omits the hint for cross-origin, unknown and non-file probes', async () => {
  const hints = [];
  const download = loadDownloader(async (_url, init) => {
    hints.push(new Headers(init.headers).get('X-KVault-Download-Start'));
    return init.method === 'HEAD' ? telegramHead(4) : segmentResponse(init.headers.Range, 4);
  });
  for (const [url, requireTelegramChunks] of [['https://other.test/file/x', true], ['/file/x', false], ['/api/manage/collect?download=x', true]]) {
    await download(url, { autoSave: false, requireTelegramChunks }).promise;
  }
  assert.deepEqual(hints, Array(6).fill(null));
});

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

test('parallel Telegram lanes warm one future path each without speculative body requests', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const paths = [], bodies = [], hints = [], jobs = [];
  const gate = Promise.withResolvers();
  const metadata = { telegramChunked: true, fileSize: 28,
    telegramChunks: Array.from({ length: 7 }, (_, i) => ({ i, size: 4, fileId: 'lane-' + i })),
  };
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    const address = new URL(url);
    if (address.pathname.endsWith('/getFile')) {
      const id = address.searchParams.get('file_id');
      paths.push(id);
      return Response.json({ ok: true, result: { file_path: id } });
    }
    const i = Number(address.pathname.split('-').at(-1));
    bodies.push(i);
    return new Response(new ReadableStream({ async start(controller) {
      await gate.promise;
      controller.enqueue(new Uint8Array(4).fill(i));
      controller.close();
    } }));
  });
  const download = loadDownloader((url, init) => {
    const request = new Request(url, init);
    if (request.method === 'GET') hints.push(request.headers.get('X-KVault-Path-Prefetch'));
    return handleTelegramFile({
      request, env: { TG_BOT_TOKEN: 'fixture', TG_DOWNLOAD_PATH_PREFETCH: '1' },
      waitUntil(task) { jobs.push(task); },
    }, 'sample', { metadata });
  });
  const job = download('https://vault.test/file/sample', { maxConcurrency: 3, autoSave: false });
  await new Promise(setImmediate);
  const before = { paths: paths.slice().sort(), bodies: bodies.slice() };
  gate.resolve();
  const { blob } = await job.promise;
  await Promise.all(jobs);
  assert.deepEqual(before, { paths: metadata.telegramChunks.slice(0, 6).map(c => c.fileId), bodies: [0, 1, 2] });
  assert.deepEqual(hints, ['3', '3', '3', '3', null, null, null]);
  assert.deepEqual(paths.sort(), metadata.telegramChunks.map(c => c.fileId));
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], Array.from({ length: 28 }, (_, i) => i >> 2));
});

test('direct startup warms only the requested first lanes with opt-in, then accepts one bounded path six parts ahead', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const span = 18 * 1024 ** 2, url = 'https://vault.test/file/sample?downloadSource=direct';
  const metadata = { telegramChunked: true, fileSize: 8 * span,
    telegramChunks: Array.from({ length: 8 }, (_, i) => ({ i, size: span, fileId: 'direct-' + i })),
  };
  const paths = [], bodies = [], jobs = [];
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    const address = new URL(url);
    const id = address.searchParams.get('file_id');
    if (id) {
      paths.push(id);
      return Response.json({ ok: true, result: { file_path: id } });
    }
    bodies.push(address.pathname.split('/').pop());
    return new Response(new ReadableStream(), { headers: { 'Content-Length': String(span) } });
  });
  async function request(method, headers, enabled = true) {
    const response = await handleTelegramFile({
      env: { TG_BOT_TOKEN: 'fixture', TG_DOWNLOAD_PATH_PREFETCH: enabled ? '1' : '0' },
      request: new Request(url, { method, headers }), waitUntil(p) { jobs.push(p); },
    }, 'sample', { metadata });
    await Promise.all(jobs);
    return response;
  }
  const hints = { 'X-KVault-Download-Start': '1', 'X-KVault-Path-Prefetch': '3' };
  await request('HEAD', hints, false);
  await request('HEAD', { ...hints, 'X-KVault-Path-Prefetch': '6' });
  assert.deepEqual(paths, ['direct-0']);
  await request('HEAD', hints);
  assert.deepEqual(paths, ['direct-0', 'direct-1', 'direct-2']);
  assert.deepEqual(bodies, []);
  for (const distance of ['6', '7']) {
    const response = await request('GET', { Range: `bytes=0-${span - 1}`, 'X-KVault-Path-Prefetch': distance });
    assert.equal(response.status, 206);
    await response.body.cancel();
  }
  assert.deepEqual(paths, ['direct-0', 'direct-1', 'direct-2', 'direct-6']);
  assert.deepEqual(bodies, ['direct-0', 'direct-0']);
});

test('a Telegram 429 suppresses subsequent speculative getFile calls without denying other foreground paths', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const paths = [];
  t.mock.method(globalThis, 'fetch', async url => {
    paths.push(new URL(url).searchParams.get('file_id'));
    return paths.length === 1 ? Response.json({ parameters: { retry_after: 15 } }, { status: 429 })
      : Response.json({ ok: true, result: { file_path: 'valid.bin' } });
  });
  const resolve = (id, prefetch) => getTelegramFilePathCached({}, id, null, { useKv: false, prefetch });
  assert.equal(await resolve('limited', true), null);
  assert.equal(await resolve('next', true), null);
  assert.equal(await resolve('limited', false), null);
  assert.equal(await resolve('other', false), 'valid.bin');
  assert.deepEqual(paths, ['limited', 'other']);
});

test('repeated chunk readers respect the same scoped getFile cooldown without blocking unrelated parts', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const paths = [];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    const id = new URL(url).searchParams.get('file_id');
    if (!id) return new Response(Uint8Array.of(1, 2, 3, 4));
    paths.push(id);
    if (id === 'sample-0') return Response.json({ parameters: { retry_after: 30 } }, { status: 429 });
    return Response.json({ ok: true, result: { file_path: id } });
  });
  for (const range of ['bytes=0-3', 'bytes=1-3']) {
    const response = await fileRequest({ Range: range });
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('Retry-After')) > 0);
  }
  const other = await fileRequest({ Range: 'bytes=4-7' });
  assert.equal(other.status, 206);
  await other.arrayBuffer();
  assert.deepEqual(paths, ['sample-0', 'sample-1']);
});

test('aborting a chunk stops its origin GET and retries, without cancelling a shared path lookup', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const lookup = Promise.withResolvers(), pending = Promise.withResolvers();
  let paths = 0, bodies = 0, originSignal;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/getFile')) {
      paths++;
      await lookup.promise;
      return Response.json({ ok: true, result: { file_path: 'chunk.bin' } });
    }
    if (++bodies === 1) return new Response(Uint8Array.of(1,2,3,4));
    originSignal = options.signal;
    await pending.promise;
    return new Response(null, { status: 503 });
  });
  const read = signal => handleTelegramFile({
    request: new Request('https://vault.test/file/x', { signal, headers: { Range: 'bytes=0-3' } }),
    env: { TG_BOT_TOKEN: '12345:TEST' },
  }, 'x', { metadata: { telegramChunked: true, fileSize: 4,
    telegramChunks: [{ i: 0, fileId: 'shared-path', size: 4 }] } });
  const previous = new AbortController(), current = new AbortController();
  const first = read(previous.signal), second = read();
  previous.abort();
  lookup.resolve();
  await new Promise(setImmediate);
  const third = read(current.signal);
  await new Promise(setImmediate);
  current.abort();
  const stopped = originSignal?.aborted;
  pending.resolve();
  const replies = await Promise.all([first, second, third]);
  assert.deepEqual(replies.map(r => r.status), [499, 206, 499]);
  assert.equal(stopped, true);
  assert.deepEqual({ paths, bodies }, { paths: 1, bodies: 2 });
  assert.equal((await replies[1].arrayBuffer()).byteLength, 4);
});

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

function liveDownloadEnv(t) {
  const records = new Map();
  const env = {
    ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:LOCAL_TEST',
    img_url: {
      async get(k, options) {
        const value = records.get(k)?.value;
        return value && options?.type === 'json' ? JSON.parse(value) : (value ?? null);
      },
      async getWithMetadata(k) { return records.get(k) || { value: null, metadata: null }; },
      async put(k, value, options) { records.set(k, { value, metadata: options?.metadata || null }); },
    },
  };
  t.after(() => env._db.close());
  return env;
}

function attachmentFixture(t, body) {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  const opened = [], paths = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/getFile')) {
      const id = url.searchParams.get('file_id');
      paths.push(id);
      return Response.json({ ok: true, result: { file_path: id } });
    }
    const i = Number(url.pathname.split('ahead-').pop());
    opened.push(i);
    return body(i, init.signal, opened.filter(index => index === i).length);
  });
  const read = (signal, headers = {}) => handleTelegramFile({
    request: new Request('https://vault.test/file/mobile', { signal, headers }),
    __kvTelegramAttachment: true, env: { TG_BOT_TOKEN: 'fixture' },
  }, 'mobile', { metadata: { telegramChunked: true, fileSize: 12,
    telegramChunks: [0, 1, 2].map(i => ({ i, size: 4, fileId: 'ahead-' + i })) } });
  return { read, opened, paths };
}

test('Android attachment primes one adjacent read and preserves it across an interrupted current part', async t => {
  const pulls = [];
  const { read, opened, paths } = attachmentFixture(t, (i, signal, attempt) => {
    if (!i && attempt === 1) return new Response(Uint8Array.of(0, 1));
    let offset = 0;
    return new Response(new ReadableStream({
      pull(c) {
        pulls.push(i);
        c.enqueue(Uint8Array.of(4 * i + offset++));
        if (offset === 4) c.close();
      },
    }, { highWaterMark: 0 }));
  });
  const response = await read(undefined, { Range: 'bytes=1-10' });
  const reader = response.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  await new Promise(setImmediate);
  assert.deepEqual(opened, [0], 'no lookahead before the download manager starts reading');
  assert.deepEqual([...(await reader.read()).value], [1]);
  await new Promise(setImmediate);
  assert.deepEqual(opened, [0, 1]);
  assert.deepEqual(pulls, [1], 'park one upstream read, never drain a future part');
  const output = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    output.push(...value);
  }
  assert.deepEqual(output, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(opened, [0, 1, 0, 2]);
  assert.deepEqual(paths, ['ahead-0', 'ahead-1', 'ahead-2']);
});

test('Android attachment finishes the current slice before surfacing a rate-limited neighbour', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const { read, opened } = attachmentFixture(t, i => i === 0 ? new Response(new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(0)); c.enqueue(Uint8Array.of(1, 2, 3)); c.close(); },
  })) : new Response(null, { status: 429, headers: { 'Retry-After': '7' } }));
  const reader = (await read()).body.getReader();
  assert.deepEqual([...(await reader.read()).value], [0]);
  await new Promise(setImmediate);
  assert.deepEqual([...(await reader.read()).value], [1, 2, 3]);
  await assert.rejects(reader.read(), /download interrupted/);
  assert.deepEqual(opened, [0, 1]);
  const { status, retryAfter, chunkIndex, sentBytes } = warnings.mock.calls[0].arguments[1];
  assert.deepEqual([status, retryAfter, chunkIndex, sentBytes], [429, 7, 1, 4]);
});

for (const pending of [true, false]) {
  test('Android attachment releases both streams when cancelled during ' + (pending ? 'headers' : 'read-ahead'), async t => {
    const released = [], signals = [], gate = Promise.withResolvers();
    const { read, opened } = attachmentFixture(t, async (i, signal) => {
      signals.push(signal);
      if (i && pending) await gate.promise;
      return new Response(new ReadableStream({
        start(c) { c.enqueue(Uint8Array.of(4 * i)); },
        cancel() { released.push(i); },
      }));
    });
    const client = new AbortController();
    const reader = (await read(client.signal)).body.getReader();
    await reader.read();
    await new Promise(setImmediate);
    if (pending) await reader.cancel();
    else client.abort();
    gate.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(opened, [0, 1]);
    assert.ok(signals.every(s => s.aborted));
    assert.deepEqual(released.sort(), [0, 1]);
  });
}

test('Android download manager can reopen a bounded, version-pinned HTTP attachment outside the service worker', async t => {
  const env = liveDownloadEnv(t);
  await saveRuntimeConfig(env, 'download', { telegramLiveEnabled: true });
  const key = 'telegram:android.mp4', url = new URL('/file/' + encodeURIComponent(key), 'https://vault.test');
  const chunks = [4, 4, 4, 4, 2].map((size, i) => ({ i, size, fileId: 'mobile-' + i }));
  const metadata = { fileName: '演讲.mp4', fileSize: 18, storageType: 'telegram', telegramChunked: true, telegramChunks: chunks };
  await registerFileRecord(env, key, metadata);
  const opened = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const target = new URL(input);
    if (target.pathname.endsWith('/getFile')) {
      return Response.json({ ok: true, result: { file_path: target.searchParams.get('file_id') } });
    }
    const i = Number(target.pathname.split('mobile-').pop());
    opened.push(i);
    return new Response(Uint8Array.from({ length: chunks[i].size }, (_, j) => i * 4 + j));
  });
  const request = (method, headers = {}) => onRequest({ env, params: { path: key }, request: new Request(url, { method, headers }) });
  const via = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/125 Mobile Safari/537.36 Via/5.0' };
  for (const headers of [via, { 'User-Agent': 'Mozilla/5.0 Chrome/125', 'X-Requested-With': 'mark.via.gp' }]) {
    const html = await (await request('GET', headers)).text();
    assert.match(html, /data-live-attachment="true"/);
    assert.doesNotMatch(html, /telegram-live-session\.js/);
  }
  url.search = '?dl=1&downloadMode=tg-attachment';
  const head = await request('HEAD');
  assert.equal(head.headers.get('X-KVault-Telegram-Attachment'), '1');
  assert.equal((await request('GET')).status, 412, 'no unversioned attachment');
  url.searchParams.set('tgVersion', head.headers.get('ETag'));
  assert.equal((await request('GET', { Range: 'bytes=0-', 'If-Range': '"stale"' })).status, 412);
  assert.deepEqual(opened, []);
  const attachment = await request('GET', via);
  assert.equal(attachment.status, 200);
  assert.match(attachment.headers.get('Content-Disposition'), /^attachment;/);
  assert.match(attachment.headers.get('Cache-Control'), /no-store/);
  assert.equal(attachment.headers.get('Content-Length'), '18');
  assert.deepEqual(opened, [0], 'later parts wait for the reader');
  await attachment.body.cancel();
  const manager = await request('GET', { 'User-Agent': 'AndroidDownloadManager' });
  assert.deepEqual([...new Uint8Array(await manager.arrayBuffer())], Array.from({ length: 18 }, (_, i) => i));
  const resume = await request('GET', { Range: 'bytes=7-' });
  assert.equal(resume.status, 206);
  assert.equal(resume.headers.get('Content-Range'), 'bytes 7-17/18');
  assert.deepEqual([...new Uint8Array(await resume.arrayBuffer())], Array.from({ length: 11 }, (_, i) => i + 7));
  const count = opened.length;
  await saveRuntimeConfig(env, 'download', { telegramLiveEnabled: false });
  assert.equal((await request('GET')).status, 409);
  await saveRuntimeConfig(env, 'download', { telegramLiveEnabled: true });
  url.searchParams.set('tgVersion', '"stale"');
  assert.equal((await request('GET')).status, 412);
  await registerFileRecord(env, key, { ...metadata, ...await buildPasswordFields('test-only') });
  assert.equal((await request('GET')).status, 401);
  url.searchParams.set('password', 'test-only');
  assert.equal((await request('HEAD')).status, 422, 'protected links cannot be delegated');
  await registerFileRecord(env, key, { ...metadata, fileSize: 36,
    telegramChunks: Array.from({ length: 9 }, (_, i) => ({ i, size: 4, fileId: 'mobile-' + i })) });
  url.searchParams.delete('password');
  assert.equal((await request('HEAD')).status, 422, 'over budget before opening Telegram');
  assert.equal(opened.length, count);
});

test('only enabled Telegram landing pages advertise live downloads; a stale page cannot start after rollback', async t => {
  const env = liveDownloadEnv(t);
  const origin = t.mock.method(globalThis, 'fetch', async url => new URL(url).pathname.endsWith('/getFile')
    ? Response.json({ ok: true, result: { file_path: 'fixture.bin' } })
    : new Response(Uint8Array.of(0, 1, 2, 3)));
  const key = 'telegram:live-gate.bin', credential = 'local-share-only';
  const chunks = [0, 1].map(i => ({ i, fileId: 'fixture-live-' + i, size: 4 }));
  await registerFileRecord(env, key, { fileName: '本地文件.bin', storageType: 'telegram', fileSize: 8,
    telegramChunked: true, telegramChunks: chunks, ...await buildPasswordFields(credential) });
  async function request(method, { authorized = true, live = false, range = false } = {}) {
    const url = new URL('https://vault.test/file/' + encodeURIComponent(key));
    if (authorized) url.searchParams.set('password', credential);
    if (live) url.searchParams.set('downloadMode', 'tg-live');
    const headers = range ? { Range: 'bytes=0-3' } : {
      'User-Agent': 'Mozilla/5.0 (local fixture)', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
    };
    const background = [];
    const response = await onRequest({ env, params: { path: key }, request: new Request(url, { method, headers }),
      waitUntil(p) { background.push(p); } });
    await Promise.all(background);
    return response;
  }
  const liveControl = /id="download-live"/;
  for (const enabled of [false, true]) {
    await saveRuntimeConfig(env, 'download', { telegramLiveEnabled: enabled });
    const page = await request('GET');
    assert.equal(page.status, 200);
    assertDownloadNavigationCache(page);
    const html = await page.text();
    assert.equal(liveControl.test(html), enabled);
    assert.equal(html.includes('/assets/js/telegram-live-session.js'), enabled);
    assert.doesNotMatch(html, /transfer-center\.js|data-admin-review|local-share-only|id="download-auto-copy"|data-auto-start|data-auto-page/);
    const head = await request('HEAD', { live: true });
    assert.equal(head.status, enabled ? 200 : 409);
    if (enabled) {
      assert.match(head.headers.get('ETag'), /^"[^"]+"$/);
      assert.equal(head.headers.get('X-KVault-Storage'), 'telegram-chunked');
    }
    const denied = await request('HEAD', { authorized: false, live: true });
    assert.equal(denied.status, 401);
    for (const k of ['X-KVault-Download-Error', 'ETag', 'X-KVault-Chunk-Lengths', 'X-KVault-Storage']) {
      assert.equal(denied.headers.get(k), null, 'no setting or file metadata before authentication');
    }
  }
  await saveRuntimeConfig(env, 'download', { telegramLiveEnabled: false });
  const stale = await request('HEAD', { live: true });
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get('X-KVault-Download-Error'), 'live-disabled');
  assert.equal(stale.body, null);
  assert.equal((await request('HEAD')).status, 200, 'an ordinary download remains available');
  assert.equal(origin.mock.callCount(), 0, 'neither a landing nor a HEAD contacts the byte provider');
  const range = await request('GET', { live: true, range: true });
  assert.equal(range.status, 206, 'rollback does not break an in-flight session');
  assert.equal((await range.arrayBuffer()).byteLength, 4);
  const review = await telegramDownloadPage('review.bin', 8, { telegramLiveEnabled: true, adminReview: true }).text();
  assert.doesNotMatch(review, liveControl);
  assert.match(review, /data-admin-review="authenticated"/);
});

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
    assert.doesNotMatch(html, /transfer-center\.js|data-admin-review/, 'a share landing does not open admin history');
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
  // Only the explicit, clean public URL and user-activated top-level navigation can start.
  const interactive = { ...navigation, 'User-Agent': via, 'Sec-Fetch-User': '?1' };
  for (const [query, headers, start] of [
    ['', interactive, false],
    ['?dl=1', interactive, false],
    ['?autodownload=1', interactive, true],
    ['?autodownload=1', { ...navigation, 'User-Agent': via }, false],
    ['?autodownload=1', { ...interactive, 'Sec-Purpose': 'prefetch;prerender' }, false],
    ['?autodownload=1', { ...interactive, 'Sec-Fetch-Dest': 'iframe' }, false],
    ['?autodownload=1&unused=flag', interactive, false],
  ]) {
    const page = await request(headers, 'GET', key, query);
    assertDownloadNavigationCache(page);
    const html = await page.text();
    assert.equal(html.includes('data-auto-start="true"'), start);
    const explicit = query === '?autodownload=1';
    assert.equal(html.includes('data-auto-page="true"'), explicit);
    assert.equal(html.includes('id="download-progress"'), !explicit);
    assert.equal(html.includes('id="download-auto-copy"'), query === '' || query === '?dl=1');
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

const directUrl = 'https://vault.test/file/video?dl=1&preview=1&password=secret&b=fixture';
const downloadTick = () => new Promise(resolve => setImmediate(resolve));

function schedulerPage(fetch, { href = directUrl, picker, navigator = {}, globals = {}, onHandoff = () => {} } = {}) {
  const window = { location: new URL(href), showSaveFilePicker: picker };
  const document = {
    readyState: 'loading', addEventListener() {}, body: { appendChild() {} },
    createElement() {
      return { style: {}, setAttribute() {}, remove() {}, click() { onHandoff(this.href, this.download); } };
    },
  };
  loadDownloader(fetch, {
    window, document, navigator,
    setTimeout(callback, delay) {
      const timer = setTimeout(callback, delay);
      if (delay === 60000 || delay === 1550) timer.unref();
      return timer;
    },
    ...globals,
  });
  return window.KVault;
}

function mountDirectDownload(KVault, fileSize = 1024, windowOptions = {}, panelData = {}, advertiseLive = false) {
  const script = readFileSync(new URL('../assets/js/direct-download.js', import.meta.url), 'utf8');
  const document = { body: {} };
  const elements = Object.fromEntries([
    'file-name', ...[
      'progress', 'fill', 'percent', 'bytes', 'detail', 'status', 'start', 'start-label', 'browser-save', 'pause', 'pause-label', 'cancel',
      'feedback', 'feedback-title', 'feedback-message', 'reference', 'reference-id', 'copy', 'copy-status',
      ...(advertiseLive ? ['live', 'live-note', 'live-counts'] : []),
    ].map(name => 'download-' + name),
  ].map(id => [id, {
    style: {}, dataset: {}, focus() { document.activeElement = this; },
    addEventListener(_event, handler) { this.click = () => { this.focus(); return handler(); }; },
  }]));
  elements['file-name'].textContent = 'video.mp4';
  document.querySelector = () => ({ dataset: { fileSize: String(fileSize), ...panelData } });
  document.getElementById = id => elements[id];
  vm.runInNewContext(script, {
    URL, window: { KVault, location: { href: directUrl }, ...windowOptions }, document,
  });
  return Object.assign((name) => elements['download-' + name], { document });
}

for (const phase of ['quota', 'registration', 'activation', 'directory']) {
  test('direct page cancellation releases pending temporary storage preparation: ' + phase, { timeout: 5000 }, async () => {
    const size = 300 * 1024 * 1024, spool = testSpool();
    const { storage, serviceWorker } = spool.globals.navigator;
    const ready = Promise.withResolvers(), entered = Promise.withResolvers();
    const register = serviceWorker.register, getDirectory = storage.getDirectory;
    const calls = [], events = [], listeners = new Set();
    storage.estimate = async () => {
      if (phase === 'quota') { entered.resolve(); await ready.promise; }
      return { quota: size * 2, usage: 0 };
    };
    serviceWorker.register = async () => {
      if (phase === 'registration') { entered.resolve(); await ready.promise; }
      if (phase === 'activation') {
        const worker = (await register()).active;
        worker.state = 'installing';
        worker.addEventListener = (_type, listener) => { listeners.add(listener); entered.resolve(); };
        worker.removeEventListener = (_type, listener) => listeners.delete(listener);
        ready.promise.then(() => { worker.state = 'activated'; for (const listener of listeners) listener(); });
        return { installing: worker };
      }
      return register();
    };
    if (phase === 'directory') storage.getDirectory = async () => {
      entered.resolve();
      await ready.promise;
      const root = await getDirectory();
      return { getDirectoryHandle(...args) { events.push('late-directory'); return root.getDirectoryHandle(...args); } };
    };
    spool.globals.Worker = class {
      constructor() { events.push('start'); }
      postMessage(message) {
        events.push(message.type);
        queueMicrotask(() => this.onmessage({ data: { ...message, ok: true } }));
      }
      terminate() { events.push('terminate'); }
    };
    const KVault = schedulerPage(async (_url, req) => {
      calls.push(req.method);
      assert.equal(req.method, 'HEAD');
      const head = telegramHead(size);
      head.headers.set('X-KVault-Chunk-Size', String(18 * 1024 * 1024));
      return head;
    }, { globals: spool.globals });
    const ui = mountDirectDownload(KVault, size);
    const transfer = ui('start').click();
    try {
      await entered.promise;
      assert.equal(ui('cancel').disabled, false);
      ui('cancel').click();
      await downloadTick();
      assert.equal(ui('status').textContent, '已取消下载',
        'the UI must return to idle without waiting for a browser preparation promise');
      assert.equal(ui('start').disabled, false);
      assert.equal(listeners.size, 0);
      // The old scheduler entry has settled before any browser promise resumes.
      // A new explicit same-file action must acquire its own job, not return duplicate.
      let nextStarted = false;
      const retry = await KVault.scheduleDownload({
        url: directUrl, fileName: 'video.mp4', telegram: true, size, quiet: true,
        onJob(job) { nextStarted = true; job.cancel(); },
      });
      assert.equal(nextStarted, true);
      assert.equal(retry.kind, 'cancelled');
      assert.deepEqual(events, phase === 'quota' ? [] : ['start', 'terminate']);
      assert.deepEqual(calls, ['HEAD']);
      assert.equal(spool.files.size, 0);
    } finally {
      ready.resolve();
      await transfer;
    }
    await downloadTick(); // late browser readiness must not start work or create a spool
    assert.equal(listeners.size, 0);
    assert.deepEqual(events, phase === 'quota' ? [] : ['start', 'terminate']);
    assert.deepEqual(calls, ['HEAD']);
    assert.equal(spool.files.size, 0);
    assert.equal(spool.removed.length, 0);
    assert.equal(spool.getSaved(), undefined);
  });
}

test('cancellation waits for an already requested temporary file before reporting cleanup', { timeout: 5000 }, async () => {
  const size = 300 * 1024 * 1024, spool = testSpool();
  const { storage } = spool.globals.navigator, getDirectory = storage.getDirectory;
  const ready = Promise.withResolvers(), entered = Promise.withResolvers();
  storage.getDirectory = async () => {
    const root = await getDirectory();
    return { async getDirectoryHandle(...args) {
      const directory = await root.getDirectoryHandle(...args);
      return { ...directory, async getFileHandle(...fileArgs) {
        const handle = await directory.getFileHandle(...fileArgs);
        entered.resolve();
        await ready.promise;
        return handle;
      } };
    } };
  };
  const calls = [];
  const KVault = schedulerPage(async (_url, req) => {
    calls.push(req.method);
    const head = telegramHead(size);
    head.headers.set('X-KVault-Chunk-Size', String(18 * 1024 * 1024));
    return head;
  }, { globals: spool.globals });
  const ui = mountDirectDownload(KVault, size);
  const transfer = ui('start').click();
  try {
    await entered.promise;
    assert.equal(spool.files.size, 1);
    ui('cancel').click();
    await downloadTick();
    assert.equal(ui('status').textContent, '正在取消…', 'do not free the slot while a temporary file can remain');
    assert.equal(ui('start').disabled, true);
  } finally { ready.resolve(); await transfer; }
  assert.equal(ui('status').textContent, '已取消下载');
  assert.equal(spool.files.size, 0);
  assert.equal(spool.removed.length, 1);
  assert.equal(spool.writes.length, 0);
  assert.deepEqual(calls, ['HEAD']);
});

test('cancelling before a batch spool opens releases the batch and stops untouched files', { timeout: 5000 }, async () => {
  const size = 300 * 1024 * 1024, spool = testSpool();
  const { serviceWorker } = spool.globals.navigator;
  const ready = Promise.withResolvers(), entered = Promise.withResolvers(), register = serviceWorker.register;
  serviceWorker.register = async () => { entered.resolve(); await ready.promise; return register(); };
  const calls = [];
  const KVault = schedulerPage(async (url, req) => {
    calls.push([new URL(url).pathname, req.method]);
    const head = telegramHead(size);
    head.headers.set('X-KVault-Chunk-Size', String(18 * 1024 * 1024));
    return head;
  }, { globals: spool.globals });
  let first;
  const files = ['a', 'b'].map(name => ({
    url: '/file/' + name, fileName: name, source: 'admin', telegram: true, size, quiet: true,
    onJob(job) { first = job; },
  }));
  const transfer = KVault.scheduleDownload(files);
  try {
    await entered.promise;
    let outcome;
    transfer.then(value => { outcome = value; });
    first.cancel();
    await downloadTick();
    assert.equal(outcome?.kind, 'batch');
    assert.equal(outcome.outcomes[0].kind, 'cancelled');
    assert.equal(outcome.notStarted, 1);
    const next = await KVault.scheduleDownload(files.map(file => ({ ...file, allowStart: () => false })));
    assert.equal(next.kind, 'batch', 'a new batch must no longer be blocked by the cancelled batch');
    assert.equal(next.outcomes[0].kind, 'cancelled');
    assert.equal(next.notStarted, 1);
    assert.deepEqual(calls, [['/file/a', 'HEAD']]);
  } finally { ready.resolve(); await transfer; }
  await downloadTick();
  assert.deepEqual(calls, [['/file/a', 'HEAD']]);
  assert.equal(spool.files.size, 0);
  assert.equal(spool.removed.length, 0);
});

test('direct live control is a separate explicit choice, with delivered/verified/received counts and honest handoff text', async () => {
  let options, finish; let starts = 0, pauses = 0, resumes = 0;
  const ui = mountDirectDownload({
    downloadBlobBudget: 8, detectInAppBrowser: () => null, canStageTelegramDownload: () => false,
    canOfferTelegramLive: () => true,
    scheduleDownload(input) {
      options = input;
      starts++;
      input.onPrepare();
      input.onJob({ cancel() {}, pause() { pauses++; input.onProgress({ ...counts, status: 'paused' }); },
        resume() { resumes++; input.onProgress({ ...counts, status: 'downloading' }); } });
      return new Promise(resolve => { finish = resolve; });
    },
  }, 12, {}, {}, true);
  assert.equal(starts, 0);
  assert.equal(ui('start').disabled, true, 'large legacy download requires a picker or staging');
  assert.equal(ui('live').hidden, false, 'the experiment works independently of both');
  assert.equal(ui('live-note').hidden, false);
  const counts = { loaded: 9, total: 12, emittedBytes: 0, verifiedBytes: 4, receivedBytes: 9 };
  const download = ui('live').click();
  assert.equal(options.liveTelegram, true);
  assert.equal(options.trackTransfer, false);
  assert.equal(ui('status').textContent, '正在准备流式下载…');
  assert.equal(ui('pause').hidden, true);
  assert.equal(ui('cancel').disabled, false);
  options.onProgress({ ...counts, status: 'downloading' });
  assert.match(ui('status').textContent, /校验第 1 片/);
  assert.equal(ui('percent').textContent, '0%', 'a later verified part cannot advance primary progress');
  assert.equal(ui('bytes').textContent, '已交付 0 B / 12 B');
  assert.equal(ui('live-counts').textContent, '已验证 4 B · 网络已接收 9 B（含重试）');
  ui('pause').click();
  assert.equal(ui('status').textContent, '已暂停');
  ui('pause').click();
  assert.deepEqual([pauses, resumes, starts], [1, 1, 1], 'resume reuses the same job');
  options.onProgress({ ...counts, status: 'cooldown', cooldownSec: 7 });
  assert.match(ui('detail').textContent, /7 秒/);
  options.onProgress({ ...counts, status: 'offline' });
  assert.match(ui('status').textContent, /等待网络恢复/);
  options.onProgress({ status: 'saving', total: 12, emittedBytes: 12, verifiedBytes: 12, receivedBytes: 21, canCancel: true });
  assert.equal(ui('status').textContent, '正在完成浏览器交付…');
  assert.equal(ui('percent').textContent, '99%');
  assert.equal(ui('cancel').disabled, false, 'waiting for worker EOF is still cancellable');
  finish({ kind: 'handed-off', method: 'telegram-live', size: 12 });
  await download;
  assert.equal(ui('percent').textContent, '100%');
  assert.match(ui('status').textContent, /已交付浏览器.*下载列表.*保存结果/);
  assert.match(ui('feedback-message').textContent, /无法确认.*写入磁盘/);
  assert.equal(starts, 1);
});

test('the live landing offers manual actions only after cancellation, rollback, or uncertain startup', async () => {
  for (const [kind, attempted] of [['interrupted', true], ['cancelled', true], ['live-unavailable', false]]) {
    let attempts = 0;
    const ui = mountDirectDownload({
      downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => false,
      canOfferTelegramLive: () => true,
      async scheduleDownload(input) {
        attempts++;
        input.onPrepare();
        return { method: 'telegram-live', kind, attachmentAttempted: attempted, error: { reason: 'disabled' },
          feedback: { message: kind === 'live-unavailable' ? '管理员已关闭流式下载实验' : undefined } };
      },
    }, 10, {}, {}, true);
    await ui('live').click();
    assert.equal(attempts, 1);
    assert.equal(ui('start').disabled, false, 'old mode requires a fresh click');
    if (attempted) {
      assert.match(ui('feedback-title').textContent, /下载列表/);
      if (kind === 'cancelled') assert.match(ui('feedback-message').textContent, /HTTP Data Error.*常规下载/);
      assert.equal(ui('live').hidden, false, 'user may choose a fresh live session');
    } else {
      assert.equal(ui('live').hidden, true);
      assert.match(ui('status').textContent, /管理员已关闭/);
    }
  }
  for (const [supported, inApp] of [[false, null], [true, { name: '微信' }]]) {
    const ui = mountDirectDownload({ downloadBlobBudget: 100, detectInAppBrowser: () => inApp,
      canStageTelegramDownload: () => false, canOfferTelegramLive: () => supported,
      scheduleDownload() { assert.fail('no automatic download'); } }, 10, {}, {}, true);
    assert.equal(ui('live').hidden, true);
    assert.equal(ui('live').disabled, true);
  }
});

test('only a marked admin review enables shared transfer history, on an explicit download click', async () => {
  for (const review of [false, true]) {
    let enabled = 0, clicked = 0;
    const ui = mountDirectDownload({
      detectInAppBrowser: () => null, downloadBlobBudget: 10240, canStageTelegramDownload: () => false,
      async scheduleDownload(input) { clicked++; assert.equal(input.trackTransfer, review); return { kind: 'guided' }; },
    }, 10, { KVaultTransferCenter: { setHistoryEnabled(value) { assert.equal(value, true); enabled++; } } },
    review ? { adminReview: 'authenticated' } : {});
    assert.deepEqual([clicked, enabled], [0, 0]);
    await ui('start').click();
    assert.deepEqual([clicked, enabled], [1, review ? 1 : 0]);
  }
});

test('the direct page starts on click, retains authentication, and shows progress and completion', async () => {
  let onProgress;
  let finish;
  const size = 512 * 1024 * 1024;
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => true,
    async scheduleDownload(options) {
      assert.equal(new URL(options.url).searchParams.get('password'), 'secret');
      assert.equal(options.fileName, 'video.mp4');
      assert.equal(options.size, size);
      assert.equal(options.source, 'direct');
      assert.equal(options.telegram, true);
      options.onPrepare(size);
      await Promise.resolve();
      onProgress = options.onProgress;
      const promise = new Promise(resolve => { finish = resolve; });
      options.onJob({ cancel() {}, pause() {}, resume() {}, promise });
      return promise;
    },
  }, size);
  assert.equal(onProgress, undefined);
  const download = ui('start').click();
  assert.equal(ui('status').textContent, '正在准备…');
  await new Promise(setImmediate);
  assert.equal(ui('start').hidden, true);
  assert.equal(ui('cancel').hidden, false);
  assert.equal(ui.document.activeElement, ui('pause'));

  onProgress({ status: 'downloading', loaded: size / 4, total: size });
  assert.equal(ui('percent').textContent, '25%');
  assert.equal(ui('bytes').textContent, '128.0 MB / 512.0 MB');
  assert.equal(ui('fill').style.transform, 'scaleX(0.25)');
  onProgress({ status: 'retrying', segment: 4, loaded: size / 4, total: size });
  assert.match(ui('status').textContent, /正在重试第 4 片/);
  onProgress({ status: 'downloading', loaded: size, total: size });
  assert.equal(ui('status').textContent, '正在保存到本地…');
  assert.equal(ui('percent').textContent, '99%');

  finish({ kind: 'saved', size });
  await download;
  assert.equal(ui('percent').textContent, '100%');
  assert.equal(ui('feedback').dataset.tone, 'success');
  assert.equal(ui('start-label').textContent, '重新下载');
  assert.equal(ui('cancel').hidden, true);
  assert.equal(ui.document.activeElement, ui('start'));
});

test('direct mocked picker interruption requires a separate browser-save click', async () => {
  const size = 500 * 1024 * 1024;
  let pickerCalls = 0;
  const requests = [], downloads = [];
  const picker = async () => { pickerCalls++; throw new DOMException('picker closed', 'AbortError'); };
  const KVault = schedulerPage(async (url, options) => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('password'), 'secret');
    assert.equal(query.get('b'), 'fixture');
    assert.equal(query.get('downloadSource'), 'direct');
    assert.equal(query.has('dl'), false);
    assert.equal(query.has('preview'), false);
    assert.equal(options.credentials, 'include');
    requests.push([options.method, options.headers.Range]);
    return options.method === 'HEAD' ? telegramHead(8) : segmentResponse(options.headers.Range, 8);
  }, {
    picker, navigator: { storage: { getDirectory() {} }, serviceWorker: {} },
    onHandoff: (url, name) => downloads.push([url, name]),
  });
  const ui = mountDirectDownload(KVault, size, { showSaveFilePicker: picker });
  assert.equal(ui('browser-save').hidden, false);
  const first = ui('start').click();
  assert.equal(pickerCalls, 1, 'picker opens during the original click');
  await first;
  assert.equal(ui('status').textContent, '未选择保存位置，下载未开始');
  assert.deepEqual(requests, [], 'dismissing the picker does not start a download');
  await ui('browser-save').click();
  assert.equal(pickerCalls, 1, 'explicit browser-save does not reopen the picker');
  assert.equal(requests[0][0], 'HEAD');
  assert.deepEqual(requests.slice(1).map(r => r[1]).sort(), ['bytes=0-3', 'bytes=4-7']);
  assert.equal(downloads[0][1], 'video.mp4');
  assert.equal(ui('status').textContent, '下载完成');
});

test('the direct page hides browser-save if staging is unavailable', async () => {
  const size = 500 * 1024 * 1024;
  const cancelled = new DOMException('picker closed', 'AbortError');
  let requests = 0;
  const picker = async () => { throw cancelled; };
  const KVault = schedulerPage(async () => { requests++; throw new Error('unexpected request'); }, { picker });
  const ui = mountDirectDownload(KVault, size, { showSaveFilePicker: picker });
  assert.equal(ui('browser-save').hidden, true);
  assert.equal(requests, 0, 'a cancelled chooser cannot start a job');
  await ui('start').click();
  assert.equal(ui('status').textContent, '未选择保存位置，下载未开始');
  assert.equal(ui('browser-save').hidden, true);
});

test('the direct page offers one browser-save action when there is no native picker', async () => {
  const size = 500 * 1024 * 1024;
  let starts = 0;
  const KVault = schedulerPage(async (_url, options) => {
    if (options.method === 'HEAD') { starts++; return telegramHead(8); }
    return segmentResponse(options.headers.Range, 8);
  }, { navigator: { storage: { getDirectory() {} }, serviceWorker: {} } });
  const ui = mountDirectDownload(KVault, size);
  assert.equal(ui('start-label').textContent, '由浏览器保存');
  assert.equal(ui('browser-save').hidden, true);
  await ui('start').click();
  assert.equal(starts, 1);
  assert.equal(ui('status').textContent, '下载完成');
});

test('the manual automatic-download page names its available browser-save action', () => {
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => true,
    scheduleDownload() { assert.fail('download must wait for a click'); },
  }, 101, { location: new URL('https://vault.test/file/video?autodownload=1') }, { autoPage: 'true', autoStart: 'false' });
  assert.deepEqual([ui('start-label').textContent, ui('status').textContent],
    ['由浏览器保存', '未自动启动，请点击由浏览器保存。']);
});

test('ordinary direct download after storage move suppresses only rapid repeated browser handoffs', async () => {
  let now = 123456;
  const heads = [], handoffs = [];
  const KVault = schedulerPage(async (url, req) => {
    assert.equal(req.method, 'HEAD');
    heads.push(new URL(url));
    return new Response(null, { headers: { 'X-KVault-Storage': 'r2', 'Content-Length': '9' } });
  }, { globals: { Date: class extends Date { static now() { return now; } } },
    onHandoff: (url, name) => handoffs.push([new URL(url), name]) });
  const ui = mountDirectDownload(KVault, 9);
  await ui('start').click();
  assert.equal(handoffs.length, 1);
  await ui('start').click();
  assert.equal(heads.length, 2, 'the normal probe still verifies the second request');
  assert.equal(handoffs.length, 1, 'a rapid repeat must not start a second native attachment');
  assert.match(ui('status').textContent, /未重复启动/);
  assert.equal(ui('start').disabled, false);
  now += 1501;
  await ui('start').click();
  assert.equal(heads.length, 3);
  assert.equal(handoffs.length, 2, 'a later explicit retry can download again');
  assert.equal(handoffs[0][0].href, handoffs[1][0].href);
  for (const [url, name] of handoffs) {
    assert.equal(url.searchParams.get('password'), 'secret');
    assert.equal(url.searchParams.get('b'), 'fixture');
    assert.equal(url.searchParams.get('dl'), '1');
    assert.equal(url.searchParams.get('downloadSource'), 'direct');
    assert.equal(url.searchParams.has('preview'), false);
    assert.equal(name, 'video.mp4');
  }
});

test('direct page preserves authentication on native handoff after a storage move', async () => {
  const requests = [], handoffs = [];
  const KVault = schedulerPage(async (url, options) => {
    requests.push(options.method);
    assert.equal(new URL(url).searchParams.get('password'), 'secret');
    return new Response(null, { headers: { 'X-KVault-Storage': 'r2', 'Content-Length': '8' } });
  }, { onHandoff: (url, name) => handoffs.push([new URL(url), name]) });
  const ui = mountDirectDownload(KVault, 8);
  await ui('start').click();
  assert.deepEqual(requests, ['HEAD']);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0][0].searchParams.get('dl'), '1');
  assert.equal(handoffs[0][0].searchParams.get('password'), 'secret');
  assert.equal(handoffs[0][0].searchParams.has('preview'), false);
  assert.equal(handoffs[0][1], 'video.mp4');
  assert.equal(ui('status').textContent, '已交给浏览器下载');
  assert.equal(ui('feedback-title').textContent, '文件已不在 Telegram');
});

// Exercise the actual buttons, counter and scheduler; only the network and local writer are simulated.
for (const resumeImmediately of [false, true]) {
  test('direct page reports retained bytes after ' + (resumeImmediately ? 'rapid' : 'settled') + ' pause/resume', { timeout: 5000 }, async () => {
    const MiB = 1024 * 1024, block = 18 * MiB, size = 40 * MiB, recovered = MiB / 16;
    let now = 123456;
    const streams = [], ranges = [], writes = [];
    const picker = async () => ({ async createWritable() { return {
      write({ position, data }) { writes.push([position, data.size]); },
      truncate() {}, close() {}, abort() {},
    }; } });
    const KVault = schedulerPage(async (_url, req) => {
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
    }, { picker, globals: { Date: class extends Date { static now() { return now; } } } });
    const schedule = KVault.scheduleDownload;
    KVault.scheduleDownload = input => schedule({ ...input, maxConcurrency: 1 });
    // The displayed size opens the picker; the covered byte range and total
    // are still controlled by the authenticated HEAD of this test object.
    const ui = mountDirectDownload(KVault, 512 * MiB, { showSaveFilePicker: picker });
    const tick = downloadTick;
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
  const { methods } = readAdminOptions({ KVault });
  const messages = [];
  return Object.assign(methods, {
    baseURL: 'https://vault.test', telegramDownload: null, messages,
    entryName(item) { return item.metadata.fileName; },
    showToast(...args) { messages.push(args); },
  });
}

function adminTelegram(size) {
  return { name: 'telegram:demo', metadata: { fileName: 'demo', fileSize: size,
    storageType: 'telegram', telegramChunked: true } };
}

test('admin shows chooser interruption and browser-save only starts on its explicit action', async () => {
  const size = 500 * 1024 * 1024;
  const cancelled = new DOMException('picker closed', 'AbortError');
  let picked = 0, started = 0;
  const navigator = { storage: { getDirectory() {} }, serviceWorker: {} };
  const KVault = schedulerPage(async (url, options) => {
    assert.equal(new URL(url).searchParams.get('downloadSource'), 'admin');
    if (options.method === 'HEAD') { started++; return telegramHead(8); }
    return segmentResponse(options.headers.Range, 8);
  }, {
    href: 'https://vault.test/admin', navigator,
    async picker() { picked++; throw cancelled; },
  });
  const admin = mountAdminDownload(KVault);
  await admin.downloadEntry(adminTelegram(size));
  assert.equal(admin.telegramDownload, null);
  assert.equal(started, 0);
  assert.match(admin.messages.at(-1)[0], /未选择保存位置/);
  const action = admin.messages.at(-1)[2];
  assert.equal(action.actionLabel, '由浏览器保存');
  await action.action();
  assert.equal(picked, 1);
  assert.equal(started, 1);
  assert.equal(admin.messages.at(-1)[1], 'success');

  delete navigator.serviceWorker;
  await admin.downloadEntry(adminTelegram(size));
  assert.match(admin.messages.at(-1)[0], /未选择保存位置/);
  assert.equal(admin.messages.at(-1)[2], undefined);
  assert.equal(picked, 2);
  assert.equal(started, 1);
});

test('admin reports interruption after a download starts without offering the picker alternative', async () => {
  let aborted = 0;
  const KVault = schedulerPage(async (_url, options) => options.method === 'HEAD'
    ? telegramHead(8) : segmentResponse(options.headers.Range, 8), {
    navigator: { storage: { getDirectory() {} }, serviceWorker: {} },
    async picker() { return { async createWritable() { return {
      write() {}, close() { throw new DOMException('interrupted', 'AbortError'); },
      async abort() { aborted++; },
    }; } }; },
  });
  const admin = mountAdminDownload(KVault);
  await admin.downloadEntry(adminTelegram(500 * 1024 * 1024));
  assert.deepEqual(admin.messages.at(-1).slice(0, 2), ['下载已中断，请重试', 'error']);
  assert.equal(admin.telegramDownload, null);
  assert.equal(aborted, 1);
  assert.equal(admin.messages.at(-1)[2], undefined);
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
        if (delay !== 100) {
          const timer = setTimeout(callback, delay);
          if (delay === 60000 || delay === 1550) timer.unref();
          return timer;
        }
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
  const KVault = schedulerPage(async (_url, req) => {
    if (req.method === 'HEAD') return telegramHead(8);
    if (req.headers.Range === 'bytes=0-3') {
      const body = new ReadableStream({ start(controller) { firstSlice = controller; } });
      return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } });
    }
    return segmentResponse(req.headers.Range, 8);
  }, { globals: clock.globals });
  const schedule = KVault.scheduleDownload;
  KVault.scheduleDownload = input => schedule({ ...input, maxConcurrency: 1 });
  const admin = mountAdminDownload(KVault);
  const transfer = admin.downloadEntry(adminTelegram(6));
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
    formatBytes: n => n + ' B',
    async scheduleDownload({ onPrepare, onJob, onProgress, onSettled, file }) {
      onPrepare(file.metadata.fileSize);
      report = onProgress;
      const promise = new Promise(resolve => { finish = resolve; });
      onJob({ promise, cancel() {} });
      try { return await promise; } finally { onSettled(); }
    },
  });
  const transfer = admin.downloadEntry(adminTelegram(12));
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
    finish({ kind: 'saved' });
    await transfer;
  }
});

test('the direct page displays the download error and reference separately', async () => {
  const id = '12345678-abcd-efab-1234-1234567890ab';
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => null, canStageTelegramDownload: () => true,
    async scheduleDownload({ onPrepare }) {
      onPrepare();
      return { kind: 'failed', feedback: { message: '分段失败 (HTTP 503) · 下载编号 ' + id } };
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
  const { downloadGuideUrl } = schedulerPage(() => assert.fail('guidance must not transfer bytes'));
  const ui = mountDirectDownload({
    downloadBlobBudget: 100, detectInAppBrowser: () => ({ key: 'wechat' }), canStageTelegramDownload: () => false,
    downloadGuideUrl,
    async copy(url) { copied = url; return true; },
    async scheduleDownload({ guideUrl, url }) {
      assert.equal(url, directUrl, 'transfer URL still retains authentication');
      opened = downloadGuideUrl(guideUrl);
      return { kind: 'guided' };
    },
  });
  assert.equal(ui('feedback').dataset.tone, 'notice');
  assert.match(ui('feedback-message').textContent, /右上角菜单/);
  assert.equal(ui('copy').hidden, false);
  await ui('copy').click();
  assert.equal(copied, 'https://vault.test/file/video?b=fixture', 'guidance never copies the password');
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

test('a 503 in an expanded direct window retries only that part and retires the extra lanes', async () => {
  const span = 1024 ** 2, size = 22 * span, url = 'https://vault.test/file/busy';
  const requests = [], active = [], hints = [], wave = Promise.withResolvers();
  let running = 0;
  const download = loadDownloader(async (_, init) => {
    const headers = { ETag: '"busy"', 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked' };
    if (init.method === 'HEAD') return new Response(null, { headers: {
      ...headers, 'Content-Length': String(size), 'X-KVault-Chunk-Size': String(span), 'X-KVault-Path-Prefetch': '1',
    } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range).map(Number);
    const request = requests.push(start / span);
    hints.push(init.headers['X-KVault-Path-Prefetch']);
    active.push(++running);
    // Let the first three finish together, then hold the new wave until the test releases it.
    if (request > 3 && request <= 9) await wave.promise;
    else if (request > 9) await new Promise(setImmediate);
    running--;
    if (request === 4) return new Response(null, { status: 503 });
    return new Response(new Uint8Array(span).fill(start / span), { status: 206, headers: {
      ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`,
    } });
  }, { window: { location: new URL(url) } });
  const job = download(url, { requireTelegramChunks: true, autoSave: false });
  await new Promise(setImmediate);
  const peak = running;
  wave.resolve();
  const result = await job.promise;
  assert.equal(peak, 6);
  assert.equal(result.metrics.peakLanes, 6);
  assert.equal(result.metrics.retries, 1);
  assert.equal(requests.length, 23);
  assert.equal(requests[9], requests[3]);
  assert.deepEqual(active.slice(9, 13), [1, 1, 1, 1]);
  assert.ok(Math.max(...active.slice(9)) <= 3);
  assert.ok(hints.includes('6'));
  assert.ok(hints.slice(9).every(value => !value));
  const bytes = Buffer.from(await result.blob.arrayBuffer());
  for (let i = 0; i < 22; i++) assert.ok(bytes.subarray(i * span, (i + 1) * span).equals(Buffer.alloc(span, i)));
});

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

test('concurrent Telegram path fills belong to one flight, scope, binding and writer request', async t => {
  clearTgFilePathMemoryCache(); t.after(clearTgFilePathMemoryCache);
  const getFile = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok:true, result:{ file_path:'docs/test.txt' } }));
  const store = () => {
    const puts = [];
    return { puts, async get() { return null; }, async put(key, path, options) {
      puts.push([key,path,options.expirationTtl]);
    } };
  };
  const one = store(), two = store();
  const resolve = (kv, scope, jobs) => getTelegramFilePathCached(
    { img_url:kv, COLLECT_TELEGRAM_READ_SCOPE:scope }, 'cold-id',
    jobs ? { waitUntil(job) { jobs.push(job); } } : null);
  const jobs = Array.from({ length:5 }, () => []);
  const results = await Promise.all([
    resolve(one,'a',jobs[0]), resolve(two,'a',jobs[1]), resolve(one,'a',jobs[2]),
    resolve(one,'b',jobs[3]), resolve(one,'b',jobs[4]),
  ]);
  assert.deepEqual(results,Array(5).fill('docs/test.txt'));
  assert.equal(getFile.mock.callCount(),2,'each scope keeps its own getFile flight');
  const entry = scope => ['tgpath:' + scope + ':cold-id','docs/test.txt',7*24*3600];
  assert.deepEqual(one.puts,[entry('a'),entry('b')]);
  assert.deepEqual(two.puts,[entry('a')]);
  assert.deepEqual(jobs.map(j=>j.length),[1,1,0,1,0],'only writers own waitUntil jobs');
  await Promise.all(jobs.flat());

  clearTgFilePathMemoryCache();
  const writes = [];
  await Promise.all([resolve(one,'a',null), resolve(one,'a',writes)]);
  await Promise.all(writes);
  assert.equal(writes.length,1,'an untracked write cannot suppress a waitUntil-backed one');
  assert.deepEqual(one.puts,[entry('a'),entry('b'),entry('a'),entry('a')]);
  assert.equal(getFile.mock.callCount(),3,'a later cold lookup has independent fill state');
});

test('Telegram Range path fills are scoped to one cache key, writer request and cold flight', async t => {
  clearTgFilePathMemoryCache(); t.after(clearTgFilePathMemoryCache);
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const writes = [];
  let rejectNext = true;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match() { return null; },
    async put(key, entry) {
      const fail = rejectNext;
      rejectNext = false;
      writes.push({ url: key.url, body: await entry.text(), ttl: entry.headers.get('Cache-Control') });
      if (fail) throw new Error('local cache unavailable');
    },
  } } });
  t.after(() => {
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches);
    else delete globalThis.caches;
  });
  t.mock.method(console, 'warn', () => {});
  const getFile = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: true, result: { file_path: 'docs/chunk.bin' } }));
  const resolve = (origin, scope, jobs, prefetch = false) => getTelegramFilePathCached(
    { COLLECT_TELEGRAM_READ_SCOPE: scope }, 'chunk-a',
    { request: new Request(origin + '/file/example.bin'), ...(jobs && { waitUntil: p => jobs.push(p) }) },
    { useKv: false, useEdgeCache: true, prefetch });
  const a = 'https://vault-a.test', b = 'https://vault-b.test';
  const jobs = Array.from({ length: 6 }, () => []);
  assert.deepEqual(await Promise.all([
    resolve(a, 'scope-a', jobs[0], true), resolve(a, 'scope-a', jobs[1]),
    resolve(b, 'scope-a', jobs[2]), resolve(b, 'scope-a', jobs[3]),
    resolve(a, 'scope-b', jobs[4]), resolve(a, 'scope-b', jobs[5]),
  ]), Array(6).fill('docs/chunk.bin'));
  assert.equal(getFile.mock.callCount(), 2);
  assert.deepEqual(jobs.map(set => set.length), [1, 0, 1, 0, 1, 0]);
  await Promise.all(jobs.flat());
  const entry = (origin, scope) => ({
    url: `${origin}/__kvault-tgpath/v1/${scope}%3Achunk-a`,
    body: 'docs/chunk.bin', ttl: 'public, max-age=2700',
  });
  assert.deepEqual(writes, [entry(a, 'scope-a'), entry(b, 'scope-a'), entry(a, 'scope-b')]);

  clearTgFilePathMemoryCache();
  const tracked = [];
  await Promise.all([resolve(a, 'scope-a'), resolve(a, 'scope-a'), resolve(a, 'scope-a', tracked)]);
  await Promise.all(tracked);
  assert.equal(tracked.length, 1, 'an untracked write cannot suppress a waitUntil-backed fill');
  assert.deepEqual(writes.slice(3), Array(3).fill(entry(a, 'scope-a')));
  assert.equal(getFile.mock.callCount(), 3, 'a subsequent cold flight can refill a failed write');
});

test('failed Telegram path persistence is best effort and is not remembered by a later flight', async t => {
  clearTgFilePathMemoryCache(); t.after(clearTgFilePathMemoryCache);
  const getFile = t.mock.method(globalThis,'fetch',async () =>
    Response.json({ok:true,result:{file_path:'docs/test.txt'}}));
  const jobs = [];
  let puts = 0;
  const env = {img_url:{async get(){ return null; }, async put() {
    if (++puts === 1) throw new Error('fixture: path write unavailable');
  }}};
  const resolve = () => getTelegramFilePathCached(env,'retry-id',{waitUntil:p=>jobs.push(p)});
  assert.deepEqual(await Promise.all([resolve(),resolve()]),['docs/test.txt','docs/test.txt']);
  await Promise.all(jobs);
  assert.equal(puts,1);
  clearTgFilePathMemoryCache();
  assert.equal(await resolve(),'docs/test.txt');
  await Promise.all(jobs);
  assert.equal(puts,2);
  assert.equal(getFile.mock.callCount(),2);
});

test('ordinary Telegram files above the byte cache limit skip the impossible lookup', async t => {
  clearTgFilePathMemoryCache();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    clearTgFilePathMemoryCache();
    if (old) Object.defineProperty(globalThis, 'caches', old);
    else delete globalThis.caches;
  });
  let matches = 0;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match() { matches++; return null; },
  } } });
  const key = 'telegram:medium.bin';
  const metadata = { fileName: 'medium.bin', fileSize: 12 * 1024 * 1024, storageType: 'telegram', telegramFileId: 'medium' };
  const env = { TG_BOT_TOKEN: 'fixture', img_url: {
    async get(id) { return id === 'tgpath:medium' ? 'medium.bin' : null; },
    async getWithMetadata() { return { value: '', metadata }; },
  } };
  t.mock.method(globalThis, 'fetch', async () => new Response('test', { status: 206, headers: {
    'Content-Range': `bytes 0-3/${metadata.fileSize}`, 'Content-Length': '4',
  } }));
  const read = () => onRequest({ env, params: { path: key }, request: new Request('https://vault.test/file/' + key,
    { headers: { Range: 'bytes=0-3' } }) });
  const medium = await read();
  assert.equal(await medium.text(), 'test');
  assert.equal(matches, 0);
  assert.equal(medium.headers.get('X-KVault-Byte-Cache'), 'BYPASS');
  metadata.fileSize = 4;
  assert.equal(await (await read()).text(), 'test');
  assert.equal(matches, 1, 'small public files retain the existing byte cache');
});

test('ordinary Telegram stale paths refresh once despite stale KV reads and overlapping 404s', async t => {
  clearTgFilePathMemoryCache();
  t.after(clearTgFilePathMemoryCache);
  let gets = 0, deletes = 0, lookups = 0, stale = 0;
  const writes = [], jobs = [];
  const evict = Promise.withResolvers();
  const env = { img_url: {
    async get() { gets++; return 'old.bin'; },
    async delete() { deletes++; await evict.promise; },
    async put(key, path) { writes.push([key, path]); },
  } };
  await getTelegramFilePathCached(env, 'stale-id');
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/getFile')) {
      lookups++;
      return Response.json({ ok: true, result: { file_path: 'new.bin' } });
    }
    if (url.endsWith('/old.bin')) { stale++; return new Response(null, { status: 404 }); }
    return new Response('ok');
  });
  const read = () => handleTelegramFile({ env, request: new Request('https://vault.test/file/stale-id'),
    waitUntil(p) { jobs.push(p); } }, 'stale-id').then(res => res.text());
  const first = read(), second = read();
  await new Promise(setImmediate);
  const refreshing = { lookups, deletes, writes: writes.length };
  evict.resolve();
  assert.deepEqual(await Promise.all([first, second]), ['ok', 'ok']);
  await Promise.all(jobs);
  assert.deepEqual(refreshing, { lookups: 1, deletes: 1, writes: 0 });
  assert.deepEqual({ gets, stale, lookups }, { gets: 1, stale: 2, lookups: 1 });
  assert.deepEqual(writes, [['tgpath:stale-id', 'new.bin']]);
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
  const size = 324 * 1024 * 1024;
  const large = { name: 'telegram:large.flac', metadata: {
    fileName: 'large.flac', fileSize: size, storageType: 'telegram', telegramChunked: true,
  } };
  const small = { name: 'small.flac', metadata: {
    fileName: 'small.flac', fileSize: 1024, storageType: 'telegram', telegramChunked: false,
  } };
  const shots = [], native = [], notices = [];
  let previewFile, secondSlice, failDownload = false, aborted = false;
  const clock = holdDownloadProgressReport();
  const KVault = schedulerPage(async (url, options) => {
    assert.equal(new URL(url).searchParams.get('downloadSource'), 'admin');
    shots.push([options.method, options.headers.Range]);
    if (options.method === 'HEAD') return failDownload ? new Response(null, { status: 404 }) : telegramHead(8);
    if (options.headers.Range === 'bytes=0-3') return segmentResponse(options.headers.Range, 8);
    assert.equal(options.headers.Range, 'bytes=4-7');
    const body = new ReadableStream({ start(controller) { secondSlice = controller; } });
    return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 4-7/8' } });
  }, {
    href: 'https://vault.test/admin', globals: clock.globals,
    async picker(options) {
      assert.equal(options.suggestedName, large.metadata.fileName);
      return { async createWritable() { return { write() {}, close() {}, async abort() { aborted = true; } }; } };
    },
    onHandoff: (...args) => native.push(args),
  });
  const schedule = KVault.scheduleDownload;
  KVault.scheduleDownload = input => schedule({ ...input, maxConcurrency: 1 });
  const { methods: { openPreview }, computed: menu } = readAdminOptions({
    KVault, KVaultQuickLook: { open(files, index, _source, describe) { previewFile = describe(files[index]); }, close() {} },
  });
  const admin = Object.assign(mountAdminDownload(KVault), { openPreview,
    fileActionItem: large, pageEntries: [large, small],
    showToast: (...args) => notices.push(args), isShowMedia: () => false,
  });
  const click = menu.fileActionGroups.call(admin).flat().find(action => action.id === 'download').run;
  const job = click();
  try {
    await downloadTick();
    if (clock.pending) clock.flush();
    assert.equal(admin.telegramDownload.loaded, 4);
    assert.equal(admin.telegramDownload.total, 8);
    secondSlice.enqueue(Uint8Array.of(4, 5, 6, 7));
    secondSlice.close();
    await job;
  } finally {
    admin.telegramDownload?.cancel();
    await job;
  }
  assert.equal(admin.telegramDownload, null);
  assert.deepEqual(shots, [['HEAD', undefined], ['GET', 'bytes=0-3'], ['GET', 'bytes=4-7']]);
  assert.deepEqual(native, []);

  failDownload = true;
  admin.openPreview(large);
  await previewFile.download();
  assert.deepEqual(shots.at(-1), ['HEAD', undefined]);
  assert.equal(shots.length, 4);
  assert.ok(aborted);
  assert.deepEqual(notices.at(-1).slice(0, 2), ['下载失败 (HTTP 404)', 'error']);
  await admin.downloadEntry(small);
  assert.deepEqual(native, [['https://vault.test/file/small.flac?dl=1', 'small.flac']]);
});

test('upload preview uses the real item-aware path during the click and preserves ordinary downloads', async () => {
  const source = readFileSync(new URL('../assets/js/index.js', import.meta.url), 'utf8');
  const section = source.slice(source.indexOf('      downloadRequest('), source.indexOf('      /* ===== 历史管理 ===== */'));
  const size = 500 * 1024 * 1024;
  const large = { url: 'https://vault.test/file/telegram%3Alarge.mp4', name: 'large.mp4',
    metadata: { fileSize: size, storageType: 'telegram', telegramChunked: true } };
  const ordinary = { url: 'https://vault.test/file/r2.mp4', name: 'r2.mp4', size, storageType: 'r2' };
  const calls = [], notices = [];
  let preview;
  const KVault = schedulerPage(async (url, options) => {
    const address = new URL(url);
    if (address.pathname === '/file/r2.mp4') {
      assert.equal(options.method, 'HEAD', 'ordinary attachment may only do the background history check');
      return new Response(null, { status: 200 });
    }
    assert.equal(address.pathname, '/file/telegram%3Alarge.mp4');
    assert.equal(address.searchParams.get('downloadSource'), 'home');
    calls.push([options.method, options.headers.Range]);
    return options.method === 'HEAD' ? telegramHead(8) : segmentResponse(options.headers.Range, 8);
  }, {
    href: 'https://vault.test/upload', navigator: { storage: { getDirectory() {} }, serviceWorker: {} },
    async picker(options) {
      calls.push(['picker', options.suggestedName]);
      throw new DOMException('chooser closed', 'AbortError');
    },
    onHandoff: (url, name) => calls.push([url.startsWith('blob:') ? 'blob' : 'native', name]),
  });
  const app = Object.assign(vm.runInNewContext('({' + section + '})', {
    KVault, KVaultQuickLook: {
      open(files, index, _source, describe) { preview = describe(files[index]); },
    },
  }), {
    uploadedFiles: [large, ordinary], downloadProgress: { active: false },
    getCleanFileUrl: file => file.url, getDisplayName: file => file.name, markHistoryAsMissing() {},
    showToast(...args) { notices.push(args); },
  });
  const quickLook = readFileSync(new URL('../assets/js/quick-look.js', import.meta.url), 'utf8');
  const action = quickLook.slice(quickLook.indexOf('    function action(value) {'), quickLook.indexOf('    function destroy() {'));
  function clickPreview() {
    let outcome;
    const click = vm.runInNewContext(action + '; action', {
      KVault, current: { ...preview, download: () => { outcome = preview.download(); } }, closing: false,
      safeUrl: () => null, destroy: () => calls.push(['close']),
    });
    assert.equal(click('download'), true);
    return outcome;
  }

  app.openPreview(large);
  const originalClick = clickPreview();
  assert.deepEqual(calls, [['close'], ['picker', large.name]],
    'close the modal and open the picker in the same click, not a later task');
  await originalClick;
  assert.match(notices.at(-1)[0], /未选择保存位置/);
  assert.equal(calls.length, 2);
  await notices.at(-1)[2].action();
  assert.deepEqual(calls.slice(2), [['HEAD', undefined], ['GET', 'bytes=0-3'], ['GET', 'bytes=4-7'], ['blob', large.name]]);

  app.openPreview(ordinary);
  await clickPreview();
  assert.deepEqual(calls.slice(-2), [['close'], ['native', ordinary.name]]);
});
