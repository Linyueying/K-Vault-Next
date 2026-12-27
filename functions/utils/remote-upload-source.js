// @ts-check
/// <reference path="../../types/remote-upload-error.d.ts" />
import { emitOperationalEvent } from './operational-events.js';
import { MAX_REDIRECTS, validateRedirectLocation, validateRemoteUrl } from "./ssrf-guard.js";
import { normalizeRangeValidator, parseContentRange } from './range-upload-source.js';

const EOF_GRACE_TIMEOUT_MS = 1_500;
const FETCH_MAX_RETRIES = 2;
const MAX_RESUME_ATTEMPTS = 2;
// Native growth reserves virtual address space up to the configured ceiling.
const MAX_BUFFER_RESERVATION_RATIO = 16;

export class RemoteUploadError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {import('../../types/remote-upload-error').RemoteUploadErrorDetails | null} [extra]
   */
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    if (extra && typeof extra === "object") {
      Object.assign(this, extra);
    }
  }
}

export function parseRemoteInputUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RemoteUploadError(400, trimmed ? "URL 格式无效" : "请输入 URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new RemoteUploadError(400, "仅支持 HTTP/HTTPS URL");
  }
  return url;
}

export async function sleepWithSignal(ms, signal) {
  if (ms <= 0) return;
  if (signal?.aborted) throw new RemoteUploadError(408, "远程 URL 请求超时", { retryable: true });
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RemoteUploadError(408, "远程 URL 请求超时", { retryable: true }));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchRemote(initialUrl, signal, options = {}) {
  const {
    method = "GET",
    referer = "",
    range = "",
    ifRange = "",
    allowPartial = false,
    retries = FETCH_MAX_RETRIES,
  } = options;
  let currentUrl = initialUrl;
  let effectiveReferer = referer;
  let triedSameOriginReferer = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = validateRemoteUrl(currentUrl.href);
    if (!check.ok) {
      throw new RemoteUploadError(400, `SSRF 防护：${check.message}`);
    }

    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 K-Vault URL Uploader",
      Accept: "image/*,video/*,audio/*,application/*,*/*",
      "Accept-Encoding": "identity",
    };
    if (effectiveReferer) headers.Referer = effectiveReferer;
    if (range) headers.Range = range;
    if (ifRange) headers["If-Range"] = ifRange;

    let response;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        response = await fetch(currentUrl.href, {
          method,
          redirect: "manual",
          signal,
          headers,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new RemoteUploadError(408, "远程 URL 请求超时", { retryable: true });
        }
        if (attempt < retries) {
          await sleepWithSignal(400 * (attempt + 1), signal);
          continue;
        }
        emitOperationalEvent('upstream_failure', 'url_fetch');
        throw new RemoteUploadError(502, "无法获取远程 URL", { retryable: true });
      }

      if (
        [408, 429, 500, 502, 503, 504].includes(response.status) &&
        attempt < retries &&
        !signal.aborted
      ) {
        void response.body?.cancel().catch(() => {});
        const retryAfterSec = Number(response.headers.get("Retry-After") || 0);
        const waitMs =
          response.status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(5_000, Math.round(retryAfterSec * 1000))
            : 400 * Math.pow(3, attempt);
        await sleepWithSignal(waitMs, signal);
        continue;
      }
      break;
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get("Location");
      if (!location) {
        throw new RemoteUploadError(502, "远程 URL 重定向缺少 Location 头");
      }
      const redirectCheck = validateRedirectLocation(location, currentUrl);
      if (!redirectCheck.ok) {
        throw new RemoteUploadError(400, `SSRF 防护：${redirectCheck.message}`);
      }
      currentUrl = redirectCheck.url;
      continue;
    }

    // 针对基础防盗链（403）：未指定自定义 Referer 时自动携带同源 Referer 重试 1 次
    if (response.status === 403 && !effectiveReferer && !triedSameOriginReferer && !signal.aborted) {
      void response.body?.cancel().catch(() => {});
      triedSameOriginReferer = true;
      effectiveReferer = `${currentUrl.origin}/`;
      hop -= 1;
      continue;
    }

    if (!allowPartial && (response.status === 206 || response.headers.has("Content-Range"))) {
      void response.body?.cancel().catch(() => {});
      throw new RemoteUploadError(502, "源站只返回了部分文件");
    }

    if (!response.ok && !(allowPartial && response.status === 206)) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 403) {
        throw new RemoteUploadError(
          403,
          "源站拒绝访问（HTTP 403，可能开启了防盗链，可在高级选项中填写 Referer 后重试）",
          { upstreamStatus: 403 }
        );
      }
      if (response.status === 404) {
        throw new RemoteUploadError(404, "远程文件不存在（HTTP 404）", { upstreamStatus: 404 });
      }
      throw new RemoteUploadError(
        502,
        `远程 URL 响应异常：${response.status} ${response.statusText}`,
        {
          upstreamStatus: response.status,
          retryable: [408, 429, 500, 502, 503, 504].includes(response.status),
        }
      );
    }
    return { response, finalUrl: currentUrl, effectiveReferer };
  }

  throw new RemoteUploadError(400, `重定向次数过多（最多 ${MAX_REDIRECTS} 次）`);
}

function tryRemoteByteReader(body) {
  if (!body || typeof ReadableStreamBYOBReader !== "function" ||
      typeof ReadableStreamBYOBReader.prototype.readAtLeast !== "function") return null;
  try {
    return body.getReader({ mode: "byob" });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
}

export async function* readRemoteChunks(response, options) {
  const maxBytes = options.maxBytes;
  const guestLimit = options.guestLimit;
  const totalBytes = options.totalBytes;
  const signal = options.signal;
  const withinIdleLimit = options.withinIdleLimit;
  const progressCallback = options.onProgress;
  const finishCallback = options.onEnd;
  const acceptRanges = Boolean(options.acceptRanges);
  const resumeUrl = options.resumeUrl || null;
  const resumeReferer = options.resumeReferer || "";
  const validator = options.validator || "";
  const resumeCallback = options.onResume || null;
  const wholeBody = options.wholeBody;
  const directReader = wholeBody && !acceptRanges && totalBytes > 0 ? tryRemoteByteReader(response.body) : null;
  let reader = directReader || response.body?.getReader();
  if (!reader) throw new RemoteUploadError(400, "源文件为空");

  const onAbort = () => { void reader?.cancel().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  let received = 0;
  let finished = false;
  let resumeAttempts = 0;
  let target;
  const finish = () => {
    finished = true;
    finishCallback(received);
    if (directReader) wholeBody.bytes = new Uint8Array(target);
  };

  const tryAutoResume = async () => {
    if (
      !acceptRanges ||
      !validator ||
      !resumeUrl ||
      totalBytes === null ||
      received <= 0 ||
      received >= totalBytes ||
      resumeAttempts >= MAX_RESUME_ATTEMPTS ||
      signal.aborted
    ) {
      return false;
    }
    resumeAttempts += 1;
    if (typeof resumeCallback === "function") {
      resumeCallback({ attempt: resumeAttempts, maxAttempts: MAX_RESUME_ATTEMPTS, receivedBytes: received, totalBytes });
    }
    try {
      await Promise.race([
        reader.cancel().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
      reader.releaseLock();
    } catch {
      // ignore release failure on broken reader
    }
    try {
      await sleepWithSignal(350 * resumeAttempts, signal);
      const resumed = await withinIdleLimit(() =>
        fetchRemote(resumeUrl, signal, {
          referer: resumeReferer,
          range: `bytes=${received}-`,
          ifRange: validator,
          allowPartial: true,
          retries: 1,
        })
      );
      if (resumed.response.status !== 206 || resumed.finalUrl.href !== resumeUrl.href ||
          normalizeRangeValidator(resumed.response.headers.get("ETag")) !== validator) {
        void resumed.response.body?.cancel().catch(() => {});
        return false;
      }
      const rangeInfo = parseContentRange(resumed.response.headers.get("Content-Range"));
      if (!rangeInfo || rangeInfo.start !== received || (rangeInfo.total !== null && rangeInfo.total !== totalBytes)) {
        void resumed.response.body?.cancel().catch(() => {});
        return false;
      }
      const nextReader = resumed.response.body?.getReader();
      if (!nextReader) return false;
      reader = nextReader;
      return true;
    } catch {
      return false;
    }
  };

  try {
    while (true) {
      let chunk;
      // 已收齐 Content-Length 声明的全部字节后，若源站延迟关闭 keep-alive 连接，
      // 仅给 1.5s 宽限期确认是否还有多余字节，超时则直接视为正常收尾，不再苦等 45s 误报 408 超时。
      if (totalBytes !== null && received === totalBytes) {
        let graceTimer = null;
        try {
          signal.throwIfAborted();
          const readPromise = directReader ? reader.read(new Uint8Array(1)) : reader.read();
          // 防止宽限期胜出后 reader.cancel() 触发的 readPromise rejection 成为未捕获异常
          readPromise.catch(() => {});
          const graceResult = await Promise.race([
            readPromise,
            new Promise((resolve) => {
              graceTimer = setTimeout(() => resolve({ __eofGrace: true }), EOF_GRACE_TIMEOUT_MS);
            }),
          ]);
          if (graceTimer !== null) clearTimeout(graceTimer);
          signal.throwIfAborted();
          if (graceResult?.__eofGrace) {
            finished = true;
            await Promise.race([
              reader.cancel().catch(() => {}),
              new Promise((resolve) => setTimeout(resolve, 100)),
            ]);
            finish();
            return;
          }
          chunk = graceResult;
        } catch {
          if (graceTimer !== null) clearTimeout(graceTimer);
          if (signal.aborted) throw new RemoteUploadError(408, "远程 URL 请求超时", { retryable: true });
          // 已拿到 100% 声明字节且仅在等待 EOF 时源站断连：视为完整接收
          finish();
          return;
        }
      } else {
        try {
          signal.throwIfAborted();
          chunk = await withinIdleLimit(() => {
            if (!directReader) return reader.read();
            target ??= new ArrayBuffer(totalBytes);
            return reader.read(new Uint8Array(target, received));
          });
          signal.throwIfAborted();
        } catch {
          if (signal.aborted) throw new RemoteUploadError(408, "远程 URL 请求超时", { retryable: true });
          if (await tryAutoResume()) continue;
          throw new RemoteUploadError(502, "远程文件读取中断", { retryable: true });
        }
      }

      if (chunk.done) {
        if (!received) {
          finished = true;
          throw new RemoteUploadError(400, "源文件为空");
        }
        if (totalBytes !== null && received < totalBytes) {
          if (await tryAutoResume()) continue;
          finished = true;
          throw new RemoteUploadError(502, "源文件实际大小与响应头不一致", { retryable: true });
        }
        if (totalBytes !== null && totalBytes !== received) {
          finished = true;
          throw new RemoteUploadError(502, "源文件实际大小与响应头不一致");
        }
        finish();
        return;
      }

      if (directReader && received < totalBytes) {
        // BYOB transfers the entire destination backing, including the prefix.
        target = chunk.value.buffer;
      }
      received += chunk.value.byteLength;
      if (received > guestLimit) throw guestSizeError(guestLimit);
      if (received > maxBytes) throw remoteSizeError(maxBytes);
      if (totalBytes !== null && received > totalBytes) {
        throw new RemoteUploadError(502, "源文件实际大小与响应头不一致");
      }
      if (chunk.value.byteLength) {
        progressCallback(received);
        if (!directReader) yield chunk.value;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!finished) onAbort();
    try {
      reader?.releaseLock();
    } catch {
      // ignore if stream is already errored/cancelled with pending read
    }
  }
}

/**
 * Optional ES2024 capabilities are scoped to this one feature-detected path.
 * A fixed-length backing from older runtimes is still valid.
 * @typedef {ArrayBuffer & {readonly resizable?:boolean,resize?(length:number):void,
 *   transferToFixedLength?(length:number):ArrayBuffer}} RemoteBacking
 */
export async function bufferRemoteFile(chunks, maxBytes, totalBytes, { growInPlace = false, wholeBody = null } = {}) {
  /** @type {ArrayBufferConstructor & {prototype:RemoteBacking,new(size:number,options:{maxByteLength:number}):ArrayBuffer}} */
  const BufferCtor = ArrayBuffer;
  let canResize = growInPlace && typeof BufferCtor.prototype.resize === "function" &&
    typeof BufferCtor.prototype.transferToFixedLength === "function";
  // A native reader supplies its existing exact backing only after EOF.
  // Allocate the portable buffer on demand if that reader is unavailable.
  let file = wholeBody ? null : new Uint8Array(totalBytes ?? 0);
  let size = 0;
  for await (const chunk of chunks) {
    file ??= new Uint8Array(totalBytes ?? 0);
    const required = size + chunk.byteLength;
    if (required > file.byteLength) {
      const capacity = Math.min(maxBytes, Math.max(required, file.byteLength * 2));
      let next;
      // Don't reserve the whole ceiling for many concurrent small, fragmented reads.
      if (canResize && size > 0 && size >= maxBytes / MAX_BUFFER_RESERVATION_RATIO) {
        try {
          /** @type {RemoteBacking} */
          const backing = file.buffer;
          if (backing.resizable) {
            backing.resize(capacity);
            next = file;
          } else {
            next = new Uint8Array(new BufferCtor(capacity, { maxByteLength: maxBytes }));
          }
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          canResize = false; // A refused reservation must not reject a file the old buffer could hold.
        }
      }
      next ??= new Uint8Array(capacity);
      if (next !== file) {
        next.set(file.subarray(0, size));
        file = next;
      }
    }
    file.set(chunk, size);
    size = required;
  }
  // Signing and PUT still receive an exact, fixed-length, replayable ArrayBuffer.
  if (wholeBody?.bytes) return wholeBody.bytes.buffer;
  file ??= new Uint8Array(totalBytes ?? 0);
  /** @type {RemoteBacking} */
  const backing = file.buffer;
  if (canResize && backing.resizable) return backing.transferToFixedLength(size);
  return size === file.byteLength ? file.buffer : file.buffer.slice(0, size);
}

export function remoteSizeError(maxBytes) {
  return new RemoteUploadError(413, `远程文件超过当前存储后端的 ${formatSize(maxBytes)} 转存上限。`);
}

export function guestSizeError(limit) {
  const error = new RemoteUploadError(413, `访客转存的文件不能超过 ${formatSize(limit)}。`);
  error.code = "GUEST_FILE_TOO_LARGE";
  return error;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
