import { d1Unavailable, isD1Required } from './d1-authority.js';
import { changedCount } from './d1-result.js';
import { deriveIndexId, getRecordWithKey, hydrateKvRecord, invalidateFileLookup } from './file-record.js';
import { inferStorageType, invalidateFileList, isFolderMarker, listAllKeys, shouldIncludeKey } from './file-list.js';
import { isD1Enabled, rowToRecord } from './metadata-d1.js';
import { ensureSchema } from './schema.js';
import { purgeByteCache } from './byte-cache.js';
import { cleanupShareSlugMapping } from './share-options.js';
import { deleteThumb } from './thumb-store.js';
import { canRecoverTelegramTrashLocator, hasTelegramTrashLocator, purgeTrashFile } from './purge-trash-file.js';
import { isTreeJobId, listedTreeJobs, resumeTreeJob } from './kv-folder-trash.js';

const PAGE_SIZE = 50;
const PURGE_TOMBSTONE_MS = 24 * 60 * 60 * 1000;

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

export async function listTrash(env, offset) {
  const db = await trashDb(env);
  const required = await isD1Required(env);
  if (db) {
    await db.prepare('DELETE FROM files WHERE purge_started = 2 AND updated_at < ?')
      .bind(Date.now() - PURGE_TOMBSTONE_MS).run();
  }
  if (db && env.img_url) {
    const jobs = await db.prepare(
      `SELECT m.file_id FROM file_trash_mirror m JOIN files f ON f.id = m.file_id
       WHERE m.pending = 1 AND f.purge_started = 0 ORDER BY m.file_id LIMIT 6`
    ).all();
    await Promise.all((jobs.results || []).map(job => retryTrashMirror(env, db, job.file_id)));
  }
  const rows = db ? (await db.prepare(
    `SELECT COALESCE(kv_key, id) AS id, file_name, file_size, folder_path, storage,
            trashed_at, 'file' AS kind, purge_started AS purging
       FROM files WHERE trashed_at IS NOT NULL AND is_folder = 0 AND trash_group IS NULL AND purge_started < 2
     UNION ALL
     SELECT id, NULL, NULL, original_path, NULL, trashed_at, 'folder', purging FROM folder_trash
     ORDER BY trashed_at DESC, id ASC LIMIT ? OFFSET ?`
  ).bind(required ? PAGE_SIZE : offset + PAGE_SIZE + 1, required ? offset : 0).all()).results || [] : [];
  const indexedCount = db ? Number((await db.prepare(
    `SELECT (SELECT COUNT(*) FROM files
              WHERE trashed_at IS NOT NULL AND is_folder = 0 AND trash_group IS NULL AND purge_started < 2)
          + (SELECT COUNT(*) FROM folder_trash) AS total`
  ).first())?.total || 0) : 0;
  const files = rows.map(row => row.kind === 'folder'
    ? folderEntry(row.id, row.folder_path, row.trashed_at, Boolean(row.purging))
    : {
        ...entry(row.id, {
          fileName: row.file_name, fileSize: row.file_size, folderPath: row.folder_path, storage: row.storage,
        }, row.trashed_at),
        purging: Boolean(row.purging),
      });
  if (required) {
    return { entries: files, total: indexedCount, next: indexedCount > offset + PAGE_SIZE ? offset + PAGE_SIZE : null };
  }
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

export async function changeTrash(env, { id, action, expected, origin }) {
  const db = await trashDb(env);
  const row = db ? await db.prepare(
    'SELECT * FROM files WHERE id = ? LIMIT 1'
  ).bind(deriveIndexId(id)).first() : null;
  if (!row && await isD1Required(env)) return { status: 404 };
  const found = row
    ? { kvKey: row.kv_key || row.id, record: rowToRecord(row), trashedAt: row.trashed_at }
    : await getRecordWithKey(env, id, { includeTrashed: true, skipIndex: true });
  const { kvKey, record } = found;
  if (row?.trash_group || row?.purge_started || record?.metadata?.trashTree) return { status: 409 };
  if (!record?.metadata || row?.is_folder || (id !== kvKey && id !== deriveIndexId(kvKey))) return { status: 404 };
  const { trashedAt: _marker, ...activeMetadata } = record.metadata;
  if (!shouldIncludeKey({ name: kvKey, metadata: activeMetadata })) return { status: 404 };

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
          WHERE id = ? AND trashed_at IS NULL AND is_folder = 0 AND trash_group IS NULL AND purge_started = 0`
      ).bind(next, row.id).run();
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
    `UPDATE files SET trashed_at = NULL, folder_path = ?, file_name = ?,
       content_sha = CASE WHEN EXISTS (
         SELECT 1 FROM files AS active WHERE active.content_sha = files.content_sha
           AND active.trashed_at IS NULL AND active.id <> files.id
       ) THEN NULL ELSE content_sha END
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

export async function trashFolder(env, path, operation, origin) {
  const db = await trashDb(env);
  if (db && await isD1Required(env)) {
    const previous = await db.prepare('SELECT original_path, trashed_at FROM folder_trash WHERE id = ?')
      .bind(operation).first();
    const result = await commitIndexedFolder(db, path, operation, previous?.trashed_at || Date.now());
    if (result.status === 200) invalidateFileList();
    return result;
  }
  return resumeTreeJob(env, { id: operation, path, action: 'trash', origin }, treeIndex(db));
}

function treeIndex(db) {
  return db ? { db, commit: (path, id, at) => commitIndexedFolder(db, path, id, at) } : null;
}

async function commitIndexedFolder(db, path, id, at) {
  const existing = await db.prepare('SELECT original_path, trashed_at FROM folder_trash WHERE id = ?').bind(id).first();
  if (existing) {
    if (existing.original_path !== path || existing.trashed_at !== at) return { status: 409 };
    return { status: 200, entry: folderEntry(id, path, at) };
  }
  const subtree = '(folder_path = ? OR (folder_path >= ? AND folder_path < ?))';
  const bounds = [path, path + '/', path + '0'];
  const indexed = db.prepare(
    `INSERT INTO folder_trash (id, original_path, trashed_at)
     SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM folder_trash WHERE id = ?) AND EXISTS (
       SELECT 1 FROM files WHERE trashed_at IS NULL AND ${subtree}
     )`
  ).bind(id, path, at, id, ...bounds);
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
       content_sha = CASE WHEN content_sha IS NOT NULL AND EXISTS (
         SELECT 1 FROM files AS active WHERE active.content_sha = files.content_sha
           AND active.trashed_at IS NULL AND active.id <> files.id
       ) THEN NULL ELSE content_sha END,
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

async function purgeIndexedFile(env, db, row, origin) {
  const now = Date.now();
  const lease = now + 120_000;
  const claimed = await db.prepare(
    `UPDATE files SET purge_started = 1, purge_lease_until = ?
      WHERE id = ? AND trashed_at = ? AND trash_group IS ? AND purge_started < 2
        AND NOT EXISTS (SELECT 1 FROM files WHERE purge_lease_until > ?)
        AND NOT EXISTS (SELECT 1 FROM file_trash_mirror WHERE file_id = ? AND lease_until > ?)`
  ).bind(lease, row.id, row.trashed_at, row.trash_group, now, row.id, now).run();
  if (!changedCount(claimed)) return { status: 409, error: '项目状态已变化或存储清理仍在进行，请稍后重试。' };

  const key = row.kv_key || row.id;
  try {
    const state = await db.prepare('SELECT purge_payload_done, storage_extra FROM files WHERE id = ? AND purge_lease_until = ?')
      .bind(row.id, lease).first();
    if (!state) return { status: 409 };
    const { metadata } = rowToRecord({ ...row, storage_extra: state.storage_extra });
    if (!state.purge_payload_done) {
      const shared = row.storage_key && await db.prepare(
        'SELECT 1 FROM files WHERE storage = ? AND storage_key = ? AND id <> ? AND is_folder = 0 LIMIT 1'
      ).bind(row.storage, row.storage_key, row.id).first();
      if (!shared) {
        try {
          if (row.storage === 'github' && !metadata.githubMode) {
            const raw = await env.img_url?.getWithMetadata?.(key);
            const stored = raw?.metadata;
            if (!stored?.githubMode || stored.githubStorageKey !== metadata.githubStorageKey) {
              return { status: 409, error: '旧版 GitHub 记录缺少可确认的存储位置，无法安全删除。' };
            }
            for (const field of ['githubMode', 'githubPath', 'githubAssetId', 'githubReleaseId', 'githubAssetName']) {
              if (stored[field] != null) metadata[field] = stored[field];
            }
          }
          let telegramPending = metadata.trashPendingTelegram;
          if ((row.storage === 'telegram' || row.storage === 'kv') && !hasTelegramTrashLocator(metadata)) {
            const raw = await env.img_url?.getWithMetadata?.(key);
            const stored = hydrateKvRecord(raw)?.metadata;
            const storage = stored && inferStorageType(key, stored);
            if ((storage === 'telegram' || storage === 'kv') &&
                Number(stored.fileSize) === Number(row.file_size) &&
                (Number(stored.trashedAt) === Number(row.trashed_at) ||
                  (row.uploaded_at > 0 && Number(stored.TimeStamp) === Number(row.uploaded_at))) &&
                canRecoverTelegramTrashLocator(metadata, stored)) {
              const locator = {};
              for (const field of ['telegramChunked', 'telegramChunks', 'telegramMessageId', 'telegramChatId']) {
                if (stored[field] != null) locator[field] = stored[field];
              }
              // An old queue may have been created from the incomplete locator.
              if (Array.isArray(telegramPending)) {
                telegramPending = undefined;
                locator.trashPendingTelegram = null;
              }
              const recovered = await db.prepare(
                `UPDATE files
                    SET storage_extra = json_patch(CASE WHEN json_valid(storage_extra) THEN storage_extra ELSE '{}' END, json(?))
                  WHERE id = ? AND purge_lease_until = ?`
              ).bind(JSON.stringify(locator), row.id, lease).run();
              if (!changedCount(recovered)) return { status: 409 };
              Object.assign(metadata, locator);
            }
          }
          const progress = await purgeTrashFile(env, row.storage, metadata, { key, telegramPending });
          if (progress?.telegramPending) {
            const saved = await db.prepare(
              `UPDATE files SET storage_extra = json_set(COALESCE(storage_extra, '{}'), '$.trashPendingTelegram', json(?))
                WHERE id = ? AND purge_lease_until = ?`
            ).bind(JSON.stringify(progress.telegramPending), row.id, lease).run();
            if (!changedCount(saved)) return { status: 409 };
          }
          if (progress?.error) return { status: progress.status, error: progress.error };
          if (progress?.telegramPending) return { status: 200, pending: true };
        } catch (error) {
          console.warn('Trash payload purge pending:', row.storage, error?.name);
          return { status: 502, error: '存储节点未确认清理。项目仍留在回收站，可继续彻底删除。' };
        }
      }
      const confirmed = await db.prepare('UPDATE files SET purge_payload_done = 1 WHERE id = ? AND purge_lease_until = ?')
        .bind(row.id, lease).run();
      if (!changedCount(confirmed)) return { status: 409 };
    }
    await cleanupShareSlugMapping(env, metadata, key);
    await deleteThumb(env, key);
    await env.img_url?.delete?.(key);
    await invalidateFileLookup(env, key);
    await purgeByteCache(origin, [key, row.id]);
    // 保留短期索引墓碑，防止删除后仍命中边缘节点上尚未失效的 KV 副本。
    const [removed] = await db.batch([
      db.prepare(
        `UPDATE files SET purge_started = 2, purge_lease_until = 0, updated_at = ?,
           storage_key = NULL, storage_extra = NULL, file_name = '', file_size = 0, mime = NULL,
           folder_path = NULL, trash_group = NULL, content_sha = NULL, share_slug = NULL,
           share_password_salt = NULL, share_password_hash = NULL, share_title = NULL, share_description = NULL
         WHERE id = ? AND purge_lease_until = ?`
      ).bind(Date.now(), row.id, lease),
      db.prepare(
        `DELETE FROM file_trash_mirror WHERE file_id = ?
          AND EXISTS (SELECT 1 FROM files WHERE id = ? AND purge_started = 2)`
      ).bind(row.id, row.id),
    ]);
    invalidateFileList();
    return { status: changedCount(removed) ? 200 : 409 };
  } finally {
    await db.prepare('UPDATE files SET purge_lease_until = 0 WHERE id = ? AND purge_lease_until = ?')
      .bind(row.id, lease).run();
  }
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
  if (row.purge_started === 2) return { status: 200 };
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
    return result.status === 200 ? { status: 200, pending: true } : result;
  }
  await db.batch([
    db.prepare('DELETE FROM files WHERE trash_group = ? AND is_folder = 1').bind(id),
    db.prepare('DELETE FROM folder_trash WHERE id = ? AND purging = 1').bind(id),
  ]);
  return { status: 200 };
}
