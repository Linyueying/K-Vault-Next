// @ts-check
import { findCommittedTelegramUpload, readTelegramUploadOutcome, telegramUploadFileKey, writeTelegramUploadOutcome } from '../telegram-upload-state.js';
import { listTelegramReceipts, pendingTelegramSendResponse } from '../telegram-permit.js';
import { buildTelegramDirectLink, shouldWriteTelegramMetadata } from '../telegram.js';
import { decodeTelegramPartRef } from '../chunk-state.js';
import { CHUNK_SIZE_TELEGRAM } from '../chunk-limits.js';
import { isSampledUpload } from '../upload-integrity.js';
import { cleanupCommittedTelegramTask } from './cleanup.js';
import { buildCompletionResponse, contentChangedResponse, jsonResponse, replyToCompletionReceipt, verifyPartReceipts } from './contract.js';

/** @typedef {import('../core-contracts.js').TelegramManifestPart} TelegramManifestPart */
/** @typedef {import('../core-contracts.js').TelegramManifestMetadata} TelegramManifestMetadata */
/** @typedef {import('./contract.js').CompletionFile & {ownerId: string, fileId?: string, chunkSize?: number, totalChunks?: number, folderPath?: string, telegramMessageId?: unknown}} TelegramTask */
/** @typedef {{replyToMessageId?: unknown, directLink: string, fileId: string, messageId?: unknown, fileName: string, fileSize: number|string}} ManifestNotice */
/** @typedef {import('./contract.js').PreparedPublication<TelegramManifestMetadata> & {telegramNoticePayload: ManifestNotice}} PreparedManifest */

// Called under the route's Telegram guard, retained through publication and
// cleanup. Virtual uploads build a manifest only; no provider byte reads.
/**
 * @param {import('./cleanup.js').CompletionCleanupContext & {env: import('../telegram-permit.js').TelegramReceiptBindings, request: Request}} context
 * @param {import('./contract.js').PreparationJob<TelegramTask>} job
 * @returns {Promise<Response|PreparedManifest>}
 */
export async function prepareTelegramManifest(context, job) {
  const { uploadId, ownerId, taskData, totalChunks, fileSizeNum, expectedChecksums, completionSha256 } = job;
  const { env, request } = context;
  const outcome = await readTelegramUploadOutcome(env, uploadId);
  if (outcome?.phase === 'done') return replyToCompletionReceipt(outcome, completionSha256);
  if (outcome?.phase === 'canceled') {
    return jsonResponse({ error: '上传任务已取消', code: 'UPLOAD_CANCELED' }, 409);
  }

  const responseFileKey = await telegramUploadFileKey(uploadId, taskData.fileName);
  const committed = await findCommittedTelegramUpload(env, uploadId, taskData.fileName);
  if (committed) {
    if (expectedChecksums && committed.completionSha256 !== completionSha256) return contentChangedResponse();
    const result = buildCompletionResponse(taskData, responseFileKey, committed);
    await writeTelegramUploadOutcome(env, uploadId, telegramDoneOutcome(taskData, result, completionSha256));
    await cleanupCommittedTelegramTask(context, uploadId, taskData);
    return jsonResponse(result);
  }

  const pendingSend = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
  if (pendingSend) return pendingSend;

  if (!shouldWriteTelegramMetadata(env)) {
    return jsonResponse(
      {
        error: 'Telegram 大文件虚拟分片需要开启元数据持久化（请勿将 TELEGRAM_METADATA_MODE 设为 off），无法写入分片清单。',
        code: 'TELEGRAM_METADATA_REQUIRED',
      },
      409
    );
  }

  const parts = await listTelegramReceipts(env, uploadId);
  if (expectedChecksums) {
    const verification = verifyPartReceipts(parts, expectedChecksums);
    if (verification.response) return verification.response;
  }
  const manifest = buildTelegramManifest(parts, taskData.chunkSize, totalChunks, fileSizeNum);
  if (manifest instanceof Response) return manifest;
  const { telegramChunks, nominalChunkSize } = manifest;

  if (!outcome) {
    await writeTelegramUploadOutcome(env, uploadId, { phase: 'finalizing', ownerId });
  }
  const firstChunk = telegramChunks[0];
  taskData.telegramMessageId = firstChunk.msgId || taskData.telegramMessageId;

  /** @type {TelegramManifestMetadata} */
  const extraMetadata = {
    telegramChunked: true, telegramChunkSize: nominalChunkSize, telegramChunks,
    telegramFileId: firstChunk.fileId,
    ...(firstChunk.msgId ? { telegramMessageId: firstChunk.msgId } : {}),
    signedLink: false,
  };

  const telegramNoticePayload = {
    replyToMessageId: firstChunk.msgId || undefined,
    directLink: buildTelegramDirectLink(
      env,
      responseFileKey,
      new URL(request.url).origin
    ),
    fileId: firstChunk.fileId,
    messageId: firstChunk.msgId || undefined,
    fileName: taskData.fileName,
    fileSize: taskData.fileSize,
  };
  return { metadataKey: responseFileKey, responseFileKey, extraMetadata, telegramNoticePayload };
}

/**
 * @param {readonly Pick<import('../chunk-state.js').PartReceipt, 'partNumber'|'etag'|'size'>[]} parts
 * @param {number|undefined} chunkSize
 * @param {number} totalChunks
 * @param {number} fileSizeNum
 * @returns {Response|{telegramChunks: TelegramManifestPart[], nominalChunkSize: number}}
 */
export function buildTelegramManifest(parts, chunkSize, totalChunks, fileSizeNum) {
  const byNumber = new Map(parts.map((part) => [part.partNumber, part]));
  const missingChunks = [];
  for (let i = 1; i <= totalChunks; i++) {
    if (!byNumber.has(i)) missingChunks.push(i - 1);
  }
  if (missingChunks.length) {
    return jsonResponse({
      error: `Telegram 缺少 ${missingChunks.length} 个已确认的分片`,
      code: 'CHUNKS_INCOMPLETE',
      missingChunks,
      retryable: true,
    }, 409);
  }

  const nominalChunkSize = Number(chunkSize) || CHUNK_SIZE_TELEGRAM;
  const telegramChunks = [];
  let totalSum = 0;

  for (let i = 1; i <= totalChunks; i += 1) {
    const part = byNumber.get(i);
    const ref = decodeTelegramPartRef(part?.etag);
    if (!part || !ref || !ref.fileId) {
      return jsonResponse(
        { error: `Telegram 分片 ${i} 凭据无效`, code: 'TG_PART_INVALID' },
        400
      );
    }

    const idx = i - 1;
    const expectedSize =
      idx < totalChunks - 1
        ? nominalChunkSize
        : fileSizeNum - nominalChunkSize * (totalChunks - 1);
    const actualSize =
      typeof part.size === 'number' && Number.isInteger(part.size) && part.size > 0 ? part.size : expectedSize;

    if (
      !Number.isInteger(actualSize) ||
      actualSize <= 0 ||
      actualSize > CHUNK_SIZE_TELEGRAM ||
      (expectedSize > 0 && actualSize !== expectedSize)
    ) {
      return jsonResponse(
        {
          error: `Telegram 分片 ${idx} 大小 ${actualSize} 与预期 ${expectedSize} 不一致`,
          code: 'CHUNK_SIZE_MISMATCH',
        },
        400
      );
    }

    totalSum += actualSize;
    telegramChunks.push({
      i: idx,
      fileId: ref.fileId,
      ...(ref.msgId ? { msgId: ref.msgId } : {}),
      size: actualSize,
    });
  }

  if (totalSum !== fileSizeNum) {
    return jsonResponse(
      {
        error: `Telegram 分片总大小 ${totalSum} 与声明 ${fileSizeNum} 不一致`,
        code: 'CHUNK_TOTAL_MISMATCH',
      },
      400
    );
  }
  return { telegramChunks, nominalChunkSize };
}

/**
 * @param {TelegramTask} task
 * @param {import('./contract.js').CompletionResponse} body
 * @param {string|null} completionSha256
 * @returns {import('./contract.js').CompletionReceipt & {phase: 'done', ownerId: string, storageMode: 'telegram', folderPath: string, chunkSize?: number, body: import('./contract.js').CompletionResponse}}
 */
export function telegramDoneOutcome(task, body, completionSha256) {
  return {
    phase: 'done',
    ownerId: task.ownerId,
    fileId: task.fileId,
    ...(isSampledUpload(task.fileId) ? { completionSha256, chunkSize: task.chunkSize } : {}),
    folderPath: task.folderPath || '',
    storageMode: 'telegram',
    body,
  };
}
