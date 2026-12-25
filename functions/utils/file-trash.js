// @ts-check
import { d1Unavailable, isD1Required } from './d1-authority.js';
import { changedCount } from './d1-result.js';
import { DOWNLOAD_COUNT_PREFIX, deriveIndexId, getRecordWithKey, hydrateKvRecord, invalidateFileLookup } from './file-record.js';
import { inferStorageType, invalidateFileList, isFolderMarker, listAllKeys, shouldIncludeKey } from './file-list.js';
import { isD1Enabled, rowToRecord } from './metadata-d1.js';
import { ensureSchema } from './schema.js';
import { purgeByteCache } from './byte-cache.js';
import { cleanupShareSlugMapping } from './share-options.js';
import { deleteThumb } from './thumb-store.js';
import { isTelegramStorage, purgeTrashFile, storageReferences, telegramMessageIds, telegramStorageReference } from './purge-trash-file.js';
import { isTreeJobId, listedTreeJobs, resumeTreeJob } from './kv-folder-trash.js';

const PAGE_SIZE = 50;
const PURGE_TOMBSTONE_MS = 24 * 60 * 60 * 1000;

/**
 * @param {string} id
 * @param {import('./metadata-d1.js').FileMetadata} metadata
 * @param {number} trashedAt
 */
function entry(id, metadata, trashedAt) {
  return {
    id,
    name: metadata.fileName || id,
    size: Number(metadata.fileSize) || 0,
    folderPath: metadata.folderPath || '',
    storage: inferStorageType(id, metadata),
    trashedAt: Number(trashedAt),
  };
}

async function trashDb(env) {
  if (!isD1Enabled(env)) {
    if (await isD1Required(env)) throw d1Unavailable();
    return null;
  }
  const schema = await ensureSchema(env);
  if (!schema.ok) throw new Error('File trash schema unavailable');
  return env.DB;
}

async function writeTrashMirror(env, key, next, indexed, folderPath, fileName) {
  const raw = await env.img_url?.getWithMetadata?.(key);
  if (!raw?.metadata) return false;
  const { trashedAt, trashMirror, ...metadata } = raw.metadata;
  const folderChanged = indexed && (metadata.folderPath || null) !== (folderPath || null);
  const nameChanged = indexed && fileName && metadata.fileName !== fileName;
  if ((Number(trashedAt) || null) === next && !folderChanged && !nameChanged) return true;
  if (nameChanged) metadata.fileName = fileName;
  if (folderChanged) {
    if (folderPath) metadata.folderPath = folderPath;
    else delete metadata.folderPath;
  }
  const nextMetadata = next ? { ...metadata, trashedAt: next, ...(indexed ? { trashMirror: true } : {}) } : metadata;
  await env.img_url.put(key, raw.value ?? '', { metadata: nextMetadata });
  return true;
}

async function syncTrashMirror(env, db, id) {
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claimed = await db.prepare(
    'UPDATE file_trash_mirror SET lease = ?, lease_until = ? WHERE file_id = ? AND pending = 1 AND lease_until <= ?'
  ).bind(lease, now + 120_000, id, now).run();
  if (!changedCount(claimed)) return;

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const job = await db.prepare(
        `SELECT m.version, f.kv_key, f.trashed_at, f.folder_path, f.file_name
           FROM file_trash_mirror m JOIN files f ON f.id = m.file_id
          WHERE m.file_id = ? AND m.pending = 1 AND m.lease = ? AND f.purge_started = 0`
      ).bind(id, lease).first();
      if (!job) return;
      await writeTrashMirror(env, job.kv_key || id, Number(job.trashed_at) || null, true, job.folder_path, job.file_name);
      const result = await db.prepare(
        'UPDATE file_trash_mirror SET pending = 0 WHERE file_id = ? AND version = ? AND lease = ?'
      ).bind(id, job.version, lease).run();
      if (changedCount(result)) return;
    }
  } finally {
    await db.prepare(
      'UPDATE file_trash_mirror SET lease = NULL, lease_until = 0 WHERE file_id = ? AND lease = ?'
    ).bind(id, lease).run();
  }
}

function retryTrashMirror(env, db, id) {
  return syncTrashMirror(env, db, id).catch(error => console.warn('File trash mirror pending:', error?.message || error));
}

/** Both count and page must describe exactly the same active trash scope. */
const TRASH_FILE_SCOPE = 'trashed_at IS NOT NULL AND is_folder = 0 AND trash_group IS NULL AND purge_started < 2';
const TRASH_COUNT_QUERY = `SELECT (SELECT COUNT(*) FROM files WHERE ${TRASH_FILE_SCOPE})
                              + (SELECT COUNT(*) FROM folder_trash) AS total`;

/**
 * @param {boolean} authoritative
 */
function trashPageQuery(authoritative) {
  const key = authoritative ? "COALESCE(NULLIF(kv_key, ''), id)" : 'COALESCE(kv_key, id)';
  return `SELECT ${key} AS id, file_name, file_size, folder_path, storage,
            trashed_at, 'file' AS kind, purge_started AS purging
       FROM files WHERE ${TRASH_FILE_SCOPE}
     UNION ALL
     SELECT id, NULL, NULL, original_path, NULL, trashed_at, 'folder', purging FROM folder_trash
     ORDER BY trashed_at DESC, id ASC LIMIT ? OFFSET ?`;
}

/**
 * @typedef {{id:string, trashed_at:number, purging:0|1} & (
 *   {kind:'file',file_name:string,file_size:number,folder_path:string|null,storage:string} |
 *   {kind:'folder',file_name:null,file_size:null,folder_path:string,storage:null}
 * )} TrashPageRow
 */

/**
 * @param {TrashPageRow} row
 */
function trashPageEntry(row) {
  return row.kind === 'folder'
    ? folderEntry(row.id, row.folder_path, row.trashed_at, Boolean(row.purging))
    : {
        ...entry(row.id, {
          fileName: row.file_name, fileSize: row.file_size, folderPath: row.folder_path, storage: row.storage,
        }, row.trashed_at),
        purging: Boolean(row.purging),
      };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string,unknown>}
 */
function isTrashPageObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * @param {unknown} value
 * @returns {value is TrashPageRow}
 */
function isTrashPageRow(value) {
  if (!isTrashPageObject(value) || typeof value.id !== 'string' || !value.id ||
      typeof value.trashed_at !== 'number' || !Number.isSafeInteger(value.trashed_at) || value.trashed_at <= 0 ||
      (value.purging !== 0 && value.purging !== 1)) return false;
  if (value.kind === 'folder') {
    return typeof value.folder_path === 'string' && Boolean(value.folder_path) &&
      value.file_name === null && value.file_size === null && value.storage === null;
  }
  return value.kind === 'file' && typeof value.file_name === 'string' &&
    typeof value.file_size === 'number' && Number.isSafeInteger(value.file_size) && value.file_size >= 0 &&
    (value.folder_path === null || typeof value.folder_path === 'string') &&
    typeof value.storage === 'string';
}

/**
 * Confirm one bounded D1 page and its exact count in a single SQL read
 * snapshot. The LEFT JOIN produces a count-only row for a real empty or
 * out-of-range page; a missing result set never impersonates either.
 * @param {import('./schema.js').BoundMigrationEnv['DB']|null} db
 * @param {number} offset
 */
async function confirmedTrashPage(db, offset) {
  try {
    /** @type {unknown} */
    const receipt = await db.prepare(
      `WITH totals AS (${TRASH_COUNT_QUERY}), page AS (${trashPageQuery(true)})
       SELECT totals.total AS trash_total, page.id, page.file_name, page.file_size,
              page.folder_path, page.storage, page.trashed_at, page.kind, page.purging
       FROM totals LEFT JOIN page ON 1 = 1
       ORDER BY page.trashed_at DESC, page.id ASC`
    ).bind(PAGE_SIZE, offset).all();
    if (!isTrashPageObject(receipt) || receipt.success !== true || !Array.isArray(receipt.results)) {
      throw d1Unavailable();
    }
    /** @type {unknown[]} */
    const rows = receipt.results;
    const head = rows[0];
    if (!isTrashPageObject(head)) throw d1Unavailable();
    const total = head.trash_total;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) throw d1Unavailable();
    const expected = Math.min(PAGE_SIZE, Math.max(0, total - offset));
    if (rows.length !== Math.max(1, expected)) throw d1Unavailable();
    if (expected === 0) {
      if (head.id !== null || head.file_name !== null || head.file_size !== null ||
          head.folder_path !== null || head.storage !== null || head.trashed_at !== null ||
          head.kind !== null || head.purging !== null) throw d1Unavailable();
      return { entries: [], total, next: null };
    }

    /** @type {TrashPageRow[]} */
    const records = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const row of rows) {
      if (!isTrashPageObject(row) || row.trash_total !== total || !isTrashPageRow(row)) throw d1Unavailable();
      const key = row.kind + ':' + row.id;
      if (seen.has(key)) throw d1Unavailable();
      seen.add(key);
      records.push(row);
    }
    return {
      entries: records.map(trashPageEntry),
      total,
      next: total > offset + PAGE_SIZE ? offset + PAGE_SIZE : null,
    };
  } catch {
    throw d1Unavailable();
  }
}

export async function listTrash(env, offset) {
  const db = await trashDb(env);
  const required = await isD1Required(env);
  if (db) {
    await db.prepare(`DELETE FROM files
      WHERE purge_started = 2 AND updated_at < ? AND storage NOT IN ('telegram', 'kv')
        AND json_extract(storage_extra, '$.movedFromTelegram') IS NOT 1`)
      .bind(Date.now() - PURGE_TOMBSTONE_MS).run();
  }
  if (db && env.img_url) {
    const jobs = await db.prepare(
      `SELECT m.file_id FROM file_trash_mirror m JOIN files f ON f.id = m.file_id
       WHERE m.pending = 1 AND f.purge_started = 0 ORDER BY m.file_id LIMIT 6`
    ).all();
    await Promise.all((jobs.results || []).map(job => retryTrashMirror(env, db, job.file_id)));
  }
  if (required) return confirmedTrashPage(db, offset);

  // Pre-takeover compatibility retains the original D1/KV merge and paging.
  const rows = db ? (await db.prepare(trashPageQuery(false)).bind(offset + PAGE_SIZE + 1, 0).all()).results || [] : [];
  const indexedCount = db ? Number((await db.prepare(TRASH_COUNT_QUERY).first())?.total || 0) : 0;
  const files = rows.map(trashPageEntry);
  const kvFiles = env.img_url?.list ? await listAllKeys(env) : [];
  for (const job of listedTreeJobs(env.img_url, kvFiles)) {
    const offset = files.findIndex(entry => entry.kind === 'folder' && entry.id === job.id);
    if (offset >= 0) files[offset] = job;
    else files.push(job);
  }
  for (const { name, metadata } of kvFiles) {
    if (!isFolderMarker({ name, metadata }) && metadata?.trashedAt && !metadata.trashTree &&
        !(db && metadata.trashMirror)) {
      files.push(entry(name, metadata, metadata.trashedAt));
    }
  }
  files.sort((a, b) => b.trashedAt - a.trashedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const total = indexedCount + files.length - rows.length;
  const entries = files.slice(offset, offset + PAGE_SIZE);
  return { entries, total, next: total > offset + PAGE_SIZE ? offset + PAGE_SIZE : null };
}

/**
 * @param env
 * @param {{id:string, action:'trash'|'restore', expected?:number, origin:string, location?:import('./metadata-d1.js').FileLocation, mount?:string}} options
 * @returns {Promise<{status:number, error?:string, entry?:ReturnType<typeof entry>, restoredFilePath?:string}>}
 */
export async function changeTrash(env, { id, action, expected, origin, location, mount }) {
  const db = await trashDb(env);
  const row = db ? await db.prepare(
    'SELECT * FROM files WHERE id = ? LIMIT 1'
  ).bind(deriveIndexId(id)).first() : null;
  if (!row && await isD1Required(env)) return { status: 404 };
  const found = row
    ? { kvKey: row.kv_key || row.id, record: rowToRecord(row), trashedAt: row.trashed_at }
    : await getRecordWithKey(env, id, { includeTrashed: true, skipIndex: true, fresh: true });
  const { kvKey, record } = found;
  if (row?.trash_group || row?.purge_started || record?.metadata?.trashTree) return { status: 409 };
  if (!record?.metadata || row?.is_folder || (id !== kvKey && id !== deriveIndexId(kvKey))) return { status: 404 };
  const { trashedAt: _marker, ...activeMetadata } = record.metadata;
  if (!shouldIncludeKey({ name: kvKey, metadata: activeMetadata })) return { status: 404 };

  if (location && (!row ||
      row.folder_path !== location.folderPath || row.file_name !== location.fileName ||
      row.storage !== location.storage || row.storage_key !== location.storageKey ||
      row.storage_extra !== location.storageExtra)) return { status: 409 };
  const previous = Number(found.trashedAt) || null;
  const restoring = action === 'restore';
  if (restoring && previous === null) {
    if (row && env.img_url) await retryTrashMirror(env, db, row.id);
    return { status: 200 };
  }
  if (restoring && previous !== expected) return { status: 409 };
  const next = restoring ? null : previous || Date.now();

  if (!row) {
    try {
      if (!(await writeTrashMirror(env, kvKey, next, false))) return { status: 404 };
    } catch (error) {
      if (Number(error?.status) !== 429 && !/429|too many requests/i.test(error?.message || '')) throw error;
      await new Promise(resolve => setTimeout(resolve, 1100));
      if (!(await writeTrashMirror(env, kvKey, next, false))) return { status: 404 };
    }
  }

  let restored;
  if (row && previous !== next) {
    if (restoring) {
      restored = await restoreIndexedFile(db, row);
      if (!restored) return { status: 409, error: '原位置存在冲突或文件状态已变化，请刷新回收站。' };
    } else {
      const result = await db.prepare(
        `UPDATE files SET trashed_at = ?
          WHERE id = ? AND trashed_at IS NULL AND is_folder = 0 AND trash_group IS NULL AND purge_started = 0
            AND folder_path IS ? AND file_name = ? AND storage = ? AND storage_key IS ? AND storage_extra IS ?
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM webdav_mount WHERE id = 1 AND root_path = ? AND invalidated = 0
            ))`
      ).bind(next, row.id, row.folder_path, row.file_name, row.storage, row.storage_key, row.storage_extra,
        mount || null, mount || null).run();
      if (!changedCount(result)) return { status: 409 };
    }
  }

  if (row && env.img_url) await retryTrashMirror(env, db, row.id);

  invalidateFileList();
  await Promise.allSettled([
    invalidateFileLookup(env, kvKey),
    purgeByteCache(origin, [kvKey, deriveIndexId(kvKey)]),
    env.img_url?.delete?.('fstat:__index__'),
  ]);

  return {
    status: 200,
    ...(next ? { entry: entry(kvKey, record.metadata, next) } : {}),
    ...(restored ? { restoredFilePath: restored } : {}),
  };
}

async function restoreIndexedFile(db, row) {
  const originalFolder = row.folder_path || null;
  const originalName = row.file_name;
  const extensionStart = originalName.lastIndexOf('.');
  const split = extensionStart > 0 ? extensionStart : originalName.length;
  const alternate = `${originalName.slice(0, split)}（已恢复 ${row.trashed_at}）${originalName.slice(split)}`;
  const candidates = [
    [originalFolder, originalName],
    [originalFolder, alternate],
    ...(originalFolder ? [[null, alternate]] : []),
  ];
  const restore = db.prepare(
    `UPDATE files SET trashed_at = NULL, folder_path = ?, file_name = ?
     WHERE id = ? AND trashed_at = ? AND is_folder = 0 AND trash_group IS NULL AND purge_started = 0
       AND NOT EXISTS (
         SELECT 1 FROM files AS active WHERE active.trashed_at IS NULL AND (
           (active.is_folder = 0 AND (
              (active.folder_path IS ? AND active.file_name = ?)
              OR instr(? || '/', COALESCE(active.folder_path || '/', '') || active.file_name || '/') = 1
           )) OR active.folder_path = ? OR instr(active.folder_path, ? || '/') = 1
         )
       )`
  );
  for (const [folder, name] of candidates) {
    const path = folder ? folder + '/' + name : name;
    const result = await restore.bind(folder, name, row.id, row.trashed_at, folder, name, folder || '', path, path).run();
    if (changedCount(result)) return path;
  }
  return null;
}

function folderEntry(id, path, trashedAt, purging = false) {
  return {
    id, kind: 'folder', name: path.split('/').at(-1),
    folderPath: path, trashedAt: Number(trashedAt), purging,
  };
}

export async function trashFolder(env, path, operation, origin, { mount = null, indexed = false } = {}) {
  const db = await trashDb(env);
  if (db && (indexed || await isD1Required(env))) {
    const previous = await db.prepare('SELECT original_path, trashed_at FROM folder_trash WHERE id = ?')
      .bind(operation).first();
    const result = await commitIndexedFolder(db, path, operation, previous?.trashed_at || Date.now(), mount);
    if (result.status === 200) invalidateFileList();
    return result;
  }
  return resumeTreeJob(env, { id: operation, path, action: 'trash', origin }, treeIndex(db));
}

function treeIndex(db) {
  return db ? { db, commit: (path, id, at) => commitIndexedFolder(db, path, id, at) } : null;
}

async function commitIndexedFolder(db, path, id, at, mount = null) {
  const existing = await db.prepare('SELECT original_path, trashed_at FROM folder_trash WHERE id = ?').bind(id).first();
  if (existing) {
    if (existing.original_path !== path || existing.trashed_at !== at) return { status: 409 };
    return { status: 200, entry: folderEntry(id, path, at) };
  }
  const subtree = '(folder_path = ? OR (folder_path >= ? AND folder_path < ?))';
  const bounds = [path, path + '/', path + '0'];
  const indexed = db.prepare(
    `INSERT INTO folder_trash (id, original_path, trashed_at)
     SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM folder_trash WHERE id = ?)
       AND (? IS NULL OR EXISTS (
         SELECT 1 FROM webdav_mount WHERE id = 1 AND root_path = ? AND invalidated = 0
       )) AND EXISTS (
       SELECT 1 FROM files WHERE trashed_at IS NULL AND ${subtree}
     )`
  ).bind(id, path, at, id, mount, mount, ...bounds);
  const move = db.prepare(
    `UPDATE files SET trash_group = ?, trashed_at = ?,
       id = CASE WHEN is_folder = 1 THEN 'trash-folder:' || ? || ':' || id ELSE id END,
       kv_key = CASE WHEN is_folder = 1 THEN NULL ELSE kv_key END
     WHERE trashed_at IS NULL AND ${subtree}
       AND changes() > 0
       AND EXISTS (SELECT 1 FROM folder_trash WHERE id = ?)`
  ).bind(id, at, id, ...bounds, id);

  const [created] = await db.batch([indexed, move]);
  if (!changedCount(created)) {
    const previous = await db.prepare('SELECT 1 FROM folder_trash WHERE id = ? AND trashed_at = ? AND original_path = ?')
      .bind(id, at, path).first();
    if (!previous) return { status: 404, error: '找不到可回收的目录。' };
  }
  return { status: 200, entry: folderEntry(id, path, at) };
}

async function restoreFolder(db, folder) {
  const original = folder.original_path;
  const parent = original.split('/').slice(0, -1).join('/') || null;
  const leaf = original.split('/').at(-1);
  const claim = db.prepare(
    `UPDATE folder_trash SET restore_path = ?
      WHERE id = ? AND trashed_at = ? AND purging = 0
        AND NOT EXISTS (
          SELECT 1 FROM files WHERE trashed_at IS NULL AND
            (folder_path = ? OR instr(folder_path, ? || '/') = 1
              OR (is_folder = 0 AND instr(? || '/', CASE
                WHEN folder_path IS NULL THEN file_name || '/'
                ELSE folder_path || '/' || file_name || '/' END) = 1))
        )`
  );
  const restore = db.prepare(
    `UPDATE files SET
       folder_path = ? || substr(folder_path, length(?) + 1),
       file_name = CASE WHEN is_folder = 1 THEN ? || substr(folder_path, length(?) + 1) ELSE file_name END,
       id = CASE WHEN is_folder = 1 THEN 'folder:' || ? || substr(folder_path, length(?) + 1) ELSE id END,
       kv_key = CASE WHEN is_folder = 1 THEN 'folder:' || ? || substr(folder_path, length(?) + 1) ELSE kv_key END,
       trash_group = NULL, trashed_at = NULL
     WHERE trash_group = ? AND EXISTS (
       SELECT 1 FROM folder_trash WHERE id = ? AND restore_path = ?
     )`
  );
  // 原父目录已删除时补齐路径标记，使其他目录入口也能访问恢复后的目录。
  const ensureAncestors = db.prepare(
    `WITH RECURSIVE paths(path, remaining) AS (
       SELECT '', ?
       UNION ALL
       SELECT CASE WHEN path = '' THEN '' ELSE path || '/' END
                || substr(remaining, 1, instr(remaining || '/', '/') - 1),
              substr(remaining, instr(remaining || '/', '/') + 1)
         FROM paths WHERE remaining <> ''
     )
     INSERT OR IGNORE INTO files (id, kv_key, is_folder, storage, file_name, folder_path, uploaded_at)
     SELECT 'folder:' || path, 'folder:' || path, 1, 'folder', path, path, ?
       FROM paths WHERE path <> '' AND EXISTS (
         SELECT 1 FROM folder_trash WHERE id = ? AND restore_path = ?
       )`
  );
  const finish = db.prepare('DELETE FROM folder_trash WHERE id = ? AND restore_path = ?');
  const alternate = `${leaf}（已恢复 ${folder.id.slice(0, 8)}）`;
  const candidates = new Set([original, parent ? parent + '/' + alternate : alternate, alternate]);
  for (const path of candidates) {
    const [claimed] = await db.batch([
      claim.bind(path, folder.id, folder.trashed_at, path, path, path),
      restore.bind(path, original, path, original, path, original, path, original, folder.id, folder.id, path),
      ensureAncestors.bind(path, Date.now(), folder.id, path),
      finish.bind(folder.id, path),
    ]);
    if (changedCount(claimed)) {
      invalidateFileList();
      return { status: 200, restoredPath: path };
    }
  }
  return { status: 409, error: '目录状态已变化，或恢复位置已有同名项目。' };
}

// In rollback mode the index can miss older KV-only aliases. Bound the work
// before performing any destructive request; larger stores can finish D1 cutover.
async function protectLegacyReferences(env, key, wanted, protectedObjects) {
  if (!wanted.length || wanted.every(ref => protectedObjects.has(ref))) return;
  let cursor;
  let manifestReads = 0;
  for (let page = 0; page < 5; page++) {
    const result = await env.img_url.list({ limit: 1000, cursor });
    for (const item of result.keys || []) {
      if (item.name === key || !item.metadata || item.metadata.trashPurged || isFolderMarker(item)) continue;
      const storage = inferStorageType(item.name, item.metadata);
      const telegram = isTelegramStorage(storage);
      if (!wanted.some(ref => ref.startsWith((telegram ? 'telegram' : storage) + ':'))) continue;
      let metadata = item.metadata;
      if (telegram && (metadata.chunked || metadata.telegramChunked)) {
        if (++manifestReads > 8) throw new Error('Too many legacy Telegram manifests to verify');
        metadata = hydrateKvRecord(await env.img_url.getWithMetadata(item.name))?.metadata;
        if (!metadata) throw new Error('Legacy Telegram manifest unavailable');
      }
      for (const ref of storageReferences(item.name, metadata, storage)) {
        if (wanted.includes(ref)) protectedObjects.add(ref);
      }
      if (wanted.every(ref => protectedObjects.has(ref))) return;
    }
    if (result.list_complete) return;
    if (!result.cursor || result.cursor === cursor) break;
    cursor = result.cursor;
  }
  throw new Error('Legacy storage references cannot be verified within the request budget');
}

async function purgeIndexedFile(env, db, row, origin, direct = false) {
  const now = Date.now();
  const lease = now + 120_000;
  const claimed = await db.prepare(
    `UPDATE files SET purge_started = 1, purge_lease_until = ?, trashed_at = COALESCE(trashed_at, ?)
      WHERE id = ? AND trashed_at IS ? AND trash_group IS ? AND purge_started < 2
        AND storage = ? AND storage_key IS ? AND storage_extra IS ?
        AND (? = 0 OR (folder_path IS ? AND file_name = ?))
        AND NOT EXISTS (
          SELECT 1 FROM files AS other WHERE other.purge_lease_until > ?
            AND (other.id = files.id OR other.storage = files.storage
              OR (other.storage IN ('telegram', 'kv') AND files.storage IN ('telegram', 'kv')))
        )
        AND NOT EXISTS (SELECT 1 FROM file_trash_mirror WHERE file_id = ? AND lease_until > ?)`
  ).bind(lease, now, row.id, row.trashed_at, row.trash_group, row.storage, row.storage_key, row.storage_extra,
    Number(direct), row.folder_path, row.file_name, now, row.id, now).run();
  if (!changedCount(claimed)) return { status: 409, error: '项目状态已变化或存储清理仍在进行，请稍后重试。' };

  const key = row.kv_key || row.id;
  try {
    const state = await db.prepare('SELECT purge_payload_done, storage_extra FROM files WHERE id = ? AND purge_lease_until = ?')
      .bind(row.id, lease).first();
    if (!state) return { status: 409 };
    const { metadata } = rowToRecord({ ...row, storage_extra: state.storage_extra });
    const telegram = isTelegramStorage(row.storage);
    const completedMessages = new Set(metadata.trashDeletedTelegram || []);
    let telegramCleanup = telegram ? metadata.trashTelegramCleanup || { reason: 'unknown' } : undefined;
    let payloadOutcome = metadata.trashPayloadOutcome || 'confirmed';
    if (!state.purge_payload_done) {
      invalidateFileList();
      await Promise.allSettled([invalidateFileLookup(env, key), purgeByteCache(origin, [key, row.id])]);
      const fallback = Boolean(env.img_url) && !await isD1Required(env);
      if (fallback) {
        await writeTrashMirror(env, key, Number(row.trashed_at) || now, true, row.folder_path, row.file_name);
      }
      if (telegram) {
        const ids = telegramMessageIds(metadata);
        try {
          const protectedObjects = new Set();
          const identity=[String(metadata.collectTelegram?.botId||''),String(metadata.collectTelegram?.chatId||'')];
          const jsonScope="CASE WHEN json_valid(other.storage_extra) THEN other.storage_extra ELSE '{}' END";
          const scope="COALESCE(json_extract("+jsonScope+", '$.collectTelegram.botId'),'')=? AND COALESCE(json_extract("+jsonScope+", '$.collectTelegram.chatId'),'')=?";
          const shared = ids.length && row.storage_key && await db.prepare(
            `SELECT 1 FROM files other WHERE storage IN ('telegram', 'kv') AND storage_key = ?
              AND id <> ? AND is_folder = 0 AND purge_started < 2 AND ${scope} LIMIT 1`
          ).bind(row.storage_key, row.id,...identity).first();
          if (shared) {
            for (const id of ids) protectedObjects.add(telegramStorageReference(metadata,id));
          } else if (ids.length) {
            // 同一 Telegram 消息可能被不同索引键的单文件或分片清单引用。
            const matches = await db.prepare(
              `SELECT DISTINCT CAST(ref.atom AS INTEGER) AS id
                 FROM files AS other,
                      json_tree(CASE WHEN json_valid(other.storage_extra) THEN other.storage_extra ELSE '{}' END) AS ref
                WHERE other.id <> ? AND other.is_folder = 0 AND other.purge_started < 2
                  AND other.storage IN ('telegram', 'kv')
                  AND ref.key IN ('telegramMessageId', 'msgId', 'messageId')
                  AND CAST(ref.atom AS INTEGER) IN (SELECT value FROM json_each(?)) AND ${scope}`
            ).bind(row.id, JSON.stringify(ids),...identity).all();
            for (const match of matches.results || []) protectedObjects.add(telegramStorageReference(metadata,match.id));
          }
          if (fallback) await protectLegacyReferences(env, key, storageReferences(key, metadata), protectedObjects);
          telegramCleanup = await purgeTrashFile(env, row.storage, metadata, { protectedObjects, completedMessages });
        } catch {
          telegramCleanup = { unconfirmed: ids.length, reason: 'ownership' };
        }
        if (telegramCleanup.unconfirmed || telegramCleanup.incomplete) {
          await db.prepare(
            `UPDATE files SET storage_extra = json_set(COALESCE(storage_extra, '{}'), '$.trashTelegramCleanup', json(?),
                                                     '$.trashDeletedTelegram', json(?))
              WHERE id = ? AND purge_lease_until = ?`
          ).bind(JSON.stringify(telegramCleanup), JSON.stringify([...completedMessages]), row.id, lease).run();
          return { status: 502, error: '项目链接已撤销，Telegram 仍有消息未确认清理。', telegramCleanup };
        }
      } else if (!row.storage_key || !await db.prepare(
        'SELECT 1 FROM files WHERE storage = ? AND storage_key = ? AND id <> ? AND is_folder = 0 AND purge_started < 2 LIMIT 1'
      ).bind(row.storage, row.storage_key, row.id).first()) {
        try {
          if (row.storage === 'github' && !metadata.githubMode) {
            const raw = await env.img_url?.getWithMetadata?.(key);
            const stored = raw?.metadata;
            if (!stored?.githubMode || stored.githubStorageKey !== metadata.githubStorageKey) {
              return { status: 409, error: '旧版 GitHub 记录缺少可确认的存储位置，无法安全删除。' };
            }
            for (const field of ['githubMode', 'githubPath', 'githubAssetId', 'githubReleaseId', 'githubAssetName', 'githubRepo', 'githubSha', 'githubBranch', 'storageNode']) {
              if (stored[field] != null) metadata[field] = stored[field];
            }
          }
          const wanted = storageReferences(key, metadata, row.storage);
          const protectedObjects = new Set();
          if (fallback) await protectLegacyReferences(env, key, wanted, protectedObjects);
          if (protectedObjects.size) payloadOutcome = 'shared';
          else await purgeTrashFile(env, row.storage, metadata, { key });
        } catch (error) {
          console.warn('Trash payload purge pending:', row.storage, error?.name);
          return { status: 502, error: '存储节点未确认清理。项目仍留在回收站，可继续彻底删除。' };
        }
      } else {
        payloadOutcome = 'shared';
      }
      if (telegramCleanup?.shared) payloadOutcome = 'shared';

      const confirmed = await db.prepare(
        `UPDATE files SET purge_payload_done = 1,
            storage_extra = json_patch(CASE WHEN json_valid(storage_extra) THEN storage_extra ELSE '{}' END, json(?))
          WHERE id = ? AND purge_lease_until = ?`
      ).bind(JSON.stringify({ trashPayloadOutcome: payloadOutcome, trashTelegramCleanup: telegramCleanup }),
        row.id, lease).run();
      if (!changedCount(confirmed)) return { status: 409 };
    }
    await cleanupShareSlugMapping(env, metadata, key, { strict: true });
    await deleteThumb(env, key, { strict: true });
    await env.img_url?.delete?.(key);
    await env.img_url?.delete?.(DOWNLOAD_COUNT_PREFIX + key);
    await invalidateFileLookup(env, key);
    await purgeByteCache(origin, [key, row.id]);
    // 普通墓碑拦截尚未失效的 KV 副本。Telegram 墓碑也会阻止签名直链重新回填记录。
    const [removed] = await db.batch([
      db.prepare(
        `UPDATE files SET purge_started = 2, purge_lease_until = 0, updated_at = ?,
           storage_key = NULL, storage_extra = ?, file_name = '', file_size = 0, mime = NULL,
           folder_path = NULL, trash_group = NULL, content_sha = NULL, share_slug = NULL,
           share_password_salt = NULL, share_password_hash = NULL, share_title = NULL, share_description = NULL,
           share_download_count = 0, share_max_downloads = 0, share_expires_at = NULL
         WHERE id = ? AND purge_lease_until = ?`
      ).bind(Date.now(), JSON.stringify({
        trashPayloadOutcome: payloadOutcome, trashTelegramCleanup: telegramCleanup,
        // Old Telegram signed URLs must stay revoked after this R2 record is purged.
        movedFromTelegram: metadata.movedFromTelegram === true || undefined,
      }), row.id, lease),
      db.prepare(
        `DELETE FROM file_trash_mirror WHERE file_id = ?
          AND EXISTS (SELECT 1 FROM files WHERE id = ? AND purge_started = 2)`
      ).bind(row.id, row.id),
    ]);
    invalidateFileList();
    return { status: changedCount(removed) ? 200 : 409, telegramCleanup, payloadOutcome };
  } finally {
    await db.prepare('UPDATE files SET purge_lease_until = 0 WHERE id = ? AND purge_lease_until = ?')
      .bind(row.id, lease).run().catch(() => {
        console.warn('File purge lease release deferred.');
      });
  }
}

// Direct deletion and recycle-bin purge share the same durable claim and storage cleanup.
export async function deleteManagedFile(env, { id, origin }) {
  const db = await trashDb(env);
  const row = db && await db.prepare('SELECT * FROM files WHERE id = ?')
    .bind(deriveIndexId(id)).first();
  if (!row) {
    const result = await changeTrash(env, { id, origin, action: 'trash' });
    return result.entry ? { ...result, status: 202, key: result.entry.id } : result;
  }

  const key = row.kv_key || row.id;
  if (row.is_folder || row.trash_group || (id !== key && id !== row.id)) return { status: 404 };
  if (row.purge_started === 2) {
    const { trashTelegramCleanup, trashPayloadOutcome } = rowToRecord(row).metadata;
    return { status: 200, key, telegramCleanup: trashTelegramCleanup, payloadOutcome: trashPayloadOutcome };
  }
  if (row.trashed_at && row.purge_started === 0) return { status: 409, error: '请从回收站操作。' };
  return { ...await purgeIndexedFile(env, db, row, origin, !row.trashed_at), key };
}

export async function purgeFile(env, { id, expected, origin }) {
  const db = await trashDb(env);
  if (!db) return { status: 503, error: '安全的永久删除需要启用 D1 文件索引。' };
  const row = await db.prepare(
    `SELECT * FROM files WHERE id = ? AND is_folder = 0 AND trash_group IS NULL
       AND trashed_at = ?`
  ).bind(deriveIndexId(id), expected).first();
  if (!row || (id !== row.kv_key && id !== row.id)) {
    return { status: 409, error: '该文件未入 D1 回收索引，或状态已变化。' };
  }
  if (row.purge_started === 2) {
    const { metadata } = rowToRecord(row);
    return { status: 200, telegramCleanup: metadata.trashTelegramCleanup, payloadOutcome: metadata.trashPayloadOutcome };
  }
  return purgeIndexedFile(env, db, row, origin);
}

export async function changeFolderTrash(env, { id, action, expected, origin }) {
  const db = await trashDb(env);
  const options = { id, action, expected, origin };
  if (action === 'resume') return resumeTreeJob(env, options, treeIndex(db));
  const folder = db ? await db.prepare('SELECT * FROM folder_trash WHERE id = ? AND trashed_at = ?')
    .bind(id, expected).first() : null;
  if (!folder) {
    if (await isD1Required(env) || !isTreeJobId(id)) return { status: 404 };
    return resumeTreeJob(env, options, treeIndex(db));
  }
  if (action === 'restore') return restoreFolder(db, folder);

  const claimed = await db.prepare(
    'UPDATE folder_trash SET purging = 1 WHERE id = ? AND trashed_at = ?'
  ).bind(id, expected).run();
  if (!changedCount(claimed)) return { status: 409 };
  const next = await db.prepare(
    'SELECT * FROM files WHERE trash_group = ? AND is_folder = 0 ORDER BY id LIMIT 1'
  ).bind(id).first();
  if (next) {
    const result = await purgeIndexedFile(env, db, next, origin);
    return result.status === 200 ? { ...result, pending: true } : result;
  }
  await db.batch([
    db.prepare('DELETE FROM files WHERE trash_group = ? AND is_folder = 1').bind(id),
    db.prepare('DELETE FROM folder_trash WHERE id = ? AND purging = 1').bind(id),
  ]);
  return { status: 200 };
}
