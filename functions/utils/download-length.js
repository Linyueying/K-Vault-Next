// @ts-check
/**
 * Parse a value as a non-negative safe integer byte length.
 *
 * @param {unknown} value - Header value, metadata size, or similar
 * @returns {number | null} Safe integer byte length; null when not a plain decimal integer
 */
export function parseByteLength(value) {
  if (!/^\d+$/.test(String(value ?? ''))) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}

/**
 * The length must describe the bytes we forward, including for partial responses.
 *
 * @param {Response} response - Upstream response whose headers describe the body
 * @param {unknown} [fullSize=null] - Trusted full size (e.g. object metadata) for a
 *   zero-length 200 response; ignored unless the response is 200 with no usable length
 * @returns {number | null} Bytes that will actually be forwarded; null when unknown or untrusted
 */
export function upstreamByteLength(response, fullSize = null) {
  const encoding = response.headers.get('Content-Encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') return null;

  const declared = parseByteLength(response.headers.get('Content-Length'));
  if (response.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get('Content-Range') || '');
    if (!range) return declared !== null && declared > 0 ? declared : null;
    const start = parseByteLength(range[1]);
    const end = parseByteLength(range[2]);
    if (start === null || end === null || end < start) return null;
    const length = end - start + 1;
    return Number.isSafeInteger(length) && (!declared || declared === length) ? length : null;
  }

  // Some backends use 0 to mean unknown. Only use a zero supplied by trusted object metadata.
  if (declared !== null && declared > 0) return declared;
  return response.status === 200 ? parseByteLength(fullSize) : null;
}

/**
 * Attach at the end: e.g. the byte cache's transform otherwise loses the stream length.
 *
 * Wraps the body in a FixedLengthStream (when available) so the wire
 * Content-Length is preserved; otherwise returns the response unchanged.
 *
 * @param {Response} response - Response to attach the length to (only 200/206 are touched)
 * @param {{ preserveBody?: boolean }} [options] - Set preserveBody to keep the original
 *   body stream instead of wrapping it
 * @returns {Response} The response, possibly re-wrapped with a length-preserving body
 */
export function withDownloadLength(response, { preserveBody = false } = {}) {
  if (![200, 206].includes(response.status)) return response;
  const size = parseByteLength(response.headers.get('Content-Length'));
  if (size === null) return response;

  const headers = new Headers(response.headers);
  const policy = headers.get('Cache-Control');
  if (!policy) {
    headers.set('Cache-Control', 'no-transform');
  } else if (!/(?:^|,)\s*no-transform(?:\s*,|$)/i.test(policy)) {
    headers.set('Cache-Control', `${policy}, no-transform`);
  }
  let body = response.body;

  // FixedLengthStream 是 Workers 运行时全局，tsc 的 DOM lib 未声明它；
  // 经 globalThis 读取同一全局值（调用时读取，与原先直接引用全局的时机一致），
  // 仅为类型检查引入局部别名，不改变运行时行为。
  const FixedLengthStreamCtor = /** @type {typeof globalThis & {
    FixedLengthStream?: new (size: number) => {readable: ReadableStream<Uint8Array<ArrayBuffer>>, writable: WritableStream<Uint8Array<ArrayBuffer>>}
  }} */ (globalThis).FixedLengthStream;

  // Workers derives the wire header from the body, ignoring a manually set length on generic streams.
  if (!preserveBody && body && typeof FixedLengthStreamCtor === 'function') {
    const { readable, writable } = new FixedLengthStreamCtor(size);
    body.pipeTo(writable).catch(() => {}); // The returned readable propagates the stream error.
    body = readable;
  }

  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
