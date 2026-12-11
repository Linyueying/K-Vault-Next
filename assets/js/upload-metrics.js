// @ts-check
(function () {
  "use strict";

  /**
   * 上传统计的任务对象（upload-engine / index.js 传入；本模块只读下列字段）。
   * @typedef {{
   *   metricsQueuedAt?: number, size?: number, totalBytes?: number,
   *   targetMode?: string, storage?: string, requestedStorage?: string
   * }} UploadMetricsTask
   */

  /**
   * 一次上传尝试累计的统计（WeakMap 中按任务对象保存）。
   * @typedef {{
   *   source: string, started: number, resumed?: boolean,
   *   phases: Record<string, number>, requests: Set<string>,
   *   confirmedBytes: number, sentBytes: number, retriedBytes: number,
   *   lastSentAt?: number
   * }} UploadAttemptMetrics
   */

  /**
   * 单次请求的进度追踪器（request() 返回）。
   * @typedef {{
   *   progress: (bytes: number) => void,
   *   sent: () => void,
   *   finish: () => void
   * }} UploadRequestTracker
   */

  const attempts = new WeakMap();
  const clock = () => performance.now();

  /**
   * 取（或新建）某任务的累计统计。同一任务对象多次调用返回同一份统计。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {string} source - 任务来源（"file" / "url" 等）
   * @returns {UploadAttemptMetrics}
   */
  function start(task, source) {
    let metrics = attempts.get(task);
    if (!metrics) {
      const now = clock();
      metrics = {
        source,
        started: task.metricsQueuedAt ?? now,
        phases: { queueMs: now - (task.metricsQueuedAt ?? now) },
        requests: /** @type {Set<string>} */ (new Set()),
        confirmedBytes: 0,
        sentBytes: 0,
        retriedBytes: 0,
      };
      attempts.set(task, metrics);
    }
    return metrics;
  }

  /**
   * 给某阶段累计一个数值（不存在该任务统计时静默跳过）。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {string} field - 阶段名
   * @param {number} [value] - 累加值，默认 1
   * @returns {void}
   */
  function add(task, field, value = 1) {
    const metrics = attempts.get(task);
    if (metrics) metrics.phases[field] = (metrics.phases[field] || 0) + value;
  }

  /**
   * 计时执行一段步骤，把耗时累进指定阶段；无统计时直接执行。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {string} field - 阶段名
   * @param {() => any} run - 被计时的步骤
   * @returns {Promise<any>} run 的返回值
   */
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

  /**
   * 为一次请求建进度追踪器（区分首次发送与重试）；无统计时返回 null。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {string} key - 请求标识（用于判重发）
   * @param {number} expectedBytes - 本次请求预期字节数
   * @returns {UploadRequestTracker|null}
   */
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

  /**
   * 标记某任务曾断点续传（finish 上报时 resumed 为 true）。
   * @param {UploadMetricsTask} task - 上传任务
   * @returns {void}
   */
  function markResumed(task) {
    const metrics = attempts.get(task);
    if (metrics) metrics.resumed = true;
  }

  /**
   * 累加服务端已确认的字节数（用于 finish 上报 newlyConfirmedBytes）。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {number} bytes - 本次确认的字节数
   * @returns {void}
   */
  function confirmed(task, bytes) {
    const metrics = attempts.get(task);
    if (metrics) metrics.confirmedBytes += bytes;
  }

  /**
   * 任务结束：删统计并以 keepalive 方式把汇总 POST 到 /api/upload-metrics。
   * 失败静默丢弃，不阻塞上传流程。
   * @param {UploadMetricsTask} task - 上传任务
   * @param {string} outcome - 结束原因（"complete" / "abort" / "unknown" 等）
   * @returns {void}
   */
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

  /**
   * 对外暴露的上传统计门面（upload-engine / index.js 使用）。
   * @typedef {{
   *   start: (task: UploadMetricsTask, source: string) => UploadAttemptMetrics,
   *   add: (task: UploadMetricsTask, field: string, value?: number) => void,
   *   measure: (task: UploadMetricsTask, field: string, run: () => any) => Promise<any>,
   *   request: (task: UploadMetricsTask, key: string, expectedBytes: number) => UploadRequestTracker|null,
   *   confirmed: (task: UploadMetricsTask, bytes: number) => void,
   *   markResumed: (task: UploadMetricsTask) => void,
   *   finish: (task: UploadMetricsTask, outcome: string) => void
   * }} KVaultUploadMetricsApi
   */
  (/** @type {Window & {KVaultUploadMetrics?: KVaultUploadMetricsApi}} */ (window)).KVaultUploadMetrics = { start, add, measure, request, confirmed, markResumed, finish };
})();
