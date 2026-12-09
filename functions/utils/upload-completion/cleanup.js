import { chunkDataKey, chunkObjectKey, deletePartStates, deleteResumeMap } from '../chunk-state.js';
import { forgetTelegramUploadParts } from '../telegram-upload-state.js';

// 用户状态 KV TTL（与 init.js 保持一致）
const USER_STATE_TTL = 86400 * 2;

export async function cleanupCommittedTelegramTask(context, uploadId, task) {
  const { env } = context;
  const cleanup = Promise.allSettled([
    env.img_url.delete(`upload:${uploadId}`),
    deleteResumeMap(env, task.ownerId, task.fileId, uploadId),
    forgetTelegramUploadParts(env, uploadId, task.totalChunks),
  ]);
  if (typeof context.waitUntil === 'function') context.waitUntil(cleanup);
  else await cleanup;
}

export async function cleanupUploadTask(uploadId, totalChunks, chunkBackend, env) {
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
 * 从 user-multiparts:<ownerId> 移除该任务的待处理 multipart 记录。
 */
export async function removePendingMultipart(env, ownerId, uploadId) {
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

export async function cleanupPublishedTask(context, { uploadId, ownerId, taskData, totalChunks }, staging, { d1Staged = false } = {}) {
  const { env } = context;
  // D1 staged parts live in the session contract, not the legacy part table,
  // resume map or the native R2 owner list.
  const cleanupJobs = d1Staged ? [] : [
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
  if (staging?.chunkBackend) {
    cleanupJobs.push(
      cleanupUploadTask(uploadId, totalChunks, staging.chunkBackend, env).catch(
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
}
