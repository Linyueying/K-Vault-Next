// @ts-check
﻿import { base64RequestBody } from './upload-byte-stream.js';
import { GITHUB_CONTENTS_UPLOAD_LIMIT } from './chunk-limits.js';
import { parseByteLength } from './download-length.js';

function normalizeToken(value) {
  if (!value) return '';
  return String(value).replace(/^Bearer\s+/i, '').trim();
}

function normalizeRepo(value) {
  if (!value) return '';
  const cleaned = String(value)
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^\/+|\/+$/g, '');
  const [owner, repo] = cleaned.split('/');
  if (!owner || !repo) return '';
  return `${owner}/${repo}`;
}

function normalizeApiBase(value) {
  if (!value) return 'https://api.github.com';
  try {
    return new URL(String(value)).toString().replace(/\/+$/, '');
  } catch {
    return 'https://api.github.com';
  }
}

function normalizeMode(value) {
  const mode = String(value || 'releases').trim().toLowerCase();
  return mode === 'contents' ? 'contents' : 'releases';
}

function normalizePath(value) {
  const normalized = String(value || '').replace(/\\/g, '/').trim();
  const output = [];
  for (const part of normalized.split('/')) {
    const piece = part.trim();
    if (!piece || piece === '.') continue;
    if (piece === '..') {
      output.pop();
      continue;
    }
    output.push(piece);
  }
  return output.join('/');
}

function encodePath(path) {
  const normalized = normalizePath(path);
  if (!normalized) return '';
  return normalized.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

async function parseErrorBody(response) {
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const json = await response.json().catch(() => ({}));
    return json.message || json.error || JSON.stringify(json);
  }
  return response.text().catch(() => '');
}

function authHeaders(config, extra = {}, accept = null) {
  return {
    Authorization: `Bearer ${config.token}`,
    'User-Agent': 'k-vault-cloudflare-functions',
    Accept: accept || 'application/vnd.github+json',
    ...extra,
  };
}

function repoApi(config, pathname) {
  return `${config.apiBase}/repos/${config.repo}${pathname}`;
}

function contentsStoragePath(config, storageKey = '', fallbackName = '') {
  const keyPath = normalizePath(storageKey || fallbackName || `file_${Date.now()}`);
  if (!config.prefix) return keyPath;
  return keyPath ? `${config.prefix}/${keyPath}` : config.prefix;
}

function releaseAssetName(config, storageKey = '', fallbackName = '') {
  const path = contentsStoragePath(config, storageKey, fallbackName);
  return String(path || `file_${Date.now()}`).replace(/\//g, '__');
}

async function getContentsMetadata(config, pathInRepo) {
  const branch = config.branch ? '?ref=' + encodeURIComponent(config.branch) : '';
  const response = await fetch(repoApi(config, `/contents/${encodePath(pathInRepo)}${branch}`), {
    headers: authHeaders(config),
    signal: AbortSignal.timeout(12_000),
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = await parseErrorBody(response);
    throw new Error(`GitHub contents lookup failed (${response.status}): ${detail}`);
  }
  return response.json();
}

/**
 * @param {ReturnType<typeof getGitHubConfig>} config
 * @param {{arrayBuffer:ArrayBuffer,storageKey:string,fileName:string,contentType?:string}} file Contents API does not send contentType.
 */
async function uploadViaContents(config, { arrayBuffer, storageKey, fileName }) {
  if (arrayBuffer.byteLength > GITHUB_CONTENTS_UPLOAD_LIMIT) {
    throw new Error('GitHub Contents mode is limited to 20MB.');
  }

  const pathInRepo = contentsStoragePath(config, storageKey, fileName);
  if (!pathInRepo) {
    throw new Error('GitHub Contents mode requires a valid storage path.');
  }

  if (await getContentsMetadata(config, pathInRepo)) {
    throw new Error('GitHub storage path already exists.');
  }
  // JSON metadata is escaped normally; only base64 ASCII is streamed between quotes.
  const prefix = '{"message":' + JSON.stringify(`k-vault upload: ${pathInRepo}`) + ',"content":"';
  const suffix = '"' + (config.branch ? ',"branch":' + JSON.stringify(config.branch) : '') + '}';
  const { body, length } = base64RequestBody(arrayBuffer, prefix, suffix);
  const response = await fetch(repoApi(config, `/contents/${encodePath(pathInRepo)}`), {
    method: 'PUT',
    headers: authHeaders(config, { 'Content-Type': 'application/json', 'Content-Length': String(length) }),
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half', redirect: 'manual' } : {}),
  });

  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GitHub contents upload failed (${response.status}): ${json.message || 'Unknown error'}`);
  }

  return {
    storagePath: pathInRepo,
    metadata: {
      githubMode: 'contents',
      githubPath: pathInRepo,
      githubSha: json.content?.sha || null,
      githubRepo: config.repo,
      githubBranch: config.branch,
    },
  };
}

async function getReleaseByTag(config, tag, createIfMissing = false, signal = undefined) {
  const response = await fetch(repoApi(config, `/releases/tags/${encodeURIComponent(tag)}`), {
    signal,
    headers: authHeaders(config),
  });

  if (response.status === 404) {
    if (!createIfMissing) return null;
    return createRelease(config, tag);
  }
  if (!response.ok) {
    const detail = await parseErrorBody(response);
    throw new Error(`GitHub release lookup failed (${response.status}): ${detail}`);
  }
  return response.json();
}

async function getLatestRelease(config, createIfMissing = false, signal = undefined) {
  const response = await fetch(repoApi(config, '/releases/latest'), {
    signal,
    headers: authHeaders(config),
  });

  if (response.status === 404) {
    if (!createIfMissing) return null;
    return createRelease(config, 'k-vault-storage');
  }
  if (!response.ok) {
    const detail = await parseErrorBody(response);
    throw new Error(`GitHub latest release lookup failed (${response.status}): ${detail}`);
  }
  return response.json();
}

async function createRelease(config, tag) {
  const response = await fetch(repoApi(config, '/releases'), {
    method: 'POST',
    headers: authHeaders(config, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      tag_name: tag,
      name: tag,
      draft: false,
      prerelease: false,
    }),
  });

  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GitHub create release failed (${response.status}): ${json.message || 'Unknown error'}`);
  }
  return json;
}

async function ensureRelease(config) {
  if (config.releaseTag) {
    return getReleaseByTag(config, config.releaseTag, true);
  }
  return getLatestRelease(config, true);
}

async function listReleaseAssets(config, releaseId, signal) {
  const response = await fetch(repoApi(config, `/releases/${releaseId}/assets?per_page=100`), {
    signal,
    headers: authHeaders(config),
  });

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    throw new Error(`GitHub release assets list failed (${response.status}): ${detail}`);
  }
  return response.json();
}

async function findReleaseAsset(config, releaseId, assetName, signal = undefined) {
  const assets = await listReleaseAssets(config, releaseId, signal);
  return assets.find((asset) => asset.name === assetName) || null;
}

async function canReadGitHubTarget(config, target) {
  const signal = AbortSignal.timeout(12_000);
  const response = await fetch(repoApi(config, target), { headers: authHeaders(config), signal });
  return response.ok;
}

async function deleteReleaseAssetById(config, assetId) {
  const path = `/releases/assets/${assetId}`;
  const signal = AbortSignal.timeout(12_000);
  const response = await fetch(repoApi(config, path), {
    method: 'DELETE',
    headers: authHeaders(config),
    signal,
  });
  if (response.status === 204) return true;
  if (response.status === 404) {
    if (!await canReadGitHubTarget(config, '')) return false;
    const asset = await fetch(repoApi(config, path), { headers: authHeaders(config), signal });
    return asset.status === 404;
  }
  const detail = await parseErrorBody(response);
  throw new Error(`GitHub release asset delete failed (${response.status}): ${detail}`);
}

async function uploadViaReleases(config, { arrayBuffer, byteLength, storageKey, fileName, contentType }) {
  const release = await ensureRelease(config);
  const assetName = releaseAssetName(config, storageKey, fileName);

  const existing = await findReleaseAsset(config, release.id, assetName);
  if (existing?.id) throw new Error('GitHub release asset already exists.');

  const uploadUrl = new URL(String(release.upload_url || '').replace(/\{.+\}$/, ''));
  uploadUrl.searchParams.set('name', assetName);

  const response = await fetch(uploadUrl.toString(), {
    method: 'POST',
    headers: {
      ...authHeaders(config, {
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': String(byteLength),
      }),
    },
    body: arrayBuffer,
    ...(arrayBuffer instanceof ReadableStream ? { duplex: 'half', redirect: 'manual' } : {}),
  });

  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GitHub release upload failed (${response.status}): ${json.message || 'Unknown error'}`);
  }

  return {
    storagePath: contentsStoragePath(config, storageKey, fileName),
    metadata: {
      githubMode: 'releases',
      githubRepo: config.repo,
      githubReleaseId: release.id,
      githubAssetId: json.id || null,
      githubAssetName: json.name || assetName,
      githubDownloadUrl: json.browser_download_url || '',
    },
  };
}

async function resolveLegacyReleaseAsset(config, storageKey, metadata, signal) {
  let releaseId = metadata.githubReleaseId;
  // A download (including HEAD) may resolve an existing release for legacy
  // records, but only upload can create a missing release.
  if (!releaseId) {
    const release = config.releaseTag
      ? await getReleaseByTag(config, config.releaseTag, false, signal)
      : await getLatestRelease(config, false, signal);
    if (release === null) return null;
    if (!release?.id) throw new Error('GitHub release lookup did not return an id.');
    releaseId = release.id;
  }
  const assetName = metadata.githubAssetName || releaseAssetName(config, storageKey);
  return findReleaseAsset(config, releaseId, assetName, signal);
}

// Bound the wait for response headers. The client signal remains attached
// through body consumption, without imposing a total duration on the file.
async function openGitHubDownload(url, options, signal) {
  const opening = new AbortController();
  const timer = setTimeout(() => opening.abort(), 20_000);
  try {
    return await fetch(url, { ...options, signal: signal ? AbortSignal.any([signal, opening.signal]) : opening.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function downloadViaContents(config, storageKey, metadata, { method, range, signal }) {
  const pathInRepo = metadata.githubPath || contentsStoragePath(config, storageKey);
  if (!pathInRepo) return null;

  const headers = { 'Accept-Encoding': 'identity' };
  if (range) headers.Range = range;

  const branch = config.branch ? '?ref=' + encodeURIComponent(config.branch) : '';
  const response = await openGitHubDownload(repoApi(config, `/contents/${encodePath(pathInRepo)}${branch}`), {
    method,
    headers: authHeaders(config, headers, 'application/vnd.github.raw'),
    redirect: 'follow',
  }, signal);

  if (!response.ok && response.status !== 206) {
    if (response.status === 404) return null;
    const detail = await parseErrorBody(response);
    throw new Error(`GitHub contents download failed (${response.status}): ${detail}`);
  }

  return response;
}

async function downloadViaReleases(config, storageKey, metadata, options) {
  // Each GET (including Range) can request the recorded asset directly.
  // HEAD needs only GitHub's current JSON size, never its binary download.
  const id = metadata.githubAssetId;
  const { method, signal } = options;
  if (id && method === 'GET') {
    const binary = await readReleaseBinary(config, id, options);
    if (binary) return binary;
  }

  const timeout = AbortSignal.timeout(12_000);
  const lookup = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let asset;
  if (id && method === 'HEAD') {
    const response = await fetch(repoApi(config, `/releases/assets/${id}`), { headers: authHeaders(config), signal: lookup });
    if (response.ok) {
      asset = await response.json();
      if (!asset?.id || String(asset.id) !== String(id)) throw new Error('GitHub release asset lookup returned an invalid ID.');
    } else if (response.status === 404) {
      await response.body?.cancel();
    } else {
      const detail = await parseErrorBody(response);
      throw new Error(`GitHub release asset lookup failed (${response.status}): ${detail}`);
    }
  }
  // Only a missing ID or a confirmed 404 permits the legacy name lookup.
  if (!asset) asset = await resolveLegacyReleaseAsset(config, storageKey, metadata, lookup);
  if (!asset?.id) return null;
  if (method === 'HEAD') {
    const size = parseByteLength(asset.size);
    if (size !== null) return new Response(null, { headers: { 'Content-Length': String(size) } });
  }
  if (method === 'GET' && String(asset.id) === String(id)) return null;
  return readReleaseBinary(config, asset.id, options);
}

async function readReleaseBinary(config, id, { method, range, signal }) {
  const headers = { 'Accept-Encoding': 'identity' };
  if (range) headers.Range = range;

  const assetApiResponse = await openGitHubDownload(repoApi(config, `/releases/assets/${id}`), {
    method,
    headers: authHeaders(config, headers, 'application/octet-stream'),
    redirect: 'manual',
  }, signal);

  if (assetApiResponse.status === 404) {
    await assetApiResponse.body?.cancel();
    return null;
  }
  if (assetApiResponse.status === 301 || assetApiResponse.status === 302) {
    const redirectUrl = assetApiResponse.headers.get('location');
    await assetApiResponse.body?.cancel();
    if (!redirectUrl) {
      throw new Error('GitHub release download redirect URL is missing.');
    }
    const response = await openGitHubDownload(redirectUrl, {
      method,
      headers,
      redirect: 'follow',
    }, signal);
    if (!response.ok && response.status !== 206) {
      throw new Error(`GitHub release download failed (${response.status}).`);
    }
    return response;
  }

  if (!assetApiResponse.ok && assetApiResponse.status !== 206) {
    const detail = await parseErrorBody(assetApiResponse);
    throw new Error(`GitHub release download failed (${assetApiResponse.status}): ${detail}`);
  }

  return assetApiResponse;
}

async function deleteViaContents(config, storageKey, metadata = {}) {
  const pathInRepo = metadata.githubPath || contentsStoragePath(config, storageKey);
  if (!pathInRepo) return false;

  const existing = await getContentsMetadata(config, pathInRepo);
  if (!existing) {
    const target = config.branch ? '/branches/' + encodeURIComponent(config.branch) : '';
    return canReadGitHubTarget(config, target);
  }
  if (!existing.sha) return false;
  if (metadata.githubSha && metadata.githubSha !== existing.sha) return false;

  const payload = {
    message: `k-vault delete: ${pathInRepo}`,
    sha: existing.sha,
  };
  if (config.branch) payload.branch = config.branch;

  const response = await fetch(repoApi(config, `/contents/${encodePath(pathInRepo)}`), {
    method: 'DELETE',
    headers: authHeaders(config, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12_000),
  });

  if (response.status === 200 || response.status === 204) return true;
  const detail = await parseErrorBody(response);
  throw new Error(`GitHub contents delete failed (${response.status}): ${detail}`);
}

async function deleteViaReleases(config, metadata = {}) {
  if (!metadata.githubAssetId) return false;
  return deleteReleaseAssetById(config, metadata.githubAssetId);
}

export function getGitHubConfig(env = {}) {
  return {
    repo: normalizeRepo(env.GITHUB_REPO || ''),
    token: normalizeToken(env.GITHUB_TOKEN || ''),
    mode: normalizeMode(env.GITHUB_MODE || 'releases'),
    prefix: normalizePath(env.GITHUB_PREFIX || env.GITHUB_PATH || ''),
    releaseTag: String(env.GITHUB_RELEASE_TAG || '').trim(),
    branch: String(env.GITHUB_BRANCH || '').trim(),
    apiBase: normalizeApiBase(env.GITHUB_API_BASE || 'https://api.github.com'),
  };
}

export function hasGitHubConfig(env = {}) {
  const config = getGitHubConfig(env);
  return Boolean(config.repo && config.token);
}

export async function uploadToGitHub(arrayBuffer, storageKey, fileName, contentType, env = {}, byteLength = arrayBuffer.byteLength) {
  const config = getGitHubConfig(env);
  if (!config.repo || !config.token) {
    throw new Error('GitHub storage is not configured.');
  }

  if (config.mode === 'contents') {
    if (!config.branch) {
      const response = await fetch(repoApi(config, ''), {
        headers: authHeaders(config), signal: AbortSignal.timeout(12_000),
      });
      const repository = await response.json().catch(() => null);
      if (!response.ok || !repository?.default_branch) {
        throw new Error('GitHub default branch could not be resolved.');
      }
      config.branch = repository.default_branch;
    }
    return uploadViaContents(config, { arrayBuffer, storageKey, fileName, contentType });
  }
  return uploadViaReleases(config, { arrayBuffer, byteLength, storageKey, fileName, contentType });
}

/**
 * @param {string} storageKey
 * @param {import('./metadata-d1.js').FileMetadata} [metadata]
 * @param {Record<string, unknown>} [env]
 * @param {{method?: 'HEAD' | 'GET', range?: string, signal?: AbortSignal}} [options]
 * @returns {Promise<Response | null>}
 */
export async function getGitHubFile(storageKey, metadata = {}, env = {}, options = {}) {
  const config = getGitHubConfig(env);
  if (!config.repo || !config.token) {
    throw new Error('GitHub storage is not configured.');
  }

  const mode = String(metadata.githubMode || config.mode || 'releases').toLowerCase();
  const method = options.method === 'HEAD' ? 'HEAD' : 'GET';
  const range = method === 'HEAD' ? '' : options.range || '';
  const request = { method, range, signal: options.signal };
  if (mode === 'contents') {
    if (typeof metadata.githubBranch === 'string' && metadata.githubBranch) config.branch = metadata.githubBranch;
    return downloadViaContents(config, storageKey, metadata, request);
  }
  return downloadViaReleases(config, storageKey, metadata, request);
}

export async function deleteGitHubFile(storageKey, metadata = {}, env = {}) {
  const config = getGitHubConfig(env);
  if (!config.repo || !config.token) {
    return false;
  }

  if (metadata.githubRepo && normalizeRepo(metadata.githubRepo) !== config.repo) return false;
  const mode = metadata.githubMode;
  if (mode === 'contents') {
    if (metadata.githubBranch) config.branch = metadata.githubBranch;
    return deleteViaContents(config, storageKey, metadata);
  }
  return mode === 'releases' && deleteViaReleases(config, metadata);
}

export async function checkGitHubConnection(env = {}) {
  if (!hasGitHubConfig(env)) {
    return {
      connected: false,
      configured: false,
      message: 'Not configured',
    };
  }

  const config = getGitHubConfig(env);
  try {
    const repoResponse = await fetch(repoApi(config, ''), {
      headers: authHeaders(config),
    });
    if (!repoResponse.ok) {
      const detail = await parseErrorBody(repoResponse);
      return {
        connected: false,
        configured: true,
        status: repoResponse.status,
        message: detail || 'Repository access failed',
        detail: detail || undefined,
      };
    }

    if (config.mode === 'contents') {
      return {
        connected: true,
        configured: true,
        mode: 'contents',
        message: 'Connected',
      };
    }

    if (config.releaseTag) {
      const release = await getReleaseByTag(config, config.releaseTag, false);
      if (!release) {
        return {
          connected: false,
          configured: true,
          mode: 'releases',
          message: `Release tag "${config.releaseTag}" does not exist`,
        };
      }
    }

    return {
      connected: true,
      configured: true,
      mode: 'releases',
      message: 'Connected',
    };
  } catch (error) {
    return {
      connected: false,
      configured: true,
      message: error.message || 'Connection failed',
      detail: error.message || 'Connection failed',
    };
  }
}

export function normalizeGitHubStoragePath(value = '') {
  return normalizePath(value);
}
export { deleteGitHubFile as deleteFromGitHub };
