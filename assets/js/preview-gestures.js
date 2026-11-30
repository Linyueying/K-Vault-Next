(function (global) {
  "use strict";

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  function fitRect(rect, width, height) {
    if (!width || !height) return rect;
    const factor = Math.min(rect.width / width, rect.height / height);
    const w = width * factor;
    const h = height * factor;
    return { left: rect.left + (rect.width - w) / 2, top: rect.top + (rect.height - h) / 2, width: w, height: h };
  }

  function supportsMotion() {
    return !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      document.documentElement.dataset.perf !== "low";
  }

  function attach(surface, image, { swipe, changed } = {}) {
    const aborter = new AbortController();
    const opts = { signal: aborter.signal };
    const points = new Map();
    let scale = 1, x = 0, y = 0, frame = 0, paintedScale = 1;
    let start = null, rect = null, pinched = false, lastTap = null;

    function paint() {
      frame = 0;
      image.style.transform = `translate3d(${x}px,${y}px,0) scale(${scale})`;
      if (paintedScale !== scale) {
        paintedScale = scale;
        surface.classList.toggle("ql-zoomed", scale > 1);
        changed?.(scale);
      }
    }

    function update(next, point, move = {}) {
      rect ||= surface.getBoundingClientRect();
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const target = point || center;
      const nextScale = clamp(next, 1, 6);
      const ratio = nextScale / scale;
      const fit = fitRect(rect, image.naturalWidth, image.naturalHeight);
      const maxX = Math.max(0, (fit.width * nextScale - rect.width) / 2);
      const maxY = Math.max(0, (fit.height * nextScale - rect.height) / 2);
      x = clamp(target.x - center.x - (target.x - center.x - x) * ratio + (move.x || 0), -maxX, maxX);
      y = clamp(target.y - center.y - (target.y - center.y - y) * ratio + (move.y || 0), -maxY, maxY);
      scale = nextScale;
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function toggle(point) { update(scale > 1 ? 1 : 2.5, point); }

    surface.addEventListener("pointerdown", event => {
      if (event.button !== 0 || points.size > 1 || event.target.closest("button, a")) return;
      if (!points.size) {
        rect = surface.getBoundingClientRect();
        start = { x: event.clientX, y: event.clientY, time: event.timeStamp };
        pinched = false;
      } else {
        pinched = true;
      }
      points.set(event.pointerId, { x: event.clientX, y: event.clientY });
      surface.setPointerCapture(event.pointerId);
    }, opts);
    surface.addEventListener("pointermove", event => {
      const previous = points.get(event.pointerId);
      if (!previous) return;
      const current = { x: event.clientX, y: event.clientY };
      const other = [...points.entries()].find(([id]) => id !== event.pointerId)?.[1];
      if (other) {
        const from = midpoint(previous, other);
        const to = midpoint(current, other);
        update(scale * distance(current, other) / Math.max(1, distance(previous, other)), from,
          { x: to.x - from.x, y: to.y - from.y });
      } else if (scale > 1) {
        update(scale, null, { x: current.x - previous.x, y: current.y - previous.y });
      }
      points.set(event.pointerId, current);
    }, opts);

    function end(event) {
      if (!points.delete(event.pointerId) || points.size || !start) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (event.type === "pointerup" && !pinched) {
        if (event.pointerType === "touch" && Math.hypot(dx, dy) < 9) {
          const point = { x: event.clientX, y: event.clientY };
          if (lastTap && event.timeStamp - lastTap.time < 320 && distance(lastTap, point) < 28) {
            lastTap = null;
            toggle(point);
          } else {
            lastTap = { ...point, time: event.timeStamp };
          }
        } else if (scale === 1 && event.pointerType !== "mouse") {
          const threshold = event.timeStamp - start.time < 320 ? 46 : 84;
          if (Math.abs(dx) > Math.max(threshold, Math.abs(dy) * 1.3)) swipe?.(dx < 0 ? "next" : "previous");
          else if (dy > Math.max(threshold, Math.abs(dx) * 1.3)) swipe?.("close");
        }
      }
      start = null;
    }
    surface.addEventListener("pointerup", end, opts);
    surface.addEventListener("pointercancel", end, opts);
    surface.addEventListener("lostpointercapture", end, opts);
    surface.addEventListener("dblclick", event => {
      if (event.pointerType !== "touch" && !event.sourceCapabilities?.firesTouchEvents) {
        toggle({ x: event.clientX, y: event.clientY });
      }
    }, opts);
    surface.addEventListener("wheel", event => {
      if (!event.ctrlKey && !event.metaKey && event.deltaX && !event.deltaY) return;
      event.preventDefault();
      rect = surface.getBoundingClientRect();
      update(scale * Math.exp(-event.deltaY * (event.deltaMode ? .045 : .0025)),
        { x: event.clientX, y: event.clientY });
    }, { ...opts, passive: false });
    global.addEventListener("resize", () => {
      rect = null;
      update(scale);
    }, opts);

    return {
      zoom(step) { rect = null; update(step === 0 ? 1 : scale * step); },
      dispose() {
        aborter.abort();
        if (frame) cancelAnimationFrame(frame);
        surface.classList.remove("ql-zoomed");
      },
    };
  }

  global.KVaultPreviewGestures = { attach, fitRect, supportsMotion };
})(window);
