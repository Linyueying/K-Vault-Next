// @ts-check
import { isStagedSessionId, stagedContract } from './staged-upload-session.js';
import { isS3NativeId, s3NativeTaskKey } from './s3-native-upload.js';

/** Only these four backends are persisted by init. A virtual Telegram contract
 * always has its file identity; older staged/legacy records can omit fields.
 * @typedef {({chunkBackend:'telegram',fileName:string,fileSize:number,ownerId:string,
 *   telegramChatId:string}|{chunkBackend?:'kv'|'r2'|'s3-native'})} StoredBackendFields
 */

/**
 * Upload task record as returned by the staged, S3-native, Telegram or
 * generic KV backends. The concrete shape varies by backend; callers read
 * the fields they need.
 *
 * @typedef {import('./staged-upload-session.js').StagedTask & StoredBackendFields & Record<string, unknown> & {
 *   uploadProtocol?: number, fileType?: string, chunkSize?: number,
 *   status?: string, remoteSourceId?: string|null, telegramChatId?: string, telegramMessageId?: string|number,
 *   r2PartReceiptStore?: 'd1',
 *   r2Multipart?: {key:string,uploadId:string}|null, s3Multipart?: import('./s3-native-upload.js').S3NativeTask['s3Multipart']|null
 * }} StoredUploadTask
 * @typedef {StoredUploadTask | null} UploadTask
 */

/**
 * A provider write may only take place once the stored multipart handle exists.
 * Keep the predicate in sync with the admission check used by both part routes.
 * @param {StoredUploadTask} task
 * @returns {task is StoredUploadTask & import('./r2-upload-part.js').R2UploadTask}
 */
export function hasR2MultipartHandle(task) {
  return Boolean(task.r2Multipart?.key && task.r2Multipart.uploadId);
}
/**
 * Identity fields an auth result may carry. `user` is either an object
 * with id/email or a bare user id string, so it is left dynamic.
 *
 * @typedef {Object} AuthIdentity
 * @property {unknown} [userId]
 * @property {any} [user]
 * @property {unknown} [email]
 */

// TG task ids use a dedicated namespace. Reading the immutable contract from
// the same D1 database as prepare avoids KV propagation delays on a new session.
/**
 * Whether an id is a Telegram chunked-upload session id (`74` + 32 hex chars).
 *
 * @param {string} id - Candidate task id
 * @returns {boolean}
 */
export function isTelegramSessionId(id) {
  return /^74[a-f0-9]{32}$/.test(id);
}

/**
 * Read an upload task by id, dispatching on the id namespace: staged
 * sessions, S3-native tasks, Telegram sessions, then the generic KV record.
 *
 * @param {any} env - Pages environment (needs the `img_url` KV binding and `DB`)
 * @param {string} id - Upload task id
 * @param {string|null} [telegramTicket] Local chunk reservation, for conflict reporting only
 * @returns {Promise<UploadTask>}
 */
export async function readUploadTask(env, id, telegramTicket = null) {
  if (isStagedSessionId(id)) return stagedContract(env, id);
  if (isS3NativeId(id)) return env.img_url.get(s3NativeTaskKey(id), { type: 'json' });
  if (!isTelegramSessionId(id)) return env.img_url.get(`upload:${id}`, { type: 'json' });
  if (telegramTicket) {
    // Distinguish two contenders for an idle ticket from a later retry while
    // a sender is active. Only the conditional UPDATE can authorize a send.
    const row = await env.DB.prepare(`SELECT s.contract,s.expires_at,EXISTS (
      SELECT 1 FROM telegram_channel_permits p WHERE p.chat_id=s.chat_id AND p.upload_id=s.upload_id
        AND p.chunk_index=s.next_index AND p.ticket=? AND p.sending=0
    ) AS reserved FROM telegram_upload_sessions s WHERE s.upload_id=?`).bind(telegramTicket, id).first();
    return row ? { ...JSON.parse(row.contract), expiresAt: row.expires_at, hadTelegramReservation: row.reserved === 1 } : null;
  }
  const row = await env.DB.prepare('SELECT contract,expires_at FROM telegram_upload_sessions WHERE upload_id=?').bind(id).first();
  return row ? { ...JSON.parse(row.contract), expiresAt: row.expires_at } : null;
}

/**
 * Extract the owner id from an auth result, trying userId, then the user
 * object (id, then email), then a bare email or user string.
 *
 * @param {AuthIdentity | null | undefined} auth - Auth result, if any
 * @returns {string | null} Trimmed owner id, or null when none is present
 */
export function getOwnerId(auth) {
  const raw =
    auth?.userId ??
    auth?.user?.id ??
    auth?.user?.email ??
    auth?.email ??
    (typeof auth?.user === 'string' ? auth.user : null) ??
    null;

  if (raw === null || raw === undefined) return null;

  const value = String(raw).trim();
  return value || null;
}

/**
 * Normalise a client-supplied upload id: a 16–64 hex string, trimmed.
 *
 * @param {unknown} value - Candidate upload id
 * @returns {string | null} Normalised id, or null when it is not a hex id
 */
export function normalizeUploadId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[a-f0-9]{16,64}$/i.test(trimmed) ? trimmed : null;
}

// Protocol v2 plans describe fixed-width parts followed by one (possibly short) tail.
/**
 * Expected byte size of one chunk in a protocol v2 plan: the fixed width,
 * except the last chunk which may be short. Returns null when the plan
 * parameters are inconsistent.
 *
 * @param {{ chunkSize?: unknown } | null | undefined} task - Task record carrying `chunkSize`
 * @param {number} index - Zero-based chunk index
 * @param {number} count - Total chunk count
 * @param {number} size - Total file size in bytes
 * @returns {number | null}
 */
export function computeExpectedChunkSize(task, index, count, size) {
  const width = Number(task?.chunkSize);
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(size) || size <= 0 ||
      count !== Math.ceil(size / width) || !Number.isInteger(index) || index < 0 || index >= count) return null;
  return Math.min(width, size - index * width);
}
