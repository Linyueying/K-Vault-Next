import { isS3NativeId, isS3NativeTask, sendNativeS3Part } from '../../utils/s3-native-upload.js';
import { readUploadTask } from '../../utils/telegram-permit.js';
import { chunkSha256, isChunkSha256, isSampledUpload } from '../../utils/upload-integrity.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { transferTelegramPart } from '../../utils/telegram-transfer.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  isChunkTaskExpired,
  LEGACY_CHUNK_TTL_SECONDS,
  recordUploadedPart,
} from '../../utils/chunk-state.js';
import { classifyR2Error, retryR2Op } from '../../utils/r2-retry.js';
import {
  MAX_TOTAL_CHUNKS,
  MAX_FILE_SIZE_R2,
  CHUNK_SIZE_TELEGRAM,
} from '../../utils/chunk-limits.js';

const TEMP_CHUNK_PREFIX = 'chunk-upload';

// 单个分片硬上限
// 必须 >= CHUNK_SIZE_R2（当前 50MB），且低于 Workers 100MB 请求体上限。
const MAX_CHUNK_SIZE = 64 * 1024 * 1024; // 64MB

// KV 单值上限 25MB，留安全余量按 24MB 作为 KV 分片硬上限。
// 仅在 chunkBackend === 'kv' 时生效；R2 分片无此限制。
const MAX_KV_CHUNK_SIZE = 24 * 1024 * 1024; // 24MB

// KV 暂存分片仍使用旧任务的 TTL。
const CHUNK_KV_TTL_SECONDS = LEGACY_CHUNK_TTL_SECONDS;

/**
 * 精确推导分片应有多少字节。
 *
 * 任务 KV 的 chunkSize 是 init 阶段写入的实际分片大小（R2 原生 50MB /
 * KV 暂存 20MB，或更早契约的其他值）。前端按「固定 chunkSize 切片、
 * 末片取剩余」的规则分片，因此每个分片的大小都可以精确算出：
 *   - 非末片：chunkSize
 *   - 末片：fileSize - chunkSize × (totalChunks - 1)
 *
 * 旧任务可能没有 chunkSize 字段（或值非法），此时返回 null，
 * 调用方回落到旧的「平均大小 × 2」启发式 —— 只放宽、不误拒。
 *
 * @param {object} taskData 任务 KV 数据
 * @param {number} chunkIndex 分片下标（0 起）
 * @param {number} totalChunks 任务总分片数
 * @param {number} declaredFileSize 任务声明的文件总大小
 * @returns {number|null} 精确字节数；无法精确推导时为 null
 */
export function computeExpectedChunkSize(taskData, chunkIndex, totalChunks, declaredFileSize) {
  const chunkSize = Number(taskData?.chunkSize || 0);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) return null;
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) return null;

  if (chunkIndex === totalChunks - 1) {
    const lastSize = declaredFileSize - chunkSize * (totalChunks - 1);
    // 末片至少 1 字节：fileSize 恰好整除时 totalChunks 会少 1，
    // 因此合法任务的末片必然 > 0。<= 0 说明任务数据本身不一致，
    // 交还给调用方按错误处理，而不是在这里猜。
    return lastSize > 0 ? lastSize : null;
  }
  return chunkSize;
}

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
    // 2. 解析分片坐标（查询参数优先，回退表单字段）
    // ============================================
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse({ error: 'Invalid request URL' }, 400);
    }

    const queryUploadId = url.searchParams.get('uploadId');
    const queryChunkIndex = url.searchParams.get('chunkIndex');

    // 查询参数带了但格式非法 → 明确拒绝（而不是静默回退表单路径，
    // 否则新客户端的协议错误会被当成「旧客户端」处理，难以排查）。
    if (
      (queryUploadId !== null && !/^[a-f0-9]{16,64}$/i.test(queryUploadId)) ||
      (queryChunkIndex !== null && !/^\d+$/.test(queryChunkIndex))
    ) {
      return jsonResponse({ error: 'uploadId / chunkIndex 查询参数格式错误' }, 400);
    }

    if (!queryUploadId || queryChunkIndex === null) return jsonResponse({ error: '缺少分片坐标' }, 400);
    const uploadId = queryUploadId;
    const chunkIndex = Number(queryChunkIndex);
    const taskData = await readUploadTask(env, uploadId);
    if (taskData?.uploadProtocol !== 2 || isChunkTaskExpired(taskData)) return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);
    if (isS3NativeId(uploadId) && !isS3NativeTask(taskData)) return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);
    if (taskData.ownerId !== ownerId) return jsonResponse({ error: 'Forbidden' }, 403);

    const totalChunks = Number(taskData.totalChunks || 0);
    const declaredFileSize = Number(taskData.fileSize || 0);

    if (!Number.isFinite(totalChunks) || totalChunks <= 0) {
      return jsonResponse({ error: 'Invalid totalChunks in upload task.' }, 400);
    }

    if (totalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse(
        { error: `totalChunks 超过上限 (${MAX_TOTAL_CHUNKS})` },
        400
      );
    }

    if (!Number.isFinite(declaredFileSize) || declaredFileSize <= 0) {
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
    // 精确值优先（computeExpectedChunkSize），旧任务回落启发式：
    //   expectedAverage ≈ fileSize / totalChunks，允许 2 倍软上限。
    // ============================================
    const exactSize = computeExpectedChunkSize(
      taskData,
      chunkIndex,
      totalChunks,
      declaredFileSize
    );

    let chunkArrayBuffer = null;
    let chunkSize;
    let streamToR2 = false;


    const isR2Native =
      taskData.storageMode === 'r2' &&
      Boolean(taskData.r2Multipart) &&
      Boolean(env.R2_BUCKET);
    const isTelegramChunked =
      taskData.storageMode === 'telegram' &&
      taskData.chunkBackend === 'telegram';
    const nativeS3 = isS3NativeTask(taskData);
    if (timing) timing.backend = nativeS3 ? 's3' : isTelegramChunked ? 'telegram' : isR2Native ? 'r2' : resolveChunkBackend(taskData, env);
    if (isTelegramChunked) {
      if (taskData.remoteSourceId) {
        return jsonResponse({ error: '该任务需要从原 URL 获取分片', code: 'URL_CHUNK_REQUIRED' }, 409);
      }

    }

    const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
    const integrityRequired = isSampledUpload(taskData.fileId);
    // 只接受格式合法的 64 位十六进制；是否强制取决于 fileId 是否为采样校验格式。
    // 该值仅作为「回执」持久化到 D1（upload_parts.sha256），供断点续传和
    // complete 阶段比对使用；服务端不再重算分片正文摘要，避免 Workers
    // isolate 因整片缓冲 / 增量摘要触发 128MB 内存或 CPU 上限（1102）。
    const headerSha256 = request.headers.get('X-Chunk-SHA256');
    const sha256 = isChunkSha256(headerSha256) ? headerSha256 : null;
    if (integrityRequired && !sha256) {
      return jsonResponse({ error: '缺少有效的分片 SHA-256', code: 'CHUNK_SHA256_REQUIRED' }, 400);
    }
    const checksumMismatch = () => jsonResponse(
      { error: '分片 SHA-256 校验失败', code: 'CHUNK_SHA256_MISMATCH' }, 400
    );
    if (contentType.includes('multipart/form-data')) return jsonResponse({ error: '需要原始分片正文' }, 415);
    {
      const contentLength = Number(request.headers.get('Content-Length') || 0);

      if (!Number.isFinite(contentLength) || contentLength <= 0) {
        return jsonResponse(
          { error: '缺少或非法 Content-Length，无法校验分片大小', code: 'CHUNK_LENGTH_MISSING' },
          400
        );
      }

      if (contentLength > MAX_CHUNK_SIZE) {
        return jsonResponse(
          { error: `单个分片超过上限 (${MAX_CHUNK_SIZE} bytes)` },
          413
        );
      }

      if (contentLength !== exactSize) {
        return jsonResponse(
          {
            error: `分片大小异常：分片 ${chunkIndex} 声明 ${contentLength} 字节，` +
              `任务契约要求 ${exactSize} 字节`,
            code: 'CHUNK_SIZE_MISMATCH',
          },
          400
        );
      }

      if (isTelegramChunked) {
        if (!isChunkSha256(sha256) || !request.body || contentLength > CHUNK_SIZE_TELEGRAM) {
          return jsonResponse({ error: 'Telegram 分片契约无效' }, 400);
        }
        return await transferTelegramPart(context, taskData, chunkIndex, contentLength, sha256, () => request.body, timing);
      }

      if (nativeS3) return sendNativeS3Part(context, taskData, chunkIndex, contentLength, sha256, timing);

      // R2 原生分片必须单路流式转发：
      //   request.body -> FixedLengthStream -> multipart uploadPart
      // 绝不使用 request.arrayBuffer()（整片 50MB 缓冲）或 request.body.tee()
      // （双份缓冲 + 背压分离）。crypto.DigestStream 不再是流式转发的必要条件，
      // 因此不再参与判定 —— 生产 runtime 即使没有 DigestStream，也必须走流式，
      // 而不是回落到整片缓冲。
      const streamRuntimeReady = typeof FixedLengthStream === 'function';
      const canStreamR2 =
        isR2Native &&
        streamRuntimeReady &&
        Boolean(request.body) &&
        typeof request.body.pipeTo === 'function';

      // Workers 运行时一定提供 FixedLengthStream；此时若仍拿不到可流式读取的
      // 请求体，直接拒绝，避免任何整片缓冲的隐式回落。
      if (isR2Native && streamRuntimeReady && !canStreamR2) {
        return jsonResponse(
          { error: '分片正文不可流式读取，拒绝缓冲写入 R2', code: 'CHUNK_STREAM_UNAVAILABLE' },
          400
        );
      }

      if (canStreamR2) {
        streamToR2 = true;
        chunkSize = contentLength;
      } else {
        // 仅两种场景会走到这里：
        //   1) 非 R2 原生后端（KV / R2 暂存分片），单片上限 24MB；
        //   2) 无 FixedLengthStream 的非 Workers 运行时（Node 单测）。
        chunkArrayBuffer = await request.arrayBuffer();
        if (chunkArrayBuffer.byteLength !== contentLength) {
          return jsonResponse(
            { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
            400
          );
        }
        chunkSize = chunkArrayBuffer.byteLength;
      }
    }

    // 仅缓冲路径（小分片 / 单测）保留摘要校验；R2 原生流式路径不再重算正文。
    if (sha256 && !streamToR2 && await chunkSha256(chunkArrayBuffer) !== sha256) {
      return checksumMismatch();
    }

    // ============================================
    // 5. R2 原生 Multipart 分支
    // ============================================
    if (isR2Native) {
      if (!taskData.r2Multipart.key || !taskData.r2Multipart.uploadId) {
        return jsonResponse({ error: 'R2 multipart 任务信息不完整' }, 500);
      }

      const mp = env.R2_BUCKET.resumeMultipartUpload(
        taskData.r2Multipart.key,
        taskData.r2Multipart.uploadId
      );

      const partNumber = chunkIndex + 1;
      let uploadedPart;
      timing?.phase('storage');

      try {
        if (streamToR2) {
          // 单路流式：正文只经过一次 FixedLengthStream，不做摘要分流或二次拷贝。
          const fixedStream = new FixedLengthStream(chunkSize);
          const [partResult] = await Promise.all([
            mp.uploadPart(partNumber, fixedStream.readable),
            request.body.pipeTo(fixedStream.writable),
          ]);
          uploadedPart = partResult;
        } else {
          // 缓冲模式（Node 测试或旧 FormData 客户端）：幂等重试瞬态 R2 抖动
          uploadedPart = await retryR2Op(
            () => mp.uploadPart(partNumber, chunkArrayBuffer),
            {
              maxAttempts: 3,
              baseDelayMs: 200,
              maxDelayMs: 1500,
              onRetry: (err, attempt, delayMs) => {
                console.warn(
                  `R2 uploadPart retry ${attempt} (uploadId=${uploadId}, part=${partNumber}, wait=${delayMs}ms):`,
                  err?.message || err
                );
              },
            }
          );
        }
      } catch (r2Err) {
        const msg = String(r2Err?.message || r2Err || '');
        if (streamToR2 && /fixedlengthstream|exceeded|ended prematurely|expected.*bytes|short write/i.test(msg)) {
          return jsonResponse(
            { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
            400
          );
        }
        const kind = classifyR2Error(r2Err);
        console.error(
          `R2 uploadPart failed (uploadId=${uploadId}, part=${partNumber}, kind=${kind}):`,
          msg
        );
        if (kind === 'expired') {
          return jsonResponse(
            { error: 'R2 分片上传会话已过期，请重新初始化', code: 'R2_UPLOAD_EXPIRED' },
            404
          );
        }
        if (kind === 'client') {
          return jsonResponse(
            { error: `R2 分片校验失败: ${msg}`, code: 'R2_PART_INVALID' },
            400
          );
        }
        return new Response(
          JSON.stringify({ error: `R2 分片写入暂时失败，请重试: ${msg}`, code: 'R2_PART_RETRY' }),
          {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '1',
            },
          }
        );
      }

      if (!uploadedPart || !uploadedPart.etag) {
        return new Response(
          JSON.stringify({ error: 'R2 uploadPart 未返回有效 etag', code: 'R2_PART_RETRY' }),
          {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '1',
            },
          }
        );
      }

      // 持久化 part 元信息（D1 upload_parts 优先，失败或无 D1 回落 KV）
      // 写失败不回滚：分片已经成功进入 R2，本次上传仍然有效。
      timing?.phase('receipt');
      const receipt = await recordUploadedPart(
        env,
        uploadId,
        chunkIndex,
        {
          partNumber,
          etag: uploadedPart.etag,
          sha256,
          size: chunkSize,
          uploadedAt: Date.now(),
        },
        taskData
      );

      if (sha256 && !receipt.ok) {
        return jsonResponse({ error: '分片校验回执保存失败', code: 'R2_PART_RETRY', retryable: true }, 503);
      }
      return jsonResponse({
        success: true,
        chunkIndex,
        partNumber,
        etag: uploadedPart.etag,
        ...(sha256 ? { sha256 } : {}),
        size: chunkSize,
        streamed: streamToR2,
      });
    }

    // ============================================
    // 6. 非 R2 原生存储节点：分片暂存分支
    // ============================================
    const chunkBackend = resolveChunkBackend(taskData, env);

    // KV 单值上限 25MB，非 R2 后端拒绝过大分片，避免 KV 写入失败。
    // （正常情况下前端会在无 R2 时把分片降到 20MB，这里仅作兜底。）
    if (chunkBackend === 'kv' && chunkSize > MAX_KV_CHUNK_SIZE) {
      return jsonResponse(
        {
          error:
            `当前未配置 R2，分片只能暂存到 KV（单个值上限 25MB），` +
            `当前分片 ${chunkSize} 字节过大。请配置 R2 或减小分片大小。`,
          code: 'KV_CHUNK_TOO_LARGE',
        },
        413
      );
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
        getChunkObjectKey(uploadId, chunkIndex),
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
      await env.img_url.put(`chunk:${uploadId}:${chunkIndex}`, chunkArrayBuffer, {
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
    console.error('Chunk upload error:', error);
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

export function getOwnerId(auth) {
  const raw =
    auth?.userId ??
    auth?.user?.id ??
    auth?.user?.email ??
    auth?.email ??
    (typeof auth?.user === 'string' ? auth.user : null) ??
    null;

  if (raw === null || raw === undefined) return null;

  const value = String(raw).trim();
  return value || null;
}

function resolveChunkBackend(taskData, env) {
  if (taskData?.chunkBackend === 'r2' && env.R2_BUCKET) return 'r2';
  if (taskData?.chunkBackend === 'kv') return 'kv';
  return env.R2_BUCKET ? 'r2' : 'kv';
}

function getChunkObjectKey(uploadId, chunkIndex) {
  return `${TEMP_CHUNK_PREFIX}/${uploadId}/${chunkIndex}`;
}
