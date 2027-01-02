// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
/* Shared browser download engine.
 *
 * Layered structure (zero runtime dependencies, no build step):
 *   1. Constants, URL policy, storage classification & error feedback
 *   2. In-app browser guard & native / blob delivery helpers
 *   3. Telegram OPFS + Service Worker spooling
 *   4. Protocol validation, backoff, cooldown, progress & stream primitives
 *   5. Resumable segmented Range transfer engine (downloadResumable)
 *   6. Unified web download scheduler (scheduleDownload / createScheduler)
 *
 * Exposes window.KVaultDownloadEngine and automatically mirrors its public
 * download API onto window.KVault for full backward compatibility.
 */

/**
 * @typedef {object} KVaultDownloadProgress
 * @property {"preparing" | "downloading" | "retrying" | "cooldown" | "offline" | "paused" | "saving" | "done"} status
 * @property {number} loaded - Retained bytes; in live mode, bytes emitted to the writer.
 * @property {number} total - Zero when not yet known.
 * @property {number} percent - At most 99 until done.
 * @property {number} speedBps
 * @property {number} etaSeconds
 * @property {number} cooldownSec
 * @property {number} activeLanes
 * @property {boolean} [canCancel]
 * @property {number} [segment]
 * @property {number} [attempt]
 * @property {true} [liveStream]
 * @property {number} [receivedBytes]
 * @property {number} [verifiedBytes]
 * @property {number} [emittedBytes]
 * @property {number} [reservedBytes]
 * @property {number} [peakReservedBytes]
 * @property {number} [peakSlots]
 * @property {number} [nextIndex]
 * @property {Record<string, number | null>} [metrics]
 */

/**
 * @typedef {object} KVaultDownloadWriter
 * @property {(chunk: { type: "write", position: number, data: Blob | Uint8Array<ArrayBuffer> }) => PromiseLike<void>} write
 * @property {(size: number) => PromiseLike<void>} [truncate]
 * @property {() => PromiseLike<void>} [close]
 * @property {() => PromiseLike<void>} [abort]
 */

/**
 * @typedef {object} KVaultResumableDownloadOptions
 * @property {string} [fileName]
 * @property {KVaultDownloadWriter | null} [writable]
 * @property {HeadersInit} [headers]
 * @property {RequestCredentials} [credentials]
 * @property {boolean} [autoSave]
 * @property {boolean} [offerSaveLocation]
 * @property {boolean} [requireTelegramChunks]
 * @property {boolean} [singleFileDownload] - One same-origin /file/ transfer from the web scheduler.
 * @property {boolean} [workspaceDownload] - Single file started from Files or transfer history.
 * @property {boolean} [reportSaving]
 * @property {boolean} [liveTelegram]
 * @property {boolean} [liveAttachment] - Probe a bounded HTTP attachment for a separate download manager.
 * @property {number} [liveBudgetBytes]
 * @property {number} [maxBlobBytes]
 * @property {number} [maxConcurrency]
 * @property {(update: KVaultDownloadProgress) => void} [onProgress]
 */

/**
 * @typedef {"storage-moved" | "exceeds-blob-budget" | "stream-unavailable"} KVaultDownloadFallbackReason
 * @typedef {(
 *   { ok: true, size: number, etag: string | null, lanes: number, metrics: Record<string, number | null>, blob?: Blob | null, liveStream?: true }
 *   | { liveAttachment: true, etag: string, size: number }
 *   | { fallbackNative: true, reason: KVaultDownloadFallbackReason, totalBytes: number, storageHint: string }
 *   | { requiresSaveLocation: true, totalBytes: number }
 * )} KVaultDownloadResult
 * @typedef {{ promise: Promise<KVaultDownloadResult>, pause: () => void, resume: () => void, cancel: () => void }} KVaultDownloadJob
 *
 * @typedef {{ size?: number | string, fileSize?: number | string, storageType?: string, storageMode?: string, storage?: string, targetMode?: string, telegramChunked?: boolean }} KVaultDownloadFileFields
 * @typedef {KVaultDownloadFileFields & { metadata?: KVaultDownloadFileFields }} KVaultDownloadFile
 *
 * @typedef {object} KVaultDownloadPresentation
 * @property {string} [fileName]
 * @property {number | string} [size]
 * @property {KVaultDownloadFile} [file]
 * @property {string} [source]
 * @property {string | URL} [guideUrl]
 * @property {boolean} [telegram]
 * @property {boolean} [accelerated]
 * @property {boolean} [quiet]
 * @property {boolean} [trackTransfer]
 * @property {() => boolean} [observeNativeAdmin] - Verified native owner opts in to sanitized transfer observation; never a download permission.
 * @property {boolean} [useBrowserStorage]
 * @property {boolean} [liveTelegram]
 * @property {boolean} [liveAttachment] - Only for an eligible Telegram landing page's explicit live action.
 * @property {boolean} [autoSave] - False disables the experimental live handoff.
 * @property {KVaultDownloadWriter} [writable] - Existing writer disqualifies the experimental live handoff.
 * @property {HeadersInit} [headers] - Forwarded only for the experimental live handoff.
 * @property {RequestCredentials} [credentials] - Forwarded only for the experimental live handoff.
 * @property {number} [maxConcurrency]
 * @property {() => boolean} [allowStart] - Guard each queued download or retry.
 * @property {(size: number) => void} [onPrepare]
 * @property {() => void} [onStart] - A URL download has a foreground job or was handed directly to the browser.
 * @property {(job: KVaultDownloadJob) => void} [onJob]
 * @property {(update: KVaultDownloadProgress) => void} [onProgress]
 * @property {() => void} [onMissing]
 * @property {() => void} [onSettled] - Called when a claimed scheduled transfer releases its slot.
 * @property {(message: string, type: "info" | "error" | "success", options?: { duration?: number, actionLabel?: string, action?: () => unknown }) => void} [notify]
 *
 * @typedef {{ blob: Blob, fileName?: string }} KVaultLocalDownload
 * @typedef {KVaultDownloadPresentation & (
 *   { url: string | URL }
 *   | { blob: Blob }
 *   | { loadBlob: () => KVaultLocalDownload | null | PromiseLike<KVaultLocalDownload | null> }
 * )} KVaultDownloadRequest
 *
 * @typedef {{ kind: "failed" | "interrupted" | "cancelled" | "live-unavailable" | "save-cancelled", type: "info" | "error", message: string, id?: string }} KVaultDownloadFeedback
 * @typedef {(
 *   { kind: "saved", size: number, details: KVaultDownloadResult }
 *   | { kind: "guided" | "duplicate" }
 *   | { kind: "handed-off", method: "native" | "blob" | "telegram-live" | "telegram-attachment", size?: number, reason?: KVaultDownloadFallbackReason, message?: string, details?: KVaultDownloadResult }
 *   | { kind: "needs-location", retry: (() => Promise<KVaultDownloadOutcome>) | null, message: string }
 *   | { kind: "failed" | "interrupted" | "cancelled" | "live-unavailable" | "save-cancelled", method?: "telegram-live", feedback?: KVaultDownloadFeedback, error?: unknown, browserRetry?: (() => Promise<KVaultDownloadOutcome>) | null, attachmentAttempted?: boolean }
 * )} KVaultSingleDownloadOutcome
 * @typedef {KVaultSingleDownloadOutcome | { kind: "batch", outcomes: KVaultSingleDownloadOutcome[], notStarted: number }} KVaultDownloadOutcome
 */

/** Download-owned error metadata; never widen Error for other APIs. */
/** @typedef {Error & {kind?:string, status?:number, retryAfterMs?:number, code?:string,
 * attachmentAttempted?:boolean, reason?:string}} DownloadFault */
(function (/** @type {typeof globalThis & Pick<Window,'KVault'|'KVaultTelegramLiveSession'>} */ scope) {
  "use strict";

  // =========================================================================
  // Layer 1: Constants, URL Policy, Classification & Error Feedback
  // =========================================================================

  var ENGINE_VERSION = "2.0.0";
  var DL_MAX_CONCURRENCY = 6;
  var TELEGRAM_MULTIPLEXED_LANES = 12;
  var DL_DEFAULT_MAX_BLOB_BYTES = 256 * 1024 * 1024;
  var TELEGRAM_WRITE_BYTES = 1024 * 1024;
  var TELEGRAM_BATCH_BYTES = 4 * TELEGRAM_WRITE_BYTES;
  var TELEGRAM_PART_BYTES = 18 * 1024 * 1024; // Scheduling only. HEAD defines actual part boundaries.
  var DL_MIN_SEGMENT_BYTES = 4 * 1024 * 1024;
  var MAX_TELEGRAM_SLICE_BYTES = 32 * 1024 * 1024;

  var SPOOL_DIR_NAME = "kvault-telegram-downloads";
  var SPOOL_WORKER_URL = "/assets/telegram-download/stream.js";
  var SPOOL_KEY_RE = /^\d{13}-[a-f0-9-]{36}$/;

  var INAPP_BROWSERS = [
    { key: "wechat", name: "微信", re: /micromessenger/i },
    { key: "qq", name: "QQ", re: /(^|\s)qq\/\d/i },
    { key: "qq", name: "QQ", re: /v1_(and|iph)_sq/i },
    { key: "weibo", name: "微博", re: /weibo/i },
    { key: "alipay", name: "支付宝", re: /alipayclient/i },
    { key: "dingtalk", name: "钉钉", re: /dingtalk/i },
    { key: "douyin", name: "抖音", re: /aweme/i },
  ];

  function isIOSDevice() {
    if (typeof navigator === "undefined") return false;
    var ua = navigator.userAgent || "";
    return /iPad|iPhone|iPod/i.test(ua) ||
      (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
  }

  function isAndroidDevice() {
    if (typeof navigator === "undefined") return false;
    return /Android/i.test(navigator.userAgent || "");
  }

  function isConstrainedMemoryDevice() {
    return isIOSDevice() || isAndroidDevice() ||
      (typeof navigator !== "undefined" && navigator.deviceMemory <= 4);
  }

  function copyViaSharedCore(text) {
    if (scope.KVault && typeof scope.KVault.copy === "function") {
      return scope.KVault.copy(text);
    }
    if (typeof navigator !== "undefined" && navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(String(text || ""))
        .then(function () { return true; })
        .catch(function () { return false; });
    }
    return Promise.resolve(false);
  }

  function defaultDownloadNotice(message, type, options) {
    if (scope.KVault && typeof scope.KVault.showToast === "function") {
      scope.KVault.showToast(message, type, options);
    }
  }

  function isChunkedTelegramDownload(file, url) {
    if (!file || typeof file !== "object") return false;
    var meta = (file.metadata && typeof file.metadata === "object") ? file.metadata : {};
    /* 后端类型可能出现在条目顶层（列表 / share-info）或 metadata 里（本地历史）。
       键名会骗人：从 Telegram 迁移到 R2 的对象仍以 telegram: 开头，所以只要
       storage 明确且不是 Telegram，就必须直接否定，不能再看 URL 前缀。 */
    var storages = [
      file.storageType, file.storageMode, file.storage, file.targetMode,
      meta.storageType, meta.storageMode, meta.storage, meta.targetMode,
    ]
      .filter(function (value) { return Boolean(value); })
      .map(function (value) { return String(value).toLowerCase(); });
    /* 任意一处明确写着非 Telegram 后端，就以它为准（历史条目可能保留旧的
       storageMode=telegram，而文件其实已经迁移到 R2）。 */
    if (storages.some(function (value) { return value !== "telegram" && value !== "telegram-chunked"; })) {
      return false;
    }
    var storage = storages[0] || "";

    /* 元数据写明的结论次之：telegramChunked 是上传/迁移时落库的事实 */
    var chunked = file.telegramChunked !== undefined ? file.telegramChunked : meta.telegramChunked;
    if (chunked === true) return true;
    if (chunked === false) return false;

    var size = Number(file.size || file.fileSize || meta.fileSize || meta.size) || 0;
    return size > 20 * 1024 * 1024 &&
      (storage === "telegram" || /\/file\/telegram(?::|%3a)/i.test(String(url || "")));
  }

  function webDownloadUrl(raw) {
    if (!raw) return null;
    try {
      var url = new URL(raw, window.location.href);
      if (url.username || url.password) return null;
      if (url.protocol === "http:" || url.protocol === "https:") return url;
      if (url.protocol === "blob:" && url.origin === window.location.origin) return url;
      if (url.protocol === "data:" && /^data:(?:application\/pdf|image\/[a-z0-9.+-]+)[;,]/i.test(url.href)) return url;
    } catch (err) { /* malformed download URL */ }
    return null;
  }

  function downloadGuideUrl(raw, target) {
    var safe = webDownloadUrl(raw || target);
    var current = new URL(window.location.href);
    if (!safe || safe.origin !== current.origin || !/^https?:$/.test(safe.protocol)) {
      return current.origin + current.pathname;
    }
    // Only public share query data may be opened or placed on the clipboard.
    var guide = new URL(safe.origin);
    guide.pathname = safe.pathname;
    if (guide.pathname === "/api/manage/collect" && safe.searchParams.has("download")) {
      guide.pathname = "/admin/shares";
    }
    if (["/", "/index.html", "/index2.html", "/upload", "/upload.html"].includes(guide.pathname) &&
        /^\d{6}$/.test(safe.searchParams.get("airdrop") || "")) {
      guide.searchParams.set("airdrop", safe.searchParams.get("airdrop"));
    } else if (guide.pathname === "/share.html") {
      var bundle = safe.searchParams.get("b");
      var share = safe.searchParams.get("s") || safe.searchParams.get("slug") || safe.searchParams.get("id");
      if (bundle) guide.searchParams.set("b", bundle);
      else if (share) guide.searchParams.set("s", share);
    } else if (guide.pathname.startsWith("/file/") && safe.searchParams.get("b")) {
      guide.searchParams.set("b", safe.searchParams.get("b"));
    }
    return guide.href;
  }

  function downloadStorageHint(file) {
    var meta = file?.metadata;
    return String(meta?.storageType || meta?.storage || file?.storageType ||
      file?.storageMode || file?.storage || file?.targetMode || "").toLowerCase();
  }

  /**
   * Chooses a local strategy; the downloader still probes ambiguous metadata
   * before relying on storage classification or attempting native fallback.
   * @param {Pick<KVaultDownloadPresentation, "file" | "telegram" | "accelerated">} input
   * @param {URL} url
   * @returns {"native" | "probe" | "telegram"}
   */
  function downloadStrategy(input, url) {
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/file/")) return "native";
    if (input.telegram || isChunkedTelegramDownload(input.file, url.href)) return "telegram";
    if (input.accelerated) return "probe";
    var file = input.file || {};
    var meta = file.metadata || {};
    var hint = downloadStorageHint(file);
    var explicit = file.telegramChunked ?? meta.telegramChunked;
    // In particular, old upload history, Show and URL-only preview have no
    // reliable classification. Unknown is not the same as ordinary storage.
    if (explicit === false || (hint && hint !== "telegram" && hint !== "telegram-chunked")) return "native";
    return "probe";
  }

  function resolveDownloadSegmentSize(totalBytes) {
    var MB = 1024 * 1024;
    var size = Number(totalBytes) || 0;
    if (size <= 32 * MB) return 4 * MB;
    if (size <= 256 * MB) return 8 * MB;
    return 16 * MB;
  }

  // The picker and the transfer can both reject with AbortError. Callers leave
  // the preparation phase before constructing the job, including sync failures.
  function downloadErrorFeedback(error, preparing) {
    if (error?.message === "__CANCELLED__") {
      return { kind: "cancelled", message: "已取消下载", type: "info" };
    }
    if (error?.name === "AbortError") {
      return preparing
        ? { kind: "save-cancelled", message: "未选择保存位置，下载未开始", type: "info" }
        : { kind: "interrupted", message: "下载已中断，请重试", type: "error" };
    }
    return {
      kind: "failed",
      type: "error",
      message: error?.message || (preparing ? "无法准备文件下载" : "分片下载失败，请稍后重试"),
    };
  }

  // Only the downloader's successful HEAD probe may authorize native fallback.
  // Ordinary accelerated downloads also use this engine; keep their fallbacks.
  function canFallbackToNativeDownload(result, requireTelegramChunks) {
    return Boolean(
      result?.fallbackNative &&
      result.storageHint !== "telegram-chunked" &&
      (result.reason === "storage-moved" || (
        !requireTelegramChunks &&
        (result.reason === "exceeds-blob-budget" || result.reason === "stream-unavailable")
      ))
    );
  }

  // =========================================================================
  // Layer 2: In-App Browser Guard & Native / Blob Delivery Helpers
  // =========================================================================
  // 微信 / QQ 内置 WebView 屏蔽附件下载：检测 UA → 拦下下载 → 尽力唤起系统浏览器
  // → 弹引导层兜底。QQ Android（X5 白名单）与 iOS WKWebView 均受平台限制无法自动
  // 跳转，因此同步自动复制安全指引链接并提示精确的右上角菜单项。

  /** 命中则返回 { key, name }，否则 null */
  function detectInAppBrowser() {
    if (typeof navigator === "undefined") return null;
    var ua = navigator.userAgent || "";
    for (var i = 0; i < INAPP_BROWSERS.length; i++) {
      if (INAPP_BROWSERS[i].re.test(ua)) {
        return { key: INAPP_BROWSERS[i].key, name: INAPP_BROWSERS[i].name };
      }
    }
    return null;
  }

  /** Android 的通用 VIEW+BROWSABLE intent:// 唤起串（纯函数，便于测试） */
  function buildBrowserIntentUrl(url) {
    var pu;
    try { pu = new URL(url, window.location.href); } catch (e) { return ""; }
    if (pu.protocol !== "http:" && pu.protocol !== "https:") return "";
    return "intent://" + pu.host + pu.pathname + pu.search +
      "#Intent;scheme=" + pu.protocol.replace(":", "") +
      ";action=android.intent.action.VIEW" +
      ";category=android.intent.category.BROWSABLE" +
      ";S.browser_fallback_url=" + encodeURIComponent(pu.href) +
      ";end";
  }

  /* 用隐藏 iframe 派发 intent（避免部分 WebView 在捕获阶段吞掉 location 赋值） */
  function tryIntentIframe(intent) {
    try {
      if (typeof document === "undefined" || !document.body) return false;
      var ifr = document.createElement("iframe");
      ifr.setAttribute("src", intent);
      ifr.style.cssText = "display:none;width:0;height:0;border:0;position:absolute;";
      document.body.appendChild(ifr);
      setTimeout(function () {
        if (ifr && ifr.parentNode) ifr.parentNode.removeChild(ifr);
      }, 1500);
      return true;
    } catch (e) {
      return false;
    }
  }

  function openInDefaultBrowser(url) {
    var target = url;
    try { target = new URL(url, window.location.href).href; } catch (e) { /* 保持原样 */ }
    if (!target) return "none";

    if (isAndroidDevice()) {
      var intent = buildBrowserIntentUrl(target);
      if (intent) {
        if (!tryIntentIframe(intent)) {
          try { window.location.href = intent; } catch (e) { /* 落到 window.open */ }
        }
        return "intent";
      }
    }
    try {
      window.open(target, "_blank", "noopener");
      return "open";
    } catch (e) {
      return "none";
    }
  }

  var inappEl = null;

  function ensureInAppEl() {
    if (inappEl) return inappEl;
    if (typeof document === "undefined" || !document.body) return null;
    var el = document.createElement("div");
    el.className = "kv-inapp";
    el.hidden = true;
    /* 结构里没有拼接任何外部输入：URL 走 textContent 写入，避免注入 */
    el.innerHTML =
      '<div class="kv-inapp__mask" data-act="close"></div>' +
      '<div class="kv-inapp__card" role="dialog" aria-modal="true" aria-label="请在浏览器中打开">' +
      '  <div class="kv-inapp__arrow" aria-hidden="true">&#8599;</div>' +
      '  <div class="kv-inapp__title">请在浏览器中打开</div>' +
      '  <div class="kv-inapp__desc">检测到你正在 <b data-role="name">当前</b> 内置浏览器中。' +
      '该环境不支持直接下载文件，请改用系统浏览器打开后再下载。</div>' +
      '  <div class="kv-inapp__tip" data-role="tip"></div>' +
      '  <div class="kv-inapp__url" data-role="url"></div>' +
      '  <div class="kv-inapp__acts">' +
      '    <button type="button" class="kv-inapp__btn kv-inapp__btn--primary" data-act="copy">复制链接</button>' +
      '    <button type="button" class="kv-inapp__btn" data-act="open">再次尝试打开</button>' +
      '  </div>' +
      '  <button type="button" class="kv-inapp__close" data-act="close" aria-label="关闭">&times;</button>' +
      '</div>';
    document.body.appendChild(el);

    el.addEventListener("click", function (e) {
      var btn = e.target && 'closest' in e.target && typeof e.target.closest === 'function'
          ? e.target.closest("[data-act]") : null;
      if (!btn) return;
      var act = btn.getAttribute("data-act");
      var url = el.getAttribute("data-open") || "";
      if (act === "close") {
        el.hidden = true;
        el.classList.remove("is-open");
      } else if (act === "copy") {
        copyViaSharedCore(url).then(function (ok) {
          if (!ok) return;
          var old = btn.getAttribute("data-label") || "复制链接";
          btn.textContent = "已复制 ✓";
          btn.disabled = true;
          setTimeout(function () { btn.textContent = old; btn.disabled = false; }, 1600);
        });
      } else if (act === "open") {
        openInDefaultBrowser(url);
      }
    });
    inappEl = el;
    return el;
  }

  function guideTipHtml(env) {
    var dots = "<b>&middot;&middot;&middot;</b>";
    if (isIOSDevice()) {
      return "请点击右上角 " + dots + " → 选择「在 Safari 中打开」";
    }
    if (env && env.key === "qq") {
      return "QQ 不支持自动跳转，请点右上角 " + dots + " →「用浏览器打开」";
    }
    return "请点击右上角 " + dots + " → 选择「在浏览器中打开」";
  }

  function showInAppGuide(url, env) {
    var el = ensureInAppEl();
    if (!el) return;
    var nameEl = el.querySelector("[data-role='name']");
    var urlEl = el.querySelector("[data-role='url']");
    var tipEl = el.querySelector("[data-role='tip']");
    if (nameEl) nameEl.textContent = (env && env.name) || "当前";
    if (urlEl) urlEl.textContent = url;
    if (tipEl) tipEl.innerHTML = guideTipHtml(env);
    el.setAttribute("data-open", url);
    el.hidden = false;
    el.classList.add("is-open");

    /* 必须在点击同一手势内触发复制，否则 iOS 会拒绝写剪贴板 */
    var btn = el.querySelector("[data-act='copy']");
    if (url && btn) {
      try {
        copyViaSharedCore(url).then(function (ok) {
          if (ok && !el.hidden) btn.textContent = "已复制，去粘贴";
        });
      } catch (e) { /* 复制失败无所谓，手动按钮还在 */ }
    }
  }

  function guardDownload(url) {
    var env = detectInAppBrowser();
    if (!env) return false;
    try {
      if (!(env.key === "qq" && isAndroidDevice())) {
        openInDefaultBrowser(url);
      }
      showInAppGuide(url, env);
    } catch (e) { /* 引导失败也不能让下载静默消失 */ }
    return true;
  }

  function isDownloadLink(a, href) {
    if (!href) return false;
    if (/^(blob:|data:|javascript:|mailto:|tel:|about:|#)/i.test(href)) return false;
    if (a && a.hasAttribute && a.hasAttribute("download")) return true;
    if (/[?&]dl=1(&|$)/i.test(href)) return true;
    if (/\/api\/[a-z0-9_\-\/]*download/i.test(href)) return true;
    return false;
  }

  var guardedDocs = typeof WeakSet !== "undefined" ? new WeakSet() : null;

  // Adopt legacy download anchors too. Idempotent per document so duplicate boot
  // or manual calls never attach duplicate capture listeners.
  function installDownloadGuard(targetDoc) {
    var doc = targetDoc || (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.addEventListener !== "function") return;
    if (guardedDocs ? guardedDocs.has(doc) : doc.__kvDownloadGuardBound) return;
    if (guardedDocs) guardedDocs.add(doc);
    else doc.__kvDownloadGuardBound = true;

    doc.addEventListener("click", function (event) {
      var link = event.target?.closest?.("a[href]");
      if (!link || link.hasAttribute("data-kv-scheduled") || event.defaultPrevented ||
          event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var href = link.getAttribute("href") || "";
      if (!isDownloadLink(link, href)) return;
      var target = webDownloadUrl(href);
      if (!target || (target.origin !== window.location.origin && !link.hasAttribute("download"))) return;
      event.preventDefault();
      event.stopPropagation();
      scheduleDownload({ url: href, fileName: link.getAttribute("download") || "" });
    }, true);
  }

  function handOffDownload(url, fileName, navigate) {
    var a = document.createElement("a");
    a.href = url;
    a.setAttribute("data-kv-scheduled", "");
    if (navigate) a.target = "_blank";
    else a.download = fileName || "";
    a.rel = navigate ? "noopener noreferrer" : "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); }
  }

  function triggerBlobSave(blob, fileName) {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    var href = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = href;
    a.download = fileName || "download";
    a.rel = "noopener";
    a.style.display = "none";
    try {
      document.body.appendChild(a);
      a.click();
    } finally {
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(href); }, 60000);
    }
  }

  function resumableUrl(url, source) {
    var target = new URL(url, window.location.href);
    if (source) target.searchParams.set("downloadSource", source);
    return target.href;
  }

  /**
   * Prepares the URL and an optional writer for large files. Call from the
   * user gesture when the native picker may open; a cancelled picker rejects.
   * @param {string | URL} url
   * @param {string} fileName
   * @param {number} size
   * @param {string} [source]
   * @param {{ useBrowserStorage?: boolean }} [options]
   * @returns {Promise<{ url: string, writable: KVaultDownloadWriter | null }>}
   */
  async function prepareResumableDownload(url, fileName, size, source, options) {
    var target = resumableUrl(url, source);
    var writable = null;
    // A separate user action can choose the browser's bounded staging path.
    if (!options?.useBrowserStorage && size > DL_DEFAULT_MAX_BLOB_BYTES &&
        typeof window.showSaveFilePicker === "function") {
      try {
        var handle = await window.showSaveFilePicker({ suggestedName: fileName || "download" });
        writable = await handle.createWritable();
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
      }
    }
    return { url: target, writable: writable };
  }

  // =========================================================================
  // Layer 3: Telegram OPFS + Service Worker Spooling
  // =========================================================================

  function canStageTelegramDownload() {
    try {
      return typeof navigator !== "undefined" &&
        typeof navigator.storage?.getDirectory === "function" &&
        Boolean(navigator.serviceWorker);
    } catch (err) {
      return false; // Storage access can be denied in a sandboxed iframe.
    }
  }

  async function cleanTelegramDownloadSpools() {
    try {
      var root = await navigator.storage.getDirectory();
      var folder = await root.getDirectoryHandle(SPOOL_DIR_NAME);
      var cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for await (var entryPair of folder.entries()) {
        var name = entryPair[0];
        var entry = entryPair[1];
        if (entry.kind === "file" && SPOOL_KEY_RE.test(name) && Number(name.split("-")[0]) < cutoff) {
          await folder.removeEntry(name).catch(function () {});
        }
      }
    } catch (err) { /* Unsupported storage, or no download directory yet. */ }
  }

  async function telegramDownloadWorker(signal) {
    var registration = await navigator.serviceWorker.register(SPOOL_WORKER_URL);
    if (signal.aborted) throw new Error("__CANCELLED__");
    var worker = registration.active || registration.installing || registration.waiting;
    if (worker && worker.state !== "activated") {
      await new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { done(new Error("下载组件启动超时")); }, 10000);
        function done(error) {
          clearTimeout(timer);
          worker.removeEventListener("statechange", onState);
          signal.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve();
        }
        function onState() {
          if (worker.state === "activated") done();
          else if (worker.state === "redundant") done(new Error("下载组件无法启动"));
        }
        function onAbort() { done(new Error("__CANCELLED__")); }
        worker.addEventListener("statechange", onState);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        else onState();
      });
    }
    if (!worker) throw new Error("下载组件不可用");
    return worker;
  }

  // Start loading the writer alongside Service Worker registration. Only the
  // temporary OPFS handle crosses this boundary, never a user-picked file.
  function startTelegramSpoolWriter() {
    if (typeof Worker !== "function" || isConstrainedMemoryDevice()) return null;
    var worker;
    try { worker = new Worker("/assets/js/telegram-spool-worker.js"); }
    catch { return null; }
    var pending = new Map(), nextId = 0, stopped = false, buffers = [];

    function stop(error) {
      if (stopped) return;
      stopped = true;
      worker.terminate();
      buffers.length = 0;
      pending.forEach(function (task) {
        clearTimeout(task.timer);
        task.reject(error || new Error("浏览器临时文件写入中断"));
      });
      pending.clear();
    }
    worker.onerror = worker.onmessageerror = function () { stop(); };
    worker.onmessage = function (event) {
      var reply = event.data, task = pending.get(reply?.id);
      if (!task || reply.type !== task.type || reply.ok !== true) {
        var error = new Error("浏览器临时文件写入失败");
        if (reply?.quota) error.name = "QuotaExceededError";
        stop(error);
        return;
      }
      if (reply.buffer?.byteLength === TELEGRAM_WRITE_BYTES && buffers.length < 2) buffers.push(reply.buffer);
      clearTimeout(task.timer);
      pending.delete(reply.id);
      task.resolve();
    };

    function send(type, fields, transfer) {
      return new Promise(function (resolve, reject) {
        if (stopped) { reject(new Error("浏览器临时文件写入中断")); return; }
        var id = ++nextId;
        var timer = setTimeout(stop, type === "open" || type === "abort" ? 3000 : 120000);
        pending.set(id, { type: type, resolve: resolve, reject: reject, timer: timer });
        try { worker.postMessage(Object.assign({ id: id, type: type }, fields), transfer || []); }
        catch (error) { stop(error); }
      });
    }

    return {
      stop: stop,
      buffers: buffers,
      open: async function (handle) {
        await send("open", { handle: handle });
        return {
          async write({ position, data }) {
            var bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
            await send("write", { position: position, bytes: bytes }, [bytes.buffer]);
          },
          truncate: function (size) { return send("truncate", { size: size }); },
          async close() { try { await send("close"); } finally { stop(); } },
          async abort() { try { if (!stopped) await send("abort"); } finally { stop(); } },
        };
      },
    };
  }

  async function openTelegramDownloadSpool(totalBytes, signal) {
    if (!canStageTelegramDownload() || signal.aborted) return null;
    function cancelled() { return new Error("__CANCELLED__"); }
    var storage = navigator.storage;
    var folder;
    var name;
    var dedicated;
    try {
      if (typeof storage.estimate === "function") {
        /** @type {StorageEstimate} */
        var estimate = await untilDownloadAbort(storage.estimate().catch(function () { return {}; }), signal, cancelled);
        if (estimate.quota > 0 && estimate.quota - estimate.usage < totalBytes) return null;
      }
      // Opening OPFS needn't wait for worker activation. Don't create a
      // temporary file until both are ready and the quota check has passed.
      // The browser may leave permission/storage preparation pending. At this
      // stage no file exists: cancellation can release the waiting job and
      // stop its dedicated worker without waiting for the browser.
      if (signal.aborted) throw cancelled();
      dedicated = startTelegramSpoolWriter();
      var [worker, directory] = await untilDownloadAbort(Promise.all([
        telegramDownloadWorker(signal),
        storage.getDirectory().then(function (root) {
          if (signal.aborted) throw cancelled();
          return root.getDirectoryHandle(SPOOL_DIR_NAME, { create: true });
        }),
      ]), signal, cancelled);
      if (signal.aborted) throw cancelled();
      folder = directory;
      name = Date.now() + "-" + crypto.randomUUID();
      var handle = await folder.getFileHandle(name, { create: true });
      // Fallback is safe only during initialization, before the first Range.
      var writer;
      if (dedicated) {
        try { writer = await dedicated.open(handle); }
        catch { dedicated.stop(); dedicated = null; }
      }
      if (!writer) writer = await handle.createWritable();
      return {
        name: name,
        worker: worker,
        writer: writer,
        buffers: dedicated?.buffers,
        remove: function () { return folder.removeEntry(name).catch(function () {}); },
      };
    } catch (err) {
      dedicated?.stop();
      if (name) await folder.removeEntry(name).catch(function () {});
      return null;
    }
  }

  function saveTelegramDownloadSpool(spool, fileName, signal) {
    return new Promise(function (resolve, reject) {
      if (signal.aborted) { reject(new Error("__CANCELLED__")); return; }
      var channel = new MessageChannel();
      var port = channel.port1;
      var frame;
      var finished = false;
      var timer = setTimeout(function () { finish(new Error("浏览器未启动保存")); }, 20000);
      function finish(error) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        spool.worker.removeEventListener?.("statechange", onWorkerState);
        if (error) port.postMessage("cancel");
        port.close();
        if (frame) frame.remove();
        if (error) reject(error);
        else resolve();
      }
      function cancel() {
        finish(new Error("__CANCELLED__"));
      }
      function onWorkerState() {
        if (spool.worker.state === "redundant") finish(new Error("下载组件已停止"));
      }
      signal.addEventListener("abort", cancel, { once: true });
      spool.worker.addEventListener?.("statechange", onWorkerState);
      port.onmessageerror = function () { finish(new Error("下载组件通信失败")); };
      port.onmessage = function (event) {
        if (event.data === "ready" && !frame) {
          frame = document.createElement("iframe");
          frame.hidden = true;
          frame.src = "/assets/telegram-download/" + spool.name;
          document.body.appendChild(frame);
        } else if (event.data === "started") {
          clearTimeout(timer);
        } else if (event.data === "done") {
          finish();
        } else if (event.data === "failed") {
          finish(new Error("浏览器无法保存 Telegram 下载文件"));
        }
      };
      try {
        spool.worker.postMessage({ id: spool.name, fileName: fileName }, [channel.port2]);
      } catch (error) {
        channel.port2.close();
        finish(error);
      }
    });
  }

  // =========================================================================
  // Layer 4: Protocol Validation, Backoff, Cooldown, Progress & Stream
  // =========================================================================

  // A Retry-After applies to other downloads to the same origin in this page.
  // Keep deadlines even if the throttled job is cancelled.
  var downloadCooldowns = new Map();

  function pruneExpiredCooldowns() {
    var now = Date.now();
    downloadCooldowns.forEach(function (until, key) {
      if (until <= now) downloadCooldowns.delete(key);
    });
  }

  function downloadError(message, kind) {
    /** @type {DownloadFault} */
    var error = new Error(message);
    error.kind = kind;
    return error;
  }

  function downloadLength(headers) {
    var value = headers.get("Content-Length");
    if (value === null) return null;
    var length = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(length)) {
      throw downloadError("无效的响应长度", "invalid");
    }
    return length;
  }

  function strongDownloadTag(tag) {
    return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag : "";
  }

  function validateResponseTag(res, meta) {
    var tag = res.headers.get("ETag");
    if (!meta.observedTag) {
      // Some origins only supply the validator on GET. Pin the first response,
      // including an absent tag, before any other lane consumes its body.
      meta.observedTag = true;
      meta.tag = tag;
      meta.etag = strongDownloadTag(tag);
      if (!meta.modified) meta.modified = res.headers.get("Last-Modified");
    }
    if (tag !== meta.tag || (!meta.etag && meta.modified && res.headers.get("Last-Modified") !== meta.modified)) {
      throw downloadError("下载期间文件版本已改变", "version");
    }
  }

  function validateContentRange(res, start, end, size) {
    var expected = "bytes " + start + "-" + end + "/" + size;
    if (res.status !== 206 || res.headers.get("Content-Range") !== expected) {
      throw downloadError("分段响应的字节区间不符", "invalid");
    }
  }

  function validateExpectedLength(actual, expected) {
    if (actual !== null && expected !== null && actual !== expected) {
      throw downloadError("响应长度与文件信息不符", "invalid");
    }
  }

  function telegramDownloadLayout(meta) {
    var invalid = "无法确认 Telegram 分片边界，请刷新页面后重试。";
    if (!meta.supportsRange || !meta.length) throw new Error(invalid);
    if (meta.lengths === null) {
      var chunkSize = Number(meta.chunkSize);
      if (!/^\d+$/.test(meta.chunkSize) || chunkSize < 1 || chunkSize > MAX_TELEGRAM_SLICE_BYTES) {
        throw new Error(invalid);
      }
      return { lengths: null, chunkSize: chunkSize };
    }
    // An explicit manifest is authoritative, even when a nominal size also exists.
    var total = 0;
    var lengths = meta.lengths.split(",").map(function (value) {
      var size = Number(value);
      if (!/^\d+$/.test(value) || size < 1 || size > MAX_TELEGRAM_SLICE_BYTES) throw new Error(invalid);
      total += size;
      return size;
    });
    if (total !== meta.length) throw new Error(invalid);
    return { lengths: lengths, chunkSize: 0 };
  }

  function parseDownloadRetryAfter(headerVal) {
    if (!headerVal) return 0;
    var raw = String(headerVal).trim();
    if (!raw) return 0;
    var secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.round(secs * 1000);
    var ts = Date.parse(raw);
    if (Number.isFinite(ts)) return Math.max(0, ts - Date.now());
    return 0;
  }

  function computeDownloadBackoff(attempt, baseMs, maxMs, retryAfterMs) {
    var exp = Math.min(maxMs || 15000, (baseMs || 400) * Math.pow(2, Math.max(0, (attempt || 1) - 1)));
    var floor = Math.ceil(exp / 2);
    var jittered = floor + Math.floor(Math.random() * Math.max(1, exp - floor));
    var explicitMs = Number(retryAfterMs) || 0;
    if (explicitMs > 0) {
      return Math.max(jittered, explicitMs + 500 + Math.floor(Math.random() * 600));
    }
    return Math.min(30000, jittered);
  }

  function estimateDownloadTimeout(bytes, observedBps) {
    var b = Number(bytes) || 0;
    var bps = Number(observedBps) || 0;
    if (bps > 0 && b > 0) {
      return Math.min(300000, Math.max(30000, Math.round((b / bps) * 1000 * 3 + 20000)));
    }
    var mb = b / (1024 * 1024);
    return Math.min(300000, Math.max(30000, Math.round(30000 + mb * 2000)));
  }

  function isTransientDownloadStatus(status) {
    return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
  }

  function sanitizeBaseHeaders(rawHeaders) {
    var headers = {};
    if (!rawHeaders) return headers;
    var entries = typeof Headers === "function" ? new Headers(rawHeaders).entries() : Object.entries(rawHeaders);
    for (var pair of entries) {
      if (!/^(range|if-range|x-kvault-download-start|x-kvault-path-prefetch)$/i.test(pair[0])) headers[pair[0]] = pair[1];
    }
    return headers;
  }

  function createWakeSignal() {
    var waiters = new Set();
    return {
      notify: function () {
        if (!waiters.size) return;
        var list = Array.from(waiters);
        waiters.clear();
        for (var i = 0; i < list.length; i++) list[i]();
      },
      wait: function (ms) {
        return new Promise(function (resolve) {
          var timer;
          function finish() {
            clearTimeout(timer);
            waiters.delete(finish);
            resolve();
          }
          waiters.add(finish);
          if (Number.isFinite(ms)) {
            timer = setTimeout(finish, Math.min(2147483647, Math.max(0, ms)));
          }
        });
      },
    };
  }

  // Do not wait for a stalled consumer to acknowledge cancellation. Observe the
  // eventual result as well, so a late rejection or response cannot reopen a job.
  function untilDownloadAbort(promise, signal, onAbort, discard) {
    return new Promise(function (resolve, reject) {
      function stop() { reject(onAbort()); }
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      Promise.resolve(promise).then(function (value) {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) { try { discard?.(value); } catch (_) { /* stale result */ } }
        else resolve(value);
      }, function (err) {
        signal.removeEventListener("abort", stop);
        reject(err);
      });
    });
  }

  function createProgressTracker(state) {
    var sampleAt = Date.now();
    var sampleBytes = 0;
    var lastReport = 0;
    var lastStatus = "";
    var progressTimer = null;

    function clearTimer() {
      if (progressTimer !== null) clearTimeout(progressTimer);
      progressTimer = null;
    }

    function report(status, extra, flush) {
      var onProgress = state.opts.onProgress;
      if (typeof onProgress !== "function" || state.cancelled || state.liveError) return;
      if (state.paused) status = "paused";
      else if (status === "downloading" && state.offline()) status = "offline";
      var now = Date.now();
      // Speed counts network traffic; progress counts only bytes still retained by this job.
      // Publish discarded read-ahead even inside the throttle window.
      var retained = Math.max(0, state.total ? Math.min(state.total, state.loaded) : state.loaded);
      var delay = status === "downloading" ? 100 : status === "cooldown" ? 1000 : 0;
      var elapsed = Math.max(0, now - lastReport);
      if (!flush && retained >= state.displayed && status === lastStatus && elapsed < delay) {
        if (retained > state.displayed && progressTimer === null) {
          // Render the latest bytes even if no further response chunks arrive before the window ends.
          progressTimer = setTimeout(function () {
            progressTimer = null;
            report(state.cooldownUntil() > Date.now() ? "cooldown" : "downloading", null, true);
          }, delay - elapsed);
        }
        return;
      }
      clearTimer();
      lastStatus = status;
      lastReport = now;
      state.displayed = retained;
      var transferring = status === "downloading";
      onProgress(Object.assign({
        loaded: state.displayed,
        // Received bytes are not a Content-Length. Leave an unknown total indeterminate.
        total: state.total || 0,
        percent: status === "done" ? 100 : state.total ? Math.min(99, Math.round(100 * state.displayed / state.total)) : 0,
        speedBps: transferring ? state.speed : 0,
        etaSeconds: transferring && state.total && state.speed > 0 ? Math.ceil((state.total - state.displayed) / state.speed) : 0,
        cooldownSec: status === "cooldown" ? Math.max(1, Math.ceil((state.cooldownUntil() - now) / 1000)) : 0,
        activeLanes: state.paused ? 0 : state.active,
        status: status,
      }, state.liveMode ? {
        liveStream: true, receivedBytes: state.metrics.receivedBytes, verifiedBytes: state.metrics.verifiedBytes,
        emittedBytes: state.metrics.emittedBytes, reservedBytes: state.metrics.reservedBytes,
        peakReservedBytes: state.metrics.peakReservedBytes, peakSlots: state.metrics.peakSlots, nextIndex: state.metrics.nextIndex,
      } : null, extra));
    }

    function recordReceived(bytes) {
      if (state.metrics.firstByteMs === null) state.metrics.firstByteMs = Date.now() - state.startedAt;
      state.metrics.receivedBytes += bytes;
      // Live progress counts only successful sequential writes, never speculative network traffic.
      if (!state.liveMode) state.loaded += bytes;
      sampleBytes += bytes;
      var now = Date.now();
      if (now - sampleAt >= 350) {
        var rate = 1000 * sampleBytes / (now - sampleAt);
        state.speed = state.speed ? 0.35 * rate + 0.65 * state.speed : rate;
        sampleBytes = 0;
        sampleAt = now;
      }
      report(state.cooldownUntil() > now ? "cooldown" : "downloading");
    }

    function resetSample() {
      sampleAt = Date.now();
      sampleBytes = 0;
      state.speed = 0;
    }

    function resetForAttempt() {
      clearTimer();
      state.loaded = 0;
      state.displayed = 0;
      resetSample();
    }

    return {
      clearTimer: clearTimer,
      report: report,
      reportOnline: function () {
        // Do not revive an old speed/ETA before fresh bytes arrive.
        if (lastStatus === "offline" && !state.offline()) report("preparing", null, true);
      },
      recordReceived: recordReceived,
      resetSample: resetSample,
      resetForAttempt: resetForAttempt,
    };
  }

  async function readResponseBody(res, touch, check, signal, accept, streamingWrite, maxBuffered) {
    if (!res.body?.getReader) {
      // Older fetch implementations expose only arrayBuffer. Admit one framed,
      // unencoded response within the byte reservation.
      var length = downloadLength(res.headers);
      if (length === null || length > maxBuffered || res.headers.has("Content-Encoding")) {
        throw downloadError("浏览器无法流式读取下载响应", "no-stream");
      }
      var bytes = new Uint8Array(await res.arrayBuffer());
      check();
      validateExpectedLength(bytes.byteLength, length);
      touch(streamingWrite);
      if (length) await accept(bytes);
      return;
    }
    var reader = res.body.getReader();
    var finished = false;
    function stop() { reader.cancel().catch(function () {}); }
    signal.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        var step = await reader.read();
        check();
        if (step.done) { finished = true; return; }
        if (!step.value.byteLength) continue;
        touch(streamingWrite);
        var written = accept(step.value);
        if (streamingWrite) {
          await written;
          check();
          touch(false);
        }
      }
    } finally {
      signal.removeEventListener("abort", stop);
      if (!finished && !signal.aborted) stop();
      reader.releaseLock();
    }
  }

  // A BYOB reader returns the detached buffer, including the prefix filled by earlier reads.
  function tryByteReader(body) {
    if (!body?.getReader) return null;
    try { return body.getReader({ mode: "byob" }); }
    catch (err) {
      if (err?.name !== "TypeError") throw err;
      return null;
    }
  }

  async function readTelegramBatches(reader, remaining, touch, check, signal, record, write, buffers) {
    var finished = false;
    function stop() { reader.cancel().catch(function () {}); }
    signal.addEventListener("abort", stop, { once: true });
    try {
      var received = 0;
      while (received < remaining) {
        var size = Math.min(TELEGRAM_WRITE_BYTES, remaining - received);
        var buffer = (size === TELEGRAM_WRITE_BYTES && buffers?.pop()) || new ArrayBuffer(size);
        var filled = 0;
        while (filled < size) {
          var step = await reader.read(new Uint8Array(buffer, filled, size - filled));
          check();
          if (step.done) {
            finished = true;
            throw new Error("分段下载提前中断");
          }
          buffer = step.value.buffer;
          var count = step.value.byteLength;
          if (!count) continue;
          filled += count;
          received += count;
          touch(true);
          record(count);
          if (filled < size) touch(false);
        }
        if (received === remaining) {
          // Never transfer the final batch's backing to the EOF probe.
          touch(false);
          var tail = await reader.read(new Uint8Array(1));
          check();
          if (!tail.done) throw downloadError("分段响应超出请求长度", "invalid");
          finished = true;
          touch(true);
        }
        await write(new Uint8Array(buffer, 0, size), size);
        if (!finished) {
          check();
          touch(false);
        }
      }
    } finally {
      signal.removeEventListener("abort", stop);
      if (!finished && !signal.aborted) stop();
      reader.releaseLock();
    }
  }

  // One batch belongs to the positional writer while the reader fills the
  // other. Recycle a BYOB buffer only after its write completes, submit the
  // tail only after EOF and drain pending writes before retrying a Range.
  async function readTelegramToDisk(ctx, seg, res, remaining, reservation, io) {
    var { touch, check, signal, abort, record } = io;
    var buffers = io.nativeWriter ? [] : ctx.spool?.buffers;
    var initial = seg.committed;
    var pending = null, failure = null, writeMs = 0, waitMs = 0;

    async function drain() {
      if (!pending) return;
      var start = Date.now();
      await pending;
      waitMs += Date.now() - start;
      pending = null;
      if (failure) throw failure;
    }

    async function submit(data, length) {
      if (pending) await drain();
      check();
      var started = Date.now();
      var batch = Array.isArray(data) ? new Blob(data) : data;
      pending = ctx.writeAt(seg.start + seg.committed, batch).then(function () {
        var elapsed = Date.now() - started;
        ctx.metrics.writeMs += elapsed;
        writeMs += elapsed;
        seg.committed += length;
        // Reuse native buffers only after write() has released the bytes.
        // The dedicated OPFS worker returns its own transfers separately.
        if (io.nativeWriter && batch.buffer?.byteLength === TELEGRAM_WRITE_BYTES) buffers.push(batch.buffer);
        io.onBatch?.(seg.committed - initial, writeMs, waitMs);
      }, function (err) {
        failure = err;
        abort(); // Wake a stalled read now. drain() preserves the disk error.
      });
    }

    try {
      var reader = ctx.spool || io.nativeWriter ? tryByteReader(res.body) : null;
      if (reader) {
        await readTelegramBatches(reader, remaining, touch, check, signal, record, submit, buffers);
      } else {
        var chunks = [], buffered = 0, received = 0;
        await readResponseBody(res, touch, check, signal, async function (bytes) {
          if (received + bytes.byteLength > remaining) throw downloadError("分段响应超出请求长度", "invalid");
          record(bytes.byteLength);
          for (var pos = 0; pos < bytes.byteLength;) {
            check();
            var take = Math.min(TELEGRAM_WRITE_BYTES - buffered, bytes.byteLength - pos);
            chunks.push(bytes.subarray(pos, pos + take));
            buffered += take;
            received += take;
            pos += take;
            if (buffered === TELEGRAM_WRITE_BYTES && received < remaining) {
              await submit(chunks, buffered);
              chunks = [];
              buffered = 0;
            }
          }
        }, true, reservation);
        if (received !== remaining) throw new Error("分段下载提前中断");
        touch(true);
        if (buffered) await submit(chunks, buffered);
      }
    } finally {
      touch(true);
      await drain();
    }
    return { writeMs: writeMs, waitMs: waitMs };
  }

  // Only a pinned direct transfer can resume an immutable Blob prefix. Keep
  // checkpoints private to the segment until the final Range passes EOF.
  async function readDirectTelegramBlob(seg, res, remaining, io) {
    var sealed = (seg.sealed ||= []);
    var initial = sealed.length;
    var chunks = [], buffered = 0, received = 0;
    await readResponseBody(res, io.touch, io.check, io.signal, function (bytes) {
      if (received + bytes.byteLength > remaining) throw downloadError("分段响应超出请求长度", "invalid");
      io.record(bytes.byteLength);
      for (var pos = 0; pos < bytes.byteLength;) {
        var take = Math.min(TELEGRAM_WRITE_BYTES - buffered, bytes.byteLength - pos);
        chunks.push(bytes.subarray(pos, pos + take));
        buffered += take;
        received += take;
        pos += take;
        if (buffered === TELEGRAM_WRITE_BYTES && received < remaining) {
          sealed.push(new Blob(chunks));
          seg.committed += buffered;
          chunks = [];
          buffered = 0;
          io.onBatch(received, 0, 0);
        }
      }
    }, false, remaining);
    if (received !== remaining) {
      // A clean but short response has invalid framing. Replay that attempt
      // in full, retaining only checkpoints from earlier interrupted reads.
      sealed.length = initial;
      seg.committed = initial * TELEGRAM_WRITE_BYTES;
      throw new Error("分段下载提前中断");
    }
    return new Blob(sealed.concat(chunks));
  }

  // =========================================================================
  // Layer 5: Resumable Segmented Range Engine (downloadResumable)
  // =========================================================================
  // HEAD confirms version, length and Telegram boundaries. Ordinary files
  // without a strong ETag use a single response. Segmented scheduling bounds
  // network concurrency, reserved bytes and Blob out-of-order window; disk
  // writes happen by position. Pause keeps committed data; version changes
  // rebuild at most once; commit only runs after full verification.

  function downloadConcurrency(opts, ceiling = DL_MAX_CONCURRENCY) {
    return Math.max(1, Math.min(ceiling, Math.floor(Number(opts.maxConcurrency) || ceiling)));
  }

  // The same-origin navigation is a hint, never a reason to probe the network.
  // HTTP/1.1 and browsers without timing data keep the six-connection ceiling.
  function directTelegramConcurrency(ctx) {
    var navigation = /** @type {PerformanceNavigationTiming | undefined} */ (
      window.performance?.getEntriesByType?.("navigation")[0]
    );
    return navigation?.nextHopProtocol === "h2" || navigation?.nextHopProtocol === "h3"
      ? downloadConcurrency(ctx.opts, TELEGRAM_MULTIPLEXED_LANES) : ctx.maxConcurrency;
  }

  function telegramConcurrency(ctx) {
    return Math.min(ctx.maxConcurrency, ctx.spool ? 2 : 3);
  }

  // A legacy fetch with only arrayBuffer still needs the full response.
  function rangeReservation(length, streamToDisk) {
    return streamToDisk && typeof ReadableStream === "function" ? Math.min(length, TELEGRAM_WRITE_BYTES * 2) : length;
  }

  function createTransferContext(url, opts) {
    var blobBudget = Number(opts.maxBlobBytes);
    var maxBlobBytes = Number.isFinite(blobBudget) && blobBudget > 0 ? blobBudget : DL_DEFAULT_MAX_BLOB_BYTES;
    var baseHeaders = sanitizeBaseHeaders(opts.headers);
    var origin = new URL(url, window.location.href).origin;
    var wake = createWakeSignal();

    pruneExpiredCooldowns();

    var ctx = {
      url: url,
      opts: opts,
      origin: origin,
      telegram: opts.requireTelegramChunks === true,
      liveMode: opts.liveTelegram === true && !opts.writable && opts.autoSave !== false,
      maxConcurrency: downloadConcurrency(opts),
      maxBlobBytes: maxBlobBytes,
      baseHeaders: baseHeaders,
      writable: opts.writable || null,
      highestWritten: 0,
      abortingWriter: null,
      spool: null,
      delivery: null,
      committing: false,
      settled: false,
      cancelled: false,
      paused: false,
      pauseEpoch: 0,
      lostConnection: false,
      controllers: new Set(),
      rateHits: 0,
      startedAt: Date.now(),
      metrics: { receivedBytes: 0, firstByteMs: null, betweenBodiesMs: 0, writeMs: 0, retries: 0, rateLimits: 0 },
      total: 0,
      loaded: 0,
      displayed: 0,
      active: 0,
      speed: 0,
      notify: wake.notify,
      wait: wake.wait,
      cooldownUntil: function () { return downloadCooldowns.get(origin) || 0; },
      offline: function () { return typeof navigator !== "undefined" && navigator.onLine === false; },
      checkCancelled: function () {
        if (ctx.liveError) throw ctx.liveError;
        if (ctx.cancelled) throw new Error("__CANCELLED__");
      },
      abortRequests: function () {
        ctx.batch?.discard();
        ctx.controllers.forEach(function (ctrl) { ctrl.abort(); });
      },
      abortWriter: function () {
        if (!ctx.abortingWriter && ctx.writable && typeof ctx.writable.abort === "function") {
          var writer = ctx.writable;
          ctx.abortingWriter = Promise.resolve().then(function () { return writer.abort(); }).catch(function () {});
        }
        return ctx.abortingWriter;
      },
    };

    if (ctx.liveMode) Object.assign(ctx.metrics, {
      verifiedBytes: 0, emittedBytes: 0, nextIndex: 0, reservedBytes: 0, peakReservedBytes: 0,
      peakSlots: 0, firstEmittedMs: null,
    });

    ctx.tracker = createProgressTracker(ctx);

    ctx.blockedFor = function (now) {
      if (ctx.paused) return Infinity;
      if (ctx.offline()) {
        ctx.tracker.report("offline");
        return 30000; // Also recheck if a browser missed the online event.
      }
      var remaining = ctx.cooldownUntil() - now;
      if (remaining > 0) {
        ctx.tracker.report("cooldown");
        return Math.min(1000, remaining);
      }
      if (!ctx.liveMode && !ctx.telegram) ctx.tracker.reportOnline();
      return 0;
    };

    ctx.checkStatus = function (res) {
      if (res.headers.get("X-KVault-Download-Error") === "version-changed") {
        throw downloadError("下载期间文件版本已改变", "version");
      }
      if (res.ok) return;
      var error = downloadError(
        "下载失败 (HTTP " + res.status + ")",
        isTransientDownloadStatus(res.status) ? "retry" : "invalid"
      );
      error.status = res.status;
      error.retryAfterMs = parseDownloadRetryAfter(res.headers.get("Retry-After"));
      if (ctx.batch && (res.status === 429 || res.status === 503)) ctx.batch.recovery = 4;
      if (res.status === 429) {
        ctx.metrics.rateLimits++;
        var now = Date.now();
        if (ctx.cooldownUntil() <= now) ctx.rateHits++;
        var delay = computeDownloadBackoff(
          ctx.rateHits || 1,
          1500,
          30000,
          error.retryAfterMs || 3000 * Math.max(1, ctx.rateHits)
        );
        downloadCooldowns.set(origin, Math.max(ctx.cooldownUntil(), now + delay));
      }
      throw error;
    };

    // The controller owns both headers and body. A watchdog measures inactivity,
    // and excludes time spent waiting for a local disk write.
    ctx.request = async function (method, headers, timeout, consume) {
      var epoch = ctx.pauseEpoch;
      var ctrl = new AbortController();
      ctx.controllers.add(ctrl);
      var deadline = Date.now() + timeout;
      var timedOut = false;
      var idleTimeout = Math.min(timeout, 120000);
      var timer = setTimeout(tick, timeout);
      var res;
      function tick() {
        if (deadline === Infinity) { timer = null; return; }
        var remaining = deadline - Date.now();
        if (remaining > 0) timer = setTimeout(tick, remaining);
        else { timedOut = true; ctrl.abort(); }
      }
      function touch(writing) {
        deadline = writing ? Infinity : Date.now() + idleTimeout;
        if (timer === null && !writing) timer = setTimeout(tick, idleTimeout);
      }
      function check() {
        ctx.checkCancelled();
        if (epoch !== ctx.pauseEpoch) throw downloadError("__PAUSED__", "pause");
        if (ctrl.signal.aborted) throw new Error(timedOut ? "下载请求超时" : "下载已中止");
      }
      try {
        check();
        var init = {
          method: method,
          credentials: opts.credentials || "include",
          headers: headers,
          signal: ctrl.signal,
        };
        if (method === "HEAD") init.cache = "no-store";
        var fetching = fetch(url, init);
        res = ctx.liveMode || ctx.telegram ? await untilDownloadAbort(fetching, ctrl.signal, function () {
          return new Error(timedOut ? "下载请求超时" : "下载已中止");
        }, function (late) { late?.body?.cancel?.().catch(function () {}); }) : await fetching;
        check();
        clearTimeout(timer);
        timer = null;
        touch(false);
        return await consume(res, touch, check, ctrl.signal, function () { ctrl.abort(); });
      } catch (err) {
        ctrl.abort();
        if (res?.body?.cancel && !res.body.locked) res.body.cancel().catch(function () {});
        ctx.checkCancelled();
        if (err.kind) throw err;
        if (epoch !== ctx.pauseEpoch) throw downloadError("__PAUSED__", "pause");
        if (timedOut) throw new Error("下载请求超时");
        throw err;
      } finally {
        clearTimeout(timer);
        ctx.controllers.delete(ctrl);
      }
    };

    ctx.retrySerial = async function (operation, limit) {
      var failures = 0;
      var after = 0;
      for (;;) {
        ctx.checkCancelled();
        var now = Date.now();
        var delay = ctx.blockedFor(now) || (after - now);
        if (delay > 0) {
          await ctx.wait(delay);
          continue;
        }
        try { return await operation(); }
        catch (err) {
          ctx.batch?.discard();
          ctx.checkCancelled();
          if (err.kind === "pause") continue;
          if (err.kind && err.kind !== "retry") throw err;
          if (!err.status && ctx.offline()) continue;
          if (++failures >= limit) throw err;
          ctx.metrics.retries++;
          after = Date.now() + computeDownloadBackoff(failures, 400, 15000, err.retryAfterMs);
          ctx.tracker.report(err.status === 429 ? "cooldown" : "retrying", { attempt: failures });
        }
      }
    };

    ctx.writeAt = async function (position, data) {
      try {
        var length = data.size ?? data.byteLength; // The dedicated writer transfers the backing buffer.
        await ctx.writable.write({ type: "write", position: position, data: data });
        ctx.highestWritten = Math.max(ctx.highestWritten, position + length);
      } catch (err) {
        throw downloadError(
          err?.name === "QuotaExceededError" ? "浏览器可用存储不足，无法保存这个文件" : "无法写入下载文件",
          "disk"
        );
      }
    };

    return ctx;
  }

  function requestDownloadHead(ctx) {
    var page = new URL(window.location.href);
    var target = new URL(ctx.url, page);
    var probeHeaders = ctx.baseHeaders;
    var sameOriginFile = target.origin === page.origin && target.pathname.startsWith("/file/");
    // The same /file URL can be opened from Files or transfer history. Changing
    // workspace sections while the picker is open must not change the policy.
    var workspace = ctx.opts.workspaceDownload === true;
    var direct = sameOriginFile && (ctx.opts.singleFileDownload || workspace ||
      (ctx.opts.requireTelegramChunks && target.pathname === page.pathname)) &&
      !ctx.liveMode && !ctx.batch && !ctx.openingLimit && typeof ReadableStream === "function";
    if (sameOriginFile && ctx.opts.requireTelegramChunks) {
      probeHeaders = Object.assign({}, ctx.baseHeaders, { "X-KVault-Download-Start": "1" });
      if (direct && ctx.maxConcurrency > 1 && !ctx.pauseEpoch && !ctx.metrics.retries) {
        // Only servers with optional path prefetch enabled use this startup width.
        probeHeaders["X-KVault-Path-Prefetch"] = String(Math.min(ctx.maxConcurrency, isConstrainedMemoryDevice() ? 2 : 3));
      }
    }
    return ctx.request("HEAD", probeHeaders, 20000, function (res) {
      if (ctx.liveMode && res.status === 409 && res.headers.get("X-KVault-Download-Error") === "live-disabled") {
        throw liveUnavailable("站点已关闭实验性流式下载。", "disabled");
      }
      if (ctx.opts.liveAttachment && res.status === 422) throw liveUnavailable("文件不支持系统流式下载。", "metadata");
      ctx.checkStatus(res);
      var headers = res.headers;
      if (res.status !== 200 || headers.has("Content-Range")) {
        throw downloadError("探测响应不是完整文件", "invalid");
      }
      var tag = headers.get("ETag");
      return {
        length: downloadLength(headers),
        tag: tag,
        etag: strongDownloadTag(tag),
        observedTag: tag !== null,
        modified: headers.get("Last-Modified"),
        supportsRange: (headers.get("Accept-Ranges") || "").toLowerCase() === "bytes",
        contentType: headers.get("Content-Type") || "application/octet-stream",
        storageHint: (headers.get("X-KVault-Storage") || "").toLowerCase(),
        liveAttachment: headers.get("X-KVault-Telegram-Attachment") === "1",
        direct: direct,
        workspace: workspace,
        pathPrefetch: headers.get("X-KVault-Path-Prefetch") === "1",
        lengths: headers.get("X-KVault-Chunk-Lengths"),
        chunkSize: headers.get("X-KVault-Chunk-Size"),
      };
    });
  }

  // A queued probe gets one attempt. Only the foreground job can retry.
  function probeDownloadTarget(ctx) {
    return ctx.retrySerial(function () {
      return ctx.batch?.take(ctx) || requestDownloadHead(ctx);
    }, 3);
  }

  async function runSingleStreamTransfer(ctx, meta) {
    var chunks = [];
    var batch = [];
    var batchBytes = 0;
    var offset = 0;
    var size = meta.length;

    await ctx.retrySerial(async function () {
      var resume = meta.supportsRange && meta.etag && offset > 0 && size !== null && offset < size;
      var headers = Object.assign({}, ctx.baseHeaders);
      if (resume) {
        headers.Range = "bytes=" + offset + "-";
        headers["If-Range"] = meta.etag;
      }
      ctx.active = 1;
      try {
        var receiving = ctx.request("GET", headers, estimateDownloadTimeout(size || DL_MIN_SEGMENT_BYTES, ctx.speed), async function (res, touch, check, signal) {
          ctx.checkStatus(res);
          if ((res.headers.get("X-KVault-Storage") || "").toLowerCase() === "telegram-chunked") {
            throw downloadError("下载期间文件存储已改变", "version");
          }
          validateResponseTag(res, meta);
          var length = downloadLength(res.headers);
          if (resume && res.status === 206) {
            validateContentRange(res, offset, size - 1, size);
            validateExpectedLength(length, size - offset);
          } else {
            if (res.status !== 200 || res.headers.has("Content-Range")) {
              throw downloadError("完整下载响应异常", "invalid");
            }
            validateExpectedLength(length, meta.length);
            size = length ?? meta.length;
            if (size !== null) ctx.total = size;
            chunks.length = batch.length = batchBytes = 0;
            ctx.loaded = offset = 0;
            if (ctx.displayed) ctx.tracker.report("downloading");
          }
          if (!ctx.writable && size > ctx.maxBlobBytes) throw downloadError("文件超过内存预算", "budget");
          await readResponseBody(res, touch, check, signal, function (bytes) {
            var end = offset + bytes.byteLength;
            if (size !== null && end > size) throw downloadError("下载响应超出请求长度", "invalid");
            if (!ctx.writable && end > ctx.maxBlobBytes) throw downloadError("文件超过内存预算", "budget");
            if (ctx.writable) {
              return ctx.writeAt(offset, bytes).then(function () {
                offset = end;
                ctx.tracker.recordReceived(bytes.byteLength);
              });
            }
            batch.push(bytes);
            batchBytes += bytes.byteLength;
            if (batchBytes >= TELEGRAM_WRITE_BYTES) {
              chunks.push(new Blob(batch));
              batch.length = batchBytes = 0;
            }
            offset = end;
            ctx.tracker.recordReceived(bytes.byteLength);
          }, Boolean(ctx.writable), Math.min(ctx.maxBlobBytes, MAX_TELEGRAM_SLICE_BYTES));
          if (size !== null && offset !== size) throw new Error("下载流提前中断");
        });
        ctx.batch?.warm(ctx);
        await receiving;
      } finally {
        ctx.active = 0;
      }
    }, 5);

    ctx.total = offset;
    if (batch.length) chunks.push(new Blob(batch));
    return { blob: ctx.writable ? null : new Blob(chunks, { type: meta.contentType }), lanes: 1 };
  }

  // Both positional and sequential sinks use the same per-part retry limits,
  // Retry-After policy and same-origin cooldown. The sink owns the reservation.
  function planSegmentRetry(ctx, seg, error, telegram) {
    if (error.kind === "pause" || (!error.kind && ctx.offline())) {
      seg.after = 0;
      return false;
    }
    if (error.kind && error.kind !== "retry") throw error;
    ctx.metrics.retries++;
    if (error.status === 429) {
      if (++seg.rateWaits > (telegram ? 10 : 6)) throw error;
      seg.after = ctx.cooldownUntil();
      ctx.tracker.report("cooldown");
    } else {
      if (++seg.errors >= (telegram ? 7 : 5)) throw error;
      seg.after = Date.now() + computeDownloadBackoff(seg.errors, 450, 15000, error.retryAfterMs);
      ctx.tracker.report("retrying", { segment: seg.index + 1, attempt: seg.errors });
    }
    return true;
  }

  async function runSegmentedRangeTransfer(ctx, meta, telegram, lengths, chunkSize) {
    var count = lengths ? lengths.length : Math.ceil(ctx.total / chunkSize);
    var constrained = isConstrainedMemoryDevice();
    var direct = telegram && meta.direct && meta.etag && !ctx.batch && !ctx.openingLimit &&
      ctx.total > TELEGRAM_PART_BYTES && count > 1;
    var baseLanes = Math.min(count, telegram ? telegramConcurrency(ctx) : ctx.maxConcurrency);
    var lanes = direct && !constrained ? Math.min(count, directTelegramConcurrency(ctx)) : baseLanes;
    var recovering = telegram && (ctx.rateHits || ctx.batch?.recovery);
    var fastSpool = ctx.spool && meta.etag && !recovering && !constrained;
    var limit = ctx.spool || recovering ? 1 : baseLanes;
    if (direct && fastSpool && ctx.spool.buffers) limit = baseLanes;
    var streamToDisk = telegram && Boolean(ctx.writable);
    var nativeWriter = direct && typeof FileSystemWritableFileStream === "function" &&
      ctx.writable instanceof FileSystemWritableFileStream;
    function reservation(length) {
      return rangeReservation(length, streamToDisk);
    }
    var baseBudget = (constrained ? 32 : 64) * 1024 * 1024;
    // Count the full distance from the first hole, including completed later parts.
    // Keep the total Blob cap and fit two normal parts on mobile.
    var budget = direct && !streamToDisk && !recovering
      ? Math.max(baseBudget, TELEGRAM_PART_BYTES * (constrained ? 2 : lanes)) : baseBudget;
    // When the first wave fills the entire window (two 18 MiB parts on
    // mobile, three for history), start its last lane on the first byte.
    // Each refill can then open while another body is still arriving.
    var windowLanes = !streamToDisk && !lengths ? Math.min(lanes, Math.floor(budget / chunkSize)) : 0;
    var stagger = direct && meta.workspace && !recovering && windowLanes > 1 &&
      limit >= windowLanes && count > windowLanes;
    if (stagger) limit = windowLanes - 1;
    var reserved = 0;
    var parts = ctx.writable ? null : [];
    var prefix = 0;
    var prefixBytes = 0;
    var next = 0;
    var offset = 0;
    var completed = 0;
    var pending = new Set();
    var retries = [];
    var fatal = null;
    var epoch = 0;
    var clean = 0;
    var consecutiveErrors = 0;
    var laneSpeed = 0;
    var receivingBodies = 0;
    var lastBodyEnd = null;
    var overlapWrite = false;
    var windowAt = Date.now();
    var windowBytes = 0;
    var previousRate = 0;
    var canPrefetch = telegram && meta.pathPrefetch && ctx.origin === new URL(window.location.href).origin &&
      new URL(ctx.url, window.location.href).pathname.startsWith("/file/");
    var nextWarm = Math.min(ctx.maxConcurrency, constrained ? 2 : 3);

    function scheduleRetry(seg, error, generation, discardedBytes) {
      ctx.batch?.discard();
      if (direct) {
        // A user pause restarts at the base lane count. Only a transport
        // interruption or failure retires the larger window for this job.
        limit = Math.min(limit, baseLanes);
        if (ctx.offline()) ctx.lostConnection = true; // The offline event can arrive late.
        if (error.kind !== "pause" || ctx.lostConnection) budget = baseBudget;
      }
      if (!planSegmentRetry(ctx, seg, error, telegram)) {
        retries.push(seg);
        if (discardedBytes) {
          ctx.tracker.report(error.kind === "pause" ? "downloading" : "retrying", { segment: seg.index + 1 });
        }
        return;
      }
      clean = 0;
      consecutiveErrors = error.status ? 0 : consecutiveErrors + 1;
      seg.networkErrors = error.status ? 0 : seg.networkErrors + 1;
      if (error.status === 429 || (telegram && (error.status === 503 || Math.max(consecutiveErrors, seg.networkErrors) >= 2))) {
        limit = 1;
      } else if (generation === epoch) {
        limit = Math.max(1, Math.floor(limit / 2));
      }
      if (generation === epoch) epoch++;
      previousRate = windowBytes = 0;
      windowAt = Date.now();
      retries.push(seg);
    }

    async function transferSegment(seg) {
      var generation = epoch;
      var pauseEpoch = ctx.pauseEpoch;
      var retained = seg.committed;
      var start = seg.start + retained;
      var remaining = seg.length - retained;
      var bytesRead = 0;
      var diskMs = 0, diskWaitMs = 0;
      var started = Date.now();
      var bodyStarted = 0, expanded = false;
      // One sealed Blob batch or two acknowledged writes provide the first
      // sample. Write durations already include queueing behind other lanes.
      function expand(bytes, writtenMs, waitedMs) {
        if (expanded || limit >= lanes || bytes < Math.min(remaining, (streamToDisk ? 2 : 1) * TELEGRAM_WRITE_BYTES) ||
            fatal || ctx.cancelled || ctx.pauseEpoch !== pauseEpoch || ctx.lostConnection || ctx.metrics.retries || ctx.offline() ||
            ctx.cooldownUntil() > Date.now()) return;
        if (streamToDisk) {
          // Can this lane still hide its writes at (limit + 1) / limit load?
          var receivingMs = Date.now() - bodyStarted - waitedMs;
          if (writtenMs * (limit + 1) > receivingMs * limit) return;
        }
        expanded = true;
        limit++;
        ctx.notify();
      }
      var end = seg.start + seg.length - 1;
      ctx.active++;
      var reservedBytes = reservation(remaining);
      reserved += reservedBytes;
      if (direct) {
        ctx.metrics.peakLanes = Math.max(ctx.metrics.peakLanes || 0, ctx.active);
        var windowSize = parts ? seg.start + seg.length - prefixBytes : reserved;
        ctx.metrics.peakWindowBytes = Math.max(ctx.metrics.peakWindowBytes || 0, windowSize);
      }
      try {
        var blob;
        try {
          var headers = Object.assign({}, ctx.baseHeaders, { Range: "bytes=" + start + "-" + end });
          if (meta.etag) headers["If-Range"] = meta.etag;
          if (canPrefetch && !ctx.openingLimit && !ctx.metrics.retries && !ctx.pauseEpoch && !retained && seg.index + 1 === next) {
            // Warm the next window, not the siblings being dispatched now.
            // Uniform Blob parts may fill the memory budget before the lane cap.
            var ahead = stagger ? windowLanes :
              parts && !lengths ? Math.min(limit, Math.floor(budget / chunkSize)) : limit;
            if (direct) {
              // A growing window must not skip paths. Skip only siblings
              // with free slots right now, then warm consecutive parts.
              nextWarm = Math.max(nextWarm, seg.index + Math.max(1, ahead - ctx.active + 1));
              ahead = nextWarm++ - seg.index;
            }
            // The server only accepts one manifest path up to six parts ahead.
            if (ahead > 0 && ahead <= 6 && seg.index + ahead < count) headers["X-KVault-Path-Prefetch"] = String(ahead);
          }
          var timeout = Math.max(telegram ? 60000 : 30000, estimateDownloadTimeout(remaining, laneSpeed));
          blob = await ctx.request("GET", headers, timeout, async function (res, touch, check, signal, abort) {
            var id = res.headers.get("X-KVault-Download-Id");
            if (/^[0-9a-f-]{36}$/i.test(id)) seg.id = id;
            ctx.checkStatus(res);
            validateResponseTag(res, meta);
            // Legacy Telegram routes can omit ETag throughout. Their manifest and
            // lengths still validate framing, but cannot identify a same-size replacement.
            if (telegram && meta.tag !== null && !meta.etag) {
              throw downloadError("无法用弱或无效 ETag 校验 Telegram 分片", "invalid");
            }
            if (res.status === 200 && meta.etag) throw downloadError("服务器未接受分段续传", "version");
            validateContentRange(res, start, end, ctx.total);
            validateExpectedLength(downloadLength(res.headers), remaining);
            function record(bytes) {
              if (bytesRead === 0) {
                bodyStarted = Date.now();
                if (stagger && !ctx.pauseEpoch && !ctx.metrics.retries) {
                  stagger = false;
                  limit = baseLanes;
                  ctx.notify();
                }
                if (receivingBodies++ === 0 && lastBodyEnd !== null) {
                  ctx.metrics.betweenBodiesMs += Date.now() - lastBodyEnd;
                }
              }
              bytesRead += bytes;
              ctx.tracker.recordReceived(bytes);
            }

            if (streamToDisk) {
              var timing = await readTelegramToDisk(ctx, seg, res, remaining, reservedBytes, {
                touch: touch, check: check, signal: signal, abort: abort, record: record,
                nativeWriter: nativeWriter, onBatch: direct ? expand : null,
              });
              diskMs = timing.writeMs;
              diskWaitMs = timing.waitMs;
              return null;
            }

            if (direct) {
              return readDirectTelegramBlob(seg, res, remaining, {
                touch: touch, check: check, signal: signal, record: record, onBatch: expand,
              });
            }

            // Other Blob transfers replay the entire segment after interruption.
            var chunks = [], sealed = telegram ? [] : null, batchBytes = 0;
            await readResponseBody(res, touch, check, signal, function (bytes) {
              if (bytesRead + bytes.byteLength > remaining) throw downloadError("分段响应超出请求长度", "invalid");
              record(bytes.byteLength);
              chunks.push(bytes);
              if (sealed) {
                batchBytes += bytes.byteLength;
                if (batchBytes >= TELEGRAM_BATCH_BYTES && bytesRead < remaining) {
                  sealed.push(new Blob(chunks));
                  chunks = [];
                  batchBytes = 0;
                }
              }
            }, false, reservedBytes);
            if (bytesRead !== remaining) throw new Error("分段下载提前中断");
            return new Blob(sealed?.length ? sealed.concat(chunks) : chunks);
          });
        } finally {
          ctx.active--;
          if (bytesRead > 0 && --receivingBodies === 0) lastBodyEnd = Date.now();
        }
        // A write overlapping a network read must not be subtracted twice.
        var networkMs = Math.max(1, Date.now() - started - diskWaitMs);
        var bps = 1000 * remaining / networkMs;
        laneSpeed = laneSpeed ? 0.75 * laneSpeed + 0.25 * bps : bps;
        if (fatal || ctx.cancelled) return;
        if (ctx.writable && !streamToDisk) {
          var writeAtMs = Date.now();
          if (overlapWrite) ctx.notify();
          await ctx.writeAt(seg.start, blob);
          // Permit one extra pending write only while disk keeps up with the lanes.
          overlapWrite = (Date.now() - writeAtMs) * limit < networkMs;
        } else if (parts) {
          parts[seg.index] = blob;
          while (parts[prefix]) prefixBytes += parts[prefix++].size;
          if (direct) expand(bytesRead, 0, 0);
        }
        completed += seg.length;
        consecutiveErrors = 0;
        if (telegram && ctx.batch?.recovery && generation === epoch && ctx.cooldownUntil() <= Date.now()) {
          ctx.batch.recovery--;
        }
        if (generation === epoch && limit < baseLanes && diskMs * limit <= networkMs) {
          windowBytes += remaining;
          // One full part already samples many 1 MiB writes. On a healthy
          // desktop spool, let the second lane start without waiting for four.
          var threshold = fastSpool && !ctx.metrics.retries && !ctx.pauseEpoch ? 1 : Math.max(4, limit);
          if (++clean >= threshold) {
            var now = Date.now();
            var rate = 1000 * windowBytes / Math.max(1, now - windowAt);
            if (rate >= previousRate * 0.85) limit++;
            previousRate = rate;
            windowAt = now;
            clean = windowBytes = 0;
          }
        }
      } catch (err) {
        if (!meta.etag) seg.committed = 0;
        var discarded = bytesRead - (seg.committed - retained);
        ctx.loaded -= discarded;
        if (!fatal && !ctx.cancelled) {
          try {
            scheduleRetry(seg, err, generation, discarded);
          } catch (failure) {
            fatal = failure;
            if (telegram && !["version", "no-stream"].includes(fatal.kind)) {
              var detail = " · 第 " + (seg.index + 1) + " 片" + (seg.id ? " · 下载编号 " + seg.id : "");
              fatal = downloadError((failure.message || "分段下载失败") + detail, failure.kind);
              fatal.status = failure.status;
            }
            ctx.abortRequests();
            if (fatal.kind !== "version") ctx.abortWriter();
          }
        }
      } finally {
        reserved -= reservedBytes;
      }
    }

    function dispatch(seg) {
      if (ctx.openingLimit) ctx.metrics.overlappedRanges = (ctx.metrics.overlappedRanges || 0) + 1;
      var task = transferSegment(seg).finally(function () {
        pending.delete(task);
        ctx.notify();
      });
      pending.add(task);
    }

    function lengthAt(index) {
      return lengths ? lengths[index] : Math.min(chunkSize, ctx.total - offset);
    }

    try {
      while (completed < ctx.total && !fatal) {
        ctx.checkCancelled();
        // A second file may borrow only its admitted prefix. A retry, the
        // final part and all saving must wait for foreground ownership.
        if (ctx.openingLimit && (next >= ctx.openingLimit || retries.length)) {
          await ctx.wait();
          continue;
        }
        var now = Date.now();
        var blocked = ctx.blockedFor(now);
        if (blocked > 0) {
          await ctx.wait(blocked);
          continue;
        }
        var retryAt = Infinity;
        var selected = -1;
        var capacity = ctx.active < limit && pending.size < limit + (overlapWrite ? 1 : 0);
        if (capacity) {
          for (var i = 0; i < retries.length; i++) {
            var retry = retries[i];
            if (retry.after > now) {
              retryAt = Math.min(retryAt, retry.after);
            } else if (reserved + reservation(retry.length - retry.committed) <= budget &&
                (selected < 0 || retry.index < retries[selected].index)) {
              selected = i;
            }
          }
          if (selected >= 0) {
            dispatch(retries.splice(selected, 1)[0]);
            continue;
          }
          if (next < count && retries.length < limit) {
            var length = lengthAt(next);
            // A missing leading Blob bounds both speculative bytes and tiny fragments.
            if (reserved + reservation(length) <= budget &&
                (!parts || (offset + length - prefixBytes <= budget && next - prefix < lanes * 2))) {
              dispatch({
                index: next++,
                start: offset,
                length: length,
                committed: 0,
                errors: 0,
                networkErrors: 0,
                rateWaits: 0,
              });
              offset += length;
              continue;
            }
          }
        }
        // All ranges have been dispatched. Never take a lane from this file,
        // including while OPFS is still ramping up.
        if (next === count && ctx.active && (!ctx.spool || ctx.active < limit)) {
          var spare = telegram && meta.etag && ctx.opts.requireTelegramChunks
            ? Math.min(budget - (parts ? offset - prefixBytes : reserved), ctx.maxBlobBytes - (parts ? ctx.total : 0)) : 0;
          ctx.batch?.warm(ctx, spare);
        }
        await ctx.wait(retryAt - now);
      }
    } finally {
      if (fatal || ctx.cancelled) ctx.abortRequests();
      await Promise.allSettled(pending);
    }

    ctx.checkCancelled();
    if (fatal) throw fatal;
    if (completed !== ctx.total) throw downloadError("文件字节校验失败", "invalid");
    return {
      blob: parts ? new Blob(parts, { type: meta.contentType }) : null,
      lanes: lanes,
      alignedChunkSize: telegram && !lengths ? chunkSize : 0,
    };
  }

  function liveUnavailable(message, reason) {
    var error = downloadError(message, "unavailable");
    error.code = "LIVE_STREAM_UNAVAILABLE";
    error.attachmentAttempted = false;
    error.reason = reason;
    return error;
  }

  // Each slot owns one *whole* physical part, from admission through retries,
  // verification and its last successful write. No Blob, OPFS or seek command.
  async function runOrderedTelegramRanges(ctx, meta, layout, budget, session, lifecycle, stop) {
    var slots = new Map(), pending = new Set();
    var nextIndex = 0, nextAdmission = 0, offset = 0;
    var count = layout.lengths ? layout.lengths.length : Math.ceil(ctx.total / layout.chunkSize);
    var lanes = Math.min(count, ctx.maxConcurrency, 2), limit = lanes, clean = 0;
    var metrics = ctx.metrics;

    function watch(task) {
      pending.add(task);
      task.catch(stop).finally(function () { pending.delete(task); ctx.notify(); });
    }

    // Network tasks only mark buffers as verified; they never touch the writer.
    async function receive(slot) {
      slot.state = "fetching";
      ctx.active++;
      try {
        var end = slot.start + slot.length - 1;
        var headers = Object.assign({}, ctx.baseHeaders, { Range: "bytes=" + slot.start + "-" + end, "If-Range": meta.etag });
        var data = await ctx.request("GET", headers, Math.max(60000, estimateDownloadTimeout(slot.length, ctx.speed)),
          async function (res, touch, check, signal) {
            var id = res.headers.get("X-KVault-Download-Id");
            if (/^[0-9a-f-]{36}$/i.test(id)) slot.id = id;
            if (res.status === 200 || res.status === 412) {
              var changed = downloadError("文件已变化或服务器未接受分片验证", "version");
              changed.status = res.status;
              throw changed;
            }
            ctx.checkStatus(res);
            validateResponseTag(res, meta);
            validateContentRange(res, slot.start, end, ctx.total);
            validateExpectedLength(downloadLength(res.headers), slot.length);
            // An arrayBuffer() fallback could consume an arbitrarily overlong body.
            if (!res.body?.getReader) throw downloadError("浏览器无法流式读取分片", "no-stream");
            // Keep the receive buffers in the exact shape needed by the sequential
            // writer. Each attempt owns fresh blocks; none are visible before EOF.
            var blocks = [], block, filled = 0;
            await readResponseBody(res, touch, check, signal, function (bytes) {
              ctx.tracker.recordReceived(bytes.byteLength);
              if (bytes.byteLength > slot.length - filled) throw downloadError("分段响应超出请求长度", "invalid");
              for (var pos = 0; pos < bytes.byteLength;) {
                var at = filled % TELEGRAM_WRITE_BYTES;
                if (!at) {
                  block = new Uint8Array(Math.min(TELEGRAM_WRITE_BYTES, slot.length - filled));
                  blocks.push(block);
                }
                var take = Math.min(block.length - at, bytes.byteLength - pos);
                block.set(pos === 0 && take === bytes.byteLength ? bytes : bytes.subarray(pos, pos + take), at);
                pos += take;
                filled += take;
              }
            }, false, slot.length);
            if (filled !== slot.length) throw downloadError("分片接收不完整，正在重试", "retry");
            return blocks;
          });
        ctx.checkCancelled();
        slot.blocks = data;
        slot.state = "ready";
        metrics.verifiedBytes += slot.length;
        if (++clean >= 4) { limit = lanes; clean = 0; }
        ctx.tracker.report(ctx.cooldownUntil() > Date.now() ? "cooldown" : "downloading", null, true);
      } catch (err) {
        ctx.checkCancelled();
        try {
          if (planSegmentRetry(ctx, slot, err, true)) { limit = 1; clean = 0; }
          slot.state = "retry"; // Keep this slot's full reservation; discard the partial buffer.
        } catch (failure) {
          var detail = " · 第 " + (slot.index + 1) + " 片" + (slot.id ? " · 下载编号 " + slot.id : "");
          var terminal = downloadError((failure.kind ? failure.message : "分片网络传输中断") + detail, failure.kind);
          terminal.status = failure.status;
          throw terminal;
        }
      } finally { ctx.active--; }
    }

    // Only the window head can enter this loop. Keep at most one pending write,
    // including while paused, and do not pass the whole part's backing store
    // across the transferable stream once per slice.
    async function emit(slot) {
      slot.state = "writing";
      for (var i = 0; i < slot.blocks.length;) {
        ctx.checkCancelled();
        if (ctx.paused || ctx.offline()) { await ctx.wait(ctx.paused ? Infinity : 30000); continue; }
        var size = slot.blocks[i].byteLength; // The writer may detach the backing buffer.
        var started = Date.now();
        await untilDownloadAbort(session.writer.write(slot.blocks[i]), lifecycle.signal,
          function () { return ctx.liveError; });
        ctx.checkCancelled();
        metrics.writeMs += Date.now() - started;
        if (metrics.firstEmittedMs === null) metrics.firstEmittedMs = Date.now() - ctx.startedAt;
        metrics.emittedBytes += size;
        ctx.loaded = metrics.emittedBytes;
        slot.blocks[i++] = null;
        ctx.tracker.report(ctx.cooldownUntil() > Date.now() ? "cooldown" : "downloading");
      }
      slots.delete(slot.index);
      metrics.reservedBytes -= slot.length;
      metrics.nextIndex = ++nextIndex;
    }

    try {
      while (nextIndex < count) {
        ctx.checkCancelled();
        var now = Date.now();
        var head = slots.get(nextIndex);
        if (!ctx.paused && !ctx.offline() && head?.state === "ready") watch(emit(head));
        ctx.checkCancelled();
        var wait = ctx.blockedFor(now);
        if (!wait) {
          wait = Infinity;
          // Oldest waiting slot first. At reduced concurrency a retry owns the
          // only lane, even through backoff; never steal the head's capacity.
          var waiting = false;
          for (var index = nextIndex; ctx.active < limit && index < nextAdmission; index++) {
            var slot = slots.get(index);
            if (slot?.state !== "retry") continue;
            if (slot.after <= now) watch(receive(slot));
            else { waiting = true; wait = Math.min(wait, slot.after - now); }
          }
          while (ctx.active < limit && !(waiting && limit === 1) && nextAdmission < count &&
                 nextAdmission < nextIndex + 2) {
            var length = layout.lengths ? layout.lengths[nextAdmission] : Math.min(layout.chunkSize, ctx.total - offset);
            if (metrics.reservedBytes + length > budget) break;
            var entry = { index: nextAdmission++, start: offset, length: length, errors: 0, rateWaits: 0 };
            slots.set(entry.index, entry);
            offset += length;
            metrics.reservedBytes += length;
            metrics.peakReservedBytes = Math.max(metrics.peakReservedBytes, metrics.reservedBytes);
            metrics.peakSlots = Math.max(metrics.peakSlots, slots.size);
            watch(receive(entry));
          }
        }
        ctx.checkCancelled();
        await ctx.wait(wait);
      }
      if (metrics.emittedBytes !== ctx.total || metrics.verifiedBytes !== ctx.total) {
        throw downloadError("文件交付字节数不符", "invalid");
      }
      return lanes;
    } catch (err) {
      stop(err); // Cancel the downstream *before* awaiting a backpressured writer.
      throw err;
    } finally {
      await Promise.allSettled(pending);
      slots.clear();
      metrics.reservedBytes = 0;
    }
  }

  async function runLiveTelegramDownload(ctx) {
    var session, attempted = false, closing = false, abortedSession = false;
    var lifecycle = new AbortController();
    function abortSession(value) {
      if (!value || abortedSession) return;
      abortedSession = true;
      Promise.resolve(value.done).catch(function () {});
      try { value.abort(ctx.liveError); } catch (_) { /* session teardown is best effort */ }
    }
    function stop(err) {
      if (ctx.liveError) return;
      var fault = err && typeof err === "object" ? err : downloadError("流式下载已中断", "live");
      fault.attachmentAttempted = attempted || fault.attachmentAttempted === true;
      ctx.liveError = fault;
      ctx.tracker.clearTimer();
      ctx.abortRequests();
      lifecycle.abort();
      // The control port must interrupt the consumer even if writer.write/close is stuck.
      abortSession(session);
      ctx.notify();
    }
    ctx.stopLive = stop;
    try {
      ctx.checkCancelled();
      var api = scope.KVaultTelegramLiveSession;
      var target = new URL(ctx.url, window.location.href);
      var attachment = ctx.opts.liveAttachment === true;
      if (target.origin !== new URL(window.location.href).origin ||
          !(target.pathname.startsWith("/file/") || (target.pathname === "/api/manage/collect" && target.searchParams.has("download"))) ||
          (!attachment && (!api?.open || (api.supported && !api.supported())))) {
        throw liveUnavailable("此浏览器或下载入口不支持实时流式交付。", "capability");
      }
      ctx.tracker.report("preparing", null, true);
      var meta = await probeDownloadTarget(ctx);
      ctx.checkCancelled();
      if (meta.storageHint !== "telegram-chunked" || !meta.etag || !meta.supportsRange || !meta.length) {
        throw liveUnavailable("此文件缺少实时流式交付所需的分片或版本信息。", "metadata");
      }
      ctx.total = meta.length;
      var layout = telegramDownloadLayout(meta);
      // A manager outside the SW scope must be able to reopen the attachment.
      // A generic HEAD from an older server is not permission to issue a full GET.
      if (attachment) {
        if (!meta.liveAttachment) throw liveUnavailable("服务器不支持系统流式下载。", "metadata");
        return { liveAttachment: true, etag: meta.etag, size: ctx.total };
      }
      var budget = (isConstrainedMemoryDevice() ? 32 : 64) * 1024 * 1024;
      // Callers may lower, but never raise, the physical device budget.
      if (Number.isSafeInteger(ctx.opts.liveBudgetBytes) && ctx.opts.liveBudgetBytes >= 0) {
        budget = Math.min(budget, ctx.opts.liveBudgetBytes);
      }
      if (layout.lengths ? layout.lengths.some(function (size) { return size > budget; })
        : Math.min(layout.chunkSize, ctx.total) > budget) {
        throw liveUnavailable("当前设备的分片缓冲额度不足。", "budget");
      }
      while (ctx.paused || ctx.offline()) {
        ctx.checkCancelled();
        await ctx.wait(ctx.paused ? Infinity : 30000);
      }
      ctx.checkCancelled();
      var opening = api.open({ size: ctx.total, fileName: ctx.opts.fileName || "download", signal: lifecycle.signal,
        onAttachmentAttempt: function () { attempted = true; } });
      session = await untilDownloadAbort(opening, lifecycle.signal, function () { return ctx.liveError; }, abortSession);
      attempted = ctx.liveStarted = true; // open resolves only after a matching session 'started'.
      if (ctx.liveError) abortSession(session);
      var eof = Promise.resolve(session.done);
      eof.then(function () {
        if (!closing) stop(downloadError("浏览器过早结束了文件交付", "invalid"));
      }, stop);
      ctx.checkCancelled();
      ctx.tracker.report("downloading", null, true);
      var lanes = await runOrderedTelegramRanges(ctx, meta, layout, budget, session, lifecycle, stop);
      while (ctx.paused) { ctx.checkCancelled(); await ctx.wait(); }
      ctx.checkCancelled();
      ctx.committing = closing = true;
      ctx.tracker.report("saving", { canCancel: true });
      ctx.checkCancelled();
      await untilDownloadAbort(session.writer.close(), lifecycle.signal, function () { return ctx.liveError; });
      await untilDownloadAbort(eof, lifecycle.signal, function () { return ctx.liveError; });
      ctx.checkCancelled();
      ctx.metrics.elapsedMs = Date.now() - ctx.startedAt;
      ctx.settled = true;
      ctx.tracker.report("done", { metrics: ctx.metrics });
      return { ok: true, liveStream: true, size: ctx.total, etag: meta.etag, lanes: lanes, metrics: ctx.metrics };
    } catch (err) {
      stop(err);
      // open() can learn that navigation was attempted before its rejection settles.
      if (err?.attachmentAttempted) ctx.liveError.attachmentAttempted = true;
      ctx.liveError.metrics = Object.assign({}, ctx.metrics);
      throw ctx.liveError;
    } finally {
      ctx.stopLive = null;
    }
  }

  async function commitDownloadResult(ctx, meta, result) {
    if (ctx.writable) {
      if (typeof ctx.writable.truncate === "function") await ctx.writable.truncate(ctx.total);
      else if (ctx.highestWritten > ctx.total) throw downloadError("无法截断旧版本文件", "disk");
    }
    while (ctx.paused) await ctx.wait();
    ctx.checkCancelled();
    ctx.committing = true;
    if (ctx.opts.reportSaving) ctx.tracker.report("saving", { canCancel: Boolean(ctx.spool) });
    if (ctx.writable) {
      if (typeof ctx.writable.close === "function") await ctx.writable.close();
      ctx.writable = null;
      if (ctx.spool) {
        ctx.checkCancelled();
        ctx.delivery = new AbortController();
        ctx.batch?.delivering(ctx);
        await saveTelegramDownloadSpool(ctx.spool, ctx.opts.fileName || "download", ctx.delivery.signal);
      }
    } else if (ctx.opts.autoSave !== false) {
      triggerBlobSave(result.blob, ctx.opts.fileName || "download");
    }
    ctx.loaded = ctx.displayed = ctx.total;
    ctx.metrics.elapsedMs = Date.now() - ctx.startedAt;
    ctx.tracker.report("done", { metrics: ctx.metrics });
    return Object.assign({ ok: true, size: ctx.total, etag: meta.etag, metrics: ctx.metrics }, result);
  }

  /**
   * Starts the bounded transfer and immediately gives the caller a control
   * handle. The promise resolves a verified result or a supported fallback;
   * failed and cancelled transfers reject it.
   * @param {string | URL} url
   * @param {KVaultResumableDownloadOptions} [options]
   * @returns {KVaultDownloadJob}
   */
  function downloadResumable(url, options) {
    return startResumableDownload(url, options || {});
  }

  function startResumableDownload(url, opts, batch, opening) {
    var ctx = opening ? opening.owner : createTransferContext(url, opts);
    ctx.batch = batch;
    ctx.openingLimit = opening?.limit || 0;
    var spoolOpening = new AbortController();

    function fallback(reason, meta) {
      return { fallbackNative: true, reason: reason, totalBytes: ctx.total, storageHint: meta.storageHint };
    }

    async function waitForForeground() {
      while (ctx.openingLimit && !ctx.cancelled) await ctx.wait();
      ctx.checkCancelled();
    }

    async function run() {
      // This one-shot attachment can never rebuild a changed version or switch
      // to a different sink after navigation, even before the first output byte.
      if (ctx.liveMode) return runLiveTelegramDownload(ctx);
      for (var version = 0; version < 2; version++) {
        ctx.tracker.resetForAttempt();
        var meta = version === 0 && opening ? opening.meta : await probeDownloadTarget(ctx);
        ctx.checkCancelled();
        var telegram = meta.storageHint === "telegram-chunked";
        ctx.telegram = telegram;
        ctx.total = meta.length || 0;
        // A previously unknown target can move after we opened its Telegram
        // spool. Release it in finally, just as for a known Telegram link.
        if ((opts.requireTelegramChunks || ctx.spool) && !telegram) return fallback("storage-moved", meta);
        var layout = telegram
          ? telegramDownloadLayout(meta)
          : { lengths: null, chunkSize: resolveDownloadSegmentSize(ctx.total) };
        if (!ctx.writable && ctx.total > ctx.maxBlobBytes) {
          if (!telegram) return fallback("exceeds-blob-budget", meta);
          if (opts.autoSave !== false) ctx.spool = await openTelegramDownloadSpool(ctx.total, spoolOpening.signal);
          if (!ctx.spool && ctx.openingLimit) {
            // A competing spool can make preparation fail despite an earlier
            // quota estimate. No bytes have started. Check again after cleanup.
            await waitForForeground();
            ctx.spool = await openTelegramDownloadSpool(ctx.total, spoolOpening.signal);
          }
          if (!ctx.spool) {
            ctx.checkCancelled();
            if (opts.offerSaveLocation) return { requiresSaveLocation: true, totalBytes: ctx.total };
            throw new Error("设备无法暂存此 Telegram 大文件，请使用支持文件写入的浏览器或分段 Range 下载。");
          }
          ctx.writable = ctx.spool.writer;
        }
        ctx.checkCancelled();
        var result;
        try {
          var ranges = telegram || (meta.supportsRange && meta.etag && ctx.total > DL_MIN_SEGMENT_BYTES);
          result = ranges
            ? await runSegmentedRangeTransfer(ctx, meta, telegram, layout.lengths, layout.chunkSize)
            : await runSingleStreamTransfer(ctx, meta);
        } catch (err) {
          ctx.checkCancelled();
          if (err.kind === "version" && version === 0) {
            if (ctx.openingLimit) await waitForForeground();
            continue;
          }
          if (err.kind === "budget") return fallback("exceeds-blob-budget", meta);
          if (err.kind === "no-stream" && !telegram) return fallback("stream-unavailable", meta);
          throw err;
        }
        return await commitDownloadResult(ctx, meta, result);
      }
    }

    function onOnline() {
      ctx.notify();
      if (!ctx.liveMode && !ctx.telegram && !ctx.settled && !ctx.cancelled && !ctx.committing) {
        ctx.tracker.reportOnline();
      }
    }
    function onOffline() {
      if (ctx.settled || ctx.cancelled || ctx.committing) return;
      if (!ctx.liveMode && !ctx.telegram) {
        // Ordinary streams keep their original fetch/cancellation semantics.
        ctx.tracker.report("offline", null, true);
        return;
      }
      ctx.lostConnection = true;
      ctx.pauseEpoch++;
      ctx.abortRequests();
      ctx.tracker.report("offline", null, true);
      ctx.notify();
    }
    if (window.addEventListener) {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    var promise = Promise.resolve().then(run).catch(function (err) {
      ctx.checkCancelled();
      throw err;
    }).finally(async function () {
      ctx.settled = true;
      ctx.batch = null;
      ctx.tracker.clearTimer();
      if (window.removeEventListener) {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
      await ctx.abortWriter();
      if (ctx.spool) await ctx.spool.remove();
      ctx.writable = ctx.spool = ctx.delivery = null;
    });

    return {
      promise: promise,
      pause: function () {
        if (ctx.settled || ctx.cancelled || ctx.paused || ctx.committing) return;
        ctx.paused = true;
        ctx.pauseEpoch++;
        ctx.abortRequests();
        ctx.notify();
        ctx.tracker.report("paused");
      },
      resume: function () {
        if (!ctx.paused) return;
        ctx.paused = false;
        ctx.tracker.resetSample();
        ctx.notify();
        ctx.tracker.report(ctx.liveMode && ctx.offline() ? "offline" :
          ctx.liveMode && !ctx.liveStarted ? "preparing" : "downloading", null, true);
      },
      cancel: function () {
        if (ctx.settled || ctx.cancelled || (ctx.committing && !ctx.spool && !ctx.liveMode)) return;
        ctx.cancelled = true;
        ctx.paused = false;
        spoolOpening.abort();
        if (ctx.stopLive) ctx.stopLive(new Error("__CANCELLED__"));
        ctx.tracker.clearTimer();
        ctx.abortRequests();
        if (!ctx.committing) ctx.abortWriter();
        if (ctx.delivery) ctx.delivery.abort();
        ctx.notify();
      },
    };
  }

  // =========================================================================
  // Layer 6: Unified Web Download Scheduler (scheduleDownload)
  // =========================================================================
  // One public web download entry. Call directly from the user action, not
  // after awaiting a probe. Only page presentation is delegated to adapters.
  // HTTP clients, native media players and browser menus are not click actions.

  // Presentation only: observing an existing click must never start a request,
  // consume its user gesture or change any of the download protocol's decisions.
  function listedDownloadSize(input) {
    var file = input.file || {};
    var size = Number(input.size || file.size || file.fileSize || file.metadata?.fileSize || file.metadata?.size || input.blob?.size);
    return Number.isSafeInteger(size) && size >= 0 ? size : 0;
  }

  // The transport uses 0 as an unknown-size hint. Presentation can preserve an
  // explicitly listed empty file without claiming that the browser saved it.
  function listedDownloadTotal(input) {
    var size = listedDownloadSize(input);
    var listed = input.file?.metadata?.fileSize;
    return size > 0 || listed === 0 || listed === "0" ? size : null;
  }

  /**
   * Check presentation eligibility. The authenticated HEAD and, for a local
   * stream, the worker handshake still have to succeed.
   * @param {boolean} [attachment] Whether the server offered a real HTTP attachment.
   * @returns {boolean}
   */
  function canOfferTelegramLive(attachment = false) {
    try {
      if (detectInAppBrowser() || (scope.top && scope.self && scope.top !== scope.self)) return false;
      if (attachment) return scope.isSecureContext === true;
      return !(typeof navigator !== "undefined" && /;\s*wv\)|\bVia\b/i.test(navigator.userAgent || "")) &&
        scope.KVaultTelegramLiveSession?.supported() === true;
    } catch (_) { return false; }
  }

  function liveDownloadFeedback(error) {
    // Only expose known diagnostics; a browser error can include the source
    // URL (and a share credential) in its message.
    var id = /^[a-f0-9-]{36}$/i.test(error?.downloadId || "") ? error.downloadId
      : /·\s*下载编号 ([a-f0-9-]{36})$/i.exec(error?.message || "")?.[1];
    var attempted = error?.attachmentAttempted === true;
    var afterStart = "本次下载已中断，请检查浏览器下载列表";
    if (error?.code === "LIVE_STREAM_UNAVAILABLE" && error.attachmentAttempted === false) {
      return { kind: "live-unavailable", type: "info", id: id,
        message: error.reason === "disabled" ? "管理员已关闭流式下载实验" : "此文件或当前浏览器不支持流式下载" };
    }
    if (error?.message === "__CANCELLED__" || error?.name === "AbortError") {
      return { kind: "cancelled", type: "info", id: id, message: "已取消流式下载" };
    }
    var message = error?.status === 401 || error?.status === 403 ? "没有下载权限，请检查登录状态或分享凭据"
      : error?.status === 404 || error?.status === 410 ? "文件不存在或已不可用"
      : error?.kind === "version" || error?.status === 412 ? "文件版本已变化或无法继续验证"
      : attempted ? afterStart : "未能启动流式下载，请检查网络后重试";
    return { kind: attempted ? "interrupted" : "failed", type: "error", message: message, id: id };
  }

  function downloadObservation(input, onRemove) {
    var path = scope.location?.pathname || "";
    var admin = /^\/admin(?:\/|\.html$|$)/.test(path);
    var workbench = /^\/upload(?:\.html|\/)?$/.test(path) && input.trackTransfer === true;
    var review = path === "/api/manage/collect" && input.source === "direct" && input.trackTransfer === true;
    var root = scope.document?.getElementById?.("workspace-entry");
    var nativeHost = root && (admin || ["/", "/index", "/index.html", "/upload", "/upload.html"].includes(path));
    // A retained old bookmark may now contain the native app. Its pathname
    // alone must NOT opt in public upload/downloads or an expired identity.
    var stillNativeOwner = function () {
      try { return root.dataset?.authState === "admin" && root.hasAttribute("data-workspace-ready") &&
        typeof input.allowStart === "function" && input.allowStart() === true; } catch (_) { return false; }
    };
    if (nativeHost) {
      if (!["home","admin"].includes(input.source) || typeof input.observeNativeAdmin !== "function" || !stillNativeOwner()) return null;
      try { if (input.observeNativeAdmin() !== true) return null; } catch (_) { return null; }
    }
    var center = (nativeHost || admin || workbench || review) && scope.KVaultTransferCenter;
    if (typeof center?.begin !== "function") return null;
    var handle;
    var queued = false, removed = false, opened = false;
    // Some callers have a URL but no filename. Do not infer a display name
    // from a signed URL, review id, credential, directory or server error text.
    var fileName = input.fileName;
    var name = typeof fileName === "string" && fileName !== "download" &&
      !/[/\\]|^(?:data|blob):|[?#&](?:password|token|key|sig(?:nature)?)=/i.test(fileName)
      ? fileName : "下载文件";
    function publish(method, patch) {
      if (nativeHost && !stillNativeOwner()) return;
      try {
        if (method === "begin") handle = center.begin(patch);
        else handle?.[method](patch);
      } catch (_) { /* an unavailable history/UI must not interrupt the transfer */ }
    }
    function discard(detail) {
      if (!queued) return;
      queued = false;
      removed = true;
      onRemove?.();
      publish("finish", { status: "cancelled", detail: detail });
    }
    return {
      get replacesNotice() { return admin && Boolean(handle); },
      get removed() { return removed; },
      queue: function () {
        queued = true;
        publish("begin", { kind: "download", name: name, status: "queued", total: listedDownloadTotal(input),
          detail: "等待前面的文件", onCancel: function () { discard("已从队列移除，未开始下载"); } });
      },
      opening: function (job) {
        if (!queued) return;
        if (job) opened = true;
        publish("update", job ? {
          status: "running", detail: "正在下载首批分片", onPause: job.pause, onResume: job.resume,
          onCancel: function () { discard("已取消下载"); },
        } : {
          status: "queued", detail: "等待前面的文件", bytes: 0, progress: 0, speedBps: null, etaSeconds: null,
          onPause: null, onResume: null, onCancel: function () { discard("已从队列移除，未开始下载"); },
        });
      },
      stopBatch: function () {
        discard(opened ? "本批已停止，已取消提前开始的下载" : "本批已停止，此文件未开始下载");
      },
      discard: discard,
      begin: function (detail) {
        if (queued && handle) {
          queued = false;
          publish("update", { status: "running", detail: detail, onCancel: null });
        } else {
          queued = false;
          publish("begin", { kind: "download", name: name, status: "running", total: listedDownloadTotal(input), detail: detail });
        }
      },
      started: function (job) {
        publish("update", { status: "running", detail: "正在下载", onPause: job.pause, onResume: job.resume, onCancel: job.cancel });
      },
      progress: function (p) {
        var receiving = p.status === "downloading" && (!p.total || p.loaded < p.total);
        var patch = {
          bytes: p.loaded, total: p.total || null,
          progress: p.total > 0 ? Math.min(99, p.percent) : null,
          speedBps: receiving ? Math.round(p.speedBps) : null,
          etaSeconds: receiving && p.total > 0 ? p.etaSeconds : null,
          status: p.status === "paused" ? "paused" : "running",
          detail: p.status === "paused" ? "已暂停，已完成的分片会保留"
            : p.status === "retrying" ? "正在重试"
            : p.status === "offline" ? "网络已断开，等待恢复"
            : p.status === "preparing" ? "正在准备下载"
            : p.status === "cooldown" ? "限流等待 " + (p.cooldownSec || 1) + " 秒"
            : p.status === "saving" || p.status === "done" ? "正在确认保存结果" : "正在下载",
        };
        if (p.status === "saving" || p.status === "done") {
          patch.onPause = patch.onResume = null;
          if (!p.canCancel) patch.onCancel = null;
        } else if (!nativeHost && p.status === "downloading" && p.speedBps > 0) {
          try {
            var rate = scope.KVault?.formatBytes?.(p.speedBps);
            if (rate) patch.detail += " · " + rate + "/s";
          } catch (_) { /* formatting is optional */ }
        }
        publish("update", patch);
      },
      finish: function (outcome, writable, reviewRoute, retry, knownTotal) {
        if (outcome.kind === "duplicate") {
          var message = "已有下载任务，未重复启动";
          if (queued) discard(message);
          else publish("finish", { status: "cancelled", detail: message });
          return;
        }
        queued = false;
        if (!handle) return;
        var kind = outcome.kind;
        var patch;
        if (kind === "saved") {
          patch = { status: "done", bytes: outcome.size, total: outcome.size, progress: 100,
            detail: writable ? "已写入所选文件" : "已接收完整文件，保存位置请查看浏览器下载记录" };
        } else if (kind === "handed-off" || kind === "guided") {
          // An ordinary size-budget handoff can already know the actual file length.
          // Preserve that observation without marking any bytes received or saved.
          patch = { status: "handed-off", progress: null,
            ...(Number.isSafeInteger(knownTotal) && knownTotal > 0 ? { total: knownTotal } : {}),
            detail: kind === "guided" ? "请在系统浏览器继续下载，当前页面无法获取进度"
              : outcome.method === "telegram-live" ? "已交付浏览器，请在下载列表查看保存结果"
              : outcome.method === "blob" ? "文件已交给浏览器保存，请查看下载记录"
              : reviewRoute ? "已打开下载检查，请在新标签页查看" : "请在浏览器下载记录中查看进度和结果" };
        } else if (kind === "save-cancelled" || kind === "cancelled") {
          patch = { status: "cancelled", onRetry: retry,
            detail: kind === "save-cancelled" ? "未选择保存位置，下载未开始" : "已取消下载；重试将从头开始" };
        } else if (kind === "needs-location") {
          patch = { status: "failed", detail: outcome.message, onRetry: outcome.retry };
        } else {
          var status = outcome.error?.status;
          patch = { status: "failed", onRetry: status === 404 || status === 410 ? null : retry,
            detail: status === 401 || status === 403 ? "没有下载权限，请检查登录状态或访问权限"
              : status === 404 || status === 410 ? "文件不存在或已删除"
              : kind === "interrupted" ? "传输已中断，可手动重试"
              : outcome.error?.kind === "version" && outcome.error.message === "下载期间文件版本已改变"
                ? "文件版本已改变，请刷新后重新下载"
              : outcome.error?.kind === "disk" ? (outcome.error.message === "浏览器可用存储不足，无法保存这个文件"
                ? "浏览器可用存储不足，请清理空间或更换保存位置后重试"
                : "本地文件写入失败，请检查保存位置和可用空间后重试")
              : "未能下载文件，请检查网络和保存位置后重试" };
        }
        publish("finish", patch);
      },
    };
  }

  function cleanDownloadParams(url) {
    url.searchParams.delete("preview");
    url.searchParams.delete("dl");
    if (url.searchParams.get("downloadMode") === "tg-attachment") url.searchParams.delete("tgVersion");
    if (["tg-live", "tg-attachment"].includes(url.searchParams.get("downloadMode"))) url.searchParams.delete("downloadMode");
  }

  function telegramBatchTarget(input, transport) {
    return transport === "telegram" || (transport === "probe" &&
      ["telegram", "telegram-chunked"].includes(downloadStorageHint(input.file)));
  }

  // Borrow only idle lanes at the tail of a Telegram transfer. The adjacent
  // file can start a bounded prefix after its own authenticated HEAD. Only a
  // private spool may open early. Neither sink can save ahead of turn.
  function createBatchProbe(files, queue) {
    var pending = null;
    var attempted = -1;
    function discard(index) {
      if (!pending || (index !== undefined && index !== pending.index)) return;
      var head = pending;
      pending = null;
      if (head.job) {
        head.job.cancel();
        batch.cleanup = Promise.allSettled([batch.cleanup, head.job.promise]).then(function () {});
        queue[head.index]?.opening(null);
      } else head.owner.abortRequests();
    }

    function canBorrow(ctx) {
      return !batch.recovery && !ctx.settled && !ctx.cancelled && !ctx.pauseEpoch && !ctx.metrics.retries &&
        !ctx.offline() && ctx.cooldownUntil() <= Date.now();
    }

    function target(input) {
      if (input.blob != null || input.loadBlob || input.liveTelegram) return null;
      var url = webDownloadUrl(input.url);
      if (!url || url.origin !== window.location.origin || !url.pathname.startsWith("/file/")) return null;
      var transport = downloadStrategy(input, url);
      if (!telegramBatchTarget(input, transport) || (input.allowStart && input.allowStart() !== true)) return null;
      cleanDownloadParams(url);
      return { href: resumableUrl(url.href, input.source), chunked: transport === "telegram" };
    }

    async function openPrefix(head, meta, ctx, spare) {
      var owner = head.owner, input = files[head.index];
      if (head !== pending || !meta?.etag || meta.storageHint !== "telegram-chunked" ||
          !owner.opts.requireTelegramChunks || meta.length !== listedDownloadSize(input)) return;
      var layout = telegramDownloadLayout(meta);
      var count = layout.lengths ? layout.lengths.length : Math.ceil(meta.length / layout.chunkSize);
      if (count < 2) return;
      var disk = meta.length > owner.maxBlobBytes;
      if (disk) {
        // Do not assume in-flight writes are reflected in usage. The spool
        // still performs its own quota check and opens before the first GET.
        if (isConstrainedMemoryDevice() || !canStageTelegramDownload() || !navigator.storage.estimate) return;
        var estimate = await navigator.storage.estimate();
        if (!(estimate.quota - estimate.usage >= meta.length + (ctx.spool ? ctx.total : 0))) return;
      }
      if (head !== pending || batch.index + 1 !== head.index || !canBorrow(ctx) || (!ctx.active && !ctx.delivery) ||
          Date.now() - owner.startedAt > 30000 || owner.maxConcurrency !== downloadConcurrency(input)) return;
      var current = target(input);
      if (!current?.chunked || current.href !== owner.url) return;
      var slots = Math.min(telegramConcurrency(ctx), telegramConcurrency(owner)) - ctx.active;
      if (disk) slots = Math.min(slots, 1);
      function prefixLimit(lanes, available, stream) {
        var limit = 0;
        while (limit < lanes && limit < count - 1) {
          var bytes = rangeReservation(layout.lengths ? layout.lengths[limit] : layout.chunkSize, stream);
          if (bytes > available) break;
          available -= bytes;
          limit++;
        }
        return limit;
      }
      var limit = prefixLimit(slots, spare, disk);
      if (!limit) return;
      if (disk && ctx.spool?.buffers) {
        // During local attachment delivery all network lanes will be free.
        // Bound work ahead of the user-visible file even on a slow disk.
        head.deliveryLimit = prefixLimit(4, 64 * 1024 * 1024, false);
      }

      owner.opts.onProgress = queue[head.index]?.progress;
      owner.opts.offerSaveLocation = true;
      head.job = startResumableDownload(owner.url, owner.opts, null, { owner: owner, meta: meta, limit: limit });
      // A terminal error belongs to this file. Observe it immediately and
      // let the foreground scheduler present it when it adopts the job.
      head.job.promise.catch(function () {});
      queue[head.index]?.opening(head.job);
    }

    function delivering(ctx) {
      var head = pending;
      if (!head?.deliveryLimit || !head.owner.spool?.buffers || !canBorrow(ctx) || !canBorrow(head.owner)) return;
      try {
        var current = target(files[head.index]);
        if (!current?.chunked || current.href !== head.owner.url) return;
        head.owner.openingLimit = head.deliveryLimit;
        head.owner.notify();
      } catch (_) { /* Remain at the initial limit until foreground handoff. */ }
    }

    function warm(ctx, spare) {
      var index = batch.index + 1;
      if (pending || attempted === index || index >= files.length ||
          ctx.active >= telegramConcurrency(ctx) || !canBorrow(ctx)) return;
      var input = files[index];
      try {
        if (ctx.active >= downloadConcurrency(input)) return;
        attempted = index;
        if (queue[index]?.removed) return;
        var next = target(input);
        if (!next || next.href === ctx.url) return;
        var owner = createTransferContext(next.href, {
          requireTelegramChunks: next.chunked, maxConcurrency: input.maxConcurrency,
        });
        var result = requestDownloadHead(owner).then(
          function (meta) { return { meta: meta }; },
          function (error) { return { error: error }; }
        );
        var head = pending = { index: index, owner: owner, result: result };
        if (spare > 0) result.then(function (response) {
          return openPrefix(head, response.meta, ctx, spare);
        }).catch(function () { /* Optional check failed. Keep the foreground probe. */ });
      } catch (_) { /* Optional preparation cannot fail the current file. */ }
    }
    function matches(head, url, opts) {
      return head.index === batch.index && head.owner.url === url &&
        head.owner.opts.requireTelegramChunks === opts.requireTelegramChunks &&
        (Boolean(head.job) || Date.now() - head.owner.startedAt <= 30000);
    }
    function adopt(url, opts) {
      var head = pending;
      if (!head?.job) return null;
      if (!matches(head, url, opts) || opts.writable || head.owner.maxConcurrency !== downloadConcurrency(opts)) {
        discard();
        return null;
      }
      pending = null;
      var ctx = head.owner;
      // Keep the exact reader, validator, retained parts and retry history.
      // Only now may this file own the page controls and schedule its suffix.
      Object.assign(ctx.opts, opts);
      ctx.batch = batch;
      if (ctx.metrics.retries) batch.recovery = 4;
      ctx.openingLimit = 0;
      // The page installs its foreground controls synchronously after adopt().
      // Replay a paused or cooling snapshot even if no new bytes arrive.
      Promise.resolve().then(function () {
        if (!ctx.settled) ctx.tracker.report(ctx.cooldownUntil() > Date.now() ? "cooldown" : "downloading", null, true);
      });
      ctx.notify();
      return head.job;
    }
    function take(ctx) {
      var head = pending;
      if (!head) return null;
      if (!matches(head, ctx.url, ctx.opts)) {
        discard();
        return null;
      }
      var epoch = ctx.pauseEpoch;
      return head.result.then(function (response) {
        if (head === pending) pending = null;
        ctx.checkCancelled();
        if (epoch !== ctx.pauseEpoch) throw downloadError("__PAUSED__", "pause");
        if (response.error) {
          if (response.error.status === 429 || response.error.status === 503) batch.recovery = 4;
          if (response.error.status === 429) {
            ctx.metrics.rateLimits++;
            ctx.rateHits++;
            // The probe already installed the origin-wide Retry-After deadline.
            response.error.retryAfterMs = 0;
          }
          throw response.error;
        }
        // A speculative header must never authorize a native fallback. Check
        // storage moves, oversized ordinary files and unpinned versions afresh.
        var meta = response.meta;
        if (!meta.etag || (meta.storageHint !== "telegram-chunked" &&
            (ctx.opts.requireTelegramChunks || meta.length > ctx.maxBlobBytes))) {
          return requestDownloadHead(ctx);
        }
        return meta;
      });
    }
    var batch = { index: 0, recovery: 0, warm: warm, take: take, adopt: adopt, delivering: delivering, discard: discard };
    return batch;
  }

  /**
   * Creates isolated scheduling state. Production uses the shared instance;
   * adapters may provide the same preparation, engine and notice contracts.
   * @param {{ prepareResumableDownload?: typeof prepareResumableDownload, downloadResumable?: typeof downloadResumable, notify?: KVaultDownloadPresentation["notify"] }} [deps]
   */
  function createScheduler(deps) {
    var config = deps || {};
    var prepare = config.prepareResumableDownload || prepareResumableDownload;
    var engine = config.downloadResumable || downloadResumable;
    var defaultNotice = config.notify || defaultDownloadNotice;

    var scheduledDownloads = new Set();
    var nativeDownloadHandoffs = new Map();
    var downloadBatchActive = false;

    function rememberHandoff(href) {
      nativeDownloadHandoffs.set(href, Date.now() + 1500);
      setTimeout(function () {
        if (nativeDownloadHandoffs.get(href) <= Date.now()) nativeDownloadHandoffs.delete(href);
      }, 1550);
    }

    async function scheduleOne(input, batch, remaining, observation = downloadObservation(input)) {
      var left = remaining || 0;
      var fileName = input.fileName || "download";
      var size = listedDownloadSize(input);
      var notify = input.notify || defaultNotice;
      var url;
      var preparing = true;
      var writable = null;
      var job = null;
      var key = null;
      var live = false;

      function result(kind, detail, knownTotal) {
        var outcome = Object.assign({ kind: kind }, detail);
        observation?.finish(outcome, writable, reviewRoute, !url || input.loadBlob || input.blob != null ? null : function () { return schedule(input); }, knownTotal);
        return outcome;
      }

      function note(message, type, options, coveredByCenter) {
        if (!input.quiet && !(coveredByCenter && observation?.replacesNotice)) {
          try { notify(message, type, options); } catch (ignored) { /* UI must not prevent cleanup */ }
        }
      }

      function started() {
        try { input.onStart?.(); } catch (ignored) { /* presentation only */ }
      }

      try {
        if (input.allowStart && input.allowStart() !== true) return result("cancelled");
        if (input.blob != null || typeof input.loadBlob === "function") {
          // Protocol-specific loaders (AirDrop) keep their verified and
          // authenticated receipt handshake. They never use the generic HEAD.
          if (input.loadBlob && input.guideUrl && guardDownload(downloadGuideUrl(input.guideUrl))) {
            return result("guided");
          }
          observation?.begin("正在准备文件");
          preparing = false;
          var local = input.loadBlob ? await input.loadBlob() : { blob: input.blob };
          if (local == null) return result("cancelled");
          if (!(local.blob instanceof Blob)) throw new Error("未取得可保存的文件");
          triggerBlobSave(local.blob, local.fileName || fileName);
          return result("handed-off", { method: "blob", size: local.blob.size });
        }

        url = webDownloadUrl(input.url);
        if (!url) {
          observation?.begin("正在检查下载地址");
          throw new Error("无效的文件下载地址");
        }
        var fileRoute = url.origin === window.location.origin && url.pathname.startsWith("/file/");
        var reviewRoute = url.origin === window.location.origin &&
          url.pathname === "/api/manage/collect" && url.searchParams.has("download");
        var transport = reviewRoute && input.telegram && input.source === "direct"
          ? "telegram"
          : downloadStrategy(input, url);
        if (fileRoute || reviewRoute) cleanDownloadParams(url);
        var guide = downloadGuideUrl(reviewRoute ? "/admin/shares" : input.guideUrl, url.href);
        if (/^https?:$/.test(url.protocol) && guardDownload(guide)) return result("guided");

        if (transport === "native") {
          if (fileRoute) url.searchParams.set("dl", "1");
          var now = Date.now();
          var previous = nativeDownloadHandoffs.get(url.href);
          if (previous > now) {
            note("下载已开始，请查看浏览器下载栏", "info");
            return result("duplicate");
          }
          observation?.begin(reviewRoute ? "正在打开下载检查" : "正在交给浏览器");
          handOffDownload(url.href, fileName, reviewRoute);
          rememberHandoff(url.href);
          started();
          if (fileRoute && input.onMissing) {
            fetch(url.href, { method: "HEAD", credentials: "include", cache: "no-store" }).then(function (response) {
              if (response.status === 404 || response.status === 410) input.onMissing();
            }).catch(function () {});
          }
          note(reviewRoute ? "已打开下载检查" : "已交给浏览器，请查看下载记录", "info", undefined, true);
          return result("handed-off", { method: "native" });
        }

        key = url.href;
        if (scheduledDownloads.size) {
          var sameFile = scheduledDownloads.has(key);
          key = null;
          note(sameFile ? "此文件正在下载" : "已有文件下载正在进行", "info");
          return result("duplicate");
        }
        scheduledDownloads.add(key);

        // Only the explicit button on the single-file landing opts in. Blank,
        // batch, review and ordinary storage entry points keep their strategy.
        live = !batch && input.liveTelegram === true && input.source === "direct" &&
          fileRoute && new URL(window.location.href).pathname === url.pathname && transport === "telegram" &&
          !input.useBrowserStorage && !input.writable && input.autoSave !== false;
        var attachment = live && input.liveAttachment === true;
        if (attachment && nativeDownloadHandoffs.get(key) > Date.now()) return result("duplicate");
        observation?.begin("正在准备下载");
        input.onPrepare?.(size);
        if (live && !canOfferTelegramLive(attachment)) {
          throw liveUnavailable("实时流不可用", "capability");
        }
        if (attachment) {
          // The new URL is visible to the OS. Never copy share parameters, credentials or fragments.
          if (input.headers || input.credentials || url.searchParams.has("password") || url.searchParams.has("b")) {
            throw liveUnavailable("无法向系统下载器提供受保护的链接。", "capability");
          }
          url.hash = "";
          url.search = "?dl=1&downloadMode=tg-attachment";
        } else if (live) {
          url.searchParams.set("downloadSource", "direct");
          url.searchParams.set("downloadMode", "tg-live");
        }
        var prepared = live ? { url: url.href, writable: null } : await prepare(url.href, fileName, batch ? 0 : size, input.source, {
          useBrowserStorage: input.useBrowserStorage === true,
        });
        writable = prepared.writable;
        preparing = false;
        var options = {
          fileName: fileName,
          writable: writable,
          ...(live ? { liveTelegram: true, liveAttachment: attachment, headers: input.headers, credentials: input.credentials } : {}),
          maxConcurrency: input.maxConcurrency,
          requireTelegramChunks: transport === "telegram",
          singleFileDownload: fileRoute && !batch,
          workspaceDownload: fileRoute && !batch && (input.source === "admin" || input.source === "home"),
          reportSaving: true,
          onProgress: input.onProgress || observation ? function (progress) {
            observation?.progress(progress);
            try { input.onProgress?.(progress); } catch (ignored) { /* presentation only */ }
          } : undefined,
          offerSaveLocation: true,
        };
        var useBatch = batch && fileRoute && prepare === prepareResumableDownload && engine === downloadResumable &&
          telegramBatchTarget(input, transport);
        if (batch && !useBatch) batch.discard();
        job = useBatch
          ? batch.adopt(prepared.url, options) || startResumableDownload(prepared.url, options, batch)
          : engine(prepared.url, options);
        observation?.started(job);
        started();
        if (input.onJob) {
          input.onJob(job);
        } else {
          note("正在下载「" + fileName + "」", "info", {
            duration: 12000,
            actionLabel: "取消",
            action: job.cancel,
          }, true);
        }

        var answer = await job.promise;
        if (live) {
          if (attachment) {
            if (!answer?.liveAttachment || !strongDownloadTag(answer.etag)) throw liveUnavailable("未确认文件版本。", "metadata");
            url.searchParams.set("tgVersion", answer.etag);
            handOffDownload(url.href, fileName, false);
            rememberHandoff(key);
            return result("handed-off", { method: "telegram-attachment", size: answer.size });
          }
          // Never hand off the source URL, reopen the picker or silently start
          // a second attachment, including when a navigation's result is unknown.
          if (answer?.liveStream !== true) {
            /** @type {DownloadFault} */
            var unknownDelivery = new Error("未确认浏览器交付结果");
            unknownDelivery.attachmentAttempted = true; // conservatively advise checking the downloads list
            throw unknownDelivery;
          }
          note("已交付浏览器，请在下载列表查看保存结果", "info", undefined, true);
          return result("handed-off", { method: "telegram-live", size: answer.size, details: answer });
        }
        if (answer?.requiresSaveLocation) {
          var retry = function () {
            return schedule(Object.assign({}, input, {
              telegram: true,
              size: answer.totalBytes,
              useBrowserStorage: false,
            }));
          };
          var canPick = typeof window.showSaveFilePicker === "function";
          var locationText = canPick
            ? "请选择保存位置后继续下载"
            : "设备无法暂存此 Telegram 大文件，请使用支持文件写入的浏览器";
          var locationNotice = locationText + (left ? "；另有 " + left + " 个文件未开始" : "");
          note(locationNotice, canPick ? "info" : "error", canPick ? {
            duration: 12000,
            actionLabel: "选择保存位置",
            action: retry,
          } : undefined);
          return result("needs-location", { retry: canPick ? retry : null, message: locationNotice });
        }
        if (answer?.fallbackNative) {
          if (!canFallbackToNativeDownload(answer, transport === "telegram")) {
            throw new Error("当前浏览器无法保存此文件，请换用支持文件写入的浏览器");
          }
          var nativeUrl = new URL(prepared.url, window.location.href);
          nativeUrl.searchParams.set("dl", "1");
          if (guardDownload(guide)) return result("guided");
          // A fresh probe still decides whether native fallback is permitted.
          // Once permitted, use the same short handoff window as a native click.
          if (nativeDownloadHandoffs.get(nativeUrl.href) > Date.now()) {
            note("下载已开始，请查看浏览器下载栏", "info");
            return result("duplicate");
          }
          handOffDownload(nativeUrl.href, fileName, reviewRoute);
          rememberHandoff(nativeUrl.href);
          var explanation = answer.reason === "storage-moved"
            ? "文件已不在 Telegram，已切换浏览器原生下载"
            : "已切换浏览器原生下载，请查看浏览器下载记录";
          note(explanation, "info", undefined, true);
          return result("handed-off", { method: "native", reason: answer.reason, message: explanation },
            answer.reason === "exceeds-blob-budget" ? answer.totalBytes : undefined);
        }
        note("下载完成", "success", undefined, true);
        // The built-in engine has already handed the Blob to the browser.
        // No batch receipt should keep it alive after its save URL is revoked.
        var details = batch && engine === downloadResumable && answer.blob ? Object.assign({}, answer, { blob: null }) : answer;
        return result("saved", { size: answer.size, details: details });
      } catch (error) {
        if (job) {
          job.cancel();
          try { await job.promise; } catch (ignored) { /* preserve the initiating error */ }
        } else if (writable?.abort) {
          try { await writable.abort(); } catch (ignored) { /* keep original error */ }
        }
        if ((error?.status === 404 || error?.status === 410) && input.onMissing) {
          try { input.onMissing(); } catch (_) { /* preserve the original download outcome */ }
        }
        if (live) {
          var liveFeedback = liveDownloadFeedback(error);
          note(liveFeedback.message, liveFeedback.type, undefined, true);
          return result(liveFeedback.kind, { method: "telegram-live", feedback: liveFeedback,
            error: error, attachmentAttempted: error?.attachmentAttempted === true });
        }
        var feedback = downloadErrorFeedback(error, preparing);
        var mayRetry = feedback.kind === "save-cancelled" &&
          !input.useBrowserStorage && !batch && canStageTelegramDownload();
        var browserRetry = mayRetry ? function () {
          return schedule(Object.assign({}, input, { useBrowserStorage: true }));
        } : null;
        var message = left && (feedback.kind === "cancelled" || feedback.kind === "save-cancelled")
          ? feedback.message + "；另有 " + left + " 个文件未开始"
          : feedback.message;
        note(message, feedback.type, browserRetry ? {
          duration: 12000,
          actionLabel: "由浏览器保存",
          action: browserRetry,
        } : undefined, !browserRetry && !left);
        return result(feedback.kind, { feedback: feedback, error: error, browserRetry: browserRetry });
      } finally {
        if (key) {
          scheduledDownloads.delete(key);
          try { input.onSettled?.(); } catch (ignored) { /* presentation only */ }
        }
      }
    }

    /** @overload @param {KVaultDownloadRequest} input @returns {Promise<KVaultSingleDownloadOutcome>} */
    /** @overload @param {KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>} input @returns {Promise<KVaultDownloadOutcome>} */
    /** @param {KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>} input
     * @returns {Promise<KVaultDownloadOutcome>} */
    async function schedule(input) {
      if (!Array.isArray(input)) return scheduleOne(input || {}, false, 0);
      var files = input.filter(Boolean);
      if (!files.length) return { kind: "batch", outcomes: [], notStarted: 0 };
      if (files.length === 1) return scheduleOne(files[0].liveTelegram
        ? Object.assign({}, files[0], { liveTelegram: false }) : files[0], false, 0);
      if (downloadBatchActive) return { kind: "duplicate" };
      downloadBatchActive = true;
      var outcomes = [];
      var queue = [];
      var batch = createBatchProbe(files, queue);
      try {
        // Keep the first handoff inside the original click, even for a large
        // selection. Only the foreground job owns page controls and saving.
        var first = scheduleOne(files[0], batch, files.length - 1);
        for (var q = 1; q < files.length; q++) {
          queue[q] = downloadObservation(files[q], batch.discard.bind(null, q));
          queue[q]?.queue();
        }
        for (var i = 0; i < files.length; i++) {
          batch.index = i;
          if (queue[i]?.removed) { outcomes.push({ kind: "cancelled" }); continue; }
          var item = await (i === 0 ? first : scheduleOne(files[i], batch, files.length - i - 1, queue[i]));
          if (item.kind !== "saved") batch.discard();
          outcomes.push(item);
          if (item.kind === "needs-location" || item.kind === "cancelled" ||
              item.kind === "save-cancelled" || item.kind === "guided") break;
          if (item.kind === "handed-off" && i < files.length - 1) {
            await new Promise(function (resolve) { setTimeout(resolve, 500); });
          }
        }
        return { kind: "batch", outcomes: outcomes, notStarted: files.length - outcomes.length };
      } finally {
        batch.discard();
        queue.forEach(function (item) { item?.stopBatch(); });
        if (batch.cleanup) await batch.cleanup;
        downloadBatchActive = false;
      }
    }

    return {
      scheduleDownload: schedule,
      getState: function () {
        return { activeCount: scheduledDownloads.size, batchActive: downloadBatchActive };
      },
      reset: function () {
        scheduledDownloads.clear();
        nativeDownloadHandoffs.clear();
        downloadBatchActive = false;
      },
    };
  }

  var defaultScheduler = createScheduler();

  /** @overload @param {KVaultDownloadRequest} input @returns {Promise<KVaultSingleDownloadOutcome>} */
  /** @overload @param {KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>} input @returns {Promise<KVaultDownloadOutcome>} */
  /**
   * Public same-gesture entrypoint for one download or a serial selection.
   * "handed-off" means only that the browser took over, not that the user
   * has the file on disk. Protocol-specific Blob loaders keep their own
   * authentication and receipt handling; null abandons that download.
   * @param {KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest | null | undefined>} input
   * @returns {Promise<KVaultDownloadOutcome>}
   */
  function scheduleDownload(input) {
    return defaultScheduler.scheduleDownload(input);
  }

  // =========================================================================
  // Public Exports & KVault Bridge
  // =========================================================================

  var KVAULT_EXPORTS = {
    scheduleDownload: scheduleDownload,
    canOfferTelegramLive: canOfferTelegramLive,
    downloadGuideUrl: function (url) { return downloadGuideUrl(url); },
    resolveDownloadSegmentSize: resolveDownloadSegmentSize,
    downloadResumable: downloadResumable,
    prepareResumableDownload: prepareResumableDownload,
    downloadErrorFeedback: downloadErrorFeedback,
    canFallbackToNativeDownload: canFallbackToNativeDownload,
    canStageTelegramDownload: canStageTelegramDownload,
    downloadBlobBudget: DL_DEFAULT_MAX_BLOB_BYTES,
    isChunkedTelegramDownload: isChunkedTelegramDownload,
    detectInAppBrowser: detectInAppBrowser,
    guardDownload: guardDownload,
    openInDefaultBrowser: openInDefaultBrowser,
    buildBrowserIntentUrl: buildBrowserIntentUrl,
    showInAppGuide: showInAppGuide,
    installDownloadGuard: installDownloadGuard,
  };

  function attachToKVault(target) {
    if (!target || typeof target !== "object") return target;
    Object.assign(target, KVAULT_EXPORTS);
    return target;
  }

  var engineApi = Object.assign({
    version: ENGINE_VERSION,
    createScheduler: createScheduler,
    attachToKVault: attachToKVault,
    cleanTelegramDownloadSpools: cleanTelegramDownloadSpools,
    downloadStrategy: downloadStrategy,
    webDownloadUrl: webDownloadUrl,
    isDownloadLink: isDownloadLink,
    getSchedulerState: defaultScheduler.getState,
  }, KVAULT_EXPORTS);

  (/** @type {typeof scope & {KVaultDownloadEngine?:typeof engineApi}} */ (scope)).KVaultDownloadEngine = engineApi;
  if (scope.KVault && typeof scope.KVault === "object") {
    attachToKVault(scope.KVault);
  }

  // Auto-boot: install capture click guard and purge >24h orphaned OPFS spools.
  if (typeof document !== "undefined") {
    var bootDownloadEngine = function () {
      try {
        if (typeof window !== "undefined" && window.location &&
            (/^\/(?:index\.html|(?:admin|share)(?:\.html)?)?$/.test(window.location.pathname) ||
              document.querySelector?.("[data-direct-download]"))) {
          void cleanTelegramDownloadSpools();
        }
      } catch (e) { /* noop */ }
      try { installDownloadGuard(document); } catch (e) { /* noop */ }
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootDownloadEngine, { once: true });
    } else {
      bootDownloadEngine();
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
