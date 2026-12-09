import { finishStagedSession, isStagedSessionId, stagedDone, sessionError } from '../../utils/staged-upload-session.js';
import { finalizeStagedWrite, recoverStagedPublication, unresolvedStagedWrite, STAGED_COMMIT_TTL_SECONDS } from '../../utils/staged-upload-commit.js';
import { normalizeFolderPath } from '../../utils/file-list.js';
import { getOwnerId, readUploadTask, isTelegramSessionId } from '../../utils/upload-task.js';
import { getGitHubConfig } from '../../utils/github.js';
import { sizedByteStream } from '../../utils/upload-byte-stream.js';
import { isBufferedUploadBackend, writeBufferedObject, rollbackBufferedObject } from '../../utils/buffered-upload.js';
import { isUploadBackendConfigured } from '../../utils/upload-capabilities.js';
import { finalizeNativeS3, isS3NativeId, isS3NativeTask, nativeS3SharePending, s3NativeTaskKey } from '../../utils/s3-native-upload.js';
import { listTelegramReceipts, pendingTelegramSendResponse } from '../../utils/telegram-permit.js';
import { chunkSha256, isChunkSha256, isSampledUpload, verifyChunkStream } from '../../utils/upload-integrity.js';
import { recordStorageNode } from '../../utils/storage-location.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { r2CompletionKey, readR2Completion } from '../../utils/chunk-state.js';
/**
 * Complete chunked upload request.
 * POST /api/chunked-upload/complete
 *
 * ================================================================
 * 本次修复（P1-3 / P1-5）：
 *
 * 【修复 P1-3】非 R2 分支内存拼装阶段异常导致 R2 临时分片残留
 *   - 原代码：分片读取循环位于 try/finally 之外，readChunkData 抛异常
 *     （R2 get 网络错误 / arrayBuffer 转换失败 / OOM）时逃逸到外层 catch。
 *   - 外层 catch 仅处理 R2 multipart abort 与 uploadedFileInfo 回滚，
 *     非 R2 分支两者均不满足，导致 chunk-upload/ 下临时分片永久残留。
 *   - 修复：将「分片读取 → 大小校验 A/B → Blob 构造 → 分发到目标存储」
 *     整段包进同一个 try/finally，finally 中无条件 cleanupUploadTask。
 *   - 「内存上限检查」与「uploadedChunks 完整性检查」保持在 try 之外：
 *       · 内存上限检查本身主动 cleanup（用户可切换到 R2 重传）
 *       · 完整性检查失败不 cleanup（允许用户继续补齐分片）
 *   - 去除 try 内部各 return 前的重复 cleanup（统一由 finally 完成）。
 *
 * 【修复 P1-5】R2 合并后 head 瞬时失败误删正式对象
 *   - 原代码：mp.complete() 成功后 head 抛异常即无条件删除正式对象、
 *     删除任务 KV、移除 pending multipart，用户数据被系统自己删除，
 *     且无法重试，必须重新上传全部分片。
 *   - 修复：
 *       1) head 最多重试 3 次（带指数退避 300ms / 600ms）
 *       2) 重试仍失败 → 不删除正式对象、不删除任务 KV、保留 uploadedFileInfo，
 *          返回 503 + code=R2_HEAD_RETRY，提示用户稍后重试
 *       3) 仅当 head 成功但确认对象不存在（返回 null）或大小不符时，
 *          才执行删除与清理
 *   - 根因原则：只要目标对象可能已存在，就不能在“验证不成功”时主动删除。
 *
 * ================================================================
 * 历史修复保留：
 * - 强制鉴权、归属校验、uploadId 格式校验
 * - R2 原生 Multipart head 校验最终对象大小
 * - R2 multipart 失败自动 abort
 * - 非 R2 分支合并前后双重大小校验 + chunkSizes 累加校验
 * - 非 R2 分支分发段整体 try/finally，无条件清理临时分片
 * - "分片未完全上传" 不清理，允许用户继续补齐
 * - KV metadata 1024 字节硬限制
 * - 目标存储上传成功后元数据写入失败的回滚
 * - HuggingFace / WebDAV / GitHub 回滚落地
 *
 * ================================================================
 * 【本次变更】R2 单文件上限从 2GB 提升到 10GB。
 *   validateCompletionTarget 改用共享常量 MAX_FILE_SIZE_R2，
 *   与 chunk-limits.js / chunk.js 保持一致。
 *
 * ================================================================
 * 【本次变更】R2 complete 重入状态机（取代旧「已知限制 3」）
 *
 * 旧缺口：mp.complete() 成功后任何一步失败（head 瞬时失败 / 元数据写入
 * 失败），客户端重发 complete 会再次调用 mp.complete() —— uploadId 已
 * 失效，必然失败并触发 abort，用户被迫全量重传。
 *
 * 新状态机（KV 任务记录持久化相位，与任务同 TTL）：
 *
 *   uploading → object_ready → (元数据写入) → done
 *
 *   · mp.complete() 成功后立即把 completionPhase=object_ready 写回任务
 *     KV —— 哪怕后续 head / 元数据失败，重入时也跳过 complete。
 *   · mp.complete() 抛错时先 head 判定对象是否其实已合并（「结果未知」
 *     ≠「确实失败」）：已合并且大小相符 → 直接进入 object_ready；
 *     无法判定 → 不 abort，保留任务返回 503 可重试；
 *     确认不存在 → 才 abort 清理。
 *   · object_ready 相位下元数据写入失败不再回滚删除对象：对象保留、
 *     任务保留，重试 complete 直接从「写元数据」这一步续跑。
 *   · 全部成功后写入 upload-done:<uploadId>（10 分钟 TTL）保存最终
 *     响应快照；任务 KV 删除后 10 分钟内的重复 complete 会重放同一
 *     响应，而不是报「任务不存在」。
 *
 * ================================================================
 * ⚠️ 已知限制：
 *
 * 1. Discord 回滚需要 DISCORD_BOT_TOKEN。
 *    仅配置 DISCORD_WEBHOOK_URL 时，无法通过 bot API 删除消息。
 *
 * 2. shareOptions 分支的 metadata 大小校验由
 *    utils/share-options.js 负责。
 *
 * ================================================================
 * 新任务由 R2 默认的 multipart 清理或 KV TTL 兜底。
 */
import {
  acquireTelegramUploadGuard,
  findCommittedTelegramUpload,
  forgetTelegramUploadParts,
  isTelegramUpload,
  readTelegramUploadOutcome,
  telegramUploadFileKey,
  writeTelegramUploadOutcome,
} from '../../utils/telegram-upload-state.js';
import { envValue } from '../../utils/env-config.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  buildTelegramDirectLink,
  buildTelegramBotApiUrl,
  buildTelegramDirectId,
  getTelegramUploadMethodAndField,
  pickTelegramFileId,
  sendTelegramUploadNotice,
  shouldUseSignedTelegramLinks,
  shouldWriteTelegramMetadata,
  SIGNED_LINK_SECRET_MISSING_MESSAGE,
} from '../../utils/telegram.js';
import { applyShareOptions, buildShareSummary, hasShareOptions } from '../../utils/share-options.js';
import {
  decodeTelegramPartRef,
  listUploadedParts,
  deletePartStates,
  deleteResumeMap,
  chunkTaskExpiration,
  chunkDataKey, chunkObjectKey, resolveChunkBackend,
  isChunkTaskExpired,
} from '../../utils/chunk-state.js';
import { abortUnmergedR2, acquireR2FinalizationGuard, claimR2Publication, findR2Publication, isFencedR2Id, isR2PublicationClaim,
  matchesR2TaskObject, pendingR2Publication, reconcileR2Publication, unavailableR2Publication } from '../../utils/r2-publication.js';
import { classifyR2Error, retryR2Op } from '../../utils/r2-retry.js';
import {
  MAX_FILE_SIZE_S3_NATIVE, MAX_IN_MEMORY_ASSEMBLY, DISCORD_UPLOAD_LIMIT, HUGGINGFACE_UPLOAD_LIMIT,
  MAX_FILE_SIZE_R2,
  CHUNK_SIZE_TELEGRAM,
  TELEGRAM_WEB_UPLOAD_LIMIT,
  TELEGRAM_CHUNKED_MAX_FILE_SIZE,
  MAX_TOTAL_CHUNKS,
} from '../../utils/chunk-limits.js';
import {
  canDiscardUncommittedFile,
  getRecordWithKey,
  registerFileRecord,
  putKvFileMetadata,
  deriveIndexId,
  STORAGE_PREFIXES,
} from '../../utils/file-record.js';
import { scheduleWarm } from '../../utils/byte-cache.js';

/** D1 是否可用（绑定名 DB）。 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

// 存储类型白名单
const VALID_STORAGE_TYPES = ['telegram', 'r2', 's3', 'discord', 'huggingface', 'webdav', 'github'];

// 用户状态 KV TTL（与 init.js 保持一致）
const USER_STATE_TTL = 86400 * 2;

// 成功完成后的响应快照 TTL：任务 KV 删除后，重复 complete 在该窗口内
// 重放同一响应。10 分钟足以覆盖客户端的自动重试，又不会长期占用 KV。
const DONE_SNAPSHOT_TTL_SECONDS = 10 * 60;

// 【P0-3】KV metadata 安全上限（Cloudflare 硬限制 1024 字节，留安全余量）
export const KV_METADATA_SAFE_LIMIT = 1000;

// 【修复 P1-5】R2 head 校验重试配置
const R2_HEAD_MAX_RETRIES = 3;
const R2_HEAD_RETRY_BASE_DELAY_MS = 300;

export const onRequestPost = observeUploadRequest('complete', handleUploadRequest);

async function handleUploadRequest(context) {
  const { request, env } = context;

  // ============================================================
  // 以下变量必须在函数作用域声明，以便外层 catch 访问（回滚/abort 兜底）
  // ============================================================
  let uploadId = null;
  let taskData = null;
  let r2Completed = false;          // R2 multipart 是否已完成
  let ownerId = null;
  let uploadedFileInfo = null;      // 已上传目标文件的最小标识
  let extraMetadata = {};           // 存储分支附加元数据（也用于回滚辅助）
  let responseFileKey = null;
  let metadataKey = null;
  let telegramNoticePayload = null;
  let storageType = null;
  let totalChunks = 0;
  let folderPath = '';
  let fileExtension = '';
  let nonR2ChunkBackend = null;
  let nonR2CleanupNeeded = false;
  let releaseTelegramTask;
  let releaseR2Task;
  let storedMetadata = null;        // 落库后的元数据，用于构造分享摘要

  try {
    // ============================================
    // 1. 强制鉴权
    // ============================================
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

    ownerId = getOwnerId(auth);
    if (!ownerId) {
      return jsonResponse({ error: '无法识别用户身份，拒绝完成上传' }, 401);
    }

    // ============================================
    // 2. 严格解析 JSON body
    // ============================================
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
    const replyToReceipt = receipt => {
      if (isSampledUpload(receipt.fileId) &&
          (!completionSha256 || receipt.completionSha256 !== completionSha256)) {
        return contentChangedResponse();
      }
      return jsonResponse(receipt.body || { error: '完成快照损坏' });
    };

    uploadId = body?.uploadId;
    if (
      !uploadId ||
      typeof uploadId !== 'string' ||
      !/^[a-f0-9]{16,64}$/i.test(uploadId)
    ) {
      return jsonResponse({ error: '缺少或非法 uploadId' }, 400);
    }

    // ============================================
    // 3. 读取并校验任务
    // ============================================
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
      const receipt = await readR2Completion(env, uploadId);
      if (receipt) {
        if (receipt.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
        if (isR2PublicationClaim(receipt)) {
          if (isSampledUpload(receipt.fileId) && (!completionSha256 || receipt.completionSha256 !== completionSha256)) return contentChangedResponse();
          const result = await reconcileR2Publication(env, uploadId, receipt);
          if (result.response) return result.response;
          // After the durable done receipt, the ordinary KV task/parts can expire
          // even if the client disconnected before cleanup.
          const cleanup = Promise.allSettled([
            env.img_url.delete('upload:' + uploadId), deletePartStates(env, uploadId, taskData?.totalChunks),
            deleteResumeMap(env, ownerId, receipt.fileId, uploadId), removePendingMultipart(env, ownerId, uploadId),
          ]);
          if (context.waitUntil) context.waitUntil(cleanup); else await cleanup;
          return replyToReceipt(result.receipt);
        }
        return replyToReceipt(receipt);
      }
    }
    if (!taskData || isChunkTaskExpired(taskData)) {
      if (nativeS3Id) return jsonResponse({ error: '上传任务不存在或已过期', code: 'UPLOAD_EXPIRED' }, 404);
      // 任务已删除 ≠ 一定失败：成功完成后的 10 分钟内留有响应快照。
      // 网络抖动导致客户端没收到首次响应而重发 complete 时，
      // 这里重放同一结果，而不是让用户面对「任务不存在」去全量重传。
      const doneSnapshot = await env.img_url.get(`upload-done:${uploadId}`, {
        type: 'json',
      });
      if (doneSnapshot && Number.isFinite(Number(doneSnapshot.expiresAt)) &&
          Date.now() < Number(doneSnapshot.expiresAt)) {
        if (doneSnapshot.ownerId !== ownerId) {
          return jsonResponse({ error: '无权操作该上传任务' }, 403);
        }
        return replyToReceipt(doneSnapshot);
      }
      const outcome = await readTelegramUploadOutcome(env, uploadId);
      if (outcome?.phase === 'done' && outcome.ownerId === ownerId) {
        return replyToReceipt(outcome);
      }
      const pendingSend = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
      if (pendingSend) return pendingSend;
      const pending = await unresolvedStagedWrite(env, uploadId, ownerId);
      return pending || jsonResponse({ error: '上传任务不存在或已过期', code: 'UPLOAD_EXPIRED' }, 404);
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
    totalChunks = Number(taskData.totalChunks || 0);
    if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse({ error: 'Invalid totalChunks in upload task.' }, 400);
    }

    const fileSizeNum = Number(taskData.fileSize || 0);
    if (!Number.isInteger(fileSizeNum) || fileSizeNum <= 0) {
      return jsonResponse({ error: 'Invalid fileSize in upload task.' }, 400);
    }

    storageType = String(taskData.storageMode || 'telegram').toLowerCase();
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
    folderPath = normalizeFolderPath(taskData.folderPath || '');
    fileExtension = getFileExtension(taskData.fileName);

    // ============================================
    // 4. R2 原生 Multipart 分支
    // ============================================
    if (nativeS3) {
      const result = await finalizeNativeS3(env, taskData, expectedChecksums);
      if (result.response) return result.response;
      responseFileKey = metadataKey = `s3:${result.key}`;
      extraMetadata.s3Key = result.key;
      if (result.versionId) extraMetadata.s3VersionId = result.versionId;
      // No rollback descriptor: a completed native multipart object is the
      // only copy of the bytes. A transient metadata error retries this task.
      if (result.recovered) {
        const found = await getRecordWithKey(env, metadataKey, {
          fresh: true, includeTrashed: true, strictIndex: true, prefixes: ['s3:'],
        });
        if (found.trashedAt) return nativeS3ContentConflictResponse();
        if (found.record) {
          if (found.kvKey !== metadataKey || found.record.metadata?.completionSha256 !== completionSha256 ||
              found.record.metadata?.s3Key !== result.key ||
              (found.record.metadata?.s3VersionId || null) !== (result.versionId || null)) return nativeS3ContentConflictResponse();
          storedMetadata = found.record.metadata;
        }
      }
    } else if (storageType === 'r2') {
      if (isFencedR2Id(uploadId) && isD1Enabled(env)) return unavailableR2Publication();
      if (!env.R2_BUCKET) {
        return jsonResponse({ error: 'R2 未配置，无法完成上传' }, 500);
      }
      if (
        !taskData.r2Multipart ||
        !taskData.r2Multipart.key ||
        !taskData.r2Multipart.uploadId
      ) {
        return jsonResponse(
          { error: 'R2 multipart 任务信息不完整，无法完成合并' },
          500
        );
      }

      // ---- 相位判定：object_ready 表示对象已合并，重入时跳过 complete ----
      // 上一轮已在 mp.complete() 成功后把相位写回任务 KV；此后无论 head
      // 校验还是元数据写入失败，重试都不应再次调用 mp.complete()
      // （uploadId 已失效，二次调用必然抛错并误触发 abort）。
      const completionPhase = taskData.completionPhase || 'uploading';
      let recoveringPublication = completionPhase === 'object_ready';
      let verifiedR2Object = null;
      let verifiedParts;
      if (expectedChecksums && completionPhase !== 'object_ready') {
        const stored = await listUploadedParts(env, uploadId, { mergeKv: true, strict: true, totalChunks });
        const verification = verifyPartReceipts(stored, expectedChecksums);
        if (verification.response) return verification.response;
        verifiedParts = verification.parts;
      }
      if (completionPhase === 'object_ready') {
        if (expectedChecksums && taskData.completionSha256 !== completionSha256) return contentChangedResponse();
        r2Completed = true;
        uploadedFileInfo = {
          type: 'r2',
          key: taskData.r2Multipart.key,
        };
        console.log(
          `Complete: resume from object_ready phase for uploadId=${uploadId}`
        );
      } else {
        // ---- 校验 parts ----
        // ============================================================
        // 服务端级续传兜底：前端 parts 不全时，用服务端持久化的 etag 补全
        //
        // 场景：用户在 A 设备传到一半，换到 B 设备续传。B 没有 localStorage
        // 快照，body.parts 是空的；但 etag 已经由 chunk.js 落在 KV 里了。
        // 没有这段兜底，跨设备续传会卡在"分片都在 R2，却凑不出 parts"上，
        // 只能全量重传。
        // ============================================================
        let rawParts = verifiedParts || (
          Array.isArray(body?.parts) && body.parts.length
            ? body.parts
            : Array.isArray(taskData.uploadedParts)
              ? taskData.uploadedParts
              : []);

        if (rawParts.length < totalChunks) {
          const serverParts = await listUploadedParts(env, uploadId);
          if (serverParts.length) {
            rawParts = mergeParts(serverParts, rawParts);
            console.log(
              `Complete: merged ${serverParts.length} server-side part(s) for uploadId=${uploadId}`
            );
          }
        }

        const parts = rawParts
          .filter(
            (p) =>
              p &&
              Number.isInteger(p.partNumber) &&
              p.partNumber > 0 &&
              typeof p.etag === 'string' &&
              p.etag.length > 0
          )
          .map((p) => ({ partNumber: p.partNumber, etag: p.etag }))
          .sort((a, b) => a.partNumber - b.partNumber);

        const uniquePartNumbers = new Set(parts.map((p) => p.partNumber));
        if (parts.length !== totalChunks || uniquePartNumbers.size !== totalChunks) {
          return jsonResponse(
            {
              error:
                `分片信息不完整或重复：预期 ${totalChunks} 个，` +
                `实际有效 ${parts.length} 个，去重后 ${uniquePartNumbers.size} 个`,
            },
            400
          );
        }

        for (let i = 1; i <= totalChunks; i++) {
          if (!uniquePartNumbers.has(i)) {
            return jsonResponse({ error: `缺少 partNumber ${i}` }, 400);
          }
        }

        const mp = env.R2_BUCKET.resumeMultipartUpload(
          taskData.r2Multipart.key,
          taskData.r2Multipart.uploadId
        );

        // ---- 执行 complete ----
        try {
          const object = await mp.complete(parts);
          // Workers R2 resolves complete() with persisted object metadata.
          // Older adapters/incomplete metadata and conflicting sizes still
          // require an authoritative head; an exception always recovers by head.
          if (object?.key === taskData.r2Multipart.key &&
              Number.isSafeInteger(object.size) && object.size === fileSizeNum &&
              typeof object.etag === 'string' && object.etag.trim()) verifiedR2Object = object;
        } catch (err) {
          console.error('R2 multipart complete error:', err);

          let headObj = null;
          let headErr = null;
          try {
            headObj = await retryR2Op(
              () => env.R2_BUCKET.head(taskData.r2Multipart.key),
              { maxAttempts: 2, baseDelayMs: 200, maxDelayMs: 800 }
            );
          } catch (e) {
            headErr = e;
          }

          if (headErr) {
            console.error(
              'R2 head after complete error failed, preserving task for retry:',
              headErr
            );
            return jsonResponse(
              {
                error: `R2 合并结果暂无法确认，请稍后重试: ${err.message || err}`,
                code: 'R2_COMPLETE_RETRY',
              },
              503
            );
          }

          if (matchesR2TaskObject(headObj, taskData)) {
            if (expectedChecksums) {
              try {
                if (!await verifyRecoveredR2Object(env.R2_BUCKET, taskData, expectedChecksums, headObj.etag)) {
                  return contentChangedResponse();
                }
              } catch {
                return jsonResponse({ error: 'R2 合并结果暂无法校验', code: 'R2_COMPLETE_RETRY', retryable: true }, 503);
              }
            }
            console.warn(
              `Complete: mp.complete threw but object exists with matching size, ` +
                `treating as merged (uploadId=${uploadId})`
            );
            verifiedR2Object = headObj;
            recoveringPublication = true;
          } else if (headObj) {
            // This may be a replacement under the same key. Never delete,
            // abort or publish something that cannot be tied to this session.
            return r2ConflictResponse();
          } else {
            const errKind = classifyR2Error(err);
            // 瞬态 R2 合并失败且对象尚不存在：不贸然 abort（保留已传好的全部分片，客户端重试 complete 即可）
            if (errKind === 'transient') {
              console.warn(
                `Complete transient failure with no object yet, preserving parts for retry (uploadId=${uploadId})`
              );
              return jsonResponse(
                {
                  error: `R2 合并暂时失败，请稍后重试: ${err.message || err}`,
                  code: 'R2_COMPLETE_RETRY',
                },
                503
              );
            }
            // Even after a definitive multipart error, another isolate may
            // have completed between the HEAD and our cleanup. Reconcile again.
            try {
              const { retained } = await abortUnmergedR2(env.R2_BUCKET, taskData.r2Multipart.key, taskData.r2Multipart.uploadId);
              if (retained) return r2ConflictResponse();
              await Promise.allSettled([
                removePendingMultipart(env, ownerId, uploadId),
                deletePartStates(env, uploadId, totalChunks),
              ]);
            } catch (abortErr) {
              console.warn('R2 multipart cleanup unconfirmed:', abortErr?.message);
              if (errKind !== 'expired' || classifyR2Error(abortErr) !== 'expired') return r2ConflictResponse();
            }
            return jsonResponse(
              {
                error: `R2 合并失败: ${err.message || err}`,
                code: errKind === 'expired' ? 'R2_UPLOAD_EXPIRED' : 'R2_COMPLETE_FAILED',
              },
              errKind === 'expired' ? 404 : 500
            );
          }
        }

        // ---- complete 成功（或已判定合并成功）：立即落 object_ready 相位 ----
        r2Completed = true;
        uploadedFileInfo = {
          type: 'r2',
          key: taskData.r2Multipart.key,
        };
        if (expectedChecksums) taskData.completionSha256 = completionSha256;
        if (verifiedR2Object?.etag) taskData.r2ObjectEtag = verifiedR2Object.etag;
        await persistTaskPhase(env, uploadId, taskData, 'object_ready').catch(
          (e) => console.warn('persistTaskPhase(object_ready) failed:', e)
        );

      }

      // ============================================================
      // ---- head 校验最终对象大小 ----
      // ============================================================
      let headObj = verifiedR2Object;
      let headErr = null;
      if (!headObj) {
        try {
          headObj = await retryR2Op(
            () => env.R2_BUCKET.head(taskData.r2Multipart.key),
            {
              maxAttempts: R2_HEAD_MAX_RETRIES,
              baseDelayMs: R2_HEAD_RETRY_BASE_DELAY_MS,
              maxDelayMs: 1800,
              onRetry: (err, attempt, delayMs) => {
                console.warn(
                  `R2 head retry ${attempt}/${R2_HEAD_MAX_RETRIES} (wait=${delayMs}ms):`,
                  err?.message || err
                );
              },
            }
          );
        } catch (err) {
          headErr = err;
        }
      }

      if (headErr) {
        console.error(
          'R2 head failed after retries, preserving object for retry:',
          headErr
        );
        return jsonResponse(
          {
            error: `R2 校验暂时失败，请稍后重试: ${headErr.message || headErr}`,
            code: 'R2_HEAD_RETRY',
          },
          503
        );
      }

      if (!headObj || !matchesR2TaskObject(headObj, taskData)) return r2ConflictResponse();
      // An old object_ready task may predate storing ETag. Check its actual
      // bytes on this legacy recovery path, not on the ordinary success path.
      if (completionPhase === 'object_ready' && expectedChecksums && !taskData.r2ObjectEtag &&
          !await verifyRecoveredR2Object(env.R2_BUCKET, taskData, expectedChecksums, headObj.etag)) {
        return r2ConflictResponse();
      }

      if (headObj.etag) taskData.r2ObjectEtag = headObj.etag;
      responseFileKey = `r2:${taskData.r2Multipart.key}`;
      metadataKey = responseFileKey;
      extraMetadata.r2Key = taskData.r2Multipart.key;
      if (recoveringPublication) {
        const published = await findR2Publication(env, taskData, completionSha256);
        if (published.conflict) {
          return r2ConflictResponse();
        }
        storedMetadata = published.metadata;
      }
    }
    // ============================================
    // 4.5 Telegram 虚拟分片清单合并分支（零字节回拉 / O(1) 内存）
    //     所有分片已在 chunk.js 直传 Telegram 频道；这里仅校验 part 完整性，
    //     把各片 (fileId, msgId, size) 写入 Manifest 元数据。
    // ============================================
    else if (storageType === 'telegram' && taskData.chunkBackend === 'telegram') {
      releaseTelegramTask = await acquireTelegramUploadGuard(env, uploadId);
      if (!releaseTelegramTask) {
        return jsonResponse({ error: '任务正在处理，请重试', code: 'TG_TASK_BUSY', retryable: true }, 503);
      }
      const outcome = await readTelegramUploadOutcome(env, uploadId);
      if (outcome?.phase === 'done') return replyToReceipt(outcome);
      if (outcome?.phase === 'canceled') {
        return jsonResponse({ error: '上传任务已取消', code: 'UPLOAD_CANCELED' }, 409);
      }

      responseFileKey = await telegramUploadFileKey(uploadId, taskData.fileName);
      metadataKey = responseFileKey;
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

      const nominalChunkSize = Number(taskData.chunkSize) || CHUNK_SIZE_TELEGRAM;
      const telegramChunks = [];
      let totalSum = 0;

      for (let i = 1; i <= totalChunks; i += 1) {
        const part = byNumber.get(i);
        const ref = decodeTelegramPartRef(part.etag);
        if (!ref || !ref.fileId) {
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
          Number.isInteger(part.size) && part.size > 0 ? part.size : expectedSize;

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

      if (!outcome) {
        await writeTelegramUploadOutcome(env, uploadId, { phase: 'finalizing', ownerId });
      }
      const firstChunk = telegramChunks[0];
      taskData.telegramMessageId = firstChunk.msgId || taskData.telegramMessageId;

      extraMetadata.telegramChunked = true;
      extraMetadata.telegramChunkSize = nominalChunkSize;
      extraMetadata.telegramChunks = telegramChunks;
      extraMetadata.telegramFileId = firstChunk.fileId;
      if (firstChunk.msgId) {
        extraMetadata.telegramMessageId = firstChunk.msgId;
      }
      extraMetadata.signedLink = false;

      telegramNoticePayload = {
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
    }
    // ============================================
    // 5. 非 R2 原生分支：单缓冲内存拼装
    // ============================================
    else {
      const chunkBackend = resolveChunkBackend(taskData, env);
      nonR2ChunkBackend = chunkBackend;

      // ---- 内存拼装上限（分片已完整，出错则清理分片） ----
      if (fileSizeNum > MAX_IN_MEMORY_ASSEMBLY) {
        await cleanupUploadTask(uploadId, totalChunks, chunkBackend, env).catch(
          (e) => console.error('Cleanup on MAX_IN_MEMORY_ASSEMBLY failed:', e)
        );
        return jsonResponse(
          {
            error:
              `该存储节点分片合并需要内存拼装，文件 ${formatBytes(fileSizeNum)} ` +
              `超过上限 ${formatBytes(MAX_IN_MEMORY_ASSEMBLY)}，请使用 R2 或减小文件。`,
          },
          413
        );
      }

      // These adapters accept a bounded, known-length request stream. Validate
      // every part BEFORE claiming or starting the irreversible provider write;
      // keep the verified pieces but avoid a second contiguous file allocation.
      const streamParts = typeof FixedLengthStream === 'function' &&
        (storageType === 'webdav' || (storageType === 'github' && getGitHubConfig(env).mode === 'releases'));
      const assemble = () => assembleStagedChunks(env, uploadId, totalChunks, chunkBackend, fileSizeNum, expectedChecksums, streamParts);
      nonR2CleanupNeeded = true; // only after metadata and the completion snapshot succeed

      if (isBufferedUploadBackend(storageType)) {
        const result = await finalizeStagedWrite(env, { ...taskData, uploadId }, completionSha256, () => {
          if (!isUploadBackendConfigured(storageType, env)) {
            return { response: jsonResponse({ error: `${storageType} 未配置，无法完成上传` }, 500) };
          }
          return assemble();
        }, async bytes => {
          const body = streamParts ? verifiedPartStream(bytes, fileSizeNum) : bytes;
          try {
            const { key, fields } = await writeBufferedObject(env, storageType, body, {
              fileName: taskData.fileName, extension: fileExtension, contentType: taskData.fileType,
              folderPath, staged: true, byteLength: fileSizeNum,
            });
            return { key, fields };
          } finally {
            // Provider setup (e.g. MKCOL) may fail before consuming the stream.
            if (streamParts && !body.locked) void body.cancel().catch(() => {});
          }
        });
        if (result.response) return result.response;
        responseFileKey = metadataKey = result.receipt.key;
        Object.assign(extraMetadata, result.receipt.fields);
        if (result.recovered) {
          const published = await recoverStagedPublication(env, taskData, result.receipt, completionSha256);
          if (published.response) return published.response;
          storedMetadata = published.metadata;
        }
      } else if (storageType === 'telegram') {
        // Historical v2 tasks stored raw chunks before the virtual manifest
        // protocol. Their one final Telegram POST needs the same durable fence.
        const outcome = await finalizeStagedWrite(env, { ...taskData, uploadId }, completionSha256, assemble, async bytes => {
          const file = new File([bytes], taskData.fileName, { type: taskData.fileType || 'application/octet-stream' });
          const sent = await uploadToTelegram(file, env);
          if (!sent.success) throw new Error('unconfirmed Telegram send');
          return { key: `${sent.fileId}.${fileExtension}`, fields: {
            telegramFileId: sent.fileId, telegramMessageId: sent.messageId,
          } };
        });
        if (outcome.response) return outcome.response;
        const result = { fileId: outcome.receipt.fields.telegramFileId, messageId: outcome.receipt.fields.telegramMessageId };
        metadataKey = outcome.receipt.key;
        taskData.telegramMessageId = result.messageId || taskData.telegramMessageId;
        if (outcome.recovered) {
          const published = await recoverStagedPublication(env, taskData, outcome.receipt, completionSha256);
          if (published.response) return published.response;
          storedMetadata = published.metadata;
        }
        responseFileKey = await buildTelegramDirectId(
          result.fileId,
          fileExtension,
          taskData.fileName,
          taskData.fileType,
          taskData.fileSize,
          taskData.telegramMessageId,
          env
        );
        // 未配置密钥时返回 null（fail-closed），必须在写元数据之前拦掉
        if (!responseFileKey) {
          return jsonResponse(
            {
              error: SIGNED_LINK_SECRET_MISSING_MESSAGE,
              code: "SIGNED_LINK_SECRET_NOT_CONFIGURED",
            },
            503
          );
        }
        extraMetadata.signedLink = shouldUseSignedTelegramLinks(env);
        extraMetadata.telegramFileId = result.fileId;
        if (!outcome.recovered) telegramNoticePayload = {
          replyToMessageId: taskData.telegramMessageId || undefined,
          directLink: buildTelegramDirectLink(
            env,
            responseFileKey,
            new URL(request.url).origin
          ),
          fileId: result.fileId,
          messageId: taskData.telegramMessageId || undefined,
          fileName: taskData.fileName,
          fileSize: taskData.fileSize,
        };
      } else {
        return jsonResponse(
          { error: `不支持的存储类型：${storageType}` },
          400
        );
      }
    }

    // ============================================
    // 7. 写入文件元数据
    //    - 完整元数据写入 KV value，metadata 仅保留最小字段
    //    - 写入失败（含 applyShareOptions 抛错）→ 回滚已上传目标文件
    //    - 写入成功后立即清空 uploadedFileInfo
    // ============================================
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
        uploadedFileInfo = null;
      } catch (metaError) {
        if (indexDispatched) return pendingR2Publication();
        if (fenceAttempted) return unavailableR2Publication();
        console.error('Chunked file publication failed:', metaError?.name || 'Error');

        // 回滚已上传目标文件
        // 【状态机】R2 分支在 object_ready 相位下**不回滚对象**：
        // 任务 KV 与相位已保留，客户端重试 complete 会从「写元数据」
        // 这一步续跑；此时删对象等于销毁已合并的数据，重试将永远失败。
        // 非 R2 分支不受影响：分片仍在，回滚目标文件后重试会重新拼装上传。
        const keepObjectForRetry =
          nativeS3 || nonR2CleanupNeeded || (storageType === 'r2' && r2Completed) ||
          (storageType === 'telegram' && taskData.chunkBackend === 'telegram') ||
          (uploadedFileInfo && !await canDiscardUncommittedFile(env, metadataKey));
        if (uploadedFileInfo && !keepObjectForRetry) {
          await rollbackUploadedFile(uploadedFileInfo, env);
          uploadedFileInfo = null;
        } else if (keepObjectForRetry) {
          uploadedFileInfo = null;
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

    // ============================================
    // 8. Telegram 上传通知（有 waitUntil 时放后台，避免刚传完大文件立刻 sendMessage 阻塞响应）
    // ============================================
    if (storageType === 'telegram' && telegramNoticePayload) {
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

    // ============================================
    // 9. 组装最终响应并持久化 10 分钟幂等快照
    //    先落快照再删主任务键，保证网络抖动重发 complete 时可重放同一结果。
    // ============================================
    if (isTelegramChunked) {
      await cleanupCommittedTelegramTask(context, uploadId, taskData);
      return jsonResponse(finalResponse);
    }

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

    const snapshotTtl = nonR2CleanupNeeded ? STAGED_COMMIT_TTL_SECONDS : DONE_SNAPSHOT_TTL_SECONDS;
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
    const doneWrite = isStagedSessionId(uploadId) ? finishStagedSession(env, uploadId, snapshot) :
      env.img_url.put(`upload-done:${uploadId}`, JSON.stringify(snapshot), { expirationTtl: snapshotTtl });
    if (nonR2CleanupNeeded) {
      try { await doneWrite; } catch {
        return jsonResponse({ code: 'STAGED_COMMIT_UNAVAILABLE', retryable: true, error: '文件已登记，完成回执暂不可用，请使用同一上传任务重试。' }, 503);
      }
    } else if (nativeS3) {
      await doneWrite;
    } else {
      await doneWrite.catch((e) => console.warn('write done snapshot failed:', e));
    }

    await env.img_url.delete(nativeS3 ? s3NativeTaskKey(uploadId) : `upload:${uploadId}`).catch(() => {});

    // ============================================
    // 10. 并行清理临时状态（有 waitUntil 时放后台，不阻塞响应返回）
    // ============================================
    const cleanupJobs = [
      deletePartStates(env, uploadId, totalChunks).catch((e) =>
        console.error('deletePartStates failed:', e)
      ),
      deleteResumeMap(env, ownerId, taskData?.fileId, uploadId).catch((e) =>
        console.error('deleteResumeMap failed:', e)
      ),
      removePendingMultipart(env, ownerId, uploadId).catch((e) => {
        console.error('removePendingMultipart on success failed:', e);
      }),
    ];
    if (nonR2CleanupNeeded && nonR2ChunkBackend) {
      cleanupJobs.push(
        cleanupUploadTask(uploadId, totalChunks, nonR2ChunkBackend, env).catch(
          (e) => console.error('Cleanup after success failed:', e)
        )
      );
    }
    const runCleanup = Promise.allSettled(cleanupJobs);
    if (typeof context.waitUntil === 'function') {
      context.waitUntil(runCleanup);
    } else {
      await runCleanup;
    }

    // 防御性兜底（正常情况下第 7 步已清空）
    uploadedFileInfo = null;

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
  } catch (error) {
    // ============================================
    // 异常兜底
    // ============================================

    if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
    // A receipt/index read can fail before we have even checked ownership.
    // Only the explicit, verified provider failures above can abandon an R2 session.
    if (releaseR2Task || isFencedR2Id(uploadId) || taskData?.storageMode === 'r2') {
      return jsonResponse({ error: 'R2 完成状态暂时无法确认，请重试', code: 'R2_COMPLETE_RETRY', retryable: true }, 503);
    }
    if (uploadedFileInfo && await canDiscardUncommittedFile(env, metadataKey)) {
      await rollbackUploadedFile(uploadedFileInfo, env);
    }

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

function integrityRepairResponse(missingChunks) {
  return jsonResponse({
    error: '部分分片的 SHA-256 回执缺失或不匹配',
    code: 'CHUNKS_INCOMPLETE',
    missingChunks,
    retryable: true,
  }, 409);
}

function verifyPartReceipts(parts, expectedChecksums) {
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

function r2ConflictResponse() {
  return jsonResponse({ error: '目标对象或文件登记与当前任务不一致；已保留恢复凭据，请先核对原文件。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false }, 409);
}

function nativeS3ContentConflictResponse() {
  return jsonResponse({ error: '已保存的 S3 对象或记录与当前任务不一致，请检查后重试', code: 'S3_COMPLETE_CONFLICT' }, 409);
}

function contentChangedResponse() {
  return jsonResponse({ error: '候选上传已完成，但文件内容不同', code: 'UPLOAD_CONTENT_CHANGED' }, 409);
}

async function verifyRecoveredR2Object(bucket, task, expected, etag) {
  // R2 may complete a request whose response was lost. A size-only HEAD
  // cannot identify which candidate won; verify the object only on this path.
  for (let i = 0; i < expected.length; i++) {
    const offset = i * task.chunkSize;
    const length = Math.min(task.chunkSize, task.fileSize - offset);
    const part = await bucket.get(task.r2Multipart.key, {
      range: { offset, length },
      ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
    });
    if (!part?.body) return false;
    if (typeof crypto.DigestStream === 'function') {
      const verification = verifyChunkStream(part.body, expected[i]);
      try {
        await verification.body.pipeTo(new WritableStream());
      } catch (error) {
        if (verification.invalid) return false;
        throw error;
      }
    } else if (await chunkSha256(await part.arrayBuffer()) !== expected[i]) {
      return false;
    }
  }
  return true;
}

function telegramDoneOutcome(task, body, completionSha256) {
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

function buildCompletionResponse(task, fileKey, metadata) {
  return {
    success: true,
    src: `/file/${fileKey}`,
    fileName: task.fileName,
    fileSize: task.fileSize,
    ...(buildShareSummary(metadata, fileKey) || {}),
  };
}

async function cleanupCommittedTelegramTask(context, uploadId, task) {
  const { env } = context;
  const cleanup = Promise.allSettled([
    env.img_url.delete(`upload:${uploadId}`),
    deleteResumeMap(env, task.ownerId, task.fileId, uploadId),
    forgetTelegramUploadParts(env, uploadId, task.totalChunks),
  ]);
  if (typeof context.waitUntil === 'function') context.waitUntil(cleanup);
  else await cleanup;
}

// ============================================
// 工具函数
// ============================================

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function validateCompletionTarget(storageMode, fileSize, taskData = null) {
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
 * 合并两份 part 清单，按 partNumber 去重。
 *
 * 服务端持久化的 etag 优先 —— 它是 R2 / Telegram 真实返回值的落库记录，
 * 比前端传来的更可信（前端可能带着过期快照）。
 *
 * @param {Array<{partNumber:number, etag:string, size?:number}>} authoritative 优先采信
 * @param {Array<{partNumber:number, etag:string, size?:number}>} supplement 仅补充缺失项
 */
function mergeParts(authoritative, supplement) {
  const merged = [];
  const seen = new Set();

  const take = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || !Number.isInteger(item?.partNumber)) continue;
      if (typeof item.etag !== 'string' || !item.etag) continue;
      if (seen.has(item.partNumber)) continue;
      seen.add(item.partNumber);
      const sizeNum = Number(item.size);
      merged.push({
        partNumber: item.partNumber,
        etag: item.etag,
        ...(Number.isInteger(sizeNum) && sizeNum > 0 ? { size: sizeNum } : {}),
      });
    }
  };

  take(authoritative);
  take(supplement);

  return merged.sort((a, b) => a.partNumber - b.partNumber);
}

function verifiedPartStream(parts, length) {
  function* consume() {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      parts[i] = null;
      // Do not enqueue a whole 20 MiB part into a stream adapter at once.
      for (let at = 0; at < part.length; at += 256 * 1024) yield part.subarray(at, at + 256 * 1024);
    }
  }
  return sizedByteStream(consume(), length);
}

async function assembleStagedChunks(env, uploadId, totalChunks, chunkBackend, fileSizeNum, expectedChecksums, streamParts) {
  const parts = streamParts ? [] : null;
  const completeBuffer = streamParts ? null : new Uint8Array(fileSizeNum);
  let offset = 0;

  for (let i = 0; i < totalChunks; i++) {
    let chunkData;
    try {
      chunkData = await readChunkData(uploadId, i, chunkBackend, env);
    } catch (err) {
      console.error(`readChunkData ${i} error:`, err);
      return { response: jsonResponse(
        { error: `读取分片 ${i} 暂时失败，请稍后重试`, code: 'CHUNK_READ_RETRY' },
        503
      ) };
    }
    if (!chunkData) {
      return { response: jsonResponse(
        { error: `分片 ${i} 数据缺失`, code: 'CHUNK_MISSING' },
        400
      ) };
    }
    const bytes = ArrayBuffer.isView(chunkData)
      ? new Uint8Array(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength) : new Uint8Array(chunkData);
    if (offset + bytes.byteLength > fileSizeNum) {
      return { response: jsonResponse(
        { error: `分片 ${i} 超出声明文件大小`, code: 'CHUNK_OVERFLOW' },
        400
      ) };
    }
    if (expectedChecksums && await chunkSha256(bytes) !== expectedChecksums[i]) {
      return { response: integrityRepairResponse([i]) };
    }
    if (parts) parts.push(bytes);
    else completeBuffer.set(bytes, offset);
    offset += bytes.byteLength;
  }

  if (offset !== fileSizeNum) {
    return { response: jsonResponse(
      {
        error: `分片实际总大小 ${offset} 与声明 ${fileSizeNum} 不一致`,
        code: 'CHUNK_TOTAL_MISMATCH',
      },
      400
    ) };
  }
  return { buffer: parts || completeBuffer.buffer };
}

async function readChunkData(uploadId, chunkIndex, chunkBackend, env) {
  if (chunkBackend === 'r2') {
    if (!env.R2_BUCKET) return null;
    const object = await env.R2_BUCKET.get(chunkObjectKey(uploadId, chunkIndex));
    if (!object) return null;
    return await object.arrayBuffer();
  }
  return await env.img_url.get(chunkDataKey(uploadId, chunkIndex), {
    type: 'arrayBuffer',
  });
}

async function cleanupUploadTask(uploadId, totalChunks, chunkBackend, env) {
  try {
    if (chunkBackend === 'r2' && env.R2_BUCKET) {
      const toDelete = [];
      for (let i = 0; i < totalChunks; i++) {
        toDelete.push(env.R2_BUCKET.delete(chunkObjectKey(uploadId, i)));
      }
      await Promise.allSettled(toDelete);
      return;
    }

    if (chunkBackend === 'kv') {
      const toDelete = [];
      for (let i = 0; i < totalChunks; i++) {
        toDelete.push(env.img_url.delete(chunkDataKey(uploadId, i)));
      }
      await Promise.allSettled(toDelete);
    }
  } catch (error) {
    console.error('Cleanup error:', error);
  }
}

/**
 * 把完成相位写回任务 KV（uploading → object_ready）。
 *
 * 保留任务原有到期时间，避免完成重试延长 R2 任务寿命。
 * 写失败由调用方兜底：重入时回到 complete-错误分支的 head 判定，
 * 不会造成数据损坏，只是多一次探测。
 */
async function persistTaskPhase(env, uploadId, taskData, phase) {
  if (!env?.img_url || !uploadId) return;
  await env.img_url.put(
    `upload:${uploadId}`,
    JSON.stringify({ ...taskData, completionPhase: phase }),
    chunkTaskExpiration(taskData)
  );
}

/**
 * 从 user-multiparts:<ownerId> 移除该任务的待处理 multipart 记录。
 */
async function removePendingMultipart(env, ownerId, uploadId) {
  if (!env?.img_url || !ownerId || !uploadId) return;
  const key = `user-multiparts:${ownerId}`;
  try {
    const raw = await env.img_url.get(key, { type: 'json' });
    if (!Array.isArray(raw) || raw.length === 0) return;
    const filtered = raw.filter((e) => e && e.uploadId !== uploadId);
    if (filtered.length === raw.length) return;
    await env.img_url.put(key, JSON.stringify(filtered), {
      expirationTtl: USER_STATE_TTL,
    });
  } catch (err) {
    console.error('removePendingMultipart error:', err);
  }
}

/**
 * 安全写入文件元数据。
 *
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

async function uploadToTelegram(file, env) {
  const formData = new FormData();
  formData.append('chat_id', envValue(env, 'TG_CHAT_ID'));

  const { method: apiEndpoint, field } = getTelegramUploadMethodAndField(
    file.type
  );
  formData.append(field, file);

  try {
    const response = await fetch(buildTelegramBotApiUrl(env, apiEndpoint), {
      method: 'POST',
      body: formData,
    });
    const data = await response.json();

    if (!response.ok || !data.ok) {
      if (apiEndpoint === 'sendAudio' && response.status === 400 && data?.ok === false) {
        const docFormData = new FormData();
        docFormData.append('chat_id', envValue(env, 'TG_CHAT_ID'));
        docFormData.append('document', file);

        const docResponse = await fetch(
          buildTelegramBotApiUrl(env, 'sendDocument'),
          {
            method: 'POST',
            body: docFormData,
          }
        );
        const docData = await docResponse.json();
        if (docResponse.ok && docData.ok) {
          const fileId = pickTelegramFileId(docData);
          if (!fileId)
            return {
              success: false,
              error: 'Telegram 已接收文件，但未返回可用的文件 ID',
            };
          return {
            success: true,
            fileId,
            messageId: docData?.result?.message_id,
          };
        }
      }
      return { success: false, error: data.description || '上传失败' };
    }

    const fileId = pickTelegramFileId(data);
    if (!fileId)
      return {
        success: false,
        error: 'Telegram 已接收文件，但未返回可用的文件 ID',
      };
    return {
      success: true,
      fileId,
      messageId: data?.result?.message_id,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function getFileExtension(fileName) {
  const ext = String(fileName || '').split('.').pop()?.toLowerCase();
  if (!ext || ext === String(fileName || '').toLowerCase()) return 'bin';
  return ext.replace(/[^a-z0-9]/g, '') || 'bin';
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
}
