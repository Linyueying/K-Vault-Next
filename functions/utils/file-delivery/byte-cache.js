// @ts-check
// Public byte cache only. The route must validate the current record and share before lookup.
import { BYTE_CACHE_MAX_BYTES, BYTE_CACHE_TTL_SECONDS, buildByteCacheKey } from '../byte-cache.js';
import { parseByteLength } from '../download-length.js';
import { isNotModifiedSince, matchesIfRange, notModifiedResponse, parseETagList } from './conditions.js';
import { ensureBackground, requestFileId } from './context.js';

// ============================================================================
// 字节缓存（延迟优化 P0-3 + 并发内存安全 + HEAD / Range 边缘命中）
// ============================================================================
// isolate 级旁路缓存缓冲预算（16MB）与单飞去重表：
//   - 同一文件并发回源时只有 1 路做缓冲写入，避免 N 份副本同时把 128MB isolate 打爆；
//   - 单文件上限 8MB，预算只允许最多两路并发缓冲（落盘时 Blob 再复制一次，
//     峰值约 32MB），其余请求自动退化为纯透传。
const BYTE_CACHE_INFLIGHT_BUDGET = 16 * 1024 * 1024;
const inFlightByteCacheKeys = new Set();
let inflightByteCacheBytes = 0;

/**
 * 文件状态与访问权限确认后，从边缘缓存读取字节，避免再次回源。
 *
 * 支持：
 *   - 完整 GET 命中（<5ms PoP 本地吐字节）
 *   - HEAD 命中（复用 GET 缓存键，外层 stripBodyForHead 脱体，<5ms 0 回源）
 *   - Range 命中（当运行时的 Cache API 原生从 200 缓存切片返回 206 时直接命中；
 *     若携带 If-Range 且不匹配则直接返回完整 200；否则透传回源 Range）
 *
 * @returns {Promise<Response|null>} 命中返回可直接交付的响应，否则 null
 */
export async function tryByteCacheMatch(context) {
  const { request } = context;
  context.__kvByteCache = 'BYPASS';

  // 运行环境没有 Cache API（本地 node 测试、非 Worker 运行时）时静默跳过：
  // 打到这里的每一次都记一条 warn 只会把真正的异常淹掉。
  if (typeof caches === 'undefined' || !caches?.default) return null;
  const method = String(request.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (context.__kvBundleAccess || context.__kvSignedLink) return null;

  // Only complete objects fit in this cache. Even a small Range of a larger
  // Telegram file would pay for a guaranteed miss before resolving file_path.
  const metadata = context.__kvFileMetadata;
  if (metadata?.storageType === 'telegram' && Number(metadata.fileSize) > BYTE_CACHE_MAX_BYTES) return null;

  const baseKey = buildByteCacheKey(request.url, requestFileId(context), context.__kvFileMetadata?.contentVersion);
  const rangeHeader = method === 'GET' ? request.headers.get('Range') : null;

  try {
    if (rangeHeader) {
      const rangedReq = new Request(baseKey.url, {
        method: 'GET',
        headers: { Range: rangeHeader },
      });
      const cached = await caches.default.match(rangedReq);
      if (!cached) return null;

      const ifRange = request.headers.get('If-Range');
      const cachedEtag = cached.headers.get('ETag');
      const cachedLastMod = Date.parse(cached.headers.get('Last-Modified') || '') || 0;
      const ifRangeOk = matchesIfRange(ifRange, cachedEtag, cachedLastMod);

      if (cached.status === 206 && ifRangeOk) {
        context.__kvByteCache = 'HIT';
        return cached;
      }
      if (cached.status === 200 && !ifRangeOk) {
        context.__kvByteCache = 'HIT';
        return cached;
      }
      // Cache API 未原生切片（返回 200 但客户端要 206）→ 释放流并走回源 Range
      if (cached.body && typeof cached.body.cancel === 'function') {
        cached.body.cancel().catch(() => {});
      }
      return null;
    }

    const cached = await caches.default.match(baseKey);
    if (!cached) {
      context.__kvByteCache = method === 'GET' ? 'MISS' : 'BYPASS';
      return null;
    }
    context.__kvByteCache = 'HIT';
    return cached;
  } catch (error) {
    console.warn('byte cache match failed:', error?.message || error);
    return null;
  }
}

/**
 * 命中字节缓存后仍然支持条件请求（If-None-Match 与 If-Modified-Since）。
 *
 * @param {object} context
 * @param {Response} cached
 * @returns {Response} 命中条件请求时返回 304，否则原样返回
 */
export function conditionalFromByteCache(context, cached) {
  try {
    if (!cached || Number(cached.status) !== 200) return cached;
    const tag = cached.headers?.get('ETag');
    const lastModHeader = cached.headers?.get('Last-Modified');
    const lastModMs = lastModHeader ? Date.parse(lastModHeader) || 0 : 0;

    const rawIfNoneMatch = context?.request?.headers?.get('If-None-Match');
    if (rawIfNoneMatch) {
      if (tag) {
        const noneMatch = parseETagList(rawIfNoneMatch);
        if (noneMatch.has('*') || noneMatch.has(tag)) {
          if (cached.body && typeof cached.body.cancel === 'function') {
            cached.body.cancel().catch(() => {});
          }
          return notModifiedResponse(tag, lastModMs);
        }
      }
      return cached;
    }

    const rawIfModSince = context?.request?.headers?.get('If-Modified-Since');
    if (rawIfModSince && isNotModifiedSince(rawIfModSince, lastModMs)) {
      if (cached.body && typeof cached.body.cancel === 'function') {
        cached.body.cancel().catch(() => {});
      }
      return notModifiedResponse(tag, lastModMs);
    }
    return cached;
  } catch (error) {
    console.warn('conditional byte cache check failed:', error?.message || error);
    return cached;
  }
}

/**
 * 把响应接进边缘缓存，并返回**供客户端消费**的响应。
 *
 * 结合单流截获 + isolate 级单飞去重 + 并发字节预算 + cancel 及时释放，
 * 保证高并发大文件回源既不断流，也不会打爆 128MB Worker 内存上限。
 *
 * @param {object} context
 * @param {Response} response
 * @returns {Promise<Response>} 可能与入参相同，也可能是包了截获流的响应
 */
export async function storeByteCache(context, response) {
  const { request } = context;

  if (typeof caches === 'undefined' || !caches?.default) return response;
  if (context.__kvByteCache !== 'MISS') return response;   // 只有这次真的回源了才需要写
  if (!context.__kvPublicCacheable) return response;       // 闸门判定：必须公开不可变
  if (Number(response?.status) !== 200) return response;
  if (!response.body) return response;

  const declared = parseByteLength(response.headers.get('Content-Length'));
  if (declared !== null && declared > BYTE_CACHE_MAX_BYTES) return response;

  const cacheKey = buildByteCacheKey(request.url, requestFileId(context), context.__kvFileMetadata?.contentVersion);
  const cacheUrl = cacheKey.url;

  // 单飞去重：同 isolate 上已有同键在缓冲写缓存，后续并发请求直接透传不再重复占内存
  if (inFlightByteCacheKeys.has(cacheUrl)) return response;
  // 若已有其他大文件占用较多缓冲且当前声明体积会突破并发预算，直接透传保稳定
  if (
    inflightByteCacheBytes > 0 &&
    declared !== null &&
    declared > 0 &&
    inflightByteCacheBytes + declared > BYTE_CACHE_INFLIGHT_BUDGET
  ) {
    return response;
  }

  inFlightByteCacheKeys.add(cacheUrl);

  // 单流截获：变换里先 enqueue 再累积，客户端永远不等缓存。
  const chunks = [];
  let total = 0;
  let overflow = false;
  let released = false;

  const releaseAccounting = () => {
    if (released) return;
    released = true;
    inFlightByteCacheKeys.delete(cacheUrl);
    if (total > 0) {
      inflightByteCacheBytes = Math.max(0, inflightByteCacheBytes - total);
      total = 0;
    }
    chunks.length = 0;
  };

  // Workers implements the transformer cancellation hook beyond this DOM lib.
  const tap = new TransformStream(/** @type {Transformer<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> & {cancel():void}} */ ({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (overflow) return;
      const len = chunk.byteLength;
      const nextTotal = total + len;
      const otherInflight = inflightByteCacheBytes - total;
      const exceedsSoloCap = nextTotal > BYTE_CACHE_MAX_BYTES;
      const exceedsConcurrentCap = otherInflight > 0 && otherInflight + nextTotal > BYTE_CACHE_INFLIGHT_BUDGET;
      if (exceedsSoloCap || exceedsConcurrentCap || (declared !== null && nextTotal > declared)) {
        overflow = true;
        releaseAccounting();
        return;
      }
      total = nextTotal;
      inflightByteCacheBytes += len;
      chunks.push(chunk);
    },
    flush() {
      // A clean EOF does not guarantee the promised byte count. The wire
      // FixedLengthStream is downstream of this tap: publishing here would
      // otherwise turn an interrupted download into a successful, truncated cache hit.
      if (overflow || total <= 0 || (declared !== null && total !== declared)) {
        releaseAccounting();
        return;
      }
      const finalSize = total;
      let blob;
      try {
        blob = new Blob(chunks);
      } catch (error) {
        console.warn('byte cache blob build failed:', error?.message || error);
        releaseAccounting();
        return;
      }
      // 构造 Blob 后立即清空 chunks 引用并归还并发预算
      releaseAccounting();
      try {
        const headers = new Headers(response.headers);
        headers.delete('X-KVault-Download-Id');
        headers.set('Cache-Control', `public, max-age=${BYTE_CACHE_TTL_SECONDS}`);
        headers.set('Content-Length', String(finalSize));
        const job = caches.default
          .put(cacheKey, new Response(blob, { status: 200, headers }))
          .catch((error) => console.warn('byte cache put failed:', error?.message || error));
        if (typeof context.waitUntil === 'function') context.waitUntil(job);
        else ensureBackground(context).push(job);
      } catch (error) {
        console.warn('byte cache put failed:', error?.message || error);
      }
    },
    cancel() {
      // 客户端中途断开下载时立刻释放已累积的缓冲区
      overflow = true;
      releaseAccounting();
    },
  }));

  return new Response(response.body.pipeThrough(tap), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * 判定「这个文件能不能被当作不可变的公开资源缓存」，并把结论挂到 context。
 *
 * 读取与写入都用 isImmutablePublic 判定元数据是否允许公开缓存，并排除
 * 合集与签名直链。写入还要求完整 GET 和成功的 200 响应。
 *
 * 只做判定、**不改写响应**：给不给浏览器缓存由字节缓存命中时自带的
 * Cache-Control 决定，这里不再额外加一层短时缓存头（那会引入第二个
 * 残留窗口，却没有对应的清理路径）。
 */
/** @internal 供测试使用 */
export function markPublicCacheable(context, response) {
  try {
    if (!response || Number(response.status) !== 200) return;
    if (String(context?.request?.method || '').toUpperCase() !== 'GET') return;
    // 分段响应（206/Range）与带 Range 的请求不进：缓存键里没有 Range，
    // 不同区间的响应会互相污染。
    if (context.request.headers.get('Range')) return;
    // 合集成员文件受合集密码与配额保护；签名直链自带有效期 —— 都不缓存。
    if (context.__kvBundleAccess || context.__kvSignedLink) return;
    if (!isImmutablePublic(context.__kvFileMetadata)) return;

    context.__kvPublicCacheable = true;
  } catch (error) {
    console.warn('Failed to mark public cacheable:', error?.message || error);
  }
}

/**
 * 该文件是否可以安全地当作不可变公共资源缓存。
 *
 * 目录、收集用 Telegram 文件、设有有效期或密码的记录都不进字节缓存。
 */
export function isImmutablePublic(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.isFolder === true || metadata.collectTelegram) return false;
  if (Number(metadata.shareExpiresAt || 0) > 0) return false;
  if (metadata.sharePasswordHash) return false;
  return true;
}
