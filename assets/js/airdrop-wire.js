// @ts-check
// Same-origin URL construction shared by the homepage and upload workbench.
(() => {
  'use strict';
  if (Object.prototype.hasOwnProperty.call(window, 'KVaultAirdropWire')) return;
  /** @param {'status' | 'upload' | 'download'} action @param {string} code @param {string} token */
  function room(action, code, token) {
    return '/api/airdrop/' + action + '?code=' + encodeURIComponent(code) + '&token=' + encodeURIComponent(token);
  }
  const wire = Object.freeze({
    /** @param {string} code @param {string} token */
    status: (code, token) => room('status', code, token),
    /** @param {string} code @param {string} token @param {string} node @param {boolean} final */
    upload: (code, token, node, final) => room('upload', code, token) + '&node=' + encodeURIComponent(node) + '&final=' + (final ? '1' : '0'),
    /** @param {string} code @param {string} token @param {number} idx */
    download: (code, token, idx) => room('download', code, token) + '&idx=' + idx,
  });
  Object.defineProperty(window, 'KVaultAirdropWire', { value: wire });
})();
