// @ts-check
import { visitorRequest, errorResponse } from '../utils/collect.js';

/**
 * 收文件访客入口（公开投递：提交文件、查状态；实现见 utils/collect.js 的 visitorRequest）。
 * @param {any} context - Pages Functions 上下文
 * @returns {Promise<Response>} 访客投递响应
 */
export async function onRequest(context) {
  try { return await visitorRequest(context); } catch (error) { return errorResponse(error); }
}
