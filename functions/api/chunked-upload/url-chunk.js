// @ts-check
import { hasR2MultipartHandle, getOwnerId, readUploadTask, computeExpectedChunkSize } from '../../utils/upload-task.js';
/**
 * Range-chunked remote URL transfer for one chunk of an initialized upload task.
 * POST /api/chunked-upload/url-chunk
 *
 * 将大文件 URL 转存拆分为多请求 Range 分片（每片仅耗 2~3 个 subrequest）：
 * - Telegram 虚拟分片：单片 <= 18MB，支持最高 2GB（114 片），共享全局 429 冷却与幂等续传
 * - R2 原生 Multipart：单片 <= 50MB，支持最高 10GB（256 片），Workers 运行时使用 FixedLengthStream O(1) 零拷贝直通
 *
 * 每片严格执行 SSRF 重定向校验、HTTP 206 + Content-Range 精确偏移校验及字节长度校验，
 * 避免源站忽略 Range 或中途文件变更导致数据错位。
 */
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { normalizeRangeValidator, rangeUploadSourceId, sanitizeReferer, RangeFetchError, fetchRemoteRange, readExactChunkBytes, withRangeReadTimeout } from '../../utils/range-upload-source.js';
import { pendingTelegramSendResponse } from '../../utils/telegram-permit.js';
import { transferTelegramPart } from '../../utils/telegram-transfer.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  getUploadedPart,
  isChunkTaskExpired,
} from '../../utils/chunk-state.js';
import { uploadR2Part, r2PartReceiptOptions, r2ReceiptUnavailable } from '../../utils/r2-upload-part.js';
import {
  CHUNK_SIZE_TELEGRAM,
  MAX_FILE_SIZE_R2,
  MAX_TOTAL_CHUNKS,
} from '../../utils/chunk-limits.js';

const MAX_URL_CHUNK_SIZE = 64 * 1024 * 1024; // 64MB (>= 50MB R2 part)
function jsonResponse(data, status = 200, extraHeaders = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(extraHeaders || {}),
    },
  });
}



export const onRequestPost = observeUploadRequest('url-chunk', handleUploadRequest);

async function handleUploadRequest(context, timing) {
  const { request, env } = context;

  try {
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
      return jsonResponse({ error: '无法识别用户身份，拒绝分片转存' }, 401);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    const uploadId = String(body?.uploadId || '').trim();
    const chunkIndex = Number(body?.chunkIndex);
    const rawUrl = String(body?.url || '').trim();
    const validator = normalizeRangeValidator(body?.validator);

    if (!/^[a-f0-9]{16,64}$/i.test(uploadId)) {
      return jsonResponse({ error: 'uploadId 格式错误' }, 400);
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return jsonResponse({ error: 'chunkIndex 必须为非负整数' }, 400);
    }

    let remoteUrl;
    try {
      remoteUrl = new URL(rawUrl);
    } catch {
      return jsonResponse({ error: 'url 格式无效' }, 400);
    }
    if (!['http:', 'https:'].includes(remoteUrl.protocol)) {
      return jsonResponse({ error: '仅支持 HTTP/HTTPS URL' }, 400);
    }

    const referer = sanitizeReferer(body?.referer);

    // 校验任务归属与契约
    const taskData = await readUploadTask(env, uploadId);
    if (taskData?.uploadProtocol !== 2 || isChunkTaskExpired(taskData)) {
      return await pendingTelegramSendResponse(env.DB, uploadId, ownerId) ||
        jsonResponse({ error: '上传任务不存在或已过期', code: 'UPLOAD_EXPIRED' }, 404);
    }
    if (!taskData.ownerId || taskData.ownerId !== ownerId) {
      return jsonResponse({ error: '无权操作该上传任务' }, 403);
    }

    const totalChunks = Number(taskData.totalChunks || 0);
    const declaredFileSize = Number(taskData.fileSize || 0);
    const nominalChunkSize = Number(taskData.chunkSize || 0);

    if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse({ error: '任务分片数无效' }, 400);
    }
    if (!Number.isInteger(declaredFileSize) || declaredFileSize <= 0 || declaredFileSize > MAX_FILE_SIZE_R2) {
      return jsonResponse({ error: '任务文件大小无效' }, 400);
    }
    if (chunkIndex >= totalChunks) {
      return jsonResponse({ error: `chunkIndex ${chunkIndex} 超出范围` }, 400);
    }

    const expectedSize = computeExpectedChunkSize(taskData, chunkIndex, totalChunks, declaredFileSize);
    if (!expectedSize || expectedSize > MAX_URL_CHUNK_SIZE) {
      return jsonResponse({ error: '无法推导合法的分片字节范围' }, 400);
    }

    const isR2Native =
      taskData.storageMode === 'r2' &&
      Boolean(taskData.r2Multipart) &&
      Boolean(env.R2_BUCKET);
    const isTelegramChunked =
      taskData.storageMode === 'telegram' &&
      taskData.chunkBackend === 'telegram';
    if (timing) timing.backend = isTelegramChunked ? 'telegram' : 'r2';

    if (!isR2Native && !isTelegramChunked) {
      return jsonResponse(
        { error: '当前存储后端不支持 Range 分片 URL 转存', code: 'UNSUPPORTED_BACKEND' },
        400
      );
    }

    if (isTelegramChunked && expectedSize > CHUNK_SIZE_TELEGRAM) {
      return jsonResponse(
        { error: `Telegram 分片大小超出上限 (${CHUNK_SIZE_TELEGRAM} bytes)`, code: 'TG_CHUNK_TOO_LARGE' },
        413
      );
    }

    const partNumber = chunkIndex + 1;

    // 1) 幂等复用：已落库的分片直接返回，零源站流量、零重复上传
    const sourceId = await rangeUploadSourceId(remoteUrl.href, validator);
    if (!sourceId || sourceId !== taskData.remoteSourceId) {
      return jsonResponse({ error: '远程源文件版本无法验证，请重新开始转存', code: 'SOURCE_CHANGED' }, 409);
    }
    const rangeStart = chunkIndex * nominalChunkSize;
    const fetchSource = signal => fetchRemoteRange(remoteUrl, {
      start: rangeStart, end: rangeStart + expectedSize - 1, totalSize: declaredFileSize,
      referer, validator, signal,
    });
    if (isTelegramChunked) {
      return await transferTelegramPart(context, taskData, chunkIndex, expectedSize, null,
        async signal => (await fetchSource(signal)).body, timing);
    }
    let receiptOptions, existing;
    try {
      receiptOptions = await r2PartReceiptOptions(env, taskData);
      existing = await getUploadedPart(env, uploadId, chunkIndex, receiptOptions);
    } catch { return r2ReceiptUnavailable('part'); }
    if (existing?.etag && existing.partNumber === partNumber && existing.size === expectedSize) {
      return jsonResponse({ success: true, chunkIndex, partNumber, size: expectedSize, etag: existing.etag, reused: true });
    }
    if (existing && taskData.r2PartReceiptStore === 'd1') {
      return jsonResponse({ error: '分片与已确认回执不一致。', code: 'R2_PART_INVALID', retryable: false }, 400);
    }
    if (!hasR2MultipartHandle(taskData)) {
      return jsonResponse({ error: 'R2 multipart 任务信息不完整' }, 500);
    }
    const remote = await fetchSource(request.signal);
    const writePart = body => uploadR2Part(env, taskData, { uploadId, chunkIndex, size: expectedSize, body, signal: request.signal, timing, receiptOptions });
    return typeof FixedLengthStream === 'function' && remote.body
      ? await withRangeReadTimeout(remote.body, writePart)
      : await writePart(await readExactChunkBytes(remote.body, expectedSize, request.signal));
  } catch (error) {
    if (error instanceof RangeFetchError) {
      const timedOut = error.code === 'RANGE_TIMEOUT' || error.code === 'RANGE_READ_TIMEOUT';
      if (timing && timedOut) timing.failure = 'transfer_timeout';
      return jsonResponse(
        { error: error.message, code: error.code, retryable: error.retryable, ...(timedOut ? { timedOut } : {}) },
        error.status
      );
    }
    return jsonResponse({ error: error?.message || '分片转存失败', retryable: true }, 500);

  }
}
