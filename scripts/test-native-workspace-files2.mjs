import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createFilesBrowser, fileHref, filesQuery, clearedSearch, filesState, isFolderPath, prepareFilesBrowser, takeFilesBrowser } from '../assets/js/native-workspace/files2-controller.mjs';
import { FilesView, createEntryLongPress } from '../assets/js/native-workspace/files.mjs';
import { onRequest as manage } from '../functions/api/manage/_middleware.js';
import { onRequest as listHandler } from '../functions/api/manage/list.js';
import { onRequestGet as foldersHandler } from '../functions/api/manage/folders.js';
import { makeMigratedEnv } from './test-utils.mjs';

const home = () => ({section:'files',path:'',q:'',category:'',scope:'folder'});
const item = (name,folderPath='') => ({name,metadata:{fileName:name,folderPath,fileSize:20,TimeStamp:1700000000000}});
const row = item('image-图.png','家/相册');
const tree = {success:true,folders:[{path:'家',fileCount:0},{path:'家/相册',fileCount:1},{path:'空目录',fileCount:0}]};
const page = (keys,after=null) => ({keys,after});
const response = (body,status=200) => Response.json(body,{status});
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(route=home(),auth={status:'admin',epoch:1}) {
  const requests = [];
  const ws = {route,auth,verifiedFetch(url,init) {
    return new Promise(resolve => requests.push({url,init,reply:(value,status=200) => resolve(response(value,status))}));
  }};
  const state = filesState(); const io = createFilesBrowser(ws,state);
  return {requests,ws,state,io};
}

test('explicit folder root, cross-category and scoped Unicode queries share only the bounded browser API', () => {
  assert.equal(filesQuery(home()).query,'view=browser&scope=folder&folder=');
  const nested = new URLSearchParams(filesQuery({...home(),path:'图片/周末',q:'  a&b + É  '}).query);
  assert.equal(nested.get('q'),'a&b + É'); assert.equal(nested.get('folder'),'图片/周末');
  for (const id of ['image','video','audio','document']) {
    const params = new URLSearchParams(filesQuery({...home(),path:'其他',category:id,q:'ab'}).query);
    assert.equal(params.get('type'),id); assert.equal(params.get('scope'),'all'); assert.equal(params.has('folder'),false);
  }
  for (const path of [null,undefined,'.','a/..','x\\y',' /a','a//b','a/']) assert.equal(isFolderPath(path),false);
  for (const patch of [{q:'🟠'.repeat(241)},{q:'bad\x00key'},{category:'constructor'},{path:'..'}]) assert.equal(filesQuery({...home(),...patch}),null);
  assert.equal(fileHref(item('r2:a/b?# 空')), '/file/r2%3Aa%2Fb%3F%23%20%E7%A9%BA');
});

test('clearing the keyword restores the directory unless another filter spans the whole library',()=>{
  for(const [filter,scope] of [[{},'folder'],[{favorite:true},'all'],[{category:'image'},'all'],
    [{storage:'r2'},'all'],[{scope:'folder',storage:'r2',favorite:true},'folder']]){
    const route={...home(),path:'文稿',q:'草稿',scope:'all',...filter};
    const reset=clearedSearch(route);
    assert.deepEqual(reset,{q:'',scope});
    const p=new URLSearchParams(filesQuery({...route,...reset}).query);
    assert.equal(p.has('q'),false);
    assert.equal(p.get('folder'),scope==='folder'?'文稿':null);
    assert.equal(p.get('storage'),filter.storage??null);
  }
});

test('pending, guest, anonymous, open, error and inactive sections do not start private requests', async () => {
  for (const status of ['pending','guest','anonymous','open','error']) {
    const {io,requests} = harness(home(),{status,epoch:2});
    await io.sync(); await io.retryList(); await io.retryFolders(); await io.next();
    assert.deepEqual(requests,[]); assert.equal(io.mayUpload(),false); assert.equal(io.mayOpen(row),false);
  }
  const {ws,io,requests} = harness({...home(),section:'home'}); await io.sync(); assert.deepEqual(requests,[]);
  ws.route.section='files'; const work = io.sync(); assert.equal(requests.length,2,'list + directory index start before either resolves');
  assert.ok(requests.every(req => req.init.cache === 'no-store' && req.init.signal));
  requests[0].reply(tree); requests[1].reply(page([])); await work;
  ws.route.section='settings'; await io.sync(); assert.equal(io.mayUpload(),false);
  ws.route.section='files'; await io.sync(); assert.equal(requests.length,2,'no work on re-entering the same completed view');
});

test('empty marker, missing folder, tree outage and cross-category are not interchangeable upload destinations', async () => {
  const {ws,io,requests,state} = harness({...home(),path:'空目录'});
  const loading = io.sync(); assert.equal(io.mayUpload(),false);
  requests[1].reply(page([])); await tick(); assert.equal(io.mayUpload(),false);
  requests[0].reply(tree); await loading; assert.equal(io.mayUpload(),true);
  ws.route.path='不存在'; const missing=io.sync(); requests.at(-1).reply(page([])); await missing; assert.equal(io.mayUpload(),false);
  ws.route.path=''; const refresh=io.sync(true); requests.at(-2).reply({error:'not available'},503); requests.at(-1).reply(page([item('home.txt')])); await refresh;
  assert.equal(state.rows.length,1); assert.match(state.folderError,/读取/); assert.equal(io.mayUpload(),false);
  const retry=io.retryFolders(); requests.at(-1).reply(tree); await retry; assert.equal(io.mayUpload(),true);
  ws.route.category='image'; const global=io.sync(); requests.at(-1).reply(page([row])); await global;
  assert.equal(io.mayUpload(),false); assert.equal(io.mayOpen(state.rows[0]),true);
});

test('a confirmed folder change cannot be acknowledged by an older in-flight directory tree', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {io,requests,state}=harness();
  t.after(io.dispose);
  const pending=io.sync();
  const [oldTree,list]=requests;
  list.reply(page([item('keep.txt')]));
  io.foldersChanged('新目录');
  io.foldersChanged(); // An empty-folder receipt shares the same bounded refresh.
  oldTree.reply(tree); // A late transport may still deliver its old snapshot after cancellation.
  await pending;
  assert.equal(state.folderReady,false,'do not re-enable navigation with the pre-receipt tree');
  assert.equal(io.mayUpload(),false);
  assert.deepEqual(state.rows.map(r=>r.name),['keep.txt']);
  t.mock.timers.tick(119);
  assert.equal(requests.length,2);
  t.mock.timers.tick(1);
  assert.deepEqual(requests.slice(2).map(r=>r.url),['/api/manage/folders']);
  requests[2].reply({success:true,folders:[...tree.folders,{path:'新目录',fileCount:0}]});
  await tick();
  assert.equal(io.hasFolder('新目录'),true);
  assert.equal(io.mayUpload(),true);
  io.foldersChanged('新目录');
  t.mock.timers.tick(200);
  assert.equal(requests.length,3,'an already known uploaded directory needs no extra tree read');
});

test('a late list cannot overwrite a newer route, an offscreen view or a new principal (including delayed JSON)', async () => {
  const {ws,io,requests,state} = harness({...home(),category:'image'});
  const first=io.sync(); ws.route.category='video'; requests[0].reply(page([row])); await first;
  assert.deepEqual(state.rows,[],'even before Vue schedules the new route');
  const second=io.sync(); ws.route.category='audio'; const third=io.sync(); assert.equal(requests[1].init.signal.aborted,true);
  requests[2].reply(page([item('new.ogg')])); await third; requests[1].reply(page([item('old.mp4')])); await second;
  assert.deepEqual(state.rows.map(it=>it.name),['new.ogg']);
  const old = state.rows[0]; ws.route.section='settings'; await io.sync(); assert.equal(io.mayOpen(old),false);
  ws.auth={status:'anonymous',epoch:2}; await io.sync(); assert.deepEqual(state,filesState());
  ws.auth={status:'admin',epoch:3}; ws.route=home(); const late=io.sync();
  ws.auth={status:'pending',epoch:4}; io.resetAuth(); requests.at(-2).reply(tree); requests.at(-1).reply(page([row])); await late;
  assert.deepEqual(state,filesState()); assert.equal(io.mayOpen(old),false);
});

test('sparse reads add 15 unique files per action, commit complete pages and never read without a cursor', async () => {
  const {io,requests,state}=harness({...home(),category:'image',q:'图 +'});
  const rows=(start,count)=>Array.from({length:count},(_,i)=>item('图 + '+(start+i)+'.png'));
  const first=io.sync(); requests[0].reply(page(rows(0,5),'d:200')); await tick();
  assert.equal(state.rows.length,5); assert.equal(state.listReady,true); assert.equal(state.busy,true);
  assert.equal(requests[1].url,requests[0].url+'&after=d%3A200');
  assert.equal(requests[0].init.signal,requests[1].init.signal);
  await io.next(); await io.sync(); assert.equal(requests.length,2,'no parallel fills');
  requests[1].reply(page(rows(5,10),'d:400')); await first;
  assert.equal(state.rows.length,15); assert.equal(state.after,'d:400'); assert.equal(requests.length,2);
  const more=io.next(); requests[2].reply(page(rows(14,15),'d:600')); await tick();
  assert.equal(state.rows.length,29,'a repeated key is not a new hit');
  requests[3].reply(page(rows(29,22),'d:800')); await more;
  assert.equal(state.rows.length,51,'do not truncate a full page at 15');
  assert.equal(requests.length,4); assert.equal(state.after,'d:800');
  const last=io.next(); requests[4].reply(page(rows(51,5))); await last; await io.next();
  assert.equal(requests.length,5); assert.equal(state.rows.length,56); assert.equal(state.after,null);
});

test('zero-hit pages stop at the scan budget and a manual next starts at the unconsumed cursor', async () => {
  const {io,requests,state}=harness({...home(),category:'audio'});
  const task=io.sync();
  for(const cursor of ['k:1','k:2','k:3']){requests.at(-1).reply(page([],cursor));await tick();}
  assert.equal(requests.length,3); await task; assert.equal(state.listReady,true); assert.equal(state.after,'k:3');
  assert.equal(state.busy,false); assert.equal(state.listError,''); assert.deepEqual(state.rows,[]);
  const more=io.next(); assert.match(requests[3].url,/after=k%3A3$/);
  requests[3].reply(page([item('one.ogg')])); await more;
  assert.equal(state.rows.length,1); assert.equal(state.after,null); assert.equal(requests.length,4);
});

test('sparse continuation failures are non-destructive, retry keeps the failed cursor and rejects old cycles', async () => {
  const {io,requests,state}=harness({...home(),category:'video'});
  let task=io.sync(); requests[0].reply(page([],'d:200')); await tick();
  assert.equal(state.listReady,true); assert.equal(state.after,'d:200'); assert.equal(requests.length,2);
  await io.next(); assert.equal(requests.length,2); requests[1].reply(page([row],'d:400')); await tick();
  requests[2].reply({},503); await task; assert.equal(state.rows.length,1); assert.equal(state.after,'d:400'); assert.match(state.listError,/下一批/);
  task=io.retryList(); assert.equal(requests[3].url,requests[2].url); requests[3].reply(page([row,item('last.mp4')],'d:200')); await task;
  assert.match(state.listError,/下一批/); assert.deepEqual(state.rows.map(r=>r.name),[row.name]);
  task=io.retryList(); requests[4].reply(page([row,item('last.mp4')])); await task;
  assert.equal(state.listError,''); assert.equal(state.after,null); assert.deepEqual(state.rows.map(r=>r.name),[row.name,'last.mp4']);
});

test('switching folders, revoking admission or rechecking identity stops sparse reads without leaking stale rows', async () => {
  const {ws,io,requests,state}=harness({...home(),path:'家/相册'});
  const pending=io.sync(); requests[0].reply(tree); requests[1].reply(page([row],'d:200')); await tick();
  ws.route.path='空目录'; const next=io.sync();
  assert.equal(requests[2].init.signal.aborted,true); assert.deepEqual(state.rows,[]);
  requests[3].reply(page([])); await next;
  requests[2].reply(page([item('late.png')],'d:400')); await pending;
  assert.equal(requests.length,4); assert.deepEqual(state.rows,[]); assert.equal(state.after,null);
  ws.route.path='家/相册'; const covered=io.sync(); ws.auth.covered=true;
  requests[4].reply(page([row],'d:200')); await covered;
  assert.equal(requests.length,5); assert.equal(state.after,'d:200'); assert.equal(state.busy,false);
  ws.auth.covered=false; const last=io.next(); ws.auth={status:'guest',epoch:2}; await io.sync();
  assert.equal(requests[5].init.signal.aborted,true);
  requests[5].reply(page([item('private.png')],'d:400')); await last;
  assert.deepEqual(state,filesState()); assert.equal(requests.length,6);
});

test('the first Files read expires before mount on an identity or route change', async () => {
  const sandbox={};
  runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  const {Vue}=sandbox;
  for (const leave of [ws=>ws.auth.epoch++,ws=>ws.route.section='settings']) {
    const {ws,requests}=harness();
    ws.auth=Vue.reactive(ws.auth);ws.route=Vue.reactive(ws.route);
    prepareFilesBrowser(ws,Vue);
    assert.equal(requests.length,2);
    leave(ws);
    assert.ok(requests.every(req=>req.init.signal.aborted));
    requests[0].reply(tree); requests[1].reply(page([row])); await tick();
    const {state,io}=takeFilesBrowser(ws,Vue);
    assert.deepEqual(state,filesState());
    io.dispose();
  }
});

test('bad payloads are not treated as a successful empty search', async () => {
  for (const data of [{}, {keys:[]},page([{name:'..',metadata:{}}]),page(['oops']),page([], 'wrong-source'),page(Array(201).fill(row))]) {
    const {io,state,requests} = harness({...home(),category:'image'}); const task=io.sync(); requests[0].reply(data); await task;
    assert.equal(state.listReady,false); assert.deepEqual(state.rows,[]); assert.match(state.listError,/未能读取/);
  }
});

test('real Pages handlers and migrated in-memory D1: nested paths, category across folders, Unicode search and an empty root', async t => {
  const env = makeMigratedEnv(); t.after(()=>env._db.close());
  Object.assign(env,{BASIC_USER:'fixture-user', BASIC_PASS:'fixture-only-password',img_url:{get:async()=>null,list:async()=>({keys:[],list_complete:true})}});
  const insert = env._db.prepare(`INSERT INTO files(id, kv_key, file_name, file_size, file_type, folder_path, uploaded_at, is_folder, storage)
    VALUES(?,?,?,42,'document',?,1800000000000,0,'r2')`);
  insert.run('01','k1','猫.JPG','相册/一月'); insert.run('02','k2','猫.txt','资料'); insert.run('03','k3','海边.jpg','相册/二月');
  env._db.prepare("INSERT INTO files(id,kv_key,file_name,folder_path,uploaded_at,is_folder,storage) VALUES('04','folder:constructor/空','空','constructor/空',1,1,'folder')").run();
  const batch=env.DB.batch;
  let treeBatches=0;
  env.DB.batch=statements=>{
    if(statements.length===2)treeBatches++;
    return batch(statements);
  };
  const requests = [];
  const ws={route:home(),auth:{status:'admin',epoch:1},verifiedFetch:async (path,init) => {
    const url=new URL(path,'https://kv.test'); requests.push(url);
    assert.equal(init.headers['X-KVault-List'],'workspace');
    const request=new Request(url,{headers:{...init.headers,Authorization:'Basic '+btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`)}});
    const ctx={env,request}; ctx.next=()=>url.pathname.endsWith('/folders') ? foldersHandler(ctx) : listHandler(ctx);
    return manage[1](ctx);
  }};
  const state=filesState(); const io=createFilesBrowser(ws,state); await io.sync();
  assert.deepEqual(state.rows,[]); assert.equal(state.listError,''); assert.equal(state.folderError,''); assert.equal(io.mayUpload(),true);
  assert.ok(state.folders.some(f=>f.path==='相册/一月' && f.parent==='相册'));
  assert.ok(state.folders.some(f=>f.path==='constructor' && f.count===0));
  assert.ok(state.folders.some(f=>f.path==='constructor/空' && f.count===0));
  assert.equal(treeBatches,1,'grouped counts and empty-folder markers share one D1 trip');
  ws.route.path='相册/一月'; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG']);
  ws.route.category='image'; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG','海边.jpg']);
  ws.route={...home(),q:'猫',scope:'all'}; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG','猫.txt']);
  assert.equal(requests.filter(url=>url.pathname.endsWith('/folders')).length,1);

  // Exercise the real 200-candidate D1 scan: 5 hits + 10 hits, with a third page left untouched.
  for (let i=0;i<400;i++) {
    const hit=i<5||(i>=200&&i<210)||i===399;
    insert.run('scan-'+String(i).padStart(3,'0'),'key-'+i,(hit?'匹配':'跳过')+i+'.txt','资料');
  }
  const start=requests.length;
  ws.route={...home(),q:'匹配',scope:'all'}; await io.sync();
  assert.equal(requests.length-start,2); assert.equal(state.rows.length,15); assert.match(state.after,/^d:/);
  await io.next(); assert.equal(requests.length-start,3); assert.equal(state.rows.length,16); assert.equal(state.after,null);
  env.DB.batch=async statements=>[ (await batch(statements))[0], {success:false,results:[]} ];
  const unavailable=await ws.verifiedFetch('/api/manage/folders',{headers:{'X-KVault-List':'workspace'}});
  assert.equal(unavailable.status,503,'incomplete markers cannot authorize a partial tree');
  assert.match(unavailable.headers.get('cache-control'),/^no-store/);
});

test('vendored Vue render: native component routes, private actions, preview reuse, scoped upload and expiry', async t => {
  // Inspect actual render output and handlers; browser layout and motion are covered by the phase browser suite.
  const sandbox={}; runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  const {Vue} = sandbox; const registry={};
  const globals={Vue,KVault:{fileIconClass:()=> 'kv-file-icon',formatBytes:n=>n+' B',scheduleDownload(p){registry.download=p;},copyText:async()=>true,showToast(){}},
    KVaultQuickLook:{open(...args){registry.preview=args;},close(){registry.closed=true;}},location:new URL('https://kv.test/')};
  for (const [key,value] of Object.entries(globals)) { const old=Object.getOwnPropertyDescriptor(globalThis,key); Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>old ? Object.defineProperty(globalThis,key,old) : delete globalThis[key]); }
  const requests = [];
  const ws=Vue.reactive({route:{...home(),path:'家/相册'},auth:{status:'pending',epoch:1},verifiedFetch:async url=>{
    requests.push(url); return response(url.includes('/folders') ? tree : page([row]));
  },href(section,patch) { return '/?'+new URLSearchParams({view:section,...patch}); },
    navigate(section,patch) { Object.assign(this.route,patch,{section}); }, uploadTo(path){registry.upload=path;}});
  const effect=Vue.effectScope(); t.after(()=>effect.stop()); const render=effect.run(()=>FilesView.setup({workspace:ws}));
  function nodes() { const out=[]; const visit=n=>{ if (!n || typeof n!=='object') return; if (Array.isArray(n)) return n.forEach(visit);
    out.push(n); if (typeof n.children?.default==='function') visit(n.children.default()); else visit(n.children); }; visit(render()); return out; }
  const find = pred => nodes().find(pred);
  const button = text => find(v=>v.type==='button' && (v.children===text || v.props?.['aria-label']===text));
  assert.equal(requests.length,0); assert.equal(button('上传到当前目录'),undefined);
  ws.auth.status='admin'; await Vue.nextTick(); await tick(); assert.equal(requests.length,2);
  const upload=button('上传到当前目录'); assert.equal(upload.props.disabled,false); upload.props.onClick(); assert.equal(registry.upload,'家/相册');
  const preview=find(v=>v.type==='a' && v.props.title===row.name);
  assert.equal(new URLSearchParams(preview.props.href.split('?')[1]).get('url'),fileHref(row));
  preview.props.onClick({preventDefault(){},currentTarget:{}}); assert.equal(registry.preview[1],0);
  const describe=registry.preview[3](registry.preview[0][0]); assert.equal(describe.url,'https://kv.test'+fileHref(row));
  // Body-level QuickLook is destroyed while covered and does not consume a captured row click.
  ws.auth.covered=true; assert.equal(registry.closed,true); registry.preview=null;
  let prevented=false; preview.props.onClick({preventDefault(){prevented=true;},currentTarget:{}});
  assert.equal(prevented,true); assert.equal(registry.preview,null);
  ws.auth.covered=false; assert.equal(registry.preview,null);
  preview.props.onClick({preventDefault(){},currentTarget:{}}); assert.equal(registry.preview[1],0);

  find(v=>v.props?.['aria-label']==='文件操作：'+row.name).props.onClick(); const download=button('下载'); download.props.onClick();
  assert.equal(registry.download.file.name,row.name); assert.equal(registry.download.source,'admin');
  button('筛选').props.onClick();
  const types=find(v=>v.type==='select'&&v.props['aria-label']==='文件类型');
  const image=types.children.find(v=>v.children==='图片');
  assert.equal(image.props.value,'image');
  types.props.onChange({currentTarget:{value:image.props.value}});
  await Vue.nextTick(); await tick();
  assert.match(requests.at(-1),/scope=all/); assert.match(requests.at(-1),/type=image/);
  assert.equal(button('上传到当前目录'),undefined);
  assert.equal(button('平铺视图').props['aria-pressed'],'true'); button('列表视图').props.onClick(); assert.equal(button('列表视图').props['aria-pressed'],'true');
  registry.download=null; ws.auth={status:'guest',epoch:2}; download.props.onClick(); upload.props.onClick(); await Vue.nextTick();
  assert.equal(registry.download,null); assert.equal(button('下载'),undefined); assert.equal(registry.closed,true);
});

test('vendored Vue render: ordinary folder and file names both honor descending order, with directories first', async t => {
  const sandbox={}; runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  const {Vue}=sandbox;
  const globals={Vue,KVault:{fileIconClass:()=> 'kv-file-icon',formatBytes:n=>n+' B',showToast(){}},
    location:new URL('https://kv.test/')};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key); Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const requests=[];
  const folders=['资料10','资料2','资料1','资料2/子目录'].map(path=>({path,fileCount:0}));
  const files=['文件10.txt','文件2.txt','文件1.txt'].map(name=>item(name));
  const ws=Vue.reactive({route:{...home(),sort:'nameAsc'},auth:{status:'admin',epoch:1},
    verifiedFetch:async url=>{requests.push(url);return response(url.includes('/folders')?{success:true,folders}:page(files));},
    href(section,patch){return '/?'+new URLSearchParams({view:section,...patch});},
    navigate(section,patch){Object.assign(this.route,patch,{section});},uploadTo(){}});
  const effect=Vue.effectScope(); t.after(()=>effect.stop());
  const render=effect.run(()=>FilesView.setup({workspace:ws,compact:false}));
  function nodes(){const out=[];const visit=n=>{if(!n||typeof n!=='object')return;if(Array.isArray(n))return n.forEach(visit);
    out.push(n);if(typeof n.children?.default==='function')visit(n.children.default());else visit(n.children);};visit(render());return out;}
  const displayed=()=>nodes().filter(n=>n.type==='li'&&/^(dir:|file:)/u.test(n.key||'')).map(n=>n.key);
  const ascending=['dir:资料1','dir:资料2','dir:资料10','file:文件1.txt','file:文件2.txt','file:文件10.txt'];
  const descending=['dir:资料10','dir:资料2','dir:资料1','file:文件10.txt','file:文件2.txt','file:文件1.txt'];
  const sort=async value=>{
    const select=nodes().find(n=>n.type==='select'&&n.props['aria-label']==='排序方式');
    select.props.onChange({currentTarget:{value}});await Vue.nextTick();
    assert.equal(ws.route.sort,value);
  };
  await Vue.nextTick();await tick();assert.equal(requests.length,2);
  assert.deepEqual(displayed(),ascending);
  await sort('nameDesc');assert.deepEqual(displayed(),descending);
  await sort('nameAsc');assert.deepEqual(displayed(),ascending);
  await sort('dateDesc');assert.deepEqual(displayed(),ascending,'time order keeps the existing directory-first ascending names');
  assert.equal(requests.length,2,'display sorting neither fetches another page nor reloads the tree');
});

test('vendored Vue render: compact menu leaves native select keyboard defaults intact', async t => {
  const sandbox={};runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  const {Vue}=sandbox;
  // No KVaultControls enhancement: exercise the native select fallback.
  const globals={Vue,KVault:{fileIconClass:()=> 'kv-file-icon',formatBytes:n=>n+' B',showToast(){}},
    KVaultControls:undefined,location:new URL('https://kv.test/')};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const requests=[];
  const ws=Vue.reactive({route:{...home(),sort:'nameAsc'},auth:{status:'admin',epoch:1},
    verifiedFetch:async url=>{requests.push(url);return response(url.includes('/folders')?tree:page([row]));},
    href(section,patch){return '/?'+new URLSearchParams({view:section,...patch});},
    navigate(section,patch){Object.assign(this.route,patch,{section});},uploadTo(){}});
  const effect=Vue.effectScope();t.after(()=>effect.stop());
  const render=effect.run(()=>FilesView.setup({workspace:ws,compact:true}));
  function nodes(root=render()){const out=[];const visit=n=>{if(!n||typeof n!=='object')return;if(Array.isArray(n))return n.forEach(visit);
    out.push(n);if(typeof n.children?.default==='function')visit(n.children.default());else visit(n.children);};visit(root);return out;}
  await Vue.nextTick();await tick();
  const trigger=nodes().find(n=>n.type==='button'&&n.props?.['aria-label']==='更多操作');
  assert.ok(trigger);trigger.props.onClick({currentTarget:{}});
  const dialog=nodes().find(n=>n.type==='dialog'&&n.props?.['aria-label']==='更多操作');
  assert.ok(dialog);
  const select=nodes(dialog).find(n=>n.type==='select'&&n.props?.['aria-label']==='排序方式');
  assert.ok(select,'compact menu retains the native sort control when enhancement is unavailable');
  const choices=nodes(dialog).filter(n=>n.type==='button'&&!n.props?.disabled);
  assert.ok(choices.length>=2,'ordinary menu also has enabled command buttons');
  const focused=[];
  const buttons=choices.map((_,i)=>({closest:()=>null,focus:()=>focused.push(i)}));
  const targetSelect={closest:selector=>selector==='select'?targetSelect:null};
  const targetRadio={closest:()=>null};
  const currentTarget={querySelectorAll:selector=>{assert.equal(selector,'button:enabled');return buttons;}};
  function press(target,key,defaultPrevented=false){
    focused.length=0;
    const ev={target,key,currentTarget,defaultPrevented,preventDefault(){this.defaultPrevented=true;}};
    dialog.props.onKeydown(ev);return {prevented:ev.defaultPrevented,focused:[...focused]};
  }
  for(const key of ['ArrowDown','ArrowUp','Home','End'])
    assert.deepEqual(press(targetSelect,key),{prevented:false,focused:[]},'native select must retain '+key);
  assert.deepEqual(press(buttons[0],'ArrowDown'),{prevented:true,focused:[1]});
  assert.deepEqual(press(buttons[0],'ArrowUp'),{prevented:true,focused:[buttons.length-1]});
  assert.deepEqual(press(buttons.at(-1),'ArrowDown'),{prevented:true,focused:[0]});
  assert.deepEqual(press(buttons[1],'Home'),{prevented:true,focused:[0]});
  assert.deepEqual(press(buttons[0],'End'),{prevented:true,focused:[buttons.length-1]});
  for(const key of ['ArrowDown','ArrowUp','Home','End'])
    assert.deepEqual(press(targetRadio,key,true),{prevented:true,focused:[]},'already-handled enhanced radio events stay local');
  for(const key of ['Tab','Escape'])
    assert.deepEqual(press(buttons[0],key),{prevented:false,focused:[]});
  assert.equal(typeof dialog.props.onCancel,'function','native escape/cancel handler remains attached');
  assert.equal(ws.route.sort,'nameAsc','navigation keys never commit a new sort themselves');
  assert.equal(requests.length,2,'keyboard model never issues another request');
});

async function waitForRead(requests,n) {
  for(let i=0;requests.length<n&&i<200;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(requests.length,n);
}

test('a committed transfer revalidates only its cached scope, defers while hidden and coalesces during a read', async t => {
  const {io,ws,requests,state}=harness({...home(),path:'家/相册',storage:'r2',q:'照片'});
  t.after(io.dispose);
  const first=io.sync();requests[0].reply(tree);requests[1].reply(page([row]));await first;
  const prior=state.rows[0];
  ws.route={...home(),section:'transfers'};await io.sync();
  io.uploaded('家/相册'); io.uploaded('家/相册');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(requests.length,2,'no hidden management read');
  ws.route={...home(),path:'家/相册',storage:'r2',q:'照片'};await io.sync();
  await waitForRead(requests,3);
  assert.equal(requests[2].url,requests[1].url,'same folder, query and storage filter');
  assert.ok(io.mayOpen(prior),'keep verified rows through reconciliation');
  io.uploaded('家/相册');io.uploaded('家/相册');
  requests[2].reply(page([row,item('照片1.jpg')],'d:200'));await tick();
  assert.equal(requests.length,4);assert.deepEqual(state.rows,[row],'a sparse partial page must not replace the visible list');
  requests[3].reply(page([item('照片2.jpg')]));await tick();
  assert.equal(state.rows.length,3);assert.ok(io.mayOpen(prior),'unchanged selected row retains identity');
  await waitForRead(requests,5);
  requests[4].reply(page([row,item('照片3.jpg')]));await tick();
  assert.deepEqual(state.rows.map(r=>r.name),[row.name,'照片3.jpg']);
  io.uploaded('另一个目录');await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(requests.length,5,'no unrelated folder or extra tree reads');
});

test('receipt refresh respects authorization, preserves the paging tail and ignores late results', async t => {
  const {io,ws,requests,state}=harness({...home(),category:'image'});
  t.after(io.dispose);
  const old=Array.from({length:15},(_,i)=>item('图'+i+'.png'));
  const first=io.sync();requests[0].reply(page(old,'d:200'));await first;
  const second=io.next();requests[1].reply(page([row]));await second;
  ws.auth.covered=true;io.uploaded('家/相册');
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(requests.length,2);
  ws.auth.covered=false;await io.sync();
  await waitForRead(requests,3);
  assert.equal(requests[2].url,requests[0].url);
  requests[2].reply(page([item('新增.png'),...old.slice(1)],'d:200'));await tick();
  assert.equal(state.rows.length,16);assert.equal(state.after,null);assert.equal(state.rows.at(-1).name,row.name);
  assert.equal(state.rows[0].name,'新增.png');assert.ok(!state.rows.some(r=>r.name===old[0].name));
  io.uploaded('家/相册');await waitForRead(requests,4);
  ws.route=home();const next=io.sync();assert.ok(requests[3].init.signal.aborted);
  requests[3].reply(page([item('过期.png')]));requests[4].reply(tree);requests[5].reply(page([item('根目录.txt')]));await next;
  assert.deepEqual(state.rows.map(r=>r.name),['根目录.txt']);
  io.uploaded('');ws.auth={status:'guest',epoch:2};io.resetAuth();
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(requests.length,6);assert.deepEqual(state,filesState());
});


test('failed automatic revalidation retains loaded results and retries only the read from the head', async t => {
  const {io,requests,state}=harness({...home(),category:'image'});
  t.after(io.dispose);
  const old=Array.from({length:15},(_,i)=>item('图'+i+'.png'));
  const first=io.sync();requests[0].reply(page(old,'d:200'));await first;
  io.uploaded('');
  await waitForRead(requests,2);
  requests[1].reply(page([item('new.png')],'d:180'));await tick();
  requests[2].reply({},503);await tick();
  assert.deepEqual(state.rows,old);assert.equal(state.after,'d:200');assert.match(state.listError,/未能更新/);
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(requests.length,3,'no background retry loop');
  const manual=io.retryList();assert.equal(requests[3].url,requests[0].url);
  requests[3].reply(page([item('new.png'),...old]));await manual;
  assert.equal(state.listError,'');assert.equal(state.rows.length,16);assert.equal(state.after,null);
});

test('collapsed gaps consume the existing three-page budget and protect continuation state',async()=>{
  const {io,requests,state}=harness({...home(),category:'image'});
  const read=io.sync();
  assert.equal(requests[0].init.headers['X-KVault-Skip-Empty'],'1');
  requests[0].reply({...page([item('one.jpg')],'d:400'),skipped:['d:200']});
  await tick();
  assert.equal(requests[1].init.headers['X-KVault-Skip-Empty'],undefined);
  requests[1].reply(page([item('two.jpg')],'d:600'));
  await read;
  assert.equal(requests.length,2);
  assert.deepEqual(state.rows.map(r=>r.name),['one.jpg','two.jpg']);
  assert.equal(state.after,'d:600');
  const more=io.next();
  requests[2].reply({...page([],'d:1200'),skipped:['d:800','d:1000']});
  await more;assert.equal(requests.length,3);
  assert.equal(state.after,'d:1200');
  for(const skipped of [['d:200'],['d:1400','d:1400'],['d:1200'],['d:1600'],['k:1400'],['d:a','d:b','d:c'],null]){
    const invalid=io.next();
    requests.at(-1).reply({...page([item('invalid.jpg')],'d:1600'),skipped});
    await invalid;
    assert.match(state.listError,/下一批/);assert.equal(state.after,'d:1200');assert.equal(state.rows.length,2);
  }
  const retry=io.retryList();
  requests.at(-1).reply({...page([item('three.jpg')]),skipped:['d:1400']});
  await retry;assert.equal(state.listError,'');assert.equal(state.rows.length,3);
});

test('a revalidated upload landing on a formerly empty page preserves the loaded tail',async t=>{
  const {io,requests,state}=harness({...home(),category:'image'});
  t.after(io.dispose);
  const old=Array.from({length:15},(_,i)=>item('old'+i+'.jpg'));
  const first=io.sync();
  requests[0].reply({...page(old,'d:600'),skipped:['d:200','d:400']});await first;
  const more=io.next();requests[1].reply(page([item('tail.jpg')]));await more;
  io.uploaded('');
  await waitForRead(requests,3);
  const fresh=Array.from({length:15},(_,i)=>item('new'+i+'.jpg'));
  requests[2].reply(page(fresh,'d:200'));await tick();
  assert.deepEqual(state.rows.map(r=>r.name),[...fresh,...old,item('tail.jpg')].map(r=>r.name));
  assert.equal(state.after,null);
});

test('createEntryLongPress activates on hold, suppresses trailing click/touch contextmenu, and cancels on move or interruption', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const activated=[], vibrated=[];
  const lp=createEntryLongPress({
    delay:380,
    tolerance:14,
    suppressMs:500,
    canActivate:(_k,target)=>Boolean(target?.ok),
    activate:(key,target)=>{activated.push([key,target.id]);return true;},
    vibrate:type=>vibrated.push(type),
  });
  t.after(()=>lp.dispose());
  const entryEl={isConnected:true,closest:()=>null};
  const plainTarget={closest:()=>null};
  const moreTarget={closest:sel=>sel.includes('.nf-more')?{}:null};
  const handlers=lp.bind('file:a',{id:'a',ok:true});

  // Excluded child (.nf-more), secondary button, and modifier keys never arm.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:1,pointerType:'touch',clientX:10,clientY:10,target:moreTarget,currentTarget:entryEl});
  t.mock.timers.tick(400);
  assert.deepEqual(activated,[]);
  handlers.onPointerdown({isPrimary:true,button:2,pointerId:1,pointerType:'mouse',clientX:10,clientY:10,target:plainTarget,currentTarget:entryEl});
  handlers.onPointerdown({isPrimary:true,button:0,ctrlKey:true,pointerId:1,pointerType:'mouse',clientX:10,clientY:10,target:plainTarget,currentTarget:entryEl});
  t.mock.timers.tick(400);
  assert.deepEqual(activated,[]);

  // Movement past tolerance cancels before threshold.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:2,pointerType:'touch',clientX:20,clientY:20,target:plainTarget,currentTarget:entryEl});
  handlers.onPointermove({pointerId:2,clientX:20,clientY:35});
  t.mock.timers.tick(400);
  assert.deepEqual(activated,[]);

  // Multi-touch cancels an armed hold.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:3,pointerType:'touch',clientX:20,clientY:20,target:plainTarget,currentTarget:entryEl});
  handlers.onPointerdown({isPrimary:false,button:0,pointerId:4,pointerType:'touch',clientX:40,clientY:40,target:plainTarget,currentTarget:entryEl});
  t.mock.timers.tick(400);
  assert.deepEqual(activated,[]);

  // Touch hold triggers at 380ms, vibrates, prevents touch contextmenu, and consumes trailing click once.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:5,pointerType:'touch',clientX:30,clientY:30,target:plainTarget,currentTarget:entryEl});
  handlers.onPointermove({pointerId:5,clientX:38,clientY:36}); // within 14px tolerance
  t.mock.timers.tick(379);
  assert.deepEqual(activated,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(activated,[['file:a','a']]);
  assert.deepEqual(vibrated,['touch']);

  let touchCtxPrevented=false;
  handlers.onContextmenu({target:plainTarget,preventDefault(){touchCtxPrevented=true;}});
  assert.equal(touchCtxPrevented,true,'touch long-press suppresses fallback MouseEvent contextmenu');

  handlers.onPointerup({pointerId:5});
  let clickPrevented=false, clickStopped=false;
  assert.equal(lp.consumeClick('file:a',{preventDefault(){clickPrevented=true;},stopPropagation(){clickStopped=true;}}),true);
  assert.equal(clickPrevented,true);
  assert.equal(clickStopped,true);
  assert.equal(lp.consumeClick('file:a',{}),false,'suppression consumes only the trailing click');

  // Mouse long-press works, skips touch-only contextmenu suppression, and fallback clears suppression when no click arrives.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:6,pointerType:'mouse',clientX:50,clientY:50,target:plainTarget,currentTarget:entryEl});
  t.mock.timers.tick(380);
  assert.equal(activated.length,2);
  let mouseCtxPrevented=false;
  handlers.onContextmenu({pointerType:'mouse',target:plainTarget,preventDefault(){mouseCtxPrevented=true;}});
  assert.equal(mouseCtxPrevented,false,'desktop mouse contextmenu stays intact');
  handlers.onPointerup({pointerId:6});
  t.mock.timers.tick(500);
  assert.equal(lp.consumeClick('file:a',{}),false,'fallback timer clears unconsumed suppression after release');

  // Keydown clears suppression before keyboard activation.
  handlers.onPointerdown({isPrimary:true,button:0,pointerId:7,pointerType:'touch',clientX:10,clientY:10,target:plainTarget,currentTarget:entryEl});
  t.mock.timers.tick(380);
  handlers.onPointerup({pointerId:7});
  handlers.onKeydown({});
  assert.equal(lp.consumeClick('file:a',{}),false);
});

test('vendored Vue render: long-pressing a file or folder enters multi-select, toggles others, and skips receipts', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const sandbox={}; runInNewContext(readFileSync(new URL('../assets/vendor/vue.runtime.global.prod.js',import.meta.url),'utf8'),sandbox);
  const {Vue}=sandbox; const registry={preview:0};
  const globals={Vue,KVault:{fileIconClass:()=>'kv-file-icon',formatBytes:n=>n+' B',showToast(){}},
    KVaultQuickLook:{open(){registry.preview++;},close(){}},location:new URL('https://kv.test/')};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key); Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
  }
  const files=[item('alpha.txt'),item('beta.txt')];
  const folders={success:true,folders:[{path:'资料',fileCount:1}]};
  const ws=Vue.reactive({route:home(),auth:{status:'admin',epoch:1},
    verifiedFetch:async url=>response(url.includes('/folders')?folders:page(files)),
    href(section,patch){return '/?'+new URLSearchParams({view:section,...patch});},
    navigate(section,patch){Object.assign(this.route,patch,{section});},uploadTo(){}});
  const effect=Vue.effectScope(); t.after(()=>effect.stop());
  const render=effect.run(()=>FilesView.setup({workspace:ws,compact:true}));
  function nodes(root=render()){const out=[];const visit=n=>{if(!n||typeof n!=='object')return;if(Array.isArray(n))return n.forEach(visit);
    out.push(n);if(typeof n.children?.default==='function')visit(n.children.default());else visit(n.children);};visit(root);return out;}
  const entry=key=>nodes().find(n=>n.type==='li'&&n.key===key);
  const checkbox=label=>nodes().find(n=>n.type==='input'&&n.props?.['aria-label']===label);
  const main=li=>nodes(li).find(n=>n.props?.class==='nf-main');
  await Vue.nextTick(); await tick();

  // Long-press alpha.txt to enter selection mode.
  const alphaLi=entry('file:alpha.txt');
  const target={closest:()=>null}, el={isConnected:true,closest:()=>null};
  alphaLi.props.onPointerdown({isPrimary:true,button:0,pointerId:1,pointerType:'touch',clientX:10,clientY:10,target,currentTarget:el});
  t.mock.timers.tick(380);
  alphaLi.props.onPointerup({pointerId:1});
  let prevented=false;
  main(entry('file:alpha.txt')).props.onClick({preventDefault(){prevented=true;},stopPropagation(){},currentTarget:{}});
  assert.equal(prevented,true,'trailing click after long-press is prevented');
  assert.equal(registry.preview,0,'long-press release must not open preview');
  assert.equal(checkbox('批量选择：alpha.txt')?.props.checked,true);

  // Tapping beta.txt and folder 资料 adds them to multi-selection without opening or navigating.
  main(entry('file:beta.txt')).props.onClick({preventDefault(){},currentTarget:{}});
  main(entry('dir:资料')).props.onClick({preventDefault(){},currentTarget:{}});
  assert.equal(checkbox('批量选择：beta.txt')?.props.checked,true);
  assert.equal(checkbox('批量选择：资料')?.props.checked,true);
  assert.equal(ws.route.path,'','folder click in selection mode must not navigate');
  assert.equal(registry.preview,0);

  // Long-pressing an already-selected item in selection mode toggles it off without opening.
  const betaLi=entry('file:beta.txt');
  betaLi.props.onPointerdown({isPrimary:true,button:0,pointerId:2,pointerType:'touch',clientX:10,clientY:10,target,currentTarget:el});
  t.mock.timers.tick(380);
  betaLi.props.onPointerup({pointerId:2});
  main(entry('file:beta.txt')).props.onClick({preventDefault(){},stopPropagation(){},currentTarget:{}});
  assert.equal(checkbox('批量选择：beta.txt')?.props.checked,false);
  assert.equal(checkbox('批量选择：alpha.txt')?.props.checked,true);

  // Exit selection mode, then long-press a folder directly to enter selection mode.
  const done=nodes().find(n=>n.type==='button'&&n.props?.['aria-label']==='退出选择');
  done.props.onClick();
  assert.equal(checkbox('批量选择：alpha.txt'),undefined);
  const folderLi=entry('dir:资料');
  folderLi.props.onPointerdown({isPrimary:true,button:0,pointerId:3,pointerType:'touch',clientX:15,clientY:15,target,currentTarget:el});
  t.mock.timers.tick(380);
  folderLi.props.onPointerup({pointerId:3});
  main(entry('dir:资料')).props.onClick({preventDefault(){},stopPropagation(){},currentTarget:{}});
  assert.equal(ws.route.path,'','folder long-press must not open folder');
  assert.equal(checkbox('批量选择：资料')?.props.checked,true);

  // An unconfirmed upload receipt cannot trigger long-press selection.
  nodes().find(n=>n.type==='button'&&n.props?.['aria-label']==='退出选择').props.onClick();
  assert.equal(ws.onUploadReceipt({epoch:1,key:'receipt.png',url:'https://kv.test/file/receipt.png',fileName:'receipt.png',nameKnown:true,folderPath:'',size:99}),true);
  await Vue.nextTick();
  const receiptLi=entry('file:receipt.png');
  assert.equal(receiptLi.props['data-file-origin'],'receipt');
  receiptLi.props.onPointerdown({isPrimary:true,button:0,pointerId:4,pointerType:'touch',clientX:10,clientY:10,target,currentTarget:el});
  t.mock.timers.tick(400);
  assert.equal(nodes().find(n=>n.type==='button'&&n.props?.['aria-label']==='退出选择'),undefined);

  // Covering auth cancels an armed long-press before it fires.
  entry('file:alpha.txt').props.onPointerdown({isPrimary:true,button:0,pointerId:5,pointerType:'touch',clientX:10,clientY:10,target,currentTarget:el});
  ws.auth.covered=true;
  await Vue.nextTick();
  t.mock.timers.tick(400);
  assert.equal(nodes().find(n=>n.type==='button'&&n.props?.['aria-label']==='退出选择'),undefined);
});
