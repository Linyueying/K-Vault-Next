import { classifyR2Error, retryR2Op } from './r2-retry.js';
import { recordUploadedPart } from './chunk-state.js';

function failure(status, code, error) {
  const retryable = status === 503 || status === 502;
  return Response.json({ error, code, retryable }, {
    status, headers: status === 503 ? { 'Retry-After': '1' } : {},
  });
}

// Stream bodies have one consumer and cannot be replayed. A failed sink must
// also release the source when uploadPart exits before consuming the pipe.
async function streamPart(mp, partNumber, body, size, signal) {
  const fixed = new FixedLengthStream(size);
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

export async function uploadR2Part(env, task, { uploadId, chunkIndex, size, sha256, body, signal, timing }) {
  const remote = Boolean(task.remoteSourceId);
  const streamed = typeof body?.pipeTo === 'function';
  const partNumber = chunkIndex + 1;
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
  const saved = await recordUploadedPart(env, uploadId, chunkIndex, receipt, task);
  // Older local clients can supply the R2 ETag to complete even if KV is unavailable.
  if (!saved.ok && (sha256 || remote)) return failure(503, 'R2_PART_RETRY', '分片回执保存失败');
  return Response.json({ success: true, chunkIndex, ...receipt, streamed, ...(remote ? { chunkBackend: 'r2', reused: false } : {}) });
}
