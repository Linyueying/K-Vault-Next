// @ts-check
/// <reference path="../../types/quick-look-globals.d.ts" />
(function () {
  "use strict";

  /**
   * 速览项（admin-files.js / index.js / share.html 的 describe 回调使用此形状）。
   * size 保留 KV 元数据中的数字字符串；download 的返回值不被消费，可由调用方返回 Promise。
   * 复制按钮依赖非空 copyUrl；下载按钮依赖 download 回调或合法的 HTTP(S) downloadUrl，回调优先。
   * @typedef {{
   *   key?: string, url: string, name: string, size?: string|number,
   *   nativeImage?: boolean, useStoredThumbnail?: boolean,
   *   copyUrl?: string, downloadUrl?: string, download?: () => void, mayPlay?: () => boolean
   * }} QuickLookItem
   */

  /**
   * 手势门面（preview-gestures.js 的 KVaultPreviewGesturesApi；attach 的 options 见 QuickLookGestureOptions）。
   * @typedef {{
   *   attach: (surface: HTMLElement, image: HTMLImageElement, options?: QuickLookGestureOptions) => {zoom: (step: number) => void, dispose: () => void},
   *   fitRect: (rect: DOMRect, width: number, height: number) => {left: number, top: number, width: number, height: number},
   *   supportsMotion: () => boolean
   * }} QuickLookGesturesApi
   */

  /**
   * attach() 的可选回调（preview-gestures.js 的 GestureOptions：swipe 只在手势结束时触发，方向只取 next/previous/close）。
   * @typedef {{
   *   swipe?: (direction: "next"|"previous"|"close") => void,
   *   changed?: (scale: number) => void
   * }} QuickLookGestureOptions
   */

  /**
   * @typedef {{ name: string, source: () => string }} TrackChoice
   */

  /**
   * 对外挂载的速览入口。
   * @typedef {{
   *   open: (items: Array<any>, index: number, source: Element|null, describe?: (item: any) => QuickLookItem) => void,
   *   tracksFor: (reader: Document) => TrackChoice[],
   *   close: () => void
   * }} QuickLookApi
   */

  // 三个入口都先执行 preview-gestures.js；断言不改变已有的手势对象读取。
  // KVault 由仅供类型检查的 .d.ts 声明，仍在每次调用时解析原有裸全局标识符。
  const gestures = /** @type {Window & {KVaultPreviewGestures?: QuickLookGesturesApi}} */ (window).KVaultPreviewGestures;
  const images = /\.(?:avif|gif|ico|jpe?g|jfif|pjpeg|pjp|apng|png|webp|bmp|svg)$/i;
  const icons = {
    close: "xmark", previous: "chevron-left", next: "chevron-right", copy: "link",
    download: "arrow-down", out: "minus", reset: "expand", in: "plus",
  };
  /** @type {{destroy: () => void, tracksFor: (reader: Document) => TrackChoice[]}|null|undefined} */
  let active;

  /**
   * 造一个速览工具栏按钮（out 用文字减号，其余用 Font Awesome 图标）。
   * @param {string} action - 按钮动作名
   * @param {string} label - 无障碍标签与悬停提示
   * @param {boolean} [showLabel] - 是否同时显示文字标签
   * @returns {HTMLButtonElement}
   */
  function button(action, label, showLabel = false) {
    const element = document.createElement("button");
    element.className = "ql-button";
    element.type = "button";
    element.dataset.action = action;
    element.setAttribute("aria-label", label);
    element.title = label;
    const icon = document.createElement(action === "out" ? "span" : "i");
    icon.className = action === "out" ? "ql-glyph" : "fas fa-" + icons[action];
    if (action === "out") icon.textContent = "−";
    icon.setAttribute("aria-hidden", "true");
    element.appendChild(icon);
    if (showLabel) {
      const text = document.createElement("span");
      text.className = "ql-button__label";
      text.textContent = label;
      element.appendChild(text);
    }
    return element;
  }

  /**
   * 只接受 http(s) 地址（相对地址按当前页解析；其余一律返回 null）。
   * @param {unknown} input - 待校验的地址
   * @returns {URL|null}
   */
  function safeUrl(input) {
    if (typeof input !== "string" || !input.trim()) return null;
    try {
      const url = new URL(input, location.href);
      return /^https?:$/.test(url.protocol) ? url : null;
    } catch {
      return null;
    }
  }

  /**
   * 拼 iframe 预览地址（preview.html 嵌入模式 + 速览标记；有大小时带上 size）。
   * @param {QuickLookItem} item - 速览项
   * @returns {string}
   */
  function previewHref(item) {
    const params = new URLSearchParams({ url: item.url, title: item.name, embed: "1", quickLook: "1" });
    // > 原本就会对数字字符串作数值比较；断言只满足 tsc，不添加运行时转换。
    if (/** @type {number} */ (item.size) > 0) params.set("size", String(item.size));
    return "/preview.html?" + params;
  }

  /**
   * 打开速览（已有实例先销毁；空列表或越界下标直接返回）。
   * @param {Array<any>} items - 原始列表项
   * @param {number} index - 打开第几项
   * @param {Element|null} source - 触发元素（用于取缩略图与失焦回位）
   * @param {(item: any) => QuickLookItem} [describe] - 原始项到速览项的映射，默认恒等
   * @returns {void}
   */
  function open(items, index, source, describe = item => item) {
    if (!items.length || !items[index]) return;
    if (active) active.destroy();
    active = create(items.slice(), index, source, describe);
  }

  /**
   * 建一个速览实例（dialog + 手势 + 键盘 + 拖拽关闭；返回 destroy 供 open/close 调用）。
   * @param {Array<any>} items - 原始列表项（已切片副本）
   * @param {number} index - 打开第几项
   * @param {Element|null} source - 触发元素
   * @param {(item: any) => QuickLookItem} describe - 原始项到速览项的映射
   * @returns {{destroy: () => void, tracksFor: (reader: Document) => TrackChoice[]}}
   */
  function create(items, index, source, describe) {
    const aborter = new AbortController();
    const listen = { signal: aborter.signal };
    const originIndex = index;
    const focused = document.activeElement;
    const trigger = source instanceof Element ? source : focused;
    // 现有入口的缩略图是 img；[data-ql-thumb] 是兼容选择器，缺少触发元素时结果可为 undefined。
    const sourceImage = /** @type {HTMLImageElement|null|undefined} */ (trigger?.matches?.("img") ? trigger :
      trigger?.querySelector?.("[data-ql-thumb], img"));
    const dialog = document.createElement("dialog");
    dialog.className = "ql-dialog";
    dialog.setAttribute("aria-labelledby", "ql-title");
    dialog.innerHTML = `
      <section class="ql-panel" tabindex="-1">
        <header class="ql-bar">
          <span class="ql-grip" aria-hidden="true"></span>
          <span class="ql-mark" aria-hidden="true"><i></i></span>
          <div class="ql-heading" aria-live="polite">
            <h2 id="ql-title" class="ql-title"></h2>
            <span class="ql-meta"></span>
          </div>
          <div class="ql-pager"><span class="ql-count" aria-hidden="true"></span></div>
        </header>
        <main class="ql-stage"></main>
        <footer class="ql-footer">
          <div class="ql-zoom-tools" hidden></div>
          <div class="ql-actions"></div>
        </footer>
        <div class="ql-feedback" role="status" hidden></div>
      </section>`;

    // 所有使用的选择器均对应上方固定模板中的 HTMLElement，断言不改变查询结果。
    /** @param {string} selector */
    const find = selector => /** @type {HTMLElement} */ (dialog.querySelector(selector));
    const panel = find(".ql-panel");
    const bar = find(".ql-bar");
    const title = find(".ql-title");
    const meta = find(".ql-meta");
    const count = find(".ql-count");
    const stage = find(".ql-stage");
    const footer = find(".ql-footer");
    const feedback = find(".ql-feedback");
    const zoomTools = find(".ql-zoom-tools");
    const previous = button("previous", "上一个文件");
    const next = button("next", "下一个文件");
    const close = button("close", "关闭预览");
    const copy = button("copy", "复制直链", true);
    const download = button("download", "下载", true);
    const zoomOut = button("out", "缩小");
    const zoomReset = button("reset", "还原缩放");
    const zoomIn = button("in", "放大");
    zoomReset.classList.add("ql-zoom-value");
    zoomReset.textContent = "100%";
    zoomTools.append(zoomOut, zoomReset, zoomIn);
    find(".ql-pager").prepend(previous);
    find(".ql-pager").append(next);
    find(".ql-pager").hidden = items.length < 2;
    bar.append(close);
    download.classList.add("ql-button--primary");
    find(".ql-actions").append(copy, download);

    let closing = false, content, frame, image, thumbnail, zoom, current, flight, painted, dragFrame = 0;
    let generation = 0, feedbackTimer = 0;

    function releaseThumbnail() {
      if (!thumbnail) return;
      thumbnail.onload = thumbnail.onerror = null;
      thumbnail.removeAttribute("src");
      thumbnail.remove();
      thumbnail = null;
    }

    function release() {
      releaseThumbnail();
      zoom?.dispose();
      zoom = null;
      if (frame) {
        frame.remove();
        frame = null;
      }
      if (image) {
        image.onload = image.onerror = null;
        image.removeAttribute("src");
        image = null;
      }
      content?.remove();
      content = null;
    }

    function thumbnailFor(itemIndex) {
      if (itemIndex === originIndex && sourceImage?.isConnected && sourceImage.naturalWidth) return sourceImage;
      const key = current?.key;
      if (!key) return null;
      // 选择器末尾即 img，转换断言图片元素（同一值）。
      const node = /** @type {HTMLImageElement|null} */ (document.querySelector(`[data-ql-key="${CSS.escape(String(key))}"] img`));
      return node?.naturalWidth ? node : null;
    }

    /**
     * 飞入 / 飞出动画（无动画偏好或缩略图太小 / 在视口外时直接返回 null）。
     * @param {boolean} reverse - 是否反向（关闭时）
     * @returns {Animation|null}
     */
    function fly(reverse) {
      if (!gestures.supportsMotion() || !dialog.animate) return null;
      const thumbnail = thumbnailFor(index);
      if (!thumbnail || thumbnail.hidden || thumbnail.closest("[inert]")) return null;
      const start = thumbnail.getBoundingClientRect();
      if (start.width < 8 || start.height < 8 || start.bottom <= 0 || start.top >= innerHeight || start.right <= 0 || start.left >= innerWidth) return null;
      const target = gestures.fitRect(stage.getBoundingClientRect(), image?.naturalWidth || thumbnail.naturalWidth,
        image?.naturalHeight || thumbnail.naturalHeight);
      if (target.width < 8 || target.height < 8) return null;
      const ghost = document.createElement("img");
      ghost.className = "ql-flight";
      ghost.alt = "";
      ghost.setAttribute("aria-hidden", "true");
      ghost.referrerPolicy = "no-referrer";
      ghost.src = thumbnail.currentSrc || thumbnail.src;
      ghost.style.width = target.width + "px";
      ghost.style.height = target.height + "px";
      dialog.appendChild(ghost);
      const keys = [
        { transform: `translate(${start.left}px,${start.top}px) scale(${start.width / target.width},${start.height / target.height})`, opacity: 1, borderRadius: "12px" },
        { transform: `translate(${target.left}px,${target.top}px)`, opacity: reverse ? .16 : 0, borderRadius: "12px" },
      ];
      const animation = ghost.animate(reverse ? keys.reverse() : keys, {
        duration: reverse ? 190 : 270, easing: "cubic-bezier(.2,.8,.25,1)", fill: "both",
      });
      animation.finished.catch(() => {}).finally(() => ghost.remove());
      return animation;
    }

    /**
     * 显示已加载内容（隐藏加载态；有方向时做 14px 横向淡入）。
     * @param {HTMLElement} node - 已加载的内容节点
     * @param {HTMLElement} loading - 加载态节点
     * @param {number} direction - 切换方向（-1/0/1）
     * @returns {void}
     */
    function reveal(node, loading, direction) {
      loading.hidden = true;
      if (direction && gestures.supportsMotion() && node.animate) {
        node.animate([{ opacity: 0, transform: `translateX(${direction * 14}px)` }, { opacity: 1, transform: "translateX(0)" }],
          { duration: 190, easing: "cubic-bezier(.2,.8,.25,1)" });
      }
    }

    /**
     * 加载当前项（原图走 img + 手势缩放，其余走 preview.html iframe；地址非法时只留提示）。
     * @param {number} [direction] - 切换方向（-1/0/1），默认 0
     * @returns {void}
     */
    function load(direction = 0) {
      flight?.cancel();
      release();
      const revision = ++generation;
      current = describe(items[index]);
      find(".ql-mark i").className = KVault.fileIconClass(current.name);
      title.textContent = current.name;
      title.title = current.name;
      const ext = current.name.includes(".") ? current.name.split(".").pop().toUpperCase() : "";
      // 与 previewHref 相同，保留 > 对数字字符串的原有隐式转换。
      meta.textContent = [ext, /** @type {number} */ (current.size) > 0 ? KVault.formatBytes(current.size) : ""].filter(Boolean).join(" · ");
      count.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : "";
      previous.disabled = index === 0;
      next.disabled = index === items.length - 1;
      clearTimeout(feedbackTimer);
      feedback.hidden = true;
      copy.hidden = !current.copyUrl;
      download.hidden = typeof current.download !== "function" && !safeUrl(current.downloadUrl);
      const noActions = copy.hidden && download.hidden;
      find(".ql-actions").hidden = noActions;
      zoomTools.hidden = true;
      zoomOut.disabled = zoomReset.disabled = true;
      zoomIn.disabled = false;
      zoomReset.textContent = "100%";
      footer.hidden = noActions && !current.nativeImage;

      content = document.createElement("div");
      content.className = "ql-content";
      const loading = document.createElement("div");
      loading.className = "ql-loading";
      loading.setAttribute("role", "status");
      loading.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>正在加载预览</span>';
      content.appendChild(loading);
      stage.appendChild(content);
      const stillCurrent = () => generation === revision && !closing;
      const sourceUrl = safeUrl(current.url);

      function showFrame() {
        releaseThumbnail();
        zoom?.dispose();
        zoom = null;
        image?.parentElement?.remove();
        image = null;
        zoomTools.hidden = true;
        footer.hidden = noActions;
        const reader = document.createElement("iframe");
        frame = reader;
        reader.className = "ql-frame";
        reader.title = current.name;
        reader.referrerPolicy = "no-referrer";
        reader.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-forms allow-modals allow-downloads");
        reader.setAttribute("allow", "fullscreen; autoplay; clipboard-write; encrypted-media");
        reader.addEventListener("load", () => {
          if (!stillCurrent()) return;
          reveal(reader, loading, direction);
        }, { once: true });
        reader.src = previewHref(current);
        content.insertBefore(reader, loading);
      }

      if (!sourceUrl) {
        loading.textContent = "该地址无法预览";
        return;
      }
      if (!current.nativeImage || !images.test(current.name)) {
        showFrame();
        return;
      }
      const surface = document.createElement("div");
      surface.className = "ql-image-surface";
      image = document.createElement("img");
      image.className = "ql-image";
      image.alt = current.name;
      image.decoding = "async";
      image.draggable = false;
      image.referrerPolicy = "no-referrer";
      const full = image;
      surface.appendChild(full);
      content.insertBefore(surface, loading);
      if (current.useStoredThumbnail && sourceUrl.origin === location.origin &&
          sourceUrl.pathname.startsWith("/file/") && !sourceUrl.search) {
        thumbnail = document.createElement("img");
        thumbnail.className = "ql-thumb";
        thumbnail.alt = "";
        thumbnail.onload = () => {
          if (stillCurrent()) loading.dataset.thumbnail = "ready";
        };
        thumbnail.onerror = releaseThumbnail;
        surface.insertBefore(thumbnail, full);
        thumbnail.src = KVault.thumbUrl(sourceUrl.href) + "?thumbOnly=1";
      }
      full.onload = () => {
        if (!stillCurrent()) return;
        releaseThumbnail();
        reveal(surface, loading, direction);
        zoomTools.hidden = footer.hidden = false;
        zoom = gestures.attach(surface, full, { swipe: action, changed(scale) {
          zoomReset.textContent = Math.round(scale * 100) + "%";
          zoomOut.disabled = zoomReset.disabled = scale <= 1;
          zoomIn.disabled = scale >= 6;
        } });
      };
      full.onerror = () => {
        if (stillCurrent()) showFrame();
      };
      full.src = sourceUrl.href;
    }

    /**
     * 执行一个速览动作（关闭 / 上一 / 下一 / 缩放 / 复制直链 / 下载；未知动作返回 false）。
     * @param {string} value - 动作名
     * @returns {boolean}
     */
    function action(value) {
      if (closing) return false;
      if (value === "close") {
        dismiss();
      } else if (value === "previous" || value === "next") {
        const direction = value === "next" ? 1 : -1;
        if (!items[index + direction]) return false;
        index += direction;
        // 当前页面使用 HTML 焦点目标；保留原有空值处理及 dataset 读取。
        const focusedAction = /** @type {HTMLElement|null} */ (document.activeElement)?.dataset.action;
        load(direction);
        if ((focusedAction === "previous" && previous.disabled) || (focusedAction === "next" && next.disabled)) close.focus();
      } else if (value === "in" || value === "out" || value === "reset") {
        if (!zoom) return false;
        zoom.zoom({ in: 1.35, out: 1 / 1.35, reset: 0 }[value]);
      } else if (value === "copy") {
        const item = current;
        KVault.copy(item.copyUrl).then(success => {
          if (closing || current !== item) return;
          feedback.hidden = false;
          feedback.textContent = success ? "直链已复制" : "无法复制直链";
          clearTimeout(feedbackTimer);
          feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 1800);
        });
      } else if (value === "download") {
        const item = current;
        const target = safeUrl(item.downloadUrl);
        if (typeof item.download !== "function" && !target) return false;
        // Dismiss synchronously so feedback and picker remain tied to the same
        // gesture. A legacy URL must never override the supplied adapter.
        destroy();
        if (typeof item.download === "function") item.download();
        else KVault.scheduleDownload({ url: target.href, fileName: item.name, size: item.size });
      } else {
        return false;
      }
      return true;
    }

    /**
     * 同步销毁实例（关 dialog、清定时器与监听、焦点回到触发元素）。
     * @returns {void}
     */
    function destroy() {
      closing = true;
      release();
      painted?.cancel();
      flight?.cancel();
      if (dragFrame) cancelAnimationFrame(dragFrame);
      clearTimeout(feedbackTimer);
      aborter.abort();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (active?.destroy === destroy) active = null;
      if (focused instanceof HTMLElement && focused !== document.body && focused.isConnected) focused.focus({ preventScroll: true });
      else if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    /**
     * 带淡出动画的关闭（无动画偏好时直接销毁）。
     * @returns {void}
     */
    function dismiss() {
      closing = true;
      dialog.dataset.state = "closing";
      if (!gestures.supportsMotion() || !panel.animate) { destroy(); return; }
      flight?.cancel();
      flight = fly(true);
      painted?.cancel();
      const transform = getComputedStyle(panel).transform;
      painted = panel.animate([
        { opacity: 1, transform },
        { opacity: 0, transform: flight ? transform : "translateY(14px) scale(.975)" },
      ], { duration: 190, easing: "ease-out", fill: "both" });
      painted.finished.catch(() => {}).then(() => { if (dialog.isConnected) destroy(); });
    }

    dialog.addEventListener("click", event => {
      if (event.target === dialog) action("close");
      else {
        // DOM 点击目标为元素；仅断言，保留原有 closest 调用和可选链位置。
        const value = /** @type {HTMLElement|null} */ ((/** @type {Element} */ (event.target)).closest("[data-action]"))?.dataset.action;
        if (value) action(value);
      }
    }, listen);
    dialog.addEventListener("close", destroy, listen);
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      action("close");
    }, listen);
    dialog.addEventListener("keydown", event => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      // DOM 键盘目标为元素；保持 Escape 短路和原有 closest 调用。
      if (event.key !== "Escape" && (/** @type {Element} */ (event.target)).closest("input, textarea, select, [contenteditable]")) return;
      const value = { Escape: "close", ArrowLeft: "previous", ArrowRight: "next", "+": "in", "=": "in", "-": "out", "0": "reset" }[event.key];
      if (value && action(value)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, listen);
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || !frame || event.source !== frame.contentWindow ||
          event.data?.type !== "kvault-quick-look") return;
      if (["close", "next", "previous"].includes(event.data.action)) action(event.data.action);
    }, listen);

    const grip = find(".ql-grip");
    let drag = null;
    grip.addEventListener("pointerdown", event => {
      if (closing || drag || event.button !== 0) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, delta: 0, time: event.timeStamp };
      grip.setPointerCapture(event.pointerId);
    }, listen);
    grip.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      const currentDrag = drag;
      drag.delta = Math.max(0, event.clientY - drag.y);
      if (!gestures.supportsMotion() || Math.abs(event.clientX - drag.x) > drag.delta) return;
      if (!dragFrame) dragFrame = requestAnimationFrame(() => {
        dragFrame = 0;
        if (drag === currentDrag) panel.style.transform = `translateY(${currentDrag.delta}px)`;
      });
    }, listen);
    function finishDrag(event) {
      if (drag?.id !== event.pointerId) return;
      const threshold = event.timeStamp - drag.time < 280 ? 48 : 104;
      const dx = event.clientX - drag.x;
      if (event.type === "pointerup" && Math.abs(dx) > Math.max(threshold, drag.delta * 1.3)) {
        action(dx < 0 ? "next" : "previous");
      } else if (event.type === "pointerup" && drag.delta > threshold) {
        action("close");
      } else if (drag.delta && panel.animate && gestures.supportsMotion()) {
        painted = panel.animate([{ transform: panel.style.transform }, { transform: "translateY(0)" }],
          { duration: 190, easing: "cubic-bezier(.2,.8,.25,1)" });
      }
      panel.style.transform = "";
      drag = null;
    }
    grip.addEventListener("pointerup", finishDrag, listen);
    grip.addEventListener("pointercancel", finishDrag, listen);
    grip.addEventListener("lostpointercapture", finishDrag, listen);

    document.body.appendChild(dialog);
    dialog.showModal();
    close.focus({ preventScroll: true });
    load();
    dialog.getBoundingClientRect();
    dialog.dataset.state = "open";
    flight = fly(false);
    if (gestures.supportsMotion() && panel.animate) {
      painted = panel.animate([
        { opacity: 0, transform: flight ? "none" : "translateY(12px) scale(.98)" },
        { opacity: 1, transform: "none" },
      ], { duration: 230, easing: "cubic-bezier(.2,.8,.25,1)" });
    }
    return { destroy, tracksFor };

    /**
     * 只返回本次速览中已有的同源候选，不枚举目录，也不把相邻文件的密码写进 iframe 地址。
     * 选中后仍使用各自原本的文件流地址；切换、关闭或权限变化后旧引用作废。
     * @param {Document} reader - 仅允许正在展示的预览文档查询
     * @returns {TrackChoice[]}
     */
    function tracksFor(reader) {
      const revision = generation;
      const isCurrent = () => !closing && generation === revision && reader && reader === frame?.contentDocument &&
        /^\/preview(?:\.html)?\/?$/.test(reader.location.pathname) && /\.m4s$/i.test(current.name);
      if (!isCurrent()) return [];
      const choices = [];
      for (const [i, row] of items.entries()) {
        if (i === index) continue;
        const item = describe(row);
        if (!/\.(m4s|m4a|aac|mp3|wav|ogg|opus|flac|mp4|m4v|webm)$/i.test(item.name)) continue;
        const source = () => {
          if (!isCurrent() || item.mayPlay?.() === false) return "";
          const url = safeUrl(item.url);
          return url?.origin === location.origin && /^\/file\/.+/.test(url.pathname) ? url.href : "";
        };
        if (source()) choices.push({ name: item.name, source });
      }
      return choices;
    }
  }

  (/** @type {Window & {KVaultQuickLook?: QuickLookApi}} */ (window)).KVaultQuickLook = {
    open, close: () => active?.destroy(), tracksFor: reader => active?.tracksFor(reader) || [],
  };
})();
