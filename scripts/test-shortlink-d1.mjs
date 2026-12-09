/**
 * P2 测试：短链解析从 KV 迁到 D1。
 *
 * 背景：`/s/:slug` 与 `/api/share-info` 原先每次访问都要读一次 KV
 * （`bundle_slug:<slug>` / `share_slug:<slug>`）。而免费额度里
 * **KV 读 10 万/天，D1 rows read 500 万/天** —— 短链是分享链路的第一跳，
 * 每一次外部点击都要走一次判定，是最该从 KV 上挪走的高频路径。
 *
 * D1 侧已有现成的索引：`bundles.slug` 是主键，`files.share_slug` 有唯一索引。
 * 本套件锁住三件事：
 *
 *   1. 解析结果正确（合集 → ?b=，文件 → ?s=，未知 → ?s=）
 *   2. **D1 可用时不再碰 KV**（只读次数必须为 0，否则等于没优化）
 *   3. D1 不可用（未绑定 / 报错）时正确回落 KV，行为与改动前一致
 *
 * 第 2 条是本套件存在的理由：功能正确但偷偷多读一次 KV，是最容易蒙混过关的回归。
 *
 * 覆盖：
 *   [1] bundleSlugExists
 *   [2] getFileRecordByShareSlug
 *   [3] /s/:slug 重定向分支
 *   [4] /api/share-info 单文件短链解析
 *
 * 运行：node scripts/test-shortlink-d1.mjs
 */
import assert from 'node:assert/strict';
import { ensureSchema } from '../functions/utils/schema.js';
import { bundleSlugExists, writeBundleRecord, deleteBundleRecord } from '../functions/utils/bundle-store.js';
import { getFileRecordByShareSlug } from '../functions/utils/metadata-d1.js';
import { putRecordIndex } from '../functions/utils/file-record.js';
import { makeMigratedEnv } from './test-utils.mjs';
import { onRequest as shortLinkRequest } from '../functions/s/[slug].js';
import { onRequest as shareInfoRequest } from '../functions/api/share-info.js';

let pass = 0, fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

/* ============================================================
 * 测试替身
 * ============================================================ */

/** 带读写计数的 KV 替身 —— 计数是本套件的核心断言依据。 */
function makeKv(initial = {}, options = {}) {
  const store = new Map(Object.entries(initial));
  const stats = { get: 0, put: 0, delete: 0, keys: [] };
  /**
   * 故障注入按前缀收敛到「数据面」键。
   *
   * 把**所有** KV 读都打挂会连 `config:d1-authority` 探针一起炸掉 ——
   * 那是 isD1Required 的 fail-closed 设计，本身是正确行为，不该被拿来
   * 验证「短链回落是否健壮」。只让承载文件数据的键失效，才测到真东西。
   */
  const shouldFail = (key) =>
    Boolean(options.failGet) ||
    (options.failPrefixes || []).some((prefix) => String(key).startsWith(prefix));
  return {
    _store: store,
    _stats: stats,
    async get(key) {
      stats.get += 1;
      stats.keys.push(key);
      if (shouldFail(key)) throw new Error('kv-down');
      return store.has(key) ? store.get(key) : null;
    },
    async getWithMetadata(key) {
      stats.get += 1;
      stats.keys.push(key);
      if (shouldFail(key)) throw new Error('kv-down');
      if (!store.has(key)) return null;
      return { value: '', metadata: store.get(key) };
    },
    async put(key, value, opts) {
      stats.put += 1;
      store.set(key, opts?.metadata ?? value);
    },
    async delete(key) {
      stats.delete += 1;
      store.delete(key);
    },
  };
}

/**
 * 统计「文件数据源」KV 读的次数。
 *
 * 排除两类键，它们都不是「回源读文件本体」：
 *
 *   · `config:*`   —— 运行时管理配置，由 getRuntimeConfig 读取并自带 30 秒
 *     进程内缓存；生产上一个长期存活的 isolate 每 30 秒才回源一次。
 *   · `reccache:*` —— 记录定位的**缓存副本**（性能优化项，默认开启）。
 *     它 miss 时的这一次读是为了避免跨洋 D1 SELECT，命中时为 0 次；
 *     把它算进来会让「短链解析不再依赖 KV 文件数据」这条链路失去约束力。
 *
 * 如果这里不排除，断言就会因为一次管理配置 / 一次缓存回填而误报，
 * 真正要防的「偷偷多读一次文件数据」反而会被淹没。
 */
const dataReads = (env) =>
  env.img_url._stats.keys.filter(
    (key) => !String(key).startsWith('config:') && !String(key).startsWith('reccache:')
  ).length;

/** 给 env 套一层 D1 查询计数器。 */
function countedEnv(base, extra = {}) {
  const stats = { queries: 0 };
  const env = { ...base, ...extra };
  const db = env.DB;
  if (db) env.DB = {
    prepare(sql) {
      stats.queries += 1;
      return db.prepare(sql);
    },
    // 事务里的语句已在 prepare 计数；保留原绑定的 batch 能力。
    batch(statements) { return db.batch(statements); },
  };
  env._d1Stats = stats;
  return env;
}

/** D1 绑定存在但每次查询都抛错。 */
function brokenD1() {
  return { DB: { prepare() { throw new Error('d1-down'); } } };
}

/**
 * 写一个带完整分享字段的文件记录。
 *
 * 刻意走 `putRecordIndex()` 而不是直接 `putFileRecord()`：索引 ID 是
 * **剥离存储前缀后的裸 ID**（`r2:plain.png` → `plain.png`），只有真实写入
 * 路径才会做这一步转换。手写 ID 会得到「D1 里有行、但按 ID 查不到」的假数据。
 */
async function seedFile(env, kvKey, overrides = {}) {
  await putRecordIndex(env, kvKey, {
    metadata: {
      fileName: overrides.fileName || String(kvKey).split('/').pop(),
      fileSize: 1024,
      TimeStamp: 1700000000000,
      storageType: 'r2',
      storage: 'r2',
      r2Key: 'obj/photo.png',
      shareSlug: overrides.shareSlug ?? '',
      sharePasswordHash: overrides.sharePasswordHash ?? '',
      shareExpiresAt: overrides.shareExpiresAt ?? 0,
      shareMaxDownloads: overrides.shareMaxDownloads ?? 0,
    },
  });
}

async function seedBundle(env, slug) {
  await writeBundleRecord(env, {
    slug,
    type: 'files',
    fileIds: ['r2:a.png'],
    createdAt: 1700000000000,
  });
}

/** 先预热被测的 D1 绑定，再统计热路径。包装后的绑定与 base.DB 缓存独立。 */
async function warmSchema(env) {
  const result = await ensureSchema(env);
  assert.equal(result.ok, true, result.error || 'D1 schema not ready');
  env._d1Stats.queries = 0;
}

/* ============================================================
 * [1] bundleSlugExists
 * ============================================================ */

console.log('[1] bundleSlugExists');
{
  const env = countedEnv(makeMigratedEnv());
  await seedBundle(env, 'team2024');

  const hit = await bundleSlugExists(env, 'team2024');
  check('合集存在 → exists=true', hit.exists === true);
  check('合集存在 → disabled 未设（结果可采信）', !hit.disabled);

  const miss = await bundleSlugExists(env, 'nope');
  check('合集不存在 → exists=false', miss.exists === false);
  check('合集不存在 → disabled 未设（不回落 KV）', !miss.disabled);

  check('空 slug → disabled=true', (await bundleSlugExists(env, '')).disabled === true);
  check('D1 未绑定 → disabled=true', (await bundleSlugExists({}, 'x')).disabled === true);
  check('D1 报错 → disabled=true', (await bundleSlugExists(brokenD1(), 'x')).disabled === true);

  // TEXT 主键默认 BINARY 比较，slug 是大小写敏感的
  check('slug 大小写敏感（Team2024 ≠ team2024）',
    (await bundleSlugExists(env, 'Team2024')).exists === false);

  await deleteBundleRecord(env, 'team2024');
  check('删除后 → exists=false', (await bundleSlugExists(env, 'team2024')).exists === false);
}

/* ============================================================
 * [2] getFileRecordByShareSlug
 * ============================================================ */

console.log('[2] getFileRecordByShareSlug');
{
  const env = countedEnv(makeMigratedEnv());
  await seedFile(env, 'r2:photo.png', {
    shareSlug: 'holiday',
    sharePasswordHash: 'hash-abc',
    shareExpiresAt: 1893456000000,
    shareMaxDownloads: 5,
  });

  const hit = await getFileRecordByShareSlug(env, 'holiday');
  check('命中 → 返回记录', Boolean(hit?.record?.metadata));
  check('命中 → kvKey 正确', hit?.kvKey === 'r2:photo.png', `实际 ${hit?.kvKey}`);
  check('命中 → shareSlug 还原', hit?.record?.metadata?.shareSlug === 'holiday');
  check('命中 → sharePasswordHash 还原', hit?.record?.metadata?.sharePasswordHash === 'hash-abc');
  check('命中 → shareExpiresAt 还原', Number(hit?.record?.metadata?.shareExpiresAt) === 1893456000000);
  check('命中 → shareMaxDownloads 还原', Number(hit?.record?.metadata?.shareMaxDownloads) === 5);
  check('命中 → 存储定位字段还原（r2Key）', hit?.record?.metadata?.r2Key === 'obj/photo.png');

  check('未命中 → null', (await getFileRecordByShareSlug(env, 'nothing')) === null);
  check('空 slug → null', (await getFileRecordByShareSlug(env, '')) === null);
  check('D1 未绑定 → null', (await getFileRecordByShareSlug({}, 'holiday')) === null);
  check('D1 报错 → null', (await getFileRecordByShareSlug(brokenD1(), 'holiday')) === null);
}

/* ============================================================
 * [3] /s/:slug 重定向分支
 * ============================================================ */

console.log('[3] /s/:slug 重定向');
{
  const base = makeMigratedEnv();
  await seedBundle(base, 'team2024');
  await seedFile(base, 'r2:photo.png', { shareSlug: 'holiday' });

  const open = async (slug, kvOptions = {}, kvSeed = {}) => {
    const env = countedEnv(base, { img_url: makeKv(kvSeed, kvOptions) });
    await warmSchema(env);
    const request = new Request(`https://x.dev/s/${slug}`);
    const res = await shortLinkRequest({ request, params: { slug }, env });
    const location = res.headers.get('location') || '';
    return { res, location, env };
  };

  const bundle = await open('team2024');
  check('合集 slug → 302', bundle.res.status === 302);
  check('合集 slug → ?b=', bundle.location.includes('?b=team2024'), bundle.location);
  check('★ 合集命中时不读 KV（文件数据）', dataReads(bundle.env) === 0,
    `实际读 ${dataReads(bundle.env)} 次`);

  const file = await open('holiday');
  check('文件短链 → ?s=', file.location.includes('?s=holiday'), file.location);
  check('★ D1 判为「非合集」时不读 KV（文件数据）', dataReads(file.env) === 0,
    `实际读 ${dataReads(file.env)} 次`);
  check('规范文件短链 → 只用一次窄 D1 查询', file.env._d1Stats.queries === 1);
  check('规范文件短链 → 保持缓存期限',
    file.res.headers.get('cache-control') === 'public, max-age=0, s-maxage=60');

  // Existing alias authority read failure must not make a redirect cacheable.
  const authorityDown = await open('holiday', { failPrefixes: ['config:d1-authority'] });
  check('规范文件短链的权威来源不可读 → 仍跳转，不缓存',
    authorityDown.location.includes('?s=holiday') &&
    authorityDown.res.headers.get('cache-control') === 'no-store');

  await seedFile(base, 'r2:bareid', { shareExpiresAt: 4102444800000 });
  const directId = await open('bareid');
  check('规范短链无别名时仍支持裸 ID',
    directId.location.includes('?s=bareid') &&
    directId.res.headers.get('cache-control') === 'public, max-age=0, s-maxage=60');

  const unknownCanonical = await open('just-missing');
  check('规范未知短链不缓存', unknownCanonical.res.headers.get('cache-control') === 'no-store');

  await seedBundle(base, 'holiday');
  check('重复旧记录仍由合集优先', (await open('holiday')).location.includes('?b=holiday'));
  await deleteBundleRecord(base, 'holiday');

  const combinedDown = countedEnv(base);
  const originalPrepare = combinedDown.DB.prepare;
  combinedDown.DB.prepare = (sql) => {
    if (sql.startsWith('SELECT CASE')) throw new Error('fixture combined lookup unavailable');
    return originalPrepare(sql);
  };
  await warmSchema(combinedDown);
  const combinedDownResponse = await shortLinkRequest({
    request: new Request('https://x.dev/s/holiday'), params: { slug: 'holiday' }, env: combinedDown,
  });
  check('合并查询失败 → 使用原查找并保持跳转和缓存',
    combinedDownResponse.headers.get('location')?.includes('?s=holiday') &&
    combinedDownResponse.headers.get('cache-control') === 'public, max-age=0, s-maxage=60');

  const unknown = await open('ghost');
  check('未知 slug → ?s=', unknown.location.includes('?s=ghost'), unknown.location);

  // 大小写：入口先 lowerCase 再查，D1 里存的是小写 slug
  const upper = await open('TEAM2024');
  check('大写 slug 归一化后命中合集', upper.location.includes('?b=TEAM2024'), upper.location);

  check('空 slug → 不带参数', (await open('')).location.endsWith('/share.html'));
  check('超长 slug → 不带参数', (await open('a'.repeat(200))).location.endsWith('/share.html'));

  // ---- 回落路径：D1 未绑定 ----
  const noD1 = countedEnv({ img_url: makeKv({ 'bundle_slug:legacy': 'legacy' }) });
  const legacyRes = await shortLinkRequest({
    request: new Request('https://x.dev/s/legacy'),
    params: { slug: 'legacy' },
    env: noD1,
  });
  check('D1 未绑定 → 回落 KV 并命中合集',
    (legacyRes.headers.get('location') || '').includes('?b=legacy'));
  check('D1 未绑定 → 确实读了 KV（文件数据）', dataReads(noD1) === 1,
    `实际读 ${dataReads(noD1)} 次`);

  // ---- 回落路径：D1 未绑定 + KV 数据面也挂了 ----
  // 只让 bundle_slug: 失效：config:d1-authority 这类控制面探针必须正常工作，
  // 否则测的就不是「KV 数据不可读时能否降级」，而是「探针本身会不会炸」。
  const bothDown = countedEnv({ img_url: makeKv({}, { failPrefixes: ['bundle_slug:'] }) });
  const downRes = await shortLinkRequest({
    request: new Request('https://x.dev/s/legacy'),
    params: { slug: 'legacy' },
    env: bothDown,
  });
  check('D1 + KV 同时不可用 → 按单文件处理（不抛 500）',
    (downRes.headers.get('location') || '').includes('?s=legacy'));
}

/* ============================================================
 * [4] /api/share-info 单文件短链解析
 * ============================================================ */

console.log('[4] /api/share-info 短链解析');
{
  const base = makeMigratedEnv();
  await seedFile(base, 'r2:photo.png', { fileName: 'photo.png', shareSlug: 'holiday' });
  // 开了分享但没有自定义短链的文件：只能按文件 ID 访问
  await seedFile(base, 'r2:plain.png', { fileName: 'plain.png', shareExpiresAt: 4102444800000 });
  // 存在但从未开过分享：按 ID 访问也必须是 404
  await seedFile(base, 'r2:noslug.png', {});

  const ask = async (query, kvSeed = {}, kvOptions = {}) => {
    const env = countedEnv(base, { img_url: makeKv(kvSeed, kvOptions) });
    await warmSchema(env);
    const request = new Request(`https://x.dev/api/share-info?${query}`);
    const res = await shareInfoRequest({ request, env });
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON 忽略 */ }
    return { res, body, env };
  };

  // ---- 自定义短链，D1 命中 ----
  const bySlug = await ask('s=holiday');
  check('自定义短链 → 200', bySlug.res.status === 200, JSON.stringify(bySlug.body));
  check('自定义短链 → fileName 正确', bySlug.body?.fileName === 'photo.png');
  check('自定义短链 → fileUrl 用 kvKey', bySlug.body?.fileUrl === '/file/r2%3Aphoto.png',
    bySlug.body?.fileUrl);
  check('★ 短链命中时不读 KV（文件数据）', dataReads(bySlug.env) === 0,
    `实际读 ${dataReads(bySlug.env)} 次`);
  check('★ 短链命中时只查 1 次 D1（不再二次定位记录）',
    bySlug.env._d1Stats.queries === 1, `实际 ${bySlug.env._d1Stats.queries} 次`);

  // ---- 裸文件 ID ----
  // 此前这里是「2 次 D1 + 1 次 KV」的已知代价：D1 短链查询落空后回落一次
  // KV 读，兜住"D1 写入失败过的存量记录"。
  //
  // 现在 findShareSlugOwner 本身也接了 D1（P3 停止双写的前置条件）：
  // 它先查 files.share_slug，确认没有占用就直接返回空串，**不再读 KV**。
  // 于是这条路径变成 3 次 D1 + 0 次 KV —— 走的仍是同一条逻辑链，
  // 只是中间那一步从"读 KV 映射"换成了"读 D1 映射"，结果等价。
  const byId = await ask('s=r2%3Aplain.png');
  check('文件 ID 直查 → 200', byId.res.status === 200, JSON.stringify(byId.body));
  check('文件 ID 直查 → fileName 正确', byId.body?.fileName === 'plain.png');
  check('★ 文件 ID 直查 → 文件数据 KV 读为 0（映射查询已切 D1）',
    dataReads(byId.env) === 0, `实际 ${dataReads(byId.env)} 次`);

  // ---- 不存在 / 未开分享 ----
  check('不存在的短链 → 404', (await ask('s=ghost')).res.status === 404);
  check('文件存在但未开分享 → 404', (await ask('s=r2%3Anoslug.png')).res.status === 404);

  // ---- D1 未绑定，回落 KV 映射 ----
  const kvOnly = countedEnv(
    { img_url: makeKv({ 'share_slug:vintage': { value: '', metadata: {} } }) },
  );
  const fallbackEnv = countedEnv(
    { img_url: makeKv({ 'share_slug:vintage': 'r2:photo.png' }) },
  );
  // KV 里 share_slug: 存的是 kvKey 字符串，getWithMetadata 也走同一个 store。
  // 这里让 D1 缺席、KV 提供映射，记录本身由 KV 的 getWithMetadata 提供。
  const legacyKv = makeKv({ 'share_slug:vintage': 'r2:photo.png' });
  legacyKv.put('r2:photo.png', '', {
    metadata: { fileName: 'vintage.png', fileSize: 10, shareSlug: 'vintage', TimeStamp: 1 },
  });
  const legacy = countedEnv({ img_url: legacyKv });
  const legacyRes = await shareInfoRequest({
    request: new Request('https://x.dev/api/share-info?s=vintage'),
    env: legacy,
  });
  check('D1 未绑定 → 回落 KV 映射，仍然 200', legacyRes.status === 200);
  check('D1 未绑定 → 确实读了 KV（文件数据）', dataReads(legacy) > 0);
  void kvOnly; void fallbackEnv;

  // ---- 过期 ----
  const expiredBase = makeMigratedEnv();
  await seedFile(expiredBase, 'r2:old.png', {
    shareSlug: 'oldlink',
    shareExpiresAt: 1000,
  });
  const expiredEnv = countedEnv(expiredBase, { img_url: makeKv() });
  await warmSchema(expiredEnv);
  const expiredRes = await shareInfoRequest({
    request: new Request('https://x.dev/api/share-info?s=oldlink'),
    env: expiredEnv,
  });
  check('过期短链 → 410（不是 404）', expiredRes.status === 410, `实际 ${expiredRes.status}`);
}

console.log('[5] Telegram 分享信息只读取展示所需数据');
{
  const base = makeMigratedEnv();
  const parts = Array.from({ length: 32 }, (_, i) => ({
    i, size: 1024 * 1024, fileId: 'BAACAgQAAyEFAASGZ8-DsZV-lYtKj7CDxWpM7X9uQ96Gkp5T0hiRxgGAgH0A6yRgDq5N' + i,
  }));
  const extras = { telegramChunked: true, telegramChunks: parts, fileType: 'archive', shareTitle: 'Share preview' };
  await putRecordIndex(base, 'telegram-bundle.bin', {
    metadata: { fileName: 'telegram-bundle.bin', fileSize: parts.length * parts[0].size,
      storage: 'telegram', TimeStamp: 1700000000000, shareSlug: 'telegram-bundle' },
  });
  const update = base.DB.prepare("UPDATE files SET storage_extra = ? WHERE share_slug = 'telegram-bundle'");
  await update.bind(JSON.stringify(extras)).run();
  const tracked = [];
  let projectionUnavailable = false;
  const env = { ...base, img_url: makeKv(), DB: {
    batch: statements => base.DB.batch(statements),
    prepare(sql) {
      const st = base.DB.prepare(sql);
      if (!sql.includes('FROM files WHERE share_slug = ?')) return st;
      if (projectionUnavailable && sql.includes('json_remove(')) throw new Error('fixture projection failure');
      return { bind(...args) {
        const bound = st.bind(...args);
        return { async first() {
          const row = await bound.first();
          tracked.push(row?.storage_extra);
          return row;
        } };
      } };
    },
  } };
  await ensureSchema(env);
  const info = async query => shareInfoRequest({ env, request: new Request(`https://x.dev/api/share-info?${query}`) });
  const canonical = await info('s=telegram-bundle');
  const slim = JSON.parse(tracked.at(-1));
  check('展示型别名读取只省去 Telegram 分片数组', !Object.hasOwn(slim, 'telegramChunks') &&
    slim.telegramChunked === true && slim.fileType === extras.fileType && slim.shareTitle === extras.shareTitle);
  const legacyParameter = await info('slug=telegram-bundle');
  check('展示响应与既有入口逐字节相同', canonical.status === 200 && legacyParameter.status === 200 &&
    await canonical.text() === await legacyParameter.text());
  check('旧入口仍读取完整分片清单', JSON.parse(tracked.at(-1)).telegramChunks.length === parts.length);
  const full = await getFileRecordByShareSlug(env, 'telegram-bundle');
  check('默认别名读取仍返回完整分片清单', full?.record.metadata.telegramChunks.length === parts.length);

  projectionUnavailable = true;
  const fallback = await info('s=telegram-bundle');
  check('投影读取失败时回退原查询', fallback.status === 200 && (await fallback.json()).telegramChunked &&
    JSON.parse(tracked.at(-1)).telegramChunks.length === parts.length);
  projectionUnavailable = false;

  const broken = JSON.stringify(extras).slice(0, -1);
  await update.bind(broken).run();
  const damaged = await info('s=telegram-bundle');
  check('无效 JSON 保留原有处理', damaged.status === 200 && !(await damaged.json()).telegramChunked &&
    tracked.at(-1) === broken);

  await base.DB.prepare("UPDATE files SET storage = 'r2', storage_extra = ? WHERE share_slug = 'telegram-bundle'")
    .bind(JSON.stringify(extras)).run();
  await info('s=telegram-bundle');
  check('非 Telegram 存储不裁剪附加字段', JSON.parse(tracked.at(-1)).telegramChunks.length === parts.length);
}

console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
