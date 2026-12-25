// @ts-check
(function () {
    'use strict';

    const form = /** @type {HTMLFormElement} */ (document.getElementById('loginForm'));
    const username = /** @type {HTMLInputElement} */ (document.getElementById('username'));
    const password = /** @type {HTMLInputElement} */ (document.getElementById('password'));
    const remember = /** @type {HTMLInputElement} */ (document.getElementById('remember'));
    const toggle = document.getElementById('passwordToggleBtn');
    const caps = document.getElementById('capsLock');
    const login = /** @type {HTMLButtonElement} */ (document.getElementById('loginBtn'));
    const passkey = /** @type {HTMLButtonElement} */ (document.getElementById('passkeyLoginBtn'));
    const retry = /** @type {HTMLButtonElement} */ (document.getElementById('retryCheck'));
    const errorBox = document.getElementById('errorMessage');
    const passkeys = /** @type {{supported: () => boolean, login: (options: {remember: boolean}) => Promise<void>}} */ (
      /** @type {any} */ (window).KVaultPasskey
    );
    let busy = '';
    let interacted = false;
    let passwordUntil = 0;
    let passkeyUntil = 0;
    let timer = 0;

    /** @param {string|null} raw @returns {string} */
    function safeRedirectPath(raw) {
      const value = String(raw || '').trim();
      if (!value || /[\\\x00-\x1f\x7f]/.test(value) || /^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(value)) return '/';
      try {
        const url = new URL(value, window.location.origin);
        // Dot segment removal can produce a network-path reference even when
        // the original URL parsed as same-origin.
        const path = url.pathname;
        if (url.origin !== window.location.origin || path.startsWith('//')) return '/';
        if (/\/login(?:\.html)?\/*$/i.test(decodeURIComponent(path))) return '/';
        return path + url.search + url.hash;
      } catch {
        return '/';
      }
    }

    function redirectToTarget() {
      const params = new URLSearchParams(window.location.search);
      window.location.replace(safeRedirectPath(params.get('redirect')));
    }

    function togglePassword() {
      const shown = password.type === 'password';
      password.type = shown ? 'text' : 'password';
      toggle.classList.toggle('is-shown', shown);
      toggle.setAttribute('aria-label', shown ? '隐藏密码' : '显示密码');
    }

    /** @param {string} message @param {boolean} [canRetry] */
    function showError(message, canRetry = false) {
      document.getElementById('errorText').textContent = message;
      errorBox.classList.add('show');
      retry.hidden = !canRetry;
    }

    function showUnconfirmedLogin() {
      showError('暂时无法确认登录结果。请先检查登录状态，再决定是否重新登录。', true);
    }

    function updateButtons() {
      clearTimeout(timer);
      const now = Date.now();
      const seconds = Math.ceil((passwordUntil - now) / 1000);
      const keySeconds = Math.ceil((passkeyUntil - now) / 1000);
      login.disabled = Boolean(busy) || seconds > 0;
      passkey.disabled = Boolean(busy) || keySeconds > 0;
      retry.disabled = Boolean(busy);
      form.setAttribute('aria-busy', String(Boolean(busy)));
      login.textContent = busy === 'password' ? '登录中…' : seconds > 0 ? `密码登录 · ${seconds} 秒后重试` : '登录';
      passkey.textContent = busy === 'passkey' ? '正在验证 Passkey…' : keySeconds > 0 ? `Passkey · ${keySeconds} 秒后重试` : '使用 Passkey 登录';
      retry.textContent = busy === 'check' ? '正在检查…' : '重新检查登录状态';
      if (seconds > 0 || keySeconds > 0) timer = window.setTimeout(updateButtons, 1000);
    }

    /** @param {number} ms @returns {number} */
    function deadline(ms) {
      return Date.now() + (Number.isFinite(ms) && ms > 0 ? Math.min(ms, 900_000) : 1000);
    }

    /** @param {Response} response @param {any} body */
    function responseError(response, body) {
      if (body?.code === 'PREVIEW_AUTH_NOT_CONFIGURED') {
        return '这个预览站点没有配置登录。请打开原来登录的站点，或让管理员检查预览环境配置。';
      }
      if (response.status === 503 || body?.code === 'SESSION_UNAVAILABLE') {
        return '登录会话服务暂不可用。请稍后重试，不需要修改密码。';
      }
      return '';
    }

    /** @param {string} path @param {RequestInit} options */
    async function request(path, options) {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch(path, {
          cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: controller.signal, ...options,
        });
        const data = await response.json().catch(() => null);
        return { response, data };
      } finally {
        clearTimeout(timeout);
      }
    }

    /** @param {boolean} initial */
    async function verifyBrowserSession(initial) {
      try {
        const { response, data } = await request('/api/auth/check', { headers: { 'X-KVault-Session-Only': '1' } });
        if (data?.passkeyAvailable === true && passkeys?.supported()) passkey.hidden = false;
        if (initial && interacted) return;
        if (!response.ok || typeof data?.authenticated !== 'boolean' || typeof data?.authRequired !== 'boolean') {
          showError(responseError(response, data) || '无法确认登录状态，请稍后重试。', true);
        } else if (data.authenticated) {
          redirectToTarget();
        } else if (!initial) {
          showError('此浏览器未建立会话。请确认站点域名，并允许此站点保存 Cookie 后重新登录。');
        }
      } catch {
        if (!initial || !interacted) showError('无法确认登录状态，请检查网络后重试。', true);
      }
    }

    /** @param {'check'|'password'|'passkey'} method */
    async function submit(method) {
      if (busy || (method === 'password' && login.disabled) || (method === 'passkey' && passkey.disabled)) return;
      interacted = true;
      busy = method;
      errorBox.classList.remove('show');
      retry.hidden = method !== 'check';
      updateButtons();
      if (password.type === 'text') togglePassword();
      try {
        if (method === 'password') {
          const name = username.value.trim();
          if (!name) {
            showError('请输入用户名。');
            username.focus();
            return;
          }
          const { response, data } = await request('/api/auth/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: name, password: password.value, remember: remember.checked }),
          });
          if (response.status === 429) {
            passwordUntil = deadline(data?.retryAfterMs || Number(response.headers.get('Retry-After')) * 1000);
            showError('密码登录尝试过于频繁，请等倒计时结束后再试。');
            return;
          }
          // A 2xx response can set the session cookie even if the body is cut short.
          if (response.ok && typeof data?.success !== 'boolean') {
            showUnconfirmedLogin();
            return;
          }
          if (!response.ok || data?.success !== true) {
            showError(responseError(response, data) || data?.message || '登录服务返回异常，请稍后重试。');
            if (response.status === 401) {
              password.focus();
              password.select();
            }
            return;
          }
        } else if (method === 'passkey') {
          await passkeys.login({ remember: remember.checked });
        }
        await verifyBrowserSession(false);
      } catch (error) {
        if (method === 'passkey' && error.status === 429) {
          passkeyUntil = deadline(error.data?.error?.retryAfterMs);
          showError('Passkey 尝试过于频繁，请稍后再试。');
        } else if (method === 'passkey' && ['NotAllowedError', 'AbortError'].includes(error.name)) {
          showError('Passkey 登录已取消或此设备没有可用凭据。你也可以使用密码登录。');
        } else if (method === 'passkey' && error.status) {
          showError(error.message || 'Passkey 登录失败，请重试。');
        } else {
          showUnconfirmedLogin();
        }
      } finally {
        busy = '';
        updateButtons();
      }
    }

    toggle.addEventListener('click', togglePassword);
    password.addEventListener('keydown', e => { caps.hidden = !e.getModifierState('CapsLock'); });
    password.addEventListener('keyup', e => { caps.hidden = !e.getModifierState('CapsLock'); });
    password.addEventListener('blur', () => { caps.hidden = true; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      void submit('password');
    });
    passkey.addEventListener('click', () => void submit('passkey'));
    retry.addEventListener('click', () => void submit('check'));
    void verifyBrowserSession(true);
})();
