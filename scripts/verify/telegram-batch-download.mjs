// @ts-check
// Actual share-page click, browser attachments and disk hashes against a local Range fixture.
// Set KVAULT_BATCH_BASELINE to another download-engine.js for three alternating pairs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { findChrome, loadPlaywright } from './_playwright.mjs';

const opfs = process.argv.includes('--opfs'), narrow = process.argv.includes('--narrow');
const MiB = 1024 ** 2, span = 18 * MiB, size = (opfs ? 256 : 21) * MiB + 37;
const parts = Math.ceil(size / span);
const files = Array.from({ length: opfs ? 2 : 6 }, (_, i) => ({
  fileName: 'chunk-' + i + '.bin', fileSize: size, fileType: 'document',
  fileUrl: '/file/item' + i, telegramChunked: true,
}));
const root = new URL('../../', import.meta.url);
const current = await readFile(new URL('assets/js/download-engine.js', root));
const baseline = process.env.KVAULT_BATCH_BASELINE ? await readFile(process.env.KVAULT_BATCH_BASELINE) : null;
const mime = { html: 'text/html;charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
const contents = (file, part) => Buffer.alloc(Math.min(span, size - part * span), 1 + file * parts + part);
const expected = files.map((_, file) => {
  const hash = createHash('sha256');
  for (let i = 0; i < parts; i++) hash.update(contents(file, i));
  return hash.digest('hex');
});

async function measure(browser, version, engine) {
  const stats = { version, heads: 0, ranges: 0, peak: 0 };
  const failures = [], downloads = [];
  let active = 0;
  async function serve(req, res) {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/api/share-info') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ bundle: true, files }));
    }
    const match = /^\/file\/item(\d+)$/.exec(path);
    if (!match) {
      if (path !== '/share.html' && !/^\/assets\/[\w./-]+$/.test(path)) return res.writeHead(404).end();
      const data = path === '/assets/js/download-engine.js' ? engine
        : await readFile(new URL(path.slice(1), root)).catch(() => null);
      if (!data) return res.writeHead(404).end();
      res.setHeader('Content-Type', mime[path.split('.').pop()] || 'application/octet-stream');
      return res.end(data);
    }
    stats.peak = Math.max(stats.peak, ++active);
    res.once('close', () => { active--; });
    const file = Number(match[1]), etag = '"part-set-' + file + '"';
    const headers = { ETag: etag, 'Accept-Ranges': 'bytes', 'X-KVault-Storage': 'telegram-chunked',
      'X-KVault-Chunk-Size': span, 'Content-Type': 'application/octet-stream' };
    if (req.method === 'HEAD') {
      stats.heads++;
      await delay(35);
      return res.writeHead(200, { ...headers, 'Content-Length': size }).end();
    }
    assert.equal(req.method, 'GET');
    assert.equal(req.headers['if-range'], etag);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    assert.ok(range);
    const start = Number(range[1]), end = Number(range[2]);
    assert.ok(start % span === 0 && start < size && end === Math.min(start + span, size) - 1);
    stats.ranges++;
    await delay(end === size - 1 ? 55 : 215);
    res.writeHead(206, { ...headers, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Content-Length': end - start + 1 }).end(contents(file, start / span));
  }
  const server = createServer((req, res) => serve(req, res).catch(e => { failures.push(e); res.destroy(); }));
  const context = await browser.newContext({ viewport: { width: narrow ? 390 : 1440, height: 900 }, acceptDownloads: true });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const page = await context.newPage();
    if (narrow) await page.addInitScript(() => Object.defineProperty(navigator, 'deviceMemory', { value: 4 }));
    page.on('pageerror', e => failures.push(e));
    page.on('download', d => downloads.push(d));
    await page.goto('http://127.0.0.1:' + address.port + '/share.html?b=demo');
    const button = page.getByRole('button', { name: /下载全部/ });
    await button.waitFor({ timeout: 10000 });
    // Observe the real scheduler without altering its requests, sink or concurrency.
    await page.evaluate(() => {
      const scope = /** @type {any} */ (window);
      const original = scope.KVault.scheduleDownload;
      scope.KVault.scheduleDownload = async items => {
        const start = performance.now();
        const result = await original(items);
        scope.batchReport = {
          elapsedMs: Math.round(performance.now() - start),
          kinds: result.outcomes.map(x => x.kind),
          overlappedRanges: result.outcomes.reduce((n, x) => n + (x.details?.metrics?.overlappedRanges || 0), 0),
          resultBlobBytes: result.outcomes.reduce((n, x) => n + (x.details?.blob?.size || 0), 0),
        };
        return result;
      };
    });
    await button.click();
    const report = await page.waitForFunction(() => Reflect.get(window, 'batchReport'), null, { timeout: 90000 });
    const result = await report.jsonValue();
    for (let i = 0; i < 100 && downloads.length < files.length; i++) await delay(20);
    assert.deepEqual(failures, []);
    assert.deepEqual(result.kinds, files.map(() => 'saved'));
    assert.equal(stats.heads, files.length);
    assert.equal(stats.ranges, files.length * parts);
    assert.ok(stats.peak <= (opfs ? 2 : 3));
    assert.deepEqual(downloads.map(d => d.suggestedFilename()), files.map(f => f.fileName));
    for (const [i, download] of downloads.entries()) {
      const hash = createHash('sha256');
      for await (const block of createReadStream(await download.path())) hash.update(block);
      assert.equal(hash.digest('hex'), expected[i]);
    }
    console.log(JSON.stringify({ ...stats, ...result, verified: downloads.length }));
  } finally {
    await context.close();
    server.closeAllConnections();
    server.close();
  }
}

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
try {
  console.log(JSON.stringify({ browser: browser.version(), opfs, narrow, count: files.length, size }));
  for (let i = 0; i < (baseline ? 3 : 1); i++) {
    if (baseline) await measure(browser, 'baseline', baseline);
    await measure(browser, 'current', current);
  }
} finally {
  await browser.close();
}
