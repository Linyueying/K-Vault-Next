import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const engine = readFileSync(new URL('../assets/js/download-engine.js', import.meta.url), 'utf8');
const drain = () => new Promise(resolve => setImmediate(resolve));
const MiB = 1024 * 1024;
const tag = '"version-1"';
const fileUrl = 'https://vault.test/file/sample?b=fixture';
function gate() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Advance exactly the page's timers, not test-runner time or real network time.
function clock() {
  let now = 1700000000000, sequence = 0;
  const timers = new Map();
  return {
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { at: now + delay, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    count() { return timers.size; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const first = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!first || first[1].at > end) break;
        now = first[1].at; timers.delete(first[0]); first[1].fn(); await drain();
      }
      now = end; await drain();
    },
  };
}
function sequence(start, count) {
  return Uint8Array.from({ length: count }, (_, i) => (start + i) % 251);
}
function fixture(options = {}) {
  const sizes = options.sizes || [4, 6, 3, 1];
  const total = sizes.reduce((a, b) => a + b, 0);
  let offset = 0;
  const ranges = sizes.map(size => {
    const range = 'bytes=' + offset + '-' + (offset + size - 1);
    offset += size;
    return range;
  });
  const timer = clock();
  const nav = { deviceMemory: options.ram || 8, onLine: true };
  const listeners = new Map();
  const window = {
    location: new URL('https://vault.test/'), navigator: nav,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
  };
  const heads = [], gets = [], progress = [], opens = [], writes = [], output = [];
  const eof = gate();
  let closes = 0, aborts = 0, writeNumber = 0;
  const session = {
    done: eof.promise,
    abort(error) { aborts++; if (aborts === 1) eof.reject(error || Error('aborted')); },
    writer: {
      async write(bytes) {
        assert.ok(bytes instanceof Uint8Array, 'sequential writers accept bytes, never offset commands / Blob');
        writes.push(bytes.byteLength);
        await options.write?.(bytes, ++writeNumber);
        if (options.retain !== false) output.push(...bytes);
      },
      async close() { closes++; if (options.close) await options.close(eof); else eof.resolve(); },
    },
  };
  window.KVaultTelegramLiveSession = {
    supported: () => options.supported !== false,
    open: async p => {
      opens.push(p);
      if (options.open) return options.open(p, session);
      p.onAttachmentAttempt();
      return session;
    },
  };
  const fetch = async (url, init) => {
    assert.equal(url, fileUrl);
    if (init.method === 'HEAD') {
      heads.push(init);
      const hdrs = new Headers({ 'Content-Length': String(total), 'Accept-Ranges': 'bytes',
        'X-KVault-Storage': 'telegram-chunked', 'X-KVault-Chunk-Lengths': sizes.join(','), ETag: tag });
      for (const [k, v] of Object.entries(options.head || {})) {
        if (v == null) hdrs.delete(k); else hdrs.set(k, v);
      }
      return new Response(null, { headers: hdrs, status: options.headStatus || 200 });
    }
    assert.equal(init.method, 'GET');
    const range = init.headers.Range;
    const index = ranges.indexOf(range);
    assert.notEqual(index, -1, 'must request an exact physical part, including every retry');
    const start = sizes.slice(0, index).reduce((a, b) => a + b, 0), length = sizes[index];
    const request = { ...init, index, attempt: 1 + gets.filter(g => g.index === index).length };
    gets.push(request);
    const response = ({ status = 206, headers = {}, body = sequence(start, length) } = {}) => {
      const h = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + length - 1) + '/' + total,
        'Content-Length': String(length), ETag: tag });
      for (const [k, v] of Object.entries(headers)) { if (v == null) h.delete(k); else h.set(k, v); }
      return new Response(body, { status, headers: h });
    };
    return options.get ? options.get(request, response) : response();
  };
  vm.runInNewContext(engine, {
    window, navigator: nav, fetch, URL, Headers, Blob, Uint8Array: options.Bytes || Uint8Array, AbortController, ReadableStream,
    Date: timer.Date, setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout,
  });
  return {
    total, gets, heads, opens, writes, output, progress, eof, timer,
    get closes() { return closes; }, get aborts() { return aborts; },
    start(extra) {
      return window.KVaultDownloadEngine.downloadResumable(fileUrl, {
        fileName: '文件.bin', liveTelegram: true, headers: { 'X-Fixture': 'ok', Range: 'invalid', 'If-Range': 'untrusted' },
        credentials: 'same-origin', onProgress(p) { progress.push(p); }, ...extra,
      });
    },
    network(online) {
      nav.onLine = online;
      for (const fn of listeners.get(online ? 'online' : 'offline') || []) fn();
    },
    clean() {
      assert.equal(timer.count(), 0, 'no request watchdog, backoff or progress timers left');
      for (const bucket of listeners.values()) assert.equal(bucket.size, 0, 'listeners unregistered');
    },
  };
}

test('out-of-order unequal physical parts enter a two-slot window and are emitted exactly once in order', async () => {
  const A = gate(), C = gate();
  const f = fixture({ get: async (r, response) => {
    if (r.index === 0) await A.promise;
    if (r.index === 2) await C.promise;
    return response();
  } });
  const job = f.start();
  await drain();
  assert.deepEqual(f.gets.map(g => g.index), [0, 1], 'C cannot finish before A with a true two-slot window');
  assert.equal(f.progress.at(-1).verifiedBytes, 6);
  assert.equal(f.progress.at(-1).loaded, 0);
  assert.deepEqual(f.writes, []);
  A.resolve(); await drain();
  assert.deepEqual(f.gets.map(g => g.index), [0, 1, 2, 3]);
  assert.deepEqual(f.output, [...sequence(0, 10)]);
  C.resolve();
  const result = await job.promise;
  assert.deepEqual(f.output, [...sequence(0, f.total)]);
  assert.equal(result.liveStream, true);
  assert.equal(f.closes, 1); assert.equal(f.heads.length, 1); assert.equal(f.opens.length, 1);
  for (const r of [...f.heads, ...f.gets]) {
    assert.equal(r.headers['x-fixture'], 'ok');
    assert.equal(r.credentials, 'same-origin');
  }
  assert.ok(f.gets.every(r => r.headers['If-Range'] === tag));
  assert.equal(f.heads[0].headers.range, undefined);
  assert.equal(result.metrics.peakSlots, 2); assert.equal(result.metrics.peakReservedBytes, 10);
  assert.equal(result.metrics.reservedBytes, 0);
  for (const p of f.progress) {
    assert.equal(p.loaded, p.emittedBytes);
    assert.ok(p.emittedBytes <= p.verifiedBytes && p.verifiedBytes <= f.total);
  }
  f.clean();
});

test('short EOF re-requests the entire head; later verified data and the head reservation survive backoff', async () => {
  const retry = gate();
  const f = fixture({ get: async (r, response) => {
    if (r.index === 0 && r.attempt === 1) return response({ body: sequence(0, 2) });
    if (r.index === 0) await retry.promise;
    return response();
  } });
  const job = f.start(); await drain();
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]);
  assert.equal(f.progress.at(-1).reservedBytes, 10); assert.equal(f.progress.at(-1).loaded, 0);
  await f.timer.advance(900);
  assert.deepEqual(f.gets.map(r => r.index), [0, 1, 0]);
  retry.resolve();
  const { metrics } = await job.promise;
  assert.equal(metrics.retries, 1);
  assert.equal(metrics.receivedBytes, f.total + 2);
  assert.equal(metrics.verifiedBytes, f.total); assert.equal(metrics.emittedBytes, f.total);
  assert.deepEqual(f.output, [...sequence(0, f.total)]);
  f.clean();
});

test('verified receive blocks can be transferred directly, even after a truncated multi-block attempt', async () => {
  const data = sequence(0, 2 * MiB + 17), assembled = new WeakSet();
  class ReceiveBlock extends Uint8Array {
    set(source, offset) { super.set(source, offset); assembled.add(this); }
  }
  let emitted = 0;
  const f = fixture({ sizes: [data.length], retain: false, Bytes: ReceiveBlock,
    get(r, response) {
      const chunks = r.attempt === 1 ? [new Uint8Array(MiB + 4).fill(255)] :
        [data.subarray(0, 3), data.subarray(3, 2 * MiB + 11), data.subarray(2 * MiB + 11)];
      return response({ body: new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }) });
    },
    write(bytes) {
      assert.ok(assembled.has(bytes), 'writer receives the filled block, not a second copy');
      assert.equal(bytes.byteOffset, 0); assert.equal(bytes.buffer.byteLength, bytes.byteLength);
      const moved = new Uint8Array(structuredClone(bytes.buffer, { transfer: [bytes.buffer] }));
      assert.deepEqual(moved, data.subarray(emitted, emitted + moved.length));
      emitted += moved.length;
    },
  });
  const job = f.start(); await drain();
  assert.deepEqual(f.writes, [], 'a full block before a short EOF is not verified');
  assert.equal(f.progress.at(-1).reservedBytes, data.length);
  await f.timer.advance(900);
  const { metrics } = await job.promise;
  assert.deepEqual(f.writes, [MiB, MiB, 17]); assert.equal(emitted, data.length);
  assert.deepEqual(f.gets.map(r => r.index), [0, 0]); assert.equal(metrics.retries, 1);
  assert.equal(metrics.receivedBytes, data.length + MiB + 4); assert.equal(metrics.verifiedBytes, data.length);
  assert.equal(metrics.emittedBytes, data.length); assert.equal(metrics.peakReservedBytes, data.length);
  assert.equal(metrics.reservedBytes, 0); f.clean();
});

test('head 429 honours shared origin Retry-After even for a second job; B remains reserved, C is not admitted', async () => {
  const rate = gate();
  const f = fixture({ get: async (r, response) => {
    if (r.index === 0 && r.attempt === 1) { await rate.promise; return new Response(null, { status: 429, headers: { 'Retry-After': '5' } }); }
    return response();
  } });
  const job = f.start(); await drain();
  rate.resolve(); await drain();
  const second = f.start(); await drain();
  await f.timer.advance(4999);
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]); assert.equal(f.heads.length, 1);
  assert.ok(f.progress.some(p => p.status === 'cooldown'));
  const cancelled = assert.rejects(second.promise, /__CANCELLED__/); second.cancel(); await cancelled;
  await f.timer.advance(2000);
  const { metrics } = await job.promise;
  assert.deepEqual(f.gets.map(r => r.index), [0, 1, 0, 2, 3]);
  assert.equal(metrics.rateLimits, 1); assert.equal(metrics.retries, 1);
  assert.deepEqual(f.output, [...sequence(0, f.total)]);
  f.clean();
});

test('stalled writer bounds admissions; pause/resume between slice writes and wait for positive SW EOF', async () => {
  const write = gate(), later = gate();
  const length = MiB + 3;
  const f = fixture({ sizes: [length, 4, 1], retain: false,
    write: (_, i) => i === 1 ? write.promise : undefined, close: () => undefined });
  const job = f.start(); job.promise.then(later.resolve, later.reject);
  await drain();
  assert.deepEqual(f.writes, [MiB]);
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]);
  assert.equal(f.progress.at(-1).loaded, 0);
  job.pause(); write.resolve(); await drain();
  assert.deepEqual(f.writes, [MiB], 'no new writes while paused at the safe boundary');
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]);
  job.resume(); await drain();
  assert.deepEqual(f.writes, [MiB, 3, 4, 1]);
  assert.equal(f.closes, 1);
  assert.equal(f.progress.at(-1).status, 'saving');
  assert.equal(f.progress.at(-1).canCancel, true); assert.equal(f.progress.at(-1).percent, 99);
  f.eof.resolve(); const result = await later.promise;
  assert.equal(result.metrics.emittedBytes, f.total); assert.equal(f.progress.at(-1).status, 'done');
  f.clean();
});

for (const [ram, expected] of [[4, 1], [8, 2]]) {
  test(ram + ' GB device reserves ' + expected + ' entire 18 MiB part(s) when the head is slow', async () => {
    const f = fixture({ ram, sizes: [18 * MiB, 18 * MiB, 1], get: () => new Promise(() => {}) });
    const job = f.start(); await drain();
    assert.deepEqual(f.gets.map(r => r.index), expected === 1 ? [0] : [0, 1]);
    const cancelled = assert.rejects(job.promise, e => e.message === '__CANCELLED__' && e.attachmentAttempted === true);
    job.cancel(); await cancelled;
    assert.ok(f.gets.every(r => r.signal.aborted)); assert.equal(f.aborts, 1);
    f.clean();
  });
}

test('unsupported/invalid HEAD never opens an attachment; 403, 404 and unknown 409 never trigger fallback', async () => {
  for (const [opts, extra, expected] of [
    [{ supported: false }, {}, 'capability'],
    [{ head: { ETag: 'W/"v"' } }, {}, 'metadata'],
    [{ head: { ETag: null } }, {}, 'metadata'],
    [{ head: { 'X-KVault-Storage': 'r2' } }, {}, 'metadata'],
    [{ head: { 'Accept-Ranges': 'none' } }, {}, 'metadata'],
    [{}, { liveBudgetBytes: 5 }, 'budget'],
    [{ headStatus: 409, head: { 'X-KVault-Download-Error': 'live-disabled' } }, {}, 'disabled'],
    [{ head: { 'Content-Length': '9007199254740992' } }, {}, null],
    [{ head: { 'X-KVault-Chunk-Lengths': '4,wrong,1' } }, {}, null],
    [{ head: { 'X-KVault-Chunk-Lengths': '4,6' } }, {}, null],
    [{ headStatus: 403, head: { 'X-KVault-Download-Error': 'live-disabled' } }, {}, null],
    [{ headStatus: 404 }, {}, null],
    [{ headStatus: 409 }, {}, null],
  ]) {
    const f = fixture(opts);
    await assert.rejects(f.start(extra).promise, e => {
      assert.equal(e.attachmentAttempted, false);
      if (expected) { assert.equal(e.code, 'LIVE_STREAM_UNAVAILABLE'); assert.equal(e.reason, expected); }
      else assert.notEqual(e.code, 'LIVE_STREAM_UNAVAILABLE');
      return true;
    });
    assert.equal(f.opens.length, 0); assert.equal(f.gets.length, 0); f.clean();
  }
});

test('nominal layout honours short final segment when explicit lengths are absent', async () => {
  const f = fixture({ sizes: [4, 4, 2], head: { 'X-KVault-Chunk-Lengths': null, 'X-KVault-Chunk-Size': '4' } });
  const result = await f.start().promise;
  assert.deepEqual(f.output, [...sequence(0, 10)]);
  assert.deepEqual(f.gets.map(r => r.headers.Range), ['bytes=0-3', 'bytes=4-7', 'bytes=8-9']);
  assert.equal(result.size, 10); f.clean();
});

test('post-attachment invalid responses never write an unverified byte or automatically restart a new version', async () => {
  const id = '19b1ebdc-8e80-4a08-903c-b134c71ab897';
  for (const [invalid, kind] of [
    [{ headers: { ETag: '"different"' } }, 'version'],
    [{ headers: { ETag: null } }, 'version'],
    [{ headers: { ETag: 'W/"version-1"' } }, 'version'],
    [{ status: 412 }, 'version'], [{ status: 200 }, 'version'],
    [{ headers: { 'Content-Range': 'bytes 4-7/100' } }, 'invalid'],
    [{ headers: { 'Content-Length': '9' } }, 'invalid'],
    [{ body: Uint8Array.of(0, 1, 2, 3, 4) }, 'invalid'],
    [{ status: 403 }, 'invalid'], [{ status: 404 }, 'invalid'],
  ]) {
    const head = gate();
    const f = fixture({ get: async (r, response) => {
      if (r.index !== 0) return response();
      await head.promise;
      return response({ ...invalid, headers: { ...invalid.headers, 'X-KVault-Download-Id': id } });
    } });
    const job = f.start(); await drain();
    const rejected = assert.rejects(job.promise, e => {
      assert.equal(e.kind, kind); assert.equal(e.attachmentAttempted, true);
      assert.match(e.message, new RegExp(id)); return true;
    });
    head.resolve(); await rejected;
    assert.deepEqual(f.writes, []); assert.equal(f.heads.length, 1); assert.equal(f.opens.length, 1);
    assert.equal(f.aborts, 1); assert.equal(f.closes, 0); f.clean();
  }
});

test('pause + offline discard incomplete network attempts, retain verified slots, tolerate late fetch, and reuse session', async () => {
  const first = gate();
  const f = fixture({ get: async (r, response) => { if (r.index === 0 && r.attempt === 1) await first.promise; return response(); } });
  const job = f.start(); await drain();
  assert.equal(f.progress.at(-1).verifiedBytes, 6);
  job.pause(); assert.equal(f.gets[0].signal.aborted, true);
  await drain(); f.network(false); job.resume(); first.resolve();
  await drain();
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]); assert.equal(f.writes.length, 0);
  f.network(true);
  const { metrics } = await job.promise;
  assert.deepEqual(f.gets.map(r => r.index), [0, 1, 0, 2, 3]);
  assert.equal(f.opens.length, 1); assert.equal(f.heads.length, 1);
  assert.equal(metrics.verifiedBytes, f.total); assert.equal(metrics.retries, 0);
  assert.deepEqual(f.output, [...sequence(0, f.total)]); f.clean();
});

test('going offline while reading cancels the active reader and does not retry a partial suffix', async () => {
  let bodyCancelled = 0;
  const f = fixture({ get: (r, response) => {
    if (r.index === 0 && r.attempt === 1) return response({ body: new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(0, 1)); },
      cancel() { bodyCancelled++; },
    }) });
    return response();
  } });
  const job = f.start(); await drain();
  f.network(false); await drain();
  assert.equal(bodyCancelled, 1); assert.ok(f.progress.some(p => p.status === 'offline'));
  assert.deepEqual(f.gets.map(r => r.index), [0, 1]); assert.deepEqual(f.writes, []);
  f.network(true);
  const { metrics } = await job.promise;
  assert.deepEqual(f.gets.map(r => r.index), [0, 1, 0, 2, 3]);
  assert.equal(metrics.receivedBytes, f.total + 2); assert.equal(metrics.verifiedBytes, f.total);
  assert.equal(f.opens.length, 1); f.clean();
});

test('handshake is cancellable on either side of navigation; no Range until matching started', async () => {
  for (const navigated of [false, true]) {
    const f = fixture({ open: p => new Promise((_, reject) => {
      if (navigated) p.onAttachmentAttempt();
      p.signal.addEventListener('abort', () => {
        const e = Error('user stopped handshake'); e.attachmentAttempted = navigated; reject(e);
      }, { once: true });
    }) });
    const job = f.start(); await drain();
    assert.equal(f.progress.at(-1).status, 'preparing'); assert.deepEqual(f.gets, []);
    const rejected = assert.rejects(job.promise, e => e.message === '__CANCELLED__' && e.attachmentAttempted === navigated);
    job.cancel(); await rejected;
    assert.deepEqual(f.writes, []); f.clean();
  }
});

test('post-navigation protocol failure cannot re-probe or open another attachment even before first output', async () => {
  const f = fixture({ open: async p => {
    p.onAttachmentAttempt();
    const e = Error('started acknowledgement lost'); e.code = 'LIVE_STREAM_UNAVAILABLE';
    e.attachmentAttempted = true; throw e;
  } });
  await assert.rejects(f.start().promise, e => e.attachmentAttempted === true);
  assert.equal(f.opens.length, 1); assert.equal(f.heads.length, 1); assert.equal(f.gets.length, 0); f.clean();
});

test('writer failure after a successful prefix is terminal; never restart the prefix or write a later part', async () => {
  const f = fixture({ sizes: [MiB + 2, 3, 2], retain: false, write: async (_, i) => {
    if (i === 2) throw new Error('consumer lost');
  } });
  await assert.rejects(f.start().promise, e => e.attachmentAttempted === true && /consumer lost/.test(e.message));
  assert.deepEqual(f.writes, [MiB, 2]); assert.deepEqual(f.gets.map(r => r.index), [0, 1]);
  assert.equal(f.closes, 0); assert.equal(f.aborts, 1); assert.equal(f.heads.length, 1); f.clean();
});

test('version changes after the first complete part never mix two versions in an open attachment', async () => {
  const future = gate();
  const f = fixture({ sizes: [3, 4, 2], get: async (r, response) => {
    if (r.index === 1) { await future.promise; return response({ headers: { ETag: '"other"' } }); }
    return response();
  } });
  const job = f.start(); await drain();
  assert.deepEqual(f.output, [0, 1, 2]);
  const rejected = assert.rejects(job.promise, e => e.attachmentAttempted === true && e.kind === 'version');
  future.resolve(); await rejected;
  assert.deepEqual(f.output, [0, 1, 2]); assert.equal(f.heads.length, 1); assert.equal(f.opens.length, 1);
  assert.equal(f.closes, 0); assert.equal(f.aborts, 1); f.clean();
});

test('user cancellation at backpressure, pending close and pending EOF wakes all waits without assuming disk success', async () => {
  for (const phase of ['write', 'close', 'eof']) {
    const forever = new Promise(() => {});
    const f = fixture({
      write: () => phase === 'write' ? forever : undefined,
      close: () => phase === 'close' ? forever : undefined,
    });
    const job = f.start(); await drain();
    assert.equal(f.closes, phase === 'write' ? 0 : 1);
    assert.equal(f.progress.some(p => p.status === 'done'), false);
    const before = f.gets.length;
    const rejected = assert.rejects(job.promise, e => e.attachmentAttempted === true && e.message === '__CANCELLED__');
    job.cancel(); job.cancel(); await rejected;
    assert.equal(f.gets.length, before); assert.equal(f.aborts, 1); assert.equal(f.opens.length, 1);
    assert.equal(f.progress.some(p => p.status === 'done'), false);
    f.clean();
  }
});

test('browser cancellation, early EOF and rejected EOF all abort the Range producer including blocked writes', async () => {
  for (const reason of ['browser cancel', 'early EOF', 'EOF read failure']) {
    const f = fixture({
      write: () => reason === 'EOF read failure' ? undefined : new Promise(() => {}),
      close: () => undefined,
    });
    const job = f.start(); await drain();
    const rangeCount = f.gets.length;
    const rejected = assert.rejects(job.promise, e => e.attachmentAttempted === true &&
      (reason === 'early EOF' ? e.kind === 'invalid' : e.message === reason));
    if (reason === 'early EOF') f.eof.resolve();
    else f.eof.reject(reason === 'browser cancel' ? new DOMException(reason, 'AbortError') : Error(reason));
    await rejected;
    assert.equal(f.gets.length, rangeCount); assert.equal(f.aborts, 1); assert.equal(f.heads.length, 1);
    assert.equal(f.progress.some(p => p.status === 'done'), false);
    f.clean();
  }
});

test('retryable 503 faults stop at the existing Telegram attempt cap while preserving the held window', async () => {
  const f = fixture({ get: async (r, response) => r.index === 0 ? new Response(null, { status: 503 }) : response() });
  const job = f.start();
  const rejection = assert.rejects(job.promise, e => e.attachmentAttempted === true && e.status === 503);
  await drain(); await f.timer.advance(120000); await rejection;
  assert.equal(f.gets.filter(r => r.index === 0).length, 7);
  assert.ok(f.gets.every(r => r.index < 2));
  assert.equal(f.writes.length, 0); assert.equal(f.heads.length, 1); f.clean();
});

test('explicit Blob requests and positional writable callers retain their original contract even with a live hint', async () => {
  const f = fixture();
  const buffered = await f.start({ autoSave: false }).promise;
  assert.ok(buffered.blob instanceof Blob); assert.equal(buffered.liveStream, undefined);
  assert.deepEqual([...new Uint8Array(await buffered.blob.arrayBuffer())], [...sequence(0, f.total)]);
  assert.equal(f.opens.length, 0); f.clean();
  const disk = new Uint8Array(f.total);
  let closed = 0, aborted = 0;
  const old = await f.start({ writable: {
    async write(command) {
      assert.equal(command.type, 'write');
      disk.set(new Uint8Array(await command.data.arrayBuffer()), command.position);
    },
    async close() { closed++; }, async abort() { aborted++; },
  } }).promise;
  assert.equal(old.liveStream, undefined); assert.equal(f.opens.length, 0);
  assert.equal(closed, 1); assert.equal(aborted, 0); assert.deepEqual(disk, sequence(0, f.total)); f.clean();
});

test('cancelling a stuck registration cannot wait forever or start fetching if the session arrives late', async () => {
  const late = gate();
  const f = fixture({ open: async (p, session) => { p.onAttachmentAttempt(); await late.promise; return session; } });
  const job = f.start(); await drain();
  const rejected = assert.rejects(job.promise, e =>
    e.message === '__CANCELLED__' && e.attachmentAttempted && e.metrics.reservedBytes === 0);
  job.cancel(); await rejected;
  late.resolve(); await drain();
  assert.equal(f.aborts, 1); assert.equal(f.gets.length, 0); f.clean();
});

test('Content-Length may be absent on a valid 206, but a non-integer or mismatched length is fatal', async () => {
  const good = fixture({ get: (_, response) => response({ headers: { 'Content-Length': null } }) });
  assert.equal((await good.start().promise).size, good.total); good.clean();
  const bad = fixture({ get: (_, response) => response({ headers: { 'Content-Length': '4.0' } }) });
  await assert.rejects(bad.start().promise, e => e.kind === 'invalid' && e.metrics.reservedBytes === 0);
  assert.equal(bad.writes.length, 0); bad.clean();
});
