import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as upgrade } from '../functions/api/admin/d1-upgrade.js';
import { onRequest as collect } from '../functions/api/collect.js';
import { readCurrentD1Markers, readD1UpgradeIdentity, readD1Authority, isD1ConfiguredOrRecorded, recordD1Authority, beginD1Maintenance, endD1Maintenance } from '../functions/utils/d1-authority.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';
import { getRecordWithKey, putKvFileMetadata, putRecordIndex } from '../functions/utils/file-record.js';
import { prepareFileRecord } from '../functions/utils/metadata-d1.js';
import { d1UpgradeStatus } from '../functions/utils/d1-upgrade.js';
import { unusedKV } from './fixtures/deployment-binding-shapes.mjs';

const authorityKey = 'config:d1-authority';
const maintenanceKey = 'config:d1-migration';
const original = 'original-db';

function fixture(t, { blank = false } = {}) {
  const env = blank ? { _db: new DatabaseSync(':memory:') } : makeMigratedEnv();
  const native = env.DB || wrapAsD1(env._db);
  t.after(() => env._db.close());
  const records = new Map();
  const reads = [], queries = [];
  let outage = false, failedKey = null;
  const kv = unusedKV({
    async get(key, format) {
      reads.push(key);
      if (key === failedKey) throw new Error('simulated KV outage');
      const raw = records.get(key) ?? null;
      return format === 'json' ? JSON.parse(raw) : raw;
    },
  });
  const db = {
    prepare(sql) {
      queries.push(sql);
      if (outage) throw new Error('simulated D1 outage');
      return native.prepare(sql);
    },
    batch: native.batch,
  };
  const setAuthority = (id = original) => records.set(authorityKey, JSON.stringify({ databaseId: id }));
  const ready = (id = original, time = 1700000000000, state = '{}') => {
    env._db.prepare('INSERT OR REPLACE INTO deployment_d1_upgrade(singleton,database_id,ready_at,state) VALUES (1,?,?,?)')
      .run(id, time, state);
  };
  return { db, kv, records, reads, queries, sqlite: env._db, env: { DB: db, img_url: kv },
    setAuthority, ready, outage: value => { outage = value; }, failKey: key => { failedKey=key; } };
}

function request(env, path = '/file/local-cutover-fixture', method = 'GET', next = () => new Response('business handler reached')) {
  return onRequest({ request: new Request('https://example.test' + path, { method }), env, next });
}

async function assertBlocked(env, path, method) {
  let calls = 0;
  const response = await request(env, path, method, () => { calls++; return new Response('business handler reached'); });
  assert.equal(response.status, 503, path);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('retry-after'), '30');
  if (method === 'HEAD') {
    assert.equal(response.body,null);
    assert.match(response.headers.get('content-type'),/^application\/json/);
  } else assert.equal((await response.json()).code, 'D1_UNAVAILABLE');
  assert.equal(calls, 0);
}

test('dual-bound but not taken over cannot run normal business before, during or after pause', async t => {
  const f = fixture(t);
  for (const marker of [null, original, null]) {
    if (marker) f.records.set(maintenanceKey, marker); else f.records.delete(maintenanceKey);
    for (const [path, method] of [
      ['/file/local-cutover-fixture'], ['/thumb/local-cutover-fixture'], ['/s/fixture'],
      ['/api/share-info?s=fixture'], ['/api/status'], ['/%61pi/%73tatus'], ['/api/v1/files'],
      ['/api/manage/list'], ['/upload','POST'], ['/mcp','POST'], ['/dav/folder','PROPFIND'],
      ['/api/auth/not-a-recovery-handler'],
      ['/file/local-cutover-fixture','HEAD'], ['/thumb/local-cutover-fixture','HEAD'],
      ['/dav/folder','OPTIONS'], ['/mcp','OPTIONS'], ['/api/v1/files','OPTIONS'],
      ['/api/collect','OPTIONS'], ['/api/collect','HEAD'], ['/api/admin/db-status','OPTIONS'],

    ]) await assertBlocked(f.env, path, method);
  }
  assert.ok(f.reads.includes(authorityKey));
  assert.ok(f.reads.includes(maintenanceKey));
  assert.ok(f.reads.every(key => [authorityKey, maintenanceKey].includes(key)),
    'readiness must precede hotlink and other business KV reads');
  assert.deepEqual(f.queries, [], 'no authority means no business schema reads or writes');
  // Login, recovery and their static UI can still reach their existing handlers.
  for (const [path, method] of [
    ['/login.html'], ['/admin/settings/maintenance'], ['/api/auth/check?upload=1'],
    ['/api/auth/login','POST'], ['/api/auth/logout','POST'], ['/api/auth/passkey','POST'],
    ['/api/auth/sessions'], ['/api/manage/login'], ['/api/admin/db-status?counts=0'],
    ['/api/admin/db-status?check=consistency'], ['/api/admin/d1-upgrade','POST'],
  ]) assert.equal((await request(f.env, path, method)).status, 200, path);
});

test('pure KV is unavailable before, during and after maintenance without a D1 binding', async t => {
  const { kv, records, reads } = fixture(t);
  const env = { img_url: kv };
  for (const marker of [null, original, null]) {
    if (marker) records.set(maintenanceKey, marker); else records.delete(maintenanceKey);
    const response = await request(env);
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.equal(data.code, 'REQUIRED_BINDINGS_MISSING');
    assert.deepEqual(data.missingBindings, ['DB']);
  }
  assert.deepEqual(reads, [], 'do not read legacy metadata or maintenance markers on a missing binding');
});

test('D1-required mode blocks fallback even when neither marker is visible', async t => {
  const { db, kv } = fixture(t);
  await assertBlocked({ DB: db, img_url: kv, KVAULT_REQUIRE_D1: '1' });
});

test('no authority, malformed authority, absent/invalid ready and active upgrade never admit business', async t => {
  const f = fixture(t);
  f.ready();
  await assertBlocked(f.env);
  for (const value of [false, '', {}, {databaseId: ''}, {databaseId: 12}, {databaseId: ' '}]) {
    f.records.set(authorityKey, JSON.stringify(value));
    await assertBlocked(f.env);
  }
  f.setAuthority();
  for (const [time,state] of [[null,'{}'],[0,'{}'],[-1,'{}'],['invalid','{}'],[1700000000000,'{"active":true}'],[1700000000000,'invalid-json'],[1700000000000,'null'],[1700000000000,'[]']]) {
    f.ready(original,time,state);
    await assertBlocked(f.env);
  }
  f.ready();
  f.records.set(maintenanceKey, 'wrong-db');
  await assertBlocked(f.env);
  f.records.set(maintenanceKey, '');
  await assertBlocked(f.env);
  f.records.set(maintenanceKey, original);
  assert.equal((await request(f.env)).status,200);
});

test('wrong blank and initialized D1 are rejected without any schema write; original restore works', async t => {
  const originalDb = fixture(t);
  originalDb.setAuthority();
  originalDb.ready();
  const wrongBlank = fixture(t, {blank:true});
  const before = wrongBlank.sqlite.prepare('SELECT name FROM sqlite_master ORDER BY name').all();
  await assertBlocked({...originalDb.env, DB:wrongBlank.db});
  assert.deepEqual(wrongBlank.sqlite.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),before);
  assert.ok(wrongBlank.queries.length > 0);
  assert.ok(wrongBlank.queries.every(sql => /^SELECT\b/i.test(sql)));
  const wrong = fixture(t);
  wrong.ready('wrong-db');
  await assertBlocked({...originalDb.env, DB:wrong.db});
  assert.ok(wrong.queries.length > 0);
  assert.ok(wrong.queries.every(sql => /^SELECT\b/i.test(sql)));
  assert.equal((await request(originalDb.env)).status, 200);
});

test('warm isolate rechecks both markers and actual D1 identity, faults and stale authority cannot reopen KV', async t => {
  const f = fixture(t);
  f.setAuthority();
  f.ready();
  f.records.set(maintenanceKey, original);
  assert.equal((await request(f.env, '/api/manage/list')).status, 200);
  f.queries.length = f.reads.length = 0;
  assert.equal((await request(f.env, '/api/manage/list')).status, 200);
  assert.equal(f.queries.length,1, 'steady-state singleton read; no repeated schema migrations');
  assert.match(f.queries[0],/SELECT .*database_id.*ready_at.*deployment_d1_upgrade/is);
  assert.deepEqual(f.reads.sort(),[authorityKey,maintenanceKey].sort());
  f.outage(true);
  await assertBlocked(f.env);
  f.outage(false);
  assert.equal((await request(f.env)).status, 200);
  for (const key of [authorityKey,maintenanceKey]) {
    f.failKey(key);
    await assertBlocked(f.env);
    f.failKey(null);
    assert.equal((await request(f.env)).status, 200);
  }
  f.records.delete(authorityKey);
  await assertBlocked(f.env);
  f.records.delete(maintenanceKey);
  await assertBlocked(f.env);
  f.setAuthority('changed-db');
  await assertBlocked(f.env);
  f.setAuthority();
  f.records.set(maintenanceKey, 'changed-db');
  await assertBlocked(f.env);
  f.records.set(maintenanceKey, original);
  assert.equal((await request(f.env)).status, 200);
});

test('an admitted ordinary file operation keeps D1 routing after cache expiry and another request fails admission', async t => {
  const f = fixture(t);
  f.setAuthority(); f.ready(); f.records.set(maintenanceKey, original);
  const active = 'r2:ordinary-live.bin', old = 'r2:ordinary-legacy-only.bin';
  const live = { fileName:'current-d1.bin', fileSize:11, storageType:'r2', r2Key:'ordinary-live.bin', TimeStamp:1700000000000 };
  const legacy = { ...live, fileName:'old-kv.bin', r2Key:'ordinary-legacy-only.bin' };
  await prepareFileRecord(f.env, 'ordinary-live.bin', active, live).run();
  const legacyReads = [], legacyWrites = [];
  f.kv.getWithMetadata = async key => {
    legacyReads.push(key);
    return [active,old].includes(key) ? { value:'', metadata:legacy } : null;
  };
  f.kv.put = async key => { legacyWrites.push(key); };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  // Enter through the existing real root middleware; nested helpers (like
  // per-provider environment copies) retain the same KV binding reference.
  const response = await request(f.env, '/api/manage/list', 'GET', async () => {
    const env = { ...f.env };
    assert.equal((await getRecordWithKey(env, active, { fresh:true })).record?.metadata?.fileName, live.fileName);
    now += 11_000;
    f.records.delete(authorityKey); f.records.delete(maintenanceKey);
    assert.equal(await readD1Authority(env), null, 'availability marker really disappeared after the TTL');
    assert.equal(await isD1ConfiguredOrRecorded(env),false,'diagnostic remains about current recorded/configured authority, not the routing pin');
    const miss = await getRecordWithKey(env, old, { fresh:true });
    assert.equal(miss.record, null, 'an admitted D1 miss cannot revive old KV metadata');
    // An independent request arrives while this admitted operation is still
    // running. Admission must still revalidate; its failure clears the
    // marker cache, not the rule never to fall back for ordinary operations.
    await assertBlocked(f.env, '/api/manage/list');
    assert.equal((await d1UpgradeStatus(f.env)).phase,'binding_mismatch');
    assert.equal((await getRecordWithKey(env, active, { fresh:true })).record?.metadata?.fileName, live.fileName);
    f.outage(true);
    await assert.rejects(() => getRecordWithKey(env, old, { fresh:true }), { code:'D1_UNAVAILABLE' });
    assert.equal(await putKvFileMetadata(env, old, legacy),false);
    await assert.rejects(() => putRecordIndex(env, old, { metadata:legacy }), { code:'D1_UNAVAILABLE' });
    f.outage(false);
    assert.deepEqual(legacyReads, []);
    assert.deepEqual(legacyWrites, []);
    assert.equal(f.sqlite.prepare('SELECT 1 FROM files WHERE id=?').get('ordinary-legacy-only.bin'),undefined);
    return new Response('ordinary D1 routing preserved');
  });
  assert.equal(response.status,200);
  assert.equal(await response.text(),'ordinary D1 routing preserved');
  await assertBlocked(f.env, '/api/manage/list');
  f.setAuthority();
  assert.equal((await request(f.env, '/api/manage/list')).status,200);
});

test('reading an authority marker without operational admission does not change direct historical fixture routing', async t => {
  const f = fixture(t);
  const key = 'r2:historical-direct.bin';
  const metadata = { fileName:'historical-direct.bin', fileSize:1, storageType:'r2', r2Key:'historical-direct.bin' };
  const reads = [];
  f.kv.getWithMetadata = async value => { reads.push(value); return value===key ? { value:'', metadata } : null; };
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  // Reading a marker alone cannot mark a binding as admitted (the D1 ready
  // singleton is absent, and no ordinary route passed its operational gate).
  f.setAuthority(); assert.equal((await readD1Authority(f.env)).databaseId,original);
  await assertBlocked(f.env,'/api/manage/list');
  now += 11_000; f.records.delete(authorityKey);
  assert.equal(await readD1Authority(f.env),null);
  assert.equal((await getRecordWithKey(f.env,key,{fresh:true})).record?.metadata?.fileName,metadata.fileName);
  const legacy = { img_url:f.kv };
  assert.equal((await d1UpgradeStatus(legacy)).phase,'kv');
  assert.equal((await getRecordWithKey(legacy,key,{fresh:true})).record?.metadata?.fileName,metadata.fileName);
  assert.deepEqual(reads,[key,key]);
});

test('admin recovery with authority or maintenance marker cannot initialize wrong empty DB', async t => {
  for (const key of [authorityKey,maintenanceKey]) {
    const f = fixture(t,{blank:true});
    f.records.set(key,key===authorityKey?JSON.stringify({databaseId:original}):original);
    const env={...f.env,BASIC_USER:'admin',BASIC_PASS:'fixture-only'};
    const invoke = async (action, authorized) => {
      const req = new Request('https://example.test/api/admin/d1-upgrade', {
        method: action?'POST':'GET',
        headers: {'Content-Type':'application/json', ...(authorized?{Authorization:'Basic '+btoa('admin:fixture-only')}:{})},
        ...(action?{body:JSON.stringify({action})}:{}),
      });
      const ctx={request:req,env};
      return onRequest({...ctx,next:()=>admin({...ctx,next:()=>upgrade(ctx)})});
    };
    assert.equal((await invoke(null,false)).status,401);
    for (const action of [null,'start','continue']) {
      const response=await invoke(action,true);
      assert.equal(response.status,200);
      assert.equal((await response.json()).phase,'binding_mismatch');
    }
    assert.deepEqual(f.sqlite.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),[]);
    assert.ok(f.queries.every(sql=>/^SELECT\b/i.test(sql)));
  }
});

test('already active/ready D1 with both markers invisible cannot be adopted by recovery', async t => {
  const f=fixture(t);
  const env={...f.env, BASIC_USER:'admin', BASIC_PASS:'fixture-only'};
  async function invoke(action) {
    const request=new Request('https://example.test/api/admin/d1-upgrade',{
      method:action?'POST':'GET',headers:{Authorization:'Basic '+btoa('admin:fixture-only'),'Content-Type':'application/json'},
      ...(action?{body:JSON.stringify({action})}:{}),
    });
    const ctx={request,env};
    const res=await onRequest({...ctx,next:()=>admin({...ctx,next:()=>upgrade(ctx)})});
    assert.equal(res.status,200);
    return res.json();
  }
  for (const [ready,state] of [[null,'{"active":true}'],[1700000000000,'{}']]) {
    f.ready(original,ready,state);
    const before=f.sqlite.prepare('SELECT * FROM deployment_d1_upgrade').get();
    for(const action of [null,'start','continue','cleanup']) assert.equal((await invoke(action)).phase,'binding_mismatch');
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM deployment_d1_upgrade').get(),before);
    assert.ok(f.queries.every(sql=>/^SELECT\b/i.test(sql)));
    assert.equal(f.records.size,0);
  }
  // Idle/paused has not taken over and cannot run business, but may be repaired.
  f.ready(original,null,'{"active":false}');
  assert.equal((await invoke(null)).phase,'idle');
  await assertBlocked(f.env);
  f.setAuthority(); // contradicts an unready or active DB
  for (const [ready,state] of [[null,'{}'],[-1,'{}'],[1700000000000,'{"active":true}']]) {
    f.ready(original,ready,state);
    assert.equal((await invoke(null)).phase,'unavailable');
  }
});

test('collect GET/POST authenticate shape before its own authority guard, never access business data unready',async t=>{
  const f=fixture(t);
  async function route(method,authorized=false) {
    const request=new Request('https://example.test/api/collect',{
      method,headers:authorized?{Authorization:'Collect '+'a'.repeat(64)}:{},
    });
    const context={request,env:f.env};
    return onRequest({...context,next:()=>collect(context)});
  }
  assert.equal((await route('GET')).status,404);
  assert.equal((await route('POST')).status,404);
  assert.deepEqual(f.reads,[]);
  for (const method of ['GET','POST']) {
    const response=await route(method,true);
    assert.equal(response.status,503);
    assert.match(response.headers.get('cache-control'),/no-store/);
  }
  assert.ok(f.reads.length && f.reads.every(key=>[authorityKey,maintenanceKey].includes(key)));
  assert.deepEqual(f.queries,[], 'no token lookup or storage access before confirmed authority');
  f.setAuthority();f.ready();
  assert.equal((await route('GET',true)).status,404,'ready permits the real link lookup');
  const preflight=await route('OPTIONS');
  assert.equal(preflight.status,405,'collect remains same-origin and does not add a preflight capability');
});

test('read-only marker and identity interfaces reject ambiguous undefined, false and malformed rows',async t=>{
  const f=fixture(t);
  f.setAuthority();f.ready();
  for (const key of [authorityKey,maintenanceKey]) {
    for (const bad of [undefined,false,0,[]]) {
      const env={...f.env,img_url:{...f.kv,get:async(name,format)=>name===key?bad:f.kv.get(name,format)}};
      await assert.rejects(readCurrentD1Markers(env),{code:'D1_UNAVAILABLE'});
      await assertBlocked(env);
    }
  }
  for(const row of [undefined,false,[],{}, {database_id:original,ready_at:1700000000000}]){
    let queries=0;
    const env={...f.env,DB:{...f.db,prepare(sql){
      queries++;
      assert.match(sql,/SELECT database_id, ready_at/);
      return {first:async()=>row};
    }}};
    await assert.rejects(readD1UpgradeIdentity(env),{code:'D1_UNAVAILABLE'});
    await assertBlocked(env);
    assert.equal(queries,2,'malformed results never trigger a schema existence fallback or writes');
  }
  const markers=await readCurrentD1Markers(f.env);
  assert.deepEqual(markers,{authority:{databaseId:original},maintenance:null});
  assert.equal((await request(f.env)).status,200);
});


test('read-only marker bindings permit verified no-ops but cannot perform required writes', async t => {
  const f = fixture(t);
  f.setAuthority(); f.ready();
  f.records.set(maintenanceKey, original);
  const env = { DB: f.db, img_url: { get: f.kv.get } };
  const events = [];
  t.mock.method(console, 'warn', value => events.push(JSON.parse(value)));
  // No writer interface is needed to confirm an already recorded authority
  // or begin an already-owned maintenance phase.
  await recordD1Authority(env, original);
  await beginD1Maintenance(env, original);
  assert.equal(f.records.get(maintenanceKey), original);
  f.records.delete(authorityKey);
  await assert.rejects(recordD1Authority(env, original), { code: 'D1_UNAVAILABLE' });
  assert.equal(f.records.has(authorityKey), false);
  await endD1Maintenance(env, 'other-db');
  assert.deepEqual(events, []);
  await endD1Maintenance(env, original);
  assert.deepEqual(events, [{ event: 'migration_failure', scope: 'maintenance_cleanup' }]);
  assert.equal(f.records.get(maintenanceKey), original);
  f.records.delete(maintenanceKey);
  await assert.rejects(beginD1Maintenance(env, original), { code: 'D1_UNAVAILABLE' });
  assert.equal(f.records.has(maintenanceKey), false);
});
