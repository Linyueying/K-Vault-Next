// @ts-check
// K-Vault owns HTTP and authorization. The opaque player receives only bytes.
const BLOCK = 512 * 1024;
const VENDOR = "/assets/vendor/movi-0.4.0/";

/**
 * Validate the actual range, not the size supplied by the preview URL or a HEAD.
 * Only accept a 200 when it is a complete small file. Bound decompressed bytes too.
 * @param {Response} response
 * @param {number} start
 * @param {number} limit
 * @param {number} expectedSize
 * @returns {Promise<{bytes:Uint8Array, size:number}>}
 */
export async function readMediaBlock(response, start, limit, expectedSize) {
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") || "");
  const length = response.headers.get("Content-Length");
  const size = response.status === 206 ? Number(range?.[3]) : Number(length);
  const end = Math.min(size, start + limit);
  const valid = response.status === 206
    ? range && Number(range[1]) === start && Number(range[2]) === end - 1
    : response.status === 200 && !range && start === 0 && size <= limit;
  if (!valid || !response.body || !Number.isSafeInteger(size) || size <= start ||
      (expectedSize && size !== expectedSize) || (length !== null && Number(length) !== end - start) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > BLOCK || !Number.isSafeInteger(start) || start < 0) {
    response.body?.cancel().catch(() => {});
    throw new Error("存储端未返回所需的视频片段。");
  }
  const bytes = new Uint8Array(end - start);
  const reader = response.body.getReader();
  let written = 0;
  try {
    while (written < bytes.length) {
      const { done, value } = await reader.read();
      if (done || value.byteLength > bytes.length - written) throw new Error("媒体片段长度不符。");
      bytes.set(value, written);
      written += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { bytes, size };
}

/**
 * Start a single isolated stream. No user URL, filename or access token enters the frame.
 * @param {{frame:HTMLElement, audio:boolean, autoplay:boolean,
 *   fetchRange:(start:number,end:number,signal:AbortSignal)=>Promise<Response>,
 *   fail:()=>void, close:()=>void}} options
 * @returns {()=>void} Revoke the private port and cancel outstanding reads.
 */
export function mountMedia({ frame, audio, autoplay, fetchRange, fail, close }) {
  const controller = new AbortController();
  const { signal } = controller;
  const { port1, port2 } = new MessageChannel();
  const player = document.createElement("iframe");
  player.className = "preview-video";
  player.style.border = "0";
  player.title = audio ? "音频兼容播放" : "视频兼容播放";
  player.sandbox.add("allow-scripts");
  player.allow = "autoplay; fullscreen";
  player.referrerPolicy = "no-referrer";
  const info = document.createElement("div");
  info.className = "ql-tracks";
  const row = document.createElement("div");
  row.className = "ql-track-info";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  status.textContent = "正在准备兼容播放…";
  const license = document.createElement("a");
  license.href = VENDOR + "SOURCE.md";
  license.target = "_blank";
  license.rel = "noopener noreferrer";
  license.textContent = "Movi · FFmpeg 许可与源码";
  row.append(status, license);
  info.append(row);
  frame.classList.add("ql-track-player");
  frame.replaceChildren(player, info);
  const active = () => !signal.aborted && player.isConnected;
  const failed = () => { if (active()) fail(); };
  const deadline = window.setTimeout(failed, 30000);
  /** @type {Uint8Array} */
  let block = new Uint8Array(0);
  let base = 0, size = 0, inFlight = 0, probeBytes = 0;
  let playing = false;

  /** @param {number} start @param {number} length */
  async function read(start, length) {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 ||
        length > BLOCK || (size && start > size)) throw new Error("媒体读取超出范围。");
    if (size && start === size) return new ArrayBuffer(0);
    const end = size ? Math.min(size, start + length) : start + length;
    if (start < base || end > base + block.length) {
      if (!playing && (probeBytes += length) > 16 * 1024 * 1024) throw new Error("媒体索引过大。");
      const timer = window.setTimeout(failed, 20000);
      try {
        const response = await fetchRange(start, end - 1, signal);
        const next = await readMediaBlock(response, start, length, size);
        if (!active()) throw new DOMException("已关闭", "AbortError");
        size = next.size;
        base = start;
        block = next.bytes;
      } finally {
        window.clearTimeout(timer);
      }
    }
    return block.slice(start - base, end - base).buffer;
  }

  port1.onmessage = async ({ data }) => {
    if (!active()) return;
    if (data?.type === "close") return close();
    if (data?.type === "ready") {
      window.clearTimeout(deadline);
      status.textContent = "兼容播放 · 本机解码";
      return;
    }
    if (data?.type === "playing") { playing = true; return; }
    if (data?.type !== "read" || !Number.isSafeInteger(data.id) || inFlight >= 2) return failed();
    inFlight++;
    try {
      const buffer = await read(data.offset, data.length);
      if (active()) port1.postMessage({ id: data.id, buffer }, [buffer]);
    } catch { failed(); }
    finally { inFlight--; }
  };

  // Authorize and verify the first range before loading either player asset.
  read(0, BLOCK).then(() => {
    if (!active()) return;
    const origin = location.origin;
    const boot = origin + "/assets/js/preview-media-frame.js";
    const vendor = origin + VENDOR;
    player.onload = () => {
      const target = player.contentWindow;
      if (!active() || !target) return;
      // An opaque sandbox has no addressable origin. Send no file information
      // beyond size, and use a fresh, single-use channel per mounted viewer.
      player.onload = failed;
      target.postMessage({ size, autoplay, audio }, "*", [port2]);
    };
    player.srcdoc = `<!doctype html><html lang="zh-CN"><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src ${boot} ${vendor}element.slim.js 'wasm-unsafe-eval'; connect-src ${vendor}movi.wasm; style-src 'unsafe-inline'; media-src blob:; img-src data: blob:; font-src data:">
      <meta name="referrer" content="no-referrer">
      <style>html,body,movi-player{display:block;margin:0;width:100%;height:100%;background:#070b12}</style>
      <script defer src="${boot}"></script></head><body></body></html>`;
  }).catch(failed);
  return () => {
    controller.abort();
    window.clearTimeout(deadline);
    port1.close();
    port2.close();
    player.onload = null;
    player.remove();
    block = new Uint8Array(0);
  };
}
