// @ts-check
import { managerRequest, errorResponse } from '../../utils/collect.js';

/**
 * 收文件管理入口（管理端：链接与收件箱管理；实现见 utils/collect.js 的 managerRequest）。
 * @param {any} context - Pages Functions 上下文
 * @returns {Promise<Response>} 管理端响应
 */
export async function onRequest(context) {
  try { return await managerRequest(context); } catch (error) { return errorResponse(error); }
}
