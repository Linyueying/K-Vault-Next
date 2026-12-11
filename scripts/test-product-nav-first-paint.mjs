import { readPageSource, fixtureAsset } from './source-pages.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => path.endsWith('.html') ? readPageSource(path) : readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function section(html, opener, closer) {
  const start = html.indexOf(opener);
  assert.notEqual(start, -1, opener);
  const end = html.indexOf(closer, start + opener.length);
  assert.notEqual(end, -1, closer);
  return html.slice(start, end);
}

test('boot-only header styles require the existing product marker and do not match promo', () => {
  const css = read('assets/css/design-system.css');
  assert.match(css, /html\[data-product-corners\] \.kv-header\s*\{\s*animation: none/);
  assert.match(css, /html\[data-product-corners\] \.kv-nav:not\(\.is-pill-interacting\) \.kv-nav__pill\s*\{\s*transition: none/);
  assert.doesNotMatch(read('promo.html'), /<html[^>]*data-product-corners/);
  for (const name of ['index', 'upload', 'admin', 'vault', 'share', 'show', 'webdav']) {
    assert.match(read(name + '.html'), /<html[^>]*data-product-corners/);
  }
});

test('upload, portal and preview navigation use inline glyphs, not the font', () => {
  const upload = read('upload.html');
  const queueTools = section(upload, '<div class="quick-actions upload-tools"', '</div>');
  assert.doesNotMatch(queueTools,/\bfa-|<i\b/);
  assert.equal([...queueTools.matchAll(/<svg\b[^>]*aria-hidden="true"[^>]*focusable="false"/g)].length,5);
  assert.deepEqual([...queueTools.matchAll(/data-upload-tool="(\w+)"/g)].map(match => match[1]), ['options','history','menu']);
  const transferLink = queueTools.match(/<a\b[^>]*href="\/admin\/transfers"[^>]*>/)?.[0];
  assert.ok(transferLink, 'genuine href supports browser open-in-new-tab');
  assert.doesNotMatch(transferLink, /target="_blank"/, 'normal clicks stay in the same work and queue');
  assert.match(queueTools, /href="\/admin\/transfers" target="_blank" rel="noopener"[^>]*aria-label="在新标签页查看传输"/, 'explicit independent viewer remains available');
  assert.doesNotMatch(upload, /class="dock kv-bottom-dock/);
  const portalDock = section(read('index2.html'), '<nav class="dock"', '</nav>');
  const reader = section(read('preview.html'), '<header class="ql-reader-bar">', '</header>');
  const homeDock = section(read('index.html'), '<nav class="dock kv-bottom-dock', '</nav>');
  const adminDock = section(read('admin.html'), '<nav class="dock kv-bottom-dock', '</nav>');
  for (const [markup,count] of [[homeDock,3],[adminDock,3],[portalDock,6],[reader,4]]) {
    assert.doesNotMatch(markup,/\bfa-|<i\b/);
    assert.equal([...markup.matchAll(/<svg\b[^>]*aria-hidden="true"[^>]*focusable="false"/g)].length,count);
  }
  for (const dock of [homeDock,adminDock]) {
    assert.deepEqual([...dock.matchAll(/<a [^>]*href="([^"]+)"/g)].map(m=>m[1]), ['/','/admin/files','/admin/system']);
    assert.doesNotMatch(dock, /class="dock[^"]*\bglass\b/);
  }

  assert.match(read('assets/css/design-system.css'), /\.kv-bottom-dock \.dock__btn:not\(\.active\):hover\s*\{background:var\(--kv-dock-hover\)\}/);
  assert.doesNotMatch(read('assets/css/index.css'), /\.dock__btn:hover \.lucide-ico/);
});

test('the portal keeps all three command glyphs ready without replacing them with font markup', () => {
  const html = read('index2.html');
  for (const name of ['search', 'airdrop', 'url']) assert.match(html, new RegExp('data-omni-icon="' + name + '"'));
  assert.match(html, /src="\/assets\/js\/index2-page\.js"/);
  const behavior = read('assets/js/index2-page.js');
  assert.match(behavior, /\.dataset\.omniIcon !== det\.kind/);
  assert.doesNotMatch(behavior, /ico\.innerHTML\s*=/);
});

test('browser: home and admin share the three-link dock; advanced upload tools stay beside the queue',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER}, async () => {
    const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
    const origin = 'http://127.0.0.1:49362';
    const types = {html:'text/html',css:'text/css',js:'application/javascript',mjs:'application/javascript',svg:'image/svg+xml',woff2:'font/woff2'};
    const labels = ['首页','文件','设置'];
    try {
      for (const [width, theme] of [[1280,'light'],[390,'dark'],[320,'light']]) {
        const context = await browser.newContext({viewport:{width,height:820},colorScheme:theme,reducedMotion:'reduce'});
        try {
          await context.addInitScript(theme => {
            localStorage.setItem('kvChunkLaunchSeen:v1','1');
            localStorage.setItem('theme',theme);
          },theme);
          const page = await context.newPage();
          const admin = await context.newPage();
          const upload = await context.newPage();
          await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort();
            if (url.pathname === '/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true,success:true}});
            if (url.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
            if (url.pathname === '/api/manage/list') return route.fulfill({json:{success:true,files:[],folders:[],total:0,hasMore:false}});
            if (url.pathname.startsWith('/api/')) return route.fulfill({json:{success:true}});
            const file = url.pathname === '/' ? 'index.html' : url.pathname.startsWith('/admin/') ? 'admin.html' : url.pathname.slice(1);
            if (!['index.html','admin.html','upload.html'].includes(file) && !file.startsWith('assets/')) return route.fulfill({status:404});
            try {
              const ext = file.split('.').pop();
              return await route.fulfill({body:readFileSync(new URL('../' + fixtureAsset(file), import.meta.url)),contentType:types[ext] || 'application/octet-stream'});
            } catch { return route.fulfill({status:404}); }
          });
          await Promise.all([page.goto(origin+'/'),admin.goto(origin+'/admin/files'),upload.goto(origin+'/upload.html')]);
          page.setDefaultTimeout(9_000);
          await page.bringToFront();
          const dock = page.getByRole('navigation',{name:'主导航'});
          const reference = admin.getByRole('navigation',{name:'主导航'});
          await Promise.all([dock.waitFor(),reference.waitFor()]);
          const measure = nav => nav.evaluate(el => {
            const box = el.getBoundingClientRect(), style = getComputedStyle(el);
            const button = el.querySelector('a'), control = getComputedStyle(button);
            const selected = el.querySelector('.dock__indicator'), indicator = getComputedStyle(selected);
            return {
              appearance: [style.backgroundColor,style.borderTopColor,style.borderRadius,style.boxShadow,style.columnGap,
                control.borderRadius,control.flexDirection,control.minHeight,indicator.backgroundColor],
              box: [box.x,box.y,box.width,box.height],
              fits: box.left >= -1 && box.right <= innerWidth + 1 && [...el.querySelectorAll('a')].every(
                item => item.getBoundingClientRect().height >= 44 && item.scrollWidth <= item.clientWidth + 1),
              theme: document.documentElement.dataset.theme,
            };
          });
          const actual = await measure(dock);
          const expected = await measure(reference);
          assert.deepEqual(actual.appearance,expected.appearance, 'both pages render the same shell and indicator');
          assert.deepEqual(actual.box,expected.box, 'fixed location and size match the reference');
          assert.equal(actual.theme,theme);
          assert.equal(actual.fits,true);
          for (const nav of [dock,reference]) {
            assert.deepEqual(await nav.getByRole('link').allTextContents().then(items=>items.map(s=>s.trim())),labels);
            const focusedPage = nav===dock ? page : admin;
            await focusedPage.bringToFront();
            await nav.getByRole('link').first().focus();
            await focusedPage.keyboard.press('ArrowRight');
            assert.equal(await focusedPage.evaluate(()=>document.activeElement.innerText),'文件');
            await focusedPage.keyboard.press('End');
            assert.equal(await focusedPage.evaluate(()=>document.activeElement.innerText),'设置');
            await focusedPage.keyboard.press('Home');
            assert.equal(await focusedPage.evaluate(()=>document.activeElement.innerText),'首页');
          }
          assert.equal(await dock.locator('[aria-current="page"]').innerText(),'首页');
          assert.equal(await reference.locator('[aria-current="page"]').innerText(),'文件');
          await upload.bringToFront();
          const tools = upload.getByRole('group',{name:'队列工具'});
          for (const name of ['本地历史','上传选项','更多工具']) {
            const button = tools.getByRole('button',{name,exact:true});
            await button.focus();
            await button.press('Enter');
            const dialog = upload.getByRole('dialog',{name:'上传台菜单'});
            await dialog.waitFor();
            await upload.keyboard.press('Escape');
            await dialog.waitFor({state:'hidden'});
            assert.ok(await button.evaluate(el => document.activeElement === el));
          }
          await admin.bringToFront();
          await admin.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
          await admin.waitForFunction(() => document.querySelector('#app').classList.contains('is-booted'));
          const panel = name => admin.locator('main.section-host > [data-section="' + name + '"]');
          const slots = reference.getByRole('link');
          const search = panel('files').getByRole('searchbox');
          assert.equal(await panel('files').evaluate(el => getComputedStyle(el).animationName), 'none', 'direct entry stays static');
          await search.fill('保留搜索');
          const motion = width === 320 ? 'none' : 'fadeIn';
          await admin.locator('main.section-host').evaluate(host => {
            host.addEventListener('animationstart', e => {
              if (e.target.parentElement === host && e.animationName === 'fadeIn') {
                host.dataset.fadeCount = String(Number(host.dataset.fadeCount || 0) + 1);
              }
            });
          });
          let expectedFades = 0;
          for (const [index, name, selector] of [[1,'shares','[data-workspace-section="shares"][href="/admin/shares"]'],[1,'transfers','[data-workspace-section="transfers"]'],[2,'system',null],[1,'files',null]]) {
            if (selector) await admin.locator(selector).click();
            else await slots.nth(index).click();
            await panel(name).waitFor();
            assert.equal(await panel(name).evaluate(el => getComputedStyle(el).animationName), motion);
            if (motion !== 'none') await admin.waitForFunction(count =>
              Number(document.querySelector('main.section-host').dataset.fadeCount || 0) === count, ++expectedFades);
            assert.equal(await slots.nth(index).getAttribute('aria-current'), 'page');
            assert.deepEqual((await measure(reference)).box, expected.box, 'the dock never moves with the content');
          }
          assert.equal(await search.inputValue(), '保留搜索', 'switching does not remount the file panel');

          await admin.locator('[href="/admin/shares"][data-workspace-section]').focus();
          await admin.keyboard.press('Enter');
          await panel('shares').waitFor();
          assert.equal(await panel('shares').evaluate(el => getComputedStyle(el).animationName), motion);
          await admin.evaluate(() => {
            document.querySelector('[data-dock-slot="2"]').click();
            document.querySelector('[data-dock-slot="1"]').click();
            document.querySelector('[data-workspace-section="transfers"]').click();
          });
          await panel('transfers').waitFor();
          assert.equal(await admin.locator('main.section-host > [data-section]:visible').count(), 1);
          assert.equal(await panel('transfers').evaluate(el => getComputedStyle(el).transform), 'none');
          await admin.goBack();
          await panel('files').waitFor();
          assert.equal(await panel('files').evaluate(el => getComputedStyle(el).animationName), 'none');
          if (motion === 'none') assert.equal(await admin.locator('main.section-host').getAttribute('data-fade-count'), null);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  });
