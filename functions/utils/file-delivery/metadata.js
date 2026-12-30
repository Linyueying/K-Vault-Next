// @ts-check
// Descriptions for an already authorized file. Never read the provider or serve bytes.
import { entityTagFor } from './conditions.js';
import { requestFileId } from './context.js';
import { getMimeType, headOnlyResponse } from './responses.js';
import { inferStorageType } from '../file-list.js';
import { STORAGE_MODES } from '../storage-capabilities.js';

/** @typedef {import('../metadata-d1.js').FileMetadata} FileMetadata */

/**
 * Expose only the transfer requirement, never the provider or manifest.
 * An explicit move to another provider wins over stale Telegram metadata.
 * The /file reader also treats unrecognized legacy storage names as Telegram.
 * @param {string} key
 * @param {FileMetadata | null} metadata
 * @returns {'native' | 'telegram-chunked'}
 */
export function fileDownloadMode(key, metadata) {
  if (metadata?.telegramChunked !== true) return 'native';
  const storage = inferStorageType(key, metadata);
  return storage === 'telegram' || !STORAGE_MODES.includes(storage) ? 'telegram-chunked' : 'native';
}

/**
 * @param {Parameters<typeof requestFileId>[0]} context
 * @param {string} name
 * @param {unknown} size
 * @param {FileMetadata | null} metadata
 * @param {string} [key]
 * @returns {Promise<Response>}
 */
export async function previewHeadResponse(context, name, size, metadata, key) {
  const response = headOnlyResponse(name, getMimeType(name), size);
  response.headers.set('Cache-Control', 'private, no-store');
  // A description is not a storage probe. Range support is learned from actual byte responses.
  response.headers.delete('Accept-Ranges');
  const fileKey = key || requestFileId(context);
  response.headers.set('X-KVault-Download-Mode', fileDownloadMode(fileKey, metadata));
  if (metadata) {
    response.headers.set('ETag', await entityTagFor(metadata, fileKey));
  }
  return response;
}
