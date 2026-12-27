// @ts-check
import { recordStorageNode } from './storage-location.js';
import { putKvFileMetadata, putRecordIndex } from './file-record.js';
import { isD1Required } from './d1-authority.js';
import { isD1Enabled } from './metadata-d1.js';
import { applyShareOptions, buildShareSummary, hasShareOptions } from './share-options.js';

/** @typedef {import('./metadata-d1.js').FileMetadata} FileMetadata */
/** @typedef {import('./share-options.js').ShareOptions} ShareOptions */

/**
 * Fallback metadata writer: the plain upload path, used when no share
 * behaviour was requested.
 *
 * @typedef {(env: any, key: string, metadata: FileMetadata) => Promise<void>} UploadRecordFallback
 */

/**
 * Metadata writer that also registers share behaviour and returns the
 * share summary for the response.
 *
 * @typedef {(env: any, key: string, metadata: FileMetadata) => Promise<ReturnType<typeof buildShareSummary>>} UploadRecordWriter
 */

/** A bound D1 must confirm publication before any optional legacy mirror.
 * @param {any} env - Pages runtime bindings
 * @param {string} key
 * @param {FileMetadata} metadata
 * @returns {Promise<boolean>} True when D1 registration was confirmed.
 */
async function registerBoundRecord(env, key, metadata) {
  if (!isD1Enabled(env)) return false;
  const result = await putRecordIndex(env, key, { metadata });
  if (!result?.ok) throw new Error('文件元数据未登记。');
  return true;
}

/**
 * Persist upload metadata: confirm D1 first when bound; retain legacy no-D1 writes.
 *
 * @param {any} env - Pages environment (needs the `img_url` KV binding and `DB`)
 * @param {string} key - Storage key of the file
 * @param {FileMetadata} metadata - File metadata to store
 * @param {{requireRegistered?: boolean}} [options] - Also require actual KV registration on the old no-D1 path
 * @returns {Promise<void>}
 */
export async function persistUploadMetadata(env, key, metadata, { requireRegistered = false } = {}) {
  recordStorageNode(env, metadata);
  const indexed = await registerBoundRecord(env, key, metadata);
  let writtenToKv = false;
  if (metadata.storageType === 'telegram') {
    if (!await isD1Required(env)) {
      await env.img_url.put(key, '', { metadata });
      writtenToKv = true;
    }
  } else {
    writtenToKv = await putKvFileMetadata(env, key, metadata);
  }
  if (indexed) return;
  const result = await putRecordIndex(env, key, { metadata });
  if (requireRegistered && !writtenToKv && !result?.ok) throw new Error('文件元数据未登记。');
}

// URL imports historically respect the KV mirror switch even for Telegram.
/**
 * Persist metadata through the KV mirror path used by URL imports.
 *
 * @param {any} env - Pages environment (needs the `img_url` KV binding)
 * @param {string} key - Storage key of the file
 * @param {FileMetadata} metadata - File metadata to store
 * @param {{requireRegistered?: boolean}} [options]
 * @returns {Promise<void>}
 */
export async function persistMirrorMetadata(env, key, metadata, { requireRegistered = false } = {}) {
  recordStorageNode(env, metadata);
  const indexed = await registerBoundRecord(env, key, metadata);
  let writtenToKv;
  if (metadata.telegramChunked) {
    const { telegramChunks, ...index } = metadata;
    writtenToKv = await putKvFileMetadata(env, key, index, JSON.stringify(metadata));
  } else {
    writtenToKv = await putKvFileMetadata(env, key, metadata);
  }
  if (indexed) return;
  const result = await putRecordIndex(env, key, { metadata });
  if (requireRegistered && !writtenToKv && !result?.ok) throw new Error('文件元数据未登记。');
}

// Register protection with the file on its first write. The storage key here is
// authoritative even when the public URL contains a signed Telegram identifier.
/**
 * Pick the metadata writer for an upload: the share-aware writer when share
 * options were requested, otherwise the plain fallback.
 *
 * @param {ShareOptions | null} options - Parsed share options, if any
 * @param {UploadRecordFallback} fallback - Plain metadata writer
 * @returns {UploadRecordFallback | UploadRecordWriter}
 */
export function uploadRecordWriter(options, fallback) {
  if (!hasShareOptions(options)) return fallback;
  return async (env, key, metadata) => {
    recordStorageNode(env, metadata);
    try {
      // hasShareOptions just proved options is non-null; the cast only tells
      // tsc what the check already established.
      const saved = await applyShareOptions(env, key, metadata, /** @type {ShareOptions} */ (options), { registerFile: true });
      return buildShareSummary(saved, key);
    } catch (cause) {
      throw new UploadShareError(cause.message || '写入分享设置失败。');
    }
  };
}

/** Thrown when registering share settings on first write fails. */
export class UploadShareError extends Error {}
