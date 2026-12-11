// @ts-check

import { envValue } from './env-config.js';

/** @typedef {Record<string, unknown>|null|undefined} StorageEnv */
/** @typedef {{storageType?: string, storageNode?: unknown}} StorageNodeMetadata */

/**
 * Namespace identity excludes credentials so that token rotation does not strand files.
 * @param {StorageEnv} env - Pages bindings; only the relevant configuration values are read
 * @param {string} storage - Storage backend name
 * @returns {string[]|null} Ordered identity fields for path-based backends; otherwise null
 */
export function storageNode(env, storage) {
  /** @param {...string} keys */
  const values = (...keys) => keys.map(key => envValue(env, key));
  switch (storage) {
    case 's3': return values('S3_ENDPOINT', 'S3_BUCKET');
    case 'webdav': return values('WEBDAV_BASE_URL', 'WEBDAV_ROOT_PATH', 'WEBDAV_USERNAME');
    case 'huggingface': return values('HF_REPO');
    case 'github': return values('GITHUB_API_BASE', 'GITHUB_REPO', 'GITHUB_BRANCH');
    default: return null;
  }
}

/**
 * Compare a record's decoded namespace to the current target before deleting it.
 * @param {StorageEnv} env
 * @param {string} storage
 * @param {{storageNode?: unknown}} metadata - Older metadata may not have an array for this field
 * @returns {boolean} Whether the current namespace is verified or legacy purge was explicitly allowed
 */
export function canDeleteFromStorageNode(env, storage, metadata) {
  const node = storageNode(env, storage);
  if (!node) return true;
  if (Array.isArray(metadata.storageNode)) {
    return JSON.stringify(node) === JSON.stringify(metadata.storageNode);
  }
  // Legacy path-based records did not record their namespace. An administrator
  // can explicitly attest that the configured namespace still contains them.
  return envValue(env, 'ALLOW_UNVERIFIED_LEGACY_PURGE').toLowerCase() === 'true';
}

/**
 * Add the current namespace to the same record when it does not already have one.
 * @template {StorageNodeMetadata} T
 * @param {StorageEnv} env
 * @param {T} metadata
 * @returns {T} The same metadata object, preserving fields owned by the caller
 */
export function recordStorageNode(env, metadata) {
  const node = storageNode(env, metadata.storageType);
  if (node && !metadata.storageNode) metadata.storageNode = node;
  return metadata;
}
