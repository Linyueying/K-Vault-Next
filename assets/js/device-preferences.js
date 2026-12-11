// @ts-check
/** Browser-local, non-secret upload defaults. Never read or write site settings here. */
(function () {
  /** @typedef {'storageMode'|'parallelUpload'|'overflowFallback'|'liveEngine'} Key */
  const nodes = ['telegram','r2','s3','discord','huggingface','github'];
  /** @param {Key} key @returns {string|null} The original localStorage encoding. */
  function get(key) { try { return localStorage.getItem(key); } catch { return null; } }
  /** @param {Key} key @param {string|null} value @returns {boolean} Whether the preference could be saved. */
  function set(key, value) {
    if (value !== null && !(key === 'storageMode' ? nodes.includes(value) : ['0','1'].includes(value))) return false;
    try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); }
    catch { return false; }
    if (typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('kvault:device-preference', {detail:{key, value}}));
    return true;
  }
  /** Apply explicit low-motion mode without overriding OS reduced motion. @param {boolean} on @returns {void} */
  function applyMotion(on) {
    if (on) document.documentElement.removeAttribute('data-perf');
    else document.documentElement.setAttribute('data-perf','low');
  }
  /** @type {Window & {KVaultDevicePrefs?: {get:typeof get,set:typeof set,applyMotion:typeof applyMotion,nodes:readonly string[]}}} */
  const host = window;
  host.KVaultDevicePrefs = {get, set, applyMotion, nodes:Object.freeze(nodes)};
  if (typeof document !== 'undefined' && document.documentElement) applyMotion(get('liveEngine') !== '0');
  host.addEventListener?.('storage', event => {
    if (event.key === 'liveEngine' || event.key === null) applyMotion(get('liveEngine') !== '0');
  });
})();
