// @ts-check
import { storageNode } from './storage-location.js';
import { changedCount } from './d1-result.js';
import { ensureSchema } from './schema.js';
import { forgetRecordCache } from './record-cache.js';
import { inferFileType } from './file-type.js';

/**
 * 元数据访问层（D1）— file-record.js 的 D1 版本，并列存在、可逐点切换。
 *
 * ============================================================================
 * 设计原则
 * ============================================================================
 *
 * 1. **形状兼容**：getRecord() 返回 `{ record: { metadata }, kvKey }`，
 *    与 `file-record.js` 的 getRecordWithKey() 逐字段一致。调用方（file/[[path]].js、
 *    v1/upload.js、manage/*）无需改动安全分支即可切换。
 *
 * 2. **开关回落**：所有函数先看 `isD1Enabled(env)`。D1 未绑定（env.DB 不存在）
 *    时：查询类返回 null（调用方回落到 KV），写入类静默 no-op。
 *    这让代码可以先合进仓库、跑在纯 KV 环境上而零影响；绑上 D1 后自动生效。
 *
 * 3. **内容查重不约束文件身份**：活跃文件的 content_sha 索引提供候选，
 *    仅显式查重使用；并发请求可能分别写入，任务幂等由请求键另行保证。
 *
 * 4. **不参与鉴权**：本模块只做数据读写，block/whitelist/密码判断仍在调用方。
 *
 * ============================================================================
 * 迁移期策略
 * ============================================================================
 *   - 文件记录：双写过渡（KV + D1），读路径先 D1、miss 回落 KV。
 *   - 详见各函数注释。
 */

/**
 * @typedef {object} D1FileRow
 * @property {string} id
 * @property {string|null} kv_key
 * @property {string} storage
 * @property {string|null} storage_key
 * @property {string|null} storage_extra
 * @property {string} file_name
 * @property {number} file_size
 * @property {string|null} mime
 * @property {string|null} folder_path
 * @property {number} uploaded_at
 * @property {string} list_type
 * @property {string} label
 * @property {number} liked
 * @property {string|null} share_slug
 * @property {string|null} share_password_salt
 * @property {string|null} share_password_hash
 * @property {number|null} share_expires_at
 * @property {number} share_max_downloads
 * @property {string|null} [share_title] - SELECT * from a pre-0006 table omits this column.
 * @property {string|null} [share_description] - Added by migration 0007.
 * @property {number|null} [updated_at] - Retain the revision when reconciling workspace rows.
 * @property {number|null} [trashed_at] - Display-only projections need not select this column.
 */

/**
 * Shared fields of the original KV metadata and reconstructed D1 records.
 * Storage-specific fields in storage_extra are intentionally open.
 * @typedef {object} KnownFileMetadata
 * @property {string} [fileName]
 * @property {string|number} [fileSize]
 * @property {string|number} [TimeStamp]
 * @property {string} [mime]
 * @property {string} [contentType]
 * @property {string} [storageType]
 * @property {string} [storage]
 * @property {string|null} [folderPath]
 * @property {string|null} [parentPath]
 * @property {boolean} [folderMarker]
 * @property {string} [ListType]
 * @property {string} [Label]
 * @property {boolean} [liked]
 * @property {string} [hfPath]
 * @property {string} [webdavPath]
 * @property {string} [githubStorageKey]
 * @property {import('./collect-telegram-storage.js').TelegramIdentity} [collectTelegram]
 * @property {string} [discordMessageId]
 * @property {string} [contentSha]
 * @property {string} [sha256]
 * @property {string|null} [shareSlug]
 * @property {string|null} [sharePasswordSalt]
 * @property {string|null} [sharePasswordHash]
 * @property {number|null} [shareExpiresAt]
 * @property {number|null} [shareMaxDownloads]
 * @property {string|null} [shareTitle]
 * @property {string|null} [shareDescription]
 * @property {number} [trashedAt]
 * @property {number[]} [trashDeletedTelegram] - Message IDs checkpointed by the purge worker.
 * @property {Partial<import('./purge-trash-file.js').PurgeTelegramResult>} [trashTelegramCleanup]
 * @property {'shared'|'confirmed'} [trashPayloadOutcome]
 */
/** @typedef {KnownFileMetadata & import('./core-contracts.js').TransferFileFields & Record<string, unknown>} FileMetadata */

/**
 * @typedef {object} FileLocation
 * @property {string|null} folderPath
 * @property {string} fileName
 * @property {string|null} storageKey
 * @property {string|null} [storage]
 * @property {string|null} [storageExtra]
 */

/**
 * @typedef {object} FileWriteOptions
 * @property {FileLocation} [expectedLocation]
 * @property {string|null} [expectedMount]
 * @property {string|null} [expectedParent]
 * @property {boolean} [preserveShare]
 * @property {boolean} [preserveContentSha]
 * @property {boolean} [requireAbsent]
 * @property {boolean} [requireConfirmed] - Explicit ordinary registration needs a successful one-row D1 receipt.
 * @property {boolean} [atomic]
 * @property {boolean} [insertOnly]
 * @property {number|null} [initialTrash]
 */

/**
 * The subset of a prepared D1 statement returned by this write builder.
 * Some callers run it individually; others pass the same statement to DB.batch.
 * @typedef {object} PreparedFileWrite
 * @property {(...values: (string | number | null)[]) => PreparedFileWrite} bind
 * @property {() => Promise<{success?: boolean, meta?: {changes?: number}, changes?: number}>} run
 */

/** @typedef {{record: {metadata: FileMetadata}, kvKey: string, trashedAt?: number}} D1FileLookup */

/** D1 是否可用（绑定名 DB，与 .env.example / wrangler 配置保持一致）。 */
export function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

/** 当前毫秒时间戳。 */
function now() {
  return Date.now();
}

/**
 * 把 D1 行映射成 KV getWithMetadata 的形状。
 *
 * 调用方看到的是 `{ metadata: {...}, ... }`，与 KV 返回结构一致，
 * 因此 `record.metadata.fileName` 这类访问无需改写。
 *
 * @param {D1FileRow|null} row - D1 查询结果行
 * @returns {{metadata: FileMetadata}|null}
 */
export function rowToRecord(row) {
  if (!row) return null;

  /** @type {FileMetadata} */
  const metadata = {
    TimeStamp: row.uploaded_at,
    fileName: row.file_name,
    fileSize: row.file_size,
    mime: row.mime || undefined,
    storageType: row.storage,
    storage: row.storage,
    folderPath: row.folder_path || undefined,
    ListType: row.list_type || 'None',
    Label: row.label || 'None',
    liked: Boolean(row.liked),
  };

  // 存储定位字段：按存储类型还原成原有字段名，兼容既有读取点
  if (row.storage_key) {
    if (row.storage === 'r2') metadata.r2Key = row.storage_key;
    else if (row.storage === 's3') metadata.s3Key = row.storage_key;
    else if (row.storage === 'huggingface') metadata.hfPath = row.storage_key;
    else if (row.storage === 'webdav') metadata.webdavPath = row.storage_key;
    else if (row.storage === 'github') metadata.githubStorageKey = row.storage_key;
  }

  // storage_extra：discord 等存储的附加定位信息
  if (row.storage_extra) {
    try {
      Object.assign(metadata, JSON.parse(row.storage_extra));
    } catch {
      /* 脏数据忽略，不影响主记录 */
    }
  }

  // 分享设置
  if (row.share_slug) metadata.shareSlug = row.share_slug;
  if (row.share_password_salt) metadata.sharePasswordSalt = row.share_password_salt;
  if (row.share_password_hash) metadata.sharePasswordHash = row.share_password_hash;
  if (row.share_expires_at) metadata.shareExpiresAt = row.share_expires_at;
  if (row.share_max_downloads) metadata.shareMaxDownloads = row.share_max_downloads;
  // 分享文案：允许为空，空即"回退默认标题 / 无描述"
  if (row.share_title) metadata.shareTitle = row.share_title;
  if (row.share_description) metadata.shareDescription = row.share_description;

  return { metadata };
}

/**
 * Bound columns for a contemporary files write. Unlike an old SELECT *
 * or sparse KV metadata, the writer explicitly binds both share fields,
 * nullable locators and the content hash. IDs and trash state are bound
 * separately by prepareFileRecord, never inferred by this conversion.
 * @typedef {Omit<D1FileRow, 'id'|'kv_key'|'trashed_at'|'share_title'|'share_description'|'liked'> & {
 *   is_folder: 0|1, liked: 0|1, file_type: import('./file-type.js').FileType,
 *   content_sha: string|null, share_title: string|null, share_description: string|null
 * }} FileWriteColumns
 */

/**
 * 从 metadata 对象反推 D1 列值。
 *
 * storage_key 的取值有两条路：
 *   1. 优先取 metadata 里存储类型对应的字段（r2Key / s3Key / hfPath / ...）
 *   2. 缺失时，从 kvKey 剥离存储前缀推导（如 `r2:xxx.png` → `xxx.png`）
 *     —— 兜住"调用方只传 kvKey 没传 storageKey 字段"的情况，
 *        避免下载时定位不到对象。
 *
 * @param {FileMetadata} metadata
 * @param {string} [kvKey] - 实际 KV key，用于兜底推导存储键
 * @returns {FileWriteColumns}
 */
export function metadataToColumns(metadata = {}, kvKey = '') {
  const folderMarker = metadata.folderMarker === true
    || String(kvKey || '').startsWith('folder:');
  const storage = folderMarker
    ? 'folder'
    : String(metadata.storageType || metadata.storage || 'telegram').toLowerCase();

  // 存储定位键：按类型取对应字段
  let storageKey = null;
  if (folderMarker) storageKey = null;
  else if (storage === 'r2') storageKey = metadata.r2Key || null;
  else if (storage === 's3') storageKey = metadata.s3Key || null;
  else if (storage === 'huggingface') storageKey = metadata.hfPath || null;
  else if (storage === 'webdav') storageKey = metadata.webdavPath || null;
  else if (storage === 'github') storageKey = metadata.githubStorageKey || null;
  else if (storage === 'discord') storageKey = metadata.discordMessageId || null;

  // 兜底：从 kvKey 剥离前缀推导（`r2:xxx.png` → `xxx.png`）
  // 文件夹标记的 kvKey 形如 `folder:<path>`，剥离后是路径，**不能**当 storage_key
  if (!storageKey && kvKey && !folderMarker) {
    const key = String(kvKey);
    const colon = key.indexOf(':');
    storageKey = colon >= 0 ? key.slice(colon + 1) : key;
  }

  // discord 类附加字段打包进 storage_extra
  let storageExtra = null;
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const k of [
    'discordChannelId', 'discordMessageId', 'discordAttachmentId',
    'discordUploadMode', 'discordWebhookId', 'discordSourceUrl', 'githubMode', 'githubPath', 'githubAssetId', 'githubReleaseId',
    'githubAssetName', 'githubRepo', 'githubSha', 'githubBranch', 'webdavEtag', 'contentVersion', 'storageNode', 's3VersionId',
    'telegramFileId', 'telegramMessageId', 'telegramChatId',
    'telegramChunked', 'telegramChunkSize', 'telegramChunks', 'collectTelegram', 'movedFromTelegram', 'completionSha256',
  ]) {
    if (metadata[k] !== undefined && metadata[k] !== null) extra[k] = metadata[k];
  }
  if (Object.keys(extra).length) storageExtra = JSON.stringify(extra);

  return {
    is_folder: folderMarker ? 1 : 0,
    storage,
    storage_key: storageKey,
    storage_extra: storageExtra,
    // 文件大类按扩展名推断后物化入库：让后台 stats 能一条 SQL 聚合出来，
    // 不必把全部行取回内存再数。判定复用 file-type.js，与列表侧同口径。
    file_type: inferFileType(kvKey, metadata),
    // 文件夹标记无文件名，但 file_name 列为 NOT NULL，
    // 用路径填充（同时让列表查询的 file_name != '' 过滤自然排除标记行）
    file_name: folderMarker
      ? (metadata.folderPath || String(kvKey || '').slice('folder:'.length) || 'folder')
      : String(metadata.fileName || 'unknown'),
    file_size: Number(metadata.fileSize || 0),
    mime: metadata.mime || metadata.contentType || null,
    folder_path: folderMarker
      ? (metadata.folderPath || String(kvKey || '').slice('folder:'.length) || null)
      : (metadata.folderPath || null),
    uploaded_at: Number(metadata.TimeStamp || now()),
    content_sha: metadata.contentSha || metadata.sha256 || null,
    list_type: metadata.ListType || 'None',
    label: metadata.Label || 'None',
    liked: metadata.liked ? 1 : 0,
    share_slug: metadata.shareSlug || null,
    share_password_salt: metadata.sharePasswordSalt || null,
    share_password_hash: metadata.sharePasswordHash || null,
    share_expires_at: metadata.shareExpiresAt || null,
    share_max_downloads: Number(metadata.shareMaxDownloads || 0),
    share_title: metadata.shareTitle || null,
    share_description: metadata.shareDescription || null,
  };
}

/**
 * 构造文件记录写入语句（upsert）；调用方选择单独执行或放进原子批次。
 *
 * @param {{DB: {prepare: (sql: string) => PreparedFileWrite}}} env
 * @param {string} id - 裸 ID（主键）
 * @param {string} kvKey - 原 KV key，兼容保留
 * @param {FileMetadata} metadata - 与 KV metadata 同结构
 * @param {FileWriteOptions} [options]
 * @returns {PreparedFileWrite}
 */
export function prepareFileRecord(env, id, kvKey, metadata, {
  expectedLocation, expectedMount, expectedParent, preserveShare = false, preserveContentSha = false,
  requireAbsent = false, atomic = false, insertOnly = false, initialTrash = null,
} = {}) {
  const c = metadataToColumns(metadata, kvKey);
  const node = !insertOnly && storageNode(env, c.storage);
  const storageExtra = JSON.parse(c.storage_extra || '{}');
  if (node && !storageExtra.storageNode) {
    storageExtra.storageNode = node;
    c.storage_extra = JSON.stringify(storageExtra);
  }
  const ts = now();

  const guards = [];
  const guardBindings = [];
  if (expectedLocation) {
    const snapshot = Object.hasOwn(expectedLocation, 'storageExtra');
    guards.push(`EXISTS (SELECT 1 FROM files WHERE id = ? AND is_folder = 0 AND trashed_at IS NULL
      AND folder_path IS ? AND file_name = ? AND storage_key IS ?${snapshot ? ' AND storage IS ? AND storage_extra IS ?' : ''})`);
    guardBindings.push(id, expectedLocation.folderPath, expectedLocation.fileName, expectedLocation.storageKey);
    if (snapshot) guardBindings.push(expectedLocation.storage, expectedLocation.storageExtra);
  }
  if (expectedMount) {
    guards.push('EXISTS (SELECT 1 FROM webdav_mount WHERE id = 1 AND root_path = ? AND invalidated = 0)');
    guardBindings.push(expectedMount);
  }
  if (expectedParent) {
    guards.push("EXISTS (SELECT 1 FROM files WHERE id = 'folder:' || ? AND is_folder = 1 AND trashed_at IS NULL)");
    guardBindings.push(expectedParent);
  }
  if (requireAbsent) {
    guards.push(`NOT EXISTS (SELECT 1 FROM files WHERE id = ? OR (
      trashed_at IS NULL AND is_folder = 0 AND folder_path IS ? AND file_name = ?
    ))`);
    guardBindings.push(id, c.is_folder ? metadata.parentPath || null : c.folder_path,
      c.is_folder ? c.file_name.split('/').at(-1) : c.file_name);
    if (!c.is_folder) {
      guards.push("NOT EXISTS (SELECT 1 FROM files WHERE id = 'folder:' || ? AND trashed_at IS NULL)");
      guardBindings.push((c.folder_path ? c.folder_path + '/' : '') + c.file_name);
    }
  }
  const guarded = guards.join(' AND ') || '1';
  // Violate the storage NOT NULL constraint so a stale write rolls back the entire D1 batch.
  const storageValue = atomic ? `CASE WHEN ${guarded} THEN ? ELSE NULL END` : '?';
  const storageExtraAssignment = `storage_extra = CASE
           WHEN json_type(excluded.storage_extra, '$.storageNode') IS NOT NULL
             AND files.storage = excluded.storage AND files.storage_key IS excluded.storage_key
           THEN json_set(COALESCE(excluded.storage_extra, '{}'), '$.storageNode',
                 json_extract(files.storage_extra, '$.storageNode'))
           ELSE excluded.storage_extra END`;
  const shareAssignments = preserveShare ? '' : [
    'share_slug', 'share_password_salt', 'share_password_hash', 'share_expires_at',
    'share_max_downloads', 'share_title', 'share_description',
  ].map(column => `${column} = excluded.${column},`).join(' ');
  return env.DB.prepare(
      `INSERT INTO files (
         id, kv_key, is_folder, storage, storage_key, storage_extra, file_type,
         file_name, file_size, mime, folder_path, uploaded_at, content_sha,
         list_type, label, liked,
         share_slug, share_password_salt, share_password_hash,
         share_expires_at, share_max_downloads,
         share_title, share_description, share_download_count,
         created_at, updated_at, trashed_at
       ) SELECT ?,?,?,${storageValue},${Array(23).fill('?').join(',')}
       WHERE ${atomic ? '1' : guarded}
       ${insertOnly ? 'ON CONFLICT DO NOTHING' : `ON CONFLICT(id) DO UPDATE SET
         kv_key = excluded.kv_key,
         is_folder = excluded.is_folder,
         storage = excluded.storage,
         storage_key = excluded.storage_key,
         ${storageExtraAssignment},
         file_type = excluded.file_type,
         file_name = excluded.file_name,
         file_size = excluded.file_size,
         mime = excluded.mime,
         folder_path = excluded.folder_path,
         uploaded_at = excluded.uploaded_at,
         ${preserveContentSha ? '' : 'content_sha = excluded.content_sha,'}
         list_type = excluded.list_type,
         label = excluded.label,
         liked = excluded.liked,
         ${shareAssignments}
         updated_at = excluded.updated_at
       WHERE files.trashed_at IS NULL`}`
    ).bind(
      id, kvKey || null, c.is_folder, ...(atomic ? guardBindings : []), c.storage, c.storage_key, c.storage_extra, c.file_type,
      c.file_name, c.file_size, c.mime, c.folder_path, c.uploaded_at, c.content_sha,
      c.list_type, c.label, c.liked,
      c.share_slug, c.share_password_salt, c.share_password_hash,
      c.share_expires_at, c.share_max_downloads,
      c.share_title, c.share_description, 0,
      ts, ts, insertOnly ? initialTrash : null,
      ...(atomic ? [] : guardBindings)
    );
}

/**
 * 执行文件记录写入，失败交由调用方处理，不抛出 D1 写入错误。
 * @param {any} env - Pages 运行时绑定
 * @param {string} id
 * @param {string} kvKey
 * @param {FileMetadata} metadata
 * @param {FileWriteOptions} [options]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function putFileRecord(env, id, kvKey, metadata, options = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env) || !id) return { ok: false, error: 'd1-disabled' };
  const { expectedLocation, expectedMount, requireAbsent, requireConfirmed } = options;
  if (requireConfirmed && !schema.ok) return { ok: false, error: 'd1-schema-unavailable' };
  try {
    const result = await prepareFileRecord(env, id, kvKey, metadata, options).run();
    if (requireConfirmed && (result?.success !== true || result.meta?.changes !== 1)) {
      return { ok: false, error: 'd1-registration-unconfirmed' };
    }
    if ((expectedLocation || expectedMount || requireAbsent) && !changedCount(result)) return { ok: false, error: 'file-changed' };

    // 记录内容刚被整体重写（可能是改名、换存储键、改分享设置）→
    // 记录快路径缓存里的旧副本必须立刻作废，否则读侧会在 TTL 内继续拿到旧值。
    await forgetRecordCache(env, [String(id), String(kvKey || '')]).catch(() => {});

    return { ok: true };
  } catch (error) {
    // 唯一索引冲突（如 slug 被别的记录占用）等，交由调用方决定是否致命
    return { ok: false, error: error?.message || 'd1-write-failed' };
  }
}

/**
 * 按裸 ID 读取记录，返回与 file-record.js 同形状。
 * @param {any} env
 * @param {string} id
 * @param {{strict?: boolean}} [options]
 * @returns {Promise<D1FileLookup|null>}
 */
export async function getFileRecord(env, id, { strict = false } = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env) || !id) return null;
  if (strict && !schema?.ok) throw new Error('File metadata database unavailable');

  try {
    const row = await env.DB.prepare(
      'SELECT * FROM files WHERE id = ? LIMIT 1'
    ).bind(String(id)).first();

    if (!row) return null;
    return fileLookupResult(row, id);
  } catch (error) {
    if (strict) throw error;
    console.warn('D1 getFileRecord failed:', error?.message || error);
    return null;
  }
}

/**
 * @param {D1FileRow} row
 * @param {string} id
 * @returns {D1FileLookup}
 */
function fileLookupResult(row, id) {
  return {
    record: rowToRecord(row),
    kvKey: row.kv_key || String(id),
    ...(row.trashed_at ? { trashedAt: Number(row.trashed_at) } : {}),
  };
}

// D1 allows 100 bound parameters per statement. The caller owns fallback.
export async function getFileRecordsByIds(env, ids) {
  if (!isD1Enabled(env) || !ids.length || ids.length > 100 || !(await ensureSchema(env))?.ok) {
    throw new Error('File metadata batch unavailable');
  }
  const result = await env.DB.prepare(
    `SELECT * FROM files WHERE id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).all();
  if (result?.success !== true || !Array.isArray(result.results) ||
      result.results.some(row => !row || typeof row.id !== 'string' || !ids.includes(row.id)) ||
      new Set(result.results.map(row => row.id)).size !== result.results.length) {
    throw new Error('File metadata batch failed');
  }
  return new Map(result.results.map(row => [row.id, fileLookupResult(row, row.id)]));
}

/**
 * 按自定义短链读取记录 —— `files.share_slug` 上有唯一索引，一次主键级查询即可。
 *
 * ## 为什么需要它
 *
 * 短链解析原先只有 KV 实现（`share-options.js` 的 `findShareSlugOwner`）：
 * 每次访问 `/s/<slug>` 都要读一次 `share_slug:<slug>`。**KV 读额度是
 * 10 万/天，D1 rows read 是 500 万/天** —— 短链是分享页的热路径，
 * 把它留在 KV 上等于拿最窄的那份额度去扛最高频的流量。
 *
 * 默认直接返回**整行记录**（而不是只返回 kvKey），调用方拿到后无需再
 * `getRecordWithKey()` 二次查询 —— 一次解析 = 一次 D1 读。
 *
 * ## 与 getFileRecord 的关系
 *
 * 形状完全一致（`{record, kvKey}` / `null`），因此 `share-info.js` 里两种
 * 解析结果可以互换，无需分支适配。
 *
 * @param {any} env
 * @param {string} slug - 已归一化的短链
 * @param {{strict?: boolean, omitTelegramManifest?: boolean}} options - 仅展示用的别名读取可省略 Telegram 分片清单。
 * @returns {Promise<{record: {metadata: object}, kvKey: string}|null>}
 *   未命中 / D1 未绑定 / 查询失败均返回 null —— 调用方据此回落 KV。
 */
export async function getFileRecordByShareSlug(env, slug, { strict = false, omitTelegramManifest = false } = {}) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return null;

  try {
    const tail = ' FROM files WHERE share_slug = ? AND trashed_at IS NULL LIMIT 1';
    if (omitTelegramManifest) {
      try {
        // Keep every column read by rowToRecord. Only the display-only alias
        // lookup can omit the storage manifest; file delivery uses the full row.
        const row = await env.DB.prepare(`SELECT id, kv_key, storage, storage_key, file_name, file_size, mime,
          folder_path, uploaded_at, list_type, label, liked, share_slug, share_password_salt,
          share_password_hash, share_expires_at, share_max_downloads, share_title, share_description,
          CASE WHEN storage = 'telegram' AND length(storage_extra) >= 2048 AND json_valid(storage_extra)
            THEN CASE WHEN json_type(storage_extra, '$.telegramChunks') = 'array'
              THEN json_remove(storage_extra, '$.telegramChunks') ELSE storage_extra END
            ELSE storage_extra END AS storage_extra` + tail).bind(String(slug)).first();
        return row ? { record: rowToRecord(row), kvKey: row.kv_key || String(row.id || '') } : null;
      } catch {
        // Preserve existing metadata reads on databases lacking JSON support or
        // the selected columns. The normal lookup still owns error handling.
      }
    }
    const row = await env.DB.prepare('SELECT *' + tail).bind(String(slug)).first();
    if (!row) return null;
    return { record: rowToRecord(row), kvKey: row.kv_key || String(row.id || '') };
  } catch (error) {
    if (strict) throw error;
    console.warn('D1 getFileRecordByShareSlug failed:', error?.message || error);
    return null;
  }
}

/**
 * 查询某个短链当前被哪个文件占用（唯一性校验用）。
 *
 * ## 为什么不复用 getFileRecordByShareSlug
 *
 * 两者的**空值语义不同**，这是本函数存在的唯一理由：
 *
 *   · getFileRecordByShareSlug 返回 null = 「未命中 或 未绑定 或 查询失败」，
 *     调用方一律回落 KV —— 对**解析**来说这是对的（最坏多读一次 KV）
 *   · 本函数返回 {owner, disabled} 明确区分三态。唯一性校验**不能**把
 *     「查不了」当成「没人占用」：那会让两个用户拿到同一个短链，
 *     后写的把先写的映射覆盖掉。
 *
 * 所以宁可要多一个函数，也不要把这里的语义指望在调用方"记得判断"上。
 *
 * 与 bundle 侧的 `isSlugTaken` 形状对称（那边是 {taken, disabled}）。
 *
 * @returns {Promise<{owner: string, disabled?: boolean, error?: string}>}
 *   owner 为空串 = 该短链空闲；disabled = D1 不可用，调用方应回落 KV
 */
export async function findFileOwnerBySlug(env, slug) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !slug) return { owner: '', disabled: true };

  try {
    const row = await env.DB.prepare(
      'SELECT kv_key, id FROM files WHERE share_slug = ? LIMIT 1'
    ).bind(String(slug)).first();
    if (!row) return { owner: '' };
    return { owner: String(row.kv_key || row.id || '') };
  } catch (error) {
    console.warn('D1 findFileOwnerBySlug failed:', error?.message || error);
    return { owner: '', disabled: true, error: error?.message };
  }
}


/**
 * @param {any} env - Pages 运行时绑定
 * @param {string} sha
 * @param {{ttlSeconds?: string|number, folderPath?: string, strict?: boolean}} [options] - strict requires a usable D1 and a definitive query result
 * @returns {Promise<D1FileLookup|null>}
 */
export async function findByContentSha(env, sha, options = {}) {
  const schema = await ensureSchema(env);
  if (!sha) return null;
  if (options.strict && (!isD1Enabled(env) || !schema?.ok)) throw new Error('Content index database unavailable');
  if (!isD1Enabled(env)) return null;

  const ttlMs = Number(options.ttlSeconds) > 0 ? Number(options.ttlSeconds) * 1000 : 0;
  const cutoff = ttlMs > 0 ? Date.now() - ttlMs : null;
  /** @type {(string|number|null)[]} */
  const params = [String(sha)];
  let sql = 'SELECT * FROM files WHERE content_sha = ? AND trashed_at IS NULL AND is_folder = 0';
  if (options.folderPath !== undefined) {
    sql += ' AND folder_path IS ?';
    params.push(options.folderPath || null);
  }
  if (cutoff !== null) {
    sql += ' AND uploaded_at > ?';
    params.push(cutoff);
  }
  sql += ' ORDER BY uploaded_at DESC, id ASC LIMIT 1';

  try {
    const row = await env.DB.prepare(sql).bind(...params).first();
    // D1 first() has no success envelope: a successful empty lookup is
    // exactly null; query errors throw. Do not treat malformed results as
    // an empty index or a candidate that can authorize a new provider write.
    if (options.strict && row !== null && (
      !row || typeof row !== 'object' || Array.isArray(row) ||
      typeof row.id !== 'string' || !row.id.trim() ||
      (row.kv_key !== null && (typeof row.kv_key !== 'string' || (row.kv_key !== '' && !row.kv_key.trim()))) ||
      row.content_sha !== String(sha) || row.trashed_at !== null || row.is_folder !== 0 ||
      typeof row.file_name !== 'string' || !Number.isSafeInteger(row.file_size) || row.file_size < 0 ||
      !Number.isSafeInteger(row.uploaded_at) || (cutoff !== null && row.uploaded_at <= cutoff) ||
      typeof row.storage !== 'string' ||
      (options.folderPath !== undefined && row.folder_path !== (options.folderPath || null))
    )) throw new Error('Invalid content index result');
    if (!row) return null;
    return { record: rowToRecord(row), kvKey: row.kv_key || row.id };
  } catch (error) {
    if (options.strict) throw error;
    console.warn('D1 findByContentSha failed:', error?.message || error);
    return null;
  }
}

/**
 * A file list prefix matches the same public record key d1FileToKey emits.
 * SQLite text comparison is BINARY: %, _ and Unicode remain literal.
 * @param {string[]} where
 * @param {(string|null)[]} params
 * @param {string} [prefix]
 */
function addRecordKeyPrefix(where, params, prefix) {
  if (!prefix) return;
  where.push("substr(COALESCE(NULLIF(kv_key,''),id),1,length(?)) = ? COLLATE BINARY");
  params.push(prefix, prefix);
}

/**
 * Confirm the projected public record identity before normalizing a prefix row.
 * @param {unknown} row
 * @param {string} prefix
 * @returns {row is Record<string,unknown> & {id:string, kv_key:string|null}}
 */
function hasProjectedPrefix(row, prefix) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const { id, kv_key } = /** @type {{id?:unknown, kv_key?:unknown}} */ (row);
  if (typeof id !== 'string' || !id || (kv_key !== null && typeof kv_key !== 'string')) return false;
  const key = typeof kv_key === 'string' && kv_key ? kv_key : id;
  return key.startsWith(prefix);
}

/**
 * Validate the lightweight SQL row, not d1FileToKey's tolerant legacy defaults.
 * An incomplete D1 projection must never turn into a synthetic file.
 * @param {unknown} row
 * @param {string} prefix
 * @returns {row is D1FileRow}
 */
function isPrefixListRow(row, prefix) {
  if (!hasProjectedPrefix(row, prefix)) return false;
  const fields = /** @type {Record<string,unknown>} */ (row);
  if (typeof fields.file_name !== 'string' || !fields.file_name ||
      typeof fields.storage !== 'string' || !fields.storage ||
      typeof fields.file_size !== 'number' || !Number.isSafeInteger(fields.file_size) || fields.file_size < 0 ||
      typeof fields.uploaded_at !== 'number' || !Number.isSafeInteger(fields.uploaded_at) ||
      fields.trashed_at !== null || (fields.liked !== 0 && fields.liked !== 1) ||
      typeof fields.share_max_downloads !== 'number' || !Number.isSafeInteger(fields.share_max_downloads) ||
      fields.share_max_downloads < 0 ||
      (fields.share_expires_at !== null && (typeof fields.share_expires_at !== 'number' || !Number.isSafeInteger(fields.share_expires_at)))) {
    return false;
  }
  if (!['list_type','label','file_type'].every(key => typeof fields[key] === 'string') ||
      !['storage_key','storage_extra','mime','folder_path','share_slug','share_password_salt',
        'share_password_hash','share_title','share_description']
        .every(key => fields[key] === null || typeof fields[key] === 'string')) return false;
  // This projection contains either NULL or a compact JSON object. Do not
  // let a broken receipt silently drop valid provider/identity metadata.
  if (typeof fields.storage_extra === 'string') {
    if (new TextEncoder().encode(fields.storage_extra).length > 4096) return false;
    try {
      const extra = /** @type {unknown} */ (JSON.parse(fields.storage_extra));
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * Legacy prefix lists only returned the bounded KV LIST index, not complete
 * multi-part manifests. Preserve compact provider metadata for the 1000-row
 * compatibility page without returning huge JSON values. File delivery still
 * reads the original complete D1 row; this is only a list projection.
 */
const PREFIX_LIST_PROJECTION = `id, kv_key, storage, storage_key, file_name, file_size, mime,
  folder_path, uploaded_at, list_type, label, liked, file_type, share_slug, share_password_salt,
  share_password_hash, share_expires_at, share_max_downloads, share_title, share_description, trashed_at,
  CASE WHEN json_valid(storage_extra) THEN
    CASE WHEN length(CAST(storage_extra AS BLOB)) <= 1024 THEN storage_extra
      WHEN json_type(storage_extra,'$.telegramChunks') = 'array'
        AND length(CAST(json_remove(storage_extra,'$.telegramChunks') AS BLOB)) <= 4096
      THEN json_remove(storage_extra,'$.telegramChunks') ELSE NULL END
    ELSE NULL END AS storage_extra`;

/**
 * @param {{storage?: string, folderPath?: string, prefix?:string}} options
 * @returns {{whereSql: string, params: (string|null)[]}}
 */
function fileListScope(options) {
  const where = ['trashed_at IS NULL', 'is_folder = 0', "file_name IS NOT NULL AND file_name != ''"];
  /** @type {(string|null)[]} */
  const params = [];
  const storage = normalizeStorageFilter(options.storage);
  if (storage) { where.push('storage = ?'); params.push(storage); }
  if (options.folderPath !== undefined) {
    // 省略目录表示全部；显式空串表示根目录，其 folder_path 存为 NULL。
    // Compatibility prefix lists used normalizeFolderPath and included both
    // persisted root encodings. Keep that behavior for the new prefix path.
    if (options.prefix && options.folderPath === '') where.push("(folder_path IS NULL OR folder_path = '')");
    else {
      where.push('folder_path IS ?');
      params.push(options.folderPath === '' ? null : String(options.folderPath));
    }
  }
  addRecordKeyPrefix(where, params, options.prefix);
  return { whereSql: `WHERE ${where.join(' AND ')}`, params };
}

/**
 * 列出文件（替代 KV 扫前缀 + cursor 分页）。
 *
 * 与 KV 版的关键差异：**SQL 分页取代全量拉取**。
 *   · KV 版：list() 翻完整个命名空间 → 内存过滤 → 切片分页
 *     （文件数 N 时每次请求都是 O(N) 次 KV list，成本与延迟线性增长）
 *   · D1 版：WHERE + ORDER BY + LIMIT/OFFSET 全部下推数据库
 *     （走索引，单页成本恒定）
 *
 * @param {any} env
 * @param {{
 *   storage?: string,
 *   prefix?: string,
 *   folderPath?: string,
 *   limit?: number,
 *   offset?: number,
 *   sort?: string
 * }} [options] - 未知排序键会回落到默认时间倒序。
 * @returns {Promise<{rows: D1FileRow[], total: number, disabled?: boolean, error?: string}>}
 *   `rows` 为原始表行；调用方应经 file-record.js 的 d1FileToKey() 转换。
 */
export async function listFileRecords(env, options = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env)) return { rows: [], total: 0, disabled: true };

  if (options.prefix && !schema.ok) return { rows: [], total: 0, error: 'File index unavailable' };
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), options.prefix ? 1000 : 200);
  const offset = Math.max(Number(options.offset) || 0, 0);

  const { whereSql, params } = fileListScope(options);

  // 排序白名单：绝不允许把外部输入拼进 SQL
  const SORTS = {
    timeasc: 'uploaded_at ASC',
    sizeasc: 'file_size ASC, uploaded_at DESC',
    sizedesc: 'file_size DESC, uploaded_at DESC',
    name: 'file_name ASC',
  };
  const sort = String(options.sort || '').toLowerCase();
  // Preserve the original prefix route's sizeasc/smallfirst aliases and time-desc default.
  const orderBy = options.prefix
    ? (sort === 'sizeasc' || sort === 'smallfirst' ? SORTS.sizeasc : 'uploaded_at DESC') +
      ", COALESCE(NULLIF(kv_key,''),id) COLLATE BINARY ASC, id ASC"
    : SORTS[sort] || 'uploaded_at DESC';
  const projection = options.prefix ? PREFIX_LIST_PROJECTION : '*';

  try {
    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM files ${whereSql}`
    ).bind(...params).first();

    const rows = await env.DB.prepare(
      `SELECT ${projection} FROM files ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
    ).bind(...params, limit, offset).all();

    if (options.prefix && (!Number.isSafeInteger(countRow?.n) || countRow.n < 0 ||
        rows?.success !== true || !Array.isArray(rows.results) || rows.results.length > limit ||
        rows.results.some(row => !isPrefixListRow(row, options.prefix)) ||
        new Set(rows.results.map(row => row.id)).size !== rows.results.length)) {
      return { rows: [], total: 0, error: 'File list receipt unavailable' };
    }
    // 返回**原始行**而非展开后的扁平对象：
    // 形状转换（row → {name, metadata}）集中由 file-record.js 的 d1FileToKey()
    // 完成。若此处先展开一次、调用方再转一次，就会出现"字段名已经变了、
    // 再按列名读却读到 undefined"的双重转换 bug。
    return {
      rows: rows?.results || [],
      total: countRow?.n || 0,
    };
  } catch (error) {
    console.warn('D1 listFileRecords failed:', error?.message || error);
    return { rows: [], total: 0, error: options.prefix ? 'File list receipt unavailable' : error?.message };
  }
}

/**
 * 一次扫描算出后台面板需要的全部统计（total / byType / byStorage）。
 *
 * 替代原先「取回全部行 → 内存 computeStats」的做法。后者经 listAllRecords
 * 分页批取，每批都要跑一次 COUNT(*) 且 OFFSET 递增，扫描量是 **O(N²)**；
 * 这里用条件聚合把三份统计压进**一次**扫描，rows read 降为 O(N)。
 *
 * 口径与 list.js 的 computeStats() 严格对齐：
 *   · 只数真实文件（is_folder = 0 且 file_name 非空）
 *   · byType 取 files.file_type（由 inferFileType 按扩展名物化，与内存侧同函数）
 *   · byStorage 只统计已知的七种取值，未知值不计入
 *     （与内存侧 hasOwnProperty 检查保持一致 —— 那边的实现就是忽略未知键）
 *
 * @param {any} env
 * @param {{storage?: string, folderPath?: string, prefix?:string}} [options] - 与列表相同的存储及精确目录筛选
 * @returns {Promise<{stats: object|null, disabled?: boolean, error?: string}>}
 *   stats 形状与 computeStats() 完全一致；D1 不可用 / 查询失败时返回
 *   disabled=true，调用方应回落到内存计算。
 */
export async function aggregateFileStats(env, options = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env)) return { stats: null, disabled: true };

  if (options.prefix && !schema.ok) return { stats: null, disabled: true, error: 'File index unavailable' };
  const { whereSql, params } = fileListScope(options);

  // 一次扫描算完 12 个计数。
  // 用 SUM(CASE WHEN ...) 而不是 3 条 GROUP BY —— 后者会把全表扫三遍。
  const sql = `SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN file_type = 'image'    THEN 1 ELSE 0 END), 0) AS image,
      COALESCE(SUM(CASE WHEN file_type = 'video'    THEN 1 ELSE 0 END), 0) AS video,
      COALESCE(SUM(CASE WHEN file_type = 'audio'    THEN 1 ELSE 0 END), 0) AS audio,
      COALESCE(SUM(CASE WHEN file_type = 'document' THEN 1 ELSE 0 END), 0) AS document,
      COALESCE(SUM(CASE WHEN storage = 'telegram'    THEN 1 ELSE 0 END), 0) AS telegram,
      COALESCE(SUM(CASE WHEN storage = 'r2'          THEN 1 ELSE 0 END), 0) AS r2,
      COALESCE(SUM(CASE WHEN storage = 's3'          THEN 1 ELSE 0 END), 0) AS s3,
      COALESCE(SUM(CASE WHEN storage = 'discord'     THEN 1 ELSE 0 END), 0) AS discord,
      COALESCE(SUM(CASE WHEN storage = 'huggingface' THEN 1 ELSE 0 END), 0) AS huggingface,
      COALESCE(SUM(CASE WHEN storage = 'webdav'      THEN 1 ELSE 0 END), 0) AS webdav,
      COALESCE(SUM(CASE WHEN storage = 'github'      THEN 1 ELSE 0 END), 0) AS github
    FROM files
    ${whereSql}`;

  try {
    const row = await env.DB.prepare(sql).bind(...params).first();
    if (!row || (options.prefix && ['total','image','video','audio','document','telegram','r2','s3','discord','huggingface','webdav','github']
      .some(field => !Number.isSafeInteger(row[field]) || row[field] < 0))) return { stats: null, disabled: true };

    return {
      stats: {
        total: Number(row.total) || 0,
        byType: {
          image: Number(row.image) || 0,
          video: Number(row.video) || 0,
          audio: Number(row.audio) || 0,
          document: Number(row.document) || 0,
        },
        byStorage: {
          telegram: Number(row.telegram) || 0,
          r2: Number(row.r2) || 0,
          s3: Number(row.s3) || 0,
          discord: Number(row.discord) || 0,
          huggingface: Number(row.huggingface) || 0,
          webdav: Number(row.webdav) || 0,
          github: Number(row.github) || 0,
        },
      },
    };
  } catch (error) {
    console.warn('D1 aggregateFileStats failed:', error?.message || error);
    return { stats: null, disabled: true, error: error?.message };
  }
}

/**
 * 删除一条文件记录。
 * @param {any} env
 * @param {string} id
 * @param {{expectedLocation?: FileLocation}} [options]
 * @returns {Promise<boolean>}
 */
export async function deleteFileRecord(env, id, { expectedLocation } = {}) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !id) return false;

  try {
    const args = [String(id)];
    if (expectedLocation) args.push(expectedLocation.folderPath, expectedLocation.fileName, expectedLocation.storageKey);
    const result = await env.DB.prepare(
      `DELETE FROM files WHERE id = ?${expectedLocation ?
        ' AND is_folder = 0 AND trashed_at IS NULL AND folder_path IS ? AND file_name = ? AND storage_key IS ?' : ''}`
    ).bind(...args).run();
    if (expectedLocation && !changedCount(result)) return false;
    // 删除后缓存副本若存活，等于文件「复活」—— 必须同步失效。
    await forgetRecordCache(env, String(id)).catch(() => {});
    return true;
  } catch (error) {
    console.warn('D1 deleteFileRecord failed:', error?.message || error);
    return false;
  }
}

/**
 * 更新指定的分享字段。显式 null 清除该字段，下载计数留在原记录。
 *
 * @param {any} env
 * @param {string} id
 * @param {string} kvKey
 * @param {object} sharePatch - 形如 { shareSlug, sharePasswordSalt, ... }
 * @param {{hash:string|null,salt:string|null}} [expectedPassword] The verifier
 * read before an explicit password change/revoke. NULL/empty historical fields
 * normalize to absent. Unrelated incremental edits do not guard password.
 * @returns {Promise<{ok:boolean,conflict?:boolean,changed?:boolean,error?:string}>}
 */
export async function updateShareOptions(env, id, kvKey, sharePatch, expectedPassword) {
  if (!id || !kvKey || !(await ensureSchema(env)).ok) return { ok: false, error: 'd1-disabled' };
  const columns = {
    shareSlug: 'share_slug', sharePasswordSalt: 'share_password_salt', sharePasswordHash: 'share_password_hash',
    shareExpiresAt: 'share_expires_at', shareMaxDownloads: 'share_max_downloads',
    shareTitle: 'share_title', shareDescription: 'share_description',
  };
  const fields = Object.keys(columns).filter(field => Object.hasOwn(sharePatch, field));
  if (!fields.length && !expectedPassword) return { ok: true };
  const predicate='id = ? AND COALESCE(kv_key, id) = ? AND is_folder = 0 AND trashed_at IS NULL' +
    (expectedPassword ? " AND NULLIF(share_password_hash,'') IS ? AND NULLIF(share_password_salt,'') IS ?" : '');
  const expectedArgs=expectedPassword ? [expectedPassword.hash,expectedPassword.salt] : [];

  try {
    if(!fields.length) {
      // An explicitly empty/unmodified password is still an intent to keep the
      // verified state. Confirm the no-op without performing a database write.
      const receipt=await env.DB.prepare(`SELECT 1 AS confirmed FROM files WHERE ${predicate} LIMIT 2`)
        .bind(id,kvKey,...expectedArgs).all();
      if(receipt?.success!==true || !Array.isArray(receipt.results) || receipt.results.length>1 ||
        (receipt.results.length===1 && receipt.results[0]?.confirmed!==1)) {
        return {ok:false,error:'d1-share-update-unconfirmed'};
      }
      return receipt.results.length===1 ? {ok:true} : {ok:false,changed:true,error:'share-changed'};
    }
    const result = await env.DB.prepare(
      `UPDATE files SET ${fields.map(field => columns[field] + ' = ?').join(', ')}, updated_at = ?
       WHERE ${predicate}`
    ).bind(
      ...fields.map(field => sharePatch[field] ?? (field === 'shareMaxDownloads' ? 0 : null)),
      now(), id, kvKey, ...expectedArgs
    ).run();
    // A failed or malformed D1 receipt may carry a nonzero changes count.
    // A share change may only be acknowledged after one confirmed row write.
    if (result?.success !== true || (result.meta?.changes !== 0 && result.meta?.changes !== 1)) {
      return { ok: false, error: 'd1-share-update-unconfirmed' };
    }
    if (result.meta.changes === 0) return expectedPassword ? {ok:false,changed:true,error:'share-changed'} : {ok:false,error:'file-changed'};
    await forgetRecordCache(env, [id, kvKey]).catch(() => {});
    return { ok: true };
  } catch (error) {
    const message = error?.message || '';
    // slug 唯一索引冲突
    if (message.includes('UNIQUE') || message.includes('idx_files_share_slug')) {
      return { ok: false, conflict: true, error: message };
    }
    return { ok: false, error: message };
  }
}

/**
 * Rename the current active D1 file without reading or reconstructing a
 * previous row. The primary key is the already-resolved historical file ID.
 * @param {Partial<import('./schema.js').BoundMigrationEnv>} env
 * @param {string} id Bare file ID.
 * @param {string} name Validated requested file name.
 * @returns {Promise<{status:200,key:string,fileName:string}|{status:404}|{status:503,attempted:boolean}>}
 */
export async function renameFileD1(env, id, name) {
  const schema = await ensureSchema(env);
  if (!schema.ok || !isD1Enabled(env)) return { status: 503, attempted: false };
  if (!id) return { status: 404 };
  let attempted = false;
  try {
    const statement = env.DB.prepare(
      `UPDATE files SET file_name = ?, updated_at = ?
       WHERE id = ? AND is_folder = 0 AND trashed_at IS NULL
       RETURNING id, kv_key, file_name`
    ).bind(name, now(), id);
    attempted = true;
    /** @type {unknown} */
    const response = await statement.all();
    if (!response || typeof response !== 'object' || Array.isArray(response) ||
        !('success' in response) || response.success !== true ||
        !('results' in response) || !Array.isArray(response.results) ||
        !('meta' in response) || !response.meta || typeof response.meta !== 'object' ||
        Array.isArray(response.meta) || !('changes' in response.meta)) return { status: 503, attempted };
    const changes = response.meta.changes;
    /** @type {unknown[]} */
    const rows = response.results;
    if (changes === 0 && rows.length === 0) return { status: 404 };
    if (changes !== 1 || rows.length !== 1) return { status: 503, attempted };
    const row = rows[0];
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        !('id' in row) || row.id !== id || !('kv_key' in row) ||
        (row.kv_key !== null && typeof row.kv_key !== 'string') ||
        !('file_name' in row) || row.file_name !== name) return { status: 503, attempted };
    const key = typeof row.kv_key === 'string' && row.kv_key ? row.kv_key : id;
    return { status: 200, fileName: name, key };
  } catch {
    // A rejected reply may follow a committed write. Do not infer a miss,
    // insert an old record, or execute any additional metadata write.
    return { status: 503, attempted };
  }
}

/**
 * 局部更新文件元数据列（改文件名 / 改所在目录等）。
 *
 * ============================================================================
 * 为什么必须有这个函数
 * ============================================================================
 *
 * 此前 `editName` / `move-folder` 这两个接口**只写 KV**：
 *
 *     await env.img_url.put(kvKey, '', { metadata });   // 只改了 KV
 *
 * 而读侧 `getRecordWithKey` 是 **D1 优先**。于是 D1 绑定后会出现：
 * 用户改了文件名，接口返回成功，但刷新列表**还是旧名字** ——
 * 因为读的是 D1，而 D1 从来没被更新。
 *
 * 这不是"优化空间"，是**现存的正确性 bug**，只是在 D1 全面接管读侧之后
 * 才暴露出来。所以这里补上 D1 写入，而不是等 P3。
 *
 * ============================================================================
 * 只更新显式传入的列
 * ============================================================================
 *
 * 与 updateShareOptions 的 COALESCE 写法同源：未传入的字段保持原值。
 * 这样"改名字"不会顺手把 folderPath 清空，"换目录"也不会重置文件名 ——
 * 整行覆盖式写入在这里同样会造成并发回退。
 *
 * @param {any} env
 * @param {string} id - 裸 ID（已剥离存储前缀）
 * @param {{fileName?: string, folderPath?: string|null}} [patch]
 * @param {{expectedLocation?: FileLocation, expectedFile?: {key:string,name:string,folder:string,time:number}, existingFolder?:string, confirmedFile?:{key:string,time:number,filenameAlias?:string,absentAliasId?:string}}} [options]
 * @returns {Promise<{ok: boolean, updated?: number, disabled?: boolean, error?: string}>}
 */
export async function updateFileMetadataFields(env, id, patch = {}, { expectedLocation, expectedFile, existingFolder, confirmedFile } = {}) {
  const schema = await ensureSchema(env);
  if (confirmedFile && (!schema.ok || !confirmedFile.key || !Number.isSafeInteger(confirmedFile.time))) {
    return { ok: false, error: 'd1-update-unconfirmed' };
  }
  if (!isD1Enabled(env) || !id) return { ok: false, disabled: true };

  const assignments = [];
  const values = [];

  // 白名单：列名与 patch 键的映射。不在这里的键一律忽略，
  // 防止调用方手滑把任意列写成用户输入。
  const COLUMN_FOR = {
    fileName: 'file_name',
    folderPath: 'folder_path',
  };

  for (const [key, column] of Object.entries(COLUMN_FOR)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = patch[key];
    assignments.push(`${column} = ?`);
    // folderPath 允许显式置空（移到根目录）；fileName 不允许为空
    values.push(value == null ? null : String(value));
  }

  if (assignments.length === 0) return { ok: true, updated: 0 };

  assignments.push('updated_at = ?');
  values.push(now());
  values.push(String(id));
  if (expectedLocation) values.push(expectedLocation.folderPath, expectedLocation.fileName, expectedLocation.storageKey);

  // Native organizer: protect the actual row on the final write, not just a prior read.
  let exact = '';
  if (expectedFile) {
    exact = " AND is_folder = 0 AND COALESCE(NULLIF(kv_key, ''), id) = ? AND COALESCE(folder_path, '') = ? AND file_name = ? AND uploaded_at = ?";
    values.push(expectedFile.key,expectedFile.folder,expectedFile.name,expectedFile.time);
    if (existingFolder) {
      // Includes empty markers and implicit parents. A vanished destination is never recreated by the UPDATE.
      // '/' is immediately before '0' in SQLite's default BINARY order. This prefix range can seek the folder_path index even for Unicode folder names.
      exact += " AND EXISTS (SELECT 1 FROM files dest WHERE dest.trashed_at IS NULL AND (dest.folder_path = ? OR (dest.folder_path >= ? AND dest.folder_path < ?)))";
      values.push(existingFolder,existingFolder+'/',existingFolder+'0');
    }
  }
  if (confirmedFile) {
    // The ordinary authoritative move pinned the actual resolved file
    // identity, but unrelated metadata changes remain independent.
    exact += " AND is_folder = 0 AND COALESCE(NULLIF(kv_key, ''), id) = ? AND uploaded_at = ?";
    values.push(confirmedFile.key, confirmedFile.time);
    // A legacy filename alias is not a stable identity. Recheck the same
    // unique active name inside the final write, including a concurrently
    // created exact ID that would have taken precedence over the alias.
    if (confirmedFile.filenameAlias !== undefined) {
      exact += " AND file_name = ? COLLATE BINARY AND NOT EXISTS (SELECT 1 FROM files other WHERE other.id <> files.id AND other.is_folder = 0 AND other.trashed_at IS NULL AND other.file_name = ? COLLATE BINARY)";
      values.push(confirmedFile.filenameAlias, confirmedFile.filenameAlias);
    }
    if (confirmedFile.absentAliasId !== undefined) {
      exact += " AND NOT EXISTS (SELECT 1 FROM files other WHERE other.id = ?)";
      values.push(confirmedFile.absentAliasId);
    }

  }
  try {
    const res = await env.DB.prepare(
      `UPDATE files SET ${assignments.join(', ')} WHERE id = ? AND trashed_at IS NULL${expectedLocation ?
        ' AND is_folder = 0 AND folder_path IS ? AND file_name = ? AND storage_key IS ?' : ''}${exact}`
    ).bind(...values).run();
    if (confirmedFile && (res?.success !== true || (res?.meta?.changes !== 0 && res?.meta?.changes !== 1))) {
      return { ok: false, error: 'd1-update-unconfirmed' };
    }
    await forgetRecordCache(env, String(id)).catch(() => {});
    return { ok: true, updated: changedCount(res) };
  } catch (error) {
    console.warn('D1 updateFileMetadataFields failed:', error?.message || error);
    return { ok: false, error: error?.message };
  }
}

/**
 * Toggle the live D1 file row in one statement. A whole-record upsert
 * would overwrite unrelated metadata and lose simultaneous toggles.
 * @param {Partial<import('./schema.js').BoundMigrationEnv>} env
 * @param {string} id Bare file ID, including the existing alias resolution.
 * @returns {Promise<{status:200,key:string,liked:boolean}|{status:404|503}>}
 */
export async function toggleFileLikeD1(env, id) {
  const schema = await ensureSchema(env);
  if (!schema.ok || !isD1Enabled(env)) return { status: 503 };
  if (!id) return { status: 404 };
  try {
    /** @type {unknown} */
    const response = await env.DB.prepare(
      `UPDATE files SET liked = CASE WHEN liked = 0 THEN 1 ELSE 0 END, updated_at = ?
       WHERE id = ? AND is_folder = 0 AND trashed_at IS NULL
       RETURNING id, kv_key, liked`
    ).bind(now(), id).all();
    if (!response || typeof response !== 'object' || Array.isArray(response) ||
        !('success' in response) || response.success !== true ||
        !('results' in response) || !Array.isArray(response.results) ||
        !('meta' in response) || !response.meta || typeof response.meta !== 'object' ||
        Array.isArray(response.meta) || !('changes' in response.meta)) return { status: 503 };
    const changes = response.meta.changes;
    /** @type {unknown[]} */
    const rows = response.results;
    if (changes === 0 && rows.length === 0) return { status: 404 };
    if (changes !== 1 || rows.length !== 1) return { status: 503 };
    const row = rows[0];
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        !('id' in row) || row.id !== id || !('kv_key' in row) ||
        (row.kv_key !== null && typeof row.kv_key !== 'string') ||
        !('liked' in row) || (row.liked !== 0 && row.liked !== 1)) return { status: 503 };
    const key = typeof row.kv_key === 'string' && row.kv_key ? row.kv_key : id;
    await forgetRecordCache(env, [id, key]).catch(() => {});
    return { status: 200, key, liked: row.liked === 1 };
  } catch {
    // The toggle may already have committed: never infer a miss or replay it.
    return { status: 503 };
  }
}

// ============================================================================
// 文件夹操作（0002 迁移引入 is_folder 列后启用）
// ============================================================================

/** 文件夹标记的 ID 统一为 `folder:<path>`，与 KV 时代的键名保持一致。 */
export function folderMarkerId(path) {
  return `folder:${path}`;
}

/** @param {any} db @param {string} prefix @param {boolean} [ordered] */
function folderMarkerStatement(db, prefix, ordered = true) {
  const where = ["is_folder = 1", "trashed_at IS NULL", "folder_path IS NOT NULL AND folder_path != ''"];
  /** @type {(string|null)[]} */
  const params = [];
  addRecordKeyPrefix(where, params, prefix);
  const statement = db.prepare(
    `SELECT id, folder_path, kv_key FROM files
      WHERE ${where.join(' AND ')}
      ${ordered ? 'ORDER BY folder_path ASC' : ''}`
  );
  return prefix ? statement.bind(...params) : statement;
}

/** @param {any} rows @param {string} prefix @param {boolean} mustConfirm
 * @returns {Awaited<ReturnType<typeof listFolderMarkers>>} */
function readFolderMarkers(rows, prefix, mustConfirm) {
  if (mustConfirm && (rows?.success !== true || !Array.isArray(rows.results) ||
      rows.results.some(row => !hasProjectedPrefix(row, prefix) ||
        typeof row.folder_path !== 'string' || !row.folder_path))) {
    return { folders: [], error: 'Folder marker receipt unavailable' };
  }
  return {
    folders: (rows?.results || []).map((row) => ({
      id: row.id,
      path: row.folder_path,
      kvKey: row.kv_key || row.id,
    })),
  };
}

/**
 * 列出全部文件夹标记。
 * @param {any} env
 * @param {{prefix?:string, requireConfirmed?:boolean}} [options] - 普通管理读取要求成功回执；历史工具保留默认读取契约
 * @returns {Promise<{folders: Array<{id: string, path: string, kvKey: string}>, disabled?: boolean, error?: string}>}
 */
export async function listFolderMarkers(env, { prefix = '', requireConfirmed = false } = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env)) return { folders: [], disabled: true };

  const mustConfirm = Boolean(prefix || requireConfirmed);
  if (mustConfirm && !schema.ok) return { folders: [], error: 'Folder index unavailable' };
  try {
    const rows = await folderMarkerStatement(env.DB, prefix).all();
    return readFolderMarkers(rows, prefix, mustConfirm);
  } catch (error) {
    console.warn('D1 listFolderMarkers failed:', error?.message || error);
    return { folders: [], error: mustConfirm ? 'Folder marker receipt unavailable' : error?.message };
  }
}

/**
 * 归一化外部传入的 storage 筛选值到 D1 `files.storage` 的实际取值。
 *
 * KV 时代由键名前缀推断出的 `telegram`，在 UI 与 API 上也被叫做 `kv`
 * （见 file-list.js 的 matchStorage：两者同义）。下推 SQL 前必须先折叠成
 * 同一种取值，否则 `?storage=kv` 会拿 'kv' 去比对 'telegram' 而永远查空。
 *
 * @param {string} value - 外部传入的 storage 筛选值
 * @returns {string} 归一化后的取值；空串表示「不筛选」
 */
export function normalizeStorageFilter(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return '';
  if (normalized === 'kv') return 'telegram';
  return normalized;
}

/**
 * 按 folder_path 统计每个目录的文件数。
 *
 * 输出形状与 folders.js 的 `buildFolderSnapshot()` 的 `folders` 字段一致：
 *   { "<path>": { count, marker } }
 * 差别是这里由 SQL GROUP BY 一次算完，不再全量扫 KV。
 *
 * @param {any} env
 * @param {{storage?: string, prefix?:string, requireConfirmed?:boolean, includeConfirmedMarkers?:boolean, batchMarkers?:boolean}} [options] - 工作台可批量读取未筛选的分组计数和完整标记，分别校验成功回执
 * @returns {Promise<{folders: Record<string, {count: number, marker: boolean}>, confirmedMarkers?: Array<{id:string,path:string,kvKey:string}>, disabled?: boolean, error?: string}>}
 */
export async function folderFileCounts(env, options = {}) {
  const schema = await ensureSchema(env);
  if (!isD1Enabled(env)) return { folders: {}, disabled: true };

  const mustConfirm = Boolean(options.prefix || options.requireConfirmed);
  if (mustConfirm && !schema.ok) return { folders: {}, error: 'Folder index unavailable' };
  const storage = normalizeStorageFilter(options.storage);

  try {
    const where = [
      'is_folder = 0',
      'trashed_at IS NULL',
      "folder_path IS NOT NULL AND folder_path != ''",
    ];
    /** @type {(string|null)[]} */
    const params = [];
    if (storage) {
      where.push('storage = ?');
      params.push(storage);
    }

    if (options.prefix) {
      where.push("file_name IS NOT NULL AND file_name != ''");
      addRecordKeyPrefix(where, params, options.prefix);
    }
    const counts = env.DB.prepare(
      `SELECT folder_path AS path, COUNT(*) AS n
         FROM files
        WHERE ${where.join(' AND ')}
        GROUP BY folder_path`
    ).bind(...params);

    // The workspace needs both results. One D1 batch saves a round trip
    // without allowing either half of an unconfirmed tree to reach the UI.
    const batch = options.batchMarkers && options.requireConfirmed && !options.prefix && !storage
      && typeof env.DB.batch === 'function';
    const result = batch ? await env.DB.batch([counts, folderMarkerStatement(env.DB, '', false)]) : null;
    if (batch && (!Array.isArray(result) || result.length !== 2)) {
      return { folders: {}, error: 'Folder batch unavailable' };
    }
    const rows = batch ? result[0] : await counts.all();

    if (mustConfirm && (rows?.success !== true || !Array.isArray(rows.results) ||
          rows.results.some(row => typeof row?.path !== 'string' || !row.path ||
            !Number.isSafeInteger(row.n) || row.n <= 0))) {
      return { folders: {}, error: 'Folder counts unavailable' };
    }
    /** @type {Record<string, {count: number, marker: boolean}>} */
    const folders = mustConfirm ? Object.create(null) : {};
    const touch = (path) => {
      if (!path) return null;
      if (!folders[path]) folders[path] = { count: 0, marker: false };
      return folders[path];
    };
    // 自身 + 所有父路径都要入表（父路径 count 可能为 0，但需作为节点出现）
    const includeAll = (path) => {
      if (!path.includes('/')) return; // The caller touches the leaf.
      const parts = String(path).split('/').filter(Boolean);
      for (let i = 1; i <= parts.length; i += 1) touch(parts.slice(0, i).join('/'));
    };

    for (const row of rows?.results || []) {
      const path = String(row.path || '');
      if (!path) continue;
      includeAll(path);
      const entry = touch(path);
      if (entry) entry.count += Number(row.n) || 0;
    }

    const markers = batch ? readFolderMarkers(result[1], '', true)
      : await listFolderMarkers(env, { prefix: options.prefix, requireConfirmed: options.requireConfirmed });
    if (mustConfirm && (markers.disabled || markers.error !== undefined)) return { folders: {}, error: 'Folder markers unavailable' };
    for (const marker of markers.folders || []) {
      const path = String(marker.path || '');
      if (!path) continue;
      if (storage && !options.prefix) {
        // 筛选模式：标记只给「已由筛选后文件推导出的目录」补 marker 标志，
        // 不凭空造出 count=0 的目录节点。这与 KV 版一致 —— KV 路径里标记行
        // 同样要过 matchStorage()，筛选 r2 时标记是被过滤掉的。
        const existing = folders[path];
        if (existing) existing.marker = true;
        continue;
      }
      includeAll(path);
      const entry = touch(path);
      if (entry) entry.marker = true;
    }

    // Ordinary non-prefix callers also need the unfiltered markers to add
    // explicit empty directories. Reuse this independently confirmed read
    // only within the current call, not a cache or a count/marker transaction.
    if (options.includeConfirmedMarkers && options.requireConfirmed && !options.prefix) {
      return { folders, confirmedMarkers: markers.folders };
    }
    return { folders };
  } catch (error) {
    console.warn('D1 folderFileCounts failed:', error?.message || error);
    return { folders: {}, error: mustConfirm ? 'Folder counts unavailable' : error?.message };
  }
}

/**
 * 标记 / 更新一个文件夹（upsert `folder:<path>`）。
 * @param {any} env
 * @param {string} path - 归一化后的目录路径
 * @returns {Promise<{ok: boolean}>}
 */
export async function upsertFolderMarker(env, path) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !path) return { ok: false };
  return putFileRecord(env, folderMarkerId(path), folderMarkerId(path), {
    folderMarker: true,
    folderPath: path,
    TimeStamp: now(),
  });
}

/**
 * Confirm the explicit destination marker for an ordinary authoritative move.
 * An existing marker must keep its original metadata; a coincidentally
 * occupied ID is never converted into a folder or overwritten.
 * @param {import('./schema.js').BoundMigrationEnv & Parameters<typeof prepareFileRecord>[0]} env
 * @param {string} path Normalized, non-root directory path.
 * @returns {Promise<{ok:boolean}>}
 */
export async function ensureConfirmedMoveFolderMarker(env, path) {
  const schema = await ensureSchema(env);
  if (!schema.ok || !isD1Enabled(env) || !path) return { ok: false };
  const id = folderMarkerId(path);
  try {
    /** @type {unknown} */
    const receipt = await prepareFileRecord(env, id, id, {
      folderMarker: true, folderPath: path, TimeStamp: now(),
    }, { insertOnly: true }).run();
    if (!receipt || typeof receipt !== 'object' || !('success' in receipt) ||
        receipt.success !== true || !('meta' in receipt) || !receipt.meta ||
        typeof receipt.meta !== 'object' || !('changes' in receipt.meta)) return { ok: false };
    if (receipt.meta.changes === 1) {
      await forgetRecordCache(env, id).catch(() => {});
      return { ok: true };
    }
    if (receipt.meta.changes !== 0) return { ok: false };

    // A confirmed no-op insert may mean an already-existing marker. Check
    // exactly that current row; never retry an uncertain insert or guess
    // that a conflicting file / tombstone is the desired directory.
    const db = /** @type {import('./schema.js').BoundMigrationEnv['DB']} */ (env.DB);
    const existing = await db.prepare(
      'SELECT id, kv_key, is_folder, folder_path, trashed_at FROM files WHERE id = ?'
    ).bind(id).all();
    if (existing?.success !== true || !Array.isArray(existing.results) || existing.results.length !== 1) {
      return { ok: false };
    }
    const row = existing.results[0];
    return { ok: Boolean(row && row.id === id && row.is_folder === 1 && row.folder_path === path &&
      row.trashed_at === null && (row.kv_key === null || row.kv_key === '' || row.kv_key === id)) };
  } catch {
    // The marker may already be committed. Report uncertainty, no fallback
    // write, compensation or retry.
    return { ok: false };
  }
}

/**
 * 删除文件夹标记及其（可选）所有子目录标记。
 * @param {any} env
 * @param {string} path
 * @param {boolean} recursive
 * @returns {Promise<number>} 删除行数
 */
export async function deleteFolderMarkers(env, path, recursive = false) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !path) return 0;

  try {
    if (recursive) {
      const res = await env.DB.prepare(
        `DELETE FROM files
          WHERE is_folder = 1 AND trashed_at IS NULL
            AND (folder_path = ? OR substr(folder_path, 1, length(?)) = ?)`
      ).bind(path, path + '/', path + '/').run();
      return changedCount(res);
    }
    const res = await env.DB.prepare(
      `DELETE FROM files WHERE is_folder = 1 AND trashed_at IS NULL AND folder_path = ?`
    ).bind(path).run();
    return changedCount(res);
  } catch (error) {
    console.warn('D1 deleteFolderMarkers failed:', error?.message || error);
    return 0;
  }
}

/**
 * 重命名 / 移动目录：把 sourcePath 及其所有子路径下的**文件和标记**
 * 的 folder_path 一次性改写为 targetPath 前缀。
 *
 * 相比 KV 版的优势：KV 需要逐个 `put` 每条记录（N 次网络往返），
 * 这里用两条 UPDATE 完成（文件一条、标记一条），与目录内文件数无关。
 *
 * @param {any} env
 * @param {string} sourcePath
 * @param {string} targetPath
 * @returns {Promise<{updatedFiles: number, updatedMarkers: number, error?: string}>}
 */
export async function moveFolderTree(env, sourcePath, targetPath) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !sourcePath || !targetPath) {
    return { updatedFiles: 0, updatedMarkers: 0 };
  }

  // substr(folder_path, length(sourcePath) + 1) 取出 sourcePath 之后的剩余部分，
  // 再拼上 targetPath。用 substr 而非 replace()，避免路径中间恰好出现
  // 同名字符串时被误替换。
  const sql = `UPDATE files
       SET folder_path = ? || substr(folder_path, length(?) + 1),
           updated_at = ?
     WHERE is_folder = ?
       AND trashed_at IS NULL
       AND (folder_path = ? OR substr(folder_path, 1, length(?)) = ?)`;
  const sourcePrefix = sourcePath + '/';
  const ts = now();

  try {
    // 文件路径、目录路径与标记键须在一次事务中变更。
    const [files, markers] = await env.DB.batch([
      env.DB.prepare(sql).bind(targetPath, sourcePath, ts, 0, sourcePath, sourcePrefix, sourcePrefix),
      env.DB.prepare(
        `WITH moved AS MATERIALIZED (
          SELECT id, ? || substr(folder_path, length(?) + 1) AS next_path
            FROM files WHERE is_folder = 1 AND trashed_at IS NULL
              AND (folder_path = ? OR instr(folder_path, ?) = 1)
        )
        UPDATE files SET folder_path = moved.next_path, file_name = moved.next_path,
          id = 'folder:' || moved.next_path, kv_key = 'folder:' || moved.next_path, updated_at = ?
          FROM moved WHERE files.id = moved.id`
      ).bind(targetPath, sourcePath, sourcePath, sourcePrefix, ts),
    ]);

    return {
      updatedFiles: changedCount(files),
      updatedMarkers: changedCount(markers),
    };
  } catch (error) {
    console.warn('D1 moveFolderTree failed:', error?.message || error);
    return { updatedFiles: 0, updatedMarkers: 0, error: error?.message };
  }
}

/**
 * A missing or unsuccessful D1 write receipt is not the same as confirmed zero writes.
 * @param {import('./schema.js').MigrationReceipt|undefined} result
 * @returns {number|null}
 */
function confirmedFolderWriteCount(result) {
  const meta = result?.meta;
  if (typeof meta !== 'object' || meta === null || !('changes' in meta)) return null;
  const count = meta.changes;
  return result?.success === true && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? count : null;
}

/**
 * Clear a confirmed D1 folder tree without deleting payloads. The non-recursive
 * content guard is part of the DELETE, not an earlier read; all writes in the
 * recursive branch belong to a single atomic D1 batch.
 * @param {import('./schema.js').BoundMigrationEnv} env
 * @param {string} path A normalized non-root folder path.
 * @param {boolean} recursive
 * @returns {Promise<{status:200, clearedFiles:number, deletedMarkers:number}|{status:404|409|503,error:string}>}
 */
export async function clearFolderTreeConfirmed(env, path, recursive) {
  const schema = path && typeof env?.DB?.batch === 'function' ? await ensureSchema(env).catch(() => ({ ok: false })) : null;
  /** @type {{status:503,error:string}} */
  const unconfirmed = { status: 503, error: '目录清理结果未确认，请刷新核对原目录和根目录。' };
  /** @type {{status:404,error:string}} */
  const missing = { status: 404, error: '找不到该目录。' };
  if (!schema?.ok) return unconfirmed;
  // SQLite's BINARY range covers precisely the path + "/" prefix, not LIKE
  // wildcards or case variants. The same scope is used for files and markers.
  const subtree = '(folder_path = ? OR (folder_path >= ? AND folder_path < ?))';
  const bounds = [path, path + '/', path + '0'];

  try {
    if (recursive) {
      const receipts = await env.DB.batch([
        env.DB.prepare(
          `UPDATE files SET folder_path = NULL, updated_at = ?
            WHERE is_folder = 0 AND trashed_at IS NULL AND ${subtree}`
        ).bind(now(), ...bounds),
        env.DB.prepare(
          `DELETE FROM files WHERE is_folder = 1 AND trashed_at IS NULL AND ${subtree}`
        ).bind(...bounds),
      ]);
      if (!Array.isArray(receipts) || receipts.length !== 2) return unconfirmed;
      const clearedFiles = confirmedFolderWriteCount(receipts[0]);
      const deletedMarkers = confirmedFolderWriteCount(receipts[1]);
      if (clearedFiles === null || deletedMarkers === null) return unconfirmed;
      if (!clearedFiles && !deletedMarkers) return missing;
      return { status: 200, clearedFiles, deletedMarkers };
    }

    const files = `SELECT 1 FROM files WHERE is_folder = 0 AND trashed_at IS NULL AND ${subtree}`;
    const children = `SELECT 1 FROM files WHERE is_folder = 1 AND trashed_at IS NULL
      AND folder_path >= ? AND folder_path < ?`;
    const receipts = await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM files WHERE is_folder = 1 AND trashed_at IS NULL AND folder_path = ?
          AND NOT EXISTS (${files}) AND NOT EXISTS (${children})`
      ).bind(path, ...bounds, ...bounds.slice(1)),
      // If nothing changed, distinguish an empty vanished tree from a blocked
      // deletion within the same transaction snapshot.
      env.DB.prepare(`SELECT EXISTS (${files}) AS hasFiles, EXISTS (${children}) AS hasChildren`)
        .bind(...bounds, ...bounds.slice(1)),
    ]);
    if (!Array.isArray(receipts) || receipts.length !== 2) return unconfirmed;
    const deletedMarkers = confirmedFolderWriteCount(receipts[0]);
    const read = receipts[1];
    if (deletedMarkers === null || read?.success !== true || !Array.isArray(read.results) ||
        read.results.length !== 1) return unconfirmed;
    const state = /** @type {unknown} */ (read.results[0]);
    if (!state || typeof state !== 'object' || !('hasFiles' in state) || !('hasChildren' in state) ||
        (state.hasFiles !== 0 && state.hasFiles !== 1) ||
        (state.hasChildren !== 0 && state.hasChildren !== 1)) return unconfirmed;
    if (state.hasFiles || state.hasChildren) {
      if (deletedMarkers) return unconfirmed;
      return { status: 409, error: state.hasFiles
        ? 'Folder is not empty. Use recursive=1 to force.'
        : 'Folder has child folders. Use recursive=1 to force.' };
    }
    if (!deletedMarkers) return missing;
    return { status: 200, clearedFiles: 0, deletedMarkers };
  } catch {
    // D1 rolls back a failing batch. If the response was lost after commit,
    // do not assume rollback or replay either half of the deletion.
    return unconfirmed;
  }
}

/**
 * 清空目录：把目录（含子目录）下所有文件的 folder_path 置空（移回根目录）。
 * 文件本体不删，与 KV 版语义一致。
 *
 * @param {any} env
 * @param {string} path
 * @param {boolean} recursive
 * @returns {Promise<number>} 受影响文件数
 */
export async function clearFolderPath(env, path, recursive = false) {
  await ensureSchema(env);
  if (!isD1Enabled(env) || !path) return 0;

  try {
    const res = recursive
      ? await env.DB.prepare(
          `UPDATE files SET folder_path = NULL, updated_at = ?
            WHERE is_folder = 0
              AND trashed_at IS NULL
              AND (folder_path = ? OR instr(folder_path, ?) = 1)`
        ).bind(now(), path, path + '/').run()
      : await env.DB.prepare(
          `UPDATE files SET folder_path = NULL, updated_at = ?
            WHERE is_folder = 0 AND trashed_at IS NULL AND folder_path = ?`
        ).bind(now(), path).run();
    return changedCount(res);
  } catch (error) {
    console.warn('D1 clearFolderPath failed:', error?.message || error);
    return 0;
  }
}
