// @ts-check
import { envValue } from '../../utils/env-config.js';
import { BufferedProviderError, isBufferedUploadBackend, saveBufferedUpload } from '../../utils/buffered-upload.js';
import { persistMirrorMetadata } from '../../utils/upload-record.js';
import { isUploadBackendConfigured } from '../../utils/upload-capabilities.js';
import { normalizeFolderPath } from '../../utils/file-list.js';
import { ImportError, readImportImage } from '../../utils/import-image-body.js';
import { DISCORD_UPLOAD_LIMIT, HUGGINGFACE_UPLOAD_LIMIT, GITHUB_CONTENTS_UPLOAD_LIMIT, MAX_V1_IMPORT_BYTES } from '../../utils/chunk-limits.js';
import { getGitHubConfig } from '../../utils/github.js';
import {
  buildTelegramBotApiUrl,
  buildTelegramDirectLink,
  buildTelegramDirectId,
  canPublishTelegramDirectUpload,
  TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE,
  getTelegramUploadMethodAndField,
  pickTelegramFileId,
  sendTelegramUploadNotice,
  shouldUseSignedTelegramLinks,
  shouldWriteTelegramMetadata,
  SIGNED_LINK_SECRET_MISSING_MESSAGE,
} from '../../utils/telegram.js';
import { apiError, apiSuccess } from '../../utils/api-v1.js';
import { checkUploadPolicy } from '../../utils/policy-enforce.js';
import { MAX_REDIRECTS, sniffImageMime, validateRedirectLocation, validateRemoteUrl } from '../../utils/ssrf-guard.js';
import { deriveIndexId, canDiscardUncommittedFile } from '../../utils/file-record.js';
import { findDuplicate, recordDuplicate } from '../../utils/dedup-index.js';

/**
 * POST /api/v1/import (requirement #6).
 * Agent-facing remote image import: server-side download with strict SSRF
 * protections, MIME sniffing, streaming size cap, SHA-256, content
 * deduplication and storage routing. Requires "upload" scope (middleware).
 */

const FETCH_TIMEOUT_MS = 30000;
const MB = 1024 * 1024;
const DEDUP_TTL_SECONDS = 90 * 24 * 3600;

const STORAGE_LIMITS = {
  discord: { maxBytes: DISCORD_UPLOAD_LIMIT, message: 'Discord uploads are capped at 25MB.' },
  huggingface: { maxBytes: HUGGINGFACE_UPLOAD_LIMIT, message: 'HuggingFace uploads are capped at 35MB.' },
  telegram: { maxBytes: 50 * MB, message: 'Telegram uploads are capped at 50MB.' },
};

function getExtensionFromMime(mime) {
  const map = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
    'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp',
    'image/x-icon': 'ico',
  };
  return map[mime] || 'bin';
}

function randomId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

/** Strict remote fetch with SSRF checks on every redirect hop. */
async function fetchRemoteStrict(rawUrl, maxBytes) {
  let currentUrl;
  try {
    currentUrl = new URL(String(rawUrl || '').trim());
  } catch {
    throw new ImportError('INVALID_URL', 'Invalid URL.', 400);
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = validateRemoteUrl(currentUrl.href);
    if (!check.ok) throw new ImportError(check.code, check.message, 400);

    let response;
    try {
      response = await fetch(currentUrl.href, {
        redirect: 'manual',
        headers: { 'User-Agent': 'K-Vault-Import/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      throw new ImportError('IMPORT_UPSTREAM_ERROR', `Remote fetch failed: ${error?.message || 'network error'}`, 502);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('Location');
      if (!location) throw new ImportError('IMPORT_UPSTREAM_ERROR', 'Redirect response without Location header.', 502);
      const redirectCheck = validateRedirectLocation(location, currentUrl);
      if (!redirectCheck.ok) throw new ImportError(redirectCheck.code, redirectCheck.message, 400);
      currentUrl = redirectCheck.url;
      continue;
    }

    if (!response.ok || response.status === 206 || response.headers.has('Content-Range')) {
      void response.body?.cancel().catch(() => {});
      throw new ImportError('IMPORT_UPSTREAM_ERROR', `Upstream returned HTTP ${response.status}.`, 502);
    }

    const image = await readImportImage(response, maxBytes);
    return { image, contentType: response.headers.get('Content-Type') || '', finalUrl: currentUrl };
  }

  throw new ImportError('SSRF_BLOCKED', `Too many redirects (max ${MAX_REDIRECTS}).`, 400);
}

/** Decide the final MIME: sniffed magic bytes win; SVG is rejected by default. */
function resolveImportMime(headBytes, contentTypeHeader, fileName) {
  const sniffed = sniffImageMime(headBytes);
  const header = String(contentTypeHeader || '').split(';')[0].trim().toLowerCase();
  const name = String(fileName || '').toLowerCase();

  if (header === 'image/svg+xml' || name.endsWith('.svg')) {
    throw new ImportError('IMPORT_MIME_BLOCKED', 'SVG imports are disabled by default (XSS risk).', 415);
  }
  if (!sniffed) {
    // Text-based rejection: XML/SVG payloads sniff as null.
    const head = new TextDecoder().decode(headBytes).trim().toLowerCase();
    if (head.startsWith('<?xml') || head.startsWith('<svg') || head.includes('<svg')) {
      throw new ImportError('IMPORT_MIME_BLOCKED', 'SVG imports are disabled by default (XSS risk).', 415);
    }
    if (header && header.startsWith('image/') && header !== 'image/svg+xml') {
      throw new ImportError('IMPORT_MIME_BLOCKED', `Content-Type "${header}" does not match file content.`, 415);
    }
    throw new ImportError('IMPORT_MIME_BLOCKED', 'Unsupported file type. Only images (jpeg/png/webp/avif/gif/bmp/ico) can be imported.', 415);
  }
  if (header && header.startsWith('image/') && header !== 'image/svg+xml' && header !== sniffed) {
    // header/sniff mismatch: keep the sniffed value (authoritative).
  }
  return sniffed;
}

/* ---------- storage dispatch (KV metadata layout matches upload-from-url) ---------- */

function appendCommonMetadata(metadata, folderPath) {
  return folderPath ? { ...metadata, folderPath } : metadata;
}

async function uploadToTelegramStorage(env, { image, mime, fileName, extension, fileSize, folderPath, contentSha }) {
  const file = image.toFile(fileName, mime);
  const { method: apiEndpoint, field } = getTelegramUploadMethodAndField(mime);

  const formData = new FormData();
  formData.append('chat_id', envValue(env, 'TG_CHAT_ID'));
  formData.append(field, file);

  let response = await fetch(buildTelegramBotApiUrl(env, apiEndpoint), { method: 'POST', body: formData });
  let data = await response.json().catch(() => ({}));

  if (!response.ok && apiEndpoint === 'sendAudio') {
    const docFormData = new FormData();
    docFormData.append('chat_id', envValue(env, 'TG_CHAT_ID'));
    docFormData.append('document', file);
    response = await fetch(buildTelegramBotApiUrl(env, 'sendDocument'), { method: 'POST', body: docFormData });
    data = await response.json().catch(() => ({}));
  }

  if (!response.ok) {
    throw new ImportError('UPLOAD_FAILED', `Telegram upload failed: ${data?.description || 'unknown error'}`, 502);
  }

  const telegramFileId = pickTelegramFileId(data);
  if (!telegramFileId) {
    throw new ImportError('UPLOAD_FAILED', 'Telegram accepted the file but returned no usable file id.', 502);
  }

  const messageId = data?.result?.message_id;
  const directId = await buildTelegramDirectId(telegramFileId, extension, fileName, mime, fileSize, messageId, env);
  if (!directId) throw new ImportError('SIGNED_LINK_SECRET_NOT_CONFIGURED', SIGNED_LINK_SECRET_MISSING_MESSAGE, 503);

  if (env.img_url && shouldWriteTelegramMetadata(env)) {
    // 先算出 metadata 再写：KV 与 D1 共用同一份，省掉 D1 登记时的 KV 回读
    const recordMetadata = appendCommonMetadata({
      TimeStamp: Date.now(),
      ListType: 'None',
      Label: 'None',
      liked: false,
      fileName,
      fileSize,
      storageType: 'telegram',
      telegramFileId,
      telegramMessageId: messageId || undefined,
      telegramChatId: envValue(env, 'TG_CHAT_ID'),
      signedLink: shouldUseSignedTelegramLinks(env),
    }, folderPath);
    await writeImportMetadata(env, `${telegramFileId}.${extension}`, recordMetadata, contentSha);
  }

  try {
    await sendTelegramUploadNotice({
      chatId: envValue(env, 'TG_CHAT_ID'),
      replyToMessageId: messageId || undefined,
      directLink: buildTelegramDirectLink(env, directId, ''),
      fileId: telegramFileId,
      messageId,
      fileName,
      fileSize,
    }, env);
  } catch { /* notice failures are non-fatal */ }

  return { fileId: `${telegramFileId}.${extension}`, directId };
}

async function uploadToR2Storage(env, { bytes, mime, fileName, extension, fileSize, folderPath, contentSha }) {
  if (!env.R2_BUCKET) throw new ImportError('STORAGE_NOT_CONFIGURED', 'R2 is not configured.', 400);
  const fileId = randomId('r2');
  const objectKey = `${fileId}.${extension}`;
  await env.R2_BUCKET.put(objectKey, bytes, {
    httpMetadata: { contentType: mime },
    customMetadata: { fileName, uploadTime: Date.now().toString() },
  });
  if (env.img_url) {
    // 先算出 metadata 再写：KV 与 D1 共用同一份，省掉 D1 登记时的 KV 回读
    const recordMetadata = appendCommonMetadata({
      TimeStamp: Date.now(), ListType: 'None', Label: 'None', liked: false,
      fileName, fileSize, storageType: 'r2', r2Key: objectKey,
    }, folderPath);
    const key = `r2:${objectKey}`;
    try {
      await writeImportMetadata(env, key, recordMetadata, contentSha);
    } catch (error) {
      if (await canDiscardUncommittedFile(env, key)) await env.R2_BUCKET.delete(objectKey).catch(() => {});
      throw error;
    }
  }
  return { fileId: objectKey, directId: `r2:${objectKey}` };
}

function writeImportMetadata(env, key, metadata, contentSha) {
  return persistMirrorMetadata(env, key, { ...metadata, ...(contentSha ? { contentSha } : {}) },
    { requireRegistered: Boolean(contentSha) });
}

async function storeImage(env, storage, file) {
  if (storage === 'r2') return uploadToR2Storage(env, { ...file, bytes: file.image.binaryBody() });
  if (storage === 'telegram') return uploadToTelegramStorage(env, file);
  if (!isUploadBackendConfigured(storage, env)) {
    throw new ImportError('STORAGE_NOT_CONFIGURED', `${storage} is not configured.`, 400);
  }
  const contents = storage === 'github' && getGitHubConfig(env).mode === 'contents';
  if (contents && file.fileSize > GITHUB_CONTENTS_UPLOAD_LIMIT) {
    throw new ImportError('IMPORT_TOO_LARGE', 'GitHub Contents uploads are capped at 20 MiB.', 413);
  }
  const binary = storage === 'webdav' || storage === 's3' || (storage === 'github' && !contents);
  const bytes = binary ? file.image.binaryBody() : file.image.buffer();
  const result = await saveBufferedUpload(env, storage, bytes, {
    byteLength: file.fileSize, sha256: file.sha256,
    fileName: file.fileName, extension: file.extension, folderPath: file.folderPath,
    contentType: file.mime, maxBytes: MAX_V1_IMPORT_BYTES,
  }, (targetEnv, key, metadata) => writeImportMetadata(targetEnv, key, metadata, file.contentSha));
  const directId = result.src.slice('/file/'.length);
  return { fileId: deriveIndexId(directId), directId };
}

/* ---------- route handler ---------- */

export async function onRequestPost(context) {
  const { request, env, data } = context;
  const token = data?.apiToken;

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const rawUrl = String(body?.url || '').trim();
  if (!rawUrl) {
    return apiError('VALIDATION_ERROR', 'Field "url" is required.', 400);
  }

  const storage = String(body?.storage || '').trim().toLowerCase() || 'telegram';
  if (storage !== 'r2' && storage !== 'telegram' && !isBufferedUploadBackend(storage)) {
    return apiError('VALIDATION_ERROR', `Unknown storage "${storage}". Valid: telegram, r2, s3, discord, huggingface, webdav, github.`, 400);
  }

  const folderPath = normalizeFolderPath(body?.folder || body?.folderPath || '');
  const deduplicate = body?.deduplicate === true;
  const customFileName = String(body?.fileName || '').trim().slice(0, 200);

  // Token size cap (policy) vs global cap.
  const maxBytes = Math.min(token?.policies?.maxFileSize || MAX_V1_IMPORT_BYTES, MAX_V1_IMPORT_BYTES);

  try {
    // Policy gate (requirement #10) — checked before any network activity.
    const policyCheck = checkUploadPolicy(token, {
      storage,
      mime: 'image/*', // exact MIME enforced after sniffing below
      sizeBytes: maxBytes,
      folderPath,
      request,
    });
    if (policyCheck.ok === false) {
      return apiError(policyCheck.code, policyCheck.message, policyCheck.status);
    }

    // Pre-check folder policy with a placeholder MIME; exact MIME policy is
    // enforced right after sniffing.
    const mimePolicyCheck = checkUploadPolicy(token, {
      storage,
      mime: 'application/octet-stream',
      sizeBytes: maxBytes,
      folderPath,
      request,
    });
    if (mimePolicyCheck.ok === false && mimePolicyCheck.code === 'POLICY_FOLDER_DENIED') {
      return apiError(mimePolicyCheck.code, mimePolicyCheck.message, mimePolicyCheck.status);
    }
    if (mimePolicyCheck.ok === false && mimePolicyCheck.code === 'POLICY_SOURCE_DENIED') {
      return apiError(mimePolicyCheck.code, mimePolicyCheck.message, mimePolicyCheck.status);
    }
    if (mimePolicyCheck.ok === false && mimePolicyCheck.code === 'POLICY_STORAGE_DENIED') {
      return apiError(mimePolicyCheck.code, mimePolicyCheck.message, mimePolicyCheck.status);
    }

    // Strict remote fetch (SSRF hardening, streaming size cap).
    // A cross-storage dedup hit performs no GitHub write, so retain the API's
    // historical import limit for those lookups; cap a miss before storing.
    const contentsWrite = storage === 'github' && !deduplicate && getGitHubConfig(env).mode === 'contents';
    const storageMax = contentsWrite ? GITHUB_CONTENTS_UPLOAD_LIMIT : STORAGE_LIMITS[storage]?.maxBytes;
    const fetched = await fetchRemoteStrict(rawUrl, Math.min(maxBytes, storageMax ?? maxBytes));
    const sizeBytes = fetched.image.size;

    // MIME sniff (magic bytes win; SVG rejected by default).
    const mime = resolveImportMime(fetched.image.head, fetched.contentType, new URL(fetched.finalUrl.href).pathname);

    // Exact MIME policy check.
    const exactMimeCheck = checkUploadPolicy(token, { storage, mime, sizeBytes, folderPath, request });
    if (exactMimeCheck.ok === false) {
      return apiError(exactMimeCheck.code, exactMimeCheck.message, exactMimeCheck.status);
    }

    const sha256 = await fetched.image.sha256();

    // Content dedup (requirement #11).
    if (deduplicate) {
      /** @type {Awaited<ReturnType<typeof findDuplicate>>} */
      let hit;
      try {
        // 源读取后重新核对当前 D1 权威，查询 content_sha（90 天窗口），不回落旧 KV。
        // 命中后还原成 `existing` 的原形状：
        //   · directId = kvKey（/file/<kvKey> 直接可用）
        //   · fileId   = 剥离存储前缀后的裸 ID（与 dispatcher 的返回一致）
        hit = await findDuplicate(env, sha256, {
          ttlSeconds: DEDUP_TTL_SECONDS,
          strictD1: true,
          folderPath: token?.policies?.folderPrefix ? folderPath : undefined,
        });
      } catch {
        // The source has been read to compute its digest, but no target
        // provider write has started. A failed lookup is not a miss.
        return apiError('DEDUP_INDEX_UNAVAILABLE', 'Content deduplication is temporarily unavailable. Retry the same request.', 503,
          { retryable: true }, { 'Retry-After': '1' });
      }
      const existing = hit?.kvKey
        ? {
            fileId: deriveIndexId(hit.kvKey),
            directId: hit.kvKey,
            fileName: hit.fileName,
            size: hit.size,
            mime: hit.mime,
            storage: hit.storage,
          }
        : null;
      if (existing?.directId) {
        const origin = new URL(request.url).origin;
        return apiSuccess({
          data: {
            file: {
              id: existing.fileId,
              name: existing.fileName,
              size: Number(existing.size || sizeBytes),
              mime: existing.mime || mime,
              sha256,
              storage: existing.storage || storage,
            },
            links: {
              download: `${origin}/file/${encodeURIComponent(existing.directId)}`,
              share: null,
            },
            source: { url: fetched.finalUrl.href },
            deduplicated: true,
          },
        });
      }
    }

    // An explicit existing D1 match above needs no new provider write.
    // Otherwise this single-object import must be able to publish a usable
    // Telegram file reference before sending its bytes to the channel.
    if (storage === 'telegram' && !canPublishTelegramDirectUpload(env)) {
      return apiError('TELEGRAM_METADATA_REQUIRED', TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE, 409);
    }

    // File name: custom > upstream basename.
    let fileName = customFileName;
    if (!fileName) {
      const upstream = decodeURIComponent((new URL(fetched.finalUrl.href).pathname.split('/').pop() || '').split('?')[0]);
      fileName = upstream || `import_${Date.now()}.${getExtensionFromMime(mime)}`;
    }
    if (!fileName.includes('.')) {
      fileName = `${fileName}.${getExtensionFromMime(mime)}`;
    }

    const uploadResult = await storeImage(env, storage, {
      image: fetched.image, sha256, contentSha: deduplicate ? sha256 : undefined,
      mime,
      fileName,
      extension: fileName.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin',
      fileSize: sizeBytes,
      folderPath,
    });

    // Record dedup index.
    // D1 可用时无需登记：`content_sha` 列随记录一起落库，本身就是索引。
    if (deduplicate) {
      try {
        await recordDuplicate(env, sha256, {
          fileId: uploadResult.fileId,
          directId: uploadResult.directId,
          storage,
          fileName,
          mime,
          size: sizeBytes,
          createdAt: Date.now(),
        }, { ttlSeconds: DEDUP_TTL_SECONDS });
      } catch { /* dedup index write failure is non-fatal */ }
    }

    const origin = new URL(request.url).origin;
    return apiSuccess({
      data: {
        file: {
          id: uploadResult.fileId,
          name: fileName,
          size: sizeBytes,
          mime,
          sha256,
          storage,
        },
        links: {
          download: `${origin}/file/${encodeURIComponent(uploadResult.directId)}`,
          share: null,
        },
        source: { url: fetched.finalUrl.href },
        deduplicated: false,
      },
    }, 201);
  } catch (error) {
    if (error instanceof BufferedProviderError) return apiError('UPLOAD_FAILED', error.message, 502);
    if (error instanceof ImportError) {
      return apiError(error.code, error.message, error.status);
    }
    console.error('Import failed:', error?.message || error);
    return apiError('IMPORT_FAILED', error?.message ? String(error.message).slice(0, 300) : 'Import failed.', 500);
  }
}

export async function onRequest(context) {
  return apiError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
}
