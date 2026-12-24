// @ts-check
import { emitOperationalEvent } from './operational-events.js';
/**
 * 认证工具模块
 * 支持 Cookie-based 会话认证和 Basic Auth
 */

import { SESSION_DURATION, verifySession } from './auth-sessions.js';
import { authFailureGuard, hasBasicAuthorization } from './auth-failure-guard.js';

export { createSession, deleteSession, generateSessionToken, resolveSessionPolicy, verifySession } from './auth-sessions.js';

/** @typedef {import('./auth-sessions.js').AuthEnv} AuthEnv */
/** @typedef {{user: string, authenticated: true}} BasicIdentity */
/** @typedef {{authenticated: true, reason: 'no-auth-required', user?: never, sessionId?: never, retryAfterMs?: never}} PublicAuthentication */
/** @typedef {BasicIdentity & {reason: 'basic-auth', sessionId?: never, retryAfterMs?: never}} BasicAuthentication */
/**
 * KV-backed sessions intentionally leave the D1-only identifiers absent.
 * @typedef {{
 *   authenticated: true, reason: 'session', user: string,
 *   sessionId: string|undefined, credentialTag: string|undefined,
 *   method: string|undefined, passkeyId: string|null|undefined,
 *   createdAt: number, viewerTag?: string, retryAfterMs?: never
 * }} SessionAuthentication
 */
/** @typedef {{authenticated: false, reason?: 'session-invalid'|'session-unavailable', retryAfterMs?: number, user?: never, sessionId?: never}} RejectedAuthentication */
/** @typedef {PublicAuthentication|BasicAuthentication|SessionAuthentication|RejectedAuthentication} AuthenticationResult */
/** @typedef {{readOnlySession?: boolean, guardBasic?: boolean, recoveryBasic?: boolean}} AuthenticationOptions */
/** @typedef {{env: AuthEnv, readOnlySession: boolean, guardBasic: boolean, recoveryBasic: boolean, result: Promise<AuthenticationResult>}} AuthenticationCacheEntry */

const SESSION_COOKIE_NAME = 'k_vault_session';
const LEGACY_SESSION_COOKIE_NAME = 'katelya_session';
/** @type {WeakMap<Request, AuthenticationCacheEntry>} */
const requestAuthentication = new WeakMap();

/**
 * Validate the entire Basic field and decode strict UTF-8 for both site and DAV login.
 * @param {Request} request
 * @param {string} expectedUser
 * @param {string} expectedPassword
 * @returns {BasicIdentity|null}
 */
export function matchBasicCredentials(request, expectedUser, expectedPassword) {
  const authorization = request.headers.get('Authorization') || '';
  const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)?.[1];
  if (!encoded || !expectedUser || !expectedPassword) return null;

  try {
    const buffer = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    const index = decoded.indexOf(':');
    if (index === -1 || /[\0-\x1F\x7F]/.test(decoded)) return null;
    const user = decoded.slice(0, index);
    const userMatch = safeStringEqual(user, expectedUser);
    const passMatch = safeStringEqual(decoded.slice(index + 1), expectedPassword);
    if (userMatch && passMatch) return { user, authenticated: true };
  } catch {
    emitOperationalEvent('auth_error', 'basic_decode');
  }
  return null;
}

/**
 * 验证 Basic Auth 凭据
 * @param {Request} request
 * @param {AuthEnv} env
 * @returns {BasicIdentity|null}
 */
export function verifyBasicAuth(request, env) {
  return matchBasicCredentials(request, env.BASIC_USER || '', env.BASIC_PASS || '');
}

/**
 * 从 Cookie 获取会话
 * @param {Request} request
 * @returns {string|null}
 */
export function getSessionFromCookie(request) {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  let legacyToken = null;
  for (const cookie of cookieHeader.split(';')) {
    const separator = cookie.indexOf('=');
    if (separator < 0) continue;
    const name = cookie.slice(0, separator).trim();
    const value = cookie.slice(separator + 1).trim();
    if (name === SESSION_COOKIE_NAME) return value;
    if (name === LEGACY_SESSION_COOKIE_NAME) legacyToken = value;
  }
  return legacyToken;
}

/**
 * 创建带会话 Cookie 的响应；maxAge 为 null/false 时签发浏览器会话 Cookie（关闭浏览器失效）
 * @param {string} token
 * @param {number|null|false} [maxAge]
 * @returns {string}
 */
export function createSessionCookieHeader(token, maxAge = SESSION_DURATION / 1000) {
  const base = `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict`;
  if (maxAge === null || maxAge === false) return base;
  return `${base}; Max-Age=${maxAge}`;
}

/**
 * 创建清除会话 Cookie 的响应头
 * @returns {string}
 */
export function createClearSessionCookieHeader() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/** @returns {string} The expired compatibility cookie. */
export function createLegacyClearSessionCookieHeader() {
  return `${LEGACY_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/**
 * 检查是否需要认证
 * 必须返回布尔值，避免因 JavaScript && 返回操作数本身而泄露密码
 * @param {AuthEnv} env
 * @returns {boolean}
 */
export function isAuthRequired(env) {
  return Boolean(env.BASIC_USER && env.BASIC_PASS);
}

/* ============================================================
 * 预览部署（Preview Deployment）访问控制
 * ============================================================
 *
 * ## 问题
 *
 * Cloudflare Pages 的**环境变量默认只对生产环境生效**，「Include preview
 * deployments」不勾选时，分支预览部署拿不到 `BASIC_USER` / `BASIC_PASS`。
 * 而 `isAuthRequired()` 的语义是「没配凭据 = 不需要认证」，于是预览部署上的
 * 整套鉴权**自动关闭**：管理接口、素材列表、签名接口一律匿名可达。
 *
 * 这个语义对生产环境是合理的（确实存在「有意公开的图床实例」），但对预览
 * 部署不合理 —— 那里没有「有意公开」这回事，只有「忘了配变量」。
 *
 * ## 修法
 *
 * 识别预览域名，并在凭据缺失时 **fail-closed**：拒绝访问，而不是放行。
 * 默认值取「安全的一侧」，需要公开预览时必须显式设置开关。
 */

/**
 * 是否为 Cloudflare Pages 的预览部署。
 *
 * 判定依据是 Pages 自己的域名形态：
 *
 *   | 部署类型     | 域名                              | 去掉 `.pages.dev` 后的段数 |
 *   |--------------|-----------------------------------|----------------------------|
 *   | 生产         | `<project>.pages.dev`             | 1                          |
 *   | 分支预览     | `<branch>.<project>.pages.dev`    | ≥2                         |
 *   | 提交预览     | `<hash>.<project>.pages.dev`      | ≥2                         |
 *
 * 自定义域名（生产为主）一律不当预览处理，避免误伤正式站点。
 *
 * @param {Request} request
 * @param {AuthEnv} env
 * @returns {boolean}
 */
export function isPreviewDeployment(request, env) {
  let hostname = '';
  try {
    hostname = new URL(request.url).hostname.toLowerCase();
  } catch {
    hostname = '';
  }

  if (!hostname) {
    const pagesUrl = String(env?.CF_PAGES_URL || '').trim().toLowerCase();
    hostname = pagesUrl.replace(/^https?:\/\//, '').split('/')[0] || '';
  }

  if (!hostname.endsWith('.pages.dev')) return false;

  const labels = hostname
    .slice(0, -'.pages.dev'.length)
    .split('.')
    .filter(Boolean);

  // 生产域名只有 project 一段；任何多出来的前缀都说明这是预览部署
  return labels.length > 1;
}

/**
 * 预览部署是否被显式允许公开访问。
 *
 * 逃生舱：确实需要公开预览（例如给外部做 UI 评审）时设置
 * `PREVIEW_DEPLOYMENT_PUBLIC=true`。默认不设 = 收紧。
 *
 * @param {AuthEnv} env
 * @returns {boolean}
 */
function previewExplicitlyPublic(env) {
  return String(env?.PREVIEW_DEPLOYMENT_PUBLIC ?? '')
    .trim()
    .toLowerCase() === 'true';
}

/**
 * 预览部署的门禁：返回 null 表示放行，返回 Response 表示拦截。
 *
 * 放行条件（任一满足）：
 *   1. 不是 Pages 预览部署 —— 生产站点保持原有语义，公开实例照常公开；
 *   2. 已配置 BASIC_USER / BASIC_PASS —— 交给正常的会话 / Basic Auth 流程；
 *   3. 显式设置了 `PREVIEW_DEPLOYMENT_PUBLIC=true`。
 *
 * 其余情况一律 fail-closed。
 *
 * @param {Request} request
 * @param {AuthEnv} env
 * @returns {Response|null}
 */
export function previewAccessGuard(request, env) {
  if (!isPreviewDeployment(request, env)) return null;
  if (isAuthRequired(env)) return null;
  if (previewExplicitlyPublic(env)) return null;

  return new Response(
    JSON.stringify({
      error: 'PREVIEW_ACCESS_DENIED',
      code: 'PREVIEW_AUTH_NOT_CONFIGURED',
      message:
        'This is a Cloudflare Pages preview deployment and no BASIC_USER / BASIC_PASS ' +
        'is configured for this environment. Access is denied by default (fail-closed). ' +
        'Configure the credentials for preview deployments, set PREVIEW_DEPLOYMENT_PUBLIC=true ' +
        'to opt out explicitly, or disable preview deployments in the Cloudflare dashboard.',
    }),
    {
      status: 403,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Cache-Control': 'no-store',
        'X-Preview-Access': 'denied',
      },
    }
  );
}

/**
 * 综合认证检查。Basic 失败保护默认启用：任何提交 Basic 凭据的调用方都共享
 * 同一份失败预算；只有明确只需要会话检查的调用方才传 `guardBasic: false` opt-out。
 * @param {{request: Request, env: AuthEnv}} context
 * @param {AuthenticationOptions} [options]
 * @returns {Promise<AuthenticationResult>}
 */
export function checkAuthentication({ request, env }, { readOnlySession = false, guardBasic = true, recoveryBasic = false } = {}) {
  const cached = requestAuthentication.get(request);
  if (cached?.env === env && cached.readOnlySession === readOnlySession &&
      cached.recoveryBasic === recoveryBasic &&
      cached.guardBasic === guardBasic) return cached.result;

  const result = authenticate(request, env, readOnlySession, guardBasic, recoveryBasic);
  requestAuthentication.set(request, { env, readOnlySession, guardBasic, recoveryBasic, result });
  return result;
}

/**
 * 在共享失败预算下验证一次 Basic 凭据。
 *
 * 冷却期内不验证直接返回剩余延迟；凭据错误时立即记一次失败。调用方一次
 * 请求最多调一次，避免同一请求被重复计数。
 * @param {Request} request
 * @param {AuthEnv} env
 * @returns {Promise<{basic: BasicIdentity|null, retryAfterMs: number}>}
 */
async function guardedBasicAttempt(request, env) {
  const guard = authFailureGuard(request, env);
  const delay = guard.retryAfterMs();
  if (delay) return { basic: null, retryAfterMs: delay };
  const basic = verifyBasicAuth(request, env);
  if (basic) return { basic, retryAfterMs: 0 };
  return { basic: null, retryAfterMs: await guard.recordFailure() };
}

/**
 * Non-authorizing indication that two native workbench responses were issued for
 * the same verified session. KV has no row ID: use the exact random token that
 * verifySession just accepted, never a username, password or unverified header.
 * @param {Request} request @param {string|undefined} id @param {string} token
 * @returns {Promise<{viewerTag?:string}>}
 */
async function workspaceContinuity(request, id, token) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/auth/check' || url.searchParams.get('upload') !== '1') return {};
  const data = JSON.stringify(['k-vault/workspace-continuity/v1', id ? 'd1' : 'kv', id || token]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return { viewerTag: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('') };
}

/**
 * @param {Request} request
 * @param {AuthEnv} env
 * @param {boolean} readOnlySession
 * @param {boolean} guardBasic
 * @param {boolean} recoveryBasic
 * @returns {Promise<AuthenticationResult>}
 */
async function authenticate(request, env, readOnlySession, guardBasic, recoveryBasic) {
  if (!isAuthRequired(env)) {
    return { authenticated: true, reason: 'no-auth-required' };
  }

  const token = getSessionFromCookie(request);
  const suppliedBasic = hasBasicAuthorization(request);
  let retryAfterMs = 0;
  // One request records at most one Basic failure, even when both the
  // recovery path below and the invalid-session fallback apply.
  let basicChecked = false;
  if (guardBasic && suppliedBasic && (!token || recoveryBasic)) {
    const attempt = await guardedBasicAttempt(request, env);
    basicChecked = true;
    retryAfterMs = attempt.retryAfterMs;
    if (attempt.basic) return { authenticated: true, reason: 'basic-auth', user: attempt.basic.user };
    if (!token) return { authenticated: false, retryAfterMs };
    // The recovery endpoint may still use a valid existing session if Basic failed or is throttled.
  }
  if (token) {
    try {
      const session = await verifySession(token, env, { readOnly: readOnlySession });
      if (session) {
        return {
          authenticated: true,
          reason: 'session',
          ...(request.headers.get('X-KVault-Continuity') === '1' ? await workspaceContinuity(request, session.id, token) : {}),
          sessionId: session.id,
          credentialTag: session.credentialTag,
          method: session.method,
          passkeyId: session.passkeyId,
          user: session.user,
          createdAt: session.createdAt,
        };
      }
      // A stale or garbage session cookie must not let a wrong Basic password
      // skip the shared failure budget: fall back to verifying/counting Basic
      // instead of answering session-invalid immediately.
      if (guardBasic && suppliedBasic && !basicChecked) {
        const attempt = await guardedBasicAttempt(request, env);
        retryAfterMs = attempt.retryAfterMs;
        if (attempt.basic) return { authenticated: true, reason: 'basic-auth', user: attempt.basic.user };
      }
      return { authenticated: false, reason: 'session-invalid', retryAfterMs };
    } catch {
      emitOperationalEvent('auth_error', 'session');
      return { authenticated: false, reason: 'session-unavailable', retryAfterMs };
    }
  }

  return { authenticated: false };
}

/**
 * 恒定时间字符串比较，用于凭据校验，防止时序攻击。
 *
 * 注意：Cloudflare Workers / 浏览器环境的 Web Crypto（crypto.subtle）
 * 没有 timingSafeEqual（那是 Node 专有 API），因此这里用纯 JS 实现：
 * 遍历两串的较短长度做逐字节 XOR 累加，并以长度异或反映长度差异，
 * 既不短路、也不依赖任何非标准 API，在 Workers / 浏览器 / Node 下行为一致。
 *
 * 长度不同直接反映到 diff 并返回 false（不泄露「差多少」，只泄露「不相等」），
 * 调用方务必「总是执行两次比较、再用 && 组合」，避免短路泄露用户名是否存在
 * （见 functions/utils/auth-password.js）。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function safeStringEqual(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const ea = new TextEncoder().encode(sa);
  const eb = new TextEncoder().encode(sb);
  const lenA = ea.length;
  const lenB = eb.length;
  // 长度差异直接反映到 diff（不泄露具体差多少，只泄露「不相等」）。
  let diff = lenA ^ lenB;
  const n = lenA < lenB ? lenA : lenB;
  for (let i = 0; i < n; i++) {
    diff |= ea[i] ^ eb[i];
  }
  return diff === 0;
}
