// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { changedCount } from './d1-result.js';
import {
  beginD1Maintenance, endD1Maintenance, hasD1Binding, isD1ConfiguredOrRecorded, recordD1Authority,
  readCurrentD1Markers, readD1UpgradeIdentity,
} from './d1-authority.js';
import { ensureSchema, schemaStatus } from './schema.js';
import { deriveIndexId, DOWNLOAD_COUNT_PREFIX, hydrateKvRecord } from './file-record.js';
import { inferStorageType, isFolderMarker, normalizeFolderPath, shouldIncludeKey } from './file-list.js';
import { metadataToColumns, prepareFileRecord } from './metadata-d1.js';
import { validateVaultEnvelope } from './vault-store.js';
import { hasTelegramMigrationLocator } from './data-consistency-telegram.js';

const PAGE_SIZE = 250;
const IMPORT_SIZE = 6;
// Pending pre-v5 verification did not check Telegram delivery locators.
const VERIFICATION_VERSION = 5;
const MAX_LOCATORS = 16;
const MAX_LOCATORS_PER_KIND = 4;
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

/**
 * @param env
 * @param {{schemaHealthy?:boolean}} [options] - Reuse the caller's read-only schema check when supplied.
 */
export async function d1UpgradeStatus(env, { schemaHealthy } = {}) {
  if (!env?.img_url?.list || !env.img_url.put) return { phase: 'unavailable' };
  if (!hasD1Binding(env)) return { phase: await isD1ConfiguredOrRecorded(env) ? 'unavailable' : 'kv' };
  const { authority, maintenance } = await readCurrentD1Markers(env);
  if (authority && maintenance !== null && authority.databaseId !== maintenance) return { phase: 'binding_mismatch' };
  const expected = authority?.databaseId ?? maintenance;
  const identity = await readD1UpgradeIdentity(env);
  if (expected !== null && identity?.database_id !== expected) return { phase: 'binding_mismatch' };
  if (identity) {
    // A lost/stale pair of markers cannot authorize adopting a database that
    // has an active or staged/confirmed cutover. A legitimate interrupted
    // cutover retains the matching maintenance marker. Paused/idle is distinct.
    if (expected === null && (identity.ready_at !== null || identity.active !== 0)) return { phase: 'binding_mismatch' };
    if (typeof identity.database_id !== 'string' || !identity.database_id.trim() ||
        (identity.active !== 0 && identity.active !== 1)) return { phase: 'unavailable' };
    const ready = typeof identity.ready_at === 'number' &&
      Number.isSafeInteger(identity.ready_at) && identity.ready_at > 0 && identity.active === 0;
    if ((authority || identity.ready_at !== null) && !ready) return { phase: 'unavailable' };
  }
  // db-status already performed a read-only check. Only the upgrade workflow
  // may create its tables when called without a supplied schema result.
  if (!(schemaHealthy ?? (await ensureSchema(env)).ok)) return { phase: 'unavailable' };
  const row = await env.DB.prepare(STATE).first();
  if (expected !== null && row?.database_id !== expected) return { phase: 'binding_mismatch' };
  const state = row ? JSON.parse(row.state) : {};
  // Re-check before reporting status if another request advanced the row during
  // the schema check. Never offer continue/cleanup to re-adopt an unproven DB.
  if (expected === null && (row?.ready_at != null || state.active)) return { phase: 'binding_mismatch' };
  if (authority) {
    if (!Number.isSafeInteger(row.ready_at) || row.ready_at <= 0 || state.active) return { phase: 'unavailable' };
    return readyStatus(row.ready_at, state);
  }
  return progressOf(state, row?.ready_at);
}

function readyStatus(readyAt, state) {
  const { deleted = 0, retained = 0, doneAt, paused, locators = [] } = state.cleanup || {};
  return {
    phase: 'ready', readyAt,
    cleanup: { phase: doneAt ? 'done' : paused ? 'paused' : state.cleanup ? 'running' : 'idle', deleted, retained, doneAt, locators },
  };
}

function progressOf(state, readyAt) {
  const review = state.manual && state.complete && Object.keys(state.conflicts || {}).length > 0;
  return {
    phase: readyAt || state.active ? 'checking' : review ? 'review' : 'idle',
    canPause: Boolean(state.active && !readyAt),
    scanned: state.scanned || 0, imported: state.imported || 0, conflicts: state.conflicts || {}, locators: state.locators || [],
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

async function addLocator(state, kind, entry) {
  // KV keys can include paths or historical credentials. Never return the key
  // or metadata; the admin can match a known candidate locally in the browser.
  const locators = state.locators ||= [];
  if (!entry?.key || locators.length >= MAX_LOCATORS ||
      locators.filter(item => item.kind === kind).length >= MAX_LOCATORS_PER_KIND) return;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(entry.key));
  const locator = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  if (!locators.some(item => item.kind === kind && item.locator === locator)) {
    locators.push({ kind, recordType: entry.type, locator });
  }
}

async function noteConflict(state, kind, entry) {
  state.conflicts ||= {};
  state.conflicts[kind] = (state.conflicts[kind] || 0) + 1;
  if (entry) await addLocator(state, kind, entry);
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
        // An existing empty D1 definition does not prove that the legacy KV
        // membership is current, even if every referenced file still exists.
        if (row.missing_members) await noteConflict(state, 'bundle_members_unverified', entry);
        if (type === 'file' && (row.kv_key || row.id) !== entry.key) await noteConflict(state, 'file_identity', entry);
        else if (type === 'file' || type === 'vault') missing.push(entry);
        continue;
      }
      if (entry.tree || type === 'tree') {
        await noteConflict(state, 'kv_trash', entry);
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

/**
 * Confirm local delivery metadata, not provider availability or deletability.
 * Virtual uploads use telegram:tg_ keys. A remaining first-part file_id is
 * not a usable ordinary-file locator when the actual manifest is missing.
 * @param {Parameters<typeof hasTelegramMigrationLocator>[0]} row
 * @returns {string | null} Internal equivalence marker, never returned in a report.
 */
function telegramMigrationLocator(row) {
  let metadata;
  if (hasTelegramMigrationLocator(row)) {
    // The shared checker has already checked the stored JSON.
    metadata = JSON.parse(row.storage_extra || '{}');
  } else {
    // Some historical ordinary records explicitly carried false. The
    // stricter diagnostics infer a bare ID only in the absence of this
    // property. Treat explicit false like absence for *validation only*;
    // retain every other check and the original metadata.
    if (typeof row.storage_extra !== 'string' || row.storage_extra.length > 32 * 1024 ||
        row.kv_key !== row.storage_key) return null;
    try { metadata = JSON.parse(row.storage_extra); } catch { return null; }
    if (metadata?.telegramChunked !== false) return null;
    const { telegramChunked, ...ordinary } = metadata;
    if (!hasTelegramMigrationLocator({ ...row, storage_extra: JSON.stringify(ordinary) })) return null;
  }
  if (metadata.telegramChunked === true) return 'manifest';
  const key = row.kv_key || row.storage_key || '';
  // Direct uploads generate tg_ + 32 hex digest characters; URL imports
  // use tg_ + timestamp + a base-36 suffix. Old index prefixes may precede
  // either form. Do not reject a real ordinary file_id merely because it
  // starts with the same three characters.
  const virtualKey = /^telegram:tg_/i.test(key) ||
    /^tg_(?:[a-f0-9]{32}|\d{13}_[a-z0-9]{0,6})\.[a-z0-9]+$/i.test(deriveIndexId(key));
  if (virtualKey || metadata.telegramChunks != null || metadata.telegramChunkSize != null) return null;
  // The validated ordinary locator is either an explicit Telegram file_id
  // or the historical, unprefixed <fileId>.<ext> key.
  return 'file:' + (metadata.telegramFileId || key.split('.')[0]);
}

function matchesLegacyFile(row, entry, metadata) {
  if (!row || row.is_folder || (row.kv_key || row.id) !== entry.key) return false;
  const columns = metadataToColumns(legacyFileMetadata(entry, metadata), entry.key);
  if (FILE_FIELDS.some(field => (row[field] ?? null) !== (columns[field] ?? null)) ||
      date(row.trashed_at) !== date(metadata.trashedAt) ||
      (row.trash_group || '') !== (metadata.trashTree || '') ||
      date(row.share_expires_at) !== date(columns.share_expires_at)) return false;
  if (columns.storage === 'telegram') {
    const source = telegramMigrationLocator({ ...columns, kv_key: entry.key });
    if (!source || telegramMigrationLocator(row) !== source) return false;
  }
  try {
    const extra = JSON.parse(row.storage_extra || '{}') || {};
    const legacy = JSON.parse(columns.storage_extra || '{}');
    // The same textual file_id can resolve under a different Bot. A newly
    // pinned Collect scope cannot be proven by a legacy unpinned mirror.
    if (columns.storage === 'telegram' &&
        !equalJson(extra.collectTelegram ?? null, legacy.collectTelegram ?? null)) return false;
    return Object.entries(legacy).every(([field, value]) => equalJson(extra[field], value));
  } catch { return false; }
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
      await noteConflict(state, 'file_metadata', entry);
      return;
    }
    return;
  }
  if (entry.tree) {
    await noteConflict(state, 'kv_trash', entry);
    return;
  }
  if (entry.mirror) return;
  if (!hasLegacySource(env)) {
    await noteConflict(state, folder ? 'folder_origin' : 'file_origin', entry);
    return;
  }
  if (metadata.shareSlug && await env.DB.prepare('SELECT 1 FROM bundles WHERE slug = ?')
    .bind(metadata.shareSlug).first()) {
    await noteConflict(state, 'file_identity_or_slug', entry);
    return;
  }
  const record = legacyFileMetadata(entry, metadata);
  if (!folder && record.storageType === 'telegram' &&
      !telegramMigrationLocator({ ...metadataToColumns(record, entry.key), kv_key: entry.key })) {
    await noteConflict(state, 'file_metadata', entry);
    return;
  }
  const insert = async value => changedCount(await prepareFileRecord(env, id, entry.key, value, {
    insertOnly: true, initialTrash: date(metadata.trashedAt) || null,
  }).run());
  const inserted = await insert(record);
  if (inserted) state.imported += 1;
  else {
    const row = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
    if (!row || (!folder && !matchesLegacyFile(row, entry, metadata))) await noteConflict(state, 'file_identity_or_slug', entry);
  }
}

async function importBundle(db, entry, metadata, state) {
  const { id: slug } = entry;
  const folder = metadata.type === 'folder';
  const ids = Array.isArray(metadata.fileIds) ? [...new Set(metadata.fileIds.filter(id => typeof id === 'string' && id))] : [];
  if (!folder && !ids.length) { await noteConflict(state, 'bundle', entry); return; }
  const [inserted] = await db.batch([
    db.prepare(
      `INSERT INTO bundles (slug,type,folder_path,include_subfolders,expires_at,
          password_salt,password_hash,label,created_at,title,description)
        SELECT ?,?,?,?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM files WHERE share_slug = ?)
        ON CONFLICT(slug) DO NOTHING`
    ).bind(slug, folder ? 'folder' : 'files', folder ? normalizeFolderPath(metadata.folderPath) : null,
      metadata.includeSubfolders ? 1 : 0, date(metadata.expiresAt),
      metadata.passwordSalt || null, metadata.passwordHash || null,
      metadata.label || '', date(metadata.createdAt) || Date.now(), metadata.title || '', metadata.description || '', slug),
    db.prepare(
      `INSERT INTO bundle_files(bundle_slug,position,file_id)
        SELECT ?, key, value FROM json_each(?) WHERE changes() > 0`
    ).bind(slug, JSON.stringify(folder ? [] : ids)),
  ]);
  if (changedCount(inserted)) state.imported += 1;
  else if (!await db.prepare('SELECT 1 FROM bundles WHERE slug = ?').bind(slug).first()) await noteConflict(state, 'bundle_slug', entry);
}

async function importRecord(env, entry, state) {
  const db = env.DB;
  if (entry.type === 'file' || entry.type === 'folder' || entry.type === 'bundle') {
    const raw = await env.img_url.getWithMetadata(entry.key);
    if (!raw || raw.value === null) return;
    if (entry.type === 'bundle') {
      if (raw.metadata && hasLegacySource(env)) await importBundle(db, entry, raw.metadata, state);
      else if (raw.metadata) {
        // The same share may have been created by another batch before this page was processed.
        if (!await db.prepare('SELECT 1 FROM bundles WHERE slug = ?').bind(entry.id).first()) await noteConflict(state, 'bundle_origin', entry);
      }
      else await noteConflict(state, 'bundle', entry);
      return;
    }
    const metadata = hydrateKvRecord(raw)?.metadata;
    const current = entryOf({ name: entry.key, metadata }, Date.now());
    if (!current) return;
    if (current.tree && !entry.tree) { await noteConflict(state, 'kv_trash', entry); return; }
    if (current.type === 'folder' && !hasLegacySource(env)) {
      if (!await db.prepare('SELECT 1 FROM files WHERE is_folder = 1 AND folder_path = ?').bind(current.path).first()) {
        await noteConflict(state, 'folder_origin', entry);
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
  catch { await noteConflict(state, 'invalid_record', entry); return; }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    await noteConflict(state, 'invalid_record', entry);
    return;
  }
  if (date(record.expiresAt) && record.expiresAt <= Date.now()) return;
  let result;
  if (entry.type === 'token' || entry.type === 'paste') {
    // The old D1 delete routes may have left KV copies. Never republish them
    // unless the operator identifies this namespace as an original KV-only source.
    if (!hasLegacySource(env) &&
        !(entry.type === 'paste' && record.language === 'kvault-vault-v1')) {
      await noteConflict(state, entry.type + '_origin', entry);
      return;
    }
    if (entry.type === 'token') {
      if (typeof record.tokenHash !== 'string' || !record.tokenHash || !record.tokenSalt) {
        await noteConflict(state, 'token', entry); return;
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
    ).bind(entry.id, legacyUsageCount(record), date(record.lastUsedAt), date(record.lastSuccessAt),
      date(record.lastFailureAt), record.lastOperation || null, record.lastClient || null, date(record.lastTouchAt), entry.id).run();
  } else if (entry.type === 'vault') {
    let envelope;
    try { envelope = validateVaultEnvelope(record.envelope); }
    catch { await noteConflict(state, 'vault', entry); return; }
    const revision = date(record.revision) || 1;
    result = await db.prepare(
      `INSERT OR IGNORE INTO vault_records (vault_key,revision,envelope,updated_at,updated_by,byte_size)
        VALUES (?,?,?,?,?,?)`
    ).bind(entry.id, revision, envelope.serialized, date(record.updatedAt),
      record.updatedBy || 'kv-upgrade', envelope.byteSize).run();
    if (!changedCount(result)) {
      const row = await db.prepare('SELECT revision, envelope FROM vault_records WHERE vault_key = ?')
        .bind(entry.id).first();
      if (!row || !vaultMatch(row, revision, envelope.envelope)) await noteConflict(state, 'vault_revision', entry);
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
    await noteConflict(state, 'schema');
    return;
  }
  const [collision, emptyBundle] = await env.DB.batch([
    env.DB.prepare('SELECT 1 FROM bundles JOIN files ON files.share_slug = bundles.slug LIMIT 1'),
    env.DB.prepare(
      "SELECT 1 FROM bundles WHERE type = 'files' AND NOT EXISTS (SELECT 1 FROM bundle_files WHERE bundle_slug = bundles.slug) LIMIT 1"
    ),
  ]);
  if (collision.results?.length) await noteConflict(state, 'bundle_slug');
  if (emptyBundle.results?.length) await noteConflict(state, 'bundle');
}

function legacyUsageCount(record) {
  // KV writers call this usageCount; accept the earlier importer fixture/variant
  // as well. These are two names for one cumulative counter, never additive.
  return Math.max(date(record.usageCount), date(record.requestCount));
}

function numericFieldsAreValid(record, fields) {
  return fields.every(field => {
    const value = record[field];
    if (value == null) return true;
    const number = Number(value);
    return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
      Number.isSafeInteger(number) && number >= 0;
  });
}

function parseLegacyObject(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function tokenMatches(row, legacy) {
  if (!row || !date(legacy.createdAt) || row.created_at !== date(legacy.createdAt) ||
      !numericFieldsAreValid(legacy, ['expiresAt', 'rotatedAt']) ||
      (legacy.enabled != null && typeof legacy.enabled !== 'boolean') ||
      typeof legacy.tokenHash !== 'string' || !legacy.tokenHash ||
      typeof legacy.tokenSalt !== 'string' || !legacy.tokenSalt ||
      String(row.name || '') !== (legacy.name || '') ||
      row.secret_hash !== legacy.tokenHash || row.secret_salt !== legacy.tokenSalt ||
      String(row.secret_suffix || '') !== (legacy.tokenSuffix || '') ||
      Boolean(row.enabled) !== (legacy.enabled !== false) ||
      date(row.expires_at) !== date(legacy.expiresAt) || date(row.rotated_at) !== date(legacy.rotatedAt)) return false;
  try {
    return equalJson(JSON.parse(row.scopes || '[]'), legacy.scopes || []) &&
      equalJson(JSON.parse(row.policies || 'null'), legacy.policies || null);
  } catch { return false; }
}

function pasteMatches(row, legacy) {
  return Boolean(row && date(legacy.createdAt) && row.created_at === date(legacy.createdAt) &&
    numericFieldsAreValid(legacy, ['size', 'expiresAt']) &&
    typeof legacy.content === 'string' && row.content === legacy.content &&
    row.language === (legacy.language || 'text') && date(row.size) === date(legacy.size) &&
    date(row.expires_at) === date(legacy.expiresAt) &&
    (row.password_hash || null) === (legacy.passwordHash || null) &&
    (row.password_salt || null) === (legacy.passwordSalt || null));
}

function statsCoverLegacy(row, legacy) {
  const timeFields = [
    ['last_used_at', 'lastUsedAt'], ['last_success_at', 'lastSuccessAt'],
    ['last_failure_at', 'lastFailureAt'], ['last_touch_at', 'lastTouchAt'],
  ];
  if (!row || !numericFieldsAreValid(legacy, ['usageCount', 'requestCount', ...timeFields.map(([, field]) => field)]) ||
      row.request_count < legacyUsageCount(legacy) ||
      timeFields.some(([column, field]) => date(row[column]) < date(legacy[field]))) return false;
  // A later event legitimately changes its operation and client. At the same
  // timestamp, require that any legacy context is actually represented.
  return date(row.last_used_at) > date(legacy.lastUsedAt) ||
    ((!legacy.lastOperation || row.last_operation === legacy.lastOperation) &&
      (!legacy.lastClient || row.last_client === legacy.lastClient));
}

async function canCleanLegacyRecord(env, entry) {
  const db = env.DB;
  if (entry.type === 'tree') return false;
  if (entry.type === 'file' || entry.type === 'folder') {
    const raw = await env.img_url.getWithMetadata(entry.key);
    const metadata = hydrateKvRecord(raw)?.metadata;
    const current = entryOf({ name: entry.key, metadata }, Date.now());
    if (raw?.value == null || !metadata || current?.type !== entry.type || current.id !== entry.id) return false;
    const folder = entry.type === 'folder';
    const row = folder
      ? await db.prepare('SELECT * FROM files WHERE kv_key = ? AND folder_path = ? AND is_folder = 1')
        .bind(entry.key, current.path).first()
      : await db.prepare('SELECT * FROM files WHERE id = ?').bind(entry.id).first();
    const contentSha = metadata.contentSha || metadata.sha256;
    if (!row || (contentSha && row.content_sha !== contentSha) ||
        (date(metadata.TimeStamp) && date(row.uploaded_at) !== date(metadata.TimeStamp))) return false;
    if (folder) {
      const columns = metadataToColumns(legacyFileMetadata(current, metadata), entry.key);
      return !current.tree && date(row.trashed_at) === date(metadata.trashedAt) &&
        !row.trash_group && FILE_FIELDS.every(field => (row[field] ?? null) === (columns[field] ?? null));
    }
    if (!matchesLegacyFile(row, current, metadata)) return false;
    const slugKey = typeof metadata.shareSlug === 'string' && metadata.shareSlug
      ? 'share_slug:' + metadata.shareSlug : null;
    const owner = slugKey ? await env.img_url.get(slugKey) : null;
    if (owner !== null && owner !== entry.key) return false;
    const retiredCounter = DOWNLOAD_COUNT_PREFIX + entry.key;
    if (await env.img_url.get(retiredCounter) !== null) await env.img_url.delete(retiredCounter);
    if (owner !== null) await env.img_url.delete(slugKey);
    return true;
  }
  if (entry.type === 'bundle') {
    // Compare the D1 definition and its ordered members in one snapshot. An
    // existing D1 slug is not proof that its historical KV mirror is redundant.
    const row = await db.prepare(
      `SELECT b.*, (SELECT json_group_array(file_id) FROM (
        SELECT file_id FROM bundle_files WHERE bundle_slug = b.slug ORDER BY position, file_id
      )) AS members FROM bundles b WHERE b.slug = ?`
    ).bind(entry.id).first();
    if (!row) return false;
    const raw = await env.img_url.getWithMetadata(entry.key);
    const metadata = raw?.metadata;
    const type = metadata?.type || 'files';
    const createdAt = date(metadata?.createdAt);
    if (raw?.value == null || !metadata || !createdAt || row.created_at !== createdAt || row.type !== type ||
        (metadata.slug && metadata.slug !== entry.id) ||
        Number(row.expires_at || 0) !== (Number(metadata.expiresAt) || 0) ||
        String(row.password_salt || '') !== String(metadata.passwordSalt || '') ||
        String(row.password_hash || '') !== String(metadata.passwordHash || '') ||
        String(row.label || '') !== String(metadata.label || '') ||
        String(row.title || row.label || '') !== String(metadata.title || metadata.label || '') ||
        String(row.description || '') !== String(metadata.description || '')) return false;
    if (type === 'folder') {
      if (String(row.folder_path || '') !== normalizeFolderPath(metadata.folderPath || '') ||
          Boolean(row.include_subfolders) !== Boolean(metadata.includeSubfolders)) return false;
    } else if (type === 'files') {
      const ids = Array.isArray(metadata.fileIds)
        ? metadata.fileIds.map(id => String(id || '')).filter(Boolean) : [];
      if (!ids.length || !equalJson(JSON.parse(row.members), ids)) return false;
    } else {
      return false;
    }
    const indexKey = 'bundle_slug:' + entry.id;
    const owner = await env.img_url.get(indexKey);
    if (owner !== null && owner !== entry.id) return false;
    if (owner !== null) await env.img_url.delete(indexKey);
    return true;
  }
  const legacy = parseLegacyObject(await env.img_url.get(entry.key));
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
    return tokenMatches(await db.prepare('SELECT * FROM api_tokens WHERE token_id = ?').bind(entry.id).first(), legacy);
  }
  if (entry.type === 'paste') {
    return pasteMatches(await db.prepare('SELECT * FROM pastes WHERE paste_id = ?').bind(entry.id).first(), legacy);
  }
  if (entry.type === 'token_stat') {
    return statsCoverLegacy(await db.prepare('SELECT * FROM token_stats WHERE token_id = ?').bind(entry.id).first(), legacy);
  }
  if (entry.type === 'audit') {
    const timestamp = date(legacy.timestamp);
    if (!timestamp || ['event', 'tokenId', 'operation', 'client', 'detail']
      .some(field => legacy[field] != null && typeof legacy[field] !== 'string')) return false;
    return Boolean(await db.prepare(
      `SELECT 1 FROM audit_logs
       WHERE timestamp = ? AND event = ? AND token_id IS ? AND operation IS ? AND success = ?
         AND client IS ? AND detail IS ?
         AND EXISTS (SELECT 1 FROM deployment_d1_imported WHERE source_key = ?) LIMIT 1`
    ).bind(timestamp, legacy.event || 'UNKNOWN', legacy.tokenId || null, legacy.operation || null,
      legacy.success === false ? 0 : 1, legacy.client || null, legacy.detail || null, entry.key).first());
  }
  return false;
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
        await addLocator(cleanup, entry.type, entry);
        cleanup.retained = (cleanup.retained || 0) + 1;
      }
      processed += 1;
    } catch {
      emitOperationalEvent('migration_failure', 'legacy_cleanup');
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
    const { authority, maintenance } = await readCurrentD1Markers(env);
    if ((authority && authority.databaseId !== row.database_id) ||
        (maintenance !== null && maintenance !== row.database_id) ||
        ((state.active || readyAt) && !authority && maintenance !== row.database_id)) return { phase: 'binding_mismatch' };
    // Resume an interrupted cutover only after it has used the current checks,
    // not a stale positive authority cache left by an earlier confirmation.
    if (action === 'continue' && readyAt && state.verificationVersion !== VERIFICATION_VERSION &&
        !authority) {
      readyAt = null;
      state = { manual: true, active: true };
    }
    if (cleaning) {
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
