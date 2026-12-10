// @ts-check
(function (global) {
  "use strict";

  const INITIAL_BYTES = 128 * 1024;
  const EXPANDED_BYTES = 512 * 1024;

  /**
   * readTextPrefix 的返回：文件开头的解码文本、是否被截断、已知总字节数
   *（total 为 null 表示响应未给出可信总长）。
   * @typedef {{text: string, truncated: boolean, total: number|null}} TextPrefixResult
   */

  /**
   * 对外暴露的文本预览读取门面（preview-page.js 使用）。
   * @typedef {{
   *   INITIAL_BYTES: number,
   *   EXPANDED_BYTES: number,
   *   readTextPrefix: (response: Response, limit: number) => Promise<TextPrefixResult>
   * }} KVaultPreviewReadApi
   */

  /**
   * 读响应体开头的文本（最多 limit 字节），附带是否截断与已知总长。
   * 只接受从头开始的范围（206 且起始不为 0 时抛错）；读满 limit 即取消
   * 剩余流，避免为预览多下载正文。
   * @param {Response} response - 文件内容响应（完整 200 或 Range 206）
   * @param {number} limit - 最多读取的字节数
   * @returns {Promise<TextPrefixResult>}
   */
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

  (/** @type {typeof globalThis & {KVaultPreviewRead?: KVaultPreviewReadApi}} */ (global)).KVaultPreviewRead = { INITIAL_BYTES, EXPANDED_BYTES, readTextPrefix };
})(globalThis);
