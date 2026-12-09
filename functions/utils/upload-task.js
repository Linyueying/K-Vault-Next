import { isStagedSessionId, stagedContract } from './staged-upload-session.js';
import { isS3NativeId, s3NativeTaskKey } from './s3-native-upload.js';

// TG task ids use a dedicated namespace. Reading the immutable contract from
// the same D1 database as prepare avoids KV propagation delays on a new session.
export function isTelegramSessionId(id) {
  return /^74[a-f0-9]{32}$/.test(id);
}

export async function readUploadTask(env, id) {
  if (isStagedSessionId(id)) return stagedContract(env, id);
  if (isS3NativeId(id)) return env.img_url.get(s3NativeTaskKey(id), { type: 'json' });
  if (!isTelegramSessionId(id)) return env.img_url.get(`upload:${id}`, { type: 'json' });
  const row = await env.DB.prepare('SELECT contract,expires_at FROM telegram_upload_sessions WHERE upload_id=?').bind(id).first();
  return row ? { ...JSON.parse(row.contract), expiresAt: row.expires_at } : null;
}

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

export function normalizeUploadId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[a-f0-9]{16,64}$/i.test(trimmed) ? trimmed : null;
}

// Protocol v2 plans describe fixed-width parts followed by one (possibly short) tail.
export function computeExpectedChunkSize(task, index, count, size) {
  const width = Number(task?.chunkSize);
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(size) || size <= 0 ||
      count !== Math.ceil(size / width) || !Number.isInteger(index) || index < 0 || index >= count) return null;
  return Math.min(width, size - index * width);
}
