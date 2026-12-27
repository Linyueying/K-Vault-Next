// @ts-check
import { ensureSchema } from './schema.js';
import { envValue } from './env-config.js';
import { isTelegramSessionId } from './upload-task.js';
import { isChunkSha256 } from './upload-integrity.js';

export const TELEGRAM_SEND_SPACING_MS = 3200;
const RESERVATION_MS = 15000;
// Distinct from a local SHA-256 and the empty string used by URL transfers.
const DIGEST_PENDING = 'init';
const PIPELINE_PREFIX = 'next:';
// Local chunk XHRs time out after five minutes, including any buffered ingress.
const LOCAL_INGRESS_DEADLINE_MS = 300000;
const SENDING_LEASE_MS = 270000;

export async function createTelegramSession(env, task) {
  if (!(await ensureSchema(env))?.ok) throw new Error('Telegram upload database unavailable');
  await env.DB.prepare(`INSERT INTO telegram_upload_sessions
    (upload_id,owner_id,chat_id,file_size,chunk_size,total_chunks,contract,remote,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).bind(task.uploadId, task.ownerId, task.telegramChatId, task.fileSize,
      task.chunkSize, task.totalChunks, JSON.stringify(task), Number(Boolean(task.remoteSourceId)), task.expiresAt).run();
}

// The terminal outcome is written by complete/abort under their existing task guard.
// The same predicate fences both admission and receipt insertion against cancellation.
const openSession = `s.expires_at > unixepoch() AND NOT EXISTS (
  SELECT 1 FROM telegram_upload_guards g WHERE g.guard_key=s.upload_id AND g.outcome IS NOT NULL)`;
const noOtherActiveUpload = `NOT EXISTS (SELECT 1 FROM telegram_upload_sessions s
  WHERE s.chat_id=? AND s.upload_id<>? AND s.next_index<s.total_chunks AND ${openSession})`;
const isAttemptId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

// A channel lease is deliberately reusable across tasks. This separate fence is
// per upload (only next_index may send), not per channel, and never expires as a
// license to repeat a send in the same live session. Reuse the existing D1
// guard table, in a disjoint namespace. The sweep already removes old guards.
const sendKey = id => 'tg-send:' + id;
const SEND_RECOVERY_GRACE_SECONDS = 2 * 24 * 60 * 60;

/**
 * Offer a fresh local upload the idle channel while init finishes its KV writes.
 * @param {any} db D1 binding
 * @param {{ uploadId: string, ownerId: string, telegramChatId: string }} task Newly persisted session
 * @param {unknown} attemptId Client opt-in for part zero
 * @param {boolean} [paced] Client understands a first permit with a remaining channel interval.
 * @returns {Promise<{ticket: string, expiresAt: number, readyAt?: number} | undefined>}
 */
export async function offerFirstTelegramPermit(db, task, attemptId, paced = false) {
  if (!isAttemptId(attemptId)) return;
  const now = Date.now();
  const ticket = crypto.randomUUID();
  const expires = now + RESERVATION_MS;
  // As with receipt handoff, don't get ahead of a different queued upload.
  // The previous file may have finished before its last 3.2s interval ended.
  // Keep next_start_ms intact. Only the winning write can return a ticket.
  const reserve = db.prepare(`INSERT INTO telegram_channel_permits
    (chat_id,upload_id,chunk_index,attempt,ticket,sha256,sending,until_ms,next_start_ms)
    SELECT s.chat_id,s.upload_id,0,?,?,?,0,?,0 FROM telegram_upload_sessions s
    WHERE s.upload_id=? AND s.owner_id=? AND s.chat_id=? AND s.next_index=0 AND s.remote=0 AND ${openSession}
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_guards WHERE guard_key=?)
      AND ${noOtherActiveUpload}
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_cooldowns c WHERE c.chat_id=s.chat_id AND c.until_ms>?)
    ON CONFLICT(chat_id) DO UPDATE SET upload_id=excluded.upload_id,chunk_index=0,
      attempt=excluded.attempt,ticket=excluded.ticket,sha256=excluded.sha256,sending=0,until_ms=excluded.until_ms
    WHERE telegram_channel_permits.next_start_ms<=? AND telegram_channel_permits.until_ms<=?
    ${paced ? 'RETURNING ticket,next_start_ms' : ''}`)
    .bind(attemptId, ticket, DIGEST_PENDING, expires, task.uploadId, task.ownerId, task.telegramChatId,
      sendKey(task.uploadId), task.telegramChatId, task.uploadId, now, paced ? now + TELEGRAM_SEND_SPACING_MS : now, now);
  if (paced) {
    const row = await reserve.first();
    if (row?.ticket === ticket && Number.isSafeInteger(row.next_start_ms)) {
      return { ticket, expiresAt: expires, readyAt: row.next_start_ms };
    }
    return;
  }
  const result = await reserve.run();
  if (result.success !== false && result.meta?.changes === 1) return { ticket, expiresAt: expires };
}

/** @param {string} uploadId @param {number} chunkIndex @param {string} [causeCode] @returns {Response} */
export function telegramResultUnknown(uploadId, chunkIndex, causeCode) {
  return Response.json(/** @satisfies {import('./core-contracts.js').TelegramSendProblem} */ ({
    code: 'TG_RESULT_UNKNOWN', retryable: false, uploadId, chunkIndex, ...(causeCode ? { causeCode } : {}),
    error: `Telegram 分片结果待核对，请检查目标频道中的 ${uploadId}.part${chunkIndex}，不要自动重发。`,
  }), { status: 409 });
}

// Owner-bound witness survives an expired/missing task so a resume by its old
// id cannot silently initialize a new send. No channel-wide wait is imposed.
export async function readPendingTelegramSend(db, uploadId, ownerId) {
  if (!isTelegramSessionId(uploadId)) return null;
  // Both joins target primary keys; unrelated uploads must not scan the channel table.
  const row = await db.prepare(`SELECT g.outcome,g.retain_until,p.until_ms FROM telegram_upload_guards g
    LEFT JOIN telegram_channel_permits p ON p.chat_id=json_extract(g.outcome,'$.chatId')
      AND p.upload_id=? AND p.ticket=g.lease_token AND p.sending=1
    WHERE g.guard_key=? AND g.retain_until>=unixepoch()`).bind(uploadId, sendKey(uploadId)).first();
  const pending = row?.outcome && JSON.parse(row.outcome);
  return pending && pending.ownerId === ownerId
    ? { chunkIndex: pending.chunkIndex, activeUntil: row.until_ms, retainUntil: row.retain_until }
    : null;
}

export async function pendingTelegramSendResponse(db, uploadId, ownerId) {
  const pending = await readPendingTelegramSend(db, uploadId, ownerId);
  if (!pending) return null;
  if (pending.activeUntil > Date.now()) {
    return Response.json(/** @satisfies {import('./core-contracts.js').TelegramSendProblem} */ ({ code: 'TG_TASK_BUSY', retryable: true, uploadId, chunkIndex: pending.chunkIndex,
      error: 'Telegram 仍在确认该分片，请稍后重查原任务。' }), { status: 503, headers: { 'Retry-After': '3' } });
  }
  return telegramResultUnknown(uploadId, pending.chunkIndex);
}

// Reserve immediately before dispatch. Both this INSERT and the terminal task
// guard use the same D1 primary. A lost acknowledgement cannot start a POST.
function telegramSendGuard(db, task, index, ticket) {
  return db.prepare(`INSERT INTO telegram_upload_guards(guard_key,lease_token,outcome,retain_until)
    SELECT ?,?,?,MAX(s.expires_at,unixepoch())+? FROM telegram_upload_sessions s
    JOIN telegram_channel_permits p ON p.chat_id=s.chat_id AND p.upload_id=s.upload_id
    WHERE s.upload_id=? AND s.owner_id=? AND s.next_index=? AND ${openSession}
      AND p.ticket=? AND p.chunk_index=? AND p.sending=1 AND p.until_ms>?
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_guards g WHERE g.guard_key=s.upload_id AND g.lease_until>unixepoch())
    ON CONFLICT(guard_key) DO NOTHING`)
    .bind(sendKey(task.uploadId), ticket, JSON.stringify({ ownerId: task.ownerId, chatId: task.telegramChatId, chunkIndex: index }),
      SEND_RECOVERY_GRACE_SECONDS,
      task.uploadId, task.ownerId, index, ticket, index, Date.now());
}

export async function armTelegramSend(db, task, index, ticket) {
  const result = await telegramSendGuard(db, task, index, ticket).run();
  return result.meta.changes === 1;
}
export function clearTelegramSend(db, id, ticket) {
  return db.prepare('DELETE FROM telegram_upload_guards WHERE guard_key=? AND lease_token=?')
    .bind(sendKey(id), ticket);
}

export async function prepareTelegramPart(env, owner, input) {
  const { uploadId, chunkIndex, attemptId, size, sha256 = '' } = input;
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || typeof uploadId !== 'string' || !isAttemptId(attemptId)) {
    return Response.json({ error: '无效的发送申请' }, { status: 400 });
  }
  const db = env.DB;
  // Read only the scheduling fields. A replay can check its exact stored receipt
  // from the same snapshot without another D1 round trip.
  const session = await db.prepare(`SELECT s.chat_id,s.file_size,s.chunk_size,s.total_chunks,s.remote,s.next_index,
      g.lease_token AS pending_ticket, active.until_ms AS active_until,
      p.part_number AS receipt_number,p.etag AS receipt_etag,p.size AS receipt_size,p.sha256 AS receipt_sha
    FROM telegram_upload_sessions s
    LEFT JOIN upload_parts p ON p.upload_id=s.upload_id AND p.chunk_index=? AND p.chunk_index<s.next_index
    LEFT JOIN telegram_upload_guards g ON g.guard_key=?
    LEFT JOIN telegram_channel_permits active ON active.chat_id=s.chat_id AND active.ticket=g.lease_token AND active.sending=1
    WHERE s.upload_id=? AND s.owner_id=? AND ${openSession}`).bind(chunkIndex, sendKey(uploadId), uploadId, owner).first();
  if (!session) {
    return await pendingTelegramSendResponse(db, uploadId, owner) || Response.json({ code: 'UPLOAD_EXPIRED' }, { status: 404 });
  }
  const chat = session.chat_id;
  if (chat !== envValue(env, 'TG_CHAT_ID')) return Response.json({ code: 'TG_CHAT_CHANGED' }, { status: 409 });
  if (chunkIndex >= session.total_chunks || size !== Math.min(session.chunk_size, session.file_size - chunkIndex * session.chunk_size)
      || (session.remote ? sha256 !== '' : !isChunkSha256(sha256))) {
    return Response.json({ error: '分片大小或摘要错误' }, { status: 400 });
  }
  if (chunkIndex < session.next_index) {
    if (session.receipt_size === size && (session.remote || session.receipt_sha === sha256)) {
      return Response.json({ state: 'confirmed', partNumber: session.receipt_number,
        etag: session.receipt_etag, size, sha256: session.receipt_sha, success: true, reused: true });
    }
    return Response.json({ code: 'UPLOAD_CONTENT_CHANGED' }, { status: 409 });
  }
  if (chunkIndex !== session.next_index) return Response.json({ code: 'TG_OUT_OF_ORDER' }, { status: 409 });
  if (session.pending_ticket) {
    // An in-flight sender can still commit a trusted receipt. Poll without
    // superseding its lease, including after the browser signaled a pause.
    const at = Date.now();
    if (session.active_until > at) {
      const retryAfterMs = Math.min(5000, session.active_until - at);
      return Response.json({ state: 'wait', retryAt: at + retryAfterMs, retryAfterMs, reason: 'channel' });
    }
    return telegramResultUnknown(uploadId, chunkIndex);
  }
  const rawAborted = input?.abortedAttempt;
  const abortedAttemptId = isAttemptId(rawAborted?.attemptId) && rawAborted.attemptId !== attemptId
    ? rawAborted.attemptId
    : '';
  const abortedChunkIndex = abortedAttemptId && Number.isInteger(rawAborted.chunkIndex) && rawAborted.chunkIndex >= 0
    ? rawAborted.chunkIndex
    : -1;
  const allowReleaseSending = Boolean(abortedAttemptId && rawAborted.allowSending === true && !session.remote);
  const now = Date.now();
  // The write and its readback share one D1 round trip and transaction. A retry
  // reads the same unconsumed ticket; consume still rechecks live channel state.
  // A resumed run of the same upload may supersede its own unconsumed reservation
  // (sending=0), or reclaim its own orphaned sending lease when the browser aborted
  // mid-body before all chunk bytes were sent — still obeying channel pacing/cooldown.
  const [reserved, slots] = await db.batch([
    db.prepare(`INSERT INTO telegram_channel_permits
      SELECT chat_id,upload_id,?,?,?,?,0,?,0 FROM telegram_upload_sessions s
      WHERE upload_id=? AND next_index=? AND ${openSession}
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_guards WHERE guard_key=?)
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_cooldowns c WHERE c.chat_id=s.chat_id AND until_ms>?)
      ON CONFLICT(chat_id) DO UPDATE SET upload_id=excluded.upload_id,chunk_index=excluded.chunk_index,
      attempt=excluded.attempt,ticket=excluded.ticket,sha256=excluded.sha256,sending=0,until_ms=excluded.until_ms
      WHERE telegram_channel_permits.next_start_ms<=?
      AND (
        telegram_channel_permits.until_ms<=?
        OR (
          telegram_channel_permits.upload_id=excluded.upload_id
          AND telegram_channel_permits.sending=0
          AND (telegram_channel_permits.attempt<>excluded.attempt OR telegram_channel_permits.chunk_index<>excluded.chunk_index
            OR telegram_channel_permits.sha256=?)
        )
        OR (
          ?=1
          AND telegram_channel_permits.upload_id=excluded.upload_id
          AND telegram_channel_permits.chunk_index=?
          AND telegram_channel_permits.attempt=?
          AND telegram_channel_permits.sending=1
        )
      )`).bind(chunkIndex, attemptId, crypto.randomUUID(), sha256,
        now + RESERVATION_MS, uploadId, chunkIndex, sendKey(uploadId), now, now, now,
        DIGEST_PENDING, Number(allowReleaseSending), abortedChunkIndex, abortedAttemptId),
    db.prepare(`SELECT p.*,COALESCE(c.until_ms,0) AS cooldown FROM
      (SELECT ? AS chat) target LEFT JOIN telegram_channel_permits p ON p.chat_id=target.chat
      LEFT JOIN telegram_upload_cooldowns c ON c.chat_id=target.chat`).bind(chat),
  ]);
  const slot = slots?.results?.[0];
  if (reserved?.success === false || slots?.success === false || !slot) {
    throw new Error('Telegram permit batch unavailable');
  }
  const at = Date.now();
  const ownTicket = slot.upload_id === uploadId && slot.chunk_index === chunkIndex &&
    slot.attempt === attemptId && slot.sha256 === sha256 && !slot.sending && slot.until_ms > at;
  if (ownTicket && slot.cooldown <= at && slot.next_start_ms <= at) {
    return Response.json({ state: 'send', ticket: slot.ticket, validForMs: slot.until_ms - at });
  }
  const canReclaim = slot.upload_id === uploadId && (
    (!slot.sending && (slot.attempt !== attemptId || slot.chunk_index !== chunkIndex || slot.sha256 === DIGEST_PENDING)) ||
    (allowReleaseSending && Boolean(slot.sending) && slot.chunk_index === abortedChunkIndex && slot.attempt === abortedAttemptId)
  );
  const blockedUntil = Math.max(slot.cooldown, slot.next_start_ms, ownTicket || canReclaim ? 0 : Math.min(slot.until_ms, at + 5000));
  const retryAt = blockedUntil > at ? blockedUntil : at + 500;
  return Response.json({ state: 'wait', retryAt, retryAfterMs: retryAt - at, reason: slot.cooldown > at ? 'cooldown' : 'channel' });
}

/**
 * Resolve only the immediate predecessor's handoff. This never reserves a
 * channel or reads the request body. consumePermit still has to win the write.
 * @param {any} db D1 binding
 * @param {any} task Authenticated local upload
 * @param {number} index Zero-based part index
 * @param {string} sha256 Digest of this part
 * @param {string|null} attemptId Browser run that requested the handoff
 * @param {AbortSignal} signal Request cancellation
 * @returns {Promise<string|null>}
 */
export async function waitForTelegramHandoff(db, task, index, sha256, attemptId, signal) {
  if (task.remoteSourceId || index < 1 || !isAttemptId(attemptId) || !isChunkSha256(sha256)) return null;
  const lookup = db.prepare(`SELECT p.chunk_index,p.sending,p.ticket,p.sha256,p.until_ms,p.next_start_ms
    FROM telegram_upload_sessions s JOIN telegram_channel_permits p ON p.chat_id=s.chat_id AND p.upload_id=s.upload_id
    WHERE s.upload_id=? AND s.owner_id=? AND s.chat_id=? AND s.remote=0 AND ${openSession}
      AND p.attempt=? AND p.chunk_index=s.next_index AND p.chunk_index IN (?,?)
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_cooldowns c WHERE c.chat_id=s.chat_id AND c.until_ms>?)`);
  const deadline = Date.now() + 12000;
  const maxPolls = 12;
  const finalReadAt = deadline - 150;
  const readSlot = async () => {
    // D1 does not expose cancellation for first(). Race only this read-only
    // lookup; a late result cannot become a permit or start another poll.
    let timer, stop;
    const stopped = new Promise(resolve => {
      stop = () => resolve(null);
      timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      if (signal.aborted || Date.now() >= deadline) return null;
      return await Promise.race([
        lookup.bind(task.uploadId, task.ownerId, task.telegramChatId,
          attemptId, index - 1, index, Date.now()).first(),
        stopped,
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
  for (let poll = 0; poll < maxPolls && !signal.aborted && Date.now() < deadline; poll++) {
    // A prefetched offer goes through the same prefix, digest and spacing
    // checks. Only consumePermit can authorize it against live channel state.
    const slot = poll === 0 && task.telegramHandoff ? task.telegramHandoff : await readSlot();
    const now = Date.now();
    if (!slot || !slot.until_ms || (slot.sending && slot.until_ms <= now) || signal.aborted || now >= deadline) return null;
    const ready = slot.chunk_index === index;
    if (ready && (slot.sending || !slot.ticket.startsWith(PIPELINE_PREFIX) ||
        (slot.sha256 !== sha256 && slot.sha256 !== DIGEST_PENDING))) return null;
    // Don't keep polling during a known spacing interval. Leave enough time
    // for a final read near the boundary, then let consume recheck the lease.
    const remaining = slot.next_start_ms - now;
    let delay = remaining;
    if (!ready) {
      // Keep the quick first seven polls, then distribute the remaining
      // reads across the tail instead of exhausting all twelve at 8.2s.
      const pollsLeft = maxPolls - 1 - poll;
      const untilFinalRead = finalReadAt - now;
      if (!pollsLeft || untilFinalRead <= 0) return null;
      const quick = Math.min(1000, 80 * 2 ** poll, untilFinalRead);
      const tail = poll >= 6 ? Math.ceil(untilFinalRead / pollsLeft) : 0;
      delay = Math.max(remaining - 150, quick, tail);
    }
    if (delay > deadline - now) return null;
    if (delay > 0) await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      signal.addEventListener('abort', done, { once: true });
    });
    if (ready) return signal.aborted || Date.now() >= deadline ? null : slot.ticket;
  }
  return null;
}

// A proxy can finish receiving the local Blob before the Worker sees its headers.
// The 15s reservation stays preemptible throughout ingress. For an authenticated
// late request bound to the same unconsumed reservation AND prepare attempt,
// issue a fresh ticket and consume it in one conditional write. Replacements,
// replays, cancellation and cooldown all fail without reserving the channel.
/**
 * Consume a reservation. Local requests also register their send in the same transaction.
 * @param {any} db D1 binding
 * @param {any} task Validated upload contract
 * @param {number} index Zero-based part number
 * @param {string} ticket Client reservation
 * @param {string} sha256 Local digest or empty string for Range
 * @param {string|null} attemptId Browser attempt
 * @param {string|null} localToken Fresh server-only token for this local invocation, null for Range
 * @returns {Promise<{ticket:string, nextStartAt:number, armed?:boolean}|null>}
 */
export async function consumePermit(db, task, index, ticket, sha256, attemptId, localToken) {
  const { uploadId, telegramChatId: chat, ownerId } = task;
  if (!task.remoteSourceId && (!localToken || !isChunkSha256(sha256))) return null;
  const lateAttempt = !task.remoteSourceId && isAttemptId(attemptId) ? attemptId : null;
  // Init and an opted-in handoff can precede the digest. Only their matching
  // local attempt can bind it. Regular tickets always stay hash-bound.
  const bindingAttempt = index === 0 || ticket.startsWith(PIPELINE_PREFIX) ? lateAttempt : null;
  const now = Date.now();
  // Local ingress starts with the reservation. Recover its issue time from the
  // old lease before replacing it, including for a ticket carried by a receipt.
  // A paced handoff may be issued before ingress is allowed. Never credit
  // time spent waiting for the previous interval towards this one.
  // Remote range transfers start only when this Worker consumes the permit.
  const consume = db.prepare(`UPDATE telegram_channel_permits SET
    ticket=?, sending=1, until_ms=?, sha256=?,
    next_start_ms=(CASE WHEN ? THEN ? ELSE MAX(next_start_ms, MIN(?, until_ms - ?)) END) + ?
    WHERE chat_id=? AND upload_id=? AND chunk_index=? AND ticket=? AND sending=0 AND next_start_ms<=?
    AND (sha256=? OR (sha256=? AND attempt=?))
    AND (until_ms>? OR (attempt=? AND until_ms>0 AND until_ms>?))
    AND EXISTS (SELECT 1 FROM telegram_upload_sessions s WHERE s.upload_id=? AND s.chat_id=?
      AND s.owner_id=? AND s.next_index=? AND ${openSession})
    AND NOT EXISTS (SELECT 1 FROM telegram_upload_cooldowns WHERE chat_id=? AND until_ms>?)
    RETURNING ticket, next_start_ms AS nextStartAt`)
    .bind(localToken ?? ticket, now + SENDING_LEASE_MS, sha256,
      Number(Boolean(task.remoteSourceId)), now, now, RESERVATION_MS, TELEGRAM_SEND_SPACING_MS,
      chat, uploadId, index, ticket, now, sha256, DIGEST_PENDING, bindingAttempt,
      now, lateAttempt, now - (LOCAL_INGRESS_DEADLINE_MS - RESERVATION_MS),
      uploadId, chat, ownerId, index, chat, now);
  // Range must validate its origin response before installing a send guard.
  if (task.remoteSourceId) return consume.first();

  // Rotate even an unexpired ticket. If two requests present the same reservation,
  // only the winning UPDATE can expose its private token to the following INSERT.
  const [lease, guard] = await db.batch([consume, telegramSendGuard(db, task, index, localToken)]);
  if (!lease?.success || !guard?.success || (guard.meta?.changes !== 0 && guard.meta?.changes !== 1)) {
    throw new Error('Telegram admission unavailable');
  }
  if (lease.meta.changes === 0 && guard.meta.changes === 0) return null;
  const row = lease.results?.[0];
  if (lease.meta.changes !== 1 || row?.ticket !== localToken || !Number.isSafeInteger(row.nextStartAt)) {
    throw new Error('Unconfirmed Telegram admission');
  }
  return { ...row, armed: guard.meta.changes === 1 };
}

export function releasePermit(db, chat, ticket) {
  return db.prepare('UPDATE telegram_channel_permits SET until_ms=0 WHERE chat_id=? AND ticket=? AND until_ms>0')
    .bind(chat, ticket);
}

export function releaseUploadPermit(db, uploadId) {
  return db.prepare('UPDATE telegram_channel_permits SET until_ms=0 WHERE upload_id=? AND until_ms>0')
    .bind(uploadId);
}

async function writeReceipt(db, task, index, ticket, receipt, nextSha, uploadedAt, pacedStartAt, pipeline) {
  const { uploadId, telegramChatId: chat } = task;
  // D1 batch is transactional. A fenced INSERT produces zero rows; the cursor can
  // advance only for the exact Telegram message inserted by this operation.
  const statements = [
    db.prepare(`INSERT INTO upload_parts(upload_id,chunk_index,part_number,etag,size,uploaded_at,expires_at,sha256)
      SELECT s.upload_id,?,?,?,?,?,s.expires_at,? FROM telegram_upload_sessions s
      JOIN telegram_channel_permits p ON p.chat_id=s.chat_id AND p.upload_id=s.upload_id
      WHERE s.upload_id=? AND s.next_index=? AND ${openSession}
      AND p.chunk_index=? AND p.ticket=? AND p.sending=1 AND p.until_ms>?`)
      .bind(index, index + 1, receipt.etag, receipt.size, uploadedAt, receipt.sha256, uploadId, index, index, ticket, Date.now()),
    db.prepare(`UPDATE telegram_upload_sessions SET next_index=next_index+1, expires_at=unixepoch()+86400 WHERE upload_id=? AND next_index=?
      AND EXISTS (SELECT 1 FROM upload_parts WHERE upload_id=? AND chunk_index=? AND etag=?)`)
      .bind(uploadId, index, uploadId, index, receipt.etag),
  ];
  // Only hand the channel back to a lone active upload. An abandoned
  // session can disable this shortcut until expiry without blocking prepare.
  // Opted-in clients can hold the ticket during the remaining spacing window.
  // The persisted next_start_ms and the 15s reservation lifetime stay intact.
  const now = Date.now();
  let nextTicket;
  const expires = now + RESERVATION_MS;
  const canOffer = index + 1 < task.totalChunks &&
    (task.remoteSourceId ? nextSha === '' : isChunkSha256(nextSha) || (pipeline && nextSha === null));
  if (canOffer) {
    nextTicket = (pipeline ? PIPELINE_PREFIX : '') + crypto.randomUUID();
    statements.push(db.prepare(`UPDATE telegram_channel_permits
      SET chunk_index=?,ticket=?,sha256=?,sending=0,until_ms=?
      WHERE chat_id=? AND ticket=? AND sending=1 AND until_ms>? AND next_start_ms<=?
      AND EXISTS (SELECT 1 FROM telegram_upload_sessions s WHERE s.upload_id=? AND s.next_index=? AND ${openSession})
      AND EXISTS (SELECT 1 FROM upload_parts WHERE upload_id=? AND chunk_index=? AND etag=?)
      AND ${noOtherActiveUpload}
      AND NOT EXISTS (SELECT 1 FROM telegram_upload_cooldowns WHERE chat_id=? AND until_ms>?)`)
      .bind(index + 1, nextTicket, nextSha ?? DIGEST_PENDING, expires, chat, ticket, now, Math.max(now, pacedStartAt), uploadId, index + 1,
        uploadId, index, receipt.etag, chat, uploadId, chat, now));
  }
  // Cursor and receipt become authoritative atomically. A fenced/zero-row
  // write MUST NOT clear the pending witness.
  statements.push(db.prepare(`DELETE FROM telegram_upload_guards WHERE guard_key=? AND lease_token=?
    AND EXISTS (SELECT 1 FROM upload_parts WHERE upload_id=? AND chunk_index=? AND etag=?)`)
    .bind(sendKey(uploadId), ticket, uploadId, index, receipt.etag));
  statements.push(releasePermit(db, chat, ticket));
  const [insert, , handoff] = await db.batch(statements);
  const at = Date.now();
  return {
    saved: insert.meta.changes === 1,
    nextPermit: canOffer && handoff.meta.changes === 1
      ? { chunkIndex: index + 1, ticket: nextTicket, validForMs: Math.max(0, expires - at),
          ...(pacedStartAt > at ? { waitMs: pacedStartAt - at } : {}) }
      : undefined,
  };
}

// Recovery only, never on a normal successful commit. A lost D1 acknowledgement
// is not proof that the transaction failed. Match this exact upstream message and
// the advanced cursor before confirming a part without a batch acknowledgement.
async function hasCommittedTelegramReceipt(db, task, index, receipt) {
  return Boolean(await db.prepare(`SELECT 1 FROM upload_parts p
    JOIN telegram_upload_sessions s ON s.upload_id=p.upload_id
    WHERE s.upload_id=? AND s.owner_id=? AND s.chat_id=? AND s.next_index>? AND ${openSession}
    AND p.chunk_index=? AND p.etag=? AND p.size=? AND p.sha256 IS ?`)
    .bind(task.uploadId, task.ownerId, task.telegramChatId, index, index,
      receipt.etag, receipt.size, receipt.sha256).first());
}

/**
 * Commit a Telegram receipt and optionally reserve the next local part.
 * @param {any} db D1 binding
 * @param {any} task Validated upload contract
 * @param {number} index Zero-based part index
 * @param {string} ticket Consumed channel ticket
 * @param {{etag:string, size:number, sha256:string|null}} receipt Verified part
 * @param {string|null} nextSha Next digest, empty for Range, or null
 * @param {number} [pacedStartAt] Earliest send time from consumePermit for opted-in local uploads
 * @param {boolean} [pipeline] Permit the same local attempt to wait for this handoff
 * @returns {Promise<{saved:boolean, nextPermit?:{chunkIndex:number, ticket:string, validForMs:number, waitMs?:number}}>}
 */
export async function commitReceipt(db, task, index, ticket, receipt, nextSha, pacedStartAt = 0, pipeline = false) {
  const uploadedAt = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await writeReceipt(db, task, index, ticket, receipt, nextSha, uploadedAt, pacedStartAt, pipeline).catch(() => null);
    if (result?.saved) return result;
    if (await hasCommittedTelegramReceipt(db, task, index, receipt).catch(() => false)) return { saved: true };
    // A completed batch with zero inserts was fenced. Only an ambiguous D1
    // failure merits another write, which rechecks the live lease and session.
    if (result) break;
  }
  return { saved: false };
}

/**
 * D1 is authoritative on this route. The query aliases one-based part_number;
 * no KV fallback or success inference from a pending ticket.
 * @typedef {import('./core-contracts.js').TelegramPartReceipt} TelegramPartReceipt
 * @typedef {{DB: {prepare: (sql: string) => {bind: (uploadId: string) => {all: () => Promise<{results: TelegramPartReceipt[]}>}}}}} TelegramReceiptBindings
 */
/**
 * @param {TelegramReceiptBindings} env
 * @param {string} uploadId
 * @returns {Promise<TelegramPartReceipt[]>}
 */
export async function listTelegramReceipts(env, uploadId) {
  const result = await env.DB.prepare(`SELECT part_number AS partNumber,size,etag,sha256
    FROM upload_parts WHERE upload_id=? ORDER BY chunk_index`).bind(uploadId).all();
  return result.results;
}
