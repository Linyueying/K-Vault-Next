(function () {
  "use strict";

  const attempts = new WeakMap();
  const clock = () => performance.now();

  function start(task, source) {
    let metrics = attempts.get(task);
    if (!metrics) {
      const now = clock();
      metrics = {
        source,
        started: task.metricsQueuedAt ?? now,
        phases: { queueMs: now - (task.metricsQueuedAt ?? now) },
        requests: new Set(),
        confirmedBytes: 0,
        sentBytes: 0,
        retriedBytes: 0,
      };
      attempts.set(task, metrics);
    }
    return metrics;
  }

  function add(task, field, value = 1) {
    const metrics = attempts.get(task);
    if (metrics) metrics.phases[field] = (metrics.phases[field] || 0) + value;
  }

  async function measure(task, field, run) {
    const metrics = attempts.get(task);
    if (!metrics) return run();
    const started = clock();
    if (field === "prepareMs") add(task, "prepareCount");
    if (field === "transferMs") metrics.phases.firstSendMs ??= started - metrics.started;
    try {
      return await run();
    } finally {
      metrics.phases[field] = (metrics.phases[field] || 0) + clock() - started;
    }
  }

  function request(task, key, expectedBytes) {
    const metrics = attempts.get(task);
    if (!metrics) return null;
    const at = clock();
    metrics.phases.firstSendMs ??= at - metrics.started;
    const retry = metrics.requests.has(key);
    metrics.requests.add(key);
    let loaded = 0;
    let sentAt;
    return {
      progress(bytes) {
        if (!Number.isFinite(bytes)) return;
        const delta = Math.max(0, bytes - loaded);
        metrics.sentBytes += delta;
        if (retry) metrics.retriedBytes += delta;
        loaded += delta;
      },
      sent() {
        this.progress(expectedBytes);
        sentAt ??= clock();
        metrics.lastSentAt = sentAt;
      },
      finish() {
        const now = clock();
        metrics.phases.transferMs = (metrics.phases.transferMs || 0) + (sentAt ?? now) - at;
        if (sentAt !== undefined) {
          metrics.phases.confirmMs = (metrics.phases.confirmMs || 0) + now - sentAt;
        }
      },
    };
  }

  function markResumed(task) {
    const metrics = attempts.get(task);
    if (metrics) metrics.resumed = true;
  }

  function confirmed(task, bytes) {
    const metrics = attempts.get(task);
    if (metrics) metrics.confirmedBytes += bytes;
  }

  function finish(task, outcome) {
    const metrics = attempts.get(task);
    if (!metrics) return;
    attempts.delete(task);
    task.metricsQueuedAt = undefined;
    const sizeBytes = task.size ?? task.totalBytes;
    const now = clock();
    const body = JSON.stringify({
      resumed: metrics.resumed === true,
      ...(outcome === "complete" && metrics.lastSentAt !== undefined ? { lastByteToLinkMs: now - metrics.lastSentAt } : {}),
      source: metrics.source,
      backend: task.targetMode || task.storage || task.requestedStorage,
      outcome,
      sizeBytes,
      elapsedMs: now - metrics.started,
      ...metrics.phases,
      confirmedBytes: outcome === "complete" ? sizeBytes : metrics.confirmedBytes,
      newlyConfirmedBytes: metrics.confirmedBytes,
      ...(metrics.source !== "url" ? {
        sentBytes: metrics.sentBytes, retriedBytes: metrics.retriedBytes,
      } : {}),
    });
    void fetch("/api/upload-metrics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  }

  window.KVaultUploadMetrics = { start, add, measure, request, confirmed, markResumed, finish };
})();
