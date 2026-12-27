import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {makeMigratedEnv} from './test-utils.mjs';
import {onRequest as dbStatus} from '../functions/api/admin/db-status.js';
import {createFileCheckLinks} from '../assets/js/native-workspace/files.mjs';
import {createNativeChecks,handoffCheck,takeCheck} from '../assets/js/native-workspace/settings-consistency.mjs';
const origin='https://synthetic-checks.invalid', source=readFileSync(new URL('../assets/js/admin-consistency.js',import.meta.url),'utf8');
const dbKey='kvault:consistency-global:v1';globalThis.location={origin};
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
function lane(fetchPage,storage=new Map()){
  const window={},calls=[],engineEnv={window,Request,URL,URLSearchParams,AbortController,Date,setTimeout,clearTimeout,location:{origin},
    sessionStorage:{setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k)||null,removeItem:k=>storage.delete(k)}};
  vm.runInNewContext(source,engineEnv);
  const ws={route:{section:'settings',group:'maintenance'},auth:{epoch:1,status:'admin'},verifiedFetch:async(url,init)=>{
    assert.equal(init.method,'GET');assert.ok(!url.includes('apply='));const u=new URL(url,origin);calls.push(u);return fetchPage(u,init,calls.length);
  }};
  return {ws,calls,storage,engine:window.KVaultConsistency,make:()=>createNativeChecks(ws,{engine:window.KVaultConsistency})};
}
const report=(fields={},through=5)=>Response.json({success:true,target:'global',through,checks:[{
  scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,findings:{},skipReasons:{},examples:[],next:null,...fields,
}]});
test('native global scan through real db-status contract uses only SELECTs and object metadata, and does not start on navigation',async t=>{
  const {DB,_db}=makeMigratedEnv();t.after(()=>_db.close());const old=Date.now()-4*86400000;
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run('isolated',old);
  _db.prepare('INSERT INTO files(id,folder_path,file_name,storage,storage_key,file_size,uploaded_at,updated_at,is_folder) VALUES(?,?,?,?,?,?,?,?,0)')
    .run('fixture-id','','note.txt','r2','isolated-key',1,old,old);
  const heads=[];const env={DB:{prepare(sql){assert.match(sql,/^SELECT\b/i);return DB.prepare(sql);}},
    img_url:{get:async k=>k==='config:d1-authority'?{databaseId:'isolated'}:null},
    R2_BUCKET:{async head(k){heads.push(k);return {size:1,etag:'fixture',version:'1'};}}};
  const a=lane((u,init)=>dbStatus({env,request:new Request(u,init)})),c=a.make();assert.equal(a.calls.length,0);
  await c.start('global');assert.equal(c.s.globalCheckProgress.verified,1);assert.equal(c.s.globalConsistencySummary().kind,'ok');
  assert.deepEqual(heads,['isolated-key']);assert.equal(a.calls.length,1);assert.equal(a.storage.size,0);
});
test('Telegram opt-in cooldown consumes no cursor, names or detail; restored checkpoint remains manual and scoped',async()=>{
  const a=lane(()=>report({coverage:'partial',scanned:0,verified:0,notChecked:0,retryAfter:20,examples:[{locator:'do-not-persist'}]}));
  const c=a.make();c.s.setGlobalConsistencyTelegram(true);await c.start('global');
  assert.equal(a.calls[0].searchParams.get('telegram'),'1');assert.equal(c.s.globalCheckProgress.pages,0);
  assert.equal(c.s.globalCheckProgress.after,0);assert.equal(c.s.globalCheckState,'throttled');
  const checkpoint=JSON.parse(a.storage.get(dbKey));assert.equal(checkpoint.through,5);assert.ok(checkpoint.retryAt>Date.now());
  assert.ok(!JSON.stringify(checkpoint).includes('do-not-persist'));c.dispose();
  const restored=a.make();assert.equal(a.calls.length,1);await restored.start('global',true);assert.equal(a.calls.length,1);
  a.ws.auth.epoch++;restored.dispose();assert.equal(a.storage.size,1); // pagehide also bumps the epoch, but the next authenticated load may resume.
  a.engine.forgetGlobalCheckpoint();assert.equal(a.storage.size,0);
});
test('sampled never gets a green result; cancellation discards a late page and never follows after navigation',async()=>{
  const sample=lane(()=>report({coverage:'partial',scanned:1,verified:0,notChecked:1,sampled:1,skipReasons:{telegram_sampled:1}}));const c=sample.make();
  c.s.setGlobalConsistencyTelegram(true);await c.start('global');assert.equal(c.s.globalConsistencySummary().kind,'partial');
  const g=deferred();const late=lane(()=>g.promise),lc=late.make(),pending=lc.start('global');
  lc.pause();late.ws.route.section='files';g.resolve(report({coverage:'partial',next:'2'}));await pending;
  assert.equal(lc.s.globalCheckProgress.scanned,0);assert.equal(late.calls.length,1);
  late.ws.auth.status='guest';assert.equal(late.make(),null);await lc.start('global',true);assert.equal(late.calls.length,1);
});
test('global page sequence resumes at last committed cursor and fixed high-water mark, without storing problem paths',async()=>{
  const a=lane((_u,_i,n)=>n===1?report({coverage:'partial',next:'2',problemFiles:[{name:'private name',folderPath:'private folder',kinds:['abnormal_file_record']}]}):report());
  const c=a.make();await c.start('global');assert.equal(a.calls.length,2);assert.equal(a.calls[1].searchParams.get('after'),'2');
  assert.equal(a.calls[1].searchParams.get('through'),'5');assert.equal(c.s.globalCheckProgress.pages,2);assert.equal(a.storage.size,0);
});
test('Files handoff is memory-only, epoch-bound and never starts a network read',()=>{
  const ws={route:{section:'files'},auth:{status:'admin',epoch:3},navigate(section,patch){assert.deepEqual(patch,{group:'maintenance'});ws.route={section,...patch};}};
  const target={kind:'file',value:'internal-record-id',label:'holiday.jpg'};let notify,unsub=0;
  assert.ok(handoffCheck(ws,target,(_read,fn)=>{notify=fn;return()=>{unsub++;};}));assert.ok(!JSON.stringify(ws).includes(target.value));
  assert.deepEqual(takeCheck(ws),target);assert.equal(unsub,1);assert.equal(takeCheck(ws),null);
  ws.route.section='files';assert.ok(handoffCheck(ws,target,(_read,fn)=>{notify=fn;return()=>{};}));
  ws.auth.epoch++;notify();assert.equal(takeCheck(ws),null);ws.route.section='files';ws.auth.status='guest';assert.equal(handoffCheck(ws,target),false);
});

test('Files only hands off actual indexed rows or its verified current folder, never a guessed object key or a receipt',()=>{
  let writes=0,file,folder=true;
  const ws={route:{section:'files',path:'all/folder'},auth:{status:'admin',epoch:2},navigate(section,patch){writes++;assert.deepEqual(patch,{group:'maintenance'});Object.assign(ws.route,{section,...patch});}};
  const row={id:'d1-canonical',name:'kv-object.jpg',metadata:{fileName:'photo.jpg'}},kvOnly={name:row.name,metadata:{id:'not-authority'}};
  const links=createFileCheckLinks(ws,{mayOpen:r=>r===file,mayUpload:()=>folder});
  file=kvOnly;assert.equal(links.file(kvOnly),null);assert.equal(links.file(row),null);assert.equal(links.openFile(row),false);
  file=row;assert.ok(links.openFile(row));assert.deepEqual(takeCheck(ws),{kind:'file',value:row.id,label:'photo.jpg'});
  ws.route.section='files';assert.equal(links.openFolder('wrong'),false);folder=false;assert.equal(links.openFolder('all/folder'),false);
  folder=true;assert.ok(links.openFolder('all/folder'));assert.deepEqual(takeCheck(ws),{kind:'folder',value:'all/folder',label:'folder'});
  ws.route.section='files';ws.auth.status='guest';assert.equal(links.openFile(row),false);assert.equal(writes,2);
});
