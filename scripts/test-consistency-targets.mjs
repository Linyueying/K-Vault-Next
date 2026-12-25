import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as router } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as handler } from '../functions/api/admin/db-status.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';
import { unusedKV, unusedD1 } from './fixtures/deployment-binding-shapes.mjs';

const auth = 'Basic ' + btoa('fixture-admin:fixture-only');
const age = Date.now() - 4 * 86400_000;
const b = 'https://fixture.test/api/admin/db-status';
const file = id => ({ target: 'file', fileId: id, scope: 'records' });
const folder = (folderPath, after) => ({ target: 'folder', folderPath, scope: 'records', ...(after ? { after } : {}) });
const positive = {etag: 'synthetic', version: 'synthetic'};

function setup(t, authority = 'fixture-db') {
  const {_db} = makeMigratedEnv();
  t.after(() => _db.close());
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run('fixture-db', age);
  const insert = _db.prepare(`INSERT INTO files
    (id,kv_key,folder_path,file_name,storage,storage_key,file_size,uploaded_at,updated_at,is_folder,purge_started,trashed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const probes = [];
  const queries = [];
  const objects = new Map();
  const DB = wrapAsD1(_db);
  function DBTracked() {
    return unusedD1({
      prepare(sql) {
        assert.match(sql, /^SELECT\b/i);
        const stmt = DB.prepare(sql);
        return { ...stmt,
          bind(...values) {
            queries.push({sql, values});
            return stmt.bind(...values);
          },
        };
      },
    });
  }
  const env = { BASIC_USER:'fixture-admin', BASIC_PASS:'fixture-only', DB:DBTracked(),
    img_url:unusedKV({
      async get(key) { return key === 'config:d1-authority' && authority ? {databaseId:authority} : null; },
      put() { assert.fail('diagnostics must not write KV'); },
      delete() { assert.fail('diagnostics must not delete KV'); },
    }),
    R2_BUCKET:{
      async head(key) {
        probes.push(key);
        const result = objects.get(key);
        if (typeof result === 'function') return result();
        return result ?? null;
      },
      list() { assert.fail('targeted diagnostics must not list the R2 bucket'); },
      put() { assert.fail('diagnostics must not write R2'); },
      delete() { assert.fail('diagnostics must not delete R2'); },
    },
  };
  function put(id, {kvKey=null, path=null, key='object-'+id, storage='r2',
    size=1, time=age, update=age, folder=false, purge=0, trashedAt=null} = {}) {
    if (folder) { storage='folder'; key=null; }
    return Number(insert.run(id,kvKey,path,'private-fixture-name.txt',storage,key,size,time,update,+folder,purge,trashedAt).lastInsertRowid);
  }
  function request(params, authorization = auth, origin, method = 'GET') {
    const search = typeof params === 'string' ? params : new URLSearchParams({check:'consistency',...params}).toString();
    const req = new Request(b+'?'+search, {method,headers:{
      ...(authorization ? {Authorization: authorization} : {}),
      ...(origin ? {Origin:origin} : {}),
    }});
    const ctx = {request:req,env};
    return router({...ctx,next:()=>admin({...ctx,next:()=>handler(ctx)})});
  }
  return {db:_db,env,probes,queries,objects,put,request,readOnly(){_db.exec('PRAGMA query_only=ON');}};
}

async function result(response) {
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.equal(response.headers.get('cdn-cache-control'),'no-store');
  assert.equal(response.headers.get('cloudflare-cdn-cache-control'),'no-store');
  const raw=await response.text();
  assert.doesNotMatch(raw,/object-|fixture-only|candidate-SECRET|token-fixture/);
  return JSON.parse(raw);
}

test('file target is an authenticated exact primary-key probe, never name or storage-key matching', async t => {
  const f=setup(t);
  f.put('记录/fixture',{path:'a',kvKey:'r2:别名',key:'candidate-SECRET'});
  f.put('别名',{path:'elsewhere',key:'not-selected'});
  f.objects.set('candidate-SECRET',positive);
  f.readOnly();
  const value=await result(await f.request(file('记录/fixture')));
  assert.equal(value.target,'file');
  assert.equal(value.status,'no_issues_found');
  assert.equal(value.checks.length,1);
  assert.deepEqual(value.checks[0],{scope:'records',coverage:'complete',scanned:1,verified:1,notChecked:0,
    skipReasons:{},findings:{},examples:[],next:null,sampled:0,problemFiles:[],reviewFiles:[]});
  const absent=await result(await f.request(file('r2:别名')));
  assert.equal(absent.status,'empty');
  assert.equal(absent.checks[0].reason,'file_not_found');
  assert.equal(absent.checks[0].scanned,0);
  assert.deepEqual(f.probes,['candidate-SECRET']);
});

test('folder pages use bounded index seeks for exact path, slash-delimited descendants and timestamp ties', async t => {
  const f=setup(t);
  f.put('folder:项目',{path:'项目',folder:true});
  const allowed=[];
  for(let i=0;i<32;i++){
    const path=['项目','项目/one','项目/one/child','项目/two'][i%4];
    const key='key-'+i;
    f.put('rec-'+i,{path,key,time:age-(i%3)});
    f.objects.set(key,positive);
    allowed.push(key);
  }
  f.put('folder:项目/one',{path:'项目/one',folder:true});
  f.put('in-trash',{path:'项目/one',key:'old-trash',trashedAt:age});
  for (const path of ['项目!','项目其他','项目-zero','其他/项目']) {
    f.put('unrelated-'+path,{path,key:'off-target-'+path});
  }
  f.readOnly();
  let after;
  let more=0;
  let checked=0;
  do {
    const report=await result(await f.request(folder('项目',after)));
    assert.equal(report.target,'folder');
    assert.equal(report.checks.length,1);
    const page=report.checks[0];
    assert.equal(page.scanned,page.verified);
    assert.ok(page.scanned<=12);
    assert.equal(page.notChecked,0);
    assert.deepEqual(page.findings,{});
    assert.equal(report.status,page.next?'partially_checked':'no_issues_found');
    checked+=page.verified;
    after=page.next;
    if(after) assert.match(after,/^[1-9]\d*$/);
    assert.ok(++more<=4);
  } while(after);
  assert.equal(checked,32);
  assert.deepEqual([...f.probes].sort(),allowed.sort(),'same-time rows and descendants are each probed once');
  const pages=f.queries.filter(({sql})=>sql.includes('INDEXED BY idx_files_folder_time'));
  assert.ok(pages.length>3);
  for(const {sql,values} of pages){
    const details=f.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...values).map(row=>row.detail).join(';');
    assert.match(details,/SEARCH files USING INDEX idx_files_folder_time/);
    assert.doesNotMatch(details,/SCAN files|USE TEMP B-TREE/);
    assert.ok(values.at(-1)<=13);
  }
});

test('empty, foreign and stale targets cannot present a green result or probe unrelated objects', async t => {
  const f=setup(t);
  f.put('folder:Empty',{path:'Empty',folder:true});
  f.put('trashed',{path:'Empty',key:'old-trash',trashedAt:age});
  const other=f.put('outside',{path:'Outside'});
  f.readOnly();
  const reports=await Promise.all([
    f.request(folder('Empty')).then(result),
    f.request(folder('NoSuch')).then(result),
    f.request(folder('Empty',String(other))).then(result),
    f.request(folder('Empty','99999')).then(result),
    f.request(file('folder:Empty')).then(result),
    f.request(file('trashed')).then(result),
  ]);
  assert.deepEqual(reports.map(v=>[v.status,v.checks[0].reason,v.checks[0].verified]),[
    ['empty','folder_empty',0],['empty','folder_not_found',0],['not_checked','stale_cursor',0],
    ['not_checked','stale_cursor',0],['empty','file_not_found',0],['empty','file_not_found',0],
  ]);
  assert.deepEqual(f.probes,[]);
});

test('ambiguous or invalid targets and anonymous, unconfigured, cross-origin or write requests do not query or probe', async t => {
  const f=setup(t);
  f.readOnly();
  for(const query of [
    'target=file&fileId=x&fileId=y', 'target=file&fileId=x&folderPath=a', 'target=file&fileId=x&after=',
    'target=file&fileId=x&scope=objects', 'target=folder&folderPath=', 'target=folder&folderPath=%2F',
    'target=folder&folderPath=a%2F..%2Fb', 'target=folder&folderPath=a%2F%2Fb',
    'target=folder&folderPath=a&after=9007199254740992',
    'target=folder&folderPath=a&after=0','target=file&fileId=%00','target=file&fileId=%20b',
    'target=file&fileId='+encodeURIComponent('中'.repeat(350)),
    'target=all', 'fileId=withoutTarget',
  ]) assert.equal((await f.request('check=consistency&'+query)).status,400,query);
  assert.equal((await f.request(file('a'),null)).status,401);
  assert.equal((await f.request(file('a'),auth,'https://other.test')).status,403);
  assert.equal((await f.request(file('a'),auth,undefined,'POST')).status,405);
  assert.equal((await f.request('check=unknown&target=file&fileId=a')).status,400);
  assert.equal((await f.request('apply=1&target=file&fileId=a',auth,undefined,'POST')).status,400);
  f.env.BASIC_PASS='';
  assert.equal((await f.request(file('a'))).status,503);
  assert.deepEqual(f.queries,[]);
  assert.deepEqual(f.probes,[]);
});

test('targeted recent positive is usable, recent absence and unsupported/unavailable providers are not findings', async t => {
  const f=setup(t);
  f.put('recent-present',{path:'one',update:Date.now()});
  f.put('recent-absent',{path:'two',update:Date.now()});
  f.put('unsupported',{path:'three',storage:'github'});
  f.put('unavailable',{path:'four'});
  f.put('not-configured',{path:'five'});
  f.put('purging',{path:'six',purge:1});
  f.objects.set('object-recent-present',positive);
  f.objects.set('object-unavailable',()=>{throw new Error('token-fixture');});
  f.readOnly();
  const values={};
  for(const item of ['recent-present','recent-absent','unsupported','unavailable','purging']){
    values[item]=await result(await f.request(file(item)));
  }
  delete f.env.R2_BUCKET;
  values['not-configured']=await result(await f.request(file('not-configured')));
  assert.equal(values['recent-present'].checks[0].verified,1);
  assert.equal(values['recent-present'].status,'no_issues_found');
  assert.deepEqual(values['recent-absent'].checks[0].skipReasons,{recent_record:1});
  assert.deepEqual(values.unsupported.checks[0].skipReasons,{provider_unsupported:1});
  assert.deepEqual(values.unavailable.checks[0].skipReasons,{provider_request_unverified:1});
  assert.deepEqual(values['not-configured'].checks[0].skipReasons,{provider_not_configured:1});
  assert.deepEqual(values.purging.checks[0].skipReasons,{purge_in_progress:1});
  for(const value of Object.values(values).slice(1)){
    const [report]=value.checks;
    assert.equal(value.status,'not_checked');
    assert.equal(report.verified,0);
    assert.equal(report.notChecked,1);
    assert.deepEqual(report.findings,{});
  }
  assert.deepEqual(f.probes,['object-recent-present','object-recent-absent','object-unavailable']);
});

test('only confirmed absence with an unchanged index becomes a missing-object finding', async t => {
  const f=setup(t);
  for(const id of ['absent','moved','changed-positive']) f.put(id,{kvKey:'r2:'+id});
  f.objects.set('object-moved',()=>{
    f.db.prepare('UPDATE files SET folder_path=? WHERE id=?').run('Moved','moved');
    return null;
  });
  f.objects.set('object-changed-positive',()=>{
    f.db.prepare('UPDATE files SET updated_at=? WHERE id=?').run(Date.now(),'changed-positive');
    return positive;
  });
  const abs=await result(await f.request(file('absent')));
  assert.equal(abs.status,'issues_found');
  assert.deepEqual(abs.checks[0].findings,{indexed_r2_object_missing:1});
  assert.equal(abs.checks[0].verified,1);
  for(const id of ['moved','changed-positive']){
    const changed=await result(await f.request(file(id)));
    assert.equal(changed.status,'not_checked');
    assert.deepEqual(changed.checks[0].findings,{});
    assert.deepEqual(changed.checks[0].skipReasons,{record_changed:1});
  }
});

test('when the shared page budget aborts, subsequent file probes do not call the provider', async t => {
  const f=setup(t);
  for(let i=0;i<4;i++) f.put('budget-rec-'+i,{path:'Budget'});
  f.readOnly();
  const stop=new AbortController();
  const timeout=AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',ms=>ms===8000 ? stop.signal : timeout(ms));
  f.objects.set('object-budget-rec-0',()=>{
    queueMicrotask(()=>stop.abort(new DOMException('fixture timeout','TimeoutError')));
    return new Promise(()=>{});
  });
  const value=await result(await f.request(folder('Budget')));
  assert.equal(value.status,'not_checked');
  assert.equal(value.checks[0].verified,0);
  assert.deepEqual(value.checks[0].skipReasons,{probe_aborted:4});
  assert.deepEqual(f.probes,['object-budget-rec-0']);
});

test('the legacy request and numeric scope page still work and report explicit counts', async t => {
  const f=setup(t);
  f.put('one',{key:'one'});
  f.put('two',{key:'two',update:Date.now()});
  f.objects.set('one',positive);
  f.env.R2_BUCKET.list=async ()=>({objects:[],truncated:false});
  f.env.img_url.getWithMetadata=async ()=>({value:null});
  f.readOnly();
  const broad=await result(await f.request('check=consistency'));
  assert.equal(broad.target,'sample');
  assert.equal(broad.status,'partially_checked');
  assert.deepEqual(broad.checks.map(item=>item.scope),['records','sessions','parts','objects']);
  assert.deepEqual(broad.checks[0].skipReasons,{recent_record:1});
  const page=await result(await f.request('check=consistency&scope=records&after=1'));
  assert.equal(page.status,'not_checked');
  assert.equal(page.checks[0].scanned,1);
  assert.equal(page.checks[0].verified,0);
  assert.deepEqual(f.probes,['one']);
});
