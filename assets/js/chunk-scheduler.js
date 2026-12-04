(function (globalScope) {
  "use strict";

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

  const api = { computeUploadedBytes, computeProgressPercent, createRequestSemaphore };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (globalScope && typeof globalScope === "object") {
    globalScope.KVaultChunkScheduler = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this));
