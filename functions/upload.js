// @ts-check
import { serveWorkspacePage } from "./utils/workspace-page.js";
import { MAX_UPLOAD_FORM_BYTES, readUploadForm, UploadBodyTooLarge } from './utils/upload-body.js';
import { sendTelegramFileStreaming } from './utils/telegram-transfer.js';
import { getTelegramCooldownRemainingSec, recordTelegramCooldown, telegramRetryAfter, telegramRateLimitResponse } from './utils/telegram-cooldown.js';
import { observeUploadRequest } from './utils/upload-metrics.js';
import { envValue } from './utils/env-config.js';
import { checkAuthentication, isAuthRequired } from "./utils/auth.js";
import { checkGuestUpload, checkGuestSize, createGuestAdmission, GuestAdmissionDenied } from "./utils/guest.js";
import { getClientIp, fixedWindowRateLimit } from "./utils/ratelimit.js";
import { persistUploadMetadata, uploadRecordWriter, UploadShareError } from "./utils/upload-record.js";
import { isBufferedUploadBackend, saveBufferedUpload } from './utils/buffered-upload.js';
import { getGitHubWebUploadLimit, isUploadBackendConfigured } from './utils/upload-capabilities.js';
import { canDiscardUncommittedFile } from "./utils/file-record.js";
import { normalizeFolderPath } from "./utils/file-list.js";
import {
  buildTelegramDirectLink,
  buildTelegramBotApiUrl,
  buildTelegramDirectId,
  canPublishTelegramDirectUpload,
  TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE,
  getTelegramUploadMethodAndField,
  pickTelegramFileId,
  sendTelegramUploadNotice,
  shouldUseSignedTelegramLinks,
  shouldWriteTelegramMetadata,
  SIGNED_LINK_SECRET_MISSING_MESSAGE,
} from "./utils/telegram.js";
import {
  findShareSlugOwner,
  hasShareOptions,
  parseShareOptions,
  validateShareOptions,
} from "./utils/share-options.js";
import { TELEGRAM_WEB_UPLOAD_LIMIT, MAX_IN_MEMORY_ASSEMBLY } from "./utils/chunk-limits.js";
import { STORAGE_CAPABILITIES as CAP } from "./utils/storage-capabilities.js";
import { retryR2Op } from "./utils/r2-retry.js";

const MB = 1024 * 1024;

// 直传统一上限：与 MAX_IN_MEMORY_ASSEMBLY（内存拼装安全上限）对齐。
// 各直传分支仍然先解析 multipart 再分字节到后端，100MB 的文件会同时以
// multipart File / arrayBuffer / 后端请求体多种形态驻留内存，逼近
// 128MB isolate 上限 —— 宁可把大文件推去分片通道，也不冒 OOM 风险。
const DIRECT_UPLOAD_MAX_BYTES = MAX_IN_MEMORY_ASSEMBLY;

export const onRequestGet = serveWorkspacePage;
export const onRequestHead = serveWorkspacePage;

/** @type {(context:Parameters<typeof handleDirectUpload>[0], options?:DirectUploadOptions) => Promise<Response>} */
export const onRequestPost = observeUploadRequest('direct', handleDirectUpload);

/** @typedef {{parsedForm?:FormData, s3Fingerprint?:{file:File,sha256:string,body?:ArrayBuffer},
 *   adminOnly?:boolean, writeMetadata?:typeof persistUploadMetadata, beforeStorage?:()=>void}} DirectUploadOptions */
async function handleDirectUpload(context, timing, /** @type {DirectUploadOptions} */ {
  parsedForm,
  s3Fingerprint,
  adminOnly = false,
  writeMetadata = persistUploadMetadata,
  beforeStorage,
} = {}) {
  const { request, env } = context;

  try {
    // API v1 token-authenticated requests should bypass guest limits.
    const isApiTokenRequest = Boolean(context?.data?.apiToken);
    // 仅当「要求认证」且用户真实登录（或持有 API token）时才视为管理员；
    // 未配置认证（开放实例）时匿名访客走普通访客流程，禁止被当成管理员。
    const isAdmin = isApiTokenRequest || (isAuthRequired(env) && await isUserAuthenticated(context));
    if (adminOnly && !isAdmin) return errorResponse("请重新登录后上传", 401);

    /* 访客门禁必须发生在解析 multipart 之前。
       旧实现先 `request.clone().formData()` 把整个文件体读进内存，之后才判断访客是否
       被允许上传 —— 被拒的访客白白消耗一次完整请求（文件体 + 内存），前端还会因为
       任务被标记成可重试而反复重发，形成「拒绝 → 重排 → 再拒绝」的无限循环。
       现在未登录访客直接在此处短路：不读 body、不写 KV、不触碰任何存储后端。 */

    /* 大小门禁同样前置到解析 multipart 之前：Content-Length 超过
       「直传上限 + 表单余量」的请求，无论目标存储是什么都必然超限，
       没有理由把整个文件体读进 Worker 再拒绝一次。
       （存储级精确上限仍由 validateDirectUpload 在拿到表单后判定。） */
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_UPLOAD_FORM_BYTES
    ) {
      return errorResponse(
        `上传体积超过直传上限 ${DIRECT_UPLOAD_MAX_BYTES / MB}MB，请改用分片上传。`,
        413
      );
    }

    let guestMaxFileSize = Infinity;
    if (!isAdmin) {
      // 访客上传 IP 级节流（防匿名滥用 / 刷存储），发生在解析 multipart 之前，省资源。
      // 已认证用户（isAdmin）不受此限。
      const guestIpRl = await fixedWindowRateLimit({
        env, key: getClientIp(request), namespace: 'guest-upload-ip',
        windowMs: 60 * 1000, max: 20,
      });
      if (!guestIpRl.allowed) {
        const retryAfter = Math.ceil(guestIpRl.retryAfterMs / 1000);
        return new Response(
          JSON.stringify({
            error: '上传过于频繁，请稍后再试。',
            code: 'RATE_LIMITED',
            retryAfterMs: guestIpRl.retryAfterMs,
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': String(retryAfter),
            },
          }
        );
      }
      const guestCheck = await checkGuestUpload(request, env, 0);
      if (!guestCheck.allowed) return new GuestAdmissionDenied(guestCheck).toResponse();
      guestMaxFileSize = guestCheck.maxFileSize;
    }

    const rawR2 = !parsedForm && request.headers.has('X-R2-File');
    if (rawR2 && (!isAdmin || isApiTokenRequest)) return errorResponse('原始 R2 直传仅限已登录用户', 403);
    if (rawR2 && request.headers.get('Content-Type')?.toLowerCase() !== 'application/octet-stream') {
      return errorResponse('R2 原始正文需使用 application/octet-stream', 415);
    }
    if (rawR2 && request.headers.has('X-Telegram-File')) return errorResponse('直传文件描述冲突', 400);
    const descriptor = !parsedForm && request.headers.get(rawR2 ? 'X-R2-File' : 'X-Telegram-File');
    let rawFile;
    /** @type {FormData|URLSearchParams} */
    let formData = parsedForm;
    if (rawR2 || descriptor) {
      if (!request.body || declaredLength <= 0 || !Number.isSafeInteger(declaredLength) ||
          typeof FixedLengthStream !== 'function') {
        return Response.json({ code: 'USE_MULTIPART' }, { status: 415 });
      }
      let meta;
      try {
        if (!descriptor || descriptor.length > 8192) throw new Error();
        meta = JSON.parse(decodeURIComponent(descriptor));
        if (!meta || typeof meta.fields !== 'object' || Array.isArray(meta.fields) ||
            typeof meta.name !== 'string' || !meta.name || meta.name.length > 1024 ||
            meta.size !== declaredLength || typeof meta.type !== 'string' ||
            !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(meta.type)) throw new Error();
      } catch {
        return errorResponse('直传文件描述无效', 400);
      }
      // Credentials or share passwords must not be carried in the R2 descriptor.
      // The browser uses the existing multipart path for protected uploads.
      if (rawR2 && (!meta.fields || !Object.keys(meta.fields).every(key =>
        ['folderPath', 'expiresIn', 'expires_in', 'slug', 'shareSlug'].includes(key)))) {
        return errorResponse('请使用表单传递其他直传选项', 400);
      }
      rawFile = { name: meta.name, size: declaredLength, type: meta.type, body: request.body };
      formData = new URLSearchParams(meta.fields || {});
      formData.set('storageMode', rawR2 ? 'r2' : 'telegram');
    } else {
      formData ??= await readUploadForm(request);
    }
    const uploadFile = rawFile ?? formData.get("file");
    if (!uploadFile || typeof uploadFile === "string") {
      return errorResponse("未选择上传文件", 400);
    }

    const fileName = String(uploadFile.name || "upload.bin");
    const fileExtension = normalizeFileExtension(fileName);
    const folderPath = normalizeFolderPath(formData.get("folderPath"));

    // 访客已被上面的前置门禁放行后，这里只补做与文件大小相关的限制校验。
    if (!isAdmin) {
      const denial = checkGuestSize(uploadFile.size, guestMaxFileSize);
      if (denial) return new GuestAdmissionDenied(denial).toResponse();
    }

    // Optional share settings: expiry / password / download cap / custom short
    // link. Only administrators may set them, so a guest can neither squat a
    // slug nor hand out a protected link. `/api/v1/upload` delegates the actual
    // upload here and provides its own metadata writer for token policy and share fields.
    const shareOptions =
      isAdmin && !isApiTokenRequest ? parseShareOptions(formData) : null;

    const requestedMode = String(formData.get("storageMode") || "telegram").toLowerCase();
    const storageMode = requestedMode === "r2" || isBufferedUploadBackend(requestedMode) ? requestedMode : "telegram";
    timing.backend = storageMode;
    const uploadValidation = validateDirectUpload(storageMode, uploadFile.size, env);
    if (!uploadValidation.ok) {
      return errorResponse(uploadValidation.message, uploadValidation.status);
    }

    if (hasShareOptions(shareOptions)) {
      if (!env.img_url) return errorResponse("当前部署缺少 KV 绑定，无法设置分享保护。", 500);
      const shareOptionError = validateShareOptions(shareOptions);
      if (shareOptionError) {
        return errorResponse(shareOptionError, 400);
      }
      if (shareOptions.slug && (await findShareSlugOwner(env, shareOptions.slug))) {
        return errorResponse("自定义短链标识已被占用。", 409);
      }
      // Telegram can be configured to skip the KV metadata record
      // (TELEGRAM_METADATA_MODE=off / TELEGRAM_SKIP_METADATA=1), and the share
      // fields live in exactly that record. Reject up front instead of storing a
      // file whose "protection" silently does not exist.
      if (storageMode === "telegram" && !shouldWriteTelegramMetadata(env)) {
        return errorResponse(
          "当前 Telegram 元数据写入已关闭（TELEGRAM_METADATA_MODE=off 或 TELEGRAM_SKIP_METADATA=1），无法设置有效期 / 密码 / 短链。请改用其他存储后端，或恢复元数据写入。",
          409
        );
      }
    }

    // A new unsigned Telegram file with no metadata would have no managed
    // record to identify its bytes. Reject the actual Telegram target before
    // either raw streaming or multipart sends anything to the provider.
    if (storageMode === "telegram" && !canPublishTelegramDirectUpload(env)) {
      return Response.json({ error: TELEGRAM_DIRECT_METADATA_REQUIRED_MESSAGE,
        code: 'TELEGRAM_METADATA_REQUIRED', retryable: false }, {
        status: 409, headers: { 'Cache-Control': 'no-store' },
      });
    }

    const admission = isAdmin ? null : createGuestAdmission(request, env);
    const commit = uploadRecordWriter(shareOptions, writeMetadata);
    let result;

    if (storageMode === "r2") {
      if (!env.R2_BUCKET) {
        return errorResponse("R2 未配置。");
      }
      if (admission) {
        await admission.beforeWrite(uploadFile.size);
        request.signal.throwIfAborted();
      }
      result = await uploadToR2(uploadFile, fileName, fileExtension, env, folderPath, commit, request.signal, beforeStorage);
    } else if (isBufferedUploadBackend(storageMode)) {
      if (!isUploadBackendConfigured(storageMode, env)) return errorResponse(`${storageMode} 未配置。`);
      // Native multipart Files are fixed-length, replayable fetch bodies. For WebDAV
      // hand the provider the File itself instead of allocating another file-sized buffer.
      const fingerprint = storageMode === 's3' ? matchingS3Fingerprint(uploadFile, s3Fingerprint) : undefined;
      const hashedBody = fingerprint?.body;
      const body = storageMode === 'webdav' && uploadFile instanceof Blob ? uploadFile
        : hashedBody instanceof ArrayBuffer && hashedBody.byteLength === uploadFile.size ? hashedBody
        : await /** @type {File} */ (uploadFile).arrayBuffer(); // Raw descriptors above are forced to R2 or Telegram, never a buffered provider.
      if (admission) {
        await admission.beforeWrite(uploadFile.size);
        request.signal.throwIfAborted();
      }
      beforeStorage?.();
      const item = await saveBufferedUpload(env, storageMode, body, {
        fileName, extension: fileExtension, contentType: uploadFile.type, folderPath,
        sha256: fingerprint?.sha256,
      }, commit);
      result = Response.json([item]);
    } else {
      result = await uploadToTelegramStorage(
        uploadFile,
        fileName,
        fileExtension,
        env,
        new URL(request.url).origin,
        folderPath,
        commit,
        context,
        timing,
        beforeStorage,
        admission,
        adminOnly
      );
    }

    return result;
  } catch (error) {
    if (error instanceof GuestAdmissionDenied) return error.toResponse();
    if (error instanceof UploadBodyTooLarge) return errorResponse("上传体积超过直传上限，请改用分片上传。", 413);
    if (error instanceof UploadShareError) return errorResponse(error.message, 409);
    console.error("Upload error:", error);
    return errorResponse(error.message);
  }
}

// Only v1's server-computed fingerprint for this exact immutable multipart File
// can supply its existing digest and hashed bytes. Never obtain this argument from HTTP.
function matchingS3Fingerprint(file, fingerprint) {
  if (fingerprint?.file !== file || typeof File !== 'function' || !(file instanceof File) ||
      file.arrayBuffer !== File.prototype.arrayBuffer) return undefined;
  const { sha256 } = fingerprint;
  return typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) ? fingerprint : undefined;
}

async function isUserAuthenticated(context) {
  const { env } = context;
  if (!isAuthRequired(env)) return true;
  try {
    const auth = await checkAuthentication(context);
    return auth.authenticated;
  } catch {
    return false;
  }
}

function errorResponse(message, status = 500) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function validateDirectUpload(storageMode, fileSize, env) {
  // r2/s3/webdav/github 原为 100MB，但直传实现是「multipart 解析 →
  // arrayBuffer() → 后端请求体」，100MB 文件在 128MB isolate 里会
  // 同时存在多份拷贝，直接逼近 OOM。统一收口到 MAX_IN_MEMORY_ASSEMBLY
  // （40MB）：更大的文件应走分片通道（R2 原生 multipart 可到 10GB）。
  // R2 与 WebDAV 的原生 File 直传不再额外调用 arrayBuffer，但上限保持一致，
  // 避免「同一后端直传与分片的上限语义互相矛盾」。
  const githubLimit = storageMode === "github" ? getGitHubWebUploadLimit(env) : DIRECT_UPLOAD_MAX_BYTES;
  const limits = {
    telegram: {
      maxBytes: CAP.telegram.directMaxBytes,
      status: 413,
      message: "Cloudflare Pages 上的 Telegram 网页上传限制为 20MB。较大的浏览器上传请使用 R2、S3、WebDAV 或 GitHub，或直接把文件发到 Telegram 后使用 Webhook 回链。",
    },
    discord: {
      maxBytes: CAP.discord.directMaxBytes,
      status: 413,
      message: "Discord 上传上限受服务器加成影响，K-Vault 默认按 25MB 保守处理。",
    },
    huggingface: {
      maxBytes: CAP.huggingface.directMaxBytes,
      status: 413,
      message: "HuggingFace regular upload is capped at 35MB in K-Vault. Use another storage backend for larger files.",
    },
    r2: {
      maxBytes: CAP.r2.directMaxBytes,
      status: 413,
      message: `R2 网页直传上限为 ${DIRECT_UPLOAD_MAX_BYTES / MB}MB，更大文件请使用分片上传（支持至 10GB）。`,
    },
    s3: {
      maxBytes: CAP.s3.directMaxBytes,
      status: 413,
      message: `S3 网页直传上限为 ${DIRECT_UPLOAD_MAX_BYTES / MB}MB，更大文件请使用分片上传。`,
    },
    webdav: {
      maxBytes: CAP.webdav.directMaxBytes,
      status: 413,
      message: `WebDAV 网页直传上限为 ${DIRECT_UPLOAD_MAX_BYTES / MB}MB，更大文件请使用分片上传。`,
    },
    github: {
      maxBytes: githubLimit,
      status: 413,
      message: `GitHub 当前模式上限为 ${githubLimit / MB} MiB，更大文件请使用其他节点。`,
    },
  };
  const limit = limits[storageMode] || limits.telegram;
  if (Number(fileSize || 0) > limit.maxBytes) {
    return { ok: false, status: limit.status, message: limit.message };
  }
  return { ok: true };
}

function normalizeFileExtension(fileName) {
  const ext = String(fileName || "")
    .split(".")
    .pop()
    ?.toLowerCase()
    ?.replace(/[^a-z0-9]/g, "");
  return ext || "bin";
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

async function uploadToTelegramStorage(
  uploadFile,
  fileName,
  fileExtension,
  env,
  fallbackOrigin,
  folderPath,
  writeMetadata,
  context,
  timing,
  beforeStorage,
  admission,
  adminOnly
) {
  const chat = envValue(env, 'TG_CHAT_ID');
  const cooldown = await getTelegramCooldownRemainingSec(env, chat);
  if (cooldown) return telegramRateLimitResponse(cooldown, true, adminOnly);
  if (admission) {
    if (!isUploadBackendConfigured('telegram', env)) return errorResponse('Telegram 未配置。');
    await admission.beforeWrite(uploadFile.size);
    context.request.signal.throwIfAborted();
  }
  const { method, field } = getTelegramUploadMethodAndField(uploadFile.type);
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  const signal = context.request.signal;
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(abort, 240000);
  // A retryable admin response must be evidence about a single POST. Never
  // infer rejection from a gateway status alone or follow a POST redirect.
  const rejected = (reply, status) => reply.response.status === status &&
    reply.data?.ok === false && reply.data.error_code === status && reply.data.result == null;
  let result;
  try {
    timing.phase('storage');
    beforeStorage?.();
    if (uploadFile.body) {
      result = await sendTelegramFileStreaming(buildTelegramBotApiUrl(env, method), chat, fileName,
        uploadFile.body, uploadFile.size, ctrl, () => timing.phase('telegramReply'), field, uploadFile.type,
        adminOnly ? () => ctrl.signal.throwIfAborted() : undefined);
    } else {
      const send = async (endpoint, name) => {
        const form = new FormData();
        form.append('chat_id', chat);
        form.append(name, uploadFile);
        const response = await fetch(buildTelegramBotApiUrl(env, endpoint), {
          method: 'POST', body: form, signal: ctrl.signal, ...(adminOnly ? { redirect: 'manual' } : {}),
        });
        return { response, data: await response.json().catch(() => null) };
      };
      result = await send(method, field);
      // Audio has a replayable body and Telegram explicitly rejected its format.
      if (method === 'sendAudio' && result.response.status === 400 && result.data?.ok === false &&
          (!adminOnly || rejected(result, 400))) {
        result = await send('sendDocument', 'document');
      }
    }
  } catch (error) {
    if (error.code === 'CHUNK_BYTES_MISMATCH') return errorResponse('文件长度与声明不符', 400);
    return unknownTelegramOutcome(timing);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
  if (result.response.status === 429) {
    const seconds = await recordTelegramCooldown(env, chat, telegramRetryAfter(result.response, result.data));
    if (adminOnly && !rejected(result, 429)) return unknownTelegramOutcome(timing, seconds);
    return telegramRateLimitResponse(seconds, false, adminOnly);
  }
  if (!result.response.ok) {
    if (result.response.status >= 500 || result.response.status === 408 ||
        (adminOnly && !rejected(result, result.response.status))) return unknownTelegramOutcome(timing);
    return errorResponse(result.data?.description || 'Telegram 拒绝了上传', result.response.status === 413 ? 413 : 422);
  }
  timing.phase('receipt');
  const fileId = pickTelegramFileId(result.data);
  const messageId = result.messageId || result.data?.result?.message_id;

  const reportedSize = result.data?.result?.[field]?.file_size ?? result.data?.result?.document?.file_size;
  if (!fileId || (reportedSize != null && reportedSize !== uploadFile.size)) {
    return unknownTelegramOutcome(timing);
  }

  const directId = await buildTelegramDirectId(
    fileId,
    fileExtension,
    fileName,
    uploadFile.type,
    uploadFile.size,
    messageId,
    env
  );

  if (!directId) throw new Error(SIGNED_LINK_SECRET_MISSING_MESSAGE);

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
        fileSize: uploadFile.size,
        storageType: "telegram",
        telegramFileId: fileId,
        telegramMessageId: messageId || undefined,
        telegramChatId: envValue(env, 'TG_CHAT_ID'),
        signedLink: shouldUseSignedTelegramLinks(env),
      },
      folderPath
    );
    share = await writeMetadata(env, telegramKvKey, recordMetadata);
  }

  const directLink = buildTelegramDirectLink(env, directId, fallbackOrigin);
  const notice = sendTelegramUploadNotice({
    chatId: chat, replyToMessageId: messageId || undefined, directLink, fileId,
    messageId, fileName, fileSize: uploadFile.size,
  }, env).then(noticeResult => {
    if (!noticeResult?.ok && !noticeResult?.skipped) {
      console.warn(
        "Telegram upload notice failed:",
        noticeResult?.data?.description || noticeResult?.error || "unknown error"
      );
    }
  }).catch(error => console.warn("Telegram upload notice error:", error.message));
  if (context.waitUntil) context.waitUntil(notice);
  else await notice;

  return new Response(JSON.stringify([{ src: `/file/${directId}`, ...share }]), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function unknownTelegramOutcome(timing, cooldown = 0) {
  timing.failure = 'telegram_result_unknown';
  return Response.json({ code: 'TG_RESULT_UNKNOWN', error: '未收到 Telegram 的有效确认，请先检查频道再决定是否重传。' },
    cooldown ? { status: 429, headers: { 'Retry-After': String(cooldown) } } : { status: 409 });
}

// A stream is not a replayable Blob. Pass bytes through workerd's exact-length
// gate, attempt one PUT, and only recover a lost response if BOTH the complete
// body and this write's unique object can be confirmed. Never reopen a stream.
async function putRawR2(bucket, key, file, options, signal) {
  const fixed = new FixedLengthStream(file.size);
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const writeId = crypto.randomUUID();
  options.customMetadata.uploadWriteId = writeId;
  let bodyComplete = false;
  try {
    signal?.throwIfAborted();
    const pump = file.body.pipeTo(fixed.writable, { signal: ctrl.signal })
      .then(() => { bodyComplete = true; });
    // Wrap the binding call too: a synchronous binding error must not leave an
    // unobserved pipe or a locked upstream.
    const [stored] = await Promise.all([
      Promise.resolve().then(() => bucket.put(key, fixed.readable, options)),
      pump,
    ]);
    if (stored?.key === key && stored.size === file.size && stored.etag) return true;
  } catch { /* verify once below, without re-sending or deleting anything */ }
  finally {
    cancel();
    if (!fixed.readable.locked) void fixed.readable.cancel().catch(() => {});
    signal?.removeEventListener('abort', cancel);
  }
  if (!bodyComplete || signal?.aborted) return false;
  try {
    const head = await bucket.head(key);
    return head?.key === key && head.size === file.size && !!head.etag && head.customMetadata?.uploadWriteId === writeId;
  } catch { return false; }
}

async function uploadToR2(file, fileName, fileExtension, env, folderPath, writeMetadata, signal, beforeStorage) {
  let objectKey = null;
  let objectWritten = false;
  try {
    const fileId = randomId("r2");
    objectKey = `${fileId}.${fileExtension}`;

    const options = {
      httpMetadata: { contentType: file.type },
      customMetadata: { fileName, uploadTime: Date.now().toString() },
    };
    beforeStorage?.();
    if (file.body) {
      if (!await putRawR2(env.R2_BUCKET, objectKey, file, options, signal)) {
        return Response.json({ code: 'UPLOAD_RESULT_UNKNOWN', retryable: false,
          error: '未能确认 R2 写入结果，请核对后再决定是否重新上传。' }, { status: 409 });
      }
    } else {
      // A multipart File is replayable; retain the existing bounded retry.
      await retryR2Op(() => env.R2_BUCKET.put(objectKey, file, options), {
        maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1200,
        onRetry: (err, attempt, delayMs) => {
          console.warn(`R2 direct put retry ${attempt} (wait=${delayMs}ms):`, err?.message || err);
        },
      });
    }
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
          fileSize: file.size,
          storageType: "r2",
          r2Key: objectKey,
        },
        folderPath
      );
      share = await writeMetadata(env, `r2:${objectKey}`, recordMetadata);
    }

    return new Response(JSON.stringify([{ src: `/file/r2:${objectKey}`, ...share }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    // 元数据写入失败时回滚已写入的 R2 对象，避免孤儿文件占用空间
    if (objectWritten && objectKey && typeof env.R2_BUCKET?.delete === "function" &&
        await canDiscardUncommittedFile(env, `r2:${objectKey}`)) {
      await env.R2_BUCKET.delete(objectKey).catch((delErr) => {
        console.warn(`R2 direct upload rollback delete failed (${objectKey}):`, delErr?.message || delErr);
      });
    }
    if (error instanceof UploadShareError) throw error;
    console.error("R2 upload error:", error);
    return errorResponse(`R2 upload failed: ${error.message}`);
  }
}
