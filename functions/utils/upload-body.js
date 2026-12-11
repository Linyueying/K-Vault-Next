// @ts-check
import { MAX_IN_MEMORY_ASSEMBLY } from './chunk-limits.js';

// Includes multipart framing and all non-file fields.
export const MAX_UPLOAD_FORM_BYTES = MAX_IN_MEMORY_ASSEMBLY + 1024 * 1024;
export class UploadBodyTooLarge extends Error {}

/**
 * workerd 的 BYOB reader 提供 readAtLeast，TS 5.9 的 DOM lib 未声明。
 * @typedef {ReadableStreamBYOBReader & {
 *   readAtLeast?: (minBytes: number, view: Uint8Array) => Promise<ReadableStreamReadResult<Uint8Array>>
 * }} ByobReaderWithReadAtLeast
 */

// Count bytes on the one stream consumed by the native multipart parser.
// Content-Length is optional and cannot substitute for a bound on actual bytes.
/**
 * @param {Request} request
 * @returns {Promise<FormData>}
 */
export async function readUploadForm(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_UPLOAD_FORM_BYTES) throw new UploadBodyTooLarge();
  if (!request.body) throw new TypeError('缺少上传表单');
  const reader = request.body.getReader();
  let received = 0;
  let overflow = false;
  const limited = new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      received += value.byteLength;
      if (received > MAX_UPLOAD_FORM_BYTES) {
        overflow = true;
        void reader.cancel().catch(() => {});
        controller.error(new UploadBodyTooLarge());
        return;
      }
      controller.enqueue(value);
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 });
  try {
    return await new Response(limited, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } }).formData();
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (overflow) throw new UploadBodyTooLarge();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/**
 * @param {ReadableStream<Uint8Array>} body
 * @returns {ByobReaderWithReadAtLeast | null}
 */
function nativeExactReader(body) {
  /** @type {ByobReaderWithReadAtLeast} */
  let reader;
  try { reader = body.getReader({ mode: 'byob' }); }
  catch (error) { if (!(error instanceof TypeError)) throw error; return null; }
  if (typeof reader.readAtLeast === 'function') return reader;
  reader.releaseLock(); // No reads yet; the portable reader can take over.
  return null;
}

/**
 * @param {ByobReaderWithReadAtLeast} reader
 * @param {number} size
 * @returns {Promise<ArrayBufferLike | null>}
 */
async function readNativeExactBytes(reader, size) {
  try {
    const { value } = await reader.readAtLeast(size, new Uint8Array(size));
    if (value?.byteLength !== size) return null;
    // A separate byte checks EOF without transferring the payload again.
    if (!(await reader.read(new Uint8Array(1))).done) {
      void reader.cancel().catch(() => {});
      return null;
    }
    return value.byteOffset === 0 && value.buffer.byteLength === size
      ? value.buffer : value.buffer.slice(value.byteOffset, value.byteOffset + size);
  } finally { reader.releaseLock(); }
}

// For bounded staging and non-Workers test runtimes. Never buffer beyond the
// negotiated part width, even if the transport supplied a misleading length.
/**
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {number} size
 * @param {{ preferNativeExact?: boolean }} [options]
 * @returns {Promise<ArrayBufferLike | null>}
 */
export async function readExactUploadBytes(body, size, { preferNativeExact = false } = {}) {
  if (!body) return null;
  const native = preferNativeExact && size > 0 && nativeExactReader(body);
  if (native) return readNativeExactBytes(native, size);
  const reader = body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === size ? bytes.buffer : null;
      if (value.byteLength > size - offset) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally { reader.releaseLock(); }
}
