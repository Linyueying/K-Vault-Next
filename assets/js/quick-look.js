(function () {
  "use strict";

  const gestures = window.KVaultPreviewGestures;
  const images = /\.(?:avif|gif|ico|jpe?g|jfif|png|webp|bmp|svg)$/i;
  const icons = {
    close: "xmark", previous: "chevron-left", next: "chevron-right", copy: "link",
    download: "arrow-down", out: "minus", reset: "expand", in: "plus",
  };
  let active;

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

  function safeUrl(input) {
    if (typeof input !== "string" || !input.trim()) return null;
    try {
      const url = new URL(input, location.href);
      return /^https?:$/.test(url.protocol) ? url : null;
    } catch {
      return null;
    }
  }

  function previewHref(item) {
    const params = new URLSearchParams({ url: item.url, title: item.name, embed: "1", quickLook: "1" });
    if (item.size > 0) params.set("size", String(item.size));
    return "/preview.html?" + params;
  }

  function open(items, index, source, describe = item => item) {
    if (!items.length || !items[index]) return;
    if (active) active.destroy();
    active = create(items.slice(), index, source, describe);
  }

  function create(items, index, source, describe) {
    const aborter = new AbortController();
    const listen = { signal: aborter.signal };
    const originIndex = index;
    const focused = document.activeElement;
    const trigger = source instanceof Element ? source : focused;
    const sourceImage = trigger?.matches?.("img") ? trigger :
      trigger?.querySelector?.("[data-ql-thumb], img");
    const dialog = document.createElement("dialog");
    dialog.className = "ql-dialog";
    dialog.setAttribute("aria-labelledby", "ql-title");
    dialog.innerHTML = `
      <section class="ql-panel" tabindex="-1">
        <header class="ql-bar">
          <span class="ql-grip" aria-hidden="true"></span>
          <div class="ql-heading" aria-live="polite">
            <h2 id="ql-title" class="ql-title"></h2>
            <span class="ql-meta"></span>
          </div>
          <span class="ql-count" aria-hidden="true"></span>
        </header>
        <main class="ql-stage"></main>
        <footer class="ql-footer">
          <div class="ql-zoom-tools" hidden></div>
        </footer>
        <div class="ql-feedback" role="status" hidden></div>
      </section>`;

    const find = selector => dialog.querySelector(selector);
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
    const downloadLink = document.createElement("a");
    downloadLink.className = "ql-button ql-button--primary";
    downloadLink.dataset.action = "download-link";
    downloadLink.setAttribute("aria-label", "下载");
    downloadLink.title = "下载";
    downloadLink.append(...Array.from(download.children, child => child.cloneNode(true)));
    const zoomOut = button("out", "缩小");
    const zoomReset = button("reset", "还原缩放");
    const zoomIn = button("in", "放大");
    zoomReset.classList.add("ql-zoom-value");
    zoomReset.textContent = "100%";
    zoomTools.append(zoomOut, zoomReset, zoomIn);
    bar.insertBefore(previous, title.parentElement);
    bar.append(next, close);
    download.classList.add("ql-button--primary");
    footer.append(copy, download, downloadLink);
    previous.hidden = next.hidden = items.length < 2;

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
      const node = document.querySelector(`[data-ql-key="${CSS.escape(String(key))}"] img`);
      return node?.naturalWidth ? node : null;
    }

    function fly(reverse) {
      if (!gestures.supportsMotion() || !dialog.animate) return null;
      const thumbnail = thumbnailFor(index);
      if (!thumbnail) return null;
      const start = thumbnail.getBoundingClientRect();
      if (start.width < 8 || start.height < 8 || start.bottom < 0 || start.top > innerHeight) return null;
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

    function reveal(node, loading, direction) {
      loading.hidden = true;
      if (direction && gestures.supportsMotion() && node.animate) {
        node.animate([{ opacity: 0, transform: `translateX(${direction * 14}px)` }, { opacity: 1, transform: "translateX(0)" }],
          { duration: 190, easing: "cubic-bezier(.2,.8,.25,1)" });
      }
    }

    function load(direction = 0) {
      flight?.cancel();
      release();
      const revision = ++generation;
      current = describe(items[index]);
      title.textContent = current.name;
      title.title = current.name;
      const ext = current.name.includes(".") ? current.name.split(".").pop().toUpperCase() : "";
      meta.textContent = [ext, current.size > 0 ? KVault.formatBytes(current.size) : ""].filter(Boolean).join(" · ");
      count.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : "";
      previous.disabled = index === 0;
      next.disabled = index === items.length - 1;
      clearTimeout(feedbackTimer);
      feedback.hidden = true;
      copy.hidden = !current.copyUrl;
      const directDownload = safeUrl(current.downloadUrl);
      download.hidden = !current.download || Boolean(directDownload);
      downloadLink.hidden = !directDownload;
      if (directDownload) {
        downloadLink.href = directDownload.href;
        downloadLink.download = current.name;
      } else {
        downloadLink.removeAttribute("href");
      }
      const noActions = copy.hidden && download.hidden && downloadLink.hidden;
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

    function action(value) {
      if (closing) return false;
      if (value === "close") {
        dismiss();
      } else if (value === "previous" || value === "next") {
        const direction = value === "next" ? 1 : -1;
        if (!items[index + direction]) return false;
        index += direction;
        const focusedAction = document.activeElement?.dataset.action;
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
      } else if (value === "download" || value === "download-link") {
        if (value === "download") current.download?.();
        else current.onDownload?.();
        if (KVault.detectInAppBrowser?.()) dismiss();
      } else {
        return false;
      }
      return true;
    }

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
        const value = event.target.closest("[data-action]")?.dataset.action;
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
      if (event.key !== "Escape" && event.target.closest("input, textarea, select, [contenteditable]")) return;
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
    return { destroy };
  }

  window.KVaultQuickLook = { open, close: () => active?.destroy() };
})();
