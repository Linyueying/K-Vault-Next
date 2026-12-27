// @ts-check
import { cancelStagedSession, isStagedSessionId, sessionError } from '../../utils/staged-upload-session.js';
import { getOwnerId, normalizeUploadId, readUploadTask, isTelegramSessionId } from '../../utils/upload-task.js';
import { abortNativeS3, isS3NativeId, isS3NativeTask, s3NativeTaskKey } from '../../utils/s3-native-upload.js';
import { pendingTelegramSendResponse, releaseUploadPermit } from '../../utils/telegram-permit.js';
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
 * 幂等：已登记则返回 alreadyCompleted；存储结果不明时不可清理恢复凭据。
 * ================================================================
 */

import { abortUnmergedR2, acquireR2FinalizationGuard, findR2Publication, isFencedR2Id, isR2PublicationClaim,
  matchesR2TaskObject, reconcileR2Publication } from '../../utils/r2-publication.js';
import { observeUploadRequest } from '../../utils/upload-metrics.js';
import { checkAuthentication } from '../../utils/auth.js';
import {
  deletePartStates,
  readR2Completion,
  deleteResumeMap,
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
/** @param {unknown} body @param {number} [status] @returns {Response} */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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
  if (isFencedR2Id(uploadId) && !env.R2_BUCKET?.get) return unknownR2Abort();
  if (!uploadId) {
    return jsonResponse({ error: 'uploadId 缺失或格式错误' }, 400);
  }

  // ============================================
  // 3. 并行读取任务 KV 与 user-multiparts 列表（省掉重复读）
  // ============================================
  const [taskData, pending] = await Promise.all([
    readUploadTask(env, uploadId).catch((err) => {
      console.error('read upload task failed:', err);
      return undefined;
    }),
    env.img_url.get(`user-multiparts:${ownerId}`, { type: 'json' }).catch(() => null),
  ]);

  if (taskData === undefined) return jsonResponse({ error: '无法确认任务状态，请重试取消', retryable: true }, 503);
  if (taskData && taskData.ownerId !== ownerId) {
    return jsonResponse({ error: '无权操作该上传任务' }, 403);
  }

  if (taskData && taskData.uploadProtocol !== 2) return jsonResponse({ code: 'UPLOAD_EXPIRED' }, 404);

  if (isStagedSessionId(uploadId)) {
    // A single UPDATE decides whether cancellation can win against a physical write.
    let phase;
    try { phase = await cancelStagedSession(env, uploadId, ownerId); }
    catch (error) { return sessionError(error); }
    if (phase === 'forbidden') return jsonResponse({ error: '无权操作该上传任务' }, 403);
    if (phase === 'writing' || phase === 'stored') return jsonResponse({
      error: '目标写入已开始，请保留原任务并核对。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    }, 409);
    if (phase === 'done') return jsonResponse({ ok: true, alreadyCompleted: true });
    if (phase === 'missing') return jsonResponse({ error: '会话已过期，无法确认取消结果。', code: 'UPLOAD_RESULT_UNKNOWN', retryable: false }, 409);
    // This cohort stages raw parts under bounded KV TTLs. No published object
    // is deleted here; a late in-flight chunk, if any, expires naturally.
    return jsonResponse({ ok: true, canceled: true, alreadyCompleted: false });
  }

  if (isS3NativeId(uploadId)) {
    try {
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

  if (!taskData && env.R2_BUCKET && !isTelegramSessionId(uploadId)) {
    try {
      const receipt = await readR2Completion(env, uploadId);
      if (receipt && receipt.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
      if (receipt?.phase === 'done') return jsonResponse({ ok: true, alreadyCompleted: true, cleanupPending: false });
      if (isR2PublicationClaim(receipt)) {
        const result = await reconcileR2Publication(env, uploadId, receipt);
        return result.response || jsonResponse({ ok: true, alreadyCompleted: true, cleanupPending: false });
      }
    } catch {
      return unknownR2Abort();
    }
  }
  if (!taskData || isTelegramUpload(taskData)) {
    try {
      if (!taskData && isTelegramSessionId(uploadId)) {
        const pendingSend = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
        if (pendingSend) return pendingSend;
      }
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

  const listed = Array.isArray(pending) ? pending.filter(e => e?.uploadId === uploadId) : [];
  if (taskData?.storageMode === 'r2' || taskData?.r2Multipart || listed.some(e => e.r2UploadId)) {
    let release;
    try {
      release = await acquireR2FinalizationGuard(env, uploadId);
      if (!release) return unknownR2Abort();
      const receipt = await readR2Completion(env, uploadId);
      if (receipt && receipt.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
      if (receipt?.phase === 'done') return jsonResponse({ ok: true, alreadyCompleted: true, cleanupPending: false });
      if (isR2PublicationClaim(receipt)) {
        const result = await reconcileR2Publication(env, uploadId, receipt);
        return result.response || jsonResponse({ ok: true, alreadyCompleted: true, cleanupPending: false });
      }
      const current = await readUploadTask(env, uploadId);
      if (current && current.ownerId !== ownerId) return jsonResponse({ error: '无权操作该上传任务' }, 403);
      const task = current || taskData;
      const candidates = new Map();
      for (const entry of listed) {
        if (entry.key && entry.r2UploadId) candidates.set(entry.key + ':' + entry.r2UploadId, [entry.key, entry.r2UploadId]);
      }
      if (task?.r2Multipart?.key && task.r2Multipart.uploadId) {
        const { key, uploadId: id } = task.r2Multipart;
        candidates.set(key + ':' + id, [key, id]);
      }
      // Conflicting locators are not permission to delete multiple uploads.
      if (candidates.size !== 1 || !env.R2_BUCKET) return unknownR2Abort();
      const [[key, id]] = candidates.values();
      const result = await abortUnmergedR2(env.R2_BUCKET, key, id, task?.completionPhase === 'object_ready');
      if (result.retained) {
        if (task?.r2Multipart?.key === key && matchesR2TaskObject(result.object, task)) {
          const found = await findR2Publication(env, task, task.completionSha256);
          if (found.metadata) return jsonResponse({ ok: true, alreadyCompleted: true, cleanupPending: false });
        }
        return jsonResponse({ error: '对象可能已合并；请保留当前任务并重试完成，不要从头上传。', code: 'R2_FINALIZATION_PENDING', retryable: false }, 409);
      }
      await cleanAbortedTask(env, ownerId, uploadId, task, pending, Math.max(0, ...listed.map(e => Number(e.totalChunks) || 0)));
      return jsonResponse({ ok: true, abortedR2: true, cleanupPending: false, deletedTelegramChunks: 0 });
    } catch {
      return unknownR2Abort();
    } finally {
      if (release) await release();
    }
  }
  if (taskData) await cleanAbortedTask(env, ownerId, uploadId, taskData, pending);
  return jsonResponse({ ok: true, abortedR2: false, deletedTelegramChunks: 0 });
}

function unknownR2Abort() {
  return jsonResponse({ error: '暂时无法确认 R2 取消结果，已保留恢复状态', code: 'R2_ABORT_RETRY', retryable: true }, 503);
}

async function cleanAbortedTask(env, ownerId, uploadId, taskData, pending, listedTotal = 0) {
  const totalChunks = Number(taskData?.totalChunks || listedTotal);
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
    cleanupJobs.push(deleteResumeMap(env, ownerId, taskData.fileId, uploadId));
  }

  await Promise.allSettled(cleanupJobs);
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

    if (isTelegramSessionId(uploadId)) {
      const pendingSend = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
      if (pendingSend) return pendingSend; // Do not evict our only evidence or claim an unknown message was deleted.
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
