// @ts-check
// Shared wire contract; UI, authorization, transport scheduling and file ownership stay in the caller.
(() => {
  'use strict';
  if (Object.prototype.hasOwnProperty.call(window, 'KVaultAirdropWire')) return;
  /** @param {'status' | 'upload' | 'download'} action @param {string} code @param {string} token */
  function room(action, code, token) {
    return '/api/airdrop/' + action + '?code=' + encodeURIComponent(code) + '&token=' + encodeURIComponent(token);
  }
  /**
   * The auth API advertises relay descriptors; keep transport keys distinct
   * from display metadata. Older capability payloads may contain plain keys.
   * @param {unknown} value
   * @returns {{key:string, label:string, maxBytes:number}[]}
   */
  function nodes(value) {
    if (!Array.isArray(value)) return [];
    const labels = Object.freeze({ r2: 'R2', telegram: 'Telegram' });
    const result = [];
    for (const item of value) {
      const key = typeof item === 'string' ? item : item?.key;
      if ((key !== 'r2' && key !== 'telegram') || result.some(node => node.key === key)) continue;
      result.push({ key, label: typeof item?.label === 'string' && item.label ? item.label : labels[key],
        maxBytes: Number.isSafeInteger(item?.maxBytes) && item.maxBytes > 0 ? item.maxBytes : 0 });
    }
    return result;
  }

  const receiptHeader = 'X-KVault-Download-Receipt';
  const missingConfirmation = '服务端未确认接收完成。已下载的文件可在浏览器下载记录中查看。';
  /** @param {RequestInit} [options] @returns {RequestInit} */
  function request(options = {}) { return { ...options, credentials: 'same-origin' }; }
  /** @param {object} body @returns {RequestInit} */
  function jsonPost(body) {
    return request({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  /** @param {Response|{ok:boolean}} response @param {any} data */
  function confirmed(response, data) { return response.ok && data?.ok === true; }

  /**
   * A partial retry can reuse the proof already issued for THIS file. The simple
   * non-Range receiver has no previous proof to pass.
   * @param {Response} response @param {string} [previous]
   */
  function requireReceipt(response, previous = '') {
    const receipt = response.headers.get(receiptHeader) || previous;
    if (!receipt) throw new Error('未收到下载回执，请重新开始投送。');
    return receipt;
  }

  /**
   * Only the two authenticated, idempotent confirmation mutations reuse this
   * retry policy. File uploads never pass through it. A new room/cancel stops
   * this owner before another attempt or before accepting a stale response.
   * @param {string} url @param {RequestInit} options @param {()=>boolean} active
   * @returns {Promise<boolean>}
   */
  async function confirmDelivery(url, options, active) {
    let message = missingConfirmation;
    for (let attempt = 0; attempt < 5 && active(); attempt += 1) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 800));
      if (!active()) return false;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timeout = controller ? setTimeout(() => controller.abort(), 8000) : null;
      try {
        const response = await fetch(url, request({ ...options, method: 'POST', signal: controller?.signal }));
        const data = await response.json().catch(() => null);
        if (!active()) return false;
        if (confirmed(response, data)) return true;
        if (typeof data?.error === 'string' && data.error) message = data.error;
        if (controller?.signal.aborted) continue; // Body/transport timeout is still transient.
        if (response.status < 500 && response.status !== 429) break;
      } catch (_) {
        // A dropped confirmation response is not proof of failure or success.
      } finally {
        if (timeout !== null) clearTimeout(timeout);
      }
    }
    if (active()) throw new Error(message);
    return false;
  }

  const wire = Object.freeze({
    request, jsonPost, confirmed, nodes, requireReceipt,
    /** @param {string} url @param {string} receipt @param {()=>boolean} active */
    acknowledge(url, receipt, active) {
      if (!receipt) throw new Error('未收到下载回执，请重新开始投送。');
      return confirmDelivery(url, { headers: { [receiptHeader]: receipt } }, active);
    },
    /** @param {string} url @param {string} code @param {string} token @param {()=>boolean} active */
    complete(url, code, token, active) {
      return confirmDelivery(url, jsonPost({ code, token }), active);
    },
    /** @param {string} code @param {string} token */
    status: (code, token) => room('status', code, token),
    /** @param {string} code @param {string} token @param {string} node @param {boolean} final */
    upload: (code, token, node, final) => room('upload', code, token) + '&node=' + encodeURIComponent(node) + '&final=' + (final ? '1' : '0'),
    /** @param {string} code @param {string} token @param {number} idx */
    download: (code, token, idx) => room('download', code, token) + '&idx=' + idx,
  });
  Object.defineProperty(window, 'KVaultAirdropWire', { value: wire });
})();
