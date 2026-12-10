import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as router } from '../functions/_middleware.js';
import { onRequest as admin } from '../functions/api/admin/_middleware.js';
import { onRequest as handler } from '../functions/api/admin/db-status.js';
import { makeMigratedEnv } from './test-utils.mjs';

const now = Date.now() - 5 * 86400_000;
const base = 'https://consistency-telegram.test/api/admin/db-status';
const password = 'fixture-bare-admin-secret';
const authorization = 'Basic '+btoa('fixture-admin:'+password);
const defaultToken = id => `${id}:synthetic_bot_token_example`;
const folder = {target:'folder',scope:'records',folderPath:'工作区'};
const global = {target:'global',scope:'records'};
const single = fileId => ({target:'file',scope:'records',fileId});
let fixtureBot = 123400;

function fixture(t) {
  const {_db,DB} = makeMigratedEnv();
  t.after(()=>_db.close());
  _db.prepare('INSERT INTO deployment_d1_upgrade(singleton,database_id,ready_at) VALUES (1,?,?)').run('fixture-db',now);
  const insert = _db.prepare(`INSERT INTO files(id,kv_key,folder_path,file_name,storage,storage_key,storage_extra,file_size,
    uploaded_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const botId = String(++fixtureBot);
  const token = defaultToken(botId);
  const seen = [];
  const api = new Map();
  const rejectWrite = () => assert.fail('this diagnostic must not write');
  const env = {DB,BASIC_USER:'fixture-admin',BASIC_PASS:password,TG_BOT_TOKEN:token,TG_CHAT_ID:'-4242',
    img_url:{async get(key){return key==='config:d1-authority'?{databaseId:'fixture-db'}:null;},put:rejectWrite,delete:rejectWrite},
    R2_BUCKET:{async head(){return null;},list(){return {objects:[],truncated:false};},get:rejectWrite,put:rejectWrite,delete:rejectWrite},
  };
  t.mock.method(globalThis,'fetch',async (input,init) => {
    const url = new URL(input);
    assert.equal(url.origin,'https://api.telegram.org');
    assert.equal(url.pathname,`/bot${token}/getFile`);
    assert.equal(init.method,'GET');
    assert.equal(init.redirect,'manual');
    assert.deepEqual([...url.searchParams.keys()],['file_id']);
    const id = url.searchParams.get('file_id');
    seen.push(id);
    const value = api.get(id);
    if (typeof value==='function') return value();
    if (value===undefined) return Response.json({ok:false,description:'synthetic-upstream-detail private API token'},{status:404});
    return Response.json({ok:true,result:{file_id:id,file_size:value,file_path:'documents/synthetic-upstream-path.bin'}});
  });
  function stored(id,{name='资料 '+id+'.bin',path='工作区',storage='telegram',key=null,kvKey='kv-private-key-'+id,
    extra={telegramFileId:'tgprivate_'+id,telegramChatId:'-4242'},size=1}={}) {
    return Number(insert.run(id,kvKey,path,name,storage,key,extra===null?null:JSON.stringify(extra),size,now,now).lastInsertRowid);
  }
  function chunked(id,count,ops={}) {
    const chunks=Array.from({length:count},(_,i)=>({i,fileId:`tgprivate_${id}_part_${i}`,size:i+1}));
    stored(id,{...ops,size:chunks.reduce((sum,part)=>sum+part.size,0),
      extra:{telegramChunked:true,telegramChunks:chunks,telegramChatId:'-4242'}});
    return chunks;
  }
  function call(params={},auth=authorization,origin,signal) {
    const query=typeof params==='string'?params:new URLSearchParams({check:'consistency',...params}).toString();
    const request=new Request(base+'?'+query,{signal,headers:{...(auth?{Authorization:auth}:{}),...(origin?{Origin:origin}:{})}});
    const ctx={request,env};
    return router({...ctx,next:()=>admin({...ctx,next:()=>handler(ctx)})});
  }
  return {_db,DB,env,stored,chunked,call,api,token,seen,readonly(){_db.exec('PRAGMA query_only=ON');}};
}

async function result(response) {
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.equal(response.headers.get('cdn-cache-control'),'no-store');
  const raw=await response.text();
  assert.doesNotMatch(raw,/tgprivate_|kv-private-key|synthetic_bot_token|fixture-bare-admin-secret|synthetic-upstream|private API token/);
  return JSON.parse(raw);
}

test('single announced check automatically handles Telegram and two-fragment output may fully verify',async t=>{
  const f=fixture(t);
  f.stored('single',{storage:'kv'});
  const chunks=f.chunked('two',2);
  f.api.set('tgprivate_single',1);
  for(const part of chunks) f.api.set(part.fileId,part.size);
  f.readonly();
  for(const task of ['single','two']) {
    const found=await result(await f.call(single(task)));
    assert.equal(found.status,'no_issues_found');
    const [page]=found.checks;
    assert.deepEqual([page.scanned,page.verified,page.notChecked,page.sampled],[1,1,0,0]);
    assert.deepEqual([page.problemFiles,page.reviewFiles],[[],[]]);
  }
  assert.deepEqual(f.seen,['tgprivate_single',...chunks.map(part=>part.fileId)]);
});

test('many fragments check only first and last and are a strict subset of not fully verified',async t=>{
  const f=fixture(t);
  const chunks=f.chunked('many',4);
  f.api.set(chunks[0].fileId,chunks[0].size);
  f.api.set(chunks.at(-1).fileId,chunks.at(-1).size);
  f.readonly();
  const response=await result(await f.call(single('many')));
  const [page]=response.checks;
  assert.equal(response.status,'not_checked');
  assert.deepEqual([page.scanned,page.verified,page.notChecked,page.sampled],[1,0,1,1]);
  assert.deepEqual(page.skipReasons,{telegram_sampled:1});
  assert.deepEqual([page.findings,page.problemFiles,page.reviewFiles],[{},[],[]]);
  assert.deepEqual(f.seen,[chunks[0].fileId,chunks.at(-1).fileId]);
});

test('record and folder opt-in are explicit, bounded to four Telegram candidates per page, and continuations cover the remainder',async t=>{
  const f=fixture(t);
  for(let i=0;i<7;i++) {
    f.stored('row-'+i);
    f.api.set('tgprivate_row-'+i,1);
  }
  f.readonly();
  for(const params of [{},folder,global]) {
    const old=await result(await f.call(params));
    assert.deepEqual(old.checks[0].skipReasons,{telegram_opt_in_required:7});
    assert.deepEqual(old.checks[0].reviewFiles,[]);
  }
  assert.deepEqual(f.seen,[]);
  const g=await result(await f.call({...global,telegram:'1'}));
  assert.equal(g.through,7);
  assert.deepEqual([g.checks[0].scanned,g.checks[0].verified,g.checks[0].next],[4,4,'4']);
  assert.equal(f.seen.length,4);
  const next=await result(await f.call({...global,telegram:'1',after:g.checks[0].next,through:g.through}));
  assert.deepEqual([next.checks[0].scanned,next.checks[0].verified,next.checks[0].next],[3,3,null]);
  assert.equal(new Set(f.seen).size,7);
  const local=await result(await f.call({...folder,telegram:'1'}));
  assert.deepEqual([local.checks[0].scanned,local.checks[0].next],[4,'4']);
  const tail=await result(await f.call({...folder,telegram:'1',after:local.checks[0].next}));
  assert.deepEqual([tail.checks[0].scanned,tail.checks[0].next],[3,null]);
});

test('confirmed findings list safe D1 labels once; inconclusive Telegram files go only into the review list',async t=>{
  const f=fixture(t);
  f.stored('broken-frags',{name:'分片异常.txt',extra:{telegramChunked:true,telegramChunks:[]}});
  f.stored('uncertain',{name:'远程未核实.txt'});
  f.stored('wrong-bot',{name:'身份待核实.txt',extra:{telegramFileId:'tgprivate_wrong_bot',telegramBotId:'1'}});
  f.stored('bad-r2',{storage:'r2',name:'索引异常.txt',size:-1});
  f.stored('hidden-r2',{storage:'r2',name:password,path:f.token});
  f.stored('hidden-url',{name:'https://example.test/file?token=hidden',path:'工作区'});
  f.readonly();
  const old=await result(await f.call(single('broken-frags')));
  assert.equal(old.status,'issues_found');
  const page=old.checks[0];
  assert.deepEqual([page.verified,page.notChecked],[0,1]);
  assert.deepEqual(page.findings,{telegram_index_issue:1});
  assert.deepEqual(page.skipReasons,{telegram_index_issue:1});
  assert.deepEqual(page.problemFiles,[{locator:page.examples[0].locator,name:'分片异常.txt',folderPath:'工作区',kinds:['telegram_index_issue']}]);
  assert.deepEqual(page.reviewFiles,[]);
  const all=(await result(await f.call({...global,telegram:'1'}))).checks[0];
  assert.equal(all.next,null);
  assert.deepEqual(all.problemFiles.map(({name,folderPath,kinds})=>[name,folderPath,kinds]),[
    ['分片异常.txt','工作区',['telegram_index_issue']],
    ['索引异常.txt','工作区',['abnormal_file_record','missing_r2_object_key']],
    ['','',['missing_r2_object_key']],
  ]);
  assert.deepEqual(all.reviewFiles.map(({name,folderPath,kinds})=>[name,folderPath,kinds]),[
    ['远程未核实.txt','工作区',['provider_status_unverified']],
    ['身份待核实.txt','工作区',['provider_node_unverified']],
    ['','工作区',['provider_status_unverified']],
  ]);
  assert.equal(all.problemFiles.some(item=>all.reviewFiles.some(other=>other.locator===item.locator)),false);
  for(const row of [...all.problemFiles,...all.reviewFiles]) assert.match(row.locator,/^[a-f\d]{16}$/);
  assert.equal(all.findings.indexed_object_missing,undefined,'Telegram absence is never proof');
  assert.deepEqual(f.seen,['tgprivate_uncertain','tgprivate_hidden-url']);
});

test('display metadata never returns a storage key or unbounded labels when a file name is unsafe',async t=>{
  const f=fixture(t);
  const longName='数据'.repeat(100);
  const longPath='示例'.repeat(200);
  f.stored('oversize-label',{storage:'r2',key:'opaque-r2-key',name:longName,path:longPath});
  f.stored('key-as-label',{storage:'r2',key:'opaque-r2-key-exposed',name:'opaque-r2-key-exposed',path:'工作区'});
  f.readonly();
  const all=(await result(await f.call(global))).checks[0];
  assert.deepEqual(all.problemFiles.map(item=>[item.name,item.folderPath]),[['',''],['','工作区']]);
  assert.equal(all.verified,2);
  assert.equal(all.problemFiles.length,2);
});

test('not configured and throttled Telegram requests never flood lists or bypass authorization',async t=>{
  const f=fixture(t);
  for(let i=0;i<6;i++) f.stored('rate-'+i);
  f.api.set('tgprivate_rate-0',()=>Response.json({ok:false,parameters:{retry_after:5}},{status:429}));
  f.readonly();
  assert.equal((await f.call({...global,telegram:'1'},null)).status,401);
  assert.equal((await f.call({...global,telegram:'1'},authorization,'https://another.test')).status,403);
  assert.deepEqual(f.seen,[]);
  const throttle=await result(await f.call({...global,telegram:'1'}));
  assert.deepEqual(throttle.checks[0].skipReasons,{provider_throttled:6});
  assert.deepEqual(throttle.checks[0].reviewFiles,[]);
  assert.deepEqual(f.seen,['tgprivate_rate-0']);
  delete f.env.TG_BOT_TOKEN;
  const noConfig=await result(await f.call(single('rate-1')));
  assert.deepEqual(noConfig.checks[0].skipReasons,{provider_not_configured:1});
  assert.deepEqual(noConfig.checks[0].reviewFiles,[]);
  assert.deepEqual(f.seen,['tgprivate_rate-0']);
});

test('after cancellation, remaining optional Telegram records do not call Bot API or enter review',async t=>{
  const f=fixture(t);
  const abort=new AbortController();
  for(let i=0;i<3;i++) f.stored('cancel-'+i);
  f.api.set('tgprivate_cancel-0',()=>{
    queueMicrotask(()=>abort.abort());
    return new Promise(()=>{});
  });
  f.readonly();
  const done=await result(await f.call({...global,telegram:'1'},authorization,undefined,abort.signal));
  assert.deepEqual(done.checks[0].skipReasons,{probe_aborted:3});
  assert.deepEqual([done.checks[0].verified,done.checks[0].sampled,done.checks[0].reviewFiles.length],[0,0,0]);
  assert.deepEqual(f.seen,['tgprivate_cancel-0']);
});

test('opt-in rejects invalid combinations and named lists are never part of other check scopes',async t=>{
  const f=fixture(t);
  f.stored('known',{storage:'r2'});
  f.readonly();
  for(const raw of [
    'telegram=1', 'target=file&fileId=known&telegram=1',
    'target=global&scope=records&telegram=0','target=folder&folderPath=test&telegram=yes',
    'target=global&scope=records&telegram=1&telegram=1','target=folder&folderPath=test&scope=objects&telegram=1',
  ]) assert.equal((await f.call('check=consistency&'+raw)).status,400,raw);
  const report=await result(await f.call());
  assert.deepEqual(report.checks[0].problemFiles.map(item=>item.name),['资料 known.bin']);
  for(const check of report.checks.slice(1)){
    assert.equal('problemFiles' in check,false);
    assert.equal('reviewFiles' in check,false);
    assert.equal('sampled' in check,false);
  }
  assert.deepEqual(f.seen,[]);
});
