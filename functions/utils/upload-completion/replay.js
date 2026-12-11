// @ts-check

import { deletePartStates, deleteResumeMap, readR2Completion } from '../chunk-state.js';
import { isR2PublicationClaim, reconcileR2Publication } from '../r2-publication.js';
import { isSampledUpload } from '../upload-integrity.js';
import { readTelegramUploadOutcome } from '../telegram-upload-state.js';
import { pendingTelegramSendResponse } from '../telegram-permit.js';
import { unresolvedStagedWrite } from '../staged-upload-commit.js';
import { removePendingMultipart } from './cleanup.js';
import { contentChangedResponse, jsonResponse, replyToCompletionReceipt } from './contract.js';

/** @typedef {import('./cleanup.js').CompletionCleanupKv} CompletionCleanupKv */
/** @typedef {import('./contract.js').CompletionReceipt & {ownerId?: string, expiresAt?: number|string}} CompletionSnapshot */

/**
 * Replay reads an R2 receipt and may reconcile a publication claim. It does
 * not delete R2 objects; cleanup's delete-only bucket is not this capability.
 * @typedef {object} CompletionReplayR2
 * @property {(key: string) => Promise<{json: () => Promise<unknown>}|null>} get
 * @property {(key: string) => Promise<import('../r2-publication.js').R2ObjectHead|null>} head
 * @property {(key: string, value: string, options: {httpMetadata: {contentType: string}}) => Promise<unknown>} put
 */

/** @typedef {{img_url: Pick<CompletionCleanupKv, 'get'>, DB?: unknown}} CompletionReplayBindings */
/**
 * Publication recovery also reads the exact legacy KV metadata record.
 * DB remains a delegated runtime binding; this is not a full Pages Env type.
 * @typedef {CompletionReplayBindings & {img_url: CompletionCleanupKv & {getWithMetadata: (key: string) => Promise<import('../file-record.js').RawKvFileRecord|null>}, R2_BUCKET?: CompletionReplayR2}} CompletionR2ReplayBindings
 */
/** @typedef {{env: CompletionR2ReplayBindings, waitUntil?: (operation: Promise<unknown>) => void}} CompletionReplayContext */

/**
 * Reconcile a durable R2 receipt before considering the live KV task. An
 * in-progress publication may return a pending response instead of a result.
 * @param {CompletionReplayContext} context
 * @param {string} uploadId
 * @param {{totalChunks?: number}|null} taskData
 * @param {string} ownerId
 * @param {string|null} completionSha256
 * @returns {Promise<Response|null>} Null lets the handler proceed with the live task.
 */
export async function replayR2Completion(context, uploadId, taskData, ownerId, completionSha256) {
  const { env } = context;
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
      return replyToCompletionReceipt(result.receipt, completionSha256);
    }
    return replyToCompletionReceipt(receipt, completionSha256);
  }
  return null;
}

/**
 * Missing task state need not mean a missing result. Honor saved results and
 * outstanding provider writes before reporting expiry.
 * @param {CompletionReplayBindings} env Telegram session IDs require the existing D1 binding.
 * @param {string} uploadId
 * @param {string} ownerId
 * @param {boolean} nativeS3Id Whether the ID belongs to the native S3 flow.
 * @param {string|null} completionSha256
 * @returns {Promise<Response>} A saved/pending result, an ownership error, or expiry.
 */
export async function replayExpiredTask(env, uploadId, ownerId, nativeS3Id, completionSha256) {
  if (nativeS3Id) return jsonResponse({ error: '上传任务不存在或已过期', code: 'UPLOAD_EXPIRED' }, 404);
  // 任务已删除 ≠ 一定失败：成功完成后的 10 分钟内留有响应快照。
  // 网络抖动导致客户端没收到首次响应而重发 complete 时，
  // 这里重放同一结果，而不是让用户面对「任务不存在」去全量重传。
  const doneSnapshot = /** @type {CompletionSnapshot|null} */ (await env.img_url.get(`upload-done:${uploadId}`, {
    type: 'json',
  }));
  if (doneSnapshot && Number.isFinite(Number(doneSnapshot.expiresAt)) &&
      Date.now() < Number(doneSnapshot.expiresAt)) {
    if (doneSnapshot.ownerId !== ownerId) {
      return jsonResponse({ error: '无权操作该上传任务' }, 403);
    }
    return replyToCompletionReceipt(doneSnapshot, completionSha256);
  }
  const outcome = await readTelegramUploadOutcome(env, uploadId);
  if (outcome?.phase === 'done' && outcome.ownerId === ownerId) {
    return replyToCompletionReceipt(outcome, completionSha256);
  }
  const pendingSend = await pendingTelegramSendResponse(env.DB, uploadId, ownerId);
  if (pendingSend) return pendingSend;
  const pending = await unresolvedStagedWrite(env, uploadId, ownerId);
  return pending || jsonResponse({ error: '上传任务不存在或已过期', code: 'UPLOAD_EXPIRED' }, 404);
}
