import { collectTelegramEnv } from '../utils/collect-telegram-storage.js';
import { getRuntimeConfig } from '../utils/runtime-config.js';
import { readTelegramManifest } from '../utils/telegram.js';
import { createS3Client } from '../utils/s3client.js';
import { parseByteLength, upstreamByteLength, withDownloadLength } from '../utils/download-length.js';
import { buildByteCacheKey, BYTE_CACHE_TTL_SECONDS, BYTE_CACHE_MAX_BYTES } from '../utils/byte-cache.js';
import { classifyR2Error, retryR2Op } from '../utils/r2-retry.js';
import { getDiscordFileUrl } from '../utils/discord.js';
import { getHuggingFaceFile } from '../utils/huggingface.js';
import { getWebDAVFile, headWebDAVFile } from '../utils/webdav.js';
import { getGitHubFile } from '../utils/github.js';
import {
  getRecordWithKey as findRecordWithKey,
  putRecordIndex,
  putKvFileMetadata,
} from '../utils/file-record.js';
import {
  buildTelegramBotApiUrl,
  buildTelegramFileUrl,
  parseSignedTelegramFileId,
  shouldWriteTelegramMetadata,
} from '../utils/telegram.js';
import {
  isBundleExpired,
  readBundle,
} from '../utils/share-bundle.js';
import { checkBundlePassword, checkFilePassword } from '../utils/public-share-password.js';

const MIME_TYPES = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogg: 'video/ogg',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  m4v: 'video/x-m4v',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  wma: 'audio/x-ms-wma',
  opus: 'audio/opus',
  oga: 'audio/ogg',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  xml: 'application/xml',
  md: 'text/markdown',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
};

/** Serve file data or its browser download page. */
export async function onRequest(context) {
  const startedAt = Date.now();

  const response = await handleRequest(context);
  if (context.__kvDownloadPage) {
    flushBackground(context);
    return response;
  }
  const headless = stripBodyForHead(context.request, response);
  const tagged = await applyEntityTag(context, headless);

  // 先判定「能不能缓存」再入缓存：storeByteCache 依赖这个标记，
  // 而它必须在同一请求内、拿到响应之后才能判（要算 status / Range）。
  if (!context.__kvTelegramPassthrough) markPublicCacheable(context, tagged);

  // 顺序不能反：storeByteCache 会把「累积字节」挂在响应流上并返回新的
  // 响应对象，disposition 必须基于**它返回的**那份改写 —— 否则两份响应
  // 会去读同一条流，后读的必然拿到空 body。
  const streamed = context.__kvTelegramPassthrough ? tagged : await storeByteCache(context, tagged);

  // 入缓存的是**未经 disposition 改写**的那份：键里不带 ?dl=1，
  // 预览与下载共用同一份字节，差异在交付前逐请求改写。
  const final = applyDownloadDisposition(context, streamed);
  flushBackground(context);

  return withDownloadLength(withTiming(context, isolateDownload(final), startedAt), {
    preserveBody: context.__kvTelegramPassthrough,
  });
}

const ACTIVE_DOWNLOAD_TYPE = /^(?:text\/(?:html|css|javascript|ecmascript|xml|xsl)|application\/(?:xhtml\+xml|javascript|ecmascript|xml|xslt\+xml)|image\/svg\+xml|multipart\/related)$/i;

function isolateDownload(response) {
  if (response.status !== 200 && response.status !== 206) return response;
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  const mime = (headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (mime === 'application/octet-stream' || ACTIVE_DOWNLOAD_TYPE.test(mime) || mime.endsWith('+xml')) {
    const disposition = headers.get('Content-Disposition');
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Disposition', disposition?.includes(';') ? 'attachment' + disposition.slice(disposition.indexOf(';')) : 'attachment');
    headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * 生成稳定的实体标签（延迟优化 P1-2）。
 *
 * 输入刻意只用「标识字节内容」的字段，不含当前时间这类每次都变的量 ——
 * 否则 ETag 永远无法命中，304 形同虚设。
 */
/** @internal 供测试使用 */
export async function entityTagFor(metadata, kvKey) {
  const seed = [
    String(kvKey || ''),
    String(metadata?.fileSize || ''),
    ...(metadata?.contentVersion ? [metadata.contentVersion] : []),
    // Legacy manifests can replace a later part without changing size, timestamps or the first file ID.
    ...(metadata?.telegramChunked && Array.isArray(metadata.telegramChunks)
      ? [JSON.stringify(metadata.telegramChunks.map(part => [part?.i, part?.fileId, part?.size]))] : []),
    String(metadata?.updatedAt || metadata?.uploadTime || metadata?.uploadedAt || ''),
    String(
      metadata?.telegramFileId ||
        metadata?.r2Key ||
        metadata?.s3Key ||
        metadata?.webdavPath ||
        metadata?.hfPath ||
        metadata?.githubPath ||
        ''
    ),
  ].join('|');
  return `"${(await sha256Hex(seed)).slice(0, 16)}"`;
}

/** 解析 If-None-Match：支持 `*`、多值与 `W/` 前缀。 */
/** @internal 供测试使用 */
export function parseETagList(raw) {
  const set = new Set();
  const value = String(raw || '').trim();
  if (!value) return set;
  for (const part of value.split(',')) {
    const token = part.trim();
    if (!token) continue;
    set.add(token);
    if (token.startsWith('W/')) set.add(token.slice(2));
  }
  return set;
}

/**
 * 推导文件的 Last-Modified 时间戳（毫秒）。
 * 优先取元数据更新时间/上传时间，其次取 R2 对象 uploaded 字段。
 */
function deriveLastModifiedMs(metadata = null, r2Object = null) {
  const raw =
    metadata?.updatedAt ??
    metadata?.uploadTime ??
    metadata?.uploadedAt ??
    metadata?.TimeStamp ??
    null;
  if (raw !== null && raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n > 1e11 ? n : n * 1000;
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const uploaded = r2Object?.uploaded;
  if (uploaded instanceof Date && Number.isFinite(uploaded.getTime())) {
    return uploaded.getTime();
  }
  if (uploaded) {
    const parsed = Date.parse(String(uploaded));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/**
 * RFC 9110 §13.1.5 If-Range 校验：
 * - 无 If-Range 头 → 允许 Range（返回 true）
 * - ETag 形态（以 `"` 开头）→ 强比较（弱 ETag `W/` 永不匹配 If-Range）
 * - HTTP-date 形态 → 比较秒级 Last-Modified
 */
/** @internal 供测试使用 */
export function matchesIfRange(ifRangeHeader, entityTag, lastModifiedMs = 0) {
  const raw = String(ifRangeHeader || '').trim();
  if (!raw) return true;
  if (raw.startsWith('W/')) return false;
  if (raw.startsWith('"')) {
    return Boolean(entityTag) && raw === String(entityTag).trim();
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || !Number.isFinite(lastModifiedMs) || lastModifiedMs <= 0) {
    return false;
  }
  return Math.floor(lastModifiedMs / 1000) <= Math.floor(parsed / 1000);
}

/** RFC 9110 §13.1.3 If-Modified-Since 校验（秒级精度）。 */
function isNotModifiedSince(ifModifiedSinceHeader, lastModifiedMs) {
  const raw = String(ifModifiedSinceHeader || '').trim();
  if (!raw || !Number.isFinite(lastModifiedMs) || lastModifiedMs <= 0) return false;
  const sinceMs = Date.parse(raw);
  if (!Number.isFinite(sinceMs)) return false;
  return Math.floor(lastModifiedMs / 1000) <= Math.floor(sinceMs / 1000);
}

/** 304 响应：只有标签与缓存语义，不带 body。 */
function notModifiedResponse(entityTag, lastModifiedMs = 0) {
  const headers = new Headers();
  addCorsHeaders(headers);
  if (entityTag) headers.set('ETag', entityTag);
  if (lastModifiedMs > 0) headers.set('Last-Modified', new Date(lastModifiedMs).toUTCString());
  headers.set('Cache-Control', 'no-cache');
  headers.set('Server-Timing', 'app;dur=0');
  return new Response(null, { status: 304, headers });
}

/** 给 200 / 206 响应补上 ETag 与 Last-Modified，让下一次请求可走 304 且 Range 续传可用 If-Range 校验一致性。 */
async function applyEntityTag(context, response) {
  const tag = context?.__kvEntityTag;
  const lastModMs = Number(context?.__kvLastModifiedMs || 0);
  if (!response) return response;
  const status = Number(response.status);
  if (status !== 200 && status !== 206) return response;

  const needEtag = Boolean(tag) && !response.headers.get('ETag');
  const needLastMod = lastModMs > 0 && !response.headers.get('Last-Modified');
  if (!needEtag && !needLastMod) return response;

  try {
    const headers = new Headers(response.headers);
    if (needEtag) headers.set('ETag', tag);
    if (needLastMod) headers.set('Last-Modified', new Date(lastModMs).toUTCString());
    return new Response(response.body, {
      status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    console.warn('Failed to attach ETag:', error?.message || error);
    return response;
  }
}

/**
 * 附加耗时与缓存命中观测头。
 *
 * `Server-Timing` 是标准头，浏览器 DevTools 直接可读；两个 X- 头用于
 * 判断这一次到底省下了哪一跳 —— 没有它们，线上就只能靠感觉判断优化是否生效。
 */
function withTiming(context, response, startedAt) {
  try {
    if (!response?.headers) return response;
    const headers = new Headers(response.headers);
    const timings = [`app;dur=${Date.now() - startedAt}`];
    if (context.__kvMetadataMs != null) timings.push(`metadata;dur=${context.__kvMetadataMs}`);
    if (context.__kvStorageMs != null) timings.push(`storage;dur=${context.__kvStorageMs}`);
    if (context.__kvTgPathMs != null) timings.push(`tgPath;dur=${context.__kvTgPathMs}`);
    if (context.__kvTgOpenMs != null) timings.push(`tgOpen;dur=${context.__kvTgOpenMs}`);
    headers.set('Server-Timing', timings.join(', '));
    if (context.__kvByteCache) headers.set('X-KVault-Byte-Cache', context.__kvByteCache);
    if (context.__kvTgPathSource) headers.set('X-KVault-TgPath', context.__kvTgPathSource);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    console.warn('Failed to attach timing headers:', error?.message || error);
    return response;
  }
}

/** 取请求的文件 ID（params.path 可能是数组）。 */
function requestFileId(context) {
  let fileId = context?.params?.path;
  if (Array.isArray(fileId)) fileId = fileId.join('/');
  return String(fileId || '');
}

/**
 * 后台任务收集器。
 *
 * Worker 在被回收前会等 waitUntil 的任务跑完 —— 记录缓存回填、字节缓存
 * 写入这类「丢了只是下次 miss、不影响正确性」的活挂在这里最合适：
 * 既不阻塞首字节，又不会因为 Worker 被提前回收而白白丢掉。
 */
function ensureBackground(context) {
  if (!Array.isArray(context.__kvBackground)) context.__kvBackground = [];
  return context.__kvBackground;
}

function flushBackground(context) {
  const jobs = context.__kvBackground;
  if (Array.isArray(jobs) && jobs.length && typeof context.waitUntil === 'function') {
    context.waitUntil(Promise.allSettled(jobs));
  }
}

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
async function tryByteCacheMatch(context) {
  const { request } = context;
  context.__kvByteCache = 'BYPASS';

  // 运行环境没有 Cache API（本地 node 测试、非 Worker 运行时）时静默跳过：
  // 打到这里的每一次都记一条 warn 只会把真正的异常淹掉。
  if (typeof caches === 'undefined' || !caches?.default) return null;
  const method = String(request.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (context.__kvBundleAccess || context.__kvSignedLink) return null;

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
function conditionalFromByteCache(context, cached) {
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
async function storeByteCache(context, response) {
  const { request } = context;

  if (typeof caches === 'undefined' || !caches?.default) return response;
  if (context.__kvByteCache !== 'MISS') return response;   // 只有这次真的回源了才需要写
  if (!context.__kvPublicCacheable) return response;       // 闸门判定：必须公开不可变
  if (Number(response?.status) !== 200) return response;
  if (!response.body) return response;

  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > BYTE_CACHE_MAX_BYTES) return response;

  const cacheKey = buildByteCacheKey(request.url, requestFileId(context), context.__kvFileMetadata?.contentVersion);
  const cacheUrl = cacheKey.url;

  // 单飞去重：同 isolate 上已有同键在缓冲写缓存，后续并发请求直接透传不再重复占内存
  if (inFlightByteCacheKeys.has(cacheUrl)) return response;
  // 若已有其他大文件占用较多缓冲且当前声明体积会突破并发预算，直接透传保稳定
  if (
    inflightByteCacheBytes > 0 &&
    Number.isFinite(declared) &&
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

  const tap = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (overflow) return;
      const len = chunk.byteLength;
      const nextTotal = total + len;
      const otherInflight = inflightByteCacheBytes - total;
      const exceedsSoloCap = nextTotal > BYTE_CACHE_MAX_BYTES;
      const exceedsConcurrentCap = otherInflight > 0 && otherInflight + nextTotal > BYTE_CACHE_INFLIGHT_BUDGET;
      if (exceedsSoloCap || exceedsConcurrentCap) {
        overflow = true;
        releaseAccounting();
        return;
      }
      total = nextTotal;
      inflightByteCacheBytes += len;
      chunks.push(chunk);
    },
    flush() {
      if (overflow || total <= 0) {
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
  });

  return new Response(response.body.pipeThrough(tap), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * 判定「这个文件能不能被当作不可变的公开资源缓存」，并把结论挂到 context。
 *
 * 这是整个下载链路里**唯一**决定「能不能缓存」的地方：字节缓存的
 * 存取两侧都读这个标记，所以同一份事实不会被判两遍而漂移。
 *
 * 两条排除规则（见 isImmutablePublic）：带密码 / 有有效期 / 有次数上限；
 * 另外合集成员与签名直链也在调用点被排除 —— 它们受各自的闸门保护，
 * 一旦进边缘缓存，闸门就绕过去了。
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
 * 两条排除规则，任一命中就禁缓存：
 *   · 有有效期（shareExpiresAt）
 *   · 有密码（sharePasswordHash）
 * 这三者都是「闸门」，而闸门一旦被边缘缓存跳过就形同虚设。
 */
function isImmutablePublic(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.isFolder === true || metadata.collectTelegram) return false;
  if (Number(metadata.shareExpiresAt || 0) > 0) return false;
  if (metadata.sharePasswordHash) return false;
  return true;
}

/**
 * HEAD 响应收敛：只保留状态行与响应头，不带 body。
 *
 * 每个存储分支都是照着 GET 写的（拉对象 / 拉上游），对 HEAD 也原样跑一遍。
 * 与其让分支各自判断 method，不如在最外层统一脱 body —— 顺带保证 workerd
 * 不再去 pull 那条流。
 *
 * 注意这只能省掉「边缘 → 客户端」这一段的开销；真正省掉上游读取的，是
 * R2 分支里改用 `head()` 的短路（见 handleR2File）。
 *
 * @param request - 原始请求。
 * @param response - 待收敛的响应。
 * @returns 无 body 的响应（非 HEAD 或本来就没 body 时原样返回）。
 */
function stripBodyForHead(request, response) {
  if (!response) return response;
  if (String(request?.method || '').toUpperCase() !== 'HEAD') return response;
  if (!response.body) return response;

  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function handleRequest(context) {
  const { request, env, params } = context;

  if (request.method === 'OPTIONS') return handleOptions();
  if (!['GET', 'HEAD'].includes(request.method)) return errorResponse('Method not allowed', 405);

  try {
    let fileId = params.path;
if (Array.isArray(fileId)) {
  fileId = fileId.join('/');
}
if (!fileId) {
  return errorResponse('Missing file id', 400);
}

  try {
      fileId = decodeURIComponent(fileId);
    } catch (e) {}

    if (/^(?:r2:)?__kvault_internal\//.test(fileId)) return errorResponse('File not found', 404);

    // background 收集器提前初始化：保证签名直链与普通路径都能通过 waitUntil 落地记录缓存回填。
    const background = ensureBackground(context);

    // 合集成员链接（`?b=<slug>`）先过合集这道闸门。放在最前面是因为合集
    // 自带密码与独立配额：过期/超次/密码不对时，没必要再去读文件元数据。
    const bundleAccess = await verifyBundleAccess(context);
    if (bundleAccess.response) return bundleAccess.response;
    // 合集成员文件：受合集自身的密码与配额保护，公共缓存必须让路
    if (bundleAccess?.slug) context.__kvBundleAccess = true;

    context.__kvByteCache = 'BYPASS';
    const previewDescription = request.method === 'HEAD' &&
      new URL(request.url).searchParams.get('preview') === '1' && !isExplicitDownload(request);
    const metadataStarted = Date.now();
    const signedTelegramMeta = await parseSignedTelegramFileId(fileId, env);
    if (signedTelegramMeta) {
      // 签名直链自带有效期，同样不进公共缓存
      context.__kvSignedLink = true;
      // Signed links must go through the same share controls as the regular
      // path. Previously this branch returned before any of them ran, so
      // expiry / password / download cap were all silently bypassed.
      const signedRecord = await getRecordWithKey(
        env,
        `${signedTelegramMeta.fileId}.${signedTelegramMeta.fileExtension || 'bin'}`,
        { fresh: true, strictIndex: true }
      );
      // getRecordWithKey 返回 { record, kvKey }，其中 record 才是
      // getWithMetadata 的 { value, metadata }。少一层 .record 会让
      // signedMetadata 恒为 null —— 分享闸门全部静默跳过。
      if (signedRecord?.trashedAt) return errorResponse('File not found', 404);
      const signedMetadata = signedRecord?.record?.metadata || null;
      context.__kvMetadataMs = Date.now() - metadataStarted;

      let signedShareAccess = null;
      if (signedMetadata) {
        signedShareAccess = await verifyShareAccess(context, signedMetadata, signedRecord.kvKey);
        if (signedShareAccess?.response) {
          return signedShareAccess.response;
        }
      }

      if (previewDescription) {
        const name = signedMetadata?.fileName || signedTelegramMeta.fileName ||
          `${signedTelegramMeta.fileId}.${signedTelegramMeta.fileExtension || 'bin'}`;
        return previewHeadResponse(context, name, signedMetadata?.fileSize ?? signedTelegramMeta.fileSize, signedMetadata, signedRecord?.kvKey);
      }
      const storageStarted = Date.now();
      const signedResponse = signedMetadata?.storageType === 'r2' && signedMetadata.r2Key
        ? await handleR2File(context, signedMetadata.r2Key, signedRecord.record)
        : await handleSignedTelegramFile(context, signedTelegramMeta, Boolean(signedMetadata));
      context.__kvStorageMs = Date.now() - storageStarted;


      return signedResponse;
    }

    // A cross-isolate cached record cannot authorize bytes after a D1 trash claim.
    const recordResult = await getRecordWithKey(env, fileId, {
      background, fresh: true, strictIndex: true,
    });
    context.__kvMetadataMs = Date.now() - metadataStarted;
    const record = recordResult?.record;
    const kvKey = recordResult?.kvKey || fileId;

    // 供外层判定「能否安全缓存」（见 markPublicCacheable）
    context.__kvFileMetadata = record?.metadata || null;

    if (recordResult?.trashedAt || (env.img_url && !record?.metadata)) {
      return errorResponse('File not found', 404);
    }

    if (record?.metadata?.collectTelegram && !collectTelegramEnv(env,record.metadata.collectTelegram)) return errorResponse('Telegram intake storage unavailable',503);

    const fullTelegramDownload = request.method === 'GET' && !request.headers.has('Range') &&
      record?.metadata?.telegramChunked === true &&
      record.metadata.telegramChunks?.length > TG_DOWNLOAD_MAX_CHUNKS &&
      inferStorageType(fileId, record.metadata) === 'telegram';
    const downloadPage = fullTelegramDownload && isBrowserFileNavigation(request);

    let shareAccess = null;
    if (record?.metadata) {
      shareAccess = await verifyShareAccess(context, record.metadata, kvKey);
      if (shareAccess?.response) {
        return shareAccess.response;
      }
    }

    // An already-open page may predate an operator rollback. Check only the
    // live session's authenticated HEAD, never the GETs of a running download.
    if (request.method === 'HEAD' && record?.metadata?.telegramChunked === true &&
        new URL(request.url).searchParams.get('downloadMode') === 'tg-live' &&
        !(await telegramLiveEnabled(env))) {
      return errorResponse('Experimental streaming download is disabled', 409, {
        'X-KVault-Download-Error': 'live-disabled',
      });
    }

    if (downloadPage) {
      try {
        const { totalSize } = readTelegramManifest(record.metadata);
        const response = telegramDownloadPage(record.metadata.fileName || 'download', totalSize, {
          telegramLiveEnabled: await telegramLiveEnabled(env),
        });
        context.__kvDownloadPage = true;
        return response;
      } catch {
        // Let the normal Telegram handler report a malformed manifest.
      }
    }

    if (previewDescription && record?.metadata) {
      const name = record.metadata.fileName || fileId;
      const description = await previewHeadResponse(context, name, record.metadata.fileSize, record.metadata, kvKey);
      // Only advertise the external viewer for the same credential-free URL Microsoft can fetch.
      const url = new URL(request.url);
      if (url.protocol === 'https:' && url.search === '?preview=1&office=1' &&
          isImmutablePublic(record.metadata) && !context.__kvBundleAccess &&
          /\.(docx?|xlsx?|pptx?)$/i.test(name) && (await getRuntimeConfig(env, 'office')).enabled === true) {
        description.headers.set('X-KVault-Office-Online', '1');
      }
      return description;
    }

    // Telegram segments have their own origin path. A byte-cache lookup adds work and
    // cached GETs from older versions may omit the chunk boundaries required on HEAD.
    const telegramChunkRequest = record?.metadata?.telegramChunked === true &&
      (request.method === 'HEAD' || request.headers.has('Range'));
    if (!fullTelegramDownload && !telegramChunkRequest && isImmutablePublic(record?.metadata) && !context.__kvBundleAccess) {
      const cached = await tryByteCacheMatch(context);
      if (cached) {
        const response = conditionalFromByteCache(context, cached);
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', 'no-cache, max-age=0');
        headers.set('CDN-Cache-Control', 'no-store');
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
    }

    // ---- 条件请求：ETag / If-Modified-Since 命中就不必再打扰上游 ----
    // 浏览器或下载器重复请求同一文件时，这一条能省掉整条链路，直接返回 304。
    const requestMethod = String(request.method || '').toUpperCase();
    if (record?.metadata && (requestMethod === 'GET' || requestMethod === 'HEAD')) {
      const entityTag = await entityTagFor(record.metadata, kvKey);
      const lastModifiedMs = deriveLastModifiedMs(record.metadata);
      context.__kvEntityTag = entityTag;
      if (lastModifiedMs > 0) context.__kvLastModifiedMs = lastModifiedMs;

      const rawIfNoneMatch = request.headers.get('If-None-Match');
      if (rawIfNoneMatch) {
        const noneMatch = parseETagList(rawIfNoneMatch);
        if (noneMatch.has('*') || noneMatch.has(entityTag)) {
          return notModifiedResponse(entityTag, lastModifiedMs);
        }
      } else if (!request.headers.get('Range')) {
        const rawIfModSince = request.headers.get('If-Modified-Since');
        if (rawIfModSince && isNotModifiedSince(rawIfModSince, lastModifiedMs)) {
          return notModifiedResponse(entityTag, lastModifiedMs);
        }
      }
    }

    const storageStarted = Date.now();
    const storageType = inferStorageType(fileId, record?.metadata || {});
    let response;
    if (storageType === 'r2') {
      const r2Key = record?.metadata?.r2Key || String(fileId).replace(/^r2:/, '');
      response = await handleR2File(context, r2Key, record);
    } else if (storageType === 's3') {
      response = await handleS3File(context, fileId, record);
    } else if (storageType === 'discord') {
      response = await handleDiscordFile(context, fileId, record);
    } else if (storageType === 'huggingface') {
      response = await handleHFFile(context, fileId, record);
    } else if (storageType === 'webdav') {
      response = await handleWebDAVFile(context, fileId, record);
    } else if (storageType === 'github') {
      response = await handleGitHubFile(context, fileId, record);
    } else {
      response = await handleTelegramFile(context, fileId, record);
    }

    context.__kvStorageMs = Date.now() - storageStarted;

    return response;
  } catch (error) {
    if (isTelegramSubrequestLimit(error)) {
      console.warn('File route subrequest limit reached', { ray: readDownloadRay(request) });
      return errorResponse('Worker request budget exhausted', 503, { 'Retry-After': '2' });
    }
    console.error('File route failed', { ray: readDownloadRay(request) });
    return errorResponse('File proxy error', 502);
  }
}

function inferStorageType(name, metadata = {}) {
  const explicit = metadata.storageType || metadata.storage;
  if (explicit) return String(explicit).toLowerCase();

  const keyName = String(name || '');
  if (keyName.startsWith('r2:')) return 'r2';
  if (keyName.startsWith('s3:')) return 's3';
  if (keyName.startsWith('discord:')) return 'discord';
  if (keyName.startsWith('hf:')) return 'huggingface';
  if (keyName.startsWith('webdav:')) return 'webdav';
  if (keyName.startsWith('github:')) return 'github';
  return 'telegram';
}

function getMimeType(fileName = '') {
  const ext = String(fileName).split('.').pop()?.toLowerCase() || '';
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function addCorsHeaders(headers) {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin, If-None-Match, If-Modified-Since, If-Range');
  headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, ETag, Last-Modified, X-KVault-Byte-Cache, X-KVault-Storage, X-KVault-Chunk-Size, X-KVault-Chunk-Lengths, X-KVault-Download-Id, X-KVault-Max-Chunk-Span, X-KVault-Max-Range-End, X-KVault-Download-Error, Retry-After');
  headers.set('CDN-Cache-Control', 'no-store');
  return headers;
}

function addResponseHeaders(headers, fileName, mimeType, upstream = null, fullSize = null) {
  addCorsHeaders(headers);
  headers.set('Content-Type', mimeType || 'application/octet-stream');
  headers.set('Cache-Control', 'no-store, max-age=0');
  headers.set('Accept-Ranges', 'bytes');

  if (fileName) {
    const encoded = encodeURIComponent(fileName);
    headers.set('Content-Disposition', `inline; filename="${encoded}"; filename*=UTF-8''${encoded}`);
  }

  if (upstream) {
    const length = upstreamByteLength(upstream, fullSize);
    const contentRange = upstream.headers.get('Content-Range');
    if (length !== null) headers.set('Content-Length', String(length));
    if (contentRange) headers.set('Content-Range', contentRange);
  }
}

function handleOptions() {
  const headers = new Headers();
  addCorsHeaders(headers);
  headers.set('Access-Control-Max-Age', '86400');
  return new Response(null, { status: 204, headers });
}

const DOWNLOAD_NAVIGATION_VARY = 'Accept, Sec-Fetch-Dest, User-Agent, Sec-Fetch-Mode, X-Requested-With, Origin';

function preventDownloadPageCaching(headers) {
  headers.set('Cache-Control', 'no-store');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  headers.set('Vary', DOWNLOAD_NAVIGATION_VARY);
}

function errorResponse(message, status = 500, extraHeaders = null) {
  const headers = new Headers();
  addCorsHeaders(headers);
  headers.set('Cache-Control', 'no-store, max-age=0');
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) headers.set(k, String(v));
    }
  }
  if (status === 422) preventDownloadPageCaching(headers);
  return new Response(message, { status, headers });
}

/** 请求是否为 HEAD（只问元数据、不要字节）。 */
function isHeadRequest(request) {
  return String(request?.method || '').toUpperCase() === 'HEAD';
}

/**
 * 构造只有响应头、没有 body 的 HEAD 响应。
 *
 * 外层 stripBodyForHead 已经能脱掉 body，但那是**下载之后**再丢掉：
 * 上游的字节已经跨网络走了一趟。真正的省法是在存储分支里就不要发起
 * 下载 —— 本函数是那些分支的统一收口。
 */
function headOnlyResponse(fileName, mimeType, contentLength) {
  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType);
  const length = parseByteLength(contentLength);
  if (length !== null) headers.set('Content-Length', String(length));
  return new Response(null, { status: 200, headers });
}

async function previewHeadResponse(context, name, size, metadata, key) {
  const response = headOnlyResponse(name, getMimeType(name), size);
  response.headers.set('Cache-Control', 'private, no-store');
  // A description is not a storage probe. Range support is learned from actual byte responses.
  response.headers.delete('Accept-Ranges');
  if (metadata) {
    response.headers.set('ETag', await entityTagFor(metadata, key || requestFileId(context)));
  }
  return response;
}

async function getRecordWithKey(env, fileId, options = {}) {
  // 统一走 utils/file-record.js：带前缀 ID 行为不变，裸 ID 走索引加速；
  // 透传 options.background，确保 L2 记录缓存回填挂入 context.waitUntil 不被提前回收。
  return findRecordWithKey(env, fileId, { ...options, fresh: true, strictIndex: true });
}

function getSharePassword(request) {
  const url = new URL(request.url);
  return String(
    url.searchParams.get('password')
    || request.headers.get('X-File-Password')
    || request.headers.get('X-Share-Password')
    || ''
  );
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function passwordCooldownResponse(retryAfter) {
  return errorResponse('Too many password attempts. Please try again later.', 429, { 'Retry-After': retryAfter });
}

async function verifyShareAccess(context, metadata, kvKey) {
  const expiresAt = Number(metadata.shareExpiresAt || 0);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && Date.now() > expiresAt) {
    return { response: errorResponse('File link has expired', 410) };
  }


  if (metadata.sharePasswordHash) {
    const { request } = context;
    const { state, retryAfter } = await checkFilePassword(request, kvKey, metadata, getSharePassword(request));
    if (state === 'missing') {
      return { response: errorResponse('File password required', 401) };
    }
    if (state === 'invalid') {
      return { response: errorResponse('File password invalid', 403) };
    }
    if (state === 'locked') return { response: passwordCooldownResponse(retryAfter) };
  }

  return { response: null };
}

async function verifyBundleAccess(context) {
  const { request } = context;
  const slug = (new URL(request.url).searchParams.get('b') || '').trim().toLowerCase();
  if (!slug) return { response: null, slug: '' };

  const bundle = await readBundle(context.env, slug);
  if (!bundle) return { response: errorResponse('Bundle not found', 404), slug };

  if (isBundleExpired(bundle)) {
    return { response: errorResponse('Bundle link has expired', 410), slug };
  }

  const { state, retryAfter } = await checkBundlePassword(request, bundle, getSharePassword(request));
  if (state === 'missing') {
    return { response: errorResponse('Bundle password required', 401), slug };
  }
  if (state === 'invalid') {
    return { response: errorResponse('Bundle password invalid', 403), slug };
  }
  if (state === 'locked') {
    return { response: passwordCooldownResponse(retryAfter), slug };
  }

  return { response: null, slug };
}

/** 请求是否显式要求下载（`?dl=1`）。 */
function isExplicitDownload(request) {
  try {
    return new URL(request.url).searchParams.get('dl') === '1';
  } catch {
    return false;
  }
}

/**
 * 显式下载时把 `Content-Disposition` 从 `inline` 改成 `attachment`。
 *
 * `addResponseHeaders()` 里恒定写 `inline`（那是 7 个存储分支共用的），
 * 分享页的下载按钮需要浏览器直接保存文件而不是内联打开，因此在最外层
 * 统一改写响应头，避免动 7 处调用点。
 *
 * 两个必须小心的点：
 *   1. **只在 `!response.bodyUsed` 时重建响应**。body 已被消费时再构造
 *      `new Response(oldResponse.body)` 会抛错。
 *   2. **跳过重定向响应**。302 的 `Content-Disposition` 没有意义，
 *      而且 `Response.redirect()` 的响应是 immutable 的，改头会抛
 *      `TypeError: immutable`。
 *
 * @param context - Pages 请求上下文。
 * @param response - 内层处理函数返回的响应。
 * @returns 改写后的响应（无需改写时原样返回）。
 */
function applyDownloadDisposition(context, response) {
  try {
    if (!response || !isExplicitDownload(context?.request)) return response;

    // 重定向 / 无内容 / 错误响应无需（也不能）改写
    if (response.status < 200 || response.status >= 300) return response;
    if (response.status === 204 || response.status === 304) return response;
    // 空 body（如 204/HEAD）无需改写
    if (!response.body || response.bodyUsed) return response;

    const headers = new Headers(response.headers);
    const fileName = extractFileNameFromDisposition(headers.get('Content-Disposition'));
    if (fileName) {
      const encoded = encodeURIComponent(fileName);
      // 同时给 `filename` 与 `filename*`：前者兼容老浏览器，后者保证
      // 中文文件名在各浏览器下不乱码。与 addResponseHeaders 的写法一致。
      headers.set('Content-Disposition', `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    // 头改写属于锦上添花：失败时退回原响应，不要让下载整个挂掉
    console.warn('Failed to apply download disposition:', error?.message || error);
    return response;
  }
}

/**
 * 从已有的 `Content-Disposition` 里抠出文件名。
 * 优先读 RFC 5987 的 `filename*`（UTF-8 编码），退回 `filename`。
 * @param header - 原响应头值。
 * @returns 解码后的文件名，取不到时为空串。
 */
function extractFileNameFromDisposition(header) {
  const value = String(header || '');
  if (!value) return '';

  const starMatch = value.match(/filename\*=UTF-8''([^;]+)/i);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim());
    } catch {
      /* 落到下面的 filename */
    }
  }

  const plainMatch = value.match(/filename="([^"]*)"/i) || value.match(/filename=([^;]+)/i);
  if (plainMatch) {
    const raw = plainMatch[1].trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return '';
}

export async function handleTelegramFile(context, fileId, record = null) {
  const {request}=context;
  const metadata=record?.metadata||{};
  const env=metadata.collectTelegram?collectTelegramEnv(context.env,metadata.collectTelegram):context.env;
  if(!env)return errorResponse('Telegram intake storage unavailable',503);
  const fileName = metadata.fileName || fileId;
  const mimeType = metadata.collectTelegram?'application/octet-stream':getMimeType(fileName);

  // Telegram 虚拟分片对象：流式拼接 + 跨分片原生 Range
  if (metadata.telegramChunked === true) {
    return handleChunkedTelegramFile(context, fileId, record, env);
  }

  // 优先用 metadata 里记录的 file_id，其次才回退到「kvKey 第一段即 file_id」
  // 的历史约定。
  //
  // 为什么需要这个回退顺序：`split('.')[0]` 只在「kvKey 恰好是 `<fileId>.<ext>`
  // 且文件名不含 `/`」时成立 —— 那是网页上传的形态。WebDAV 服务端的 kvKey 是
  // DAV 路径（如 `rikkahub_backups/a.json`），沿用旧写法会推导出
  // `rikkahub_backups/a`，拿去调 getFile 必然失败并返回 500。
  //
  // 既有记录不受影响：网页上传的 metadata.telegramFileId 与旧推导结果一致，
  // 两条路径得到同一个值（upload.js / upload-from-url.js / webhook.js /
  // chunked-upload / v1/import.js 均会写入该字段）。
  const telegramFileId =
    metadata.telegramFileId || String(fileId).split('.')[0];

  return serveTelegramFile(context, env, telegramFileId, fileName, mimeType);
}

// 每次请求只碰一个分片：单片、整片时直接透传上游响应体（零拷贝），
// 从根本上不进入多片 JS 搬运路径，也就不会在响应头发出后因流内错误变成
// 断流 / 502。跨片下载由下载页按 18MB 逐片发 Range 完成。
const TG_DOWNLOAD_MAX_CHUNKS = 1;
const TG_DOWNLOAD_MAX_ORIGIN_PER_MULTI_CHUNK = 6;
const TG_DOWNLOAD_MAX_ORIGIN_PER_SINGLE_CHUNK = 8;

function isBrowserFileNavigation(request) {
  const { headers } = request;
  const mode = headers.get('Sec-Fetch-Mode')?.toLowerCase();
  const destination = headers.get('Sec-Fetch-Dest')?.toLowerCase();
  if (headers.get('X-Requested-With')?.toLowerCase() === 'xmlhttprequest' ||
      (destination === 'empty' && (mode === 'cors' || mode === 'same-origin'))) {
    return false;
  }

  const agent = headers.get('User-Agent') || '';
  if (!agent.trim() ||
      /\b(?:curl|wget|aria2|IDM|FDM|Thunder|Internet Download Manager|HTTPie|PostmanRuntime|python-requests|libwww-perl|okhttp|Go-http-client|Node|node-fetch|undici|axios)\b/i.test(agent)) {
    return false;
  }

  const acceptedTypes = (headers.get('Accept') || '').toLowerCase().split(',')
    .map(entry => entry.split(';', 1)[0].trim())
    .filter(Boolean);
  if (acceptedTypes.length && acceptedTypes.every(type =>
    type === 'application/json' || type === 'application/octet-stream')) {
    return false;
  }

  return /\b(?:Via|Mozilla|AppleWebKit|Gecko|CriOS|FxiOS|Chrome|Chromium|Safari|Firefox|EdgA?|SamsungBrowser)\b/i.test(agent);
}

async function telegramLiveEnabled(env) {
  try { return (await getRuntimeConfig(env, 'download')).telegramLiveEnabled === true; }
  catch { return false; } // A settings outage must leave the existing download available.
}

export function telegramDownloadPage(fileName, totalSize, { adminReview = false, telegramLiveEnabled = false } = {}) {
  // The collect review handler does not supply the /file route's strong validators.
  const offerLive = telegramLiveEnabled === true && !adminReview;
  const name = String(fileName).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  const extension = /\.([a-z0-9]{1,12})$/i.exec(String(fileName))?.[1].toLowerCase() || '';
  const mediaType = getMimeType(fileName).split('/', 1)[0];
  const fileKind = ['audio', 'video', 'image'].includes(mediaType) ? mediaType
    : /^(?:zip|rar|7z|tar|gz|bz2|xz|tgz)$/.test(extension) ? 'archive'
    : /^(?:pdf|docx?|xlsx?|pptx?|odt|ods|txt|md|csv|epub)$/.test(extension) ? 'document' : 'file';
  const fileIcons = {
    audio: '<path d="M10 17V9l6-1v7m-6 2c0 .8-.7 1.5-1.7 1.5S7 18 7 17.4s.7-1.4 1.7-1.4H10Zm6-2c0 .8-.7 1.5-1.7 1.5s-1.3-.5-1.3-1.1.7-1.4 1.7-1.4H16Z"/>',
    video: '<path d="m10 10 5 3-5 3z"/>',
    image: '<path d="m7 17 3-3 2 2 2-2 3 3"/><circle cx="13" cy="10" r="1"/>',
    archive: '<path d="M12 4h2m-4 3h2m0 3h2m-4 3h2v5H9v-3z"/>',
    document: '<path d="M8 11h8M8 14h8m-8 3h5"/>',
    file: '<path d="M8 15h8"/>',
  };
  const size = totalSize >= 1024 * 1024
    ? `${(totalSize / (1024 * 1024)).toFixed(1)} MB`
    : totalSize >= 1024 ? `${(totalSize / 1024).toFixed(1)} KB` : `${totalSize} B`;
  const html = `<!doctype html>
<html lang="zh-CN" data-product-corners data-own-theme-toggle>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>下载 · ${name} · K-Vault</title>
<link rel="icon" href="/assets/img/favicon.ico">
<link rel="stylesheet" href="/assets/css/design-system.css">
<link rel="stylesheet" href="/assets/css/theme.css">
<link rel="stylesheet" href="/assets/css/transfer-console.css">
<link rel="stylesheet" href="/assets/css/direct-download.css">
<script src="/assets/js/theme.js"></script>
<script defer src="/assets/js/app-core.js"></script>
${adminReview ? '<script defer src="/assets/js/transfer-center.js"></script>' : ''}
${offerLive ? '<script defer src="/assets/js/telegram-live-session.js"></script>' : ''}
<script defer src="/assets/js/download-engine.js"></script>
<script defer src="/assets/js/direct-download.js"></script>
<script type="module" src="/assets/js/product-corner-path.js"></script>
</head>
<body>
<main class="card download-card" data-direct-download data-file-size="${totalSize}"${adminReview ? ' data-admin-review="authenticated"' : ''}>
  <div class="download-topline">
    <p class="download-brand"><span aria-hidden="true">K</span> K-Vault</p>
    <span class="download-kicker">文件下载</span>
  </div>
  <header class="kv-transfer-card download-file">
    <div class="kv-transfer-card__icon download-file-icon" data-kind="${fileKind}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7"/>
        ${fileIcons[fileKind]}
      </svg>
    </div>
    <div class="kv-transfer-card__body">
      <h1 class="kv-transfer-card__name" id="file-name">${name}</h1>
      <div class="kv-transfer-card__meta">
        <span>${size}</span>
        <span>${extension ? extension.toUpperCase() : '文件'}</span>
      </div>
    </div>
  </header>

  <div class="kv-transfer-card kv-transfer-card--stack download-meter">
    <div class="download-meter-heading">
      <p class="kv-transfer-card__name" id="download-status" role="status">等待下载</p>
      <span class="kv-transfer-card__status kv-transfer-card__status--info" id="download-percent" aria-hidden="true">0%</span>
    </div>
    <progress class="download-visually-hidden" id="download-progress" max="${totalSize}" value="0" aria-label="下载进度"></progress>
    <div class="progress kv-transfer-progress" aria-hidden="true"><div class="progress__val" id="download-fill"></div></div>
    <div class="kv-transfer-card__meta download-meter-footer">
      <p id="download-bytes">0 B / ${size}</p>
      <p id="download-detail"></p>
    </div>
    ${offerLive ? '<p class="kv-transfer-card__meta" id="download-live-counts" hidden></p>' : ''}
  </div>

  <div class="download-feedback" id="download-feedback" hidden>
    <svg class="download-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <g data-symbol="success"><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/></g>
      <g data-symbol="notice"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></g>
      <g data-symbol="error"><circle cx="12" cy="12" r="9"/><path d="M12 8v5m0 3h.01"/></g>
    </svg>
    <div class="download-feedback-copy">
      <strong id="download-feedback-title"></strong>
      <p id="download-feedback-message"></p>
      <p id="download-reference" hidden>下载编号 <code id="download-reference-id"></code></p>
      <button class="btn btn--sm download-copy" id="download-copy" type="button" hidden>复制链接</button>
      <p id="download-copy-status" role="status"></p>
    </div>
  </div>

  <div class="kv-transfer-card__actions download-actions">
    <button class="btn btn--primary" id="download-start" type="button" disabled>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
      </svg>
      <span id="download-start-label">开始下载</span>
    </button>
    <button class="btn" id="download-browser-save" type="button" hidden disabled>由浏览器保存</button>
    ${offerLive ? '<button class="btn" id="download-live" type="button" aria-describedby="download-live-note" hidden disabled>流式下载（实验）</button>' : ''}
    <button class="btn btn--primary" id="download-pause" type="button"
      aria-describedby="download-session-note" hidden disabled>
      <svg class="download-pause-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
        <path d="M9 5v14m6-14v14"/>
      </svg>
      <svg class="download-resume-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 5 11 7-11 7z"/>
      </svg>
      <span id="download-pause-label">暂停</span>
    </button>
    <button class="btn" id="download-cancel" aria-describedby="download-session-note"
      type="button" hidden disabled>取消下载</button>
  </div>
  ${offerLive ? '<p class="download-session-note" id="download-live-note" hidden>流式下载不需要暂存整份文件。下载期间请保持此页面打开，最终保存结果以浏览器下载列表为准。</p>' : ''}
  <p class="download-session-note" id="download-session-note">可在本页暂停、继续。取消、刷新或关闭此页后，需重新下载。</p>
  <noscript><p class="download-session-note">请启用 JavaScript 以分段下载此文件。</p></noscript>
</main>
</body>
</html>`;
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  preventDownloadPageCaching(headers);
  return new Response(html, { headers });
}

function readDownloadRay(request) {
  const ray = request.headers.get('CF-Ray') || '';
  return /^[0-9a-f]{16}-[A-Z]{3}$/.test(ray) ? ray : null;
}

function isTelegramSubrequestLimit(error) {
  return /too many subrequests/i.test(String(error?.message || error || ''));
}

function telegramDownloadBudgetError(subrequestLimit = false) {
  return {
    ok: false, status: 503, retryAfter: 2, subrequestLimit, phase: 'budget',
    error: subrequestLimit ? 'Cloudflare Worker subrequest limit reached; use Range download'
      : 'Telegram chunk request budget exhausted',
  };
}

function parseTelegramDownloadRetryAfter(value) {
  const seconds = Number(value);
  if (seconds > 0 && Number.isFinite(seconds)) return Math.ceil(seconds);
  const date = typeof value === 'string' && /[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil((date - Date.now()) / 1000)) : 3;
}

/**
 * 通用超时保护。流读取与 `reader.cancel()` 都没有 AbortSignal 参数，超时后
 * 迟到的结果仍需要善后（例如取消未消费的 body），因此保留 `onLate` 回调。
 */
async function withTimeout(promise, ms, onLate) {
  let timer;
  let expired = false;
  try {
    return await Promise.race([
      promise.then((value) => {
        if (expired) onLate?.(value);
        return value;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error('operation timeout'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 打开单个 Telegram 分片的指定字节切片，支持 file_path 刷新、临时故障退避、429 透传与本地精准切片。
 *
 * 官方端点使用完整分片 GET。本地代理可选精确 Range。
 */
async function openTelegramChunkSlice(
  env,
  context,
  item,
  resumeOffset = 0,
  options,
  budget
) {
  const reqStart = item.sliceStart + resumeOffset;
  const reqEnd = item.sliceEnd;
  const needBytes = item.sliceLen - resumeOffset;
  if (needBytes <= 0) {
    return { ok: false, status: 500, error: 'Invalid chunk slice range' };
  }

  const multiChunk = options.multiChunk;
  const pathCacheOpts = {
    ...(multiChunk ? TG_CHUNK_STREAM_PATH_OPTS : TG_CHUNK_PATH_CACHE_OPTS),
    budget,
  };

  const pathStarted = Date.now();
  const resolved = await resolveTelegramFilePathDetailed(env, item.fileId, context, pathCacheOpts);
  context.__kvTgPathMs = Date.now() - pathStarted;
  if (!resolved.ok) return { ...resolved, phase: 'getFile' };
  let filePath = resolved.path;

  const openStarted = Date.now();
  const HEADER_TIMEOUT_MS = 25 * 1000;
  let useRange = !budget.rangeUnsupported && env.TG_FILE_RANGE === '1' &&
    (reqStart > 0 || needBytes < item.chunkSize);
  const doFetch = async (targetPath) => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    if (ctrl) {
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch {}
      }, HEADER_TIMEOUT_MS);
    }
    try {
      const resp = await fetch(buildTelegramFileUrl(env, targetPath), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity', ...(useRange ? { Range: `bytes=${reqStart}-${reqEnd}` } : {}) },
        cf: { cacheTtl: 0, cacheEverything: false },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (timer !== null) clearTimeout(timer);
      return resp;
    } catch (err) {
      if (timer !== null) clearTimeout(timer);
      throw err;
    }
  };

  let resp;
  let upstreamStart = 0;
  let upstreamEnd = item.chunkSize - 1;
  let transientFailures = 0;
  const maxTransientFailures = multiChunk ? 2 : 3;
  const failed = (status, upstreamStatus, detail, retryAfter = 0) => ({
    ok: false, status, upstreamStatus, retryAfter, phase: 'open',
    error: `Telegram chunk ${item.chunkIndex}: ${detail}`,
  });

  while (true) {
    if (!budget.take()) return telegramDownloadBudgetError();
    let detail = 'upstream connection failed';
    try {
      resp = await doFetch(filePath);
    } catch (error) {
      if (isTelegramSubrequestLimit(error)) return telegramDownloadBudgetError(true);
      if (error?.name === 'AbortError') detail = 'upstream header timeout';
      resp = null;
    }

    const status = resp?.status || 0;
    const length = parseByteLength(resp?.headers.get('Content-Length'));
    const encoding = resp?.headers.get('Content-Encoding');
    const identity = !encoding || encoding.toLowerCase() === 'identity';
    if (status === 206 && resp.body && identity) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(resp.headers.get('Content-Range') || '');
      if (match && Number(match[3]) === item.chunkSize && Number(match[1]) <= reqStart &&
          Number(match[2]) >= reqEnd && Number(match[2]) < item.chunkSize &&
          (length === null || length === Number(match[2]) - Number(match[1]) + 1)) {
        upstreamStart = Number(match[1]);
        upstreamEnd = Number(match[2]);
        break;
      }
    }
    if (status === 200 && resp.body && identity && (length === null || length === item.chunkSize)) break;

    const retryAfter = parseTelegramDownloadRetryAfter(resp?.headers.get('Retry-After'));
    await resp?.body?.cancel().catch(() => {});
    if (status === 429) return failed(429, status, 'rate limited', retryAfter);

    if (useRange && [200, 206, 400, 416, 501, 502].includes(status)) {
      budget.rangeUnsupported = true;
      useRange = false;
      continue;
    }

    if ([400, 404, 410].includes(status) && !budget.pathRefreshed) {
      budget.pathRefreshed = true;
      await invalidateTelegramFilePath(env, item.fileId, context, pathCacheOpts);
      const refreshed = await resolveTelegramFilePathDetailed(env, item.fileId, context, pathCacheOpts);
      if (!refreshed.ok) return { ...refreshed, phase: 'getFile' };
      filePath = refreshed.path;
      continue;
    }

    if (status >= 400 && status < 500 && status !== 408) {
      return failed(status, status, `upstream HTTP ${status}`);
    }

    transientFailures += 1;
    if (transientFailures >= maxTransientFailures) {
      return failed(503, status, status ? `invalid or unavailable upstream response (HTTP ${status})` : detail, 2);
    }
    await new Promise((resolve) => setTimeout(resolve, 180 * transientFailures + Math.random() * 120));
  }

  context.__kvTgOpenMs = Date.now() - openStarted;
  return {
    ok: true,
    response: resp,
    skipBytes: reqStart - upstreamStart,
    needBytes,
    passthrough: upstreamStart === reqStart && upstreamEnd === reqEnd,
  };
}

/**
 * Telegram 虚拟分片对象的流式拼接与跨分片原生 HTTP Range 下载器。
 *
 * 特性：
 * - HEAD 零上游请求，直接由清单返回精确 Content-Length、Accept-Ranges 与分片对齐头
 * - 完整支持 Range（区间 / 开放尾部 / 后缀）+ If-Range 校验 + 416
 * - 一次请求只处理一个分片（TG_DOWNLOAD_MAX_CHUNKS = 1）：整片请求直接透传上游
 *   响应体，字节不经过 JS 堆；只有首尾需要裁切时才用 subarray 过滤（零拷贝视图）
 * - 开放式 Range 在单片末尾截断，返回真实区间的 206，客户端按 Content-Range 续传
 * - 单片 Range 请求走 L1 + Edge Cache (caches.default, 45min, 0 KV 写)
 * - 响应头发出后的流内失败无法再改状态码，因此把可能失败的窗口压到最小：
 *   首片在发头前打开，整片透传不再有 JS 泵与多片调度
 */
async function handleChunkedTelegramFile(context, fileId, record, env) {
  const { request } = context;
  const metadata = record?.metadata || {};
  const fileName = metadata.fileName || fileId;
  const mimeType = metadata.collectTelegram?'application/octet-stream':getMimeType(fileName);

  const downloadId = crypto.randomUUID();
  let originRequests = 0;
  const reportFailure = (stage, failure, item = null, sentBytes = 0) => {
    const source = new URL(request.url).searchParams.get('downloadSource');
    const entry = ['home', 'share', 'admin'].includes(source) ? source : 'direct';
    console.warn('Telegram chunked download failed', {
      downloadId,
      ray: readDownloadRay(request),
      entry,
      stage,
      method: isHeadRequest(request) ? 'HEAD' : 'GET',
      range: rangeStart === null ? null : [rangeStart, rangeEnd],
      chunkIndex: item?.chunkIndex ?? null,
      sentBytes,
      status: failure.status ?? null,
      upstreamStatus: failure.upstreamStatus ?? null,
      retryAfter: failure.retryAfter ?? null,
      originRequests,
      chunkOriginRequests: item?.budget.used ?? 0,
      subrequestLimit: Boolean(failure.subrequestLimit),
      phase: failure.phase ?? stage,
    });
  };
  let rangeStart = null;
  let rangeEnd = null;
  const failureResponse = (stage, failure, item, extraHeaders) => {
    reportFailure(stage, failure, item);
    return errorResponse(`${failure.error} (ID: ${downloadId})`, failure.status, {
      'X-KVault-Download-Id': downloadId,
      'Retry-After': failure.retryAfter || null,
      ...extraHeaders,
    });
  };

  let manifest;
  try {
    manifest = readTelegramManifest(metadata);
  } catch {
    return failureResponse('manifest', { status: 500, error: 'Invalid Telegram chunk manifest' });
  }
  const { chunks, totalSize } = manifest;

  const nominalChunkSize = chunks[0].size;
  const uniformChunks = chunks.every((chunk, index) =>
    index === chunks.length - 1 ? chunk.size <= nominalChunkSize : chunk.size === nominalChunkSize
  );

  const attachChunkedHeaders = (targetHeaders) => {
    targetHeaders.set('X-KVault-Storage', 'telegram-chunked');
    targetHeaders.set('X-KVault-Max-Chunk-Span', String(TG_DOWNLOAD_MAX_CHUNKS));
    if (uniformChunks) targetHeaders.set('X-KVault-Chunk-Size', String(nominalChunkSize));
  };

  // HEAD：零 Telegram API 往返，直接返回虚拟对象完整元信息与分片对齐提示
  if (isHeadRequest(request)) {
    const headResp = headOnlyResponse(fileName, mimeType, totalSize);
    attachChunkedHeaders(headResp.headers);
    if (env.TG_DOWNLOAD_PATH_PREFETCH === '1') headResp.headers.set('X-KVault-Path-Prefetch', '1');
    if (!uniformChunks) {
      headResp.headers.set('X-KVault-Chunk-Lengths', chunks.map((chunk) => chunk.size).join(','));
    }
    return headResp;
  }

  const rangeHeader = request.headers.get('Range');
  const ifRangeOk = matchesIfRange(
    request.headers.get('If-Range'),
    context.__kvEntityTag,
    context.__kvLastModifiedMs
  );

  rangeStart = 0;
  rangeEnd = totalSize - 1;
  let isPartial = false;

  if (rangeHeader && ifRangeOk) {
    const parsed = parseSimpleRange(rangeHeader, totalSize);
    if (parsed) {
      if (parsed.unsatisfiable) {
        return rangeNotSatisfiableResponse(totalSize);
      }
      rangeStart = parsed.start;
      rangeEnd = parsed.end;
      isPartial = true;
    } else {
      // 不支持的或无法解析的 Range。
      return rangeNotSatisfiableResponse(totalSize);
    }
  }

  // 只挑选与目标字节区间重叠的最小分片集合
  const plan = [];
  let maxRangeEnd = null;
  for (const chunk of chunks) {
    if (chunk.end < rangeStart) continue;
    if (chunk.offset > rangeEnd) break;
    if (plan.length === TG_DOWNLOAD_MAX_CHUNKS) {
      if (isPartial) {
        rangeEnd = maxRangeEnd;
        break;
      }
      const versionChanged = Boolean(rangeHeader && !ifRangeOk);
      return failureResponse('before_headers', {
        phase: versionChanged ? 'version_changed' : 'range_span',
        status: versionChanged ? 412 : 422,
        error: versionChanged ? 'File version changed; probe the file again'
          : 'Telegram download requires bounded Range requests; use the page downloader',
      }, null, {
        'Accept-Ranges': 'bytes',
        'X-KVault-Max-Chunk-Span': TG_DOWNLOAD_MAX_CHUNKS,
        'X-KVault-Max-Range-End': maxRangeEnd,
        'X-KVault-Download-Error': versionChanged ? 'version-changed' : 'range-required',
      });
    }
    maxRangeEnd = chunk.end;
    const sliceStart = Math.max(0, rangeStart - chunk.offset);
    const sliceEnd = Math.min(chunk.size - 1, rangeEnd - chunk.offset);
    plan.push({
      fileId: chunk.fileId,
      chunkIndex: chunk.i,
      chunkSize: chunk.size,
      sliceStart,
      sliceEnd,
      sliceLen: sliceEnd - sliceStart + 1,
    });
  }

  if (plan.length === 0) {
    return rangeNotSatisfiableResponse(totalSize);
  }

  const responseLength = rangeEnd - rangeStart + 1;
  const isMultiChunkPlan = plan.length > 1;
  for (const item of plan) {
    item.budget = {
      used: 0,
      pathRefreshed: false,
      rangeUnsupported: false,
      take() {
        const max = isMultiChunkPlan ? TG_DOWNLOAD_MAX_ORIGIN_PER_MULTI_CHUNK : TG_DOWNLOAD_MAX_ORIGIN_PER_SINGLE_CHUNK;
        if (this.used >= max) return false;
        this.used += 1;
        originRequests += 1;
        return true;
      },
    };
  }
  const openOpts = { multiChunk: isMultiChunkPlan };
  const openSlice = async (item, offset) => {
    try {
      return await openTelegramChunkSlice(env, context, item, offset, openOpts, item.budget);
    } catch (error) {
      if (isTelegramSubrequestLimit(error)) return telegramDownloadBudgetError(true);
      return { ok: false, status: 503, retryAfter: 2, phase: 'open', error: 'Telegram chunk open failed' };
    }
  };
  // Open the first slice before sending headers so its error can be returned to the client.
  const firstSlice = await openSlice(plan[0], 0);
  if (!firstSlice.ok) return failureResponse('before_headers', firstSlice, plan[0]);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType);
  attachChunkedHeaders(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('X-KVault-Download-Id', downloadId);
  headers.set('X-KVault-Tg-Open-Requests', String(originRequests));
  headers.set('Content-Length', String(responseLength));
  if (isPartial) {
    headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
  }

  if (!isMultiChunkPlan && firstSlice.passthrough) {
    const current = plan[0];
    const next = chunks[current.chunkIndex + 1];
    if (env.TG_DOWNLOAD_PATH_PREFETCH === '1' && request.headers.get('X-KVault-Path-Prefetch') === '1' &&
        next && current.sliceLen === current.chunkSize && current.budget.used <= 2 && !request.signal?.aborted &&
        typeof context.waitUntil === 'function') {
      // Resolve one manifest-owned path after opening the current body. Never fetch speculative bytes.
      const openRequests = originRequests;
      const warmContext = { request, waitUntil: task => context.waitUntil(task) };
      background(context, resolveTelegramFilePathDetailed(env, next.fileId, warmContext, {
        ...TG_CHUNK_PATH_CACHE_OPTS, budget: current.budget, prefetch: true,
      }).then(result => {
        console.info('Telegram download path prefetch', {
          downloadId, originRequests: originRequests - openRequests, status: result.ok ? 200 : result.status,
        });
      }));
    }
    context.__kvTelegramPassthrough = true;
    return new Response(firstSlice.response.body, { status: isPartial ? 206 : 200, headers });
  }

  let planIdx = 0;
  let emittedForSlice = 0;
  let sliceAttempt = 0;
  const maxSliceAttempts = isMultiChunkPlan ? 3 : 4;
  let activeReader = null;
  let skipRemaining = 0;
  let preOpenedFirst = firstSlice;
  let sentBytes = 0;
  let cancelled = false;

  const releaseReader = async () => {
    const r = activeReader;
    activeReader = null;
    if (r) {
      try {
        await withTimeout(r.cancel(), 1000);
      } catch {
        // ignore cancel errors
      }
    }
  };

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        while (!cancelled) {
          if (planIdx >= plan.length) {
            controller.close();
            return;
          }

          const item = plan[planIdx];

          if (!activeReader) {
            const opened = preOpenedFirst || await openSlice(item, emittedForSlice);
            preOpenedFirst = null;
            if (!opened.ok) throw opened;

            if (cancelled) {
              await opened.response.body.cancel().catch(() => {});
              return;
            }
            skipRemaining = opened.skipBytes;
            activeReader = opened.response.body.getReader();
          }

          let readResult;
          try {
            // 单次读超时保护：上游卡住时不能让 pull() 永远挂着。
            readResult = await withTimeout(activeReader.read(), 25000);
          } catch (readErr) {
            await releaseReader();
            sliceAttempt += 1;
            if (sliceAttempt >= maxSliceAttempts || isTelegramSubrequestLimit(readErr)) {
              throw { phase: 'body_read', subrequestLimit: isTelegramSubrequestLimit(readErr) };
            }
            await new Promise((r) => setTimeout(r, Math.min(1000, 200 * sliceAttempt)));
            continue;
          }

          const { done, value } = readResult;
          if (done) {
            await releaseReader();
            if (emittedForSlice < item.sliceLen) {
              sliceAttempt += 1;
              if (sliceAttempt >= maxSliceAttempts) {
                throw { phase: 'truncated_body' };
              }
              await new Promise((r) => setTimeout(r, Math.min(1000, 200 * sliceAttempt)));
              continue;
            }
            planIdx += 1;
            emittedForSlice = 0;
            sliceAttempt = 0;
            continue;
          }

          if (!value || value.byteLength === 0) continue;

          let view = value instanceof Uint8Array ? value : new Uint8Array(value);

          if (skipRemaining > 0) {
            if (view.byteLength <= skipRemaining) {
              skipRemaining -= view.byteLength;
              continue;
            }
            view = view.subarray(skipRemaining);
            skipRemaining = 0;
          }

          const needNow = item.sliceLen - emittedForSlice;
          if (view.byteLength > needNow) {
            view = view.subarray(0, needNow);
          }

          if (view.byteLength > 0) {
            controller.enqueue(view);
            emittedForSlice += view.byteLength;
            sentBytes += view.byteLength;

            if (emittedForSlice >= item.sliceLen) {
              await releaseReader();
              planIdx += 1;
              emittedForSlice = 0;
              sliceAttempt = 0;
            }
            return;
          }
        }
      } catch (err) {
        await releaseReader();
        if (!cancelled) {
          reportFailure('after_headers', err, plan[planIdx], sentBytes);
          controller.error(new Error(`Telegram download interrupted (ID: ${downloadId})`));
        }
      }
    },
    async cancel() {
      cancelled = true;
      await releaseReader();
      if (preOpenedFirst?.response?.body) {
        try {
          await preOpenedFirst.response.body.cancel();
        } catch {
          // ignore
        }
        preOpenedFirst = null;
      }
    },
  });

  return new Response(stream, {
    status: isPartial ? 206 : 200,
    headers,
  });
}

async function handleSignedTelegramFile(context, signedMeta, hasMetadata) {
  const fileName = signedMeta.fileName || `${signedMeta.fileId}.${signedMeta.fileExtension || 'bin'}`;
  const mimeType = signedMeta.mimeType || getMimeType(fileName);
  const response = await serveTelegramFile(context, context.env, signedMeta.fileId, fileName, mimeType);
  if (response.ok && !hasMetadata) await backfillSignedTelegramMetadata(context.env, signedMeta);
  return response;
}

async function serveTelegramFile(context, env, fileId, fileName, mimeType) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const path = await resolveTelegramFilePathDetailed(env, fileId, context);
    if (!path.ok) return errorResponse('Failed to get file path from Telegram', path.status, {
      'Retry-After': path.retryAfter || null,
    });

    const upstream = await fetchTelegramUpstream(env, context.request, path.path);
    if (upstream.ok) {
      const headers = new Headers();
      addResponseHeaders(headers, fileName, mimeType, upstream);
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }

    const status = upstream.status;
    await upstream.body?.cancel().catch(() => {});
    if (attempt === 0 && [400, 404, 410].includes(status)) {
      await invalidateTelegramFilePath(env, fileId, context);
      continue;
    }
    const retryAfter = upstream.headers.get('Retry-After');
    return errorResponse('Failed to fetch file from Telegram', status, {
      'Retry-After': status === 429 ? parseTelegramDownloadRetryAfter(retryAfter) : retryAfter,
    });
  }
}

/**
 * 向 Telegram 取文件字节（或 HEAD）。
 *
 * `cf.cacheTtl: 0`：不让 Cloudflare 在这一跳上自行缓存 —— 字节是否该缓存
 * 由本文件的字节缓存（Cache API）统一决定，避免两处缓存互相打架。
 *
 * @param env - Pages 环境。
 * @param request - 原始请求（取 Range 与方法）。
 * @param filePath - 已解析的 file_path。
 * @returns {Promise<Response>}
 */
async function fetchTelegramUpstream(env, request, filePath) {
  const rangeHeader = request.headers.get('Range');
  const fetchHeaders = new Headers({ 'Accept-Encoding': 'identity' });
  if (rangeHeader) fetchHeaders.set('Range', rangeHeader);

  const isHead = String(request?.method || '').toUpperCase() === 'HEAD';

  return fetch(buildTelegramFileUrl(env, filePath), {
    method: isHead ? 'HEAD' : 'GET',
    ...(env.COLLECT_TELEGRAM_READ_SCOPE ? { redirect:'manual' } : {}),
    headers: fetchHeaders,
    cf: { cacheTtl: 0, cacheEverything: false },
  });
}

async function backfillSignedTelegramMetadata(env, signedMeta) {
  if (!env.img_url || !shouldWriteTelegramMetadata(env)) {
    return;
  }

  const fileExtension = signedMeta.fileExtension || 'bin';
  const kvKey = `${signedMeta.fileId}.${fileExtension}`;

  try {
    // 先查索引：命中说明该记录已登记，无需再读记录本体即可判定"已存在"。
    // 索引未命中（老数据）才回落到 getWithMetadata 做精确判断，
    // "已存在则不覆盖"的语义完全保留。
    const existing = await getRecordWithKey(env, kvKey, { fresh: true, strictIndex: true });
    if (existing?.trashedAt || existing?.record?.metadata) return;

    // 先算出 metadata 再写：KV 与 D1 共用同一份，省掉 D1 登记时的 KV 回读
    const recordMetadata = {
      TimeStamp: signedMeta.timestamp || Date.now(),
      ListType: 'None',
      Label: 'None',
      liked: false,
      fileName: signedMeta.fileName || `${signedMeta.fileId}.${fileExtension}`,
      fileSize: signedMeta.fileSize || 0,
      storageType: 'telegram',
      telegramFileId: signedMeta.fileId,
      telegramMessageId: signedMeta.messageId || undefined,
      signedLink: true,
      source: 'signed-backfill',
    };
    await putKvFileMetadata(env, kvKey, recordMetadata);
    // 回填后登记索引，后续同 ID 请求走快路径
    await putRecordIndex(env, kvKey, { metadata: recordMetadata });
  } catch (error) {
    console.warn('Signed metadata backfill skipped:', error.message);
  }
}

const R2_READ_RETRY_OPTS = { maxAttempts: 3, baseDelayMs: 120, maxDelayMs: 800 };

function rangeNotSatisfiableResponse(totalSize) {
  const headers = new Headers();
  addCorsHeaders(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Range', `bytes */${totalSize}`);
  return new Response('Range Not Satisfiable', { status: 416, headers });
}

function isR2RangeError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 0);
  if (status === 416) return true;
  const msg = String(error?.message || error || '');
  return /range\s*not\s*satisfiable|invalid\s*range|offset.*exceed|416/i.test(msg);
}

async function handleR2File(context, r2Key, record = null) {
  const { request, env } = context;

  if (!env.R2_BUCKET) {
    return errorResponse('R2 storage not configured', 500);
  }

  if (!record?.metadata) {
    record = await getR2RecordFromKV(env, r2Key);
  }

  if (!record?.metadata) {
    return errorResponse('File not found', 404);
  }

  const fileName = record.metadata.fileName || r2Key;
  const mimeType = getMimeType(fileName);

  try {
    // HEAD 无论是否携带 Range 都只走 R2 head()（不拉对象体），带瞬态重试。
    if (isHeadRequest(request)) {
      const meta = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
      if (!meta) return errorResponse('File not found in R2', 404);

      if (!context.__kvLastModifiedMs) {
        const modMs = deriveLastModifiedMs(record.metadata, meta);
        if (modMs > 0) context.__kvLastModifiedMs = modMs;
      }

      const headHeaders = new Headers();
      addResponseHeaders(headHeaders, fileName, mimeType);
      headHeaders.set('Content-Length', String(meta.size));
      return new Response(null, { status: 200, headers: headHeaders });
    }

    const rangeHeader = request.headers.get('Range');
    const ifRangeOk = matchesIfRange(
      request.headers.get('If-Range'),
      context.__kvEntityTag,
      context.__kvLastModifiedMs
    );

    let object = null;
    let responseStatus = 200;
    let contentLength = null;
    let contentRange = null;

    if (rangeHeader && ifRangeOk) {
      const parsedRaw = parseSimpleRange(rangeHeader, null);
      if (parsedRaw) {
        const rawKnown = parseByteLength(record.metadata.fileSize);
        const knownSize = rawKnown && rawKnown > 0 ? rawKnown : null;
        const obviousBad =
          (parsedRaw.start !== null && parsedRaw.end !== null && parsedRaw.start > parsedRaw.end) ||
          (knownSize !== null && parsedRaw.start !== null && parsedRaw.start >= knownSize);

        let effectiveSize = knownSize;
        if (obviousBad) {
          // 疑似越界：用 head 核对真实对象大小后再判 416，防止陈旧元数据误拒
          const head = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
          if (!head) return errorResponse('File not found in R2', 404);
          effectiveSize = parseByteLength(head.size) ?? 0;
          const checked = parseSimpleRange(rangeHeader, effectiveSize);
          if (!checked || checked.unsatisfiable) {
            return rangeNotSatisfiableResponse(effectiveSize);
          }
        }

        // 单 RTT 原生 R2 Range 读取：跳过前置 head()，直接带 range 调 R2_BUCKET.get()
        const buildR2Range = (sizeHint) => {
          if (parsedRaw.start === null) {
            if (sizeHint !== null && sizeHint > 0) {
              const s = Math.max(sizeHint - parsedRaw.end, 0);
              return { offset: s, length: sizeHint - s };
            }
            return { suffix: parsedRaw.end };
          }
          if (parsedRaw.end !== null) {
            const clampedEnd = sizeHint !== null && sizeHint > 0
              ? Math.min(parsedRaw.end, sizeHint - 1)
              : parsedRaw.end;
            return { offset: parsedRaw.start, length: Math.max(1, clampedEnd - parsedRaw.start + 1) };
          }
          return sizeHint !== null && sizeHint > 0
            ? { offset: parsedRaw.start, length: Math.max(1, sizeHint - parsedRaw.start) }
            : { offset: parsedRaw.start };
        };

        try {
          object = await retryR2Op(
            () => env.R2_BUCKET.get(r2Key, { range: buildR2Range(effectiveSize) }),
            R2_READ_RETRY_OPTS
          );
        } catch (rangeErr) {
          if (!isR2RangeError(rangeErr)) throw rangeErr;
          const head = await retryR2Op(() => env.R2_BUCKET.head(r2Key), R2_READ_RETRY_OPTS);
          if (!head) return errorResponse('File not found in R2', 404);
          return rangeNotSatisfiableResponse(parseByteLength(head.size) ?? 0);
        }

        if (!object) return errorResponse('File not found in R2', 404);

        const actualSize = parseByteLength(object.size) ?? effectiveSize;
        if (actualSize !== null) {
          const resolved = parseSimpleRange(rangeHeader, actualSize);
          if (!resolved || resolved.unsatisfiable) {
            if (object.body && typeof object.body.cancel === 'function') {
              object.body.cancel().catch(() => {});
            }
            return rangeNotSatisfiableResponse(actualSize);
          }

          // 若元数据 fileSize 陈旧导致实际返回区间与目标区间不一致，自动按真实大小重取一次保证字节精确
          const needsRefetch =
            effectiveSize !== null &&
            effectiveSize !== actualSize &&
            (parsedRaw.start === null || parsedRaw.end === null || parsedRaw.end >= effectiveSize);
          if (needsRefetch) {
            if (object.body && typeof object.body.cancel === 'function') {
              object.body.cancel().catch(() => {});
            }
            object = await retryR2Op(
              () =>
                env.R2_BUCKET.get(r2Key, {
                  range: { offset: resolved.start, length: resolved.end - resolved.start + 1 },
                }),
              R2_READ_RETRY_OPTS
            );
            if (!object) return errorResponse('File not found in R2', 404);
          }

          responseStatus = 206;
          contentLength = resolved.end - resolved.start + 1;
          contentRange = `bytes ${resolved.start}-${resolved.end}/${actualSize}`;
        }
      }
    }

    if (!object) {
      object = await retryR2Op(() => env.R2_BUCKET.get(r2Key), R2_READ_RETRY_OPTS);
    }

    if (!object) {
      return errorResponse('File not found in R2', 404);
    }

    if (!context.__kvLastModifiedMs) {
      const modMs = deriveLastModifiedMs(record.metadata, object);
      if (modMs > 0) context.__kvLastModifiedMs = modMs;
    }

    const headers = new Headers();
    addResponseHeaders(headers, fileName, mimeType);
    const length = parseByteLength(contentLength ?? object.size);
    if (length !== null) headers.set('Content-Length', String(length));
    if (contentRange) headers.set('Content-Range', contentRange);

    return new Response(object.body, {
      status: responseStatus,
      headers,
    });
  } catch (error) {
    if (classifyR2Error(error) === 'transient') {
      console.warn('R2 read transient failure after retries:', error?.message || error);
      return errorResponse('R2 暂时不可用，请稍后重试', 503, { 'Retry-After': '1' });
    }
    throw error;
  }
}

async function getR2RecordFromKV(env, r2Key) {
  if (!env.img_url) return null;

  const candidateKeys = r2Key.startsWith('r2:') ? [r2Key, r2Key.slice(3)] : [`r2:${r2Key}`, r2Key];
  const probed = await Promise.all(
    candidateKeys.map((key) => env.img_url.getWithMetadata(key).catch(() => null))
  );
  return probed.find((record) => record?.metadata) || null;
}

function parseSimpleRange(rangeHeader, size = null) {
  const match = String(rangeHeader || '').match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  const hasStart = match[1] !== '';
  const hasEnd = match[2] !== '';
  if (!hasStart && !hasEnd) return null;

  let start;
  let end;

  if (!hasStart) {
    const suffixLength = parseInt(match[2], 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    if (size == null) return { start: null, end: suffixLength };
    if (size === 0) return { unsatisfiable: true };
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = parseInt(match[1], 10);
    end = hasEnd ? parseInt(match[2], 10) : (size == null ? null : size - 1);
  }

  if (!Number.isFinite(start) || (end != null && !Number.isFinite(end))) return null;

  if (size != null) {
    if (start >= size || (end != null && start > end)) {
      return { unsatisfiable: true };
    }
    end = Math.min(end ?? size - 1, size - 1);
  }

  return { start, end };
}

async function handleS3File(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['s3:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const s3Key = record.metadata.s3Key || fileId.replace(/^s3:/, '');
  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const s3 = createS3Client(env);

  // HEAD 只问「在不在、多大」：走 S3 的 HeadObject，不要把整个对象拉回来。
  if (isHeadRequest(request)) {
    try {
      const meta = await s3.headObject(s3Key);
      if (!meta) return errorResponse('File not found in S3', 404);
      return headOnlyResponse(fileName, mimeType, meta.contentLength);
    } catch (error) {
      console.warn('S3 headObject failed:', error?.message || error);
      return errorResponse(`S3 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await s3.getObject(s3Key, rangeHeader ? { range: rangeHeader } : {});

  if (!upstream) return errorResponse('File not found in S3', 404);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleDiscordFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['discord:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const { discordChannelId, discordMessageId } = record.metadata;
  if (!discordChannelId || !discordMessageId) {
    return errorResponse('Discord metadata incomplete', 500);
  }

  const fileInfo = await getDiscordFileUrl(discordChannelId, discordMessageId, env);
  if (!fileInfo) return errorResponse('File not found on Discord', 404);

  // HEAD 只问元数据：对附件直链发 HEAD，不下载字节
  if (isHeadRequest(request)) {
    try {
      const probe = await fetch(fileInfo.url, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
      if (!probe.ok && probe.status !== 206) {
        return errorResponse('File not found on Discord', probe.status === 404 ? 404 : 502);
      }
      return headOnlyResponse(
        record.metadata.fileName || fileInfo.filename || fileId,
        getMimeType(record.metadata.fileName || fileInfo.filename || fileId),
        upstreamByteLength(probe, fileInfo.size)
      );
    } catch (error) {
      console.warn('Discord HEAD failed:', error?.message || error);
      return errorResponse(`Discord 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await fetch(fileInfo.url, {
    headers: { 'Accept-Encoding': 'identity', ...(rangeHeader ? { Range: rangeHeader } : {}) },
  });

  if (!upstream.ok && upstream.status !== 206) {
    return errorResponse('Error fetching file from Discord', 502);
  }

  const fileName = record.metadata.fileName || fileInfo.filename || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream, fileInfo.size);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleHFFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['hf:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const hfPath = record.metadata.hfPath;
  if (!hfPath) return errorResponse('HuggingFace path missing', 500);

  // HEAD 只问元数据
  if (isHeadRequest(request)) {
    const probe = await getHuggingFaceFile(hfPath, env, { method: 'HEAD' });
    if (!probe.ok && probe.status !== 206) {
      return errorResponse('File not found on HuggingFace', probe.status || 404);
    }
    return headOnlyResponse(
      record.metadata.fileName || fileId,
      getMimeType(record.metadata.fileName || fileId),
      upstreamByteLength(probe)
    );
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await getHuggingFaceFile(hfPath, env, rangeHeader ? { range: rangeHeader } : {});

  if (!upstream.ok && upstream.status !== 206) {
    return errorResponse('File not found on HuggingFace', upstream.status || 404);
  }

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleWebDAVFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['webdav:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const webdavPath = record.metadata.webdavPath || fileId.replace(/^webdav:/, '');
  if (!webdavPath) return errorResponse('WebDAV path missing', 500);

  // HEAD 只取响应头，不下载字节
  if (isHeadRequest(request)) {
    try {
      const meta = await headWebDAVFile(webdavPath, env);
      if (!meta) return errorResponse('File not found on WebDAV', 404);
      return headOnlyResponse(record.metadata.fileName || fileId, getMimeType(record.metadata.fileName || fileId), meta.contentLength);
    } catch (error) {
      console.warn('WebDAV HEAD failed:', error?.message || error);
      return errorResponse(`WebDAV 元数据探测失败: ${error?.message || error}`, 502);
    }
  }

  const rangeHeader = request.headers.get('Range');
  const upstream = await getWebDAVFile(webdavPath, env, rangeHeader ? { range: rangeHeader } : {});
  if (!upstream) return errorResponse('File not found on WebDAV', 404);

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleGitHubFile(context, fileId, record = null) {
  const { request, env } = context;

  if (!record?.metadata) {
    record = await findRecordByPrefixes(env, fileId, ['github:', 'img:', 'vid:', 'aud:', 'doc:', '']);
  }
  if (!record?.metadata) return errorResponse('File not found', 404);

  const githubStorageKey = record.metadata.githubStorageKey || fileId.replace(/^github:/, '');
  const rangeHeader = request.headers.get('Range');
  const upstream = await getGitHubFile(
    githubStorageKey,
    record.metadata || {},
    env,
    rangeHeader ? { range: rangeHeader } : {}
  );

  if (!upstream) return errorResponse('File not found on GitHub', 404);

  const fileName = record.metadata.fileName || fileId;
  const mimeType = getMimeType(fileName);

  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType, upstream);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function findRecordByPrefixes(env, fileId, prefixes = []) {
  if (!env.img_url) return null;

  // 并发探测：串行版本最坏要把 prefixes.length 次 KV 往返叠起来。
  // 命中判定仍按 prefixes 的原顺序取第一个，语义与串行版一致。
  const keys = prefixes.map((prefix) => `${prefix}${fileId}`);
  const probed = await Promise.all(
    keys.map((key) => env.img_url.getWithMetadata(key).catch(() => null))
  );
  return probed.find((record) => record?.metadata) || null;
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
// 真正的权限判定全在本文件的闸门里完成。
const TG_FILE_PATH_TTL_MS = 10 * 60 * 1000;
const TG_FILE_PATH_MAX_ENTRIES = 256;
const tgFilePathCache = new Map();      // fileId -> { path, expiresAt }
const tgFilePathInFlight = new Map();   // fileId -> Promise（single-flight）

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
// 真正的权限判定全在本文件的闸门里完成。
const TG_PATH_KV_PREFIX = 'tgpath:';
const TG_PATH_KV_TTL_SECONDS = 7 * 24 * 3600;
const TG_PATH_EDGE_VERSION = 'v1';
const TG_PATH_EDGE_TTL_SECONDS = 45 * 60; // 45 分钟，匹配 Telegram file_path ~1 小时有效期，自然过期不留脏缓存
const TG_CHUNK_PATH_CACHE_OPTS = Object.freeze({ useKv: false, useEdgeCache: true });
const TG_CHUNK_STREAM_PATH_OPTS = Object.freeze({ useKv: false, useEdgeCache: false });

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

/**
 * 普通单文件（≤20MB）的 file_path KV 持久化仍默认开启；
 * 虚拟分片通过 `TG_CHUNK_PATH_CACHE_OPTS` / `TG_CHUNK_STREAM_PATH_OPTS` 实现 0 KV 写/删。
 */

/** 把任务挂到 waitUntil；没有 context 时火后不管（写失败只会让下次 miss）。 */
function background(context, promise) {
  const settled = Promise.resolve(promise).catch(() => {});
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(settled);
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
async function invalidateTelegramFilePath(env, fileId, context = null, options = null) {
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
  } catch (error) {
    console.warn('Failed to invalidate tgpath cache:', error?.message || error);
  }
}

/**
 * 带结构化错误诊断的三级 file_path 解析：
 *   - 正常命中返回 `{ ok: true, path }`
 *   - 失败保留真实 HTTP 状态（429 + retryAfter / 503 subrequestLimit / Telegram 错误描述），
 *     避免把 429 频控或 50 子请求熔断全部吞成黑盒 502。
 */
async function resolveTelegramFilePathDetailed(env, fileId, context = null, options = null) {
  if (!fileId) {
    return { ok: false, path: null, status: 400, retryAfter: 0, error: 'Missing Telegram file_id' };
  }

  // ---- L1：isolate 内存（零往返） ----
  const cacheId=scopedTelegramId(env,fileId);
  const cached = tgFilePathCache.get(cacheId);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      // A speculative getFile can receive a rate limit before the foreground asks for that part.
      if (!cached.path) return { ok: false, status: 429, upstreamStatus: 429,
        retryAfter: Math.max(1, Math.ceil((cached.expiresAt - Date.now()) / 1000)), error: 'Telegram getFile rate limited' };
      if (context) context.__kvTgPathSource = 'memory';
      return { ok: true, path: cached.path };
    }
    tgFilePathCache.delete(cacheId);
  }

  const useKv = options?.useKv !== false;
  const useEdgeCache = !useKv && options?.useEdgeCache !== false;
  const edgeCache = useEdgeCache && typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const edgeKey = edgeCache ? buildTgPathEdgeCacheKey(context?.request?.url, scopedTelegramId(env,fileId)) : null;

  // ---- L2a：Cloudflare Edge Cache API（单片虚拟分片专用：免费、不占 KV 额度、同 PoP 跨 isolate 共享） ----
  if (edgeCache && edgeKey) {
    try {
      const edgeResp = await edgeCache.match(edgeKey);
      if (edgeResp && edgeResp.ok) {
        const stored = (await edgeResp.text()).trim();
        if (stored) {
          rememberTgFilePath(cacheId, stored);
          if (context) context.__kvTgPathSource = 'edge-cache';
          return { ok: true, path: stored };
        }
      }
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
      console.warn('Failed to read Telegram path cache');
    }
  }

  // ---- L2b：KV（普通单文件：跨 isolate / 跨 PoP 共享，边缘读 ~5-20ms） ----
  const persistKv = useKv && Boolean(env?.img_url);
  const kvCacheKey = `${TG_PATH_KV_PREFIX}${scopedTelegramId(env,fileId)}`;
  if (persistKv) {
    try {
      const stored = await env.img_url.get(kvCacheKey);
      if (stored) {
        rememberTgFilePath(cacheId, stored);
        if (context) context.__kvTgPathSource = 'kv';
        return { ok: true, path: stored };
      }
    } catch (error) {
      console.warn('Failed to read tgpath cache:', error?.message || error);
    }
  }

  // ---- L3：Bot API（唯一可能跨洋的一跳） ----
  let pending = tgFilePathInFlight.get(cacheId);
  if (!pending) {
    pending = getTelegramFilePathDetailed(env, fileId, options?.budget, options?.prefetch ? 1 : 3).finally(() => {
      tgFilePathInFlight.delete(cacheId);
    });
    tgFilePathInFlight.set(cacheId, pending);
  }

  const res = await pending;
  if (!res?.ok || !res.path) {
    if (options?.prefetch && res?.status === 429) rememberTgFilePath(cacheId, null, res.retryAfter);
    return res || { ok: false, path: null, status: 503, retryAfter: 2, error: 'Telegram getFile failed' };
  }

  rememberTgFilePath(cacheId, res.path);
  if (context) context.__kvTgPathSource = 'api';

  // 回填 L2：单片虚拟分片写免费 Edge Cache（45min，0 KV 写）；普通单文件回填 KV
  if (edgeCache && edgeKey) {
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
  } else if (persistKv) {
    background(
      context,
      env.img_url
        .put(kvCacheKey, res.path, { expirationTtl: TG_PATH_KV_TTL_SECONDS })
        .catch((error) => console.warn('Failed to persist tgpath:', error?.message || error))
    );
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

async function getTelegramFilePathDetailed(env, fileId, budget, maxAttempts) {
  const url = `${buildTelegramBotApiUrl(env, 'getFile')}?file_id=${encodeURIComponent(fileId)}`;
  const GET_FILE_TIMEOUT_MS = 15 * 1000;
  let lastStatus = 503;
  let lastRetryAfter = 0;
  let lastError = 'Telegram getFile failed';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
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
      if (isTransient && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(800, 150 * attempt)));
        continue;
      }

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
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(800, 150 * attempt)));
        continue;
      }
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
