import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './test-utils.mjs';

test('browser: Telegram opt-in is scoped, sampled files are not green, and confirmed names stay in this page',
  {skip: !process.env.KVAULT_FIRST_PAINT_BROWSER, timeout:55_000}, async () => {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const origin = 'http://127.0.0.1:49535';
  const mime = {'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.woff2':'font/woff2'};
  const checkpointKey = 'kvault:consistency-global:v1';
  const earlierName = '刷新前的测试文件.txt';
  const issueName = '<img src=x onerror=alert(1)>.txt';
  const longName = 'm'.repeat(250) + '.txt';
  const deepPath = Array.from({length:9},(_,i)=>'层级'+i+'目录'.repeat(31)).join('/');
  const item = (name, folderPath, kind) => ({name,folderPath,kinds:[kind],locator:createHash('sha256').update(name).digest('hex').slice(0,16),rawKey:'fixture-key-must-not-persist'});
  const report = (target,fields={},through=30) => ({target,success:true,checkedAt:1,through,checks:[{
    scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,findings:{},skipReasons:{},examples:[],next:null,...fields,
  }]});
  try {
    for (const width of [1280,360]) {
      const page = await browser.newPage({viewport:{width,height:850}});
      page.setDefaultTimeout(7500);
      const hold = Promise.withResolvers();
      const seen = [];
      let held = false;
      await page.route('**/*',async route => {
        const u = new URL(route.request().url());
        if (u.origin !== origin) return route.abort();
        const get = key => u.searchParams.get(key);
        if (u.pathname === '/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true}});
        if (u.pathname === '/api/manage/list') return route.fulfill({json:{keys:[
          {name:'tg:fixture.txt',metadata:{id:'fixture-file',fileName:'Telegram 测试.txt',storageType:'telegram'}},
        ],after:null}});
        if (u.pathname === '/api/manage/folders') return route.fulfill({json:{folders:[{path:'测试目录',name:'测试目录'}]}});
        if (u.pathname === '/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
        if (u.pathname === '/api/manage/settings') return route.fulfill({json:{success:true}});
        if (u.pathname === '/api/admin/db-status' && get('check') === 'consistency') {
          const target = get('target'), telegram = get('telegram'), after = get('after');
          seen.push([target,telegram,after]);
          if (target === 'global') {
            if (!telegram) return route.fulfill({json:report('global',{sampled:1})}); // Defensive: even an optimistic coverage flag is never green.
            if (!after) return route.fulfill({json:report('global',{
              coverage:'partial',next:'2',findings:{telegram_index_issue:1},
              problemFiles:[item(earlierName,'已选目录','telegram_index_issue')],
            })});
            assert.equal(get('through'),'30');
            if (!held) {
              held = true;
              await hold.promise;
              try { return await route.abort(); } catch { return; }
            }
            if (after !== '2') {
              const batch = Number(after);
              const problemFiles = Array.from({length:10},(_,i)=>item('批次 '+batch+' 文件 '+i+'.txt','测试目录','indexed_object_missing'));
              if (batch === 3) problemFiles.push(item(issueName,'<b>目录</b>','indexed_object_missing'));
              if (batch === 3) problemFiles[0].folderPath = '';
              return route.fulfill({json:report('global',{
                scanned:10,verified:10,findings:{indexed_object_missing:10},problemFiles,
                coverage:batch < 10 ? 'partial' : 'complete',next:batch < 10 ? String(batch+1) : null,
              })});
            }
            return route.fulfill({json:report('global',{
              coverage:'partial',scanned:11,verified:1,notChecked:10,findings:{telegram_index_issue:1,indexed_object_missing:1},
              next:'3',
              reviewFiles:[item('暂时无法确认.txt',null,'provider_absence_unverified'),
                ...Array.from({length:9},(_,i)=>item('待确认样本 '+i+'.txt','测试目录','probe_timeout'))],
              problemFiles:[item(issueName,'<b>目录</b>','telegram_index_issue'), item(longName,deepPath,'indexed_object_missing'),
                item('未核对不可列名.txt','','provider_unavailable')],
            })});
          }
          if (target === 'folder') {
            assert.equal(get('folderPath'),'测试目录');
            return route.fulfill({json:report('folder',{
              coverage:'partial',scanned:2,verified:1,notChecked:1,sampled:1,skipReasons:{telegram_sampled:1},
            })});
          }
          assert.equal(get('fileId'),'fixture-file');
          return route.fulfill({json:report('file',{
            coverage:'partial',scanned:1,verified:0,notChecked:1,skipReasons:{telegram_sampled:1},
          })});
        }
        if (u.pathname.startsWith('/api/')) return route.fulfill({json:{}});
        const filename = workspaceFixtureFile(u.pathname);
        if (!filename.includes('..') && (filename.startsWith('/assets/') || ['/index.html','/promo.html','/admin.html','/upload.html'].includes(filename))) {
          try { return await route.fulfill({body:historicDocumentBytes(filename) ?? readFileSync(path.join(ROOT,filename)),
            contentType:mime[path.extname(filename)] || 'application/octet-stream'}); } catch {}
        }
        return route.fulfill({status:404});
      });
      try {
        const global = page.getByRole('region',{name:'全局检查',exact:true});
        const targeted = page.getByRole('region',{name:'数据一致性检查'});
        const green = panel => panel.locator('.consistency-health__summary--ok');
        const globalTelegram = global.getByRole('switch',{name:'核对 Telegram 文件'});
        await page.goto(origin+'/admin/system#maintenance-settings');
        await global.getByText('核对 Telegram 文件',{exact:true}).waitFor();
        assert.equal(await globalTelegram.isChecked(),false);
        await global.getByRole('button',{name:'运行全局检查'}).click();
        await global.getByText('检查结束，仍有内容未核对',{exact:true}).waitFor();
        assert.equal(await green(global).count(),0);
        assert.deepEqual(seen,[['global',null,null]]);
        await globalTelegram.locator('..').click();
        assert.equal(seen.length,1,'switch change never starts a read');
        const continuation = page.waitForRequest(req => new URL(req.url()).searchParams.get('after') === '2');
        await global.getByRole('button',{name:'运行全局检查'}).click();
        await continuation;
        const raw = await page.evaluate(key=>sessionStorage.getItem(key),checkpointKey);
        assert.equal(JSON.parse(raw).telegram,true);
        assert.equal(raw.includes(earlierName),false);
        assert.equal(raw.includes('fixture-key'),false);
        assert.equal(raw.includes(createHash('sha256').update(earlierName).digest('hex').slice(0,16)),false);
        await page.reload();
        hold.resolve();
        await global.getByText('全局检查已暂停',{exact:true}).waitFor();
        assert.equal(await globalTelegram.isChecked(),true);
        await global.getByRole('button',{name:'继续全局检查'}).click();
        await global.getByText('已确认的问题文件',{exact:true}).waitFor();
        await global.getByText(issueName,{exact:true}).waitFor();
        await global.getByText('目录：<b>目录</b>',{exact:true}).waitFor();
        await global.getByText(longName,{exact:true}).locator('..').getByText('目录：'+deepPath,{exact:true}).waitFor();
        await global.getByText('批次 3 文件 0.txt',{exact:true}).locator('..').getByText('目录：根目录',{exact:true}).waitFor();
        const review = global.getByText('未能确认的文件',{exact:true}).locator('..');
        await review.getByText('暂时无法确认.txt',{exact:true}).locator('..').getByText('目录：目录不可显示',{exact:true}).waitFor();
        await review.getByText('本次无法确认这些文件的状态，不表示文件缺失。',{exact:true}).waitFor();
        assert.equal(await review.getByText('待确认样本 8.txt',{exact:true}).count(),0);
        await review.getByRole('button',{name:'下一页未能确认的文件'}).click();
        await review.getByText('待确认样本 8.txt',{exact:true}).waitFor();
        assert.equal(await global.locator('img[src="x"]').count(),0);
        const problems = global.getByText('已确认的问题文件',{exact:true}).locator('..');
        const nextProblem = problems.getByRole('button',{name:'下一页问题文件'});
        const allNames = [];
        do {
          const names = await problems.locator('li > strong').allTextContents();
          assert.ok(names.length > 0 && names.length <= 8,'render only one bounded page');
          allNames.push(...names);
          if (!await nextProblem.isEnabled()) break;
          await nextProblem.click();
        } while (allNames.length < 100);
        assert.equal(allNames.length,82,'file summaries beyond the former 80-row limit remain reachable');
        assert.equal(allNames.filter(name=>name===issueName).length,1,'the same opaque locator is deduplicated across response pages');
        assert.ok(allNames.includes('批次 10 文件 9.txt'));
        await problems.getByRole('button',{name:'上一页问题文件'}).click();
        await problems.getByText('第 10 / 11 页',{exact:true}).waitFor();
        assert.equal(await global.getByText('未核对不可列名.txt',{exact:true}).count(),0);
        assert.equal(await global.getByText(earlierName,{exact:true}).count(),0);
        await global.getByText('刷新前的问题文件列表未保留，需要时请重新开始检查。',{exact:true}).waitFor();
        assert.equal(await global.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
        assert.deepEqual(seen,[['global',null,null],['global','1',null],['global','1','2'],['global','1','2'],
          ...Array.from({length:8},(_,i)=>['global','1',String(i+3)])]);

        await page.goto(origin+'/admin/files');
        await page.getByRole('button',{name:'测试目录的更多操作'}).click();
        await page.getByRole('menuitem',{name:'检查一致性'}).click();
        const folderTelegram = targeted.getByRole('switch',{name:'核对 Telegram 文件'});
        await folderTelegram.locator('..').click();
        await targeted.getByRole('button',{name:'运行只读检查'}).click();
        await targeted.getByText('部分内容未核对',{exact:true}).waitFor();
        assert.equal(await green(targeted).count(),0);
        assert.deepEqual(seen.at(-1),['folder','1',null]);
        await page.goto(origin+'/admin/files');
        await page.getByRole('button',{name:'Telegram 测试.txt的更多操作'}).click();
        await page.getByRole('menuitem',{name:'检查一致性'}).click();
        assert.equal(await folderTelegram.count(),0);
        await targeted.getByRole('button',{name:'运行只读检查'}).click();
        await targeted.getByText('部分内容未核对',{exact:true}).waitFor();
        assert.equal(await green(targeted).count(),0);
        assert.deepEqual(seen.at(-1),['file',null,null]);
      } finally { hold.resolve(); await page.close(); }
    }
  } finally { await browser.close(); }
});
