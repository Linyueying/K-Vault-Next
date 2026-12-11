// @ts-check
import { safeStringEqual } from './auth.js';
import { authFailureGuard } from './auth-failure-guard.js';
import { getWebdavServerConfig, normalizeWebdavBackend } from './runtime-config.js';

/**
 * 在进入 WebDAV 存储操作前校验入站 Basic 凭据。
 *
 * 返回值区分四种结果，路由据此给出正确的状态码：
 *   · `{ ok:false, disabled:true }`  → 服务端未启用 → 404
 *   · `{ ok:false, unauthorized:true }` → 凭据缺失/错误 → 401
 *   · `{ ok:false, retryAfterMs }` → 凭据失败额度已满 → 429
 *   · `{ ok:true, ... }`             → 放行
 *
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{ok:boolean, disabled?:boolean, unauthorized?:boolean, retryAfterMs?:number,
 *                    readOnly?:boolean, backend?:string, config?:object}>}
 */
export async function authenticateIncomingWebdav(request, env) {
  const config = await getWebdavServerConfig(env);

  if (!config?.enabled) return { ok: false, disabled: true };
  if (!config.username || !config.password) {
    // 启用但没配账号 → 视为未正确配置，按未启用处理（不暴露半开状态）
    return { ok: false, disabled: true };
  }

  const header = request.headers.get('Authorization') || '';
  const [scheme, encoded] = header.split(' ');
  // The initial uncredentialed DAV challenge is not a failed password check.
  if (String(scheme).toLowerCase() !== 'basic') return { ok: false, unauthorized: true };
  const guard = authFailureGuard(request, env);
  const delay = guard.retryAfterMs();
  if (delay) return { ok: false, unauthorized: true, retryAfterMs: delay };

  /** @returns {Promise<{ok: false, unauthorized: true, retryAfterMs: number}>} */
  async function wrongCredentials() {
    return { ok: false, unauthorized: true, retryAfterMs: await guard.recordFailure() };
  }

  if (!encoded) return wrongCredentials();
  let user = '';
  let pass = '';
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes).normalize();
    const idx = decoded.indexOf(':');
    if (idx === -1) return wrongCredentials();
    user = decoded.slice(0, idx);
    pass = decoded.slice(idx + 1);
  } catch {
    return wrongCredentials();
  }

  // 恒定时间比较；两次都比较，避免短路泄露「用户名是否存在」
  const userOk = safeStringEqual(user, config.username);
  const passOk = safeStringEqual(pass, config.password);
  if (!(userOk && passOk)) return wrongCredentials();

  return {
    ok: true,
    readOnly: config.readOnly === true,
    backend: normalizeWebdavBackend(config.backend),
    config,
  };
}
