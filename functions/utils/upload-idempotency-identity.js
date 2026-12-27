// @ts-check
import { chunkSha256, createChunkDigestStream, isChunkSha256 } from './upload-integrity.js';
import { d1Unavailable, requireOperationalD1 } from './d1-authority.js';

const MAX_DIGEST_WRITE_BYTES = 64 * 1024;

/**
 * Hash the exact parsed File. Workerd can read its native Blob stream with
 * backpressure, so a large upload never requires another whole-file buffer.
 * Only a bounded small-file fallback is permitted in non-Workers runtimes.
 * @param {File} file @param {AbortSignal} signal @param {number} fallbackLimit
 * @returns {Promise<string>}
 */
export async function fingerprintUploadIdentity(file, signal, fallbackLimit) {
  signal.throwIfAborted();
  const native = typeof (/** @type {Crypto & {DigestStream?:unknown}} */ (crypto)).DigestStream === 'function';
  if (!native) {
    if (file.size > fallbackLimit) throw Error('Native upload identity hashing is unavailable');
    const body = await file.arrayBuffer();
    signal.throwIfAborted();
    if (body.byteLength !== file.size) throw Error('Upload identity byte length mismatch');
    const sha = await chunkSha256(body);
    signal.throwIfAborted();
    return sha;
  }
  const { writable, digest } = createChunkDigestStream();
  const reader = file.stream().getReader(), writer = writable.getWriter();
  const stop = () => {
    void reader.cancel(signal.reason).catch(() => {});
    void writer.abort(signal.reason).catch(() => {});
  };
  let count = 0;
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      count += value.byteLength;
      if (count > file.size) throw Error('Upload identity byte length mismatch');
      // Workerd supplies small native chunks. Even if another runtime yields
      // a large view, pass only bounded views (not copies) to the native sink.
      // The next source chunk is never read until all these writes settle.
      for (let offset = 0; offset < value.byteLength; offset += MAX_DIGEST_WRITE_BYTES) {
        await writer.write(value.subarray(offset, offset + MAX_DIGEST_WRITE_BYTES));
        signal.throwIfAborted();
      }
    }
    if (count !== file.size) throw Error('Upload identity byte length mismatch');
    await writer.close();
    const sha = await digest;
    signal.throwIfAborted();
    if (!isChunkSha256(sha)) throw Error('Invalid upload identity digest');
    return sha;
  } catch (error) {
    await Promise.allSettled([reader.cancel(error), writer.abort(error)]);
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
    writer.releaseLock();
  }
}

/**
 * The old metadata-only hash cannot normally prove the original File. Its
 * already completed, explicit dedup response is the one exception: that
 * immutable receipt contains the actual request's full SHA-256. Never infer
 * identity from today's mutable files index, nor acquire a legacy lease.
 * @param {import('./d1-authority.js').D1AuthorityEnv} env
 * @param {{tokenId:string,key:string,metadataHash:string,contentSha256:string,size:number}} proof
 * @returns {Promise<unknown|null>}
 */
export async function findVerifiedLegacyDedupReceipt(env, { tokenId, key, metadataHash, contentSha256, size }) {
  await requireOperationalD1(env);
  const row = await env.DB.prepare(`SELECT request_hash,state,status,response_json,expires_at
    FROM api_idempotency WHERE token_id=? AND idem_key=?`).bind(tokenId, key).first();
  if (row === null) return null;
  if (!row || typeof row !== 'object' || typeof row.request_hash !== 'string' ||
      typeof row.state !== 'string' || !Number.isSafeInteger(row.expires_at)) throw d1Unavailable();
  if (row.request_hash !== metadataHash || row.state !== 'completed' ||
      row.expires_at <= Date.now() || row.status !== 200) return null;
  if (typeof row.response_json !== 'string') return null;
  let body;
  try { body = JSON.parse(row.response_json); }
  catch { return null; }
  if (body?.success !== true || body.deduplicated !== true || typeof body.file?.id !== 'string' ||
      !body.file.id || body.file.size !== size || !isChunkSha256(body.file?.sha256) || body.file.sha256 !== contentSha256 ||
      typeof body.file.name !== 'string' || typeof body.file.type !== 'string' ||
      typeof body.file.storage !== 'string' || typeof body.file.uploadedAt !== 'string' ||
      !body.links || !['download','share','delete'].every(key => typeof body.links[key] === 'string')) return null;
  return body;
}
