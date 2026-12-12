// @ts-check
import { deriveIndexId } from './file-record.js';
import { inferFileType } from './file-type.js';
import { isD1Enabled, rowToRecord } from './metadata-d1.js';
import { ensureSchema } from './schema.js';

/** @typedef {import('./metadata-d1.js').FileMetadata} FileMetadata */

export const SHOW_WRITE_LIMIT = 24;
const PAGE_SIZE = 12;

/**
 * @param {unknown} data
 * @param {number} [status]
 * @returns {Response}
 */
export function showJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/**
 * @param {any} env - Pages 运行时绑定
 * @returns {Promise<boolean>}
 */
export async function showReady(env) {
  if (!isD1Enabled(env)) return false;
  return (await ensureSchema(env)).ok;
}

/**
 * @param {Request} request
 * @returns {number | null}
 */
export function showCursor(request) {
  const raw = new URL(request.url).searchParams.get('before');
  if (raw === null) return null;
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : NaN;
}

// Old records may store the disabled quota as an empty string or an integer-string zero.
// Positive quotas and malformed values are never proof of unrestricted public exhibition.
/** @param {unknown} value */
function unlimitedDownloads(value){
  return value==null || value==='' || value===0 || (typeof value==='string' && /^0+$/.test(value.trim()));
}

/**
 * @param {string} key
 * @param {FileMetadata | null | undefined} metadata
 * @returns {'image' | 'video' | null}
 */
export function showKind(key, metadata) {
  if (!metadata || metadata.folderMarker || key.startsWith('folder:')) return null;
  if (!['none', 'white', 'whitelist'].includes(String(metadata.ListType || 'None').toLowerCase())) return null;
  if (metadata.sharePasswordHash || Number(metadata.shareExpiresAt) > 0 || !unlimitedDownloads(metadata.shareMaxDownloads)) return null;
  if (/\.svgz?$/i.test(key) || /\.svgz?$/i.test(metadata.fileName || '') || /svg/i.test(metadata.mime || '')) return null;
  const kind = inferFileType(key, metadata);
  return kind === 'image' || kind === 'video' ? kind : null;
}

/** A native selection is strictly D1-only. This number is a precondition, not a credential.
 * @param {any} row @returns {number|null} */
export function nativeShowVersion(row) {
  if(!row || row.is_folder || row.trashed_at!=null || !row.kv_key || !row.file_name || row.id!==deriveIndexId(row.kv_key) ||
    !Number.isSafeInteger(row.uploaded_at) || !Number.isSafeInteger(row.file_size) || row.file_size<=0 ||
    !Number.isSafeInteger(row.updated_at??0) || (row.updated_at??0)<0)return null;
  if(row.storage_extra){try{const extra=JSON.parse(row.storage_extra);if(!extra||typeof extra!=='object'||Array.isArray(extra))return null;}catch{return null;}}
  const m=rowToRecord(row)?.metadata;
  if(!m || m.trashedAt || m.sharePasswordSalt || m.fileName!==row.file_name || (m.folderPath||'')!==(row.folder_path||'') ||
     !showKind(row.kv_key,m))return null;
  return row.updated_at??0;
}
// Compare the exact server-observed fields again inside the write, including fields in legacy JSON
// that can override display or access metadata. No locator, credential or digest leaves the database.
const guardFields=['id','kv_key','file_name','folder_path','uploaded_at','file_size','updated_at','is_folder','trashed_at','storage',
  'storage_key','storage_extra','mime','content_sha','list_type','share_password_salt','share_password_hash','share_expires_at','share_max_downloads'];
const predicate=guardFields.map(k=>'f.'+k+' IS ?').join(' AND ');
/** @param {any} env @param {string} key @param {string} title @param {string} tag @param {any} m @returns {Promise<Response>} */
export async function guardedShowPublish(env,key,title,tag,m) {
  const changed=()=>showJson({error:'文件或公开资格已变动，请重新选择。'},409);
  const safe=(/** @type {unknown} */ x,/** @type {number} */ cap)=>typeof x==='string' && x.length<=cap && !/[\x00-\x1f\x7f]/u.test(x);
  if(!m || !safe(m.id,1024) || !m.id || !safe(m.fileName,1024) || !m.fileName || !safe(m.folder,1024) ||
    !Number.isSafeInteger(m.size)||m.size<=0||!Number.isSafeInteger(m.at)||m.at<0||!Number.isSafeInteger(m.version)||m.version<0)
    return showJson({error:'作品来源核对参数无效。'},400);
  const row=await env.DB.prepare('SELECT * FROM files WHERE id=? AND kv_key=?').bind(m.id,key).first();
  if(!row || nativeShowVersion(row)!==m.version || row.file_name!==m.fileName || (row.folder_path||'')!==m.folder ||
    row.file_size!==m.size || row.uploaded_at!==m.at)return changed();
  const args=guardFields.map(k=>row[k]??null);
  const result=await env.DB.prepare('INSERT INTO show_entries(file_key,published_at,title,tag) SELECT f.kv_key,?,?,? FROM files f WHERE '+
    predicate+' ON CONFLICT(file_key) DO NOTHING').bind(Date.now(),title,tag,...args).run();
  if(result?.meta?.changes===1)return showJson({added:1,existing:0,rejected:0});
  if(result?.meta?.changes!==0)return showJson({error:'未收到可确认的发布回执。'},503);
  const already=await env.DB.prepare('SELECT 1 AS present FROM files f JOIN show_entries s ON s.file_key=f.kv_key WHERE '+predicate).bind(...args).first();
  return already?showJson({added:0,existing:1,rejected:0}):changed();
}

// Prefer the current file index. Old records that exist only in KV are looked up by exact key.
/**
 * @param {any} env - Pages 运行时绑定
 * @param {string[]} keys
 * @returns {Promise<Map<string, FileMetadata | null>>}
 */
export async function showFiles(env, keys) {
  if (!keys.length) return new Map();
  const ids = [...new Set(keys.map(key => deriveIndexId(key)))];
  const { results = [] } = await env.DB.prepare(
    `SELECT * FROM files WHERE id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).all();
  const index = new Map(results.map(row => [row.id, row]));
  /** @type {Array<[string, FileMetadata | null]>} */
  const entries = await Promise.all(keys.map(async key => {
    const row = index.get(deriveIndexId(key));
    if (row) {
      return [key, !row.is_folder && !row.trashed_at && (row.kv_key || row.id) === key ? rowToRecord(row).metadata : null];
    }
    const legacy = await env.img_url?.getWithMetadata(key);
    return [key, legacy?.metadata?.trashedAt ? null : legacy?.metadata || null];
  }));
  return new Map(entries);
}

/**
 * @typedef {object} ShowItem
 * @property {number} id
 * @property {'image' | 'video' | null} kind
 * @property {string} title
 * @property {string} caption
 * @property {string} tag
 * @property {number} publishedAt
 * @property {string} [src]
 * @property {string} [fileName]
 * @property {string} [fileKey]
 * @property {string} [customTitle]
 */

/**
 * @param {any} env - Pages 运行时绑定
 * @param {number | null} before
 * @param {boolean} [admin]
 * @param {number} [pageSize]
 * @returns {Promise<{items: ShowItem[], next: number | null}>}
 */
export async function showPage(env, before, admin = false, pageSize = PAGE_SIZE) {
  const limit = Number.isInteger(pageSize) && pageSize >= 6 && pageSize <= 36 ? pageSize : PAGE_SIZE;
  const { results = [] } = await env.DB.prepare(
    `SELECT id, file_key, published_at, title, caption, tag FROM show_entries
     ${before ? 'WHERE id < ?' : ''} ORDER BY id DESC LIMIT ?`
  ).bind(...(before ? [before] : []), limit + 1).all();
  const page = results.slice(0, limit);
  const files = await showFiles(env, page.map(row => row.file_key));
  const items = page.flatMap(row => {
    const metadata = files.get(row.file_key);
    const kind = showKind(row.file_key, metadata);
    if (!admin && !kind) return [];

    const fileName = metadata?.fileName || row.file_key;
    return [{
      id: row.id,
      kind,
      title: row.title || fileName.replace(/\.[^.]+$/, ''),
      caption: row.caption,
      tag: row.tag,
      publishedAt: row.published_at,
      ...(kind ? { src: '/file/' + encodeURIComponent(row.file_key), fileName } : {}),
      ...(admin ? { fileKey: row.file_key, fileName, customTitle: row.title } : {}),
    }];
  });
  return { items, next: results.length > limit ? page.at(-1).id : null };
}
