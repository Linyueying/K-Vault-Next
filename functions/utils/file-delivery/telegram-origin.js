// @ts-check
// Resolve Telegram file IDs to upstream paths, with per-isolate, edge and KV cache lifetimes.
import { buildTelegramBotApiUrl } from '../telegram.js';
import { background } from './context.js';

export function isTelegramSubrequestLimit(error) {
  return /too many subrequests/i.test(String(error?.message || error || ''));
}

export function telegramDownloadBudgetError(subrequestLimit = false) {
  return {
    ok: false, status: 503, retryAfter: 2, subrequestLimit, phase: 'budget',
    error: subrequestLimit ? 'Cloudflare Worker subrequest limit reached; use Range download'
      : 'Telegram chunk request budget exhausted',
  };
}

/** @param {unknown} value Seconds or a HTTP-date from Retry-After. */
export function parseTelegramDownloadRetryAfter(value) {
  const seconds = Number(value);
  if (seconds > 0 && Number.isFinite(seconds)) return Math.ceil(seconds);
  const date = typeof value === 'string' && /[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil((date - Date.now()) / 1000)) : 3;
}

// ============================================================================
// Telegram file_path 短期缓存 + single-flight
// ============================================================================
// 每次 GET / HEAD / Range 都要先调一次 Bot API 的 getFile 才能拿到真实
// 下载路径：一个正在拖动进度条的视频预览会把它放大成几十次同样的调用，
// 既拖慢响应（每次多一跳伦敦/新加坡往返），又白白吃掉 Bot 的配额。
//
// file_path 在 Telegram 侧有稳定的有效期（远超这里的 10 分钟），且它只是
// 一个**指针**，不含任何权限信息 —— 缓存它不会绕过任何访问控制，
// 公开请求的权限检查由 /file 入口负责。
const TG_FILE_PATH_TTL_MS = 10 * 60 * 1000;
const TG_FILE_PATH_MAX_ENTRIES = 256;
const tgFilePathCache = new Map();      // fileId -> { path, expiresAt }
const tgFilePathInFlight = new Map();   // scoped fileId -> active path lookup
let prefetchAfter = 0; // Best-effort isolate backoff for speculative getFile only.

// ============================================================================
// Telegram file_path 的 KV 持久化（延迟优化 P0-1）
// ============================================================================
//
// 为什么必须落到 KV 而不是只留 isolate 内存：
//   isolate 缓存的命中率远低于直觉 —— 请求会被分配到不同 PoP，同一 PoP 内
//   也有多个 isolate，且 isolate 会被回收。对「国内用户 + Telegram 后端」
//   这种每次 getFile 都要跨洋往返的场景，命中率不够就等于没优化，
//   用户感受到的依然是「点了之后很久才开始下」。
//
// 为什么用独立 KV 键而不是写回文件元数据：
//   getRecordWithKey 是 **D1 优先**，记录一旦从 D1 返回，写进 KV metadata
//   的字段根本不会被读到 —— 持久化等于白做。独立键与记录来源解耦，
//   无论记录从 D1 还是 KV 来都能命中。
//
// file_path 只是一个指针，不含任何权限信息：缓存它不会绕过任何访问控制，
// 公开请求的权限检查由 /file 入口负责。
const TG_PATH_KV_PREFIX = 'tgpath:';
const TG_PATH_KV_TTL_SECONDS = 7 * 24 * 3600;
const TG_PATH_EDGE_VERSION = 'v1';
const TG_PATH_EDGE_TTL_SECONDS = 45 * 60; // 45 分钟，匹配 Telegram file_path ~1 小时有效期，自然过期不留脏缓存
export const TG_CHUNK_PATH_CACHE_OPTS = Object.freeze({ useKv: false, useEdgeCache: true });
export const TG_CHUNK_STREAM_PATH_OPTS = Object.freeze({ useKv: false, useEdgeCache: false });

/**
 * 构造 Telegram 分片 file_path 的 Cloudflare Edge Cache API 缓存键。
 *
 * 为什么虚拟分片改用 caches.default 而不是 KV：
 *   2GB 虚拟分片文件含 114 个 chunk file_id。写 KV 每次冷下载就会吃掉 114 次 KV 写，
 *   1 小时后路径轮换还会额外触发 114 次 KV 删 + 114 次 KV 写（直接逼近免费版 1,000 次/天上限）。
 *   单片 Range 请求（plan.length === 1）使用 caches.default 免费共享（0 KV 写/删）；
 *   多片连续流（plan.length > 1）走 TG_CHUNK_STREAM_PATH_OPTS 跳过 caches.default，
 *   避免 Cache API 计入免费版 50 子请求上限导致大文件单连接中途断流。
 */
/** @internal 供测试使用 */
export function buildTgPathEdgeCacheKey(requestUrl, fileId) {
  if (!requestUrl || !fileId) return null;
  try {
    const url = new URL(requestUrl);
    url.search = '';
    url.pathname = `/__kvault-tgpath/${TG_PATH_EDGE_VERSION}/${encodeURIComponent(String(fileId))}`;
    return new Request(url.toString(), { method: 'GET' });
  } catch {
    return null;
  }
}

/** 写入 isolate 内存缓存（含 LRU 淘汰）。 */
function rememberTgFilePath(fileId, path, retryAfter = 0) {
  if (tgFilePathCache.size >= TG_FILE_PATH_MAX_ENTRIES) {
    // Map 保持插入顺序，第一个就是最旧的 —— 淘汰它以维持上限，
    // 避免长期运行的 isolate 被冷门文件 ID 撑爆。
    const oldest = tgFilePathCache.keys().next().value;
    if (oldest !== undefined) tgFilePathCache.delete(oldest);
  }
  tgFilePathCache.set(fileId, { path, expiresAt: Date.now() + (retryAfter ? retryAfter * 1000 : TG_FILE_PATH_TTL_MS) });
}

/** @internal 供测试模拟跨 isolate（清 L1 内存，保留 Edge Cache） */
export function clearTgFilePathMemoryCache() {
  tgFilePathCache.clear();
  prefetchAfter = 0;
}

/**
 * 丢弃某个 fileId 的缓存解析结果（isolate 内存 + 边缘缓存 / KV）。
 *
 * 触发时机：用该路径去取文件却失败了。此时多半是 Telegram 侧的路径轮换，
 * 而不是文件真的没了 —— 清掉后下一次访问会重新走一次 getFile。
 */
function scopedTelegramId(env,fileId) {
  return env?.COLLECT_TELEGRAM_READ_SCOPE?env.COLLECT_TELEGRAM_READ_SCOPE+':'+fileId:fileId;
}
export async function invalidateTelegramFilePath(env, fileId, context = null, options = null) {
  if (!fileId) return;
  tgFilePathCache.delete(scopedTelegramId(env,fileId));
  const useKv = options?.useKv !== false;
  const useEdgeCache = options?.useEdgeCache !== false;

  if (useEdgeCache && typeof caches !== 'undefined' && caches?.default) {
    const edgeKey = buildTgPathEdgeCacheKey(context?.request?.url, scopedTelegramId(env,fileId));
    if (edgeKey) {
      await caches.default.delete(edgeKey).catch(() => {});
    }
  }

  if (!useKv || !env?.img_url) return;
  try {
    await env.img_url.delete(`${TG_PATH_KV_PREFIX}${scopedTelegramId(env,fileId)}`);
  } catch {
    console.warn('Failed to invalidate Telegram path cache');
  }
}

function readMemoryPath(cacheId, context) {
  const cached = tgFilePathCache.get(cacheId);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      // A foreground or speculative chunk lookup may already have received
      // a Retry-After for this exact scoped ID. Never persist it to L2.
      if (!cached.path) return { ok: false, status: 429, upstreamStatus: 429,
        retryAfter: Math.max(1, Math.ceil((cached.expiresAt - Date.now()) / 1000)), error: 'Telegram getFile rate limited' };
      if (context) context.__kvTgPathSource = 'memory';
      return { ok: true, path: cached.path };
    }
    tgFilePathCache.delete(cacheId);
  }
  return null;
}

/**
 * 带结构化错误诊断的三级 file_path 解析：
 *   - 正常命中返回 `{ ok: true, path }`
 *   - 失败保留真实 HTTP 状态（429 + retryAfter / 503 subrequestLimit / Telegram 错误描述），
 *     避免把 429 频控或 50 子请求熔断全部吞成黑盒 502。
 */
export async function resolveTelegramFilePathDetailed(env, fileId, context = null, options = null) {
  if (!fileId) {
    return { ok: false, path: null, status: 400, retryAfter: 0, error: 'Missing Telegram file_id' };
  }

  // ---- L1：isolate 内存（零往返） ----
  const cacheId = scopedTelegramId(env, fileId);
  const cached = readMemoryPath(cacheId, context);
  // A late 404 from a concurrent reader must not evict an already refreshed path.
  const failedPath = options?.failedPath;
  if (cached && (!failedPath || cached.path !== failedPath)) return cached;

  const useKv = options?.useKv !== false;
  const useEdgeCache = !useKv && options?.useEdgeCache !== false;
  const edgeCache = useEdgeCache && typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const edgeKey = edgeCache ? buildTgPathEdgeCacheKey(context?.request?.url, cacheId) : null;
  const persistKv = useKv && Boolean(env?.img_url);
  const kvCacheKey = `${TG_PATH_KV_PREFIX}${cacheId}`;

  // L2: chunks use the PoP's Edge Cache, ordinary files use KV. Join a
  // running getFile directly, keeping the caller's own key/binding for fills.
  if (!failedPath && !tgFilePathInFlight.has(cacheId) && (edgeKey || persistKv)) {
    let stored;
    try {
      if (edgeKey) {
        const response = await edgeCache.match(edgeKey);
        if (response?.ok) stored = (await response.text()).trim();
      } else {
        stored = await env.img_url.get(kvCacheKey);
      }
    } catch (error) {
      if (isTelegramSubrequestLimit(error)) return telegramDownloadBudgetError(true);
      console.warn('Failed to read Telegram path cache');
    }
    // A HEAD or refresh may have finished while this request was reading
    // L2. Do not overwrite a newer path or a 429 cooldown with a late hit.
    const warmed = readMemoryPath(cacheId, context);
    if (warmed) return warmed;
    if (stored && !tgFilePathInFlight.has(cacheId)) {
      rememberTgFilePath(cacheId, stored);
      if (context) context.__kvTgPathSource = edgeKey ? 'edge-cache' : 'kv';
      return { ok: true, path: stored };
    }
  }

  // ---- L3：Bot API（唯一可能跨洋的一跳） ----
  const cacheRateLimit = Boolean(options?.prefetch || options?.cacheRateLimit);
  function startLookup(firstAttempt) {
    const prefetch = Boolean(options?.prefetch);
    const flight = { prefetch, cacheRateLimit };
    // Never re-read a just-deleted, eventually consistent KV/edge entry. The
    // flight owns eviction, overlaps it with getFile and orders fills after it.
    const eviction = failedPath && firstAttempt === 1
      ? invalidateTelegramFilePath(env, fileId, context, options) : null;
    flight.lookup = Promise.all([
      getTelegramFilePathDetailed(env, fileId, options?.budget, prefetch ? 1 : 3, firstAttempt),
      eviction,
    ]).then(([result]) => {
      // Publish before removing the flight so a late Range sees the result.
      if (result.ok) rememberTgFilePath(cacheId, result.path);
      else if (flight.cacheRateLimit && result.status === 429) rememberTgFilePath(cacheId, null, result.retryAfter);
      return result;
    }).finally(() => tgFilePathInFlight.delete(cacheId));
    tgFilePathInFlight.set(cacheId, flight);
    return flight;
  }

  let flight = tgFilePathInFlight.get(cacheId);
  if (!flight && options?.prefetch && prefetchAfter > Date.now()) {
    return { ok: false, status: 429, retryAfter: Math.max(1, Math.ceil((prefetchAfter - Date.now()) / 1000)),
      error: 'Telegram path prefetch paused' };
  }
  if (!flight) flight = startLookup(1);
  if (cacheRateLimit) flight.cacheRateLimit = true;
  let res = await flight.lookup;
  // A speculative flight gets one attempt. A Range that joined it still has
  // two retries on transient errors, shared with other foreground waiters.
  if (flight.prefetch && !options?.prefetch && !res.ok && res.phase !== 'budget' && !res.subrequestLimit &&
      (res.status === 408 || res.status >= 500)) {
    flight = tgFilePathInFlight.get(cacheId) || startLookup(2);
    if (cacheRateLimit) flight.cacheRateLimit = true;
    res = await flight.lookup;
  }
  if (!res?.ok || !res.path) {
    return res || { ok: false, path: null, status: 503, retryAfter: 2, error: 'Telegram getFile failed' };
  }

  if (context) context.__kvTgPathSource = 'api';

  // 回填 L2：单片虚拟分片写免费 Edge Cache（45min，0 KV 写）；普通单文件回填 KV
  if (edgeCache && edgeKey) {
    if (!flight.edgeWriters?.get(edgeCache)?.has(edgeKey.url)) {
      background(
        context,
        edgeCache
          .put(
            edgeKey,
            new Response(res.path, {
              status: 200,
              headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': `public, max-age=${TG_PATH_EDGE_TTL_SECONDS}`,
              },
            })
          )
          .catch(() => console.warn('Failed to persist Telegram path cache'))
      );
      // Only suppress duplicate fills of this exact URL in the same Cache.
      // The writer owns the I/O; other waiters never use its Cache promise.
      if (typeof context?.waitUntil === 'function') {
        const cachesWritten = flight.edgeWriters ??= new WeakMap();
        let urls = cachesWritten.get(edgeCache);
        if (!urls) cachesWritten.set(edgeCache, urls = new Set());
        urls.add(edgeKey.url);
      }
    }
  } else if (persistKv && !flight.kvWriters?.has(env.img_url)) {
    // The flight fixes the scoped key and resolved path. Only its first waitUntil-backed
    // writer per namespace does I/O; other requests never borrow its promise or binding.
    background(
      context,
      env.img_url
        .put(kvCacheKey, res.path, { expirationTtl: TG_PATH_KV_TTL_SECONDS })
        .catch(() => console.warn('Failed to persist Telegram path cache'))
    );
    if (typeof context?.waitUntil === 'function') {
      (flight.kvWriters ??= new WeakSet()).add(env.img_url);
    }
  }

  return { ok: true, path: res.path };
}

/**
 * 三级解析 file_id → file_path：
 *   - 普通单文件（默认 useKv: true）：isolate 内存 → KV → Bot API
 *   - 单片虚拟分片（useKv: false, useEdgeCache: true）：isolate 内存 → Edge Cache (45min) → Bot API
 *   - 多片连续流（useKv: false, useEdgeCache: false）：isolate 内存 → Bot API（最低子请求消耗）
 */
/** @internal 供测试使用 */
export async function getTelegramFilePathCached(env, fileId, context = null, options = null) {
  const res = await resolveTelegramFilePathDetailed(env, fileId, context, options);
  return res?.ok ? res.path : null;
}

async function getTelegramFilePathDetailed(env, fileId, budget, maxAttempts, firstAttempt) {
  const url = `${buildTelegramBotApiUrl(env, 'getFile')}?file_id=${encodeURIComponent(fileId)}`;
  const GET_FILE_TIMEOUT_MS = 15 * 1000;
  let lastStatus = 503;
  let lastRetryAfter = 0;
  let lastError = 'Telegram getFile failed';

  for (let attempt = firstAttempt; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, Math.min(800, 150 * (attempt - 1))));
    if (budget && !budget.take()) return telegramDownloadBudgetError();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    if (ctrl) {
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch {}
      }, GET_FILE_TIMEOUT_MS);
    }

    try {
      const response = await fetch(url, {
        method: 'GET',
        ...((budget || env.COLLECT_TELEGRAM_READ_SCOPE) ? { redirect: 'manual' } : {}),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok && data?.result?.file_path &&
          (!env.COLLECT_TELEGRAM_READ_SCOPE || /^[A-Za-z0-9_/-]+\.[A-Za-z0-9]+$/.test(data.result.file_path))) {
        return { ok: true, path: data.result.file_path };
      }

      const status = Number(response?.status || 0);
      lastStatus = status || 503;
      lastError = `Telegram getFile failed (HTTP ${lastStatus})`;

      if (status === 429) {
        const retrySec = parseTelegramDownloadRetryAfter(data?.parameters?.retry_after ?? response.headers.get('Retry-After'));
        prefetchAfter = Math.max(prefetchAfter, Date.now() + retrySec * 1000);
        lastRetryAfter = retrySec;
        return {
          ok: false,
          path: null,
          status: 429,
          upstreamStatus: 429,
          retryAfter: retrySec,
          error: `Telegram getFile rate limited (retry after ${retrySec}s)`,
        };
      }

      const isTransient = status === 408 || status >= 500;
      if (isTransient && attempt < maxAttempts) continue;

      return {
        ok: false,
        path: null,
        status: status >= 400 && status < 500 ? status : 503,
        upstreamStatus: status,
        retryAfter: status === 408 || status >= 500 ? 2 : 0,
        error: lastError,
      };
    } catch (error) {
      const msg = String(error?.message || error || '');
      if (/too many subrequests/i.test(msg)) {
        return {
          ok: false,
          path: null,
          status: 503,
          retryAfter: 2,
          subrequestLimit: true,
          error: 'Cloudflare Worker subrequest limit reached; use Range/chunked download',
        };
      }
      lastStatus = 503;
      lastError = error?.name === 'AbortError'
        ? 'Telegram getFile timed out'
        : 'Telegram getFile network error';
      if (attempt < maxAttempts) continue;
      return { ok: false, path: null, status: 503, retryAfter: 2, error: lastError };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  return {
    ok: false,
    path: null,
    status: lastStatus === 429 ? 429 : 503,
    retryAfter: lastStatus === 429 ? (lastRetryAfter || 5) : 2,
    error: lastError,
  };
}
