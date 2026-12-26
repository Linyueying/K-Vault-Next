/**
 * 元数据写入的一致性测试：**改完必须能被读侧读到**。
 *
 * ============================================================================
 * 本套件锁住的是一个真实存在的 bug
 * ============================================================================
 *
 * `editName`（改文件名）与 `move-folder`（改所在目录）此前**只写 KV**：
 *
 *     await env.img_url.put(kvKey, '', { metadata });   // 只改了 KV
 *
 * 而读侧 `getRecordWithKey` 是 **D1 优先**。于是 D1 绑定后会出现：
 *
 *     用户改名 → 接口返回 {success: true, fileName: "新名字"}
 *     → 刷新列表 → 还是旧名字（因为读的是 D1，D1 从未被更新）
 *
 * 这是"写侧与读侧走了不同的事实来源"，功能测试很难发现 —— 接口响应是对的，
 * 只有"下一次读"才暴露。所以断言必须**跨接口**：写完之后用读侧路径取回。
 *
 * ⚠️ 这类 bug 还有一个隐蔽的变体：D1 的 `files.id` 是**剥离存储前缀后的
 * 裸 ID**（`r2:photo.png` → `photo.png`）。若用 kvKey 当主键去 UPDATE，
 * 会更新 0 行且**不报错** —— 接口照样返回成功。因此本套件专门有一条
 * 「用 kvKey 定位会失败」的反向断言，把这个陷阱钉住。
 *
 * ============================================================================
 * 覆盖
 * ============================================================================
 *
 *   [1] editName：写后读侧能读到新名（跨接口一致性）
 *   [2] editName：D1 可用时确实更新了 D1（不是只写 KV）
 *   [3] ★ 陷阱：用 kvKey 当 D1 主键会更新 0 行（必须用裸 ID）
 *   [4] editName：D1 未绑定 → 回落 KV（等价回滚）
 *   [5] editName：不存在的 ID → 404
 *   [6] move-folder：改目录后读侧能读到新路径
 *   [7] move-folder：批量移动逐个生效，未找到的进 notFound
 *   [8] updateFileMetadataFields：只更新显式字段（不整行覆盖）
 *   [9] 改名不影响 folderPath（字段隔离）
 *  [10] 移动不影响 fileName（字段隔离）
 *
 * 运行：node scripts/test-metadata-write-d1.mjs
 */
import { onRequest as editNameHandler } from '../functions/api/manage/editName/[id].js';
import { onRequestPost as moveFolderHandler } from '../functions/api/manage/files/move-folder.js';
import { putRecordIndex, getRecordWithKey } from '../functions/utils/file-record.js';
import { updateFileMetadataFields } from '../functions/utils/metadata-d1.js';
import { makeMigratedEnv } from './test-utils.mjs';

import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { onRequest as moveRootMiddleware } from '../functions/_middleware.js';
import { onRequest as moveManageMiddleware } from '../functions/api/manage/_middleware.js';
import { readAdminOptions } from './test-utils.mjs';

let pass = 0;
let fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

/** KV 替身：底层一律存字符串，与真实 KV 一致。 */
function makeKv() {
  const store = new Map();
  const stats = { get: 0, put: 0, delete: 0, list: 0, getWithMetadata: 0 };
  return {
    _store: store,
    _stats: stats,
    async get(key, opts) {
      stats.get += 1;
      if (!store.has(key)) return null;
      const raw = store.get(key);
      return opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async getWithMetadata(key) {
      stats.getWithMetadata += 1;
      if (!store.has(key)) return null;
      return JSON.parse(store.get(key));
    },
    async put(key, value, opts) {
      stats.put += 1;
      store.set(key, JSON.stringify({
        value: value ?? '',
        metadata: opts?.metadata ?? null,
      }));
    },
    async delete(key) { stats.delete += 1; store.delete(key); },
    async list({ prefix = '' } = {}) {
      stats.list += 1;
      return {
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

/** 造一条真实形态的文件记录（走 putRecordIndex，ID 会被剥前缀）。 */
async function seed(env, { kvKey, fileName = 'orig.png', folderPath = null }) {
  await putRecordIndex(env, kvKey, {
    metadata: {
      fileName,
      fileSize: 2048,
      TimeStamp: 1700000000000,
      storageType: 'r2',
      storage: 'r2',
      r2Key: `obj/${fileName}`,
      folderPath: folderPath ?? undefined,
    },
  });
}

/** 造一个 editName 的请求上下文。 */
function editCtx(env, id, newName) {
  return {
    request: new Request(`https://x.test/api/manage/editName/${encodeURIComponent(id)}?newName=${encodeURIComponent(newName)}`),
    params: { id: encodeURIComponent(id) },
    env,
  };
}

/** 造一个 move-folder 的请求上下文。 */
function moveCtx(env, ids, targetFolderPath) {
  return {
    request: new Request('https://x.test/api/manage/files/move-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, targetFolderPath }),
    }),
    params: {},
    env,
  };
}

/** 直接从 D1 读裸 ID 那行。 */
function d1Row(env, bareId) {
  return env._db.prepare('SELECT file_name, folder_path FROM files WHERE id = ?').get(bareId);
}

// ============================================================================
console.log('[1] editName：写后读侧能读到新名（跨接口一致性）');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:photo.png', fileName: 'old.png' });

  const res = await editNameHandler(editCtx(env, 'r2:photo.png', 'new.png'));
  const body = await res.json();
  check('[1] 改名返回 200', res.status === 200, JSON.stringify(body));
  check('[1] 响应里的 fileName 是新名', body.fileName === 'new.png', body.fileName);

  // ★ 核心：用**读侧路径**再取一次，必须看到新名字。
  // 这正是 bug 之前会失败的地方 —— 接口说成功了，读侧还是旧名。
  const { record } = await getRecordWithKey(env, 'r2:photo.png');
  check('[1] ★ 读侧能看到新名字（跨接口一致）',
    record?.metadata?.fileName === 'new.png',
    `读回 ${record?.metadata?.fileName}`);
}

// ============================================================================
console.log('[2] editName：D1 可用时确实更新了 D1');
{
  const base = makeMigratedEnv();
  const listKv = makeKv();
  const env = { ...base, img_url: listKv };
  await seed(env, { kvKey: 'r2:a.png', fileName: 'a.png' });

  const before = d1Row(env, 'a.png');
  check('[2] 前置：D1 里是旧名', before.file_name === 'a.png');

  await editNameHandler(editCtx(env, 'r2:a.png', 'renamed.png'));

  const after = d1Row(env, 'a.png');
  check('[2] ★ D1 里的 file_name 已更新', after.file_name === 'renamed.png',
    String(after.file_name));
  check('[2] KV 也同步写了（P3 前保持双写）', listKv._stats.put > 0,
    `put=${listKv._stats.put}`);
}

// ============================================================================
console.log('[3] ★ 陷阱：用 kvKey 当 D1 主键会静默更新 0 行');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:trap.png', fileName: 'trap.png' });

  // D1 的 id 是裸 ID；用带前缀的 kvKey 去 UPDATE 匹配不到任何行，
  // 而且**不报错** —— 这正是最容易写出"接口成功但数据没改"的原因。
  const withPrefix = await updateFileMetadataFields(env, 'r2:trap.png', { fileName: 'nope.png' });
  check('[3] ★ 用 kvKey 定位返回 updated=0', withPrefix.ok === true && withPrefix.updated === 0,
    JSON.stringify(withPrefix));
  check('[3] ★ 且没有报错（静默失败才是危险的）', withPrefix.error === undefined,
    String(withPrefix.error));
  check('[3] 数据确实没被改', d1Row(env, 'trap.png').file_name === 'trap.png');

  // 用裸 ID 才是对的
  const withBare = await updateFileMetadataFields(env, 'trap.png', { fileName: 'yes.png' });
  check('[3] 用裸 ID 定位返回 updated=1', withBare.updated === 1, JSON.stringify(withBare));
  check('[3] 数据被正确修改', d1Row(env, 'trap.png').file_name === 'yes.png');
}

// ============================================================================
console.log('[4] editName：D1 未绑定 → 回落 KV（等价回滚）');
{
  const kv = makeKv();
  const env = { img_url: kv };
  await kv.put('r2:legacy.png', '', {
    metadata: { fileName: 'legacy.png', fileSize: 1, storageType: 'r2', storage: 'r2' },
  });

  const res = await editNameHandler(editCtx(env, 'r2:legacy.png', 'kv-only.png'));
  const body = await res.json();
  check('[4] 无 D1 时改名成功', res.status === 200 && body.fileName === 'kv-only.png',
    JSON.stringify(body));

  const stored = JSON.parse(kv._store.get('r2:legacy.png'));
  check('[4] KV 里的 metadata 已更新', stored.metadata.fileName === 'kv-only.png',
    stored.metadata.fileName);
}

// ============================================================================
console.log('[5] editName：错误处理');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:exists.png', fileName: 'exists.png' });

  const missing = await editNameHandler(editCtx(env, 'r2:ghost.png', 'x.png'));
  check('[5] 不存在的 ID → 404', missing.status === 404, String(missing.status));

  const empty = await editNameHandler(editCtx(env, 'r2:exists.png', ''));
  check('[5] 空名字 → 400', empty.status === 400, String(empty.status));

  const tooLong = await editNameHandler(editCtx(env, 'r2:exists.png', 'x'.repeat(200)));
  check('[5] 超长名字 → 400', tooLong.status === 400, String(tooLong.status));
}

// ============================================================================
console.log('[6] move-folder：改目录后读侧能读到新路径');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:m.png', fileName: 'm.png' });

  const res = await moveFolderHandler(moveCtx(env, ['r2:m.png'], 'photos/2024'));
  const body = await res.json();
  check('[6] 移动返回成功', res.status === 200 && body.moved === 1, JSON.stringify(body));

  const { record } = await getRecordWithKey(env, 'r2:m.png');
  check('[6] ★ 读侧能看到新目录路径',
    record?.metadata?.folderPath === 'photos/2024',
    String(record?.metadata?.folderPath));

  const row = d1Row(env, 'm.png');
  check('[6] D1 里的 folder_path 已更新', row.folder_path === 'photos/2024',
    String(row.folder_path));

  // 目录标记也要落到 D1（否则目录树里看不到这个空目录）
  const marker = base._db.prepare('SELECT id FROM files WHERE id = ?').get('folder:photos/2024');
  check('[6] ★ 目录标记已落到 D1', Boolean(marker), '未找到 folder:photos/2024');
}

// ============================================================================
console.log('[7] move-folder：批量移动与 notFound');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:x1.png', fileName: 'x1.png' });
  await seed(env, { kvKey: 'r2:x2.png', fileName: 'x2.png' });

  const res = await moveFolderHandler(
    moveCtx(env, ['r2:x1.png', 'r2:x2.png', 'r2:nope.png'], 'archive')
  );
  const body = await res.json();
  check('[7] 移动了 2 个', body.moved === 2, JSON.stringify(body));
  check('[7] 未找到的进了 notFound', body.notFound.length === 1 && body.notFound[0] === 'r2:nope.png',
    JSON.stringify(body.notFound));

  check('[7] 两个都到新目录',
    d1Row(env, 'x1.png').folder_path === 'archive' && d1Row(env, 'x2.png').folder_path === 'archive');

  // 全部找不到 → 404 且不改动任何东西
  const none = await moveFolderHandler(moveCtx(env, ['r2:ghost1.png'], 'archive'));
  check('[7] 全部未找到 → 404', none.status === 404, String(none.status));

  const emptyIds = await moveFolderHandler(moveCtx(env, [], 'archive'));
  check('[7] 空 ids → 400', emptyIds.status === 400, String(emptyIds.status));
}

// ============================================================================
console.log('[8] updateFileMetadataFields：只更新显式字段');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:iso.png', fileName: 'iso.png', folderPath: 'keep/me' });

  // 只改 fileName
  await updateFileMetadataFields(env, 'iso.png', { fileName: 'only-name.png' });
  let row = d1Row(env, 'iso.png');
  check('[8] fileName 已改', row.file_name === 'only-name.png');
  check('[8] ★ folderPath 未被清空（未提及的字段保持原值）',
    row.folder_path === 'keep/me', String(row.folder_path));

  // 只改 folderPath
  await updateFileMetadataFields(env, 'iso.png', { folderPath: 'elsewhere' });
  row = d1Row(env, 'iso.png');
  check('[8] folderPath 已改', row.folder_path === 'elsewhere');
  check('[8] ★ fileName 未被清空', row.file_name === 'only-name.png', String(row.file_name));

  // 空 patch 不产生 UPDATE
  const noop = await updateFileMetadataFields(env, 'iso.png', {});
  check('[8] 空 patch → updated=0 且不报错', noop.ok === true && noop.updated === 0,
    JSON.stringify(noop));

  // 非白名单字段被忽略
  await updateFileMetadataFields(env, 'iso.png', { fileSize: 999999, storage: 'hacked' });
  const after = base._db.prepare('SELECT file_name, folder_path FROM files WHERE id = ?').get('iso.png');
  check('[8] 非白名单字段不会写入（fileSize/storage 被忽略）',
    after.file_name === 'only-name.png' && after.folder_path === 'elsewhere',
    JSON.stringify(after));
}

// ============================================================================
console.log('[9] 字段隔离：改名不影响目录，移动不影响文件名');
{
  const base = makeMigratedEnv();
  const env = { ...base, img_url: makeKv() };
  await seed(env, { kvKey: 'r2:both.png', fileName: 'both.png', folderPath: 'start/here' });

  await editNameHandler(editCtx(env, 'r2:both.png', 'renamed-only.png'));
  let { record } = await getRecordWithKey(env, 'r2:both.png');
  check('[9] 改名后目录不变', record?.metadata?.folderPath === 'start/here',
    String(record?.metadata?.folderPath));

  await moveFolderHandler(moveCtx(env, ['r2:both.png'], 'moved/there'));
  ({ record } = await getRecordWithKey(env, 'r2:both.png'));
  check('[9] 移动后名字不变', record?.metadata?.fileName === 'renamed-only.png',
    String(record?.metadata?.fileName));
  check('[9] 移动后目录已变', record?.metadata?.folderPath === 'moved/there',
    String(record?.metadata?.folderPath));
}

// ============================================================================
console.log('[10] D1 写入失败 → 回落 KV，不阻断操作');
{
  const base = makeMigratedEnv();
  const kv = makeKv();
  // D1 可用但 UPDATE 会失败（模拟表被改坏）
  const flakyDb = {
    prepare(sql) {
      if (/^UPDATE files/i.test(sql.replace(/\s+/g, ' '))) {
        throw new Error('table is locked');
      }
      return base.DB.prepare(sql);
    },
  };
  const env = { DB: flakyDb, img_url: kv, _db: base._db };
  await seed({ ...base, img_url: kv }, { kvKey: 'r2:flaky.png', fileName: 'flaky.png' });

  const res = await editNameHandler(editCtx(env, 'r2:flaky.png', 'fallback.png'));
  const body = await res.json();
  check('[10] ★ D1 写入失败时仍返回成功（回落 KV）', res.status === 200 && body.fileName === 'fallback.png',
    JSON.stringify(body));

  const stored = JSON.parse(kv._store.get('r2:flaky.png'));
  check('[10] KV 兜底确实写了新名', stored.metadata.fileName === 'fallback.png',
    stored.metadata.fileName);
}

// Ordinary authenticated D1 batch move only. The test fixtures contain
// synthetic metadata and never touch physical/provider objects.
console.log('\n[11] 权威普通 move-folder：主移动及目录标记分别确认');
const confirmedTarget = 'A%_/目标';
const confirmedMarker = 'folder:' + confirmedTarget;

async function moveFixture() {
  const env={...makeMigratedEnv(),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-only',DISABLE_RATE_LIMIT:'true'};
  const db=env._db,kv=new Map();
  const trace={main:[],markers:0,markerReads:0,kvWrites:[],kvLists:0,faultMain:null,faultMarker:null,faultMarkerRead:null,faultAlias:null,interleave:null};
  env.img_url={
    get:async(k,type)=>{const value=kv.get(k)?.value??null;return type==='json'&&value!==null?JSON.parse(value):value},
    getWithMetadata:async key=>kv.get(key)||{value:null,metadata:null},
    put:async(key,value,{metadata}={})=>{kv.set(key,{value,metadata});trace.kvWrites.push(key)},
    delete:async key=>kv.delete(key),
    list:async()=>{trace.kvLists++;return{keys:[],list_complete:true}},
  };
  if(!(await ensureSchema(env)).ok)throw Error('fixture schema unavailable');
  db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'move-fixture','{}',1)").run();
  await env.img_url.put('config:d1-migration','move-fixture');
  await recordD1Authority(env,'move-fixture');
  await env.img_url.delete('config:d1-migration');
  await requireOperationalD1(env);
  trace.kvWrites=[];
  for(const [id,storage,key,extra] of [
    ['one','r2','r2:one',{storageNode:'fixture-node',contentVersion:'v1'}],
    ['two','telegram','telegram:two',{telegramChunked:true,telegramChunks:[{fileId:'p1',size:5},{fileId:'p2',size:7}]}],
  ]) db.prepare(`INSERT INTO files(id,kv_key,storage,storage_key,storage_extra,file_name,file_size,folder_path,uploaded_at,content_sha,share_password_hash,liked)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,key,storage,'fixture-object-'+id,JSON.stringify(extra),
    id+'.bin',12,'source',500,'fixture-sha-'+id,'fixture-metadata-'+id,1);
  const prepare=env.DB.prepare.bind(env.DB);
  env.DB.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql==='SELECT * FROM files WHERE id = ? LIMIT 1'){
      return{bind(...args){const bound=stmt.bind(...args);return{...bound,async first(){
        const r=await bound.first();
        if(trace.interleave?.id===args[0]){const apply=trace.interleave.apply;trace.interleave=null;apply();}
        return r;
      }}}};
    }
    if(sql.startsWith('SELECT id FROM files WHERE is_folder = 0 AND trashed_at IS NULL AND file_name = ?')){
      return{bind(...args){const bound=stmt.bind(...args);return{...bound,async all(){
        const r={success:true,...await bound.all()};return trace.faultAlias?trace.faultAlias(r):r;
      }}}};
    }
    if(sql.startsWith('UPDATE files SET folder_path =')){
      return{bind(...args){const bound=stmt.bind(...args);return{...bound,async run(){
        const id=args[2];trace.main.push(id);
        return trace.faultMain?trace.faultMain(id,()=>bound.run()):bound.run();
      }}}};
    }
    if(sql.trimStart().startsWith('INSERT INTO files (')){
      return{bind(...args){const bound=stmt.bind(...args);if(args[0]!==confirmedMarker)return bound;
        return{...bound,async run(){trace.markers++;return trace.faultMarker?trace.faultMarker(()=>bound.run()):bound.run();}};
      }};
    }
    if(sql.includes('SELECT id, kv_key, is_folder, folder_path, trashed_at FROM files')){
      return{bind(...args){const bound=stmt.bind(...args);return{...bound,async all(){
        trace.markerReads++;
        const r={success:true,...await bound.all()};return trace.faultMarkerRead?trace.faultMarkerRead(r):r;
      }}}};
    }
    return stmt;
  };
  const moveBody=async(body,root=false)=>{
    const request=new Request('https://synthetic.invalid/api/manage/files/move-folder',{
      method:'POST',headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-only'),'Content-Type':'application/json',Origin:'https://synthetic.invalid'},
      body:JSON.stringify(body),
    });
    const ctx={env,request,data:{}};ctx.next=()=>moveFolderHandler(ctx);
    const manage=()=>moveManageMiddleware[0]({...ctx,next:()=>moveManageMiddleware[1](ctx)});
    const response=root?await moveRootMiddleware({...ctx,next:manage}):await manage();
    return {status:response.status,body:await response.json(),cache:response.headers.get('Cache-Control')};
  };
  const move=(ids=['r2:one','telegram:two'],target=confirmedTarget)=>moveBody({ids,targetFolderPath:target});
  return{env,trace,move,moveBody,kv};
}
const moveRow=(env,id)=>env._db.prepare('SELECT * FROM files WHERE id=?').get(id);
const moveOtherFields=row=>JSON.stringify(Object.fromEntries(Object.entries(row||{}).filter(([k])=>k!=='folder_path'&&k!=='updated_at')));
const unconfirmedMove=(r,moved,stage)=>r.status===503&&r.body.success===false&&r.body.error==='D1_UNAVAILABLE'&&
  r.cache?.includes('no-store')&&r.body.moved===moved&&r.body.targetFolderPath===confirmedTarget&&
  r.body.folderMarkerConfirmed===false&&r.body.message?.includes('刷新')&&r.body.message?.includes(String(moved))&&
  r.body.stage===stage;
function seedExistingMoveMarker(env,{isFolder=1,key=null,trashedAt=null}={}){
  env._db.prepare(`INSERT INTO files(id,kv_key,is_folder,storage,storage_key,storage_extra,file_name,folder_path,uploaded_at,created_at,updated_at,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(confirmedMarker,key,isFolder,isFolder?'folder':'r2','fixture-history','{}',confirmedTarget,confirmedTarget,11,12,13,trashedAt);
}

{
  const {env,trace,move}=await moveFixture();
  const before=['one','two'].map(id=>moveOtherFields(moveRow(env,id)));
  const normal=await move(['doc:one','two.bin','missing']);
  check('正常存储别名、唯一文件名、缺失项及Unicode/%/_目标：原成功响应与主移动/标记保留',
    normal.status===200&&normal.body.moved===2&&normal.body.requested===3&&normal.body.notFound?.join(',')==='missing'&&
    ['one','two'].every((id,i)=>moveRow(env,id).folder_path===confirmedTarget&&moveOtherFields(moveRow(env,id))===before[i])&&
    moveRow(env,confirmedMarker)?.is_folder===1&&trace.main.join(',')==='one,two'&&trace.markers===1&&trace.kvWrites.length===0&&trace.kvLists===0);
  const marker=JSON.stringify(moveRow(env,confirmedMarker));
  const same=await move(['r2:one','telegram:two']);
  check('已在目标的合法同目录移动保持200，历史标记不改写，确认每项及精确existing marker',
    same.status===200&&same.body.moved===2&&trace.main.join(',')==='one,two,one,two'&&
    trace.markers===2&&trace.markerReads===1&&JSON.stringify(moveRow(env,confirmedMarker))===marker);
  const toRoot=await move(['r2:one','telegram:two'],'');
  check('移根保持原成功语义、不新增标记，原目录空后显式标记保留',
    toRoot.status===200&&toRoot.body.moved===2&&trace.markers===2&&
    moveRow(env,'one').folder_path===''&&moveRow(env,'two').folder_path===''&&JSON.stringify(moveRow(env,confirmedMarker))===marker);
  const none=await move(['missing']);
  check('全部确认缺失时原404/moved0/notFound保留，无标记写入或旧KV fallback',
    none.status===404&&none.body.moved===0&&none.body.notFound?.join(',')==='missing'&&trace.markers===2&&trace.kvWrites.length===0);
  env._db.close();
}
{
  const cases=[
    ['真实 SQLite marker 失败',(_,env)=>env._db.exec("CREATE TRIGGER fixture_fail_marker BEFORE INSERT ON files WHEN NEW.is_folder=1 BEGIN SELECT RAISE(ABORT,'fixture marker failure'); END"),false],
    ['marker 否定回执未执行',trace=>{trace.faultMarker=()=>({success:false,meta:{changes:0}})},false],
    ['marker 缺成功标记未执行',trace=>{trace.faultMarker=()=>({meta:{changes:1}})},false],
    ['marker 回复丢失未执行',trace=>{trace.faultMarker=()=>undefined},false],
    ['marker 确认0但实际无existing marker',trace=>{trace.faultMarker=()=>({success:true,meta:{changes:0}})},false],
    ['marker 实际提交后回复丢失',trace=>{trace.faultMarker=async work=>{await work();throw Error('fixture receipt lost')}},true],
    ['marker 实际提交后计数未知',trace=>{trace.faultMarker=async work=>{await work();return{success:true,meta:{}}}},true],
  ];
  for(const [label,setup,markerExists] of cases){
    const {env,trace,move,kv}=await moveFixture();
    const before=['one','two'].map(id=>moveOtherFields(moveRow(env,id)));
    setup(trace,env);
    const r=await move();
    check(label+' → 503/no-store、已确认移动2、marker未确认，无重复/回滚/旧KV补写',
      unconfirmedMove(r,2,'marker')&&trace.main.join(',')==='one,two'&&trace.markers===1&&
      Boolean(moveRow(env,confirmedMarker))===markerExists&&!kv.has(confirmedMarker)&&trace.kvWrites.length===0&&
      ['one','two'].every((id,i)=>moveRow(env,id).folder_path===confirmedTarget&&moveOtherFields(moveRow(env,id))===before[i]),
      JSON.stringify({status:r.status,moved:r.body.moved,marker:Boolean(moveRow(env,confirmedMarker)),legacy:kv.has(confirmedMarker)}));
    env._db.close();
  }
}
{
  for(const [label,options,fault,ok] of [
    ['已有合法历史标记',{},null,true],
    ['已有标记读取否定',{},r=>({...r,success:false}),false],
    ['已有标记缺回执',{},r=>({results:r.results}),false],
    ['已有标记读取异常',{},()=>{throw Error('fixture marker query failed')},false],
    ['同ID非目录冲突记录',{isFolder:0,key:confirmedMarker},null,false],
    ['已回收历史标记',{trashedAt:1000},null,false],
  ]){
    const {env,trace,move}=await moveFixture();
    seedExistingMoveMarker(env,options);
    const before=JSON.stringify(moveRow(env,confirmedMarker));
    trace.faultMarkerRead=fault;
    const r=await move();
    check(label+' → 只认可精确现存活跃标记，保留历史字段/冲突行，不反写KV',
      (ok?r.status===200&&r.body.moved===2:unconfirmedMove(r,2,'marker'))&&
      trace.markers===1&&trace.markerReads===1&&JSON.stringify(moveRow(env,confirmedMarker))===before&&trace.kvWrites.length===0,
      JSON.stringify({status:r.status,moved:r.body.moved,markerReads:trace.markerReads,unchanged:JSON.stringify(moveRow(env,confirmedMarker))===before}));
    env._db.close();
  }
}
{
  const cases=[
    ['第一主写未执行但否定回执声称1',trace=>{trace.faultMain=(id,work)=>id==='one'?{success:false,meta:{changes:1}}:work()},0,['source','source'],['one']],
    ['第一主写成功标记缺失',trace=>{trace.faultMain=(id,work)=>id==='one'?{meta:{changes:1}}:work()},0,['source','source'],['one']],
    ['第一主写变化量异常2',trace=>{trace.faultMain=(id,work)=>id==='one'?{success:true,meta:{changes:2}}:work()},0,['source','source'],['one']],
    ['第二主写实际提交后丢回复',trace=>{trace.faultMain=async(id,work)=>{const r=await work();return id==='two'?undefined:r}},1,[confirmedTarget,confirmedTarget],['one','two']],
    ['第二主写异常未提交',trace=>{trace.faultMain=async(id,work)=>{if(id==='two')throw Error('fixture unavailable');return work()}},1,[confirmedTarget,'source'],['one','two']],
  ];
  for(const [label,setup,confirmed,paths,attempts] of cases){
    const {env,trace,move}=await moveFixture();
    const before=['one','two'].map(id=>moveOtherFields(moveRow(env,id)));
    setup(trace);
    const r=await move();
    check(label+' → 503精确已确认计数、停止后续、不建marker、不重复或回滚',
      unconfirmedMove(r,confirmed,'file')&&trace.main.join(',')===attempts.join(',')&&trace.markers===0&&trace.kvWrites.length===0&&
      ['one','two'].every((id,i)=>moveRow(env,id).folder_path===paths[i]&&moveOtherFields(moveRow(env,id))===before[i]),
      JSON.stringify({status:r.status,moved:r.body.moved,paths:['one','two'].map(id=>moveRow(env,id).folder_path)}));
    env._db.close();
  }
}
{
  const {env,trace,move}=await moveFixture();
  let concurrent;
  trace.interleave={id:'two',apply(){
    env._db.prepare(`UPDATE files SET file_name='new-name',content_sha='new-sha',storage_key='new-locator',
      storage_extra=?,share_password_hash='new-fixture-metadata',liked=0 WHERE id='two'`)
      .run(JSON.stringify({telegramChunked:true,telegramChunks:[{fileId:'new-fixture-part',size:12}]}));
    concurrent=moveOtherFields(moveRow(env,'two'));
  }};
  const r=await move();
  check('并发修改其它字段后主移动只更新目录，完整保留名字/哈希/locator/manifest/保护字段',
    r.status===200&&r.body.moved===2&&moveOtherFields(moveRow(env,'two'))===concurrent);
  env._db.close();
}
{
  const {env,trace,move}=await moveFixture();
  trace.interleave={id:'one',apply(){env._db.prepare("UPDATE files SET kv_key='s3:one',uploaded_at=501 WHERE id='one'").run()}};
  const r=await move();
  check('读后身份已变化的确认0行停止，不移动新状态或重建marker',
    unconfirmedMove(r,0,'file')&&moveRow(env,'one').folder_path==='source'&&moveRow(env,'two').folder_path==='source'&&
    trace.main.join(',')==='one'&&trace.markers===0&&trace.kvWrites.length===0);
  env._db.close();
}
{
  const {env,trace,move}=await moveFixture();
  trace.faultAlias=r=>({...r,success:false});
  const r=await move(['one.bin']);
  check('唯一文件名查询的否定回执不是确认别名或空结果，不执行任何主写',
    unconfirmedMove(r,0,'file')&&trace.main.length===0&&trace.markers===0&&trace.kvWrites.length===0);
  env._db.close();
}

console.log('\n[12] 普通批量移动：描述对象是一个逻辑目标，别名写前复核');
const requestMove=(moveBody,body)=>moveBody({...body,targetFolderPath:confirmedTarget},true);
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='two' WHERE id='one'").run();
  const untouched=JSON.stringify(moveRow(env,'two'));
  const original=moveOtherFields(moveRow(env,'one'));
  // Same payload produced by classic moveTo(): actual key, ID and display name are not three files.
  const r=await requestMove(moveBody,{ids:['one'],files:[{
    id:'one',name:'r2:one',key:'r2:one',fileName:'two',metadata:{id:'one',fileName:'two'}
  }]});
  check('普通根入口 classic 描述与 ids 只移动所选一项，显示名等于另一 ID 不移动相邻文件',
    r.status===200&&r.body.requested===1&&r.body.moved===1&&r.body.notFound?.length===0&&
    trace.main.join(',')==='one'&&JSON.stringify(moveRow(env,'two'))===untouched&&
    moveRow(env,'one').folder_path===confirmedTarget&&moveOtherFields(moveRow(env,'one'))===original&&
    trace.kvWrites.length===0&&trace.kvLists===0,
    JSON.stringify({status:r.status,requested:r.body.requested,moved:r.body.moved,actualWrites:trace.main}));
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  const r=await requestMove(moveBody,{ids:['one','r2:one','one.bin','missing'],files:[{key:'telegram:two',metadata:{fileName:'one'}}]});
  check('ids 与 files 合法并集、不同别名按实际 D1 id 去重，缺失与重复分别报告',
    r.status===200&&r.body.requested===3&&r.body.moved===2&&r.body.notFound?.join(',')==='missing'&&
    r.body.duplicates?.join(',')==='r2:one,one.bin'&&trace.main.join(',')==='one,two',
    JSON.stringify({status:r.status,requested:r.body.requested,moved:r.body.moved,actualWrites:trace.main}));
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='missing-stable' WHERE id='two'").run();
  const before=JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const r=await requestMove(moveBody,{ids:['missing-stable'],files:[{id:'missing-stable',name:'r2:one',metadata:{fileName:'one.bin'}}]});
  check('明确缺失ID不会按同名猜测或改动描述附带名称，原404且无任何写入',
    r.status===404&&r.body.moved===0&&r.body.requested===1&&r.body.notFound?.join(',')==='missing-stable'&&
    trace.main.length===0&&trace.markers===0&&trace.kvWrites.length===0&&
    JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all())===before);
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='one' WHERE id='two'").run();
  const untouched=JSON.stringify(moveRow(env,'one'));
  const r=await requestMove(moveBody,{files:[{metadata:{fileName:'one'}}]});
  check('无稳定ID且仅含 metadata.fileName 的旧描述按名称查询，不误命中同文本ID',
    r.status===200&&r.body.moved===1&&r.body.requested===1&&trace.main.join(',')==='two'&&
    moveRow(env,'two').folder_path===confirmedTarget&&JSON.stringify(moveRow(env,'one'))===untouched);
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='one' WHERE id='two'").run();
  const r=await requestMove(moveBody,{ids:['one'],files:[{id:'one'},{metadata:{fileName:'one'}}]});
  check('同文本明确ID和明确filename是两个不同目标：真实行不同则均移动',
    r.status===200&&r.body.moved===2&&r.body.requested===2&&r.body.duplicates?.length===0&&trace.main.join(',')==='one,two');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='one' WHERE id='one'").run();
  const r=await requestMove(moveBody,{ids:['one'],files:[{id:'one'},{metadata:{fileName:'one'}}]});
  check('同文本明确ID和明确filename解析到同一行时只写一次并报告重复',
    r.status===200&&r.body.moved===1&&r.body.requested===1&&r.body.duplicates?.join(',')==='one'&&trace.main.join(',')==='one');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  const literal='资料%252f_.txt';
  env._db.prepare("UPDATE files SET file_name=? WHERE id='one'").run(literal);
  env._db.prepare("UPDATE files SET file_name='missing-url' WHERE id='two'").run();
  const r=await requestMove(moveBody,{ids:['r2:missing-url','https%3A%2F%2Fsynthetic.invalid%2Ffile%2Fmissing-url'],files:[{metadata:{fileName:literal}}]});
  check('明确缺失存储key或编码URL不回退同名；filename-only字面Unicode/%/_不额外URL解码',
    r.status===200&&r.body.requested===3&&r.body.moved===1&&r.body.notFound?.join(',')==='r2:missing-url,missing-url'&&
    trace.main.join(',')==='one'&&moveRow(env,'two').folder_path==='source');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("UPDATE files SET file_name='same.txt' WHERE id IN ('one','two')").run();
  const before=JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const ambiguous=await requestMove(moveBody,{ids:['same.txt']});
  check('模糊纯文件名拒绝而非猜中，保存两条同名文件原样',
    ambiguous.status===404&&ambiguous.body.notFound?.join(',')==='same.txt'&&trace.main.length===0&&
    JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all())===before);
  const explicit=await requestMove(moveBody,{ids:['one','two']});
  check('显式不同ID的同名文件仍然可以一起合法移动',
    explicit.status===200&&explicit.body.requested===2&&explicit.body.moved===2&&trace.main.join(',')==='one,two');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  trace.faultAlias=r=>{
    // Filename alias resolved, then an independent ordinary rename changes the selected name.
    env._db.prepare("UPDATE files SET file_name='renamed.bin' WHERE id='one'").run();
    env._db.prepare("UPDATE files SET file_name='one.bin' WHERE id='two'").run();
    trace.faultAlias=null;
    return r;
  };
  const r=await requestMove(moveBody,{ids:['one.bin']});
  check('唯一别名读后并发换名，不误移动旧选择或新的同名者，不建目标marker',
    unconfirmedMove(r,0,'file')&&r.body.changedId==='one.bin'&&trace.main.length<=1&&trace.markers===0&&
    moveRow(env,'one').folder_path==='source'&&moveRow(env,'one').file_name==='renamed.bin'&&
    moveRow(env,'two').folder_path==='source'&&moveRow(env,'two').file_name==='one.bin',
    JSON.stringify({status:r.status,moved:r.body.moved,actualWrites:trace.main}));
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  trace.interleave={id:'one',apply(){env._db.prepare("UPDATE files SET file_name='one.bin' WHERE id='two'").run()}};
  const r=await requestMove(moveBody,{ids:['one.bin']});
  check('点读仍唯一、最终UPDATE前新增同名者必须原子阻止写入',
    unconfirmedMove(r,0,'file')&&r.body.changedId==='one.bin'&&trace.main.join(',')==='one'&&trace.markers===0&&
    ['one','two'].every(id=>moveRow(env,id).folder_path==='source')&&trace.kvWrites.length===0);
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  trace.interleave={id:'one',apply(){
    env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at) VALUES('one.bin','r2:one.bin','r2','different.txt','source',501)").run();
  }};
  const r=await requestMove(moveBody,{ids:['one.bin']});
  check('裸别名解析后并发出现优先的精确ID，原子复核不再移动旧名称选择',
    unconfirmedMove(r,0,'file')&&r.body.changedId==='one.bin'&&trace.main.join(',')==='one'&&trace.markers===0&&
    moveRow(env,'one').folder_path==='source'&&moveRow(env,'one.bin').folder_path==='source');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at) VALUES('third','r2:third','r2','one','source',500)").run();
  trace.faultMain=async(id,work)=>id==='two'?undefined:work();
  const r=await requestMove(moveBody,{ids:['one','two'],files:[{id:'one'},{metadata:{fileName:'one'}}]});
  check('同文本明确两种模式保留目标顺序：前一项未知不会提前处理后一名称描述',
    unconfirmedMove(r,1,'file')&&r.body.requested===3&&r.body.unconfirmedId==='two'&&trace.main.join(',')==='one,two'&&
    moveRow(env,'one').folder_path===confirmedTarget&&moveRow(env,'third').folder_path==='source');
  env._db.close();
}
{
  const {env,trace,moveBody}=await moveFixture();
  trace.faultMain=async(id,work)=>{if(id==='two'){await work();return undefined}return work()};
  const r=await requestMove(moveBody,{ids:['one','r2:one','two','not-processed']});
  check('重复别名不重复写；第二文件已执行但回执未知，计数仅含确定项且后续未试、不补标记',
    unconfirmedMove(r,1,'file')&&r.body.requested===3&&r.body.duplicates?.join(',')==='r2:one'&&
    r.body.notFound?.length===0&&r.body.unconfirmedId==='two'&&trace.main.join(',')==='one,two'&&trace.markers===0&&
    ['one','two'].every(id=>moveRow(env,id).folder_path===confirmedTarget)&&trace.kvWrites.length===0);
  env._db.close();
}

// Exercise the shipped ordinary UI and its existing unknown transfer state.
// The shared error helper historically prioritizes the string error code.
{
  const calls=[], finished=[], toasts=[];
  let refreshes=0, cleared=0, rejected;
  const reply={ success:false, error:'D1_UNAVAILABLE',
    message:'已确认移动 1 个文件。目标目录标记未确认。请刷新文件列表核对后再操作，不要直接重复移动。',
    moved:1, requested:2, stage:'marker', folderMarkerConfirmed:false };
  let response={ok:false,status:503,json:async()=>reply};
  const task={finish:state=>finished.push(state)};
  const {methods}=readAdminOptions({
    window:{KVaultTransferCenter:{begin:()=>task}},
    KVault:{errorMessage:(payload,fallback)=>payload.error||fallback},
    fetch:async(url,options)=>{calls.push({url,options});return response},
  });
  const app={...methods,refresh:async()=>{refreshes++},clearSelection:()=>{cleared++},showToast:(...args)=>toasts.push(args)};
  const files=[{id:'one',name:'r2:one',metadata:{fileName:'one.bin',folderPath:'source'}},
    {id:'two',name:'telegram:two',metadata:{fileName:'two.bin',folderPath:'source'}}];
  try{await methods.moveTo.call(app,files,confirmedTarget)}catch(e){rejected=e.message}
  check('普通移动 UI 显示已确认数量和刷新核对提示，传输状态unknown、不重复提交、不清选择或改本地路径',
    calls.length===1&&calls[0].url==='/api/manage/files/move-folder'&&finished.length===1&&
    finished[0].status==='unknown'&&finished[0].detail===reply.message&&rejected===reply.message&&
    refreshes===0&&cleared===0&&toasts.length===0&&files.every(f=>f.metadata.folderPath==='source'));
  try{await methods.requestMoveStep.call(app,task,'/api/manage/folders',{})}catch(e){rejected=e.message}
  check('其它目录/R2 移动共用错误处理仍使用原错误优先级',
    calls.length===2&&finished[1].status==='unknown'&&finished[1].detail==='D1_UNAVAILABLE'&&rejected==='D1_UNAVAILABLE');
  response={ok:true,status:200,json:async()=>({success:true,requested:2,moved:2,notFound:[]})};
  await methods.moveTo.call(app,files,confirmedTarget);
  check('普通移动成功回执仍执行一次刷新和清选择',
    calls.length===3&&finished[2].status==='done'&&refreshes===1&&cleared===1);
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
