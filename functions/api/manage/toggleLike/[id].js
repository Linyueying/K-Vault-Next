// @ts-check
import { d1Unavailable, isD1Required } from '../../../utils/d1-authority.js';
import { toggleFileLikeD1 } from '../../../utils/metadata-d1.js';
﻿import { getRecordWithKey as findRecordWithKey, deriveIndexId, putKvFileMetadata, registerFileRecord } from '../../../utils/file-record.js';

/**
 * 从路由参数取文件 id（解码失败时保留原值）。
 * @param {string} raw - 原始路由参数
 * @returns {string}
 */
function decodeFileId(raw) {
  try {
    return decodeURIComponent(raw || '');
  } catch {
    return String(raw || '');
  }
}

// 记录定位统一走 utils/file-record.js（索引加速，行为与原有本地实现一致）
/**
 * 定位文件记录（跳过缓存，读最新状态；返回 `{record, kvKey}`，record 为 null 表示未命中）。
 * @param {any} env - Pages 运行时绑定
 * @param {string} fileId - 文件 id
 * @returns {Promise<import('../../../utils/file-record.js').FileLookup>}
 */
function getRecordWithKey(env, fileId) {
  return findRecordWithKey(env, fileId, { fresh: true });
}

/**
 * 统一的 JSON 响应。
 * @param {any} body - 响应体
 * @param {number} [status] - HTTP 状态码，默认 200
 * @returns {Response}
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** D1 是否可用（绑定名 DB）。
 * @param {any} env - Pages 运行时绑定
 * @returns {boolean}
 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

/**
 * POST /api/manage/toggleLike/:id → 权威 D1 原子切换收藏；接管前保留旧 KV 兼容。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{success: true, liked, key}`；未找到 404，未绑 KV 500
 */
export async function onRequest(context) {
  const { params, env } = context;

  if (!env.img_url) {
    return jsonResponse({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const fileId = decodeFileId(params.id);
  const unconfirmed = () => new Response(JSON.stringify({
    success: false,
    error: 'D1_UNAVAILABLE',
    message: '收藏结果未确认，请刷新列表核对后再操作。',
  }), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

  let authoritative;
  try {
    authoritative = await isD1Required(env);
  } catch {
    return unconfirmed();
  }

  if (authoritative) {
    // Resolve the same historical alias to its primary key, without reading
    // and reconstructing the row before the atomic write.
    const id = deriveIndexId(fileId);
    let result;
    try { result = await toggleFileLikeD1(env, id); }
    catch { return unconfirmed(); }
    if (result.status === 404) {
      return jsonResponse({ success: false, error: `Image metadata not found for ID: ${fileId}` }, 404);
    }
    if (result.status !== 200 || deriveIndexId(result.key) !== id) return unconfirmed();
    return jsonResponse({ success: true, liked: result.liked, key: result.key });
  }

  // Migration-only compatibility: ordinary post-cutover requests never
  // reach the old read/UPSERT or legacy KV write below.
  const { record, kvKey } = await getRecordWithKey(env, fileId);

  if (!record?.metadata) {
    return jsonResponse({ success: false, error: `Image metadata not found for ID: ${fileId}` }, 404);
  }

  const metadata = {
    ...record.metadata,
    liked: !Boolean(record.metadata.liked),
  };

  // ---------- 路径 A：D1 ----------
  // 读侧 getRecordWithKey 是 D1 优先，所以这里必须同步写 D1 ——
  // 否则会出现「点赞成功但刷新列表还是未点赞」的静默不一致
  // （与 editName / move-folder 同类的问题）。
  if (isD1Enabled(env)) {
    // 用裸 ID 定位：D1 的 files.id 已剥离存储前缀，kvKey 直接当主键会更新 0 行。
    const id = deriveIndexId(kvKey || fileId);
    // 手里已有完整 metadata，走全字段 upsert（不发生 KV 回读）。
    const res = await registerFileRecord(env, kvKey, metadata, { indexId: id });
    if (res.ok) {
      await putKvFileMetadata(env, kvKey, metadata);
      return jsonResponse({ success: true, liked: metadata.liked, key: kvKey });
    }
    // D1 写失败 → 落到 KV 兜底，不让一次抖动阻断点赞
    console.warn('toggleLike: D1 write failed, falling back to KV:', res.error);
  }

  if (await isD1Required(env)) throw d1Unavailable();

  // ---------- 路径 B：KV 兜底 ----------
  await putKvFileMetadata(env, kvKey, metadata);

  return jsonResponse({ success: true, liked: metadata.liked, key: kvKey });
}
