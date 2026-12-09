// Target identity deliberately excludes credentials: rotation is allowed.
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
export function supportsNativeS3(env = {}) {
  return env.S3_NATIVE_MULTIPART === 'true' && typeof FixedLengthStream === 'function' && Boolean(s3ProviderScope(env));
}
// UTF-8 budget; keep public links and path-style object keys unambiguous.
// Do not normalize Unicode: an existing object's identity is its original bytes.
export function safeNativeS3Path(path, maxBytes = 1024) {
  return typeof path === 'string' && path.length > 0 && path.length <= maxBytes &&
    path.split('/').every(segment => /^[\p{L}\p{M}\p{N}._~ -]+$/u.test(segment) && !/^\.{1,2}$/.test(segment)) &&
    new TextEncoder().encode(path).byteLength <= maxBytes;
}
