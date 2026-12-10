// @ts-check
/**
 * Unified API CORS (requirement #3).
 *
 * - API_CORS_ORIGINS: comma-separated origin whitelist. "*" allows any origin
 *   (without credentials). Unset/empty = same-origin only (no ACAO header).
 * - Preflight OPTIONS always answers 204 without requiring a Bearer token.
 * - /api/admin/** is never opened for cross-origin access.
 */

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
// Mcp-Session-Id / MCP-Protocol-Version 是 MCP (Streamable HTTP) 客户端会带的头。
// 本项目 MCP 端点是无状态的（不分配 session），因此**不使用** Mcp-Session-Id，
// 但浏览器内的 MCP 客户端仍可能主动发送它：预检若不放行，浏览器会直接拦掉
// 真正的 POST，表现为「明明服务端没问题却跨域失败」。
//
// 加进这份全局常量而不是给 handleApiPreflight 加参数，是因为该函数签名是
// (request, env)，多传一个参会被静默忽略。对已有端点而言这是**超集**，
// 只放宽预检声明、不改变任何既有行为。
const ALLOWED_HEADERS = 'Authorization, Content-Type, Accept, Range, Idempotency-Key, X-KVault-Client, Mcp-Session-Id, MCP-Protocol-Version';
const MAX_AGE = '86400';

import { getCorsConfigResolved, parseOriginsFromString } from './runtime-config.js';

/**
 * 从环境变量解析 CORS 来源白名单（逗号分隔）。
 *
 * @param {Record<string, unknown> | null | undefined} env - Pages 环境
 * @returns {string[]} 去空白后的来源列表；未配则为空数组
 */
export function parseCorsOrigins(env) {
  return parseOriginsFromString(env?.API_CORS_ORIGINS);
}

/**
 * 解析本次请求的 CORS 响应头。
 *
 * 白名单来源为「运行时配置（KV）> 环境变量 API_CORS_ORIGINS」，
 * 因此在后台改完即刻生效，不必改环境变量重新部署。
 *
 * @param {Request} request - 本次请求（只读 Origin 头）
 * @param {Record<string, unknown> | null | undefined} env - Pages 环境
 * @returns {Promise<Record<string, string>>} CORS 响应头（未命中白名单时不含 ACAO）
 */
export async function resolveCorsHeaders(request, env) {
  /** @type {Record<string, string>} */
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': ALLOWED_METHODS,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Max-Age': MAX_AGE,
  };

  const origin = String(request.headers.get('Origin') || '').trim();
  if (!origin) return headers;

  // getRuntimeConfig 的返回类型是宽泛的 object；cors 组 normalize 后必有 origins。
  const { origins: whitelist } = /** @type {{ origins: string[] }} */ (await getCorsConfigResolved(env));
  if (whitelist.includes('*')) {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }
  if (whitelist.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    return headers;
  }
  // Origin not whitelisted: no ACAO header -> browser blocks the response.
  return headers;
}

/**
 * 处理 API 预检请求：始终返回 204，无需 Bearer token。
 *
 * @param {Request} request - 预检请求
 * @param {Record<string, unknown> | null | undefined} env - Pages 环境
 * @returns {Promise<Response>} 204 空响应（带 CORS 头）
 */
export async function handleApiPreflight(request, env) {
  return new Response(null, {
    status: 204,
    headers: await resolveCorsHeaders(request, env),
  });
}
