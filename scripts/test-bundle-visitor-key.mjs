// Only isolated synthetic D1/KV, R2 and legitimate admin fixture credentials.
// These tests do not send requests to remote sites or recover passwords.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createFixture,fixtures,groupPass,memberPass,cookiePair,png,base} from './bundle-member-fixture.mjs';
import {onRequest as root} from '../functions/_middleware.js';
import {onRequest as manage} from '../functions/api/manage/_middleware.js';
import {onRequest as write} from '../functions/api/manage/share-bundle.js';
import {ensureSchema} from '../functions/utils/schema.js';
import {makeMigratedEnv} from './test-utils.mjs';

const user='synthetic-local-admin',password='disposable-local-site-test';
const basic='Basic '+btoa(user+':'+password);
const scopeFile='r2:'+fixtures[0].id;
const row=f=>f.env._db.prepare('SELECT * FROM bundle_visitor_key').get()||null;
const grant=result=>cookiePair(result);
const groupHeader={'X-KVault-Share-Password':encodeURIComponent(groupPass)};
const currentPath=async result=>(await result.json()).files[0].fileUrl;
const expectStatus=(response,status)=>assert.equal(response.status,status);
async function fixture(t,options={}) {
  const f=await createFixture({secret:'',...options});
  t.after(f.close);
  Object.assign(f.env,{BASIC_USER:user,BASIC_PASS:password});
  return f;
}
async function mutate(f,body,{authorized=true}={}) {
  const request=new Request(base+'/api/manage/share-bundle',{
    method:'POST',headers:{'Content-Type':'application/json','Origin':base,
      ...(authorized?{Authorization:basic}:{})},body:JSON.stringify(body),
  });
  const ctx={env:f.env,request,data:{},waitUntil(){},next:()=>write(ctx)};
  return root({...ctx,next:()=>manage[0]({...ctx,next:()=>manage[1](ctx)})});
}
function pending(f) {
  const saved=row(f);assert.ok(saved);
  assert.deepEqual({...saved},{singleton:1,state:0,database_id:null,signing_key:null});
}
function active(f) {
  const saved=row(f);assert.ok(saved);
  assert.equal(saved.state,1); assert.match(saved.signing_key,/^[a-f0-9]{64}$/);
  assert.equal(saved.database_id,'synthetic-bundle-fixture');return saved;
}
const change=(slug,opts={})=>({action:'update',slug,title:'normal updated',...opts});
function keyWriteTrace(f,injector) {
  const original=f.env.DB;let count=0;
  f.env.DB={...original,prepare(sql){
    const st=original.prepare(sql);
    if(!sql.startsWith('UPDATE bundle_visitor_key SET'))return st;
    return {...st,bind(...args){
      const bound=st.bind(...args);
      return {...bound,run:async()=>{count++;return injector?injector(bound,count):bound.run();}};
    }};
  }};
  return {count:()=>count,restore:()=>{f.env.DB=original;}};
}

test('pending key is never initialized by public requests, invalid management or failed auth; legitimate concurrent writes confirm one winner',async t=>{
  const f=await fixture(t);
  pending(f);
  // Hold both actual conditional writes until both requests have observed
  // the pending sentinel, so this exercises a real contested update.
  let release;
  const bothWriters=new Promise(resolve=>{release=resolve;});
  const changes=[];
  const trace=keyWriteTrace(f,async(bound,count)=>{
    if(count===2)release();
    await Promise.race([bothWriters,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('fixture did not reach two writers')),3000);timer.unref();})]);
    const r=await bound.run();changes.push(r.meta.changes);return r;
  });
  const legacy=await f.list('live-photos','');expectStatus(legacy,200);
  const oldPath=await currentPath(legacy);
  assert.match(oldPath,/\/[sdk]\d+\.[a-f0-9]{64}$/);
  expectStatus(await f.list(),503);
  expectStatus(await f.fetchRoute(oldPath),200);
  expectStatus(await mutate(f,change('scope-a'),{authorized:false}),401);
  expectStatus(await mutate(f,{slug:'bad-empty',fileIds:[]}),400);
  pending(f);assert.equal(trace.count(),0);
  // Two separately authorized requests can race before either has written.
  const results=await Promise.all(['scope-a','scope-b'].map(slug=>mutate(f,change(slug))));
  for(const r of results)expectStatus(r,200);
  const winner=active(f);
  assert.equal(trace.count(),2);assert.deepEqual(changes.sort(),[0,1]);
  const after=await f.list();expectStatus(after,200);
  const path=await currentPath(after.clone()), cookie=grant(after);
  assert.match(path,/\/[sdk]\d+\.v2\.[a-f0-9]{32}\.[a-f0-9]{64}$/);
  assert.match(cookie,/=v2\.[a-f0-9]{32}\./);
  assert.ok(!path.includes(winner.signing_key)&&!cookie.includes(winner.signing_key));
  const r=await f.fetchRoute(path,{headers:{Cookie:cookie}});
  expectStatus(r,200);assert.deepEqual(Buffer.from(await r.arrayBuffer()),png);
  expectStatus(await f.fetchRoute(oldPath),200);
  expectStatus(await mutate(f,change('scope-a')),200);
  assert.deepEqual(row(f),winner);assert.equal(trace.count(),2);
  // An original unkeyed locator is compatible only while its group is public.
  expectStatus(await mutate(f,change('live-photos',{password:groupPass})),200);
  const protectedLive=await f.list('live-photos');expectStatus(protectedLive,200);
  expectStatus(await f.fetchRoute(oldPath,{headers:{Cookie:grant(protectedLive),...groupHeader}}),404);
  const newPath=await currentPath(protectedLive.clone());
  expectStatus(await f.fetchRoute(newPath,{headers:{Cookie:grant(protectedLive)}}),200);
  // The independently protected member still requires its own password and
  // fresh scoped cookie. A group cookie alone is not a member grant.
  const locked=(await (await f.list()).json()).files.find(x=>x.memberPasswordRequired).fileUrl;
  expectStatus(await f.fetchRoute(locked,{headers:{Cookie:cookie}}),401);
  const unlock=await f.fetchRoute(locked+'?unlock=1',{method:'POST',headers:{
    Cookie:cookie,'X-KVault-File-Password':encodeURIComponent(memberPass)
  }});
  expectStatus(unlock,204);
  expectStatus(await f.fetchRoute(locked,{headers:{Cookie:cookie+'; '+grant(unlock)}}),200);
  trace.restore();
});
test('failed or lost key write only accepts a freshly confirmed winner; no replay or unnecessary bundle write', async t=>{
  const f=await fixture(t);
  let behavior='lost-before-write';
  const trace=keyWriteTrace(f,async bound=>{
    if(behavior==='lost-before-write') throw Error('synthetic lost write');
    if(behavior==='unconfirmed-before-write') return {success:false,meta:{changes:0}};
    if(behavior==='lost-after-write'){await bound.run();throw Error('synthetic receipt lost after commit');}
    return bound.run();
  });
  const title=()=>f.env._db.prepare("SELECT title FROM bundles WHERE slug='scope-a'").get().title;
  const original=title();
  for(const mode of ['lost-before-write','unconfirmed-before-write']){
    behavior=mode;
    const r=await mutate(f,change('scope-a'));expectStatus(r,503);
    assert.equal((await r.json()).error,'BUNDLE_VISITOR_KEY_UNAVAILABLE');
    pending(f);assert.equal(title(),original);
  }
  assert.equal(trace.count(),2);
  behavior='lost-after-write';
  expectStatus(await mutate(f,change('scope-a')),200);
  const winner=active(f);assert.equal(trace.count(),3);assert.equal(title(),'normal updated');
  const list=await f.list();expectStatus(list,200);
  const key=await currentPath(list.clone());
  expectStatus(await f.fetchRoute(key,{headers:{Cookie:grant(list)}}),200);
  expectStatus(await mutate(f,change('scope-a')),200);
  assert.equal(trace.count(),3);assert.deepEqual(row(f),winner);
  trace.restore();
});
test('active missing or corrupt identity/receipt cannot silently reinitialize; original state recovery preserves existing receipts',async t=>{
  const f=await fixture(t);
  expectStatus(await mutate(f,change('scope-a')),200);
  const winner=active(f),list=await f.list(),path=await currentPath(list.clone()),cookie=grant(list);
  const db=f.env.DB, reads={...f.reads};
  let readFaults=0;
  const failures=[
    r=>({...r,success:false}), r=>({results:r.results}),
    r=>({...r,results:[]}),r=>({...r,results:[...r.results,...r.results]}),
    r=>({...r,results:[{...r.results[0],signing_key:'not-a-valid-key'}]}),
    r=>({...r,results:[Object.create(r.results[0])]}),
  ];
  let fault=failures[0];
  f.env.DB={...db,prepare(sql){
    const stmt=db.prepare(sql);
    if(!sql.startsWith('SELECT singleton,state,database_id,signing_key FROM bundle_visitor_key')) return stmt;
    return {...stmt,async all(){readFaults++;const receipt=await stmt.all();return fault(receipt);}};
  }};
  for(const transform of failures){
    fault=transform;
    expectStatus(await f.list(),503);
    expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),503);
    expectStatus(await mutate(f,change('scope-a')),503);
  }
  assert.equal(readFaults,3*failures.length);assert.deepEqual(f.reads,reads);
  f.env.DB=db;
  f.env._db.prepare('UPDATE bundle_visitor_key SET database_id=?').run('synthetic-other-owner');
  expectStatus(await f.list(),503);
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),503);
  expectStatus(await mutate(f,change('scope-a')),503);
  assert.equal(row(f).signing_key,winner.signing_key);
  f.env._db.prepare('DELETE FROM bundle_visitor_key').run();
  // Recovering the migration ledger must not recreate a pending key on an
  // existing table after its active state is lost.
  f.env._db.prepare("DELETE FROM schema_migrations WHERE version='0045_bundle_visitor_key'").run();
  assert.equal((await ensureSchema(f.env,{force:true})).ok,true);
  assert.equal(row(f),null);
  expectStatus(await f.list(),503);
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),503);
  expectStatus(await mutate(f,change('scope-a')),503);
  assert.equal(row(f),null);
  assert.deepEqual(f.reads,reads);
  f.env._db.prepare('INSERT INTO bundle_visitor_key(singleton,state,database_id,signing_key) VALUES(1,1,?,?)')
    .run(winner.database_id,winner.signing_key);
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),200);
  const other=makeMigratedEnv();t.after(()=>other._db.close());
  f.env.DB=other.DB;
  const lost=await f.list();expectStatus(lost,503);
  expectStatus(await mutate(f,change('scope-a')),503);
  assert.equal(other._db.prepare('SELECT state FROM bundle_visitor_key').get().state,0);
  f.env.DB=db;
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),200);
  assert.deepEqual(row(f),winner);
});
test('existing explicit environment key and compatibility alias retain v1 behavior, without initializing or depending on DB key',async t=>{
  const f=await fixture(t,{secret:'synthetic-legacy-explicit-signing-key'});
  const original=await f.list(),path=await currentPath(original.clone()),cookie=grant(original);
  assert.match(path,/\/[sdk]\d+\.[a-f0-9]{64}$/);
  assert.doesNotMatch(cookie,/=v2\./);
  expectStatus(await mutate(f,change('scope-a')),200);
  pending(f);
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),200);
  f.env.TG_FILE_URL_SECRET=f.env.FILE_URL_SECRET;delete f.env.FILE_URL_SECRET;
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),200);
  pending(f);
  // The explicit config is independent of the dedicated DB key state.
  f.env._db.prepare('DELETE FROM bundle_visitor_key').run();
  expectStatus(await f.fetchRoute(path,{headers:{Cookie:cookie}}),200);
  expectStatus(await mutate(f,change('scope-a')),200);
  assert.equal(row(f),null);
});
