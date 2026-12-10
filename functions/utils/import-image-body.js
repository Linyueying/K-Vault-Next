// @ts-check
import { chunkSha256 } from './upload-integrity.js';
import { sizedByteStream } from './upload-byte-stream.js';

/**
 * @param {string} code - Machine-readable error code
 * @param {string} message
 * @param {number} [status] - HTTP status, defaults to 400
 */
export class ImportError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const BLOCK = 1024 * 1024;
const STREAM_CHUNK = 64 * 1024;

// Deduplication happens before publishing, so one copy of the source is kept.
// A reliable identity length uses one allocation. Otherwise fill capped slabs:
// extending an almost-full 100 MiB file must not copy the first 64 MiB again.
/**
 * Imported image bytes, assembled lazily from capped slabs.
 * @typedef {object} ImportImage
 * @property {number} size - Total bytes read
 * @property {Uint8Array<ArrayBuffer>} head - First 256 bytes
 * @property {() => ArrayBuffer} buffer - Contiguous copy of all bytes
 * @property {(name: string, type: string) => File} toFile
 * @property {() => ArrayBuffer | ReadableStream<Uint8Array<ArrayBuffer>>} binaryBody
 * @property {() => Promise<string>} sha256 - Hex SHA-256 of the bytes
 */

/**
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<ImportImage>}
 */
export async function readImportImage(response, maxBytes) {
  const lengthHeader = response.headers.get('Content-Length');
  const length = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
  const encoding = response.headers.get('Content-Encoding')?.trim().toLowerCase();
  const declared = (!encoding || encoding === 'identity') && Number.isSafeInteger(length) ? length : null;
  const tooLarge = () => new ImportError('IMPORT_TOO_LARGE', `Remote file exceeds the ${maxBytes} byte limit.`, 413);
  const incomplete = () => new ImportError('IMPORT_UPSTREAM_ERROR', 'Remote body does not match its declared length.', 502);
  if (length !== null && length > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) throw new ImportError('IMPORT_EMPTY', 'Remote response has no body.');

  const reader = response.body.getReader();
  // crypto.DigestStream is not in the TS 5.9 DOM lib; read it through a
  // cast so the runtime call stays exactly the same.
  const DigestStreamCtor = /** @type {any} */ (crypto).DigestStream;
  const hash = typeof DigestStreamCtor === 'function' ? new DigestStreamCtor('SHA-256') : null;
  const writer = hash?.getWriter();
  hash?.digest.catch(() => {});
  let size = 0, used = 0;
  /** @type {Uint8Array<ArrayBuffer>[]} */
  let parts = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - size) throw tooLarge();
      if (declared !== null && value.byteLength > declared - size) throw incomplete();
      if (!value.byteLength) continue;
      let offset = 0;
      while (offset < value.length) {
        let last = parts.at(-1);
        if (!last || used === last.length) {
          // Start small for ordinary icons. One-byte upstream reads cannot
          // turn into a separate retained allocation for every input byte.
          const capacity = declared ?? Math.min(maxBytes - size,
            parts.length ? BLOCK : Math.max(STREAM_CHUNK, Math.min(value.length, BLOCK)));
          last = new Uint8Array(capacity);
          parts.push(last);
          used = 0;
        }
        const take = Math.min(last.length - used, value.length - offset);
        last.set(value.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        size += take;
      }
      if (writer) await writer.write(value);
    }
    if (declared !== null && size !== declared) throw incomplete();
    if (!size) throw new ImportError('IMPORT_EMPTY', 'Remote file is empty.');
    if (writer) await writer.close();
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (writer) void writer.abort().catch(() => {});
    if (error instanceof ImportError) throw error;
    throw new ImportError('IMPORT_UPSTREAM_ERROR', 'Remote download interrupted.', 502);
  } finally {
    reader.releaseLock();
    writer?.releaseLock();
  }

  parts[parts.length - 1] = parts.at(-1).subarray(0, used);
  function buffer() {
    if (parts.length === 1 && parts[0].byteLength === parts[0].buffer.byteLength) return parts[0].buffer;
    const data = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { data.set(part, offset); offset += part.length; }
    parts = [data]; // Do not retain slabs alongside a provider's contiguous copy.
    return data.buffer;
  }
  function* chunks() {
    for (const part of parts) {
      for (let i = 0; i < part.length; i += STREAM_CHUNK) yield part.subarray(i, i + STREAM_CHUNK);
    }
  }
  return {
    size, head: parts[0].subarray(0, 256), buffer,
    // File snapshots only the used ranges; a multipart upload needs no contiguous JS copy.
    toFile: (name, type) => new File(parts, name, { type }),
    // Small uploads keep the normal fixed body. Large binary writes stream
    // verified bytes directly; never refetch an origin to regenerate a body.
    binaryBody: () => size <= STREAM_CHUNK ? buffer() : sizedByteStream(chunks(), size),
    sha256: async () => hash
      ? Array.from(new Uint8Array(await hash.digest), byte => byte.toString(16).padStart(2, '0')).join('')
      : chunkSha256(buffer()), // Standard WebCrypto fallback for non-Workers runtimes.
  };
}
