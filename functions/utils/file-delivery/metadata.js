// @ts-check
// Descriptions for an already authorized file. Never read the provider or serve bytes.
import { entityTagFor } from './conditions.js';
import { requestFileId } from './context.js';
import { getMimeType, headOnlyResponse } from './responses.js';

/**
 * @param {Parameters<typeof requestFileId>[0]} context
 * @param {string} name
 * @param {unknown} size
 * @param {import('../metadata-d1.js').FileMetadata | null} metadata
 * @param {string} [key]
 * @returns {Promise<Response>}
 */
export async function previewHeadResponse(context, name, size, metadata, key) {
  const response = headOnlyResponse(name, getMimeType(name), size);
  response.headers.set('Cache-Control', 'private, no-store');
  // A description is not a storage probe. Range support is learned from actual byte responses.
  response.headers.delete('Accept-Ranges');
  if (metadata) {
    response.headers.set('ETag', await entityTagFor(metadata, key || requestFileId(context)));
  }
  return response;
}
