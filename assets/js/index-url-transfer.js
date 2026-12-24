// @ts-check
;(function () {
  "use strict";

  // URL 转存与本地文件共用入口创建的请求窗口及进度记录；不要在这里另建一套。
  /** @param {BrowserUrlTransferDeps} deps Auxiliary progress observers never own a server receipt. */
  const fragment = ({
    UploadEngine, r2UploadWindow, withR2RequestSlot, withTelegramSlot,
    workbenchSnapshot, settledUpload, trackWorkbenchUpload, finishWorkbenchUpload,
  }) => ({
    computed: {
      urlActiveCount() {
        const active = new Set(["queued", "connecting", "transferring", "resuming", "saving", "finalizing"]);
        return this.urlTasks.filter((t) => active.has(t.phase)).length;
      },
      /** @this {{urlActiveCount:number}} */
      urlUploading() {
        return this.urlActiveCount > 0;
      },
      urlDoneCount() {
        return this.urlTasks.filter((t) => t.phase === "done").length;
      },
      urlFailedCount() {
        return this.urlTasks.filter((t) => t.phase === "failed" || t.phase === "canceled").length;
      },
      urlRetryableFailedCount() {
        return this.urlTasks.filter((t) => !t.cancelPending && !t.outcomeUnknown && (t.phase === "canceled" || t.phase === "failed")).length;
      },
      urlBatchParsed() {
        return this.extractValidUrls(this.urlBatchText);
      },
      urlTransferLimitHint() {
        const mode = this.storageMode;
        const label = this.storageLabel(mode);
        const guestCap = this.guestUploadConfig?.maxFileSize;
        const limit = this.uploadLimits?.[mode];
        const candidate = Number(limit?.urlMaxBytes);
        const hasLimit = Number.isFinite(candidate) && candidate > 0;
        if (!hasLimit && !guestCap) return `${label}（以源站预检为准）`;
        const effective = guestCap ? Math.min(hasLimit ? candidate : guestCap, guestCap) : candidate;
        const extra = !guestCap && limit?.supportsRangeUpload ? " · 较大文件需源站支持 Range" : "";
        return `${label}（${guestCap ? "访客限" : "最高"} ${this.formatSize(effective)}${extra}）`;
      },
      urlTransferLabel() {
        return this.urlTaskPhaseLabel(this.urlTransfer);
      },
      urlTransferPercent() {
        return this.urlTaskPercent(this.urlTransfer);
      },
    },
    methods: {
      workspaceUrlFetch(url, { signal, ...options }) {
        if (this.workspaceRole) this.requireWorkspaceOwner();
        return fetch(url, { ...options, signal });
      },
      workspaceUrlEndpoint() {
        return this.baseURL + (this.workspaceRole === "admin" ? "/api/manage/upload/url" : "/api/upload-from-url");
      },
      safeDecodeFileName(str) {
        if (!str) return "";
        try {
          let decoded = decodeURIComponent(str);
          if (decoded.includes("%")) { try { decoded = decodeURIComponent(decoded); } catch (_) {} }
          return decoded;
        } catch (_) { return str; }
      },
      parseUrlFileName(rawUrl) {
        try {
          const u = new URL(rawUrl, window.location.origin);
          const pathname = u.pathname;
          const rawName = pathname.substring(pathname.lastIndexOf("/") + 1);
          return this.safeDecodeFileName(rawName) || "remote_file";
        } catch (_) {
          const segment = (rawUrl || "").split("?")[0].split("#")[0].split("/").pop();
          return this.safeDecodeFileName(segment) || "remote_file";
        }
      },
      extractValidUrls(rawText, maxCount = 20) {
        const lines = String(rawText || "").split(/[\r\n\s]+/);
        const seen = new Set();
        const out = [];
        for (const token of lines) {
          const trimmed = token.trim();
          if (!trimmed || !/^https?:\/\//i.test(trimmed)) continue;
          try {
            const parsed = new URL(trimmed);
            if (!["http:", "https:"].includes(parsed.protocol)) continue;
            if (seen.has(parsed.href)) continue;
            seen.add(parsed.href);
            out.push(parsed.href);
            if (out.length >= maxCount) break;
          } catch (_) {}
        }
        return out;
      },
      onUrlInputChange() {
        if (this.urlProbeResult && this.urlProbeResult.inputUrl !== this.urlToUpload.trim()) {
          this.urlProbeResult = null;
        }
        if (this.urlProbeError) this.urlProbeError = "";
      },
      onUrlSinglePaste(event) {
        const text = event?.clipboardData?.getData("text") || "";
        const urls = this.extractValidUrls(text);
        if (urls.length >= 2) {
          event.preventDefault();
          this.urlBatchMode = true;
          this.urlBatchText = urls.join("\n");
          this.urlProbeResult = null;
          this.urlProbeError = "";
          this.showToast(`已识别 ${urls.length} 条链接，已切换到批量导入`, "success");
        }
      },
      async pasteUrlFromClipboard() {
        try {
          const text = await navigator.clipboard.readText();
          const urls = this.extractValidUrls(text);
          if (!urls.length) {
            this.showToast("剪贴板中未检测到有效的 HTTP/HTTPS 链接", "warning");
            return;
          }
          if (urls.length >= 2) {
            this.urlBatchMode = true;
            this.urlBatchText = urls.join("\n");
            this.urlProbeResult = null;
            this.urlProbeError = "";
            this.showToast(`已粘贴 ${urls.length} 条链接到批量列表`, "success");
          } else {
            this.urlBatchMode = false;
            this.urlToUpload = urls[0];
            this.onUrlInputChange();
          }
        } catch (_) {
          this.showToast("无法读取剪贴板，请直接粘贴", "warning");
        }
      },
      async probeUrl() {
        const raw = this.urlToUpload.trim();
        if (!raw || !(this.workspaceRole ? this.guardNewUpload() : this.guardUploadAllowed())) return;
        const urls = this.extractValidUrls(raw, 1);
        if (!urls.length) {
          this.urlProbeError = "请输入有效的 HTTP/HTTPS 文件直链";
          return;
        }
        if (this._urlProbeAbort) {
          try { this._urlProbeAbort.abort(); } catch (_) {}
        }
        const controller = new AbortController();
        this._urlProbeAbort = controller;
        this.urlProbing = true;
        this.urlProbeError = "";
        this.urlProbeResult = null;
        try {
          const res = await this.workspaceUrlFetch(this.workspaceUrlEndpoint(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            signal: controller.signal,
            body: JSON.stringify({
              action: "probe",
              url: urls[0],
              referer: this.urlReferer.trim() || undefined,
              customFileName: this.urlCustomFileName.trim() || undefined,
              fileName: this.parseUrlFileName(urls[0]),
              storageMode: this.storageMode,
              overflowFallback: this.overflowFallbackActive,
              overflowFallbackMode: this.overflowFallbackMode,
            }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) {
            throw this.uploadResponseError(res.status, data, "无法预检该链接");
          }
          this.urlProbeResult = { ...data, inputUrl: raw };
        } catch (error) {
          if (error?.name === "AbortError") return;
          this.urlProbeError = this.recordUploadAccessError(error) || error.message || "预检失败";
        } finally {
          if (this._urlProbeAbort === controller) {
            this._urlProbeAbort = null;
            this.urlProbing = false;
          }
        }
      },
      async uploadFromUrl() {
        const raw = this.urlToUpload.trim();
        if (!raw || !(this.workspaceRole ? this.guardNewUpload() : this.guardUploadAllowed())) return;
        const urls = this.extractValidUrls(raw, 20);
        if (!urls.length) {
          this.showToast("请输入有效的 HTTP/HTTPS 文件直链", "error");
          return;
        }
        const customFileName = urls.length === 1 ? this.urlCustomFileName.trim() : "";
        const referer = this.urlReferer.trim();
        const cachedProbe =
          urls.length === 1 &&
          this.urlProbeResult &&
          this.urlProbeResult.inputUrl === raw
            ? this.urlProbeResult
            : null;
        const items = urls.map((url) => ({ url, customFileName, referer, probe: cachedProbe }));
        this.enqueueUrlItems(items);
        this.urlToUpload = "";
        this.urlCustomFileName = "";
        this.urlProbeResult = null;
        this.urlProbeError = "";
      },
      uploadBatchUrls() {
        if (!(this.workspaceRole ? this.guardNewUpload() : this.guardUploadAllowed())) return;
        const urls = this.urlBatchParsed;
        if (!urls.length) {
          this.showToast("请粘贴至少一条有效的 HTTP/HTTPS 链接", "warning");
          return;
        }
        const referer = this.urlReferer.trim();
        this.enqueueUrlItems(urls.map((url) => ({ url, customFileName: "", referer })));
        this.urlBatchText = "";
        this.showToast(`已将 ${urls.length} 个链接加入转存队列`, "success");
      },
      enqueueUrlItems(items) {
        if (this.workspaceRole && !this.guardNewUpload()) return;
        const { folderPath, storageMode } = this;
        const overflowFallback = this.overflowFallbackActive;
        const overflowFallbackMode = this.overflowFallbackMode;
        const shareOptions = this.buildShareOptions();

        const created = [];
        for (const item of items) {
          let host = "";
          try { host = new URL(item.url).hostname; } catch (_) {}
          const fallbackName = this.parseUrlFileName(item.url);
          const probe = item.probe || null;
          const task = {
            id: `url_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            url: item.url,
            host: probe?.host || host,
            fileName: item.customFileName || probe?.fileName || fallbackName || item.url,
            fallbackName,
            customFileName: item.customFileName || "",
            referer: item.referer || "",
            folderPath,
            ownerHistory: this.historyScope,
            requestedStorage: storageMode,
            overflowFallback,
            overflowFallbackMode,
            shareOptions,
            storage: probe?.storage || (storageMode === "auto" ? "" : storageMode),
            phase: "queued",
            metricsQueuedAt: performance.now(),
            receivedBytes: 0,
            totalBytes: probe?.size || null,
            uploadedBytes: 0,
            chunkIndex: 0,
            totalChunks: probe?.totalChunks || null,
            chunkSize: probe?.chunkSize || 0,
            uploadId: "",
            validator: probe?.validator || "",
            probeMeta: probe,
            rangeChunked: Boolean(probe?.rangeChunked),
            resumedChunks: 0,
            cooldownSeconds: 0,
            resumeAttempt: 0,
            resumeMax: 0,
            acceptRanges: Boolean(probe?.acceptRanges),
            telegramChunked: Boolean(probe?.telegramChunked),
            speedBps: 0,
            etaSeconds: null,
            startedAt: 0,
            finishedAt: 0,
            resultUrl: "",
            resultItem: null,
            message: "",
            retryable: false,
            outcomeUnknown: false,
            _lastSampleBytes: 0,
            _lastSampleAt: 0,
          };
          created.push(task);
          trackWorkbenchUpload(this, task, true);
        }
        // Limit retained history. Queued and paused tasks must stay reachable.
        this.urlTasks = [...created.reverse(), ...this.urlTasks].filter((task, index) =>
          index < 30 || !["done", "canceled"].includes(task.phase));
        this.urlTransfer = this.urlTasks[0] || null;
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      pumpUrlQueue() {
        if (!this._pumpUrlTasks) {
          this._pumpUrlTasks = UploadEngine.createTaskScheduler(active => {
            if (this.schedulerDisposed || this.workspaceSessionExpired || active.size >= this.urlMaxConcurrency) return null;
            // New rows appear at the top. Dispatch the oldest eligible row first.
            for (let i = this.urlTasks.length - 1; i >= 0; i--) {
              const task = this.urlTasks[i];
              if (task.phase === "queued" && !active.has(task)) return task;
            }
          }, task => this.runUrlTask(task));
        }
        return this._pumpUrlTasks();
      },
      async computeUrlRangeFileId(url, size, validator = "") {
        const raw = `url-range:${url}|${size}|${validator}`;
        try {
          if (crypto?.subtle?.digest) {
            const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
            return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
          }
        } catch (_) {}
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b9;
        for (let i = 0; i < raw.length; i += 1) {
          const c = raw.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
        }
        return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}${String(size).padStart(16, "0").slice(-16)}`;
      },
      sleepUrlWait(ms, signal, onTick = null, clock = () => Date.now()) {
        return UploadEngine.sleepWithSignal(ms, signal, onTick, clock, typeof DOMException !== "undefined" ? DOMException : undefined);
      },
      async abortUrlChunkSession(uploadId) {
        if (!uploadId) return "canceled";
        for (const wait of [0, 400, 1000]) {
          if (wait) await this.sleepUrlWait(wait);
          try {
            const {response, data} = await UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/abort", {
              fetcher: (...args) => this.workspaceUrlFetch(...args), timeoutMs: UploadEngine.controlTimeoutMs("abort"), request: {
                method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
                body: JSON.stringify({ uploadId }),
              },
            });
            if (response.ok && data && typeof data === "object" && "ok" in data && data.ok === true)
              return "alreadyCompleted" in data && data.alreadyCompleted ? "published" : "canceled";
            if (response.status < 500) break;
          } catch { /* A lost abort response does not prove the operation was canceled. */ }
        }
        return "unknown";
      },
      applyUrlTaskSuccess(task, item, targetStorage) {
        const srcName = item.src.split("/").pop().split("?")[0];
        const name = this.safeDecodeFileName(item.fileName || item.name || item.originalName || srcName || task.fallbackName);
        const size = Number(item.size || item.fileSize) || task.totalBytes || task.receivedBytes || 0;
        const target = targetStorage || task.storage || task.requestedStorage;
        const fileUrl = `${this.baseURL}${item.src}`;
        const file = { name, fileName: name, url: fileUrl, size, selected: false };
        this.applyShareResult(file, item);
        if (!this.workspaceSessionExpired) {
          this.uploadedFiles.unshift(file);
          this.addToHistory(file, target, task.folderPath, task.ownerHistory);
        }
        if (this.workspaceSessionExpired) this.rememberExpiredUrlReceipt?.(task, size, target);
        this.notifyUploadReceipt?.();

        task.phase = "done";
        task.storage = target;
        task.fileName = name;
        task.receivedBytes = size;
        task.totalBytes = size;
        task.etaSeconds = 0;
        task.cooldownSeconds = 0;
        task.finishedAt = Date.now();
        task.resultUrl = fileUrl;
        task.resultItem = file;
        task.uploadId = "";
        delete task.pendingUrlComplete;
        delete task.reconcileOnly;
        if (item.telegramChunked) task.telegramChunked = true;
        if (item.totalChunks) {
          task.chunkIndex = item.totalChunks;
          task.totalChunks = item.totalChunks;
        }
        if (this.urlActiveCount === 0 && this.urlTasks.length === 1) {
          this.showToast("URL 转存成功", "success");
        } else {
          this.showToast(`已完成转存：${name}`, "success");
        }
      },
      async runRangeChunkedUrlTask(task, probe, controller, allowRepair = true) {
        const signal = controller.signal;
        task.rangeChunked = true;
        task.acceptRanges = true;
        task.telegramChunked = Boolean(probe.telegramChunked || probe.storage === "telegram");
        task.storage = probe.storage;
        task.fileName = probe.fileName || task.fileName;
        task.host = probe.host || task.host;
        task.totalBytes = probe.size;
        task.chunkSize = probe.chunkSize;
        task.totalChunks = probe.totalChunks;
        task.validator = probe.validator || "";
        task.phase = "connecting";

        const fileId = await this.computeUrlRangeFileId(probe.finalUrl || task.url, probe.size, probe.validator || "");
        const oldId = task.uploadId;
        const pending = task.pendingUrlComplete;
        const locked = Boolean(pending || task.reconcileOnly);
        if (locked && (!oldId || (pending && (pending.uploadId !== oldId || pending.fileId !== fileId)))) throw UploadEngine.unknownCompletion();
        if (oldId) window.KVaultUploadMetrics?.markResumed?.(task);
        const {response: initRes, data: initData} = await this.measureUpload(task, "initMs", () => UploadEngine.fetchJson(`${this.baseURL}/api/chunked-upload/init`, {fetcher: (...args) => this.workspaceUrlFetch(...args), timeoutMs: UploadEngine.controlTimeoutMs(oldId ? "resume" : "init"), request: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          signal,
          body: JSON.stringify({
            uploadProtocol: 2, fileName: probe.fileName,
            fileSize: probe.size,
            fileType: probe.contentType || "application/octet-stream",
            totalChunks: probe.totalChunks,
            chunkSize: probe.chunkSize,
            storageMode: probe.storage,
            folderPath: task.folderPath,
            shareOptions: task.shareOptions,
            fileId,
            uploadId: oldId || undefined,
            ...(locked ? {resumeOnly: true} : {}),
            rangeSource: { url: probe.finalUrl || task.url, validator: probe.validator || "" },
            recoverCompleted: Boolean(task.uploadId),
          }),
        }}));
        signal.throwIfAborted();
        if (initRes.ok && initData?.completed && initData.result?.src) {
          this.applyUrlTaskSuccess(task, initData.result, probe.storage);
          return { done: true };
        }
        if (!initRes.ok || !initData?.uploadId) {
          if (locked && [404, 409, 410].includes(initRes.status)) throw UploadEngine.unknownCompletion();
          throw this.uploadResponseError(initRes.status, initData, "初始化分片转存任务失败");
        }

        const uploadId = initData.uploadId;
        const chunkSize = Number(initData.chunkSize) || probe.chunkSize;
        const totalChunks = Number(initData.totalChunks) || probe.totalChunks;
        if (locked && (uploadId !== oldId || (pending && (pending.chunkSize !== chunkSize || pending.parts.length !== totalChunks)))) {
          throw UploadEngine.unknownCompletion();
        }
        task.uploadId = uploadId;
        task.chunkSize = chunkSize;
        task.totalChunks = totalChunks;
        task.storage = initData.storageMode || probe.storage;
        task.telegramChunked = Boolean(initData.telegramChunked || task.storage === "telegram");
        // Optional owner bridge after the real session is known. Older consoles do not install it.
        this.onUrlOriginalSession?.(uploadId, fileId, task.storage);

        const partsMap = new Map();
        const uploadedSet = new Set();
        for (const part of (pending?.parts || (Array.isArray(initData.parts) ? initData.parts : []))) {
          if (part && Number.isInteger(part.partNumber) && part.partNumber >= 1 && part.partNumber <= totalChunks && part.etag &&
              (part.size == null || part.size === Math.min(chunkSize, probe.size - (part.partNumber - 1) * chunkSize))) {
            partsMap.set(part.partNumber - 1, {partNumber: part.partNumber, etag: part.etag, size: part.size});
            uploadedSet.add(part.partNumber - 1);
          }
        }
        if (pending && uploadedSet.size !== totalChunks) throw UploadEngine.unknownCompletion();
        if (uploadedSet.size) window.KVaultUploadMetrics?.markResumed?.(task);
        const plan = UploadEngine.createPlan({size: probe.size, partSize: chunkSize, totalParts: totalChunks, confirmed: uploadedSet});
        const doneBytes = UploadEngine.computeUploadedBytes(plan.done, chunkSize, probe.size);
        task.resumedChunks = plan.done.size;
        task.chunkIndex = plan.done.size;
        task.receivedBytes = doneBytes;
        task.uploadedBytes = doneBytes;
        task._lastSampleBytes = doneBytes;
        task._lastSampleAt = Date.now();
        task.phase = "transferring";

        const telegramPacing = { attemptId: crypto.randomUUID() };
        let fatalError, fallbackSingle = false, pausedByCooldown = false;
        const active = () => !fatalError && !fallbackSingle && !pausedByCooldown && !signal.aborted;
        const holdForCooldown = (seconds, message) => {
          pausedByCooldown = true;
          task.phase = "paused";
          task.cooldownSeconds = seconds;
          task.message = message;
          task.finishedAt = Date.now();
          controller.abort();
        };
        const rangeProgress = await UploadEngine.runParts(plan, {
          concurrency: task.storage === "r2" ? 2 : 1,
          shouldContinue: active,
          onConfirmed: (range, data, view) => {
            if (task.telegramChunked) this.noteTelegramReceipt(telegramPacing, data);
            partsMap.set(range.index, {partNumber: range.number, etag: data.etag, size: range.size});
            task.cooldownSeconds = 0;
            if (task.phase === "resuming") task.phase = "transferring";
            task.chunkIndex = view.confirmedParts;
            const now = Date.now();
            const elapsed = (now - (task._lastSampleAt || task.startedAt || now)) / 1000;
            const delta = view.confirmedBytes - (task._lastSampleBytes || 0);
            if (elapsed > 0.1 && delta > 0) {
              const speed = delta / elapsed;
              task.speedBps = task.speedBps > 0 ? task.speedBps * 0.6 + speed * 0.4 : speed;
              task._lastSampleBytes = view.confirmedBytes;
              task._lastSampleAt = now;
              if (probe.size > view.confirmedBytes && task.speedBps > 0) {
                task.etaSeconds = Math.max(1, Math.ceil((probe.size - view.confirmedBytes) / task.speedBps));
              }
            }
            if (!data.reused) window.KVaultUploadMetrics?.confirmed(task, range.size);
            task.receivedBytes = view.confirmedBytes;
            task.uploadedBytes = view.confirmedBytes;
          },
          send: async ({index: chunkIndex, number, size: expectedLen}) => {
            const part = {uploadId, chunkIndex, size: expectedLen, attemptId: telegramPacing.attemptId};
            const maxAttempts = task.telegramChunked ? 8 : 5;
            try {
              return await UploadEngine.retry(async () => {
                if (!active()) return UploadEngine.SKIP_PART;
                const send = ticket => this.measureUpload(task, "transferMs", () => UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/url-chunk", {
                  fetcher: (...args) => this.workspaceUrlFetch(...args), request: {
                    method: "POST",
                    headers: {"Content-Type": "application/json", ...(ticket ? {"X-Upload-Permit": ticket, "X-Telegram-Next-Part": "range"} : {})},
                    credentials: "include", signal,
                    body: JSON.stringify({uploadId, chunkIndex, url: probe.finalUrl || task.url,
                      referer: task.referer || undefined, validator: probe.validator || undefined}),
                  },
                }));
                const result = task.storage === "r2"
                  ? await withR2RequestSlot(signal, () => active() ? send() : null, expectedLen)
                  : await withTelegramSlot(signal, async () => {
                    const permit = await this.prepareTelegramSend(part, signal, sec => {
                      task.phase = "resuming";
                      task.cooldownSeconds = sec;
                    }, task, telegramPacing);
                    signal.throwIfAborted();
                    task.phase = "transferring";
                    if (permit.state === "confirmed") return {response: {ok: true}, data: permit};
                    this.startTelegramPart(task, telegramPacing);
                    return send(permit.ticket);
                  });
                if (!result || !active()) return UploadEngine.SKIP_PART;
                const {response: res, data} = result;
                if (res.ok && data?.success) {
                  if (!data.etag || Number(data.partNumber || number) !== number ||
                      (data.size != null && Number(data.size) !== expectedLen)) {
                    throw Object.assign(new Error("云端回执与分片不匹配"), {status: 422});
                  }
                  return data;
                }
                if (data?.code === "TG_RATE_LIMITED" || (!task.telegramChunked && res.status === 429)) {
                  const seconds = Math.max(1, Number(data?.retryAfter || res.headers?.get("Retry-After")) || 5);
                  if (seconds > 300) {
                    holdForCooldown(seconds, "存储触发长限流（约 " + seconds + " 秒），已保留 " + plan.done.size + "/" + totalChunks + " 片进度");
                    return UploadEngine.SKIP_PART;
                  }
                  throw Object.assign(new Error("存储限流"), {rangeCooldown: seconds});
                }
                if (data?.code === "SOURCE_CHANGED") {
                  if (locked || await this.abortUrlChunkSession(uploadId) !== "canceled") throw UploadEngine.unknownCompletion();
                  task.uploadId = "";
                  task.probeMeta = null;
                  throw this.uploadResponseError(res.status, {...data, retryable: true}, "源文件已更新，点击重试以重新探测");
                }
                if (res.status === 422 && data?.code === "RANGE_NOT_SUPPORTED" && plan.done.size === 0) {
                  if (locked) throw UploadEngine.unknownCompletion();
                  // Other in-flight lanes must stop before the abort check.
                  fallbackSingle = true;
                  if (await this.abortUrlChunkSession(uploadId) !== "canceled") {
                    fallbackSingle = false;
                    throw UploadEngine.unknownCompletion();
                  }
                  task.uploadId = "";
                  task.rangeChunked = false;
                  return UploadEngine.SKIP_PART;
                }
                if (res.status === 404 && (data?.code === "UPLOAD_EXPIRED" || data?.code === "R2_UPLOAD_EXPIRED")) {
                  if (locked || task.reconcileOnly) throw UploadEngine.unknownCompletion();
                  task.uploadId = "";
                  throw this.uploadResponseError(res.status, data, "分片会话已过期，请点击重试");
                }
                const error = this.uploadResponseError(res.status, data, "分片 " + number + "/" + totalChunks + " 转存失败");
                error.rangeResponse = true;
                error.retryAfterMs = Math.max(error.retryAfterMs || 0,
                  this.parseRetryAfterMs(data?.retryAfter || res.headers?.get("Retry-After")));
                throw error;
              }, {
                maxAttempts,
                onFailure: async (cause, {attempt, remaining}) => {
                  // JS promises can reject with primitives or provider-specific errors.
                  // Read optional hints only; they never certify publication or a receipt.
                  /** @type {Partial<Record<"name"|"code"|"status"|"retryable"|"rangeCooldown"|"rangeResponse"|"longCooldown"|"retryAfterMs",unknown>>} */
                  const error = Object(cause);
                  if (!active() || error?.name === "AbortError") return;
                  if (error.rangeCooldown || UploadEngine.isRateLimitError(cause)) window.KVaultUploadMetrics?.add?.(task, "rateLimitCount");
                  if (UploadEngine.isUnknownResult(cause)) { task.reconcileOnly = true; return; }
                  if (task.telegramChunked && !error.status && !error.rangeCooldown) task.reconcileOnly = true;
                  if (error.longCooldown) {
                    holdForCooldown(Math.ceil(Number(error.retryAfterMs) / 1000), "Telegram 长时间频控，已保存进度");
                    return;
                  }
                  if (!remaining) return;
                  if (error.rangeCooldown) {
                    task.phase = "resuming";
                    task.resumeAttempt = attempt;
                    task.resumeMax = maxAttempts;
                    await this.measureUploadRetry(task, true, () => this.sleepUrlWait(Number(error.rangeCooldown) * 1000, signal, sec => {
                      task.cooldownSeconds = sec;
                    }));
                    task.phase = "transferring";
                    return /** @type {const} */ ("retry");
                  }
                  const transient = error.code !== "SOURCE_CHANGED" && (!error.status ||
                    (typeof error.status === "number" && [408, 429, 500, 502, 503, 504].includes(error.status)) || error.retryable);
                  if (!transient) return;
                  const backoff = error.rangeResponse ? Math.min(30000, 2000 * 2 ** (attempt - 1))
                    : Math.min(12000, 1000 * 2 ** (attempt - 1));
                  if (error.rangeResponse) task.message = this.formatRetryReason(cause);
                  await this.measureUpload(task, "retryWaitMs", () => this.sleepUrlWait(Math.max(Number(error.retryAfterMs || 0), backoff), signal));
                  task.message = "";
                  return /** @type {const} */ ("retry");
                },
              });
            } catch (error) {
              if (active()) {
                fatalError = error;
                controller.abort();
              }
              return UploadEngine.SKIP_PART;
            }
          },
        });

        if (fallbackSingle) return { fallbackSingle: true };
        if (pausedByCooldown || task.phase === "paused") return { paused: true };
        if (fatalError) throw fatalError;
        if (signal.aborted || task.phase === "canceled") {
          throw new DOMException("Aborted", "AbortError");
        }

        if (!rangeProgress.complete) throw new Error("分片尚未全部确认，不会合并。");
        // 合并分片（Telegram 零拷贝写清单 / R2 multipart complete）
        task.phase = "finalizing";
        task.etaSeconds = null;
        task.cooldownSeconds = 0;
        const sortedParts = Array.from(partsMap.values()).sort((a, b) => a.partNumber - b.partNumber);

        let ambiguousComplete = Boolean(pending);
        task.pendingUrlComplete = {uploadId, chunkSize, fileId, parts: sortedParts};
        const maxCompleteAttempts = task.storage === "telegram" ? 3 : 2;
        const completeData = await UploadEngine.retry(async () => {
          const {response, data} = await this.measureUpload(task, "completeMs", () => UploadEngine.fetchJson(this.baseURL + "/api/chunked-upload/complete", {
            fetcher: (...args) => this.workspaceUrlFetch(...args), timeoutMs: UploadEngine.controlTimeoutMs("complete", task.storage), request: {
              method: "POST", headers: {"Content-Type": "application/json"}, credentials: "include", signal,
              body: JSON.stringify({uploadId, parts: sortedParts, shareOptions: task.shareOptions}),
            },
          }));
          if (ambiguousComplete && data?.code === "CHUNKS_INCOMPLETE") throw UploadEngine.unknownCompletion();
          if ((response.ok && data) || (task.storage === "telegram" && allowRepair && data?.code === "CHUNKS_INCOMPLETE")) return data;
          throw this.uploadResponseError(response.status, data, "合并分片失败");
        }, {
          maxAttempts: maxCompleteAttempts,
          onFailure: async (error, {attempt, remaining}) => {
            if (signal.aborted || UploadEngine.isUnknownResult(error)) return;
            const transient = UploadEngine.isTransientUploadError(error);
            if (transient) ambiguousComplete = true;
            if (ambiguousComplete && (!remaining || !transient)) throw UploadEngine.unknownCompletion();
            if (!remaining || !transient) return;
            await this.measureUpload(task, "retryWaitMs", () => this.sleepUrlWait(1000 * attempt, signal));
            return /** @type {const} */ ("retry");
          },
        });
        signal.throwIfAborted();
        if (task.storage === "telegram" && allowRepair && completeData?.code === "CHUNKS_INCOMPLETE") {
          delete task.pendingUrlComplete;
          return this.runRangeChunkedUrlTask(task, probe, controller, false);
        }

        const item = Array.isArray(completeData) ? completeData[0] : (completeData?.file || completeData);
        if (!item?.src) {
          throw UploadEngine.unknownCompletion();
        }
        this.applyUrlTaskSuccess(task, item, task.storage);
        return { done: true };
      },
      async runUrlTask(task) {
        if (!task || task.phase !== "queued") return;
        if (!this._urlAborts) this._urlAborts = new Map();
        const controller = new AbortController();
        this._urlAborts.set(task.id, controller);

        window.KVaultUploadMetrics?.start(task, "url");
        const isResumingChunked = Boolean(task.uploadId && task.probeMeta?.rangeChunked);
        task.phase = "connecting";
        if (!isResumingChunked) {
          task.receivedBytes = 0;
          task.totalBytes = task.probeMeta?.size || null;
          task.uploadedBytes = 0;
          task.chunkIndex = 0;
          task.totalChunks = task.probeMeta?.totalChunks || null;
        }
        task.resumeAttempt = 0;
        task.resumeMax = 0;
        task.cooldownSeconds = 0;
        task.speedBps = 0;
        task.etaSeconds = null;
        task.message = "";
        task.retryable = false;
        if (!task.startedAt) task.startedAt = Date.now();
        task.finishedAt = 0;
        task._lastSampleBytes = task.receivedBytes || 0;
        task._lastSampleAt = Date.now();
        this.urlTransfer = task;
        this.ensureUrlTicker();

        try {
          // 登录用户使用 Telegram / R2 / auto 时，先做轻量预检；若源站支持 Range 且超过单片阈值则走多请求 Range 分片模式（支持最高 2GB/10GB）
          let probe = task.probeMeta;
          const canTryRange =
            !this.guestUploadConfig &&
            ["telegram", "r2", "auto"].includes(task.requestedStorage);

          if ((task.pendingUrlComplete || task.reconcileOnly) && (!canTryRange || !probe?.rangeChunked)) throw UploadEngine.unknownCompletion();
          if (canTryRange && !probe) {
            try {
              const probeRes = await this.measureUpload(task, "probeMs", () => this.workspaceUrlFetch(this.workspaceUrlEndpoint(), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "include",
                signal: controller.signal,
                body: JSON.stringify({
                  action: "probe",
                  url: task.url,
                  referer: task.referer || undefined,
                  customFileName: task.customFileName || undefined,
                  fileName: task.fallbackName,
                  storageMode: task.requestedStorage,
                  overflowFallback: task.overflowFallback,
                  overflowFallbackMode: task.overflowFallbackMode,
                }),
              }));
              const probeData = await probeRes.json().catch(() => null);
              controller.signal.throwIfAborted();
              if (probeRes.ok && probeData?.ok) {
                probe = probeData;
                task.probeMeta = probeData;
              }
            } catch (probeErr) {
              if (probeErr?.name === "AbortError") throw probeErr;
              // 预检失败不阻断，继续尝试单请求直拉
            }
          }

          controller.signal.throwIfAborted();
          if (probe?.exceedsLimit) {
            throw new Error(probe.limitReason || "文件大小超出当前存储节点转存上限");
          }

          if (canTryRange && probe?.rangeChunked) {
            const rangeOutcome = await this.runRangeChunkedUrlTask(task, probe, controller);
            if (!rangeOutcome?.fallbackSingle) return;
            controller.signal.throwIfAborted();
          }

          const singleTransfer = () => this.measureUpload(task, "transferMs", async () => {
            task.singleDispatched = true;
            const {data} = await UploadEngine.fetchJson(this.workspaceUrlEndpoint(), {fetcher: (...args) => this.workspaceUrlFetch(...args), request: {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
              signal: controller.signal,
              body: JSON.stringify({
                url: task.url,
                storageMode: task.requestedStorage,
                overflowFallback: task.overflowFallback,
                overflowFallbackMode: task.overflowFallbackMode,
                folderPath: task.folderPath,
                fileName: task.fallbackName,
                customFileName: task.customFileName || undefined,
                referer: task.referer || undefined,
                shareOptions: task.shareOptions,
              }),
              credentials: "include",
            }, parse: response => this.readUrlTransfer(response, task, controller.signal)}).catch(error => {
              if (controller.signal.aborted) controller.signal.throwIfAborted();
              throw Object.assign(new Error("转存连接已断开，无法确认文件是否已保存。", { cause: error }),
                { code: "UPLOAD_RESULT_UNKNOWN" });
            });
            return data;
          });
          const mayUseR2 = task.requestedStorage === "r2" || task.requestedStorage === "auto" || task.overflowFallback;
          const result = await (mayUseR2 && r2UploadWindow
            ? r2UploadWindow.withRemoteTransfer(controller.signal, singleTransfer) : singleTransfer());
          controller.signal.throwIfAborted();
          if (result.status < 200 || result.status >= 300) {
            throw this.uploadResponseError(result.status, result.data, "转存失败");
          }
          const item = Array.isArray(result.data) ? result.data[0] : null;
          if (!item?.src) throw Object.assign(new Error("服务器没有返回文件链接，无法确认转存结果。"),
            { code: "UPLOAD_RESULT_UNKNOWN" });
          this.applyUrlTaskSuccess(task, item, result.storage || task.storage || task.requestedStorage);
        } catch (error) {
          if (this.schedulerDisposed || ["queued", "paused", "canceled"].includes(task.phase)) {
            // A pending user intent survives the previous attempt settling.
          } else if (error?.name === "AbortError") {
            task.phase = "canceled";
            task.message = "已手动取消转存";
            task.retryable = true;
            task.finishedAt = Date.now();
          } else {
            const message = this.recordUploadAccessError(error) || error.message || "URL 转存失败";
            task.phase = "failed";
            task.message = message;
            task.outcomeUnknown = UploadEngine.isUnknownResult(error);
            task.retryable = !task.outcomeUnknown && Boolean(error?.retryable || [408, 429, 502, 503, 504].includes(error?.status));
            task.finishedAt = Date.now();
            this.showToast(`${task.fileName || "URL"}：${message}`, "error");
          }
        } finally {
          delete task.singleDispatched;
          const outcome = { done: "complete", canceled: "abort", failed: "failed" }[task.phase];
          if (outcome) window.KVaultUploadMetrics?.finish(task, task.outcomeUnknown ? "unknown" : outcome);
          this._urlAborts.delete(task.id);
          if (this.urlActiveCount === 0) this.stopUrlTicker();
        }
      },
      async readUrlTransfer(response, task = null, signal) {
        if (!response.ok || !response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
          return { status: response.status, data: await response.json().catch(() => null) };
        }
        const target = task || this.urlTransfer;
        return UploadEngine.readTransferEvents(response, {onEvent: event => {
          if (event.type === "phase" || event.type === "progress") {
            if (!target || signal?.aborted) return;
            const now = Date.now();
            if (event.phase) target.phase = event.phase;
            if (event.storage) target.storage = event.storage;
            if (event.fileName) target.fileName = event.fileName;
            if (event.host) target.host = event.host;
            if (event.acceptRanges !== undefined) target.acceptRanges = Boolean(event.acceptRanges);
            if (event.telegramChunked !== undefined) target.telegramChunked = Boolean(event.telegramChunked);
            if (event.totalBytes !== undefined) target.totalBytes = event.totalBytes;
            if (event.uploadedBytes !== undefined) target.uploadedBytes = event.uploadedBytes;
            if (event.chunkIndex !== undefined) target.chunkIndex = event.chunkIndex;
            if (event.totalChunks !== undefined) target.totalChunks = event.totalChunks;
            if (event.phase === "resuming") {
              target.resumeAttempt = event.attempt || 1;
              target.resumeMax = event.maxAttempts || 2;
            }
            if (event.receivedBytes !== undefined) {
              const prevBytes = target._lastSampleBytes || 0;
              const prevAt = target._lastSampleAt || target.startedAt || now;
              const dt = (now - prevAt) / 1000;
              const dBytes = Number(event.receivedBytes) - prevBytes;
              if (dt >= 0.25 && dBytes > 0) {
                const instSpeed = dBytes / dt;
                target.speedBps = target.speedBps > 0
                  ? target.speedBps * 0.65 + instSpeed * 0.35
                  : instSpeed;
                target._lastSampleBytes = event.receivedBytes;
                target._lastSampleAt = now;
                if (target.totalBytes && target.totalBytes > event.receivedBytes && target.speedBps > 0) {
                  target.etaSeconds = Math.max(1, Math.ceil((target.totalBytes - Number(event.receivedBytes)) / target.speedBps));
                }
              }
              target.receivedBytes = event.receivedBytes;
            }
            if (event.phase === "saving" || event.phase === "finalizing") {
              target.etaSeconds = null;
            }
          }
        }});
      },
      pauseUrlTask(task) {
        if (!task || !task.rangeChunked) return;
        const controller = this._urlAborts?.get(task.id);
        task.phase = "paused";
        task.cooldownSeconds = 0;
        task.message = task.totalChunks
          ? `已暂停，已保留 ${task.chunkIndex}/${task.totalChunks} 片断点进度`
          : "已暂停，可随时点击继续";
        task.finishedAt = Date.now();
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      resumeUrlTask(task) {
        if (!task || task.cancelPending || !this.guardUploadAllowed()) return;
        task.phase = "queued";
        task.message = "";
        task.cooldownSeconds = 0;
        task.finishedAt = 0;
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      async cancelUrlTask(task) {
        if (!task || task.cancelPending) return;
        const controller = this._urlAborts?.get(task.id);
        const pendingUploadId = task.uploadId;
        task.phase = "canceled";
        task.outcomeUnknown = !pendingUploadId && task.singleDispatched === true;
        task.message = task.outcomeUnknown ? "已停止等待；存储端可能已写入，请先核对文件列表。" : "已手动取消转存";
        task.retryable = !pendingUploadId && !task.outcomeUnknown;
        task.cancelPending = Boolean(pendingUploadId);
        task.cooldownSeconds = 0;
        task.finishedAt = Date.now();
        if (!controller) window.KVaultUploadMetrics?.finish(task, "abort");
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        if (pendingUploadId) {
          const result = await this.abortUrlChunkSession(pendingUploadId);
          task.cancelPending = false;
          if (task.uploadId !== pendingUploadId) return;
          if (result === "canceled") {
            task.uploadId = "";
            delete task.pendingUrlComplete;
            delete task.reconcileOnly;
            task.retryable = true;
          } else {
            task.phase = "failed";
            task.outcomeUnknown = task.reconcileOnly = true;
            task.message = result === "published" ? "文件已发布，请查看文件列表；已保留原任务。" : "未确认取消，已保留原任务，请核对文件列表。";
          }
        }
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      cancelAllUrlTasks() {
        const active = new Set(["queued", "connecting", "transferring", "resuming", "saving", "finalizing", "paused"]);
        for (const task of this.urlTasks) {
          if (active.has(task.phase)) this.cancelUrlTask(task);
        }
      },
      requeueUrlTask(task) {
        const keepChunkResume = Boolean(task.uploadId && task.probeMeta?.rangeChunked);
        task.phase = "queued";
        task.message = "";
        task.error = "";
        task.outcomeUnknown = false;
        task.cooldownSeconds = 0;
        if (!keepChunkResume) {
          task.receivedBytes = 0;
          task.uploadedBytes = 0;
          task.chunkIndex = 0;
          task.startedAt = 0;
        }
        task.speedBps = 0;
        task.etaSeconds = null;
        task.resumeAttempt = 0;
        task.finishedAt = 0;
        trackWorkbenchUpload(this, task, true);
      },
      retryUrlTask(task) {
        if (!task || task.cancelPending || (task.outcomeUnknown && !task.uploadId) || !this.guardUploadAllowed()) return;
        this.requeueUrlTask(task);
        this.ensureUrlTicker();
        this.pumpUrlQueue();
      },
      retryAllFailedUrlTasks() {
        if (!this.guardUploadAllowed()) return;
        let count = 0;
        for (const task of this.urlTasks) {
          if (!task.cancelPending && !task.outcomeUnknown && ["failed", "canceled", "paused"].includes(task.phase)) {
            this.requeueUrlTask(task);
            count += 1;
          }
        }
        if (count > 0) {
          this.ensureUrlTicker();
          this.pumpUrlQueue();
          this.showToast(`已重新加入 ${count} 个任务`, "success");
        }
      },
      async removeUrlTask(task) {
        if (!task || task.cancelPending) return;
        const controller = this._urlAborts?.get(task.id);
        const pendingUploadId = task.uploadId;
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
        if (pendingUploadId) {
          await this.cancelUrlTask(task);
          if (task.uploadId) return;
        }
        const snapshot = workbenchSnapshot(task, true);
        if (!settledUpload.has(snapshot.status)) Object.assign(snapshot, task.singleDispatched
          ? { status: "unknown", detail: "已停止等待，请核对目标目录。" }
          : { status: "cancelled", detail: "已取消转存" });
        finishWorkbenchUpload(task, snapshot);
        this.urlTasks = this.urlTasks.filter((t) => t.id !== task.id);
        this.urlTransfer = this.urlTasks[0] || null;
        this.pumpUrlQueue();
        if (this.urlActiveCount === 0) this.stopUrlTicker();
      },
      clearFinishedUrlTasks() {
        this.urlTasks = this.urlTasks.filter((t) => t.cancelPending || t.outcomeUnknown || (t.phase !== "done" && t.phase !== "canceled"));
        this.urlTransfer = this.urlTasks[0] || null;
      },
      copyUrlTaskResult(task) {
        if (!task?.resultUrl) return;
        const text = task.resultItem ? this.formatLink(task.resultItem) : task.resultUrl;
        return this.copyLinkText(text, "已复制转存链接");
      },
      ensureUrlTicker() {
        if (this._urlTickTimer) return;
        this.urlNowTick = Date.now();
        this._urlTickTimer = setInterval(() => {
          if (this.urlActiveCount <= 0) {
            this.stopUrlTicker();
            return;
          }
          this.urlNowTick = Date.now();
        }, 1000);
      },
      stopUrlTicker() {
        if (this._urlTickTimer) {
          clearInterval(this._urlTickTimer);
          this._urlTickTimer = null;
        }
      },
      urlTaskPhaseLabel(task) {
        if (!task) return "";
        if (task.outcomeUnknown) return "转存结果待确认";
        if (task.phase === "paused") {
          return task.totalChunks
            ? `已暂停 (${task.chunkIndex}/${task.totalChunks} 片)`
            : "已暂停";
        }
        if (task.phase === "resuming") {
          if (task.cooldownSeconds > 0) {
            return `Telegram 限流等待 ${task.cooldownSeconds}s`;
          }
          return `断点续传 (${task.resumeAttempt || 1}/${task.resumeMax || 2})`;
        }
        if (task.phase === "saving" && task.chunkIndex > 0) {
          return task.totalChunks
            ? `写入分片 (${task.chunkIndex}/${task.totalChunks})`
            : `写入分片 #${task.chunkIndex}`;
        }
        if (task.phase === "transferring" && task.rangeChunked) {
          return `Range 分片传输 (${task.chunkIndex}/${task.totalChunks || "?"})`;
        }
        return {
          queued: "等待队列调度",
          connecting: "正在连接源站",
          transferring: task.telegramChunked && task.chunkIndex > 0
            ? `边拉边传 · 分片 ${task.chunkIndex}${task.totalChunks ? "/" + task.totalChunks : ""}`
            : "正在读取源文件",
          saving: "正在写入存储节点",
          finalizing: "正在合并并生成直链",
          done: "转存完成",
          failed: "转存失败",
          canceled: "已取消",
        }[task.phase] || "";
      },
      urlTaskPercent(task) {
        if (!task) return null;
        if (task.phase === "done") return 100;
        if (task.phase === "paused" && task.totalBytes > 0) {
          return Math.min(99, Math.floor((task.receivedBytes / task.totalBytes) * 100));
        }
        if (task.phase === "saving") {
          if (task.totalChunks && task.chunkIndex > 0) {
            return Math.min(98, Math.max(85, Math.floor((task.chunkIndex / task.totalChunks) * 98)));
          }
          return task.totalBytes ? 95 : null;
        }
        if (task.phase === "finalizing") return 99;
        if ((task.phase === "transferring" || task.phase === "resuming") && task.totalBytes > 0) {
          const cap = task.rangeChunked ? 98 : 94;
          return Math.min(cap, Math.floor((task.receivedBytes / task.totalBytes) * cap));
        }
        return null;
      },
      urlTaskStepIndex(task) {
        if (!task) return 0;
        switch (task.phase) {
          case "queued": return 0;
          case "connecting": return 1;
          case "transferring":
          case "resuming":
          case "paused": return 2;
          case "saving": return 3;
          case "finalizing":
          case "done": return 4;
          default: {
            if (task.receivedBytes > 0) return task.totalBytes && task.receivedBytes >= task.totalBytes ? 3 : 2;
            return 1;
          }
        }
      },
      formatTransferSpeed(bps) {
        const value = Number(bps) || 0;
        if (value <= 0) return "";
        if (value < 1024) return `${Math.round(value)} B/s`;
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`;
        return `${(value / (1024 * 1024)).toFixed(2)} MB/s`;
      },
      formatTransferEta(seconds) {
        const sec = Math.ceil(Number(seconds) || 0);
        if (sec <= 0) return "";
        if (sec < 60) return `约 ${sec}s`;
        const min = Math.floor(sec / 60);
        const rem = sec % 60;
        return rem > 0 ? `约 ${min}分${rem}秒` : `约 ${min}分`;
      },
      urlTaskElapsedText(task) {
        if (!task || !task.startedAt) return "";
        const end = task.finishedAt || this.urlNowTick || Date.now();
        const ms = Math.max(0, end - task.startedAt);
        if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
        const sec = ms / 1000;
        if (sec < 60) return `${sec.toFixed(1)}s`;
        const min = Math.floor(sec / 60);
        const rem = Math.round(sec % 60);
        return `${min}m${String(rem).padStart(2, "0")}s`;
      },
    },
  });
  window.KVaultUploadUrlTransfer = fragment;
  if (typeof module === "object" && module.exports) module.exports = fragment;
})();
