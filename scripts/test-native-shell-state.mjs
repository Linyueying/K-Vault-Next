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
    ws.navigate('files'); assert.equal(ws.route.section,'home');
    await assert.rejects(ws.verifiedFetch('/api/manage/list'),{name:'AbortError'});
    ws.uploadTo('private'); assert.deepEqual(pages,[]);
    ws.navigate('settings',{group:'security'});
    assert.equal(win.location.search,'?view=settings&group=device&upload=1');
    const reload = fixture(win.location.href); await reload.ws.verify(Promise.resolve(auth));
    assert.equal(reload.ws.auth.status,expected); assert.equal(reload.ws.route.group,'device');
    ws.uploadTo(); assert.deepEqual(pages,[['assign','/upload']]); assert.deepEqual(calls,[]);
  }
  const {ws,pages} = fixture('/?airdrop=123456');
  await ws.verify(Promise.resolve(guest)); assert.equal(ws.auth.session.mode,'guest-airdrop');
  ws.uploadTo(); ws.openTransfers(); assert.deepEqual(pages,[]);
});
test('Admin article state survives navigation/back; navigating Home never replays an old Airdrop code',async () => {
  const {ws,win,pages} = fixture('/?airdrop=123456'); await ws.verify(admitted);
  ws.navigate('files',{path:'项目/图',scope:'folder'}); await tick(); win.scrollY=160;
  ws.navigate('settings',{group:'storage'}); await tick(); assert.equal(win.scrollY,0);
  ws.navigate('files'); await tick(); assert.equal(win.scrollY,160);
  assert.equal(ws.route.path,'项目/图'); assert.equal(ws.href('settings'),'/?view=settings&group=storage');
  ws.navigate('home'); assert.equal(win.location.search,''); assert.equal(ws.route.airdrop,'');
  ws.uploadTo('a/..'); assert.deepEqual(pages,[]); ws.uploadTo('');
  assert.deepEqual(pages,[['assign','/upload?folder=']]);
});
test('Existing locators, special management sections, settings anchors and uploads retain real destination & parameters',async () => {
  for (const [source,to] of [
    ['/?view=files&folder=&locate=a%2Fb#row','/admin/files?folder=&locate=a%2Fb#row'],
    ['/?view=files&section=shares&tab=collect','/admin/shares?tab=collect'],
    ['/?view=settings#storage-settings','/admin/system#storage-settings'],
    ['/?view=uploads&folder=a%2Fb#queue','/upload?folder=a%2Fb#queue'],
  ]) {const {ws,pages,calls} = fixture(source); await ws.verify(admitted); assert.deepEqual(pages,[['replace',to]]); assert.deepEqual(calls,[]);}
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
