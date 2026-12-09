// Pull, rather than enqueueing the entire object. Workers uses the resulting
// native length for R2/fetch, including when the upstream had no Content-Length.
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
  return typeof FixedLengthStream === 'function'
    ? body.pipeThrough(new FixedLengthStream(length))
    : body;
}

// A complete triplet per intermediate block means only the last block pads.
const BASE64_BLOCK = 3 * 8192;
const utf8 = new TextEncoder();
function base64(bytes) {
  return typeof bytes.toBase64 === 'function'
    ? bytes.toBase64() : btoa(String.fromCharCode(...bytes));
}

// prefix/suffix are escaped by the caller; base64 itself needs no JSON escaping.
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
