// @ts-check
// Request-local timing, file IDs and background work for a Pages file delivery.

/**
 * 附加耗时与缓存命中观测头。
 *
 * `Server-Timing` 是标准头，浏览器 DevTools 直接可读；两个 X- 头用于
 * 判断这一次到底省下了哪一跳 —— 没有它们，线上就只能靠感觉判断优化是否生效。
 */
export function withTiming(context, response, startedAt) {
  try {
    if (!response?.headers) return response;
    const headers = new Headers(response.headers);
    const timings = [`app;dur=${Date.now() - startedAt}`];
    if (context.__kvMetadataMs != null) timings.push(`metadata;dur=${context.__kvMetadataMs}`);
    if (context.__kvStorageMs != null) timings.push(`storage;dur=${context.__kvStorageMs}`);
    if (context.__kvTgPathMs != null) timings.push(`tgPath;dur=${context.__kvTgPathMs}`);
    if (context.__kvTgOpenMs != null) timings.push(`tgOpen;dur=${context.__kvTgOpenMs}`);
    headers.set('Server-Timing', timings.join(', '));
    if (context.__kvByteCache) headers.set('X-KVault-Byte-Cache', context.__kvByteCache);
    if (context.__kvTgPathSource) headers.set('X-KVault-TgPath', context.__kvTgPathSource);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    console.warn('Failed to attach timing headers:', error?.message || error);
    return response;
  }
}

/** 取请求的文件 ID（params.path 可能是数组）。 */
export function requestFileId(context) {
  let fileId = context?.params?.path;
  if (Array.isArray(fileId)) fileId = fileId.join('/');
  return String(fileId || '');
}

/**
 * 后台任务收集器。
 *
 * Worker 在被回收前会等 waitUntil 的任务跑完 —— 记录缓存回填、字节缓存
 * 写入这类「丢了只是下次 miss、不影响正确性」的活挂在这里最合适：
 * 既不阻塞首字节，又不会因为 Worker 被提前回收而白白丢掉。
 */
export function ensureBackground(context) {
  if (!Array.isArray(context.__kvBackground)) context.__kvBackground = [];
  return context.__kvBackground;
}

export function flushBackground(context) {
  const jobs = context.__kvBackground;
  if (Array.isArray(jobs) && jobs.length && typeof context.waitUntil === 'function') {
    context.waitUntil(Promise.allSettled(jobs));
  }
}

/** @param {Request} request @returns {string|null} */
export function readDownloadRay(request) {
  const ray = request.headers.get('CF-Ray') || '';
  return /^[0-9a-f]{16}-[A-Z]{3}$/.test(ray) ? ray : null;
}

/** 把任务挂到 waitUntil；没有 context 时火后不管（写失败只会让下次 miss）。 */
export function background(context, promise) {
  const settled = Promise.resolve(promise).catch(() => {});
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(settled);
  }
}
