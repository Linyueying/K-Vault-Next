// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { checkAuthentication } from '../../utils/auth.js';
import { authFailureHeaders } from '../../utils/auth-failure-guard.js';

/**
 * Login entry helper.
 *
 *   - already authenticated -> /admin/files
 *   - throttled Basic       -> 429
 *   - otherwise             -> /login.html?redirect=%2Fadmin%2Ffiles
 *
 * This route is allowlisted in ./_middleware.js so it stays reachable while
 * logged out; otherwise the redirect could never happen.
 *
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request } = context;

  const auth = await checkAuthentication(context, { guardBasic: true });
  if (auth.retryAfterMs) {
    emitOperationalEvent('auth_throttled', 'manage_login');
    return new Response('Too many authentication attempts. Try again later.', {
      status: 429,
      headers: authFailureHeaders(auth.retryAfterMs),
    });
  }
  const target = auth?.authenticated
    ? '/admin/files'
    : '/login.html?redirect=%2Fadmin%2Ffiles';

  const origin = new URL(request.url).origin;
  return Response.redirect(new URL(target, origin).toString(), 302);
}
