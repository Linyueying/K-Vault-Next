// @ts-check
// This opt-in rehearsal owns all local state. It never uses an existing site or provider.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js'));
const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
const user = 'recovery-fixture-admin';
const sitePassword = 'synthetic-local-site-password';
const vaultPassword = 'synthetic local master password';
const entryName = 'Recovery fixture entry';
const entrySecret = 'synthetic-local-entry-only';
const folder = 'recovery-fixture';
const emptyFolder = folder + '/explicit-empty';
const fileName = 'synthetic-recovery.txt';
const fileBody = Buffer.from('K-Vault Pages backup recovery fixture\n');
const fileSlug = 'recovery-fixture-file';
const upgradePath = '/api/admin/d1-upgrade';
const vaultPath = '/api/manage/vault';
const adminHeaders = { Authorization: 'Basic ' + Buffer.from(user + ':' + sitePassword).toString('base64') };
const interruption = new AbortController();
const digest = (/** @type {Buffer} */ body) => createHash('sha256').update(body).digest('hex');

/**
 * Allocate a loopback port for a test runtime; a concurrent port collision fails the rehearsal.
 * @returns {Promise<number>}
 */
function loopbackPort() {
  return new Promise((accept, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      server.close(error => error ? reject(error) : accept(address.port));
    });
  });
}

/**
 * Request a known local route without following redirects or using external resources.
 * @param {string} origin
 * @param {string} path
 * @param {{admin?: boolean, body?: Record<string, unknown>|FormData}} [options]
 * @returns {Promise<Response>}
 */
function request(origin, path, { admin = false, body } = {}) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin, 'request must stay in the disposable runtime');
  const headers = new Headers(admin ? adminHeaders : {});
  if (body && !(body instanceof FormData)) headers.set('Content-Type', 'application/json');
  return fetch(url, {
    headers, redirect: 'manual', method: body ? 'POST' : 'GET',
    ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
    signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(10_000)]),
  });
}

/**
 * @param {string} origin
 * @param {string} path
 * @param {number} expected
 * @param {Parameters<typeof request>[2]} [options]
 * @returns {Promise<any>} JSON validated at its consuming check
 */
async function expectJson(origin, path, expected, options) {
  const response = await request(origin, path, options);
  const raw = await response.text();
  assert.equal(response.status, expected, path + ': ' + raw.slice(0, 240));
  return JSON.parse(raw);
}

/**
 * Activate an empty dual-binding deployment through the actual maintenance
 * API. Neither source nor empty replacement can use ordinary business routes
 * before D1 takes over.
 * @param {string} origin
 */
async function activateFresh(origin) {
  const options = { admin: true };
  assert.equal((await expectJson(origin, upgradePath, 200, options)).phase, 'idle');
  for (const path of ['/api/manage/folders?fresh=1', vaultPath]) {
    assert.equal((await expectJson(origin, path, 503, options)).code, 'D1_UNAVAILABLE');
  }
  let state = await expectJson(origin, upgradePath, 200, { ...options, body: { action: 'start' } });
  assert.equal(state.phase, 'checking');
  assert.equal((await expectJson(origin, '/api/manage/folders?fresh=1', 503, options)).code, 'D1_UNAVAILABLE');
  for (let step = 0; step < 25 && state.phase === 'checking'; step += 1) {
    state = await expectJson(origin, upgradePath, 200, { ...options, body: { action: 'continue' } });
  }
  assert.equal(state.phase, 'ready', 'the test state must be D1-authoritative before ordinary operations');
  assert.equal(state.cleanup.phase, 'idle');
  const confirmed = await expectJson(origin, upgradePath, 200, options);
  assert.equal(confirmed.phase, 'ready');
  assert.equal(confirmed.cleanup.phase, 'idle');
}

/**
 * Start real Wrangler Pages/workerd against a mutually exclusive persistence directory.
 * @template T
 * @param {string} site
 * @param {string} fixture
 * @param {string} state
 * @param {(origin: string) => Promise<T>} callback
 * @returns {Promise<T>}
 */
async function withPages(site, fixture, state, callback) {
  interruption.signal.throwIfAborted();
  const port = await loopbackPort();
  interruption.signal.throwIfAborted();
  const origin = 'http://localhost:' + port;
  const child = spawn(process.execPath, [
    cli, 'pages', 'dev', '.', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--persist-to', state, '--compatibility-date', '2026-05-03',
    '--compatibility-flag', 'enable_request_signal',
    '--kv', 'img_url', '--d1', 'DB', '--r2', 'R2_BUCKET',
    '--binding', 'BASIC_USER=' + user, '--binding', 'BASIC_PASS=' + sitePassword,
  ], {
    cwd: site, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    // Deliberately do not forward any host account, provider, proxy, or secret settings.
    env: {
      PATH: process.env.PATH,
      HOME: fixture,
      XDG_CONFIG_HOME: join(fixture, 'config'),
      TMPDIR: fixture,
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    },
  });
  let diagnostic = '';
  let childError;
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', value => { diagnostic = (diagnostic + value.toString()).slice(-12_000); });
  }
  const closed = new Promise(resolveClosed => {
    child.once('error', error => { childError = error; });
    child.once('close', resolveClosed);
  });
  const stopProcessGroup = (/** @type {NodeJS.Signals} */ signal) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH') throw error; }
  };
  const stopOnAbort = () => stopProcessGroup('SIGTERM');
  interruption.signal.addEventListener('abort', stopOnAbort, { once: true });
  try {
    let ready = false;
    for (let i = 0; i < 120 && child.exitCode === null && !childError; i += 1) {
      interruption.signal.throwIfAborted();
      try {
        const response = await request(origin, '/api/auth/check');
        if (response.ok) {
          const state = await response.json();
          if (state.authRequired === true && state.authenticated === false) {
            ready = true;
            break;
          }
        }
      } catch {
        // Wrangler has not bound the port yet.
      }
      await sleep(250);
    }
    interruption.signal.throwIfAborted();
    if (childError) throw childError;
    assert.ok(ready, 'disposable Pages runtime did not become ready');
    return await callback(origin);
  } catch (error) {
    console.error(diagnostic);
    throw error;
  } finally {
    // Stop the whole Wrangler/workerd process group before touching SQLite files.
    interruption.signal.removeEventListener('abort', stopOnAbort);
    stopProcessGroup('SIGTERM');
    const stopped = await Promise.race([closed.then(() => true), sleep(8_000, false, { ref: false })]);
    if (!stopped) {
      stopProcessGroup('SIGKILL');
      await closed;
      assert.fail('Pages did not stop cleanly; snapshot is not safe to use');
    }
    interruption.signal.throwIfAborted();
  }
}

/**
 * Observe the actual encrypted cloud commit; local UI success can precede it.
 * @param {import('playwright-core').Page} page
 * @param {string} origin
 */
function waitForVaultWrite(page, origin) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === vaultPath && response.request().method() === 'PUT';
  });
}

/**
 * @param {import('playwright-core').Page} page
 * @param {Promise<import('playwright-core').Response>} pending
 * @returns {Promise<number>}
 */
async function committedVaultRevision(page, pending) {
  const response = await pending;
  assert.equal(response.status(), 200, await response.text());
  const receipt = await response.json();
  assert.equal(receipt.ok, true);
  assert.ok(Number.isSafeInteger(receipt.revision) && receipt.revision > 0);
  await page.waitForFunction(revision =>
    document.querySelector('.sync-trigger')?.getAttribute('title') === '已同步 v' + revision,
  receipt.revision);
  return receipt.revision;
}

/**
 * Set a Vault entry through Chromium or verify it from a new browser context without cached data.
 * @param {import('playwright-core').Browser} browser
 * @param {string} origin
 * @param {boolean} create
 * @returns {Promise<number|null>} Confirmed imported revision, or null when verifying a restored entry
 */
async function checkVaultBrowser(browser, origin, create) {
  const context = await browser.newContext({ viewport: create ? { width: 1280, height: 900 } : { width: 390, height: 844 } });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort());
    const page = await context.newPage();
    await page.goto(origin + '/login.html?redirect=%2Fvault.html');
    await page.locator('#username').fill(user);
    await page.locator('#password').fill(sitePassword);
    await page.locator('#loginBtn').click();
    await page.waitForURL(/\/vault(?:\.html)?$/);
    let revision = null;
    if (create) {
      await page.locator('#setup-master').fill(vaultPassword);
      await page.locator('#setup-confirm').fill(vaultPassword);
      const creating = waitForVaultWrite(page, origin);
      await page.getByRole('button', { name: '创建密码库' }).click();
      const createdRevision = await committedVaultRevision(page, creating);
      await page.getByRole('button', { name: '更多', exact: true }).click();
      await page.getByRole('menuitem', { name: '导入导出', exact: true }).click();
      await page.getByRole('button', { name: '导入', exact: true }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'synthetic.csv', mimeType: 'text/csv',
        buffer: Buffer.from('name,login_username,login_password\n' + entryName + ',fixture-user,' + entrySecret + '\n'),
      });
      const synced = waitForVaultWrite(page, origin);
      await page.getByRole('button', { name: '导入', exact: true }).last().click();
      revision = await committedVaultRevision(page, synced);
      assert.equal(revision, createdRevision + 1, 'the imported entry must be the confirmed next revision');
    } else {
      await page.locator('#unlock-master').fill(vaultPassword);
      await page.getByRole('button', { name: '解锁', exact: true }).click();
    }
    const entry = page.getByText(entryName, { exact: true }).first();
    await entry.waitFor();
    if (!create) {
      await entry.click();
      await page.getByTitle('显示', { exact: true }).click();
      await page.getByText(entrySecret, { exact: true }).waitFor();
    }
    return revision;
  } finally {
    await context.close();
  }
}

/**
 * Verify folder markers, public shortlinks, and full source bytes through Pages.
 * @param {string} origin
 * @param {string} bundleSlug
 * @returns {Promise<void>}
 */
async function checkFilesAndShares(origin, bundleSlug) {
  const folders = await expectJson(origin, '/api/manage/folders?fresh=1', 200, { admin: true });
  const rootNode = folders.folders.find((/** @type {{path: string}} */ node) => node.path === folder);
  assert.equal(rootNode?.fileCount, 1);
  const emptyNode = folders.folders.find((/** @type {{path: string}} */ node) => node.path === emptyFolder);
  assert.equal(emptyNode?.parentPath, folder);
  assert.equal(emptyNode.fileCount, 0);
  for (const [slug, kind] of [[fileSlug, 's'], [bundleSlug, 'b']]) {
    const redirect = await request(origin, '/s/' + slug);
    assert.equal(redirect.status, 302);
    const target = new URL(redirect.headers.get('location') || '');
    assert.equal(target.origin, origin);
    assert.equal(target.pathname, '/share.html');
    assert.equal(target.searchParams.get(kind), slug);
    const info = await expectJson(origin, '/api/share-info' + target.search, 200);
    if (kind === 'b') {
      assert.equal(info.folderPath, folder);
      assert.equal(info.folderShare, true);
      assert.equal(info.fileCount, 1);
    }
    const file = kind === 's' ? info : info.files[0];
    assert.equal(file.fileName, fileName);
    assert.equal(file.fileSize, fileBody.length);
    const download = await request(origin, file.fileUrl);
    assert.equal(download.status, 200);
    assert.equal(digest(Buffer.from(await download.arrayBuffer())), digest(fileBody));
  }
}

assert.notEqual(process.platform, 'win32', 'run the isolated Pages rehearsal on Linux or macOS');
await access(cli);
const fixture = await mkdtemp(join(tmpdir(), 'kvault-release-recovery-'));
const site = join(fixture, 'site');
const source = join(fixture, 'source');
const snapshot = join(fixture, 'snapshot');
const replacement = join(fixture, 'replacement');
const restored = join(fixture, 'restored');
const cancel = () => interruption.abort(new Error('Recovery rehearsal was interrupted'));
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  await mkdir(site);
  const archive = join(fixture, 'site.tar');
  execFileSync('git', ['archive', '--format=tar', '--output=' + archive, 'HEAD'], { cwd: root });
  execFileSync('tar', ['-xf', archive, '-C', site]);
  assert.ok(!(await readdir(site)).some(name => /^\.dev\.vars(?:\.|$)|^\.env(?:\.|$)/.test(name) && name !== '.env.example'),
    'refusing to load deployment environment files');
  // Use only the explicit test bindings on the CLI, never project configuration.
  for (const name of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    await rm(join(site, name), { force: true });
  }
  const browser = await chromium.launch({
    ...(process.env.KVAULT_CHROMIUM ? { executablePath: process.env.KVAULT_CHROMIUM } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
  });
  try {
    const before = await withPages(site, fixture, source, async origin => {
      await activateFresh(origin);
      for (const path of [folder, emptyFolder]) {
        const result = await expectJson(origin, '/api/manage/folders', 200, { admin: true, body: { path } });
        assert.equal(result.path, path);
      }
      const upload = new FormData();
      upload.set('storageMode', 'r2');
      upload.set('folderPath', folder);
      upload.set('slug', fileSlug);
      upload.set('file', new Blob([fileBody], { type: 'text/plain' }), fileName);
      const uploaded = await expectJson(origin, '/upload', 200, { admin: true, body: upload });
      assert.ok(uploaded[0]?.src);
      const live = await expectJson(origin, '/api/manage/share-bundle', 200, {
        admin: true, body: { folderPath: folder, live: true },
      });
      assert.equal(live.folderPath, folder);
      assert.ok(live.slug);
      const importedRevision = await checkVaultBrowser(browser, origin, true);
      assert.ok(importedRevision);
      assert.equal((await expectJson(origin, upgradePath, 200, { admin: true })).phase, 'ready',
        'the test state must remain D1-authoritative before backup');
      await checkFilesAndShares(origin, live.slug);
      const vault = await expectJson(origin, vaultPath, 200, { admin: true });
      assert.equal(vault.exists, true);
      assert.equal(vault.revision, importedRevision, 'the snapshot must include the confirmed import, not an earlier empty vault');
      assert.equal(vault.envelope.context.purpose, 'sync');
      assert.doesNotMatch(JSON.stringify(vault), new RegExp(entrySecret));
      return { bundleSlug: live.slug, vault };
    });
    // Offline snapshot of all local bindings as one point in time, not a deployment or a live DB copy.
    await cp(source, snapshot, { recursive: true, errorOnExist: true, force: false });
    await withPages(site, fixture, replacement, async origin => {
      await activateFresh(origin);
      const folders = await expectJson(origin, '/api/manage/folders?fresh=1', 200, { admin: true });
      assert.deepEqual(folders.folders, []);
      await expectJson(origin, '/api/share-info?s=' + fileSlug, 404);
      await expectJson(origin, '/api/share-info?b=' + before.bundleSlug, 404);
      assert.equal((await expectJson(origin, vaultPath, 200, { admin: true })).revision, 0);
    });
    // Restore only the backup into a third persistence directory; never point at source again.
    await cp(snapshot, restored, { recursive: true, errorOnExist: true, force: false });
    await withPages(site, fixture, restored, async origin => {
      assert.equal((await expectJson(origin, upgradePath, 200, { admin: true })).phase, 'ready');
      await checkFilesAndShares(origin, before.bundleSlug);
      const vault = await expectJson(origin, vaultPath, 200, { admin: true });
      assert.equal(vault.revision, before.vault.revision);
      assert.deepEqual(vault.envelope, before.vault.envelope);
      await checkVaultBrowser(browser, origin, false);
    });
    console.log('PASS: fresh Pages state has no fixture; offline D1/KV/R2 snapshot restores D1 authority, old single-file and live folder shortlinks, SHA-256 file bytes, populated and empty folders, and Vault unlock in fresh Chromium.');
  } finally {
    await browser.close();
  }
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
  await rm(fixture, { recursive: true, force: true });
}
