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

  /** @param {{status:number,ok:boolean,data:unknown,retryAfter:string|null}} attempt */
  function confirmedTelegramCooldown(attempt) {
    const { status, ok, data, retryAfter } = attempt;
    if (status !== 429 || ok || !data || typeof data !== 'object' ||
        !('code' in data) || data.code !== 'TG_RATE_LIMITED' ||
        !('retryable' in data) || data.retryable !== true ||
        ('ok' in data && data.ok === true) || !('retryAfter' in data) ||
        !/^\d+$/.test(retryAfter || '')) return 0;
    const seconds = Number(retryAfter);
    return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 3600 && data.retryAfter === seconds ? seconds : 0;
  }

  /**
   * Only a confirmed and explicitly rejected Telegram send can be retried.
   * The caller owns the same pending file; no network/unknown response is
   * caught here. A room change/cancel/expiry always wins before another send.
   * @template T
   * @param {()=>Promise<{status:number,ok:boolean,data:T,retryAfter:string|null}>} send
   * @param {{telegram:boolean,active:()=>boolean,expiresAt:()=>number,onWaiting:(seconds:number)=>void}} options
   * @returns {Promise<{status:number,ok:boolean,data:T,retryAfter:string|null}|null>}
   */
  async function sendPendingFile(send, { telegram, active, expiresAt, onWaiting }) {
    const stopped = '当前文件未被中转节点接收，自动重试已停止。若需重发，请新建房间并选择完整文件组。原房间将按原有效期结束。';
    const canWait = wake => {
      const until = expiresAt();
      return Number.isSafeInteger(until) && until > wake;
    };
    for (let retries = 0; active(); retries++) {
      if (retries && !canWait(Date.now())) throw new Error('房间已过期。' + stopped);
      const attempt = await send();
      if (!active()) return null;
      const seconds = telegram ? confirmedTelegramCooldown(attempt) : 0;
      if (!seconds) return attempt;
      if (retries >= 2) throw new Error('Telegram 频道仍在冷却。' + stopped);
      const wake = Date.now() + seconds * 1000;
      if (!canWait(wake)) throw new Error('频道冷却超过房间剩余时间。' + stopped);
      let shown = 0;
      while (active() && Date.now() < wake) {
        if (!canWait(wake)) throw new Error('频道冷却超过房间剩余时间。' + stopped);
        const remaining = Math.ceil((wake - Date.now()) / 1000);
        if (remaining !== shown) { shown = remaining; onWaiting(remaining); }
        // Limit stale waiting after a cancel without adding room-specific
        // listeners. Even a throttled timer rechecks ownership and expiry.
        await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(0, wake - Date.now()))));
      }
      if (!active()) return null;
      if (!canWait(Date.now())) throw new Error('房间已过期。' + stopped);
      onWaiting(0);
    }
    return null;
  }

  const wire = Object.freeze({
    request, jsonPost, confirmed, nodes, requireReceipt, sendPendingFile,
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
