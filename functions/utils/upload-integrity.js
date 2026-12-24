// @ts-check
/**
 * @param {unknown} fileId
 * @returns {boolean}
 */
export function isSampledUpload(fileId) {
  return typeof fileId === 'string' && /^sha256-sample-v1-[a-f0-9]{64}$/.test(fileId);
}

/**
 * @param {unknown} value
 * @returns {value is import('./core-contracts.js').Sha256Hex}
 */
export function isChunkSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/**
 * @param {ArrayBuffer} digest
 * @returns {string}
 */
function asHex(digest) {
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {BufferSource} bytes
 * @returns {Promise<string>}
 */
export async function chunkSha256(bytes) {
  return asHex(await crypto.subtle.digest('SHA-256', bytes));
}

// Recovery only: a lost R2 Complete acknowledgement requires hashing each
// stored range, but nothing downstream needs its bytes. Do not hash uploads
// in flight or put a JS reader/relay between the range and the native sink.
/**
 * @param {ReadableStream<Uint8Array>} body
 * @returns {Promise<string>}
 */
export async function chunkStreamSha256(body) {
  // crypto.DigestStream is not in the TS 5.9 DOM lib; read it through a
  // cast so the runtime call stays exactly the same.
  const DigestStreamCtor = /** @type {Crypto & {DigestStream: new (algorithm: 'SHA-256') =>
    WritableStream<Uint8Array> & {digest: Promise<ArrayBuffer>}}} */ (crypto).DigestStream;
  const stream = new DigestStreamCtor('SHA-256');
  // A source error also aborts the sink. Observe both rejections, and wait
  // for the pipe (including cancellation) before inspecting its digest.
  const digest = stream.digest;
  digest.catch(() => {});
  await body.pipeTo(stream);
  return asHex(await digest);
}
