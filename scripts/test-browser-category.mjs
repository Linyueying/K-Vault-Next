import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/api/manage/list.js';
import { onRequest as shareList } from '../functions/api/manage/shares.js';
import { getFileRecord } from '../functions/utils/metadata-d1.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { invalidateFileList } from '../functions/utils/file-list.js';
import { listBrowserQuery } from '../functions/utils/browser-category.js';

function page(env, params) {
  return onRequest({env, request: new Request('https://kvault.test/api/manage/list?' + new URLSearchParams({view:'browser', ...params}))});
}

test('workspace folder seeks skip unrelated rows, merge both roots and retain normalized legacy paths', async t => {
  const env=makeMigratedEnv();t.after(()=>env._db.close());
  env.img_url={list:()=>assert.fail('bound index must not restart on KV')};
  await ensureSchema(env);
  const insert=env._db.prepare(`INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,storage_extra,
    share_password_hash,liked) VALUES(?,?,'r2','Été.jpg',?,42,?,'protected',1)`);
  const folder='相册/%_';
  for(let i=0;i<1000;i++)insert.run(String(i).padStart(4,'0'),'r2:'+i,'other',null);
  for(let i=0;i<202;i++)insert.run(String(i+1000),'r2:photo'+i,folder,'{"contentVersion":"private"}');
  for(const [id,path,extra] of [['a',null],['b',''],['c','/相册//%_/'],['d','other',{folderPath:folder}],
    ['e','相册/　%_'],['f','相册/../'],['g','相册/%_x'],['h',folder,{folderPath:'other'}]]){
    insert.run(id,id,path,JSON.stringify(extra??{}));
  }
  const prepare=env.DB.prepare;
  let plan=[];
  env.DB.prepare=sql=>{
    if(sql.includes('FROM files'))plan=env._db.prepare('EXPLAIN QUERY PLAN '+sql)
      .all(...Array((sql.match(/\?/g)||[]).length).fill('')).map(r=>r.detail);
    return prepare(sql);
  };
  const read=(path,after='')=>onRequest({env,request:new Request('https://kvault.test/api/manage/list?'+
    new URLSearchParams({view:'browser',scope:'folder',folder:path,q:'été',favorite:'1',after}),
    {headers:{'X-KVault-List':'workspace','X-KVault-Skip-Empty':'1'}})});
  const first=await (await read(folder)).json();
  assert.equal(first.keys.length,200);
  assert.equal(first.after,'d:1199');
  assert.ok(plan.some(x=>/SEARCH .*idx_files_browser_folder.*folder_path=.*id>/.test(x)),plan);
  assert.ok(plan.some(x=>/SEARCH .*idx_files_browser_legacy.*id>/.test(x)),plan);
  assert.ok(!plan.some(x=>x.startsWith('SCAN files')),plan);
  assert.equal(first.keys[0].metadata.sharePasswordHash,true);
  assert.equal(first.keys[0].metadata.contentVersion,undefined);
  const tail=await (await read(folder,first.after)).json();
  assert.deepEqual(tail.keys.map(x=>x.id),['1200','1201','c','d','e']);
  assert.equal(tail.after,null);
  assert.deepEqual((await (await read('')).json()).keys.map(x=>x.id),['a','b','f']);
  assert.deepEqual(await (await page(env,{scope:'folder',folder})).json(),{keys:[],after:'d:0199'});
  env.DB.prepare=sql=>sql.includes('FROM files')?{bind:()=>({all:async()=>({success:false,results:[]})})}:prepare(sql);
  assert.equal((await read(folder)).status,503);
});

test('D1 management file and share lists retain the published title and description from point reads',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());
  env.KVAULT_REQUIRE_D1='1';
  env.img_url={get:async()=>null,list:()=>assert.fail('bound lists must not restart on KV')};
  await ensureSchema(env);
  const insert=env._db.prepare(`INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,
    share_slug,share_title,share_description,storage_extra,share_password_hash)
    VALUES(?,?,'r2','sample.txt','docs',123,?,?,?,?,?)`);
  const legacy=JSON.stringify({shareTitle:'旧标题',shareDescription:'旧说明'});
  for(const [id,title,description,extra] of [
    ['01','分享标题','已保存说明',null],
    ['02','当前标题','当前说明',legacy],
    ['03','',null,null],
    ['04',null,'',legacy],
  ])insert.run(id,'r2:'+id,'fixture-'+id,title,description,extra,id==='01'?'fixture-hash':null);
  const snapshot=JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const query=new URLSearchParams({view:'browser',scope:'folder',folder:'docs'});
  const files=await onRequest({env,request:new Request('https://kvault.test/api/manage/list?'+query,
    {headers:{'X-KVault-List':'workspace'}})});
  const shares=await shareList({env,request:new Request('https://kvault.test/api/manage/shares')});
  assert.equal(files.status,200);assert.equal(shares.status,200);
  const keys=(await files.json()).keys, rows=(await shares.json()).shares;
  const values=m=>[m.shareTitle||'',m.shareDescription||''];
  const expected=[['分享标题','已保存说明'],['当前标题','当前说明'],['',''],['旧标题','旧说明']];
  // Legacy extras with blank/NULL columns retain the existing point-read
  // fallback; this change neither clears nor rewrites historical metadata.
  for(const [i,key] of keys.entries()){
    const point=await getFileRecord(env,key.id,{strict:true});
    assert.deepEqual(values(point.record.metadata),expected[i]);
  }
  assert.deepEqual(keys.map(k=>k.id),['01','02','03','04']);
  assert.deepEqual({files:keys.map(k=>values(k.metadata)),shares:keys.map(k=>values(rows.find(r=>r.kvKey===k.name)))},
    {files:expected,shares:expected});
  assert.equal(keys[0].metadata.sharePasswordHash,true);
  assert.ok(rows.find(r=>r.kvKey==='r2:01').passwordProtected);
  assert.ok(rows.every(r=>!Object.hasOwn(r,'sharePasswordHash')));
  assert.equal(JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all()),snapshot);
});

test('recent workspace summary reads only three active uploads without a total or backend locators',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());env.img_url={};
  await ensureSchema(env);
  const insert=env._db.prepare(`INSERT INTO files(id,storage,file_name,uploaded_at,folder_path,trashed_at,storage_extra)
    VALUES(?,'r2','report.txt',?,'docs',?,'{"storageNode":"private"}')`);
  for(let i=0;i<6;i++)insert.run(String(i),i,i===5?1:null);
  const sqls=[],prepare=env.DB.prepare;
  env.DB.prepare=sql=>{sqls.push(sql);return prepare(sql);};
  const read=()=>onRequest({env,request:new Request('https://kvault.test/api/manage/list?limit=3',{headers:{'X-KVault-List':'recent'}})});
  const res=await read(),body=await res.json();
  assert.match(res.headers.get('cache-control'),/^no-store/);
  assert.deepEqual(body.keys.map(item=>item.name),['4','3','2']);
  assert.equal(body.keys[0].metadata.folderPath,'docs');
  assert.equal(body.keys[0].metadata.storageNode,undefined);
  assert.equal(sqls.filter(sql=>sql.includes('FROM files')).length,1);
  assert.ok(sqls.every(sql=>!sql.includes('COUNT(')));
  assert.equal((await (await onRequest({env,request:new Request('https://kvault.test/api/manage/list?limit=3')})).json()).total,5);
  env.DB.prepare=sql=>sql.includes('FROM files')?{all:async()=>({success:false})}:prepare(sql);
  assert.equal((await read()).status,503);
  env.DB.prepare=sql=>sql.includes('FROM files')?{all:async()=>({success:true,results:[{id:'incomplete'}]})}:prepare(sql);
  assert.equal((await read()).status,503);
});

test('D1 scoped pages use bounded keysets, include Unicode queries, and never return total counts', async () => {
  const env = makeMigratedEnv();
  env.img_url = {get: async () => null, list: () => { throw Error('unexpected KV path'); }};
  const insert = env._db.prepare(`INSERT INTO files
    (id, kv_key, file_name, file_size, file_type, folder_path, uploaded_at, trashed_at, is_folder, storage)
    VALUES(?,?,?,100,'document',?,1800000000000,?,?,'r2')`);
  for (let i = 0; i < 604; ++i) {
    const id = String(i).padStart(4,'0');
    // Test legacy rows whose persisted classification is still 'document'.
    const name = i === 401 ? 'ÉTÉ-相册.JPG' : i === 510 ? 'clip.OGG' : i === 580 ? 'été-hidden.JPG' : 'note.txt';
    insert.run(id,'object-' + id, name, i % 2 ? '2026/photos' : '', i === 580 ? 100 : null, i === 402 ? 1 : 0);
  }
  const marks = [];
  let after = '';
  do {
    const res = await page(env,{scope:'all',type:'image',q:'été',after});
    assert.equal(res.status,200);
    assert.match(res.headers.get('Cache-Control'),/^no-store/);
    const data = await res.json();
    assert.deepEqual(Object.keys(data), ['keys','after']);
    assert.ok(data.keys.length <= 200);
    marks.push(data.keys.map(item => item.metadata.fileName));
    after = data.after;
  } while (after);
  assert.deepEqual(marks,[[],[],['ÉTÉ-相册.JPG'],[]]);
  const audio = await page(env,{scope:'all',type:'audio',after:'d:0509'});
  const video = await page(env,{scope:'all',type:'video',after:'d:0509'});
  assert.deepEqual((await audio.json()).keys, []);
  assert.deepEqual((await video.json()).keys.map(key => key.name), ['object-0510']);
  const folder = await page(env,{scope:'folder',q:'相册',folder:'2026/photos',after:'d:0399'});
  const root = await page(env,{scope:'folder',q:'相册',folder:'',after:'d:0399'});
  const [projected]=(await folder.json()).keys;
  assert.equal(projected.name,'object-0401');assert.equal(projected.id,'0401'); // Do not guess a D1 identifier from its KV object name.
  const oldPage=await page(env,{});assert.equal(Object.hasOwn((await oldPage.json()).keys[0],'id'),false);
  assert.equal((await root.json()).keys.length,0);
});
test('KV scoped sparse pages advance their own cursor and filter metadata before returning', async () => {
  const calls = [];
  const env = {img_url:{
    get: async () => null,
    list: async ({cursor,limit}) => {
      calls.push([limit,cursor]); return cursor ? {
        keys:[{name:'record-2',metadata:{fileName:'相册.png',TimeStamp:1,folderPath:'2026/other'}}],
        list_complete:true,
      } : {
        keys:[{name:'record-1',metadata:{fileName:'note.txt',TimeStamp:1}},
          {name:'folder:secret',metadata:{fileName:'相册.png',TimeStamp:1}},
          {name:'deleted',metadata:{fileName:'相册.png',TimeStamp:1,trashedAt:2}}],
        cursor:'next', list_complete:false,
      };
    },
  }};
  const query = {scope:'all',type:'image',q:'相册'};
  const first = await page(env,query);
  assert.deepEqual(await first.json(),{keys:[],after:'k:next'});
  const second = await page(env,{...query,after:'k:next'});
  const [legacy]=(await second.json()).keys;assert.equal(legacy.name,'record-2');assert.equal(Object.hasOwn(legacy,'id'),false);
  assert.deepEqual(calls,[[200,undefined],[200,'next']]);
  assert.equal((await page(env,{...query,after:'d:42'})).status,400);
  assert.equal((await page(env,{...query,q:'x'.repeat(241)})).status,400);
  assert.equal((await page(env,{...query,type:'unknown'})).status,400);
});

test('only verifiable D1 media with a positive size, stable ID and current unrestricted Show eligibility receives a public-candidate revision',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());env.img_url={get:async()=>null,list:async()=>({keys:[],list_complete:true})};
  const stmt=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,folder_path,mime,uploaded_at,updated_at,share_max_downloads) VALUES(?,?,'r2',?,?,'',?,123,?,?)");
  const data=[['ok.jpg','r2:ok.jpg','普通.jpg',1,'image/jpeg',null,0],['zero.png','r2:zero.png','空.png',0,'image/png',0,0],
    ['limit.png','r2:limit.png','限.png',1,'image/png',0,1],['mismatch','r2:diff.jpg','非通常.jpg',1,'image/jpeg',0,0],
    ['svg.jpg','r2:svg.jpg','不符.jpg',1,'image/svg+xml',0,0],['doc.txt','r2:doc.txt','文档.txt',2,'text/plain',456,0]];
  for(const values of data)stmt.run(...values);
  const result=(await(await page(env,{scope:'all'})).json()).keys;assert.equal(result.length,data.length);
  assert.deepEqual(result.filter(r=>Object.hasOwn(r,'showVersion')).map(r=>[r.id,r.showVersion]),[['ok.jpg',0]]);
  const legacy=(await(await page(env,{})).json()).keys;assert.ok(legacy.every(r=>!Object.hasOwn(r,'showVersion')));
});

test('favorite filter uses existing bounded D1 index and preserves sparse-page/trashed semantics',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());env.img_url={get:async()=>null,list:async()=>{throw Error('unexpected fallback');}};
  const stmt=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,folder_path,uploaded_at,liked,trashed_at) VALUES(?,?,'r2',?,1,?,123,?,?)");
  for(let i=0;i<202;i++){
    const id=String(i).padStart(4,'0');
    stmt.run(id,'r2:fixture-'+id,i===200?'résumé.txt':'fixture-'+id+'.txt',i>=200?'docs':'',i>=200?1:0,i===201?123:null);
  }
  const query={scope:'all',favorite:'1'};
  const first=await page(env,query);
  assert.deepEqual(await first.json(),{keys:[],after:'d:0199'});
  const next=await page(env,{...query,after:'d:0199'});
  assert.deepEqual((await next.json()).keys.map(r=>r.metadata.fileName),['résumé.txt']);
  assert.equal((await page(env,{favorite:'1'})).status,400);
  assert.equal((await page(env,{...query,favorite:'true'})).status,400);
  assert.equal((await (await page(env,{scope:'all'})).json()).keys.length,200);
});
test('KV favorite filter stays bounded, preserves continuation, and does not fake availability',async()=>{
  const calls=[];
  const env={img_url:{get:async()=>null,list:async({limit,cursor})=>{
    calls.push([limit,cursor]);
    return cursor?{keys:[{name:'fixture-2',metadata:{liked:true,TimeStamp:123,fileName:'saved.txt',folderPath:'docs'}}],list_complete:true}:
      {keys:[{name:'fixture-1',metadata:{liked:false,TimeStamp:123,fileName:'note.txt',folderPath:'docs'}}],list_complete:false,cursor:'next'};
  }}};
  const query={scope:'folder',folder:'docs',favorite:'1'};
  assert.deepEqual(await (await page(env,query)).json(),{keys:[],after:'k:next'});
  assert.deepEqual((await (await page(env,{...query,after:'k:next'})).json()).keys.map(r=>r.name),['fixture-2']);
  assert.deepEqual(calls,[[200,undefined],[200,'next']]);
  env.img_url.list=async()=>{throw Error('offline');};
  assert.equal((await page(env,query)).status,503);
});

test('scoped D1 projection offers R2 move only with trustworthy Telegram locator; legacy KV label alone is insufficient',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());env.img_url={get:async()=>null,list:async()=>{throw Error('unexpected KV path');}};
  const ins=env._db.prepare("INSERT INTO files(id,kv_key,storage,storage_key,storage_extra,file_name,file_size,folder_path,uploaded_at) VALUES(?,?,?,?,?,'sample.txt',8,'',123)");
  const fileId='AgACAgUAAxkBAAIDXWNnWF1YJXkmVhFwtv0VF1zTZVh';
  const knownLegacy=fileId+'.txt';
  ins.run('01','canonical-explicit','telegram','canonical-explicit',JSON.stringify({telegramFileId:fileId}));
  ins.run('02','legacy-kv-explicit','kv','legacy-kv-explicit',JSON.stringify({telegramFileId:fileId}));
  ins.run('03','legacy-kv-unknown','kv','legacy-kv-unknown',null);
  ins.run('04','unknown-telegram','telegram','unknown-telegram',null);
  ins.run('05',knownLegacy,'telegram',knownLegacy,null);
  ins.run('06','chunked-good','telegram','chunked-good',JSON.stringify({telegramChunked:true,telegramChunks:[{i:0,size:4,fileId},{i:1,size:4,fileId}]}));
  ins.run('07','chunked-bad','telegram','chunked-bad',JSON.stringify({telegramChunked:true,telegramChunks:[{i:0,size:7,fileId}]}));
  ins.run('08','not-telegram','s3','not-telegram',JSON.stringify({telegramFileId:fileId}));
  const fresh=(await(await page(env,{scope:'all'})).json()).keys;
  assert.deepEqual(fresh.filter(r=>r.r2MoveSource===true).map(r=>r.id),['01','02','05','06']);
  for(const item of fresh)assert.ok(!Object.hasOwn(item,'telegramFileId')&&!Object.hasOwn(item,'telegramChunks'));
  assert.ok((await(await page(env,{})).json()).keys.every(r=>!Object.hasOwn(r,'r2MoveSource')));
});

test('opt-in D1 gaps collapse at most two empty pages, stop on a hit, and never continue on KV',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());
  let kv=0;
  env.img_url={get:async()=>null,list:async()=>{kv++;return {keys:[],list_complete:true};}};
  const stmt=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,folder_path,uploaded_at) VALUES(?,?,'r2',?,1,?,123)");
  for(let i=0;i<810;i++){
    const id=String(i).padStart(4,'0');
    stmt.run(id,'data-'+id,'图'+id+'.jpg',i===221?'one':i===590?'two':i===800?'later':'elsewhere');
  }
  const read=(folder,after='',opt='1')=>onRequest({env,request:new Request('https://kvault.test/api/manage/list?'+
    new URLSearchParams({view:'browser',scope:'folder',folder,after}),{headers:{'X-KVault-Skip-Empty':opt}})});
  const first={keys:[],after:'d:0199'};
  assert.deepEqual(await (await page(env,{scope:'folder',folder:'one'})).json(),first);
  assert.deepEqual(await (await read('one','','99')).json(),first);
  const hit=await read('one');
  assert.match(hit.headers.get('Cache-Control'),/^no-store/);
  const one=await hit.json();
  assert.deepEqual(one.skipped,['d:0199']);assert.equal(one.after,'d:0399');
  assert.deepEqual(one.keys.map(x=>x.id),['0221']);
  const two=await (await read('two')).json();
  assert.deepEqual(two.skipped,['d:0199','d:0399']);assert.equal(two.after,'d:0599');
  assert.deepEqual(two.keys.map(x=>x.id),['0590']);
  const gap=await (await read('later')).json();
  assert.deepEqual(gap,{keys:[],after:'d:0599',skipped:['d:0199','d:0399']});
  const next=await (await read('later',gap.after)).json();
  assert.deepEqual(next.skipped,['d:0799']);assert.equal(next.after,null);
  assert.deepEqual(next.keys.map(x=>x.id),['0800']);
  const prepare=env.DB.prepare;
  let scans=0;
  env.DB.prepare=sql=>{
    if(sql.includes('WHERE id > ?') && ++scans===2)throw Error('interrupted');
    return prepare(sql);
  };
  assert.equal((await read('two')).status,503);
  assert.equal(kv,0,'a failed D1 continuation cannot restart from a KV head');
  assert.deepEqual(await (await read('two')).json(),two);
  const boundCursor=await read('one','k:existing');
  assert.equal(boundCursor.status,503);assert.equal(kv,0);
  // Explicit historical internal-tool helper (not an admitted HTTP route).
  const legacyKV=await listBrowserQuery(env,{type:'',term:'',folder:'one'},'k:existing',true);
  assert.deepEqual(await legacyKV.json(),{keys:[],after:null});
  assert.equal(kv,1);
});

test('collapsed D1 reads reject a repeated or malformed terminal cursor before returning any rows',async t=>{
  const env=makeMigratedEnv();t.after(()=>env._db.close());
  let kv=0;
  env.img_url={get:async()=>null,list:async()=>{kv++;return {keys:[],list_complete:true};}};
  const read=()=>onRequest({env,request:new Request('https://kvault.test/api/manage/list?view=browser&scope=folder&folder=photos',
    {headers:{'X-KVault-Skip-Empty':'1'}})});
  await read(); // Complete schema admission before injecting a bad scan result.
  const prepare=env.DB.prepare;
  for(const bad of ['0199','0399','', 'x'.repeat(4095),'bad\nkey']){
    let scans=0;
    env.DB.prepare=sql=>{
      if(!sql.includes('WHERE id > ?'))return prepare(sql);
      const page=scans++;
      const results=Array.from({length:201},(_,index)=>({id:String(page*200+index).padStart(4,'0'),
        file_name:'fixture.txt',folder_path:page===2?'photos':'other'}));
      if(page===2)results[199].id=bad;
      return {bind:()=>({all:async()=>({results})})};
    };
    const res=await read();
    assert.equal(res.status,503);assert.equal(scans,3);
    assert.equal((await res.json()).keys,undefined);
  }
  assert.equal(kv,0);
});

// A legitimate in-flight ordinary management read must not change data
// authority if a second ordinary request sees the marker as unavailable.
// Both admissions use the real root handler, synthetic readiness and Basic
// credentials; the marker value is only hidden by a fixture read, never erased.
test('ordinary root-admitted file lists keep the bound D1 source through marker visibility changes', async t => {
  const cases = [
    ['prefix with healthy D1', {prefix:'r2:资料%_',includeStats:'1',includeFolders:'1'}, null, true],
    ['ordinary list with healthy D1', {}, null, true],
    ['prefix D1 read failure', {prefix:'r2:资料%_'}, sql=>/SELECT COUNT\(\*\) AS n FROM files WHERE/.test(sql), false],
    ['ordinary D1 read failure', {}, sql=>/SELECT COUNT\(\*\) AS n FROM files WHERE/.test(sql), false],
    ['unscoped browser first read fails', {view:'browser'}, sql=>sql.includes('WHERE id > ?'), false],
    ['scoped browser first read fails', {view:'browser',scope:'folder',folder:'docs'}, sql=>sql.includes('WHERE id > ?'), false],
    ['scoped browser old KV cursor', {view:'browser',scope:'folder',folder:'docs',after:'k:old'}, null, false],
  ];
  for (const [label, query, fault, healthy] of cases) await t.test(label, async t => {
    invalidateFileList();
    const env={...makeMigratedEnv(),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-pass',DISABLE_RATE_LIMIT:'true'};
    t.after(()=>env._db.close());
    const kv=new Map();let hidden=false,scans=0,concurrent,admitted=0;
    const oldKey='r2:资料%_old',newKey='r2:资料%_new';
    env.img_url={
      async get(key,type){ if (hidden && key==='config:d1-authority') return null;
        const value=kv.get(key)?.value??null;return value!==null&&(type==='json'||type?.type==='json')?JSON.parse(value):value; },
      async put(key,value,opts){kv.set(key,{value,metadata:opts?.metadata});},
      async delete(key){kv.delete(key);},
      async getWithMetadata(key){return kv.get(key)||{value:null,metadata:null};},
      async list({prefix=''}={}){scans++;return {keys:[{name:oldKey,metadata:{fileName:'old.txt',fileSize:9,TimeStamp:1,folderPath:'docs',storageType:'r2'}}]
        .filter(k=>k.name.startsWith(prefix)),list_complete:true};},
    };
    assert.ok((await ensureSchema(env)).ok);
    env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-list','{}',1)").run();
    await env.img_url.put('config:d1-migration','fixture-list');
    await recordD1Authority(env,'fixture-list');
    await env.img_url.delete('config:d1-migration');
    await requireOperationalD1(env);
    env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,folder_path,uploaded_at) VALUES('fixture-new',?,'r2','new.txt',1,'docs',10)").run(newKey);
    const snapshot=JSON.stringify(env._db.prepare('SELECT * FROM files').all());
    const prepare=env.DB.prepare.bind(env.DB);
    env.DB.prepare=sql=>{if(hidden&&fault&&fault(sql))throw Error('fixture list unavailable');return prepare(sql)};
    const send=async transition=>{
      const request=new Request('https://synthetic.invalid/api/manage/list?'+new URLSearchParams(query),
        {headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass')}});
      const ctx={env,request,data:{}};ctx.next=()=>onRequest(ctx);
      const response=await rootMiddleware({...ctx,next:async()=>{
        admitted++;
        if(transition){hidden=true;concurrent=await send(false);}
        return manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)});
      }});
      return {status:response.status,cache:response.headers.get('Cache-Control'),body:await response.json()};
    };
    const control=await send(false);
    if(query.after) assert.equal(control.status,503);
    else {assert.equal(control.status,200);assert.deepEqual(control.body.keys.map(k=>k.name),[newKey]);}
    const result=await send(true);
    assert.equal(concurrent.status,503,'next admission still fails closed');
    assert.equal(concurrent.body.code,'D1_UNAVAILABLE');
    assert.equal(admitted,2,'only two admitted ordinary requests reach manage middleware');
    assert.match(result.cache,/^no-store/);
    assert.equal(result.status,healthy?200:503,JSON.stringify({result,scans}));
    if(healthy){
      assert.equal(result.body.source,'d1');assert.deepEqual(result.body.keys.map(k=>k.name),[newKey]);
      if(query.includeStats){assert.equal(result.body.stats.total,1);assert.deepEqual(result.body.folders.map(f=>f.path),['docs']);}
    }else assert.equal(result.body.keys,undefined);
    assert.equal(scans,0,'a bound ordinary list never scans obsolete KV metadata');
    assert.equal(JSON.stringify(env._db.prepare('SELECT * FROM files').all()),snapshot);
    assert.ok(kv.has('config:d1-authority'),'fixture only hides reads, never removes the marker');
  });
});
