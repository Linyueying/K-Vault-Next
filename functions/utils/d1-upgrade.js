import { changedCount } from './d1-result.js';
import {
  beginD1Maintenance, endD1Maintenance, hasD1Binding, isD1Required, readD1Authority, recordD1Authority,
} from './d1-authority.js';
import { ensureSchema, schemaStatus } from './schema.js';
import { deriveIndexId, DOWNLOAD_COUNT_PREFIX, hydrateKvRecord } from './file-record.js';
import { inferStorageType, isFolderMarker, normalizeFolderPath, shouldIncludeKey } from './file-list.js';
import { metadataToColumns, prepareFileRecord } from './metadata-d1.js';
import { validateVaultEnvelope } from './vault-store.js';

const PAGE_SIZE = 250;
const IMPORT_SIZE = 6;
const VERIFICATION_VERSION = 2;
const STATE = 'SELECT * FROM deployment_d1_upgrade WHERE singleton = 1';

const PREFIXES = [
  ['api_token:', 'token'], ['token_stat:', 'token_stat'], ['paste:', 'paste'], ['vault:record:', 'vault'],
  ['bundle:', 'bundle'], ['audit:', 'audit'], ['trash-tree:', 'tree'],
];
const TABLES = {
  file: ['files', 'id'], folder: ['files', 'folder_path'], bundle: ['bundles', 'slug'],
  token: ['api_tokens', 'token_id'], token_stat: ['token_stats', 'token_id'],
  paste: ['pastes', 'paste_id'], vault: ['vault_records', 'vault_key'],
  audit: ['deployment_d1_imported', 'source_key'], tree: ['folder_trash', 'id'],
};

export async function d1UpgradeStatus(env) {
  const authority = await readD1Authority(env);
  if (!env?.img_url?.list || !env.img_url.put) return { phase: 'unavailable' };
  if (!hasD1Binding(env)) return { phase: await isD1Required(env) ? 'unavailable' : 'kv' };
  if (!(await ensureSchema(env)).ok) return { phase: 'unavailable' };
  const row = await env.DB.prepare(STATE).first();
  if (authority && row?.database_id !== authority.databaseId) return { phase: 'binding_mismatch' };
  const state = row ? JSON.parse(row.state) : {};
  if (row?.ready_at && authority) return readyStatus(row.ready_at, state);
  return progressOf(state, row?.ready_at);
}

function readyStatus(readyAt, state) {
  const { deleted = 0, retained = 0, doneAt, paused } = state.cleanup || {};
  return {
    phase: 'ready', readyAt,
    cleanup: { phase: doneAt ? 'done' : paused ? 'paused' : state.cleanup ? 'running' : 'idle', deleted, retained, doneAt },
  };
}

function progressOf(state, readyAt) {
  const review = state.manual && state.complete && Object.keys(state.conflicts || {}).length > 0;
  return {
    phase: readyAt || state.active ? 'checking' : review ? 'review' : 'idle',
    canPause: Boolean(state.active && !readyAt),
    scanned: state.scanned || 0, imported: state.imported || 0, conflicts: state.conflicts || {},
    retryAfter: 750,
  };
}

function entryOf(key, now) {
  const metadata = key.metadata || {};
  const prefix = PREFIXES.find(([start]) => key.name.startsWith(start));
  if (prefix) {
    const [start, type] = prefix;
    const id = key.name.slice(start.length);
    if (!id || (Number(metadata.expiresAt) > 0 && Number(metadata.expiresAt) <= now)) return null;
    if (type === 'tree' && metadata.phase === 'done') return null;
    return { type, id: type === 'audit' ? key.name : id, key: key.name };
  }
  if (metadata.trashPurged) return null;
  const folder = isFolderMarker(key);
  if (!folder && !shouldIncludeKey({ name: key.name, metadata: { ...metadata, trashedAt: null } })) return null;
  const path = normalizeFolderPath(metadata.folderPath || metadata.path ||
    (folder && key.name.startsWith('folder:') ? key.name.slice(7) : ''));
  if (folder && !path) return null;
  return {
    type: folder ? 'folder' : 'file', key: key.name, id: folder ? path : deriveIndexId(key.name),
    path, tree: metadata.trashTree || '', mirror: Boolean(metadata.trashMirror),
  };
}

function noteConflict(state, type) {
  state.conflicts ||= {};
  state.conflicts[type] = (state.conflicts[type] || 0) + 1;
}

async function missingEntries(db, entries, state) {
  const byType = new Map();
  for (const entry of entries) {
    if (!byType.has(entry.type)) byType.set(entry.type, []);
    byType.get(entry.type).push(entry);
  }
  const missing = [];
  for (const [type, selected] of byType) {
    const [table, column] = TABLES[type];
    const fields = {
      file: ', kv_key',
      bundle: ", type = 'files' AND NOT EXISTS (SELECT 1 FROM bundle_files WHERE bundle_slug = bundles.slug) AS missing_members",
    }[type] || '';
    const filter = type === 'folder' ? 'AND is_folder = 1' : '';
    const rows = await db.prepare(
      `SELECT ${column} AS id ${fields} FROM ${table}
        WHERE ${column} IN (SELECT value FROM json_each(?)) ${filter}`
    ).bind(JSON.stringify(selected.map(entry => entry.id))).all();
    const known = new Map((rows.results || []).map(row => [row.id, row]));
    for (const entry of selected) {
      const row = known.get(entry.id);
      if (row) {
        if (row.missing_members) missing.push({ ...entry, repairMembers: true });
        if (type === 'file' && (row.kv_key || row.id) !== entry.key) noteConflict(state, 'file_identity');
        else if (type === 'file' || type === 'vault') missing.push(entry);
        continue;
      }
      if (entry.tree || type === 'tree') {
        noteConflict(state, 'kv_trash');
      } else if (entry.mirror) {
        // An orphaned D1 mirror can outlive a permanent deletion.
        continue;
      } else {
        missing.push(entry);
      }
    }
  }
  return missing;
}

function date(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function hasLegacySource(env) {
  return /^(1|true)$/i.test(String(env.KVAULT_LEGACY_KV_IMPORT || ''));
}

const FILE_FIELDS = [
  'storage', 'storage_key', 'file_name', 'file_size', 'mime', 'folder_path',
  'list_type', 'label', 'liked', 'share_slug', 'share_password_salt', 'share_password_hash',
  'share_max_downloads', 'share_title', 'share_description',
];

function equalJson(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

function legacyFileMetadata(entry, metadata) {
  const storage = inferStorageType(entry.key, metadata);
  return {
    ...metadata, folderMarker: entry.type === 'folder', folderPath: entry.path,
    storageType: storage === 'kv' ? 'telegram' : storage,
  };
}

function matchesLegacyFile(row, entry, metadata) {
  if (!row || row.is_folder || (row.kv_key || row.id) !== entry.key) return false;
  const columns = metadataToColumns(legacyFileMetadata(entry, metadata), entry.key);
  if (FILE_FIELDS.some(field => (row[field] ?? null) !== (columns[field] ?? null)) ||
      date(row.trashed_at) !== date(metadata.trashedAt) ||
      (row.trash_group || '') !== (metadata.trashTree || '') ||
      date(row.share_expires_at) !== date(columns.share_expires_at)) return false;
  try {
    const extra = JSON.parse(row.storage_extra || '{}') || {};
    const legacy = JSON.parse(columns.storage_extra || '{}');
    return Object.entries(legacy).every(([field, value]) => equalJson(extra[field], value));
  } catch { return false; }
}

async function legacyDownloadCount(env, key, metadata) {
  const quota = await env.img_url.get(DOWNLOAD_COUNT_PREFIX + key);
  return Math.max(date(quota), date(metadata.shareDownloadCount));
}

function vaultMatch(row, revision, envelope) {
  if (row.revision > revision) return true;
  if (row.revision !== revision) return false;
  try { return equalJson(JSON.parse(row.envelope), envelope); }
  catch { return false; }
}

async function importFile(env, entry, metadata, state) {
  const folder = entry.type === 'folder';
  const id = folder ? 'folder:' + entry.id : entry.id;
  const checked = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
  if (checked) {
    if (folder) return;
    if (!matchesLegacyFile(checked, entry, metadata)) {
      noteConflict(state, 'file_metadata');
      return;
    }
    const count = await legacyDownloadCount(env, entry.key, metadata);
    if (count > checked.share_download_count) {
      await env.DB.prepare('UPDATE files SET share_download_count = MAX(share_download_count, ?) WHERE id = ?')
        .bind(count, id).run();
    }
    return;
  }
  if (entry.tree) {
    noteConflict(state, 'kv_trash');
    return;
  }
  if (entry.mirror) return;
  if (!hasLegacySource(env)) {
    noteConflict(state, folder ? 'folder_origin' : 'file_origin');
    return;
  }
  if (metadata.shareSlug && await env.DB.prepare('SELECT 1 FROM bundles WHERE slug = ?')
    .bind(metadata.shareSlug).first()) {
    noteConflict(state, 'file_identity_or_slug');
    return;
  }
  const record = {
    ...legacyFileMetadata(entry, metadata),
    shareDownloadCount: folder ? 0 : await legacyDownloadCount(env, entry.key, metadata),
  };
  const insert = async value => changedCount(await prepareFileRecord(env, id, entry.key, value, {
    insertOnly: true, initialTrash: date(metadata.trashedAt) || null,
  }).run());
  let inserted = await insert(record);
  if (!inserted && (record.contentSha || record.sha256)) {
    inserted = await insert({ ...record, contentSha: null, sha256: null });
  }
  if (inserted) state.imported += 1;
  else {
    const row = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
    if (!row || (!folder && (!matchesLegacyFile(row, entry, metadata) ||
        row.share_download_count < record.shareDownloadCount))) noteConflict(state, 'file_identity_or_slug');
  }
}

async function importBundle(db, { id: slug, repairMembers }, metadata, state) {
  const folder = metadata.type === 'folder';
  const ids = Array.isArray(metadata.fileIds) ? [...new Set(metadata.fileIds.filter(id => typeof id === 'string' && id))] : [];
  if (repairMembers) {
    if (!folder && ids.length) {
      const repaired = await db.prepare(
        `INSERT INTO bundle_files(bundle_slug,position,file_id)
         SELECT ?, key, value FROM json_each(?)
         WHERE EXISTS (SELECT 1 FROM bundles WHERE slug = ? AND type = 'files' AND created_at = ?)
           AND NOT EXISTS (SELECT 1 FROM bundle_files WHERE bundle_slug = ?)`
      ).bind(slug, JSON.stringify(ids), slug, date(metadata.createdAt), slug).run();
      state.imported += changedCount(repaired);
    }
    return;
  }
  if (!folder && !ids.length) { noteConflict(state, 'bundle'); return; }
  const [inserted] = await db.batch([
    db.prepare(
      `INSERT INTO bundles (slug,type,folder_path,include_subfolders,expires_at,max_downloads,download_count,
          password_salt,password_hash,label,created_at,title,description)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM files WHERE share_slug = ?)
        ON CONFLICT(slug) DO NOTHING`
    ).bind(slug, folder ? 'folder' : 'files', folder ? normalizeFolderPath(metadata.folderPath) : null,
      metadata.includeSubfolders ? 1 : 0, date(metadata.expiresAt), date(metadata.maxDownloads),
      date(metadata.downloadCount), metadata.passwordSalt || null, metadata.passwordHash || null,
      metadata.label || '', date(metadata.createdAt) || Date.now(), metadata.title || '', metadata.description || '', slug),
    db.prepare(
      `INSERT INTO bundle_files(bundle_slug,position,file_id)
        SELECT ?, key, value FROM json_each(?) WHERE changes() > 0`
    ).bind(slug, JSON.stringify(folder ? [] : ids)),
  ]);
  if (changedCount(inserted)) state.imported += 1;
  else if (!await db.prepare('SELECT 1 FROM bundles WHERE slug = ?').bind(slug).first()) noteConflict(state, 'bundle_slug');
}

async function importRecord(env, entry, state) {
  const db = env.DB;
  if (entry.type === 'file' || entry.type === 'folder' || entry.type === 'bundle') {
    const raw = await env.img_url.getWithMetadata(entry.key);
    if (!raw || raw.value === null) return;
    if (entry.type === 'bundle') {
      if (raw.metadata && (entry.repairMembers || hasLegacySource(env))) await importBundle(db, entry, raw.metadata, state);
      else if (raw.metadata) {
        // The same share may have been created by another batch before this page was processed.
        if (!await db.prepare('SELECT 1 FROM bundles WHERE slug = ?').bind(entry.id).first()) noteConflict(state, 'bundle_origin');
      }
      else noteConflict(state, 'bundle');
      return;
    }
    const metadata = hydrateKvRecord(raw)?.metadata;
    const current = entryOf({ name: entry.key, metadata }, Date.now());
    if (!current) return;
    if (current.tree && !entry.tree) { noteConflict(state, 'kv_trash'); return; }
    if (current.type === 'folder' && !hasLegacySource(env)) {
      if (!await db.prepare('SELECT 1 FROM files WHERE is_folder = 1 AND folder_path = ?').bind(current.path).first()) {
        noteConflict(state, 'folder_origin');
      }
      return;
    }
    await importFile(env, current, metadata, state);
    return;
  }

  const raw = await env.img_url.get(entry.key);
  if (raw === null) return;
  let record;
  try { record = JSON.parse(raw); }
  catch { noteConflict(state, 'invalid_record'); return; }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    noteConflict(state, 'invalid_record');
    return;
  }
  if (date(record.expiresAt) && record.expiresAt <= Date.now()) return;
  let result;
  if (entry.type === 'token' || entry.type === 'paste') {
    // The old D1 delete routes may have left KV copies. Never republish them
    // unless the operator identifies this namespace as an original KV-only source.
    if (!hasLegacySource(env) &&
        !(entry.type === 'paste' && record.language === 'kvault-vault-v1')) {
      noteConflict(state, entry.type + '_origin');
      return;
    }
    if (entry.type === 'token') {
      if (typeof record.tokenHash !== 'string' || !record.tokenHash || !record.tokenSalt) {
        noteConflict(state, 'token'); return;
      }
      result = await db.prepare(
        `INSERT OR IGNORE INTO api_tokens (token_id,name,scopes,policies,secret_hash,secret_salt,
          secret_suffix,enabled,expires_at,created_at,rotated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(entry.id, record.name || '', JSON.stringify(record.scopes || []),
        record.policies ? JSON.stringify(record.policies) : null, record.tokenHash, record.tokenSalt,
        record.tokenSuffix || null, record.enabled === false ? 0 : 1, date(record.expiresAt),
        date(record.createdAt), date(record.rotatedAt) || null).run();
    } else {
      result = await savePaste(db, entry.id, record);
    }
  } else if (entry.type === 'token_stat') {
    result = await db.prepare(
      `INSERT OR IGNORE INTO token_stats (token_id,request_count,last_used_at,last_success_at,
        last_failure_at,last_operation,last_client,last_touch_at)
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM api_tokens WHERE token_id = ?)`
    ).bind(entry.id, date(record.requestCount), date(record.lastUsedAt), date(record.lastSuccessAt),
      date(record.lastFailureAt), record.lastOperation || null, record.lastClient || null, date(record.lastTouchAt), entry.id).run();
  } else if (entry.type === 'vault') {
    let envelope;
    try { envelope = validateVaultEnvelope(record.envelope); }
    catch { noteConflict(state, 'vault'); return; }
    const revision = date(record.revision) || 1;
    result = await db.prepare(
      `INSERT OR IGNORE INTO vault_records (vault_key,revision,envelope,updated_at,updated_by,byte_size)
        VALUES (?,?,?,?,?,?)`
    ).bind(entry.id, revision, envelope.serialized, date(record.updatedAt),
      record.updatedBy || 'kv-upgrade', envelope.byteSize).run();
    if (!changedCount(result)) {
      const row = await db.prepare('SELECT revision, envelope FROM vault_records WHERE vault_key = ?')
        .bind(entry.id).first();
      if (!row || !vaultMatch(row, revision, envelope.envelope)) noteConflict(state, 'vault_revision');
    }
  } else if (entry.type === 'audit') {
    const timestamp = date(record.timestamp);
    if (!timestamp || Date.now() - timestamp > 180 * 86_400_000) return;
    [result] = await db.batch([
      db.prepare(
        `INSERT INTO audit_logs (event,token_id,operation,success,client,detail,timestamp)
          SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM deployment_d1_imported WHERE source_key = ?)`
      ).bind(record.event || 'UNKNOWN', record.tokenId || null, record.operation || null,
        record.success === false ? 0 : 1, record.client || null, record.detail || null, timestamp, entry.key),
      db.prepare('INSERT OR IGNORE INTO deployment_d1_imported (source_key) VALUES (?)').bind(entry.key),
    ]);
  }
  if (result && changedCount(result)) state.imported += 1;
}

function savePaste(db, id, record) {
  return db.prepare(
    `INSERT OR IGNORE INTO pastes (paste_id,content,language,size,password_hash,password_salt,expires_at,created_at)
      VALUES (?,?,?,?,?,?,?,?)`
  ).bind(id, String(record.content || ''), record.language || 'text', date(record.size),
    record.passwordHash || null, record.passwordSalt || null, date(record.expiresAt), date(record.createdAt)).run();
}

async function verifyCutover(env, state) {
  const structure = await schemaStatus(env, { counts: false });
  if (!structure.healthy || Object.values(structure.columns).some(exists => exists !== true)) {
    noteConflict(state, 'schema');
    return;
  }
  const [collision, emptyBundle] = await env.DB.batch([
    env.DB.prepare('SELECT 1 FROM bundles JOIN files ON files.share_slug = bundles.slug LIMIT 1'),
    env.DB.prepare(
      "SELECT 1 FROM bundles WHERE type = 'files' AND NOT EXISTS (SELECT 1 FROM bundle_files WHERE bundle_slug = bundles.slug) LIMIT 1"
    ),
  ]);
  if (collision.results?.length) noteConflict(state, 'bundle_slug');
  if (emptyBundle.results?.length) noteConflict(state, 'bundle');
}

async function canCleanLegacyRecord(env, entry) {
  const db = env.DB;
  if (entry.type === 'tree') return false;
  if (entry.type === 'folder') {
    return Boolean(await db.prepare(
      'SELECT 1 FROM files WHERE kv_key = ? AND folder_path = ? AND is_folder = 1'
    ).bind(entry.key, entry.path).first());
  }
  if (entry.type === 'file') {
    const row = await db.prepare('SELECT * FROM files WHERE id = ?').bind(entry.id).first();
    if (!row) return false;
    const raw = await env.img_url.getWithMetadata(entry.key);
    const metadata = hydrateKvRecord(raw)?.metadata;
    const current = entryOf({ name: entry.key, metadata }, Date.now());
    if (current?.type !== 'file' || !matchesLegacyFile(row, current, metadata)) return false;
    const countKey = DOWNLOAD_COUNT_PREFIX + entry.key;
    const count = date(await env.img_url.get(countKey));
    if (Math.max(count, date(metadata.shareDownloadCount)) > row.share_download_count) return false;
    if (count) await env.img_url.delete(countKey);
    if (typeof metadata.shareSlug === 'string' && metadata.shareSlug) {
      const slugKey = 'share_slug:' + metadata.shareSlug;
      if (await env.img_url.get(slugKey) === entry.key) await env.img_url.delete(slugKey);
    }
    return true;
  }
  if (entry.type === 'bundle') {
    const row = await db.prepare(
      `SELECT type, created_at, download_count FROM bundles WHERE slug = ? AND
        (type = 'folder' OR EXISTS (SELECT 1 FROM bundle_files WHERE bundle_slug = bundles.slug))`
    ).bind(entry.id).first();
    if (!row) return false;
    const raw = await env.img_url.getWithMetadata(entry.key);
    const metadata = raw?.metadata;
    if (!metadata || row.created_at !== date(metadata.createdAt) ||
        row.type !== (metadata.type === 'folder' ? 'folder' : 'files') ||
        row.download_count < date(metadata.downloadCount)) return false;
    if (row.type === 'files') {
      const { results } = await db.prepare(
        'SELECT file_id FROM bundle_files WHERE bundle_slug = ? ORDER BY position'
      ).bind(entry.id).all();
      const ids = new Set(results.map(member => member.file_id));
      if (!Array.isArray(metadata.fileIds) || metadata.fileIds.some(id => !ids.has(id))) return false;
    }
    await env.img_url.delete('bundle_slug:' + entry.id);
    return true;
  }
  if (['vault', 'paste', 'token'].includes(entry.type)) {
    const raw = await env.img_url.get(entry.key);
    let legacy;
    try { legacy = JSON.parse(raw); }
    catch { return false; }
    if (!legacy) return false;
    if (entry.type === 'vault') {
      const row = await db.prepare('SELECT revision, envelope FROM vault_records WHERE vault_key = ?')
        .bind(entry.id).first();
      if (!row) return false;
      const revision = date(legacy.revision) || 1;
      try { return vaultMatch(row, revision, validateVaultEnvelope(legacy.envelope).envelope); }
      catch { return false; }
    }
    if (entry.type === 'token') {
      const row = await db.prepare('SELECT created_at FROM api_tokens WHERE token_id = ?').bind(entry.id).first();
      return row?.created_at === date(legacy.createdAt);
    }
    const row = await db.prepare('SELECT created_at, content FROM pastes WHERE paste_id = ?').bind(entry.id).first();
    return row?.created_at === date(legacy.createdAt) && row.content === legacy.content;
  }
  if (entry.type === 'token_stat') {
    const row = await db.prepare('SELECT request_count FROM token_stats WHERE token_id = ?').bind(entry.id).first();
    if (!row) return false;
    const raw = await env.img_url.get(entry.key);
    try {
      const legacy = JSON.parse(raw);
      return legacy && row.request_count >= date(legacy.requestCount);
    } catch { return false; }
  }
  return Boolean(await db.prepare('SELECT 1 FROM deployment_d1_imported WHERE source_key = ?').bind(entry.key).first());
}

async function cleanLegacyPage(env, state) {
  const cleanup = state.cleanup ||= {};
  if (cleanup.doneAt) return;
  if (!cleanup.pending?.length && !cleanup.lastPage) {
    const page = await env.img_url.list({ limit: PAGE_SIZE, cursor: cleanup.cursor || undefined });
    cleanup.pending = page.keys.map(key => entryOf(key, Date.now())).filter(Boolean);
    cleanup.cursor = page.cursor || null;
    cleanup.lastPage = page.list_complete;
    if (cleanup.lastPage && !cleanup.pending.length) cleanup.doneAt = Date.now();
    return;
  }
  const batch = (cleanup.pending || []).slice(0, IMPORT_SIZE);
  let processed = 0;
  for (const entry of batch) {
    try {
      if (await canCleanLegacyRecord(env, entry)) {
        await env.img_url.delete(entry.key);
        cleanup.deleted = (cleanup.deleted || 0) + 1;
      } else {
        cleanup.retained = (cleanup.retained || 0) + 1;
      }
      processed += 1;
    } catch (error) {
      console.warn('D1 legacy cleanup paused:', error?.name || 'Error');
      cleanup.paused = true;
      break;
    }
  }
  if (processed === batch.length) delete cleanup.paused;
  cleanup.pending = (cleanup.pending || []).slice(processed);
  if (cleanup.lastPage && !cleanup.pending.length) cleanup.doneAt = Date.now();
}

export async function advanceD1Upgrade(env, action) {
  const status = await d1UpgradeStatus(env);
  const allowed = {
    idle: ['start'], review: ['start'], checking: ['continue', 'pause'], ready: ['cleanup', 'cleanup_restart'],
  }[status.phase];
  if (!allowed?.includes(action)) return status;
  const cleaning = action === 'cleanup' || action === 'cleanup_restart';
  if (cleaning && !env.img_url.delete) return status;
  const db = env.DB;
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claimed = await db.prepare(
    `INSERT INTO deployment_d1_upgrade (singleton, database_id, lease, lease_until)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(singleton) DO UPDATE SET lease = excluded.lease, lease_until = excluded.lease_until
     WHERE deployment_d1_upgrade.lease_until <= ?`
  ).bind(crypto.randomUUID(), lease, now + 60_000, now).run();
  if (!changedCount(claimed)) return { ...status, busy: true, retryAfter: 1500 };

  try {
    const row = await db.prepare(STATE).first();
    let state = JSON.parse(row.state);
    let readyAt = row.ready_at;
    // Resume an interrupted cutover only after it has used the current checks.
    if (action === 'continue' && readyAt && state.verificationVersion !== VERIFICATION_VERSION &&
        !await readD1Authority(env)) {
      readyAt = null;
      state = { manual: true, active: true };
    }
    if (cleaning) {
      const authority = await readD1Authority(env);
      if (!readyAt || authority?.databaseId !== row.database_id) return { phase: 'binding_mismatch' };
      if (action === 'cleanup_restart') {
        if (!state.cleanup?.doneAt || !state.cleanup.retained) return readyStatus(readyAt, state);
        state.cleanup = {};
      } else {
        if (state.cleanup?.doneAt) return readyStatus(readyAt, state);
        await cleanLegacyPage(env, state);
      }
    } else if (readyAt) {
      await recordD1Authority(env, row.database_id);
      return readyStatus(readyAt, state);
    } else if (action === 'pause') {
      state.active = false;
    } else if (action === 'start') {
      if (state.active) return progressOf(state);
      await beginD1Maintenance(env, row.database_id);
      state = { manual: true, active: true, imported: 0, verificationVersion: VERIFICATION_VERSION };
    } else if (!state.active) {
      return progressOf(state);
    } else {
      if (state.verificationVersion !== VERIFICATION_VERSION) {
        await beginD1Maintenance(env, row.database_id);
        state = { manual: true, active: true, imported: 0, verificationVersion: VERIFICATION_VERSION };
      }
      if (state.pending?.length) {
        const batch = state.pending.slice(0, IMPORT_SIZE);
        for (const entry of batch) await importRecord(env, entry, state);
        state.pending = state.pending.slice(batch.length);
      } else if (!state.lastPage) {
        const page = await env.img_url.list({ limit: PAGE_SIZE, cursor: state.cursor || undefined });
        const entries = page.keys.map(key => entryOf(key, Date.now())).filter(Boolean);
        state.pending = await missingEntries(db, entries, state);
        state.scanned = (state.scanned || 0) + page.keys.length;
        state.cursor = page.cursor || null;
        state.lastPage = page.list_complete;
      }
      state.complete = Boolean(state.lastPage && !state.pending?.length);
      if (state.complete && !Object.keys(state.conflicts || {}).length) await verifyCutover(env, state);
      if (state.complete) {
        state.active = false;
        if (!Object.keys(state.conflicts || {}).length) readyAt = Date.now();
      }
    }
    const saved = await db.prepare(
      'UPDATE deployment_d1_upgrade SET state = ?, ready_at = ? WHERE singleton = 1 AND lease = ?'
    ).bind(JSON.stringify(state), readyAt, lease).run();
    if (!changedCount(saved)) return { ...status, busy: true, retryAfter: 1500 };
    if (readyAt) {
      if (!cleaning) await recordD1Authority(env, row.database_id);
      return readyStatus(readyAt, state);
    }
    if (!state.active) await endD1Maintenance(env, row.database_id);
    return progressOf(state);
  } finally {
    await db.prepare('UPDATE deployment_d1_upgrade SET lease = NULL, lease_until = 0 WHERE singleton = 1 AND lease = ?')
      .bind(lease).run();
  }
}
