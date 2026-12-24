// @ts-check
// ETags, dates and single byte ranges shared by the file route, edge cache and storage readers.
import { addCorsHeaders } from './responses.js';

/** @typedef {{updatedAt?: unknown, uploadTime?: unknown, uploadedAt?: unknown, TimeStamp?: unknown}} FileDates */
/** @typedef {import('../core-contracts.js').TransferFileFields & FileDates & {
 *   fileSize?: string|number, contentVersion?: unknown, webdavPath?: unknown, hfPath?: unknown, githubPath?: unknown
 * }} ValidatorMetadata */
/** @typedef {{start: number, end: number|null, unsatisfiable?: never}|{start: null, end: number, unsatisfiable?: never}} RequestedRange */
/** @typedef {{start: number, end: number, unsatisfiable?: never}|{unsatisfiable: true, start?: never, end?: never}} ResolvedRange */

/**
 * 生成稳定的实体标签（延迟优化 P1-2）。
 *
 * 输入刻意只用「标识字节内容」的字段，不含当前时间这类每次都变的量 ——
 * 否则 ETag 永远无法命中，304 形同虚设。
 */
/** @internal 供测试使用 @param {ValidatorMetadata|null} metadata @param {string} kvKey @returns {Promise<string>} */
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
/** @internal 供测试使用 @param {string|null} raw @returns {Set<string>} */
export function parseETagList(raw) {
  /** @type {Set<string>} */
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
 * @param {FileDates|null} [metadata]
 * @param {{uploaded?: Date|string|null}|null} [r2Object]
 * @returns {number}
 */
export function deriveLastModifiedMs(metadata = null, r2Object = null) {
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
/** @internal 供测试使用
 * @param {string|null} ifRangeHeader
 * @param {string|null|undefined} entityTag
 * @param {number} [lastModifiedMs]
 * @returns {boolean}
 */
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

/** RFC 9110 §13.1.3 If-Modified-Since 校验（秒级精度）。 @param {string|null} ifModifiedSinceHeader @param {number} lastModifiedMs @returns {boolean} */
export function isNotModifiedSince(ifModifiedSinceHeader, lastModifiedMs) {
  const raw = String(ifModifiedSinceHeader || '').trim();
  if (!raw || !Number.isFinite(lastModifiedMs) || lastModifiedMs <= 0) return false;
  const sinceMs = Date.parse(raw);
  if (!Number.isFinite(sinceMs)) return false;
  return Math.floor(lastModifiedMs / 1000) <= Math.floor(sinceMs / 1000);
}

/** 304 响应：只有标签与缓存语义，不带 body。 @param {string|null} entityTag @param {number} [lastModifiedMs] @returns {Response} */
export function notModifiedResponse(entityTag, lastModifiedMs = 0) {
  const headers = new Headers();
  addCorsHeaders(headers);
  if (entityTag) headers.set('ETag', entityTag);
  if (lastModifiedMs > 0) headers.set('Last-Modified', new Date(lastModifiedMs).toUTCString());
  headers.set('Cache-Control', 'no-cache');
  headers.set('Server-Timing', 'app;dur=0');
  return new Response(null, { status: 304, headers });
}

/** 给 200 / 206 响应补上 ETag 与 Last-Modified，让下一次请求可走 304 且 Range 续传可用 If-Range 校验一致性。
 * @param {{__kvEntityTag?: string|null, __kvLastModifiedMs?: number}} context
 * @param {Response} response
 * @returns {Promise<Response>}
 */
export async function applyEntityTag(context, response) {
  const tag = context?.__kvEntityTag;
  const lastModMs = Number(context?.__kvLastModifiedMs || 0);
  if (!response) return response;
  const status = Number(response.status);
  if (status !== 200 && status !== 206) return response;

  const needEtag = !!tag && !response.headers.get('ETag');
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
    if (error && (typeof error === 'object' || typeof error === 'function') && 'message' in error) {
      console.warn('Failed to attach ETag:', error?.message || error);
    } else {
      console.warn('Failed to attach ETag.');
    }
    return response;
  }
}

/** @param {string} input @returns {Promise<string>} */
async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** @param {number} totalSize @returns {Response} */
export function rangeNotSatisfiableResponse(totalSize) {
  const headers = new Headers();
  addCorsHeaders(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Range', `bytes */${totalSize}`);
  return new Response('Range Not Satisfiable', { status: 416, headers });
}

/** @overload @param {string|null} rangeHeader @param {null} [size] @returns {RequestedRange|null} */
/** @overload @param {string|null} rangeHeader @param {number} size @returns {ResolvedRange|null} */
/** @overload @param {string|null} rangeHeader @param {number|null} size @returns {RequestedRange|ResolvedRange|null} */
/**
 * Without a size, keep open-ended and suffix requests unresolved. With a
 * known size, either return both inclusive offsets or an explicit 416 marker.
 * A malformed or unsupported header returns null, not an unsatisfiable range.
 * @param {string|null} rangeHeader
 * @param {number|null} [size]
 * @returns {RequestedRange|ResolvedRange|null}
 */
export function parseSimpleRange(rangeHeader, size = null) {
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
