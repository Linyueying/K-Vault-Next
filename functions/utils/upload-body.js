import { MAX_IN_MEMORY_ASSEMBLY } from './chunk-limits.js';

// Includes multipart framing and all non-file fields.
export const MAX_UPLOAD_FORM_BYTES = MAX_IN_MEMORY_ASSEMBLY + 1024 * 1024;
export class UploadBodyTooLarge extends Error {}

// Count bytes on the one stream consumed by the native multipart parser.
// Content-Length is optional and cannot substitute for a bound on actual bytes.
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

// For bounded staging and non-Workers test runtimes. Never buffer beyond the
// negotiated part width, even if the transport supplied a misleading length.
export async function readExactUploadBytes(body, size) {
  if (!body) return null;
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
