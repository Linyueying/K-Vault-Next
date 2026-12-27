/**
 * 隔空投送 —— 交付宽限（getSessionForDelivery）与清理边界的回归测试。
 *
 * 使用真实 SQLite（makeMigratedEnv）验证：
 *   [1] 严格 getSession：过期即拒（轮询靠它停下来）
 *   [2] 宽限读取：uploaded + 刚过期 → 仍然放行且不删中转文件；超窗 → 拒绝并触发真实清理
 *   [3] 非 uploaded（waiting / uploading）不享受宽限，照常过期并触发真实清理
 *   [4] 边界：5 分钟宽限窗口两侧 + 不存在房间
 *
 * 运行：node scripts/test-airdrop-delivery-grace.mjs
 */
import { mock } from 'node:test';
import {
  getSession,
  getSessionForDelivery,
} from '../functions/utils/airdrop.js';
import { resetSchemaCache } from '../functions/utils/schema.js';
import { makeMigratedEnv } from './test-utils.mjs';

let pass = 0;
let fail = 0;
const check = (label, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${label}`); }
  else { fail += 1; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
};

const NOW = Date.now();
// The persisted timestamps and the real grace calculation use the same clock.
// Slow concurrent migrations must not turn the 4:59 fixture into an expired room.
mock.timers.enable({ apis: ['Date'], now: NOW });
const MIN = 60 * 1000;

function makeEnv(rows) {
  resetSchemaCache();
  const base = makeMigratedEnv();
  const deleted = [];
  const stmt = base._db.prepare(
    `INSERT INTO airdrop_sessions (
      code, status, sender_token, receiver_token, progress,
      files_json, file_count, total_size, created_at, expires_at,
      uploaded_at, linked_at, completed_at, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    stmt.run(
      r.code, r.status, r.sender_token, r.receiver_token, r.progress,
      r.files_json, r.file_count, r.total_size, r.created_at, r.expires_at,
      r.uploaded_at, r.linked_at, r.completed_at, r.error
    );
  }
  return {
    ...base,
    _deleted: deleted,
    R2_BUCKET: {
      put: async () => {},
      get: async () => null,
      delete: async (key) => { deleted.push(key); },
    },
  };
}

function makeRow(code, status, expiresAt, files = []) {
  return {
    code,
    status,
    sender_token: 'st_' + code,
    receiver_token: status === 'waiting' ? null : 'rt_' + code,
    progress: 0,
    files_json: JSON.stringify(files),
    file_count: files.length,
    total_size: files.reduce((a, f) => a + (f.size || 0), 0),
    created_at: NOW - 6 * MIN,
    expires_at: expiresAt,
    uploaded_at: status === 'uploaded' ? NOW - MIN : null,
    linked_at: status === 'waiting' ? null : NOW - 5 * MIN,
    completed_at: status === 'done' ? NOW - 30 * 1000 : null,
    error: null,
  };
}

const FILES = [
  { idx: 0, name: 'a.bin', size: 10, backend: 'r2', key: 'airdrop/T1/0', status: 'downloaded' },
  { idx: 1, name: 'b.bin', size: 20, backend: 'r2', key: 'airdrop/T1/1', status: 'uploaded' },
];

// ============================================================================
console.log('[1] 严格 getSession：不允许过期后执行常规操作');
{
  const env = makeEnv([makeRow('111111', 'waiting', NOW - 1000)]);
  const s = await getSession(env, '111111');
  check('[1] ★ 过期房间严格读取返回 null', s === null, String(s));

  const env2 = makeEnv([makeRow('222222', 'waiting', NOW + 5 * MIN)]);
  // 6 位码在未配对时需在 pairingDeadline 内，created_at 设为刚创建
  env2._db.prepare('UPDATE airdrop_sessions SET created_at = ? WHERE code = ?').run(NOW - 5000, '222222');
  const s2 = await getSession(env2, '222222');
  check('[1] 未过期正常返回', s2 !== null && s2.code === '222222');

  // uploaded 且已过期 → 严格读取也必须拒绝（不能因为 uploaded 就永不判过期）
  const env3 = makeEnv([makeRow('333333', 'uploaded', NOW - 1000, FILES)]);
  const s3 = await getSession(env3, '333333');
  check('[1] ★ 已 uploaded 但过期 → 严格读取仍拒绝', s3 === null, String(s3));
}

// ============================================================================
console.log('[2] 交付宽限：uploaded 刚过期仍可继续取件');
{
  // 刚过期 10 秒，仍在 5 分钟宽限内
  const env = makeEnv([makeRow('444444', 'uploaded', NOW - 10 * 1000, FILES)]);
  const s = await getSessionForDelivery(env, '444444');
  check('[2] ★ uploaded 刚过期 → 宽限放行（收端能取完剩下的）', s !== null, s ? s.code : 'null');
  check('[2] ★ 宽限期内不删任何中转文件', env._deleted.length === 0, JSON.stringify(env._deleted));

  // 未过期，正常放行
  const env2 = makeEnv([makeRow('555555', 'uploaded', NOW + MIN, FILES)]);
  const s2 = await getSessionForDelivery(env2, '555555');
  check('[2] 未过期正常放行', s2 !== null);

  // 超过宽限窗口（过期 6 分钟 > 5 分钟宽限）→ 拒绝并真实触发 R2 中转文件清理
  const env3 = makeEnv([makeRow('666666', 'uploaded', NOW - 6 * MIN, FILES)]);
  const s3 = await getSessionForDelivery(env3, '666666');
  check('[2] ★ 超出宽限窗口 → 拒绝', s3 === null, s3 ? s3.code : 'null');
  check('[2] ★ 超出宽限窗口 → 触发真实 R2 临时文件清理',
    env3._deleted.includes('airdrop/T1/0') && env3._deleted.includes('airdrop/T1/1'),
    JSON.stringify(env3._deleted));
}

// ============================================================================
console.log('[3] 非 uploaded 不享受宽限');
{
  // 还在等配对就过期了 → 没有文件要交付，照常清理
  const env = makeEnv([makeRow('777777', 'waiting', NOW - 10 * 1000, [])]);
  const s = await getSessionForDelivery(env, '777777');
  check('[3] ★ waiting 过期 → 不宽限', s === null, s ? s.code : 'null');

  // 传了一半就过期 → 清单不完整，没有交付价值，照常清理并删已传中转文件
  const half = [{ idx: 0, name: 'a.bin', size: 10, backend: 'r2', key: 'airdrop/H/0', status: 'uploaded' }];
  const env2 = makeEnv([makeRow('888888', 'uploading', NOW - 10 * 1000, half)]);
  const s2 = await getSessionForDelivery(env2, '888888');
  check('[3] ★ uploading 过期 → 不宽限', s2 === null, s2 ? s2.code : 'null');
  check('[3] ★ uploading 过期 → 清理已传临时文件',
    env2._deleted.includes('airdrop/H/0'), JSON.stringify(env2._deleted));

  // 已 done 的房间：终态，不受过期影响
  const env3 = makeEnv([makeRow('999999', 'done', NOW - 10 * 1000, FILES)]);
  const s3 = await getSessionForDelivery(env3, '999999');
  check('[3] 终态(done)不受过期判定影响', s3 !== null);
}

// ============================================================================
console.log('[4] 边界：宽限窗口两侧');
{
  // 恰好过期 5 分钟 - 1 秒 → 仍在窗口内
  const env = makeEnv([makeRow('101010', 'uploaded', NOW - (5 * MIN - 1000), FILES)]);
  const s = await getSessionForDelivery(env, '101010');
  check('[4] ★ 过期 4分59秒 → 仍放行（窗口边界内）', s !== null, s ? s.code : 'null');

  // 恰好过期 5 分钟 + 1 秒 → 出窗口
  const env2 = makeEnv([makeRow('202020', 'uploaded', NOW - (5 * MIN + 1000), FILES)]);
  const s2 = await getSessionForDelivery(env2, '202020');
  check('[4] ★ 过期 5分01秒 → 拒绝（窗口边界外）', s2 === null, s2 ? s2.code : 'null');
  check('[4] ★ 窗口边界外触发清理', env2._deleted.length === 2, JSON.stringify(env2._deleted));

  // 不存在的房间
  const env3 = makeEnv([]);
  const s3 = await getSessionForDelivery(env3, '000999');
  check('[4] 不存在的房间 → null', s3 === null);
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
mock.timers.reset();
process.exit(fail === 0 ? 0 : 1);
