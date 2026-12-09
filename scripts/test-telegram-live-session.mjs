// No origin service, browser disk or OPFS: exercise both production peers with
// real transferable streams/ports, manual attachment reads and controllable timers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const clientCode = readFileSync(new URL('../assets/js/telegram-live-session.js', import.meta.url), 'utf8');
const workerCode = readFileSync(new URL('../assets/telegram-download/stream.js', import.meta.url), 'utf8');
const origin = 'https://vault.test', base = '/assets/telegram-download/';
const type = 'kvault.telegram.live', version = 1;
const id = () => Date.now() + '-' + crypto.randomUUID();
const packet = (id, state) => ({ type, version, id, state });
const bytes = (...v) => Uint8Array.of(...v);
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function clock() {
  let serial = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { timers.set(++serial, { fn, ms }); return serial; },
    clearTimeout(key) { timers.delete(key); },
    fire(ms) {
      const found = [...timers].filter(([, t]) => ms == null || t.ms === ms);
      for (const [k, t] of found) { timers.delete(k); t.fn(); }
      return found.length;
    },
    get size() { return timers.size; },
  };
}
function makeSw() {
  const listeners = {}, life = [], timer = clock();
  const ctx = vm.createContext({
    self: { location: new URL(base + 'stream.js', origin), addEventListener(k, fn) { listeners[k] = fn; } },
    Uint8Array, URL, Response, ReadableStream, setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout,
  });
  vm.runInContext(workerCode, ctx);
  return {
    timer, life,
    register(data, port, overrides) {
      listeners.message({ data, ports: port ? [port] : [], origin,
        source: { url: origin + '/file/a?secret=not-forwarded' }, waitUntil(p) { life.push(p); }, ...overrides });
    },
    fetch(path, opts) {
      let result;
      listeners.fetch({ request: new Request(new URL(path, origin), opts), respondWith(p) { result = p; },
        waitUntil(p) { life.push(p); } });
      return result;
    },
    get count() { return vm.runInContext('pending.size', ctx); },
  };
}
// Clone the stream AND the port as a browser would; do not pass a local stream by reference.
function transferMessage(data, transfer) {
  assert.equal(transfer.length, 2);
  assert.equal(transfer[0], data.readable);
  return structuredClone({ data, port: transfer[1] }, { transfer });
}
function makePage(sw, { workerPost, append, register, secure = true, initialState = 'activated' } = {}) {
  const frames = [], posts = [], timer = clock(), mounted = deferred(), posted = deferred();
  const window = Object.assign(new EventTarget(), { isSecureContext: secure });
  const worker = Object.assign(new EventTarget(), { state: initialState, postMessage(data, transfers) {
    posts.push(data);
    if (workerPost) workerPost(data, transfers);
    else {
      const cloned = transferMessage(data, transfers);
      sw.register(cloned.data, cloned.port);
    }
    posted.resolve();
  } });
  let lastResponse;
  const ctx = vm.createContext({
    window, crypto, MessageChannel, TransformStream, setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout,
    navigator: { serviceWorker: { register: register || (async url => {
      assert.equal(url, base + 'stream.js');
      return { active: worker };
    }) } }, // Deliberately no controller and no navigator.storage.
    document: { createElement(name) {
      assert.equal(name, 'iframe');
      return { removed: false, remove() { this.removed = true; } };
    }, body: { appendChild(frame) {
      frames.push(frame);
      if (append) append(frame);
      else lastResponse = sw.fetch(frame.src);
      mounted.resolve(frame);
    } } },
  });
  vm.runInContext(clientCode, ctx);
  return { api: window.KVaultTelegramLiveSession, worker, window, frames, posts, timer, mounted, posted,
    get response() { return lastResponse; } };
}
function mockPort() {
  let peer, data;
  const received = deferred(), ready = deferred();
  function workerPost(message, transfers) {
    ({ port: peer, data } = transferMessage(message, transfers));
    peer.onmessage = e => received.resolve(e.data);
    ready.resolve();
  }
  return { workerPost, received, ready, get id() { return data.id; }, get stream() { return data.readable; },
    post(state, overrides) { peer.postMessage({ ...packet(data.id, state), ...overrides }); },
    raw(msg) { peer.postMessage(msg); }, close() { peer.close(); } };
}
const fails = (attempted, code) => err => err?.attachmentAttempted === attempted && err.code === code;

test('real transfer, versioned startup, exact headers and bytes, no OPFS; final block waits for EOF', { timeout: 5000 }, async () => {
  const sw = makeSw(), p = makePage(sw);
  assert.equal(p.api.supported(), true);
  let claimed = 0;
  const name = "图像 (甲)'%.bin";
  const session = await p.api.open({ size: 5, fileName: name, onAttachmentAttempt() {
    assert.equal(p.frames.length, 0); claimed++;
  } });
  assert.equal(claimed, 1);
  assert.deepEqual(Object.keys(p.posts[0]).sort(), ['type', 'version', 'id', 'size', 'fileName', 'readable'].sort());
  assert.equal(p.frames.length, 1);
  const [frame] = p.frames;
  assert.equal(frame.src, base + p.posts[0].id);
  assert.match(frame.src, /^\/assets\/telegram-download\/\d{13}-[0-9a-f-]{36}$/);
  assert.equal(frame.referrerPolicy, 'no-referrer');
  const res = await p.response;
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(res.headers.get('Content-Length'), '5');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Content-Disposition'), "attachment; filename*=UTF-8''%E5%9B%BE%E5%83%8F%20%28%E7%94%B2%29%27%25.bin");
  assert.equal(sw.fetch(frame.src).status, 404);
  assert.equal(p.timer.size + sw.timer.size, 0, 'no transfer idle timeout');
  const reader = res.body.getReader();
  const first = reader.read();
  await session.writer.write(bytes(8, 2));
  assert.deepEqual((await first).value, bytes(8, 2));
  let eof = false, lastRead = false;
  session.done.then(() => { eof = true; });
  const last = reader.read().then(v => { lastRead = true; return v; });
  await session.writer.write(bytes(1, 3, 0));
  assert.equal(lastRead, false);
  assert.equal(eof, false);
  await session.writer.close();
  assert.deepEqual((await last).value, bytes(1, 3, 0));
  assert.equal((await reader.read()).done, true);
  await session.done;
  await Promise.all(sw.life);
  assert.equal(frame.removed, true);
  assert.equal(sw.count, 0);
  assert.equal(sw.fetch(frame.src).status, 404);
});

test('legacy string ready is explicitly cancelled without iframe; transferred producer is terminated', { timeout: 3000 }, async () => {
  const mock = mockPort(), p = makePage(null, mock);
  const opening = p.api.open({ size: 12 });
  await mock.ready.promise;
  mock.raw('ready');
  await assert.rejects(opening, fails(false, 'LIVE_STREAM_UNAVAILABLE'));
  assert.equal(await mock.received.promise, 'cancel');
  assert.equal(p.frames.length, 0);
  await assert.rejects(mock.stream.getReader().read());
  mock.close();
});

test('registration/transfer/activation failure or late ready safely stops before navigation', { timeout: 3000 }, async () => {
  const waiting = deferred();
  const p = makePage(null, { register: () => waiting.promise });
  const pending = p.api.open({ size: 5, registerTimeoutMs: 11 });
  assert.equal(p.timer.fire(11), 1);
  waiting.resolve({ active: p.worker });
  await assert.rejects(pending, fails(false, 'LIVE_STREAM_UNAVAILABLE'));
  assert.equal(p.posts.length, 0);
  const q = makePage(null, { workerPost() { throw new DOMException('no stream transfer', 'DataCloneError'); } });
  await assert.rejects(q.api.open({ size: 5 }), fails(false, 'LIVE_STREAM_UNAVAILABLE'));
  assert.equal(q.frames.length, 0);
  assert.equal(q.posts[0].readable.locked, false);
  await assert.rejects(q.posts[0].readable.getReader().read());
  const other = makePage(null, { initialState: 'installing' });
  const opening = other.api.open({ size: 1 });
  await Promise.resolve();
  other.worker.state = 'redundant'; other.worker.dispatchEvent(new Event('statechange'));
  await assert.rejects(opening, fails(false, 'LIVE_STREAM_UNAVAILABLE'));
  const insecure = makePage(null, { secure: false });
  assert.equal(insecure.api.supported(), false);
  await assert.rejects(insecure.api.open({ size: 1 }), fails(false, 'LIVE_STREAM_UNAVAILABLE'));
  const r = makePage(null);
  for (const size of [0, -1, 1.2, NaN, Number.MAX_SAFE_INTEGER + 1, '1']) {
    await assert.rejects(r.api.open({ size }), fails(false, 'LIVE_STREAM_INVALID'));
  }
});

test('only matching typed ACK navigates once; timeout after iframe is NOT preflight fallback', { timeout: 3000 }, async () => {
  const mock = mockPort(), p = makePage(null, { workerPost: mock.workerPost, append() {} });
  let reached = false;
  const opening = p.api.open({ size: 1, registerTimeoutMs: 11, startTimeoutMs: 22 });
  opening.then(() => { reached = true; }, () => {});
  await mock.ready.promise;
  mock.post('registered', { version: 2 });
  mock.post('registered', { id: 'another' });
  mock.post('registered', { type: 'other' });
  mock.post('started'); // even a matching started cannot skip registration
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.frames.length, 0);
  assert.equal(reached, false);
  mock.post('registered');
  await p.mounted.promise;
  assert.equal(p.timer.fire(11), 0);
  mock.post('registered');
  mock.post('started', { id: 'stale' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.frames.length, 1);
  assert.equal(reached, false);
  assert.equal(p.timer.fire(22), 1);
  await assert.rejects(opening, fails(true, 'LIVE_STREAM_INTERRUPTED'));
  assert.deepEqual(await mock.received.promise, packet(mock.id, 'failed'));
  assert.equal(p.frames[0].removed, true);
  mock.close();
});

test('user cancellation interrupts registration, start wait and EOF wait without fallback', { timeout: 3000 }, async () => {
  const mock = mockPort(), p = makePage(null, { workerPost: mock.workerPost, append() {} });
  const signal = new AbortController();
  const opening = p.api.open({ size: 2, signal: signal.signal });
  await mock.ready.promise;
  signal.abort();
  await assert.rejects(opening, fails(false, 'LIVE_STREAM_CANCELLED'));
  assert.equal((await mock.received.promise).state, 'cancelled');
  assert.equal(p.frames.length, 0);
  mock.close();

  const mock2 = mockPort(), q = makePage(null, { workerPost: mock2.workerPost, append() {} });
  const signal2 = new AbortController();
  const open2 = q.api.open({ size: 2, signal: signal2.signal });
  await mock2.ready.promise; mock2.post('registered');
  await q.mounted.promise;
  signal2.abort();
  await assert.rejects(open2, e => e.name === 'AbortError' && e.attachmentAttempted === true);
  assert.equal((await mock2.received.promise).state, 'cancelled');
  mock2.close();

  const sw = makeSw(), r = makePage(sw);
  const live = await r.api.open({ size: 2 });
  const read = r.response.body.getReader().read();
  read.catch(() => {});
  await live.writer.write(bytes(2, 4));
  live.abort(); live.abort();
  await assert.rejects(live.done, fails(true, 'LIVE_STREAM_CANCELLED'));
  await assert.rejects(read);
  await Promise.all(sw.life);
  assert.equal(sw.count, 0);
});

for (const initiator of ['page', 'consumer', 'worker', 'pagehide']) {
  test(initiator + ' cancels an already backpressured writer; no hanging session', { timeout: 3000 }, async () => {
    const sw = makeSw(), p = makePage(sw);
    const live = await p.api.open({ size: 20 });
    const writes = Promise.allSettled(Array.from({ length: 12 }, () => live.writer.write(bytes(1))));
    if (initiator === 'consumer') await p.response.body.cancel();
    if (initiator === 'page') live.abort();
    if (initiator === 'pagehide') p.window.dispatchEvent(new Event('pagehide'));
    if (initiator === 'worker') {
      p.worker.state = 'redundant';
      p.worker.dispatchEvent(new Event('statechange'));
    }
    await assert.rejects(live.done, fails(true, initiator === 'worker' ? 'LIVE_STREAM_INTERRUPTED' : 'LIVE_STREAM_CANCELLED'));
    assert.ok((await writes).some(w => w.status === 'rejected'));
    await Promise.all(sw.life);
    assert.equal(sw.count, 0);
    assert.equal(p.frames[0].removed, true);
    assert.equal(sw.timer.size + p.timer.size, 0);
  });
}

for (const [name, chunks] of [
  ['underflow', [bytes(1)]], ['overflow', [bytes(1, 2, 3, 4)]], ['data after exact length', [bytes(1, 2, 3), bytes(4)]],
  ['non-byte input', ['x']], ['ArrayBuffer rather than a byte view', [new ArrayBuffer(3)]],
]) {
  test(name + ' rejects body and done (no successful final attachment)', { timeout: 3000 }, async () => {
    const sw = makeSw(), p = makePage(sw);
    const live = await p.api.open({ size: 3 });
    const body = assert.rejects(p.response.arrayBuffer());
    const eof = assert.rejects(live.done, fails(true, 'LIVE_STREAM_INTERRUPTED'));
    const writing = (async () => {
      for (const c of chunks) await live.writer.write(c);
      await live.writer.close();
    })().catch(() => {});
    await Promise.all([eof, body, writing]);
    await Promise.all(sw.life);
    assert.equal(sw.count, 0);
  });
}

function raw(sw, options, event) {
  const channel = new MessageChannel(), events = [], waiters = [];
  const data = { type, version, id: id(), size: 1, fileName: 'file', readable: new ReadableStream(), ...options };
  channel.port1.onmessage = ({ data }) => { if (waiters.length) waiters.shift()(data); else events.push(data); };
  const next = () => events.length ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve));
  sw.register(data, channel.port2, event);
  return { id: data.id, next, cancel() { channel.port1.postMessage(packet(data.id, 'cancelled')); },
    close() { channel.port1.close(); } };
}

test('HEAD, speculative or partial requests, malformed paths, duplicate registration and replay never consume twice', { timeout: 3000 }, async () => {
  const sw = makeSw(), fileId = id(), url = base + fileId;
  const input = new ReadableStream({ start(controller) { controller.enqueue(bytes(7)); controller.close(); } });
  const reg = raw(sw, { id: fileId, readable: input });
  assert.deepEqual(await reg.next(), packet(fileId, 'registered'));
  const duplicates = async () => {
    let dropped = false;
    const dup = raw(sw, { id: fileId, readable: new ReadableStream({ cancel() { dropped = true; } }) });
    assert.deepEqual(await dup.next(), packet(fileId, 'failed'));
    assert.equal(dropped, true); dup.close();
  };
  await duplicates();
  for (const method of ['POST', 'HEAD', 'OPTIONS']) assert.equal(sw.fetch(url, { method }).status, 405);
  const partial = sw.fetch(url, { headers: { Range: 'bytes=0-0' } });
  assert.equal(partial.status, 416);
  assert.equal(partial.headers.get('Content-Range'), 'bytes */1');
  assert.equal(sw.fetch(url, { headers: { 'Sec-Purpose': 'prefetch;prerender' } }).status, 404);
  assert.equal(sw.fetch(url + '?do-not-consume').status, 404);
  assert.equal(sw.fetch(base + 'nested/' + fileId).status, 404);
  assert.equal(sw.fetch(base + 'unknown').status, 404);
  assert.equal(sw.fetch(base + id()).status, 404);
  assert.equal(sw.fetch('https://other.test' + url), undefined);
  const res = sw.fetch(url);
  assert.deepEqual(await reg.next(), packet(fileId, 'started'));
  assert.equal(sw.fetch(url).status, 404);
  await duplicates();
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes(7));
  assert.deepEqual(await reg.next(), packet(fileId, 'done'));
  assert.equal(sw.count, 0);
  assert.equal(sw.fetch(url).status, 404);
  await duplicates(); // tombstone has no port, reader or file reference
  reg.close();
});

test('invalid packets/origins cancel their transferred stream, register no file and disclose no secrets', { timeout: 3000 }, async () => {
  for (const [opts, event] of [
    [{ version: 77 }], [{ type: 'other' }], [{ id: 'bad-id' }], [{ fileName: 23 }], [{ size: 0 }],
    [{ size: Number.MAX_SAFE_INTEGER + 1 }], [{}, { origin: 'https://other.test' }],
    [{}, { source: { url: 'https://other.test/file/secret' } }],
  ]) {
    const sw = makeSw();
    let cancelled = false;
    const session = raw(sw, { ...opts, readable: new ReadableStream({ cancel() { cancelled = true; } }) }, event);
    const rejected = await session.next();
    assert.equal(rejected.state, 'failed');
    assert.deepEqual(Object.keys(rejected).sort(), ['type', 'version', 'id', 'state'].sort());
    assert.equal(cancelled, true);
    assert.equal(sw.count, 0);
    assert.equal(sw.life.length, 0);
    session.close();
  }
  const sw = makeSw();
  let cancelled = false;
  sw.register({ type, version, id: id(), fileName: 'x', size: 1,
    readable: new ReadableStream({ cancel() { cancelled = true; } }) }, null);
  assert.equal(cancelled, true);
  assert.equal(sw.count, 0);
});

test('unclaimed registration expires, releases reader and settles lifetime without waiting on a dead producer', { timeout: 3000 }, async () => {
  const sw = makeSw();
  const input = new ReadableStream({ cancel() { return new Promise(() => {}); } });
  const reg = raw(sw, { readable: input });
  assert.equal((await reg.next()).state, 'registered');
  assert.equal(input.locked, true);
  assert.equal(sw.timer.fire(15000), 1);
  assert.equal((await reg.next()).state, 'failed');
  await Promise.all(sw.life);
  assert.equal(input.locked, false);
  assert.equal(sw.count, 0);
  assert.equal(sw.fetch(base + reg.id).status, 404);
  reg.close();
});

test('observable peer port death and read exceptions cannot report successful delivery', { timeout: 3000 }, async () => {
  const mock = mockPort(), page = makePage(null, { workerPost: mock.workerPost, append() {} });
  const opening = page.api.open({ size: 4 });
  await mock.ready.promise; mock.post('registered'); await page.mounted.promise; mock.post('started');
  const live = await opening;
  mock.close();
  await assert.rejects(live.done, fails(true, 'LIVE_STREAM_INTERRUPTED'));
  assert.equal(page.frames[0].removed, true);
  const sw = makeSw();
  const input = new ReadableStream({ pull() { throw new Error('source failure'); } });
  const reg = raw(sw, { readable: input });
  assert.equal((await reg.next()).state, 'registered');
  const res = sw.fetch(base + reg.id);
  assert.equal((await reg.next()).state, 'started');
  await assert.rejects(res.arrayBuffer());
  assert.equal((await reg.next()).state, 'failed');
  assert.equal(input.locked, false);
  reg.close();
});

test('transferred byte subviews do not clone or expose the entire backing physical part', { timeout: 3000 }, async () => {
  const mock = mockPort(), p = makePage(null, { workerPost: mock.workerPost, append() {} });
  const opening = p.api.open({ size: 3 });
  await mock.ready.promise;
  mock.post('registered'); await p.mounted.promise; mock.post('started');
  const live = await opening;
  const large = new Uint8Array(2048).fill(99);
  large.set([45, 72, 18], 1024);
  const reader = mock.stream.getReader();
  const pending = reader.read();
  await live.writer.write(large.subarray(1024, 1027));
  const { value } = await pending;
  assert.deepEqual(value, bytes(45, 72, 18));
  assert.equal(value.buffer.byteLength, 3);
  const closing = reader.read();
  await live.writer.close();
  assert.equal((await closing).done, true);
  mock.post('done');
  await live.done;
  reader.releaseLock(); mock.close();
});

test('worker independently rejects a non-byte producer bypassing the page validator', { timeout: 3000 }, async () => {
  const sw = makeSw(), stream = new ReadableStream({ start(c) { c.enqueue('bad'); c.close(); } });
  const reg = raw(sw, { readable: stream });
  assert.equal((await reg.next()).state, 'registered');
  const res = sw.fetch(base + reg.id);
  assert.equal((await reg.next()).state, 'started');
  await assert.rejects(res.arrayBuffer());
  assert.equal((await reg.next()).state, 'failed');
  assert.equal(sw.count, 0);
  reg.close();
});
