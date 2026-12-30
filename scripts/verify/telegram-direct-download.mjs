// @ts-check
// Real /file handler and landing page with SQLite, a paced loopback Bot API and Chromium.
// --writer substitutes a private file for the OS picker, using the browser's actual createWritable().
// --http2 uses a temporary OpenSSL certificate for Chromium only. The Bot API stays on HTTP/1.1.
// --share clicks the single-file share page. Pair --baseline with --baseline-share=<old share.html> if needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { clearTgFilePathMemoryCache, onRequest } from '../../functions/file/[[path]].js';
import { registerFileRecord } from '../../functions/utils/file-record.js';
import { makeMigratedEnv } from '../test-utils.mjs';
import { findChrome, loadPlaywright } from './_playwright.mjs';

const narrow = process.argv.includes('--narrow'), opfs = process.argv.includes('--opfs');
const writer = process.argv.includes('--writer');
const prefetch = process.argv.includes('--prefetch');
const transfers = process.argv.includes('--transfers'), stall = process.argv.includes('--stall');
const share = process.argv.includes('--share');
assert.ok(!share || !transfers, 'choose --share or --transfers');
const interrupt = process.argv.includes('--interrupt');
const originRange = process.argv.includes('--origin-range');
const http2 = process.argv.includes('--http2');
assert.ok(!opfs || !writer, 'choose --opfs or --writer');
assert.ok(!interrupt || !(opfs || writer), '--interrupt exercises Blob recovery');
const pacing = process.argv.find(arg => arg.startsWith('--block-ms='))?.slice('--block-ms='.length);
const blockMs = pacing === undefined ? (stall ? 200 : process.argv.includes('--fast') ? 25 : 100) : Number(pacing);
assert.ok(Number.isSafeInteger(blockMs) && blockMs > 0, 'use a positive delay in ms per MiB');
const MiB = 1024 ** 2, span = 18 * MiB, size = (interrupt ? 18 : opfs || writer ? 256 : stall ? 72 : 180) * MiB + 37;
const checkpoint = 12 * MiB, cutAt = checkpoint + 37;
const chunks = Array.from({ length: Math.ceil(size / span) }, (_, i) => ({
  i, size: Math.min(size - i * span, span), fileId: 'part-' + i,
}));
const key = 'telegram:fixture.bin', route = '/file/' + encodeURIComponent(key);
const root = new URL('../../', import.meta.url);
const current = await readFile(new URL('assets/js/download-engine.js', root));
const basePath = process.argv.find(arg => arg.startsWith('--baseline='))?.slice('--baseline='.length);
const baseline = basePath ? await readFile(basePath) : null;
const baseSharePath = process.argv.find(arg => arg.startsWith('--baseline-share='))?.slice('--baseline-share='.length);
assert.ok(!baseSharePath || (share && baseline), '--baseline-share requires --share and --baseline');
const currentShare = share ? await readFile(new URL('share.html', root)) : null;
const baselineShare = baseSharePath ? await readFile(baseSharePath) : currentShare;
const mime = { css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', woff2: 'font/woff2', svg: 'image/svg+xml' };
const expected = createHash('sha256');
for (const { i, size } of chunks) expected.update(Buffer.alloc(size, i + 1));
const sha256 = expected.digest('hex');

// Keep the key in memory and trust just this certificate's public key for this run.
const pem = http2 ? execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '-', '-out', '-', '-days', '1',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
], { stdio: ['ignore', 'pipe', 'ignore'] }) : null;
const spki = pem && createHash('sha256').update(
  new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

async function listen(server, scheme) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return scheme + '://127.0.0.1:' + address.port;
}

async function measure(browser, version, engine) {
  const env = { ...makeMigratedEnv(), TG_BOT_TOKEN: 'fixture', CUSTOM_BOT_API_URL: '',
    TG_DOWNLOAD_PATH_PREFETCH: prefetch ? '1' : '0', TG_FILE_RANGE: originRange ? '1' : '0' };
  await registerFileRecord(env, key, {
    fileName: 'fixture.bin', storageType: 'telegram', telegramChunked: true, fileSize: size, telegramChunks: chunks,
  });
  clearTgFilePathMemoryCache();
  const stats = { version, heads: 0, ranges: 0, peak: 0, paths: 0, bodies: 0 };
  const errors = [], background = [], seen = new Set();
  let active = 0, tag, firstRangeAt, origin;
  async function serve(req, res) {
    const url = new URL(req.url, origin), path = url.pathname;
    const bot = path === '/botfixture/getFile' || path.startsWith('/file/botfixture/part-');
    assert.equal(req.httpVersion, http2 && !bot ? '2.0' : '1.1');
    res.setHeader('Cache-Control', 'no-store');
    if (share && path === '/share.html') {
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      return res.end(version === 'baseline' ? baselineShare : currentShare);
    }
    if (share && path === '/api/share-info') {
      assert.equal(url.searchParams.get('s'), 'fixture');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ success: true, fileName: 'fixture.bin', fileSize: size,
        fileType: 'document', fileUrl: route, telegramChunked: true }));
    }
    if (transfers && path === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(await readFile(new URL('index.html', root)));
    }
    if (transfers && path.startsWith('/api/')) {
      // Supply a local workspace and listing. All file requests still run the real handler.
      const replies = {
        '/api/auth/check': { authenticated: true, authRequired: true },
        '/api/manage/folders': { success: true, folders: [] },
        '/api/manage/list': { success: true, after: null, keys: [{ name: key, metadata: {
          fileName: 'fixture.bin', folderPath: '', storageType: 'telegram', telegramChunked: true, fileSize: size,
        } }] },
      };
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(replies[path] || {}));
    }
    if (path.startsWith('/assets/')) {
      const data = path === '/assets/js/download-engine.js' ? engine :
        await readFile(new URL(path.slice(1), root)).catch(() => null);
      if (!data) return res.writeHead(404).end();
      res.setHeader('Content-Type', mime[path.split('.').pop()] || 'application/octet-stream');
      return res.end(data);
    }
    // One cold getFile per part. Pace each independent origin body and respect TCP backpressure.
    if (path === '/botfixture/getFile') {
      stats.paths++;
      await delay(stall ? 1800 : 120);
      return res.end(JSON.stringify({ ok: true, result: { file_path: url.searchParams.get('file_id') } }));
    }
    if (path.startsWith('/file/botfixture/part-')) {
      const part = chunks[Number(path.split('-').pop())];
      stats.bodies++;
      await delay(stall ? 1000 : 60);
      const offset = req.headers.range ? checkpoint : 0;
      if (offset) {
        assert.ok(originRange && interrupt && part.i === 0);
        assert.equal(req.headers.range, `bytes=${offset}-${span - 1}`);
        res.setHeader('Content-Range', `bytes ${offset}-${span - 1}/${span}`);
      }
      res.writeHead(offset ? 206 : 200, { 'Content-Length': part.size - offset });
      const block = Buffer.alloc(MiB, part.i + 1);
      for (let pos = offset; pos < part.size; pos += MiB) {
        await delay(blockMs);
        if (res.destroyed) return;
        if (!res.write(block.subarray(0, part.size - pos))) await once(res, 'drain');
      }
      return res.end();
    }
    if (path !== route) return res.writeHead(404).end();
    const cut = interrupt && req.headers.range === `bytes=0-${span - 1}` && !seen.has(req.headers.range);
    if (req.headers.range) {
      const range = req.headers.range;
      assert.equal(req.headers['if-range'], tag);
      if (interrupt && !cut && !range.startsWith(`bytes=${span}-`)) stats.retryRange = range;
      else assert.ok(!seen.has(range));
      seen.add(range);
      stats.ranges++;
      const now = performance.now();
      firstRangeAt ??= now;
      if (++active > stats.peak) {
        stats.peak = active;
        stats.toPeakMs = Math.round(now - firstRangeAt);
      }
      res.once('close', () => { active--; });
    }
    // HTTP/2 pseudo-headers belong to the transport, not the Fetch Headers object.
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith(':')));
    const response = await onRequest({ env, params: { path: key }, waitUntil(p) { background.push(p); },
      request: new Request(url, { method: req.method, headers }) });
    if (req.method === 'HEAD') {
      stats.heads++;
      tag = response.headers.get('ETag');
      assert.ok(tag);
    }
    if (req.headers.range) assert.equal(response.status, 206);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (cut) {
      // Drop only the browser connection after a non-aligned prefix. Keep
      // the actual handler, response headers and subsequent Range intact.
      let left = cutAt;
      for await (const block of Readable.fromWeb(response.body)) {
        const bytes = block.subarray(0, left);
        if (!res.write(bytes)) await once(res, 'drain');
        left -= bytes.length;
        if (!left) {
          await delay(100);
          res.destroy();
          return;
        }
      }
      assert.fail('fixture ended before the injected interruption');
    }
    if (response.body) await pipeline(Readable.fromWeb(response.body), res);
    else res.end();
  }
  const handler = (req, res) => serve(req, res).catch(err => { errors.push(err); res.destroy(); });
  const server = createServer(handler);
  const secure = pem && createSecureServer({ key: pem, cert: pem }, handler);
  const context = await browser.newContext({ viewport: { width: narrow ? 390 : 1440, height: 900 }, acceptDownloads: true });
  try {
    env.CUSTOM_BOT_API_URL = await listen(server, 'http');
    origin = secure ? await listen(secure, 'https') : env.CUSTOM_BOT_API_URL;
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e));
    await page.addInitScript(memory => Object.defineProperty(navigator, 'deviceMemory', { value: memory }), narrow ? 4 : 8);
    if (writer) await page.addInitScript(() => {
      Reflect.set(window, 'showSaveFilePicker', async () =>
        (await navigator.storage.getDirectory()).getFileHandle('picked.bin', { create: true }));
    });
    if (opfs && (transfers || share)) await page.addInitScript(() => Reflect.set(window, 'showSaveFilePicker', undefined));
    await page.goto(origin + (transfers ? '/?view=files' : share ? '/share.html?s=fixture' : route));
    stats.protocol = await page.evaluate(() =>
      /** @type {PerformanceNavigationTiming} */ (performance.getEntriesByType('navigation')[0]).nextHopProtocol);
    assert.equal(stats.protocol, http2 ? 'h2' : 'http/1.1');
    if (transfers) await page.locator('.nf-entry .nf-more').click({ timeout: 10000 });
    const button = transfers ? page.getByRole('dialog').getByRole('button', { name: '下载', exact: true })
      : share ? page.getByRole('button', { name: '下载文件', exact: true })
      : page.locator(opfs ? '#download-browser-save:visible, #download-start:visible' : '#download-start').last();
    if (share) await button.waitFor({ timeout: 10000 });
    assert.equal(stats.paths + stats.bodies + stats.heads, 0);
    await page.evaluate(() => {
      const scope = /** @type {any} */ (window);
      const original = scope.KVault.scheduleDownload;
      scope.KVault.scheduleDownload = async options => {
        const result = await original(options);
        scope.outcome = { kind: result.kind, metrics: result.details?.metrics };
        return result;
      };
    });
    const start = performance.now();
    const event = writer ? null : page.waitForEvent('download', { timeout: 150000 });
    await button.click();
    if (transfers) {
      await page.locator('a[data-section="transfers"]').click();
      const card = page.getByRole('list', { name: '下载与其他传输' }).getByRole('listitem');
      await card.getByRole('progressbar').waitFor({ timeout: 10000 });
      await card.evaluate(el => {
        const times = [];
        let last = '';
        Reflect.set(window, 'progressTimes', times);
        new MutationObserver(() => {
          const amount = el.querySelector('.ntx-progress-amount span')?.textContent;
          if (!amount || amount === last) return;
          last = amount;
          times.push(performance.now());
        }).observe(el, { childList: true, characterData: true, subtree: true });
      });
    }
    const download = event ? { path: await (await event).path(), at: performance.now() } : null;
    const outcome = await (await page.waitForFunction(() => Reflect.get(window, 'outcome'), null, { timeout: 90000 })).jsonValue();
    const diskMs = Math.round((download?.at ?? performance.now()) - start);
    if (transfers) {
      const times = await page.evaluate(() => Reflect.get(window, 'progressTimes'));
      assert.ok(times.length > 1);
      stats.maxCardGapMs = Math.round(Math.max(...times.slice(1).map((t, i) => t - times[i])));
    }
    await Promise.all(background);
    assert.deepEqual(errors, []);
    assert.equal(outcome.kind, 'saved');
    assert.equal(stats.heads, 1);
    assert.equal(stats.paths, chunks.length);
    for (const n of [stats.bodies, stats.ranges]) assert.equal(n, chunks.length + Number(interrupt));
    for (const { i, size } of chunks) assert.ok(seen.has(`bytes=${i * span}-${i * span + size - 1}`));
    const replay = interrupt && version === 'baseline' && stats.retryRange === `bytes=0-${span - 1}`;
    if (interrupt && !replay) assert.equal(stats.retryRange, `bytes=${checkpoint}-${span - 1}`);
    assert.equal(outcome.metrics.receivedBytes, size + (interrupt ? cutAt - (replay ? 0 : checkpoint) : 0));
    assert.equal(outcome.metrics.retries, Number(interrupt));
    if (version === 'current') {
      const { peakLanes, peakWindowBytes } = outcome.metrics;
      assert.ok(peakLanes > 0 && peakLanes <= (narrow ? 3 : http2 ? 12 : 6));
      const cap = opfs || writer ? 2 * peakLanes : narrow ? 36 : http2 ? 216 : 108;
      assert.ok(peakWindowBytes > 0 && peakWindowBytes <= cap * MiB);
    }
    if (writer) {
      const digest = await page.evaluate(async () => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle('picked.bin');
        const bytes = await (await handle.getFile()).arrayBuffer();
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      });
      assert.equal(digest, sha256);
    } else {
      assert.ok(download?.path);
      const hash = createHash('sha256');
      for await (const block of createReadStream(download.path)) hash.update(block);
      assert.equal(hash.digest('hex'), sha256);
    }
    console.log(JSON.stringify({ ...stats, ...outcome.metrics, diskMs, MiBps: +(size / MiB * 1000 / diskMs).toFixed(2) }));
  } finally {
    await context.close();
    secure?.close();
    server.closeAllConnections();
    server.close();
    env._db.close();
  }
}

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: findChrome(), headless: true,
  args: spki ? ['--ignore-certificate-errors-spki-list=' + spki] : [] });
try {
  console.log(JSON.stringify({ browser: browser.version(), opfs, writer, narrow, prefetch, transfers, share, stall, interrupt, originRange, size, blockMs, sha256 }));
  for (let i = 0; i < (baseline && !stall ? 3 : 1); i++) {
    if (baseline) await measure(browser, 'baseline', baseline);
    await measure(browser, 'current', current);
  }
} finally {
  await browser.close();
}
