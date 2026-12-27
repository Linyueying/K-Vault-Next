// @ts-check
// A physical object, the published file record, and a client completion receipt
// are separate facts. A retry must not reset the owner's edited file metadata.
import { r2CompletionKey, readR2Completion } from './chunk-state.js';
import { buildShareSummary } from './share-options.js';
import { acquireTelegramUploadGuard } from './telegram-upload-state.js';
import { recoverStagedPublication } from './staged-upload-commit.js';

/**
 * Upload task fields this module reads. `r2Multipart.key` is always present
 * when a publication is looked up: callers check it first. The other fields
 * are read by claim/reconcile; upload-completion callers supply the full
 * task, lookup-only callers (upload-from-url) supply a partial one.
 * @typedef {object} R2PublicationTask
 * @property {string} [uploadId]
 * @property {string} [ownerId]
 * @property {string} [storageMode]
 * @property {{ key: string, uploadId?: string }} r2Multipart
 * @property {string} [r2ObjectEtag]
 * @property {string} [fileName]
 * @property {number} [fileSize]
 * @property {string} [fileId]
 * @property {unknown} [remoteSourceId]
 * @property {string} [folderPath]
 * @property {number} [chunkSize]
 * @property {string|null} [completionSha256]
 */

/**
 * R2 object head as returned by `bucket.head`.
 * @typedef {object} R2ObjectHead
 * @property {string} [key]
 * @property {number} [size]
 * @property {string} [etag]
 * @property {Record<string, string>} [customMetadata]
 */

/**
 * @typedef {object} R2MultipartUpload
 * @property {() => Promise<void>} abort
 */

/**
 * Minimal R2 bucket shape this module uses.
 * @typedef {object} R2BucketLike
 * @property {(key: string) => Promise<R2ObjectHead | null>} head
 * @property {(key: string, multipartId: string) => R2MultipartUpload} resumeMultipartUpload
 */

/**
 * @typedef {object} R2PublicationLookup
 * @property {boolean} [conflict]
 * @property {import('./metadata-d1.js').FileMetadata|null} [metadata]
 */

/**
 * @typedef {object} R2PublicationClaim
 * @property {string} phase
 * @property {string} nonce
 * @property {string} [ownerId]
 * @property {string} uploadId
 * @property {string} [storageMode]
 * @property {string} objectKey
 * @property {string} etag
 * @property {string} [requestedFileName]
 * @property {number} [fileSize]
 * @property {string} [fileId]
 * @property {unknown} [remoteSourceId]
 * @property {string} [folderPath]
 * @property {number} [chunkSize]
 * @property {string | null} [completionSha256]
 */

/**
 * @typedef {object} R2PublicationResult
 * @property {Response} [response]
 * @property {Record<string, any>} [receipt]
 */

// Reuse the existing D1 lease table (its historical name is Telegram-specific).
// KV-only installations get an isolate-local lock, not a distributed lock:
// abort must independently check the authoritative R2 object after aborting.
/**
 * @param {any} env - Pages environment (passed through to the guard)
 * @param {string} uploadId
 * @returns {Promise<any>} Release function
 */
export function acquireR2FinalizationGuard(env, uploadId) {
  return acquireTelegramUploadGuard(env, 'r2-final:' + uploadId, { leaseSeconds: 600 });
}

/**
 * @param {any} env - Pages environment
 * @param {R2PublicationTask} task
 * @param {string | null} [digest]
 * @returns {Promise<R2PublicationLookup>}
 */
export async function findR2Publication(env, task, digest) {
  const key = task.r2Multipart.key;
  const result = await recoverStagedPublication(env, task, { key: 'r2:' + key, fields: {} }, digest);
  if (result.response || (result.metadata && result.metadata.r2Key !== key)) {
    if (result.response?.status === 503) throw new Error('R2 file record unavailable');
    return { conflict: true };
  }
  return { metadata: result.metadata };
}

// The URL mirror chooses a new random destination per transfer. Size on its
// own cannot prove that a HEAD result is the object created by this request.
/**
 * @param {R2ObjectHead | null} object
 * @param {string} key
 * @param {number} size
 * @param {string} attempt
 * @returns {boolean}
 */
export function matchesMirrorAttempt(object, key, size, attempt) {
  return Boolean(object && object.key === key && object.size === size &&
    attempt && object.customMetadata?.transferId === attempt);
}

// Old multipart adapters can omit optional object metadata. If the persisted
// identity or the provider exposes a binding, it must agree with this task.
/**
 * @param {R2ObjectHead | null} object
 * @param {R2PublicationTask} task
 * @returns {boolean}
 */
export function matchesR2TaskObject(object, task) {
  return Boolean(object && Number(object.size) === Number(task.fileSize) &&
    (!object.key || object.key === task.r2Multipart.key) &&
    (!task.r2ObjectEtag || object.etag === task.r2ObjectEtag) &&
    (!object.customMetadata?.uploadId || object.customMetadata.uploadId === task.uploadId) &&
    (!object.customMetadata?.ownerId || object.customMetadata.ownerId === task.ownerId));
}

// Used by both explicit cancel and expiry cleanup. Absence before abort is
// insufficient: a concurrent complete from another isolate may have won.
/**
 * @param {R2BucketLike} bucket
 * @param {string} key
 * @param {string} multipartId
 * @param {boolean} [objectReady]
 * @returns {Promise<{ retained: boolean, object?: R2ObjectHead | null }>}
 */
export async function abortUnmergedR2(bucket, key, multipartId, objectReady = false) {
  let object = await bucket.head(key);
  if (object || objectReady) return { retained: true, object };
  try {
    await bucket.resumeMultipartUpload(key, multipartId).abort();
  } catch (error) {
    object = await bucket.head(key);
    if (object) return { retained: true, object };
    throw error; // No positive abort acknowledgement; preserve all state.
  }
  object = await bucket.head(key);
  return object ? { retained: true, object } : { retained: false };
}

// Only new KV-only tasks opt in. The same private R2 key already used for
// the final receipt doubles as a durable, create-only publication fence.
/**
 * @param {string} id
 * @returns {boolean}
 */
export function isFencedR2Id(id) {
  return /^52[a-f0-9]{32}$/.test(id);
}

/**
 * @param {any} receipt - Parsed completion receipt, or null
 * @returns {boolean}
 */
export function isR2PublicationClaim(receipt) {
  return receipt?.phase === 'kv_publishing_v1';
}

/**
 * @returns {Response}
 */
export function pendingR2Publication() {
  return Response.json({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    error: 'R2 对象已保留，文件登记结果尚未确认。请稍后核对同一上传任务，不要从头上传。' }, { status: 409 });
}

/**
 * @returns {Response}
 */
export function unavailableR2Publication() {
  return Response.json({ code: 'R2_COMPLETE_RETRY', retryable: true,
    error: '暂时无法确认 R2 登记回执，请重试同一上传任务。' }, { status: 503 });
}

/**
 * Expects the full upload task (uploadId, r2ObjectEtag, fileName, fileSize,
 * ...); upload-completion callers always supply it.
 * @param {any} env - Pages environment (needs the `R2_BUCKET` binding)
 * @param {R2PublicationTask} task
 * @param {string | null} [digest]
 * @returns {Promise<void>}
 */
export async function claimR2Publication(env, task, digest) {
  if (!task.r2ObjectEtag || env.DB?.prepare) throw new Error('R2 publication identity unavailable');
  const key = r2CompletionKey(task.uploadId), nonce = crypto.randomUUID();
  const claim = { phase: 'kv_publishing_v1', nonce, ownerId: task.ownerId, uploadId: task.uploadId,
    storageMode: 'r2', objectKey: task.r2Multipart.key, etag: task.r2ObjectEtag,
    requestedFileName: task.fileName, fileSize: task.fileSize, fileId: task.fileId, remoteSourceId: task.remoteSourceId,
    folderPath: task.folderPath || '', chunkSize: task.chunkSize, completionSha256: digest || null };
  try {
    const put = await env.R2_BUCKET.put(key, JSON.stringify(claim), {
      onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' },
    });
    if (put?.etag) return;
  } catch { /* Conditional PUT may have run. Only its unique claimant may proceed. */ }
  const seen = await readR2Completion(env, task.uploadId);
  if (isR2PublicationClaim(seen) && seen.nonce === nonce) return;
  throw new Error('R2 publication claim unavailable or already held');
}

// Recovery is read-only with respect to file metadata, even after a KV task
// expires. Absence, trash, a broken alias, or a changed object is never a
// reason to publish defaults again. Only the tiny receipt is replaced.
/**
 * @param {any} env - Pages environment (needs `R2_BUCKET`, `DB` when bound)
 * @param {string} id
 * @param {R2PublicationClaim} claim
 * @returns {Promise<R2PublicationResult>}
 */
export async function reconcileR2Publication(env, id, claim) {
  try {
    if (env.DB?.prepare || claim.uploadId !== id || !claim.etag || !claim.objectKey) return { response: unavailableR2Publication() };
    const task = { uploadId: id, ownerId: claim.ownerId, storageMode: 'r2',
      r2Multipart: { key: claim.objectKey }, fileId: claim.fileId, fileSize: claim.fileSize, r2ObjectEtag: claim.etag };
    if (!matchesR2TaskObject(await env.R2_BUCKET.head(claim.objectKey), task)) return { response: pendingR2Publication() };
    const { metadata } = await findR2Publication(env, task, claim.completionSha256);
    if (!metadata) return { response: pendingR2Publication() };
    const key = 'r2:' + claim.objectKey;
    const receipt = { phase: 'done', ownerId: claim.ownerId, fileId: claim.fileId, storageMode: 'r2',
      requestedFileName: claim.requestedFileName, remoteSourceId: claim.remoteSourceId, folderPath: claim.folderPath,
      ...(claim.completionSha256 ? { completionSha256: claim.completionSha256, chunkSize: claim.chunkSize } : {}),
      body: { success: true, src: '/file/' + key, fileName: metadata.fileName, fileSize: claim.fileSize,
        ...buildShareSummary(metadata, key) } };
    await env.R2_BUCKET.put(r2CompletionKey(id), JSON.stringify(receipt), { httpMetadata: { contentType: 'application/json' } });
    return { receipt };
  } catch { return { response: unavailableR2Publication() }; }
}
