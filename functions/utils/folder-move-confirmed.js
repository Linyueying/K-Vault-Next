// @ts-check
import { ensureSchema } from './schema.js';
import { inferFileType } from './file-type.js';

/** @typedef {import('./schema.js').BoundMigrationEnv} BoundMigrationEnv */
/** @typedef {import('./schema.js').MigrationReceipt} MigrationReceipt */
/**
 * @param {unknown} value
 * @returns {value is number}
 */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
/** @param {MigrationReceipt|undefined} receipt @returns {number|null} */
function confirmedChanges(receipt) {
  const meta = receipt?.meta;
  if (receipt?.success !== true || !meta || typeof meta !== 'object' ||
      !('changes' in meta) || !count(meta.changes)) return null;
  return meta.changes;
}

// D1 meta.changes includes trigger writes in the current runtime, unlike
// SQLite changes(). Read the directly affected row count inside this batch.
/** @param {MigrationReceipt|undefined} receipt @returns {number|null} */
function directChanges(receipt) {
  if (receipt?.success !== true || !Array.isArray(receipt.results) ||
      receipt.results.length !== 1 || !count(receipt.results[0]?.n)) return null;
  return receipt.results[0].n;
}

/**
 * Move the native organizer's entire live source tree only into an absent
 * target. The condition is materialized in the write itself: a separate
 * preflight outside the transaction would allow two clients to merge trees.
 * The old API and WebDAV keep their own existing semantics.
 * @param {BoundMigrationEnv} env
 * @param {string} sourcePath Already validated, non-root, literal source.
 * @param {string} targetPath Already validated, different and outside source.
 * @returns {Promise<{status:200,updatedFiles:number,updatedMarkers:number}|{status:404|409|503,error:string}>}
 */
export async function moveFolderTreeToAbsentTarget(env, sourcePath, targetPath) {
  /** @type {{status:503,error:string}} */
  const unconfirmed = { status:503, error:'目录移动结果未确认，请刷新核对原目录和目标位置。' };
  if (!sourcePath || !targetPath || sourcePath === targetPath || targetPath.startsWith(sourcePath + '/') ||
      typeof env?.DB?.batch !== 'function') return unconfirmed;
  const schema = await ensureSchema(env).catch(() => ({ok:false}));
  if (!schema.ok) return unconfirmed;

  // Exact BINARY path or descendants only. Neither LIKE wildcards nor adjacent
  // case variants are part of the source/target tree.
  const subtree = '(folder_path = ? COLLATE BINARY OR (folder_path >= ? COLLATE BINARY AND folder_path < ? COLLATE BINARY))';
  const source = [sourcePath, sourcePath + '/', sourcePath + '0'];
  const target = [targetPath, targetPath + '/', targetPath + '0'];
  const rootKey = 'folder:' + targetPath;
  const occupied = `EXISTS (SELECT 1 FROM files WHERE trashed_at IS NULL AND ${subtree})
    OR EXISTS (SELECT 1 FROM files WHERE id = ? OR kv_key = ?)`;
  const targetBindings = [...target, rootKey, rootKey];
  const ts = Date.now();
  try {
    const receipts = await env.DB.batch([
      // Same transaction's pre-write state distinguishes confirmed conflict
      // from a missing source and supplies the original two counts.
      env.DB.prepare(`SELECT
        COUNT(CASE WHEN is_folder = 0 THEN 1 END) AS files,
        COUNT(CASE WHEN is_folder = 1 THEN 1 END) AS markers,
        COUNT(CASE WHEN is_folder = 1 AND folder_path = ? COLLATE BINARY THEN 1 END) AS rootMarkers,
        (${occupied}) AS occupied
        FROM files WHERE trashed_at IS NULL AND ${subtree}`)
        .bind(sourcePath, ...targetBindings, ...source),
      // Materialize both the selection and the absence predicate before any
      // row is moved; changing the first file cannot invalidate the guard
      // for the remaining files/markers. One UPDATE changes the full tree.
      env.DB.prepare(`WITH moved AS MATERIALIZED (
        SELECT id, is_folder, ? || substr(folder_path, length(?) + 1) AS next_path
          FROM files WHERE is_folder IN (0, 1) AND trashed_at IS NULL AND ${subtree}
            AND NOT (${occupied})
      )
      UPDATE files SET folder_path = moved.next_path,
        file_name = CASE WHEN moved.is_folder = 1 THEN moved.next_path ELSE files.file_name END,
        id = CASE WHEN moved.is_folder = 1 THEN 'folder:' || moved.next_path ELSE files.id END,
        kv_key = CASE WHEN moved.is_folder = 1 THEN 'folder:' || moved.next_path ELSE files.kv_key END,
        updated_at = ?
      FROM moved WHERE files.id = moved.id`)
        .bind(targetPath, sourcePath, ...source, ...targetBindings, ts),
      // SELECT does not change SQLite's changes() value. D1 meta.changes can
      // also count the collect/WebDAV triggers, so it is not the moved rows.
      env.DB.prepare('SELECT changes() AS n'),
      // An implicit source needs a root marker for the renamed tree. Only the
      // preceding UPDATE can authorize that insertion, in this same ordered
      // D1 batch. An existing moved marker is not rewritten.
      env.DB.prepare(`INSERT INTO files
        (id, kv_key, is_folder, storage, file_name, folder_path, uploaded_at, created_at, updated_at, file_type)
        SELECT ?, ?, 1, 'folder', ?, ?, ?, ?, ?, ?
        WHERE changes() > 0 AND NOT EXISTS (SELECT 1 FROM files WHERE id = ?)`)
        .bind(rootKey, rootKey, targetPath, targetPath, ts, ts, ts, inferFileType(rootKey), rootKey),
      env.DB.prepare('SELECT changes() AS n'),
    ]);

    if (!Array.isArray(receipts) || receipts.length !== 5) return unconfirmed;
    const [read, moved, moveCount, marker, markerCount] = receipts;
    const moveMeta = confirmedChanges(moved);
    const markerMeta = confirmedChanges(marker);
    const changed = directChanges(moveCount);
    const created = directChanges(markerCount);
    if (changed === null || created === null || moveMeta === null || markerMeta === null ||
        moveMeta < changed || markerMeta < created || read?.success !== true ||
        !Array.isArray(read.results) || read.results.length !== 1) return unconfirmed;
    const state = read.results[0];
    if (!state || !count(state.files) || !count(state.markers) ||
        !count(state.rootMarkers) || state.rootMarkers > 1 || state.rootMarkers > state.markers ||
        (state.occupied !== 0 && state.occupied !== 1) || !count(state.files + state.markers)) return unconfirmed;

    const total = state.files + state.markers;
    if (!total || state.occupied) {
      if (changed !== 0 || created !== 0 || moveMeta !== 0 || markerMeta !== 0) return unconfirmed;
      if (!total) return {status:404,error:'找不到可移动的源目录。'};
      return {status:409,error:'目标位置已有同名目录，请刷新并选择其他位置。'};
    }
    if (changed !== total || created !== (state.rootMarkers ? 0 : 1)) return unconfirmed;
    return {status:200,updatedFiles:state.files,updatedMarkers:state.markers};
  } catch {
    // D1 rolls back a failing batch. Its response could also be lost after
    // commit; do not pretend nothing ran or issue a second move.
    return unconfirmed;
  }
}
