// @ts-check
/**
 * 隔空投送 —— 发端创建房间
 * POST /api/airdrop/create
 *
 * 成功返回 6 位连接码（给收端看）与发端凭证（给后续上传用）。
 * 连接码和凭证的分工见 utils/airdrop.js 顶部说明：一个负责「找到房间」，
 * 一个负责「证明你是房间里的人」。
 *
 * 本接口不设管理员鉴权 —— 隔空投送面向普通用户（是否对访客开放由
 * 后台的 guestAllowed 决定，即"访客能否发起"），门禁全部走 checkAirdropAccess。
 * 注意这是**发端**门禁：收端加入走的是 checkAirdropReceiveAccess（join.js），
 * 两者不应混用。
 */
import {
  checkAirdropAccess,
  createSession,
  resolveBackend,
  jsonResponse
} from '../../utils/airdrop.js';
import { getClientIp, fixedWindowRateLimit } from '../../utils/ratelimit.js';

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  // Keep the independent, short-window IP flood limit. The daily room
  // count is an authoritative D1 transaction below, not this process limit.
  const ip = getClientIp(request);
  const rl = await fixedWindowRateLimit({
    env,
    key: ip,
    namespace: 'airdrop-create',
    windowMs: 60 * 1000,
    max: 10
  });
  if (!rl.allowed) {
    return jsonResponse(
      { error: '创建投送过于频繁，请稍后再试。', code: 'RATE_LIMITED' },
      429,
      { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) }
    );
  }

  const gate = await checkAirdropAccess(request, env);
  if (gate.allowed === false) {
    return jsonResponse({ error: gate.reason, code: gate.code, requireLogin: gate.status === 401 }, gate.status);
  }

  const created = await createSession(env, request, gate);
  if (created.ok === false) {
    return jsonResponse({ error: created.error, code: created.code || 'CREATE_FAILED' }, created.status || 500);
  }

  const backend = resolveBackend(env);
  return jsonResponse({
    ok: true,
    code: created.code,
    senderToken: created.senderToken,
    expiresAt: created.expiresAt,
    pairingExpiresAt: created.pairingExpiresAt,
    ttlMinutes: gate.config.ttlMinutes,
    backend: backend.backend,
    backendLabel: backend.label,
    // 节点能力与管理配置取小：管理员能收紧，但不能超出节点本身的上限
    maxBytes: Math.min(backend.maxBytes, gate.config.maxFileSize)
  });
}
