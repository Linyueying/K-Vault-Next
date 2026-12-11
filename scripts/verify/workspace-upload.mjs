// Real disposable loopback Pages Functions and local R2/D1/KV. The interceptor
// pauses or interrupts delivery only; every committed byte hits workerd.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

const repo = resolve(process.argv[2] || '.');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pathOf = request => new URL(request.url()).pathname;
const origin = request => new URL(request.url()).origin;
const upload = '/api/manage/upload';
const destination = 'phase3-upload-fixture';
const route = '/?view=uploads&folder=' + destination;
const via = (page, tail) => page.waitForResponse(r => pathOf(r) === upload + '/' + tail && r.request().method() === 'POST');
const listing = folder => '/api/manage/list?folderPath=' + encodeURIComponent(folder);
const nav = (page, name) => page.getByRole('navigation',{name:'工作台'}).getByRole('link', {name,exact:true});
const choose = async (page, name, bytes) => {
  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', {name:'选择文件',exact:true}).click();
  await (await picker).setFiles({name, mimeType:'application/octet-stream', buffer:bytes});
};
async function readFile(ctx, src, name, folder, expected) {
  assert.match(src, /^\/file\//);
  const list = await ctx.request.get(listing(folder));
  assert.equal(list.status(), 200);
  const matches = (await list.json()).keys.filter(row => row.metadata.fileName === name && row.metadata.folderPath === folder);
  assert.equal(matches.length, 1, 'one publication in the intended directory');
  const raw = await ctx.request.get(src);
  assert.equal(raw.status(), 200);
  const bytes = await raw.body();
  assert.deepEqual([bytes.length, digest(bytes)], [expected.length, digest(expected)]);
  return {bytes:bytes.length,sha256:digest(bytes)};
}
function trackErrors(page) {
  const errors=[];
  page.on('pageerror', error => errors.push(error.message));
  return errors;
}
async function localScenario(env, width, theme) {
  const page = await env.adminContext.newPage();
  const errors=trackErrors(page);
  const readyFiles = page.getByRole('button', {name:'选择文件',exact:true});
  const transferRequests = [], assetPaths = new Set();
  page.on('response', res => { if (res.ok() && pathOf(res).startsWith('/assets/')) assetPaths.add(pathOf(res)); });
  page.on('request', req => {
    if (origin(req) !== env.origin) errors.push('non-loopback request');
    if (req.method()==='POST' && (pathOf(req)==='/upload' || pathOf(req).startsWith(upload+'/')))
      transferRequests.push(pathOf(req));
  });
  try {
    await page.setViewportSize({width,height:810});
    await page.addInitScript(({theme}) => {
      localStorage.setItem('theme', theme);
      localStorage.setItem('storageMode', 'r2');
      localStorage.setItem('kvChunkLaunchSeen:v1', '1');
    }, {theme});
    const slow = Promise.withResolvers();
    const capture = async req => { await slow.promise; await req.continue(); };
    const folderRead = url => url.pathname==='/api/manage/folders';
    await page.route(folderRead, capture, {times:1});
    try {
      await page.goto(env.origin + route);
      await readyFiles.waitFor();
      assert.equal(await readyFiles.isDisabled(), true, 'folder route cannot fall back to root');
      await page.getByText('正在确认上传目录…').waitFor();
    } finally { slow.resolve(); }
    await page.waitForFunction(name => !document.querySelector('.upload-zone__cta:disabled') &&
      document.querySelector('.upload-destination__folder strong')?.textContent === name, destination);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme),theme);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    for (const path of [
      '/assets/vendor/fontawesome/css/all.min.css', '/assets/css/design-system.css',
      '/assets/css/theme.css', '/assets/css/product-controls.css',
      '/assets/js/product-controls.js', '/assets/js/product-corner-path.js',
    ]) assert.ok(assetPaths.has(path), 'cold uploads must load ' + path);
    assert.equal(assetPaths.has('/assets/js/home-workbench.js'),false);
    const appearance=await page.locator('.upload-zone').evaluate(zone=>({
      tokens:!!getComputedStyle(document.documentElement).getPropertyValue('--sp-4').trim(),
      icon:getComputedStyle(zone.querySelector('.upload-zone__icon i'),'::before').fontFamily,
      radius:parseFloat(getComputedStyle(zone).borderTopLeftRadius),
      controls:typeof window.KVaultControls?.installVue==='function',
    }));
    assert.equal(appearance.tokens,true);
    assert.equal(appearance.controls,true);
    assert.match(appearance.icon,/Font Awesome/);
    assert.ok(appearance.radius>0);


    const bytes=Buffer.from('phase3 direct '+theme+' '+width), name='workbench-'+theme+'-'+width+'.txt';
    const hold=Promise.withResolvers(), release=Promise.withResolvers();
    const direct = url => url.pathname===upload+'/direct';
    const holdResponse = async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch(); // Workerd storage first, then hold the browser receipt.
      hold.resolve(response);
      await release.promise;
      await route.fulfill({response}).catch(() => {});
    };
    await page.route(direct, holdResponse, {times:1});
    const receipt=via(page,'direct');
    void receipt.catch(() => {});
    let response;
    try {
      await choose(page, name, bytes);
      assert.equal((await hold.promise).status(), 200);
      const documentTime=await page.evaluate(() => performance.timeOrigin);
      await nav(page,'设置').click();
      await page.waitForURL(url => url.searchParams.get('view')==='settings');
      const clipboardCaught=await page.evaluate(() => {
        const data=new DataTransfer();
        data.items.add(new File(['do not send'],'hidden-upload-paste.txt',{type:'text/plain'}));
        return !document.body.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      });
      assert.equal(clipboardCaught,false,'a hidden uploader cannot capture paste in settings');
      await nav(page,'首页').click();
      await page.waitForURL(url => !url.searchParams.has('view'));
      assert.equal(await page.locator('#upload-workspace-app').isVisible(), false);
      await page.goBack();
      await page.goBack();
      await readyFiles.waitFor();
      assert.equal(await page.evaluate(() => performance.timeOrigin),documentTime);
      assert.equal(new URL(page.url()).searchParams.get('folder'),destination);
      assert.equal(transferRequests.filter(p=>p===upload+'/direct').length,1);
      const [observer]=await Promise.all([page.waitForEvent('popup'),
        page.getByRole('link',{name:'在新标签页查看全部传输'}).click()]);
      try {
        await observer.waitForURL('**/admin/transfers');
        const row=observer.locator('[data-section="transfers"]').getByRole('listitem').filter({hasText:name});
        await row.waitFor();
        assert.equal(await row.getByRole('button',{name:/^(暂停|取消|继续)$/}).count(),0);
        assert.equal(await observer.evaluate(()=>window.KVaultTransferCenter.list().some(row => row.local)),false);
      } finally { await observer.close(); }
      release.resolve();
      response=await receipt;
    } finally { release.resolve(); }
    const [file] = await response.json();
    await page.locator('.row__title[title="'+name+'"]').waitFor();
    assert.equal(transferRequests.filter(p=>p===upload+'/direct').length,1);

    // Malformed or nonexistent deep links cannot upload to the root.
    await page.goto(env.origin + '/?view=uploads&folder=nonexistent-fixture');
    await page.getByText('找不到上传目录，请重新确认或选择根目录').waitFor();
    assert.equal(await readyFiles.isDisabled(), true);
    await page.getByRole('button',{name:'选择根目录',exact:true}).click();
    await page.waitForFunction(() => !document.querySelector('.upload-zone__cta:disabled'));
    assert.equal(await page.locator('.upload-destination__folder strong').textContent(),'根目录');
    assert.deepEqual(errors,[]);
    return {width, theme, direct:await readFile(env.adminContext,file.src,name,destination,bytes)};
  } finally { await page.close(); }
}
async function chunkScenario(env) {
  const page=await env.adminContext.newPage();
  await page.setViewportSize({width:360,height:810});
  await page.addInitScript(() => {
    localStorage.setItem('storageMode','r2');
    localStorage.setItem('kvChunkLaunchSeen:v1','1');
  });
  const inits=[], completion=[];
  const errors=trackErrors(page);
  let gate;
  const chunkPath=url=>url.pathname===upload+'/chunk';
  await page.route(chunkPath, async route => {
    const held=gate;
    if (held && Number(new URL(route.request().url()).searchParams.get('chunkIndex'))>0) {
      held.blocked.resolve();
      await held.release.promise;
      return route.abort('connectionreset').catch(()=>{});
    }
    return route.continue();
  });
  page.on('response', async res=>{
    if(res.status()!==200 || res.request().method()!=='POST')return;
    if(pathOf(res)===upload+'/init')inits.push(await res.json());
    if(pathOf(res)===upload+'/complete')completion.push(await res.json());
  });
  const first=()=>page.waitForResponse(r=>pathOf(r)===upload+'/chunk' && new URL(r.url()).searchParams.get('chunkIndex')==='0' && r.status()===200);
  const newHold=()=>{gate={blocked:Promise.withResolvers(),release:Promise.withResolvers()};return gate;};
  try {
    await page.goto(env.origin+route);
    await page.waitForFunction(() => !document.querySelector('.upload-zone__cta:disabled') &&
      !!document.querySelector('.upload-destination__folder strong'));
    const bytes=Buffer.alloc(21*1024*1024+9,17);
    const name='workbench-resume-fixture.bin', canceled='workbench-cancel-fixture.bin';
    const hold=newHold(), firstPart=first();
    await choose(page,name,bytes);
    await Promise.all([firstPart,hold.blocked.promise]);
    const row=page.locator('.task').filter({hasText:name});
    await row.getByRole('button',{name:'暂停',exact:true}).click();
    await row.getByRole('button',{name:'继续上传',exact:true}).waitFor();
    gate=undefined; hold.release.resolve();
    const received=via(page,'complete');
    await row.getByRole('button',{name:'继续上传',exact:true}).click();
    const response=await received;
    assert.equal(response.status(),200);
    const result=await response.json();
    await page.locator('.row__title[title="'+name+'"]').waitFor();
    assert.ok(inits.length>=2 && inits[0].uploadId && inits[0].uploadId===inits.at(-1).uploadId);
    const verified=await readFile(env.adminContext,result.src,name,destination,bytes);
    const second=newHold(), firstCancelPart=first();
    await choose(page,canceled,bytes);
    await Promise.all([firstCancelPart,second.blocked.promise]);
    const cancelRow=page.locator('.task').filter({hasText:canceled});
    await cancelRow.getByRole('button',{name:'暂停',exact:true}).click();
    await cancelRow.getByRole('button',{name:'取消上传',exact:true}).click();
    const confirmation=page.getByRole('alertdialog');
    if(await confirmation.isVisible())await confirmation.locator('button').last().click();
    gate=undefined;second.release.resolve();
    await cancelRow.waitFor({state:'hidden'});
    await page.reload();
    await page.locator('.upload-destination').waitFor();
    assert.equal(await cancelRow.count(),0);
    const list=await env.adminContext.request.get(listing(destination));
    assert.equal(list.status(),200);
    assert.equal((await list.json()).keys.filter(row=>row.metadata.fileName===canceled).length,0);
    assert.equal(completion.length,1);
    assert.deepEqual(errors,[]);
    return {...verified,resumedOriginal:true,canceledNotPublished:true};
  } finally { gate?.release.resolve();await page.close(); }
}
async function directoryScenario(env) {
  const page=await env.adminContext.newPage();
  const files={'workbench-directory-first.txt':'one entry', 'workbench-directory-second.txt':'nested entry'};
  try {
    await page.addInitScript(() => {
      localStorage.setItem('storageMode','r2');
      localStorage.setItem('kvChunkLaunchSeen:v1','1');
    });
    await page.goto(env.origin+route);
    await page.locator('.upload-destination').waitFor();
    const accepted=[];
    page.on('response',async response=>{
      if (pathOf(response)===upload+'/direct' && response.status()===200 && response.request().method()==='POST') {
        accepted.push(response.json());
      }
    });
    const dropped=await page.locator('.upload-zone').evaluate((zone, items) => {
      // Synthetic browser input models the directory breadcrumb API; the
      // resulting files leave Chromium through the real Worker/R2 stack.
      const leaf=(name, content)=>({isFile:true,file: callback=>queueMicrotask(()=>callback(new File([content],name)))});
      const directory=(name, children)=>({name,isDirectory:true,createReader(){
        let read=false;return {readEntries(callback) {
          const batch=read?[]:children;read=true;queueMicrotask(()=>callback(batch));
        }};
      }});
      const [first, second] = Object.entries(items);
      const root=directory('workbench-folder',[leaf(...first),directory('nested',[leaf(...second),leaf('.DS_Store','ignore')])]);
      const data=new DataTransfer();
      Object.defineProperty(data,'items',{value:[{kind:'file',webkitGetAsEntry:()=>root}]});
      return !zone.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
    },files);
    assert.equal(dropped,true);
    for(const name of Object.keys(files)) await page.locator('.row__title[title="'+name+'"]').waitFor();
    assert.equal(accepted.length,2);
    const keys = new Set((await Promise.all(accepted)).flat().map(file => decodeURIComponent(file.src.slice('/file/'.length))));
    const index = await env.adminContext.request.get(listing(destination));
    assert.equal(index.status(),200);
    const rows = (await index.json()).keys.filter(row => keys.has(row.name));
    assert.deepEqual(rows.map(row=>row.metadata.fileName).sort(),Object.keys(files).sort());
    const result={};
    for(const row of rows) {
      const name=row.metadata.fileName;
      const src='/file/'+encodeURIComponent(row.name);
      result[name]=await readFile(env.adminContext,src,name,destination,Buffer.from(files[name]));
    }
    return result;
  } finally { await page.close(); }
}

async function expiredOwnerScenario(env) {
  const page=await env.adminContext.newPage();
  const captured=Promise.withResolvers(), release=Promise.withResolvers();
  const name='workbench-late-receipt.txt', refused='workbench-expired-no-publication.txt';
  const bytes=Buffer.from('owned receipt accepted before logout');
  const direct=url=>url.pathname===upload+'/direct';
  let calls=0, guestFallback=0;
  await page.route(direct, async route => {
    if (route.request().method()!=='POST' || ++calls!==1) return route.continue();
    const response=await route.fetch();
    captured.resolve(response);
    await release.promise;
    await route.fulfill({response}).catch(() => {});
  });
  page.on('request', req => {
    if (pathOf(req)==='/upload' && req.method()==='POST') guestFallback++;
  });
  try {
    await page.addInitScript(() => {
      localStorage.setItem('storageMode','r2');
      localStorage.setItem('parallelUpload','1');
      localStorage.setItem('kvChunkLaunchSeen:v1','1');
    });
    await page.goto(env.origin+route);
    await page.locator('.upload-destination').waitFor();
    await choose(page,name,bytes);
    const serverReceipt=await captured.promise;
    assert.equal(serverReceipt.status(),200);
    const [output]=await serverReceipt.json();
    assert.equal((await env.adminContext.request.post('/api/auth/logout')).status(),200);
    assert.equal((await (await env.adminContext.request.get('/api/auth/check')).json()).authenticated,false);
    const denied=page.waitForResponse(r=>pathOf(r)===upload+'/direct' && r.status()===401);
    await choose(page,refused,Buffer.from('must not use guest privileges'));
    await denied;
    // After a definitive authorization failure, never render the prior queue to guests.
    await page.getByRole('link',{name:/重新登录|登录工作台|在新标签页登录/}).first().waitFor();
    assert.equal(await page.locator('.row__title[title="'+name+'"]').count(),0);
    release.resolve();
    await page.waitForFunction(name => window.KVaultTransferRecords.list().some(
      row => row.name===name && row.status==='success'),name);
    assert.equal(await page.locator('.row__title[title="'+name+'"]').count(),0);
    assert.equal(guestFallback,0);
    assert.equal(calls,2);
    const independent=await env.browser.newContext({baseURL:env.origin});
    try {
      const verified=await independent.newPage(); await env.login(verified,'/');
      const result=await readFile(independent, output.src, name, destination, bytes);
      const list=await independent.request.get(listing(destination));
      assert.equal(list.status(),200);
      assert.equal((await list.json()).keys.some(row=>row.metadata.fileName===refused),false);
      return {...result, retainedReceipt:true, expiredWrite:'401', noGuestFallback:true};
    } finally { await independent.close(); }
  } finally { release.resolve(); await page.close(); }
}

await withNavigationFixture(repo, async fixture => {
  await fixture.withPages(async env => {
    await env.activateD1();
    assert.ok((await env.adminContext.request.post('/api/manage/folders',{data:{path:destination}})).ok());
    const widths = process.env.KVAULT_UPLOAD_FAST === '1' ? [360] : [1100,360];
    const themes = process.env.KVAULT_UPLOAD_FAST === '1' ? ['light'] : ['light','dark'];
    const renders=[];
    for (const width of widths) for (const theme of themes) renders.push(await localScenario(env,width,theme));
    const chunks=await chunkScenario(env);
    const droppedDirectory=await directoryScenario(env);
    const expired=await expiredOwnerScenario(env);
    console.log(JSON.stringify({renders,chunks,droppedDirectory,expired},null,2));
  });
});
