// A physical object, the published file record, and a client completion receipt
// are separate facts. A retry must not reset the owner's edited file metadata.
import { r2CompletionKey, readR2Completion } from './chunk-state.js';
import { buildShareSummary } from './share-options.js';
import { acquireTelegramUploadGuard } from './telegram-upload-state.js';
import { recoverStagedPublication } from './staged-upload-commit.js';

// Reuse the existing D1 lease table (its historical name is Telegram-specific).
// KV-only installations get an isolate-local lock, not a distributed lock:
// abort must independently check the authoritative R2 object after aborting.
export function acquireR2FinalizationGuard(env, uploadId) {
  return acquireTelegramUploadGuard(env, 'r2-final:' + uploadId, { leaseSeconds: 600 });
}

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
export function matchesMirrorAttempt(object, key, size, attempt) {
  return Boolean(object && object.key === key && object.size === size &&
    attempt && object.customMetadata?.transferId === attempt);
}

// Old multipart adapters can omit optional object metadata. If the persisted
// identity or the provider exposes a binding, it must agree with this task.
export function matchesR2TaskObject(object, task) {
  return Boolean(object && Number(object.size) === Number(task.fileSize) &&
    (!object.key || object.key === task.r2Multipart.key) &&
    (!task.r2ObjectEtag || object.etag === task.r2ObjectEtag) &&
    (!object.customMetadata?.uploadId || object.customMetadata.uploadId === task.uploadId) &&
    (!object.customMetadata?.ownerId || object.customMetadata.ownerId === task.ownerId));
}

// Used by both explicit cancel and expiry cleanup. Absence before abort is
// insufficient: a concurrent complete from another isolate may have won.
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
export function isFencedR2Id(id) {
  return /^52[a-f0-9]{32}$/.test(id);
}

export function isR2PublicationClaim(receipt) {
  return receipt?.phase === 'kv_publishing_v1';
}

export function pendingR2Publication() {
  return Response.json({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
    error: 'R2 对象已保留，文件登记结果尚未确认。请稍后核对同一上传任务，不要从头上传。' }, { status: 409 });
}

export function unavailableR2Publication() {
  return Response.json({ code: 'R2_COMPLETE_RETRY', retryable: true,
    error: '暂时无法确认 R2 登记回执，请重试同一上传任务。' }, { status: 503 });
}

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
