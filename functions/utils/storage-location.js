import { envValue } from './env-config.js';

// Namespace identity excludes credentials so that token rotation does not strand files.
export function storageNode(env, storage) {
  const values = (...keys) => keys.map(key => envValue(env, key));
  switch (storage) {
    case 's3': return values('S3_ENDPOINT', 'S3_BUCKET');
    case 'webdav': return values('WEBDAV_BASE_URL', 'WEBDAV_ROOT_PATH', 'WEBDAV_USERNAME');
    case 'huggingface': return values('HF_REPO');
    case 'github': return values('GITHUB_API_BASE', 'GITHUB_REPO', 'GITHUB_BRANCH');
    default: return null;
  }
}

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

export function recordStorageNode(env, metadata) {
  const node = storageNode(env, metadata.storageType);
  if (node && !metadata.storageNode) metadata.storageNode = node;
  return metadata;
}
