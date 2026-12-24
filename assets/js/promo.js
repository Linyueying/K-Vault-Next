// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
// 宣传页独有的渐进增强；首屏视图继续由静态 HTML / CSS 提供。
// 一个经典脚本，不额外引入首屏请求；所有组件状态都留在各自的闭包内。
(function () {
  "use strict";

  function mountPromo(root) {
    const hero = root.querySelector(".hero");
    const scene = hero?.querySelector("#heroNetwork");
    const photoCards = Array.from(scene?.querySelectorAll(".hero-photo") ?? []);
    const stageDots = Array.from(hero?.querySelectorAll("#heroStageDots .hero-stage-dot") ?? []);
    void hydrateShowPhotos(photoCards);

    const preference = window.matchMedia("(prefers-reduced-motion: no-preference)");
    const motion = { get matches() { return !preference.matches || root.documentElement.dataset.perf === "low"; } };
    root.documentElement.toggleAttribute("data-promo-static", motion.matches);
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    const settlePhotos = scene && mountPhotoScene(scene, photoCards, stageDots, motion, finePointer);
    const rotators = hero && mountHeroRotators(hero, motion);
    const hubEl = root.querySelector("#backendHub");
    const hub = hubEl && mountProviderHub(hubEl, motion);

    const showcase = root.querySelector("#showcase");
    const revealAll = showcase && mountShowcaseReveal(showcase, motion);
    function syncMotion() {
      root.documentElement.toggleAttribute("data-promo-static", motion.matches);
      if (motion.matches) {
        hub?.stop();
        rotators?.stop();
        settlePhotos?.();
        revealAll?.();
      } else {
        rotators?.start();
        hub?.start();
      }
    }
    preference.addEventListener("change", syncMotion);
    new MutationObserver(syncMotion).observe(root.documentElement, { attributes: true, attributeFilter: ["data-perf"] });
    mountThemeFallback(root.querySelector("[data-theme-toggle]"));
    hydrateBrand(root);
  }

  // 仅加载公开 Show；不接入登录会话或工作台数据。
  async function loadShowWorks(limit) {
    const works = new Map();
    let next = null;
    for (let page = 0; page < 3 && works.size < limit; page++) {
      try {
        const query = next === null ? "" : "?before=" + next;
        const response = await fetch("/api/show" + query, {
          headers: { "Accept": "application/json" },
          signal: AbortSignal.timeout(3500)
        });
        if (!response.ok) break;

        const data = await response.json();
        if (data?.disabled || data?.settings?.enabled === false) return;
        if (!Array.isArray(data?.items)) break;

        for (const item of data.items) {
          if (!item || (item.kind !== "image" && item.kind !== "video")) continue;
          if (typeof item.src !== "string" || !item.src.startsWith("/file/")) continue;
          const url = new URL(item.src, location.origin);
          if (url.origin !== location.origin || !url.pathname.startsWith("/file/") || url.pathname === "/file/") continue;
          if (!works.has(url.href)) {
            const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "Show 作品";
            works.set(url.href, { src: url.href, kind: item.kind, title });
          }
          if (works.size === limit) break;
        }

        if (!Number.isSafeInteger(data.next) || data.next <= 0 || (next !== null && data.next >= next)) break;
        next = data.next;
      } catch {
        break;
      }
    }
    return works.values();
  }

  function renderShowWork(photo, work) {
    const frame = photo.querySelector(".hero-photo__frame");
    const caption = photo.querySelector(".hero-photo__caption span");
    const fallback = frame?.querySelector("img");
    if (!fallback || !caption) return;
    const fallbackTitle = caption.textContent;
    const fallbackLabel = photo.getAttribute("aria-label");
    const isVideo = work.kind === "video";
    const media = photo.ownerDocument.createElement(isVideo ? "video" : "img");

    if (isVideo) {
      media.muted = true;
      media.playsInline = true;
      media.preload = "metadata";
      media.setAttribute("aria-hidden", "true");
      frame.append(media);
      media.style.opacity = "0";
    } else {
      media.alt = work.title;
      media.decoding = "async";
    }

    media.addEventListener(isVideo ? "loadeddata" : "load", () => {
      if (isVideo) media.style.opacity = "1";
      frame.replaceChildren(media);
      caption.textContent = work.title;
      photo.setAttribute("aria-label", (photo.dataset.slot === "center" ? "居中展示：" : "点击置中突出展示：") + work.title);
    }, { once: true });
    media.addEventListener("error", () => {
      frame.replaceChildren(fallback);
      caption.textContent = fallbackTitle;
      photo.setAttribute("aria-label", fallbackLabel);
    }, { once: true });
    media.src = work.src;
  }

  async function hydrateShowPhotos(photos) {
    if (location.protocol === "file:" || !photos.length) return;
    const works = await loadShowWorks(photos.length);
    if (!works) return;
    let index = 0;
    for (const work of works) renderShowWork(photos[index++], work);
  }

  function mountPhotoScene(stage, photoCards, stageDots, motion, finePointer) {
    const SLOT_TILT = { center: 0, tl: -5.5, tr: 5.5, bl: 4.5, br: -4.5 };
    const SLOT_DEPTH = { center: 0.42, tl: -0.9, tr: 0.9, bl: -0.75, br: 0.75 };
    const activeAnims = new Map();
    let parTargetX = 0;
    let parTargetY = 0;

    function cancelCardAnims(el) {
      const prev = activeAnims.get(el);
      if (prev) {
        prev.forEach((anim) => anim.cancel());
        activeAnims.delete(el);
      }
      el.classList.remove("is-flipping-in", "is-flipping-out");
    }

    function syncPhotoMeta() {
      photoCards.forEach((card) => {
        const title = card.querySelector(".hero-photo__caption span")?.textContent || "作品";
        const isCenter = card.dataset.slot === "center";
        card.setAttribute("aria-label", isCenter ? ("居中展示：" + title + "，再次点击进入 Show 浏览") : ("点击置中突出展示：" + title));
        if (isCenter) {
          const id = card.dataset.photoId;
          stageDots.forEach((dot) => {
            const selected = dot.dataset.focusPhoto === id;
            dot.classList.toggle("is-active", selected);
            dot.setAttribute("aria-pressed", String(selected));
          });
        }
      });
    }

    function swapToCenter(targetCard) {
      if (!targetCard || targetCard.dataset.slot === "center") return;
      const currentCenter = photoCards.find((c) => c.dataset.slot === "center");
      if (!currentCenter) return;

      const fromTargetSlot = targetCard.dataset.slot;
      const fromCenterSlot = currentCenter.dataset.slot;

      if (motion.matches || typeof targetCard.animate !== "function") {
        targetCard.dataset.slot = "center";
        currentCenter.dataset.slot = fromTargetSlot;
        syncPhotoMeta();
        return;
      }

      // 1. First：在取消旧动画前读取当前真实屏幕位置，支持高频连点无缝打断
      const targetAnimating = activeAnims.has(targetCard);
      const centerAnimating = activeAnims.has(currentCenter);
      const firstTarget = targetCard.getBoundingClientRect();
      const firstCenter = currentCenter.getBoundingClientRect();
      const firstTargetW = targetAnimating ? firstTarget.width : targetCard.offsetWidth;
      const firstTargetH = targetAnimating ? firstTarget.height : targetCard.offsetHeight;
      const firstCenterW = centerAnimating ? firstCenter.width : currentCenter.offsetWidth;
      const firstCenterH = centerAnimating ? firstCenter.height : currentCenter.offsetHeight;

      // 2. 清理旧动画与层级类，再切换槽位
      cancelCardAnims(targetCard);
      cancelCardAnims(currentCenter);

      targetCard.dataset.slot = "center";
      currentCenter.dataset.slot = fromTargetSlot;
      syncPhotoMeta();

      // 3. Last：读取新槽位几何信息
      const lastTarget = targetCard.getBoundingClientRect();
      const lastCenter = currentCenter.getBoundingClientRect();
      const lastTargetW = Math.max(targetCard.offsetWidth, 1);
      const lastTargetH = Math.max(targetCard.offsetHeight, 1);
      const lastCenterW = Math.max(currentCenter.offsetWidth, 1);
      const lastCenterH = Math.max(currentCenter.offsetHeight, 1);

      const pairs = [
        {
          el: targetCard,
          role: "in",
          first: firstTarget,
          last: lastTarget,
          sx: firstTargetW / lastTargetW,
          sy: firstTargetH / lastTargetH,
          fromTilt: SLOT_TILT[fromTargetSlot] || 0,
          toTilt: SLOT_TILT.center,
          toDepth: SLOT_DEPTH.center
        },
        {
          el: currentCenter,
          role: "out",
          first: firstCenter,
          last: lastCenter,
          sx: firstCenterW / lastCenterW,
          sy: firstCenterH / lastCenterH,
          fromTilt: SLOT_TILT[fromCenterSlot] || 0,
          toTilt: SLOT_TILT[fromTargetSlot] || 0,
          toDepth: SLOT_DEPTH[fromTargetSlot] || 0
        }
      ];

      // 4. Invert & Play：严格区分前/后景层级（in: z-10 / out: z-6）+ 同步 GPU 运动模糊
      const DURATION = 440;
      pairs.forEach(({ el, role, first, last, sx, sy, fromTilt, toTilt, toDepth }) => {
        const isIn = role === "in";
        const endX = finePointer.matches ? parTargetX * toDepth : 0;
        const endY = finePointer.matches ? parTargetY * toDepth : 0;
        const dx = (first.left + first.width / 2) - (last.left + last.width / 2) + endX;
        const dy = (first.top + first.height / 2) - (last.top + last.height / 2) + endY;

        el.classList.add(isIn ? "is-flipping-in" : "is-flipping-out");

        const moveAnim = el.animate(
          [
            { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)}) rotate(${fromTilt}deg)` },
            { transform: `translate3d(${endX.toFixed(1)}px, ${endY.toFixed(1)}px, 0) scale(1, 1) rotate(${toTilt}deg)` }
          ],
          {
            duration: DURATION,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "none"
          }
        );

        // 速度匹配运动模糊（linear 时间轴精确对齐 cubic-bezier(0.22, 1, 0.36, 1) 的峰值速度区间 t≈20%，落位时完全锐利）
        const blurFrames = isIn
          ? [
              { filter: "blur(0px)", offset: 0 },
              { filter: "blur(4.5px)", offset: 0.2 },
              { filter: "blur(1.8px)", offset: 0.48 },
              { filter: "blur(0px)", offset: 1 }
            ]
          : [
              { filter: "blur(0px)", opacity: 1, offset: 0 },
              { filter: "blur(6px)", opacity: 0.85, offset: 0.2 },
              { filter: "blur(2.4px)", opacity: 0.94, offset: 0.48 },
              { filter: "blur(0px)", opacity: 1, offset: 1 }
            ];

        const blurAnim = el.animate(blurFrames, {
          duration: DURATION,
          easing: "linear",
          fill: "none"
        });

        const group = [moveAnim, blurAnim];
        activeAnims.set(el, group);

        const cleanup = () => {
          if (activeAnims.get(el) === group) {
            activeAnims.delete(el);
            el.classList.remove("is-flipping-in", "is-flipping-out");
          }
        };
        moveAnim.addEventListener("finish", cleanup, { once: true });
        moveAnim.addEventListener("cancel", cleanup, { once: true });
      });
    }

    photoCards.forEach((card) => {
      card.addEventListener("click", (event) => {
        if (card.dataset.slot !== "center") {
          event.preventDefault();
          swapToCenter(card);
        }
      });
    });

    stageDots.forEach((dot) => {
      dot.setAttribute("aria-pressed", String(dot.classList.contains("is-active")));
      dot.addEventListener("click", () => {
        const card = photoCards.find((c) => c.dataset.photoId === dot.dataset.focusPhoto);
        if (card) swapToCenter(card);
      });
    });

    let parRaf = 0;
    if (finePointer.matches) {
      const flushParallax = () => {
        parRaf = 0;
        stage.style.setProperty("--par-x", parTargetX.toFixed(2) + "px");
        stage.style.setProperty("--par-y", parTargetY.toFixed(2) + "px");
      };
      stage.addEventListener("pointermove", (event) => {
        if (motion.matches) return;
        const rect = stage.getBoundingClientRect();
        parTargetX = (((event.clientX - rect.left) / rect.width) - 0.5) * 18;
        parTargetY = (((event.clientY - rect.top) / rect.height) - 0.5) * 14;
        if (!parRaf) parRaf = requestAnimationFrame(flushParallax);
      }, { passive: true });
      stage.addEventListener("pointerleave", () => {
        if (motion.matches) return;
        parTargetX = 0;
        parTargetY = 0;
        if (!parRaf) parRaf = requestAnimationFrame(flushParallax);
      }, { passive: true });
    }
    // The slots have already been committed. Drop only in-flight effects, not
    // the user's selected photo or its link.
    return () => {
      cancelAnimationFrame(parRaf);
      parRaf = parTargetX = parTargetY = 0;
      stage.style.removeProperty("--par-x");
      stage.style.removeProperty("--par-y");
      photoCards.forEach(cancelCardAnims);
    };
  }

  function mountHeroRotators(hero, motion) {
    const wordPill = hero.querySelector("#heroWordPill");
    const storageDock = hero.querySelector("#storageDock");
    const page = hero.ownerDocument;
    const wordItems = Array.from(wordPill?.querySelectorAll("#heroWordTrack .hero-word-pill__item") ?? []);
    const storageChips = Array.from(storageDock?.querySelectorAll(".storage-chip") ?? []);
    const storageDetail = storageDock?.querySelector("#storageDockDetail");
    let wordIdx = 0;
    let storageIdx = 0;
    let storagePaused = false;
    let wordTimer = null;
    let storageTimer = null;
    let detailTimer = null;

    function settleDetail() {
      clearTimeout(detailTimer);
      detailTimer = null;
      storageDetail.textContent = storageChips[storageIdx].dataset.detail || "";
      storageDetail.classList.remove("is-fading");
    }

    function rotateList(items, current, next, onActive) {
      const prevEl = items[current];
      const nextEl = items[next];
      items.forEach((el) => {
        if (el !== prevEl && el !== nextEl) el.classList.remove("is-active", "is-exit");
      });
      prevEl.classList.remove("is-active");
      prevEl.classList.add("is-exit");
      nextEl.classList.remove("is-exit");
      nextEl.classList.add("is-active");
      if (onActive) onActive(nextEl, next);
      setTimeout(() => prevEl.classList.remove("is-exit"), 560);
    }

    function stepWord() {
      const next = (wordIdx + 1) % wordItems.length;
      rotateList(wordItems, wordIdx, next, (el) => {
        wordPill.dataset.tone = el.dataset.tone;
      });
      wordIdx = next;
    }

    function activateStorage(idx) {
      storageIdx = idx;
      const activeChip = storageChips[idx];
      storageChips.forEach((chip, i) => {
        const on = i === idx;
        chip.classList.toggle("is-active", on);
        chip.setAttribute("aria-pressed", String(on));
      });
      if (storageDetail && activeChip) {
        clearTimeout(detailTimer);
        if (motion.matches) { settleDetail(); return; }
        storageDetail.classList.add("is-fading");
        detailTimer = setTimeout(settleDetail, 140);
      }
    }

    function stop() {
      clearInterval(wordTimer);
      clearInterval(storageTimer);
      if (motion.matches && detailTimer !== null) settleDetail();
    }

    function start() {
      stop();
      if (motion.matches) return;
      if (wordItems.length) wordTimer = setInterval(stepWord, 2600);
      if (storageChips.length) storageTimer = setInterval(() => {
        if (!storagePaused) activateStorage((storageIdx + 1) % storageChips.length);
      }, 3400);
    }

    wordPill?.addEventListener("click", () => {
      if (!wordItems.length) return;
      stepWord();
      start();
    });
    storageChips.forEach((chip, idx) => {
      chip.addEventListener("click", () => {
        activateStorage(idx);
        start();
      });
    });
    if (storageDock) {
      storageDock.addEventListener("pointerenter", () => { storagePaused = true; });
      storageDock.addEventListener("pointerleave", () => { storagePaused = false; });
    }
    page.addEventListener("visibilitychange", () => {
      if (page.hidden) {
        stop();
      } else {
        start();
      }
    });
    start();
    return { start, stop };
  }

  function mountProviderHub(hubEl, motion) {
    const page = hubEl.ownerDocument;
    const hubNodes = Array.from(hubEl.querySelectorAll(".hub-node"));
    const hubWires = Array.from(hubEl.querySelectorAll("[data-wire]"));
    const hubRouteTitle = hubEl.querySelector("#hubRouteTitle");
    const hubRouteTag = hubEl.querySelector("#hubRouteTag");
    let hubIdx = 0;
    let hubPaused = false;
    let hubInView = true;
    let hubTimer = null;

    function activateHub(idx) {
      if (!hubNodes.length) return;
      hubIdx = idx % hubNodes.length;
      const activeNode = hubNodes[hubIdx];
      const provider = activeNode.dataset.hubProvider;

      hubNodes.forEach((node, i) => {
        const on = i === hubIdx;
        node.classList.toggle("is-active", on);
        node.setAttribute("aria-pressed", String(on));
      });
      hubWires.forEach((wire) => {
        wire.classList.toggle("is-active", wire.dataset.wire === provider);
      });
      if (hubRouteTitle) hubRouteTitle.textContent = activeNode.dataset.hubRoute || "";
      if (hubRouteTag) hubRouteTag.textContent = activeNode.dataset.hubTag || "";
    }

    function stop() {
      clearInterval(hubTimer);
    }

    function start() {
      stop();
      if (motion.matches || !hubNodes.length) return;
      hubTimer = setInterval(() => {
        if (!hubPaused && hubInView && !page.hidden) {
          activateHub((hubIdx + 1) % hubNodes.length);
        }
      }, 2800);
    }

    hubNodes.forEach((node, idx) => {
      node.addEventListener("click", () => {
        activateHub(idx);
        start();
      });
    });
    hubEl.addEventListener("pointerenter", () => { hubPaused = true; });
    hubEl.addEventListener("pointerleave", () => { hubPaused = false; });

    if ("IntersectionObserver" in window) {
      new IntersectionObserver((entries) => {
        hubInView = Boolean(entries[0]?.isIntersecting);
      }, { threshold: 0.1 }).observe(hubEl);
    }

    activateHub(0);
    start();
    return { start, stop };
  }

  function mountShowcaseReveal(showcase, motion) {
    if ("IntersectionObserver" in window && !motion.matches) {
      const observer = new IntersectionObserver((entries) => {
        entries.forEach(({ isIntersecting, target }) => {
          if (!isIntersecting) return;
          observer.unobserve(target);
          target.classList.replace("is-awaiting", "is-entering");
        });
      });
      showcase.querySelectorAll(".promo-card").forEach((card) => {
        if (card.getBoundingClientRect().top < window.innerHeight) return;
        card.classList.add("is-awaiting");
        observer.observe(card);
        card.addEventListener("focusin", () => {
          observer.unobserve(card);
          card.classList.remove("is-awaiting", "is-entering");
        }, { once: true });
      });
      return () => {
        observer.disconnect();
        showcase.querySelectorAll(".promo-card").forEach(card => card.classList.remove("is-awaiting", "is-entering"));
      };
    }
  }

  function mountThemeFallback(themeButton) {
    if (!window.ThemeManager && themeButton) {
      themeButton.addEventListener("click", () => {
        const root = themeButton.ownerDocument.documentElement;
        const dark = root.dataset.theme !== "dark";
        root.dataset.theme = dark ? "dark" : "light";
        root.style.colorScheme = root.dataset.theme;
        themeButton.setAttribute("aria-label", dark ? "切换到亮色模式" : "切换到夜间模式");
      });
    }
  }

  function hydrateBrand(root) {
    if (location.protocol === "file:") return;

    fetch("/api/site-branding", { headers: { "Accept": "application/json" } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || !data.siteName) return;
        root.querySelectorAll("[data-brand-name]").forEach(function (el) {
          el.textContent = data.siteName;
        });
      })
      .catch(function () { /* 品牌接口失败不阻塞首页 */ });
  }

  mountPromo(document);
})();

// The standalone promo stays public. This is form/link presentation only; the
// workspace verifies actual capabilities again when a visitor follows a link.
(function () {
  const options = new URLSearchParams(location.search);
  const login = document.querySelector('[data-promo-login]');
  const receive = document.querySelector('[data-promo-receive]');
  const upload = document.querySelector('[data-promo-upload]');
  let target = '/';
  const from = options.get('from');
  if (from && from[0] === '/' && from[1] !== '/' && !from.includes('\\')) {
    try {
      const url = new URL(from, location.origin);
      if (url.origin === location.origin) {
        const path = url.pathname.replace(/\/+$/, '');
        if (['', '/index', '/index.html'].includes(path)) {
          target = '/' + url.search + url.hash;
        } else if (['/admin', '/admin.html', '/upload', '/upload.html'].includes(path) ||
          (path.startsWith('/admin/') && !/\.[a-z0-9]+$/i.test(decodeURIComponent(path)))) {
          // These addresses enter the same workspace after authentication.
          target = url.pathname + url.search + url.hash;
        }
      }
    } catch { /* Fallback to the workspace root. */ }
  }
  if (login instanceof HTMLAnchorElement) {
    login.href = '/login.html?redirect=' + encodeURIComponent(target);
    if (options.get('upload') === 'public') {
      login.href = '/?upload=1';
      login.textContent = '进入公开上传';
    }
  }
  if (receive instanceof HTMLTemplateElement && options.get('receive') === '1') {
    receive.replaceWith(receive.content);
  }
  if (upload instanceof HTMLTemplateElement && options.get('upload') === 'guest') {
    upload.replaceWith(upload.content);
  }
})();
