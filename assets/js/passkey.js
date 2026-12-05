(function () {
  "use strict";

  const endpoint = "/api/auth/passkey";
  const header = "X-KVault-Step-Up";
  const browser = window.SimpleWebAuthnBrowser;
  let activeDialog = null;

  function supported() {
    return window.isSecureContext && Boolean(browser?.browserSupportsWebAuthn());
  }

  function post(action, data, grant) {
    return KVault.fetchJSON(endpoint, {
      method: "POST",
      body: { action, ...data },
      headers: grant ? { [header]: grant } : {},
    });
  }

  async function login({ remember = true } = {}) {
    const { options: optionsJSON } = await post("login-options");
    const response = await browser.startAuthentication({ optionsJSON });
    await post("login-verify", { response, remember: remember !== false });
  }

  async function register(label) {
    const grant = await stepUp("passkey:add");
    const { options: optionsJSON, transaction } = await post("register-options", {}, grant);
    const response = await browser.startRegistration({ optionsJSON });
    await post("register-verify", { transaction, response, label });
  }

  async function revoke(id) {
    const grant = await stepUp("passkey:revoke:" + id);
    return post("revoke", { id }, grant);
  }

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
    const passkey = dialog.querySelector("[data-passkey]");
    const submit = dialog.querySelector("[data-password]");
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
      dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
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
          if (dialog.open) status.textContent = error.message || "二次认证失败。";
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

  window.KVaultPasskey = {
    supported, login, register, revoke, stepUp, header,
    cancelStepUp: () => activeDialog?.close(),
    list: () => KVault.fetchJSON(endpoint),
  };
})();
