/**
 * K-Vault-Next · Index ("Chronicle Atelier")
 * Vanilla JS controller for the redesigned home console.
 */
(function () {
  "use strict";

  var KV = window.KVault || {};
  var REDUCED_MOTION =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var STORAGE_META = [
    { key: "telegram", name: "Telegram", icon: "fab fa-telegram" },
    { key: "r2", name: "Cloudflare R2", icon: "fas fa-cloud" },
    { key: "s3", name: "S3 兼容存储", icon: "fas fa-database" },
    { key: "discord", name: "Discord", icon: "fab fa-discord" },
    { key: "huggingface", name: "HuggingFace", icon: "fas fa-robot" },
    { key: "webdav", name: "WebDAV 挂载", icon: "fas fa-network-wired" },
    { key: "github", name: "GitHub", icon: "fab fa-github" },
  ];

  var SERVICE_META = [
    { key: "guest", title: "访客上传", desc: "允许未登录访客按限额上传文件" },
    { key: "airdrop", title: "隔空投送", desc: "临时房间与连接码跨设备快传" },
    { key: "show", title: "公开影展", desc: "在 /show 展示精选公开影像" },
    { key: "webdav", title: "WebDAV 服务端", desc: "通过 /dav 挂载为本地网络磁盘" },
    { key: "mcp", title: "MCP 协议接口", desc: "向 AI Agent 开放工具调用能力" },
    { key: "thumb", title: "图片缩略图", desc: "自动生成与缓存列表轻量预览图" },
  ];

  var NAV_COMMANDS = [
    { title: "上传文件", group: "工作台", icon: "fas fa-arrow-up-from-bracket", href: "/upload.html", keywords: "upload shangchuan" },
    { title: "隔空投送", group: "快传", icon: "fas fa-tower-broadcast", href: "/upload.html#airdrop", keywords: "airdrop gekong" },
    { title: "文件管理", group: "后台", icon: "fas fa-folder-open", href: "/admin/files", keywords: "files admin guanli" },
    { title: "分享链接管理", group: "后台", icon: "fas fa-share-nodes", href: "/admin/shares", keywords: "shares fenxiang" },
    { title: "存储节点配置", group: "后台", icon: "fas fa-server", href: "/admin/storage", keywords: "storage r2 s3 telegram" },
    { title: "系统与运行时设置", group: "后台", icon: "fas fa-sliders", href: "/admin/system", keywords: "system settings shezhi" },
    { title: "传输与离线记录", group: "后台", icon: "fas fa-clock-rotate-left", href: "/admin/transfers", keywords: "transfers jilu" },
    { title: "回收站", group: "后台", icon: "fas fa-trash-can", href: "/admin/trash", keywords: "trash huishouzhan" },
    { title: "端到端加密保险库", group: "安全", icon: "fas fa-vault", href: "/vault.html", keywords: "vault baoxianku e2ee" },
    { title: "公开影像展", group: "展示", icon: "fas fa-images", href: "/show", keywords: "show gallery yingzhan" },
    { title: "WebDAV 挂载指南", group: "协议", icon: "fas fa-hard-drive", href: "/webdav.html", keywords: "webdav dav" },
    { title: "产品展示页", group: "介绍", icon: "fas fa-compass", href: "/promo.html", keywords: "promo" },
  ];

  var state = {
    files: [],
    filter: "all",
    stats: {
      total: 0,
      byType: { image: 0, video: 0, audio: 0, document: 0 },
      byStorage: {},
    },
    status: null,
    settings: null,
    sharesCount: 0,
    trashCount: 0,
    paletteOpen: false,
    paletteIndex: 0,
    paletteItems: [],
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeText(str) {
    return KV.escapeHtml ? KV.escapeHtml(str) : String(str == null ? "" : str);
  }

  function formatSize(bytes) {
    if (KV.formatBytes) return KV.formatBytes(Number(bytes) || 0);
    return (Number(bytes) || 0) + " B";
  }

  function relativeTime(ts) {
    var n = Number(ts);
    if (!n) return "刚刚";
    if (n < 1e12) n *= 1000;
    var diff = Math.max(0, Date.now() - n);
    var min = Math.floor(diff / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return min + " 分钟前";
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + " 小时前";
    var day = Math.floor(hr / 24);
    if (day < 30) return day + " 天前";
    var d = new Date(n);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function toast(msg, type) {
    if (KV.showToast) {
      KV.showToast(msg, type || "info");
    }
  }

  function fetchJSON(url, opts) {
    if (KV.fetchJSON) return KV.fetchJSON(url, opts);
    return fetch(url, Object.assign({ credentials: "include" }, opts || {})).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  /* ========================================================================
     1. Live Clock & Editorial Greeting
     ======================================================================== */
  function updateClock() {
    var now = new Date();
    var hr = now.getHours();
    var greet = "夜深好";
    if (hr >= 5 && hr < 11) greet = "早安";
    else if (hr >= 11 && hr < 14) greet = "午安";
    else if (hr >= 14 && hr < 18) greet = "下午好";
    else if (hr >= 18 && hr < 23) greet = "晚上好";

    var greetEl = $("nxGreeting");
    if (greetEl) greetEl.textContent = greet;

    var clockEl = $("nxClock");
    if (clockEl) {
      var hh = String(now.getHours()).padStart(2, "0");
      var mm = String(now.getMinutes()).padStart(2, "0");
      var ss = String(now.getSeconds()).padStart(2, "0");
      clockEl.textContent = hh + ":" + mm + ":" + ss;
    }
  }

  /* ========================================================================
     2. Odometer / Count-Up Animation
     ======================================================================== */
  function animateNumber(el, target, duration) {
    if (!el) return;
    var end = Math.max(0, Math.round(Number(target) || 0));
    var start = Number(el.dataset.val || 0);
    el.dataset.val = String(end);

    if (REDUCED_MOTION || start === end) {
      el.textContent = end.toLocaleString();
      return;
    }

    var dur = duration || 780;
    var t0 = performance.now();
    function tick(now) {
      var p = Math.min(1, (now - t0) / dur);
      var eased = 1 - Math.pow(1 - p, 4);
      var cur = Math.round(start + (end - start) * eased);
      el.textContent = cur.toLocaleString();
      if (p < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  /* ========================================================================
     3. Animated SVG Telemetry Dial
     ======================================================================== */
  function renderDial() {
    var byType = state.stats.byType || { image: 0, video: 0, audio: 0, document: 0 };
    var total = Math.max(0, Number(state.stats.total) || 0);
    var sum = (byType.image || 0) + (byType.video || 0) + (byType.audio || 0) + (byType.document || 0);
    var denom = Math.max(1, sum);
    var circumference = 2 * Math.PI * 58; // r=58 -> ~364.42
    var gap = 5;

    var segments = [
      { key: "image", count: byType.image || 0 },
      { key: "video", count: byType.video || 0 },
      { key: "audio", count: byType.audio || 0 },
      { key: "document", count: byType.document || 0 },
    ];

    var activeCount = segments.filter(function (s) { return s.count > 0; }).length;
    var usable = Math.max(0, circumference - activeCount * gap);
    var offset = 0;

    segments.forEach(function (seg) {
      var arc = document.querySelector('[data-dial-arc="' + seg.key + '"]');
      var valEl = document.querySelector('[data-dial-val="' + seg.key + '"]');
      if (valEl) valEl.textContent = seg.count.toLocaleString();
      if (!arc) return;

      if (seg.count <= 0) {
        arc.style.setProperty("--nx-arc-len", "0");
        arc.style.setProperty("--nx-arc-off", "0");
        return;
      }
      var len = Math.max(6, (seg.count / denom) * usable);
      arc.style.setProperty("--nx-arc-len", len.toFixed(2));
      arc.style.setProperty("--nx-arc-off", (-offset).toFixed(2));
      offset += len + gap;
    });

    animateNumber($("nxDialTotal"), total, 900);
  }

  function bindDialInteractions() {
    var rows = document.querySelectorAll("[data-dial-legend]");
    var arcs = document.querySelectorAll("[data-dial-arc]");
    rows.forEach(function (row) {
      var key = row.getAttribute("data-dial-legend");
      row.addEventListener("mouseenter", function () {
        arcs.forEach(function (arc) {
          var match = arc.getAttribute("data-dial-arc") === key;
          arc.classList.toggle("is-focus", match);
          arc.classList.toggle("is-dim", !match);
        });
      });
      row.addEventListener("mouseleave", function () {
        arcs.forEach(function (arc) {
          arc.classList.remove("is-focus", "is-dim");
        });
      });
      row.addEventListener("click", function () {
        setFilter(key);
        var target = $("nxFilesSection");
        if (target) target.scrollIntoView({ behavior: REDUCED_MOTION ? "auto" : "smooth", block: "start" });
      });
    });
  }

  /* ========================================================================
     4. KPI Metrics & Storage Backends
     ======================================================================== */
  function countOnlineBackends(statusData) {
    if (!statusData) return { online: 0, configured: 0, total: STORAGE_META.length };
    var online = 0;
    var configured = 0;
    STORAGE_META.forEach(function (m) {
      var s = statusData[m.key];
      if (!s) return;
      if (s.connected) online += 1;
      if (s.configured || s.enabled) configured += 1;
    });
    return { online: online, configured: configured, total: STORAGE_META.length };
  }

  function renderKpis() {
    var total = Number(state.stats.total) || 0;
    var b = countOnlineBackends(state.status);
    var activeNodes = b.online || b.configured;

    animateNumber($("nxKpiFiles"), total, 820);
    animateNumber($("nxKpiNodes"), activeNodes, 700);
    animateNumber($("nxKpiShares"), state.sharesCount, 760);
    animateNumber($("nxKpiTrash"), state.trashCount, 760);

    var barFiles = $("nxBarFiles");
    var barNodes = $("nxBarNodes");
    var barShares = $("nxBarShares");
    var barTrash = $("nxBarTrash");

    if (barFiles) barFiles.style.setProperty("--nx-bar-w", total > 0 ? Math.min(100, 18 + Math.log10(total + 1) * 28) + "%" : "6%");
    if (barNodes) barNodes.style.setProperty("--nx-bar-w", Math.round((activeNodes / b.total) * 100) + "%");
    if (barShares) barShares.style.setProperty("--nx-bar-w", state.sharesCount > 0 ? Math.min(100, 20 + state.sharesCount * 8) + "%" : "6%");
    if (barTrash) barTrash.style.setProperty("--nx-bar-w", state.trashCount > 0 ? Math.min(100, 16 + state.trashCount * 6) + "%" : "4%");

    var nodeMeta = $("nxKpiNodesMeta");
    if (nodeMeta) nodeMeta.textContent = "共 " + b.total + " 种后端 · " + b.configured + " 已配置";

    var healthDot = $("nxHealthDot");
    var healthText = $("nxHealthText");
    if (healthDot && healthText) {
      if (activeNodes > 0) {
        healthDot.classList.remove("nx-status-tag__indicator--warn");
        healthText.textContent = activeNodes + " 个存储节点在线";
      } else {
        healthDot.classList.add("nx-status-tag__indicator--warn");
        healthText.textContent = "等待配置存储后端";
      }
    }
  }

  function renderStorageNodes() {
    var wrap = $("nxNodesList");
    if (!wrap) return;
    var byStorage = (state.stats && state.stats.byStorage) || {};
    var maxCount = 1;
    STORAGE_META.forEach(function (m) {
      var c = Number(byStorage[m.key] || 0);
      if (c > maxCount) maxCount = c;
    });

    wrap.innerHTML = STORAGE_META.map(function (m) {
      var info = (state.status && state.status[m.key]) || {};
      var count = Number(byStorage[m.key] || 0);
      var pct = count > 0 ? Math.max(6, Math.round((count / maxCount) * 100)) : 0;
      var pillClass = "nx-pill--off";
      var pillText = "未配置";
      if (info.connected) {
        pillClass = "nx-pill--ok";
        pillText = "在线";
      } else if (info.configured || info.enabled) {
        pillClass = "nx-pill--warn";
        pillText = "已配置";
      }
      var fillClass = count > 0 ? "nx-node-row__fill" : "nx-node-row__fill nx-node-row__fill--idle";
      return (
        '<div class="nx-node-row">' +
          '<div class="nx-node-row__icon"><i class="' + m.icon + '" aria-hidden="true"></i></div>' +
          '<div class="nx-node-row__main">' +
            '<div class="nx-node-row__top">' +
              '<span class="nx-node-row__name">' + escapeText(m.name) + '</span>' +
              '<span class="nx-node-row__count">' + count.toLocaleString() + ' 文件</span>' +
            '</div>' +
            '<div class="nx-node-row__bar"><div class="' + fillClass + '" data-bar-pct="' + pct + '"></div></div>' +
          '</div>' +
          '<span class="nx-pill ' + pillClass + '">' + pillText + '</span>' +
        '</div>'
      );
    }).join("");

    requestAnimationFrame(function () {
      wrap.querySelectorAll("[data-bar-pct]").forEach(function (el) {
        el.style.setProperty("--nx-bar-w", el.getAttribute("data-bar-pct") + "%");
      });
    });
  }

  /* ========================================================================
     5. Runtime Service Switches
     ======================================================================== */
  function renderSwitches() {
    var wrap = $("nxSwitchList");
    if (!wrap) return;
    var cfg = state.settings || {};

    wrap.innerHTML = SERVICE_META.map(function (s) {
      var group = cfg[s.key] || {};
      var on = Boolean(group.enabled);
      return (
        '<div class="nx-switch-row" data-switch-row="' + s.key + '">' +
          '<div class="nx-switch-row__info">' +
            '<span class="nx-switch-row__title">' + escapeText(s.title) + '</span>' +
            '<span class="nx-switch-row__desc">' + escapeText(s.desc) + '</span>' +
          '</div>' +
          '<button type="button" class="nx-toggle" role="switch" aria-checked="' + (on ? "true" : "false") + '" aria-label="切换' + escapeText(s.title) + '" data-switch-key="' + s.key + '">' +
            '<span class="nx-toggle__thumb"></span>' +
          '</button>' +
        '</div>'
      );
    }).join("");

    wrap.querySelectorAll("[data-switch-key]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        toggleService(btn.getAttribute("data-switch-key"), btn);
      });
    });
  }

  function toggleService(key, btn) {
    if (!state.settings || !btn || btn.disabled) return;
    var prev = Boolean(state.settings[key] && state.settings[key].enabled);
    var next = !prev;
    var row = document.querySelector('[data-switch-row="' + key + '"]');

    btn.disabled = true;
    btn.setAttribute("aria-checked", next ? "true" : "false");

    var payload = {};
    payload[key] = { enabled: next };

    fetchJSON("/api/manage/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(function (updated) {
        if (updated && updated[key]) {
          state.settings[key] = updated[key];
          btn.setAttribute("aria-checked", updated[key].enabled ? "true" : "false");
        } else if (state.settings[key]) {
          state.settings[key].enabled = next;
        }
        var meta = SERVICE_META.find(function (m) { return m.key === key; });
        toast((meta ? meta.title : key) + (next ? " 已开启" : " 已关闭"), "success");
      })
      .catch(function (err) {
        btn.setAttribute("aria-checked", prev ? "true" : "false");
        if (row) {
          row.classList.remove("is-error");
          void row.offsetWidth;
          row.classList.add("is-error");
          setTimeout(function () { row.classList.remove("is-error"); }, 600);
        }
        toast((err && err.message) || "保存设置失败", "error");
      })
      .finally(function () {
        btn.disabled = false;
      });
  }

  /* ========================================================================
     6. Recent Files Gallery & Elastic Sliding Filter Pill
     ======================================================================== */
  function fileIcon(type) {
    if (type === "video") return "fas fa-film";
    if (type === "audio") return "fas fa-music";
    if (type === "image") return "fas fa-image";
    return "fas fa-file-lines";
  }

  function updateTabPill() {
    var tabs = $("nxFilterTabs");
    var pill = $("nxTabsPill");
    if (!tabs || !pill) return;
    var active = tabs.querySelector(".nx-tab.is-active");
    if (!active) return;
    var left = active.offsetLeft;
    var width = active.offsetWidth;
    pill.style.width = width + "px";
    pill.style.transform = "translate3d(" + left + "px, 0, 0)";
  }

  function setFilter(nextFilter) {
    state.filter = nextFilter || "all";
    var tabs = document.querySelectorAll("#nxFilterTabs .nx-tab");
    tabs.forEach(function (t) {
      var match = t.getAttribute("data-filter") === state.filter;
      t.classList.toggle("is-active", match);
      t.setAttribute("aria-selected", match ? "true" : "false");
    });
    updateTabPill();
    renderFiles();
  }

  function renderFiles() {
    var grid = $("nxFilesGrid");
    if (!grid) return;

    var list = state.files.filter(function (item) {
      if (state.filter === "all") return true;
      var ft = (item.metadata && item.metadata.fileType) || "document";
      return ft === state.filter;
    }).slice(0, 8);

    if (!list.length) {
      grid.innerHTML =
        '<div class="nx-empty">' +
          '<i class="fas fa-inbox nx-empty__icon" aria-hidden="true"></i>' +
          '<div>当前分类暂无最近上传的文件</div>' +
        '</div>';
      return;
    }

    grid.innerHTML = list.map(function (item, idx) {
      var meta = item.metadata || {};
      var key = item.name || "";
      var displayName = meta.fileName || key;
      var fileType = meta.fileType || "document";
      var storage = meta.storageType || "telegram";
      var directPath = "/file/" + encodeURI(key);
      var fullUrl = window.location.origin + directPath;
      var thumb = KV.thumbUrl ? KV.thumbUrl(directPath) : directPath;
      var mediaHtml =
        fileType === "image"
          ? '<img class="nx-file-card__img" src="' + escapeText(thumb) + '" alt="' + escapeText(displayName) + '" loading="lazy" />'
          : '<i class="' + fileIcon(fileType) + ' nx-file-card__placeholder" aria-hidden="true"></i>';

      return (
        '<article class="nx-file-card" data-stagger-idx="' + idx + '">' +
          '<div class="nx-file-card__media">' +
            mediaHtml +
            '<span class="nx-file-card__badge">' + escapeText(storage) + '</span>' +
            '<div class="nx-file-card__actions">' +
              '<button type="button" class="nx-mini-btn" data-copy-url="' + escapeText(fullUrl) + '" title="复制直链" aria-label="复制直链"><i class="fas fa-link"></i></button>' +
              '<a class="nx-mini-btn" href="/preview.html?key=' + encodeURIComponent(key) + '" title="预览文件" aria-label="预览文件"><i class="fas fa-arrow-up-right-from-square"></i></a>' +
            '</div>' +
          '</div>' +
          '<div class="nx-file-card__body">' +
            '<div class="nx-file-card__name" title="' + escapeText(displayName) + '">' + escapeText(displayName) + '</div>' +
            '<div class="nx-file-card__meta">' +
              '<span>' + escapeText(formatSize(meta.fileSize)) + '</span>' +
              '<span>' + escapeText(relativeTime(meta.TimeStamp)) + '</span>' +
            '</div>' +
          '</div>' +
        '</article>'
      );
    }).join("");

    grid.querySelectorAll("[data-stagger-idx]").forEach(function (card) {
      var idx = Number(card.getAttribute("data-stagger-idx") || 0);
      card.style.setProperty("--nx-stagger", idx * 45 + "ms");
    });

    grid.querySelectorAll("[data-copy-url]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var url = btn.getAttribute("data-copy-url");
        var p = KV.copy ? KV.copy(url) : Promise.reject();
        Promise.resolve(p)
          .then(function () {
            btn.classList.add("is-copied");
            btn.innerHTML = '<i class="fas fa-check"></i>';
            toast("已复制文件直链", "success");
            setTimeout(function () {
              btn.classList.remove("is-copied");
              btn.innerHTML = '<i class="fas fa-link"></i>';
            }, 1400);
          })
          .catch(function () {
            toast("复制失败，请手动复制", "error");
          });
      });
    });
  }

  /* ========================================================================
     7. Theme Toggle with View Transitions Circular Ripple
     ======================================================================== */
  function syncThemeIcon() {
    var icon = $("nxThemeIcon");
    if (!icon || !window.ThemeManager) return;
    var isDark = window.ThemeManager.getTheme() === "dark";
    icon.className = isDark ? "fas fa-sun" : "fas fa-moon";
  }

  function handleThemeToggle(event) {
    if (!window.ThemeManager) return;
    var btn = event.currentTarget;
    var rect = btn.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var r = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );

    var root = document.documentElement;
    root.style.setProperty("--nx-ripple-x", x + "px");
    root.style.setProperty("--nx-ripple-y", y + "px");
    root.style.setProperty("--nx-ripple-r", Math.ceil(r) + "px");

    if (!REDUCED_MOTION && typeof document.startViewTransition === "function") {
      document.startViewTransition(function () {
        window.ThemeManager.toggleTheme();
        syncThemeIcon();
      });
    } else {
      window.ThemeManager.toggleTheme();
      syncThemeIcon();
    }
  }

  /* ========================================================================
     8. Command Palette (⌘K / Ctrl+K)
     ======================================================================== */
  function buildPaletteItems(query) {
    var q = String(query || "").trim().toLowerCase();
    var items = NAV_COMMANDS.slice();

    items.push({
      title: "切换亮色 / 夜间主题",
      group: "操作",
      icon: "fas fa-circle-half-stroke",
      action: function () {
        if (window.ThemeManager) {
          window.ThemeManager.toggleTheme();
          syncThemeIcon();
        }
      },
      keywords: "theme dark light zhuti",
    });

    items.push({
      title: "刷新仪表盘数据",
      group: "操作",
      icon: "fas fa-rotate",
      action: function () { loadDashboardData(true); },
      keywords: "refresh reload shuaxin",
    });

    state.files.slice(0, 6).forEach(function (f) {
      var name = (f.metadata && f.metadata.fileName) || f.name;
      items.push({
        title: name,
        group: "最近文件",
        icon: fileIcon((f.metadata && f.metadata.fileType) || "document"),
        href: "/preview.html?key=" + encodeURIComponent(f.name || ""),
        keywords: name.toLowerCase(),
      });
    });

    if (!q) return items;
    return items.filter(function (it) {
      var hay = (it.title + " " + it.group + " " + (it.keywords || "")).toLowerCase();
      return hay.indexOf(q) !== -1;
    });
  }

  function renderPaletteList() {
    var listEl = $("nxPaletteList");
    if (!listEl) return;
    var items = state.paletteItems;
    if (!items.length) {
      listEl.innerHTML = '<div class="nx-palette__empty">没有找到匹配的模块或文件</div>';
      return;
    }

    listEl.innerHTML = items.map(function (it, idx) {
      var sel = idx === state.paletteIndex ? " is-selected" : "";
      return (
        '<button type="button" class="nx-palette__item' + sel + '" data-pal-idx="' + idx + '">' +
          '<span class="nx-palette__item-left">' +
            '<span class="nx-palette__item-icon"><i class="' + it.icon + '" aria-hidden="true"></i></span>' +
            '<span class="nx-palette__item-title">' + escapeText(it.title) + '</span>' +
          '</span>' +
          '<span class="nx-palette__item-group">' + escapeText(it.group) + '</span>' +
        '</button>'
      );
    }).join("");

    listEl.querySelectorAll("[data-pal-idx]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        executePaletteItem(Number(btn.getAttribute("data-pal-idx")));
      });
      btn.addEventListener("mouseenter", function () {
        state.paletteIndex = Number(btn.getAttribute("data-pal-idx"));
        highlightPaletteIndex();
      });
    });
  }

  function highlightPaletteIndex() {
    var nodes = document.querySelectorAll("#nxPaletteList .nx-palette__item");
    nodes.forEach(function (node, i) {
      node.classList.toggle("is-selected", i === state.paletteIndex);
    });
  }

  function executePaletteItem(idx) {
    var it = state.paletteItems[idx];
    if (!it) return;
    closePalette();
    if (typeof it.action === "function") {
      it.action();
    } else if (it.href) {
      window.location.href = it.href;
    }
  }

  function openPalette() {
    var mask = $("nxPaletteMask");
    var input = $("nxPaletteInput");
    if (!mask || !input) return;
    state.paletteOpen = true;
    state.paletteIndex = 0;
    input.value = "";
    state.paletteItems = buildPaletteItems("");
    renderPaletteList();
    mask.classList.add("is-open");
    mask.setAttribute("aria-hidden", "false");
    setTimeout(function () { input.focus(); }, 30);
  }

  function closePalette() {
    var mask = $("nxPaletteMask");
    if (!mask) return;
    state.paletteOpen = false;
    mask.classList.remove("is-open");
    mask.setAttribute("aria-hidden", "true");
  }

  /* ========================================================================
     9. Pointer Spotlight, Scroll Progress & Reveal Observer
     ======================================================================== */
  function initPointerSpotlight() {
    if (REDUCED_MOTION) return;
    var cards = document.querySelectorAll(".nx-dock-item, .nx-kpi, .nx-instrument, .nx-module-card");
    cards.forEach(function (el) {
      var rafId = 0;
      var lastX = 0;
      var lastY = 0;
      el.addEventListener("pointermove", function (e) {
        var r = el.getBoundingClientRect();
        lastX = e.clientX - r.left;
        lastY = e.clientY - r.top;
        if (!rafId) {
          rafId = requestAnimationFrame(function () {
            el.style.setProperty("--nx-mx", lastX.toFixed(1) + "px");
            el.style.setProperty("--nx-my", lastY.toFixed(1) + "px");
            rafId = 0;
          });
        }
      });
    });
  }

  function initScrollChoreography() {
    var header = $("nxHeader");
    var root = document.documentElement;
    var ticking = false;

    function onScroll() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        var y = window.scrollY || 0;
        var max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        root.style.setProperty("--nx-scroll-p", Math.min(1, y / max).toFixed(4));
        if (header) header.classList.toggle("is-scrolled", y > 12);
        ticking = false;
      });
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    var targets = document.querySelectorAll("[data-nx-reveal]");
    targets.forEach(function (el, idx) {
      el.style.setProperty("--nx-stagger", Math.min(idx, 6) * 55 + "ms");
    });

    if (REDUCED_MOTION || !("IntersectionObserver" in window)) {
      targets.forEach(function (el) { el.classList.add("is-visible"); });
      return;
    }

    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            io.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "0px 0px -6% 0px", threshold: 0.06 }
    );
    targets.forEach(function (el) { io.observe(el); });
  }

  /* ========================================================================
     10. Subtle Organic Atmospheric Canvas (Silk Contour Light)
     ======================================================================== */
  function initAmbientCanvas() {
    if (REDUCED_MOTION || document.documentElement.getAttribute("data-perf") === "low") return;
    var canvas = $("nxAmbientCanvas");
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext("2d");
    var width = 0;
    var height = 0;
    var raf = 0;
    var t = 0;

    function resize() {
      var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function draw() {
      if (document.hidden) {
        raf = requestAnimationFrame(draw);
        return;
      }
      t += 0.0045;
      ctx.clearRect(0, 0, width, height);

      var isDark = document.documentElement.getAttribute("data-theme") === "dark";
      var blobs = isDark
        ? [
            { x: width * (0.2 + Math.sin(t) * 0.08), y: height * (0.18 + Math.cos(t * 0.8) * 0.06), r: Math.max(width, height) * 0.42, c: "rgba(229, 131, 86, 0.085)" },
            { x: width * (0.82 + Math.cos(t * 0.7) * 0.07), y: height * (0.3 + Math.sin(t * 0.9) * 0.08), r: Math.max(width, height) * 0.38, c: "rgba(76, 195, 178, 0.075)" },
          ]
        : [
            { x: width * (0.18 + Math.sin(t) * 0.08), y: height * (0.14 + Math.cos(t * 0.8) * 0.06), r: Math.max(width, height) * 0.44, c: "rgba(200, 90, 50, 0.07)" },
            { x: width * (0.84 + Math.cos(t * 0.7) * 0.07), y: height * (0.26 + Math.sin(t * 0.9) * 0.08), r: Math.max(width, height) * 0.4, c: "rgba(29, 122, 110, 0.065)" },
          ];

      blobs.forEach(function (b) {
        var g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
        g.addColorStop(0, b.c);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, width, height);
      });

      raf = requestAnimationFrame(draw);
    }

    resize();
    window.addEventListener("resize", KV.debounce ? KV.debounce(resize, 180) : resize);
    raf = requestAnimationFrame(draw);

    window.addEventListener("pagehide", function () {
      cancelAnimationFrame(raf);
    });
  }

  /* ========================================================================
     11. Data Fetching & Auth Gate
     ======================================================================== */
  function loadDashboardData(manual) {
    var refreshBtn = $("nxRefreshBtn");
    if (refreshBtn) refreshBtn.classList.add("is-spinning");

    var jobs = [
      fetchJSON("/api/manage/list?limit=12&includeStats=true").then(function (data) {
        state.files = Array.isArray(data && data.keys) ? data.keys : [];
        if (data && data.stats) state.stats = data.stats;
      }).catch(function () {}),

      fetchJSON("/api/status").then(function (data) {
        state.status = data || null;
      }).catch(function () {}),

      fetchJSON("/api/manage/settings").then(function (data) {
        state.settings = data || null;
      }).catch(function () {}),

      fetchJSON("/api/manage/shares").then(function (data) {
        state.sharesCount = Number((data && (data.count != null ? data.count : (data.shares && data.shares.length))) || 0);
      }).catch(function () {}),

      fetchJSON("/api/manage/trash").then(function (data) {
        state.trashCount = Number((data && (data.total != null ? data.total : (data.entries && data.entries.length))) || 0);
      }).catch(function () {}),

      fetchJSON("/api/version").then(function (data) {
        var verEl = $("nxVersionBadge");
        if (verEl && data && data.version) {
          verEl.textContent = "v" + String(data.version).replace(/^v/i, "");
        }
      }).catch(function () {}),
    ];

    return Promise.all(jobs).then(function () {
      renderDial();
      renderKpis();
      renderFiles();
      renderStorageNodes();
      renderSwitches();
      if (manual) toast("数据已同步刷新", "success");
    }).finally(function () {
      if (refreshBtn) refreshBtn.classList.remove("is-spinning");
    });
  }

  function handleLogout() {
    fetchJSON("/api/auth/logout", { method: "POST" })
      .catch(function () {})
      .finally(function () {
        window.location.href = "/login.html";
      });
  }

  function releaseGate() {
    var gate = $("nxGate");
    if (gate) gate.classList.add("is-hidden");
    requestAnimationFrame(function () {
      document.body.classList.add("is-ready");
      updateTabPill();
    });
  }

  function bindEvents() {
    var themeBtn = $("nxThemeBtn");
    if (themeBtn) themeBtn.addEventListener("click", handleThemeToggle);

    var logoutBtn = $("nxLogoutBtn");
    if (logoutBtn) logoutBtn.addEventListener("click", handleLogout);

    var refreshBtn = $("nxRefreshBtn");
    if (refreshBtn) refreshBtn.addEventListener("click", function () { loadDashboardData(true); });

    var cmdBtn = $("nxCmdBtn");
    if (cmdBtn) cmdBtn.addEventListener("click", openPalette);

    var mask = $("nxPaletteMask");
    if (mask) {
      mask.addEventListener("click", function (e) {
        if (e.target === mask) closePalette();
      });
    }

    var input = $("nxPaletteInput");
    if (input) {
      input.addEventListener("input", function () {
        state.paletteIndex = 0;
        state.paletteItems = buildPaletteItems(input.value);
        renderPaletteList();
      });
    }

    document.querySelectorAll("#nxFilterTabs .nx-tab").forEach(function (tab) {
      tab.addEventListener("click", function () {
        setFilter(tab.getAttribute("data-filter"));
      });
    });

    window.addEventListener("resize", updateTabPill);
    window.addEventListener("theme:change", syncThemeIcon);

    document.addEventListener("keydown", function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (state.paletteOpen) closePalette();
        else openPalette();
        return;
      }
      if (!state.paletteOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (state.paletteItems.length) {
          state.paletteIndex = (state.paletteIndex + 1) % state.paletteItems.length;
          highlightPaletteIndex();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (state.paletteItems.length) {
          state.paletteIndex = (state.paletteIndex - 1 + state.paletteItems.length) % state.paletteItems.length;
          highlightPaletteIndex();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        executePaletteItem(state.paletteIndex);
      }
    });
  }

  function boot() {
    syncThemeIcon();
    updateClock();
    setInterval(updateClock, 1000);
    bindEvents();
    bindDialInteractions();
    initPointerSpotlight();
    initScrollChoreography();
    initAmbientCanvas();

    fetch("/api/auth/check", { credentials: "include", cache: "no-store" })
      .then(function (r) {
        if (!r.ok) return { authenticated: false, authRequired: true };
        return r.json();
      })
      .then(function (auth) {
        if (auth && auth.authRequired && !auth.authenticated) {
          window.location.replace("/login.html?redirect=%2F");
          return;
        }
        releaseGate();
        loadDashboardData(false);
      })
      .catch(function () {
        releaseGate();
        loadDashboardData(false);
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
