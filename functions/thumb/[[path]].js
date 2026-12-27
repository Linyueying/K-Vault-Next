// @ts-check
import { parseBundleMember } from '../utils/bundle-member.js';
import { BUNDLE_MEMBER_PREFIX } from '../utils/bundle-visitor.js';
/**
 * GET /thumb/<fileKey> —— 图片缩略图读取端点
 *
 * ================================================================
 * 【为什么是一个独立端点，而不是 /file/<key>?thumb=1】
 * `file/[[path]].js` 里叠了密码校验、合集闸门、
 * Range 断点、HEAD 收敛等一整串逻辑，且它的取对象 handler 全是模块私有、
 * 无法复用。缩略图需要的是「零副作用的静态小图」，把自己塞进那条链路
 * 既会误触发计数，也会让两件事的边界糊掉。
 *
 * ================================================================
 * 【回退语义：这是本端点的核心】
 * 除了「有缩略图且文件可公开访问」这一种情况，**其余一律 302 到 /file/<key>**：
 *   · 老文件还没有缩略图            → 302，行为与接入本功能前完全一致
 *   · 文件带分享密码或已过期         → 302，把鉴权交还给 /file/ 原本的实现
 *   · 目标文件不存在 / 存储读失败   → 302，由 /file/ 给出它该给的 404
 *
 * 因此前端**不需要写 @error 回退**，只要把 src 换成 /thumb/<key> 即可；
 * 而 `?password=...` 之类的 query 会原样透传，分享页无需特殊处理。
 */

import { getRecordWithKey } from '../utils/file-record.js';
import { getThumb, parseFileKey } from '../utils/thumb-store.js';
import { checkAuthentication, isAuthRequired } from '../utils/auth.js';

/** @typedef {{request: Request, env: import('../utils/thumb-store.js').ThumbEnv & import('../utils/auth-sessions.js').AuthEnv, params: {path?:string|string[]}, waitUntil?: (job: Promise<unknown>) => void}} ThumbContext */
/** @typedef {import('../utils/file-record.js').FileMetadata} FileMetadata */
/** @param {ThumbContext} context @returns {Promise<Response>} */
export async function onRequest(context) {
  const method = String(context?.request?.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Range, Accept, Origin',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD, OPTIONS' },
    });
  }

  return handle(context, method === 'HEAD');
}

/**
 * @param {ThumbContext} context - Pages 请求上下文
 * @param {boolean} headOnly
 */
async function handle(context, headOnly) {
  const { request, env } = context;
  const key = parseFileKey(context.params);
  // Third-party clients may mechanically replace /file/ with /thumb/. Never interpret a scoped alias as a raw thumbnail.
  if (key.startsWith(BUNDLE_MEMBER_PREFIX)) {
    if (!parseBundleMember(key)) return new Response(null,{status:404,headers:{'Cache-Control':'private, no-store'}});
    const target = new URL('/file/' + key, request.url);
    target.searchParams.set('thumbnail','1');
    if (isThumbnailOnly(request)) target.searchParams.set('thumbOnly','1');
    return new Response(null,{status:302,headers:{Location:target.href,'Cache-Control':'private, no-store','CDN-Cache-Control':'no-store'}});
  }

  // key 解析不出来、或站点没绑 KV（缩略图无处可存）→ 直接交还原文件路径。
  if (!key || !env?.img_url?.get) return fallbackToFile(request, key);

  // 并行读取缩略图与文件元数据：由 2 次串行 RTT 压成 1 次并发往返，TTFB 减半。
  const background = [];
  const [thumb, lookup] = await Promise.all([
    getThumb(env, key),
    readMetadata(env, key, background),
  ]);
  if (background.length && typeof context.waitUntil === 'function') {
    context.waitUntil(Promise.allSettled(background));
  }
  if (lookup?.unavailable) {
    discardBody(thumb?.body);
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  if (lookup?.trashedAt) {
    discardBody(thumb?.body);
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!thumb) return fallbackToFile(request, key);
  const metadata = lookup?.record?.metadata;
  if (!metadata && isThumbnailOnly(request)) {
    discardBody(thumb.body);
    return thumbnailMissing();
  }

  const guarded = isShareGuarded(metadata);

  if (guarded) {
    // 只有受保护文件才付一次会话校验的代价；绝大多数文件走不到这里。
    const isAdmin = isAuthRequired(env) && (await isAdminRequest(context));
    if (!isAdmin) {
      discardBody(thumb.body);
      return fallbackToFile(request, key);
    }
  }

  const etag = buildThumbEtag(key, thumb, metadata);
  const ifNoneMatch = String(request.headers.get('If-None-Match') || '').trim();
  if (etag && ifNoneMatch && (ifNoneMatch === '*' || ifNoneMatch.includes(etag))) {
    discardBody(thumb.body);
    const headers304 = new Headers();
    headers304.set('ETag', etag);
    headers304.set('Access-Control-Allow-Origin', '*');
    headers304.set('X-Thumbnail', '1');
    headers304.set(
      'Cache-Control',
      guarded ? 'private, no-store, max-age=0' : 'public, no-cache, max-age=0'
    );
    if (guarded) headers304.set('CDN-Cache-Control', 'no-store');
    return new Response(null, { status: 304, headers: headers304 });
  }

  const headers = new Headers();
  headers.set('Content-Type', thumb.contentType || 'image/webp');
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('X-Thumbnail', '1');
  if (etag) headers.set('ETag', etag);
  if (Number.isFinite(Number(thumb.size)) && Number(thumb.size) > 0) {
    headers.set('Content-Length', String(Number(thumb.size)));
  }
  // 受保护文件的缩略图只对管理员可见，**必须**禁止任何共享缓存，
  // 否则边缘缓存会把管理员看到的那张小图喂给匿名访客。
  headers.set(
    'Cache-Control',
    guarded ? 'private, no-store, max-age=0' : 'public, no-cache, max-age=0'
  );
  if (guarded) headers.set('CDN-Cache-Control', 'no-store');

  if (headOnly) discardBody(thumb.body);
  return new Response(headOnly ? null : thumb.body, { status: 200, headers });
}

/** R2 returns a stream; a buffered KV/D1 thumbnail has nothing to cancel.
 * @param {ReadableStream<Uint8Array> | ArrayBuffer | null | undefined} body
 */
function discardBody(body) {
  if (body && 'cancel' in body && typeof body.cancel === 'function') {
    body.cancel().catch(() => {});
  }
}

/** @param {string} key @param {import('../utils/thumb-store.js').Thumbnail} thumb @param {FileMetadata|undefined} metadata */
function buildThumbEtag(key, thumb, metadata) {
  if (thumb?.etag) return String(thumb.etag).startsWith('"') ? String(thumb.etag) : `"${thumb.etag}"`;
  const size = Number(thumb?.size) || 0;
  const ver = metadata?.updatedAt || metadata?.uploadTime || metadata?.TimeStamp || 0;
  let hash = 2166136261;
  const seed = `${key}|${size}|${ver}`;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `"th-${(hash >>> 0).toString(16)}-${size}"`;
}

/** 文件状态不可用时暂停缩略图读取。
 * @param {ThumbContext['env']} env @param {string} key @param {Promise<unknown>[]|null} [background]
 * @returns {Promise<(import('../utils/file-record.js').FileLookup & {unavailable?: never}) | {unavailable:true, record?:never, trashedAt?:never}>}
 */
async function readMetadata(env, key, background = null) {
  try {
    return await getRecordWithKey(env, key, { background, fresh: true, strictIndex: true });
  } catch (error) {
    console.warn('thumb: read metadata failed:', error?.message || error);
    return { unavailable: true };
  }
}

/**
 * 文件是否受「访问保护」。
 *
 * 缩略图与文件使用相同的密码和有效期约束。
 *
 * @param {FileMetadata|undefined} metadata
 */
function isShareGuarded(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.sharePasswordHash || Number(metadata.shareExpiresAt || 0) > 0) return true;
  return false;
}

/** @param {ThumbContext} context */
async function isAdminRequest(context) {
  try {
    const result = await checkAuthentication(context);
    return Boolean(result?.authenticated);
  } catch {
    return false;
  }
}

/** @param {Request} request */
function isThumbnailOnly(request) {
  return new URL(request.url).searchParams.get('thumbOnly') === '1';
}

function thumbnailMissing() {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * 回退到原文件直链，并**原样透传 query**（`password` / `dl` 等）。
 * /file/ 会用自己的鉴权与错误语义处理这次请求。
 * @param {Request} request @param {string} key */
function fallbackToFile(request, key) {
  if (isThumbnailOnly(request)) return thumbnailMissing();
  const url = new URL(request.url);
  const target = new URL(`/file/${encodeURI(String(key || ''))}`, url.origin);
  target.search = url.search;
  return Response.redirect(target.toString(), 302);
}
