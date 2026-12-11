// @ts-check
// Opt-in, Linux-only performance fixture. Uses compiled Pages, not a hosted site.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch, availableParallelism, cpus, release, tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { METRICS, compareReports, summarize } from './perf-budget-report.mjs';
import { prepareFileRecord } from '../../functions/utils/metadata-d1.js';
import { ensureSchema } from '../../functions/utils/schema.js';

const root = resolve(import.meta.dirname, '../..');
const profile = Object.freeze({
  id: 'pages-loopback-d1-r2-admin-v1', rounds: 3, warmupsPerLane: 2, samplesPerLane: 7,
  location: 'loopback-127.0.0.1', concurrency: 1, indexRows: 2000, rootRows: 250, listLimit: 100,
  objectBytes: 32 * 1024 * 1024, listPath: '/api/manage/list?folderPath=&limit=100',
  listCache: 'warm-engine/no-store-response', downloadCache: 'warm-engine/expiring-link-byte-cache-bypass',
  chromiumCache: 'fresh-context/http-cache-disabled', lcpSettleMs: 750, lcpObservationCapMs: 6000,
  width: 1365, height: 900, rssIntervalMs: 5,
});
const admin = 'perf-fixture';
const password = 'synthetic-perf-only';
const auth = 'Basic ' + Buffer.from(admin + ':' + password).toString('base64');
const object = Buffer.alloc(profile.objectBytes, 0x62);
const objectDigest = createHash('sha256').update(object).digest('hex');
const fileId = 'perf-download-fixture.bin';
const filePath = '/file/' + fileId + '?dl=1';
const firstRootName = 'fixture-0000.txt';
const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff',
};

/**
 * Same-origin local static binding for the compiled pages; no provider, remote fetch or rewrite.
 * @param {Request} request
 * @returns {Promise<Response>}
 */
async function fixtureAssets(request) {
  // ASSETS.fetch('/') reads the actual homepage, as on Pages; unknown paths remain 404.
  const original = new URL(request.url).pathname;
  const pathname = original === '/' ? '/index.html' : original;
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  let path;
  try { path = resolve(root, '.' + decodeURIComponent(pathname)); }
  catch { return new Response(null, { status: 400 }); }
  if (!path.startsWith(root + sep) || !Object.hasOwn(mime, extname(path)) ||
    (!path.startsWith(join(root, 'assets') + sep) && !/^\/[^/]+\.html$/.test(pathname))) {
    return new Response(null, { status: 404 });
  }
  try {
    const bytes = await readFile(path);
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes),
      { headers: { 'Content-Type': mime[extname(path)], 'Content-Length': String(bytes.length) } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

/** @returns {number[]} Direct children of this standalone benchmark Node process only. */
function children() {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    // Some Linux sandbox proc mounts omit task/.../children; /proc stat's PPID is equivalent.
    try {
      const stat = readFileSync('/proc/' + name + '/stat', 'utf8');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      return parent === process.pid ? [Number(name)] : [];
    } catch { return []; }
  });
}

/** @param {Set<number>} existing @returns {number} */
function workerdPid(existing) {
  const matches = children().filter(pid => {
    if (existing.has(pid)) return false;
    try { return readFileSync('/proc/' + pid + '/comm', 'utf8').trim() === 'workerd'; }
    catch { return false; }
  });
  assert.equal(matches.length, 1, 'could not uniquely identify own native workerd process');
  return matches[0];
}

/** @param {number} pid @returns {number} */
function rssMiB(pid) {
  const rss = readFileSync('/proc/' + pid + '/status', 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m);
  assert.ok(rss, 'no RSS measurement from native workerd');
  return Number(rss[1]) / 1024;
}

/** @param {string} origin @param {string} pathname @returns {Promise<Response>} */
function request(origin, pathname) {
  const url = new URL(pathname, origin);
  assert.equal(url.origin, origin);
  return fetch(url, {
    redirect: 'manual', headers: { Authorization: auth }, signal: AbortSignal.timeout(15_000),
  });
}

/** @param {string} origin @returns {Promise<number>} */
async function list(origin) {
  const start = performance.now();
  const response = await request(origin, profile.listPath);
  assert.equal(response.status, 200);
  const page = await response.json();
  const end = performance.now();
  assert.equal(page.source, 'd1');
  assert.equal(page.total, profile.rootRows);
  assert.equal(page.pageCount, profile.listLimit);
  assert.equal(page.keys[0]?.metadata?.fileName, firstRootName);
  assert.ok(page.cursor);
  return end - start;
}

/** @param {string} origin @returns {Promise<number>} */
async function download(origin) {
  const started = performance.now();
  const response = await request(origin, filePath);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-kvault-byte-cache'), 'BYPASS');
  assert.ok(!response.headers.has('content-encoding') || response.headers.get('content-encoding') === 'identity');
  assert.ok(response.body);
  const reader = response.body.getReader();
  let first = 0;
  let length = 0;
  const hash = createHash('sha256');
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength) {
        if (!first) first = performance.now() - started;
        hash.update(value);
        length += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  assert.ok(first > 0);
  assert.equal(length, profile.objectBytes);
  assert.equal(hash.digest('hex'), objectDigest);
  return first;
}

/**
 * Native RSS peak; Node, browser and persistent storage cache are not included.
 * @param {string} origin
 * @param {number} pid
 * @returns {Promise<number>}
 */
async function memory(origin, pid) {
  let peak = rssMiB(pid);
  let problem;
  let sampledWhileReading = 0;
  const timer = setInterval(() => {
    try {
      peak = Math.max(peak, rssMiB(pid));
      sampledWhileReading += 1;
    }
    catch (error) { problem = error; }
  }, profile.rssIntervalMs);
  try {
    await download(origin);
    if (problem) throw problem;
    assert.ok(sampledWhileReading > 0, 'no in-flight RSS samples; cannot claim a transfer peak');
    return Math.max(peak, rssMiB(pid));
  } finally {
    clearInterval(timer);
  }
}

/** @param {import('playwright-core').Browser} browser @param {string} origin @returns {Promise<Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>>} */
async function login(browser, origin) {
  const context = await browser.newContext();
  try {
    const response = await context.request.post(origin + '/api/auth/login', {
      data: { username: admin, password }, maxRedirects: 0,
    });
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).success, true);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/**
 * Read buffered Chromium LCP after the fixture row and a fixed settle window.
 * @param {import('playwright-core').Browser} browser
 * @param {string} origin
 * @param {Awaited<ReturnType<import('playwright-core').BrowserContext['storageState']>>} state
 * @returns {Promise<number>}
 */
async function adminPaint(browser, origin, state) {
  const context = await browser.newContext({
    storageState: state, deviceScaleFactor: 1,
    viewport: { width: profile.width, height: profile.height }, serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort());
    const page = await context.newPage();
    await page.addInitScript(() => {
      const win = /** @type {Window & {fixtureLcp?: number}} */ (window);
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) win.fixtureLcp = entry.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    });
    const response = await page.goto(origin + '/admin/files', { waitUntil: 'domcontentloaded', timeout: profile.lcpObservationCapMs });
    assert.equal(response?.status(), 200);
    assert.equal(new URL(page.url()).pathname, '/admin/files');
    await page.getByText(firstRootName, { exact: true }).first().waitFor({ timeout: profile.lcpObservationCapMs });
    const lcp = await page.evaluate(async ({ settle, cap }) => {
      if (performance.now() + settle > cap) throw new Error('admin UI did not settle within LCP observation budget');
      await new Promise(resolve => setTimeout(resolve, settle));
      return /** @type {Window & {fixtureLcp?: number}} */ (window).fixtureLcp;
    }, { settle: profile.lcpSettleMs, cap: profile.lcpObservationCapMs });
    assert.ok(lcp && Number.isFinite(lcp), 'no actual Chromium Largest Contentful Paint entry');
    return lcp;
  } finally {
    await context.close();
  }
}

/**
 * @param {() => Promise<number>} attempt
 * @returns {Promise<number[]>}
 */
async function sample(attempt) {
  const measured = [];
  for (let i = -profile.warmupsPerLane; i < profile.samplesPerLane; i++) {
    const value = await attempt();
    if (i >= 0) measured.push(Math.round(value * 1000) / 1000);
  }
  return measured;
}

/** @param {import('miniflare').Miniflare} worker @returns {Promise<void>} */
async function seed(worker) {
  const env = await worker.getBindings();
  assert.equal((await ensureSchema(env)).ok, true);
  for (let offset = 0; offset < profile.indexRows; offset += 100) {
    const batch = [];
    for (let i = offset; i < Math.min(offset + 100, profile.indexRows); i++) {
      const id = 'fixture-' + String(i).padStart(4, '0') + '.txt';
      batch.push(prepareFileRecord(env, id, 'r2:' + id, {
        fileName: id, fileSize: 128, fileType: 'text/plain', TimeStamp: 1720000000000 - i,
        storageType: 'r2', r2Key: id, folderPath: i < profile.rootRows ? '' : 'nested-' + (i % 17),
      }));
    }
    await env.DB.batch(batch);
  }
  await env.R2_BUCKET.put(fileId, new Uint8Array(object), { httpMetadata: { contentType: 'application/octet-stream' } });
  await prepareFileRecord(env, fileId, 'r2:' + fileId, {
    fileName: fileId, fileSize: profile.objectBytes, fileType: 'application/octet-stream',
    TimeStamp: 1720000000000, storageType: 'r2', r2Key: fileId, folderPath: 'perf-objects',
    shareExpiresAt: Date.UTC(2099, 0, 1),
  }).run();
}

/** @param {string} path @returns {string|null} */
function optionalRead(path) {
  try { return readFileSync(path, 'utf8').trim(); }
  catch { return null; }
}

/** @returns {Promise<void>} */
async function run() {
  assert.equal(process.platform, 'linux', 'memory profile requires Linux /proc');
  const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js'));
  const require = createRequire(cli);
  const { Miniflare } = require('miniflare');
  const playwrightModule = process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core';
  const { chromium } = await import(playwrightModule);
  const temp = await mkdtemp(join(tmpdir(), 'kvault-perf-'));
  const build = join(temp, 'compiled');
  const rounds = [];
  const processContext = {
    cpu: cpus()[0]?.model, arch: arch(), effectiveCpus: availableParallelism(), kernel: release(),
    affinity: optionalRead('/proc/self/status')?.match(/^Cpus_allowed_list:\s+(.+)$/m)?.[1],
    memoryTotalKiB: Number(optionalRead('/proc/meminfo')?.match(/^MemTotal:\s+(\d+)\s+kB$/m)?.[1]) || null,
    cpuQuota: optionalRead('/sys/fs/cgroup/cpu.max'), memoryQuota: optionalRead('/sys/fs/cgroup/memory.max'),
    node: process.version, workerd: require('workerd/package.json').version,
    wrangler: require('wrangler/package.json').version,
    playwright: createRequire(import.meta.resolve(playwrightModule))('playwright-core/package.json').version,
    chromiumSource: process.env.KVAULT_CHROMIUM ? 'explicit-executable' : 'playwright-managed',
    packageLock: createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex'),
    harness: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
  };
  let chromiumVersion;
  try {
    execFileSync(process.execPath, [cli, 'pages', 'functions', 'build', 'functions', '--outdir', build,
      '--compatibility-date', '2026-05-03', '--compatibility-flag', 'enable_request_signal'], {
      cwd: root, env: { PATH: process.env.PATH, HOME: temp, XDG_CONFIG_HOME: temp, WRANGLER_SEND_METRICS: 'false',
        CLOUDFLARE_CF_FETCH_ENABLED: 'false' },
    });
    for (let index = 0; index < profile.rounds; index++) {
      const previous = new Set(children());
      const worker = new Miniflare({
        modules: true, modulesRoot: build, scriptPath: join(build, 'index.js'), rootPath: temp,
        host: '127.0.0.1', port: 0, cf: false, compatibilityDate: '2026-05-03',
        compatibilityFlags: ['enable_request_signal'], bindings: { BASIC_USER: admin, BASIC_PASS: password },
        kvNamespaces: ['img_url'], r2Buckets: ['R2_BUCKET'], d1Databases: ['DB'],
        serviceBindings: { ASSETS: fixtureAssets },
        outboundService: () => new Response(null, { status: 502 }),
      });
      try {
        const origin = (await worker.ready).origin;
        assert.equal(new URL(origin).hostname, '127.0.0.1');
        await seed(worker);
        const pid = workerdPid(previous);
        const listJsonMs = await sample(() => list(origin));
        const downloadTtfbMs = await sample(() => download(origin));
        const transferPeakRssMiB = await sample(() => memory(origin, pid));
        const browser = await chromium.launch({
          ...(process.env.KVAULT_CHROMIUM ? { executablePath: process.env.KVAULT_CHROMIUM } : {}),
          args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
        });
        try {
          if (chromiumVersion) assert.equal(browser.version(), chromiumVersion);
          chromiumVersion = browser.version();
          const state = await login(browser, origin);
          const adminLcpMs = await sample(() => adminPaint(browser, origin, state));
          rounds.push({ listJsonMs, downloadTtfbMs, adminLcpMs, transferPeakRssMiB });
        } finally {
          await browser.close();
        }
      } finally {
        await worker.dispose();
      }
      console.error('Completed independent performance round ' + (index + 1) + '/' + profile.rounds);
      await sleep(250);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const stats = Object.fromEntries(Object.keys(METRICS).map(metric =>
    [metric, summarize(rounds.flatMap(round => round[metric]))]));
  console.log(JSON.stringify({ commit, profile: { ...profile, ...processContext, chromium: chromiumVersion }, rounds, stats }, null, 2));
}

const { values } = parseArgs({ options: { baseline: { type: 'string' }, report: { type: 'string' } } });
if (values.baseline || values.report) {
  assert.ok(values.baseline && values.report, 'provide both --baseline and --report');
  const before = JSON.parse(await readFile(values.baseline, 'utf8'));
  const after = JSON.parse(await readFile(values.report, 'utf8'));
  const rows = compareReports(before, after);
  for (const { description, baseline, budget, observed, changePercent, warn } of rows) {
    console.log(`${warn ? 'WARNING' : 'OK'} ${description}: ${baseline.toFixed(2)} → ${observed.toFixed(2)}, ` +
      `${changePercent.toFixed(1)}%; budget ${budget.toFixed(2)}`);
  }
} else {
  await run();
}
