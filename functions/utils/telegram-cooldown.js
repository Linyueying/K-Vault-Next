// @ts-check
import { ensureSchema } from './schema.js';

const MAX_RETRY_SECONDS = 3600;
const CACHE_MS = 2000;
const DEADLINE_CEILING = 9999999999999;
/** @type {WeakMap<object, Map<string, CooldownEntry>>} */
const caches = new WeakMap();
/** @type {Map<string, CooldownEntry>} */
const localCache = new Map();

/**
 * 一个聊天的频控缓存条目：已知的截止时间、下次刷新时间、进行中的刷新。
 * @typedef {object} CooldownEntry
 * @property {number} until
 * @property {number} refreshAt
 * @property {Promise<void> | null} pending
 */

/**
 * 频控存储适配器：D1 表或 KV 任一实现同一契约。
 * @typedef {object} TelegramCooldownStore
 * @property {object} binding - 底层绑定（D1 的 DB 或 KV 的 img_url），仅用作缓存键
 * @property {(chatId: string) => Promise<number>} readUntil
 * @property {(chatId: string, deadline: number) => Promise<number>} extendUntil
 * @property {(chatId: string) => Promise<unknown>} clear
 */

/**
 * KV 侧的截止时间键前缀（键名按截止时间倒序排，最新的排最前）。
 * @param {string} chatId
 * @returns {string}
 */
function kvPrefix(chatId) {
  return `tg-cooldown:${encodeURIComponent(chatId)}:`;
}

// An adapter only needs readUntil and extendUntil; a chat-scoped Durable
// Object can implement the same contract without changes to upload handlers.
/**
 * 按绑定选频控存储：有 D1 用表，无 D1 用 KV；两者皆无返回 null（仅用内存缓存）。
 * @param {any} env - Pages 运行时绑定
 * @returns {TelegramCooldownStore | null}
 */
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

/**
 * 取该存储对应的内存缓存；无存储时共用进程内 localCache。
 * @param {TelegramCooldownStore | null} store
 * @returns {Map<string, CooldownEntry>}
 */
function cacheFor(store) {
  if (!store) return localCache;
  let cache = caches.get(store.binding);
  if (!cache) {
    cache = new Map();
    caches.set(store.binding, cache);
  }
  return cache;
}

/**
 * 取（或新建）一个聊天的缓存条目。
 * @param {Map<string, CooldownEntry>} cache
 * @param {string} chatId
 * @returns {CooldownEntry}
 */
function entryFor(cache, chatId) {
  let entry = cache.get(chatId);
  if (!entry) {
    entry = { until: 0, refreshAt: 0, pending: null };
    cache.set(chatId, entry);
  }
  return entry;
}

/**
 * 把 retry_after 归一化为秒数：无效值取 5，上限 3600。
 * @param {unknown} value
 * @returns {number}
 */
function normalizeRetryAfter(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(MAX_RETRY_SECONDS, Math.ceil(seconds))
    : 5;
}

/**
 * 从 Bot API 响应里取 retry_after 秒数：优先 body 的 parameters.retry_after，
 * 其次 Retry-After 头（数字秒或 HTTP 日期），都没有取默认 5 秒。
 * @param {Response} response
 * @param {{parameters?: {retry_after?: unknown}|null}|null|undefined} body - Telegram error envelope (often absent)
 * @returns {number}
 */
export function telegramRetryAfter(response, body) {
  const supplied = Number(body?.parameters?.retry_after);
  if (Number.isFinite(supplied) && supplied > 0) return normalizeRetryAfter(supplied);
  const header = response.headers.get('Retry-After');
  if (header && !/^\d+(?:\.\d+)?$/.test(header.trim())) {
    return normalizeRetryAfter((Date.parse(header) - Date.now()) / 1000);
  }
  return normalizeRetryAfter(header);
}

/**
 * 该聊天剩余的频控等待秒数（0 表示不限流）。缓存 2 秒内不重复读存储；
 * 存储异常不阻塞上传，返回内存里已知的截止时间。
 * @param {any} env - Pages 运行时绑定
 * @param {string | number} chatId
 * @returns {Promise<number>}
 */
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
/**
 * 记录一次 Telegram 429 频控：更新内存截止时间并持久化（只延不缩），
 * 返回调用方应等待的秒数（至少为传入的 retry_after）。
 * @param {any} env - Pages 运行时绑定
 * @param {string | number} chatId
 * @param {unknown} retryAfterSec
 * @returns {Promise<number>}
 */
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

/**
 * 标准的 429 频控响应（带 Retry-After 头；shared 时注明是共享频控）。
 * @param {unknown} retryAfterSec
 * @param {boolean} [shared]
 * @param {boolean} [directRejected] 管理端直传已证实未写入，允许原文件在冷却结束后重试。
 * @returns {Response}
 */
export function telegramRateLimitResponse(retryAfterSec, shared = false, directRejected = false) {
  const retryAfter = normalizeRetryAfter(retryAfterSec);
  return Response.json(/** @satisfies {import('./core-contracts.js').TelegramSendProblem} */ ({
    error: `Telegram 触发频控限流，将在 ${retryAfter} 秒后重试`,
    code: 'TG_RATE_LIMITED',
    retryable: true,
    retryAfter,
    ...(directRejected ? { directRejected: true } : {}),
    ...(shared ? { cooldownSource: 'shared' } : {}),
  }), { status: 429, headers: { 'Retry-After': String(retryAfter) } });
}

/**
 * 清掉指定聊天（不传则清掉本缓存里全部聊天）的频控：内存缓存与持久化
 * 存储一起清。仅供隔离测试绑定使用。
 * @internal Reset cooldowns used by isolated test bindings.
 * @param {any} env - Pages 运行时绑定
 * @param {string | number | null} [chatId]
 * @returns {Promise<void>}
 */
export async function clearTelegramCooldown(env, chatId = null) {
  const store = cooldownStore(env);
  const cache = cacheFor(store);
  const ids = chatId === null ? [...cache.keys()] : [String(chatId).trim()];
  for (const id of ids) cache.delete(id);
  if (store) await Promise.allSettled(ids.map(id => store.clear(id)));
}
