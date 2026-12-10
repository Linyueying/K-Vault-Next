// @ts-check
import { createPaste } from '../../utils/paste-store.js';
import { apiError, apiSuccess, buildAbsoluteUrl, parsePositiveInt } from '../../utils/api-v1.js';

/**
 * 新建粘贴的返回摘要（paste-store.js 的 summarize() 形状）。
 * @typedef {{
 *   id: string, language: string, createdAt: number, expiresAt: number|null,
 *   hasPassword: boolean, size: number
 * }} PasteSummary
 */

/**
 * POST /api/v1/paste → 新建一条粘贴（内容必填，1 MiB 上限由 paste-store 校验）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功 201，返回 `{paste, links}`；内容为空 400，保存失败 400
 */
export async function onRequestPost(context) {
  /** @type {any} */
  let body = {};
  try {
    body = await context.request.json();
  } catch {
    body = {};
  }

  const content = String(body?.content || '');
  const language = String(body?.language || 'text');
  const expiresIn = parsePositiveInt(body?.expires_in ?? body?.expiresIn, { defaultValue: 0, min: 1, max: 3650 * 24 * 3600 });
  const password = String(body?.password || '');

  if (!content.trim()) {
    return apiError('VALIDATION_ERROR', 'Field "content" is required.', 400);
  }

  try {
    // paste-store.js 未标注解，createPaste 的返回按 PasteSummary 转换（同一值）。
    const paste = /** @type {PasteSummary} */ (await createPaste(
      {
        content,
        language,
        expiresIn: expiresIn > 0 ? expiresIn : null,
        password,
      },
      context.env
    ));

    return apiSuccess(
      {
        paste: {
          id: paste.id,
          language: paste.language,
          createdAt: new Date(Number(paste.createdAt || Date.now())).toISOString(),
          expiresAt: paste.expiresAt ? new Date(Number(paste.expiresAt)).toISOString() : null,
          hasPassword: paste.hasPassword,
        },
        links: {
          view: buildAbsoluteUrl(context.request, `/api/v1/paste/${encodeURIComponent(paste.id)}`),
          raw: buildAbsoluteUrl(context.request, `/api/v1/paste/${encodeURIComponent(paste.id)}`),
        },
      },
      201
    );
  } catch (error) {
    return apiError('PASTE_CREATE_FAILED', error.message || 'Failed to create paste.', 400);
  }
}

/**
 * /api/v1/paste 的入口：只接受 POST，其余方法 405。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return apiError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  }
  return onRequestPost(context);
}
