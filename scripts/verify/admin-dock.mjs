// Real Chromium regression: load the actual workspace shell and local assets with fixture API data.
// Usage: CHROME_PATH=/path/to/chrome PW_CORE=/path/to/playwright-core node scripts/verify/admin-dock.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, findChrome } from './_playwright.mjs';
import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from '../browser-workspace-fixture.mjs';

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const origin = 'http://kvault-fixture.test';
const source = fileURLToPath(new URL('../../', import.meta.url));
const mime = { html:'text/html', css:'text/css', js:'text/javascript', mjs:'text/javascript', woff2:'font/woff2', svg:'image/svg+xml', png:'image/png', ico:'image/x-icon' };
const files = Array.from({ length:18 }, (_, i) => ({
  name: 'fixture-' + (i + 1) + '.txt',
  metadata: { fileName:'回归文件 ' + (i + 1) + '.txt', fileSize:i + 1, TimeStamp:1700000000000 + i },
}));
const profiles = [[320,650,true], [390,844,true], [1440,900,false]];

try {
  for (const [width, height, mobile] of profiles) {
    const context = await browser.newContext({ viewport:{width,height}, isMobile:mobile, hasTouch:mobile });
    const reads = [];
    let settings = { guest:{ enabled:true }, thumb:{ enabled:true, available:['kv'] } };
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        const method = route.request().method();
        reads.push([url.pathname, method]);
        if (method === 'POST' && url.pathname === '/api/manage/settings') {
          settings = { ...settings, ...route.request().postDataJSON() };
        }
        const json = {
          '/api/auth/check': { authenticated:true, authRequired:true },
          '/api/manage/list': { keys:files, after:null },
          '/api/admin/d1-upgrade': { phase:'ready' },
          '/api/admin/tokens': { success:true, tokens:[] },
          '/api/manage/settings': settings,
          '/api/manage/usage': { success:true, configured:true },
        }[url.pathname] ?? { keys:[], folders:[], shares:[], bundles:[], tokens:[], items:[] };
        return route.fulfill({ json });
      }
      const path = workspaceFixtureFile(url.pathname).slice(1);
      try { return await route.fulfill({ body:historicDocumentBytes(path) ?? await readFile(source + path), contentType:mime[path.split('.').pop()] || 'application/octet-stream' }); }
      catch { return route.fulfill({ status:404, body:'' }); }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/admin/files');
    const dock = page.getByRole('navigation', { name:'后台板块' });
    const slot = n => dock.locator('[data-dock-slot="' + n + '"]');
    await dock.waitFor();
    assert.deepEqual(await dock.getByRole('button').allTextContents().then(s => s.map(x => x.trim())), ['文件','分享','设置','传输']);
    assert.equal(await slot(0).getAttribute('aria-current'), 'page');
    const rect = await dock.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= height, 'navigation fits the viewport');
    assert.ok(rect.height <= 62, 'navigation stays compact');
    for (let n = 0; n < 4; n++) assert.ok((await slot(n).boundingBox()).height >= 44, 'tap target is at least 44px');
    for (const [n, route] of [[1,'shares'],[3,'transfers'],[2,'system'],[0,'files']]) {
      if (mobile) await slot(n).tap();
      else { await slot(n).focus(); await page.keyboard.press('Enter'); }
      await page.waitForURL(url => url.pathname === '/admin/' + route);
      await slot(n).and(dock.locator('[aria-current="page"]')).waitFor();
      assert.equal(await dock.locator('[aria-current]').count(), 1);
    }
    await page.goBack();
    await slot(2).and(dock.locator('[aria-current="page"]')).waitFor();
    await page.getByRole('link', { name:/存储与传输/ }).click();
    const storage = page.getByRole('region', {name:'存储与上传'});
    await storage.getByRole('heading', { name:'存储与上传' }).waitFor();
    await storage.getByText('图片缩略图', { exact:true }).waitFor();
    const beforeUsage = reads.filter(([path]) => path === '/api/manage/usage').length;
    assert.equal(beforeUsage, 0, 'usage is lazy');
    await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/manage/usage'),
      storage.getByRole('button', { name:'用量监控' }).click(),
    ]);
    const settingsReadStart = reads.length;
    const oldBookmark = origin + '/admin/storage?from=bookmark';
    await page.goto(oldBookmark);
    await storage.getByText('自动生成缩略图', { exact:true }).waitFor();
    assert.equal(page.url(), oldBookmark, 'old address and query remain valid in the workspace');
    assert.equal(await slot(2).getAttribute('aria-current'), 'page');
    assert.deepEqual(reads.slice(settingsReadStart).filter(([path]) => path === '/api/manage/settings'), [['/api/manage/settings','GET']]);
    assert.ok((await storage.boundingBox()).y < height / 2, 'old link scrolls to the moved options');
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path:process.env.SCREENSHOT_DIR + '/admin-storage-settings-' + width + '.png' });
    const persistToggle = async (label, group) => {
      const toggle = page.getByRole('switch', { name:label });
      await toggle.waitFor({ state:'attached' });
      assert.equal(await toggle.isChecked(), true);
      const save = page.waitForResponse(r => new URL(r.url()).pathname === '/api/manage/settings' && r.request().method() === 'POST');
      await toggle.focus();
      await page.keyboard.press('Space');
      assert.equal((await save).request().postDataJSON()[group].enabled, false);
      await page.reload();
      await toggle.waitFor({ state:'attached' });
      assert.equal(await toggle.isChecked(), false);
    };
    await persistToggle('自动生成缩略图', 'thumb');
    await page.goto(origin + '/admin/system#security-settings');
    await persistToggle('允许访客上传', 'guest');
    await page.goto(origin + '/admin/trash');
    assert.equal(await slot(0).getAttribute('aria-current'), 'true');
    await slot(0).click();
    await page.waitForURL(url => url.pathname === '/admin/files');

    const light = await dock.evaluate(el => getComputedStyle(el).backgroundColor);
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await page.waitForFunction(color => getComputedStyle(document.querySelector('.kv-bottom-dock')).backgroundColor !== color, light);
    await page.evaluate(() => document.documentElement.dataset.theme = 'light');
    await page.emulateMedia({ reducedMotion:'reduce' });
    assert.equal(await dock.locator('.dock__indicator').evaluate(el => getComputedStyle(el).transitionDuration), '0s');

    // The flat selection indicator still follows a horizontal drag and selects the destination.
    const start = await slot(0).boundingBox(); const end = await slot(2).boundingBox();
    const y = start.y + start.height / 2;
    await page.mouse.move(start.x + start.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, y, { steps:10 });
    await page.mouse.up();
    await page.waitForURL(url => url.pathname === '/admin/system');
    await page.goto(origin + '/admin/files');

    await page.getByRole('button', { name:'选择', exact:true }).click();
    const batch = page.locator('.batch-dock');
    await batch.waitFor();
    await page.waitForFunction(() => {
      const batch = document.querySelector('.batch-dock');
      const dock = document.querySelector('.kv-bottom-dock');
      return batch && dock && batch.getBoundingClientRect().bottom + 4 <= dock.getBoundingClientRect().top;
    });
    await page.locator('[data-file-entry]').last().waitFor();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = await page.locator('[data-file-entry]').last().boundingBox();
    assert.ok(last.y + last.height <= (await batch.boundingBox()).y, 'last row scrolls above the batch dock');
    await batch.getByRole('button', { name:'退出选择' }).click();
    await batch.waitFor({ state:'detached' });
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= width + 1);
    assert.deepEqual(errors, []);
    if (process.env.SCREENSHOT_DIR) {
      await page.evaluate(() => window.scrollTo(0,0));
      await page.screenshot({ path:process.env.SCREENSHOT_DIR + '/admin-dock-' + width + '.png' });
    }
    console.log('PASS', width + '×' + height, 'layout, tap targets, history, active state, theme, drag, batch clearance');
    await context.close();
  }
} finally {
  await browser.close();
}
