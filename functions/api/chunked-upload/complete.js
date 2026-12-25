// @ts-check
import { STORAGE_MODES as VALID_STORAGE_TYPES } from '../../utils/storage-capabilities.js';
import { checkAuthentication } from '../../utils/auth.js';
import { MAX_TOTAL_CHUNKS } from '../../utils/chunk-limits.js';
import { isChunkTaskExpired } from '../../utils/chunk-state.js';
import { normalizeFolderPath } from '../../utils/file-list.js';
import { chunkSha256, isChunkSha256, isSampledUpload } from '../../utils/upload-integrity.js';
import { getOwnerId, isTelegramSessionId, readUploadTask } from '../../utils/upload-task.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import {
  acquireR2FinalizationGuard, isFencedR2Id, unavailableR2Publication,
} from '../../utils/r2-publication.js';
import { isS3NativeId, isS3NativeTask, nativeS3SharePending } from '../../utils/s3-native-upload.js';
import { acquireTelegramUploadGuard, isTelegramUpload } from '../../utils/telegram-upload-state.js';
import { isStagedSessionId, stagedDone, sessionError } from '../../utils/staged-upload-session.js';
import {
  getFileExtension, jsonResponse, replyToCompletionReceipt, validateCompletionTarget,
} from '../../utils/upload-completion/contract.js';
import { replayR2Completion, replayExpiredTask } from '../../utils/upload-completion/replay.js';
import { prepareR2Publication } from '../../utils/upload-completion/native-r2.js';
import { r2ReceiptUnavailable } from '../../utils/r2-upload-part.js';
import { prepareNativeS3Publication } from '../../utils/upload-completion/native-s3.js';
import { prepareTelegramManifest } from '../../utils/upload-completion/telegram-manifest.js';
import { prepareStagedPublication } from '../../utils/upload-completion/staged.js';
import { discardUncommittedObject, publishCompletionMetadata } from '../../utils/upload-completion/publication.js';
import { finishPublishedCompletion } from '../../utils/upload-completion/receipts.js';

// Preserve the route's public metadata helpers as well as its Pages entry point.
export { assertMetadataSizeSafe, KV_METADATA_SAFE_LIMIT } from '../../utils/upload-completion/publication.js';

export const onRequestPost = observeUploadRequest('complete', handleUploadRequest);

async function handleUploadRequest(context) {
  const { request, env } = context;
  // Keep acquired guards and a possible uncommitted object visible to every
  // exit, including errors part-way through provider finalization.
  let uploadId = null, taskData = null;
  let releaseTelegramTask, releaseR2Task;
  const rollback = { file: null, metadataKey: null };

  try {
    // 强制鉴权
    const auth = await checkAuthentication(context);
    if (!auth || !auth.authenticated) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    if (!env.img_url) {
      return jsonResponse(
        { error: 'KV binding img_url is required for chunk upload task state.' },
        500
      );
    }

    const ownerId = getOwnerId(auth);
    if (!ownerId) {
      return jsonResponse({ error: '无法识别用户身份，拒绝完成上传' }, 401);
    }

    // 严格解析 JSON body
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    const requestedChecksums = body?.partChecksums;
    const completionSha256 = Array.isArray(requestedChecksums) && requestedChecksums.length > 0
      && requestedChecksums.length <= MAX_TOTAL_CHUNKS && requestedChecksums.every(isChunkSha256)
      ? await chunkSha256(new TextEncoder().encode(requestedChecksums.join('')))
      : null;
    const replyToReceipt = receipt => replyToCompletionReceipt(receipt, completionSha256);

    uploadId = body?.uploadId;
    if (
      !uploadId ||
      typeof uploadId !== 'string' ||
      !/^[a-f0-9]{16,64}$/i.test(uploadId)
    ) {
      return jsonResponse({ error: '缺少或非法 uploadId' }, 400);
    }

    // 读取并校验任务
    if (isFencedR2Id(uploadId) && !env.R2_BUCKET?.get) return unavailableR2Publication();
    const nativeS3Id = isS3NativeId(uploadId);
    let nativeSnapshot;
    if (nativeS3Id) {
      [taskData, nativeSnapshot] = await Promise.all([
        readUploadTask(env, uploadId),
        env.img_url.get(`upload-done:${uploadId}`, { type: 'json' }),
      ]);
      if (nativeSnapshot && nativeSnapshot.storageMode === 's3' && Date.now() < Number(nativeSnapshot.expiresAt)) {
        if (nativeSnapshot.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
        const publication = await nativeS3SharePending(env, nativeSnapshot.body?.shareSlug, nativeSnapshot.body?.src?.slice('/file/'.length));
        return publication || replyToReceipt(nativeSnapshot);
      }
    } else {
      taskData = await readUploadTask(env, uploadId);
    }
    if (isStagedSessionId(uploadId) && !taskData) {
      const done = await stagedDone(env, uploadId);
      if (!done) return jsonResponse({ error: '上传会话已结束，请核对原任务。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false }, 409);
      if (done.ownerId !== ownerId) return jsonResponse({ error: '无权访问该记录' }, 403);
      return replyToReceipt(done);
    }
    const nativeS3 = isS3NativeTask(taskData);
    if (taskData && (taskData.uploadProtocol !== 2 || (nativeS3Id && !nativeS3))) {
      return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);
    }
    if (taskData?.storageMode === 'r2' && !nativeS3Id) {
      if (taskData.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
      releaseR2Task = await acquireR2FinalizationGuard(env, uploadId);
      if (!releaseR2Task) return jsonResponse({ error: '任务正在确认中，请使用同一任务重试', code: 'R2_COMPLETE_RETRY', retryable: true }, 503);
      // The first read only selected the guard. Recheck the state and receipt
      // under it: an intervening abort/complete may already have finished.
      taskData = await readUploadTask(env, uploadId);
    }
    if (!nativeS3Id && !isTelegramSessionId(uploadId) && (!taskData || taskData.storageMode === 'r2' || isChunkTaskExpired(taskData))) {
      const replay = await replayR2Completion(context, uploadId, taskData, ownerId, completionSha256);
      if (replay) return replay;
    }
    if (!taskData || isChunkTaskExpired(taskData)) {
      return await replayExpiredTask(env, uploadId, ownerId, nativeS3Id, completionSha256);
    }

    if (!taskData.ownerId || taskData.ownerId !== ownerId) {
      return jsonResponse({ error: '无权操作该上传任务' }, 403);
    }

    // KV can still expose the live staged task after a successful final write.
    // Replay the published link before invoking a non-idempotent provider again.
    if (!isStagedSessionId(uploadId) && !nativeS3 && taskData.storageMode !== 'r2' && !isTelegramUpload(taskData)) {
      const done = await env.img_url.get(`upload-done:${uploadId}`, { type: 'json' });
      if (done?.ownerId === ownerId && Date.now() < Number(done.expiresAt)) return replyToReceipt(done);
    }
    const totalChunks = Number(taskData.totalChunks || 0);
    if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse({ error: 'Invalid totalChunks in upload task.' }, 400);
    }

    const fileSizeNum = Number(taskData.fileSize || 0);
    if (!Number.isInteger(fileSizeNum) || fileSizeNum <= 0) {
      return jsonResponse({ error: 'Invalid fileSize in upload task.' }, 400);
    }

    const storageType = String(taskData.storageMode || 'telegram').toLowerCase();
    if (!VALID_STORAGE_TYPES.includes(storageType)) {
      return jsonResponse({ error: `不支持的存储类型：${storageType}` }, 400);
    }

    const completionValidation = validateCompletionTarget(storageType, fileSizeNum, taskData);
    if (!completionValidation.ok) {
      return jsonResponse(
        { error: completionValidation.message, code: completionValidation.code },
        completionValidation.status
      );
    }

    const expectedChecksums = isSampledUpload(taskData.fileId) ? requestedChecksums : null;
    if (isSampledUpload(taskData.fileId) && (!completionSha256 || expectedChecksums.length !== totalChunks)) {
      return jsonResponse({ error: '缺少完整的分片 SHA-256 清单', code: 'CHUNK_SHA256_REQUIRED' }, 400);
    }
    if (isStagedSessionId(uploadId)) taskData.confirmedPartChecksums = expectedChecksums;
    const folderPath = normalizeFolderPath(taskData.folderPath || '');
    const fileExtension = getFileExtension(taskData.fileName);

    const job = {
      uploadId, ownerId, taskData, nativeS3, storageType, totalChunks, fileSizeNum,
      folderPath, fileExtension, expectedChecksums, completionSha256,
    };
    // Providers return either a terminal Response or the object/metadata keys
    // and fields needed to register the file. A replay never registers twice.
    let prepared;
    if (nativeS3) {
      prepared = await prepareNativeS3Publication(env, job);
    } else if (storageType === 'r2') {
      prepared = await prepareR2Publication(env, job, body, rollback);
    } else if (storageType === 'telegram' && taskData.chunkBackend === 'telegram') {
      releaseTelegramTask = await acquireTelegramUploadGuard(env, uploadId);
      if (!releaseTelegramTask) {
        return jsonResponse({ error: '任务正在处理，请重试', code: 'TG_TASK_BUSY', retryable: true }, 503);
      }
      prepared = await prepareTelegramManifest(context, { ...job, taskData });
    } else {
      prepared = await prepareStagedPublication(context, job);
    }
    if (prepared instanceof Response) return prepared;
    const metadata = await publishCompletionMetadata(env, job, prepared, rollback);
    if (metadata instanceof Response) return metadata;
    // Await the entire receipt/cleanup path before releasing either guard.
    return await finishPublishedCompletion(context, job, prepared, metadata, rollback);
  } catch (error) {
    if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
    // A receipt/index read can fail before we have even checked ownership.
    // Only the explicit, verified provider failures above can abandon an R2 session.
    if (releaseR2Task || isFencedR2Id(uploadId) || taskData?.storageMode === 'r2') {
      return r2ReceiptUnavailable('complete');
    }
    if (rollback.file) await discardUncommittedObject(env, rollback);

    if (isS3NativeId(uploadId)) {
      return jsonResponse({ error: 'S3 完成状态暂时无法保存，请重试', code: 'S3_COMPLETE_RETRY', retryable: true }, 503);
    }
    console.error('Complete upload error:', error);
    if (isTelegramUpload(taskData)) {
      return jsonResponse({
        error: 'Telegram 上传状态暂时无法保存，请重试完成', code: 'TG_TASK_RETRY', retryable: true,
      }, 503);
    }
    return jsonResponse({ error: error.message || 'Unknown error' }, 500);
  } finally {
    if (releaseTelegramTask) await releaseTelegramTask();
    if (releaseR2Task) await releaseR2Task();
  }
}
