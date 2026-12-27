// @ts-check
import { emitOperationalEvent } from '../../utils/operational-events.js';
/**
 * GET /api/admin/db-status —— D1 部署自检端点。
 *
 * 鉴权：由 `functions/api/admin/_middleware.js` 统一把关（fail closed），
 * 未配置 BASIC_USER/BASIC_PASS 时直接 503，不会匿名暴露。
 *
 * 用途：部署后打开这一个地址就能确认「D1 绑上了没、表建齐没、有几个迁移没跑」，
 * 不用去翻 Workers 日志，也不用手动执行 SQL。
 *
 * GET 只读；?counts=0 跳过行数统计（表很大时更快）。
 * GET ?check=consistency 只读检查样本、单个文件、目录子树或全站索引分页，不运行迁移。
 * POST ?apply=1 + application/json 显式重查与修复结构，不触发 KV 接管。
 *
 * 只返回结构与计数，**不返回任何文件元数据**，避免信息泄露。
 */
import { ensureSchema, schemaStatus, MIGRATIONS } from '../../utils/schema.js';
import { d1UpgradeStatus } from '../../utils/d1-upgrade.js';
import { requireAuthD1Identity } from '../../utils/auth-d1-identity.js';
import { apiError, apiSuccess } from '../../utils/api-v1.js';
import { parseConsistencyQuery, readDataConsistency } from '../../utils/data-consistency.js';

/**
 * @param {any} context - Pages Function 上下文（request / env）
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  const url = new URL(request.url);
  const apply = url.searchParams.get('apply') === '1';
  if ((!apply && request.method !== 'GET') || (apply && request.method !== 'POST')) {
    return apiError('METHOD_NOT_ALLOWED', apply ? 'Apply migrations with POST and JSON.' : 'Method not allowed.',
      405, {}, { Allow: apply ? 'POST, OPTIONS' : 'GET, OPTIONS' });
  }
  const consistency = url.searchParams.get('check') === 'consistency';
  if (!consistency && ['target', 'fileId', 'folderPath', 'through', 'telegram'].some(field => url.searchParams.has(field))) {
    return apiError('INVALID_CHECK', '指定文件或目录时须使用一致性检查。', 400);
  }
  if (consistency) {
    if (apply) return apiError('INVALID_CHECK', '检查不能与结构修复同时请求。', 400);
    const origin = request.headers.get('Origin');
    if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
      return apiError('ORIGIN_MISMATCH', '无效的请求来源。', 403);
    }
    const options = parseConsistencyQuery(url.searchParams);
    if (!options) return apiError('INVALID_CHECK', '检查范围或游标无效。', 400);
    return apiSuccess(await readDataConsistency(env, options, request.signal), 200, {
      'Cache-Control': 'private, no-store',
      'CDN-Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store',
    });
  }
  if (apply) {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return apiError('ORIGIN_MISMATCH', '无效的请求来源。', 403);
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return apiError('UNSUPPORTED_MEDIA_TYPE', '请求须使用 JSON。', 415);
    }
    try { await requireAuthD1Identity(env); }
    catch { return apiError('D1_UNAVAILABLE', 'D1 暂不可用，请检查部署绑定或稍后重试。', 503); }
  }

  const counts = url.searchParams.get('counts') !== '0';
  const migration = apply ? await ensureSchema(env, { force: true }) : null;

  let status;
  try {
    status = await schemaStatus(env, { counts });
  } catch (error) {
    emitOperationalEvent('d1_unavailable', 'admin_status');
    return apiError(
      'DB_STATUS_FAILED',
      `读取 D1 状态失败: ${error?.message || String(error)}`,
      500
    );
  }

  const upgrade = await d1UpgradeStatus(env, { schemaHealthy: status.healthy })
    .catch(() => ({ phase: 'unavailable' }));
  return apiSuccess({
    d1: status,
    upgrade,
    migrations: {
      known: MIGRATIONS.map((m) => m.id),
      appliedNow: migration?.applied || [],
      error: migration?.error || null,
    },
    // 一句话结论，方便人眼看
    verdict: verdictFor(status),
  });
}

/**
 * @param {import('../../utils/schema.js').SchemaStatus} status - 只读探测结果
 * @returns {string}
 */
function verdictFor(status) {
  if (!status.enabled) {
    return 'D1 未绑定 —— 当前实例需检查升级状态。纯 KV 兼容模式仅支持部分能力。';
  }
  if (status.error) {
    return `D1 异常：${status.error}`;
  }
  if (status.missing.length > 0) {
    return `迁移未跑完，缺 ${status.missing.join(', ')} —— 使用 POST ?apply=1 检查与补齐。`;
  }
  if (!status.healthy) {
    return '迁移记录齐全但结构缺失、约束不匹配或读取失败，请检查 D1。';
  }
  return 'D1 已就绪，迁移、表与受检结构均完整。';
}
