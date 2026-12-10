// @ts-check
import { hasStepUp } from '../../utils/step-up.js';
import { checkAuthentication, isAuthRequired } from '../../utils/auth.js';
import { hasSessionDatabase, listSessions, revokeSessions } from '../../utils/auth-sessions.js';
import { apiError } from '../../utils/api-v1.js';

/** @typedef {import('../../utils/auth-sessions.js').SessionActor} SessionActor */

/**
 * @param {unknown} data - 响应体（会 JSON 序列化）
 * @returns {Response}
 */
function json(data) {
  return Response.json(data, { headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' } });
}

/**
 * 校验会话并返回可操作设备的会话主体；未通过时返回错误响应。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<SessionActor|Response>}
 */
async function authorize(context) {
  if (!isAuthRequired(context.env) || !hasSessionDatabase(context.env)) {
    return apiError('SESSIONS_UNAVAILABLE', '设备管理需要启用站点登录并绑定 D1。', 503);
  }
  const auth = await checkAuthentication(context);
  if (auth.reason === 'session-unavailable') {
    return apiError('SESSIONS_UNAVAILABLE', '暂时无法校验会话，请稍后重试。', 503);
  }
  if (!auth.sessionId) return apiError('SESSION_REQUIRED', '请使用浏览器登录后管理设备。', 401);
  // 到这里必是 D1 会话：上方已确认绑定了会话数据库，verifySession 只走 D1
  // 路径，sessionId 与 credentialTag 均为字符串；按 SessionActor 转换。
  return /** @type {SessionActor} */ (/** @type {any} */ (auth));
}

/**
 * GET /api/auth/sessions —— 列出当前账号的全部登录设备。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet(context) {
  try {
    const auth = await authorize(context);
    if (auth instanceof Response) return auth;
    return json({ sessions: await listSessions(context.env, auth) });
  } catch (error) {
    console.error('List sessions:', error);
    return apiError('SESSIONS_UNAVAILABLE', '暂时无法读取设备列表。', 503);
  }
}

/**
 * DELETE /api/auth/sessions —— 撤销指定会话（或除当前外的全部会话）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestDelete(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if ((origin && origin !== url.origin) ||
      ['cross-site', 'same-site'].includes(request.headers.get('Sec-Fetch-Site'))) {
    return apiError('SESSION_ORIGIN', '请求来源无效。', 403);
  }

  const id = url.searchParams.get('id');
  const scope = url.searchParams.get('scope');
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (id === null ? scope !== 'others' : scope !== null || !uuid.test(id)) {
    return apiError('SESSION_TARGET', '请选择要退出的会话。', 400);
  }

  try {
    const auth = await authorize(context);
    if (auth instanceof Response) return auth;
    if (id === auth.sessionId) {
      return apiError('SESSION_CURRENT', '请使用退出登录结束当前会话。', 400);
    }
    if (!await hasStepUp(context, 'session:revoke:' + (id || 'others'))) {
      return apiError('PASSKEY_REAUTH', '请先完成二次认证。', 403);
    }
    return json({ revoked: await revokeSessions(env, auth, id) });
  } catch (error) {
    if (error.status) return apiError(error.code, error.message, error.status);
    console.error('Revoke sessions:', error);
    return apiError('SESSIONS_UNAVAILABLE', '暂时无法撤销会话。', 503);
  }
}
