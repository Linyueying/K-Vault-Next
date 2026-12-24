// @ts-check
﻿import { envValue } from './env-config.js';

function normalizeBaseUrl(raw) {
  if (!raw) return '';
  try {
    return new URL(String(raw)).toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function normalizeToken(value) {
  if (!value) return '';
  return String(value).replace(/^Bearer\s+/i, '').trim();
}

function normalizePath(value) {
  const normalized = String(value || '')
    .replace(/\\/g, '/')
    .trim();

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

function splitPath(value) {
  const normalized = normalizePath(value);
  if (!normalized) return [];
  return normalized.split('/').filter(Boolean);
}

function encodeSegments(segments) {
  if (!segments.length) return '';
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

function getRootUrlCandidates(config) {
  const base = config.baseUrl || '';
  if (!base) return [];
  return Array.from(new Set([base, `${base}/`]));
}

function authMode(config) {
  if (config.bearerToken) return 'bearer';
  if (config.username && config.password) return 'basic';
  return 'none';
}

function hasBasicAuth(config) {
  return Boolean(config.username && config.password);
}

function hasBearerAuth(config) {
  return Boolean(config.bearerToken);
}

export function getWebDAVConfig(env = {}) {
  return {
    baseUrl: normalizeBaseUrl(env.WEBDAV_BASE_URL),
    username: String(env.WEBDAV_USERNAME || '').trim(),
    password: String(env.WEBDAV_PASSWORD || ''),
    bearerToken: normalizeToken(envValue(env, 'WEBDAV_BEARER_TOKEN')),
    rootPath: normalizePath(env.WEBDAV_ROOT_PATH || ''),
  };
}

export function hasWebDAVConfig(env = {}) {
  const config = getWebDAVConfig(env);
  return Boolean(config.baseUrl) && authMode(config) !== 'none';
}

function buildAuthHeaders(config, extra = {}) {
  /** @type {Record<string,string>} */
  const headers = { ...extra };
  const mode = authMode(config);
  if (mode === 'bearer') {
    headers.Authorization = `Bearer ${config.bearerToken}`;
  } else if (mode === 'basic') {
    const encoded = btoa(`${config.username}:${config.password}`);
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

function buildStoragePath(config, storagePath = '') {
  const allSegments = [...splitPath(config.rootPath), ...splitPath(storagePath)];
  return encodeSegments(allSegments);
}

function buildUrl(config, storagePath = '') {
  const relative = buildStoragePath(config, storagePath);
  return relative ? `${config.baseUrl}/${relative}` : config.baseUrl;
}

async function decodeErrorTextSafe(response) {
  try {
    const text = await response.text();
    return String(text || '').slice(0, 500);
  } catch {
    return '';
  }
}

async function fetchDav(config, method, storagePath = '', { headers = {}, body = null } = {}) {
  return fetch(buildUrl(config, storagePath), {
    method,
    headers: buildAuthHeaders(config, headers),
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half', redirect: 'manual' } : {}),
  });
}

function buildAuthOverrideHeaders(config, mode, extraHeaders = {}) {
  /** @type {Record<string,string>} */
  const headers = { ...extraHeaders };
  if (mode === 'bearer' && hasBearerAuth(config)) {
    headers.Authorization = `Bearer ${config.bearerToken}`;
    return headers;
  }
  if (mode === 'basic' && hasBasicAuth(config)) {
    const encoded = btoa(`${config.username}:${config.password}`);
    headers.Authorization = `Basic ${encoded}`;
    return headers;
  }
  if (Object.prototype.hasOwnProperty.call(headers, 'Authorization')) {
    delete headers.Authorization;
  }
  return headers;
}

async function fetchDavWithAuthMode(config, method, storagePath = '', mode = 'none', { headers = {}, body = null } = {}) {
  return fetch(buildUrl(config, storagePath), {
    method,
    headers: buildAuthOverrideHeaders(config, mode, headers),
    body,
  });
}

function buildAuthAttemptModes(config) {
  const attemptedModes = [];
  const pushMode = (mode) => {
    if (!mode || attemptedModes.includes(mode)) return;
    attemptedModes.push(mode);
  };

  pushMode(authMode(config));
  if (hasBearerAuth(config)) pushMode('bearer');
  if (hasBasicAuth(config)) pushMode('basic');
  pushMode('none');

  return attemptedModes;
}

async function ensureCollectionPath(config, storagePath) {
  const rootSegments = splitPath(config.rootPath);
  const fileSegments = splitPath(storagePath);
  const directorySegments = [...rootSegments, ...fileSegments.slice(0, -1)];
  if (directorySegments.length === 0) return;

  for (let index = 0; index < directorySegments.length; index += 1) {
    const partial = directorySegments.slice(0, index + 1);
    const encoded = encodeSegments(partial);
    const candidates = Array.from(new Set([
      `${config.baseUrl}/${encoded}`,
      `${config.baseUrl}/${encoded}/`,
    ]));

    let success = false;
    let lastResponse = null;
    for (const url of candidates) {
      const response = await fetch(url, {
        method: 'MKCOL',
        headers: buildAuthHeaders(config),
      });
      if ([200, 201, 204, 301, 302, 405].includes(response.status)) {
        success = true;
        break;
      }
      lastResponse = response;
    }

    if (!success) {
      const detail = lastResponse ? await decodeErrorTextSafe(lastResponse) : '';
      const statusCode = lastResponse ? lastResponse.status : 'N/A';
      throw new Error(`WebDAV MKCOL failed (${statusCode}): ${detail || 'Unknown error'}`);
    }
  }
}

export async function uploadToWebDAV(arrayBuffer, storagePath, contentType, env = {}, byteLength = arrayBuffer.byteLength) {
  const config = getWebDAVConfig(env);
  if (!config.baseUrl) {
    throw new Error('WebDAV base URL is not configured.');
  }
  if (authMode(config) === 'none') {
    throw new Error('WebDAV auth is not configured.');
  }

  await ensureCollectionPath(config, storagePath);

  const response = await fetchDav(config, 'PUT', storagePath, {
    headers: {
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Length': String(byteLength),
    },
    body: arrayBuffer,
  });

  if (!response.ok && ![201, 204].includes(response.status)) {
    const detail = await decodeErrorTextSafe(response);
    throw new Error(`WebDAV upload failed (${response.status}): ${detail || 'Unknown error'}`);
  }

  return {
    path: normalizePath(storagePath),
    etag: response.headers.get('etag') || null,
  };
}

/**
 * HEAD 探测：只取响应头，不下载字节。
 *
 * 下载路由对 HEAD 原本也是照着 GET 跑一遍（外层再脱 body），于是每个
 * 「文件还在不在」的探测都要把整个对象从 WebDAV 拉下来。批量失效检测
 * 这类场景会被放大成一次次全文读取。
 *
 * @param {string} storagePath - WebDAV 存储路径
 * @param {any} env - Pages 环境
 * @returns {Promise<{contentLength:number, contentType:string}|null>}
 *   不存在返回 null；其他失败抛错交由调用方转成 502。
 */
export async function headWebDAVFile(storagePath, env = {}) {
  const config = getWebDAVConfig(env);
  if (!config.baseUrl) {
    throw new Error('WebDAV base URL is not configured.');
  }
  if (authMode(config) === 'none') {
    throw new Error('WebDAV auth is not configured.');
  }

  let firstFailure = null;
  for (const mode of buildAuthAttemptModes(config)) {
    const response = await fetchDavWithAuthMode(config, 'HEAD', storagePath, mode);
    if (response.ok) {
      return {
        contentLength: Number(response.headers.get('Content-Length') || 0) || 0,
        contentType: response.headers.get('Content-Type') || '',
      };
    }
    if (response.status === 404) {
      return null;
    }
    firstFailure = firstFailure || response.status;
  }
  throw new Error(`WebDAV HEAD failed (${firstFailure || 'unknown'})`);
}

/**
 * Diagnostics HEAD against an already-configured HTTPS namespace. Unlike the
 * download helper, never retries under alternate auth or follows a redirect.
 * @param {string} storagePath - Exact canonical path from a persisted record.
 * @param {Record<string, unknown>} env
 * @param {AbortSignal} signal
 * @returns {Promise<{status: number, headers: Headers}|null>}
 */
export async function headWebDAVMetadata(storagePath, env, signal) {
  const config = getWebDAVConfig(env);
  if (!config.baseUrl || authMode(config) === 'none' || !storagePath ||
      storagePath !== normalizePath(storagePath) || /[%?#\u0000-\u001f\u007f]/u.test(storagePath)) return null;
  const base = new URL(config.baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return null;
  const response = await fetch(buildUrl(config, storagePath), {
    method: 'HEAD',
    headers: buildAuthHeaders(config, { 'Accept-Encoding': 'identity' }),
    redirect: 'manual',
    signal,
  });
  void response.body?.cancel().catch(() => {});
  return { status: response.status, headers: response.headers };
}

export async function getWebDAVFile(storagePath, env = {}, options = {}) {
  const config = getWebDAVConfig(env);
  if (!config.baseUrl) {
    throw new Error('WebDAV base URL is not configured.');
  }
  if (authMode(config) === 'none') {
    throw new Error('WebDAV auth is not configured.');
  }

  const headers = { 'Accept-Encoding': 'identity' };
  if (options.range) {
    headers.Range = options.range;
  }

  const attemptedModes = buildAuthAttemptModes(config);

  let firstFailure = null;

  for (const mode of attemptedModes) {
    const response = await fetchDavWithAuthMode(config, 'GET', storagePath, mode, { headers });
    if (response.ok || response.status === 206) {
      return response;
    }
    if (response.status === 404) {
      return null;
    }

    if (![400, 401, 403].includes(response.status)) {
      // A terminal status on the first attempt has always reported a generic
      // error. Only a failure after auth fallback contributes an upstream detail.
      let detail = '';
      if (firstFailure) {
        detail = await decodeErrorTextSafe(response);
      } else {
        await response.body?.cancel().catch(() => {});
      }
      throw new Error(`WebDAV download failed (${response.status}): ${detail || 'Unknown error'}`);
    }

    if (!firstFailure) {
      const detail = await decodeErrorTextSafe(response);
      firstFailure = { status: response.status, detail };
    }
  }

  if (firstFailure) {
    throw new Error(`WebDAV download failed (${firstFailure.status}): ${firstFailure.detail || 'Unknown error'}`);
  }

  throw new Error('WebDAV download failed: Unknown error');
}

/** @param {string} storagePath @param {object} [env] @param {{etag?:string}} [options] */
export async function deleteWebDAVFile(storagePath, env = {}, { etag } = {}) {
  const config = getWebDAVConfig(env);
  if (!config.baseUrl || authMode(config) === 'none' || !storagePath || normalizePath(storagePath) !== storagePath) return false;

  const response = await fetch(buildUrl(config, storagePath), {
    method: 'DELETE',
    headers: buildAuthHeaders(config, etag ? { 'If-Match': etag } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000),
  });
  if ([200, 204, 404].includes(response.status)) return true;
  throw new Error(`WebDAV delete not confirmed (${response.status})`);
}

export async function checkWebDAVConnection(env = {}) {
  if (!hasWebDAVConfig(env)) {
    return {
      connected: false,
      configured: false,
      message: 'Not configured',
    };
  }

  const config = getWebDAVConfig(env);
  try {
    const rootCandidates = getRootUrlCandidates(config);
    const propfindBody = [
      '<?xml version="1.0" encoding="utf-8" ?>',
      '<d:propfind xmlns:d="DAV:">',
      '  <d:prop><d:displayname /></d:prop>',
      '</d:propfind>',
    ].join('');

    let lastDetail = '';
    let lastStatus = null;

    const attemptedModes = buildAuthAttemptModes(config);

    for (const mode of attemptedModes) {
      for (const rootUrl of rootCandidates) {
        const optionsResponse = await fetch(rootUrl, {
          method: 'OPTIONS',
          headers: buildAuthOverrideHeaders(config, mode, { Depth: '0' }),
        });

        if (optionsResponse.ok) {
          return {
            connected: true,
            configured: true,
            status: optionsResponse.status,
            message: 'Connected',
          };
        }

        if (![400, 401, 403, 405].includes(optionsResponse.status)) {
          lastStatus = optionsResponse.status;
          lastDetail = await decodeErrorTextSafe(optionsResponse);
        }

        const propfindResponse = await fetch(rootUrl, {
          method: 'PROPFIND',
          headers: buildAuthOverrideHeaders(config, mode, {
            Depth: '0',
            'Content-Type': 'application/xml; charset=utf-8',
          }),
          body: propfindBody,
        });

        const connected = propfindResponse.ok || propfindResponse.status === 207;
        if (connected) {
          return {
            connected: true,
            configured: true,
            status: propfindResponse.status,
            message: 'Connected',
          };
        }

        lastStatus = propfindResponse.status;
        lastDetail = await decodeErrorTextSafe(propfindResponse);
      }
    }

    return {
      connected: false,
      configured: true,
      status: lastStatus || undefined,
      message: lastDetail || 'Connection failed',
      detail: lastDetail || undefined,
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

export function normalizeWebDAVPath(value = '') {
  return normalizePath(value);
}
export { deleteWebDAVFile as deleteFromWebDAV };