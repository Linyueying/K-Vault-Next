// @ts-check

import { chunkDataKey, chunkObjectKey, deletePartStates, deleteResumeMap } from '../chunk-state.js';
import { forgetTelegramUploadParts } from '../telegram-upload-state.js';

/**
 * KV operations used here and by delegated part/resume cleanup. The default
 * get form reads the text resume ID; JSON reads are narrowed by each caller.
 * @typedef {object} CompletionCleanupKv
 * @property {(key: string, options?: {type: 'json'}) => Promise<unknown>} get
 * @property {(key: string, value: string, options: {expirationTtl: number}) => Promise<unknown>} put
 * @property {(key: string) => Promise<unknown>} delete
 * @property {(options: {prefix: string, cursor?: string, limit?: number}) => Promise<{keys: {name: string}[], list_complete: boolean, cursor?: string}>} [list] Legacy scans are skipped when listing is unavailable.
 */

/**
 * D1 is passed through to the existing schema/part helpers. Telegram session
 * IDs require a working D1 binding; legacy KV tasks do not.
 */
/** @typedef {{img_url: CompletionCleanupKv, R2_BUCKET?: {delete: (key: string) => Promise<unknown>}, DB?: unknown}} CompletionCleanupBindings */
/** @typedef {{env: CompletionCleanupBindings, waitUntil?: (operation: Promise<unknown>) => void}} CompletionCleanupContext */
/** @typedef {{fileId?: string, totalChunks?: number}} CompletionCleanupTask */
/** @typedef {{uploadId: string, ownerId: string, taskData?: CompletionCleanupTask, totalChunks: number}} CompletionCleanupJob */

// 用户状态 KV TTL（与 init.js 保持一致）
const USER_STATE_TTL = 86400 * 2;

/**
 * @param {CompletionCleanupContext} context
 * @param {string} uploadId
 * @param {CompletionCleanupTask & {ownerId: string}} task
 * @returns {Promise<void>} Waits only when the runtime has no waitUntil.
 */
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

/**
 * @param {string} uploadId
 * @param {number} totalChunks
 * @param {string} chunkBackend Only the R2 and KV staged byte stores are handled here.
 * @param {{img_url?: Pick<CompletionCleanupKv, 'delete'>, R2_BUCKET?: {delete: (key: string) => Promise<unknown>}}} env
 * @returns {Promise<void>} Best effort: individual delete rejections are settled; setup errors are logged.
 */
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
 * @param {{img_url?: Pick<CompletionCleanupKv, 'get'|'put'>}|null|undefined} env
 * @param {string} ownerId
 * @param {string} uploadId
 * @returns {Promise<void>} Best effort; an absent binding or index is a no-op.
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

/**
 * @param {CompletionCleanupContext} context
 * @param {CompletionCleanupJob} job Published upload's task coordinates.
 * @param {{chunkBackend?: string}|null} staging Owned bytes to remove after publication.
 * @param {{d1Staged?: boolean}} [options] D1 staged tasks do not own the legacy KV/native R2 indexes.
 * @returns {Promise<void>} Defers cleanup with waitUntil when available; otherwise waits for settlement.
 */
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
