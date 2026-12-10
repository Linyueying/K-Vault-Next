// @ts-check
import { onRequest as fileInfoInternal } from '../../../file-info/[[path]].js';
import { apiError, apiSuccess, decodePathParam } from '../../../../utils/api-v1.js';

/**
 * file-info 内部端点返回的载荷（file-info/[[path]].js 的 FileInfoPayload；
 * contentType 仅为防御性读取，内部端点并不返回该字段）。
 * @typedef {{
 *   key?: string, fileId?: string, fileName?: string, originalName?: string|null,
 *   fileSize?: string|number, contentType?: string, storageType?: string,
 *   uploadTime?: string|number|null
 * }} FileInfoPayload
 */

/**
 * 对外映射后的文件信息（v1 的 file 字段）。
 * @typedef {{
 *   id: string, name: string, size: number, type: string, storage: string,
 *   uploadedAt: string|null, raw: FileInfoPayload
 * }} MappedFileInfo
 */

/**
 * 把内部 file-info 载荷映射为 v1 对外形状（缺字段时回落空串 / 0 / null）。
 * @param {FileInfoPayload} [payload] - 内部载荷，默认空对象
 * @returns {MappedFileInfo}
 */
function mapFileInfo(payload = {}) {
  const fileName = payload.fileName || payload.originalName || payload.fileId || '';
  return {
    id: payload.key || payload.fileId || '',
    name: fileName,
    size: Number(payload.fileSize || 0),
    type: payload.contentType || '',
    storage: payload.storageType || 'telegram',
    uploadedAt: payload.uploadTime ? new Date(Number(payload.uploadTime)).toISOString() : null,
    raw: payload,
  };
}

/**
 * 从路由参数解析文件 id（[[path]] 多层路径会解析成数组，先 join 再解码）。
 * @param {any} params - 路由参数
 * @returns {string} 解码后的文件 id
 */
function resolveFileId(params) {
  const raw = params?.path ?? params?.id;
  const joined = Array.isArray(raw) ? raw.join('/') : (raw || '');
  return decodePathParam(joined);
}

/**
 * GET /api/v1/file/.../info → 读一个文件的元数据（委托给内部 file-info 端点再映射）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{file}`；非 GET 405，id 为空 400，不存在 404，其余失败按内部状态码回 FILE_INFO_FAILED
 */
export async function onRequest(context) {
  if (context.request.method !== 'GET') {
    return apiError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  }

  const id = resolveFileId(context.params);
  if (!id) {
    return apiError('VALIDATION_ERROR', 'File id is required.', 400);
  }

  const response = await fileInfoInternal({
    ...context,
    params: {
      ...(context.params || {}),
      path: id,
      id,
    },
  });

  let payload = null;
  try {
    payload = await response.clone().json();
  } catch {
    payload = null;
  }

  if (!response.ok || payload?.success === false || payload?.error) {
    if (response.status === 404) {
      return apiError('FILE_NOT_FOUND', 'File not found.', 404);
    }
    return apiError(
      'FILE_INFO_FAILED',
      payload?.message || payload?.error || 'Failed to get file info.',
      response.status || 500
    );
  }

  return apiSuccess({
    file: mapFileInfo(payload || {}),
  });
}