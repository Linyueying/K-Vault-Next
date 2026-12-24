// @ts-check
// HTTP response construction and per-request presentation. Never looks up records or storage.
import { parseByteLength, upstreamByteLength } from '../download-length.js';

/** @type {Readonly<Partial<Record<string, string>>>} */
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

const ACTIVE_DOWNLOAD_TYPE = /^(?:text\/(?:html|css|javascript|ecmascript|xml|xsl)|application\/(?:xhtml\+xml|javascript|ecmascript|xml|xslt\+xml)|image\/svg\+xml|multipart\/related)$/i;

/** @param {Response} response @returns {Response} */
export function isolateDownload(response) {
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
 * HEAD 响应收敛：只保留状态行与响应头，不带 body。
 *
 * 每个存储分支都是照着 GET 写的（拉对象 / 拉上游），对 HEAD 也原样跑一遍。
 * 与其让分支各自判断 method，不如在最外层统一脱 body —— 顺带保证 workerd
 * 不再去 pull 那条流。
 *
 * 注意这只能省掉「边缘 → 客户端」这一段的开销；真正省掉上游读取的，是
 * R2 分支里改用 `head()` 的短路（见 handleR2File）。
 *
 * @param {Request} request - 原始请求。
 * @param {Response} response - 待收敛的响应。
 * @returns {Response} 无 body 的响应（非 HEAD 或本来就没 body 时原样返回）。
 */
export function stripBodyForHead(request, response) {
  if (!response) return response;
  if (String(request?.method || '').toUpperCase() !== 'HEAD') return response;
  if (!response.body) return response;

  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** @param {string} [fileName] @returns {string} */
export function getMimeType(fileName = '') {
  const ext = String(fileName).split('.').pop()?.toLowerCase() || '';
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/** @param {Headers} headers @returns {Headers} */
export function addCorsHeaders(headers) {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin, If-None-Match, If-Modified-Since, If-Range');
  headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, ETag, Last-Modified, X-KVault-Byte-Cache, X-KVault-Storage, X-KVault-Chunk-Size, X-KVault-Chunk-Lengths, X-KVault-Download-Id, X-KVault-Max-Chunk-Span, X-KVault-Max-Range-End, X-KVault-Download-Error, Retry-After');
  headers.set('CDN-Cache-Control', 'no-store');
  return headers;
}

/**
 * @param {Headers} headers
 * @param {string} fileName
 * @param {string} mimeType
 * @param {Response|null} [upstream] Raw provider response describing the forwarded bytes.
 * @param {unknown} [fullSize] Additional full-size hint, not a substitute for a Range length.
 * @returns {void}
 */
export function addResponseHeaders(headers, fileName, mimeType, upstream = null, fullSize = null) {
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

/** @returns {Response} */
export function handleOptions() {
  const headers = new Headers();
  addCorsHeaders(headers);
  headers.set('Access-Control-Max-Age', '86400');
  return new Response(null, { status: 204, headers });
}

const DOWNLOAD_NAVIGATION_VARY = 'Accept, Sec-Fetch-Dest, User-Agent, Sec-Fetch-Mode, X-Requested-With, Origin';

/** @param {Headers} headers @returns {void} */
export function preventDownloadPageCaching(headers) {
  headers.set('Cache-Control', 'no-store');
  headers.set('CDN-Cache-Control', 'no-store');
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  headers.set('Vary', DOWNLOAD_NAVIGATION_VARY);
}

/**
 * @param {string} message
 * @param {number} [status]
 * @param {Record<string, string|number|null|undefined>|null} [extraHeaders]
 * @returns {Response}
 */
export function errorResponse(message, status = 500, extraHeaders = null) {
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

/** 请求是否为 HEAD（只问元数据、不要字节）。 @param {Request} request @returns {boolean} */
export function isHeadRequest(request) {
  return String(request?.method || '').toUpperCase() === 'HEAD';
}

/**
 * 构造只有响应头、没有 body 的 HEAD 响应。
 *
 * 外层 stripBodyForHead 已经能脱掉 body，但那是**下载之后**再丢掉：
 * 上游的字节已经跨网络走了一趟。真正的省法是在存储分支里就不要发起
 * 下载 —— 本函数是那些分支的统一收口。
 * @param {string} fileName
 * @param {string} mimeType
 * @param {unknown} contentLength
 * @returns {Response}
 */
export function headOnlyResponse(fileName, mimeType, contentLength) {
  const headers = new Headers();
  addResponseHeaders(headers, fileName, mimeType);
  const length = parseByteLength(contentLength);
  if (length !== null) headers.set('Content-Length', String(length));
  return new Response(null, { status: 200, headers });
}

/** 请求是否显式要求下载（`?dl=1`）。 @param {Request} request @returns {boolean} */
export function isExplicitDownload(request) {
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
 * @param {{request: Request}} context - Pages 请求上下文。
 * @param {Response} response - 内层处理函数返回的响应。
 * @returns {Response} 改写后的响应（无需改写时原样返回）。
 */
export function applyDownloadDisposition(context, response) {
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
    if (error && (typeof error === 'object' || typeof error === 'function') && 'message' in error) {
      console.warn('Failed to apply download disposition:', error?.message || error);
    } else {
      console.warn('Failed to apply download disposition.');
    }
    return response;
  }
}

/**
 * 从已有的 `Content-Disposition` 里抠出文件名。
 * 优先读 RFC 5987 的 `filename*`（UTF-8 编码），退回 `filename`。
 * @param {string|null} header - 原响应头值。
 * @returns {string} 解码后的文件名，取不到时为空串。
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
