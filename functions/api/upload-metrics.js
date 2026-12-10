// @ts-check
const MAX_REPORT_BYTES = 2048;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 1024 ** 4;
const BACKENDS = new Set(['telegram', 'r2', 'kv', 's3', 'discord', 'huggingface', 'webdav', 'github', 'auto']);
const OUTCOMES = new Set(['complete', 'abort', 'failed', 'unknown']);
const DURATIONS = ['interPartMs', 'cooldownMs', 'elapsedMs', 'queueMs', 'fingerprintMs', 'hashMs', 'hashQueueMs', 'resumeVerifyMs', 'lastByteToLinkMs', 'probeMs', 'initMs', 'prepareMs', 'permitWaitMs', 'firstSendMs', 'transferMs', 'confirmMs', 'retryWaitMs', 'completeMs'];

/**
 * 上报事件：只含允许列表里的维度与有界数值计数（outcome / source / backend
 * 为字符串，其余为布尔或数值）。
 * @typedef {Record<string, string|boolean|number>} UploadMetricsEvent
 */

/**
 * 接收浏览器上传统计上报（同源 JSON，限 2048 字节），只记录允许列表字段。
 * @param {{request: Request}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost({ request }) {
  // Includes guest uploads. Accept only same-origin browser reports and log
  // only allowlisted dimensions and bounded numeric counters.
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    return new Response(null, { status: 403 });
  }
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json' || !request.body) {
    return new Response(null, { status: 415 });
  }
  if (Number(request.headers.get('Content-Length')) > MAX_REPORT_BYTES) {
    return new Response(null, { status: 413 });
  }

  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_REPORT_BYTES);
  let length = 0;
  let report;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.byteLength) {
        await reader.cancel().catch(() => {});
        return new Response(null, { status: 413 });
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
    report = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)));
  } catch {
    return new Response(null, { status: 400 });
  } finally {
    reader.releaseLock();
  }
  if (!OUTCOMES.has(report?.outcome) || !['file', 'url', 'admin'].includes(report?.source)) {
    return new Response(null, { status: 400 });
  }

  const event = /** @type {UploadMetricsEvent} */ ({
    event: 'upload_client', outcome: report.outcome, source: report.source,
    backend: BACKENDS.has(report.backend) ? report.backend : 'other',
  });
  if (typeof report.resumed === 'boolean') event.resumed = report.resumed;
  for (const name of [...DURATIONS, 'prepareCount', 'carriedPermitCount', 'rateLimitCount', 'sizeBytes', 'confirmedBytes', 'newlyConfirmedBytes', 'sentBytes', 'retriedBytes']) {
    const value = report[name];
    const limit = name.endsWith('Ms') ? MAX_DURATION_MS : MAX_BYTES;
    if (Number.isFinite(value) && value >= 0 && value <= limit) event[name] = Math.round(value);
  }
  console.log(JSON.stringify(event));
  return new Response(null, { status: 204 });
}
