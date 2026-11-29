import { changedCount } from './d1-result.js';
import { deriveIndexId, getRecordWithKey, invalidateFileLookup } from './file-record.js';
import { inferStorageType, invalidateFileList, listAllKeys, shouldIncludeKey } from './file-list.js';
import { isD1Enabled, rowToRecord } from './metadata-d1.js';
import { ensureSchema } from './schema.js';
import { purgeByteCache } from './byte-cache.js';

const PAGE_SIZE = 50;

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
  if (!isD1Enabled(env)) return null;
  const schema = await ensureSchema(env);
  if (!schema.ok) throw new Error('File trash schema unavailable');
  return env.DB;
}

async function writeTrashMirror(env, key, next, indexed, folderPath) {
  const raw = await env.img_url?.getWithMetadata?.(key);
  if (!raw?.metadata) return false;
  const { trashedAt, trashMirror, ...metadata } = raw.metadata;
  const folderChanged = indexed && (metadata.folderPath || null) !== (folderPath || null);
  if ((Number(trashedAt) || null) === next && !folderChanged) return true;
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
        `SELECT m.version, f.kv_key, f.trashed_at, f.folder_path
           FROM file_trash_mirror m JOIN files f ON f.id = m.file_id
          WHERE m.file_id = ? AND m.pending = 1 AND m.lease = ?`
      ).bind(id, lease).first();
      if (!job) return;
      await writeTrashMirror(env, job.kv_key || id, Number(job.trashed_at) || null, true, job.folder_path);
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
  if (db && env.img_url) {
    const jobs = await db.prepare('SELECT file_id FROM file_trash_mirror WHERE pending = 1 ORDER BY file_id LIMIT 20').all();
    await Promise.all((jobs.results || []).map(job => retryTrashMirror(env, db, job.file_id)));
  }
  const rows = db ? (await db.prepare(
    `SELECT id, kv_key, file_name, file_size, folder_path, storage, trashed_at FROM files
     WHERE trashed_at IS NOT NULL AND is_folder = 0
     ORDER BY trashed_at DESC, COALESCE(kv_key, id) ASC LIMIT ?`
  ).bind(offset + PAGE_SIZE + 1).all()).results || [] : [];
  const indexedCount = db ? Number((await db.prepare(
    'SELECT COUNT(*) AS total FROM files WHERE trashed_at IS NOT NULL AND is_folder = 0'
  ).first())?.total || 0) : 0;
  const files = rows.map(row => entry(row.kv_key || row.id, {
    fileName: row.file_name, fileSize: row.file_size, folderPath: row.folder_path, storage: row.storage,
  }, row.trashed_at));
  const kvFiles = env.img_url?.list ? await listAllKeys(env) : [];
  for (const { name, metadata } of kvFiles) {
    if (metadata?.trashedAt && !(db && metadata.trashMirror)) {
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
  const found = row
    ? { kvKey: row.kv_key || row.id, record: rowToRecord(row), trashedAt: row.trashed_at }
    : await getRecordWithKey(env, id, { includeTrashed: true, skipIndex: true });
  const { kvKey, record } = found;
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

  if (row && previous !== next) {
    // 同内容的文件可能已重新上传。恢复原文件时，现有文件保留去重索引。
    const result = await db.prepare(
      `UPDATE files SET trashed_at = ?,
         folder_path = CASE WHEN ? IS NULL AND folder_path IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM files AS sibling
           WHERE sibling.trashed_at IS NULL AND sibling.id <> files.id
             AND (sibling.folder_path = files.folder_path OR instr(sibling.folder_path, files.folder_path || '/') = 1)
         ) THEN NULL ELSE folder_path END,
         content_sha = CASE WHEN ? IS NULL AND EXISTS (
           SELECT 1 FROM files AS active WHERE active.content_sha = files.content_sha
            AND active.trashed_at IS NULL AND active.id <> files.id
         ) THEN NULL ELSE content_sha END
       WHERE id = ? AND trashed_at IS ? AND is_folder = 0`
    ).bind(next, next, next, row.id, previous).run();
    if (!changedCount(result)) return { status: 409 };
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
  };
}
