import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {ROOT} from './test-utils.mjs';

const enabled=Boolean(process.env.KVAULT_FIRST_PAINT_BROWSER);
const origin='https://native-workspace-fixture.invalid';
const mime={'.html':'text/html','.css':'text/css','.js':'application/javascript','.mjs':'application/javascript',
  '.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png','.webp':'image/webp'};
const privateRoute=path=>/^\/api\/(?:manage(?:\/|$)|admin(?:\/|$)|status$)/.test(path);
const staticCode=path=>/^\/assets\/[^?]+\.(?:m?js|css)$/.test(path);
const rootSelector='#workspace-entry';
const layout='nav[aria-label="工作台分区"]';
const setVisibility=(page,hidden)=>page.evaluate(h=>{
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>h?'hidden':'visible'});
  document.dispatchEvent(new Event('visibilitychange'));
},hidden);
const resumeFromHistory=page=>page.evaluate(()=>{
  window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
  window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
});
// Scope write capability exactly as the public bootstrap does; no private provider details.
const publicBootstrap=open=>({version:1,status:200,storage:{guestUpload:{enabled:true,maxFileSize:1048576},
  ...(open?{telegram:{configured:true}}:{}),
  uploadLimits:{telegram:{maxBytes:1048576,directThreshold:1048576,supportsChunkUpload:false}}}});
const role={admin:{authenticated:true,authRequired:true},
  guest:{authenticated:false,authRequired:true,uploadBootstrap:publicBootstrap(false)},
  open:{authenticated:true,authRequired:false,uploadBootstrap:publicBootstrap(true)}};

async function createBrowser({classicScrollbar=false}={}) {
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  return chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage'],
    ignoreDefaultArgs:classicScrollbar?['--hide-scrollbars']:undefined});
}

async function pageFixture(browser,{width=360,theme='dark',auth=role.admin,seedTheme=true,hasTouch=false,context}={}) {
  const ctx=context||await browser.newContext({viewport:{width,height:800},colorScheme:theme,reducedMotion:'reduce',hasTouch});
  const page=await ctx.newPage(), requests=[], errors=[];
  if(seedTheme)await page.addInitScript(theme=>localStorage.setItem('theme',theme),theme);
  page.on('request',r=>requests.push(new URL(r.url()).pathname));
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/api/auth/check'){
      const response=typeof auth==='function'?await auth():auth;
      return response instanceof Response?route.fulfill({status:response.status,body:await response.text()}):route.fulfill({json:response});
    }
    if(url.pathname==='/api/site-branding')return route.fulfill({json:{siteName:'原生工作台合成站点'}});
    if(url.pathname==='/api/status')return route.fulfill({json:{r2:{available:true,enabled:true}}});
    if(url.pathname==='/api/manage/list')return route.fulfill({json:{success:true,keys:[],after:null,hasMore:false}});
    if(url.pathname==='/api/manage/folders')return route.fulfill({json:{success:true,folders:[]}});
    if(url.pathname==='/api/manage/settings')return route.fulfill({json:{success:true}});
    if(url.pathname.startsWith('/api/'))return route.fulfill({json:{}});
    const file=url.pathname==='/'?'/index.html':url.pathname==='/promo'?'/promo.html':url.pathname;
    if(!/^\/(?:assets\/[A-Za-z0-9_.\/-]+|index2?\.html|promo\.html|login\.html|share\.html)$/.test(file)||file.includes('..'))return route.fulfill({status:404});
    try {
      const body=await readFile(path.join(ROOT,file.slice(1)));
      return route.fulfill({body,contentType:mime[path.extname(file)]||'application/octet-stream'});
    } catch {return route.fulfill({status:404});}
  });
  return {ctx,page,requests,errors};
}

// Compact Files intentionally puts the same display/selection controls in its native command menu.
async function openFileTools(page) {
  const more=page.locator('.nf-directory-more');
  if(!await more.count())return;
  if(await more.getAttribute('aria-expanded')!=='true')await more.click();
  await page.getByRole('dialog',{name:'更多操作',exact:true}).waitFor();
}
async function startFileSelection(page) {
  await openFileTools(page);
  await page.locator('.nf-browser').getByRole('button',{name:'选择',exact:true}).click();
}

test('browser: promo keeps configured names inside the hub, navigation and readable footer',
  {skip:!enabled,timeout:100_000},async()=>{
  const browser=await createBrowser();
  const long='StudyFlowPersonalLearningAndRevisionCloudForMathPhysicsChemistryAndEnglishProjectArchiveSpringTerm2026StudentResearchNotes'.slice(0,120);
  assert.equal(long.length,120);
  try {
    for(const width of [320,390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width<960});
      try {
        page.setDefaultTimeout(15000);
        let brand='';
        await page.route('**/api/site-branding',r=>r.fulfill({json:{siteName:brand}}));
        for(const text of ['K-Vault-Next','StudyFlowLearningCloud','南平学习资料与课后复习共享知识库',long]){
          brand=text;
          await page.goto(origin+'/promo.html',{waitUntil:'domcontentloaded'});
          await page.waitForFunction(t=>document.querySelector('.hub-core__title')?.textContent===t
            &&getComputedStyle(document.querySelector('.hub-core')).display==='flex',text);
          await page.evaluate(()=>document.fonts.ready);
          const facts=await page.evaluate(()=>{
            const title=document.querySelector('.hub-core__title'),brand=document.querySelector('#homeHeader .kv-brand__name');
            const footer=document.querySelector('.kv-footer__brand [data-brand-name]');
            const core=title.closest('.hub-core'),bounds=core.getBoundingClientRect(),t=title.getBoundingClientRect();
            const logo=core.querySelector('.hub-core__logo').getBoundingClientRect(),sub=core.querySelector('.hub-core__sub').getBoundingClientRect();
            const foot=footer.closest('.kv-footer__meta').getBoundingClientRect(),range=document.createRange();
            const rects=el=>{range.selectNodeContents(el);return [...range.getClientRects()];};
            const inside=(r,b)=>r.left>=b.left-1&&r.right<=b.right+1&&r.top>=b.top-1&&r.bottom<=b.bottom+1;
            return {names:[brand.textContent,title.textContent,footer.textContent],
              core:[bounds.width,bounds.height],logo:[logo.width,logo.height],
              centerWithin:[logo,t,sub].every(r=>inside(r,bounds)),
              centerSeparated:logo.bottom<=t.top+1&&t.bottom<=sub.top+1,
              centerTextWithin:rects(title).every(r=>inside(r,bounds)),
              clamped:title.scrollHeight>title.clientHeight+1&&getComputedStyle(title).webkitLineClamp==='2'&&getComputedStyle(title).overflow==='hidden',
              footerFull:rects(footer).every(r=>inside(r,foot)&&r.left>=0&&r.right<=innerWidth+1),
              headerFull:brand.scrollWidth<=brand.clientWidth+1,
              pageOverflow:document.documentElement.scrollWidth>innerWidth+1};
          });
          assert.deepEqual(facts.names,[text,text,text]);
          assert.deepEqual(facts.core,width<960?[128,128]:[152,152]);
          assert.deepEqual(facts.logo,width<960?[46,46]:[58,58]);
          assert.ok(facts.centerWithin&&facts.centerSeparated&&facts.footerFull&&!facts.pageOverflow,JSON.stringify(facts));
          if(text===long)assert.ok(facts.clamped);
          else assert.ok(facts.centerTextWithin&&!facts.clamped,JSON.stringify(facts));
          // A compact header already elides even its default name; the hub and footer keep the full normal name.
          if(width===1440&&text!==long)assert.ok(facts.headerFull);
          const header=page.locator('#homeHeader');
          const toggle=header.locator('[data-kv-nav-toggle]');
          const actions=await header.locator('.kv-actions :is(a,button)').evaluateAll(els=>els.filter(el=>el.getClientRects().length).map(el=>{
            const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&!!hit&&el.contains(hit);
          }));
          assert.ok(actions.length>=2&&actions.every(Boolean),JSON.stringify(actions));
          if(text===long){
            if(await toggle.isVisible())await toggle.click();
            const nav=header.getByRole('navigation',{name:'主导航'});
            await nav.getByRole('link').first().waitFor();
            const hit=await nav.getByRole('link').evaluateAll(els=>els.map(el=>{
              const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
              return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&!!hit&&el.contains(hit);
            }));
            assert.equal(hit.length,6);assert.ok(hit.every(Boolean),JSON.stringify(hit));
            if(await toggle.isVisible())await toggle.click();
          }
        }
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: promo demonstration shows each complete description and badge at all widths',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [320,390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width<960});
      try {
        page.setDefaultTimeout(15000);
        await page.goto(origin+'/promo.html',{waitUntil:'domcontentloaded'});
        const hub=page.locator('#backendHub'),buttons=hub.locator('.hub-node');
        await buttons.first().waitFor();await page.evaluate(()=>document.fonts.ready);
        assert.equal(await buttons.count(),6);
        for(let i=0;i<6;i++){
          const button=buttons.nth(i);
          if(width<960)await button.tap();else await button.click();
          assert.equal(await button.getAttribute('aria-pressed'),'true');
          assert.equal(await buttons.and(hub.locator('[aria-pressed=true]')).count(),1);
          assert.equal(await hub.locator('#hubRouteTitle').textContent(),await button.getAttribute('data-hub-route'));
          assert.equal(await hub.locator('#hubRouteTag').textContent(),await button.getAttribute('data-hub-tag'));
          const geometry=await hub.locator('.hub-route__head').evaluate(el=>{
            const title=el.querySelector('.hub-route__name'),tag=el.querySelector('.hub-route__pill');
            const r=title.getBoundingClientRect(),t=tag.getBoundingClientRect(),head=el.getBoundingClientRect();
            const range=document.createRange();
            const full=entry=>{
              range.selectNodeContents(entry);
              const box=entry.getBoundingClientRect();
              return entry.scrollWidth<=entry.clientWidth+1&&entry.scrollHeight<=entry.clientHeight+1&&
                [...range.getClientRects()].every(b=>b.left>=box.left-1&&b.right<=box.right+1&&b.top>=box.top-1&&b.bottom<=box.bottom+1);
            };
            return {title:[r.width,r.height],tag:[t.width,t.height],titleFull:full(title),tagFull:full(tag),
              separate:r.right<=t.left+1,within:[r,t].every(b=>b.left>=head.left-1&&b.right<=head.right+1&&b.top>=head.top-1&&b.bottom<=head.bottom+1),
              pageOverflow:document.documentElement.scrollWidth>innerWidth+1};
          });
          assert.ok(geometry.titleFull&&geometry.tagFull&&geometry.separate&&geometry.within&&!geometry.pageOverflow,JSON.stringify(geometry));
        }
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: compact Files uses one four-action toolbar and keeps every display command operable',
  {skip:!enabled,timeout:75_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme] of [[320,'dark'],[360,'light'],[390,'dark'],[1440,'light']])await t.test(width+' '+theme,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch:width<960});
      try {
        const compact=width<960;
        page.setDefaultTimeout(5000);
        await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
        const long='一个很长很长很长很长的文件夹名称用于检查单行截断';
        const rows=['z.txt','a.png'].map((name,i)=>({name,metadata:{fileName:name,fileType:i?'image':'document',folderPath:'',storageType:'r2',TimeStamp:1000-i,fileSize:45}}));
        let reads=[];
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{success:true,folders:[{path:long,fileCount:0}]}}));
        await page.route('**/api/manage/list?*',r=>{
          const query=new URL(r.request().url()).searchParams;
          reads.push(query);
          return r.fulfill({json:{success:true,keys:query.get('folder')?[]:rows.filter(row=>!query.has('type')||query.get('type')===row.metadata.fileType),after:null}});
        });
        await page.goto(origin+'/?view=files');
        const files=page.locator('.nf-browser'),pathline=files.locator('.nf-pathline');
        await files.getByText('z.txt',{exact:true}).waitFor();
        const refresh=files.getByRole('button',{name:'刷新文件列表',exact:true});
        const idle=()=>files.locator('.nf-sync').waitFor({state:'detached'});
        await idle();
        const geometry=()=>pathline.evaluate(el=>{
          const buttons=[...el.querySelectorAll(':scope > button')].map(node=>({name:node.getAttribute('aria-label'),rect:node.getBoundingClientRect().toJSON(),
            background:getComputedStyle(node).backgroundColor,color:getComputedStyle(node).color}));
          const title=el.querySelector('.nf-crumbs,.nf-cross-label').getBoundingClientRect();
          const b=el.getBoundingClientRect();
          return {buttons,title:title.toJSON(),bar:b.toJSON(),within:document.documentElement.scrollWidth<=innerWidth,
            primary:getComputedStyle(el).getPropertyValue('--primary-text').trim()};
        });
        if(compact){
          const assertSingle=async()=>{
            const result=await geometry();
            assert.deepEqual(result.buttons.map(b=>b.name),['展开搜索','刷新文件列表','添加','更多操作']);
            assert.ok(result.within);
            assert.ok(result.title.right<=result.buttons[0].rect.left+.5&&result.title.width>0,result);
            assert.ok(result.buttons.every((b,i)=>b.rect.width>=44&&b.rect.height>=44&&b.rect.x>=result.bar.x-.5&&b.rect.right<=result.bar.right+.5&&Math.abs(b.rect.y-result.buttons[0].rect.y)<.5&&(!i||result.buttons[i-1].rect.right<=b.rect.left+.5)),result);
            assert.notEqual(result.buttons[2].background,'rgba(0, 0, 0, 0)');
            assert.notEqual(result.buttons[1].color,result.buttons[0].color);
            assert.equal(await files.locator('.nf-classic-actions').count(),0);
          };
          await assertSingle();
          assert.equal(await files.getByRole('button',{name:'选择',exact:true}).count(),0);
          const title=files.getByRole('button',{name:'全部文件，目录树'});
          await title.click();
          await files.getByRole('button',{name:long,exact:true}).waitFor();
          await page.keyboard.press('Escape');
          await files.locator('.nf-folder-switcher').waitFor({state:'detached'});
          await files.getByRole('button',{name:'展开搜索'}).tap();
          await files.getByRole('searchbox',{name:'搜索文件名'}).waitFor();
          assert.ok(await files.getByRole('searchbox',{name:'搜索文件名'}).evaluate(el=>el===document.activeElement));
          await files.getByRole('button',{name:'关闭搜索'}).tap();
          await files.getByRole('button',{name:'添加',exact:true}).tap();
          await files.getByRole('dialog',{name:'添加',exact:true}).getByRole('button',{name:'上传文件',exact:true}).waitFor();
          await page.keyboard.press('Escape');
          await files.getByRole('dialog',{name:'添加',exact:true}).waitFor({state:'detached'});
          await files.getByRole('button',{name:'打开文件夹 '+long}).tap();
          await files.getByRole('button',{name:long+'，目录树'}).waitFor();await idle();
          await assertSingle();
          await files.getByRole('button',{name:'返回 根目录'}).tap();
          await files.getByText('z.txt',{exact:true}).waitFor();await idle();
        }else{
          assert.ok(await files.locator('.nf-classic-actions').isVisible());
          assert.ok(await files.getByRole('link',{name:'回收站',exact:true}).isVisible());
          assert.equal(await files.locator('.nf-directory-more').count(),0);
        }
        const n=reads.length;
        await refresh.click();await page.waitForFunction(()=>!document.querySelector('.nf-sync'));await idle();
        assert.ok(reads.length>n,'refresh must perform a fresh list read');
        await openFileTools(page);
        const sort=files.locator('.nf-file-sort .kv-choice-trigger');
        await sort.press('ArrowDown');
        const sorter=files.getByRole('radiogroup',{name:'排序方式'});
        await sorter.getByText('按名称升序').click();
        await files.locator('.nf-list .nf-entry[data-file-origin]').first().getByText('a.png',{exact:true}).waitFor();
        await openFileTools(page);
        assert.match(await files.locator('.nf-file-sort .kv-choice-trigger').getAttribute('aria-label'),/按名称升序/);
        await files.getByRole('button',{name:'平铺视图',exact:true}).click();
        await files.locator('.nf-list--grid').waitFor();
        await openFileTools(page);
        assert.equal(await files.getByRole('button',{name:'平铺视图',exact:true}).getAttribute('aria-pressed'),'true');
        await files.getByRole('button',{name:'列表视图',exact:true}).click();
        await files.locator('.nf-list--list').waitFor();
        await startFileSelection(page);
        const done=files.getByRole('button',{name:'退出选择',exact:true});
        await done.waitFor();
        assert.ok(await done.evaluate(el=>el===document.activeElement));
        await files.getByRole('checkbox',{name:'批量选择：a.png'}).check();
        await files.getByRole('checkbox',{name:'批量选择：z.txt'}).check();
        // #253's relocated share command must coexist with the new top-level More.
        const batch=files.getByRole('group',{name:'批量操作',exact:true});
        assert.equal(await files.getByRole('button',{name:'分享所选（2）',exact:true}).count(),0);
        const writes=[];
        const recordWrite=r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method()))writes.push(r.url());};
        page.on('request',recordWrite);
        await batch.getByRole('button',{name:'更多批量操作',exact:true}).click();
        await files.getByRole('dialog',{name:'更多批量操作',exact:true}).getByRole('button',{name:'分享所选（2）',exact:true}).click();
        const share=files.getByRole('dialog',{name:'合集与目录分享',exact:true});
        await share.getByRole('heading',{name:'创建文件合集',exact:true}).waitFor();
        assert.ok(await share.getByText('选中的 2 个文件',{exact:true}).isVisible());
        await page.keyboard.press('Escape');
        await share.waitFor({state:'detached'});
        assert.deepEqual(writes,[],'preview/cancel of the moved share command must not write');
        page.off('request',recordWrite);
        await done.click();
        const start=compact?files.locator('.nf-directory-more'):files.locator('.nf-select-mode');
        assert.ok(await start.evaluate(el=>el===document.activeElement));
        await openFileTools(page);
        await files.getByRole('button',{name:'筛选',exact:true}).click();
        await files.getByRole('button',{name:'文件类型：全部类型'}).click();
        await files.getByRole('radiogroup',{name:'文件类型'}).getByText('图片',{exact:true}).click();
        await files.getByRole('button',{name:'移除筛选：图片'}).waitFor();await idle();
        assert.equal(reads.at(-1).get('type'),'image');
        await files.getByRole('button',{name:'移除筛选：图片'}).click();
        await idle();
        await openFileTools(page);
        await files.getByRole(compact?'button':'link',{name:'回收站',exact:true}).click();
        await page.locator('.nf-bin-panel').waitFor();
        await page.getByRole('link',{name:'全部文件',exact:true}).click();
        await files.getByText('z.txt',{exact:true}).waitFor();
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: recycle list keeps ordinary directory and file size metadata visible',
  {skip:!enabled,timeout:40_000},async()=>{
  const browser=await createBrowser();
  const longPath='学习资料/高三复习/圆锥曲线与数列专题/普通课堂笔记整理/StudyFlowPersonalRevisionArchive';
  const entries=[
    {kind:'file',id:'notes.txt',name:'数学课程复习笔记_日本語_한국어资料.txt',folderPath:longPath,size:2048,trashedAt:1700000000000,storage:'r2'},
    {kind:'file',id:'draft.txt',name:'空白草稿.txt',folderPath:'',size:0,trashedAt:1700000000001,storage:'r2'},
    {kind:'folder',id:'folder:课程资料',name:'课程资料',folderPath:'学习资料/历史归档',trashedAt:1700000000002}
  ];
  try {
    for(const width of [320,390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width<960});
      try {
        page.setDefaultTimeout(6000);
        let data=entries,reads=0;
        await page.route('**/api/manage/trash?*',r=>{
          assert.equal(r.request().method(),'GET');reads++;
          return r.fulfill({json:{success:true,entries:data,next:null}});
        });
        await page.goto(origin+'/?view=files&tool=trash');
        const panel=page.locator('.nf-bin-panel'),rows=panel.locator('.nf-bin-row');
        await rows.first().waitFor();assert.equal(await rows.count(),3);
        const facts=await rows.evaluateAll(els=>els.map(row=>{
          const card=row.getBoundingClientRect(),identity=row.querySelector('.nf-identity');
          const strong=identity.querySelector('strong'),meta=identity.querySelector('small[title]');
          const range=document.createRange(),bounds=meta.getBoundingClientRect(),nameBounds=strong.getBoundingClientRect();
          const inside=(r,b)=>r.left>=b.left-1&&r.right<=b.right+1&&r.top>=b.top-1&&r.bottom<=b.bottom+1;
          range.selectNodeContents(strong);const nameFull=[...range.getClientRects()].every(r=>inside(r,nameBounds));
          range.selectNodeContents(meta);const pieces=[...range.getClientRects()];
          const full=pieces.every(r=>inside(r,bounds)),lines=new Set(pieces.map(r=>Math.round(r.top))).size;
          const sep=meta.textContent.lastIndexOf(' · ');
          if(sep>=0){range.setStart(meta.firstChild,sep+3);range.setEnd(meta.firstChild,meta.textContent.length);}
          const sizeFull=sep<0||[...range.getClientRects()].every(r=>inside(r,bounds));
          const controls=[...row.querySelectorAll('.nf3-actions button')].map(el=>{
            const r=el.getBoundingClientRect();
            return {width:r.width,height:r.height,within:inside(r,card)&&r.left>=identity.getBoundingClientRect().right-1};
          });
          return {name:strong.textContent,meta:meta.textContent,nameFull,full,sizeFull,lines,controls};
        }));
        assert.deepEqual(facts.map(r=>r.name),entries.map(r=>r.name));
        assert.deepEqual(facts.map(r=>r.meta),[longPath+' · 2 KB','根目录 · 0 B','学习资料/历史归档']);
        for(const [i,r] of facts.entries()){
          assert.ok(r.nameFull&&r.full&&r.sizeFull,JSON.stringify(r));
          assert.ok(r.controls.length===2&&r.controls.every(b=>b.within&&b.width>=44&&b.height>=44),JSON.stringify(r));
          if(width===1440||i>0)assert.equal(r.lines,1);
        }
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
        data=[];await page.reload();
        await panel.getByText('没有可显示的记录。',{exact:true}).waitFor();assert.equal(await rows.count(),0);
        assert.equal(reads,2);assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: recycle confirmation identifies same-name entries by their original location',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser(),name='讲义 & 例题.pdf';
  const dir='学习资料/原稿_<b>_复核/'+ 'StudyFlowRevisionArchive'.repeat(4);
  const entries=[
    {kind:'file',id:'root-copy',name,folderPath:'',trashedAt:1700000000000},
    {kind:'file',id:'folder-copy',name,folderPath:dir,trashedAt:1700000000001},
    {kind:'folder',id:'tree:00f00000-aaaa-aaaa-aaaa-000000000002',name:'历年',folderPath:'物理/历年',trashedAt:1700000000002}
  ];
  try {
    for(const width of [320,1280]){
      const compact=width<960,{page,ctx,errors}=await pageFixture(browser,{width,hasTouch:compact});
      try {
        page.setDefaultTimeout(5000);
        let writes=0;
        await page.route('**/api/manage/trash*',route=>{
          if(route.request().method()!=='GET'){writes++;return route.abort();}
          return route.fulfill({json:{success:true,entries,next:null}});
        });
        await page.goto(origin+'/?view=files');
        const files=page.locator('.nf-browser');await files.waitFor();
        await openFileTools(page);
        await files.getByRole(compact?'button':'link',{name:'回收站',exact:true}).click();
        const panel=page.locator('.nf-bin-panel'),rows=panel.locator('.nf-bin-row'),review=panel.locator('.nf3-confirm');
        for(const [i,action,location] of [[0,'永久删除','/'+name],[1,'永久删除','/'+dir+'/'+name],[2,'恢复','/物理/历年']]){
          await rows.nth(i).getByRole('button',{name:action,exact:true}).click();
          await review.getByRole('heading',{name:action,exact:true}).waitFor();
          assert.equal(await review.locator('strong').textContent(),entries[i].name);
          const note=review.locator('.nf-note');
          assert.ok((await note.textContent()).endsWith('原位置：'+location),await note.textContent());
          assert.equal(await note.locator('b').count(),0,'path is plain text');
          assert.ok(await note.evaluate(el=>{const b=el.getBoundingClientRect(),r=document.createRange();r.selectNodeContents(el);
            return [...r.getClientRects()].every(x=>x.left>=b.left-1&&x.right<=b.right+1)&&b.left>=0&&b.right<=innerWidth+1;}));
          const cancel=review.getByRole('button',{name:'取消',exact:true});
          await cancel.focus();await page.keyboard.press('Tab');
          assert.ok(await review.getByRole('button',{name:'确认：'+action,exact:true}).evaluate(el=>el===document.activeElement));
          await page.keyboard.press('Shift+Tab');await page.keyboard.press('Enter');
          await review.waitFor({state:'detached'});assert.equal(await rows.count(),3);
        }
        assert.equal(writes,0);assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: resizing share rows keeps keyboard focus on the intended action and record',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const bundle of [false,true])await t.test(bundle?'collections':'files',async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width:1200,hasTouch:true});
      try {
        page.setDefaultTimeout(5000);
        const path=bundle?'**/api/manage/share-bundles*':'**/api/manage/shares*';
        const rows=['first','second'].map(name=>bundle?{slug:name,title:name,fileCount:3,active:true}:
          {kvKey:name+'.txt',fileName:name,shareSlug:name,active:true});
        const requests=[],writes=[];
        page.on('request',r=>{if(r.method()!=='GET')writes.push(r.method());});
        await page.route(path,r=>{
          requests.push(r.request().method());return r.fulfill({json:{success:true,[bundle?'bundles':'shares']:rows}});
        });
        await page.goto(origin+'/?view=shares&tab='+(bundle?'bundles':'files'));
        const app=page.locator('.nshare'),row=app.locator('.ns-row').nth(1),layout=row.locator('.ns-row-actions');
        const action=name=>layout.locator('[aria-label="'+name+'"]');
        const resize=async compact=>{
          await page.setViewportSize({width:compact?390:1200,height:800});
          await row.locator(compact?'.ns-compact':'.ns-row-actions:not(.ns-compact)').waitFor();
          await page.evaluate(()=>window.Vue.nextTick());
        };
        const focused=()=>page.evaluate(()=>({name:document.activeElement.closest('.ns-row')?.querySelector('.ns-name')?.textContent,
          action:document.activeElement.getAttribute('aria-label')}));
        const primary=['复制链接','编辑'],secondary=['查看分享','查看分享二维码','撤销分享'];
        for(const name of [...primary,...secondary]){
          await action(name).focus();await resize(true);
          assert.deepEqual(await focused(),{name:'second',action:primary.includes(name)?name:'更多操作'});
          // Open disclosure with the keyboard, and exercise widening while focus is on a secondary action.
          if(secondary.includes(name)){
            await page.keyboard.press('Enter');await action(name).waitFor();await action(name).focus();
          }
          await resize(false);
          assert.deepEqual(await focused(),{name:'second',action:name});
        }
        await resize(true);
        const more=action('更多操作');await more.focus();await resize(false);
        assert.deepEqual(await focused(),{name:'second',action:'查看分享'});
        // Closing a different row's disclosure must not move this row's focus.
        await resize(true);
        await app.locator('.ns-row').first().getByRole('button',{name:'更多操作'}).press('Enter');
        await action('复制链接').focus();await resize(false);
        assert.deepEqual(await focused(),{name:'second',action:'复制链接'});
        // Filtering away the previously expanded row must not steal search focus.
        await resize(true);await more.press('Enter');
        const search=app.locator('.ns-search input');await search.fill('first');
        await row.waitFor({state:'detached'});assert.equal(await app.locator('.ns-row').count(),1);
        await page.setViewportSize({width:1200,height:800});
        await app.locator('.ns-row-actions:not(.ns-compact)').waitFor();
        assert.ok(await search.evaluate(el=>el===document.activeElement));
        // A share editor can be open without its originating row in the live UI.
        await app.getByRole('button',{name:'编辑',exact:true}).click();
        const title=app.getByLabel('分享标题',{exact:true});await title.focus();
        await page.setViewportSize({width:390,height:800});
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        assert.ok(await title.evaluate(el=>el===document.activeElement));
        assert.deepEqual(requests,['GET']);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    });
  } finally {await browser.close();}
});

test('browser: share directory chooser reveals the new folders in forward keyboard order',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser(),name=i=>'普通学习目录 '+String(i).padStart(2,'0');
  const folders=Array.from({length:82},(_,i)=>({path:name(i+1)}));
  try {
    for(const width of [390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width===390});
      try {
        page.setDefaultTimeout(5000);
        let directoryReads=0;
        await page.route('**/api/manage/folders*',r=>{
          directoryReads++;return r.fulfill({json:{success:true,folders}});
        });
        await page.goto(origin+'/?view=shares&tab=bundles');
        const app=page.locator('.nshare'),picker=app.locator('.nshare-picker');
        const open=app.getByRole('button',{name:'选择目录',exact:true});
        const more=picker.getByRole('button',{name:'显示更多目录',exact:true});
        await open.press('Enter');await more.waitFor();
        const list=picker.locator('.nf3-actions > button'),url=page.url(),reads=directoryReads;
        assert.equal(await list.count(),40);
        for(const i of [40,80]){
          await more.press('Enter');
          const first=picker.getByRole('button',{name:name(i),exact:true});
          await first.waitFor();
          assert.equal(await first.evaluate(el=>{
            const row=el.getBoundingClientRect(),list=el.closest('.nf3-actions').getBoundingClientRect();
            return el===document.activeElement&&row.top>=list.top-1&&row.bottom<=list.bottom+1;
          }),true,'the first revealed folder must have focus and be visible in its scroll window');
          await page.keyboard.press('Tab');
          assert.ok(await picker.getByRole('button',{name:name(i+1),exact:true}).evaluate(el=>el===document.activeElement));
        }
        assert.equal(await list.count(),83);assert.equal(await more.count(),0);
        const field=picker.getByRole('searchbox',{name:'筛选目标目录'});
        await field.fill(name(82));assert.equal(await list.count(),1);
        assert.equal(await list.first().textContent(),name(82));
        await field.fill('不存在');await picker.getByText('没有匹配的目录。',{exact:true}).waitFor();
        await field.fill('');await more.waitFor();assert.equal(await list.count(),40);
        await more.click();
        const pointerFirst=picker.getByRole('button',{name:name(40),exact:true});
        await pointerFirst.waitFor();
        assert.equal(await pointerFirst.evaluate(el=>el===document.activeElement),false);
        assert.equal(await list.count(),80);
        assert.equal(await app.locator('.ns-destination-path').textContent(),'根目录');
        assert.equal(page.url(),url);
        assert.equal(directoryReads,reads);
        await field.press('Escape');await picker.waitFor({state:'detached'});
        assert.ok(await open.evaluate(el=>el===document.activeElement));
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: collect groups destination and creation, clears only the selected revoked record after confirmation',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:390,theme:'light',hasTouch:true});
    const active={id:'a'.repeat(32),title:'活动照片',folder_path:'',expires_at:Date.now()+86400000,backend:'telegram',revoked:0};
    const past={...active,id:'b'.repeat(32),title:'期末作业',revoked:1,backend:'r2'};
    const writes=[];
    await page.route('**/api/manage/collect*',route=>{
      if(route.request().method()==='GET')return route.fulfill({json:{links:writes.length?[active]:[active,past],
        hasMore:false,defaultStorage:'telegram',storages:{r2:true,telegram:true}}});
      writes.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true,id:past.id,cleared:true}});
    });
    await page.goto(origin+'/?view=shares&tab=collect');
    const main=page.locator('#nshare-page-collect');
    const btn=name=>main.getByRole('button',{name,exact:true});
    await btn('清除记录').waitFor();
    assert.equal(await main.getByRole('button',{name:/默认使用|私有 R2/}).count(),0);
    assert.equal(await main.getByRole('region',{name:'收件目标目录'}).getByRole('button',{name:'新建收件链接'}).isEnabled(),true);
    assert.equal(await btn('撤销收件链接').count(),1);
    assert.equal(await btn('查看投递').count(),2);
    await page.setViewportSize({width:320,height:720});
    assert.equal(await main.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    await btn('清除记录').click();
    await main.getByText('期末作业',{exact:true}).waitFor();
    await main.getByText(/不会删除已接收的文件/).waitFor();
    await btn('取消').click();assert.deepEqual(writes,[]);
    await btn('清除记录').click();await btn('确认：清除记录').click();
    await btn('撤销收件链接').waitFor();
    await main.getByText('期末作业',{exact:true}).waitFor({state:'detached'});
    assert.deepEqual(writes,[{action:'clear-record',id:past.id,confirmed:true}]);
    assert.equal(await btn('清除记录').count(),0);
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
});

test('browser: creating a collection uses only the verified folder and current storage, including legacy drafts',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:1440,theme:'dark'});
    const writes=[];
    await page.route('**/api/manage/folders',route=>route.fulfill({json:{success:true,folders:[{path:'Art'}]}}));
    await page.route('**/api/manage/collect*',route=>{
      if(route.request().method()==='GET')return route.fulfill({json:{links:[],hasMore:false,defaultStorage:'telegram',storages:{r2:true,telegram:true}}});
      writes.push(route.request().postDataJSON());
      return route.fulfill({status:201,json:{id:'a'.repeat(32),url:origin+'/collect.html#'+'b'.repeat(64)}});
    });
    const body=await readFile(path.join(ROOT,'index.html'));
    await page.route('**/admin/shares?*',route=>route.fulfill({body,contentType:'text/html'}));
    const main=page.locator('#nshare-page-collect');
    const btn=name=>main.getByRole('button',{name,exact:true});
    await page.goto(origin+'/?view=shares&tab=collect');
    await btn('选择目录').click();await btn('Art').click();
    await btn('新建收件链接').click();
    await main.getByText('目标目录：Art',{exact:true}).waitFor();
    assert.equal(await btn('Telegram').getAttribute('aria-pressed'),'true');
    await btn('私有 R2').click();
    await main.getByLabel('收件标题',{exact:true}).fill('作业');
    await btn('核对并继续').click();assert.deepEqual(writes,[]);
    await btn('确认：创建收件链接').click();
    await main.getByLabel('一次性收件链接').waitFor();
    assert.deepEqual(writes.map(b=>[b.action,b.folderPath,b.storage]),[['create','Art','r2']]);
    await page.goto(origin+'/admin/shares?tab=collect&folder=Art');
    await main.getByText('目标目录：Art',{exact:true}).waitFor();
    assert.equal(await btn('Telegram').getAttribute('aria-pressed'),'true');
    assert.equal(writes.length,1);
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
});

test('browser: admitted Files overlaps the remaining scripts and adopts both reads only once',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser(),auth=Promise.withResolvers(),scripts=Promise.withResolvers();
  try {
    const {page,requests,errors}=await pageFixture(browser,{width:1280,auth:()=>auth.promise});
    page.setDefaultTimeout(4000);
    await page.route('**/assets/js/quick-look.js',async route=>{await scripts.promise;await route.fallback();});
    const folders=page.waitForRequest('**/api/manage/folders'), list=page.waitForRequest('**/api/manage/list?*');
    await page.route('**/api/manage/list?*',route=>route.fulfill({json:{keys:[{name:'visible.txt',metadata:{folderPath:'docs'}}],after:null}}));
    await page.goto(origin+'/?view=files&folder=docs',{waitUntil:'commit'});
    await page.locator('[data-native-skeleton]').waitFor();
    assert.ok(!requests.some(privateRoute));
    auth.resolve(role.admin);
    const [tree,files]=await Promise.all([folders,list]);
    for(const r of [tree,files])assert.equal(r.headers()['x-kvault-list'],'workspace');
    assert.equal(new URL(files.url()).searchParams.get('folder'),'docs');
    assert.equal(await page.locator('[data-protected]').count(),0);
    scripts.resolve();
    await page.getByText('visible.txt',{exact:true}).waitFor();
    assert.equal(await page.locator('.nv-home,.nshare').count(),0);
    assert.equal(requests.filter(privateRoute).length,2);
    assert.equal(requests.filter(r=>r==='/api/auth/check').length,1);
    assert.deepEqual(errors,[]);
  }finally{auth.resolve(role.admin);scripts.resolve();await browser.close();}
});

test('browser: public verification capsule hands off to Home without shifting the heading or dock',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,motion,low] of [[390,'light','no-preference',false],[320,'dark','reduce',false],[1440,'light','no-preference',true]]){
      const gate=Promise.withResolvers();
      const {ctx,page,errors}=await pageFixture(browser,{width,theme,auth:()=>gate.promise});
      try {
        page.setDefaultTimeout(4000);
        await page.emulateMedia({reducedMotion:motion});
        if(low)await page.addInitScript(()=>localStorage.setItem('liveEngine','0'));
        await page.goto(origin+'/');
        const note=page.getByRole('status').filter({hasText:'正在验证访问权限'});
        assert.ok(await note.evaluate(el=>{
          const b=el.getBoundingClientRect(),style=getComputedStyle(el);
          return Math.abs(b.left+b.width/2-document.body.getBoundingClientRect().width/2)<1 && b.top>=0 &&
            (innerWidth>=960 ? b.top>=document.querySelector('.nv-bar').getBoundingClientRect().bottom :
              b.bottom<=document.querySelector('.nv-skeleton h1').getBoundingClientRect().top) &&
            parseFloat(style.borderRadius)>=b.height/2 && style.pointerEvents==='none';
        }));
        const title=await page.locator('.nv-skeleton h1').boundingBox();
        const dockPositions=()=>page.locator(layout+' a:visible').evaluateAll(links=>links.map(el=>el.getBoundingClientRect().x));
        const dock=await dockPositions();
        assert.equal(dock.length,5);
        await page.evaluate(()=>{
          window.reveals=0;
          document.addEventListener('animationstart',e=>{
            if(e.target.matches('.nv-home-grid') && document.querySelector('.nv-skeleton[inert]'))window.reveals++;
          });
        });
        gate.resolve(role.admin);
        await page.locator('[data-native-upload-ready]').waitFor();
        await page.locator('[data-native-skeleton]').waitFor({state:'detached'});
        assert.equal(await note.count(),0);
        assert.equal(await page.evaluate(()=>window.reveals),motion==='reduce'||low?0:1);
        const home=await page.locator('#nv-home-title').boundingBox();
        assert.ok(Math.abs(title.y-home.y)<1 && Math.abs(title.x-home.x)<1,JSON.stringify({width,title,home}));
        assert.deepEqual(await dockPositions(),dock);
        assert.deepEqual(errors,[]);
      }finally{gate.resolve(role.admin);await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: native entry paints before auth and never requests code on section switches',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme] of [[1100,'light'],[360,'dark']]){
      const gate=Promise.withResolvers(),entered=Promise.withResolvers();
      const f=await pageFixture(browser,{width,theme,auth:()=>{entered.resolve();return gate.promise;}});
      try {
        const {page,requests,errors}=f;
        await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
        await entered.promise;
        await page.locator(layout).waitFor();
        await page.locator('#workspace-content').waitFor();
        assert.equal(await page.locator(rootSelector).getAttribute('data-auth-state'),'pending');
        assert.equal(requests.some(privateRoute),false);
        assert.equal(await page.getByText('正在加载工作台',{exact:false}).count(),0);
        gate.resolve(role.admin);
        await page.locator(rootSelector+'[data-workspace-ready][data-auth-state=admin]').waitFor();
        await page.locator('[data-native-upload-ready]').waitFor();
        await page.waitForLoadState('networkidle');
        assert.equal(await page.locator('[data-native-view=files],[data-native-view=shares]').count(),0);
        assert.equal(requests.filter(x=>x==='/api/manage/list').length,width<960?1:0,'only mobile admin Home loads one recent slice');
        assert.equal(await page.getByRole('heading',{name:'最近文件'}).count(),width<960?1:0);
        const start=requests.length;
        await page.evaluate(()=>{window.__nativeHomeDom=document.querySelector('[data-native-view=home]');});
        for(const area of ['files','shares','transfers','settings','home']){
          await page.locator(layout+' a[data-section="'+area+'"]').click();
          await page.locator('[data-native-view="'+area+'"]').waitFor();
          assert.equal(await page.locator(layout).count(),1);
          assert.equal(await page.locator(layout+' a[aria-current=page]').getAttribute('data-section'),area);
          assert.equal(await page.locator('[data-native-view]:visible').count(),1);
        }
        assert.equal(await page.evaluate(()=>window.__nativeHomeDom===document.querySelector('[data-native-view=home]')),true);
        assert.deepEqual(requests.slice(start).filter(staticCode),[]);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
        assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
        assert.deepEqual(errors,[]);
      } finally {gate.resolve(role.admin);await f.ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: mobile Home reads recent uploads across folders and links to their files without leaking to guests',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const now=new Date(),year=now.getFullYear();
  const ts=y=>new Date(y,now.getMonth(),Math.min(now.getDate(),28)).getTime();
  const row=(name,label,path,TimeStamp)=>({name,metadata:{fileName:label,TimeStamp,folderPath:path}});
  const rows=[row('field.jpg','野外照片.jpg','相册',ts(year)),row('budget.pdf','预算表.pdf','',ts(year-1)),row('song.mp3','歌曲.mp3','音乐',ts(year-2))];
  const f=await pageFixture(browser,{width:320,theme:'light',hasTouch:true});
  try {
    let recentReads=0;
    f.page.setDefaultTimeout(6000);
    await f.page.route('**/api/manage/list?*',r=>{
      const p=new URL(r.request().url()).searchParams;
      if(p.has('limit')){
        assert.deepEqual([...p],[['limit','3']]);
        assert.equal(r.request().headers()['x-kvault-list'],'recent');
        return r.fulfill(++recentReads===1?{status:500,json:{}}:{json:{keys:rows}});
      }
      const folder=p.get('folder'), q=p.get('q');
      return r.fulfill({json:{keys:rows.filter(x=>q?x.name===q:x.metadata.folderPath===folder),after:null}});
    });
    await f.page.route('**/api/manage/folders',r=>r.fulfill({json:{folders:[{path:'相册'},{path:'音乐'}]}}));
    await f.page.goto(origin+'/');
    const recent=f.page.getByRole('region',{name:'最近文件'});
    await recent.getByText('暂时无法读取最近文件').waitFor();
    await recent.getByRole('button',{name:'重试'}).click();
    await recent.getByRole('link',{name:/野外照片/}).waitFor();
    assert.deepEqual(await recent.locator('.nv-recent-name').allTextContents(),rows.map(x=>x.metadata.fileName));
    assert.match(await recent.getByRole('link',{name:/野外照片/}).getAttribute('href'),/locate=field\.jpg/);
    assert.equal(await recent.locator('time').count(),3);
    const dates=await recent.locator('time').allTextContents();
    assert.ok(!dates[0].includes(String(year)));
    assert.ok(dates[1].includes(String(year-1)));
    assert.ok(dates[2].includes(String(year-2)));
    assert.ok(await recent.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.equal(recentReads,2);
    await recent.getByRole('link',{name:/野外照片/}).click();
    await f.page.locator('[data-native-view=files]:visible').getByText('野外照片.jpg',{exact:true}).first().waitFor();
    assert.equal(new URL(f.page.url()).searchParams.get('locate'),'field.jpg');
    assert.deepEqual(f.errors,[]);
    const g=await pageFixture(browser,{width:390,auth:role.guest});
    try {
      await g.page.goto(origin+'/?upload=1');
      await g.page.getByRole('heading',{name:'文件传输'}).waitFor();
      assert.equal(await g.page.getByRole('heading',{name:'最近文件'}).count(),0);
      assert.ok(!g.requests.includes('/api/manage/list'));
    } finally {await g.ctx.close();}
  } finally {await f.ctx.close();await browser.close();}
});


test('browser: recent same-name files in different folders expose their directory without another read',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [320,390])await t.test(String(width),async()=>{
      const {page,ctx,requests,errors}=await pageFixture(browser,{width,theme:width===320?'light':'dark',hasTouch:true});
      const middle='课程资料/'+('A'.repeat(64));
      const nested=middle+'/归档';
      const label='学习笔记.pdf',stamp=Date.now();
      const row=(name,fileName,folderPath)=>({name,metadata:{fileName,folderPath,TimeStamp:stamp,mimeType:'application/pdf',fileSize:100,storageType:'r2'}});
      const rows=[row('root-copy.pdf',label,''),row('folder-copy.pdf',label,nested),row('unique.pdf','其他资料.pdf','其他目录')];
      const writes=[];page.on('request',r=>{if(['POST','PUT','DELETE','PATCH'].includes(r.method()))writes.push(r.url());});
      let recentReads=0;
      try {
        page.setDefaultTimeout(6000);
        await page.route('**/api/manage/list?*',r=>{
          const p=new URL(r.request().url()).searchParams;
          if(r.request().headers()['x-kvault-list']==='recent'){
            assert.deepEqual([...p],[['limit','3']]);recentReads++;
            return r.fulfill({json:{keys:rows}});
          }
          const folder=p.get('folder')??'',q=p.get('q');
          return r.fulfill({json:{keys:rows.filter(x=>q?x.name===q:x.metadata.folderPath===folder),after:null}});
        });
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:['课程资料',middle,nested,'其他目录'].map(path=>({path}))}}));
        await page.goto(origin+'/');
        const recent=page.getByRole('region',{name:'最近文件'}),links=recent.locator('.nv-recent-list li > a');
        await links.nth(2).waitFor();
        assert.deepEqual(await recent.locator('.nv-recent-name').allTextContents(),rows.map(x=>x.metadata.fileName));
        const dates=await recent.locator('time').allTextContents();
        assert.equal(dates.length,3);assert.equal(dates[0],dates[1]);
        const display=await links.evaluateAll(els=>els.map(el=>{
          const p=el.querySelector('.nv-recent-path');
          return {text:el.innerText.replace(/\s+/g,' ').trim(),path:p?.innerText??null,
            title:p?.getAttribute('title')??null,
            fits:!p||(p.clientWidth>0&&p.getBoundingClientRect().height>0&&p.scrollWidth<=p.clientWidth+1)};
        }));
        const accessiblePaths=[await recent.getByRole('link',{name:/根目录/}).count(),await recent.getByRole('link',{name:/归档/}).count()];
        const targets=await links.evaluateAll(els=>els.map(el=>{const p=new URL(el.href).searchParams;return [p.get('folder')??'',p.get('locate')];}));
        assert.deepEqual(targets,rows.map(x=>[x.metadata.folderPath,x.name]));
        assert.equal(recentReads,1);
        assert.equal(requests.filter(x=>x==='/api/manage/list').length,1);
        assert.equal(requests.filter(x=>x==='/api/manage/folders').length,0);
        assert.ok(await recent.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        assert.ok(display.every(x=>x.fits),'the long folder path must wrap within its row');
        await links.nth(1).click();
        await page.locator('[data-native-view=files]:visible .nf-entry[data-ql-key="folder-copy.pdf"]').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('folder'),nested);
        assert.equal(new URL(page.url()).searchParams.get('locate'),'folder-copy.pdf');
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
        console.log('recent duplicate display:',width,JSON.stringify({display,accessiblePaths}));
        assert.deepEqual(display.map(x=>[x.path,x.title]),[['根目录','根目录'],[nested,nested],[null,null]],
          'only same-named files from distinct folders show a path');
        assert.notEqual(display[0].text,display[1].text,'same-day copied filenames must be distinguishable');
        assert.deepEqual(accessiblePaths,[1,1]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: a keyboard retry keeps recent-file focus in place without stealing later focus',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light'});
  let unblock=()=>{};
  try {
    page.setDefaultTimeout(5000);
    let reads=0;
    const pending=new Promise(resolve=>{unblock=resolve;});
    await page.route('**/api/manage/list?*',async route=>{
      ++reads;
      if(reads<3)return route.fulfill({status:500,json:{}});
      await pending;
      return route.fulfill({json:{keys:[{name:'sample.txt',metadata:{fileName:'本地示例.txt',folderPath:'',TimeStamp:1700000000000}}]}});
    });
    await page.goto(origin+'/');
    const card=page.getByRole('region',{name:'最近文件'}),content=page.locator('#nv-recent-content');
    const retry=card.getByRole('button',{name:'重试'});
    await retry.waitFor();
    await retry.focus();
    const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/list' && r.status()===500);
    await page.keyboard.press('Enter');
    await response;
    await retry.waitFor();
    assert.equal(reads,2);
    assert.equal(await content.evaluate(el=>el===document.activeElement),true,'retry must keep keyboard focus within the card');
    await page.keyboard.press('Tab');
    assert.equal(await retry.evaluate(el=>el===document.activeElement),true,'Tab should reach the renewed retry action');
    await page.keyboard.press('Enter');
    await card.getByText('正在读取最近文件…').waitFor();
    assert.equal(await content.evaluate(el=>el===document.activeElement),true);
    const files=card.getByRole('link',{name:/前往文件/});
    await files.focus();
    unblock();
    const row=card.getByRole('link',{name:/本地示例/});
    await row.waitFor();
    assert.equal(await files.evaluate(el=>el===document.activeElement),true,'a later response must not steal manually moved focus');
    await page.keyboard.press('Tab');
    assert.equal(await row.evaluate(el=>el===document.activeElement),true,'the refreshed row remains reachable');
    assert.equal(reads,3);
    reads=0;
    await page.reload();
    await retry.waitFor();
    const pointerResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/list' && r.status()===500);
    await retry.click();
    await pointerResponse;
    await retry.waitFor();
    assert.equal(reads,2);
    assert.equal(await content.evaluate(el=>el===document.activeElement),false,'pointer retry must not force keyboard focus');
    assert.deepEqual(errors,[]);
  }finally{unblock();await ctx.close();await browser.close();}
});

test('browser: mobile Home eye collapses recent files and remembers it without a hidden read',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:320,theme:'dark',hasTouch:true});
  try {
    let reads=0;
    await page.route('**/api/manage/list?limit=3',r=>{
      reads++;
      return r.fulfill({json:{keys:[{name:'mobile.png',metadata:{fileName:'手机照片.png',folderPath:'',TimeStamp:1700000000000}}]}});
    });
    const recent=page.getByRole('region',{name:'最近文件'});
    const hide=recent.getByRole('button',{name:'隐藏最近文件'}),show=recent.getByRole('button',{name:'显示最近文件'});
    const row=recent.getByRole('link',{name:/手机照片/});
    await page.goto(origin+'/');
    await row.waitFor();
    assert.equal(await hide.getAttribute('aria-expanded'),'true');
    assert.ok(await hide.evaluate(el=>el.offsetWidth>=44&&el.offsetHeight>=44&&el.querySelector('svg').getBoundingClientRect().width<=20));
    await hide.tap();
    assert.equal(await show.getAttribute('aria-expanded'),'false');
    assert.equal(await recent.locator('.nv-recent-name').count(),0);
    await page.reload();
    await show.waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(reads,1,'collapsed preference prevents a fetch on reload');
    assert.equal(await recent.locator('.nv-recent-name').count(),0);
    await show.tap();
    await row.waitFor();
    assert.equal(reads,2);
    assert.equal(await hide.getAttribute('aria-expanded'),'true');
    assert.equal(await recent.getByRole('link',{name:/前往文件/}).isVisible(),true);
    assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: mobile Home keeps the recent-file eye in sync across two open tabs',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const first=await pageFixture(browser,{width:390,hasTouch:true});
    let secondRole=role.admin;
    const second=await pageFixture(browser,{context:first.ctx,auth:()=>secondRole});
    const tabs=[first,second],reads=[0,0];
    const recent=page=>page.getByRole('region',{name:'最近文件'});
    const row=page=>recent(page).getByRole('link',{name:/报告草稿/});
    const eye=(page,verb)=>recent(page).getByRole('button',{name:verb+'最近文件'});
    for(const [i,{page}] of tabs.entries()){
      await page.route('**/api/manage/list?limit=3',route=>{
        reads[i]++;
        return route.fulfill({json:{keys:[{name:'report.pdf',metadata:{fileName:'报告草稿.pdf',folderPath:''}}]}});
      });
      await page.goto(origin+'/');
      await row(page).waitFor();
    }
    await row(second.page).focus();
    assert.equal(await row(second.page).evaluate(el=>el===document.activeElement),true);
    await eye(first.page,'隐藏').tap();
    await eye(second.page,'显示').waitFor({timeout:5000});
    const hiddenFocus=await second.page.evaluate(()=>{
      const el=document.activeElement;
      return el===document.body?'BODY':el?.getAttribute('aria-label')||el?.textContent?.trim()||null;
    });
    const focusKept=await eye(second.page,'显示').evaluate(el=>el===document.activeElement);
    for(const {page} of tabs)assert.equal(await recent(page).locator('.nv-recent-name').count(),0);
    assert.deepEqual(reads,[1,1],'hiding does not refresh either tab');
    const homeNav=first.page.locator(layout+' a[data-section="home"]');
    await homeNav.focus();assert.ok(await homeNav.evaluate(el=>el===document.activeElement));
    await eye(second.page,'显示').tap();
    await Promise.all(tabs.map(({page})=>row(page).waitFor()));
    const outsideKept=await homeNav.evaluate(el=>el===document.activeElement);
    assert.deepEqual(reads,[2,2],'showing loads exactly one fresh slice per open Home');

    secondRole=role.guest;
    await second.page.goto(origin+'/?upload=1');
    await second.page.getByRole('heading',{name:'文件传输'}).waitFor();
    await eye(first.page,'隐藏').tap();
    await eye(first.page,'显示').tap();
    await row(first.page).waitFor();
    assert.equal(await recent(second.page).count(),0);
    assert.deepEqual(reads,[3,2],'a preference change never admits a guest to the recent list');
    assert.deepEqual(tabs.flatMap(tab=>tab.errors),[]);
    console.log('ordinary recent-file cross-tab focus:',JSON.stringify({hiddenFocus,focusKept,outsideKept}));
    assert.equal(outsideKept,true,'synchronizing visibility must not steal focus from navigation');
    assert.equal(focusKept,true,'hiding a focused recent-file region in another tab returns focus to its eye control');
  }finally{await browser.close();}
});

test('browser: member Home shares one all-files search across breakpoints and preserves the drop and URL targets',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const auth={...role.admin,airdrop:{enabled:true,nodes:[{key:'r2',label:'R2',maxBytes:1024}]}};
  const {ctx,page,requests,errors}=await pageFixture(browser,{width:390,auth});
  try {
    await page.goto(origin+'/');
    const home=page.locator('[data-native-view=home]'),search=page.getByRole('searchbox',{name:'搜索全部文件'});
    await home.waitFor();
    await search.fill('   暑期照片 01  ');
    for(const width of [320,390,800,959,960,1440,390]){
      await page.setViewportSize({width,height:800});
      // Check immediately: a stale pixel border-shape can clip a widened banner
      // for one frame. The rest of the responsive shell may settle afterwards.
      assert.ok(await page.evaluate(()=>{
        const i=document.querySelector('.nv-folder-art').getBoundingClientRect();
        return !!document.elementFromPoint(i.x+i.width/2,i.y+i.height/2)?.closest('[data-native-upload-ready]');
      }),'folder opens the picker immediately after resizing to '+width+'px');
      await page.waitForFunction(w=>innerWidth===w&&document.querySelector('.nv-bar').classList.contains('nv-bar--library')===(w<960),width);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await page.getByRole('search').count(),1);
      assert.equal(await search.inputValue(),'   暑期照片 01  ');
      assert.equal(await page.locator('[data-global-airdrop]:visible').count(),1);
      const compact=width<960;
      assert.equal(await home.locator('#nv-upload-hint').textContent(),compact?'支持相册、文件及链接转存':'拖入文件，或直接粘贴截图');
      assert.equal(await home.getByRole('link',{name:'回收站',exact:true}).count(),compact?0:1);
      assert.equal(await home.getByRole('link',{name:'收藏',exact:true}).count(),1);
      assert.equal(await home.locator('.nv-tools [data-global-airdrop]').count(),compact?1:0);
      for(const [href,symbol] of [['/show',compact?'nv-gallery':'nv-image'],['/webdav.html',compact?'nv-plug':'nv-folder']]){
        assert.equal(await home.locator('.nv-tools a[href="'+href+'"] use').getAttribute('href'),'#'+symbol);
        assert.equal(await page.locator('symbol#'+symbol).count(),1);
      }
      if(compact){
        assert.ok(await home.locator('#nv-home-title').evaluate(el=>getComputedStyle(el).fontFamily===getComputedStyle(el.closest('article').querySelector('h2')).fontFamily&&Number(getComputedStyle(el).fontWeight)>=700));
        assert.ok(await home.locator('.nv-home-url a').evaluate(el=>getComputedStyle(el).borderTopStyle==='solid'&&getComputedStyle(el).backgroundColor!=='rgba(0, 0, 0, 0)'));
      }
      const layout=await home.evaluate(el=>{
        const box=selector=>el.querySelector(selector).getBoundingClientRect();
        const upload=box('.nv-home-upload'),types=box('.nv-home-types'),tools=box('.nv-home-tools');
        const url=box('.nv-home-url a'),air=document.querySelector('[data-global-airdrop]').getBoundingClientRect();
        const icon=box('.nv-folder-art'),target=document.elementFromPoint(icon.x+icon.width/2,icon.y+icon.height/2);
        return {
          overflow:document.documentElement.scrollWidth>innerWidth,
          bannerPicks:!!target?.closest('[data-native-upload-ready]'),
          paired:types.left>=upload.right&&Math.abs(types.top-upload.top)<1,
          reachable:Math.min(url.height,air.height)>=44&&tools.top>=upload.bottom&&
            document.elementFromPoint(url.x+url.width/2,url.y+url.height/2)?.closest('a')===el.querySelector('.nv-home-url a'),
        };
      });
      assert.deepEqual(layout,{overflow:false,bannerPicks:true,paired:width>=960,reachable:true},'Home at '+width+'px');
    }
    assert.equal(requests.filter(privateRoute).every(x=>x==='/api/manage/list'),true);
    await search.press('Enter');
    await page.locator('[data-native-view=files]').waitFor();
    const params=new URL(page.url()).searchParams;
    assert.equal(params.get('q'),'暑期照片 01');assert.equal(params.get('scope'),'all');
    assert.equal(await page.locator('.nv-bar .nv-search:visible').count(),0);
    await page.goBack();await home.waitFor();await search.waitFor();
    await home.getByRole('link',{name:'URL 转存'}).click();
    await page.locator('#ntx-tab-url[aria-selected=true]').waitFor();
    assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: background transitions leave the workbench active, and a refused list stays stopped',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  let checks=0,reads=0;
  const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light',hasTouch:true,auth:()=>{
    checks++;
    return role.admin;
  }});
  try {
    page.setDefaultTimeout(5000);
    await page.route('**/api/manage/shares*',route=>route.fulfill({status:++reads===1?403:500,json:{}}));
    await page.goto(origin+'/');
    const home=page.locator('[data-native-view=home]');
    await home.waitFor();
    for(const hidden of [true,false,true,false]){
      await setVisibility(page,hidden);
      assert.equal(await home.isVisible(),true);
      assert.equal(await page.locator('.nv-main[inert],.nv-bar[inert],.nv-recheck,.nv-check-progress').count(),0);
    }
    assert.equal(checks,1);
    await page.locator(layout+' a[data-section="shares"]').click();
    await page.getByText(/此列表未能读取/).waitFor();
    assert.deepEqual([reads,checks],[1,2]);
    assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: history restoration verifies admission, times out safely and permits retry without writing',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,identity,path] of [[320,role.guest,'/?upload=1'],[1440,role.admin,'/?view=files']]){
      const hanging=Promise.withResolvers(),started=Promise.withResolvers();
      let attempt=0;
      const {page,ctx,requests,errors}=await pageFixture(browser,{width,auth:()=>{
        attempt++;
        if(attempt===2){started.resolve();return hanging.promise;}
        if(attempt===4)return new Response('',{status:401});
        return identity;
      }});
      try {
        page.setDefaultTimeout(5000);
        const writes=[];
        page.on('request',r=>{if(r.method()!=='GET')writes.push(r.method());});
        await page.goto(origin+path);
        const view=page.locator(identity===role.admin?'[data-native-view=files]':'[data-native-view=home]');
        await view.waitFor();
        await page.clock.install();
        await resumeFromHistory(page);await started.promise;
        assert.equal(await view.count(),0,'old private view is removed while the restored document verifies');
        assert.equal(await page.locator('.nv-recheck,.nv-check-progress').count(),0);
        await page.clock.fastForward(12_001);
        const error=page.locator('.nv-error');
        await error.waitFor();
        assert.equal(await page.locator('[data-native-view]').count(),0);
        const retry=error.getByRole('button',{name:'重试'});
        assert.ok(await retry.evaluate(el=>{
          const r=el.getBoundingClientRect();
          return r.height>=44&&r.left>=0&&r.right<=innerWidth&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }));
        await retry.click();await view.waitFor();
        hanging.resolve({authenticated:false,authRequired:true});
        assert.equal(attempt,3);
        await resumeFromHistory(page);
        await error.waitFor();
        assert.equal(await page.locator('[data-native-view]').count(),0);
        await retry.click();await view.waitFor();
        assert.equal(attempt,5);
        if(identity===role.guest)assert.equal(requests.some(privateRoute),false);
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      } finally {hanging.resolve(identity);await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: member Home links to verified transfers only until the queue is cleared',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,ctx,requests,errors}=await pageFixture(browser,{width:320,hasTouch:true});
    const release=Promise.withResolvers();
    try {
      await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[
        {id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
      const name='transfer-fixture.txt';
      await page.route('**/api/manage/upload/direct',async r=>{
        await release.promise;
        return r.fulfill({json:[{src:'/file/'+name,fileName:name,size:7}]});
      });
      await page.goto(origin+'/');
      const home=page.locator('.nv-home'),jump=home.getByRole('link',{name:/查看队列/});
      const goHome=async()=>{await page.locator(layout+' a[data-section=home]').click();await home.waitFor();};
      await home.waitFor();
      assert.equal(await jump.count(),0);
      const choosing=page.waitForEvent('filechooser');
      await home.getByRole('button',{name:'选择文件上传'}).tap();
      await (await choosing).setFiles({name,mimeType:'text/plain',buffer:Buffer.from('fixture')});
      const card=page.locator('.kv-transfer-card').filter({hasText:name});
      await card.waitFor();await goHome();
      assert.equal(await jump.count(),0,'unconfirmed tasks are not receipts');
      release.resolve();
      await jump.waitFor();
      assert.match(await jump.innerText(),/已完成 1 项传输/);
      assert.doesNotMatch(await home.innerText(),/transfer-fixture/);
      assert.ok(!requests.includes('/api/manage/folders'));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.locator(layout+' a[data-section=files]').click();
      await page.locator('[data-file-origin=receipt]').filter({hasText:name}).waitFor({timeout:4000});
      await goHome();
      await jump.click();
      await page.locator('#ntx-tab-queue[aria-selected=true]').waitFor();await card.waitFor();
      await page.getByRole('button',{name:/清理已结束/}).click();
      await page.getByRole('button',{name:'确认清理'}).click();
      await card.waitFor({state:'detached'});await goHome();
      assert.equal(await jump.count(),0,'local history must not repopulate the shortcut');
      assert.deepEqual(errors,[]);
    } finally {release.resolve();await ctx.close();}
  } finally {await browser.close();}
});

test('browser: desktop folder drop inside Files preserves nested uploads, empty leaves and loose files',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:1200,theme:'light'});
  try {
    page.setDefaultTimeout(7000);
    const writes=[],markers=[];let folderReads=0;
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[
      {id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/folders',r=>{
      if(r.request().method()==='POST'){
        const {path}=r.request().postDataJSON();markers.push(path);
        return r.fulfill({json:{success:true,path}});
      }
      folderReads++;
      const paths=['已有目录',...(markers.length?['已有目录/照片','已有目录/照片/空目录']:[]),
        ...writes.filter(([name])=>name==='nested.txt').map(([,path])=>path)];
      return r.fulfill({json:{success:true,folders:[...new Set(paths)].map(path=>({path}))}});
    });
    await page.route('**/api/manage/upload/direct',r=>{
      const b=r.request().postDataBuffer().toString();
      const name=b.match(/filename="([^"]+)"/)[1], path=b.match(/name="folderPath"\r\n\r\n([^\r]*)/)[1];
      writes.push([name,path]);return r.fulfill({json:[{src:'/file/'+name,fileName:name,size:7}]});
    });
    await page.goto(origin+'/?view=files&folder='+encodeURIComponent('已有目录'));
    await page.locator('.nf-tree button:enabled').first().waitFor();
    assert.equal(folderReads,1);
    await page.evaluate(()=>{
      const data=new DataTransfer();
      const file=name=>new File(['fixture'],name,{type:'text/plain'});
      const leaf=name=>({name,isFile:true,file:cb=>queueMicrotask(()=>cb(file(name)))});
      const dir=(name,children)=>({name,isDirectory:true,createReader:()=>{
        const batches=[...children.map(child=>[child]),[]];return {readEntries:cb=>queueMicrotask(()=>cb(batches.shift()))};
      }});
      const loose=file('loose.txt');data.items.add(loose);
      Object.defineProperty(data,'items',{value:[
        {kind:'file',webkitGetAsEntry:()=>dir('照片',[dir('子目录',[leaf('nested.txt')]),dir('空目录',[])])},
        {kind:'file',webkitGetAsEntry:()=>null,getAsFile:()=>loose}
      ]});
      document.querySelector('[data-native-view=files]').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
    });
    const queue=page.locator('[data-native-transfer-view]');
    await queue.getByText('已创建 1 个空文件夹。',{exact:true}).waitFor();
    await queue.locator('.kv-transfer-card').filter({hasText:'loose.txt'}).getByText('上传完成',{exact:true}).first().waitFor();
    assert.deepEqual(writes.sort(),[['loose.txt','已有目录'],['nested.txt','已有目录/照片/子目录']]);
    assert.deepEqual(markers,['已有目录/照片/空目录']);
    await page.locator(layout+' a[data-section="files"]').click();
    await page.locator('[data-native-view=files]:visible').getByText('照片',{exact:true}).first().waitFor();
    assert.equal(folderReads,2);
    assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: unreadable folder drop shows one error on the current surface and allows a later file drop',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [section,width] of [['home',1280],['files',1280],['transfers',390]])await t.test(section,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        page.setDefaultTimeout(4000);
        const writes=[];
        page.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{success:true,folders:[{path:'已有目录'}]}}));
        await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
          id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
        let destination;
        await page.route('**/api/manage/upload/direct',r=>{
          destination=r.request().postDataBuffer().toString().match(/name="folderPath"\r\n\r\n([^\r]*)/)[1];
          return r.fulfill({json:[{src:'/file/after',fileName:'after.txt',size:7}]});
        });
        await page.goto(origin+'/?view='+section+(section==='files'?'&folder='+encodeURIComponent('已有目录'):''));
        const ready=page.locator({home:'[data-native-upload-ready]',files:'.nf-tree button:enabled',transfers:'.ntx-drop'}[section]);
        await ready.first().waitFor();
        const surface=page.locator('[data-native-view='+section+']');
        const view=page.locator('[data-native-transfer-view]');
        const message='读取拖入的文件夹失败，请直接选择文件';
        const toast=page.locator('.toast-stack .toast.error').getByText(message,{exact:true});
        const inline=view.getByText(message+'。',{exact:true});
        await surface.evaluate(el=>{
          const data=new DataTransfer();data.items.add(new File(['partial'],'folder-marker.txt'));
          const directory={isDirectory:true,name:'测试目录',createReader(){return {readEntries(_resolve,reject){
            queueMicrotask(()=>reject(new DOMException('private local path','NotReadableError')));
          }}}};
          Object.defineProperty(data,'items',{value:[{kind:'file',webkitGetAsEntry:()=>directory}]});
          el.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
        });
        await (section==='transfers'?inline:toast).waitFor();
        assert.equal(await (section==='transfers'?toast:inline).filter({visible:true}).count(),0,'show feedback only once');
        assert.equal(await surface.isVisible(),true,'a failed read must not send the user to Transfers');
        assert.equal(await view.locator('.kv-transfer-card').count(),0);
        assert.deepEqual(writes,[]);
        assert.doesNotMatch(await page.locator('body').innerText(),/private local path/);
        await surface.evaluate(el=>{
          const data=new DataTransfer();data.items.add(new File(['fixture'],'after.txt',{type:'text/plain'}));
          el.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
        });
        await view.locator('.kv-transfer-card').filter({hasText:'after.txt'}).getByText('上传完成',{exact:true}).first().waitFor();
        assert.deepEqual(writes.filter(p=>p!=='/api/upload-metrics'),['/api/manage/upload/direct']);
        assert.equal(destination,section==='files'?'已有目录':'');
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: Telegram batch keeps the first receipt while retrying a refused direct file',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1280]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        page.setDefaultTimeout(7000);
        const files=['first.txt','second.txt'],sent=[];
        await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
          id:'telegram',label:'Telegram',maxBytes:1048576,directThreshold:1048576,streamDirect:true}]}}));
        await page.route('**/api/manage/upload/direct',async r=>{
          const request=r.request(), {name}=JSON.parse(decodeURIComponent(request.headers()['x-telegram-file']));
          const retry=sent.includes(name);
          sent.push(name);
          if(name===files[1]&&!retry)return r.fulfill({status:429,headers:{'Retry-After':'1'},
            json:{code:'TG_RATE_LIMITED',directRejected:true,retryAfter:1,retryable:true}});
          return r.fulfill({json:[{src:'/file/'+name,size:7}]});
        });
        await page.goto(origin+'/?view=transfers');
        const view=page.locator('[data-native-transfer-view]'),picker=page.waitForEvent('filechooser');
        await view.getByRole('button',{name:'选择文件',exact:true}).click();
        await (await picker).setFiles(files.map(name=>({name,mimeType:'text/plain',buffer:Buffer.from('fixture')})));
        for(const name of files)await view.locator('.kv-transfer-card').filter({hasText:name})
          .getByRole('link',{name:'打开文件',exact:true}).waitFor();
        assert.deepEqual(sent.sort(),[...files,files[1]]);
        assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.uploadHistory).map(row=>row.name).sort()),files);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: running and queued uploads finish while hidden, without a session check or duplicate send',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  const release=Promise.withResolvers();
  try {
    const {page,ctx,errors}=await pageFixture(browser,{width:390});
    try {
      page.setDefaultTimeout(6000);
      const files=['visibility-first.txt','visibility-second.txt','visibility-third.txt'],viewerTag='a'.repeat(64),headers=[],uploads=[];
      const bothStarted=Promise.withResolvers();
      await page.route('**/api/auth/check?upload=1',async r=>{
        headers.push(r.request().headers()['x-kvault-continuity']);
        await r.fulfill({json:{...role.admin,viewerTag}});
      });
      await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
        id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
      await page.route('**/api/manage/upload/direct',async r=>{
        const body=r.request().postDataBuffer()?.toString()||'';
        const fileName=files.find(name=>body.includes(name));
        assert.ok(fileName);
        uploads.push(fileName);
        if(uploads.length===2)bothStarted.resolve();
        await release.promise;
        await r.fulfill({json:[{src:'/file/'+fileName,fileName,size:7}]});
      });
      await page.goto(origin+'/?view=transfers');
      const view=page.locator('[data-native-transfer-view]');
      await view.getByText('传输选项',{exact:true}).click();
      assert.equal(await view.getByRole('switch',{name:'文件过大时改用备用节点'}).isVisible(),true);
      assert.equal(await view.getByText('并行传输').count(),0);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      const choosing=page.waitForEvent('filechooser');
      await view.getByRole('button',{name:'选择文件',exact:true}).click();
      await (await choosing).setFiles(files.map(name=>({name,mimeType:'text/plain',buffer:Buffer.from('fixture')})));
      await bothStarted.promise;
      const first=view.locator('.kv-transfer-card').filter({hasText:files[0]});
      const third=view.locator('.kv-transfer-card').filter({hasText:files[2]});
      await third.getByText('等待中',{exact:true}).first().waitFor();
      assert.deepEqual(uploads.slice().sort(),files.slice(0,2));
      await setVisibility(page,true);
      assert.equal(await first.isVisible(),true);
      release.resolve();
      for(const name of files)await view.locator('.kv-transfer-card').filter({hasText:name}).getByRole('link',{name:'打开文件',exact:true}).waitFor();
      await setVisibility(page,false);
      assert.deepEqual(uploads.sort(),files);
      assert.deepEqual(headers,['1']);
      assert.equal(await page.locator('.nv-main[inert],.nv-bar[inert],.nv-recheck,.nv-check-progress').count(),0);
      assert.equal(await page.evaluate(tag=>JSON.stringify([localStorage,sessionStorage,history.state,location.href]).includes(tag),viewerTag),false);
      assert.deepEqual(errors,[]);
    } finally {release.resolve();await ctx.close();}
  } finally {await browser.close();}
});

test('browser: file download announces only the start and links to progress and cancellation in Transfers',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:320,theme:'light'});
    page.setDefaultTimeout(4000);
    const name='下载演示文档'.repeat(12)+'.pptx';
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:[{
      name:'fixture.pptx',metadata:{fileName:name,folderPath:'',storageType:'telegram',TimeStamp:1234,fileSize:8192}
    }],after:null}}));
    await page.goto(origin+'/?view=files');
    const more=page.locator('.nf-entry .nf-more');
    await more.waitFor();
    await page.evaluate(()=>{
      window.KVault.scheduleDownload=window.KVaultDownloadEngine.createScheduler({
        prepareResumableDownload:url=>new Promise(resolve=>{window.startDownload=()=>resolve({url,writable:null});}),
        downloadResumable:(_url,{onProgress})=>{
          const {promise,resolve,reject}=Promise.withResolvers();
          window.finishDownload=()=>resolve({size:8192});
          window.progress=loaded=>onProgress({loaded,total:8192,percent:loaded/8192*100,status:'downloading'});
          return {promise,cancel:()=>reject(new Error('__CANCELLED__'))};
        },
      }).scheduleDownload;
    });
    const capsule=page.locator('.toast-stack .toast');
    for(const width of [320,1280]){
      await page.setViewportSize({width,height:800});
      await more.click();
      await page.getByRole('dialog').getByRole('button',{name:'下载',exact:true}).click();
      assert.equal(await capsule.count(),0,'choosing a save location does not start the download');
      assert.equal(await page.locator('.nf-note').filter({hasText:name}).count(),0);
      await page.evaluate(()=>window.startDownload());
      const transfers=capsule.getByRole('button',{name:'查看传输',exact:true});
      await transfers.waitFor();
      await page.evaluate(()=>{window.progress(1024);window.progress(4096);});
      assert.equal(await capsule.count(),1);
      assert.equal(await capsule.locator('.toast__text').innerText(),'下载已开始');
      assert.equal(await capsule.locator('.toast__text--progress').count(),0);
      assert.ok(await capsule.evaluate(el=>el.getBoundingClientRect().right<=innerWidth &&
        el.getBoundingClientRect().left>=0 && el.offsetHeight<90 && parseFloat(getComputedStyle(el).borderRadius)>=el.offsetHeight/2));
      if(width===320){
        await transfers.click();
        await page.locator('#ntx-tab-queue[aria-selected=true]').waitFor();
        const card=page.getByRole('list',{name:'下载与其他传输'}).getByRole('listitem');
        await card.getByText('已下载 4.0 KiB / 8.0 KiB',{exact:true}).waitFor();
        assert.equal(await card.getByRole('progressbar').getAttribute('value'),'50');
        await card.getByRole('button',{name:'取消',exact:true}).click();
        await page.waitForFunction(()=>window.KVaultTransferCenter.list()[0].status==='cancelled');
        await page.goBack();
        await capsule.waitFor({state:'detached',timeout:6000});
      }else{
        await capsule.waitFor({state:'detached',timeout:6000});
        await page.evaluate(()=>window.finishDownload());
        await page.waitForFunction(()=>window.KVaultTransferCenter.list()[0].status==='done');
        assert.equal(await capsule.count(),0,'completion stays in the queue');
      }
    }
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: viewing a local download from its notice shows progress alongside an existing upload',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:390,theme:'light',hasTouch:true});
    page.setDefaultTimeout(5000);
    let uploaded=0;
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'r2',label:'R2',maxBytes:65536,directThreshold:65536,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/direct',r=>{uploaded++;return r.fulfill({json:[{src:'/file/uploaded.txt',fileName:'已上传.txt',size:1}]});});
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:[{
      name:'download.pptx',metadata:{fileName:'下载演示.pptx',folderPath:'',storageType:'telegram',TimeStamp:1234,fileSize:8192}
    }],after:null}}));
    await page.goto(origin+'/?view=transfers');
    const queue=page.getByRole('list',{name:'本次传输'});
    const picking=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择文件',exact:true}).click();
    await (await picking).setFiles({name:'已上传.txt',mimeType:'text/plain',buffer:Buffer.from('x')});
    const retained=queue.locator('li').filter({hasText:'已上传.txt'});
    await retained.getByText('上传完成',{exact:true}).waitFor();assert.equal(uploaded,1);
    await page.locator('.nv-dock [data-section=files]').tap();
    const file=page.locator('.nf-entry').filter({hasText:'下载演示.pptx'});
    await file.locator('.nf-more').waitFor();
    await page.evaluate(()=>{
      window.fixtureDownloadCalls={started:0,cancelled:0,cancelInvocations:0};
      window.KVault.scheduleDownload=window.KVaultDownloadEngine.createScheduler({
        prepareResumableDownload:async url=>({url,writable:null}),
        downloadResumable:(_url,{onProgress})=>{
          window.fixtureDownloadCalls.started++;
          const {promise,reject}=Promise.withResolvers();let cancelled=false;
          window.fixtureProgress=loaded=>onProgress({loaded,total:8192,percent:loaded/8192*100,status:'downloading'});
          return {promise,cancel:()=>{
            window.fixtureDownloadCalls.cancelInvocations++;
            // As in the real job, both the user cancellation and scheduler's
            // error cleanup may call this without cancelling a second task.
            if(cancelled)return;cancelled=true;
            window.fixtureDownloadCalls.cancelled++;reject(new Error('__CANCELLED__'));
          }};
        },
      }).scheduleDownload;
    });
    await file.locator('.nf-more').tap();
    await page.getByRole('dialog').getByRole('button',{name:'下载',exact:true}).tap();
    const link=page.locator('.toast-stack .toast').getByRole('button',{name:'查看传输',exact:true});await link.waitFor();
    await page.evaluate(()=>window.fixtureProgress(4096));
    await link.tap();await retained.getByText('上传完成',{exact:true}).waitFor();
    const observed=page.locator('ol[aria-label="下载与其他传输"]'),disclosure=page.locator('details.ntx-group').filter({has:observed});
    const summary=disclosure.locator('summary'),card=observed.locator('li').filter({hasText:'下载演示.pptx'});
    await card.waitFor({state:'attached'});
    const initial=await disclosure.evaluate(el=>({open:el.open,progress:el.querySelector('progress')?.value,visible:el.querySelector('ol').getBoundingClientRect().height>0}));
    console.log('mixed upload/download disclosure:',JSON.stringify(initial));
    assert.equal(initial.open,true,'the ordinary download notice must reveal its progress even when an upload record is retained');
    await card.getByText('已下载 4.0 KiB / 8.0 KiB',{exact:true}).waitFor();
    assert.equal(await card.getByRole('progressbar').getAttribute('value'),'50');
    assert.equal(await card.getByRole('button',{name:'取消',exact:true}).isVisible(),true);
    await summary.tap();assert.equal(await disclosure.evaluate(el=>el.open),false);
    await page.evaluate(()=>{window.fixtureProgress(5120);window.fixtureProgress(6144);});
    await page.waitForFunction(()=>document.querySelector('ol[aria-label="下载与其他传输"] progress')?.value===75);
    assert.equal(await disclosure.evaluate(el=>el.open),false,'ordinary progress cannot override an explicit collapse');
    await page.locator('.nv-dock [data-section=files]').tap();await file.waitFor();
    await page.locator('.nv-dock [data-section=transfers]').tap();await retained.waitFor();await card.waitFor({state:'attached'});
    assert.equal(await disclosure.evaluate(el=>el.open),false,'ordinary navigation retains the original mixed-queue disclosure behavior');
    await summary.tap();await card.getByText('已下载 6.0 KiB / 8.0 KiB',{exact:true}).waitFor();
    await card.getByRole('button',{name:'取消',exact:true}).tap();
    await page.waitForFunction(()=>window.KVaultTransferCenter.list().some(r=>r.kind==='download'&&r.status==='cancelled'));
    assert.deepEqual(await page.evaluate(()=>window.fixtureDownloadCalls),{started:1,cancelled:1,cancelInvocations:2});
    assert.equal(uploaded,1);await retained.getByText('上传完成',{exact:true}).waitFor();
    await page.locator('.nv-dock [data-section=files]').tap();await file.locator('.nf-more').waitFor();
    // Only another explicit Files download and its new notice may reveal
    // the group again; the first cancelled task must not restart.
    await file.locator('.nf-more').tap();
    await page.getByRole('dialog').getByRole('button',{name:'下载',exact:true}).tap();
    await link.waitFor();await page.evaluate(()=>window.fixtureProgress(2048));await link.tap();await retained.waitFor();
    const next=observed.locator('li').filter({has:page.getByRole('button',{name:'取消',exact:true})});
    await next.getByText('已下载 2.0 KiB / 8.0 KiB',{exact:true}).waitFor();
    assert.equal(await disclosure.evaluate(el=>el.open),true);
    assert.equal(await next.getByRole('progressbar').getAttribute('value'),'25');
    await next.getByRole('button',{name:'取消',exact:true}).tap();
    await page.waitForFunction(()=>window.KVaultTransferCenter.list().filter(r=>r.kind==='download'&&r.status==='cancelled').length===2);
    assert.deepEqual(await page.evaluate(()=>window.fixtureDownloadCalls),{started:2,cancelled:2,cancelInvocations:4});
    assert.equal(uploaded,1);await retained.getByText('上传完成',{exact:true}).waitFor();assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: batch download reaches the browser without a session check while hidden',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  let checks=0;
  const {page,ctx,errors}=await pageFixture(browser,{width:390,auth:()=>{checks++;return role.admin;}});
  try {
    const names=['fixture-a.txt','fixture-b.txt'];
    page.setDefaultTimeout(6000);
    await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:names.map(name=>({
      name,metadata:{fileName:name,mimeType:'text/plain',folderPath:'',storageType:'r2',TimeStamp:1234,fileSize:name.length}
    })),after:null}}));
    await page.goto(origin+'/?view=files');
    const shell=page.locator('.nf-browser');
    await startFileSelection(page);
    for(const name of names)await shell.getByRole('checkbox',{name:'批量选择：'+name}).check();
    const first=page.waitForEvent('download');
    await shell.getByRole('button',{name:'下载所选文件'}).click();
    const d1=await first;
    const second=page.waitForEvent('download',{predicate:d=>d.suggestedFilename()!==d1.suggestedFilename()});
    const started=await page.locator('.toast__text').allTextContents();
    await setVisibility(page,true);
    const d2=await second;
    assert.deepEqual(started,['下载已开始']);
    assert.deepEqual(await page.locator('.toast__text').allTextContents(),started);
    assert.equal(await page.evaluate(()=>document.visibilityState),'hidden');
    assert.deepEqual([d1.suggestedFilename(),d2.suggestedFilename()].sort(),names);
    assert.deepEqual([d1.url(),d2.url()].map(url=>new URL(url).pathname).sort(),names.map(name=>'/file/'+name));
    await setVisibility(page,false);
    assert.equal(checks,1);
    assert.deepEqual(errors,[]);
  }finally{await ctx.close();await browser.close();}
});

test('browser: old share and upload bookmarks retain one primary selection and never dispatch a write on Back',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,ctx,errors}=await pageFixture(browser);
    try {
      // GET/HEAD alias delivery is verified by the local Pages route rehearsal.
      // Here mount the shipped index at those exact URLs to exercise the Vue router.
      const body=await readFile(path.join(ROOT,'index.html'));
      await page.route(u=>u.origin===origin&&['/admin/shares','/upload.html'].includes(u.pathname),
        route=>route.fulfill({body,contentType:'text/html'}));
      const writes=[];
      page.on('request',r=>{if(r.method()!=='GET'&&r.method()!=='HEAD')writes.push(new URL(r.url()).pathname);});
      for(const [bookmark,section,selected] of [
        ['/admin/shares?tab=collect&folder=&source=a&source=b#saved','shares','#nshare-tab-collect'],
        ['/upload.html?source=a&source=b#history','transfers','#ntx-tab-history'],
      ]){
        await page.goto(origin+bookmark);
        const primary=page.locator(layout+' a[aria-current=page]');
        const check=async()=>{
          await page.locator(selected+'[aria-selected=true]').waitFor();
          assert.equal(await primary.getAttribute('data-section'),section);
          assert.equal(await page.locator('[data-native-view]:visible').getAttribute('data-native-view'),section);
          assert.equal(page.url(),origin+bookmark);
        };
        await check();
        const started=await page.evaluate(()=>performance.timeOrigin);
        await page.locator(layout+' a[data-section=home]').click();
        await page.locator('[data-native-view=home]').waitFor();
        await page.goBack();await check();
        assert.equal(await page.evaluate(()=>performance.timeOrigin),started);
      }
      assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    } finally {await ctx.close();}
  } finally {await browser.close();}
});

test('browser: signed-out users see promo, guest and open credentials cannot open private file views',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [auth,expected] of [[role.guest,'guest'],[role.open,'open']]){
      const f=await pageFixture(browser,{auth});
      try {
        const {page,requests}=f;
        const returnTo='/?view=settings&group=storage#return-fixture';
        await page.goto(origin+returnTo);
        await page.waitForURL(u=>/^\/promo(?:\.html)?$/.test(u.pathname));
        assert.equal(new URL(page.url()).searchParams.get('from'),returnTo);
        if(expected==='guest') await page.waitForFunction(()=>new URL(document.querySelector('[data-promo-login]').href).searchParams.get('redirect')==='/?view=settings&group=storage#return-fixture');
        else await page.waitForFunction(()=>document.querySelector('[data-promo-login]')?.getAttribute('href')==='/?upload=1');
        assert.equal(requests.some(privateRoute),false);
        await page.goto(origin+'/?upload=1');
        await page.locator(rootSelector+'[data-workspace-ready][data-auth-state="'+expected+'"]').waitFor();
        await page.locator('[data-native-upload-ready]').waitFor();
        assert.equal(await page.locator(layout+' a[data-section="files"]').getAttribute('aria-disabled'),'true');
        assert.equal(await page.locator('[data-native-view="files"]').count(),0);
        assert.equal(await page.getByRole('search').count(),0);
        assert.equal(requests.some(privateRoute),false);
      } finally {await f.ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: desktop search clears the real list, restores history and respects local scope',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [960,1440]){
      const {ctx,page,errors}=await pageFixture(browser,{width});
      try {
        const top=page.getByRole('searchbox',{name:'搜索全部文件'}),local=page.getByRole('searchbox',{name:'搜索文件名'});
        await page.route('**/api/manage/list?*',route=>{
          const p=new URL(route.request().url()).searchParams;
          return route.fulfill({json:{success:true,keys:[{name:p.has('q')?'匹配.txt':'全部.txt',metadata:{}}],after:null,hasMore:false}});
        });
        await page.goto(origin+'/');
        await top.fill('  匹配  ');await top.press('Enter');
        await page.getByText('匹配.txt',{exact:true}).first().waitFor();
        assert.equal(await local.inputValue(),'匹配');
        await top.fill('');await top.press('Enter');
        assert.equal(new URL(page.url()).searchParams.has('q'),false);
        await page.getByText('全部.txt',{exact:true}).first().waitFor();
        assert.equal(await local.inputValue(),'');
        assert.ok(await top.evaluate(el=>el===document.activeElement));
        assert.equal(await page.locator('[data-global-upload]:visible').count(),0);
        assert.equal(await page.getByRole('button',{name:'上传到当前目录'}).count(),1);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        await page.goBack();await page.getByText('匹配.txt',{exact:true}).first().waitFor();
        assert.equal(await top.inputValue(),'匹配');assert.equal(await local.inputValue(),'匹配');
        await page.goForward();await page.getByText('全部.txt',{exact:true}).first().waitFor();
        assert.equal(await top.inputValue(),'');
        // Tab to the top bar's conditional clear button and activate it.
        await top.fill('匹配');await top.press('Enter');
        await page.getByText('匹配.txt',{exact:true}).first().waitFor();
        await top.fill('');await top.press('Tab');
        const clear=page.locator('.nv-search').getByRole('button',{name:'清除',exact:true});
        assert.ok(await clear.evaluate(el=>el===document.activeElement));
        await page.keyboard.press('Enter');
        await page.getByText('全部.txt',{exact:true}).first().waitFor();
        assert.equal(new URL(page.url()).searchParams.has('q'),false);
        assert.equal(await clear.count(),0);
        assert.equal(await local.inputValue(),'');
        assert.equal(await top.inputValue(),'');
        assert.ok(await top.evaluate(el=>el===document.activeElement));
        await page.goto(origin+'/?view=files&scope=all&storage=r2&q=bookmark');
        await local.waitFor();
        assert.equal(await top.inputValue(),'bookmark');
        await top.fill('   ');await page.locator('.nv-search button').click();
        const cleared=new URL(page.url()).searchParams;
        assert.equal(cleared.has('q'),false);assert.equal(cleared.get('storage'),'r2');assert.equal(cleared.get('scope'),'all');
        await page.goto(origin+'/?view=files&folder=notes&q=local');
        await local.waitFor();assert.equal(await local.inputValue(),'local');
        assert.equal(await top.inputValue(),'');
        await top.press('Enter');
        assert.equal(new URL(page.url()).searchParams.get('q'),'local');
        await local.fill('');await local.press('Enter');
        assert.equal(new URL(page.url()).searchParams.get('folder'),'notes');
        assert.equal(new URL(page.url()).searchParams.has('q'),false);
        assert.equal(await local.getAttribute('placeholder'),'搜索当前目录');
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: clearing an empty local search preserves the directory and a usable keyboard focus',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light'});
      try {
        page.setDefaultTimeout(5000);
        const path='学习笔记',term='无匹配关键字';
        const reads=[];
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{folders:[{path,fileCount:1}]}}));
        await page.route('**/api/manage/list?*',r=>{
          const p=new URL(r.request().url()).searchParams;reads.push([p.get('folder'),p.get('scope'),p.get('q')]);
          const keys=!p.has('q')&&p.get('folder')===path?[{name:'notes.txt',metadata:{fileName:'学习笔记.txt',folderPath:path,storageType:'r2',TimeStamp:1000,fileSize:5}}]:[];
          return r.fulfill({json:{keys,after:null}});
        });
        await page.goto(origin+'/?view=files&folder='+encodeURIComponent(path)+'&q='+encodeURIComponent(term));
        const files=page.locator('.nf-browser'),field=files.getByRole('searchbox',{name:'搜索文件名'}),toggle=files.getByRole('button',{name:'展开搜索',exact:true});
        const missing=files.getByText('没有匹配的文件',{exact:true}),row=files.getByText('学习笔记.txt',{exact:true});
        await missing.waitFor();
        const active=()=>page.evaluate(()=>({tag:document.activeElement?.tagName,label:document.activeElement?.getAttribute('aria-label')}));
        const snapshots=[];
        await field.focus();await field.evaluate(el=>el.setSelectionRange(el.value.length,el.value.length));
        const ime=await ctx.newCDPSession(page);
        await ime.send('Input.imeSetComposition',{text:'拼',selectionStart:1,selectionEnd:1});
        await field.press('Escape');
        assert.equal(new URL(page.url()).searchParams.get('q'),term,'IME Escape must not clear the submitted search');
        assert.equal(await field.inputValue(),term+'拼','native search Escape must not erase the entire draft');
        // Complete the candidate cancellation that would be delivered by the operating system.
        await ime.send('Input.imeSetComposition',{text:'',selectionStart:0,selectionEnd:0});
        assert.equal(await field.inputValue(),term);
        assert.equal(await field.evaluate(el=>el===document.activeElement),true);
        await files.getByRole('button',{name:'清除',exact:true}).press('Enter');
        await row.waitFor();
        snapshots.push(await active());
        const params=new URL(page.url()).searchParams;
        assert.equal(params.get('folder'),path);
        assert.equal(params.has('q'),false);
        if(width<960)await toggle.press('Enter');
        await field.fill(term);
        await field.press('Enter');
        await missing.waitFor();
        await field.fill('');
        await field.press('Enter');
        await row.waitFor();
        snapshots.push(await active());
        assert.equal(new URL(page.url()).searchParams.get('folder'),path);
        assert.equal(new URL(page.url()).searchParams.has('q'),false);
        assert.deepEqual(reads,[[path,'folder',term],[path,'folder',null],[path,'folder',term],[path,'folder',null]]);
        const expected=width<960?{tag:'BUTTON',label:'展开搜索'}:{tag:'INPUT',label:'搜索文件名'};
        assert.deepEqual(snapshots,[expected,expected]);
        // Outside composition, plain Escape still dismisses an unsubmitted draft.
        if(width<960)await toggle.press('Enter');
        await field.fill('未提交');await field.press('Escape');
        await page.evaluate(()=>window.Vue.nextTick());
        assert.equal(await files.locator('.nf-search input').inputValue(),'');
        assert.deepEqual(await active(),expected);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: an explicit file sort choice survives a fresh Files entry without rewriting bookmark preferences',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light'});
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(()=>{
          if(!sessionStorage.getItem('fixture-sort-seeded')){
            localStorage.setItem('sort','nameDesc');
            sessionStorage.setItem('fixture-sort-seeded','1');
          }
        });
        const keys=[['z.txt',1],['a.txt',2],['b.txt',3]].map(([name,TimeStamp])=>({name,
          metadata:{fileName:name,TimeStamp,fileSize:5,folderPath:'',storageType:'r2'}}));
        let reads=0;
        await page.route('**/api/manage/list?*',r=>{reads++;return r.fulfill({json:{keys,after:null}});});
        const files=page.locator('.nf-browser'),rows=files.locator('.nf-content:not([inert]) .nf-entry[data-file-origin=index]');
        const order=async()=>{
          await rows.nth(2).waitFor();
          return rows.evaluateAll(els=>els.map(el=>el.dataset.qlKey));
        };
        const pref=()=>page.evaluate(()=>localStorage.getItem('sort'));
        await page.goto(origin+'/?view=files');
        assert.deepEqual(await order(),['z.txt','b.txt','a.txt'],'historical saved sort is respected');
        const before=reads;
        await openFileTools(page);
        await files.locator('.nf-file-sort .kv-choice-trigger').click();
        await files.getByRole('radiogroup',{name:'排序方式'}).getByText('按名称升序',{exact:true}).click();
        await rows.first().getByText('a.txt',{exact:true}).waitFor();
        assert.equal(reads,before,'changing a local sort must not issue extra file reads');
        const chosen={saved:await pref(),route:new URL(page.url()).searchParams.get('sort'),rows:await order()};
        await page.goto(origin+'/?view=files&sort=dateAsc');
        const direct={saved:await pref(),rows:await order()};
        await page.goto(origin+'/?view=files');
        const fresh={saved:await pref(),rows:await order(),route:new URL(page.url()).searchParams.get('sort')};
        assert.deepEqual({chosen,direct,fresh},{
          chosen:{saved:'nameAsc',route:'nameAsc',rows:['a.txt','b.txt','z.txt']},
          direct:{saved:'nameAsc',rows:['z.txt','a.txt','b.txt']},
          fresh:{saved:'nameAsc',rows:['a.txt','b.txt','z.txt'],route:null}
        });
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: changing only the file type keeps the submitted keyword and other all-library filters',
  {skip:!enabled,timeout:60_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width<960});
      try {
        page.setDefaultTimeout(5000);
        const records=[
          ['期末.jpg','image','相册','r2',true],['期末.txt','document','笔记','r2',true],
          ['旅行.jpg','image','相册','r2',true],['期末草稿.jpg','image','相册','s3',true],
          ['期末备份.jpg','image','笔记','r2',false]
        ];
        const reads=[];
        await page.route('**/api/manage/list?*',r=>{
          const p=new URL(r.request().url()).searchParams;
          reads.push(p);
          const rows=records.filter(([name,type,folder,storage,liked])=>
            (!p.has('q')||name.includes(p.get('q')))&&(!p.has('type')||p.get('type')===type)&&
            (p.get('scope')==='all'||p.get('folder')===folder)&&
            (!p.has('storage')||p.get('storage')===storage)&&(!p.has('favorite')||liked));
          return r.fulfill({json:{keys:rows.map(([name,,folderPath,storageType,liked])=>
            ({name,metadata:{fileName:name,folderPath,storageType,liked}})),after:null}});
        });
        await page.goto(origin+'/?view=files&folder=笔记&scope=all&q=期末&favorite=1&storage=r2');
        const files=page.locator('.nf-browser');
        await files.getByText('期末.txt',{exact:true}).waitFor();
        const activate=el=>width<960?el.tap():el.click();
        await openFileTools(page);
        await activate(files.getByRole('button',{name:/^筛选(?:（\d+）)?$/}));
        const selectType=async(label)=>{
          await activate(files.getByRole('button',{name:/^文件类型：/}));
          await activate(files.getByRole('radiogroup',{name:'文件类型'}).getByText(label,{exact:true}));
        };
        const observe=async(action)=>{
          await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/list'),action()]);
          await files.locator('.nf-sync').waitFor({state:'detached'});
          const rowNames=await files.locator('[data-file-origin=index]').evaluateAll(list=>list.map(el=>el.dataset.qlKey).sort());
          const fields=p=>['q','scope','storage','favorite','type'].map(k=>p.get(k));
          return {route:fields(new URL(page.url()).searchParams),read:fields(reads.at(-1)),rows:rowNames};
        };
        const image=await observe(()=>selectType('图片'));
        const all=await observe(()=>selectType('全部类型'));
        await observe(()=>selectType('图片'));
        const clearType=()=>activate(files.getByRole('button',{name:'移除筛选：图片'}));
        const unpinned=await observe(clearType);
        const expected=(type,rows)=>{const filters=['期末','all','r2','1',type];return {route:filters,read:filters,rows};};
        assert.deepEqual(image,expected('image',['期末.jpg']));
        assert.deepEqual(all,expected(null,['期末.jpg','期末.txt']));
        assert.deepEqual(unpinned,all);
        // Removing the keyword explicitly is still allowed. R2 + favorites are
        // global independently of the keyword, even with a non-root folder in the URL.
        await observe(()=>activate(files.getByRole('button',{name:'清除',exact:true})));
        await observe(()=>selectType('图片'));
        const withoutKeyword=await observe(clearType);
        assert.deepEqual(withoutKeyword.read,[null,'all','r2','1',null]);
        assert.deepEqual(withoutKeyword.rows,['旅行.jpg','期末.jpg','期末.txt']);
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    });
  } finally {await browser.close();}
});

test('browser: cross-folder results and Trash offer explicit root upload, never inherit or guess a folder',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  const {ctx,page,errors}=await pageFixture(browser,{width:960});
  try {
    const writes=[];
    page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
    const entry=origin+'/?view=files&folder=notes';
    const root=page.getByRole('button',{name:'上传到根目录',exact:true});
    await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'notes'}]}}));
    for(const mode of ['scope=all&q=report','type=image','tool=trash']){
      await page.goto(entry+'&'+mode);
      await root.waitFor();
      assert.equal(await page.getByRole('button',{name:'上传到当前目录'}).count(),0);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      const picker=page.waitForEvent('filechooser');
      await root.click();await picker;
      await page.getByRole('button',{name:'选择上传目录，当前：根目录'}).waitFor();
    }
    await page.goto(entry);
    const local=page.getByRole('button',{name:'上传到当前目录'});
    await local.waitFor();assert.equal(await root.count(),0);
    const picker=page.waitForEvent('filechooser');
    await local.click();await picker;
    const destBtn=page.getByRole('button',{name:'选择上传目录，当前：notes'});
    await destBtn.waitFor();
    await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'notes'},{path:'notes/sub'},{path:'album'}]}}));
    await destBtn.click();
    const dlg=page.getByRole('dialog',{name:'选择上传目录'});
    await dlg.waitFor();
    await dlg.getByRole('button',{name:'sub',exact:true}).click();
    await dlg.getByRole('button',{name:'选择此目录',exact:true}).click();
    await page.getByRole('button',{name:'选择上传目录，当前：notes/sub'}).waitFor();
    assert.equal(await dlg.count(),0);
    assert.equal(new URL(page.url()).searchParams.get('view'),'transfers');
    await page.goto(entry+'&folder=conflict&scope=all&q=report');
    await page.locator('[data-native-view=files]').waitFor();
    assert.equal(await page.locator('[data-global-upload]:visible').count(),0);
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: guest and open touch navigation hides private controls without disabling allowed actions',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,auth] of [[320,role.guest],[390,role.open],[960,role.guest],[390,role.admin]]){
      const {ctx,page,requests,errors}=await pageFixture(browser,{width,auth,hasTouch:true});
      try {
        await page.goto(origin+'/?upload=1');
        await page.locator('[data-native-upload-ready]').waitFor();
        const admin=auth===role.admin;
        assert.deepEqual(await page.locator(layout+' a:visible').evaluateAll(items=>items.map(a=>a.dataset.section)),
          admin?['home','files','shares','transfers','settings']:['home','transfers','settings']);
        if(!admin){
          assert.equal(await page.getByRole('search').count(),0);
          assert.equal(await page.locator('.nv-home-drop .kv-transfer-drop__hint').textContent(),width<960?'从相册或文件中选择':'也可拖入文件，或粘贴截图');
          assert.equal(await page.locator('.nv-home-url').count(),0);
        }
        await page.locator(layout+' [data-section=settings]').tap();
        if(admin)await page.locator('[data-settings-group=device]').tap();
        await page.locator('label[for=ns-live]').waitFor();
        assert.equal(await page.locator('#ns-parallelUpload').count(),0);
        assert.equal(await page.locator('#ns-overflowFallback').count(),admin?1:0);
        assert.equal(await page.getByRole('link',{name:'登录以管理文件和分享'}).count(),auth===role.guest?1:0);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        if(admin)await page.locator('label[for=ns-overflowFallback]').tap();
        await page.locator('label[for=ns-live]').tap();
        assert.deepEqual(await page.evaluate(()=>['parallelUpload','overflowFallback','liveEngine'].map(k=>localStorage.getItem(k))),[null,admin?'0':null,'0']);
        await page.locator(layout+' [data-section=home]').tap();
        const picker=page.waitForEvent('filechooser');
        await page.locator('[data-native-upload-ready]').tap();await picker;
        if(!admin)assert.equal(requests.some(privateRoute),false);
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: failure does not fetch private data and explicit retry restores admitted workbench',
  {skip:!enabled,timeout:40_000},async()=>{
  const browser=await createBrowser();
  let attempts=0;
  try {
    const f=await pageFixture(browser,{auth:()=>++attempts===1?new Response('test-only failure',{status:503}):role.admin});
    try {
      const {page,requests}=f;
      const returnTo='/?view=home#retry-fixture';
      await page.goto(origin+returnTo);
      await page.locator(rootSelector+'[data-auth-state=error]').waitFor();
      assert.equal(requests.some(privateRoute),false);
      const login=page.locator('.nv-error').getByRole('link',{name:'登录工作台',exact:true});
      const url=new URL(await login.getAttribute('href'),origin);
      assert.equal(url.origin,origin);
      assert.equal(url.pathname,'/login.html');
      assert.equal(url.searchParams.get('redirect'),returnTo);
      assert.ok(await login.evaluate(el=>el.matches('a.btn')&&el.getBoundingClientRect().height>=44),
        'The login link must keep a visible, touch-sized button surface');
      await page.getByRole('button',{name:/重试/}).click();
      await page.locator(rootSelector+'[data-auth-state=admin]').waitFor();
      await page.locator('[data-native-upload-ready]').waitFor();
      assert.equal(attempts,2);
    } finally {await f.ctx.close();}
  } finally {await browser.close();}
});

test('browser: real page departure retires private top-layer preview; scoped guests never inherit it',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  const identity={...role.guest,airdrop:{enabled:true,guestAllowed:false,guestReceiveAllowed:true,nodes:[]}};
  let next=role.admin, checks=0;
  const f=await pageFixture(browser,{auth:()=>{checks++;return next;}});
  try {
    const {page,requests,errors}=f, name='私有示例.png';
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:[{name:'fixture-private.png',metadata:{fileName:name,
      fileType:'image',mimeType:'image/png',fileSize:68,folderPath:''}}],after:null}}));
    await page.route('**/file/fixture-private.png',r=>r.fulfill({contentType:'image/png',
      body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+rDaoAAAAASUVORK5CYII=','base64')}));
    await page.goto(origin+'/?view=files',{waitUntil:'domcontentloaded'});
    const row=page.locator('.nf-main').getByText(name,{exact:true}), dialog=page.locator('body > dialog.ql-dialog[open]');
    await row.click(); await dialog.waitFor({state:'visible'});
    await setVisibility(page,true);
    assert.equal(await dialog.count(),1,'window visibility alone does not reset the workbench');
    await setVisibility(page,false);
    assert.equal(checks,1);
    const pending=Promise.withResolvers(); next=pending.promise;
    await resumeFromHistory(page);
    assert.equal(await dialog.count(),0);
    assert.equal(await page.locator('[data-native-view=files]').count(),0);
    pending.resolve(role.admin);
    await row.click();await dialog.waitFor({state:'visible'});
    next=identity;await resumeFromHistory(page);
    await page.waitForURL(/\/promo\.html/);
    assert.equal(new URL(page.url()).searchParams.get('from'),'/?view=files');
    const privateBefore=requests.filter(privateRoute).length;
    // Authorised guest upload and receiving still work independently of the private preview.
    await page.goto(origin+'/?upload=1',{waitUntil:'domcontentloaded'}); await page.locator('[data-native-upload-ready]').waitFor();
    assert.equal(await page.locator(rootSelector).getAttribute('data-auth-state'),'guest');
    assert.equal(await page.locator('[data-native-view="files"],body > dialog.ql-dialog').count(),0);
    await page.goto(origin+'/?receive=1',{waitUntil:'domcontentloaded'}); await page.getByRole('dialog',{name:'隔空投送'}).waitFor();
    assert.equal(await page.locator('[data-native-upload-ready],body > dialog.ql-dialog').count(),0);
    assert.equal(requests.filter(privateRoute).length,privateBefore); assert.ok(checks>=5);assert.deepEqual(errors,[]);
  } finally {await f.ctx.close();await browser.close();}
});

test('browser: AirDrop is warmed only for admitted capabilities; a failed room asset retries without losing the scanned code',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  let caps={enabled:true,guestAllowed:false,guestReceiveAllowed:false};
  const {ctx,page,requests,errors}=await pageFixture(browser,{auth:()=>({...role.guest,airdrop:caps})});
  const room=()=>requests.filter(p=>/^\/assets\/(?:css\/(?:native-workspace-)?airdrop\.css|js\/airdrop(?:-wire)?\.js)$/.test(p));
  try {
    await page.goto(origin+'/?upload=1');
    await page.locator('[data-native-upload-ready]').waitFor();
    assert.deepEqual(room(),[]);
    assert.equal(await page.locator('[data-global-airdrop]').count(),0);
    caps={...caps,guestReceiveAllowed:true};
    await resumeFromHistory(page);
    await page.waitForFunction(()=>window.AirdropPanel&&window.KVaultAirdropWire);
    await page.locator('[data-global-airdrop]').click();
    await page.getByRole('textbox',{name:'连接码'}).waitFor();
    assert.equal(new Set(room()).size,4);assert.equal(room().length,4);
    assert.equal(requests.some(privateRoute),false);

    const start=room().length;
    await page.route('**/assets/js/airdrop.js',r=>r.abort(),{times:1});
    await page.goto(origin+'/?airdrop=246810');
    await page.locator('.toast.error').filter({hasText:'隔空投送加载失败'}).waitFor();
    assert.equal(await page.locator('[data-native-airdrop]').count(),0);
    assert.equal(requests.includes('/api/airdrop/join'),false);
    const joining=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/airdrop/join');
    const gate=Promise.withResolvers();
    await page.route('**/assets/js/airdrop.js',async r=>{await gate.promise;await r.fallback();},{times:1});
    const retry=page.locator('.nv-home-receive button');
    try {
      await retry.click();
      await page.locator('[data-global-airdrop][aria-busy=true]').waitFor();
      assert.equal(await retry.textContent(),'正在加载…');
      await retry.click();
    } finally {gate.resolve();}
    assert.equal((await joining).postDataJSON().code,'246810');
    await page.locator('[data-global-airdrop][aria-busy=false]').waitFor();
    assert.equal(requests.filter(p=>p==='/api/airdrop/join').length,1);
    assert.equal(room().length-start,5,'only the failed file was fetched twice');
    assert.equal(requests.some(privateRoute),false);assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: native AirDrop keeps keyboard focus and centers the receiver inside the visual viewport',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const auth={...role.admin,airdrop:{enabled:true,guestReceiveAllowed:true,nodes:[{key:'r2',label:'R2',maxBytes:1024}]}};
  const {ctx,page,errors}=await pageFixture(browser,{width:390,theme:'light',auth});
  try {
    await page.goto(origin+'/');
    const open=page.locator('[data-global-airdrop]'),panel=page.getByRole('dialog',{name:'隔空投送',exact:true});
    await open.click();
    const receive=panel.getByRole('button',{name:/接收文件/});
    await receive.focus();await page.keyboard.press('Tab');
    assert.ok(await panel.getByRole('button',{name:'提示音'}).evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Shift+Tab');assert.ok(await receive.evaluate(el=>el===document.activeElement));
    await receive.click();await panel.getByRole('textbox',{name:'连接码'}).waitFor();
    assert.ok(await panel.evaluate(el=>el.contains(document.activeElement)),'removing the role button must not drop focus to the page');
    const centered=await panel.evaluate(el=>{
      const v=visualViewport;
      for(const [k,value] of Object.entries({width:358,height:315,offsetLeft:14,offsetTop:155}))
        Object.defineProperty(v,k,{configurable:true,value});
      v.dispatchEvent(new Event('resize'));v.dispatchEvent(new Event('scroll'));
      const r=el.getBoundingClientRect(),input=el.querySelector('input.ad-code-input').getBoundingClientRect();
      return Math.abs(r.x+r.width/2-v.offsetLeft-v.width/2)<1 && Math.abs(r.y+r.height/2-v.offsetTop-v.height/2)<1 &&
        input.top>=v.offsetTop && input.bottom<=v.offsetTop+v.height;
    });
    assert.ok(centered);await page.keyboard.press('Escape');await panel.waitFor({state:'detached'});
    assert.ok(await open.evaluate(el=>el===document.activeElement));assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: one dock tracks rapid switches, Back and resize; private views never overlap or wait for motion',
  {skip:!enabled,timeout:50_000},async()=>{
  const browser=await createBrowser();
  const f=await pageFixture(browser,{width:390,theme:'light',auth:{...role.admin,airdrop:{enabled:true,nodes:[]}}});
  try {
    const {page,errors}=f;
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.goto(origin+'/?view=files');
    await page.locator('[data-native-view=files]').waitFor();
    const dock=page.locator(layout);
    const aligned=async()=>page.waitForFunction(()=>{
      const nav=document.querySelector('.nv-dock'),link=nav.querySelector('[aria-current="page"]');
      const marker=getComputedStyle(nav,'::before'),matrix=new DOMMatrixReadOnly(marker.transform);
      const center=matrix.m41+parseFloat(marker.left)+parseFloat(marker.width)/2;
      const top=matrix.m42+parseFloat(marker.top);
      const expectedTop=innerWidth<960?link.offsetTop-1:link.offsetTop+link.offsetHeight-3;
      return Math.abs(center-(link.offsetLeft+link.offsetWidth/2))<1 &&
        Math.abs(top-expectedTop)<1 && parseFloat(marker.height)===3 &&
        parseFloat(marker.width)<link.offsetWidth;
    },null,{timeout:3000});
    const step=section=>page.evaluate(async target=>{
      const nav=document.querySelector('.nv-dock');
      nav.querySelector('[data-section="'+target+'"]').click();
      await window.Vue.nextTick();
      const visible=[...document.querySelectorAll('[data-native-view]')].filter(el=>getComputedStyle(el).display!=='none');
      const current=visible[0],lens=getComputedStyle(nav,'::before');
      const subject=current.querySelector('.nf-content') || current;
      return {active:nav.querySelector('[aria-current="page"]').dataset.section,
        visible:visible.map(el=>el.dataset.nativeView),motion:subject.getAnimations().find(a=>a.id==='nf-return')?.id||getComputedStyle(subject).animationName,
        direction:subject.getAttribute('data-nv-enter'),travel:lens.transitionProperty==='transform'&&parseFloat(lens.transitionDuration)>0,
        overflow:document.documentElement.scrollWidth>innerWidth+1};
    },section);
    await aligned();
    assert.equal(await page.locator('[data-nv-enter]').count(),0,'cold bookmark does not slide in');
    const retained=await page.locator('[data-native-view=files]').elementHandle();
    const selected=await step('settings');
    assert.deepEqual(selected,{active:'settings',visible:['settings'],motion:'nv-page-reveal',direction:'next',travel:true,overflow:false});
    const back=await step('home');
    assert.equal(back.direction,'previous');assert.deepEqual(back.visible,['home']);
    assert.equal((await step('files')).motion,'nf-return');
    await aligned();
    await page.locator('[data-nv-enter]').waitFor({state:'detached'});
    await page.waitForFunction(()=>!document.getAnimations().some(a=>a.id==='nf-return'));
    assert.equal((await step('files')).motion,'none','same link does not replay');
    await page.goBack(); await page.locator('[data-native-view=home]').waitFor(); await aligned();
    assert.equal(await retained.evaluate(el=>el===document.querySelector('[data-native-view=files]')),true);
    for (const width of [320,959,960,1440]) {
      await page.setViewportSize({width,height:820}); await aligned();
      assert.equal(await dock.count(),1);
      const nav=await dock.evaluate(el=>{
        const rect=el.getBoundingClientRect();
        const links=[...el.querySelectorAll('a')].map(a=>a.getBoundingClientRect());
        return {edges:[rect.left,rect.right,rect.bottom],width:innerWidth,height:innerHeight,
          position:getComputedStyle(el).position,blur:getComputedStyle(el).backdropFilter,
          target:links.every(b=>b.width>=44&&b.height>=44&&b.left>=0&&b.right<=innerWidth),
          overflow:document.documentElement.scrollWidth>innerWidth};
      });
      assert.ok(nav.target&&!nav.overflow);
      assert.equal(nav.blur,'none');
      if(width<960)assert.deepEqual([nav.position,...nav.edges],['fixed',0,nav.width,nav.height]);
      else {
        assert.equal(nav.position,'relative');
        const actions=await page.locator('.nv-bar .nv-global-actions').boundingBox();
        const search=await page.locator('.nv-bar .nv-search').boundingBox();
        assert.ok(actions&&search&&nav.edges[1]<=search.x+1&&search.x+search.width<=actions.x+1);
      }
    }
    await page.emulateMedia({forcedColors:'active'});
    assert.equal(await dock.evaluate(el=>getComputedStyle(el,'::before').display),'none');
    assert.equal(await dock.locator('a[aria-current="page"]').evaluate(el=>getComputedStyle(el).outlineStyle),'solid');
    await page.emulateMedia({forcedColors:'none'});

    await page.emulateMedia({reducedMotion:'reduce'});
    assert.deepEqual(await step('settings'),{active:'settings',visible:['settings'],motion:'none',direction:null,travel:false,overflow:false});
    await page.emulateMedia({reducedMotion:'no-preference'});
    assert.equal((await step('files')).motion,'nf-return');
    await page.evaluate(()=>document.documentElement.dataset.perf='low');
    await page.locator('[data-nv-enter]').waitFor({state:'detached',timeout:2000});
    assert.deepEqual(await step('home'),{active:'home',visible:['home'],motion:'none',direction:null,travel:false,overflow:false});
    await page.evaluate(()=>delete document.documentElement.dataset.perf);
    assert.equal((await step('files')).motion,'nf-return');
    const concealed=await page.evaluate(()=>{
      window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
      const view=document.querySelector('[data-native-view=files]');
      return [getComputedStyle(view).visibility,!!view.querySelector('[data-nv-enter]'),document.querySelector('.nv-dock').hasAttribute('data-nv-travel')];
    });
    assert.deepEqual(concealed,['hidden',false,false]);
    assert.deepEqual(errors,[]);
  } finally {await f.ctx.close();await browser.close();}
});

test('browser: Files replaces folders in place without stale rows, a second vertical entrance or a collapsed loading stage',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const folders=Promise.withResolvers(),child=Promise.withResolvers();
  try {
    const {page,errors}=await pageFixture(browser,{width:320});
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
    await page.route('**/api/manage/folders*',async r=>{
      await folders.promise;
      await r.fulfill({json:{success:true,folders:[{path:'folder-0'},{path:'folder-1'},{path:'folder-2'}]}});
    });
    await page.route('**/api/manage/list?*',async r=>{
      const folder=new URL(r.request().url()).searchParams.get('folder');
      if(folder)await child.promise;
      const keys=Array.from({length:40},(_,i)=>({name:(folder?'child-':'root-')+i+'.txt',
        metadata:{folderPath:folder,TimeStamp:1000-i,fileSize:68,storageType:'r2'}}));
      await r.fulfill({json:{keys,after:null}});
    });
    await page.goto(origin+'/?view=files');
    await page.locator('.nf-skeleton').waitFor();
    assert.equal(await page.locator('.nf-content .nf-entry').count(),0,'files wait for the folder index');
    folders.resolve();
    await page.locator('.nf-skeleton').waitFor({state:'detached'});
    await page.locator('.nf-content .nf-entry').nth(39).waitFor();
    await page.waitForFunction(()=>!document.querySelector('[data-nv-enter],.nf-item-enter-active'));
    const height=await page.locator('.nf-list').evaluate(el=>el.offsetHeight);
    await page.evaluate(()=>{
      window.frames=[];
      window.entrances=[];
      const animate=Element.prototype.animate;
      Element.prototype.animate=function(frames,options){
        if(options?.id==='nf-directory-in')window.entrances.push([this.className,this.querySelectorAll('.nf-entry').length]);
        return animate.call(this,frames,options);
      };
      const sample=()=>{
        const list=document.querySelector('.nf-content:not([data-nf-exit]) .nf-list');
        const prefix=document.querySelector('.nf-crumbs li + li')?'child-':'root-';
        const stale=[...list.querySelectorAll('[data-file-origin] .nf-identity strong')].some(el=>!el.textContent.startsWith(prefix));
        window.frames.push([list.childElementCount,document.querySelectorAll('.nf-item-move').length,
          new DOMMatrixReadOnly(getComputedStyle(list).transform).m42,document.querySelector('.nf-search-toggle').getBoundingClientRect().top,scrollY,stale]);
        window.raf=requestAnimationFrame(sample);
      };
      sample();
    });
    // A locator click retries by scrolling a moving target to the top. These
    // controls are already visible; use an actual pointer without moving the page.
    const tap=async locator=>{
      const box=await locator.boundingBox();
      assert.ok(box);
      await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
    };
    await page.locator('.nf-dir').first().waitFor();
    await tap(page.locator('.nf-dir .nf-main').first());
    await page.locator('.nf-crumbs li + li').waitFor();
    assert.equal(await page.locator('.nf-content:not([inert]) .nf-entry').count(),0,'the previous directory cannot stay clickable while reading');
    assert.ok(await page.locator('.nf-stage').evaluate(el=>el.offsetHeight)>=height,'the original height survives a slow response');
    // Deliberately outlast 160ms: no wasted reveal on a loading placeholder.
    await page.waitForTimeout(210);
    assert.deepEqual(await page.evaluate(()=>window.entrances),[]);
    assert.ok(await page.locator('.nf-sheet').evaluate(el=>el.offsetHeight)>=height);
    const commands=page.getByRole('button',{name:'更多操作',exact:true});
    const share=page.getByRole('button',{name:'分享当前目录'});
    await commands.click();
    assert.equal(await share.count(),0,'the tree alone cannot authorize current-folder actions');
    assert.equal(await page.getByRole('button',{name:'回收当前目录'}).count(),0);
    assert.equal(await page.getByRole('button',{name:'核对当前目录'}).count(),0);
    await page.keyboard.press('Escape');
    await page.locator('.file-action-dialog').waitFor({state:'detached'});
    child.resolve();
    await page.locator('.nf-content:not([inert]) .nf-entry').nth(39).waitFor();
    await page.waitForFunction(()=>window.entrances.length>0);
    await page.waitForFunction(()=>!document.getAnimations().some(a=>a.id==='nf-directory-in'));
    assert.deepEqual(await page.evaluate(()=>window.entrances),[['nf-content',40]]);
    await commands.click();
    await share.waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.file-action-dialog').waitFor({state:'detached'});
    for(const mode of ['grid','list']){
      await openFileTools(page);
      await tap(page.locator('.nf-view-toggle button').nth(mode==='grid'?0:1));
      await page.locator('.nf-list--'+mode+' .nf-entry').nth(39).waitFor();
      await page.waitForFunction(()=>!document.querySelector('.nf-item-enter-active,[data-nv-enter]'));
    }
    const frames=await page.evaluate(()=>{cancelAnimationFrame(window.raf);return window.frames;});
    assert.ok(frames.length>2);
    const bad=frames.find(([n,moves,dy,top,y,stale])=>n>40||moves||dy||top!==frames[0][3]||y||stale);
    assert.equal(bad,undefined,'unexpected [rows,moves,dy,top,scrollY,stale]: '+JSON.stringify(bad));
    assert.deepEqual(errors,[]);
  } finally {folders.resolve();child.resolve();await browser.close();}
});

test('browser: returning to uncached root waits for both responses and reveals once in reverse',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1200]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      const rootFiles=Promise.withResolvers();
      try {
        page.setDefaultTimeout(4000);
        await page.emulateMedia({reducedMotion:'no-preference'});
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'child'}]}}));
        await page.route('**/api/manage/list?*',async r=>{
          const folder=new URL(r.request().url()).searchParams.get('folder');
          if(!folder)await rootFiles.promise;
          return r.fulfill({json:{keys:[{name:(folder||'root')+'.txt',metadata:{folderPath:folder}}],after:null}});
        });
        await page.goto(origin+'/?view=files&folder=child');
        await page.getByText('child.txt',{exact:true}).waitFor();
        await page.locator('.nf-sync').waitFor({state:'detached'});
        const initial=await page.locator('.nf-crumbs button').first().evaluate(async back=>{
          window.entrances=[];
          const animate=Element.prototype.animate;
          Element.prototype.animate=function(frames,options){
            if(options?.id==='nf-directory-in')window.entrances.push([frames[0].transform,options.duration]);
            return animate.call(this,frames,options);
          };
          back.click();await window.Vue.nextTick();
          return [document.querySelectorAll('.nf-content:not([inert]) .nf-dir').length,
            document.querySelector('.nf-content[data-nf-exit]')?.inert];
        });
        assert.deepEqual(initial,[0,true]);
        await page.locator('.nf-skeleton').waitFor();
        assert.deepEqual(await page.evaluate(()=>window.entrances),[]);
        rootFiles.resolve();
        await page.getByText('root.txt',{exact:true}).waitFor();
        await page.locator('.nf-dir').waitFor();
        assert.deepEqual(await page.evaluate(()=>window.entrances),[['translateX(-16px)',240]]);
        assert.deepEqual(errors,[]);
      } finally {rootFiles.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: a search replaces its results without painting departing rows underneath',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:1200});
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.route('**/api/manage/list?*',r=>{
      const q=new URL(r.request().url()).searchParams.get('q');
      const keys=(q?['match.txt']:['before.txt','match.txt','after.txt']).map(name=>({name,metadata:{folderPath:''}}));
      return r.fulfill({json:{keys,after:null}});
    });
    await page.goto(origin+'/?view=files');
    await page.getByText('before.txt',{exact:true}).waitFor();
    for(const mode of ['grid','list']){
      await openFileTools(page);
      await page.locator('.nf-view-toggle button').nth(mode==='grid'?0:1).click();
      const result=await page.evaluate(async()=>{
        const form=document.querySelector('form.nf-search'),input=form.querySelector('input');
        const root=document.querySelector('.nf-content');
        const settled=new Promise(resolve=>{
          const observer=new MutationObserver(()=>{
            if(root.inert||!location.search.includes('match'))return;
            observer.disconnect();
            resolve([[...root.querySelectorAll('strong')].map(el=>el.textContent),
              root.getAnimations({subtree:true}).some(a=>a.id==='nf-remove')]);
          });
          observer.observe(root,{attributes:true,childList:true,subtree:true});
        });
        input.value='match';input.dispatchEvent(new Event('input'));form.requestSubmit();
        return settled;
      });
      assert.deepEqual(result,[['match.txt'],false]);
      await page.locator('form.nf-search').getByRole('button',{name:'清除',exact:true}).click();
      await page.getByText('before.txt',{exact:true}).waitFor();
    }
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
});

test('browser: Files opens long and short children at the top and restores expanded parents',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,height,mode,motion] of [[320,800,'list','no-preference'],[1440,800,'grid','reduce'],[1366,416,'grid','reduce']]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      const children=Promise.withResolvers(),short=Promise.withResolvers();
      try {
        await page.setViewportSize({width,height});
        await page.emulateMedia({reducedMotion:motion});
        await page.addInitScript(value=>localStorage.setItem('adminViewMode',value),mode);
        const dirs=(prefix,n)=>Array.from({length:n},(_,i)=>({path:prefix+i}));
        const folders=[...dirs('D',80),...dirs('D64/E',40),...dirs('D23/T',40)];
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{success:true,folders}}));
        await page.route('**/api/manage/list?*',async r=>{
          const path=new URL(r.request().url()).searchParams.get('folder');
          if(path==='D64/E23')await children.promise;
          if(path==='D0')await short.promise;
          await r.fulfill({json:{keys:[],after:null}});
        });
        const folder=n=>page.getByRole('button',{name:'打开文件夹 '+n,exact:true});
        const y=()=>page.evaluate(()=>scrollY);
        const settled=()=>page.waitForFunction(()=>!document.querySelector('.nf-sync,.nf-item-enter-active')&&
          !document.querySelector('.nf-stage').getAnimations().length&&!document.querySelector('.nf-sheet').getAnimations().length);
        const center=el=>el.evaluate(e=>{scrollTo(0,scrollY+e.getBoundingClientRect().top-innerHeight/2);return scrollY;});
        const tap=async el=>{
          const b=await el.boundingBox();
          // The mobile breadcrumb can be partly above the viewport at scrollY=32.
          // Tap its visible part without Playwright scrolling it into view.
          assert.ok(b&&b.y+b.height>0&&b.y+b.height<page.viewportSize().height);
          await page.mouse.click(b.x+b.width/2,(Math.max(0,b.y)+b.y+b.height)/2);
        };
        await page.goto(origin+'/?view=files');
        await folder('D23').waitFor();await settled();
        const longY=await center(folder('D23'));
        await tap(folder('D23'));await folder('T0').waitFor();await settled();
        assert.ok(longY>0);assert.equal(await y(),0,'a long child opens at the top');
        await page.goBack();await folder('D23').waitFor();await settled();assert.equal(await y(),longY);
        await page.getByRole('button',{name:'显示更多条目'}).click();
        await folder('D64').waitFor();await settled();
        const parentY=await center(folder('D64'));
        await tap(folder('D64'));
        await folder('E23').waitFor();await settled();
        assert.ok(parentY>0);
        assert.equal(await y(),0,'entering from the expanded slice also resets scroll');
        const childY=await center(folder('E23'));
        await folder('E23').evaluate(el=>el.focus({preventScroll:true}));
        await page.keyboard.press('Enter');
        await page.locator('.nf-crumbs [aria-current=location]').filter({hasText:'E23'}).waitFor();
        assert.equal(await y(),0,'keyboard navigation resets scroll before the response');
        assert.ok(await page.locator('.nf-crumbs').evaluate(el=>el.getBoundingClientRect().top>=0));
        assert.equal(await page.locator('.nf-content:not([inert]) .nf-entry').count(),0);
        children.resolve();
        await page.locator('.nf-stage .nv-empty').waitFor();await settled();
        const shortY=await y();
        assert.equal(shortY,0);
        assert.ok(await page.locator('.nf-stage .nv-empty').evaluate(el=>{
          const r=el.getBoundingClientRect();
          return r.top>=Math.max(0,document.querySelector('.nv-bar').getBoundingClientRect().bottom)-1 && r.bottom<innerHeight &&
            el.closest('.nf-stage').offsetHeight<=innerHeight;
        }),'a short folder stays in view without a full-height blank tail');
        for(const [operation,visible,offset] of [['goBack',folder('E23'),childY],['goForward',page.locator('.nf-stage .nv-empty'),shortY],
          ['goBack',folder('E23'),childY],['goBack',folder('D64'),parentY]]){
          await page[operation]();await visible.waitFor();await settled();assert.equal(await y(),offset);
        }
        await page.evaluate(()=>scrollTo(0,64));
        await tap(folder('D0'));await page.locator('.nf-crumbs [aria-current=location]').filter({hasText:'D0'}).waitFor();
        assert.equal(await y(),0,'even a shallow offset must reset on entry');
        await page.evaluate(()=>scrollTo(0,32));short.resolve();
        await page.locator('.nf-stage .nv-empty').waitFor();await settled();
        assert.equal(await y(),32,'a late result cannot undo scrolling during a read');
        await tap(page.locator('.nf-crumbs button').first());await folder('D0').waitFor();await settled();
        assert.equal(await y(),64,'breadcrumb restores the cached parent');assert.equal(new URL(page.url()).searchParams.has('folder'),false);
        assert.deepEqual(errors,[]);
      } finally {children.resolve();short.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: Files restores expanded search results without a cached directory snapshot',
  {skip:!enabled,timeout:20_000},async()=>{
  const browser=await createBrowser();
  const returning=Promise.withResolvers();
  try {
    const {page,errors}=await pageFixture(browser,{width:390});
    const folders=Array.from({length:90},(_,i)=>({path:'Group'+i}));
    await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders}}));
    let searches=0;
    await page.route('**/api/manage/list?*',async r=>{
      if(new URL(r.request().url()).searchParams.has('q')&&++searches>1)await returning.promise;
      return r.fulfill({json:{keys:[],after:null}});
    });
    await page.goto(origin+'/?view=files&q=Group');
    await page.getByRole('button',{name:'显示更多条目'}).click();
    const child=page.getByRole('button',{name:'打开文件夹 Group68',exact:true});
    const top=await child.evaluate(el=>{
      el.scrollIntoView({block:'center',behavior:'instant'});
      return scrollY;
    });
    assert.ok(top>page.viewportSize().height);
    await child.click();
    await page.locator('.nf-stage .nv-empty').waitFor();
    assert.equal(await page.evaluate(()=>scrollY),0);
    await page.goBack();
    await page.locator('.nf-skeleton').waitFor();
    assert.equal(await page.evaluate(()=>scrollY),top);
    await page.evaluate(()=>scrollBy(0,-80));
    returning.resolve();
    await child.waitFor();
    assert.equal(await page.evaluate(()=>scrollY),top-80);
    assert.deepEqual(errors,[]);
  }finally{returning.resolve();await browser.close();}
});

test('browser: retained file tiles and rows stay in place on every frame of tab return and Back',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,mode,theme] of [[320,'list','dark'],[390,'grid','light'],[1440,'grid','dark']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme});
      const folders=Promise.withResolvers();
      try {
        await page.setViewportSize({width,height:540});
        await page.emulateMedia({reducedMotion:'no-preference'});
        await page.addInitScript(value=>localStorage.setItem('adminViewMode',value),mode);
        const keys=Array.from({length:40},(_,i)=>({name:'item-'+i+'.txt',metadata:{
          fileName:'item-'+i+'.txt',TimeStamp:1000-i,fileSize:68,storageType:'r2',folderPath:''}}));
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys,after:null}}));
        await page.route('**/api/manage/folders*',async r=>{await folders.promise;await r.fulfill({json:{success:true,folders:[]}});});
        await page.goto(origin+'/');
        await page.locator(rootSelector+'[data-auth-state=admin]').waitFor();
        await page.locator(layout+' a[data-section=files]').click();
        await page.locator('.nf-skeleton').waitFor();
        const placeholder=await page.locator('.nf-skeleton').evaluate(el=>el.childElementCount);
        folders.resolve();
        await page.locator('.nf-skeleton').waitFor({state:'detached'});
        await page.locator('.nf-content .nf-list--'+mode+' .nf-entry').last().waitFor();
        await page.waitForFunction(()=>!document.getAnimations().some(a=>a.id==='nf-reveal'));
        await page.waitForFunction(()=>!document.querySelector('[data-nv-enter],.nf-item-enter-active'));
        const visible=await page.locator('.nf-content .nf-entry').evaluateAll(rows=>rows.filter(row=>row.getBoundingClientRect().top<innerHeight).length);
        assert.equal(placeholder,visible,'skeleton matches rows in the first viewport');
        const top=()=>page.locator(width<960?'.nf-search-toggle':'.nf-search').evaluate(el=>el.getBoundingClientRect().top);
        const before=await top();
        await page.locator('.nf-tree').waitFor();
        assert.equal(await top(),before,'folder control arriving late must not push down the toolbar');
        const result=await page.evaluate(async()=>{
          const find=s=>document.querySelector(s), frame=()=>new Promise(requestAnimationFrame);
          const go=async to=>{
            find('.nv-dock a[data-section="'+to+'"]').click();
            await window.Vue.nextTick();
          };
          const view=find('[data-native-view=files]'),sheet=find('.nf-content'),surface=find('.nf-sheet'),rows=[...find('.nf-list').children];
          const elements=[find('.nf-file-areas')||find('.nf-crumbs'),find('.nf-search-toggle')||find('.nf-search'),surface,rows[0],rows[16],rows.at(-1)];
          const coords=()=>elements.map(e=>e.getBoundingClientRect().top);
          scrollTo(0,480);
          const y=scrollY,expected=coords();
          let drift=0,unexpected=false;
          for(const from of ['home','settings']){
            await go(from);scrollTo(0,300);await frame();
            if(from==='home')await go('files');
            else {
              await new Promise(resolve=>{addEventListener('popstate',resolve,{once:true});history.back();});
              await window.Vue.nextTick();
            }
            // Include the first paint and the settled frame, not just animation events.
            const deadline=performance.now()+3000;
            do {
              await frame();
              if(performance.now()>deadline)throw new Error('Files transition did not settle');
              // Only the shared sheet may move (4px down to rest). Navigation, search
              // and each row relative to the sheet must remain exactly anchored.
              const pose=new DOMMatrixReadOnly(getComputedStyle(sheet).transform);
              unexpected ||= getComputedStyle(surface).opacity!=='1' || pose.m42 < -.01 || pose.m42>4.01 || !!pose.m41 || getComputedStyle(view).animationName!=='none' ||
                !!view.querySelector('.nf-item-enter-active,.nf-item-move') || rows.some(el=>!el.isConnected);
              drift=Math.max(drift,Math.abs(scrollY-y),...coords().map((v,i)=>Math.abs(v-expected[i]-(i>=3?pose.m42:0))));
            } while(sheet.getAnimations().some(a=>a.id==='nf-return'));
          }
          const more=find('.nf-directory-more');if(more){more.click();await window.Vue.nextTick();}
          const select=find('.nf-file-sort select');
          select.value='dateAsc';select.dispatchEvent(new Event('change',{bubbles:true}));
          await window.Vue.nextTick();
          return {y,drift,unexpected,sortMoves:sheet.getAnimations({subtree:true}).some(a=>a.id==='nf-move'),current:find('.nv-dock [aria-current=page]').dataset.section};
        });
        assert.ok(result.y>0);
        assert.equal(result.unexpected,false,'only the incoming sheet may play one short reveal');
        assert.ok(result.drift<1,width+'px: vertical jump of '+result.drift+'px');
        assert.equal(result.current,'files');
        assert.ok(result.sortMoves,'real row reordering still animates');
        assert.deepEqual(errors,[]);
      } finally {folders.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});
test('browser: Files morphs visible icons once, preserves keys, and sorts without a stagger',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:390});
    const keys=Array.from({length:43},(_,i)=>({name:'item-'+i+'.txt',metadata:{
      TimeStamp:1000-i,fileSize:68,storageType:'r2',folderPath:''}}));
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys,after:null}}));
    await page.addInitScript(()=>localStorage.setItem('adminViewMode','grid'));
    await page.goto(origin+'/?view=files');
    // The inert, fading placeholder also has .nf-entry rows on slower first reads.
    await page.locator('.nf-content .nf-entry').nth(39).waitFor();
    const cold=await page.evaluate(()=>[...document.querySelectorAll('[data-nv-enter],.nf-item-enter-active')].length);
    assert.equal(cold,0,'no per-row entrance on the primary read');
    const measured=await page.evaluate(async()=>{
      const el=s=>document.querySelector(s),tick=()=>window.Vue.nextTick();
      const tools=async()=>{const more=el('.nf-directory-more');if(more&&more.getAttribute('aria-expanded')!=='true'){more.click();await tick();}};
      const row=el('.nf-content .nf-entry'), sheet=el('.nf-content');
      await tools();el('.nf-view-toggle button:last-child').click(); await tick();
      const effects=()=>sheet.getAnimations({subtree:true}).filter(a=>a.id);
      const anim=effects().find(a=>a.id==='nf-icon');
      const unchanged=row===el('.nf-content .nf-entry')&&!sheet.getAnimations().length;
      const duration=anim.effect.getTiming().duration;
      await tools();el('.nf-view-toggle button:first-child').click(); await tick();
      const cancelled=anim.playState==='idle';
      const icons=effects().filter(a=>a.id==='nf-icon');
      const bounded=icons.length>0&&icons.length<40&&new Set(icons.map(a=>a.effect.target)).size===icons.length;
      await Promise.allSettled(effects().map(a=>a.finished));
      el('.nf-bottom button').click(); await tick();
      const size=sheet.querySelectorAll('.nf-entry').length;
      await tools();const selected=el('.nf-file-sort select');
      selected.value='dateAsc'; selected.dispatchEvent(new Event('change',{bubbles:true})); await tick();
      const moves=effects().filter(a=>a.id==='nf-move');
      return {duration,unchanged,cancelled,bounded,size,moved:moves.length>0&&moves.every(a=>
        a.effect.getTiming().duration===280&&a.effect.getTiming().delay===0&&a.effect.getKeyframes().every(f=>!!f.transform)),
        last:sheet.querySelector('.nf-entry:last-child')===row};
    });
    assert.deepEqual(measured,{duration:320,unchanged:true,cancelled:true,bounded:true,size:43,moved:true,last:true});
    await page.setViewportSize({width:2560,height:3200});
    // The viewport can resize before the media-query event updates Vue's toolbar.
    const desktopList=page.locator('.nf-classic-actions .nf-view-toggle button[aria-label="列表视图"]');
    await desktopList.waitFor({state:'visible'});
    assert.equal(await desktopList.getAttribute('aria-pressed'),'false');
    const count=await page.evaluate(async()=>{
      document.querySelector('.nf-classic-actions .nf-view-toggle button[aria-label="列表视图"]').click();
      await window.Vue.nextTick();
      return document.querySelector('.nf-content').getAnimations({subtree:true}).filter(a=>a.id).length;
    });
    assert.ok(count>0&&count<=64,'bounded large-screen FLIP count: '+count);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: file and folder naming reviews keep keyboard focus and the edited draft inside the dialog',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme] of [[320,'dark'],[390,'light'],[1440,'light']])await t.test(width+' '+theme,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch:width<960});
      try {
        page.setDefaultTimeout(5000);
        const fileName='项目资料-较长文件名称-可编辑示例.pdf',folderName='项目资料目录';
        const writes=[];
        page.on('request',r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{success:true,folders:[{path:folderName,fileCount:0}]}}));
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:[{name:'fixture.pdf',metadata:{
          fileName,fileType:'document',folderPath:'',storageType:'r2',TimeStamp:1000,fileSize:1234}}],after:null}}));
        await page.goto(origin+'/?view=files');
        const files=page.locator('.nf-browser');
        const row=files.getByRole('button',{name:'文件操作：'+fileName,exact:true});
        const folder=files.getByRole('button',{name:'目录操作：'+folderName,exact:true});
        await row.waitFor();
        const review=async({open,command,title,label,initial,draft,confirm})=>{
          await open.press('Enter');
          await files.getByRole('button',{name:command,exact:true}).click();
          const dialog=page.getByRole('dialog',{name:title,exact:true});
          const input=dialog.getByLabel(label,{exact:true});
          await input.waitFor();
          assert.equal(await input.inputValue(),initial);
          assert.ok(await input.evaluate(el=>el===document.activeElement),'the editor initially owns keyboard focus');
          await input.fill(draft);
          await input.press('Enter');
          const next=dialog.getByRole('button',{name:confirm,exact:true}),back=dialog.getByRole('button',{name:'返回修改',exact:true});
          await next.waitFor();
          const heading=dialog.getByRole('heading',{name:title,exact:true});
          assert.ok(await heading.evaluate(el=>el===document.activeElement),'review focuses its heading, not the write button or page');
          assert.deepEqual(writes,[]);
          await back.press('Enter');
          await input.waitFor();
          assert.equal(await input.inputValue(),draft,'returning to edit must preserve the draft');
          assert.ok(await input.evaluate(el=>el===document.activeElement),'return to edit restores input focus');
          // The returned field takes ordinary keyboard edits immediately.
          await input.press('End');
          await input.press('ArrowLeft');
          await page.keyboard.type('X');
          assert.notEqual(await input.inputValue(),draft);
          await page.keyboard.press('Escape');
          await dialog.waitFor({state:'detached'});
          assert.ok(await open.evaluate(el=>el===document.activeElement),'cancel still returns focus to the original opener');
          assert.deepEqual(writes,[]);
        };
        await review({open:row,command:'重命名',title:'重命名文件',label:'新名称',initial:fileName,draft:'修改后的资料.pdf',confirm:'确认重命名'});
        if(width===390){
          await review({open:folder,command:'重命名文件夹',title:'重命名文件夹',label:'新名称',initial:folderName,draft:'修改后的目录',confirm:'确认重命名'});
          await review({open:files.getByRole('button',{name:'添加',exact:true}),command:'新建文件夹',title:'新建文件夹',label:'新文件夹名称',initial:'',draft:'新文件夹示例',confirm:'确认新建'});
        }
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: Files commands float above list and grid, restore focus and retire on cover or Back',
  {skip:!enabled,timeout:50_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,mode] of [[320,'light','list'],[390,'dark','grid'],[1200,'light','grid']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch:width<960});
      try {
        const name='菜单回归.pdf',writes=[];
        page.setDefaultTimeout(5000);
        page.on('request',req=>{if(req.method()==='POST')writes.push(new URL(req.url()).pathname);});
        await page.addInitScript(m=>localStorage.setItem('adminViewMode',m),mode);
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:[{name:'item-1',metadata:{
          fileName:name,fileSize:42,folderPath:'',TimeStamp:1728359869440,storageType:'r2'}}],after:null}}));
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{folders:[{path:'目录',fileCount:0}]}}));
        if(width===390)await page.emulateMedia({reducedMotion:'no-preference'});
        await page.goto(origin+'/');
        const files=page.locator('.nv-dock [data-section=files]');
        await files.click();
        const file=page.locator('.nf-entry[data-file-origin] .nf-more'),folder=page.locator('.nf-dir .nf-more');
        const menu=page.locator('dialog.file-action-dialog[open]');
        const height=()=>file.evaluate(el=>el.closest('li').offsetHeight);
        const focus=el=>el.evaluate(e=>document.activeElement===e);
        await folder.waitFor();await page.locator('[data-nv-enter]').waitFor({state:'detached'});
        const before=await height();
        await file.press('Enter');await menu.waitFor();
        assert.equal(await height(),before);
        assert.equal(await file.getAttribute('aria-expanded'),'true');
        const snapshot=await menu.evaluate(async el=>{
          const style=getComputedStyle(el);
          const animations=el.getAnimations();await Promise.all(animations.map(a=>a.finished));
          const r=el.getBoundingClientRect(),dock=document.querySelector('.nv-dock');
          const bottom=getComputedStyle(dock).position==='fixed'?dock.getBoundingClientRect().top:innerHeight;
          return [el.matches(':modal'),style.backgroundColor,r.left>0&&r.right<innerWidth&&r.top>0&&r.bottom<bottom,
            el.querySelectorAll('.file-action-group').length,el.querySelectorAll('.kv-command-item svg').length,
            style.animationName,document.activeElement?.textContent];
        });
        assert.deepEqual(snapshot,[true,theme==='light'?'rgb(255, 255, 255)':'rgb(30, 41, 59)',true,4,7,
          width===390?'nf-menu-in':'none','下载']);
        assert.equal(await menu.getByRole('button',{name:/加入所选|移出所选/}).count(),0);
        await page.keyboard.press('End');assert.ok(await focus(menu.locator('.is-danger')));
        await page.keyboard.press('ArrowDown');assert.ok(await focus(menu.getByRole('button',{name:'下载'})));
        if(width===390){
          const released=await menu.evaluate(el=>{
            el.dispatchEvent(new Event('cancel',{cancelable:true}));
            return !el.matches(':modal')&&!el.open;
          });
          assert.ok(released,'the menu must release the page before menuOut finishes');
        }else await page.keyboard.press('Escape');
        await menu.waitFor({state:'detached'});assert.ok(await focus(file));
        await folder.click();await menu.getByRole('button',{name:'重命名文件夹'}).waitFor();
        await page.mouse.click(2,2);await menu.waitFor({state:'detached'});assert.ok(await focus(folder));
        const panel=page.locator('dialog.nf-folder-dialog[open]');
        if(width===320){
          await file.click();await menu.getByRole('button',{name:'重命名',exact:true}).click();
          const input=panel.getByLabel('新名称');
          assert.equal(await input.inputValue(),name);
          assert.equal(await input.getAttribute('maxlength'),'180');
          await input.fill('资料.pdf');await panel.getByRole('button',{name:'下一步'}).click();
          await panel.getByText(/资料\.pdf/).waitFor();await page.keyboard.press('Escape');
          await file.click();await menu.getByRole('button',{name:'移动到…'}).click();
          const move=panel.getByRole('button',{name:'移动到此处'});
          assert.ok(await move.isDisabled());
          await panel.getByRole('button',{name:'目录',exact:true}).click();
          // No second confirmation: choosing the destination closes the dialog,
          // executes the move and surfaces the result only as a top capsule.
          await page.route('**/api/manage/files/move-folder',r=>r.fulfill({json:{
            success:true,key:'item-1',targetFolderPath:'目录',requested:1,moved:1,notFound:[]}}));
          await move.click();
          await panel.waitFor({state:'detached'});
          await page.locator('.toast.success').filter({hasText:'文件已移动'}).waitFor();
          assert.equal(await panel.count(),0);
        }
        if(width<960){
          assert.equal(await file.evaluate(el=>getComputedStyle(el).webkitTapHighlightColor),'rgba(0, 0, 0, 0)');
          await file.tap();
        }else await file.click();
        const trash=menu.getByRole('button',{name:'移入回收站',exact:true});
        if(width<960){
          const tap=await trash.evaluate(async button=>{
            await Promise.allSettled(button.closest('dialog').getAnimations().map(a=>a.finished));
            const icon=button.querySelector('svg');
            const b=icon.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;
            return {x,y,rowOwnsTap:document.elementFromPoint(x,y)===button,
              highlights:[button,icon].map(el=>getComputedStyle(el).webkitTapHighlightColor)};
          });
          assert.deepEqual(tap.highlights,['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)']);
          assert.ok(tap.rowOwnsTap,'the decorative icon should not be its own tap target');
          await page.touchscreen.tap(tap.x,tap.y);
        }else await trash.click();
        await page.getByRole('button',{name:'确认：移入回收站'}).waitFor();
        assert.equal(await panel.locator('.btn--danger-solid').count(),1);
        assert.equal(await menu.count(),0);
        if(width===390){
          const hit=await file.evaluate(async trigger=>{
            const dialog=document.querySelector('.nf3-dialog[open]');
            await Promise.allSettled(dialog.getAnimations().map(a=>a.finished));
            dialog.dispatchEvent(new Event('cancel',{cancelable:true}));
            await window.Vue.nextTick();
            const b=trigger.getBoundingClientRect();
            return !dialog.open&&trigger.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
          });
          assert.ok(hit,'the closing dialog and backdrop must release pointer input immediately');
        }else await page.keyboard.press('Escape');
        await page.waitForFunction(()=>document.activeElement?.classList.contains('nf-more'));
        assert.ok(await focus(file));
        // Only the 320px pass executes a move (directly, no second confirmation);
        // the cancelled trash confirmation never writes.
        assert.deepEqual(writes,width===320?['/api/manage/files/move-folder']:[]);
        await file.click();await menu.waitFor();await page.goBack();await page.locator('[data-native-view=home]').waitFor();
        assert.equal(await menu.count(),0);await files.click();await file.click();await menu.waitFor();
        assert.equal(await page.evaluate(()=>{
          window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
          return !!document.querySelector('dialog.file-action-dialog[open]');
        }),false);
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: global-search move chooser reports directory loading and errors before explicit retry',
  {skip:!enabled,timeout:40_000},async t=>{
  const browser=await createBrowser(),file={name:'item-1',metadata:{
    fileName:'学习资料.pdf',folderPath:'学科',TimeStamp:1700000000000,fileSize:4,storageType:'r2'}};
  try{
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width===390});
      const pending=Promise.withResolvers(),started=Promise.withResolvers();
      try{
        page.setDefaultTimeout(5000);let folderReads=0,listReads=0;const writes=[];
        page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
        await page.route('**/api/manage/list?*',r=>{
          const query=new URL(r.request().url()).searchParams;
          assert.equal(query.get('scope'),'all');assert.equal(query.get('q'),'资料');
          listReads++;return r.fulfill({json:{keys:[file],after:null}});
        });
        await page.route('**/api/manage/folders*',async r=>{
          folderReads++;
          if(folderReads===1){started.resolve();await pending.promise;return r.fulfill({status:503,json:{success:false}});}
          return r.fulfill({json:{folders:[{path:'学科',fileCount:1},{path:'归档',fileCount:0}]}});
        });
        await page.goto(origin+'/?view=files&scope=all&q='+encodeURIComponent('资料'));
        const opener=page.locator('.nf-entry[data-file-origin=index] .nf-more');
        await opener.waitFor();assert.equal(folderReads,0);
        const url=page.url();
        await opener.click();
        const menu=page.locator('dialog.file-action-dialog[open]');
        await menu.getByRole('button',{name:'移动到…',exact:true}).click();
        const dialog=page.getByRole('dialog',{name:'移动文件',exact:true});
        await dialog.waitFor();await started.promise;
        const waiting=dialog.getByRole('button',{name:'正在读取…',exact:true});
        const retry=dialog.getByRole('button',{name:'重新读取目录',exact:true});
        const loading=await dialog.getByText('正在读取目录…',{exact:true}).count();
        const loadingDisabled=await waiting.and(page.locator(':disabled')).count(),retryWhilePending=await retry.count();
        assert.equal(folderReads,1);
        const failed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/folders'&&r.status()===503);
        pending.resolve();await failed;
        await retry.and(page.locator(':enabled')).waitFor();
        const error=await dialog.getByRole('alert').filter({hasText:'目录树未能读取，请重试。'}).count();
        assert.deepEqual({loading,loadingDisabled,retryWhilePending,error},{loading:1,loadingDisabled:1,retryWhilePending:0,error:1},
          'the move chooser must distinguish in-flight directory reads from explicit retry after a failure');
        assert.equal(folderReads,1);
        await retry.click();
        const confirm=dialog.getByRole('button',{name:'移动到此处',exact:true});
        await confirm.waitFor();assert.ok(await confirm.isDisabled());
        await dialog.getByRole('button',{name:'返回上级',exact:true}).click();
        await dialog.getByRole('group',{name:'选择目标目录'}).getByRole('button',{name:'归档',exact:true}).click();
        await dialog.locator('[aria-current=location]').getByText('归档',{exact:true}).waitFor();
        assert.ok(await confirm.isEnabled());
        await dialog.getByRole('button',{name:'取消',exact:true}).click();
        await dialog.waitFor({state:'detached'});
        await page.getByText('学习资料.pdf',{exact:true}).waitFor();
        assert.equal(await page.locator('.nf-entry[data-ql-key=item-1]').count(),1);
        assert.equal(page.url(),url);assert.equal(folderReads,2);assert.equal(listReads,1);
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      }finally{pending.resolve();await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: move destination directory pagination keeps keyboard focus in the new folders',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser(),name=i=>'学习目录 '+String(i).padStart(2,'0');
  const parent='资料归档';
  const folders=[{path:parent,fileCount:0},...Array.from({length:83},(_,i)=>({path:parent+'/'+name(i+1),fileCount:0}))];
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width===390});
      try {
        page.setDefaultTimeout(5000);
        let reads=0;const writes=[];
        const file={name:'item-1',metadata:{fileName:'讲义.pdf',fileSize:4,folderPath:'',TimeStamp:1700000000000,storageType:'r2'}};
        await page.route('**/api/manage/folders*',r=>{reads++;return r.fulfill({json:{folders}});});
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:[file],after:null}}));
        await page.route('**/api/manage/files/move-folder',r=>{writes.push(r.request().method());return r.abort();});
        await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
        await page.goto(origin+'/?view=files');
        const moreFile=page.locator('.nf-entry[data-file-origin] .nf-more');
        await moreFile.waitFor();
        await moreFile.press('Enter');
        const menu=page.locator('dialog.file-action-dialog[open]');
        await menu.getByRole('button',{name:'移动到…',exact:true}).press('Enter');
        const dialog=page.getByRole('dialog',{name:'移动文件',exact:true});
        const list=dialog.getByRole('group',{name:'选择目标目录'}),more=list.getByRole('button',{name:'显示更多目录',exact:true});
        const rows=list.locator('.kv-command-item'),confirm=dialog.getByRole('button',{name:'移动到此处',exact:true});
        await list.getByRole('button',{name:parent,exact:true}).waitFor();
        assert.ok(await confirm.isDisabled());
        await list.getByRole('button',{name:parent,exact:true}).press('Enter');
        await more.waitFor();const issued=reads,url=page.url();
        assert.equal(await rows.count(),40);
        assert.ok(await confirm.isEnabled());
        for(const n of [41,81]){
          await more.press('Enter');
          const first=list.getByRole('button',{name:name(n),exact:true});
          await first.waitFor();
          assert.ok(await first.evaluate(el=>{
            const row=el.getBoundingClientRect(),container=el.closest('.nf-folder-list').getBoundingClientRect();
            return el===document.activeElement&&row.top>=container.top-1&&row.bottom<=container.bottom+1;
          }),'first newly revealed folder must own focus and fit the scroll window');
          await page.keyboard.press('Tab');
          assert.ok(await list.getByRole('button',{name:name(n+1),exact:true}).evaluate(el=>el===document.activeElement));
        }
        assert.equal(await rows.count(),83);assert.equal(await more.count(),0);
        assert.equal(await dialog.locator('[aria-current=location]').innerText(),parent);
        assert.ok(await confirm.isEnabled(),'paging does not change the selected destination');
        await page.keyboard.press('Enter');
        await dialog.locator('[aria-current=location]').getByText(name(82),{exact:true}).waitFor();
        assert.ok(await confirm.isEnabled());
        await dialog.getByRole('button',{name:'返回上级',exact:true}).click();
        await more.waitFor();
        await more.click();
        assert.equal(await rows.count(),80);
        assert.equal(await list.getByRole('button',{name:name(41),exact:true}).evaluate(el=>el===document.activeElement),false,
          'pointer activation must not move focus to a new folder');
        const field=dialog.getByRole('searchbox',{name:'筛选目标目录'});
        await field.fill(name(83));await field.fill('');
        await more.waitFor();
        await more.evaluate(async el=>{
          el.focus();el.click(); // Keyboard-style activation; before Vue replaces the list, the user changes focus.
          const field=el.closest('dialog').querySelector('input[type=search]');
          field.focus();await window.Vue.nextTick();
        });
        assert.ok(await field.evaluate(el=>el===document.activeElement),'an already focused search box must not lose focus');
        assert.equal(await rows.count(),80);
        // Closing during the final render must not focus a detached folder button.
        await more.evaluate(async el=>{
          el.focus();el.click();el.closest('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
          await window.Vue.nextTick();
        });
        await dialog.waitFor({state:'detached'});
        assert.ok(await moreFile.evaluate(el=>el===document.activeElement),'cancel returns focus to original command button');
        assert.equal(page.url(),url);assert.equal(reads,issued);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: Files keeps the original glyphs and order across layouts, selection and library navigation',
  {skip:!enabled,timeout:60_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,motion] of [[320,'dark','reduce'],[390,'light','no-preference'],[1440,'light','no-preference']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme});
      // Exercise the slow first-read handoff on a motion-enabled mobile layout.
      const held=width===390?Promise.withResolvers():null;
      try {
        await page.emulateMedia({reducedMotion:motion});
        await page.route('**/api/manage/folders*',async r=>{
          if(held)await held.promise;
          return r.fulfill({json:{folders:[{path:'文档',fileCount:0}]}});
        });
        const keys=['合同.pdf','资料.zip','录音.mp3'].map((name,i)=>({name,
          metadata:{fileName:name,fileSize:420,folderPath:'',TimeStamp:1000-i,storageType:'r2'}}));
        await page.route('**/api/manage/list?*',async r=>{
          if(held)await held.promise;
          return r.fulfill({json:{keys,after:null}});
        });
        await page.addInitScript(()=>localStorage.setItem('adminViewMode','grid'));
        await page.goto(origin+'/?view=files');
        if(held){
          const placeholder=page.locator('.nf-skeleton');
          await placeholder.locator('.nf-entry').nth(3).waitFor();
          assert.ok(await placeholder.evaluate(el=>el.inert&&el.getAttribute('aria-hidden')==='true'));
          held.resolve();
        }
        // Skeleton/retiring rows intentionally have no file glyph; sample only the
        // current, interactive data list, even while the placeholder fades out.
        const live=page.locator('.nf-content:not([inert])');
        await live.locator('.nf-entry').nth(3).waitFor();
        const icons=()=>live.locator('.nf-entry .nf-icon').evaluateAll(nodes=>nodes.map(el=>[
          el.dataset.family,el.querySelector('i').className,el.nextElementSibling.querySelector('strong').textContent
        ]));
        await openFileTools(page);
        const sort=page.locator('.nf-file-sort .kv-choice-trigger');
        await sort.press('ArrowDown');
        assert.equal(await sort.getAttribute('aria-expanded'),'true');
        await page.keyboard.press('Escape');
        assert.ok(await sort.evaluate(el=>document.activeElement===el));
        const original=await icons();
        assert.deepEqual(original.map(([family])=>family),['folder','pdf','archive','audio']);
        const folder=live.locator('.nf-dir');
        const height=await folder.evaluate(el=>el.offsetHeight);
        await startFileSelection(page);
        await folder.locator('input').check();
        assert.equal(await folder.evaluate(el=>el.offsetHeight),height);
        await page.getByRole('button',{name:'退出选择'}).click();
        await openFileTools(page);
        const animated=await page.evaluate(async()=>{
          document.querySelector('.nf-view-toggle button:last-child').click();
          await window.Vue.nextTick();
          return document.querySelector('.nf-content').getAnimations({subtree:true}).some(a=>a.id==='nf-icon');
        });
        assert.equal(animated,motion==='no-preference');
        assert.deepEqual(await icons(),original);
        await openFileTools(page);
        await page.locator('.nf-view-toggle button').first().click();
        await live.locator('.nf-list--grid').first().waitFor();
        assert.deepEqual(await icons(),original);
        if(width<960)await page.getByRole('button',{name:'更多操作',exact:true}).click();
        const destination=width<960?'button':'link';
        await page.getByRole(destination,{name:'我的收藏',exact:true}).click();
        const query=new URL(page.url()).searchParams;
        assert.equal(query.get('favorite'),'1');
        assert.equal(query.get('scope'),'all');
        await page.getByRole(destination,{name:'全部文件',exact:true}).click();
        await folder.waitFor();
        await page.locator('.nf-tree button').first().click();
        await page.locator('.nf-tree-items').waitFor();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(errors,[]);
      } finally {held?.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: classic Files toolbar, filters, selection bar and directional view motion stay local to Files',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,motion] of [[320,'dark','reduce'],[390,'light','no-preference'],[1440,'light','no-preference']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme});
      try {
        page.setDefaultTimeout(5000);
        await page.emulateMedia({reducedMotion:motion});
        const reads=[];
        await page.route('**/api/manage/list?*',r=>{
          reads.push(new URL(r.request().url()).searchParams);
          return r.fulfill({json:{keys:[{name:'photo.png',metadata:{
            fileName:'photo.png',fileSize:42,folderPath:'',TimeStamp:1728359869440,storageType:'r2'
          }}],after:null}});
        });
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{folders:[{path:'相册',fileCount:3}]}}));
        await page.addInitScript(()=>localStorage.setItem('adminViewMode','grid'));
        await page.goto(origin+'/?view=files');
        const files=page.locator('.nf-browser');
        await files.getByText('3 个文件',{exact:true}).waitFor();
        await files.locator('[data-file-origin]').waitFor();
        if(width<960){
          assert.equal(await files.locator('.nf-search').isVisible(),false);
          await files.getByRole('button',{name:'展开搜索'}).click();
          assert.ok(await files.locator('.nf-search input').evaluate(el=>el===document.activeElement));
        }
        await page.waitForFunction(()=>!document.querySelector('.nf-searchline').getAnimations().length);
        const search=await files.locator('.nf-search').boundingBox();
        if(width<960){
          const path=await files.locator('.nf-pathline').boundingBox();
          assert.ok(search.y>=path.y+path.height&&search.width>path.width*.75);
          assert.equal(await files.locator('.nf-classic-actions').count(),0);
          await files.getByRole('button',{name:'关闭搜索'}).click();
        }else{
          const actions=await files.locator('.nf-classic-actions').boundingBox();
          assert.ok(search.y+search.height<=actions.y && search.width>actions.width*.75);
        }
        assert.equal(await files.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
        for(const mode of ['list','grid']){
          await openFileTools(page);
          const effect=await files.evaluate(async(el,mode)=>{
            el.querySelectorAll('.nf-view-toggle button')[mode==='list'?1:0].click();
            await window.Vue.nextTick();
            const list=el.querySelector('.nf-content > .nf-list');
            return [list.classList.contains('nf-list--'+mode),getComputedStyle(list.firstElementChild).animationName,
              list.getAnimations({subtree:true}).some(a=>a.id==='nf-label')];
          },mode);
          assert.deepEqual(effect,[true,'none',motion!=='reduce']);
        }
        assert.equal(await files.locator('.nf-bottom').count(),0,'a complete list has no duplicate selection footer');
        await startFileSelection(page);
        await files.locator('[data-file-origin] .nf-main').click();
        assert.equal(await files.locator('.nf-bottom').count(),0,'selection does not add a second footer');
        const bar=files.locator('.nf-selection-bar');
        await bar.getByRole('button',{name:'下载所选文件'}).waitFor();
        // Vue can retire the enter class before the CSS animation's finished
        // promise resolves. Measure the live bar after that lifecycle instead.
        await files.locator('.nf-selection-bar:not(.bar-enter-active)').waitFor();
        assert.ok(await bar.evaluate(el=>{
          const box=el.getBoundingClientRect(),dock=document.querySelector('.nv-dock');
          return el.isConnected && !el.inert && box.width>0 && box.height>0 && box.top>=0 &&
            el.getAnimations().every(a=>a.playState==='finished') && getComputedStyle(el).opacity==='1' &&
            el.scrollWidth<=el.clientWidth && box.left>=0 && box.right<=innerWidth &&
            box.bottom<=innerHeight && (innerWidth>=960 || dock.getClientRects().length===0);
        }));
        await files.getByRole('button',{name:'退出选择'}).click();
        await bar.waitFor({state:'detached'});
        assert.equal(reads.length,1);
        await openFileTools(page);
        await files.locator(width<960?'.nf-menu-filter':'.nf-filter-trigger').click();
        const types=files.getByRole('button',{name:'文件类型：全部类型'});
        await types.click();
        await files.getByRole('radiogroup',{name:'文件类型'}).getByText('图片').click();
        await files.getByRole('button',{name:'移除筛选：图片'}).waitFor();
        await files.locator('.nf-sync').waitFor({state:'detached'});
        assert.equal(reads.at(-1).get('type'),'image');
        assert.equal(reads.at(-1).get('scope'),'all');
        await files.getByRole('button',{name:'移除筛选：图片'}).click();
        await types.waitFor();
        await files.locator('.nf-sync').waitFor({state:'detached'});
        assert.equal(reads.at(-1).get('scope'),'folder');
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: same-query Files refresh releases fresh rows during sparse reads and bounds inert snapshots',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,mode,empty] of [[390,'list',false],[1440,'grid',false],[390,'list',true]]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      const first=Promise.withResolvers(),more=Promise.withResolvers();
      try {
        await page.setViewportSize({width,height:420});
        await page.addInitScript(m=>localStorage.setItem('adminViewMode',m),mode);
        const rows=(start,n)=>Array.from({length:n},(_,i)=>({name:'report-'+(i+start)+'.txt',
          metadata:{TimeStamp:1000-i-start,fileSize:42,folderPath:'',storageType:'r2'}}));
        const reads=[];
        let refresh=false;
        await page.route('**/api/manage/list?*',async r=>{
          const params=new URL(r.request().url()).searchParams;
          const after=params.get('after');
          if(refresh){
            reads.push(params);
            await (after?more:first).promise;
            return r.fulfill({json:after?{keys:rows(5,35),after:null}:{keys:rows(0,5),after:'d:new'}});
          }
          return r.fulfill({json:empty?{keys:[],after:null}:after?
            {keys:rows(20,20),after:null}:{keys:rows(0,20),after:'d:old'}});
        });
        const anchor=page.getByText('report-35.txt',{exact:true});
        const idle=()=>page.locator('.nf-sync').waitFor({state:'detached'});
        await page.goto(origin+'/?view=files&q=report');
        const button=page.getByRole('button',{name:'刷新文件列表',exact:true});
        const moreMenu=page.getByRole('button',{name:'更多操作',exact:true});
        await (width<960?moreMenu:button).waitFor();await idle();
        if(!empty){
          await page.getByRole('button',{name:'读取下一批'}).click();
          await anchor.waitFor();await idle();
          await anchor.evaluate(e=>scrollTo(0,scrollY+e.getBoundingClientRect().top-innerHeight/2));
        }
        const y=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve(scrollY))));
        const before=await y();
        if(!empty)assert.ok(before>0);
        refresh=true;
        // Do not let a locator's automatic scroll-to-button hide a page clamp.
        await button.evaluate(el=>el.click());
        await page.locator('.nf-sync').waitFor();
        assert.equal(await page.locator('.nf-content[inert] .nf-entry').count(),empty?0:40);
        assert.equal(await y(),before);
        if(width===1440){
          await page.locator('.nf-skeleton').waitFor({timeout:2000});
          assert.equal(await page.locator('.nf-content .nf-entry').count(),0,'retire an unresponsive snapshot');
          assert.equal(await y(),before);
        }
        first.resolve();
        await page.locator('.nf-content:not([inert])').getByText('report-0.txt',{exact:true}).waitFor({timeout:2500});
        assert.equal(await page.locator('.nf-content .nf-entry').count(),5,'show the first usable page before continuation');
        assert.equal(await page.locator('.nf-sync').count(),1);
        assert.equal(await y(),before,'a partial result must not collapse the old viewport');
        if(!empty)await page.evaluate(()=>scrollBy(0,-90));
        const moved=await y();
        assert.equal(moved,empty?0:before-90);
        more.resolve();
        await anchor.waitFor();await idle();
        assert.equal(await y(),moved,'do not restore over a gesture');
        assert.equal(await page.locator('.nf-stage').evaluate(el=>el.style.minHeight),'');
        assert.equal(await page.locator('.nf-entry').count(),40);
        assert.deepEqual(reads.map(q=>[q.get('q'),q.get('after')]),[['report',null],['report','d:new']]);
        assert.deepEqual(errors,[]);
      } finally {first.resolve();more.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: mobile Files owns the directory commands, with a single dock and account in Settings',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  try {
    const auth={...role.admin,airdrop:{enabled:true,nodes:[]}};
    const {page,errors}=await pageFixture(browser,{width:320,theme:'light',auth});
    const writes=[];
    page.on('request',req=>{
      if(['POST','PUT','PATCH','DELETE'].includes(req.method()))writes.push(new URL(req.url()).pathname);
    });
    page.setDefaultTimeout(4000);
    await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'模块'}]}}));
    await page.goto(origin+'/?view=files&folder='+encodeURIComponent('模块'));
    const files=page.locator('.nf-browser'),account=page.locator('.nv-account summary');
    await files.locator('.nf-tree button:enabled').first().waitFor();
    await files.locator('.nf-sync').waitFor({state:'detached'});
    assert.equal(await page.locator('.nv-bar').evaluate(el=>el.offsetHeight),0);
    assert.equal(await page.locator('.nv-dock:visible').count(),1);
    assert.equal(await files.locator('.nf-context-actions').isVisible(),false);
    assert.ok(await files.locator('.nf-list--list').count());
    const menu=files.locator('.file-action-dialog[open]');
    const add=files.getByRole('button',{name:'添加',exact:true});
    await add.click();
    for(const name of ['上传文件','新建文件夹','隔空投送'])assert.ok(await menu.getByRole('button',{name}).isEnabled());
    await menu.getByRole('button',{name:'新建文件夹',exact:true}).click();
    const create=files.getByRole('dialog',{name:'新建文件夹',exact:true});
    await create.getByLabel('新文件夹名称',{exact:true}).fill('取消后不应创建');
    await create.getByRole('button',{name:'取消',exact:true}).click();
    await create.waitFor({state:'detached'});
    assert.ok(await add.evaluate(el=>document.activeElement===el),'cancel returns focus to 添加');
    await files.getByRole('button',{name:'更多操作'}).click();
    await menu.waitFor();
    const position=await menu.evaluate(el=>el.matches(':modal')&&el.getBoundingClientRect().left>=10);
    assert.ok(position,'the menu must open next to its trigger on the first frame');
    for(const name of ['回收站','分享当前目录','核对当前目录','回收当前目录'])assert.ok(await menu.getByRole('button',{name}).isVisible());
    await page.keyboard.press('Escape');
    await page.locator('.nv-dock [data-section=settings]').click();
    await account.click();
    await page.getByRole('button',{name:'退出登录'}).waitFor();
    await page.setViewportSize({width:1200,height:800});
    await page.locator('.nv-bar .nv-account summary').waitFor();
    assert.equal(await account.count(),1);
    assert.deepEqual(writes,[],'cancelling a filled form must not submit a write');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: Files folder switcher shows hierarchy and separates opening a folder from expanding it',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,motion,low] of [[320,'dark','reduce',false],[390,'light','no-preference',false],[1440,'dark','no-preference',true]]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme});
      try {
        await page.emulateMedia({reducedMotion:motion});
        if(low)await page.addInitScript(()=>localStorage.setItem('liveEngine','0'));
        page.setDefaultTimeout(4500);
        const parent='00 学习',child=parent+'/课程', other='01 文档', grandson=child+'/'+ '超过正常长度的文件夹名称'.repeat(4);
        const folders=[parent,child,grandson,other,...Array.from({length:43},(_,i)=>'目录 '+(i+10))]
          .map(path=>({path,fileCount:0}));
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{folders}}));
        await page.route('**/api/manage/list?*',r=>{
          const folder=new URL(r.request().url()).searchParams.get('folder')||'';
          return r.fulfill({json:{keys:[{name:'report.pdf',metadata:{fileName:'课程讲义.pdf',folderPath:folder,storageType:'r2'}}],after:null}});
        });
        await page.goto(origin+'/?view=files&folder='+encodeURIComponent(child));
        const trigger=page.locator('.nf-tree button.nf-nav-item');
        await trigger.and(page.locator(':enabled')).waitFor();
        const url=page.url(), listReads=()=>page.evaluate(()=>performance.getEntriesByType('resource').filter(x=>x.name.includes('/api/manage/list?')).length);
        await page.locator('.nf-sheet[aria-busy=false]').waitFor();
        const before=await listReads(), y=await page.locator('.nf-sheet').evaluate(el=>el.getBoundingClientRect().top);
        await trigger.click();
        const panel=page.getByRole('navigation',{name:'切换目录'});
        await panel.waitFor();
        assert.equal(await trigger.getAttribute('aria-controls'),'nf-folder-switcher');
        assert.equal(await panel.locator('[aria-current=location]').count(),1);
        await panel.getByRole('button',{name:'课程',exact:true}).waitFor();
        assert.equal(await panel.getByRole('button',{name:'课程',exact:true}).getAttribute('aria-current'),'location');
        const toggle=panel.getByRole('button',{name:'展开 '+child,exact:true});
        assert.ok((await toggle.boundingBox()).width>=44);
        assert.ok((await panel.getByRole('button',{name:'课程',exact:true}).boundingBox()).height>=44);
        await toggle.click();
        const leaf=panel.locator('.nf-folder-destination').filter({hasText:'超过正常长度'});
        await leaf.waitFor();
        assert.equal(page.url(),url);
        assert.equal(await listReads(),before,'expanding a branch is local');
        assert.equal(await page.locator('.nf-sheet').evaluate(el=>el.getBoundingClientRect().top),y);
        assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth));
        assert.ok(await leaf.evaluate(el=>{const text=el.querySelector('.nf-switcher-name');return text.scrollWidth>text.clientWidth;}));
        await panel.getByRole('button',{name:'收起 '+child,exact:true}).click();
        await leaf.waitFor({state:'detached'});
        await panel.getByRole('button',{name:'显示更多目录',exact:true}).click();
        assert.equal(await panel.locator('.nf-tree-row').count(),46);
        await panel.getByRole('button',{name:'课程',exact:true}).focus();
        await page.keyboard.press('Escape');
        await panel.waitFor({state:'hidden'});
        assert.ok(await trigger.evaluate(el=>document.activeElement===el));
        await trigger.click();
        await panel.getByRole('button',{name:other,exact:true}).click();
        await page.waitForURL(u=>u.searchParams.get('folder')===other);
        await panel.waitFor({state:'hidden'});
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: directory switcher keyboard expansion focuses the first newly visible folder',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,motion] of [[390,'no-preference'],[1440,'reduce']])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light'});
      try {
        await page.emulateMedia({reducedMotion:motion});
        page.setDefaultTimeout(5000);
        const name=i=>'目录 '+String(i).padStart(3,'0');
        const folders=Array.from({length:85},(_,i)=>({path:name(i+1),fileCount:0}));
        await page.route('**/api/manage/folders',r=>r.fulfill({json:{folders}}));
        const reads=[];
        await page.route('**/api/manage/list?*',r=>{
          reads.push(new URL(r.request().url()).searchParams.get('folder'));
          return r.fulfill({json:{keys:[],after:null}});
        });
        await page.goto(origin+'/?view=files');
        const trigger=page.locator('.nf-tree button.nf-nav-item');
        await trigger.and(page.locator(':enabled')).waitFor();
        await page.locator('.nf-sheet[aria-busy=false]').waitFor();
        await trigger.press('Enter');
        const panel=page.getByRole('navigation',{name:'切换目录'});
        await panel.waitFor();
        const before=reads.slice(),url=page.url(),more=panel.getByRole('button',{name:'显示更多目录',exact:true});
        assert.equal(await panel.locator('.nf-tree-row').count(),40);
        for(const i of [41,81]){
          await more.press('Enter');
          const first=panel.getByRole('button',{name:name(i),exact:true});
          await first.waitFor();
          assert.ok(await first.evaluate(el=>el===document.activeElement),
            'the first revealed folder owns focus, including when the paging button disappears');
          // The row's max-height enters from zero when motion is enabled.
          // Verify scroll visibility once its real row transition has settled.
          await panel.locator('.nf-tree-row:not(.nf-branch-enter-active):not(.nf-branch-enter-from)')
            .filter({has:page.getByRole('button',{name:name(i),exact:true})}).waitFor();
          assert.ok(await first.evaluate(el=>{
            const row=el.getBoundingClientRect(),list=el.closest('.nf-tree-items').getBoundingClientRect();
            return el===document.activeElement&&row.top>=list.top-1&&row.bottom<=list.bottom+1;
          }),'the focused folder remains visible within the settled scroll window');
          await page.keyboard.press('Tab');
          assert.ok(await panel.getByRole('button',{name:name(i+1),exact:true}).evaluate(el=>el===document.activeElement),
            'Tab proceeds through the newly revealed folders');
          await page.keyboard.press('Shift+Tab');
        }
        await more.waitFor({state:'detached'});
        assert.equal(await panel.locator('.nf-tree-row').count(),85);
        assert.equal(page.url(),url,'expanding the visible slice must not navigate');
        assert.deepEqual(reads,before,'expanding the visible slice must not read files');
        await page.keyboard.press('Escape');
        await panel.waitFor({state:'hidden'});
        assert.ok(await trigger.evaluate(el=>el===document.activeElement));
        await trigger.press('Enter');
        await panel.waitFor();
        await panel.getByRole('button',{name:name(81),exact:true}).press('Enter');
        await page.waitForURL(u=>u.searchParams.get('folder')===name(81));
        await panel.waitFor({state:'hidden'});
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: Files keyboard reveal resumes at the first newly visible entry',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,mode] of [[390,'list'],[1440,'grid']])await t.test(width+' '+mode,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width<960});
      try {
        await page.addInitScript(view=>localStorage.setItem('adminViewMode',view),mode);
        await page.emulateMedia({reducedMotion:width<960?'no-preference':'reduce'});
        page.setDefaultTimeout(5000);
        const folderName=i=>'目录 '+String(i).padStart(3,'0');
        const fileName=i=>'file-'+String(i).padStart(3,'0')+'.txt';
        const folders=Array.from({length:45},(_,i)=>({path:folderName(i+1),fileCount:0}));
        const keys=Array.from({length:40},(_,i)=>({name:fileName(i+1),metadata:{
          fileName:fileName(i+1),folderPath:'',storageType:'r2',TimeStamp:1000-i,fileSize:12,mimeType:'text/plain'}}));
        const reads=[];
        await page.route('**/api/manage/folders',r=>{reads.push('folders');return r.fulfill({json:{folders}});});
        await page.route('**/api/manage/list?*',r=>{reads.push('list');return r.fulfill({json:{keys,after:null}});});
        await page.goto(origin+'/?view=files');
        const rows=page.locator('.nf-content:not([inert]) .nf-list > .nf-entry:not([inert])');
        const more=page.getByRole('button',{name:'显示更多条目',exact:true});
        await rows.nth(39).waitFor();await page.locator('.nf-sheet[aria-busy=false]').waitFor();
        assert.equal(await rows.count(),40);
        const before=reads.slice(),url=page.url();
        for(const [index,name,count] of [[40,folderName(41),80],[80,fileName(36),85]]){
          await more.press(index===40?'Enter':'Space');
          const first=rows.nth(index).locator('.nf-main');
          await first.waitFor();
          assert.match(await first.innerText(),new RegExp(name));
          assert.ok(await first.evaluate(el=>el===document.activeElement),
            'the newly revealed row owns keyboard focus, including when the paging button disappears');
          assert.equal(await rows.count(),count);
          assert.ok(await first.evaluate(el=>{const r=el.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight;}),
            'focus scrolls the keyboard destination into view');
        }
        await more.waitFor({state:'detached'});
        assert.deepEqual(reads,before,'revealing already loaded entries must not fetch');
        assert.equal(page.url(),url,'revealing entries must not navigate');
        // Pointer/touch reveal retains the existing behavior, without moving
        // focus as if the user activated the paging button from a keyboard.
        await page.reload();
        await rows.nth(39).waitFor();await page.locator('.nf-sheet[aria-busy=false]').waitFor();
        const pointerBefore=reads.slice();
        if(width<960)await more.tap();else await more.click();
        const newlyVisible=rows.nth(40).locator('.nf-main');
        await newlyVisible.waitFor();
        assert.equal(await newlyVisible.evaluate(el=>el===document.activeElement),false);
        assert.equal(await rows.count(),80);assert.equal(page.url(),url);assert.deepEqual(reads,pointerBefore);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: settings return has a full mobile touch target', {skip:!enabled,timeout:40_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme] of [[320,'dark'],[390,'light'],[800,'light'],[1440,'light']]){
      const hasTouch=width<960;
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch});
      try {
        page.setDefaultTimeout(5000);
        await page.goto(origin+'/?view=settings');
        const pane=page.locator('.native-settings'),device=pane.getByRole('link',{name:/本机偏好/});
        await device.waitFor();
        if(hasTouch)await device.tap();else await device.click();
        const back=pane.getByRole('link',{name:'‹ 全部设置',exact:true});
        await back.waitFor();
        const geometry=await back.evaluate(el=>{
          const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
          return {width:r.width,height:r.height,x,y,
            hits:[-20,0,20].map(d=>document.elementFromPoint(x,y+d)?.closest('.ns-back')===el),
            overflow:document.documentElement.scrollWidth>innerWidth+1};
        });
        assert.equal(geometry.overflow,false);
        if(hasTouch){
          assert.ok(geometry.width>=44&&geometry.height>=44,JSON.stringify(geometry));
          assert.deepEqual(geometry.hits,[true,true,true]);
          await page.touchscreen.tap(geometry.x,geometry.y+20);
        }else await back.click();
        await device.waitFor();
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: device theme switches immediately and survives reload',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  const observedNodeHints=[];
  try {
    for(const width of [390,1440]){
      const hasTouch=width===390;
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light',seedTheme:false,hasTouch});
      try {
        page.setDefaultTimeout(4000);
        await page.goto(origin+'/?view=settings');
        await page.getByRole('link',{name:/本机偏好/}).click();
        const trigger=page.locator('.ns-choice').filter({has:page.locator('#ns-theme')}).locator('.kv-choice-trigger');
        const nodeSelector='.ns-choice:has(#ns-default-node) .kv-choice-trigger';
        const nodeTrigger=page.locator(nodeSelector),nodeHelp=page.locator('label[for="ns-default-node"] small');
        await nodeTrigger.waitFor();await nodeHelp.waitFor();
        const cdp=await ctx.newCDPSession(page);await cdp.send('Accessibility.enable');
        const nodeHint=async()=>{
          await nodeTrigger.waitFor();await nodeHelp.waitFor();
          const {root}=await cdp.send('DOM.getDocument');
          const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:nodeSelector});
          assert.ok(nodeId);
          const {nodes}=await cdp.send('Accessibility.getPartialAXTree',{nodeId,fetchRelatives:false});
          return {text:(await nodeHelp.innerText()).trim(),selectRef:await page.locator('#ns-default-node').getAttribute('aria-describedby'),
            triggerRef:await nodeTrigger.getAttribute('aria-describedby'),helpId:await nodeHelp.getAttribute('id'),
            name:nodes[0]?.name?.value??null,description:nodes[0]?.description?.value??null};
        };
        const initialNodeHint=await nodeHint();
        const choices=page.getByRole('radiogroup',{name:'外观主题',exact:true});
        const card=page.locator('.ns-options');
        const color=()=>card.evaluate(el=>getComputedStyle(el).backgroundColor);
        const light=await color();
        async function choose(label,mode){
          const option=choices.getByText(label,{exact:true});
          if(hasTouch){await trigger.tap();await option.tap();}
          else {await trigger.click();await option.click();}
          await choices.waitFor({state:'hidden'});
          await page.waitForFunction(mode=>document.documentElement.dataset.theme===mode,mode);
          assert.equal(await page.evaluate(()=>localStorage.getItem('theme')),mode);
          assert.equal(await trigger.getAttribute('aria-label'),'外观主题：'+label);
        }
        await choose('深色','dark');
        const capsule=page.locator('.toast-stack[aria-live=polite] .toast.success');
        assert.equal(await capsule.innerText(),'外观偏好已保存到本机');
        assert.equal(await page.locator('.ns-note').count(),0,'confirmed preferences use no duplicate inline notice');
        await page.waitForFunction(light=>getComputedStyle(document.querySelector('.ns-options')).backgroundColor!==light,light);
        await choose('浅色','light');
        await page.waitForFunction(light=>getComputedStyle(document.querySelector('.ns-options')).backgroundColor===light,light);
        await choose('深色','dark');
        await page.reload();
        await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
        await trigger.waitFor();
        assert.equal(await trigger.getAttribute('aria-label'),'外观主题：深色');
        await trigger.press('ArrowDown');
        await choices.getByRole('radio',{name:'深色',exact:true}).press('Home');
        await choices.getByRole('radio',{name:'浅色',exact:true}).press('Enter');
        await choices.waitFor({state:'hidden'});
        assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
        assert.ok(await trigger.evaluate(el=>document.activeElement===el));
        assert.deepEqual(errors,[]);
        const restoredNodeHint=await nodeHint();
        console.log('ordinary device preference hint:',width,JSON.stringify([initialNodeHint,restoredNodeHint]));
        observedNodeHints.push(initialNodeHint,restoredNodeHint);
      } finally {await ctx.close();}
    }
    assert.equal(observedNodeHints.length,4);
    for(const hint of observedNodeHints){
      assert.ok(hint.text&&hint.name?.startsWith('首选上传节点：'));
      assert.deepEqual([hint.selectRef,hint.triggerRef,hint.helpId,hint.description],
        ['ns-default-node-help','ns-default-node-help','ns-default-node-help',hint.text],
        'the visible local preference explanation must be the accessible description');
    }
  } finally {await browser.close();}
});

test('browser: an open theme picker reflects another tab without moving focus',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  try {
    const ctx=await browser.newContext({viewport:{width:390,height:844},colorScheme:'light',reducedMotion:'reduce'});
    try {
      const a=await pageFixture(browser,{context:ctx,seedTheme:false}),b=await pageFixture(browser,{context:ctx,seedTheme:false});
      const address=origin+'/?view=settings&group=device';
      await a.page.goto(address);await b.page.goto(address);
      const trigger=page=>page.locator('.ns-choice').filter({has:page.locator('#ns-theme')}).locator('.kv-choice-trigger');
      const at=trigger(a.page),bt=trigger(b.page);
      await at.waitFor();await bt.waitFor();
      assert.equal(await at.getAttribute('aria-label'),'外观主题：浅色');
      assert.equal(await bt.getAttribute('aria-label'),'外观主题：浅色');
      assert.equal(await b.page.evaluate(()=>typeof window.ThemeManager?.setTheme),'function');
      await a.page.bringToFront();
      const writes=[];
      for(const {page} of [a,b])page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.method()+' '+new URL(r.url()).pathname);});
      // Observe unexpected writes only in A; B is the explicit preference producer.
      await a.page.evaluate(()=>{
        const facts={writes:0,changes:0};window.themePickerFacts=facts;
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(key,value){if(this===localStorage&&key==='theme')facts.writes++;return original.call(this,key,value);};
        document.getElementById('ns-theme').addEventListener('change',()=>facts.changes++);
      });
      await at.press('ArrowDown');
      const panel=a.page.locator('.kv-choice-panel[aria-label="外观主题"]');
      await panel.waitFor();
      const light=panel.getByRole('radio',{name:'浅色',exact:true}),dark=panel.getByRole('radio',{name:'深色',exact:true});
      assert.equal(await panel.getAttribute('role'),'radiogroup');
      assert.equal(await panel.evaluate(el=>el.matches(':popover-open')),true);
      assert.equal(await light.isChecked(),true);assert.equal(await dark.isChecked(),false);
      assert.ok(await light.evaluate(el=>el===document.activeElement),'keyboard opening actually focused the old selected radio');
      // Normal local-only preference change from the second synthetic page; no tab switch.
      assert.equal(await b.page.evaluate(()=>window.ThemeManager.setTheme('dark')),'dark');
      await a.page.waitForFunction(()=>document.documentElement.dataset.theme==='dark'&&
        document.querySelector('.ns-choice:has(#ns-theme) .kv-choice-trigger')?.getAttribute('aria-label')==='外观主题：深色');
      assert.equal(await a.page.locator('#ns-theme').inputValue(),'dark');
      assert.equal(await a.page.evaluate(()=>localStorage.getItem('theme')),'dark');
      assert.equal(await panel.evaluate(el=>el.matches(':popover-open')),true,'normal cross-tab preference event must leave an open chooser in place');
      const observed={light:await light.isChecked(),dark:await dark.isChecked(),focus:await light.evaluate(el=>el===document.activeElement)};
      console.log('ordinary theme picker cross-tab state:',JSON.stringify(observed));
      assert.equal(observed.focus,true,'the original focus remains, independent of the selected value');
      assert.deepEqual(await a.page.evaluate(()=>window.themePickerFacts),{writes:0,changes:0});
      assert.deepEqual(writes,[]);assert.deepEqual([...a.errors,...b.errors],[]);
      assert.deepEqual(observed,{light:false,dark:true,focus:true},'the still-open radio group must show the actual current theme');
      await a.page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      assert.ok(await at.evaluate(el=>el===document.activeElement));
    }finally{await ctx.close();}
  }finally{await browser.close();}
});

test('browser: local appearance switch reflects the saved value when device storage cannot write',
  {skip:!enabled,timeout:20_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(()=>localStorage.setItem('liveEngine','1'));
        await page.goto(origin+'/?view=settings');
        await page.getByRole('link',{name:/本机偏好/}).click();
        const input=page.getByRole('switch',{name:'界面动效',exact:true});
        await input.waitFor();
        const read=()=>page.evaluate(()=>({saved:localStorage.getItem('liveEngine'),low:document.documentElement.dataset.perf==='low'}));
        assert.equal(await input.isChecked(),true);
        assert.deepEqual(await read(),{saved:'1',low:false});
        await page.evaluate(()=>{
          const set=Storage.prototype.setItem;
          Storage.prototype.setItem=function(key,value){
            if(this===localStorage && key==='liveEngine')throw new DOMException('No space for device preference','QuotaExceededError');
            return set.call(this,key,value);
          };
          window.restorePreferenceWrite=()=>{Storage.prototype.setItem=set;};
        });
        const toggle=async()=>{if(width===390)await page.locator('label[for=ns-live]').click();else await input.press('Space');};
        await toggle();
        await page.getByText('本机未能保存此偏好。',{exact:true}).waitFor();
        assert.deepEqual(await read(),{saved:'1',low:false});
        assert.equal(await input.isChecked(),true,'the visible switch must retain the unchanged preference');
        await page.evaluate(()=>window.restorePreferenceWrite());
        await toggle();
        await page.waitForFunction(()=>localStorage.getItem('liveEngine')==='0');
        assert.equal(await input.isChecked(),false);
        assert.deepEqual(await read(),{saved:'0',low:true});
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: local motion preference retains a visible keyboard focus ring in forced colors',
  {skip:!enabled,timeout:25_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,scheme] of [[390,'dark'],[1440,'light']])await t.test(width+' '+scheme,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:scheme});
      try {
        await page.emulateMedia({forcedColors:'active',colorScheme:scheme,reducedMotion:'reduce'});
        page.setDefaultTimeout(4500);
        const writes=[];
        page.on('request',r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
        await page.goto(origin+'/?view=settings');
        await page.getByRole('link',{name:/本机偏好/}).click();
        const input=page.getByRole('switch',{name:'界面动效',exact:true}),row=page.locator('label[for=ns-live]');
        await input.waitFor();
        await row.scrollIntoViewIfNeeded();
        await page.mouse.move(0,0);
        await input.focus();
        await page.keyboard.press('Shift+Tab');
        const appearance=()=>input.evaluate(el=>{
          const style=getComputedStyle(el.nextElementSibling);
          return {focused:el===document.activeElement,focusVisible:el.matches(':focus-visible'),
            ring:style.outlineStyle,width:parseFloat(style.outlineWidth)};
        });
        assert.equal(await page.evaluate(()=>matchMedia('(forced-colors: active)').matches),true);
        const before=await appearance(),beforePixels=await row.screenshot({animations:'disabled'});
        await page.keyboard.press('Tab');
        const after=await appearance(),afterPixels=await row.screenshot({animations:'disabled'});
        assert.equal(before.focused,false);
        assert.equal(after.focused,true);
        assert.equal(after.focusVisible,true);
        assert.equal(before.ring,'none');
        assert.equal(after.ring,'solid');
        assert.ok(after.width>=2);
        assert.ok(!beforePixels.equals(afterPixels),'the visible row must distinguish keyboard focus');
        const checked=await input.isChecked();
        await page.keyboard.press('Space');
        assert.equal(await input.isChecked(),!checked);
        assert.equal(await page.evaluate(()=>localStorage.getItem('liveEngine')),checked?'0':'1');
        await page.keyboard.press('Space');
        assert.equal(await input.isChecked(),checked);
        assert.deepEqual(writes,[],'local appearance preferences must not write site settings');
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

async function assertVisibleUploadDetail(card,width,controlCount){
  const live=await card.locator('.ntx-card__foot>.kv-transfer-card__detail').evaluate((el,expectedControls)=>{
    const bounds=el.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(el);
    const textRects=[...range.getClientRects()],cardBounds=el.closest('.kv-transfer-card').getBoundingClientRect();
    const actions=[...el.nextElementSibling.querySelectorAll('button')].map(b=>b.getBoundingClientRect());
    const within=(rect,box)=>rect.left>=box.left-1&&rect.right<=box.right+1&&rect.top>=box.top-1&&rect.bottom<=box.bottom+1;
    const style=getComputedStyle(el);
    return {width:innerWidth,visible:el.clientWidth,scroll:el.scrollWidth,text:el.textContent,lines:textRects.length,whiteSpace:style.whiteSpace,textOverflow:style.textOverflow,
      allTextVisible:textRects.length>0&&textRects.every(rect=>within(rect,bounds)),
      controlsClear:actions.length===expectedControls&&actions.every(b=>b.width>0&&b.height>0&&within(b,cardBounds)&&textRects.every(r=>r.right<=b.left+1)),
      controls:actions.map(b=>[b.width,b.height])};
  },controlCount);
  console.log('live upload detail:',JSON.stringify(live));
  assert.ok(live.visible>=live.scroll && live.allTextVisible,'live speed and remaining-time text must not be visually clipped at '+width+'px');
  assert.ok(live.controlsClear,'live detail and the existing controls must not overlap or escape the card');
  if(width>=960)assert.deepEqual([live.whiteSpace,live.textOverflow],['nowrap','ellipsis'],'preserve the existing desktop layout');
}

test('browser: file upload queue shows sent bytes, speed and ETA before the receipt',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:360,theme:'light'});
    page.setDefaultTimeout(5000);
    const size=64*1024,fileName='upload.bin';
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'r2',label:'R2',maxBytes:size,directThreshold:size,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/direct',r=>r.fulfill({json:[{src:'/file/upload',fileName,size}]}));
    await page.goto(origin+'/?view=transfers');
    await page.evaluate(()=>{
      const send=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send=function(body){
        if(!(body instanceof FormData) || !body.has('file'))return send.call(this,body);
        window.finishUpload=()=>send.call(this,body);
        setTimeout(()=>this.upload.dispatchEvent(new ProgressEvent('progress',
          {lengthComputable:true,loaded:1,total:4})),450);
      };
    });
    const choosing=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择文件',exact:true}).click();
    await (await choosing).setFiles({name:fileName,mimeType:'application/octet-stream',buffer:Buffer.alloc(size)});
    const card=page.locator('.kv-transfer-card').filter({hasText:fileName});
    await card.getByText(/剩余约/).waitFor();
    assert.match(await card.innerText(),/25%.*已发送 16\.0 KiB \/ 64\.0 KiB.*KiB\/s.*剩余约/s);
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:800});
      assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
      await assertVisibleUploadDetail(card,width,1);
    }
    await page.evaluate(()=>window.finishUpload());
    await card.getByText('上传完成',{exact:true}).waitFor();
    assert.equal(await card.getByRole('progressbar').getAttribute('value'),'100');
    assert.equal(await card.locator('.ntx-card__detail--live').count(),0,'live text styling ends at the confirmed receipt');
    assert.doesNotMatch(await card.innerText(),/KiB\/s|剩余约/);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: download queue shows live speed and ETA only while receiving bytes',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors}=await pageFixture(browser,{width:360,theme:'light'});
    page.setDefaultTimeout(5000);
    await page.goto(origin+'/?view=transfers');
    await page.locator('[data-native-transfer-view] #ntx-tab-queue').waitFor();
    await page.evaluate(()=>{
      const scheduler=window.KVaultDownloadEngine.createScheduler({
        prepareResumableDownload:async url=>({url,writable:null}),
        downloadResumable:(_url,{onProgress})=>{
          const sample={loaded:8*1024**2,total:32*1024**2,percent:25,speedBps:2*1024**2,etaSeconds:12};
          window.reportDownload=patch=>onProgress({...sample,status:'downloading',...patch});
          return {promise:new Promise(()=>{}),pause:()=>window.reportDownload({status:'paused'})};
        },
      });
      scheduler.scheduleDownload({url:'/file/fixture.bin',fileName:'Courtyard (1).blend',telegram:true,
        source:'admin',quiet:true,allowStart:()=>true,observeNativeAdmin:()=>true});
    });
    const card=page.getByRole('list',{name:'下载与其他传输'}).getByRole('listitem');
    const bar=card.getByRole('progressbar');
    await bar.waitFor();
    await page.evaluate(()=>window.reportDownload({}));
    await page.waitForFunction(()=>document.querySelector('.ntx-compact progress')?.value===25);
    assert.match(await card.innerText(),/已下载 8.0 MiB \/ 32.0 MiB.*25%.*2.0 MiB\/s.*剩余约 12 秒/s);
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:800});
      assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
    }
    // Rounding to tenths of a GiB and whole percentages used to hide an
    // entire 18 MiB boundary even while the engine reported fresh bytes.
    await page.setViewportSize({width:320,height:800});
    await page.evaluate(()=>window.reportDownload({total:2*1024**3,loaded:1025*1024**2,percent:50}));
    await card.getByText('已下载 1.001 GiB / 2.000 GiB',{exact:true}).waitFor();
    assert.equal(await bar.evaluate(el=>el.value),50.04);
    await page.evaluate(()=>window.reportDownload({total:2*1024**3,loaded:1026*1024**2,percent:50}));
    await card.getByText('已下载 1.002 GiB / 2.000 GiB',{exact:true}).waitFor();
    assert.equal(await bar.evaluate(el=>el.value),50.09);
    assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
    await card.getByRole('button',{name:'暂停'}).click();
    await card.getByText('已暂停',{exact:true}).waitFor();
    assert.doesNotMatch(await card.innerText(),/MiB\/s|剩余约/);
    await page.evaluate(()=>window.reportDownload({total:0,loaded:9*1024**2}));
    await card.getByText('已下载 9.0 MiB',{exact:true}).waitFor();
    assert.equal(await bar.getAttribute('value'),null);
    assert.match(await card.innerText(),/2.0 MiB\/s/);
    assert.doesNotMatch(await card.innerText(),/剩余约|%/);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: Telegram file rate waits for a new progress sample after channel cooldown',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light'});
  try {
    page.setDefaultTimeout(5000);
    await page.clock.install();
    const partSize=1024**2,size=2*partSize,id='a'.repeat(32);
    const parts=[],permits=[],completes=[];
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'telegram',label:'Telegram',maxBytes:4*size,directThreshold:partSize,supportsChunkUpload:true},{
        id:'r2',label:'R2',maxBytes:size,directThreshold:size,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/init',r=>r.fulfill({json:{
      uploadId:id,storageMode:'telegram',chunkSize:partSize,totalChunks:2,resumed:false}}));
    await page.route('**/api/manage/upload/prepare',r=>{
      const {chunkIndex}=r.request().postDataJSON();
      const wait=chunkIndex===1&&!permits.includes(1);
      permits.push(chunkIndex);
      return r.fulfill({json:wait?{state:'wait',reason:'cooldown',retryAfterMs:6000}:
        {state:'send',ticket:'fixture-'+chunkIndex,validForMs:15000}});
    });
    await page.route('**/api/manage/upload/chunk?*',r=>{
      const index=Number(new URL(r.request().url()).searchParams.get('chunkIndex'));
      parts.push(index);
      return r.fulfill({json:{success:true,partNumber:index+1,etag:'part-'+index,chunkIndex:index,size:partSize,
        sha256:r.request().headers()['x-chunk-sha256']}});
    });
    const direct=[];
    await page.route('**/api/manage/upload/direct',r=>{
      direct.push(r.request().method());return r.fulfill({json:[{src:'/file/unrelated',fileName:'unrelated.bin',size:65536}]});
    });
    await page.route('**/api/manage/upload/complete',r=>{
      completes.push(r.request().postDataJSON());return r.fulfill({json:{src:'/file/paced',fileName:'paced.bin',size}});
    });
    await page.goto(origin+'/?view=transfers');
    await page.evaluate(()=>{
      window.partSends={};
      const open=XMLHttpRequest.prototype.open,send=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open=function(method,url,...args){
        const target=new URL(url,location.href);
        this.fixturePart=target.pathname.endsWith('/upload/direct')?'direct':target.searchParams.get('chunkIndex');
        return open.call(this,method,url,...args);
      };
      XMLHttpRequest.prototype.send=function(body){
        if(this.fixturePart===null)return send.call(this,body);
        const bytes=this.fixturePart==='direct'?65536:body.size;
        window.partSends[this.fixturePart]={
          progress:()=>this.upload.dispatchEvent(new ProgressEvent('progress',{lengthComputable:true,loaded:bytes/2,total:bytes})),
          release:()=>send.call(this,body)
        };
      };
    });
    const chooser=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择文件',exact:true}).click();
    await (await chooser).setFiles({name:'paced.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(size)});
    const card=page.locator('.kv-transfer-card').filter({hasText:'paced.bin'});
    const detail=card.locator('.ntx-card__foot>.kv-transfer-card__detail');
    async function sample(index,where=detail){
      await page.waitForFunction(i=>window.partSends[i],index);
      await page.clock.fastForward(500);
      await page.evaluate(i=>window.partSends[i].progress(),index);
      await where.getByText(/iB\/s.*剩余约/).waitFor();
    }
    await sample(0);
    // A different provider can send while the Telegram file awaits its channel.
    await page.locator('.ntx-options summary').filter({hasText:'传输选项'}).click();
    await page.locator('#ntx-node').selectOption('r2',{force:true});
    const anotherChoice=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择文件',exact:true}).click();
    await (await anotherChoice).setFiles({name:'unrelated.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(65536)});
    const otherCard=page.locator('.kv-transfer-card').filter({hasText:'unrelated.bin'});
    const otherDetail=otherCard.locator('.ntx-card__foot>.kv-transfer-card__detail');
    await sample('direct',otherDetail);
    const otherRate=await otherDetail.innerText();
    await page.evaluate(()=>window.partSends[0].release());
    await detail.getByText(/等待频道可用 .*已确认 1\/2 片/).waitFor();
    assert.match(await card.innerText(),/已发送 1\.0 MiB \/ 2\.0 MiB/);
    assert.doesNotMatch(await detail.innerText(),/iB\/s|剩余约/,'the previous part speed is not a current transfer rate during a wait');
    assert.deepEqual(parts,[0]);assert.deepEqual(completes,[]);
    assert.equal(await otherDetail.innerText(),otherRate,'the other task retains its own progress rate');
    await page.evaluate(()=>window.partSends.direct.release());
    await otherCard.getByText('上传完成',{exact:true}).first().waitFor();
    assert.deepEqual(direct,['POST']);
    await page.clock.fastForward(7000);
    await page.waitForFunction(()=>window.partSends[1]);
    assert.doesNotMatch(await detail.innerText(),/iB\/s|剩余约/,'wait for a new send sample');
    await sample(1);
    await page.evaluate(()=>window.partSends[1].release());
    await card.getByText('上传完成',{exact:true}).first().waitFor();
    assert.equal(await card.locator('progress').getAttribute('value'),'100');
    assert.deepEqual(parts,[0,1]);assert.deepEqual(permits,[0,1,1]);
    assert.equal(completes.length,1);
    assert.deepEqual(completes[0].parts.map(p=>p.partNumber),[1,2]);
    assert.deepEqual(errors,[]);
  }finally{await ctx.close();await browser.close();}
});

test('browser: late clipboard results cannot replace a newer URL transfer draft or cancel its probe',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:390});
  const release=Promise.withResolvers(),probing=Promise.withResolvers();
  try {
    page.setDefaultTimeout(5000);
    const writes=[];
    page.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
    await page.addInitScript(()=>{
      window.clipReads=[];
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        readText:()=>new Promise((resolve,reject)=>window.clipReads.push({resolve,reject}))
      }});
    });
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/url',async r=>{
      const body=r.request().postDataJSON();probing.resolve(body);
      await release.promise;
      await r.fulfill({json:{ok:true,size:3,storage:'r2',fileName:'manual.txt'}}).catch(()=>{});
    });
    await page.goto(origin+'/?view=transfers');
    const view=page.locator('[data-native-transfer-view]');
    const urlTab=view.getByRole('tab',{name:'URL 转存',exact:true});
    await urlTab.click();
    const draft=view.getByLabel('文件直链'),paste=view.getByRole('button',{name:'粘贴链接',exact:true});
    async function startPaste(index){
      await paste.click();
      await page.waitForFunction(i=>window.clipReads.length===i+1,index);
    }
    function finish(index,text,deny=false){
      return page.evaluate(async({index,text,deny})=>{
        const read=window.clipReads[index];
        if(deny)read.reject(new DOMException('fixture permission denied','NotAllowedError'));
        else read.resolve(text);
        await Promise.resolve();await window.Vue.nextTick();
      },{index,text,deny});
    }
    await startPaste(0);
    await finish(0,'https://cdn.test/first https://cdn.test/first https://cdn.test/second');
    assert.equal(await draft.inputValue(),'https://cdn.test/first\nhttps://cdn.test/second');
    await startPaste(1);await startPaste(2);
    await finish(2,'https://cdn.test/new');
    await finish(1,'https://cdn.test/obsolete');
    assert.equal(await draft.inputValue(),'https://cdn.test/new','an older clipboard result cannot replace a newer paste');
    await startPaste(3);
    await draft.fill('https://cdn.test/manual');
    await finish(3,'https://cdn.test/stale');
    assert.equal(await draft.inputValue(),'https://cdn.test/manual','manual typing supersedes a pending paste');
    await startPaste(4);
    await view.getByRole('button',{name:'预检链接',exact:true}).click();
    assert.equal((await probing.promise).url,'https://cdn.test/manual');
    await finish(4,'https://cdn.test/old-before-probe');
    assert.equal(await draft.inputValue(),'https://cdn.test/manual');
    await view.getByRole('button',{name:'预检中…',exact:true}).waitFor();
    release.resolve();
    await view.getByText(/可按单请求转存.*manual.txt/).waitFor();
    await startPaste(5);
    await view.getByRole('tab',{name:'队列',exact:true}).click();await urlTab.click();
    await finish(5,'https://cdn.test/stale-on-return');
    assert.equal(await draft.inputValue(),'https://cdn.test/manual');
    await startPaste(6);
    await page.locator(layout+' a[data-section="home"]').click();
    await page.locator(layout+' a[data-section="transfers"]').click();await urlTab.click();
    await finish(6,'https://cdn.test/stale-after-navigation');
    assert.equal(await draft.inputValue(),'https://cdn.test/manual');
    await startPaste(7);await draft.fill('https://cdn.test/later');
    await finish(7,'',true);
    const denial=view.getByText('未获剪贴板权限，请直接粘贴。',{exact:true});
    assert.equal(await denial.count(),0,'a stale read failure cannot replace current feedback');
    assert.equal(await draft.inputValue(),'https://cdn.test/later');
    await startPaste(8);await finish(8,'',true);
    await denial.waitFor();
    assert.equal(await draft.inputValue(),'https://cdn.test/later');
    assert.deepEqual(writes,['/api/manage/upload/url'],'only the explicit probe requests data');
    assert.equal(await view.locator('.kv-transfer-card').count(),0);
    assert.deepEqual(errors,[]);
  }finally{release.resolve();await ctx.close();await browser.close();}
});

test('browser: URL queue shows the live filename and confirmed parts before completion',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const release=Promise.withResolvers();
  try {
    const {page,errors}=await pageFixture(browser,{width:360,theme:'light'});
    page.setDefaultTimeout(5000);
    const fileName='旅行记录-2026-夏季-'+'long-name-'.repeat(4)+'01.mp4';
    const chunkSize=8*1024**2,size=2*chunkSize;
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'r2',label:'R2',maxBytes:size,directThreshold:65536,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/url',r=>r.fulfill({json:{ok:true,rangeChunked:true,
      storage:'r2',fileName,size,chunkSize,totalChunks:2,validator:'etag',acceptRanges:true}}));
    await page.route('**/api/manage/upload/init',r=>r.fulfill({json:{uploadId:'7'.repeat(32),parts:[]}}));
    await page.route('**/api/chunked-upload/url-chunk',async r=>{
      const {chunkIndex}=r.request().postDataJSON();
      if(chunkIndex)await release.promise;
      else await new Promise(resolve=>setTimeout(resolve,150)); // Allow one real speed sample.
      await r.fulfill({json:{success:true,partNumber:chunkIndex+1,etag:'e'+chunkIndex,size:chunkSize}});
    });
    await page.route('**/api/manage/upload/complete',r=>r.fulfill({json:{src:'/file/result',fileName,size}}));
    await page.goto(origin+'/?view=transfers');
    const view=page.locator('[data-native-transfer-view]');
    await view.getByRole('tab',{name:'URL 转存',exact:true}).click();
    await view.getByLabel('文件直链').fill('https://cdn.test/download?token=private');
    await view.getByRole('button',{name:'加入转存队列'}).click();
    const card=view.locator('.kv-transfer-card');
    const bar=card.getByRole('progressbar',{name:fileName+'传输进度'});
    await card.getByText(/分片 1\/2/).waitFor();
    assert.equal(await bar.getAttribute('value'),'50');
    assert.equal(await card.locator('.kv-transfer-card__name').innerText(),fileName);
    // The server-resolved live name, not the initial URL-task placeholder, drives the icon.
    const icon=card.locator('.ntx-card__icon');
    assert.equal(await icon.getAttribute('data-family'),'video');
    assert.equal(await icon.locator('i').getAttribute('class'),'kv-file-icon kv-file-icon--video');
    assert.equal(await card.locator('.kv-transfer-card__status').innerText(),'50%');
    assert.match(await card.innerText(),/已上传 8.0 MiB \/ 16.0 MiB/);
    assert.match(await card.innerText(),/iB\/s.*剩余约/s);
    assert.ok(await card.getByRole('button',{name:'暂停'}).isEnabled());
    assert.doesNotMatch(await card.innerText(),/连接中|private|cdn\.test/);
    for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:800});
      // Read both elements in one layout snapshot after the viewport resize.
      const geometry=await card.evaluate(el=>{
        const name=el.querySelector('.kv-transfer-card__name')?.getBoundingClientRect();
        const badge=el.querySelector('.kv-transfer-card__status')?.getBoundingClientRect();
        return {
          width:innerWidth,
          fits:el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth,
          sameLine:Boolean(name?.width && name.height && badge?.width && badge.height &&
            name.right<=badge.left && Math.abs(name.top-badge.top)<2),
        };
      });
      assert.deepEqual(geometry,{width,fits:true,sameLine:true});
      await assertVisibleUploadDetail(card,width,2);
    }
    release.resolve();
    await card.getByText('上传完成',{exact:true}).waitFor();
    assert.equal(await bar.getAttribute('value'),'100');
    assert.equal(await icon.getAttribute('data-family'),'video');
    assert.equal(await icon.locator('i').getAttribute('class'),'kv-file-icon kv-file-icon--video');
    assert.equal(await card.locator('.ntx-card__detail--live').count(),0,'live text styling ends at the confirmed receipt');
    assert.doesNotMatch(await card.innerText(),/MiB\/s|剩余约/);
    assert.deepEqual(errors,[]);
  } finally {release.resolve();await browser.close();}
});

test('browser: receipt check becomes available after its own cooldown without resending the upload',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,errors,requests}=await pageFixture(browser,{width:390});
    await page.clock.install();
    page.setDefaultTimeout(4000);
    const sessions={a:'a'.repeat(32),b:'b'.repeat(32)},checks={a:0,b:0},starts=[],completes=[];
    await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
      id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
    await page.route('**/api/manage/upload/url',r=>{
      const {url}=r.request().postDataJSON();
      return r.fulfill({json:{ok:true,rangeChunked:true,storage:'r2',fileName:new URL(url).pathname.slice(1),
        finalUrl:url,size:3,chunkSize:3,totalChunks:1,validator:'v1',acceptRanges:true}});
    });
    await page.route('**/api/manage/upload/init',r=>{
      const body=r.request().postDataJSON(),key=body.fileName,id=sessions[key];
      if(!body.resumeOnly){starts.push(id);return r.fulfill({json:{uploadId:id,parts:[{partNumber:1,etag:'e',size:3}]}});}
      assert.equal(body.uploadId,id);assert.equal(body.recoverCompleted,true);
      if(++checks[key]===1)return r.fulfill({status:429,headers:{'Retry-After':key==='a'?'20':'90'},json:{}});
      return r.fulfill({json:{completed:true,uploadId:id,result:{src:'/file/'+key,fileName:key,size:3}}});
    });
    await page.route('**/api/manage/upload/complete',r=>{
      completes.push(r.request().postDataJSON().uploadId);return r.fulfill({json:{unknown:true}});
    });
    await page.goto(origin+'/?view=transfers');
    const view=page.locator('[data-native-transfer-view]');
    await view.getByRole('tab',{name:'URL 转存',exact:true}).click();
    await view.getByLabel('文件直链').fill('https://cdn.test/a\nhttps://cdn.test/b');
    await view.getByRole('button',{name:'加入转存队列'}).click();
    const card=key=>view.locator('.kv-transfer-card').filter({has:page.getByText(key,{exact:true})});
    const inspect=key=>card(key).getByRole('button',{name:'向服务器核对原任务',exact:true});
    for(const key of ['a','b'])await inspect(key).waitFor();
    await page.clock.pauseAt(new Date(await page.evaluate(()=>Date.now()+2000)));
    for(const key of ['a','b']){
      await inspect(key).click();
      await card(key).getByText(/还没有核实原任务的完成回执/).waitFor();
    }
    await page.clock.fastForward(19999);
    assert.equal(await inspect('a').count(),0);assert.equal(await inspect('b').count(),0);
    await page.clock.fastForward(1001);
    await inspect('a').waitFor();assert.equal(await inspect('b').count(),0);
    assert.deepEqual(checks,{a:1,b:1},'expiration does not perform a lookup');
    await inspect('a').click();await card('a').getByText('上传完成',{exact:true}).first().waitFor();
    await view.getByRole('button',{name:/清理已结束/}).click();
    await view.getByRole('button',{name:'确认清理'}).click();await card('a').waitFor({state:'detached'});
    await page.locator(layout+' a[data-section="home"]').click();
    await page.clock.fastForward(75000);assert.deepEqual(checks,{a:2,b:1});
    await page.locator(layout+' a[data-section="transfers"]').click();await inspect('b').waitFor();
    assert.equal(await card('a').count(),0,'a cleared row does not reappear');
    assert.deepEqual(starts.sort(),Object.values(sessions));
    assert.deepEqual(completes.sort(),Object.values(sessions));
    assert.equal(requests.filter(p=>p.endsWith('/url-chunk')).length,0);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});

test('browser: desktop transfer surfaces align with the workspace without stretching URL fields',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,959,960,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        page.setDefaultTimeout(4000);
        await page.goto(origin+'/?view=transfers');
        const view=page.locator('[data-native-transfer-view]');
        const panel=view.getByRole('tabpanel');
        const viewWidth=async locator=>(await locator.boundingBox()).width;
        const equalWidth=async(a,b)=>assert.ok(Math.abs(await viewWidth(a)-await viewWidth(b))<2);
        await panel.locator('.ntx-drop').waitFor();
        if(width>=960)await equalWidth(panel,view);
        else if(width===959)assert.equal(await viewWidth(panel),832,'preserve the tablet width');
        else await equalWidth(panel,view);
        await equalWidth(panel.locator('.ntx-drop'),panel);
        await equalWidth(panel.locator('.ntx-empty'),panel);
        await view.getByRole('tab',{name:'URL 转存',exact:true}).click();
        const form=panel.locator('.ntx-url');
        const input=form.getByLabel('文件直链');
        await input.waitFor();
        await equalWidth(form,panel);
        if(width>=960) assert.ok(await viewWidth(input)<=42*16+1);
        if(width===390) assert.ok(await viewWidth(input)>await viewWidth(form)-40);
        await input.fill('https://example.invalid/test.bin');
        assert.ok(await view.getByRole('button',{name:'加入转存队列'}).isEnabled());
        await view.getByRole('tab',{name:'本机历史',exact:true}).click();
        await panel.locator('.ntx-history').waitFor();
        if(width>=960)await equalWidth(panel,view);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: desktop workbench keeps the same width when only the long view needs a scrollbar',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser({classicScrollbar:true});
  try {
    for(const width of [1100,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        await page.setViewportSize({width,height:900});
        page.setDefaultTimeout(4500);
        // Exercise a classic scrollbar even where the host browser uses overlays.
        await page.addInitScript(()=>{
          localStorage.setItem('adminViewMode','list');
          const style=document.createElement('style');
          style.textContent='html::-webkit-scrollbar { width: 17px }';
          document.addEventListener('DOMContentLoaded',()=>document.head.append(style),{once:true});
        });
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{
          keys:Array.from({length:24},(_,i)=>({name:'scrollbar-'+i+'.txt',
            metadata:{TimeStamp:1000-i,fileSize:42,folderPath:'',storageType:'r2'}})),after:null
        }}));
        await page.goto(origin+'/?view=settings');
        const nav=page.locator(layout);
        const snapshot=()=>page.evaluate(()=>{
          const root=document.documentElement,main=document.querySelector('.nv-main'),bar=document.querySelector('.nv-bar-inner');
          return {gutter:innerWidth-root.clientWidth,overflows:root.scrollHeight>innerHeight,
            horizontal:root.scrollWidth>root.clientWidth,
            rects:[main,bar,document.body].map(el=>{const r=el.getBoundingClientRect();return [r.left,r.width];})};
        });
        await page.locator('.ns-groups').waitFor();
        const short=await snapshot();
        assert.equal(short.overflows,false);
        await nav.getByRole('link',{name:'文件',exact:true}).click();
        await page.locator('.nf-entry[data-file-origin]').nth(13).waitFor();
        const long=await snapshot();
        assert.equal(long.overflows,true);
        assert.ok(long.gutter>0,'test uses a width-consuming scrollbar');
        assert.deepEqual(short.rects.slice(1),long.rects.slice(1),'header and document keep the same geometry');
        const center=([left,w])=>left+w/2;
        assert.equal(center(short.rects[0]),center(long.rects[0]),'the content center does not move');
        if(width===1100)assert.deepEqual(short.rects[0],long.rects[0]);
        // Very wide Files has an intentionally wider maximum than Settings.
        assert.equal(short.horizontal||long.horizontal,false);
        await nav.getByRole('link',{name:'设置',exact:true}).click();
        await page.locator('.ns-groups').waitFor();
        assert.deepEqual(await snapshot(),short);
        await page.setViewportSize({width:390,height:900});
        assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).scrollbarGutter),'auto');
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: failed transfers reveal the full reason without retrying the upload', {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  const fileName='note.txt', reason='上传失败：存储节点不接受此文件。错误编号 '+ 'X'.repeat(64);
  try {
    for(const [width,touch] of [[320,true],[390,true],[1440,false]]){
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:touch,theme:width===320?'dark':'light'});
      try {
        page.setDefaultTimeout(5000);
        await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
          id:'r2',label:'R2',maxBytes:65536,directThreshold:65536,supportsChunkUpload:true}]}}));
        let uploads=0;
        await page.route('**/api/manage/upload/direct',r=>++uploads===1
          ?r.fulfill({status:400,json:{error:reason,retryable:true}})
          :r.fulfill({json:[{src:'/file/'+fileName,fileName,size:1}]}));
        await page.goto(origin+'/?view=transfers');
        const view=page.locator('[data-native-transfer-view]'),picker=page.waitForEvent('filechooser');
        await view.getByRole('button',{name:'选择文件',exact:true}).click();
        await (await picker).setFiles({name:fileName,mimeType:'text/plain',buffer:Buffer.from('x')});
        const card=view.locator('li.ntx-card').filter({hasText:fileName});
        await card.getByText('失败',{exact:true}).waitFor();
        const retry=card.getByRole('button',{name:'重试',exact:true});
        const summary=card.locator('summary').filter({hasText:reason});
        assert.equal(await summary.count(),1,'failure reason has a disclosure');
        const details=card.locator('details'),full=details.locator('p');
        assert.equal(await full.isVisible(),false);
        const snippet=summary.locator('.kv-transfer-card__detail');
        assert.equal(await snippet.evaluate(el=>getComputedStyle(el).whiteSpace),'nowrap');
        if(touch){
          assert.ok(await snippet.evaluate(el=>el.scrollWidth>el.clientWidth),'fixture reproduces narrow clipping');
          for(const target of [summary,retry]){
            const box=await target.boundingBox();assert.ok(box.width>=44&&box.height>=44,'touch target');
          }
          await summary.tap();
        }else{
          assert.ok((await summary.boundingBox()).height<=26,'desktop failure keeps a compact footer');
          await summary.focus();await page.keyboard.press('Enter');
        }
        await full.waitFor();
        assert.equal(await full.textContent(),reason);
        assert.ok(await full.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1));
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.equal(uploads,1,'opening the reason must not repeat the upload');
        if(touch)await summary.tap();else await page.keyboard.press('Space');
        assert.equal(await full.isVisible(),false);
        await retry.click();
        await card.getByRole('link',{name:'打开文件',exact:true}).waitFor();
        assert.equal(uploads,2);
        assert.equal(await details.count(),0,'a successful retry clears the failure disclosure');
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: confirmed transfer actions share one surface and retain separate open and copy controls',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,touch,motion,low] of [[320,'dark',true,'reduce',false],[390,'light',true,'no-preference',false],[1440,'light',false,'no-preference',true]]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch:touch});
      const release=Promise.withResolvers();
      try {
        page.setDefaultTimeout(6000);
        await page.emulateMedia({reducedMotion:motion});
        if(low)await page.addInitScript(()=>localStorage.setItem('liveEngine','0'));
        await ctx.addInitScript(()=>{
          const clipboard={writeText:async value=>{window.copiedTransferFixture=value;}};
          Object.defineProperty(navigator,'clipboard',{value:clipboard});
        });
        await ctx.route('**/file/transfer-fixture.txt',r=>r.fulfill({contentType:'text/plain',body:'fixture'}));
        await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{
          id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
        const fileName='transfer-fixture.txt';
        const link='/file/'+fileName;
        let uploads=0;
        await page.route('**/api/manage/upload/direct',async r=>{
          uploads++;
          await release.promise;
          return r.fulfill({json:[{src:link,fileName,size:7}]});
        });
        await page.goto(origin+'/?view=transfers');
        const view=page.locator('[data-native-transfer-view]');
        await view.evaluate(el=>{
          window.queueEntries=0;
          el.addEventListener('transitionrun',e=>{
            if(e.target.matches('.ntx-list > .kv-transfer-card')&&e.propertyName==='translate')window.queueEntries++;
          });
        });
        const choosing=page.waitForEvent('filechooser');
        await view.getByRole('button',{name:'选择文件',exact:true}).click();
        await (await choosing).setFiles({name:fileName,mimeType:'text/plain',buffer:Buffer.from('fixture')});
        const card=view.locator('.kv-transfer-card').filter({hasText:fileName});
        const group=card.getByRole('group',{name:'文件操作'});
        await card.waitFor();
        assert.equal(await group.count(),0,'no receipt actions until upload is confirmed');
        const stack=page.locator('.toast-stack[aria-live=polite]');
        assert.equal(await stack.locator('.toast').count(),0,'selecting a file is not a success');
        release.resolve();
        const open=group.getByRole('link',{name:'打开文件',exact:true});
        const copy=group.getByRole('button',{name:'复制链接',exact:true});
        await open.waitFor();
        const receipt=stack.locator('.toast.success').filter({hasText:'上传成功'});
        await receipt.waitFor();
        const shape=await receipt.evaluate(el=>{
          const b=el.getBoundingClientRect(),css=getComputedStyle(el);
          const surface=document.body.getBoundingClientRect(),bar=document.querySelector('.nv-bar').getBoundingClientRect();
          return {inside:b.left>=0&&b.right<=surface.right&&b.top>=bar.bottom&&b.top<bar.bottom+40,
            centered:Math.abs(b.x+b.width/2-surface.x-surface.width/2)<1,
            pill:parseFloat(css.borderRadius)>=b.height/2&&(!css.cornerShape||['round','superellipse(1)'].includes(css.cornerShape)),
            animation:css.animationName,passive:css.pointerEvents==='none'};
        });
        assert.deepEqual(shape,{inside:true,centered:true,pill:true,animation:low||motion==='reduce'?'none':'toastCapsuleIn',passive:true});
        assert.equal(await open.getAttribute('target'),'_blank');
        assert.equal(await open.getAttribute('rel'),'noopener noreferrer');
        const boxes=await group.evaluate(el=>[...el.children].map(c=>{
          const b=c.getBoundingClientRect();
          return [b.left,b.right,b.top,b.width,b.height];
        }));
        assert.equal(boxes.length,2);
        assert.ok(boxes.every(([l,r,,,h])=>r-l>0&&h>0));
        assert.ok(boxes[0][1]<=boxes[1][0]);
        assert.equal(boxes[0][2],boxes[1][2]);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        if(touch)await copy.tap();
        else {
          await open.focus();
          await page.keyboard.press('Tab');
          assert.ok(await copy.evaluate(el=>document.activeElement===el&&el.matches(':focus-visible')));
          await page.keyboard.press('Enter');
        }
        assert.equal(await page.evaluate(()=>window.copiedTransferFixture),origin+link);
        await stack.locator('.toast.success').filter({hasText:'已复制链接'}).waitFor();
        assert.equal(await view.getByText('已复制链接',{exact:true}).count(),0,'avoid duplicate announcements');
        assert.equal(await stack.count(),1);
        assert.doesNotMatch(await stack.innerText(),/transfer-fixture|https:/);
        if(motion==='no-preference'&&!low){
          await stack.locator('.toast-row').last().waitFor({state:'detached'});
          assert.ok(await copy.evaluate(el=>el.isConnected),'dismissal does not replace the receipt');
        }
        const [opened]=await Promise.all([page.waitForEvent('popup'),touch?open.tap():open.press('Enter')]);
        await opened.waitForLoadState();
        assert.equal(new URL(opened.url()).pathname,link);
        assert.equal(uploads,1);
        assert.equal(await page.evaluate(()=>window.queueEntries),low||motion==='reduce'?0:1,
          'a new task enters once, receipt updates never replay the card');
        assert.deepEqual(errors,[]);
      } finally {release.resolve();await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: login stays put on auth service errors and redirects only after confirming the new session',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx}=await pageFixture(browser,{});
  try {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({width:1280,height:800});
    let checkMode='preview',loginMode='success',checks=0,posts=0;
    await page.route('**/api/auth/check',r=>{
      checks++;
      if(checkMode==='preview')return r.fulfill({status:403,json:{code:'PREVIEW_AUTH_NOT_CONFIGURED'}});
      if(checkMode==='unavailable')return r.fulfill({status:503,json:{code:'SESSION_UNAVAILABLE'}});
      return r.fulfill({json:{authenticated:checkMode==='admitted',authRequired:true}});
    });
    await page.route('**/api/auth/login',r=>{
      posts++;
      return loginMode==='unavailable'
        ?r.fulfill({status:503,json:{success:false,code:'SESSION_UNAVAILABLE'}})
        :r.fulfill({json:{success:true}});
    });
    const error=page.locator('#errorText'),button=page.locator('#loginBtn');
    const stay=()=>assert.equal(new URL(page.url()).pathname,'/login.html');
    await page.goto(origin+'/login.html?redirect=%2F%3Fview%3Dfiles');
    await error.getByText(/预览站点没有配置登录/).waitFor();
    stay();assert.equal(posts,0);
    await page.locator('#username').fill('session-fixture');
    await page.locator('#password').fill('test-only');
    loginMode='unavailable';await button.click();
    await error.getByText(/会话服务暂不可用/).waitFor();
    stay();assert.equal(posts,1);
    loginMode='success';checkMode='anonymous';await button.click();
    await error.getByText(/未建立会话/).waitFor();
    stay();assert.equal(posts,2);assert.equal(checks,2);
    checkMode='admitted';await button.click();
    await page.waitForURL(url=>url.pathname==='/'&&url.searchParams.get('view')==='files');
    assert.equal(posts,3);
  } finally {await ctx.close();await browser.close();}
});

test('browser: share edits resume only after a fresh matching list, without replaying secrets or writes',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,bundle] of [[320,false],[390,true],[1440,false]]){
      const original={...role.admin,viewerTag:'a'.repeat(64)};
      let identity=original, checks=0;
      const {page,ctx,errors}=await pageFixture(browser,{width,auth:()=>{checks++;return identity;},hasTouch:width<680,theme:bundle?'light':'dark'});
      const listGate=Promise.withResolvers();
      try {
        page.setDefaultTimeout(4000);
        const file={kvKey:'file.txt',fileName:'file.txt',shareSlug:'file',shareTitle:'原题',active:true};
        const group={slug:'album',title:'原题',fileCount:3,active:true};
        const writes=[];
        let rows=[bundle?group:file],reads=0;
        page.on('request',r=>{if(r.method()!=='GET')writes.push(r.method());});
        await page.route(bundle?'**/api/manage/share-bundles*':'**/api/manage/shares*',async r=>{
          if(++reads===2)await listGate.promise;
          return r.fulfill({json:{success:true,[bundle?'bundles':'shares']:rows}});
        });
        await page.goto(origin+'/?view=shares&tab='+(bundle?'bundles':'files'));
        const app=page.locator('.nshare'),edit=app.getByRole('button',{name:'编辑',exact:true});
        const title=app.getByLabel('分享标题',{exact:true}),password=app.locator('input[type=password]');
        const visibility=hidden=>setVisibility(page,hidden);
        await edit.click();
        await title.fill('未提交草稿');await password.fill('temporary-only');
        await app.getByLabel('说明',{exact:true}).fill('公开说明');
        await app.getByLabel(/^有效天数/).fill('3');
        if(!bundle)await app.getByLabel(/^短链名/).fill('not-restored');
        await visibility(true);
        await title.waitFor({state:'detached'});
        await visibility(false);
        assert.equal(await password.count(),0);
        assert.equal(checks,1);
        await app.locator('.ns-empty.is-loading').waitFor();
        assert.equal(await title.count(),0);
        listGate.resolve();
        await title.waitFor();
        assert.equal(await title.inputValue(),'未提交草稿');
        assert.equal(await app.getByLabel('说明',{exact:true}).inputValue(),'公开说明');
        assert.equal(await app.getByLabel(/^有效天数/).inputValue(),'');
        if(!bundle)assert.equal(await app.getByLabel(/^短链名/).inputValue(),'file');
        assert.equal(await password.inputValue(),'');
        assert.equal(await page.evaluate(()=>[localStorage,sessionStorage].some(store=>
          Object.keys(store).some(k=>/未提交草稿|temporary-only/.test(store.getItem(k))))),false);
        await app.getByRole('button',{name:'取消',exact:true}).click();
        await visibility(true);await visibility(false);await edit.waitFor();
        assert.equal(await title.count(),0);
        if(width<680){
          const more=app.getByRole('button',{name:'更多操作'});
          assert.equal(await app.getByRole('button',{name:'撤销分享'}).count(),0);
          await more.focus();await page.keyboard.press('Enter');
          await app.getByRole('button',{name:'查看分享二维码'}).waitFor();
          assert.equal(await app.getByRole('link',{name:'查看分享'}).getAttribute('target'),'_blank');
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
          assert.ok(await app.locator('.ns-compact .ns-iconbtn').evaluateAll(nodes=>
            nodes.length===6&&nodes.every(node=>node.offsetWidth>=44&&node.offsetHeight>=44&&node.scrollWidth<=node.clientWidth)));
          await page.keyboard.press('Tab');await page.keyboard.press('Escape');
          assert.equal(await more.getAttribute('aria-expanded'),'false');
          assert.ok(await more.evaluate(e=>e===document.activeElement));
        }
        if(width===320){
          await edit.click();await title.fill('不能恢复待确认的操作');
          await app.getByRole('button',{name:'核对并继续'}).click();
          const confirm=app.getByRole('button',{name:'确认：保存分享更改'});
          await confirm.waitFor();await visibility(true);await visibility(false);await edit.waitFor();
          assert.equal(await confirm.count(),0);assert.equal(await title.count(),0);
          await edit.click();await title.fill('不能覆盖远端变更');
          rows=[{...file,shareTitle:'已在别处更新'}];
          await visibility(true);await visibility(false);await edit.waitFor();
          assert.equal(await title.count(),0);
        }
        await edit.click();await title.fill('不要带到另一个目标');
        rows=[bundle?{...group,slug:'different'}:{...file,kvKey:'different.txt'}];
        await visibility(true);await visibility(false);await edit.waitFor();
        assert.equal(await title.count(),0);
        await edit.click();await title.fill('不要带到另一个会话');
        identity=width===390?role.admin:{...original,viewerTag:'b'.repeat(64)};
        await resumeFromHistory(page);await edit.waitFor();
        assert.equal(checks,2);
        assert.equal(await title.count(),0);
        assert.deepEqual(writes,[]);
        if(width===1440){
          let submitted;
          await page.route('**/api/manage/share/different.txt',r=>{
            submitted=r.request().postDataJSON();
            return r.fulfill({json:{success:true,action:'update',kvKey:'different.txt',active:true,shareSlug:'file',sharePath:'/s/file'}});
          });
          await edit.click();await title.fill('手动保存');await password.fill('not-saved');
          await visibility(true);await visibility(false);
          await title.waitFor();await app.getByRole('button',{name:'核对并继续'}).click();
          assert.deepEqual(writes,[]);
          await app.getByRole('button',{name:'确认：保存分享更改'}).click();
          await edit.waitFor();
          assert.deepEqual(submitted,{action:'update',title:'手动保存'});
          assert.equal(writes.length,1);
        }
        assert.deepEqual(errors,[]);
      }finally{listGate.resolve();await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: D1 onboarding and migration remain actionable without ordinary settings',
  {skip:!enabled,timeout:65_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [320,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light',hasTouch:width<960});
      const ordinary=Promise.withResolvers(),started=Promise.withResolvers();
      try {
        page.setDefaultTimeout(7000);
        const idle=(scanned=0,imported=0)=>({phase:'idle',canPause:false,scanned,imported,conflicts:{},locators:[],retryAfter:750,canConfigureLegacyWrite:false});
        const checking=(scanned=0,imported=0)=>({...idle(scanned,imported),phase:'checking',canPause:true});
        const ready={phase:'ready',readyAt:123456,cleanup:{phase:'idle',deleted:0,retained:0},canConfigureLegacyWrite:false};
        let phase=idle(),settingsReads=0;
        const operations=[];
        await page.route('**/api/manage/settings',async r=>{
          assert.equal(r.request().method(),'GET');settingsReads++;started.resolve();
          if(phase.phase==='ready')return r.fulfill({json:{success:true,hasKvBinding:true,hasD1Binding:true,storage:{source:'env',writeKvLegacy:false}}});
          await ordinary.promise;
          return r.fulfill({status:503,json:{success:false,code:'D1_UNAVAILABLE',error:'站点数据库暂不可用。'}});
        });
        await page.route('**/api/admin/d1-upgrade',r=>{
          if(r.request().method()==='POST'){
            const {action}=r.request().postDataJSON();operations.push(action);
            if(action==='start'&&phase.phase==='idle')phase=checking();
            else if(action==='pause'&&phase.phase==='checking')phase=idle(phase.scanned,phase.imported);
            else if(action==='continue'&&phase.phase==='checking')phase=operations.includes('pause')?ready:checking(20,4);
            else return r.fulfill({status:409,json:{phase:'unavailable'}});
          }
          return r.fulfill({json:phase});
        });
        await page.goto(origin+'/?view=settings&group=maintenance',{waitUntil:'domcontentloaded',timeout:12000});
        await started.promise;
        const maintenance=page.locator('.native-settings');
        const database=maintenance.getByRole('button',{name:'数据库维护',exact:true});
        // The ordinary settings response is deliberately unresolved. The
        // distinct authenticated maintenance endpoint must remain accessible.
        await database.waitFor({timeout:2500});
        await database.click();
        const panel=maintenance.locator('[data-settings-panel="database"]');
        await panel.getByRole('button',{name:'开始或重启迁移',exact:true}).waitFor({timeout:2500});
        assert.equal(settingsReads,1,'a non-configurable upgrade phase does not depend on the ordinary settings API');
        await panel.getByText(/首次安装也需.*所有站点的普通业务都必须等待接管完成/).waitFor();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(operations,[]);
        ordinary.resolve();
        const submit=async(name,next)=>{
          await panel.getByRole('button',{name,exact:true}).click();
          await panel.getByRole('button',{name:'确认操作',exact:true}).click();
          await panel.getByText(next,{exact:true}).waitFor();
          await panel.getByRole('button',{name:'重新读取',exact:true}).waitFor();
        };
        await submit('开始或重启迁移','正在迁移或核对');
        assert.ok(await panel.getByText(/迁移期间业务接口暂不可用/).isVisible());
        await submit('继续下一批迁移','正在迁移或核对');
        await panel.getByText('已扫描 20，已导入 4',{exact:true}).waitFor();
        await submit('暂停迁移','待开始／已暂停');
        assert.ok(await panel.getByText(/重启会从头核对.*不会自动撤销/).isVisible());
        assert.equal(await panel.getByRole('button',{name:'继续下一批迁移',exact:true}).count(),0);
        await submit('开始或重启迁移','正在迁移或核对');
        await submit('继续下一批迁移','D1 已接管');
        assert.ok(await panel.getByText(/保留 DB、img_url.*旧 KV 索引清理可选/).isVisible());
        assert.equal(settingsReads,1,'none of the strict migration phases requests blocked general settings');
        assert.deepEqual(operations,['start','continue','pause','start','continue']);
        // The normal settings group becomes readable after cutover. Reloading
        // it must not unmount the still-open diagnostic or lose its review.
        await panel.getByRole('button',{name:'清理下一批旧索引',exact:true}).click();
        await panel.getByText('确认以下操作？',{exact:true}).waitFor();
        await maintenance.getByRole('button',{name:'重新读取',exact:true}).first().click();
        await maintenance.getByText('D1 绑定',{exact:true}).waitFor();
        assert.equal(await panel.getByText('确认以下操作？',{exact:true}).count(),1,'loading ordinary settings must preserve the maintenance panel');
        await panel.getByRole('button',{name:'取消',exact:true}).click();
        assert.equal(settingsReads,2);
        assert.deepEqual(operations,['start','continue','pause','start','continue'],'no cleanup without its own confirmation');
        assert.deepEqual(errors,[]);
      }finally{ordinary.resolve();await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: simultaneous ordinary notification actions describe their own local messages',
  {skip:!enabled,timeout:20_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light'});
  const writes=[];page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
  try{
    page.setDefaultTimeout(5000);
    await page.goto(origin+'/');
    await page.waitForFunction(()=>typeof window.KVault?.showToast==='function');
    const expected=['普通合成通知甲已完成','普通合成通知乙已完成'];
    await page.evaluate(messages=>{
      window.ordinaryToastActionCalls=0;
      for(const message of messages)window.KVault.showToast(message,'success',{
        actionLabel:'查看详情',duration:15000,action:()=>{window.ordinaryToastActionCalls++;},
      });
    },expected);
    const stack=page.locator('.toast-stack:not([data-dialog-toast])');
    const buttons=stack.getByRole('button',{name:'查看详情',exact:true});
    await buttons.nth(1).waitFor();assert.equal(await buttons.count(),2);
    const facts=await stack.evaluate(stack=>[...stack.children].flatMap((row,i)=>{
      const action=row.querySelector('button.toast__action'),label=row.querySelector('.toast__text');
      if(action?.textContent!=='查看详情')return [];
      const reference=action.getAttribute('aria-describedby');
      return [{i,message:label.textContent,name:action.textContent,id:label.id||null,
        refSameRow:!!reference&&document.getElementById(reference)===label}];
    }));
    assert.deepEqual(facts.map(x=>x.message),expected);
    const cdp=await ctx.newCDPSession(page);await cdp.send('Accessibility.enable');
    const {root}=await cdp.send('DOM.getDocument'),names=[],descriptions=[];
    for(const {i} of facts){
      const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,
        selector:`.toast-stack:not([data-dialog-toast]) > .toast-row:nth-child(${i+1}) .toast__action`});
      assert.ok(nodeId);
      const {nodes}=await cdp.send('Accessibility.getPartialAXTree',{nodeId,fetchRelatives:false});
      names.push(nodes[0]?.name?.value??null);descriptions.push(nodes[0]?.description?.value??null);
    }
    assert.deepEqual(names,['查看详情','查看详情'],'visible action names are unchanged');
    assert.equal(await page.evaluate(()=>window.ordinaryToastActionCalls),0);
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    console.log('ordinary notification descriptions:',JSON.stringify({facts,names,descriptions}));
    assert.deepEqual(descriptions,expected,'each accessible action must identify its own notification');
    assert.ok(facts.every(x=>x.refSameRow&&x.id));
    assert.equal(new Set(facts.map(x=>x.id)).size,2,'simultaneous messages must not share a DOM ID');
  }finally{await ctx.close();await browser.close();}
});

test('browser: native file dialogs, sharing and site settings use one capsule per confirmed action',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width<960?'light':'dark'});
      try {
        page.setDefaultTimeout(5000);
        if(width===1440)await page.emulateMedia({reducedMotion:'no-preference'});
        const writes=[];
        const share={kvKey:'capsule.txt',fileName:'capsule.txt',sharePath:'/s/capsule',shareSlug:'capsule',active:true,expired:false};
        let shared=true,brand='Before';
        await page.route('**/api/manage/folders*',async r=>{
          if(r.request().method()==='POST'){
            writes.push('folder');const {path}=r.request().postDataJSON();
            return r.fulfill({json:{success:true,path}});
          }
          return r.fulfill({json:{success:true,folders:[]}});
        });
        await page.route('**/api/manage/shares*',r=>r.fulfill({json:{success:true,shares:shared?[share]:[]}}));
        await page.route('**/api/manage/share/capsule.txt',r=>{
          writes.push('revoke');shared=false;
          return r.fulfill({json:{success:true,action:'revoke',kvKey:'capsule.txt',revoked:true,active:false}});
        });
        await page.route('**/api/manage/settings',r=>{
          if(r.request().method()==='POST'){writes.push('settings');brand=r.request().postDataJSON().branding.siteName;}
          return r.fulfill({json:{success:true,hasKvBinding:true,hasD1Binding:true,
            branding:{source:'kv',siteName:brand,siteTitle:''}}});
        });
        const capsule=label=>page.locator('.toast__text').getByText(label,{exact:true});
        const onlyCapsule=async label=>{
          await capsule(label).waitFor();
          assert.equal(await page.getByText(label,{exact:true}).count(),1,label+' should appear only once');
        };

        await page.goto(origin+'/?view=files');
        const files=page.locator('.nf-browser');
        if(width<960)await files.getByRole('button',{name:'添加',exact:true}).click();
        await files.getByRole('button',{name:'新建文件夹',exact:true}).click();
        const folder=page.getByRole('dialog',{name:'新建文件夹',exact:true});
        await folder.getByLabel('新文件夹名称',{exact:true}).fill('capsule-folder');
        await folder.getByRole('button',{name:'下一步',exact:true}).click();
        const submit=folder.getByRole('button',{name:'确认新建',exact:true});
        await submit.click();
        await folder.waitFor({state:'detached'});
        await onlyCapsule('文件夹已创建');
        assert.equal(await page.locator('dialog.nf-folder-dialog[open]').count(),0);

        await page.locator(layout+' a[data-section=shares]').click();
        if(width<=680)await page.getByRole('button',{name:'更多操作',exact:true}).click();
        await page.getByRole('button',{name:'撤销分享',exact:true}).click();
        await page.getByRole('button',{name:/^确认/}).click();
        await onlyCapsule('分享已撤销');

        await page.locator(layout+' a[data-section=settings]').click();
        await page.getByRole('link',{name:/站点与展示/}).click();
        const input=page.getByRole('textbox',{name:'站点名称',exact:true});
        await input.fill('After');
        await page.getByRole('button',{name:'检查更改',exact:true}).click();
        await page.getByRole('button',{name:'确认保存',exact:true}).click();
        await onlyCapsule('站点设置已保存');
        const management=page.locator('.ns-management');
        await management.getByRole('button',{name:'影像展作品'}).click();
        assert.equal(await management.evaluate(el=>getComputedStyle(el).animationName!=='none'),width===1440);
        await management.getByRole('button',{name:'关闭此项'}).click();
        await management.getByRole('button',{name:'影像展作品'}).waitFor();
        assert.deepEqual(writes,['folder','revoke','settings']);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: AirDrop sender retries only the explicitly rejected current file, not prior receipts',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const auth={...role.admin,airdrop:{enabled:true,nodes:[{key:'telegram',label:'Telegram',maxBytes:1024}]}};
  try {
    for (const cancel of [false,true]) {
      const {page,ctx,errors}=await pageFixture(browser,{width:390,auth});
      try {
        page.setDefaultTimeout(6000);
        const expiry=Date.now()+60_000, requests=[];
        let state='linked', cancelled=0;
        await page.route('**/api/airdrop/create',r=>r.fulfill({json:{ok:true,code:'135790',senderToken:'local-fixture',
          expiresAt:expiry,pairingExpiresAt:expiry}}));
        await page.route('**/api/airdrop/status*',r=>r.fulfill({json:{ok:true,session:{status:state,expiresAt:expiry}}}));
        await page.route('**/api/airdrop/cancel',r=>{cancelled++;state='cancelled';return r.fulfill({json:{ok:true}});});
        await page.route('**/api/airdrop/upload*',r=>{
          const query=new URL(r.request().url()).searchParams;
          const name=/filename="([^"]+)"/.exec(r.request().postDataBuffer().toString())[1];
          requests.push({name,final:query.get('final'),node:query.get('node'),code:query.get('code')});
          if(requests.length===2)return r.fulfill({status:429,headers:{'Retry-After':'2'},
            json:{code:'TG_RATE_LIMITED',retryable:true,retryAfter:2,error:'Telegram 频道冷却，稍后重试'}});
          state=query.get('final')==='1'?'uploaded':'uploading';
          return r.fulfill({json:{ok:true}});
        });
        await page.goto(origin+'/');
        await page.locator('[data-global-airdrop]').click();
        const panel=page.getByRole('dialog',{name:'隔空投送',exact:true});
        await panel.getByRole('button',{name:/发送文件/}).click();
        await panel.getByRole('button',{name:'从本地选取'}).waitFor();
        await panel.locator('input[type="file"]').setInputFiles([
          {name:'first.txt',mimeType:'text/plain',buffer:Buffer.from('one')},
          {name:'second.txt',mimeType:'text/plain',buffer:Buffer.from('two')},
        ]);
        await panel.getByRole('button',{name:'发送 2 个文件',exact:true}).click();
        await panel.getByText(/Telegram 频道冷却，等待.*当前文件/).waitFor();
        assert.equal(Number(await panel.getByRole('progressbar',{name:'上传进度'}).getAttribute('value')),0.5);
        assert.deepEqual(requests.map(r=>r.name),['first.txt','second.txt']);
        if(cancel){
          await panel.getByRole('button',{name:'取消投送',exact:true}).click();
          await page.waitForTimeout(2200);
          assert.equal(cancelled,1);
          assert.deepEqual(requests.map(r=>r.name),['first.txt','second.txt']);
        }else{
          await panel.getByText('文件已就绪，等待对方接收。').waitFor();
          assert.deepEqual(requests.map(({name,final,node,code})=>[name,final,node,code]),[
            ['first.txt','0','telegram','135790'],['second.txt','1','telegram','135790'],['second.txt','1','telegram','135790'],
          ]);
          assert.equal(cancelled,0);
        }
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: compatible index2 AirDrop retries only the same rejected multipart file or stops outside TTL',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const auth={...role.admin,airdrop:{enabled:true,nodes:[{key:'telegram',label:'Telegram',maxBytes:1024}]}};
  try {
    for (const tooLong of [false,true]) {
      const {page,ctx,errors}=await pageFixture(browser,{width:390,auth});
      try {
        page.setDefaultTimeout(6000);
        const expiry=Date.now()+30_000, requests=[];
        let state='linked';
        await page.route('**/api/airdrop/create',r=>r.fulfill({json:{ok:true,code:'135791',senderToken:'local-fixture',
          backend:'telegram',expiresAt:expiry,pairingExpiresAt:expiry,maxBytes:1024}}));
        await page.route('**/api/airdrop/status*',r=>r.fulfill({json:{ok:true,session:{status:state,expiresAt:expiry,fileCount:2,downloadedCount:0}}}));
        await page.route('**/api/airdrop/upload*',r=>{
          const query=new URL(r.request().url()).searchParams;
          const name=/filename="([^"]+)"/.exec(r.request().postDataBuffer().toString())[1];
          requests.push([name,query.get('final'),query.get('node'),query.get('code')]);
          if(requests.length===2){
            const seconds=tooLong?45:2;
            return r.fulfill({status:429,headers:{'Retry-After':String(seconds)},
              json:{code:'TG_RATE_LIMITED',retryable:true,retryAfter:seconds,error:'Telegram 频道冷却，稍后重试'}});
          }
          state=query.get('final')==='1'?'uploaded':'uploading';
          return r.fulfill({json:{ok:true}});
        });
        await page.goto(origin+'/index2.html');
        await page.locator('#dockAirdrop').click();
        await page.locator('#adChooseBtn').waitFor();
        await page.locator('#airdropFileInput').setInputFiles([
          {name:'first.txt',mimeType:'text/plain',buffer:Buffer.from('one')},
          {name:'second.txt',mimeType:'text/plain',buffer:Buffer.from('two')},
        ]);
        const info=page.locator('#adSendStatus');
        if(tooLong){
          await info.getByText(/频道冷却超过房间剩余时间.*新建房间/).waitFor();
          assert.deepEqual(requests.map(r=>r[0]),['first.txt','second.txt']);
        }else{
          await info.getByText(/Telegram 频道冷却，等待.*当前文件/).waitFor();
          assert.deepEqual(requests.map(r=>r[0]),['first.txt','second.txt']);
          await info.getByText(/已送达中转，等待对方下载/).waitFor();
          assert.deepEqual(requests,[
            ['first.txt','0','telegram','135791'],['second.txt','1','telegram','135791'],['second.txt','1','telegram','135791'],
          ]);
        }
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: AirDrop clipboard feedback uses only the shared capsule',
  {skip:!enabled,timeout:20_000},async()=>{
  const browser=await createBrowser();
  const auth={...role.admin,airdrop:{enabled:true,nodes:[{key:'r2',label:'R2',maxBytes:1024}]}};
  const {page,ctx,errors}=await pageFixture(browser,{width:390,auth});
  try {
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{
      writeText:async code=>{window.copyFixture=code;}}}));
    await page.route('**/api/airdrop/create',r=>r.fulfill({json:{ok:true,code:'135790',senderToken:'local-fixture',
      expiresAt:Date.now()+60_000,pairingExpiresAt:Date.now()+60_000}}));
    await page.route('**/api/airdrop/status*',r=>r.fulfill({json:{ok:true,status:'waiting'}}));
    await page.goto(origin+'/');
    await page.locator('[data-global-airdrop]').click();
    const panel=page.getByRole('dialog',{name:'隔空投送',exact:true});
    await panel.getByRole('button',{name:/发送文件/}).click();
    const copy=panel.getByRole('button',{name:'复制连接码',exact:true});
    await copy.click();
    const capsule=page.locator('.toast__text').getByText('连接码已复制',{exact:true});
    await capsule.waitFor({timeout:5000});
    assert.equal(await page.evaluate(()=>window.copyFixture),'135790');
    assert.ok(await copy.isVisible());
    assert.equal(await panel.getByText(/已复制/).count(),0);
    assert.equal(await page.locator('.toast__text').getByText(/135790|local-fixture/).count(),0);
    assert.deepEqual(errors,[]);
  }finally{await ctx.close();await browser.close();}
});

test('browser: right-hand file selection controls stay separate from menus in list and grid',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const width of [320,390,1440]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light',hasTouch:width<960});
      try {
        page.setDefaultTimeout(4000);
        await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'项目资料',count:1}]}}));
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:[{
          name:'sample.png',metadata:{fileName:'设计素材.png',mimeType:'image/png',folderPath:'',storageType:'r2',TimeStamp:1234,fileSize:100}
        }],after:null}}));
        await page.goto(origin+'/?view=files');
        const file=page.locator('.nf-entry[data-file-origin="index"]'),folder=page.locator('.nf-entry.nf-dir');
        const menu=file.getByRole('button',{name:'文件操作：设计素材.png'});
        const control=file.getByRole('checkbox',{name:'批量选择：设计素材.png'});
        const dirControl=folder.getByRole('checkbox',{name:'批量选择：项目资料'});
        await file.waitFor();
        assert.equal(await control.count(),0);

        await menu.click();
        assert.equal(await page.getByRole('button',{name:/加入所选|移出所选/}).count(),0);
        await page.keyboard.press('Escape');
        assert.equal(await control.count(),0);
        await startFileSelection(page);

        const verifyLayout=async()=>{
          const box=await control.boundingBox(), dots=await menu.boundingBox();
          assert.ok(box.width>=44&&box.height>=44&&box.x+box.width<=dots.x+0.25,JSON.stringify({width,box,dots}));
          const mark=file.locator('.nf-check-mark');
          const visibleHit=await mark.evaluate(el=>{
            const box=el.getBoundingClientRect(), input=el.previousElementSibling;
            return [box.x+1,box.x+box.width/2,box.right-1].every(x=>document.elementFromPoint(x,box.y+box.height/2)===input);
          });
          assert.ok(visibleHit,'left edge, center and right edge of the mark hit the native input');
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        };
        await verifyLayout();
        await control.focus();
        await control.press('Space');
        assert.ok(await control.isChecked());
        assert.equal(await file.evaluate(el=>el.classList.contains('is-selected')),true);
        await dirControl.click();
        assert.ok(await dirControl.isChecked());

        await openFileTools(page);
        await page.getByRole('button',{name:'平铺视图',exact:true}).click();
        await page.locator('.nf-list--grid:not(.nf-skeleton)').waitFor();
        await verifyLayout();
        assert.ok(await control.isChecked()&&await dirControl.isChecked(),'view change preserves selection');
        await menu.click();
        await page.getByRole('dialog',{name:'文件操作：设计素材.png'}).waitFor();
        assert.ok(await control.isChecked(),'opening the neighboring menu does not toggle selection');
        assert.equal(await page.getByRole('button',{name:/加入所选|移出所选/}).count(),0);
        await page.keyboard.press('Escape');
        await control.focus();
        await control.press('Space');
        assert.ok(!(await control.isChecked()));
        assert.ok(await dirControl.isChecked());
        await page.getByRole('button',{name:'退出选择'}).click();
        await control.waitFor({state:'detached'});
        assert.equal(await file.locator('.nf-icon .nf-check-mark').count(),0);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: lightweight batch bar replaces only the mobile dock and preserves batch actions and focus',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme] of [[320,'light'],[390,'dark'],[1440,'light']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme,hasTouch:width<960});
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(()=>{
          localStorage.setItem('adminViewMode','list');
          Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__copiedBatch=text;}}});
        });
        const post=[];
        page.on('request',r=>{if(['POST','DELETE','PUT','PATCH'].includes(r.method()))post.push(r.url());});
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'项目资料',count:1}]}}));
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:[{
          name:'sample.pdf',metadata:{fileName:'说明.pdf',mimeType:'application/pdf',folderPath:'',storageType:'r2',TimeStamp:1234,fileSize:100}
        }],after:null}}));
        await page.goto(origin+'/?view=files');
        const nav=page.locator(layout),shell=page.locator('.nf-browser'),start=shell.getByRole('button',{name:'选择',exact:true});
        const done=shell.getByRole('button',{name:'退出选择'}),bar=shell.getByRole('group',{name:'批量操作',exact:true});
        const ctrl=shell.getByRole('checkbox',{name:'批量选择：说明.pdf'}),folder=shell.getByRole('checkbox',{name:'批量选择：项目资料'});
        const more=bar.getByRole('button',{name:'更多批量操作'}),download=bar.getByRole('button',{name:'下载所选文件'});
        const move=bar.getByRole('button',{name:'批量移动'}),trash=bar.getByRole('button',{name:'批量移入回收站'});
        const commands=page.getByRole('dialog',{name:'更多批量操作'});
        await shell.locator('.nf-entry[data-file-origin]').waitFor();
        await openFileTools(page);
        await start.focus();await start.press('Enter');
        await done.waitFor();
        assert.ok(await done.evaluate(el=>el===document.activeElement));
        assert.equal(await nav.isVisible(),width>=960);
        assert.ok(await more.isDisabled()&&await download.isDisabled());
        assert.equal(await bar.getByRole('button').count(),4);

        await folder.check();
        assert.ok(await download.isDisabled());
        await more.click();
        assert.ok(await commands.getByRole('button',{name:'复制链接',exact:true}).isDisabled());
        await page.keyboard.press('Escape');
        await commands.waitFor({state:'hidden'});
        assert.ok(await more.evaluate(el=>el===document.activeElement));

        await ctrl.check();
        assert.equal(await shell.locator('.nf-selection-header [role=status] > span').first().innerText(),'已选 2 项');
        assert.ok(await download.isEnabled()&&await move.isEnabled()&&await trash.isEnabled());
        await more.click();
        await commands.waitFor();
        const rect=await commands.boundingBox(), dockRect=await bar.boundingBox();
        assert.ok(rect.y+rect.height<=dockRect.y&&rect.x>=0&&rect.width>100,{rect,dockRect});
        await commands.getByRole('button',{name:'复制链接',exact:true}).click();
        await page.waitForFunction(()=>window.__copiedBatch?.endsWith('/file/sample.pdf'));
        assert.ok(await folder.isChecked()&&await ctrl.isChecked());

        await move.click();
        const destination=page.getByRole('dialog',{name:'批量移动',exact:true});
        await destination.waitFor();
        await destination.getByRole('button',{name:'取消',exact:true}).click();
        assert.ok(await move.evaluate(el=>el===document.activeElement));

        await trash.click();
        const review=page.getByRole('dialog',{name:'确认批量回收'});
        await review.waitFor();
        await review.getByRole('button',{name:'取消',exact:true}).click();
        assert.ok(await trash.evaluate(el=>el===document.activeElement));
        assert.equal(post.length,0,'cancel must not submit a write');

        await more.click();
        await commands.getByRole('button',{name:'清空选择',exact:true}).click();
        await ctrl.waitFor();
        assert.ok(!(await folder.isChecked())&&!(await ctrl.isChecked())&&await more.isDisabled());
        assert.ok(await done.evaluate(el=>el===document.activeElement));
        assert.equal(await nav.isVisible(),width>=960);
        await done.click();
        await bar.waitFor({state:'detached'});
        assert.ok(await nav.isVisible());
        assert.ok(await (width<960?shell.locator('.nf-directory-more'):start).evaluate(el=>el===document.activeElement));
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: refreshed file rows can be selected on the first click without losing paged selections',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  const head=Array.from({length:15},(_,i)=>({name:'item-'+i,metadata:{
    fileName:'学习资料 '+i+'.txt',folderPath:'',TimeStamp:100-i,fileSize:10,storageType:'r2'}}));
  const tail={name:'tail',metadata:{fileName:'后一批.txt',folderPath:'',TimeStamp:2,fileSize:10,storageType:'r2'}};
  try{
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,hasTouch:width===390});
      try{
        page.setDefaultTimeout(5000);
        const writes=[];
        page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
        let heads=0,pages=0,failNext=true;
        await page.route('**/api/manage/list?*',r=>{
          if(new URL(r.request().url()).searchParams.has('after')){
            pages++;
            if(failNext){failNext=false;return r.fulfill({status:503,json:{success:false}});}
            return r.fulfill({json:{keys:[tail],after:null}});
          }
          heads++;return r.fulfill({json:{keys:head,after:'d:more'}});
        });
        await page.goto(origin+'/?view=files');
        const shell=page.locator('.nf-browser'),sheet=shell.locator('.nf-sheet');
        const row=i=>shell.getByRole('checkbox',{name:'批量选择：学习资料 '+i+'.txt',exact:true});
        const total=()=>shell.locator('.nf-selection-header [role=status] > span').first().innerText();
        const next=shell.getByRole('button',{name:'读取下一批',exact:true});
        const bar=shell.getByRole('group',{name:'批量操作',exact:true});
        await shell.locator('.nf-entry[data-file-origin=index]').first().waitFor();
        await startFileSelection(page);
        await row(0).check();await row(1).check();
        assert.equal(await total(),'已选 2 项');
        await next.click();await shell.getByText('下一批文件未能读取，已显示的文件不受影响。',{exact:true}).waitFor();
        assert.ok(await row(0).isChecked()&&await row(1).isChecked());
        await shell.getByRole('button',{name:'重试',exact:true}).click();
        await shell.getByText('后一批.txt',{exact:true}).waitFor();await next.waitFor({state:'detached'});
        assert.ok(await row(0).isChecked()&&await row(1).isChecked());
        assert.equal(await total(),'已选 2 项');
        await shell.getByRole('button',{name:'刷新文件列表',exact:true}).click();
        await next.and(page.locator(':enabled')).waitFor();
        await sheet.and(page.locator('[aria-busy=false]')).waitFor();
        await shell.locator('.nf-content:not([inert])').waitFor();
        assert.equal(await total(),'选择文件或文件夹');
        assert.ok(!(await row(0).isChecked())&&!(await row(1).isChecked()));
        assert.ok(await bar.getByRole('button',{name:'更多批量操作',exact:true}).isDisabled());
        await row(1).click();
        assert.ok(await row(1).isChecked(),'a fresh row must be selected on the first click');
        assert.equal(await total(),'已选 1 项');
        await bar.getByRole('button',{name:'更多批量操作',exact:true}).click();
        const menu=page.getByRole('dialog',{name:'更多批量操作'});
        assert.ok(await menu.getByRole('button',{name:'分享所选（1）',exact:true}).isDisabled());
        await page.keyboard.press('Escape');
        await menu.waitFor({state:'detached'});
        await row(0).click();assert.equal(await total(),'已选 2 项');
        await bar.getByRole('button',{name:'更多批量操作',exact:true}).click();
        assert.ok(await menu.getByRole('button',{name:'分享所选（2）',exact:true}).isEnabled());
        await page.keyboard.press('Escape');
        assert.equal(heads,2);assert.equal(pages,2);
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: clearing ordinary selection dismisses only its stale selection-limit notice',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser(),f=await pageFixture(browser,{width:390,theme:'light',hasTouch:true});
  const {page,ctx,errors}=f;
  const writes=[];page.on('request',r=>{if(['POST','DELETE','PUT','PATCH'].includes(r.method()))writes.push(r.url());});
  try {
    await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
    await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:Array.from({length:101},(_,i)=>({path:'目录'+String(i).padStart(3,'0'),fileCount:0}))}}));
    await page.goto(origin+'/?view=files');
    const shell=page.locator('.nf-browser');
    const rows=shell.locator('.nf-content:not([inert]) .nf-entry.nf-dir > .nf-main');
    await rows.nth(39).waitFor();
    const moreRows=shell.getByRole('button',{name:'显示更多条目',exact:true});
    await moreRows.click();await rows.nth(79).waitFor();
    await moreRows.click();await rows.nth(100).waitFor();
    assert.equal(await rows.count(),101);
    await startFileSelection(page);
    const bar=shell.getByRole('group',{name:'批量操作',exact:true});await bar.waitFor();
    // Real DOM button events, not model mutation; no pointer long-press is armed.
    await rows.evaluateAll(els=>els.slice(0,100).forEach(el=>el.click()));
    await shell.getByText('已选 100 项',{exact:true}).waitFor();
    assert.equal(await shell.locator('.nf-entry.is-selected').count(),100);
    await rows.nth(100).click();
    const notice=shell.getByText('最多选择 100 个条目。',{exact:true});await notice.waitFor();
    assert.equal(await shell.locator('.nf-entry.is-selected').count(),100);
    const rejected=shell.getByRole('checkbox',{name:'批量选择：目录100',exact:true});
    await rejected.waitFor();
    assert.equal(await rejected.isChecked(),false);
    await rejected.click(); // Native checkbox click, not .check() asserting success.
    await page.evaluate(()=>window.Vue.nextTick());
    const afterRejected={checked:await rejected.isChecked(),
      marked:await rows.nth(100).evaluate(el=>el.closest('.nf-entry').classList.contains('is-selected')),
      total:await shell.locator('.nf-entry.is-selected').count()};
    assert.equal(afterRejected.marked,false);assert.equal(afterRejected.total,100);
    assert.ok(await shell.getByText('已选 100 项',{exact:true}).isVisible());
    await bar.getByRole('button',{name:'更多批量操作'}).click();
    await page.getByRole('dialog',{name:'更多批量操作'}).getByRole('button',{name:'清空选择',exact:true}).click();
    await shell.getByText('选择文件或文件夹',{exact:true}).waitFor();
    assert.equal(await shell.locator('.nf-entry.is-selected').count(),0);
    assert.equal(await notice.count(),0,'a cleared selection must not retain the old selection-cap notice');
    const afterClear=await rejected.isChecked();
    // The same control remains usable once capacity is available.
    await rejected.click();await shell.getByText('已选 1 项',{exact:true}).waitFor();
    assert.equal(await rejected.isChecked(),true);
    await rejected.click();await shell.getByText('选择文件或文件夹',{exact:true}).waitFor();
    assert.equal(await rejected.isChecked(),false);
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    console.log('ordinary native selection limit:',JSON.stringify({afterRejected,afterClear}));
    assert.deepEqual({afterRejected,afterClear},{afterRejected:{checked:false,marked:false,total:100},afterClear:false},
      'a rejected native checkbox must never visually diverge from the selection model');
  }finally{await ctx.close();await browser.close();}
});

test('browser: batch recycle exits before HTTP, preserves focus, rolls back only unconfirmed rows and respects motion preferences',
  {skip:!enabled,timeout:45_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,outcome,mode,view='list'] of [
      [390,'partial','normal'],[1440,'partial','normal','grid'],[320,'denied','reduce'],[1440,'success','low']
    ]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light',hasTouch:width<960});
      const gate=Promise.withResolvers(), entered=Promise.withResolvers(), writes=[];
      const files=['a','b','c','d'].map((name,i)=>({name,id:'id-'+name,
        metadata:{fileName:name,folderPath:'',storageType:'r2',TimeStamp:100-i,fileSize:123}}));
      let reads=0;
      try {
        page.setDefaultTimeout(5000);
        await page.emulateMedia({reducedMotion:mode==='reduce'?'reduce':'no-preference'});
        await page.addInitScript(view=>localStorage.setItem('adminViewMode',view),view);
        await page.route('**/api/manage/list?*',r=>{
          reads++;
          // The immediate index may lag behind a receipt. An actual new
          // version at the same key, however, must not be filtered out.
          const keys=outcome==='success'&&reads>1?[{...files[0],metadata:{...files[0].metadata,TimeStamp:200}},files[3]]:files;
          return r.fulfill({json:{keys,after:null}});
        });
        await page.route('**/api/manage/trash',async r=>{
          const body=r.request().postDataJSON();writes.push(body.id);
          if(writes.length===1){entered.resolve();await gate.promise;}
          if(outcome==='denied')return r.fulfill({status:409,json:{success:false}});
          if(outcome==='partial'&&writes.length===2)return r.fulfill({status:503,json:{success:false}});
          return r.fulfill({json:{success:true,entry:{kind:'file',id:body.id,trashedAt:1234}}});
        });
        await page.goto(origin+'/?view=files');
        await page.locator('.nf-entry[data-ql-key=d]').waitFor();
        if(mode==='low')await page.evaluate(()=>document.documentElement.dataset.perf='low');
        await startFileSelection(page);
        for(const name of ['a','b','c'])await page.getByRole('checkbox',{name:'批量选择：'+name,exact:true}).check();
        const trash=page.getByRole('button',{name:'批量移入回收站'});
        await trash.click();
        const dialog=page.getByRole('dialog',{name:'确认批量回收'});
        const snapshot=await dialog.getByRole('button',{name:'确认回收 3 项'}).evaluate(async button=>{
          const confirmation=button.closest('dialog');
          const retained=document.querySelector('[data-ql-key=d]');
          const before=new Map([...document.querySelectorAll('.nf-entry[data-ql-key]')].map(el=>[el,el.getBoundingClientRect()]));
          button.click();button.click();await window.Vue.nextTick();
          const rows=[...document.querySelectorAll('.nf-entry[data-ql-key]')];
          const exits=rows.filter(el=>el.inert&&el.getAttribute('aria-hidden')==='true');
          const effects=exits.map(el=>el.getAnimations().find(a=>a.id==='nf-remove'));
          const anchored=exits.every(el=>{
            const rect=el.getBoundingClientRect(),old=before.get(el);
            return Math.abs(rect.x-old.x)<1&&Math.abs(rect.y-old.y)<1;
          });
          // Sample the same instant on each real animation, not a wall-clock timeout.
          for(const a of effects)a.currentTime=a.effect.getTiming().duration*.4;
          const together=effects.every(a=>a.effect.getTiming().delay===0&&a.currentTime===effects[0].currentTime);
          const softened=exits.every(el=>{
            const style=getComputedStyle(el);
            const blur=parseFloat(style.filter.match(/^blur\(([\d.]+)px\)/)?.[1]);
            return blur>0&&style.opacity>0&&style.opacity<1&&new DOMMatrix(style.transform).a<1;
          });
          return {kept:retained.isConnected,focus:document.activeElement.getAttribute('aria-label'),
            live:rows.filter(el=>!el.inert).map(el=>el.dataset.qlKey),exits:exits.length,
            dialogStable:!confirmation.getClientRects().length||getComputedStyle(confirmation).flexDirection==='column',
            anchored,together,softened,clear:getComputedStyle(retained).filter==='none',
            moving:retained.getAnimations().some(a=>a.id==='nf-move')};
        });
        await entered.promise;
        const waiting=page.locator('.toast-stack .toast').filter({hasText:'等待服务器回执'});
        await waiting.waitFor();
        assert.equal(await page.locator('.nf-note').getByText('等待服务器回执…',{exact:true}).count(),0,'#253 keeps waiting status solely in the progress capsule');
        assert.deepEqual(snapshot,{kept:true,focus:'退出选择',live:['d'],exits:mode==='normal'?3:0,
          dialogStable:true,anchored:true,together:true,softened:true,clear:true,moving:mode==='normal'});
        assert.equal(await page.getByText(/已确认将.*移入回收站/).count(),0);
        assert.ok(await trash.isDisabled());
        assert.equal(reads,1);assert.deepEqual(writes,['a']);
        gate.resolve();
        await page.locator('.nf-sheet[aria-busy=false] .nf-content:not([inert])').waitFor();
        const visible=()=>page.locator('.nf-entry[data-ql-key]:not([inert])').evaluateAll(rows=>rows.map(el=>el.dataset.qlKey));
        assert.equal(reads,2);
        if(outcome==='partial'){
          await page.locator('.nf-note').getByText(/已确认 1 项/).waitFor();
          assert.deepEqual(await visible(),['b','c','d']);
          await page.getByRole('button',{name:'刷新文件列表核对'}).click();
          await page.getByRole('button',{name:'我已核对，不自动继续'}).waitFor();
          assert.deepEqual(await visible(),['a','b','c','d']);
          assert.deepEqual(writes,['a','b']);
        }else if(outcome==='denied'){
          await page.getByText(/HTTP 409/).waitFor();
          assert.deepEqual(await visible(),['a','b','c','d']);
          assert.deepEqual(writes,['a']);
        }else{
          assert.deepEqual(await visible(),['a','d']);
          assert.deepEqual(writes,['a','b','c']);
        }
        assert.deepEqual(errors,[]);
      }finally{gate.resolve();await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: batch exits survive concurrent pagination and fast receipts, not a stale head flashing back',
  {skip:!enabled,timeout:20_000},async()=>{
  const browser=await createBrowser(), hold=Promise.withResolvers();
  try{
    const {page,errors}=await pageFixture(browser,{width:390});
    page.setDefaultTimeout(5000);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.addInitScript(()=>localStorage.setItem('adminViewMode','list'));
    const keys=Array.from({length:15},(_,i)=>({id:'row-'+i,name:'item-'+i,metadata:{folderPath:'',TimeStamp:100-i}}));
    let pages=0,heads=0;
    await page.route('**/api/manage/list?*',async r=>{
      if(new URL(r.request().url()).searchParams.has('after')){
        if(!pages++)await hold.promise;
        return r.fulfill({json:{keys:[],after:null}});
      }
      heads++;
      return r.fulfill({json:{keys,after:'d:more'}});
    });
    await page.route('**/api/manage/trash',r=>r.fulfill({json:{success:true,
      entry:{kind:'file',id:r.request().postDataJSON().id,trashedAt:1234}}}));
    await page.goto(origin+'/?view=files');
    await page.locator('.nf-entry[data-ql-key=item-0]').waitFor();
    await startFileSelection(page);
    for(const i of [0,1])await page.getByRole('checkbox',{name:'批量选择：item-'+i,exact:true}).check();
    const more=page.getByRole('button',{name:'读取下一批'});
    await more.evaluate(button=>button.click());
    await page.getByText('正在加载更多…').waitFor();
    await page.getByRole('button',{name:'批量移入回收站'}).click();
    const settled=await page.getByRole('dialog',{name:'确认批量回收'}).getByRole('button',{name:'确认回收 2 项'}).evaluate(async button=>{
      button.click();await window.Vue.nextTick();
      const exits=document.getAnimations().filter(a=>a.id==='nf-remove');
      return Promise.all(exits.map(a=>a.finished.then(()=>true,()=>false)));
    });
    assert.deepEqual(settled,[true,true]);
    await page.locator('.nf-sheet[aria-busy=false] .nf-content:not([inert])').waitFor();
    assert.equal(heads,2);
    hold.resolve();
    await more.evaluate(button=>button.click());
    await more.waitFor({state:'detached'});
    assert.equal(pages,2);
    assert.equal(await page.locator('.nf-entry').count(),13);
    // With no retained rows the same automatic read would normally enter
    // the skeleton path and cancel both inert departures early.
    await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:keys.slice(0,2),after:null}}));
    await page.reload();
    await page.locator('.nf-entry[data-ql-key=item-0]').waitFor();
    await startFileSelection(page);
    for(const i of [0,1])await page.getByRole('checkbox',{name:'批量选择：item-'+i,exact:true}).check();
    await page.getByRole('button',{name:'批量移入回收站'}).click();
    const completed=await page.getByRole('dialog',{name:'确认批量回收'}).getByRole('button',{name:'确认回收 2 项'}).evaluate(async button=>{
      button.click();await window.Vue.nextTick();
      return Promise.all(document.getAnimations().filter(a=>a.id==='nf-remove').map(a=>a.finished.then(()=>true,()=>false)));
    });
    assert.deepEqual(completed,[true,true]);
    await page.getByText('目录为空',{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
  }finally{hold.resolve();await browser.close();}
});

test('browser: a single recycle previews only the confirmed row, preserves undo and rolls back unverified receipts',
  {skip:!enabled,timeout:40_000},async()=>{
  const browser=await createBrowser();
  try{
    for(const [width,view,outcome] of [[390,'list','last'],[1440,'grid','denied'],[320,'list','unknown'],[1200,'list','newer']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width===390?'dark':'light',hasTouch:width<960});
      const gate=Promise.withResolvers(),sent=Promise.withResolvers(),posts=[];
      const keys=Array.from({length:outcome==='last'?1:7},(_,i)=>({name:'item-'+i,metadata:{
        fileName:'文件 '+i,folderPath:'',TimeStamp:100-i,fileSize:120,storageType:'r2'}}));
      const index=width===320?4:0,key=keys[index].name;
      try{
        page.setDefaultTimeout(4000);
        await page.emulateMedia({reducedMotion:'no-preference'});
        await page.addInitScript(mode=>localStorage.setItem('adminViewMode',mode),view);
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys,after:null}}));
        await page.route('**/api/manage/trash',async r=>{
          const body=r.request().postDataJSON();posts.push(body);sent.resolve();await gate.promise;
          if(body.action==='restore')return r.fulfill({json:{success:true}});
          if(outcome==='denied')return r.fulfill({status:409,json:{success:false}});
          return r.fulfill({json:{success:true,entry:{kind:'file',id:outcome==='unknown'?'other':key,trashedAt:123}}});
        });
        await page.goto(origin+'/?view=files');
        const target=page.locator('[data-ql-key="'+key+'"]:not([inert])');
        await target.locator('.nf-more').click();
        await page.getByRole('button',{name:'移入回收站',exact:true}).click();
        const dialog=page.locator('dialog.nf-folder-dialog[open]');
        const confirm=dialog.getByRole('button',{name:'确认：移入回收站',exact:true});
        await confirm.waitFor();
        assert.ok(await target.isVisible());assert.equal(posts.length,0);
        const snapshot=await confirm.evaluate(async(button,id)=>{
          const node=document.querySelector('[data-ql-key="'+id+'"]');
          const dialog=button.closest('dialog');
          button.click();button.click();await window.Vue.nextTick();
          const anim=node.getAnimations().find(a=>a.id==='nf-remove');
          return {inert:node.inert,hidden:node.getAttribute('aria-hidden'),exits:document.getAnimations().filter(a=>a.id==='nf-remove').length,
            blur:anim?.effect.getKeyframes().some(k=>/blur\([1-9]/.test(k.filter)),
            dialogOpen:dialog.open,dialogModal:dialog.matches(':modal'),
            live:[...document.querySelectorAll('.nf-entry:not([inert])')].map(e=>e.dataset.qlKey)};
        },key);
        assert.deepEqual(snapshot,{inert:true,hidden:'true',exits:1,blur:true,dialogOpen:false,dialogModal:false,live:keys.map(r=>r.name).filter(id=>id!==key)});
        await dialog.waitFor({state:'detached'});
        await sent.promise;
        assert.deepEqual(posts,[{action:'trash',kind:'file',id:key}]);
        assert.equal(await page.getByText('目录为空',{exact:true}).count(),0);
        assert.equal(await page.getByText('已移入回收站',{exact:true}).count(),0);
        if(outcome==='newer'){
          assert.ok(await page.locator(width<960?'.nf-directory-more':'.nf-select-mode').evaluate(el=>document.activeElement===el));
          const newer={name:key,metadata:{...keys[index].metadata,fileName:'新版本',TimeStamp:999}};
          await page.route('**/api/manage/list?*',r=>r.fulfill({json:{keys:[newer],after:null}}));
          await page.getByRole('button',{name:'刷新文件列表',exact:true}).click();
          await target.getByText('新版本',{exact:true}).waitFor();
        }
        gate.resolve();
        if(outcome==='newer'){
          await page.locator('.nf-sheet[aria-busy=false]').waitFor();
          assert.equal(await target.locator('strong').textContent(),'新版本');
          assert.equal(posts.length,1);
        }else if(outcome==='last'){
          await page.getByText('目录为空',{exact:true}).waitFor();
          const toast=page.locator('.toast.success').filter({hasText:'已移入回收站'});
          await toast.waitFor();
          assert.equal(await dialog.count(),0);
          await toast.getByRole('button',{name:'撤销',exact:true}).click();
          const restore=dialog.getByRole('button',{name:'确认：恢复'});
          await restore.waitFor();assert.equal(posts.length,1);
          await restore.click();
          await dialog.waitFor({state:'detached'});
          await target.waitFor();
          await page.locator('.toast.success').filter({hasText:'已恢复'}).waitFor();
          assert.deepEqual(posts[1],{action:'restore',kind:'file',id:key,trashedAt:123});
        }else{
          const errToast=page.locator('.toast.error').filter({hasText:outcome==='denied'?/已冲突/:/未收到可信/});
          await errToast.waitFor();
          assert.doesNotMatch(await errToast.locator('.toast__text').innerText(),/。\s*$/);
          assert.equal(await dialog.count(),0);
          await target.waitFor();assert.equal(posts.length,1);
        }
        assert.equal(await dialog.count(),0);
        assert.deepEqual(errors,[]);
      }finally{gate.resolve();await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: local tab markers follow rapid keyboard changes and history reorders only retained cards',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const [width,theme,mode] of [[1440,'light','normal'],[390,'dark','normal'],[320,'dark','reduce'],[390,'light','low']]){
      const {page,ctx,errors}=await pageFixture(browser,{width,theme});
      try {
        page.setDefaultTimeout(4000);
        await page.emulateMedia({reducedMotion:mode==='reduce'?'reduce':'no-preference'});
        await page.addInitScript(()=>localStorage.setItem('uploadHistory',JSON.stringify(
          ['first','second'].map((name,i)=>({name,url:'/file/'+name,uploadTime:1700000000000+i})))));
        await page.goto(origin+'/?view=transfers');
        await page.locator('.ntx-drop').waitFor();
        if(mode==='low')await page.evaluate(()=>document.documentElement.dataset.perf='low');
        for(const selector of ['.ntx-switch','.ns-tabs']){
          if(selector==='.ns-tabs')await page.locator(layout+' a[data-section=shares]').click();
          const tabs=page.locator(selector);
          await tabs.waitFor();
          const moving=()=>tabs.evaluate(el=>el.getAnimations({subtree:true}).some(a=>
            a.effect.pseudoElement==='::before'&&a.transitionProperty==='transform'&&a.effect.getTiming().duration>1));
          assert.equal(await moving(),false,'initial selection is still');
          await tabs.getByRole('tab').first().focus();
          await page.keyboard.press('ArrowRight');
          assert.equal(await moving(),mode==='normal');
          await page.keyboard.press('Home');
          await page.keyboard.press('End');
          await tabs.evaluate(el=>Promise.allSettled(el.getAnimations({subtree:true}).map(a=>a.finished)));
          assert.ok(await tabs.evaluate(el=>{
            const active=el.querySelector('[aria-selected=true]'),style=getComputedStyle(el,'::before');
            if(active!==el.lastElementChild||active!==document.activeElement)return false;
            if(style.content==='none')return true;
            const pos=new DOMMatrix(style.transform);
            return Math.abs(pos.m41-active.offsetLeft)<1&&Math.abs(pos.m42-active.offsetTop)<1&&
              Math.abs(parseFloat(style.width)-active.offsetWidth)<1;
          }));
          if(selector!=='.ntx-switch')continue;
          const history=page.locator('.ntx-history');
          await history.locator('.kv-transfer-card').first().waitFor();
          await history.evaluate(el=>Promise.allSettled(el.closest('[role=tabpanel]').getAnimations().map(a=>a.finished)));
          const result=await history.evaluate(async el=>{
            const row=el.querySelector('li'),sort=el.querySelector('#ntx-history-sort');
            const initial=row.getAnimations().length;
            sort.value='old';sort.dispatchEvent(new Event('change',{bubbles:true}));
            await new Promise(requestAnimationFrame);
            return [initial,row===el.querySelector('li:last-child'),row.getAnimations().some(a=>
              a.transitionProperty==='translate'&&a.effect.getTiming().duration>1)];
          });
          assert.deepEqual(result,[0,true,mode==='normal']);
        }
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(errors,[]);
      } finally {await ctx.close();}
    }
  } finally {await browser.close();}
});

test('browser: bundle sort moves retained files in both layouts without a selection interface',
  {skip:!enabled,timeout:25_000},async()=>{
  const browser=await createBrowser();
  const {ctx,page,errors}=await pageFixture(browser,{width:390,hasTouch:true});
  try {
    page.setDefaultTimeout(4000);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.route('**/api/share-info?*',r=>r.fulfill({json:{bundle:true,files:
      ['alpha.txt','beta.txt'].map(fileName=>({fileName,fileUrl:'/file/'+fileName,fileSize:42}))}}));
    await page.goto(origin+'/share.html?b=fixture');
    const card=page.locator('.share-card');
    const more=card.getByRole('button',{name:'更多选项',exact:true});
    const menu=page.getByRole('menu',{name:'更多选项',exact:true});
    const views=menu.getByRole('group',{name:'视图切换',exact:true});
    const direction=menu.getByRole('menuitem',{name:/排序方向/});
    const openMenu=async()=>{
      await more.tap();await menu.waitFor();
      assert.equal(await more.getAttribute('aria-expanded'),'true');
    };
    const closeMenu=async()=>{
      await more.tap();await menu.waitFor({state:'hidden'});
      assert.equal(await more.getAttribute('aria-expanded'),'false');
    };
    const verifySurface=async(list,expected)=>{
      const names=list.locator('.bitem__name,.bcell__name');
      await names.nth(1).waitFor();
      assert.deepEqual(await names.allTextContents(),expected);
      assert.equal(await card.getByRole('checkbox').count(),0,'bundle no longer exposes per-file or select-all controls');
      assert.equal(await card.getByText('全选',{exact:true}).count(),0);
      assert.equal(await card.getByText(/已选\s*\d+/).count(),0,'no selection feedback remains');
      assert.equal(await card.getByRole('button',{name:/下载所选/}).count(),0);
      for(const name of expected){
        for(const action of ['预览','下载']){
          const button=list.getByRole('button',{name:action+' '+name,exact:true});
          assert.equal(await button.isVisible(),true,'ordinary individual file controls remain available');
          assert.ok(await button.evaluate(el=>Number(getComputedStyle(el).opacity)>0&&Number(getComputedStyle(el.parentElement).opacity)>0),
            'the individual action must be painted, not just present in a hidden overlay');
        }
      }
    };
    let expected=['alpha.txt','beta.txt'];
    for(const selector of ['.blist','.bgrid']){
      if(selector==='.bgrid'){
        await openMenu();
        assert.equal(await views.getByRole('button',{name:'列表',exact:true}).getAttribute('aria-pressed'),'true');
        await views.getByRole('button',{name:'网格',exact:true}).tap();
        await menu.waitFor({state:'hidden'});
        assert.equal(await more.getAttribute('aria-expanded'),'false');
      }
      const list=page.locator(selector);
      await verifySurface(list,expected);
      await openMenu();
      assert.equal(await views.getByRole('button',{name:selector==='.blist'?'列表':'网格',exact:true}).getAttribute('aria-pressed'),'true');
      assert.equal(await views.getByRole('button',{name:selector==='.blist'?'网格':'列表',exact:true}).getAttribute('aria-pressed'),'false');
      assert.match(await direction.innerText(),expected[0]==='alpha.txt'?/升序/:/降序/);
      const result=await list.evaluate(async list=>{
        const [first,second]=list.children;
        const command=[...document.querySelectorAll('.share-menu [role=menuitem]')]
          .find(el=>el.textContent.includes('排序方向'));
        if(!command)throw Error('visible sort direction action is missing');
        command.click();
        await new Promise(requestAnimationFrame);
        return [first===list.lastElementChild,second===list.firstElementChild,first.getAnimations().some(a=>a.transitionProperty==='translate')];
      });
      assert.deepEqual(result,[true,true,true],'sorting must reuse both DOM rows and animate the moved item');
      expected=expected.slice().reverse();
      await verifySurface(list,expected);
      assert.equal(await more.getAttribute('aria-expanded'),'true');
      assert.match(await direction.innerText(),expected[0]==='alpha.txt'?/升序/:/降序/);
      await closeMenu();
    }
    assert.deepEqual(errors,[]);
  } finally {await ctx.close();await browser.close();}
});

test('browser: login cools down only the limited method and retries session confirmation without credentials',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  const {page,ctx,errors}=await pageFixture(browser,{width:320,hasTouch:true});
  try {
    page.setDefaultTimeout(5000);
    let posts=0,checks=0;
    const policy = (await readFile(path.join(ROOT,'_headers'),'utf8')).split('\n/login.html\n')[1]
      .match(/Content-Security-Policy: (.+)/)[1];
    await page.route('**/login.html?*',async r=>r.fulfill({
      body:await readFile(path.join(ROOT,'login.html')),contentType:'text/html',
      headers:{'Content-Security-Policy':policy},
    }));
    await page.route('**/api/auth/passkey',r=>r.fulfill({
      status:429,json:{success:false,error:{code:'PASSKEY_RATE_LIMIT',retryAfterMs:1000}},
    }));
    await page.route('**/api/auth/check',r=>{
      checks++;
      assert.equal(r.request().headers()['x-kvault-session-only'],'1');
      if(checks===2)return r.fulfill({status:503,json:{}});
      return r.fulfill({json:{authenticated:checks>=3,authRequired:true,passkeyAvailable:true}});
    });
    await page.route('**/api/auth/login',r=>{
      posts++;
      assert.equal(r.request().postDataJSON().remember,false);
      return posts===1?r.fulfill({status:429,headers:{'Retry-After':'2'},body:''}):r.fulfill({json:{success:true}});
    });
    const button=page.locator('#loginBtn'),passkey=page.locator('#passkeyLoginBtn');
    await page.goto(origin+'/login.html?redirect='+encodeURIComponent('/folder/..//other.invalid'));
    await passkey.waitFor();
    await passkey.click();
    await page.getByRole('button',{name:/Passkey .*秒后重试/}).waitFor();
    assert.ok(await button.isEnabled());
    await page.locator('#username').fill('fixture');
    await page.locator('#password').fill('fixture');
    await page.locator('#remember').uncheck();
    await page.getByRole('button',{name:'显示密码'}).click();
    await page.getByRole('button',{name:'使用 Passkey 登录'}).waitFor();
    await button.click();
    await page.getByRole('button',{name:/密码登录 .*秒后重试/}).waitFor();
    assert.equal(await page.locator('#password').getAttribute('type'),'password');
    assert.ok(await button.isDisabled());
    assert.ok(await passkey.isEnabled());
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await button.click();
    await page.getByRole('button',{name:'重新检查登录状态'}).click();
    await page.waitForURL(origin+'/');
    assert.equal(posts,2);
    assert.deepEqual(errors,[]);
  }finally{await ctx.close();await browser.close();}
});

test('browser: incomplete password login receipts can be checked without resending credentials',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    for(const withCookie of [true,false]){
      const {ctx,page,errors}=await pageFixture(browser,{width:withCookie?390:1280,hasTouch:withCookie});
      page.setDefaultTimeout(4000);
      try {
        let posts=0,checks=0;
        await page.route('**/api/auth/check',async route=>{
          const req=route.request();
          assert.equal(req.method(),'GET');assert.equal(req.postData(),null);
          assert.equal(req.headers()['x-kvault-session-only'],'1');
          const authenticated=(await req.headerValue('cookie')||'').split('; ').includes('receipt_fixture=accepted');
          checks++;
          return route.fulfill({json:{authenticated,authRequired:true}});
        });
        await page.route('**/api/auth/login',route=>{
          assert.equal(route.request().method(),'POST');posts++;
          return route.fulfill({status:200,contentType:'application/json',
            headers:withCookie?{'Set-Cookie':'receipt_fixture=accepted; Path=/; Secure; HttpOnly; SameSite=Strict'}:{},
            body:withCookie?'{"success":':'{}'});
        });
        await page.route(origin+'/confirmed-login',r=>r.fulfill({contentType:'text/html',body:'confirmed'}));
        await page.goto(origin+'/login.html?redirect=/confirmed-login');
        await page.locator('#username').fill('fixture');await page.locator('#password').fill('fixture');
        await page.locator('#loginBtn').click();
        await page.locator('#errorMessage.show').waitFor();
        assert.equal(await page.locator('#retryCheck').isVisible(),true,'an unreadable receipt must offer a cookie-only check');
        assert.equal(new URL(page.url()).pathname,'/login.html');
        assert.equal(checks,1,'the user chooses when to check');
        await page.getByRole('button',{name:'重新检查登录状态'}).click();
        if(withCookie)await page.waitForURL(origin+'/confirmed-login');
        else {
          await page.getByText(/此浏览器未建立会话/).waitFor();
          assert.equal(new URL(page.url()).pathname,'/login.html');
        }
        assert.equal(checks,2);assert.equal(posts,1);assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
});

test('browser: history ordinary search and type filter keyboard flow',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [320,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light'});
      try {
        page.setDefaultTimeout(5000);
        const source=[{id:'one',name:'校园照片.jpg',url:'/file/photo',size:4,uploadTime:1700000000000,folderPath:'',storageMode:'r2'},
          {id:'two',name:'学习笔记.txt',url:'/file/notes',size:5,uploadTime:1700000000001,folderPath:'',storageMode:'r2'},
          {id:'three',name:'剪辑.mp4',url:'/file/video',size:6,uploadTime:1700000000002,folderPath:'',storageMode:'r2'}];
        await page.addInitScript(rows=>localStorage.setItem('uploadHistory',JSON.stringify(rows)),source);
        await page.goto(origin+'/?view=transfers');
        await page.locator('.ntx-drop').waitFor();
        await page.getByRole('tab',{name:'本机历史',exact:true}).click();
        const history=page.locator('.ntx-history'),rows=history.locator('.ntx-history-card');
        const input=history.getByRole('searchbox',{name:'查找历史'}),clear=history.getByRole('button',{name:'清空查找'});
        const tally=history.locator('.ntx-history-tally');
        await rows.first().waitFor();
        assert.equal(await rows.count(),3);
        assert.equal(await tally.innerText(),'共 3 条');
        await input.fill('校园');
        assert.equal(await rows.count(),1);assert.match(await rows.first().innerText(),/校园照片/);
        await input.press('Escape');
        assert.equal(await input.inputValue(),'','preserve the search input’s native Escape clear');
        await input.fill('校园');
        const field=await input.boundingBox();
        await page.mouse.click(field.x+field.width-9,field.y+field.height/2);
        assert.equal(await input.inputValue(),'校园','the search field must not expose a second native clear action');
        await input.press('Tab');
        assert.equal(await clear.evaluate(el=>el===document.activeElement),true);
        await clear.press('Enter');
        assert.equal(await input.inputValue(),'');
        assert.equal(await input.evaluate(el=>el===document.activeElement),true);
        assert.equal(await rows.count(),3);
        const summary=history.locator('.ntx-history-options>summary');
        await summary.press('Enter');
        const trigger=history.locator('.kv-choice').filter({has:page.locator('#ntx-history-type')}).locator('.kv-choice-trigger');
        await trigger.press('Enter');
        const choices=page.getByRole('radiogroup',{name:'类型',exact:true});
        await choices.getByRole('radio',{name:'图片',exact:true}).click();
        await choices.waitFor({state:'hidden'});
        assert.equal(await rows.count(),1);assert.match(await rows.first().innerText(),/校园照片/);
        assert.equal(await tally.innerText(),'1 / 3 条');
        await input.fill('不存在');
        assert.equal(await rows.count(),0);
        await history.getByText('没有匹配记录。',{exact:true}).waitFor();
        assert.equal(await tally.innerText(),'0 / 3 条');
        await clear.focus();await clear.press('Enter');
        assert.equal(await input.evaluate(el=>el===document.activeElement),true);
        assert.equal(await rows.count(),1,'clearing search retains the type filter');
        await input.fill('不存在');
        const reset=history.getByRole('button',{name:'重置筛选'});
        await reset.press('Enter');
        assert.equal(await rows.count(),3);
        assert.equal(await input.inputValue(),'');
        assert.equal(await input.evaluate(el=>el===document.activeElement),true);
        assert.equal(await tally.innerText(),'共 3 条');
        assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('uploadHistory'))),source);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: selecting ordinary local history does not reformat unchanged visible records',
  {skip:!enabled,timeout:35_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light'});
    try {
      page.setDefaultTimeout(5000);
      const base=1700000000000;
      const source=Array.from({length:500},(_,i)=>({id:'perf-'+i,name:'history-perf-'+i+'.txt',url:'/file/perf-'+i,size:4,uploadTime:base+i,folderPath:'',storageMode:'r2'}));
      await page.addInitScript(rows=>localStorage.setItem('uploadHistory',JSON.stringify(rows)),source);
      await page.goto(origin+'/?view=transfers');
      await page.locator('.ntx-drop').waitFor();
      // Only instrument the ordinary synthetic rows. All originals remain callable.
      await page.evaluate(base=>{
        const counts={family:0,icon:0,date:0};
        for(const [method,field] of [['fileIconFamily','family'],['fileIconClass','icon']]){
          const fn=window.KVault[method];
          window.KVault[method]=function(...args){
            if(String(args[0]).startsWith('history-perf-'))counts[field]++;
            return fn.apply(this,args);
          };
        }
        const original=Date.prototype.toLocaleDateString;
        Date.prototype.toLocaleDateString=function(...args){
          const ms=this.getTime();if(ms>=base&&ms<base+500)counts.date++;
          return original.apply(this,args);
        };
        window.historyFormatCounts=counts;
      },base);
      await page.getByRole('tab',{name:'本机历史',exact:true}).click();
      const history=page.locator('.ntx-history'),rows=history.locator('.ntx-history-card');
      await rows.nth(59).waitFor();await page.evaluate(()=>window.Vue.nextTick());
      const counts=()=>page.evaluate(()=>({...window.historyFormatCounts}));
      const signature=()=>rows.evaluateAll(els=>els.map(row=>({
        name:row.querySelector('.kv-transfer-card__name').textContent,
        family:row.querySelector('.ntx-history-icon').dataset.family,
        icon:row.querySelector('.ntx-history-icon i').className,
        meta:row.querySelector('.ntx-history-meta').textContent
      })));
      const delta=(before,after)=>Object.fromEntries(Object.keys(before).map(k=>[k,after[k]-before[k]]));
      const initial=await counts(),firstPage=await signature();
      assert.equal(firstPage.length,60);
      assert.equal(await history.locator('.ntx-history-tally').innerText(),'共 500 条');
      assert.deepEqual(firstPage.map(r=>r.name),source.slice().reverse().slice(0,60).map(r=>r.name));
      assert.ok(Object.values(initial).every(n=>n>=60),'the counters must observe real initial metadata formatting');
      assert.ok(firstPage.every(r=>r.icon.split(/\s+/).includes('kv-file-icon--'+r.family)&&r.meta.includes('R2')&&r.meta.includes('2023')));
      const writes=[];page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.method()+' '+new URL(r.url()).pathname);});
      const first=rows.nth(0).getByRole('checkbox'),second=rows.nth(1).getByRole('checkbox');
      const steps=[];
      for(const [action,n] of [[()=>first.check(),1],[()=>second.check(),2],[()=>first.uncheck(),1]]){
        const before=await counts();await action();
        await history.getByText('已选 '+n+' 项',{exact:true}).waitFor();
        await page.evaluate(()=>window.Vue.nextTick());
        assert.equal(await rows.locator('input:checked').count(),n);
        steps.push(delta(before,await counts()));
        assert.deepEqual(await signature(),firstPage,'selection changes do not alter visible presentation data');
      }
      const beforePaging=await counts();
      await history.getByRole('button',{name:'显示更多',exact:true}).click();
      await rows.nth(119).waitFor();await page.evaluate(()=>window.Vue.nextTick());
      const paged=await signature(),paging=delta(beforePaging,await counts());
      assert.equal(paged.length,120);assert.deepEqual(paged.slice(0,60),firstPage);
      assert.deepEqual(paged.map(r=>r.name),source.slice().reverse().slice(0,120).map(r=>r.name));
      assert.equal(await rows.locator('input:checked').count(),1);
      assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('uploadHistory'))),source);
      assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      // Print measured red and green counts before the performance gate.
      console.log('ordinary history metadata formatting:',JSON.stringify({initial,steps,paging,visible:[60,120]}));
      assert.deepEqual(steps,Array.from({length:3},()=>({family:0,icon:0,date:0})),
        'selection alone must not repeat icon-family, icon-class or date formatting for unchanged rows');
    }finally{await ctx.close();}
  }finally{await browser.close();}
});


test('browser: local history keyboard expansion reaches the first newly visible record',
  {skip:!enabled,timeout:40_000},async t=>{
  const browser=await createBrowser();
  try{
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light'});
      const size=123,base=1700000000000;
      const source=Array.from({length:size},(_,i)=>({id:'keyboard-'+i,name:'history-keyboard-'+i+'.txt',url:'/file/keyboard-'+i,size:4,uploadTime:base+i,folderPath:'',storageMode:'r2'}));
      const writes=[];page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.method()+' '+new URL(r.url()).pathname);});
      try{
        page.setDefaultTimeout(5000);
        await page.addInitScript(rows=>localStorage.setItem('uploadHistory',JSON.stringify(rows)),source);
        await page.goto(origin+'/?view=transfers');
        await page.getByRole('tab',{name:'本机历史',exact:true}).click();
        const history=page.locator('.ntx-history'),rows=history.locator('.ntx-history-card');
        const more=history.getByRole('button',{name:'显示更多',exact:true});
        const focusLabel=()=>page.evaluate(()=>{
          const el=document.activeElement;return el===document.body?'BODY':el?.getAttribute('aria-label')||el?.textContent.trim()||el?.tagName;
        });
        const hasFocus=loc=>loc.evaluate(el=>el===document.activeElement);
        await more.waitFor();assert.equal(await rows.count(),60);
        await more.focus();await page.keyboard.press('Enter');
        await rows.nth(119).waitFor();await page.evaluate(()=>window.Vue.nextTick());
        assert.equal(await rows.count(),120);
        const first=rows.nth(60);
        const firstLabel=await focusLabel(),afterFirst=await hasFocus(first.getByRole('checkbox'));
        await page.keyboard.press('Tab');
        const tabLabel=await focusLabel(),afterTab=await hasFocus(first.locator('.ntx-history-link'));
        await more.focus();await page.keyboard.press('Enter');
        await rows.nth(122).waitFor();await page.evaluate(()=>window.Vue.nextTick());
        assert.equal(await rows.count(),123);assert.equal(await more.count(),0);
        const lastLabel=await focusLabel(),afterLast=await hasFocus(rows.nth(120).getByRole('checkbox'));
        assert.deepEqual(await rows.locator('.kv-transfer-card__name').allTextContents(),source.slice().reverse().map(r=>r.name));
        assert.equal(await rows.locator('input:checked').count(),0,'paging never chooses a record');
        assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('uploadHistory'))),source);
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
        console.log('history paging keyboard:',width,JSON.stringify({firstLabel,tabLabel,lastLabel,afterFirst,afterTab,afterLast}));
        assert.deepEqual([afterFirst,afterTab,afterLast],[true,true,true],
          'new history rows must remain in the forward keyboard sequence even on the final page');
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: existing Office formats remain documents in ordinary local history',
  {skip:!enabled,timeout:35_000},async t=>{
  const browser=await createBrowser();
  try {
    const formatGroups={
      document:['doc','docx','docm','dot','dotx','dotm','odt','fodt'],
      spreadsheet:['xls','xlsx','xlsm','xlsb','xlt','xltx','xltm','ods','fods'],
      presentation:['ppt','pptx','pptm','pps','ppsx','ppsm','pot','potx','potm','odp','fodp'],
      image:['jpg'],file:['unknown'],
    };
    const expected=Object.fromEntries(Object.entries(formatGroups).flatMap(([family,extensions])=>
      extensions.map(ext=>['普通文件.'+ext.toUpperCase(),family])));
    const source=Object.keys(expected).map((name,i)=>({id:'office-'+i,name,url:'/file/office-'+i,
      size:1024+i,uploadTime:1700000000000+i,folderPath:'',storageMode:'r2'}));
    for(const width of [320,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light'});
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(rows=>localStorage.setItem('uploadHistory',JSON.stringify(rows)),source);
        await page.goto(origin+'/?view=transfers');
        await page.getByRole('tab',{name:'本机历史',exact:true}).click();
        const history=page.locator('.ntx-history'),rows=history.locator('.ntx-history-card');
        const tally=history.locator('.ntx-history-tally');
        await rows.first().waitFor();
        assert.equal(await rows.count(),source.length);
        const names=()=>rows.locator('.kv-transfer-card__name').allTextContents();
        const actual=await rows.evaluateAll(els=>Object.fromEntries(els.map(row=>{
          const icon=row.querySelector('.ntx-history-icon'),family=icon.dataset.family;
          return [row.querySelector('.kv-transfer-card__name').textContent,
            icon.querySelector('i').classList.contains('kv-file-icon--'+family)?family:'missing-icon'];
        })));
        await history.locator('.ntx-history-options>summary').click();
        const trigger=history.locator('.kv-choice').filter({has:page.locator('#ntx-history-type')}).locator('.kv-choice-trigger');
        const pick=async label=>{
          await trigger.click();
          const choices=page.getByRole('radiogroup',{name:'类型',exact:true});
          await choices.getByRole('radio',{name:label,exact:true}).click();
          await choices.waitFor({state:'hidden'});
          return (await names()).sort();
        };
        const documentNames=await pick('文档');
        const documentTally=await tally.innerText();
        const imageNames=await pick('图片');
        const otherNames=await pick('其他');
        const expectedDocuments=Object.entries(expected).filter(([,family])=>
          ['document','spreadsheet','presentation'].includes(family)).map(([name])=>name).sort();
        assert.deepEqual({icons:actual,documents:documentNames,documentTally,images:imageNames,other:otherNames},{
          icons:expected,documents:expectedDocuments,documentTally:expectedDocuments.length+' / '+source.length+' 条',
          images:['普通文件.JPG'],other:['普通文件.UNKNOWN'],
        });
        assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('uploadHistory'))),source);
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: local history removal confirmation is keyboard reachable and restores focus',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:'light'});
      try {
        page.setDefaultTimeout(5000);
        await page.emulateMedia({reducedMotion:width===390?'reduce':'no-preference'});
        const source=Array.from({length:12},(_,i)=>({id:'local-'+i,name:'ordinary-'+i+'.txt',url:'/file/ordinary-'+i,size:4,uploadTime:1700000000000+i,folderPath:'docs',storageMode:'r2'}));
        await page.addInitScript(rows=>localStorage.setItem('uploadHistory',JSON.stringify(rows)),source);
        await page.goto(origin+'/?view=transfers');
        await page.locator('.ntx-drop').waitFor();
        await page.getByRole('tab',{name:'本机历史',exact:true}).click();
        const history=page.locator('.ntx-history'), rows=history.locator('.ntx-history-card');
        await rows.first().waitFor();
        assert.equal(await rows.count(),12);
        const nonReadRequests=[];
        page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))nonReadRequests.push(r.method()+' '+new URL(r.url()).pathname);});
        const first=rows.first(), opening=first.getByRole('button',{name:'移除本机记录',exact:true});
        const confirmation=history.getByRole('group',{name:'确认移除本机记录',exact:true});
        const keep=confirmation.getByRole('button',{name:'保留',exact:true}), remove=confirmation.getByRole('button',{name:'确认移除',exact:true});
        const savedRows=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('uploadHistory')));
        const focused=loc=>loc.evaluate(el=>document.activeElement===el);
        await opening.focus(); await page.keyboard.press('Enter'); await keep.waitFor();
        await page.evaluate(()=>window.Vue.nextTick());
        const opensOnKeep=await focused(keep), openLabel=await page.evaluate(()=>document.activeElement?.textContent?.trim());
        assert.deepEqual(await savedRows(),source,'opening does not remove local records');
        await keep.focus(); await page.keyboard.press('Enter'); await confirmation.waitFor({state:'detached'});
        await page.evaluate(()=>window.Vue.nextTick());
        const staysOnOrigin=await focused(opening), cancelLabel=await page.evaluate(()=>document.activeElement?.tagName);
        assert.deepEqual(await savedRows(),source,'cancel leaves local records untouched');
        // Filtering dismisses the review without pulling focus away from the search field.
        await opening.focus();await page.keyboard.press('Enter');await keep.waitFor();
        const search=history.getByPlaceholder('文件名或链接');
        await search.focus();await search.fill('ordinary-');await confirmation.waitFor({state:'detached'});
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(search));
        assert.deepEqual(await savedRows(),source);
        await search.fill('');
        await opening.focus(); await page.keyboard.press('Enter'); await remove.waitFor();
        await remove.focus(); await page.keyboard.press('Enter'); await confirmation.waitFor({state:'detached'});
        await page.waitForFunction(()=>document.querySelectorAll('.ntx-history-card').length===11);
        await page.evaluate(()=>window.Vue.nextTick());
        const confirmedOnTitle=await focused(history.getByRole('heading',{name:'上传记录',exact:true})), confirmLabel=await page.evaluate(()=>document.activeElement?.tagName);
        assert.deepEqual(await savedRows(),source.slice(0,-1),'only the confirmed local row is removed');
        assert.deepEqual({opensOnKeep,staysOnOrigin,confirmedOnTitle},{opensOnKeep:true,staysOnOrigin:true,confirmedOnTitle:true},JSON.stringify({openLabel,cancelLabel,confirmLabel}));
        // All explicit history removal entry points share the same focus contract.
        await rows.nth(0).getByRole('checkbox').check();
        await rows.nth(1).getByRole('checkbox').check();
        const batch=history.getByRole('button',{name:'移除所选本机记录',exact:true});
        await batch.focus();await page.keyboard.press('Enter');await keep.waitFor();
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(keep));
        await page.keyboard.press('Escape'); await confirmation.waitFor({state:'detached'});
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(batch));
        assert.deepEqual(await savedRows(),source.slice(0,-1));
        assert.equal(await rows.locator('input:checked').count(),2);
        await batch.focus();await page.keyboard.press('Enter');await remove.waitFor();
        await remove.focus();await page.keyboard.press('Enter');await confirmation.waitFor({state:'detached'});
        await page.waitForFunction(()=>document.querySelectorAll('.ntx-history-card').length===9);
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(history.getByRole('heading',{name:'上传记录',exact:true})));
        assert.deepEqual(await savedRows(),source.slice(0,-3));
        await history.getByText('维护本机记录',{exact:true}).click();
        const clear=history.getByRole('button',{name:'清空本机历史…',exact:true});
        await clear.focus();await page.keyboard.press('Enter');await keep.waitFor();
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(keep));
        await page.keyboard.press('Escape');await confirmation.waitFor({state:'detached'});
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(clear));
        assert.deepEqual(await savedRows(),source.slice(0,-3));
        await clear.focus();await page.keyboard.press('Enter');await remove.waitFor();
        await remove.focus();await page.keyboard.press('Enter');
        await history.getByText('还没有本机上传记录。',{exact:true}).waitFor();
        await page.evaluate(()=>window.Vue.nextTick());assert.ok(await focused(history.getByRole('heading',{name:'上传记录',exact:true})));
        assert.deepEqual(await savedRows(),[]);
        assert.deepEqual(nonReadRequests,[],'local history removal never performs a network mutation');
        assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: long-pressing file or folder entries enters multi-select without opening, while drag cancels',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const [width,view,pointerType] of [[390,'list','touch'],[1440,'grid','mouse']])await t.test(`${width} ${view} ${pointerType}`,async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width,theme:width<960?'dark':'light',hasTouch:pointerType==='touch'});
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(mode=>{
          localStorage.setItem('adminViewMode',mode);
          window.__openedQuickLook=0;
          Object.defineProperty(window,'KVaultQuickLook',{
            configurable:true,
            get(){return {open(){window.__openedQuickLook++;},close(){}};},
            set(){},
          });
        },view);
        await page.route('**/api/manage/folders*',r=>r.fulfill({json:{folders:[{path:'资料',fileCount:1}]}}));
        await page.route('**/api/manage/list?*',r=>r.fulfill({json:{success:true,keys:[
          {name:'alpha.txt',metadata:{fileName:'alpha.txt',mimeType:'text/plain',folderPath:'',storageType:'r2',TimeStamp:2000,fileSize:12}},
          {name:'beta.txt',metadata:{fileName:'beta.txt',mimeType:'text/plain',folderPath:'',storageType:'r2',TimeStamp:1000,fileSize:24}},
        ],after:null}}));
        await page.goto(origin+'/?view=files');
        const shell=page.locator('.nf-browser');
        const alpha=shell.locator('.nf-entry[data-ql-key="alpha.txt"]');
        const beta=shell.locator('.nf-entry[data-ql-key="beta.txt"]');
        const folder=shell.locator('.nf-entry.nf-dir');
        const done=shell.getByRole('button',{name:'退出选择'});
        const bar=shell.getByRole('group',{name:'批量操作',exact:true});
        await alpha.waitFor();
        const folderMain=folder.locator('.nf-main');
        await folderMain.waitFor();
        const folderButtonState=()=>folderMain.evaluate(el=>({
          label:el.getAttribute('aria-label'),title:el.getAttribute('title'),pressed:el.getAttribute('aria-pressed'),
        }));
        const modeBefore=await folderButtonState();

        // Dragging past tolerance cancels long-press and never enters selection mode.
        await alpha.evaluate((el,type)=>{
          const main=el.querySelector('.nf-main'), box=main.getBoundingClientRect();
          const x=box.left+box.width/2, y=box.top+box.height/2;
          main.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,isPrimary:true,button:0,pointerId:1,pointerType:type,clientX:x,clientY:y}));
          main.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,cancelable:true,isPrimary:true,pointerId:1,pointerType:type,clientX:x,clientY:y+24}));
        },pointerType);
        await page.waitForTimeout(430);
        await alpha.evaluate((el,type)=>{
          el.querySelector('.nf-main').dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true,isPrimary:true,pointerId:1,pointerType:type}));
        },pointerType);
        assert.equal(await bar.count(),0,'moving beyond tolerance must cancel long-press');

        // Holding still triggers multi-select, selects the pressed entry, and swallows the trailing click.
        await alpha.evaluate((el,type)=>{
          const main=el.querySelector('.nf-main'), box=main.getBoundingClientRect();
          const x=box.left+box.width/2, y=box.top+box.height/2;
          main.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,isPrimary:true,button:0,pointerId:2,pointerType:type,clientX:x,clientY:y}));
        },pointerType);
        await done.waitFor();
        await bar.waitFor();
        const contextDefaultPrevented=await alpha.evaluate((el,type)=>{
          const main=el.querySelector('.nf-main');
          const menu=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:type==='mouse'?2:0});
          const notPrevented=main.dispatchEvent(menu);
          main.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,cancelable:true,isPrimary:true,pointerId:2,pointerType:type}));
          main.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}));
          return !notPrevented;
        },pointerType);
        assert.equal(contextDefaultPrevented,pointerType==='touch','touch long-press suppresses native context menu while desktop mouse keeps it');
        assert.equal(await page.evaluate(()=>window.__openedQuickLook),0,'trailing click after long-press must not open preview');
        assert.ok(await shell.getByRole('checkbox',{name:'批量选择：alpha.txt'}).isChecked());
        assert.equal(await shell.locator('.nf-selection-header [role=status] > span').first().innerText(),'已选 1 项');

        const modeSelecting=await folderButtonState();

        // Tapping another file and a folder adds them to multi-selection.
        await beta.locator('.nf-main').click();
        await folder.locator('.nf-main').click();
        assert.equal(await shell.locator('.nf-selection-header [role=status] > span').first().innerText(),'已选 3 项');
        assert.ok(await shell.getByRole('checkbox',{name:'批量选择：beta.txt'}).isChecked());
        assert.ok(await shell.getByRole('checkbox',{name:'批量选择：资料'}).isChecked());
        assert.equal(await page.evaluate(()=>window.__openedQuickLook),0);

        const modeChosen=await folderButtonState();

        // Exiting selection mode restores normal click-to-preview behavior.
        await done.click();
        await bar.waitFor({state:'detached'});
        const modeRestored=await folderButtonState();
        await beta.locator('.nf-main').click();
        assert.equal(await page.evaluate(()=>window.__openedQuickLook),1);
        assert.deepEqual(errors,[]);
        const semanticStates=[modeBefore,modeSelecting,modeChosen,modeRestored];
        console.log('folder primary action:',width,JSON.stringify(semanticStates));
        assert.deepEqual(semanticStates,[
          {label:'打开文件夹 资料',title:'打开 资料',pressed:null},
          {label:'选择文件夹 资料',title:'选择 资料',pressed:'false'},
          {label:'选择文件夹 资料',title:'取消选择 资料',pressed:'true'},
          {label:'打开文件夹 资料',title:'打开 资料',pressed:null},
        ],'folder primary button must describe its actual selection action and state');
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: upload directory pagination keeps keyboard focus in the new folders',
  {skip:!enabled,timeout:45_000},async t=>{
  const browser=await createBrowser();
  try {
    for(const width of [390,1440])await t.test(String(width),async()=>{
      const {page,ctx,errors}=await pageFixture(browser,{width});
      try {
        page.setDefaultTimeout(5000);
        const name=i=>'示例目录 '+String(i).padStart(2,'0');
        const folders=Array.from({length:83},(_,i)=>({path:name(i+1)}));
        let directoryReads=0;const writes=[];
        page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
        await page.route('**/api/manage/folders*',r=>{directoryReads++;return r.fulfill({json:{folders}});});
        await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
        await page.goto(origin+'/?view=transfers');
        const opener=page.getByRole('button',{name:'选择上传目录，当前：根目录',exact:true});
        await opener.waitFor();await opener.focus();await page.keyboard.press('Enter');
        const dialog=page.getByRole('dialog',{name:'选择上传目录',exact:true});
        const list=dialog.getByRole('group',{name:'选择目标目录'}), more=list.getByRole('button',{name:'显示更多目录',exact:true});
        const rows=list.locator('.kv-command-item');
        await more.waitFor();assert.equal(await rows.count(),40);
        const admittedReads=directoryReads;
        const focusText=()=>page.evaluate(()=>document.activeElement===document.body?'BODY':document.activeElement?.textContent?.trim()||document.activeElement?.tagName||'');
        await more.focus();await page.keyboard.press('Enter');
        await list.getByRole('button',{name:name(80),exact:true}).waitFor();
        assert.equal(await rows.count(),80);
        const afterFirst=await focusText();await page.keyboard.press('Tab');const afterTab=await focusText();
        await more.focus();await page.keyboard.press('Enter');
        await list.getByRole('button',{name:name(83),exact:true}).waitFor();
        assert.equal(await rows.count(),83);assert.equal(await more.count(),0);
        const afterLast=await focusText();
        assert.deepEqual({afterFirst,afterTab,afterLast},{afterFirst:name(41),afterTab:name(42),afterLast:name(81)},'the whole new page remains reachable in forward keyboard order');
        assert.equal(await dialog.locator('[aria-current=location]').innerText(),'根目录','showing folders never selects one');
        await page.keyboard.press('Enter');
        await dialog.locator('[aria-current=location]').getByText(name(81),{exact:true}).waitFor();
        await dialog.getByRole('button',{name:'选择此目录',exact:true}).click();
        await page.getByRole('button',{name:'选择上传目录，当前：'+name(81),exact:true}).waitFor();
        assert.equal(await dialog.count(),0);assert.equal(directoryReads,admittedReads,'paging and selecting a destination are local');
        assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
      }finally{await ctx.close();}
    });
  }finally{await browser.close();}
});

test('browser: an older paused local download stays visible above completed transfer history',
  {skip:!enabled,timeout:30_000},async()=>{
  const browser=await createBrowser();
  try {
    const {page,ctx,errors}=await pageFixture(browser,{width:390,theme:'light',hasTouch:true});
    try {
      page.setDefaultTimeout(5000);
      const writes=[];page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
      await page.route('**/api/manage/upload/options',r=>r.fulfill({json:{options:[{id:'r2',label:'R2',maxBytes:1048576,directThreshold:65536,supportsChunkUpload:true}]}}));
      await page.goto(origin+'/?view=transfers');await page.locator('.ntx-drop').waitFor();
      await page.evaluate(async()=>{
        const center=window.KVaultTransferCenter;window.resumeClicks=0;
        const paused=center.begin({kind:'download',name:'较早暂停.bin',status:'running',total:32*1024**2,bytes:8*1024**2,
          onResume:()=>{window.resumeClicks++;paused.update({status:'running',detail:'正在下载'});}});
        paused.update({status:'paused',detail:'已暂停，已完成的分片会保留'});
        // Ordinary receipts are newer than the still-pending task.
        await new Promise(resolve=>setTimeout(resolve,12));
        for(let i=0;i<65;i++)center.begin({kind:'download',name:'已完成'+i+'.txt',total:4,bytes:4}).finish({status:'done'});
        center.begin({kind:'download',name:'当前下载.bin',status:'running',total:4,bytes:1});
      });
      const list=page.getByRole('list',{name:'下载与其他传输'}), rows=list.getByRole('listitem');
      await list.getByText('当前下载.bin',{exact:true}).waitFor();assert.equal(await rows.count(),60);
      const paused=rows.filter({hasText:'较早暂停.bin'});
      assert.equal(await paused.count(),1,'a pending local paused download must not be hidden by the first page of completed history');
      const names=await rows.locator('.kv-transfer-card__name').allTextContents();
      const completedOrder=await page.evaluate(()=>window.KVaultTransferCenter.list().filter(r=>r.status==='done').map(r=>r.name));
      assert.deepEqual(names,['当前下载.bin','较早暂停.bin',...completedOrder.slice(0,58)]);
      assert.match(await paused.innerText(),/已暂停.*已下载 8.0 MiB \/ 32.0 MiB/s);
      assert.doesNotMatch(await paused.innerText(),/MiB\/s|剩余约/);
      const resume=paused.getByRole('button',{name:'继续',exact:true});await resume.tap();
      await paused.getByText('进行中',{exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.resumeClicks),1);
      await page.getByRole('button',{name:'显示更多任务',exact:true}).click();assert.equal(await rows.count(),67);
      assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    }finally{await ctx.close();}
  }finally{await browser.close();}
});
