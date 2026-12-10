// @ts-check
/**
 * 隔空投送 —— 完成确认
 * POST /api/airdrop/complete   { code, token }
 *
 * 由收端在读完全部文件、发起保存并逐个确认后调用。这一刻同时做两件事：
 *   1. 房间进入 done，发端轮询到之后播放"已送达"
 *   2. 删除中转节点上的所有临时文件
 *
 * 只允许收端调用：如果发端也能点"完成"，就会出现收端还在下载、文件
 * 却已被删除的竞态，而这种错误在界面上表现为"下载到一半断了"，很难归因。
 */
import {
  getSessionForDelivery,
  roleOf,
  markCompleted,
  markStatCompleted,
  cleanupAirdropTempFiles,
  jsonResponse
} from '../../utils/airdrop.js';
import { getClientIp } from '../../utils/ratelimit.js';

/** 完成确认请求体（两字段缺一不可，见下方的 BAD_PARAMS）。 @typedef {{code?: unknown, token?: unknown}} AirdropCompleteBody */

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = /** @type {AirdropCompleteBody} */ (await request.json());
  } catch {
    return jsonResponse({ error: '请求体必须是 JSON。', code: 'BAD_BODY' }, 400);
  }

  const code = String(body?.code || '').trim().toUpperCase();
  const token = String(body?.token || '').trim();
  if (!code || !token) {
    return jsonResponse({ error: '缺少 code 或 token。', code: 'BAD_PARAMS' }, 400);
  }

  // 与 download 相同的宽限语义：收端把文件都取完了才来调 complete，
  // 若此刻刚好跨过 expires_at 而用严格 getSession 拒掉，最终文件已经在
  // 收端本地、发端却永远等不到"已送达"，是最冤的一种失败。
  const session = await getSessionForDelivery(env, code);
  if (!session) {
    return jsonResponse({ error: '房间不存在或已过期。', code: 'EXPIRED' }, 404);
  }
  if (roleOf(session, token) !== 'receiver') {
    return jsonResponse({ error: '只有接收方可以确认完成。', code: 'FORBIDDEN' }, 403);
  }
  if (session.status === 'done') {
    return jsonResponse({ ok: true, already: true });
  }
  if (session.status !== 'uploaded') {
    return jsonResponse({ error: '文件尚未送达中转节点。', code: 'NOT_READY' }, 409);
  }
  const completed = await markCompleted(env, session);
  if (!completed) {
    const current = await getSessionForDelivery(env, code);
    if (current?.status === 'done' && roleOf(current, token) === 'receiver') {
      return jsonResponse({ ok: true, already: true });
    }
    return jsonResponse({ error: '还有文件未接收完成。', code: 'NOT_READY' }, 409);
  }

  await markStatCompleted(env, code, session.created_at, getClientIp(request), completed.completed_at);
  // 先置状态再删文件：即使删除失败，房间也已经是正确的终态，
  // 收端不会因此卡在"等待下载"里
  await cleanupAirdropTempFiles(env, code);

  return jsonResponse({ ok: true, code, completedAt: completed.completed_at });
}
