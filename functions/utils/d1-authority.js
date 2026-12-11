// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { ensureSchema } from './schema.js';

/**
 * D1 权威标记：记录当前部署认定的 D1 数据库。
 * @typedef {object} D1Authority
 * @property {string} databaseId
 * @property {number} activatedAt - 标记写入时间（毫秒时间戳）
 */

/**
 * D1 预编译语句（prepare/bind/first/run 链式调用的最小形状）。
 * `bind`/`run` 在本文件未用到，标为可选以便调用方已有的窄形状也能传入。
 * @typedef {object} D1Statement
 * @property {(...params: any[]) => D1Statement} [bind]
 * @property {<T = any>() => Promise<T | null>} first
 * @property {() => Promise<any>} [run]
 */

/**
 * D1 绑定（Pages Functions 的 `DB`）。
 * @typedef {object} D1DatabaseBinding
 * @property {(sql: string) => D1Statement} prepare
 */

/**
 * KV 绑定（Pages Functions 的 `img_url`）在本文件用到的最小形状。
 * `put`/`delete` 在本文件也有调用（beginD1Maintenance 写维护标记、
 * endD1Maintenance 清维护标记），标为可选是为了调用方兼容：已有调用方
 * 的窄形状不必改——data-consistency.js 的 img_url 只有 `get`，
 * share-options.js 的 put 要求 options 必传。
 * @typedef {object} D1AuthorityKv
 * @property {(key: string, type?: string) => Promise<any>} get
 * @property {(key: string, value: string, options?: {expirationTtl?: number, expiration?: number, metadata?: any}) => Promise<any>} [put]
 * @property {(key: string) => Promise<any>} [delete]
 */

/**
 * 本文件用到的 Pages 运行时绑定。
 * @typedef {object} D1AuthorityEnv
 * @property {D1AuthorityKv} [img_url] - KV 绑定，存权威标记与维护标记
 * @property {D1DatabaseBinding} [DB] - D1 绑定
 * @property {string} [KVAULT_REQUIRE_D1] - 为 '1' 或 'true' 时强制要求 D1
 */

const AUTHORITY_KEY = 'config:d1-authority';
// Keep the marker after cutover so a stale authority read cannot reopen KV during a D1 outage.
const MIGRATION_KEY = 'config:d1-migration';
const CACHE_MS = 10_000;
/** @type {WeakMap<object, {value: D1Authority | null, expires: number}>} */
const authorityCache = new WeakMap();
/** @type {WeakMap<object, {databaseId: string, expires: number}>} */
const databaseCache = new WeakMap();

/**
 * 是否绑定了可用的 D1。
 * @param {D1AuthorityEnv} env
 * @returns {boolean}
 */
export function hasD1Binding(env) {
  return typeof env?.DB?.prepare === 'function';
}

/**
 * 读 D1 权威标记（10 秒 isolate 内缓存）。
 * @param {D1AuthorityEnv} env
 * @returns {Promise<D1Authority | null>} 未绑定 KV 或无标记时为 null
 */
export async function readD1Authority(env) {
  const kv = env?.img_url;
  if (!kv?.get) return null;
  const cached = authorityCache.get(kv);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = await kv.get(AUTHORITY_KEY, 'json');
  authorityCache.set(kv, { value, expires: Date.now() + CACHE_MS });
  return value;
}

/**
 * 记录 D1 权威标记。已存在且 databaseId 不同时抛错（绑定错配，拒绝覆盖）。
 * @param {D1AuthorityEnv} env
 * @param {string} databaseId
 * @returns {Promise<void>}
 */
export async function recordD1Authority(env, databaseId) {
  const current = await readD1Authority(env);
  if (current && current.databaseId !== databaseId) throw new Error('D1 authority binding mismatch');
  if (!current) {
    const value = { databaseId, activatedAt: Date.now() };
    await env.img_url.put(AUTHORITY_KEY, JSON.stringify(value));
    authorityCache.set(env.img_url, { value, expires: Date.now() + CACHE_MS });
  }
}

/**
 * 开始 D1 维护：写维护标记。同一数据库重复调用为空操作；已有其他数据库的
 * 标记时抛 D1 不可用（维护期间拒绝旧 D1 兼容路径）。
 * @param {D1AuthorityEnv} env
 * @param {string} databaseId
 * @returns {Promise<void>}
 */
export async function beginD1Maintenance(env, databaseId) {
  const current = await env.img_url.get(MIGRATION_KEY);
  if (current === databaseId) return;
  if (current) throw d1Unavailable();
  await env.img_url.put(MIGRATION_KEY, databaseId);
}

/**
 * 结束 D1 维护：清维护标记。清理失败只记 warn，不阻断主流程（标记残留时
 * 下一次维护仍可识别，见 beginD1Maintenance）。
 * @param {D1AuthorityEnv} env
 * @param {string} databaseId
 * @returns {Promise<void>}
 */
export async function endD1Maintenance(env, databaseId) {
  try {
    if (await env.img_url.get(MIGRATION_KEY) === databaseId) await env.img_url.delete(MIGRATION_KEY);
  } catch {
    emitOperationalEvent('migration_failure', 'maintenance_cleanup');
  }
}

/**
 * 是否通过环境变量强制要求 D1（`KVAULT_REQUIRE_D1` 为 '1' 或 'true'）。
 * @param {D1AuthorityEnv} env
 * @returns {boolean}
 */
function configuredD1Required(env) {
  return /^(1|true)$/i.test(String(env?.KVAULT_REQUIRE_D1 || ''));
}

/**
 * 是否要求 D1：环境变量强制，或已记录权威标记。
 * @param {D1AuthorityEnv} env
 * @returns {Promise<boolean>}
 */
export async function isD1Required(env) {
  return configuredD1Required(env) || Boolean(await readD1Authority(env));
}

/**
 * 构造 D1 不可用错误（503 + D1_UNAVAILABLE），供调用方直接抛出。
 * @returns {Error & {status: number, code: string}}
 */
export function d1Unavailable() {
  return Object.assign(new Error('D1 暂不可用，请检查部署绑定或稍后重试。'), {
    status: 503, code: 'D1_UNAVAILABLE',
  });
}

/**
 * 校验当前 D1 是否可用：无权威标记且未强制要求时，维护标记可见或升级表
 * 已激活都视为不可用；否则要求 D1 绑定存在且与权威标记的 databaseId 一致。
 * @param {D1AuthorityEnv} env
 * @returns {Promise<void>} 校验通过；不可用时抛 d1Unavailable()
 */
export async function requireOperationalD1(env) {
  const authority = await readD1Authority(env);
  if (!authority && !configuredD1Required(env)) {
    // A stale authority read and a correctly initialized but incorrect D1
    // binding can both look like a pre-upgrade installation. The maintenance
    // marker still blocks compatibility when it is visible.
    if (await env.img_url?.get?.(MIGRATION_KEY)) throw d1Unavailable();
    let upgrade;
    try {
      upgrade = await env.DB?.prepare?.(
        "SELECT ready_at, json_extract(state, '$.active') AS active FROM deployment_d1_upgrade WHERE singleton = 1"
      ).first();
    } catch {
      // Without a maintenance marker, an installation that has not cut over
      // may still use its KV compatibility path if D1 is unavailable.
      return;
    }
    if (upgrade?.active || upgrade?.ready_at) throw d1Unavailable();
    return;
  }
  if (!hasD1Binding(env) || !authority) throw d1Unavailable();
  const cached = databaseCache.get(env.DB);
  if (cached?.databaseId === authority.databaseId && cached.expires > Date.now()) return;
  try {
    const schema = await ensureSchema(env);
    if (!schema.ok) throw d1Unavailable();
    const row = await env.DB.prepare(
      'SELECT database_id FROM deployment_d1_upgrade WHERE singleton = 1 AND ready_at IS NOT NULL'
    ).first();
    if (row?.database_id !== authority.databaseId) throw d1Unavailable();
    databaseCache.set(env.DB, { databaseId: row.database_id, expires: Date.now() + CACHE_MS });
  } catch {
    throw d1Unavailable();
  }
}
