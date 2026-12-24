// @ts-check
import { nativeS3SharePending, s3NativeTaskKey } from '../s3-native-upload.js';
import { isTelegramUpload, writeTelegramUploadOutcome } from '../telegram-upload-state.js';
import { sendTelegramUploadNotice } from '../telegram.js';
import { isFencedR2Id } from '../r2-publication.js';
import { r2CompletionKey } from '../chunk-state.js';
import { finishStagedSession, isStagedSessionId } from '../staged-upload-session.js';
import { STAGED_COMMIT_TTL_SECONDS } from '../staged-upload-commit.js';
import { scheduleWarm } from '../byte-cache.js';
import { cleanupCommittedTelegramTask, cleanupPublishedTask } from './cleanup.js';
import { buildCompletionResponse, jsonResponse } from './contract.js';
import { telegramDoneOutcome } from './telegram-manifest.js';

// 成功完成后的响应快照 TTL：任务 KV 删除后，重复 complete 在该窗口内
// 重放同一响应。10 分钟足以覆盖客户端的自动重试，又不会长期占用 KV。
const DONE_SNAPSHOT_TTL_SECONDS = 10 * 60;

// Ordering matters: publication, durable result, task removal, cleanup, warm.
// If a required receipt write fails, retain the task for replay.
export async function finishPublishedCompletion(context, job, prepared, storedMetadata, rollback) {
  const { env, request } = context;
  const { nativeS3, taskData, uploadId, storageType, completionSha256, fileSizeNum } = job;
  const { metadataKey, responseFileKey, telegramNoticePayload, staging } = prepared;
  if (nativeS3) {
    const publication = await nativeS3SharePending(env, storedMetadata?.shareSlug, metadataKey);
    if (publication) return publication;
  }
  const finalResponse = buildCompletionResponse(taskData, responseFileKey, storedMetadata);
  if (storageType === 'r2' && storedMetadata?.fileName) finalResponse.fileName = storedMetadata.fileName;
  const isTelegramChunked = isTelegramUpload(taskData);
  if (isTelegramChunked) {
    await writeTelegramUploadOutcome(env, uploadId, telegramDoneOutcome(taskData, finalResponse, completionSha256));
  }

  if (storageType === 'telegram' && telegramNoticePayload) {
    await notifyTelegramUpload(context, telegramNoticePayload);
  }

  if (isTelegramChunked) {
    await cleanupCommittedTelegramTask(context, uploadId, taskData);
    return jsonResponse(finalResponse);
  }

  const receiptError = await saveCompletionReceipt(env, job, finalResponse, staging);
  if (receiptError) return receiptError;
  // A validated D1 staged contract has its own namespace. After the durable
  // D1 receipt, only its staged bytes remain; it never owned a KV task.
  const d1Staged = Boolean(staging && isStagedSessionId(uploadId));
  if (!d1Staged) {
    await env.img_url.delete(nativeS3 ? s3NativeTaskKey(uploadId) : `upload:${uploadId}`).catch(() => {});
  }
  await cleanupPublishedTask(context, job, staging, { d1Staged });

  // No cleanup or prewarm failure may roll back a published object.
  rollback.file = null;

  // 上传成功后预热字节缓存（延迟优化 P1-1）：见 upload.js 同名的说明。
  // Telegram 虚拟分片文件（>20MB 多片拼接）跳过自动预热，避免上传刚结束就额外消耗 Telegram API 配额与多路出网流量。
  if (!(storageType === 'telegram' && taskData.chunkBackend === 'telegram')) {
    try {
      await scheduleWarm(env, context, new URL(request.url).origin, responseFileKey, {
        size: fileSizeNum,
      });
    } catch (error) {
      console.warn('schedule warm failed:', error?.message || error);
    }
  }

  return jsonResponse(finalResponse);
}

async function notifyTelegramUpload(context, /** @type {Parameters<typeof sendTelegramUploadNotice>[0]} */ telegramNoticePayload) {
  const { env } = context;
  const noticeJob = sendTelegramUploadNotice(telegramNoticePayload, env)
    .then((noticeResult) => {
      if (!noticeResult?.ok && !noticeResult?.skipped) {
        console.warn(
          'Chunked Telegram upload notice failed:',
          noticeResult?.data?.description ||
            noticeResult?.error ||
            'unknown error'
        );
      }
    })
    .catch((err) => {
      console.warn('Chunked Telegram upload notice threw:', err?.message || err);
    });
  if (typeof context.waitUntil === 'function') {
    context.waitUntil(noticeJob);
  } else {
    await noticeJob;
  }
}

// Do not remove a task until its required completion receipt is durable.
async function saveCompletionReceipt(env, job, finalResponse, staging) {
  const { taskData, nativeS3, uploadId, ownerId, storageType, expectedChecksums, completionSha256 } = job;
  if (storageType === 'r2') {
    try {
      await env.R2_BUCKET.put(r2CompletionKey(uploadId), JSON.stringify({
        phase: 'done', body: finalResponse, ownerId, fileId: taskData.fileId, requestedFileName: taskData.fileName,
        ...(isFencedR2Id(uploadId) && taskData.remoteSourceId ? { remoteSourceId: taskData.remoteSourceId } : {}),
        ...(expectedChecksums ? { completionSha256, chunkSize: taskData.chunkSize } : {}),
        folderPath: taskData.folderPath || '', storageMode: storageType,
      }), { httpMetadata: { contentType: 'application/json' } });
    } catch (error) {
      console.warn('R2 completion receipt failed:', error?.message || error);
      return jsonResponse({ error: '上传已合并，完成回执暂不可用，请重试', code: 'R2_COMPLETE_RETRY', retryable: true }, 503);
    }
  }

  const snapshotTtl = staging ? STAGED_COMMIT_TTL_SECONDS : DONE_SNAPSHOT_TTL_SECONDS;
  const snapshot = {
    body: finalResponse,
    ownerId,
    fileId: taskData.fileId,
    ...(expectedChecksums ? { completionSha256, chunkSize: taskData.chunkSize } : {}),
    ...(isStagedSessionId(uploadId) && !taskData.shareOptions?.password ? { originalShare: {
      shareOptions: taskData.shareOptions, stagedShareProtection: taskData.stagedShareProtection,
    } } : {}),
    folderPath: taskData.folderPath || '',
    storageMode: storageType,
    ...(storageType === 'r2' ? { requestedFileName: taskData.fileName } : {}),
    // The original alias stays private to the receipt. A restored form
    // may still send it after the owner repaired the published alias.
    ...((nativeS3 || isStagedSessionId(uploadId)) && taskData.shareOptions?.slug ? { requestedShareSlug: taskData.shareOptions.slug } : {}),
    expiresAt: Date.now() + snapshotTtl * 1000,
  };
  // Only sampled files enter the D1 staged namespace. The completion handler
  // verified the nonempty checksum manifest before any provider publication.
  const doneWrite = isStagedSessionId(uploadId) ? finishStagedSession(env, uploadId,
    /** @type {typeof snapshot & {completionSha256:string}} */ (snapshot)) :
    env.img_url.put(`upload-done:${uploadId}`, JSON.stringify(snapshot), { expirationTtl: snapshotTtl });
  if (staging) {
    try { await doneWrite; } catch {
      return jsonResponse({ code: 'STAGED_COMMIT_UNAVAILABLE', retryable: true, error: '文件已登记，完成回执暂不可用，请使用同一上传任务重试。' }, 503);
    }
  } else if (nativeS3) {
    await doneWrite;
  } else {
    await doneWrite.catch((e) => console.warn('write done snapshot failed:', e));
  }
  return null;
}
