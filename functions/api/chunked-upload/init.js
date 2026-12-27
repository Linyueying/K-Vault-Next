// @ts-check
import { matchesStagedShare, confirmedStagedChecksums, pendingStagedResponse, createStagedSession, findStagedSession, isStagedSessionId, sessionError, stagedDone, stagedSessionCohort } from '../../utils/staged-upload-session.js';
import { unresolvedStagedWrite } from '../../utils/staged-upload-commit.js';
import { normalizeFolderPath } from '../../utils/file-list.js';
import { getOwnerId, normalizeUploadId, readUploadTask, isTelegramSessionId } from '../../utils/upload-task.js';
import {
  abortNativeS3, createNativeS3Multipart, eligibleS3NativeTask, isS3NativeTask,
  isS3NativeId, listNativeS3ResumeParts, nativeS3SharePending, s3NativeTaskKey,
} from '../../utils/s3-native-upload.js';
import { createTelegramSession, listTelegramReceipts, offerFirstTelegramPermit, pendingTelegramSendResponse } from '../../utils/telegram-permit.js';
import { isChunkSha256, isSampledUpload } from '../../utils/upload-integrity.js';
import { readR2Completion, getUploadedPart } from '../../utils/chunk-state.js';
import { r2PartReceiptOptions, r2ReceiptUnavailable } from '../../utils/r2-upload-part.js';
/**
 * Initialize chunked upload task.
 * POST /api/chunked-upload/init
 *
 * 新任务由 R2 默认的 multipart 清理或 KV TTL 兜底。
 * 旧版已写入 R2 的暂存对象由上传初始化触发后台清理。
 *
 * 修复要点：
 * 1. 强制鉴权，不再依赖 AUTH_REQUIRED 环境变量
 * 2. 强制校验 totalChunks === Math.ceil(fileSize / chunkSize)
 * 3. 限制 totalChunks 上限，限制 fileSize 上限
 * 4. 将 ownerId / chunkSize / chunkSizes / shareOptions 写入任务
 * 5. R2 存储模式预创建 Multipart Upload
 * 6. 拒绝访客分片上传
 * 7. fileName、fileSize、fileType、storageMode 严格格式校验
 * 8. GET 端点强制鉴权 + 归属校验
 * 9. 统一 getOwnerId(auth)，禁止使用 'admin' 兜底
 *
 * R2 泄漏修复：
 * 10. R2 multipart 创建后，若 KV 写入失败，立即 abort() 回滚
 *     （KV 未写入时 delete upload: 为幂等兜底）
 * 11. 每次 init 前惰性 abort 已过期的待处理 multipart，
 *     不依赖任务 KV 是否存在
 * 12. 单用户并发任务数与每日任务数软限制
 * 13. 待处理 multipart 记录到 user-multiparts:<ownerId>，
 *     列表有硬上限，避免膨胀
 * 14. abort 失败保留条目以便重试，由生命周期规则兜底
 * 15. R2 createMultipartUpload 返回的 mp 缺 uploadId 时，
 *     尽力 abort，避免形成孤儿 multipart
 *
 * 本次 AI-3 修复：
 * 16. 统一从 utils/chunk-limits.js 导入大小限制常量
 * 17. 暂存 S3 / WebDAV / GitHub 等拼装路径限制到 MAX_IN_MEMORY_ASSEMBLY
 * 18. GET 断点续传改为从 chunk-state:${uploadId}:${chunkIndex}
 *     或 R2 chunk-upload/${uploadId}/ 动态列出已上传分片
 *
 * ================================================================
 * 【P0 修复】前后端分片契约不一致
 * ================================================================
 * 旧实现用全局 CHUNK_SIZE = 50MB 强校验 totalChunks，但前端非 R2
 * 分支按 20MB/片 切片，导致非 R2 存储（S3/Discord/HF/GitHub/WebDAV）
 * 的 20MB~40MB 文件分片上传 100% 返回 CHUNK_COUNT_MISMATCH。
 *
 * 现改为：
 *   1. 先解析 chunkBackend（'r2' 或 'kv'）
 *   2. 用 resolveChunkSizeForBackend(chunkBackend === 'r2') 推导 chunkSize
 *      - r2 → 50MB
 *      - kv → 20MB（KV 单值上限 25MB，留安全余量）
 *   3. 用实际 chunkSize 计算 expectedTotalChunks 并校验
 *   4. 任务 KV 与响应写入实际 chunkSize，不再写全局 CHUNK_SIZE
 *
 * 前端 index.html 必须使用同一规则：
 *   this.r2Available ? CHUNK_SIZE_R2 : CHUNK_SIZE_KV
 * ================================================================
 */
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { rangeUploadSourceId } from '../../utils/range-upload-source.js';
import {
  isTelegramUpload,
  readTelegramUploadOutcome,
  sweepTelegramUploads,
  trackTelegramUpload,
} from '../../utils/telegram-upload-state.js';
import { checkAuthentication } from '../../utils/auth.js';
import { envValue } from '../../utils/env-config.js';
import { STORAGE_CAPABILITIES as CAP, STORAGE_MODES as VALID_STORAGE_MODES } from '../../utils/storage-capabilities.js';
import { getGitHubWebUploadLimit } from '../../utils/upload-capabilities.js';
import { shouldWriteTelegramMetadata } from '../../utils/telegram.js';
import {
  findShareSlugOwner,
  hasShareOptions,
  parseShareOptions,
  validateShareOptions,
} from '../../utils/share-options.js';
import {
  resolveChunkSizeForBackend,
  CHUNK_SIZE_TELEGRAM,
  MIN_PART_SIZE_S3_NATIVE, MAX_PART_SIZE_S3_NATIVE, MAX_PARTS_S3_NATIVE,
  MAX_IN_MEMORY_ASSEMBLY,
  MAX_FILE_SIZE_R2,
  MAX_TOTAL_CHUNKS,
  TELEGRAM_WEB_UPLOAD_LIMIT,
} from '../../utils/chunk-limits.js';
import {
  listUploadedChunkIndices,
  listUploadedParts,
  deletePartStates,
  resumeMapKey,
  deleteResumeMap,
  chunkTaskExpiration,
  isChunkTaskExpired,
  LEGACY_CHUNK_TTL_SECONDS,
  R2_MULTIPART_TTL_SECONDS,
  cleanupLegacyR2Chunks,
  cleanupExpiredUploadParts,
} from '../../utils/chunk-state.js';
import { abortUnmergedR2, acquireR2FinalizationGuard, isFencedR2Id, isR2PublicationClaim, reconcileR2Publication, unavailableR2Publication } from '../../utils/r2-publication.js';
import { retryR2Op } from '../../utils/r2-retry.js';

// ============================================
// 配额与清理参数
// ============================================
// 单用户并发任务数（软限制：KV 无原子性，允许轻微超限，
// 只用于防误用；防恶意请使用 Cloudflare Rate Limiting / WAF）
//
// ⚠️ 前端联动：index.html 的并行上传 heavyPool 上限
//    （PARALLEL_MAX_HEAVY）与本值对齐，两者必须保持一致。
//    调大本值后若前端未同步调大，只是并发上不去（不会报错）；
//    调小本值后前端未同步调小，则会开始出现
//    429 CONCURRENT_LIMIT_EXCEEDED。
//
//    注意 Telegram 直传（POST /upload）不经过本文件，
//    不占用这里的并发名额；但 Telegram 有自身的速率限制
//    （同一 chat 约 1 msg/sec），前端 lightPool 上限已锁为 1。
//
// 🔴 更紧的约束其实是内存，不是本值：
//    Cloudflare isolate 内存上限 128MB，且【被并发请求共享】
//    （官方文档：per-isolate limit, an isolate may be handling
//     multiple requests concurrently）。
//    非 R2 分支在 complete 阶段用 `new Uint8Array(fileSize)` 一次性
//    分配整个文件（上限 MAX_IN_MEMORY_ASSEMBLY=40MB），再叠加
//    readChunkData 读入的单个分片（20MB），单请求瞬时峰值约 60MB。
//    并发 5 路 ≈ 300MB → 必爆 Error 1102，且会拖垮整个 isolate
//    （连带影响同 isolate 上其它请求，包括静态资源）。
//    前端因此把 heavyPool 上限收到 2（≈120MB，仍留余量）。
//    若要放开并发，必须先把 complete.js 改成流式拼接（Streams API），
//    而不是在这里调大数字。
const MAX_CONCURRENT_TASKS_PER_USER = 5;

// 单用户每日 init 次数（软限制，同上）
const MAX_DAILY_TASKS_PER_USER = 100;

// 旧任务过期与并发配额统计窗口。
const LEGACY_TASK_WINDOW_MS = LEGACY_CHUNK_TTL_SECONDS * 1000;

// user-multiparts 列表硬上限，避免单值膨胀（KV 单值上限 25MB）
const MAX_PENDING_PER_USER = 20;

// 用户状态 KV（user-recent / user-multiparts / user-daily）TTL
const USER_STATE_TTL = 86400 * 2; // 2 天

export const onRequestPost = observeUploadRequest('init', handleUploadRequest);

async function handleUploadRequest(context) {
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
      return jsonResponse({ error: '无法识别用户身份，拒绝创建上传任务' }, 401);
    }

    // ============================================
    // 2. 解析 JSON body
    // ============================================
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    const {
      fileName,
      fileSize,
      fileType,
      totalChunks,
      storageMode,
      shareOptions,
      // ↓↓ 服务端级断点续传字段：
      //    fileId   —— 前端算出的稳定文件指纹（头尾采样 SHA-256），
      //                 用于在服务端定位"同一个文件的上一次任务"
      //    uploadId —— 前端已知的任务 ID（同一次会话内重试时直接带上）
      fileId,
      uploadId: requestedUploadId,
    } = body || {};

    if (body?.uploadProtocol !== 2) {
      return jsonResponse({ code: 'UPLOAD_CLIENT_OUTDATED', error: '请刷新上传页面后重试' }, 409);
    }
    const normalizedFileId = normalizeFileId(fileId);
    const normalizedResumeId = normalizeUploadId(requestedUploadId);

    const folderPath = normalizeFolderPath(body?.folderPath || body?.folder || '');

    // ============================================
    // 3. 参数校验
    // ============================================
    if (typeof fileName !== 'string' || !fileName.trim()) {
      return jsonResponse({ error: 'fileName 缺失或格式错误' }, 400);
    }
    if (fileName.length > 512) {
      return jsonResponse({ error: 'fileName 过长' }, 400);
    }

    const normalizedFileSize = Number(fileSize);
    if (!Number.isInteger(normalizedFileSize) || normalizedFileSize <= 0) {
      return jsonResponse({ error: 'fileSize 必须为正整数' }, 400);
    }
    if (normalizedFileSize > MAX_FILE_SIZE_R2) {
      return jsonResponse(
        { error: `文件大小超过限制 (最大 ${MAX_FILE_SIZE_R2 / 1024 / 1024}MB)` },
        413
      );
    }

    const normalizedTotalChunks = Number(totalChunks);
    if (!Number.isInteger(normalizedTotalChunks) || normalizedTotalChunks <= 0) {
      return jsonResponse({ error: 'totalChunks 必须为正整数' }, 400);
    }
    if (normalizedTotalChunks > MAX_TOTAL_CHUNKS) {
      return jsonResponse(
        { error: `totalChunks 超过上限 (${MAX_TOTAL_CHUNKS})` },
        400
      );
    }

    // ============================================
    // 5. 存储模式与存储级大小限制
    // ============================================
    const normalizedStorage = VALID_STORAGE_MODES.includes(storageMode)
      ? storageMode
      : 'telegram';

    const validation = validateChunkUpload(normalizedStorage, normalizedFileSize, env);
    if (!validation.ok) {
      return jsonResponse(
        { error: validation.message, code: validation.code },
        validation.status
      );
    }

    if (normalizedStorage === 'r2' && !env.R2_BUCKET) {
      return jsonResponse(
        { error: 'R2 未配置，无法创建 R2 分片上传任务' },
        500
      );
    }

    if (normalizedStorage === 'telegram') {
      if (!envValue(env, 'TG_BOT_TOKEN') || !envValue(env, 'TG_CHAT_ID')) {
        return jsonResponse(
          { error: 'Telegram Bot 未配置（缺少 TG_BOT_TOKEN 或 TG_CHAT_ID）' },
          500
        );
      }
      if (normalizedFileSize > TELEGRAM_WEB_UPLOAD_LIMIT && !shouldWriteTelegramMetadata(env)) {
        return jsonResponse(
          {
            error:
              'Telegram 大文件虚拟分片需要持久化分片清单，当前元数据写入已关闭（TELEGRAM_METADATA_MODE=off）。请恢复元数据写入或改用 R2。',
            code: 'TELEGRAM_METADATA_REQUIRED',
          },
          409
        );
      }
    }

    // ============================================
    // 5.5 分享选项前置校验
    //
    // 此前 init 只是把 body.shareOptions 原样塞进任务 KV，全部校验都拖到
    // complete 阶段。后果是：非法短链 / 超长密码 / 已被占用的 slug 必须等
    // 用户传完全部数据、合并完成后才失败并回滚 —— 白白消耗一整轮上传流量。
    //
    // 这里在创建任何后端资源之前就把错误挡掉，与 `POST /upload`
    // （functions/upload.js）以及 /api/v1/upload 的口径完全对齐。
    // ============================================
    // R2 resumeOnly can only look up the owned, immutable original contract.
    // Do not reserve its alias again as if creating a new upload; publication
    // may already own it (or the owner may have renamed/reprotected the file).
    const reconcilingR2 = body?.resumeOnly === true && normalizedStorage === 'r2' && Boolean(normalizedResumeId);
    const parsedShareOptions = parseShareOptions(reconcilingR2 ? null : shareOptions || null);
    const explicitNativeS3Resume = body?.resume !== false && normalizedStorage === 's3' &&
      isS3NativeId(normalizedResumeId) && isSampledUpload(normalizedFileId);
    const explicitStagedResume = body?.resume !== false && isStagedSessionId(normalizedResumeId) && isSampledUpload(normalizedFileId);
    let occupiedSlugOwner = '';

    if (hasShareOptions(parsedShareOptions)) {
      const shareOptionError = validateShareOptions(parsedShareOptions);
      if (shareOptionError) {
        return jsonResponse({ error: shareOptionError }, 400);
      }

      occupiedSlugOwner = parsedShareOptions.slug ? await findShareSlugOwner(env, parsedShareOptions.slug) : '';
      if (occupiedSlugOwner && !explicitNativeS3Resume && !explicitStagedResume) {
        return jsonResponse(
          { error: '自定义短链标识已被占用。', code: 'SLUG_CONFLICT' },
          409
        );
      }

      // Telegram 可以配置为跳过 KV 元数据写入（TELEGRAM_METADATA_MODE=off /
      // TELEGRAM_SKIP_METADATA=1），而分享字段正存放在那条记录里。与其让用户
      // 拿到一个"看起来受保护、实际毫无防护"的链接，不如现在就说清楚。
      if (
        normalizedStorage === 'telegram' &&
        !shouldWriteTelegramMetadata(env)
      ) {
        return jsonResponse(
          {
            error:
              '当前 Telegram 元数据写入已关闭（TELEGRAM_METADATA_MODE=off 或 TELEGRAM_SKIP_METADATA=1），无法设置有效期 / 密码 / 短链。请改用其他存储后端，或恢复元数据写入。',
            code: 'SHARE_UNSUPPORTED_STORAGE',
          },
          409
        );
      }
    }

    // ============================================
    // 6. 分片大小：允许前端声明（自适应 + 多路并发），否则用后端默认
    //    - r2      : 5MB ~ 50MB（原生 multipart）
    //    - telegram: 1MB ~ 18MB（虚拟分片直传 Telegram 频道，避开 20MB getFile 上限）
    //    - 其他    : 5MB ~ 20MB（KV 暂存）
    // ============================================
    const isTelegramChunked = normalizedStorage === 'telegram';
    const useNativeS3 = normalizedStorage === 's3' && eligibleS3NativeTask(env, {
      folderPath, fileId: normalizedFileId, rangeSource: body?.rangeSource,
    });
    const chunkBackend = normalizedStorage === 'r2'
      ? 'r2'
      : isTelegramChunked
        ? 'telegram'
        : useNativeS3 ? 's3-native' : 'kv';
    let remoteSourceId = null;
    if ((isTelegramChunked || chunkBackend === 'r2') && body?.rangeSource !== undefined) {
      remoteSourceId = await rangeUploadSourceId(body.rangeSource?.url, body.rangeSource?.validator);
      if (!remoteSourceId) {
        return jsonResponse({ error: 'URL 转存来源无效', code: 'INVALID_RANGE_SOURCE' }, 400);
      }
    }
    const backendChunkCap = isTelegramChunked
      ? CHUNK_SIZE_TELEGRAM
      : useNativeS3 ? MAX_PART_SIZE_S3_NATIVE : resolveChunkSizeForBackend(chunkBackend === 'r2');
    const MIN_CHUNK_SIZE = isTelegramChunked ? 1 * 1024 * 1024 : useNativeS3 ? MIN_PART_SIZE_S3_NATIVE : 5 * 1024 * 1024;

    const requestedChunkSize = Number(body?.chunkSize) || 0;

    // 先匹配旧任务保留的片长与暂存方式，再对新任务应用上限。
    if (typeof context.waitUntil === 'function') {
      if (env.R2_BUCKET) {
        context.waitUntil(cleanupLegacyR2Chunks(env).catch((err) => {
          console.warn('Legacy R2 chunk cleanup failed:', err);
        }));
      }
      context.waitUntil(sweepTelegramUploads(env).catch((err) => {
        console.warn('Telegram upload cleanup failed:', err);
      }));
      context.waitUntil(cleanupExpiredUploadParts(env).catch((err) => {
        console.warn('Expired upload_parts cleanup failed:', err);
      }));
    }
    // A client reconciling a possibly committed operation permits only this
    // original session: never fall back to a fileId mapping or open another one.
    const resumeOnlyMiss = () => jsonResponse({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
      error: '原上传任务结果待确认，请先核对文件列表。' }, 409);
    if (body?.resumeOnly === true && (!normalizedResumeId || body.resume === false)) return resumeOnlyMiss();
    const inspectFreshKvR2 = normalizedStorage === 'r2' && !env.DB?.prepare && (normalizedResumeId || normalizedFileId);
    const resumedResponse = body?.resume === false && !isTelegramChunked && !inspectFreshKvR2 ? null : await tryResumeTask(env, ownerId, {
      startFresh: body?.resume === false,
      fileId: normalizedFileId,
      uploadId: normalizedResumeId,
      recoverCompleted: body?.recoverCompleted === true,
      resumeOnly: body?.resumeOnly === true,
      explicitNativeS3Resume,
      explicitStagedResume,
      requestedShareOptions: hasShareOptions(parsedShareOptions) ? parsedShareOptions : null,
      occupiedSlugOwner,
      requestedSlug: parsedShareOptions.slug,
      remoteSourceId,
      fileName,
      fileSize: normalizedFileSize,
      totalChunks: normalizedTotalChunks,
      chunkSize: requestedChunkSize,
      storageMode: normalizedStorage,
      folderPath,
    }).catch((error) => {
      if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
      if (normalizedStorage === 'r2') return r2ReceiptUnavailable('resume');
      if (normalizedStorage === 's3') {
        return jsonResponse({ error: '暂时无法读取 S3 上传断点，请重试', code: 'S3_RESUME_RETRY', retryable: true }, 503);
      }
      if (!isTelegramChunked) throw error;
      console.warn('Telegram upload resume lookup failed:', error?.message || error);
      return Response.json({ error: '暂时无法读取上传断点，请重试', code: 'TG_RESUME_RETRY', retryable: true }, {
        status: 503, headers: { 'Retry-After': '3' },
      });
    });
    if (resumedResponse) return resumedResponse;
    if (body?.resume !== false && isStagedSessionId(normalizedResumeId)) {
      return jsonResponse({ error: '原上传会话已结束或与当前请求不符；请核对后再手动开始。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false }, 409);
    }
    if (body?.resumeOnly === true) return resumeOnlyMiss();
    // An expired task can still have an irreversible provider write outstanding.
    // An explicit resume is not permission to create a second object.
    if (body?.resume !== false && normalizedResumeId && normalizedStorage !== 'r2' &&
        !isS3NativeId(normalizedResumeId) && !isTelegramSessionId(normalizedResumeId)) {
      const pending = await unresolvedStagedWrite(env, normalizedResumeId, ownerId);
      if (pending) return pending;
    }
    // Disabling native affects new tasks, not an existing pinned multipart.
    // Never replace an explicit unconfirmed native session with a staged write.
    if (normalizedStorage === 's3') {
      if (body?.resume !== false && isS3NativeId(normalizedResumeId)) {
        return unconfirmedS3Resume();
      }
      if (!useNativeS3 && normalizedFileSize > MAX_IN_MEMORY_ASSEMBLY) {
        return jsonResponse({ code: 'IN_MEMORY_ASSEMBLY_LIMIT_EXCEEDED', error: '此文件不能使用 S3 原生分片，暂存上限为 40 MiB。' }, 413);
      }
      if (useNativeS3 && normalizedTotalChunks > MAX_PARTS_S3_NATIVE) {
        return jsonResponse({ code: 'CHUNK_COUNT_OVER_LIMIT', error: `S3 原生分片最多 ${MAX_PARTS_S3_NATIVE} 片，请增大片宽。` }, 400);
      }
    }
    if (occupiedSlugOwner) {
      return jsonResponse({ error: '自定义短链标识已被占用。', code: 'SLUG_CONFLICT' }, 409);
    }
    if (isTelegramChunked && typeof FixedLengthStream !== 'function') {
      return jsonResponse({ error: 'Telegram 分片需要运行时定长流支持', code: 'TG_PROTOCOL_REQUIRED' }, 503);
    }
    if (isTelegramChunked && (!env.DB?.prepare || (!remoteSourceId && !isSampledUpload(normalizedFileId)))) {
      return jsonResponse({ error: 'Telegram 上传需要 D1 和逐片校验客户端', code: 'TG_PROTOCOL_REQUIRED' }, env.DB?.prepare ? 400 : 503);
    }

    let chunkSize;
    if (requestedChunkSize > 0) {
      if (!Number.isSafeInteger(requestedChunkSize) || requestedChunkSize < MIN_CHUNK_SIZE || requestedChunkSize > backendChunkCap) {
        return jsonResponse(
          {
            error:
              `分片大小超出允许范围：声明 ${requestedChunkSize}，` +
              `允许 ${MIN_CHUNK_SIZE} ~ ${backendChunkCap}` +
              `（chunkBackend=${chunkBackend}）`,
            code: 'CHUNK_SIZE_OUT_OF_RANGE',
          },
          400
        );
      }
      const chunksBySize = Math.ceil(normalizedFileSize / requestedChunkSize);
      if (chunksBySize > MAX_TOTAL_CHUNKS) {
        return jsonResponse(
          {
            error:
              `分片过小导致片数超限：声明 ${requestedChunkSize}，` +
              `推出 ${chunksBySize} 片 > 上限 ${MAX_TOTAL_CHUNKS}`,
            code: 'CHUNK_COUNT_OVER_LIMIT',
          },
          400
        );
      }
      chunkSize = requestedChunkSize;
    } else {
      chunkSize = backendChunkCap; // 老客户端 / 未声明：沿用后端默认
    }

    const expectedTotalChunks = Math.ceil(normalizedFileSize / chunkSize);
    if (normalizedTotalChunks !== expectedTotalChunks) {
      return jsonResponse(
        {
          error:
            `totalChunks 与 fileSize 不一致：声明 ${normalizedTotalChunks}，` +
            `期望 ${expectedTotalChunks}（fileSize=${normalizedFileSize}, ` +
            `chunkSize=${chunkSize}, chunkBackend=${chunkBackend}）`,
        code: 'CHUNK_COUNT_MISMATCH',
      },
      400
    );
  }

    // Only the new-plan path has reached here. Every virtual Telegram
    // upload (including one small part and signed-link configurations)
    // needs a persisted manifest to complete. Keep the existing large-file
    // early gate and all original-task/unknown-receipt recovery above intact.
    if (isTelegramChunked && !shouldWriteTelegramMetadata(env)) {
      return Response.json({
        error: 'Telegram 虚拟分片必须持久化分片清单，即使只有一片。请恢复元数据写入；已有任务请保留原任务，恢复配置后继续。',
        code: 'TELEGRAM_METADATA_REQUIRED',
        retryable: false,
      }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
    }

    // ============================================
    // 7. 单用户配额检查仍然同步，清理不参与配额或续传判断。
    // 并发/每日为软限制，KV 最终一致性下可能超限。
    // ============================================
    const rateCheck = await checkUserRateLimits(env, ownerId);
    if (!rateCheck.ok) {
      return jsonResponse(
        { error: rateCheck.message, code: rateCheck.code },
        rateCheck.status
      );
    }

    // ============================================
    // 8. 生成 uploadId
    //    （chunkBackend 已在第 6 步提前解析，这里不再重复）
    // ============================================
    const useStagedD1 = !useNativeS3 && stagedSessionCohort(env, normalizedStorage, normalizedFileId);
    const uploadId = (isTelegramChunked ? '74' : useNativeS3 ? '53' : useStagedD1 ? 'd1' :
      normalizedStorage === 'r2' && !env.DB?.prepare ? '52' : '') + generateUploadId();

    // ============================================
    // 9. R2 存储模式预创建 Multipart Upload（带瞬态重试）
    // ============================================
    const createdAt = Date.now();
    let mp = null;
    let r2Multipart = null;
    /** @type {'d1'|undefined} */
    let r2PartReceiptStore;
    if (normalizedStorage === 'r2' && env.R2_BUCKET) {
      try {
        const options = await r2PartReceiptOptions(env, {});
        if (options.requireD1) {
          await getUploadedPart(env, uploadId, 0, {...options, allowLegacyKv: false, allowLegacySize: false});
          r2PartReceiptStore = 'd1';
        }
      } catch { return r2ReceiptUnavailable('resume'); }
      const ext = getFileExtension(fileName);
      const r2Id = `r2_${Date.now()}_${Math.random()
        .toString(36)
        .substring(2, 8)}`;
      const r2Key = folderPath
        ? `${folderPath}/${r2Id}.${ext}`
        : `${r2Id}.${ext}`;

      try {
        mp = await retryR2Op(
          () => env.R2_BUCKET.createMultipartUpload(r2Key, {
            httpMetadata: {
              contentType: fileType || 'application/octet-stream',
            },
            customMetadata: {
              fileName: encodeURIComponent(fileName),
              uploadId,
              ownerId,
            },
          }),
          {
            maxAttempts: 3,
            baseDelayMs: 200,
            maxDelayMs: 1200,
            onRetry: (err, attempt, delayMs) => {
              console.warn(
                `R2 createMultipartUpload retry ${attempt} (wait=${delayMs}ms):`,
                err?.message || err
              );
            },
          }
        );

        if (!mp || !mp.uploadId) {
          if (mp && typeof mp.abort === 'function') {
            try {
              await mp.abort();
            } catch (abortErr) {
              console.warn(
                'Abort after missing uploadId failed (will rely on lifecycle rule):',
                abortErr?.message || abortErr
              );
            }
          }
          return jsonResponse(
            { error: 'R2 createMultipartUpload 未返回 uploadId' },
            500
          );
        }

        r2Multipart = {
          key: r2Key,
          uploadId: mp.uploadId,
        };
      } catch (err) {
        console.error('R2 createMultipartUpload error:', err);
        return jsonResponse(
          { error: `R2 初始化 multipart 失败: ${err.message || err}` },
          500
        );
      }
    }

    // ============================================
    // 10. 写入任务到 KV
    //    - KV 写入失败时：立即 abort 刚创建的 multipart（关键回滚）
    //    - delete upload: 为幂等兜底（正常情况 KV 未写入）
    // ============================================
    let s3Multipart = null;
    if (useNativeS3) {
      try {
        s3Multipart = await createNativeS3Multipart(env, uploadId, folderPath, getFileExtension(fileName).slice(0, 80), fileType);
      } catch {
        // Do not reopen a different upload transport after a provider Create whose result may be unknown.
        return jsonResponse({ error: '无法初始化 S3 原生分片，请检查兼容性后重试', code: 'S3_INIT_RETRY', retryable: true }, 503);
      }
    }
    const uploadTask = {
      uploadProtocol: 2,
      uploadId,
      ownerId,
      fileName,
      fileSize: normalizedFileSize,
      fileType: fileType || 'application/octet-stream',
      totalChunks: normalizedTotalChunks,
      chunkSize,
      storageMode: normalizedStorage,
      folderPath,
      chunkBackend,
      // 文件指纹：服务端续传靠它把"下一次上传"映射到"上一次任务"
      fileId: normalizedFileId || undefined,
      uploadedChunks: [],
      chunkSizes: {},
      r2Multipart,
      ...(r2PartReceiptStore ? {r2PartReceiptStore} : {}),
      ...(s3Multipart ? { s3Multipart } : {}),
      ...(!r2Multipart && !s3Multipart && !isTelegramChunked && normalizedStorage !== 'telegram'
        ? { commitBackend: env.DB?.prepare ? 'd1' : 'kv' } : {}),
      ...(remoteSourceId ? { remoteSourceId } : {}),
      ...(isTelegramChunked ? { telegramChunked: true, telegramChatId: envValue(env, 'TG_CHAT_ID') } : {}),
      shareOptions: hasShareOptions(parsedShareOptions)
        ? parsedShareOptions
        : null,
      createdAt,
      ...(r2Multipart || s3Multipart || isTelegramChunked
        ? { expiresAt: Math.floor(createdAt / 1000) + R2_MULTIPART_TTL_SECONDS }
        : {}),
      ...(useStagedD1 ? { expiresAt: Math.floor(createdAt / 1000) + LEGACY_CHUNK_TTL_SECONDS } : {}),
      status: 'pending',
    };

    const taskKey = s3Multipart ? s3NativeTaskKey(uploadId) : `upload:${uploadId}`;
    try {
      if (isTelegramChunked) {
        await createTelegramSession(env, uploadTask);
        await trackTelegramUpload(env, uploadId, uploadTask);
      } else if (useStagedD1) {
        await createStagedSession(env, uploadTask, body.resume !== false);
      } else {
        await env.img_url.put(taskKey, JSON.stringify(uploadTask), chunkTaskExpiration(uploadTask));
      }
    } catch (err) {
      if (useStagedD1) return sessionError(err);
      if (mp) {
        try {
          await mp.abort();
          console.log(
            `Aborted R2 multipart after KV failure: uploadId=${uploadId}, r2UploadId=${r2Multipart.uploadId}`
          );
        } catch (abortErr) {
          console.error(
            'Abort multipart after KV failure failed:',
            abortErr
          );
        }
      }
      if (s3Multipart) {
        // Bucket lifecycle remains the fallback if either the creation response or cleanup is lost.
        await abortNativeS3(env, uploadTask).catch(() => {});
        await env.img_url.delete(taskKey).catch(() => {});
        return jsonResponse({ error: 'S3 上传记录保存失败', code: 'S3_INIT_RETRY', retryable: true }, 503);
      }
      await env.img_url.delete(taskKey).catch(() => {});
      console.error('KV write failed after multipart creation:', err);
      return jsonResponse(
        { error: `任务记录失败: ${err.message || err}` },
        500
      );
    }

    // ============================================
    // 11. 后续副作用：并行执行，减少 init 响应延迟
    // ============================================
    const sideEffects = [
      recordUserInit(env, ownerId, uploadId, rateCheck).catch((err) => {
        console.error('recordUserInit failed:', err);
      }),
      writeResumeMap(env, ownerId, normalizedFileId, uploadId, uploadTask).catch(
        (err) => console.error('writeResumeMap failed:', err)
      ),
    ];
    if (r2Multipart) {
      sideEffects.push(
        addPendingMultipart(env, ownerId, {
          uploadId,
          key: r2Multipart.key,
          r2UploadId: r2Multipart.uploadId,
          totalChunks: normalizedTotalChunks,
          createdAt,
          expiresAt: uploadTask.expiresAt,
        }).catch((err) => {
          console.error('addPendingMultipart failed:', err);
        })
      );
    }
    // A missed offer (including a lost D1 acknowledgement) falls back to prepare.
    // Only opt in after the task and its cleanup journal are durable.
    const firstPermitRequest = isTelegramChunked && !remoteSourceId && !normalizedResumeId && body.firstAttemptId && !request.signal?.aborted
      ? offerFirstTelegramPermit(env.DB, { uploadId, ownerId, telegramChatId: uploadTask.telegramChatId },
          body.firstAttemptId, body.pacedFirstPermit === true).catch(() => undefined)
      : undefined;
    const [offer] = await Promise.all([firstPermitRequest, Promise.allSettled(sideEffects)]);
    if (env.R2_BUCKET && typeof context.waitUntil === 'function') {
      context.waitUntil(cleanupStaleMultiparts(env, ownerId).catch((err) => {
        console.warn('Stale multipart cleanup failed:', err?.message || err);
      }));
    }

    const offeredAt = Date.now();
    const validForMs = offer ? offer.expiresAt - offeredAt : 0;
    const waitMs = Math.max(0, (offer?.readyAt || 0) - offeredAt);
    return jsonResponse({
      success: true,
      uploadId,
      chunkSize,
      totalChunks: normalizedTotalChunks,
      storageMode: normalizedStorage,
      chunkBackend,
      r2Multipart: !!r2Multipart,
      ...(r2Multipart && !remoteSourceId && r2AdaptiveUploadEnabled(env) ? { r2AdaptiveMultipart: true } : {}),
      telegramChunked: isTelegramChunked,
      ...(isTelegramChunked && !remoteSourceId && normalizedTotalChunks > 1 ? { telegramPipeline: true } : {}),
      ...(validForMs > waitMs ? { firstPermit: { chunkIndex: 0, ticket: offer.ticket, validForMs,
        ...(waitMs ? { waitMs } : {}) } } : {}),
      resumed: false,
      uploadedChunks: [],
      parts: [],
    });
  } catch (error) {
    if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
    console.error('Init upload error:', error);
    return jsonResponse({ error: error.message || 'Unknown error' }, 500);
  }
}

/**
 * GET /api/chunked-upload/init?uploadId=xxx
 * 查询上传任务状态（用于断点续传），强制鉴权 + 归属校验。
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  try {
    const auth = await checkAuthentication(context);
    if (!auth || !auth.authenticated) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    if (!env.img_url) {
      return jsonResponse(
        { error: 'KV binding img_url is required.' },
        500
      );
    }

    const ownerId = getOwnerId(auth);
    if (!ownerId) {
      return jsonResponse({ error: '无法识别用户身份，拒绝访问上传任务' }, 401);
    }

    const url = new URL(request.url);
    const uploadId = url.searchParams.get('uploadId');

    if (
      !uploadId ||
      typeof uploadId !== 'string' ||
      !/^[a-f0-9]{16,64}$/i.test(uploadId)
    ) {
      return jsonResponse({ error: 'uploadId 格式错误' }, 400);
    }

    if (isTelegramSessionId(uploadId)) {
      const pending = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
      if (pending) return pending;
    }
    const taskData = await readUploadTask(env, uploadId);
    if (taskData?.uploadProtocol !== 2 || isChunkTaskExpired(taskData)) {
      if (isFencedR2Id(uploadId)) {
        if (!env.R2_BUCKET?.get) return unavailableR2Publication();
        let state;
        try { state = await readR2Completion(env, uploadId); } catch { return unavailableR2Publication(); }
        if (state) {
          if (state.ownerId !== ownerId) return jsonResponse({ error: '无权访问该上传任务' }, 403);
          /** @type {import('../../utils/r2-publication.js').R2PublicationResult} */
          const result = isR2PublicationClaim(state) ? await reconcileR2Publication(env, uploadId, state) : { receipt: state };
          if (result.response) return result.response;
          return jsonResponse({ completed: true, result: result.receipt.body, completionSha256: result.receipt.completionSha256,
            chunkSize: result.receipt.chunkSize });
        }
      }
      return jsonResponse({ error: '上传任务不存在或已过期' }, 404);
    }

    if (!taskData.ownerId || taskData.ownerId !== ownerId) {
      return jsonResponse({ error: '无权访问该上传任务' }, 403);
    }

    if (taskData.stagedPhase === 'writing') return pendingStagedResponse();
    const confirmedHashes = confirmedStagedChecksums(taskData);
    const outcome = isTelegramUpload(taskData) && await readTelegramUploadOutcome(env, uploadId);
    if (outcome && outcome.phase !== 'finalizing') {
      return jsonResponse({ error: '上传任务已结束', code: 'UPLOAD_EXPIRED' }, 404);
    }

    const isPartTracked =
      isS3NativeTask(taskData) || (taskData.storageMode === 'r2' && Boolean(taskData.r2Multipart?.uploadId)) ||
      (taskData.storageMode === 'telegram' && taskData.chunkBackend === 'telegram');
    let parts = [];
    try {
      if (isPartTracked) parts = await readResumeParts(env, uploadId, taskData);
    } catch (error) {
      if (taskData.storageMode === 'r2') return r2ReceiptUnavailable('resume');
      if (!isS3NativeId(uploadId)) throw error;
      return jsonResponse({ error: '暂时无法读取 S3 上传断点，请重试', code: 'S3_RESUME_RETRY', retryable: true }, 503);
    }
    const uploadedChunks = confirmedHashes ? Object.keys(confirmedHashes).map(Number) : isPartTracked
      ? parts.map((p) => p.partNumber - 1)
      : await listUploadedChunks(env, uploadId, taskData);

    const safeTask = {
      uploadId: taskData.uploadId,
      fileName: taskData.fileName,
      fileSize: taskData.fileSize,
      fileType: taskData.fileType,
      totalChunks: taskData.totalChunks,
      chunkSize: taskData.chunkSize,
      storageMode: taskData.storageMode,
      folderPath: taskData.folderPath,
      chunkBackend: taskData.chunkBackend,
      uploadedChunks,
      ...(confirmedHashes ? { partChecksums: confirmedHashes } : {}),
      // R2 原生 multipart 的 etag 清单：前端拿到就能直接 complete，
      // 不必为了凑齐 parts 重传已经进 R2 的分片。
      parts,
      uploadedParts: parts,
      chunkSizes: {},
      createdAt: taskData.createdAt,
      status: taskData.status,
    };

    return jsonResponse({
      success: true,
      ...safeTask,
    });
  } catch (error) {
    if (error?.code === 'STAGED_COMMIT_UNAVAILABLE') return sessionError(error);
    console.error('Get upload task error:', error);
    return jsonResponse({ error: error.message || 'Unknown error' }, 500);
  }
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

// ============================================
// 服务端级断点续传
// ============================================

/**
 * 文件指纹格式校验。
 *
 * fileId 会拼进 KV key（`resume-map:<ownerId>:<fileId>`），
 * 因此必须限制字符集，避免构造出越界的 key（例如带上 ':' 去命中别人的映射）。
 * 兼容客户端文件标识和内容指纹。
 */
function normalizeFileId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{8,128}$/.test(trimmed) ? trimmed : null;
}

async function writeResumeMap(env, ownerId, fileId, uploadId, taskData) {
  if (!env?.img_url || !ownerId || !fileId || !uploadId || isStagedSessionId(uploadId)) return;
  await env.img_url.put(resumeMapKey(ownerId, fileId), uploadId, chunkTaskExpiration(taskData));
}

/** @returns {Promise<(import('../../utils/core-contracts.js').PartProof & {etag:string|null,size?:number})[]>} */
async function readResumeParts(env, uploadId, task) {
  if (isS3NativeTask(task)) return listNativeS3ResumeParts(env, task);
  const r2Options = task.storageMode === 'r2' ? await r2PartReceiptOptions(env, task) : {};
  const parts = isTelegramUpload(task)
    ? await listTelegramReceipts(env, uploadId)
    : await listUploadedParts(env, uploadId, { mergeKv: isSampledUpload(task.fileId), totalChunks: task.totalChunks, ...r2Options });
  return parts.map(({ partNumber, etag, size, sha256 }) => ({ partNumber, etag, size, ...(sha256 ? { sha256 } : {}) }));
}

async function readResumePartChecksums(env, uploadId, isPartTracked, parts) {
  if (isPartTracked) {
    return Object.fromEntries(parts.filter(part => isChunkSha256(part.sha256))
      .map(part => [part.partNumber - 1, part.sha256]));
  }

  const prefix = `chunk:${uploadId}:`;
  const checksums = {};
  let cursor;
  do {
    const page = await env.img_url.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys || []) {
      const index = key.name.slice(prefix.length);
      if (/^\d+$/.test(index) && isChunkSha256(key.metadata?.sha256)) {
        checksums[index] = key.metadata.sha256;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return checksums;
}

function unconfirmedS3Resume() {
  return jsonResponse({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    error: '原 S3 会话无法确认，请核对任务，不要重新上传。' }, 409);
}

/**
 * 尝试复用一个尚未过期的上传任务。
 *
 * @returns {Promise<Response|null>} 命中续传时返回响应，否则返回 null 让主流程新建任务。
 *
 * 判定顺序：
 *   1. 定位候选 uploadId（前端显式传入优先，其次 fileId 映射）
 *   2. 归属校验 —— 绝不允许 A 用户续传 B 用户的任务
 *   3. 参数一致性校验 —— 文件大小/名称/存储/分片数/目录任一不同就放弃复用。
 *      这一步是正确性的底线：旧分片是按旧参数切的，拼进新文件必然损坏。
 *   4. 查询服务端真实进度并返回
 */
async function tryResumeTask(env, ownerId, req) {
  if (!env?.img_url) return null;

  let candidateId = req.uploadId || await findStagedSession(env, ownerId, req);

  if (!candidateId && req.fileId) {
    try {
      const mapped = await env.img_url.get(resumeMapKey(ownerId, req.fileId));
      candidateId = normalizeUploadId(mapped);
    } catch (err) {
      // A failed lookup is not evidence there is no native provider session.
      if (req.storageMode === 'telegram' || req.storageMode === 's3') throw err;
      console.error('read resume-map failed:', err);
    }
  }

  if (!candidateId) return null;
  if (req.storageMode === 'telegram' && isTelegramSessionId(candidateId)) {
    const pending = await pendingTelegramSendResponse(env.DB, candidateId, ownerId);
    if (pending) return pending;
  }
  // Older clients may ask for a fresh plan after a failure. That is not
  // proof that a dispatched part of the same identified upload was rejected.
  // A KV-only registration claim outlives the ordinary task. Never silently
  // open another multipart while the original SQL-free index write is unknown.
  const fenced = isFencedR2Id(candidateId);
  if (fenced && (req.storageMode !== 'r2' || !env.R2_BUCKET?.get)) return unavailableR2Publication();
  let r2State = null;
  if (fenced) {
    try { r2State = await readR2Completion(env, candidateId); } catch { return unavailableR2Publication(); }
  }
  if (isR2PublicationClaim(r2State) || (fenced && !req.startFresh && r2State?.phase === 'done')) {
    if (r2State.ownerId !== ownerId) return jsonResponse({ error: '无权访问该上传任务' }, 403);
    if ((r2State.remoteSourceId || null) !== (req.remoteSourceId || null) || (r2State.fileId || null) !== (req.fileId || null) || (r2State.fileSize ?? r2State.body?.fileSize) !== req.fileSize ||
        r2State.requestedFileName !== req.fileName || r2State.folderPath !== (req.folderPath || '')) {
      return jsonResponse({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false, error: '文件与待核对的原任务不一致。' }, 409);
    }
    /** @type {import('../../utils/r2-publication.js').R2PublicationResult} */
    const result = isR2PublicationClaim(r2State) ? await reconcileR2Publication(env, candidateId, r2State) : { receipt: r2State };
    if (result.response) return result.response;
    return jsonResponse({ success: true, completed: true, result: result.receipt.body,
      ...(result.receipt.completionSha256 ? { completionSha256: result.receipt.completionSha256, chunkSize: result.receipt.chunkSize } : {}) });
  }
  if (req.startFresh) return null;
  if ((req.recoverCompleted || req.explicitNativeS3Resume) && req.uploadId && req.fileId) {
    const snapshot = isStagedSessionId(candidateId) ? await stagedDone(env, candidateId) :
      await env.img_url.get(`upload-done:${candidateId}`, { type: 'json' });
    const telegramOutcome = req.storageMode === 'telegram'
      ? await readTelegramUploadOutcome(env, candidateId)
      : null;
    const r2Outcome = req.storageMode === 'r2' && !fenced ? await readR2Completion(env, candidateId) : r2State;
    const completed = r2Outcome || snapshot || (telegramOutcome?.phase === 'done' ? telegramOutcome : null);
    if (completed?.ownerId === ownerId && completed.fileId === req.fileId &&
        completed.storageMode === req.storageMode && completed.folderPath === (req.folderPath || '') &&
        (completed.requestedFileName ?? completed.body?.fileName) === req.fileName && Number(completed.body.fileSize) === req.fileSize &&
        completed.body.src && (completed.phase === 'done' || Date.now() < Number(completed.expiresAt))) {
      if (!isSampledUpload(req.fileId)) {
        return jsonResponse({ success: true, completed: true, result: completed.body });
      }
      if (isChunkSha256(completed.completionSha256) && Number.isInteger(completed.chunkSize) && completed.chunkSize > 0) {
        if (isStagedSessionId(candidateId) && completed.originalShare &&
            !await matchesStagedShare(completed.originalShare, req.requestedShareOptions)) {
          return jsonResponse({ error: '分享设置与原上传任务不一致。', code: 'UPLOAD_CONTRACT_CHANGED', retryable: false }, 409);
        }
        if (req.occupiedSlugOwner && completed.body.src !== `/file/${req.occupiedSlugOwner}` &&
            completed.requestedShareSlug !== req.requestedSlug) return null;
        if (req.explicitNativeS3Resume) {
          const pending = await nativeS3SharePending(env, completed.body.shareSlug, completed.body.src.slice('/file/'.length));
          if (pending) return pending;
        }
        return jsonResponse({
          success: true, completed: true, result: completed.body,
          completionSha256: completed.completionSha256, chunkSize: completed.chunkSize,
        });
      }
    }
  }

  let taskData;
  try {
    taskData = await readUploadTask(env, candidateId);
  } catch (err) {
    if (isStagedSessionId(candidateId) || req.storageMode === 'telegram' || req.storageMode === 's3' || req.recoverCompleted) throw err;
    console.error('read upload task for resume failed:', err);
    return null;
  }

  if (taskData?.uploadProtocol !== 2 || taskData.status === 'completed') {
    if (req.storageMode === 's3' && isS3NativeId(candidateId)) return unconfirmedS3Resume();
    // 映射指向的任务已不存在/已完成：顺手清掉，避免下次再查一次空
    if (req.fileId && !req.resumeOnly) {
      await deleteResumeMap(env, ownerId, req.fileId, candidateId);
    }
    return null;
  }

  // ---- 归属校验 ----
  if (!taskData.ownerId || taskData.ownerId !== ownerId) {
    return null;
  }

  if ((isSampledUpload(taskData.fileId) || isSampledUpload(req.fileId)) && taskData.fileId !== req.fileId) {
    return null;
  }

  // ---- 参数一致性校验 ----
  if (isTelegramUpload(taskData)) {
    if ((taskData.remoteSourceId || null) !== req.remoteSourceId) return null;
    if (taskData.fileId && req.fileId && taskData.fileId !== req.fileId) return null;
    const outcome = await readTelegramUploadOutcome(env, candidateId);
    if (outcome && outcome.phase !== 'finalizing') return null;
  }
  if (req.recoverCompleted && taskData.fileId && taskData.fileId !== req.fileId) return null;
  if (Number(taskData.fileSize) !== req.fileSize) return null;
  if (taskData.fileName !== req.fileName) return null;
  if (taskData.storageMode !== req.storageMode) return null;
  if (isStagedSessionId(candidateId) && !await matchesStagedShare(taskData, req.requestedShareOptions)) {
    // Never silently resume a public task in response to a newly protected upload.
    return jsonResponse({ error: '分享设置与原上传任务不一致。请恢复原设置，或明确开始一个新任务。', code: 'UPLOAD_CONTRACT_CHANGED', retryable: false }, 409);
  }
  const matchingStagedAlias = req.explicitStagedResume && taskData.shareOptions?.slug === req.requestedSlug;
  if (req.occupiedSlugOwner && !matchingStagedAlias && (!req.explicitNativeS3Resume || !isS3NativeTask(taskData) ||
      (req.occupiedSlugOwner !== `s3:${taskData.s3Multipart?.key}` && taskData.shareOptions?.slug !== req.requestedSlug))) {
    return null;
  }
  // This is the authenticated existing contract, not a new slug reservation.
  // Complete will use the current persisted share settings, which can already
  // have been repaired by the owner even if the form still has the old alias.
  if (!isSampledUpload(taskData.fileId)) {
    if (Number(taskData.totalChunks) !== req.totalChunks) return null;
    if (req.chunkSize && Number(taskData.chunkSize || 0) !== req.chunkSize) return null;
  }
  if ((taskData.folderPath || '') !== (req.folderPath || '')) return null;

  const hasDeadline = Number.isInteger(taskData.expiresAt);
  if (isChunkTaskExpired(taskData) ||
      (!hasDeadline && Date.now() - taskData.createdAt > LEGACY_TASK_WINDOW_MS)) {
    return null;
  }

  if (taskData.stagedPhase === 'writing') return pendingStagedResponse();
  const newFileId = req.fileId && taskData.fileId !== req.fileId;
  if (newFileId) taskData.fileId = req.fileId;
  if (!hasDeadline || newFileId) {
    await env.img_url
      .put(isS3NativeTask(taskData) ? s3NativeTaskKey(candidateId) : `upload:${candidateId}`,
        JSON.stringify(taskData), chunkTaskExpiration(taskData))
      .catch((err) => console.error('refresh task record failed:', err));
  }
  if (req.fileId && (!hasDeadline || newFileId || req.uploadId)) {
    await writeResumeMap(env, ownerId, req.fileId, candidateId, taskData).catch(
      (err) => console.error('refresh resume-map failed:', err)
    );
  }

  // ---- 查询服务端真实进度（R2 原生 / Telegram 虚拟分片一次查出 parts 并派生下标） ----
  const isPartTracked =
    isS3NativeTask(taskData) || (taskData.storageMode === 'r2' && Boolean(taskData.r2Multipart?.uploadId)) ||
    (taskData.storageMode === 'telegram' && taskData.chunkBackend === 'telegram');
  const parts = isPartTracked
    ? await readResumeParts(env, candidateId, taskData)
    : [];
  const partChecksums = isSampledUpload(taskData.fileId)
    ? (confirmedStagedChecksums(taskData) || await readResumePartChecksums(env, candidateId, isPartTracked, parts))
    : undefined;
  const uploadedChunks = isPartTracked
    ? parts.map((p) => p.partNumber - 1)
    : partChecksums
      ? Object.keys(partChecksums).map(Number)
      : await listUploadedChunkIndices(env, candidateId, taskData);

  console.log(
    `Resume chunked upload: uploadId=${candidateId}, ` +
      `chunks=${uploadedChunks.length}/${taskData.totalChunks}, parts=${parts.length}`
  );

  return jsonResponse({
    success: true,
    uploadId: candidateId,
    chunkSize: taskData.chunkSize,
    totalChunks: taskData.totalChunks,
    chunkBackend: taskData.chunkBackend,
    r2Multipart: !!taskData.r2Multipart,
    ...(taskData.r2Multipart && !taskData.remoteSourceId && r2AdaptiveUploadEnabled(env) ? { r2AdaptiveMultipart: true } : {}),
    telegramChunked: taskData.chunkBackend === 'telegram',
    ...(taskData.chunkBackend === 'telegram' && !taskData.remoteSourceId && taskData.totalChunks > 1 ? { telegramPipeline: true } : {}),
    resumed: true,
    uploadedChunks,
    partChecksums,
    parts,
    // 与 GET 端点 / safeTask 保持同样的字段名：
    // 前端 extractDoneChunks 会嗅探 uploadedParts，extractDoneParts 嗅探 parts，
    // 两个名字都给，避免任一侧嗅探失败退化成全量重传。
    uploadedParts: parts,
    fileName: taskData.fileName,
    fileSize: taskData.fileSize,
    storageMode: taskData.storageMode,
    folderPath: taskData.folderPath || '',
  });
}

function r2AdaptiveUploadEnabled(env) {
  return String(env.R2_ADAPTIVE_UPLOAD ?? '').trim().toLowerCase() === 'true';
}

function generateUploadId() {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getFileExtension(fileName) {
  const ext = String(fileName || '').split('.').pop()?.toLowerCase();
  if (!ext || ext === String(fileName || '').toLowerCase()) return 'bin';
  return ext.replace(/[^a-z0-9]/g, '') || 'bin';
}

function validateChunkUpload(storageMode, fileSize, env) {
  // 全局硬上限：R2 原生 multipart 上限
  if (fileSize > MAX_FILE_SIZE_R2) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: `文件大小超过限制 (最大 ${MAX_FILE_SIZE_R2 / 1024 / 1024}MB)`,
    };
  }

  // Telegram 虚拟分片上限（18MB/片直传频道，支持最高 2GB）
  if (storageMode === 'telegram' && fileSize > CAP.telegram.multipartMaxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'TELEGRAM_FILE_TOO_LARGE',
      message: `Telegram 虚拟分片模式单文件上限为 ${Math.round(CAP.telegram.multipartMaxBytes / (1024 * 1024 * 1024))}GB；更大的文件请切换到 R2。`,
    };
  }

  // Discord 限制
  if (storageMode === 'discord' && fileSize > CAP.discord.multipartMaxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'DISCORD_FILE_TOO_LARGE',
      message: 'Discord 默认上传上限按 25MB 处理；更大的文件请使用 R2/S3/WebDAV/GitHub。',
    };
  }

  // HuggingFace 普通上传限制
  if (storageMode === 'huggingface' && fileSize > CAP.huggingface.multipartMaxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'HUGGINGFACE_FILE_TOO_LARGE',
      message:
        'HuggingFace 普通上传链路建议控制在 35MB 以内；更大的文件请使用 LFS 或其他对象存储。',
    };
  }

  // Reject before accepting parts, not after assembly at the final provider write.
  if (storageMode === 'github') {
    const githubLimit = getGitHubWebUploadLimit(env);
    if (fileSize > githubLimit) {
      return {
        ok: false,
        status: 413,
        code: 'GITHUB_FILE_TOO_LARGE',
        message:
          `GitHub 当前存储模式上限 ${githubLimit / 1024 / 1024}MB，` +
          `请使用 R2 或其他支持原生分片的存储。`,
      };
    }
  }

  // Absolute S3 envelope before looking up a resume task. New ineligible
  // tasks get the smaller staging budget after existing-task recovery.
  if (storageMode === 's3' && fileSize > CAP.s3.multipartMaxBytes) {
    return { ok: false, status: 413, code: 'S3_FILE_TOO_LARGE',
      message: `S3 原生分片上限为 ${CAP.s3.multipartMaxBytes / (1024 * 1024)} MiB。` };
  }
  if (
    storageMode === 'webdav' &&
    fileSize > CAP.webdav.multipartMaxBytes
  ) {
    return {
      ok: false,
      status: 413,
      code: 'IN_MEMORY_ASSEMBLY_LIMIT_EXCEEDED',
      message:
        `该存储走内存拼装，上限 ${CAP.webdav.multipartMaxBytes / 1024 / 1024}MB，请使用 R2。`,
    };
  }

  // R2 原生模式允许到 MAX_FILE_SIZE_R2，已在全局检查中覆盖。
  return { ok: true };
}

/**
 * 动态列出已上传分片索引（GET 断点续传查询）。
 *
 * 键名约定统一收敛到 utils/chunk-state.js：
 * - KV 暂存后端：      chunk:<uploadId>:<chunkIndex>
 * - R2 暂存后端：      chunk-upload/<uploadId>/<chunkIndex>
 * - R2 原生 multipart：part-state:<uploadId>:<chunkIndex>
 *
 * ⚠️ 历史 bug：本函数原按 `chunk-state:${uploadId}:` 前缀 list，
 *    而 chunk.js 写入的是 `chunk:${uploadId}:${chunkIndex}` —— 前缀对不上，
 *    服务端查询永远返回空数组，断点续传因此实质失效。现已统一。
 *
 * list 失败不抛错，返回 []，允许前端重新上传。
 */
async function listUploadedChunks(env, uploadId, taskData) {
  return await listUploadedChunkIndices(env, uploadId, taskData);
}

// ============================================
// 待处理 Multipart 惰性清理
// ============================================

/**
 * 惰性清理：abort 超过各自保留期限的待处理 multipart。
 *
 * 重要设计：
 * - 不依赖 `upload:${uploadId}` 任务 KV 是否存在（可能已过期），
 *   只依赖 user-multiparts 条目中的 r2Multipart 信息。
 * - abort 失败时保留条目以便下次重试。
 * - abort 成功时删除对应任务 KV（幂等）。索引由常规写入限长并按 TTL 到期。
 *
 * 该函数是"用户仍活跃"场景下的兜底；"用户再也不回来"的场景
 * 由 R2 默认的未完成 multipart 清理机制兜底。
 */
async function cleanupStaleMultiparts(env, ownerId) {
  if (!env.R2_BUCKET) return;

  const key = `user-multiparts:${ownerId}`;
  let pending;
  try {
    pending = await env.img_url.get(key, { type: 'json' });
  } catch {
    return;
  }
  if (!Array.isArray(pending) || pending.length === 0) return;

  const now = Date.now();
  const expiredEntries = pending.filter((entry) => {
    if (!entry?.key || !entry.r2UploadId) return false;
    const deadline = Number.isInteger(entry.expiresAt)
      ? entry.expiresAt * 1000
      : (entry.createdAt || 0) + LEGACY_TASK_WINDOW_MS;
    return now >= deadline;
  });

  // Do not rewrite the owner index from a background snapshot: another init
  // may have just added an upload. Normal init/cancel/complete bound this list.
  await Promise.all(expiredEntries.map(async (entry) => {
    let release;
    try {
      let task;
      if (entry.uploadId) {
        release = await acquireR2FinalizationGuard(env, entry.uploadId);
        if (!release) return;
        task = await readUploadTask(env, entry.uploadId);
      }
      if (task && (task.ownerId !== ownerId || task.r2Multipart?.key !== entry.key ||
          task.r2Multipart.uploadId !== entry.r2UploadId || Number(task.expiresAt) * 1000 > now)) return;
      const { retained } = await abortUnmergedR2(env.R2_BUCKET, entry.key, entry.r2UploadId,
        task?.completionPhase === 'object_ready');
      if (retained) return;
      if (entry.uploadId) {
        await Promise.allSettled([
          env.img_url.delete(`upload:${entry.uploadId}`),
          deletePartStates(env, entry.uploadId, Number(entry.totalChunks || 0)),
        ]);
      }
    } catch (err) {
      console.warn('Could not confirm cleanup of an expired R2 multipart:', err?.message || err);
    } finally {
      if (release) await release();
    }
  }));
}

// ============================================
// 单用户配额（软限制）
// ============================================

async function checkUserRateLimits(env, ownerId) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const dailyKey = `user-daily:${ownerId}:${today}`;

  const [rawDaily, rawRecent] = await Promise.all([
    env.img_url.get(dailyKey).catch(() => null),
    env.img_url.get(`user-recent:${ownerId}`, { type: 'json' }).catch(() => null),
  ]);

  const dailyCount = parseInt(rawDaily || '0', 10) || 0;
  if (dailyCount >= MAX_DAILY_TASKS_PER_USER) {
    return {
      ok: false,
      status: 429,
      code: 'DAILY_LIMIT_EXCEEDED',
      message: `每日上传任务数已达上限 (${MAX_DAILY_TASKS_PER_USER})，请明日再试。`,
    };
  }

  const recentEntries = Array.isArray(rawRecent) ? rawRecent : [];
  const candidates = [];
  for (const entry of recentEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const ts = Number(entry.ts);
    const id = String(entry.uploadId || '');
    if (!Number.isFinite(ts) || now - ts > LEGACY_TASK_WINDOW_MS || !id) continue;
    candidates.push({ ts, uploadId: id });
  }

  // 并行校验近期任务存活状态，消除串行 KV get 延迟
  const activeFlags = await Promise.all(
    candidates.map((c) => readUploadTask(env, c.uploadId))
  );
  const activeRecent = candidates.filter((_, idx) => activeFlags[idx]?.uploadProtocol === 2 && !isChunkTaskExpired(activeFlags[idx]));

  if (activeRecent.length >= MAX_CONCURRENT_TASKS_PER_USER) {
    return {
      ok: false,
      status: 429,
      code: 'CONCURRENT_LIMIT_EXCEEDED',
      message:
        `并发上传任务数已达上限 (${MAX_CONCURRENT_TASKS_PER_USER})，` +
        `请等待其他任务完成或过期后再试。`,
    };
  }

  return { ok: true, dailyKey, dailyCount, activeRecent };
}

/**
 * 记录本次 init：更新 user-recent 与 user-daily 计数。
 */
async function recordUserInit(env, ownerId, uploadId, rateInfo) {
  const now = Date.now();
  const { dailyKey, dailyCount, activeRecent } = rateInfo || {};

  const updatedRecent = [
    ...(Array.isArray(activeRecent) ? activeRecent : []),
    { ts: now, uploadId },
  ];

  await env.img_url.put(
    `user-recent:${ownerId}`,
    JSON.stringify(updatedRecent),
    { expirationTtl: USER_STATE_TTL }
  );

  if (dailyKey) {
    await env.img_url.put(dailyKey, String((dailyCount || 0) + 1), {
      expirationTtl: USER_STATE_TTL,
    });
  }
}

/**
 * 把新创建的 multipart 记录到 user-multiparts:<ownerId>。
 *
 * - 列表硬上限 MAX_PENDING_PER_USER，超过丢弃最旧条目
 * - 过期条目由 cleanupStaleMultiparts 处理
 */
async function addPendingMultipart(env, ownerId, entry) {
  const key = `user-multiparts:${ownerId}`;
  let list = [];
  try {
    const raw = await env.img_url.get(key, { type: 'json' });
    if (Array.isArray(raw)) list = raw;
  } catch {
    list = [];
  }

  list.push(entry);

  // 硬上限，防列表膨胀（KV 单值 25MB 限制）
  if (list.length > MAX_PENDING_PER_USER) {
    list = list.slice(-MAX_PENDING_PER_USER);
  }

  await env.img_url.put(key, JSON.stringify(list), {
    expirationTtl: USER_STATE_TTL,
  });
}
