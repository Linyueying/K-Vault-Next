// @ts-check
import { browserFileQuery, listBrowserQuery, workspaceRows } from '../../utils/browser-category.js';
﻿import { d1FileToKey } from '../../utils/file-record.js';
import { isD1Enabled } from '../../utils/metadata-d1.js';
import { ensureSchema } from '../../utils/schema.js';
import {
  normalizeFolderPath,
  isFolderMarker,
  shouldIncludeKey,
  normalizeKey,
  listAllKeys,
  listFilesPage,
  nodesFromFolderMap,
  computeStats,
} from '../../utils/file-list.js';

function matchStorage(storageType, storageFilter) {
  if (!storageFilter) return true;
  if (storageFilter === 'kv' || storageFilter === 'telegram') return storageType === 'telegram';
  return storageType === storageFilter;
}

function compareByTimestampDesc(a, b) {
  const left = Number(a?.metadata?.TimeStamp || 0);
  const right = Number(b?.metadata?.TimeStamp || 0);
  return right - left;
}

function compareByFileSizeAsc(a, b) {
  const left = Number(a?.metadata?.fileSize || 0);
  const right = Number(b?.metadata?.fileSize || 0);
  if (left !== right) return left - right;
  const leftTs = Number(a?.metadata?.TimeStamp || 0);
  const rightTs = Number(b?.metadata?.TimeStamp || 0);
  return rightTs - leftTs;
}

function collectFolderPaths(files, folderMarkers = []) {
  const paths = new Set();

  for (const marker of folderMarkers) {
    const metadataPath = normalizeFolderPath(marker?.metadata?.folderPath || marker?.metadata?.path || '');
    const keyPath = String(marker?.name || '').startsWith('folder:')
      ? normalizeFolderPath(String(marker.name).slice('folder:'.length))
      : '';
    const path = metadataPath || keyPath;
    if (path) {
      paths.add(path);
      includeParentPaths(path, paths);
    }
  }

  for (const file of files) {
    const path = normalizeFolderPath(file?.metadata?.folderPath || '');
    if (!path) continue;
    paths.add(path);
    includeParentPaths(path, paths);
  }

  return paths;
}

/**
 * @param {string} pathValue
 * @param {Set<string>} targetSet
 */
function includeParentPaths(pathValue, targetSet) {
  const parts = normalizeFolderPath(pathValue).split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i += 1) {
    targetSet.add(parts.slice(0, i).join('/'));
  }
}

function buildFolderNodes(files, folderMarkers = []) {
  const fileCountByFolder = new Map();
  for (const file of files) {
    const folderPath = normalizeFolderPath(file?.metadata?.folderPath || '');
    if (!folderPath) continue;
    fileCountByFolder.set(folderPath, (fileCountByFolder.get(folderPath) || 0) + 1);
  }

  const folderPaths = [...collectFolderPaths(files, folderMarkers)].sort((a, b) => {
    const depthA = a.split('/').length;
    const depthB = b.split('/').length;
    if (depthA !== depthB) return depthA - depthB;
    return a.localeCompare(b, 'en', { sensitivity: 'base' });
  });

  return folderPaths.map((pathValue) => {
    const parts = pathValue.split('/');
    const name = parts[parts.length - 1] || pathValue;
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    return {
      path: pathValue,
      name,
      parentPath,
      depth: parts.length,
      fileCount: fileCountByFolder.get(pathValue) || 0,
    };
  });
}

// 文件管理页在本地筛选和切换视图。D1 按主键分段读取，KV 只扫描一次元数据。
async function browseFiles(env, after) {
  if (isD1Enabled(env)) {
    try {
      const schema = await ensureSchema(env);
      if (!schema.ok) throw new Error('文件索引不可用');
      const rows = (await env.DB.prepare(
        `SELECT * FROM files
          WHERE id > ? AND trashed_at IS NULL AND is_folder = 0 AND file_name != ''
          ORDER BY id LIMIT 201`
      ).bind(after).all()).results || [];
      return jsonResponse({
        keys: rows.slice(0, 200).map(row => normalizeKey(d1FileToKey(row))),
        after: rows.length > 200 ? rows[199].id : null,
      });
    } catch (error) {
      return jsonResponse({ error: '文件索引暂时不可用，请重新加载。', code: 'D1_UNAVAILABLE' }, 503);
    }
  }
  const keys = (await listAllKeys(env)).filter(shouldIncludeKey).map(normalizeKey);
  return jsonResponse({ keys, after: null });
}

// Mobile Home only needs the three newest names, never the count, offsets
// or provider details. Keep the ordinary list's timestamp order and matcher.
/** @param {any} env @returns {Promise<Response>} */
async function recentFiles(env) {
  try {
    if (!(await ensureSchema(env)).ok) throw Error();
    const page = await env.DB.prepare(
      `SELECT id, kv_key, file_name, folder_path, uploaded_at, storage_extra FROM files
       WHERE trashed_at IS NULL AND is_folder = 0 AND file_name != ''
       ORDER BY uploaded_at DESC LIMIT 3`
    ).all();
    const keys = workspaceRows(page,3).map(row => {
      const {name,metadata} = normalizeKey(d1FileToKey(row));
      const {fileName,folderPath,TimeStamp,mimeType,trashedAt} = metadata;
      return {name,metadata:{fileName,folderPath,TimeStamp,mimeType,trashedAt}};
    });
    return jsonResponse({keys});
  } catch {
    return jsonResponse({error:'文件索引暂时不可用，请重新加载。', code:'D1_UNAVAILABLE'},503);
  }
}

export async function onRequest(context) {
  try {
    return await readList(context);
  } catch (error) {
    // A partial compatibility scan must not publish a successful list or
    // stats. Keep D1 authority errors and unrelated error paths unchanged.
    if (error?.code === 'KV_LIST_INCOMPLETE') {
      return jsonResponse({ error: '文件列表扫描尚未完成，请重试。' }, 503);
    }
    throw error;
  }
}

async function readList(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  // The root admits ordinary HTTP only with the confirmed bound database.
  // Pin the selection to that binding, rather than rereading a mutable marker.
  // No-DB direct fixtures/legacy tools retain their old compatibility view.
  const requireD1 = isD1Enabled(env);

  if (!env.img_url) {
    return new Response(JSON.stringify({ error: 'KV binding img_url is not configured.' }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      },
    });
  }

  const projection = request.headers.get('X-KVault-List');
  if (requireD1 && projection === 'recent' && url.search === '?limit=3') return recentFiles(env);
  if (url.searchParams.get('view') === 'browser') {
    const after = url.searchParams.get('after') || '';
    const query = browserFileQuery(url.searchParams);
    if (!query && (url.searchParams.has('favorite')||url.searchParams.has('storage'))) return Response.json({error:'查询范围或筛选参数无效。'},{status:400,headers:{'Cache-Control':'no-store'}});
    return query ? listBrowserQuery(env, query, after, request.headers.get('X-KVault-Skip-Empty') === '1',
      {requireD1,workspace:projection==='workspace'}) : browseFiles(env, after);
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = parseInt(rawLimit || '100', 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 100;
  if (limit > 1000) limit = 1000;

  const offset = Math.max(0, parseInt(url.searchParams.get('cursor') || '0', 10) || 0);
  const prefix = url.searchParams.get('prefix') || '';
  const storageFilter = String(url.searchParams.get('storage') || '').toLowerCase();

  // 修复：区分"没传 folderPath"和"传了空的 folderPath（=根目录）"
  const rawFolderPath = url.searchParams.get('folderPath');
  const rawFolderAlias = url.searchParams.get('folder');
  const hasFolderFilter = rawFolderPath !== null || rawFolderAlias !== null;
  const folderFilter = hasFolderFilter
    ? normalizeFolderPath(rawFolderPath !== null ? rawFolderPath : (rawFolderAlias || ''))
    : '';

  const sort = String(url.searchParams.get('sort') || '').toLowerCase();
  const includeStats = ['1', 'true', 'yes'].includes(
    String(url.searchParams.get('includeStats') || url.searchParams.get('stats') || '').toLowerCase()
  );
  const includeFolders = ['1', 'true', 'yes'].includes(
    String(url.searchParams.get('includeFolders') || '').toLowerCase()
  );

  const scope = { storage: storageFilter || undefined, folderPath: hasFolderFilter ? folderFilter : undefined, prefix };
  const allKeys = await listFilesPage(env, { ...scope, limit, offset, sort, requireD1 }).catch(error => {
    if (prefix || requireD1) return null;
    throw error;
  });
  if (!allKeys || (requireD1 && allKeys.source !== 'd1')) return jsonResponse({ error: '文件索引暂时不可用，请重新加载。', code: 'D1_UNAVAILABLE' }, 503);
  const isD1Source = allKeys.source === 'd1';

  if (isD1Source) {
    // D1 路径：分页已在 SQL 完成，此处只补齐 stats / folders
    if (!includeStats && !includeFolders) {
      return jsonResponse({
        keys: allKeys.keys,
        pageCount: allKeys.keys.length,
        cursor: allKeys.cursor,
        list_complete: allKeys.list_complete,
        total: allKeys.total,
        source: 'd1',
      });
    }

    // ======================================================================
    // stats / folders 全部下推给 SQL
    //
    // 旧实现是 listAllRecords() 把**全部行**取回内存再算。而 listAllRecords
    // 按 200 一批 OFFSET 翻页、且每批都重跑一次 COUNT(*)，扫描量是 O(N²)
    // ——1 万个文件就要约 75 万 rows read，一次列表请求就能烧掉免费额度的 15%。
    //
    // 现在：
    //   · stats   → aggregateFileStats()，一条条件聚合 SQL 一次扫描算完
    //   · folders → folderFileCounts()，本就是 GROUP BY
    // 两者合计 rows read 为 O(N)，且不传输任何行数据。
    // ======================================================================
    const payload = {
      keys: allKeys.keys,
      pageCount: allKeys.keys.length,
      cursor: allKeys.cursor,
      list_complete: allKeys.list_complete,
      total: allKeys.total,
      source: 'd1',
    };

    // 仅在聚合不可用时批量读 D1。目录树需要全盘路径，统计则必须与分页范围相同。
    let unscopedFiles = null;
    /** @param {string} [folderPath] */
    const loadFallbackFiles = async (folderPath) => {
      if (folderPath === undefined && unscopedFiles) return unscopedFiles;
      const { listAllRecords } = await import('../../utils/file-record.js');
      const full = await listAllRecords(env, { storage: scope.storage, folderPath, sort, requireD1 }).catch(error => {
        if (requireD1) return null;
        throw error;
      });
      if (!full || full.disabled) return null;
      const files = full.files.map(normalizeKey);
      if (folderPath === undefined) unscopedFiles = files;
      return files;
    };

    if (includeStats) {
      const { aggregateFileStats } = await import('../../utils/metadata-d1.js');
      const agg = prefix
        ? await aggregateFileStats(env, scope).catch(() => ({ disabled: true, stats: null }))
        : await aggregateFileStats(env, scope);
      if (agg.disabled) {
        if (prefix) return jsonResponse({ error: '文件统计暂时不可用，请重试。' }, 503);
        const files = await loadFallbackFiles(scope.folderPath);
        if (!files) return jsonResponse({ error: '文件统计暂时不可用，请重试。' }, 503);
        payload.stats = computeStats(files);
      } else {
        payload.stats = agg.stats;
      }
    }

    if (includeFolders) {
      const { listFolderStats, listMarkers } = await import('../../utils/file-record.js');
      const folderOptions = { storage: scope.storage, prefix, requireConfirmed: requireD1 && !prefix, includeConfirmedMarkers: requireD1 && !prefix };
      const folderStats = prefix || requireD1
        ? await listFolderStats(env, folderOptions).catch(() => ({ disabled: true, folders: {}, error: 'Folder counts unavailable' }))
        : await listFolderStats(env, folderOptions);
      if (requireD1 && (folderStats.disabled || folderStats.error !== undefined)) {
        return jsonResponse({ error: '目录统计暂时不可用，请重试。' }, 503);
      }
      if (prefix) {
        // Matching explicit markers and their ancestors already belong to this
        // prefix-scoped map. Do not append the unfiltered marker list.
        if (folderStats.disabled || folderStats.error !== undefined) {
          return jsonResponse({ error: '目录统计暂时不可用，请重试。' }, 503);
        }
        payload.folders = nodesFromFolderMap(folderStats.folders);
      } else if (requireD1) {
        if (!('confirmedMarkers' in folderStats) || !Array.isArray(folderStats.confirmedMarkers)) {
          return jsonResponse({ error: '目录统计暂时不可用，请重试。' }, 503);
        }
        payload.folders = nodesFromFolderMap(folderStats.folders, folderStats.confirmedMarkers);
      } else if (!folderStats.disabled) {
        const markers = await listMarkers(env, { requireConfirmed: requireD1 }).catch(error => {
          if (!requireD1) throw error;
          return { folders: [], disabled: true, error: 'Folder markers unavailable' };
        });
        if (requireD1 && (markers.disabled || markers.error !== undefined)) {
          return jsonResponse({ error: '目录统计暂时不可用，请重试。' }, 503);
        }
        payload.folders = nodesFromFolderMap(folderStats.folders, markers.folders || []);
      } else {
        const files = await loadFallbackFiles();
        if (requireD1 && !files) return jsonResponse({ error: '目录统计暂时不可用，请重试。' }, 503);
        payload.folders = buildFolderNodes(files ?? allKeys.keys, []);
      }
    }

    return jsonResponse(payload);
  }

  // ==========================================================================
  // KV 兜底路径（原有逻辑，保持不变）
  // ==========================================================================
  const kvKeys = await listAllKeys(env, prefix);
  const folderMarkers = kvKeys.filter(key => isFolderMarker(key) && !key.metadata?.trashedAt);

  const normalizedFiles = kvKeys
    .filter(shouldIncludeKey)
    .map(normalizeKey)
    .filter((item) => matchStorage(item.metadata?.storageType, storageFilter));

  const sorter = (sort === 'sizeasc' || sort === 'smallfirst')
    ? compareByFileSizeAsc
    : compareByTimestampDesc;

  // 修复：folderPath 为空字符串时 → 只返回根目录文件（folderPath 也是空）
  const filtered = normalizedFiles
    .filter((item) => {
      if (!hasFolderFilter) return true;
      const itemFolder = normalizeFolderPath(item.metadata?.folderPath || '');
      return itemFolder === folderFilter;
    })
    .sort(sorter);

  const page = filtered.slice(offset, offset + limit);
  const nextOffset = offset + limit < filtered.length ? offset + limit : null;

  const payload = {
    keys: page,
    pageCount: page.length,
    cursor: nextOffset == null ? null : String(nextOffset),
    list_complete: nextOffset == null,
    source: 'kv',
  };

  if (includeStats) {
    payload.stats = computeStats(filtered);
  }

  if (includeFolders) {
    payload.folders = buildFolderNodes(normalizedFiles, folderMarkers);
  }

  return jsonResponse(payload);
}

/** 统一的 JSON 响应（no-store，后台数据不得被 CDN 缓存）。 */
/** @param {unknown} payload @param {number} [status] */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    },
  });
}
