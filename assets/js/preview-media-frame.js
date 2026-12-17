// @ts-check
// Runs exclusively inside the opaque media sandbox. It has no file URL and
// cannot access parent storage; only the parent may authorize byte ranges.
(() => {
  "use strict";
  if (parent === window || !(document.currentScript instanceof HTMLScriptElement)) return;
  const origin = new URL(document.currentScript.src).origin;
  const bundle = origin + "/assets/vendor/movi-0.4.0/element.slim.js";

  /** @param {MessageEvent} event */
  async function start(event) {
    if (event.source !== parent || event.origin !== origin || event.ports.length !== 1) return;
    window.removeEventListener("message", start);
    const [port] = event.ports;
    const { size, audio, autoplay } = event.data;
    const fail = () => port.postMessage({ type: "failed" });
    try {
      await import(bundle);
      let serial = 0;
      /** @type {Map<number,(buffer:ArrayBuffer)=>void>} */
      const pending = new Map();
      port.onmessage = ({ data }) => {
        pending.get(data.id)?.(data.buffer);
        pending.delete(data.id);
      };
      const player = document.createElement("movi-player");
      player.setAttribute("controls", "");
      player.setAttribute("preload", "metadata");
      player.toggleAttribute("audioonly", audio);
      player.toggleAttribute("autoplay", autoplay);
      player.addEventListener("error", fail);
      player.addEventListener("canplay", () => port.postMessage({ type: "ready" }), { once: true });
      player.addEventListener("play", () => port.postMessage({ type: "playing" }), { once: true });
      window.addEventListener("keydown", e => {
        if (e.key === "Escape" && !e.defaultPrevented && !document.fullscreenElement) port.postMessage({ type: "close" });
      });
      document.body.append(player);
      Object.assign(player, { sourceAdapter: {
        async getSize() { return size; },
        getKey() { return "local-preview"; },
        getPosition() { return 0; },
        /** @param {number} offset */
        seek(offset) { return offset; },
        close() { pending.clear(); },
        /** @param {number} offset @param {number} length @returns {Promise<ArrayBuffer>} */
        read(offset, length) {
          if (offset === size) return Promise.resolve(new ArrayBuffer(0));
          const id = ++serial;
          return new Promise(resolve => {
            pending.set(id, resolve);
            port.postMessage({ type: "read", id, offset, length });
          });
        },
      } });
    } catch { fail(); }
  }
  window.addEventListener("message", start);
})();
