import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { MIGRATIONS, ensureSchema, schemaStatus } from '../functions/utils/schema.js';
import { onRequest as root } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as dbStatus } from '../functions/api/admin/db-status.js';
import { onRequestGet as airdropStatus } from '../functions/api/airdrop/status.js';
import { migrationFiles, wrapAsD1 } from './test-utils.mjs';

const ids = ['0011_airdrop_files','0012_airdrop_stats_detail'];
const additions = ids.map(id => MIGRATIONS.find(m => m.id === id).statements);
const columns = [
  ['files_json','file_count','total_size'],
  ['sender_ip','receiver_ip','file_count','total_size','completed_at'],
];
const tables = ['airdrop_sessions','airdrop_stats'];
const origin='https://fixture.invalid';
function fixture(t,{session=[],stats=[],recorded=false}={}) {
  // Actual historical SQL, with just these two multi-ALTER versions partly
  // applied. All unrelated versions/tables are complete and already recorded.
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const file of migrationFiles()) {
    if(!ids.includes(basename(file,'.sql'))) db.exec(readFileSync(file,'utf8'));
  }
  for(const [i,selection] of [session,stats].entries()) {
    for(const column of selection) db.exec(additions[i][columns[i].indexOf(column)]);
  }
  db.exec('CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,applied_at INTEGER)');
  for(const [i,m] of MIGRATIONS.entries()) {
    if(recorded||!ids.includes(m.id))db.prepare('INSERT INTO schema_migrations VALUES(?,?)').run(m.id,7000+i);
  }
  db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'airdrop-migration-fixture','{}',1700000000000)").run();
  db.prepare("INSERT INTO airdrop_sessions(code,status,sender_token,file_name,file_size,created_at,expires_at) VALUES('fixture-room','waiting','fixture-sender','legacy.bin',17,1700000000001,1900000000000)").run();
  db.prepare("INSERT INTO airdrop_stats(code,role,file_name,file_size,outcome,created_at) VALUES('fixture-room','sender','legacy.bin',17,'completed',1700000000001)").run();
  // Existing partial-column values must survive; missing values are not
  // reconstructed or guessed and get the original declared null/0 defaults.
  const savedValues=[{files_json:'[{"name":"fictional.bin","size":17}]',file_count:1,total_size:17},
    {sender_ip:'192.0.2.10',receiver_ip:'192.0.2.11',file_count:1,total_size:17,completed_at:1700000000088}];
  for(const [i,selection] of [session,stats].entries()){
    for(const column of selection)db.prepare('UPDATE '+tables[i]+' SET '+column+'=?').run(savedValues[i][column]);
  }
  const getRows=()=>tables.map(table=>db.prepare('SELECT * FROM '+table).get());
  const oldRows=getRows();
  const kv = new Map([['config:d1-authority',JSON.stringify({databaseId:'airdrop-migration-fixture'})]]);
  const env={DB:wrapAsD1(db),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture',
    img_url:{
      async get(key,type){const value=kv.get(key)??null;return value!==null&&(type==='json'||type?.type==='json')?JSON.parse(value):value;},
      async getWithMetadata(key){return {value:kv.get(key)??null,metadata:null};},
      async put(key,value){kv.set(key,value);},async delete(key){kv.delete(key);},
      async list(){return {keys:[],list_complete:true};},
    }};
  const markers=()=>Object.fromEntries(db.prepare("SELECT version,applied_at FROM schema_migrations WHERE version IN (?,?)").all(...ids).map(r=>[r.version,r.applied_at]));
  const initialMarkers=markers();
  const tableFields=()=>tables.map(table=>db.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name));
  function assertPreserved(){
    const now=getRows();
    for(let i=0;i<tables.length;i++){
      for(const [key,value]of Object.entries(oldRows[i]))assert.equal(now[i][key],value,tables[i]+'.'+key);
      for(const key of columns[i])if(!Object.hasOwn(oldRows[i],key))
        assert.equal(now[i][key],['file_count','total_size'].includes(key)?0:null,tables[i]+'.'+key);
    }
    for(const [id,time]of Object.entries(initialMarkers))assert.equal(markers()[id],time);
  }
  async function diagnostic(apply=false) {
    const request=new Request(origin+'/api/admin/db-status?counts=0'+(apply?'&apply=1':''),{
      method:apply?'POST':'GET',headers:{Authorization:'Basic '+btoa('fixture-admin:fixture'),
        Origin:origin,...(apply?{'Content-Type':'application/json'}:{})},...(apply?{body:'{}'}:{})});
    const ctx={request,env,data:{}};
    const response=await root({...ctx,next:()=>admin({...ctx,next:()=>dbStatus(ctx)})});
    assert.equal(response.status,200);
    return response.json();
  }
  return {db,env,markers,tableFields,getRows,assertPreserved,diagnostic,oldRows,initialMarkers};
}

test('unmarked first-column-only legacy 0011/0012 resumes the remaining ALTER statements',async t=>{
  const f=fixture(t,{session:['files_json'],stats:['sender_ip']});
  const before=f.tableFields();
  assert.deepEqual(f.markers(),{});
  const result=await ensureSchema(f.env);
  console.log('partial migration',JSON.stringify({ok:result.ok,marked:Object.keys(f.markers()),fields:f.tableFields().map((list,i)=>columns[i].filter(key=>list.includes(key)))}));
  assert.equal(result.ok,true);
  assert.ok(ids.every(id=>result.applied.includes(id)),JSON.stringify(result));
  for(const [i,list]of f.tableFields().entries())assert.ok(columns[i].every(key=>list.includes(key)),JSON.stringify({before,after:list}));
  f.assertPreserved();
});

test('all versions marked but later airdrop columns absent are reported unhealthy and explicitly repaired without overwriting original values or marker times',async t=>{
  const f=fixture(t,{recorded:true,session:['file_count'],stats:['sender_ip','total_size']});
  const before=f.tableFields(), initial=f.markers();
  const status=await f.diagnostic();
  console.log('marked partial diagnostic',JSON.stringify({healthy:status.d1.healthy,missing:status.d1.missing,fields:before.map((list,i)=>columns[i].filter(key=>list.includes(key)))}));
  assert.deepEqual(status.d1.missing,[]);
  assert.equal(status.d1.healthy,false);
  assert.equal(status.d1.columns['airdrop_sessions.files_json'],false);
  assert.equal(status.d1.columns['airdrop_stats.receiver_ip'],false);
  assert.deepEqual(f.tableFields(),before,'GET is read-only');
  assert.deepEqual(f.markers(),initial);
  const repaired=await f.diagnostic(true);
  assert.equal(repaired.migrations.error,null);
  assert.equal(repaired.d1.healthy,true);
  assert.ok(ids.every(id=>repaired.migrations.appliedNow.includes(id)));
  f.assertPreserved();
});

test('complete marked airdrop schema requires no additive writes; warm ensure remains cached',async t=>{
  const f=fixture(t,{recorded:true,session:columns[0],stats:columns[1]});
  const probe=f.env.DB.prepare.bind(f.env.DB), queries=[], versionBatches=[];
  f.env.DB.prepare=sql=>{queries.push(sql);return probe(sql);};
  const batch=f.env.DB.batch.bind(f.env.DB);
  f.env.DB.batch=async statements=>{versionBatches.push(statements.length);return batch(statements);};
  assert.deepEqual(await ensureSchema(f.env),{ok:true,applied:[]});
  const cold=queries.splice(0);
  assert.equal(cold.filter(sql=>/^PRAGMA table_info\(airdrop_(sessions|stats)\)/i.test(sql)).length,2);
  assert.ok(!cold.some(sql=>/^ALTER TABLE airdrop_/i.test(sql)));
  assert.deepEqual(versionBatches,[]);
  assert.deepEqual(await ensureSchema(f.env),{ok:true,skipped:true});
  assert.deepEqual(queries,[]);
  f.assertPreserved();
});

test('malformed already-present airdrop column is not silently accepted or rewritten',async t=>{
  const f=fixture(t,{recorded:true,stats:columns[1]});
  f.db.exec('ALTER TABLE airdrop_sessions ADD COLUMN file_count TEXT');
  f.db.exec("UPDATE airdrop_sessions SET file_count='preserve-original'");
  const before=f.tableFields(), marker=f.markers();
  const status=await schemaStatus(f.env,{counts:false});
  assert.equal(status.healthy,false);
  assert.equal(status.constraints['airdrop_sessions.file_count'],false);
  const failed=await ensureSchema(f.env);
  assert.equal(failed.ok,false);
  assert.deepEqual(f.tableFields(),before);
  assert.deepEqual(f.markers(),marker);
  assert.equal(f.db.prepare('SELECT file_count FROM airdrop_sessions').get().file_count,'preserve-original');
  const request=new Request(origin+'/api/airdrop/status?code=123456&token=fixture-sender');
  const denied=await root({request,env:f.env,data:{},next:()=>assert.fail('wrong schema must not admit ordinary business')});
  assert.equal(denied.status,503);
  assert.equal((await denied.json()).code,'D1_UNAVAILABLE');
});

test('already-recorded but missing base airdrop table is refused and never fabricated',async t=>{
  const f=fixture(t,{recorded:true,session:columns[0],stats:columns[1]});
  f.db.exec('DROP TABLE airdrop_sessions');
  const error=await ensureSchema(f.env);
  assert.equal(error.ok,false);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='airdrop_sessions'").get(),undefined);
  assert.deepEqual(f.markers(),f.initialMarkers);
});

test('losing the 0010 marker while a later Airdrop version is recorded cannot authorize recreating a missing base table',async t=>{
  const f=fixture(t,{recorded:true,session:columns[0],stats:columns[1]});
  f.db.prepare("DELETE FROM schema_migrations WHERE version='0010_airdrop'").run();
  f.db.exec('DROP TABLE airdrop_stats');
  const result=await ensureSchema(f.env);
  assert.equal(result.ok,false);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='airdrop_stats'").get(),undefined);
  assert.equal(f.db.prepare("SELECT version FROM schema_migrations WHERE version='0010_airdrop'").get(),undefined);
  assert.deepEqual(f.markers(),f.initialMarkers);
});

test('actual SQLite transactional batch failure leaves no partial ALTER or false new marker and retries safely',async t=>{
  const f=fixture(t,{session:[],stats:columns[1]});
  const prepare=f.env.DB.prepare.bind(f.env.DB), before=f.tableFields(), marker=f.markers();
  let fault=true;
  f.env.DB.prepare=sql=>{
    const stmt=prepare(sql);
    if(fault&&sql.startsWith('ALTER TABLE airdrop_sessions ADD COLUMN file_count')) {
      const fail=()=>{throw Error('fixture ALTER rejected');};
      return {...stmt,execute:fail,run:async()=>fail()};
    }
    return stmt;
  };
  const failed=await ensureSchema(f.env);
  assert.equal(failed.ok,false);
  assert.deepEqual(f.tableFields(),before,'the first ALTER must roll back with the rejected next ALTER');
  assert.deepEqual(f.markers(),marker);
  fault=false;
  assert.equal((await ensureSchema(f.env)).ok,true);
  assert.equal(Object.keys(f.markers()).length,2);
  f.assertPreserved();
});

test('lost batch receipt after an actual SQL commit is not treated as confirmed; next cold attempt inspects and resumes',async t=>{
  const f=fixture(t,{session:['files_json'],stats:columns[1]});
  const batch=f.env.DB.batch.bind(f.env.DB);
  let dropped=false;
  f.env.DB.batch=async statements=>{
    const result=await batch(statements);
    if(!dropped){dropped=true;return result.map(()=>({}));}
    return result;
  };
  const unknown=await ensureSchema(f.env);
  assert.equal(unknown.ok,false);
  assert.ok(columns[0].every(key=>f.tableFields()[0].includes(key)));
  const committed=f.markers()['0011_airdrop_files'];
  assert.ok(committed>0);
  assert.equal((await ensureSchema(f.env)).ok,true);
  assert.equal(f.markers()['0011_airdrop_files'],committed);
  f.assertPreserved();
});

test('a duplicate-column race makes a single confirmed re-probe and retry, without recreating old data',async t=>{
  const f=fixture(t,{session:['files_json'],stats:columns[1]});
  const batch=f.env.DB.batch.bind(f.env.DB);let calls=0;
  f.env.DB.batch=async statements=>{
    if(++calls===1)f.db.exec(additions[0][1]); // another synthetic isolate added just this column
    return batch(statements);
  };
  assert.equal((await ensureSchema(f.env)).ok,true);
  assert.equal(calls,3); // rolled-back batch, one retry, mark fully present/unrecorded 0012
  f.assertPreserved();
});

test('unconfirmed PRAGMA cannot place a migration marker; retry reads the actual schema',async t=>{
  const f=fixture(t,{session:['files_json'],stats:columns[1]});
  const before=f.tableFields(), marker=f.markers(), prepare=f.env.DB.prepare.bind(f.env.DB);
  let fault=true;
  f.env.DB.prepare=sql=>{
    const statement=prepare(sql);
    if(fault&&sql==='PRAGMA table_info(airdrop_sessions)')return {...statement,async all(){const result=await statement.all();return {results:result.results};}};
    return statement;
  };
  assert.equal((await ensureSchema(f.env)).ok,false);
  assert.deepEqual(f.tableFields(),before);
  assert.deepEqual(f.markers(),marker);
  fault=false;
  assert.equal((await ensureSchema(f.env)).ok,true);
  f.assertPreserved();
});

test('ordinary admitted Airdrop room status repairs missing additive columns and preserves the real old manifest', async t => {
  const f=fixture(t,{recorded:true,session:['files_json'],stats:['sender_ip']});
  const now=Date.now();
  f.db.prepare("UPDATE airdrop_sessions SET code='123456',status='uploaded',created_at=?,expires_at=?").run(now-1000,now+360000);
  const manifest=f.db.prepare('SELECT files_json FROM airdrop_sessions').get().files_json;
  const request=new Request(origin+'/api/airdrop/status?code=123456&token=fixture-sender',
    {headers:{'CF-Connecting-IP':'192.0.2.19'}});
  const ctx={request,env:f.env,data:{}};
  const response=await root({...ctx,next:()=>airdropStatus(ctx)});
  const body=await response.json();
  assert.equal(response.status,200,JSON.stringify(body));
  assert.equal(body.ok,true);
  assert.equal(body.session.fileCount,1);
  assert.equal(body.session.totalSize,17);
  assert.deepEqual(body.session.files,JSON.parse(manifest));
  assert.equal(f.db.prepare('SELECT files_json FROM airdrop_sessions').get().files_json,manifest);
  for(const [i,list]of f.tableFields().entries())assert.ok(columns[i].every(key=>list.includes(key)));
  assert.deepEqual(f.markers(),f.initialMarkers);
});
