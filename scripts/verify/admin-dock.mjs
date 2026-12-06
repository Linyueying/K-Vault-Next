// Real Chromium regression: render the admin page and its local assets with fake API data.
// Usage: CHROME_PATH=/path/to/chrome PW_CORE=/path/to/playwright-core node scripts/verify/admin-dock.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, findChrome } from './_playwright.mjs';

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const origin = 'http://kvault-fixture.test';
const source = fileURLToPath(new URL('../../', import.meta.url));
const mime = { html:'text/html', css:'text/css', js:'text/javascript', woff2:'font/woff2', svg:'image/svg+xml', png:'image/png', ico:'image/x-icon' };
const files = Array.from({ length:18 }, (_, i) => ({
  name: 'fixture-' + (i + 1) + '.txt',
  metadata: { fileName:'回归文件 ' + (i + 1) + '.txt', fileSize:i + 1, TimeStamp:1700000000000 + i },
}));
const profiles = [[320,650,true], [390,844,true], [1440,900,false]];

try {
  for (const [width, height, mobile] of profiles) {
    const context = await browser.newContext({ viewport:{width,height}, isMobile:mobile, hasTouch:mobile });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        const json = url.pathname === '/api/manage/list' ? { keys:files } : { keys:[], folders:[], shares:[], bundles:[], tokens:[], items:[] };
        return route.fulfill({ json });
      }
      const path = /^\/admin(?:\/|$)/.test(url.pathname) ? 'admin.html' : url.pathname.slice(1);
      try { return await route.fulfill({ body:await readFile(source + path), contentType:mime[path.split('.').pop()] || 'application/octet-stream' }); }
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
    assert.deepEqual(await dock.getByRole('button').allTextContents().then(s => s.map(x => x.trim())), ['文件','分享','存储','设置']);
    assert.equal(await slot(0).getAttribute('aria-current'), 'page');
    const rect = await dock.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= height, 'navigation fits the viewport');
    assert.ok(rect.height <= 62, 'navigation stays compact');
    for (let n = 0; n < 4; n++) assert.ok((await slot(n).boundingBox()).height >= 44, 'tap target is at least 44px');
    for (const [n, route] of [[1,'shares'],[2,'storage'],[3,'system'],[0,'files']]) {
      if (mobile) await slot(n).tap();
      else { await slot(n).focus(); await page.keyboard.press('Enter'); }
      await page.waitForURL(url => url.pathname === '/admin/' + route);
      assert.equal(await slot(n).getAttribute('aria-current'), 'page');
      assert.equal(await dock.locator('[aria-current]').count(), 1);
    }
    await page.goBack();
    assert.equal(await slot(3).getAttribute('aria-current'), 'page');
    await page.goto(origin + '/admin/trash');
    assert.equal(await slot(0).getAttribute('aria-current'), 'true');
    await slot(0).click();
    await page.waitForURL(url => url.pathname === '/admin/files');

    const light = await dock.evaluate(el => getComputedStyle(el).backgroundColor);
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await page.waitForFunction(color => getComputedStyle(document.querySelector('.admin-dock')).backgroundColor !== color, light);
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
    await page.waitForURL(url => url.pathname === '/admin/storage');
    await page.goto(origin + '/admin/files');

    await page.getByRole('button', { name:'选择', exact:true }).click();
    const batch = page.locator('.batch-dock');
    await batch.waitFor();
    assert.ok((await batch.boundingBox()).y + (await batch.boundingBox()).height + 4 <= (await dock.boundingBox()).y, 'batch actions do not cover navigation');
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
