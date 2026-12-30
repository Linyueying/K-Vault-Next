import {showKind} from '../functions/utils/show.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequestGet as viewShow } from '../functions/api/show.js';
import { onRequestGet as listShow, onRequestPost as updateShow } from '../functions/api/manage/show.js';
import {
  onRequestGet as getSettings,
  onRequestPost as saveSettings,
  onRequestDelete as resetSettings,
} from '../functions/api/manage/settings.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { CONFIG_GROUPS, SHOW_STYLES, invalidateRuntimeConfigCache } from '../functions/utils/runtime-config.js';
import { makeMigratedEnv } from './test-utils.mjs';

const origin = 'https://example.test';

function request(path, body, admin = false, headers = {}, method) {
  return new Request(origin + path, {
    method: method || (body ? 'POST' : 'GET'),
    body: body ? JSON.stringify(body) : undefined,
    headers: { ...(admin ? { Authorization: 'Basic ' + btoa('test:test') } : {}), ...headers },
  });
}

test('Show only exposes curated media and rechecks file restrictions after publishing', async (t) => {
  const { _db, DB } = makeMigratedEnv();
  t.after(() => _db.close());
  DB.batch = async statements => Promise.all(statements.map(statement => statement.run()));
  const legacyFile = { fileName: '旧作品.webm' };
  const env = {
    DB, BASIC_USER: 'test', BASIC_PASS: 'test', DISABLE_RATE_LIMIT: 'true',
    img_url: { async getWithMetadata(key) { return key === 's3:legacy.webm' ? { metadata: legacyFile } : null; } },
  };
  const insertFile = _db.prepare(
    `INSERT INTO files (id, kv_key, storage, file_name, uploaded_at, share_password_hash)
     VALUES (?, ?, 'r2', ?, ?, ?)`
  );
  insertFile.run('photo.png', 'r2:photo.png', '山间.png', Date.now(), null);
  insertFile.run('private.png', 'r2:private.png', '私人.png', Date.now(), 'secret');
  insertFile.run('document.txt', 'r2:document.txt', '说明.txt', Date.now(), null);

  const publish = { action: 'publish', keys: ['r2:photo.png', 's3:legacy.webm', 'r2:private.png', 'r2:document.txt'] };
  const tagged = {
    action: 'publish', tag: ' ＃ 山间  周末 ',
    entries: publish.keys.map(key => ({ key, title: key === 'r2:photo.png' ? '新的展示名称' : '' })),
  };
  const manage = (body, { admin = true, headers } = {}) => {
    const context = { env, data: {}, request: request('/api/manage/show', body, admin, headers) };
    context.next = () => (body ? updateShow(context) : listShow(context));
    return manageMiddleware[1](context);
  };
  const read = async (suffix = '') => {
    const response = await viewShow({ env, request: request('/api/show' + suffix) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return response.json();
  };

  assert.deepEqual((await read()).items, []);
  assert.equal((await manage(publish, { admin: false })).status, 401);
  assert.equal((await manage(publish, { headers: { Origin: 'https://other.test' } })).status, 403);
  assert.deepEqual(await (await manage(tagged)).json(), { added: 2, existing: 0, rejected: 2 });
  assert.deepEqual(await (await manage(publish)).json(), { added: 0, existing: 2, rejected: 2 });

  const { items, settings } = await read();
  assert.equal(settings.style, 'journal');
  assert.equal(settings.enabled, true);
  assert.deepEqual(items.map(item => item.kind), ['video', 'image']);
  assert.deepEqual(items.map(item => item.tag), ['山间 周末', '山间 周末']);
  assert.deepEqual(items.map(item => item.src), ['/file/s3%3Alegacy.webm', '/file/r2%3Aphoto.png']);
  assert.deepEqual(items.map(item => item.downloadMode), ['native', 'native']);
  assert.ok(items.every(item => !Object.hasOwn(item, 'fileKey')));
  const photo = items[1];
  assert.equal(photo.title, '新的展示名称');
  assert.equal((await manage({ action: 'edit', id: photo.id, title: ' 山里 ', caption: '清晨。' })).status, 200);
  assert.equal((await read()).items[1].title, '山里');
  assert.equal((await read()).items[1].tag, '山间 周末');
  assert.equal((await (await manage({ action: 'edit', id: photo.id, title: '山里', tag: '清晨' })).json()).tag, '清晨');

  _db.prepare("UPDATE files SET share_expires_at = 1 WHERE id = 'photo.png'").run();
  assert.deepEqual((await read()).items.map(item => item.kind), ['video']);
  const managed = (await (await manage()).json()).items;
  assert.equal(managed.find(item => item.id === photo.id).kind, null);
  assert.equal((await manage({ action: 'remove', id: photo.id })).status, 200);
  assert.ok(_db.prepare("SELECT 1 FROM files WHERE id = 'photo.png'").get());
  assert.ok(!(await (await manage()).json()).items.some(item => item.id === photo.id));
});

test('Show runtime settings validate, persist to KV, control /api/show, and reset cleanly', async (t) => {
  invalidateRuntimeConfigCache('show');
  assert.ok(CONFIG_GROUPS.includes('show'));
  assert.deepEqual(SHOW_STYLES, ['journal', 'gallery', 'filmstrip']);

  const { _db, DB } = makeMigratedEnv();
  t.after(() => {
    invalidateRuntimeConfigCache('show');
    _db.close();
  });
  const kvStore = new Map();
  const env = {
    DB,
    BASIC_USER: 'test',
    BASIC_PASS: 'test',
    DISABLE_RATE_LIMIT: 'true',
    img_url: {
      async get(key, opts) {
        if (!kvStore.has(key)) return null;
        const raw = kvStore.get(key);
        return (opts === 'json' || opts?.type === 'json') ? JSON.parse(raw) : raw;
      },
      async put(key, val) { kvStore.set(key, String(val)); },
      async delete(key) { kvStore.delete(key); },
      async getWithMetadata() { return null; },
    },
  };

  for (let i = 1; i <= 8; i += 1) {
    _db.prepare(
      `INSERT INTO files (id, kv_key, storage, file_name, uploaded_at) VALUES (?, ?, 'r2', ?, ?)`
    ).run(`p${i}.jpg`, `r2:p${i}.jpg`, `作品${i}.jpg`, Date.now());
    _db.prepare(
      `INSERT INTO show_entries (file_key, published_at, title, tag, source_ref) VALUES (?, ?, ?, ?, ?)`
    ).run(`r2:p${i}.jpg`, Date.now(), `作品 ${i}`, i <= 4 ? '山海' : '夜色', `d1:p${i}.jpg`);
  }

  // 默认配置读取
  const initialRes = await getSettings({ env, request: request('/api/manage/settings', null, true) });
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.show.style, 'journal');
  assert.equal(initial.show.source, 'env');
  assert.equal(initial.show.pageSize, 12);

  // 校验拒绝非法样式与越界 pageSize
  const badStyle = await saveSettings({
    env,
    request: request('/api/manage/settings', { show: { style: 'unknown' } }, true),
  });
  assert.equal(badStyle.status, 400);
  const badSize = await saveSettings({
    env,
    request: request('/api/manage/settings', { show: { pageSize: 3 } }, true),
  });
  assert.equal(badSize.status, 400);

  // 保存为 gallery 样式 + 每页 6 条 + 允许下载
  const savedRes = await saveSettings({
    env,
    request: request('/api/manage/settings', {
      show: {
        enabled: true,
        style: 'gallery',
        title: '暗房展厅',
        eyebrow: 'EXHIBITION',
        intro: '精选影像作品。',
        pageSize: 6,
        showShareButton: false,
        showTagFilter: true,
        showCaptions: false,
        allowDownload: true,
      },
    }, true),
  });
  assert.equal(savedRes.status, 200);
  const saved = await savedRes.json();
  assert.equal(saved.show.source, 'kv');
  assert.equal(saved.show.style, 'gallery');
  assert.equal(saved.show.title, '暗房展厅');
  assert.equal(saved.show.allowDownload, true);

  // /api/show 立刻反映新样式、分页数与开关
  const pubRes = await viewShow({ env, request: request('/api/show') });
  assert.equal(pubRes.status, 200);
  const pub = await pubRes.json();
  assert.equal(pub.settings.style, 'gallery');
  assert.equal(pub.settings.title, '暗房展厅');
  assert.equal(pub.settings.showShareButton, false);
  assert.equal(pub.settings.showCaptions, false);
  assert.equal(pub.settings.allowDownload, true);
  assert.equal(pub.items.length, 6);
  assert.ok(pub.next !== null);

  // 关闭 Show 时 /api/show 返回 disabled: true 且不暴露作品
  await saveSettings({
    env,
    request: request('/api/manage/settings', { show: { enabled: false, style: 'filmstrip' } }, true),
  });
  const disabledPub = await (await viewShow({ env, request: request('/api/show') })).json();
  assert.equal(disabledPub.disabled, true);
  assert.deepEqual(disabledPub.items, []);
  assert.equal(disabledPub.settings.style, 'filmstrip');

  // 重置恢复默认
  const resetRes = await resetSettings({
    env,
    request: request('/api/manage/settings?group=show', null, true, {}, 'DELETE'),
  });
  assert.equal(resetRes.status, 200);
  const reset = await resetRes.json();
  assert.equal(reset.show.source, 'env');
  assert.equal(reset.show.style, 'journal');
  assert.equal(reset.show.enabled, true);
  assert.equal(reset.show.pageSize, 12);
});

test('Show eligibility treats only absent/disabled or explicit zero quotas as unrestricted; unusual legacy values fail closed',()=>{
  for(const value of [undefined,null,'',0,'0',' 00 '])assert.equal(showKind('asset.png',{fileName:'photo.png',shareMaxDownloads:value}),'image');
  for(const value of [1,42,'7',-1,0.5,'-2',false,true,{},'not-a-number',' '])assert.equal(showKind('asset.png',{fileName:'photo.png',shareMaxDownloads:value}),null);
});
test('a quota hides an existing exhibit without mutating its metadata; blocked uploads cannot be added, and withdrawal remains available',async t=>{
  const {DB,_db}=makeMigratedEnv();t.after(()=>_db.close());DB.batch=async stmts=>Promise.all(stmts.map(st=>st.run()));
  const env={DB,BASIC_USER:'test',BASIC_PASS:'test',DISABLE_RATE_LIMIT:'true',img_url:{getWithMetadata:async()=>null}};
  const insert=_db.prepare("INSERT INTO files(id,kv_key,storage,file_name,uploaded_at,share_max_downloads) VALUES(?,?,'r2',?,?,?)");
  insert.run('normal.jpg','r2:normal.jpg','普通照片.jpg',1000,0);insert.run('limited.jpg','r2:limited.jpg','限次照片.jpg',1000,2);
  const manage=async body=>{const c={env,data:{},request:request('/api/manage/show',body,true)};c.next=()=>body?updateShow(c):listShow(c);return(await manageMiddleware[1](c)).json();};
  const publicPage=async()=>(await viewShow({env,request:request('/api/show')})).json();
  const added=await manage({action:'publish',entries:[{key:'r2:normal.jpg',title:'原有公开标题'},{key:'r2:limited.jpg'}]});assert.deepEqual(added,{added:1,existing:0,rejected:1});
  const [entry]=(await publicPage()).items;assert.equal(entry.title,'原有公开标题');
  _db.prepare('UPDATE files SET share_max_downloads=1 WHERE id=?').run('normal.jpg');
  assert.deepEqual((await publicPage()).items,[]);
  assert.deepEqual(await manage({action:'publish',entries:[{key:'r2:normal.jpg',title:'不得覆盖原公开标题'}]}),{added:0,existing:0,rejected:1});
  const [hidden]=(await manage()).items;assert.equal(hidden.kind,null);assert.equal(hidden.customTitle,'原有公开标题');
  assert.deepEqual(await manage({action:'remove',id:hidden.id}),{ok:true});assert.equal((await manage()).items.length,0);
  _db.prepare('UPDATE files SET share_max_downloads=0 WHERE id=?').run('normal.jpg');assert.deepEqual((await publicPage()).items,[]);
  assert.equal(_db.prepare('SELECT COUNT(*) AS n FROM files').get().n,2);
});
test('guarded native publish atomically matches selected D1 metadata; races fail closed without falling back to KV',async t=>{
  const {DB,_db}=makeMigratedEnv();t.after(()=>_db.close());let legacyReads=0,interpose=null;
  const env={BASIC_USER:'test',BASIC_PASS:'test',DISABLE_RATE_LIMIT:'true',DB:{...DB,prepare(sql){
    if(interpose && sql.startsWith('INSERT INTO show_entries(file_key')){const before=interpose;interpose=null;before();}
    return DB.prepare(sql);
  },batch:async list=>Promise.all(list.map(s=>s.run()))},img_url:{get:async()=>null,getWithMetadata:async()=>{legacyReads++;return {metadata:{fileName:'old.jpg'}};}}};
  const ins=_db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,folder_path,uploaded_at,updated_at) VALUES(?,?,'r2',?,100,'exhibit',123,456)");
  const add=()=>ins.run('fixture.jpg','r2:fixture.jpg','原图.jpg');add();
  const m={id:'fixture.jpg',fileName:'原图.jpg',folder:'exhibit',size:100,at:123,version:456};
  const pkt={action:'publish-indexed',entries:[{key:'r2:fixture.jpg',title:'确认公开的标题'}],tag:'合成',ifMatch:m};
  const submit=async(body,admin=true)=>{const c={env,data:{},request:request('/api/manage/show',body,admin)};c.next=()=>updateShow(c);return manageMiddleware[1](c);};
  const missing={...pkt};delete missing.ifMatch;assert.equal((await submit(missing)).status,400);
  assert.equal((await submit({...pkt,ifMatch:{id:1}})).status,400);assert.equal(_db.prepare('SELECT count(*) AS n FROM show_entries').get().n,0);
  assert.equal((await submit(pkt,false)).status,401);assert.equal((await submit({...pkt,ifMatch:null})).status,400);
  assert.equal((await submit({...pkt,entries:[...pkt.entries,pkt.entries[0]]})).status,400);
  for(const patch of [{id:'other'},{fileName:'别的文件.jpg'},{folder:'wrong'},{size:101},{at:124},{version:457}])assert.equal((await submit({...pkt,ifMatch:{...m,...patch}})).status,409);
  for(const [column,value] of [['file_name','改名.jpg'],['folder_path','renamed'],['share_password_hash','synthetic'],['share_max_downloads',1],['list_type','Block'],['trashed_at',99],['mime','image/svg+xml'],['storage_extra','{"sharePasswordHash":"synthetic"}']]){
    _db.prepare('DELETE FROM files').run();add();
    interpose=()=>_db.prepare('UPDATE files SET '+column+'=?').run(value);
    assert.equal((await submit(pkt)).status,409,column);assert.equal(_db.prepare('SELECT count(*) AS n FROM show_entries').get().n,0);
  }
  _db.prepare('DELETE FROM files').run();assert.equal((await submit(pkt)).status,409);assert.equal(legacyReads,0);
  add();assert.deepEqual(await(await submit(pkt)).json(),{added:1,existing:0,rejected:0});
  assert.deepEqual(await(await submit({...pkt,entries:[{key:'r2:fixture.jpg',title:'不覆盖原作品'}]})).json(),{added:0,existing:1,rejected:0});
  const result=_db.prepare('SELECT title,tag FROM show_entries').get();assert.equal(result.title,'确认公开的标题');assert.equal(result.tag,'合成');
  assert.equal(legacyReads,0);
  assert.deepEqual(await(await submit({...pkt,action:'publish'})).json(),{added:0,existing:1,rejected:0});
});

test('published D1 origin survives ordinary edits and protection changes, but not deletion or replacement', async t => {
  const {_db, DB} = makeMigratedEnv(); t.after(() => _db.close());
  const key = 'r2:exhibit.jpg', id = 'exhibit.jpg';
  let legacyReads = 0;
  const env = {DB,img_url:{getWithMetadata:async () => {legacyReads++; return {metadata:{fileName:'历史文件.jpg'}};}}};
  const publish = () => updateShow({env,request:request('/api/manage/show',{
    action:'publish-indexed',entries:[{key,title:'展品'}],
    ifMatch:{id,fileName:'原图.jpg',folder:'相册',size:10,at:100,version:200},
  })});
  const items = async () => (await (await viewShow({env,request:request('/api/show')})).json()).items;
  const insert = "INSERT INTO files(id,kv_key,storage,storage_key,file_name,folder_path,file_size,uploaded_at,updated_at) VALUES(?,?,'r2','photo','原图.jpg','相册',10,100,200)";
  _db.prepare(insert).run(id,key);
  assert.equal((await publish()).status,200);
  assert.equal(_db.prepare('SELECT source_ref FROM show_entries').get().source_ref,'d1:'+id);
  _db.exec("UPDATE files SET file_name='改名.jpg',folder_path='新目录',liked=1,updated_at=201");
  assert.equal((await items())[0].fileName,'改名.jpg');
  for (const [column,blocked,clear] of [
    ['share_password_hash','synthetic',null],['share_password_salt','synthetic',null],['share_expires_at',1,null],
    ['share_max_downloads',3,0],['trashed_at',777,null],['list_type','Block','None'],
  ]) {
    const update = _db.prepare('UPDATE files SET '+column+'=?');
    update.run(blocked); assert.deepEqual(await items(),[],column);
    update.run(clear); assert.equal((await items()).length,1,column);
  }
  _db.exec('DELETE FROM files');
  assert.deepEqual(await items(),[]);
  const hidden = (await (await listShow({env,request:request('/api/manage/show')})).json()).items[0];
  assert.equal(hidden.kind,null); assert.equal(hidden.sourcePending,true);
  assert.ok(!hidden.candidate && !hidden.src);
  _db.prepare(insert).run(id,key);
  assert.deepEqual(await items(),[],'reusing the bare ID and full key is not a new publication');
  assert.equal((await publish()).status,409,'a blind duplicate cannot rebind the old entry');
  assert.equal(legacyReads,0);
});

test('old exhibits do not auto-bind; confirmation preserves copy, verifies source and allows withdrawal', async t => {
  const {_db, DB} = makeMigratedEnv(); t.after(() => _db.close());
  let beforeUpdate, legacyReads = 0;
  const env = {DB:{...DB,prepare(sql){
    if (beforeUpdate && sql.startsWith('UPDATE show_entries SET source_ref=')) {const f=beforeUpdate; beforeUpdate=null;f();}
    return DB.prepare(sql);
  }}, img_url:{getWithMetadata:async () => {legacyReads++; return {metadata:{fileName:'历史作品.jpg'}};}}};
  const key = 'r2:asset.jpg';
  const insert = _db.prepare("INSERT OR REPLACE INTO files(id,kv_key,storage,file_name,file_size,uploaded_at) VALUES('asset.jpg',?,'r2','当前作品.jpg',100,123)");
  insert.run(key);
  _db.prepare("INSERT INTO show_entries(file_key,published_at,title,caption,tag) VALUES(?,123,'标题','说明','标签')").run(key);
  const read = async () => (await (await viewShow({env,request:request('/api/show')})).json()).items;
  const admin = async () => (await (await listShow({env,request:request('/api/manage/show')})).json()).items[0];
  const update = body => updateShow({env,request:request('/api/manage/show',body)});
  const confirm = stamp => update({action:'confirm-source',id:1,stamp});
  const pending = await admin();
  assert.equal(pending.kind,null);assert.equal(pending.sourcePending,true);assert.equal(pending.candidate.fileName,'当前作品.jpg');
  assert.deepEqual(await read(),[]);
  assert.equal((await confirm(null)).status,400);
  const stale = pending.candidate.stamp;
  _db.exec("UPDATE show_entries SET caption='更新后的说明'");
  assert.equal((await confirm(stale)).status,409);
  const current = (await admin()).candidate.stamp;
  beforeUpdate = () => _db.exec('UPDATE files SET share_max_downloads=1');
  assert.equal((await confirm(current)).status,409,'last-moment protection changes cancel the write');
  assert.ok(!(await admin()).candidate);
  _db.exec('UPDATE files SET share_max_downloads=0');
  beforeUpdate = () => insert.run(key);
  assert.equal((await confirm((await admin()).candidate.stamp)).status,409,'same-ID replacement invalidates pending confirmation');
  assert.deepEqual(await read(),[]);
  const stamp = (await admin()).candidate.stamp;
  assert.deepEqual(await (await confirm(stamp)).json(),{ok:true,id:1});
  assert.equal((await confirm(stamp)).status,409);
  assert.equal((await update({action:'edit-pending',id:1,title:'隐藏文案'})).status,409);
  const [publicItem] = await read();
  assert.deepEqual([publicItem.title,publicItem.caption,publicItem.tag,publicItem.publishedAt],['标题','更新后的说明','标签',123]);
  for(const prop of ['candidate','sourcePending','stamp','source_ref','fileKey'])assert.ok(!Object.hasOwn(publicItem,prop));
  _db.exec("UPDATE files SET storage_key='new-object'");
  assert.deepEqual(await read(),[]);
  assert.deepEqual(await (await update({action:'remove',id:1})).json(),{ok:true});
  assert.equal(_db.prepare('SELECT COUNT(*) AS n FROM files').get().n,1);
  assert.equal(legacyReads,0);
});

test('legacy API records origin explicitly; KV cannot replace a D1 source or survive D1 cutover', async t => {
  const {_db, DB} = makeMigratedEnv(); t.after(() => _db.close());
  const key='r2:old.jpg'; let reads=0;
  const legacy={fileName:'历史.jpg',r2Key:'old.jpg',storageType:'r2'};
  const env={DB,img_url:{getWithMetadata:async () => {reads++;return {metadata:legacy};}}};
  const publish=async ()=>(await (await updateShow({env,request:request('/api/manage/show',{action:'publish',keys:[key]})})).json());
  const items=async ()=>(await (await viewShow({env,request:request('/api/show')})).json()).items;
  assert.equal((await publish()).added,1);assert.equal((await items()).length,1);
  assert.match(_db.prepare('SELECT source_ref FROM show_entries').get().source_ref,/^kv:[a-f0-9]{64}$/);
  legacy.r2Key='changed.jpg';assert.deepEqual(await items(),[]);
  legacy.r2Key='old.jpg';legacy.shareMaxDownloads=1;assert.deepEqual(await items(),[]);
  const before=reads;
  env.KVAULT_REQUIRE_D1='1';
  assert.deepEqual(await items(),[]);assert.equal((await publish()).rejected,1);assert.equal(reads,before);
  env.KVAULT_REQUIRE_D1='0';
  _db.prepare("INSERT INTO files(id,kv_key,file_name,storage,uploaded_at) VALUES('old.jpg',?,'新图.jpg','r2',123)").run(key);
  assert.deepEqual(await items(),[],'arrival of a D1 file requires separate administrator approval');
  _db.exec('DELETE FROM files');
  assert.deepEqual(await items(),[]);assert.equal((await publish()).rejected,1);assert.equal(reads,before);
});

test('mixed gallery keeps a usable cursor across four hidden pages and enforces the public projection', async t => {
  const {_db, DB} = makeMigratedEnv(); t.after(() => _db.close());
  const env={DB,SHOW_PAGE_SIZE:'36',img_url:{getWithMetadata:async()=>assert.fail('unresolved gallery entries must not look up KV')}};
  invalidateRuntimeConfigCache('show');
  t.after(()=>invalidateRuntimeConfigCache('show'));
  _db.exec(`INSERT INTO files(id,kv_key,storage,file_name,file_size,uploaded_at)
    VALUES('public.jpg','r2:public.jpg','r2','公开.jpg',128,123);
    INSERT INTO show_entries(file_key,published_at,title,source_ref)
    VALUES('r2:public.jpg',124,'已核对','d1:public.jpg')`);
  const old=_db.prepare("INSERT INTO show_entries(file_key,published_at,caption) VALUES(?,125,'待核对说明')");
  for(let i=0;i<145;i++)old.run('r2:hidden-'+i+'.jpg');
  const read=async before=>(await(await viewShow({env,request:request('/api/show'+(before?'?before='+before:''))})).json());
  let cursor=null;
  for(let page=0;page<4;page++){
    const {items,next,settings}=await read(cursor);
    assert.equal(settings.pageSize,36);assert.deepEqual(items,[]);
    assert.ok(next>0&&(cursor===null||next<cursor));cursor=next;
  }
  const tail=await read(cursor);
  assert.deepEqual(tail.items.map(i=>i.title),['已核对']);assert.equal(tail.next,null);
  assert.ok(!JSON.stringify(tail).includes('待核对说明'));
  _db.exec("UPDATE files SET share_max_downloads=2");
  const empty=await read(cursor);assert.deepEqual(empty.items,[]);assert.equal(empty.next,null);
});

test('gallery displays the approved caption from the same D1 snapshot as the binding', async t => {
  const {_db, DB} = makeMigratedEnv(); t.after(() => _db.close());
  _db.exec(`INSERT INTO files(id,kv_key,storage,file_name,file_size,uploaded_at)
    VALUES('print.jpg','r2:print.jpg','r2','相纸.jpg',128,123);
    INSERT INTO show_entries(file_key,published_at,caption)
    VALUES('r2:print.jpg',124,'原始草稿')`);
  const env={DB:{...DB,prepare(sql){
    if(sql.startsWith('WITH requested(')) {
      _db.exec("UPDATE show_entries SET caption='已确认的说明',source_ref='d1:print.jpg'");
    }
    return DB.prepare(sql);
  }}};
  const page=await(await viewShow({env,request:request('/api/show')})).json();
  assert.deepEqual(page.items.map(item=>item.caption),['已确认的说明']);
});
