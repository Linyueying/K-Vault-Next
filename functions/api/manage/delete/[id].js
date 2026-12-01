import { deleteManagedFile } from '../../../utils/file-trash.js';
import { redactSecrets } from '../../../utils/redact.js';

function json(body, status) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function onRequest(context) {
  let id = String(context.params.id || '');
  try { id = decodeURIComponent(id); } catch { /* 保留旧链接中的字面百分号 */ }
  return deleteFileResponse(context, id);
}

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
    const result = await deleteManagedFile(env, { id, origin });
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
