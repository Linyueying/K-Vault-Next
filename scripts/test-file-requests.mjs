import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listFileRecords } from '../functions/utils/metadata-d1.js';
import { onRequest as admin } from '../functions/api/manage/collect.js';
import { onRequest as publicRequest } from '../functions/api/collect.js';
import { onRequest as edge } from '../functions/_middleware.js';
import { makeMigratedEnv } from './test-utils.mjs';

const origin='https://example.test';
function r2() {
  const objects=new Map();
  return {objects,async head(key){const row=objects.get(key);return row?{...row}:null;},
    async get(key){const row=objects.get(key);return row?{...row,body:row.data}:null;},
    async put(key,bytes,opts){assert.equal(opts.onlyIf.etagDoesNotMatch,'*'); if(objects.has(key))return null;
      const data=new Uint8Array(bytes), obj={size:data.byteLength,data,etag:crypto.randomUUID(),customMetadata:opts.customMetadata};
      objects.set(key,obj);return obj;},async delete(key){objects.delete(key);}};
}
function fixture(t) {
  const env=makeMigratedEnv();t.after(()=>env._db.close());
  env._db.exec("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'expected','{}',1)");
  env.img_url={get:async key=>key==='config:d1-authority'?{databaseId:'expected'}:null};
  env.R2_BUCKET=r2();
  const request=(path,opts={})=>new Request(origin+path,opts);
  const manage=(data,headers={},auth=true)=>admin({env,data:auth?{manageAuth:{authenticated:true}}:{},request:request('/api/manage/collect',data?{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(data)}:{headers})});
  const create=async(opts={})=>{
    const resp=await manage({action:'create',title:'收件',days:2,maxFiles:5,maxFileBytes:20,maxTotalBytes:60,folderPath:'',...opts});
    assert.equal(resp.status,201,await resp.clone().text()); const data=await resp.json();return {id:data.id,token:new URL(data.url).hash.slice(1)};
  };
  const visit=(token,opts={})=>publicRequest({env,request:request('/api/collect',{...opts,headers:{Authorization:'Collect '+token,...opts.headers}})});
  const upload=(token,{key=crypto.randomUUID(),name='demo.txt',body='abc',size=3,headers={}}={})=>visit(token,{method:'POST',body,duplex:'half',
    headers:{Origin:origin,'Content-Type':'application/octet-stream','X-Submission-Key':key,'X-File-Name':encodeURIComponent(name),'X-File-Size':String(size),...headers}});
  return {env,manage,create,visit,upload,db:env._db};
}
const state=(db)=>db.prepare('SELECT * FROM collect_entries ORDER BY rowid DESC LIMIT 1').get();
test('authenticated admin / CSRF, one-time secret, public data minimization and isolated quarantine',async t=>{
  const {env,manage,create,visit,upload,db}=fixture(t);
  assert.equal((await manage(null,{},false)).status,401);
  assert.equal((await manage({action:'create'},{Origin:'https://other.test'})).status,403);
  const {token,id}=await create(); assert.match(token,/^[a-f0-9]{64}$/);
  const stored=db.prepare('SELECT * FROM collect_links').get();
  assert.notEqual(stored.token_hash,token);assert.equal(stored.token_hash,await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)).then(x=>Buffer.from(x).toString('hex')));
  assert.deepEqual(Object.keys(await (await visit(token)).json()).sort(),['expiresAt','maxFileBytes','title']);
  const links=await (await manage()).json();assert(!JSON.stringify(links).includes(token));assert(!JSON.stringify(links).includes(stored.token_hash));
  const key=crypto.randomUUID(),resp=await upload(token,{key});assert.equal(resp.status,201);assert.deepEqual(await resp.json(),{received:true});
  assert.equal((await upload(token,{key})).status,201);
  assert.equal((await upload(token,{key,name:'other'})).status,409);
  const entry=state(db);assert.match(entry.object_key,/^__kvault_internal\/collect-v1\//);
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,0);
  const download=()=>admin({env,data:{manageAuth:{authenticated:true}},request:new Request(origin+'/api/manage/collect?download='+entry.id)});
  const held=await download();assert.equal(await held.text(),'abc');assert.match(held.headers.get('Content-Disposition'),/^attachment/);
  assert.equal((await manage({action:'revoke',id})).status,200);assert.equal((await visit(token)).status,404);
  assert.equal((await manage({action:'accept',id:entry.id})).status,200);assert.equal((await download()).status,404);
  assert.equal((await manage({action:'accept',id:entry.id})).status,409);
  assert.equal((await listFileRecords(env,{folderPath:''})).rows[0].file_name,'demo.txt');
});
test('concurrent requests: final count & byte limits enforced in SQL; no overwrite of two identical names',async t=>{
  const {create,upload,manage,db}=fixture(t),{token}=await create({maxFiles:4,maxTotalBytes:6,maxFileBytes:4});
  const requests=await Promise.all([upload(token),upload(token),upload(token),upload(token)]);
  assert.deepEqual(requests.map(r=>r.status).sort(),[201,201,409,409]);
  for(const {id} of db.prepare('SELECT id FROM collect_entries').all())assert.equal((await manage({action:'accept',id})).status,200);
  const names=db.prepare('SELECT file_name FROM files').all().map(x=>x.file_name);
  assert.equal(names.length,2);assert.equal(new Set(names).size,2);assert(names.includes('demo.txt'));
  assert.equal((await upload(token)).status,409);
});
test('rejecting a submission does not refund lifetime quota; incomplete storage deletion stays retryable',async t=>{
  const {env,create,upload,manage,db}=fixture(t),{token}=await create({maxFiles:1});
  assert.equal((await upload(token)).status,201);const r=state(db);
  const del=env.R2_BUCKET.delete;env.R2_BUCKET.delete=async()=>{throw Error('temporary');};
  assert.equal((await manage({action:'reject',id:r.id})).status,503);
  assert.equal(state(db).state,'discard');env.R2_BUCKET.delete=del;
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:1,cleaned:1});
  assert.equal(state(db).state,'rejected');assert(!env.R2_BUCKET.objects.has(r.object_key));assert.equal((await upload(token)).status,409);
});
test('original D1 and R2 required; owner, size and ETag checked before file acceptance or deletion',async t=>{
  const {env,create,visit,upload,manage,db}=fixture(t),{id,token}=await create();
  assert.equal((await upload(token)).status,201); const r=state(db), original=env.R2_BUCKET;
  env.R2_BUCKET=r2();assert.equal((await visit(token)).status,503);assert.equal((await manage({action:'accept',id:r.id})).status,503);assert.equal(env.R2_BUCKET.objects.size,0);
  assert.equal((await manage({action:'revoke',id})).status,200);env.R2_BUCKET=original;
  const obj=original.objects.get(r.object_key);original.objects.delete(r.object_key);assert.equal((await manage({action:'accept',id:r.id})).status,503);
  original.objects.set(r.object_key,{...obj,etag:'replaced'});assert.equal((await manage({action:'accept',id:r.id})).status,503);
  assert.equal((await manage({action:'reject',id:r.id})).status,503);assert(original.objects.has(r.object_key));
  original.objects.set(r.object_key,obj);assert.equal((await manage({action:'reject',id:r.id})).status,200);
  db.exec("UPDATE deployment_d1_upgrade SET database_id='wrong'");assert.equal((await manage()).status,503);
  env.img_url={get:async()=>null};assert.equal((await manage()).status,503);
});
test('one-way folder invalidation after move/trash/delete, including recreation of same path',async t=>{
  const {create,manage,upload,visit,db}=fixture(t);
  for(const [i,mutation] of ["UPDATE files SET id='folder:B',folder_path='B' WHERE id=?","UPDATE files SET trashed_at=123 WHERE id=?","DELETE FROM files WHERE id=?"].entries()) {
    const path='Inbox'+i,marker='folder:'+path;
    db.prepare("INSERT INTO files(id,storage,file_name,folder_path,uploaded_at,is_folder) VALUES(?,'folder',?,?,1,1)").run(marker,path,path);
    const {token}=await create({folderPath:path});assert.equal((await upload(token)).status,201);const entry=state(db);
    db.prepare(mutation).run(marker);db.prepare('DELETE FROM files WHERE id=?').run(marker);
    db.prepare("INSERT INTO files(id,storage,file_name,folder_path,uploaded_at,is_folder) VALUES(?,'folder',?,?,1,1)").run(marker,path,path);
    assert.equal((await visit(token)).status,404);assert.equal((await manage({action:'accept',id:entry.id})).status,409);
  }
});
test('body bounds, stable validation, soft read failures release quota without touching storage',async t=>{
  const {env,create,upload,visit,db}=fixture(t),{token}=await create({maxFiles:1});
  for (const name of ['../wrong','other\\\\path','.secret','A\u202e.txt','CON.txt']) assert.equal((await upload(token,{name})).status,400);
  assert.equal((await upload(token,{headers:{Origin:'https://other.test'}})).status,403);
  assert.equal((await visit(token,{method:'DELETE'})).status,405);
  assert.equal((await upload(token,{headers:{'Content-Type':'text/html'}})).status,415);
  assert.equal((await upload(token,{body:'abcdef',size:3})).status,413);
  assert.equal((await upload(token,{body:'x',size:3})).status,400);
  assert.equal((await upload(token,{headers:{'Content-Length':'99'}})).status,400);
  assert.equal(db.prepare("SELECT count(*) AS n FROM collect_entries WHERE state='failed'").get().n,2);
  assert.equal(env.R2_BUCKET.objects.size,1);assert.equal((await upload(token)).status,201);
});
test('revoke during R2 write prevents publication and removes only owned object',async t=>{
  const {env,create,upload,manage,db}=fixture(t),{id,token}=await create(),base=env.R2_BUCKET.put;
  env.R2_BUCKET.put=async(...args)=>{const obj=await base(...args);await manage({action:'revoke',id});return obj;};
  assert.equal((await upload(token)).status,409);assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,0);
  assert.equal(env.R2_BUCKET.objects.size,1);assert.equal(state(db).state,'failed');
});
test('ambiguous R2 failure keeps recoverable reservation; foreign collision is never deleted',async t=>{
  const {env,create,manage,upload,db}=fixture(t),{token}=await create(),base=env.R2_BUCKET.put;
  env.R2_BUCKET.put=async(...args)=>{await base(...args);throw Error('unacknowledged');};
  assert.equal((await upload(token)).status,503);assert.equal(state(db).state,'abandoned');
  assert.equal((await (await manage({action:'cleanup'})).json()).cleaned,1);assert.equal(env.R2_BUCKET.objects.size,1);
  env.R2_BUCKET.put=async(key,...args)=>{await base(key,...args);env.R2_BUCKET.objects.get(key).customMetadata={entry:'other'};return null;};
  assert.equal((await upload(token)).status,503);assert.equal(state(db).state,'collision');
  assert.equal((await (await manage({action:'cleanup'})).json()).examined,0);assert.equal(env.R2_BUCKET.objects.size,2);
});
test('expiry, malformed credentials, no-referrer CSP and no-store on final middleware response',async t=>{
  const {env,create,visit,db}=fixture(t),{id,token}=await create();
  db.prepare('UPDATE collect_links SET expires_at=0 WHERE id=?').run(id);assert.equal((await visit(token)).status,404);
  assert.equal((await publicRequest({env:{},request:new Request(origin+'/api/collect')})).status,404);
  for(const path of ['/collect.html','/collect','/collect-admin','/collect-admin.html']){
    const r=await edge({env,request:new Request(origin+path),next:async()=>new Response('page')});
    assert.equal(r.headers.get('referrer-policy'),'no-referrer');assert.equal(r.headers.get('cache-control'),'no-store');assert(!r.headers.get('content-security-policy').includes('unsafe-inline'));
  }
});

test('cleanup is bounded, rotates ownership mismatches, and never removes unrelated objects',async t=>{
  const {create,upload,manage,db,env}=fixture(t),{token}=await create({maxFiles:10});
  for(let i=0;i<7;i++)assert.equal((await upload(token)).status,201);
  db.exec("UPDATE collect_entries SET state='discard'");
  const entries=db.prepare('SELECT * FROM collect_entries ORDER BY cleanup_after,created_at,id').all();
  for(const e of entries.slice(0,5))env.R2_BUCKET.objects.get(e.object_key).customMetadata={entry:'foreign'};
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:5,cleaned:0});
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:2,cleaned:2});
  assert.equal(env.R2_BUCKET.objects.size,6);
});
test('concurrent first use of one DB in two private buckets can activate only one bucket',async t=>{
  const {env,manage,db}=fixture(t),secondBucket=r2(),other={...env,R2_BUCKET:secondBucket};
  const body={action:'create',folderPath:'',title:'two buckets',days:1,maxFiles:1,maxFileBytes:2,maxTotalBytes:2};
  let count=0,unblock;
  const both=new Promise(resolve=>{unblock=resolve;});
  for(const bucket of [env.R2_BUCKET,secondBucket]){
    const originalPut=bucket.put;
    bucket.put=async(...args)=>{const o=await originalPut(...args);if(++count===2)unblock();await both;return o;};
  }
  const b=()=>admin({env:other,data:{manageAuth:{authenticated:true}},request:new Request(origin+'/api/manage/collect',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const results=await Promise.all([manage(body),b()]);assert.deepEqual(results.map(r=>r.status).sort(),[201,503]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM collect_links').get().n,1);
  const nonce=db.prepare('SELECT bucket_nonce FROM collect_bucket WHERE singleton=1').get().bucket_nonce;
  assert.equal([env.R2_BUCKET,secondBucket].filter(x=>[...x.objects.values()][0].customMetadata.bucketNonce===nonce).length,1);
});
