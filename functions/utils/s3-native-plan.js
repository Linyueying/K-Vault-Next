// @ts-check
// Target identity deliberately excludes credentials: rotation is allowed.

/**
 * S3 configuration read from the Worker environment.
 * @typedef {Object} S3Env
 * @property {string} [S3_ENDPOINT]
 * @property {string} [S3_ACCESS_KEY_ID]
 * @property {string} [S3_SECRET_ACCESS_KEY]
 * @property {string} [S3_BUCKET]
 * @property {string} [S3_REGION]
 * @property {string} [S3_NATIVE_MULTIPART]
 */

/**
 * @param {S3Env} [env]
 * @returns {string | null}
 */
export function s3ProviderScope(env = {}) {
  try {
    const endpoint = new URL(env.S3_ENDPOINT);
    // Keep the existing unescaped custom-endpoint-prefix contract.
    const canonicalPath = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/;
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !canonicalPath.test(endpoint.pathname) || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY ||
        !/^[A-Za-z0-9._~-]+$/.test(env.S3_BUCKET || '') || /^\.{1,2}$/.test(env.S3_BUCKET)) return null;
    return JSON.stringify([endpoint.href.replace(/\/$/, ''), env.S3_BUCKET, env.S3_REGION || 'us-east-1']);
  } catch { return null; }
}
/**
 * @param {S3Env} [env]
 * @returns {boolean}
 */
export function supportsNativeS3(env = {}) {
  // FixedLengthStream is a runtime global not declared in the TS 5.9 DOM
  // lib; read it through globalThis so the check stays exactly the same.
  return env.S3_NATIVE_MULTIPART === 'true' && typeof globalThis.FixedLengthStream === 'function' && Boolean(s3ProviderScope(env));
}
// UTF-8 budget; keep public links and path-style object keys unambiguous.
// Do not normalize Unicode: an existing object's identity is its original bytes.
/**
 * @param {unknown} path
 * @param {number} [maxBytes]
 * @returns {boolean}
 */
export function safeNativeS3Path(path, maxBytes = 1024) {
  return typeof path === 'string' && path.length > 0 && path.length <= maxBytes &&
    path.split('/').every(segment => /^[\p{L}\p{M}\p{N}._~ -]+$/u.test(segment) && !/^\.{1,2}$/.test(segment)) &&
    new TextEncoder().encode(path).byteLength <= maxBytes;
}
