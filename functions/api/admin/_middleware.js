// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { checkAuthentication, isAuthRequired } from '../../utils/auth.js';
import { apiError } from '../../utils/api-v1.js';
import { handleApiPreflight } from '../../utils/cors.js';
import { authFailureHeaders } from '../../utils/auth-failure-guard.js';

/**
 * Admin API middleware (requirement #1 — fail closed).
 *
 * /api/admin/** ALWAYS requires admin authentication:
 * - KV binding missing            -> 500 SERVER_MISCONFIGURED
 * - No BASIC_USER/BASIC_PASS set  -> 503 ADMIN_AUTH_NOT_CONFIGURED
 * - Invalid/expired credentials   -> 401 UNAUTHORIZED
 * - Throttled Basic attempt       -> 429 RATE_LIMITED
 *
 * Public browse / guest upload modes never grant anonymous admin access.
 * /api/admin/** is never opened for cross-origin access (preflight answers
 * 204 without ACAO, browser blocks the actual request).
 *
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 鉴权通过时调 context.next() 继续处理
 */
export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return await handleApiPreflight(request, env);
  }

  if (!env?.img_url) {
    return apiError(
      'SERVER_MISCONFIGURED',
      'KV binding img_url is not configured.',
      500
    );
  }

  if (!isAuthRequired(env)) {
    return apiError(
      'ADMIN_AUTH_NOT_CONFIGURED',
      'Admin API requires BASIC_USER and BASIC_PASS to be configured. Admin endpoints fail closed when no admin credential is set.',
      503
    );
  }

  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '').toLowerCase();
  const consistency = pathname === '/api/admin/db-status' && url.searchParams.get('check') === 'consistency';
  const recovery = !consistency && ['/api/admin/d1-upgrade', '/api/admin/db-status'].includes(pathname);
  // Diagnostic requests must not write schema just to verify a session cookie.
  // Ordinary diagnostics retain Basic-first recovery. The consistency report
  // follows the same credential ordering as other authenticated admin routes.
  const authResult = await checkAuthentication(context, {
    readOnlySession: pathname === '/api/admin/db-status',
    guardBasic: true,
    recoveryBasic: recovery,
  });
  if (authResult.retryAfterMs) {
    emitOperationalEvent('auth_throttled', 'admin');
    return apiError('RATE_LIMITED', 'Too many authentication attempts. Try again later.', 429,
      {}, authFailureHeaders(authResult.retryAfterMs));
  }
  if (authResult.reason === 'session-unavailable') {
    return apiError('SESSION_UNAVAILABLE', '暂时无法校验会话，请稍后重试。', 503);
  }
  if (!authResult.authenticated) {
    return apiError('UNAUTHORIZED', 'Admin authentication required.', 401);
  }

  return context.next();
}
