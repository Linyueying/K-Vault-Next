(function (global) {
  "use strict";

  const INITIAL_BYTES = 128 * 1024;
  const EXPANDED_BYTES = 512 * 1024;

  async function readTextPrefix(response, limit) {
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get("Content-Range") || "");
    if (response.status === 206 && range && Number(range[1]) !== 0) {
      await response.body?.cancel().catch(() => {});
      throw new Error("文件存储返回了意外的读取范围。");
    }
    const total = range && range[3] !== "*" ? Number(range[3]) : null;
    const reader = response.body?.getReader();
    if (!reader) return { text: "", truncated: false, total };

    const decoder = new TextDecoder();
    const parts = [];
    let consumed = 0;
    let finished = false;
    let extra = false;

    try {
      while (consumed < limit) {
        const { value, done } = await reader.read();
        if (done) { finished = true; break; }
        const remaining = limit - consumed;
        const bytes = value.subarray(0, remaining);
        parts.push(decoder.decode(bytes, { stream: true }));
        consumed += bytes.byteLength;
        extra = value.byteLength > bytes.byteLength;
      }
    } finally {
      if (!finished) reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    // A known response length can distinguish an exact fit without an extra read.
    const length = response.headers.get("Content-Length");
    const encoded = response.headers.get("Content-Encoding");
    const completeLength = response.status === 200 && !encoded && length !== null ? Number(length) : null;
    const knownSize = total ?? completeLength;
    const truncated = extra || (knownSize !== null ? knownSize > consumed : !finished || response.status === 206);
    if (!truncated) parts.push(decoder.decode());
    return { text: parts.join(""), truncated, total: knownSize };
  }

  global.KVaultPreviewRead = { INITIAL_BYTES, EXPANDED_BYTES, readTextPrefix };
})(globalThis);
