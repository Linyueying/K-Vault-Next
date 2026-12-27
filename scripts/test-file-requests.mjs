import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listFileRecords } from '../functions/utils/metadata-d1.js';
import { onRequest as admin } from '../functions/api/manage/collect.js';
import { onRequest as publicRequest } from '../functions/api/collect.js';
import { onRequest as edge } from '../functions/_middleware.js';
import { unusedKV } from './fixtures/deployment-binding-shapes.mjs';
import { onRequest as readAccepted } from '../functions/file/[[path]].js';
import { onRequestPost as telegramWebhook } from '../functions/api/telegram/webhook.js';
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
  env.img_url=unusedKV({get:async key=>key==='config:d1-authority'?{databaseId:'expected'}:null});
  env.R2_BUCKET=r2();
  const request=(path,opts={})=>new Request(origin+path,opts);
  const manage=(data,headers={},auth=true)=>admin({env,data:auth?{manageAuth:{authenticated:true}}:{},request:request('/api/manage/collect',data?{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(data)}:{headers})});
  const create=async(opts={})=>{
    const resp=await manage({action:'create',title:'收件',days:2,maxFiles:5,maxFileBytes:20,maxTotalBytes:60,folderPath:'',storage:'r2',...opts});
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
  const body={action:'create',folderPath:'',title:'two buckets',days:1,maxFiles:1,maxFileBytes:2,maxTotalBytes:2,storage:'r2'};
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
test('retains one high-limit file session for the max 256 R2 parts without holding its entire size',async t=>{
  const {create,visit,db}=fixture(t),max=2048*1048576,{token}=await create({maxFiles:1,maxFileBytes:max,maxTotalBytes:max});
  const valid=multipartClient(visit,token),other=multipartClient(visit,token);
  assert.equal((await other.start(max+1)).status,413);
  assert.deepEqual(await (await valid.start(max)).json(),{partBytes,totalParts:256,uploadedParts:[],received:false});
  assert.equal((await valid.part(257,'x')).status,400);
  assert.equal(db.prepare('SELECT bytes FROM collect_entries').get().bytes,max);
});

test('cleanup rechecks recent activity after scanning its page',async t=>{
  const {create,visit,env,db,manage}=fixture(t),{token}=await create(),f=multipartClient(visit,token);
  assert.equal((await f.start(3)).status,200);
  db.exec('UPDATE collect_multipart SET touched_at=0');
  const prepare=env.DB.prepare;
  env.DB.prepare=sql=>{
    const q=prepare(sql),bind=q.bind;
    if(!sql.includes("SELECT e.id,e.state,l.backend FROM collect_entries"))return q;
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

const telegramBytes=16*1048576;
const tgChat='-1009876543210',tgBot='123456789',tgToken=tgBot+':local_fixture_token_never_sent';
function fakeTelegram(t,env){
  env.TG_Bot_Token=tgToken;env.TG_Chat_ID=tgChat;
  const state={objects:new Map(),writes:0,deletes:[],api:[],type:'channel'};
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  const ok=result=>Response.json({ok:true,result});
  const bad=(status,description,parameters)=>Response.json({ok:false,error_code:status,description,parameters},{status});
  globalThis.fetch=async(input,options={})=>{
    const url=new URL(input instanceof Request?input.url:input);
    assert.equal(url.hostname,'api.telegram.org');
    if(url.pathname.startsWith('/file/bot')){
      assert.equal(options.redirect,'manual');
      const id=decodeURIComponent(url.pathname.split('/').at(-1)).replace(/\.bin$/,'');
      const obj=state.objects.get(id);
      return obj?new Response(obj.bytes,{headers:{'Content-Length':String(obj.bytes.byteLength)}}):new Response(null,{status:404});
    }
    assert.equal(url.pathname.split('/')[1],'bot'+tgToken);
    const api=url.pathname.split('/').at(-1);state.api.push(api);
    assert.equal(options.redirect,'manual');
    if(api==='getMe')return ok({id:Number(tgBot),is_bot:true});
    if(api==='getChat')return ok({id:Number(tgChat),type:state.type,username:state.username,linked_chat_id:state.linkedChat});
    if(api==='sendDocument'){
      const doc=options.body.get('document');
      assert.equal(options.body.get('chat_id'),tgChat);
      assert.equal(options.body.get('protect_content'),'true');
      assert.equal(options.body.get('caption'),doc.name);
      assert.match(doc.name,/^kvault-collect-[a-f0-9]{32}-[0-9]+\.bin$/);
      const mid=++state.writes;
      if(state.rate){state.rate=false;return bad(429,'slow down',{retry_after:3});}
      const data=new Uint8Array(await doc.arrayBuffer());
      const key='test_file_'+mid;
      state.objects.set(key,{bytes:data,messageId:mid});
      if(state.onWrite)await state.onWrite();
      if(state.unknown)throw Error('Connection lost with no receipt');
      if(state.redirect)return new Response(null,{status:302,headers:{Location:'https://example.test/redir'}});
      return ok({chat:{id:Number(tgChat)},message_id:mid,document:{file_id:key,file_size:state.wrongLength?data.byteLength+1:data.byteLength}});
    }
    if(api==='getFile'){
      const id=url.searchParams.get('file_id');const obj=state.objects.get(id);
      return obj?ok({file_path:'documents/'+id+'.bin',file_size:obj.bytes.byteLength}):bad(404,'not found');
    }
    if(api==='deleteMessage'){
      const request=JSON.parse(options.body);assert.equal(request.chat_id,tgChat);state.deletes.push(request.message_id);
      if(state.denyDelete)return bad(400,"message can't be deleted");
      for(const [id,item] of state.objects)if(item.messageId===request.message_id)state.objects.delete(id);
      return ok(true);
    }
    throw Error('Unexpected Telegram operation: '+api);
  };
  return state;
}
test('Telegram default reuses configured aliases; optional R2 can initialize after Telegram and defaults never move links',async t=>{
  const {env,db,manage,create}=fixture(t);
  const p=fakeTelegram(t,env);
  const oldBucket=env.R2_BUCKET;delete env.R2_BUCKET;
  const first=await create({storage:undefined});
  assert.equal((await (await manage()).json()).defaultStorage,'telegram');
  assert.equal(db.prepare('SELECT backend FROM collect_links WHERE id=?').get(first.id).backend,'telegram');
  assert.deepEqual(p.api,['getMe','getChat']);
  env.R2_BUCKET=oldBucket;
  const r2=await create();
  assert.equal(db.prepare('SELECT backend FROM collect_links WHERE id=?').get(r2.id).backend,'r2');
  assert.deepEqual(await (await manage({action:'set-default-storage',storage:'r2'})).json(),{ok:true,defaultStorage:'r2'});
  const second=await create({storage:undefined});
  assert.equal(db.prepare('SELECT backend FROM collect_links WHERE id=?').get(second.id).backend,'r2');
  assert.equal(db.prepare('SELECT backend FROM collect_links WHERE id=?').get(first.id).backend,'telegram');
});
test('Telegram multipart opts into native exact body reads without reading duplicate parts',async t=>{
  const {env,create,visit,db}=fixture(t), provider=fakeTelegram(t,env);
  const {token}=await create({storage:'telegram'}), file=multipartClient(visit,token);
  assert.equal((await file.start(3)).status,200);
  function body(input) {
    const events=[];
    const stream=new ReadableStream({type:'bytes',start(c){
      c.enqueue(Uint8Array.from(input)); c.close();
    }});
    const nativeGetReader=stream.getReader.bind(stream);
    stream.getReader=options=>{
      const reader=nativeGetReader(options);
      events.push(options?.mode||'default');
      if(options?.mode==='byob'){
        // A single queued chunk supplies exact/short reads in the Node shim.
        reader.readAtLeast=(size,view)=>{
          events.push(size);
          return reader.read(view);
        };
      }
      return reader;
    };
    return {stream,events};
  }
  const short=body([1,2]);
  assert.equal((await file.part(1,short.stream)).status,400);
  assert.deepEqual(short.events,['byob',3]);
  const long=body([1,2,3,4]);
  assert.equal((await file.part(1,long.stream)).status,413);
  assert.deepEqual(long.events,['byob',3]);
  assert.equal(provider.writes,0);
  const exact=body([1,2,3]);
  assert.equal((await file.part(1,exact.stream)).status,200);
  assert.deepEqual(exact.events,['byob',3]);
  assert.deepEqual([...provider.objects.values()][0].bytes,Uint8Array.of(1,2,3));
  assert.equal(db.prepare('SELECT sha256 FROM collect_multipart_parts').get().sha256,
    Buffer.from(await crypto.subtle.digest('SHA-256',Uint8Array.of(1,2,3))).toString('hex'));
  const duplicate=body([1,2,3]);
  assert.deepEqual(await (await file.part(1,duplicate.stream)).json(),{uploaded:true});
  assert.deepEqual(duplicate.events,[]);
  assert.equal(provider.writes,1);
  assert.equal((await file.finish()).status,201);
});
test('Telegram multi-part file stays private until explicit acceptance and retains original bot/chat in file storage metadata',async t=>{
  const {env,db,manage,create,visit}=fixture(t); const p=fakeTelegram(t,env);delete env.R2_BUCKET;
  const target=await create({storage:'telegram',maxFileBytes:telegramBytes+5,maxTotalBytes:telegramBytes+5}),
    f=multipartClient(visit,target.token);
  const started=await f.start(telegramBytes+5,'target.html');assert.equal(started.status,200);
  assert.deepEqual(await started.json(),{partBytes:telegramBytes,totalParts:2,uploadedParts:[],received:false});
  assert.equal((await f.part(1,'too short')).status,400);assert.equal(p.writes,0);
  const one=new Uint8Array(telegramBytes).fill(17);
  assert.deepEqual(await (await f.part(1,one)).json(),{uploaded:true});
  assert.deepEqual((await (await f.start(telegramBytes+5,'target.html')).json()).uploadedParts,[1]);
  assert.equal((await f.part(2,'hello')).status,200);
  assert.deepEqual(await (await f.finish()).json(),{received:true});assert.equal(p.writes,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,0);
  const entry=state(db);
  const download=(auth,options={})=>admin({env,data:auth?{manageAuth:{authenticated:true}}:{},request:new Request(origin+'/api/manage/collect?download='+entry.id,options)});
  assert.equal((await download(false)).status,401);
  const landing=await download(true), html=await landing.text();
  assert.match(html,/data-admin-review="authenticated"/);assert.match(html,/src="\/assets\/js\/transfer-center\.js"/);
  assert.match(landing.headers.get('Cache-Control'),/no-store/);
  const head=await download(true,{method:'HEAD'});assert.equal(head.status,200);assert.equal(Number(head.headers.get('X-KVault-Chunk-Size')),telegramBytes);
  const tail=await download(true,{headers:{Range:'bytes='+telegramBytes+'-'+(telegramBytes+4)}});
  assert.equal(tail.status,206);assert.equal(await tail.text(),'hello');assert.match(tail.headers.get('Content-Disposition'),/^attachment/);
  assert.equal((await manage({action:'accept',id:entry.id})).status,200);
  const row=db.prepare('SELECT * FROM files').get();
  assert.equal(row.storage,'telegram');assert.equal(row.file_size,telegramBytes+5);
  assert.deepEqual(JSON.parse(row.storage_extra).collectTelegram,{botId:tgBot,chatId:tgChat});
  assert.deepEqual(JSON.parse(row.storage_extra).telegramChunks.map(e=>e.size),[telegramBytes,5]);
  const scope=await readAccepted({request:new Request(origin+'/file/'+row.id,{headers:{Range:'bytes='+telegramBytes+'-'+(telegramBytes+4)}}),params:{path:[row.id]},env});
  assert.equal(scope.status,206);assert.equal(await scope.text(),'hello');
  env.TG_Chat_ID='-1001111111111';
  assert.equal((await readAccepted({request:new Request(origin+'/file/'+row.id),params:{path:[row.id]},env})).status,503);
  assert.equal((await download(true)).status,404);
});
test('Telegram refuses public current targets and exact-identity changes before storing',async t=>{
  const {env,create,manage,visit}=fixture(t);const tg=fakeTelegram(t,env);delete env.R2_BUCKET;
  const opts={action:'create',folderPath:'',title:'test',days:1,maxFiles:1,maxFileBytes:100,maxTotalBytes:100};
  tg.username='public_channel';
  assert.equal((await manage(opts)).status,503);
  tg.username=null;tg.linkedChat=-1001234567890;
  assert.equal((await manage(opts)).status,503);
  tg.linkedChat=null;tg.type='private';tg.username='recipient_username';
  const l=await create({storage:'telegram'}),f=multipartClient(visit,l.token);
  assert.equal((await f.start(5)).status,200);
  tg.type='supergroup';tg.username=null;tg.linkedChat=-1001234567890;assert.equal((await f.part(1,'hello')).status,503);
  tg.linkedChat=null;env.TG_Chat_ID='-1009999999999';
  assert.equal((await f.part(1,'hello')).status,503);
  assert.equal(tg.writes,0);
});
test('Telegram unknown send is never retried or counted complete; administrator can reconcile after grace',async t=>{
  const {env,db,create,visit,manage}=fixture(t);const p=fakeTelegram(t,env);delete env.R2_BUCKET;
  const l=await create({storage:'telegram',maxFiles:1}),a=multipartClient(visit,l.token),b=multipartClient(visit,l.token);
  assert.equal((await a.start(3)).status,200);
  p.unknown=true;assert.equal((await a.part(1,'abc')).status,409);p.unknown=false;
  assert.equal((await a.part(1,'abc')).status,409);assert.equal((await a.finish()).status,409);
  assert.equal(p.writes,1);const entry=state(db);
  assert.equal((await a.abort()).status,503);assert.equal((await b.start(3)).status,409);
  const location=await (await manage({action:'telegram-locators',id:entry.id})).json();
  assert.match(location.locators[0].name,/^kvault-collect-[0-9a-f]{32}-1\.bin$/);
  assert.equal((await manage({action:'confirm-telegram-cleanup',id:entry.id,confirmed:true})).status,409);
  db.exec('UPDATE collect_multipart_parts SET telegram_sent_at=0');
  p.objects.clear(); // trusted administrator actually removed the opaque part in their chat
  const done=await manage({action:'confirm-telegram-cleanup',id:entry.id,confirmed:true});
  assert.deepEqual(await done.json(),{ok:true,manual:true});
  assert.equal(db.prepare('SELECT telegram_status FROM collect_multipart_parts').get().telegram_status,'manual');
  assert.equal((await b.start(3)).status,200);
});
test('Telegram rate limit is safe to retry, revocation retains confirmed custody until deletion',async t=>{
  const {env,db,create,visit,manage}=fixture(t);const p=fakeTelegram(t,env);delete env.R2_BUCKET;
  const l=await create({storage:'telegram'}),a=multipartClient(visit,l.token);assert.equal((await a.start(3)).status,200);
  p.rate=true;const rate=await a.part(1,'abc');assert.equal(rate.status,429);assert.equal(rate.headers.get('Retry-After'),'3');
  assert.equal((await a.part(1,'abc')).status,429);assert.equal(p.writes,1);
  db.exec('UPDATE telegram_upload_cooldowns SET until_ms=0');
  p.onWrite=async()=>{assert.equal((await manage({action:'revoke',id:l.id})).status,200);};
  assert.equal((await a.part(1,'abc')).status,409);assert.equal((await a.finish()).status,404);
  const entry=state(db);
  assert.notEqual(entry.state,'received');p.denyDelete=true;
  const pending=await (await manage({action:'cleanup'})).json();assert.deepEqual(pending,{examined:1,cleaned:0});
  assert.equal(state(db).state,'mp_cleanup');
  p.denyDelete=false;
  db.exec('UPDATE collect_entries SET cleanup_after=0; UPDATE collect_multipart_parts SET telegram_cleanup_after=0');
  assert.deepEqual(await (await manage({action:'cleanup'})).json(),{examined:1,cleaned:1});
  assert.equal(state(db).state,'failed');assert.equal(p.objects.size,0);
});
test('configured 2 GiB Telegram boundary accepts 128 parts and exceeds neither file nor aggregate quota',async t=>{
  const {env,db,create,visit}=fixture(t);fakeTelegram(t,env);delete env.R2_BUCKET;
  const max=2147483648,l=await create({storage:'telegram',maxFileBytes:max,maxTotalBytes:max});
  const a=multipartClient(visit,l.token),b=multipartClient(visit,l.token);
  assert.equal((await b.start(max+1)).status,413);
  assert.deepEqual(await (await a.start(max)).json(),{partBytes:telegramBytes,totalParts:128,uploadedParts:[],received:false});
  assert.equal((await b.start(1)).status,409);
  assert.equal((await a.part(129,'z')).status,400);
  assert.equal(db.prepare('SELECT bytes FROM collect_entries').get().bytes,max);
});
test('normal Telegram webhook skips quarantined part marker, not ordinary existing channel posts',async t=>{
  const {env,db}=fixture(t);env.TG_Bot_Token=tgToken;env.TG_Chat_ID=tgChat;
  env.TELEGRAM_WEBHOOK_SECRET='fixture_webhook_secret';env.TG_UPLOAD_NOTIFY='false';
  const send=(name,caption)=>telegramWebhook({env,request:new Request(origin+'/api/telegram/webhook',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'fixture_webhook_secret'},
    body:JSON.stringify({channel_post:{message_id:101,chat:{id:Number(tgChat)},caption,document:{file_id:'telegram_file_101',file_size:3,file_name:name,mime_type:'application/octet-stream'}}}),
  })});
  assert.deepEqual(await (await send('kvault-collect-reserved.bin')).json(),{ok:true,ignored:'intake'});
  assert.deepEqual(await (await send('renamed.bin','kvault-collect-reserved.bin')).json(),{ok:true,ignored:'intake'});
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,0);
  const normal=await send('notes.txt');assert.equal(normal.status,200);assert.match((await normal.json()).directLink,/\/file\//);
  assert.equal(db.prepare('SELECT count(*) AS n FROM files').get().n,1);
});

// A single queued chunk gives a native BYOB read the same exact/short result
// as workerd's readAtLeast. Node has no such extension, but really transfers
// the supplied view; verify the endpoint hashes the returned bytes after EOF.
test('R2 collect reads one owned exact view; short, excess or invalid lengths never reach uploadPart',async t=>{
  const {env,create,visit}=fixture(t),{token}=await create({maxFiles:4});
  function bytes(text) {
    const data=new TextEncoder().encode(text),observed={reads:[],default:0,cancels:0,releases:0};
    const stream=new ReadableStream({type:'bytes',start(c){c.enqueue(data);c.close();}});
    const get=stream.getReader.bind(stream);
    stream.getReader=options=>{
      if(options?.mode!=='byob'){observed.default++;return get(options);}
      const reader=get(options);
      return {
        async readAtLeast(n,view){
          const r=await reader.read(view);
          observed.reads.push([n,view.byteLength,r.value?.byteLength]);
          return r;
        },
        read(view){observed.reads.push(['eof',view.byteLength]);return reader.read(view);},
        cancel(){observed.cancels++;return reader.cancel();},releaseLock(){observed.releases++;reader.releaseLock();},
      };
    };
    return {stream,observed};
  }
  for(const [text,declared,status] of [['yes',null,200],['no',null,400],['long',null,413],['yes','4',400]]) {
    const f=multipartClient(visit,token);assert.equal((await f.start(3)).status,200);
    const {stream,observed}=bytes(text);
    const before=Array.from(env.R2_BUCKET.uploads.values()).reduce((n,u)=>n+u.parts.size,0);
    const reply=await f.part(1,stream,declared?{'Content-Length':declared}:{});
    assert.equal(reply.status,status,await reply.clone().text());
    const after=Array.from(env.R2_BUCKET.uploads.values()).reduce((n,u)=>n+u.parts.size,0);
    assert.equal(after-before,status===200?1:0);
    const native=declared?[]:[[3,0,Math.min(3,text.length)],...(text.length>=3?[['eof',1]]:[])];
    assert.deepEqual(observed,{reads:native,default:0,cancels:[400,413].includes(status)&&!declared?1:0,releases:declared?0:1});
    if(status===200){assert.equal((await f.finish()).status,201);assert.equal(env.R2_BUCKET.completed.at(-1).data.toString(),'yes');}
  }
});

test('R2 native exact body uses one absolute deadline, cancels and releases without retrying a consumed stream',async t=>{
  const {boundedBody}=await import('../functions/utils/collect-shared.js');
  t.mock.timers.enable({apis:['setTimeout']});
  const calls=[];let finishPayload,enteredEof;
  const waitingForEof=new Promise(resolve=>{enteredEof=resolve;});
  const body={getReader(options){calls.push(options?.mode);return {
    readAtLeast(){return new Promise(resolve=>{finishPayload=resolve;});},
    read(view){calls.push(view.byteLength);enteredEof();return new Promise(()=>{});},
    cancel(){calls.push('cancel');return Promise.resolve();},releaseLock(){calls.push('release');}
  };}};
  const pending=boundedBody({body},3,true,120000,{preferNativeExact:true});
  assert.deepEqual(calls,['byob']);
  t.mock.timers.tick(110000);
  finishPayload({done:false,value:new Uint8Array([1,2,3])});
  await waitingForEof;
  assert.deepEqual(calls,['byob',1]);
  const rejected=assert.rejects(pending,e=>e.status===408);
  t.mock.timers.tick(10000);await rejected;
  assert.deepEqual(calls,['byob',1,'cancel','release']);
});

test('R2 exact read fallback is allowed only before native consumption',async()=>{
  const {boundedBody}=await import('../functions/utils/collect-shared.js');
  for(const mode of ['not-byte','no-extension','native-failure']){
    const calls=[];let done=false;
    const body={getReader(opts){
      if(opts?.mode==='byob'){
        calls.push('byob');
        if(mode==='not-byte')throw new TypeError('not a byte stream');
        if(mode==='no-extension')return {releaseLock(){calls.push('unused release');}};
        return {async readAtLeast(){calls.push('native read');throw Error('disconnected');},
          async cancel(){calls.push('cancel');},releaseLock(){calls.push('release');}};
      }
      calls.push('default');return {async read(){if(done)return {done:true};done=true;return {value:Uint8Array.of(42)};},
        releaseLock(){calls.push('release');}};
    }};
    const result=boundedBody({body},1,true,120000,{preferNativeExact:true});
    if(mode==='native-failure'){
      await assert.rejects(result,/disconnected/);
      assert.deepEqual(calls,['byob','native read','cancel','release']);
    }else{
      assert.deepEqual(await result,Uint8Array.of(42));
      assert.deepEqual(calls,['byob',...(mode==='no-extension'?['unused release']:[]),'default','release']);
    }
  }
});
