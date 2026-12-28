// Real Chromium attachment + disk hash. The only upstream is this loopback Range fixture.
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { onRequest, telegramDownloadPage } from '../functions/file/[[path]].js';
import { registerFileRecord } from '../functions/utils/file-record.js';
import { makeMigratedEnv } from './test-utils.mjs';

const MiB = 2 ** 20, block = Buffer.alloc(64 * 1024), key = Buffer.alloc(16);
// Fixed independent SHA-256 vectors: OpenSSL aes-128-ctr of N zero bytes, key=IV=0 (see docs).
const small = { size: 8 * MiB + 37, part: MiB, sha: 'cebe352d64a3dd7d23f0dbb42bcb03a4e14315d94e9e23af35a64ec097f41360' };
const full = [small,
  { size: 256 * MiB, part: 18 * MiB, sha: '87ce2d77e0b6dd1326c473b66de288b27003c21c03a110cdb31323491ab28f44' },
  { size: 2048 * MiB, part: 18 * MiB, sha: '4307f3021c3663d132ea979a1cbe701feadb62c92a83d573c311954fa5a01daa' },
];
const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const etag = '"fixture-aes-ctr-v1"', name = '分片验收-云盘.bin';
const comparison = process.argv.includes('--compare-opfs');
const paired = { size: 256 * MiB + 37, part: 18 * MiB, sha: '3fbbf1f480cf9ed2c847bde15c58e95b10b9d7a8f25d7728b636036dd5b8b52d' };
const extended = process.argv.includes('--full') || process.env.KVAULT_LIVE_ACCEPTANCE === 'full';
const enabled = process.argv.includes('--run') || comparison || extended || !!(process.env.KVAULT_FIRST_PAINT_BROWSER || process.env.KVAULT_LIVE_BROWSER);

async function deadline(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}

async function diskSha(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function serveAsset(path, res) {
  if (!/^\/assets\/[a-z\d_./-]+$/i.test(path) || path.includes('..')) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(join(assets, path.slice('/assets/'.length)));
    res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(data);
  } catch { res.writeHead(404).end(); }
}

function fixture(vector, mode) {
  const { size, part } = vector;
  const lengths = [];
  // Include a genuinely unequal interior part, not only a short tail. Keep boundaries AES aligned.
  for (let left = size; left > 0;) {
    const length = Math.min(left, lengths.length === 1 ? part / 2 : part);
    lengths.push(length); left -= length;
  }
  let pos = 0;
  const indices = new Map(lengths.map((length, index) => { const start = pos; pos += length; return [start, index]; }));
  const headers = { 'Accept-Ranges': 'bytes', ETag: etag, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
    'X-KVault-Storage': 'telegram-chunked', 'X-KVault-Chunk-Lengths': lengths.join(','), 'X-KVault-Max-Chunk-Span': '1' };
  const gate = Promise.withResolvers(), held = Promise.withResolvers(), abortedIdle = Promise.withResolvers();
  const pairedRun = mode === 'opfs-baseline' || mode === 'live-baseline';
  const complete = pairedRun || mode === 'complete' || mode === 'slow-writer';
  const seen = { attempts: new Map(), requests: 0, aborted: 0, active: 0, heads: 0, lastSent: false, errors: [] };
  async function serve(req, res) {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path !== '/file/synthetic') return serveAsset(path, res);
    if (req.method === 'HEAD') { seen.heads++; res.writeHead(200, { ...headers, 'Content-Length': size }).end(); return; }
    if (req.method === 'GET' && !req.headers.range && req.headers['sec-fetch-dest'] === 'document') {
      const page = telegramDownloadPage(name, size, { telegramLiveEnabled: true });
      res.writeHead(page.status, Object.fromEntries(page.headers)).end(await page.text()); return;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : -1, end = range ? Number(range[2]) : -1;
    const index = indices.get(start), length = lengths[index];
    assert.ok(req.method === 'GET' && index != null && end === start + length - 1 && req.headers['if-range'] === etag,
      'expected one exact physical Range with strong If-Range, not a full/native download');
    const attempt = (seen.attempts.get(index) || 0) + 1;
    seen.attempts.set(index, attempt); seen.requests++; seen.active++;
    const ac = new AbortController();
    res.once('close', () => {
      seen.active--; if (!res.writableFinished) seen.aborted++; ac.abort();
      if (!seen.active && seen.aborted) abortedIdle.resolve();
    });
    if ((complete && !pairedRun && index === lengths.length - 1) || (!complete && index >= 2)) {
      // A real browser download event must arrive before these bytes are allowed to exist on the wire.
      // Wait until both admitted requests reached the server before asking the native manager to cancel:
      // a request already dispatched by the page can otherwise arrive after the cancellation timestamp.
      if (!['cancel', 'page-close'].includes(mode) || (seen.attempts.has(2) && seen.attempts.has(3))) held.resolve();
      await gate.promise; if (res.destroyed) return;
    }
    if (mode === 'changed' && index >= 2) { res.writeHead(412, { 'Cache-Control': 'no-store' }).end(); return; }
    const short = mode === 'complete' && index === 0 && attempt === 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, ...(short ? {} : { 'Content-Length': length }) });
    const iv = Buffer.alloc(16); iv.writeBigUInt64BE(BigInt(start / 16), 8);
    const cipher = createCipheriv('aes-128-ctr', key, iv);
    const limit = short ? block.length : length;
    for (let n = 0; n < limit && !res.destroyed; n += block.length) {
      const data = cipher.update(block.subarray(0, Math.min(block.length, limit - n)));
      if (!res.write(data)) await once(res, 'drain', { signal: ac.signal });
    }
    if (!res.destroyed) { if (index === lengths.length - 1) seen.lastSent = true; res.end(); }
  }
  const server = createServer((req, res) => serve(req, res).catch(error => {
    if (!res.destroyed && error.name !== 'AbortError') { seen.errors.push(String(error)); res.destroy(); }
  }));
  return { server, seen, lengths, gate, held, abortedIdle, complete, pairedRun };
}

// Observe the real scheduler without replacing its network, writer, worker or download manager.
async function observePage(page, slow) {
  await page.evaluate(slow => {
    const obs = window.__liveAcceptance = { outcome: null, samples: 0, peak: 0, violations: [], picker: 0, opfsCreates: 0 };
    // A controllable *write promise* simulates downstream backpressure in this one case.
    // Data still travels through the real transferred stream, Worker and browser manager.
    if (slow) {
      const live = window.KVaultTelegramLiveSession, gate = new Promise(resolve => { window.__releaseWrite = resolve; });
      window.KVaultTelegramLiveSession = { ...live, async open(...args) {
        const s = await live.open(...args), writer = s.writer;
        return { ...s, writer: {
          async write(bytes) { obs.stalled = true; await gate; return writer.write(bytes); },
          close: () => writer.close(), abort: reason => writer.abort(reason),
        } };
      } };
    }
    const prototype = window.FileSystemDirectoryHandle?.prototype;
    if (prototype) {
      const original = prototype.getFileHandle;
      prototype.getFileHandle = function (key, opts) { if (opts?.create) obs.opfsCreates++; return original.call(this, key, opts); };
    }
    // A dedicated writer closes a sync handle outside the page. Inspect the
    // actual File after its close acknowledgement, before attachment cleanup.
    if (window.Worker) {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...args) {
        if (message?.type === 'open' && message.handle?.getFile) {
          const handle = message.handle;
          this.addEventListener('message', async ({ data }) => {
            if (data?.type !== 'close' || !data.ok) return;
            obs.dedicatedWriter = true;
            obs.maxSpoolBytes = Math.max(obs.maxSpoolBytes || 0, (await handle.getFile()).size);
          }, { capture: true });
        }
        return post.call(this, message, ...args);
      };
    }
    if (window.FileSystemFileHandle) {
      const original = FileSystemFileHandle.prototype.createWritable;
      FileSystemFileHandle.prototype.createWritable = async function (...args) {
        const handle = this, stream = await original.apply(this, args), close = stream.close.bind(stream);
        stream.close = async () => {
          await close(); obs.maxSpoolBytes = Math.max(obs.maxSpoolBytes || 0, (await handle.getFile()).size);
        };
        return stream;
      };
    }
    if (window.showSaveFilePicker) {
      const original = window.showSaveFilePicker;
      window.showSaveFilePicker = (...args) => { obs.picker++; return original(...args); };
    }
    const schedule = window.KVault.scheduleDownload;
    window.KVault.scheduleDownload = async function (options) {
      const progress = options.onProgress;
      const result = await schedule.call(this, { ...options, onProgress(update) {
        const m = update.metrics || {};
        const r = update.reservedBytes ?? m.reservedBytes, e = update.emittedBytes ?? m.emittedBytes,
          v = update.verifiedBytes ?? m.verifiedBytes;
        if (Number.isFinite(r)) { obs.samples++; obs.peak = Math.max(obs.peak, r); obs.verified = v; obs.emitted = e; }
        if ((e > v || v > options.size || r < 0 || r > 64 * 2 ** 20) && obs.violations.length < 3) obs.violations.push([r, e, v]);
        return progress?.(update);
      } });
      obs.outcome = { kind: result.kind, method: result.method, metrics: result.details?.metrics,
        message: result.message || result.feedback?.message }; return result;
    };
  }, slow);
}

async function opfs(page) {
  return page.evaluate(async () => {
    if (!navigator.storage?.getDirectory) return null;
    const scan = async dir => {
      let bytes = 0;
      for await (const entry of dir.values()) bytes += entry.kind === 'directory' ? await scan(entry) : (await entry.getFile()).size;
      return bytes;
    };
    return scan(await navigator.storage.getDirectory());
  });
}

// Linux proportional set size (PSS) across this Chromium instance, rather than a JS-heap or payload claim.
async function processMemory(context) {
  if (process.platform !== 'linux' || !context.browser()) return { snapshot: async () => null, summary: async () => null };
  const cdp = await context.browser().newBrowserCDPSession();
  let running = false, first = null, last = 0, max = 0, samples = 0, measuredPidsAtPeak = 0, listedPidsAtPeak = 0;
  async function sample() {
    if (running) return; running = true;
    try {
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      const kib = await Promise.all(processInfo.map(async ({ id }) => {
        try { return Number(/^Pss:\s+(\d+)/m.exec(await readFile(`/proc/${id}/smaps_rollup`, 'utf8'))?.[1]) || 0; } catch { return 0; }
      }));
      const total = kib.reduce((a, b) => a + b, 0);
      if (total) {
        first ??= total; last = total; samples++;
        if (total > max) { max = total; measuredPidsAtPeak = kib.filter(Boolean).length; listedPidsAtPeak = kib.length; }
      }
    } catch { /* Platform/process counters may not be available. */ } finally { running = false; }
  }
  await sample(); const timer = setInterval(sample, 500); timer.unref();
  return { async snapshot() { await sample(); return last ? Math.round(last / 1024) : null; },
    async summary() { clearInterval(timer); await sample(); await cdp.detach().catch(() => {});
    return samples ? { initialMiB: Math.round(first / 1024), finalMiB: Math.round(last / 1024), sampledPeakMiB: Math.round(max / 1024), measuredPidsAtPeak, listedPidsAtPeak, samples } : null; } };
}

async function runCase(chromium, vector, mode, t) {
  const { size, part } = vector, f = fixture(vector, mode), legacy = mode === 'opfs-baseline';
  // For a manual large run choose a disk-backed root; Chromium writes only its native download, not a saveAs copy.
  const root = await mkdtemp(join(process.env.KVAULT_LIVE_SCRATCH || ((extended || comparison) ? process.cwd() : tmpdir()), 'kvault-live-'));
  let context, memory, requestsWhileStalled, stalledPssMiB; const downloads = [], errors = [];
  try {
    const disk = await statfs(root); assert.ok(disk.bavail * disk.bsize > size * (legacy ? 2 : 1) + 128 * MiB, 'not enough scratch disk space');
    f.server.listen(0, '127.0.0.1'); await once(f.server, 'listening');
    const origin = `http://127.0.0.1:${f.server.address().port}`;
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      headless: true, acceptDownloads: true, downloadsPath: join(root, 'downloads'), executablePath: process.env.CHROME_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    const page = context.pages()[0] || await context.newPage();
    page.on('pageerror', e => errors.push(e.message)); page.on('download', d => downloads.push(d));
    await page.goto(origin + '/file/synthetic');
    const button = page.locator(legacy ? (await page.evaluate(() => !!window.showSaveFilePicker) ? '#download-browser-save' : '#download-start') : '#download-live'); await button.waitFor({ state: 'visible', timeout: 15_000 });
    await observePage(page, mode === 'slow-writer'); const before = await opfs(page); memory = await processMemory(context);
    assert.equal(f.seen.requests, 0, 'landing/feature detection must not start any Range');
    const started = performance.now(), first = page.waitForEvent('download', { timeout: 35_000 });
    first.catch(() => {}); // A failed stall assertion can close the page before the download event.
    await button.click();
    if (mode === 'slow-writer') {
      await page.waitForFunction(sum => {
        const o = window.__liveAcceptance; return o.stalled && !o.emitted && o.verified === sum;
      }, f.lengths[0] + f.lengths[1], { timeout: 12_000 });
      requestsWhileStalled = f.seen.requests; stalledPssMiB = await memory.snapshot();
      assert.deepEqual([...f.seen.attempts.keys()].sort(), [0, 1], 'no request beyond the stalled head window');
      await page.evaluate(() => window.__releaseWrite());
    }
    const download = await first.catch(async e => { throw new Error(`${e.message}; ${await page.locator('#download-status').textContent()}; ${errors.join('; ')}`); });
    const attachmentMs = Math.round(performance.now() - started), lastSentAtAttachment = f.seen.lastSent;
    const atAttachment = await opfs(page); assert.equal(download.suggestedFilename(), name);
    if (!f.pairedRun) assert.equal(lastSentAtAttachment, false);
    if (!f.complete) await deadline(f.held.promise, 12_000, 'no in-flight Range to interrupt');
    const atCancel = f.seen.requests;
    if (mode === 'page-close') {
      // Keep the browser (and its independent download manager) open after the source tab leaves.
      await context.newPage(); await page.close();
      assert.ok(await deadline(download.failure(), 10_000, 'closing source tab left the attachment pending'));
      await deadline(f.abortedIdle.promise, 8000, 'closing source tab did not abort its Ranges');
      assert.equal(downloads.length, 1); assert.equal(f.seen.requests, atCancel);
      t.diagnostic(JSON.stringify({ mode, downloads: downloads.length, pendingRangeAborts: f.seen.aborted, newRangesAfterClose: 0 })); return;
    }
    if (mode === 'cancel') await download.cancel();
    // For cancellation keep the Range in-flight until the application observes the consumer stopping.
    if (mode !== 'cancel') f.gate.resolve();
    await page.waitForFunction(() => window.__liveAcceptance.outcome !== null, null, { timeout: size > 512 * MiB ? 300_000 : 45_000 });
    const endedMs = Math.round(performance.now() - started);
    const obs = await page.evaluate(() => window.__liveAcceptance);
    const browser = context.browser()?.version() || await page.evaluate(() => navigator.userAgent);
    assert.ok(f.seen.heads >= 1); assert.equal(obs.picker, 0);
    if (legacy) { assert.ok(obs.opfsCreates > 0); assert.equal(obs.maxSpoolBytes, size); }
    else { assert.equal(obs.opfsCreates, 0); assert.equal(atAttachment, before); assert.equal(await opfs(page), before); }
    assert.deepEqual(f.seen.errors, []); assert.deepEqual(errors, []); assert.deepEqual(obs.violations, []); assert.equal(downloads.length, 1);
    const report = { browser, mode, bytes: size, partBytes: part, attachmentMs, appEndMs: endedMs, downloads: downloads.length,
      outcome: obs.outcome.kind, method: obs.outcome.method, opfsBefore: before, opfsAtAttachment: atAttachment, opfsAfter: await opfs(page),
      rangeRequests: f.seen.requests, firstAttempts: f.seen.attempts.get(0), lastSentAtAttachment,
      dedicatedWriter: !!obs.dedicatedWriter, maxSpoolBytes: obs.maxSpoolBytes || 0 };
    if (f.complete) {
      const retry = mode === 'complete' ? 1 : 0;
      assert.equal(obs.outcome.kind, legacy ? 'saved' : 'handed-off');
      const m = obs.outcome.metrics;
      if (!legacy) {
        assert.equal(obs.outcome.method, 'telegram-live'); assert.equal(m.emittedBytes, size); assert.equal(m.verifiedBytes, size); assert.equal(m.reservedBytes, 0);
        assert.ok(m.peakReservedBytes > 0 && m.peakReservedBytes <= Math.min(64 * MiB, 2 * part));
        assert.ok(m.peakSlots >= 1 && m.peakSlots <= 2); assert.ok(obs.samples > 0); assert.ok(obs.peak <= m.peakReservedBytes);
      }
      assert.equal(f.seen.attempts.size, f.lengths.length); assert.equal(f.seen.attempts.get(0), 1 + retry);
      assert.equal(f.seen.requests, f.lengths.length + retry, 'only the incomplete first physical part may be retried');
      assert.equal(m.receivedBytes, size + retry * block.length); assert.equal(await download.failure(), null);
      const path = await download.path(); assert.equal((await stat(path)).size, size);
      report.diskEndMs = Math.round(performance.now() - started);
      report.chromiumPss = await memory.summary(); memory = null;
      report.sha256 = await diskSha(path); assert.equal(report.sha256, vector.sha);
      Object.assign(report, { peakReservedBytes: m.peakReservedBytes, peakSlots: m.peakSlots, firstEmittedMs: m.firstEmittedMs, firstByteMs: m.firstByteMs, retries: m.retries, receivedBytes: m.receivedBytes, requestsWhileStalled, stalledPssMiB });
    } else {
      assert.ok(await download.failure(), 'interrupted native attachment must not complete');
      assert.equal(obs.outcome.kind, mode === 'cancel' ? 'cancelled' : 'interrupted');
      if (mode === 'cancel') {
        await deadline(f.abortedIdle.promise, 8000, 'in-flight Range not aborted');
        assert.equal(f.seen.requests, atCancel); assert.equal(f.seen.active, 0); assert.ok(f.seen.aborted > 0);
        Object.assign(report, { pendingRangeAborts: f.seen.aborted, newRangesAfterCancel: f.seen.requests - atCancel });
      }
    }
    if (memory) { report.chromiumPss = await memory.summary(); memory = null; }
    t.diagnostic(JSON.stringify(report));
  } finally {
    f.gate.resolve();
    try { await memory?.summary().catch(() => {}); await context?.close(); }
    finally {
      if (f.server.listening) { f.server.closeAllConnections(); await new Promise(resolve => f.server.close(resolve)); }
      await rm(root, { recursive: true, force: true });
    }
  }
}

test('ordinary automatic link: explicit public navigation saves once, without starting on the original landing or refresh',
  { skip: !enabled || comparison, timeout: 45_000 }, async t => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:LOCAL_TEST' };
    t.after(() => env._db.close());
    const id = 'telegram:auto-link.bin', fileName = '链接验证.bin';
    const data = [Buffer.alloc(18 * MiB, 42), Buffer.alloc(37, 7)], big = 'telegram:picker.bin';
    const movie = 'telegram:auto-movie.mp4', movieName = '短片.mp4';
    const movieSize = 81 * MiB + 15 * block.length;
    const movieParts = Array.from({ length: 5 }, (_, i) => Buffer.alloc(Math.min(18 * MiB, movieSize - i * 18 * MiB), i + 93));
    const hash = chunks => { const h = createHash('sha256'); for (const chunk of chunks) h.update(chunk); return h.digest('hex'); };
    await registerFileRecord(env, id, { storageType: 'telegram', telegramChunked: true, fileName,
      fileSize: 18 * MiB + 37, telegramChunks: data.map((part, i) => ({ i, size: part.length, fileId: 'auto-' + i })) });
    await registerFileRecord(env, movie, { storageType: 'telegram', telegramChunked: true, fileName: movieName,
      fileSize: movieSize, telegramChunks: movieParts.map((part, i) => ({ i, size: part.length, fileId: 'movie-' + i })) });
    // Metadata only: a picker needs a fresh gesture and must not fetch the large contents first.
    await registerFileRecord(env, big, { storageType: 'telegram', telegramChunked: true, fileName,
      fileSize: 270 * MiB, telegramChunks: Array.from({ length: 15 }, (_, i) => ({ i, size: 18 * MiB, fileId: 'picker-' + i })) });
    const parts = [], errors = [], downloads = [], navigations = [];
    const gate = Promise.withResolvers(), movieStarted = Promise.withResolvers();
    t.after(gate.resolve);
    t.mock.method(globalThis, 'fetch', async input => {
      const url = new URL(input);
      if (url.pathname.endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: url.searchParams.get('file_id') } });
      const part = url.pathname.split('/').at(-1);
      parts.push(part);
      const i = Number(part.split('-').at(-1));
      const selected = part.startsWith('movie-') ? movieParts[i] : data[i];
      if (part.startsWith('movie-')) { movieStarted.resolve(); await gate.promise; }
      assert.ok(selected, 'no unsolicited large-file data request');
      return new Response(selected, { headers: { 'Content-Length': selected.length } });
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/script-navigation') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><script>location.replace("/file/' + encodeURIComponent(movie) + '?autodownload=1")</script>');
        return;
      }
      if (!url.pathname.startsWith('/file/')) return serveAsset(url.pathname, res);
      if (req.headers['sec-fetch-dest'] === 'document') navigations.push([url.search, req.headers['sec-fetch-user']]);
      try {
        const response = await onRequest({ env, request: new Request(url, { method: req.method, headers: req.headers }),
          params: { path: decodeURIComponent(url.pathname.slice('/file/'.length)) } });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) await pipeline(response.body, res); else res.end();
      } catch (e) { errors.push(String(e)); res.destroy(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
    page.on('download', d => downloads.push(d)); page.on('pageerror', e => errors.push(e.message));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const base = origin + '/file/' + encodeURIComponent(id);
    const explicitMovie = origin + '/file/' + encodeURIComponent(movie) + '?autodownload=1';
    // The original page remains unchanged; it must not fetch any bytes on its own.
    await page.goto(base);
    assert.equal(await page.locator('#download-auto-copy').count(), 1);
    assert.equal(await page.locator('#download-progress').count(), 1);
    assert.deepEqual(parts, []);
    // Force the ordinary clipboard-denied path, then really follow the resulting link.
    await page.evaluate(() => { window.KVault.copy = async url => { window.__copied = url; return false; }; });
    await page.locator('#download-auto-copy').click();
    assert.equal(await page.evaluate(() => window.__copied), base + '?autodownload=1');
    assert.deepEqual(parts, []);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-auto-link').click()]);
    assert.equal(download.suggestedFilename(), fileName);
    assert.equal(await download.failure(), null);
    assert.equal(await diskSha(await download.path()), hash(data));
    assert.deepEqual(parts.toSorted(), ['auto-0', 'auto-1']);
    assert.equal(page.url(), base, 'consumed navigation intent cannot re-trigger on reload');
    assert.equal(await page.locator('[data-auto-page="true"]').count(), 1);
    assert.equal(await page.locator('#download-progress').count(), 0);
    assert.equal(await page.locator('#download-auto-copy').count(), 0);
    assert.match(await page.locator('#download-session-note').textContent(), /保持.*网页打开/);
    await page.reload();
    assert.equal(await page.locator('[data-direct-download]').getAttribute('data-state'), 'idle');
    assert.deepEqual(parts.toSorted(), ['auto-0', 'auto-1']);

    // Navigating via script is not an explicit user gesture; no automatic transfer.
    await page.goto(origin + '/script-navigation');
    await page.waitForURL(explicitMovie);
    await page.locator('[data-direct-download][data-state="idle"]').waitFor();
    assert.deepEqual(navigations.at(-1), ['?autodownload=1', undefined]);
    assert.match(await page.locator('#download-status').textContent(), /点击.*下载/);
    assert.equal(await page.locator('#download-start').isEnabled(), true);
    assert.equal(await page.locator('#download-progress').count(), 0);
    assert.deepEqual(parts.toSorted(), ['auto-0', 'auto-1']);

    // If a required script cannot load, the server-rendered page never looks like a stuck transfer.
    for (const asset of ['direct-download.js', 'download-engine.js']) {
      const blocked = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
      await blocked.route('**/assets/js/' + asset, route => route.abort());
      await blocked.goto(explicitMovie);
      assert.equal(await blocked.locator('#download-progress').count(), 0);
      assert.equal(await blocked.locator('#download-start').isVisible(), false);
      assert.match(await blocked.locator('#download-status').textContent(), /普通下载页/);
      assert.equal(await blocked.locator('#download-auto-manual').getAttribute('href'), '?');
      assert.equal(await blocked.locator('#download-auto-manual').isVisible(), true);
      assert.deepEqual(parts.toSorted(), ['auto-0', 'auto-1']);
      // Retry the now-available assets via the visible ordinary-page fallback. This is navigation,
      // not a download command, so even though the browser reports ?1 it must not fetch file bytes.
      await blocked.unroute('**/assets/js/' + asset);
      await blocked.locator('#download-auto-manual').click();
      await blocked.waitForURL(url => url.pathname === new URL(explicitMovie).pathname && !url.search);
      await blocked.locator('[data-direct-download][data-state="idle"]').waitFor();
      assert.equal(await blocked.locator('[data-auto-page]').count(), 0);
      assert.equal(await blocked.locator('#download-progress').count(), 1);
      assert.equal(await blocked.locator('#download-auto-copy').isVisible(), true);
      assert.equal(await blocked.locator('#download-start').isEnabled(), true);
      assert.deepEqual(parts.toSorted(), ['auto-0', 'auto-1']);
      await blocked.close();
    }

    // A direct foreground address navigation works without an extra button, also for the reported size.
    const direct = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Mobile Safari/537.36' });
    direct.on('download', d => downloads.push(d)); direct.on('pageerror', e => errors.push(e.message));
    const done = direct.waitForEvent('download');
    await direct.goto(explicitMovie);
    await deadline(movieStarted.promise, 6000, 'expected direct address navigation to start the ordinary engine');
    assert.deepEqual(navigations.at(-1), ['?autodownload=1', '?1']);
    assert.equal(await direct.locator('#file-name').textContent(), movieName);
    assert.match(await direct.locator('.download-file').textContent(), /81\.9 MB[\s\S]*MP4/);
    assert.equal(await direct.locator('#download-progress').count(), 0);
    assert.equal(await direct.locator('#download-auto-copy').count(), 0);
    assert.equal(await direct.locator('#download-start').isVisible(), false);
    assert.equal(await direct.locator('#download-cancel').isEnabled(), true);
    assert.equal(await direct.locator('#download-cancel').isVisible(), true);
    assert.equal(await direct.locator('#download-pause').isVisible(), false);
    assert.match(await direct.locator('#download-status').textContent(), /正在下载/);
    assert.equal(await direct.locator('#download-session-note').isVisible(), true);
    assert.equal(await direct.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    gate.resolve();
    const saved = await done;
    assert.equal(saved.suggestedFilename(), movieName);
    assert.equal(await saved.failure(), null);
    assert.equal(await diskSha(await saved.path()), hash(movieParts));
    assert.equal(parts.filter(part => part.startsWith('movie-')).length, 5);
    assert.equal(downloads.length, 2);
    assert.match(await direct.locator('#download-status').textContent(), /已接收|已请求|下载列表/);

    await page.goto(base.replace(encodeURIComponent(id), encodeURIComponent(big)) + '?autodownload=1');
    assert.equal(await page.evaluate(() => typeof window.showSaveFilePicker), 'function');
    assert.equal(await page.locator('[data-direct-download]').getAttribute('data-auto-start'), 'true');
    assert.match(await page.locator('#download-status').textContent(), /选择保存位置/);
    assert.equal(await page.locator('#download-start').isEnabled(), true);
    assert.equal(parts.length, 7, 'no large-file transfer before picker confirmation');
    assert.deepEqual(errors, []);
  });

test('Android landing: 81.9 MiB via a real HTTP attachment without Service Worker interception',
  { skip: !enabled || comparison, timeout: 60_000 }, async t => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: '12345:LOCAL_TEST',
      img_url: { async get(k) { return k === 'config:download' ? { telegramLiveEnabled: true } : null; } } };
    t.after(() => env._db.close());
    const fileSize = 81 * MiB + 15 * block.length, fileName = '分片演讲.mp4', id = 'telegram:android.mp4';
    const telegramChunks = Array.from({ length: 5 }, (_, i) => ({
      i, fileId: 'part-' + i, size: Math.min(18 * MiB, fileSize - i * 18 * MiB),
    }));
    await registerFileRecord(env, id, { storageType: 'telegram', telegramChunked: true, fileName, fileSize, telegramChunks });
    const parts = [];
    t.mock.method(globalThis, 'fetch', async input => {
      const url = new URL(input);
      if (url.pathname.endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: url.searchParams.get('file_id') } });
      const index = Number(url.pathname.split('part-').pop());
      let left = telegramChunks[index].size;
      parts.push(index);
      return new Response(new ReadableStream({ pull(controller) {
        controller.enqueue(Buffer.alloc(block.length, index));
        if ((left -= block.length) === 0) controller.close();
      } }), { headers: { 'Content-Length': String(left) } });
    });
    const requests = [], errors = [], downloads = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith('/file/')) return serveAsset(url.pathname, res);
      requests.push([req.method, url.searchParams.get('downloadMode')]);
      try {
        const request = new Request(url, { method: req.method, headers: req.headers });
        const response = await onRequest({ env, request, params: { path: id } });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) await pipeline(response.body, res);
        else res.end();
      } catch (error) { errors.push(String(error)); res.destroy(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block',
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/125.0 Mobile Safari/537.36 Via/5.0' });
    page.on('download', d => downloads.push(d)); page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/file/${encodeURIComponent(id)}`);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-live').click()]);
    assert.equal(download.suggestedFilename(), fileName);
    assert.equal(await download.failure(), null);
    const path = await download.path();
    assert.equal((await stat(path)).size, fileSize);
    assert.equal(await diskSha(path), '11d4dafae3bbfcaeccd820665ad63f5efcdfda322b4df4ace89dbda701be3224');
    assert.equal(downloads.length, 1);
    assert.deepEqual(parts, [0, 1, 2, 3, 4]);
    assert.deepEqual(requests, [['GET', null], ['HEAD', 'tg-attachment'], ['GET', 'tg-attachment']]);
    assert.deepEqual(errors, []);
    assert.match(await page.locator('#download-status').textContent(), /系统下载/);
    assert.equal(await page.locator('#download-percent').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  });

test('Telegram live: real service worker, native download manager, exact disk SHA-256 and cancellation',
  { skip: !enabled, timeout: extended ? 720_000 : 160_000 }, async t => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    if (comparison) {
      for (const mode of ['opfs-baseline', 'live-baseline']) await runCase(chromium, paired, mode, t);
      return;
    }
    for (const vector of extended ? full : [small]) await runCase(chromium, vector, 'complete', t);
    for (const mode of ['slow-writer', 'changed', 'cancel', 'page-close']) await runCase(chromium, small, mode, t);
  });
