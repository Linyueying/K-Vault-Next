// @ts-check
import { changeFolderTrash, changeTrash, listTrash, purgeFile, trashFolder } from '../../utils/file-trash.js';

import { isTreeJobId } from '../../utils/kv-folder-trash.js';
import { normalizeFolderPath } from '../../utils/file-list.js';

/**
 * 回收站操作（changeTrash / changeFolderTrash / purgeFile / trashFolder）的返回
 * （见 utils/file-trash.js）：各分支形状不同，status 恒有。
 * @typedef {{
 *   status: number, entry?: any, error?: string,
 *   telegramCleanup?: {confirmed?: number, unconfirmed?: number, incomplete?: boolean} & Record<string, unknown>,
 *   payloadOutcome?: unknown, restoredPath?: string, restoredFilePath?: string,
 *   pending?: unknown, retryAfter?: number, completedAction?: string
 * }} TrashActionResult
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
 * GET /api/manage/trash —— 分页列出回收站内容。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet({ request, env }) {
  const offset = Number(new URL(request.url).searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    return json({ success: false, error: '无效的分页位置。' }, 400);
  }
  try {
    return json({ success: true, ...await listTrash(env, offset) });
  } catch (error) {
    if (error?.code !== 'D1_UNAVAILABLE') throw error;
    return json({ success: false, error: error.code, message: error.message }, 503);
  }
}

/**
 * POST /api/manage/trash —— 回收站操作（trash / restore / purge / resume）。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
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

  // changeTrash 还会解构 location / mount（挂载感知的回收站路径），但本路由
  // 从不传它们：changeTrash 里 location 只在 `if (location && ...)` 用，
  // mount 只在 `mount || null` 用，缺省与传 undefined 行为一致；tsc 从解构
  // 推断时把两者当成必填，这里只做类型转换，调用不变。
  const options = { id, action, expected, origin };
  const result = kind === 'folder'
    ? (action === 'trash' ? await trashFolder(env, id, operation || 'tree:' + crypto.randomUUID(), origin) : await changeFolderTrash(env, options))
    : (action === 'purge' ? await purgeFile(env, options) : await changeTrash(env, /** @type {any} */ (options)));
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
