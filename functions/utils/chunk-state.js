// @ts-check
import { emitOperationalEvent } from './operational-events.js';
import { isChunkSha256 } from './upload-integrity.js';
import { isD1Required } from './d1-authority.js';
import { changedCount } from './d1-result.js';
/**
 * 分片上传状态统一模块（D1 优先 / KV 并发回落）
 *
 * ================================================================
 * 【为什么要这个模块】
 * ================================================================
 * 断点续传原本是"客户端级"的：已完成分片只存在于浏览器 localStorage，
 * 换设备 / 换浏览器 / 清缓存后快照消失，只能整文件重传。
 *
 * 根因有两个：
 *   1) 前后端键名不一致 —— init.js 的 listUploadedChunks 按
 *      `chunk-state:<uploadId>:` 前缀 list，而 chunk.js 实际写入的是
 *      `chunk:<uploadId>:<index>`。前缀对不上，服务端查询永远返回空数组。
 *   2) R2 原生 multipart 分支的 etag 只存在于前端内存 —— complete 需要
 *      etag 才能合并，服务端没存就必然要求重传全部分片。
 *
 * 本次 R2 上传优化：
 *   - R2 原生 multipart 的 part 状态优先持久化到 D1 `upload_parts` 表：
 *       · 写入从 KV（1k 写/天）迁到 D1（100k 写/天），10GB 200 片任务
 *         从 ~400 次 KV 写/删降至 0 次 KV 写；
 *       · 续传/合并查询从「1 list + N 次串行 KV get（数秒）」收敛为
 *         单条 SQL 查询（数毫秒）；
 *       · 清理从 N 次 KV delete 收敛为单条 DELETE SQL。
 *   - D1 未绑定时自动回落 KV `part-state:*`，且将旧串行读取改为
 *     16 路并发分批读取（吞吐提升 12~16×），保持零破坏兼容。
 *   - 修复 cleanupTaskState 在 R2 原生 multipart 模式下多发 N 次无意义
 *     R2_BUCKET.delete('chunk-upload/...') 的冗余调用。
 *
 * ================================================================
 * 键名约定（改动前必须先读这里）
 * ================================================================
 *   KV 暂存分片数据   chunk:<uploadId>:<chunkIndex>
 *   R2 暂存分片对象   chunk-upload/<uploadId>/<chunkIndex>
 *   R2 multipart part D1 upload_parts 表（无 D1 时回落 KV part-state:<uploadId>:<chunkIndex>）
 *   文件指纹映射     resume-map:<ownerId>:<fileId>         ← fileId → uploadId
 *   任务记录         upload:<uploadId>
 */

import { ensureSchema } from './schema.js';
import { MAX_TOTAL_CHUNKS } from './chunk-limits.js';

/**
 * 写入 part 记录的输入（全部可选；缺失按 0 / 空处理）。
 * @typedef {object} UploadedPartInfo
 * @property {number} [partNumber]
 * @property {string} [etag]
 * @property {number} [size]
 * @property {number} [uploadedAt]
 * @property {string} [sha256]
 */

/**
 * 持久化的 part 记录（getUploadedPart 的返回）。
 * @typedef {object} UploadedPartRecord
 * @property {number} partNumber
 * @property {string} etag
 * @property {number} size
 * @property {number} uploadedAt
 * @property {string} [sha256]
 * @property {'d1' | 'kv'} store
 */

/**
 * listUploadedParts 的返回项；size 只有 > 0 时才带（老 KV 记录可能没有）。
 * @typedef {import('./core-contracts.js').PartProof<string> & {etag: string, size?: number}} PartReceipt
 */

/**
 * @typedef {object} PartStoreResult
 * @property {boolean} ok
 * @property {'d1' | 'kv' | 'none'} store
 */

export const LEGACY_CHUNK_TTL_SECONDS = 90 * 60;
export const R2_MULTIPART_TTL_SECONDS = 24 * 60 * 60;

const KV_BATCH_CONCURRENCY = 16;

/**
 * @param {any} env
 * @returns {boolean}
 */
function isD1Available(env) {
  return Boolean(env?.DB && typeof env.DB.prepare === 'function');
}

/**
 * @param {any} env
 * @returns {Promise<boolean>}
 */
async function ensurePartsTable(env) {
  if (!isD1Available(env)) return false;
  try {
    const res = await ensureSchema(env);
    return Boolean(res?.ok);
  } catch {
    emitOperationalEvent('chunk_failure', 'part_table');
    return false;
  }
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<any>} fn
 * @returns {Promise<any[]>}
 */
async function mapBatched(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        results[idx] = null;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

// New R2 tasks use one absolute deadline for task, fingerprint and part records.
/**
 * @param {any} task
 * @returns {{expiration: number} | {expirationTtl: number}}
 */
export function chunkTaskExpiration(task) {
  return Number.isInteger(task?.expiresAt)
    ? { expiration: task.expiresAt }
    : { expirationTtl: LEGACY_CHUNK_TTL_SECONDS };
}

/**
 * @param {any} task
 * @param {number} [now]
 * @returns {boolean}
 */
export function isChunkTaskExpired(task, now = Date.now()) {
  return Number.isInteger(task?.expiresAt) && now >= task.expiresAt * 1000;
}

const LEGACY_R2_SWEEP_KEY = 'maintenance:legacy-r2-chunks';
const LEGACY_R2_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const LEGACY_R2_CHUNK_MIN_AGE_MS = 24 * 60 * 60 * 1000;

// Only old builds write standalone R2 chunk objects. Scan one page per call
// and leave active tasks and unrelated objects in the bucket alone.
/**
 * @param {any} env
 * @returns {Promise<void>}
 */
export async function cleanupLegacyR2Chunks(env) {
  const { img_url: kv, R2_BUCKET: bucket } = env;
  if (!kv || !bucket) return;
  const state = await kv.get(LEGACY_R2_SWEEP_KEY, { type: "json" });
  const now = Date.now();
  if (now < state?.nextRunAt) return;

  const page = await bucket.list({
    prefix: "chunk-upload/",
    include: ["customMetadata"],
    limit: 16,
    cursor: state?.cursor,
  });

  const candidates = page.objects.filter((object) => {
    const metadata = object.customMetadata;
    return metadata?.type === "chunk" &&
      /^[a-f0-9]{16,64}$/i.test(metadata.uploadId) &&
      /^\d+$/.test(metadata.chunkIndex) &&
      object.key === chunkObjectKey(metadata.uploadId, metadata.chunkIndex) &&
      now - new Date(object.uploaded).getTime() >= LEGACY_R2_CHUNK_MIN_AGE_MS;
  });
  const liveTasks = new Map();
  const expiredKeys = [];
  for (const object of candidates) {
    const { uploadId } = object.customMetadata;
    if (!liveTasks.has(uploadId)) {
      liveTasks.set(uploadId, await kv.get(`upload:${uploadId}`));
    }
    if (!liveTasks.get(uploadId)) expiredKeys.push(object.key);
  }
  if (expiredKeys.length) await bucket.delete(expiredKeys);

  const cursor = page.truncated ? page.cursor : undefined;
  await kv.put(LEGACY_R2_SWEEP_KEY, JSON.stringify({
    cursor,
    nextRunAt: cursor ? now + 60_000 : now + LEGACY_R2_SWEEP_INTERVAL_MS,
  }), { expirationTtl: 7 * 24 * 60 * 60 });
}

/**
 * 清理 D1 upload_parts 中已过期的孤儿记录（由 init 后台触发）。
 * @param {any} env
 * @returns {Promise<number>}
 */
export async function cleanupExpiredUploadParts(env) {
  if (!await ensurePartsTable(env)) return 0;
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const res = await env.DB.prepare(
      `DELETE FROM upload_parts WHERE expires_at < ?
       AND (substr(etag, 1, 3) <> 'tg:' OR (expires_at < ? AND NOT EXISTS (
         SELECT 1 FROM telegram_upload_sessions s WHERE s.upload_id=upload_parts.upload_id)))`
    ).bind(nowSec, nowSec - 2 * 24 * 60 * 60).run();
    return Number(res?.meta?.changes || 0);
  } catch {
    emitOperationalEvent('chunk_failure', 'part_cleanup_d1');
    return 0;
  }
}

// A persisted selection survives a binding change. Only older tasks infer it.
/**
 * @param {any} task
 * @param {any} env
 * @returns {string}
 */
export function resolveChunkBackend(task, env) {
  return task?.chunkBackend || (env.R2_BUCKET ? 'r2' : 'kv');
}

// 分片数据（KV 暂存后端）
/**
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @returns {string}
 */
export function chunkDataKey(uploadId, chunkIndex) {
  return `chunk:${uploadId}:${chunkIndex}`;
}

// 分片对象（R2 暂存后端）
/**
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @returns {string}
 */
export function chunkObjectKey(uploadId, chunkIndex) {
  return `chunk-upload/${uploadId}/${chunkIndex}`;
}

// R2 原生 multipart 的 part 元信息（无 D1 时回落 KV）
/**
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @returns {string}
 */
export function partStateKey(uploadId, chunkIndex) {
  return `part-state:${uploadId}:${chunkIndex}`;
}

// 文件指纹 → uploadId 的映射
/**
 * @param {string} ownerId
 * @param {string} fileId
 * @returns {string}
 */
export function resumeMapKey(ownerId, fileId) {
  return `resume-map:${ownerId}:${fileId}`;
}

/**
 * 编码 Telegram 虚拟分片句柄，复用 upload_parts.etag 列存储（零额外建表）。
 * @param {string} fileId
 * @param {string | number | null} [messageId]
 * @returns {string}
 */
export function encodeTelegramPartRef(fileId, messageId = null) {
  /** @type {{f: string, m?: string | number}} */
  const payload = { f: String(fileId || '') };
  if (messageId !== undefined && messageId !== null && messageId !== '') {
    payload.m = messageId;
  }
  return `tg:${JSON.stringify(payload)}`;
}

/**
 * 解码 Telegram 虚拟分片句柄 → { fileId, msgId } | null。
 * @param {unknown} etag
 * @returns {{fileId: string, msgId?: unknown} | null} Only the file locator is validated for legacy rows.
 */
export function decodeTelegramPartRef(etag) {
  const raw = String(etag || '');
  if (!raw.startsWith('tg:')) return null;
  try {
    const parsed = JSON.parse(raw.slice(3));
    if (!parsed || typeof parsed.f !== 'string' || !parsed.f) return null;
    return {
      fileId: parsed.f,
      msgId: parsed.m !== undefined && parsed.m !== null ? parsed.m : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 持久化单个 R2 multipart / Telegram 虚拟分片的 part 元信息（D1 优先，失败或未绑 D1 时回落 KV）。
 * @param {any} env
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @param {UploadedPartInfo | null | undefined} partInfo
 * @param {any} taskData
 * @param {{requireD1?:boolean}} [options] - A pinned receipt must never be acknowledged by KV.
 * @returns {Promise<PartStoreResult>}
 */
export async function recordUploadedPart(env, uploadId, chunkIndex, partInfo, taskData, { requireD1 = false } = {}) {
  const partNumber = Number(partInfo?.partNumber);
  const etag = String(partInfo?.etag || '');
  const size = Number(partInfo?.size || 0);
  const uploadedAt = Number(partInfo?.uploadedAt || Date.now());
  const sha256 = isChunkSha256(partInfo?.sha256) ? partInfo.sha256 : null;
  const expiresAt = Number.isInteger(taskData?.expiresAt)
    ? taskData.expiresAt
    : Math.floor(uploadedAt / 1000) + LEGACY_CHUNK_TTL_SECONDS;

  if (!uploadId || !Number.isInteger(chunkIndex) || !Number.isInteger(partNumber) || !etag) {
    return { ok: false, store: 'none' };
  }
  if (requireD1) {
    try { validateRequiredPart(partInfo?.partNumber, partInfo?.etag, partInfo?.size, chunkIndex, false); }
    catch { return {ok: false, store: 'd1'}; }
  }

  if (await ensurePartsTable(env)) {
    try {
      const result = await env.DB.prepare(
        `INSERT OR REPLACE INTO upload_parts
         (upload_id, chunk_index, part_number, etag, size, uploaded_at, expires_at, sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(uploadId, chunkIndex, partNumber, etag, size, uploadedAt, expiresAt, sha256).run();
      if (result?.success === false || (requireD1 && (result?.success !== true || changedCount(result) !== 1))) {
        throw new Error('D1 part write failed');
      }
      return { ok: true, store: 'd1' };
    } catch {
      emitOperationalEvent('chunk_failure', 'part_write_d1');
    }
  }

  if (requireD1 || await isD1Required(env)) return { ok: false, store: 'd1' };

  if (env?.img_url) {
    try {
      await env.img_url.put(
        partStateKey(uploadId, chunkIndex),
        JSON.stringify({ partNumber, etag, size, uploadedAt, ...(sha256 ? { sha256 } : {}) }),
        etag.startsWith('tg:')
          ? { expiration: expiresAt + 2 * 24 * 60 * 60 }
          : chunkTaskExpiration(taskData)
      );
      return { ok: true, store: 'kv' };
    } catch {
      emitOperationalEvent('chunk_failure', 'part_write_kv');
    }
  }

  return { ok: false, store: 'none' };
}

/**
 * Required D1 reads validate actual coordinates and byte counts before they
 * can acknowledge a part. Only explicitly pre-pin R2 tasks may carry the
 * historical zero-size witness (upload_parts.size originally defaults to 0).
 * @param {unknown} partNumber
 * @param {unknown} etag
 * @param {unknown} size
 * @param {number} chunkIndex
 * @param {boolean} allowLegacySize
 */
function validateRequiredPart(partNumber, etag, size, chunkIndex, allowLegacySize) {
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || !Number.isSafeInteger(partNumber) || partNumber !== chunkIndex + 1 ||
      typeof etag !== 'string' || !etag.trim() || typeof size !== 'number' || !Number.isSafeInteger(size) ||
      !(size > 0 || (allowLegacySize && size === 0))) {
    throw new Error('Invalid upload part receipt');
  }
}

/**
 * 精准查询单个分片的已持久化 part 记录（D1 主键直查优先，未命中或无 D1 时回落 KV）。
 *
 * 用于 Telegram 虚拟分片服务端幂等复用：若客户端因响应丢失/超时重发同一分片，
 * 命中后直接返回已有 etag，避免重复消耗 18MB 内存与 Telegram 频道发信配额。
 * @param {any} env
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @param {{strict?: boolean, requireD1?:boolean, allowLegacyKv?:boolean, allowLegacySize?:boolean}} [options]
 * @returns {Promise<UploadedPartRecord | null>}
 */
export async function getUploadedPart(env, uploadId, chunkIndex, { strict = false, requireD1 = false, allowLegacyKv = true, allowLegacySize = false } = {}) {
  if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0) return null;

  const hasD1 = await ensurePartsTable(env);
  if ((requireD1 || (strict && isD1Available(env))) && !hasD1) throw new Error('Upload part database unavailable');
  if (hasD1) {
    try {
      const bound = env.DB.prepare(
        `SELECT part_number, etag, size, uploaded_at, sha256${requireD1 ? ', chunk_index' : ''}
         FROM upload_parts
         WHERE upload_id = ? AND chunk_index = ?
         LIMIT 1`
      ).bind(uploadId, chunkIndex);
      // A failed or malformed query is not an authoritative empty result.
      let row;
      if (requireD1) {
        const result = await bound.all();
        if (result?.success !== true || !Array.isArray(result.results) || result.results.length > 1) throw new Error('Upload part database unavailable');
        if (result.results.length) {
          row = result.results[0];
          if (row?.chunk_index !== chunkIndex) throw new Error('Invalid D1 part coordinate');
          validateRequiredPart(row.part_number, row.etag, row.size, chunkIndex, allowLegacySize);
        }
      } else {
        row = typeof bound.first === 'function' ? await bound.first() : (await bound.all())?.results?.[0];
      }
      const partNumber = Number(row?.part_number);
      const etag = typeof row?.etag === 'string' ? row.etag : '';
      const size = Number(row?.size || 0);
      if (Number.isInteger(partNumber) && partNumber > 0 && etag) {
        return {
          partNumber,
          etag,
          size,
          uploadedAt: Number(row?.uploaded_at || 0),
          ...(isChunkSha256(row.sha256) ? { sha256: row.sha256 } : {}),
          store: 'd1',
        };
      }
      if (requireD1 && row) throw new Error('Invalid D1 part receipt');
    } catch (err) {
      if (strict || requireD1) throw err;
      emitOperationalEvent('chunk_failure', 'part_read_d1');
    }
  }

  if (allowLegacyKv && env?.img_url) {
    try {
      const raw = await env.img_url.get(partStateKey(uploadId, chunkIndex), { type: 'json' });
      if (requireD1 && raw != null) {
        validateRequiredPart(raw.partNumber, raw.etag, raw.size === undefined && allowLegacySize ? 0 : raw.size, chunkIndex, allowLegacySize);
      }
      const partNumber = Number(raw?.partNumber);
      const etag = typeof raw?.etag === 'string' ? raw.etag : '';
      const size = Number(raw?.size || 0);
      if (Number.isInteger(partNumber) && partNumber > 0 && etag) {
        return {
          partNumber,
          etag,
          size,
          uploadedAt: Number(raw?.uploadedAt || 0),
          ...(isChunkSha256(raw.sha256) ? { sha256: raw.sha256 } : {}),
          store: 'kv',
        };
      }
    } catch (err) {
      if (strict || requireD1) throw err;
      emitOperationalEvent('chunk_failure', 'part_read_kv');
    }
  }

  return null;
}

/**
 * KV prefix list 的完整遍历（处理 cursor 分页）。
 * @param {any} kv
 * @param {string} prefix
 * @param {number} [limit]
 * @returns {Promise<string[]>}
 */
async function listAllKeys(kv, prefix, limit = 1000) {
  if (!kv || typeof kv.list !== 'function') return [];
  /** @type {string[]} */
  const keys = [];
  /** @type {string | undefined} */
  let cursor = undefined;

  do {
    const result = await kv.list({ prefix, limit, cursor });
    for (const key of result?.keys || []) {
      if (key?.name) keys.push(key.name);
    }
    cursor = result?.list_complete === false ? result?.cursor : undefined;
  } while (cursor);

  return keys;
}

/**
 * @param {unknown} key
 * @returns {number | null}
 */
function parseChunkIndex(key) {
  const parts = String(key || "").split(":");
  const idx = Number(parts[parts.length - 1]);
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

/**
 * 读取 R2 原生 multipart / Telegram 虚拟分片已上传 part 的 {partNumber, etag, size}。
 *
 * 优先从 D1 `upload_parts` 单次 SQL 查询获取（O(1) 往返）；
 * D1 未绑定或未命中（兼容升级前仍在进行的 KV 任务）时回落 KV 并采用
 * 16 路并发批量读取，彻底消除旧版 N 次串行 KV get 延迟。
 * @param {any} env
 * @param {string} uploadId
 * @param {{mergeKv?: boolean, includeDuplicates?: boolean, strict?: boolean, requireD1?:boolean, allowLegacyKv?:boolean, allowLegacySize?:boolean, totalChunks?: number}} [options]
 * @returns {Promise<PartReceipt[]>}
 */
export async function listUploadedParts(env, uploadId, { mergeKv = false, includeDuplicates = false, strict = false, requireD1 = false, allowLegacyKv = true, allowLegacySize = false, totalChunks = 0 } = {}) {
  if (!uploadId) return [];

  /** @type {PartReceipt[]} */
  const parts = [];
  const seen = new Set();
  const seenPartNumbers = new Set();
  /**
   * @param {number} partNumber
   * @param {any} etag
   * @param {number} size
   * @param {any} sha256
   */
  const add = (partNumber, etag, size, sha256) => {
    if (!Number.isInteger(partNumber) || partNumber <= 0 || !etag) return;
    const key = includeDuplicates && !requireD1 ? etag : partNumber;
    if (seen.has(key)) return;
    seen.add(key);
    seenPartNumbers.add(partNumber);
    parts.push({ partNumber, etag, ...(size > 0 ? { size } : {}), ...(isChunkSha256(sha256) ? { sha256 } : {}) });
  };

  const hasD1 = await ensurePartsTable(env);
  if ((requireD1 || (strict && isD1Available(env))) && !hasD1) throw new Error('Upload part database unavailable');
  if (hasD1) {
    try {
      const res = await env.DB.prepare(
        `SELECT part_number, etag, size, sha256${requireD1 ? ', chunk_index' : ''}
         FROM upload_parts
         WHERE upload_id = ?
         ORDER BY part_number ASC`
      ).bind(uploadId).all();
      if ((requireD1 && res?.success !== true) || ((strict || requireD1) && (res?.success === false || !Array.isArray(res?.results)))) {
        throw new Error('Upload part database unavailable');
      }
      let previous = 0;
      for (const row of res?.results || []) {
        if (requireD1) {
          validateRequiredPart(row?.part_number, row?.etag, row?.size, row?.chunk_index, allowLegacySize);
          // The query orders by part number; duplicate, descending or
          // out-of-contract coordinates are corruption, never partial success.
          if (row.part_number <= previous || (totalChunks > 0 && row.part_number > totalChunks)) throw new Error('Invalid D1 part order');
          previous = row.part_number;
        }
        add(Number(row.part_number), row.etag, Number(row.size), row.sha256);
      }
      if (parts.length && !mergeKv) return parts;
      if (
        mergeKv &&
        !includeDuplicates &&
        Number.isInteger(totalChunks) &&
        totalChunks > 0 &&
        seenPartNumbers.size >= totalChunks
      ) {
        return parts;
      }
    } catch (err) {
      if (strict || requireD1) throw err;
      emitOperationalEvent('chunk_failure', 'part_list_d1');
    }
  }

  if (allowLegacyKv && env?.img_url) {
    try {
      const useDirectKeys =
        Number.isInteger(totalChunks) && totalChunks > 0 && totalChunks <= MAX_TOTAL_CHUNKS;
      let keys;
      if (useDirectKeys) {
        keys = [];
        for (let i = 0; i < totalChunks; i += 1) {
          if (!includeDuplicates && seenPartNumbers.has(i + 1)) continue;
          keys.push(partStateKey(uploadId, i));
        }
      } else {
        keys = await listAllKeys(env.img_url, `part-state:${uploadId}:`);
      }
      for (let start = 0; start < keys.length; start += 100) {
        const batch = keys.slice(start, start + 100);
        let values = null;
        try {
          values = await env.img_url.get(batch, { type: 'json' });
        } catch (batchErr) {
          if (!(batchErr instanceof TypeError)) throw batchErr;
        }
        // Older local bindings and test doubles may only implement single-key reads.
        const loaded = values instanceof Map
          ? (requireD1 ? batch.map(key => values.get(key)) : values.values())
          : await Promise.all(batch.map((key) => env.img_url.get(key, { type: 'json' })));
        if (requireD1) {
          // Compare a legacy witness to the exact key under the validated
          // task. A healthy authoritative D1 row always wins that index.
          let offset = 0;
          for (const raw of loaded) {
            const key = batch[offset++];
            if (raw == null) continue;
            const index = parseChunkIndex(key);
            if (index === null || key !== partStateKey(uploadId, index) || (totalChunks > 0 && index >= totalChunks)) throw new Error('Invalid legacy part coordinate');
            if (seenPartNumbers.has(index + 1)) continue;
            const size = raw.size === undefined && allowLegacySize ? 0 : raw.size;
            validateRequiredPart(raw.partNumber, raw.etag, size, index, allowLegacySize);
            add(raw.partNumber, raw.etag, size, raw.sha256);
          }
        } else {
          for (const raw of loaded) add(raw?.partNumber, raw?.etag, Number(raw?.size), raw?.sha256);
        }
      }
    } catch (err) {
      if (strict || requireD1) throw err;
      emitOperationalEvent('chunk_failure', 'part_list_kv');
    }
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

/**
 * 查询服务端真实存在的分片索引。
 *
 * - R2 原生 multipart / Telegram 虚拟分片：优先查 D1 `upload_parts`，无记录或未绑 D1 时查 KV `part-state:`
 * - R2 暂存后端：列举 chunk-upload/<uploadId>/ 下的对象
 * - KV 暂存后端：列举 chunk:<uploadId>: 前缀
 * @param {any} env
 * @param {string} uploadId
 * @param {any} taskData
 * @returns {Promise<number[]>}
 */
export async function listUploadedChunkIndices(env, uploadId, taskData) {
  const isPartTracked =
    (taskData?.storageMode === "r2" && Boolean(taskData?.r2Multipart?.uploadId)) ||
    (taskData?.storageMode === "telegram" && taskData?.chunkBackend === "telegram");

  if (isPartTracked) {
    if (await ensurePartsTable(env)) {
      try {
        const res = await env.DB.prepare(
          `SELECT chunk_index
           FROM upload_parts
           WHERE upload_id = ?
           ORDER BY chunk_index ASC`
        ).bind(uploadId).all();
        const rows = res?.results || [];
        if (rows.length > 0) {
          return rows
            .map((r) => Number(r?.chunk_index))
            .filter((idx) => Number.isInteger(idx) && idx >= 0);
        }
      } catch {
        emitOperationalEvent('chunk_failure', 'part_list_d1');
      }
    }

    try {
      const keys = await listAllKeys(env.img_url, `part-state:${uploadId}:`);
      const indices = new Set();
      for (const key of keys) {
        const idx = parseChunkIndex(key);
        if (idx !== null) indices.add(idx);
      }
      return Array.from(indices).sort((a, b) => a - b);
    } catch {
      emitOperationalEvent('chunk_failure', 'part_list_kv');
      return [];
    }
  }

  const chunkBackend = resolveChunkBackend(taskData, env);

  if (chunkBackend === "r2") {
    if (!env.R2_BUCKET) return [];
    try {
      const listed = await env.R2_BUCKET.list({
        prefix: `chunk-upload/${uploadId}/`,
      });
      const indices = new Set();
      for (const obj of listed?.objects || []) {
        const parts = String(obj?.key || "").split("/");
        const idx = Number(parts[parts.length - 1]);
        if (Number.isInteger(idx) && idx >= 0) indices.add(idx);
      }
      return Array.from(indices).sort((a, b) => a - b);
    } catch {
      emitOperationalEvent('chunk_failure', 'part_list_r2');
      return [];
    }
  }

  try {
    const keys = await listAllKeys(env.img_url, `chunk:${uploadId}:`);
    const indices = new Set();
    for (const key of keys) {
      const idx = parseChunkIndex(key);
      if (idx !== null) indices.add(idx);
    }
    return Array.from(indices).sort((a, b) => a - b);
  } catch {
    emitOperationalEvent('chunk_failure', 'part_list_kv');
    return [];
  }
}

/**
 * 清理一个上传任务遗留的全部服务端状态。
 *
 * 覆盖：D1 upload_parts / KV part-state / KV 分片数据 / R2 暂存分片对象。
 * R2 原生 multipart 与 Telegram 虚拟分片均不产生 KV/R2 暂存分片对象，
 * 清理完 part 状态后直接返回。
 * @param {any} env
 * @param {string} uploadId
 * @param {number} totalChunks
 * @param {any} taskData
 * @returns {Promise<void>}
 */
export async function cleanupTaskState(env, uploadId, totalChunks, taskData) {
  const chunkBackend = resolveChunkBackend(taskData, env);
  const isPartOnly =
    (taskData?.storageMode === "r2" && Boolean(taskData?.r2Multipart?.uploadId)) ||
    chunkBackend === "telegram";

  try {
    if (isPartOnly) {
      await deletePartStates(env, uploadId, totalChunks);
      return;
    }

    if (chunkBackend === "r2" && env.R2_BUCKET) {
      await deletePartStates(env, uploadId, totalChunks);
      const jobs = [];
      for (let i = 0; i < totalChunks; i++) {
        jobs.push(env.R2_BUCKET.delete(chunkObjectKey(uploadId, i)));
      }
      await Promise.allSettled(jobs);
      return;
    }

    if (chunkBackend === "kv" && env.img_url) {
      const jobs = [];
      for (let i = 0; i < totalChunks; i++) {
        jobs.push(env.img_url.delete(chunkDataKey(uploadId, i)));
      }
      await Promise.allSettled(jobs);
    }
  } catch {
    emitOperationalEvent('chunk_failure', 'task_cleanup');
  }
}

/**
 * 删除任务的 part 状态（D1 单条 SQL 优先；无 D1 时按索引分批并发删除 KV）。
 * @param {any} env
 * @param {string} uploadId
 * @param {number} [totalChunks]
 * @param {{mergeKv?: boolean}} [options]
 * @returns {Promise<void>}
 */
export async function deletePartStates(env, uploadId, totalChunks = 0, { mergeKv = false } = {}) {
  if (!uploadId) return;

  let deletedFromD1 = 0;
  let d1Handled = false;
  if (await ensurePartsTable(env)) {
    try {
      const res = await env.DB.prepare(
        'DELETE FROM upload_parts WHERE upload_id = ?'
      ).bind(uploadId).run();
      deletedFromD1 = Number(res?.meta?.changes || 0);
      d1Handled = true;
    } catch {
      emitOperationalEvent('chunk_failure', 'part_cleanup_d1');
    }
  }

  // 若 D1 已接管并命中删除（或 totalChunks <= 0），不再消耗 KV 写额度；
  // 若 D1 未绑定（纯 KV 部署），或 D1 中 0 行（兼容升级前遗留的 KV 任务），才清理 KV 键。
  if (!env?.img_url) return;
  if (!mergeKv && d1Handled && deletedFromD1 > 0) return;

  try {
    if (mergeKv || (d1Handled && deletedFromD1 === 0)) {
      // 仅检查是否真有旧 KV 键存在（1 次 list，0 次多余 delete），避免白烧 KV 写额度
      const legacyKeys = await listAllKeys(env.img_url, `part-state:${uploadId}:`);
      if (!legacyKeys.length) return;
      await mapBatched(legacyKeys, KV_BATCH_CONCURRENCY, (key) => env.img_url.delete(key));
      return;
    }

    if (totalChunks > 0) {
      const indices = Array.from({ length: totalChunks }, (_, i) => i);
      await mapBatched(indices, KV_BATCH_CONCURRENCY, (i) =>
        env.img_url.delete(partStateKey(uploadId, i))
      );
    } else {
      const keys = await listAllKeys(env.img_url, `part-state:${uploadId}:`);
      if (keys.length) {
        await mapBatched(keys, KV_BATCH_CONCURRENCY, (key) => env.img_url.delete(key));
      }
    }
  } catch {
    emitOperationalEvent('chunk_failure', 'part_cleanup_kv');
  }
}

/**
 * 清理文件指纹映射。fileId 为空时静默跳过（老客户端不传 fileId）。
 * @param {any} env
 * @param {string} ownerId
 * @param {string} fileId
 * @param {string} [expectedUploadId]
 * @returns {Promise<void>}
 */
export async function deleteResumeMap(env, ownerId, fileId, expectedUploadId) {
  if (!env?.img_url || !ownerId || !fileId) return;
  try {
    const key = resumeMapKey(ownerId, fileId);
    if (expectedUploadId && await env.img_url.get(key) !== expectedUploadId) return;
    await env.img_url.delete(key);
  } catch {
    emitOperationalEvent('chunk_failure', 'resume_cleanup');
  }
}

/**
 * @param {string} uploadId
 * @returns {string}
 */
export function r2CompletionKey(uploadId) {
  return `__kvault_internal/upload-completions/${uploadId}.json`;
}

/**
 * @param {any} env
 * @param {string} uploadId
 * @returns {Promise<any>}
 */
export async function readR2Completion(env, uploadId) {
  const object = await env.R2_BUCKET?.get?.(r2CompletionKey(uploadId));
  return object ? object.json() : null;
}
