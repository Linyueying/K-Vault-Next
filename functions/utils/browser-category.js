// @ts-check
import { nativeShowVersion } from './show.js';
import { hasTelegramMigrationLocator } from './data-consistency-telegram.js';
import { STORAGE_MODES } from './storage-capabilities.js';
import { FILE_TYPES } from './file-type.js';
import { d1FileToKey } from './file-record.js';
import { isD1Required } from './d1-authority.js';
import { isD1Enabled } from './metadata-d1.js';
import { browserLegacyWhere, ensureSchema } from './schema.js';
import { normalizeFolderPath, normalizeKey, shouldIncludeKey } from './file-list.js';

const PAGE_SIZE = 200;
const noStore = { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' };
/** @typedef {{type:string, term:string, folder:string|null, favorite?:boolean,storage?:string}} FileQuery */

/** Only explicit scoped queries take this path. The existing unscoped /list API stays compatible.
 * @param {URLSearchParams} params @returns {FileQuery|null} */
export function browserFileQuery(params) {
  const type = params.get('type') || '';
  const raw = params.get('q') || '';
  const term = raw.trim().toLowerCase();
  const scope = params.get('scope');
  const favorites = params.getAll('favorite');
  const favorite = favorites[0] ?? null;
  if ((scope !== 'all' && scope !== 'folder') || (favorite !== null && favorite !== '1') || favorites.length > 1) return null;
  const rawStorage=params.getAll('storage');
  const value=String(rawStorage[0]||'').toLowerCase(),storage=value==='kv'?'telegram':value==='all'?'':value;
  if(rawStorage.length>1||(storage&&!STORAGE_MODES.includes(storage)))return null;
  return {type, term, ...(storage?{storage}:{}), folder: scope === 'folder' ? normalizeFolderPath(params.get('folder') || '') : null, ...(favorite === '1' ? {favorite:true} : {})};
}

/** Apply exactly the display-name and normalized metadata rules, including non-ASCII lowercasing.
 * @param {{name:string,metadata?:any}} entry @param {FileQuery} query */
function matchEntry(entry, {type, term, folder, favorite, storage}) {
  const data = entry.metadata || {};
  return (folder === null || data.folderPath === folder)
    && (!storage || storage===(data.storageType==='kv'?'telegram':data.storageType))
    && (!favorite || data.liked === true)
    && (!type || type === 'all' || type === data.fileType)
    && (!term || String(data.fileName || entry.name).toLowerCase().includes(term) || entry.name.toLowerCase().includes(term));
}

// Merge narrow, ordered ID streams before fetching any full records. NULL
// and '' are both root. Legacy rows may normalize into a different folder
// (including via storage_extra), so still run matchEntry on every candidate.
const activeIds = "SELECT id FROM files WHERE id > ? AND trashed_at IS NULL AND is_folder = 0 AND file_name != ''";
/** @param {any} db @param {string} folder @param {string} id */
function folderPage(db,folder,id) {
  const root = folder === '';
  return db.prepare(`WITH candidates AS (
      ${activeIds} AND folder_path = ?
      ${root ? 'UNION ' + activeIds + ' AND folder_path IS NULL' : ''}
      UNION SELECT id FROM files ${browserLegacyWhere} AND id > ? AND file_name != ''
      ORDER BY id LIMIT ?
    )
    SELECT f.* FROM candidates c JOIN files f ON f.id = c.id ORDER BY c.id`)
    .bind(id,folder,...(root ? [id] : []),id,PAGE_SIZE+1).all();
}

// Keep protection flags and edit fields. Provider locators, password material
// and multipart manifests are unnecessary on a workspace list or thumbnail.
/** @param {any} m */
function displayMetadata(m) {
  const {fileName,fileSize,TimeStamp,storageType,fileType,folderPath,liked,ListType,mime,mimeType,
    shareSlug,shareTitle,shareDescription,shareExpiresAt,shareMaxDownloads,trashedAt,folderMarker}=m;
  return {fileName,fileSize,TimeStamp,storageType,fileType,folderPath,liked,ListType,mime,mimeType,
    shareSlug,shareTitle,shareDescription,shareExpiresAt,shareMaxDownloads,trashedAt,folderMarker,
    ...(m.sharePasswordHash?{sharePasswordHash:true}:{}),...(m.sharePasswordSalt?{sharePasswordSalt:true}:{})};
}

/** Confirm the identity and display fields shared by both workspace reads.
 * Never let tolerant legacy defaults turn a partial D1 response into a file.
 * @param {any} page @param {number} limit @returns {any[]} */
export function workspaceRows(page,limit) {
  if (page?.success !== true || !Array.isArray(page.results) || page.results.length > limit) throw Error();
  const seen = new Set();
  for (const row of page.results) {
    if (typeof row?.id !== 'string' || !row.id || seen.has(row.id) ||
        (row.kv_key !== null && typeof row.kv_key !== 'string') ||
        typeof row.file_name !== 'string' || !row.file_name || !Number.isSafeInteger(row.uploaded_at) ||
        (row.folder_path !== null && typeof row.folder_path !== 'string') ||
        (row.storage_extra !== null && typeof row.storage_extra !== 'string')) throw Error();
    seen.add(row.id);
  }
  return page.results;
}

/** Return one bounded result page, never a global count. A sparse query may return zero
 * matches alongside a continuation; clients must not mistake it for a complete result.
 * @param {any} env @param {FileQuery} query @param {string} after
 * @param {boolean} [skipEmpty] For native Files, advance across at most two empty D1 pages.
 * @param {{requireD1?:boolean,workspace?:boolean}} [options] A bound ordinary route must not restart on KV.
 * The native workspace opts into folder keysets and display-only metadata.
 * @returns {Promise<Response>} */
export async function listBrowserQuery(env, query, after, skipEmpty = false, { requireD1 = false, workspace = false } = {}) {
  /** @param {object} data @param {number} [status] */
  const json = (data, status = 200) => Response.json(data, {status, headers:noStore});
  if ((query.type && query.type !== 'all' && !FILE_TYPES.some(value => value === query.type))
      || [...query.term].length > 240 || /[\x00-\x1f\x7f]/.test(query.term)
      || after.length > 4096 || (after && !/^[dk]:.+$/u.test(after))) {
    return json({error:'查询或分页参数无效。'}, 400);
  }
  const loadKV = async () => {
    if (after && !after.startsWith('k:')) return json({error:'分页游标已失效，请刷新。'},400);
    if (requireD1 || await isD1Required(env)) return json({error:'文件索引暂时不可用，请刷新后重试。'},503);
    const page = await env.img_url.list({limit:PAGE_SIZE, ...(after ? {cursor:after.slice(2)} : {})});
    const next = page.list_complete ? null : page.cursor;
    if (!page.list_complete && (!next || next === after.slice(2))) throw Error();
    const keys = page.keys.filter(shouldIncludeKey).map(normalizeKey)
      .filter((/** @type {{name:string,metadata?:any}} */ key) => matchEntry(key, query));
    return json({keys, after:next ? 'k:' + next : null});
  };
  if (after.startsWith('k:') || !isD1Enabled(env)) {
    try { return await loadKV(); } catch { return json({error:'文件列表暂时不可用，请刷新后重试。'},503); }
  }
  /** @param {string} cursor */
  const scan = async cursor => {
    const result = workspace && query.folder !== null ? await folderPage(env.DB, query.folder, cursor.slice(2)) : await env.DB.prepare(
      'SELECT * FROM files WHERE id > ? AND trashed_at IS NULL AND is_folder = 0 AND file_name != \'\' ORDER BY id LIMIT ?'
    ).bind(cursor.slice(2), PAGE_SIZE + 1).all();
    const rows = workspace ? workspaceRows(result,PAGE_SIZE+1) : result.results || [];
    const keys = rows.slice(0,PAGE_SIZE).flatMap((/** @type {import('./metadata-d1.js').D1FileRow} */ row) => {
      const item=normalizeKey(d1FileToKey(row));if(!matchEntry(item,query))return [];
      const version=['image','video'].includes(item.metadata.fileType)?nativeShowVersion(row):null;
      return [{name:item.name,metadata:workspace?displayMetadata(item.metadata):item.metadata,id:row.id,
        ...(workspace && row.updated_at != null ? {updatedAt:row.updated_at} : {}),
        ...(version!==null?{showVersion:version}:{}),...(hasTelegramMigrationLocator(row)?{r2MoveSource:true}:{})}];
    });
    return {keys, after:rows.length > PAGE_SIZE ? 'd:' + rows[PAGE_SIZE - 1].id : null};
  };
  let d1Started = false;
  try {
    if (!(await ensureSchema(env)).ok) throw Error();
    let page = await scan(after);
    d1Started = true;
    /** @type {string[]} */
    const skipped = [];
    // The ordinary browser and KV keep one page per request. Only combine
    // empty D1 pages: never delay a hit, change the matcher or truncate a page.
    while (skipEmpty && page.after) {
      const cursor = page.after;
      if (cursor.length > 4096 || !/^d:.+$/u.test(cursor) || cursor === after || skipped.includes(cursor)) throw Error();
      if (page.keys.length || skipped.length === 2) break;
      skipped.push(cursor);
      page = await scan(cursor);
    }
    return json(skipped.length ? {...page, skipped} : page);
  } catch {
    // Source changes must restart, never replay a D1 cursor against KV or return
    // a successful partial result if D1 is the authoritative index.
    if (!requireD1 && !after && !d1Started) {
      try { return await loadKV(); } catch { /* Return the same bounded failure below. */ }
    }
    return json({error:'文件索引暂时不可用，请刷新后重试。'},503);
  }
}
