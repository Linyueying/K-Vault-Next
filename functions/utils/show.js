// @ts-check
import { fileDownloadMode } from './file-delivery/metadata.js';
import { isD1Required } from './d1-authority.js';
import { deriveIndexId } from './file-record.js';
import { inferFileType } from './file-type.js';
import { isD1Enabled, metadataToColumns, rowToRecord } from './metadata-d1.js';
import { ensureSchema, inspectShowSource } from './schema.js';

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
  if (!isD1Enabled(env) || !(await ensureSchema(env)).ok) return false;
  try {
    return Object.values(await inspectShowSource(env)).every(value => value === true);
  } catch { return false; }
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
function disabledLimit(value){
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
  if (metadata.trashedAt || metadata.sharePasswordSalt || metadata.sharePasswordHash ||
      !disabledLimit(metadata.shareExpiresAt) || !disabledLimit(metadata.shareMaxDownloads)) return null;
  if (/\.svgz?$/i.test(key) || /\.svgz?$/i.test(metadata.fileName || '') || /svg/i.test(metadata.mime || '')) return null;
  const kind = inferFileType(key, metadata);
  return kind === 'image' || kind === 'video' ? kind : null;
}

/** @param {any} row @param {string} key @returns {FileMetadata|null} */
function indexedMetadata(row, key) {
  if (!row || row.id !== deriveIndexId(key) || (row.kv_key || row.id) !== key ||
      row.trashed_at != null || row.is_folder || row.purge_started || !row.file_name) return null;
  if (row.storage_extra) {
    try {
      const extra = JSON.parse(row.storage_extra);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return null;
    } catch { return null; }
  }
  const m = rowToRecord(row)?.metadata;
  if (!m || m.fileName !== row.file_name || (m.folderPath || '') !== (row.folder_path || '') ||
      !showKind(key, m) || !showKind(key, {fileName:row.file_name, mime:row.mime, ListType:row.list_type})) return null;
  return m;
}

/** A native selection is strictly D1-only. This number is a precondition, not a credential.
 * @param {any} row @returns {number|null} */
export function nativeShowVersion(row) {
  if(!row || row.is_folder || row.trashed_at!=null || !row.kv_key || !row.file_name || row.id!==deriveIndexId(row.kv_key) ||
    !Number.isSafeInteger(row.uploaded_at) || !Number.isSafeInteger(row.file_size) || row.file_size<=0 ||
    !Number.isSafeInteger(row.updated_at??0) || (row.updated_at??0)<0)return null;
  if (!indexedMetadata(row, row.kv_key)) return null;
  return row.updated_at??0;
}
// Compare the exact server-observed fields again inside the write, including fields in legacy JSON
// that can override display or access metadata. No raw locator, credential or content digest leaves the server.
const guardFields=['id','created_at','purge_started','kv_key','file_name','folder_path','uploaded_at','file_size','updated_at','is_folder','trashed_at','storage',
  'storage_key','storage_extra','mime','content_sha','list_type','share_password_salt','share_password_hash','share_expires_at','share_max_downloads'];
const predicate=guardFields.map(k=>'f.'+k+' IS ?').join(' AND ');
/** @param {any} env @param {any} row @param {number} timestamp @param {string|undefined} title @param {string} tag */
function insertIndexed(env, row, timestamp, title, tag) {
  return env.DB.prepare(
    `INSERT INTO show_entries(file_key,published_at,title,tag,source_ref)
     SELECT COALESCE(NULLIF(f.kv_key,''),f.id),?,?,?,'d1:' || f.id FROM files f WHERE ${predicate}
     ON CONFLICT(file_key) DO NOTHING`
  ).bind(timestamp, title ?? '', tag, ...guardFields.map(field => row[field] ?? null));
}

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
  const result=await insertIndexed(env,row,Date.now(),title,tag).run();
  if(result?.success===false)return showJson({error:'未收到可确认的发布回执。'},503);
  if(result?.meta?.changes===1)return showJson({added:1,existing:0,rejected:0});
  if(result?.meta?.changes!==0)return showJson({error:'未收到可确认的发布回执。'},503);
  const already=await env.DB.prepare(`SELECT 1 AS present FROM files f JOIN show_entries s ON s.file_key=f.kv_key AND s.source_ref=('d1:' || f.id) WHERE ${predicate}`).bind(...guardFields.map(k=>row[k]??null)).first();
  return already?showJson({added:0,existing:1,rejected:0}):changed();
}

// Read both identities in the same D1 snapshot. Bind the derived ID separately
// from the public key: two storage backends may have the same bare identifier.
// At most 36 x 2 binds for reads or 24 x 2 for writes (D1 limit: 100).
/** @param {any} env @param {string[]} keys @returns {Promise<Map<string, any>>} */
async function sourceRows(env, keys) {
  if (!keys.length) return new Map();
  const result = await env.DB.prepare(
    `WITH requested(file_key,file_id) AS (VALUES ${keys.map(() => '(?,?)').join(',')})
     SELECT r.file_key AS requested_key, s.id AS exhibit_id, s.source_ref,
            s.published_at, s.title, s.caption, s.tag, f.*
       FROM requested r LEFT JOIN show_entries s ON s.file_key=r.file_key
       LEFT JOIN files f ON f.id=r.file_id`
  ).bind(...keys.flatMap(key => [key, deriveIndexId(key)])).all();
  if (result?.success === false || !Array.isArray(result?.results) || result.results.length !== keys.length) {
    throw Error('Show source read failed');
  }
  return new Map(result.results.map(row => [row.requested_key, row]));
}

/**
 * Compare the identity metadata available in legacy KV, not mutable access
 * settings. This is not a checksum of the underlying provider bytes.
 * @param {string} key @param {FileMetadata} metadata @returns {Promise<string>}
 */
async function legacySourceRef(key, metadata) {
  const m = metadataToColumns(metadata,key);
  return 'kv:' + await checksum([key,metadata.TimeStamp,m.file_name,m.file_size,m.mime,
    m.storage,m.storage_key,m.storage_extra,m.content_sha]);
}

/**
 * Only an explicitly KV-sourced exhibit, or a new legacy publication on an
 * installation still in compatibility mode, can consult KV. Never infer the
 * source of an old exhibit from the records that happen to exist today.
 * @param {any} env
 * @param {string[]} keys
 * @param {Map<string, any>} [sources] - Current D1 snapshots for these keys.
 * @param {boolean} [legacyPublish] - Allow a new legacy API publication.
 * @returns {Promise<Map<string, FileMetadata | null>>}
 */
export async function showFiles(env, keys, sources, legacyPublish = false) {
  const index = sources || await sourceRows(env, keys);
  /** @type {Promise<boolean> | undefined} */
  let authoritative;
  /** @type {Array<[string, FileMetadata | null]>} */
  const entries = await Promise.all(keys.map(async key => {
    const row = index.get(key);
    const id = deriveIndexId(key);
    if (!row || !id) return [key, null];
    if (row.id != null) {
      if (row.exhibit_id != null && row.source_ref !== 'd1:' + id) return [key, null];
      return [key, indexedMetadata(row, key)];
    }
    if (row.exhibit_id == null ? !legacyPublish : !/^kv:[0-9a-f]{64}$/.test(row.source_ref)) return [key, null];
    authoritative ??= isD1Required(env);
    if (await authoritative) return [key, null];
    const legacy = await env.img_url?.getWithMetadata(key);
    const metadata = legacy?.metadata;
    if (!metadata || !showKind(key,metadata)) return [key, null];
    if (row.exhibit_id != null && row.source_ref !== await legacySourceRef(key,metadata)) return [key,null];
    return [key, metadata];
  }));
  return new Map(entries);
}

/** Legacy publish accepts a list but must bind D1 selections with the same
 * atomic write as native publish. A changed row is not a duplicate receipt.
 * @param {any} env @param {Map<string,string>} titles @param {string} tag
 * @returns {Promise<Response>} */
export async function publishShowBatch(env, titles, tag) {
  const keys = [...titles.keys()];
  const rows = await sourceRows(env, keys);
  const files = await showFiles(env, keys, rows, true);
  const accepted = keys.filter(key => showKind(key, files.get(key)));
  const pending = accepted.filter(key => rows.get(key).exhibit_id == null);
  const timestamp = Date.now();
  const statements = await Promise.all(pending.map(async key => {
    const row = rows.get(key);
    if (row.id != null) return insertIndexed(env, row, timestamp, titles.get(key), tag);
    const id = deriveIndexId(key);
    return env.DB.prepare(
      `INSERT INTO show_entries(file_key,published_at,title,tag,source_ref)
       SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM files WHERE id=?)
       ON CONFLICT(file_key) DO NOTHING`
    ).bind(key, timestamp, titles.get(key), tag, await legacySourceRef(key,files.get(key)), id);
  }));
  const results = statements.length ? await env.DB.batch(statements) : [];
  if (results.length !== pending.length || results.some(result => result?.success === false || ![0,1].includes(result?.meta?.changes))) {
    return showJson({error:'未收到可确认的发布回执。'},503);
  }
  const added = results.filter(result => result.meta.changes === 1).length;
  const existing = accepted.length - pending.length;
  return showJson({added, existing, rejected:keys.length - added - existing});
}

/** A confirmation checksum, not an access token. Include both the exact media
 * snapshot and the public text that will be kept. Never send storage locators.
 * @param {any} row @returns {Promise<string>} */
function reviewStamp(row) {
  return checksum([row.exhibit_id, row.title, row.caption, row.tag, row.published_at, row.source_ref,
    ...guardFields.map(field => row[field])]);
}

/** @param {unknown[]} fields @returns {Promise<string>} */
async function checksum(fields) {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

/** @param {any} row @param {string} key */
function mayConfirm(row, key) {
  return row && (row.source_ref === null || /^retired:[A-F0-9]{32}$/.test(row.source_ref)) &&
    row.kv_key === key && nativeShowVersion(row) !== null;
}

/** Only a separate administrator confirmation can restore an unbound entry.
 * @param {any} env @param {number} id @param {unknown} stamp @returns {Promise<Response>} */
export async function confirmShowSource(env, id, stamp) {
  if (typeof stamp !== 'string' || !/^[a-f0-9]{64}$/.test(stamp)) return showJson({error:'请先核对展品来源。'},400);
  const changed = () => showJson({error:'展品或文件已变动，请重新核对。'},409);
  const entry = await env.DB.prepare('SELECT file_key FROM show_entries WHERE id=?').bind(id).first();
  if (!entry) return changed();
  const row = (await sourceRows(env,[entry.file_key])).get(entry.file_key);
  if (row?.exhibit_id !== id || !mayConfirm(row, entry.file_key) || await reviewStamp(row) !== stamp) return changed();
  const result = await env.DB.prepare(
    `UPDATE show_entries SET source_ref=? WHERE id=? AND source_ref IS ? AND file_key=? AND published_at=?
     AND title=? AND caption=? AND tag=? AND EXISTS (SELECT 1 FROM files f WHERE ${predicate})`
  ).bind('d1:' + row.id, id, row.source_ref, entry.file_key, row.published_at, row.title, row.caption, row.tag,
    ...guardFields.map(field => row[field] ?? null)).run();
  if (result?.success === false || ![0,1].includes(result?.meta?.changes)) return showJson({error:'未收到可确认的发布回执。'},503);
  return result.meta.changes === 1 ? showJson({ok:true, id}) : changed();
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
 * @property {'native' | 'telegram-chunked'} [downloadMode] Routing hint for visible files only.
 * @property {string} [fileKey]
 * @property {string} [customTitle]
 * @property {boolean} [sourcePending]
 * @property {{fileName:string,folder:string,size:number,at:number,stamp:string}} [candidate]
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
  const result = await env.DB.prepare(
    `SELECT id, file_key FROM show_entries
     ${before ? 'WHERE id < ?' : ''} ORDER BY id DESC LIMIT ?`
  ).bind(...(before ? [before] : []), limit + 1).all();
  if (result?.success === false || !Array.isArray(result?.results)) throw Error('Show page read failed');
  const { results } = result;
  const page = results.slice(0, limit);
  const keys = page.map(row => row.file_key);
  const sources = await sourceRows(env, keys);
  const files = await showFiles(env, keys, sources);
  /** @type {ShowItem[]} */
  const items = [];
  for (const {id, file_key} of page) {
    const source = sources.get(file_key);
    if (source?.exhibit_id !== id) continue;
    // Never pair a draft caption from the cursor scan with a later confirmation.
    // The visible text and its binding must come from the same D1 snapshot.
    const metadata = files.get(file_key);
    const kind = showKind(file_key, metadata);
    if (!admin && !kind) continue;
    const sourcePending = admin && (source.source_ref === null || source.source_ref.startsWith('retired:'));
    const candidate = sourcePending && mayConfirm(source,file_key) ? {
      fileName:source.file_name, folder:source.folder_path || '', size:source.file_size, at:source.uploaded_at,
      stamp:await reviewStamp(source),
    } : undefined;

    const fileName = metadata?.fileName || file_key;
    items.push({
      id,
      kind,
      title: source.title || fileName.replace(/\.[^.]+$/, ''),
      caption: source.caption,
      tag: source.tag,
      publishedAt: source.published_at,
      ...(kind ? { src: '/file/' + encodeURIComponent(file_key), fileName, downloadMode: fileDownloadMode(file_key, metadata) } : {}),
      ...(admin ? { fileKey: file_key, fileName, customTitle: source.title } : {}),
      ...(sourcePending ? { sourcePending, candidate } : {}),
    });
  }
  return { items, next: results.length > limit ? page.at(-1).id : null };
}
