// @ts-check
import { invalidateFileLookup, hydrateKvRecord, deriveIndexId, deleteRecordIndex, DOWNLOAD_COUNT_PREFIX } from './file-record.js';
import { inferStorageType, invalidateFileList, isFolderMarker, normalizeFolderPath, shouldIncludeKey } from './file-list.js';
import { prepareFileRecord } from './metadata-d1.js';
import { purgeByteCache } from './byte-cache.js';
import { cleanupShareSlugMapping } from './share-options.js';
import { deleteThumb } from './thumb-store.js';
import { isTelegramStorage, purgeTrashFile, storageReferences } from './purge-trash-file.js';

const JOB_PREFIX = 'trash-tree:';
const PAGE_PREFIX = 'trash-tree-page:';
const SCAN_LIMIT = 1000;
const SCAN_PAGES_PER_REQUEST = 3;
const WORK_SIZE = 8;
const KV_WRITE_BATCH = 6;
const CHECKPOINT_DELAY = 1150;
const COMPLETED_TTL = 86400;
const jobsInFlight = new Set();
const pathsInFlight = new Set();
const recentJobs = new Map();
const manifestCache = new Map();
const RECENT_JOB_MS = 30_000;
const MAX_CACHED_JOB_CHARS = 256 * 1024;

class TreeJobError extends Error {}


const ownershipKey = (id, page) => pageKey(id, page) + ':owned';
const jobKey = id => JOB_PREFIX + id;
const pageKey = (id, page) => PAGE_PREFIX + id + ':' + page;
const inTree = (path, root) => path === root || path.startsWith(root + '/');

export function isTreeJobId(id) {
  return typeof id === 'string' && /^tree:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

function treeJobEntry(job) {
  const { id, path, at, phase } = job;
  return {
    id, kind: 'folder', name: path.split('/').at(-1), folderPath: path, trashedAt: at,
    processing: !['archived', 'done'].includes(phase),
    operation: job.outcome || (phase.endsWith('restore') ? 'restore' : phase.endsWith('purge') ? 'purge' : 'trash'),
    purging: phase.endsWith('purge') || job.outcome === 'purge',
  };
}

function location(key) {
  const marker = isFolderMarker(key);
  const meta = key.metadata || {};
  return normalizeFolderPath(meta.folderPath || meta.path ||
    (marker && key.name.startsWith('folder:') ? key.name.slice(7) : ''));
}

function memberOf(key, path) {
  return !key.metadata?.trashedAt && (isFolderMarker(key) || shouldIncludeKey(key)) && inTree(location(key), path);
}

function rememberJob(kv, job, json = JSON.stringify(job)) {
  if (json.length > MAX_CACHED_JOB_CHARS) {
    recentJobs.delete(job.id);
    return;
  }
  if (recentJobs.size >= 12 && !recentJobs.has(job.id)) recentJobs.delete(recentJobs.keys().next().value);
  recentJobs.set(job.id, { kv, json, until: Date.now() + RECENT_JOB_MS });
}

async function readJob(kv, id) {
  const cached = recentJobs.get(id);
  if (cached?.kv === kv && cached.until > Date.now()) return JSON.parse(cached.json);
  const job = await kv.get(jobKey(id), 'json');
  if (job) rememberJob(kv, job);
  return job;
}

async function checkpoint(kv, job) {
  job.lastWrite = Date.now();
  const { id, path, at, mode, phase, outcome } = job;
  const json = JSON.stringify(job);
  await kv.put(jobKey(id), json, {
    metadata: { id, path, at, mode, phase, outcome: outcome || '', lastWrite: job.lastWrite },
    ...(phase === 'done' ? { expirationTtl: COMPLETED_TTL } : {}),
  });
  rememberJob(kv, job, json);
}

function rememberManifestPage(kv, key, entries, size) {
  if (size > 1024 * 1024) return;
  if (manifestCache.size >= 8 && !manifestCache.has(key)) manifestCache.delete(manifestCache.keys().next().value);
  manifestCache.set(key, { kv, entries, until: Date.now() + RECENT_JOB_MS });
}

// A manifest page is immutable once its checkpoint has been written.
async function readManifestPage(kv, key) {
  const cached = manifestCache.get(key);
  if (cached?.kv === kv && cached.until > Date.now()) return cached.entries;
  const entries = await kv.get(key, 'json');
  if (Array.isArray(entries)) rememberManifestPage(kv, key, entries, JSON.stringify(entries).length);
  return entries;
}

async function writeManifestPage(kv, key, entries) {
  const json = JSON.stringify(entries);
  await kv.put(key, json);
  manifestCache.delete(key);
  rememberManifestPage(kv, key, entries, json.length);
}

function pending(job) {
  return { status: 200, pending: true, retryAfter: CHECKPOINT_DELAY, entry: treeJobEntry(job) };
}

/**
 * A new trash request supplies its path; subsequent requests resume the saved job by ID.
 * @param env
 * @param {{id:string, action:'trash'|'restore'|'purge'|'resume', expected?:number, origin:string, path?:string}} options
 * @param index
 */
export async function resumeTreeJob(env, { id, action, expected, origin, path }, index) {
  if (jobsInFlight.has(id) || (path && [...pathsInFlight].some(activePath => inTree(path, activePath) || inTree(activePath, path)))) {
    return { status: 409, error: '该文件夹操作正在进行，请稍后继续。' };
  }
  jobsInFlight.add(id);
  if (path) pathsInFlight.add(path);
  try {
    const kv = env.img_url;
    const job = await readJob(kv, id);
    if (!job) {
      if (action !== 'trash') return { status: 404 };
      const overlapping = await findOverlappingJob(kv, path, id);
      if (overlapping) return { status: 409, error: '同一路径的目录操作尚未完成，可在回收站继续。' };
      const started = {
        id, path, at: Date.now(), mode: index ? 'd1' : 'kv', phase: 'scan',
        cursor: null, pages: 0, page: 0, offset: 0,
      };
      await checkpoint(kv, started);
      return pending(started);
    }
    if ((expected != null && job.at !== expected) || (path && job.path !== path)) return { status: 409 };
    if (job.mode === 'd1' && !index) return { status: 503, error: '文件索引暂时不可用，请稍后继续。' };
    if (job.phase === 'done') {
      if (job.outcome === 'missing') return { status: 404, error: '找不到可回收的目录。' };
      if (action === 'resume' || action === job.outcome) return resultFor(job);
      return { status: 409 };
    }

    const starting = action === 'restore' || action === 'purge';
    const running = treeJobEntry(job).operation;
    if (starting && job.phase !== 'archived' && running !== action) {
      return { status: 409, error: '请先完成正在进行的目录操作。' };
    }
    if (Date.now() - Number(job.lastWrite || 0) < CHECKPOINT_DELAY &&
        (job.phase !== 'archived' || action === 'restore' || action === 'purge')) {
      return { ...pending(job), retryAfter: CHECKPOINT_DELAY - (Date.now() - job.lastWrite) + 50 };
    }

    if (starting) {
      if (job.phase === 'archived') {
        const overlapping = await findOverlappingJob(kv, job.path, id);
        if (overlapping) return { status: 409, error: '同一路径的目录操作尚未完成，请先继续该操作。' };
        job.phase = 'ownership-' + action;
        job.cursor = null;
        job.page = job.offset = job.ownershipPage = 0;
        await checkpoint(kv, job);
        return pending(job);
      }
    } else if (job.phase === 'archived') {
      return resultFor(job);
    }

    if (job.phase === 'scan') {
      for (let page = 0; page < SCAN_PAGES_PER_REQUEST && job.phase === 'scan'; page += 1) {
        await scanMembers(env, job, index);
      }
    } else if (job.phase.startsWith('ownership-')) await prepareOwnership(kv, job);
    else if (job.phase === 'check-restore') await findRestorePath(env, job);
    else if (job.phase === 'reserve-restore') await reserveRestoreDestination(kv, job);
    else if (job.phase === 'check-purge') await findSharedObjects(env, job);
    else if (job.phase === 'reconcile-markers') await reconcileIndexedMarkers(env, job, index.db);
    else if (job.phase === 'cleanup') await removeManifestPage(kv, job);
    else if (['archive', 'index', 'restore', 'purge'].includes(job.phase)) {
      const telegramCleanup = await applyPage(env, job, origin, index);
      if (telegramCleanup) return { ...await saveProgress(env, job, index), telegramCleanup };
    }
    return await saveProgress(env, job, index);
  } catch (error) {
    if (error instanceof TreeJobError) return { status: 409, error: error.message };
    if (Number(error?.status) === 429 || /(?:429|too many requests|rate.limit)/i.test(error?.message || '')) {
      return { status: 429, error: 'KV 暂时限制写入，请稍后从回收站继续。' };
    }
    console.warn('Tree trash step failed:', error?.name || 'Error');
    return { status: 503, error: '存储未确认本次操作，可稍后从回收站继续。' };
  } finally {
    jobsInFlight.delete(id);
    if (path) pathsInFlight.delete(path);
  }
}

async function saveProgress(env, job, index) {
  if (job.phase === 'commit-index') {
    // The D1 transaction has its own idempotency boundary keyed by the operation ID.
    const result = await index.commit(job.path, job.id, job.at);
    if (result.status !== 200 && result.status !== 404) return result;
    job.phase = job.pages
      ? (result.status === 200 && job.hasMarkers ? 'reconcile-markers' : 'cleanup')
      : 'done';
    job.outcome = result.status === 404 ? 'missing' : 'trash';
    job.page = job.offset = 0;
  }
  await checkpoint(env.img_url, job);
  if (job.phase === 'done' && job.outcome === 'missing') {
    return { status: 404, error: '找不到可回收的目录。' };
  }
  return ['done', 'archived'].includes(job.phase) ? resultFor(job) : pending(job);
}

function resultFor(job) {
  if (job.outcome === 'restore') return { status: 200, completedAction: 'restore', restoredPath: job.destination };
  if (job.outcome === 'purge') return { status: 200, completedAction: 'purge' };
  return { status: 200, completedAction: 'trash', entry: treeJobEntry({ ...job, phase: 'archived' }) };
}

async function findOverlappingJob(kv, path, id) {
  // Normal browsing never needs this prefix scan. Only a new tree mutation checks for an unfinished overlap.
  const page = await kv.list({ prefix: JOB_PREFIX, limit: SCAN_LIMIT });
  return page.keys.map(key => key.metadata).find(job => job && job.id !== id &&
    !['archived', 'done'].includes(job.phase) && (inTree(path, job.path) || inTree(job.path, path)));
}

async function scanMembers(env, job, index) {
  const kv = env.img_url;
  const page = await kv.list({ limit: SCAN_LIMIT, cursor: job.cursor || undefined });
  let entries = page.keys.filter(key => memberOf(key, job.path)).map(key => ({
    key: key.name, path: location(key), marker: isFolderMarker(key), stamp: key.metadata?.TimeStamp ?? null,
  }));
  if (job.mode === 'd1' && entries.length) {
    const indexed = await indexedMembers(index.db, entries);
    job.hasMarkers ||= entries.some(item => item.marker);
    entries = entries.filter(item => item.marker || !indexed.has(item.key));
  }
  if (entries.length) {
    await writeManifestPage(kv, pageKey(job.id, job.pages), entries);
    job.pages += 1;
  }
  if (!page.list_complete) {
    job.cursor = page.cursor;
    return;
  }
  job.cursor = null;
  if (job.mode === 'd1') job.phase = job.pages ? 'index' : 'commit-index';
  else if (job.pages) job.phase = 'archive';
  else {
    job.phase = 'done';
    job.outcome = 'missing';
  }
}

async function indexedMembers(db, entries) {
  const lookup = new Map(entries.filter(item => !item.marker).map(item => [deriveIndexId(item.key), item.key]));
  const markerPaths = entries.filter(item => item.marker).map(item => item.path);
  const found = await db.prepare(
    `SELECT id, kv_key, folder_path, is_folder, trashed_at FROM files
       WHERE id IN (SELECT value FROM json_each(?))
       UNION
     SELECT id, kv_key, folder_path, is_folder, trashed_at FROM files
       WHERE is_folder = 1 AND folder_path IN (SELECT value FROM json_each(?))`
  ).bind(JSON.stringify([...lookup.keys()]), JSON.stringify(markerPaths)).all();
  const indexedMarkers = new Set();
  const known = new Set();
  for (const row of found.results || []) {
    if ((row.kv_key || row.id) === lookup.get(row.id)) known.add(lookup.get(row.id));
    if (row.is_folder) indexedMarkers.add(row.folder_path);
  }
  for (const item of entries) {
    if (item.marker && indexedMarkers.has(item.path)) known.add(item.key);
  }
  return known;
}

function snapshotMatches(item, raw) {
  if (!raw || raw.value === null) return false;
  return (raw.metadata?.TimeStamp ?? null) === item.stamp &&
    location({ name: item.key, metadata: raw.metadata }) === item.path;
}

async function importLegacy(env, db, items) {
  const indexed = await indexedMembers(db, items);
  const current = await Promise.all(items.filter(item => !indexed.has(item.key)).map(async item => {
    const raw = await env.img_url.getWithMetadata(item.key);
    if (!snapshotMatches(item, raw) || raw.metadata?.trashedAt) return null;
    const metadata = hydrateKvRecord(raw)?.metadata || {};
    const provider = inferStorageType(item.key, metadata);
    return {
      item,
      metadata: {
        ...metadata,
        folderPath: item.path,
        folderMarker: item.marker,
        storageType: provider === 'kv' ? 'telegram' : provider,
      },
    };
  }));
  const records = current.filter(Boolean);
  if (!records.length) return;
  const insert = (record, metadata) => prepareFileRecord(
    env, record.item.marker ? 'folder:' + record.item.path : deriveIndexId(record.item.key),
    record.item.key, metadata, { insertOnly: true }
  );
  await db.batch(records.map(record => insert(record, record.metadata)));
  const known = await indexedMembers(db, records.map(record => record.item));
  const conflicts = records.filter(record => !known.has(record.item.key));
  if (!conflicts.length) return;
  // Omit a conflicting dedupe index before touching sharing. An occupied slug keeps its current owner.
  const withoutChecksum = record => ({ ...record.metadata, contentSha: null, sha256: null });
  await db.batch(conflicts.map(record => insert(record, withoutChecksum(record))));
  const resolved = await indexedMembers(db, conflicts.map(record => record.item));
  const remaining = conflicts.filter(record => !resolved.has(record.item.key));
  if (!remaining.length) return;
  await db.batch(remaining.map(record => insert(record, { ...withoutChecksum(record), shareSlug: null })));
  const inserted = await indexedMembers(db, remaining.map(record => record.item));
  if (remaining.some(record => !inserted.has(record.item.key))) {
    throw new TreeJobError('存在两个不同记录使用相同文件标识，目录尚未回收。');
  }
}

async function applyPage(env, job, origin, index) {
  const kv = env.img_url;
  const entries = await readManifestPage(kv, pageKey(job.id, job.page));
  if (!Array.isArray(entries)) throw new TreeJobError('暂时无法读取目录操作清单，请稍后继续。');
  const count = job.phase === 'index' ? WORK_SIZE : job.phase === 'purge' ? 1 : KV_WRITE_BATCH;
  const batch = entries.slice(job.offset, job.offset + count);
  let telegramCleanup;
  if (job.phase === 'index') await importLegacy(env, index.db, batch);
  else if (job.phase === 'archive') {
    const processed = job.archivePage || [];
    for (const [offset, item] of batch.entries()) {
      const references = await archiveMember(env, job, item);
      if (!references) continue;
      processed.push({ offset: job.offset + offset, key: item.key, stamp: item.stamp, references });
      if (item.marker) {
        const suffixBytes = new TextEncoder().encode(item.path.slice(job.path.length)).byteLength;
        job.maxMarkerSuffix = Math.max(job.maxMarkerSuffix || 0, suffixBytes);
      }
    }
    job.archivePage = processed;
    if (job.offset + batch.length === entries.length) {
      await writeManifestPage(kv, ownershipKey(job.id, job.page), processed);
      job.archivedCount = (job.archivedCount || 0) + processed.length;
      delete job.archivePage;
    }
  } else {
    const members = await readManifestPage(kv, ownershipKey(job.id, job.page));
    if (!Array.isArray(members)) throw new TreeJobError('暂时无法确认目录成员，请稍后继续。');
    const owned = new Map(members.map(member => [member.offset, member]));
    for (const [offset, item] of batch.entries()) {
      const member = owned.get(job.offset + offset);
      if (!member) continue;
      if (job.phase === 'restore') await restoreMember(env, job, item);
      else telegramCleanup = await purgeMember(env, job, item, member.references, origin);
    }
  }
  job.offset += batch.length;
  if (job.offset < entries.length) return telegramCleanup;
  job.page += 1;
  job.offset = 0;
  if (job.page < job.pages) return telegramCleanup;

  if (job.phase === 'index') job.phase = 'commit-index';
  else if (job.phase === 'archive') {
    job.phase = job.archivedCount ? 'archived' : 'cleanup';
    if (job.phase === 'cleanup') {
      job.outcome = 'missing';
      job.page = 0;
    }
    invalidateFileList();
    await kv.delete('fstat:__index__');
  } else {
    job.outcome = job.phase;
    job.phase = 'cleanup';
    job.page = 0;
    invalidateFileList();
    await kv.delete('fstat:__index__');
  }
  return telegramCleanup;
}

async function putMember(kv, key, value, metadata) {
  if (new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= 1024) {
    await kv.put(key, value ?? '', { metadata });
    return;
  }
  let base = {};
  if (value) {
    try { base = JSON.parse(value); } catch { throw new TreeJobError('旧记录的元数据过大，无法安全写入回收状态。'); }
    if (!base || typeof base !== 'object' || Array.isArray(base)) {
      throw new TreeJobError('旧记录的元数据过大，无法安全写入回收状态。');
    }
  }
  const fields = ['fileName', 'TimeStamp', 'fileSize', 'fileType', 'folderPath', 'storageType', 'storage',
    'folderMarker', 'liked', 'trashedAt', 'trashTree', 'trashRestored'];
  const slim = Object.fromEntries(fields.filter(field => metadata[field] !== undefined).map(field => [field, metadata[field]]));
  const full = { ...base, ...metadata };
  delete full.trashedAt;
  delete full.trashTree;
  delete full.trashRestored;
  if (new TextEncoder().encode(JSON.stringify(slim)).byteLength > 1024) {
    throw new TreeJobError('文件名或目录路径过长，无法安全写入回收状态。');
  }
  await kv.put(key, JSON.stringify(full), { metadata: slim });
}

async function invalidateMember(env, origin, key) {
  await Promise.allSettled([invalidateFileLookup(env, key), purgeByteCache(origin, [key])]);
}

async function archiveMember(env, job, item) {
  const raw = await env.img_url.getWithMetadata(item.key);
  if (!snapshotMatches(item, raw)) return null;
  if (raw.metadata?.trashTree !== job.id) {
    if (raw.metadata?.trashedAt) return null;
    const { trashRestored, ...metadata } = raw.metadata || {};
    await putMember(env.img_url, item.key, raw.value, {
      ...metadata, ...(item.marker ? { folderMarker: true, folderPath: item.path } : {}),
      trashedAt: job.at, trashTree: job.id,
    });
  }
  if (item.marker) return [];
  await invalidateFileLookup(env, item.key);
  return storageReferences(item.key, hydrateKvRecord(raw).metadata);

}

async function prepareOwnership(kv, job) {
  const end = Math.min(job.pages, job.ownershipPage + WORK_SIZE);
  const pages = await Promise.all(Array.from({ length: end - job.ownershipPage }, (_, offset) =>
    readManifestPage(kv, ownershipKey(job.id, job.ownershipPage + offset))));
  if (pages.some(page => !Array.isArray(page))) throw new TreeJobError('暂时无法读取回收成员，请稍后继续。');
  const keys = new Map(job.ownedKeys || []);
  const objects = new Set(job.ownedObjects || []);
  for (const members of pages) {
    for (const { key, stamp, references } of members) {
      keys.set(key, stamp);
      if (job.phase === 'ownership-purge') for (const reference of references) objects.add(reference);
    }
  }
  job.ownedKeys = [...keys];
  if (job.phase === 'ownership-purge') job.ownedObjects = [...objects];
  job.ownershipPage = end;
  if (end === job.pages) {
    job.phase = job.phase === 'ownership-purge' ? 'check-purge' : 'check-restore';
    delete job.ownershipPage;
  }
}

async function findRestorePath(env, job) {
  const base = job.path.split('/').pop();
  const parent = job.path.split('/').slice(0, -1).join('/');
  const alternate = base + '（已恢复 ' + job.id.slice(5, 13) + '）';
  const compact = '已恢复 ' + job.id.slice(5, 13);
  const candidates = job.restoreCandidates || [...new Set([
    job.path, parent ? parent + '/' + alternate : alternate, alternate, compact,
  ])].filter(path => !(job.blockedDestinations || []).includes(path) &&
    new TextEncoder().encode('folder:' + path).byteLength + (job.maxMarkerSuffix || 0) <= 512);
  const page = await env.img_url.list({ limit: SCAN_LIMIT, cursor: job.cursor || undefined });
  const ownedKeys = new Map(job.ownedKeys || []);
  job.restoreCandidates = candidates.filter(path => !page.keys.some(key => {
    if (ownedKeys.has(key.name) && ownedKeys.get(key.name) === (key.metadata?.TimeStamp ?? null)) return false;
    const marker = isFolderMarker(key);
    if (!marker && !shouldIncludeKey(key)) return false;
    if (key.metadata?.trashTree === job.id) return false;
    const folder = location(key);
    if (inTree(folder, path)) return true;
    if (isFolderMarker(key)) return false;
    const full = folder ? folder + '/' + key.metadata.fileName : key.metadata.fileName;
    return inTree(path, full);
  }));
  if (!page.list_complete) {
    job.cursor = page.cursor;
    return;
  }
  if (!job.restoreCandidates.length) {
    job.phase = 'archived';
    job.cursor = null;
    delete job.restoreCandidates;
    delete job.ownedKeys;
    delete job.blockedDestinations;
    await checkpoint(env.img_url, job);
    throw new TreeJobError('恢复位置已有同名项目，可释放该位置后重试。');
  }
  job.destination = job.restoreCandidates[0];
  job.phase = 'reserve-restore';
  job.cursor = null;
  delete job.restoreCandidates;
  delete job.ownedKeys;
}

async function reserveRestoreDestination(kv, job) {
  const key = 'folder:' + job.destination;
  const raw = await kv.getWithMetadata(key);
  const metadata = raw.metadata || {};
  if (raw.value !== null && metadata.trashTree !== job.id && metadata.trashRestored !== job.id) {
    job.phase = 'archived';
    job.blockedDestinations = [...new Set([...(job.blockedDestinations || []), job.destination])];
    delete job.destination;
    await checkpoint(kv, job);
    throw new TreeJobError('恢复期间目标路径发生变化，请重新恢复以选择可用位置。');
  }
  if (metadata.trashRestored !== job.id) {
    const { trashTree, trashedAt, ...original } = metadata;
    await putMember(kv, key, raw.value, {
      ...original, folderMarker: true, folderPath: job.destination,
      TimeStamp: original.TimeStamp ?? job.at, trashRestored: job.id,
    });
  }
  delete job.blockedDestinations;
  job.phase = 'restore';
}

async function restoreMember(env, job, item) {
  const kv = env.img_url;
  const raw = await kv.getWithMetadata(item.key);
  const owned = raw?.metadata?.trashTree === job.id && raw.metadata.trashedAt === job.at;
  const folderPath = job.destination + item.path.slice(job.path.length);
  if (raw.metadata?.trashRestored === job.id && location({ name: item.key, metadata: raw.metadata }) === folderPath) return;
  if (item.marker) {
    const target = 'folder:' + folderPath;
    if (target !== item.key || !owned) {
      const current = target === item.key ? raw : await kv.getWithMetadata(target);
      if (current.value === null) {
        await kv.put(target, '', {
          metadata: { folderMarker: true, folderPath, TimeStamp: item.stamp ?? job.at, trashRestored: job.id },
        });
      } else if (current.metadata?.trashRestored !== job.id) {
        throw new TreeJobError('恢复目标被其他目录操作占用，请稍后继续。');
      }
      if (target !== item.key && owned) await kv.delete(item.key);
      return;
    }
  }
  if (!owned) throw new TreeJobError('暂时无法确认文件的回收状态，请稍后继续。');
  const { trashTree, trashedAt, ...metadata } = raw.metadata;
  await putMember(kv, item.key, raw.value, { ...metadata, folderPath, trashRestored: job.id });
  if (!item.marker) await invalidateFileLookup(env, item.key);
}

async function findSharedObjects(env, job) {
  const set = new Set(job.protectedObjects || []);
  const owned = new Set(job.ownedObjects || []);
  const storage = new Set([...owned].map(reference => reference.split(':', 1)[0]));
  const ownedKeys = new Map(job.ownedKeys || []);
  const note = (key, metadata) => {
    if (!metadata || metadata.trashTree === job.id ||
        (ownedKeys.has(key) && ownedKeys.get(key) === (metadata.TimeStamp ?? null))) return;
    for (const reference of storageReferences(key, metadata)) {
      if (owned.has(reference)) set.add(reference);
    }
  };
  if (job.inspect?.length) {
    const batch = job.inspect.splice(0, WORK_SIZE);
    const records = await Promise.all(batch.map(key => env.img_url.getWithMetadata(key)));
    records.forEach((raw, i) => note(batch[i], hydrateKvRecord(raw)?.metadata));
  } else if (!job.scanFinished) {
    const page = await env.img_url.list({ limit: SCAN_LIMIT, cursor: job.cursor || undefined });
    job.inspect = [];
    for (const { name, metadata } of page.keys) {
      if (!metadata || metadata.trashTree === job.id ||
          (ownedKeys.has(name) && ownedKeys.get(name) === (metadata.TimeStamp ?? null)) || !shouldIncludeKey({ name, metadata: { ...metadata, trashedAt: null } })) continue;
      note(name, metadata);
      const provider = inferStorageType(name, metadata);
      if ((metadata.chunked || metadata.telegramChunked) && storage.has(provider === 'kv' ? 'telegram' : provider)) {
        job.inspect.push(name);
      }
    }
    job.cursor = page.cursor || null;
    job.scanFinished = page.list_complete;
  }
  job.protectedObjects = [...set];
  if (job.scanFinished && !job.inspect?.length) {
    job.phase = 'purge';
    job.cursor = null;
    delete job.inspect;
    delete job.scanFinished;
    delete job.ownedKeys;
    delete job.ownedObjects;
  }
}

async function purgeMember(env, job, item, references, origin) {
  const kv = env.img_url;
  const raw = await kv.getWithMetadata(item.key);
  if (raw?.value === null || (raw.metadata?.trashTree === job.id && raw.metadata?.trashPurged)) {
    return raw?.metadata?.telegramCleanup;
  }
  if (raw?.metadata?.trashTree !== job.id || raw.metadata.trashedAt !== job.at) {
    if (item.marker) return;
    throw new TreeJobError('暂时无法确认文件的回收状态，请稍后继续。');
  }
  if (!item.marker) {
    const { metadata } = hydrateKvRecord(raw);
    const storage = inferStorageType(item.key, metadata);
    const completedMessages = new Set(job.telegramPending?.key === item.key ? job.telegramPending.completed : []);
    const telegramCleanup = await purgeTrashFile(env, storage, metadata, {
      key: item.key, protectedObjects: new Set(job.protectedObjects || []),
      verifiedObjects: new Set(references || []), completedMessages,
    });
    if (telegramCleanup?.incomplete || telegramCleanup?.unconfirmed) {
      job.telegramPending = { key: item.key, completed: [...completedMessages] };
      await checkpoint(kv, job);
      throw new TreeJobError('Telegram 仍有消息未确认清理，可从回收站继续。');
    }
    delete job.telegramPending;
    await cleanupShareSlugMapping(env, metadata, item.key, { strict: true });
    await deleteThumb(env, item.key, { strict: true });
    await Promise.all([deleteRecordIndex(env, item.key), kv.delete(DOWNLOAD_COUNT_PREFIX + item.key)]);
    await invalidateMember(env, origin, item.key);
    await kv.put(item.key, '', {
      ...(isTelegramStorage(storage) ? {} : { expirationTtl: COMPLETED_TTL }),
      metadata: {
        trashedAt: job.at, trashTree: job.id, trashPurged: true,
        ...(telegramCleanup ? { telegramCleanup } : {}),
      },
    });
    return telegramCleanup;
  } else {
    await kv.delete(item.key);
  }
}

async function reconcileIndexedMarkers(env, job, db) {
  const kv = env.img_url;
  const entries = await readManifestPage(kv, pageKey(job.id, job.page));
  if (!Array.isArray(entries)) throw new TreeJobError('暂时无法读取目录标记，请稍后继续。');
  const markers = entries.filter(item => item.marker);
  const batch = markers.slice(job.offset, job.offset + WORK_SIZE);
  if (batch.length) {
    const rows = await db.prepare(
      `SELECT archived.folder_path FROM files AS archived
        WHERE archived.trash_group = ? AND archived.is_folder = 1
          AND archived.folder_path IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM files AS current WHERE current.is_folder = 1
            AND current.trashed_at IS NULL AND current.folder_path = archived.folder_path)`
    ).bind(job.id, JSON.stringify(batch.map(item => item.path))).all();
    const owned = new Set((rows.results || []).map(row => row.folder_path));
    await Promise.all(batch.filter(item => owned.has(item.path)).map(async item => {
      const raw = await kv.getWithMetadata(item.key);
      if (snapshotMatches(item, raw) && !raw.metadata?.trashedAt) {
        // The exact old marker is now represented by the archived D1 row. Leaving
        // it in KV would let a future legacy scan recreate a deleted directory.
        await kv.delete(item.key);
      }
    }));
  }
  job.offset += batch.length;
  if (job.offset < markers.length) return;
  job.page += 1;
  job.offset = 0;
  if (job.page >= job.pages) {
    job.phase = 'cleanup';
    job.page = 0;
    invalidateFileList();
  }
}

async function removeManifestPage(kv, job) {
  const pages = Math.min(WORK_SIZE, job.pages - job.page);
  await Promise.all(Array.from({ length: pages }, (_, offset) => {
    const page = job.page + offset;
    const keys = [pageKey(job.id, page)];
    if (job.mode === 'kv') keys.push(ownershipKey(job.id, page));
    return Promise.all(keys.map(async key => {
      await kv.delete(key);
      manifestCache.delete(key);
    }));
  }));
  job.page += pages;
  if (job.page >= job.pages) {
    job.phase = 'done';
    delete job.protectedObjects;
    delete job.ownedObjects;
    delete job.ownedKeys;
  }
}

export function listedTreeJobs(kv, keys) {
  const states = new Map();
  for (const key of keys) {
    if (key.name.startsWith(JOB_PREFIX) && key.metadata?.id) states.set(key.metadata.id, key.metadata);
  }
  // A local checkpoint is fresher than an eventually consistent KV LIST response.
  for (const [id, cached] of recentJobs) {
    if (cached.kv !== kv || cached.until <= Date.now()) continue;
    const current = JSON.parse(cached.json);
    if (current.lastWrite >= (states.get(id)?.lastWrite || 0)) states.set(id, current);
  }
  return [...states.values()]
    .filter(job => job.phase !== 'done' && typeof job.path === 'string' && Number.isSafeInteger(job.at))
    .map(treeJobEntry);
}
