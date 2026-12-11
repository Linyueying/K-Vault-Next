// @ts-check
// Pull, rather than enqueueing the entire object. Workers uses the resulting
// native length for R2/fetch, including when the upstream had no Content-Length.
/**
 * Wrap an iterable of chunks in a pull-based stream of the declared length.
 *
 * @param {Iterable<Uint8Array<ArrayBuffer>>} chunks - Byte chunks, pulled on demand
 * @param {number} length - Total byte length of the stream
 * @returns {ReadableStream<Uint8Array<ArrayBuffer>>}
 */
export function sizedByteStream(chunks, length) {
  const iterator = chunks[Symbol.iterator]();
  const body = new ReadableStream({
    pull(controller) {
      const { value, done } = iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      iterator.return?.();
    },
  }, { highWaterMark: 0 });

  // FixedLengthStream 是 Workers 运行时全局，tsc 的 DOM lib 未声明它；
  // 经 globalThis 读取同一全局值（调用时读取，与原先直接引用全局的时机一致），
  // 仅为类型检查引入局部别名，不改变运行时行为。
  /** @type {new (size: number) => { readable: ReadableStream<Uint8Array<ArrayBuffer>>, writable: WritableStream<Uint8Array<ArrayBuffer>> }} */
  const FixedLengthStreamCtor = /** @type {any} */ (globalThis).FixedLengthStream;

  return typeof FixedLengthStreamCtor === 'function'
    ? body.pipeThrough(new FixedLengthStreamCtor(length))
    : body;
}

// A complete triplet per intermediate block means only the last block pads.
const BASE64_BLOCK = 3 * 8192;
const utf8 = new TextEncoder();
/**
 * Base64-encode bytes, using the native method when available.
 *
 * @param {Uint8Array<ArrayBufferLike>} bytes
 * @returns {string}
 */
function base64(bytes) {
  // Uint8Array.prototype.toBase64 是 ES2024 方法，tsc 的 ES2023 lib 未声明；
  // 经 any 转换读取同一属性（调用时读取，与原先直接访问的时机一致），不改变运行时行为。
  return typeof /** @type {any} */ (bytes).toBase64 === 'function'
    ? /** @type {any} */ (bytes).toBase64() : btoa(String.fromCharCode(...bytes));
}

// prefix/suffix are escaped by the caller; base64 itself needs no JSON escaping.
/**
 * Build a JSON-escaped base64 request body without materialising the whole
 * payload: small payloads are inlined as a string, large ones are streamed.
 *
 * @param {ArrayBuffer | ArrayBufferView} buffer - Raw bytes to encode
 * @param {string} prefix - JSON text before the base64 payload
 * @param {string} suffix - JSON text after the base64 payload
 * @returns {{ body: string | ReadableStream<Uint8Array<ArrayBuffer>>, length: number }}
 */
export function base64RequestBody(buffer, prefix, suffix) {
  const bytes = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : new Uint8Array(buffer);
  const start = utf8.encode(prefix), end = utf8.encode(suffix);
  const length = start.byteLength + Math.ceil(bytes.length / 3) * 4 + end.byteLength;
  if (bytes.length <= BASE64_BLOCK) return { body: prefix + base64(bytes) + suffix, length };
  function* chunks() {
    yield start;
    for (let offset = 0; offset < bytes.length; offset += BASE64_BLOCK) {
      yield utf8.encode(base64(bytes.subarray(offset, offset + BASE64_BLOCK)));
    }
    yield end;
  }
  return { body: sizedByteStream(chunks(), length), length };
}
