import { recordStorageNode } from './storage-location.js';
import { putKvFileMetadata, putRecordIndex } from './file-record.js';
import { isD1Required } from './d1-authority.js';
import { applyShareOptions, buildShareSummary, hasShareOptions } from './share-options.js';

export async function persistUploadMetadata(env, key, metadata) {
  recordStorageNode(env, metadata);
  if (metadata.storageType === 'telegram') {
    if (!await isD1Required(env)) await env.img_url.put(key, '', { metadata });
  } else {
    await putKvFileMetadata(env, key, metadata);
  }
  await putRecordIndex(env, key, { metadata });
}

// URL imports historically respect the KV mirror switch even for Telegram.
export async function persistMirrorMetadata(env, key, metadata) {
  recordStorageNode(env, metadata);
  if (metadata.telegramChunked) {
    const { telegramChunks, ...index } = metadata;
    await putKvFileMetadata(env, key, index, JSON.stringify(metadata));
  } else {
    await putKvFileMetadata(env, key, metadata);
  }
  await putRecordIndex(env, key, { metadata });
}

// Register protection with the file on its first write. The storage key here is
// authoritative even when the public URL contains a signed Telegram identifier.
export function uploadRecordWriter(options, fallback) {
  if (!hasShareOptions(options)) return fallback;
  return async (env, key, metadata) => {
    recordStorageNode(env, metadata);
    try {
      const saved = await applyShareOptions(env, key, metadata, options, { registerFile: true });
      return buildShareSummary(saved, key);
    } catch (cause) {
      throw new UploadShareError(cause.message || '写入分享设置失败。');
    }
  };
}

export class UploadShareError extends Error {}
