// @ts-check
import { MAX_REDIRECTS, validateRedirectLocation, validateRemoteUrl } from './ssrf-guard.js';

/** @param {unknown} value @returns {string} Strong quoted validator, or an empty string. */
export function normalizeRangeValidator(value) {
  const validator = typeof value === 'string' ? value.trim() : '';
  if (!validator || validator.length > 512) return '';
  if (/^"[^"\r\n]*"$/.test(validator)) return validator;
  return '';
}

/** @param {unknown} url @param {unknown} validator @returns {Promise<string|null>} */
export async function rangeUploadSourceId(url, validator) {
  if (typeof url !== 'string' || url.length > 8192) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  parsed.hash = '';
  const version = normalizeRangeValidator(validator);
  if (!version) return null;
  const input = JSON.stringify([parsed.href, version]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const RANGE_IDLE_TIMEOUT_MS = 40_000;
const RANGE_EOF_GRACE_MS = 1_500;

export class RangeFetchError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {'ABORTED'|'INVALID_REFERER'|'RANGE_EMPTY_BODY'|'RANGE_FETCH_FAILED'|'RANGE_NOT_SUPPORTED'|'RANGE_OVERFLOW'|'RANGE_READ_ERROR'|'RANGE_READ_TIMEOUT'|'RANGE_TIMEOUT'|'RANGE_TRUNCATED'|'RANGE_UPSTREAM_ERROR'|'REDIRECT_INVALID'|'SOURCE_CHANGED'|'SSRF_BLOCKED'|'TOO_MANY_REDIRECTS'} [code]
   * @param {boolean} [retryable]
   */
  constructor(status, message, code = 'RANGE_FETCH_FAILED', retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function sanitizeReferer(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048 || /[\r\n]/.test(trimmed)) {
    throw new RangeFetchError(400, 'Referer 格式无效', 'INVALID_REFERER', false);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeFetchError(400, 'Referer 必须是有效的 HTTP/HTTPS 地址', 'INVALID_REFERER', false);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RangeFetchError(400, 'Referer 仅支持 HTTP/HTTPS 协议', 'INVALID_REFERER', false);
  }
  return parsed.href;
}

/** @param {string|null|undefined} header @returns {{start:number,end:number,total:number|null}|null} */
export function parseContentRange(header) {
  const match = String(header || '').trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

async function sleepAbortable(ms, signal) {
  if (ms <= 0) return;
  if (signal?.aborted) throw new RangeFetchError(408, '分片传输已中断', 'ABORTED', true);
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RangeFetchError(408, '分片传输已中断', 'ABORTED', true));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchRemoteRange(initialUrl, { start, end, totalSize, referer, validator, signal }) {
  let currentUrl = initialUrl;
  let effectiveReferer = referer;
  let triedSameOriginReferer = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = validateRemoteUrl(currentUrl.href);
    if (!check.ok) {
      throw new RangeFetchError(400, `SSRF 防护：${check.message}`, 'SSRF_BLOCKED', false);
    }

    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 K-Vault URL Uploader',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Range: `bytes=${start}-${end}`,
    };
    if (effectiveReferer) headers.Referer = effectiveReferer;
    if (validator) headers['If-Range'] = validator;

    let response;
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      if (signal?.aborted) throw new RangeFetchError(408, '分片传输已取消', 'ABORTED', true);
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort();
      if (signal) signal.addEventListener('abort', onParentAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, RANGE_IDLE_TIMEOUT_MS);

      try {
        response = await fetch(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          signal: ctrl.signal,
          headers,
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new RangeFetchError(408, '分片传输已取消', 'ABORTED', true);
        }
        if (!timedOut && attempt === 0) {
          await sleepAbortable(400, signal);
          continue;
        }
        throw new RangeFetchError(
          timedOut ? 408 : 502,
          timedOut ? '源站分片响应超时' : `无法拉取源站分片: ${err?.message || err}`,
          timedOut ? 'RANGE_TIMEOUT' : 'RANGE_FETCH_FAILED',
          true
        );
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }

      if ([408, 429, 500, 502, 503, 504].includes(response.status) && attempt === 0 && !signal?.aborted) {
        void response.body?.cancel().catch(() => {});
        const ra = Number(response.headers.get('Retry-After') || 0);
        const waitMs = response.status === 429 && ra > 0 ? Math.min(5000, Math.round(ra * 1000)) : 500;
        await sleepAbortable(waitMs, signal);
        continue;
      }
      break;
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('Location');
      if (!location) {
        throw new RangeFetchError(502, '远程 URL 重定向缺少 Location 头', 'REDIRECT_INVALID', false);
      }
      const redirectCheck = validateRedirectLocation(location, currentUrl);
      if (!redirectCheck.ok) {
        throw new RangeFetchError(400, `SSRF 防护：${redirectCheck.message}`, 'SSRF_BLOCKED', false);
      }
      currentUrl = redirectCheck.url;
      continue;
    }

    if (response.status === 403 && !effectiveReferer && !triedSameOriginReferer && !signal?.aborted) {
      void response.body?.cancel().catch(() => {});
      triedSameOriginReferer = true;
      effectiveReferer = `${currentUrl.origin}/`;
      hop -= 1;
      continue;
    }

    if (validator && response.status === 206) {
      const returned = normalizeRangeValidator(response.headers.get('ETag'));
      if (returned !== validator || currentUrl.href !== initialUrl.href) {
        void response.body?.cancel().catch(() => {});
        throw new RangeFetchError(409, '远程源文件版本已变更，请重试转存', 'SOURCE_CHANGED', false);
      }
    }

    if (response.status === 200) {
      void response.body?.cancel().catch(() => {});
      throw new RangeFetchError(
        422,
        '源站忽略了 Range 请求并返回整文件，不支持 Range 分片转存',
        'RANGE_NOT_SUPPORTED',
        false
      );
    }

    if (response.status === 412 || response.status === 416) {
      void response.body?.cancel().catch(() => {});
      throw new RangeFetchError(
        409,
        '远程源文件已变更或分片区间失效，请重新开始转存',
        'SOURCE_CHANGED',
        false
      );
    }

    if (response.status !== 206) {
      void response.body?.cancel().catch(() => {});
      const isTransient = [408, 429, 500, 502, 503, 504].includes(response.status);
      throw new RangeFetchError(
        isTransient ? 503 : response.status === 403 || response.status === 404 ? response.status : 502,
        `源站分片响应异常（HTTP ${response.status}）`,
        'RANGE_UPSTREAM_ERROR',
        isTransient
      );
    }

    const rangeInfo = parseContentRange(response.headers.get('Content-Range'));
    if (
      !rangeInfo ||
      rangeInfo.start !== start ||
      rangeInfo.end !== end ||
      (rangeInfo.total !== null && rangeInfo.total !== totalSize)
    ) {
      void response.body?.cancel().catch(() => {});
      throw new RangeFetchError(
        409,
        '源站返回的 Content-Range 与请求分片不匹配（源文件可能已更新）',
        'SOURCE_CHANGED',
        false
      );
    }

    return response;
  }

  throw new RangeFetchError(400, `重定向次数过多（最多 ${MAX_REDIRECTS} 次）`, 'TOO_MANY_REDIRECTS', false);
}

// FixedLengthStream enforces the byte count but does not time out a stalled
// HTTP response body. Run a timer only while the sink is actually asking the
// source for bytes: a slow R2 writer must not be mistaken for an idle origin.
export async function withRangeReadTimeout(body, consume) {
  const reader = body.getReader();
  let stopped = false;
  let timer = null;
  let readFailure = null;
  function release(cancel, reason) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (cancel) void reader.cancel(reason).catch(() => {});
    reader.releaseLock();
  }
  const stream = new ReadableStream({
    async pull(controller) {
      timer = setTimeout(() => {
        readFailure = new RangeFetchError(408, '源站分片读取超时', 'RANGE_READ_TIMEOUT', true);
        controller.error(readFailure);
        release(true, readFailure);
      }, RANGE_IDLE_TIMEOUT_MS);
      try {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) { controller.close(); release(false); }
        else controller.enqueue(value);
      } catch {
        if (stopped) return;
        readFailure = new RangeFetchError(502, '源站分片读取中断', 'RANGE_READ_ERROR', true);
        controller.error(readFailure);
        release(true, readFailure);
      } finally { clearTimeout(timer); }
    },
    cancel(reason) { release(true, reason); },
  }, { highWaterMark: 0 });
  try {
    const result = await consume(stream);
    // A storage binding may wrap the originating error in its own exception.
    if (readFailure) throw readFailure;
    return result;
  } finally { release(true); }
}

export async function readExactChunkBytes(body, expectedSize, signal) {
  const reader = body?.getReader();
  if (!reader) {
    throw new RangeFetchError(502, '源站分片响应体为空', 'RANGE_EMPTY_BODY', true);
  }
  const out = new Uint8Array(expectedSize);
  let received = 0;
  let finished = false;
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      let chunk;
      if (received === expectedSize) {
        let graceTimer = null;
        try {
          if (signal?.aborted) throw new RangeFetchError(408, '分片读取已取消', 'ABORTED', true);
          const readPromise = reader.read();
          readPromise.catch(() => {});
          const race = await Promise.race([
            readPromise,
            new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve({ __eofGrace: true }), RANGE_EOF_GRACE_MS);
            }),
          ]);
          if (graceTimer !== null) clearTimeout(graceTimer);
          if (race?.__eofGrace) {
            finished = true;
            await Promise.race([
              reader.cancel().catch(() => {}),
              new Promise((resolve) => setTimeout(resolve, 100)),
            ]);
            return out;
          }
          chunk = race;
        } catch (err) {
          if (graceTimer !== null) clearTimeout(graceTimer);
          if (err instanceof RangeFetchError) throw err;
          if (signal?.aborted) throw new RangeFetchError(408, '分片读取已取消', 'ABORTED', true);
          finished = true;
          return out;
        }
      } else {
        let idleTimer = null;
        try {
          if (signal?.aborted) throw new RangeFetchError(408, '分片读取已取消', 'ABORTED', true);
          const readPromise = reader.read();
          readPromise.catch(() => {});
          const race = await Promise.race([
            readPromise,
            new Promise((_, reject) => {
              idleTimer = setTimeout(
                () => reject(new RangeFetchError(408, '源站分片读取超时', 'RANGE_READ_TIMEOUT', true)),
                RANGE_IDLE_TIMEOUT_MS
              );
            }),
          ]);
          if (idleTimer !== null) clearTimeout(idleTimer);
          chunk = race;
        } catch (err) {
          if (idleTimer !== null) clearTimeout(idleTimer);
          if (err instanceof RangeFetchError) throw err;
          if (signal?.aborted) throw new RangeFetchError(408, '分片读取已取消', 'ABORTED', true);
          throw new RangeFetchError(502, '源站分片读取中断', 'RANGE_READ_ERROR', true);
        }
      }

      if (chunk.done) {
        finished = true;
        if (received !== expectedSize) {
          throw new RangeFetchError(
            502,
            `源站分片字节不完整（收到 ${received} / 期望 ${expectedSize}）`,
            'RANGE_TRUNCATED',
            true
          );
        }
        return out;
      }

      const bytes = chunk.value;
      if (!bytes || !bytes.byteLength) continue;
      if (received + bytes.byteLength > expectedSize) {
        throw new RangeFetchError(
          502,
          `源站分片超出预期字节数（>${expectedSize}）`,
          'RANGE_OVERFLOW',
          true
        );
      }
      out.set(bytes, received);
      received += bytes.byteLength;
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!finished) onAbort();
    try {
      reader.releaseLock();
    } catch {
      // ignore if stream errored
    }
  }
}
