// @ts-check
import { envValue } from '../env-config.js';
import { shouldWriteTelegramMetadata, buildTelegramBotApiUrl } from '../telegram.js';
import { claimR2Publication, isFencedR2Id, pendingR2Publication, unavailableR2Publication } from '../r2-publication.js';
import { isStagedSessionId } from '../staged-upload-session.js';
import { canDiscardUncommittedFile, registerFileRecord, putKvFileMetadata, deriveIndexId, STORAGE_PREFIXES } from '../file-record.js';
import { recordStorageNode } from '../storage-location.js';
import { applyShareOptions, hasShareOptions } from '../share-options.js';
import { isD1Enabled } from '../metadata-d1.js';
import { rollbackBufferedObject } from '../buffered-upload.js';
import { jsonResponse } from './contract.js';

// 【P0-3】KV metadata 安全上限（Cloudflare 硬限制 1024 字节，留安全余量）
export const KV_METADATA_SAFE_LIMIT = 1000;

/**
 * All prepared provider values carry keys/extra metadata. Recovered and
 * staged providers additionally expose their own publication state.
 * @typedef {import('./contract.js').PreparedPublication<object> & {
 *   storedMetadata?:import('../metadata-d1.js').FileMetadata|null,r2Completed?:boolean,staging?:{chunkBackend:string}
 * }} PublishableCompletion
 */
// Register a new record or reuse a recovered one. A publication fence
// distinguishes an unavailable claim from an already-dispatched KV write.
export async function publishCompletionMetadata(env, job, /** @type {PublishableCompletion} */ prepared, rollback) {
  const { storageType, nativeS3, uploadId, taskData, totalChunks, folderPath, expectedChecksums, completionSha256 } = job;
  const { metadataKey, extraMetadata, r2Completed } = prepared;
  let { storedMetadata } = prepared;
  const shouldWriteMetadata =
    storageType === 'telegram' ? shouldWriteTelegramMetadata(env) : true;

  if (shouldWriteMetadata && metadataKey && !storedMetadata) {
    const fileMetadata = {
      TimeStamp: nativeS3 ? taskData.createdAt : Date.now(),
      ListType: 'None',
      Label: 'None',
      liked: false,
      fileName: taskData.fileName,
      fileSize: taskData.fileSize,
      chunked: true,
      totalChunks,
      storageType,
      folderPath: folderPath || undefined,
      r2Key:
        storageType === 'r2'
          ? metadataKey.replace(/^r2:/, '')
          : undefined,
      telegramMessageId:
        storageType === 'telegram' ? taskData.telegramMessageId : undefined,
      telegramChatId:
        storageType === 'telegram' ? taskData.telegramChatId || envValue(env, 'TG_CHAT_ID') : undefined,
      ...(expectedChecksums ? { completionSha256 } : {}),
      ...(isStagedSessionId(uploadId) && taskData.stagedShareProtection ? {
        sharePasswordSalt: taskData.stagedShareProtection.sharePasswordSalt,
        sharePasswordHash: taskData.stagedShareProtection.sharePasswordHash,
      } : {}),
      ...extraMetadata,
    };

    let fenceAttempted = false, indexDispatched = false;
    const beforeKvPut = storageType === 'r2' && isFencedR2Id(uploadId) ? async () => {
      fenceAttempted = true;
      await claimR2Publication(env, taskData, completionSha256);
      indexDispatched = true;
    } : null;
    try {
      storedMetadata = await writeFileMetadata(
        env,
        metadataKey,
        fileMetadata,
        taskData.shareOptions, beforeKvPut
      );
      // 元数据已提交，立即清空，避免后续步骤异常误回滚
      rollback.file = null;
    } catch (metaError) {
      if (indexDispatched) return pendingR2Publication();
      if (fenceAttempted) return unavailableR2Publication();
      console.error('Chunked file publication failed:', metaError?.name || 'Error');

      // A confirmed physical write can be the only copy. Keep it and the
      // task when the journal can resume publication without another upload.
      const keepObjectForRetry =
        nativeS3 || Boolean(prepared.staging) || (storageType === 'r2' && r2Completed) ||
        (storageType === 'telegram' && taskData.chunkBackend === 'telegram') ||
        (rollback.file && !await canDiscardUncommittedFile(env, metadataKey));
      if (rollback.file && !keepObjectForRetry) {
        await rollbackUploadedFile(rollback.file, env);
        rollback.file = null;
      } else if (keepObjectForRetry) {
        rollback.file = null;
      }

      // 注意：不删除任务 KV、不清理分片，保留以便用户重试 complete。
      // 对于 R2 分支，也不删除任务 KV 和 pending multipart。

      const message = metaError?.message || '写入文件元数据失败。';
      const isSlugConflict = /已被占用/.test(message);
      return jsonResponse(
        {
          error: isSlugConflict
            ? `分享短链已被占用：${message}`
            : keepObjectForRetry
              ? `元数据写入暂时失败（云端对象已保留，可直接重试完成）：${message}`
              : `元数据写入失败，上传已回滚：${message}`,
          code: isSlugConflict ? 'SLUG_CONFLICT' : 'METADATA_WRITE_FAILED',
          retryable: Boolean(keepObjectForRetry && !isSlugConflict),
        },
        isSlugConflict ? 409 : 500
      );
    }
  }
  return storedMetadata;
}

export async function discardUncommittedObject(env, rollback) {
  if (rollback.file && await canDiscardUncommittedFile(env, rollback.metadataKey)) {
    await rollbackUploadedFile(rollback.file, env);
  }
}

/**
 * 安全写入文件元数据。
 *
 * @param {import('../metadata-d1.js').FileMetadata} fileMetadata
 * Cloudflare KV metadata 上限 1024 字节。
 * - 完整元数据写入 KV value（JSON）
 * - metadata 仅保留列表索引所需的最小字段
 * - 写入前校验最小 metadata 的 UTF-8 字节数 <= KV_METADATA_SAFE_LIMIT
 *
 * ============================================================================
 * 回滚模式与「元数据提交」语义的冲突（重要）
 * ============================================================================
 *
 * 本函数是分片上传的**事务提交点**：写成功 = 文件记录已落地，写失败 =
 * 上层会回滚已上传的对象并让用户重试。因此这里对 D1 与 KV 的处理不同：
 *
 *   · D1 必须写成功（且无 D1 时退回 KV），否则抛错走回滚 —— 这是契约。
 *   · KV 侧的写入是**可选冗余**，受「存储回滚模式」开关控制。
 *
 * 关键点：`putKvFileMetadata` 在开关关闭时**返回 false 但不抛错**。
 * 这里绝不能把 `false` 当成失败 —— 那会让「关闭回滚模式」直接导致
 * 所有分片上传被回滚。开关关闭时 KV 只是不再被写，不是写挂了。
 */
async function writeFileMetadata(env, metadataKey, fileMetadata, shareOptions, beforeKvPut) {
  recordStorageNode(env, fileMetadata);
  if (hasShareOptions(shareOptions) || (shareOptions && fileMetadata.sharePasswordHash)) {
    // ⚠️ shareOptions 分支的 metadata 大小校验由
    //    utils/share-options.js 负责。
    // 返回落库后的 metadata，供调用方构造回传给前端的分享摘要。
    return await applyShareOptions(env, metadataKey, fileMetadata, shareOptions, { registerFile: true, beforeKvPut });
  }

  const value = JSON.stringify(fileMetadata);
  const minimalMetadata = buildMinimalMetadata(fileMetadata);
  assertMetadataSizeSafe(minimalMetadata);

  // D1 优先：作为事务提交的直接目标 —— 抛错即触发上层回滚。
  // 注意：D1 表没有 KV metadata 1024 字节上限，必须传入完整 fileMetadata，
  // 让 storage_key / storage_extra 完整保存 r2Key、telegramChunks 等字段。
  if (isD1Enabled(env)) {
    const id = deriveIndexId(metadataKey, STORAGE_PREFIXES);
    const res = await registerFileRecord(env, metadataKey, fileMetadata, { indexId: id });
    if (!res.ok) {
      throw new Error(res.error || 'D1 写入文件元数据失败。');
    }
    // D1 已落地 —— KV 侧只是冗余副本，失败/跳过都不影响本次提交成功。
    // 同步把完整 JSON 写入 KV value、轻量索引写入 KV metadata（<= 1024B）。
    await putKvFileMetadata(env, metadataKey, minimalMetadata, value).catch(error => {
      console.warn('Chunked upload KV mirror pending:', error?.name);
    });
    return fileMetadata;
  }

  // 未绑定 D1：KV 是唯一数据源，此时写入是硬要求。
  // 注意走 env.img_url.put 而非 putKvFileMetadata —— 回滚模式开关
  // 不应该让「唯一数据源」也停写。
  // The KV-only browser list reads the bounded index, not every full
  // value. Keep the exact folder there too, otherwise a chunked file
  // uploaded from a subfolder appears under root after refreshing.
  const kvListMetadata = fileMetadata.folderPath
    ? { ...minimalMetadata, folderPath: fileMetadata.folderPath }
    : minimalMetadata;
  assertMetadataSizeSafe(kvListMetadata);
  if (beforeKvPut) await beforeKvPut();
  await env.img_url.put(metadataKey, value, { metadata: kvListMetadata });

  return fileMetadata;
}

/**
 * @param {unknown} metadataObj A serializable minimal index, not the complete stored record.
 * @returns {number} UTF-8 byte length.
 * 校验 metadata 对象的 UTF-8 序列化大小不超过安全上限。
 * 供本模块与 utils/share-options.js 共用。
 */
export function assertMetadataSizeSafe(metadataObj) {
  const size = new TextEncoder().encode(
    JSON.stringify(metadataObj)
  ).byteLength;
  if (size > KV_METADATA_SAFE_LIMIT) {
    throw new Error(
      `KV metadata 过大 (${size} bytes > ${KV_METADATA_SAFE_LIMIT})`
    );
  }
  return size;
}

/**
 * 构造最小 metadata，用于 KV 列表索引。
 * 完整数据存放在 KV value 中。
 */
function buildMinimalMetadata(fileMetadata) {
  return {
    TimeStamp: fileMetadata.TimeStamp,
    ListType: fileMetadata.ListType,
    Label: fileMetadata.Label,
    liked: fileMetadata.liked,
    fileName: truncateForMetadata(fileMetadata.fileName, 180),
    fileSize: fileMetadata.fileSize,
    chunked: fileMetadata.chunked,
    storageType: fileMetadata.storageType,
  };
}

function truncateForMetadata(value, maxChars) {
  const s = String(value ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars);
}

/**
 * 元数据写入失败时，删除已上传到目标存储的文件。
 *
 * 覆盖范围：
 * - R2 / S3：直接删除对象
 * - Telegram：删除消息（需要 TG_Chat_ID）
 * - Discord：删除消息（需要 DISCORD_BOT_TOKEN）
 * - HuggingFace / WebDAV / GitHub：调用 utils 中的 deleteFromXxx
 *
 * 回滚本身失败不抛出，避免掩盖原始错误。
 */
async function rollbackUploadedFile(uploadedFileInfo, env) {
  if (!uploadedFileInfo) return;
  try {
    switch (uploadedFileInfo.type) {
      case 'r2':
        if (uploadedFileInfo.key && env.R2_BUCKET) {
          await env.R2_BUCKET.delete(uploadedFileInfo.key);
          console.log(`Rolled back R2 object: ${uploadedFileInfo.key}`);
        }
        break;

      case 'telegram':
        if (uploadedFileInfo.messageId && envValue(env, 'TG_CHAT_ID')) {
          const url = buildTelegramBotApiUrl(env, 'deleteMessage');
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: envValue(env, 'TG_CHAT_ID'),
              message_id: uploadedFileInfo.messageId,
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!data.ok) {
            console.warn(
              `Telegram rollback failed: ${data.description || resp.status}`
            );
          } else {
            console.log(
              `Rolled back Telegram message: ${uploadedFileInfo.messageId}`
            );
          }
        } else if (!uploadedFileInfo.messageId) {
          console.warn(
            'Telegram rollback skipped: no messageId available',
            uploadedFileInfo
          );
        }
        break;

      default:
        await rollbackBufferedObject(env, uploadedFileInfo);
    }
  } catch (rollbackErr) {
    console.error('rollbackUploadedFile error:', rollbackErr);
  }
}
