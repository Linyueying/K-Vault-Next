// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { createSession, createSessionCookieHeader, isAuthRequired, resolveSessionPolicy } from '../../utils/auth.js';
import { authClientIp, authFailureHeaders } from '../../utils/auth-failure-guard.js';
import { verifySitePassword } from '../../utils/auth-password.js';
import { readAuthJson, validAuthOrigin } from '../../utils/auth-request.js';
import { fixedWindowRateLimit } from '../../utils/ratelimit.js';

/** @type {Map<string, {count: number, windowStart: number, windowMs: number}>} */
const loginCounters = new Map();

/**
 * @param {number} status
 * @param {Record<string, unknown>} payload
 * @param {Record<string, string>} [headers]
 * @returns {Response}
 */
function json(status, payload, headers = {}) {
  return Response.json({ success: status === 200, ...payload }, {
    status, headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

/** @returns {Response} */
export function onRequestGet() {
  return json(405, { message: 'Method Not Allowed' }, { Allow: 'POST' });
}

/**
 * POST /api/auth/login
 * @param {{request: Request, env: any}} context
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    if (!validAuthOrigin(request)) return json(403, { message: '请求来源无效。' });
    if (!isAuthRequired(env)) return json(200, { message: '无需登录', authRequired: false });

    const ip = await fixedWindowRateLimit({
      env, key: authClientIp(request), namespace: 'login-ip', windowMs: 60_000, max: 15,
      localFallback: true, boundedCounterStore: loginCounters,
    });
    if (!ip.allowed) {
      emitOperationalEvent('auth_throttled', 'login_ip');
      return json(429, {
        code: 'RATE_LIMITED', message: '登录尝试过于频繁，请稍后再试。', retryAfterMs: ip.retryAfterMs,
      }, {
        ...authFailureHeaders(ip.retryAfterMs),
        'X-RateLimit-Limit': String(ip.limit),
        'X-RateLimit-Remaining': String(ip.remaining),
      });
    }

    const { body, status } = await readAuthJson(request);
    if (status !== 200) return json(status, { message: status === 413 ? '登录请求过大。' : '请提交有效的 JSON 登录信息。' });
    const name = body.username ?? body.user;
    const password = body.password ?? body.pass;
    if (typeof name !== 'string' || !name.trim() || typeof password !== 'string' || !password ||
        (body.remember !== undefined && typeof body.remember !== 'boolean')) {
      return json(400, { message: '请检查用户名、密码和保持登录选项。' });
    }

    const username = name.trim();
    const { accepted, retryAfterMs } = await verifySitePassword(context, username, password);
    if (retryAfterMs) {
      // Account lock and IP rate limiting intentionally share one response:
      // unauthenticated callers must not learn whether the account is locked.
      emitOperationalEvent('auth_throttled', 'login_password');
      return json(429, {
        code: 'RATE_LIMITED', retryAfterMs,
        message: '密码登录尝试过于频繁，请稍后再试。',
      }, authFailureHeaders(retryAfterMs));
    }
    if (!accepted) return json(401, { message: '用户名或密码错误' });

    try {
      const remember = body.remember !== false;
      const { durationMs, maxAge } = await resolveSessionPolicy(env, { remember });
      const token = await createSession(username, env, request, { remember, durationMs });
      if (token) return json(200, { message: '登录成功' }, { 'Set-Cookie': createSessionCookieHeader(token, maxAge) });
    } catch {
      // Preserve the existing cookie if issuance fails.
    }
    emitOperationalEvent('auth_error', 'session');
    return json(503, {
      code: 'SESSION_UNAVAILABLE', message: '密码已验证，但暂时无法建立登录会话。请稍后再试。',
    }, { 'Retry-After': '30' });
  } catch {
    emitOperationalEvent('auth_error', 'login');
    return json(500, { message: '登录失败，请稍后重试。' });
  }
}
