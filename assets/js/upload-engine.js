/* Shared browser upload mechanics. Adapters own authorization, wire
 * endpoints, receipt validation and whether an operation can be retried. */
(function (scope) {
  "use strict";
  function transportError(kind) {
    const error = new Error(kind === "abort" ? "__ABORTED__" : kind === "timeout" ? "网络请求超时" : "网络连接失败，上传中断");
    if (kind === "timeout") error.isTimeout = true;
    if (kind === "network") error.networkError = true;
    return error;
  }

  // Resolve HTTP responses (including errors), rejecting only on transport
  // failure. XHR's "sent" signal means bytes went out, not a stored receipt.
  function xhrJson(url, options = {}) {
    let xhr = null, settled = false, abort = null;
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
    promise._xhr = xhr;
    if (options.onSettled) {
      const done = () => options.onSettled(xhr);
      promise.then(done, done).catch(() => {});
    }
    return promise;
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

  // The caller chooses fetch credentials and its parser; a deadline covers
  // both response headers and JSON body. Never assign retryability to a write.
  async function fetchJson(url, options = {}) {
    const { request = {}, timeoutMs, parse = readJson, fetcher = scope.fetch } = options;
    const signal = request.signal;
    if (signal?.aborted) throw signal.reason || transportError("abort");
    const controller = timeoutMs > 0 ? new AbortController() : null;
    let timer, timedOut = false;
    const onAbort = () => controller.abort(signal.reason);
    if (controller) {
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    }
    try {
      const response = await fetcher(url, controller ? { ...request, signal: controller.signal } : request);
      return { response, data: await parse(response) };
    } catch (error) {
      if (timedOut) throw transportError("timeout");
      throw error;
    } finally {
      if (controller) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  async function readTransferEvents(response, {onEvent, missingBody, missingResult, invalidEvent} = {}) {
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
        carry += decoder.decode(step.value, {stream: !done});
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

  function scaleProgress(loaded,total,bytes) {
    if (!(total>0) || !(bytes>0)) return 0;
    return Math.min(bytes,Math.max(0,Math.round(bytes*(Number(loaded)||0)/total)));
  }
  function computeProgressPercent(displayBytes, fileSize) {
    if (!fileSize || fileSize <= 0) return 0;
    const clamped = Math.max(0, Math.min(fileSize, Number(displayBytes) || 0));
    return Math.min(99, Math.round((clamped / fileSize) * 99));
  }

  function createRequestSemaphore(limit) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("并发上限无效");
    let available = limit;
    const waiting = [];

    return async function withSlot(signal, request) {
      signal?.throwIfAborted();
      if (available > 0) available--;
      else await new Promise((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          const index = waiting.indexOf(grant);
          if (index >= 0) waiting.splice(index, 1);
          reject(signal.reason || transportError("abort"));
        };
        waiting.push(grant);
        signal?.addEventListener("abort", cancel, { once: true });
      });
      try {
        signal?.throwIfAborted();
        return await request();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else available++;
      }
    };
  }

  // One admission window for the whole page, not one per file. Only opted-in
  // native multipart requests provide evidence for raising the old two-slot cap.
  function createR2UploadWindow(now = () => scope.performance.now()) {
    const BASE = 2, MAX = 4, BYTE_LIMIT = 128 * 1024 * 1024;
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

  // "again" is reserved for reconnect/transport probes and doesn't consume an
  // online attempt. The adapter decides, and may veto even a nominal 5xx.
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
    const pending = Array.from({length: plan.totalParts}, (_, i) => i).filter(i => !done.has(i));
    const concurrency = Math.max(1, Math.min(pending.length, Number.isInteger(options.concurrency) ? options.concurrency : 1, 16));
    let cursor = 0, error, failed = false;
    let confirmedBytes = computeUploadedBytes(done, plan.partSize, plan.size);
    const snapshot = () => {
      const pendingBytes = [...transmitting.values()].reduce((sum, n) => sum + n, 0);
      return { confirmedBytes, displayBytes: Math.min(plan.size, confirmedBytes + pendingBytes),
        confirmedParts: done.size, totalParts: plan.totalParts, totalBytes: plan.size };
    };
    const notify = (part) => options.onProgress?.(snapshot(), part);
    notify(null);
    const active = () => options.shouldContinue?.() !== false;
    async function worker() {
      while (!failed && cursor < pending.length && active()) {
        const part = plan.range(pending[cursor++]);
        let writing = true;
        const report = (rawBytes) => {
          if (!writing || !active() || done.has(part.index)) return;
          const bytes = Math.min(part.size, Math.max(0, Number(rawBytes) || 0));
          if ((transmitting.get(part.index) || 0) === bytes) return;
          transmitting.set(part.index, bytes);
          notify(part);
        };
        try {
          const result = await options.send(part, { report, reset: () => report(0), snapshot, canRetry: () => !failed && active() });
          if (result === SKIP_PART) continue;
          options.assertActive?.();
          if (done.has(part.index)) continue;
          done.add(part.index);
          confirmedBytes += part.size;
          transmitting.delete(part.index);
          options.onConfirmed?.(part, result, snapshot());
        } catch (err) {
          if (!failed) { failed = true; error = err; }
        } finally {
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

  const ADMIN_UPLOAD_PATH = "/api/manage/upload/";
  const ADMIN_UPLOAD_MODES = new Set(["telegram", "r2", "s3", "discord", "huggingface", "webdav", "github"]);
  let adminProtocolPromise;

  function loadAdminUploadProtocol() {
    if (typeof scope.KVaultHeadlessFileUpload === "function") return Promise.resolve(scope.KVaultHeadlessFileUpload);
    if (adminProtocolPromise) return adminProtocolPromise;
    adminProtocolPromise = new Promise((resolve, reject) => {
      const script = scope.document.createElement("script");
      script.src = "/assets/js/index.js";
      script.dataset.kvaultUploadAdapter = "1";
      const finish = (error, adapter) => {
        clearTimeout(timer);
        script.remove();
        if (error) reject(error);
        else resolve(adapter);
      };
      const unavailable = () => finish(new Error("无法加载上传组件，请重试"));
      const timer = setTimeout(unavailable, 15000);
      script.onerror = unavailable;
      script.onload = () => typeof scope.KVaultHeadlessFileUpload === "function"
        ? finish(null, scope.KVaultHeadlessFileUpload) : unavailable();
      scope.document.head.append(script);
    }).catch(error => { adminProtocolPromise = null; throw error; });
    return adminProtocolPromise;
  }

  function createAdminFilesUploader() {
    let configured = null;
    async function getOptions({ signal } = {}) {
      const { response, data } = await fetchJson(ADMIN_UPLOAD_PATH + "options", {
        timeoutMs: 12000, request: { credentials: "same-origin", signal, cache: "no-store" },
      });
      signal?.throwIfAborted();
      if (!response.ok || !Array.isArray(data?.options)) {
        const error = response.status === 401 ? "登录已失效，请重新登录"
          : data?.error?.message || (typeof data?.error === "string" && data.error) || "暂时无法获取可用存储";
        throw Object.assign(new Error(error), { status: response.status });
      }
      const nodes = new Map();
      for (const node of data.options) {
        if (!ADMIN_UPLOAD_MODES.has(node?.id) || typeof node.label !== "string" || !node.label ||
            !Number.isSafeInteger(node.maxBytes) || node.maxBytes <= 0 ||
            !Number.isSafeInteger(node.directThreshold) || node.directThreshold <= 0) continue;
        nodes.set(node.id, {
          id: node.id, label: node.label, maxBytes: node.maxBytes, directThreshold: node.directThreshold,
          supportsChunkUpload: node.supportsChunkUpload === true,
          ...(node.id === "telegram" && node.streamDirect === true ? { streamDirect: true } : {}),
        });
      }
      configured = nodes;
      return [...nodes.values()].map(node => ({ ...node }));
    }
    async function upload(file, { folderPath, storage, signal, onProgress } = {}) {
      signal?.throwIfAborted();
      if (!configured) await getOptions({ signal });
      const node = configured.get(storage);
      if (!node) throw new Error("请选择可用的存储节点");
      if (!file || typeof file.slice !== "function" || !Number.isSafeInteger(file.size) ||
          file.size < 0 || file.size > node.maxBytes) throw new Error("文件大小超出此存储节点的允许范围");
      if (typeof folderPath !== "string" || /[\x00-\x1f\x7f\\]/.test(folderPath) ||
          (folderPath && !folderPath.split("/").every(part => part && part === part.trim() && part !== "." && part !== ".."))) {
        throw new Error("上传目录无效");
      }
      const adapter = await loadAdminUploadProtocol();
      signal?.throwIfAborted();
      return adapter(file, { folderPath, node, signal, onProgress });
    }
    return Object.freeze({ getOptions, upload });
  }

  // Explicit halt for range-fallback/AirDrop adapters, never an ACK.
  const SKIP_PART = Symbol("upload-part-skipped");
  const api = Object.freeze({ xhrJson, fetchJson, readJson, readTransferEvents, retry, createPlan, runParts,
    computeUploadedBytes, computeProgressPercent, scaleProgress, createRequestSemaphore, createR2UploadWindow, createAdminFilesUploader, SKIP_PART });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (scope && typeof scope === "object") scope.KVaultUploadEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
