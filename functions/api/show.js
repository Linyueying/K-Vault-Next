// @ts-check
import { getShowConfigResolved } from '../utils/runtime-config.js';
import { showCursor, showJson, showPage, showReady } from '../utils/show.js';

/**
 * Show 公开影像展配置（runtime-config.js 的 show 组：fromEnv 与 normalizeShowConfig 均返回这 10 个字段；source 为 'kv'|'env'）。
 * @typedef {{
 *   enabled: boolean, style: string, title: string, eyebrow: string, intro: string,
 *   pageSize: number, showShareButton: boolean, showTagFilter: boolean,
 *   showCaptions: boolean, allowDownload: boolean, source: 'kv'|'env'
 * }} ShowConfig
 */

/**
 * Show 公开展（分页列出公开影像；未启用时返回空列表，未就绪时返回 503）。
 * @param {{ request: Request, env: any }} context - Pages Functions 上下文
 * @returns {Promise<Response>} Show 列表 JSON
 */
export async function onRequestGet({ request, env }) {
  const before = showCursor(request);
  if (Number.isNaN(before)) return showJson({ error: '无效的翻页参数' }, 400);
  try {
    const cfg = /** @type {ShowConfig} */ (await getShowConfigResolved(env));
    const settings = {
      enabled: cfg.enabled !== false,
      style: cfg.style,
      title: cfg.title,
      eyebrow: cfg.eyebrow,
      intro: cfg.intro,
      pageSize: cfg.pageSize,
      showShareButton: cfg.showShareButton !== false,
      showTagFilter: cfg.showTagFilter !== false,
      showCaptions: cfg.showCaptions !== false,
      allowDownload: cfg.allowDownload === true,
    };
    if (!settings.enabled) {
      return showJson({ disabled: true, items: [], next: null, settings });
    }
    if (!await showReady(env)) return showJson({ error: 'Show 暂不可用', settings }, 503);
    const page = await showPage(env, before, false, settings.pageSize);
    return showJson({ ...page, settings });
  } catch (error) {
    console.error('Show list failed:', error);
    return showJson({ error: '暂时无法读取 Show' }, 503);
  }
}
