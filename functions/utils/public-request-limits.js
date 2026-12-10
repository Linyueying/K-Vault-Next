// @ts-check
// 状态只在当前 isolate 内有效，每张表都有固定容量。
const MAX_ENTRIES = 4096;

/**
 * Insert into a bounded map, evicting the oldest entry when full.
 *
 * @template K
 * @template V
 * @param {Map<K, V>} entries - Map to insert into
 * @param {K} key - Entry key
 * @param {V} value - Entry value
 */
export function setBoundedEntry(entries, key, value) {
  if (!entries.has(key) && entries.size >= MAX_ENTRIES) {
    entries.delete(entries.keys().next().value);
  }
  entries.set(key, value);
}

/**
 * Failure-budget state for one failure key.
 *
 * @typedef {Object} CooldownEntry
 * @property {number} count - Failures inside the current window
 * @property {boolean} locked - Whether the key is in cooldown
 * @property {number} expiresAt - Epoch ms when the current window or cooldown ends
 */

/**
 * Per-key failure budget: counts failures inside a window and locks the key
 * for a cooldown once the budget is exhausted.
 *
 * @typedef {Object} FailureCooldown
 * @property {(key: string) => number} retryAfter - Remaining cooldown ms; 0 when the key is not locked
 * @property {(key: string) => number} fail - Record one failure; returns the cooldown ms when the key just locked, else 0
 * @property {(key: string) => void} reset - Clear the failure state for a key
 */

/**
 * Create a failure budget shared by one call site (e.g. share passwords).
 *
 * @param {{ maxFailures: number, windowMs: number, cooldownMs: number }} options
 * @returns {FailureCooldown}
 */
export function createFailureCooldown({ maxFailures, windowMs, cooldownMs }) {
  const failures = new Map();

  function read(key, now) {
    const entry = failures.get(key);
    if (!entry || entry.expiresAt > now) return entry;
    failures.delete(key);
  }

  return {
    retryAfter(key) {
      const now = Date.now();
      const entry = read(key, now);
      return entry?.locked ? entry.expiresAt - now : 0;
    },
    fail(key) {
      const now = Date.now();
      const entry = read(key, now);
      // 已在处理中的请求可能晚于熔断完成。保留原冷却截止时间。
      if (entry?.locked) return entry.expiresAt - now;

      const count = (entry?.count || 0) + 1;
      const locked = count >= maxFailures;
      const expiresAt = locked ? now + cooldownMs : (entry?.expiresAt ?? now + windowMs);
      setBoundedEntry(failures, key, { count, locked, expiresAt });
      return locked ? cooldownMs : 0;
    },
    reset(key) {
      failures.delete(key);
    },
  };
}

/**
 * Format a cooldown duration for a Retry-After style value: whole seconds,
 * at least 1.
 *
 * @param {number} ms - Cooldown in milliseconds
 * @returns {string} Seconds, as a decimal string
 */
export function retryAfterSeconds(ms) {
  return String(Math.max(1, Math.ceil(ms / 1000)));
}
