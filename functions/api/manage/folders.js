// @ts-check
﻿import { isD1Required } from '../../utils/d1-authority.js';
import {
  listFolderStats,
  listMarkers,
  ensureFolderMarker,
  moveFolder,
  putKvFileMetadata,
} from '../../utils/file-record.js';
// nodesFromFolderMap 已下沉到 file-list.js：/api/manage/list 把 folders
// 下推给 SQL 之后也要用同一份转换，两处必须产出完全一致的目录树。
import { invalidateFileList, listAllKeys as listSharedKeys, nodesFromFolderMap } from '../../utils/file-list.js';
import { clearFolderTreeConfirmed } from '../../utils/metadata-d1.js';
import { moveFolderTreeToAbsentTarget } from '../../utils/folder-move-confirmed.js';

/** D1 是否可用（绑定名 DB）。 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

const STORAGE_PREFIXES = ['img:', 'vid:', 'aud:', 'doc:', 'r2:', 's3:', 'discord:', 'hf:', 'webdav:', 'github:', ''];
// idxt: 记录索引、dlc: 下载计数、fstat: 文件夹统计 —— 均为内部辅助键，不参与文件/文件夹判定。
const INVALID_PREFIXES = ['session:', 'chunk:', 'upload:', 'temp:', 'idxt:', 'dlc:', 'fstat:'];

function normalizeFolderPath(value = '') {
  const raw = String(value || '').replace(/\\/g, '/').trim();
  const output = [];
  for (const part of raw.split('/')) {
    const piece = part.trim();
    if (!piece || piece === '.') continue;
    if (piece === '..') {
      output.pop();
      continue;
    }
    output.push(piece);
  }
  return output.join('/');
}

function inferStorageType(name, metadata = {}) {
  const explicit = metadata.storageType || metadata.storage;
  if (explicit) return String(explicit).toLowerCase();
  const keyName = String(name || '');
  if (keyName.startsWith('r2:')) return 'r2';
  if (keyName.startsWith('s3:')) return 's3';
  if (keyName.startsWith('discord:')) return 'discord';
  if (keyName.startsWith('hf:')) return 'huggingface';
  if (keyName.startsWith('webdav:')) return 'webdav';
  if (keyName.startsWith('github:')) return 'github';
  return 'telegram';
}

function matchStorage(storageType, storageFilter) {
  if (!storageFilter) return true;
  if (storageFilter === 'kv' || storageFilter === 'telegram') return storageType === 'telegram';
  return storageType === storageFilter;
}

function isFolderMarker(key) {
  if (!key?.name) return false;
  if (String(key.name).startsWith('folder:')) return true;
  return key.metadata?.folderMarker === true;
}

function shouldIncludeFileRecord(key) {
  if (!key?.name) return false;
  if (INVALID_PREFIXES.some((prefix) => key.name.startsWith(prefix))) return false;
  if (isFolderMarker(key)) return false;
  const metadata = key.metadata || {};
  return !metadata.trashedAt && Boolean(metadata.fileName) && metadata.TimeStamp !== undefined && metadata.TimeStamp !== null;
}

/**
 * @param {string} pathValue
 * @param {Set<string>} set
 */
function includeParentPaths(pathValue, set) {
  const parts = normalizeFolderPath(pathValue).split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i += 1) {
    set.add(parts.slice(0, i).join('/'));
  }
}

function buildFolderNodes(fileRecords, folderMarkers) {
  const folderPaths = new Set();
  const fileCountByFolder = new Map();

  for (const record of fileRecords) {
    const folderPath = normalizeFolderPath(record?.metadata?.folderPath || '');
    if (!folderPath) continue;
    folderPaths.add(folderPath);
    includeParentPaths(folderPath, folderPaths);
    fileCountByFolder.set(folderPath, (fileCountByFolder.get(folderPath) || 0) + 1);
  }

  for (const marker of folderMarkers) {
    const markerPath = normalizeFolderPath(
      marker?.metadata?.folderPath
      || (String(marker?.name || '').startsWith('folder:') ? String(marker.name).slice('folder:'.length) : '')
      || ''
    );
    if (!markerPath) continue;
    folderPaths.add(markerPath);
    includeParentPaths(markerPath, folderPaths);
  }

  return [...folderPaths]
    .sort((a, b) => {
      const depthA = a.split('/').length;
      const depthB = b.split('/').length;
      if (depthA !== depthB) return depthA - depthB;
      return a.localeCompare(b, 'en', { sensitivity: 'base' });
    })
    .map((pathValue) => {
      const parts = pathValue.split('/');
      return {
        path: pathValue,
        name: parts[parts.length - 1] || pathValue,
        parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
        depth: parts.length,
        fileCount: fileCountByFolder.get(pathValue) || 0,
      };
    });
}

/**
 * 列出 KV 中全部 key（全量扫描）。
 * 仅在 fstat: 索引缺失/失效时作为回落路径使用。
 */
async function listAllKeys(env) {
  const all = [];
  let cursor = undefined;
  let guard = 0;
  do {
    const page = await env.img_url.list({ limit: 1000, cursor });
    all.push(...(page.keys || []));
    cursor = page.list_complete ? undefined : page.cursor;
    guard += 1;
  } while (cursor && guard < 10000);
  return all;
}

/**
 * 从全量 key 中解析出"文件夹统计快照"。
 *
 * 快照结构（存入 fstat:__index__ 的 metadata）：
 *   { version, updatedAt, folders: { "<path>": { count, marker } } }
 *
 * 说明：只记录每个 folderPath 的文件数量与是否存在显式 folder: 标记，
 * 足以驱动 buildFolderNodes 的全部输出字段（path/name/parentPath/depth/fileCount）。
 */
function buildFolderSnapshot(allKeys) {
  const folders = {};

  const touch = (pathValue) => {
    const normalized = normalizeFolderPath(pathValue);
    if (!normalized) return null;
    if (!folders[normalized]) folders[normalized] = { count: 0, marker: false };
    return folders[normalized];
  };

  // 自身 + 所有父路径都要入表（父路径 fileCount 为 0，但需作为节点出现）
  const includeAll = (pathValue) => {
    const normalized = normalizeFolderPath(pathValue);
    if (!normalized) return;
    const parts = normalized.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i += 1) {
      touch(parts.slice(0, i).join('/'));
    }
  };

  for (const item of allKeys) {
    if (isFolderMarker(item) && !item.metadata?.trashedAt) {
      const markerPath = normalizeFolderPath(
        item.metadata?.folderPath
        || (String(item.name || '').startsWith('folder:') ? String(item.name).slice('folder:'.length) : '')
        || ''
      );
      if (!markerPath) continue;
      includeAll(markerPath);
      const entry = touch(markerPath);
      if (entry) entry.marker = true;
      continue;
    }

    if (!shouldIncludeFileRecord(item)) continue;
    const folderPath = normalizeFolderPath(item.metadata?.folderPath || '');
    if (!folderPath) continue;
    includeAll(folderPath);
    const entry = touch(folderPath);
    if (entry) entry.count += 1;
  }

  return { version: 1, updatedAt: Date.now(), folders };
}

const FSTAT_KEY = 'fstat:__index__';

/**
 * 分批并发执行异步任务，避免一次性打爆 KV 的并发/写入速率限制。
 *
 * 背景：目录删除需要逐个改写目录内所有文件的 metadata（把 folderPath 清空）。
 * 早期实现是 `for (const item of list) await put(...)` 的串行写法 —— 每个文件
 * 都是一次完整的 KV 网络往返，文件多时耗时线性增长（线上数百个文件可达数秒）。
 * 改为分批并发后，同样是 N 次写，但并行发起，整体耗时降到 ≈ (N/批次) 个往返。
 *
 * 每批用 allSettled：单个失败不影响其余，最后统计成功数即可。
 *
 * @param {Array} items 待处理项
 * @param {(item:any)=>Promise<any>} worker 单项处理函数
 * @param {number} [size] 每批并发数
 * @returns {Promise<number>} 成功（fulfilled）的数量
 */
async function runBatched(items, worker, size = 16) {
  let ok = 0;
  for (let i = 0; i < items.length; i += size) {
    const results = await Promise.allSettled(items.slice(i, i + size).map(worker));
    ok += results.filter((r) => r.status === 'fulfilled').length;
  }
  return ok;
}

/**
 * 读取文件夹统计快照。
 * @returns {Promise<{version:number, folders:object}|null>}
 */
async function readFolderSnapshot(env) {
  try {
    const record = await env.img_url.getWithMetadata(FSTAT_KEY, { type: 'json' });
    const snapshot = record?.metadata;
    if (snapshot && snapshot.version === 1 && snapshot.folders && typeof snapshot.folders === 'object') {
      return snapshot;
    }
  } catch (error) {
    console.warn('Failed to read folder snapshot:', error?.message || error);
  }
  return null;
}

/**
 * 写入文件夹统计快照。失败不影响主流程（下次仍走全表扫描）。
 *
 * ⚠️ 快照是**纯 KV 缓存**：它没有 D1 对应物，读侧 readFolderSnapshot 也只读
 * KV。因此这里的写入**不受回滚模式开关约束** —— 关掉它只会让快照永远
 * 写不进去、每次都退回全量扫描，白白多烧 D1 的 rows read 而没有收益。
 * 回滚模式管的是「文件元数据是否需要 KV 冗余」，不是「所有 KV 写都停」。
 */
async function writeFolderSnapshot(env, snapshot) {
  if (!env?.img_url?.put) return;
  try {
    await env.img_url.put(FSTAT_KEY, '', { metadata: snapshot });
  } catch (error) {
    console.warn('Failed to write folder snapshot:', error?.message || error);
  }
}

/**
 * 失效文件夹快照。任何会改变文件夹结构的写操作后调用，使下次读取重建。
 */
async function invalidateFolderSnapshot(env) {
  invalidateFileList();
  try {
    await env.img_url.delete(FSTAT_KEY);
  } catch (error) {
    console.warn('Failed to invalidate folder snapshot:', error?.message || error);
  }
}

/**
 * 把快照还原成 buildFolderNodes 需要的输入形态，保证输出字段完全一致。
 */
function snapshotToNodes(snapshot, storageFilter) {
  // storageFilter 依赖每个文件的 storageType，快照未记录该维度；
  // 传入过滤条件时退回全量扫描，保证筛选结果正确。
  if (storageFilter) return null;

  const folders = snapshot.folders || {};
  const paths = Object.keys(folders).sort((a, b) => {
    const depthA = a.split('/').length;
    const depthB = b.split('/').length;
    if (depthA !== depthB) return depthA - depthB;
    return a.localeCompare(b, 'en', { sensitivity: 'base' });
  });

  return paths.map((pathValue) => {
    const parts = pathValue.split('/');
    return {
      path: pathValue,
      name: parts[parts.length - 1] || pathValue,
      parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
      depth: parts.length,
      fileCount: folders[pathValue]?.count || 0,
    };
  });
}

function folderStartsWith(pathValue, parentPath) {
  const normalizedPath = normalizeFolderPath(pathValue);
  const normalizedParent = normalizeFolderPath(parentPath);
  if (!normalizedParent) return false;
  return normalizedPath === normalizedParent || normalizedPath.startsWith(`${normalizedParent}/`);
}

function folderIndexUnavailable() {
  return json({ success: false, error: '目录索引暂不可用，请稍后重试。' }, 503);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const storageFilter = String(url.searchParams.get('storage') || '').toLowerCase();
  // fresh=1：跳过 fstat: 快照直扫全表。用于「写操作成功后的静默校正」——
  // KV 是最终一致且边缘有读缓存（最长 60s），刚失效的快照键仍可能被读到旧值，
  // 把已删除的目录刷回界面。绕开快照虽不能 100% 消除跨 POP 延迟，
  // 但避开了「快照键缓存」这个最大的旧值来源；
  // 且 fresh 模式不把扫描结果写回快照，避免把传播中的旧状态固化下来。
  const fresh = url.searchParams.get('fresh') === '1';

  if (!env.img_url) {
    return json({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const baseResponse = (folders) => {
    const response = json({ success: true, folders });
    response.headers.set('Cache-Control', 'no-store, max-age=0');
    return response;
  };

  // ==========================================================================
  // 路径 A：D1 —— SQL GROUP BY 直接算目录树，无需全表扫描，也无需 fstat: 快照
  //
  // KV 版之所以要维护 fstat:__index__ 快照，是因为每次列举都是全量 list()
  // 扫描（计费 + 延迟随文件数线性增长）。D1 用一条 GROUP BY 就能算出每个目录
  // 的文件数，快照这层缓存自然消失 —— 连带 fresh=1 那个"绕开快照缓存"
  // 的参数也失去意义（SQL 查询无边缘缓存，天然强一致）。
  //
  // storage 筛选同样下推给 SQL：files 表有 storage 列与 idx_files_storage
  // 索引，一条 WHERE 即可，无需为了筛选退回路径 B 全量扫 KV。
  // （早先这里带 `&& !storageFilter`，是因为 KV 快照没记 storage 维度；
  //   D1 不受该限制，保留该条件只会让筛选请求白白退化成全量扫描。）
  // ==========================================================================
  // Ordinary HTTP already passed the root identity gate; the bound D1 is
  // the source for this GET even if a concurrent admission invalidates the
  // compatibility marker cache. Only historical direct tools can read fstat.
  const required = isD1Enabled(env) || await isD1Required(env);
  const unavailable = () => {
    const response = folderIndexUnavailable();
    response.headers.set('Cache-Control', 'no-store, max-age=0');
    return response;
  };
  const workspace = required && !storageFilter && request.headers.get('X-KVault-List') === 'workspace';
  const d1Stats = await listFolderStats(env, {
    storage: storageFilter, requireConfirmed: required, includeConfirmedMarkers: required, batchMarkers: workspace,
  }).catch(error => {
    if (!required) throw error;
    return { folders: {}, disabled: true, error: 'Folder counts unavailable' };
  });
  if (required && (d1Stats.disabled || d1Stats.error !== undefined)) return unavailable();
  if (!d1Stats.disabled && !d1Stats.error) {
    if (required) {
      if (!('confirmedMarkers' in d1Stats) || !Array.isArray(d1Stats.confirmedMarkers)) return unavailable();
      // Unfiltered counts already include the confirmed empty markers and
      // their parents. Files groups/sorts siblings locally and derives labels.
      if (workspace) {
        return baseResponse(Object.entries(d1Stats.folders).map(([path,entry])=>({path,fileCount:entry.count})));
      }
      return baseResponse(nodesFromFolderMap(d1Stats.folders, d1Stats.confirmedMarkers));
    }
    const markers = await listMarkers(env, { requireConfirmed: required }).catch(error => {
      if (!required) throw error;
      return { folders: [], disabled: true, error: 'Folder markers unavailable' };
    });
    if (required && (markers.disabled || markers.error !== undefined)) return unavailable();
    const nodes = nodesFromFolderMap(d1Stats.folders, markers.folders || []);
    return baseResponse(nodes);
  }

  // ==========================================================================
  // 路径 B：KV 兜底（原有逻辑）
  //
  // ⚠️ 仅在 D1 未绑定时才会走到这里。D1 可用时上面已 return。
  //
  // 保留 fstat: 快照这层缓存是**降级态专用**的取舍：D1 不可用时，每次列举
  // 都是全量 KV list()，快照能把「N 次 list」压成「1 次 get」。D1 一旦绑回，
  // 下面的写侧就不会再触发 —— 这正是它曾经是「死键」的原因。
  // ==========================================================================
  // 快路径：读 fstat: 快照（1 次读），直接给出文件夹树，不再全表扫描。
  // 带 storage 过滤时快照不含该维度，退回全量扫描以保证筛选正确。
  if (!storageFilter && !fresh) {
    const snapshot = await readFolderSnapshot(env);
    if (snapshot) {
      const nodes = snapshotToNodes(snapshot, storageFilter);
      if (nodes) return baseResponse(nodes);
    }
  }

  // 回落：全量扫描。是否需要顺带重建快照见下方 rebuildSnapshot 的判定。
  const allKeys = await listSharedKeys(env);
  const fileRecords = allKeys
    .filter(shouldIncludeFileRecord)
    .map((item) => ({
      ...item,
      metadata: {
        ...(item.metadata || {}),
        storageType: inferStorageType(item.name, item.metadata || {}),
        folderPath: normalizeFolderPath(item.metadata?.folderPath || ''),
      },
    }))
    .filter((item) => matchStorage(item.metadata?.storageType, storageFilter));

  const folderMarkers = allKeys
    .filter(item => isFolderMarker(item) && !item.metadata?.trashedAt)
    .filter((item) => matchStorage(inferStorageType(item.name, item.metadata || {}), storageFilter));

  // 重建条件：无筛选（快照不含 storage 维度，写回会丢语义）
  //          且 `!fresh`（写回会把传播中的旧状态固化成快照，见函数顶部说明）
  //
  // 注意 `fresh` 是**双重排除**，两个方向都不能漏：
  //   · 读侧：`fresh=1` 跳过读快照 —— 不许拿可能过期的缓存充当"确切证据"
  //   · 写侧：`fresh=1` 也跳过**写**快照 —— 但这个方向极易漏掉。
  //     若只跳过读、仍照写，`fresh=1` 的语义就自相矛盾了：一边说"我不信任
  //     快照"，一边把手上这份扫描结果固化成新快照。而 `fresh=1` 恰恰是
  //     **写操作后的校正读**，此刻 KV 正处于传播中（边缘缓存最长 60s），
  //     写回等于把旧状态盖上"新鲜"的戳，让错误状态活得更久。
  const rebuildSnapshot = !storageFilter && !fresh;
  if (rebuildSnapshot) {
    await writeFolderSnapshot(env, buildFolderSnapshot(allKeys));
  }

  return baseResponse(buildFolderNodes(fileRecords, folderMarkers));
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.img_url) {
    return json({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const body = await request.json().catch(() => ({}));
  const path = normalizeFolderPath(body.path || body.folderPath || '');
  if (!path) {
    return json({ success: false, error: 'path is required.' }, 400);
  }

  // D1 优先；未绑定时回落 KV（并失效快照）
  const d1 = await ensureFolderMarker(env, path);
  if (d1.disabled) {
    if (await isD1Required(env)) return folderIndexUnavailable();
    await env.img_url.put(`folder:${path}`, '', {
      metadata: {
        folderMarker: true,
        folderPath: path,
        TimeStamp: Date.now(),
      },
    });
    await invalidateFolderSnapshot(env);
  } else if (!d1.ok) {
    // D1 已绑定但写入未获确认，不回落 KV，也不报创建成功。
    return folderIndexUnavailable();
  }

  return json({ success: true, path });
}

export async function onRequestPut(context) {
  const { request, env } = context;
  if (!env.img_url) {
    return json({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const body = await request.json().catch(() => ({}));
  const requireAbsentTarget = body?.requireAbsentTarget === true;
  // Native callers nest exact paths so an older service cannot ignore the
  // absence flag and silently merge them using its unguarded PUT.
  const input = requireAbsentTarget && Object.hasOwn(body, 'exactFolder') ? body.exactFolder : body;
  const rawSource = input?.sourcePath || input?.path || '';
  const rawTarget = input?.targetPath || input?.newPath || '';
  const sourcePath = normalizeFolderPath(rawSource);
  const targetPath = normalizeFolderPath(rawTarget);

  if (!sourcePath || !targetPath || (requireAbsentTarget && (rawSource !== sourcePath || rawTarget !== targetPath))) {
    return json({ success: false, error: 'sourcePath and targetPath are required.' }, 400);
  }
  if (sourcePath === targetPath) {
    return json({ success: false, error: 'sourcePath and targetPath cannot be the same.' }, 400);
  }
  if (folderStartsWith(targetPath, sourcePath)) {
    return json({ success: false, error: 'targetPath cannot be inside sourcePath.' }, 400);
  }

  if (requireAbsentTarget) {
    const result = await moveFolderTreeToAbsentTarget(env, sourcePath, targetPath);
    // An unconfirmed transaction might already have committed; invalidate
    // the display cache without trying the older unguarded move again.
    if (result.status === 200 || result.status === 503) invalidateFileList();
    const response = result.status === 200
      ? json({success:true, sourcePath, targetPath, updatedFiles:result.updatedFiles,
          updatedMarkers:result.updatedMarkers, source:'d1', requireAbsentTarget:true})
      : json({success:false, error:result.error, ...(result.status === 409 ? {code:'FOLDER_TARGET_EXISTS'} : {}),
          ...(result.status === 503 ? {code:'FOLDER_MOVE_UNCONFIRMED'} : {})}, result.status);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  // ==========================================================================
  // 路径 A：D1 —— 两条 UPDATE 完成整棵目录树的改写
  //   · 原先 KV 版要遍历目录内每个文件逐个 put（N 次网络往返，数百文件可达数秒）
  //   · 这里 UPDATE 的 WHERE 用 folder_path = ? OR LIKE 'path/%' 一次命中全部子孙，
  //     开销与目录大小无关
  // ==========================================================================
  const moved = await moveFolder(env, sourcePath, targetPath);
  if (moved.disabled && await isD1Required(env)) return folderIndexUnavailable();
  if (!moved.disabled) {
    if (moved.error) return json({ success: false, error: '目录无法移动，请确认目标目录是否有同名项。' }, 409);
    if (!moved.updatedFiles && !moved.updatedMarkers) {
      return json({ success: false, error: '找不到可移动的源目录。' }, 404);
    }
    // 目标目录本身要存在（源目录为空时子路径不会产生任何行）
    await ensureFolderMarker(env, targetPath);
    return json({
      success: true,
      sourcePath,
      targetPath,
      updatedFiles: moved.updatedFiles || 0,
      updatedMarkers: moved.updatedMarkers || 0,
      source: 'd1',
    });
  }

  // ==========================================================================
  // 路径 B：KV 兜底（原有逻辑）
  // ==========================================================================
  const allKeys = await listAllKeys(env);
  let updatedFiles = 0;
  let updatedMarkers = 0;

  for (const item of allKeys) {
    if (shouldIncludeFileRecord(item)) {
      const currentFolder = normalizeFolderPath(item.metadata?.folderPath || '');
      if (!folderStartsWith(currentFolder, sourcePath)) continue;

      const suffix = currentFolder === sourcePath ? '' : currentFolder.slice(sourcePath.length + 1);
      const nextFolder = suffix ? `${targetPath}/${suffix}` : targetPath;
      const metadata = {
        ...(item.metadata || {}),
        folderPath: normalizeFolderPath(nextFolder),
      };
      await putKvFileMetadata(env, item.name, metadata);
      updatedFiles += 1;
      continue;
    }

    if (isFolderMarker(item) && !item.metadata?.trashedAt) {
      const markerPath = normalizeFolderPath(
        item.metadata?.folderPath
        || (String(item.name || '').startsWith('folder:') ? String(item.name).slice('folder:'.length) : '')
      );
      if (!folderStartsWith(markerPath, sourcePath)) continue;

      const suffix = markerPath === sourcePath ? '' : markerPath.slice(sourcePath.length + 1);
      const nextFolder = suffix ? `${targetPath}/${suffix}` : targetPath;
      await env.img_url.put(`folder:${normalizeFolderPath(nextFolder)}`, '', {
        metadata: {
          ...(item.metadata || {}),
          folderMarker: true,
          folderPath: normalizeFolderPath(nextFolder),
          TimeStamp: Date.now(),
        },
      });
      if (item.name !== `folder:${normalizeFolderPath(nextFolder)}`) {
        await env.img_url.delete(item.name);
      }
      updatedMarkers += 1;
    }
  }

  await env.img_url.put(`folder:${targetPath}`, '', {
    metadata: {
      folderMarker: true,
      folderPath: targetPath,
      TimeStamp: Date.now(),
    },
  });
  await invalidateFolderSnapshot(env);

  return json({
    success: true,
    sourcePath,
    targetPath,
    updatedFiles,
    updatedMarkers,
  });
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  if (!env.img_url) {
    return json({ success: false, error: 'KV binding img_url is not configured.' }, 500);
  }

  const url = new URL(request.url);
  let path = normalizeFolderPath(url.searchParams.get('path') || '');
  let recursive = ['1', 'true', 'yes'].includes(String(url.searchParams.get('recursive') || '').toLowerCase());

  if (!path) {
    const body = await request.json().catch(() => ({}));
    path = normalizeFolderPath(body.path || body.folderPath || '');
    if (!recursive) {
      recursive = ['1', 'true', 'yes'].includes(String(body.recursive || '').toLowerCase());
    }
  }

  if (!path) {
    return json({ success: false, error: 'path is required.' }, 400);
  }

  // ==========================================================================
  // 路径 A：D1 —— 在同一事务内校验并清理；存在绑定时绝不回落 KV 或伪造计数。
  // ==========================================================================
  if (isD1Enabled(env)) {
    const result = await clearFolderTreeConfirmed(env, path, recursive);
    // Unknown receipts may already have committed; force a fresh view instead of replaying.
    invalidateFileList();
    if (result.status !== 200) return json({
      success: false,
      ...(result.status === 503 ? { code: 'FOLDER_CLEAR_UNCONFIRMED' } : {}),
      error: result.error,
    }, result.status);
    return json({
      success: true,
      path,
      recursive,
      clearedFiles: result.clearedFiles,
      deletedMarkers: result.deletedMarkers,
      source: 'd1',
    });
  }
  if (await isD1Required(env)) return folderIndexUnavailable();

  // ==========================================================================
  // 路径 B：KV 兜底（原有逻辑）
  // ==========================================================================
  const allKeys = await listAllKeys(env);

  const filesInFolder = allKeys.filter((item) => {
    if (!shouldIncludeFileRecord(item)) return false;
    const folderPath = normalizeFolderPath(item.metadata?.folderPath || '');
    return folderStartsWith(folderPath, path);
  });

  const markersInFolder = allKeys.filter((item) => {
    if (!isFolderMarker(item) || item.metadata?.trashedAt) return false;
    const markerPath = normalizeFolderPath(
      item.metadata?.folderPath
      || (String(item.name || '').startsWith('folder:') ? String(item.name).slice('folder:'.length) : '')
    );
    return folderStartsWith(markerPath, path);
  });

  if (!recursive) {
    if (filesInFolder.length > 0) {
      return json({ success: false, error: 'Folder is not empty. Use recursive=1 to force.' }, 409);
    }
    const hasChildFolder = markersInFolder.some((item) => {
      const markerPath = normalizeFolderPath(
        item.metadata?.folderPath
        || (String(item.name || '').startsWith('folder:') ? String(item.name).slice('folder:'.length) : '')
      );
      return markerPath !== path;
    });
    if (hasChildFolder) {
      return json({ success: false, error: 'Folder has child folders. Use recursive=1 to force.' }, 409);
    }
  }

  let clearedFiles = 0;
  if (recursive) {
    // 分批并发改写：把目录内文件移回根目录（清空 folderPath，文件本身不删）
    clearedFiles = await runBatched(filesInFolder, (item) => putKvFileMetadata(env, item.name, {
      ...(item.metadata || {}),
      folderPath: '',
    }));
  }

  // 分批并发删除目录标记
  let deletedMarkers = await runBatched(markersInFolder, (marker) => env.img_url.delete(marker.name));

  if (!recursive) {
    await env.img_url.delete(`folder:${path}`);
    deletedMarkers += 1;
  }
  await invalidateFolderSnapshot(env);

  return json({
    success: true,
    path,
    recursive,
    clearedFiles,
    deletedMarkers,
  });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
