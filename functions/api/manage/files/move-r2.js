// @ts-check

import { handleTelegramFile } from '../../../file/[[path]].js';
import { deriveIndexId, invalidateFileLookup, putKvFileMetadata } from '../../../utils/file-record.js';
import { invalidateFileList } from '../../../utils/file-list.js';
import { rowToRecord } from '../../../utils/metadata-d1.js';
import { ensureSchema } from '../../../utils/schema.js';
import { readTelegramManifest } from '../../../utils/telegram.js';
import { CHUNK_SIZE_TELEGRAM } from '../../../utils/chunk-limits.js';

/** @typedef {import('../../../utils/metadata-d1.js').D1FileRow} D1FileRow */
/** @typedef {import('../../../utils/metadata-d1.js').FileMetadata} FileMetadata */

/**
 * file_r2_moves 行（迁移任务租约）。
 * @typedef {{
 *   file_id: string, object_key: string, upload_id: string|null, lease: string|null,
 *   lease_until: number, updated_at: number, source_hash: string, parts: string
 * }} R2MoveJob
 */

/**
 * Telegram 分片清单里的单个分片（见 telegram.js 的 readTelegramManifest）。
 * @typedef {{i: unknown, fileId?: unknown, size: unknown}} TelegramChunkPart
 */

const PREFIX = '__kvault_internal/moved/';
const DAY = 86400000;
const leaseTime = 5 * 60000;
/** @param {unknown} body @param {number} [status] @returns {Response} */
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
/** @param {string} message @param {number} status @returns {Response} */
const fail = (message, status) => json({ success: false, error: message }, status);
/** @param {any} result @returns {boolean} */
const changed = result => result.meta?.changes > 0;

/**
 * @param {D1FileRow} row - files 表行
 * @returns {Promise<string>}
 */
async function sourceHash(row) {
  const snapshot = [row.kv_key, row.storage, row.storage_key, row.storage_extra, row.uploaded_at, row.file_size];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(snapshot)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Cleanup only while holding this job's lease. Its private object key is never reused.
/**
 * @param {any} env - Pages 环境
 * @param {R2MoveJob} job - 迁移任务
 * @returns {Promise<void>}
 */
async function discard(env, job) {
  const db = env.DB;
  const used = await db.prepare("SELECT 1 FROM files WHERE storage = 'r2' AND storage_key = ? LIMIT 1")
    .bind(job.object_key).first();
  if (!used) {
    if (job.upload_id) {
      try {
        await env.R2_BUCKET.resumeMultipartUpload(job.object_key, job.upload_id).abort();
      } catch (error) {
        // R2 also aborts expired multipart uploads.
        if (!isMissingUpload(error)) throw error;
      }
    }
    await env.R2_BUCKET.delete(job.object_key);
  }
  await db.prepare('DELETE FROM file_r2_moves WHERE object_key = ? AND lease = ?')
    .bind(job.object_key, job.lease).run();
}

/**
 * @param {any} error - 抛出的任意值
 * @returns {boolean}
 */
function isMissingUpload(error) {
  return /NoSuchUpload|specified multipart upload does not exist|10024/i.test(String(error?.message || error));
}

/**
 * @param {any} db - D1 绑定
 * @param {string} fileId
 * @returns {Promise<R2MoveJob|null>}
 */
async function claim(db, fileId) {
  const now = Date.now();
  return db.prepare(`UPDATE file_r2_moves SET lease = ?, lease_until = ?
    WHERE file_id = ? AND lease_until <= ? RETURNING *`)
    .bind(crypto.randomUUID(), now + leaseTime, fileId, now).first();
}

/**
 * @param {any} env - Pages 环境
 * @returns {Promise<void>}
 */
async function reapOne(env) {
  const old = await env.DB.prepare(`SELECT file_id FROM file_r2_moves
    WHERE updated_at < ? AND lease_until <= ? ORDER BY updated_at LIMIT 1`)
    .bind(Date.now() - DAY, Date.now()).first();
  if (!old) return;
  const job = await claim(env.DB, old.file_id);
  if (job) {
    try {
      if (job.updated_at < Date.now() - DAY) await discard(env, job);
    } catch (error) {
      // Give other abandoned transfers a chance to be reclaimed before retrying this one.
      await env.DB.prepare('UPDATE file_r2_moves SET updated_at = ? WHERE object_key = ? AND lease = ?')
        .bind(Date.now(), job.object_key, job.lease).run();
      console.warn('Inactive R2 transfer cleanup deferred:', error?.name);
    } finally {
      await release(env.DB, job);
    }
  }
}

/**
 * @param {any} db - D1 绑定
 * @param {R2MoveJob} job - 迁移任务
 * @returns {Promise<unknown>}
 */
function release(db, job) {
  return db.prepare('UPDATE file_r2_moves SET lease = NULL, lease_until = 0 WHERE object_key = ? AND lease = ?')
    .bind(job.object_key, job.lease).run();
}

// R2 requires a known byte length for synthetic streams. FixedLengthStream also
// rejects a truncated or overlong Telegram response before a part can be committed.
/**
 * @param {Response} response - Telegram 源响应
 * @param {number} size - 已声明的字节数
 * @param {(stream: ReadableStream) => Promise<any>} write - 接收定长流的写入方
 * @returns {Promise<any>} write 的返回值
 */
async function writeStream(response, size, write) {
  if (!response.body || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid source length');
  // FixedLengthStream 是 workerd 全局，TS 5.9 的 DOM lib 未声明；经 globalThis
  // 在调用时读取，同一全局（第 6 批做法）。
  const stream = new (/** @type {any} */ (globalThis).FixedLengthStream)(size);
  const abort = new AbortController();
  const pipe = response.body.pipeTo(stream.writable, { signal: abort.signal });
  try {
    const [, result] = await Promise.all([pipe, write(stream.readable)]);
    return result;
  } finally {
    abort.abort();
  }
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {D1FileRow} row - files 表行
 * @param {R2MoveJob} job - 迁移任务
 * @param {{metadata: FileMetadata}} record - 行转出的文件记录
 * @param {number} total - 源文件总字节数
 * @param {boolean} chunked - 是否走 Telegram 分片
 * @returns {Promise<{object: any}|Response|null>}
 */
async function copyStep(context, row, job, record, total, chunked) {
  const { env } = context;
  const bucket = env.R2_BUCKET;
  const options = { httpMetadata: { contentType: row.mime || 'application/octet-stream' } };
  const parts = JSON.parse(job.parts);
  // telegramChunks 在 FileMetadata 里经 Record 索引读出是 unknown；按
  // readTelegramManifest 的真实形状（分片数组）转换。
  const chunks = /** @type {TelegramChunkPart[]|undefined} */ (record.metadata.telegramChunks);
  const firstSize = Number(chunks?.find(part => Number(part.i) === 0)?.size);
  const partSize = firstSize >= 5 * 1024 * 1024 && firstSize <= CHUNK_SIZE_TELEGRAM ? firstSize : CHUNK_SIZE_TELEGRAM;
  const offset = parts.length * partSize;
  const end = Math.min(total, offset + partSize) - 1;
  const request = new Request(context.request.url, { headers: chunked ? { Range: `bytes=${offset}-${end}` } : {} });
  const readSource = () => handleTelegramFile({ ...context, request }, row.id, record);
  if (!chunked) {
    const source = await readSource();
    const declared = source.headers.get('Content-Length');
    const size = total || Number(declared);
    if (source.status !== 200 || !Number.isSafeInteger(size) || size < 0 || (declared !== null && Number(declared) !== size)) {
      await source.body?.cancel();
      throw new Error('Unexpected Telegram response');
    }
    const receipt = await writeStream(source, size, stream => bucket.put(job.object_key, stream, options));
    // The fixed-length pipe has finished and this private key is only used
    // by this job. A successful native PUT already confirms its object size.
    const object = row.storage === 'telegram' && !record.metadata.collectTelegram &&
      total === size && size > 0 && receipt?.key === job.object_key && receipt.size === size &&
      typeof receipt.etag === 'string' && receipt.etag.trim() &&
      typeof receipt.version === 'string' && receipt.version.trim() ? receipt : null;
    return { object };
  }

  if (!job.upload_id) {
    const created = await bucket.createMultipartUpload(job.object_key, options);
    const saved = await env.DB.prepare('UPDATE file_r2_moves SET upload_id = ? WHERE object_key = ? AND lease = ?')
      .bind(created.uploadId, job.object_key, job.lease).run();
    if (!changed(saved)) {
      await created.abort();
      throw new Error('Lost transfer lease');
    }
    job.upload_id = created.uploadId;
  }
  const upload = bucket.resumeMultipartUpload(job.object_key, job.upload_id);
  if (offset >= total) {
    await upload.complete(parts);
    return null;
  }
  const source = await readSource();
  if (source.status !== 206 || source.headers.get('Content-Range') !== `bytes ${offset}-${end}/${total}`) {
    await source.body?.cancel();
    throw new Error('Unexpected Telegram range');
  }
  const part = await writeStream(source, end - offset + 1, stream => upload.uploadPart(parts.length + 1, stream));
  parts.push(part);
  const saved = await env.DB.prepare('UPDATE file_r2_moves SET parts = ?, updated_at = ? WHERE object_key = ? AND lease = ?')
    .bind(JSON.stringify(parts), Date.now(), job.object_key, job.lease).run();
  if (!changed(saved)) throw new Error('Lost transfer lease');
  return json({ success: true, done: false, bytes: end + 1, total });
}

/**
 * @param {any} env - Pages 环境
 * @param {D1FileRow} row - files 表行
 * @param {R2MoveJob} job - 迁移任务
 * @param {number} size - R2 对象字节数
 * @param {{metadata: FileMetadata}} record - 行转出的文件记录
 * @returns {Promise<boolean>}
 */
async function switchStorage(env, row, job, size, record) {
  const db = env.DB;
  const now = Date.now();
  const extra = JSON.parse(row.storage_extra || '{}');
  // The recycle-bin copy gets a new index ID. Preserve the locator used by legacy downloads.
  if (!record.metadata.telegramChunked && !extra.telegramFileId) extra.telegramFileId = row.id.split('.')[0];
  const archiveExtra = JSON.stringify(extra);
  const sourceKey = row.storage_key || row.id;
  const guard = `id = ? AND is_folder = 0 AND trashed_at IS NULL AND purge_started = 0
    AND kv_key IS ? AND uploaded_at = ? AND file_size = ? AND storage = ?
    AND storage_key IS ? AND storage_extra IS ?
    AND EXISTS (SELECT 1 FROM file_r2_moves WHERE object_key = ? AND lease = ?)`;
  const args = [row.id, row.kv_key, row.uploaded_at, row.file_size, row.storage];
  const lock = [job.object_key, job.lease];
  const [, switched] = await db.batch([
    db.prepare(`UPDATE files SET storage_key = ?, storage_extra = ? WHERE ${guard}`)
      .bind(sourceKey, archiveExtra, ...args, row.storage_key, row.storage_extra, ...lock),
    // files_archive_replaced_payload puts the old locator and manifest in the recycle bin in this transaction.
    db.prepare(`UPDATE files SET storage = 'r2', storage_key = ?, storage_extra = ?, file_size = ?, updated_at = ?
      WHERE ${guard}`).bind(job.object_key, JSON.stringify({ contentVersion: crypto.randomUUID(), movedFromTelegram: true }), size, now,
        ...args, sourceKey, archiveExtra, ...lock),
    db.prepare(`DELETE FROM file_r2_moves WHERE object_key = ? AND lease = ?
      AND EXISTS (SELECT 1 FROM files WHERE id = ? AND storage = 'r2' AND storage_key = ?)`)
      .bind(...lock, row.id, job.object_key),
  ]);
  return changed(switched);
}

/**
 * @param {any} env - Pages 环境
 * @param {D1FileRow} row - files 表行
 * @returns {Promise<Response>}
 */
async function finish(env, row) {
  const key = row.kv_key || row.id;
  invalidateFileList();
  await invalidateFileLookup(env, key);
  let warning;
  try {
    // rowToRecord 只在行本身为 null 时返回 null；这里行已确认存在。
    await putKvFileMetadata(env, key, /** @type {{metadata: FileMetadata}} */ (rowToRecord(row)).metadata);
  } catch {
    warning = '文件已移动到 R2，旧版 KV 索引同步失败。Telegram 源副本保留在回收站。';
  }
  return json({ success: true, done: true, bytes: row.file_size, total: row.file_size, warning });
}

/**
 * @param {any} context - Pages Function 上下文
 * @param {string} id - 文件 id 或 kvKey
 * @param {boolean} start - 是否先回收过期任务
 * @returns {Promise<Response>}
 */
async function step(context, id, start) {
  const { env } = context;
  if (!env.R2_BUCKET) return fail('请先绑定用于保存文件的 R2_BUCKET。', 503);
  if (!(await ensureSchema(env)).ok) return fail('移动到 R2 需要可用的 D1 文件索引。', 503);
  if (start) await reapOne(env).catch(() => {});
  const db = env.DB;
  const find = () => db.prepare('SELECT * FROM files WHERE id = ? AND is_folder = 0 AND trashed_at IS NULL')
    .bind(deriveIndexId(id)).first();
  const row = await find();
  if (!row || (id !== row.id && id !== row.kv_key)) return fail('未找到该文件的 D1 索引记录。', 404);
  if (row.storage === 'r2' && row.storage_key?.startsWith(PREFIX)) return finish(env, row);
  if (!['telegram', 'kv'].includes(row.storage)) return fail('只能移动 Telegram 文件。', 409);

  const record = /** @type {{metadata: FileMetadata}} */ (rowToRecord(row));
  const chunked = record.metadata.telegramChunked === true;
  const total = chunked ? readTelegramManifest(record.metadata).totalSize : row.file_size;
  const hash = await sourceHash(row);
  await db.prepare(`INSERT OR IGNORE INTO file_r2_moves (file_id, source_hash, object_key, updated_at)
    VALUES (?, ?, ?, ?)`).bind(row.id, hash, PREFIX + crypto.randomUUID(), Date.now()).run();
  const job = await claim(db, row.id);
  if (!job) return fail('该文件的迁移步骤正在执行，请稍后重试。', 409);
  try {
    if (job.source_hash !== hash) {
      await discard(env, job);
      return fail('源文件已变化，请重新开始移动。', 409);
    }
    // A previous request may have committed the object and lost its response.
    let object = await env.R2_BUCKET.head(job.object_key);
    if (!object) {
      const result = await copyStep(context, row, job, record, total, chunked);
      if (result instanceof Response) return result;
      object = result?.object ?? await env.R2_BUCKET.head(job.object_key);
    }
    if (!object) throw new Error('R2 object unavailable');
    if (total && object.size !== total) {
      await discard(env, job);
      throw new Error('R2 size mismatch');
    }
    if (!await switchStorage(env, row, job, object.size, record)) return fail('文件状态已变化，请刷新后重试。', 409);
    const active = await find();
    if (!active || active.storage_key !== job.object_key) return fail('文件状态已变化，请刷新查看。', 409);
    return await finish(env, active);
  } catch (error) {
    if (isMissingUpload(error)) await discard(env, job);
    throw error;
  } finally {
    await release(db, job);
  }
}

/**
 * @param {any} context - Pages Function 上下文
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  const { request } = context;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return fail('请求来源无效。', 403);
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('请求须使用 JSON。', 415);
  }
  const body = await request.json().catch(() => null);
  if (typeof body?.id !== 'string' || !body.id || new TextEncoder().encode(body.id).length > 512) {
    return fail('无效的文件 ID。', 400);
  }
  try {
    return await step(context, body.id, body.start === true);
  } catch (error) {
    console.warn('Telegram to R2 move interrupted:', error?.name);
    return fail('迁移步骤未确认完成，请再次点击移动到 R2 以重试。', 502);
  }
}
