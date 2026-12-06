/**
 * 隔空投送 —— 使用记录扩展字段（双方 IP / 文件概览 / 耗时）的回归测试。
 *
 * 使用真实 SQLite（makeMigratedEnv 与未跑 M0012 的旧库表结构）验证：
 *   [1] recordStat 写入：sender_ip / file_count / total_size 落库
 *   [2] markStatCompleted + getUsageStats：receiver_ip / completed_at 写读闭环与耗时计算
 *   [3] 多条记录：recent 按时间倒序、只取 sender 角色
 *   [4] 未执行 M0012 的旧库：自动回退旧列读写且 PRAGMA 探测严格缓存（只探 1 次）
 *
 * 运行：node scripts/test-airdrop-stats-ip.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import {
  recordStat,
  markStatCompleted,
  getUsageStats,
  resetAirdropStatsColumns,
} from '../functions/utils/airdrop.js';
import { resetSchemaCache } from '../functions/utils/schema.js';
import { makeMigratedEnv, wrapAsD1 } from './test-utils.mjs';

let pass = 0;
let fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

const NOW = Date.now();
const MIN = 60 * 1000;

function makeEnv() {
  resetSchemaCache();
  resetAirdropStatsColumns(null);
  return makeMigratedEnv();
}

/** 真实 SQLite 旧库：只建 0010 版的 airdrop_stats（无 M0012 扩展列）且把迁移表标满，模拟「未执行 M0012」。 */
function makeEnvLegacy() {
  resetSchemaCache();
  resetAirdropStatsColumns(null);
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
    CREATE TABLE airdrop_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      role TEXT NOT NULL,
      is_guest INTEGER NOT NULL DEFAULT 0,
      file_name TEXT,
      file_size INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // 跳过懒迁移（模拟库未能执行 M0012 ALTER TABLE 的场景）
  db.prepare(
    `INSERT INTO airdrop_stats (code, role, is_guest, file_name, file_size, outcome, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('LEG00001', 'sender', 0, 'old.bin', 7, 'uploaded', NOW - MIN);

  const rawD1 = wrapAsD1(db);
  let probeCount = 0;
  const DB = {
    prepare(sql) {
      if (/PRAGMA\s+table_info\(airdrop_stats\)/i.test(sql)) probeCount += 1;
      // 拦住 M0012 的 ALTER TABLE 以保持旧结构
      if (/ALTER\s+TABLE\s+airdrop_stats/i.test(sql)) {
        return {
          bind() { return this; },
          async first() { return null; },
          async all() { return { results: [] }; },
          async run() { throw new Error('readonly legacy schema'); },
        };
      }
      return rawD1.prepare(sql);
    },
    batch: rawD1.batch,
    exec: rawD1.exec,
  };
  const env = { DB, _db: db };
  Object.defineProperty(env, '_probeCount', { get: () => probeCount });
  return env;
}

// ============================================================================
console.log('[1] recordStat 写入：sender_ip / file_count / total_size 落库');
{
  const env = makeEnv();
  await recordStat(env, {
    code: '111111',
    role: 'sender',
    isGuest: false,
    fileName: '首文件.pdf',
    fileSize: 1024,
    fileCount: 3,
    totalSize: 3072,
    senderIp: '203.0.113.7',
    outcome: 'uploaded',
  });
  const rows = env._db.prepare('SELECT * FROM airdrop_stats').all();
  const row = rows[0];
  check('[1] 写入了恰好一行', rows.length === 1);
  check('[1] ★ sender_ip 落库', row && row.sender_ip === '203.0.113.7', row && row.sender_ip);
  check('[1] ★ file_count 落库', row && row.file_count === 3, row && String(row.file_count));
  check('[1] ★ total_size 落库', row && row.total_size === 3072, row && String(row.total_size));
  check('[1] 角色与结果正确', row && row.role === 'sender' && row.outcome === 'uploaded');
}

// ============================================================================
console.log('[2] markStatCompleted + getUsageStats：receiver_ip / completed_at 写读闭环');
{
  const env = makeEnv();
  const createdAt = NOW - 2 * MIN;
  const completedAt = NOW - MIN;
  env._db.prepare(
    `INSERT INTO airdrop_stats
      (code, role, is_guest, file_name, file_size, file_count, total_size, sender_ip, receiver_ip, outcome, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('222222', 'sender', 1, '大礼包.zip', 4096, 5, 20480, '198.51.100.9', '', 'uploaded', createdAt);

  await markStatCompleted(env, '222222', createdAt - 1000, '192.0.2.45', completedAt);

  const stats = await getUsageStats(env, 7);
  const r = stats.recent && stats.recent[0];
  check('[2] recent 至少返回一行', Array.isArray(stats.recent) && stats.recent.length === 1);
  check('[2] ★ senderIp 暴露', r && r.senderIp === '198.51.100.9', r && r.senderIp);
  check('[2] ★ receiverIp 经 markStatCompleted 写回并暴露', r && r.receiverIp === '192.0.2.45', r && r.receiverIp);
  check('[2] ★ fileCount 暴露', r && r.fileCount === 5, r && String(r.fileCount));
  check('[2] ★ totalSize 暴露', r && r.totalSize === 20480, r && String(r.totalSize));
  check('[2] ★ completedAt 暴露', r && r.completedAt === completedAt, r && String(r.completedAt));
  check('[2] isGuest 标为访客', r && r.isGuest === true, r && String(r.isGuest));
  const dur = r ? (r.completedAt - r.createdAt) : null;
  check('[2] ★ 耗时可由两端时间戳相减得到（60s）', dur === MIN, String(dur));
  check('[2] 聚合 total / completed 正确', stats.total === 1 && stats.completed === 1,
    `${stats.total}/${stats.completed}`);
}

// ============================================================================
console.log('[3] 多条记录：recent 按时间倒序、只取 sender 角色');
{
  const env = makeEnv();
  env._db.prepare(
    `INSERT INTO airdrop_stats
      (code, role, is_guest, file_name, file_size, file_count, total_size, sender_ip, receiver_ip, outcome, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('333333', 'sender', 0, 'a', 1, 1, 1, '10.0.0.1', '', 'completed', NOW - 10 * MIN, NOW - 9 * MIN);
  env._db.prepare(
    `INSERT INTO airdrop_stats
      (code, role, is_guest, file_name, file_size, file_count, total_size, sender_ip, receiver_ip, outcome, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('444444', 'receiver', 0, 'x', 0, 0, 0, '', '', 'completed', NOW, NOW);

  await recordStat(env, {
    code: '555555', role: 'sender', isGuest: true,
    fileName: 'b', fileSize: 2, fileCount: 2, totalSize: 2,
    senderIp: '10.0.0.2', outcome: 'uploaded',
  });
  const stats = await getUsageStats(env, 7);
  const codes = stats.recent.map((x) => x.code);
  check('[3] ★ 只含 sender 角色（无 receiver）', !codes.includes('444444'), codes.join(','));
  check('[3] ★ 按时间倒序：NEW 在 OLD 之前',
    codes.indexOf('555555') >= 0 && codes.indexOf('555555') < codes.indexOf('333333'), codes.join(','));
}

// ============================================================================
console.log('[4] 旧库未迁移：自动回退旧结构，且探测结果严格缓存');
{
  const env = makeEnvLegacy();

  const stats1 = await getUsageStats(env, 7);
  check('[4] ★ 旧库也能读出 recent（未抛错）', Array.isArray(stats1.recent), typeof stats1.recent);
  check('[4] 旧库 recent 返回已存在记录', stats1.recent.length === 1 && stats1.recent[0].code === 'LEG00001',
    stats1.recent.map((r) => r.code).join(','));
  check('[4] 旧库缺列的字段回落为空串（不出现 undefined）',
    stats1.recent[0].senderIp === '' && stats1.recent[0].receiverIp === '',
    `${stats1.recent[0].senderIp}/${stats1.recent[0].receiverIp}`);

  // 再次读取 + 写入 + markStatCompleted，确认 PRAGMA 严格只探 1 次
  const probeAfterFirst = env._probeCount;
  await getUsageStats(env, 7);
  await recordStat(env, {
    code: 'LEG00002', role: 'sender', isGuest: false,
    fileName: 'legacy.txt', fileSize: 10, fileCount: 2, totalSize: 20,
    senderIp: '1.2.3.4', outcome: 'uploaded',
  });
  await markStatCompleted(env, 'LEG00002', NOW - 60_000, '1.2.3.5', NOW);

  check('[4] ★ 探测结果被严格缓存，后续读写不再重复 PRAGMA',
    probeAfterFirst === 1 && env._probeCount === 1,
    `afterFirst=${probeAfterFirst}, final=${env._probeCount}`);

  const rows = env._db.prepare('SELECT * FROM airdrop_stats ORDER BY id').all();
  check('[4] ★ 旧库 INSERT 成功且 markStatCompleted 更新 outcome=completed',
    rows.length === 2 && rows[1].code === 'LEG00002' && rows[1].outcome === 'completed',
    JSON.stringify(rows[1]));
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail === 0 ? 0 : 1);
