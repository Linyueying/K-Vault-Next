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
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return null;

  try {
    const row = await env.DB.prepare('SELECT * FROM bundles WHERE slug = ?')
      .bind(String(slug))
      .first();
    if (!row) return null;

    // 只有快照型需要取成员；实时型成员是动态列举的，不落库
    let fileIds = [];
    if (row.type !== 'folder') {
      const members = await env.DB.prepare(
        'SELECT file_id FROM bundle_files WHERE bundle_slug = ? ORDER BY position ASC, file_id ASC'
      ).bind(String(slug)).all();
      // A receipt that failed or cannot prove the complete current
      // membership is not authorization. Historical direct non-strict
      // reads retain their compatibility behavior.
      if (strict && (members?.success !== true || !Array.isArray(members.results) ||
          members.results.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
            !Object.hasOwn(row, 'file_id') || typeof row.file_id !== 'string' || !row.file_id.trim()) ||
          new Set(members.results.map(row => row.file_id)).size !== members.results.length)) {
        throw d1Unavailable();
      }
      fileIds = rowsToFileIds(members?.results);
    }

    return rowToBundle(row, fileIds);
  } catch (error) {
    if (strict) throw error;
    console.warn('D1 readBundleRecord failed:', error?.message || error);
    return null;
  }
}

/**
 * D1 batch resolution alone does not confirm each statement. Only the
 * unconditional header upsert and member insert have exact change counts;
 * removing previous members may legitimately change zero rows.
 * @param {unknown} result
 * @param {number|null} expectedChanges
 * @returns {boolean}
 */
function confirmedBundleStatement(result, expectedChanges) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      !('success' in result) || result.success !== true) {
    return false;
  }
  if (expectedChanges === null) return true;
  const meta = 'meta' in result ? result.meta : null;
  return Boolean(meta && typeof meta === 'object' && !Array.isArray(meta) &&
    'changes' in meta && meta.changes === expectedChanges);
}

/**
 * 写入 / 更新一个合集（upsert），快照型成员全量替换。
 *
 * 成员替换走"先删后插"而非逐条 upsert：合集创建时是一次性提交，
 * 编辑场景也总是整体覆盖，全量替换语义最简单、也不会残留旧成员。
 *
 * @param {any} env
 * @param {Partial<BundleRecord>} bundle - 与 writeBundle() 入参同形
 * @returns {Promise<{ok: boolean, disabled?: boolean, error?: string}>}
 */
export async function writeBundleRecord(env, bundle) {
  await ensureSchema(env);
  if (!isD1Enabled(env)) return { ok: false, disabled: true };

  const slug = String(bundle?.slug || '');
  if (!slug) return { ok: false, error: 'empty-slug' };

  const type = bundle?.type === 'folder' ? 'folder' : 'files';
  const fileIds = Array.isArray(bundle?.fileIds)
    ? [...new Set(bundle.fileIds.map((id) => String(id || '')).filter(Boolean))]
    : [];

  if (type === 'files' && !fileIds.length) {
    return { ok: false, error: 'empty-members' };
  }

  const ts = now();
  const createdAt = Number(bundle?.createdAt) || ts;

  try {
    const save = env.DB.prepare(
      `INSERT INTO bundles (
         slug, type, folder_path, include_subfolders,
         expires_at,
         password_salt, password_hash, label, created_at, updated_at,
         title, description
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(slug) DO UPDATE SET
         type = excluded.type,
         folder_path = excluded.folder_path,
         include_subfolders = excluded.include_subfolders,
         expires_at = excluded.expires_at,
         password_salt = excluded.password_salt,
         password_hash = excluded.password_hash,
         label = excluded.label,
         updated_at = excluded.updated_at,
         title = excluded.title,
         description = excluded.description`
    ).bind(
      slug,
      type,
      type === 'folder' ? String(bundle?.folderPath || '') : null,
      type === 'folder' && bundle?.includeSubfolders ? 1 : 0,
      Number(bundle?.expiresAt) || 0,
      String(bundle?.passwordSalt || ''),
      String(bundle?.passwordHash || ''),
      String(bundle?.label || ''),
      createdAt,
      ts,
      String(bundle?.title || ''),
      String(bundle?.description || '')
    );
    const clearMembers = env.DB.prepare('DELETE FROM bundle_files WHERE bundle_slug = ?').bind(slug);
    const statements = [save, clearMembers];
    if (type === 'files') {
      statements.push(env.DB.prepare(
        'INSERT INTO bundle_files (bundle_slug, position, file_id) SELECT ?, key, value FROM json_each(?)'
      ).bind(slug, JSON.stringify(fileIds)));
    }
    /** @type {unknown} */
    const response = await env.DB.batch(statements);
    if (!Array.isArray(response) || response.length !== statements.length) {
      throw new Error('D1 bundle write receipt incomplete');
    }
    /** @type {unknown[]} */
    const receipts = response;
    // SQLite counts the unconditional upsert as one change even when values
    // are unchanged, and the INSERT uses the already de-duplicated fileIds.
    // Missing/negative receipts do not authorize replay or compensation:
    // the database may already have committed the entire batch.
    if (!confirmedBundleStatement(receipts[0], 1) ||
        !confirmedBundleStatement(receipts[1], null) ||
        (type === 'files' && !confirmedBundleStatement(receipts[2], fileIds.length))) {
      throw new Error('D1 bundle write receipt unconfirmed');
    }

    return { ok: true };
  } catch (error) {
    console.warn('D1 writeBundleRecord failed:', error?.message || error);
    return { ok: false, error: error?.message || 'd1-write-failed' };
  }
}

/**
 * 删除合集（成员随外键语义一并清理）。
 * @param {any} env
 * @param {string} slug
 * @returns {Promise<{ok: boolean, disabled?: boolean, error?: string}>}
 */
export async function deleteBundleRecord(env, slug) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return { ok: false, disabled: true };

  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM bundle_files WHERE bundle_slug = ?').bind(String(slug)),
      env.DB.prepare('DELETE FROM bundles WHERE slug = ?').bind(String(slug)),
    ]);
    return { ok: true };
  } catch (error) {
    console.warn('D1 deleteBundleRecord failed:', error?.message || error);
    return { ok: false, error: error?.message };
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
 * 一条取全部合集，一条取全部成员后按 slug 分组。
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
    const rows = await env.DB.prepare(
      'SELECT * FROM bundles ORDER BY created_at DESC'
    ).all();
    if (confirmed && (rows?.success !== true || !Array.isArray(rows.results) ||
        rows.results.some(row => !isBundleListingRow(row)) ||
        new Set(rows.results.map(row => row.slug)).size !== rows.results.length)) {
      return { bundles: [], error: 'Bundle index unavailable' };
    }
    const all = rows?.results || [];
    if (!all.length) return { bundles: [] };

    // 一次性取全部成员，按 slug 分组 —— 避免 N+1 次查询
    const memberRows = await env.DB.prepare(
      'SELECT bundle_slug, file_id FROM bundle_files ORDER BY bundle_slug ASC, position ASC, file_id ASC'
    ).all();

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
