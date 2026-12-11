// @ts-check
import { deletePasteById, getPasteById } from '../../../utils/paste-store.js';
import { apiError, apiSuccess, decodePathParam } from '../../../utils/api-v1.js';

/**
 * 粘贴详情（paste-store.js 的 summarize() 加 content 字段）。
 * @typedef {{
 *   id: string, language: string, createdAt: number, expiresAt: number|null,
 *   hasPassword: boolean, size: number, content: string
 * }} PasteDetail
 */

/**
 * getPasteById 的返回：成功带 paste，失败带 status/code/message。
 * @typedef {{ ok: true, paste: PasteDetail } |
 *   { ok: false, status: number, code: string, message: string }} PasteReadResult
 */

/**
 * GET /api/v1/paste/:id → 读一条粘贴（密码经 ?password= 或 X-Paste-Password 头传入）。
 * @param {any} context - Pages Function 上下文
 * @param {string} pasteId - 粘贴 id
 * @returns {Promise<Response>} 成功返回 `{paste}`；不存在 404，密码缺失 401，密码错误 403
 */
async function handleGet(context, pasteId) {
  const url = new URL(context.request.url);
  const password =
    url.searchParams.get('password')
    || context.request.headers.get('X-Paste-Password')
    || '';

  // strictNullChecks 关闭时真值判断不收窄 true/false 字面量联合，须写 === false（值与 !result.ok 相同）。
  const result = /** @type {PasteReadResult} */ (await getPasteById(pasteId, context.env, { password }));
  if (result.ok === false) {
    return apiError(
      result.code || 'PASTE_READ_FAILED',
      result.message || 'Failed to read paste.',
      result.status || 400
    );
  }

  return apiSuccess({
    paste: {
      id: result.paste.id,
      content: result.paste.content,
      language: result.paste.language,
      createdAt: result.paste.createdAt ? new Date(Number(result.paste.createdAt)).toISOString() : null,
      expiresAt: result.paste.expiresAt ? new Date(Number(result.paste.expiresAt)).toISOString() : null,
      hasPassword: Boolean(result.paste.hasPassword),
      size: Number(result.paste.size || 0),
    },
  });
}

/**
 * DELETE /api/v1/paste/:id → 删除一条粘贴。
 * @param {any} context - Pages Function 上下文
 * @param {string} pasteId - 粘贴 id
 * @returns {Promise<Response>} 成功返回 `{deleted: true, pasteId}`；不存在 404
 */
async function handleDelete(context, pasteId) {
  const deleted = await deletePasteById(pasteId, context.env);
  if (!deleted) {
    return apiError('PASTE_NOT_FOUND', 'Paste not found.', 404);
  }
  return apiSuccess({
    deleted: true,
    pasteId,
  });
}

/**
 * /api/v1/paste/:id 的入口：GET 读、DELETE 删，其余方法 405；id 为空 400。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const pasteId = decodePathParam(context.params?.id || '');
  if (!pasteId) {
    return apiError('VALIDATION_ERROR', 'Paste id is required.', 400);
  }

  const method = String(context.request.method || 'GET').toUpperCase();
  if (method === 'GET') {
    return handleGet(context, pasteId);
  }
  if (method === 'DELETE') {
    return handleDelete(context, pasteId);
  }

  return apiError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
}
