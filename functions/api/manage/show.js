// @ts-check
import { sanitizeShareText } from '../../utils/share-options.js';
import {
  SHOW_WRITE_LIMIT, guardedShowPublish, showCursor, showFiles, showJson, showKind, showPage, showReady,
} from '../../utils/show.js';

/**
 * 标签归一化（NFKC、全角 # 去掉、空白折叠、截断到 40 字符；非字符串返回空串）。
 * @param {unknown} value - 原始标签值
 * @returns {string}
 */
function normalizeTag(value) {
  if (typeof value !== 'string') return '';
  return sanitizeShareText(value.normalize('NFKC').trim().replace(/^#+/, '').replace(/\s+/gu, ' '), 40);
}

const notConfigured = () => showJson({ error: 'Show 需要绑定 D1 数据库（DB）。' }, 503);

/**
 * GET /api/manage/show → 分页列出 Show 作品（管理端；未就绪时 503）。
 * @param {{ request: Request, env: any }} context - Pages Function 上下文
 * @returns {Promise<Response>} `{items, next}` 列表 JSON
 */
export async function onRequestGet({ request, env }) {
  const before = showCursor(request);
  if (Number.isNaN(before)) return showJson({ error: '无效的翻页参数' }, 400);
  if (!await showReady(env)) return notConfigured();
  return showJson(await showPage(env, before, true));
}

/**
 * POST /api/manage/show → 发布 / 编辑 / 删除 Show 作品（管理端；同源校验）。
 * @param {{ request: Request, env: any }} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{added, existing, rejected}` 或 `{ok: true}`；参数错误 400，未就绪 503
 */
export async function onRequestPost({ request, env }) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return showJson({ error: '请求来源无效' }, 403);
  if (!await showReady(env)) return notConfigured();

  let body;
  try {
    body = await request.json();
  } catch {
    return showJson({ error: '无法读取发布请求' }, 400);
  }
  if (body?.action === 'edit' || body?.action === 'remove') {
    const { action, id } = body;
    if (!Number.isSafeInteger(id) || id <= 0) return showJson({ error: '作品编号无效' }, 400);

    if (action === 'remove') {
      await env.DB.prepare('DELETE FROM show_entries WHERE id = ?').bind(id).run();
      return showJson({ ok: true });
    }

    const title = sanitizeShareText(body.title, 120);
    const caption = sanitizeShareText(body.caption, 800);
    const tag = body.tag === undefined ? null : normalizeTag(body.tag);
    const saved = await env.DB.prepare(
      'UPDATE show_entries SET title = ?, caption = ?, tag = COALESCE(?, tag) WHERE id = ? RETURNING tag'
    ).bind(title, caption, tag, id).first();
    return saved ? showJson({ ok: true, title, caption, tag: saved.tag }) : showJson({ error: '作品已移出 Show' }, 404);
  }

  const entries = Array.isArray(body?.entries) ? body.entries
    : Array.isArray(body?.keys) ? body.keys.map(key => ({ key })) : [];
  if (!['publish','publish-indexed'].includes(body?.action) || !entries.length || entries.length > SHOW_WRITE_LIMIT ||
      entries.some(entry => typeof entry?.key !== 'string' || !entry.key.trim() || entry.key.length > 512 ||
        (entry.title !== undefined && typeof entry.title !== 'string'))) {
    return showJson({ error: '请选择要发布的图片或视频' }, 400);
  }
  const titles = new Map(entries.map(entry => [entry.key, sanitizeShareText(entry.title, 120)]));
  const keys = [...titles.keys()];
  const tag = normalizeTag(body.tag);
  // Older deployments reject this action, instead of silently ignoring a new ifMatch field.
  if(body.action==='publish-indexed'||Object.hasOwn(body,'ifMatch')) {
    if(entries.length!==1)return showJson({error:'带来源核对的发布只能选择一个作品。'},400);
    return guardedShowPublish(env,keys[0],titles.get(keys[0]),tag,body.ifMatch);
  }
  const files = await showFiles(env, keys);
  const accepted = keys.filter(key => showKind(key, files.get(key)));
  const timestamp = Date.now();
  let added = 0;
  if (accepted.length) {
    const statements = accepted.map(key => env.DB.prepare(
      'INSERT INTO show_entries (file_key, published_at, title, tag) VALUES (?, ?, ?, ?) ON CONFLICT(file_key) DO NOTHING'
    ).bind(key, timestamp, titles.get(key), tag));
    const results = await env.DB.batch(statements);
    added = results.reduce((sum, result) => sum + (result.meta?.changes || 0), 0);
  }
  return showJson({ added, existing: accepted.length - added, rejected: keys.length - accepted.length });
}
