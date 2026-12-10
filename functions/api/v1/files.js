// @ts-check
import { onRequest as listFilesInternal } from '../manage/list.js';
import { apiError, apiSuccess } from '../../utils/api-v1.js';

/**
 * 列表项元数据（manage/list.js 经 listFilesPage 取回的 keys 项；mapFileItem 读 fileName/fileSize/TimeStamp/folderPath，
 * normalizeStorageType 另读 storageType/storage）。
 * @typedef {{
 *   fileName?: string, fileSize?: string|number, TimeStamp?: string|number, folderPath?: string,
 *   storageType?: string, storage?: string
 * }} FileListMetadata
 */

/**
 * manage/list.js 返回的 keys 项（输入契约型：字段全可选，mapFileItem 防御性读取）。
 * @typedef {{ name?: string, metadata?: FileListMetadata }} FileListItem
 */

/**
 * manage/list.js 返回的列表载荷（v1/files.js 只读 keys / cursor / list_complete / pageCount / stats.total）。
 * @typedef {{
 *   keys?: Array<FileListItem>, cursor?: string|null, list_complete?: boolean,
 *   pageCount?: string|number, stats?: { total?: number }
 * }} FileListPayload
 */

/**
 * 对外映射后的文件项（v1 的 files 数组元素）。
 * @typedef {{
 *   id: string, name: string, size: number, type: string, storage: string,
 *   uploadedAt: string|null, folderPath: string
 * }} MappedFileItem
 */

/**
 * 按 key 前缀或元数据显式字段归一化存储后端名（无显式字段时默认 telegram）。
 * @param {string} [name] - 文件 key
 * @param {FileListMetadata} [metadata] - 文件元数据
 * @returns {string}
 */
function normalizeStorageType(name = '', metadata = {}) {
  const explicit = metadata.storageType || metadata.storage;
  if (explicit) return String(explicit).toLowerCase();
  const keyName = String(name || '');
  if (keyName.startsWith('r2:')) return 'r2';
  if (keyName.startsWith('s3:')) return 's3';
  if (keyName.startsWith('discord:')) return 'discord';
  if (keyName.startsWith('hf:')) return 'huggingface';
  if (keyName.startsWith('webdav:')) return 'webdav';
  if (keyName.startsWith('github:')) return 'github';
  return 'telegram';
}

/**
 * 按扩展名归一化 MIME 类型（未知扩展回落 application/octet-stream）。
 * @param {string} [name] - 文件名
 * @returns {string}
 */
function normalizeMimeType(name = '') {
  const extension = String(name || '').split('.').pop()?.toLowerCase() || '';
  const map = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    pdf: 'application/pdf',
    txt: 'text/plain',
    json: 'application/json',
    zip: 'application/zip',
  };
  return map[extension] || 'application/octet-stream';
}

/**
 * 把内部列表项映射为 v1 对外形状（缺字段时回落空串 / 0 / null）。
 * @param {FileListItem|undefined} item - 内部列表项
 * @returns {MappedFileItem}
 */
function mapFileItem(item) {
  const metadata = item?.metadata || {};
  const uploadTimestamp = Number(metadata.TimeStamp || 0);
  return {
    id: item?.name || '',
    name: metadata.fileName || item?.name || '',
    size: Number(metadata.fileSize || 0),
    type: normalizeMimeType(metadata.fileName || item?.name || ''),
    storage: normalizeStorageType(item?.name || '', metadata),
    uploadedAt: uploadTimestamp > 0 ? new Date(uploadTimestamp).toISOString() : null,
    folderPath: metadata.folderPath || '',
  };
}

/**
 * GET /api/v1/files → 分页列出文件（委托给内部 manage/list 端点再映射；total 优先取 stats.total）。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>} 成功返回 `{files, pagination}`；内部失败按内部状态码回 FILES_LIST_FAILED
 */
export async function onRequestGet(context) {
  const response = await listFilesInternal(context);

  if (!response.ok) {
    let message = 'Failed to list files.';
    try {
      const payload = await response.clone().json();
      message = payload?.error || payload?.message || message;
    } catch {
      // keep fallback
    }
    return apiError('FILES_LIST_FAILED', message, response.status || 500);
  }

  /** @type {FileListPayload} */
  let payload;
  try {
    payload = await response.json();
  } catch {
    return apiError('FILES_LIST_FAILED', 'Invalid list response.', 502);
  }

  const totalFromStats = Number(payload?.stats?.total);
  const fallbackTotal = Number(payload?.pageCount || payload?.keys?.length || 0);

  return apiSuccess({
    files: (payload?.keys || []).map(mapFileItem),
    pagination: {
      cursor: payload?.cursor || null,
      listComplete: Boolean(payload?.list_complete),
      pageCount: Number(payload?.pageCount || 0),
      total: Number.isFinite(totalFromStats) && totalFromStats >= 0 ? totalFromStats : fallbackTotal,
    },
  });
}

/**
 * /api/v1/files 的入口：只接受 GET，其余方法 405。
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  if (context.request.method !== 'GET') {
    return apiError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  }
  return onRequestGet(context);
}
