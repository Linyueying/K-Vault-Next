// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
import { isD1Required } from '../../utils/d1-authority.js';
import { advanceD1Upgrade, d1UpgradeStatus } from '../../utils/d1-upgrade.js';

/**
 * d1UpgradeStatus / advanceD1Upgrade 的返回（见 utils/d1-upgrade.js）：
 * phase 恒为字符串；busy 只在升级锁被占时出现，其余字段随阶段而异。
 * @typedef {{phase: string, busy?: boolean} & Record<string, unknown>} D1UpgradeStatusView
 */

/**
 * @param {unknown} body - 响应体（会 JSON 序列化）
 * @param {number} [status]
 * @returns {Response}
 */
function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * @param {any} env - Pages 环境
 * @param {D1UpgradeStatusView} status - d1UpgradeStatus / advanceD1Upgrade 的返回
 * @returns {Promise<Response>}
 */
async function upgradeResponse(env, status) {
  const canConfigureLegacyWrite = !status.busy &&
    ['idle', 'review'].includes(status.phase) && !await isD1Required(env);
  return json({ ...status, canConfigureLegacyWrite });
}

/**
 * GET 查询升级状态；POST 推进升级（start / continue / pause / cleanup / cleanup_restart）。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest({ request, env }) {
  try {
    if (request.method === 'GET') return await upgradeResponse(env, await d1UpgradeStatus(env));
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const origin = request.headers.get('Origin');
    if (origin && origin !== new URL(request.url).origin) return json({ error: '无效的请求来源。' }, 403);
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json({ error: '请求须使用 JSON。' }, 415);
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ error: '无效的升级请求。' }, 400);
    if (!['start', 'continue', 'pause', 'cleanup', 'cleanup_restart'].includes(body.action)) {
      return json({ error: '请选择迁移操作。' }, 400);
    }
    return await upgradeResponse(env, await advanceD1Upgrade(env, body.action));
  } catch {
    if (request.method === 'POST') emitOperationalEvent('migration_failure', 'upgrade');
    else emitOperationalEvent('d1_unavailable', 'admin_status');
    return json({ phase: 'unavailable', error: '暂时无法推进升级，请稍后重试。' }, 503);
  }
}
