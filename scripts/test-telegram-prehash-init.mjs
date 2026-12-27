import { readUploadAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import uploadEngine from '../assets/js/upload-engine.js';

const source = readUploadAppSource();
const MiB = 1024 ** 2;
const planned = 8 * MiB;
const sha = ({ start, end }) => createHash('sha256').update(`${start}:${end}`).digest('hex');

function setup({ read, chunkSize = planned, mode = 'telegram', resume = false, plan = {},
  handoff = false, expectedFirstTicket = 'fixture-ticket', clock = performance } = {}) {
  const init = Promise.withResolvers();
  const events = [];
  const file = {
    name: 'fixture.bin', size: 12 * MiB, type: 'application/octet-stream',
    slice(start, end) { return { start, end: Math.min(this.size, end), size: Math.min(this.size, end) - start }; },
  };
  let methods;
  const window = Object.assign(new EventTarget(), { KVaultUploadEngine: uploadEngine, location: { search: '' } });
  runInNewContext(source, {
    window, navigator: { onLine: true }, document: { hidden: false }, Date, URLSearchParams,
    performance: clock, crypto, AbortController, DOMException, FormData, TypeError, Error,
    setInterval, clearInterval, setTimeout, clearTimeout, requestAnimationFrame: callback => callback(),
    KVault: { errorMessage: (_, text) => text },
    Vue: { reactive: value => value, markRaw: value => value,
      createApp(options) { methods = options.methods; return { mount() {} }; } },
    async fetch(url, options) {
      const phase = url.split('/').at(-1);
      const payload = JSON.parse(options.body);
      events.push({ phase, payload });
      if (phase === 'init') {
        await init.promise;
        return Response.json({ uploadId: 'fixture-upload', storageMode: mode, chunkSize, totalChunks: 2, uploadedChunks: [], ...plan });
      }
      if (phase === 'prepare') return Response.json({ state: 'send', ticket: 'fixture-ticket', validForMs: 15000 });
      assert.equal(phase, 'complete');
      return Response.json({ src: '/file/fixture' });
    },
  });
  const app = Object.assign({}, methods, {
    baseURL: 'https://vault.test', folderPath: '', uploadingFiles: [], uploadedFiles: [], uploadConfig: {}, getUploadLimit: () => ({ supportsChunkUpload: true, directThreshold: planned }),
    uploadEpoch: 0, concurrencyForPool: () => 1, resolveChunkSizeForMode: () => planned,
    buildShareOptions: () => null, readResumeState: () => null, writeResumeState() {}, clearResumeState() {},
    applyShareResult() {}, addToHistory() {}, submitThumbnail() {},
    hashFileBlob(blob) {
      events.push({ phase: 'hash', blob });
      return read?.(blob) ?? sha(blob);
    },
    async xhrUpload(url, blob, _progress, _timeout, _item, _type, digest, ticket, headers) {
      const index = Number(new URL(url).searchParams.get('chunkIndex'));
      const next = headers?.['X-Telegram-Next-Part'];
      events.push({ phase: 'send', index, ticket, next, attemptId: headers?.['X-Telegram-Upload-Attempt'] });
      assert.equal(digest, sha(blob));
      if (mode === 'telegram') assert.equal(ticket, index === 0 ? expectedFirstTicket : 'fixture-ticket');
      const nextPermit = handoff && index === 0 && next === sha(file.slice(planned, file.size))
        ? { chunkIndex: 1, ticket: 'fixture-ticket', validForMs: 15000 } : undefined;
      return { success: true, partNumber: index + 1, etag: 'fixture-' + index, sha256: digest, nextPermit };
    },
  });
  const item = app.createUploadTask(file, mode);
  item.fileId = 'sha256-sample-v1-fixture';
  if (resume) Object.assign(item, { uploadId: 'fixture-upload', chunkSize: planned });
  app.uploadingFiles.push(item);
  return {
    init, events, item, start: () => app.uploadOne(item, item.runToken),
    firstReads: () => events.filter(e => e.phase === 'hash' && e.blob.start === 0).map(e => e.blob.end),
    firstPermit: () => events.find(e => e.phase === 'prepare')?.payload,
  };
}

const firstPermit = { chunkIndex: 0, ticket: 'init-ticket', validForMs: 15000 };

test('Telegram counts a paced first permit wait from receipt, not init dispatch',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_800_000_000_000});
  const r=setup({plan:{resumed:false,firstPermit:{...firstPermit,waitMs:800}},
    clock:{now:()=>Date.now()},expectedFirstTicket:firstPermit.ticket,handoff:true});
  const work=r.start();
  await flush();
  assert.equal(r.events[0].payload.pacedFirstPermit,true);
  t.mock.timers.tick(1100);
  r.init.resolve();
  await flush();
  t.mock.timers.tick(799);
  await flush();
  assert.deepEqual(r.events.map(e=>e.phase),['init','hash','hash']);
  t.mock.timers.tick(1);
  await work;
  assert.deepEqual(r.events.map(e=>e.phase),['init','hash','hash','send','send','complete']);
});

test('Telegram overlaps both digests with init and skips the second prepare on handoff', async () => {
  const r = setup({ plan: { resumed: false, firstPermit }, expectedFirstTicket: firstPermit.ticket, handoff: true });
  const work = r.start();
  await flush();
  r.init.resolve();
  await work;
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash', 'hash', 'send', 'send', 'complete']);
  assert.equal(r.events[3].next, sha({ start: planned, end: 12 * MiB }));
  assert.deepEqual(r.events.at(-1).payload.partChecksums, [sha({ start: 0, end: planned }), r.events[3].next]);
});

test('Telegram starts the first send without waiting for a slow second digest and retries a failed pre-read', async () => {
  const gate = Promise.withResolvers();
  let secondReads = 0;
  const r = setup({ plan: { resumed: false, firstPermit }, expectedFirstTicket: firstPermit.ticket,
    read: blob => blob.start === planned && ++secondReads === 1 ? gate.promise : undefined });
  const work = r.start();
  await flush();
  assert.equal(secondReads, 1);
  r.init.resolve();
  await flush();
  assert.deepEqual(r.events.filter(e => e.phase === 'send').map(e => e.index), [0]);
  assert.equal(r.events.find(e => e.phase === 'send').next, undefined);
  gate.reject(new Error('temporary second digest failure'));
  await work;
  assert.equal(secondReads, 2);
  assert.equal(r.firstPermit().sha256, sha({ start: planned, end: 12 * MiB }));
});

test('fresh Telegram first permit saves one control request and still waits for the digest', async () => {
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined,
    plan: { resumed: false, firstPermit }, expectedFirstTicket: firstPermit.ticket });
  const work = r.start();
  r.init.resolve();
  await flush();
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
  gate.resolve(sha({ start: 0, end: planned }));
  await work;
  const send = r.events.find(e => e.phase === 'send');
  assert.equal(send.ticket, firstPermit.ticket);
  assert.match(r.events[0].payload.firstAttemptId, /^[a-f0-9-]{36}$/i);
  assert.equal(send.attemptId, r.events[0].payload.firstAttemptId);
  assert.deepEqual(r.events.filter(e => e.phase === 'prepare').map(e => e.payload.chunkIndex), [1]);
  assert.deepEqual(r.firstReads(), [planned]);
});

for (const [reason, plan] of Object.entries({
  resume: { resumed: true, firstPermit },
  expiry: { resumed: false, firstPermit: { ...firstPermit, validForMs: 900 } },
  mismatch: { resumed: false, firstPermit: { ...firstPermit, chunkIndex: 1 } },
})) {
  test(`Telegram falls back to prepare on first permit ${reason}`, async () => {
    const r = setup({ plan });
    r.init.resolve();
    await r.start();
    assert.equal(r.firstPermit().chunkIndex, 0);
  });
}

test('Telegram first permit ages while the initial digest is pending', async () => {
  let now = 0;
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined,
    plan: { resumed: false, firstPermit }, clock: { now: () => now } });
  r.init.resolve();
  const work = r.start();
  await flush();
  now += 15000;
  gate.resolve(sha({ start: 0, end: planned }));
  await work;
  assert.equal(r.firstPermit().chunkIndex, 0);
});

test('fresh Telegram first digest overlaps init without opening a permit or upload early', async () => {
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined });
  const work = r.start();
  await flush();
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
  gate.resolve(sha({ start: 0, end: planned }));
  await flush();
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash', 'hash']);
  assert.equal(r.events[2].blob.start, planned);
  r.init.resolve();
  await work;
  assert.deepEqual(r.firstReads(), [planned]);
  assert.equal(r.firstPermit().sha256, sha({ start: 0, end: planned }));
  assert.deepEqual(r.events.filter(e => e.phase === 'send').map(e => e.index), [0, 1]);
});

test('Telegram discards the speculative digest if init changes the accepted size', async () => {
  const r = setup({ chunkSize: 6 * MiB, plan: { resumed: false, firstPermit } });
  const work = r.start();
  await flush();
  assert.deepEqual(r.firstReads(), [planned]);
  r.init.resolve();
  await work;
  assert.deepEqual(r.firstReads(), [planned, 6 * MiB]);
  assert.equal(r.firstPermit().sha256, sha({ start: 0, end: 6 * MiB }));
});

test('a rejected init-time digest is retried as the required first digest', async () => {
  const gate = Promise.withResolvers();
  let first = true;
  const r = setup({ read: (blob) => {
    if (first && blob.start === 0) { first = false; return gate.promise; }
  } });
  const work = r.start();
  await flush();
  r.init.resolve();
  await flush();
  assert.equal(r.firstPermit(), undefined);
  gate.reject(new Error('synthetic speculative read error'));
  await work;
  assert.deepEqual(r.firstReads(), [planned, planned]);
  assert.equal(r.firstPermit().sha256, sha({ start: 0, end: planned }));
});

for (const options of [{ resume: true }, { mode: 'r2' }]) {
  test(`${options.resume ? 'resumed Telegram' : 'fresh R2'} does not read the first part before init`, async () => {
    const r = setup(options);
    const work = r.start();
    await flush();
    assert.deepEqual(r.events.map(e => e.phase), ['init']);
    assert.equal(r.events[0].payload.firstAttemptId, undefined);
    r.init.resolve();
    await work;
    assert.deepEqual(r.firstReads(), [planned]);
  });
}

test('cancelling a fresh Telegram upload during init never spends a permit', async () => {
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined, plan: { resumed: false, firstPermit } });
  const finished = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  assert.deepEqual(r.firstReads(), [planned]);
  r.item.cancelRequested = true;
  gate.resolve(sha({ start: 0, end: planned }));
  r.init.resolve();
  await finished;
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
});
