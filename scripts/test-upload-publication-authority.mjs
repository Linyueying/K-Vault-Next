import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest as root } from '../functions/_middleware.js';
import { onRequest as manage } from '../functions/api/manage/_middleware.js';
import { onRequest as v1 } from '../functions/api/v1/_middleware.js';
import { onRequest as manageShare } from '../functions/api/manage/share/[id].js';
import { onRequest as v1Share } from '../functions/api/v1/file/[[path]]/share.js';
import { createApiToken } from '../functions/utils/api-token.js';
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
  async function call(operation, storageMode='r2', { historicalDirect = false, shareFields = {} } = {}) {
    let body = null;
    if (operation==='direct') {
      body = new FormData();
      body.set('file',new File(['fixture bytes'],'normal.txt',{type:'text/plain'}));
      body.set('storageMode',storageMode);
      for (const [key,value] of Object.entries(shareFields)) body.set(key,value);
    } else if (operation==='url') body=JSON.stringify({url:'https://source.fixture.invalid/normal.txt',storageMode,...shareFields});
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
  async function callShare(route, key, patch, token = '') {
    const request = new Request('https://fixture.invalid' +
      (route === 'v1' ? '/api/v1/file/'+encodeURIComponent(key)+'/share' : '/api/manage/share/'+encodeURIComponent(key)), {
      method: route === 'v1' ? 'PATCH' : 'POST',
      headers: { Authorization: route === 'v1' ? 'Bearer '+token : 'Basic '+btoa('fixture-admin:fixture'),
        Origin:'https://fixture.invalid', 'Content-Type':'application/json', Accept:'application/json' },
      body: JSON.stringify(patch),
    });
    const context = { request, env, data:{}, params: route === 'v1' ? {path:[key]} : {id:key} };
    const next = () => route === 'v1' ? v1Share(context) : manageShare(context);
    const run = i => { if(i===manage.length)return next();context.next=()=>run(i+1);return manage[i](context); };
    const response = await root({...context,next:()=>route==='v1' ? v1({...context,next}) : run(0)});
    return { status:response.status, body:await response.json(), cache:response.headers.get('Cache-Control') };
  }
  async function invalidateAuthority() {
    visible = false;
    // Another legitimate management request independently sees missing
    // authority; its failure clears the marker cache after our admission.
    const other=await call('options');
    assert.equal(other.status,503);
    assert.equal(other.body.code,'D1_UNAVAILABLE');
  }
  return { env,kv,db:migrated._db,objects,deleted,call,callShare,invalidateAuthority,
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

// An ordinary admitted request remains D1-only even after another request
// cannot see the authority marker. The share-aware writer is a different
// callback from the plain publisher tested above.
for (const operation of ['direct','url']) {
  test('ordinary '+operation+' with share settings confirms D1 before any old mirror, including an in-flight marker outage', async t => {
    const f=await fixture(t), shareFields={password:'fixture-share-pass',slug:'fixture-publication',expires_in:'120'};
    f.afterProvider(f.invalidateAuthority);
    let urlPuts=0,urlDeletes=0;
    if (operation==='url') {
      Object.assign(f.env,{WEBDAV_BASE_URL:'https://dav.fixture.invalid',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture'});
      t.mock.method(globalThis,'fetch',async(input,opts={})=>{
        const origin=new URL(input).origin;
        if(origin==='https://source.fixture.invalid'){
          assert.equal(opts.method||'GET','GET');
          return new Response('fixture bytes',{headers:{'Content-Type':'text/plain','Content-Length':'13'}});
        }
        assert.equal(origin,'https://dav.fixture.invalid');
        if(opts.method==='PUT'){urlPuts++;assert.equal(await new Response(opts.body).text(),'fixture bytes');
          await f.invalidateAuthority();return new Response(null,{status:201,headers:{ETag:'"fixture"'}});}
        assert.equal(opts.method,'DELETE');urlDeletes++;return new Response(null,{status:204});
      });
    }
    const storageMode=operation==='url'?'webdav':'r2';
    rejectFileInsert(f.db);
    const failed=await f.call(operation,storageMode,{shareFields});
    assert.equal(failed.status,409,JSON.stringify(failed.body));
    assert.equal(files(f.db).length,0);
    assert.deepEqual(oldMetadata(f.kv),[]);
    assert.ok(![...f.kv.entries].some(([key])=>key.startsWith('share_slug:')));
    assert.equal(operation==='url'?urlPuts:f.writes,1);
    assert.equal(f.objects.size,0);
    assert.equal(operation==='url'?urlDeletes:f.deleted.length,1);
    f.restore();
    f.db.exec('DROP TRIGGER fixture_reject_file');
    const ok=await f.call(operation,storageMode,{shareFields});
    assert.equal(ok.status,200,JSON.stringify(ok.body));
    const row=f.db.prepare('SELECT share_slug,share_password_hash,share_password_salt,share_expires_at FROM files').get();
    assert.equal(row.share_slug,'fixture-publication');
    assert.ok(row.share_password_hash && row.share_password_salt && row.share_expires_at > Date.now());
    assert.equal(operation==='url'?urlPuts:f.writes,2);
    assert.equal(f.objects.size,operation==='url'?0:1);
    assert.equal(operation==='url'?urlDeletes:f.deleted.length,1);
    assert.deepEqual(oldMetadata(f.kv),[]);
    assert.ok(![...f.kv.entries].some(([key])=>key.startsWith('share_slug:')));
    f.restore();
  });
}

for (const route of ['manage','v1']) {
  test('ordinary '+route+' share updates only acknowledge confirmed one-row D1 writes', async t => {
    const f=await fixture(t);
    const key='r2:existing-share.txt', other='r2:other-share.txt';
    const metadata={storageType:'r2',r2Key:'existing-share.txt',fileName:'existing-share.txt',fileSize:7,
      TimeStamp:1700000000000,folderPath:'docs',contentSha:'fixture-sha',shareSlug:'old-slug',
      sharePasswordSalt:'fixture-old-salt',sharePasswordHash:'fixture-old-hash',shareTitle:'keep-title'};
    assert.equal((await putRecordIndex(f.env,key,{metadata})).ok,true);
    assert.equal((await putRecordIndex(f.env,other,{metadata:{...metadata,r2Key:'other-share.txt',
      fileName:'other-share.txt',shareSlug:'occupied-slug'}})).ok,true);
    const token=route==='v1'?(await createApiToken({name:'fixture share editor',scopes:['share'],
      policies:{folderPrefix:'docs',allowedStorages:['r2']}},f.env)).token:'';
    const read=()=>f.db.prepare('SELECT * FROM files WHERE kv_key=?').get(key);
    const before=read();
    let shape=null, lost=false, readbackFault=false, lookupReads=0, actualWrites=0;
    const prepare=f.env.DB.prepare;
    t.mock.method(f.env.DB,'prepare',sql=>{
      const stmt=prepare(sql);
      if(sql==='SELECT * FROM files WHERE id = ? LIMIT 1'){
        return {...stmt,bind(...args){
          const bound=stmt.bind(...args);
          return {...bound,async first(){
            lookupReads++;
            if(readbackFault && lookupReads===2)throw Error('fixture current state read unavailable');
            return bound.first();
          }};
        }};
      }
      if(!/^\s*UPDATE files SET .*share_/i.test(sql))return stmt;
      return {...stmt,bind(...args){
        const bound=stmt.bind(...args);
        return {...bound,async run(){
          if(lost) { actualWrites++; await bound.run(); throw Error('fixture share reply lost'); }
          if(shape!==null)return shape;
          actualWrites++; return bound.run();
        }};
      }};
    });
    // A rejected result may still carry an untrustworthy changes count. Only
    // the real D1 success flag and exactly one affected row prove this patch.
    for(const reply of [{success:false,meta:{changes:1}},{meta:{changes:1}},
      {success:true,changes:1},{success:true,meta:{changes:2}},{success:true,meta:{changes:0}}]){
      shape=reply;
      const bad=await f.callShare(route,key,{action:'update',slug:'new-slug',password:'fixture-new-password'},token);
      // Positive zero under the password-generation CAS is a confirmed
      // conflict; malformed/uncertain D1 write receipts remain unavailable.
      const expectedStatus=reply.success===true && reply.meta?.changes===0 ? 409 : 503;
      assert.equal(bad.status,expectedStatus,JSON.stringify({reply,body:bad.body}));
      const errorCode=typeof bad.body.error==='string'?bad.body.error:bad.body.error?.code;
      assert.equal(errorCode,expectedStatus===409?'SHARE_CHANGED':'D1_UNAVAILABLE');
      assert.equal(bad.body.success,false);
      assert.deepEqual(read(),before);
      assert.deepEqual(oldMetadata(f.kv),[]);
      assert.ok(![...f.kv.entries].some(([name])=>name.startsWith('share_slug:')));
    }
    shape=null;
    // Existing, confirmed unique conflict remains a 409.
    const conflict=await f.callShare(route,key,{action:'update',slug:'occupied-slug'},token);
    assert.equal(conflict.status,409);
    assert.deepEqual(read(),before);
    const updated=await f.callShare(route,key,{action:'update',slug:'new-slug',expiresIn:120},token);
    assert.equal(updated.status,200,JSON.stringify(updated.body));
    assert.equal(read().share_slug,'new-slug');
    assert.ok(read().share_expires_at>Date.now());
    for(const field of ['content_sha','folder_path','file_name','storage_key','share_password_hash','share_title'])
      assert.equal(read()[field],before[field],field);
    // A lost response after committing is not treated as a confirmed update
    // or as permission to write a shadow mirror/replay it automatically.
    lost=true;
    const uncertain=await f.callShare(route,key,{action:'update',slug:'lost-reply-slug'},token);
    assert.equal(uncertain.status,503);
    assert.equal(typeof uncertain.body.error==='string'?uncertain.body.error:uncertain.body.error?.code,'D1_UNAVAILABLE');
    assert.equal(read().share_slug,'lost-reply-slug');
    assert.deepEqual(oldMetadata(f.kv),[]);
    assert.ok(![...f.kv.entries].some(([name])=>name.startsWith('share_slug:')));
    lost=false;
    // Distinguish a confirmed write from a temporarily unavailable fresh
    // response read. The API never invites replay; a new read is sufficient.
    readbackFault=true;lookupReads=0;actualWrites=0;
    const stateUnavailable=await f.callShare(route,key,{action:'update',title:'confirmed title'},token);
    assert.equal(stateUnavailable.status,503,JSON.stringify(stateUnavailable.body));
    const stateError=typeof stateUnavailable.body.error==='string'?stateUnavailable.body:stateUnavailable.body.error;
    assert.equal(stateError.code??stateError.error,'SHARE_RESPONSE_UNCONFIRMED');
    assert.equal(stateError.writeConfirmed,true);
    assert.equal(stateError.stateConfirmed,false);
    assert.equal(read().share_title,'confirmed title');
    assert.equal(actualWrites,1);
    assert.equal(lookupReads,2);
    lookupReads=0;actualWrites=0;
    const noopUnavailable=await f.callShare(route,key,{action:'update'},token);
    assert.equal(noopUnavailable.status,503,JSON.stringify(noopUnavailable.body));
    const noopError=typeof noopUnavailable.body.error==='string'?noopUnavailable.body:noopUnavailable.body.error;
    assert.equal(noopError.code??noopError.error,'SHARE_RESPONSE_UNCONFIRMED');
    assert.equal(noopError.writeConfirmed,false);
    assert.equal(noopError.stateConfirmed,false);
    assert.equal(actualWrites,0);
    assert.equal(read().share_title,'confirmed title');
    assert.equal(lookupReads,2);
    readbackFault=false;lookupReads=0;
    const reread=await f.callShare(route,key,{action:'update'},token);
    assert.equal(reread.status,200,JSON.stringify(reread.body));
    assert.equal(reread.body.shareTitle,'confirmed title');
    assert.equal(reread.body.sharePasswordProtected,true);
    assert.equal(actualWrites,0);
    const revoked=await f.callShare(route,key,{action:'revoke'},token);
    assert.equal(revoked.status,200,JSON.stringify(revoked.body));
    assert.equal(read().share_slug,null);assert.equal(read().share_password_hash,null);
    assert.equal(read().content_sha,before.content_sha);
    assert.equal(read().folder_path,before.folder_path);
    assert.deepEqual(oldMetadata(f.kv),[]);
  });
}
