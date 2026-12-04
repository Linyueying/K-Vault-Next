import { consumePermit, releasePermit, commitReceipt } from './telegram-permit.js';
import { encodeTelegramPartRef } from './chunk-state.js';
import { buildTelegramBotApiUrl, pickTelegramFileId } from './telegram.js';
import { telegramRetryAfter, telegramRateLimitResponse } from './telegram-cooldown.js';
import { discardUnconfirmedTelegramPart } from './telegram-upload-state.js';
import { envValue } from './env-config.js';

export async function transferTelegramPart(context, task, index, size, sha256, getSource, timing) {
  const { request, env } = context;
  timing.uploadId = task.uploadId;
  timing.chunkIndex = index;
  const ticket = request.headers.get('X-Upload-Permit');
  const chat = task.telegramChatId;
  if (chat !== envValue(env, 'TG_CHAT_ID')) return Response.json({ code: 'TG_CHAT_CHANGED' }, { status: 409 });
  if (!ticket || !await consumePermit(env.DB, chat, task.uploadId, index, ticket, sha256 || '')) {
    return Response.json({ code: 'PREPARE_REQUIRED', retryable: true }, { status: 409 });
  }

  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  let idleTimer;
  const progress = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(abort, 40000);
  };
  const deadline = setTimeout(abort, 250000);
  let saved = false, messageId;
  try {
    if (request.signal.aborted) abort();
    ctrl.signal.throwIfAborted();
    progress();
    const source = await getSource(ctrl.signal);
    ctrl.signal.throwIfAborted();
    // 单路流式转发：正文只经过一次 FixedLengthStream（multipart 包装），
    // 不做 DigestStream 摘要分流、不 tee、不整片缓冲。X-Chunk-SHA256 仅作为
    // 回执写入 D1，供 complete 阶段比对；长度由 FixedLengthStream 精确约束，
    // 传输完整性由 HTTPS + Telegram 侧 file_size 保障。
    timing?.phase('storage');
    const response = await sendTelegramDocumentStreaming(buildTelegramBotApiUrl(env, 'sendDocument'),
      chat, task.uploadId + '.part' + index, source, size, ctrl, progress);
    const data = await response.json().catch(() => null);
    if (response.status === 429) {
      const seconds = telegramRetryAfter(response, data);
      await env.DB.prepare(`INSERT INTO telegram_upload_cooldowns(chat_id,until_ms) VALUES (?,?)
        ON CONFLICT(chat_id) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)`)
        .bind(chat, Date.now() + seconds * 1000).run();
      return telegramRateLimitResponse(seconds);
    }
    messageId = data?.result?.message_id;
    const fileId = pickTelegramFileId(data);
    if (!response.ok || !data?.ok || !fileId || !messageId) {
      const transient = response.status >= 500 || response.ok || response.status === 408;
      return Response.json({ code: transient ? 'TG_PART_RETRY' : 'TG_PART_FAILED',
        upstreamStatus: response.status, retryable: transient }, { status: transient ? 503 : 422 });
    }
    const receipt = { etag: encodeTelegramPartRef(fileId, messageId), size, sha256: sha256 || null };
    timing?.phase('receipt');
    saved = await commitReceipt(env.DB, task, index, ticket, receipt);
    if (!saved) return Response.json({ code: 'PREPARE_REQUIRED', retryable: true }, { status: 409 });
    return Response.json({ success: true, partNumber: index + 1, chunkIndex: index, ...receipt });
  } catch (error) {
    if (error.code === 'CHUNK_BYTES_MISMATCH') {
      return Response.json({ code: 'CHUNK_CONTENT_MISMATCH' }, { status: 400 });
    }
    if (error.status) throw error; // Preserve Range source validation errors.
    timing.failure = ctrl.signal.aborted ? 'transfer_interrupted' : 'transfer_unknown';
    return Response.json({ code: 'TG_PART_RETRY', retryable: true }, { status: 503 });
  } finally {
    clearTimeout(deadline);
    clearTimeout(idleTimer);
    request.signal.removeEventListener('abort', abort);
    abort();
    if (!saved) {
      const cleanup = releasePermit(env.DB, chat, ticket).run();
      context.waitUntil?.(cleanup);
      try { await cleanup; } finally {
        if (messageId) {
          const job = discardUnconfirmedTelegramPart(env, task.uploadId, index, task, chat, messageId);
          if (context.waitUntil) context.waitUntil(job);
          else await job;
        }
      }
    }
  }
}

async function sendTelegramDocumentStreaming(sendUrl, tgChatId, partName, bodyStream, contentLength, controller, onProgress) {
  const signal = controller?.signal;
  const boundary = `----kvaulttg${crypto.randomUUID().replace(/-/g, '')}`;
  const safePartName = String(partName || 'chunk.bin').replace(/["\\\r\n]/g, '_');
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="chat_id"\r\n\r\n` +
    `${tgChatId}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="document"; filename="${safePartName}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`
  );
  const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
  const totalBytes = headerBytes.byteLength + contentLength + footerBytes.byteLength;
  const fixedStream = new FixedLengthStream(totalBytes);
  const writer = fixedStream.writable.getWriter();
  const reader = bodyStream.getReader();
  let pumpError;
  let upstreamRespondedEarly = false;
  const stopPump = (reason) => {
    void reader.cancel(reason).catch(() => {});
    void writer.abort(reason).catch(() => {});
  };

  let rejectOnAbort;
  const canceled = new Promise((_, reject) => { rejectOnAbort = reject; });
  const onAbort = () => {
    const reason = signal.reason;
    stopPump(reason);
    rejectOnAbort(reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const pump = (async () => {
    let written = 0;
    try {
      await writer.write(headerBytes);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        written += value.byteLength;
        if (written > contentLength) break;
        await writer.write(value);
        onProgress();
      }
      signal?.throwIfAborted();
      if (written !== contentLength) {
        const error = new Error('CHUNK_BYTES_MISMATCH');
        error.code = 'CHUNK_BYTES_MISMATCH';
        throw error;
      }
      await writer.write(footerBytes);
      await writer.close();
    } catch (error) {
      pumpError = error;
      stopPump(error);
      throw error;
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  })();
  // A failed pump must settle the request even if the outbound fetch is
  // still waiting on Telegram. The hook also cancels the outbound socket.
  const pumpFailed = pump.then(() => canceled, (error) => {
    if (!upstreamRespondedEarly) controller?.abort(error);
    throw error;
  });
  canceled.catch(() => {});

  try {
    if (signal?.aborted) onAbort();
    const response = await Promise.race([canceled, pumpFailed, fetch(sendUrl, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(totalBytes),
      },
      body: fixedStream.readable,
      ...(signal ? { signal } : {}),
    })]);
    // An early 429/5xx may arrive while the client is still supplying bytes.
    // Return it without waiting for a pump that no longer has a consumer.
    if (!response.ok) {
      upstreamRespondedEarly = true;
      stopPump();
      return response;
    }
    await Promise.race([canceled, pump]);
    return response;
  } catch (error) {
    stopPump(error);
    throw pumpError?.code === 'CHUNK_BYTES_MISMATCH'
      ? pumpError : error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
