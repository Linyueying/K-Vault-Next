(function (globalScope) {
  "use strict";

  const TG_BURST_ALLOWANCE = 6;
  const TG_BURST_MIN_GAP_MS = 1200;
  const TG_WINDOW_MS = 60 * 1000;
  const TG_WINDOW_LIMIT = 18;
  const TG_PACING_STEPS = [3200, 3800, 4500, 5500, 6800, 8500];
  const TG_RECOVERY_STREAK = 10;
  const TG_AUTO_WAIT_MAX_MS = 300000;
  const TG_MAX_ERROR_ATTEMPTS = 8;
  const TG_MAX_BUSY_DEFERS = 12;
  const TG_MAX_RATE_LIMIT_WAITS = 12;
  const DEFAULT_MAX_ERROR_ATTEMPTS = 5;
  const DEFAULT_MAX_RATE_LIMIT_WAITS = 8;

  function mergePartsList(primaryParts, secondaryParts, excludeIndices) {
    const excluded = excludeIndices instanceof Set ? excludeIndices : new Set(excludeIndices || []);
    const seen = new Set();
    const merged = [];
    const take = (list) => {
      for (const p of Array.isArray(list) ? list : []) {
        if (!Number.isInteger(p?.partNumber) || p.partNumber <= 0 || typeof p?.etag !== "string" || !p.etag) continue;
        const chunkIdx = p.partNumber - 1;
        if (excluded.has(chunkIdx)) continue;
        if (seen.has(p.partNumber)) continue;
        seen.add(p.partNumber);
        merged.push({ partNumber: p.partNumber, etag: p.etag });
      }
    };
    take(primaryParts);
    take(secondaryParts);
    merged.sort((a, b) => a.partNumber - b.partNumber);
    return merged;
  }

  /**
   * 合并服务端续传进度与本地已确认进度。
   *
   * 关键不变式：
   * - 新任务（uploadId 变化）：只信服务端返回的 serverDone / serverParts；
   * - 同一 uploadId 续传（!isFreshTask && serverResumed）：
   *   - Telegram 虚拟分片合并 serverDone 与「本地已拿到 200 OK 且具备有效 etag 的分片」，
   *     并剔除 complete 阶段显式指出的 missingChunks；
   *   - 这样既免疫 KV-only 部署的最终一致性延迟（暂停再继续不会丢进度导致进度条归零），
   *     又能精确补传服务端确实缺失的分片。
   */
  function resolveResumedChunks(options) {
    const {
      isFreshTask = false,
      serverResumed = false,
      isTelegramChunked = false,
      totalChunks = 0,
      chunkSize = 0,
      fileSize = 0,
      serverDone = [],
      localDone = [],
      serverParts = [],
      localParts = [],
      missingChunks = [],
    } = options || {};

    const excluded = new Set();
    for (const idx of Array.isArray(missingChunks) ? missingChunks : []) {
      if (Number.isInteger(idx) && idx >= 0) excluded.add(idx);
    }

    const doneSet = new Set();
    const validIndex = (idx) =>
      Number.isInteger(idx) && idx >= 0 && (!totalChunks || idx < totalChunks) && !excluded.has(idx);

    for (const idx of Array.isArray(serverDone) ? serverDone : []) {
      if (validIndex(idx)) doneSet.add(idx);
    }

    const localPartNumbers = new Set();
    for (const p of Array.isArray(localParts) ? localParts : []) {
      if (Number.isInteger(p?.partNumber) && p.partNumber > 0 && typeof p?.etag === "string" && p.etag) {
        localPartNumbers.add(p.partNumber);
      }
    }

    if (!isFreshTask) {
      if (isTelegramChunked) {
        if (serverResumed) {
          for (const partNum of localPartNumbers) {
            const idx = partNum - 1;
            if (validIndex(idx)) doneSet.add(idx);
          }
        }
      } else {
        for (const idx of Array.isArray(localDone) ? localDone : []) {
          if (validIndex(idx)) doneSet.add(idx);
        }
      }
    }

    const collectedParts = isFreshTask
      ? mergePartsList(serverParts, [], excluded)
      : mergePartsList(serverParts, (isTelegramChunked && !serverResumed) ? [] : localParts, excluded);

    const uploadedBase = computeUploadedBytes(doneSet, chunkSize, fileSize);
    return { doneSet, collectedParts, uploadedBase };
  }

  function computeUploadedBytes(doneSet, chunkSize, fileSize) {
    if (!doneSet || !chunkSize || !fileSize) return 0;
    let total = 0;
    for (const idx of doneSet) {
      if (!Number.isInteger(idx) || idx < 0) continue;
      const start = idx * chunkSize;
      if (start >= fileSize) continue;
      total += Math.min(chunkSize, fileSize - start);
    }
    return Math.min(fileSize, total);
  }

  function computeProgressPercent(displayBytes, fileSize) {
    if (!fileSize || fileSize <= 0) return 0;
    const clamped = Math.max(0, Math.min(fileSize, Number(displayBytes) || 0));
    return Math.min(99, Math.round((clamped / fileSize) * 99));
  }

  function computeBackoffMs(attempt, baseMs, maxMs, retryAfterMs, randFn) {
    const rand = typeof randFn === "function" ? randFn : Math.random;
    const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, (attempt || 1) - 1)));
    const floor = Math.min(250, exp);
    const jittered = floor + Math.floor(rand() * Math.max(1, exp - floor));
    const explicitMs = Number(retryAfterMs) || 0;
    if (explicitMs > 0) {
      const safeAfter = Math.min(TG_AUTO_WAIT_MAX_MS, explicitMs) + 600 + Math.floor(rand() * 900);
      return Math.min(TG_AUTO_WAIT_MAX_MS + 5000, Math.max(jittered, safeAfter));
    }
    return Math.min(30000, jittered);
  }

  function createRequestSemaphore(limit) {
    let available = limit;
    const waiting = [];

    return async function withSlot(signal, request) {
      signal.throwIfAborted();
      if (available > 0) {
        available--;
      } else {
        await new Promise((resolve, reject) => {
          const grant = () => {
            signal.removeEventListener("abort", cancel);
            resolve();
          };
          const cancel = () => {
            const index = waiting.indexOf(grant);
            if (index >= 0) waiting.splice(index, 1);
            reject(signal.reason);
          };
          waiting.push(grant);
          signal.addEventListener("abort", cancel, { once: true });
        });
      }

      try {
        signal.throwIfAborted();
        return await request();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else available++;
      }
    };
  }

  function telegramFailureKind(error) {
    if (error?.code === "TG_RATE_LIMITED") return "rate_limit";
    if (error?.code === "TG_PART_BUSY") return "part_busy";
    if (error?.code === "TG_PART_STATE_RETRY") return "receipt_write";
    if (error?.isTimeout || error?.code === "RANGE_TIMEOUT") return "transfer_timeout";
    return "";
  }

  /**
   * 精准分片调度器：
   * - Telegram 虚拟分片：
   *   1) 前置令牌桶 / 60 秒滑动窗口（≤ 18 片/分钟）+ Start-to-Start 精准节流（3.2s 起步），
   *      小文件（≤ 6 片）享有 1.2s 错峰突发，大文件平滑过渡至单路稳态，避免在 ~590MB（~33 片）撞墙；
   *   2) 429 频控与 5xx 服务端繁忙/超时统一触发自适应降速与共享退避冷却，
   *      防止多路并发踩踏服务端；
   *   3) TG_PART_BUSY（分片锁竞争）与瞬态 5xx 支持按 notBefore 延迟重排至队尾，
   *      不因单片短暂阻塞直接拖垮整文件上传。
   * - R2 / 其它存储：保留 6 路并发 AIMD 动态伸缩与共享冷却语义。
   */
  function createChunkScheduler(options) {
    const opts = options || {};
    const isTelegram = Boolean(opts.isTelegramChunked);
    const pendingIndices = Array.isArray(opts.pending) ? opts.pending.slice() : [];
    const maxWorkers = Math.max(1, Number(opts.maxWorkers) || 1);
    const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
    const randFn = typeof opts.random === "function" ? opts.random : Math.random;

    const burstAllowance = Number.isInteger(opts.burstAllowance) ? opts.burstAllowance : TG_BURST_ALLOWANCE;
    const burstMinGapMs = Number.isFinite(opts.burstMinGapMs) ? opts.burstMinGapMs : TG_BURST_MIN_GAP_MS;
    const windowMs = Number.isFinite(opts.windowMs) ? opts.windowMs : TG_WINDOW_MS;
    const windowLimit = Number.isInteger(opts.windowLimit) ? opts.windowLimit : TG_WINDOW_LIMIT;
    const pacingSteps = Array.isArray(opts.pacingSteps) && opts.pacingSteps.length ? opts.pacingSteps : TG_PACING_STEPS;
    const recoveryStreak = Number.isInteger(opts.recoveryStreak) ? opts.recoveryStreak : TG_RECOVERY_STREAK;
    const maxErrorAttempts = Number.isInteger(opts.maxErrorAttempts)
      ? opts.maxErrorAttempts
      : (isTelegram ? TG_MAX_ERROR_ATTEMPTS : DEFAULT_MAX_ERROR_ATTEMPTS);
    const maxBusyDefers = Number.isInteger(opts.maxBusyDefers) ? opts.maxBusyDefers : TG_MAX_BUSY_DEFERS;
    const maxRateLimitWaits = Number.isInteger(opts.maxRateLimitWaits)
      ? opts.maxRateLimitWaits
      : (isTelegram ? TG_MAX_RATE_LIMIT_WAITS : DEFAULT_MAX_RATE_LIMIT_WAITS);

    const makeEntry = (index) => ({
      index,
      errorAttempts: 0,
      busyDefers: 0,
      rateLimitWaits: 0,
      notBefore: 0,
    });
    const scheduledIndices = new Set(pendingIndices);
    const queue = Array.from(scheduledIndices, makeEntry);

    function enqueue(index) {
      // The same entry is retained through retries. A resume verification
      // callback can only create work for a part this scheduler never sent.
      if (scheduledIndices.has(index)) return;
      scheduledIndices.add(index);
      queue.push(makeEntry(index));
    }

    const dispatchHistory = [];
    let activeLimit = maxWorkers;
    let inFlight = 0;
    let dispatchedTotal = 0;
    let lastDispatchAt = 0;
    let cooldownUntil = 0;
    let cooldownReason = "";
    let steadyMode = isTelegram && (opts.totalChunks ?? pendingIndices.length) > burstAllowance;
    let rateLimited = false;
    let pacingStep = 0;
    let cleanStreak = 0;
    let rateLimitHits = 0;
    let consecutiveServerErrors = 0;

    function pruneWindow(now) {
      const cutoff = now - windowMs;
      while (dispatchHistory.length && dispatchHistory[0] <= cutoff) {
        dispatchHistory.shift();
      }
    }

    function effectiveConcurrency() {
      if (isTelegram && (steadyMode || rateLimited || dispatchedTotal >= burstAllowance)) {
        return 1;
      }
      return Math.max(1, Math.min(maxWorkers, activeLimit));
    }

    function currentPacingMs() {
      if (!isTelegram) return 0;
      if (steadyMode || rateLimited || dispatchedTotal >= burstAllowance) {
        return pacingSteps[Math.min(pacingStep, pacingSteps.length - 1)];
      }
      return burstMinGapMs;
    }

    function nextDispatchDecision(nowArg) {
      const now = nowArg !== undefined ? nowArg : nowFn();
      if (cooldownUntil > now) {
        return {
          ready: false,
          waitMs: cooldownUntil - now,
          reason: cooldownReason || "cooldown",
        };
      }
      if (cooldownUntil > 0 && cooldownUntil <= now) {
        cooldownUntil = 0;
        cooldownReason = "";
      }

      const limit = effectiveConcurrency();
      if (inFlight >= limit) {
        return { ready: false, waitMs: 120, reason: "concurrency" };
      }

      if (isTelegram) {
        pruneWindow(now);
        if (dispatchHistory.length >= windowLimit) {
          const waitMs = Math.max(50, (dispatchHistory[0] + windowMs + 150) - now);
          return { ready: false, waitMs, reason: "window" };
        }
        const gapMs = currentPacingMs();
        if (gapMs > 0 && lastDispatchAt > 0) {
          const remain = (lastDispatchAt + gapMs) - now;
          if (remain > 0) {
            return { ready: false, waitMs: remain, reason: "pacing" };
          }
        }
      }

      return { ready: true, waitMs: 0, reason: "ready" };
    }

    function takeNextReady(nowArg) {
      const now = nowArg !== undefined ? nowArg : nowFn();
      if (!queue.length) return { done: true, entry: null, waitMs: 0 };
      let earliest = Infinity;
      let readyIndex = -1;
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        if (entry.notBefore > now) {
          earliest = Math.min(earliest, entry.notBefore);
          continue;
        }
        if (readyIndex < 0) readyIndex = i;
        // Once a backed-off part is eligible, let it finish before starting
        // more fresh slices. On large files the fresh queue can be very long.
        if (isTelegram && entry.notBefore > 0) return { done: false, entry: queue.splice(i, 1)[0], waitMs: 0 };
      }
      if (readyIndex >= 0) return { done: false, entry: queue.splice(readyIndex, 1)[0], waitMs: 0 };
      return { done: false, entry: null, waitMs: Math.max(50, earliest - now) };
    }

    function markDispatched(nowArg, reserveOnly = false) {
      inFlight += 1;
      if (!reserveOnly) recordDispatch(nowArg);
    }

    function recordDispatch(nowArg) {
      const now = nowArg !== undefined ? nowArg : nowFn();
      dispatchedTotal += 1;
      lastDispatchAt = now;
      if (isTelegram) {
        pruneWindow(now);
        dispatchHistory.push(now);
        if (dispatchedTotal >= burstAllowance) {
          steadyMode = true;
          activeLimit = 1;
        }
      }
    }

    function markSettled() {
      inFlight = Math.max(0, inFlight - 1);
    }

    function recordSuccess(info, nowArg) {
      const reused = Boolean(info && info.reused);
      if (isTelegram && reused && info.counted !== false && dispatchHistory.length) {
        // 服务端直接幂等复用，未调用 Telegram sendDocument，不占发信窗口配额
        dispatchHistory.pop();
        dispatchedTotal = Math.max(0, dispatchedTotal - 1);
        lastDispatchAt = dispatchHistory.length ? dispatchHistory[dispatchHistory.length - 1] : 0;
      }
      consecutiveServerErrors = 0;
      cleanStreak += 1;
      if (isTelegram) {
        if (cleanStreak >= recoveryStreak && pacingStep > 0) {
          pacingStep -= 1;
          cleanStreak = 0;
        }
      } else if (activeLimit < maxWorkers && cleanStreak >= 4) {
        activeLimit += 1;
        cleanStreak = 0;
      }
    }

    function handleFailure(entry, err, nowArg) {
      const now = nowArg !== undefined ? nowArg : nowFn();
      const status = Number(err?.status || 0);
      const kind = telegramFailureKind(err);
      const isRateLimit = kind === "rate_limit" || (!isTelegram && status === 429);
      const isServerBusy = !kind && status >= 500;

      cleanStreak = 0;

      if (isRateLimit) {
        const rawRetryMs = Number(err?.retryAfterMs) || 0;
        if (rawRetryMs > TG_AUTO_WAIT_MAX_MS) {
          return { action: "fail", longCooldown: true, retryAfterMs: rawRetryMs };
        }
        entry.rateLimitWaits += 1;
        if (entry.rateLimitWaits > maxRateLimitWaits) {
          return { action: "fail" };
        }
        const alreadyCooling = now < cooldownUntil && cooldownReason === "rate_limit";
        if (!alreadyCooling) rateLimitHits += 1;
        if (isTelegram) {
          rateLimited = true;
          steadyMode = true;
          activeLimit = 1;
          pacingStep = Math.min(pacingSteps.length - 1, Math.max(pacingStep + 1, rateLimitHits));
        } else if (activeLimit > 1) {
          activeLimit = Math.max(1, Math.floor(activeLimit / 2));
        }
        const waitMs = rawRetryMs > 0
          ? Math.min(TG_AUTO_WAIT_MAX_MS + 5000, Math.min(TG_AUTO_WAIT_MAX_MS, rawRetryMs) + 600 + Math.floor(randFn() * 600))
          : computeBackoffMs(rateLimitHits, 2000, 30000, Math.min(60000, 5000 * rateLimitHits), randFn);
        cooldownUntil = Math.max(cooldownUntil, now + waitMs);
        cooldownReason = "rate_limit";
        lastDispatchAt = 0;
        entry.notBefore = cooldownUntil;
        // 429 冷却结束后从该片恢复，保持顺序发送
        queue.unshift(entry);
        return {
          action: "requeue",
          kind: "rate_limit",
          waitMs: Math.max(0, cooldownUntil - now),
          attempt: entry.rateLimitWaits,
          maxRetries: maxRateLimitWaits,
        };
      }

      if (kind === "part_busy") {
        entry.busyDefers += 1;
        if (entry.busyDefers > maxBusyDefers) {
          return { action: "fail" };
        }
        if (isTelegram) {
          steadyMode = true;
          activeLimit = 1;
        }
        const explicitMs = Number(err?.retryAfterMs) || 0;
        const exponentialMs = Math.min(30000, 2000 * (2 ** (entry.busyDefers - 1)));
        const deferMs = Math.max(exponentialMs, explicitMs) + Math.floor(randFn() * 500);
        entry.notBefore = now + deferMs;
        // 放到队尾，让其他就绪分片先推进，不因单个正在收尾的分片卡死整条队列
        queue.push(entry);
        return {
          action: "requeue",
          kind: "part_busy",
          waitMs: deferMs,
          attempt: entry.busyDefers,
          maxRetries: maxBusyDefers,
        };
      }

      entry.errorAttempts += 1;
      if (entry.errorAttempts >= maxErrorAttempts) {
        return { action: "fail" };
      }

      if (isTelegram && kind !== "receipt_write") {
        steadyMode = true;
        activeLimit = 1;
        if (kind === "transfer_timeout") {
          pacingStep = Math.min(pacingSteps.length - 1, pacingStep + 1);
        }
        // This backoff belongs to the current file only; the channel cooldown
        // is owned by the server and activated solely by Bot API 429s.
        if (isServerBusy) {
          consecutiveServerErrors += 1;
          pacingStep = Math.min(pacingSteps.length - 1, pacingStep + 1);
          const sharedPauseMs = Math.min(
            15000,
            Math.max(Number(err?.retryAfterMs) || 0, Math.round(1500 * Math.pow(1.6, Math.min(4, consecutiveServerErrors - 1))))
          );
          cooldownUntil = Math.max(cooldownUntil, now + sharedPauseMs);
          cooldownReason = "server_busy";
          lastDispatchAt = 0;
        }
      } else if (!isTelegram && activeLimit > 1) {
        activeLimit = Math.max(1, Math.floor(activeLimit / 2));
      }

      const deferMs = computeBackoffMs(
        entry.errorAttempts,
        kind === "receipt_write" ? 500 : isTelegram ? 1500 : 800,
        isTelegram ? 25000 : 15000,
        err?.retryAfterMs,
        randFn
      );
      entry.notBefore = Math.max(cooldownUntil, now + deferMs);
      if (queue.length > 0) queue.push(entry);
      else queue.unshift(entry);
      return {
        action: "requeue",
        kind: kind || (isServerBusy ? "server_busy" : "transient"),
        waitMs: Math.max(0, entry.notBefore - now),
        attempt: entry.errorAttempts,
        maxRetries: maxErrorAttempts - 1,
      };
    }

    function getState(nowArg) {
      const now = nowArg !== undefined ? nowArg : nowFn();
      if (isTelegram) pruneWindow(now);
      return {
        activeLimit: effectiveConcurrency(),
        inFlight,
        queuedCount: queue.length,
        dispatchedTotal,
        steadyMode,
        rateLimited,
        pacingStep,
        pacingMs: currentPacingMs(),
        windowCount: dispatchHistory.length,
        cooldownUntil,
        cooldownRemainMs: Math.max(0, cooldownUntil - now),
        cooldownReason,
      };
    }

    return {
      nextDispatchDecision,
      takeNextReady,
      markDispatched,
      recordDispatch,
      markSettled,
      recordSuccess,
      handleFailure,
      getState,
      isEmpty: () => queue.length === 0,
      enqueue,
    };
  }

  const api = {
    TG_BURST_ALLOWANCE,
    TG_BURST_MIN_GAP_MS,
    TG_WINDOW_MS,
    TG_WINDOW_LIMIT,
    TG_PACING_STEPS,
    TG_RECOVERY_STREAK,
    TG_AUTO_WAIT_MAX_MS,
    TG_MAX_ERROR_ATTEMPTS,
    TG_MAX_BUSY_DEFERS,
    TG_MAX_RATE_LIMIT_WAITS,
    telegramFailureKind,
    mergePartsList,
    resolveResumedChunks,
    computeUploadedBytes,
    computeProgressPercent,
    computeBackoffMs,
    createChunkScheduler,
    createRequestSemaphore,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (globalScope && typeof globalScope === "object") {
    globalScope.KVaultChunkScheduler = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this));
