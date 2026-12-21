// Real settings handlers, isolated in-memory binding, and the vendored Vue renderer. No live provider access.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {GROUPS,createSettingsStore} from '../assets/js/native-workspace/settings-model.mjs';
import {SettingsView} from '../assets/js/native-workspace/settings.mjs';
import {onRequestGet,onRequestPost,onRequestDelete} from '../functions/api/manage/settings.js';
import {invalidateRuntimeConfigCache} from '../functions/utils/runtime-config.js';

const deferred=()=>{let resolve;const promise=new Promise(fn=>resolve=fn);return {promise,resolve};};
function lane(group='site',status='admin') {
  invalidateRuntimeConfigCache();
  const values=new Map();
  const kv={async get(k,opt){if(!values.has(k))return null;return opt?.type==='json'?JSON.parse(values.get(k)):values.get(k);},async put(k,v){values.set(k,v);},async delete(k){values.delete(k);}};
  const env={img_url:kv,SITE_NAME:'基线名称',SITE_TITLE:'基线标题'},calls=[];
  const ws={auth:{status,epoch:0,checking:false},route:{section:'settings',group},
    href:(s,{group})=>'/?view='+s+'&group='+group,loginHref:'/login.html',
    async verifiedFetch(path,init={}) {
      assert.equal(path.split('?')[0],'/api/manage/settings');
      calls.push({method:init.method||'GET',body:init.body?JSON.parse(init.body):null,signal:init.signal});
      assert.equal(ws.auth.status,'admin');
      if(init.method==='DELETE')return onRequestDelete({env,request:new Request('https://test.invalid'+path,init)});
      return init.method==='POST' ? onRequestPost({env,request:new Request('https://test.invalid'+path,init)}) : onRequestGet({env});
    },
  };
  const store=createSettingsStore(ws);
  return {ws,store,values,env,calls,read:()=>onRequestGet({env})};
}
test('menu, local device prefs, hidden groups, non-admin and rechecks issue zero private requests',async()=>{
  const {ws,store,calls}=lane();
  for(const role of ['pending','anonymous','open','guest','error']) {
    ws.auth.status=role;ws.auth.epoch++;
    for (const g of GROUPS) {ws.route.group=g.id;await store.sync();store.review(g.id,'guest');await store.save(g.id,'guest');}
  }
  ws.auth.status='admin';ws.auth.epoch++;
  ws.route.section='home';await store.sync();ws.route.section='settings';
  for(const g of ['','device','bad-group']){ws.route.group=g;await store.sync();}
  ws.auth.checking=true;ws.route.group='site';await store.sync();
  assert.deepEqual(calls,[]);assert.deepEqual(store.state.records,{});
  ws.auth.checking=false;await store.sync();assert.equal(calls.length,1);assert.equal(store.state.records.site.phase,'ready');
});
test('exact nightly six groups, one read per entered group; cache only projected fields, no secrets',async()=>{
  const {ws,store,calls,env}=lane();
  env.WEBDAV_SERVER_PASSWORD='sensitive-value';env.WEBDAV_SERVER_USER='sensitive-user';
  assert.deepEqual(GROUPS.map(g=>g.title),['本机偏好','存储与传输','访问与安全','接入服务','站点与展示','系统维护']);
  for(const g of GROUPS.filter(g=>g.id!=='device')) {
    ws.route.group=g.id;await store.sync();await store.sync();
    const rec=store.state.records[g.id];
    assert.equal(rec.phase,'ready');assert.deepEqual(Object.keys(rec.cards),g.keys);
    for(const key of g.keys)assert.ok(rec.cards[key],key+' real handler fields');
  }
  assert.equal(calls.length,5);assert.ok(calls.every(c=>c.method==='GET'));
  const state=JSON.stringify(store.state);assert.doesNotMatch(state,/sensitive-value|sensitive-user|username|password|envBaseline|EnvBaseline/);
  assert.deepEqual(Object.keys(store.state.records.site.meta).sort(),['brandDefaults','d1','kv']);
});
test('validate and explicitly confirm just the changed fields; real POST persists and cold GET agrees',async()=>{
  const {ws,store,calls,read}=lane();await store.sync();
  store.edit('site','branding','siteName','新标题');store.edit('site','branding','other','ignore');
  assert.equal(calls.length,1);
  await store.save('site','branding');assert.equal(calls.length,1,'unreviewed edits are never posted');
  store.review('site','branding');assert.equal(calls.length,1);
  const writing=store.save('site','branding');await store.save('site','branding');await writing;
  assert.deepEqual(calls.map(x=>x.body),[null,{branding:{siteName:'新标题'}}]);
  assert.equal(store.state.records.site.cards.branding.status,'saved');
  invalidateRuntimeConfigCache();const fresh=await (await read()).json();
  assert.equal(fresh.branding.siteName,'新标题');assert.equal(fresh.branding.siteTitle,'基线标题');
  store.edit('site','branding','siteName','  ');store.review('site','branding');await store.save('site','branding');
  assert.equal(store.state.records.site.cards.branding.base.siteName,'基线名称');
  ws.route.group='security';await store.sync();
  store.edit('security','guest','maxFileSize','2.5');store.review('security','guest');await store.save('security','guest');
  assert.deepEqual(calls.at(-1).body,{guest:{maxFileSize:2621440}});assert.equal(store.state.records.security.cards.guest.status,'saved');
});
test('normal field operations and restrictive value validation match real API groups',async()=>{
  const {ws,store,calls}=lane();
  for(const [g,k,f,v] of [
    ['storage','thumb','quality','0.83'],['storage','download','telegramLiveEnabled',true],
    ['storage','upload','chunkBackend','kv'],['security','session','rememberHours','72'],
    ['security','hotlink','allowedOrigins',' https://SAMPLE.invalid/ '],['security','airdrop','ttlMinutes','17'],
    ['services','mcp','enabled',true],['services','mcp','disabledTools',['kvault_token_info']],
    ['site','show','pageSize','18'],['site','office','enabled',true],['services','webdav','readOnly',true],
  ]) {
    ws.route.group=g;await store.sync();store.edit(g,k,f,v);store.review(g,k);await store.save(g,k);
    assert.equal(store.state.records[g].cards[k].status,'saved',g+'.'+k+'.'+f);
  }
  for(const [g,k,f,v] of [
    ['storage','thumb','backend','__unknown__'],['security','airdrop','dailyLimit','0'],['security','hotlink','allowedOrigins','javascript:alert(1)'],
    ['services','mcp','disabledTools',['kvault_not_a_tool']],['site','branding','siteName','a'.repeat(121)],
    ['services','webdav','enabled',true],
  ]) {
    ws.route.group=g;await store.sync();const count=calls.length;store.edit(g,k,f,v);store.review(g,k);await store.save(g,k);
    assert.equal(store.state.records[g].cards[k].status,'error',g+'.'+k+'.'+f);assert.equal(calls.length,count);
  }
});
test('migration-dependent dual write remains read-only here even when D1 is bound',async()=>{
  const {ws,store,read}=lane('maintenance');const raw=await (await read()).json();
  let requests=0;ws.verifiedFetch=async()=>{requests++;return Response.json({...raw,hasD1Binding:true});};
  await store.sync();
  store.edit('maintenance','storage','writeKvLegacy',false);store.review('maintenance','storage');await store.save('maintenance','storage');
  assert.equal(requests,1);assert.equal(store.state.records.maintenance.cards.storage.draft.writeKvLegacy,raw.storage.writeKvLegacy);
});
test('confirmed one-group reset restores the environment, never restores on entry or navigation, and preserves a dirty sibling card',async()=>{
  const {ws,store,calls,read}=lane();
  await store.sync();store.edit('site','branding','siteName','自定义');store.review('site','branding');await store.save('site','branding');
  store.edit('site','show','intro','另一组草稿');
  await store.restore('site','branding');assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
  store.reviewRestore('site','branding');ws.route.section='home';await store.restore('site','branding');assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
  ws.route.section='settings';await store.restore('site','branding');assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
  assert.equal(store.state.records.site.cards.branding.source,'env');assert.equal(store.state.records.site.cards.show.draft.intro,'另一组草稿');
  invalidateRuntimeConfigCache();assert.equal((await (await read()).json()).branding.siteName,'基线名称');
});
test('verified advanced writes rebase local drafts without unmounting, leaking extra fields, or silently clearing edits',async()=>{
  const {store,read}=lane('services');await store.sync();
  const rec=store.state.records.services,raw=await(await read()).json();
  store.edit('services','webdav','readOnly',true);
  store.adopt('services','webdav',{...raw,success:true,webdav:{...raw.webdav,username:'active-test-user',hasPassword:true,password:'never-retain'}});
  assert.equal(rec.phase,'ready');assert.equal(rec.meta.webdavReady,true);assert.equal(rec.cards.webdav.draft.readOnly,true);
  assert.ok(!JSON.stringify(rec).includes('never-retain'));assert.ok(!JSON.stringify(rec).includes('active-test-user'));
});
test('drafts stay mounted across sections; manual refresh never drops unsaved siblings',async()=>{
  const {ws,store,calls}=lane();await store.sync();
  store.edit('site','branding','siteTitle','未保存');store.review('site','branding');
  store.edit('site','branding','siteTitle','最后的草稿');await store.save('site','branding');
  ws.route.section='files';await store.sync();await store.save('site','branding');
  ws.route.section='settings';await store.sync();await store.load('site',true);
  assert.equal(calls.length,1);assert.equal(store.state.records.site.cards.branding.draft.siteTitle,'最后的草稿');
  store.reset('site','branding');await store.load('site',true);assert.equal(calls.length,2);
  ws.auth.status='guest';ws.auth.epoch++;await store.sync();assert.deepEqual(store.state.records,{});
});
test('late reads are aborted/discarded on view change or auth epoch invalidation',async()=>{
  const {ws,store,read}=lane();const gate=deferred();let signal;
  const server=await read();ws.verifiedFetch=(_url,init)=>{signal=init.signal;return gate.promise;};
  const one=store.sync();ws.route.group='device';await store.sync();assert.equal(signal.aborted,true);
  ws.auth.epoch++;ws.auth.status='guest';await store.sync();
  gate.resolve(server);await one;assert.deepEqual(store.state.records,{});
});
test('late successful writes cannot repopulate private state on logout / epoch change',async()=>{
  const {ws,store,read}=lane();await store.sync();
  const gate=deferred(),raw=await (await read()).json();
  ws.verifiedFetch=()=>gate.promise;
  store.edit('site','branding','siteName','上一会话');store.review('site','branding');const writing=store.save('site','branding');
  ws.auth.epoch++;ws.auth.status='pending';await store.sync();
  gate.resolve(Response.json({...raw,success:true,branding:{...raw.branding,siteName:'上一会话'}}));await writing;
  assert.deepEqual(store.state.records,{});
});
test('malformed reads and absent KV do not enable settings writes',async()=>{
  const {ws,store,read}=lane();let writes=0;
  const raw=await (await read()).json();let response={};
  ws.verifiedFetch=async(_url,init)=>{writes+=init.method==='POST'?1:0;return Response.json(response);};
  await store.sync();assert.equal(store.state.records.site.phase,'error');
  response={...raw,hasKvBinding:false};await store.load('site',true);
  store.edit('site','branding','siteName','拒绝写入');store.review('site','branding');await store.save('site','branding');
  assert.equal(writes,0);assert.equal(store.state.records.site.cards.branding.draft.siteName,'基线名称');
});
test('mismatched server receipt is not success, never replayed; explicit readback preserves other drafts',async()=>{
  const {ws,store,read}=lane();await store.sync();
  const raw=await (await read()).json();let writes=0,reads=0;
  ws.verifiedFetch=async(_p,init)=>{if(init.method==='POST'){writes++;return Response.json({...raw,success:true});}reads++;return Response.json(raw);};
  store.edit('site','show','pageSize',20);store.edit('site','branding','siteName','不能误报成功');
  store.review('site','branding');await store.save('site','branding');
  assert.equal(store.state.records.site.cards.branding.status,'uncertain');
  store.review('site','branding');await store.save('site','branding');assert.equal(writes,1);
  await store.reloadCard('site','branding');assert.equal(reads,1);assert.equal(store.state.records.site.cards.branding.base.siteName,'基线名称');
  assert.equal(store.state.records.site.cards.show.draft.pageSize,20);
});
test('real Vue render + shared device preference engine allow guest local edits without a management request',async()=>{
  const {ws:cold,calls}=lane('device','guest');
  const text=new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url);
  const vendor={};vm.runInNewContext(readFileSync(text,'utf8'),vendor);const Vue=globalThis.Vue=vendor.Vue;
  const values=new Map();const localStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  const events=new EventTarget();globalThis.window=events;events.localStorage=localStorage;
  const rootAttrs=new Set();
  const document={documentElement:{setAttribute:(k)=>rootAttrs.add(k),removeAttribute:(k)=>rootAttrs.delete(k)}};
  vm.runInNewContext(readFileSync(new URL('../assets/js/device-preferences.js',import.meta.url),'utf8'),
    {window:events,document,localStorage,CustomEvent:globalThis.CustomEvent});
  globalThis.KVaultDevicePrefs=events.KVaultDevicePrefs;globalThis.ThemeManager={getTheme:()=> 'light'};
  const ws=Vue.reactive(cold), memoryNode=(tag,value='')=>({tag,value,attrs:{},kids:[],parent:null,focus(){}});
  const host={createElement:memoryNode,createText:t=>memoryNode('#text',t),createComment:t=>memoryNode('#comment',t),
    parentNode:n=>n.parent,nextSibling:n=>n.parent?.kids[n.parent.kids.indexOf(n)+1]||null,
    setText:(n,t)=>{n.value=t;},setElementText:(n,t)=>{n.value=t;n.kids=[];},patchProp:(n,k,_p,v)=>{n.attrs[k]=v;},
    insert(n,p,a){if(n.parent){const i=n.parent.kids.indexOf(n);if(i>=0)n.parent.kids.splice(i,1);}
      n.parent=p;p.kids.splice(a?p.kids.indexOf(a):p.kids.length,0,n);},
    remove(n){if(n.parent){const k=n.parent.kids;k.splice(k.indexOf(n),1);n.parent=null;}},
  };
  const root=memoryNode('root'),app=Vue.createRenderer(host).createApp(SettingsView,{workspace:ws});
  const flatten=n=>[n,...n.kids.flatMap(flatten)];
  try {
    app.mount(root);await Vue.nextTick();const local=flatten(root);
    assert.ok(local.some(n=>n.tag==='h2' && n.value==='本机偏好'));
    assert.equal(local.some(n=>n.tag==='nav'),false);
    const live=local.find(n=>n.attrs.id==='ns-live');
    live.attrs.onChange({target:{checked:false}});await Vue.nextTick();
    assert.equal(values.get('liveEngine'),'0');assert.ok(rootAttrs.has('data-perf'));
    assert.ok(flatten(root).some(n=>n.value==='已保存到本机。'));
    assert.equal(local.some(n=>n.attrs.id==='ns-parallelUpload'||n.attrs.id==='ns-overflowFallback'),false);
    ws.auth.status='admin';await Vue.nextTick();
    const switches=flatten(root).filter(n=>['ns-parallelUpload','ns-overflowFallback'].includes(n.attrs.id));
    assert.deepEqual(switches.map(n=>n.attrs.id),['ns-overflowFallback']);
    ws.auth.status='guest';
    for(const toggle of switches)toggle.attrs.onChange({target:{checked:true}});
    await Vue.nextTick();
    assert.deepEqual([...values.keys()],['liveEngine']);
    assert.equal(flatten(root).some(n=>n.value==='已保存到本机。'),false);
    ws.route.group='site';await Vue.nextTick();
    assert.ok(flatten(root).some(n=>n.value==='此分组需要管理员登录'));
    assert.deepEqual(calls,[]);
  } finally {app.unmount();delete globalThis.Vue;delete globalThis.window;delete globalThis.KVaultDevicePrefs;delete globalThis.ThemeManager;}
});
