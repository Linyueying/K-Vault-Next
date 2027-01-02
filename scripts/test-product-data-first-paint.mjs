// All data is synthetic. Chromium fixtures use in-process responses or disposable local Pages state.
import { historicWorkspaceFixtureFile as workspaceFixtureFile, historicDocumentBytes } from './browser-workspace-fixture.mjs';
import './test-data-consistency.mjs';
import './test-consistency-providers.mjs';
import './test-consistency-ui.mjs';
import './test-consistency-telegram.mjs';
import './test-consistency-telegram-ui.mjs';
import './test-consistency-telegram-retry-ui.mjs';
import './test-consistency-global.mjs';
import './test-consistency-global-ui.mjs';
import './test-admin-deployment-version.mjs';
import { readAdminAppSource, readUploadAppSource } from './test-utils.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const ROOT = path.resolve(process.env.KVAULT_TEST_ROOT || path.join(import.meta.dirname, '..'));
const read = name => readFileSync(path.join(ROOT, name), 'utf8');
const later = () => Promise.withResolvers();
function fixture(file, env = {}) {
  let component;
  const ctx = { location: new URL('http://127.0.0.1/admin/files'), localStorage: {getItem: () => null},
    document: {}, URL, URLSearchParams, setTimeout: () => {}, clearTimeout() {}, performance, console: { error() {} },
    KVaultPasskey: {supported:()=>false}, KVault: {errorMessage: (_, fallback) => fallback}, VaultRender: {}, ...env,
    Vue: { reactive: obj => obj, createApp(options) {
      component = options;
      return { component() {}, directive() {}, mount() {} };
    }}};
  ctx.window = ctx; ctx.document.location = ctx.location;
  let code = file === 'admin.html' ? readAdminAppSource({root:ROOT}) : read(file);
  if (file === 'share.html') {
    code = [...code.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(match => match[1].includes('var shareApp = Vue.createApp'))[1];
  }
  if (file === 'assets/js/index.js') code = readUploadAppSource({ root: ROOT, engine: true });
  runInNewContext(code, ctx);
  return {component, ctx};
}
for (const [method, stem, field] of [['loadShares','shares','shares'],['loadShareBundles','shareBundles','bundles'],['loadTokens','token','tokens']]) {
  test(method + ': pending ≠ empty; newer refresh wins and failed reads are retryable', async () => {
    const pending = [];
    const {component} = fixture('admin.html', {fetch: () => {const d = later(); pending.push(d); return d.promise;}});
    const app = {...component.data(), ...component.methods, showToast() {}};
    assert.equal(app[stem+'Loaded'], false);
    const old = app[method](), fresh = app[method]();
    pending[1].resolve(Response.json({success:true,[field]:[{id:'new'}]}));
    await fresh;
    pending[0].resolve(Response.json({success:true,[field]:[]}));
    await old;
    assert.equal(app[field === 'bundles' ? 'shareBundles' : field][0].id, 'new');
    assert.equal(app[stem+'Loaded'], true);
    const freshApp = {...component.data(), ...component.methods, showToast() {}};
    for (const response of [Response.json({}, {status:503}),Response.json({success:true})]) {
      const rejected = freshApp[method](); pending.at(-1).resolve(response); await rejected;
      assert.equal(freshApp[stem+'Loaded'],false);
      assert.ok(freshApp[stem+'ReadError']);
    }
    const retry = freshApp[method](); pending.at(-1).resolve(Response.json({success:true,[field]:[]})); await retry;
    assert.equal(freshApp[stem+'Loaded'], true); assert.equal(freshApp[stem+'ReadError'],'');
  });
}
test('upload restores local history/expanded folders before mounting; failed probes never overwrite the saved destination', async () => {
  const values = new Map([['storageMode','r2'],['folderTreeExpanded','{"notes":true}'],['uploadHistory','[{"name":"sample","url":"/file/test"}]']]);
  let next = () => Response.json({error:'temporary'}, {status:503});
  const {component} = fixture('assets/js/index.js', {localStorage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)},fetch: (...a)=>next(...a)});
  const app = {...component.data(), ...component.methods, pulseNodeSettle() {}};
  component.created.call(app);
  assert.equal(app.uploadHistory[0].name, 'sample'); assert.equal(app.expandedFolders.notes,true);
  await app.checkStorageTarget();
  assert.equal(app.storageState,'error'); assert.equal(values.get('storageMode'),'r2'); assert.equal(app.guestBlocked,true);
  await app.fetchUploadFolders(); assert.ok(app.uploadFoldersError); assert.equal(app.uploadFoldersFetched,false);
  next = () => Response.json({folders:[]});
  await app.fetchUploadFolders(true); assert.equal(app.uploadFoldersError,''); assert.equal(app.uploadFoldersFetched,true);
  next = () => Response.json({r2:{configured:true},uploadLimits:{}});
  await app.checkAuth().catch(()=>{}); // An invalid auth response must stay blocked.
  assert.equal(app.guestBlocked,true);
  next = url => Response.json(url.includes('/auth/') ? {authRequired:true,authenticated:true} : {r2:{configured:true}});
  await app.checkAuth(); assert.equal(app.storageState,'ready'); assert.equal(app.storageMode,'r2'); assert.equal(app.guestBlocked,false);
});
test('Vault allows setup only on confirmed empty; cloud failure preserves available local unlock', async () => {
  let local = null, remote;
  const sync = { readLocalState:()=>({envelope:local}),readRecovery:()=>[],pull:()=>remote,inspectRemote:async()=>{} };
  const {component} = fixture('assets/js/vault-page.js',{VaultSync:{createClient:()=>sync}});
  const app = {...component.methods, cryptoOk:true, checkAuth:async function(){this.authenticated=true;}};
  remote = Promise.reject(new Error('offline'));
  await app.init(); assert.equal(app.phase,'read-error');
  remote = Promise.resolve({exists:true,envelope:null});
  await app.init(); assert.equal(app.phase,'read-error');
  local = {version:2}; remote = Promise.reject(new Error('offline'));
  await app.init(); assert.equal(app.phase,'locked'); assert.equal(app.envelope,local);
  local = null; remote = Promise.resolve({exists:false,writable:true});
  await app.init(); assert.equal(app.phase,'setup');
});
test('share distinguishes malformed initial data, stale refresh and revoked access', () => {
  const {component} = fixture('share.html');
  const app = {...component.data(), ...component.methods, isBundle:true};
  const silent = {silent:true};
  app.handleInfoResult(200,{bundle:true},{});
  assert.equal(app.state,'error');
  const valid = {bundle:true,files:[{fileUrl:'/file/example',fileName:'example'}]};
  app.handleInfoResult(200,valid,{});
  app.bundleFiles[0].selected=true;
  for (const [code,res] of [[503,{}],[200,{bundle:true}],[200,{fileUrl:'/file/wrong-target'}]]) {
    app.handleInfoResult(code,res,silent);
    assert.equal(app.state,'ready'); assert.equal(app.bundleFiles[0].selected,true); assert.equal(app.bundleRefreshFailed,true);
  }
  app.handleInfoResult(200,valid,silent); assert.equal(app.bundleRefreshFailed,false); assert.equal(app.bundleFiles[0].selected,true);
  app.handleInfoResult(410,{},silent); assert.equal(app.state,'error');
});
test('Show counts and mount choice do not announce empty or root prior to a first read', () => {
  assert.match(read('show.html'), /id="show-stat-works">—</);
  assert.match(read('show.html'), /id="show-cover" hidden/);
  assert.match(read('webdav.html'), /id="davRoot"[^>]*disabled>[\s\S]*?正在读取挂载目录/);
  assert.match(read('vault.html'), /phase==='read-error'[\s\S]*?@click="init"/);
});
test('browser: access page coalesces pending MCP status checks and preserves explicit retry',
  {skip:!process.env.KVAULT_FIRST_PAINT_BROWSER,timeout:35_000},async t=>{
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const origin='http://127.0.0.1:49383';
  const types={'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png'};
  try {
    for(const [width,entry] of [[390,'?tab=mcp'],[1280,'#mcp']])await t.test(String(width),async()=>{
      const context=await browser.newContext({viewport:{width,height:800},hasTouch:width===390});
      const page=await context.newPage(),probes=[],errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      try {
        page.setDefaultTimeout(5000);
        await page.addInitScript(()=>{
          // Count actual requests at the call site, before any network scheduling.
          window.statusProbeCalls=0;
          const original=window.fetch;
          window.fetch=function(input,init){
            if(typeof input==='string'&&new URL(input,location.href).pathname==='/mcp')window.statusProbeCalls++;
            return original.call(this,input,init);
          };
        });
        await page.route('**/*',async route=>{
          const u=new URL(route.request().url()),name=u.pathname;
          if(u.origin!==origin)return route.abort();
          if(name==='/mcp'){
            const gate=Promise.withResolvers(),delivered=Promise.withResolvers();
            const probe={gate,delivered,obsolete:false,method:route.request().method(),payload:route.request().postDataJSON(),authorization:route.request().headers().authorization};
            probes.push(probe);
            try {
              const status=await gate.promise;
              if(status==='offline')await route.abort('failed');
              else await route.fulfill({status,json:{}});
            }
            catch(e){if(!probe.obsolete)throw e;}
            finally{delivered.resolve();}
            return;
          }
          if(name==='/api/manage/settings')return route.fulfill({json:{webdav:{enabled:true}}});
          if(name==='/api/manage/webdav-root')return route.fulfill({json:{status:'library',rootPath:'',folders:[]}});
          if(name.startsWith('/api/'))return route.fulfill({status:404,json:{}});
          if(name==='/webdav.html'||name.startsWith('/assets/')){
            try {return route.fulfill({body:readFileSync(path.join(ROOT,name)),contentType:types[path.extname(name)]||'application/octet-stream'});}catch{}
          }
          return route.fulfill({status:404});
        });
        await page.goto(origin+'/webdav.html'+entry);
        const mcp=page.locator('#tab-mcp'),dav=page.locator('#tab-webdav'),badge=page.locator('#mcpBadge'),retry=page.locator('#mcpStatusRetry');
        assert.equal(await mcp.getAttribute('aria-selected'),'true');
        await badge.getByText('检测中',{exact:true}).waitFor();
        const probeCount=()=>page.evaluate(()=>window.statusProbeCalls);
        const probeReady=async n=>{
          await new Promise((resolve,reject)=>{
            const end=Date.now()+5000;
            const check=()=>probes.length>=n?resolve():Date.now()>=end?reject(Error('MCP probe not observed')):setTimeout(check,15);
            check();
          });
          assert.equal(probes.length,n);
        };
        const firstCount=await probeCount();
        await dav.click();await mcp.click();await mcp.click();
        assert.deepEqual([firstCount,await probeCount()],[1,1],'direct entry and repeated tab activation share one pending probe');
        await probeReady(1);
        probes[0].gate.resolve(width===390?503:'offline');
        await retry.waitFor();assert.equal(await badge.textContent(),'状态未知');
        await retry.click();assert.equal(await probeCount(),2);
        await dav.click();await mcp.click();await mcp.click();
        assert.equal(await probeCount(),2,'retry remains single-flight');
        await probeReady(2);
        probes[1].gate.resolve(200);
        await badge.getByText('已开启',{exact:true}).waitFor();
        assert.equal(await retry.isVisible(),false);
        await dav.click();await mcp.click();
        assert.equal(await probeCount(),2,'successful status still uses its existing cached result');
        assert.equal(await badge.textContent(),'已开启');
        assert.deepEqual(probes.map(p=>[p.method,p.payload.method,p.authorization]),[['POST','initialize',undefined],['POST','initialize',undefined]]);
        if(width===390){
          // A reload is a different document, and may see a changed service configuration.
          await page.reload();assert.equal(await probeCount(),1);
          await probeReady(3);probes[2].obsolete=true;
          await page.reload();assert.equal(await probeCount(),1);
          await probeReady(4);
          probes[3].gate.resolve(404);await badge.getByText('未开启',{exact:true}).waitFor();
          probes[2].gate.resolve(200);await probes[2].delivered.promise;
          assert.equal(await badge.textContent(),'未开启');
          assert.equal(await retry.isVisible(),false);
        }
        assert.deepEqual(errors,[]);
      } finally {
        for(const probe of probes){probe.obsolete=true;probe.gate.resolve(503);}
        await context.close();
      }
    });
  } finally {await browser.close();}
});

test('browser: private 401; valid auth + unknown storage; retries; collect, Show and WebDAV', {skip:!process.env.KVAULT_FIRST_PAINT_BROWSER}, async () => {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH, args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    const origin = 'http://127.0.0.1:49383';
    let auth = [503,{}], status = [503,{}], show = [503,{}], limits = [503,{}], mount = [503,{}];
    const types = {'.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.svg':'image/svg+xml'};
    const writes = [];
    const uploadReads = [], uploadPosts = [], uploadMetrics = [];
    let uploadAuthReply;
    await page.route('**/*', async route => {
      const u = new URL(route.request().url()); if(u.origin !== origin) return route.abort();
      const name = decodeURIComponent(u.pathname);
      const method = route.request().method();
      if (method !== 'GET') writes.push(name);
      if (uploadAuthReply && method === 'GET' && name.startsWith('/api/')) uploadReads.push(name + u.search);
      if (uploadAuthReply && name === '/api/auth/check' && u.searchParams.get('upload') === '1') {
        return route.fulfill({json:await uploadAuthReply.promise});
      }
      if (uploadAuthReply && method === 'POST' && name === '/upload') {
        uploadPosts.push({type:route.request().headers()['content-type'],body:route.request().postData()});
        return route.fulfill({json:[{src:'/file/r2:startup-fixture.txt'}]});
      }
      if (uploadAuthReply && method === 'POST' && name === '/api/upload-metrics') {
        uploadMetrics.push(route.request().postDataJSON());
        return route.fulfill({status:204});
      }
      let pair = name==='/api/auth/check' ? auth : name==='/api/status' ? status : name==='/api/show' ? show : name==='/api/collect' ? limits
        : name==='/api/manage/webdav-root' ? mount : name==='/api/manage/settings' ? [200,{webdav:{enabled:true}}]
        : uploadAuthReply && name==='/api/manage/folders' ? [200,{folders:[]}] : null;
      if (pair) return route.fulfill({status:pair[0],json:pair[1]});
      const source = workspaceFixtureFile(name);
      if (!source.includes('..') && (/^\/assets\//.test(source)||/^\/\w+\.html$/.test(source))) {
        try { return await route.fulfill({body: historicDocumentBytes(source) ?? readFileSync(path.join(ROOT,source)),contentType:types[path.extname(source)]||'application/octet-stream'}); } catch {}
      }
      return route.fulfill({status:404,json:{}});
    });
    await page.goto(origin+'/index2.html');
    await page.locator('#retryStartup').waitFor(); assert.match(await page.locator('#statusMeta').innerText(),/无法确认访问/);
    auth = [200,{authenticated:false,authRequired:true,guestUpload:{enabled:true},airdrop:{enabled:true,guestReceiveAllowed:true}}];
    await page.locator('#retryStartup').click(); await page.getByText('访客模式',{exact:true}).waitFor();
    assert.equal(await page.locator('#dockAirdrop').isVisible(),true);
    auth = [200,{authenticated:false,authRequired:true}];status = [401,{requireLogin:true}];
    await page.locator('#retryStartup').click();await page.getByText('需要登录',{exact:true}).waitFor();
    assert.equal(await page.locator('#dockUpload').isVisible(),false);
    assert.equal(await page.locator('#dockAirdrop').isVisible(),false);
    auth = [200,{authenticated:true,authRequired:true}];status = [502,{}];
    await page.reload();await page.getByText('存储状态未知',{exact:true}).waitFor();
    assert.equal(await page.locator('#spotlight').evaluate(e=>e.inert),false);assert.equal(await page.locator('#dockAdmin').isVisible(),true);
    assert.equal(await page.locator('#pickQuickFileBtn').isVisible(),false);
    status = [200,{r2:{configured:true}}];await page.locator('#retryStartup').click();await page.locator('#pickQuickFileBtn').waitFor();
    await page.goto(origin+'/collect.html#'+'1'.repeat(64));await page.locator('#retry-limit').waitFor();
    assert.equal(await page.locator('#pick').isDisabled(),true);assert.equal(await page.locator('#send').isDisabled(),true);
    limits=[200,{title:'Synthetic',expiresAt:2000000000000,maxFileBytes:10}];
    await page.locator('#retry-limit').click();await page.getByRole('heading',{name:'Synthetic'}).waitFor();
    await page.goto(origin+'/show.html');await page.getByRole('button',{name:'重试',exact:true}).waitFor();
    assert.equal(await page.locator('#show-cover').isVisible(),false);
    show=[200,{items:[],next:null,settings:{style:'journal'}}];await page.locator('#more-work').click();
    await page.getByText('还没有发布的作品。',{exact:true}).waitFor();assert.equal(await page.locator('#show-stat-works').textContent(),'00');
    await page.goto(origin+'/webdav.html');await page.locator('#davRootRetry').waitFor();
    assert.equal(await page.locator('#davRootSave').isDisabled(),true);
    mount=[200,{status:'library',rootPath:'',folders:[]}];await page.locator('#davRootRetry').click();
    await page.getByText('在管理后台新建备份文件夹后，刷新本页即可选择。').waitFor();
    assert.deepEqual(writes.filter(s=>s!=='/mcp'),[]);

    // The actual upload button must become usable because of the one bootstrap
    // reply, not because the public homepage shell has painted or status recovered.
    await page.evaluate(() => {
      localStorage.setItem('storageMode', 'r2');
      localStorage.setItem('kvChunkLaunchSeen:v1', '1');
    });
    status = [503,{}];
    uploadAuthReply = later();
    const uploadAuthBody = {authenticated:true,authRequired:true,uploadBootstrap:{version:1,status:200,storage:{
      telegram:{configured:true},r2:{configured:true},uploadLimits:{
        telegram:{maxBytes:2147483648,directThreshold:20971520,supportsChunkUpload:true},
        r2:{maxBytes:192*1024*1024,directThreshold:20971520,supportsChunkUpload:true},
      },
    }}};
    const chooseFile = page.getByRole('button',{name:'选择文件',exact:true});
    const uploadFixture = {name:'startup-fixture.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic startup upload')};
    const fixtureBeforeAuth = {...uploadFixture,name:'before-auth.txt'};
    try {
      await Promise.all([
        page.waitForRequest(origin+'/api/auth/check?upload=1'),
        page.goto(origin+'/upload.html', {waitUntil:'domcontentloaded'}),
      ]);
      await chooseFile.waitFor();
      assert.equal(await chooseFile.isDisabled(),true,'legacy upload cannot choose files before auth');
      await page.locator('.upload-zone input[type="file"]').setInputFiles(fixtureBeforeAuth);
      assert.deepEqual(writes.filter(s=>s!=='/mcp'),[],'pending upload guard must reject a file-input change');
      assert.equal(await page.getByText('before-auth.txt',{exact:true}).count(),0);
    } finally {
      uploadAuthReply.resolve(uploadAuthBody);
    }
    const destination = page.locator('.upload-zone .upload-destination');
    await destination.waitFor();
    assert.match(await destination.innerText(),/Cloudflare R2/);
    assert.match(await destination.innerText(),/192 MB/);
    assert.equal(await chooseFile.isEnabled(),true);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'),chooseFile.click()]);
    await chooser.setFiles(uploadFixture);
    await page.locator(`.row__title[title="${uploadFixture.name}"]`).waitFor();
    // Completion telemetry is a side effect of the real upload. It may arrive
    // before or after the result renders, but no other write is expected.
    assert.deepEqual(writes.filter(s=>s!=='/mcp'),['/upload', ...uploadMetrics.map(()=>'/api/upload-metrics')]);
    assert.ok(uploadMetrics.length <= 1);
    for (const report of uploadMetrics) {
      assert.equal(report.source,'file');
      assert.equal(report.backend,'r2');
      assert.equal(report.outcome,'complete');
      assert.equal(report.confirmedBytes,uploadFixture.buffer.length);
    }
    assert.equal(uploadPosts.length,1);
    assert.match(uploadPosts[0].type,/^multipart\/form-data;/);
    // Chromium may omit Blob-backed bytes in intercepted postDataEntries;
    // multipart metadata still establishes which file and node were sent.
    assert.match(uploadPosts[0].body,/name="file"; filename="startup-fixture\.txt"/);
    assert.match(uploadPosts[0].body,/name="storageMode"\r?\n\r?\nr2\r?\n/);
    assert.deepEqual(uploadReads.filter(url=>!['/api/version','/api/site-branding','/api/manage/folders'].includes(new URL(url,origin).pathname)),
      ['/api/auth/check?upload=1'],
      'the independent upload owner check is the only startup read gating the first upload');
  } finally { await browser.close(); }
});

// This file already runs under npm test. Use the same existing CI browser switch
// so normal offline invocations stay lightweight and required runs fail closed.
test('browser: local Pages Passkey, Vault recovery and D1 migration', {
  skip: !process.env.KVAULT_FIRST_PAINT_BROWSER,
  timeout: 240_000,
}, async () => {
  try {
    const { stdout } = await promisify(execFile)('bash', ['scripts/test-sensitive-browser.sh'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      timeout: 210_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.match(stdout, /Chromium virtual authenticator: registration, Passkey login, step-up, revocation and password recovery passed\./);
    assert.match(stdout, /Chromium Vault sync, cloud delete, and encrypted backup recovery passed\./);
    assert.match(stdout, /^PASS: initialized wrong D1 cannot bypass the visible maintenance marker$/m);
  } catch (error) {
    if (error.stdout || error.stderr) {
      throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'), { cause: error });
    }
    throw error;
  }
});
