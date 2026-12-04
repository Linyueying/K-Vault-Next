import { ensureSchema } from './schema.js';

const MAX_RETRY_SECONDS = 3600;
const CACHE_MS = 2000;
const DEADLINE_CEILING = 9999999999999;
const caches = new WeakMap();
const localCache = new Map();

function kvPrefix(chatId) {
  return `tg-cooldown:${encodeURIComponent(chatId)}:`;
}

// An adapter only needs readUntil and extendUntil; a chat-scoped Durable
// Object can implement the same contract without changes to upload handlers.
function cooldownStore(env) {
  if (env.DB?.prepare) {
    return {
      binding: env.DB,
      async readUntil(chatId) {
        const row = await env.DB.prepare(
          'SELECT until_ms FROM telegram_upload_cooldowns WHERE chat_id = ?'
        ).bind(chatId).first();
        return Number(row?.until_ms || 0);
      },
      async extendUntil(chatId, deadline) {
        if (!(await ensureSchema(env))?.ok) throw new Error('Telegram cooldown database unavailable');
        const row = await env.DB.prepare(
          `INSERT INTO telegram_upload_cooldowns (chat_id, until_ms) VALUES (?, ?)
           ON CONFLICT(chat_id) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)
           RETURNING until_ms`
        ).bind(chatId, deadline).first();
        return Number(row?.until_ms || deadline);
      },
      clear(chatId) {
        return env.DB.prepare('DELETE FROM telegram_upload_cooldowns WHERE chat_id = ?')
          .bind(chatId).run();
      },
    };
  }
  const kv = env.img_url;
  if (!kv) return null;
  return {
    binding: kv,
    async readUntil(chatId) {
      const prefix = kvPrefix(chatId);
      const page = await kv.list({ prefix, limit: 1 });
      // Deadline keys are sorted newest-first. A shorter extension never
      // overwrites a longer one, even with concurrent writers.
      const until = Math.max(0, ...(page.keys || []).map(({ name }) =>
        DEADLINE_CEILING - Number(name.slice(prefix.length))
      ));
      if (until > Date.now()) return until;
      // Honor a cooldown recorded shortly before the new code was deployed.
      const old = await kv.get(`tg-cooldown:${chatId}`, { type: 'json' });
      return Number(old?.until || 0);
    },
    async extendUntil(chatId, deadline) {
      const order = String(DEADLINE_CEILING - deadline).padStart(13, '0');
      await kv.put(kvPrefix(chatId) + order, '1', {
        expirationTtl: Math.max(60, Math.ceil((deadline - Date.now()) / 1000) + 5),
      });
      return deadline;
    },
    async clear(chatId) {
      const prefix = kvPrefix(chatId);
      const names = [];
      let cursor;
      do {
        const page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
        names.push(...(page.keys || []).map(key => key.name));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      await Promise.all([kv.delete(`tg-cooldown:${chatId}`), ...names.map(name => kv.delete(name))]);
    },
  };
}

function cacheFor(store) {
  if (!store) return localCache;
  let cache = caches.get(store.binding);
  if (!cache) {
    cache = new Map();
    caches.set(store.binding, cache);
  }
  return cache;
}

function entryFor(cache, chatId) {
  let entry = cache.get(chatId);
  if (!entry) {
    entry = { until: 0, refreshAt: 0, pending: null };
    cache.set(chatId, entry);
  }
  return entry;
}

function normalizeRetryAfter(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(MAX_RETRY_SECONDS, Math.ceil(seconds))
    : 5;
}

export function telegramRetryAfter(response, body) {
  const supplied = Number(body?.parameters?.retry_after);
  if (Number.isFinite(supplied) && supplied > 0) return normalizeRetryAfter(supplied);
  const header = response.headers.get('Retry-After');
  if (header && !/^\d+(?:\.\d+)?$/.test(header.trim())) {
    return normalizeRetryAfter((Date.parse(header) - Date.now()) / 1000);
  }
  return normalizeRetryAfter(header);
}

export async function getTelegramCooldownRemainingSec(env, chatId) {
  const id = String(chatId ?? '').trim();
  if (!id) return 0;
  const store = cooldownStore(env);
  const entry = entryFor(cacheFor(store), id);
  if (store && entry.refreshAt <= Date.now()) {
    entry.pending ??= store.readUntil(id).then(until => {
      if (Number.isFinite(until)) entry.until = Math.max(entry.until, until);
    }).catch(() => {
      // A storage outage must not block otherwise healthy uploads.
    }).finally(() => {
      entry.refreshAt = Date.now() + CACHE_MS;
      entry.pending = null;
    });
    await entry.pending;
  }
  return Math.max(0, Math.ceil((entry.until - Date.now()) / 1000));
}

// Call only after the Bot API itself returned HTTP 429.
export async function recordTelegramCooldown(env, chatId, retryAfterSec) {
  const id = String(chatId ?? '').trim();
  const seconds = normalizeRetryAfter(retryAfterSec);
  if (!id) return seconds;
  const store = cooldownStore(env);
  const entry = entryFor(cacheFor(store), id);
  const deadline = Date.now() + seconds * 1000;
  entry.until = Math.max(entry.until, deadline);
  try {
    if (store) entry.until = Math.max(entry.until, await store.extendUntil(id, deadline));
  } catch {
    console.warn(JSON.stringify({ event: 'telegram_cooldown_store_unavailable' }));
  }
  return Math.max(seconds, Math.ceil((entry.until - Date.now()) / 1000));
}

export function telegramRateLimitResponse(retryAfterSec, shared = false) {
  const retryAfter = normalizeRetryAfter(retryAfterSec);
  return Response.json({
    error: `Telegram 触发频控限流，将在 ${retryAfter} 秒后重试`,
    code: 'TG_RATE_LIMITED',
    retryable: true,
    retryAfter,
    ...(shared ? { cooldownSource: 'shared' } : {}),
  }, { status: 429, headers: { 'Retry-After': String(retryAfter) } });
}

/** @internal Reset cooldowns used by isolated test bindings. */
export async function clearTelegramCooldown(env, chatId = null) {
  const store = cooldownStore(env);
  const cache = cacheFor(store);
  const ids = chatId === null ? [...cache.keys()] : [String(chatId).trim()];
  for (const id of ids) cache.delete(id);
  if (store) await Promise.allSettled(ids.map(id => store.clear(id)));
}
