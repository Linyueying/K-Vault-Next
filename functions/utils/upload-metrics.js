// @ts-check
import { emitOperationalEvent } from './operational-events.js';

// Keep the existing metrics event, but permit only code-owned labels.
const OPERATIONS = new Set(['direct', 'init', 'prepare', 'chunk', 'url-chunk', 'complete', 'abort']);
const BACKENDS = new Set(['telegram', 'kv', 'r2', 's3', 'webdav', 'github', 'discord', 'huggingface']);
const PHASES = new Set(['storage', 'telegramReply', 'receipt', 'done']);
const FAILURES = new Set(['transfer_timeout', 'transfer_interrupted', 'transfer_unknown',
  'receipt_unconfirmed', 'receipt_write', 'telegram_result_unknown']);
const CHUNK_FAILURES = new Set(['transfer_unknown', 'receipt_unconfirmed', 'receipt_write']);

/**
 * Mutable timing state passed to the upload handler; the handler fills in
 * backend/failure as the upload progresses.
 * @typedef {Object} UploadTiming
 * @property {string} [backend]
 * @property {string} [failure]
 * @property {(next: string) => void} phase
 */

/**
 * @typedef {(context: any, timing: UploadTiming, ...args: any[]) => Promise<Response>} UploadHandler
 */

/**
 * @param {string} operation
 * @param {UploadHandler} handler
 * @returns {(context: any, ...args: any[]) => Promise<Response>}
 */
export function observeUploadRequest(operation, handler) {
  return async function (context, ...args) {
    const configured = String(context.env?.UPLOAD_METRICS_SAMPLE_RATE ?? '').trim();
    const rate = Number(configured);
    const successRate = configured && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0.01;

    const started = performance.now();
    const phases = {};
    let phase = 'setup';
    let phaseStarted = started;
    let status = 500;
    /** @type {UploadTiming} */
    const timing = {
      backend: undefined,
      failure: undefined,
      phase(next) {
        if (!PHASES.has(next)) return;
        const now = performance.now();
        phases[phase] = (phases[phase] || 0) + Math.round(now - phaseStarted);
        phase = next;
        phaseStarted = now;
      },
    };
    try {
      const response = await handler(context, timing, ...args);
      status = response.status;
      return response;
    } finally {
      const failure = FAILURES.has(timing.failure) ? timing.failure : undefined;
      if ((operation === 'chunk' || operation === 'url-chunk') && failure !== 'transfer_interrupted') {
        const scope = operation === 'chunk' ? 'chunk' : 'url_chunk';
        if (failure === 'transfer_timeout') emitOperationalEvent('upstream_timeout', scope);
        else if (status >= 500 || CHUNK_FAILURES.has(failure)) emitOperationalEvent('chunk_failure', scope);
      }
      if (OPERATIONS.has(operation) && (status >= 400 || failure || Math.random() < successRate)) {
        timing.phase('done');
        const backend = BACKENDS.has(timing.backend) ? timing.backend : undefined;
        try {
          console.log(JSON.stringify({
            event: 'upload_request', operation, status, backend,
            failure, durationMs: Math.round(performance.now() - started), phases,
          }));
        } catch {
          // Metrics must never mask the handler response or error.
        }
      }
    }
  };
}
