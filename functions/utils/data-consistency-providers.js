// @ts-check
import { createS3Client, S3MultipartError } from './s3client.js';
import { safeNativeS3Path, s3ProviderScope } from './s3-native-plan.js';
import { storageNode } from './storage-location.js';
import { headWebDAVMetadata } from './webdav.js';

/** @typedef {{storage: string, storage_key: string|null, storage_extra?: string|null, file_size?: number}} ConsistencyRow */
/** @typedef {{head?: (key: string) => Promise<unknown>}} R2MetadataBinding */
/** @typedef {Record<string, unknown> & import('./s3-native-plan.js').S3Env & {R2_BUCKET?: R2MetadataBinding}} ProbeBindings */
/** @typedef {{state: 'present'|'missing'|'unknown', reason?: string}} ProbeResult */
/** @typedef {{storageNode?: unknown, s3VersionId?: unknown, webdavEtag?: unknown}} StorageExtra */
/** @typedef {{status: number, headers: Headers}} MetadataReply */

const PROBE_TIMEOUT_MS = 1500;

/**
 * @param {string} reason - A fixed diagnostic code, never a raw provider error.
 * @returns {ProbeResult}
 */
function unknown(reason) {
  return { state: 'unknown', reason };
}

/**
 * @param {ConsistencyRow} row
 * @returns {StorageExtra | null}
 */
function parseStorageExtra(row) {
  if (row.storage_extra == null) return {};
  if (typeof row.storage_extra !== 'string' || row.storage_extra.length > 65536) return null;
  try {
    const value = JSON.parse(row.storage_extra);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Cap waiting even for a native binding which does not implement AbortSignal.
 * HTTP adapters also receive the same signal, so their request is cancelled.
 * @template T
 * @param {AbortSignal} signal
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function withProbeDeadline(signal, operation) {
  signal.throwIfAborted();
  /** @type {(() => void) | undefined} */
  let onAbort;
  /** @type {Promise<never>} */
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([cancelled, operation()]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * @param {number} status
 * @returns {ProbeResult}
 */
function unknownStatus(status) {
  if (status === 401 || status === 403) return unknown('provider_access_denied');
  if (status === 429) return unknown('provider_throttled');
  if (status >= 300 && status < 400) return unknown('provider_redirect');
  if (status >= 500) return unknown('provider_unavailable');
  return unknown('provider_status_unverified');
}

/**
 * @param {Headers} headers
 * @param {number|undefined} bytes
 * @returns {boolean}
 */
function matchingLength(headers, bytes) {
  const length = headers.get('content-length');
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 &&
    length !== null && /^\d{1,16}$/.test(length) && Number(length) === bytes;
}

/**
 * @param {MetadataReply} response
 * @param {ConsistencyRow} row
 * @param {string|undefined} versionId
 * @returns {ProbeResult}
 */
function classifyS3(response, row, versionId) {
  const { status, headers } = response;
  const marker = headers.get('x-amz-delete-marker');
  if (marker !== null && marker !== 'false') return unknown('provider_version_unverified');
  if (status === 404) {
    // A HEAD may only carry a bare 404. Do not confuse authorization-masking,
    // bucket/alias failure, or a deleted specific version with an absent key.
    return !versionId && headers.get('x-amz-error-code') === 'NoSuchKey' && headers.get('x-amz-request-id')?.trim()
      ? { state: 'missing' } : unknown('provider_absence_unverified');
  }
  if (status !== 200) return unknownStatus(status);
  if (versionId && headers.get('x-amz-version-id') !== versionId) return unknown('provider_version_unverified');
  if (!matchingLength(headers, row.file_size) || !headers.get('etag')) return unknown('provider_metadata_unverified');
  return { state: 'present' };
}

/**
 * @param {MetadataReply | null} response
 * @param {ConsistencyRow} row
 * @param {string} etag
 * @returns {ProbeResult}
 */
function classifyWebDAV(response, row, etag) {
  if (!response) return unknown('provider_configuration_unverified');
  if (response.status === 404) return unknown('provider_absence_unverified');
  if (response.status !== 200) return unknownStatus(response.status);
  if (!matchingLength(response.headers, row.file_size) || response.headers.get('etag') !== etag) {
    return unknown('provider_metadata_unverified');
  }
  return { state: 'present' };
}

/**
 * Observe exactly one record locator. Never repairs, lists providers, fetches
 * content, tries alternate authorization, or performs a request to a URL from
 * the record. A missing observation is only usable after the caller rechecks
 * the unchanged authoritative row; it never authorizes deletion.
 * @param {{env: ProbeBindings, row: ConsistencyRow, signal?: AbortSignal}} options
 * @returns {Promise<ProbeResult>}
 */
export async function probeConsistencyObject({ env, row, signal }) {
  if (signal?.aborted) return unknown('probe_aborted');
  const mode = row.storage;
  if (mode !== 'r2' && mode !== 's3' && mode !== 'webdav') return unknown('provider_unsupported');
  const key = row.storage_key;
  if (typeof key !== 'string' || !key.trim() || key.length > 4096 ||
      /[\u0000-\u001f\u007f]/u.test(key)) return unknown('locator_unverified');

  const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  try {
    if (mode === 'r2') {
      const bucket = env.R2_BUCKET;
      const head = bucket?.head;
      if (!head) return unknown('provider_not_configured');
      const metadata = await withProbeDeadline(requestSignal, () => head.call(bucket, key));
      if (metadata === null) return { state: 'missing' };
      if (!metadata || typeof metadata !== 'object') return unknown('provider_metadata_unverified');
      const size = 'size' in metadata ? metadata.size : undefined;
      if (typeof size === 'number' && typeof row.file_size === 'number' &&
          Number.isSafeInteger(row.file_size) && row.file_size >= 0 && size !== row.file_size) {
        return unknown('provider_metadata_unverified');
      }
      return { state: 'present' };
    }

    const extra = parseStorageExtra(row);
    const node = storageNode(env, mode);
    // Do not inherit the deletion path's explicit *legacy* override: without
    // the original namespace, an absent object on this one proves nothing.
    if (!node || !Array.isArray(extra?.storageNode) || node.length !== extra.storageNode.length ||
        !node.every((part, index) => part === extra.storageNode?.[index])) return unknown('provider_node_unverified');

    if (mode === 's3') {
      if (!s3ProviderScope(/** @type {import('./s3-native-plan.js').S3Env} */ (env)) || !safeNativeS3Path(key)) return unknown('provider_configuration_unverified');
      const rawVersionId = extra.s3VersionId;
      if (rawVersionId != null && (typeof rawVersionId !== 'string' || !/^[!-~]{1,1024}$/.test(rawVersionId))) {
        return unknown('provider_version_unverified');
      }
      const versionId = typeof rawVersionId === 'string' ? rawVersionId : undefined;
      const client = createS3Client(env);
      const response = await withProbeDeadline(requestSignal, () => client.headObjectMetadata(key, {
        versionId, signal: requestSignal,
      }));
      return classifyS3(response, row, versionId);
    }

    const etag = extra.webdavEtag;
    // A server may return a login landing page or a different generation at
    // the same URL. A stored strong ETag plus the exact byte count is required.
    if (typeof etag !== 'string' || !/^"[!#-~]{1,512}"$/.test(etag)) return unknown('provider_metadata_unverified');
    const response = await withProbeDeadline(requestSignal, () => headWebDAVMetadata(key, env, requestSignal));
    return classifyWebDAV(response, row, etag);
  } catch (error) {
    if (signal?.aborted) return unknown('probe_aborted');
    if (deadline.aborted) return unknown('probe_timeout');
    if (error instanceof S3MultipartError && error.code === 'S3_REDIRECT_REJECTED') return unknown('provider_redirect');
    return unknown('provider_request_unverified');
  }
}
