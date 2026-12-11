      /* 1. Show 实时作品回填（非 file: 协议时拉取 /api/show 替换默认封面，并同步下方画幅） */
      (async function () {
        "use strict";

        if (location.protocol === "file:") return;

        const photos = Array.from(document.querySelectorAll(".hero-photo"));
        const works = new Map();
        let next = null;
        for (let page = 0; page < 3 && works.size < photos.length; page++) {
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
              if (works.size === photos.length) break;
            }

            if (!Number.isSafeInteger(data.next) || data.next <= 0 || (next !== null && data.next >= next)) break;
            next = data.next;
          } catch {
            break;
          }
        }

        let index = 0;
        for (const work of works.values()) {
          const photoIndex = index++;
          const photo = photos[photoIndex];
          const frame = photo.querySelector(".hero-photo__frame");
          const caption = photo.querySelector(".hero-photo__caption span");
          const fallback = frame.querySelector("img");
          const fallbackTitle = caption.textContent;
          const fallbackLabel = photo.getAttribute("aria-label");
          const isVideo = work.kind === "video";
          const media = document.createElement(isVideo ? "video" : "img");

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
      })();

      /* 2. Hero 照片高帧率 GPU 合成置中切换 + 微视差 + 关键词/存储高亮 + 虚拟分片动画 */
      (function () {
        "use strict";

        const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
        const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");

        /* ---- A. Hero 照片高帧率 WAAPI FLIP 置中切换（分层防重叠 + 速度匹配运动模糊） ---- */
        const stage = document.getElementById("heroNetwork");
        const photoCards = Array.from(stage.querySelectorAll(".hero-photo"));
        const stageDots = Array.from(document.querySelectorAll("#heroStageDots .hero-stage-dot"));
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
              stageDots.forEach((dot) => dot.classList.toggle("is-active", dot.dataset.focusPhoto === id));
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
          dot.addEventListener("click", () => {
            const card = photoCards.find((c) => c.dataset.photoId === dot.dataset.focusPhoto);
            if (card) swapToCenter(card);
          });
        });

        if (finePointer.matches && !motion.matches) {
          let parRaf = 0;
          const flushParallax = () => {
            parRaf = 0;
            stage.style.setProperty("--par-x", parTargetX.toFixed(2) + "px");
            stage.style.setProperty("--par-y", parTargetY.toFixed(2) + "px");
          };
          stage.addEventListener("pointermove", (event) => {
            const rect = stage.getBoundingClientRect();
            parTargetX = (((event.clientX - rect.left) / rect.width) - 0.5) * 18;
            parTargetY = (((event.clientY - rect.top) / rect.height) - 0.5) * 14;
            if (!parRaf) parRaf = requestAnimationFrame(flushParallax);
          }, { passive: true });
          stage.addEventListener("pointerleave", () => {
            parTargetX = 0;
            parTargetY = 0;
            if (!parRaf) parRaf = requestAnimationFrame(flushParallax);
          }, { passive: true });
        }

        /* ---- B. Chrome 风格关键词轮换 + 底部存储方式轻柔高亮轮换 ---- */
        const wordPill = document.getElementById("heroWordPill");
        const wordItems = Array.from(document.querySelectorAll("#heroWordTrack .hero-word-pill__item"));
        const storageDock = document.getElementById("storageDock");
        const storageChips = Array.from(document.querySelectorAll("#storageDock .storage-chip"));
        const storageDetail = document.getElementById("storageDockDetail");
        let wordIdx = 0;
        let storageIdx = 0;
        let storagePaused = false;
        let wordTimer = null;
        let storageTimer = null;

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
            storageDetail.classList.add("is-fading");
            setTimeout(() => {
              storageDetail.textContent = activeChip.dataset.detail || "";
              storageDetail.classList.remove("is-fading");
            }, 140);
          }
        }

        function startRotators() {
          clearInterval(wordTimer);
          clearInterval(storageTimer);
          if (motion.matches) return;
          wordTimer = setInterval(stepWord, 2600);
          storageTimer = setInterval(() => {
            if (!storagePaused) activateStorage((storageIdx + 1) % storageChips.length);
          }, 3400);
        }

        wordPill.addEventListener("click", () => {
          stepWord();
          startRotators();
        });
        storageChips.forEach((chip, idx) => {
          chip.addEventListener("click", () => {
            activateStorage(idx);
            startRotators();
          });
        });
        if (storageDock) {
          storageDock.addEventListener("pointerenter", () => { storagePaused = true; });
          storageDock.addEventListener("pointerleave", () => { storagePaused = false; });
        }
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) {
            clearInterval(wordTimer);
            clearInterval(storageTimer);
          } else {
            startRotators();
          }
        });
        startRotators();

        /* ---- C. 多存储后端 ↔ K-Vault-Next 聚合连线交互动画 ---- */
        const hubEl = document.getElementById("backendHub");
        const hubNodes = Array.from(hubEl.querySelectorAll(".hub-node"));
        const hubWires = Array.from(hubEl.querySelectorAll("[data-wire]"));
        const hubRouteTitle = document.getElementById("hubRouteTitle");
        const hubRouteTag = document.getElementById("hubRouteTag");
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

        function startHubCycle() {
          clearInterval(hubTimer);
          if (motion.matches) return;
          hubTimer = setInterval(() => {
            if (!hubPaused && hubInView && !document.hidden) {
              activateHub((hubIdx + 1) % hubNodes.length);
            }
          }, 2800);
        }

        hubNodes.forEach((node, idx) => {
          node.addEventListener("click", () => {
            activateHub(idx);
            startHubCycle();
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
        startHubCycle();

        motion.addEventListener("change", (event) => {
          if (event.matches) {
            clearInterval(hubTimer);
            clearInterval(wordTimer);
            clearInterval(storageTimer);
          } else {
            startRotators();
            startHubCycle();
          }
        });

        /* ---- D. 卡片视口入场（顶部液态玻璃导航已统一由 app-core.js 接管） ---- */

        if ("IntersectionObserver" in window && !motion.matches) {
          const observer = new IntersectionObserver((entries) => {
            entries.forEach(({ isIntersecting, target }) => {
              if (!isIntersecting) return;
              observer.unobserve(target);
              target.classList.replace("is-awaiting", "is-entering");
            });
          });
          document.querySelectorAll(".promo-card").forEach((card) => {
            if (card.getBoundingClientRect().top < window.innerHeight) return;
            card.classList.add("is-awaiting");
            observer.observe(card);
            card.addEventListener("focusin", () => {
              observer.unobserve(card);
              card.classList.remove("is-awaiting", "is-entering");
            }, { once: true });
          });
        }

        if (!window.ThemeManager) {
          const themeButton = document.querySelector("[data-theme-toggle]");
          themeButton.addEventListener("click", () => {
            const root = document.documentElement;
            const dark = root.dataset.theme !== "dark";
            root.dataset.theme = dark ? "dark" : "light";
            root.style.colorScheme = root.dataset.theme;
            themeButton.setAttribute("aria-label", dark ? "切换到亮色模式" : "切换到夜间模式");
          });
        }
      })();

      /* 3. 站点品牌回填 */
      (function () {
        "use strict";

        if (location.protocol === "file:") return;

        fetch("/api/site-branding", { headers: { "Accept": "application/json" } })
          .then(function (res) { return res.ok ? res.json() : null; })
          .then(function (data) {
            if (!data || !data.siteName) return;
            document.querySelectorAll("[data-brand-name]").forEach(function (el) {
              el.textContent = data.siteName;
            });
          })
          .catch(function () { /* 品牌接口失败不阻塞首页 */ });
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
