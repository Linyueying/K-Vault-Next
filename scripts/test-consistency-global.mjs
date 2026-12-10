import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as router } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as handler } from '../functions/api/admin/db-status.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';

const age = Date.now() - 4 * 86400_000;
const endpoint = 'https://global-consistency.test/api/admin/db-status';
const start = 'check=consistency&target=global&scope=records';
const basic = 'Basic ' + btoa('fixture-admin:fixture-global-only');
const found = {size:1,etag:'fixture',version:'fixture'};
const continueFrom = (after,through) => start+'&after='+after+'&through='+through;

function fixture(t, authority = 'fixture-db') {
  const {_db} = makeMigratedEnv();
  t.after(() => _db.close());
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run('fixture-db',age);
  const put = _db.prepare(`INSERT INTO files(id,folder_path,file_name,storage,storage_key,file_size,
    uploaded_at,updated_at,is_folder,trashed_at,purge_started) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const queries = [], seen = [], kvReads = [], objects = new Map(), writes = [];
  const native = wrapAsD1(_db);
  const mutate = (...args) => { writes.push(args); assert.fail('Diagnostic must not write'); };
  const env = {
    BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-global-only',
    DB:{
      prepare(sql) {
        queries.push([sql]);
        assert.match(sql,/^SELECT\b/i);
        const stmt=native.prepare(sql);
        return {...stmt,bind(...params){queries.push([sql,params]);return stmt.bind(...params);}};
      },
      batch:mutate, exec:mutate,
    },
    img_url:{
      async get(key){kvReads.push(key);return key==='config:d1-authority'&&authority?{databaseId:authority}:null;},
      async getWithMetadata(){assert.fail('Global record check must not inspect KV file objects');},
      list(){assert.fail('Global record check must not list KV');},put:mutate,delete:mutate,
    },
    R2_BUCKET:{
      async head(key){
        seen.push(key);
        const expected=objects.get(key);
        return typeof expected==='function'?expected():expected ?? null;
      },
      get(){assert.fail('Global record check must not retrieve file bodies');},
      list(){assert.fail('Global record check must not list object inventories');},
      put:mutate,delete:mutate,
    },
  };
  function insert(id, opts = {}) {
    const {folder=false,deleted=false,tombstone=false,storage='r2',time=age}=opts;
    const key=opts.key ?? 'private-object-'+id;
    const num=Number(put.run(id,opts.path ?? 'private-folder','private-name.txt',folder?'folder':storage,folder?null:key,
      1,time,time,+folder,deleted||tombstone?age:null,tombstone?2:0).lastInsertRowid);
    if (opts.present) objects.set(key,found);
    return num;
  }
  function call(query = start,{authorization=basic,origin,method='GET',signal} = {}) {
    const request = new Request(endpoint+'?'+query,{method,signal,headers:{
      ...(authorization?{Authorization:authorization}:{}), ...(origin?{Origin:origin}:{}),
    }});
    const base={request,env};
    return router({...base,next:()=>admin({...base,next:()=>handler(base)})});
  }
  return {_db,env,insert,call,seen,queries,kvReads,objects,writes,readOnly(){_db.exec('PRAGMA query_only=ON');}};
}

async function output(response) {
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.equal(response.headers.get('cdn-cache-control'),'no-store');
  const text=await response.text();
  assert.doesNotMatch(text,/private-object|fixture-global-only|private-provider-text/);
  const report=JSON.parse(text);
  assert.equal(report.target,'global');
  assert.ok(Number.isSafeInteger(report.through) && report.through>=0);
  assert.equal(report.checks.length,1);
  const [check]=report.checks;
  assert.equal(check.scope,'records');
  assert.equal(check.scanned,check.verified+check.notChecked);
  return report;
}

test('raw row pages stay bounded across inactive entries, deleted cursors and higher appends', async t => {
  const f=fixture(t);
  for(let i=1;i<=12;i++){
    if(i%3===0) f.insert(`inactive-${i}`,{folder:true});
    else f.insert(`inactive-${i}`,i%3===1?{deleted:true,present:true}:{tombstone:true,present:true});
  }
  for(let i=13;i<=33;i++) f.insert(`active-${i}`,{present:true});
  const first=await output(await f.call());
  const [page]=first.checks;
  assert.deepEqual([first.through,page.next,page.scanned,page.notChecked,first.status],[33,'12',0,0,'not_checked']);
  assert.deepEqual(f.seen,[]);
  // Deleting the previous cursor or an unvisited row cannot block keyset
  // pagination. A new higher row belongs to a later start.
  f._db.prepare('DELETE FROM files WHERE rowid IN (12,21)').run();
  f.insert('late',{present:true});
  f._db.prepare('DELETE FROM files WHERE rowid=33').run();
  f.readOnly();
  const seen=[];
  let next=page.next;
  let pages=1;
  while(next){
    const after=next;
    const report=await output(await f.call(continueFrom(after,first.through)));
    assert.equal(report.through,first.through);
    const [check]=report.checks;
    seen.push(check.verified);
    next=check.next;
    if(next) assert.ok(Number(next)>Number(after)&&Number(next)<first.through);
    assert.ok(++pages<=4);
  }
  assert.equal(seen.reduce((sum,n)=>sum+n,0),19);
  assert.deepEqual(f.seen,Array.from({length:20},(_,i)=>i+13).filter(i=>i!==21).map(i=>'private-object-active-'+i));
  const high=f.queries.filter(([sql])=>sql.includes('ORDER BY rowid DESC'));
  assert.equal(high.length,1,'continuations must not take a new watermark');
  const pageReads=f.queries.filter(([sql,params])=>params&&sql.includes('rowid <='));
  assert.equal(pageReads.length,3);
  for(const [sql,params] of pageReads) {
    assert.equal(params[1],33);
    assert.equal(params[2],13);
    const plan=f._db.prepare('EXPLAIN QUERY PLAN '+sql).all(...params).map(row=>row.detail).join(';');
    assert.match(plan,/SEARCH files USING INTEGER PRIMARY KEY/);
    assert.doesNotMatch(plan,/SCAN files|TEMP B-TREE/);
  }
  assert.deepEqual(f.writes,[]);
  const restarted=await output(await f.call());
  assert.equal(restarted.through,34);
});

test('empty and unavailable scopes preserve a numeric watermark without claims of verified coverage', async t => {
  const empty=fixture(t);
  empty.readOnly();
  const nothing=await output(await empty.call());
  assert.deepEqual([nothing.through,nothing.status,nothing.checks[0].scanned,nothing.checks[0].next],[0,'empty',0,null]);
  assert.equal(empty.queries.some(([sql])=>sql.includes('rowid <=')),false,'zero watermark needs no scan');
  const wrong=fixture(t,'different-db');
  wrong.insert('not-authoritative',{present:true});
  wrong.readOnly();
  const unavailable=await output(await wrong.call());
  assert.equal(unavailable.through,0);
  assert.equal(unavailable.status,'not_checked');
  assert.equal(unavailable.checks[0].reason,'d1_binding_mismatch');
  const later=await output(await wrong.call(continueFrom(1,7)));
  assert.equal(later.through,7);
  assert.equal(later.checks[0].verified,0);
  assert.equal(wrong.queries.some(([sql])=>/FROM files\b/.test(sql)),false);
  assert.deepEqual(wrong.seen,[]);
});

test('canonical cursor pair is enforced; unsafe numeric requests and denied clients do not scan', async t => {
  const f=fixture(t);
  f.insert('candidate',{present:true});
  f.readOnly();
  const invalid=[
    [start+'&after=1'],[start+'&through=5'],[start+'&after=01&through=5'],
    [continueFrom(1,1)],[continueFrom(9,5)],[continueFrom(0,3)],[continueFrom(1,0)],
    [continueFrom(1,'9007199254740992')],[continueFrom(1,5)+'&through=6'],
    ['check=consistency&target=global'],[start+'&scope=objects'],[start+'&fileId=candidate'],
    ['check=consistency&scope=records&through=7'],['apply=1&through=7',{method:'POST'}],
  ];
  for(const [query,options] of invalid) assert.equal((await f.call(query,options)).status,400,query);
  assert.equal((await f.call(start,{authorization:null})).status,401);
  assert.equal((await f.call(start,{origin:'https://unrelated.test'})).status,403);
  f.env.BASIC_PASS='';
  assert.equal((await f.call()).status,503);
  assert.deepEqual(f.queries,[]);
  assert.deepEqual(f.seen,[]);
  assert.deepEqual(f.writes,[]);
});

test('unsupported providers and recent absence stay unverified; stable absence alone becomes a finding', async t => {
  const f=fixture(t);
  f.insert('present',{present:true});
  f.insert('missing');
  f.insert('recent',{time:Date.now()});
  f.insert('unsupported',{storage:'github'});
  f.insert('provider-error');
  f.objects.set('private-object-provider-error',()=>{throw new Error('private-provider-text');});
  f.readOnly();
  const report=await output(await f.call());
  const [check]=report.checks;
  assert.equal(report.status,'issues_found');
  assert.deepEqual(check.findings,{indexed_r2_object_missing:1});
  assert.deepEqual(check.skipReasons,{recent_record:1,provider_unsupported:1,provider_request_unverified:1});
  assert.deepEqual([check.scanned,check.verified,check.notChecked],[5,2,3]);
  assert.equal(check.next,null);
  assert.equal(check.examples.length,1);
  assert.match(check.examples[0].locator,/^[a-f\d]{16}$/);
  assert.deepEqual(check.problemFiles,[{locator:check.examples[0].locator,name:'private-name.txt',folderPath:'private-folder',kinds:['indexed_r2_object_missing']}]);
});

test('a moved index does not turn upstream metadata into a stale finding', async t => {
  const f=fixture(t);
  f.insert('moves-between-reads');
  f.objects.set('private-object-moves-between-reads',()=>{
    f._db.prepare('UPDATE files SET storage_key=? WHERE id=?').run('new-location','moves-between-reads');
    return null;
  });
  const report=await output(await f.call());
  assert.equal(report.status,'not_checked');
  assert.deepEqual(report.checks[0].skipReasons,{record_changed:1});
  assert.deepEqual(report.checks[0].findings,{});
  assert.equal(report.checks[0].verified,0);
});

test('cancelled requests do not start a scan or additional provider lookups', async t => {
  const f=fixture(t);
  for(let i=0;i<4;i++) f.insert('candidate-'+i,{present:true});
  f.readOnly();
  const before=new AbortController();
  before.abort();
  const early=await output(await f.call(start,{signal:before.signal}));
  assert.equal(early.through,0);
  assert.equal(early.checks[0].reason,'probe_aborted');
  assert.deepEqual(f.queries,[]);
  const mid=new AbortController();
  f.objects.set('private-object-candidate-0',()=>{
    queueMicrotask(()=>mid.abort());
    return new Promise(()=>{});
  });
  const during=await output(await f.call(start,{signal:mid.signal}));
  assert.equal(during.through,4);
  assert.deepEqual(during.checks[0].skipReasons,{probe_aborted:4});
  assert.deepEqual(during.checks[0].findings,{});
  assert.deepEqual(f.seen,['private-object-candidate-0']);
  assert.deepEqual(f.writes,[]);
});
