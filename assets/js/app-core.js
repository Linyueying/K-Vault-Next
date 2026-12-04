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

  /**
   * 全局兜底：在捕获阶段拦掉页面上任何「下载型」<a> 的点击。
   * 这样 share / preview / gallery / admin / webdav 等页面无需各自改代码
   * —— 它们原本就是 <a download> 或 createElement('a') + click()，
   * 两种写法都会派发 click 事件并冒泡到 document。
   */
  function installDownloadGuard() {
    if (typeof document === "undefined") return;
    document.addEventListener("click", function (e) {
      if (!detectInAppBrowser()) return;
      var a = null;
      try {
        a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      } catch (err) { a = null; }
      if (!a) return;
      var href = a.getAttribute("href") || "";
      if (!isDownloadLink(a, href)) return;
      e.preventDefault();
      e.stopPropagation();
      guardDownload(href, a.getAttribute("download") || "");
    }, true);
  }

  /* ============================================================================
   * 高速并发断点续传下载引擎（KVault.downloadResumable）
   * ============================================================================
   * 能力：
   *   1. 自适应分片大小（≤32MB→4MB、≤256MB→8MB、>256MB→16MB）；
   *   2. 最高 6 路并发 Range + AIMD 动态控速（瞬态出错并发减半，连续 4 片平稳后 +1 探测恢复）；
   *   3. RFC 9110 If-Range + ETag 一致性校验（若文件在下载中途被修改，自动从新版本重建，绝不拼出损坏文件）；
   *   4. 单段最多 5 次 Full Jitter 指数退避重试 + Retry-After + 断网自动等待恢复 + EWMA 动态超时；
   *   5. 优先支持 File System Access API 流式直写磁盘（O(1) 内存），无句柄时在安全预算（256MB）内走有序 Blob 拼装，
   *      超预算时自动返回 fallbackNative 交回浏览器原生下载；
   *   6. 支持随时 pause / resume / cancel，一次性中止全部在飞 AbortController，零请求泄漏。
   */
  var DL_MAX_CONCURRENCY = 6;
  var DL_DEFAULT_MAX_BLOB_BYTES = 256 * 1024 * 1024;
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

  async function prepareResumableDownload(url, fileName, size, source) {
    var target = new URL(url, window.location.href);
    target.searchParams.set("downloadSource", source);
    var writable = null;
    if (size > DL_DEFAULT_MAX_BLOB_BYTES && typeof window.showSaveFilePicker === "function") {
      try {
        var handle = await window.showSaveFilePicker({ suggestedName: fileName || "download" });
        writable = await handle.createWritable();
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
      }
    }
    return { url: target.href, writable: writable };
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
    return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function" &&
      Boolean(navigator.serviceWorker);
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
      var timer = setTimeout(function () { finish(new Error("浏览器未启动保存")); }, 20000);
      function finish(error) {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        port.close();
        if (frame) frame.remove();
        if (error) reject(error);
        else resolve();
      }
      function cancel() {
        port.postMessage("cancel");
        finish(new Error("__CANCELLED__"));
      }
      signal.addEventListener("abort", cancel, { once: true });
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
    if (bps > 16 * 1024 && b > 0) {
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
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      try { URL.revokeObjectURL(href); } catch (e) {}
    }, 60000);
  }

  function downloadResumable(url, options) {
    var opts = options || {};
    var maxConcurrency = Math.max(1, Math.min(DL_MAX_CONCURRENCY, Number(opts.maxConcurrency) || DL_MAX_CONCURRENCY));
    var maxBlobBytes = Number(opts.maxBlobBytes) > 0 ? Number(opts.maxBlobBytes) : DL_DEFAULT_MAX_BLOB_BYTES;
    var credentials = opts.credentials || "include";
    var baseHeaders = Object.assign({}, opts.headers);
    var onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    var autoSave = opts.autoSave !== false;
    var writable = opts.writable || null;
    var spool = null;
    var delivery = null;

    var cancelled = false;
    var paused = false;
    var pauseResolvers = [];
    var activeControllers = new Set();

    function abortAllInFlight() {
      var list = Array.from(activeControllers);
      activeControllers.clear();
      for (var i = 0; i < list.length; i++) {
        try { list[i].abort(); } catch (e) {}
      }
    }

    function waitIfPaused() {
      if (!paused || cancelled) return Promise.resolve();
      return new Promise(function (resolve) { pauseResolvers.push(resolve); });
    }

    function wakePaused() {
      while (pauseResolvers.length) {
        var fn = pauseResolvers.shift();
        fn();
      }
    }

    function sleepInterruptible(ms) {
      return new Promise(function (resolve) {
        var step = 120;
        var waited = 0;
        var timer = setInterval(function () {
          waited += step;
          if (cancelled || paused || waited >= ms) {
            clearInterval(timer);
            resolve();
          }
        }, Math.min(step, Math.max(1, ms)));
      });
    }

    function waitOnline() {
      if (typeof navigator === "undefined" || navigator.onLine !== false) return Promise.resolve();
      return new Promise(function (resolve) {
        var done = false;
        var elapsed = 0;
        var finish = function () {
          if (done) return;
          done = true;
          clearInterval(timer);
          if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
          resolve();
        };
        var onOnline = function () { finish(); };
        if (typeof window !== "undefined") window.addEventListener("online", onOnline, { once: true });
        var timer = setInterval(function () {
          elapsed += 200;
          if (cancelled || paused || navigator.onLine !== false || elapsed >= 60000) finish();
        }, 200);
      });
    }

    async function fetchManaged(targetUrl, fetchOpts, timeoutMs, consume) {
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (ctrl) activeControllers.add(ctrl);
      var timer = null;
      var timedOut = false;
      function restartTimeout() {
        if (!ctrl || timeoutMs <= 0) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
          timedOut = true;
          ctrl.abort();
        }, timeoutMs);
      }
      restartTimeout();
      try {
        var merged = Object.assign({ credentials: credentials }, fetchOpts);
        if (ctrl) merged.signal = ctrl.signal;
        var response = await fetch(targetUrl, merged);
        return consume ? await consume(response, restartTimeout) : response;
      } catch (err) {
        if (timedOut) {
          var tErr = new Error("下载请求超时");
          tErr.isTimeout = true;
          throw tErr;
        }
        if (cancelled) throw new Error("__CANCELLED__");
        if (paused) throw new Error("__PAUSED__");
        if (err instanceof Error) err.networkError = true;
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (ctrl) activeControllers.delete(ctrl);
      }
    }

    async function probeTarget() {
      var lastErr = null;
      for (var attempt = 1; attempt <= 3; attempt++) {
        if (cancelled) throw new Error("__CANCELLED__");
        await waitIfPaused();
        if (cancelled) throw new Error("__CANCELLED__");
        try {
          var res = await fetchManaged(url, {
            method: "HEAD", headers: baseHeaders, cache: "no-store",
          }, 20000);
          if (res.ok) {
            var lenRaw = res.headers.get("Content-Length");
            var len = lenRaw && /^\d+$/.test(lenRaw) ? Number(lenRaw) : 0;
            var acceptRanges = String(res.headers.get("Accept-Ranges") || "").toLowerCase();
            var etag = String(res.headers.get("ETag") || "").trim();
            var contentType = res.headers.get("Content-Type") || "application/octet-stream";
            var storageHint = String(res.headers.get("X-KVault-Storage") || "").trim().toLowerCase();
            var lengths = res.headers.get("X-KVault-Chunk-Lengths") || "";
            var chunkLengths = /^\d+(,\d+)*$/.test(lengths) ? lengths.split(",").map(Number) : [];
            var chunkRaw = res.headers.get("X-KVault-Chunk-Size");
            var serverChunkSize = chunkRaw && /^\d+$/.test(chunkRaw) ? Number(chunkRaw) : 0;
            return {
              totalBytes: Number.isSafeInteger(len) && len > 0 ? len : 0,
              supportsRange: acceptRanges === "bytes",
              etag: etag && !etag.startsWith("W/") ? etag : "",
              contentType: contentType,
              storageHint: storageHint,
              chunkLengths: chunkLengths,
              serverChunkSize: Number.isSafeInteger(serverChunkSize) && serverChunkSize > 0 ? serverChunkSize : 0,
            };
          }
          if (!isTransientDownloadStatus(res.status) || attempt >= 3) {
            var httpErr = new Error("探测文件失败 (HTTP " + res.status + ")");
            httpErr.status = res.status;
            throw httpErr;
          }
          var wait = computeDownloadBackoff(attempt, 400, 5000, parseDownloadRetryAfter(res.headers.get("Retry-After")));
          await sleepInterruptible(wait);
        } catch (err) {
          if (err && (err.message === "__CANCELLED__" || err.message === "__PAUSED__")) {
            if (cancelled) throw err;
            attempt--;
            await waitIfPaused();
            continue;
          }
          lastErr = err;
          if (err && err.status && !isTransientDownloadStatus(err.status)) throw err;
          if (attempt >= 3) throw err;
          await waitOnline();
          await sleepInterruptible(computeDownloadBackoff(attempt, 400, 5000, 0));
        }
      }
      throw lastErr || new Error("探测文件失败");
    }

    async function run() {
      var MAX_VERSION_ATTEMPTS = 2;
      var forceSerial = false;
      for (var versionAttempt = 1; versionAttempt <= MAX_VERSION_ATTEMPTS; versionAttempt++) {
        if (cancelled) throw new Error("__CANCELLED__");
        var meta = await probeTarget();
        var totalBytes = meta.totalBytes;
        var isTgChunkedDl = meta.storageHint === "telegram-chunked";
        var hasAlignedChunk = isTgChunkedDl && meta.serverChunkSize > 0 && meta.serverChunkSize <= 32 * 1024 * 1024;
        var exactLengths = isTgChunkedDl && meta.chunkLengths.length &&
          meta.chunkLengths.every(function (size) { return Number.isSafeInteger(size) && size > 0 && size <= 32 * 1024 * 1024; }) &&
          meta.chunkLengths.reduce(function (sum, size) { return sum + size; }, 0) === totalBytes
          ? meta.chunkLengths : null;
        /* 元数据可能过期（文件已从 Telegram 迁移到 R2，键名仍带 telegram: 前缀）：
           调用方要求按分片下载，但服务端明确不是虚拟分片时不要报错卡死，
           交回浏览器原生下载。 */
        if (opts.requireTelegramChunks && !isTgChunkedDl) {
          return { fallbackNative: true, reason: "storage-moved", totalBytes: totalBytes, storageHint: meta.storageHint || "" };
        }
        if (isTgChunkedDl && (!meta.supportsRange || !totalBytes || (!hasAlignedChunk && !exactLengths))) {
          throw new Error("无法确认 Telegram 分片边界，请刷新页面后重试。");
        }

        if (!writable && totalBytes > maxBlobBytes && meta.storageHint === "telegram-chunked") {
          if (autoSave && meta.supportsRange) spool = await openTelegramDownloadSpool(totalBytes);
          if (!spool) throw new Error("设备无法暂存此 Telegram 大文件，请使用支持文件写入的浏览器或分段 Range 下载。");
          writable = spool.writer;
          if (cancelled) throw new Error("__CANCELLED__");
        }
        if (!writable && totalBytes > maxBlobBytes) {
          return {
            fallbackNative: true,
            reason: "exceeds-blob-budget",
            totalBytes: totalBytes,
            storageHint: meta.storageHint || "",
          };
        }

        // 不支持 Range 或体积较小（≤4MB）→ 单连接可重试流式下载
        if (!meta.supportsRange || !totalBytes || (meta.storageHint !== "telegram-chunked" && totalBytes <= DL_MIN_SEGMENT_BYTES)) {
          var singleChunks = [];
          var singleReceived = 0;
          var singleSpeedAt = Date.now();
          var singleSpeedBytes = 0;
          var singleEwma = 0;

          for (var sAttempt = 1; sAttempt <= 5; sAttempt++) {
            if (cancelled) throw new Error("__CANCELLED__");
            await waitIfPaused();
            if (cancelled) throw new Error("__CANCELLED__");
            try {
              var sHeaders = Object.assign({}, baseHeaders);
              if (meta.supportsRange && singleReceived > 0) {
                sHeaders.Range = "bytes=" + singleReceived + "-";
                if (meta.etag) sHeaders["If-Range"] = meta.etag;
              }
              var sRes = await fetchManaged(url, { method: "GET", headers: sHeaders }, estimateDownloadTimeout(totalBytes || DL_MIN_SEGMENT_BYTES, singleEwma));
              if (!sRes.ok && sRes.status !== 206) {
                var sErr = new Error("下载失败 (HTTP " + sRes.status + ")");
                sErr.status = sRes.status;
                sErr.retryAfterMs = parseDownloadRetryAfter(sRes.headers.get("Retry-After"));
                throw sErr;
              }
              if (sRes.status === 200 && singleReceived > 0) {
                singleChunks = [];
                singleReceived = 0;
              }
              if (sRes.body && typeof sRes.body.getReader === "function") {
                var reader = sRes.body.getReader();
                for (;;) {
                  var step = await reader.read();
                  if (cancelled) { await reader.cancel().catch(function () {}); throw new Error("__CANCELLED__"); }
                  if (paused) { await reader.cancel().catch(function () {}); throw new Error("__PAUSED__"); }
                  if (step.done) break;
                  singleChunks.push(step.value);
                  singleReceived += step.value.byteLength;
                  var now = Date.now();
                  var dt = (now - singleSpeedAt) / 1000;
                  if (dt >= 0.35) {
                    var bps = (singleReceived - singleSpeedBytes) / dt;
                    singleEwma = singleEwma > 0 ? (0.35 * bps + 0.65 * singleEwma) : bps;
                    singleSpeedAt = now;
                    singleSpeedBytes = singleReceived;
                  }
                  if (onProgress) {
                    onProgress({
                      loaded: singleReceived,
                      total: totalBytes || singleReceived,
                      percent: totalBytes ? Math.min(99, Math.round((singleReceived / totalBytes) * 100)) : 0,
                      speedBps: singleEwma,
                      activeLanes: 1,
                      status: "downloading",
                    });
                  }
                }
              } else {
                var ab = await sRes.arrayBuffer();
                singleChunks.push(new Uint8Array(ab));
                singleReceived += ab.byteLength;
              }
              if (totalBytes && singleReceived < totalBytes) {
                throw new Error("下载流提前中断");
              }
              break;
            } catch (err) {
              if (cancelled || (err && err.message === "__CANCELLED__")) throw new Error("__CANCELLED__");
              if (paused || (err && err.message === "__PAUSED__")) {
                sAttempt--;
                if (onProgress) onProgress({ loaded: singleReceived, total: totalBytes, percent: totalBytes ? Math.round((singleReceived / totalBytes) * 100) : 0, speedBps: 0, activeLanes: 0, status: "paused" });
                await waitIfPaused();
                continue;
              }
              if ((err && err.status && !isTransientDownloadStatus(err.status)) || sAttempt >= 5) throw err;
              await waitOnline();
              await sleepInterruptible(computeDownloadBackoff(sAttempt, 400, 15000, err && err.retryAfterMs));
            }
          }

          var singleBlob = new Blob(singleChunks, { type: meta.contentType });
          if (writable) {
            await writable.write({ type: "write", position: 0, data: singleBlob });
            if (typeof writable.close === "function") await writable.close();
          } else if (autoSave) {
            triggerBlobSave(singleBlob, opts.fileName || "download");
          }
          if (onProgress) onProgress({ loaded: singleBlob.size, total: totalBytes || singleBlob.size, percent: 100, speedBps: singleEwma, activeLanes: 0, status: "done" });
          return { ok: true, blob: writable ? null : singleBlob, size: singleBlob.size, lanes: 1, etag: meta.etag };
        }

        // ===== 多路并发 Range + AIMD 动态控速（Telegram 虚拟分片 1:1 对齐 + 共享 429 冷却栅栏） =====
        var segSize = hasAlignedChunk ? meta.serverChunkSize : resolveDownloadSegmentSize(totalBytes);
        var segCount = exactLengths ? exactLengths.length : Math.ceil(totalBytes / segSize);
        var segments = [];
        var start = 0;
        for (var idx = 0; idx < segCount; idx++) {
          var length = exactLengths ? exactLengths[idx] : Math.min(segSize, totalBytes - start);
          segments.push({ index: idx, start: start, end: start + length - 1, length: length, done: false });
          start += length;
        }

        var parts = writable ? null : new Array(segCount);
        var inflightBytes = new Map();
        var doneBytes = 0;
        var maxDisplayLoaded = 0;
        var ewmaBps = 0;
        var speedAt = Date.now();
        var speedLoaded = 0;
        var laneCap = isTgChunkedDl ? Math.min(maxConcurrency, spool ? 2 : 3) : maxConcurrency;
        var maxWorkers = Math.max(1, Math.min(laneCap, segCount));
        var activeLimit = spool || forceSerial ? 1 : maxWorkers;
        var activeCount = 0;
        var consecutiveClean = 0;
        var consecutiveNetworkErrors = 0;
        var dlCooldownUntil = 0;
        var dlRateLimitHits = 0;
        var slotWaiters = [];
        var fatalErr = null;
        var versionChanged = false;

        function wakeSlots() {
          while (activeCount < activeLimit && slotWaiters.length) {
            slotWaiters.shift()();
          }
        }
        function wakeAllSlots() {
          while (slotWaiters.length) slotWaiters.shift()();
        }
        function sumInflight() {
          var s = 0;
          inflightBytes.forEach(function (v) { s += v; });
          return s;
        }
        function emitProgress(statusStr, extra) {
          if (!onProgress) return;
          var rawLoaded = doneBytes + sumInflight();
          var displayLoaded = Math.max(maxDisplayLoaded, Math.min(rawLoaded, totalBytes));
          maxDisplayLoaded = displayLoaded;
          var now = Date.now();
          var dt = (now - speedAt) / 1000;
          if (dt >= 0.35) {
            var delta = Math.max(0, rawLoaded - speedLoaded);
            if (delta > 0) {
              var inst = delta / dt;
              ewmaBps = ewmaBps > 0 ? (0.35 * inst + 0.65 * ewmaBps) : inst;
            }
            speedAt = now;
            speedLoaded = rawLoaded;
          }
          var inCool = statusStr === "cooldown" || dlCooldownUntil > now;
          var effStatus = statusStr === "paused" ? "paused" : inCool ? "cooldown" : (statusStr || "downloading");
          var coolSec = inCool ? Math.max(1, Math.ceil((dlCooldownUntil - now) / 1000)) : 0;
          var remainBytes = Math.max(0, totalBytes - displayLoaded);
          var etaSeconds = (!inCool && effStatus === "downloading" && ewmaBps > 1024 && remainBytes > 0)
            ? Math.ceil(remainBytes / ewmaBps)
            : 0;
          var payload = {
            loaded: displayLoaded,
            total: totalBytes,
            percent: Math.min(99, Math.round((displayLoaded / totalBytes) * 100)),
            speedBps: (effStatus === "paused" || inCool) ? 0 : ewmaBps,
            etaSeconds: etaSeconds,
            cooldownSec: coolSec,
            activeLanes: (effStatus === "paused" || inCool) ? 0 : activeLimit,
            status: effStatus,
          };
          if (extra && typeof extra === "object") Object.assign(payload, extra);
          onProgress(payload);
        }

        async function waitDownloadCooldown() {
          while (dlCooldownUntil > Date.now()) {
            if (fatalErr) throw fatalErr;
            if (cancelled) throw new Error("__CANCELLED__");
            if (paused) {
              emitProgress("paused");
              await waitIfPaused();
              continue;
            }
            emitProgress("cooldown");
            var remain = dlCooldownUntil - Date.now();
            if (remain <= 0) break;
            await sleepInterruptible(Math.min(1000, remain));
          }
        }

        async function acquireSlot() {
          while (activeCount >= activeLimit || paused || dlCooldownUntil > Date.now()) {
            if (cancelled) throw new Error("__CANCELLED__");
            if (fatalErr) return false;
            if (paused) {
              emitProgress("paused");
              await waitIfPaused();
              continue;
            }
            if (dlCooldownUntil > Date.now()) {
              await waitDownloadCooldown();
              continue;
            }
            await Promise.race([
              new Promise(function (resolve) { slotWaiters.push(resolve); }),
              sleepInterruptible(200),
            ]);
          }
          if (cancelled) throw new Error("__CANCELLED__");
          if (fatalErr) return false;
          activeCount++;
          return true;
        }

        function releaseSlot() {
          activeCount = Math.max(0, activeCount - 1);
          wakeSlots();
        }

        var nextCursor = 0;
        function pickNextSegment() {
          while (nextCursor < segments.length) {
            var s = segments[nextCursor++];
            if (!s.done) return s;
          }
          return null;
        }

        async function downloadSegment(seg) {
          var MAX_SEG_ATTEMPTS = isTgChunkedDl ? 7 : 5;
          var MAX_SEG_RATE_WAITS = isTgChunkedDl ? 10 : 6;
          var downloadId = "";
          var errorAttempt = 0;
          var segmentNetworkErrors = 0;
          var rateWaits = 0;
          for (;;) {
            if (cancelled) throw new Error("__CANCELLED__");
            if (paused) {
              emitProgress("paused");
              await waitIfPaused();
              if (cancelled) throw new Error("__CANCELLED__");
              continue;
            }
            if (fatalErr) throw fatalErr;
            var slotHeld = await acquireSlot();
            if (!slotHeld) throw fatalErr;
            if (dlCooldownUntil > Date.now() || paused || fatalErr || cancelled) {
              releaseSlot();
              continue;
            }

            var laneBps = ewmaBps > 0 ? ewmaBps / Math.max(1, activeCount) : 0;
            var timeoutMs = estimateDownloadTimeout(seg.length, laneBps);
            if (isTgChunkedDl && timeoutMs < 60000) timeoutMs = 60000;
            var segStartAt = Date.now();
            // Always retry the whole slice so Telegram can serve it without JS cropping.
            inflightBytes.set(seg.index, 0);

            try {
              var reqHeaders = Object.assign({}, baseHeaders, {
                Range: "bytes=" + seg.start + "-" + seg.end,
              });
              if (meta.etag) reqHeaders["If-Range"] = meta.etag;

              var segBlob = await fetchManaged(url, {
                method: "GET", headers: reqHeaders,
              }, timeoutMs, async function (res, restartTimeout) {
                if (isTgChunkedDl) restartTimeout();
                var id = res.headers.get("X-KVault-Download-Id") || "";
                if (/^[0-9a-f-]{36}$/i.test(id)) downloadId = id;
                if (meta.etag && (res.status === 200 ||
                    res.headers.get("X-KVault-Download-Error") === "version-changed" ||
                    (res.status === 206 && res.headers.get("ETag") !== meta.etag))) {
                  // If-Range 失配：文件在下载期间发生变更，触发整文件版本重建
                  if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(function () {});
                  var modErr = new Error("FILE_MODIFIED_MID_DOWNLOAD");
                  modErr.versionChanged = true;
                  throw modErr;
                }
                if (res.status !== 206) {
                  if (res.body) res.body.cancel().catch(function () {});
                  var hErr = new Error("分段下载失败 (HTTP " + res.status + ")");
                  hErr.status = res.status;
                  hErr.retryAfterMs = parseDownloadRetryAfter(res.headers.get("Retry-After"));
                  throw hErr;
                }

                var expectedRange = "bytes " + seg.start + "-" + seg.end + "/" + totalBytes;
                if (res.headers.get("Content-Range") !== expectedRange) {
                  if (res.body) res.body.cancel().catch(function () {});
                  throw new Error("分段响应的字节区间不符");
                }

                var segChunks = [];
                var segLoaded = 0;
                function acceptBytes(bytes) {
                  if (segLoaded + bytes.byteLength > seg.length) {
                    throw new Error("分段响应超出请求长度");
                  }
                  segChunks.push(bytes);
                  segLoaded += bytes.byteLength;
                  if (isTgChunkedDl) restartTimeout();
                  inflightBytes.set(seg.index, segLoaded);
                  emitProgress("downloading");
                }

                if (res.body && typeof res.body.getReader === "function") {
                  var reader = res.body.getReader();
                  try {
                    while (!isTgChunkedDl || segLoaded < seg.length) {
                      var step = await reader.read();
                      if (cancelled) throw new Error("__CANCELLED__");
                      if (paused) throw new Error("__PAUSED__");
                      if (step.done) break;
                      acceptBytes(step.value);
                    }
                  } finally {
                    reader.cancel().catch(function () {});
                    reader.releaseLock();
                  }
                } else {
                  acceptBytes(new Uint8Array(await res.arrayBuffer()));
                }

                if (segLoaded !== seg.length) {
                  throw new Error("分段长度不符 (" + segLoaded + "/" + seg.length + ")");
                }

                return new Blob(segChunks);
              });

              if (writable) {
                try {
                  await writable.write({ type: "write", position: seg.start, data: segBlob });
                } catch (err) {
                  var writeErr = new Error(err && err.name === "QuotaExceededError"
                    ? "浏览器可用存储不足，无法保存这个文件" : "无法写入下载文件");
                  writeErr.localWriteFailed = true;
                  throw writeErr;
                }
              } else {
                parts[seg.index] = segBlob;
              }

              seg.done = true;
              inflightBytes.delete(seg.index);
              doneBytes += seg.length;

              var elapsedSec = Math.max(0.05, (Date.now() - segStartAt) / 1000);
              var segBps = (seg.length / elapsedSec) * Math.max(1, activeCount);
              ewmaBps = ewmaBps > 0 ? (0.35 * segBps + 0.65 * ewmaBps) : segBps;

              consecutiveNetworkErrors = 0;
              consecutiveClean++;
              if (!forceSerial && activeLimit < maxWorkers && consecutiveClean >= 4) {
                activeLimit++;
                consecutiveClean = 0;
                wakeSlots();
              }
              emitProgress("downloading");
              return;
            } catch (err) {
              releaseSlot();
              slotHeld = false;
              inflightBytes.delete(seg.index);
              if (cancelled || (err && err.message === "__CANCELLED__")) throw new Error("__CANCELLED__");
              if (err && err.versionChanged) {
                versionChanged = true;
                throw err;
              }
              if (paused || (err && err.message === "__PAUSED__")) {
                emitProgress("paused");
                await waitIfPaused();
                continue;
              }
              function segmentFailure() {
                var suffix = isTgChunkedDl ? " · 第 " + (seg.index + 1) + " 片" : "";
                if (downloadId) suffix += " · 下载编号 " + downloadId;
                var failure = new Error((err?.message || "分段下载失败") + suffix);
                failure.status = err?.status;
                return failure;
              }
              if (err && (err.localWriteFailed || (err.status && !isTransientDownloadStatus(err.status)))) throw segmentFailure();

              if (isTgChunkedDl) {
                consecutiveNetworkErrors = err?.status ? 0 : consecutiveNetworkErrors + 1;
                segmentNetworkErrors = err?.status ? 0 : segmentNetworkErrors + 1;
                if (err?.status === 503 || Math.max(consecutiveNetworkErrors, segmentNetworkErrors) >= 2) {
                  forceSerial = true;
                  activeLimit = 1;
                }
              }

              // AIMD 乘性减半
              consecutiveClean = 0;
              if (activeLimit > 1) activeLimit = Math.max(1, Math.floor(activeLimit / 2));

              // 429 频控单独计数并进入所有路共享冷却栅栏，避免并发路重复撞墙
              if (err && Number(err.status) === 429) {
                rateWaits++;
                if (rateWaits > MAX_SEG_RATE_WAITS) throw segmentFailure();
                var nowTs = Date.now();
                if (nowTs >= dlCooldownUntil) dlRateLimitHits++;
                var coolWait = computeDownloadBackoff(dlRateLimitHits, 1500, 30000, err.retryAfterMs || (3000 * dlRateLimitHits));
                dlCooldownUntil = Math.max(dlCooldownUntil, nowTs + coolWait);
                await waitDownloadCooldown();
                continue;
              }

              errorAttempt++;
              if (errorAttempt >= MAX_SEG_ATTEMPTS) throw segmentFailure();
              emitProgress("retrying", { segment: seg.index + 1, attempt: errorAttempt });
              await waitOnline();
              if (cancelled) throw new Error("__CANCELLED__");
              await sleepInterruptible(computeDownloadBackoff(errorAttempt, 450, 15000,
                Math.min(30000, err?.retryAfterMs || 0)));
            } finally {
              if (slotHeld) releaseSlot();
            }
          }
        }

        async function runWorker() {
          while (!fatalErr && !cancelled) {
            try {
              var seg = pickNextSegment();
              if (!seg) return;
              await downloadSegment(seg);
            } catch (err) {
              if (!fatalErr) {
                fatalErr = err;
                abortAllInFlight();
              }
              wakeAllSlots();
              throw err;
            }
          }
        }

        var results = await Promise.allSettled(
          Array.from({ length: maxWorkers }, function () { return runWorker(); })
        );
        wakeAllSlots();

        if (cancelled) throw new Error("__CANCELLED__");
        if (versionChanged && versionAttempt < MAX_VERSION_ATTEMPTS) {
          continue;
        }
        var rejected = results.find(function (r) { return r.status === "rejected"; });
        if (rejected) throw rejected.reason;

        if (doneBytes !== totalBytes) {
          throw new Error("文件字节校验失败 (" + doneBytes + "/" + totalBytes + ")");
        }

        if (writable) {
          if (typeof writable.truncate === "function") await writable.truncate(totalBytes);
          if (typeof writable.close === "function") await writable.close();
          if (spool) {
            if (cancelled) throw new Error("__CANCELLED__");
            delivery = new AbortController();
            await saveTelegramDownloadSpool(spool, opts.fileName || "download", delivery.signal);
          }
          if (onProgress) onProgress({ loaded: totalBytes, total: totalBytes, percent: 100, speedBps: ewmaBps, etaSeconds: 0, cooldownSec: 0, activeLanes: 0, status: "done" });
          return { ok: true, blob: null, size: totalBytes, lanes: maxWorkers, etag: meta.etag, alignedChunkSize: hasAlignedChunk ? segSize : 0 };
        }

        var finalBlob = new Blob(parts, { type: meta.contentType });
        parts = null;
        if (autoSave) triggerBlobSave(finalBlob, opts.fileName || "download");
        if (onProgress) onProgress({ loaded: totalBytes, total: totalBytes, percent: 100, speedBps: ewmaBps, etaSeconds: 0, cooldownSec: 0, activeLanes: 0, status: "done" });
        return { ok: true, blob: finalBlob, size: totalBytes, lanes: maxWorkers, etag: meta.etag, alignedChunkSize: hasAlignedChunk ? segSize : 0 };
      }
      throw new Error("文件在下载期间多次变更，请重新下载");
    }

    var promise = run().finally(async function () {
      if (spool) {
        await spool.writer.abort().catch(function () {});
        await spool.remove();
      }
    });
    return {
      promise: promise,
      pause: function () {
        if (cancelled || paused || delivery) return;
        paused = true;
        abortAllInFlight();
      },
      resume: function () {
        if (cancelled || !paused) return;
        paused = false;
        wakePaused();
      },
      cancel: function () {
        if (cancelled) return;
        cancelled = true;
        paused = false;
        if (delivery) delivery.abort();
        abortAllInFlight();
        wakePaused();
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
      var hoveredLink = null;
      var focusedLink = null;

      function getCurrentLink() {
        for (var j = 0; j < links.length; j++) {
          var ac = links[j].getAttribute("aria-current");
          if (ac && ac !== "false") return links[j];
        }
        return null;
      }

      function positionPill() {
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
          positionPill();
        });
        link.addEventListener("focus", function () {
          focusedLink = link;
          positionPill();
        });
        link.addEventListener("blur", function () {
          focusedLink = null;
          positionPill();
        });
      });
      nav.addEventListener("pointerleave", function () {
        hoveredLink = null;
        positionPill();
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
    resolveDownloadSegmentSize: resolveDownloadSegmentSize,
    downloadResumable: downloadResumable,
    prepareResumableDownload: prepareResumableDownload,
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
