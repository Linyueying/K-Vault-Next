import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest as root } from '../functions/_middleware.js';
import { onRequest as manage } from '../functions/api/manage/_middleware.js';
import { onRequestPost as upload, onRequestGet as options } from '../functions/api/manage/upload/[operation].js';
import { advanceD1Upgrade } from '../functions/utils/d1-upgrade.js';
import { putRecordIndex } from '../functions/utils/file-record.js';
import { persistMirrorMetadata } from '../functions/utils/upload-record.js';
import { makeMigratedEnv } from './test-utils.mjs';

function kvFixture() {
  const entries = new Map();
  return { entries,
    async get(k, o) { const v = entries.get(k)?.value ?? null; return v !== null && (o === 'json' || o?.type === 'json') ? JSON.parse(v) : v; },
    async put(k, value, opts) { entries.set(k, { value, metadata: opts?.metadata }); },
    async getWithMetadata(k) { return entries.get(k) || { value: null, metadata: null }; },
    async delete(k) { entries.delete(k); },
    async list({ prefix = '' } = {}) {
      return { list_complete: true, keys: [...entries].filter(([k]) => k.startsWith(prefix)).map(([name,v]) => ({ name, metadata: v.metadata })) };
    },
  };
}

async function fixture(t) {
  const migrated = makeMigratedEnv();
  t.after(() => migrated._db.close());
  const kv = kvFixture(), objects = new Map(), deleted = [];
  let visible = true, providerStarted = async () => {}, writes = 0;
  const get = kv.get;
  kv.get = async (key, ...args) => !visible && key === 'config:d1-authority' ? null : get(key,...args);
  const env = { ...migrated, img_url: kv, BASIC_USER: 'fixture-admin', BASIC_PASS: 'fixture',
    KV_LEGACY_WRITE: 'true', UPLOAD_METRICS_SAMPLE_RATE: '0',
    R2_BUCKET: {
      async put(key, body, opts) {
        writes++;
        const bytes = new Uint8Array(await new Response(body).arrayBuffer());
        const result = { key, size: bytes.length, etag: 'fixture-etag', customMetadata: opts?.customMetadata };
        objects.set(key, result);
        await providerStarted();
        return result;
      },
      async head(key) { return objects.get(key) || null; },
      async delete(key) { deleted.push(key); objects.delete(key); },
    },
  };
  let ready = await advanceD1Upgrade(env, 'start');
  for (let i=0;i<5&&ready.phase==='checking';i++) ready=await advanceD1Upgrade(env,'continue');
  assert.equal(ready.phase,'ready',JSON.stringify(ready));
  async function call(operation, storageMode='r2', { historicalDirect = false } = {}) {
    let body = null;
    if (operation==='direct') {
      body = new FormData();
      body.set('file',new File(['fixture bytes'],'normal.txt',{type:'text/plain'}));
      body.set('storageMode',storageMode);
    } else if (operation==='url') body=JSON.stringify({url:'https://source.fixture.invalid/normal.txt',storageMode});
    const jobs = [];
    const context = { env, data:{}, params:{operation}, waitUntil(job){jobs.push(job);},
      request:new Request('https://fixture.invalid/api/manage/upload/'+operation,{
        method:body?'POST':'GET',
        headers:{Authorization:'Basic '+btoa('fixture-admin:fixture'),Origin:'https://fixture.invalid',Accept:'application/json',
          ...(operation==='url'&&{'Content-Type':'application/json'})},
        ...(body&&{body}),
      }) };
    const run=i=>{if(i===manage.length)return body?upload(context):options(context);context.next=()=>run(i+1);return manage[i](context);};
    // Historical internal compatibility only: exercise the old delegated
    // handler contract without pretending it passed the current Pages gate.
    // All ordinary calls (including the independent options check) use root.
    const res=await (historicalDirect ? run(0) : root({...context,next:()=>run(0)}));
    await Promise.allSettled(jobs);
    return {status:res.status,body:await res.json()};
  }
  async function invalidateAuthority() {
    visible = false;
    // Another legitimate management request independently sees missing
    // authority; its failure clears the marker cache after our admission.
    const other=await call('options');
    assert.equal(other.status,503);
    assert.equal(other.body.code,'D1_UNAVAILABLE');
  }
  return { env,kv,db:migrated._db,objects,deleted,call,invalidateAuthority,
    get writes(){return writes;},afterProvider(fn){providerStarted=fn;},restore(){visible=true;} };
}

const files = db => db.prepare('SELECT id,kv_key,file_name,storage_extra FROM files WHERE is_folder=0').all();
const oldMetadata = kv => [...kv.entries].filter(([k,v]) => (k.startsWith('r2:')||k.startsWith('webdav:')) && v.metadata);
const rejectFileInsert = db => db.exec("CREATE TRIGGER fixture_reject_file BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'fixture metadata rejected'); END");

test('ordinary management direct upload never treats a legacy metadata mirror as confirmed D1 registration',async t=>{
  const f=await fixture(t);
  rejectFileInsert(f.db);
  f.afterProvider(f.invalidateAuthority);
  const result=await f.call('direct');
  assert.equal(result.status,500,JSON.stringify(result.body));
  assert.equal(files(f.db).length,0);
  assert.deepEqual(oldMetadata(f.kv),[]);
  assert.equal(f.writes,1);
  assert.equal(f.deleted.length,1,'confirmed unregistered exact object may be rolled back');
  assert.equal(f.objects.size,0);
  f.restore();
});

for(const shape of [{success:false,meta:{changes:1}},{meta:{changes:1}},{success:true,meta:{changes:0}},undefined]) {
  test('unconfirmed ordinary explicit file registration result '+JSON.stringify(shape)+' is not success',async t=>{
    const f=await fixture(t);
    const prepare=f.env.DB.prepare;
    t.mock.method(f.env.DB,'prepare',sql=>{
      const stmt=prepare(sql);
      if(!/^\s*INSERT INTO files\s*\(/.test(sql))return stmt;
      return {...stmt,bind(...args){return {...stmt.bind(...args),run:async()=>shape};}};
    });
    const result=await f.call('direct');
    assert.equal(result.status,500,JSON.stringify(result.body));
    assert.equal(files(f.db).length,0);
    assert.deepEqual(oldMetadata(f.kv),[]);
    assert.equal(f.writes,1);
    assert.equal(f.deleted.length,1);
    assert.equal(f.objects.size,0);
  });
}

test('lost D1 registration receipt must preserve the actually committed object',async t=>{
  const f=await fixture(t);
  const prepare=f.env.DB.prepare;
  t.mock.method(f.env.DB,'prepare',sql=>{
    const stmt=prepare(sql);
    if(!/^\s*INSERT INTO files\s*\(/.test(sql))return stmt;
    return {...stmt,bind(...args){const bound=stmt.bind(...args);return {...bound,async run(){await bound.run();throw Error('fixture reply lost');}};}};
  });
  const result=await f.call('direct');
  assert.equal(result.status,500,JSON.stringify(result.body));
  assert.equal(files(f.db).length,1);
  assert.equal(f.writes,1);
  assert.equal(f.objects.size,1);
  assert.deepEqual(f.deleted,[]);
  assert.deepEqual(oldMetadata(f.kv),[]);
});

test('an explicit historical internal compatibility mirror rejection occurs only after confirmed D1 registration and cannot delete that object',async t=>{
  const f=await fixture(t);
  f.afterProvider(f.invalidateAuthority);
  const put=f.kv.put;
  let mirrorAttempts=0;
  t.mock.method(f.kv,'put',async(k,...args)=>{
    if(k.startsWith('r2:')){
      mirrorAttempts++;
      assert.equal(files(f.db).length,1,'the optional mirror must follow confirmed D1 registration');
      throw Error('fixture optional mirror write failed');
    }
    return put(k,...args);
  });
  const result=await f.call('direct','r2',{historicalDirect:true});
  assert.equal(result.status,500,JSON.stringify(result.body));
  assert.equal(mirrorAttempts,1);
  assert.equal(files(f.db).length,1);
  assert.equal(f.objects.size,1);
  assert.deepEqual(f.deleted,[]);
  assert.deepEqual(oldMetadata(f.kv),[]);
  f.restore();
});

test('an admitted ordinary upload keeps confirmed D1 success without a compatibility mirror after marker visibility is lost',async t=>{
  const f=await fixture(t);
  f.afterProvider(f.invalidateAuthority);
  // invalidateAuthority makes a second legitimate root request fail 503
  // while the original request is still waiting for its provider receipt.
  const put=f.kv.put;
  let mirrorAttempts=0;
  t.mock.method(f.kv,'put',async(k,...args)=>{
    if(k.startsWith('r2:')){
      mirrorAttempts++;
      throw Error('fixture mirror must not be attempted on ordinary routing');
    }
    return put(k,...args);
  });
  const result=await f.call('direct');
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(mirrorAttempts,0);
  const rows=files(f.db);
  assert.equal(rows.length,1);
  assert.equal(result.body[0].src,'/file/'+rows[0].kv_key);
  assert.equal(f.writes,1);
  assert.equal(f.objects.size,1);
  assert.deepEqual(f.deleted,[]);
  assert.deepEqual(oldMetadata(f.kv),[]);
  f.restore();
});

test('ordinary management URL transfer confirms D1 before emitting a legacy mirror',async t=>{
  const f=await fixture(t);
  rejectFileInsert(f.db);
  Object.assign(f.env,{WEBDAV_BASE_URL:'https://dav.fixture.invalid',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture'});
  let puts=0, deletes=0;
  t.mock.method(globalThis,'fetch',async(input,opts={})=>{
    const url=new URL(input);
    if(url.origin==='https://source.fixture.invalid'){
      assert.equal(opts.method||'GET','GET');
      return new Response('fixture bytes',{headers:{'Content-Type':'text/plain','Content-Length':'13'}});
    }
    assert.equal(url.origin,'https://dav.fixture.invalid');
    if(opts.method==='PUT'){
      puts++;assert.equal(await new Response(opts.body).text(),'fixture bytes');
      await f.invalidateAuthority();
      return new Response(null,{status:201,headers:{ETag:'"one"'}});
    }
    if(opts.method==='DELETE'){deletes++;return new Response(null,{status:204});}
    assert.fail('unexpected local provider operation: '+opts.method);
  });
  const result=await f.call('url','webdav');
  assert.equal(result.status,500,JSON.stringify(result.body));
  assert.equal(files(f.db).length,0);
  assert.deepEqual(oldMetadata(f.kv),[]);
  assert.equal(puts,1);
  assert.equal(deletes,1);
  f.restore();
});

test('confirmed explicit registration can update the same existing D1 row without an old mirror',async t=>{
  const f=await fixture(t);
  const key='r2:fixture-existing.txt';
  const metadata={storageType:'r2',r2Key:'fixture-existing.txt',fileName:'first.txt',fileSize:7,TimeStamp:1700000000000};
  assert.equal((await putRecordIndex(f.env,key,{metadata})).ok,true);
  assert.equal((await putRecordIndex(f.env,key,{metadata:{...metadata,fileName:'second.txt'}})).ok,true);
  assert.equal(files(f.db).length,1);
  assert.equal(files(f.db)[0].file_name,'second.txt');
  assert.deepEqual(oldMetadata(f.kv),[]);
});

test('explicit historical compact Telegram mirror retains the value manifest and bounded metadata',async t=>{
  const migrated=makeMigratedEnv();
  t.after(()=>migrated._db.close());
  const key='tg_0123456789abcdef0123456789abcdef.bin';
  const metadata={storageType:'telegram',fileName:'fixture.bin',fileSize:13,TimeStamp:1700000000000,telegramChunked:true,
    telegramChunks:[{i:0,size:7,fileId:'fixture-one'},{i:1,size:6,fileId:'fixture-two'}]};
  for(const DB of [undefined,migrated.DB]){
    // Historical direct optional-D1/no-D1 helper; not root-admitted business.
    const kv=kvFixture();
    const env={DB,img_url:kv,KV_LEGACY_WRITE:'true'};
    await persistMirrorMetadata(env,key,metadata,{requireRegistered:true});
    const saved=kv.entries.get(key);
    assert.equal(saved.metadata.telegramChunks,undefined);
    assert.deepEqual(JSON.parse(saved.value).telegramChunks,metadata.telegramChunks);
    if(DB) assert.deepEqual(JSON.parse(files(migrated._db)[0].storage_extra).telegramChunks,metadata.telegramChunks);
  }
});
