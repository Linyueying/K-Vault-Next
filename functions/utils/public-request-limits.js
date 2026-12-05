// 状态只在当前 isolate 内有效，每张表都有固定容量。
const MAX_ENTRIES = 4096;

export function setBoundedEntry(entries, key, value) {
  if (!entries.has(key) && entries.size >= MAX_ENTRIES) {
    entries.delete(entries.keys().next().value);
  }
  entries.set(key, value);
}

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

export function retryAfterSeconds(ms) {
  return String(Math.max(1, Math.ceil(ms / 1000)));
}
