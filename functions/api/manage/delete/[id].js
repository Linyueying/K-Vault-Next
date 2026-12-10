// @ts-check
import { deleteManagedFile } from '../../../utils/file-trash.js';
import { redactSecrets } from '../../../utils/redact.js';

/**
 * deleteManagedFile 的返回（见 utils/file-trash.js）：各分支形状不同，
 * status 恒有；telegramCleanup 的 confirmed / unconfirmed 只在有清理结果时出现。
 * @typedef {{
 *   status: number, key?: string, entry?: any, error?: string,
 *   telegramCleanup?: {confirmed?: number, unconfirmed?: number, incomplete?: boolean} & Record<string, unknown>,
 *   payloadOutcome?: unknown
 * }} DeleteManagedFileResult
 */

/**
 * @param {unknown} body - 响应体（会 JSON 序列化）
 * @param {number} status
 * @returns {Response}
 */
function json(body, status) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * DELETE /api/manage/delete/:id —— 删除文件（先移入回收站，第二次删除彻底清除）。
 * @param {any} context - Pages Function 上下文
 * @returns {Response|Promise<Response>}
 */
export function onRequest(context) {
  let id = String(context.params.id || '');
  try { id = decodeURIComponent(id); } catch { /* 保留旧链接中的字面百分号 */ }
  return deleteFileResponse(context, id);
}

/**
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @param {string} id - 文件 id 或 kvKey
 * @returns {Promise<Response>}
 */
export async function deleteFileResponse({ request, env }, id) {
  if (request.method !== 'DELETE') {
    return new Response(null, { status: 405, headers: { Allow: 'DELETE' } });
  }
  const origin = new URL(request.url).origin;
  const source = request.headers.get('Origin');
  if (source && source !== origin) return json({ success: false, error: '请求来源无效。' }, 403);

  if (!id || new TextEncoder().encode(id).byteLength > 512) {
    return json({ success: false, error: '无效的文件 ID。' }, 400);
  }

  try {
    // file-trash.js 未注解，推断的联合返回在部分分支上缺 telegramCleanup /
    // entry / error / key / payloadOutcome；按真实形状收窄（见上方 typedef）。
    const result = /** @type {DeleteManagedFileResult} */ (await deleteManagedFile(env, { id, origin }));
    const { status, telegramCleanup, entry } = result;
    if (status >= 400) {
      return json({ success: false, error: result.error || '找不到文件或文件状态已变化。', telegramCleanup }, status);
    }

    const telegramTotal = telegramCleanup && telegramCleanup.confirmed + telegramCleanup.unconfirmed;
    return json({
      success: true,
      fileId: id,
      kvKey: result.key,
      entry,
      deletion: status === 202 ? 'trashed' : 'complete',
      message: status === 202 ? '已移入回收站。' : '删除已完成。',
      telegramCleanup,
      payloadOutcome: result.payloadOutcome,
      ...(telegramCleanup ? {
        telegramDeleteAttempted: Boolean(telegramTotal),
        telegramDeleted: telegramTotal > 0 && telegramCleanup.unconfirmed === 0 && !telegramCleanup.incomplete,
        telegramDeletedChunks: telegramCleanup.confirmed,
        telegramTotalChunks: telegramTotal,
      } : {}),
    }, status);
  } catch (error) {
    console.warn('Managed file deletion failed:', redactSecrets(error?.message));
    return json({ success: false, error: '删除暂未完成，请重试。' }, error?.status === 503 ? 503 : 500);
  }
}
