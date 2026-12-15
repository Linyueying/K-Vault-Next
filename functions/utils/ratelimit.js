// @ts-check
/**
 * 通用限流工具（实例内计数 + KV 辅助的固定窗口与账户锁定）。
 *
 * 设计原则（与 checkTokenRateLimit 对齐）：
 * - 使用 img_url KV 存储计数器/状态，key 带窗口起点或 TTL，自动过期，不膨胀。
 * - KV 读失败时仍保留本地计数，避免限流组件自身故障导致全站不可用。
 * - KV 写失败 → 仅告警，不影响请求放行。
 * - 限流是「节流」而非「强阻断」：KV 最终一致下允许轻微超量，足够挡住暴力破解 /
 *   扫号，不追求精确计数（硬限制应依赖 Cloudflare Rate Limiting / WAF）。
 */

import { setBoundedEntry } from './public-request-limits.js';

const RL_NS = 'rl';

/**
 * 取真实客户端 IP。
 * 优先 Cloudflare 注入的 CF-Connecting-IP（不可伪造），回退 X-Forwarded-For 首段。
 * 两者皆无（本地 / 测试）→ 'unknown'，此时限流退化为按单一 key（仍保留节流语义）。
 * @param {Request} request
 * @returns {string}
 */
export function getClientIp(request) {
  try {
    const cf = request.headers.get('CF-Connecting-IP');
    if (cf) return String(cf).trim();
    const xff = request.headers.get('X-Forwarded-For');
    if (xff) {
      const first = String(xff).split(',')[0].trim();
      if (first) return first;
    }
  } catch {
    // ignore
  }
  return 'unknown';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeKey(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 128);
}

/**
 * @param {any} env
 * @returns {boolean}
 */
function ratelimitDisabled(env) {
  return Boolean(env && env.DISABLE_RATE_LIMIT === 'true');
}

/**
 * isolate 内的本地计数器（同步、无 await）。
 *
 * 为什么需要它：固定窗口限流原本是「读 KV → 判定 → 写 KV」，三步之间都有
 * await。并发请求会同时读到同一个旧值、一起放行 —— 实测 max=5 时并发 20 个
 * 请求全部通过。KV 没有原子自增，跨 isolate 无法根治；但在**同一 isolate 内**
 * 可以先用一个同步 Map 记账，把并发窗口收掉。
 *
 * 语义是「先占坑、后核算」：本地计数先 +1 并立刻判定，超限直接拒；
 * 未超限才继续走 KV（KV 负责跨 isolate 的粗粒度约束）。
 * 本地计数只在 isolate 存活期内有效（会被回收），因此不承担长期准确性，
 * 只负责挡住"同一瞬间打进来的一批"。
 */
/** @type {Map<string, {count: number, windowStart: number, windowMs: number}>} */
const localCounters = new Map();

/**
 * 清理过期的本地窗口（避免 Map 无限增长）
 * @param {number} now
 * @param {Map<string, {count: number, windowStart: number, windowMs: number}>} counters
 */
function sweepLocalCounters(now, counters) {
  if (counters.size < 512) return;
  for (const [k, v] of counters) {
    if (v.windowStart + v.windowMs < now) counters.delete(k);
  }
}

/**
 * 固定窗口限流（按任意 key，如 IP / 账户名 / 路由）。
 *
 * @param {object}   opts
 * @param {any}      opts.env        绑定，需要 env.img_url
 * @param {string}   opts.key        限流维度 key（如 IP、账户名）
 * @param {string}   opts.namespace  命名空间，区分不同限流场景
 * @param {number}   opts.windowMs   窗口时长（毫秒）
 * @param {number}   opts.max        窗口内最大请求数
 * @param {boolean} [opts.localFallback] 未绑 KV 时是否仍执行本地限流
 * @param {boolean} [opts.useLocalCounter] 调用方已提供本地保护时可关闭本工具的本地计数
 * @param {Map<string, {count: number, windowStart: number, windowMs: number}>} [opts.boundedCounterStore] 可选独立、有容量上限的本地计数表
 * @returns {Promise<{allowed:boolean, limit:number, remaining:number, retryAfterMs:number}>}
 */
export async function fixedWindowRateLimit({ env, key, namespace, windowMs, max, localFallback = false, useLocalCounter = true, boundedCounterStore }) {
  if (ratelimitDisabled(env)) {
    return { allowed: true, limit: max, remaining: max, retryAfterMs: 0 };
  }

  const safeKey = sanitizeKey(key);
  const ns = sanitizeKey(namespace);
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const ttlSeconds = Math.max(Math.ceil(windowMs / 1000) + 5, 10);
  const kvKey = `${RL_NS}:${ns}:${safeKey}:${windowStart}`;
  const retryAfterMs = windowStart + windowMs - now;

  // 无 KV 绑定：放行（fail-open）
  if (!env?.img_url && !(localFallback && useLocalCounter)) {
    return { allowed: true, limit: max, remaining: max, retryAfterMs: 0 };
  }

  // ── 第一道：isolate 内同步计数（无 await，并发下准确） ──────────
  // 必须在任何 await 之前完成"占用"，否则这一拍又变成读-改-写竞态。
  let localCount = 0;
  if (useLocalCounter) {
    const counters = boundedCounterStore ?? localCounters;
    if (!boundedCounterStore) sweepLocalCounters(now, counters);
    const localKey = `${ns}|${safeKey}|${windowStart}`;
    const local = counters.get(localKey);
    localCount = local ? local.count : 0;
    if (localCount >= max) {
      return { allowed: false, limit: max, remaining: 0, retryAfterMs: Math.max(retryAfterMs, 1) };
    }
    const entry = { count: localCount + 1, windowStart, windowMs };
    if (boundedCounterStore) setBoundedEntry(counters, localKey, entry);
    else counters.set(localKey, entry);
  }

  if (!env?.img_url) return { allowed: true, limit: max, remaining: max - localCount - 1, retryAfterMs: 0 };

  // ── 第二道：KV 计数（跨 isolate 的粗粒度约束） ────────────────
  let count = 0;
  try {
    const raw = await env.img_url.get(kvKey, { type: 'json' });
    count = Number(raw?.count || 0);
  } catch {
    count = 0;
  }

  // 取本地与 KV 的较大者：本地是"本 isolate 已放行数"，
  // KV 是"所有 isolate 已知的总数"，任一方超限都应拦下。
  if (count >= max) {
    return { allowed: false, limit: max, remaining: 0, retryAfterMs: Math.max(retryAfterMs, 1) };
  }

  try {
    await env.img_url.put(kvKey, JSON.stringify({ count: count + 1 }), { expirationTtl: ttlSeconds });
  } catch {
    console.warn('[ratelimit] counter write failed');
  }

  return {
    allowed: true,
    limit: max,
    remaining: Math.max(max - Math.max(count, localCount) - 1, 0),
    retryAfterMs: 0,
  };
}

/**
 * 账户锁定 KV 记录。
 * @typedef {object} AccountLockState
 * @property {number} fails
 * @property {number} firstFailAt
 * @property {number} lockedUntil
 */

/** @type {Map<string, AccountLockState>} */
const accountLocks = new Map();

/**
 * Merge the latest synchronous count with the best-effort KV snapshot.
 * @param {string} key
 * @param {AccountLockState} snapshot
 * @param {number} now
 * @param {number} windowMs
 * @returns {AccountLockState}
 */
function currentLock(key, snapshot, now, windowMs) {
  let state = { fails: 0, firstFailAt: 0, lockedUntil: 0 };
  for (const entry of [snapshot, accountLocks.get(key)]) {
    if (!entry) continue;
    if (entry.lockedUntil > now) {
      if (entry.lockedUntil > state.lockedUntil) state = entry;
    } else if (!state.lockedUntil && !entry.lockedUntil &&
               now - entry.firstFailAt < windowMs && entry.fails > state.fails) {
      state = entry;
    }
  }
  return state;
}

/**
 * getAccountLockState 返回给 applyFailure 的内部凭证（仅未锁定时非 null）。
 * @typedef {object} AccountLockInternal
 * @property {string} kvKey
 * @property {AccountLockState} state
 * @property {number} ttlSeconds
 */

/**
 * 读取账户级失败锁定状态（一次 KV 读）。
 *
 * 维护 { fails, firstFailAt, lockedUntil }：
 * - 失败计数在 windowMs 内累计（滑动：距首次失败超过窗口则重置）
 * - 累计达到 maxFails 则锁定 lockMs 毫秒（跨 IP 生效，防针对某账户的定向爆破）
 *
 * @param {any} env
 * @param {string} account
 * @param {string} namespace
 * @param {{windowMs?: number, lockMs?: number}} [options]
 * @returns {Promise<{locked: boolean, retryAfterMs: number, fails: number, _internal: AccountLockInternal | null}>}
 *   _internal 仅在未锁定时非 null，供 applyFailure 复用，避免二次读取。
 */
export async function getAccountLockState(env, account, namespace, { windowMs, lockMs } = {}) {
  const ns = sanitizeKey(namespace);
  const key = sanitizeKey(account);
  const kvKey = `${RL_NS}:lock:${ns}:${key}`;
  let snapshot = { fails: 0, firstFailAt: 0, lockedUntil: 0 };
  try {
    const raw = await env.img_url?.get(kvKey, { type: 'json' });
    if (raw && typeof raw === 'object') snapshot = { ...snapshot, ...raw };
  } catch {
    // The isolate still enforces the account cooldown when KV is unavailable.
  }
  const now = Date.now();
  const state = currentLock(kvKey, snapshot, now, windowMs || 900_000);

  if (Number(state.lockedUntil) > now) {
    return {
      locked: true,
      retryAfterMs: Number(state.lockedUntil) - now,
      fails: Number(state.fails || 0),
      _internal: null,
    };
  }

  const ttlSeconds = Math.max(
    Math.ceil(((Number(windowMs) || 900000) + (Number(lockMs) || 900000)) / 1000) + 5,
    30
  );
  return {
    locked: false,
    retryAfterMs: 0,
    fails: Number(state.fails || 0),
    _internal: { kvKey, state, ttlSeconds },
  };
}

/**
 * 在未锁定时登记一次失败；达到阈值则锁定 lockMs。
 * 必须传入 getAccountLockState 返回的 _internal（仅当未锁定时非 null）。
 *
 * @param {any} env
 * @param {AccountLockInternal | null} internal
 * @param {{maxFails: number, windowMs: number, lockMs: number}} options
 * @returns {Promise<{locked: boolean, retryAfterMs: number, fails: number}>}
 */
export async function applyFailure(env, internal, { maxFails, windowMs, lockMs }) {
  if (!internal) return { locked: false, retryAfterMs: 0, fails: 0 };

  // Re-read local state and record before the first await. In-flight failures
  // can finish after a different request has already started the cooldown.
  const now = Date.now();
  const state = currentLock(internal.kvKey, internal.state, now, windowMs);
  if (state.lockedUntil > now) {
    return { locked: true, retryAfterMs: state.lockedUntil - now, fails: state.fails };
  }
  const fails = state.fails + 1;
  const lockedUntil = fails >= maxFails ? now + lockMs : 0;
  const updated = { fails, firstFailAt: state.firstFailAt || now, lockedUntil };
  setBoundedEntry(accountLocks, internal.kvKey, updated);
  try {
    await env.img_url?.put(internal.kvKey, JSON.stringify(updated), { expirationTtl: internal.ttlSeconds });
  } catch {
    console.warn('[ratelimit] lock state write failed');
  }

  return {
    locked: lockedUntil > now,
    retryAfterMs: lockedUntil > now ? lockedUntil - now : 0,
    fails,
  };
}

/**
 * 登录成功后清零失败计数。
 * @param {any} env
 * @param {string} account
 * @param {string} namespace
 */
export async function resetFailures(env, account, namespace) {
  const kvKey = `${RL_NS}:lock:${sanitizeKey(namespace)}:${sanitizeKey(account)}`;
  accountLocks.delete(kvKey);
  try {
    await env.img_url?.delete(kvKey);
  } catch {
    console.warn('[ratelimit] lock state delete failed');
  }
}
