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

// Native incremental hash; never buffer the input to emulate DigestStream.
/** @returns {{writable: WritableStream<Uint8Array>, digest: Promise<string>}} */
export function createChunkDigestStream() {
  const DigestStreamCtor = /** @type {Crypto & {DigestStream?: new (algorithm: 'SHA-256') =>
    WritableStream<Uint8Array> & {digest: Promise<ArrayBuffer>}}} */ (crypto).DigestStream;
  if (typeof DigestStreamCtor !== 'function') throw new Error('Native streaming SHA-256 unavailable');
  const writable = new DigestStreamCtor('SHA-256');
  const digest = writable.digest.then(asHex);
  digest.catch(() => {});
  return {writable, digest};
}

// Lost R2 Complete recovery: hash stored ranges without retaining their bytes.
/**
 * @param {ReadableStream<Uint8Array>} body
 * @returns {Promise<string>}
 */
export async function chunkStreamSha256(body) {
  const {writable, digest} = createChunkDigestStream();
  // A source error also aborts the sink. Both rejections are observed.
  await body.pipeTo(writable);
  return await digest;
}
