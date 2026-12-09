import { abortNativeS3, isS3NativeId, isS3NativeTask, s3NativeTaskKey } from '../../utils/s3-native-upload.js';
import { readUploadTask, releaseUploadPermit } from '../../utils/telegram-permit.js';
/**
 * Abort a chunked upload task and release R2 multipart space.
 * POST /api/chunked-upload/abort
 *
 * ================================================================
 * 修复 A（前端“取消”/“从头重传”触发的服务端清理）
 * ================================================================
 * 背景：旧实现里用户主动取消上传时，前端只会 abort 本地 XHR，
 * 服务端的 R2 multipart upload（及其已上传的 part）永远不会被
 * abort，成为孤儿，一直占用 R2 空间，直到 90 分钟后惰性清理或
 * R2 生命周期兜底。
 *
 * 本端点接收前端传来的 uploadId，立即：
 *   1) abort R2 multipart —— 真正释放已上传分片占用的 R2 空间
 *   2) 删除任务 KV（upload:<uploadId>）
 *   3) 从 user-multiparts:<ownerId> 列表移除该条目
 *   4) 清掉 resume-map:<ownerId>:<fileId>，避免孤儿任务被断点续传误命中
 *
 * 归属校验：只允许 abort 自己 ownerId 下的任务，禁止越权。
 * 幂等：uploadId 不存在 / R2 已 complete 或已 abort 都安全返回 ok。
 * ================================================================
 */

import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  deletePartStates,
  deleteResumeMap,
  resumeMapKey,
} from '../../utils/chunk-state.js';

import {
  acquireTelegramUploadGuard,
  cleanCanceledTelegramUpload,
  findCommittedTelegramUpload,
  isTelegramUpload,
  readTelegramUploadJournal,
  readTelegramUploadOutcome,
  trackTelegramUpload,
  writeTelegramUploadOutcome,
} from '../../utils/telegram-upload-state.js';

// 与 init.js 保持一致（私有辅助函数，未导出，这里自包含复制）
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function normalizeUploadId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[a-f0-9]{16,64}$/i.test(trimmed) ? trimmed : null;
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

// user-multiparts 列表 TTL，与 init.js 的 USER_STATE_TTL 对齐（2 天）
const USER_STATE_TTL = 86400 * 2;

export const onRequestPost = observeUploadRequest('abort', handleUploadRequest);

async function handleUploadRequest(context) {
  const { request, env } = context;

  // ============================================
  // 1. 强制鉴权
  // ============================================
  const auth = await checkAuthentication(context);
  if (!auth || !auth.authenticated) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  const ownerId = getOwnerId(auth);
  if (!ownerId) {
    return jsonResponse({ error: '无法识别用户身份，拒绝取消上传任务' }, 401);
  }

  // ============================================
  // 2. 解析 body
  // ============================================
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const uploadId = normalizeUploadId(body?.uploadId);
  if (!uploadId) {
    return jsonResponse({ error: 'uploadId 缺失或格式错误' }, 400);
  }

  // ============================================
  // 3. 并行读取任务 KV 与 user-multiparts 列表（省掉重复读）
  // ============================================
  const [taskData, pending] = await Promise.all([
    readUploadTask(env, uploadId).catch((err) => {
      if (isS3NativeId(uploadId)) return undefined;
      console.error('read upload task failed:', err);
      return null;
    }),
    env.img_url.get(`user-multiparts:${ownerId}`, { type: 'json' }).catch(() => null),
  ]);

  if (taskData && taskData.ownerId && taskData.ownerId !== ownerId) {
    return jsonResponse({ error: '无权操作该上传任务' }, 403);
  }

  if (taskData && taskData.uploadProtocol !== 2) return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);

  if (isS3NativeId(uploadId)) {
    try {
      if (taskData === undefined) throw new Error('S3 task read unavailable');
      if (!taskData) {
        const done = await env.img_url.get(`upload-done:${uploadId}`, { type: 'json' });
        if (done && done.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
        return jsonResponse({ ok: true, alreadyCompleted: Boolean(done), cleanupPending: false });
      }
      if (!isS3NativeTask(taskData) || taskData.ownerId !== ownerId) {
        return jsonResponse({ error: '无权操作该上传任务' }, 403);
      }
      const { alreadyCompleted } = await abortNativeS3(env, taskData);
      if (!alreadyCompleted) {
        await env.img_url.delete(s3NativeTaskKey(uploadId));
        await Promise.allSettled([
          deletePartStates(env, uploadId, taskData.totalChunks),
          deleteResumeMap(env, ownerId, taskData.fileId, uploadId),
        ]);
      }
      return jsonResponse({ ok: true, alreadyCompleted, cleanupPending: false });
    } catch {
      return jsonResponse({ error: '暂时无法确认取消 S3 上传，请重试', code: 'S3_ABORT_RETRY', retryable: true }, 503);
    }
  }

  if (!taskData || isTelegramUpload(taskData)) {
    try {
      const journal = await readTelegramUploadJournal(env, uploadId);
      if (journal && journal.ownerId !== ownerId) {
        return jsonResponse({ error: '无权操作该上传任务' }, 403);
      }
      if (journal || isTelegramUpload(taskData)) {
        return await abortTelegramTask(env, uploadId, ownerId, taskData, journal);
      }
      const outcome = await readTelegramUploadOutcome(env, uploadId);
      if (outcome && outcome.ownerId !== ownerId) {
        return jsonResponse({ error: '无权操作该上传任务' }, 403);
      }
      if (outcome) {
        return jsonResponse({
          ok: true,
          alreadyCompleted: outcome.phase === 'done',
          cleanupPending: false,
        });
      }
    } catch (err) {
      console.warn('Telegram upload cancellation could not be recorded:', err?.message || err);
      return jsonResponse({ error: '暂时无法取消上传，请重试', retryable: true }, 503);
    }
  }

  // ============================================
  // 4. abort R2 multipart —— 按 key+r2UploadId 去重，避免重复调用
  // ============================================
  const seenCandidates = new Set();
  const r2Candidates = [];
  const pushCandidate = (key, r2UploadId) => {
    if (!key || !r2UploadId || !env.R2_BUCKET) return;
    const sig = `${key}::${r2UploadId}`;
    if (seenCandidates.has(sig)) return;
    seenCandidates.add(sig);
    r2Candidates.push({ key, r2UploadId });
  };

  if (taskData?.r2Multipart?.key && taskData?.r2Multipart?.uploadId) {
    pushCandidate(taskData.r2Multipart.key, taskData.r2Multipart.uploadId);
  }
  let matchedPendingTotalChunks = 0;
  if (Array.isArray(pending)) {
    for (const entry of pending) {
      if (entry?.uploadId === uploadId) {
        pushCandidate(entry.key, entry.r2UploadId);
        if (Number(entry.totalChunks) > matchedPendingTotalChunks) {
          matchedPendingTotalChunks = Number(entry.totalChunks);
        }
      }
    }
  }

  let abortedR2 = false;
  if (r2Candidates.length > 0) {
    const abortResults = await Promise.allSettled(
      r2Candidates.map(async (c) => {
        const mp = env.R2_BUCKET.resumeMultipartUpload(c.key, c.r2UploadId);
        await mp.abort();
        console.log(`Aborted R2 multipart: key=${c.key}, r2UploadId=${c.r2UploadId}`);
        return true;
      })
    );
    abortedR2 = abortResults.some((r) => r.status === 'fulfilled' && r.value === true);
    abortResults.forEach((r, idx) => {
      if (r.status === 'rejected') {
        console.warn(
          `abort R2 multipart failed (${r2Candidates[idx].r2UploadId}):`,
          r.reason?.message || r.reason
        );
      }
    });
  }

  // ============================================
  // 5. 并行清理 KV / D1 痕迹（含 upload_parts / part-state，防止孤儿状态泄漏）
  // ============================================
  if (!taskData && !r2Candidates.length) {
    return jsonResponse({ ok: true, abortedR2: false, deletedTelegramChunks: 0, message: '任务已结束或不存在' });
  }
  const totalChunks = Number(taskData?.totalChunks || matchedPendingTotalChunks || 0);
  const cleanupJobs = [
    env.img_url.delete(`upload:${uploadId}`).catch(() => {}),
    deletePartStates(env, uploadId, totalChunks).catch((err) => {
      console.warn('deletePartStates on abort failed:', err?.message || err);
    }),
  ];

  if (Array.isArray(pending)) {
    const next = pending.filter((e) => e?.uploadId !== uploadId);
    if (next.length !== pending.length) {
      cleanupJobs.push(
        env.img_url.put(`user-multiparts:${ownerId}`, JSON.stringify(next), {
          expirationTtl: USER_STATE_TTL,
        }).catch(() => {})
      );
    }
  }

  if (taskData?.fileId) {
    cleanupJobs.push(env.img_url.delete(resumeMapKey(ownerId, taskData.fileId)).catch(() => {}));
  }

  await Promise.allSettled(cleanupJobs);

  return jsonResponse({
    ok: true,
    abortedR2,
    deletedTelegramChunks: 0,
    message: abortedR2
      ? '已取消上传并释放 R2 空间'
      : '任务已清理（R2 分片可能已不存在或已过期）',
  });
}


async function abortTelegramTask(env, uploadId, ownerId, task, journal) {
  const release = await acquireTelegramUploadGuard(env, uploadId);
  if (!release) {
    return jsonResponse({ error: '任务正在处理，请重试取消', code: 'TG_TASK_BUSY', retryable: true }, 503);
  }
  try {
    const outcome = await readTelegramUploadOutcome(env, uploadId);
    if (outcome?.phase === 'done' || await findCommittedTelegramUpload(env, uploadId, (journal || task).fileName)) {
      return jsonResponse({
        ok: true, alreadyCompleted: true, cleanupPending: false, deletedTelegramChunks: 0,
        message: '上传已经完成',
      });
    }

    if (outcome?.phase === 'finalizing') {
      return jsonResponse({ code: 'TG_FINALIZING', error: '清单正在提交，请重试完成上传' }, 409);
    }
    const cleanupJournal = journal || await trackTelegramUpload(env, uploadId, task);
    if (!outcome) {
      await writeTelegramUploadOutcome(env, uploadId, { phase: 'canceled', ownerId });
    }
    await Promise.allSettled([
      env.img_url.delete(`upload:${uploadId}`),
      deleteResumeMap(env, ownerId, cleanupJournal.fileId, uploadId),
      ...(env.DB?.prepare ? [releaseUploadPermit(env.DB, uploadId).run()] : []),
    ]);

    let cleanup = { cleanupPending: true, deletedTelegramChunks: 0 };
    try {
      cleanup = await cleanCanceledTelegramUpload(env, uploadId, cleanupJournal, {
        // Give cancellation and any earlier commit time to become visible across KV locations.
        deferInitialDeletion: !env.DB?.prepare,
      });
    } catch (err) {
      console.warn('Telegram fragment cleanup pending:', err?.message || err);
    }
    return jsonResponse({
      ok: true, abortedR2: false, ...cleanup,
      message: cleanup.cleanupPending ? '已取消上传，Telegram 分片等待清理' : '已取消上传并清理 Telegram 分片',
    });
  } finally {
    await release();
  }
}
