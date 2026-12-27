// @ts-check
import { classifyR2Error, retryR2Op } from './r2-retry.js';
import { getUploadedPart, recordUploadedPart } from './chunk-state.js';
import { isD1Required } from './d1-authority.js';
import { chunkSha256, createChunkDigestStream, isChunkSha256, isSampledUpload } from './upload-integrity.js';

/** @typedef {import('./upload-metrics.js').UploadTiming} UploadTiming */

/**
 * Upload task fields this module relies on. `r2Multipart` is always present
 * by the time a part is written: callers reject the request first when the
 * multipart key or upload id is missing.
 *
 * @typedef {Object} R2UploadTask
 * @property {unknown} [fileId] - Whole-file resume fingerprint, not a digest of one part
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
    status, headers: status === 503 ? { 'Retry-After': '1', 'Cache-Control': 'no-store' }
      : status === 409 ? {'Cache-Control': 'no-store'} : {},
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

class LocalPartLengthMismatch extends Error {}
class LocalPartDigestMismatch extends Error {}

/**
 * Cold replay and unsampled pinned first writes require actual byte evidence.
 * Await both native sinks before reading the next source chunk; tee() could
 * queue an entire 50 MiB part behind the slower R2 branch. Only first writes
 * get a provider sink. Neither this path nor its replay buffers a whole part.
 *
 * @param {ReadableStream<Uint8Array<ArrayBuffer>>} body
 * @param {number} size
 * @param {string | null | undefined} expected
 * @param {AbortSignal | undefined} signal
 * @param {(body: ReadableStream<Uint8Array<ArrayBuffer>>) => Promise<{etag?: string}>} [writePart]
 * @returns {Promise<{sha256:string, part:{etag?:string}|null}>}
 */
async function verifiedLocalStream(body, size, expected, signal, writePart) {
  signal?.throwIfAborted();
  const {writable, digest} = createChunkDigestStream();
  const fixed = writePart ? new FixedLengthStream(size) : null;
  const reader = body.getReader();
  const hashing = writable.getWriter();
  const storage = fixed?.writable.getWriter();
  /** @type {(reason:unknown)=>void} */
  let rejectAbort;
  /** @type {Promise<never>} */
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(signal.reason || new DOMException('Aborted', 'AbortError'));
  signal?.addEventListener('abort', onAbort, {once: true});
  const relay = async () => {
    let received = 0;
    for (;;) {
      signal?.throwIfAborted();
      const {done, value} = await reader.read();
      if (done) break;
      if (value.byteLength > size - received) throw new LocalPartLengthMismatch();
      received += value.byteLength;
      await Promise.all([hashing.write(value), storage?.write(value)]);
    }
    if (received !== size) throw new LocalPartLengthMismatch();
    await hashing.close();
    const sha256 = await digest;
    if (expected && sha256 !== expected) throw new LocalPartDigestMismatch();
    await storage?.close();
    return sha256;
  };
  try {
    signal?.throwIfAborted();
    // Observe an independently failed/stalled sink even if the source is
    // awaiting more bytes. The immediate catch will cancel the other sides.
    const provider = fixed ? Promise.resolve().then(() => writePart(fixed.readable)) : null;
    const [sha256, part] = await Promise.race([Promise.all([relay(), provider, digest]), aborted]);
    signal?.throwIfAborted();
    return {sha256, part};
  } catch (error) {
    // A cancellation must not await a slow or failed peer. All three
    // settlements are observed; cancellation/abort release pending I/O.
    void reader.cancel(error).catch(() => {});
    void hashing.abort(error).catch(() => {});
    if (storage) void storage.abort(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
    hashing.releaseLock();
    storage?.releaseLock();
  }
}

/** @param {ArrayBuffer | null | undefined} body @param {number} size @param {string|null|undefined} expected */
async function verifiedLocalBuffer(body, size, expected) {
  if (!(body instanceof ArrayBuffer) || body.byteLength !== size) throw new LocalPartLengthMismatch();
  const sha256 = await chunkSha256(body);
  if (expected && sha256 !== expected) throw new LocalPartDigestMismatch();
  return sha256;
}

/** @param {unknown} error */
function localIntegrityFailure(error) {
  if (error instanceof LocalPartLengthMismatch) return failure(400, 'CHUNK_BYTES_MISMATCH', '分片实际字节数与 Content-Length 不一致');
  if (error instanceof LocalPartDigestMismatch) return failure(400, 'R2_PART_INVALID', '分片内容与 SHA-256 回执不一致。');
  return null;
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
  const pinnedLocal = task.r2PartReceiptStore === 'd1' && !remote;
  let options, existing;
  try {
    options = receiptOptions || await r2PartReceiptOptions(env, task);
    // Local requests have not yet checked the D1 part table. URL requests did
    // so before fetching their source; no redundant query in that hot path.
    if (!receiptOptions && options.requireD1) {
      existing = await getUploadedPart(env, uploadId, chunkIndex, {...options, allowLegacyKv: false});
    }
  } catch {
    return r2ReceiptUnavailable('part');
  }
  if (pinnedLocal && existing) {
    // Equal size or repeated client digests do not prove a replay's bytes.
    // Never replace a confirmed provider part with an unverified body.
    if (!isChunkSha256(existing.sha256)) {
      if (streamed && !body.locked) void body.cancel().catch(() => {});
      return failure(409, 'UPLOAD_RESULT_UNKNOWN', '已确认分片缺少可验证摘要，请核对原任务，不要覆盖分片。');
    }
    if (existing.partNumber !== partNumber || existing.size !== size || (sha256 && existing.sha256 !== sha256)) {
      if (streamed && !body.locked) void body.cancel().catch(() => {});
      return failure(400, 'R2_PART_INVALID', '分片与已确认回执不一致。');
    }
    try {
      signal?.throwIfAborted();
      const actual = streamed ? (await verifiedLocalStream(body, size, existing.sha256, signal)).sha256
        : await verifiedLocalBuffer(body, size, existing.sha256);
      signal?.throwIfAborted();
      return Response.json({success:true, chunkIndex, partNumber, etag:existing.etag, size,
        sha256:actual, streamed:false, reused:true});
    } catch (error) {
      if (streamed && !body.locked) void body.cancel(error).catch(() => {});
      return localIntegrityFailure(error) || r2ReceiptUnavailable('part');
    }
  }
  let part;
  let verifiedSha256 = sha256;
  try {
    timing?.phase('storage');
    const mp = env.R2_BUCKET.resumeMultipartUpload(task.r2Multipart.key, task.r2Multipart.uploadId);
    if (pinnedLocal && !isSampledUpload(task.fileId)) {
      // Old local clients may lack a whole-part SHA. Compute it in the
      // bounded native relay (or hash the already-buffered non-Worker body).
      if (streamed) {
        const result = await verifiedLocalStream(body, size, sha256, signal, input => mp.uploadPart(partNumber, input));
        part = result.part;
        verifiedSha256 = result.sha256;
      } else {
        verifiedSha256 = await verifiedLocalBuffer(body, size, sha256);
        part = await retryR2Op(() => mp.uploadPart(partNumber, body), { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1500, signal });
      }
    } else {
      // The modern sampled first write and remote URL paths retain their
      // streaming hot path. A supplied SHA on sampled first write is the
      // client contract, not a server-computed first-write proof.
      part = streamed
        ? await streamPart(mp, partNumber, body, size, signal)
        : await retryR2Op(() => mp.uploadPart(partNumber, body), { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1500, signal });
    }
  } catch (error) {
    if (pinnedLocal && streamed && !body.locked) void body.cancel(error).catch(() => {});
    const integrityFailure = localIntegrityFailure(error);
    if (integrityFailure) return integrityFailure;
    if (streamed && /fixedlengthstream|exceeded|ended prematurely|expected.*bytes|short write/i.test(error?.message)) {
      return remote ? failure(502, 'RANGE_TRUNCATED', '源站分片实际字节数与期望不一致')
        : failure(400, 'CHUNK_BYTES_MISMATCH', '分片实际字节数与 Content-Length 不一致');
    }
    const kind = classifyR2Error(error);
    if (kind === 'expired') return failure(404, 'R2_UPLOAD_EXPIRED', 'R2 分片上传会话已过期，请重新初始化');
    if (kind === 'client') return failure(400, 'R2_PART_INVALID', 'R2 分片校验失败');
    return failure(503, 'R2_PART_RETRY', 'R2 分片写入暂时失败，请重试');
  }
  if (pinnedLocal && signal?.aborted) return r2ReceiptUnavailable('part');
  if (!part?.etag) return failure(503, 'R2_PART_RETRY', 'R2 uploadPart 未返回有效 etag');

  timing?.phase('receipt');
  const receipt = { partNumber, etag: part.etag, size, ...(verifiedSha256 ? {sha256: verifiedSha256} : {}) };
  let saved;
  try { saved = await recordUploadedPart(env, uploadId, chunkIndex, receipt, task, options); }
  catch { return r2ReceiptUnavailable('part'); }
  // Even unsampled old clients must not receive an ACK if this D1-backed
  // write was not confirmed. Retain the original multipart for same-part retry.
  if ((options.requireD1 && (!saved.ok || saved.store !== 'd1')) || (!saved.ok && (sha256 || remote))) {
    return r2ReceiptUnavailable('part');
  }
  if (pinnedLocal && signal?.aborted) return r2ReceiptUnavailable('part');
  return Response.json({ success: true, chunkIndex, ...receipt, streamed, ...(remote ? { chunkBackend: 'r2', reused: false } : {}) });
}
