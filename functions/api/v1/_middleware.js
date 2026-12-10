// @ts-check
import {
  checkTokenRateLimit,
  parseBearerToken,
  touchApiTokenUsage,
  verifyApiToken,
} from '../../utils/api-token.js';
import { apiError } from '../../utils/api-v1.js';
import { handleApiPreflight, resolveCorsHeaders } from '../../utils/cors.js';
import { writeAuditLog, AUDIT_EVENTS } from '../../utils/audit.js';
import { normalizePathname } from '../../utils/path-normalize.js';

// Low-write mode (MINIMIZE_KV_WRITES=true): token validation still reads KV,
// but usage stats are persisted at most once per hour.
const MINIMIZED_USAGE_UPDATE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * 把请求路径压成「判定用」形态：规范化 + 小写 + 去尾斜杠。
 *
 * 小写这一步是**安全必需的**，不是美化。Pages 的路由匹配大小写不敏感：
 * `/API/V1/files`、`/Api/V1/files` 都会命中 `functions/api/v1/files.js`。
 * 但 `pathname.startsWith('/api/v1')` 是大小写敏感的 —— 大写变体匹配不上前缀，
 * 于是走进 `return ''`（无需鉴权）分支，请求就带着没有校验过的身份直接抵达处理器。
 *
 * 修法只有一种：判定所用的字符串必须与路由所用的字符串同构。这里统一先小写。
 *
 * @param {Request} request
 * @returns {string}
 */
function authPathname(request) {
  let raw = '/';
  try {
    raw = new URL(request.url).pathname || '/';
  } catch {
    return '/';
  }
  return normalizePathname(raw).replace(/\/+$/, '').toLowerCase() || '/';
}

/**
 * 按路径 + 方法判定本次请求需要的 scope；'' 表示公开，'@me' 表示任意有效 Token。
 * @param {Request} request
 * @returns {string}
 */
function resolveRequiredScope(request) {
  const pathname = authPathname(request);
  const method = String(request.method || 'GET').toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD';

  const base = '/api/v1';
  // Fail closed：本中间件只挂在 /api/v1/** 下，理论上不存在不以 /api/v1
  // 开头的请求。真到了这里说明路由/命名发生了变化，此时要求一个有效 Token
  // 远比放行安全 —— 与文件末尾「Unknown routes fail closed」是同一条原则。
  if (!pathname.startsWith(base)) return '@me';
  const subPath = pathname.slice(base.length) || '/';

  // Public, no bearer required:
  if (isReadMethod && subPath === '/capabilities') return '';

  // Introspection: any valid token, no specific scope ("@me" sentinel).
  if (isReadMethod && subPath === '/me') return '@me';

  if (method === 'POST' && subPath === '/upload') return 'upload';
  if (method === 'POST' && subPath === '/import') return 'upload';
  if (isReadMethod && subPath === '/files') return 'read';

  // File routes are [[path]] routes, so the id can span multiple segments.
  // Match on the prefix rather than a single-segment regex — otherwise
  // `/api/v1/file/a/b` matched nothing and slipped through unauthenticated.
  // Any other method still needs a valid token.
  if (subPath === '/file' || subPath.startsWith('/file/')) {
    // 分享配置的读写单独要求 `share` scope —— 它能改变一个文件「是否对外
    // 可见」，与单纯读取元信息不是一回事。放在下面的通配分支之前判定，
    // 否则会被 `@me` 接走（任何有效 Token 都能改分享，等于没设防）。
    //
    // 匹配 `/file/<id>/share`：id 可能含斜杠，因此只锚定结尾的 `/share`。
    if (/\/share\/?$/.test(subPath)) {
      if (isReadMethod) return 'share';
      if (method === 'PATCH' || method === 'POST' || method === 'PUT') return 'share';
      if (method === 'DELETE') return 'share';
      return '@me';
    }
    if (isReadMethod) return 'read';
    if (method === 'DELETE') return 'delete';
    return '@me';
  }

  if (method === 'POST' && subPath === '/paste') return 'paste';
  if (isReadMethod && subPath === '/pastes') return 'read';
  if (subPath === '/paste' || subPath.startsWith('/paste/')) {
    if (isReadMethod) return 'read';
    if (method === 'DELETE') return 'delete';
    return '@me';
  }

  // Unknown routes fail closed: require a valid token rather than letting the
  // request through with no authentication at all.
  return '@me';
}

/**
 * @param {Request} request
 * @returns {string}
 */
function clientTag(request) {
  return String(request.headers.get('User-Agent') || '').slice(0, 60) || 'unknown';
}

/**
 * /api/v1/** 的 Bearer Token 鉴权中间件（fail closed：未知路由也要求有效 Token）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request, env } = context;

  // Preflight: always 204, never requires a Bearer token (requirement #3).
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

  const corsHeaders = await resolveCorsHeaders(request, env);

  const requiredScope = resolveRequiredScope(request);

  if (requiredScope === '') {
    const response = await context.next();
    applyCorsToResponse(response, corsHeaders);
    return response;
  }

  const tokenValue = parseBearerToken(request);
  const verifyResult = await verifyApiToken(tokenValue, env, requiredScope);

  // ok 是 true/false 字面量联合；strictNullChecks 关时真值判断不收窄 else 分支，
  // 后面要读 verifyResult.token，须用 === false 显式比较（第 9 批做法）。
  if (verifyResult.ok === false) {
    // Usage telemetry for failed verification (tokenId when parseable) and an
    // audit trail entry; both never block the response flow.
    const failedId = parseBearerToken(request);
    context.waitUntil?.(Promise.resolve(
      touchApiTokenUsage(extractTokenId(failedId), env, {
        success: false,
        operation: `${request.method} ${new URL(request.url).pathname}`,
        client: clientTag(request),
      })
    ).catch(() => {}));
    context.waitUntil?.(writeAuditLog(env, {
      event: AUDIT_EVENTS.TOKEN_VERIFY_FAILED,
      operation: `${request.method} ${new URL(request.url).pathname}`,
      success: false,
      client: clientTag(request),
      detail: verifyResult.code || 'TOKEN_INVALID',
    }).catch(() => {}));

    const errorResponse = apiError(
      verifyResult.code || 'TOKEN_INVALID',
      verifyResult.message || 'API Token is invalid.',
      verifyResult.status || 401
    );
    applyCorsToResponse(errorResponse, corsHeaders);
    return errorResponse;
  }

  // Per-token rate limit (requirement #10).
  const rateLimit = await checkTokenRateLimit(verifyResult.token, env);
  if (!rateLimit.allowed) {
    const limited = apiError('RATE_LIMITED', 'API Token rate limit exceeded.', 429, {
      retryAfterMs: rateLimit.retryAfterMs,
    });
    limited.headers.set('Retry-After', String(Math.ceil(rateLimit.retryAfterMs / 1000)));
    applyCorsToResponse(limited, corsHeaders);
    return limited;
  }

  context.data = context.data || {};
  context.data.apiToken = verifyResult.token;

  // Telemetry: writes only the stat key, 60s sampled (requirement #2).
  // Low-write mode: raise the telemetry sampling interval from 60s to 1h.
  const minimizeKvWrites = env.MINIMIZE_KV_WRITES === 'true';
  const touchPromise = touchApiTokenUsage(verifyResult.token.id, env, {
    minIntervalMs: minimizeKvWrites ? MINIMIZED_USAGE_UPDATE_INTERVAL_MS : 0,
    success: true,
    operation: `${request.method} ${new URL(request.url).pathname}`.slice(0, 64),
    client: clientTag(request),
  }).catch((error) => {
    console.warn('Failed to update API token usage stats:', error?.message || error);
  });
  if (typeof context.waitUntil === 'function') {
    context.waitUntil(touchPromise);
  }

  const response = await context.next();
  applyCorsToResponse(response, corsHeaders);
  return response;
}

/**
 * @param {Response} response
 * @param {Record<string, string>} corsHeaders
 * @returns {Response}
 */
function applyCorsToResponse(response, corsHeaders) {
  if (!response || !response.headers) return response;
  Object.entries(corsHeaders).forEach(([key, value]) => {
    try {
      response.headers.set(key, value);
    } catch {
      // immutable headers are fine to skip
    }
  });
  return response;
}

/**
 * 从 Bearer Token 值里提取 tokenId（失败遥测用；解析不出返回 ''）。
 * @param {unknown} [tokenValue]
 * @returns {string}
 */
function extractTokenId(tokenValue) {
  const match = /^kvault_([A-Za-z0-9_-]{6,128})_/.exec(String(tokenValue || '').trim());
  return match ? match[1] : '';
}
