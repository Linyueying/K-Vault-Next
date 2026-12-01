import { changeFolderTrash, changeTrash, listTrash, purgeFile, trashFolder } from '../../utils/file-trash.js';

import { isTreeJobId } from '../../utils/kv-folder-trash.js';
import { normalizeFolderPath } from '../../utils/file-list.js';

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function onRequestGet({ request, env }) {
  const offset = Number(new URL(request.url).searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    return json({ success: false, error: '无效的分页位置。' }, 400);
  }
  return json({ success: true, ...await listTrash(env, offset) });
}

export async function onRequestPost({ request, env }) {
  const origin = new URL(request.url).origin;
  const source = request.headers.get('Origin');
  if (source && source !== origin) return json({ success: false, error: '请求来源无效。' }, 403);
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ success: false, error: '请求须使用 JSON。' }, 415);
  }
  const body = await request.json().catch(() => null);
  const { id, action, kind = 'file', trashedAt: expected, operation } = body || {};
  if (typeof id !== 'string' || !id || new TextEncoder().encode(id).byteLength > 512 ||
      !['file', 'folder'].includes(kind) || !['trash', 'restore', 'purge', 'resume'].includes(action) ||
      (action === 'resume' && (kind !== 'folder' || !isTreeJobId(id))) ||
      (operation !== undefined && !isTreeJobId(operation)) ||
      (action !== 'trash' && (!Number.isSafeInteger(expected) || expected <= 0))) {
    return json({ success: false, error: '无效的回收站操作。' }, 400);
  }
  if (kind === 'folder' && action === 'trash' && normalizeFolderPath(id) !== id) {
    return json({ success: false, error: '无效的目录路径。' }, 400);
  }

  const options = { id, action, expected, origin };
  const result = kind === 'folder'
    ? (action === 'trash' ? await trashFolder(env, id, operation || 'tree:' + crypto.randomUUID(), origin) : await changeFolderTrash(env, options))
    : (action === 'purge' ? await purgeFile(env, options) : await changeTrash(env, options));
  if (result.status !== 200) {
    const error = result.error || (result.status === 404
      ? '找不到该项目。' : '项目状态已变化，请刷新后重试。');
    return json({ success: false, error, telegramCleanup: result.telegramCleanup }, result.status);
  }
  return json({
    success: true,
    entry: result.entry,
    restoredPath: result.restoredPath,
    restoredFilePath: result.restoredFilePath,
    pending: result.pending,
    retryAfter: result.retryAfter,
    completedAction: result.completedAction,
    telegramCleanup: result.telegramCleanup,
    payloadOutcome: result.payloadOutcome,
  });
}
