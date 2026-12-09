import {
  consumePermit, releasePermit, commitReceipt, TELEGRAM_SEND_SPACING_MS,
} from './telegram-permit.js';
import { encodeTelegramPartRef } from './chunk-state.js';
import { buildTelegramBotApiUrl, pickTelegramFileId } from './telegram.js';
import { recordTelegramCooldown, telegramRetryAfter, telegramRateLimitResponse } from './telegram-cooldown.js';
import { discardUnconfirmedTelegramPart } from './telegram-upload-state.js';
import { envValue } from './env-config.js';

// The send permit lasts 270s. Allow up to 240s for the transfer and leave
// the remaining time for teardown and recording the receipt in D1.
const TRANSFER_TIMEOUT_MS = 240_000;
const REPLY_TIMEOUT_MS = 45_000;

export async function transferTelegramPart(context, task, index, size, sha256, getSource, timing) {
  const { request, env } = context;
  timing.uploadId = task.uploadId;
  timing.chunkIndex = index;
  const offered = request.headers.get('X-Upload-Permit');
  const chat = task.telegramChatId;
  if (chat !== envValue(env, 'TG_CHAT_ID')) return Response.json({ code: 'TG_CHAT_CHANGED' }, { status: 409 });
  const permit = offered ? await consumePermit(env.DB, task, index, offered, sha256 || '',
    request.headers.get('X-Telegram-Upload-Attempt')) : null;
  if (!permit) return Response.json({ code: 'PREPARE_REQUIRED', retryable: true }, { status: 409 });
  const { ticket, nextStartAt } = permit;
  // Pre-register waitUntil before streaming so Cloudflare Workers keeps the
  // isolate alive to release the D1 permit even when the client aborts mid-chunk.
  let finishTransfer;
  const transferLifecycle = new Promise((resolve) => { finishTransfer = resolve; });
  context.waitUntil?.(transferLifecycle);

  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = () => { timedOut = true; abort(); };
  const endsAt = Date.now() + TRANSFER_TIMEOUT_MS;
  let timer = setTimeout(timeout, TRANSFER_TIMEOUT_MS);
  let awaitingReply = false;
  const startReplyTimeout = () => {
    if (awaitingReply || ctrl.signal.aborted) return;
    awaitingReply = true;
    timing?.phase('telegramReply');
    clearTimeout(timer);
    timer = setTimeout(timeout, Math.min(REPLY_TIMEOUT_MS, Math.max(0, endsAt - Date.now())));
  };
  let saved = false, messageId;
  const unconfirmedReceipt = () => Response.json({
    code: 'TG_PART_RECEIPT_UNCONFIRMED', error: 'Telegram 已接收分片，但存储回执未确认；请检查上传状态后续传',
    retryable: false,
  }, { status: 409 });
  try {
    if (request.signal.aborted) abort();
    ctrl.signal.throwIfAborted();
    const source = await getSource(ctrl.signal);
    ctrl.signal.throwIfAborted();
    // 单路原生流式转发：正文只经过一次 FixedLengthStream（multipart 包装），
    // 由 pipeTo 在运行时内部完成搬运，字节不进入 JS 堆。X-Chunk-SHA256 仅作为
    // 回执写入 D1，供 complete 阶段比对；长度由 FixedLengthStream 精确约束，
    // 传输完整性由 HTTPS + Telegram 侧 file_size 保障。
    timing?.phase('storage');
    const { response, data } = await sendTelegramFileStreaming(buildTelegramBotApiUrl(env, 'sendDocument'),
      chat, task.uploadId + '.part' + index, source, size, ctrl, startReplyTimeout);
    if (response.status === 429) {
      const seconds = await recordTelegramCooldown(env, chat, telegramRetryAfter(response, data));
      return telegramRateLimitResponse(seconds);
    }
    messageId = data?.result?.message_id;
    const fileId = pickTelegramFileId(data);
    const actualSize = data?.result?.document?.file_size;
    if (!response.ok || !data?.ok || !fileId || !messageId || (actualSize != null && actualSize !== size)) {
      const transient = response.status >= 500 || response.ok || response.status === 408;
      return Response.json({ code: transient ? 'TG_PART_RETRY' : 'TG_PART_FAILED',
        upstreamStatus: response.status, retryable: transient }, { status: transient ? 503 : 422 });
    }
    const receipt = { etag: encodeTelegramPartRef(fileId, messageId), size, sha256: sha256 || null };
    timing?.phase('receipt');
    const nextHeader = request.headers.get('X-Telegram-Next-Part');
    const nextSha = task.remoteSourceId && nextHeader === 'range' ? '' : nextHeader;
    const committed = await commitReceipt(env.DB, task, index, ticket, receipt, nextSha);
    saved = committed.saved;
    if (!saved) {
      timing.failure = 'receipt_unconfirmed';
      return unconfirmedReceipt();
    }
    // Report the remaining part of the pacing window already written.
    // This is not a reservation: the next prepare still enforces live channel state.
    const nextPrepareWaitMs = Math.max(0, Math.min(TELEGRAM_SEND_SPACING_MS, nextStartAt - Date.now()));
    return Response.json({ success: true, partNumber: index + 1, chunkIndex: index, ...receipt, nextPermit: committed.nextPermit,
      ...(index + 1 < task.totalChunks ? { nextPrepareWaitMs } : {}),
    });
  } catch (error) {
    if (error.code === 'CHUNK_BYTES_MISMATCH') {
      return Response.json(
        { error: '分片实际字节数与 Content-Length 不一致', code: 'CHUNK_BYTES_MISMATCH' },
        { status: 400 }
      );
    }
    if (error.status) throw error; // Preserve Range source validation errors.
    timing.failure = timedOut
      ? 'transfer_timeout'
      : ctrl.signal.aborted ? 'transfer_interrupted' : 'transfer_unknown';
    return Response.json({ code: 'TG_PART_RETRY', retryable: true, ...(timedOut ? { timedOut: true } : {}) }, { status: 503 });
  } finally {
    try {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', abort);
      abort();
      if (!saved) {
        const cleanup = Promise.resolve().then(() => releasePermit(env.DB, chat, ticket).run()).catch(() => {
          console.warn('Telegram send permit release failed');
        });
        context.waitUntil?.(cleanup);
        await cleanup;
        if (messageId) {
          const job = discardUnconfirmedTelegramPart(env, task.uploadId, index, task, chat, messageId);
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
  startReplyTimeout, field = 'document', contentType = 'application/octet-stream') {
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
  const requestSettled = ignoreRejection(fetch(sendUrl, {
    method: 'POST',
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
  // "Attempt to write too many bytes..."，可在此捕获并映射 400；不足时
  // close() 不抛错，错误只落在 readable（fetch）一侧且被运行时折叠成
  // "Network connection lost"，零拷贝下无法与真正的断连区分，按 503 重试。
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
