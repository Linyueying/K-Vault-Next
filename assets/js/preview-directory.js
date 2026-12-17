// @ts-check
/**
 * List names from a bounded archive, never upload bytes or extract its contents.
 * @param {ArrayBuffer} archive
 * @param {AbortSignal} signal
 * @returns {Promise<string[]>}
 */
export async function listDirectory(archive, signal) {
  signal.throwIfAborted();
  const response = await fetch("/assets/vendor/preview-archive/bsdtar-core.wasm", {
    mode: "same-origin", credentials: "omit", redirect: "error", signal,
    integrity: "sha256-mdBhKKGUZUriG9h3YsY0uzbvmas3+oTgq7u2NaVaiZw=",
  });
  if (!response.ok) throw new Error("目录组件不可用。");
  const wasm = await response.arrayBuffer();
  signal.throwIfAborted();
  const worker = new Worker(new URL("./preview-directory-worker.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const finish = (/** @type {string[] | null} */ names) => {
      worker.terminate();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (Array.isArray(names) && names.length <= 8192 && names.every(name => typeof name === "string")) resolve(names);
      else reject(new Error("目录格式不受支持或超出读取预算。"));
    };
    const abort = () => finish(null);
    const timer = window.setTimeout(abort, 8000);
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = worker.onmessageerror = abort;
    worker.onmessage = event => finish(event.data);
    worker.postMessage({ archive, wasm }, [archive, wasm]);
  });
}
