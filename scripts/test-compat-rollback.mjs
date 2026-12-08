/**
 * KVAULT_RELEASE_DIR=<fixed-dev-checkout> node scripts/test-compat-rollback.mjs
 * Exact Pages handlers; shared SQLite, in-process KV/R2/Telegram doubles. No network.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { onRequest as edge } from '../functions/_middleware.js';
import { onRequest as file } from '../functions/file/[[path]].js';
import { onRequest as thumb } from '../functions/thumb/[[path]].js';
import { onRequest as dav } from '../functions/dav/[[path]].js';
import { onRequest as shortLink } from '../functions/s/[slug].js';
import { onRequest as shareInfo } from '../functions/api/share-info.js';
import { onRequestPost as hook, onRequestGet as hookGet } from '../functions/api/telegram/webhook.js';
import { putFileRecord, rowToRecord } from '../functions/utils/metadata-d1.js';
import { purgeTrashFile } from '../functions/utils/purge-trash-file.js';
import { wrapAsD1 } from './test-utils.mjs';

const candidate = resolve(process.env.KVAULT_RELEASE_DIR || '../dev');
const release = path => import(pathToFileURL(resolve(candidate, path)).href);
const origin = 'https://rollback-fixture.invalid';
const authority = {databaseId:'rollback-fixture-db'};
const chat = '-1009876543210';
const bot = '123456789';
const token = bot + ':offline_fixture_not_a_real_token';
const webhookSecret = 'offline-only-webhook-fixture';
const davAuth = 'Basic ' + btoa('fixture-dav:local fixture password');
const oldId = 'old-shared.txt';
const oldKey = 'r2:' + oldId;
const oldSlug = 'legacy-file-share';
const payload = 'ordinary legacy body';

const denyUnexpectedFetch = () => {
  throw Error('Unexpected fetch blocked by isolated rollback test');
};
globalThis.fetch = denyUnexpectedFetch;

function request(path, {headers, ...options} = {}) {
  return new Request(origin + path, {...options, headers});
}
async function check(promise, status) {
  const response = await promise;
  assert.equal(response.status, status, await response.clone().text());
  return response;
}
function invokeEdge(env, pathname, handler, options, params) {
  const ctx = { env, request: request(pathname, options), params, next: () => handler(ctx) };
  return edge(ctx);
}
function invokeFile(handler, env, key, options, path = '/file/') {
  return invokeEdge(env, path + encodeURIComponent(key), handler, options, {path:key});
}
function invokeDav(env, path, method, headers = {Authorization:davAuth}) {
  return invokeEdge(env, '/dav/' + path, dav, {method, headers});
}

async function baseline(env) {
  const coldBridge = await import('../functions/utils/schema.js?clean');
  const result = await coldBridge.ensureSchema(env);
  assert.equal(result.ok, true);
  assert.equal(result.applied.at(-1), '0034_telegram_upload_permits');
  env._db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,?,1)')
    .run(authority.databaseId,'{}');
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name GLOB 'collect_*'").get().n,0);
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const objects = new Map([[oldId, payload]]);
  const store = new Map([['config:d1-authority', authority]]);
  const kvWrites = [];
  const env = {_db:db, DB:wrapAsD1(db), TG_BOT_TOKEN:token, TG_CHAT_ID:chat, TELEGRAM_WEBHOOK_SECRET:webhookSecret,
    TG_UPLOAD_NOTIFY:'false', KVAULT_REQUIRE_D1:'1',
    WEBDAV_SERVER_ENABLED:'true', WEBDAV_SERVER_USERNAME:'fixture-dav', WEBDAV_SERVER_PASSWORD:'local fixture password',
    img_url:{
      async get(key) { return store.get(key) ?? null; },
      async getWithMetadata() { return {value:null,metadata:null}; },
      async put(key, v) { kvWrites.push(key); store.set(key, v); },
      async delete(key) { kvWrites.push(key); store.delete(key); },
    },
    R2_BUCKET:{
      async head(key) { const value=objects.get(key); return value == null ? null : {size:Buffer.byteLength(value)}; },
      async get(key) {
        const value=objects.get(key);
        return value == null ? null : {size:Buffer.byteLength(value),body:new Response(value).body};
      },
      async delete() { assert.fail('An R2 object may not be deleted by the bridge'); },
    }};
  t.after(()=>db.close());
  return {db, env, objects, store, kvWrites};
}

function webhook(env, {name = 'ordinary.txt', authenticated = true} = {}) {
  const headers = authenticated ? {'X-Telegram-Bot-Api-Secret-Token':webhookSecret} : {};
  const body = JSON.stringify({channel_post:{caption:name, chat:{id:Number(chat)}, message_id:2,
    document:{file_id:'fixture-part',file_name:name,file_size:3}}});
  return invokeEdge(env,'/api/telegram/webhook',hook,{method:'POST', headers, body});
}

async function seedOldFile(env) {
  const salt = 'fixture-salt';
  const hash = createHash('sha256').update(salt + ':legacy-password').digest('hex');
  assert.equal((await putFileRecord(env, oldId, oldKey, {
    fileName:oldId, fileSize:Buffer.byteLength(payload), storageType:'r2', r2Key:oldId,
    shareSlug:oldSlug, sharePasswordSalt:salt, sharePasswordHash:hash, shareMaxDownloads:8,
  })).ok,true);
}
async function readOrdinary(env) {
  const redirect = await check(invokeEdge(env,'/s/'+oldSlug,shortLink,{}, {slug:oldSlug}),302);
  assert.match(redirect.headers.get('Location'), /\/share\.html\?s=legacy-file-share$/);
  await check(invokeEdge(env,'/api/share-info?s='+oldSlug,shareInfo),401);
  const info = await check(invokeEdge(env,'/api/share-info?s='+oldSlug,shareInfo,{headers:{'X-Share-Password':'legacy-password'}}),200);
  assert.equal((await info.json()).fileName,oldId);
  await check(invokeFile(file,env,oldKey),401);
  const response = await check(invokeFile(file,env,oldKey,{headers:{'X-File-Password':'legacy-password'}}),200);
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  assert.equal(await response.text(),payload);
  await check(invokeDav(env,'', 'PROPFIND',{}),401);
  await check(invokeDav(env,'','PROPFIND'),207);
  assert.equal(await (await check(invokeDav(env,oldId,'GET',{Authorization:davAuth,'X-File-Password':'legacy-password'}),200)).text(),payload);
}

function mockTelegram(t) {
  const telegram = new Map();
  const calls = [];
  let sends = 0;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://api.telegram.org');
    assert.equal(options.redirect,'manual');
    const operation = url.pathname.split('/').at(-1);
    calls.push(operation);
    const success = result => Response.json({ok:true,result});
    if (operation === 'getMe') return success({id:Number(bot),is_bot:true});
    if (operation === 'getChat') return success({id:Number(chat),type:'channel'});
    if (operation === 'sendDocument') {
      const doc=options.body.get('document');
      assert.match(doc.name,/^kvault-collect-/);
      assert.equal(options.body.get('protect_content'),'true');
      assert.equal(options.body.get('chat_id'), chat);
      const id='offline_part_'+(++sends);
      const bytes=await doc.arrayBuffer();
      telegram.set(id, bytes);
      return success({chat:{id:Number(chat)}, message_id:sends, document:{file_id:id,file_size:bytes.byteLength}});
    }
    if (operation === 'getFile') {
      const id = url.searchParams.get('file_id');
      return success({file_path:'documents/'+id+'.bin',file_size:telegram.get(id)?.byteLength});
    }
    if (url.pathname.startsWith('/file/bot')) {
      const bytes=telegram.get(operation.replace(/\.bin$/,''));
      assert.ok(bytes);
      return new Response(bytes,{headers:{'Content-Length':String(bytes.byteLength)}});
    }
    assert.fail('Unexpected provider method in local double: '+operation);
  };
  t.after(()=>{globalThis.fetch=denyUnexpectedFetch;});
  return {calls, telegram, get sends() {return sends;}};
}
function collectClient(env, manager, collector) {
  const manage = body => manager({env,data:{manageAuth:{authenticated:true}}, request:request('/api/manage/collect',
    {method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const start = async () => {
    const reply = await check(manage({action:'create',title:'Offline intake',days:1,maxFiles:4,maxFileBytes:128,
      maxTotalBytes:512,folderPath:'',storage:'telegram'}),201);
    return new URL((await reply.json()).url).hash.slice(1);
  };
  const file = (secret,key,name,content) => {
    const raw = (action, headers, body) => request('/api/collect?action='+action,{method:'POST',body,
      headers:{Origin:origin, Authorization:'Collect '+secret, 'X-Submission-Key':key, ...headers}});
    return {
      raw,
      init:()=>collector({env,request:raw('init',{'X-File-Name':name,'X-File-Size':String(content.length)})}),
      part:()=>collector({env,request:raw('part&number=1',{'Content-Type':'application/octet-stream'},content)}),
      finish:()=>collector({env,request:raw('complete')}),
    };
  };
  return {manage,start,file};
}
function all(db, sql) { return db.prepare(sql).all().map(v=>({...v})); }
function state(db) {
  const tables=['schema_migrations','collect_links','collect_entries','collect_multipart','collect_multipart_parts'];
  return Object.fromEntries(tables.map(name=>[name,all(db, 'SELECT * FROM '+name+' ORDER BY 1')]));
}

// One shared DB/KV chronology; only the code module changes between stages.
test('0034 legacy → cold bridge → release → cold bridge → release preserves data and resumes one in-flight intake', async t => {
  const {db,env,store,kvWrites} = fixture(t);
  await baseline(env);
  await seedOldFile(env);
  await readOrdinary(env);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version >= '0035'").get().n,0);
  assert.equal(store.get('config:d1-authority'),authority);

  const [candidateSchema,candidateCollector,candidateManager,candidateFile] = await Promise.all([
    release('functions/utils/schema.js'),release('functions/api/collect.js'),release('functions/api/manage/collect.js'),
    release('functions/file/[[path]].js'),
  ]);
  const upgrade = await candidateSchema.ensureSchema(env);
  assert.equal(upgrade.ok,true);
  assert.deepEqual(upgrade.applied,['0035_file_requests','0036_file_request_multipart','0037_file_request_telegram']);
  const provider = mockTelegram(t);
  const client = collectClient(env,candidateManager.onRequest,candidateCollector.onRequest);
  const secret = await client.start();
  const accepted = client.file(secret, crypto.randomUUID(), 'already-accepted.txt', 'one');
  const inflight = client.file(secret, crypto.randomUUID(), 'pending-review.txt', 'two');
  await check(accepted.init(),200); await check(accepted.part(),200); await check(accepted.finish(),201);
  const entry = db.prepare("SELECT id FROM collect_entries WHERE name='already-accepted.txt'").get().id;
  await check(client.manage({action:'accept',id:entry}),200);
  const key = 'collect-'+entry+'.bin';
  const row = db.prepare('SELECT * FROM files WHERE id=?').get(key);
  const metadata = rowToRecord(row).metadata;
  assert.deepEqual(metadata.collectTelegram,{botId:bot,chatId:chat});

  await check(inflight.init(),200); await check(inflight.part(),200);
  const knownBefore = state(db);
  const fileBefore = db.prepare('SELECT * FROM files WHERE id=?').get(key);
  const providerBefore = provider.calls.length;
  const beforeKvCount = kvWrites.length;
  const cold = await import('../functions/utils/schema.js?upgraded');
  assert.deepEqual(await cold.ensureSchema(env),{ok:true,applied:[]});
  // Test real middleware, not just private handlers. No write action should
  // reach the installed context.next under this deployment.
  const blocked = () => assert.fail('closed route reached handler');
  for (const [method,path] of [
    ['GET','/api/collect'],['GET','/collect.html'],['GET','/api/manage/collect'],['POST','/api/manage/collect'],
    ['POST','/upload'],['POST','/api/chunked-upload/abort'],['POST','/api/admin/d1-upgrade'],
    ['GET','/api/status'],['GET','/api/admin/db-status?apply=1'],
    ['GET','/api/manage/toggleLike/'+key],['GET','/api/manage/editName/'+key+'?newName=blocked'],
    ['GET','/api/manage/delete/'+key],['POST','/api/manage/trash'],
    ['COPY','/dav/already-accepted.txt'],['DELETE','/dav/already-accepted.txt'],
    ['POST','/api/v1/upload'],['DELETE','/api/v1/file/'+key],['POST','/mcp'],
  ]) {
    const response=await check(invokeEdge(env,path,blocked,{method}),503);
    assert.equal((await response.json()).code,'COMPAT_ROLLBACK_UNAVAILABLE');
  }
  const blockedRequest=inflight.raw('complete');
  await check(edge({request:blockedRequest,env,next:blocked}),503);

  const presentation = ['/file/', '/thumb/'];
  for (const path of presentation) {
    const handler = path==='/thumb/'? thumb : file;
    await check(invokeFile(handler,env,key,{method:'HEAD'},path),503);
    const response = await check(invokeFile(handler,env,key,{headers:{Range:'bytes=1-2'}},path),503);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
  }
  await check(invokeDav(env,'already-accepted.txt','GET'),503);
  const unknown = await check(webhook(env,{authenticated:false}),401);
  assert.match(await unknown.text(), /Invalid webhook secret/);
  await check(hookGet({request:request('/api/telegram/webhook'),env}),404);
  const ignored=await check(webhook(env,{name:'kvault-collect-fixture-1.bin'}),200);
  assert.deepEqual(await ignored.json(),{ok:true,ignored:'intake'});
  await check(webhook(env),503);

  const attended = await purgeTrashFile(env,'telegram',metadata);
  assert.equal(attended.reason,'rollback');
  assert.equal(attended.unconfirmed,1);
  assert.equal((await purgeTrashFile({...env,TG_BOT_TOKEN:'987654321:another_offline_fixture_token'},'telegram',metadata)).reason,'channel');
  assert.equal((await purgeTrashFile({...env,TG_CHAT_ID:'-1001111111111'},'telegram',metadata)).reason,'channel');
  assert.deepEqual(state(db),knownBefore);
  assert.deepEqual(db.prepare('SELECT * FROM files WHERE id=?').get(key),fileBefore);
  assert.equal(provider.calls.length,providerBefore);
  assert.equal(kvWrites.length,beforeKvCount);

  await readOrdinary(env);
  // A defensive low-level stale update cannot strip identity. No real HTTP
  // write is allowed on this bridge.
  const stale={...metadata,fileName:'wrong'};
  delete stale.collectTelegram;
  assert.equal((await putFileRecord(env,key,key,stale)).ok,false);
  const same={...metadata,liked:true};
  assert.equal((await putFileRecord(env,key,key,same)).ok,true);
  const latest=JSON.parse(db.prepare('SELECT storage_extra FROM files WHERE id=?').get(key).storage_extra);
  assert.deepEqual(latest.collectTelegram,metadata.collectTelegram);
  assert.deepEqual(latest.telegramChunks,metadata.telegramChunks);

  // Use the released candidate's real handler after the rollback freeze.
  const resumed=await check(inflight.init(),200);
  assert.deepEqual((await resumed.json()).uploadedParts,[1]);
  assert.equal(provider.sends,2);
  await check(inflight.finish(),201);
  const pendingEntry=db.prepare("SELECT id FROM collect_entries WHERE name='pending-review.txt'").get().id;
  await check(client.manage({action:'accept',id:pendingEntry}),200);
  const reader = candidateFile.onRequest;
  async function verifyBody(k,text) {
    const result=await check(reader({request:request('/file/'+k,{headers:{Range:'bytes=0-2'}}), env, params:{path:k}}),206);
    assert.equal(await result.text(),text);
  }
  await verifyBody(key,'one');
  await verifyBody('collect-'+pendingEntry+'.bin','two');
  assert.equal(provider.sends,2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM collect_entries WHERE state='accepted'").get().n,2);
  assert.equal(store.get('config:d1-authority'),authority);
});

test('bridge never falls back to KV if the D1 authority marker is not available', async t => {
  const {env}=fixture(t);
  const oldKV={async get(){return null;}};
  const missingMarker={...env,img_url:oldKV};
  const denied=await check(invokeEdge(missingMarker,'/file/legacy.txt',()=>assert.fail('read bypassed authority')),503);
  assert.equal((await denied.json()).code,'D1_UNAVAILABLE');
});

test('bridge accepted-key quarantine also refuses a previously stripped Telegram identity', async t => {
  const {env,db}=fixture(t);
  // Separate database, no reliance on module-global schemaReady from prior fixture.
  for (const file of (await import('./test-utils.mjs')).migrationFiles()) db.exec(readFileSync(file,'utf8'));
  db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,?,1)')
    .run(authority.databaseId,'{}');
  const key='collect-'+'0'.repeat(32)+'.bin';
  db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,storage_key,uploaded_at) VALUES(?,?,?,?,?,?,1)")
    .run(key,key,'telegram','stripped.txt',3,key);
  const noFetch=globalThis.fetch;
  try {
    globalThis.fetch=denyUnexpectedFetch;
    await check(invokeFile(file,env,key),503);
  } finally { globalThis.fetch=noFetch; }
});
