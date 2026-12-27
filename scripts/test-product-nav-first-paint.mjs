import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import { readPageSource } from './source-pages.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function section(html, opener, closer) {
  const start = html.indexOf(opener);
  assert.notEqual(start, -1, opener);
  const end = html.indexOf(closer, start + opener.length);
  assert.notEqual(end, -1, closer);
  return html.slice(start, end);
}

test('boot-only header styles require the existing product marker and do not match promo', async () => {
  const css = read('assets/css/design-system.css');
  assert.match(css, /html\[data-product-corners\] \.kv-header\s*\{\s*animation: none/);
  assert.match(css, /html\[data-product-corners\] \.kv-nav:not\(\.is-pill-interacting\) \.kv-nav__pill\s*\{\s*transition: none/);
  assert.doesNotMatch(read('promo.html'), /<html[^>]*data-product-corners/);
  for (const name of ['index', 'upload', 'admin', 'vault', 'share', 'show', 'webdav']) {
    assert.match(await readPageSource(name + '.html'), /<html[^>]*data-product-corners/);
  }
});

test('standalone Vault has a direct workbench return instead of legacy global navigation', () => {
  const header = section(read('vault.html'), '<header ', '</header>');
  assert.doesNotMatch(header, /<nav\b|data-kv-nav-toggle|history\.back/);
  assert.match(header, /<a\b[^>]*href="\/"[^>]*aria-label="返回工作台"[^>]*>\s*<svg\b[^>]*aria-hidden="true"/);
  for (const control of ['@click="lock"', '@click="logout"', 'data-theme-toggle']) {
    assert.ok(header.includes(control), control);
  }
});

test('upload, portal and preview navigation use inline glyphs, not the font', async () => {
  const uploadDock = section(await readPageSource('upload.html'), '<nav v-if="!transferRetryId" class="dock', '</nav>');
  const portalDock = section(read('index2.html'), '<nav class="dock"', '</nav>');
  const reader = section(read('preview.html'), '<header class="ql-reader-bar">', '</header>');
  for (const [markup, count] of [[uploadDock, 4], [portalDock, 6], [reader, 4]]) {
    assert.doesNotMatch(markup, /\bfa-|<i\b/);
    assert.equal([...markup.matchAll(/<svg\b[^>]*aria-hidden="true"[^>]*focusable="false"/g)].length, count);
  }
  assert.doesNotMatch(read('assets/css/index.css'), /#app:not\(\.is-booted\)\s+\.dock\s*\{/);
  const adminDock = section(await readPageSource('admin.html'), '<nav class="dock kv-bottom-dock', '</nav>');
  for (const dock of [uploadDock, adminDock]) {
    assert.match(dock, /class="dock[^"]*\bkv-bottom-dock\b/);
    assert.match(dock, /@keydown="onDockNavKey"/);
    assert.doesNotMatch(dock, /class="dock[^"]*\bglass\b/);
  }
  assert.match(read('assets/css/design-system.css'), /\.kv-bottom-dock \.dock__btn:not\(\.active\):hover\s*\{background:var\(--kv-dock-hover\)\}/);
  assert.doesNotMatch(read('assets/css/index.css'), /\.dock__btn:hover \.lucide-ico/);
});

test('the portal keeps all three command glyphs ready without replacing them with font markup', () => {
  const html = read('index2.html');
  for (const name of ['search', 'airdrop', 'url']) assert.match(html, new RegExp('data-omni-icon="' + name + '"'));
  assert.match(html, /\.dataset\.omniIcon !== det\.kind/);
  assert.doesNotMatch(html, /ico\.innerHTML\s*=/);
});

test('browser: upload and admin use the same bottom dock and upload keeps its own destinations',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER}, async () => {
    const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
    const origin = 'http://127.0.0.1:49362';
    const types = {html:'text/html',css:'text/css',js:'application/javascript',mjs:'application/javascript',svg:'image/svg+xml',woff2:'font/woff2'};
    const labels = ['上传','上传设置','本地历史','更多功能'];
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
          await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort();
            if (url.pathname === '/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true,success:true}});
            if (url.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
            if (url.pathname === '/api/manage/list') return route.fulfill({json:{success:true,files:[],folders:[],total:0,hasMore:false}});
            if (url.pathname.startsWith('/api/')) return route.fulfill({json:{success:true}});
            const file = workspaceFixtureFile(url.pathname).slice(1);
            if (!['index.html','admin.html','upload.html'].includes(file) && !file.startsWith('assets/')) return route.fulfill({status:404});
            try {
              const ext = file.split('.').pop();
              return await route.fulfill({body:historicDocumentBytes(file) ?? readFileSync(new URL('../' + file, import.meta.url)),contentType:types[ext] || 'application/octet-stream'});
            } catch { return route.fulfill({status:404}); }
          });
          await Promise.all([page.goto(origin+'/upload.html'),admin.goto(origin+'/admin/files')]);
          page.setDefaultTimeout(9_000);
          await page.bringToFront();
          const dock = page.getByRole('navigation',{name:'上传台导航'});
          const reference = admin.getByRole('navigation',{name:'后台板块'});
          await Promise.all([dock.waitFor(),reference.waitFor()]);
          const measure = nav => nav.evaluate(el => {
            const box = el.getBoundingClientRect(), style = getComputedStyle(el);
            const button = el.querySelector('button'), control = getComputedStyle(button);
            const selected = el.querySelector('.dock__indicator'), indicator = getComputedStyle(selected);
            return {
              appearance: [style.backgroundColor,style.borderTopColor,style.borderRadius,style.boxShadow,style.columnGap,
                control.borderRadius,control.flexDirection,control.minHeight,indicator.backgroundColor],
              box: [box.x,box.y,box.width,box.height],
              fits: box.left >= -1 && box.right <= innerWidth + 1 && [...el.querySelectorAll('button')].every(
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
          assert.deepEqual(await dock.getByRole('button').allTextContents().then(items=>items.map(s=>s.trim())),labels);
          assert.equal(await dock.getByRole('button',{name:'上传',exact:true}).getAttribute('aria-current'),'page');
          const upload = dock.getByRole('button',{name:'上传',exact:true});
          await upload.focus();
          await upload.press('ArrowRight');
          assert.equal(await page.evaluate(()=>document.activeElement.innerText),'上传设置');
          assert.equal(await dock.locator('[aria-current="page"]').innerText(),'上传');
          await page.keyboard.press('End');
          assert.equal(await page.evaluate(()=>document.activeElement.innerText),'更多功能');
          await page.keyboard.press('Home');
          assert.equal(await page.evaluate(()=>document.activeElement.innerText),'上传');
          await dock.getByRole('button',{name:'本地历史'}).click();
          await page.getByRole('dialog',{name:'上传台菜单'}).waitFor();
          assert.equal(await dock.getByRole('button',{name:'本地历史'}).getAttribute('aria-current'),'true');
          await page.keyboard.press('Escape');
          await page.getByRole('dialog',{name:'上传台菜单'}).waitFor({state:'hidden'});
          assert.equal(await dock.locator('[aria-current="page"]').innerText(),'上传');
          const left = await upload.boundingBox();
          const right = await dock.getByRole('button',{name:'上传设置'}).boundingBox();
          const x = left.x+left.width/2, y = left.y+left.height/2;
          await page.mouse.move(x,y);
          await page.mouse.down();
          await page.mouse.move(x+10,y);
          await page.mouse.move(right.x+right.width/2+10,y,{steps:4});
          await page.mouse.up();
          await page.getByRole('dialog',{name:'上传台菜单'}).waitFor();
          assert.equal(await dock.getByRole('button',{name:'上传设置'}).getAttribute('aria-current'),'true');
          await admin.bringToFront();
          await admin.emulateMedia({ reducedMotion: width === 320 ? 'reduce' : 'no-preference' });
          await admin.waitForFunction(() => document.querySelector('#app.is-booted, #admin-app.is-booted') !== null);
          const panel = name => admin.locator('main.section-host > [data-section="' + name + '"]');
          const slots = reference.getByRole('button');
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
          for (const [index, name] of [[1,'shares'],[2,'system'],[3,'transfers'],[0,'files']]) {
            await slots.nth(index).click();
            await panel(name).waitFor();
            assert.equal(await panel(name).evaluate(el => getComputedStyle(el).animationName), motion);
            if (motion !== 'none') await admin.waitForFunction(count =>
              Number(document.querySelector('main.section-host').dataset.fadeCount || 0) === count, ++expectedFades);
            assert.equal(await slots.nth(index).getAttribute('aria-current'), 'page');
            assert.deepEqual((await measure(reference)).box, expected.box, 'the dock never moves with the content');
          }
          assert.equal(await search.inputValue(), '保留搜索', 'switching does not remount the file panel');

          await slots.nth(1).focus();
          await admin.keyboard.press('Enter');
          await panel('shares').waitFor();
          assert.equal(await panel('shares').evaluate(el => getComputedStyle(el).animationName), motion);
          await admin.evaluate(() => {
            document.querySelector('[data-dock-slot="2"]').click();
            document.querySelector('[data-dock-slot="3"]').click();
          });
          await panel('transfers').waitFor();
          assert.equal(await admin.locator('main.section-host > [data-section]:visible').count(), 1);
          assert.equal(await panel('transfers').evaluate(el => getComputedStyle(el).transform), 'none');
          await admin.goBack();
          await panel('system').waitFor();
          assert.equal(await panel('system').evaluate(el => getComputedStyle(el).animationName), 'none');
          if (motion === 'none') assert.equal(await admin.locator('main.section-host').getAttribute('data-fade-count'), null);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  });
