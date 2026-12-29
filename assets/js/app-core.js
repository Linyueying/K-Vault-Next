// @ts-check
/*!
 * app-core.js —— K-Vault-Next 跨页共享 JS 层
 *
 * 目的：把「8 个页面各写一份」的基础能力收敛到唯一实现。
 * 形态：IIFE + window.KVault，无模块系统、无构建步骤（守住项目「无构建」约束）。
 * 引入：<script src="/assets/js/app-core.js"></script>，放在各页业务脚本之前。
 *
 * 设计约定
 *   - 所有方法的基准实现取自「功能最完整」的那个页面，不做最小公约数收敛。
 *   - 兼容期：toast 同时接受 message / text 字段；保留各页原有方法名可继续调用。
 *   - 任何一项都不改变现有页面的外观与行为，只把实现换成同一份。
 */
/**
 * @typedef {{ method?: string, headers?: Record<string, string>, body?: unknown, onUnauthorized?: boolean, signal?: AbortSignal, redirect?: RequestRedirect }} FetchJsonOptions
 * @typedef {Error & { status?: number, data?: unknown }} FetchJsonError
 */

/**
 * @typedef {"idle" | "syncing" | "synced" | "failed"} SyncState
 * @typedef {{ attempts: number, lastError: unknown, at: number, label?: string, verifying?: boolean, timedOut?: boolean }} SyncDetail
 * @typedef {(state: string, detail: SyncDetail) => void} SyncListener
 * @typedef {{ maxRetries?: number, backoff?: number[], holdMs?: number, onChange?: SyncListener }} SyncTrackerOptions
 * @typedef {{ label?: string, settle?: string }} SyncTrackMeta
 */

/**
 * @typedef {object} SyncTrackerActions
 * @property {<T>(fn: () => T | PromiseLike<T>, meta?: SyncTrackMeta) => Promise<T>} track - 执行并重试同步动作，返回动作结果。
 * @property {(fn: SyncListener) => () => void} subscribe - 立即回放当前状态，并返回取消订阅函数。
 * @property {() => void} reset - 无待完成的动作时重置为空闲。
 * @property {() => string} explain - 返回界面用的同步延迟说明。
 * @property {(extra?: Partial<SyncDetail>) => void} holdPending - 保持同步中，等待验证证据。
 * @property {() => boolean} confirmSynced - 没有动作仍在执行时确认同步完成，返回是否确认成功。
 */

/**
 * 同步操作及只读状态：state 为当前状态，detail 为最新详情，pending 为正在执行的动作数量。
 * @typedef {SyncTrackerActions & Readonly<{state: SyncState, detail: SyncDetail, pending: number}> & {
 *   STATE_IDLE: "idle", STATE_SYNCING: "syncing", STATE_SYNCED: "synced", STATE_FAILED: "failed"
 * }} SyncTracker
 */

/**
 * @typedef {{ path?: string }} SyncFolder
 * @typedef {{ type: 'create' | 'delete', path: string } | { type: 'rename', path: string, to: string }} SyncExpectation
 * @typedef {object} SyncVerifierOptions
 * @property {SyncTracker} tracker - 状态点状态机
 * @property {() => PromiseLike<{ folders?: SyncFolder[] }>} fetcher - fresh 读回云端目录
 * @property {(folders: SyncFolder[]) => void} [onApply] - 把证据应用到界面
 * @property {number} [firstDelay] - 首次验证延迟（毫秒）
 * @property {number} [interval] - 验证轮询间隔（毫秒）
 * @property {number} [timeout] - 高频验证持续时间（毫秒）
 * @property {number} [slowInterval] - 低频验证间隔（毫秒）
 */

/**
 * @typedef {object} SyncVerifier
 * @property {(expected: SyncExpectation[], label?: string) => void} queueVerify - 登记预期的目录变更，并启动或重启验证轮询；空数组不启动验证。
 */

(function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * 文件大小格式化
   *   基准：admin.html 的 Intl 版本（带本地化千分位与小数分隔）
   *   opts.zero 用于保留 share.html 「0 时显示『未知大小』」的业务语义
   * ------------------------------------------------------------------ */
  /** @type {Intl.NumberFormat|undefined} */
  var SIZE_FMT;
  var SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];

  function formatBytes(bytes, opts) {
    var options = opts || {};
    var n = Number(bytes) || 0;
    if (n <= 0) return options.zero !== undefined ? options.zero : "0 B";
    var k = 1024;
    var i = Math.min(SIZE_UNITS.length - 1, Math.floor(Math.log(n) / Math.log(k)));
    if (!SIZE_FMT) SIZE_FMT = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
    return SIZE_FMT.format(n / Math.pow(k, i)) + " " + SIZE_UNITS[i];
  }

  /* Presentation only: never use a filename/MIME icon as a preview or trust decision. */
  var FILE_ICON_EXTENSIONS = {
    pdf: "pdf",
    apk: "apk",
    archive: "zip rar 7z tar gz gzip tgz bz2 tbz tbz2 xz txz zst lz lzma",
    image: "png jpg jpeg jfif pjpeg pjp apng gif webp avif svg bmp ico tif tiff heic heif",
    video: "mp4 webm mov mkv avi m4v mpeg mpg m2ts m4s",
    audio: "mp3 wav flac aac ogg opus m4a m4b weba oga aiff wma",
    document: "doc docx docm dot dotx dotm odt fodt rtf pages",
    spreadsheet: "xls xlsx xlsm xlsb xlt xltx xltm ods fods csv tsv numbers",
    presentation: "ppt pptx pptm pps ppsx ppsm pot potx potm odp fodp key",
    text: "txt md markdown log srt vtt lrc ass ssa ics vcf rst",
    code: "js mjs cjs jsx tsx ts css scss html htm json xml yml yaml py sh bash zsh sql go rs java c cpp h cs rb php swift toml ini vue svelte jsonl ndjson json5 jsonc properties env dart lua less sass astro cts xhtml rss atom xsd xsl plist gradle fish clj"
  };
  var FILE_ICON_FAMILY_BY_EXT = Object.create(null);
  Object.keys(FILE_ICON_EXTENSIONS).forEach(function (family) {
    FILE_ICON_EXTENSIONS[family].split(" ").forEach(function (ext) { FILE_ICON_FAMILY_BY_EXT[ext] = family; });
  });
  function fileIconFamily(name, mime, isFolder) {
    if (isFolder === true) return "folder";
    var leaf = String(name || "").trim().split(/[\\/]/).pop();
    var dot = leaf.lastIndexOf(".");
    var ext = dot > 0 ? leaf.slice(dot + 1).toLowerCase() : "";
    var t = String(mime || "").split(";")[0].trim().toLowerCase();
    // .ts can mean TypeScript or MPEG transport stream.
    if (ext === "ts" && t.startsWith("video/")) return "video";
    if (ext === "m4s" && t.startsWith("audio/")) return "audio";
    var known = FILE_ICON_FAMILY_BY_EXT[ext];
    if (known) return known;
    if (t === "application/pdf") return "pdf";
    if (t === "application/vnd.android.package-archive") return "apk";
    if (/^application\/(?:zip|gzip|zstd|vnd\.rar|x-(?:zip-compressed|7z-compressed|rar(?:-compressed)?|tar|gzip|bzip2?|xz))$/.test(t)) return "archive";
    if (t.startsWith("image/")) return "image";
    if (t.startsWith("video/")) return "video";
    if (t.startsWith("audio/")) return "audio";
    if (/(?:spreadsheet|ms-excel)/.test(t) || /^text\/(?:csv|tab-separated-values)$/.test(t)) return "spreadsheet";
    if (/(?:presentation|ms-powerpoint)/.test(t)) return "presentation";
    if (/(?:wordprocessingml|msword|opendocument\.text)/.test(t) || t === "application/rtf" || t === "text/rtf") return "document";
    if (/^(?:text\/(?:html|css|javascript|xml)|application\/(?:json|ld\+json|xml|javascript|x-sh))$/.test(t)) return "code";
    if (t.startsWith("text/")) return "text";
    return "file";
  }
  function fileIconClass(name, mime, isFolder) {
    return "kv-file-icon kv-file-icon--" + fileIconFamily(name, mime, isFolder);
  }

  /* ------------------------------------------------------------------ *
   * 提示消息（toast）
   *   基准：admin.html —— 时长随文本长度自适应（1400 + len*80，夹在 2600–6000ms）
   *   图标注解与各页保持一致
   * ------------------------------------------------------------------ */
  function toastIcon(type) {
    if (type === "error") return "fas fa-triangle-exclamation";
    if (type === "success") return "fas fa-circle-check";
    if (type === "undo") return "fas fa-arrow-rotate-left";
    return "fas fa-circle-info";
  }

  function toastDuration(message) {
    return Math.min(6000, Math.max(2600, 1400 + String(message).length * 80));
  }

  /**
   * 计算一条 toast 应该停留多久。
   * 页面可拿它替换自己写死的 setTimeout 时长，不改动自己的渲染逻辑。
   */
  function toastDelay(message) {
    return toastDuration(message);
  }

  /** @param {unknown} message @returns {string} */
  function normalizeToastText(message) {
    return String(message == null ? "" : message).replace(/。+\s*$/, "");
  }

  /**
   * 往一个数组型 toasts 队列里推进一条记录，并自动安排移除。
   * 兼容期同时写入 message 与 text 两个字段，让各页模板（{{t.message}} 或 {{t.text}}）都能渲染。
   *
   * @param {Array}  list     页面的 toasts 数组（Vue reactive）
   * @param {Object} entry    调用方自定义字段，合并进记录
   * @param {Function} onRemove  到时回调，由页面执行 splice / filter
   * @param {Object} opts     { text, type, duration }
   * @returns {Object} 推入的记录
   */
  function pushToast(list, entry, onRemove, opts) {
    var options = opts || {};
    var text = normalizeToastText(options.text);
    var record = Object.assign(
      { id: Date.now() + Math.random(), text: text, message: text, type: options.type || "info" },
      entry || {}
    );
    if (Array.isArray(list)) list.push(record);
    var delay = options.duration || toastDuration(text);
    if (typeof onRemove === "function") {
      setTimeout(function () {
        onRemove(record);
      }, delay);
    }
    return record;
  }

  var toastStack;
  var toastRemovers = new Set();
  var toastActionSerial = 0;

  function initToastStack() {
    if (!toastStack) {
      toastStack = document.createElement("div");
      toastStack.className = "toast-stack";
      toastStack.setAttribute("aria-live", "polite");
      toastStack.setAttribute("aria-relevant", "additions");
      document.body.appendChild(toastStack);
    }
  }

  /** @param {string} message @param {string} [type]
   * @param {{action?:()=>void,actionLabel?:string,duration?:number,dialog?:HTMLDialogElement,
   * onProgressReady?:(controls:{update:(message:string)=>void,dismiss:()=>void})=>void}} [opts]
   * Progress updates reuse the capsule without restarting its timer or entry animation.
   * @returns {boolean} False only if a native modal cannot present a capsule. */
  function showToast(message, type, opts) {
    var options = opts || {};
    var modal = options.dialog;
    // Native modal dialogs make the document stack inert. Keep the same capsule markup
    // in a manual popover owned by that dialog, above its backdrop and outside its scroll.
    var stack;
    if (modal) {
      stack = /** @type {HTMLDivElement|null} */ (modal.querySelector(":scope > .toast-stack[data-dialog-toast]"));
      if (!stack) {
        stack = document.createElement("div");
        stack.className = "toast-stack";
        stack.setAttribute("data-dialog-toast", "");
        stack.setAttribute("popover", "manual");
        stack.setAttribute("aria-live", "polite");
        stack.setAttribute("aria-relevant", "additions");
        if (typeof stack.showPopover !== "function") return false;
        modal.appendChild(stack);
      }
      try { if (!stack.matches(":popover-open")) stack.showPopover(); }
      catch (_) { stack.remove(); return false; }
    } else {
      initToastStack();
      stack = toastStack;
    }
    var tone = ["success", "error", "warn", "undo"].indexOf(type) === -1 ? "info" : type;
    var text = normalizeToastText(message);
    var row = document.createElement("div");
    row.className = "toast-row";
    var inner = document.createElement("div");
    inner.className = "toast-row__inner";
    var capsule = document.createElement("div");
    capsule.className = "toast " + tone;
    var icon = document.createElement("i");
    icon.className = toastIcon(tone);
    icon.setAttribute("aria-hidden", "true");
    var label = document.createElement("span");
    label.className = "toast__text";
    var content = document.createTextNode(text);
    label.appendChild(content);
    capsule.append(icon, label);

    var timer;
    function remove() {
      clearTimeout(timer);
      row.remove();
      toastRemovers.delete(remove);
      if (modal) {
        modal.removeEventListener("close", remove);
        if (!stack.childElementCount) stack.remove();
      }
    }
    function dismiss() {
      if (row.classList.contains("is-leaving")) return;
      clearTimeout(timer);
      row.classList.add("is-leaving");
      row.inert = true;
      capsule.addEventListener("animationend", function (event) {
        if (event.animationName === "toastCapsuleOut") remove();
      });
      // 样式未加载或动画被取消时也要释放该条提示。
      timer = setTimeout(remove, 400);
    }

    if (typeof options.action === "function") {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "toast__action";
      button.textContent = options.actionLabel || "撤销";
      label.id = "toast-action-description-" + (++toastActionSerial);
      button.setAttribute("aria-describedby", label.id);
      button.addEventListener("click", function () {
        if (row.classList.contains("is-leaving")) return;
        dismiss();
        options.action();
      });
      capsule.appendChild(button);
    }

    inner.appendChild(capsule);
    row.appendChild(inner);
    stack.appendChild(row);
    if (modal) modal.addEventListener("close", remove, { once: true });
    toastRemovers.add(remove);
    timer = setTimeout(dismiss, options.duration || toastDuration(text));
    if (options.onProgressReady) {
      label.classList.add("toast__text--progress");
      options.onProgressReady({
        update: function (nextMessage) {
          var next = normalizeToastText(nextMessage);
          // Mutate the existing text so the additions-only live region stays quiet.
          if (row.isConnected && !row.inert && content.data !== next) content.data = next;
        },
        dismiss: dismiss,
      });
    }
    return true;
  }

  function clearToasts() {
    toastRemovers.forEach(function (remove) { remove(); });
  }

  /* ------------------------------------------------------------------ *
   * 复制到剪贴板
   *   统一「能力检测 + Promise 拒绝兜底 + 老浏览器 execCommand 降级」三段式
   * ------------------------------------------------------------------ */
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  /**
   * 复制文本，返回 Promise<boolean>。
   * 不用 reject —— 复制失败是常见情况，调用方通常只想 toast 一句。
   */
  function copy(text) {
    var value = text == null ? "" : String(text);
    if (!value) return Promise.resolve(false);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(value).then(
        function () {
          return true;
        },
        function () {
          return fallbackCopy(value);
        }
      );
    }
    return Promise.resolve(fallbackCopy(value));
  }

  /**
   * 从 API 失败载荷里取出**可读**的错误文本。
   *
   * 服务端的失败形状是 `{success:false, error:{code, message}}` —— `error` 是
   * **对象**而不是字符串。直接 `new Error(data.error)` 会被 String() 成
   * "[object Object]"，用户只看到「提交失败：[object Object]」，真实原因
   * （比如"短链已被占用"）全丢了，而且对象一旦进了 Error 就再也拿不回来。
   *
   * 取值优先级：error.message → error.code → 顶层 message → 兜底文案。
   */
  function errorMessage(payload, fallback) {
    var fallbackText = fallback || "请求失败";
    if (!payload || typeof payload !== "object") return fallbackText;

    var err = payload.error;
    if (typeof err === "string" && err) return err;
    if (err && typeof err === "object") {
      if (typeof err.message === "string" && err.message) return err.message;
      if (typeof err.code === "string" && err.code) return err.code;
    }
    if (typeof payload.message === "string" && payload.message) return payload.message;
    return fallbackText;
  }

  /* ------------------------------------------------------------------ *
   * 带凭据的 JSON 请求
   *   统一 credentials:'include'、统一错误抛出、统一 401 语义
   * ------------------------------------------------------------------ */

  /**
   * @param {RequestInfo | URL} url
   * @param {FetchJsonOptions} [options]
   * @returns {Promise<any>} 解析后的响应内容，非成功状态抛出 FetchJsonError。
   */
  function fetchJSON(url, options) {
    var opts = options || {};
    /** @type {RequestInit & { headers: Record<string, string> }} */
    var init = {
      method: opts.method || "GET",
      credentials: "include",
      headers: Object.assign({}, opts.headers || {}),
    };
    if (opts.signal) init.signal = opts.signal;
    if (opts.redirect) init.redirect = opts.redirect;
    if (opts.body !== undefined) {
      if (typeof opts.body === "string" || opts.body instanceof FormData) {
        init.body = opts.body;
      } else {
        init.body = JSON.stringify(opts.body);
        init.headers["Content-Type"] = init.headers["Content-Type"] || "application/json";
      }
    }

    return fetch(url, init).then(function (res) {
      if (res.status === 401 && opts.onUnauthorized !== false) {
        // 未登录：交给调用方决定是否跳转（各页登录页路径不一致，默认不跳）
        /** @type {FetchJsonError} */
        var err401 = new Error("未登录或会话已过期");
        err401.status = 401;
        throw err401;
      }
      var ct = res.headers.get("content-type") || "";
      var parse = ct.indexOf("application/json") > -1 ? res.json() : res.text();
      return parse.then(function (data) {
        if (!res.ok) {
          var msg = errorMessage(data, "请求失败（" + res.status + "）");
          /** @type {FetchJsonError} */
          var err = new Error(msg);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * 同步状态追踪器（sync tracker）
   *   全站「数据同步状态」的唯一实现：黄=同步中 / 绿=已同步 / 红=失败。
   *   在 admin.html 与 index.html 共用；两页只负责把网络动作包进 track()，
   *   状态机、重试、去抖、原因文案都在这里，避免各写一份后互相漂移。
   *
   *   设计要点
   *     1. 引用计数：并发多个同步动作时，只有全部结束才算「已同步」，
   *        否则先完成的一个会把还在跑的另一个错误地标绿。
   *     2. 短暂延迟后自动重试 2 次（共最多 3 次尝试），退避为 600ms / 1500ms。
   *        重试期间保持「同步中」，不闪红 —— 用户只该看到真正的最终结果。
   *     3. 终态：成功 -> synced（短暂高亮后回 idle）；三次都失败 -> failed（常驻）。
   *     4. 订阅式：onChange(state) 回调，页面把 state 绑到 .sync-dot 的 class 上。
   * ------------------------------------------------------------------ */

  // 重试退避（毫秒）。第 N 次失败后等待 RETRY_BACKOFF[N-1] 再试下一次。
  var SYNC_RETRY_BACKOFF = [600, 1500];
  // 成功后绿点停留时长：够看清「刚刚同步成功」，又不会一直亮着干扰。
  var SYNC_SETTLED_HOLD = 2200;

  /**
   * 创建一个同步状态追踪器，提供 track、订阅、当前状态与手动重置。
   * @param {SyncTrackerOptions} [opts]
   * @returns {SyncTracker} 可执行同步动作、订阅变化和读取状态的追踪器。
   */
  function createSyncTracker(opts) {
    var o = opts || {};
    var maxRetries = o.maxRetries == null ? 2 : o.maxRetries;
    var backoff = o.backoff || SYNC_RETRY_BACKOFF;
    var holdMs = o.holdMs == null ? SYNC_SETTLED_HOLD : o.holdMs;

    /** @type {SyncListener[]} */
    var listeners = [];
    // 并发计数：>0 视为「同步中」。用计数而非布尔，避免并发互相覆盖。
    var pending = 0;
    /** @type {SyncState} */
    var state = "idle";
    /** @type {SyncDetail} */
    var detail = { attempts: 0, lastError: null, at: 0 };
    var holdTimer = null;

    function emit() {
      var snapshot = state;
      var info = detail;
      listeners.forEach(function (fn) {
        try { fn(snapshot, info); } catch (e) { /* 订阅者出错不影响状态机 */ }
      });
    }

    function set(newState, extra) {
      if (extra) detail = Object.assign({}, detail, extra);
      if (state === newState) { emit(); return; }
      state = newState;
      emit();
    }

    function clearHold() {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    }

    function sleep(ms) {
      return new Promise(function (r) { setTimeout(r, ms); });
    }

    /**
     * 包住一个异步动作，自动处理「同步中 -> 已同步 / 失败 + 重试」。
     *
     * @template T
     * @param {() => T | PromiseLike<T>} fn 真正的网络动作
     * @param {SyncTrackMeta} [meta] 可选，{ label: '目录列表', settle: 'evidence' }
     *   - settle:'evidence'：请求成功只代表「云端已接受」，绿点改由验证管理器
     *     在拿到确切 KV 同步证据后点亮（confirmSynced）。KV 最终一致窗口内
     *     黄点会一直亮着 —— 刻意语义：绿点 = 亲眼确认到变更，不是 = 请求成功。
     * @returns {Promise<T>} 与 fn 同解；失败时抛出最后一次的错误
     */
    function track(fn, meta) {
      var m = meta || {};
      var settleEvidence = m.settle === "evidence";
      clearHold();
      pending += 1;
      set("syncing", {
        label: m.label || "",
        attempts: 0,
        lastError: null,
      });

      var attempts = 0;
      // 递归重试：attempts 记的是「已经尝试过的次数」
      function attempt() {
        attempts += 1;
        return Promise.resolve()
          .then(fn)
          .then(function (res) {
            detail = Object.assign({}, detail, { attempts: attempts, lastError: null, at: Date.now() });
            pending -= 1;
            if (pending <= 0) {
              pending = 0;
              if (settleEvidence) {
                /* 云端已接受请求，但 KV 传播需要时间：保持黄点，
                   由验证管理器读到「确切同步证据」后再点亮绿点 */
                set("syncing", {
                  label: m.label || "",
                  attempts: attempts,
                  lastError: null,
                  verifying: true,
                  timedOut: false,
                  at: Date.now(),
                });
              } else {
                set("synced");
                // 绿点只作短暂确认，随后自然回到 idle（灰）
                holdTimer = setTimeout(function () {
                  if (state === "synced" && pending === 0) set("idle");
                }, holdMs);
              }
            }
            return res;
          })
          .catch(function (err) {
            if (attempts <= maxRetries) {
              var wait = backoff[Math.min(attempts - 1, backoff.length - 1)] || 600;
              detail = Object.assign({}, detail, { attempts: attempts, lastError: err, at: Date.now() });
              return sleep(wait).then(attempt);
            }
            // 重试耗尽：真正的失败
            detail = Object.assign({}, detail, { attempts: attempts, lastError: err, at: Date.now() });
            pending -= 1;
            if (pending <= 0) pending = 0;
            set("failed");
            throw err;
          });
      }

      return attempt();
    }

    /* 验证管理器专用：保持/回到黄点并更新说明字段。
       每次传入固定字段集合整体覆盖，避免残留上一轮的 timedOut 等标记。 */
    /** @param {Partial<SyncDetail>} [extra] */
    function holdPending(extra) {
      clearHold();
      set("syncing", Object.assign({
        label: "", attempts: 0, lastError: null,
        verifying: true, timedOut: false, at: Date.now(),
      }, extra || {}));
    }

    /* 验证管理器专用：拿到确切证据后点亮绿点（短暂停留后回 idle）。
       仍有 track 在跑（pending > 0）时不点亮，返回 false 供调用方稍后重试。 */
    function confirmSynced() {
      clearHold();
      if (pending > 0) return false;
      set("synced");
      holdTimer = setTimeout(function () {
        if (state === "synced" && pending === 0) set("idle");
      }, holdMs);
      return true;
    }

    /** @param {SyncListener} fn */
    function subscribe(fn) {
      if (typeof fn !== "function") return function () {};
      listeners.push(fn);
      // 立即回放当前状态，订阅方无需先判断初始值
      try { fn(state, detail); } catch (e) { /* noop */ }
      return function () {
        var i = listeners.indexOf(fn);
        if (i > -1) listeners.splice(i, 1);
      };
    }

    function reset() {
      clearHold();
      if (pending === 0) set("idle", { attempts: 0, lastError: null });
    }

    /* 供页面渲染「为什么会有延迟」的说明文案。
       内容是产品层面的解释（同步为什么要走后端、延迟为何不可避免），
       不是错误堆栈 —— 所以放在共享层，保证两页口径一致。 */
    function explain() {
      return [
        "同步需要把改动写到云端存储，这一趟往返是躲不掉的：",
        "",
        "1. 网络往返 —— 你的操作要先送到 Cloudflare 边缘节点，再由它写进存储。物理距离决定了最低延迟，无法在前端消除。",
        "2. 云端写入 —— 目录的增删改会逐个改写其中文件的元数据；文件越多，这一步越久。",
        "3. KV 最终一致 —— Cloudflare KV 的写入是全球最终一致的：请求成功后，新状态传播到读取端还需要一点时间（通常几秒，最长约 60 秒），这段时间里读到的仍可能是旧数据。",
        "4. 同步确认 —— 所以绿点必须等确凿证据：我们会回到云端 KV 重新读取，亲眼确认你的变更已经生效，才把黄点变绿。确认之前黄点一直亮着，绝不提前「报喜」。",
        "",
        "界面会先把改动立刻显示出来（乐观更新），同时后台静默完成真正的写入与验证。",
        "圆点就是这条后台链路的进度：黄=已提交/确认中，绿=已在云端 KV 确认，红=失败（已自动重试 2 次）。",
      ].join("\n");
    }

    return {
      track: track,
      subscribe: subscribe,
      reset: reset,
      explain: explain,
      holdPending: holdPending,
      confirmSynced: confirmSynced,
      get state() { return state; },
      get detail() { return detail; },
      get pending() { return pending; },
      STATE_IDLE: "idle",
      STATE_SYNCING: "syncing",
      STATE_SYNCED: "synced",
      STATE_FAILED: "failed",
    };
  }

  /* ------------------------------------------------------------------ *
   * 同步验证管理器（sync verifier）
   *   「确切 KV 同步证据」的唯一判定实现：写请求成功（黄点保持）后，
   *   周期性用 fresh 读回到云端 KV，直到亲眼看到本次变更已生效才点亮绿点。
   *   admin.html 与 index.html 共用这一份，避免两页判定口径漂移。
   *
   *   语义（与用户需求逐字对齐）：
   *     - 没有收到确切的 KV 目录同步证据 -> 黄点一直亮，绝不变绿；
   *     - 验证读失败（网络抖动等）不算写失败：不转红，静默继续验证；
   *     - 长时间未确认（超过 VERIFY_TIMEOUT，覆盖 KV 最长约 60s 的传播窗口）
   *       转入低频轮询继续等，黄点仍常亮；一旦证据到手立即变绿。
   *     - 全部证据到手的那一轮读回数据就是云端真实状态，直接应用到界面
   *       （所见即 KV 所存），并点亮绿点。
   * ------------------------------------------------------------------ */

  // 写成功后到首次验证读的等待：同边缘节点的写后读通常立即可见，稍等即可
  var SYNC_VERIFY_FIRST_DELAY = 600;
  // 验证轮询间隔
  var SYNC_VERIFY_INTERVAL = 2000;
  // 高频验证的最长持续时间（覆盖 KV 最长约 60s 的最终一致窗口 + 余量）
  var SYNC_VERIFY_TIMEOUT = 90000;
  // 超时后的低频轮询间隔（黄点保持，不放弃）
  var SYNC_VERIFY_SLOW_INTERVAL = 12000;

  /**
   * 创建目录同步验证管理器。
   * @param {SyncVerifierOptions} opts
   * @returns {SyncVerifier} 提供目录增删、重命名的验证登记接口；登记不代表验证完成。
   */
  function createSyncVerifier(opts) {
    /** @type {Partial<SyncVerifierOptions>} */
    var o = opts || {};
    var tracker = o.tracker;
    var fetcher = o.fetcher;
    var onApply = typeof o.onApply === "function" ? o.onApply : null;
    var firstDelay = o.firstDelay == null ? SYNC_VERIFY_FIRST_DELAY : o.firstDelay;
    var interval = o.interval == null ? SYNC_VERIFY_INTERVAL : o.interval;
    var timeout = o.timeout == null ? SYNC_VERIFY_TIMEOUT : o.timeout;
    var slowInterval = o.slowInterval == null ? SYNC_VERIFY_SLOW_INTERVAL : o.slowInterval;

    // 待验证队列：[{ expected, label, startedAt, tries }]
    var queue = [];
    var timer = null;
    var pollSeq = 0; // 世代号：新登记会重启轮询，旧轮询的迟到回调按号作废

    function clearTimer() {
      if (timer) { clearTimeout(timer); timer = null; }
    }

    /**
     * @param {SyncExpectation[]} expected
     * @param {Set<string>} pathSet
     */
    function expectedMet(expected, pathSet) {
      for (var i = 0; i < expected.length; i += 1) {
        var e = expected[i];
        if (!e) return false;
        if (e.type === "create") { if (!pathSet.has(e.path)) return false; }
        else if (e.type === "delete") { if (pathSet.has(e.path)) return false; }
        else if (e.type === "rename") {
          if (!pathSet.has(e.to) || pathSet.has(e.path)) return false;
        } else { return false; } // 未知类型保守视为未满足：保持黄点
      }
      return true;
    }

    function confirmWithRetry(left) {
      if (tracker.confirmSynced()) return;
      if (left <= 0) return; // 极端情况：放弃点绿，保持黄点（比错误报喜安全）
      setTimeout(function () { confirmWithRetry(left - 1); }, 400);
    }

    function loop(seq) {
      if (seq !== pollSeq) return;
      if (!queue.length) return;

      Promise.resolve().then(fetcher).then(function (data) {
        if (seq !== pollSeq) return;
        var folders = (data && data.folders) || [];
        var pathSet = new Set();
        for (var i = 0; i < folders.length; i += 1) {
          var p = folders[i] && folders[i].path != null ? String(folders[i].path) : "";
          if (p) pathSet.add(p);
        }

        var remaining = [];
        var allTimedOut = true;
        for (var j = 0; j < queue.length; j += 1) {
          var item = queue[j];
          if (expectedMet(item.expected, pathSet)) continue; // 证据到手，移出队列
          item.tries += 1;
          if (Date.now() - item.startedAt < timeout) allTimedOut = false;
          remaining.push(item);
        }

        if (!remaining.length) {
          /* 全部证据到手：这一轮读回的数据就是云端 KV 的真实状态，
             应用到界面（所见即所存），再点亮绿点 */
          queue = [];
          if (onApply) { try { onApply(folders); } catch (e) { /* 应用失败不影响状态点 */ } }
          confirmWithRetry(10);
          return;
        }

        queue = remaining;
        var head = queue[0];
        tracker.holdPending({
          label: head.label || "",
          attempts: head.tries,
          lastError: null,
          verifying: true,
          timedOut: allTimedOut,
          at: Date.now(),
        });
        /* 超时后转低频轮询继续等（黄点常亮，绝不放弃确认） */
        var wait = allTimedOut ? slowInterval : interval;
        timer = setTimeout(function () { loop(seq); }, wait);
      }).catch(function () {
        /* 验证读失败不是写失败：不转红，保持黄点静默重试 */
        if (seq !== pollSeq) return;
        var head = queue[0] || {};
        for (var k = 0; k < queue.length; k += 1) queue[k].tries += 1;
        tracker.holdPending({
          label: head.label || "",
          attempts: (queue[0] && queue[0].tries) || 0,
          lastError: null,
          verifying: true,
          timedOut: false,
          at: Date.now(),
        });
        timer = setTimeout(function () { loop(seq); }, interval);
      });
    }

    /**
     * @param {SyncExpectation[]} expected
     * @param {string} [label]
     */
    function queueVerify(expected, label) {
      if (!expected || !expected.length) return;
      queue.push({ expected: expected, label: label || "", startedAt: Date.now(), tries: 0 });
      /* 重启轮询世代：立即以新队列开始第一轮 fresh 验证 */
      pollSeq += 1;
      clearTimer();
      var seq = pollSeq;
      tracker.holdPending({
        label: label || "",
        attempts: 0,
        lastError: null,
        verifying: true,
        timedOut: false,
        at: Date.now(),
      });
      timer = setTimeout(function () { loop(seq); }, firstDelay);
    }

    return { queueVerify: queueVerify };
  }

  /* ------------------------------------------------------------------ *
   * 时间格式化
   *   统一为「本地化的 YYYY-MM-DD HH:mm」，各页展示口径一致
   * ------------------------------------------------------------------ */
  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatTime(input, opts) {
    var options = opts || {};
    if (!input) return options.empty !== undefined ? options.empty : "—";
    var d = input instanceof Date ? input : new Date(input);
    if (isNaN(d.getTime())) return options.empty !== undefined ? options.empty : "—";
    var date = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    if (options.dateOnly) return date;
    return date + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  /* ------------------------------------------------------------------ *
   * 其余小工具
   * ------------------------------------------------------------------ */
  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var ctx = this;
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fn.apply(ctx, args);
      }, wait || 200);
    };
  }

  /* ------------------------------------------------------------------ *
   * 缩略图
   *   服务端不做图片转码（Workers 没有图像库，付费方案也违背本项目的
   *   「零依赖 / 白嫖免费额度」定位），所以缩略图统一由**浏览器**在上传时
   *   用 canvas 生成，再单独 PUT 给后端。见 functions/utils/thumb-store.js。
   *   两个能力都收敛在共享层：跨页唯一实现，避免各页各造一份。
   * ------------------------------------------------------------------ */

  /* webp 编码支持探测（老 Safari 的 canvas 只能编 jpeg）。
     结果缓存，避免每张图都建一次 canvas 反复探测。 */
  var _webpSupport = null;
  function supportsWebp() {
    if (_webpSupport !== null) return _webpSupport;
    try {
      var canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      _webpSupport = canvas.toDataURL("image/webp").indexOf("data:image/webp") === 0;
    } catch (e) {
      _webpSupport = false;
    }
    return _webpSupport;
  }

  /**
   * 由本地 File 生成一张缩略图。
   *
   * 全程「能压就压，压不动就返回 null」——任何一步失败，代价只是这次上传的
   * 图片没有缩略图（列表里回退原图），绝不影响上传主流程。因此本函数
   * **永远不会 reject**。
   *
   * @param {File} file
   * @param {{maxEdge?: number, quality?: number, minBytes?: number}} [opts]
   * @returns {Promise<null | {blob: Blob, type: string, width: number, height: number}>}
   */
  function makeThumbnail(file, opts) {
    var options = opts || {};
    var maxEdge = Math.min(Math.max(Math.round(Number(options.maxEdge) || 400), 64), 2048);
    var quality = Math.min(Math.max(Number(options.quality) || 0.72, 0.1), 1);
    var minBytes = Number(options.minBytes) || 40 * 1024;

    return new Promise(function (resolve) {
      /* 只处理位图：SVG 是矢量，缩放无意义；GIF 缩放会丢动画。 */
      if (!file || !file.type || file.type.indexOf("image/") !== 0) return resolve(null);
      if (/^image\/(svg\+xml|gif)$/i.test(file.type)) return resolve(null);
      /* 本来就不大的图不值得再压：生成物有可能反而更大 */
      if (file.size && file.size < minBytes) return resolve(null);
      if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
        return resolve(null);
      }

      createImageBitmap(file)
        .then(function (bitmap) {
          try {
            var w = bitmap.width;
            var h = bitmap.height;
            var scale = Math.min(1, maxEdge / Math.max(w || 1, h || 1));
            /* 原图本来就在目标尺寸内 → 不生成（否则是"缩略图比原图还大"） */
            if (!w || !h || scale >= 1) {
              if (bitmap.close) bitmap.close();
              return resolve(null);
            }
            var tw = Math.max(1, Math.round(w * scale));
            var th = Math.max(1, Math.round(h * scale));

            var canvas = document.createElement("canvas");
            canvas.width = tw;
            canvas.height = th;
            var ctx = canvas.getContext("2d");
            if (!ctx) {
              if (bitmap.close) bitmap.close();
              return resolve(null);
            }
            ctx.drawImage(bitmap, 0, 0, tw, th);
            if (bitmap.close) bitmap.close();

            if (typeof canvas.toBlob !== "function") return resolve(null);
            var mime = supportsWebp() ? "image/webp" : "image/jpeg";
            canvas.toBlob(function (blob) {
              if (!blob) return resolve(null);
              /* 压完反而更大：那还不如就用原图 */
              if (file.size && blob.size >= file.size) return resolve(null);
              resolve({ blob: blob, type: mime, width: tw, height: th });
            }, mime, quality);
          } catch (e) {
            resolve(null);
          }
        })
        .catch(function () { resolve(null); });
    });
  }

  /**
   * 把原文件直链换成缩略图地址：`/file/<key>…` → `/thumb/<key>…`
   *
   * 缩略图端点在「没有缩略图 / 文件受分享保护」时会 302 回原文件，
   * 因此调用方**不需要**再写 @error 兜底 —— 直接换 src 即可。
   * 非本站的 /file/ 链接、以及已经是 /thumb/ 的地址，原样返回。
   *
   * @param {string} src
   * @returns {string}
   */
  function thumbUrl(src) {
    var value = String(src == null ? "" : src);
    if (!value) return value;
    if (value.indexOf("/thumb/") !== -1) return value;   /* 已是缩略图地址 */
    if (value.indexOf("/file/") === -1) return value;    /* 外部链接，不动 */
    return value.replace(/\/file\//, "/thumb/");
  }

  /* ------------------------------------------------------------------ *
   * 液态玻璃增强层（glassfx）
   *   加载 vendored @ /assets/vendor/glassfx/index.js —— 它挂一次共享 SVG 折射滤镜
   *   (#glassfx-refract)、并启动一个委托的指针监听，为每个 .glass 元素写入
   *   --glass-mx/--glass-my（光标跟随 bloom）。
   *   纯增强：加载失败 / 不支持时静默跳过，页面照旧（frosted 兜底）。
   *   CSS 已在 design-system.css 顶部 @import，无需此处再引。
   *   @returns {Promise<boolean>} 是否成功加载
   * ------------------------------------------------------------------ */
  /* 加载门控：几种情况下干脆不加载 glassfx 的 JS 那一半。
     实测：glassfx 的指针 bloom 与 .glass 的 backdrop-filter 叠加后，即使页面
     静止也在持续消耗合成资源（60 FPS -> 37 FPS）；而只阻断 JS、或只阻断 CSS，
     都能回到满帧 —— 说明是两者叠加才产生的常驻成本，减掉一半就够。
     撤掉 JS 侧的取舍是：bloom 跟随光标的效果消失，静态的模糊/描边/高光仍在。 */
  function glassShouldLoad() {
    if (typeof window === "undefined") return false;
    /* 已是低性能档：整体都已降级，加载无意义 */
    if (document.documentElement.getAttribute("data-perf") === "low") return false;
    /* 用户显式开启过灵动引擎：尊重选择，照常加载 */
    try {
      if (localStorage.getItem("liveEngine") === "1") return true;
    } catch (e) { /* noop */ }
    var mq = window.matchMedia;
    if (mq) {
      /* 小屏（断点与项目响应式一致）：移动端没有指针，bloom 无从谈起，
         而 GPU 恰恰更弱 —— 正是最该省掉这层的地方 */
      if (mq("(max-width: 680px)").matches) return false;
      /* 用户明确要求减少动效 */
      if (mq("(prefers-reduced-motion: reduce)").matches) return false;
    }
    return true;
  }

  /** @typedef {{ _p?: Promise<boolean> }} GlassInitCache */

  function glassInit() {
    if (typeof document === "undefined") return Promise.resolve(false);
    if ((/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p) return (/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p; // 幂等：多页调用只加载一次
    if (!glassShouldLoad()) {
      (/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p = Promise.resolve(false);
      return (/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p;
    }

    (/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p = import("/assets/vendor/glassfx/index.js")
      .then(function () { return true; })
      .catch(function () { return false; }); // 增强失败不影响主流程
    return (/** @type {typeof glassInit & GlassInitCache} */ (glassInit))._p;
  }

  /* ------------------------------------------------------------------ *
   * 滚动揭示（reveal on scroll）
   *   零依赖的 IntersectionObserver 微模块：给 [data-reveal] 元素在进入视口时
   *   加 .is-revealed，配合 CSS 只做 transform + opacity 过渡（Apple 风）。
   *   尊重 prefers-reduced-motion —— 命中时直接全量揭示，不做动画。
   *   @returns {() => void} 停止函数
   * ------------------------------------------------------------------ */
  function revealOnScroll(root) {
    var scope = root || document;
    var els = [].slice.call(scope.querySelectorAll("[data-reveal]"));
    if (!els.length) return function () {};

    var reduce = typeof window !== "undefined" && window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (reduce || !("IntersectionObserver" in window)) {
      els.forEach(function (el) { el.classList.add("is-revealed"); });
      return function () {};
    }

    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-revealed");
          io.unobserve(entry.target);
        }
      });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });

    els.forEach(function (el) { io.observe(el); });
    return function () { io.disconnect(); };
  }

  /* 下载调度、内置浏览器拦截与分片续传引擎已拆分到 assets/js/download-engine.js
     （window.KVaultDownloadEngine），加载后自动镜像到 window.KVault。 */

  /* ------------------------------------------------------------------ *
   * 统一液态玻璃导航栏（promo 同款）：
   *   1. 滚动吸顶变为液态玻璃胶囊（带迟滞阈值防抖动）
   *   2. 胶囊内滑动指示器（跟随悬停 / 聚焦 / 当前页）
   *   3. 移动端汉堡按钮展开 / 收起（点击外部、Esc、点链接自动收起）
   * ------------------------------------------------------------------ */
  // 用 WeakSet（而非 data-* DOM 属性）记录已绑定顶栏，避免 Vue 挂载前编译模板时把
  // data-kv-nav-bound 复制进新节点导致事件监听器丢失且不再重新绑定。
  var boundNavHeaders = typeof WeakSet !== "undefined" ? new WeakSet() : null;
  function isNavHeaderBound(headerEl) {
    if (!headerEl) return true;
    return boundNavHeaders ? boundNavHeaders.has(headerEl) : !!headerEl.__kvNavBound;
  }
  function markNavHeaderBound(headerEl) {
    if (!headerEl) return;
    if (boundNavHeaders) boundNavHeaders.add(headerEl);
    else headerEl.__kvNavBound = true;
  }
  function hasUnboundNavbar(root) {
    var scope = root && root.querySelectorAll ? root : document;
    var headers = scope.querySelectorAll("[data-kv-header]");
    for (var i = 0; i < headers.length; i++) {
      if (!isNavHeaderBound(headers[i])) return true;
    }
    return false;
  }

  function initNavbar(root) {
    var scope = root && root.querySelectorAll ? root : document;
    var headers = scope.querySelectorAll("[data-kv-header]");
    for (var i = 0; i < headers.length; i++) {
      bindSingleNavbar(headers[i]);
    }
  }

  function bindSingleNavbar(headerEl) {
    if (!headerEl || isNavHeaderBound(headerEl)) return;
    markNavHeaderBound(headerEl);

    var wrapEl = headerEl.closest(".kv-header-wrap");
    var isStatic = !!(wrapEl && wrapEl.classList.contains("kv-header-wrap--static"));
    if (!isStatic) {
      var lastScrolled = false;
      function syncHeaderGlass() {
        if (!headerEl.isConnected) {
          window.removeEventListener("scroll", syncHeaderGlass);
          return;
        }
        var y = window.scrollY || window.pageYOffset || 0;
        var scrolled = lastScrolled ? y > 8 : y > 18;
        if (scrolled === lastScrolled) return;
        lastScrolled = scrolled;
        headerEl.classList.toggle("is-scrolled", scrolled);
      }
      window.addEventListener("scroll", syncHeaderGlass, { passive: true });
      syncHeaderGlass();
    }

    var nav = headerEl.querySelector(".kv-nav");
    if (nav) {
      var links = Array.prototype.slice.call(nav.querySelectorAll("a"));
      var quietIntro = nav.hasAttribute("data-kv-nav-no-intro") ||
        headerEl.ownerDocument.documentElement.hasAttribute("data-product-corners");
      var hoveredLink = null;
      var focusedLink = null;

      function getCurrentLink() {
        for (var j = 0; j < links.length; j++) {
          var ac = links[j].getAttribute("aria-current");
          if (ac && ac !== "false") return links[j];
        }
        return null;
      }

      function positionPill(interacting) {
        // Product navigation starts at the selected link even if the first measurement is late.
        // Layout-only updates on that page must not look like a navigation gesture.
        if (quietIntro) nav.classList.toggle("is-pill-interacting", interacting === true);
        var current = getCurrentLink();
        var target = hoveredLink || focusedLink || current;
        nav.style.setProperty("--pill-opacity", target ? "1" : "0");
        if (!target) return;
        var navBounds = nav.getBoundingClientRect();
        var targetBounds = target.getBoundingClientRect();
        if (!targetBounds.width) return;
        nav.style.setProperty("--pill-x", (targetBounds.left - navBounds.left - nav.clientLeft) + "px");
        nav.style.setProperty("--pill-width", targetBounds.width + "px");
      }

      links.forEach(function (link) {
        link.addEventListener("pointerenter", function (event) {
          if (event.pointerType === "touch") return;
          hoveredLink = link;
          positionPill(true);
        });
        link.addEventListener("focus", function () {
          focusedLink = link;
          positionPill(true);
        });
        link.addEventListener("blur", function () {
          focusedLink = null;
          positionPill(true);
        });
      });
      nav.addEventListener("pointerleave", function () {
        hoveredLink = null;
        positionPill(true);
      });
      if ("ResizeObserver" in window) {
        new ResizeObserver(positionPill).observe(nav);
      } else {
        /** @type {EventTarget} */ (window).addEventListener("resize", positionPill);
      }
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(positionPill).catch(function () {});
      }
      positionPill();
    }

    var wrap = headerEl.closest(".kv-header-wrap");
    var toggle = headerEl.querySelector("[data-kv-nav-toggle]");
    if (wrap && toggle) {
      function setOpen(open) {
        wrap.classList.toggle("is-nav-open", open);
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        toggle.setAttribute("aria-label", open ? "收起导航菜单" : "展开导航菜单");
      }
      toggle.addEventListener("click", function (e) {
        e.stopPropagation();
        setOpen(!wrap.classList.contains("is-nav-open"));
      });
      function onDocClick(e) {
        if (!wrap.isConnected) {
          document.removeEventListener("click", onDocClick);
          return;
        }
        if (!wrap.classList.contains("is-nav-open")) return;
        if (!wrap.contains(e.target)) setOpen(false);
      }
      function onDocKeydown(e) {
        if (!wrap.isConnected) {
          document.removeEventListener("keydown", onDocKeydown);
          return;
        }
        if (e.key === "Escape" && wrap.classList.contains("is-nav-open")) {
          setOpen(false);
          if (nav && nav.contains(document.activeElement)) toggle.focus();
        }
      }
      document.addEventListener("click", onDocClick);
      document.addEventListener("keydown", onDocKeydown);
      if (nav) {
        nav.addEventListener("click", function (e) {
          if (e.target && e.target.closest("a")) setOpen(false);
        });
      }
    }
  }

  /** Read the same slot geometry used by the shared bottom dock indicator.
   * @param {HTMLElement|null|undefined} dock
   */
  function measureBottomDock(dock) {
    if (!dock) return null;
    const r = dock.getBoundingClientRect();
    const cs = getComputedStyle(dock);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.borderLeftWidth) || 0);
    const padEnd = (parseFloat(cs.paddingRight) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const gap = parseFloat(cs.columnGap) || 0;
    const inner = r.width - pad - padEnd;
    const count = dock.querySelectorAll('[data-dock-slot]').length || 1;
    const slotW = (inner - gap * (count - 1)) / count;
    return { r, pad, gap, slotW, inner, step: slotW + gap, count };
  }

  /**
   * 在 Vue 更新稳定键列表前记录位置。只移动仍在原列表中的可见节点，
   * 不保留离场内容。调用方只监听顺序或成员变化，进度和轮询不触发布局读取。
   * @param {HTMLElement|null} list
   * @param {(apply: () => void) => void} afterRender Vue nextTick
   * @param {boolean} [revealNew] 新加入的本次传输可轻入
   * @returns {void}
   */
  function animateListUpdate(list, afterRender, revealNew = false) {
    const enabled = () => list?.isConnected && !list.closest('[data-perf=low],[data-native-covered],[data-nv-enter],[data-nv-panel-enter]') &&
      window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
    if (!list || !enabled()) return;
    const before = new Map();
    const origin = list.getBoundingClientRect();
    for (const row of list.children) before.set(row, row.getBoundingClientRect());
    afterRender(() => {
      if (!enabled() || !list.childElementCount) return;
      // Interrupt a previous sort at its current visual position. Batch all
      // reads before writing the inverse offsets and commit them together.
      list.classList.add('kv-reordering');
      const bounds = list.getBoundingClientRect();
      const offsets = new Map();
      for (const row of list.children) {
        const box = row.getBoundingClientRect(), old = before.get(row);
        if (!box.height || box.bottom <= Math.max(bounds.top, 0) || box.top >= Math.min(bounds.bottom, innerHeight)) continue;
        if (!old) {
          if (revealNew) offsets.set(row, null);
        } else if (old.height && old.bottom > Math.max(origin.top, 0) && old.top < Math.min(origin.bottom, innerHeight)) {
          const x = old.left - box.left, y = old.top - box.top;
          if (x || y) offsets.set(row, x + 'px ' + y + 'px');
        }
      }
      for (const [row, offset] of offsets) {
        if (offset) row.style.setProperty('--kv-row-offset', offset);
        else row.classList.add('kv-list-new');
      }
      if (offsets.size) void list.offsetWidth;
      list.classList.remove('kv-reordering');
      for (const [row, offset] of offsets) {
        if (offset) row.style.removeProperty('--kv-row-offset');
        else row.classList.remove('kv-list-new');
      }
    });
  }

  /** Move focus without selecting a tab; buttons still activate on Enter/Space.
   * @param {KeyboardEvent} event
   * @returns {void}
   */
  function focusBottomDock(event) {
    if (!(event.currentTarget instanceof HTMLElement) || !(event.target instanceof HTMLElement) ||
        !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const slots = Array.from(/** @type {NodeListOf<HTMLElement>} */ (
      event.currentTarget.querySelectorAll('[data-dock-slot]')));
    const index = slots.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? slots.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + slots.length) % slots.length;
    slots[next].focus();
  }

  /**
   * Other page scripts can extend KVault after it is installed. Here only the
   * download-engine attachment hook needs to be known to the shared core.
   * @typedef {Window & {
   *   KVault?: Record<string, unknown>,
   *   KVaultDownloadEngine?: { attachToKVault?: (core: Record<string, unknown>) => void }
   * }} KVaultWindow
   */

  (/** @type {KVaultWindow} */ (window)).KVault = {
    version: "1.4.0",
    formatBytes: formatBytes,
    formatSize: formatBytes, // 别名：多数页面用这个名字
    formatTime: formatTime,
    fileIconFamily: fileIconFamily,
    fileIconClass: fileIconClass,
    toastIcon: toastIcon,
    toastDuration: toastDuration,
    toastDelay: toastDelay,
    pushToast: pushToast,
    showToast: showToast,
    clearToasts: clearToasts,
    copy: copy,
    copyText: copy, // 别名
    fetchJSON: fetchJSON,
    errorMessage: errorMessage,
    escapeHtml: escapeHtml,
    debounce: debounce,
    // 缩略图：浏览器端生成 + 直链→缩略图地址（服务端见 functions/thumb/）
    makeThumbnail: makeThumbnail,
    thumbUrl: thumbUrl,
    glassInit: glassInit,
    revealOnScroll: revealOnScroll,
    createSyncTracker: createSyncTracker,
    createSyncVerifier: createSyncVerifier,
    initNavbar: initNavbar,
    measureBottomDock: measureBottomDock,
    focusBottomDock: focusBottomDock,
    animateListUpdate: animateListUpdate,
  };

  // 若 download-engine.js 先于 app-core.js 加载，立刻把下载引擎 API 挂到 window.KVault；
  // 正常顺序下 download-engine.js 会在加载时自动执行 attachToKVault(window.KVault)。
  if ((/** @type {KVaultWindow} */ (window)).KVaultDownloadEngine && typeof (/** @type {KVaultWindow} */ (window)).KVaultDownloadEngine.attachToKVault === "function") {
    (/** @type {KVaultWindow} */ (window)).KVaultDownloadEngine.attachToKVault((/** @type {KVaultWindow} */ (window)).KVault);
  }

  /* 自动初始化：纯增强、可失败。
     - glassfx：DOM 就绪后加载一次（注入折射滤镜 + 启动指针 bloom 追踪）
     - revealOnScroll：自动接管带 [data-reveal] 的元素
     任一步失败都静默跳过，不阻塞页面既有逻辑。 */
  if (typeof document !== "undefined") {
    var bootGlass = function () {
      initToastStack();
      try { glassInit(); } catch (e) { /* noop */ }
      try { revealOnScroll(document); } catch (e) { /* noop */ }
      try { initNavbar(document); } catch (e) { /* noop */ }
      setTimeout(function () { try { initNavbar(document); } catch (e) { /* noop */ } }, 250);
      if (typeof MutationObserver !== "undefined" && document.body) {
        var navObs = new MutationObserver(function () {
          if (hasUnboundNavbar(document)) {
            try { initNavbar(document); } catch (e) { /* noop */ }
          }
        });
        navObs.observe(document.body, { childList: true, subtree: true });
      }
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootGlass, { once: true });
    } else {
      bootGlass();
    }
  }
})();
