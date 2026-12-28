import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {admissionRoute,createWorkspace,fromAddress,nativeHref,nativeRoute} from '../assets/js/native-workspace/state.mjs';
import {readWorkspaceRoute} from '../assets/js/workspace/routes.js';
const origin = 'https://vault.test';
const admin = {authenticated:true,authRequired:true};
const open = {authenticated:true,authRequired:false};
const guest = {authenticated:false,authRequired:true,uploadBootstrap:{version:1,status:200,storage:{guestUpload:{enabled:true}}},
  airdrop:{enabled:true,guestAllowed:false,guestReceiveAllowed:true}};
const admitted = Promise.resolve(admin);
const tick = () => new Promise(resolve => setImmediate(resolve));
function visibility(win,...states){
  for(const state of states){
    win.document.visibilityState=state;
    win.document.dispatchEvent(new Event('visibilitychange'));
  }
}
const restored = () => Object.assign(new Event('pageshow'),{persisted:true});

function fixture(path = '/') {
  let url = new URL(path,origin);
  const pages = [], calls = [];
  const win = new EventTarget(), doc = new EventTarget();
  const location = {get origin(){return origin},get pathname(){return url.pathname},get search(){return url.search},
    get hash(){return url.hash},get href(){return url.href}, replace(s){pages.push(['replace',s])},assign(s){pages.push(['assign',s])}};
  const update = (_state,_title,p) => { url = new URL(p,origin); };
  const covered = new Set();
  Object.assign(doc, {visibilityState:'visible',documentElement:{
    toggleAttribute(k,v) { if(v) covered.add(k);else covered.delete(k); return v; },
  }});
  const respond = {next:async () => Response.json({ok:true})};
  Object.assign(win,{location,document:doc,history:{pushState:update,replaceState:update},scrollY:0,scrollTo(_x,y){win.scrollY=y},
    fetch:async (u,i) => { calls.push([new URL(u,origin).pathname,i]); return respond.next(u,i); }});
  const ws = createWorkspace({reactive:x=>x},win);
  return {win,ws,pages,calls,respond,covered};
}

test('Deep links normalize file query/category and preserve explicit root, invalid destinations stay invalid',() => {
  const read = q => fromAddress(readWorkspaceRoute(origin + '/?view=files&'+q));
  assert.equal(read('folder=&path=old').path,'');
  assert.equal(read('folder=a%2F..').path,'/');
  assert.equal(read('folder=x&folder=y').path,'/');
  assert.equal(read('folder=photo%2F2026').path,'photo/2026');
  assert.equal(nativeHref(read('type=image&q=%E7%8C%AB&scope=folder')),'/?view=files&type=image&scope=all&q=%E7%8C%AB');
  assert.equal(nativeHref(nativeRoute('settings',{group:'bogus'})),'/?view=settings');
  assert.equal(nativeHref(nativeRoute('home'),new URLSearchParams('redirect=https://evil.test/')),'/');
});
test('Shares picker targets survive href, reload and history without creating a Collect draft or falling back to root',async()=>{
  const read=path=>fromAddress(readWorkspaceRoute(origin+path),'old-files-directory');
  for(const shareTab of ['bundles','collect']){
    const path='项目/图片 + A',base='/?view=shares&tab='+shareTab;
    const target=base+'&'+new URLSearchParams({path});
    const {ws,win,calls,pages}=fixture(base);
    await ws.verify(admitted);
    ws.navigate('shares',{shareTab,path,collectDraft:false});
    assert.equal(ws.route.path,path);
    assert.equal(win.location.search,target.slice(1));
    assert.equal(ws.href('shares'),target);
    assert.equal(read(target).path,path);
    assert.equal(read(target).collectDraft,false);
    ws.navigate('files');
    win.history.pushState(null,'',target);win.dispatchEvent(new Event('popstate'));
    assert.equal(ws.route.path,path);
    assert.equal(ws.route.collectDraft,false);
    assert.deepEqual(calls,[]);assert.deepEqual(pages,[]);
    for(const suffix of ['&path=a&path=b','&folder=&path=other','&folder=a&folder=b','&path=a%2F..']){
      const invalid=read(base+suffix);
      assert.equal(invalid.path,'/',suffix);
      assert.equal(invalid.collectDraft,false,suffix);
      assert.equal(read(nativeHref(invalid)).path,'/',suffix);
    }
    assert.equal(read('/admin/shares?tab='+shareTab).path,'');
  }
  assert.equal(read('/?view=shares&path=ignore').path,'');
  const legacy=read('/admin/shares?tab=collect&folder=Art%2FA');
  assert.equal(legacy.collectDraft,true);
  assert.equal(nativeHref(legacy),'/?view=shares&tab=collect&folder=Art%2FA');
});
test('Only explicit device bookmark gets a guest home capability check; no guest files or admin settings exception',() => {
  const mode = p => admissionRoute(readWorkspaceRoute(origin+p)).view;
  assert.equal(mode('/?view=settings&group=device&receive=1'),'home');
  assert.equal(mode('/?view=settings&group=device'),'settings');
  assert.equal(mode('/?view=settings&group=security&upload=1'),'settings');
  assert.equal(mode('/?view=files&upload=1'),'files');
});
test('An ordinary anonymous visit returns to promo with the exact query and hash without private reads',async () => {
  const {ws,pages,calls} = fixture('/?view=files&folder=%E7%8C%AB#where');
  await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
  await ws.verify(Promise.resolve(guest));
  const out = new URL(pages[0][1],origin);
  assert.equal(ws.auth.status,'anonymous'); assert.equal(out.pathname,'/promo.html');
  assert.equal(out.searchParams.get('from'),'/?view=files&folder=%E7%8C%AB#where');
  assert.equal(out.searchParams.get('upload'),'guest'); assert.equal(out.searchParams.get('receive'),'1');
  assert.deepEqual(calls,[]);
});
test('Open is not admin. All guest paths are explicit and cannot inherit admin folder/history or load cloud records',async () => {
  for (const [auth,expected] of [[guest,'guest'],[open,'open']]) {
    const {ws,win,pages,calls} = fixture('/?upload=1');
    await ws.verify(Promise.resolve(auth)); assert.equal(ws.auth.status,expected);
    ws.navigate('files');ws.navigate('shares');assert.equal(ws.route.section,'home');
    await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
    ws.uploadTo('private'); assert.deepEqual(pages,[]);
    ws.navigate('settings',{group:'security'});
    assert.equal(win.location.search,'?view=settings&group=device&upload=1');
    const reload = fixture(win.location.href); await reload.ws.verify(Promise.resolve(auth));
    assert.equal(reload.ws.auth.status,expected); assert.equal(reload.ws.route.group,'device');
    ws.navigate('transfers',{transferTab:'history'});assert.equal(ws.route.section,'transfers');assert.equal(ws.route.transferTab,'queue');
    assert.equal(win.location.search,'?view=transfers&upload=1');const reentry=fixture(win.location.href);await reentry.ws.verify(Promise.resolve(auth));
    assert.equal(reentry.ws.auth.status,expected);assert.deepEqual(reentry.calls,[]);
    ws.uploadTo(); assert.deepEqual(pages,[]); assert.deepEqual(calls,[]);
  }
  const {ws,pages} = fixture('/?airdrop=123456');
  await ws.verify(Promise.resolve(guest)); assert.equal(ws.auth.session.mode,'guest-airdrop');
  ws.uploadTo(); ws.openTransfers();ws.navigate('transfers');assert.equal(ws.route.section,'home');assert.deepEqual(pages,[]);
});
test('Admin article state survives navigation/back; navigating Home never replays an old Airdrop code',async () => {
  const {ws,win,pages} = fixture('/?airdrop=123456'); await ws.verify(admitted);
  ws.navigate('files',{path:'项目/图',scope:'folder'}); await tick(); win.scrollY=160;
  ws.navigate('settings',{group:'storage'}); await tick(); assert.equal(win.scrollY,0);
  ws.navigate('files'); await tick(); assert.equal(win.scrollY,160);
  assert.equal(ws.route.path,'项目/图'); assert.equal(ws.href('settings'),'/?view=settings&group=storage');
  ws.navigate('home'); assert.equal(win.location.search,''); assert.equal(ws.route.airdrop,'');
  ws.uploadTo('a/..'); assert.deepEqual(pages,[]); ws.uploadTo('');
  assert.deepEqual(pages,[],'no second document when the transfer owner is absent');
});
test('bookmarks render at the correct primary section without rewriting parameters or the exact login return',async()=>{
  for(const [path,section,group,locate,tab,draft] of [
    ['/admin/files?folder=&locate=a%2Fb#row','files','','a/b','files',false],
    ['/?view=files&section=shares&tab=collect#saved','shares','','','collect',false],
    ['/admin/shares?tab=collect&folder=Art%2FA&x=1&x=2#position','shares','','','collect',true],
    ['/?view=files&section=shares&tab=bundles&x=1&x=2#position','shares','','','bundles',false],
    ['/admin/shares?x=1&x=2#position','shares','','','files',false],
    ['/?view=files&tool=links&favorite=1&x=1&x=2#position','shares','','','collect',false],
    ['/admin/system#storage-settings','settings','storage','','files',false],
    ['/admin.html#security-settings','settings','security','','files',false],
    ['/admin/access/','settings','services','','files',false],['/admin/storage','settings','storage','','files',false],
    ['/?view=uploads&folder=a%2Fb#queue','transfers','','','files',false],
    ['/admin/transfers?retry=r#pending','transfers','','','files',false],
    ['/?view=shares&tab=collect&folder=&x=1#draft','shares','','','collect',true],
    ['/?view=transfers&tab=history','transfers','','','files',false],
  ]){
    const {ws,pages,calls,win}=fixture(path);await ws.verify(admitted);
    assert.deepEqual([ws.route.section,ws.route.group,ws.route.locate,ws.route.shareTab,ws.route.collectDraft],[section,group,locate,tab,draft]);
    assert.equal(win.location.href,new URL(path,origin).href);
    assert.equal(new URL(ws.loginHref,origin).searchParams.get('redirect'),path);
    if(path.includes('Art%2FA'))assert.equal(ws.route.path,'Art/A');
    assert.deepEqual(pages,[]);assert.deepEqual(calls,[]);
  }
});
test('legacy transfers are presented after admission once per navigation; no write, replay or stale retry on primary tab switch',async()=>{
  const path='/upload.html?folder=one&folder=two&retry=example#history',got=[];
  const {ws,win,pages}=fixture(path);ws.transfers.openEntry=p=>got.push([p.getAll('folder'),p.get('retry'),p.get('tab'),ws.auth.checking]);
  await ws.verify(admitted);visibility(win,'hidden','visible');await tick();
  assert.deepEqual(got,[[['one','two'],'example','history',false]]);
  ws.navigate('settings');ws.navigate('transfers');assert.ok(!win.location.search.includes('retry'));assert.equal(got.length,1);
  ws.navigate('settings');win.history.pushState(null,'',path);win.dispatchEvent(new Event('popstate'));win.dispatchEvent(new Event('hashchange'));
  assert.equal(got.length,2);assert.deepEqual(pages,[]);
});
test('switching/share tabs retain file filters and group but do not replay previous locate, collection draft or upgrade authority',async()=>{
  const a=fixture('/?view=files&locate=file-id&storage=github&sort=sizeDesc');await a.ws.verify(admitted);
  a.ws.navigate('files',{tool:'links',path:'folder',collectDraft:true});assert.equal(a.ws.route.section,'shares');
  assert.equal(a.ws.route.collectDraft,true);assert.equal(a.win.location.search,'?view=shares&tab=collect&folder=folder');
  a.ws.navigate('files');assert.equal(a.ws.route.locate,'');assert.equal(a.ws.route.storage,'github');assert.equal(a.ws.route.sort,'sizeDesc');
  assert.equal(a.ws.href('shares'),'/?view=shares&tab=collect');a.ws.navigate('shares');assert.equal(a.ws.route.collectDraft,false);
  assert.deepEqual(a.calls,[]);assert.deepEqual(a.pages,[]);
  for(const path of ['/admin/transfers?upload=1','/admin/shares?tab=collect&folder=x#private','/admin/system?group=device&upload=1',
    '/?view=shares&upload=1','/?view=transfers','/?view=transfers&upload=1&folder=x','/?view=transfers&upload=1&retry=r',
    '/?view=transfers&tab=history&upload=1','/?view=shares&view=transfers&upload=1']){
    const d=fixture(path);await d.ws.verify(Promise.resolve(guest));assert.equal(d.ws.auth.status,'anonymous',path);
    assert.deepEqual(d.calls,[]);assert.equal(new URL(d.pages[0][1],origin).searchParams.get('from'),path);
  }
});
test('trash stays in Files; close a direct bookmark without going off-site or losing non-owned query parameters',async()=>{
  const path='/admin/trash?x=1&x=2#position',d=fixture(path);await d.ws.verify(admitted);
  assert.equal(d.ws.route.section,'files');assert.equal(d.ws.route.tool,'trash');assert.equal(new URL(d.win.location.href).pathname,'/admin/trash');
  d.ws.closeFileTool();let dst=new URL(d.win.location.href);
  assert.equal(dst.pathname,'/');assert.equal(dst.hash,'#position');assert.deepEqual(dst.searchParams.getAll('x'),['1','2']);
  assert.equal(d.ws.route.tool,'');assert.deepEqual(d.pages,[]);assert.deepEqual(d.calls,[]);
  for(const v of ['true','2','', '1&favorite=1'])assert.equal(fromAddress(readWorkspaceRoute(origin+'/admin/files?favorite='+v)).favorite,false);
});
test('Malformed and out-of-order checks cannot reveal a private screen',async() => {
  const {ws,calls} = fixture();
  let release; const late = new Promise(r=>{release=r});
  const old = ws.verify(late);
  await ws.verify(Promise.resolve({authenticated:true})); assert.equal(ws.auth.status,'error');
  release(admin); await old; assert.equal(ws.auth.status,'error');
  await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'}); assert.deepEqual(calls,[]);
});
test('Verified reads are same-origin only and do not resolve after an epoch change',async() => {
  const {ws,respond,calls} = fixture(); await ws.verify(admitted);
  await assert.rejects(ws.verifiedFetch('https://outside.test/api/manage/list'),{name:'AbortError'});
  await assert.rejects(ws.verifiedFetch('/admin/files'),{name:'AbortError'});
  let finish; respond.next = () => new Promise(r=>{finish=r});
  const local = new AbortController();
  const pending = ws.verifiedFetch('/api/manage/list',{signal:local.signal});
  await ws.verify(Promise.resolve({authenticated:false,authRequired:true}));
  assert.equal(calls[0][1].signal.aborted,true); finish(Response.json({private:true}));
  await assert.rejects(pending,{name:'AbortError'});
});
test('A 403 business refusal is returned without replay; 401 or configuration loss clears admission and does not replay mutation',async t => {
  const recheck = t.mock.method(globalThis,'fetch',async () => Response.json(admin));
  const {ws,calls,respond} = fixture(); await ws.verify(admitted); const epoch = ws.auth.epoch;
  respond.next = async() => new Response('denied',{status:403});
  const r = await ws.verifiedFetch('/api/manage/document',{method:'POST'});
  assert.equal(r.status,403); assert.equal(ws.auth.epoch,epoch); assert.equal(ws.auth.status,'admin');
  respond.next = async() => Response.json({error:{code:'SESSION_INVALID'}},{status:401});
  recheck.mock.mockImplementation(async () => Response.json({authenticated:false,authRequired:true}));
  await assert.rejects(ws.verifiedFetch('/api/manage/document',{method:'POST'}),{name:'AbortError'});
  await tick(); assert.equal(ws.auth.status,'anonymous'); assert.equal(calls.length,2);
  await ws.verify(admitted);
  respond.next = async() => Response.json({error:{code:'ADMIN_AUTH_NOT_CONFIGURED'}},{status:503});
  await assert.rejects(ws.verifiedFetch('/api/manage/document'),{name:'AbortError'}); await tick(); assert.equal(ws.auth.status,'anonymous');
});

test('On loss while viewing Files, recheck current URL instead of reviving the old signed-in upload link',async t => {
  t.mock.method(globalThis,'fetch',async () => Response.json(guest));
  const {ws,pages,respond} = fixture('/?upload=1');
  await ws.verify(admitted); ws.navigate('files',{path:'已选择'});
  respond.next = async() => new Response('',{status:401});
  await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
  await tick();
  const target = new URL(pages[0][1],origin); assert.equal(ws.auth.status,'anonymous');
  assert.equal(target.pathname,'/promo.html');
  assert.equal(new URL(target.searchParams.get('from'),origin).searchParams.get('folder'),'已选择');
});
test('Public Airdrop can never read private cloud items through its hidden picker; admitted panel delegates to the same guard',async() => {
  const browser = {window:{},fetch:()=>{throw Error('Unexpected unguarded request')}};
  vm.runInNewContext(readFileSync(new URL('../assets/js/airdrop.js',import.meta.url),'utf8'),browser);
  const panel = browser.window.AirdropPanel; let requests=0;
  const view={allowCloudPicker:false,cloudOpen:false,api:p=>p,fetchCloud:async()=>{requests++;return Response.json({keys:[]});}};
  assert.match(panel.template,/v-if="allowCloudPicker"[^>]*@click="pickCloud"/);
  await panel.methods.pickCloud.call(view); assert.equal(requests,0); assert.equal(view.cloudOpen,false);
  view.allowCloudPicker=true;
  await panel.methods.pickCloud.call(view); assert.equal(requests,1); assert.equal(view.cloudLoading,false);
});
test('Mixed guest-upload plus Airdrop code does not join without receive permission; late start responses cannot restart a retired owner',async() => {
  let requests = 0, complete;
  const browser = {window:{KVaultAirdropWire:{request:x=>x,jsonPost:x=>x,confirmed:()=>true}},
    fetch:()=>{requests++; return new Promise(resolve=>{complete=resolve});}};
  vm.runInNewContext(readFileSync(new URL('../assets/js/airdrop.js',import.meta.url),'utf8'),browser);
  const panel = browser.window.AirdropPanel;
  const guestSender = {mayReceive:false,maySend:true,joinCode:'123456'};
  await panel.methods.joinRoom.call(guestSender);
  assert.equal(requests,0);
  for (const method of ['chooseSend','joinRoom']) {
    let polls = 0;
    const view = {mayReceive:true,maySend:true,joinCode:'123456',code:'',token:'',startTicket:0,api:x=>x,
      stopPolling(){},stopTick(){},stopScan(){},startPolling(){polls++}};
    const work = panel.methods[method].call(view);
    panel.beforeUnmount.call(view);
    complete(Response.json({ok:true,code:'123456',senderToken:'fixture',receiverToken:'fixture'}));
    await work; assert.equal(polls,0); assert.equal(view.code,''); assert.equal(view.token,'');
  }
  assert.equal(requests,2);
});

test('global counters survive pagehide, failed checks or visibility changes but are forgotten on real loss or explicit logout with the inspector closed',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({authenticated:false,authRequired:true}));
  for(const action of ['pagehide','visibility','unavailable','guest','logout','401','cross-tab']){
    const {win,ws,respond}=fixture();let clears=0;win.KVaultConsistency={forgetGlobalCheckpoint(){clears++;}};
    await ws.verify(admitted);assert.equal(clears,0);
    if(action==='pagehide')win.dispatchEvent(new Event('pagehide'));
    if(action==='visibility')visibility(win,'hidden','visible');
    if(action==='unavailable')await ws.verify(Promise.reject(Error('no network')));
    if(action==='guest')await ws.verify(Promise.resolve({authenticated:false,authRequired:true}));
    if(action==='logout'){await ws.logout();await tick();}
    if(action==='401'){respond.next=async()=>new Response('',{status:401});await assert.rejects(ws.verifiedFetch('/api/admin/db-status'));await tick();}
    if(action==='cross-tab'){const e=new Event('storage');Object.assign(e,{key:'kvault:native-session-closed'});win.dispatchEvent(e);await tick();}
    if(['pagehide','visibility','unavailable'].includes(action))assert.equal(clears,0,action);else assert.ok(clears>=1,action);
  }
});

test('capsules are cleared on cover and do not announce twice or outlive admission',async()=>{
  const {ws,win}=fixture();
  const messages=[];
  assert.equal(ws.feedback('未获准'),'');
  await ws.verify(admitted);
  assert.equal(ws.feedback('保留页内反馈'),'保留页内反馈');
  win.KVault={showToast:(...args)=>messages.push(args),clearToasts:()=>{messages.length=0;}};
  assert.equal(ws.feedback('复制成功'),'');
  assert.deepEqual(messages,[['复制成功','success']]);
  win.dispatchEvent(new Event('pagehide'));
  assert.equal(ws.feedback('过期回执'),'');
  assert.deepEqual(messages,[]);
});

test('visibility changes never recheck, mask or block existing authenticated requests',async t=>{
  const authCheck=t.mock.method(globalThis,'fetch',async()=>Response.json(admin));
  const {ws,win,respond,covered,calls}=fixture('/?view=transfers');
  await ws.verify(admitted);
  const epoch=ws.auth.epoch;
  const first=Promise.withResolvers();
  respond.next=(_u,init)=>{assert.equal(init.signal.aborted,false);return first.promise;};
  const inflight=ws.verifiedFetch('/api/manage/upload/init',{method:'POST'});
  visibility(win,'hidden');
  first.resolve(Response.json({ok:true}));assert.equal((await inflight).status,200);
  respond.next=async()=>Response.json({ok:true});
  assert.equal((await ws.verifiedFetch('/api/manage/upload/complete',{method:'POST'})).status,200);
  visibility(win,'visible','visible','hidden','visible');await tick();
  assert.equal(authCheck.mock.callCount(),0);
  assert.deepEqual([ws.auth.checking,ws.auth.covered,ws.auth.epoch],[false,false,epoch]);
  assert.equal(covered.has('data-native-covered'),false);
  assert.deepEqual(calls.map(([path])=>path),['/api/manage/upload/init','/api/manage/upload/complete']);
});

test('concurrent business refusals share one session check without triggering view reloads',async t=>{
  const pending=Promise.withResolvers();
  const check=t.mock.method(globalThis,'fetch',async()=>{await pending.promise;return Response.json(admin);});
  const {ws,respond,calls}=fixture('/?view=shares');
  await ws.verify(admitted);
  respond.next=async()=>new Response('',{status:403});
  const requests=Promise.all([ws.verifiedFetch('/api/manage/shares'),ws.verifiedFetch('/api/manage/folders')]);
  await tick();
  const during=[ws.auth.checking,ws.auth.covered];
  pending.resolve();
  assert.deepEqual((await requests).map(r=>r.status),[403,403]);
  assert.equal(check.mock.callCount(),1);
  assert.deepEqual(during,[false,false]);
  assert.equal(calls.length,2);
});

test('a silent 403 check applies a downgrade to the current route and cannot override a logout or 401',async t=>{
  const check=t.mock.method(globalThis,'fetch');
  for(const action of ['navigate','logout','cross-tab','401']){
    const pending=Promise.withResolvers(),signals=[];
    check.mock.mockImplementation(async (_url,{signal})=>{
      signals.push(signal);
      return signals.length===1?pending.promise:Response.json({authenticated:false,authRequired:true});
    });
    const {ws,win,respond}=fixture('/?upload=1');
    await ws.verify(admitted);
    respond.next=async()=>new Response('',{status:403});
    const refused=assert.rejects(ws.verifiedFetch('/api/manage/shares'),{name:'AbortError'});
    await tick();
    if(action==='navigate')ws.navigate('files');
    if(action==='logout'){
      respond.next=async()=>Response.json({ok:true});
      await ws.logout();
    }
    if(action==='cross-tab')win.dispatchEvent(Object.assign(new Event('storage'),{key:'kvault:native-session-closed'}));
    if(action==='401'){
      respond.next=async()=>new Response('',{status:401});
      await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
    }
    pending.resolve(Response.json(action==='navigate'?guest:admin));
    await refused;await tick();
    assert.equal(signals[0].aborted,action!=='navigate',action);
    assert.equal(ws.auth.status,'anonymous',action);
    assert.equal(ws.auth.session,null);
  }
});

test('BFCache restoration verification expires even on a stuck body and never admits late or superseded responses',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const body=Promise.withResolvers(),latest=Promise.withResolvers();
  const signals=[];
  t.mock.method(globalThis,'fetch',async (_url,{signal})=>{
    signals.push(signal);
    return {ok:true,json:()=>signals.length===1?body.promise:latest.promise};
  });
  const {ws,win,covered,calls}=fixture('/?view=files');
  await ws.verify(admitted);
  const epoch=ws.auth.epoch;
  win.dispatchEvent(new Event('pagehide'));
  win.dispatchEvent(restored());await tick();
  assert.ok(covered.has('data-native-covered'));
  assert.equal(ws.auth.checking,true);
  await assert.rejects(ws.verifiedFetch('/api/manage/document',{method:'POST'}),{name:'AbortError'});
  assert.deepEqual(calls,[]);
  t.mock.timers.tick(12_000);await tick();
  assert.equal(ws.auth.status,'error');
  assert.equal(ws.auth.checking,false);
  assert.equal(ws.auth.session,null);
  assert.ok(ws.auth.epoch>epoch);
  assert.ok(signals[0].aborted);
  await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
  const retry=ws.verify();
  body.resolve(admin);await tick();
  assert.equal(ws.auth.status,'pending');
  latest.resolve(guest);await retry;
  assert.equal(ws.auth.status,'anonymous');
  assert.equal(ws.auth.session,null);
  assert.deepEqual(calls,[]);
});

test('a manual retry cancels the older admission check and never replays writes',async t=>{
  const blocked=Promise.withResolvers(),signals=[];
  t.mock.method(globalThis,'fetch',async(_url,{signal})=>{
    signals.push(signal);
    return signals.length===1?blocked.promise:Response.json(admin);
  });
  const {ws,calls}=fixture('/?view=shares');
  await ws.verify(admitted);
  const epoch=ws.auth.epoch;
  const prior=ws.verify();
  await ws.verify();
  assert.equal(signals[0].aborted,true);
  blocked.resolve(new Response('',{status:401}));await prior;
  assert.deepEqual([ws.auth.status,ws.auth.epoch,ws.auth.checking,ws.auth.covered],['admin',epoch+2,false,false]);
  assert.deepEqual(calls,[]);
});

test('a changed or lost verified continuity tag retires old administrator state, not legacy untagged sessions',async t=>{
  const tag='a'.repeat(64),changed='b'.repeat(64);
  const auth=viewerTag=>({...admin,...viewerTag&&{viewerTag}});
  let next;
  t.mock.method(globalThis,'fetch',async (_url,{headers})=>{
    assert.equal(new Headers(headers).get('X-KVault-Continuity'),'1');
    return Response.json(auth(next));
  });
  for(const [from,to,shouldClear] of [[tag,tag,false],[tag,changed,true],[tag,null,true],[null,null,false]]){
    const {ws,respond}=fixture('/?view=shares');
    await ws.verify(Promise.resolve(auth(from)));
    const epoch=ws.auth.epoch;
    ws.transfers.count=3;
    next=to;
    respond.next=async()=>new Response('',{status:403});
    const checked=ws.verifiedFetch('/api/manage/shares');
    if(shouldClear)await assert.rejects(checked,{name:'AbortError'});
    else assert.equal((await checked).status,403);
    assert.equal(ws.auth.status,'admin');
    assert.equal(ws.auth.epoch,epoch+Number(shouldClear));
    assert.equal(ws.transfers.count,shouldClear?0:3);
    assert.equal(ws.auth.session.auth.viewerTag,to||undefined);
  }
});

test('top toast capsules strip trailing Chinese periods without touching ellipses or inner periods',()=>{
  const makeNode=(tag='')=>{
    const attrs=new Map(),children=[],classes=new Set();
    const node={
      tagName:tag.toUpperCase(),className:'',isConnected:true,inert:false,children,
      classList:{add:c=>classes.add(c),contains:c=>classes.has(c)},
      setAttribute:(k,v)=>attrs.set(k,String(v)),
      appendChild:c=>{children.push(c);return c;},
      append:(...xs)=>{children.push(...xs);},
      addEventListener(){},removeEventListener(){},remove(){node.isConnected=false;},
    };
    return node;
  };
  const body=makeNode('body');
  const doc={readyState:'loading',body,documentElement:makeNode('html'),
    createElement:tag=>makeNode(tag),createTextNode:data=>({data}),
    addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]};
  const win={document:doc,location:{origin,href:origin+'/'},navigator:{},
    addEventListener(){},setTimeout:()=>1,clearTimeout(){}};
  win.window=win;
  vm.runInNewContext(readFileSync(new URL('../assets/js/app-core.js',import.meta.url),'utf8'),{
    ...win,console,URL,Date,Math,Set,Map,Object,Array,String,Number,Boolean,RegExp,Promise,Error,
  });
  const kv=win.KVault;
  const readLastText=()=>{
    const stack=body.children.at(-1);
    const capsule=stack.children.at(-1).children[0].children[0];
    return capsule.children[1].children[0].data;
  };
  kv.showToast('已保存。','success');
  assert.equal(readLastText(),'已保存');
  kv.showToast('已保留双方修改。请检查冲突副本。  ','info');
  assert.equal(readLastText(),'已保留双方修改。请检查冲突副本');
  kv.showToast('正在读取文件夹...','info');
  assert.equal(readLastText(),'正在读取文件夹...');
  let progress=null;
  kv.showToast('正在移动…','info',{onProgressReady:ctl=>{progress=ctl;}});
  assert.equal(readLastText(),'正在移动…');
  progress.update('已确认 2 项。');
  assert.equal(readLastText(),'已确认 2 项');
  const queue=[];
  const rec=kv.pushToast(queue,{},null,{text:'已复制。'});
  assert.equal(rec.text,'已复制');
  assert.equal(rec.message,'已复制');
});

