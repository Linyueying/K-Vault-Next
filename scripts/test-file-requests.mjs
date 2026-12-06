import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listFileRecords } from '../functions/utils/metadata-d1.js';
import { onRequest as admin } from '../functions/api/manage/collect.js';
import { onRequest as publicRequest } from '../functions/api/collect.js';
import { onRequest as edge } from '../functions/_middleware.js';
import { makeMigratedEnv } from './test-utils.mjs';

const origin='https://example.test';
function r2() {
  const objects=new Map(),uploads=new Map(),completed=[];
  return {objects,uploads,completed,
    async createMultipartUpload(key,opts){const uploadId=crypto.randomUUID();uploads.set(uploadId,{key,opts,parts:new Map()});return {uploadId};},
    resumeMultipartUpload(key,uploadId){
      const b=this;
      return {
        async uploadPart(number,body){
          await b.beforePart?.(number);
          const u=uploads.get(uploadId);if(u?.key!==key)throw Error('NoSuchUpload (10024)');
          const data=Buffer.from(body),etag=crypto.randomUUID();u.parts.set(number,{data,etag});
          await b.afterPart?.(number);return {partNumber:number,etag};
        },
        async complete(parts){
          const u=uploads.get(uploadId);if(u?.key!==key)throw Error('NoSuchUpload (10024)');
          const data=Buffer.concat(parts.map(p=>{const stored=u.parts.get(p.partNumber);assert.equal(stored.etag,p.etag);return stored.data;}));
          const o={data,size:data.length,etag:crypto.randomUUID(),customMetadata:u.opts.customMetadata};
          objects.set(key,o);uploads.delete(uploadId);completed.push({...o,physical:parts.map(p=>p.partNumber)});
          await b.afterComplete?.();return o;
        },
        async abort(){await b.beforeAbort?.();uploads.delete(uploadId);},
      };
    },async head(key){const row=objects.get(key);return row?{...row}:null;},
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
  const visit=(token,{url='/api/collect',...opts}={})=>publicRequest({env,request:request(url,{...opts,headers:{Authorization:'Collect '+token,...opts.headers}})});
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

const partBytes=8*1048576;
function multipartClient(visit,token,key=crypto.randomUUID()) {
  const call=(action,options={})=>visit(token,{method:'POST',...options,url:'/api/collect?action='+action,headers:{Origin:origin,'X-Submission-Key':key,...options.headers}});
  return {key,
    start:(size,name='big.bin',opts={})=>call('init',{...opts,headers:{'X-File-Name':encodeURIComponent(name),'X-File-Size':String(size),...opts.headers}}),
    part:(number,body,headers={})=>call('part&number='+number,{body,duplex:'half',headers:{'Content-Type':'application/octet-stream',...headers}}),
    finish:()=>call('complete'),abort:()=>call('abort')};
}
test('multipart protocol: reserve, upload out of order, resume, and assemble only supplied server receipts',async t=>{
  const {env,manage,create,visit,db}=fixture(t),{token}=await create({maxFiles:1,maxFileBytes:partBytes+17,maxTotalBytes:partBytes+17});
  const file=multipartClient(visit,token);
  const init=await file.start(partBytes+17,'big.bin',{body:new Uint8Array(0)});
  assert.equal(init.status,200,await init.clone().text());
  assert.deepEqual(await init.json(),{partBytes,totalParts:2,uploadedParts:[],received:false});
  assert.equal((await file.start(partBytes+17,'other.bin')).status,409);
  assert.equal((await file.finish()).status,409);
  assert.equal((await file.part(3,'x')).status,400);
  assert.equal((await file.part(2,'short')).status,400);
  const tail=new Uint8Array(17).fill(3);
  assert.equal((await file.part(2,tail)).status,200);
  const state=await (await file.start(partBytes+17)).json();
  assert.deepEqual(state.uploadedParts,[2]);assert.equal(Object.keys(state).length,4);
  assert.equal((await file.part(1,new Uint8Array(partBytes).fill(7))).status,200);
  const ready=await file.finish();assert.equal(ready.status,201,await ready.clone().text());assert.deepEqual(await ready.json(),{received:true});
  assert.equal((await file.finish()).status,201);assert.equal((await file.start(partBytes+17)).status,201);
  assert.deepEqual(await (await file.abort()).json(),{received:true});
  const record=db.prepare('SELECT * FROM collect_entries WHERE retry_key=?').get(file.key);
  const object=env.R2_BUCKET.objects.get(record.object_key);
  assert.equal(object.size,partBytes+17);assert.deepEqual(object.data.subarray(partBytes),Buffer.from(tail));
  assert.equal(object.data[0],7);assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,0);
  assert.equal((await manage({action:'accept',id:record.id})).status,200);
});
test('quota is reserved exactly once, with cross-link and concurrent same part isolation',async t=>{
  const {create,visit,env}=fixture(t),l=await create({maxFiles:1}),other=await create();
  const a=multipartClient(visit,l.token),b=multipartClient(visit,l.token),alien=multipartClient(visit,other.token,a.key);
  assert.deepEqual((await Promise.all([a.start(5),b.start(5)])).map(x=>x.status).sort(),[200,409]);
  const winner=(await a.start(5)).status===200?a:b;
  const stranger=multipartClient(visit,other.token,winner.key);
  assert.equal((await stranger.part(1,'hello')).status,409);assert.equal((await stranger.finish()).status,409);
  assert.equal((await alien.abort()).status,409);
  let enter,release;const entered=new Promise(r=>{enter=r;}),gate=new Promise(r=>{release=r;});
  env.R2_BUCKET.beforePart=async()=>{enter();await gate;};
  const first=winner.part(1,'hello'); await entered;
  assert.equal((await winner.part(1,'hello')).status,409);
  assert.equal((await winner.abort()).status,409);
  release();assert.equal((await first).status,200);
  assert.equal((await winner.part(1,'xxxxx')).status,200); // replay does not overwrite first confirmed bytes
  assert.equal((await winner.finish()).status,201);
  assert.equal(env.R2_BUCKET.completed.at(-1).data.toString(),'hello');
});
test('retry after a lost part receipt has an independent physical slot, exact pinned bytes and no overwrite',async t=>{
  const {create,visit,env,db}=fixture(t),{token}=await create();
  const f=multipartClient(visit,token);assert.equal((await f.start(3)).status,200);
  env.R2_BUCKET.afterPart=async()=>{throw Error('provider committed; caller lost receipt');};
  assert.equal((await f.part(1,'abc')).status,503);
  env.R2_BUCKET.afterPart=null;
  assert.equal((await f.part(1,'xyz')).status,409);
  assert.equal((await f.part(1,'abc')).status,200);
  const p=db.prepare('SELECT attempt,sha256 FROM collect_multipart_parts').get();
  assert.equal(p.attempt,3);assert.equal(p.sha256,Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('abc'))).toString('hex'));
  assert.equal((await f.finish()).status,201);
  assert.deepEqual(env.R2_BUCKET.completed.at(-1).physical,[3]);
});
test('completion ambiguity reconciles owned object, and revoke during completion leaves no receipt or file',async t=>{
  const {create,visit,env,manage,db}=fixture(t),a=await create(),b=await create();
  const yes=multipartClient(visit,a.token),no=multipartClient(visit,b.token);
  for(const f of [yes,no]){assert.equal((await f.start(3)).status,200);assert.equal((await f.part(1,'abc')).status,200);}
  env.R2_BUCKET.afterComplete=async()=>{throw Error('lost published receipt');};
  assert.equal((await yes.finish()).status,201);assert.equal((await yes.finish()).status,201);
  env.R2_BUCKET.afterComplete=async()=>{assert.equal((await manage({action:'revoke',id:b.id})).status,200);};
  assert.equal((await no.finish()).status,409);
  assert.equal((await no.part(1,'abc')).status,404);assert.equal((await no.finish()).status,404);
  assert.equal(db.prepare("SELECT count(*) AS n FROM collect_entries WHERE state='received'").get().n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM collect_entries WHERE state='mp_cleanup'").get().n,1);
  const cleaned=await (await manage({action:'cleanup'})).json();assert.deepEqual(cleaned,{examined:1,cleaned:1});
  assert.equal(env.R2_BUCKET.objects.size,2); // identity marker + first completed file
});
test('guest cancellation and stale cleanup preserve quota until R2 abort is confirmed',async t=>{
  const {create,visit,env,db,manage}=fixture(t),{token}=await create({maxFiles:1});
  const f=multipartClient(visit,token),next=multipartClient(visit,token);
  assert.equal((await f.start(3)).status,200);
  env.R2_BUCKET.beforeAbort=async()=>{throw Error('uncertain');};
  assert.equal((await f.abort()).status,503);assert.equal((await next.start(3)).status,409);
  assert.equal(db.prepare('SELECT state FROM collect_entries').get().state,'mp_cleanup');
  env.R2_BUCKET.beforeAbort=null;
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:1,cleaned:1});
  assert.equal((await f.abort()).status,200);
  assert.equal((await next.start(3)).status,200);
  db.exec('UPDATE collect_multipart SET touched_at=0 WHERE upload_id IS NOT NULL');
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:1,cleaned:1});
  assert.equal(env.R2_BUCKET.uploads.size,0);
});
test('a late actor cannot overwrite a newer attempt in object storage',async t=>{
  const {create,visit,env,db}=fixture(t),{token}=await create(),f=multipartClient(visit,token);
  assert.equal((await f.start(3)).status,200);
  let enter,release;
  const entered=new Promise(r=>{enter=r;}),gate=new Promise(r=>{release=r;});
  env.R2_BUCKET.beforePart=async physical=>{if(physical===1){enter();await gate;}};
  const old=f.part(1,'abc');await entered;
  db.exec('UPDATE collect_multipart_parts SET lease_until=0');
  assert.equal((await f.part(1,'abc')).status,200);release();assert.equal((await old).status,409);
  assert.equal((await f.finish()).status,201);
  assert.deepEqual(env.R2_BUCKET.completed.at(-1).physical,[2]);
});
test('retains one high-limit file session for the max 64 parts without holding its entire size',async t=>{
  const {create,visit,db}=fixture(t),max=512*1048576,{token}=await create({maxFiles:1,maxFileBytes:max,maxTotalBytes:max});
  const valid=multipartClient(visit,token),other=multipartClient(visit,token);
  assert.equal((await other.start(max+1)).status,413);
  assert.deepEqual(await (await valid.start(max)).json(),{partBytes,totalParts:64,uploadedParts:[],received:false});
  assert.equal((await valid.part(65,'x')).status,400);
  assert.equal(db.prepare('SELECT bytes FROM collect_entries').get().bytes,max);
});

test('cleanup rechecks recent activity after scanning its page',async t=>{
  const {create,visit,env,db,manage}=fixture(t),{token}=await create(),f=multipartClient(visit,token);
  assert.equal((await f.start(3)).status,200);
  db.exec('UPDATE collect_multipart SET touched_at=0');
  const prepare=env.DB.prepare;
  env.DB.prepare=sql=>{
    const q=prepare(sql),bind=q.bind;
    if(!sql.includes("SELECT e.id,e.state FROM collect_entries"))return q;
    q.bind=(...params)=>{
      const bound=bind(...params),all=bound.all;
      bound.all=async()=>{
        const result=await all();
        db.prepare('UPDATE collect_multipart SET touched_at=?').run(Date.now());
        return result;
      };
      return bound;
    };
    return q;
  };
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:1,cleaned:0});
  assert.equal((await f.part(1,'abc')).status,200);
  assert.equal((await f.finish()).status,201);
});
test('an unacknowledged init retries under a fresh object key',async t=>{
  const {create,visit,env,db}=fixture(t),{token}=await create(),f=multipartClient(visit,token);
  const original=env.R2_BUCKET.createMultipartUpload.bind(env.R2_BUCKET);
  env.R2_BUCKET.createMultipartUpload=async(...args)=>{await original(...args);throw Error('provider initiation response lost');};
  assert.equal((await f.start(3)).status,503);
  const first=db.prepare('SELECT object_key FROM collect_entries').get().object_key;
  env.R2_BUCKET.createMultipartUpload=original;
  assert.equal((await f.start(3)).status,200);
  assert.notEqual(db.prepare('SELECT object_key FROM collect_entries').get().object_key,first);
  assert.equal((await f.part(1,'abc')).status,200);
  assert.equal((await f.finish()).status,201);
});
