import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import uploadEngine from '../assets/js/upload-engine.js';

const source = readFileSync(new URL('../assets/js/index.js', import.meta.url), 'utf8');
const MiB = 1024 ** 2;
const planned = 8 * MiB;
const sha = ({ start, end }) => createHash('sha256').update(`${start}:${end}`).digest('hex');

function setup({ read, chunkSize = planned, mode = 'telegram', resume = false } = {}) {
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
    performance, crypto, AbortController, DOMException, FormData, TypeError, Error,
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
        return Response.json({ uploadId: 'fixture-upload', storageMode: mode, chunkSize, totalChunks: 2, uploadedChunks: [] });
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
    async xhrUpload(url, blob, _progress, _timeout, _item, _type, digest, ticket) {
      const index = Number(new URL(url).searchParams.get('chunkIndex'));
      events.push({ phase: 'send', index });
      assert.equal(digest, sha(blob));
      if (mode === 'telegram') assert.equal(ticket, 'fixture-ticket');
      return { success: true, partNumber: index + 1, etag: 'fixture-' + index, sha256: digest };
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

test('fresh Telegram first digest overlaps init without opening a permit or upload early', async () => {
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined });
  const work = r.start();
  await flush();
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
  gate.resolve(sha({ start: 0, end: planned }));
  await flush();
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
  r.init.resolve();
  await work;
  assert.deepEqual(r.firstReads(), [planned]);
  assert.equal(r.firstPermit().sha256, sha({ start: 0, end: planned }));
  assert.deepEqual(r.events.filter(e => e.phase === 'send').map(e => e.index), [0, 1]);
});

test('Telegram discards the speculative digest if init changes the accepted size', async () => {
  const r = setup({ chunkSize: 6 * MiB });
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
    r.init.resolve();
    await work;
    assert.deepEqual(r.firstReads(), [planned]);
  });
}

test('cancelling a fresh Telegram upload during init never spends a permit', async () => {
  const gate = Promise.withResolvers();
  const r = setup({ read: blob => blob.start === 0 ? gate.promise : undefined });
  const finished = assert.rejects(r.start(), /__ABORTED__/);
  await flush();
  assert.deepEqual(r.firstReads(), [planned]);
  r.item.cancelRequested = true;
  gate.resolve(sha({ start: 0, end: planned }));
  r.init.resolve();
  await finished;
  assert.deepEqual(r.events.map(e => e.phase), ['init', 'hash']);
});
