import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './test-utils.mjs';

test('browser: targeted consistency stays honest, bounds batches, resumes and cancels at desktop and narrow widths',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:45_000}, async () => {
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const origin = 'http://127.0.0.1:49533';
  const types = {'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.svg':'image/svg+xml'};
  const result = (fields = {}) => ({
    scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,findings:{},
    skipReasons:{},examples:[],next:null,...fields,
  });
  try {
    for (const width of [1280,360]) {
      const page = await browser.newPage({viewport:{width,height:850}});
      const calls = [];
      const hold = Promise.withResolvers();
      let fileRead = 0;
      let sampleRead = 0;
      let resumeReads = 0;
      await page.route('**/*', async route => {
        const u = new URL(route.request().url());
        if (u.origin !== origin) return route.abort();
        if (u.pathname === '/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true}});
        if (u.pathname === '/api/manage/list') return route.fulfill({json:{keys:[
          {name:'kv:r2_demo.bin',metadata:{id:'exact-ID',fileName:'样本文件.bin',storageType:'r2'}},
        ],after:null}});
        if (u.pathname === '/api/manage/folders') return route.fulfill({json:{folders:[{path:'测试目录',name:'测试目录'}]}});
        if (u.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
        if (u.pathname === '/api/manage/settings') return route.fulfill({json:{success:true}});
        if (u.pathname === '/api/admin/db-status' && u.searchParams.get('check') === 'consistency') {
          assert.equal(route.request().method(),'GET');
          const target = u.searchParams.get('target');
          const cursor = u.searchParams.get('after');
          calls.push([target,u.searchParams.get('fileId'),u.searchParams.get('folderPath'),cursor,u.searchParams.get('scope')]);
          if (!target) {
            const empty = scope => result({scope,scanned:0,verified:0,reason:'empty_scope'});
            const records = ++sampleRead === 1 ? result() : empty('records');
            return route.fulfill({json:{success:true,checkedAt:Date.now(),checks:[records,empty('sessions'),empty('parts'),empty('objects')]}});
          }
          let check;
          if (target === 'file') {
            check = ++fileRead === 1 ? result({coverage:'not_checked',verified:0,notChecked:1,skipReasons:{provider_unsupported:1}}) : result();
          } else {
            if (cursor === '3' && ++resumeReads === 1) {
              await hold.promise;
              // Any late reply after Cancel must not overwrite the paused state.
              try { return await route.fulfill({json:{success:true,checkedAt:Date.now(),checks:[result()]}}); } catch { return; }
            }
            check = !cursor || Number(cursor) < 3
              ? result({coverage:'partial',next:String(Number(cursor || '0')+1)}) : result();
          }
          return route.fulfill({json:{success:true,checkedAt:Date.now(),checks:[check]}});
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
        const report = page.getByRole('region',{name:'数据一致性检查'});
        const run = report.getByRole('button',{name:'运行只读检查'});
        const green = report.locator('.consistency-health__summary--ok');
        await page.goto(origin + '/admin/files');
        await page.getByRole('button',{name:'样本文件.bin的更多操作'}).click();
        await page.getByRole('menuitem',{name:'检查一致性'}).click();
        await report.getByText('文件：样本文件.bin',{exact:true}).waitFor();
        assert.equal(calls.length,0,'selecting a file does not initiate a read');
        await run.click();
        await report.getByText('部分内容未核对',{exact:true}).waitFor();
        assert.equal(await green.count(),0);
        assert.equal(await report.getByText('暂不支持核对该存储（1）',{exact:true}).isVisible(),false);
        await report.getByText('展开详情',{exact:true}).click();
        await report.getByText('暂不支持核对该存储（1）',{exact:true}).waitFor();
        await run.click();
        await green.getByText('核对完成，未发现问题',{exact:true}).waitFor();
        assert.deepEqual(calls.slice(0,2),[['file','exact-ID',null,null,'records'],['file','exact-ID',null,null,'records']]);

        await page.goto(origin + '/admin/files');
        await page.getByRole('button',{name:'测试目录的更多操作'}).click();
        await page.getByRole('menuitem',{name:'检查一致性'}).click();
        await report.getByText('文件夹：测试目录',{exact:true}).waitFor();
        await run.click();
        const resume = report.getByRole('button',{name:'继续检查'});
        await resume.waitFor();
        assert.deepEqual(calls.slice(2).map(call=>call[3]),[null,'1','2']);
        assert.equal(await green.count(),0);
        const nextRequest = page.waitForRequest(req => new URL(req.url()).searchParams.get('after') === '3');
        await resume.click();
        await nextRequest;
        await report.getByRole('button',{name:'取消检查'}).click();
        await report.getByText('检查已暂停',{exact:true}).waitFor();
        hold.resolve();
        assert.equal(await green.count(),0);
        await resume.click();
        await green.getByText('核对完成，未发现问题',{exact:true}).waitFor();
        assert.deepEqual(calls.slice(2),[null,'1','2','3','3'].map(cursor=>['folder',null,'测试目录',cursor,'records']));

        await report.getByRole('button',{name:'改为抽样检查'}).click();
        await run.click();
        await green.getByText('核对完成，未发现问题',{exact:true}).waitFor();
        await run.click();
        await report.getByText('没有可核对的记录',{exact:true}).waitFor();
        assert.equal(await green.count(),0,'an all-empty sample may not show green');
        assert.equal(await report.evaluate(el=>el.scrollWidth <= el.clientWidth + 1),true);
      } finally { hold.resolve(); await page.close(); }
    }
  } finally { await browser.close(); }
});
