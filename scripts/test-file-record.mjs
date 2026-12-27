// 用 node:sqlite 模拟 D1，验证 file-record.js 的 D1 优先 + KV 回落行为
import { makeMigratedEnv } from './test-utils.mjs';
import { ensureSchema } from '../functions/utils/schema.js';
import { recordD1Authority, requireOperationalD1 } from '../functions/utils/d1-authority.js';
import { onRequest as toggleLike } from '../functions/api/manage/toggleLike/[id].js';

// ---- 构造 D1 兼容壳 ----
// 迁移按序全量应用（0001 + 0002 + ...），避免新增迁移后此处 schema 落后
const { DB } = makeMigratedEnv();

// ---- 构造 KV 兼容壳 ----
function makeKV() {
  const store = new Map();
  return {
    async put(k, v, o) { store.set(k, { value: v, metadata: o?.metadata }); },
    async get(k) { const e = store.get(k); return e ? e.value : null; },
    async getWithMetadata(k) { const e = store.get(k); return e ? { value: e.value, metadata: e.metadata } : null; },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [...store.keys()].map(n => ({ name: n })), list_complete: true }; },
    _store: store,
  };
}

const { getRecordWithKey, registerFileRecord, putRecordIndex, deleteRecordIndex } =
  await import('../functions/utils/file-record.js');

let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; console.log('  ✅', name); } else { fail++; console.log('  ❌', name); } }

// ===== 场景 1：D1 已绑定，记录在 D1 =====
console.log('\n[场景1] D1 已绑定，记录在 D1');
{
  const env = { DB, img_url: makeKV() };
  await registerFileRecord(env, 'r2:abc.png', { fileName: 'abc.png', fileSize: 100, storageType: 'r2', TimeStamp: 1000, r2Key: 'abc.png' });
  const r = await getRecordWithKey(env, 'r2:abc.png');
  check('D1 命中，返回 record', !!r.record?.metadata);
  check('fileName 正确', r.record?.metadata?.fileName === 'abc.png');
  check('kvKey 正确', r.kvKey === 'r2:abc.png');
  check('r2Key 还原', r.record?.metadata?.r2Key === 'abc.png');
}

// ===== 场景 2：裸 ID 查 D1 =====
console.log('\n[场景2] 用裸 ID 查（D1 主键直达）');
{
  const env = { DB, img_url: makeKV() };
  const r = await getRecordWithKey(env, 'abc.png');
  check('裸 ID 命中 D1', !!r.record?.metadata);
  check('kvKey 回填为 r2:abc.png', r.kvKey === 'r2:abc.png');
}

// ===== 场景 3：D1 未绑定 → 回落 KV =====
console.log('\n[场景3] D1 未绑定，回落 KV');
{
  const kv = makeKV();
  await kv.put('r2:xyz.png', '', { metadata: { fileName: 'xyz.png', fileSize: 50, storageType: 'r2' } });
  const env = { img_url: kv };   // 无 DB
  await putRecordIndex(env, 'r2:xyz.png', { metadata: { fileName: 'xyz.png', fileSize: 50, storageType: 'r2' } }); // 旧兼容模式仍是 no-op
  const r = await getRecordWithKey(env, 'r2:xyz.png');
  check('KV 命中', r.record?.metadata?.fileName === 'xyz.png');
  const r2 = await getRecordWithKey(env, 'xyz.png');  // 裸 ID 前缀探测
  check('裸 ID 前缀探测命中', r2.record?.metadata?.fileName === 'xyz.png');
}

// ===== 场景 4：D1 miss → 回落 KV（D1 写失败兜底）=====
console.log('\n[场景4] D1 绑定但记录只在 KV（写失败兜底）');
{
  const kv = makeKV();
  await kv.put('s3:only-kv.bin', '', { metadata: { fileName: 'only-kv.bin', storageType: 's3' } });
  const env = { DB, img_url: kv };
  const r = await getRecordWithKey(env, 's3:only-kv.bin');
  check('D1 miss 后 KV 兜住', r.record?.metadata?.fileName === 'only-kv.bin');
}

// ===== 场景 5：缺少显式 metadata 不得从历史 KV 副本恢复 D1 记录 =====
console.log('\n[场景5] 隐式登记必须拒绝且不读取 KV 元数据');
for (const [name, required] of [['兼容期', false], ['权威期', true]]) {
  const tag = required ? 'required' : 'compat';
  const kv = makeKV();
  const fresh = `r2:implicit-${tag}-new.png`;
  const protectedKey = `r2:implicit-${tag}-protected.png`;
  const absent = `r2:implicit-${tag}-absent.png`;
  const trusted = { fileName: 'D1-only-protected.png', fileSize: 10, storageType: 'r2',
    TimeStamp: Date.UTC(2026, 1, 1), sharePasswordHash: 'fixture-protected-hash', sharePasswordSalt: 'fixture-salt' };
  const stale = { fileName: 'Stale KV copy.png', fileSize: 10, storageType: 'r2' };
  await kv.put(fresh, '', { metadata: stale });
  await kv.put(protectedKey, '', { metadata: stale });
  await registerFileRecord({ DB, img_url: kv }, protectedKey, trusted);
  const readRow = key => DB.prepare('SELECT file_name, share_password_hash FROM files WHERE id = ?').bind(key.slice(3)).first();
  const old = await readRow(protectedKey);
  check(name + '：先有受保护的权威记录', old?.share_password_hash === trusted.sharePasswordHash);
  let kvReads = 0;
  const getWithMetadata = kv.getWithMetadata;
  kv.getWithMetadata = async key => { kvReads++; return getWithMetadata(key); };
  let writes = 0;
  const env = { img_url: kv, DB: { ...DB, prepare(sql) {
    if (/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) writes++;
    return DB.prepare(sql);
  } }, ...(required ? { KVAULT_REQUIRE_D1: '1' } : {}) };
  let rejected = 0;
  for (const [key, options] of [[fresh, undefined], [protectedKey, {}], [absent, { metadata: null }]]) {
    try { await putRecordIndex(env, key, options); }
    catch (error) { if (error instanceof TypeError && /metadata/i.test(error.message)) rejected++; }
  }
  check(name + '：无 metadata / 空 options / null metadata 全部明确拒绝', rejected === 3);
  check(name + '：零 KV 元数据读取', kvReads === 0);
  check(name + '：零 D1 写入', writes === 0);
  check(name + '：旧 KV 未复活为新 D1 记录', (await readRow(fresh)) === null);
  const after = await readRow(protectedKey);
  check(name + '：旧 KV 未覆盖 D1 文件名和分享密码',
    after?.file_name === old.file_name && after?.share_password_hash === old.share_password_hash);
  const writesBeforeDelete = writes;
  await deleteRecordIndex(env, absent);
  check(name + '：deleteRecordIndex 仍是安全 no-op', writes === writesBeforeDelete);
}

// ===== 场景 6：putRecordIndex 带 metadata 时顺手写 D1 =====
console.log('\n[场景6] putRecordIndex 传 metadata → 写 D1');
{
  const env = { DB, img_url: makeKV() };
  await putRecordIndex(env, 'r2:viaput.png', { metadata: { fileName: 'viaput.png', storageType: 'r2', TimeStamp: 3000 } });
  const r = await getRecordWithKey(env, 'r2:viaput.png');
  check('通过 putRecordIndex 写入 D1 成功', r.record?.metadata?.fileName === 'viaput.png');
}

// Explicit registration still uses its complete provider metadata, never a stale KV
// record or compact Telegram mirror. A bound ordinary explicit registration
// must confirm D1; the lower-level historical writer retains its result contract.
{
  const kv = makeKV();
  const key = 'telegram:explicit-manifest-fixture.bin';
  const env = { DB, img_url: kv, KVAULT_REQUIRE_D1: '1' };
  const metadata = { fileName: 'complete-manifest.bin', storageType: 'telegram', fileSize: 8,
    TimeStamp: Date.UTC(2026, 1, 1), telegramChunked: true, telegramFileId: 'part-a',
    telegramChunks: [{ i: 0, fileId: 'part-a', size: 4 }, { i: 1, fileId: 'part-b', size: 4 }],
    shareSlug: 'explicit-index-slug' };
  await kv.put(key, '', { metadata: { fileName: 'old-compact-record.bin' } });
  let reads = 0;
  const getWithMetadata = kv.getWithMetadata;
  kv.getWithMetadata = async id => { reads++; return getWithMetadata(id); };
  const result = await putRecordIndex(env, key, { metadata });
  const { record } = await getRecordWithKey(env, key);
  check('显式登记仍返回 ok 回执并保留完整 Telegram 清单',
    result?.ok === true && JSON.stringify(record?.metadata?.telegramChunks) === JSON.stringify(metadata.telegramChunks));
  check('显式登记及权威读取不读取旧 KV 元数据', reads === 0);
  const collision = { metadata: { ...metadata, fileName: 'other-file.bin' } };
  const legacy = await registerFileRecord({ DB, img_url: kv }, 'telegram:explicit-duplicate-compat.bin', collision.metadata);
  check('历史内部低层登记失败仍返回非 ok 回执', legacy?.ok === false);
  let boundUnavailable = false;
  try { await putRecordIndex({ DB, img_url: kv }, 'telegram:explicit-duplicate-compat.bin', collision); }
  catch (error) { boundUnavailable = error?.code === 'D1_UNAVAILABLE' && error?.status === 503; }
  check('普通已绑定D1显式登记失败，无环境flag也拒绝且不回读 KV', boundUnavailable && reads === 0);
  let unavailable = false;
  try { await putRecordIndex(env, 'telegram:explicit-duplicate-required.bin', collision); }
  catch (error) { unavailable = error?.code === 'D1_UNAVAILABLE'; }
  check('权威期显式写入失败仍抛 D1_UNAVAILABLE 且不回读 KV', unavailable && reads === 0);
}

// ===== 场景 7：metadata 缺 storageKey 字段 → 从 kvKey 兜底推导 =====
console.log('\n[场景7] metadata 无 r2Key，从 kvKey 兜底推导');
{
  const env = { DB, img_url: makeKV() };
  await registerFileRecord(env, 'r2:fallback.png', { fileName: 'fallback.png', storageType: 'r2', TimeStamp: 4000 });
  const r = await getRecordWithKey(env, 'r2:fallback.png');
  check('storage_key 从 kvKey 推导成功', r.record?.metadata?.r2Key === 'fallback.png');
  const stored = await DB.prepare('SELECT file_size, content_sha, share_title, share_description FROM files WHERE id=?')
    .bind('fallback.png').first();
  check('旧元数据缺大小、摘要和分享文案：写入 0 / NULL，读出不伪造文案',
    stored?.file_size === 0 && stored.content_sha === null && stored.share_title === null &&
    stored.share_description === null && r.record.metadata.fileSize === 0 &&
    !Object.hasOwn(r.record.metadata, 'shareTitle') && !Object.hasOwn(r.record.metadata, 'shareDescription'));
}

// ===== 收藏仅切换当前 D1 行的 liked，不重构/覆盖任何其他字段 =====
console.log('\n[场景8] 权威 D1 收藏的原子性、字段完整性和明确回执');

async function likeEnv({ force = false } = {}) {
  const env = { ...makeMigratedEnv(), img_url: makeKV() };
  if (!(await ensureSchema(env)).ok) throw Error('fixture schema unavailable');
  if (force) env.KVAULT_REQUIRE_D1 = '1';
  else {
    env._db.prepare("INSERT INTO deployment_d1_upgrade(singleton,database_id,state,ready_at) VALUES(1,?,'{}',1)")
      .run('like-fixture');
    const get = env.img_url.get.bind(env.img_url);
    env.img_url.get = async (key, type) => {
      const value = await get(key);
      return type === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
    };
    await env.img_url.put('config:d1-migration', 'like-fixture');
    await recordD1Authority(env, 'like-fixture');
    await env.img_url.delete('config:d1-migration');
    await requireOperationalD1(env);
  }
  const trace = { writes: 0, kvReads: 0, kvMutations: 0, fault: null, interleave: null };
  const db = env._db;
  const prepared = env.DB.prepare.bind(env.DB);
  const race = id => { if (trace.interleave?.id === id) {
    const fn = trace.interleave.apply;
    trace.interleave = null;
    fn();
  } };
  env.DB.prepare = sql => {
    const stmt = prepared(sql);
    if (sql === 'SELECT * FROM files WHERE id = ? LIMIT 1') {
      // Old full-row read/UPSERT path: update unrelated columns after its
      // read has captured the stale row, but before the actual like write.
      return { bind(...args) {
        const bound = stmt.bind(...args);
        return { ...bound, async first() {
          const row = await bound.first();
          race(args[0]);
          return row;
        } };
      } };
    }
    if (!sql.startsWith('UPDATE files SET liked =')) return stmt;
    return { bind(...args) {
      return { async all() {
        trace.writes++;
        // UPDATE RETURNING pins the current target directly; execute the
        // interleaved change immediately before the toggle statement.
        race(args.at(-1));
        const execute = () => {
          const results = db.prepare(sql).all(...args);
          const changes = db.prepare('SELECT changes() AS n').get().n;
          return { success: true, results, meta: { changes } };
        };
        return trace.fault ? trace.fault(execute) : execute();
      } };
    } };
  };
  for (const method of ['getWithMetadata', 'list', 'put', 'delete']) {
    const original = env.img_url[method].bind(env.img_url);
    env.img_url[method] = async (...args) => {
      if (method === 'getWithMetadata' || method === 'list') trace.kvReads++;
      else trace.kvMutations++;
      return original(...args);
    };
  }
  return { env, trace };
}

function seedLikeFile(env, id, storage = 'r2', kvKey = storage + ':' + id) {
  const extra = storage === 'telegram'
    ? { telegramChunked: true, telegramChunkSize: 5, telegramChunks: [{ fileId: 'fixture-one', size: 5 }, { fileId: 'fixture-two', size: 7 }] }
    : { storageNode: 'synthetic-node', contentVersion: 'synthetic-version', s3VersionId: 'synthetic-s3-version' };
  env._db.prepare(
    `INSERT INTO files(id,kv_key,storage,storage_key,storage_extra,file_name,file_size,mime,folder_path,
      uploaded_at,content_sha,list_type,label,liked,share_slug,share_password_salt,share_password_hash,
      share_expires_at,share_max_downloads,share_download_count,created_at,updated_at,share_title,share_description)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, kvKey, storage, 'object-' + id, JSON.stringify(extra), id + '.bin', 12,
    'application/octet-stream', 'dir', 1000, 'fingerprint-' + id, 'None', 'fixture-tag', 0,
    'share-' + id, 'fixture-salt', 'fixture-hash', 2000, 3, 1, 800, 900, 'title', 'description');
}
const likeRow = (env, id) => env._db.prepare('SELECT * FROM files WHERE id = ?').get(id);
const otherLikeColumns = row => JSON.stringify(Object.fromEntries(
  Object.entries(row || {}).filter(([key]) => key !== 'liked' && key !== 'updated_at')
));
async function callLike(env, key) {
  try {
    const response = await toggleLike({ env, params: { id: encodeURIComponent(key) },
      request: new Request('https://local.test/api/manage/toggleLike/' + encodeURIComponent(key), { method: 'POST' }) });
    return { status: response.status, body: await response.json(), cache: response.headers.get('Cache-Control') };
  } catch (error) {
    return { status: 0, body: { error: error?.message } };
  }
}

{
  const { env, trace } = await likeEnv();
  for (const [id, storage, kvKey] of [['one','r2','r2:one'], ['two','s3','s3:two'], ['three','telegram','telegram:three'],
    ['legacy','r2',null], ['empty-key','r2','']]) {
    seedLikeFile(env, id, storage, kvKey);
    const before = otherLikeColumns(likeRow(env, id));
    const result = await callLike(env, kvKey || id);
    check(storage + '/' + id + ' 正常收藏200、相同记录所有其它列逐字段保持',
      result.status === 200 && result.body.success === true && result.body.liked === true &&
      result.body.key === (kvKey || id) && likeRow(env, id).liked === 1 &&
      otherLikeColumns(likeRow(env, id)) === before);
  }
  const before = otherLikeColumns(likeRow(env, 'one'));
  const alias = await callLike(env, 'doc:one');
  const bare = await callLike(env, 'one');
  check('既有存储前缀别名/裸 ID 仍指向相同记录并返回真实 key',
    alias.status === 200 && alias.body.key === 'r2:one' && alias.body.liked === false &&
    bare.status === 200 && bare.body.key === 'r2:one' && bare.body.liked === true &&
    otherLikeColumns(likeRow(env, 'one')) === before);
  const count = trace.writes;
  const missing = await callLike(env, 'r2:missing');
  seedLikeFile(env, 'trashed');
  env._db.prepare("UPDATE files SET trashed_at = 1000 WHERE id = 'trashed'").run();
  seedLikeFile(env, 'marker');
  env._db.prepare("UPDATE files SET is_folder = 1 WHERE id = 'marker'").run();
  check('确认缺失、回收站、目录标记均404，不回填新记录',
    missing.status === 404 && (await callLike(env, 'r2:trashed')).status === 404 &&
    (await callLike(env, 'r2:marker')).status === 404 && !likeRow(env, 'missing') &&
    likeRow(env, 'trashed').liked === 0 && likeRow(env, 'marker').liked === 0 && count === 7);
  check('权威路径无 KV 文件读取/元数据写入',
    trace.kvReads === 0 && trace.kvMutations === 0);
  env._db.close();
}
{
  const { env, trace } = await likeEnv({ force: true });
  seedLikeFile(env, 'race', 'telegram', 'telegram:race');
  let concurrentColumns;
  trace.interleave = { id: 'race', apply() {
    env._db.prepare(`UPDATE files SET folder_path='new-folder',file_name='new-name',share_password_hash='new-fixture-hash',
      content_sha='new-fingerprint',storage_key='new-object',storage_extra=? WHERE id='race'`)
      .run(JSON.stringify({ telegramChunked: true, telegramChunks: [{ fileId: 'new-fixture-part', size: 12 }] }));
    concurrentColumns = otherLikeColumns(likeRow(env, 'race'));
  } };
  const raced = await callLike(env, 'telegram:race');
  check('竞态：另一操作的哈希、目录、名字、保护字段、载荷定位及完整分片清单不被收藏覆盖',
    raced.status === 200 && raced.body.liked === true && concurrentColumns &&
    otherLikeColumns(likeRow(env, 'race')) === concurrentColumns);
  seedLikeFile(env, 'concurrent');
  const before = otherLikeColumns(likeRow(env, 'concurrent'));
  const oldWrites = trace.writes;
  const toggles = await Promise.all([callLike(env, 'r2:concurrent'), callLike(env, 'concurrent')]);
  check('两请求并发各切换一次：一真一假，最终还原初始状态，其他字段不变',
    toggles.every(r => r.status === 200 && r.body.key === 'r2:concurrent') &&
    toggles.map(r => String(r.body.liked)).sort().join(',') === 'false,true' &&
    likeRow(env, 'concurrent').liked === 0 &&
    otherLikeColumns(likeRow(env, 'concurrent')) === before && trace.writes === oldWrites + 2);
  env._db.close();
}
{
  const { env, trace } = await likeEnv({ force: true });
  seedLikeFile(env, 'unknown');
  const before = otherLikeColumns(likeRow(env, 'unknown'));
  const cases = [
    ['明确失败', () => ({ success: false, results: [], meta: { changes: 0 } }), false],
    ['未执行异常', () => { throw Error('fixture unavailable'); }, false],
    ['已执行后响应异常', () => { throw Error('fixture response lost'); }, true],
    ['缺成功标记', r => ({ results: r.results, meta: r.meta }), true],
    ['畸形成功标记', r => ({ ...r, success: 'true' }), true],
    ['缺变化量', r => ({ ...r, meta: {} }), true],
    ['错误变化量0', r => ({ ...r, meta: { changes: 0 } }), true],
    ['错误变化量2', r => ({ ...r, meta: { changes: 2 } }), true],
    ['缺结果', r => ({ success: true, meta: r.meta }), true],
    ['写回执与行数不符', r => ({ ...r, results: [] }), true],
    ['错误ID', r => ({ ...r, results: [{ ...r.results[0], id: 'another' }] }), true],
    ['畸形实际 key 类型', r => ({ ...r, results: [{ ...r.results[0], kv_key: 42 }] }), true],
    ['实际 key 身份不符', r => ({ ...r, results: [{ ...r.results[0], kv_key: 'r2:other' }] }), true],
    ['畸形 liked 值', r => ({ ...r, results: [{ ...r.results[0], liked: 'true' }] }), true],
  ];
  for (const [label, transform, execute] of cases) {
    trace.fault = work => transform(execute ? work() : undefined);
    const previous = likeRow(env, 'unknown').liked;
    const oldWrites = trace.writes;
    const result = await callLike(env, 'r2:unknown');
    check(label + ' → 503/no-store，不宣称成功、盲切第二次或改其它列',
      result.status === 503 && result.body.success === false && result.body.error === 'D1_UNAVAILABLE' &&
      result.cache?.includes('no-store') && !Object.hasOwn(result.body, 'liked') &&
      trace.writes === oldWrites + 1 && likeRow(env, 'unknown').liked === (execute ? 1 - previous : previous) &&
      otherLikeColumns(likeRow(env, 'unknown')) === before && trace.kvReads === 0 && trace.kvMutations === 0);
  }
  // A genuine authoritative miss is different from an empty failed receipt.
  trace.fault = execute => ({ ...execute(), success: false });
  check('否定空回执不得解释为404或旧KV文件命中',
    (await callLike(env, 'r2:absent')).status === 503 && trace.kvReads === 0);
  delete env.DB;
  check('强制 D1 但缺 DB → 503，不读取/重建旧KV记录',
    (await callLike(env, 'r2:unknown')).status === 503 && trace.kvReads === 0 && trace.kvMutations === 0);
  env._db.close();
}
{
  const env = { ...makeMigratedEnv(), img_url: makeKV() };
  env.img_url.get = async () => { throw Error('fixture authority unavailable'); };
  check('无法确认权威标记时拒绝收藏，不进入旧兼容写',
    (await callLike(env, 'r2:unknown')).status === 503 && env.img_url._store.size === 0);
  env._db.close();
}
{
  const kv = makeKV();
  await kv.put('r2:legacy-only', '', { metadata: { fileName: 'legacy.bin', TimeStamp: 1000, liked: false } });
  const result = await callLike({ img_url: kv, KV_LEGACY_WRITE: '1' }, 'r2:legacy-only');
  check('未接管旧 KV 兼容直接调用保持既有合法响应',
    result.status === 200 && result.body.liked === true);
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
