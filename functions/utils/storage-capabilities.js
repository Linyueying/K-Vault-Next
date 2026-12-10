// @ts-check
// This catalog describes implemented product paths; it is not deployment health
// or a vendor guarantee. Dynamic admission remains in upload-capabilities.js.
import {
  DISCORD_UPLOAD_LIMIT, GITHUB_CONTENTS_UPLOAD_LIMIT, HUGGINGFACE_UPLOAD_LIMIT,
  MAX_FILE_SIZE_R2, MAX_FILE_SIZE_S3_NATIVE, MAX_IN_MEMORY_ASSEMBLY,
  TELEGRAM_CHUNKED_MAX_FILE_SIZE, TELEGRAM_WEB_UPLOAD_LIMIT,
} from './chunk-limits.js';

/**
 * @typedef {'edge-single' | 'upstream' | 'upstream-single-edge-virtual'} DownloadRange
 * @typedef {'native-r2' | 'virtual-telegram' | 'staged-or-native-s3' | 'kv-staged'} Multipart
 * @typedef {'raw-and-parts' | 'native-parts' | 'verified-staged-parts' | 'releases-verified-staged-parts' | 'buffered'} UploadBody
 * @typedef {'owned-r2-task' | 'durable-manifest' | 'owned-native-or-staged-task' | 'owned-staged-task'} Resume
 * @typedef {'bucket-object' | 'chat-messages' | 'version-aware-object' | 'channel-message' | 'repository-commit' | 'etag-aware-path' | 'contents-or-asset'} Delete
 * @typedef {'native-transients' | 'send-cooldown-and-path-refresh' | 'native-parts-or-staged-receipt' | 'staged-receipt'} Retry
 * @typedef {Readonly<{
 *   directMaxBytes: number,
 *   multipartMaxBytes: number,
 *   downloadRange: DownloadRange,
 *   multipart: Multipart,
 *   uploadBody: UploadBody,
 *   resume: Resume,
 *   deletion: Delete,
 *   retry: Retry,
 *   stagedMaxBytes?: number,
 *   contentsMaxBytes?: number,
 * }>} StorageCapability
 */

/**
 * Preserve exact backend names without widening any route's accepted variants.
 * All byte limits are application budgets, before plan, auth and provider checks.
 * @template {StorageCapability} T
 * @param {T} capability
 * @returns {Readonly<T>}
 */
function describe(capability) {
  return Object.freeze(capability);
}

export const STORAGE_CAPABILITIES = Object.freeze({
  telegram: describe({
    directMaxBytes: TELEGRAM_WEB_UPLOAD_LIMIT, multipartMaxBytes: TELEGRAM_CHUNKED_MAX_FILE_SIZE,
    downloadRange: 'upstream-single-edge-virtual',
    multipart: 'virtual-telegram', uploadBody: 'raw-and-parts', resume: 'durable-manifest',
    deletion: 'chat-messages', retry: 'send-cooldown-and-path-refresh',
  }),
  r2: describe({
    directMaxBytes: MAX_IN_MEMORY_ASSEMBLY, multipartMaxBytes: MAX_FILE_SIZE_R2,
    downloadRange: 'edge-single',
    multipart: 'native-r2', uploadBody: 'raw-and-parts', resume: 'owned-r2-task',
    deletion: 'bucket-object', retry: 'native-transients',
  }),
  s3: describe({
    directMaxBytes: MAX_IN_MEMORY_ASSEMBLY, multipartMaxBytes: MAX_FILE_SIZE_S3_NATIVE,
    stagedMaxBytes: MAX_IN_MEMORY_ASSEMBLY, downloadRange: 'upstream',
    multipart: 'staged-or-native-s3', uploadBody: 'native-parts', resume: 'owned-native-or-staged-task',
    deletion: 'version-aware-object', retry: 'native-parts-or-staged-receipt',
  }),
  discord: describe({
    directMaxBytes: DISCORD_UPLOAD_LIMIT, multipartMaxBytes: DISCORD_UPLOAD_LIMIT,
    downloadRange: 'upstream',
    multipart: 'kv-staged', uploadBody: 'buffered', resume: 'owned-staged-task',
    deletion: 'channel-message', retry: 'staged-receipt',
  }),
  huggingface: describe({
    directMaxBytes: HUGGINGFACE_UPLOAD_LIMIT, multipartMaxBytes: HUGGINGFACE_UPLOAD_LIMIT,
    downloadRange: 'upstream',
    multipart: 'kv-staged', uploadBody: 'buffered', resume: 'owned-staged-task',
    deletion: 'repository-commit', retry: 'staged-receipt',
  }),
  webdav: describe({
    directMaxBytes: MAX_IN_MEMORY_ASSEMBLY, multipartMaxBytes: MAX_IN_MEMORY_ASSEMBLY,
    downloadRange: 'upstream',
    multipart: 'kv-staged', uploadBody: 'verified-staged-parts', resume: 'owned-staged-task',
    deletion: 'etag-aware-path', retry: 'staged-receipt',
  }),
  github: describe({
    directMaxBytes: MAX_IN_MEMORY_ASSEMBLY, multipartMaxBytes: MAX_IN_MEMORY_ASSEMBLY,
    contentsMaxBytes: GITHUB_CONTENTS_UPLOAD_LIMIT, downloadRange: 'upstream',
    multipart: 'kv-staged', uploadBody: 'releases-verified-staged-parts', resume: 'owned-staged-task',
    deletion: 'contents-or-asset', retry: 'staged-receipt',
  }),
});

// Keep legacy KV reads, fallback aliases, and priority-ordered "auto" routing
// out of this list: they are not additional selectable storage providers.
export const STORAGE_MODES = Object.freeze(Object.keys(STORAGE_CAPABILITIES));
