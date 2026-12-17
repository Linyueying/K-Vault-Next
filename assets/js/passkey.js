// @ts-check
(function () {
  "use strict";

  const endpoint = "/api/auth/passkey";
  const header = "X-KVault-Step-Up";

  /**
   * SimpleWebAuthnBrowser vendor 库（window.SimpleWebAuthnBrowser，未注解，按实际调用面）。
   * @typedef {{
   *   browserSupportsWebAuthn: () => boolean,
   *   startAuthentication: (options: {optionsJSON: any}) => Promise<any>,
   *   startRegistration: (options: {optionsJSON: any}) => Promise<any>,
   *   WebAuthnAbortService?: {cancelCeremony: () => void}
   * }} SimpleWebAuthnBrowserApi
   */

  /**
   * app-core.js 提供的 KVault.fetchJSON（login.html / vault.html / admin.html
   * 均先加载 app-core.js 再加载本文件，见各页 <script> 顺序）。
   * @typedef {{
   *   fetchJSON: (url: RequestInfo | URL, options?: {method?: string, headers?: Record<string, string>, body?: unknown, onUnauthorized?: boolean, signal?: AbortSignal, redirect?: RequestRedirect}) => Promise<any>
   * }} KVaultApi
   */

  const browser = /** @type {SimpleWebAuthnBrowserApi|undefined} */ (/** @type {any} */ (window).SimpleWebAuthnBrowser);
  // app-core.js 已先行加载并安装 window.KVault（见上）。
  const KVault = /** @type {KVaultApi} */ (/** @type {any} */ (window).KVault);
  let activeDialog = null;

  /**
   * 当前浏览器是否支持 WebAuthn（安全上下文 + vendor 库检测）。
   * @returns {boolean}
   */
  function supported() {
    return window.isSecureContext && Boolean(browser?.browserSupportsWebAuthn());
  }

  /**
   * 调 /api/auth/passkey 的 POST 封装（带凭据、统一错误语义，见 KVault.fetchJSON）。
   * @param {string} action - 后端动作名
   * @param {Record<string, unknown>} [data] - 请求体字段
   * @param {string} [grant] - 二次认证授权（step-up 通过后下发）
   * @returns {Promise<any>}
   */
  async function post(action, data, grant) {
    // Bound only the network request. The authenticator has its own timeout.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const result = await KVault.fetchJSON(endpoint, {
        method: "POST", redirect: "error", signal: controller.signal,
        body: { action, ...data },
        headers: grant ? { [header]: grant } : {},
      });
      if (result?.success !== true) throw new Error("无法确认验证结果。");
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw new Error("验证请求超时，请检查网络。");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Passkey 登录（取 challenge → 浏览器断言 → 校验）。
   * @param {{remember?: boolean}} [options]
   * @returns {Promise<void>}
   */
  async function login({ remember = true } = {}) {
    const { options: optionsJSON } = await post("login-options");
    const response = await browser.startAuthentication({ optionsJSON });
    await post("login-verify", { response, remember: remember !== false });
  }

  /**
   * 注册新 Passkey（先过二次认证，再取 challenge → 创建凭据 → 校验）。
   * @param {string} label - 凭据备注名
   * @returns {Promise<void>}
   */
  async function register(label) {
    const grant = await stepUp("passkey:add");
    const { options: optionsJSON, transaction } = await post("register-options", {}, grant);
    const response = await browser.startRegistration({ optionsJSON });
    await post("register-verify", { transaction, response, label });
  }

  /**
   * 撤销指定 Passkey（先过二次认证）。
   * @param {string} id - 凭据 id
   * @returns {Promise<any>}
   */
  async function revoke(id) {
    const grant = await stepUp("passkey:revoke:" + id);
    return post("revoke", { id }, grant);
  }

  /**
   * 弹二次认证框（Passkey 或站点登录密码），通过后返回授权 grant。
   * 同一时间只允许一个二次认证框；取消时以 AbortError 拒绝。
   * @param {string} target - 二次认证目标（如 "passkey:add"）
   * @returns {Promise<any>} 授权 grant
   */
  function stepUp(target) {
    if (activeDialog) return Promise.reject(new Error("请先完成当前的二次认证。"));
    const dialog = document.createElement("dialog");
    dialog.className = "liquid-card kv-step-up";
    dialog.setAttribute("aria-labelledby", "kv-step-up-title");
    dialog.innerHTML =
      '<form class="field-stack">' +
      '<h2 id="kv-step-up-title">二次认证</h2>' +
      '<button class="btn btn--primary" type="button" data-passkey>使用 Passkey</button>' +
      '<label class="field"><span>站点登录密码</span><input class="input" type="password" autocomplete="current-password" maxlength="512"></label>' +
      '<p role="status" data-status></p>' +
      '<div class="kv-step-up-actions"><button class="btn" type="button" data-cancel>取消</button>' +
      '<button class="btn" type="submit" data-password>验证密码</button></div></form>';
    const form = dialog.querySelector("form");
    // [data-*] 选择器返回 Element；三处均为 <button>，按实际标签转换。
    const passkey = /** @type {HTMLButtonElement} */ (dialog.querySelector("[data-passkey]"));
    const submit = /** @type {HTMLButtonElement} */ (dialog.querySelector("[data-password]"));
    const cancel = /** @type {HTMLButtonElement} */ (dialog.querySelector("[data-cancel]"));
    const password = dialog.querySelector("input");
    const status = dialog.querySelector("[data-status]");
    passkey.hidden = !supported();
    document.body.append(dialog);
    activeDialog = dialog;

    return new Promise((resolve, reject) => {
      let grant = null;
      dialog.addEventListener("close", () => {
        activeDialog = null;
        browser?.WebAuthnAbortService?.cancelCeremony();
        password.value = "";
        dialog.remove();
        if (grant) resolve(grant);
        else reject(new DOMException("已取消二次认证。", "AbortError"));
      }, { once: true });
      cancel.onclick = () => dialog.close();
      async function confirm(verify) {
        if (submit.disabled) return;
        submit.disabled = passkey.disabled = true;
        status.textContent = "";
        try {
          const result = await verify();
          if (!dialog.open) return;
          grant = result.grant;
          dialog.close();
        } catch (error) {
          if (dialog.open) {
            const delay = Number(error.data?.error?.retryAfterMs);
            status.textContent = delay > 0
              ? `操作过于频繁，请在 ${Math.ceil(delay / 1000)} 秒后重试。`
              : error.message || "二次认证失败。";
          }
        } finally {
          submit.disabled = passkey.disabled = false;
        }
      }
      passkey.onclick = () => confirm(async () => {
        const { options: optionsJSON, transaction } = await post("step-options", { target });
        if (!dialog.open) throw new DOMException("已取消", "AbortError");
        const response = await browser.startAuthentication({ optionsJSON });
        if (!dialog.open) throw new DOMException("已取消", "AbortError");
        return post("step-verify", { target, transaction, response });
      });
      form.onsubmit = event => {
        event.preventDefault();
        if (!password.value) { password.focus(); return; }
        confirm(() => post("step-password", { target, password: password.value }));
        password.value = "";
      };
      dialog.showModal();
    });
  }

  /**
   * 对外暴露的 Passkey 门面（login.html / vault.html / admin.html 使用）。
   * @typedef {{
   *   supported: () => boolean,
   *   login: (options?: {remember?: boolean}) => Promise<void>,
   *   register: (label: string) => Promise<void>,
   *   revoke: (id: string) => Promise<any>,
   *   stepUp: (target: string) => Promise<any>,
   *   header: string,
   *   cancelStepUp: () => void,
   *   list: () => Promise<any>
   * }} KVaultPasskeyApi
   */
  (/** @type {Window & {KVaultPasskey?: KVaultPasskeyApi}} */ (window)).KVaultPasskey = {
    supported, login, register, revoke, stepUp, header,
    cancelStepUp: () => activeDialog?.close(),
    list: () => KVault.fetchJSON(endpoint),
  };
})();
