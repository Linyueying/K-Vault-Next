// @ts-check
import { classifyR2Error, retryR2Op } from './r2-retry.js';
import { getUploadedPart, recordUploadedPart } from './chunk-state.js';
import { isD1Required } from './d1-authority.js';

/** @typedef {import('./upload-metrics.js').UploadTiming} UploadTiming */

/**
 * Upload task fields this module relies on. `r2Multipart` is always present
 * by the time a part is written: callers reject the request first when the
 * multipart key or upload id is missing.
 *
 * @typedef {Object} R2UploadTask
 * @property {unknown} [remoteSourceId] - Present for URL-import tasks
 * @property {{ key: string, uploadId: string }} r2Multipart - R2 multipart session
 * @property {number} [expiresAt] - Task expiry, epoch seconds
 * @property {'d1'} [r2PartReceiptStore] - Immutable store for new D1-backed tasks.
 */

/**
 * Options for one part upload.
 *
 * @typedef {Object} R2PartOptions
 * @property {string} uploadId - Upload task id
 * @property {number} chunkIndex - Zero-based chunk index
 * @property {number} size - Expected part size in bytes
 * @property {string} [sha256] - Expected hex SHA-256 of the part, when known
 * @property {ReadableStream<Uint8Array<ArrayBuffer>> | ArrayBuffer | null} [body] - Part bytes: a stream (streamed) or a buffer (retried)
 * @property {AbortSignal} [signal] - Abort signal from the incoming request
 * @property {UploadTiming} [timing] - Request timing recorder, when sampled
 * @property {R2ReceiptOptions} [receiptOptions] - URL route already verified this same part before fetching the source.
 */

/** @typedef {{strict:boolean,requireD1:boolean,allowLegacyKv:boolean,allowLegacySize:boolean}} R2ReceiptOptions */
/**
 * D1-backed R2 tasks must distinguish database failure from a healthy miss.
 * Only older, unpinned contracts may consult their existing KV receipt after
 * a healthy D1 read. The pin also survives a temporarily missing DB binding.
 * @param {unknown} env - Delegated Pages runtime; isD1Required checks the authority marker.
 * @param {{r2PartReceiptStore?:'d1'}} task
 * @returns {Promise<R2ReceiptOptions>}
 */
export async function r2PartReceiptOptions(env, task) {
  const bindings = /** @type {import('./d1-authority.js').D1AuthorityEnv} */ (env);
  const pinned = task.r2PartReceiptStore === 'd1';
  const requireD1 = pinned || typeof bindings?.DB?.prepare === 'function' || await isD1Required(bindings);
  return {strict: requireD1, requireD1, allowLegacyKv: !pinned, allowLegacySize: !pinned};
}

/** @param {'part'|'resume'|'complete'} stage */
export function r2ReceiptUnavailable(stage) {
  const code = stage === 'part' ? 'R2_PART_RETRY' : stage === 'resume' ? 'R2_RESUME_RETRY' : 'R2_COMPLETE_RETRY';
  return Response.json({ error: 'R2 分片回执暂不可用，请重试同一上传任务。', code, retryable: true }, {
    status: 503, headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' },
  });
}

/**
 * 502 is retryable for a remote range truncation, but only 503 emits Retry-After.
 * @type {(...args: import('./core-contracts.js').R2PartProblem) => Response}
 */
function failure(status, code, error) {
  const retryable = status === 503 || status === 502;
  return Response.json({ error, code, retryable }, {
    status, headers: status === 503 ? { 'Retry-After': '1', 'Cache-Control': 'no-store' } : {},
  });
}

/**
 * A body counts as streamable when it exposes pipeTo; ArrayBuffer bodies
 * take the retry path instead.
 *
 * @param {unknown} value - Candidate part body
 * @returns {value is ReadableStream<Uint8Array<ArrayBuffer>>}
 */
function isStreamBody(value) {
  return typeof /** @type {any} */ (value)?.pipeTo === 'function';
}

// Stream bodies have one consumer and cannot be replayed. A failed sink must
// also release the source when uploadPart exits before consuming the pipe.
/**
 * Stream one part into R2 through a fixed-length stream, releasing the
 * source and the abort listener on every exit path.
 *
 * @param {any} mp - R2 multipart upload handle from `resumeMultipartUpload`
 * @param {number} partNumber - One-based part number
 * @param {ReadableStream<Uint8Array<ArrayBuffer>>} body - Part bytes
 * @param {number} size - Expected part size in bytes
 * @param {AbortSignal} [signal] - Abort signal from the incoming request
 * @returns {Promise<any>} uploadPart receipt
 */
async function streamPart(mp, partNumber, body, size, signal) {
  // FixedLengthStream 是 Workers 运行时全局，tsc 的 DOM lib 未声明它；
  // 经 globalThis 读取同一全局值（调用时读取，与原先直接引用全局的时机一致），
  // 仅为类型检查引入局部别名，不改变运行时行为。
  /** @type {new (size: number) => { readable: ReadableStream<Uint8Array<ArrayBuffer>>, writable: WritableStream<Uint8Array<ArrayBuffer>> }} */
  const FixedLengthStreamCtor = /** @type {any} */ (globalThis).FixedLengthStream;
  const fixed = new FixedLengthStreamCtor(size);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    const [receipt] = await Promise.all([
      mp.uploadPart(partNumber, fixed.readable),
      body.pipeTo(fixed.writable, { signal: controller.signal }),
    ]);
    return receipt;
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Upload one chunk as an R2 multipart part, record the receipt, and map
 * failures onto retryable responses. Stream bodies are piped once without
 * retry; buffered bodies go through the bounded R2 retry.
 *
 * @param {any} env - Pages environment (needs the `R2_BUCKET` binding)
 * @param {R2UploadTask} task - Upload task carrying the multipart session
 * @param {R2PartOptions} options - Part descriptor
 * @returns {Promise<Response>}
 */
export async function uploadR2Part(env, task, { uploadId, chunkIndex, size, sha256, body, signal, timing, receiptOptions }) {
  const remote = Boolean(task.remoteSourceId);
  const streamed = isStreamBody(body);
  const partNumber = chunkIndex + 1;
  let options;
  try {
    options = receiptOptions || await r2PartReceiptOptions(env, task);
    // Local requests have not yet checked the D1 part table. URL requests did
    // so before fetching their source; no redundant query in that hot path.
    if (!receiptOptions && options.requireD1) {
      const existing = await getUploadedPart(env, uploadId, chunkIndex, {...options, allowLegacyKv: false});
      if (task.r2PartReceiptStore === 'd1' && existing) {
        // A lost D1 acknowledgement may hide an already confirmed part. Do
        // not overwrite its provider ETag and leave its old proof behind.
        if (existing.partNumber !== partNumber || existing.size !== size || (existing.sha256 || null) !== (sha256 || null)) {
          return failure(400, 'R2_PART_INVALID', '分片与已确认回执不一致。');
        }
        if (isStreamBody(body) && !body.locked) void body.cancel().catch(() => {});
        return Response.json({ success: true, chunkIndex, partNumber, etag: existing.etag, size,
          ...(sha256 ? {sha256} : {}), streamed: false, reused: true });
      }
    }
  } catch {
    return r2ReceiptUnavailable('part');
  }
  let part;
  try {
    timing?.phase('storage');
    const mp = env.R2_BUCKET.resumeMultipartUpload(task.r2Multipart.key, task.r2Multipart.uploadId);
    part = streamed
      ? await streamPart(mp, partNumber, body, size, signal)
      : await retryR2Op(() => mp.uploadPart(partNumber, body), { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1500, signal });
  } catch (error) {
    if (streamed && /fixedlengthstream|exceeded|ended prematurely|expected.*bytes|short write/i.test(error?.message)) {
      return remote ? failure(502, 'RANGE_TRUNCATED', '源站分片实际字节数与期望不一致')
        : failure(400, 'CHUNK_BYTES_MISMATCH', '分片实际字节数与 Content-Length 不一致');
    }
    const kind = classifyR2Error(error);
    if (kind === 'expired') return failure(404, 'R2_UPLOAD_EXPIRED', 'R2 分片上传会话已过期，请重新初始化');
    if (kind === 'client') return failure(400, 'R2_PART_INVALID', 'R2 分片校验失败');
    return failure(503, 'R2_PART_RETRY', 'R2 分片写入暂时失败，请重试');
  }
  if (!part?.etag) return failure(503, 'R2_PART_RETRY', 'R2 uploadPart 未返回有效 etag');

  timing?.phase('receipt');
  const receipt = { partNumber, etag: part.etag, size, ...(sha256 ? { sha256 } : {}) };
  let saved;
  try { saved = await recordUploadedPart(env, uploadId, chunkIndex, receipt, task, options); }
  catch { return r2ReceiptUnavailable('part'); }
  // Even unsampled old clients must not receive an ACK if this D1-backed
  // write was not confirmed. Retain the original multipart for same-part retry.
  if ((options.requireD1 && (!saved.ok || saved.store !== 'd1')) || (!saved.ok && (sha256 || remote))) {
    return r2ReceiptUnavailable('part');
  }
  return Response.json({ success: true, chunkIndex, ...receipt, streamed, ...(remote ? { chunkBackend: 'r2', reused: false } : {}) });
}
