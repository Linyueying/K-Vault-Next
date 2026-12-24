// @ts-check
import { finalizeNativeS3 } from '../s3-native-upload.js';
import { getRecordWithKey } from '../file-record.js';
import { jsonResponse } from './contract.js';

// A native multipart object is the only copy of the bytes. Recovered
// publication reuses its file record only if the digest and locator agree.
/** @typedef {import('../core-contracts.js').S3FileLocator} S3FileLocator */
/** @typedef {import('./contract.js').PreparedPublication<S3FileLocator> & {storedMetadata: import('../metadata-d1.js').FileMetadata|null}} PreparedNativeS3 */
/**
 * @param {import('../s3-native-plan.js').S3Env & {DB?: unknown, img_url?: unknown}} env S3 credentials and delegated file-record bindings.
 * @param {Pick<import('./contract.js').PreparationJob<import('../s3-native-upload.js').S3NativeTask>, 'taskData'|'expectedChecksums'|'completionSha256'>} job
 * @returns {Promise<Response|PreparedNativeS3>}
 */
export async function prepareNativeS3Publication(env, { taskData, expectedChecksums, completionSha256 }) {
  let storedMetadata = null;
  const result = await finalizeNativeS3(env, taskData, expectedChecksums);
  if (result.response) return result.response;
  const metadataKey = `s3:${result.key}`;
  /** @type {S3FileLocator} */
  const extraMetadata = { s3Key: result.key };
  if (result.versionId) extraMetadata.s3VersionId = result.versionId;
  if (result.recovered) {
    const found = await getRecordWithKey(env, metadataKey, {
      fresh: true, includeTrashed: true, strictIndex: true, prefixes: ['s3:'],
    });
    if (found.trashedAt) return nativeS3ContentConflictResponse();
    if (found.record) {
      if (found.kvKey !== metadataKey || found.record.metadata?.completionSha256 !== completionSha256 ||
          found.record.metadata?.s3Key !== result.key ||
          (found.record.metadata?.s3VersionId || null) !== (result.versionId || null)) return nativeS3ContentConflictResponse();
      storedMetadata = found.record.metadata;
    }
  }
  return { metadataKey, responseFileKey: metadataKey, extraMetadata, storedMetadata };
}

function nativeS3ContentConflictResponse() {
  return jsonResponse({ error: '已保存的 S3 对象或记录与当前任务不一致，请检查后重试', code: 'S3_COMPLETE_CONFLICT' }, 409);
}
