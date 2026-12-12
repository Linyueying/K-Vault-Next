import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT } from './test-utils.mjs';

test('browser: resume Telegram throttled checks without losing counts or the initial global watermark',
  {skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:55_000},async () => {
    const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
    const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
    const origin='http://127.0.0.1:49538';
    const mime={'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.woff2':'font/woff2'};
    const report=(target,fields={},through=13)=>({target,success:true,checkedAt:1,...(target==='global'?{through}:{}),checks:[{
      scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,findings:{},skipReasons:{},examples:[],next:null,...fields,
    }]});
    const cooldown={coverage:'partial',retryAfter:5,reason:'provider_throttled',scanned:0,verified:0};
    const checkpoint='kvault:consistency-global:v1';
    try {
      for(const width of [1280,360,320]) {
        const page=await browser.newPage({viewport:{width,height:850}});
        page.setDefaultTimeout(7500);
        let fixed=Date.UTC(2026,11,10,1,0);
        await page.clock.setFixedTime(fixed);
        const seen=[];
        const resumeTime=()=>page.clock.setFixedTime(fixed+=6000);
        let fileCalls=0;
        await page.route('**/*',async route=>{
          const url=new URL(route.request().url());
          if(url.origin!==origin) return route.abort();
          if(url.pathname==='/api/auth/check') return route.fulfill({json:{authRequired:true,authenticated:true}});
          if(url.pathname==='/api/manage/list') return route.fulfill({json:{keys:[
            {name:'tg:fixture.txt',metadata:{id:'fixture-file',fileName:'Telegram 测试.txt',storageType:'telegram'}},
          ],after:null}});
          if(url.pathname==='/api/manage/folders') return route.fulfill({json:{folders:[{path:'测试目录',name:'测试目录'}]}});
          if(url.pathname==='/api/admin/d1-upgrade') return route.fulfill({json:{phase:'ready'}});
          if(url.pathname==='/api/manage/settings') return route.fulfill({json:{success:true}});
          if(url.pathname==='/api/admin/db-status' && url.searchParams.get('check')==='consistency') {
            const [target,after,through]=['target','after','through'].map(key=>url.searchParams.get(key));
            seen.push([target,after,through]);
            if(target==='global') {
              if(after===null) return route.fulfill({json:report(target,cooldown)});
              if(after==='0') return route.fulfill({json:report(target,{scanned:4,verified:4,next:'4',coverage:'partial'})});
              if(after==='4') return route.fulfill({json:report(target,{...cooldown,scanned:2,verified:2,next:'6'})});
              if(after==='6') return route.fulfill({json:report(target,{scanned:4,verified:4,next:'10',coverage:'partial'})});
              if(after==='10') return route.fulfill({json:report(target,{scanned:3,verified:3})});
            }
            if(target==='folder') {
              if(after===null) return route.fulfill({json:report(target,{...cooldown,scanned:1,verified:1,next:'17'})});
              if(after==='17') return route.fulfill({json:report(target)});
            }
            if(target==='file') return route.fulfill({json:report(target,fileCalls++===0?cooldown:{})});
            return route.fulfill({status:400});
          }
          if(url.pathname.startsWith('/api/')) return route.fulfill({json:{}});
          const filename=workspaceFixtureFile(url.pathname);
          if(!filename.includes('..') && (filename.startsWith('/assets/') || ['/index.html','/promo.html','/admin.html','/upload.html'].includes(filename))) {
            try { return await route.fulfill({body:historicDocumentBytes(filename) ?? readFileSync(path.join(ROOT,filename)),
              contentType:mime[path.extname(filename)]||'application/octet-stream'}); } catch {}
          }
          return route.fulfill({status:404});
        });
        try {
          const global=page.getByRole('region',{name:'全局检查',exact:true});
          const target=page.getByRole('region',{name:'数据一致性检查'});
          const pause=panel=>panel.getByText('Telegram 暂时限流',{exact:false}).waitFor();
          const globalResume=()=>global.getByRole('button',{name:'继续全局检查'}).click();
          const targetedResume=()=>target.getByRole('button',{name:'继续检查'}).click();
          const assertQuiet=async count=>{
            // More than the page-drain gap: no automatic or premature request.
            await new Promise(resolve=>setTimeout(resolve,240));
            assert.equal(seen.length,count);
          };
          await page.goto(origin+'/admin/system#maintenance-settings');
          await global.getByRole('switch',{name:'核对 Telegram 文件'}).locator('..').click();
          await global.getByRole('button',{name:'运行全局检查'}).click();
          await pause(global);
          const count = global.getByText('已核对 0 条',{exact:true});
          await count.waitFor();
          const layout = await count.evaluate(el => {
            const row = el.closest('.cfg-row');
            const pill = row.querySelector('[role="status"]');
            const box = el.getBoundingClientRect();
            const bounds = row.getBoundingClientRect();
            const status = pill.getBoundingClientRect();
            return {
              width: box.width,
              containsStatus: status.left >= bounds.left && status.right <= bounds.right,
            };
          });
          assert.ok(layout.width >= 80, `global count is squeezed at ${width}px: ${layout.width}px`);
          assert.equal(layout.containsStatus,true,`global status overflows at ${width}px`);
          assert.deepEqual(await page.evaluate(key=>{
            const {after,through,pages}=JSON.parse(sessionStorage.getItem(key));
            return [after,through,pages];
          },checkpoint),[0,13,0]);
          await page.reload();
          await pause(global);
          await globalResume();
          await assertQuiet(1);
          await resumeTime();
          await globalResume();
          await pause(global);
          await global.getByText('已核对 6 条',{exact:true}).waitFor();
          await globalResume();
          await assertQuiet(3);
          await resumeTime();
          await globalResume();
          await global.getByText('全局核对完成，未发现问题',{exact:true}).waitFor();
          await global.getByText('已核对 13 条',{exact:true}).waitFor();
          assert.deepEqual(seen,[['global',null,null],['global','0','13'],['global','4','13'],['global','6','13'],['global','10','13']]);

          await page.goto(origin+'/admin/files');
          await page.getByRole('button',{name:'测试目录的更多操作'}).click();
          await page.getByRole('menuitem',{name:'检查一致性'}).click();
          await target.getByRole('switch',{name:'核对 Telegram 文件'}).locator('..').click();
          await target.getByRole('button',{name:'运行只读检查'}).click();
          await pause(target);
          await targetedResume();
          await assertQuiet(6);
          await resumeTime();
          await targetedResume();
          await target.getByText('核对完成，未发现问题',{exact:true}).waitFor();
          assert.deepEqual(seen.slice(-2),[['folder',null,null],['folder','17',null]]);

          await page.goto(origin+'/admin/files');
          await page.getByRole('button',{name:'Telegram 测试.txt的更多操作'}).click();
          await page.getByRole('menuitem',{name:'检查一致性'}).click();
          await target.getByRole('button',{name:'运行只读检查'}).click();
          await pause(target);
          await targetedResume();
          await assertQuiet(8);
          await resumeTime();
          await targetedResume();
          await target.getByText('核对完成，未发现问题',{exact:true}).waitFor();
          assert.deepEqual(seen.slice(-2),[['file',null,null],['file',null,null]]);
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
  });
