// In-process, disposable D1/SQLite fixtures through the actual root/auth/route
// stack. These are controlled concurrent legitimate configuration operations.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createFixture,fixtures,base,groupPass,memberPass} from './bundle-member-fixture.mjs';
import {createApiToken} from '../functions/utils/api-token.js';
import {onRequest as root} from '../functions/_middleware.js';
import {onRequest as adminAuth} from '../functions/api/manage/_middleware.js';
import {onRequest as adminFile} from '../functions/api/manage/share/[id].js';
import {onRequest as adminBundle} from '../functions/api/manage/share-bundle.js';
import {onRequest as tokenAuth} from '../functions/api/v1/_middleware.js';
import {onRequest as tokenFile} from '../functions/api/v1/file/[[path]]/share.js';

const key='r2:'+fixtures[2].id,unlockedKey='r2:'+fixtures[0].id;
const creds='Basic '+btoa('synthetic-admin:local-only-site-password');
const newest='new deliberately chosen synthetic password';
const stalePassword='older deliberately chosen synthetic password';
const fields=f=>f.env._db.prepare('SELECT share_password_salt,share_password_hash,share_title FROM files WHERE kv_key=?');
const row=(f,slug='scope-a')=>f.env._db.prepare('SELECT * FROM bundles WHERE slug=?').get(slug)||null;
const members=(f,slug='scope-a')=>f.env._db.prepare('SELECT file_id FROM bundle_files WHERE bundle_slug=? ORDER BY position,file_id').all(slug).map(r=>r.file_id);
const status=(r,expected)=>assert.equal(r.status,expected);
const conflict=async r=>{status(r,409);const error=(await r.json()).error;assert.equal(typeof error==='string'?error:error?.code,'SHARE_CHANGED');};
const verifyGeneration=r=>assert.match(r.mutation_generation,/^[a-f0-9]{32}$/);
async function fixture(t){
  const f=await createFixture();t.after(f.close);
  Object.assign(f.env,{BASIC_USER:'synthetic-admin',BASIC_PASS:'local-only-site-password'});
  return f;
}
async function admin(f,handler,path,params,body){
  const request=new Request(base+path,{method:'POST',headers:{Authorization:creds,'Content-Type':'application/json',Origin:base},body:JSON.stringify(body)});
  const ctx={env:f.env,request,params,data:{},waitUntil(){},next:()=>handler(ctx)};
  return root({...ctx,next:()=>adminAuth[0]({...ctx,next:()=>adminAuth[1](ctx)})});
}
const file=(f,k,body)=>admin(f,adminFile,'/api/manage/share/'+encodeURIComponent(k),{id:encodeURIComponent(k)},body);
const bundle=(f,body)=>admin(f,adminBundle,'/api/manage/share-bundle',{},body);
async function api(f,token,k,body){
  const encoded=encodeURIComponent(k),request=new Request(base+'/api/v1/file/'+encoded+'/share',{method:'PATCH',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const pending=[],ctx={env:f.env,request,params:{path:[encoded,'share']},data:{},waitUntil(p){pending.push(Promise.resolve(p));}};
  ctx.next=()=>tokenAuth({...ctx,next:()=>tokenFile(ctx)});
  const r=await root(ctx);await Promise.allSettled(pending);return r;
}
function gate(){
  let signal,release;
  const reached=new Promise(r=>{signal=r;}),held=new Promise(r=>{release=r;});
  return {release,async wait(){signal();await held;},async reached(){
    await Promise.race([reached,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('fixture did not reach paused write')),5000);timer.unref();})]);
  }};
}
/** Pause only the first target statement after its real route read and SQL
 * binding. All other requests reach the same genuine local SQLite DB. */
function holdFile(f,{noop=false}={}){
  const hold=gate(),original=f.env.DB;let first=true;
  f.env.DB={...original,prepare(sql){
    const st=original.prepare(sql);
    if(noop ? !sql.startsWith('SELECT 1 AS confirmed FROM files WHERE') : !sql.startsWith('UPDATE files SET share_'))return st;
    return {...st,bind(...args){
      const bound=st.bind(...args);
      const key=noop?'all':'run';
      return {...bound,async [key](){if(first){first=false;await hold.wait();}return bound[key]();}};
    }};
  }};
  return {...hold,restore:()=>{f.env.DB=original;}};
}
/** Capture actual statement identity before the batch. Only hold the older
 * request, then record the real direct change counts in the same transaction. */
function holdBundle(f){
  const hold=gate(),original=f.env.DB;let first=true;const targets=new WeakSet(),receipts=[];
  f.env.DB={...original,prepare(sql){
    const st=original.prepare(sql);
    if(!/^(?:UPDATE bundles SET|INSERT INTO bundles \()/.test(sql)) return st;
    return {...st,bind(...args){const bound=st.bind(...args);targets.add(bound);return bound;}};
  },async batch(statements){
    const older=first&&targets.has(statements[0]);
    if(older){first=false;await hold.wait();}
    const result=await original.batch(statements);
    if(older)receipts.push(result.map(r=>r.meta.changes));
    return result;
  }};
  return {...hold,receipts,restore:()=>{f.env.DB=original;}};
}
async function duringFile(f,older,newer,opts){
  const gate=holdFile(f,opts);
  const pending=older();
  try {
    await gate.reached();
    status(await newer(),200);
    const saved=fields(f).get(opts?.target || key);
    gate.release();
    return {old:await pending,saved};
  }finally{gate.release();gate.restore();}
}

test('file independent title mutation does not conflict with newer password; stale explicit API password cannot overwrite it',async t=>{
  const f=await fixture(t);
  const {token}=await createApiToken({name:'synthetic share scope',scopes:['share']},f.env);
  let result=await duringFile(f,()=>api(f,token,key,{action:'update',title:'concurrent title'}),
    ()=>file(f,key,{action:'update',password:newest}));
  status(result.old,200);
  assert.equal(fields(f).get(key).share_password_hash,result.saved.share_password_hash);
  assert.equal(fields(f).get(key).share_title,'concurrent title');
  assert.equal((await result.old.json()).sharePasswordProtected,true);
  const independent=await duringFile(f,()=>api(f,token,unlockedKey,{action:'update',title:'other title'}),
    ()=>file(f,unlockedKey,{action:'update',password:newest}),{target:unlockedKey});
  status(independent.old,200);
  const response=await independent.old.json();
  assert.equal(response.shareTitle,'other title');
  assert.equal(response.sharePasswordProtected,true);
  assert.equal(fields(f).get(unlockedKey).share_password_hash,independent.saved.share_password_hash);
  result=await duringFile(f,()=>api(f,token,key,{action:'update',password:stalePassword}),
    ()=>file(f,key,{action:'update',password:'second new synthetic password'}));
  await conflict(result.old);
  assert.deepEqual(fields(f).get(key),result.saved);
  // No replay and a new explicit request based on the fresh state can change
  // the password normally.
  status(await api(f,token,key,{action:'update',password:'fresh explicit API edit'}),200);
  assert.notEqual(fields(f).get(key).share_password_hash,result.saved.share_password_hash);
});
test('file stale revoke or an explicitly empty password no-op cannot silently claim a newer password was cleared',async t=>{
  const f=await fixture(t);
  let result=await duringFile(f,()=>file(f,key,{action:'revoke'}),()=>file(f,key,{action:'update',password:newest}));
  await conflict(result.old);assert.deepEqual(fields(f).get(key),result.saved);
  // This starts empty and computes no changed fields; a concurrent password
  // creation must prevent claiming that the old clear intent is still current.
  result=await duringFile(f,()=>file(f,unlockedKey,{action:'update',password:''}),
    ()=>file(f,unlockedKey,{action:'update',password:newest}),{noop:true,target:unlockedKey});
  await conflict(result.old);assert.deepEqual(fields(f).get(unlockedKey),result.saved);
  // With no competing change, an explicitly empty no-op stays an actual
  // read-only success and can never create another record.
  status(await file(f,unlockedKey,{action:'update',password:''}),200);
  const actual=f.env.DB;let writes=0;
  f.env.DB={...actual,prepare(sql){if(sql.startsWith('UPDATE files SET share_'))writes++;return actual.prepare(sql);}};
  status(await file(f,unlockedKey,{action:'update',password:''}),200);
  assert.equal(writes,0);f.env.DB=actual;
});
test('single-file unknown receipt is 503, never a retry or a claimed conflict',async t=>{
  const f=await fixture(t),original=f.env.DB;let writes=0;
  f.env.DB={...original,prepare(sql){
    const st=original.prepare(sql);
    if(!sql.startsWith('UPDATE files SET share_'))return st;
    return {...st,bind(...args){const b=st.bind(...args);return {...b,async run(){writes++;await b.run();return {success:true,meta:{}};}};}};
  }};
  const old=fields(f).get(key).share_password_hash;
  const result=await file(f,key,{action:'update',password:newest});
  status(result,503);assert.equal((await result.json()).error,'D1_UNAVAILABLE');
  assert.notEqual(fields(f).get(key).share_password_hash,old);
  assert.equal(writes,1);f.env.DB=original;
});

test('old NULL generation changes once; stale entire bundle update leaves newer verifier and exact member ordering untouched',async t=>{
  const f=await fixture(t);
  // Model an imported pre-generation row. The migration adds a nullable
  // column; all prior header/member bytes stay in place.
  f.env._db.prepare("UPDATE bundles SET mutation_generation=NULL WHERE slug='scope-a'").run();
  assert.equal(row(f).mutation_generation,null);
  const initial=members(f),hold=holdBundle(f);
  const old=bundle(f,{action:'update',slug:'scope-a',title:'stale title'});
  try{
    await hold.reached();
    status(await bundle(f,{action:'update',slug:'scope-a',password:newest,fileIds:[key,unlockedKey]}),200);
    const current=row(f),currentMembers=members(f);verifyGeneration(current);assert.notDeepEqual(currentMembers,initial);
    hold.release();await conflict(await old);
    assert.deepEqual(row(f),current);assert.deepEqual(members(f),currentMembers);
    assert.deepEqual(hold.receipts,[[0,0,0]]);
  }finally{hold.release();hold.restore();}
});
test('stale bundle update cannot recreate a successfully revoked bundle or its member rows',async t=>{
  const f=await fixture(t),hold=holdBundle(f);
  const old=bundle(f,{action:'update',slug:'scope-a',title:'old edit'});
  try{
    await hold.reached();
    status(await bundle(f,{action:'revoke',slug:'scope-a'}),200);
    assert.equal(row(f),null);assert.deepEqual(members(f),[]);
    hold.release();await conflict(await old);
    assert.equal(row(f),null);assert.deepEqual(members(f),[]);
    assert.deepEqual(hold.receipts,[[0,0,0]]);
  }finally{hold.release();hold.restore();}
});
test('stale revoke cannot affect same-slug recreation even at the same fixed millisecond',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>1900000000000);
  const slug='same-ms';
  status(await bundle(f,{slug,fileIds:[unlockedKey],password:groupPass}),200);
  const oldGeneration=row(f,slug).mutation_generation;
  const hold=holdBundle(f),old=bundle(f,{action:'revoke',slug});
  try{
    await hold.reached();
    status(await bundle(f,{action:'revoke',slug}),200);
    status(await bundle(f,{slug,fileIds:[key],password:groupPass}),200);
    const current=row(f,slug),ids=members(f,slug);verifyGeneration(current);assert.notEqual(current.mutation_generation,oldGeneration);
    hold.release();await conflict(await old);
    assert.deepEqual(row(f,slug),current);assert.deepEqual(members(f,slug),ids);
    assert.deepEqual(hold.receipts,[[0,0,0]]);
  }finally{hold.release();hold.restore();}
});
test('two same-slug creates cannot overwrite; legacy alias copy validates its source generation without removing the source',async t=>{
  const f=await fixture(t),slug='contested-create',hold=holdBundle(f);
  const old=bundle(f,{slug,fileIds:[unlockedKey],title:'older'});
  try{
    await hold.reached();
    status(await bundle(f,{slug,fileIds:[key],title:'winner'}),200);
    const current=row(f,slug),ids=members(f,slug);verifyGeneration(current);
    hold.release();
    const result=await old;status(result,409);assert.equal((await result.json()).error,'SLUG_CONFLICT');
    assert.deepEqual(row(f,slug),current);assert.deepEqual(members(f,slug),ids);
    assert.deepEqual(hold.receipts,[[0,0,0]]);
  }finally{hold.release();hold.restore();}
  const source=row(f,'scope-a'),srcMembers=members(f,'scope-a');
  status(await bundle(f,{action:'update',slug:'scope-a',newSlug:'alias-established'}),200);
  const alias=row(f,'alias-established');verifyGeneration(alias);
  assert.notEqual(alias.mutation_generation,source.mutation_generation);
  assert.deepEqual(row(f,'scope-a'),source);assert.deepEqual(members(f,'alias-established'),srcMembers);
  const aliasHold=holdBundle(f),pending=bundle(f,{action:'update',slug:'scope-a',newSlug:'stale-alias'});
  try{
    await aliasHold.reached();status(await bundle(f,{action:'revoke',slug:'scope-a'}),200);
    aliasHold.release();await conflict(await pending);
    assert.equal(row(f,'stale-alias'),null);assert.deepEqual(members(f,'stale-alias'),[]);
    assert.deepEqual(aliasHold.receipts,[[0,0,0]]);
  }finally{aliasHold.release();aliasHold.restore();}
});
test('live empty bundle no-op succeeds with a new generation; incomplete revoke receipt does not replay committed deletion',async t=>{
  const f=await fixture(t),slug='live-empty-cas';
  status(await bundle(f,{slug,folderPath:'empty'}),200);
  const initial=row(f,slug);
  status(await bundle(f,{action:'update',slug}),200);
  const current=row(f,slug);verifyGeneration(current);
  assert.notEqual(current.mutation_generation,initial.mutation_generation);
  assert.deepEqual(members(f,slug),[]);
  const original=f.env.DB;let calls=0;const updates=new WeakSet();
  f.env.DB={...original,prepare(sql){
    const st=original.prepare(sql);
    if(!sql.startsWith('UPDATE bundles SET mutation_generation='))return st;
    return {...st,bind(...args){const b=st.bind(...args);updates.add(b);return b;}};
  },async batch(statements){
    const result=await original.batch(statements);
    if(updates.has(statements[0])) {calls++;return result.slice(0,1);}
    return result;
  }};
  const denied=await bundle(f,{action:'revoke',slug});
  status(denied,503);assert.equal((await denied.json()).error,'D1_UNAVAILABLE');
  assert.equal(row(f,slug),null);assert.deepEqual(members(f,slug),[]);assert.equal(calls,1);
  f.env.DB=original;
});
