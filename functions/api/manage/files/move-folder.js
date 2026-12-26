// @ts-check
import { changeExactFile } from '../../../utils/organize-exact-file.js';
import { d1Unavailable, isD1Required } from '../../../utils/d1-authority.js';
﻿import {
  getRecordWithKey as findRecordWithKey,
  putRecordIndex,
  putKvFileMetadata,
  deriveIndexId,
  STORAGE_PREFIXES as SHARED_STORAGE_PREFIXES,
} from '../../../utils/file-record.js';
import { getFileRecord, updateFileMetadataFields, upsertFolderMarker, ensureConfirmedMoveFolderMarker } from '../../../utils/metadata-d1.js';

/** D1 是否可用（绑定名 DB）。
 * @param {any} env - Pages 运行时绑定
 * @returns {boolean}
 */
function isD1Enabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function');
}

const STORAGE_PREFIXES = SHARED_STORAGE_PREFIXES;

const INVALID_PREFIXES = ['session:', 'chunk:', 'upload:', 'temp:', 'folder:', 'idxt:', 'dlc:'];

/**
 * @param {unknown} [value]
 * @returns {string}
 */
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

/**
 * @param {unknown} [value]
 * @returns {string}
 */
function normalizeFileIdentifier(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return decoded
    .replace(/^https?:\/\/[^/]+\/file\//i, '')
    .replace(/^\/?file\//i, '')
    .trim();
}

/**
 * 从请求体收集要移动的文件标识（ids 数组 + files 数组里的 id / name / key /
 * fileId / metadata 字段），去重并规范化。
 * @param {any} [body] - 请求 JSON 体
 * @returns {string[]}
 */
function collectMoveIdentifiers(body = {}) {
  /** @type {any[]} */
  const values = [];
  if (Array.isArray(body.ids)) values.push(...body.ids);
  if (Array.isArray(body.files)) {
    for (const file of body.files) {
      if (!file || typeof file !== 'object') continue;
      values.push(
        file.id,
        file.name,
        file.key,
        file.fileId,
        file.metadata?.id,
        file.metadata?.fileId,
        file.metadata?.fileName
      );
    }
  }
  return Array.from(new Set(values.map(normalizeFileIdentifier).filter(Boolean)));
}

/**
 * @typedef {{identifier:string, kind:'identity'|'filename'|'legacy'}} MoveTarget
 */

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function isMoveDescriptor(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function moveIdentifierText(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? String(value).trim() : '';
}

/**
 * Classic sends both ids and file descriptors. Each descriptor names one
 * target; accompanying display metadata must never become another file.
 * A stable identity wins over a bare legacy alias of the same text.
 * @param {unknown} body
 * @returns {MoveTarget[]}
 */
function collectAuthoritativeMoveTargets(body) {
  if (!isMoveDescriptor(body)) return [];
  /** @type {MoveTarget[]} */
  const targets = [];
  /** @type {Map<string,Partial<Record<MoveTarget['kind'],number>>>} */
  const positions = new Map();

  /** @param {unknown} value @param {MoveTarget['kind']} kind */
  const add = (value, kind) => {
    const raw = moveIdentifierText(value);
    const identifier = kind === 'filename' ? raw : normalizeFileIdentifier(raw);
    if (!identifier) return;
    if (kind === 'legacy') {
      let decoded = raw;
      try { decoded = decodeURIComponent(raw); } catch {}
      if (STORAGE_PREFIXES.some(prefix => prefix && identifier.startsWith(prefix)) ||
          /^(?:https?:\/\/[^/]+\/file\/|\/?file\/)/i.test(decoded)) kind = 'identity';
    }
    const group = positions.get(identifier) ?? {};
    if (group[kind] !== undefined || (kind === 'legacy' && (group.identity !== undefined || group.filename !== undefined))) return;
    if (kind !== 'legacy' && group.legacy !== undefined) {
      // Upgrade the earlier bare token in place; don't issue a second query.
      group[kind] = group.legacy;
      targets[group.legacy] = { identifier, kind };
      delete group.legacy;
    } else {
      group[kind] = targets.length;
      targets.push({ identifier, kind });
    }
    positions.set(identifier, group);
  };
  if (Array.isArray(body.ids)) for (const id of body.ids) add(id, 'legacy');
  if (Array.isArray(body.files)) for (const file of body.files) {
    if (!isMoveDescriptor(file)) continue;
    const metadata = isMoveDescriptor(file.metadata) ? file.metadata : {};
    const identity = [file.id, file.key, file.fileId, metadata.id, metadata.fileId]
      .map(moveIdentifierText).find(value => normalizeFileIdentifier(value));
    if (identity) add(identity, 'identity');
    else if (normalizeFileIdentifier(moveIdentifierText(file.name))) add(file.name, 'legacy');
    else add(metadata.fileName, 'filename');
  }
  // Two explicitly different modes can denote different existing rows even
  // with the same text. Keep their original order until actual IDs are read.
  return targets;
}

/**
 * 按文件 ID 定位记录：先走公共索引加速探测，再按 D1 / KV 兜底。
 * @param {any} env - Pages 运行时绑定
 * @param {string} fileId
 * @returns {Promise<import('../../../utils/file-record.js').FileLookup>}
 */
async function getRecordWithKey(env, fileId) {
  const normalizedId = normalizeFileIdentifier(fileId);

  // 先走公共的索引加速探测（裸 ID 命中索引时 2 次读直达）
  const located = await findRecordWithKey(env, normalizedId, { fresh: true });
  if (located?.trashedAt || located?.record?.metadata) {
    return located;
  }

  if (await isD1Required(env)) {
    const rows = await env.DB.prepare(
      'SELECT id FROM files WHERE is_folder = 0 AND trashed_at IS NULL AND file_name = ? LIMIT 2'
    ).bind(normalizedId).all();
    if (rows.results?.length === 1) return findRecordWithKey(env, rows.results[0].id, { fresh: true });
    return { record: null, kvKey: normalizedId };
  }

  // 原有兜底：按 fileName 全量扫描（保留原语义，仅在前述路径未命中时触发）
  let cursor = undefined;
  let matched = null;
  let matchCount = 0;
  let guard = 0;
  do {
    const page = await env.img_url.list({ limit: 1000, cursor });
    for (const key of page.keys || []) {
      if (!key?.name || INVALID_PREFIXES.some((prefix) => key.name.startsWith(prefix))) continue;
      const metadata = key.metadata || {};
      if (metadata.folderMarker === true || metadata.trashedAt) continue;
      if (String(metadata.fileName || '').trim() !== normalizedId) continue;
      matched = key;
      matchCount += 1;
      if (matchCount > 1) break;
    }
    if (matchCount > 1) break;
    cursor = page.list_complete ? undefined : page.cursor;
    guard += 1;
  } while (cursor && guard < 10000);

  if (matchCount === 1 && matched?.name) {
    const record = await env.img_url.getWithMetadata(matched.name);
    if (record?.metadata && !record.metadata.trashedAt) {
      // metadata 刚读出来就在手边，直接交给 D1，省掉登记时的二次回读
      await putRecordIndex(env, matched.name, { metadata: record.metadata });
      return { record, kvKey: matched.name };
    }
  }

  return { record: null, kvKey: normalizedId };
}

/**
 * Resolve an ordinary identifier against the authoritative database alone.
 * Only bare historical names may fall back to a unique filename; a missing
 * stable ID/key is not a request to move another file with that name.
 * @param {Parameters<typeof getFileRecord>[0]} env
 * @param {MoveTarget} target
 * @returns {Promise<(import('../../../utils/metadata-d1.js').D1FileLookup & {kind:'found',id:string,filenameAlias?:string,absentAliasId?:string})|{kind:'changed'}|null>}
 */
async function resolveAuthoritativeMoveFile(env, { identifier, kind }) {
  const id = deriveIndexId(identifier);
  if (kind !== 'filename') {
    const located = await getFileRecord(env, id, { strict: true });
    if (located) return { ...located, kind: 'found', id };
    if (kind === 'identity') return null;
  }
  const receipt = await env.DB.prepare(
    'SELECT id FROM files WHERE is_folder = 0 AND trashed_at IS NULL AND file_name = ? COLLATE BINARY LIMIT 2'
  ).bind(identifier).all();
  if (receipt?.success !== true || !Array.isArray(receipt.results) || receipt.results.length > 2 ||
      receipt.results.some(row => !row || typeof row.id !== 'string' || !row.id) ||
      new Set(receipt.results.map(row => row.id)).size !== receipt.results.length) throw d1Unavailable();
  if (receipt.results.length !== 1) return null;
  const exactId = receipt.results[0].id;
  const exact = await getFileRecord(env, exactId, { strict: true });
  if (!exact || exact.trashedAt) return { kind: 'changed' };
  return { ...exact, kind: 'found', id: exactId, filenameAlias: identifier, ...(kind === 'legacy' ? { absentAliasId: id } : {}) };
}

/**
 * @param {number} requested
 * @param {string} targetFolderPath
 * @param {number} moved
 * @param {string[]} notFound
 * @param {string[]} duplicates
 * @param {'file'|'marker'} stage
 * @param {string} [id]
 * @param {boolean} [changed]
 */
function unconfirmedMove(requested, targetFolderPath, moved, notFound, duplicates, stage, id, changed = false) {
  const detail = stage === 'marker'
    ? '目标目录标记未确认。'
    : (changed ? '当前文件状态已变化，后续移动已停止。' : '当前文件移动结果未确认，后续移动已停止。') +
      (targetFolderPath ? '目标目录标记尚未确认。' : '');
  return new Response(JSON.stringify({
    success: false,
    error: 'D1_UNAVAILABLE',
    message: `已确认移动 ${moved} 个文件。${detail}请刷新文件列表核对后再操作，不要直接重复移动。`,
    targetFolderPath,
    requested,
    moved,
    notFound,
    duplicates,
    stage,
    ...(id ? (changed ? { changedId: id } : { unconfirmedId: id }) : {}),
    folderMarkerConfirmed: targetFolderPath ? false : null,
  }), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

/**
 * Ordinary D1 moves are ordered single-row changes, not one cross-item
 * transaction. Count each confirmed actual file once and stop on unknown
 * results; never undo or replay an earlier successful move.
 * @param {Parameters<typeof ensureConfirmedMoveFolderMarker>[0]} env
 * @param {MoveTarget[]} targets
 * @param {string} targetFolderPath
 * @returns {Promise<Response>}
 */
async function moveAuthoritativeFiles(env, targets, targetFolderPath) {
  /** @type {Set<string>} */
  const movedIds = new Set();
  /** @type {string[]} */
  const notFound = [];
  /** @type {string[]} */
  const duplicates = [];
  const requested = () => targets.length - duplicates.length;
  /** @param {'file'|'marker'} stage @param {string} [id] @param {boolean} [changed] */
  const unconfirmed = (stage, id, changed) => unconfirmedMove(requested(), targetFolderPath,
    movedIds.size, notFound, duplicates, stage, id, changed);
  for (const target of targets) {
    const { identifier } = target;
    try {
      const located = await resolveAuthoritativeMoveFile(env, target);
      if (located?.kind === 'changed') return unconfirmed('file', identifier, true);
      if (!located?.record?.metadata || located.trashedAt) {
        notFound.push(identifier);
        continue;
      }
      const time = located.record.metadata.TimeStamp;
      if (deriveIndexId(located.kvKey) !== located.id || typeof time !== 'number' || !Number.isSafeInteger(time)) {
        return unconfirmed('file', identifier);
      }
      if (movedIds.has(located.id)) {
        duplicates.push(identifier);
        continue;
      }
      const result = await updateFileMetadataFields(env, located.id, { folderPath: targetFolderPath }, {
        confirmedFile: { key: located.kvKey, time, filenameAlias: located.filenameAlias, absentAliasId: located.absentAliasId },
      });
      if (!result.ok) return unconfirmed('file', identifier);
      if (result.updated !== 1) return unconfirmed('file', identifier, true);
      movedIds.add(located.id);
    } catch {
      return unconfirmed('file', identifier);
    }
  }

  const moved = movedIds.size;
  if (moved === 0) {
    return jsonResponse({
      success: false,
      error: '没有找到可移动的文件，目录未变更。请刷新文件列表后重试。',
      targetFolderPath, requested: requested(), moved, notFound, duplicates,
    }, 404);
  }

  if (targetFolderPath) {
    try {
      if (!(await ensureConfirmedMoveFolderMarker(env, targetFolderPath)).ok) return unconfirmed('marker');
    } catch {
      return unconfirmed('marker');
    }
  }
  return jsonResponse({ success: true, targetFolderPath, requested: requested(), moved, notFound, duplicates });
}

/**
 * POST /api/manage/files/move-folder —— 把一批文件移到目标目录（D1 优先，KV 兜底）。
 * @param {{request: Request, env: any}} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.img_url && !isD1Enabled(env)) {
    return jsonResponse({ success: false, error: 'Storage not configured (need img_url or DB).' }, 500);
  }

  const body = await request.json().catch(() => ({}));
  // Older deployments reject this shape (there are no ids/files); never resolve a native target by its display name.
  if (body && Object.hasOwn(body,'exactFile')) {
    if (Object.hasOwn(body,'ids') || Object.hasOwn(body,'files')) return jsonResponse({ success:false, error:'Ambiguous file target.' },400);
    return changeExactFile(env,new URL(request.url),body.exactFile,{kind:'move',value:body.targetFolderPath});
  }
  const targetFolderPath = normalizeFolderPath(body?.targetFolderPath || body?.folderPath || body?.path || '');
  const targets = collectAuthoritativeMoveTargets(body);
  let required;
  try { required = await isD1Required(env); }
  catch { return unconfirmedMove(targets.length, targetFolderPath, 0, [], [], 'file'); }
  if (required) {
    if (!targets.length) return jsonResponse({ success: false, error: '缺少要移动的文件 ID。' }, 400);
    return moveAuthoritativeFiles(env, targets, targetFolderPath);
  }

  const ids = collectMoveIdentifiers(body || {});
  if (ids.length === 0) return jsonResponse({ success: false, error: '缺少要移动的文件 ID。' }, 400);

  // The pre-takeover path retains its historical compatibility semantics.
  let moved = 0;
  /** @type {string[]} */
  const notFound = [];

  for (const id of ids) {
    const { record, kvKey } = await getRecordWithKey(env, id);
    if (!record?.metadata) {
      notFound.push(id);
      continue;
    }

    const metadata = {
      ...(record.metadata || {}),
      folderPath: targetFolderPath,
    };

    // ---------- 路径 A：D1 ----------
    // 与 editName 同一个 bug：读侧 D1 优先，写侧却只写 KV，
    // 结果是"移动成功但刷新后文件还在原目录"。
    // 用裸 ID 定位（D1 的 files.id 已剥离存储前缀）。
    let handledByD1 = false;
    if (isD1Enabled(env)) {
      const bareId = deriveIndexId(kvKey || id);
      const res = await updateFileMetadataFields(env, bareId, { folderPath: targetFolderPath });
      if (res.ok && res.updated > 0) {
        handledByD1 = true;
        moved += 1;
      }
    }

    // ---------- 路径 B：KV ----------
    // D1 未绑定、或该记录只在 KV 里（D1 写入失败过的存量）时才写 KV。
    // 注意这里**不受回滚模式开关约束**：D1 没写成，KV 是唯一记录，
    // 此时停写等于把这次移动彻底丢掉。开关管的是「D1 已成功后要不要
    // 再冗余写一份」，不是「拒绝一切 KV 写」。
    if (!handledByD1 && required) throw d1Unavailable();
    if (!handledByD1 && env?.img_url?.put) {
      await env.img_url.put(kvKey, '', { metadata });
      moved += 1;
      continue;
    }

    // D1 成功了、且 KV 也绑定时保持双写（受回滚模式开关控制）
    if (handledByD1) {
      await putKvFileMetadata(env, kvKey, metadata);
    }
  }

  if (moved === 0) {
    return jsonResponse({
      success: false,
      error: '没有找到可移动的文件，目录未变更。请刷新文件列表后重试。',
      targetFolderPath,
      requested: ids.length,
      moved,
      notFound,
    }, 404);
  }

  if (targetFolderPath) {
    // 目录标记：D1 优先（folderMarkerId + upsertFolderMarker），
    // 未绑定时才写 KV 的 `folder:<path>` 键。
    let markedByD1 = false;
    if (isD1Enabled(env)) {
      const res = await upsertFolderMarker(env, targetFolderPath);
      markedByD1 = res.ok === true;
    }
    if (!markedByD1 && env?.img_url?.put) {
      await env.img_url.put(`folder:${targetFolderPath}`, '', {
        metadata: {
          folderMarker: true,
          folderPath: targetFolderPath,
          TimeStamp: Date.now(),
        },
      });
    }
  }

  return jsonResponse({
    success: true,
    targetFolderPath,
    requested: ids.length,
    moved,
    notFound,
  });
}

/**
 * @param {object} body
 * @param {number} [status]
 * @returns {Response}
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
