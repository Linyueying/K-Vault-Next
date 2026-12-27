// @ts-check
// Dedicated worker for one temporary OPFS file. It owns the exclusive handle
// until close/abort and never receives a source URL, credentials or a file name.
(() => {
  "use strict";
  if (typeof document !== "undefined") return;

  /** @typedef {{write(bytes: Uint8Array, options: {at: number}): number, getSize(): number, truncate(size: number): void, flush(): void, close(): void}} SyncFile */
  /** @typedef {{id: number, type: string, handle?: {createSyncAccessHandle(): Promise<SyncFile>}, bytes?: Uint8Array<ArrayBuffer>, position?: number, size?: number}} SpoolRequest */
  /** @typedef {{onmessage: (event: MessageEvent<SpoolRequest>) => void, postMessage(message: object, transfer?: Transferable[]): void}} SpoolWorker */
  // The project uses DOM types. This script runs in a DedicatedWorkerGlobalScope.
  const scope = /** @type {SpoolWorker} */ (/** @type {unknown} */ (globalThis));
  /** @type {SyncFile | undefined} */
  let file;

  /** Close the handle before acknowledging completion or failure. */
  function release() {
    const current = file;
    file = undefined;
    current?.close();
  }

  scope.onmessage = async ({ data }) => {
    const { id, type, handle, bytes, position, size } = data;
    try {
      if (type === "open" && !file) {
        file = await handle.createSyncAccessHandle();
      } else if (type === "write" && file) {
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 1024 * 1024 ||
            !Number.isSafeInteger(position) || position < 0) throw new Error();
        for (let written = 0; written < bytes.length;) {
          const n = file.write(bytes.subarray(written), { at: position + written });
          if (!Number.isSafeInteger(n) || n < 1 || n > bytes.length - written) throw new Error();
          written += n;
        }
        scope.postMessage({ id, type, ok: true, buffer: bytes.buffer }, [bytes.buffer]);
        return;
      } else if (type === "truncate" && file) {
        if (!Number.isSafeInteger(size) || size < 0 || file.getSize() < size) throw new Error();
        file.truncate(size);
        if (file.getSize() !== size) throw new Error();
      } else if (type === "close" && file) {
        file.flush();
        release();
      } else if (type === "abort") {
        release();
      } else {
        throw new Error();
      }
      scope.postMessage({ id, type, ok: true });
    } catch (error) {
      try { release(); } catch { /* Worker termination also releases the handle. */ }
      scope.postMessage({ id, type, ok: false, quota: error?.name === "QuotaExceededError" });
    }
  };
})();
