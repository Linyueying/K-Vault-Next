// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { 
  checkAuthentication,
  isAuthRequired 
} from '../../utils/auth.js';
import { apiError } from '../../utils/api-v1.js';
import { authFailureHeaders, hasBasicAuthorization, manageAnonymousRetryAfter } from '../../utils/auth-failure-guard.js';
import { normalizePathname } from '../../utils/path-normalize.js';

/**
 * The login entry helper deliberately stays reachable while logged out.
 * Without this allowlist the middleware answers 401 first, so the
 * "401 -> /api/manage/login" recovery flow used by gallery.html dead-ends on a
 * plain-text 401 instead of redirecting the visitor to the login page.
 */
const LOGIN_HELPER_PATH = '/api/manage/login';

/**
 * @param {Request} request
 * @returns {boolean}
 */
function isLoginHelper(request) {
  try {
    // 规范化 + 小写：与路由的大小写不敏感行为一致。
    // 不这么做时 `/API/manage/login` 会被判成「非助手路径」从而要求鉴权 ——
    // 那是安全方向的偏差（过于严格），但会让登录恢复流程在不同写法下表现
    // 不一致，这里一并对齐。
    const pathname = normalizePathname(new URL(request.url).pathname)
      .replace(/\/+$/, '')
      .toLowerCase();
    return pathname === LOGIN_HELPER_PATH;
  } catch {
    return false;
  }
}

/**
 * @param {any} context - Pages Function 上下文（request / env / next）
 * @returns {Promise<Response>}
 */
async function errorHandling(context) {
    try {
      return await context.next();
    } catch {
      // 不记录或回显错误原文，以免泄露路径、内部状态和上游返回。
      console.error('[manage] unhandled error');
      return new Response(
        JSON.stringify({ error: 'Internal Server Error' }),
        { status: 500, headers: { 'Content-Type': 'application/json;charset=UTF-8' } }
      );
    }
  }

    
    
  
/**
 * @param {any} context - Pages Function 上下文（request / env / next / data）
 * @returns {Promise<Response>}
 */
  async function authentication(context) {
    // 检查 KV 是否绑定
    if (typeof context.env.img_url == "undefined" || context.env.img_url == null || context.env.img_url == "") {
        return new Response('Dashboard is disabled. Please bind a KV namespace to use this feature.', { status: 200 });
    }

    // 登录入口本身必须能在未登录状态访问，否则无法登录。
    if (isLoginHelper(context.request)) {
        return context.next();
    }

    // 管理接口 fail-closed：未配置 BASIC_USER/BASIC_PASS 时拒绝所有请求。
    // 修复前此处直接放行，等于「没设密码 = 删除/重命名/移动/黑白名单全部对公网开放」。
    // 该策略与 /api/admin/** 以及 README 记录的 admin API 策略保持一致。
    if (!isAuthRequired(context.env)) {
        return apiError(
          'ADMIN_AUTH_NOT_CONFIGURED',
          'Management API requires BASIC_USER and BASIC_PASS to be configured. It fails closed when no admin credential is set.',
          503
        );
    }
    
    // 使用统一的认证检查（支持 Cookie session 和 Basic Auth）
    const authResult = await checkAuthentication(context, { guardBasic: true });

    // A throttled Basic attempt answers 429 even when the request also
    // carried a stale session cookie: session-invalid must not mask the cooldown.
    if (authResult.retryAfterMs) {
      emitOperationalEvent('auth_throttled', 'manage_basic');
      return new Response('Too many authentication attempts. Try again later.', {
        status: 429,
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          ...authFailureHeaders(authResult.retryAfterMs),
        },
      });
    }
    if (authResult.reason === 'session-unavailable') {
        return apiError('SESSION_UNAVAILABLE', '暂时无法校验会话，请稍后重试。', 503);
    }
    if (authResult.reason === 'session-invalid') {
        return apiError('SESSION_INVALID', '登录会话已失效，请重新登录。', 401);
    }

    if (authResult.authenticated) {
        context.data = { ...context.data, manageAuth: authResult };
        return context.next();
    }

    const retryAfterMs = hasBasicAuthorization(context.request)
      ? authResult.retryAfterMs
      : await manageAnonymousRetryAfter(context.request, context.env);
    if (retryAfterMs) {
      emitOperationalEvent('auth_throttled', 'manage_anonymous');
      return new Response('Too many authentication attempts. Try again later.', {
        status: 429,
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          ...authFailureHeaders(retryAfterMs),
        },
      });
    }

    // 认证失败，返回 401
    return new Response('You need to login.', {
        status: 401,
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          'Cache-Control': 'no-store',
        },
    });
  }
  
  export const onRequest = [errorHandling, authentication];