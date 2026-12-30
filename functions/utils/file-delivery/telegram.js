// @ts-check
/// <reference path="../../../types/worker-file-fetch.d.ts" />
// Telegram file readers: ordinary, signed and manifest-backed. Public gates stay in the route.
import { BYTE_CACHE_MAX_BYTES } from '../byte-cache.js';
import { collectTelegramEnv } from '../collect-telegram-storage.js';
import { putKvFileMetadata, putRecordIndex } from '../file-record.js';
import { buildTelegramFileUrl, shouldWriteTelegramMetadata } from '../telegram.js';
import { getRecordWithKey } from './access.js';
import { matchesIfRange } from './conditions.js';
import { addResponseHeaders, errorResponse, getMimeType } from './responses.js';
import { handleChunkedTelegramFile } from './telegram-chunks.js';
import {
  parseTelegramDownloadRetryAfter,
  resolveTelegramFilePathDetailed,
} from './telegram-origin.js';

/** @typedef {import('../metadata-d1.js').FileMetadata} FileMetadata */
/**
 * A regular read can use the token alone; path-cache KV, intake read scope
 * and D1 are not mandatory for every Telegram file.
 * @typedef {Record<string, unknown> & {TG_BOT_TOKEN?: string, COLLECT_TELEGRAM_READ_SCOPE?: string,
 *   img_url?: {get: (key: string) => Promise<string|null>, put: (key: string, path: string, options: {expirationTtl: number}) => Promise<unknown>,
 *     delete: (key: string) => Promise<unknown>}, DB?: unknown}} TelegramReadEnv
 */
/** @typedef {import('../core-contracts.js').FileDeliveryAdapter<TelegramReadEnv, FileMetadata>} TelegramReader */

/** @param {Parameters<TelegramReader>[0]} context @param {string} fileId @param {Parameters<TelegramReader>[2]} [record] @returns {ReturnType<TelegramReader>} */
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

export async function handleSignedTelegramFile(context, signedMeta, hasMetadata) {
  const fileName = signedMeta.fileName || `${signedMeta.fileId}.${signedMeta.fileExtension || 'bin'}`;
  const mimeType = signedMeta.mimeType || getMimeType(fileName);
  const response = await serveTelegramFile(context, context.env, signedMeta.fileId, fileName, mimeType);
  if (response.ok && !hasMetadata) await backfillSignedTelegramMetadata(context.env, signedMeta);
  return response;
}

async function serveTelegramFile(context, env, fileId, fileName, mimeType) {
  let failedPath;
  for (let attempt = 0; attempt < 2; attempt++) {
    const path = await resolveTelegramFilePathDetailed(env, fileId, context, { failedPath });
    if (!path.ok) return errorResponse('Failed to get file path from Telegram', path.status, {
      'Retry-After': path.retryAfter || null,
    });

    const upstream = await fetchTelegramUpstream(env, context, path.path);
    if (upstream.ok) {
      const headers = new Headers();
      addResponseHeaders(headers, fileName, mimeType, upstream);
      // An optimistic HEAD would make the downloader request several copies
      // of the full file from an origin that ignores Range.
      if (context.request.method === 'HEAD') {
        const ranges = upstream.headers.get('Accept-Ranges')?.toLowerCase();
        const supportsBytes = ranges?.split(',').some(unit => unit.trim() === 'bytes') ?? (env.TG_FILE_RANGE === '1');
        if (ranges === 'none') headers.set('Accept-Ranges', 'none');
        else if (!supportsBytes) headers.delete('Accept-Ranges');
      }
      // For 200, addResponseHeaders only copies a valid identity-encoded
      // length. Above the cache cap no transform is needed on the original stream.
      if (context.request.method === 'GET' && upstream.status === 200 && upstream.body &&
          !headers.has('Content-Range') && Number(headers.get('Content-Length')) > BYTE_CACHE_MAX_BYTES) {
        context.__kvTelegramPassthrough = true;
      }
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }

    const status = upstream.status;
    await upstream.body?.cancel().catch(() => {});
    if (attempt === 0 && [400, 404, 410].includes(status)) {
      failedPath = path.path;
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
 * 由交付路径的字节缓存（Cache API）统一决定，避免两处缓存互相打架。
 *
 * @param {Record<string, unknown>} env - Pages 环境。
 * @param {Parameters<TelegramReader>[0]} context - 原始请求与文件路由计算的本地版本标识。
 * @param {string} filePath - 已解析的 file_path。
 * @returns {Promise<Response>}
 */
async function fetchTelegramUpstream(env, context, filePath) {
  const { request } = context;
  const rangeHeader = request.headers.get('Range');
  const fetchHeaders = new Headers({ 'Accept-Encoding': 'identity' });
  // If-Range validates K-Vault's representation, not the Telegram file URL.
  if (rangeHeader && matchesIfRange(request.headers.get('If-Range'), context.__kvEntityTag, context.__kvLastModifiedMs)) {
    fetchHeaders.set('Range', rangeHeader);
  }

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
