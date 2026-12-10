// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { readD1Authority } from './d1-authority.js';
import { VALID_STORAGES } from './api-token.js';
import { normalizeFolderPath } from './file-list.js';
import { probeConsistencyObject } from './data-consistency-providers.js';

/** @typedef {'records'|'sessions'|'parts'|'objects'} Scope */
/** @typedef {'complete'|'partial'|'not_checked'|'unavailable'} Coverage */
/** @typedef {{prepare: (sql: string) => ReadStatement}} ReadDatabase */
/** @typedef {{bind: (...args: (number|string|null)[]) => ReadStatement, first: () => Promise<any>, all: () => Promise<{results?: any[], success?: boolean}>}} ReadStatement */
/** @typedef {{key: string, etag: string, version: string, uploaded: Date, customMetadata?: Record<string,string>}} R2Summary */
/** @typedef {{head?: (key: string) => Promise<R2Summary|null>, list?: (options: {prefix: string, limit: number, include: string[], cursor?: string}) => Promise<{objects: R2Summary[], truncated: boolean, cursor?: string}>}} R2Read */
/** @typedef {{DB?: ReadDatabase, img_url?: {get: (key: string, type: string) => Promise<unknown>, getWithMetadata?: (key: string, type: string) => Promise<{value: ReadableStream|null, metadata?: unknown}>}, R2_BUCKET?: R2Read}} Bindings */
/** @typedef {{kind: string, locator: string}} Example */
/** @typedef {{kind: 'file'|'folder', value: string}|{kind: 'global', through?: number}} Target */
/** @typedef {{scope: Scope|'all', after: string, target?: Target}} Query */
/** @typedef {'issues_found'|'partially_checked'|'not_checked'|'empty'|'no_issues_found'} ReportStatus */
/** @typedef {{scope: Scope, coverage: Coverage, scanned: number, verified: number, notChecked: number, skipReasons: Record<string, number>, findings: Record<string, number>, examples: Example[], next: string|null, reason?: string}} Check */

const PAGE = 12;
const OBJECT_PAGE = 6;
const EXAMPLES = 8;
// A long grace period and a narrow producer fingerprint exclude normal in-flight publication.
// Multipart receipts, Collect, AirDrop, move objects and arbitrary bucket objects are not inventoried.
const MIN_AGE = 3 * 24 * 60 * 60 * 1000;
const STORAGE_TYPES = new Set([...VALID_STORAGES, 'kv']);
const SCOPES = /** @type {const} */ (['records', 'sessions', 'parts', 'objects']);
const PROBE_REASONS = new Set([
  'provider_unsupported', 'locator_unverified', 'provider_not_configured', 'provider_metadata_unverified',
  'provider_node_unverified', 'provider_configuration_unverified', 'provider_version_unverified',
  'provider_absence_unverified', 'provider_access_denied', 'provider_throttled', 'provider_redirect',
  'provider_unavailable', 'provider_status_unverified', 'probe_aborted', 'probe_timeout',
  'provider_request_unverified',
]);
const IDENTIFIER_BYTES = 1024;
const PROVIDER_METADATA_BYTES = 32 * 1024;
const PROBE_PAGE_TIMEOUT_MS = 8_000;
const RECORD_COLUMNS = `rowid AS seq, id, kv_key, folder_path, storage, storage_key, uploaded_at, updated_at,
  file_size, is_folder, purge_started, trashed_at, length(trim(file_name)) AS has_name,
  CASE WHEN storage_extra IS NULL THEN 1
    WHEN length(CAST(storage_extra AS BLOB)) <= ${PROVIDER_METADATA_BYTES} THEN json_valid(storage_extra)
    ELSE NULL END AS metadata_valid,
  CASE WHEN length(CAST(storage_extra AS BLOB)) <= ${PROVIDER_METADATA_BYTES} THEN storage_extra END AS storage_extra`;

/**
 * Only continuation tokens returned by the same selector are reusable. The
 * provider cursor is opaque and is never treated as a bucket name or object key.
 * Targeted file IDs are exact D1 primary keys, not URLs, names or aliases.
 * @param {URLSearchParams} query
 * @returns {Query|null}
 */
export function parseConsistencyQuery(query) {
  for (const field of ['check', 'target', 'fileId', 'folderPath', 'scope', 'after', 'through']) {
    if (query.getAll(field).length > 1) return null;
  }
  const scope = query.get('scope');
  const after = query.get('after') ?? '';
  const kind = query.get('target');
  if (kind === 'global') {
    if (scope !== 'records' || query.has('fileId') || query.has('folderPath')) return null;
    const rawThrough = query.get('through');
    if (!query.has('after') && rawThrough === null) return { scope: 'records', after: '', target: { kind } };
    // A client cannot grow a page by modifying the window: both endpoints
    // are safe integers and every request is independently capped.
    const positive = /^[1-9]\d{0,15}$/;
    if (!positive.test(after) || rawThrough === null || !positive.test(rawThrough)) return null;
    const cursor = Number(after);
    const through = Number(rawThrough);
    if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(through) || cursor >= through) return null;
    return { scope: 'records', after, target: { kind, through } };
  }
  if (query.has('through')) return null;
  if (kind !== null) {
    if ((kind !== 'file' && kind !== 'folder') || (scope !== null && scope !== 'records')) return null;
    const file = kind === 'file';
    if (query.has(file ? 'folderPath' : 'fileId') || (file && query.has('after'))) return null;
    if (query.has('after') && (!/^[1-9]\d{0,15}$/.test(after) || !Number.isSafeInteger(Number(after)))) return null;
    const value = query.get(file ? 'fileId' : 'folderPath');
    if (!value || value !== value.trim() || /[\u0000-\u001f\u007f\ufffd]/.test(value) ||
        new TextEncoder().encode(value).length > IDENTIFIER_BYTES ||
        (!file && normalizeFolderPath(value) !== value)) return null;
    return { scope: 'records', after, target: { kind, value } };
  }
  if (query.has('fileId') || query.has('folderPath')) return null;
  if (scope === null || scope === 'all') return after ? null : { scope: 'all', after };
  const known = SCOPES.find(value => value === scope);
  if (!known) return null;
  if (after) {
    if (known === 'objects') {
      if (!/^[A-Za-z0-9+_=/.-]{1,4096}$/.test(after)) return null;
    } else if (!/^\d{1,16}$/.test(after) || !Number.isSafeInteger(Number(after))) return null;
  }
  return { scope: known, after };
}

/**
 * @param {Scope} scope
 * @returns {Check}
 */
function newCheck(scope) {
  return { scope, coverage: 'complete', scanned: 0, verified: 0, notChecked: 0, skipReasons: {}, findings: {}, examples: [], next: null };
}

/**
 * @param {Check} check
 * @param {Coverage} coverage
 * @param {string} reason
 * @returns {Check}
 */
function incomplete(check, coverage, reason) {
  check.coverage = coverage;
  check.reason = reason;
  return check;
}

/**
 * @param {Check} check
 * @param {string} reason Must be bounded and contain no provider data.
 */
function skip(check, reason) {
  check.notChecked++;
  check.skipReasons[reason] = (check.skipReasons[reason] || 0) + 1;
}

/** @param {Check} check */
function finishPage(check) {
  if (check.next || check.notChecked) incomplete(check, 'partial', 'bounded_or_unverified');
  else if (!check.scanned) check.reason = 'empty_scope';
}

/**
 * @param {Check} check
 * @param {string} kind
 * @param {string} identity
 */
async function note(check, kind, identity) {
  check.findings[kind] = (check.findings[kind] || 0) + 1;
  if (check.examples.length === EXAMPLES) return;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const locator = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  check.examples.push({ kind, locator });
}

/**
 * Do not invoke the normal lazy schema upgrader on this diagnostic.
 * @param {Bindings} env
 * @returns {Promise<{db: ReadDatabase}|{reason: string}>}
 */
async function authoritativeDb(env) {
  if (!env.DB?.prepare) return { reason: 'd1_not_bound' };
  try {
    const authority = await readD1Authority(env);
    if (!authority?.databaseId) return { reason: 'd1_not_authoritative' };
    const row = await env.DB.prepare(
      'SELECT database_id, ready_at FROM deployment_d1_upgrade WHERE singleton = 1'
    ).first();
    if (row?.database_id !== authority.databaseId) return { reason: 'd1_binding_mismatch' };
    return row.ready_at > 0 ? { db: env.DB } : { reason: 'd1_not_authoritative' };
  } catch {
    return { reason: 'd1_read_failed' };
  }
}

/** @param {ReadStatement} statement */
async function rows(statement) {
  const result = await statement.all();
  if (!Array.isArray(result?.results) || result.success === false) throw new Error('diagnostic query failed');
  return result.results;
}

/**
 * Folder order is (folder_path ASC, uploaded_at DESC, rowid ASC). Each query
 * is a bounded seek on idx_files_folder_time: exact directory, same timestamp
 * tie, older timestamps, or a descendant range. A numeric cursor resolves by
 * rowid and must still belong to the selected directory or subtree. Using
 * the existing index avoids a table scan or sorting the whole subtree.
 * @param {ReadDatabase} db
 * @param {string} folder
 * @param {number} after
 * @returns {Promise<any[]|null>} Null means the supplied live cursor is stale.
 */
async function folderRows(db, folder, after) {
  const lower = folder + '/';
  const upper = folder + '0'; // next ASCII byte after the slash; excludes siblings
  /** @type {any[]} */
  const batch = [];
  const collect = async (where, ...params) => {
    const remaining = PAGE + 1 - batch.length;
    if (remaining < 1) return;
    batch.push(...await rows(db.prepare(`SELECT ${RECORD_COLUMNS}
      FROM files INDEXED BY idx_files_folder_time WHERE ${where}
      ORDER BY folder_path, uploaded_at DESC, rowid ASC LIMIT ?`).bind(...params, remaining)));
  };
  if (!after) {
    await collect('folder_path = ?', folder);
    await collect('folder_path >= ? AND folder_path < ?', lower, upper);
    return batch;
  }
  const cursor = await db.prepare('SELECT folder_path, uploaded_at FROM files WHERE rowid = ?').bind(after).first();
  if (typeof cursor?.folder_path !== 'string' ||
      (cursor.folder_path !== folder && !cursor.folder_path.startsWith(lower)) ||
      !Number.isSafeInteger(cursor.uploaded_at)) return null;
  await collect('folder_path = ? AND uploaded_at = ? AND rowid > ?', cursor.folder_path, cursor.uploaded_at, after);
  await collect('folder_path = ? AND uploaded_at < ?', cursor.folder_path, cursor.uploaded_at);
  if (cursor.folder_path === folder) await collect('folder_path >= ? AND folder_path < ?', lower, upper);
  else await collect('folder_path > ? AND folder_path < ?', cursor.folder_path, upper);
  return batch;
}

/**
 * A single reverse primary-key seek bounds the scan to existing rowid space.
 * It is not a snapshot: concurrent changes, deletions and SQLite rowid reuse
 * can still affect later pages. Appends above this watermark need a restart.
 * @param {ReadDatabase} db
 * @returns {Promise<number>}
 */
async function globalRecordWatermark(db) {
  const last = await db.prepare('SELECT rowid AS seq FROM files WHERE rowid > 0 ORDER BY rowid DESC LIMIT 1').first();
  if (last == null) return 0;
  if (!Number.isSafeInteger(last.seq) || last.seq <= 0) throw new Error('invalid diagnostic watermark');
  return last.seq;
}

/**
 * Broad scans keep their existing rowid cursor; targeted work examines only
 * an exact record, bounded subtree page, or one global record page.
 * No provider response is echoed; a global page bounds raw indexed rows
 * before skipping inactive entries, not the other way around.
 * @param {Bindings} env
 * @param {ReadDatabase} db
 * @param {Query} options
 * @param {number} now
 * @param {Check} check
 * @param {AbortSignal} signal
 * @param {number} [through]
 */
async function scanRecords(env, db, options, now, check, signal, through) {
  const { target } = options;
  const after = Number(options.after);
  let batch;
  if (target?.kind === 'file') {
    batch = await rows(db.prepare(`SELECT ${RECORD_COLUMNS} FROM files WHERE id = ? LIMIT 1`).bind(target.value));
    if (!batch.length || batch[0].is_folder === 1 || batch[0].purge_started === 2 || batch[0].trashed_at != null) {
      check.reason = 'file_not_found';
      return;
    }
  } else if (target?.kind === 'folder') {
    batch = await folderRows(db, target.value, after);
    if (!batch) return incomplete(check, 'not_checked', 'stale_cursor');
    if (!after && !batch.length) {
      check.reason = 'folder_not_found';
      return;
    }
    if (!after && batch.length <= PAGE && batch.every(row => row.is_folder === 1 || row.purge_started === 2 || row.trashed_at != null)) {
      check.reason = batch.some(row => row.is_folder === 1 && row.trashed_at == null)
        ? 'folder_empty' : 'folder_not_found';
      return;
    }
  } else if (target?.kind === 'global') {
    batch = through === 0 ? [] : await rows(db.prepare(`SELECT ${RECORD_COLUMNS}
      FROM files WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`).bind(after, through, PAGE + 1));
  } else {
    batch = await rows(db.prepare(`SELECT ${RECORD_COLUMNS}
      FROM files WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, PAGE + 1));
  }
  for (const row of batch.slice(0, PAGE)) {
    if (row.is_folder === 1 || row.purge_started === 2 || (target && row.trashed_at != null)) {
      // The page budget includes non-active entries. A targeted report does
      // not count directory markers, tombstones or trashed records as files.
      if (!target) {
        check.scanned++;
        skip(check, 'not_file');
      }
      continue;
    }
    check.scanned++;
    if (!row.has_name || row.metadata_valid === 0 || !STORAGE_TYPES.has(row.storage) ||
        !Number.isSafeInteger(row.file_size) || row.file_size < 0 ||
        !Number.isSafeInteger(row.uploaded_at) || row.uploaded_at <= 0) {
      await note(check, 'abnormal_file_record', row.id);
    }
    if (typeof row.storage_key !== 'string' || !row.storage_key.trim()) {
      if (row.storage === 'r2') await note(check, 'missing_r2_object_key', row.id);
      skip(check, 'missing_storage_key');
      continue;
    }
    // An in-flight purge or recent upload/move can intentionally have a brief gap.
    if (row.purge_started !== 0) {
      skip(check, 'purge_in_progress');
      continue;
    }
    const recent = Math.max(row.uploaded_at, row.updated_at || 0, row.trashed_at || 0) > now - MIN_AGE;
    if (!target && recent) {
      skip(check, 'recent_record');
      continue;
    }
    if (row.metadata_valid !== 1) {
      skip(check, 'provider_metadata_unverified');
      continue;
    }
    let result;
    try {
      result = await probeConsistencyObject({ env, row, signal });
    } catch {
      skip(check, 'provider_unavailable');
      continue;
    }
    if (result.state === 'unknown') {
      const reason = result.reason && PROBE_REASONS.has(result.reason) ? result.reason : 'provider_unavailable';
      skip(check, reason);
      continue;
    }
    if (result.state === 'missing' && recent) {
      skip(check, 'recent_record');
      continue;
    }
    if (target || result.state === 'missing') {
      // Compare the whole locator snapshot, including provider namespace or
      // version metadata. A live move/replacement does not verify this record.
      let stillIndexed;
      try {
        stillIndexed = await db.prepare(`SELECT 1 FROM files
          WHERE rowid = ? AND id = ? AND storage = ? AND storage_key = ?
          AND is_folder = 0 AND purge_started = 0 AND updated_at IS ? AND trashed_at IS ?
          AND uploaded_at IS ? AND folder_path IS ? AND storage_extra IS ? AND file_size IS ?`
        ).bind(row.seq, row.id, row.storage, row.storage_key, row.updated_at, row.trashed_at,
          row.uploaded_at, row.folder_path, row.storage_extra, row.file_size).first();
      } catch {
        skip(check, 'd1_read_failed');
        continue;
      }
      if (!stillIndexed) {
        skip(check, 'record_changed');
        continue;
      }
    }
    if (result.state === 'missing') {
      await note(check, row.storage === 'r2' ? 'indexed_r2_object_missing' : 'indexed_object_missing', row.id);
    }
    check.verified++;
  }
  if (batch.length > PAGE) check.next = String(batch[PAGE - 1].seq);
  finishPage(check);
}

/**
 * Expired non-terminal D1 sessions and expired D1 part records are separate:
 * many parts may belong to one upload. Retention does not itself imply loss.
 * @param {ReadDatabase} db
 * @param {number} after
 * @param {number} now
 * @param {Check} check
 */
async function scanExpiry(db, after, now, check) {
  const sessions = check.scope === 'sessions';
  const sql = sessions
    ? 'SELECT rowid AS seq, upload_id, expires_at, phase FROM staged_upload_sessions WHERE rowid > ? ORDER BY rowid LIMIT ?'
    : 'SELECT rowid AS seq, upload_id, expires_at, chunk_index FROM upload_parts WHERE rowid > ? ORDER BY rowid LIMIT ?';
  const batch = await rows(db.prepare(sql).bind(after, PAGE + 1));
  for (const row of batch.slice(0, PAGE)) {
    check.scanned++;
    if (sessions && (row.phase === 'done' || row.phase === 'canceled')) {
      skip(check, 'terminal_session');
      continue;
    }
    if (row.expires_at == null) {
      skip(check, 'expiry_not_set');
      continue;
    }
    check.verified++;
    if (!Number.isSafeInteger(row.expires_at) || row.expires_at <= 0) {
      await note(check, 'abnormal_expiry', sessions ? row.upload_id : `${row.upload_id}:${row.chunk_index}`);
    } else if (row.expires_at <= Math.floor(now / 1000)) {
      await note(check, sessions ? 'expired_active_session' : 'expired_part',
        sessions ? row.upload_id : `${row.upload_id}:${row.chunk_index}`);
    }
  }
  if (batch.length > PAGE) check.next = String(batch[PAGE - 1].seq);
  finishPage(check);
}

/**
 * Only root R2 keys from a recognised direct writer qualify. Existence plus
 * no reference in D1, an R2 move, or either known KV file-key shape is a
 * point-in-time mismatch, not proof of deletion safety (KV is eventually consistent).
 * @param {Bindings} env
 * @param {ReadDatabase} db
 * @param {string} after
 * @param {number} now
 * @param {Check} check
 */
async function scanObjects(env, db, after, now, check) {
  const bucket = env.R2_BUCKET;
  const kv = env.img_url;
  if (!bucket?.list || !bucket.head) return incomplete(check, 'not_checked', 'r2_not_bound');
  if (!kv?.getWithMetadata) return incomplete(check, 'not_checked', 'legacy_index_unavailable');
  const page = await bucket.list({ prefix: 'r2_', limit: OBJECT_PAGE, include: ['customMetadata'], ...(after ? { cursor: after } : {}) });
  if (!Array.isArray(page?.objects) || page.objects.length > OBJECT_PAGE || (page.truncated && (!page.cursor || page.cursor === after))) {
    return incomplete(check, 'unavailable', 'r2_read_failed');
  }
  for (const object of page.objects) {
    check.scanned++;
    const key = object.key;
    const metadata = object.customMetadata;
    const written = Number(metadata?.uploadTime);
    if (!/^r2_\d{13}_[a-z0-9]{1,6}\.[a-z0-9]+$/.test(key) || !metadata?.fileName ||
        metadata.uploadId || !Number.isSafeInteger(written) || written <= 0 ||
        !Number.isFinite(object.uploaded?.getTime())) {
      skip(check, 'unrecognized_object');
      continue;
    }
    if (written > now - MIN_AGE || object.uploaded.getTime() > now - MIN_AGE) {
      skip(check, 'recent_object');
      continue;
    }
    try {
      const references = () => db.prepare(`SELECT 1 FROM files
          WHERE storage = 'r2' AND storage_key = ? AND is_folder = 0 AND purge_started < 2
          UNION ALL SELECT 1 FROM file_r2_moves WHERE object_key = ? LIMIT 1`).bind(key, key).first();
      if (await references()) {
        check.verified++;
        continue;
      }
      let legacyRecord = false;
      for (const lookup of ['r2:' + key, key]) {
        const result = await kv.getWithMetadata(lookup, 'stream');
        if (result.value) await result.value.cancel();
        if (result.value != null || result.metadata != null) {
          legacyRecord = true;
          break;
        }
      }
      if (legacyRecord) {
        check.verified++;
        continue;
      }
      const current = await bucket.head(key);
      if (!current || !current.version || current.version !== object.version || current.etag !== object.etag) {
        skip(check, 'object_changed');
        continue;
      }
      if (!await references()) await note(check, 'unreferenced_r2_object', key);
      check.verified++;
    } catch {
      skip(check, 'provider_unavailable');
    }
  }
  if (page.truncated) check.next = page.cursor;
  finishPage(check);
  return check;
}

/**
 * A page can report a real finding and still be incomplete. Consumers should
 * retain the per-check coverage alongside this plain summary.
 * @param {Check[]} checks
 * @returns {ReportStatus}
 */
function summarize(checks) {
  if (checks.some(check => Object.keys(check.findings).length)) return 'issues_found';
  const verified = checks.some(check => check.verified > 0);
  const incompletePage = checks.some(check => check.coverage !== 'complete' || check.notChecked || check.next);
  if (incompletePage) return verified ? 'partially_checked' : 'not_checked';
  return verified ? 'no_issues_found' : 'empty';
}

/**
 * Report-only; no migration, repair, body retrieval, or storage inventory for global records.
 * @param {Bindings} env
 * @param {Query} options
 * @param {AbortSignal} [requestSignal]
 * @returns {Promise<{checkedAt: number, target: 'sample'|'file'|'folder'|'global', status: ReportStatus, checks: Check[], through?: number}>}
 */
export async function readDataConsistency(env, options, requestSignal) {
  const now = Date.now();
  const globalTarget = options.target?.kind === 'global' ? options.target : null;
  let through = globalTarget ? globalTarget.through ?? 0 : undefined;
  if (globalTarget && requestSignal?.aborted) {
    const check = incomplete(newCheck('records'), 'not_checked', 'probe_aborted');
    return { checkedAt: now, target: 'global', status: 'not_checked', through, checks: [check] };
  }
  const source = await authoritativeDb(env);
  const scopes = options.scope === 'all' ? SCOPES : [options.scope];
  const checks = await Promise.all(scopes.map(async scope => {
    const check = newCheck(scope);
    if (!('db' in source)) {
      return incomplete(check, source.reason === 'd1_read_failed' ? 'unavailable' : 'not_checked', source.reason);
    }
    try {
      if (scope === 'objects') await scanObjects(env, source.db, options.after, now, check);
      else if (scope === 'records') {
        const budget = AbortSignal.timeout(PROBE_PAGE_TIMEOUT_MS);
        const signal = requestSignal ? AbortSignal.any([requestSignal, budget]) : budget;
        if (globalTarget && signal.aborted) return incomplete(check, 'not_checked', 'probe_aborted');
        if (globalTarget && globalTarget.through === undefined) through = await globalRecordWatermark(source.db);
        await scanRecords(env, source.db, options, now, check, signal, through);
      }
      else await scanExpiry(source.db, Number(options.after), now, check);
    } catch {
      incomplete(check, 'unavailable', scope === 'objects' ? 'r2_read_failed' : 'd1_read_failed');
    }
    return check;
  }));
  let d1ReadFailed = false;
  for (const check of checks) {
    if (check.reason === 'd1_read_failed' || check.skipReasons.d1_read_failed) d1ReadFailed = true;
    if (Object.keys(check.findings).length) emitOperationalEvent('consistency_anomaly', check.scope);
  }
  if (d1ReadFailed) emitOperationalEvent('d1_unavailable', 'consistency');
  return { checkedAt: now, target: options.target?.kind ?? 'sample', status: summarize(checks), checks,
    ...(globalTarget ? { through } : {}) };
}
