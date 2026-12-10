import { emitOperationalEvent } from '../../utils/operational-events.js';
import { isD1Required } from '../../utils/d1-authority.js';
import { advanceD1Upgrade, d1UpgradeStatus } from '../../utils/d1-upgrade.js';

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function upgradeResponse(env, status) {
  const canConfigureLegacyWrite = !status.busy &&
    ['idle', 'review'].includes(status.phase) && !await isD1Required(env);
  return json({ ...status, canConfigureLegacyWrite });
}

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
