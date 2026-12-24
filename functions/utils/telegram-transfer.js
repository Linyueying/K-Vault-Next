// @ts-check
import {
  consumePermit, releasePermit, commitReceipt, armTelegramSend, clearTelegramSend, pendingTelegramSendResponse, telegramResultUnknown,
  TELEGRAM_SEND_SPACING_MS, waitForTelegramHandoff,
} from './telegram-permit.js';
import { encodeTelegramPartRef } from './chunk-state.js';
import { buildTelegramBotApiUrl } from './telegram.js';
import { recordTelegramCooldown, telegramRetryAfter, telegramRateLimitResponse } from './telegram-cooldown.js';
import { discardUnconfirmedTelegramPart } from './telegram-upload-state.js';
import { envValue } from './env-config.js';

// The send permit lasts 270s. Allow up to 240s for the transfer and leave
// the remaining time for teardown and recording the receipt in D1.
const TRANSFER_TIMEOUT_MS = 240_000;
const REPLY_TIMEOUT_MS = 45_000;

// Both cleanup writes match the original ticket. Repeating one after a lost
// D1 acknowledgement cannot release a newer sender or dispatch another POST.
async function releaseWithRetry(statement, warning) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await statement().run();
      if (result.success !== false) return;
    } catch { /* retry once, including failures while preparing the statement */ }
  }
  console.warn(warning);
}

export async function transferTelegramPart(context, task, index, size, sha256, getSource, timing) {
  const { request, env } = context;
  const attempt = request.headers.get('X-Telegram-Upload-Attempt');
  const pipeline = !task.remoteSourceId && request.headers.get('X-Telegram-Pipeline') === '1';
  let offered = request.headers.get('X-Upload-Permit');
  const chat = task.telegramChatId;
  if (chat !== envValue(env, 'TG_CHAT_ID')) return Response.json({ code: 'TG_CHAT_CHANGED' }, { status: 409 });
  const prepareRequired = async (localConflict = false) => {
    const pending = await pendingTelegramSendResponse(env.DB, task.uploadId, task.ownerId);
    // Only simultaneous contenders saw the same unused ticket. Later retries
    // still see TG_TASK_BUSY, and TG_RESULT_UNKNOWN always stops retries.
    if (pending && !(localConflict && task.hadTelegramReservation && pending.status === 503)) return pending;
    return Response.json({ code: 'PREPARE_REQUIRED', retryable: true }, { status: 409 });
  };
  if (!offered && pipeline) {
    offered = await waitForTelegramHandoff(env.DB, task, index, sha256, attempt, request.signal);
  }
  if (!offered) return prepareRequired();
  // A private token lets the pre-dispatch cleanup target only this request,
  // even if the acknowledgement of the local D1 batch is lost.
  const localToken = task.remoteSourceId ? null : crypto.randomUUID();
  let ticket = null, nextStartAt;
  // Pre-register waitUntil before streaming so Cloudflare Workers keeps the
  // isolate alive to release the D1 permit even when the client aborts mid-chunk.
  /** @type {() => void} */
  let finishTransfer;
  /** @type {Promise<void>} */
  const transferLifecycle = new Promise((resolve) => { finishTransfer = resolve; });
  context.waitUntil?.(transferLifecycle);

  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = () => { timedOut = true; abort(); };
  let endsAt, timer;
  let awaitingReply = false;
  const startReplyTimeout = () => {
    if (awaitingReply || ctrl.signal.aborted) return;
    awaitingReply = true;
    // The multipart writer has closed or Telegram has already returned an
    // error status. Keep reading the receipt / FloodWait under waitUntil even
    // if the browser disconnects. The reply and transfer deadlines still apply.
    request.signal.removeEventListener('abort', abort);
    timing?.phase('telegramReply');
    clearTimeout(timer);
    timer = setTimeout(timeout, Math.min(REPLY_TIMEOUT_MS, Math.max(0, endsAt - Date.now())));
  };
  let saved = false, messageId, source;
  let arming = false, dispatched = false, rejected = false;
  async function beforeDispatch() {
    arming = true;
    if (!localToken && !await armTelegramSend(env.DB, task, index, ticket)) {
      arming = false; // Zero rows: this invocation never owned the existing fence.
      /** @type {Error & {code?: "PREPARE_REQUIRED"}} */
      const stale = new Error('Re-check Telegram permit');
      stale.code = 'PREPARE_REQUIRED';
      throw stale;
    }
    ctrl.signal.throwIfAborted();
    dispatched = true;
  }
  const unknown = () => telegramResultUnknown(task.uploadId, index);
  try {
    if (request.signal.aborted) abort();
    ctrl.signal.throwIfAborted();
    ticket = localToken;
    arming = Boolean(localToken);
    const permit = await consumePermit(env.DB, task, index, offered, sha256 || '', attempt, localToken);
    if (!permit) {
      arming = false;
      ticket = null;
      return prepareRequired(Boolean(localToken));
    }
    ({ ticket, nextStartAt } = permit);
    if (localToken && !permit.armed) {
      arming = false;
      return prepareRequired();
    }
    ctrl.signal.throwIfAborted();
    endsAt = Date.now() + TRANSFER_TIMEOUT_MS;
    timer = setTimeout(timeout, TRANSFER_TIMEOUT_MS);
    source = await getSource(ctrl.signal);
    ctrl.signal.throwIfAborted();
    // 单路原生流式转发：正文只经过一次 FixedLengthStream（multipart 包装），
    // 由 pipeTo 在运行时内部完成搬运，字节不进入 JS 堆。X-Chunk-SHA256 仅作为
    // 回执写入 D1，供 complete 阶段比对；长度由 FixedLengthStream 精确约束，
    // 传输完整性由 HTTPS + Telegram 侧 file_size 保障。
    timing?.phase('storage');
    const { response, data } = await sendTelegramFileStreaming(buildTelegramBotApiUrl(env, 'sendDocument'),
      chat, task.uploadId + '.part' + index, source, size, ctrl, startReplyTimeout,
      'document', 'application/octet-stream', beforeDispatch);
    // A verified client rejection is different from an upstream gateway
    // timeout/5xx, an invalid 2xx, or a broken response body.
    if (data?.ok === false && data.result == null && response.status >= 400 && response.status < 500 && response.status !== 408 &&
        (data.error_code === undefined || data.error_code === response.status)) {
      rejected = true;
      if (response.status === 429) {
        const seconds = await recordTelegramCooldown(env, chat, telegramRetryAfter(response, data));
        return telegramRateLimitResponse(seconds);
      }
      return Response.json({ code: 'TG_PART_FAILED', upstreamStatus: response.status, retryable: false }, { status: 422 });
    }
    const upstream = data?.result;
    // Only use a message locator from an affirmative Bot API reply for
    // compensation. A malformed/error response is not authorization to delete.
    if (response.ok && data?.ok === true && Number.isSafeInteger(upstream?.message_id) && upstream.message_id > 0 &&
        (upstream.chat?.id == null || String(upstream.chat.id) === chat || chat.startsWith('@') &&
          ('@' + String(upstream.chat.username || '')).toLowerCase() === chat.toLowerCase())) {
      messageId = upstream.message_id;
    }
    const fileId = upstream?.document?.file_id;
    const actualSize = upstream?.document?.file_size;
    if (!messageId || typeof fileId !== 'string' || !fileId.trim() || (actualSize != null && actualSize !== size)) {
      timing.failure = 'transfer_unknown';
      return unknown();
    }
    const receipt = { etag: encodeTelegramPartRef(fileId, messageId), size, sha256: sha256 || null };
    timing?.phase('receipt');
    const nextHeader = request.signal.aborted ? null : request.headers.get('X-Telegram-Next-Part');
    const nextSha = task.remoteSourceId && nextHeader === 'range' ? '' : nextHeader;
    const paced = !task.remoteSourceId && request.headers.get('X-Telegram-Paced-Permit') === '1';
    const committed = await commitReceipt(env.DB, task, index, ticket, receipt, nextSha, paced ? nextStartAt : 0,
      pipeline && !request.signal.aborted);
    saved = committed.saved;
    if (!saved) {
      timing.failure = 'receipt_unconfirmed';
      return unknown();
    }
    // Report the remaining part of the pacing window already written.
    // The legacy hint alone never grants permission to send.
    const nextPrepareWaitMs = Math.max(0, Math.min(TELEGRAM_SEND_SPACING_MS, nextStartAt - Date.now()));
    return Response.json({ success: true, partNumber: index + 1, chunkIndex: index, ...receipt, nextPermit: committed.nextPermit,
      ...(index + 1 < task.totalChunks ? { nextPrepareWaitMs } : {}),
    });
  } catch (error) {
    if (error.code === 'PREPARE_REQUIRED' && !dispatched) {
      return prepareRequired();
    }
    if (error.code === 'CHUNK_BYTES_MISMATCH') {
      if (dispatched) return telegramResultUnknown(task.uploadId, index, error.code);
      return Response.json(
        { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
        { status: 400 }
      );
    }
    if (!dispatched && error.status) throw error; // Preserve Range source validation errors.
    timing.failure = timedOut
      ? 'transfer_timeout'
      : ctrl.signal.aborted ? 'transfer_interrupted' : 'transfer_unknown';
    if (dispatched) return unknown();
    return Response.json({ code: 'TG_PART_RETRY', retryable: true, ...(timedOut ? { timedOut: true } : {}) }, { status: 503 });
  } finally {
    try {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
      abort();
      // The bytes may have reached Telegram even when fetch rejected. Never
      // unlock that part on timeout, disconnect or receipt persistence failure.
      // Releasing the channel is independent: other uploads must still run.
      if (!dispatched && source) void source.cancel().catch(() => {});
      if (arming && (!dispatched || rejected)) {
        await releaseWithRetry(() => clearTelegramSend(env.DB, task.uploadId, ticket),
          'Telegram part send fence release unconfirmed');
      }
      if (!saved && ticket) {
        const cleanup = releaseWithRetry(() => releasePermit(env.DB, chat, ticket),
          'Telegram send permit release failed');
        context.waitUntil?.(cleanup);
        await cleanup;
        if (messageId) {
          const job = discardUnconfirmedTelegramPart(env, task.uploadId, index, task, chat, messageId, { sendTicket: ticket });
          if (context.waitUntil) context.waitUntil(job);
          else await job;
        }
      }
    } finally {
      finishTransfer();
    }
  }
}

// FixedLengthStream 在“实际写入字节数与声明长度不符”时抛出的错误文案。
// 与 R2 侧 chunk.js 的判定保持一致，统一归一化为 CHUNK_BYTES_MISMATCH。
const FIXED_LENGTH_ERROR = /fixedlengthstream|exceeded|ended prematurely|expected[\s\S]*bytes|short write/i;

function asBytesMismatch(error) {
  if (error?.code === 'CHUNK_BYTES_MISMATCH') return error;
  if (!FIXED_LENGTH_ERROR.test(String(error?.message || error || ''))) return error;
  /** @type {Error & {code?: "CHUNK_BYTES_MISMATCH"}} */
  const mismatch = new Error('CHUNK_BYTES_MISMATCH');
  mismatch.code = 'CHUNK_BYTES_MISMATCH';
  return mismatch;
}

// 立即挂上空 catch，保证任何并发分支都不会产生 Unhandled Rejection；
// 返回原始 promise，正常路径仍可 await 到 rejection。
function ignoreRejection(promise) {
  promise.catch(() => {});
  return promise;
}

export async function sendTelegramFileStreaming(sendUrl, tgChatId, partName, bodyStream, contentLength, controller,
  startReplyTimeout, field = 'document', contentType = 'application/octet-stream', beforeDispatch) {
  const signal = controller?.signal;
  const boundary = `----kvaulttg${crypto.randomUUID().replace(/-/g, '')}`;
  const safePartName = String(partName || 'chunk.bin').replace(/["\\\r\n]/g, '_');
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="chat_id"\r\n\r\n` +
    `${tgChatId}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${field}"; filename="${safePartName}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  );
  const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
  const totalBytes = headerBytes.byteLength + contentLength + footerBytes.byteLength;
  if (signal?.aborted) throw signal.reason || new Error('aborted');

  const fixedStream = new FixedLengthStream(totalBytes);

  // 先发起 fetch，让 readable 立即有消费者；否则头部小写入可能因背压等待。
  if (beforeDispatch) await beforeDispatch();
  const requestSettled = ignoreRejection(fetch(sendUrl, {
    method: 'POST',
    ...(beforeDispatch ? { redirect: 'manual' } : {}), // Don't replay a fenced POST on a 307/308.
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(totalBytes),
    },
    body: fixedStream.readable,
    ...(signal ? { signal } : {}),
  }));

  // 正文用原生 pipeTo 搬运：字节停留在底层流，不进入 JS 堆。
  // preventClose 保留 writable，正文结束后继续写 multipart 尾并 close。
  // 长度由 FixedLengthStream 校验：超量会在 write() 侧抛
  // "Attempt to write too many bytes..."，可在此捕获长度错误；不足时
  // close() 不抛错，错误只落在 readable（fetch）一侧且被运行时折叠成
  // "Network connection lost"，无法与真正的断连区分；已发起的分片保留待核对记录。
  let pipeError = null;
  const pipeWork = (async () => {
    const head = fixedStream.writable.getWriter();
    try {
      await head.write(headerBytes);
    } finally {
      head.releaseLock();
    }
    try {
      await bodyStream.pipeTo(fixedStream.writable, {
        preventClose: true,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw asBytesMismatch(error);
    }
    const tail = fixedStream.writable.getWriter();
    try {
      await tail.write(footerBytes);
      await tail.close();
      startReplyTimeout();
    } catch (error) {
      throw asBytesMismatch(error);
    } finally {
      tail.releaseLock();
    }
  })();
  const pipeSettled = ignoreRejection(pipeWork);
  let headersReceived = false;
  requestSettled.then(() => { headersReceived = true; }, () => {});
  // 长度不足时 close() 本身不抛错，错误只会出现在 readable（即 fetch）一侧，
  // 因此两边的 rejection 都要留档，优先采信带 CHUNK_BYTES_MISMATCH 的那一侧。
  // 客户端断开导致入站流异常时，若上游响应头尚未到达则立刻 abort 出站请求，
  // 避免在 request.signal 未触发的边缘场景下一直挂到 TRANSFER_TIMEOUT_MS。
  pipeWork.catch((error) => {
    pipeError = error;
    queueMicrotask(() => {
      if (!headersReceived) {
        try { controller?.abort(); } catch { /* 已 abort */ }
      }
    });
  });

  // 任一侧失败、超时或上游提前返回：abort 出站请求，并尝试取消两端流以
  // 解除背压等待。已加锁的一侧 cancel 会 reject，用 allSettled 统一吸收。
  // 注意：abort/cancel 不携带自定义 Error reason —— 运行时会把该 reason
  // 抛进请求体管道并记为 Uncaught，改用平台标准 DOMException 更干净。
  const teardown = async () => {
    try { controller?.abort(); } catch { /* 已 abort */ }
    const draining = Promise.allSettled([
      Promise.resolve().then(() => bodyStream.cancel()),
      Promise.resolve().then(() => fixedStream.readable.cancel()),
      pipeSettled,
    ]);
    // 管道若仍未结算，最多再等 2s；其 rejection 已被 ignoreRejection 吸收。
    let timer;
    const grace = new Promise((resolve) => { timer = setTimeout(resolve, 2000); });
    try {
      await Promise.race([draining, grace]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const response = await requestSettled;
    // 2xx 也必须等正文完整写入并关闭，避免回执早于实际落盘。
    if (response.ok) await pipeSettled;
    else startReplyTimeout();
    // 429 can arrive before Telegram consumes the body. Read retry_after
    // before aborting the request, which would also cancel the response stream.
    const data = await response.json().catch(() => null);
    if (!response.ok) await teardown();
    else if (!data) signal.throwIfAborted();
    return { response, data };
  } catch (error) {
    await teardown();
    const fromPipe = asBytesMismatch(pipeError);
    throw fromPipe?.code === 'CHUNK_BYTES_MISMATCH' ? fromPipe : asBytesMismatch(error);
  }
}
