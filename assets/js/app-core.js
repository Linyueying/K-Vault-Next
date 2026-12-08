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
(function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * 文件大小格式化
   *   基准：admin.html 的 Intl 版本（带本地化千分位与小数分隔）
   *   opts.zero 用于保留 share.html 「0 时显示『未知大小』」的业务语义
   * ------------------------------------------------------------------ */
  var SIZE_FMT = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
  var SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];

  function formatBytes(bytes, opts) {
    var options = opts || {};
    var n = Number(bytes) || 0;
    if (n <= 0) return options.zero !== undefined ? options.zero : "0 B";
    var k = 1024;
    var i = Math.min(SIZE_UNITS.length - 1, Math.floor(Math.log(n) / Math.log(k)));
    return SIZE_FMT.format(n / Math.pow(k, i)) + " " + SIZE_UNITS[i];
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
    var text = options.text == null ? "" : String(options.text);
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

  function initToastStack() {
    if (!toastStack) {
      toastStack = document.createElement("div");
      toastStack.className = "toast-stack";
      toastStack.setAttribute("aria-live", "polite");
      toastStack.setAttribute("aria-relevant", "additions");
      document.body.appendChild(toastStack);
    }
  }

  function showToast(message, type, opts) {
    initToastStack();
    var options = opts || {};
    var tone = ["success", "error", "warn", "undo"].indexOf(type) === -1 ? "info" : type;
    var text = String(message == null ? "" : message);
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
    label.textContent = text;
    capsule.append(icon, label);

    var timer;
    function remove() {
      clearTimeout(timer);
      row.remove();
      toastRemovers.delete(remove);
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
      button.addEventListener("click", function () {
        if (row.classList.contains("is-leaving")) return;
        dismiss();
        options.action();
      });
      capsule.appendChild(button);
    }

    inner.appendChild(capsule);
    row.appendChild(inner);
    toastStack.appendChild(row);
    toastRemovers.add(remove);
    timer = setTimeout(dismiss, options.duration || toastDuration(text));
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
  function fetchJSON(url, options) {
    var opts = options || {};
    var init = {
      method: opts.method || "GET",
      credentials: "include",
      headers: Object.assign({}, opts.headers || {}),
    };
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
        var err401 = new Error("未登录或会话已过期");
        err401.status = 401;
        throw err401;
      }
      var ct = res.headers.get("content-type") || "";
      var parse = ct.indexOf("application/json") > -1 ? res.json() : res.text();
      return parse.then(function (data) {
        if (!res.ok) {
          var msg = errorMessage(data, "请求失败（" + res.status + "）");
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
   * 创建一个同步状态追踪器。
   *
   * @param {Object} opts
   *   - maxRetries {number}   失败后的额外重试次数，默认 2（即最多尝试 3 次）
   *   - backoff    {number[]} 每次重试前的等待毫秒数，默认 [600, 1500]
   *   - holdMs     {number}   成功后绿点停留时长，默认 2200
   *   - onChange   {Function} (state, detail) => void，状态变化时回调
   * @returns {Object} tracker
   *   - track(fn, meta)  {Function} 包住一个异步动作，返回其 Promise
   *   - state            {string} 当前态：idle | syncing | synced | failed
   *   - detail           {Object} 最近一次的结果细节（含 attempts / lastError）
   *   - subscribe(fn)    {Function} 注册回调，返回取消函数
   *   - reset()          {Function} 手动回到 idle（清掉红点）
   */
  function createSyncTracker(opts) {
    var o = opts || {};
    var maxRetries = o.maxRetries == null ? 2 : o.maxRetries;
    var backoff = o.backoff || SYNC_RETRY_BACKOFF;
    var holdMs = o.holdMs == null ? SYNC_SETTLED_HOLD : o.holdMs;

    var listeners = [];
    // 并发计数：>0 视为「同步中」。用计数而非布尔，避免并发互相覆盖。
    var pending = 0;
    var state = "idle";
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
     * @param {Function} fn    () => Promise，真正的网络动作
     * @param {Object}   meta  可选，{ label: '目录列表', settle: 'evidence' }
     *   - settle:'evidence'：请求成功只代表「云端已接受」，绿点改由验证管理器
     *     在拿到确切 KV 同步证据后点亮（confirmSynced）。KV 最终一致窗口内
     *     黄点会一直亮着 —— 刻意语义：绿点 = 亲眼确认到变更，不是 = 请求成功。
     * @returns {Promise}      与 fn 同解；失败时抛出最后一次的错误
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
   * 创建验证管理器。
   *
   * @param {Object} opts
   *   - tracker   {Object}  createSyncTracker() 实例（状态点状态机）
   *   - fetcher   {Function} () => Promise<{ folders: [...] }>，fresh 读回云端目录
   *   - onApply   {Function} (folders) => void，证据数据应用到界面（可选）
   *   - firstDelay/interval/timeout/slowInterval {number} 时序参数（默认见上方常量）
   * @returns {Object}
   *   - queueVerify(expected, label)  登记一组待验证的预期变更并启动验证
   *       expected: [{ type:'create', path } | { type:'delete', path }
   *                  | { type:'rename', path:旧, to:新 }]
   */
  function createSyncVerifier(opts) {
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

  function glassInit() {
    if (typeof document === "undefined") return Promise.resolve(false);
    if (glassInit._p) return glassInit._p; // 幂等：多页调用只加载一次
    if (!glassShouldLoad()) {
      glassInit._p = Promise.resolve(false);
      return glassInit._p;
    }

    glassInit._p = import("/assets/vendor/glassfx/index.js")
      .then(function () { return true; })
      .catch(function () { return false; }); // 增强失败不影响主流程
    return glassInit._p;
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

  /* ------------------------------------------------------------------ *
   * 内置浏览器（微信 / QQ 等）下载拦截
   *
   * 背景：微信、QQ 的内置 WebView 屏蔽了「附件下载」——
   *   Content-Disposition: attachment 不生效、<a download> 被忽略，
   *   iOS 上还无法把文件写进「文件」App。用户在这些环境点下载，
   *   表现就是「点了没反应」，常被误判成后端坏了。
   *
   * 做法：检测 UA → 命中则拦下这次下载 → 尽力唤起系统浏览器 → 弹引导层兜底。
   *
   * 「自动跳转」的现实约束（写在这里，免得日后被当成 bug 改坏）：
   *   - 微信 Android：通用 VIEW intent 有一定成功率，值得一试。
   *   - QQ（Android）：X5 内核自 v8.4 起启用 Strict URL Scheme Whitelist，
   *     只放行腾讯系协议；intent:// 等非白名单 scheme 会被
   *     shouldOverrideUrlLoading() 静默丢弃，连 onReceivedError 都不回调
   *     —— 实测无法唤起任何外部浏览器。这里不再做无谓尝试，直接引导。
   *   - iOS：微信/QQ 的 WKWebView 不暴露任何跳转 Safari 的接口，
   *     window.open 会被就地拦下。同理只能引导。
   * 结论：QQ / iOS 上「自动跳转」是平台限制，不是实现缺陷。这两类环境
   * 的唯一出路是把手动路径做短 —— 自动复制链接 + 精确指向右上角菜单项。
   * ------------------------------------------------------------------ */

  var INAPP_LIST = [
    { key: "wechat", name: "微信", re: /micromessenger/i },
    { key: "qq", name: "QQ", re: /(^|\s)qq\/\d/i },
    { key: "qq", name: "QQ", re: /v1_(and|iph)_sq/i },
    { key: "weibo", name: "微博", re: /weibo/i },
    { key: "alipay", name: "支付宝", re: /alipayclient/i },
    { key: "dingtalk", name: "钉钉", re: /dingtalk/i },
    { key: "douyin", name: "抖音", re: /aweme/i }
  ];

  /** 命中则返回 { key, name }，否则 null */
  function detectInAppBrowser() {
    if (typeof navigator === "undefined") return null;
    var ua = navigator.userAgent || "";
    for (var i = 0; i < INAPP_LIST.length; i++) {
      if (INAPP_LIST[i].re.test(ua)) {
        return { key: INAPP_LIST[i].key, name: INAPP_LIST[i].name };
      }
    }
    return null;
  }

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

  /**
   * 尽力唤起系统浏览器。返回实际采用的手段：intent / open / none。
   * iOS 上这一步基本无效（平台限制），调用方必须同时给出引导层。
   */
  /**
   * Android 的 intent:// 唤起串。抽成纯函数是为了可测——
   * 直接跑 openInDefaultBrowser 会真的把页面导航走，没法在测试里断言。
   */
  function buildBrowserIntentUrl(url) {
    var pu;
    try { pu = new URL(url, window.location.href); } catch (e) { return ""; }
    if (pu.protocol !== "http:" && pu.protocol !== "https:") return "";
    /* 不带 package=com.android.chrome：写死 Chrome 包名时，若用户没装 Chrome、
       或 QQ 的 X5 内核拒绝解析该包名，整个 intent 会静默失效——这正是「QQ 内
       点下载浏览器起不来」的主因。改成通用 VIEW+BROWSABLE intent，交给系统
       自行选择默认浏览器或弹出选择器，兼容性最好。 */
    return "intent://" + pu.host + pu.pathname + pu.search +
      "#Intent;scheme=" + pu.protocol.replace(":", "") +
      ";action=android.intent.action.VIEW" +
      ";category=android.intent.category.BROWSABLE" +
      ";S.browser_fallback_url=" + encodeURIComponent(pu.href) +
      ";end";
  }

  /* 用隐藏 iframe 派发 intent。QQ 的 X5 内核常在「捕获阶段」把
     window.location.href = intent 直接吞掉（表现为点了没反应），
     而通过一个真实挂载到 DOM 的 iframe 去导航，X5 才会真正交给系统解析。 */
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
        /* 优先隐藏 iframe（绕过 X5 对 location 的吞掉）；失败再退回 location。 */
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
      var btn = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
      if (!btn) return;
      var act = btn.getAttribute("data-act");
      var url = el.getAttribute("data-open") || "";
      if (act === "close") {
        el.hidden = true;
        el.classList.remove("is-open");
      } else if (act === "copy") {
        copy(url).then(function (ok) {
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

  /* 各容器「怎么手动出去」的文案。菜单项名字不一样，写错用户会翻半天：
     QQ 叫「用浏览器打开」，微信叫「在浏览器打开」，iOS 则是「在 Safari 中打开」。 */
  function guideTipHtml(env) {
    var dots = "<b>&middot;&middot;&middot;</b>";
    if (isIOSDevice()) {
      return "请点击右上角 " + dots + " → 选择「在 Safari 中打开」";
    }
    if (env && env.key === "qq") {
      /* QQ 内无法自动跳转（X5 scheme 白名单），把话说清楚，别让用户干等 */
      return "QQ 不支持自动跳转，请点右上角 " + dots + " →「用浏览器打开」";
    }
    return "请点击右上角 " + dots + " → 选择「在浏览器中打开」";
  }

  /** 弹出引导层。url 是「应该在系统浏览器里打开的那个地址」 */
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

    /* 主动把链接塞进剪贴板：用户切到浏览器后直接粘贴即可，省掉
       「长按选中 → 复制」这一步（在 QQ/微信里这一步相当折磨人）。
       必须在点击的同一个手势内调用，否则 iOS 会拒绝写剪贴板。 */
    var btn = el.querySelector("[data-act='copy']");
    if (url && btn) {
      try {
        copy(url).then(function (ok) {
          if (ok && !el.hidden) btn.textContent = "已复制，去粘贴";
        });
      } catch (e) { /* 复制失败无所谓，手动按钮还在 */ }
    }
  }

  /**
   * 下载守卫：处于内置浏览器时拦下下载并引导；否则放行。
   * 返回 true 表示已被拦截（调用方应当 return，不要再走原生下载）。
   */
  function guardDownload(url, fileName) {
    var env = detectInAppBrowser();
    if (!env) return false;
    try {
      /* QQ（Android）的 X5 白名单策略下唤端必失败且静默无反馈，
         再去撞一次只会让用户盯着屏幕等一个永远不会来的跳转。 */
      if (!(env.key === "qq" && isAndroidDevice())) {
        openInDefaultBrowser(url);
      }
      showInAppGuide(url, env);
    } catch (e) { /* 引导失败也不能让下载静默消失：至少别把页面搞崩 */ }
    return true;
  }

  /** 这个 <a> 是不是一次「下载」而不是普通跳转 */
  function isDownloadLink(a, href) {
    if (!href) return false;
    /* blob/data 是本地数据，不受内置浏览器下载限制影响，放行 */
    if (/^(blob:|data:|javascript:|mailto:|tel:|about:|#)/i.test(href)) return false;
    if (a && a.hasAttribute && a.hasAttribute("download")) return true;
    if (/[?&]dl=1(&|$)/i.test(href)) return true;
    if (/\/api\/[a-z0-9_\-\/]*download/i.test(href)) return true;
    return false;
  }

  // Adopt legacy download anchors too. Browser-owned context menus are not
  // click events. Anchors emitted by the scheduler already passed this gate.
  function installDownloadGuard() {
    if (typeof document === "undefined") return;
    document.addEventListener("click", function (event) {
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

  /* ============================================================================
   * 高速并发断点续传下载引擎（KVault.downloadResumable）
   * ============================================================================
   * HEAD 确认版本、大小及 Telegram 边界。普通文件无强 ETag 时使用单响应。
   * 分段调度同时限制网络并发、保留字节和 Blob 乱序窗口；磁盘按位置写入。
   * 暂停保留已完成的数据，版本变化最多重建一次。只有校验成功才提交文件。
   */
  var DL_MAX_CONCURRENCY = 6;
  var DL_DEFAULT_MAX_BLOB_BYTES = 256 * 1024 * 1024;
  var TELEGRAM_WRITE_BYTES = 1024 * 1024;
  var DL_MIN_SEGMENT_BYTES = 4 * 1024 * 1024;

  function isChunkedTelegramDownload(file, url) {
    if (!file || typeof file !== "object") return false;
    var meta = (file.metadata && typeof file.metadata === "object") ? file.metadata : {};
    /* 后端类型可能出现在条目顶层（列表 / share-info）或 metadata 里（本地历史）。
       键名会骗人：从 Telegram 迁移到 R2 的对象仍以 telegram: 开头，所以只要
       storage 明确且不是 Telegram，就必须直接否定，不能再看 URL 前缀。 */
    var storages = [file.storageType, file.storageMode, file.storage, file.targetMode,
      meta.storageType, meta.storageMode, meta.storage, meta.targetMode]
      .filter(function (value) { return Boolean(value); })
      .map(function (value) { return String(value).toLowerCase(); });
    /* 任意一处明确写着非 Telegram 后端，就以它为准（历史条目可能保留旧的
       storageMode=telegram，而文件其实已经迁移到 R2）。 */
    if (storages.some(function (value) { return value !== "telegram" && value !== "telegram-chunked"; })) return false;
    var storage = storages[0] || "";

    /* 元数据写明的结论次之：telegramChunked 是上传/迁移时落库的事实 */
    var chunked = file.telegramChunked !== undefined ? file.telegramChunked : meta.telegramChunked;
    if (chunked === true) return true;
    if (chunked === false) return false;

    var size = Number(file.size || file.fileSize || meta.fileSize || meta.size) || 0;
    return size > 20 * 1024 * 1024 && (storage === "telegram" || /\/file\/telegram(?::|%3a)/i.test(String(url || "")));
  }

  async function prepareResumableDownload(url, fileName, size, source, options) {
    var target = new URL(url, window.location.href);
    if (source) target.searchParams.set("downloadSource", source);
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
    return { url: target.href, writable: writable };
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
      kind: "failed", type: "error",
      message: error?.message || (preparing ? "无法准备文件下载" : "分片下载失败，请稍后重试"),
    };
  }

  // Only the downloader's successful HEAD probe may authorize native fallback.
  // Ordinary accelerated downloads also use this engine; keep their fallbacks.
  function canFallbackToNativeDownload(result, requireTelegramChunks) {
    return Boolean(result?.fallbackNative && result.storageHint !== "telegram-chunked" &&
      (result.reason === "storage-moved" || (!requireTelegramChunks &&
        (result.reason === "exceeds-blob-budget" || result.reason === "stream-unavailable"))));
  }

  /* One public web download entry. Call directly from the user action, not
   * after awaiting a probe. Only page presentation is delegated to adapters.
   * HTTP clients, native media players and browser menus are not click actions.
   */
  var scheduledDownloads = new Set();
  var nativeDownloadHandoffs = new Map();
  var downloadBatchActive = false;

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
    if (guide.pathname === "/api/manage/collect" && safe.searchParams.has("download")) guide.pathname = "/admin/shares";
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

  function downloadStrategy(input, url) {
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/file/")) return "native";
    if (input.telegram || isChunkedTelegramDownload(input.file, url.href)) return "telegram";
    if (input.accelerated) return "probe";
    var file = input.file || {};
    var meta = file.metadata || {};
    var hint = String(meta.storageType || meta.storage || file.storageType || file.storageMode || file.storage || file.targetMode || "").toLowerCase();
    var explicit = file.telegramChunked ?? meta.telegramChunked;
    // In particular, old upload history, Show and URL-only preview have no
    // reliable classification. Unknown is not the same as ordinary storage.
    if (explicit === false || (hint && hint !== "telegram" && hint !== "telegram-chunked")) return "native";
    return "probe";
  }

  function defaultDownloadNotice(message, type, options) {
    showToast(message, type, options);
  }

  async function scheduleOneDownload(input, batch, remaining = 0) {
    var fileName = input.fileName || "download";
    var notify = input.notify || defaultDownloadNotice;
    var url, preparing = true, writable = null, job = null, key;
    function result(kind, detail) {
      return Object.assign({ kind: kind }, detail);
    }
    function note(message, type, options) {
      if (!input.quiet) {
        try { notify(message, type, options); } catch (ignored) { /* UI must not prevent cleanup */ }
      }
    }
    try {
      if (input.blob != null || typeof input.loadBlob === "function") {
        // Protocol-specific loaders (AirDrop) keep their verified and
        // authenticated receipt handshake. They never use the generic HEAD.
        if (input.loadBlob && input.guideUrl && guardDownload(downloadGuideUrl(input.guideUrl), fileName)) {
          return result("guided");
        }
        preparing = false;
        var local = input.loadBlob ? await input.loadBlob() : { blob: input.blob };
        if (local == null) return result("cancelled");
        if (!(local.blob instanceof Blob)) throw new Error("未取得可保存的文件");
        triggerBlobSave(local.blob, local.fileName || fileName);
        return result("handed-off", { method: "blob", size: local.blob.size });
      }
      url = webDownloadUrl(input.url);
      if (!url) throw new Error("无效的文件下载地址");
      var fileRoute = url.origin === window.location.origin && url.pathname.startsWith("/file/");
      var reviewRoute = url.origin === window.location.origin && url.pathname === "/api/manage/collect" && url.searchParams.has("download");
      var transport = reviewRoute && input.telegram && input.source === "direct" ? "telegram" : downloadStrategy(input, url);
      if (fileRoute || reviewRoute) {
        url.searchParams.delete("preview");
        url.searchParams.delete("dl");
      }
      var guide = downloadGuideUrl(reviewRoute ? "/admin/shares" : input.guideUrl, url.href);
      if (/^https?:$/.test(url.protocol) && guardDownload(guide, fileName)) return result("guided");

      if (transport === "native") {
        if (fileRoute) url.searchParams.set("dl", "1");
        var now = Date.now();
        var previous = nativeDownloadHandoffs.get(url.href);
        if (previous > now) {
          note("下载已开始，请查看浏览器下载栏", "info");
          return result("duplicate");
        }
        handOffDownload(url.href, fileName, reviewRoute);
        nativeDownloadHandoffs.set(url.href, now + 1500);
        var recentUrl = url.href;
        setTimeout(function () { if (nativeDownloadHandoffs.get(recentUrl) <= Date.now()) nativeDownloadHandoffs.delete(recentUrl); }, 1550);
        if (fileRoute && input.onMissing) {
          fetch(url.href, { method: "HEAD", credentials: "include", cache: "no-store" }).then(function (response) {
            if (response.status === 404 || response.status === 410) input.onMissing();
          }).catch(function () {});
        }
        note(reviewRoute ? "已打开下载检查" : "已交给浏览器，请查看下载记录", "info");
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
      var file = input.file || {};
      var size = Number(input.size || file.size || file.fileSize || file.metadata?.fileSize || file.metadata?.size) || 0;
      var pickSize = batch ? 0 : size;
      input.onPrepare?.(size);
      var prepared = await prepareResumableDownload(url.href, fileName, pickSize, input.source, {
        useBrowserStorage: input.useBrowserStorage === true,
      });
      writable = prepared.writable;
      preparing = false;
      job = downloadResumable(prepared.url, {
        fileName: fileName, writable: writable, maxConcurrency: input.maxConcurrency,
        requireTelegramChunks: transport === "telegram", reportSaving: true,
        onProgress: input.onProgress && function (progress) {
          try { input.onProgress(progress); } catch (ignored) { /* presentation only */ }
        }, offerSaveLocation: true,
      });
      if (input.onJob) input.onJob(job);
      else note("正在下载「" + fileName + "」", "info", {
        duration: 12000, actionLabel: "取消", action: job.cancel,
      });
      var answer = await job.promise;
      if (answer?.requiresSaveLocation) {
        var retry = function () {
          return scheduleDownload(Object.assign({}, input, {
            telegram: true, size: answer.totalBytes, useBrowserStorage: false,
          }));
        };
        var canPick = typeof window.showSaveFilePicker === "function";
        var locationText = canPick ? "请选择保存位置后继续下载" : "设备无法暂存此 Telegram 大文件，请使用支持文件写入的浏览器";
        var locationNotice = locationText + (remaining ? "；另有 " + remaining + " 个文件未开始" : "");
        note(locationNotice, canPick ? "info" : "error", canPick ? {
          duration: 12000, actionLabel: "选择保存位置", action: retry,
        } : undefined);
        return result("needs-location", { retry: canPick ? retry : null, message: locationNotice });
      }
      if (answer?.fallbackNative) {
        if (!canFallbackToNativeDownload(answer, transport === "telegram")) {
          throw new Error("当前浏览器无法保存此文件，请换用支持文件写入的浏览器");
        }
        var nativeUrl = new URL(prepared.url, window.location.href);
        nativeUrl.searchParams.set("dl", "1");
        if (guardDownload(guide, fileName)) return result("guided");
        handOffDownload(nativeUrl.href, fileName, reviewRoute);
        var explanation = answer.reason === "storage-moved"
          ? "文件已不在 Telegram，已切换浏览器原生下载"
          : "已切换浏览器原生下载，请查看浏览器下载记录";
        note(explanation, "info");
        return result("handed-off", { method: "native", reason: answer.reason, message: explanation });
      }
      note("下载完成", "success");
      return result("saved", { size: answer.size, details: answer });
    } catch (error) {
      if (job) {
        job.cancel();
        try { await job.promise; } catch (ignored) { /* preserve the initiating error */ }
      } else if (writable?.abort) {
        try { await writable.abort(); } catch (ignored) { /* keep original error */ }
      }
      if ((error?.status === 404 || error?.status === 410) && input.onMissing) input.onMissing();
      var feedback = downloadErrorFeedback(error, preparing);
      var mayRetry = feedback.kind === "save-cancelled" && !input.useBrowserStorage && !batch && canStageTelegramDownload();
      var browserRetry = mayRetry ? function () {
        return scheduleDownload(Object.assign({}, input, { useBrowserStorage: true }));
      } : null;
      var message = remaining && (feedback.kind === "cancelled" || feedback.kind === "save-cancelled")
        ? feedback.message + "；另有 " + remaining + " 个文件未开始" : feedback.message;
      note(message, feedback.type, browserRetry ? {
        duration: 12000, actionLabel: "由浏览器保存", action: browserRetry,
      } : undefined);
      return result(feedback.kind, { feedback: feedback, error: error, browserRetry: browserRetry });
    } finally {
      if (key) {
        scheduledDownloads.delete(key);
        try { input.onSettled?.(); } catch (ignored) { /* presentation only */ }
      }
    }
  }

  async function scheduleDownload(input) {
    if (!Array.isArray(input)) return scheduleOneDownload(input || {}, false);
    var files = input.filter(Boolean);
    if (files.length === 1) return scheduleOneDownload(files[0], false);
    if (downloadBatchActive) return { kind: "duplicate" };
    downloadBatchActive = true;
    var outcomes = [];
    try {
      for (var i = 0; i < files.length; i++) {
        var item = await scheduleOneDownload(files[i], true, files.length - i - 1);
        outcomes.push(item);
        if (item.kind === "needs-location" || item.kind === "cancelled" ||
            item.kind === "save-cancelled" || item.kind === "guided") break;
        if (item.kind === "handed-off" && i < files.length - 1) {
          await new Promise(function (resolve) { setTimeout(resolve, 500); });
        }
      }
      return { kind: "batch", outcomes: outcomes, notStarted: files.length - outcomes.length };
    } finally { downloadBatchActive = false; }
  }

  async function cleanTelegramDownloadSpools() {
    try {
      var root = await navigator.storage.getDirectory();
      var folder = await root.getDirectoryHandle("kvault-telegram-downloads");
      var cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for await (var [name, entry] of folder.entries()) {
        if (entry.kind === "file" && /^\d{13}-[a-f0-9-]{36}$/.test(name) && Number(name.split("-")[0]) < cutoff) {
          await folder.removeEntry(name).catch(function () {});
        }
      }
    } catch (err) { /* Unsupported storage, or no download directory yet. */ }
  }

  async function telegramDownloadWorker() {
    var registration = await navigator.serviceWorker.register("/assets/telegram-download/stream.js");
    var worker = registration.active || registration.installing || registration.waiting;
    if (worker && worker.state !== "activated") {
      await new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { done(new Error("下载组件启动超时")); }, 10000);
        function done(error) {
          clearTimeout(timer);
          worker.removeEventListener("statechange", onState);
          if (error) reject(error);
          else resolve();
        }
        function onState() {
          if (worker.state === "activated") done();
          else if (worker.state === "redundant") done(new Error("下载组件无法启动"));
        }
        worker.addEventListener("statechange", onState);
        onState();
      });
    }
    if (!worker) throw new Error("下载组件不可用");
    return worker;
  }

  function canStageTelegramDownload() {
    try {
      return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function" &&
        Boolean(navigator.serviceWorker);
    } catch (err) { return false; } // Storage access can be denied in a sandboxed iframe.
  }

  async function openTelegramDownloadSpool(totalBytes) {
    if (!canStageTelegramDownload()) return null;
    var storage = navigator.storage;
    var folder;
    var name;
    try {
      if (typeof storage.estimate === "function") {
        var estimate = await storage.estimate().catch(function () { return {}; });
        if (estimate.quota > 0 && estimate.quota - estimate.usage < totalBytes) return null;
      }
      var worker = await telegramDownloadWorker();
      var root = await storage.getDirectory();
      folder = await root.getDirectoryHandle("kvault-telegram-downloads", { create: true });
      name = Date.now() + "-" + crypto.randomUUID();
      var handle = await folder.getFileHandle(name, { create: true });
      var writer = await handle.createWritable();
      return {
        name: name, worker: worker, writer: writer,
        remove: function () { return folder.removeEntry(name).catch(function () {}); },
      };
    } catch (err) {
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

  function resolveDownloadSegmentSize(totalBytes) {
    var MB = 1024 * 1024;
    var size = Number(totalBytes) || 0;
    if (size <= 32 * MB) return 4 * MB;
    if (size <= 256 * MB) return 8 * MB;
    return 16 * MB;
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

  // A Retry-After applies to other downloads to the same origin in this page.
  // Keep deadlines even if the throttled job is cancelled.
  var downloadCooldowns = new Map();

  function downloadError(message, kind) {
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

  function telegramDownloadLayout(meta) {
    var maxSlice = 32 * 1024 * 1024;
    var invalid = "无法确认 Telegram 分片边界，请刷新页面后重试。";
    if (!meta.supportsRange || !meta.length) throw new Error(invalid);
    if (meta.lengths === null) {
      var chunkSize = Number(meta.chunkSize);
      if (!/^\d+$/.test(meta.chunkSize) || chunkSize < 1 || chunkSize > maxSlice) throw new Error(invalid);
      return { lengths: null, chunkSize: chunkSize };
    }
    // An explicit manifest is authoritative, even when a nominal size also exists.
    var total = 0;
    var lengths = meta.lengths.split(",").map(function (value) {
      var size = Number(value);
      if (!/^\d+$/.test(value) || size < 1 || size > maxSlice) throw new Error(invalid);
      total += size;
      return size;
    });
    if (total !== meta.length) throw new Error(invalid);
    return { lengths: lengths, chunkSize: 0 };
  }

  function downloadResumable(url, options) {
    var opts = options || {};
    var maxConcurrency = Math.max(1, Math.min(DL_MAX_CONCURRENCY, Math.floor(Number(opts.maxConcurrency) || DL_MAX_CONCURRENCY)));
    var blobBudget = Number(opts.maxBlobBytes);
    var maxBlobBytes = Number.isFinite(blobBudget) && blobBudget > 0 ? blobBudget : DL_DEFAULT_MAX_BLOB_BYTES;
    var baseHeaders = {};
    if (opts.headers) {
      var entries = typeof Headers === "function" ? new Headers(opts.headers).entries() : Object.entries(opts.headers);
      for (var [key, value] of entries) {
        if (!/^(range|if-range)$/i.test(key)) baseHeaders[key] = value;
      }
    }
    var onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    var writable = opts.writable || null;
    var highestWritten = 0;
    var abortingWriter = null;
    var spool = null;
    var delivery = null;
    var committing = false;
    var settled = false;
    var cancelled = false;
    var paused = false;
    var pauseEpoch = 0;
    var controllers = new Set();
    var wake = null;
    var rateHits = 0;
    var startedAt = Date.now();
    var metrics = { receivedBytes: 0, firstByteMs: null, betweenBodiesMs: 0, writeMs: 0, retries: 0, rateLimits: 0 };
    var origin = new URL(url, window.location.href).origin;
    downloadCooldowns.forEach(function (until, key) {
      if (until <= Date.now()) downloadCooldowns.delete(key);
    });

    var total = 0;
    var loaded = 0;
    var displayed = 0;
    var active = 0;
    var speed = 0;
    var sampleAt = Date.now();
    var sampleBytes = 0;
    var lastReport = 0;
    var lastStatus = "";
    var progressTimer = null;

    function clearProgressTimer() {
      if (progressTimer !== null) clearTimeout(progressTimer);
      progressTimer = null;
    }

    function progress(status, extra, flush) {
      if (!onProgress || cancelled) return;
      if (paused) status = "paused";
      var now = Date.now();
      // Speed counts network traffic; progress counts only bytes still retained by this job.
      // An interrupted range loses its partial buffer. Publish that rollback even inside the throttle window.
      var retained = Math.max(0, total ? Math.min(total, loaded) : loaded);
      var delay = status === "downloading" ? 100 : status === "cooldown" ? 1000 : 0;
      var elapsed = Math.max(0, now - lastReport);
      if (!flush && retained >= displayed && status === lastStatus && elapsed < delay) {
        if (retained > displayed && progressTimer === null) {
          // Render the latest bytes even if no further response chunks arrive before the window ends.
          progressTimer = setTimeout(function () {
            progressTimer = null;
            progress(cooldownUntil() > Date.now() ? "cooldown" : "downloading", null, true);
          }, delay - elapsed);
        }
        return;
      }
      clearProgressTimer();
      lastStatus = status;
      lastReport = now;
      displayed = retained;
      var transferring = status === "downloading";
      onProgress(Object.assign({
        loaded: displayed, total: total || displayed,
        percent: status === "done" ? 100 : total ? Math.min(99, Math.round(100 * displayed / total)) : 0,
        speedBps: transferring ? speed : 0,
        etaSeconds: transferring && total && speed > 0 ? Math.ceil((total - displayed) / speed) : 0,
        cooldownSec: status === "cooldown" ? Math.max(1, Math.ceil((cooldownUntil() - now) / 1000)) : 0,
        activeLanes: paused ? 0 : active, status: status,
      }, extra));
    }

    function received(bytes) {
      if (metrics.firstByteMs === null) metrics.firstByteMs = Date.now() - startedAt;
      metrics.receivedBytes += bytes;
      loaded += bytes;
      sampleBytes += bytes;
      var now = Date.now();
      if (now - sampleAt >= 350) {
        var rate = 1000 * sampleBytes / (now - sampleAt);
        speed = speed ? 0.35 * rate + 0.65 * speed : rate;
        sampleBytes = 0;
        sampleAt = now;
      }
      progress(cooldownUntil() > now ? "cooldown" : "downloading");
    }

    function notify() { if (wake) wake(); }
    // There is one dispatcher (or one serial request loop) waiting at a time.
    function wait(ms) {
      return new Promise(function (resolve) {
        var timer;
        function finish() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = finish;
        if (Number.isFinite(ms)) timer = setTimeout(finish, Math.min(2147483647, Math.max(0, ms)));
      });
    }
    function checkCancelled() {
      if (cancelled) throw new Error("__CANCELLED__");
    }
    function cooldownUntil() { return downloadCooldowns.get(origin) || 0; }
    function offline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
    function blockedFor(now) {
      if (paused) return Infinity;
      if (offline()) return 30000; // Also recheck if a browser missed the online event.
      var remaining = cooldownUntil() - now;
      if (remaining > 0) {
        progress("cooldown");
        return Math.min(1000, remaining);
      }
      return 0;
    }
    function abortRequests() { controllers.forEach(function (ctrl) { ctrl.abort(); }); }
    function abortWriter() {
      if (!abortingWriter && writable && typeof writable.abort === "function") {
        var writer = writable;
        abortingWriter = Promise.resolve().then(function () { return writer.abort(); }).catch(function () {});
      }
      return abortingWriter;
    }

    function checkStatus(res) {
      if (res.headers.get("X-KVault-Download-Error") === "version-changed") {
        throw downloadError("下载期间文件版本已改变", "version");
      }
      if (res.ok) return;
      var error = downloadError("下载失败 (HTTP " + res.status + ")", isTransientDownloadStatus(res.status) ? "retry" : "invalid");
      error.status = res.status;
      error.retryAfterMs = parseDownloadRetryAfter(res.headers.get("Retry-After"));
      if (res.status === 429) {
        metrics.rateLimits++;
        var now = Date.now();
        if (cooldownUntil() <= now) rateHits++;
        var delay = computeDownloadBackoff(rateHits || 1, 1500, 30000, error.retryAfterMs || 3000 * Math.max(1, rateHits));
        downloadCooldowns.set(origin, Math.max(cooldownUntil(), now + delay));
      }
      throw error;
    }

    // The controller owns both headers and body. A watchdog measures inactivity,
    // and excludes time spent waiting for a local disk write.
    async function request(method, headers, timeout, consume) {
      var epoch = pauseEpoch;
      var ctrl = new AbortController();
      controllers.add(ctrl);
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
        checkCancelled();
        if (epoch !== pauseEpoch) throw downloadError("__PAUSED__", "pause");
        if (ctrl.signal.aborted) throw new Error(timedOut ? "下载请求超时" : "下载已中止");
      }
      try {
        check();
        var init = { method: method, credentials: opts.credentials || "include", headers: headers, signal: ctrl.signal };
        if (method === "HEAD") init.cache = "no-store";
        res = await fetch(url, init);
        check();
        clearTimeout(timer);
        timer = null;
        touch(false);
        return await consume(res, touch, check, ctrl.signal);
      } catch (err) {
        ctrl.abort();
        if (res?.body?.cancel && !res.body.locked) res.body.cancel().catch(function () {});
        checkCancelled();
        if (err.kind) throw err;
        if (epoch !== pauseEpoch) throw downloadError("__PAUSED__", "pause");
        if (timedOut) throw new Error("下载请求超时");
        throw err;
      } finally {
        clearTimeout(timer);
        controllers.delete(ctrl);
      }
    }

    async function readBody(res, touch, check, signal, accept, streamingWrite, maxBuffered) {
      if (!res.body?.getReader) {
        // Older fetch implementations expose only arrayBuffer. Admit one framed,
        // unencoded response within the byte reservation.
        var length = downloadLength(res.headers);
        if (length === null || length > maxBuffered || res.headers.has("Content-Encoding")) {
          throw downloadError("浏览器无法流式读取下载响应", "no-stream");
        }
        var bytes = new Uint8Array(await res.arrayBuffer());
        check();
        checkLength(bytes.byteLength, length);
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

    async function retrySerial(operation, limit) {
      var failures = 0;
      var after = 0;
      for (;;) {
        checkCancelled();
        var now = Date.now();
        var delay = blockedFor(now) || (after - now);
        if (delay > 0) {
          await wait(delay);
          continue;
        }
        try { return await operation(); }
        catch (err) {
          checkCancelled();
          if (err.kind === "pause") continue;
          if (err.kind && err.kind !== "retry") throw err;
          if (!err.status && offline()) continue;
          if (++failures >= limit) throw err;
          metrics.retries++;
          after = Date.now() + computeDownloadBackoff(failures, 400, 15000, err.retryAfterMs);
          progress(err.status === 429 ? "cooldown" : "retrying", { attempt: failures });
        }
      }
    }

    function probeTarget() {
      return retrySerial(function () {
        return request("HEAD", baseHeaders, 20000, function (res) {
          checkStatus(res);
          var headers = res.headers;
          if (res.status !== 200 || headers.has("Content-Range")) throw downloadError("探测响应不是完整文件", "invalid");
          var tag = headers.get("ETag");
          return {
            length: downloadLength(headers), tag: tag, etag: strongDownloadTag(tag), observedTag: tag !== null,
            modified: headers.get("Last-Modified"),
            supportsRange: (headers.get("Accept-Ranges") || "").toLowerCase() === "bytes",
            contentType: headers.get("Content-Type") || "application/octet-stream",
            storageHint: (headers.get("X-KVault-Storage") || "").toLowerCase(),
            pathPrefetch: headers.get("X-KVault-Path-Prefetch") === "1",
            lengths: headers.get("X-KVault-Chunk-Lengths"), chunkSize: headers.get("X-KVault-Chunk-Size"),
          };
        });
      }, 3);
    }

    function checkTag(res, meta) {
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
    function checkRange(res, start, end, size) {
      var expected = "bytes " + start + "-" + end + "/" + size;
      if (res.status !== 206 || res.headers.get("Content-Range") !== expected) {
        throw downloadError("分段响应的字节区间不符", "invalid");
      }
    }
    function checkLength(actual, expected) {
      if (actual !== null && expected !== null && actual !== expected) throw downloadError("响应长度与文件信息不符", "invalid");
    }
    async function writeAt(position, data) {
      try {
        await writable.write({ type: "write", position: position, data: data });
        highestWritten = Math.max(highestWritten, position + (data.size ?? data.byteLength));
      } catch (err) {
        throw downloadError(err?.name === "QuotaExceededError" ? "浏览器可用存储不足，无法保存这个文件" : "无法写入下载文件", "disk");
      }
    }

    async function downloadSingle(meta) {
      var chunks = [];
      var batch = [];
      var batchBytes = 0;
      var offset = 0;
      var size = meta.length;
      await retrySerial(async function () {
        var resume = meta.supportsRange && meta.etag && offset > 0 && size !== null && offset < size;
        var headers = Object.assign({}, baseHeaders);
        if (resume) {
          headers.Range = "bytes=" + offset + "-";
          headers["If-Range"] = meta.etag;
        }
        active = 1;
        try {
          await request("GET", headers, estimateDownloadTimeout(size || DL_MIN_SEGMENT_BYTES, speed), async function (res, touch, check, signal) {
            checkStatus(res);
            if ((res.headers.get("X-KVault-Storage") || "").toLowerCase() === "telegram-chunked") {
              throw downloadError("下载期间文件存储已改变", "version");
            }
            checkTag(res, meta);
            var length = downloadLength(res.headers);
            if (resume && res.status === 206) {
              checkRange(res, offset, size - 1, size);
              checkLength(length, size - offset);
            } else {
              if (res.status !== 200 || res.headers.has("Content-Range")) throw downloadError("完整下载响应异常", "invalid");
              checkLength(length, meta.length);
              size = length ?? meta.length;
              if (size !== null) total = size;
              chunks.length = batch.length = batchBytes = 0;
              loaded = offset = 0;
              if (displayed) progress("downloading");
            }
            if (!writable && size > maxBlobBytes) throw downloadError("文件超过内存预算", "budget");
            await readBody(res, touch, check, signal, function (bytes) {
              var end = offset + bytes.byteLength;
              if (size !== null && end > size) throw downloadError("下载响应超出请求长度", "invalid");
              if (!writable && end > maxBlobBytes) throw downloadError("文件超过内存预算", "budget");
              if (writable) return writeAt(offset, bytes).then(function () { offset = end; received(bytes.byteLength); });
              batch.push(bytes);
              batchBytes += bytes.byteLength;
              if (batchBytes >= 1024 * 1024) {
                chunks.push(new Blob(batch));
                batch.length = batchBytes = 0;
              }
              offset = end;
              received(bytes.byteLength);
            }, Boolean(writable), Math.min(maxBlobBytes, 32 * 1024 * 1024));
            if (size !== null && offset !== size) throw new Error("下载流提前中断");
          });
        } finally { active = 0; }
      }, 5);
      total = offset;
      if (batch.length) chunks.push(new Blob(batch));
      return { blob: writable ? null : new Blob(chunks, { type: meta.contentType }), lanes: 1 };
    }

    async function downloadRanges(meta, telegram, lengths, chunkSize) {
      var count = lengths ? lengths.length : Math.ceil(total / chunkSize);
      var lanes = Math.min(count, maxConcurrency, telegram ? (spool ? 2 : 3) : DL_MAX_CONCURRENCY);
      var limit = spool ? 1 : lanes;
      var streamToDisk = telegram && Boolean(writable);
      // A legacy fetch with only arrayBuffer still needs space for the full response.
      function reservation(length) {
        return streamToDisk && typeof ReadableStream === "function" ? Math.min(length, TELEGRAM_WRITE_BYTES * 2) : length;
      }
      var mobile = isIOSDevice() || isAndroidDevice() || (typeof navigator !== "undefined" && navigator.deviceMemory <= 4);
      var budget = (mobile ? 32 : 64) * 1024 * 1024;
      var reserved = 0;
      var parts = writable ? null : [];
      var prefix = 0, prefixBytes = 0;
      var next = 0, offset = 0, completed = 0;
      var pending = new Set();
      var retries = [];
      var fatal = null;
      var epoch = 0, clean = 0, consecutiveErrors = 0;
      var laneSpeed = 0;
      var receivingBodies = 0, lastBodyEnd = null;
      var overlapWrite = false;
      var windowAt = Date.now(), windowBytes = 0, previousRate = 0;

      function scheduleRetry(seg, error, generation, discardedBytes) {
        if (error.kind === "pause" || (!error.kind && offline())) {
          seg.after = 0;
          retries.push(seg);
          if (discardedBytes) progress(error.kind === "pause" ? "downloading" : "retrying", { segment: seg.index + 1 });
          return;
        }
        if (error.kind && error.kind !== "retry") throw error;
        clean = 0;
        consecutiveErrors = error.status ? 0 : consecutiveErrors + 1;
        seg.networkErrors = error.status ? 0 : seg.networkErrors + 1;
        metrics.retries++;
        if (error.status === 429 || (telegram && (error.status === 503 || Math.max(consecutiveErrors, seg.networkErrors) >= 2))) limit = 1;
        else if (generation === epoch) limit = Math.max(1, Math.floor(limit / 2));
        if (generation === epoch) epoch++;
        previousRate = windowBytes = 0;
        windowAt = Date.now();
        if (error.status === 429) {
          if (++seg.rateWaits > (telegram ? 10 : 6)) throw error;
          seg.after = cooldownUntil();
          progress("cooldown");
        } else {
          if (++seg.errors >= (telegram ? 7 : 5)) throw error;
          seg.after = Date.now() + computeDownloadBackoff(seg.errors, 450, 15000, error.retryAfterMs);
          progress("retrying", { segment: seg.index + 1, attempt: seg.errors });
        }
        retries.push(seg);
      }

      async function transfer(seg) {
        var generation = epoch;
        var retained = seg.committed;
        var start = seg.start + retained;
        var remaining = seg.length - retained;
        var bytesRead = 0;
        var diskMs = 0;
        var started = Date.now();
        var end = seg.start + seg.length - 1;
        active++;
        var reservedBytes = reservation(remaining);
        reserved += reservedBytes;
        try {
          var blob;
          try {
            var headers = Object.assign({}, baseHeaders, { Range: "bytes=" + start + "-" + end });
            if (meta.etag) headers["If-Range"] = meta.etag;
            if (meta.pathPrefetch && telegram && limit === 1 && metrics.retries === 0 &&
                !pauseEpoch && active === 1 && seg.index + 1 === next && next < count &&
                origin === new URL(window.location.href).origin) {
              headers["X-KVault-Path-Prefetch"] = "1";
            }
            var timeout = Math.max(telegram ? 60000 : 30000, estimateDownloadTimeout(remaining, laneSpeed));
            blob = await request("GET", headers, timeout, async function (res, touch, check, signal) {
              var id = res.headers.get("X-KVault-Download-Id");
              if (/^[0-9a-f-]{36}$/i.test(id)) seg.id = id;
              checkStatus(res);
              checkTag(res, meta);
              // Legacy Telegram routes can omit ETag throughout. Their manifest and
              // lengths still validate framing, but cannot identify a same-size replacement.
              if (telegram && meta.tag !== null && !meta.etag) throw downloadError("无法用弱或无效 ETag 校验 Telegram 分片", "invalid");
              if (res.status === 200 && meta.etag) throw downloadError("服务器未接受分段续传", "version");
              checkRange(res, start, end, total);
              checkLength(downloadLength(res.headers), remaining);
              var chunks = [];
              var buffered = 0;

              async function flushBatch() {
                if (!buffered) return;
                var before = Date.now();
                await writeAt(seg.start + seg.committed, new Blob(chunks));
                var elapsed = Date.now() - before;
                diskMs += elapsed;
                metrics.writeMs += elapsed;
                seg.committed += buffered;
                chunks = [];
                buffered = 0;
              }
              async function bufferForDisk(bytes) {
                for (var pos = 0; pos < bytes.byteLength;) {
                  check();
                  var take = Math.min(TELEGRAM_WRITE_BYTES - buffered, bytes.byteLength - pos);
                  chunks.push(bytes.subarray(pos, pos + take));
                  buffered += take;
                  pos += take;
                  // Keep the final batch until EOF confirms the response was exactly framed.
                  if (buffered === TELEGRAM_WRITE_BYTES && seg.committed + buffered < seg.length) await flushBatch();
                }
              }
              await readBody(res, touch, check, signal, function (bytes) {
                if (bytesRead + bytes.byteLength > remaining) throw downloadError("分段响应超出请求长度", "invalid");
                if (bytesRead === 0) {
                  if (receivingBodies++ === 0 && lastBodyEnd !== null) metrics.betweenBodiesMs += Date.now() - lastBodyEnd;
                }
                bytesRead += bytes.byteLength;
                received(bytes.byteLength);
                if (streamToDisk) return bufferForDisk(bytes);
                chunks.push(bytes);
              }, streamToDisk, reservedBytes);
              if (bytesRead !== remaining) throw new Error("分段下载提前中断");
              if (streamToDisk) {
                touch(true);
                await flushBatch();
                return null;
              }
              return new Blob(chunks);
            });
          } finally {
            active--;
            if (bytesRead > 0 && --receivingBodies === 0) lastBodyEnd = Date.now();
          }
          var networkMs = Math.max(1, Date.now() - started - diskMs);
          var bps = 1000 * remaining / networkMs;
          laneSpeed = laneSpeed ? 0.75 * laneSpeed + 0.25 * bps : bps;
          if (fatal || cancelled) return;
          if (writable && !streamToDisk) {
            var writeAtMs = Date.now();
            if (overlapWrite) notify();
            await writeAt(seg.start, blob);
            // Permit one extra pending write only while disk keeps up with the lanes.
            overlapWrite = (Date.now() - writeAtMs) * limit < networkMs;
          } else if (parts) {
            parts[seg.index] = blob;
            while (parts[prefix]) prefixBytes += parts[prefix++].size;
          }
          completed += seg.length;
          consecutiveErrors = 0;
          if (generation === epoch && limit < lanes && diskMs * limit <= networkMs) {
            windowBytes += remaining;
            if (++clean >= Math.max(4, limit)) {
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
          loaded -= discarded;
          if (!fatal && !cancelled) {
            try { scheduleRetry(seg, err, generation, discarded); }
            catch (failure) {
              fatal = failure;
              if (telegram && !["version", "no-stream"].includes(fatal.kind)) {
                var detail = " · 第 " + (seg.index + 1) + " 片" + (seg.id ? " · 下载编号 " + seg.id : "");
                fatal = downloadError((failure.message || "分段下载失败") + detail, failure.kind);
                fatal.status = failure.status;
              }
              abortRequests();
              if (fatal.kind !== "version") abortWriter();
            }
          }
        } finally { reserved -= reservedBytes; }
      }

      function dispatch(seg) {
        var task = transfer(seg).finally(function () { pending.delete(task); notify(); });
        pending.add(task);
      }
      function lengthAt(index) { return lengths ? lengths[index] : Math.min(chunkSize, total - offset); }
      try {
        while (completed < total && !fatal) {
          checkCancelled();
          var now = Date.now();
          var blocked = blockedFor(now);
          if (blocked > 0) {
            await wait(blocked);
            continue;
          }
          var retryAt = Infinity;
          var selected = -1;
          var capacity = active < limit && pending.size < limit + (overlapWrite ? 1 : 0);
          if (capacity) {
            for (var i = 0; i < retries.length; i++) {
              var retry = retries[i];
              if (retry.after > now) retryAt = Math.min(retryAt, retry.after);
              else if (reserved + reservation(retry.length - retry.committed) <= budget && (selected < 0 || retry.index < retries[selected].index)) selected = i;
            }
            if (selected >= 0) { dispatch(retries.splice(selected, 1)[0]); continue; }
            if (next < count && retries.length < limit) {
              var length = lengthAt(next);
              // A missing leading Blob bounds both speculative bytes and tiny fragments.
              if (reserved + reservation(length) <= budget && (!parts || (offset + length - prefixBytes <= budget && next - prefix < lanes * 2))) {
                dispatch({ index: next++, start: offset, length: length, committed: 0, errors: 0, networkErrors: 0, rateWaits: 0 });
                offset += length;
                continue;
              }
            }
          }
          await wait(retryAt - now);
        }
      } finally {
        if (fatal || cancelled) abortRequests();
        await Promise.allSettled(pending);
      }
      checkCancelled();
      if (fatal) throw fatal;
      if (completed !== total) throw downloadError("文件字节校验失败", "invalid");
      return { blob: parts ? new Blob(parts, { type: meta.contentType }) : null, lanes: lanes, alignedChunkSize: telegram && !lengths ? chunkSize : 0 };
    }

    async function run() {
      for (var version = 0; version < 2; version++) {
        clearProgressTimer();
        var meta = await probeTarget();
        checkCancelled();
        var telegram = meta.storageHint === "telegram-chunked";
        total = meta.length || 0;
        loaded = displayed = speed = sampleBytes = 0;
        sampleAt = Date.now();
        if (opts.requireTelegramChunks && !telegram) return fallback("storage-moved", meta);
        var layout = telegram ? telegramDownloadLayout(meta) : { lengths: null, chunkSize: resolveDownloadSegmentSize(total) };
        if (!writable && total > maxBlobBytes) {
          if (!telegram) return fallback("exceeds-blob-budget", meta);
          if (opts.autoSave !== false) spool = await openTelegramDownloadSpool(total);
          if (!spool) {
            if (opts.offerSaveLocation) return { requiresSaveLocation: true, totalBytes: total };
            throw new Error("设备无法暂存此 Telegram 大文件，请使用支持文件写入的浏览器或分段 Range 下载。");
          }
          writable = spool.writer;
        }
        checkCancelled();
        try {
          var ranges = telegram || (meta.supportsRange && meta.etag && total > DL_MIN_SEGMENT_BYTES);
          var result = ranges ? await downloadRanges(meta, telegram, layout.lengths, layout.chunkSize) : await downloadSingle(meta);
        } catch (err) {
          checkCancelled();
          if (err.kind === "version" && version === 0) continue;
          if (err.kind === "budget") return fallback("exceeds-blob-budget", meta);
          if (err.kind === "no-stream" && !telegram) return fallback("stream-unavailable", meta);
          throw err;
        }
        if (writable) {
          if (typeof writable.truncate === "function") await writable.truncate(total);
          else if (highestWritten > total) throw downloadError("无法截断旧版本文件", "disk");
        }
        while (paused) await wait();
        checkCancelled();
        committing = true;
        if (opts.reportSaving) progress("saving", { canCancel: Boolean(spool) });
        if (writable) {
          if (typeof writable.close === "function") await writable.close();
          writable = null;
          if (spool) {
            checkCancelled();
            delivery = new AbortController();
            await saveTelegramDownloadSpool(spool, opts.fileName || "download", delivery.signal);
          }
        } else if (opts.autoSave !== false) triggerBlobSave(result.blob, opts.fileName || "download");
        loaded = displayed = total;
        metrics.elapsedMs = Date.now() - startedAt;
        progress("done", { metrics: metrics });
        return Object.assign({ ok: true, size: total, etag: meta.etag, metrics: metrics }, result);
      }
    }
    function fallback(reason, meta) {
      return { fallbackNative: true, reason: reason, totalBytes: total, storageHint: meta.storageHint };
    }

    if (window.addEventListener) window.addEventListener("online", notify);
    var promise = Promise.resolve().then(run).catch(function (err) {
      checkCancelled();
      throw err;
    }).finally(async function () {
      settled = true;
      clearProgressTimer();
      if (window.removeEventListener) window.removeEventListener("online", notify);
      await abortWriter();
      if (spool) await spool.remove();
      writable = spool = delivery = null;
    });
    return {
      promise: promise,
      pause: function () {
        if (settled || cancelled || paused || committing) return;
        paused = true;
        pauseEpoch++;
        abortRequests();
        notify();
        progress("paused");
      },
      resume: function () {
        if (!paused) return;
        paused = false;
        sampleAt = Date.now();
        sampleBytes = speed = 0;
        notify();
      },
      cancel: function () {
        if (settled || cancelled || (committing && !spool)) return;
        cancelled = true;
        paused = false;
        clearProgressTimer();
        abortRequests();
        if (!committing) abortWriter();
        if (delivery) delivery.abort();
        notify();
      },
    };
  }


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
        window.addEventListener("resize", positionPill);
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

  window.KVault = {
    version: "1.4.0",
    formatBytes: formatBytes,
    formatSize: formatBytes, // 别名：多数页面用这个名字
    formatTime: formatTime,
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
    // 高速并发断点续传下载引擎
    scheduleDownload: scheduleDownload,
    downloadGuideUrl: function (url) { return downloadGuideUrl(url); },
    resolveDownloadSegmentSize: resolveDownloadSegmentSize,
    downloadResumable: downloadResumable,
    prepareResumableDownload: prepareResumableDownload,
    downloadErrorFeedback: downloadErrorFeedback,
    canFallbackToNativeDownload: canFallbackToNativeDownload,
    canStageTelegramDownload: canStageTelegramDownload,
    downloadBlobBudget: DL_DEFAULT_MAX_BLOB_BYTES,
    isChunkedTelegramDownload: isChunkedTelegramDownload,
    glassInit: glassInit,
    revealOnScroll: revealOnScroll,
    createSyncTracker: createSyncTracker,
    createSyncVerifier: createSyncVerifier,
    // 内置浏览器（微信 / QQ 等）下载拦截
    detectInAppBrowser: detectInAppBrowser,
    guardDownload: guardDownload,
    openInDefaultBrowser: openInDefaultBrowser,
    buildBrowserIntentUrl: buildBrowserIntentUrl,
    showInAppGuide: showInAppGuide,
    installDownloadGuard: installDownloadGuard,
    initNavbar: initNavbar,
  };

  /* 自动初始化：纯增强、可失败。
     - glassfx：DOM 就绪后加载一次（注入折射滤镜 + 启动指针 bloom 追踪）
     - revealOnScroll：自动接管带 [data-reveal] 的元素
     任一步失败都静默跳过，不阻塞页面既有逻辑。 */
  if (typeof document !== "undefined") {
    var bootGlass = function () {
      initToastStack();
      try { glassInit(); } catch (e) { /* noop */ }
      try { revealOnScroll(document); } catch (e) { /* noop */ }
      if (/^\/(?:index\.html|(?:admin|share)(?:\.html)?)?$/.test(window.location.pathname) ||
          document.querySelector?.("[data-direct-download]")) void cleanTelegramDownloadSpools();
      try { installDownloadGuard(); } catch (e) { /* noop */ }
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
