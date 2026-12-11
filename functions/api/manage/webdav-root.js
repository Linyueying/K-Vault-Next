// @ts-check
import { isD1Enabled } from '../../utils/metadata-d1.js';
import {
  isDavFolderPath,
  listWebdavMountFolders,
  readWebdavMount,
  saveWebdavMount,
} from '../../utils/webdav-mount.js';

/**
 * 统一的 JSON 响应（不缓存）。
 * @param {any} body - 响应体
 * @param {number} [status] - HTTP 状态码，默认 200
 * @returns {Response}
 */
function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * 读当前挂载状态与可选根目录列表。
 * @param {any} env - Pages 运行时绑定
 * @returns {Promise<Response>} `{status, rootPath, folders}`（status 为 'unsupported'|'library'|'ready'|'missing'）
 */
async function settingsResponse(env) {
  const [mount, folders] = await Promise.all([readWebdavMount(env), listWebdavMountFolders(env)]);
  return json({ ...mount, folders });
}

/**
 * GET /api/manage/webdav-root → 当前 WebDAV 挂载根目录设置。
 * @param {{ env: any }} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestGet({ env }) {
  try {
    return await settingsResponse(env);
  } catch (error) {
    console.error('WebDAV mount settings read failed:', error?.message);
    return json({ error: '暂时无法读取 WebDAV 挂载根目录。' }, 503);
  }
}

/**
 * PUT /api/manage/webdav-root → 设置 WebDAV 挂载根目录（空串为清除）。
 * @param {{ request: Request, env: any }} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功时返回最新设置；根目录无效 400，目标文件夹不存在 409，未绑 D1 时 503
 */
export async function onRequestPut({ request, env }) {
  const body = await request.json().catch(() => null);
  const rootPath = body?.rootPath;
  if (rootPath !== '' && !isDavFolderPath(rootPath)) {
    return json({ error: '请选择有效的挂载根目录。' }, 400);
  }
  if (!isD1Enabled(env)) {
    return json({ error: '设置挂载根目录需要绑定 D1 文件数据库。' }, 503);
  }
  try {
    if (!(await saveWebdavMount(env, rootPath))) {
      return json({ error: '目标文件夹已不存在，请刷新后重新选择。' }, 409);
    }
    return await settingsResponse(env);
  } catch (error) {
    console.error('WebDAV mount settings save failed:', error?.message);
    return json({ error: '暂时无法保存 WebDAV 挂载根目录。' }, 503);
  }
}
