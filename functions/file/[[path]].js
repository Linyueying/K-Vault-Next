// @ts-check
import { BUNDLE_MEMBER_PREFIX } from '../utils/bundle-visitor.js';
import { serveBundleMember } from '../utils/file-delivery/bundle.js';
import { collectTelegramEnv } from '../utils/collect-telegram-storage.js';
import { withDownloadLength } from '../utils/download-length.js';
import { d1Unavailable } from '../utils/d1-authority.js';
import { emitOperationalEvent } from '../utils/operational-events.js';
import { getRuntimeConfig } from '../utils/runtime-config.js';
import { parseSignedTelegramFileId, readTelegramManifest } from '../utils/telegram.js';
import { getRecordWithKey, verifyBundleAccess, verifyShareAccess } from '../utils/file-delivery/access.js';
import {
  conditionalFromByteCache,
  isImmutablePublic,
  markPublicCacheable,
  storeByteCache,
  tryByteCacheMatch,
} from '../utils/file-delivery/byte-cache.js';
import {
  applyEntityTag,
  deriveLastModifiedMs,
  entityTagFor,
  isNotModifiedSince,
  notModifiedResponse,
  parseETagList,
} from '../utils/file-delivery/conditions.js';
import {
  ensureBackground,
  flushBackground,
  readDownloadRay,
  requestFileId,
  withTiming,
} from '../utils/file-delivery/context.js';
import {
  handleDiscordFile,
  handleGitHubFile,
  handleHFFile,
  handleS3File,
  handleWebDAVFile,
} from '../utils/file-delivery/http-providers.js';
import { handleR2File } from '../utils/file-delivery/r2.js';
import {
  applyDownloadDisposition,
  errorResponse,
  getMimeType,
  handleOptions,
  headOnlyResponse,
  isExplicitDownload,
  isolateDownload,
  stripBodyForHead,
} from '../utils/file-delivery/responses.js';
import { fitsTelegramAttachment, TG_DOWNLOAD_MAX_CHUNKS } from '../utils/file-delivery/telegram-chunks.js';
import { isTelegramSubrequestLimit } from '../utils/file-delivery/telegram-origin.js';
import {
  isBrowserFileNavigation,
  telegramAutoLinkOptions,
  telegramDownloadPage,
  telegramLiveEnabled,
  telegramLivePageOptions,
} from '../utils/file-delivery/telegram-page.js';
import { handleSignedTelegramFile, handleTelegramFile } from '../utils/file-delivery/telegram.js';

// Keep the existing named imports used by DAV, collection review, move-to-R2 and tests.
export { entityTagFor, parseETagList, markPublicCacheable, handleTelegramFile, telegramDownloadPage };
export { matchesIfRange } from '../utils/file-delivery/conditions.js';
export {
  buildTgPathEdgeCacheKey,
  clearTgFilePathMemoryCache,
  getTelegramFilePathCached,
} from '../utils/file-delivery/telegram-origin.js';

/** Serve file data or its browser download page. */
/** Preserve the historical length comparison on untrusted JSON without treating
 * a malformed value as a validated Telegram part list. @param {unknown} manifest */
function exceedsTelegramRangeSpan(manifest) {
  if (typeof manifest === 'string') return manifest.length > TG_DOWNLOAD_MAX_CHUNKS;
  return manifest !== null && typeof manifest === 'object' && 'length' in manifest &&
    Number(manifest.length) > TG_DOWNLOAD_MAX_CHUNKS;
}
export async function onRequest(context) {
  let path = requestFileId(context);
  try { path = decodeURIComponent(path); } catch { /* ordinary route handles malformed IDs */ }
  if (path.startsWith(BUNDLE_MEMBER_PREFIX)) {
    return serveBundleMember(context.env,context.request,path,(hit,request) => {
      // Keep the real, opaque request URL for browser downloads/ranges, but route using the server-resolved record.
      const scoped = {...context,request,params:{...context.params,path:hit.kvKey},__kvBundleAccess:true,
        waitUntil:typeof context.waitUntil === 'function' ? work => context.waitUntil(work) : undefined};
      return deliver(scoped,hit);
    });
  }
  return deliver(context);
}

/** @param {Parameters<typeof onRequest>[0]} context @param {import('../utils/file-record.js').FileLookup|null} [bundleMember] */
async function deliver(context,bundleMember = null) {
  const startedAt = Date.now();

  const response = await handleRequest(context,bundleMember);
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

async function handleRequest(context,bundleMember) {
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
      if (!bundleMember) fileId = decodeURIComponent(fileId);
    } catch (e) {}

    if (/^(?:r2:)?__kvault_internal\//.test(fileId)) return errorResponse('File not found', 404);

    // background 收集器提前初始化：保证签名直链与普通路径都能通过 waitUntil 落地记录缓存回填。
    const background = ensureBackground(context);

    // 合集成员链接（`?b=<slug>`）先过合集这道闸门。放在最前面是因为合集
    // 自带密码与独立配额：过期/超次/密码不对时，没必要再去读文件元数据。
    const bundleAccess = bundleMember ? {response:null,slug:''} : await verifyBundleAccess(context);
    if (bundleAccess.response) return bundleAccess.response;
    // 合集成员文件：受合集自身的密码与配额保护，公共缓存必须让路
    if (bundleAccess?.slug) context.__kvBundleAccess = true;

    context.__kvByteCache = 'BYPASS';
    const fileUrl = new URL(request.url);
    const query = fileUrl.searchParams;
    const previewDescription = request.method === 'HEAD' && query.get('preview') === '1' && !isExplicitDownload(request);
    const metadataStarted = Date.now();
    const signedTelegramMeta = bundleMember ? null : await parseSignedTelegramFileId(fileId, env);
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
    const recordResult = bundleMember || await getRecordWithKey(env, fileId, {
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
      exceedsTelegramRangeSpan(record.metadata.telegramChunks) &&
      inferStorageType(fileId, record.metadata) === 'telegram';
    const downloadPage = fullTelegramDownload && isBrowserFileNavigation(request);

    let shareAccess = null;
    if (record?.metadata && !bundleMember) {
      shareAccess = await verifyShareAccess(context, record.metadata, kvKey);
      if (shareAccess?.response) {
        return shareAccess.response;
      }
    }

    const mode = query.get('downloadMode');
    const attachment = mode === 'tg-attachment' && fileUrl.pathname.startsWith('/file/');
    const liveProbe = request.method === 'HEAD' && record?.metadata?.telegramChunked === true && mode === 'tg-live';
    // An external manager may re-open the URL in a fresh process. Every new
    // HTTP attachment request passes the same gates. Existing SW ranges are unaffected.
    if ((liveProbe || attachment) && !(await telegramLiveEnabled(env))) {
      return errorResponse('Experimental streaming download is disabled', 409, {
        'X-KVault-Download-Error': 'live-disabled',
      });
    }

    const canAttach = (attachment || downloadPage) && !context.__kvBundleAccess &&
      !query.has('password') && !query.has('b') && isImmutablePublic(record?.metadata) &&
      record.metadata.telegramChunked === true && inferStorageType(fileId, record.metadata) === 'telegram' &&
      fitsTelegramAttachment(record.metadata.telegramChunks);
    if (attachment) {
      if (!isExplicitDownload(request) || !canAttach) {
        return errorResponse('HTTP streaming unavailable for this file', 422);
      }
      context.__kvTelegramAttachment = true;
    } else if (downloadPage) {
      try {
        const { totalSize } = readTelegramManifest(record.metadata);
        const options = await telegramLiveEnabled(env) ? telegramLivePageOptions(request, canAttach) : {};
        const response = telegramDownloadPage(record.metadata.fileName || 'download', totalSize, {
          ...options, ...telegramAutoLinkOptions(request, !context.__kvBundleAccess && isImmutablePublic(record.metadata)),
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
      if (attachment && (requestMethod === 'GET' || query.has('tgVersion')) && query.get('tgVersion') !== entityTag) {
        return errorResponse('File version changed', 412, { 'X-KVault-Download-Error': 'version-changed' });
      }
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
    // A fresh authoritative read may fail after the deployment guard passed.
    // It is a database outage, not a provider error or a missing file.
    if (error?.code === 'D1_UNAVAILABLE') {
      emitOperationalEvent('d1_unavailable', 'request');
      return errorResponse(d1Unavailable().message, 503, { 'Retry-After': '30' });
    }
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
