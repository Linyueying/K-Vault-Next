// @ts-check
// Fresh record lookups and file/bundle share checks. The route decides when each gate runs.
import { getRecordWithKey as findRecordWithKey } from '../file-record.js';
import { checkBundlePassword, checkFilePassword } from '../public-share-password.js';
import { isBundleExpired, readBundle } from '../share-bundle.js';
import { errorResponse } from './responses.js';

export async function getRecordWithKey(env, fileId, options = {}) {
  // 统一走 utils/file-record.js：带前缀 ID 行为不变，裸 ID 走索引加速；
  // 透传 options.background，确保 L2 记录缓存回填挂入 context.waitUntil 不被提前回收。
  return findRecordWithKey(env, fileId, { ...options, fresh: true, strictIndex: true });
}

/** @param {Request} request @returns {string} */
function getSharePassword(request) {
  const url = new URL(request.url);
  return String(
    url.searchParams.get('password')
    || request.headers.get('X-File-Password')
    || request.headers.get('X-Share-Password')
    || ''
  );
}

function passwordCooldownResponse(retryAfter) {
  return errorResponse('Too many password attempts. Please try again later.', 429, { 'Retry-After': retryAfter });
}

export async function verifyShareAccess(context, metadata, kvKey) {
  const expiresAt = Number(metadata.shareExpiresAt || 0);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && Date.now() > expiresAt) {
    return { response: errorResponse('File link has expired', 410) };
  }

  if (metadata.sharePasswordHash) {
    const { request } = context;
    const { state, retryAfter } = await checkFilePassword(request, kvKey, metadata, getSharePassword(request));
    if (state === 'missing') {
      return { response: errorResponse('File password required', 401) };
    }
    if (state === 'invalid') {
      return { response: errorResponse('File password invalid', 403) };
    }
    if (state === 'locked') return { response: passwordCooldownResponse(retryAfter) };
  }

  return { response: null };
}

export async function verifyBundleAccess(context) {
  const { request } = context;
  const slug = (new URL(request.url).searchParams.get('b') || '').trim().toLowerCase();
  if (!slug) return { response: null, slug: '' };

  const bundle = await readBundle(context.env, slug);
  if (!bundle) return { response: errorResponse('Bundle not found', 404), slug };

  if (isBundleExpired(bundle)) {
    return { response: errorResponse('Bundle link has expired', 410), slug };
  }

  const { state, retryAfter } = await checkBundlePassword(request, bundle, getSharePassword(request));
  if (state === 'missing') {
    return { response: errorResponse('Bundle password required', 401), slug };
  }
  if (state === 'invalid') {
    return { response: errorResponse('Bundle password invalid', 403), slug };
  }
  if (state === 'locked') {
    return { response: passwordCooldownResponse(retryAfter), slug };
  }

  return { response: null, slug };
}
