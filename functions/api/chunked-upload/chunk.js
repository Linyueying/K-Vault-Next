import {
  getTelegramCooldownRemainingSec, recordTelegramCooldown, telegramRateLimitResponse, telegramRetryAfter,
} from '../../utils/telegram-cooldown.js';
export { clearTelegramCooldown } from '../../utils/telegram-cooldown.js';
import { chunkSha256, isChunkSha256, isSampledUpload, verifyChunkStream } from '../../utils/upload-integrity.js';
/**
 * Upload one file chunk.
 * POST /api/chunked-upload/chunk[?uploadId=<id>&chunkIndex=<n>]
 *
 * ================================================================
 * 【本次变更】先验任务、再读字节；精确分片大小；原始 body 快速路径
 * ================================================================
 *
 * 1) 「先验任务，再读字节」
 *    旧实现无条件 `request.formData()`，无效任务（不存在 / 无权 / 越界 /
 *    大小不符）也会先付出完整 multipart 解析成本 —— 对一个 50MB 的分片，
 *    这是一次白白吃掉 isolate 内存的拷贝。
 *    新协议把 uploadId / chunkIndex 放进 URL 查询参数，body 直接就是分片
 *    字节（Content-Type: application/octet-stream）。服务端先读任务、完成
 *    归属与大小校验，全部通过后才触碰 body。
 *
 * 2) 精确分片大小校验
 *    旧的「平均分片大小 × 2」软上限允许约 2 倍的尺寸偏差通过，错位分片
 *    要到 complete 阶段才暴露。任务 KV 里的 chunkSize 是 init 阶段写入的
 *    实际值，分片大小因此可以精确推导：
 *      非末片 = chunkSize
 *      末片   = fileSize - chunkSize × (totalChunks - 1)
 *    旧任务（无 chunkSize 字段）回落启发式，兼容不破坏。
 *
 * 3) 原始 body 快速路径省一次拷贝
 *    multipart 路径：运行时缓冲 → formData File → arrayBuffer()，两份拷贝。
 *    原始 body 路径：运行时缓冲 → arrayBuffer()，一份拷贝。
 *    R2 原生 multipart 的 uploadPart 直接吃 ArrayBuffer，不再经过 File。
 *    （进一步流式化受 R2 绑定对未知长度流的支持限制，暂不做。）
 *
 * 旧客户端（FormData 带 uploadId/chunkIndex 字段）仍走兼容路径，
 * 校验强度不低于旧实现。
 * ================================================================
 *
 * 历史修复保留：
 * 1. 强制鉴权（不再依赖 AUTH_REQUIRED 环境变量）
 * 2. 严格校验 chunkIndex 为整数且在 [0, totalChunks) 范围内
 * 3. 校验分片实际字节数与声明大小的一致性（关键防御）
 * 4. 限制 totalChunks 上限，防止 complete.js 循环 DoS
 * 5. 限制单分片大小
 * 6. 任务归属校验（若 init.js 已写入 ownerId）
 * 7. 分片状态由客户端跟踪，服务端只持久化 part etag
 * 8. 空分片拒绝
 * 9. 统一 getOwnerId(auth)，禁止 ownerId 为空时跳过归属校验
 * 10. KV 分片大小兜底：KV 单值上限 25MB，非 R2 后端拒绝过大分片
 *
 * ================================================================
 * 存储清理责任划分（与 R2 泄漏修复对齐）
 * ================================================================
 * - KV 分片（chunk:{uploadId}:{chunkIndex}）：
 *   靠与上传任务一致的到期规则自动过期。
 *
 * - R2 临时分片对象（chunk-upload/<uploadId>/<chunkIndex>）：
 *   R2 不支持 expirationTtl，必须由以下两者之一清理：
 *   a) complete.js 成功路径调用 cleanupUploadTask 主动删除
 *   b) 上传初始化时后台清理已过期的旧版暂存对象
 *
 * - R2 原生 multipart 的 part 元信息（part-state:<uploadId>:<index>）：
 *   etag 落库，供服务端级续传使用；由 complete.js 成功后清理，
 *   或随上传任务到期。
 * ================================================================
 */
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import {
  beginTelegramUploadPart,
  checkTelegramPartGuard,
  confirmTelegramUploadPart,
  discardUnconfirmedTelegramPart,
  validateTelegramUploadPartOpen,
} from '../../utils/telegram-upload-state.js';
import { checkAuthentication } from '../../utils/auth.js';
import { envValue } from '../../utils/env-config.js';
import {
  buildTelegramBotApiUrl,
  pickTelegramFileId,
} from '../../utils/telegram.js';
import {
  decodeTelegramPartRef,
  encodeTelegramPartRef,
  getUploadedPart,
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

const TG_STREAM_MAX_MS = 270_000;
// Keep the part locked through the stream and the receipt write.
const TG_PART_LEASE_SECONDS = 90;
const TG_STREAM_LEASE_REFRESH_MS = 25_000;

/**
 * 按分片体积计算 Telegram sendDocument 空闲超时（25s ~ 55s）。
 * 配合超时后不再同 Worker 内循环重试，彻底杜绝 55s×2=110s 触发 Cloudflare 100s (524)。
 */
export function computeTelegramSendTimeoutMs(chunkBytes) {
  const mb = Math.max(1, Math.ceil((Number(chunkBytes) || 0) / (1024 * 1024)));
  return Math.min(55 * 1000, Math.max(25 * 1000, 20 * 1000 + mb * 2000));
}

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
export const onRequestGet = observeUploadRequest('chunk-probe', async (context, timing) => {
  const response = await handleUploadRequest(context, timing);
  response.headers.set('Cache-Control', 'no-store');
  return response;
});

async function handleUploadRequest(context, timing) {
  const { request, env } = context;
  let releaseTelegramPart;
  let leaseRefreshAt = Infinity;

  async function releasePart() {
    if (!releaseTelegramPart) return;
    const unlock = releaseTelegramPart;
    releaseTelegramPart = null;
    const pending = Promise.resolve(unlock());
    context.waitUntil?.(pending);
    await pending;
  }

  async function finishTelegramCleanup(job) {
    if (typeof context.waitUntil === 'function') context.waitUntil(job);
    else await job;
  }

  async function refreshPartLease(signal = request.signal) {
    if (Date.now() < leaseRefreshAt) return;
    let renewed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      try {
        renewed = await releaseTelegramPart.renew();
        break; // A definitive lost token must never be retried.
      } catch (error) {
        if (attempt === 1) console.warn('Telegram part lease renewal failed:', error?.message || error);
      }
    }
    if (!renewed) {
      const error = new Error('Telegram 分片锁已失效，请重试');
      error.code = 'TG_PART_LEASE_LOST';
      throw error;
    }
    leaseRefreshAt = Date.now() + TG_STREAM_LEASE_REFRESH_MS;
  }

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

    const useRawBody = queryUploadId !== null && queryChunkIndex !== null;
    const isProbe = request.method === 'GET';
    if (isProbe && !useRawBody) return jsonResponse({ error: '缺少分片坐标' }, 400);
    let uploadId;
    let chunkIndex;
    let taskData = null;
    let legacyChunk = null;

    if (useRawBody) {
      uploadId = queryUploadId;
      chunkIndex = parseInt(queryChunkIndex, 10);

      // ---- 先验任务：读完任务、校验完归属与范围，才允许触碰 body ----
      taskData = await env.img_url.get(`upload:${uploadId}`, { type: 'json' });
      if (!taskData || isChunkTaskExpired(taskData)) {
        return jsonResponse({ error: '上传任务不存在或已过期' }, 404);
      }
      if (!taskData.ownerId || taskData.ownerId !== ownerId) {
        return jsonResponse({ error: '无权操作该上传任务' }, 403);
      }
    } else {
      // ---- 旧协议：multipart 表单携带坐标，只能解析后校验 ----
      // 注意 formData 只能解析一次，这里顺带把 chunk 取出来供第 4 步复用。
      const formData = await request.formData();
      uploadId = formData.get('uploadId');
      const rawChunkIndex = formData.get('chunkIndex');
      legacyChunk = formData.get('chunk');

      if (
        !uploadId ||
        typeof uploadId !== 'string' ||
        !/^[a-f0-9]{16,64}$/i.test(uploadId)
      ) {
        return jsonResponse({ error: 'uploadId 格式错误' }, 400);
      }

      chunkIndex =
        typeof rawChunkIndex === 'string' && /^\d+$/.test(rawChunkIndex)
          ? parseInt(rawChunkIndex, 10)
          : NaN;
    }

    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return jsonResponse({ error: 'chunkIndex 必须为非负整数' }, 400);
    }

    // ============================================
    // 3. 读取并校验任务（raw 路径已读，此处只做旧协议补读）
    // ============================================
    if (!taskData) {
      taskData = await env.img_url.get(`upload:${uploadId}`, { type: 'json' });
      if (!taskData || isChunkTaskExpired(taskData)) {
        return jsonResponse({ error: '上传任务不存在或已过期' }, 404);
      }

      if (!taskData.ownerId || taskData.ownerId !== ownerId) {
        return jsonResponse({ error: '无权操作该上传任务' }, 403);
      }
    }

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
    let streamToTelegram = false;

    const isR2Native =
      taskData.storageMode === 'r2' &&
      Boolean(taskData.r2Multipart) &&
      Boolean(env.R2_BUCKET);
    const isTelegramChunked =
      taskData.storageMode === 'telegram' &&
      taskData.chunkBackend === 'telegram';
    if (timing) timing.backend = isTelegramChunked ? 'telegram' : isR2Native ? 'r2' : resolveChunkBackend(taskData, env);
    if (isTelegramChunked) {
      if (taskData.remoteSourceId) {
        return jsonResponse({ error: '该任务需要从原 URL 获取分片', code: 'URL_CHUNK_REQUIRED' }, 409);
      }
      const openCheck = await validateTelegramUploadPartOpen(env, uploadId, taskData);
      if (!openCheck.ok) return jsonResponse(openCheck.body, openCheck.status);
    }

    const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
    const integrityRequired = isSampledUpload(taskData.fileId);
    const sha256 = integrityRequired ? request.headers.get('X-Chunk-SHA256') : null;
    if (integrityRequired && !isChunkSha256(sha256)) {
      return jsonResponse({ error: '缺少有效的分片 SHA-256', code: 'CHUNK_SHA256_REQUIRED' }, 400);
    }
    const checksumMismatch = () => jsonResponse(
      { error: '分片 SHA-256 校验失败', code: 'CHUNK_SHA256_MISMATCH' }, 400
    );
    let verification;
    let replacedTelegramPart;


    const makeTelegramReusedResponse = (existingPart, size) => jsonResponse({
      success: true,
      chunkIndex,
      partNumber: existingPart.partNumber,
      etag: existingPart.etag,
      size,
      ...(sha256 ? { sha256 } : {}),
      chunkBackend: 'telegram',
      reused: true,
    });

    const findReusableTelegramPart = async (expectedBytes, heldLock = false) => {
      const existingPart = await getUploadedPart(env, uploadId, chunkIndex, { strict: true });
      if (
        existingPart &&
        existingPart.partNumber === chunkIndex + 1 &&
        decodeTelegramPartRef(existingPart.etag)?.fileId &&
        (!existingPart.size || existingPart.size === expectedBytes)
      ) {
        if (!sha256 || existingPart.sha256 === sha256) return existingPart;
        if (heldLock) replacedTelegramPart = existingPart;
      }
      return null;
    };

    const cancelRequestBody = () => {
      // Sending the response and releasing the lease must not wait for the
      // client or runtime to finish tearing down the incoming stream.
      void request.body?.cancel().catch(() => {});
    };

    const respondToGuard = (guard) => {
      if (timing) timing.failure = 'part_lock';
      return jsonResponse(guard.body, guard.status, { 'Retry-After': String(guard.retryAfter) });
    };

    if (isProbe) {
      if (!isTelegramChunked) return jsonResponse({ error: '仅支持查询 Telegram 分片' }, 400);
      if (exactSize !== null) {
        const part = await findReusableTelegramPart(exactSize);
        if (part) return makeTelegramReusedResponse(part, exactSize);
      }
      const cooldown = await getTelegramCooldownRemainingSec(env, envValue(env, 'TG_CHAT_ID'));
      if (cooldown > 0) {
        if (timing) timing.failure = 'shared_cooldown';
        return telegramRateLimitResponse(cooldown, true);
      }
      const guard = await checkTelegramPartGuard(env, uploadId, chunkIndex);
      return guard ? respondToGuard(guard) : jsonResponse({ ready: true });
    }

    if (useRawBody && !contentType.includes('multipart/form-data')) {
      // ---- 原始 body 快速路径：Content-Length 即分片大小，先验后读 ----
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

      if (exactSize !== null && contentLength !== exactSize) {
        return jsonResponse(
          {
            error: `分片大小异常：分片 ${chunkIndex} 声明 ${contentLength} 字节，` +
              `任务契约要求 ${exactSize} 字节`,
            code: 'CHUNK_SIZE_MISMATCH',
          },
          400
        );
      }

      if (exactSize === null) {
        // 旧任务无精确契约 → 沿用启发式软上限
        const expectedAverage = declaredFileSize / totalChunks;
        const softMaxChunkSize = Math.min(
          MAX_CHUNK_SIZE,
          Math.max(1, Math.ceil(expectedAverage * 2))
        );
        if (contentLength > softMaxChunkSize) {
          return jsonResponse(
            {
              error: `分片大小异常：分片 ${chunkIndex} 为 ${contentLength} 字节，` +
                `超过任务声明允许的上限 ${softMaxChunkSize} 字节`,
              code: 'CHUNK_SIZE_MISMATCH',
            },
            400
          );
        }
      }

      const canStreamTelegram =
        isTelegramChunked &&
        (!sha256 || typeof crypto.DigestStream === 'function') &&
        typeof FixedLengthStream === 'function' &&
        Boolean(request.body) &&
        typeof request.body.getReader === 'function';

      // Telegram 虚拟分片：先验单片上限 → 查是否已落库幂等复用 → 查全局 429 冷却 → 再申请分片锁。
      // 顺序至关重要：已落库分片与冷却期请求不再竞争分片锁，既省 D1 写入也避免误报 503 TG_PART_BUSY。
      if (isTelegramChunked) {
        if (contentLength > CHUNK_SIZE_TELEGRAM) {
          return jsonResponse(
            {
              error: `Telegram 虚拟分片单片不能超过 ${CHUNK_SIZE_TELEGRAM} 字节（当前 ${contentLength} 字节）`,
              code: 'TG_CHUNK_TOO_LARGE',
            },
            413
          );
        }
        const existingPart = await findReusableTelegramPart(contentLength);
        if (existingPart) {
          cancelRequestBody();
          return makeTelegramReusedResponse(existingPart, contentLength);
        }
        const tgChatIdPre = envValue(env, 'TG_CHAT_ID');
        const coolRemainSec = await getTelegramCooldownRemainingSec(env, tgChatIdPre);
        if (coolRemainSec > 0) {
          if (timing) timing.failure = 'shared_cooldown';
          cancelRequestBody();
          return telegramRateLimitResponse(coolRemainSec, true);
        }
        // Buffered raw callers still check a conflicting lease before
        // consuming the body, then claim the lease after buffering.
        if (!canStreamTelegram) {
          const guard = await checkTelegramPartGuard(env, uploadId, chunkIndex);
          if (guard) {
            cancelRequestBody();
            return respondToGuard(guard);
          }
        }
        if (canStreamTelegram) {
          const start = await beginTelegramUploadPart(env, uploadId, chunkIndex, taskData, {
            leaseSeconds: TG_PART_LEASE_SECONDS,
          });
          if (!start.release) {
            // 竞争请求可能刚刚写完回执：再查一次已落库分片，命中直接复用，避免无效 503 重试。
            if (start.body?.code === 'TG_PART_BUSY') {
              if (timing) timing.failure = 'part_lock';
              const settledPart = await findReusableTelegramPart(contentLength);
              if (settledPart) {
                cancelRequestBody();
                return makeTelegramReusedResponse(settledPart, contentLength);
              }
            }
            cancelRequestBody();
            return jsonResponse(
              start.body,
              start.status,
              start.retryAfter ? { 'Retry-After': String(start.retryAfter) } : null
            );
          }
          releaseTelegramPart = start.release;
          leaseRefreshAt = Date.now() + TG_STREAM_LEASE_REFRESH_MS;
          // 持锁后二次校验，防止两个并发请求同时穿过无锁快路径导致重复向频道发片。
          const existingAfterLock = await findReusableTelegramPart(contentLength, true);
          if (existingAfterLock) {
            cancelRequestBody();
            return makeTelegramReusedResponse(existingAfterLock, contentLength);
          }
        }
      }

      // Workers 运行时具备 FixedLengthStream 时：
      // - R2 原生分片直接流式透传（O(1) 内存）；
      // - Telegram 虚拟分片同样通过定长 multipart 流式转发给 sendDocument，
      //   彻底消除 18MB ArrayBuffer + File + FormData 约 54MB 峰值拷贝导致的 Error 1102 (503)。
      const canStreamR2 =
        isR2Native &&
        (!sha256 || typeof crypto.DigestStream === 'function') &&
        typeof FixedLengthStream === 'function' &&
        Boolean(request.body) &&
        typeof request.body.pipeTo === 'function';

      if (canStreamR2) {
        streamToR2 = true;
        chunkSize = contentLength;
      } else if (canStreamTelegram) {
        streamToTelegram = true;
        chunkSize = contentLength;
      } else {
        chunkArrayBuffer = await request.arrayBuffer();
        if (chunkArrayBuffer.byteLength !== contentLength) {
          return jsonResponse(
            { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
            400
          );
        }
        chunkSize = chunkArrayBuffer.byteLength;
      }
    } else {
      // ---- multipart 兼容路径（旧客户端 / 显式 multipart 的新客户端） ----
      let chunk = legacyChunk;
      if (!chunk && useRawBody) {
        const formData = await request.formData();
        chunk = formData.get('chunk');
      }

      if (!chunk || typeof chunk === 'string' || typeof chunk.size !== 'number') {
        return jsonResponse({ error: 'chunk 参数格式错误' }, 400);
      }

      if (chunk.size <= 0) {
        return jsonResponse({ error: '空分片不允许上传' }, 400);
      }

      if (chunk.size > MAX_CHUNK_SIZE) {
        return jsonResponse(
          { error: `单个分片超过上限 (${MAX_CHUNK_SIZE} bytes)` },
          413
        );
      }

      if (exactSize !== null && chunk.size !== exactSize) {
        return jsonResponse(
          {
            error: `分片大小异常：分片 ${chunkIndex} 为 ${chunk.size} 字节，` +
              `任务契约要求 ${exactSize} 字节`,
            code: 'CHUNK_SIZE_MISMATCH',
          },
          400
        );
      }

      if (exactSize === null) {
        const expectedAverage = declaredFileSize / totalChunks;
        const softMaxChunkSize = Math.min(
          MAX_CHUNK_SIZE,
          Math.max(1, Math.ceil(expectedAverage * 2))
        );
        if (chunk.size > softMaxChunkSize) {
          return jsonResponse(
            {
              error: `分片大小异常：分片 ${chunkIndex} 为 ${chunk.size} 字节，` +
                `超过任务声明允许的上限 ${softMaxChunkSize} 字节`,
              code: 'CHUNK_SIZE_MISMATCH',
            },
            400
          );
        }
      }

      chunkArrayBuffer = await chunk.arrayBuffer();
      if (chunkArrayBuffer.byteLength !== chunk.size) {
        return jsonResponse(
          { error: '分片实际字节数与声明不一致', code: 'CHUNK_BYTES_MISMATCH' },
          400
        );
      }
      chunkSize = chunk.size;
    }

    if (sha256 && !streamToR2 && !streamToTelegram && await chunkSha256(chunkArrayBuffer) !== sha256) {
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
          if (sha256) verification = verifyChunkStream(request.body, sha256);
          const fixedStream = new FixedLengthStream(chunkSize);
          const [partResult] = await Promise.all([
            mp.uploadPart(partNumber, fixedStream.readable),
            (verification?.body || request.body).pipeTo(fixedStream.writable),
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
        if (verification?.invalid) return checksumMismatch();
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
    // 5.5 Telegram 虚拟分片直传分支
    //     每片 <= 18MB 直接作为 document 发到 Telegram 频道，不落 KV/R2 暂存，
    //     仅把 (file_id, message_id) 编码写入 upload_parts / part-state 供续传与合并。
    // ============================================
    if (isTelegramChunked) {
      if (chunkSize > CHUNK_SIZE_TELEGRAM) {
        return jsonResponse(
          {
            error: `Telegram 虚拟分片单片不能超过 ${CHUNK_SIZE_TELEGRAM} 字节（当前 ${chunkSize} 字节）`,
            code: 'TG_CHUNK_TOO_LARGE',
          },
          413
        );
      }

      const tgBotToken = envValue(env, 'TG_BOT_TOKEN');
      const tgChatId = envValue(env, 'TG_CHAT_ID');
      if (!tgBotToken || !tgChatId) {
        return jsonResponse(
          { error: 'Telegram Bot 未配置（缺少 TG_BOT_TOKEN / TG_CHAT_ID）' },
          500
        );
      }

      const partNumber = chunkIndex + 1;
      // 兼容旧 multipart 路径的幂等复用、全局 429 冷却与分片锁获取（raw body 快路径已在读 body 前完成）
      if (!releaseTelegramPart) {
        const existingPart = await findReusableTelegramPart(chunkSize);
        if (existingPart) {
          chunkArrayBuffer = null;
          return makeTelegramReusedResponse(existingPart, chunkSize);
        }
        const coolRemainSec = await getTelegramCooldownRemainingSec(env, tgChatId);
        if (coolRemainSec > 0) {
          if (timing) timing.failure = 'shared_cooldown';
          chunkArrayBuffer = null;
          return telegramRateLimitResponse(coolRemainSec, true);
        }
        const start = await beginTelegramUploadPart(env, uploadId, chunkIndex, taskData, {
          leaseSeconds: TG_PART_LEASE_SECONDS,
        });
        if (!start.release) {
          if (start.body?.code === 'TG_PART_BUSY') {
            if (timing) timing.failure = 'part_lock';
            const settledPart = await findReusableTelegramPart(chunkSize);
            if (settledPart) {
              chunkArrayBuffer = null;
              return makeTelegramReusedResponse(settledPart, chunkSize);
            }
          }
          chunkArrayBuffer = null;
          return jsonResponse(
            start.body,
            start.status,
            start.retryAfter ? { 'Retry-After': String(start.retryAfter) } : null
          );
        }
        releaseTelegramPart = start.release;
        const existingAfterLock = await findReusableTelegramPart(chunkSize, true);
        if (existingAfterLock) {
          chunkArrayBuffer = null;
          return makeTelegramReusedResponse(existingAfterLock, chunkSize);
        }
      }

      if (request.signal?.aborted) {
        chunkArrayBuffer = null;
        cancelRequestBody();
        return jsonResponse({ error: '分片上传已取消', code: 'ABORTED', retryable: true }, 408);
      }

      const partName = `${uploadId.slice(0, 12)}.part${String(chunkIndex).padStart(3, '0')}`;
      const sendUrl = buildTelegramBotApiUrl(env, 'sendDocument');
      const tgSendTimeoutMs = computeTelegramSendTimeoutMs(chunkSize);
      const sendLoopStartAt = Date.now();
      timing?.phase('storage');
      const INNER_RETRY_BUDGET_MS = 25 * 1000;

      let tgResp = null;
      let tgData = null;
      let lastErr = null;
      let sendTimedOut = false;
      const maxAttempts = streamToTelegram ? 1 : 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (request.signal?.aborted) {
          chunkArrayBuffer = null;
          cancelRequestBody();
          return jsonResponse({ error: '分片上传已取消', code: 'ABORTED', retryable: true }, 408);
        }

        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const onParentAbort = ctrl ? () => { try { ctrl.abort(); } catch {} } : null;
        if (ctrl && request.signal) {
          request.signal.addEventListener('abort', onParentAbort, { once: true });
        }
        let timedOut = false;
        let timeoutId = null;
        const deadline = Date.now() + (streamToTelegram ? TG_STREAM_MAX_MS : tgSendTimeoutMs);
        const refreshSendTimeout = () => {
          if (!ctrl || ctrl.signal.aborted) return;
          clearTimeout(timeoutId);
          timeoutId = setTimeout(() => {
            timedOut = true;
            ctrl.abort();
          }, Math.min(tgSendTimeoutMs, Math.max(0, deadline - Date.now())));
        };
        // A streamed request includes the browser uplink. Allow steady progress
        // past the upstream timeout, while still bounding stalls and total time.
        refreshSendTimeout();

        try {
          if (streamToTelegram) {
            await refreshPartLease(ctrl?.signal);
            ctrl?.signal.throwIfAborted();
            if (sha256) verification = verifyChunkStream(request.body, sha256);
            tgResp = await sendTelegramDocumentStreaming(
              sendUrl,
              tgChatId,
              partName,
              verification?.body || request.body,
              chunkSize,
              ctrl,
              async () => {
                refreshSendTimeout();
                if (Date.now() >= leaseRefreshAt) await refreshPartLease(ctrl?.signal);
              }
            );
          } else {
            const tgForm = new FormData();
            tgForm.append('chat_id', tgChatId);
            tgForm.append(
              'document',
              new File([chunkArrayBuffer], partName, {
                type: 'application/octet-stream',
              })
            );
            tgResp = await fetch(sendUrl, {
              method: 'POST',
              body: tgForm,
              ...(ctrl ? { signal: ctrl.signal } : {}),
            });
          }
          tgData = await tgResp.json().catch(() => null);
          ctrl?.signal.throwIfAborted();
        } catch (netErr) {
          if (netErr?.code === 'TG_PART_LEASE_LOST') throw netErr;
          if (verification?.invalid) return checksumMismatch();
          if (netErr?.code === 'CHUNK_BYTES_MISMATCH') {
            return jsonResponse(
              { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
              400
            );
          }
          if (request.signal?.aborted) {
            chunkArrayBuffer = null;
            return jsonResponse({ error: '分片上传已取消', code: 'ABORTED', retryable: true }, 408);
          }
          sendTimedOut = timedOut || netErr?.name === 'AbortError';
          if (timing && sendTimedOut) timing.failure = 'transfer_timeout';
          lastErr = sendTimedOut
            ? new Error('Telegram sendDocument 超时')
            : netErr;
          tgResp = null;
          tgData = null;
          // 超时或已消耗 >=25s 时绝不在同一次 Worker 调用内重发，
          // 防止 55s×2=110s 突破 Cloudflare 100s (524) 代理超时，改交由前端退避重传。
          if (!sendTimedOut && attempt < maxAttempts && (Date.now() - sendLoopStartAt) < INNER_RETRY_BUDGET_MS) {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          break;
        } finally {
          if (timeoutId !== null) clearTimeout(timeoutId);
          if (ctrl && request.signal && onParentAbort) {
            request.signal.removeEventListener('abort', onParentAbort);
          }
        }

        // 429 FloodWait：记录全局共享冷却态，并完整透传真实 Retry-After（封顶 3600s）
        // 给前端：<=300s 自动倒计时续传，>300s 优雅暂停保留断点。
        if (tgResp.status === 429) {
          if (timing) timing.failure = 'upstream_rate_limit';
          const retryAfter = await recordTelegramCooldown(env, tgChatId, telegramRetryAfter(tgResp, tgData));
          chunkArrayBuffer = null;
          return telegramRateLimitResponse(retryAfter);
        }

        if (tgResp.ok && tgData?.ok) {
          lastErr = null;
          break;
        }

        // 5xx 瞬态错误：仅在单次 Worker 时间预算充裕时短退避重试一次
        if (tgResp.status >= 500 && attempt < maxAttempts && (Date.now() - sendLoopStartAt) < INNER_RETRY_BUDGET_MS) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }

        // 4xx 确定性错误或重试耗尽
        break;
      }

      // 分片字节已发完，尽快释放 18MB ArrayBuffer 引用，降低并发请求下 Worker 128MB isolate 内存峰值
      chunkArrayBuffer = null;

      if (!tgResp || !tgResp.ok || !tgData?.ok) {
        const status = tgResp?.status || 0;
        const detail =
          tgData?.description ||
          lastErr?.message ||
          (status ? `HTTP ${status}` : '网络请求失败');
        const isTransient = !status || status >= 500 || status === 408;

        console.error(
          `Telegram chunk sendDocument failed (uploadId=${uploadId}, part=${partNumber}, status=${status}):`,
          detail
        );

        if (isTransient) {
          return jsonResponse(
            {
              error: `Telegram 分片上传暂时失败，请重试: ${detail}`,
              code: 'TG_PART_RETRY',
              ...(sendTimedOut ? { timedOut: true } : {}),
              ...(status ? { upstreamStatus: status } : {}),
              retryable: true,
              retryAfter: 2,
            },
            503,
            { 'Retry-After': '2' }
          );
        }

        return jsonResponse(
          {
            error: `Telegram 分片上传失败: ${detail}`,
            code: 'TG_PART_FAILED',
            retryable: false,
          },
          status >= 400 && status < 500 ? status : 502
        );
      }

      const fileId = pickTelegramFileId(tgData);
      const messageId = tgData?.result?.message_id ?? null;
      if (!fileId) {
        await releasePart();
        await finishTelegramCleanup(discardUnconfirmedTelegramPart(env, uploadId, chunkIndex, taskData, tgChatId, messageId, { knownUntracked: true }));
        return jsonResponse(
          {
            error: 'Telegram sendDocument 未返回有效的 file_id',
            code: 'TG_PART_INVALID_RECEIPT',
            retryable: true,
            retryAfter: 2,
          },
          503,
          { 'Retry-After': '2' }
        );
      }

      try {
        await refreshPartLease();
      } catch (error) {
        await releasePart();
        await finishTelegramCleanup(discardUnconfirmedTelegramPart(env, uploadId, chunkIndex, taskData, tgChatId, messageId));
        throw error;
      }

      const partRef = encodeTelegramPartRef(fileId, messageId);
      timing?.phase('receipt');
      const confirmation = await confirmTelegramUploadPart(env, uploadId, chunkIndex, {
        partNumber, etag: partRef, sha256, size: chunkSize, uploadedAt: Date.now(),
      }, taskData, tgChatId);
      await releasePart();
      if (confirmation !== 'saved') {
        if (timing && confirmation === 'retry') timing.failure = 'receipt_write';
        await finishTelegramCleanup(discardUnconfirmedTelegramPart(env, uploadId, chunkIndex, taskData, tgChatId, messageId, {
          knownUntracked: confirmation === 'closed',
        }));
        if (confirmation === 'closed') {
          return jsonResponse({ error: '上传任务已结束', code: 'UPLOAD_EXPIRED' }, 404);
        }
        return jsonResponse(
          {
            error: '分片状态暂时无法保存，请重试',
            code: 'TG_PART_STATE_RETRY',
            retryable: true,
            retryAfter: 2,
          },
          503,
          { 'Retry-After': '2' }
        );
      }

      if (replacedTelegramPart) {
        const oldMessage = decodeTelegramPartRef(replacedTelegramPart.etag)?.msgId;
        if (oldMessage && oldMessage !== messageId) {
          await finishTelegramCleanup(discardUnconfirmedTelegramPart(env, uploadId, chunkIndex, taskData, tgChatId, oldMessage));
        }
      }

      return jsonResponse({
        success: true,
        chunkIndex,
        partNumber,
        etag: partRef,
        ...(sha256 ? { sha256 } : {}),
        size: chunkSize,
        chunkBackend: 'telegram',
        streamed: streamToTelegram,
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
    if (error?.code === 'TG_PART_LEASE_LOST') {
      if (timing) timing.failure = 'part_lock';
      return jsonResponse({ error: error.message, code: error.code, retryable: true }, 503);
    }
    console.error('Chunk upload error:', error);
    return jsonResponse({ error: error.message || 'Unknown error' }, 500);
  } finally {
    await releasePart();
  }
}

async function sendTelegramDocumentStreaming(sendUrl, tgChatId, partName, bodyStream, contentLength, controller, onProgress) {
  const signal = controller?.signal;
  const boundary = `----kvaulttg${crypto.randomUUID().replace(/-/g, '')}`;
  const safePartName = String(partName || 'chunk.bin').replace(/["\\\r\n]/g, '_');
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="chat_id"\r\n\r\n` +
    `${tgChatId}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="document"; filename="${safePartName}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`
  );
  const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
  const totalBytes = headerBytes.byteLength + contentLength + footerBytes.byteLength;
  const fixedStream = new FixedLengthStream(totalBytes);
  const writer = fixedStream.writable.getWriter();
  const reader = bodyStream.getReader();
  let pumpError;
  let upstreamRespondedEarly = false;
  const stopPump = (reason) => {
    void reader.cancel(reason).catch(() => {});
    void writer.abort(reason).catch(() => {});
  };

  let rejectOnAbort;
  const canceled = new Promise((_, reject) => { rejectOnAbort = reject; });
  const onAbort = () => {
    const reason = signal.reason;
    stopPump(reason);
    rejectOnAbort(reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const pump = (async () => {
    let written = 0;
    try {
      await writer.write(headerBytes);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        written += value.byteLength;
        if (written > contentLength) break;
        await writer.write(value);
        await onProgress();
      }
      signal?.throwIfAborted();
      if (written !== contentLength) {
        const error = new Error('CHUNK_BYTES_MISMATCH');
        error.code = 'CHUNK_BYTES_MISMATCH';
        throw error;
      }
      await writer.write(footerBytes);
      await writer.close();
    } catch (error) {
      pumpError = error;
      stopPump(error);
      throw error;
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  })();
  // A failed pump must settle the request even if the outbound fetch is
  // still waiting on Telegram. The hook also cancels the outbound socket.
  const pumpFailed = pump.then(() => canceled, (error) => {
    if (!upstreamRespondedEarly) controller?.abort(error);
    throw error;
  });
  canceled.catch(() => {});

  try {
    if (signal?.aborted) onAbort();
    const response = await Promise.race([canceled, pumpFailed, fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(totalBytes),
      },
      body: fixedStream.readable,
      ...(signal ? { signal } : {}),
    })]);
    // An early 429/5xx may arrive while the client is still supplying bytes.
    // Return it without waiting for a pump that no longer has a consumer.
    if (!response.ok) {
      upstreamRespondedEarly = true;
      stopPump();
      return response;
    }
    await Promise.race([canceled, pump]);
    return response;
  } catch (error) {
    stopPump(error);
    throw pumpError?.code === 'CHUNK_BYTES_MISMATCH' || pumpError?.code === 'TG_PART_LEASE_LOST'
      ? pumpError : error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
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

function getOwnerId(auth) {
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
