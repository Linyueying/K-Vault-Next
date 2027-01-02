/**
 * Step 7 测试：stats 聚合下推 SQL 后，口径必须与内存版逐字段一致。
 *
 * 背景：`/api/manage/list` 原先为算 stats 要把**全部文件行**取回内存
 * （listAllRecords 按 200 一批 OFFSET 翻页、每批重跑 COUNT(*)，扫描量 O(N²)）。
 * 现在改成 aggregateFileStats() 一条条件聚合 SQL。
 *
 * 这个改动最大的风险不是性能，而是**两条路径口径漂移** —— SQL 版的统计
 * 与内存版差一个，后台面板的数字就错了，而且错得很安静。本套件用「对拍」
 * 守住这一点：同一批数据分别走两条实现，要求逐字段完全相等。
 *
 * 覆盖：
 *   [1] 空表
 *   [2] 单一类型
 *   [3] 混合类型 + 混合存储（对拍核心）
 *   [4] 文件夹标记不得计入（is_folder=1 的行要排除）
 *   [5] 未知 storage 取值不计入 byStorage（与内存版 hasOwnProperty 一致）
 *   [6] file_type 由 inferFileType 推断，与 normalizeKey 的结果一致
 *   [7] storage 筛选：?storage=kv 与 ?storage=telegram 同义
 *   [8] storage 筛选后 total 只数命中的
 *   [9] D1 未绑定 → disabled（调用方回落内存计算）
 *
 * 运行：node scripts/test-stats-aggregate.mjs
 */

import { onRequest } from '../functions/api/manage/list.js';
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { recordD1Authority } from '../functions/utils/d1-authority.js';
import { aggregateFileStats } from '../functions/utils/metadata-d1.js';
import { computeStats, normalizeKey, inferFileType, invalidateFileList, listFilesPage } from '../functions/utils/file-list.js';
import { listAllRecords } from '../functions/utils/file-record.js';
import { makeMigratedEnv } from './test-utils.mjs';

let pass = 0;
let fail = 0;
function check(label, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

/** 直接插一行（绕过业务层）。 */
function rawInsert(env, over = {}) {
  env._db.prepare(
    `INSERT INTO files (id, kv_key, is_folder, storage, storage_key, file_type,
       file_name, file_size, folder_path, uploaded_at, share_slug,
       share_password_hash, share_expires_at, share_max_downloads, share_download_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    over.id, over.kv_key ?? null, over.is_folder ?? 0, over.storage ?? 'r2',
    over.storage_key ?? null, over.file_type ?? null,
    over.file_name ?? 'f.png', over.file_size ?? 100,
    over.folder_path ?? null, over.uploaded_at ?? 1000,
    null, null, null, 0, 0
  );
}

const makeEnv = () => makeMigratedEnv();

/** 走旧路径：全量取回 → normalizeKey → 内存 computeStats。 */
async function statsViaMemory(env, options = {}) {
  const full = await listAllRecords(env, options);
  return computeStats(full.files.map(normalizeKey));
}

console.log('[1] 空表');
{
  const env = makeEnv();
  const a = (await aggregateFileStats(env)).stats;
  const b = await statsViaMemory(env);
  check('total = 0', a.total === 0);
  check('与内存版一致', JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

console.log('[2] 单一类型');
{
  const env = makeEnv();
  rawInsert(env, { id: 'a.png', file_name: 'a.png', file_type: 'image', storage: 'r2' });
  const a = (await aggregateFileStats(env)).stats;
  check('total = 1', a.total === 1);
  check('byType.image = 1', a.byType.image === 1);
  check('byStorage.r2 = 1', a.byStorage.r2 === 1);
  check('与内存版一致', JSON.stringify(a) === JSON.stringify(await statsViaMemory(env)));
}

console.log('[3] 混合类型 + 混合存储（对拍核心）');
{
  const env = makeEnv();
  const rows = [
    ['i1', 'a.jpg', 'image', 'r2'],
    ['i2', 'b.png', 'image', 'telegram'],
    ['v1', 'c.mp4', 'video', 'r2'],
    ['v2', 'd.webm', 'video', 's3'],
    ['a1', 'e.mp3', 'audio', 'discord'],
    ['a2', 'f.flac', 'audio', 'huggingface'],
    ['d1', 'g.pdf', 'document', 'webdav'],
    ['d2', 'h.txt', 'document', 'github'],
    ['d3', 'noext', 'document', 'telegram'],
  ];
  for (const [id, name, ft, st] of rows) {
    rawInsert(env, { id, kv_key: `${st}:${name}`, file_name: name, file_type: ft, storage: st });
  }

  const a = (await aggregateFileStats(env)).stats;
  const b = await statsViaMemory(env);
  check('total = 9', a.total === 9, String(a.total));
  check('byType 分布正确',
    a.byType.image === 2 && a.byType.video === 2 && a.byType.audio === 2 && a.byType.document === 3,
    JSON.stringify(a.byType));
  check('byStorage 分布正确',
    a.byStorage.r2 === 2 && a.byStorage.telegram === 2 && a.byStorage.s3 === 1
      && a.byStorage.discord === 1 && a.byStorage.huggingface === 1
      && a.byStorage.webdav === 1 && a.byStorage.github === 1,
    JSON.stringify(a.byStorage));
  check('★ 与内存版逐字段一致', JSON.stringify(a) === JSON.stringify(b),
    `SQL=${JSON.stringify(a)}\n     内存=${JSON.stringify(b)}`);
}

console.log('[4] 文件夹标记不得计入');
{
  const env = makeEnv();
  rawInsert(env, { id: 'f1', file_name: 'a.png', file_type: 'image', storage: 'r2', folder_path: 'docs' });
  rawInsert(env, {
    id: 'folder:docs', is_folder: 1, storage: 'folder', file_name: 'docs',
    folder_path: 'docs', file_type: 'document',
  });
  rawInsert(env, {
    id: 'folder:empty', is_folder: 1, storage: 'folder', file_name: 'empty',
    folder_path: 'empty', file_type: 'document',
  });
  const a = (await aggregateFileStats(env)).stats;
  check('total = 1（两个标记被排除）', a.total === 1, String(a.total));
  check('folder 存储不计入 byStorage', a.byStorage.telegram === 0 && a.byStorage.r2 === 1,
    JSON.stringify(a.byStorage));
}

console.log('[5] 未知 storage 不计入 byStorage');
{
  const env = makeEnv();
  rawInsert(env, { id: 'x1', file_name: 'a.png', file_type: 'image', storage: 'weird-backend' });
  rawInsert(env, { id: 'x2', file_name: 'b.png', file_type: 'image', storage: 'r2' });
  const a = (await aggregateFileStats(env)).stats;
  const b = await statsViaMemory(env);
  check('total 仍数 2（未知值也算文件）', a.total === 2, String(a.total));
  check('未知值不入任何桶', Object.values(a.byStorage).reduce((s, n) => s + n, 0) === 1);
  check('★ 与内存版一致', JSON.stringify(a) === JSON.stringify(b),
    `SQL=${JSON.stringify(a)}\n     内存=${JSON.stringify(b)}`);
}

console.log('[6] file_type 推断与 normalizeKey 一致');
{
  const cases = [
    ['photo.JPG', 'image'], ['a.png', 'image'], ['clip.MP4', 'video'],
    ['song.mp3', 'audio'], ['notes.txt', 'document'], ['noext', 'document'],
  ];
  for (const [name, expected] of cases) {
    const inferred = inferFileType(`r2:${name}`, { fileName: name });
    const env = makeEnv();
    rawInsert(env, { id: name, kv_key: `r2:${name}`, file_name: name, file_type: inferred, storage: 'r2' });
    const a = (await aggregateFileStats(env)).stats;
    const b = await statsViaMemory(env);
    check(`${name} → ${expected}（SQL 与内存一致）`,
      inferred === expected && JSON.stringify(a) === JSON.stringify(b),
      `inferred=${inferred}`);
  }
}

console.log('[7] storage 筛选：kv 与 telegram 同义');
{
  const env = makeEnv();
  rawInsert(env, { id: 't1', file_name: 'a.png', file_type: 'image', storage: 'telegram' });
  rawInsert(env, { id: 'r1', file_name: 'b.png', file_type: 'image', storage: 'r2' });
  const byKv = (await aggregateFileStats(env, { storage: 'kv' })).stats;
  const byTg = (await aggregateFileStats(env, { storage: 'telegram' })).stats;
  check('total = 1', byKv.total === 1, String(byKv.total));
  check('byStorage.telegram = 1', byKv.byStorage.telegram === 1);
  check('kv 与 telegram 结果相同', JSON.stringify(byKv) === JSON.stringify(byTg));
}

console.log('[8] 筛选 r2 后只数 r2 文件');
{
  const env = makeEnv();
  rawInsert(env, { id: 't1', file_name: 'a.png', file_type: 'image', storage: 'telegram' });
  rawInsert(env, { id: 'r1', file_name: 'b.mp4', file_type: 'video', storage: 'r2' });
  rawInsert(env, { id: 'r2', file_name: 'c.mp3', file_type: 'audio', storage: 'r2' });
  const a = (await aggregateFileStats(env, { storage: 'r2' })).stats;
  const b = await statsViaMemory(env, { storage: 'r2' });
  check('total = 2', a.total === 2, String(a.total));
  check('byType.video=1, audio=1, image=0',
    a.byType.video === 1 && a.byType.audio === 1 && a.byType.image === 0,
    JSON.stringify(a.byType));
  check('★ 与内存版一致', JSON.stringify(a) === JSON.stringify(b),
    `SQL=${JSON.stringify(a)}\n     内存=${JSON.stringify(b)}`);
}

console.log('[9] D1 未绑定 → disabled');
{
  const r = await aggregateFileStats({}, { storage: 'r2' });
  check('disabled = true', r.disabled === true);
  check('stats 为 null', r.stats === null);
}

console.log('[10] 管理列表：统计跟随目录和存储范围，不跟随分页');
{
  const env = makeEnv();
  const records = [
    ['root.txt', 'document', 'r2', null],
    ['a.jpg', 'image', 'r2', 'photos'],
    ['b.jpg', 'image', 'r2', 'photos'],
    ['c.mp3', 'audio', 'telegram', 'photos'],
    ['child.txt', 'document', 'r2', 'photos/child'],
  ];
  for (const [name, type, storage, folder] of records) {
    rawInsert(env, { id:name, kv_key:name, file_name:name, file_type:type, storage, folder_path:folder });
  }
  let kvLists = 0;
  const kv = { async list() {
    kvLists++;
    return {list_complete:true, keys:records.map(([name,,storage,folderPath]) => ({
      name, metadata:{fileName:name, storageType:storage, folderPath, TimeStamp:1000},
    }))};
  }};
  const read = async (bindings, query) => onRequest({
    env:bindings, request:new Request('https://kvault.test/api/manage/list?limit=1&includeStats=1' + query),
  });
  const prepare = env.DB.prepare;
  let failAggregate = false, failFullRead = false;
  env.DB.prepare = sql => {
    if (failAggregate && /COUNT\(\*\) AS total,/i.test(sql)) throw Error('fixture: aggregate unavailable');
    if (failFullRead && /SELECT \* FROM files WHERE/i.test(sql)) {
      const stmt = prepare(sql);
      return { bind(...params) {
        // The requested one-row list page works; only the multi-row recovery query fails.
        if (params.at(-2) > 1) throw Error('fixture: recovery unavailable');
        return stmt.bind(...params);
      }};
    }
    return prepare(sql);
  };
  const d1 = {...env, img_url:{async list() {throw Error('unexpected KV scan on D1 path');}}};
  for (const [query, expected] of [
    ['',5], ['&folderPath=',1], ['&folder=photos',3],
    ['&folderPath=photos&storage=r2&cursor=1',2], ['&folderPath=missing',0],
  ]) {
    const a = await (await read(d1,query)).json();
    const b = await (await read({img_url:kv},query)).json();
    check(`目录统计与 KV 一致：${query || '不指定目录'}`,
      a.source === 'd1' && b.source === 'kv' && a.total === expected &&
      a.stats.total === expected && JSON.stringify(a.stats) === JSON.stringify(b.stats),
      JSON.stringify({total:a.total, stats:a.stats}));
  }
  check('KV 对照确实读取了存储数据', kvLists > 0);
  failAggregate = true;
  const recovered = await (await read(d1,'&folderPath=photos&storage=r2&cursor=1&includeFolders=1')).json();
  check('聚合失败仍统计当前目录全部匹配项，不是当前页或全盘',
    recovered.keys.length === 1 && recovered.total === 2 && recovered.stats.total === 2 &&
    recovered.stats.byType.image === 2 && recovered.stats.byStorage.r2 === 2,
    JSON.stringify(recovered.stats));
  check('请求目录统计不改变完整目录树', recovered.folders.some(node => node.path === 'photos/child'));
  failFullRead = true;
  const unavailable = await read(d1,'&folderPath=photos&storage=r2');
  check('如果完整统计无法恢复，返回禁止缓存的 503 而非用当前页冒充统计',
    unavailable.status === 503 && unavailable.headers.get('Cache-Control')?.includes('no-store'),
    String(unavailable.status));
}

console.log('[10b] 普通根目录分页及统计接受两种历史根目录编码');
{
  const env = { ...makeEnv(), BASIC_USER: 'fixture-admin', BASIC_PASS: 'fixture-pass', DISABLE_RATE_LIMIT: 'true' };
  const kv = new Map();
  let scans = 0;
  env.img_url = {
    async get(key, type) {
      const value = kv.get(key) ?? null;
      return value !== null && (type === 'json' || type?.type === 'json') ? JSON.parse(value) : value;
    },
    async put(key, value) { kv.set(key, value); },
    async delete(key) { kv.delete(key); },
    async getWithMetadata(key) { return { value: kv.get(key) ?? null, metadata: null }; },
    async list() { scans++; throw Error('unexpected KV scan'); },
  };
  if (!(await ensureSchema(env)).ok) throw Error('fixture schema unavailable');
  env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-root-scope','{}',1)").run();
  await env.img_url.put('config:d1-migration', 'fixture-root-scope');
  await recordD1Authority(env, 'fixture-root-scope');
  await env.img_url.delete('config:d1-migration');
  for (const row of [
    { id: 'root-null', kv_key: 'r2:root-null', file_name: 'a.png', folder_path: null, file_type: 'image', uploaded_at: 40 },
    { id: 'root-empty', kv_key: 'r2:root-empty', file_name: 'b.mp4', folder_path: '', file_type: 'video', uploaded_at: 30 },
    { id: 'child', kv_key: 'r2:child', file_name: 'c.png', folder_path: 'photos', file_type: 'image', uploaded_at: 50 },
    { id: 'other-storage', kv_key: 's3:other', file_name: 'd.wav', storage: 's3', folder_path: '', file_type: 'audio', uploaded_at: 20 },
    { id: 'archived', kv_key: 'r2:archived', file_name: 'deleted.txt', folder_path: '', file_type: 'document', uploaded_at: 90 },
    { id: 'folder:marked', kv_key: 'folder:marked', file_name: 'marked', is_folder: 1, storage: 'folder', folder_path: 'marked', file_type: 'document' },
  ]) rawInsert(env, row);
  env._db.prepare("UPDATE files SET trashed_at=99 WHERE id='archived'").run();
  const originalRows = JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const request = async (query, authenticated = true) => {
    const ctx = { env, data: {}, request: new Request('https://kvault.test/api/manage/list?includeStats=1&' + query,
      { headers: authenticated ? { Authorization: 'Basic ' + btoa('fixture-admin:fixture-pass') } : {} }) };
    ctx.next = () => onRequest(ctx);
    return rootMiddleware({ ...ctx, next: () => manageMiddleware[0]({ ...ctx, next: () => manageMiddleware[1](ctx) }) });
  };
  const get = async query => {
    const response = await request(query);
    return { status: response.status, ...await response.json() };
  };
  const first = await get('folderPath=&storage=r2&limit=1');
  const next = await get('folder=&storage=r2&limit=1&cursor=1');
  const prefix = await get('prefix=r2:&folderPath=&storage=r2&limit=2');
  const all = await get('storage=r2&limit=10');
  check('普通根目录分页不漏空字符串根记录，也不包含子目录或其他存储',
    first.status === 200 && first.total === 2 && first.cursor === '1' && !first.list_complete &&
    first.keys[0]?.name === 'r2:root-null' && next.status === 200 && next.total === 2 &&
    next.list_complete && next.cursor === null && next.keys[0]?.name === 'r2:root-empty',
    JSON.stringify([first.total, first.cursor, next.total, next.keys]));
  check('普通根目录统计与已有 prefix 根目录口径一致，不指定目录仍包含子目录',
    first.stats?.total === 2 && first.stats?.byType.image === 1 && first.stats?.byType.video === 1 &&
    JSON.stringify(first.stats) === JSON.stringify(next.stats) && JSON.stringify(first.stats) === JSON.stringify(prefix.stats) &&
    all.status === 200 && all.total === 3 && all.stats?.total === 3,
    JSON.stringify({ first: first.stats, prefix: prefix.stats, all: all.stats }));
  const allRoot = await get('folderPath=&limit=10');
  const denied = await request('folderPath=&limit=10', false);
  check('普通根目录排除回收记录和目录标记，不绕过管理鉴权，不改写 D1 或扫描 KV',
    allRoot.status === 200 && allRoot.total === 3 && allRoot.stats?.total === 3 && allRoot.keys?.length === 3 &&
    denied.status === 401 && scans === 0 &&
    JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all()) === originalRows);
  env._db.close();
}

console.log('[11] 权威 D1 管理列表：字面 key 前缀与合法分页');
{
  const env = makeEnv(), prefix = 'r2:资料Mix%_';
  let scans = 0, fault = '';
  env.img_url = {
    async get(key) { return key === 'config:d1-authority' ? { databaseId: 'fixture-authority', activatedAt: 10 } : null; },
    async list() { scans++; return { list_complete: true, keys: [{ name: prefix + 'stale.txt',
      metadata: { fileName: 'stale.txt', storageType: 'r2', TimeStamp: 1 } }] }; },
  };
  for (const row of [
    { id:'a', kv_key:prefix+'a.png', file_name:'a.png', folder_path:null, file_size:20, file_type:'image', uploaded_at:20 },
    { id:'b', kv_key:prefix+'b.txt', file_name:'b.txt', folder_path:'相册/子', file_size:10, file_type:'document', uploaded_at:30 },
    { id:'c', kv_key:prefix+'c.png', file_name:'c.png', folder_path:'相册/子', file_size:10, file_type:'image', uploaded_at:30 },
    { id:prefix+'null-key', kv_key:null, storage:'s3', file_name:'fallback.txt', folder_path:'归档', file_type:'document', uploaded_at:10 },
    { id:prefix+'empty-key', kv_key:'', file_name:'empty.txt', folder_path:'归档', file_type:'document', uploaded_at:9 },
    { id:prefix+'wrong-id', kv_key:'r2:elsewhere', file_name:'excluded-id.png', folder_path:'其他', uploaded_at:99 },
    { id:'upper', kv_key:'r2:资料mix%_a.png', file_name:'case.png', folder_path:'其他', uploaded_at:99 },
    { id:'pattern', kv_key:'r2:资料MixABa.png', file_name:'wildcard.png', folder_path:'其他', uploaded_at:99 },
    { id:'archived', kv_key:prefix+'archived.png', file_name:'archived.png', folder_path:'回收', uploaded_at:99 },
    { id:'folder:显式/空', kv_key:'folder:显式/空', is_folder:1, storage:'folder', folder_path:'显式/空', uploaded_at:1 },
  ]) rawInsert(env, { file_type:'document', ...row });
  env._db.prepare('UPDATE files SET trashed_at=88 WHERE id=?').run('archived');
  const prepare=env.DB.prepare;
  env.DB.prepare = sql => {
    const kind = /COUNT\(\*\) AS total,/i.test(sql) ? 'stats' :
      /COUNT\(\*\) AS n FROM files WHERE/i.test(sql) ? 'count' :
      /GROUP BY folder_path/i.test(sql) ? 'folders' :
      /SELECT id, folder_path, kv_key FROM files/i.test(sql) ? 'markers' :
      /ORDER BY.+LIMIT \? OFFSET \?/is.test(sql) ? 'page' : '';
    if (fault && fault === kind) throw Error('fixture D1 read unavailable');
    if (fault === 'countReceipt' && kind === 'count') return {bind:()=>({async first(){return null}})};
    if (fault === 'pageReceipt' && /ORDER BY.+LIMIT \? OFFSET \?/is.test(sql)) return {bind:()=>({async all(){return {success:false,results:[]}}})};
    if (fault === 'statsReceipt' && kind === 'stats') return {bind:()=>({async first(){return {total:0}}})};
    if (kind && ['NoSuccess','WrongSuccess','MalformedRow','WrongKey'].some(suffix => fault === kind + suffix)) {
      const statement = prepare(sql);
      return { bind(...params) {
        const bound = statement.bind(...params);
        return { ...bound, async all() {
          const actual = await bound.all();
          if (fault.endsWith('NoSuccess')) return { results: actual.results };
          if (fault.endsWith('WrongSuccess')) return { ...actual, success: 'true' };
          if (fault.endsWith('WrongKey')) return { ...actual, results: [{ ...actual.results[0], kv_key: 'other:out-of-scope' }] };
          return { ...actual, results: [kind === 'page'
            ? { ...actual.results[0], file_size: '12', uploaded_at: null }
            : kind === 'folders' ? { path: 'fake-folder', n: 0 }
            : { id: 'folder:bad', folder_path: 'fake-folder', kv_key: 42 }] };
        }};
      }};
    }
    return prepare(sql);
  };
  const read = query => {
    invalidateFileList();
    return onRequest({ env, request:new Request('https://fixture.invalid/api/manage/list?' + new URLSearchParams(query)) });
  };
  const result=await read({prefix,limit:'2',includeStats:'1',includeFolders:'1'}), body=await result.json();
  check('按实际 key 字面匹配所有 D1 文件，包括未做 KV 镜像的记录；总计/统计同一范围',
    result.status===200 && body.source==='d1' && body.total===5 && body.stats.total===5 &&
    body.stats.byType.image===2 && body.stats.byStorage.r2===4 && body.stats.byStorage.s3===1 &&
    body.keys.map(k=>k.name).join(',')===prefix+'b.txt,'+prefix+'c.png' && body.cursor==='2' && !body.list_complete);
  check('目录树统计不含兄弟 key、回收记录和不匹配的空标记',
    body.folders.some(f=>f.path==='相册/子'&&f.fileCount===2) &&
    body.folders.some(f=>f.path==='归档'&&f.fileCount===2) &&
    !body.folders.some(f=>['其他','回收','显式/空'].includes(f.path)));
  const second=await (await read({prefix,limit:'2',cursor:'2'})).json();
  const last=await (await read({prefix,limit:'2',cursor:'4'})).json();
  check('翻页稳定、空或未填 kv_key 时仅以实际显示的 id 兜底，不重不漏',
    second.keys.map(k=>k.name).join(',')===prefix+'a.png,'+prefix+'null-key' &&
    last.list_complete && last.cursor===null && last.keys.length===1 && last.keys[0].name===prefix+'empty-key');
  const scoped=await (await read({prefix,folderPath:'相册/子',storage:'r2',sort:'smallfirst',limit:'1',includeStats:'1',includeFolders:'1'})).json();
  check('合法旧 smallfirst 与精确目录、存储、分页组合；目录树仍独立于当前目录分页',
    scoped.total===2 && scoped.stats.total===2 && scoped.keys[0].name===prefix+'b.txt' &&
    scoped.folders.some(f=>f.path==='归档'&&f.fileCount===1));
  env._db.prepare("UPDATE files SET folder_path='' WHERE id=?").run(prefix+'empty-key');
  const root=await (await read({prefix,folderPath:'',limit:'10',includeStats:'1'})).json();
  check('显式空目录参数只选根，兼容 D1 NULL 和空字符串根记录', root.total===2 &&
    root.stats.total===2 && root.keys[0].name===prefix+'a.png' && root.keys[1].name===prefix+'empty-key');
  env._db.prepare("UPDATE files SET uploaded_at=80 WHERE id='a'").run();
  const latest=await (await read({prefix,limit:'1'})).json();
  const size=await (await read({prefix,limit:'1',sort:'sizeasc'})).json();
  const small=await (await read({prefix,limit:'1',sort:'smallfirst'})).json();
  const existingFallbackSort=await (await read({prefix,limit:'1',sort:'timeasc'})).json();
  check('默认旧时间倒序、sizeasc/smallfirst 真正区分大小权重，未支持的旧排序仍按时间倒序',
    latest.keys[0].name===prefix+'a.png' && size.keys[0].name===prefix+'b.txt' &&
    small.keys[0].name===size.keys[0].name && existingFallbackSort.keys[0].name===latest.keys[0].name);
  const empty=await (await read({prefix:"r2:quote' OR 1=1 --",includeStats:'1'})).json();
  check('前缀参数绑定，注入文本只作字面值，无匹配返回真实0', empty.source==='d1' &&
    empty.total===0 && empty.stats.total===0 && empty.keys.length===0);
  const folder=await (await read({prefix:'folder:显式',includeFolders:'1',includeStats:'1'})).json();
  check('只匹配目录标记的前缀：无文件但保留空子目录及其祖先',
    folder.total===0 && folder.stats.total===0 && folder.folders.some(f=>f.path==='显式') &&
    folder.folders.some(f=>f.path==='显式/空'&&f.fileCount===0) && !folder.folders.some(f=>f.path==='相册'));
  const all=await (await read({prefix:''})).json(), noPrefix=await (await read({})).json();
  check('空前缀与未传前缀采用同一现有 D1 分页口径', all.source==='d1' && all.total===noPrefix.total);
  for (fault of ['count','stats','folders','markers','countReceipt','pageReceipt','statsReceipt']) {
    const response=await read({prefix,includeStats:'1',includeFolders:'1'}).catch(()=>null);
    check('D1 '+fault+' 故障：503 no-store，不显示陈旧 KV 或伪造空统计',
      response?.status===503 && response.headers.get('Cache-Control')?.includes('no-store'));
  }
  for (fault of [
    'pageNoSuccess','pageWrongSuccess','pageMalformedRow','pageWrongKey',
    'foldersNoSuccess','foldersWrongSuccess','foldersMalformedRow',
    'markersNoSuccess','markersWrongSuccess','markersMalformedRow','markersWrongKey',
  ]) {
    // Use a marker prefix when probing marker rows, so the valid pre-fault
    // result is nonempty and its key can be checked respectively.
    const requested = fault.startsWith('markers') ? 'folder:显式' : prefix;
    const response=await read({prefix:requested,includeStats:'1',includeFolders:'1'}).catch(()=>null);
    check('D1 '+fault+'：不接受缺失/错误确认或畸形行，返回503',
      response?.status===503 && response.headers.get('Cache-Control')?.includes('no-store'));
  }
  fault='pageNoSuccess';
  const legacyProjection=await read({});
  check('空 prefix 沿用既有非前缀 D1 读取规则，不扩大此次回执变更',
    legacyProjection.status === 200 && (await legacyProjection.json()).total === noPrefix.total);
  fault='';
  check('权威前缀及错误路径始终零 KV list', scans===0, String(scans));
}
console.log('[12] 已接管管理前缀：非 Error 类型查询异常不等于成功空目录或空列表');
{
  const env = {...makeEnv(), BASIC_USER:'fixture-admin', BASIC_PASS:'fixture-pass', DISABLE_RATE_LIMIT:'true'};
  const kv = new Map();
  let scans = 0, fault = null, injected = 0;
  env.img_url = {
    async get(key, type) {
      const value = kv.get(key) ?? null;
      return value !== null && (type === 'json' || type?.type === 'json') ? JSON.parse(value) : value;
    },
    async put(key, value) { kv.set(key, value); },
    async delete(key) { kv.delete(key); },
    async getWithMetadata(key) { return {value:kv.get(key)??null,metadata:null}; },
    async list() {
      scans++;
      return {list_complete:true, keys:[{name:'r2:prefix-old', metadata:{fileName:'old.txt', fileSize:1, TimeStamp:1, storageType:'r2', folderPath:'old-cache'}}]};
    },
  };
  if (!(await ensureSchema(env)).ok) throw Error('fixture schema unavailable');
  env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-prefix-errors','{}',1)").run();
  await env.img_url.put('config:d1-migration', 'fixture-prefix-errors');
  await recordD1Authority(env, 'fixture-prefix-errors');
  await env.img_url.delete('config:d1-migration');
  rawInsert(env, {id:'f1',kv_key:'r2:prefix-new',file_name:'new.txt',file_type:'document',folder_path:'docs/sub'});
  rawInsert(env, {id:'folder:marked/empty',kv_key:'folder:marked/empty',storage:'folder',is_folder:1,file_type:'document',folder_path:'marked/empty'});
  const snapshot = JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all());
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const kind = /COUNT\(\*\) AS total,/i.test(sql) ? 'stats' :
      /COUNT\(\*\) AS n FROM files WHERE/i.test(sql) ? 'count' :
      /GROUP BY folder_path/i.test(sql) ? 'folders' :
      /SELECT id, folder_path, kv_key FROM files/i.test(sql) ? 'markers' :
      /ORDER BY.+LIMIT \? OFFSET \?/is.test(sql) ? 'page' : '';
    if (!fault || fault.kind !== kind) return prepare(sql);
    injected++;
    if (fault.sync) throw fault.value;
    const wrap = statement => ({
      ...statement,
      bind: (...args) => wrap(statement.bind(...args)),
      // The statement rejects without returning any result. Rejections need
      // not be Error objects (including null/undefined).
      async all() { throw fault.value; },
      async first() { throw fault.value; },
    });
    return wrap(prepare(sql));
  };
  const read = async prefix => {
    invalidateFileList();
    const query = new URLSearchParams({prefix,includeStats:'1',includeFolders:'1'});
    const ctx = {env, data:{}, request:new Request('https://fixture.invalid/api/manage/list?' + query,
      {headers:{Authorization:'Basic ' + btoa('fixture-admin:fixture-pass')}})};
    ctx.next = () => onRequest(ctx);
    const response = await rootMiddleware({...ctx,next:()=>manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)})});
    return {status:response.status,cache:response.headers.get('Cache-Control'),body:await response.json()};
  };
  const filePrefix = 'r2:prefix-', markerPrefix = 'folder:marked';
  const file = await read(filePrefix), marker = await read(markerPrefix), empty = await read('r2:no-match');
  check('真实管理 HTTP 对照：文件前缀有文件和目录、标记前缀有空目录、无匹配是真实空',
    file.status===200 && file.body.source==='d1' && file.body.total===1 && file.body.keys[0]?.name==='r2:prefix-new' &&
    file.body.stats.total===1 && file.body.folders.some(f=>f.path==='docs/sub'&&f.fileCount===1) &&
    marker.status===200 && marker.body.total===0 && marker.body.stats.total===0 &&
    marker.body.folders.some(f=>f.path==='marked/empty'&&f.fileCount===0) &&
    empty.status===200 && empty.body.source==='d1' && empty.body.total===0 && empty.body.stats.total===0 &&
    empty.body.keys.length===0 && empty.body.folders.length===0);
  for (const kind of ['count','page','folders','markers','stats']) {
    const prefix = kind === 'markers' ? markerPrefix : filePrefix;
    const expected = kind === 'markers' ? marker.body : file.body;
    for (const [label, sync, value] of [
      ['同步字符串抛出', true, 'fixture non-Error'],
      ['异步 null 拒绝', false, null],
      ['异步 undefined 拒绝', false, undefined],
    ]) {
      const before = injected;
      fault = {kind,sync,value};
      const failed = await read(prefix);
      check('已接管前缀 '+kind+' '+label+'：实际异常返回503 no-store，不返回部分或伪空数据',
        injected===before+1 && failed.status===503 && failed.cache?.includes('no-store') &&
          typeof failed.body.error==='string' && failed.body.keys===undefined && failed.body.folders===undefined &&
          failed.body.total===undefined && failed.body.stats===undefined,
        JSON.stringify(failed));
      fault = null;
      const recovered = await read(prefix);
      check('已接管前缀 '+kind+' '+label+' 后恢复原真实结果',
        recovered.status===200 && JSON.stringify(recovered.body)===JSON.stringify(expected));
    }
  }
  check('异常与恢复始终零 KV list，实际 D1 数据和接管标记原样保留',
    scans===0 && JSON.stringify(env._db.prepare('SELECT * FROM files ORDER BY id').all())===snapshot &&
    kv.has('config:d1-authority'));
  env._db.close();
}
{
  const env=makeEnv();
  env.img_url={async get(){return null},async list(){return {list_complete:true,keys:[
    {name:'r2:pre-cutover',metadata:{fileName:'legacy.txt',TimeStamp:1,storageType:'r2'}},
  ]}}};
  invalidateFileList();
  // Explicit historical internal-tool helper. Ordinary HTTP would not be
  // admitted before takeover; its bound query never selects these old keys.
  const body=await listFilesPage(env,{prefix:'r2:pre-'});
  check('尚未完成迁移接管时，旧 prefix 的可读历史 KV 条目暂不隐藏',
    body.source==='kv' && body.keys[0].name==='r2:pre-cutover');
  const r=await onRequest({env,request:new Request('https://fixture.invalid/api/manage/list?prefix=r2:pre-')});
  const bound=await r.json();
  check('普通列表handler有DB时绑定D1，不以旧兼容缓存决定来源',r.status===200&&bound.source==='d1'&&bound.keys.length===0);
}
{
  const env=makeEnv(), prefix='r2:many-prefix/';
  let scans=0, queries=0;
  env.img_url={async get(){return null},async list(){scans++;return {list_complete:true,keys:[]}}};
  env.KVAULT_REQUIRE_D1='1';
  env._db.exec(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<1003)
     INSERT INTO files(id,kv_key,storage,file_name,uploaded_at,file_size,file_type)
     SELECT 'id-many-'||n, 'r2:many-prefix/'||printf('%04d',n), 'r2','many.txt',10,n,'document' FROM seq`);
  const parts=Array.from({length:120},(_,i)=>({i,fileId:'fixture-part-'+i+'-'.repeat(80),size:5}));
  const manifest=JSON.stringify({telegramChunked:true,telegramChunkSize:5,telegramChunks:parts,telegramChatId:'fixture-chat'});
  env._db.prepare("UPDATE files SET storage='telegram',storage_extra=? WHERE id='id-many-0'").run(manifest);
  const compact=JSON.stringify({githubMode:'contents',githubPath:'fixture.txt'});
  env._db.prepare("UPDATE files SET storage='github',storage_extra=? WHERE id='id-many-1'").run(compact);
  const prepare=env.DB.prepare;
  // Warm schema once before counting only the prefix list SQL.
  await aggregateFileStats(env);
  env.DB.prepare=sql=>{queries++;return prepare(sql)};
  const get=async cursor=>(await onRequest({env,request:new Request('https://fixture.invalid/api/manage/list?'+new URLSearchParams({prefix,limit:'1000',cursor}))})).json();
  const first=await get('0'), next=await get('1000');
  check('旧 prefix 合法上限1000保留；1004条真实分页，无重复、无遗漏',
    first.keys.length===1000 && first.total===1004 && first.cursor==='1000' && !first.list_complete &&
    next.keys.length===4 && next.total===1004 && next.list_complete && next.cursor===null &&
    new Set([...first.keys,...next.keys].map(k=>k.name)).size===1004);
  check('每页仅COUNT及受限SELECT，共四条D1查询，零KV扫描',queries===4&&scans===0,JSON.stringify({queries,scans}));
  const tg=first.keys[0]?.metadata || {}, git=first.keys[1]?.metadata || {};
  check('1000条轻量列表不内嵌大分片清单；正常提供方小定位信息保留',
    manifest.length>1024 && tg.telegramChunked===true && tg.telegramChunks===undefined &&
    tg.telegramChatId==='fixture-chat' && git.githubMode==='contents' && git.githubPath==='fixture.txt');
  check('完整分片清单只在显示投影省略，原 D1 行字节完全未改',
    env._db.prepare("SELECT storage_extra FROM files WHERE id='id-many-0'").get().storage_extra===manifest);
}

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
