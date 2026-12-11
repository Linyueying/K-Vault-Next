import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';

const browserOnly = { skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 40_000 };
const name = 'workbench-fixture.txt';
const bytes = Buffer.from('synthetic loopback upload and download\u0000bytes', 'utf8');
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript',
  css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png',
  webp: 'image/webp', ico: 'image/x-icon' };
const inFiles = page => page.locator('[data-section="files"]');
const entries = page => inFiles(page).getByRole('list', { name: '文件和文件夹' });
const fileKey = 'r2:' + name;

async function capture(page, width, surface) {
  const output = process.env.KVAULT_WORKBENCH_SCREENSHOTS;
  if (!output || width !== 390) return;
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: join(output, width + '-' + surface + '.png'), animations: 'disabled' });
}

function record(fileName, folderPath, fileSize) {
  return { name: 'r2:' + fileName, metadata: { fileName, folderPath, fileSize, storageType: 'r2' } };
}

async function scenario(t, width, { authStatus = 200, authenticated = true } = {}) {
  const calls = [], faults = [], errors = [];
  const uploads = new Map();
  const files = [record('目录原有.txt', '资料', 8)];
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(pathname);
    const method = req.method;
    const reply = (data, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    calls.push({ method, path });
    try {
      if (path === '/api/auth/check') {
        return authStatus === 200 ? reply({ authRequired: true, authenticated }) :
          reply({ authRequired: true, authenticated: false, error: 'fixture auth' }, authStatus);
      }
      if (path === '/api/site-branding') return reply({ siteName: 'K-Vault-Next 测试' });
      if (path === '/api/status') return reply({ r2: { configured: true }, telegram: { configured: false } });
      if (path === '/api/admin/d1-upgrade') return reply({ phase: 'ready' });
      if (path === '/api/manage/list') return reply({ keys: files, after: null });
      if (path === '/api/manage/folders') return reply({ folders: [{ path: '资料' }] });
      if (path === '/api/manage/upload/options') return reply({
        options: [{ id: 'r2', label: 'R2', maxBytes: 1024 * 1024, directThreshold: 1024 * 1024 }],
      });
      if (path === '/api/manage/upload/direct' && method === 'POST') {
        const request = new Request('http://localhost' + pathname, { method, headers: req.headers, body: req, duplex: 'half' });
        const form = await request.formData();
        const file = form.get('file');
        assert.ok(file instanceof File);
        assert.equal(file.name, name);
        assert.equal(form.get('folderPath'), '资料');
        assert.equal(form.get('storageMode'), 'r2');
        const received = Buffer.from(await file.arrayBuffer());
        uploads.set(fileKey, received);
        files.push(record(name, '资料', received.length));
        return reply([{ src: '/file/' + encodeURIComponent(fileKey) }]);
      }
      if (path === '/file/' + fileKey && uploads.has(fileKey) && ['GET', 'HEAD'].includes(method)) {
        const uploaded = uploads.get(fileKey);
        return res.writeHead(200, {
          'content-type': 'application/octet-stream', 'content-length': uploaded.length,
          'content-disposition': 'attachment; filename="' + name + '"',
        }).end(method === 'HEAD' ? undefined : uploaded);
      }
      if (path === '/api/upload-metrics' && method === 'POST') {
        req.resume();
        return res.writeHead(204).end();
      }
      if (method !== 'GET' && method !== 'HEAD') {
        faults.push('unexpected write: ' + method + ' ' + path);
        return res.writeHead(405).end();
      }
      if (path.startsWith('/api/')) return reply({ success: true });
      const file = path === '/' ? 'index.html' : /^\/admin(?:\/files)?$/.test(path) ? 'admin.html' :
        path === '/login' ? 'login.html' : path.slice(1);
      if (!/^(?:index\.html|workbench-home\.html|admin\.html|login\.html|assets\/[\w./-]+)$/.test(file)
          || file.split('/').includes('..')) return res.writeHead(404).end();
      const body = await readFile(new URL('../' + file, import.meta.url)).catch(() => null);
      if (!body) return res.writeHead(404).end();
      return res.writeHead(200, { 'content-type': mime[file.split('.').pop()] || 'application/octet-stream' }).end(body);
    } catch (error) {
      faults.push(path + ': ' + error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width, height: 820 }, isMobile: width < 400,
    hasTouch: width < 400, reducedMotion: 'reduce', colorScheme: width < 400 ? 'dark' : 'light', acceptDownloads: true });
  await context.route(url => url.origin !== origin, route => route.abort());
  await context.addInitScript(dark => {
    localStorage.setItem('theme', dark ? 'dark' : 'light');
    localStorage.setItem('adminViewMode', 'list');
  }, width < 400);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on('pageerror', error => errors.push(error.message));
  return { page, origin, calls, faults, errors, uploads };
}

for (const width of [390, 1100]) {
  test('workbench: current-folder upload and byte-for-byte download at ' + width + 'px', browserOnly, async t => {
    const { page, origin, calls, faults, errors, uploads } = await scenario(t, width);
    await page.goto(origin + '/');
    await page.locator('#workbench-root[data-v-app]').waitFor({ state: 'attached' });
    assert.equal(calls.filter(c => c.path === '/assets/workbench-build/index.js').length, 1);
    if (width === 390) {
      const quick = page.getByRole('link', { name: '上传文件', exact: true });
      await quick.waitFor();
      await capture(page, width, 'home');
      await quick.click();
      const rootModal = page.getByRole('dialog', { name: '上传文件', exact: true });
      await rootModal.getByText('目标目录：根目录').waitFor();
      assert.equal(new URL(page.url()).searchParams.has('upload'), false, 'consume Home intent once');
      await rootModal.getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('#workbench-dock').getByRole('link', { name: '首页', exact: true }).click();
    }
    const gotoFiles = page.locator('a[href="/?view=files"], a[href="/index.html?view=files"]');
    await gotoFiles.filter({ visible: true }).first().click();
    const folder = entries(page).getByRole('listitem', { name: '资料，文件夹' });
    await folder.click();
    await entries(page).getByText('目录原有.txt', { exact: true }).waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    assert.equal(calls.filter(c => c.path === '/assets/vendor/vue.global.prod.min.js').length, 1, 'share one Vue runtime with the old file page');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await capture(page, width, 'files');

    await inFiles(page).locator('.file-upload-trigger').click();
    const modal = page.getByRole('dialog', { name: '上传文件', exact: true });
    await modal.getByText('目标目录：资料').waitFor();
    await modal.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: bytes });
    await modal.getByRole('listitem').getByText(name, { exact: true }).waitFor();
    await capture(page, width, 'upload');
    await modal.getByRole('button', { name: '开始上传', exact: true }).click();
    await modal.getByText('已上传', { exact: true }).waitFor();
    assert.deepEqual(uploads.get(fileKey), bytes);
    await modal.getByRole('button', { name: '关闭', exact: true }).click();

    const row = entries(page).getByRole('listitem', { name, exact: true });
    await row.getByRole('button', { name: name + '的更多操作' }).click();
    const actions = page.getByRole('dialog', { name: name + '的操作', exact: true });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 8_000 }),
      actions.getByRole('menuitem', { name: '下载', exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), name);
    assert.deepEqual(await readFile(await download.path()), bytes);
    assert.equal(calls.filter(c => c.method === 'POST' && c.path === '/api/manage/upload/direct').length, 1);
    assert.equal(calls.filter(c => c.method === 'GET' && c.path === '/file/' + fileKey).length, 1);
    assert.equal(calls.filter(c => c.path === '/api/manage/settings').length, 0, 'does not initialize Settings');
    assert.deepEqual(faults, []);
    assert.deepEqual(errors, []);
  });
}

for (const status of [200, 401, 503]) {
  test('workbench: file pane fails closed on signed-out auth HTTP ' + status, browserOnly, async t => {
    const { page, origin, calls, faults, errors } = await scenario(t, 390, { authStatus: status, authenticated: false });
    await page.goto(origin + '/?view=files');
    await page.waitForFunction(() => {
      const message = document.getElementById('workbench-status')?.innerText ||
        document.body.innerText;
      return location.pathname.startsWith('/login') ||
        (/登录|重试|不可用|失败|无法|检查权限/.test(message) && !/正在/.test(message));
    });
    assert.ok(calls.some(c => c.path === '/api/auth/check'));
    assert.equal(await inFiles(page).isVisible(), false);
    assert.equal(calls.some(c => /^\/api\/(?:manage|admin)\b/.test(c.path)), false);
    assert.deepEqual(faults, []);
    assert.deepEqual(errors, []);
  });
}
