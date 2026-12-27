// @ts-check
/**
 * One file, one short-lived worker. No original URL, authentication or DOM is
 * exposed to the image libraries. Only decoded PNG bytes return to the viewer.
 * @param {ArrayBuffer} bytes
 * @param {boolean} tiff
 * @param {AbortSignal} signal
 * @returns {Promise<Blob>}
 */
export function decodePhoto(bytes, tiff, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./preview-photo-worker.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const finish = (/** @type {Blob | null} */ result) => {
      worker.terminate();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (result instanceof Blob && result.type === "image/png") resolve(result);
      else reject(new Error("此图片编码、尺寸或处理时间超出本地预览范围，请下载原图查看。"));
    };
    const abort = () => finish(null);
    const timer = window.setTimeout(abort, 15000);
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = worker.onmessageerror = abort;
    worker.onmessage = event => finish(event.data);
    worker.postMessage({ bytes, tiff }, [bytes]);
  });
}
