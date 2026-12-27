// @ts-check
import { STORAGE_MODES } from '../../utils/storage-capabilities.js';
import { readUploadForm, UploadBodyTooLarge } from '../../utils/upload-body.js';
import { MAX_IN_MEMORY_ASSEMBLY } from '../../utils/chunk-limits.js';
import { fingerprintUploadIdentity, findVerifiedLegacyDedupReceipt } from '../../utils/upload-idempotency-identity.js';
import { onRequestPost as uploadInternal } from '../../upload.js';
import { hasTelegramSigningSecret, parseSignedTelegramFileId, shouldUseSignedTelegramLinks, shouldWriteTelegramMetadata } from '../../utils/telegram.js';
import { checkUploadPolicy } from '../../utils/policy-enforce.js';
import { apiError, buildAbsoluteUrl, parsePositiveInt } from '../../utils/api-v1.js';
import { putRecordIndex, putKvFileMetadata } from '../../utils/file-record.js';
import { normalizeFolderPath } from '../../utils/file-list.js';
import { findDuplicate, recordDuplicate } from '../../utils/dedup-index.js';
import { isD1Enabled } from '../../utils/metadata-d1.js';
import { shouldWriteKvLegacy } from '../../utils/runtime-config.js';
import { findShareSlugOwner } from '../../utils/share-options.js';
import { persistUploadMetadata } from '../../utils/upload-record.js';
import {
  begin as beginIdempotency,
  complete as completeIdempotency,
  release as releaseIdempotency,
} from '../../utils/idempotency.js';

// 保留分享元数据登记使用的原有存储前缀集合。
const STORAGE_PREFIXES = ['r2:', 's3:', 'discord:', 'hf:', 'webdav:', 'github:', 'img:', 'vid:', 'aud:', 'doc:', ''];
const SHARE_SLUG_KEY_PREFIX = 'share_slug:';
const DEDUP_TTL_SECONDS = 90 * 24 * 3600;
const DEDUP_MAX_INLINE_BYTES = 25 * 1024 * 1024; // pre-upload dedup only for small files

async function sha256HexBuffer(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function persistUploadSideEffects(env, contentSha256, info) {
  if (!env?.img_url) return;
  // D1 可用时无需登记：`content_sha` 列随记录一起落库，本身就是索引。
  // 只有 D1 未绑定（回滚态）才写 KV，否则白白消耗 1000 次/天的写额度。
  if (contentSha256) {
    try {
      await recordDuplicate(env, contentSha256, {
        publicId: info.publicId,
        fileName: info.fileName,
        size: info.fileSize,
        mime: info.mime,
        storage: info.storageType,
        uploadedAt: new Date(info.uploadedAt || Date.now()).toISOString(),
      }, { ttlSeconds: DEDUP_TTL_SECONDS });
    } catch { /* dedup index failures are non-fatal */ }
  }
}

function normalizeStorageType(name = '', metadata = {}) {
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

function randomString(length) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let output = '';
  for (let i = 0; i < length; i += 1) {
    output += chars[bytes[i] % chars.length];
  }
  return output;
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function buildLegacyUploadRequestHash(formData, file, url, requiresCurrentSettings) {
  const options = [];
  for (const [key, value] of formData.entries()) {
    if (key === 'file') continue;
    options.push({
      source: 'form',
      key,
      value: typeof value === 'string'
        ? value
        : { name: value.name || '', size: value.size || 0, type: value.type || '' },
    });
  }
  for (const [key, value] of url.searchParams.entries()) {
    options.push({ source: 'query', key, value });
  }
  options.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  // Keep this exact historical hash for checking a completed dedup receipt.
  // It is never sufficient to claim a new content-bound idempotency lease.
  return sha256Hex(JSON.stringify({
    file: { name: file.name || '', size: file.size || 0, type: file.type || '' },
    options,
    // Older successful responses may refer to a file without the requested directory or share settings.
    ...(requiresCurrentSettings ? { settingsVersion: 2 } : {}),
  }));
}

function uploadJsonResponse(body, status = 200, replayed = false) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(replayed ? { 'Idempotency-Replayed': 'true' } : {}),
    },
  });
}

function sanitizeSlug(rawValue = '') {
  const normalized = String(rawValue || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return normalized.slice(0, 64);
}

/**
 * 写入上传相关的分享元数据 + 内容指纹。
 *
 * 带分享设置的上传从存储分支直接调用这里，一次登记文件和分享设置。
 */
export async function applyApiUploadMetadata(env, key, originalMetadata, options = {}) {
  if (!env?.img_url || !key) return;

  const nextMetadata = {
    ...(originalMetadata || {}),
  };
  const oldSlug = sanitizeSlug(originalMetadata?.shareSlug || '');

  // 内容指纹随元数据一起落库。
  //
  // 为什么必须在这里写：D1 的 `files.content_sha` 列取自
  // `metadata.contentSha || metadata.sha256`（见 metadata-d1.js 的
  // metadataToColumns），而 `content_sha` 上的查询索引正是去重查询的
  // 依据。此前 SHA-256 只在「预检分支」里算了一次、用完即弃，从未写回元
  // 数据 —— 于是**首次上传的 D1 行 content_sha 恒为 NULL**，第二次传同
  // 一份内容时查不到任何记录，去重永远不会命中（`--dedupe` 形同虚设）。
  //
  // 只在本次真的算出了指纹时才写，避免把已有的指纹擦成 undefined。
  if (options.contentSha) {
    nextMetadata.contentSha = options.contentSha;
  }

  const expiresIn = parsePositiveInt(options.expiresIn, { defaultValue: 0, min: 1, max: 3650 * 24 * 3600 });
  if (expiresIn > 0) {
    nextMetadata.shareExpiresAt = Date.now() + expiresIn * 1000;
  }

  const slug = sanitizeSlug(options.slug);
  if (slug) {
    nextMetadata.shareSlug = slug;
  }

  const password = String(options.password || '');
  if (password) {
    const salt = randomString(12);
    const hash = await sha256Hex(`${salt}:${password}`);
    nextMetadata.sharePasswordSalt = salt;
    nextMetadata.sharePasswordHash = hash;
  }

  if (slug) {
    const existing = await findShareSlugOwner(env, slug);
    if (existing && existing !== key) {
      throw new Error('自定义短链标识已被占用。');
    }
  }

  const hasShareSettings = Boolean(password || expiresIn || slug);
  const requiresD1 = hasShareSettings && isD1Enabled(env);
  if (requiresD1) {
    const result = await putRecordIndex(env, key, { prefixes: STORAGE_PREFIXES, metadata: nextMetadata });
    if (!result?.ok) {
      if (/unique constraint failed: files\.share_slug/i.test(result?.error || '')) {
        throw new Error('自定义短链标识已被占用。');
      }
      throw new Error('D1 分享设置写入失败。');
    }
  }

  const writtenToKv = await putKvFileMetadata(env, key, nextMetadata);
  if (!requiresD1) {
    await putRecordIndex(env, key, { prefixes: STORAGE_PREFIXES, metadata: nextMetadata });
    if (hasShareSettings && !writtenToKv) {
      throw new Error('KV 分享设置写入失败。');
    }
  }

  if (writtenToKv && slug && oldSlug && oldSlug !== slug) {
    await env.img_url.delete(`${SHARE_SLUG_KEY_PREFIX}${oldSlug}`);
  }
  if (writtenToKv && slug) {
    await env.img_url.put(`${SHARE_SLUG_KEY_PREFIX}${slug}`, key, {
      metadata: {
        fileId: key,
        updatedAt: Date.now(),
      },
    });
  }

  return nextMetadata;
}

function extractUploadResultId(payload) {
  if (Array.isArray(payload)) {
    const src = payload[0]?.src;
    if (!src) return '';
    return String(src).replace(/^\/file\//, '');
  }

  if (payload && typeof payload === 'object' && payload.src) {
    return String(payload.src).replace(/^\/file\//, '');
  }

  return '';
}

function mapMimeType(fileName = '', fallback = 'application/octet-stream') {
  const extension = String(fileName || '').split('.').pop()?.toLowerCase();
  const map = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    flac: 'audio/flac',
    txt: 'text/plain',
    json: 'application/json',
    pdf: 'application/pdf',
  };
  return map[extension] || fallback;
}

function resolveUploadErrorStatus(status, message) {
  if (status === 413) return 413;
  const text = String(message || '').toLowerCase();
  if (text.includes('size limit') || text.includes('too large') || text.includes('limit exceeded')) {
    return 413;
  }
  if (status >= 400 && status < 600) return status;
  return 500;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const apiToken = context.data?.apiToken || null;
  const idempotencyKey = String(request.headers.get('Idempotency-Key') || '').trim().slice(0, 200);

  let formData;
  try {
    formData = await readUploadForm(request);
  } catch (error) {
    if (error instanceof UploadBodyTooLarge) return apiError('FILE_TOO_LARGE', '上传体积超过直传上限。', 413);
    return apiError('BAD_REQUEST', '请求必须使用 multipart/form-data 格式。', 400);
  }

  const file = formData.get('file');
  if (!file || typeof file === 'string') {
    return apiError('VALIDATION_ERROR', '缺少必填字段 "file"。', 400);
  }

  const url = new URL(request.url);
  const storage = String(formData.get('storage') || url.searchParams.get('storage') || formData.get('storageMode') || '')
    .trim().toLowerCase() || 'telegram';
  if (!STORAGE_MODES.includes(storage)) {
    return apiError('VALIDATION_ERROR', '不支持的存储类型。', 400);
  }
  const password = String(formData.get('password') || url.searchParams.get('password') || '');
  const expiresIn = String(formData.get('expires_in') || url.searchParams.get('expires_in') || '').trim();
  const slug = String(formData.get('slug') || url.searchParams.get('slug') || '');
  const normalizedSlug = sanitizeSlug(slug);
  if (slug && !normalizedSlug) {
    return apiError('VALIDATION_ERROR', '字段 "slug" 只能包含字母、数字、下划线或短横线。', 400);
  }

  if (expiresIn && (!/^\d+$/.test(expiresIn) || !Number.isSafeInteger(Number(expiresIn)))) {
    return apiError('VALIDATION_ERROR', '有效期必须是整数。', 400);
  }
  const shareOptions = { password, expiresIn, slug: normalizedSlug };
  const hasShareSettings = Boolean(password || expiresIn || normalizedSlug);

  const folderPath = normalizeFolderPath(
    formData.get('folderPath') || formData.get('folder') || url.searchParams.get('folderPath') || url.searchParams.get('folder')
  );
  const deduplicate = String(formData.get('deduplicate') || url.searchParams.get('deduplicate') || '').toLowerCase() === 'true';
  const policyCheck = checkUploadPolicy(apiToken, {
    storage,
    mime: file.type || mapMimeType(file.name, ''),
    sizeBytes: file.size,
    folderPath,
    request,
  });
  if (policyCheck.ok === false) {
    return apiError(policyCheck.code, policyCheck.message, policyCheck.status);
  }

  function uploadAborted() {
    return apiError('UPLOAD_ABORTED', '已取消本次上传请求，请保留原 Idempotency-Key；如已有未确认上传，先核对原回执。', 408);
  }
  if (idempotencyKey && request.signal.aborted) return uploadAborted();
  if (idempotencyKey && file.size > MAX_IN_MEMORY_ASSEMBLY) {
    return apiError('FILE_TOO_LARGE', '上传体积超过直传上限。', 413);
  }

  // ==========================================================================
  // 内容指纹：用于去重和元数据；S3 也可用它为同一个 File 的正文签名
  // ==========================================================================
  //
  // 此前 SHA-256 只在「需要去重预检」时才计算，且算完即弃。这带来两个后果：
  //
  //   1. 不带 `deduplicate` 的上传**从不记录指纹** → 之后拿同一份内容来查重
  //      也查不到（索引里根本没这条）;
  //   2. 带 `deduplicate` 首次上传时同样没写回元数据 → D1 的 `content_sha`
  //      列留空 → 第二次上传依旧查不到。两条路叠加，去重实际永不命中。
  //
  // 因此改为**指纹始终计算并落库**（受下面同一个体积闸门约束），
  // 只是「要不要拿它去查重」仍由 `deduplicate` 决定。这样：
  //   · 首次上传无论是否带 `deduplicate`，指纹都进了索引；
  //   · 后续任何一次带 `deduplicate` 的上传都能命中。
  //
  // 体积闸门（`DEDUP_MAX_INLINE_BYTES = 25MB`）是刻意的：要把整个文件读进
  // 内存才能算哈希，对大文件做这件事会吃掉 Worker 的内存预算，收益（省一次
  // 上传）也远不如小文件场景明显。
  let contentSha256 = '', identitySha256 = '', legacyMetadataHash = '', requestHash = '';
  let s3Body;
  // A file with new share settings needs an independent record, never a dedup hit.
  if (!hasShareSettings && file.size > 0 && file.size <= DEDUP_MAX_INLINE_BYTES && env?.img_url) {
    try {
      const bytes = await file.arrayBuffer();
      contentSha256 = await sha256HexBuffer(bytes);
      // Reuse only a digest of this exact immutable native multipart File.
      if (typeof File === 'function' && file instanceof File && file.arrayBuffer === File.prototype.arrayBuffer &&
          bytes instanceof ArrayBuffer && bytes.byteLength === file.size) {
        if (idempotencyKey) identitySha256 = contentSha256;
        if (storage === 's3') s3Body = bytes;
      }
    } catch {
      contentSha256 = '';
    }
  }

  if (idempotencyKey) {
    try {
      // No-Key uploads do not run this extra pass. Ordinary small files reuse
      // the existing dedup/S3 digest; other explicit keys hash the native stream.
      identitySha256 ||= await fingerprintUploadIdentity(file, request.signal, DEDUP_MAX_INLINE_BYTES);
      request.signal.throwIfAborted();
      legacyMetadataHash = await buildLegacyUploadRequestHash(formData, file, url,
        hasShareSettings || folderPath || apiToken?.policies?.folderPrefix);
      requestHash = await sha256Hex(JSON.stringify({ version: 'upload-content-v1', metadataHash: legacyMetadataHash,
        contentSha256: identitySha256 }));
      request.signal.throwIfAborted();
    } catch {
      if (request.signal.aborted) return uploadAborted();
      return apiError('IDEMPOTENCY_CONTENT_UNAVAILABLE', '暂无法确认请求文件的完整内容。请保留原 Idempotency-Key；如曾发起上传，先核对原回执。', 503,
        { retryable: true });
    }
  }

  const idempotencyContext = {
    tokenId: apiToken?.id || 'anon',
    key: idempotencyKey,
    requestHash,
  };
  function idempotencyUnavailable(resultUnknown = false) {
    return apiError('D1_UNAVAILABLE', resultUnknown
      ? '上传幂等回执暂无法确认，请保留原 Idempotency-Key，先核对文件列表，不要重新上传。'
      : '上传幂等状态暂不可用，请保留原 Idempotency-Key 并稍后重试。', 503);
  }
  /** @type {Awaited<ReturnType<typeof beginIdempotency>>|null} */
  let idempotency = null;
  try {
    if (idempotencyKey) idempotency = await beginIdempotency(env, idempotencyContext);
  } catch (error) {
    if (error?.code === 'D1_UNAVAILABLE') return idempotencyUnavailable();
    throw error;
  }
  if (idempotency?.state === 'completed') {
    return uploadJsonResponse(idempotency.body, idempotency.status, true);
  }
  if (idempotency?.state === 'conflict') {
    if (deduplicate && idempotency.backend === 'd1') {
      // Historical ordinary receipts have no immutable content proof. A
      // verified old explicit-dedup receipt may replay, never acquire or send.
      try {
        const previous = await findVerifiedLegacyDedupReceipt(env, {
          tokenId: idempotencyContext.tokenId, key: idempotencyKey,
          metadataHash: legacyMetadataHash, contentSha256: identitySha256, size: file.size,
        });
        if (previous) return uploadJsonResponse(previous, 200, true);
      } catch { return idempotencyUnavailable(); }
    }
    return apiError('IDEMPOTENCY_CONFLICT', '同一 Idempotency-Key 不能用于不同请求；若原回执来自旧版且无法确认内容，请保留原键并先核对文件，不要盲目换键重传。', 409);
  }
  if (idempotency?.state === 'processing') {
    return apiError('IDEMPOTENCY_IN_PROGRESS', '相同 Idempotency-Key 的上传正在进行中。', 409);
  }

  let idempotencySettled = false;
  let idempotencyProviderStarted = false;
  let canceledBeforeStorage = false;
  let idempotencyReceiptAttempted = false;
  const d1Lease = idempotency?.state === 'acquired' && idempotency.backend === 'd1';
  // A lost completion response may be committed. Never turn it into a fresh
  // provider write or release the processing lease on the way out.
  /** @param {unknown} body @param {number} [status] @returns {Promise<Response|null>} */
  async function settleIdempotency(body, status = 200) {
    if (idempotency?.state !== 'acquired') return null;
    if (d1Lease) idempotencyReceiptAttempted = true;
    try {
      const result = await completeIdempotency(env, { ...idempotencyContext, lease: idempotency.lease, body, status });
      if (d1Lease && result.ok !== true) return idempotencyUnavailable(true);
      idempotencySettled = true;
      return null;
    } catch (error) {
      if (d1Lease) return idempotencyUnavailable(true);
      throw error;
    }
  }

  async function unknownUploadReceipt() {
    const response = apiError('UPLOAD_RESULT_UNKNOWN',
      '存储可能已接收文件，但缺少可确认的上传回执。请先核对原任务和存储，不要自动重传。', 409, { retryable: false });
    if (idempotency?.state === 'acquired') {
      // The provider may have written successfully. Do not release the lease
      // in finally even if saving the non-success snapshot itself is uncertain.
      idempotencySettled = true;
      try {
        await completeIdempotency(env, { ...idempotencyContext, lease: idempotency.lease,
          status: response.status, body: await response.clone().json() });
      } catch {
        // Preserve the existing processing reservation; recovery follows the
        // existing idempotency lifetime and requires reconciliation, not resend.
      }
    }
    return response;
  }

  try {
    if (idempotencyKey && request.signal.aborted) return uploadAborted();
    // A finished task can be replayed after configuration changes. Only a
    // new request needs the current configuration to register share settings.
    if (hasShareSettings && (
      !env?.img_url?.put ||
      (storage === 'telegram' && !shouldWriteTelegramMetadata(env)) ||
      (!isD1Enabled(env) && !await shouldWriteKvLegacy(env))
    )) {
      return apiError('SHARE_METADATA_UNAVAILABLE', '当前存储配置无法保存分享设置。', 409);
    }

    if (normalizedSlug && await findShareSlugOwner(env, normalizedSlug)) {
      return apiError('SLUG_CONFLICT', '自定义短链标识已被占用。', 409);
    }

    // 去重预检：只有显式要求时才查（查重本身很便宜，但语义上该由调用方决定）。
    if (deduplicate && contentSha256) {
      /** @type {Awaited<ReturnType<typeof findDuplicate>>} */
      let hit;
      try {
        // 重新核对当前 D1 权威后查询 content_sha（90 天窗口），不回落旧 KV。
        // 命中后统一成 `existing` 的原形状，下面拼响应的代码无需改动。
        hit = await findDuplicate(env, contentSha256, {
          ttlSeconds: DEDUP_TTL_SECONDS,
          strictD1: true,
          folderPath: apiToken?.policies?.folderPrefix ? folderPath : undefined,
        });
      } catch {
        // No provider has been dispatched. The outer finally releases only
        // this request's acquired idempotency lease; completed replays above
        // never perform this lookup.
        return apiError('DEDUP_INDEX_UNAVAILABLE', '内容查重暂不可用，请稍后重试同一请求。', 503,
          { retryable: true }, { 'Retry-After': '1' });
      }
      const existing = hit?.kvKey
        ? {
            publicId: hit.kvKey,
            fileName: hit.fileName,
            size: hit.size,
            mime: hit.mime,
            storage: hit.storage,
            uploadedAt: hit.uploadedAt,
          }
        : null;
      if (existing?.publicId) {
        const dedupBody = {
          success: true,
          file: {
            id: existing.publicId,
            name: existing.fileName || file.name,
            size: Number(existing.size || file.size),
            type: existing.mime || file.type || mapMimeType(file.name, 'application/octet-stream'),
            storage: existing.storage || storage || 'telegram',
            uploadedAt: existing.uploadedAt || new Date().toISOString(),
            sha256: contentSha256,
          },
          links: {
            download: buildAbsoluteUrl(request, `/file/${encodeURIComponent(existing.publicId)}`),
            share: buildAbsoluteUrl(request, `/s/${encodeURIComponent(existing.publicId)}`),
            delete: buildAbsoluteUrl(request, `/api/v1/file/${encodeURIComponent(existing.publicId)}`),
          },
          deduplicated: true,
        };
        const unsettled = await settleIdempotency(dedupBody);
        if (unsettled) return unsettled;
        return uploadJsonResponse(dedupBody);
      }
    }

    // A brand-new unsigned Telegram file without registration has no
    // usable file record in this D1+KV deployment. An existing completed
    // task or an explicit dedup hit above needs no further provider send.
    const telegramMetadataDisabled = storage === 'telegram' && !shouldWriteTelegramMetadata(env);
    if (telegramMetadataDisabled && (!shouldUseSignedTelegramLinks(env) || !hasTelegramSigningSecret(env))) {
      return apiError('TELEGRAM_METADATA_REQUIRED',
        'Telegram 元数据写入已关闭且未配置可用的签名直链。请启用元数据写入，或配置签名直链后再上传。', 409);
    }
    // Capture what this admitted send must confirm, not the state discovered
    // by probing older records after a provider has received the bytes.
    const expectsMetadata = hasShareSettings || (Boolean(env?.img_url) && !telegramMetadataDisabled);

    formData.set('storageMode', storage);
    formData.set('folderPath', folderPath);
    /** @type {{ key:string, record:{metadata:Awaited<ReturnType<typeof applyApiUploadMetadata>>} }|undefined} */
    let storedRecord;
    /** @type {unknown} */
    let metadataError;
    if (idempotencyKey && request.signal.aborted) return uploadAborted();
    const uploadResponse = await uploadInternal(context, {
      parsedForm: formData,
      ...(d1Lease ? { beforeStorage: () => {
        if (request.signal.aborted) {
          canceledBeforeStorage = true;
          request.signal.throwIfAborted();
        }
        idempotencyProviderStarted = true;
      } } : {}),
      s3Fingerprint: storage === 's3' && contentSha256 ? { file, sha256: contentSha256, body: s3Body } : undefined,
      writeMetadata: async (targetEnv, key, originalMetadata) => {
        try {
          // Register the original file identity and content fingerprint together.
          // Do not look up or rewrite the newly published record afterwards.
          const metadata = hasShareSettings
            ? await applyApiUploadMetadata(targetEnv, key, originalMetadata, shareOptions)
            : { ...originalMetadata, ...(contentSha256 ? { contentSha: contentSha256 } : {}) };
          if (!hasShareSettings) await persistUploadMetadata(targetEnv, key, metadata, { requireRegistered: true });
          storedRecord = { key, record: { metadata } };
        } catch (error) {
          metadataError = error;
          throw error;
        }
      },
    });
    if (canceledBeforeStorage && !idempotencyProviderStarted) return uploadAborted();
    if (metadataError) {
      if (typeof metadataError === 'object' && 'message' in metadataError &&
          typeof metadataError.message === 'string' && metadataError.message.includes('已被占用')) {
        return apiError('SLUG_CONFLICT', '自定义短链标识已被占用。', 409);
      }
      return apiError('UPLOAD_METADATA_FAILED', hasShareSettings ? '写入上传分享设置失败。' : '写入上传元数据失败。', 500);
    }

    let uploadPayload = null;
    try {
      uploadPayload = await uploadResponse.clone().json();
    } catch {
      uploadPayload = null;
    }

    if (!uploadResponse.ok) {
      const message = uploadPayload?.error || uploadPayload?.message || '上传失败。';
      const status = resolveUploadErrorStatus(uploadResponse.status || 500, message);
      if (uploadPayload?.code === 'TG_RATE_LIMITED') {
        // A confirmed Telegram rate rejection (or pre-dispatch cooldown)
        // did not send a file. Keep the existing same-key retry behavior.
        idempotencyProviderStarted = false;
        return apiError('TG_RATE_LIMITED', message, 429, { retryAfter: uploadPayload.retryAfter },
          { 'Retry-After': String(uploadPayload.retryAfter) });
      }
      if (uploadPayload?.code === 'TG_RESULT_UNKNOWN') {
        const response = apiError('TG_RESULT_UNKNOWN', message, 409);
        const unsettled = await settleIdempotency(await response.clone().json(), response.status);
        if (unsettled) return unsettled;
        return response;
      }
      const code = status === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED';
      return apiError(code, message, status);
    }

    const publicId = extractUploadResultId(uploadPayload);
    if (!publicId || (expectsMetadata && !storedRecord?.record.metadata)) {
      return await unknownUploadReceipt();
    }

    // A signed-only Telegram response deliberately lacks a managed record.
    // Other successful registered uploads use the exact writer receipt;
    // a historical KV record (or a D1 hit for an older upload) is not proof
    // of the just-completed metadata registration.
    const signedTelegram = await parseSignedTelegramFileId(publicId, env);
    const skipTelegramMetadata = telegramMetadataDisabled && !storedRecord?.record.metadata;
    if (skipTelegramMetadata && !signedTelegram) return await unknownUploadReceipt();
    const lookup = storedRecord;
    const metadata = lookup?.record?.metadata || {};

    const canonicalId = lookup?.key || publicId;
    const fileName = metadata.fileName || file.name || signedTelegram?.fileName || canonicalId;
    const fileSize = Number(metadata.fileSize || signedTelegram?.fileSize || file.size || 0);
    const uploadedAtValue = Number(metadata.TimeStamp || signedTelegram?.timestamp || Date.now());
    const shareSlug = lookup?.key
      ? (sanitizeSlug(metadata.shareSlug || '') || normalizedSlug)
      : '';
    const shareId = shareSlug || publicId;
    const responseBody = {
      success: true,
      file: {
        id: canonicalId,
        name: fileName,
        size: fileSize,
        type: mapMimeType(fileName, file.type || 'application/octet-stream'),
        storage: normalizeStorageType(canonicalId, metadata),
        uploadedAt: new Date(uploadedAtValue).toISOString(),
      },
      links: {
        download: buildAbsoluteUrl(request, `/file/${encodeURIComponent(publicId)}`),
        share: buildAbsoluteUrl(request, `/s/${encodeURIComponent(shareId)}`),
        delete: skipTelegramMetadata
          ? null
          : buildAbsoluteUrl(request, `/api/v1/file/${encodeURIComponent(canonicalId)}`),
      },
    };

    await persistUploadSideEffects(env, contentSha256, {
      publicId,
      fileName,
      fileSize,
      mime: responseBody.file.type,
      storageType: responseBody.file.storage,
      uploadedAt: uploadedAtValue,
    });

    const unsettled = await settleIdempotency(responseBody);
    if (unsettled) return unsettled;
    return uploadJsonResponse(responseBody);
  } finally {
    // Only a definitely pre-storage failure (or confirmed rejection) may
    // release a D1 lease. The existing legacy no-D1 behavior is unchanged.
    if (idempotency?.state === 'acquired' && !idempotencySettled &&
        !idempotencyProviderStarted && !idempotencyReceiptAttempted) {
      try {
        await releaseIdempotency(env, { ...idempotencyContext, lease: idempotency.lease });
      } catch (error) {
        if (d1Lease && error?.code === 'D1_UNAVAILABLE') return idempotencyUnavailable();
        throw error;
      }
    }
  }
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return apiError('METHOD_NOT_ALLOWED', '请求方法不被允许。', 405);
  }
  return onRequestPost(context);
}

