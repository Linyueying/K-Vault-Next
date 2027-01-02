// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
/* Shared browser upload engine.
 *
 * Layered structure (zero runtime dependencies, no build step):
 *   1. Transport & stream primitives (xhrJson, fetchJson, readJson, readTransferEvents)
 *   2. Scheduling, retry, progress & concurrency primitives (retry, createPlan, runParts,
 *      createTaskScheduler, createRequestSemaphore, createR2UploadWindow)
 *   3. Shared file upload protocol (error/retry rules, SHA-256 fingerprinting, resume store,
 *      Telegram permit pacing & prehash lookahead, R2 adaptive multipart, direct + chunked)
 *   4. Admin files uploader (createAdminFilesUploader) built directly on layer 3 —
 *      never injects /assets/js/index.js or touches Vue.
 */

/**
 * @typedef {object} KVaultUploadXhrOptions
 * @property {typeof XMLHttpRequest} [XMLHttpRequest] - Alternate transport (e.g. a test double).
 * @property {string} [method] - Defaults to POST.
 * @property {Record<string, string | null | undefined>} [headers] - Empty values are not sent.
 * @property {Document | XMLHttpRequestBodyInit | null} [body]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 * @property {boolean} [withCredentials]
 * @property {(loaded: number, total: number) => void} [onProgress] - Computable totals only.
 * @property {(loaded: number) => void} [onBytes]
 * @property {() => void} [onSent] - Body sent, not a durable storage receipt.
 * @property {(xhr: XMLHttpRequest) => void} [onOpen] - Before sending the body.
 * @property {(xhr: XMLHttpRequest | null) => void} [onSettled]
 */

/** @typedef {{ status: number, ok: boolean, data: unknown, text: string, retryAfter: string | null }} KVaultUploadXhrResult */

/** @typedef {"telegram" | "r2" | "s3" | "discord" | "huggingface" | "webdav" | "github"} KVaultAdminUploadStorage */

/**
 * @typedef {object} KVaultAdminUploadNode
 * @property {KVaultAdminUploadStorage} id
 * @property {string} label
 * @property {number} maxBytes
 * @property {number} directThreshold
 * @property {boolean} supportsChunkUpload
 * @property {true} [streamDirect]
 */

/**
 * @typedef {object} KVaultAdminUploadProgress
 * @property {number} bytes
 * @property {number} totalBytes
 * @property {number} percent - At most 99 until a validated publication receipt.
 * @property {number} speedBps - File bytes per second, zero before sampling or during processing.
 * @property {boolean} bodySent
 * @property {"uploading" | "processing" | "success"} phase
 * @property {string} text
 */

/** @typedef {{ name: string, url: string, size: number }} KVaultAdminUploadResult */

/** @typedef {Error & {code?:unknown, status?:number, networkError?:boolean, isTimeout?:boolean, requireLogin?:boolean,
 * retryable?:boolean, directRejected?:boolean, upstreamStatus?:number, retryAfterMs?:number, longCooldown?:boolean}} UploadFault */
/** @typedef {typeof globalThis & {KVault?:Partial<KVaultClassicApi>, KVaultUploadMetrics?:Window['KVaultUploadMetrics']}} UploadGlobal */

(function (/** @type {UploadGlobal} */ scope) {
  "use strict";

  /** @typedef {{env?:Partial<UploadGlobal>, crypto?:Crypto, FormData?:typeof FormData, Blob?:typeof Blob, DOMException?:typeof DOMException,
   * fetch?:typeof fetch, document?:Document, kvault?:Partial<KVaultClassicApi>, getMetrics?:()=>Window['KVaultUploadMetrics']|null,
   * perfNow?:()=>number,dateNow?:()=>number,r2UploadWindow?:ReturnType<typeof createR2UploadWindow>|null,
   * withR2RequestSlot?:ReturnType<typeof createRequestSemaphore>, withTelegramSlot?:ReturnType<typeof createTelegramUploadWindow>['withSlot']}} UploaderOptions */

  const MB = 1024 * 1024;
  const MAX_TOTAL_CHUNKS = 256;
  const MIN_CHUNK_SIZE = 5 * MB;
  const ADMIN_UPLOAD_PATH = "/api/manage/upload/";
  const ADMIN_UPLOAD_MODES = new Set(["telegram", "r2", "s3", "discord", "huggingface", "webdav", "github"]);

  const DEFAULT_UPLOAD_LIMITS = Object.freeze({
    auto: Object.freeze({ maxBytes: 10 * 1024 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    telegram: Object.freeze({ maxBytes: 2 * 1024 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    r2: Object.freeze({ maxBytes: 10 * 1024 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    s3: Object.freeze({ maxBytes: 40 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    discord: Object.freeze({ maxBytes: 25 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    huggingface: Object.freeze({ maxBytes: 35 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
    github: Object.freeze({ maxBytes: 40 * MB, directThreshold: 20 * MB, supportsChunkUpload: true }),
  });

  // =========================================================================
  // Layer 1: Transport & Stream Primitives
  // =========================================================================

  /** @param {unknown} value @returns {value is Record<string, unknown>} */
  function hasFields(value) {
    return value !== null && (typeof value === "object" || typeof value === "function");
  }
  /** Read only; non-object JSON has none of the named protocol fields. @param {unknown} value */
  function responseFields(value) {
    return hasFields(value) ? value : {};
  }
  /** JS spread also keeps enumerable string/array indices in malformed 503 bodies.
   * @template T @param {T} value @param {string} code */
  function withResponseCode(value, code) { return { ...value, code }; }

  function transportError(kind) {
    /** @type {UploadFault} */
    const error = new Error(kind === "abort" ? "__ABORTED__" : kind === "timeout" ? "网络请求超时" : "网络连接失败，上传中断");
    if (kind === "timeout") error.isTimeout = true;
    if (kind === "network") error.networkError = true;
    return error;
  }

  /**
   * Resolves an HTTP response even when its status is an error. A setup,
   * network, timeout, or abort failure rejects instead. Validate the
   * untrusted JSON payload before treating it as an upload receipt.
   * @param {string | URL} url
   * @param {KVaultUploadXhrOptions} [options]
   * @returns {Promise<KVaultUploadXhrResult> & { _xhr: XMLHttpRequest | null }}
   */
  function xhrJson(url, options = {}) {
    let xhr = null, settled = false, abort = null;
    /** @type {Promise<KVaultUploadXhrResult>} */
    const promise = new Promise((resolve, reject) => {
      const signal = options.signal;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        if (signal && abort) signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result);
      };
      if (signal?.aborted) return finish(transportError("abort"));
      try {
        const Xhr = options.XMLHttpRequest || scope.XMLHttpRequest;
        xhr = new Xhr();
        xhr.open(options.method || "POST", url);
        // Same-origin cookies are governed by the browser; this only enables
        // credentials on a cross-origin request for existing authorized users.
        if (options.withCredentials) xhr.withCredentials = true;
        for (const [key, value] of Object.entries(options.headers || {})) {
          if (value !== undefined && value !== null && value !== "") xhr.setRequestHeader(key, value);
        }
        if (options.timeoutMs > 0) xhr.timeout = options.timeoutMs;
        const progress = (e, sent) => {
          if (settled) return;
          options.onBytes?.(e.loaded);
          if (sent) options.onSent?.();
          if (e.lengthComputable) options.onProgress?.(e.loaded, e.total);
        };
        if (xhr.upload && (options.onProgress || options.onBytes || options.onSent)) {
          xhr.upload.onprogress = e => progress(e, false);
          xhr.upload.onload = e => progress(e, true);
        }
        xhr.onload = () => {
          const text = xhr.responseText || "";
          let data = null, retryAfter = null;
          try { data = JSON.parse(text); } catch {}
          try { retryAfter = xhr.getResponseHeader("Retry-After"); } catch {}
          finish(null, { status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data, text, retryAfter });
        };
        xhr.onerror = () => finish(transportError("network"));
        xhr.ontimeout = () => finish(transportError("timeout"));
        xhr.onabort = () => finish(transportError("abort"));
        abort = () => {
          try { xhr.abort(); } catch {}
          finish(transportError("abort"));
        };
        signal?.addEventListener("abort", abort, { once: true });
        options.onOpen?.(xhr);
        if (signal?.aborted) return abort();
        xhr.send(options.body);
      } catch (error) { finish(error); }
    });
    const pending = Object.assign(promise, { _xhr: xhr });
    if (options.onSettled) {
      const done = () => options.onSettled(xhr);
      promise.then(done, done).catch(() => {});
    }
    return pending;
  }

  async function readJson(response) {
    try { return await response.json(); }
    catch (error) {
      if (!response.ok) return null;
      if (error.name === "SyntaxError") {
        throw Object.assign(new Error("上传服务响应不完整"), { retryable: true });
      }
      throw error;
    }
  }

  // A slow finalization is not a failed provider write. Bound headers AND
  // body parsing, and distinguish an explicit cancellation from the deadline.
  function controlTimeoutMs(operation, backend) {
    if (operation === "complete") {
      if (backend === "telegram") return 90000;
      if (backend === "r2" || backend === "s3-native") return 120000;
      return 240000; // staged backends may still have to stream to the provider
    }
    return operation === "resume" ? 45000 : 30000;
  }

  function isUnknownResult(error) {
    return ["UPLOAD_RESULT_UNKNOWN", "TG_RESULT_UNKNOWN", "R2_FINALIZATION_PENDING"].includes(error?.code);
  }

  function unknownCompletion() {
    return Object.assign(new Error("无法确认上传结果，已保留原任务，请先核对文件列表。"), {
      code: "UPLOAD_RESULT_UNKNOWN", retryable: false,
    });
  }

  /**
   * Fetches and parses a control response. If a deadline is set, it covers
   * both headers and parsing; an HTTP failure is not itself a rejected fetch.
   * @template [T=unknown]
   * @param {RequestInfo | URL} url
   * @param {{ request?: RequestInit, timeoutMs?: number, parse?: (response: Response) => T | PromiseLike<T>, fetcher?: typeof fetch }} [options]
   * @returns {Promise<{ response: Response, data: T }>}
   */
  async function fetchJson(url, options = {}) {
    const { request = {}, timeoutMs, parse = readJson, fetcher = scope.fetch } = options;
    const signal = request.signal;
    if (signal?.aborted) throw signal.reason || transportError("abort");
    const read = async req => {
      const response = await fetcher(url, req);
      return { response, data: await parse(response) };
    };
    if (!(timeoutMs > 0)) return read(request);
    const controller = new AbortController();
    let timer, rejectWait;
    const interrupted = new Promise((_, reject) => { rejectWait = reject; });
    const cancel = reason => {
      rejectWait(reason);
      controller.abort(reason);
    };
    const onAbort = () => cancel(signal.reason || transportError("abort"));
    try {
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => cancel(transportError("timeout")), timeoutMs);
      return await Promise.race([interrupted, read({ ...request, signal: controller.signal })]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Reads bounded newline-delimited transfer events until the first result.
   * A closed stream without a result is an unknown outcome, not a receipt.
   * @param {Response} response
   * @param {{ onEvent?: (event: { type: string } & Record<string, unknown>) => void, missingBody?: string, missingResult?: string, invalidEvent?: string }} [options]
   * @returns {Promise<{ type: "result" } & Record<string, unknown>>}
   */
  async function readTransferEvents(response, { onEvent, missingBody, missingResult, invalidEvent } = {}) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error(missingBody || "浏览器无法读取转存进度。");
    const decoder = new TextDecoder();
    const maxEventChars = 1024 * 1024;
    let carry = "", done = false;
    const invalid = () => new Error(invalidEvent || "转存流响应异常中断，请点击重试。");
    function consume(line) {
      if (line.length > maxEventChars) throw invalid();
      if (!line.trim()) return null;
      let event;
      try { event = JSON.parse(line); } catch { throw invalid(); }
      if (!event || typeof event !== "object" || typeof event.type !== "string") throw invalid();
      if (event.type === "result") return event;
      onEvent?.(event);
      return null;
    }
    try {
      for (;;) {
        const step = await reader.read();
        done = step.done;
        carry += decoder.decode(step.value, { stream: !done });
        let start = 0, next;
        while ((next = carry.indexOf("\n", start)) !== -1) {
          const result = consume(carry.slice(start, next));
          if (result) return result;
          start = next + 1;
        }
        carry = carry.slice(start);
        if (carry.length > maxEventChars) throw invalid();
        if (done) {
          const result = consume(carry);
          if (result) return result;
          throw new Error(missingResult || "转存连接已断开，无法确认文件是否已保存。");
        }
      }
    } finally {
      if (!done) Promise.resolve(reader.cancel()).catch(() => {});
      reader.releaseLock();
    }
  }

  // =========================================================================
  // Layer 2: Progress, Concurrency, Retry & Chunk Plan Primitives
  // =========================================================================

  function computeUploadedBytes(doneSet, chunkSize, fileSize) {
    if (!doneSet || !chunkSize || !fileSize) return 0;
    let total = 0;
    const seen = new Set();
    for (const idx of doneSet) {
      if (!Number.isInteger(idx) || idx < 0 || seen.has(idx)) continue;
      const start = idx * chunkSize;
      if (start >= fileSize) continue;
      seen.add(idx);
      total += Math.min(chunkSize, fileSize - start);
    }
    return Math.min(fileSize, total);
  }

  function scaleProgress(loaded, total, bytes) {
    if (!(total > 0) || !(bytes > 0)) return 0;
    return Math.min(bytes, Math.max(0, Math.round(bytes * (Number(loaded) || 0) / total)));
  }

  function computeProgressPercent(displayBytes, fileSize) {
    if (!fileSize || fileSize <= 0) return 0;
    const clamped = Math.max(0, Math.min(fileSize, Number(displayBytes) || 0));
    return Math.min(99, Math.round((clamped / fileSize) * 99));
  }

  // A task owns its slot through all async cleanup. The page selects eligible
  // tasks and pool limits; changing a visible phase cannot release a slot.
  function createTaskScheduler(pick, run) {
    const active = new Set();
    let idle, resolveIdle, rejectIdle, failure;
    async function execute(task) {
      try {
        await run(task);
      } catch (error) {
        failure ??= { error };
        // Release the slot outside the selecting pump's call stack even when run throws synchronously.
        await Promise.resolve();
      } finally {
        active.delete(task);
        pump();
      }
    }
    function pump() {
      if (!idle) idle = new Promise((resolve, reject) => { resolveIdle = resolve; rejectIdle = reject; });
      const drained = idle;
      try {
        let next;
        while (!failure && (next = pick(active))) {
          if (active.has(next)) throw new Error("任务已在运行");
          active.add(next);
          void execute(next);
        }
      } catch (error) {
        failure ??= { error };
      }
      if (!active.size) {
        if (failure) rejectIdle(failure.error);
        else resolveIdle();
        idle = failure = null;
      }
      return drained;
    }
    return pump;
  }

  function createRequestSemaphore(limit) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("并发上限无效");
    const gate = createRequestGate(active => active.size < limit);
    return (signal, request) => gate(signal, () => request());
  }

  // FIFO, including when a waiting request needs exclusive access. Reserve
  // synchronously before waking a waiter so another caller cannot jump ahead.
  function createRequestGate(canStart) {
    const active = new Set();
    const waiting = [];
    function pump() {
      while (waiting.length && canStart(active, waiting[0].entry)) waiting.shift().grant();
    }

    return async function withSlot(signal, request, entry = {}) {
      signal?.throwIfAborted();
      if (!waiting.length && canStart(active, entry)) active.add(entry);
      else await new Promise((resolve, reject) => {
        const waiter = { entry, grant() {
          signal?.removeEventListener("abort", cancel);
          active.add(entry);
          resolve();
        } };
        const cancel = () => {
          const index = waiting.indexOf(waiter);
          if (index >= 0) waiting.splice(index, 1);
          reject(signal.reason || transportError("abort"));
          pump();
        };
        waiting.push(waiter);
        signal?.addEventListener("abort", cancel, { once: true });
      });
      try {
        signal?.throwIfAborted();
        return await request(entry, pump);
      } finally {
        active.delete(entry);
        pump();
      }
    };
  }

  // Only raw direct uploads can grow past two outstanding replies. Every
  // upload.load still releases at most one body, and the FIFO gate also owns
  // exclusive URL requests and adjacent parts of a single multipart upload.
  function createTelegramUploadWindow(dateNow) {
    const BASE = 2, MAX = 6, BYTE_LIMIT = 40 * MB;
    let cooldownUntil = 0, serialUntil = 0, nextStart = 0;
    let depth = BASE, samples = 0, sampledAt = 0, penaltyUntil = 0;

    /** @returns {number} Task budget for a run of eligible workspace files. */
    function directLimit() {
      if (dateNow() - sampledAt > 60000) { depth = BASE; samples = 0; }
      return depth;
    }

    function sampleReply(start, sent, receipt, bytes) {
      if (sent == null || start < penaltyUntil || receipt?.error ||
          typeof receipt?.src !== "string" || !receipt.src.startsWith("/file/") || receipt.src.length <= 6 ||
          [receipt.size, receipt.fileSize].some(size => size != null && size !== bytes)) return;
      const now = dateNow();
      const capacity = directLimit();
      sampledAt = now;
      // Grow only when another body fits inside the observed reply latency.
      // A floor on the sample keeps tiny bodies from opening the whole window.
      const interval = Math.max(500, sent - start);
      const target = Math.min(MAX, 1 + Math.ceil((now - sent) / interval));
      if (target <= capacity) {
        samples = 0;
        depth = Math.max(BASE, target);
      } else if (++samples >= 2) {
        depth++;
        samples = 0;
      }
    }

    const gate = createRequestGate((active, next) => {
      if (!active.size) return true;
      const [previous] = active;
      if (dateNow() < serialUntil) return false;
      if (next.pipeline?.enabled) return active.size === 1 && next.pipeline === previous.pipeline;
      if (!next.overlap || active.size >= directLimit()) return false;
      let bytes = next.streamBytes;
      for (const entry of active) {
        if (entry.sentAt == null || (active.size >= BASE && (!next.streamBytes || !entry.streamBytes))) return false;
        bytes += entry.streamBytes;
      }
      return bytes <= BYTE_LIMIT;
    });
    /**
     * @template T
     * @param {AbortSignal} signal
     * @param {(bodySent?: () => void) => Promise<T>} request Notify only on XHR upload.load.
     * @param {{direct?: boolean, overlap?: boolean, streamBytes?: number, pipeline?: {enabled: boolean},
     *   onWait?: (seconds: number) => void, measureWait?: (run: () => Promise<void>) => Promise<void>}} [options]
     * @returns {Promise<T>}
     */
    function withSlot(signal, request, { direct = false, overlap = false, streamBytes = 0, pipeline, onWait, measureWait } = {}) {
      return gate(signal, async (entry, pump) => {
        const wait = Math.max(cooldownUntil, nextStart) - dateNow();
        if (direct && wait > 0) {
          if (wait > 300000) throw uploadResponseError(429, { code: "TG_RATE_LIMITED", retryable: true }, "Telegram 长时间频控", wait);
          const sleep = () => sleepWithSignal(wait, signal, onWait, dateNow);
          await (measureWait ? measureWait(sleep) : sleep());
          signal?.throwIfAborted();
        }
        const start = dateNow();
        if (streamBytes && start < serialUntil) nextStart = Math.min(serialUntil, start + 3200);
        try {
          const result = await request(entry.overlap ? () => {
            entry.sentAt ??= dateNow();
            pump();
          } : undefined);
          if (streamBytes && Array.isArray(result)) sampleReply(start, entry.sentAt, result[0], streamBytes);
          return result;
        } catch (error) {
          // Record the refusal before releasing the slot. A second in-flight
          // reply must never shorten a FloodWait or immediately open two slots.
          if (isRateLimitError(error)) {
            cooldownUntil = Math.max(cooldownUntil, dateNow() + (error.retryAfterMs || 5000));
            serialUntil = cooldownUntil + 60000;
          }
          if (streamBytes || isRateLimitError(error)) {
            depth = BASE;
            samples = 0;
            penaltyUntil = Math.max(serialUntil, dateNow() + 60000);
          }
          throw error;
        }
      }, { overlap: direct && overlap, streamBytes, pipeline });
    }
    return { withSlot, directLimit };
  }

  // One admission window for the whole page, not one per file. Only opted-in
  // native multipart requests provide evidence for raising the old two-slot cap.
  function createR2UploadWindow(now = () => scope.performance.now()) {
    const BASE = 2, MAX = 4, BYTE_LIMIT = 128 * MB;
    const active = new Set(), waiting = [], remoteDrains = new Set();
    let bytes = 0, cap = BASE, generation = 0, sample = null, trial = null;
    let nextProbeAt = 0, penaltyUntil = 0, remoteTransfers = 0;

    function setCap(value) {
      cap = value;
      generation++;
      sample = null;
    }

    function sampleFullWindow() {
      const t = now();
      if (remoteTransfers || active.size !== cap || cap < BASE || t < nextProbeAt ||
          [...active].some(request => !request.adaptive || request.generation !== generation)) return;
      if (!sample || (sample.underfilledAt !== null && t - sample.underfilledAt > 250)) {
        sample = { started: t, acknowledged: 0, bytes: 0, maxPart: 0, underfilledAt: null };
      }
      sample.underfilledAt = null;
      for (const request of active) sample.maxPart = Math.max(sample.maxPart, request.bytes);
    }

    function noteReceipt(request, acknowledged) {
      if (!sample || !request.adaptive || request.generation !== generation) return;
      const t = now();
      if (!acknowledged || (sample.underfilledAt !== null && t - sample.underfilledAt > 250)) {
        sample = null;
        return;
      }
      const elapsed = t - sample.started;
      sample.acknowledged++;
      sample.bytes += request.bytes;
      if (sample.acknowledged < 2 * cap || elapsed < 500) return;
      const rate = sample.bytes / elapsed;
      if (trial && rate < trial.rate * 1.15) {
        const previousCap = trial.cap;
        trial = null;
        nextProbeAt = now() + 30000;
        setCap(previousCap);
        return;
      }
      if (cap < MAX && sample.maxPart * (cap + 1) <= BYTE_LIMIT) {
        trial = { cap, rate };
        setCap(cap + 1);
      } else {
        trial = sample = null;
      }
    }

    function noteFailure(request, error) {
      if (!request.adaptive || request.signal?.aborted) return;
      const status = Number(error?.status);
      if (!(status === 429 || status === 408 || status >= 500 || error?.retryable || error?.isTimeout || error?.networkError)) return;
      const delay = Math.min(300000, Math.max(5000, Number(error?.retryAfterMs) || 0));
      penaltyUntil = Math.max(penaltyUntil, now() + delay);
      nextProbeAt = Math.max(nextProbeAt, penaltyUntil);
      trial = null;
      setCap(1);
    }

    function pump() {
      if (cap < BASE && now() >= penaltyUntil) setCap(BASE);
      while (waiting.length) {
        // FIFO: a normal direct/range request keeps its original two-slot
        // admission and cannot be starved by trying an extra multipart lane.
        const next = waiting[0];
        const requestCap = next.adaptive && !remoteTransfers ? cap : Math.min(BASE, cap);
        if (active.size >= requestCap || bytes + next.bytes > BYTE_LIMIT) break;
        waiting.shift();
        next.signal?.removeEventListener("abort", next.cancel);
        if (next.signal?.aborted) { next.reject(next.signal.reason || transportError("abort")); continue; }
        next.generation = generation;
        if (!next.adaptive) sample = null;
        active.add(next);
        bytes += next.bytes;
        sampleFullWindow();
        next.resolve();
      }
    }

    async function withSlot(signal, request, size, adaptive = false) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(size) || size < 0 || size > BYTE_LIMIT) throw new RangeError("R2 请求超过并发字节预算");
      const entry = { signal, bytes: size, adaptive: adaptive === true };
      await new Promise((resolve, reject) => {
        Object.assign(entry, { resolve, reject, cancel() {
          const index = waiting.indexOf(entry);
          if (index !== -1) waiting.splice(index, 1);
          reject(signal.reason || transportError("abort"));
          pump();
        } });
        signal?.addEventListener("abort", entry.cancel, { once: true });
        waiting.push(entry);
        pump();
      });
      let acknowledged = false;
      try {
        signal?.throwIfAborted();
        const result = await request(() => { acknowledged = true; });
        noteReceipt(entry, acknowledged);
        return result;
      } catch (error) {
        noteFailure(entry, error);
        throw error;
      } finally {
        active.delete(entry);
        bytes -= size;
        if (active.size <= BASE) for (const drained of remoteDrains) drained();
        if (sample?.underfilledAt === null && active.size < cap) sample.underfilledAt = now();
        if (!active.size && !waiting.length) {
          // Do not inherit an unproven lane count across idle uploads.
          trial = null;
          setCap(now() < penaltyUntil ? 1 : BASE);
        }
        pump();
      }
    }

    // A single-request URL transfer can choose R2 server-side, but its bodies
    // are not browser parts and their acknowledgments are not visible here.
    // Keep the original two-browser-slot behavior while it might use R2.
    async function withRemoteTransfer(signal, request) {
      signal?.throwIfAborted();
      remoteTransfers++;
      trial = null;
      setCap(Math.min(cap, BASE));
      try {
        if (active.size > BASE) await new Promise((resolve, reject) => {
          const remove = () => {
            signal?.removeEventListener("abort", abort);
            remoteDrains.delete(drained);
          };
          const drained = () => { remove(); resolve(); };
          const abort = () => { remove(); reject(signal.reason || transportError("abort")); };
          signal?.addEventListener("abort", abort, { once: true });
          remoteDrains.add(drained);
        });
        signal?.throwIfAborted();
        return await request();
      } finally {
        remoteTransfers--;
        pump();
      }
    }

    return Object.freeze({ withSlot, withRemoteTransfer, snapshot: () => ({ cap, active: active.size, bytes }) });
  }

  /**
   * "again" is reserved for reconnect/transport probes and doesn't consume an
   * online attempt. The adapter decides, and may veto even a nominal 5xx.
   * @template T
   * @param {(attempt: number) => T | PromiseLike<T>} operation
   * @param {{
   *   maxAttempts: number,
   *   assertActive?: () => void,
   *   onFailure?: (error: unknown, state: { attempt: number, remaining: number }) =>
   *     "again" | "retry" | void | PromiseLike<"again" | "retry" | void>
   * }} options
   * @returns {Promise<T>}
   */
  async function retry(operation, { maxAttempts, assertActive, onFailure }) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("尝试次数无效");
    let attempt = 1;
    for (;;) {
      assertActive?.();
      try { return await operation(attempt); }
      catch (error) {
        assertActive?.();
        const decision = await onFailure?.(error, {
          attempt, remaining: maxAttempts - attempt,
        });
        if (decision === "again") continue;
        if (decision !== "retry" || attempt >= maxAttempts) throw error;
        attempt++;
      }
    }
  }

  function createPlan({ size, partSize, totalParts, confirmed }) {
    if (!Number.isSafeInteger(size) || size <= 0 ||
        !Number.isSafeInteger(partSize) || partSize <= 0 ||
        !Number.isSafeInteger(totalParts) || totalParts < 1 || totalParts > 10000 ||
        totalParts !== Math.ceil(size / partSize)) throw new Error("服务端分片配置无效。");
    const done = new Set();
    for (const index of confirmed || []) {
      if (Number.isInteger(index) && index >= 0 && index < totalParts) done.add(index);
    }
    return {
      size, partSize, totalParts, done,
      range(index) {
        if (!Number.isInteger(index) || index < 0 || index >= totalParts) throw new RangeError("分片编号无效");
        const start = index * partSize, end = Math.min(size, start + partSize);
        return { index, number: index + 1, start, end, size: end - start };
      },
    };
  }

  // Only a validated adapter receipt becomes a durable checkpoint. In-flight
  // progress is bounded independently for each slot and discarded on retry.
  // A real failure stops assigning new work but waits for active requests to
  // settle so accepted late receipts remain available for resume.
  async function runParts(plan, options) {
    const { done } = plan, transmitting = new Map();
    const pending = Array.from({ length: plan.totalParts }, (_, i) => i).filter(i => !done.has(i));
    const concurrency = Math.max(1, Math.min(pending.length, Number.isInteger(options.concurrency) ? options.concurrency : 1, 16));
    let cursor = 0, error, failed = false;
    let confirmedBytes = computeUploadedBytes(done, plan.partSize, plan.size);
    const snapshot = () => {
      const pendingBytes = [...transmitting.values()].reduce((sum, n) => sum + n, 0);
      return {
        confirmedBytes, displayBytes: Math.min(plan.size, confirmedBytes + pendingBytes),
        confirmedParts: done.size, totalParts: plan.totalParts, totalBytes: plan.size,
      };
    };
    const notify = (part) => options.onProgress?.(snapshot(), part);
    notify(null);
    const active = () => options.shouldContinue?.() !== false;
    async function worker() {
      while (!failed && cursor < pending.length && active()) {
        const part = plan.range(pending[cursor++]);
        const turn = options.pipeline?.next();
        let writing = true;
        const report = (rawBytes) => {
          if (!writing || !active() || done.has(part.index)) return;
          const bytes = Math.min(part.size, Math.max(0, Number(rawBytes) || 0));
          if ((transmitting.get(part.index) || 0) === bytes) return;
          transmitting.set(part.index, bytes);
          notify(part);
        };
        try {
          if (turn?.previous && !await turn.previous.ready) return;
          const result = await options.send(part, { report, reset: () => report(0), snapshot, canRetry: () => !failed && active(), turn });
          if (result === SKIP_PART) continue;
          if (turn?.previous && !await turn.previous.confirmed) return;
          options.assertActive?.();
          if (done.has(part.index)) continue;
          done.add(part.index);
          confirmedBytes += part.size;
          transmitting.delete(part.index);
          options.onConfirmed?.(part, result, snapshot());
        } catch (err) {
          if (!failed) { failed = true; error = err; }
        } finally {
          turn?.finish(done.has(part.index));
          const changed = transmitting.delete(part.index);
          writing = false;
          if (changed || done.has(part.index)) notify(part);
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (failed) throw error;
    return { ...snapshot(), complete: done.size === plan.totalParts };
  }

  // Explicit halt for range-fallback/AirDrop adapters, never an ACK.
  const SKIP_PART = Symbol("upload-part-skipped");

  // =========================================================================
  // Layer 3: Shared File Upload Protocol Helpers & Unified Executor
  // =========================================================================

  /** @param {unknown} data @param {string} fallback
   * @param {Pick<Partial<KVaultClassicApi>, 'errorMessage'>} [kvault] */
  function formatErrorMessage(data, fallback, kvault) {
    const helper = kvault?.errorMessage || scope.KVault?.errorMessage;
    if (typeof helper === "function") return helper(data, fallback);
    const fields = responseFields(data);
    const nested = responseFields(fields.error);
    if (typeof fields.error === "string" && fields.error) return fields.error;
    if (typeof nested.message === "string" && nested.message) return nested.message;
    if (typeof fields.message === "string" && fields.message) return fields.message;
    return fallback;
  }

  /** @param {number} status @param {unknown} data @param {string} fallback
   * @param {number} [retryAfterMs] @param {Pick<Partial<KVaultClassicApi>, 'errorMessage'>} [kvault] */
  function uploadResponseError(status, data, fallback, retryAfterMs = 0, kvault) {
    /** @type {UploadFault} */
    const error = new Error(formatErrorMessage(data, fallback, kvault));
    const fields = responseFields(data);
    error.status = status;
    error.code = fields.code || responseFields(fields.error).code;
    error.requireLogin = fields.requireLogin === true;
    error.retryable = fields.retryable === true;
    error.isTimeout = fields.timedOut === true;
    if (typeof fields.upstreamStatus === "number" && Number.isInteger(fields.upstreamStatus)) error.upstreamStatus = fields.upstreamStatus;
    const bodyRetrySec = Number(fields.retryAfter);
    const bodyRetryMs = Number.isFinite(bodyRetrySec) && bodyRetrySec > 0
      ? Math.min(3600000, Math.round(bodyRetrySec * 1000))
      : 0;
    const effectiveRetryMs = Math.max(Number(retryAfterMs) || 0, bodyRetryMs);
    if (Number.isFinite(effectiveRetryMs) && effectiveRetryMs > 0) error.retryAfterMs = effectiveRetryMs;
    // A generic 429 (including an older server) is enough to slow the queue,
    // but only a matching refusal and Retry-After may replay a direct write.
    if (status === 429 && fields.code === "TG_RATE_LIMITED" && fields.directRejected === true &&
        error.retryable && !error.requireLogin && !error.isTimeout && fields.ok !== true && fields.success !== true &&
        fields.result == null && fields.src == null && Number.isSafeInteger(fields.retryAfter) &&
        bodyRetrySec > 0 && bodyRetrySec <= 300 && retryAfterMs === bodyRetryMs) error.directRejected = true;
    return error;
  }

  function parseRetryAfterMs(headerVal, maxMs = 3600000, nowFn = () => Date.now()) {
    if (!headerVal) return 0;
    const raw = String(headerVal).trim();
    if (!raw) return 0;
    const cap = Math.max(1000, Number(maxMs) || 3600000);
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.min(cap, Math.round(secs * 1000));
    const ts = Date.parse(raw);
    if (Number.isFinite(ts)) return Math.min(cap, Math.max(0, ts - nowFn()));
    return 0;
  }

  function isRateLimitError(err) {
    if (!err) return false;
    return err.code === "TG_RATE_LIMITED" || Number(err.status) === 429;
  }

  function formatRetryReason(err) {
    if (!err) return "传输中断";
    if (isRateLimitError(err)) return "触发频控";
    if (err.code === "PREPARE_REQUIRED") return "发送许可已失效";
    if (err.code === "TG_PART_RECEIPT_UNCONFIRMED") return "Telegram 已接收，存储回执未确认";
    if (err.isTimeout) return "请求超时";
    if (err.networkError) return "网络波动";
    const status = Number(err.status);
    if (Number.isFinite(status) && status >= 500) return "服务端繁忙";
    return "传输中断";
  }

  function describeChunkFailure(err) {
    const details = [formatRetryReason(err)];
    if (err?.status) details.push(`HTTP ${err.status}`);
    if (err?.code) details.push(err.code);
    if (err?.upstreamStatus) details.push(`上游 HTTP ${err.upstreamStatus}`);
    return details.join(" · ");
  }

  function isUploadExpiredError(err) {
    if (!err) return false;
    return err.code === "R2_UPLOAD_EXPIRED" || err.code === "UPLOAD_NOT_FOUND" || err.code === "UPLOAD_EXPIRED";
  }

  function isTransientUploadError(err) {
    if (!err) return false;
    const msg = String(err.message || "");
    if (msg === "__ABORTED__") return false;
    if (isUploadExpiredError(err) || isUnknownResult(err)) return false;
    if (err.requireLogin) return false;
    const code = String(err.code || "");
    if (code.startsWith("GUEST_")) return false;
    if (code === "DAILY_LIMIT_EXCEEDED" || code === "CONCURRENT_LIMIT_EXCEEDED" || code === "SLUG_CONFLICT") {
      return false;
    }
    if (err.retryable === true || err.isTimeout === true || err.networkError === true) return true;
    if (
      code === "R2_PART_RETRY" ||
      code === "R2_COMPLETE_RETRY" ||
      code === "R2_HEAD_RETRY" ||
      code === "TG_RATE_LIMITED" ||
      code === "TG_PART_RETRY"
    ) return true;
    const status = Number(err.status);
    if (Number.isFinite(status) && status > 0) {
      return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
    }
    return true;
  }

  function computeRetryDelay(attempt, baseMs = 500, maxMs = 15000, retryAfterMs = 0) {
    const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, (attempt || 1) - 1)));
    const floor = Math.min(200, exp);
    const jittered = floor + Math.floor(Math.random() * Math.max(1, exp - floor));
    const explicitMs = Number(retryAfterMs) || 0;
    if (explicitMs > 0) {
      // Explicit Retry-After (e.g. Telegram FloodWait 45~300s) is never truncated to 30s,
      // and adds +0.6~1.5s positive jitter to avoid colliding with clock skew.
      const safeAfter = Math.min(300000, explicitMs) + 600 + Math.floor(Math.random() * 900);
      return Math.min(305000, Math.max(jittered, safeAfter));
    }
    return Math.min(30000, jittered);
  }

  function estimateTimeout(bytes, observedBps, minTimeoutMs = 30000) {
    const b = Number(bytes) || 0;
    const bps = Number(observedBps) || 0;
    const floorMs = Math.min(300000, Math.max(30000, Number(minTimeoutMs) || 30000));
    if (bps > 16 * 1024 && b > 0) {
      const expectedMs = (b / bps) * 1000;
      return Math.min(300000, Math.max(floorMs, Math.round(expectedMs * 3 + 20000)));
    }
    const mb = b / MB;
    return Math.min(300000, Math.max(floorMs, Math.round(30000 + mb * 2000)));
  }

  function getUploadLimit(storageMode, remoteLimits) {
    const base = DEFAULT_UPLOAD_LIMITS[storageMode] || DEFAULT_UPLOAD_LIMITS.telegram;
    const remote = remoteLimits?.[storageMode];
    return { ...base, ...(remote || {}) };
  }

  /**
   * Keep queue admission, checkpoint setup and the actual transport in sync.
   * An existing session still takes precedence if the threshold has changed.
   * @param {number} size File size in bytes
   * @param {{supportsChunkUpload: boolean, directThreshold: number}} limit
   * @param {string | null} [uploadId] Pinned session, if any
   * @param {number} [directThreshold] Optional per-task threshold in bytes
   * @returns {boolean}
   */
  function usesChunkedUpload(size, limit, uploadId, directThreshold) {
    return Boolean(uploadId || (limit.supportsChunkUpload && size > (directThreshold || limit.directThreshold || 20 * MB)));
  }

  async function hashFileBlob(blob, cryptoApi = scope.crypto) {
    const hash = await cryptoApi.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function computeFileId(file, hashBlob = hashFileBlob, BlobCtor = scope.Blob) {
    const sampleSize = MB;
    const starts = file.size < 3 * sampleSize
      ? [0]
      : [0, Math.floor((file.size - sampleSize) / 2), file.size - sampleSize];
    const samples = [];
    for (const start of starts) {
      const end = file.size < 3 * sampleSize ? file.size : start + sampleSize;
      samples.push(await hashBlob(file.slice(start, end)));
    }
    const metadata = JSON.stringify([file.name, file.size, file.lastModified, samples]);
    return `sha256-sample-v1-${await hashBlob(new BlobCtor([metadata]))}`;
  }

  function createPartHasher() {
    /** @type {Promise<unknown>} */
    let tail = Promise.resolve();
    return function queueHash(blob, assertActive, hashBlob = hashFileBlob) {
      const result = tail.then(() => {
        assertActive?.();
        return hashBlob(blob);
      });
      tail = result.catch(() => {});
      return result;
    };
  }

  function createResumeStore(namespace = "chunkResume:", getStorage = () => scope.localStorage, nowFn = () => Date.now()) {
    const prefix = namespace || "chunkResume:";
    const keyOf = fileId => prefix + fileId;
    return {
      key: keyOf,
      read(fileId) {
        if (!fileId) return null;
        try {
          const storage = getStorage();
          const raw = storage?.getItem(keyOf(fileId));
          if (!raw) return null;
          const s = JSON.parse(raw);
          if (!s || !s.uploadId || !s.ts || nowFn() - s.ts > 7 * 864e5) {
            storage.removeItem(keyOf(fileId));
            return null;
          }
          return s;
        } catch { return null; }
      },
      write(fileId, state) {
        if (!fileId) return;
        let storage;
        try { storage = getStorage(); } catch { return; }
        if (!storage) return;
        const payload = JSON.stringify(Object.assign({ ts: nowFn() }, state));
        try { storage.setItem(keyOf(fileId), payload); }
        catch {
          try {
            const keys = Object.keys(storage).filter(k => k.startsWith(prefix));
            keys.sort((a, b) => (JSON.parse(storage.getItem(a) || "{}").ts || 0) - (JSON.parse(storage.getItem(b) || "{}").ts || 0))
              .slice(0, Math.ceil(keys.length / 2))
              .forEach(k => storage.removeItem(k));
            storage.setItem(keyOf(fileId), payload);
          } catch {}
        }
      },
      clear(fileId) {
        if (!fileId) return;
        try { getStorage()?.removeItem(keyOf(fileId)); } catch {}
      },
    };
  }

  // Only a sampled, original native S3 session can be looked up after an
  // operator lowers the capability. The server still validates the owner,
  // folder, digest and contract; this is not a permit for a fresh upload.
  function matchesNativeS3Resume(saved, file, fileId) {
    return Boolean(saved?.mode === "s3" && /^53[a-f0-9]{32}$/.test(saved.uploadId) &&
      /^sha256-sample-v1-[a-f0-9]{64}$/.test(fileId) &&
      saved.fileName === file.name && saved.size === file.size);
  }

  async function sleepWithSignal(ms, signal, onTick = null, clock = () => Date.now(), DOMExceptionCtor = scope.DOMException) {
    const abortError = () => typeof DOMExceptionCtor === "function"
      ? new DOMExceptionCtor("Aborted", "AbortError")
      : Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (ms <= 0) return;
    if (signal?.aborted) throw abortError();
    const deadline = clock() + ms;
    while (clock() < deadline) {
      if (signal?.aborted) throw abortError();
      const remainMs = Math.max(0, deadline - clock());
      if (typeof onTick === "function") onTick(Math.max(1, Math.ceil(remainMs / 1000)));
      const step = Math.min(remainMs, 1000);
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, step);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (typeof onTick === "function") onTick(0);
  }

  function createTelegramLinkTracker(nowFn = () => Date.now()) {
    const state = { sampledAt: 0, bytesPerSecond: 0, interruptions: 0 };

    function sample(bytes, elapsed, interrupted) {
      const now = nowFn();
      if (now - state.sampledAt > 300000) {
        state.bytesPerSecond = 0;
        state.interruptions = 0;
      }
      state.sampledAt = now;
      if (interrupted) {
        state.interruptions = Math.min(3, state.interruptions + 1);
      } else if (bytes >= MB && elapsed > 0) {
        const rate = bytes * 1000 / elapsed;
        state.bytesPerSecond = state.bytesPerSecond ? state.bytesPerSecond * 0.5 + rate * 0.5 : rate;
        state.interruptions = Math.max(0, state.interruptions - 1);
      }
    }

    function resolveChunkSizeForMode(mode, fileSize) {
      const CHUNK_SIZE_R2 = 50 * MB;
      const CHUNK_SIZE_TELEGRAM = 18 * MB;
      const CHUNK_SIZE_KV = 20 * MB;
      const size = Number(fileSize) || 0;
      const byChunkCount = size > 0 ? Math.ceil(size / MAX_TOTAL_CHUNKS) : 0;
      if (mode === "r2") {
        let preferred = 10 * MB;
        if (size > 0 && size <= 64 * MB) preferred = 8 * MB;
        else if (size <= 512 * MB) preferred = 10 * MB;
        else if (size <= 2 * 1024 * MB) preferred = 16 * MB;
        else if (size <= 5 * 1024 * MB) preferred = 24 * MB;
        else preferred = 32 * MB;
        const lower = Math.max(preferred, byChunkCount, MIN_CHUNK_SIZE);
        return Math.min(CHUNK_SIZE_R2, lower);
      }
      if (mode === "telegram") {
        let preferred = CHUNK_SIZE_TELEGRAM;
        if (nowFn() - state.sampledAt < 300000) {
          // Aim for about a minute per part only when 18 MiB would take >90s.
          const rate = state.bytesPerSecond;
          if (rate > 0 && rate * 90 < preferred) preferred = Math.max(MB, Math.floor(rate * 60 / MB) * MB);
          if (state.interruptions >= 2) preferred = Math.min(preferred, 6 * MB);
        }
        return Math.min(CHUNK_SIZE_TELEGRAM, Math.max(preferred, byChunkCount));
      }
      const PREFERRED_CHUNK_SIZE = 10 * MB;
      const lower = Math.max(PREFERRED_CHUNK_SIZE, byChunkCount, MIN_CHUNK_SIZE);
      return Math.min(CHUNK_SIZE_KV, lower);
    }

    return Object.freeze({ sample, resolveChunkSizeForMode });
  }

  // Two workers share one upload stream. upload.load releases the next
  // request, but the earlier checkpoint must commit first, even if HTTP
  // replies arrive out of order. A missing event falls back to confirmation.
  function createTelegramPipeline() {
    let tail;
    const pipeline = {
      enabled: true,
      next() {
        const previous = tail;
        let release, confirm;
        const current = tail = {
          ready: new Promise(resolve => { release = resolve; }),
          confirmed: new Promise(resolve => { confirm = resolve; }),
          settled: false,
        };
        return {
          previous,
          sent() { if (pipeline.enabled) release(true); },
          finish(ok) {
            current.settled = true;
            release(ok);
            confirm(ok);
          },
        };
      },
    };
    return pipeline;
  }

  function startTelegramPart(task, pacing, metrics, perfNow = () => scope.performance.now()) {
    if (pacing && pacing.confirmedAt != null) {
      metrics?.add?.(task, "interPartMs", perfNow() - pacing.confirmedAt);
      delete pacing.confirmedAt;
    }
  }

  function noteTelegramReceipt(pacing, receipt, perfNow = () => scope.performance.now()) {
    if (!pacing) return;
    pacing.confirmedAt = perfNow();
    rememberTelegramPermit(pacing, receipt?.nextPermit, pacing.confirmedAt);
  }

  function rememberTelegramPermit(pacing, next, issuedAt, receivedAt = issuedAt) {
    const waitMs = next?.waitMs === undefined ? 0 : next.waitMs;
    if (typeof next?.ticket === "string" && next.ticket && Number.isInteger(next.chunkIndex) && Number.isFinite(next.validForMs) &&
        Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= 3200 &&
        issuedAt + next.validForMs > receivedAt + waitMs + 1000 && next.validForMs <= 15000) {
      pacing.permit = { ...next, readyAt: receivedAt + waitMs, expiresAt: issuedAt + next.validForMs - 1000 };
    }
  }

  async function prepareTelegramSend(part, {
    endpoint, signal, onWait, task, pacing,
    doc = scope.document, fetcher = scope.fetch,
    perfNow = () => scope.performance.now(),
    dateNow = () => Date.now(),
    metrics = null,
    measure = (_field, run) => run(),
    sleep = (ms, sig, tick) => sleepWithSignal(ms, sig, tick, dateNow),
    kvault = /** @type {Pick<Partial<KVaultClassicApi>, 'errorMessage'>} */ (scope.KVault),
  }) {
    signal.throwIfAborted();
    const offered = pacing?.permit;
    if (offered) {
      delete pacing.permit;
      if (offered.chunkIndex === part.chunkIndex && !doc?.hidden && perfNow() < offered.expiresAt) {
        const delay = Math.ceil(offered.readyAt - perfNow());
        if (delay > 0) await measure("permitWaitMs", () => sleep(delay, signal, onWait));
        signal.throwIfAborted();
        const now = perfNow();
        if (!doc?.hidden && now >= offered.readyAt && now < offered.expiresAt) {
          metrics?.add?.(task, "carriedPermitCount");
          return { state: "send", ticket: offered.ticket };
        }
      }
    }
    // Only the prepare response reflects the channel's remaining wait now.
    // The previous receipt's relative wait aged while that receipt was in transit.
    while (true) {
      signal.throwIfAborted();
      if (doc?.hidden) {
        await sleep(1000, signal);
        continue;
      }
      const started = perfNow();
      let res, data;
      try {
        const result = await measure("prepareMs", () => fetchJson(endpoint, {
          fetcher, timeoutMs: 15000,
          request: {
            method: "POST", credentials: "include", signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(part),
          },
        }));
        res = result.response;
        data = result.data;
      } catch (error) {
        signal.throwIfAborted();
        if (error.isTimeout) throw Object.assign(new Error("申请发送超时"), { isTimeout: true });
        if (error instanceof Error && hasFields(error) && !error.retryable) error.networkError = true;
        throw error;
      }
      signal.throwIfAborted();
      if (!res.ok) {
        throw uploadResponseError(res.status, data, "申请发送失败", parseRetryAfterMs(res.headers.get("Retry-After"), 3600000, dateNow), kvault);
      }
      if (data?.state === "confirmed") return data;
      if (data?.state === "send" && data.ticket) {
        if (doc?.hidden) continue;
        if (perfNow() - started + 250 >= data.validForMs || !Number.isFinite(data.validForMs)) {
          throw uploadResponseError(409, { code: "PREPARE_REQUIRED", retryable: true }, "发送许可即将到期", 0, kvault);
        }
        return data;
      }
      const waitMs = Number.isFinite(data?.retryAfterMs) ? data.retryAfterMs : data?.retryAt - dateNow();
      if (data?.state !== "wait" || !Number.isFinite(waitMs)) throw new Error("分片许可响应无效");
      const delay = waitMs > 0 ? waitMs : 250;
      if (data.reason === "cooldown" && delay > 300000) {
        const error = uploadResponseError(429, { code: "TG_RATE_LIMITED" }, "Telegram 长时间频控", delay, kvault);
        error.longCooldown = true;
        throw error;
      }
      const wait = () => sleep(delay, signal, onWait);
      await measure("permitWaitMs", () => data.reason === "cooldown" ? measure("cooldownMs", wait) : wait());
    }
  }

  // Unified browser file uploader used by both /upload.html and /admin.html.
  // Owns one shared page-level R2 window, Telegram semaphore, part hash queue,
  // and Telegram link rate tracker — never touches Vue or DOM globals directly.
  /** @param {UploaderOptions} [options] */
  function createFileUploader(options = {}) {
    const getEnv = () => options.env || scope;
    const perfNow = () => (options.perfNow ? options.perfNow() : (getEnv().performance || scope.performance).now());
    const dateNow = () => (options.dateNow ? options.dateNow() : (getEnv().Date || Date).now());
    const getCrypto = () => options.crypto || getEnv().crypto || scope.crypto;
    const getFormData = () => options.FormData || getEnv().FormData || scope.FormData;
    const getBlob = () => options.Blob || getEnv().Blob || scope.Blob;
    const getFetch = () => options.fetch || getEnv().fetch || scope.fetch;
    const getDoc = () => options.document ?? getEnv().document ?? scope.document;
    const getKVault = () => options.kvault || getEnv().KVault || scope.KVault;
    const getMetrics = () => options.getMetrics ? options.getMetrics() : (getEnv().KVaultUploadMetrics || scope.KVaultUploadMetrics || null);
    const getDomException = () => options.DOMException || getEnv().DOMException || scope.DOMException;

    const r2UploadWindow = "r2UploadWindow" in options
      ? options.r2UploadWindow
      : createR2UploadWindow(perfNow);
    const withR2RequestSlot = options.withR2RequestSlot || r2UploadWindow?.withSlot || createRequestSemaphore(2);
    const telegramWindow = createTelegramUploadWindow(dateNow);
    const withTelegramSlot = options.withTelegramSlot || telegramWindow.withSlot;
    const telegramLink = createTelegramLinkTracker(dateNow);
    const queuePartHash = createPartHasher();

    function resolveChunkSizeForMode(mode, fileSize) {
      return telegramLink.resolveChunkSizeForMode(mode, fileSize);
    }

    function sampleTelegramLink(bytes, elapsed, interrupted) {
      telegramLink.sample(bytes, elapsed, interrupted);
    }

    function hashPart(blob, assertActive, hashBlob, item) {
      const hash = hashBlob || (b => hashFileBlob(b, getCrypto()));
      const metrics = item && getMetrics();
      if (!metrics?.measure) return queuePartHash(blob, assertActive, hash);
      const queuedAt = perfNow();
      return queuePartHash(blob, assertActive, b => {
        metrics.add?.(item, "hashQueueMs", perfNow() - queuedAt);
        return metrics.measure(item, "hashMs", () => hash(b));
      });
    }

    async function directUpload(ctx) {
      const { item, mode, folderPath, shareOptions, limit } = ctx;
      const FormDataCtor = getFormData();
      const buildFormData = () => {
        const formData = new FormDataCtor();
        formData.append("file", item.file);
        formData.append("storageMode", mode);
        formData.append("folderPath", folderPath ?? "");
        if (shareOptions) {
          Object.entries(shareOptions).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== "") formData.append(key, String(value));
          });
        }
        return formData;
      };

      // Audio keeps its replayable form so a rejected sendAudio can fall back to sendDocument.
      let descriptor;
      if ((mode === "telegram" || mode === "r2") && limit?.streamDirect && item.size > 0 &&
          !shareOptions?.password && (mode !== "telegram" || !/^audio\//i.test(item.file.type)) &&
          (!item.file.type || /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(item.file.type))) {
        const fields = Object.fromEntries(Object.entries(shareOptions || {}).filter(([, v]) => v != null && v !== ""));
        // Unknown form options (and passwords above) stay in the multipart body,
        // never in a header. An old server advertises no raw capability.
        if (mode !== "r2" || Object.keys(fields).every(key => ["expiresIn", "expires_in", "slug", "shareSlug"].includes(key))) {
          const encoded = encodeURIComponent(JSON.stringify({
            name: item.file.name, size: item.size,
            type: item.file.type || "application/octet-stream",
            fields: { ...fields, folderPath: folderPath ?? "" },
          }));
          if (encoded.length <= 8192) descriptor = encoded;
        }
      }

      // Every resolved retry operation set this timestamp before dispatch.
      /** @type {number} */
      let transferStarted;
      let rawR2Dispatched = false;
      const maxAttempts = 3;
      const data = await retry(attempt => {
        if (attempt === 1) ctx.onStatus?.("上传中", "");
        return ctx.withSlot(mode, () => {
          if (attempt > 1) ctx.onStatus?.("上传中", "");
          transferStarted = dateNow();
          let lastTime = transferStarted, lastLoaded = 0;
          rawR2Dispatched = mode === "r2" && !!descriptor;
          return ctx.sendXhr(
            ctx.endpoint("direct"),
            descriptor ? item.file : buildFormData(),
            (loaded, total) => {
              if (!ctx.isActive()) return;
              const now = dateNow(), elapsed = (now - lastTime) / 1000;
              const bytes = scaleProgress(loaded, total, item.size);
              if (total > 0 && loaded >= total) {
                ctx.onStatus?.("等待存储确认", "info");
              }
              let speed;
              if (elapsed >= 0.4) {
                speed = (bytes - lastLoaded) / elapsed;
                lastTime = now;
                lastLoaded = bytes;
              }
              ctx.onProgress?.(bytes, speed);
            },
            mode === "telegram" ? 300000 : estimateTimeout(item.size),
            descriptor ? "application/octet-stream" : undefined,
            undefined,
            undefined,
            descriptor ? { [mode === "r2" ? "X-R2-File" : "X-Telegram-File"]: descriptor } : undefined,
          );
        }, item.size, false, "direct", undefined, !!descriptor);
      }, {
        maxAttempts,
        assertActive: ctx.assertActive,
        onFailure: async (err, { attempt, remaining }) => {
          if (!hasFields(err)) return;
          if (descriptor && err.code === "USE_MULTIPART" && err.status === 415) {
            descriptor = undefined;
            return "again";
          }
          // A missing XHR progress event is not proof the origin missed the PUT.
          if (rawR2Dispatched && (err.networkError || err.isTimeout || Number(err.status) >= 500)) {
            err.code = "UPLOAD_RESULT_UNKNOWN";
            err.message = "未能确认 R2 是否已保存文件，请先检查上传记录再决定是否重传。";
            return;
          }
          if (mode === "telegram") {
            if (err.code === "TG_RESULT_UNKNOWN" || (err.bodySent && (err.networkError || err.isTimeout || Number(err.status) >= 500))) {
              err.code = "TG_RESULT_UNKNOWN";
              err.message = "未能确认 Telegram 是否已保存文件，请先检查频道再决定是否重传。";
              return;
            }
            if (err.code === "TG_RATE_LIMITED" && Number(err.retryAfterMs) > 300000) {
              err.longCooldown = true;
              return;
            }
          }
          if (err.bodySent && (err.networkError || err.isTimeout || Number(err.status) >= 500)) {
            err.code = "UPLOAD_RESULT_UNKNOWN";
            err.message = "未能确认存储是否已保存文件，请先检查上传记录再决定是否重传。";
            return;
          }
          if (isRateLimitError(err)) getMetrics()?.add?.(item, "rateLimitCount");
          if (mode === "telegram" && ctx.onDirectRejected && err.directRejected === true && remaining) {
            // Re-enter the same FIFO gate. It owns the longest shared cooldown,
            // including any later refusal from an outstanding request.
            item.directStarted = item.directBodySent = false;
            ctx.onDirectRejected();
            ctx.onResetProgress?.();
            ctx.onStatus?.("等待频道可用");
            return "retry";
          }
          // Admin surface must never replay a potentially accepted direct write.
          if (ctx.strictNoReplay && item.directStarted) return;
          if (err?.message === "__ABORTED__" || !isTransientUploadError(err)) return;
          ctx.onResetProgress?.();
          if (await ctx.waitForOnline?.(err)) return "again";
          if (!remaining) return;
          const wait = (ctx.computeDelay || computeRetryDelay)(attempt, 600, 8000, err.retryAfterMs);
          ctx.onStatus?.("上传重试 (" + attempt + "/" + (maxAttempts - 1) + ")...");
          await ctx.measureRetry(err.code === "TG_RATE_LIMITED", () => ctx.sleep(wait));
          return "retry";
        },
      });

      ctx.assertActive();
      if (Array.isArray(data) && data[0]?.error) {
        throw new Error(formatErrorMessage(data[0], "上传未成功", getKVault()));
      }
      const src = data?.[0]?.src;
      if (!src) {
        throw Object.assign(
          new Error("上传未返回文件地址，请检查存储记录。"),
          { code: mode === "telegram" ? "TG_RESULT_UNKNOWN" : "UPLOAD_RESULT_UNKNOWN" },
        );
      }
      if (mode === "telegram") sampleTelegramLink(item.size, dateNow() - transferStarted, false);
      getMetrics()?.confirmed(item, item.size);
      ctx.onComplete?.(data[0], item, mode, "direct");
      return data[0];
    }

    // The console owns queue intent, display and storage I/O; the file uploader
    // owns session/receipt fields and the checkpoint format consumed on resume.
    function chunkCheckpoint(file, mode, uploadId, chunkSize, abortedAttempt, item) {
      return {
        uploadId, chunkSize, size: file.size, fileName: file.name, mode,
        ...(item?.pendingComplete?.uploadId === uploadId ? { pendingComplete: item.pendingComplete } : {}),
        ...(item?.reconcileOnly ? { reconcileOnly: true } : {}),
        ...(abortedAttempt && abortedAttempt.uploadId === uploadId ? { abortedAttempt } : {}),
      };
    }

    function pausedChunkCheckpoint(item, mode) {
      // An in-flight send can still record a mid-body abort without any receipt.
      // A UI pause alone must not overwrite that checkpoint with an empty one.
      if (!item.uploadId || !item.fileId || !Array.isArray(item.chunkDone) || !item.chunkDone.length) return null;
      return chunkCheckpoint(item, mode, item.uploadId, item.chunkSize || 0, item._abortedTelegramAttempt, item);
    }

    function endChunkSession(item, { forRestart = false } = {}) {
      const oldUploadId = item.uploadId;
      item.uploadId = null;
      delete item._abortedTelegramAttempt;
      delete item.pendingComplete;
      delete item.reconcileOnly;
      // A manual restart forgets the receipts but retains the previous part size.
      if (!forRestart) item.chunkSize = 0;
      item.chunkDone = [];
      item.parts = null;
      return oldUploadId;
    }

    function restoreChunkCheckpoint(ctx, item, file, mode, minChunkSize) {
      const existingSize = Number.isInteger(item.chunkSize) && item.chunkSize >= minChunkSize ? item.chunkSize : 0;
      if (!item.uploadId && ctx.disableResumeLookup) return existingSize;
      const saved = ctx.readResume?.(item.fileId);
      if (item.uploadId && saved?.uploadId !== item.uploadId) return existingSize;
      if (!saved?.uploadId || saved.size !== file.size || saved.mode !== mode || saved.fileName !== file.name) {
        return 0;
      }
      item.uploadId = saved.uploadId;
      if (saved.pendingComplete?.uploadId === saved.uploadId) item.pendingComplete = saved.pendingComplete;
      if (saved.reconcileOnly) item.reconcileOnly = true;
      if (saved.abortedAttempt && saved.abortedAttempt.uploadId === saved.uploadId) {
        item._abortedTelegramAttempt = saved.abortedAttempt;
      }
      return Number.isInteger(saved.chunkSize) && saved.chunkSize >= minChunkSize ? saved.chunkSize : 0;
    }

    function requestChunkSession(ctx, initStatusText, createPayload, measure, computeDelay) {
      const maxInitAttempts = ctx.receiptOnly ? 1 : 3;
      return retry(async () => {
        ctx.onStatus?.(initStatusText, "info");
        const { response: initRes, data } = await measure("initMs", () => ctx.fetchControl(ctx.endpoint("init"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createPayload()),
        }, controlTimeoutMs(ctx.item.uploadId ? "resume" : "init", ctx.mode)));
        if (initRes.ok && data) return data;
        const retryAfterMs = parseRetryAfterMs(initRes.headers.get("Retry-After"), 3600000, dateNow);
        throw uploadResponseError(initRes.status, data, "初始化分片失败", retryAfterMs, getKVault());
      }, {
        maxAttempts: maxInitAttempts,
        assertActive: ctx.assertActive,
        onFailure: async (err, { attempt, remaining }) => {
          if (!hasFields(err)) return;
          if (isRateLimitError(err)) getMetrics()?.add?.(ctx.item, "rateLimitCount");
          if (err?.message === "__ABORTED__" || !isTransientUploadError(err)) return;
          if (await ctx.waitForOnline?.(err)) return "again";
          if (!remaining) return;
          const wait = computeDelay(attempt, 500, 8000, err.retryAfterMs);
          await measure("retryWaitMs", () => ctx.sleepCountdown(wait, sec => {
            ctx.onStatus?.("初始化重试 (" + attempt + "/" + (maxInitAttempts - 1) + ")，" + sec + "s 后继续", "warn");
          }));
          return "retry";
        },
      });
    }

    async function chunkedUpload(ctx) {
      const { item, mode, folderPath, shareOptions } = ctx;
      const file = item.file;
      const modeMinChunkSize = mode === "telegram" ? MB : MIN_CHUNK_SIZE;
      const hashBlob = ctx.hashBlob || (b => hashFileBlob(b, getCrypto()));
      const computeId = ctx.computeFileId || (f => computeFileId(f, hashBlob, getBlob()));
      const resolveChunkSize = ctx.resolveChunkSize || resolveChunkSizeForMode;
      const computeDelay = ctx.computeDelay || computeRetryDelay;
      const measure = ctx.measure || ((_field, run) => run());

      if (!item.fileId) {
        ctx.onStatus?.("计算文件指纹...", "info", "");
        item.fileId = await measure("fingerprintMs", () => computeId(file));
      }
      ctx.assertActive();

      let savedChunkSize = restoreChunkCheckpoint(ctx, item, file, mode, modeMinChunkSize);
      if (item.uploadId) getMetrics()?.markResumed?.(item);
      const MAX_SESSION_ATTEMPTS = 3;
      const integrity = item.fileId.startsWith("sha256-sample-v1-");
      const checksumsBySize = new Map();
      let forceFreshSession = false;
      const protectOriginal = () => Boolean(ctx.pinSession || item.pendingComplete || item.reconcileOnly);
      /** @type {number[]|null} */
      let repairMissingChunks = null;

      for (let sessionAttempt = 1; sessionAttempt <= MAX_SESSION_ATTEMPTS; sessionAttempt++) {
        ctx.assertActive();
        const defaultChunkSize = resolveChunkSize(mode, file.size);
        const maxBackendChunk = mode === "r2" ? 50 * MB : (mode === "telegram" ? 18 * MB : 20 * MB);
        const plannedChunkSize = (item.uploadId && savedChunkSize >= modeMinChunkSize && savedChunkSize <= maxBackendChunk &&
            Math.ceil(file.size / savedChunkSize) <= MAX_TOTAL_CHUNKS)
          ? savedChunkSize
          : defaultChunkSize;
        const plannedTotalChunks = Math.ceil(file.size / plannedChunkSize);
        const isResume = Boolean(item.uploadId) && !forceFreshSession;
        if (!isResume) ctx.onFreshSession?.();

        const initStatusText = repairMissingChunks
          ? `补传缺失分片 (${repairMissingChunks.length} 片)...`
          : isResume ? "恢复上传..." : "初始化任务...";
        ctx.onStatus?.(initStatusText, "info", "");

        const freshTelegram = mode === "telegram" && integrity && !isResume && !repairMissingChunks && !protectOriginal();
        const firstAttemptId = freshTelegram && !getDoc()?.hidden ? getCrypto().randomUUID() : undefined;
        const initStarted = firstAttemptId ? perfNow() : 0;
        const initRequest = requestChunkSession(ctx, initStatusText, () => ({
          uploadProtocol: 2, fileName: file.name, fileSize: file.size, fileType: file.type,
          totalChunks: plannedTotalChunks, chunkSize: plannedChunkSize, storageMode: mode,
          folderPath: folderPath ?? "",
          shareOptions: shareOptions ?? null,
          fileId: item.fileId,
          ...(firstAttemptId ? { firstAttemptId, pacedFirstPermit: true } : {}),
          resume: !forceFreshSession,
          ...(protectOriginal() ? { resumeOnly: true } : {}),
          uploadId: forceFreshSession ? undefined : (item.uploadId || undefined),
          recoverCompleted: Boolean(!forceFreshSession && item.uploadId),
        }), measure, computeDelay);

        const lookahead = new Map();
        const prehash = (index, width) => {
          const entry = {};
          const previous = lookahead.get(index - 1);
          // Capture before yielding: the foreground may cache a join on this digest.
          const cached = checksumsBySize.get(width)?.get(index);
          entry.digest = (async () => {
            if (previous) await previous.digest;
            entry.hash = await (cached ??
              hashPart(file.slice(index * width, (index + 1) * width), ctx.assertActive, hashBlob, item));
            return entry.hash;
          })().catch(() => null);
          lookahead.set(index, entry);
          return entry.digest;
        };
        // A first permit can remove the prepare RTT that normally overlaps
        // digest 1. Use spare init time without ever waiting for it to send 0.
        let initializing = true;
        if (freshTelegram && !checksumsBySize.get(plannedChunkSize)?.has(0)) {
          prehash(0, plannedChunkSize).then(hash => {
            if (hash && initializing && firstAttemptId && plannedTotalChunks > 1 && !getDoc()?.hidden) {
              prehash(1, plannedChunkSize);
            }
          });
        }
        const initData = await initRequest.catch(error => {
          if (protectOriginal() && (isUploadExpiredError(error) || isTransientUploadError(error))) throw unknownCompletion();
          throw error;
        }).finally(() => { initializing = false; });
        // Lookup-only admission never falls through to fresh work, chunk writes
        // or completion. A sampled original must verify the completed manifest.
        if(ctx.receiptOnly && (initData.completed!==true || !/^[a-f0-9]{64}$/i.test(initData.completionSha256 || "")))throw unknownCompletion();
        if((ctx.receiptOnly||ctx.pinStorage) && initData.completionSha256 &&
          (!Number.isSafeInteger(initData.chunkSize)||initData.chunkSize<1||initData.chunkSize>50*MB||Math.ceil(file.size/initData.chunkSize)>MAX_TOTAL_CHUNKS))throw unknownCompletion();
        if (ctx.pinStorage && initData.storageMode && initData.storageMode !== mode) throw unknownCompletion();
        if (protectOriginal() && !initData.completed && (!item.uploadId || initData.uploadId !== item.uploadId)) {
          throw unknownCompletion();
        }
        ctx.assertActive();
        forceFreshSession = false;

        if (initData.completed === true) {
          if (!initData.result?.src) throw unknownCompletion();
          if (initData.completionSha256) {
            getMetrics()?.markResumed?.(item);
            const observed = await measure("resumeVerifyMs", async () => {
              const hashes = [];
              ctx.onStatus?.("正在核对已完成的上传...");
              for (let start = 0; start < file.size; start += initData.chunkSize) {
                hashes.push(await hashPart(file.slice(start, start + initData.chunkSize), ctx.assertActive, hashBlob, item));
              }
              return hashBlob(new (getBlob())([hashes.join("")]));
            });
            ctx.assertActive();
            if (observed !== initData.completionSha256) {
              if (protectOriginal()) throw unknownCompletion();
              forceFreshSession = true;
              item.uploadId = null;
              item.chunkSize = 0;
              item.chunkDone = [];
              item.parts = null;
              savedChunkSize = 0;
              ctx.clearResume?.(item.fileId);
              continue;
            }
          }
          ctx.onComplete?.(initData.result, item, mode, "chunked");
          return initData.result;
        }

        const uploadId = initData.uploadId || item.uploadId;
        const effectiveMode = initData.storageMode || mode;
        const isR2Streaming = effectiveMode === "r2";
        const isTelegramChunked = effectiveMode === "telegram" || initData.telegramChunked === true;
        const effectiveMinChunk = isTelegramChunked ? MB : MIN_CHUNK_SIZE;
        const chunkSize = (Number.isInteger(initData.chunkSize) && initData.chunkSize >= effectiveMinChunk)
          ? initData.chunkSize
          : plannedChunkSize;
        const totalChunks = (Number.isInteger(initData.totalChunks) && initData.totalChunks > 0)
          ? initData.totalChunks
          : Math.ceil(file.size / chunkSize);
        const isFreshTask = !item.uploadId || uploadId !== item.uploadId;
        if (isFreshTask && (item.chunkDone?.length || item.parts?.length)) ctx.clearResume?.(item.fileId);

        // Once complete has gone out, provider-side part listings can vanish.
        // Verify the original manifest and replay only that exact complete POST.
        const pending = item.pendingComplete;
        if (pending && (pending.chunkSize !== chunkSize || pending.totalChunks !== totalChunks ||
            !Array.isArray(pending.parts) || (integrity && (!Array.isArray(pending.partChecksums) ||
            pending.partChecksums.length !== totalChunks)))) throw unknownCompletion();
        const serverDone = pending ? Array.from({ length: totalChunks }, (_, i) => i) : Array.isArray(initData.uploadedChunks)
          ? initData.uploadedChunks.filter(index => Number.isInteger(index) && index >= 0 && index < totalChunks)
          : [];
        let hashes = checksumsBySize.get(chunkSize);
        if (!hashes) {
          hashes = new Map();
          checksumsBySize.set(chunkSize, hashes);
        }
        if (!isTelegramChunked || chunkSize !== plannedChunkSize) lookahead.clear();
        const readPartHash = (index, blob) =>
          hashPart(blob ?? file.slice(index * chunkSize, (index + 1) * chunkSize), ctx.assertActive, hashBlob, item);
        const getPartHash = (index, blob) => {
          if (!hashes.has(index)) {
            const read = () => readPartHash(index, blob);
            // Join an in-flight pre-read. If it failed, perform the normal required read;
            // a speculative error must never become a checksum or poison the manifest.
            const pending = lookahead.get(index);
            hashes.set(index, pending ? pending.digest.then(hash => hash ?? read()) : read());
          }
          lookahead.delete(index);
          return hashes.get(index);
        };

        const serverHashes = pending?.partChecksums || initData.partChecksums || {};
        const candidates = integrity ? [...new Set(serverDone)].filter(index =>
          index < totalChunks && !repairMissingChunks?.includes(index)
        ).sort((a, b) => a - b) : [];

        // Verify every persisted receipt before entering either network queue.
        let verified = 0;
        if (serverDone.length) getMetrics()?.markResumed?.(item);
        if (candidates.length) await measure("resumeVerifyMs", async () => {
          for (const index of candidates) {
            ctx.assertActive();
            ctx.onStatus?.(`正在校验已传分片 (${verified}/${candidates.length})`);
            if ((isTelegramChunked && index !== verified) || !serverHashes[index] ||
                await getPartHash(index) !== serverHashes[index]) break;
            verified++;
            ctx.onStatus?.(`正在校验已传分片 (${verified}/${candidates.length})`);
          }
        });
        if (verified !== candidates.length) {
          if (protectOriginal()) throw unknownCompletion();
          forceFreshSession = true;
          repairMissingChunks = null;
          item.uploadId = null;
          savedChunkSize = 0;
          ctx.clearResume?.(item.fileId);
          if (sessionAttempt === MAX_SESSION_ATTEMPTS) throw new Error("续传分片与所选文件不匹配");
          continue;
        }

        const plan = createPlan({
          size: file.size, partSize: chunkSize, totalParts: totalChunks,
          confirmed: integrity ? candidates : serverDone,
        });
        const doneSet = plan.done;
        const adaptiveR2 = Boolean(r2UploadWindow) && isR2Streaming && initData.r2Multipart === true &&
          initData.r2AdaptiveMultipart === true && totalChunks - doneSet.size >= 8;
        const telegramPacing = { attemptId: firstAttemptId || getCrypto().randomUUID() };
        const pipeline = effectiveMode === "telegram" && integrity && initData.telegramPipeline === true &&
          totalChunks - doneSet.size > 1 ? createTelegramPipeline() : null;
        let lastStarted = -1;
        // Budget the whole init round trip against the offer. Digest work and
        // waiting for the shared channel slot also age it before first use.
        if (firstAttemptId && isTelegramChunked && initData.resumed === false && initData.firstPermit?.chunkIndex === 0 &&
            chunkSize === plannedChunkSize && !doneSet.size) {
          // Charge the entire init RTT to expiry, never to the server's remaining interval.
          rememberTelegramPermit(telegramPacing, initData.firstPermit, initStarted, perfNow());
        }
        const prehashNext = index => {
          if (!isTelegramChunked || !integrity || index >= totalChunks || doneSet.has(index) ||
              lookahead.has(index)) return;
          prehash(index, chunkSize);
        };
        const collectedParts = (pending?.parts || initData.parts || []).filter(p => doneSet.has(p.partNumber - 1));
        repairMissingChunks = null;
        let uploadedBase = computeUploadedBytes(doneSet, chunkSize, file.size);
        item.uploadId = uploadId;
        item.chunkSize = chunkSize;

        let pendingAbortedAttempt = isTelegramChunked && item._abortedTelegramAttempt?.uploadId === uploadId
          ? item._abortedTelegramAttempt
          : null;
        if (isTelegramChunked && !pendingAbortedAttempt && item._abortedTelegramAttempt) {
          delete item._abortedTelegramAttempt;
        }

        const checkpoint = (displayBytes = uploadedBase) => {
          item.chunkDone = [...doneSet];
          item.parts = collectedParts.slice();
          ctx.writeResume?.(item.fileId, chunkCheckpoint(file, mode, uploadId, chunkSize, pendingAbortedAttempt, item));
          ctx.onCheckpoint?.(displayBytes);
        };
        ctx.onBeforeParts?.();
        checkpoint();

        // Each retry returns to prepare before sending any Telegram bytes.
        // The core marks a part confirmed only after this adapter validates its receipt.
        try {
          await runParts(plan, {
            concurrency: adaptiveR2 ? 4 : (isR2Streaming || pipeline) ? 2 : 1,
            pipeline,
            assertActive: ctx.assertActive,
            onProgress: progress => {
              if (!ctx.isActive()) return;
              ctx.onPartProgress?.(progress.displayBytes);
            },
            onConfirmed: (part, receipt, progress) => {
              if (pendingAbortedAttempt && pendingAbortedAttempt.chunkIndex === part.index) {
                pendingAbortedAttempt = null;
                delete item._abortedTelegramAttempt;
              }
              if (isTelegramChunked && part.index >= lastStarted) noteTelegramReceipt(telegramPacing, receipt, perfNow);
              if (receipt.etag) collectedParts.push({ partNumber: receipt.partNumber, etag: receipt.etag });
              uploadedBase = progress.confirmedBytes;
              if (!receipt.reused) getMetrics()?.confirmed(item, part.size);
              checkpoint(pipeline ? progress.displayBytes : uploadedBase);
            },
            send: async ({ index, number, start, end, size }, lane) => {
              const { turn } = lane;
              const blob = file.slice(start, end);
              const sha256 = integrity ? await getPartHash(index, blob) : undefined;
              prehashNext(index + 1);
              const url = ctx.endpoint("chunk") + "?uploadId=" + encodeURIComponent(uploadId) + "&chunkIndex=" + index;
              const validReceipt = receipt => receipt?.success && (!sha256 || receipt.sha256 === sha256) &&
                (receipt.chunkIndex == null || receipt.chunkIndex === index) && (receipt.size == null || receipt.size === size) &&
                (!(isTelegramChunked || isR2Streaming || initData.chunkBackend === "s3-native") || (receipt.partNumber === number && receipt.etag));
              let early = false;
              return retry(async () => {
                if (!lane.canRetry()) return SKIP_PART;
                const receipt = await ctx.withSlot(effectiveMode, async (signal, acknowledge) => {
                  // A predecessor can fail while this turn waits behind
                  // another task in the shared page queue.
                  if (turn && !lane.canRetry()) return SKIP_PART;
                  let ticket;
                  let sendingStarted = false;
                  let bodySent = false;
                  const attemptId = telegramPacing.attemptId;
                  ctx.onStatus?.(undefined, "");
                  early = Boolean(turn?.previous && !turn.previous.settled);
                  if (early && (!pipeline.enabled || getDoc()?.hidden)) {
                    throw uploadResponseError(409, { code: "PREPARE_REQUIRED", retryable: true }, "等待上一片确认");
                  }
                  if (isTelegramChunked && !early) {
                    const abortedAttempt = pendingAbortedAttempt &&
                      pendingAbortedAttempt.uploadId === uploadId &&
                      pendingAbortedAttempt.chunkIndex === index
                      ? {
                        attemptId: pendingAbortedAttempt.attemptId,
                        chunkIndex: pendingAbortedAttempt.chunkIndex,
                        allowSending: pendingAbortedAttempt.allowSending === true,
                      }
                      : undefined;
                    const part = {
                      uploadId, chunkIndex: index, size, sha256, attemptId,
                      ...(abortedAttempt ? { abortedAttempt } : {}),
                    };
                    ctx.onStatus?.("正在申请发送第 " + number + " 片");
                    let waitingForPermit = false;
                    const permit = await prepareTelegramSend(part, {
                      endpoint: ctx.endpoint("prepare"),
                      signal,
                      onWait: sec => {
                        // Any predecessor has settled before this permit request.
                        // This turn has not sent data or released a successor.
                        // Discard the old sample once, not on each countdown tick.
                        if (sec > 0 && !waitingForPermit) {
                          waitingForPermit = true;
                          ctx.onClearSpeed?.();
                        }
                        ctx.onStatus?.("等待频道可用 (" + sec + "s) · 已确认 " + doneSet.size + "/" + totalChunks + " 片");
                      },
                      task: item,
                      pacing: telegramPacing,
                      doc: getDoc(),
                      fetcher: getFetch(),
                      perfNow,
                      dateNow,
                      metrics: getMetrics(),
                      measure,
                      sleep: (ms, sig, tick) => sleepWithSignal(ms, sig, tick, dateNow, getDomException()),
                      kvault: getKVault(),
                    });
                    if (abortedAttempt) {
                      pendingAbortedAttempt = null;
                      delete item._abortedTelegramAttempt;
                    }
                    if (permit.state === "confirmed") return permit;
                    ticket = permit.ticket;
                  }
                  ctx.assertActive();
                  ctx.onStatus?.("正在发送第 " + number + "/" + totalChunks + " 片");
                  const startedAt = dateNow();
                  if (isTelegramChunked) {
                    lastStarted = Math.max(lastStarted, index);
                    startTelegramPart(item, telegramPacing, getMetrics(), perfNow);
                  }
                  sendingStarted = true;
                  const sending = ctx.sendXhr(
                    url,
                    blob,
                    loaded => {
                      if (loaded >= size) bodySent = true;
                      if (!ctx.isActive()) return;
                      lane.report(loaded);
                      if (loaded === size) ctx.onStatus?.("第 " + number + " 片已发送，等待存储确认");
                      ctx.onPartSpeed?.(
                        loaded * 1000 / Math.max(1, dateNow() - startedAt),
                        Math.max(0, file.size - lane.snapshot().displayBytes),
                      );
                    },
                    300000,
                    "application/octet-stream",
                    sha256,
                    ticket,
                    isTelegramChunked ? {
                      "X-Telegram-Upload-Attempt": attemptId,
                      "X-Telegram-Next-Part": lookahead.get(index + 1)?.hash,
                      "X-Telegram-Paced-Permit": (lookahead.get(index + 1)?.hash || pipeline?.enabled) ? "1" : undefined,
                      "X-Telegram-Pipeline": pipeline?.enabled ? "1" : undefined,
                    } : undefined,
                    turn ? () => {
                      bodySent = true;
                      if (ctx.isActive() && !getDoc()?.hidden) turn.sent();
                    } : undefined,
                  );
                  prehashNext(index + 2);
                  try {
                    const result = await sending;
                    if (acknowledge && adaptiveR2) {
                      ctx.assertActive();
                      if (!validReceipt(result) || result.chunkIndex !== index || result.size !== size ||
                          typeof result.etag !== "string" || !result.etag.trim()) {
                        throw Object.assign(new Error("存储回执与发送的分片不匹配"), { retryable: true });
                      }
                      if (!result.reused) acknowledge();
                    }
                    if (isTelegramChunked && result?.success) sampleTelegramLink(size, dateNow() - startedAt, false);
                    return result;
                  } catch (error) {
                    if (error?.bodySent) bodySent = true;
                    if (isTelegramChunked && ctx.isActive() && item.uploadId === uploadId && (isUnknownResult(error) || error.networkError || error.isTimeout)) {
                      item.reconcileOnly = true;
                      checkpoint();
                    }
                    if (isTelegramChunked && sendingStarted && !bodySent &&
                        (!ctx.isActive() || signal.aborted || error.networkError || error.isTimeout)) {
                      const aborted = { uploadId, chunkIndex: index, attemptId, allowSending: true };
                      pendingAbortedAttempt = aborted;
                      item._abortedTelegramAttempt = aborted;
                      delete telegramPacing.permit;
                      telegramPacing.attemptId = getCrypto().randomUUID();
                      if (!ctx.isActive() || signal.aborted) {
                        ctx.writeResume?.(item.fileId, chunkCheckpoint(file, mode, uploadId, chunkSize, aborted, item));
                      }
                    }
                    if (isTelegramChunked && (error.isTimeout || error.networkError)) {
                      sampleTelegramLink(0, 0, true);
                    }
                    throw error;
                  }
                }, size, adaptiveR2, "chunk", pipeline);
                if (receipt === SKIP_PART) return SKIP_PART;
                ctx.assertActive();
                if (!validReceipt(receipt)) {
                  if (isTelegramChunked) throw Object.assign(new Error("Telegram 分片回执无法核对，已保留原任务。"), {
                    code: "TG_RESULT_UNKNOWN", retryable: false,
                  });
                  throw new Error("存储回执与发送的分片不匹配");
                }
                return receipt;
              }, {
                maxAttempts: 5,
                assertActive: ctx.assertActive,
                onFailure: async (err, { attempt, remaining }) => {
                  if (!hasFields(err)) return;
                  err.chunkIndex = index;
                  // Never prepare a successor while its predecessor needs the
                  // channel for recovery. Fall back to serial sends on error.
                  if (pipeline) pipeline.enabled = false;
                  if (turn?.previous) await turn.previous.confirmed;
                  if (isRateLimitError(err)) getMetrics()?.add?.(item, "rateLimitCount");
                  lane.reset();
                  ctx.onClearSpeed?.();
                  if (err.code === "TG_RATE_LIMITED" && Number(err.retryAfterMs) > 300000) err.longCooldown = true;
                  if (err.longCooldown || isUploadExpiredError(err) || !isTransientUploadError(err)) {
                    err.chunkRetryExhausted = !isUploadExpiredError(err);
                    return;
                  }
                  if (!lane.canRetry()) return;
                  if (early && err.code === "PREPARE_REQUIRED" && remaining) {
                    delete telegramPacing.permit;
                    return "retry";
                  }
                  if (await ctx.waitForOnline?.(err)) return "again";
                  if (!remaining) { err.chunkRetryExhausted = true; return; }
                  const delay = Math.max(Number(err.retryAfterMs || 0), computeDelay(attempt, 2000, 30000));
                  await ctx.measureRetry(err.code === "TG_RATE_LIMITED", () => ctx.sleepCountdown(delay, sec => {
                    ctx.onStatus?.("第 " + number + " 片 · " + formatRetryReason(err) + "，" + sec + "s 后重试");
                  }));
                  return "retry";
                },
              });
            },
          });
        } catch (failed) {
          if (isUnknownResult(failed)) {
            item.reconcileOnly = true;
            checkpoint();
          }
          if (isUploadExpiredError(failed) && protectOriginal()) throw unknownCompletion();
          if (isUploadExpiredError(failed) && sessionAttempt < MAX_SESSION_ATTEMPTS) {
            forceFreshSession = true;
            item.uploadId = null;
            continue;
          }
          throw failed;
        }

        ctx.assertActive();
        const completeStatusText = isTelegramChunked ? "正在生成文件清单..." : "校验与合并中...";
        ctx.onEnteringComplete?.(
          uploadedBase,
          completeStatusText,
          isTelegramChunked ? `全部分片（${totalChunks}/${totalChunks}）已写入 Telegram` : "",
        );

        // Complete stage supports up to 5 retries (jitter, 5xx, R2_HEAD_RETRY,
        // R2_COMPLETE_RETRY, retryable METADATA_WRITE_FAILED in object_ready).
        collectedParts.sort((a, b) => a.partNumber - b.partNumber);
        const partChecksums = integrity
          ? await Promise.all(Array.from({ length: totalChunks }, (_, index) => getPartHash(index)))
          : undefined;
        ctx.assertActive();
        let ambiguousComplete = Boolean(pending);
        item.pendingComplete = { uploadId, chunkSize, totalChunks, parts: collectedParts.slice(), partChecksums };
        // Persist BEFORE the irreversible request, including across a tab close.
        ctx.writeResume?.(item.fileId, chunkCheckpoint(file, mode, uploadId, chunkSize, pendingAbortedAttempt, item));
        let sessionExpiredAtComplete = false;
        let missingTelegramChunks = null;
        const maxCompleteAttempts = 5;
        let completeData;
        try {
          completeData = await retry(async () => {
            ctx.onStatus?.(completeStatusText, "info");
            const { response: completeRes, data } = await measure("completeMs", () => ctx.fetchControl(ctx.endpoint("complete"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ uploadId, parts: collectedParts, partChecksums }),
            }, controlTimeoutMs("complete", initData.chunkBackend || effectiveMode)));
            ctx.assertActive();
            if ((ambiguousComplete || item.reconcileOnly) && data?.code === "CHUNKS_INCOMPLETE") throw unknownCompletion();
            if ((integrity || isTelegramChunked) && data?.code === "CHUNKS_INCOMPLETE" && sessionAttempt < MAX_SESSION_ATTEMPTS &&
                !(ctx.strictNoReplay && item.completionUncertain)) {
              missingTelegramChunks = Array.isArray(data.missingChunks) ? data.missingChunks : [];
              return data;
            }
            if (completeRes.ok) {
              if (!data?.src) throw unknownCompletion();
              return data;
            }
            throw uploadResponseError(
              completeRes.status, data, "合并分片失败",
              parseRetryAfterMs(completeRes.headers.get("Retry-After"), 3600000, dateNow),
              getKVault(),
            );
          }, {
            maxAttempts: maxCompleteAttempts,
            assertActive: ctx.assertActive,
            onFailure: async (err, { attempt, remaining }) => {
              if (!hasFields(err)) return;
              if (err?.message === "__ABORTED__") return;
              if (isUnknownResult(err)) return;
              if (isRateLimitError(err)) getMetrics()?.add?.(item, "rateLimitCount");
              if (isTransientUploadError(err) && err.status !== 429) ambiguousComplete = true;
              if ((ambiguousComplete || item.reconcileOnly || ctx.pinSession) &&
                  (isUploadExpiredError(err) || err.code === "UPLOAD_CONTENT_CHANGED")) {
                Object.assign(err, { code: "UPLOAD_RESULT_UNKNOWN", retryable: false, message: unknownCompletion().message });
                return;
              }
              const staged = !isR2Streaming && !isTelegramChunked && initData.chunkBackend !== "s3-native";
              const canRetryStaged = err.code === "CHUNK_READ_RETRY" ||
                (err.retryable && (err.code === "METADATA_WRITE_FAILED" || err.code === "STAGED_COMMIT_UNAVAILABLE"));
              if (staged && !canRetryStaged && isTransientUploadError(err) && err.status !== 429) {
                err.code = "UPLOAD_RESULT_UNKNOWN";
                err.message = "存储端的合并结果尚未确认，请先核对文件列表";
                return;
              }
              if ((isUploadExpiredError(err) || err?.code === "UPLOAD_CONTENT_CHANGED") && sessionAttempt < MAX_SESSION_ATTEMPTS &&
                  !(ctx.strictNoReplay && item.completionUncertain)) {
                sessionExpiredAtComplete = true;
                return;
              }
              if (!(isTransientUploadError(err) || err.code === "R2_HEAD_RETRY" ||
                  err.code === "R2_COMPLETE_RETRY" || err.retryable === true)) return;
              if (await ctx.waitForOnline?.(err)) return "again";
              if (!remaining) {
                if (ambiguousComplete) Object.assign(err, { code: "UPLOAD_RESULT_UNKNOWN", retryable: false, message: unknownCompletion().message });
                return;
              }
              const wait = computeDelay(attempt, 1000, 12000, err.retryAfterMs);
              await measure("retryWaitMs", () => ctx.sleepCountdown(wait, sec => {
                ctx.onStatus?.("云端校验合并重试 (" + attempt + "/" + (maxCompleteAttempts - 1) + ")，" + sec + "s 后继续", "warn");
              }));
              return "retry";
            },
          });
        } catch (error) {
          if (!sessionExpiredAtComplete) throw error;
        }

        if (missingTelegramChunks !== null || sessionExpiredAtComplete) {
          delete item.pendingComplete;
          ctx.writeResume?.(item.fileId, chunkCheckpoint(file, mode, uploadId, chunkSize, pendingAbortedAttempt, item));
        }
        if (missingTelegramChunks !== null) {
          repairMissingChunks = missingTelegramChunks;
          forceFreshSession = false;
          continue;
        }

        if (sessionExpiredAtComplete) {
          forceFreshSession = true;
          repairMissingChunks = null;
          item.uploadId = null;
          item.chunkSize = 0;
          item.chunkDone = [];
          item.parts = null;
          savedChunkSize = 0;
          ctx.clearResume?.(item.fileId);
          ctx.onStatus?.("云端上传会话已过期，正在自动重建...", "warn", "");
          continue;
        }

        ctx.assertActive();
        ctx.onComplete?.(completeData, item, mode, "chunked");
        return completeData;
      }
    }

    async function uploadFile(ctx) {
      const limit = ctx.limit || getUploadLimit(ctx.mode);
      if (usesChunkedUpload(ctx.item.file.size, limit, ctx.item.uploadId, ctx.directThreshold)) {
        return chunkedUpload(ctx);
      }
      return directUpload(ctx);
    }

    return Object.freeze({
      r2UploadWindow,
      withR2RequestSlot,
      withTelegramSlot,
      telegramDirectLimit: telegramWindow.directLimit,
      resolveChunkSizeForMode,
      sampleTelegramLink,
      hashPart,
      pausedChunkCheckpoint,
      endChunkSession,
      directUpload,
      chunkedUpload,
      uploadFile,
    });
  }

  // =========================================================================
  // Layer 4: Admin Files Uploader (self-contained, zero index.js injection)
  // =========================================================================

  /**
   * Adapter for the admin file dialog. Keeps its own storage capabilities
   * and resume state; callers supply a File and the already selected target.
   * @param {{protocol?: ReturnType<typeof createFileUploader>, fetcher?: typeof fetch, assertAllowed?: () => void,
   *   publicNodes?: () => KVaultAdminUploadNode[]}} [binding] - Explicit scoped workbench binding.
   */
  function createAdminFilesUploader(binding = {}) {
    // With no binding this is the unchanged legacy Files dialog. The native
    // workbench supplies one verified-session transport and a shared R2/TG
    // request window; guest bindings cannot inherit admin URLs/checkpoints.
    const fetcher = binding.fetcher || scope.fetch;
    const uploader = binding.protocol || createFileUploader({ env: scope, fetch: fetcher });
    let configured = null;
    let pendingOptions = null;
    // An open workbench row owns its checkpoint, not just a fingerprint in
    // localStorage shared by other tabs. Never serialize the row or the File.
    /** @type {WeakMap<object, {file:File, folderPath:string, fileId:string, uploadId:string, chunkSize:number,
     * state:NonNullable<ReturnType<typeof uploader.pausedChunkCheckpoint>>}>} */
    const liveResumes = new WeakMap();

    function fetchOptionsOnce(signal) {
      return (async () => {
        binding.assertAllowed?.();
        const { response, data: payload } = binding.publicNodes
          ? { response: { ok: true, status: 200 }, data: { options: binding.publicNodes() } }
          : await fetchJson(ADMIN_UPLOAD_PATH + "options", {
          fetcher,
          timeoutMs: 12000,
          request: { credentials: "same-origin", signal, cache: "no-store" },
        });
        signal?.throwIfAborted();
        const data = responseFields(payload);
        if (!response.ok || !Array.isArray(data.options)) {
          const error = response.status === 401 ? "登录已失效，请重新登录"
            : responseFields(data.error).message || (typeof data.error === "string" && data.error) || "暂时无法获取可用存储";
          throw Object.assign(new Error(String(error)), { status: response.status });
        }
        const nodes = new Map();
        for (const node of data.options) {
          // Even an overly broad public bootstrap must not grant admin multipart
          // endpoints or non-public providers in the native workbench.
          if (binding.publicNodes && (!["telegram", "r2"].includes(node?.id) || node.supportsChunkUpload !== false)) continue;
          if (!ADMIN_UPLOAD_MODES.has(node?.id) || typeof node.label !== "string" || !node.label ||
              !Number.isSafeInteger(node.maxBytes) || node.maxBytes <= 0 ||
              !Number.isSafeInteger(node.directThreshold) || node.directThreshold <= 0) continue;
          nodes.set(node.id, {
            id: node.id, label: node.label, maxBytes: node.maxBytes, directThreshold: node.directThreshold,
            supportsChunkUpload: node.supportsChunkUpload === true,
            ...((node.id === "telegram" || node.id === "r2") && node.streamDirect === true ? { streamDirect: true } : {}),
          });
        }
        configured = nodes;
        return [...nodes.values()].map(node => ({ ...node }));
      })();
    }

    /**
     * Shares one in-flight request; the network request is cancelled when
     * the last waiting caller aborts. The returned nodes are copies.
     * @param {{ signal?: AbortSignal }} [options]
     * @returns {Promise<KVaultAdminUploadNode[]>}
     */
    function getOptions({ signal } = {}) {
      if (signal?.aborted) {
        return Promise.reject(signal.reason || transportError("abort"));
      }
      if (!pendingOptions) {
        const internal = new AbortController();
        const entry = { controller: internal, waiters: 0, promise: null };
        entry.promise = fetchOptionsOnce(internal.signal).finally(() => {
          if (pendingOptions === entry) pendingOptions = null;
        });
        pendingOptions = entry;
      }
      const entry = pendingOptions;
      entry.waiters += 1;
      return new Promise((resolve, reject) => {
        let settled = false;
        const release = () => {
          if (settled) return false;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          return true;
        };
        const onAbort = () => {
          if (!release()) return;
          if (entry.waiters === 0) {
            if (pendingOptions === entry) pendingOptions = null;
            entry.controller.abort();
          }
          reject(signal.reason || transportError("abort"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          list => { if (release()) resolve(list.map(node => ({ ...node }))); },
          err => { if (release()) reject(err); },
        );
      });
    }

    async function adminResumeStore(storage, folderPath) {
      const hash = await hashFileBlob(new (scope.Blob)([JSON.stringify([storage, folderPath])]), scope.crypto);
      return createResumeStore((binding.publicNodes ? "publicChunkResume:" : "adminChunkResume:") + hash + ":");
    }
    /**
     * Looks up a matching original S3 session, not permission for a fresh
     * upload. Advisory only: the server still verifies the resume contract.
     * @param {File} file
     * @param {string} folderPath
     * @returns {Promise<({ fileId: string, uploadId: string, chunkSize?: number } & Record<string, unknown>) | null>}
     */
    async function findNativeResume(file, folderPath) {
      const store = await adminResumeStore("s3", folderPath);
      const fileId = await computeFileId(file);
      const saved = store.read(fileId);
      return matchesNativeS3Resume(saved, file, fileId) ? { ...saved, fileId } : null;
    }

    /** @typedef {{ folderPath: string, storage: KVaultAdminUploadStorage, signal?: AbortSignal, onProgress?: (update: KVaultAdminUploadProgress) => void, metricsQueuedAt?: number, resumeSlot?: object, shareOptions?: Record<string, unknown>, onDispatch?: (kind:string) => void, onDirectRejected?: () => void, onSession?: (uploadId:string, clear:()=>void, checkpoint?:{fileId:string,chunkSize:number}) => void, receiptOnly?:boolean, retryOriginal?: {name:string,size:number,lastModified:number,mode:string,folderPath:string,fileId?:string,uploadId?:string,chunkSize?:number}, onReceipt?: (result:Record<string,unknown>) => void }} AdminFilesUploadOptions */
    /** @overload @param {File} file @param {AdminFilesUploadOptions} options @returns {Promise<KVaultAdminUploadResult>} */
    /**
     * Resolves only once the storage receipt has been verified. Cancellation
     * rejects; an uncertain result also rejects (with outcomeUnknown) and
     * must not be blindly replayed. Supply a stable, private resumeSlot per queue
     * row to preserve its same-page multipart checkpoint across pause/retry.
     * Admin workspaces can opt into bounded FloodWait retries by handling
     * onDirectRejected while retaining the original task and lock.
     * @param {File} file
     * @param {Partial<AdminFilesUploadOptions>} [options]
     * @returns {Promise<KVaultAdminUploadResult>}
     */
    async function upload(file, { folderPath, storage, signal, onProgress, metricsQueuedAt, resumeSlot, shareOptions, onDispatch, onDirectRejected, onSession, onReceipt,retryOriginal,receiptOnly } = {}) {
      binding.assertAllowed?.();
      signal?.throwIfAborted();
      if (!configured) await getOptions({ signal });
      const node = configured.get(storage);
      if (!node) throw new Error("请选择可用的存储节点");
      if (!file || typeof file.slice !== "function" || !Number.isSafeInteger(file.size) ||
          file.size < 0 || (file.size > node.maxBytes && node.id !== "s3")) {
        throw new Error("文件大小超出此存储节点的允许范围");
      }
      if (typeof folderPath !== "string" || /[\x00-\x1f\x7f\\]/.test(folderPath) ||
          (folderPath && !folderPath.split("/").every(part => part && part === part.trim() && part !== "." && part !== ".."))) {
        throw new Error("上传目录无效");
      }

      const origin = scope.location.origin;
      const endpoint = action => binding.publicNodes
        ? origin + (action === "direct" ? "/upload" : "/api/chunked-upload/" + action)
        : origin + ADMIN_UPLOAD_PATH + action;
      const oversize = file.size > node.maxBytes;
      // Optional native handoff. A bookmark never overrides the named File,
      // owner, provider, path or SHA. Never discover a *different* checkpoint.
      let original=null;
      if(retryOriginal){
        const r=retryOriginal;
        if(binding.publicNodes || r.name!==file.name || r.size!==file.size || r.lastModified!==file.lastModified ||
           r.mode!==storage || r.folderPath!==folderPath)throw new Error("所选文件或目标与原记录不一致");
        if(r.uploadId){
          if(!/^[0-9a-f]{16,64}$/i.test(r.uploadId) || !/^sha256-sample-v1-[a-f0-9]{64}$/.test(r.fileId || "") ||
             await computeFileId(file)!==r.fileId)throw new Error("文件指纹与原分片记录不匹配");
          signal?.throwIfAborted();binding.assertAllowed?.();
          original={fileId:r.fileId,uploadId:r.uploadId,chunkSize:r.chunkSize};
        }
      }
      if(receiptOnly&&!original)throw unknownCompletion();
      // A persisted bookmark still has its own admission rules. A live row
      // can only use a checkpoint issued by this client for the same File.
      const slot = !binding.publicNodes && !retryOriginal ? resumeSlot : null;
      const live = slot && liveResumes.get(slot);
      if (live && (live.file !== file || live.folderPath !== folderPath || live.state.mode !== storage)) throw unknownCompletion();
      const known = retryOriginal ? original : live || (oversize ? await findNativeResume(file, folderPath) : null);
      if(oversize && (retryOriginal || live) && !matchesNativeS3Resume({mode:storage,fileName:file.name,size:file.size,uploadId:known?.uploadId},file,known?.fileId))throw new Error("原记录不满足原生 S3 核对条件");
      if (oversize && !known) throw new Error("文件大小超出此存储节点的允许范围");
      // Direct uploads never touch a checkpoint. Hashing a folder for each
      // file would needlessly delay and potentially reorder queued sends.
      const resumeStore = usesChunkedUpload(file.size, node, known?.uploadId)
        ? await adminResumeStore(node.id, folderPath) : null;
      signal?.throwIfAborted();
      // The legacy document stored checkpoints in a different namespace. Only
      // consult it for the explicitly pinned original sampled session; a same-
      // name/file collision in another folder is never admission to that upload.
      const legacyStore=original ? createResumeStore("chunkResume:") : null;
      const readCheckpoint=id=>{
        if (live && live.fileId === id) return live.state;
        const own=resumeStore.read(id);
        if(!original || !legacyStore || id!==original.fileId || own?.uploadId===original.uploadId)return own;
        const saved=legacyStore.read(id);
        return saved?.uploadId===original.uploadId && saved.mode===node.id && saved.fileName===file.name && saved.size===file.size ? saved : null;
      };

      const activeXhrs = new Set();
      const abortControllers = new Set();
      let aborted = false;
      const task = {
        name: file.name,
        size: file.size,
        file,
        targetMode: node.id,
        metricsQueuedAt,
        folderPath,
        status: "uploading",
        statusText: "准备上传",
        uploadedBytes: 0,
        uploadId: null,
        chunkSize: 0,
        chunkDone: [],
        parts: null,
        fileId: null,
        directStarted: false,
        directBodySent: false,
        completionUncertain: false,
        ...(known ? { fileId: known.fileId, uploadId: known.uploadId, reconcileOnly: !live, chunkSize: known.chunkSize } : {}),
      };

      const metrics = scope.KVaultUploadMetrics;
      const measure = (field, run) => metrics ? metrics.measure(task, field, run) : run();
      let outcome = "failed";
      metrics?.start(task, "admin");

      const isActive = () => !aborted && !signal?.aborted;
      const assertActive = () => {
        if (!isActive()) throw new Error("__ABORTED__");
        binding.assertAllowed?.();
      };

      let speedBps = 0, sampleAt = null, sampleBytes = 0;
      const resetSpeed = () => {
        speedBps = sampleBytes = 0;
        sampleAt = null;
      };
      const notify = (done = false) => {
        if (!done && !isActive()) return;
        const bytes = Math.min(file.size, Math.max(0, Number(task.uploadedBytes) || 0));
        const processing = task.directBodySent || task.status === "processing" || (file.size > 0 && bytes === file.size);
        // A progress listener is not part of the upload's commit path.
        try {
          onProgress?.({
            bytes: done ? file.size : bytes,
            totalBytes: file.size,
            percent: done ? 100 : computeProgressPercent(bytes, file.size),
            speedBps: done || processing ? 0 : speedBps,
            bodySent: task.directBodySent === true,
            phase: done ? "success" : processing ? "processing" : "uploading",
            text: done ? "已上传" : task.statusText,
          });
        } catch {}
      };

      const stop = () => {
        aborted = true;
        for (const xhr of Array.from(activeXhrs)) {
          activeXhrs.delete(xhr);
          try { xhr.abort(); } catch {}
        }
        for (const ctrl of Array.from(abortControllers)) {
          abortControllers.delete(ctrl);
          try { ctrl.abort(); } catch {}
        }
      };
      signal?.addEventListener("abort", stop, { once: true });

      let telegramBodySent;
      const withSlot = async (mode, send, bytes = file.size, adaptiveR2 = false, kind = "chunk", pipeline, raw = false) => {
        const slot = mode === "telegram" ? uploader.withTelegramSlot : mode === "r2" ? uploader.withR2RequestSlot : null;
        if (!slot) return send();
        const ctrl = new AbortController();
        abortControllers.add(ctrl);
        try {
          const dispatch = acknowledge => {
            assertActive();
            return send(ctrl.signal, acknowledge);
          };
          if (mode === "telegram") {
            if (kind !== "direct" || binding.publicNodes) return await slot(ctrl.signal, dispatch, { pipeline });
            return await slot(ctrl.signal, bodySent => {
              telegramBodySent = bodySent;
              return dispatch();
            }, {
              direct: true,
              streamBytes: raw && !retryOriginal ? bytes : 0,
              measureWait: run => measure("cooldownMs", run),
              // A second custom slug must see the first file's publication.
              overlap: !shareOptions?.slug && !shareOptions?.shareSlug,
              onWait(seconds) {
                task.statusText = seconds ? "等待频道可用 (" + seconds + "s)" : "上传中";
                notify();
              },
            });
          }
          return await slot(ctrl.signal, dispatch, bytes, adaptiveR2);
        } catch (error) {
          if (ctrl.signal.aborted) throw new Error("__ABORTED__");
          throw error;
        } finally {
          abortControllers.delete(ctrl);
        }
      };

      const sendXhr = (url, body, onXhrProgress, timeoutMs, contentType, sha256, ticket, headers, onBodySent) => {
        let bodySent = false;
        // Sum actual sends across parallel parts. Checkpoints can include earlier
        // sessions and must never contribute to the current speed sample.
        const direct = url === endpoint("direct");
        let lastLoaded = 0;
        if (!direct) sampleAt ??= Date.now();
        const sample = metrics?.request(task, url, body?.size ?? file.size);
        assertActive();
        const request = xhrJson(url, {
          signal,
          onBytes: bytes => sample?.progress(bytes),
          body,
          timeoutMs,
          withCredentials: true,
          headers: { ...headers, "Content-Type": contentType, "X-Upload-Permit": ticket, "X-Chunk-SHA256": sha256 },
          onProgress: (loaded, total) => {
            if (total > 0 && loaded >= total) bodySent = true;
            if (!direct && loaded > lastLoaded) {
              const now = Date.now();
              sampleAt ??= now;
              sampleBytes += loaded - lastLoaded;
              lastLoaded = loaded;
              if (now - sampleAt >= 400) {
                speedBps = sampleBytes * 1000 / (now - sampleAt);
                sampleAt = now;
                sampleBytes = 0;
              }
            }
            onXhrProgress?.(loaded, total);
          },
          onSent: () => {
            sample?.sent();
            bodySent = true;
            if (direct) telegramBodySent?.();
            else onBodySent?.();
            if (task.directStarted && !task.directBodySent) {
              task.directBodySent = true;
              notify();
            }
          },
          onOpen: xhr => {
            assertActive();
            if (direct) { task.directStarted = true; onDispatch?.("direct"); }
            activeXhrs.add(xhr);
          },
          onSettled: xhr => {
            sample?.finish();
            activeXhrs.delete(xhr);
          },
        });
        return request.then(({ ok, status, data, text, retryAfter }) => {
          if (ok) return data || {};
          if (status === 503 && !responseFields(data).code && !responseFields(responseFields(data).error).code) {
            const edgeCode = /\b(?:1102|1019)\b/.exec(text)?.[0];
            data = withResponseCode(data, edgeCode ? "EDGE_" + edgeCode : "HTTP_503_NO_CODE");
          }
          throw uploadResponseError(status, data, "HTTP " + status, parseRetryAfterMs(retryAfter));
        }).catch(error => {
          if (bodySent) error.bodySent = true;
          throw error;
        });
      };

      const fetchControl = async (url, fetchOptions = {}, timeoutMs) => {
        const ctrl = new AbortController();
        abortControllers.add(ctrl);
        try {
          /** @type {RequestInit} */
          const req = Object.assign({ credentials: /** @type {const} */ ("include") }, fetchOptions);
          if (!req.signal) req.signal = ctrl.signal;
          assertActive();
          if (url === endpoint("complete")) onDispatch?.("complete");
          const result = await fetchJson(url, { request: req, fetcher, timeoutMs });
          if (url === endpoint("complete") &&
              (result.response.ok || result.response.status === 408 || result.response.status >= 500) &&
              responseFields(result.data).code !== "CHUNKS_INCOMPLETE") {
            task.completionUncertain = true;
          }
          return result;
        } catch (err) {
          if (url === endpoint("complete")) task.completionUncertain = true;
          if (err && err.name === "AbortError") {
            if (!isActive()) throw new Error("__ABORTED__");
            /** @type {UploadFault} */
            const tErr = new Error("网络请求超时");
            tErr.isTimeout = true;
            throw tErr;
          }
          if (err instanceof Error && hasFields(err) && !err.retryable) err.networkError = true;
          throw err;
        } finally {
          abortControllers.delete(ctrl);
        }
      };

      const sleepForTask = (ms, onTick) => {
        const totalMs = Math.max(0, Number(ms) || 0);
        if (totalMs <= 0) return Promise.resolve();
        const deadline = Date.now() + totalMs;
        let lastSec = Math.max(1, Math.ceil(totalMs / 1000));
        if (typeof onTick === "function") onTick(lastSec);
        return new Promise(resolve => {
          const step = 120;
          const timer = setInterval(() => {
            const remain = deadline - Date.now();
            if (!isActive() || remain <= 0) {
              clearInterval(timer);
              resolve();
              return;
            }
            const sec = Math.max(1, Math.ceil(remain / 1000));
            if (sec !== lastSec) {
              lastSec = sec;
              if (typeof onTick === "function") onTick(sec);
            }
          }, Math.min(step, Math.max(1, totalMs)));
        });
      };

      const waitForOnline = async err => {
        if (err.status || !(err.networkError || err.isTimeout) || scope.navigator?.onLine !== false) return false;
        task.statusText = "上传连接中断，等待网络恢复...";
        notify();
        const probeAt = Date.now() + 10000;
        await new Promise(resolve => {
          const finish = () => {
            clearInterval(timer);
            scope.removeEventListener?.("online", finish);
            resolve();
          };
          const timer = setInterval(() => {
            if (!isActive() || scope.navigator?.onLine !== false || Date.now() >= probeAt) finish();
          }, 200);
          scope.addEventListener?.("online", finish, { once: true });
        });
        assertActive();
        return true;
      };

      /** @type {{value: (Record<string, unknown> & {src?:unknown})|null}} */
      const finalReceipt = { value: null };
      try {
        signal?.throwIfAborted();
        notify();
        await uploader.uploadFile({
          item: task,
          mode: node.id,
          folderPath,
          shareOptions: shareOptions || null,
          limit: node,
          directThreshold: node.directThreshold,
          strictNoReplay: true,
          onDirectRejected: binding.publicNodes ? undefined : onDirectRejected,
          disableResumeLookup: Boolean(retryOriginal),
          pinStorage: Boolean(retryOriginal || live),
          pinSession: Boolean(live),
          receiptOnly: receiptOnly===true,
          endpoint,
          isActive,
          assertActive,
          withSlot,
          sendXhr,
          fetchControl,
          readResume: readCheckpoint,
          writeResume: (id, state) => {
            const pinnedId = (slot && liveResumes.get(slot)?.uploadId) || original?.uploadId;
            const durable = pinnedId && resumeStore.read(id);
            if (!durable || durable.uploadId === pinnedId) resumeStore.write(id, state);
            if (slot) liveResumes.set(slot, { file, folderPath, fileId:id, uploadId:state.uploadId, chunkSize:state.chunkSize, state });
            if (state?.uploadId) onSession?.(state.uploadId, () => {
              if (slot && liveResumes.get(slot)?.uploadId === state.uploadId) liveResumes.delete(slot);
              // A different tab or a later session may own a newer checkpoint.
              if (resumeStore.read(id)?.uploadId === state.uploadId) resumeStore.clear(id);
            }, {fileId:id,chunkSize:state.chunkSize});
          },
          clearResume: id => resumeStore.clear(id),
          waitForOnline,
          sleep: ms => sleepForTask(ms),
          sleepCountdown: (ms, onTick) => sleepForTask(ms, onTick),
          measure,
          measureRetry: (cooldown, waitFn) => measure(cooldown ? "cooldownMs" : "retryWaitMs", waitFn),
          onStatus: text => {
            if (text !== undefined && text !== task.statusText) {
              task.statusText = text;
              notify();
            }
          },
          onProgress: (bytes, speed) => {
            if (speed !== undefined) speedBps = speed;
            if (bytes !== task.uploadedBytes) {
              task.uploadedBytes = bytes;
              notify();
            }
          },
          onPartProgress: bytes => {
            if (bytes !== task.uploadedBytes) {
              task.uploadedBytes = bytes;
              notify();
            }
          },
          onBeforeParts: resetSpeed,
          onClearSpeed: () => {
            resetSpeed();
            notify();
          },
          onResetProgress: () => {
            resetSpeed();
            if (task.uploadedBytes !== 0) {
              task.uploadedBytes = 0;
              notify();
            }
          },
          onFreshSession: () => {
            task.uploadedBytes = 0;
          },
          onCheckpoint: bytes => {
            task.uploadedBytes = bytes;
            notify();
          },
          onEnteringComplete: (bytes, statusText) => {
            task.status = "processing";
            task.statusText = statusText;
            task.uploadedBytes = bytes;
            notify();
          },
          onComplete: result => {
            if (!result?.src) throw new Error("存储回执无效");
            if (slot) liveResumes.delete(slot);
            if (resumeStore && resumeStore.read(task.fileId)?.uploadId === task.uploadId) {
              resumeStore.clear(task.fileId);
            }
            if(legacyStore && legacyStore.read(task.fileId)?.uploadId===original.uploadId)legacyStore.clear(task.fileId);
            task.uploadId = null;
            task.chunkSize = 0;
            task.chunkDone = [];
            task.parts = null;
            task.uploadedBytes = file.size;
            finalReceipt.value = result;
          },
        });

        const filePrefix = "/file/";
        const finalResult = finalReceipt.value;
        const rawSrc = finalResult?.src || "";
        const key = typeof rawSrc === "string" && rawSrc.startsWith(filePrefix) ? rawSrc.slice(filePrefix.length) : "";
        if (!key) throw new Error("存储回执无效");
        // Upload responses return raw object keys, including literal #, ?, and
        // slashes. Encode that key as one segment just like the admin file list.
        const url = origin + filePrefix + encodeURIComponent(key);
        outcome = "complete";
        onReceipt?.(finalResult);
        notify(true);
        return { name: file.name, url, size: file.size };
      } catch (error) {
        // Explicit user cancellation must always surface as AbortError rather than
        // being misclassified as an ambiguous network failure.
        if (signal?.aborted) { outcome = "abort"; signal.throwIfAborted(); }
        const status = Number(error?.status);
        if (isUnknownResult(error) || task.completionUncertain ||
            (task.directStarted && (!status || status === 408 || status >= 500))) {
          outcome = "unknown";
          throw Object.assign(new Error("无法确认文件是否已保存，请先刷新文件列表核对，再决定是否重传"), {
            outcomeUnknown: true, retryable: false,
          });
        }
        if (status === 401) {
          throw Object.assign(new Error("登录已失效，请重新登录"), { status, retryable: false });
        }
        throw error;
      } finally {
        signal?.removeEventListener("abort", stop);
        stop();
        metrics?.finish(task, outcome);
      }
    }

    return Object.freeze({ getOptions, upload, findNativeResume });
  }

  const api = Object.freeze({
    // Layer 1: Transport & stream primitives
    xhrJson,
    fetchJson,
    controlTimeoutMs,
    isUnknownResult,
    unknownCompletion,
    readJson,
    readTransferEvents,
    // Layer 2: Progress, scheduling, retry & concurrency primitives
    computeUploadedBytes,
    computeProgressPercent,
    scaleProgress,
    createTaskScheduler,
    createRequestSemaphore,
    createR2UploadWindow,
    retry,
    createPlan,
    runParts,
    SKIP_PART,
    // Layer 3: Shared file upload protocol
    MAX_TOTAL_CHUNKS,
    MIN_CHUNK_SIZE,
    DEFAULT_UPLOAD_LIMITS,
    uploadResponseError,
    parseRetryAfterMs,
    isRateLimitError,
    formatRetryReason,
    describeChunkFailure,
    isUploadExpiredError,
    isTransientUploadError,
    computeRetryDelay,
    estimateTimeout,
    getUploadLimit,
    usesChunkedUpload,
    hashFileBlob,
    computeFileId,
    createPartHasher,
    createResumeStore,
    matchesNativeS3Resume,
    createTelegramLinkTracker,
    sleepWithSignal,
    startTelegramPart,
    noteTelegramReceipt,
    prepareTelegramSend,
    createFileUploader,
    // Layer 4: Entrypoint clients
    createAdminFilesUploader,
  });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (scope && typeof scope === "object") scope.KVaultUploadEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
