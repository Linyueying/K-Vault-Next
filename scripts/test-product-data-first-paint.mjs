// All data is synthetic. The optional Chromium run fulfills requests in-process and never contacts a service.
import assert from 'node:assert/strict';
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
  let code = read(file);
  if (file === 'admin.html' || file === 'share.html') {
    code = [...code.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(match => match[1].includes(file === 'admin.html' ? 'const __kvApp = Vue.createApp' : 'var shareApp = Vue.createApp'))[1];
  }
  if (file === 'assets/js/index.js') runInNewContext(read('assets/js/upload-engine.js'), ctx);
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
test('browser: private 401; valid auth + unknown storage; retries; collect, Show and WebDAV', {skip:!process.env.KVAULT_FIRST_PAINT_BROWSER}, async () => {
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH, args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    const origin = 'http://127.0.0.1:49383';
    let auth = [503,{}], status = [503,{}], show = [503,{}], limits = [503,{}], mount = [503,{}];
    const types = {'.js':'application/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.svg':'image/svg+xml'};
    const writes = [];
    await page.route('**/*', async route => {
      const u = new URL(route.request().url()); if(u.origin !== origin) return route.abort();
      const name = decodeURIComponent(u.pathname);
      if (route.request().method() !== 'GET') writes.push(name);
      let pair = name==='/api/auth/check' ? auth : name==='/api/status' ? status : name==='/api/show' ? show : name==='/api/collect' ? limits
        : name==='/api/manage/webdav-root' ? mount : name==='/api/manage/settings' ? [200,{webdav:{enabled:true}}] : null;
      if (pair) return route.fulfill({status:pair[0],json:pair[1]});
      if (!name.includes('..') && (/^\/assets\//.test(name)||/^\/\w+\.html$/.test(name))) {
        try { return await route.fulfill({body: readFileSync(path.join(ROOT,name)),contentType:types[path.extname(name)]||'application/octet-stream'}); } catch {}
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
  } finally { await browser.close(); }
});
