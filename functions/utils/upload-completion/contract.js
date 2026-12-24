// @ts-check

import { buildShareSummary } from '../share-options.js';
import { isSampledUpload } from '../upload-integrity.js';
import { isS3NativeTask } from '../s3-native-upload.js';
import {
  DISCORD_UPLOAD_LIMIT, HUGGINGFACE_UPLOAD_LIMIT, MAX_FILE_SIZE_R2, MAX_FILE_SIZE_S3_NATIVE,
  MAX_IN_MEMORY_ASSEMBLY, TELEGRAM_CHUNKED_MAX_FILE_SIZE, TELEGRAM_WEB_UPLOAD_LIMIT,
} from '../chunk-limits.js';

/** @typedef {import('../metadata-d1.js').FileMetadata} FileMetadata */
/** @typedef {import('../core-contracts.js').PartProof} CompletionPartReceipt */
/** @typedef {{fileId?: string, completionSha256?: string|null, body?: unknown}} CompletionReceipt */
/** @typedef {{fileName: string, fileSize: number|string}} CompletionFile */
/** @typedef {{success: true, src: string, fileName: string, fileSize: number|string} & Partial<NonNullable<ReturnType<typeof buildShareSummary>>>} CompletionResponse */
/** @typedef {{ok: true, status?: never, code?: never, message?: never} | {ok: false, status: number, code: string, message: string}} CompletionTargetValidation */

/**
 * Actual provider preparation result, before registration and the durable
 * completion receipt. A Response is terminal (failure, conflict or replay).
 * @template {object} Extra
 * @typedef {{metadataKey: string, responseFileKey: string, extraMetadata: Extra}} PreparedPublication
 */
/**
 * Coordinates validated by complete.js. Branches consume only their own
 * task shape; null checksums are allowed on older non-sampled uploads.
 * @template {object} Task
 * @typedef {{uploadId: string, ownerId: string, taskData: Task, totalChunks: number,
 *   fileSizeNum: number, expectedChecksums: string[]|null, completionSha256: string|null}} PreparationJob
 */

/**
 * @param {unknown} body JSON-serializable control payload or a persisted receipt body.
 * @param {number} [status]
 * @returns {Response}
 */
export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * @param {number[]} missingChunks Zero-based indexes for missing or mismatched receipts.
 * @returns {Response} Retryable 409 without publishing the file.
 */
export function integrityRepairResponse(missingChunks) {
  return jsonResponse(/** @satisfies {import('../core-contracts.js').MissingPartError} */ ({
    error: '部分分片的 SHA-256 回执缺失或不匹配',
    code: 'CHUNKS_INCOMPLETE',
    missingChunks,
    retryable: true,
  }), 409);
}

/**
 * Match stored proofs to client checksums in part-number order. Preserve
 * provider-specific fields on the verified part objects.
 * @template {CompletionPartReceipt} T
 * @param {T[]} parts Stored receipts with one-based part numbers.
 * @param {readonly string[]} expectedChecksums Requested checksum manifest in file order.
 * @returns {{parts: T[], response?: never} | {response: Response, parts?: never}}
 */
export function verifyPartReceipts(parts, expectedChecksums) {
  const byNumber = new Map(parts.map(part => [part.partNumber, part]));
  const verified = [];
  const missing = [];
  for (let i = 0; i < expectedChecksums.length; i++) {
    const part = byNumber.get(i + 1);
    if (part?.sha256 === expectedChecksums[i]) verified.push(part);
    else missing.push(i);
  }
  return missing.length ? { response: integrityRepairResponse(missing) } : { parts: verified };
}

/** @returns {Response} Conflict: a completed candidate belongs to different file bytes. */
export function contentChangedResponse() {
  return jsonResponse({ error: '候选上传已完成，但文件内容不同', code: 'UPLOAD_CONTENT_CHANGED' }, 409);
}

/**
 * @param {CompletionReceipt} receipt Persisted response, not a live task or publication claim.
 * @param {string|null} [completionSha256] Requested full part-manifest digest, required for sampled uploads.
 * @returns {Response} The saved body or a conflict if sampled content cannot be confirmed.
 */
export function replyToCompletionReceipt(receipt, completionSha256) {
  if (isSampledUpload(receipt.fileId) &&
      (!completionSha256 || receipt.completionSha256 !== completionSha256)) {
    return contentChangedResponse();
  }
  return jsonResponse(receipt.body || { error: '完成快照损坏' });
}

/**
 * @param {CompletionFile} task File name and size recorded by the upload.
 * @param {string} fileKey Published file key, not the upload task ID.
 * @param {FileMetadata|null} metadata Published metadata used for optional share summary.
 * @returns {CompletionResponse}
 */
export function buildCompletionResponse(task, fileKey, metadata) {
  return {
    success: true,
    src: `/file/${fileKey}`,
    fileName: task.fileName,
    fileSize: task.fileSize,
    ...(buildShareSummary(metadata, fileKey) || {}),
  };
}

/**
 * @param {string} storageMode Validated backend name.
 * @param {number} fileSize Byte length checked by the completion route.
 * @param {{storageMode?: string, chunkBackend?: string, uploadId?: string}|null} [taskData]
 * @returns {CompletionTargetValidation} Distinguishes native multipart from in-memory assembly limits.
 */
export function validateCompletionTarget(storageMode, fileSize, taskData = null) {
  if (storageMode === 'r2' && fileSize > MAX_FILE_SIZE_R2) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: `文件大小超过 ${formatBytes(MAX_FILE_SIZE_R2)} 上限`,
    };
  }
  if (storageMode === 's3' && isS3NativeTask(taskData)) {
    return fileSize <= MAX_FILE_SIZE_S3_NATIVE ? { ok: true } : {
      ok: false, status: 413, code: 'S3_FILE_TOO_LARGE', message: 'S3 原生分片文件超过上限',
    };
  }
  if (['s3', 'webdav', 'github'].includes(storageMode) && fileSize > MAX_IN_MEMORY_ASSEMBLY) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: `文件大小超过内存拼装上限 ${formatBytes(MAX_IN_MEMORY_ASSEMBLY)}`,
    };
  }
  if (storageMode === 'telegram') {
    if (taskData?.chunkBackend === 'telegram') {
      if (fileSize > TELEGRAM_CHUNKED_MAX_FILE_SIZE) {
        return {
          ok: false,
          status: 413,
          code: 'TELEGRAM_FILE_TOO_LARGE',
          message: `Telegram 虚拟分片单文件上限为 ${formatBytes(TELEGRAM_CHUNKED_MAX_FILE_SIZE)}。`,
        };
      }
    } else if (fileSize > TELEGRAM_WEB_UPLOAD_LIMIT) {
      return {
        ok: false,
        status: 400,
        code: 'TELEGRAM_CHUNK_UNSUPPORTED',
        message: 'Cloudflare Pages 上的 Telegram 网页上传仅适合 20MB 以内文件。',
      };
    }
  }
  if (storageMode === 'discord' && fileSize > DISCORD_UPLOAD_LIMIT) {
    return {
      ok: false,
      status: 413,
      code: 'DISCORD_FILE_TOO_LARGE',
      message: 'Discord 默认上传上限按 25MB 处理。',
    };
  }
  if (storageMode === 'huggingface' && fileSize > HUGGINGFACE_UPLOAD_LIMIT) {
    return {
      ok: false,
      status: 413,
      code: 'HUGGINGFACE_FILE_TOO_LARGE',
      message: 'HuggingFace 普通上传链路建议控制在 35MB 以内。',
    };
  }
  return { ok: true };
}

/**
 * @param {unknown} fileName Client-supplied name, coerced defensively.
 * @returns {string} Sanitized lowercase suffix; defaults to bin.
 */
export function getFileExtension(fileName) {
  const ext = String(fileName || '').split('.').pop()?.toLowerCase();
  if (!ext || ext === String(fileName || '').toLowerCase()) return 'bin';
  return ext.replace(/[^a-z0-9]/g, '') || 'bin';
}

/** @param {number} bytes @returns {string} */
export function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
}
