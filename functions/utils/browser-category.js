// @ts-check
import { IMAGE_EXTS, VIDEO_EXTS, AUDIO_EXTS, FILE_TYPES } from './file-type.js';
import { d1FileToKey } from './file-record.js';
import { isD1Required } from './d1-authority.js';
import { isD1Enabled } from './metadata-d1.js';
import { ensureSchema } from './schema.js';
import { normalizeKey, shouldIncludeKey } from './file-list.js';

// Pre-0004 rows acquired the column's default 'document', even for images.
// Match the real display filename as normalizeKey does, not a possibly stale file_type.
// Plain ASCII extensions are bound values; the query contains no request-supplied SQL.
const groups = [IMAGE_EXTS, VIDEO_EXTS, AUDIO_EXTS];
const claimed = new Set();
const extensions = groups.map(group => {
  const values = [...group].filter(ext => !claimed.has(ext));
  values.forEach(ext => claimed.add(ext));
  return values;
});

/** @param {URLSearchParams} params @returns {string|null} */
export function browserCategory(params) {
  const type = params.get('type');
  return params.get('scope') === 'all' && FILE_TYPES.some(value => value === type) ? type : null;
}

/** An opt-in result page. The cursor stays with the data source that issued it.
 * @param {any} env @param {string} type @param {string} after @returns {Promise<Response>} */
export async function listBrowserCategory(env, type, after) {
  const json = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
  try {
    if (isD1Enabled(env)) {
      if (after && !after.startsWith('d:')) return json({error:'分类游标已失效，请刷新。'}, 400);
      if (!(await ensureSchema(env)).ok) throw Error();
      const nonMedia = type === 'document';
      const suffixes = nonMedia ? [...claimed] : extensions[['image','video','audio'].indexOf(type)];
      const byLength = new Map();
      for (const ext of suffixes) {
        const suffix = '.' + ext;
        if (!byLength.has(suffix.length)) byLength.set(suffix.length, []);
        byLength.get(suffix.length).push(suffix);
      }
      const condition = [...byLength].map(([n, values]) =>
        `lower(substr(file_name,-${n})) IN (${values.map(() => '?').join(',')})`).join(' OR ');
      const rows = (await env.DB.prepare(
        `SELECT * FROM files WHERE id > ? AND trashed_at IS NULL AND is_folder = 0 AND file_name != ''
          AND ${nonMedia ? 'NOT' : ''} (${condition}) ORDER BY id LIMIT 201`
      ).bind(after.slice(2), ...[...byLength.values()].flat()).all()).results;
      return json({keys:rows.slice(0,200).map(row => normalizeKey(d1FileToKey(row))),
        after:rows.length > 200 ? 'd:' + rows[199].id : null});
    }
    if (after && !after.startsWith('k:')) return json({error:'分类游标已失效，请刷新。'}, 400);
    if (await isD1Required(env)) throw Error();
    const page = await env.img_url.list({limit:200, ...(after ? {cursor:after.slice(2)} : {})});
    const next = page.list_complete ? null : page.cursor;
    if (!page.list_complete && (!next || next === after.slice(2))) throw Error();
    return json({keys:page.keys.filter(shouldIncludeKey).map(normalizeKey)
      .filter(key => key.metadata.fileType === type), after:next ? 'k:' + next : null});
  } catch {
    return json({error:'文件分类暂时不可用，请刷新后重试。'}, 503);
  }
}
