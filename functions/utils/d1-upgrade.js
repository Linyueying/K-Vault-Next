import { changedCount } from './d1-result.js';
import { hasD1Binding, isD1Required, readD1Authority, recordD1Authority } from './d1-authority.js';
import { ensureSchema, schemaStatus } from './schema.js';
import { deriveIndexId, DOWNLOAD_COUNT_PREFIX, hydrateKvRecord } from './file-record.js';
import { inferStorageType, isFolderMarker, normalizeFolderPath, shouldIncludeKey } from './file-list.js';
import { prepareFileRecord } from './metadata-d1.js';
import { validateVaultEnvelope } from './vault-store.js';

const PAGE_SIZE = 250;
const IMPORT_SIZE = 6;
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
  if (row?.ready_at && authority) return { phase: 'ready', readyAt: row.ready_at };
  return progressOf(row ? JSON.parse(row.state) : {});
}

function progressOf(state) {
  return {
    phase: state.conflicts && Object.keys(state.conflicts).length && state.complete ? 'review' : 'checking',
    scanned: state.scanned || 0, imported: state.imported || 0, conflicts: state.conflicts || {},
    retryAfter: state.complete ? 30_000 : 750,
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

async function importFile(env, entry, raw, state) {
  const metadata = hydrateKvRecord(raw)?.metadata || {};
  const folder = entry.type === 'folder';
  const id = folder ? 'folder:' + entry.id : entry.id;
  const checked = await env.DB.prepare('SELECT id, kv_key FROM files WHERE id = ?').bind(id).first();
  if (checked) {
    if (!folder && (checked.kv_key || checked.id) !== entry.key) noteConflict(state, 'file_identity');
    return;
  }
  if (metadata.shareSlug && await env.DB.prepare('SELECT 1 FROM bundles WHERE slug = ?')
    .bind(metadata.shareSlug).first()) {
    noteConflict(state, 'file_identity_or_slug');
    return;
  }
  const storage = inferStorageType(entry.key, metadata);
  const quota = metadata.shareMaxDownloads > 0 ? await env.img_url.get(DOWNLOAD_COUNT_PREFIX + entry.key) : null;
  const record = {
    ...metadata, folderMarker: folder, folderPath: entry.path,
    storageType: storage === 'kv' ? 'telegram' : storage,
    shareDownloadCount: Math.max(date(quota), date(metadata.shareDownloadCount)),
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
    const row = await env.DB.prepare('SELECT kv_key FROM files WHERE id = ?').bind(id).first();
    if (!row || (!folder && (row.kv_key || id) !== entry.key)) noteConflict(state, 'file_identity_or_slug');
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
      if (raw.metadata) await importBundle(db, entry, raw.metadata, state);
      else noteConflict(state, 'bundle');
      return;
    }
    const current = entryOf({ name: entry.key, metadata: raw.metadata }, Date.now());
    if (!current || current.mirror) return;
    if (current.tree) { noteConflict(state, 'kv_trash'); return; }
    await importFile(env, current, raw, state);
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
    if (!/^(1|true)$/i.test(String(env.KVAULT_LEGACY_KV_IMPORT || '')) &&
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
    result = await db.prepare(
      `INSERT OR IGNORE INTO vault_records (vault_key,revision,envelope,updated_at,updated_by,byte_size)
        VALUES (?,?,?,?,?,?)`
    ).bind(entry.id, date(record.revision) || 1, envelope.serialized, date(record.updatedAt),
      record.updatedBy || 'kv-upgrade', envelope.byteSize).run();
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

export async function advanceD1Upgrade(env, { retry = false } = {}) {
  const status = await d1UpgradeStatus(env);
  if (!['checking', 'review'].includes(status.phase)) return status;
  const db = env.DB;
  if (status.phase === 'review' && !retry) return status;
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claimed = await db.prepare(
    `INSERT INTO deployment_d1_upgrade (singleton, database_id, lease, lease_until)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(singleton) DO UPDATE SET lease = excluded.lease, lease_until = excluded.lease_until
     WHERE deployment_d1_upgrade.lease_until <= ?`
  ).bind(crypto.randomUUID(), lease, now + 60_000, now).run();
  if (!changedCount(claimed)) return { ...status, retryAfter: 1500 };

  try {
    const row = await db.prepare(STATE).first();
    let state = { imported: 0, ...JSON.parse(row.state) };
    let readyAt = row.ready_at;
    if (state.complete && Object.keys(state.conflicts || {}).length) {
      if (!retry) return status;
      state = { imported: state.imported };
    }
    if (!state.complete) {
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
      readyAt = state.complete && !Object.keys(state.conflicts || {}).length ? Date.now() : null;
      const saved = await db.prepare(
        'UPDATE deployment_d1_upgrade SET state = ?, ready_at = ? WHERE singleton = 1 AND lease = ?'
      ).bind(JSON.stringify(state), readyAt, lease).run();
      if (!changedCount(saved)) return { ...status, retryAfter: 1500 };
    }
    if (readyAt) {
      await recordD1Authority(env, row.database_id);
      return { phase: 'ready', readyAt };
    }
    return progressOf(state);
  } finally {
    await db.prepare('UPDATE deployment_d1_upgrade SET lease = NULL, lease_until = 0 WHERE singleton = 1 AND lease = ?')
      .bind(lease).run();
  }
}
