// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { ensureSchema } from './schema.js';

/**
 * D1 权威标记：记录当前部署认定的 D1 数据库。
 * @typedef {object} D1Authority
 * @property {string} databaseId
 * @property {number} [activatedAt] - 标记写入时间（毫秒时间戳；历史标记可能省略）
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

// A successful operational gate pins ordinary data routing to D1 for this
// local KV binding for the rest of the isolate. This is NOT evidence of current identity or
// readiness: every admission still performs its fresh checks below. Never
// clear this fact when the short-lived marker cache expires or another
// operation fails admission. A derived env can retain the same binding.
/** @type {WeakSet<object>} */
const operationalDataBindings = new WeakSet();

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
 * Confirm a verified cutover. Read current markers, never allowing a cached
 * absent/present marker to overwrite another owner or skip confirmation.
 * Creating a missing authority requires the original matching maintenance
 * marker and the verified ready row. KV read+put is not an atomic CAS.
 * @param {D1AuthorityEnv} env
 * @param {string} databaseId
 * @returns {Promise<void>}
 */
export async function recordD1Authority(env, databaseId) {
  const kv = env.img_url;
  try {
    if (typeof kv?.get !== 'function') throw d1Unavailable();
    const { authority, maintenance } = await readCurrentD1Markers(env);
    if ((authority && authority.databaseId !== databaseId) ||
        (maintenance !== null && maintenance !== databaseId) ||
        (!authority && maintenance !== databaseId)) throw d1Unavailable();
    if (!confirmsD1Identity(await readD1UpgradeIdentity(env), databaseId)) throw d1Unavailable();
    const value = authority || { databaseId, activatedAt: Date.now() };
    if (!authority) {
      if (typeof kv.put !== 'function') throw d1Unavailable();
      await kv.put(AUTHORITY_KEY, JSON.stringify(value));
    }
    authorityCache.set(kv, { value, expires: Date.now() + CACHE_MS });
  } catch {
    if (kv) authorityCache.delete(kv);
    throw d1Unavailable();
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
  const kv = env.img_url;
  if (typeof kv?.get !== 'function') throw d1Unavailable();
  const current = await kv.get(MIGRATION_KEY);
  if (current === databaseId) return;
  if (current || typeof kv.put !== 'function') throw d1Unavailable();
  await kv.put(MIGRATION_KEY, databaseId);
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
    const kv = env.img_url;
    if (typeof kv?.get !== 'function') throw d1Unavailable();
    if (await kv.get(MIGRATION_KEY) === databaseId) {
      if (typeof kv.delete !== 'function') throw d1Unavailable();
      await kv.delete(MIGRATION_KEY);
    }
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
 * Historical/configuration diagnostic only: distinguish a recorded or
 * configured authority from a legacy deployment. Not a readiness proof.
 * @param {D1AuthorityEnv} env
 * @returns {Promise<boolean>}
 */
export async function isD1ConfiguredOrRecorded(env) {
  return configuredD1Required(env) || Boolean(await readD1Authority(env));
}

/**
 * Ordinary data routing: once this binding has passed the operational gate,
 * require D1 even if a later marker read temporarily fails or returns null.
 * Explicit migration reads and historical direct fixtures are separate.
 * @param {D1AuthorityEnv} env
 * @returns {Promise<boolean>}
 */
export async function isD1Required(env) {
  const kv = env?.img_url;
  return Boolean(kv && operationalDataBindings.has(kv)) || await isD1ConfiguredOrRecorded(env);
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
 * The recovery/auth readers only need raw KV reads and a D1 SELECT. Do not
 * require the caller's binding type to provide writer methods or generic
 * result casts; validate the unknown values at this boundary.
 * @typedef {{img_url?: {get:(key:string,type?:string)=>Promise<unknown>}}} D1MarkerReaderEnv
 * @typedef {{DB?: {prepare:(sql:string)=>{first:()=>Promise<unknown>}}}} D1IdentityReaderEnv
 */

/**
 * Read both deployment markers directly, bypassing the isolate authority cache.
 * A malformed value or failed read is not equivalent to an absent marker.
 * @param {D1MarkerReaderEnv} env
 * @returns {Promise<{authority:D1Authority|null, maintenance:string|null}>}
 */
export async function readCurrentD1Markers(env) {
  const kv = env?.img_url;
  if (!kv?.get) throw d1Unavailable();
  const [rawAuthority, maintenance] = await Promise.all([
    kv.get(AUTHORITY_KEY, 'json'), kv.get(MIGRATION_KEY),
  ]);
  /** @type {D1Authority|null} */
  let authority = null;
  if (rawAuthority !== null) {
    if (!rawAuthority || typeof rawAuthority !== 'object' || Array.isArray(rawAuthority) ||
        !('databaseId' in rawAuthority) || !Object.hasOwn(rawAuthority, 'databaseId') ||
        typeof rawAuthority.databaseId !== 'string' || !rawAuthority.databaseId.trim()) throw d1Unavailable();
    authority = { databaseId: rawAuthority.databaseId };
    // activatedAt is informational and may be absent on historical markers.
    if ('activatedAt' in rawAuthority && typeof rawAuthority.activatedAt === 'number') {
      authority.activatedAt = rawAuthority.activatedAt;
    }
  }
  /** @type {string|null} */
  let currentMaintenance = null;
  if (maintenance !== null) {
    if (typeof maintenance !== 'string' || !maintenance.trim()) throw d1Unavailable();
    currentMaintenance = maintenance;
  }
  return { authority, maintenance: currentMaintenance };
}

/**
 * Read the identity and readiness of the actual bound database, without
 * invoking the schema runner. Only a confirmed absent table/row is an empty
 * identity; a failed query on an existing table is not an empty database.
 * @param {D1IdentityReaderEnv} env
 * @returns {Promise<{database_id:unknown,ready_at:unknown,active:unknown}|null>}
 */
export async function readD1UpgradeIdentity(env) {
  const db = env?.DB;
  if (typeof db?.prepare !== 'function') throw d1Unavailable();
  let row;
  try {
    row = await db.prepare(
      "SELECT database_id, ready_at, CASE WHEN json_type(state) = 'object' THEN COALESCE(json_extract(state, '$.active'), 0) END AS active FROM deployment_d1_upgrade WHERE singleton = 1"
    ).first();
  } catch {
    // Distinguish an uninitialized/wrong empty binding from an unreachable or
    // damaged existing database. This fallback is also strictly read-only.
    const table = await db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'deployment_d1_upgrade'"
    ).first();
    if (table === null) return null;
    throw d1Unavailable();
  }
  if (row === null) return null;
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      !('database_id' in row) || !('ready_at' in row) || !('active' in row) ||
      !['database_id','ready_at','active'].every(field => Object.hasOwn(row, field))) throw d1Unavailable();
  return { database_id: row.database_id, ready_at: row.ready_at, active: row.active };
}

/** @param {Awaited<ReturnType<typeof readD1UpgradeIdentity>>} row @param {string} databaseId */
function confirmsD1Identity(row, databaseId) {
  return row?.database_id === databaseId && typeof row.ready_at === 'number' &&
    Number.isSafeInteger(row.ready_at) && row.ready_at > 0 && row.active === 0;
}

/**
 * Ordinary business requires an explicitly completed D1 takeover, regardless
 * of the legacy feature flag. Verify the markers and actual database identity
 * on every admission. Schema migration may run only on the confirmed owner.
 * @param {D1AuthorityEnv} env
 * @returns {Promise<void>} 校验通过；不可用时抛 d1Unavailable()
 */
export async function requireOperationalD1(env) {
  const kv = env?.img_url;
  if (!hasD1Binding(env) || !kv?.get) throw d1Unavailable();
  try {
    const { authority, maintenance } = await readCurrentD1Markers(env);
    if (!authority || (maintenance !== null && maintenance !== authority.databaseId)) throw d1Unavailable();
    if (!confirmsD1Identity(await readD1UpgradeIdentity(env), authority.databaseId)) throw d1Unavailable();
    // ensureSchema retains its own successful per-binding cache. A cached
    // identity must never hide an unreachable D1 or a changed marker.
    const schema = await ensureSchema(env);
    if (!schema.ok) throw d1Unavailable();
    // Downstream data-layer checks share only the marker just admitted above.
    authorityCache.set(kv, { value: authority, expires: Date.now() + CACHE_MS });
    operationalDataBindings.add(kv);
  } catch {
    authorityCache.delete(kv);
    throw d1Unavailable();
  }
}
