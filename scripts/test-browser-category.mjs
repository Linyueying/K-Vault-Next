import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/api/manage/list.js';
import { makeMigratedEnv } from './test-utils.mjs';

function page(env, params) {
  return onRequest({env, request: new Request('https://kvault.test/api/manage/list?' + new URLSearchParams({view:'browser', ...params}))});
}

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
  const legacyKV=await read('one','k:existing');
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
