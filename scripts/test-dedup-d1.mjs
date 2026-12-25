/**
 * P4 测试：内容去重索引从 KV（`sha_dup:`）迁到 D1（`files.content_sha`）。
 *
 * 背景：原实现每次带 `deduplicate=true` 的上传都要**写一次 + 读一次** KV，
 * 而 KV 免费写额度只有 **1000 次/天** —— 全站最窄的一份额度，却被一个
 * 本质上是"缓存"的索引占着。D1 侧有 content_sha 查询索引，
 * 文件记录随上传落库时去重信息已就位，**不需要任何额外写入**。
 *
 * 本套件锁住三件事：
 *
 *   1. 查重结果与 KV 版逐字段一致（迁移不能改变对外行为）
 *   2. **D1 可用时一次 KV 都不读、不写**（否则等于没优化）
 *   3. **TTL 窗口语义被保住** —— KV 版带 90 天 `expirationTtl`，窗口过后
 *      允许重传；D1 的列没有 TTL，若不管就变成永久去重，语义会悄悄变严
 *
 * 第 3 条最容易漏：功能测试（"重复上传能秒传"）全绿，但窗口语义已经变了。
 *
 * 覆盖：
 *   [1] findByContentSha（含 TTL 窗口）
 *   [2] findDuplicate 统一形状
 *   [3] recordDuplicate 在 D1 可用时不得写 KV
 *   [4] D1 未绑定 → 完整回落 KV
 *
 * 运行：node scripts/test-dedup-d1.mjs
 */
import { findByContentSha, putFileRecord } from '../functions/utils/metadata-d1.js';
import { findDuplicate, recordDuplicate, DEDUP_KEY_PREFIX } from '../functions/utils/dedup-index.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { seedExplicitDedupAuthority } from './fixtures/explicit-dedup-authority.mjs';
import { ensureSchema } from '../functions/utils/schema.js';
import { DatabaseSync } from 'node:sqlite';
import { migrationFiles, wrapAsD1 } from './test-utils.mjs';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

const DAY = 24 * 3600 * 1000;

/** 带读写计数的 KV 替身。 */
function makeKv(initial = {}, options = {}) {
  const store = new Map(Object.entries(initial));
  const stats = { get: 0, put: 0 };
  return {
    _store: store,
    _stats: stats,
    async get(key, opts) {
      stats.get += 1;
      if (options.failGet) throw new Error('kv-down');
      if (!store.has(key)) return null;
      return (opts==='json'||opts?.type === 'json') ? store.get(key) : JSON.stringify(store.get(key));
    },
    async put(key, value, opts) {
      stats.put += 1;
      if (options.failPut) throw new Error('kv-down');
      store.set(key, opts?.type === 'json' ? JSON.parse(value) : JSON.parse(value));
    },
  };
}

/** 给 env 套一层 D1 查询计数器。 */
function countedEnv(base, extra = {}) {
  const stats = { queries: 0 };
  const env = { ...base, ...extra };
  env.DB = {
    prepare(sql) { stats.queries += 1; return base.DB.prepare(sql); },
    batch(statements) { return base.DB.batch(statements); },
  };
  env._d1Stats = stats;
  return env;
}

/** 写一条文件记录（走真实索引写入路径，ID 是剥离前缀后的裸 ID）。 */
async function seedFile(env, kvKey, over = {}) {
  const id = String(kvKey).replace(/^(r2|s3|img|vid|aud|doc|discord|hf|webdav|github):/, '');
  const ts = over.uploadedAt ?? (Date.now() - 1000);
  await putFileRecord(env, id, kvKey, {
    fileName: over.fileName || 'a.png',
    fileSize: over.fileSize ?? 1234,
    mime: over.mime || 'image/png',
    TimeStamp: ts,
    storageType: 'r2',
    storage: 'r2',
    r2Key: 'o/a.png',
    contentSha: over.contentSha ?? 'sha-abc',
  });
  // uploaded_at 由 metadataToColumns 从 TimeStamp 取，这里显式确认
  env._db.prepare('UPDATE files SET uploaded_at = ? WHERE id = ?').run(ts, id);
}

const TTL = 90 * 24 * 3600;

/* ============================================================
 * [1] findByContentSha
 * ============================================================ */

console.log('[1] findByContentSha（D1 直查）');
{
  const env = countedEnv(makeMigratedEnv());
  await seedFile(env, 'r2:a.png', { contentSha: 'sha-hit', fileName: 'a.png', mime: 'image/png' });

  const hit = await findByContentSha(env, 'sha-hit');
  check('命中 → 返回记录', Boolean(hit?.record?.metadata));
  check('命中 → kvKey 正确', hit?.kvKey === 'r2:a.png', `实际 ${hit?.kvKey}`);
  check('命中 → mime 已还原（原先只写不读，缺少回填）',
    hit?.record?.metadata?.mime === 'image/png', `实际 ${hit?.record?.metadata?.mime}`);
  check('未命中 → null', (await findByContentSha(env, 'sha-miss')) === null);
  check('空 sha → null', (await findByContentSha(env, '')) === null);
  check('D1 未绑定 → null', (await findByContentSha({}, 'sha-hit')) === null);

  // ---- TTL 窗口 ----
  check('TTL 窗口内 → 命中（刚上传）',
    Boolean(await findByContentSha(env, 'sha-hit', { ttlSeconds: TTL })));

  const oldEnv = countedEnv(makeMigratedEnv());
  await seedFile(oldEnv, 'r2:old.png', { contentSha: 'sha-old' });
  oldEnv._db.prepare('UPDATE files SET uploaded_at = ?').run(Date.now() - 200 * DAY);

  check('★ 超出 TTL 窗口 → 不命中（复刻 KV 的 expirationTtl）',
    (await findByContentSha(oldEnv, 'sha-old', { ttlSeconds: TTL })) === null);
  check('★ 同一条记录，不限窗口 → 仍命中',
    Boolean(await findByContentSha(oldEnv, 'sha-old')));
  check('边界：窗口内 1 天 → 命中',
    Boolean(await findByContentSha(oldEnv, 'sha-old', { ttlSeconds: 0 })));
}

/* ============================================================
 * [2] findDuplicate 统一形状
 * ============================================================ */

console.log('[2] findDuplicate 统一形状');
{
  const env = countedEnv(makeMigratedEnv());
  const uploadedAt = Date.now() - 5000;
  await seedFile(env, 'r2:pic.jpg', {
    contentSha: 'sha-uni', fileName: 'pic.jpg', fileSize: 999, mime: 'image/jpeg', uploadedAt,
  });

  const d1 = await findDuplicate(env, 'sha-uni', { ttlSeconds: TTL });
  check('source=d1', d1?.source === 'd1');
  check('kvKey 正确', d1?.kvKey === 'r2:pic.jpg');
  check('fileName 正确', d1?.fileName === 'pic.jpg');
  check('size 正确', d1?.size === 999);
  check('mime 正确', d1?.mime === 'image/jpeg');
  check('storage 正确', d1?.storage === 'r2');
  check('uploadedAt 是 ISO 串', /^\d{4}-\d{2}-\d{2}T/.test(d1?.uploadedAt || ''), d1?.uploadedAt);

  check('未命中 → null', (await findDuplicate(env, 'sha-none')) === null);

  // ---- KV 兜底形状必须一致 ----
  const kvEnv = { img_url: makeKv({
    [`${DEDUP_KEY_PREFIX}sha-kv`]: {
      publicId: 'r2:kv.png', fileName: 'kv.png', size: 7,
      mime: 'image/png', storage: 'r2', uploadedAt: '2026-01-01T00:00:00.000Z',
    },
  }) };
  const kv = await findDuplicate(kvEnv, 'sha-kv', { ttlSeconds: TTL });
  check('KV 回落 source=kv', kv?.source === 'kv');
  check('KV 回落 kvKey 正确（取 publicId）', kv?.kvKey === 'r2:kv.png');
  check('KV 回落 fileName 正确', kv?.fileName === 'kv.png');
  check('★ 两种来源的字段名完全一致（调用方无需分支）',
    JSON.stringify(Object.keys(d1).sort()) === JSON.stringify(Object.keys(kv).sort()),
    `${Object.keys(d1).sort()} vs ${Object.keys(kv).sort()}`);

  // ---- import 路径的存量键形状：只有 directId ----
  const importEnv = { img_url: makeKv({
    [`${DEDUP_KEY_PREFIX}sha-imp`]: {
      fileId: 'o/x.png', directId: 'r2:o/x.png', fileName: 'x.png',
      size: 3, mime: 'image/png', storage: 'r2',
    },
  }) };
  const imp = await findDuplicate(importEnv, 'sha-imp', {});
  check('KV 存量键只有 directId 时也能取到 kvKey', imp?.kvKey === 'r2:o/x.png');
}

/* ============================================================
 * [3] recordDuplicate：D1 可用时不写 KV
 * ============================================================ */

console.log('[3] recordDuplicate 写入策略');
{
  const kv = makeKv();
  const env = countedEnv(makeMigratedEnv(), { img_url: kv });

  const res = await recordDuplicate(env, 'sha-new', { publicId: 'r2:new.png' }, { ttlSeconds: TTL });
  check('★ D1 可用 → 不写 KV', kv._stats.put === 0, `实际写 ${kv._stats.put} 次`);
  check("★ 返回 written=false, reason='d1-indexed'",
    res.written === false && res.reason === 'd1-indexed', JSON.stringify(res));

  // D1 未绑定 → 必须写
  const kv2 = makeKv();
  const env2 = { img_url: kv2 };
  const res2 = await recordDuplicate(env2, 'sha-new', { publicId: 'r2:new.png' }, { ttlSeconds: TTL });
  check('D1 未绑定 → 写 KV', kv2._stats.put === 1);
  check('D1 未绑定 → written=true', res2.written === true);

  const kv3 = makeKv({}, { failPut: true });
  const res3 = await recordDuplicate({ img_url: kv3 }, 'sha-x', { a: 1 }, {});
  check('KV 写失败 → 不抛异常（去重失败不阻断上传）', res3.written === false);

  check('空 sha → 不写', (await recordDuplicate(makeEnvKv(), '', { a: 1 })).written === false);
  function makeEnvKv() { return { img_url: makeKv() }; }
}

/* ============================================================
 * [4] D1 未绑定：完整回落
 * ============================================================ */

console.log('[4] D1 未绑定 → 完整回落 KV');
{
  const kv = makeKv({
    [`${DEDUP_KEY_PREFIX}sha-legacy`]: {
      publicId: 'r2:legacy.png', fileName: 'legacy.png', size: 42,
      mime: 'image/png', storage: 'r2', uploadedAt: '2025-06-01T00:00:00.000Z',
    },
  });
  const env = { img_url: kv };

  const hit = await findDuplicate(env, 'sha-legacy', { ttlSeconds: TTL });
  check('D1 未绑定 → 回落 KV 并命中', hit?.kvKey === 'r2:legacy.png');
  check('D1 未绑定 → 字段完整', hit?.size === 42 && hit?.mime === 'image/png');
  check('D1 未绑定 → 权威态探测和 KV 既有索引各读一次', kv._stats.get === 2);

  const kvFail = makeKv({}, { failGet: true });
  check('KV 读失败 → 返回 null 而非抛异常',
    (await findDuplicate({ img_url: kvFail }, 'sha-legacy', {})) === null);

  check('两条路都不可用 → null', (await findDuplicate({}, 'sha-legacy', {})) === null);
}

// Upgrade a real 0040 schema with existing records; exercise actual migration runner.
console.log('[5] 0040 → 0041: active nonunique lookup 🔍');
{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER)');
  for (const file of migrationFiles().filter(file => file.split('/').at(-1) < '0041_')) {
    db.exec(readFileSync(file, 'utf8'));
    db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(file.split('/').at(-1).replace('.sql',''), Date.now());
  }
  const ts = Date.now();
  db.prepare("INSERT INTO files (id,kv_key,storage,file_name,uploaded_at,content_sha) VALUES ('old','r2:old','r2','old',?,'shared')").run(ts);
  let oldRejected = false;
  try { db.prepare("INSERT INTO files (id,storage,file_name,uploaded_at,content_sha) VALUES ('other','r2','other',?,'shared')").run(ts); }
  catch (error) { oldRejected = /UNIQUE constraint failed/.test(error.message); }
  check('0040 活跃指纹唯一限制真实存在', oldRejected);
  const env = { _db: db, DB: wrapAsD1(db), img_url:makeKv() };
  const migration = await ensureSchema(env);
  check('运行时 0041 迁移成功', migration.ok && migration.applied.includes('0041_file_content_lookup'));
  check('旧活动文件未改动', db.prepare("SELECT content_sha FROM files WHERE id='old'").get().content_sha === 'shared');
  for (const [id, folder, uploadedAt, trash] of [
    ['recent', 'other', ts + 30, null], ['same-b', 'target', ts + 10, null],
    ['same-a', 'target', ts + 10, null], ['trashed', 'target', ts + 60, ts + 90],
    ['expired', 'outdated', ts - 100 * DAY, null],
  ]) db.prepare('INSERT INTO files (id,kv_key,storage,file_name,folder_path,uploaded_at,content_sha,trashed_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, 'r2:' + id, 'r2', id, folder, uploadedAt, 'shared', trash);
  check('普通查重按最新有效文件选取', (await findDuplicate(env, 'shared', { ttlSeconds: TTL }))?.kvKey === 'r2:recent');
  check('文件夹范围下推，时间相同时按 id 升序，排除回收站', (await findDuplicate(env, 'shared', { folderPath: 'target' }))?.kvKey === 'r2:same-a');
  check('根目录范围只匹配根中记录', (await findDuplicate(env, 'shared', { folderPath: '' }))?.kvKey === 'r2:old');
  check('TTL 超期不复用', (await findDuplicate(env, 'shared', { folderPath: 'outdated', ttlSeconds: TTL })) === null);
  await seedExplicitDedupAuthority(db,env.img_url);
  check('strict 查询保留目标目录和选取顺序',(await findDuplicate(env,'shared',{folderPath:'target',ttlSeconds:TTL,strictD1:true}))?.kvKey==='r2:same-a');
  check('strict TTL 超期仍是真缺失',(await findDuplicate(env,'shared',{folderPath:'outdated',ttlSeconds:TTL,strictD1:true}))===null);
  db.prepare("UPDATE files SET trashed_at = ? WHERE id='same-a'").run(ts + 100);
  check('回收目标后可复用其他有效副本', (await findDuplicate(env, 'shared', { folderPath: 'target' }))?.kvKey === 'r2:same-b');
  check('权威 D1 不复用陈旧 KV 回执', (await findDuplicate({ ...env, KVAULT_REQUIRE_D1:'1', img_url:makeKv({
    [DEDUP_KEY_PREFIX + 'missing']: { publicId:'r2:gone' },
  }) }, 'missing')) === null);
  check('重复指纹没削弱文件 id 身份约束', (() => {
    try { db.prepare("INSERT INTO files(id,storage,file_name,uploaded_at) VALUES ('old','r2','bad',?)").run(ts); return false; }
    catch { return true; }
  })());
  db.prepare("UPDATE files SET share_slug='unique-slug' WHERE id='recent'").run();
  check('重复指纹没削弱短链身份约束', (() => {
    try { db.prepare("UPDATE files SET share_slug='unique-slug' WHERE id='same-b'").run(); return false; }
    catch { return true; }
  })());
  db.close();
}

// The v1 explicit-preflight opt-in must reject unusable schema/authority,
// not merely thrown SELECT errors. The default lookup remains compatible.
console.log('[6] 显式预检区分 D1 健康缺失、schema/权威标记故障');
{
  const migrated=makeMigratedEnv();
  const kv=makeKv({[DEDUP_KEY_PREFIX+'legacy']: {publicId:'r2:legacy',size:1,storage:'r2'}});
  let legacyReads=0, failMarker=false, contentQueries=0, failSelect=false;
  const oldGet=kv.get.bind(kv);
  kv.get=async (key,options)=>{
    if(String(key).startsWith(DEDUP_KEY_PREFIX)) legacyReads++;
    if(failMarker && key==='config:d1-authority') throw new Error('fixture: authority marker unavailable');
    return oldGet(key,options);
  };
  const env={...migrated,img_url:kv, DB:{...migrated.DB,prepare(sql){
    if (/SELECT \* FROM files WHERE content_sha = \?/i.test(sql)) {
      contentQueries++;
      if(failSelect) throw new Error('fixture: content query unavailable');
    }
    return migrated.DB.prepare(sql);
  }}};
  async function rejects(fn) {
    try { await fn(); return false; } catch { return true; }
  }
  // The older non-strict compatibility path remains available to legacy
  // internal readers. Explicit v1 preflight now requires actual takeover.
  check('未接管 D1 不允许显式查重',await rejects(()=>findDuplicate(env,'legacy',{strictD1:true})));
  check('未确认权威时不查内容表或历史查重索引',contentQueries===0&&legacyReads===0);
  const legacy=await findDuplicate(env,'legacy');
  check('非 strict 健康兼容 D1 真未命中仍能查询历史 KV',legacy?.source==='kv'&&legacy.kvKey==='r2:legacy'&&legacyReads===1);
  failSelect=true;
  check('非 strict 的原调用仍保留旧兼容语义',(await findDuplicate(env,'legacy'))?.kvKey==='r2:legacy');
  check('非 strict 原调用仍读取旧索引',legacyReads===2);
  failSelect=false;
  const dbId='dedup-index-operational';await seedExplicitDedupAuthority(migrated._db,kv,dbId);
  check('权威态真缺失不回落旧索引',(await findDuplicate(env,'legacy',{strictD1:true}))===null&&legacyReads===2);
  failSelect=true;
  check('权威 D1 查询异常不是回落许可',await rejects(()=>findDuplicate(env,'legacy',{strictD1:true})));
  check('D1 故障不读取历史查重索引',legacyReads===2);
  failSelect=false;
  const brokenSchema={...env,DB:{...env.DB,prepare(sql){
    if (/CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql)) throw new Error('fixture: migration unavailable');
    return env.DB.prepare(sql);
  }}};
  const before=contentQueries;
  check('schema.ok=false 时拒绝显式查重',await rejects(()=>findDuplicate(brokenSchema,'legacy',{strictD1:true})));
  check('schema 故障后既不查内容表也不读旧索引',contentQueries===before&&legacyReads===2);
  check('无 D1 绑定时不依赖旧flag就拒绝显式查重',await rejects(()=>findDuplicate({img_url:kv},'legacy',{strictD1:true})));
  check('权威态真未命中不回落遗留 KV',(await findDuplicate({...env,KVAULT_REQUIRE_D1:'1'},'legacy',{strictD1:true}))===null);
  check('权威态拒绝路径未读旧索引',legacyReads===2);
  // Unlike the old cache-dependent miss, even a previously admitted binding
  // must re-read its current authority on each explicit lookup.
  failMarker=true;
  check('权威标记读取故障不是兼容态',await rejects(()=>findDuplicate(env,'legacy',{strictD1:true})));
  check('标记读取故障未访问历史查重键',legacyReads===2);
  failMarker=false;
  // A definitive D1 miss never reads a stale witness or attempts a second
  // lookup of its file identity, regardless of that witness's availability.
  let metadataReads=0,witnessReads=0;
  const witness=makeKv({[DEDUP_KEY_PREFIX+'legacy']:{publicId:'r2:legacy',size:1,storage:'r2'},'config:d1-authority':{databaseId:dbId}});
  const oldWitnessGet=witness.get.bind(witness);witness.get=async (key,options)=>{if(String(key).startsWith(DEDUP_KEY_PREFIX))witnessReads++;return oldWitnessGet(key,options);};
  witness.getWithMetadata=async()=>{metadataReads++;return {metadata:{fileName:'stale',fileSize:1},value:''};};
  const witnessEnv={...env,img_url:witness,DB:{...env.DB,prepare(sql){
    if (/SELECT \* FROM files WHERE id = \? LIMIT 1/i.test(sql)) throw new Error('fixture: witness file lookup unavailable');
    return env.DB.prepare(sql);
  }}};
  check('健康权威 D1 miss 不触发旧 witness 核对',(await findDuplicate(witnessEnv,'legacy',{strictD1:true}))===null);
  check('不访问历史查重键或陈旧 KV 文件记录',witnessReads===0&&metadataReads===0);
  migrated._db.close();
}

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
