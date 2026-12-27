// @ts-check
import { emitOperationalEvent } from '../utils/operational-events.js';
import {
  RemoteUploadError, parseRemoteInputUrl, fetchRemote, readRemoteChunks, bufferRemoteFile,
  sleepWithSignal, guestSizeError, remoteSizeError,
} from '../utils/remote-upload-source.js';
import {
  getTelegramCooldownRemainingSec, recordTelegramCooldown, telegramRateLimitResponse, telegramRetryAfter,
} from '../utils/telegram-cooldown.js';
import { normalizeRangeValidator, parseContentRange, sanitizeReferer, RangeFetchError } from '../utils/range-upload-source.js';
import { envValue } from '../utils/env-config.js';
import { persistMirrorMetadata, uploadRecordWriter, UploadShareError } from "../utils/upload-record.js";
import { saveBufferedUpload } from '../utils/buffered-upload.js';
import { canUseTelegramUrlChunking, getRangeChunkedConfig, getRemoteUploadLimit, isUploadBackendConfigured } from '../utils/upload-capabilities.js';
import { normalizeFolderPath } from '../utils/file-list.js';
import {
  buildTelegramDirectLink,
  buildTelegramBotApiUrl,
  buildTelegramDirectId,
  canPublishTelegramDirectUpload,
  TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE,
  deleteTelegramMessagesBatch,
  getTelegramUploadMethodAndField,
  pickTelegramFileId,
  sendTelegramUploadNotice,
  shouldUseSignedTelegramLinks,
  shouldWriteTelegramMetadata,
  SIGNED_LINK_SECRET_MISSING_MESSAGE,
} from "../utils/telegram.js";
import { checkAuthentication, isAuthRequired } from "../utils/auth.js";
import { checkGuestUpload, createGuestAdmission, GuestAdmissionDenied } from "../utils/guest.js";
import { canDiscardUncommittedFile } from "../utils/file-record.js";
import {
  buildShareSummary,
  findShareSlugOwner,
  hasShareOptions,
  parseShareOptions,
  validateShareOptions,
} from "../utils/share-options.js";
import {
  CHUNK_SIZE_TELEGRAM,
  MAX_TOTAL_CHUNKS,
  TELEGRAM_WEB_UPLOAD_LIMIT,
} from "../utils/chunk-limits.js";
import { parseByteLength } from "../utils/download-length.js";

import { findR2Publication, matchesMirrorAttempt } from "../utils/r2-publication.js";
import { retryR2Op } from "../utils/r2-retry.js";

const MB = 1024 * 1024;
const R2_URL_PART_SIZE = 8 * MB;
const R2_URL_UPLOAD_CONCURRENCY = 2;
const SOURCE_IDLE_TIMEOUT = 45_000;
const SOURCE_MAX_DURATION = 5 * 60_000;
const PROBE_TIMEOUT_MS = 12_000;
const STREAM_HEARTBEAT_MS = 8_000;
const TELEGRAM_UPLOAD_TIMEOUT_MS = 55_000;
const PROGRESS_TYPE = "application/x-ndjson";
const AUTO_STORAGE_ORDER = ["r2", "s3", "github", "discord", "huggingface", "webdav", "telegram"];

export async function onRequestPost(context, { adminOnly = false } = {}) {
  const { request, env } = context;

  const auth = await checkAuthentication(context);
  // 仅当「要求认证」且用户真实登录时才视为管理员；未配置认证（开放实例）时
  // 匿名访客应走普通访客上传流程（受每日限额约束、禁止抢占 slug / 发布受保护链接），
  // 而非被当成管理员绕过一切限制。
  const isAdmin = Boolean(auth?.authenticated) && isAuthRequired(env);

  if (adminOnly && !isAdmin) {
    return jsonResponse({ error: "请重新登录后转存", code: "LOGIN_REQUIRED", requireLogin: true }, 401);
  }

  let guestLimit = Infinity;
  if (!isAdmin) {
    const guest = await checkGuestUpload(request, env, 0);
    if (!guest.allowed) return new GuestAdmissionDenied(guest).toResponse();
    guestLimit = guest.maxFileSize;
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (String(body?.action || "").toLowerCase() === "probe") {
    return probeRemoteUrl(context, body, {
      signal: request.signal,
      guestLimit,
      isAuthenticated: isAdmin,
    });
  }

  const shareOptions = readShareOptionsFromRequest(body);
  if (shareOptions) {
    if (!isAdmin) return jsonResponse({ error: "仅有管理员可以设置分享保护。" }, 403);
    if (!env.img_url) return jsonResponse({ error: "当前部署缺少 KV 绑定，无法设置分享保护。" }, 500);
    const error = validateShareOptions(shareOptions);
    if (error) return jsonResponse({ error }, 400);
    if (shareOptions.slug && await findShareSlugOwner(env, shareOptions.slug)) {
      return jsonResponse({ error: "自定义短链标识已被占用。", code: "SLUG_CONFLICT" }, 409);
    }
  }

  const run = (signal, report) => mirrorUrl(context, body, { signal, report, guestLimit, shareOptions, isAdmin });
  if (request.headers.get("Accept")?.split(",").some(value => value.trim() === PROGRESS_TYPE)) {
    return streamMirror(request.signal, run);
  }
  return run(request.signal, () => {});
}

function streamMirror(requestSignal, run) {
  const abort = new AbortController();
  const onDisconnect = () => abort.abort();
  const encoder = new TextEncoder();
  let closed = false;
  let heartbeatTimer = null;
  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  const stream = new ReadableStream({
    start(controller) {
      let storage;
      const streamStartedAt = Date.now();
      let lastEmitAt = streamStartedAt;
      const emit = (event) => {
        lastEmitAt = Date.now();
        controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      const report = (event) => {
        if (event.storage) storage = event.storage;
        // Keep phase changes and the final result even if progress updates back up.
        if (!closed && (event.type !== "progress" || controller.desiredSize > 0)) emit(event);
      };
      // 在写入存储后端（saving/finalizing，可能持续 10~60s）期间定时发送轻量心跳，
      // 防止 Cloudflare / 移动网络 NAT / 代理在快完成时因连接长时间无字节输出而主动断开。
      heartbeatTimer = setInterval(() => {
        if (closed) {
          clearHeartbeat();
          return;
        }
        if (Date.now() - lastEmitAt >= STREAM_HEARTBEAT_MS && controller.desiredSize > 0) {
          try {
            emit({ type: "heartbeat", elapsedMs: Date.now() - streamStartedAt });
          } catch {
            clearHeartbeat();
          }
        }
      }, STREAM_HEARTBEAT_MS);
      requestSignal.addEventListener("abort", onDisconnect, { once: true });
      if (requestSignal.aborted) onDisconnect();
      void (async () => {
        try {
          const response = await run(abort.signal, report);
          const data = await response.json();
          if (!closed) emit({ type: "result", status: response.status, data, storage });
        } catch {
          emitOperationalEvent('upstream_failure', 'url_stream');
          if (!closed) emit({ type: "result", status: 500, data: { error: "转存未能完成" } });
        } finally {
          clearHeartbeat();
          requestSignal.removeEventListener("abort", onDisconnect);
          if (!closed) controller.close();
        }
      })();
    },
    cancel() {
      closed = true;
      clearHeartbeat();
      onDisconnect();
    },
  }, { highWaterMark: 4 });
  return new Response(stream, {
    headers: {
      "Content-Type": PROGRESS_TYPE + "; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "Vary": "Accept",
    },
  });
}

/**
 * Read share options from the request body.
 *
 * Accepts both shapes on purpose: a nested `shareOptions` object (what the
 * current web UI sends, matching the chunked-upload route) and the flat
 * `expires_in` / `slug` / `password` fields (what
 * `/api/v1/upload` and `POST /upload` accept), so existing API clients can use
 * this route without changes.
 *
 * @returns Parsed options, or `null` when nothing was requested.
 */
function readShareOptionsFromRequest(body) {
  const nested = body?.shareOptions;
  const source =
    nested && typeof nested === "object"
      ? nested
      : {
          expires_in: body?.expires_in ?? body?.expiresIn,
          slug: body?.slug ?? body?.shareSlug,
          password: body?.password,
        };

  const options = parseShareOptions(source);
  return hasShareOptions(options) ? options : null;
}

async function probeRemoteUrl(context, body, { signal, guestLimit, isAuthenticated = false }) {
  const { env } = context;
  const probeController = new AbortController();
  const onParentAbort = () => probeController.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  if (signal.aborted) onParentAbort();
  const timer = setTimeout(() => {
    if (!probeController.signal.aborted) emitOperationalEvent('upstream_timeout', 'url_probe');
    probeController.abort();
  }, PROBE_TIMEOUT_MS);

  try {
    const url = parseRemoteInputUrl(body?.url);
    const referer = sanitizeReferer(body?.referer);
    const requested = String(body?.storageMode || "telegram").toLowerCase();
    const explicitFileName = String(body?.customFileName || "").trim();
    const fallbackFileName = String(body?.fileName || body?.name || "").trim();

    let fetched;
    let usedRangeProbe = false;
    try {
      fetched = await fetchRemote(url, probeController.signal, {
        method: "HEAD",
        referer,
        retries: 1,
      });
    } catch (headErr) {
      // 许多对象存储预签名链接或防盗链 CDN 禁止 HEAD（405/403/501/400），自动降级为 1 字节 Range GET 探查
      const status = headErr?.upstreamStatus || headErr?.status;
      if (!probeController.signal.aborted && [400, 403, 405, 501].includes(status)) {
        usedRangeProbe = true;
        fetched = await fetchRemote(url, probeController.signal, {
          method: "GET",
          referer,
          range: "bytes=0-0",
          allowPartial: true,
          retries: 1,
        });
      } else {
        throw headErr;
      }
    }

    const { response: remote, finalUrl } = fetched;
    void remote.body?.cancel().catch(() => {});

    const encoding = remote.headers.get("Content-Encoding")?.trim().toLowerCase();
    const rangeInfo = parseContentRange(remote.headers.get("Content-Range"));
    let totalBytes = null;
    if (rangeInfo?.total > 0) {
      totalBytes = rangeInfo.total;
    } else if (!usedRangeProbe && (!encoding || encoding === "identity")) {
      const declared = parseByteLength(remote.headers.get("Content-Length"));
      if (declared > 0) totalBytes = declared;
    } else if (usedRangeProbe && remote.status === 200 && (!encoding || encoding === "identity")) {
      const declared = parseByteLength(remote.headers.get("Content-Length"));
      if (declared > 0) totalBytes = declared;
    }

    const acceptRanges =
      remote.status === 206 || /\bbytes\b/i.test(remote.headers.get("Accept-Ranges") || "");
    const validator = normalizeRangeValidator(remote.headers.get("ETag"));
    const contentType = (remote.headers.get("Content-Type") || "application/octet-stream").split(";")[0].trim();
    const fileName = resolveFileName(
      finalUrl,
      contentType,
      remote.headers.get("Content-Disposition"),
      fallbackFileName,
      explicitFileName
    );

    const canRangeChunk = Boolean(isAuthenticated && env?.img_url && acceptRanges && validator && totalBytes > 0);
    let storage = requested;
    let maxBytes = getRemoteUploadLimit(requested === "auto" ? "telegram" : requested, env);
    let exceedsLimit = false;
    let limitReason = "";
    let rangeChunked = false;
    let chunkSize = null;
    let totalChunks = null;

    try {
      // 当源站支持 Range 且用户已登录时，允许按 Range 分片上限（Telegram 2GB / R2 10GB）选路
      if (canRangeChunk && requested !== "auto") {
        const primary = AUTO_STORAGE_ORDER.includes(requested) ? requested : "telegram";
        const primaryRangeCfg = getRangeChunkedConfig(primary, env);
        const primaryEffectiveMax = primaryRangeCfg
          ? Math.max(getRemoteUploadLimit(primary, env), primaryRangeCfg.maxBytes)
          : getRemoteUploadLimit(primary, env);
        if (totalBytes <= primaryEffectiveMax) {
          storage = primary;
        } else if (Boolean(body?.overflowFallback)) {
          const fallbackPref = String(body?.overflowFallbackMode || "").toLowerCase();
          const candidates = fallbackPref
            ? [fallbackPref, ...AUTO_STORAGE_ORDER.filter((m) => m !== fallbackPref)]
            : AUTO_STORAGE_ORDER;
          const picked = candidates.find((mode) => {
            if (mode === primary || !isUploadBackendConfigured(mode, env)) return false;
            const cfg = getRangeChunkedConfig(mode, env);
            const cap = cfg ? Math.max(getRemoteUploadLimit(mode, env), cfg.maxBytes) : getRemoteUploadLimit(mode, env);
            return totalBytes <= cap;
          });
          storage = picked || primary;
        } else {
          storage = primary;
        }
      } else if (canRangeChunk && requested === "auto") {
        const available = AUTO_STORAGE_ORDER.filter((mode) => isUploadBackendConfigured(mode, env));
        if (!available.length) throw new RemoteUploadError(400, "没有可用的转存节点");
        const smallLimit = Math.min(TELEGRAM_WEB_UPLOAD_LIMIT, parseByteLength(body?.smartThreshold) || TELEGRAM_WEB_UPLOAD_LIMIT);
        if (totalBytes <= smallLimit && available.includes("telegram")) {
          storage = "telegram";
        } else {
          const preferred = body?.smartLargeMode;
          const ordered = available.includes(preferred)
            ? [preferred, ...available.filter((m) => m !== preferred)]
            : available;
          const picked = ordered.find((mode) => {
            const cfg = getRangeChunkedConfig(mode, env);
            const cap = cfg ? Math.max(getRemoteUploadLimit(mode, env), cfg.maxBytes) : getRemoteUploadLimit(mode, env);
            return totalBytes <= cap;
          });
          if (!picked) {
            const highest = Math.max(...available.map((mode) => {
              const cfg = getRangeChunkedConfig(mode, env);
              return cfg ? Math.max(getRemoteUploadLimit(mode, env), cfg.maxBytes) : getRemoteUploadLimit(mode, env);
            }));
            throw remoteSizeError(highest);
          }
          storage = picked;
        }
      } else {
        storage = selectRemoteStorage(
          requested,
          body?.smartLargeMode,
          body?.smartThreshold,
          totalBytes,
          env,
          Boolean(body?.overflowFallback),
          body?.overflowFallbackMode
        );
      }

      const rangeCfg = canRangeChunk ? getRangeChunkedConfig(storage, env) : null;
      const singleMax = getRemoteUploadLimit(storage, env);
      maxBytes = rangeCfg ? Math.max(singleMax, rangeCfg.maxBytes) : singleMax;

      if (rangeCfg && totalBytes >= rangeCfg.minBytes && totalBytes <= rangeCfg.maxBytes) {
        const chunks = Math.ceil(totalBytes / rangeCfg.chunkSize);
        if (chunks <= MAX_TOTAL_CHUNKS) {
          rangeChunked = true;
          chunkSize = rangeCfg.chunkSize;
          totalChunks = chunks;
        }
      }

      if (totalBytes !== null && totalBytes > guestLimit) {
        exceedsLimit = true;
        limitReason = guestSizeError(guestLimit).message;
      } else if (totalBytes !== null && totalBytes > maxBytes) {
        exceedsLimit = true;
        limitReason = remoteSizeError(maxBytes).message;
      } else if (!isUploadBackendConfigured(storage, env)) {
        exceedsLimit = true;
        limitReason = `${storage} 未配置`;
      }
    } catch (selectErr) {
      exceedsLimit = true;
      limitReason = selectErr?.message || "超出当前存储节点限制";
    }

    const telegramChunked =
      storage === "telegram" &&
      canUseTelegramUrlChunking(env) &&
      totalBytes !== null &&
      totalBytes > TELEGRAM_WEB_UPLOAD_LIMIT;

    return jsonResponse({
      ok: true,
      finalUrl: finalUrl.href,
      host: finalUrl.hostname,
      fileName,
      contentType,
      size: totalBytes,
      acceptRanges,
      validator,
      storage,
      maxBytes,
      telegramChunked,
      rangeChunked,
      chunkSize,
      totalChunks,
      exceedsLimit,
      limitReason,
    });
  } catch (error) {
    if (error instanceof RemoteUploadError || error instanceof RangeFetchError) {
      return jsonResponse(
        {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.retryable ? { retryable: true } : {}),
        },
        error.status
      );
    }
    if (probeController.signal.aborted) {
      return jsonResponse({ error: "预检超时，可直接尝试开始转存", retryable: true }, 408);
    }
    emitOperationalEvent('upstream_failure', 'url_probe');
    return jsonResponse({ error: "无法预检该链接" }, 502);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}

async function mirrorUrl(context, body, { signal, report, guestLimit, shareOptions, isAdmin }) {
  const { request, env } = context;
  const source = new AbortController();
  const onDisconnect = () => source.abort();
  const onSourceTimeout = () => {
    if (!source.signal.aborted) emitOperationalEvent('upstream_timeout', 'url_origin');
    source.abort();
  };
  let deadline;
  const withinIdleLimit = async (operation) => {
    const idle = setTimeout(onSourceTimeout, SOURCE_IDLE_TIMEOUT);
    try {
      source.signal.throwIfAborted();
      return await operation();
    } finally {
      clearTimeout(idle);
    }
  };

  signal.addEventListener("abort", onDisconnect, { once: true });
  if (signal.aborted) onDisconnect();

  try {
    const url = parseRemoteInputUrl(body?.url);
    const referer = sanitizeReferer(body?.referer);

    const requested = String(body?.storageMode || "telegram").toLowerCase();
    const folderPath = normalizeFolderPath(body?.folderPath || body?.folder || "");
    const explicitFileName = String(body?.customFileName || "").trim();
    const fallbackFileName = String(body?.fileName || body?.name || "").trim();

    if (requested === "r2" && !env.R2_BUCKET) throw new RemoteUploadError(400, "R2 未配置");

    report({ type: "phase", phase: "connecting", host: url.hostname });
    deadline = setTimeout(onSourceTimeout, SOURCE_MAX_DURATION);
    const { response: remote, finalUrl, effectiveReferer } = await withinIdleLimit(() =>
      fetchRemote(url, source.signal, { referer })
    );
    const encoding = remote.headers.get("Content-Encoding")?.trim().toLowerCase();
    const declared = !encoding || encoding === "identity"
      ? parseByteLength(remote.headers.get("Content-Length")) : null;
    const totalBytes = declared > 0 ? declared : null;
    const acceptRanges = /\bbytes\b/i.test(remote.headers.get("Accept-Ranges") || "");
    const validator = normalizeRangeValidator(remote.headers.get("ETag"));

    let storage;
    let maxBytes;
    try {
      if (totalBytes > guestLimit) throw guestSizeError(guestLimit);
      storage = selectRemoteStorage(
        requested,
        body?.smartLargeMode,
        body?.smartThreshold,
        totalBytes,
        env,
        Boolean(body?.overflowFallback),
        body?.overflowFallbackMode
      );
      maxBytes = getRemoteUploadLimit(storage, env);
      if (totalBytes > maxBytes) throw remoteSizeError(maxBytes);
      if (storage === 'telegram' && shareOptions && !shouldWriteTelegramMetadata(env)) {
        throw new RemoteUploadError(409, '当前 Telegram 元数据写入已关闭，无法设置分享保护。');
      }
      // Evaluate the selected destination, not the requested preference: an
      // already selected R2/S3 fallback must retain its normal transfer.
      if (storage === 'telegram' && !canPublishTelegramDirectUpload(env)) {
        void remote.body?.cancel().catch(() => {});
        const denied = jsonResponse({ error: TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE,
          code: 'TELEGRAM_METADATA_REQUIRED', retryable: false }, 409);
        denied.headers.set('Cache-Control', 'no-store');
        return denied;
      }
      if (!isUploadBackendConfigured(storage, env)) {
        throw new RemoteUploadError(400, `${storage} 未配置`);
      }
    } catch (error) {
      void remote.body?.cancel().catch(() => {});
      throw error;
    }

    if (storage === "telegram") {
      const remaining = await getTelegramCooldownRemainingSec(env, envValue(env, 'TG_CHAT_ID'));
      if (remaining) {
        void remote.body?.cancel().catch(() => {});
        return telegramRateLimitResponse(remaining, true);
      }
    }
    const contentType = remote.headers.get("Content-Type") || "application/octet-stream";
    const fileName = resolveFileName(
      finalUrl,
      contentType,
      remote.headers.get("Content-Disposition"),
      fallbackFileName,
      explicitFileName
    );
    const extension = getFileExtension(fileName);
    const useTelegramChunked =
      storage === "telegram" &&
      canUseTelegramUrlChunking(env) &&
      (totalBytes === null || totalBytes > TELEGRAM_WEB_UPLOAD_LIMIT);
    const details = {
      fileName,
      storage,
      totalBytes,
      host: finalUrl.hostname,
      acceptRanges,
      telegramChunked: useTelegramChunked && totalBytes !== null && totalBytes > TELEGRAM_WEB_UPLOAD_LIMIT,
    };
    report({ type: "phase", phase: "transferring", receivedBytes: 0, ...details });
    let lastUpdate = 0;
    const wholeBody = totalBytes !== null && !acceptRanges &&
      (storage === "webdav" || (storage === "r2" && totalBytes <= R2_URL_PART_SIZE)) ? {} : null;
    const chunks = readRemoteChunks(remote, {
      wholeBody,
      maxBytes,
      guestLimit,
      totalBytes,
      signal: source.signal,
      withinIdleLimit,
      acceptRanges,
      resumeUrl: finalUrl,
      resumeReferer: effectiveReferer,
      validator,
      onResume({ attempt, maxAttempts, receivedBytes }) {
        report({
          type: "phase",
          phase: "resuming",
          attempt,
          maxAttempts,
          receivedBytes,
          ...details,
        });
      },
      onProgress(receivedBytes) {
        const now = Date.now();
        if (now - lastUpdate < 200) return;
        lastUpdate = now;
        report({ type: "progress", phase: "transferring", ...details, receivedBytes });
      },
      onEnd(receivedBytes) {
        clearTimeout(deadline);
        report({ type: "phase", phase: "saving", ...details, receivedBytes });
      },
    });

    const admission = isAdmin ? null : createGuestAdmission(request, env);
    const commit = uploadRecordWriter(shareOptions, persistMirrorMetadata);
    let response;
    if (storage === "r2") {
      response = await uploadToR2(chunks, fileName, extension, contentType, totalBytes, env, folderPath, signal, commit, {
        report,
        details,
      }, wholeBody, admission);
    } else if (useTelegramChunked) {
      response = await uploadToTelegramChunked(
        chunks,
        fileName,
        extension,
        contentType,
        totalBytes,
        env,
        new URL(request.url).origin,
        folderPath,
        context,
        signal,
        commit, { report, details }, admission
      );
    } else {
      const content = await bufferRemoteFile(chunks, Math.min(maxBytes, guestLimit), totalBytes, {
        growInPlace: totalBytes === null && (storage === "s3" || storage === "webdav"),
        wholeBody,
      });
      signal.throwIfAborted();
      if (storage === 'telegram') {
        response = await uploadToTelegram(content, fileName, extension, contentType, content.byteLength,
          env, new URL(request.url).origin, folderPath, context, signal, commit, admission);
      } else {
        // A missed response can hide a successful message, commit or versioned PUT.
        // Keep retry of the source GET independent from the destination write.
        if (admission) {
          await admission.beforeWrite(content.byteLength);
          signal.throwIfAborted();
        }
        try {
          const item = await saveBufferedUpload(env, storage, content, { fileName, extension, contentType, folderPath }, commit);
          response = jsonResponse([{ ...item, fileName, name: fileName, size: content.byteLength }]);
        } catch (error) {
          if (error instanceof UploadShareError) throw error;
          response = jsonResponse({ code: "UPLOAD_RESULT_UNKNOWN", error: "未能确认存储是否已保存文件，请先核对文件列表和目标。"}, 500);
        }
      }
    }

    if (response.ok) {
      report({ type: "phase", phase: "finalizing", ...details });
    }
    return response;
  } catch (error) {
    if (error instanceof GuestAdmissionDenied) return error.toResponse();
    if (error instanceof UploadShareError) return jsonResponse({ error: error.message }, 409);
    if (error instanceof RemoteUploadError || error instanceof RangeFetchError) {
      if (error.code === 'TG_RATE_LIMITED') {
        return telegramRateLimitResponse(error.retryAfter, error.cooldownSource === 'shared');
      }
      return jsonResponse(
        {
          error: error.message,
          ...('timedOut' in error && error.timedOut ? { timedOut: true } : {}),
          ...(error.code ? { code: error.code } : {}),
          ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
          ...('reference' in error && error.reference ? { reference: error.reference } : {}),
        },
        error.status
      );
    }
    if (signal.aborted) return jsonResponse({ error: "转存连接已断开", retryable: true }, 408);
    emitOperationalEvent('upstream_failure', 'url_mirror');
    return jsonResponse({ error: "服务器错误" }, 500);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", onDisconnect);
    source.abort();
  }
}

function selectRemoteStorage(
  requested,
  preferred,
  threshold,
  size,
  env,
  overflowFallback = false,
  overflowFallbackMode = ""
) {
  if (requested !== "auto") {
    const primary = AUTO_STORAGE_ORDER.includes(requested) ? requested : "telegram";
    if (
      overflowFallback &&
      size !== null &&
      size > getRemoteUploadLimit(primary, env)
    ) {
      const normalizedPreferred = String(overflowFallbackMode || "").toLowerCase();
      if (
        normalizedPreferred &&
        normalizedPreferred !== primary &&
        AUTO_STORAGE_ORDER.includes(normalizedPreferred) &&
        isUploadBackendConfigured(normalizedPreferred, env) &&
        size <= getRemoteUploadLimit(normalizedPreferred, env)
      ) {
        return normalizedPreferred;
      }
      const candidate = AUTO_STORAGE_ORDER.find(
        (mode) =>
          mode !== primary &&
          isUploadBackendConfigured(mode, env) &&
          size <= getRemoteUploadLimit(mode, env)
      );
      if (candidate) return candidate;
    }
    return primary;
  }
  const available = AUTO_STORAGE_ORDER.filter(mode => isUploadBackendConfigured(mode, env));
  if (!available.length) throw new RemoteUploadError(400, "没有可用的转存节点");
  // auto 模式下仅 20MB 以内默认优先走 Telegram 单消息直传，大文件仍优先分配给 R2/S3 等对象存储
  const smallLimit = Math.min(TELEGRAM_WEB_UPLOAD_LIMIT, parseByteLength(threshold) || TELEGRAM_WEB_UPLOAD_LIMIT);
  if (size !== null && size <= smallLimit && available.includes("telegram")) return "telegram";

  const ordered = available.includes(preferred)
    ? [preferred, ...available.filter(mode => mode !== preferred)] : available;
  if (size === null) return ordered[0];
  const target = ordered.find(mode => size <= getRemoteUploadLimit(mode, env));
  if (target) return target;
  throw remoteSizeError(Math.max(...available.map(mode => getRemoteUploadLimit(mode, env))));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function getFileExtension(fileName) {
  const ext = String(fileName || "")
    .split(".")
    .pop()
    ?.toLowerCase()
    ?.replace(/[^a-z0-9]/g, "");
  return ext || "bin";
}

function getExtensionFromMimeType(mimeType) {
  const type = (mimeType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
    "image/x-icon": "ico",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/x-msvideo": "avi",
    "video/x-matroska": "mkv",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/x-m4a": "m4a",
    "audio/mp4": "m4a",
    "application/pdf": "pdf",
    "application/zip": "zip",
    "application/x-rar-compressed": "rar",
    "application/x-7z-compressed": "7z",
    "text/plain": "txt",
    "application/json": "json",
  };
  return map[type] || "bin";
}

/* 解析远程响应头中的真实文件名（处理 RFC 5987 / UTF-8 / ISO-8859-1） */
function parseContentDispositionFilename(disposition) {
  if (!disposition) return "";

  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
    } catch (_) {}
  }

  const standardMatch = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if (standardMatch) {
    let raw = (standardMatch[1] || standardMatch[2] || "").trim();
    if (raw.includes("%")) {
      try { raw = decodeURIComponent(raw); } catch (_) {}
    } else {
      try {
        const decoded = decodeURIComponent(escape(raw));
        if (decoded && !decoded.includes("\ufffd")) raw = decoded;
      } catch (_) {}
    }
    return raw;
  }
  return "";
}

/* 综合解析文件名，消除乱码 */
function resolveFileName(parsedUrl, contentType, contentDisposition = "", customFileName = "", explicitFileName = "") {
  let fileName = "";

  // 0. 用户在界面显式指定的自定义文件名优先级最高
  if (explicitFileName) {
    fileName = explicitFileName;
  }

  // 1. 优先远程响应头
  if (!fileName) {
    const dispositionName = parseContentDispositionFilename(contentDisposition);
    if (dispositionName) {
      fileName = dispositionName;
    }
  }

  // 2. 其次前端自动解析传入的兜底文件名
  if (!fileName && customFileName) {
    try {
      fileName = decodeURIComponent(customFileName);
    } catch (_) {
      fileName = customFileName;
    }
  }

  // 3. 再次从 URL 路径解码
  if (!fileName) {
    try {
      const parts = parsedUrl.pathname.split("/").filter(Boolean);
      const rawPart = parts.pop() || "";
      const basePart = rawPart.split("?")[0].split("#")[0];
      if (basePart) {
        fileName = decodeURIComponent(basePart);
      }
    } catch (_) {}
  }

  // 4. 从 URL 查询参数匹配 (?filename=... / ?file=...)
  if (!fileName || !fileName.includes(".")) {
    for (const key of ["filename", "file", "name", "title"]) {
      const val = parsedUrl.searchParams.get(key);
      if (val) {
        try {
          const decoded = decodeURIComponent(val);
          if (decoded.includes(".")) {
            fileName = decoded;
            break;
          }
        } catch (_) {}
      }
    }
  }

  // 5. 兜底默认命名
  if (!fileName) {
    fileName = `url_${Date.now()}.${getExtensionFromMimeType(contentType)}`;
  }

  if (fileName.includes("%")) {
    try { fileName = decodeURIComponent(fileName); } catch (_) {}
  }

  // 去除非法字符并保证扩展名
  fileName = fileName.replace(/[/\\]/g, "_").trim();
  if (!fileName.includes(".")) {
    // 若用户手动重命名时未写扩展名，尝试继承原始响应头/URL 的扩展名，否则按 MIME 推导
    const fallbackExtSource = parseContentDispositionFilename(contentDisposition) || customFileName;
    const inheritedExt = fallbackExtSource && fallbackExtSource.includes(".")
      ? getFileExtension(fallbackExtSource)
      : "";
    fileName = `${fileName}.${inheritedExt || getExtensionFromMimeType(contentType)}`;
  }

  return fileName;
}

function randomId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

function appendCommonMetadata(metadata, folderPath) {
  if (!folderPath) return metadata;
  return {
    ...metadata,
    folderPath,
  };
}

async function postTelegramUpload(env, chatId, apiUrl, buildFormData, signal, admission, knownSize) {
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) {
      throw new RemoteUploadError(408, "转存连接已断开");
    }
    const remaining = await getTelegramCooldownRemainingSec(env, chatId);
    signal?.throwIfAborted();
    if (remaining > 0) {
      return { response: telegramRateLimitResponse(remaining, true) };
    }
    if (admission) {
      await admission.beforeWrite(knownSize);
      signal?.throwIfAborted();
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (signal) signal.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, TELEGRAM_UPLOAD_TIMEOUT_MS);

    try {
      const response = await fetch(apiUrl, {
        method: "POST",
        body: buildFormData(),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (response.ok) {
        return { response, data };
      }
      if (response.status === 429) {
        const supplied = telegramRetryAfter(response, data);
        const retryAfter = await recordTelegramCooldown(env, chatId, supplied);
        console.log(JSON.stringify({ event: 'upload_request', operation: 'url-transfer', backend: 'telegram',
          status: 429, failure: 'upstream_rate_limit' }));
        if (retryAfter <= 5 && attempt === 0 && !signal?.aborted && Date.now() - startedAt < 25_000) {
          await sleepWithSignal(retryAfter * 1000 + 200, signal);
          continue;
        }
        return { response: telegramRateLimitResponse(retryAfter) };
      }
      return { response, data };
    } catch (error) {
      if (signal?.aborted) {
        throw new RemoteUploadError(408, "转存连接已断开");
      }
      if (timedOut) {
        emitOperationalEvent('upstream_timeout', 'url_telegram');
        console.log(JSON.stringify({ event: 'upload_request', operation: 'url-transfer', backend: 'telegram',
          status: 504, failure: 'transfer_timeout' }));
        return { timedOut: true, error };
      }
      return { networkError: error };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
    }
  }
  return { networkError: new Error("Telegram upload exhausted retries") };
}

function formatTelegramUploadFailure(result) {
  const status = result?.response?.status || 500;
  if (result?.timedOut || result?.networkError || status >= 500 || status === 408) {
    return jsonResponse({ code: 'TG_RESULT_UNKNOWN', error: '未收到 Telegram 的有效确认，请先检查频道再决定是否重传。' }, 409);
  }
  if (status === 429) return result.response;
  const description = result?.data?.description || `Telegram upload failed (HTTP ${status})`;
  return jsonResponse({ error: description }, status >= 500 ? 502 : 500);
}

async function uploadToTelegram(bytes, fileName, fileExtension, contentType, fileSize, env, fallbackOrigin = "", folderPath, context, signal, commit, admission) {
  const blob = new Blob([bytes], { type: contentType });
  const file = new File([blob], fileName, { type: contentType });
  const chatId = envValue(env, 'TG_CHAT_ID');

  const { method: apiEndpoint, field } = getTelegramUploadMethodAndField(contentType);
  const apiUrl = buildTelegramBotApiUrl(env, apiEndpoint);

  const primary = await postTelegramUpload(
    env,
    chatId,
    apiUrl,
    () => {
      const formData = new FormData();
      formData.append("chat_id", chatId);
      formData.append(field, file);
      return formData;
    },
    signal, admission, fileSize
  );

  if (primary.response?.ok) {
    return processTelegramSuccess(primary.data, fileName, fileExtension, contentType, fileSize, env, fallbackOrigin, folderPath, context, commit);
  }

  if (apiEndpoint === "sendAudio" && primary.response?.status === 400 && primary.data?.ok === false) {
    const fallback = await postTelegramUpload(
      env,
      chatId,
      buildTelegramBotApiUrl(env, "sendDocument"),
      () => {
        const docFormData = new FormData();
        docFormData.append("chat_id", chatId);
        docFormData.append("document", file);
        return docFormData;
      },
      signal, admission, fileSize
    );
    if (fallback.response?.ok) {
      return processTelegramSuccess(fallback.data, fileName, fileExtension, contentType, fileSize, env, fallbackOrigin, folderPath, context, commit);
    }
    return formatTelegramUploadFailure(fallback);
  }

  return formatTelegramUploadFailure(primary);
}

async function processTelegramSuccess(responseData, fileName, fileExtension, mimeType, fileSize, env, fallbackOrigin = "", folderPath, context, commit) {
  const fileId = pickTelegramFileId(responseData);
  const messageId = responseData?.result?.message_id;

  if (!fileId) {
    return jsonResponse({ code: "TG_RESULT_UNKNOWN", error: "Telegram 未返回可用的文件 ID，请先检查频道再决定是否重传。" }, 409);
  }

  const directId = await buildTelegramDirectId(fileId, fileExtension, fileName, mimeType, fileSize, messageId, env);

  // fail-closed：没有签名密钥就不给直链，返回明确错误而不是 `null`。
  if (!directId) {
    return jsonResponse(
      {
        error: SIGNED_LINK_SECRET_MISSING_MESSAGE,
        code: "SIGNED_LINK_SECRET_NOT_CONFIGURED",
      },
      503
    );
  }

  let share;
  if (env.img_url && shouldWriteTelegramMetadata(env)) {
    const telegramKvKey = `${fileId}.${fileExtension}`;
    // 先算出 metadata 再写：KV 与 D1 共用同一份，省掉 D1 登记时的 KV 回读
    const recordMetadata = appendCommonMetadata(
      {
        TimeStamp: Date.now(),
        ListType: "None",
        Label: "None",
        liked: false,
        fileName,
        fileSize,
        storageType: "telegram",
        telegramFileId: fileId,
        telegramMessageId: messageId || undefined,
        telegramChatId: envValue(env, "TG_CHAT_ID"),
        signedLink: shouldUseSignedTelegramLinks(env),
      },
      folderPath
    );
    share = await commit(env, telegramKvKey, recordMetadata);
  }

  const directLink = buildTelegramDirectLink(env, directId, fallbackOrigin);
  // 通知为非关键收尾步骤：在 Pages/Workers 环境下交给 context.waitUntil 异步执行，
  // 避免在转存即将完成时因 Telegram 通知接口延迟而拖长响应甚至触发超时。
  const noticeTask = (async () => {
    try {
      const noticeResult = await sendTelegramUploadNotice(
        {
          chatId: envValue(env, 'TG_CHAT_ID'),
          replyToMessageId: messageId || undefined,
          directLink,
          fileId,
          messageId,
          fileName,
          fileSize,
        },
        env
      );
      if (!noticeResult?.ok && !noticeResult?.skipped) {
        emitOperationalEvent('upstream_failure', 'url_telegram_notice');
      }
    } catch {
      emitOperationalEvent('upstream_failure', 'url_telegram_notice');
    }
  })();

  if (typeof context?.waitUntil === "function") {
    context.waitUntil(noticeTask);
  } else {
    await noticeTask;
  }

  // 关键修复：把正确的真实文件名与体积返回给前端
  return jsonResponse([{
    src: `/file/${directId}`, ...share,
    fileName,
    name: fileName,
    size: fileSize,
  }]);
}

async function uploadToTelegramChunked(
  chunks,
  fileName,
  fileExtension,
  contentType,
  declaredTotalBytes,
  env,
  fallbackOrigin = "",
  folderPath = "",
  context = null,
  signal = null,
  commit,
  progressCtx = null,
  admission = null
) {
  const chatId = envValue(env, "TG_CHAT_ID");
  const apiUrl = buildTelegramBotApiUrl(env, "sendDocument");
  const baseName = fileName.replace(/\.[^.]+$/, "") || "file";
  const estimatedTotalChunks = declaredTotalBytes
    ? Math.max(1, Math.ceil(declaredTotalBytes / CHUNK_SIZE_TELEGRAM))
    : null;

  const buffer = new Uint8Array(CHUNK_SIZE_TELEGRAM);
  let buffered = 0;
  let size = 0;
  let uploadedBytes = 0;
  const telegramChunks = [];
  const uploadedMsgIds = [];
  let metadataKey;

  const rollbackUploadedChunks = async () => {
    if (!uploadedMsgIds.length) return;
    await deleteTelegramMessagesBatch(env, uploadedMsgIds).catch(() => {
      emitOperationalEvent('chunk_failure', 'url_telegram_rollback');
    });
  };

  const flushChunk = async (byteCount, isFinal) => {
    if (byteCount <= 0) return;
    signal?.throwIfAborted();
    const partIndex = telegramChunks.length;
    const partLabel = String(partIndex + 1).padStart(3, "0");
    const partFileName = `${baseName}.part${partLabel}`;
    const slice = byteCount === buffer.byteLength ? buffer : buffer.subarray(0, byteCount);
    const partFile = new File([slice], partFileName, { type: "application/octet-stream" });

    const res = await postTelegramUpload(
      env,
      chatId,
      apiUrl,
      () => {
        const formData = new FormData();
        formData.append("chat_id", chatId);
        formData.append("document", partFile);
        return formData;
      },
      signal, admission, declaredTotalBytes || 0
    );

    if (!res.response?.ok) {
      const errResp = formatTelegramUploadFailure(res);
      const errData = await errResp.json().catch(() => ({ error: "Telegram 分片上传失败" }));
      throw new RemoteUploadError(errResp.status, errData.error || "Telegram 分片上传失败", {
        retryable: Boolean(errData.retryable), code: errData.code, retryAfter: errData.retryAfter,
        timedOut: errData.timedOut, cooldownSource: errData.cooldownSource,
      });
    }

    const fileId = pickTelegramFileId(res.data);
    const msgId = res.data?.result?.message_id;
    if (!fileId) {
      throw new RemoteUploadError(409, `Telegram 分片 ${partIndex + 1} 未返回可用的文件 ID，请检查频道。`, {
        code: "TG_RESULT_UNKNOWN",
      });
    }
    if (msgId) uploadedMsgIds.push(msgId);
    telegramChunks.push({
      i: partIndex,
      fileId,
      ...(msgId ? { msgId } : {}),
      size: byteCount,
    });
    uploadedBytes += byteCount;

    if (progressCtx?.report) {
      progressCtx.report({
        type: "progress",
        phase: isFinal ? "saving" : "transferring",
        ...progressCtx.details,
        telegramChunked: true,
        receivedBytes: size,
        uploadedBytes,
        chunkIndex: telegramChunks.length,
        totalChunks: isFinal ? telegramChunks.length : estimatedTotalChunks,
      });
    }
  };

  try {
    for await (const chunk of chunks) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (buffered === buffer.byteLength) {
          await flushChunk(buffered, false);
          buffered = 0;
        }
        const length = Math.min(buffer.byteLength - buffered, chunk.byteLength - offset);
        buffer.set(chunk.subarray(offset, offset + length), buffered);
        buffered += length;
        offset += length;
      }
      size += chunk.byteLength;
    }

    signal?.throwIfAborted();

    // 未知总长度且实际体积 <= 18MB：退回普通单消息上传，保持签名直链与单跳下载体验
    if (telegramChunks.length === 0) {
      // Blob snapshots only the view; passing buffer.buffer would include unused capacity.
      return await uploadToTelegram(
        buffer.subarray(0, buffered),
        fileName,
        fileExtension,
        contentType,
        size,
        env,
        fallbackOrigin,
        folderPath,
        context,
        signal, commit, admission
      );
    }

    if (buffered > 0) {
      await flushChunk(buffered, true);
      buffered = 0;
    }

    const tgId = randomId("tg");
    const kvKey = `telegram:${tgId}.${fileExtension}`;
    const firstChunk = telegramChunks[0];
    const fullMetadata = appendCommonMetadata(
      {
        TimeStamp: Date.now(),
        ListType: "None",
        Label: "None",
        liked: false,
        fileName,
        fileSize: size,
        contentType,
        storageType: "telegram",
        telegramChunked: true,
        telegramChunkSize: CHUNK_SIZE_TELEGRAM,
        telegramChunks,
        telegramFileId: firstChunk.fileId,
        telegramMessageId: firstChunk.msgId || undefined,
        telegramChatId: chatId,
        signedLink: false,
      },
      folderPath
    );

    metadataKey = kvKey;
    const share = await commit(env, kvKey, fullMetadata);

    const directLink = buildTelegramDirectLink(env, kvKey, fallbackOrigin);
    const noticeTask = (async () => {
      try {
        const noticeResult = await sendTelegramUploadNotice(
          {
            chatId,
            replyToMessageId: firstChunk.msgId || undefined,
            directLink,
            fileId: firstChunk.fileId,
            messageId: firstChunk.msgId,
            fileName,
            fileSize: size,
          },
          env
        );
        if (!noticeResult?.ok && !noticeResult?.skipped) {
          emitOperationalEvent('upstream_failure', 'url_telegram_notice');
        }
      } catch {
        emitOperationalEvent('upstream_failure', 'url_telegram_notice');
      }
    })();

    if (typeof context?.waitUntil === "function") {
      context.waitUntil(noticeTask);
    } else {
      await noticeTask;
    }

    return jsonResponse([{
      src: `/file/${kvKey}`, ...share,
      fileName,
      name: fileName,
      size,
      telegramChunked: true,
      totalChunks: telegramChunks.length,
    }]);
  } catch (error) {
    if (error instanceof GuestAdmissionDenied) throw error;
    if (!metadataKey || await canDiscardUncommittedFile(env, metadataKey)) await rollbackUploadedChunks();
    if (error instanceof UploadShareError) throw error;
    if (error instanceof RemoteUploadError) throw error;
    if (signal?.aborted) throw new RemoteUploadError(408, "转存连接已断开", { retryable: true });
    emitOperationalEvent('chunk_failure', 'url_telegram');
    return jsonResponse({ error: `Telegram 分片转存失败: ${error.message}`, retryable: true }, 502);
  }
}

async function writeRemoteR2Object(bucket, objectKey, chunks, options, totalBytes, signal, progressCtx, wholeBody, admission) {
  // readRemoteChunks rejects excess identity bytes before yielding them. Other
  // sources have no trustworthy remaining length, so keep the full part buffer.
  const allocatePart = (start) => new Uint8Array(
    totalBytes === null ? R2_URL_PART_SIZE : Math.min(R2_URL_PART_SIZE, totalBytes - start)
  );
  let buffer;
  let buffered = 0;
  let size = 0;
  let uploadedBytes = 0;
  let multipart;
  let completionDispatched = false;
  let nextPartNumber = 1;
  const parts = [];
  const inFlight = new Set();
  let partError;

  const enqueuePartUpload = async (partNumber, partBuffer) => {
    if (inFlight.size >= R2_URL_UPLOAD_CONCURRENCY) await Promise.race(inFlight);
    if (partError) throw partError;
    signal.throwIfAborted();
    const task = retryR2Op(
      () => multipart.uploadPart(partNumber, partBuffer),
      { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1500, signal }
    ).then((part) => {
      parts.push(part);
      uploadedBytes += partBuffer.byteLength;
      if (progressCtx?.report) {
        progressCtx.report({
          type: "progress",
          phase: "transferring",
          ...progressCtx.details,
          receivedBytes: size,
          uploadedBytes,
          chunkIndex: parts.length,
          totalChunks: totalBytes
            ? Math.ceil(totalBytes / R2_URL_PART_SIZE)
            : null,
        });
      }
    }).catch(error => { partError ??= error; })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  };

  try {
    for await (const chunk of chunks) {
      // R2 requires all non-final parts to have the same size.
      buffer ??= allocatePart(size);
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (buffered === buffer.byteLength) {
          signal.throwIfAborted();
          if (!multipart) {
            if (admission) {
              await admission.beforeWrite(totalBytes || 0);
              signal.throwIfAborted();
            }
            multipart = await retryR2Op(
              () => bucket.createMultipartUpload(objectKey, options),
              { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1200, signal }
            );
          }
          const partNumber = nextPartNumber++;
          await enqueuePartUpload(partNumber, buffer);
          buffer = allocatePart(size + offset);
          buffered = 0;
        }
        const length = Math.min(buffer.byteLength - buffered, chunk.byteLength - offset);
        buffer.set(chunk.subarray(offset, offset + length), buffered);
        buffered += length;
        offset += length;
      }
      size += chunk.byteLength;
    }

    signal.throwIfAborted();
    // A native reader provided the already assembled body only after the
    // same size/EOF checks. The default and multipart readers still yield chunks.
    if (wholeBody?.bytes) {
      buffer = wholeBody.bytes;
      size = buffered = buffer.byteLength;
    }
    const lastPart = buffer.subarray(0, buffered);
    if (multipart) {
      if (buffered > 0) await enqueuePartUpload(nextPartNumber++, lastPart);
      await Promise.all(inFlight);
      if (partError) throw partError;
      parts.sort((a, b) => a.partNumber - b.partNumber);
      signal.throwIfAborted();
      completionDispatched = true;
      await confirmR2MirrorWrite(bucket, objectKey, size, options.customMetadata.transferId, () => multipart.complete(parts));
    } else {
      if (admission) {
        await admission.beforeWrite(size);
        signal.throwIfAborted();
      }
      await confirmR2MirrorWrite(bucket, objectKey, size, options.customMetadata.transferId, () => bucket.put(objectKey, lastPart, options));
    }
    return size;
  } catch (error) {
    await Promise.allSettled(inFlight);
    if (multipart && !completionDispatched) await multipart.abort().catch(() => emitOperationalEvent('upstream_failure', 'url_r2_abort'));
    throw error;
  }
}

// A timeout can follow a successful write. The URL entry has no client-side
// resumable session, so never imply that replaying the source POST is safe.
async function confirmR2MirrorWrite(bucket, key, size, attempt, write) {
  try { await write(); }
  catch {
    let object;
    try { object = await retryR2Op(() => bucket.head(key), { maxAttempts: 2, baseDelayMs: 150 }); } catch { /* unresolved */ }
    if (!matchesMirrorAttempt(object, key, size, attempt)) throw unknownR2Mirror(key, attempt);
  }
}

function unknownR2Mirror(key, reference) {
  // Key is kept in operator logs only, never returned as an unpublished link.
  console.warn('R2 mirror requires reconciliation:', JSON.stringify({ reference, key }));
  return new RemoteUploadError(409, `无法确认 R2 转存结果；请保留核对编号 ${reference}，不要重新发起转存。`, {
    code: 'UPLOAD_RESULT_UNKNOWN', retryable: false, reference,
  });
}

async function uploadToR2(chunks, fileName, fileExtension, contentType, totalBytes, env, folderPath, signal, commit, progressCtx, wholeBody, admission) {
  let objectKey = null;
  let objectWritten = false;
  let fileSize;
  const reference = crypto.randomUUID();
  try {
    const fileId = randomId("r2");
    objectKey = `${fileId}.${fileExtension}`;
    fileSize = await writeRemoteR2Object(
      env.R2_BUCKET,
      objectKey,
      chunks,
      {
        httpMetadata: { contentType },
        customMetadata: { fileName: encodeURIComponent(fileName), uploadTime: Date.now().toString(), transferId: reference },
      },
      totalBytes,
      signal,
      progressCtx,
      wholeBody,
      admission
    );
    objectWritten = true;

    let share;
    if (env.img_url) {
      // 先算出 metadata 再写：KV 与 D1 共用同一份，省掉 D1 登记时的 KV 回读
      const recordMetadata = appendCommonMetadata(
        {
          TimeStamp: Date.now(),
          ListType: "None",
          Label: "None",
          liked: false,
          fileName,
          fileSize,
          storageType: "r2",
          r2Key: objectKey,
        },
        folderPath
      );
      share = await commit(env, `r2:${objectKey}`, recordMetadata);
    }

    return jsonResponse([{
      src: `/file/r2:${objectKey}`, ...share,
      fileName,
      name: fileName,
      size: fileSize,
    }]);
  } catch (error) {
    if (error instanceof GuestAdmissionDenied) throw error;
    if (objectWritten && objectKey) {
      // The index write can also succeed and lose its response. Reuse the
      // current record (including protection) instead of deleting or rewriting it.
      let published;
      try {
        published = await findR2Publication(env, { storageMode: 'r2', fileSize, r2Multipart: { key: objectKey } });
      } catch { throw unknownR2Mirror(objectKey, reference); }
      if (published.metadata) {
        const meta = published.metadata, key = `r2:${objectKey}`;
        return jsonResponse([{ src: '/file/' + key, ...buildShareSummary(meta, key),
          fileName: meta.fileName, name: meta.fileName, size: fileSize }]);
      }
      // Registration was dispatched. An absent record (notably a cached
      // KV negative) or a conflicting record is not proof that it failed.
      // Keep the only copy of the object and return a private audit reference.
      throw unknownR2Mirror(objectKey, reference);
    }
    if (error instanceof RemoteUploadError) throw error;
    if (error instanceof UploadShareError) throw error;
    emitOperationalEvent('upstream_failure', 'url_r2_write');
    return jsonResponse({ error: `R2 upload failed: ${error.message}`, retryable: true }, 500);
  }
}
