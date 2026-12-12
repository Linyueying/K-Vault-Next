import { workspaceFixtureFile } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDeploymentVersion } from '../assets/js/admin-deployment-version.js';
import { ROOT } from './test-utils.mjs';

const current = { branch: 'dev', commit: 'a'.repeat(40) };
const upstream = { commit: 'b'.repeat(40) };
const update = { current, upstream, status: 'update', behindBy: 3, checkedAt: 1000, nextCheckAt: 3000 };

test('deployment version controller keeps local state, coalesces pending reads, and preserves retry timing', async () => {
  let now = 1000;
  const pending = [];
  const contract = {
    reactive: obj => obj,
    now: () => now,
    read: () => {
      const task = Promise.withResolvers();
      pending.push(task);
      return task.promise;
    },
  };
  const controller = createDeploymentVersion(contract);
  const other = createDeploymentVersion(contract);
  assert.equal(controller.message, '等待检查');
  const initial = controller.load();
  assert.equal(controller.message, '检查中…');
  await controller.load(true);
  assert.equal(pending.length, 1);
  pending[0].resolve(update);
  await initial;
  assert.equal(controller.channel, '开发版 · dev');
  assert.equal(controller.message, '有更新 · 3 个提交');
  assert.equal(controller.compareLink, 'https://github.com/Linyueying/K-Vault-Next/compare/' + current.commit + '...' + upstream.commit);
  assert.equal(other.state.report, null, 'controllers do not share a report');
  now = 2999;
  await controller.load();
  assert.equal(pending.length, 1);
  now = 3000;
  const fails = controller.load();
  pending[1].resolve({ ...update, upstream: { commit: 'invalid' } });
  await fails;
  assert.equal(controller.message, '暂时无法检查');
  assert.deepEqual(controller.state.report, update, 'a failed refresh retains the displayed commit');
  assert.equal(controller.state.recheckAt, 33000);
  await controller.load();
  assert.equal(pending.length, 2);
  const forced = controller.load(true);
  pending[2].resolve({ status: 'current', current });
  await forced;
  assert.equal(controller.message, '已是最新');
  assert.equal(controller.compareLink, '');
});

test('browser: version module stays off the files and auth path, then works on desktop and narrow screens',
  { skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout: 45000 }, async () => {
    const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath:process.env.CHROME_PATH, args:['--no-sandbox','--disable-dev-shm-usage']});
    const origin = 'http://127.0.0.1:49532';
    const types = {'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'};
    try {
      for (const width of [1280,360]) {
        const page = await browser.newPage({viewport:{width,height:850}});
        const moduleGate = Promise.withResolvers();
        let versionCalls = 0;
        let modules = 0;
        const administrator = {authRequired:true,authenticated:true};
        let session = administrator;
        let holdModule = false;
        await page.route('**/*', async route => {
          const u = new URL(route.request().url());
          if (u.origin !== origin) return route.abort();
          if (u.pathname === '/api/auth/check') return route.fulfill({json:session});
          if (u.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
          if (u.pathname === '/api/manage/settings') return route.fulfill({json:{success:true}});
          if (u.pathname === '/api/manage/version') {
            versionCalls++;
            assert.equal(route.request().method(), 'GET');
            if (versionCalls === 2) return route.fulfill({status:503,json:{}});
            return route.fulfill({json:versionCalls === 1 ? update : {status:'current',current}});
          }
          if (u.pathname.startsWith('/api/')) return route.fulfill({json:{}});
          if (u.pathname === '/assets/js/admin-deployment-version.js') {
            modules++;
            if (!holdModule) return route.abort();
            await moduleGate.promise;
          }
          const filename = workspaceFixtureFile(u.pathname);
          if (!filename.includes('..') && (filename.startsWith('/assets/') || ['/index.html','/promo.html','/admin.html','/upload.html'].includes(filename))) {
            try { return await route.fulfill({body:readFileSync(path.join(ROOT, filename)),
              contentType:types[path.extname(filename)] || 'application/octet-stream'}); } catch {}
          }
          return route.fulfill({status:404});
        });
        const panel = page.getByRole('region', { name:'版本更新' });
        const button = panel.getByRole('button', {name:'检查更新'});
        const state = panel.getByRole('status');
        try {
          await Promise.all([page.waitForResponse(origin + '/api/auth/check?upload=1'), page.goto(origin + '/admin/files')]);
          await page.locator('#app.is-booted, #admin-app.is-booted').waitFor();
          assert.deepEqual([modules,versionCalls],[0,0]);
          const maintenance = '/admin/system#maintenance-settings';
          session = {authRequired:true,authenticated:false};
          await page.goto(origin + maintenance);
          const login = page.getByRole('link',{name:'登录工作台',exact:true});
          await login.waitFor();
          await page.waitForFunction(target => {
            const link = document.querySelector('[data-promo-login]');
            return link instanceof HTMLAnchorElement && new URL(link.href).searchParams.get('redirect') === target;
          },maintenance);
          assert.equal(new URL(await login.getAttribute('href'),origin).searchParams.get('redirect'),maintenance);
          assert.equal(await button.count(),0);
          assert.deepEqual([modules,versionCalls],[0,0]);

          session = {authRequired:false,authenticated:true};
          await page.goto(origin + maintenance);
          await page.getByRole('link',{name:'进入公开上传'}).waitFor();
          assert.equal(await button.count(),0);
          assert.deepEqual([modules,versionCalls],[0,0]);

          session = administrator;
          holdModule = true;
          const requested = page.waitForRequest(origin + '/assets/js/admin-deployment-version.js');
          await page.goto(origin + maintenance,{waitUntil:'domcontentloaded'});
          await requested;
          await panel.getByText('检查中…', {exact:true}).waitFor();
          await page.getByRole('region', {name:'数据一致性检查'}).waitFor();
          assert.equal(await button.isDisabled(), true);
          assert.equal(versionCalls, 0);
          moduleGate.resolve();
          await panel.getByText('有更新 · 3 个提交', {exact:true}).waitFor();
          const compare = panel.getByRole('link', {name:'查看变更'});
          assert.match(await compare.getAttribute('href'), /\/compare\/a{40}\.\.\.b{40}$/);
          await button.click();
          await panel.getByText('暂时无法检查', {exact:true}).waitFor();
          assert.equal(await compare.count(), 0);
          await button.click();
          await panel.getByText('已是最新', {exact:true}).waitFor();
          assert.equal(await state.count(), 1);
          assert.deepEqual([modules,versionCalls],[1,3]);
          assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        } finally { moduleGate.resolve(); await page.close(); }
      }
    } finally { await browser.close(); }
  });
