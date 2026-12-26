/**
 * P7 测试：D1 可用时，目录接口不得触碰任何 KV 全表操作。
 *
 * ## 背景
 *
 * `folders.js` 里残留着大量 KV 时代的全表逻辑：`listAllKeys()` 翻遍整个
 * KV 命名空间、`fstat:__index__` 快照的读写失效。D1 分支按理都提前 return
 * 了，但这类"理应走不到"的代码最危险 —— 一次提前 return 被重构掉、一次
 * 判断写反，就会在生产上悄悄开始全表扫描，且**功能完全正常**，
 * 只有 KV 读/写额度在飞速见底。
 *
 * 功能断言抓不到这种回归，所以本套件断言的是**调用次数**：
 *
 *   D1 可用 → kv.list() === 0, fstat: 的 get/put/delete === 0
 *
 * ## 顺带锁住的语义坑
 *
 * `fresh=1` 是"写操作后的校正读"，语义是**不信任快照**。所以它必须
 * **同时**跳过读快照与写快照。只跳读、仍照写的话，等于把此刻正处于
 * KV 传播中的旧状态固化成"新鲜"快照 —— 语义自相矛盾，且会让错误状态
 * 活得更久。这条只在 D1 未绑定的降级态下可观察，因此单独一组用例。
 *
 * 覆盖：
 *   [1] GET 列表（D1 可用）→ 零 KV 全表操作
 *   [2] POST 建目录（D1 可用）→ 零 KV 写
 *   [3] PUT 移动目录（D1 可用）→ 零 KV 全表操作
 *   [4] DELETE 清空目录（D1 可用）→ 零 KV 全表操作
 *   [5] 降级态：fresh=1 不得写回快照
 *
 * 运行：node scripts/test-folder-kv-guard.mjs
 */
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as rootMiddleware } from '../functions/_middleware.js';
import { onRequest as manageMiddleware } from '../functions/api/manage/_middleware.js';
import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { ensureSchema } from '../functions/utils/schema.js';
import { invalidateFileList } from '../functions/utils/file-list.js';
import { onRequest as listRequest } from '../functions/api/manage/list.js';
import { organizerCommand } from '../assets/js/native-workspace/files4-organize.mjs';
import {
  onRequestGet,
  onRequestPost,
  onRequestPut,
  onRequestDelete,
} from '../functions/api/manage/folders.js';

let pass = 0, fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

const FSTAT_KEY = 'fstat:__index__';

/**
 * 监控型 KV 替身：记录 list() 调用与对 fstat: 键的读写。
 *
 * `list()` 是重点 —— 它是全表扫描的唯一入口，一次调用就是 N 次 KV 读。
 */
function makeWatchKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  const watch = { list: 0, fstatGet: 0, fstatPut: 0, fstatDelete: 0, get: 0, put: 0, del: 0 };
  const isFstat = (k) => String(k) === FSTAT_KEY;
  return {
    _store: store,
    _watch: watch,
    async list() {
      watch.list += 1;
      return { keys: [...store.entries()].map(([name, metadata]) => ({ name, metadata })), list_complete: true };
    },
    async get(key, opts) {
      watch.get += 1;
      if (isFstat(key)) watch.fstatGet += 1;
      if (!store.has(key)) return null;
      return opts?.type === 'json' ? store.get(key) : JSON.stringify(store.get(key));
    },
    async getWithMetadata(key) {
      watch.get += 1;
      if (isFstat(key)) watch.fstatGet += 1;
      if (!store.has(key)) return null;
      return { value: '', metadata: store.get(key) };
    },
    async put(key, value, opts) {
      watch.put += 1;
      if (isFstat(key)) watch.fstatPut += 1;
      store.set(key, opts?.metadata ?? value);
    },
    async delete(key) {
      watch.del += 1;
      if (isFstat(key)) watch.fstatDelete += 1;
      store.delete(key);
    },
  };
}

function makeEnv() {
  const d1 = makeMigratedEnv();
  const kv = makeWatchKv();
  return { _db: d1._db, DB: d1.DB, img_url: kv };
}

const get = (env, query = '') =>
  onRequestGet({ request: new Request(`https://x.dev/api/manage/folders${query}`), env });

const post = (env, body) =>
  onRequestPost({ request: new Request('https://x.dev/api/manage/folders', { method: 'POST', body: JSON.stringify(body) }), env });

const put = (env, body) =>
  onRequestPut({ request: new Request('https://x.dev/api/manage/folders', { method: 'PUT', body: JSON.stringify(body) }), env });

const del = (env, query = '') =>
  onRequestDelete({ request: new Request(`https://x.dev/api/manage/folders${query}`, { method: 'DELETE' }), env });

/** 断言该次请求全程未触碰 KV 全表操作。 */
function checkClean(label, kv) {
  const w = kv._watch;
  check(`${label} → kv.list() 为 0`, w.list === 0, `实际 ${w.list} 次`);
  check(`${label} → 未读 fstat:`, w.fstatGet === 0, `实际 ${w.fstatGet} 次`);
  check(`${label} → 未写 fstat:`, w.fstatPut === 0, `实际 ${w.fstatPut} 次`);
  check(`${label} → 未删 fstat:`, w.fstatDelete === 0, `实际 ${w.fstatDelete} 次`);
}

/* ============================================================
 * [1] GET 列表
 * ============================================================ */

console.log('[1] GET 列表（D1 可用）');
{
  const env = makeEnv();
  await post(env, { path: 'photos' });
  await post(env, { path: 'photos/2024' });
  env.img_url._watch.list = 0;

  const res = await get(env, '');
  const body = await res.json();
  check('返回 200', res.status === 200);
  check('目录树非空', Array.isArray(body.folders) && body.folders.length >= 2);
  check('包含 photos/2024（父路径已补齐）',
    body.folders.some((f) => f.path === 'photos/2024'));
  checkClean('GET', env.img_url);

  // 显式点名 currentTime —— 顺带回归 0004 之后 schema 未漂移
  const env2 = makeEnv();
  await post(env2, { path: 'a' });
  env2.img_url._watch.list = 0;
  await get(env2, '?_t=' + Date.now());
  checkClean('GET+_t', env2.img_url);
}

/* ============================================================
 * [2] POST 建目录
 * ============================================================ */

console.log('[2] POST 建目录（D1 可用）');
{
  const env = makeEnv();
  const res = await post(env, { path: 'docs/reports' });
  const body = await res.json();
  check('返回 200', res.status === 200);
  check('回显路径', body.path === 'docs/reports');

  const rows = env._db.prepare('SELECT folder_path FROM files WHERE is_folder = 1').all();
  check('目录标记已落到 D1', rows.some((r) => r.folder_path === 'docs/reports'));

  checkClean('POST', env.img_url);

  check('缺 path → 400', (await post(makeEnv(), {})).status === 400);
}

{
  const path = 'docs/empty';
  const env = makeEnv();
  env._db.exec(`CREATE TRIGGER fail_folder BEFORE INSERT ON files WHEN NEW.is_folder = 1
    BEGIN SELECT RAISE(ABORT, 'fixture folder write failed'); END`);
  const res = await post(env, { path });
  check('D1 非强制但写入失败 → 503，不返回成功回执', res.status === 503 && (await res.json()).success === false);
  check('D1 写失败不改写 KV', env.img_url._watch.put === 0);

  const kv = makeWatchKv();
  const required = await post({ img_url: kv, KVAULT_REQUIRE_D1: '1' }, { path });
  check('要求 D1 但未绑定 → 503，不写 KV', required.status === 503 && kv._watch.put === 0);
  const fallback = await post({ img_url: kv }, { path });
  check('未绑定且不要求 D1 → 写入 KV 后成功', fallback.status === 200 &&
    (await fallback.json()).path === path && kv._store.get('folder:' + path)?.folderPath === path);
}

/* ============================================================
 * [3] PUT 移动目录
 * ============================================================ */

console.log('[3] PUT 移动目录（D1 可用）');
{
  const env = makeEnv();
  await post(env, { path: 'old' });
  await post(env, { path: 'old/inner' });
  env.img_url._watch.list = 0;

  const res = await put(env, { sourcePath: 'old', targetPath: 'new' });
  const body = await res.json();
  check('返回 200', res.status === 200);
  check("source 标记为 d1", body.source === 'd1', JSON.stringify(body));

  const rows = env._db.prepare('SELECT folder_path FROM files WHERE is_folder = 1').all().map((r) => r.folder_path);
  check('子树已重写（old/inner → new/inner）', rows.includes('new/inner'), JSON.stringify(rows));
  check('旧路径已不存在', !rows.includes('old') && !rows.includes('old/inner'));

  checkClean('PUT', env.img_url);

  check('源=目标 → 400', (await put(makeEnv(), { sourcePath: 'x', targetPath: 'x' })).status === 400);
  check('目标在源内部 → 400',
    (await put(makeEnv(), { sourcePath: 'x', targetPath: 'x/y' })).status === 400);
}

/* ============================================================
 * [4] DELETE 清空目录
 * ============================================================ */

console.log('[4] DELETE 清空目录（D1 可用）');
{
  const env = makeEnv();
  await post(env, { path: 'trash' });
  await post(env, { path: 'trash/sub' });
  env.img_url._watch.list = 0;

  const res = await del(env, '?path=trash&recursive=1');
  const body = await res.json();
  check('返回 200', res.status === 200);
  check("source 标记为 d1", body.source === 'd1', JSON.stringify(body));

  const rows = env._db.prepare('SELECT folder_path FROM files WHERE is_folder = 1').all().map((r) => r.folder_path);
  check('递归时子目录标记一并删除', !rows.includes('trash/sub'), JSON.stringify(rows));

  checkClean('DELETE', env.img_url);

  check('缺 path → 400', (await del(makeEnv(), '')).status === 400);
}

{
  // SQLite LIKE folds ASCII case, unlike the KV path comparison and D1 marker deletion.
  // The uppercase and lowercase trees must remain independent, including when names contain %/_.
  const env = makeEnv();
  const path = 'Media%_', sibling = 'media%_';
  for (const folder of [path, path + '/sub', sibling, sibling + '/sub']) await post(env, { path: folder });
  const add = env._db.prepare("INSERT INTO files(id, folder_path, trashed_at, storage, file_name, uploaded_at) VALUES (?, ?, ?, 'r2', 'report.txt', 1)");
  for (const [id, folder, trashed] of [
    ['direct', path, null], ['nested', path + '/sub', null], ['sibling', sibling + '/sub', null],
    ['pattern', 'MediaXY/sub', null], ['prefix', path + '2/sub', null], ['trashed', path + '/sub', 100],
  ]) add.run(id, folder, trashed);
  const res = await del(env, '?recursive=1&path=' + encodeURIComponent(path));
  const receipt = await res.json();
  check('递归清空仅确认所选目录的 2 个文件和 2 个标记',
    res.status === 200 && receipt.clearedFiles === 2 && receipt.deletedMarkers === 2, JSON.stringify(receipt));
  const read = env._db.prepare('SELECT folder_path, trashed_at FROM files WHERE id = ?');
  check('自身和真正后代移回根目录；文件记录仍在',
    read.get('direct')?.folder_path === null && read.get('nested')?.folder_path === null);
  check('仅大小写不同的相邻目录、文件与标记原样保留',
    read.get('sibling')?.folder_path === sibling + '/sub' && read.get('folder:' + sibling + '/sub')?.folder_path === sibling + '/sub');
  check('匹配通配符或相似前缀的目录不受影响',
    read.get('pattern')?.folder_path === 'MediaXY/sub' && read.get('prefix')?.folder_path === path + '2/sub');
  check('已回收记录的位置和回收时间不变',
    read.get('trashed')?.folder_path === path + '/sub' && read.get('trashed')?.trashed_at === 100);
}

{
  const env = makeEnv();
  await post(env, { path: 'Docs' });
  await post(env, { path: 'docs/nested' });
  env._db.prepare("INSERT INTO files(id, folder_path, storage, file_name, uploaded_at) VALUES (?, ?, 'r2', 'report.txt', 1)").run('sibling-file', 'docs/nested');
  const res = await del(env, '?path=Docs');
  check('非递归删除空目录不被大小写不同的相邻目录内容阻塞',
    res.status === 200 && (await res.json()).deletedMarkers === 1);
  const exists = env._db.prepare('SELECT id FROM files WHERE id = ?');
  check('只移除准确匹配的空标记，保留相邻子目录',
    !exists.get('folder:Docs') && !!exists.get('folder:docs/nested'));
}

console.log('[4b] D1 目录清理以一次事务与真实回执为准');
function activeFile(env, id = 'fixture-file', path = 'atomic') {
  env._db.prepare("INSERT INTO files(id, folder_path, storage, file_name, file_size, storage_key, storage_extra, uploaded_at) VALUES (?, ?, 'r2', 'data.bin', 17, 'fixture-object', ?, 10)")
    .run(id, path, '{"contentVersion":"fixture-version"}');
}
const atomicQuery = '?path=atomic&recursive=1';
const inspectRows = env => env._db.prepare('SELECT * FROM files ORDER BY id').all();
const makeAtomic = async (member = true) => {
  const env = makeEnv();
  await post(env, { path: 'atomic' });
  if (member) activeFile(env);
  return env;
};
for (const [label, trigger] of [
  ['清空文件失败', "CREATE TRIGGER fail_clear BEFORE UPDATE OF folder_path ON files WHEN OLD.is_folder=0 BEGIN SELECT RAISE(ABORT,'fixture update failure'); END;"],
  ['删除标记失败', "CREATE TRIGGER fail_marker_delete BEFORE DELETE ON files WHEN OLD.is_folder=1 BEGIN SELECT RAISE(ABORT,'fixture marker failure'); END;"],
]) {
  const env = await makeAtomic(), before = inspectRows(env);
  env._db.exec(trigger);
  const response = await del(env, atomicQuery);
  check(label + '：503 不返回成功', response.status === 503 && (await response.json()).success === false);
  check(label + '：整棵树事务回滚、文件与标记完全不变', JSON.stringify(inspectRows(env)) === JSON.stringify(before));
  checkClean(label, env.img_url);
}

{
  const env = await makeAtomic(), before = inspectRows(env);
  let attempts = 0;
  env.DB.batch = async () => {
    attempts++;
    return [{ success: false, meta: { changes: 0 } }, { success: true, meta: { changes: 0 } }];
  };
  const response = await del(env, atomicQuery);
  check('批处理明确 success:false：503、原记录未变，不继续发起其他写操作',
    response.status === 503 && attempts === 1 && JSON.stringify(inspectRows(env)) === JSON.stringify(before));
}

for (const [label, faulty] of [
  ['写入已提交但回执丢失', () => { throw Error('fixture receipt lost'); }],
  ['回执缺少真实受影响行数', receipt => receipt.map((item, i) => i === 0 ? { success: true } : item)],
]) {
  const env = await makeAtomic();
  const batch = env.DB.batch;
  let attempts = 0;
  env.DB.batch = async statements => {
    attempts++;
    return faulty(await batch(statements));
  };
  const response = await del(env, atomicQuery);
  const body = await response.json(), rows = inspectRows(env);
  check(label + '：结果未确认，不重放或者猜测回执',
    response.status === 503 && body.success === false && body.clearedFiles === undefined && attempts === 1);
  check(label + '：实际已提交只能以重新读取确认，同时保留完整文件载荷定位',
    rows.length === 1 && rows[0].id === 'fixture-file' && rows[0].folder_path === null &&
    rows[0].storage_key === 'fixture-object' && rows[0].storage_extra === '{"contentVersion":"fixture-version"}');
  checkClean(label, env.img_url);
}

{
  // Simulate a concurrent insert immediately before the first mutation, including the
  // old implementation's gap between checking an empty directory and deleting its marker.
  const env = await makeAtomic(false);
  const batch = env.DB.batch, prepare = env.DB.prepare;
  let injected = false;
  const inject = () => { if (!injected) { injected = true; activeFile(env, 'late-file', 'atomic/child'); } };
  env.DB.batch = async statements => { inject(); return batch(statements); };
  env.DB.prepare = sql => {
    const stmt = prepare(sql);
    if (!/^\s*DELETE FROM files/i.test(sql)) return stmt;
    const bind = stmt.bind;
    stmt.bind = (...args) => {
      const bound = bind(...args), run = bound.run;
      bound.run = async () => { inject(); return run.call(bound); };
      return bound;
    };
    return stmt;
  };
  const response = await del(env, '?path=atomic');
  check('非递归检查与写入之间出现新成员：409，不能删标记',
    injected && response.status === 409 && inspectRows(env).some(row => row.id === 'folder:atomic'));
  check('并发出现的文件不受影响', inspectRows(env).some(row => row.id === 'late-file' && row.folder_path === 'atomic/child'));
}

{
  // A SELECT-shaped payload by itself is not a confirmed D1 transaction receipt.
  const env = await makeAtomic(false), batch = env.DB.batch;
  let attempts = 0;
  env.DB.batch = async statements => {
    attempts++;
    const receipts = await batch(statements);
    return [receipts[0], { results: receipts[1].results }];
  };
  const response = await del(env, '?path=atomic'), body = await response.json();
  check('非递归标记已删除但状态回执缺 success：503 不猜测已确认',
    attempts === 1 && response.status === 503 && body.code === 'FOLDER_CLEAR_UNCONFIRMED' &&
    body.deletedMarkers === undefined && inspectRows(env).length === 0);
}
{
  const env = makeEnv();
  await post(env, { path: '资料/相册%_/子' });
  await post(env, { path: '资料/相册%_前缀/子' });
  activeFile(env, 'unicode-direct', '资料/相册%_');
  activeFile(env, 'unicode-child', '资料/相册%_/子');
  activeFile(env, 'unicode-sibling', '资料/相册%_前缀/子');
  activeFile(env, 'unicode-pattern', '资料/相册AB/子');
  const response = await del(env, '?' + new URLSearchParams({ path: '资料/相册%_', recursive: '1' }));
  const body = await response.json(), row = id => inspectRows(env).find(item => item.id === id);
  check('Unicode、百分号与下划线按二进制字面路径边界，计数不串目录',
    response.status === 200 && body.clearedFiles === 2 && body.deletedMarkers === 1 &&
    row('unicode-direct').folder_path === null && row('unicode-child').folder_path === null &&
    row('unicode-sibling').folder_path === '资料/相册%_前缀/子' &&
    row('unicode-pattern').folder_path === '资料/相册AB/子');
}
{
  const env = await makeAtomic(false);
  await post(env, { path: 'atomic/empty-child' });
  check('非递归删除含显式空子目录仍是 409',
    (await del(env, '?path=atomic')).status === 409);
  check('缺少的目录：不虚构标记删除回执',
    (await del(env, '?path=missing')).status === 404 && (await del(env, '?path=missing&recursive=1')).status === 404);
  activeFile(env, 'implicit-file', 'implicit/sub');
  const result = await del(env, '?path=implicit&recursive=1');
  const body = await result.json();
  check('隐式目录可递归清理：仅移文件，真实标记计数为0', result.status === 200 &&
    body.clearedFiles === 1 && body.deletedMarkers === 0);
  check('显式空子目录仍可单独非递归删除',
    (await del(env, '?path=atomic/empty-child')).status === 200);
}

/* ============================================================
 * [5] 降级态：fresh=1 不得写回快照
 * ============================================================ */

console.log('[5] 降级态（D1 未绑定）：fresh=1 的写侧语义');
{
  // 造一份"KV 里已存在的目录"数据，D1 缺席 → 走路径 B
  const kvSeed = {
    'r2:a.png': { fileName: 'a.png', folderPath: 'photos', storageType: 'r2' },
    'folder:photos': { folderMarker: true, folderPath: 'photos' },
  };

  // ---- 普通读：应重建快照 ----
  const kv1 = makeWatchKv(kvSeed);
  const res1 = await get({ img_url: kv1 }, '');
  const body1 = await res1.json();
  check('降级态返回目录树', body1.folders.some((f) => f.path === 'photos'), JSON.stringify(body1.folders));
  check('降级态确实做了全表扫描', kv1._watch.list >= 1);
  check('普通读 → 重建快照（fstat: 写入 1 次）', kv1._watch.fstatPut === 1,
    `实际 ${kv1._watch.fstatPut} 次`);

  // ---- fresh=1：既不该读快照，也不该写快照 ----
  const kv2 = makeWatchKv(kvSeed);
  const res2 = await get({ img_url: kv2 }, '?fresh=1');
  const body2 = await res2.json();
  check('fresh=1 仍返回正确目录树', body2.folders.some((f) => f.path === 'photos'));
  check('★ fresh=1 → 不读快照', kv2._watch.fstatGet === 0, `实际 ${kv2._watch.fstatGet} 次`);
  check('★ fresh=1 → 不写快照（否则把传播中状态固化成"新鲜"）',
    kv2._watch.fstatPut === 0, `实际 ${kv2._watch.fstatPut} 次`);

  // ---- 带 storage 筛选：快照不含该维度，同样不写回 ----
  const kv3 = makeWatchKv(kvSeed);
  await get({ img_url: kv3 }, '?storage=r2');
  check('★ storage 筛选 → 不写快照（快照无 storage 维度）',
    kv3._watch.fstatPut === 0, `实际 ${kv3._watch.fstatPut} 次`);
}

console.log('[6] 普通 root 已入场目录 GET 在并发标记不可见时保持绑定D1');
for (const [label, query, fault, cached, healthy] of [
  ['健康目录统计','',null,true,true],
  ['统计失败且历史缓存存在','',sql=>sql.includes('GROUP BY folder_path'),true,false],
  ['统计失败且历史缓存缺失','',sql=>sql.includes('GROUP BY folder_path'),false,false],
  ['fresh=1 统计失败','?fresh=1',sql=>sql.includes('GROUP BY folder_path'),true,false],
  ['storage=r2 统计失败','?storage=r2',sql=>sql.includes('GROUP BY folder_path'),true,false],
  ['显式空目录标记查询失败','',sql=>sql.includes('SELECT id, folder_path, kv_key FROM files'),true,false],
]) {
  invalidateFileList();
  const env={...makeMigratedEnv(),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-pass',DISABLE_RATE_LIMIT:'true'};
  let hidden=false, concurrent, admitted=0;
  const kv=new Map(), counters={list:0,fstatGet:0,fstatPut:0,fstatDelete:0};
  env.img_url={
    async get(key,type){if(hidden&&key==='config:d1-authority')return null;
      const value=kv.get(key)?.value??null;return type==='json'&&value!==null?JSON.parse(value):value;},
    async put(key,value,opts){if(key===FSTAT_KEY)counters.fstatPut++;kv.set(key,{value,metadata:opts?.metadata});},
    async delete(key){if(key===FSTAT_KEY)counters.fstatDelete++;kv.delete(key);},
    async getWithMetadata(key){if(key===FSTAT_KEY)counters.fstatGet++;return kv.get(key)||{value:null,metadata:null};},
    async list(){counters.list++;return {keys:[{name:'r2:old',metadata:{fileName:'old.txt',TimeStamp:1,folderPath:'old-tree',storageType:'r2'}}],list_complete:true};},
  };
  if(!(await ensureSchema(env)).ok)throw Error('fixture schema unavailable');
  env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-folders','{}',1)").run();
  await env.img_url.put('config:d1-migration','fixture-folders');
  await recordD1Authority(env,'fixture-folders');await env.img_url.delete('config:d1-migration');await requireOperationalD1(env);
  if(cached) await env.img_url.put(FSTAT_KEY,'',{metadata:{version:1,folders:{'old-cache':{count:9,marker:true}}}});
  counters.fstatPut=0;
  env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at) VALUES('new','r2:new','r2','new.txt','new-tree',1)").run();
  env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,is_folder) VALUES('folder:empty','folder:empty','folder','empty','empty',1,1)").run();
  const before=JSON.stringify({files:env._db.prepare('SELECT * FROM files ORDER BY id').all(), cache:kv.get(FSTAT_KEY),marker:kv.get('config:d1-authority')});
  const prepare=env.DB.prepare.bind(env.DB);
  env.DB.prepare=sql=>{if(hidden&&fault&&fault(sql))throw Error('fixture directory query unavailable');return prepare(sql)};
  const send=async transition=>{
    const ctx={env,data:{},request:new Request('https://synthetic.invalid/api/manage/folders'+query,
      {headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass')}})};
    ctx.next=()=>onRequestGet(ctx);
    const response=await rootMiddleware({...ctx,next:async()=>{
      admitted++;if(transition){hidden=true;concurrent=await send(false)}
      return manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)});
    }});
    return {status:response.status,cache:response.headers.get('Cache-Control'),body:await response.json()};
  };
  const control=await send(false), result=await send(true);
  check(label+'：新合法请求拒绝入场，原请求保持真实D1目录或503，零旧KV扫描/快照读写',
    control.status===200&&control.body.folders?.map(f=>f.path).join(',')==='empty,new-tree'&&
    concurrent.status===503&&concurrent.body.code==='D1_UNAVAILABLE'&&admitted===2&&
    (healthy?result.status===200&&JSON.stringify(result.body)===JSON.stringify(control.body):
      result.status===503&&result.body.success===false&&result.body.folders===undefined)&&
    result.cache?.includes('no-store')&&Object.values(counters).every(n=>n===0)&&
    JSON.stringify({files:env._db.prepare('SELECT * FROM files ORDER BY id').all(),cache:kv.get(FSTAT_KEY),marker:kv.get('config:d1-authority')})===before,
    JSON.stringify({status:result.status,folders:result.body.folders?.map(f=>f.path),counters}));
  env._db.close();
}


console.log('[7] 普通目录读取：确认 D1 回执，真实空与查询失败不得混淆');
{
  invalidateFileList();
  const env={...makeMigratedEnv(),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-pass',DISABLE_RATE_LIMIT:'true'};
  const kv=new Map(), counters={list:0,fstatGet:0,fstatPut:0,fstatDelete:0};
  env.img_url={
    async get(key,type){const value=kv.get(key)?.value??null;return type==='json'&&value!==null?JSON.parse(value):value;},
    async put(key,value,opts){if(key===FSTAT_KEY)counters.fstatPut++;kv.set(key,{value,metadata:opts?.metadata});},
    async delete(key){if(key===FSTAT_KEY)counters.fstatDelete++;kv.delete(key);},
    async getWithMetadata(key){if(key===FSTAT_KEY)counters.fstatGet++;return kv.get(key)||{value:null,metadata:null};},
    async list(){counters.list++;return {keys:[{name:'r2:old',metadata:{fileName:'old.txt',folderPath:'old-tree',storageType:'r2',TimeStamp:1}}],list_complete:true};},
  };
  if(!(await ensureSchema(env)).ok)throw Error('fixture schema unavailable');
  env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-folder-receipt','{}',1)").run();
  await env.img_url.put('config:d1-migration','fixture-folder-receipt');
  await recordD1Authority(env,'fixture-folder-receipt');
  await env.img_url.delete('config:d1-migration');
  await requireOperationalD1(env);
  await env.img_url.put(FSTAT_KEY,'',{metadata:{version:1,folders:{'old-cache':{count:9,marker:true}}}});
  counters.fstatPut=0;
  let fault=null, markerReads=0, admitted=0, injected=0;
  const prepare=env.DB.prepare.bind(env.DB);
  env.DB.prepare=sql=>{
    const statement=prepare(sql);
    const kind= /GROUP BY folder_path/i.test(sql) ? 'counts' :
      /SELECT id, folder_path, kv_key FROM files/i.test(sql) ? 'markers' : '';
    if(!kind) return statement;
    const occurrence=kind==='markers'?++markerReads:1;
    const wrap=bound=>({...bound,bind:(...params)=>wrap(bound.bind(...params)),async all(){
      const actual=await bound.all();
      if(fault?.kind!==kind||fault.occurrence!==occurrence)return actual;
      injected++;
      return fault.respond(actual);
    }});
    return wrap(statement);
  };
  const read=async (route,storage='',prefix='')=>{
    markerReads=0;
    invalidateFileList();
    const query=new URLSearchParams();
    if(route==='list'){query.set('includeFolders','1');query.set('limit','1');}
    if(storage)query.set('storage',storage);
    if(prefix)query.set('prefix',prefix);
    const ctx={env,data:{},request:new Request('https://synthetic.invalid/api/manage/'+route+'?'+query,
      {headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass')}})};
    ctx.next=()=>route==='folders'?onRequestGet(ctx):listRequest(ctx);
    try {
      const response=await rootMiddleware({...ctx,next:()=>{
        admitted++;
        return manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)});
      }});
      return {status:response.status,cache:response.headers.get('Cache-Control'),body:await response.json()};
    } catch(error){return {status:0,error:String(error)};}
  };
  for(const route of ['folders','list']){
    const result=await read(route);
    check(route+'：真实成功空数据为 200 空目录，而非503',
      result.status===200&&result.cache?.includes('no-store')&&Array.isArray(result.body?.folders)&&result.body.folders.length===0&&markerReads===1,
      JSON.stringify({markerReads}));
  }
  const add=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,is_folder,trashed_at) VALUES(?,?,?,?,?,1,?,?)");
  for(const args of [
    ['r1','r2:r1','r2','r1.txt','相册/子',0,null],
    ['r2','r2:r2','r2','r2.txt','相册/子',0,null],
    ['t1','t1','telegram','audio.mp3','相册/子',0,null],
    ['s1','s3:s1','s3','s1.txt','其他%_',0,null],
    ['root','r2:root','r2','root.txt','',0,null],
    ['trashed','r2:trashed','r2','gone.txt','回收',0,100],
    ['folder:显式%_/空',null,'folder','空','显式%_/空',1,null],
    ['folder:已回收','folder:已回收','folder','已回收','已回收',1,100],
  ])add.run(...args);
  const snapshot=()=>JSON.stringify({files:env._db.prepare('SELECT * FROM files ORDER BY id').all(),cache:kv.get(FSTAT_KEY),marker:kv.get('config:d1-authority')});
  const before=snapshot();
  const expected=(filtered=false)=>filtered?
    {'相册':0,'相册/子':2,'显式%_/空':0}:
    {'相册':0,'相册/子':3,'其他%_':1,'显式%_':0,'显式%_/空':0};
  const sameFolders=(result,filtered=false)=>{
    const want=expected(filtered),folders=result.body?.folders;
    return result.status===200&&result.cache?.includes('no-store')&&Array.isArray(folders)&&
      folders.length===Object.keys(want).length&&folders.every(f=>Object.hasOwn(want,f.path)&&f.fileCount===want[f.path]);
  };
  for(const route of ['folders','list']){
    for(const storage of ['','r2']){
      const result=await read(route,storage);
      check(route+'：正常父路径、显式空目录、回收过滤及合法 '+(storage||'全部')+' 存储统计维持原口径',
        sameFolders(result,Boolean(storage))&&markerReads===1,JSON.stringify({result,markerReads}));
    }
  }
  const cases=[
    ['GROUP BY 抛出','counts',1,'',()=>{throw Error('fixture counts unavailable')}],
    ['GROUP BY success:false','counts',1,'r2',actual=>({...actual,success:false,results:[]})],
    ['GROUP BY 缺 success','counts',1,'',actual=>({results:actual.results})],
    ['GROUP BY 畸形 results','counts',1,'r2',actual=>({...actual,results:null})],
    ['GROUP BY 非整数计数','counts',1,'',actual=>({...actual,results:[{...actual.results[0],n:'2'}]})],
    ['唯一 marker 抛出，不能用部分结果补救','markers',1,'',()=>{throw Error('fixture first marker unavailable')}],
    ['marker success:false','markers',1,'',actual=>({...actual,success:false,results:[]})],
    ['marker 畸形身份','markers',1,'r2',actual=>({...actual,results:[{...actual.results[0],kv_key:123}]})],
    ['完整 marker 抛出，存储筛选仍需完整标记','markers',1,'r2',()=>{throw Error('fixture second marker unavailable')}],
    ['完整 marker 缺 success','markers',1,'r2',actual=>({results:actual.results})],
    ['完整 marker 错误 success 类型','markers',1,'',actual=>({...actual,success:'true'})],
    ['完整 marker 非 Error 异常','markers',1,'r2',()=>{throw 'fixture unknown marker response'}],
  ];
  for(const route of ['folders','list']){
    for(const [label,kind,occurrence,storage,respond] of cases){
      fault={kind,occurrence,respond};injected=0;
      const result=await read(route,storage);
      check(route+'：'+label+' → 明确503 no-store，无伪造空目录或部分成功',
        injected===1&&result.status===503&&result.cache?.includes('no-store')&&result.body?.folders===undefined,
        JSON.stringify({injected,status:result.status,folders:result.body?.folders,error:result.error}));
    }
  }
  fault=null;
  check('全部普通管理请求正常入场，故障不触碰旧KV目录或D1记录',admitted===30&&
    Object.values(counters).every(n=>n===0)&&snapshot()===before,
    JSON.stringify({admitted,counters}));

  const prefixResult=await read('list','','folder:显式%_');
  check('字面标记前缀仍只读取一次 scoped marker，空文件目录和祖先保持',
    prefixResult.status===200&&prefixResult.cache?.includes('no-store')&&markerReads===1&&
      prefixResult.body.total===0&&prefixResult.body.folders?.length===2&&
      prefixResult.body.folders.every(f=>['显式%_','显式%_/空'].includes(f.path)&&f.fileCount===0)&&
      admitted===31&&Object.values(counters).every(n=>n===0)&&snapshot()===before,
    JSON.stringify({markerReads,prefixResult,admitted,counters}));

  // Historical explicit marker paths still use the public node normalizer
  // when a storage filter excludes that marker from the counted folder map.
  add.run('folder:legacy-fixture',null,'folder','empty',' legacy'+String.fromCharCode(92)+'nested//empty ',1,null);
  const beforeLegacy=snapshot();
  for(const route of ['folders','list']){
    const result=await read(route,'r2'), node=result.body?.folders?.find(f=>f.path==='legacy/nested/empty');
    check(route+'：筛选下保留历史标记的规范化空目录，只读一次完整 marker',
      result.status===200&&result.cache?.includes('no-store')&&markerReads===1&&
        result.body.folders.length===4&&node?.name==='empty'&&node.parentPath==='legacy/nested'&&
        node.depth===3&&node.fileCount===0&&Object.values(counters).every(n=>n===0)&&snapshot()===beforeLegacy,
      JSON.stringify({markerReads,result,counters}));
  }
  env._db.close();
}


console.log('[8] 原生目录重命名／移动不将两个独立目录合并');
async function makeOrganizeFixture(){
  const env={...makeMigratedEnv(),BASIC_USER:'fixture-admin',BASIC_PASS:'fixture-pass',DISABLE_RATE_LIMIT:'true'};
  const kv=new Map(), trace={list:0,admitted:0,batches:[]};
  env.img_url={
    async get(key,type){const value=kv.get(key)?.value??null;return type==='json'&&value!==null?JSON.parse(value):value;},
    async put(key,value,opts){kv.set(key,{value,metadata:opts?.metadata});},
    async delete(key){kv.delete(key);},
    async getWithMetadata(key){return kv.get(key)||{value:null,metadata:null};},
    async list(){trace.list++;return {keys:[],list_complete:true};},
  };
  if(!(await ensureSchema(env)).ok)throw Error('fixture schema unavailable');
  env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,'fixture-organize-tree','{}',1)").run();
  await env.img_url.put('config:d1-migration','fixture-organize-tree');
  await recordD1Authority(env,'fixture-organize-tree');
  await env.img_url.delete('config:d1-migration');
  await requireOperationalD1(env);
  const execute=env.DB.batch.bind(env.DB);
  env.DB.batch=async stmts=>{trace.batches.push(stmts.length);return execute(stmts);};
  const add=env._db.prepare("INSERT INTO files(id,kv_key,storage,file_name,folder_path,uploaded_at,is_folder,file_size,content_sha,storage_key,created_at,updated_at,trashed_at) VALUES(?,?,?,?,?,3,?,?,?,?,4,5,?)");
  const marker=(path)=>add.run('folder:'+path,'folder:'+path,'folder',path,path,1,0,null,null,null);
  const file=(id,path,trashed=null)=>add.run(id,'r2:'+id,'r2',id+'.txt',path,0,23,'hash-'+id,'fixture/'+id,trashed);
  const rows=()=>env._db.prepare('SELECT * FROM files ORDER BY id').all();
  const source=(path,explicit=true)=>{
    if(explicit)marker(path);
    file('src-'+path,path+'/child');
  };
  const command=(path,dest,kind='rename-folder',known=['',path])=>
    organizerCommand({kind,path},dest,p=>known.includes(p));
  const send=async c=>{
    const ctx={env,data:{},request:new Request('https://synthetic.invalid'+c.url,{method:c.method,
      headers:{Authorization:'Basic '+btoa('fixture-admin:fixture-pass'),'Content-Type':'application/json'},
      body:JSON.stringify(c.body)})};
    ctx.next=()=>onRequestPut(ctx);
    try {
      const response=await rootMiddleware({...ctx,next:()=>{
        trace.admitted++;return manageMiddleware[0]({...ctx,next:()=>manageMiddleware[1](ctx)});
      }});
      const body=await response.json();let accepted=false;
      try{c.success?.(body);accepted=body.success===true;}catch{}
      return {status:response.status,cache:response.headers.get('Cache-Control'),body,accepted};
    } catch(error){return {status:0,error:String(error)};}
  };
  return {env,trace,marker,file,rows,source,command,send,close:()=>env._db.close()};
}
for(const target of ['implicit','explicit','descendant']){
  const f=await makeOrganizeFixture();
  // The organizer chose an absent target from the existing tree. A separate
  // normal writer has since created an implicit or explicit target directory.
  f.source('资料',target!=='explicit');
  const c=f.command('资料','目标');
  if(target==='explicit')f.marker('目标');
  f.file('other',target==='descendant'?'目标/深层':'目标');
  const before=JSON.stringify(f.rows()),r=await f.send(c);
  check('原生 '+target+' 目标冲突：409、原源/目标记录逐列不变，零旧KV扫描',
    c.body.requireAbsentTarget===true&&r.status===409&&!r.accepted&&r.cache?.includes('no-store')&&
    JSON.stringify(f.rows())===before&&f.trace.admitted===1&&f.trace.list===0,
    JSON.stringify({status:r.status,body:r.body,accepted:r.accepted,paths:f.rows().map(x=>x.folder_path)}));
  f.close();
}
{
  const f=await makeOrganizeFixture();
  // D1 move must treat literal percent/underscore, Unicode and case distinctly.
  f.source('资料%_');
  f.marker('资料%_/child');
  f.file('unrelated','资料XY/child');
  f.file('case','Target%_/child');
  f.file('similar','targetXY/child');
  f.file('trashed','target%_/old',300);
  const original=f.rows(),c=f.command('资料%_','target%_'),r=await f.send(c);
  const after=f.rows(),byId=id=>after.find(row=>row.id===id);
  const originalById=id=>original.find(row=>row.id===id);
  const otherFields=row=>Object.fromEntries(Object.entries(row||{}).filter(([k])=>!['folder_path','updated_at'].includes(k)));
  check('普通合法整树改名：精确字面路径，其余文件字段、相邻树及回收行完全保留',
    c.body.requireAbsentTarget===true&&r.status===200&&r.accepted&&r.body.updatedFiles===1&&r.body.updatedMarkers===2&&
    byId('folder:target%_')?.folder_path==='target%_'&&byId('folder:target%_/child')?.folder_path==='target%_/child'&&
    byId('src-资料%_')?.folder_path==='target%_/child'&&
    JSON.stringify(otherFields(byId('src-资料%_')))===JSON.stringify(otherFields(originalById('src-资料%_')))&&
    ['unrelated','case','similar','trashed'].every(id=>JSON.stringify(byId(id))===JSON.stringify(originalById(id)))&&
    !byId('folder:资料%_')&&f.trace.list===0,
    JSON.stringify({status:r.status,body:r.body,paths:after.map(x=>x.folder_path)}));
  f.close();
}
for(const explicit of [true,false]){
  const f=await makeOrganizeFixture();
  if(explicit)f.marker('empty');
  else f.file('implicit','empty/child');
  f.marker('parent');
  const c=f.command('empty','parent','move-folder',['','empty','parent']);
  const r=await f.send(c),rows=f.rows();
  check((explicit?'显式空源目录':'隐式源目录')+' 合法移动：确认原记数、目标根标记存在',
    c.body.requireAbsentTarget===true&&r.status===200&&r.accepted&&r.body.updatedFiles===(explicit?0:1)&&
    r.body.updatedMarkers===(explicit?1:0)&&rows.some(x=>x.id==='folder:parent/empty'&&x.folder_path==='parent/empty')&&
    (explicit||rows.some(x=>x.id==='implicit'&&x.folder_path==='parent/empty/child'))&&f.trace.list===0);
  f.close();
}
{
  const f=await makeOrganizeFixture();
  f.source('one',false);f.source('two',false);
  const commands=[f.command('one','target'),f.command('two','target')];
  const rs=await Promise.all(commands.map(c=>f.send(c)));
  const winner=rs.findIndex(r=>r.status===200),source=winner===0?'one':'two',loser=winner===0?'two':'one';
  const rows=f.rows(),path=id=>rows.find(x=>x.id===id)?.folder_path;
  check('两个已读同一空目标的合法并发移动：仅一个成功，另一个409且源保持原位',
    rs.map(r=>r.status).sort().join(',')==='200,409'&&winner>=0&&
    path('src-'+source)==='target/child'&&path('src-'+loser)===loser+'/child'&&
    rows.filter(x=>x.id==='folder:target').length===1&&f.trace.batches.length===2&&f.trace.list===0,
    JSON.stringify({statuses:rs.map(r=>r.status),paths:rows.map(x=>x.folder_path),batches:f.trace.batches}));
  f.close();
}
{
  const f=await makeOrganizeFixture();
  f.source('implicit',false);
  // The target root marker insert is part of the same transaction; force it
  // to fail only in this in-memory database to test partial-subtree rollback.
  f.env._db.exec("CREATE TRIGGER fixture_marker_failure BEFORE INSERT ON files WHEN NEW.id='folder:target' BEGIN SELECT RAISE(ABORT,'fixture marker failure'); END");
  const before=JSON.stringify(f.rows()),r=await f.send(f.command('implicit','target'));
  check('目标根标记写入异常：整树事务回滚，503且不称成功',
    r.status===503&&!r.accepted&&r.cache?.includes('no-store')&&JSON.stringify(f.rows())===before&&f.trace.list===0,
    JSON.stringify({status:r.status,body:r.body,paths:f.rows().map(x=>x.folder_path)}));
  f.close();
}
{
  const f=await makeOrganizeFixture();
  f.source('legacy',false);f.file('existing','target');
  const old={url:'/api/manage/folders',method:'PUT',body:{sourcePath:'legacy',targetPath:'target'}};
  const r=await f.send(old);
  check('旧无 flag 管理 API 合并隐式目录的已有兼容行为不改',
    r.status===200&&f.rows().some(x=>x.id==='existing'&&x.folder_path==='target')&&
    f.rows().some(x=>x.id==='src-legacy'&&x.folder_path==='target/child'));
  f.close();
}
{
  const f=await makeOrganizeFixture();
  f.marker('triggered');
  f.env._db.prepare("INSERT INTO collect_links(id,token_hash,title,folder_path,expires_at,created_at,max_files,max_file_bytes,max_total_bytes) VALUES('fixture-link','fixture-hash','fixture','triggered',10000000000000,1,1,1,1)").run();
  f.env._db.prepare("INSERT INTO webdav_mount(id,root_path,invalidated) VALUES(1,'triggered',0)").run();
  const real=f.env.DB.batch;
  const total=()=>f.env._db.prepare('SELECT total_changes() AS n').get().n;
  let direct,d1Meta;
  f.env.DB.batch=async statements=>{
    const before=total(),receipts=await real(statements);
    // Actual Workerd D1 meta.changes includes side effects of the two
    // existing folder triggers; sqlite.run().changes excludes them.
    direct=receipts[1]?.meta?.changes;d1Meta=total()-before;
    return receipts.map((r,i)=>i===1?{...r,meta:{...r.meta,changes:d1Meta}}:r);
  };
  const c=f.command('triggered','target'),r=await f.send(c);
  const link=f.env._db.prepare("SELECT target_lost,revoked FROM collect_links WHERE id='fixture-link'").get();
  const mount=f.env._db.prepare("SELECT invalidated FROM webdav_mount WHERE id=1").get();
  check('真实目录触发器副作用不计入移动行数：D1 meta=3，直接 marker=1，合法返回200',
    direct===1&&d1Meta===3&&r.status===200&&r.accepted&&r.body.updatedFiles===0&&r.body.updatedMarkers===1&&
    link.target_lost===1&&link.revoked===1&&mount.invalidated===1&&f.rows().some(x=>x.id==='folder:target'));
  check('新原生精确嵌套形状不向旧服务发送顶层路径，同时拒绝无 guard 的旧成功回执',
    c.body.requireAbsentTarget===true&&!Object.hasOwn(c.body,'sourcePath')&&!Object.hasOwn(c.body,'targetPath')&&
    c.body.exactFolder?.sourcePath==='triggered'&&c.body.exactFolder?.targetPath==='target'&&
    (()=>{try{c.success({...r.body,requireAbsentTarget:undefined});return false}catch{return true}})());
  f.close();
}
{
  const f=await makeOrganizeFixture();
  const r=await f.send(f.command('gone','target'));
  check('已读源目录消失：真实404，不生成目标标记',r.status===404&&!r.accepted&&f.rows().length===0);
  f.close();
}
{
  const f=await makeOrganizeFixture();
  f.source('source',false);
  const real=f.env.DB.batch;
  f.env.DB.batch=async stmts=>{const result=await real(stmts);return result.map((receipt,i)=>i===1?{...receipt,success:false}:receipt);};
  const r=await f.send(f.command('source','target'));
  check('已提交但批回执不明：503/no-store，不自动再次移动、不逆向回滚',
    r.status===503&&!r.accepted&&r.cache?.includes('no-store')&&f.trace.batches.length===1&&
    f.rows().some(x=>x.id==='src-source'&&x.folder_path==='target/child')&&
    f.rows().some(x=>x.id==='folder:target'),JSON.stringify({status:r.status,batches:f.trace.batches}));
  f.close();
}

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
