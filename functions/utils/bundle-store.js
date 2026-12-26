// @ts-check
import { ensureSchema } from './schema.js';
import { d1Unavailable } from './d1-authority.js';

/**
 * 合集分享的 D1 数据访问层（对应 migrations/0003_share_bundles.sql）。
 *
 * ============================================================================
 * 设计原则（与 metadata-d1.js 保持一致）
 * ============================================================================
 *
 * 1. **开关回落**：所有函数先看 `isD1Enabled(env)`。D1 未绑定时，
 *    读类返回 `null` / `{disabled:true}`，写类返回 `{ok:false, disabled:true}`，
 *    由调用方（share-bundle.js）回落到 KV 实现。数据层不擅自决定策略。
 *
 * 2. **形状兼容**：`rowToBundle()` 产出的对象与 `readBundle()` 的返回值
 *    逐字段一致，调用方拿到后无感。
 *
 */

/** D1 是否可用（与 metadata-d1.js 的判定保持一致，绑定名 DB）。 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

/**
 * @typedef {object} BundleRow
 * @property {string} slug
 * @property {string} type
 * @property {string|null} folder_path
 * @property {number} include_subfolders
 * @property {number} expires_at
 * @property {string|null} password_salt
 * @property {string|null} password_hash
 * @property {number} created_at
 * @property {string|null} label
 * @property {string|null} title
 * @property {string|null} description
 * @property {string|null} [mutation_generation]
 */

/**
 * @typedef {object} BundleRecord
 * @property {string} slug
 * @property {'folder'|'files'} type
 * @property {string[]} fileIds
 * @property {string} folderPath
 * @property {boolean} includeSubfolders
 * @property {number} expiresAt
 * @property {string} passwordSalt
 * @property {string} passwordHash
 * @property {number} createdAt
 * @property {string} label
 * @property {string} title
 * @property {string} description
 * @property {string|null} [mutationGeneration] Internal D1 CAS state; absent only for historical non-D1 records.
 */

function now() {
  return Date.now();
}

/**
 * bundle_files 行 → 文件 ID 数组（保序）。
 * @param {Array<{file_id: string}>|undefined} rows
 * @returns {string[]}
 */
function rowsToFileIds(rows) {
  return (rows || []).map((row) => String(row.file_id || '')).filter(Boolean);
}

/**
 * 把 bundles 行（+ 成员）映射成 readBundle() 的同形对象。
 *
 * @param {BundleRow|null} row - bundles 表行
 * @param {string[]} [fileIds] - 成员文件 ID（快照型才有）
 * @returns {BundleRecord|null}
 */
export function rowToBundle(row, fileIds = []) {
  if (!row) return null;

  const type = row.type === 'folder' ? 'folder' : 'files';

  // 与 KV 版一致的"空壳"判定：快照型没有成员即视为无效，
  // 避免渲染出"零文件"的分享页。
  if (type === 'files' && !fileIds.length) return null;

  return {
    slug: row.slug,
    type,
    fileIds,
    folderPath: type === 'folder' ? String(row.folder_path || '') : '',
    includeSubfolders: type === 'folder' ? Boolean(row.include_subfolders) : false,
    expiresAt: Number(row.expires_at) || 0,
    passwordSalt: String(row.password_salt || ''),
    passwordHash: String(row.password_hash || ''),
    createdAt: Number(row.created_at) || 0,
    label: String(row.label || ''),
    // 展示文案：title 优先用新列，为空时回退历史 label（老数据迁移前写在 label 上）
    title: String(row.title || row.label || ''),
    description: String(row.description || ''),
    ...(validMutationGeneration(row.mutation_generation) && Object.hasOwn(row,'mutation_generation') ?
      {mutationGeneration:row.mutation_generation} : {}),
  };
}

/**
 * 读取一个合集（含快照型成员）。
 * @param {any} env
 * @param {string} slug
 * @param {{strict?: boolean}} [options]
 * @returns {Promise<BundleRecord|null>} D1 不可用时返回 null（调用方回落 KV）
 */
export async function readBundleRecord(env, slug, { strict = false } = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return null;

  try {
    const key = String(slug);
    if (strict) {
      if (!schema.ok) throw d1Unavailable();
      // Each confirmed bundle definition is a single D1 read transaction.
      // CROSS JOIN keeps the unique header lookup as the outer loop: an
      // absent or live folder header has no persisted member range to scan.
      const receipts = await env.DB.batch([
        env.DB.prepare('SELECT * FROM bundles WHERE slug = ?').bind(key),
        env.DB.prepare(
          'SELECT m.file_id FROM bundles b CROSS JOIN bundle_files m ' +
          "WHERE b.slug = ? AND b.type = 'files' AND m.bundle_slug = b.slug " +
          'ORDER BY m.position ASC, m.file_id ASC'
        ).bind(key),
      ]);
      if (!Array.isArray(receipts) || receipts.length !== 2) throw d1Unavailable();
      const [headers, members] = receipts;
      if (headers?.success !== true || !Array.isArray(headers.results) || headers.results.length > 1 ||
          headers.results.some(row => !isBundleListingRow(row) || row.slug !== key) ||
          members?.success !== true || !Array.isArray(members.results) ||
          members.results.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
            !Object.hasOwn(row, 'file_id') || typeof row.file_id !== 'string' || !row.file_id.trim()) ||
          new Set(members.results.map(row => row.file_id)).size !== members.results.length) {
        throw d1Unavailable();
      }
      const row = headers.results[0];
      if ((!row || row.type === 'folder') && members.results.length) throw d1Unavailable();
      return rowToBundle(row || null, rowsToFileIds(members.results));
    }

    // Explicit historical callers retain the old sequential read behaviour.
    const row = await env.DB.prepare('SELECT * FROM bundles WHERE slug = ?')
      .bind(key).first();
    if (!row) return null;
    let fileIds = [];
    if (row.type !== 'folder') {
      const members = await env.DB.prepare(
        'SELECT file_id FROM bundle_files WHERE bundle_slug = ? ORDER BY position ASC, file_id ASC'
      ).bind(key).all();
      fileIds = rowsToFileIds(members?.results);
    }
    return rowToBundle(row, fileIds);
  } catch (error) {
    if (strict) throw error;
    console.warn('D1 readBundleRecord failed:', error?.message || error);
    return null;
  }
}

/** @param {unknown} value @returns {value is string|null} */
function validMutationGeneration(value) {
  return value===null || (typeof value==='string' && /^[a-f0-9]{32}$/.test(value));
}

/** Fresh independent marker for every committed bundle mutation, not a visitor credential. */
function newMutationGeneration() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
}

/** @typedef {{mode:'create'}|{mode:'update'|'copy',sourceSlug:string,expectedGeneration:string|null|undefined}} BundleMutation */
/** @typedef {{ok:boolean,disabled?:boolean,changed?:boolean,conflict?:boolean,error?:string}} BundleWriteResult */

/** D1 batch resolution alone is not proof that each statement executed.
 * A positively confirmed zero is distinguishable from a malformed receipt;
 * subsequent guarded member writes must also confirm zero on a CAS miss.
 * @param {unknown} result @returns {number|null}
 */
function confirmedBundleChanges(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      !Object.hasOwn(result,'success') || !('success' in result) || result.success !== true) return null;
  const meta = 'meta' in result ? result.meta : null;
  if(!meta || typeof meta!=='object' || Array.isArray(meta) || !Object.hasOwn(meta,'changes') ||
      !('changes' in meta) || typeof meta.changes!=='number' || !Number.isSafeInteger(meta.changes) || meta.changes<0) return null;
  return meta.changes;
}

/** @param {unknown} response @param {number} expectedLength @returns {number[]} */
function confirmedBatchCounts(response,expectedLength) {
  if(!Array.isArray(response) || response.length!==expectedLength) throw new Error('D1 bundle write receipt incomplete');
  const counts=Array.from(response,confirmedBundleChanges);
  if(counts.some(c=>c===null)) throw new Error('D1 bundle write receipt unconfirmed');
  return counts;
}

/**
 * Save the header and member replacement in one D1 transaction. Ordinary
 * management writes pass a guarded plan. The historical/direct record helper
 * retains upsert semantics when no plan was supplied, but still assigns a new
 * generation so it cannot accidentally preserve stale authority.
 * @param {any} env
 * @param {Partial<BundleRecord>} bundle
 * @param {BundleMutation} [mutation]
 * @returns {Promise<BundleWriteResult>}
 */
export async function writeBundleRecord(env, bundle, mutation) {
  const schema=await ensureSchema(env);
  if (!isD1Enabled(env)) return { ok: false, disabled: true };
  if(!schema.ok)return {ok:false,error:'d1-bundle-schema-unavailable'};

  const slug = String(bundle?.slug || '');
  if (!slug) return { ok: false, error: 'empty-slug' };

  const type = bundle?.type === 'folder' ? 'folder' : 'files';
  const fileIds = Array.isArray(bundle?.fileIds)
    ? [...new Set(bundle.fileIds.map((id) => String(id || '')).filter(Boolean))]
    : [];
  if (type === 'files' && !fileIds.length) return { ok: false, error: 'empty-members' };
  if(mutation && mutation.mode!=='create' && (!validMutationGeneration(mutation.expectedGeneration) ||
      !mutation.sourceSlug || (mutation.mode==='update' && mutation.sourceSlug!==slug) ||
      (mutation.mode==='copy' && mutation.sourceSlug===slug))) {
    return {ok:false,error:'unconfirmed-bundle-generation'};
  }

  const ts = now();
  const createdAt = Number(bundle?.createdAt) || ts;
  const generation=newMutationGeneration();
  const folder=type==='folder' ? String(bundle?.folderPath || '') : null;
  const include=type==='folder' && bundle?.includeSubfolders ? 1 : 0;
  const expires=Number(bundle?.expiresAt) || 0;
  const salt=String(bundle?.passwordSalt || '');
  const hash=String(bundle?.passwordHash || '');
  const label=String(bundle?.label || '');
  const title=String(bundle?.title || '');
  const description=String(bundle?.description || '');

  try {
    let save;
    if(mutation?.mode==='update') {
      save=env.DB.prepare(`UPDATE bundles SET type=?,folder_path=?,include_subfolders=?,
        expires_at=?,password_salt=?,password_hash=?,label=?,updated_at=?,title=?,description=?,mutation_generation=?
        WHERE slug=? AND mutation_generation IS ?`).bind(type,folder,include,expires,salt,hash,label,ts,title,
        description,generation,slug,mutation.expectedGeneration);
    } else {
      const columns='slug,type,folder_path,include_subfolders,expires_at,password_salt,password_hash,label,created_at,updated_at,title,description,mutation_generation';
      const values=[slug,type,folder,include,expires,salt,hash,label,createdAt,ts,title,description,generation];
      const placeholders=values.map(()=>'?').join(',');
      if(mutation) {
        // Creation and the documented historical alias/copy both require
        // an absent target in the same statement, not just a prior check.
        const copied=mutation.mode==='copy';
        save=env.DB.prepare(`INSERT INTO bundles (${columns}) SELECT ${placeholders}
          WHERE NOT EXISTS (SELECT 1 FROM bundles WHERE slug=?)
            AND NOT EXISTS (SELECT 1 FROM files WHERE share_slug=?)
          ${copied ? 'AND EXISTS (SELECT 1 FROM bundles WHERE slug=? AND mutation_generation IS ?)' : ''}`)
          .bind(...values,slug,slug,...(copied?[mutation.sourceSlug,mutation.expectedGeneration]:[]));
      } else {
        save=env.DB.prepare(`INSERT INTO bundles (${columns}) VALUES (${placeholders})
          ON CONFLICT(slug) DO UPDATE SET type=excluded.type,folder_path=excluded.folder_path,
          include_subfolders=excluded.include_subfolders,expires_at=excluded.expires_at,
          password_salt=excluded.password_salt,password_hash=excluded.password_hash,label=excluded.label,
          updated_at=excluded.updated_at,title=excluded.title,description=excluded.description,
          mutation_generation=excluded.mutation_generation`).bind(...values);
      }
    }
    // The new nonce is visible only if our header write succeeded. Checking it
    // in EACH subsequent statement prevents a zero-row CAS from deleting or
    // recreating members belonging to a competing successful mutation.
    const owner='EXISTS (SELECT 1 FROM bundles WHERE slug=? AND mutation_generation=?)';
    const clearMembers=env.DB.prepare(`DELETE FROM bundle_files WHERE bundle_slug=? AND ${owner}`)
      .bind(slug,slug,generation);
    const statements=[save,clearMembers];
    if(type==='files') statements.push(env.DB.prepare(
      `INSERT INTO bundle_files (bundle_slug,position,file_id) SELECT ?,key,value FROM json_each(?) WHERE ${owner}`
    ).bind(slug,JSON.stringify(fileIds),slug,generation));
    const [header,cleared,inserted]=confirmedBatchCounts(await env.DB.batch(statements),statements.length);
    if(header===0 && mutation && cleared===0 && (type==='folder'||inserted===0)) {
      return mutation.mode==='create' ? {ok:false,conflict:true,error:'slug-conflict'} : {ok:false,changed:true,error:'bundle-changed'};
    }
    if(header!==1 || (type==='files' && inserted!==fileIds.length)) {
      throw new Error('D1 bundle write receipt unconfirmed');
    }
    return {ok:true};
  } catch (error) {
    // No replay or compensating mutation: a true commit may have lost its receipt.
    console.warn('D1 writeBundleRecord failed:',error?.message || error);
    return {ok:false,error:'d1-bundle-write-unconfirmed'};
  }
}

/**
 * Revoke the exact generation read by management. Mark the current row with
 * a fresh nonce and condition both the related rows and the header deletion
 * on that nonce inside the SAME transaction. No stale revoke can delete a
 * newly recreated bundle. Historical direct calls remain idempotent.
 * @param {any} env
 * @param {string} slug
 * @param {{expectedGeneration:string|null|undefined}} [mutation]
 * @returns {Promise<BundleWriteResult>}
 */
export async function deleteBundleRecord(env, slug, mutation) {
  const schema=await ensureSchema(env);
  if(!isD1Enabled(env)||!slug)return {ok:false,disabled:true};
  if(!schema.ok)return {ok:false,error:'d1-bundle-schema-unavailable'};
  if(mutation && !validMutationGeneration(mutation.expectedGeneration))return {ok:false,error:'unconfirmed-bundle-generation'};
  try {
    const key=String(slug);
    if(mutation) {
      const generation=newMutationGeneration();
      const statements=[
        env.DB.prepare('UPDATE bundles SET mutation_generation=? WHERE slug=? AND mutation_generation IS ?')
          .bind(generation,key,mutation.expectedGeneration),
        env.DB.prepare('DELETE FROM bundle_files WHERE bundle_slug=? AND EXISTS (SELECT 1 FROM bundles WHERE slug=? AND mutation_generation=?)')
          .bind(key,key,generation),
        env.DB.prepare('DELETE FROM bundles WHERE slug=? AND mutation_generation=?').bind(key,generation),
      ];
      const [marked,cleared,deleted]=confirmedBatchCounts(await env.DB.batch(statements),3);
      if(marked===0 && cleared===0 && deleted===0)return {ok:false,changed:true,error:'bundle-changed'};
      if(marked!==1 || deleted!==1)throw new Error('D1 bundle delete receipt unconfirmed');
    } else {
      const [,deleted]=confirmedBatchCounts(await env.DB.batch([
        env.DB.prepare('DELETE FROM bundle_files WHERE bundle_slug=?').bind(key),
        env.DB.prepare('DELETE FROM bundles WHERE slug=?').bind(key),
      ]),2);
      if(deleted!==0 && deleted!==1)throw new Error('D1 bundle delete receipt unconfirmed');
    }
    return {ok:true};
  } catch(error) {
    console.warn('D1 deleteBundleRecord failed:',error?.message || error);
    return {ok:false,error:'d1-bundle-delete-unconfirmed'};
  }
}

/** @param {unknown} value @returns {value is BundleRow} */
function isBundleListingRow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = /** @type {Record<string,unknown>} */ (value);
  return typeof row.slug === 'string' && !!row.slug && (row.type === 'files' || row.type === 'folder') &&
    (row.include_subfolders === 0 || row.include_subfolders === 1) &&
    typeof row.created_at === 'number' && Number.isSafeInteger(row.created_at) &&
    typeof row.expires_at === 'number' && Number.isSafeInteger(row.expires_at) &&
    ['folder_path','password_salt','password_hash','label','title','description'].every(key =>
      row[key] === null || typeof row[key] === 'string');
}

/** @param {unknown} value @returns {value is {bundle_slug:string,file_id:string}} */
function isBundleListingMember(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = /** @type {Record<string,unknown>} */ (value);
  return typeof row.bundle_slug === 'string' && !!row.bundle_slug &&
    typeof row.file_id === 'string' && !!row.file_id;
}

/**
 * 列出全部合集（含各自成员）。
 *
 * 与 KV 版的区别：KV 要先枚举 `bundle_slug:` 前缀（分页扫），再逐个
 * `getWithMetadata` 读本体（N 次读）。这里两条 SQL 搞定：
 * 一条取全部合集，一条取全部成员后按 slug 分组；正式查询通过同一只读事务。
 *
 * @param {any} env
 * @param {{confirmed?:boolean}} [options] Require complete, well-shaped query receipts for management listing.
 * @returns {Promise<{bundles: BundleRecord[], disabled?: boolean, error?: string}>}
 */
export async function listBundleRecords(env, { confirmed = false } = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env)) return { bundles: [], disabled: true };
  if (confirmed && !schema.ok) return { bundles: [], error: 'Bundle index unavailable' };

  try {
    const headersQuery = env.DB.prepare(
      'SELECT * FROM bundles ORDER BY created_at DESC'
    );
    const membersQuery = () => env.DB.prepare(
      'SELECT bundle_slug, file_id FROM bundle_files ORDER BY bundle_slug ASC, position ASC, file_id ASC'
    );
    let rows, memberRows;
    if (confirmed) {
      const receipts = await env.DB.batch([headersQuery, membersQuery()]);
      if (!Array.isArray(receipts) || receipts.length !== 2) return { bundles: [], error: 'Bundle index unavailable' };
      [rows, memberRows] = receipts;
    } else {
      rows = await headersQuery.all();
    }
    if (confirmed && (rows?.success !== true || !Array.isArray(rows.results) ||
        rows.results.some(row => !isBundleListingRow(row)) ||
        new Set(rows.results.map(row => row.slug)).size !== rows.results.length)) {
      return { bundles: [], error: 'Bundle index unavailable' };
    }
    const all = rows?.results || [];
    if (!confirmed) {
      if (!all.length) return { bundles: [] };
      memberRows = await membersQuery().all();
    }

    if (confirmed && (memberRows?.success !== true || !Array.isArray(memberRows.results) ||
        memberRows.results.some(row => !isBundleListingMember(row)) ||
        new Set(memberRows.results.map(row => JSON.stringify([row.bundle_slug,row.file_id]))).size !== memberRows.results.length)) {
      return { bundles: [], error: 'Bundle members unavailable' };
    }
    const bySlug = new Map();
    for (const m of memberRows?.results || []) {
      const key = String(m.bundle_slug || '');
      if (!bySlug.has(key)) bySlug.set(key, []);
      bySlug.get(key).push(String(m.file_id || ''));
    }

    const bundles = [];
    for (const row of all) {
      const bundle = rowToBundle(row, bySlug.get(String(row.slug)) || []);
      // 快照型空壳合集直接跳过（与 readBundle 的语义一致）
      if (bundle) bundles.push(bundle);
    }

    return { bundles };
  } catch (error) {
    if (confirmed) return { bundles: [], error: 'Bundle index unavailable' };
    console.warn('D1 listBundleRecords failed:', error?.message || error);
    return { bundles: [], error: error?.message };
  }
}

/**
 * 判断 slug 是否是一个已存在的**合集**（只看 bundles，不看文件短链）。
 *
 * ## 为什么单独出一个函数
 *
 * `isSlugTaken()` 查两张表（bundles + files），用于**创建时判重**；
 * 而 `/s/:slug` 只需要知道「这是不是合集」，查一张表就够 —— 少一次查询，
 * 也少一次 rows read。
 *
 * ## 与 KV 版的对比
 *
 * 原实现是 `env.img_url.get('bundle_slug:' + slug)`：每次访问短链都要
 * 消耗一次 KV 读。而 KV 读额度（10 万/天）比 D1 rows read（500 万/天）
 * 窄 50 倍，短链解析恰恰是最该从 KV 上挪走的高频路径。
 *
 * @param {any} env
 * @param {string} slug
 * @returns {Promise<{exists: boolean, disabled?: boolean, error?: string}>}
 *   `disabled: true` 表示 D1 不可用（未绑定 / 报错），调用方应回落 KV；
 *   `disabled` 缺失表示 D1 给出了确定答案，可以采信。
 */
export async function bundleSlugExists(env, slug) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return { exists: false, disabled: true };

  try {
    const row = await env.DB.prepare('SELECT 1 AS x FROM bundles WHERE slug = ? LIMIT 1')
      .bind(String(slug)).first();
    return { exists: Boolean(row) };
  } catch (error) {
    console.warn('D1 bundleSlugExists failed:', error?.message || error);
    return { exists: false, disabled: true, error: error?.message };
  }
}

// Only the shortlink redirect needs a kind, not the alias metadata. A
// canonical alias row with a nonempty share_slug always has configured sharing.
export async function readCanonicalShortlinkKind(env, slug) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env) || !schema?.ok) return null;
  try {
    const row = await env.DB.prepare(
      `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM bundles WHERE slug = ?1) THEN 'bundle'
         WHEN EXISTS (SELECT 1 FROM files WHERE share_slug = ?1 AND trashed_at IS NULL) THEN 'file'
         ELSE 'unknown'
       END AS kind`
    ).bind(slug).first();
    // A failed/unrecognized response must take the old lookup path.
    return ['bundle', 'file', 'unknown'].includes(row?.kind) ? row.kind : null;
  } catch {
    return null;
  }
}

export async function isSlugTaken(env, slug) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return { taken: false, disabled: true };

  try {
    const bundleHit = await env.DB.prepare('SELECT 1 AS x FROM bundles WHERE slug = ?')
      .bind(String(slug)).first();
    if (bundleHit) return { taken: true };

    const fileHit = await env.DB.prepare('SELECT 1 AS x FROM files WHERE share_slug = ?')
      .bind(String(slug)).first();
    return { taken: Boolean(fileHit) };
  } catch (error) {
    console.warn('D1 isSlugTaken failed:', error?.message || error);
    return { taken: false, disabled: true, error: error?.message };
  }
}
