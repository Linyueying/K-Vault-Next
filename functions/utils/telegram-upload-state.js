// @ts-check
import { isTelegramSessionId, readUploadTask } from './upload-task.js';
import { clearTelegramSend, readPendingTelegramSend } from './telegram-permit.js';
import { envValue } from './env-config.js';
import { ensureSchema } from './schema.js';
import { deriveIndexId } from './file-record.js';
import { getFileRecord } from './metadata-d1.js';
import {
  decodeTelegramPartRef,
  deletePartStates,
  deleteResumeMap,
  getUploadedPart,
  listUploadedParts,
} from './chunk-state.js';
import { deleteTelegramMessagesBatch } from './telegram.js';

const HOUR = 60 * 60;
const RETENTION_SECONDS = 72 * HOUR;
const TASK_LEASE_SECONDS = 120;
const CLEANUP_PREFIX = 'tg-upload-cleanup:';
const localLocks = new Map();
const cleanupCursors = new WeakMap();
const nowSeconds = () => Math.floor(Date.now() / 1000);

export function isTelegramUpload(task) {
  return task?.storageMode === 'telegram' && task.chunkBackend === 'telegram';
}

export async function telegramUploadFileKey(uploadId, fileName) {
  const name = String(fileName || '').toLowerCase();
  const extension = name.includes('.') ? name.split('.').pop().replace(/[^a-z0-9]/g, '') : '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`telegram-upload:${uploadId}`));
  const id = Array.from(new Uint8Array(digest).subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `telegram:tg_${id}.${extension || 'bin'}`;
}

function taskJournalKey(uploadId) {
  return `${CLEANUP_PREFIX}task:${uploadId}`;
}

async function guardDatabase(env) {
  if (!env.DB?.prepare) return null;
  if (!(await ensureSchema(env))?.ok) throw new Error('Telegram upload database unavailable');
  return env.DB;
}

// D1 serializes operations across isolates. Without D1 the stable file key and
// cancellation marker are durable; the mutex can only coordinate this isolate.
export async function acquireTelegramUploadGuard(env, key, { leaseSeconds = TASK_LEASE_SECONDS } = {}) {
  const db = await guardDatabase(env);
  if (!db) {
    if (localLocks.has(key)) return null;
    localLocks.set(key, true);
    return () => localLocks.delete(key);
  }
  const token = crypto.randomUUID();
  const now = nowSeconds();
  const result = await db.prepare(
    `INSERT INTO telegram_upload_guards (guard_key, lease_token, lease_until, retain_until)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(guard_key) DO UPDATE SET lease_token = excluded.lease_token,
       lease_until = excluded.lease_until,
       retain_until = MAX(retain_until, excluded.retain_until)
     WHERE lease_until <= ?`
  ).bind(key, token, now + leaseSeconds, now + RETENTION_SECONDS, now).run();
  if (!result?.meta?.changes) return null;
  const releaseSql = 'UPDATE telegram_upload_guards SET lease_token = NULL, lease_until = 0 WHERE guard_key = ? AND lease_token = ?';
  const release = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await db.prepare(releaseSql).bind(key, token).run();
        if (result?.success === false) throw new Error('D1 rejected guard release');
        return;
      } catch (err) {
        if (attempt === 1) console.warn('Telegram upload guard release failed:', err?.message || err);
      }
    }
  };
  return release;
}

export async function readTelegramUploadOutcome(env, uploadId) {
  const db = await guardDatabase(env);
  if (db) {
    const row = await db.prepare('SELECT outcome FROM telegram_upload_guards WHERE guard_key = ?')
      .bind(uploadId).first();
    return row?.outcome ? JSON.parse(row.outcome) : null;
  }
  return env.img_url.get(`tg-upload-outcome:${uploadId}`, { type: 'json' });
}

// Called under the task guard, before removing the task or its part records.
export async function writeTelegramUploadOutcome(env, uploadId, outcome) {
  const db = await guardDatabase(env);
  const value = JSON.stringify(outcome);
  if (db) {
    const result = await db.prepare(
      'UPDATE telegram_upload_guards SET outcome = ?, retain_until = ? WHERE guard_key = ?'
    ).bind(value, nowSeconds() + RETENTION_SECONDS, uploadId).run();
    if (!result?.meta?.changes) throw new Error('Telegram upload guard missing');
    return;
  }
  await env.img_url.put(`tg-upload-outcome:${uploadId}`, value, { expirationTtl: RETENTION_SECONDS });
}

export async function trackTelegramUpload(env, uploadId, task) {
  const journal = {
    ownerId: task.ownerId,
    fileId: task.fileId,
    fileName: task.fileName,
    chatId: task.telegramChatId || envValue(env, 'TG_CHAT_ID'),
    totalChunks: task.totalChunks,
    expiresAt: task.expiresAt || Math.floor(task.createdAt / 1000) + 90 * 60,
  };
  await env.img_url.put(taskJournalKey(uploadId), JSON.stringify(journal), {
    expirationTtl: RETENTION_SECONDS,
    metadata: { dueAt: journal.expiresAt },
  });
  return journal;
}

export function readTelegramUploadJournal(env, uploadId) {
  return env.img_url.get(taskJournalKey(uploadId), { type: 'json' });
}

export async function findCommittedTelegramUpload(env, uploadId, fileName) {
  const key = await telegramUploadFileKey(uploadId, fileName);
  if (env.DB?.prepare) {
    const result = await getFileRecord(env, deriveIndexId(key), { strict: true });
    if (result?.record?.metadata?.telegramChunked) return result.record.metadata;
  }
  const metadata = await env.img_url.get(key, { type: 'json' });
  return metadata?.telegramChunked ? metadata : null;
}

export async function forgetTelegramUploadParts(env, uploadId, totalChunks) {
  await deletePartStates(env, uploadId, totalChunks, { mergeKv: true });
  if (isTelegramSessionId(uploadId)) {
    await env.DB.prepare('DELETE FROM telegram_upload_sessions WHERE upload_id=?').bind(uploadId).run();
  }
  await env.img_url.delete(taskJournalKey(uploadId));
}

/**
 * @param {Record<string,unknown>} env
 * @param {string|number} chatId
 * @param {(string|number)[]} ids
 * @param {{maxFallbackMessages?:number,verifyDeletion?:boolean}} [options]
 */
async function deleteMessages(env, chatId, ids, { maxFallbackMessages, verifyDeletion = false } = {}) {
  if (!ids.length || !chatId || chatId !== envValue(env, 'TG_CHAT_ID') || !envValue(env, 'TG_BOT_TOKEN')) {
    return { deleted: 0, total: ids.length, pendingMessageIds: ids };
  }
  return deleteTelegramMessagesBatch(env, ids, {
    missingIsSuccess: true, includePending: true, maxFallbackMessages, verifyDeletion,
  });
}

/**
 * @param {{img_url:{put(key:string,value:string,opts:{expirationTtl:number,metadata:{dueAt:number}}):Promise<unknown>}}} env
 * @param {string} uploadId
 * @param {number} chunkIndex
 * @param {{fileName?:string}} task
 * @param {string|number} chatId
 * @param {string|number} messageId
 * @param {{knownUntracked?:boolean,sendTicket?:string|null}} [options]
 */
export async function discardUnconfirmedTelegramPart(env, uploadId, chunkIndex, task, chatId, messageId, { knownUntracked = false, sendTicket } = {}) {
  if (!messageId) return;
  try {
    if (knownUntracked) {
      const result = await deleteMessages(env, chatId, [messageId]);
      if (result.deleted === result.total) return;
    }
    await env.img_url.put(
      `${CLEANUP_PREFIX}message:${uploadId}:${messageId}`,
      JSON.stringify({ uploadId, chunkIndex, fileName: task.fileName, chatId, messageId, ...(sendTicket ? { sendTicket } : {}) }),
      { expirationTtl: 2 * 24 * HOUR, metadata: { dueAt: nowSeconds() + 120 } },
    );
  } catch (err) {
    console.error('Could not retain unconfirmed Telegram fragment:', err?.message || err);
  }
}

async function cleanupUnconfirmedMessage(env, entry) {
  const release = await acquireTelegramUploadGuard(env, entry.uploadId);
  if (!release) return false;
  try {
    const committed = await findCommittedTelegramUpload(env, entry.uploadId, entry.fileName);
    if (committed?.telegramChunks?.some((part) => String(part.msgId) === String(entry.messageId))) {
      return true;
    }
    const part = await getUploadedPart(env, entry.uploadId, entry.chunkIndex, { strict: true });
    if (String(decodeTelegramPartRef(part?.etag)?.msgId) === String(entry.messageId)) return true;
    const result = await deleteMessages(env, entry.chatId, [entry.messageId], { verifyDeletion: Boolean(entry.sendTicket) });
    if (result.deleted !== 1 || result.total !== 1) return false;
    // We have checked the manifest + part table and Telegram acknowledged
    // deletion/absence of this exact orphan. Only now may the same part retry.
    // Older cleanup jobs with no ticket can never unlock a newer dispatch.
    if (entry.sendTicket && env.DB) {
      await clearTelegramSend(env.DB, entry.uploadId, entry.sendTicket).run();
    }
    return true;
  } finally {
    await release();
  }
}

// Callers hold the task guard. Keep the receipts and checkpoint successful
// deletions so older Bot APIs with bounded single-delete fallback make progress.
export async function cleanCanceledTelegramUpload(env, uploadId, journal, options = {}) {
  if (options.deferInitialDeletion && !journal.cleanupDueAt) {
    const dueAt = nowSeconds() + 120;
    await env.img_url.put(taskJournalKey(uploadId), JSON.stringify({
      ...journal, cleanupDueAt: dueAt,
    }), { expiration: Math.max(journal.expiresAt, nowSeconds()) + 2 * 24 * HOUR, metadata: { dueAt } });
    return { deletedTelegramChunks: 0, cleanupPending: true };
  }
  if (options.deferInitialDeletion && journal.cleanupDueAt > nowSeconds()) {
    return { deletedTelegramChunks: 0, cleanupPending: true };
  }
  const parts = await listUploadedParts(env, uploadId, {
    mergeKv: true, includeDuplicates: true, strict: true,
  });
  const handled = new Set(journal.deletedMessageIds || []);
  const remaining = [...new Set(parts.map((part) => decodeTelegramPartRef(part.etag)?.msgId)
    .filter(Boolean).map(String))].filter((id) => !handled.has(id));
  const offset = journal.cleanupOffset || 0;
  const ids = [...remaining.slice(offset), ...remaining.slice(0, offset)];
  const { deleted, total, pendingMessageIds } = await deleteMessages(env, journal.chatId, ids, options);
  const cleanupPending = deleted < total;
  if (cleanupPending) {
    const pending = new Set(pendingMessageIds.map(String));
    for (const id of ids) {
      if (!pending.has(id)) handled.add(id);
    }
    await env.img_url.put(taskJournalKey(uploadId), JSON.stringify({
      ...journal,
      deletedMessageIds: [...handled],
      cleanupDueAt: nowSeconds() + 60,
      cleanupOffset: (offset + (options.maxFallbackMessages || 36)) % pending.size,
    }), {
      expiration: Math.max(journal.expiresAt, nowSeconds()) + 2 * 24 * HOUR,
      metadata: { dueAt: nowSeconds() + 60 },
    });
  } else {
    await forgetTelegramUploadParts(env, uploadId, journal.totalChunks);
  }
  return { deletedTelegramChunks: deleted, cleanupPending };
}

export async function sweepTelegramUploads(env) {
  if (!env.img_url?.list) return;
  const now = nowSeconds();
  const state = cleanupCursors.get(env.img_url) || {};
  if (state.nextAt > now) return;
  state.nextAt = now + 60;
  cleanupCursors.set(env.img_url, state);
  const page = await env.img_url.list({ prefix: CLEANUP_PREFIX, limit: 3, cursor: state.cursor });
  state.cursor = page.list_complete === false ? page.cursor : undefined;

  for (const key of page.keys || []) {
    if (key.metadata?.dueAt > now) continue;
    try {
      const entry = await env.img_url.get(key.name, { type: 'json' });
      if (!entry) continue;
      if (key.name.startsWith(`${CLEANUP_PREFIX}message:`)) {
        if (await cleanupUnconfirmedMessage(env, entry)) await env.img_url.delete(key.name);
        continue;
      }
      if ((entry.cleanupDueAt ?? entry.expiresAt) > now) continue;
      const uploadId = key.name.slice(`${CLEANUP_PREFIX}task:`.length);
      const release = await acquireTelegramUploadGuard(env, uploadId);
      if (!release) continue;
      try {
        const outcome = await readTelegramUploadOutcome(env, uploadId);
        if (!outcome || outcome.phase === 'finalizing') {
          if (isTelegramSessionId(uploadId)) {
            const live = await readUploadTask(env, uploadId);
            if (live?.expiresAt > now) {
              await trackTelegramUpload(env, uploadId, live);
              continue;
            }
            const fenced = await readPendingTelegramSend(env.DB, uploadId, entry.ownerId);
            if (fenced) {
              // An expired session does not prove its dispatched message was absent.
              // Keep evidence for the recovery window rather than declaring a cancel.
              await env.img_url.put(key.name, JSON.stringify(entry), {
                expiration: fenced.retainUntil + RETENTION_SECONDS, metadata: { dueAt: fenced.retainUntil + 1 },
              });
              continue;
            }
          }
        }
        if (outcome?.phase === 'done' || await findCommittedTelegramUpload(env, uploadId, entry.fileName)) {
          await forgetTelegramUploadParts(env, uploadId, entry.totalChunks);
        } else {
          if (!outcome || outcome.phase === 'finalizing') {
            await writeTelegramUploadOutcome(env, uploadId, { phase: 'canceled', ownerId: entry.ownerId });
          }
          await cleanCanceledTelegramUpload(env, uploadId, entry, { maxFallbackMessages: 3 });
          await env.img_url.delete(`upload:${uploadId}`);
          await deleteResumeMap(env, entry.ownerId, entry.fileId, uploadId);
        }
      } finally {
        await release();
      }
    } catch (err) {
      console.warn('Telegram upload cleanup deferred:', err?.message || err);
    }
  }
  const db = await guardDatabase(env);
  if (db) {
    // Recreate an expired KV cleanup journal after long periods with no traffic.
    // Keep D1 receipts until message deletion or a committed manifest is established.
    const expired = await db.prepare(`SELECT upload_id,contract,expires_at FROM telegram_upload_sessions
      WHERE expires_at<=? ORDER BY expires_at LIMIT 3`).bind(now).all();
    for (const row of expired.results) {
      if (!await readTelegramUploadJournal(env, row.upload_id)) {
        await trackTelegramUpload(env, row.upload_id, { ...JSON.parse(row.contract), expiresAt: row.expires_at });
      }
    }
    await db.prepare('DELETE FROM telegram_upload_guards WHERE retain_until < ? AND lease_until < ?')
      .bind(now, now).run();
  }
}
