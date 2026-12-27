// @ts-check
/**
 * 分享总览接口 —— `GET /api/manage/shares`
 *
 * 后台「分享管理」面板的数据来源：列出当前所有开启分享的文件，附带
 * 有效期、密码状态，供管理员监控与取消。
 *
 * ## KV 读预算
 *
 *
 *     没有「还剩几次」可显示，读它纯属浪费。
 *   · 读取**分批并发**（每批 20），避免文件多时一次性打出上百个并发
 *     请求把 KV 打到限流。
 *
 * ## 为什么不做服务端筛选/分页
 *
 * 与 `/api/manage/list` 保持一致：一次性返回全量，筛选与分页在前端做。
 * 分享条目通常远少于文件总数，而且管理员需要看到「总共有多少分享」这类
 * 汇总数字，分页反而让统计变复杂。
 *
 * 鉴权由 `functions/api/manage/_middleware.js` 统一完成，此处不重复。
 *
 * @module api/manage/shares
 */

import { listNormalizedFiles } from '../../utils/file-list.js';
import { listSharedRecords } from '../../utils/file-record.js';
import { buildShareRecord, hasActiveShare } from '../../utils/share-options.js';
import { handleApiPreflight } from '../../utils/cors.js';
import { d1Unavailable, isD1Required } from '../../utils/d1-authority.js';

/**
 * 分享列表响应的载荷；stats 只在 includeStats 开启时附加。
 * @typedef {object} ShareListPayload
 * @property {boolean} success
 * @property {Array<ReturnType<typeof buildShareRecord>>} shares
 * @property {number} count
 * @property {string} [source]
 * @property {ReturnType<typeof computeShareStats>} [stats]
 */

/** 计数读取的并发批大小（仅 KV 兜底路径使用）。 */

/**
 * @param {any} context - Pages Function 上下文（request / env）
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const { request, env } = context;

  // 走统一白名单：管理接口不该对任意来源开放跨域预检
  if (request.method === 'OPTIONS') return handleApiPreflight(request, env);
  if (request.method !== 'GET') {
    return jsonResponse({ success: false, error: 'Method not allowed. Use GET.' }, 405);
  }
  if (!env?.img_url) {
    return jsonResponse({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const url = new URL(request.url);
  // `includeStats=0` 可跳过汇总计算（前端若要自行统计）
  const includeStats = !['0', 'false', 'no'].includes(
    String(url.searchParams.get('includeStats') || '').toLowerCase()
  );

  try {
    const d1 = await listSharedRecords(env);
    if (!d1.disabled) {
      const shares = d1.files.map(item => buildShareRecord(item.metadata, item.name));
      /** @type {ShareListPayload} */
      const payload = { success: true, shares, count: shares.length, source: 'd1' };
      if (includeStats) payload.stats = computeShareStats(shares);
      return jsonResponse(payload);
    }

    // ========================================================================
    // 路径 B：KV 兜底（原有逻辑）
    // ========================================================================
    if (await isD1Required(env).catch(() => { throw d1Unavailable(); })) throw d1Unavailable();
    const files = await listNormalizedFiles(env);

    // 只保留真正开启分享的条目。
    // 注意用 hasActiveShare 而非「有任一 share 字段」：revoke 之后残留的
    // shareDownloadCount 不应让条目继续出现在分享列表里。
    const sharedFiles = files.filter((file) => hasActiveShare(file.metadata || {}));

    // 按上传时间倒序，与文件列表的默认排序一致
    sharedFiles.sort(
      (a, b) => Number(b.metadata?.TimeStamp || 0) - Number(a.metadata?.TimeStamp || 0)
    );

    const shares = sharedFiles.map(file => buildShareRecord(file.metadata, file.name));
    /** @type {ShareListPayload} */
    const payload = { success: true, shares, count: shares.length };
    if (includeStats) payload.stats = computeShareStats(shares);
    return jsonResponse(payload);
  } catch (error) {
    if (error?.code === 'D1_UNAVAILABLE') {
      return jsonResponse({ success: false, code: 'D1_UNAVAILABLE', error: '分享索引暂时不可用，请重新加载。' }, 503);
    }
    console.error('Failed to list shares:', error);
    return jsonResponse({ success: false, error: error?.message || 'Unknown error' }, 500);
  }
}

/**
 * 汇总统计，供面板顶部的概览卡片使用。
 * @param {Array<ReturnType<typeof buildShareRecord>>} shares - `buildShareRecord()` 产出的记录数组。
 * @returns {{total: number, active: number, expired: number, passwordProtected: number}}
 */
function computeShareStats(shares) {
  const expired = shares.filter(share => share.expired).length;
  return {
    total: shares.length,
    active: shares.length - expired,
    expired,
    passwordProtected: shares.filter(share => share.passwordProtected).length,
  };
}

/**
 * @param {unknown} body
 * @param {number} [status]
 * @returns {Response}
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    },
  });
}
