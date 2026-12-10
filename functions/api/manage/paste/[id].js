/**
 * Session-authenticated single-paste endpoints for the web UI.
 *
 * Companion to `/api/manage/paste`; see that module for why these exist next to
 * the bearer-token-only `/api/v1/paste/:id` routes.
 *
 * GET    /api/manage/paste/:id?password=  → paste content + summary
 * DELETE /api/manage/paste/:id            → delete the paste
 *
 * @module api/manage/paste/[id]
 */
// @ts-check
import { deletePasteById, getPasteById } from '../../../utils/paste-store.js';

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
 * 统一的 JSON 响应（不缓存）。
 * @param {any} body - 响应体
 * @param {number} [status] - HTTP 状态码，默认 200
 * @returns {Response}
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * 从路由参数取粘贴 id（解码失败时保留原值）。
 * @param {any} params - 路由参数
 * @returns {string}
 */
function readPasteId(params) {
  try {
    return decodeURIComponent(String(params?.id || ''));
  } catch {
    return String(params?.id || '');
  }
}

/**
 * GET /api/manage/paste/:id?password= → 读一条粘贴（内容 + 摘要）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{ok: true, paste}`；失败带 code/error，读异常 500
 */
export async function onRequestGet(context) {
  const { request, env, params } = context;
  const pasteId = readPasteId(params);
  const password = new URL(request.url).searchParams.get('password') || '';

  try {
    // strictNullChecks 关闭时真值判断不收窄 true/false 字面量联合，须写 === false（值与 !result.ok 相同）。
    // paste-store.js 未标注解，getPasteById 的返回按 PasteReadResult 转换（同一值）。
    const result = /** @type {PasteReadResult} */ (await getPasteById(pasteId, env, { password }));
    if (result.ok === false) {
      return jsonResponse({ ok: false, code: result.code, error: result.message }, result.status || 400);
    }
    return jsonResponse({ ok: true, paste: result.paste });
  } catch (error) {
    return jsonResponse({ ok: false, error: error?.message || '读取粘贴失败。' }, 500);
  }
}

/**
 * DELETE /api/manage/paste/:id → 删除一条粘贴。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{ok: true, id}`；不存在 404，删异常 500
 */
export async function onRequestDelete(context) {
  const { env, params } = context;
  const pasteId = readPasteId(params);

  try {
    const deleted = await deletePasteById(pasteId, env);
    if (!deleted) {
      return jsonResponse({ ok: false, error: '粘贴不存在或已过期。' }, 404);
    }
    return jsonResponse({ ok: true, id: pasteId });
  } catch (error) {
    return jsonResponse({ ok: false, error: error?.message || '删除粘贴失败。' }, 500);
  }
}
