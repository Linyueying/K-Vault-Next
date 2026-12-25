/**
 * 重命名：D1 缺行时的「补插」回归测试。
 *
 * ============================================================================
 * 防的是什么（真实线上故障）
 * ============================================================================
 *
 * 用户在管理后台重命名文件，弹出：
 *
 *     Image metadata not found for ID: BQACAgUAAyEGAAS...hkIgAA...
 *
 * 但这文件明明就在列表里、也能正常下载 —— 报「找不到」自相矛盾。
 *
 * ## 根因
 *
 * D1 引入**之前**上传的历史文件（本机实测是 Telegram 后端那批），
 * 记录只存在 KV，`files` 表里从来没有对应行。
 *
 * `editName` 走的是 `updateFileMetadataFields`（纯 UPDATE）：
 *
 *     UPDATE files SET file_name = ? WHERE id = ?
 *
 * 表里没这行 → `changes === 0` → 旧代码直接 `404 Image metadata not found`。
 *
 * 而「点赞」（toggleLike）走的是 `registerFileRecord`（UPSERT），
 * 遇到同样情况会补插一行、照常成功 —— **两个接口行为不一致本身就是 bug**。
 *
 * ## 修法
 *
 * `updated === 0` 时不再报错，改为用手里已有的 metadata 补插一行
 * （与 toggleLike 对齐），顺带把这条历史记录纳入 D1 管辖。
 *
 * ## 本套件锁住的行为
 *
 *   [1] **老文件（D1 无行）**：命名成功，且 D1 里被补出一行（含新名字）
 *   [2] **正常文件（D1 有行）**：走 UPDATE 快路径，不产生重复行
 *   [3] **补插也失败**：回落到 KV 写，仍返回成功（不让 D1 抖动阻断改名）
 *   [4] **文件真的不存在**（KV 也查不到）：仍然 404，不能变成"什么都成功"
 *
 * 运行：node scripts/test-rename-backfill.mjs
 */
import { onRequest } from '../functions/api/manage/editName/[id].js';

import { makeMigratedEnv, readAdminOptions } from './test-utils.mjs';
import { ensureSchema } from '../functions/utils/schema.js';
import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';

let pass = 0;
let fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

// ---------------------------------------------------------------- KV 桩
/** 极简 KV：一个 Map，支持 getWithMetadata / put / get / delete。 */
function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    _store: store,
    async getWithMetadata(key) {
      const hit = store.get(key);
      return hit ? { name: key, metadata: JSON.parse(JSON.stringify(hit)) } : null;
    },
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, _v, opts) {
      if (opts && opts.metadata) store.set(key, JSON.parse(JSON.stringify(opts.metadata)));
      else store.set(key, '');
    },
    async delete(key) { store.delete(key); },
  };
}

/** 构造一次 editName 请求上下文。 */
async function rename(env, fileId, newName) {
  const url = `https://x/api/manage/editName/${encodeURIComponent(fileId)}?newName=${encodeURIComponent(newName)}`;
  const res = await onRequest({
    request: new Request(url),
    params: { id: encodeURIComponent(fileId) },
    env,
  });
  return { status: res.status, body: await res.json() };
}

// ============================================================ 场景数据
const TG_ID = 'BQACAgUAAyEGAAShkW1dAAMFaQv2xyzABCdefGhIJklMnOpQrStUvW';
const TG_KEY = `${TG_ID}.md`;                       // Telegram：无前缀，kvKey = `${fileId}.${ext}`
/**
 * ⚠️ D1 的 files.id 对 Telegram 文件来说 = **kvKey 本身**（带扩展名）。
 *
 * 因为 `deriveIndexId()` 只剥离**已知存储前缀**（`img:` / `r2:` / `vid:` …），
 * 而 Telegram 的 kvKey 没有前缀，于是原样返回 —— 带上 `.md` 后缀。
 * 这一点很容易写错（我第一版测试就拿裸 fileId 去查表，结果误判为"没插进去"），
 * 所以这里用 TG_D1_ID 明确区分"存储 fileId"与"D1 主键"。
 */
const TG_D1_ID = TG_KEY;
const TG_META = {
  fileName: 'K-Vault-Next-vs-K-Vault.md',
  fileSize: 8192,
  TimeStamp: 1759000000000,
  storageType: 'telegram',
  storage: 'telegram',
};

console.log('\n[1] 老文件（D1 无行）→ 补插后改名成功');
{
  // 关键前提：KV 查得到（所以列表里看得见），D1 表里空
  const env = { ...makeMigratedEnv(), img_url: makeKv({ [TG_KEY]: TG_META }) };
  const { status, body } = await rename(env, TG_KEY, '新名字.md');

  check('返回 200（不再报 Image metadata not found）', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('新文件名已返回', body.fileName === '新名字.md', JSON.stringify(body.fileName));

  const row = env._db.prepare("SELECT * FROM files WHERE id = ?").get(TG_D1_ID);
  check('D1 里补出了这一行', !!row, 'SQLite 没有对应文件行');
  check('补出的行带着新名字', row?.file_name === '新名字.md', JSON.stringify(row?.file_name));
  check('补出的行未丢原始大小', Number(row?.file_size) === 8192, JSON.stringify(row?.file_size));
}

console.log('\n[2] 正常文件（D1 已有行）→ 走 UPDATE，不产生重复');
{
  const env = {
    ...makeMigratedEnv(),
    img_url: makeKv({ [TG_KEY]: TG_META }),
  };
  env._db.prepare(`INSERT INTO files (id, kv_key, file_name, file_size, storage, uploaded_at, created_at, updated_at)
    VALUES (?, ?, ?, 8192, 'telegram', 1, 1, 1)`).run(TG_D1_ID, TG_KEY, '旧名.md');
  const count = env._db.prepare('SELECT count(*) AS total FROM files');
  const before = count.get().total;
  const { status, body } = await rename(env, TG_KEY, '改后.md');

  check('返回 200', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('行数不变（未插重复行）', count.get().total === before, `${before} → ${count.get().total}`);
  check('文件名已更新', env._db.prepare("SELECT * FROM files WHERE id = ?").get(TG_D1_ID)?.file_name === '改后.md');
}

console.log('\n[3] 补插失败 → 回落 KV，仍返回成功（不阻断改名）');
{
  const env = { ...makeMigratedEnv(), img_url: makeKv({ [TG_KEY]: TG_META }) };
  env._db.exec(`CREATE TRIGGER fail_backfill BEFORE INSERT ON files
    BEGIN SELECT RAISE(ABORT, 'Simulated insert failure'); END`);
  const { status, body } = await rename(env, TG_KEY, '兜底名.md');

  check('返回 200（D1 抖动不该阻断改名）', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  const kvMeta = env.img_url._store.get(TG_KEY);
  check('KV 里的文件名已更新', kvMeta?.fileName === '兜底名.md', JSON.stringify(kvMeta?.fileName));
}

console.log('\n[4] 文件真的不存在（KV 也查不到）→ 仍然 404');
{
  const env = { ...makeMigratedEnv(), img_url: makeKv({}) };
  const { status, body } = await rename(env, 'nonexistent-id.md', '随便.md');

  check('返回 404（不能把"查不到"也当成功）', status === 404, `status=${status}`);
  check('success = false', body.success === false, JSON.stringify(body));
}

console.log('\n[5] 无 D1 绑定（纯 KV 环境）→ KV 改名照常');
{
  const env = { img_url: makeKv({ [TG_KEY]: TG_META }) };
  const { status, body } = await rename(env, TG_KEY, '纯KV环境.md');

  check('返回 200', status === 200, `status=${status}`);
  check('success = true', body.success === true, JSON.stringify(body));
  check('KV 已更新', env.img_url._store.get(TG_KEY)?.fileName === '纯KV环境.md');
}

// 已接管的普通重命名与上面的迁移兼容场景不同：不能猜测补插或重放写入。
console.log('\n[6] 权威 D1 普通 rename：精确字段、明确回执、无复活/全行覆盖');

async function makeRenameEnv({ force = false } = {}) {
  const env = { ...makeMigratedEnv(), img_url: makeKv() };
  if (!(await ensureSchema(env)).ok) throw Error('fixture schema unavailable');
  // The historical metadata-only fixture ignores value writes; for this
  // cutover fixture faithfully retain raw config marker values too.
  const put = env.img_url.put.bind(env.img_url);
  env.img_url.put = async (key, value, options) => {
    if (options?.metadata) return put(key, value, options);
    env.img_url._store.set(key, value);
  };
  if (force) env.KVAULT_REQUIRE_D1 = '1';
  else {
    env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,'{}',1)")
      .run('rename-fixture');
    const get = env.img_url.get.bind(env.img_url);
    env.img_url.get = async (key, type) => {
      const value = await get(key);
      return type === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
    };
    await env.img_url.put('config:d1-migration', 'rename-fixture');
    await recordD1Authority(env, 'rename-fixture');
    await env.img_url.delete('config:d1-migration');
    await requireOperationalD1(env);
  }
  const db = env._db;
  const trace = { updates: 0, upserts: 0, kvReads: 0, kvWrites: 0, interleave: null, fault: null };
  const prepare = env.DB.prepare.bind(env.DB);
  const race = id => {
    if (trace.interleave?.id !== id) return;
    const apply = trace.interleave.apply;
    trace.interleave = null;
    apply();
  };
  env.DB.prepare = sql => {
    const stmt = prepare(sql);
    if (sql === 'SELECT * FROM files WHERE id = ? LIMIT 1') {
      // The old implementation reads a full row before the field update.
      return { bind(...args) {
        const bound = stmt.bind(...args);
        return { ...bound, async first() {
          const row = await bound.first();
          race(args[0]);
          return row;
        } };
      } };
    }
    if (sql.trimStart().startsWith('INSERT INTO files (')) {
      return { bind(...args) {
        const bound = stmt.bind(...args);
        return { ...bound, async run() { trace.upserts++; return bound.run(); } };
      } };
    }
    if (!sql.startsWith('UPDATE files SET file_name =')) return stmt;
    return { bind(...args) {
      const bound = stmt.bind(...args);
      const perform = async mode => {
        trace.updates++;
        race(args.at(-1));
        const execute = async () => {
          if (mode === 'run') return { results: [], ...await bound.run() };
          // SQLite executes the candidate's actual UPDATE RETURNING and measures
          // its real changes() immediately, before exposing a fixture receipt.
          const results = db.prepare(sql).all(...args);
          return { success: true, results, meta: { changes: db.prepare('SELECT changes() AS n').get().n } };
        };
        return trace.fault ? trace.fault(execute) : execute();
      };
      return { async run() { return perform('run'); }, async all() { return perform('all'); } };
    } };
  };
  for (const method of ['getWithMetadata', 'put', 'delete']) {
    const original = env.img_url[method].bind(env.img_url);
    env.img_url[method] = async (...args) => {
      if (method === 'getWithMetadata') trace.kvReads++;
      else trace.kvWrites++;
      return original(...args);
    };
  }
  return { env, trace };
}

function seedRenameFile(env, id, storage = 'r2', kvKey = storage + ':' + id) {
  const extra = storage === 'telegram'
    ? { telegramChunked: true, telegramChunks: [{ fileId: 'fixture-part-one', size: 5 }, { fileId: 'fixture-part-two', size: 7 }] }
    : { storageNode: 'fixture-node', contentVersion: 'v1', s3VersionId: 'fixture-version' };
  env._db.prepare(
    `INSERT INTO files(id,kv_key,storage,storage_key,storage_extra,file_name,file_size,mime,folder_path,
      uploaded_at,content_sha,list_type,label,liked,share_slug,share_password_salt,share_password_hash,
      share_expires_at,share_max_downloads,share_download_count,created_at,updated_at,share_title,share_description)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, kvKey, storage, 'fixture-object-' + id, JSON.stringify(extra), id + '.bin', 12,
    'application/octet-stream', 'dir', 1000, 'fixture-sha-' + id, 'None', 'fixture-label', 1,
    'share-' + id, 'fixture-salt', 'fixture-metadata', 4000, 3, 1, 500, 900, 'title', 'description');
}
const renameRow = (env, id) => env._db.prepare('SELECT * FROM files WHERE id = ?').get(id);
const otherColumns = row => JSON.stringify(Object.fromEntries(
  Object.entries(row || {}).filter(([key]) => key !== 'file_name' && key !== 'updated_at')
));
async function observedRename(env, fileId, value, { query = true } = {}) {
  const path = 'https://local.test/api/manage/editName/' + encodeURIComponent(fileId);
  try {
    const response = await onRequest({
      request: new Request(query ? path + '?newName=' + encodeURIComponent(value) : path),
      params: { id: encodeURIComponent(fileId), ...(!query ? { name: value } : {}) },
      env,
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('Cache-Control') };
  } catch (error) {
    return { status: 0, body: { error: error?.message } };
  }
}
const unknown = response => response.status === 503 && response.body.success === false &&
  response.body.error === 'D1_UNAVAILABLE' && response.body.message?.includes('刷新') &&
  response.cache?.includes('no-store') && !Object.hasOwn(response.body, 'fileName');

{
  const { env, trace } = await makeRenameEnv();
  for (const [id, storage, key] of [['one','r2','r2:one'], ['two','s3','s3:two'], ['three','telegram','telegram:three'],
    ['legacy','r2',null], ['empty-key','r2','']]) {
    seedRenameFile(env, id, storage, key);
    const before = otherColumns(renameRow(env, id));
    const requested = '新 文件-' + id + '.bin';
    const response = await observedRename(env, key || id, '  ' + requested + '  ');
    check(storage + '/' + id + ' 合法普通重命名、实际 key 与其它所有列完整',
      response.status === 200 && response.body.success === true && response.body.fileName === requested &&
      response.body.key === (key || id) && renameRow(env, id).file_name === requested &&
      otherColumns(renameRow(env, id)) === before);
  }
  const before = otherColumns(renameRow(env, 'one'));
  const alias = await observedRename(env, 'doc:one', '保留别名.bin');
  const same = await observedRename(env, 'one', '保留别名.bin', { query: false });
  check('原存储前缀别名、裸 ID、路径参数与同名更新均保持成功契约',
    alias.status === 200 && alias.body.key === 'r2:one' && same.status === 200 &&
    same.body.key === 'r2:one' && same.body.fileName === '保留别名.bin' &&
    otherColumns(renameRow(env, 'one')) === before);
  const count = trace.updates;
  seedRenameFile(env, 'trashed');
  env._db.prepare("UPDATE files SET trashed_at=1000 WHERE id='trashed'").run();
  seedRenameFile(env, 'marker');
  env._db.prepare("UPDATE files SET is_folder=1 WHERE id='marker'").run();
  check('确认不存在、回收站、目录标记为404，不猜测补插',
    (await observedRename(env, 'r2:absent', 'x')).status === 404 &&
    (await observedRename(env, 'r2:trashed', 'x')).status === 404 &&
    (await observedRename(env, 'r2:marker', 'x')).status === 404 &&
    !renameRow(env, 'absent') && renameRow(env, 'trashed').file_name === 'trashed.bin' &&
    renameRow(env, 'marker').file_name === 'marker.bin' && count === 7 && trace.upserts === 0);
  check('权威正常请求不读取旧 KV 文件元数据、不写旧文件记录',
    trace.kvReads === 0 && trace.kvWrites === 0);
  env._db.close();
}
{
  const { env, trace } = await makeRenameEnv({ force: true });
  seedRenameFile(env, 'removed');
  trace.interleave = { id: 'removed', apply() {
    // Simulate another operation removing only the synthetic metadata row.
    // No storage provider, physical file or external data is involved.
    env._db.prepare("DELETE FROM files WHERE id='removed'").run();
  } };
  const beforeRemoveUpserts = trace.upserts;
  const removed = await observedRename(env, 'r2:removed', '不复活.bin');
  check('并发删除后 UPDATE 零行 → 404/409，不能重新插入陈旧记录',
    [404,409].includes(removed.status) && !renameRow(env, 'removed') && trace.upserts === beforeRemoveUpserts,
    JSON.stringify({ status: removed.status, exists: Boolean(renameRow(env, 'removed')), upserts: trace.upserts - beforeRemoveUpserts }));
  seedRenameFile(env, 'recycled');
  trace.interleave = { id: 'recycled', apply() {
    env._db.prepare("UPDATE files SET trashed_at=1000 WHERE id='recycled'").run();
  } };
  const beforeTrashUpserts = trace.upserts;
  const recycled = await observedRename(env, 'r2:recycled', '不改回收站.bin');
  check('并发回收后 UPDATE 零行不假成功、保留回收站行及原名',
    [404,409].includes(recycled.status) && renameRow(env, 'recycled').file_name === 'recycled.bin' &&
    renameRow(env, 'recycled').trashed_at === 1000 && trace.upserts === beforeTrashUpserts,
    JSON.stringify({status: recycled.status, name:renameRow(env, 'recycled').file_name, upserts: trace.upserts - beforeTrashUpserts}));
  seedRenameFile(env, 'race', 'telegram');
  let concurrentColumns;
  trace.interleave = { id: 'race', apply() {
    env._db.prepare(`UPDATE files SET folder_path='new-folder',content_sha='new-sha',storage_key='new-fixture-object',
      storage_extra=?,share_password_hash='new-fixture-metadata',liked=0 WHERE id='race'`)
      .run(JSON.stringify({ telegramChunked: true, telegramChunks: [{ fileId: 'new-fixture-part', size: 12 }] }));
    concurrentColumns = otherColumns(renameRow(env, 'race'));
  } };
  const beforeRaceUpserts = trace.upserts;
  const raced = await observedRename(env, 'telegram:race', '改名后.bin');
  check('并发其它元数据改动不被覆盖，清单、定位、摘要、保护字段等逐列保全',
    raced.status === 200 && concurrentColumns && renameRow(env, 'race').file_name === '改名后.bin' &&
    otherColumns(renameRow(env, 'race')) === concurrentColumns && trace.upserts === beforeRaceUpserts);
  env._db.close();
}
{
  const { env, trace } = await makeRenameEnv({ force: true });
  const initialCache = globalThis.caches;
  const purged = [];
  globalThis.caches = { default: { async delete(request) {
    purged.push(decodeURIComponent(new URL(request.url).pathname.split('/').at(-1)));
    return true;
  } } };
  try {
    const cases = [
      ['明确失败零行', () => ({ success: false, results: [], meta: { changes: 0 } }), false],
      ['明确失败但声称变化量1', () => ({ success: false, results: [], meta: { changes: 1 } }), false],
      ['无确认结果', () => undefined, false],
      ['未执行异常', () => { throw Error('fixture write unavailable'); }, false],
      ['提交后回执丢失', () => undefined, true],
      ['提交后响应异常', () => { throw Error('fixture response lost'); }, true],
      ['缺成功标记', r => ({ results: r?.results, meta: r?.meta }), true],
      ['畸形成功标记', r => ({ ...r, success: 'true' }), true],
      ['缺变化量', r => ({ ...r, meta: {} }), true],
      ['行结果存在却声称变化量0', r => ({ ...r, meta: { changes: 0 } }), true],
      ['错误变化量2', r => ({ ...r, meta: { changes: 2 } }), true],
      ['缺结果集', r => ({ success: true, meta: r?.meta }), true],
      ['行数与变化量不符', r => ({ ...r, results: [] }), true],
      ['错误ID', r => ({ ...r, results: [{ ...r?.results?.[0], id: 'other' }] }), true],
      ['畸形实际 key', r => ({ ...r, results: [{ ...r?.results?.[0], kv_key: 42 }] }), true],
      ['实际 key 不符', r => ({ ...r, results: [{ ...r?.results?.[0], kv_key: 'r2:other' }] }), true],
      ['返回名称不符', r => ({ ...r, results: [{ ...r?.results?.[0], file_name: 'other-name' }] }), true],
    ];
    for (let index = 0; index < cases.length; index++) {
      const [label, transform, execute] = cases[index];
      const id = 'fault-' + index;
      seedRenameFile(env, id);
      const before = otherColumns(renameRow(env, id));
      const oldUpdates = trace.updates;
      const oldUpserts = trace.upserts;
      const oldPurges = purged.length;
      const requested = 'new-' + id;
      trace.fault = async work => transform(execute ? await work() : undefined);
      const response = await observedRename(env, 'doc:' + id, requested);
      // Invalidating the normal byte-cache aliases is safe even if the
      // already-targeted rename may have committed; never touch file data.
      const cacheKeys = purged.slice(oldPurges);
      check(label + ' → 未确认503/no-store，不猜测补插、改其它列或重复写',
        unknown(response) && trace.updates === oldUpdates + 1 && trace.upserts === oldUpserts &&
        renameRow(env, id).file_name === (execute ? requested : id + '.bin') &&
        otherColumns(renameRow(env, id)) === before &&
        cacheKeys.includes('r2:' + id) && cacheKeys.every(key => key === id || key.endsWith(':' + id)) &&
        trace.kvReads === 0 && trace.kvWrites === 0,
        JSON.stringify({ status:response.status, actualName:renameRow(env,id).file_name, upserts:trace.upserts-oldUpserts, otherFieldsIntact:otherColumns(renameRow(env,id))===before }));
    }
    trace.fault = null;
    seedRenameFile(env, 'cache-ok');
    const start = purged.length;
    const result = await observedRename(env, 'doc:cache-ok', 'cache-new');
    check('成功仍按同一 ID 和别名失效字节缓存，不触及其它 ID',
      result.status === 200 && purged.slice(start).includes('r2:cache-ok') &&
      purged.slice(start).every(key => key === 'cache-ok' || key.endsWith(':cache-ok')));
    trace.fault = async work => ({ ...await work(), success: false });
    check('否定空回执不是确认的404', unknown(await observedRename(env, 'r2:missing', 'name')));
    const purgesBeforeMissingBinding = purged.length;
    delete env.DB;
    check('权威 D1 缺绑定返回503，禁止旧元数据回落或无谓缓存失效',
      unknown(await observedRename(env, 'r2:cache-ok', 'name')) && purged.length === purgesBeforeMissingBinding);
  } finally {
    if (initialCache === undefined) delete globalThis.caches;
    else globalThis.caches = initialCache;
    env._db.close();
  }
}
{
  const env = { ...makeMigratedEnv(), img_url: makeKv() };
  env.img_url.get = async () => { throw Error('fixture authority unreadable'); };
  check('权威状态无法确认返回503，不写任何旧KV',
    unknown(await observedRename(env, 'r2:unknown', 'name')) && env.img_url._store.size === 0);
  env._db.close();
}

// Exercise the ordinary management UI using its actual classic module.
// The shared error helper historically renders the string code first.
{
  const calls = [], toasts = [];
  let reply = {
    success: false, error: 'D1_UNAVAILABLE',
    message: '重命名结果未确认，请刷新文件列表核对后再操作。',
  };
  const { methods } = readAdminOptions({
    KVault: { errorMessage: (payload, fallback) => payload.error || fallback },
    fetch: async path => { calls.push(path); return { json: async () => reply }; },
  });
  const app = { askPrompt: async () => '新名称.bin', showToast: (message, level) => toasts.push([message, level]) };
  const item = { name: 'r2:fixture-ui', metadata: { fileName: '原名称.bin' } };
  await methods.editName.call(app, item);
  check('普通管理 UI 对未知结果展示刷新核对提示、不改本地名称、不重复发请求',
    calls.length === 1 && item.metadata.fileName === '原名称.bin' &&
    toasts[0]?.join(',') === reply.message + ',error');
  reply = { success: true, fileName: '新名称.bin', key: item.name };
  await methods.editName.call(app, item);
  check('普通 UI 成功响应仍原样更新显示名及成功提示',
    calls.length === 2 && item.metadata.fileName === '新名称.bin' &&
    toasts[1]?.join(',') === '重命名成功,success');
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
