// @ts-check
import { readExactUploadBytes } from '../../utils/upload-body.js';
import { sessionError } from '../../utils/staged-upload-session.js';
import { hasR2MultipartHandle, getOwnerId, readUploadTask, computeExpectedChunkSize } from '../../utils/upload-task.js';
import { isS3NativeId, isS3NativeTask, sendNativeS3Part } from '../../utils/s3-native-upload.js';
import { chunkSha256, isChunkSha256, isSampledUpload } from '../../utils/upload-integrity.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { pendingTelegramSendResponse } from '../../utils/telegram-permit.js';
import { transferTelegramPart } from '../../utils/telegram-transfer.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  chunkDataKey, chunkObjectKey, resolveChunkBackend,
  isChunkTaskExpired,
  LEGACY_CHUNK_TTL_SECONDS,
} from '../../utils/chunk-state.js';
import { uploadR2Part } from '../../utils/r2-upload-part.js';
import {
  MAX_TOTAL_CHUNKS,
  MAX_FILE_SIZE_R2,
  CHUNK_SIZE_TELEGRAM,
} from '../../utils/chunk-limits.js';

// 单个分片硬上限
// 必须 >= CHUNK_SIZE_R2（当前 50MB），且低于 Workers 100MB 请求体上限。
const MAX_CHUNK_SIZE = 64 * 1024 * 1024; // 64MB

// KV 单值上限 25MB，留安全余量按 24MB 作为 KV 分片硬上限。
// 仅在 chunkBackend === 'kv' 时生效；R2 分片无此限制。
const MAX_KV_CHUNK_SIZE = 24 * 1024 * 1024; // 24MB

// KV 暂存分片仍使用旧任务的 TTL。
const CHUNK_KV_TTL_SECONDS = LEGACY_CHUNK_TTL_SECONDS;

export const onRequestPost = observeUploadRequest('chunk', handleUploadRequest);
async function handleUploadRequest(context, timing) {
  const { request, env } = context;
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

    const ownerId = getOwnerId(auth);
    if (!ownerId) {
      return jsonResponse({ error: '无法识别用户身份，拒绝分片上传' }, 401);
    }

    // ============================================
    // 2. 解析分片坐标（协议 v2 查询参数）
    // ============================================
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse({ error: 'Invalid request URL' }, 400);
    }

    const queryUploadId = url.searchParams.get('uploadId');
    const queryChunkIndex = url.searchParams.get('chunkIndex');

    // v2 坐标必须在查询参数中。
    if (
      (queryUploadId !== null && !/^[a-f0-9]{16,64}$/i.test(queryUploadId)) ||
      (queryChunkIndex !== null && !/^\d+$/.test(queryChunkIndex))
    ) {
      return jsonResponse({ error: 'uploadId / chunkIndex 查询参数格式错误' }, 400);
    }

    if (!queryUploadId || queryChunkIndex === null) return jsonResponse({ error: '缺少分片坐标' }, 400);
    const uploadId = queryUploadId;
    const chunkIndex = Number(queryChunkIndex);
    const ticket = request.headers.get('X-Upload-Permit');
    const pipeline = !ticket && chunkIndex > 0 && Number.isSafeInteger(chunkIndex) &&
      request.headers.get('X-Telegram-Pipeline') === '1';
    const taskData = await readUploadTask(env, uploadId, ticket, pipeline
      ? { chunkIndex, attempt: request.headers.get('X-Telegram-Upload-Attempt'), ownerId } : null);
    if (taskData?.uploadProtocol !== 2 || isChunkTaskExpired(taskData)) {
      return await pendingTelegramSendResponse(env.DB, uploadId, ownerId) || jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);
    }
    if (isS3NativeId(uploadId) && !isS3NativeTask(taskData)) return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);
    if (taskData.ownerId !== ownerId) return jsonResponse({ error: 'Forbidden' }, 403);

    if (taskData.stagedPhase && taskData.stagedPhase !== 'uploading') {
      return jsonResponse({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false, error: '目标提交已开始；请核对原任务，不要再写入分片。' }, 409);
    }

    const totalChunks = Number(taskData.totalChunks || 0);
    const declaredFileSize = Number(taskData.fileSize || 0);

    if (!Number.isSafeInteger(totalChunks) || totalChunks <= 0) {
      return jsonResponse({ error: 'Invalid totalChunks in upload task.' }, 400);
    }

    if (totalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse(
        { error: `totalChunks 超过上限 (${MAX_TOTAL_CHUNKS})` },
        400
      );
    }

    if (!Number.isSafeInteger(declaredFileSize) || declaredFileSize <= 0) {
      return jsonResponse({ error: 'Invalid fileSize in upload task.' }, 400);
    }

    if (declaredFileSize > MAX_FILE_SIZE_R2) {
      return jsonResponse(
        { error: `fileSize 超过上限 (${MAX_FILE_SIZE_R2} bytes)` },
        413
      );
    }

    if (chunkIndex >= totalChunks) {
      return jsonResponse(
        { error: `chunkIndex ${chunkIndex} 超出范围 (0 ~ ${totalChunks - 1})` },
        400
      );
    }

    // ============================================
    // 4. 分片大小校验（关键防御）
    //
    if (taskData.remoteSourceId) return jsonResponse({ error: '该任务需要从原 URL 获取分片', code: 'URL_CHUNK_REQUIRED' }, 409);
    if (request.headers.get('Content-Type')?.toLowerCase().includes('multipart/form-data')) {
      return jsonResponse({ error: '需要原始分片正文' }, 415);
    }
    const chunkSize = Number(request.headers.get('Content-Length'));
    if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
      return jsonResponse({ error: '缺少或非法 Content-Length', code: 'CHUNK_LENGTH_MISSING' }, 400);
    }
    if (chunkSize > MAX_CHUNK_SIZE) return jsonResponse({ error: '单个分片超过上限' }, 413);
    if (chunkSize !== computeExpectedChunkSize(taskData, chunkIndex, totalChunks, declaredFileSize)) {
      return jsonResponse({ error: '分片长度与任务不匹配', code: 'CHUNK_SIZE_MISMATCH' }, 400);
    }
    const headerSha256 = request.headers.get('X-Chunk-SHA256');
    const sha256 = isChunkSha256(headerSha256) ? headerSha256 : null;
    if (isSampledUpload(taskData.fileId) && !sha256) {
      return jsonResponse({ error: '缺少有效的分片 SHA-256', code: 'CHUNK_SHA256_REQUIRED' }, 400);
    }
    const chunkBackend = resolveChunkBackend(taskData, env);
    if (timing) timing.backend = chunkBackend;
    if (taskData.storageMode === 'telegram' && chunkBackend === 'telegram') {
      if (!sha256 || !request.body || chunkSize > CHUNK_SIZE_TELEGRAM) return jsonResponse({ error: 'Telegram 分片契约无效' }, 400);
      return await transferTelegramPart(context, taskData, chunkIndex, chunkSize, sha256, () => request.body, timing);
    }
    if (isS3NativeTask(taskData)) return await sendNativeS3Part(context, taskData, chunkIndex, chunkSize, sha256, timing);
    const nativeR2 = taskData.storageMode === 'r2';
    const r2Task = nativeR2 && env.R2_BUCKET && hasR2MultipartHandle(taskData) ? taskData : null;
    if (nativeR2 && !r2Task) {
      return jsonResponse({ error: 'R2 multipart 任务信息不完整' }, 500);
    }
    if (nativeR2 && typeof FixedLengthStream === 'function') {
      if (!request.body?.pipeTo) return jsonResponse({ error: '分片正文不可流式读取', code: 'CHUNK_STREAM_UNAVAILABLE' }, 400);
      return await uploadR2Part(env, r2Task, { uploadId, chunkIndex, size: chunkSize, sha256, body: request.body, signal: request.signal, timing });
    }
    if (chunkBackend === 'kv' && chunkSize > MAX_KV_CHUNK_SIZE) {
      return jsonResponse({ error: '分片超过 KV 暂存上限，请配置 R2 或减小分片', code: 'KV_CHUNK_TOO_LARGE' }, 413);
    }
    const chunkArrayBuffer = await readExactUploadBytes(request.body, chunkSize, {
      preferNativeExact: chunkBackend === 'kv' &&
        (taskData.storageMode === 'webdav' || taskData.storageMode === 's3'),
    });
    if (!chunkArrayBuffer) return jsonResponse({ error: '分片实际字节数与声明不一致', code: 'CHUNK_BYTES_MISMATCH' }, 400);
    if (sha256 && await chunkSha256(chunkArrayBuffer) !== sha256) {
      return jsonResponse({ error: '分片 SHA-256 校验失败', code: 'CHUNK_SHA256_MISMATCH' }, 400);
    }
    if (nativeR2) {
      return await uploadR2Part(env, r2Task, { uploadId, chunkIndex, size: chunkSize, sha256, body: chunkArrayBuffer, signal: request.signal, timing });
    }

    // 写入分片数据
    if (chunkBackend === 'r2') {
      if (!env.R2_BUCKET) {
        return jsonResponse(
          { error: 'R2 chunk backend requested but R2_BUCKET is not configured.' },
          500
        );
      }

      // 兼容升级前已经使用 R2 暂存的任务。
      await env.R2_BUCKET.put(
        chunkObjectKey(uploadId, chunkIndex),
        chunkArrayBuffer,
        {
          customMetadata: {
            type: 'chunk',
            uploadId,
            chunkIndex: String(chunkIndex),
            size: String(chunkSize),
            ...(sha256 ? { sha256 } : {}),
            createdAt: String(Date.now()),
          },
        }
      );
    } else {
      // KV 分片靠 expirationTtl 自动过期（90 分钟）
      await env.img_url.put(chunkDataKey(uploadId, chunkIndex), chunkArrayBuffer, {
        expirationTtl: CHUNK_KV_TTL_SECONDS,
        metadata: {
          type: 'chunk',
          uploadId,
          chunkIndex,
          size: chunkSize,
          ...(sha256 ? { sha256 } : {}),
          createdAt: Date.now(),
        },
      });
    }

    // 非全局精确进度：仅基于当前请求的 chunkIndex 近似计算。
    const progress = (((chunkIndex + 1) / totalChunks) * 100).toFixed(1);

    return jsonResponse({
      success: true,
      chunkIndex,
      size: chunkSize,
      chunkBackend,
      progress,
      ...(sha256 ? { sha256 } : {}),
    });
  } catch (error) {
    if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
    return jsonResponse({ error: error.message || 'Unknown error' }, 500);

  }
}

function jsonResponse(body, status = 200, extraHeaders = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(extraHeaders || {}),
    },
  });
}
