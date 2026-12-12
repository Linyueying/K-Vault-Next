import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createFilesBrowser, fileHref, filesQuery, filesState, isFolderPath } from '../assets/js/native-workspace/files2-controller.mjs';
import { FilesView } from '../assets/js/native-workspace/files.mjs';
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

test('sparse pages require explicit continuation, retry is non-destructive, duplicates and old cursor cycles are rejected', async () => {
  const {io,requests,state}=harness({...home(),category:'video'});
  let task=io.sync(); requests[0].reply(page([],'d:200')); await task;
  assert.equal(state.listReady,true); assert.equal(state.after,'d:200'); assert.equal(requests.length,1);
  task=io.next(); await io.next(); assert.equal(requests.length,2); requests[1].reply(page([row],'d:400')); await task;
  task=io.next(); requests[2].reply({},503); await task; assert.equal(state.rows.length,1); assert.equal(state.after,'d:400'); assert.match(state.listError,/下一批/);
  task=io.retryList(); requests[3].reply(page([row,item('last.mp4')],'d:200')); await task;
  assert.match(state.listError,/下一批/); assert.deepEqual(state.rows.map(r=>r.name),[row.name]);
  task=io.retryList(); requests[4].reply(page([row,item('last.mp4')])); await task;
  assert.equal(state.listError,''); assert.equal(state.after,null); assert.deepEqual(state.rows.map(r=>r.name),[row.name,'last.mp4']);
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
  const requests = [];
  const ws={route:home(),auth:{status:'admin',epoch:1},verifiedFetch:async path => {
    const url=new URL(path,'https://kv.test'); requests.push(url);
    const request=new Request(url,{headers:{Authorization:'Basic '+btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`)}});
    const ctx={env,request}; ctx.next=()=>url.pathname.endsWith('/folders') ? foldersHandler(ctx) : listHandler(ctx);
    return manage[1](ctx);
  }};
  const state=filesState(); const io=createFilesBrowser(ws,state); await io.sync();
  assert.deepEqual(state.rows,[]); assert.equal(state.listError,''); assert.equal(state.folderError,''); assert.equal(io.mayUpload(),true);
  assert.ok(state.folders.some(f=>f.path==='相册/一月' && f.parent==='相册'));
  ws.route.path='相册/一月'; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG']);
  ws.route.category='image'; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG','海边.jpg']);
  ws.route={...home(),q:'猫',scope:'all'}; await io.sync(); assert.deepEqual(state.rows.map(r=>r.metadata.fileName),['猫.JPG','猫.txt']);
  assert.equal(requests.filter(url=>url.pathname.endsWith('/folders')).length,1);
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
  button('筛选').props.onClick(); button('图片').props.onClick(); await Vue.nextTick(); await tick(); assert.match(requests.at(-1),/scope=all/); assert.equal(button('上传到当前目录'),undefined);
  assert.equal(button('平铺视图').props['aria-pressed'],'true'); button('列表视图').props.onClick(); assert.equal(button('列表视图').props['aria-pressed'],'true');
  registry.download=null; ws.auth={status:'guest',epoch:2}; download.props.onClick(); upload.props.onClick(); await Vue.nextTick();
  assert.equal(registry.download,null); assert.equal(button('下载'),undefined); assert.equal(registry.closed,true);
});
