// @ts-check
// Fixed, list-only libarchive invocation in a disposable Worker. Never use names
// from the archive as arguments or paths. No extraction or uploaded-code execution.
(() => {
  "use strict";
  /** @type {any} Dedicated classic Worker scope, including the pinned Emscripten factory. */
  const scope = globalThis;
  scope.importScripts("../vendor/preview-archive/bsdtar-core.js");
  // From this point the worker can use only the supplied bytes and in-memory FS.
  for (const key of ["fetch", "XMLHttpRequest", "importScripts", "WebSocket", "EventSource", "Worker", "WebTransport"]) {
    Object.defineProperty(scope, key, { value: undefined, writable: false, configurable: false });
  }
  scope.onmessage = async (/** @type {MessageEvent} */ event) => {
    try {
      const { archive, wasm } = event.data;
      if (!(archive instanceof ArrayBuffer) || archive.byteLength > 32 * 1024 * 1024 ||
          !(wasm instanceof ArrayBuffer) || wasm.byteLength > 1024 * 1024) throw new Error();
      /** @type {string[]} */
      const names = [];
      let remaining = 512 * 1024;
      const core = await scope.createLibarchiveCore({
        wasmBinary: new Uint8Array(wasm),
        print(/** @type {string} */ name) {
          if (!name || name.length > 4096 || names.length >= 8192 || (remaining -= name.length) < 0) throw new Error();
          names.push(name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "�"));
        },
        printErr() { throw new Error(); },
        stdin() { return null; },
      });
      core.FS.writeFile("/input", new Uint8Array(archive));
      const status = core.callMain(["-tf", "/input"]);
      if (status || !names.length) throw new Error();
      scope.postMessage(names);
    } catch {
      scope.postMessage(null);
    }
  };
})();
