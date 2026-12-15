// @ts-check
// Only the preview entry can request a file. PDF.js gets bytes, not a URL or a password.
/** @typedef {(headers: Record<string, string>) => Promise<Response>} FetchWindow */

const CHUNK = 256 * 1024;
const MiB = 1024 * 1024;
const MAX_WINDOW = 8 * MiB;

/**
 * Bound the decoded body even when the server ignores Range or omits Content-Length.
 * @param {Response} response
 * @param {number} limit
 * @param {boolean} exact
 * @returns {Promise<Uint8Array>}
 */
async function readWindow(response, limit, exact) {
  const length = response.headers.get('Content-Length');
  if (!response.body || (length !== null && Number(length) > limit)) {
    response.body?.cancel().catch(() => {});
    throw new Error('PDF window exceeds budget');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) throw new Error('PDF window exceeds budget');
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size || (exact && size !== limit) ||
      (length !== null && !response.headers.has('Content-Encoding') && Number(length) !== size)) {
    throw new Error('Incomplete PDF window');
  }
  return size === limit ? bytes : bytes.slice(0, size);
}

/**
 * A range is only valid for the exact requested window, version and total.
 * @param {Response} response
 * @param {number} begin
 * @param {number} end Exclusive.
 * @param {number} [total]
 * @param {string} [tag]
 */
function validate(response, begin, end, total, tag) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '');
  const size = Number(match?.[3]);
  const version = response.headers.get('ETag') || '';
  if (response.status !== 206 || !match || !Number.isSafeInteger(size) || size <= begin ||
      size > 64 * MiB || (total !== undefined && size !== total) || (tag !== undefined && version !== tag) ||
      Number(match[1]) !== begin || Number(match[2]) + 1 !== Math.min(end, size) ||
      (size > CHUNK && !/^"[^"]+"$/.test(version)) ||
      !/^(?:identity)?$/i.test(response.headers.get('Content-Encoding') || '')) {
    response.body?.cancel().catch(() => {});
    throw new Error('Invalid or changed PDF range');
  }
  return { size, version };
}

/**
 * Allow a small full response, otherwise pin subsequent requests to a strong ETag.
 * Keep streaming and speculative auto-fetch off: page navigation drives reads.
 * @param {FetchWindow} fetchWindow
 * @returns {Promise<{data: Uint8Array} | {size: number, initial: Uint8Array, chunk: number,
 *   read: (begin: number, end: number) => Promise<Uint8Array>}>}
 */
export async function openPdfSource(fetchWindow) {
  const first = await fetchWindow({ Range: 'bytes=0-' + (CHUNK - 1) });
  if (first.status === 200 && !first.headers.has('Content-Range')) return { data: await readWindow(first, MAX_WINDOW, false) };
  const { size, version } = validate(first, 0, CHUNK);
  const initial = await readWindow(first, Math.min(size, CHUNK), true);
  if (size <= CHUNK) return { data: initial };
  let remaining = size - CHUNK;
  return {
    size, initial, chunk: CHUNK,
    async read(begin, end) {
      const count = end - begin;
      if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) ||
          begin < 0 || end > size || count <= 0 || count > MAX_WINDOW || count > remaining) {
        throw new Error('Invalid PDF window');
      }
      remaining -= count;
      const response = await fetchWindow({ Range: 'bytes=' + begin + '-' + (end - 1), 'If-Range': version });
      validate(response, begin, end, size, version);
      return readWindow(response, count, true);
    },
  };
}
