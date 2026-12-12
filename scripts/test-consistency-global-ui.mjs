import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './test-utils.mjs';

test('browser: global consistency scans serially and resumes from a minimal tab checkpoint',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:55_000}, async () => {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const origin = 'http://127.0.0.1:49534';
  const types = {'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.woff2':'font/woff2'};
  const key = 'kvault:consistency-global:v1';
  const data = (through, fields = {}) => ({
    success:true,target:'global',through,checks:[{
      scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,findings:{},skipReasons:{},
      next:null,examples:[{kind:'demo',locator:'not-for-session-storage'}],...fields,
    }],
  });
  try {
    for (const width of [1280,360]) {
      const page = await browser.newPage({viewport:{width,height:850}});
      const held = Promise.withResolvers();
      const cancelHeld = Promise.withResolvers();
      const requests = [];
      let initial = 0;
      let reads = 0;
      await page.route('**/*', async route => {
        const u = new URL(route.request().url());
        if (u.origin !== origin) return route.abort();
        if (u.pathname === '/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true}});
        if (u.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
        if (u.pathname === '/api/manage/settings') return route.fulfill({json:{success:true}});
        if (u.pathname === '/api/admin/db-status' && u.searchParams.get('target') === 'global') {
          assert.equal(route.request().method(),'GET');
          assert.equal(u.searchParams.get('check'),'consistency');
          assert.equal(u.searchParams.get('scope'),'records');
          const after = u.searchParams.get('after');
          const through = u.searchParams.get('through');
          requests.push([after,through]);
          if (!after) {
            initial++;
            assert.equal(through,null);
            if (initial === 2) return route.fulfill({json:data(0,{scanned:0,verified:0})});
            if (initial === 3) return route.fulfill({json:data(9,{
              coverage:'partial',scanned:2,verified:1,notChecked:1,skipReasons:{provider_unsupported:1},
            })});
            if (initial === 4) return route.fulfill({json:data(9,{
              coverage:'partial',scanned:2,verified:1,notChecked:1,findings:{indexed_object_missing:1},
            })});
            if (initial === 5) return route.fulfill({json:data(0,{
              coverage:'not_checked',scanned:0,verified:0,reason:'d1_not_authoritative',
            })});
            if (initial === 6) return route.fulfill({json:data(0,{
              coverage:'unavailable',scanned:0,verified:0,reason:'d1_read_failed',
            })});
            return route.fulfill({json:data(9,{coverage:'partial',next:'2'})});
          }
          assert.equal(through,'9');
          assert.equal(after,'2');
          if (initial === 7) {
            await cancelHeld.promise;
            try { return await route.fulfill({json:data(9)}); } catch { return; }
          }
          reads++;
          if (reads === 1) {
            await held.promise;
            try { return await route.fulfill({json:data(9)}); } catch { return; }
          }
          if (reads === 2) return route.fulfill({json:data(9,{coverage:'partial',next:'2'})});
          if (reads === 3) return route.fulfill({status:503,json:{}});
          return route.fulfill({json:data(9)});
        }
        if (u.pathname.startsWith('/api/')) return route.fulfill({json:{}});
        const filename = workspaceFixtureFile(u.pathname);
        if (!filename.includes('..') && (filename.startsWith('/assets/') || ['/index.html','/promo.html','/admin.html','/upload.html'].includes(filename))) {
          try { return await route.fulfill({body:historicDocumentBytes(filename) ?? readFileSync(path.join(ROOT,filename)),
            contentType:types[path.extname(filename)] || 'application/octet-stream'}); } catch {}
        }
        return route.fulfill({status:404});
      });
      try {
        await page.goto(origin + '/admin/system#maintenance-settings');
        const panel = page.getByRole('region',{name:'全局检查',exact:true});
        const green = panel.locator('.consistency-health__summary--ok');
        const continueButton = panel.getByRole('button',{name:'继续全局检查'});
        const restart = panel.getByRole('button',{name:'重新开始全局检查'});
        await panel.getByText('尚未运行全局检查',{exact:true}).waitFor();
        assert.deepEqual(requests,[],'mount must not start a global scan');
        const styleMatch = await page.evaluate(() => {
          const root = document.documentElement;
          const savedTheme = root.getAttribute('data-theme');
          const version = document.querySelector('section[aria-labelledby="deployment-version-title"]');
          const targets = ['consistency-title','consistency-global-title'].map(id =>
            document.querySelector(`section[aria-labelledby="${id}"]`));
          const styles = (section, selector, props) => {
            const css = getComputedStyle(section.querySelector(selector));
            return props.map(prop => css[prop]);
          };
          const matches = [];
          for (const theme of ['light','dark']) {
            root.setAttribute('data-theme', theme);
            for (const target of targets) {
              const match = (sel, props) =>
                JSON.stringify(styles(target, sel, props)) === JSON.stringify(styles(version, sel, props));
              matches.push(
                match('button.cfg-reset-link', ['fontSize','fontWeight','backgroundColor','borderTopWidth']),
                match('.cfg-group', ['backgroundColor','borderTopColor','borderTopLeftRadius']),
                match('.cfg-group > .cfg-row', ['paddingBlockStart','paddingInlineStart','minHeight','alignItems']),
                match('.cfg-pill--wrap', ['fontSize','backgroundColor','borderTopLeftRadius']),
                target.scrollWidth <= target.clientWidth + 1);
            }
          }
          if (savedTheme === null) root.removeAttribute('data-theme');
          else root.setAttribute('data-theme',savedTheme);
          return matches;
        });
        assert.equal(styleMatch.length,20);
        assert.ok(styleMatch.every(Boolean),'both checks use the same settings styles as version updates in light and dark themes');
        const pending = () => page.waitForRequest(req => new URL(req.url()).searchParams.get('after') === '2');
        const checkpoint = () => page.evaluate(k => JSON.parse(sessionStorage.getItem(k)), key);
        const firstNext = pending();
        await panel.getByRole('button',{name:'运行全局检查'}).click();
        await firstNext;
        const saved = await checkpoint();
        assert.deepEqual(saved,{through:9,after:2,pages:1,scanned:1,verified:1,unchecked:0,issues:0,uncertain:false});
        await page.reload();
        held.resolve();
        await panel.getByText('全局检查已暂停',{exact:true}).waitFor();
        assert.deepEqual(requests,[[null,null],['2','9']],'reload must not automatically resume');
        assert.equal(await green.count(),0);
        await continueButton.click();
        await panel.getByText('这批未完成，可重试',{exact:true}).waitFor();
        assert.deepEqual(await checkpoint(),saved,'a replayed cursor cannot add totals');
        await continueButton.click();
        await panel.getByText('这批未完成，可重试',{exact:true}).waitFor();
        assert.deepEqual(await checkpoint(),saved,'failed reads retain the last accepted page');
        await continueButton.click();
        await green.getByText('全局核对完成，未发现问题',{exact:true}).waitFor();
        await panel.getByText('已核对 2 条',{exact:true}).waitFor();
        const detailedCount = panel.getByText('已读 2 条 · 已核对 2 条 · 未核对 0 条 · 问题 0 项',{exact:true});
        assert.equal(await detailedCount.isVisible(),false);
        const disclosure = panel.getByText('展开全局检查详情',{exact:true});
        await disclosure.click();
        await detailedCount.waitFor();
        await disclosure.click();
        assert.equal(await checkpoint(),null,'completed reports are not stored');
        await restart.click();
        await panel.getByText('没有可核对的记录',{exact:true}).waitFor();
        assert.equal(await green.count(),0);
        await restart.click();
        await panel.getByText('检查结束，仍有内容未核对',{exact:true}).waitFor();
        await panel.getByText('展开全局检查详情',{exact:true}).click();
        await panel.getByText('暂不支持核对该存储（1）',{exact:true}).waitFor();
        assert.equal(await green.count(),0);
        await restart.click();
        await panel.getByText('发现需要核对的问题',{exact:true}).waitFor();
        await panel.getByText('未找到索引所指的对象（1）',{exact:true}).waitFor();
        assert.equal(await green.count(),0);
        await restart.click();
        await panel.getByText('本轮未能核对，可重试',{exact:true}).waitFor();
        assert.equal(await continueButton.isEnabled(),true);
        assert.equal(await green.count(),0);
        await restart.click();
        await panel.getByText('暂时无法读取记录，可重试',{exact:true}).waitFor();
        assert.equal(await continueButton.isEnabled(),true);
        assert.equal(await green.count(),0);
        const lastNext = pending();
        await restart.click();
        await lastNext;
        await panel.getByRole('button',{name:'暂停全局检查'}).click();
        await panel.getByText('全局检查已暂停',{exact:true}).waitFor();
        cancelHeld.resolve();
        assert.deepEqual(await checkpoint(),saved,'cancelling keeps the latest accepted page');
        assert.equal(await green.count(),0);
        assert.equal(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth+1),true);
      } finally { held.resolve(); cancelHeld.resolve(); await page.close(); }
    }
  } finally { await browser.close(); }
});
