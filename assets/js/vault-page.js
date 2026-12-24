// @ts-check
/// <reference path="../../types/vault-browser.d.ts" />
/// <reference path="../../types/workspace-classic.d.ts" />
setTimeout(function () {
  var root = document.getElementById("app");
  if (!root?.hasAttribute("v-cloak")) return;
  var error = document.createElement("p");
  error.textContent = "脚本加载失败。请刷新页面重试。";
  root.replaceChildren(error);
  root.removeAttribute("v-cloak");
}, 8000);

(function () {
  "use strict";

  var VAULT_API = "./api/manage/vault";
  var LOCK_EVENT = "kvault.vault.lock-event";
  var LS_SETTINGS = "kvault.vault.uiSettings";
  var ICON_ERR_TTL = 24 * 3600 * 1000; // 网站图标加载失败后 24h 内不再重试
  var SYNC_POLL_INTERVAL_MS = 30 * 1000; // 已解锁且前台可见时，30s 轻量轮询 ?metaOnly=1

  // 主密码尝试限流：前 UNLOCK_FREE_ATTEMPTS 次失败不冷却，之后指数退避（封顶 15 分钟）
  var LS_UNLOCK_GUARD = "kvault.vault.unlockGuard";
  var UNLOCK_FREE_ATTEMPTS = 5;
  var UNLOCK_BACKOFF_BASE_MS = 30 * 1000;
  var UNLOCK_BACKOFF_CAP_MS = 15 * 60 * 1000;

  var TYPE_LIST = [
    { key: "login", label: "登录", icon: "fa-key" },
    { key: "card", label: "银行卡", icon: "fa-credit-card" },
    { key: "identity", label: "身份", icon: "fa-id-card" },
    { key: "note", label: "安全笔记", icon: "fa-note-sticky" }
  ];

  var IDENTITY_FIELDS = [
    { key: "title", label: "称谓" }, { key: "firstName", label: "名" }, { key: "middleName", label: "中间名" },
    { key: "lastName", label: "姓" }, { key: "username", label: "用户名" }, { key: "company", label: "公司" },
    { key: "ssn", label: "社保号" }, { key: "passportNumber", label: "护照号" }, { key: "licenseNumber", label: "证件号" },
    { key: "email", label: "邮箱" }, { key: "phone", label: "电话" },
    { key: "address1", label: "地址", wide: true }, { key: "address2", label: "地址 2", wide: true }, { key: "address3", label: "地址 3", wide: true },
    { key: "city", label: "城市" }, { key: "state", label: "省/州" }, { key: "postalCode", label: "邮政编码" }, { key: "country", label: "国家" }
  ];

  var CARD_FIELDS = [
    { key: "cardholderName", label: "持卡人姓名" }, { key: "number", label: "卡号" }, { key: "brand", label: "品牌" },
    { key: "expMonth", label: "有效期月" }, { key: "expYear", label: "有效期年" }, { key: "code", label: "安全码 (CVV)" }
  ];

  function emptyIdentity() {
    var o = {};
    IDENTITY_FIELDS.forEach(function (f) { o[f.key] = ""; });
    return o;
  }

  var READ = typeof VaultCore !== "undefined" && VaultCore || null;
  /** @type {(() => void) | undefined} */
  var invalidateVaultSession;
  var SYNC = typeof VaultSync !== "undefined" && VaultSync
    ? VaultSync.createClient({
        endpoint: VAULT_API, core: READ, protocol: 2,
        onUnauthorized: function () { invalidateVaultSession?.(); }
      })
    : null;

  var vaultApp = (/** @type {ClassicVueFactory<VaultPageBindings>} */ (Vue.createApp))({
    render: VaultRender.page,
    data: function () {
      return {
        phase: "loading",       // loading | read-error | setup | locked | unlocked | unsupported
        authenticated: false,
        sessionExpired: false,
        cryptoOk: READ ? READ.isWebCryptoAvailable() : false,
        busy: false,

        // 密钥材料（仅内存）
        envelope: /** @type {VaultCheckedWire | null} */ (null),
        // Legacy pending journals pass both fields through; only display comparisons coerce the revision.
        syncRevision: /** @type {unknown} */ (0),
        lastSyncedAt: 0,
        hasPendingLocalChanges: /** @type {unknown} */ (false),
        key: /** @type {CryptoKey | null} */ (null),
        kdf: /** @type {VaultMemoryKdf | null} */ (null),
        doc: null,

        // 主密码输入
        masterPassword: "",
        masterPassword2: "",
        lockError: "",
        newMaster: "",
        newMaster2: "",
        settingsError: "",

        // UI 状态
        uiView: "list",
        selectedId: null,
        editor: null,           // draft 或 null
        draft: null,
        menuNew: false,
        menuMore: false,
        menuFilter: false,
        folderMenuId: null,
        returnFocus: null,

        // 过滤 / 搜索 / 排序
        search: "",
        sort: "edited",
        filterType: "all",
        filterFolder: null,
        filterConflict: false,
        revealed: {},           // { key: true }
        clipboardTimer: null,
        clipboardRevision: 0,

        // 文件夹
        addingFolder: false,
        newFolderName: "",

        // 同步
        syncState: "idle",
        cloudWritable: true,
        recoveryPassword: "",
        recoveryCount: 0,

        // 验证码
        totpMap: {},
        ringLen: 2 * Math.PI * 14,

        // 网站图标缓存：ok[host]=true 已加载，err[host]=时间戳 已失败（TTL 内不再重试）
        iconCache: { ok: {}, err: {} },

        // 主密码尝试限流状态（持久化，刷新/重开页面不可绕过）
        nowTs: Date.now(),
        unlockGuard: { fails: 0, lockUntil: 0 },

        // 弹窗
        showGenerator: false,
        showSecurity: false,
        showIo: false,
        showSettings: false,
        generatorTarget: null,

        // 生成器
        gen: /** @type {Partial<VaultGeneratorOptions>} */ (READ ? READ.defaultGeneratorSettings() : {}),
        generatorResult: "",

        // 安全检查
        security: null,
        securityLoading: false,
        secFilter: "all",

        // 导入导出
        ioTab: "export",
        exportFormat: "encrypted",
        backupPassword: "",
        pendingRemote: null,
        lockDeadline: 0,
        unlockEpoch: 0,
        syncAlert: "",
        importFormat: "auto",
        importFile: null,


        // 常量
        typeList: TYPE_LIST,
        identityFields: IDENTITY_FIELDS,
        cardFields: CARD_FIELDS,

        lockTimer: null,
        saveChain: /** @type {Promise<VaultSyncOutcome | null | void>} */ (Promise.resolve()),
        editRevision: 0,
        enqueueSave: null
      };
    },

    computed: {
      listTitle: function () {
        if (this.filterConflict) return "同步冲突副本";
        return this.folderName(this.filterFolder) ||
          ({ all: "全部记录", favorites: "收藏", totp: "两步验证码", trash: "回收站" })[this.filterType] ||
          this.typeLabel(this.filterType);
      },
      conflictItems: function () {
        if (!this.doc) return [];
        return this.doc.items.filter(function (it) { return Boolean(it.conflictOf); });
      },
      hasActiveFilter: function () {
        return Boolean(
          this.filterFolder ||
          this.filterConflict ||
          ["login", "card", "identity", "note", "trash"].includes(this.filterType)
        );
      },
      activeFilterLabel: function () {
        if (this.filterConflict) return "同步冲突副本";
        if (this.filterFolder) return "文件夹：" + (this.folderName(this.filterFolder) || "未知文件夹");
        if (this.filterType === "trash") return "回收站";
        if (["login", "card", "identity", "note"].includes(this.filterType)) return "类型：" + this.typeLabel(this.filterType);
        return "";
      },
      activeFilterIcon: function () {
        if (this.filterConflict) return "fa-triangle-exclamation";
        if (this.filterFolder) return "fa-folder";
        if (this.filterType === "trash") return "fa-trash-can";
        return this.typeIcon(this.filterType);
      },
      displayedCount: function () {
        return this.filterType === "totp" ? this.visibleTotpItems.length : this.visibleItems.length;
      },
      sortedFolders: function () {
        if (!this.doc) return [];
        var list = this.doc.folders.slice();
        list.sort(function (a, b) { return collator.compare(a.name, b.name); });
        return list;
      },
      allVisibleItems: function () {
        if (!this.doc) return [];
        if (this.filterType === "trash") return this.doc.deleted.slice().sort(bySortDir(this.sort));
        return this.doc.items.slice().sort(bySortDir(this.sort));
      },
      visibleItems: function () {
        var list = this.allVisibleItems;
        var type = this.filterType;
        var q = this.search.trim().toLowerCase();
        var self = this;
        return list.filter(function (it) {
          if (self.filterConflict && !it.conflictOf) return false;
          if (type === "favorites" && !it.favorite) return false;
          if (["login", "card", "identity", "note"].includes(type) && it.type !== type) return false;
          if (self.filterFolder && it.folderId !== self.filterFolder) return false;
          if (q && !self.itemMatches(it, q)) return false;
          return true;
        });
      },
      totpItems: function () {
        if (!this.doc) return [];
        return this.doc.items.filter(function (it) { return it.type === "login" && it.login && it.login.totp; });
      },
      visibleTotpItems: function () {
        var q = this.search.trim().toLowerCase();
        return this.totpItems.filter(function (it) { return !q || this.itemMatches(it, q); }, this)
          .sort(bySortDir(this.sort));
      },
      selected: function () {
        if (!this.doc || !this.selectedId) return null;
        return this.doc.items.concat(this.doc.deleted).find(function (it) { return it.id === this.selectedId; }, this) || null;
      },
      selectedDeleted: function () {
        return !!this.selected && this.doc.deleted.includes(this.selected);
      },
      draftTotpPreview: function () {
        if (!this.draft || this.draft.type !== "login" || !this.draft.login.totp) return "";
            if (!validTotp(this.draft.login.totp)) return "无法识别此 TOTP 密钥";
        var cfg = READ.parseTotpConfig(this.draft.login.totp);
        if (!cfg.secret) return "";
        var code = this.totpMap["__draft__"];
        return "预览：" + (code && code.code ? code.code : "…") + "（" + cfg.digits + " 位 / " + cfg.period + "s）";
      },
      /* 主密码限流：剩余冷却秒数 / 冷却前剩余尝试次数 */
      unlockLockedSeconds: function () {
        var left = Math.ceil((this.unlockGuard.lockUntil - this.nowTs) / 1000);
        return left > 0 ? left : 0;
      },
      unlockFailsLeft: function () {
        var n = UNLOCK_FREE_ATTEMPTS - this.unlockGuard.fails;
        return n > 0 ? n : 0;
      },
      syncText: function () {
        if (!this.cloudWritable) return "仅本地保存（云端保存需要 D1）";
        if (this.syncState === "deleted") return "云端密码库已删除";
        if (this.syncState === "syncing") return "同步中…";
        if (this.syncState === "synced") return Number(this.syncRevision) > 0 ? ("已同步 v" + this.syncRevision) : "刚刚同步";
        if (this.syncState === "failed") return "同步失败（点此重试）";
        if (this.hasPendingLocalChanges) return "待同步…";
        return Number(this.syncRevision) > 0 ? ("已同步 v" + this.syncRevision) : "未同步到云端";
      },
      syncShortText: function () {
        if (!this.cloudWritable) return "仅本地";
        if (this.syncState === "deleted") return "云端已删";
        if (this.syncState === "syncing") return "同步中…";
        if (this.syncState === "failed") return "同步失败";
        if (this.hasPendingLocalChanges) return "待同步";
        if (Number(this.syncRevision) > 0) return "已同步 v" + this.syncRevision;
        return this.syncState === "synced" ? "已同步" : "未同步";
      },
      syncTriggerClass: function () {
        return {
          "is-error": this.syncState === "failed" || this.syncState === "deleted",
          "is-warn": !this.cloudWritable || this.hasPendingLocalChanges
        };
      },
      syncDotClass: function () {
        return "sync-dot is-" + (this.syncState === "synced" ? "synced" : (this.syncState === "failed" || this.syncState === "deleted") ? "failed" : this.syncState === "syncing" ? "syncing" : "idle");
      },
      genStrengthPct: function () {
        return [0, 25, 50, 75, 100][READ.estimateStrength(this.generatorResult)] || 0;
      },
      genStrengthText: function () {
        return READ.strengthLabel(READ.estimateStrength(this.generatorResult)) || "—";
      },
      genStrengthColor: function () {
        return ["#64748b", "#ef4444", "#f59e0b", "#38bdf8", "#10b981"][READ.estimateStrength(this.generatorResult)] || "#64748b";
      },
      filteredSecurityResults: function () {
        if (!this.security) return [];
        var f = this.secFilter;
        return this.security.results.filter(function (r) {
          if (f === "weak") return r.weak;
          if (f === "reused") return r.reused;
          return true;
        });
      }
    },

    watch: {
      sort: function () { this.persistUi(); },
      selectedId: function () { this.revealed = {}; },
      phase: function (phase) {
        if (phase === "locked") this.$nextTick(function () { document.getElementById("unlock-master")?.focus(); });
      }
    },

    mounted: function () {
      var self = this;
      invalidateVaultSession = function () { self.invalidateSession(); };
      this.enqueueSave = KVault.debounce(function () { self._runSave(); }, 900);
      this.restoreUi();
      // Animate only a user change of scope or a return to the phone list.
      // No record snapshots, search keystrokes, first unlock or periodic refresh.
      this.$watch(function () {
        return this.phase === "unlocked" && {
          view: this.uiView, type: this.filterType, folder: this.filterFolder, conflict: this.filterConflict
        };
      }, function (next, prev) {
        if (!prev || !next || next.view !== "list" || document.documentElement.dataset.perf === "low" ||
            !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
        if (next.type === prev.type && next.folder === prev.folder && next.conflict === prev.conflict &&
            !window.matchMedia("(max-width: 860px)").matches) return;
        var list = document.querySelector(".vault-list > :is(.list-arrival, .empty-state)");
        if (!list || list.classList.contains("kv-feedback")) return;
        function settle(event) {
          if (event.target !== list || event.animationName !== "kv-content-in") return;
          list.classList.remove("kv-feedback");
          list.removeEventListener("animationend", settle);
          list.removeEventListener("animationcancel", settle);
        }
        list.addEventListener("animationend", settle);
        list.addEventListener("animationcancel", settle);
        list.classList.add("kv-feedback");
      }, { flush: "post" });
      try { localStorage.removeItem("kvault.vault.iconCache"); } catch (e) {}
      this.restoreUnlockGuard();
      this.init();
      document.addEventListener("click", function (/** @type {MouseEvent & {target: Node | null}} */ event) {
        if (self.menuNew && !self.$refs.newMenu?.contains(event.target)) self.closeNewMenu();
        if (self.menuMore && !self.$refs.moreMenu?.contains(event.target)) self.closeMoreMenu();
        if (self.menuFilter && !self.$refs.filterMenu?.contains(event.target)) self.closeFilterMenu();
      });
      setInterval(function () { self.tick(); }, 1000);
      setInterval(function () {
        if (document.visibilityState === "visible" && self.phase === "unlocked" && self.syncState !== "syncing") {
          self.syncNow({ silent: true });
        }
      }, SYNC_POLL_INTERVAL_MS);
      ["mousemove", "keydown", "click", "touchstart"].forEach(function (ev) {
        document.addEventListener(ev, function () { self.resetAutoLock(); }, { passive: true });
      });
      window.addEventListener("storage", function (event) {
        if (event.key === LOCK_EVENT) self.lock({ broadcast: false });
      });
      window.addEventListener("pageshow", function (event) {
        if (event.persisted || (self.lockDeadline && Date.now() >= self.lockDeadline)) self.lock();
      });
      window.addEventListener("online", function () {
        if (self.phase === "unlocked") self.syncNow({ silent: true });
        else if (self.phase === "locked" || self.phase === "setup") self.refreshLockedFromCloud();
      });
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") {
          // 仅在确实有未落云的本地修改时才冲刷，绝不把陈旧内存状态写回云端覆盖其他设备
          if (self.phase === "unlocked" && self.hasPendingLocalChanges) self._flushSave();
        } else if (document.visibilityState === "visible") {
          if (self.lockDeadline && Date.now() >= self.lockDeadline) self.lock();
          if (self.phase === "unlocked") self.syncNow({ silent: true });
          else if (self.phase === "locked" || self.phase === "setup") self.refreshLockedFromCloud();
        }
      });
      window.addEventListener("pagehide", function (event) {
        if (event.persisted) { self.lock(); return; }
        if (self.phase === "unlocked" && self.hasPendingLocalChanges) self._flushSave();
      });
    },

    methods: {
      /* ---------------- 通用 ---------------- */
      showToast: function (text, type) {
        KVault.showToast(text, type);
      },
      formatTime: function (ts) { return KVault.formatTime(ts); },
      typeLabel: function (t) { return (TYPE_LIST.find(function (x) { return x.key === t; }) || {}).label || t; },
      typeIcon: function (t) { return (TYPE_LIST.find(function (x) { return x.key === t; }) || {}).icon || "fa-key"; },
      folderName: function (id) { if (!id || !this.doc) return ""; var f = this.doc.folders.find(function (x) { return x.id === id; }); return f ? f.name : ""; },
      itemMatches: function (it, q) {
        var hay = [it.id, it.name, it.notes];
        if (it.type === "login" && it.login) {
          hay.push(it.login.username);
          (it.login.uris || []).forEach(function (u) { hay.push(u.uri); });
        }
        (it.fields || []).forEach(function (f) { hay.push(f.name); });
        return hay.filter(Boolean).join(" ").toLowerCase().indexOf(q) > -1;
      },
      subtitle: function (it) {
        if (it.type === "login" && it.login) {
          if (it.login.username) return it.login.username;
          var u = (it.login.uris || [])[0];
          return u && u.uri ? u.uri : "登录";
        }
        if (it.type === "card" && it.card) {
          var last4 = String(it.card.number || "").replace(/\D/g, "").slice(-4);
          return [it.card.brand, last4 ? "•••• " + last4 : ""].filter(Boolean).join(" ") || "银行卡";
        }
        if (it.type === "identity" && it.identity) {
          var nm = [it.identity.firstName, it.identity.lastName].filter(Boolean).join(" ");
          return nm || it.identity.email || "身份";
        }
        return "安全笔记";
      },
      liveCount: function (key) {
        if (!this.doc) return 0;
        var items = this.doc.items;
        if (key === "all") return items.length;
        if (key === "favorites") return items.filter(function (i) { return i.favorite; }).length;
        if (key === "totp") return items.filter(function (i) { return i.type === "login" && i.login && i.login.totp; }).length;
        if (key === "trash") return this.doc.deleted.length;
        return items.filter(function (i) { return i.type === key; }).length;
      },
      logout: async function () {
        if (this.phase === "unlocked") this.lock();
        await this.saveChain;
        try {
          var response = await fetch("./api/auth/logout", { method: "POST", credentials: "include" });
          if (!response.ok) throw new Error();
          this.invalidateSession();
          location.href = "./login.html";
        } catch (e) {
          this.showToast("退出登录失败，请重试", "error");
        }
      },
      isRevealed: function (k) { return !!this.revealed[k]; },
      toggleReveal: function (k) { this.revealed[k] = !this.revealed[k]; },
      hideHistory: function (event) {
        if (event.target.open) return;
        Object.keys(this.revealed).filter(function (key) { return key.startsWith("history:"); })
          .forEach(function (key) { delete this.revealed[key]; }, this);
      },
      maskSecret: function (s) { var n = Math.min(24, Math.max(8, String(s || "").length)); return "•".repeat(n); },
      strengthLabel: function (pw) { return READ.strengthLabel(READ.estimateStrength(pw)); },
      strengthClass: function (pw) {
        var lv = READ.estimateStrength(pw);
        return lv >= 3 ? "chip-ok" : lv === 2 ? "chip-warn" : "chip-danger";
      },
      customFieldDisplay: function (f, itemId) {
        if (f.type === "boolean") return f.value ? "已勾选" : "未勾选";
        if (f.type === "hidden") return this.isRevealed("cf:" + f.id) ? f.value : this.maskSecret(f.value);
        return f.value;
      },

      /* -------- 网站图标（favicon）识别 -------- */
      websiteUrl: function (uri) {
        var raw = String(uri || "").trim();
        if (!raw || /[\u0000-\u0020\u007f\\]/.test(raw)) return "";
        var hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
        if (hasScheme && !/^https?:\/\//i.test(raw) && !/^(?:localhost|[^/:]+\.[^/:]+):\d+(?:[/?#]|$)/i.test(raw)) return "";
        try {
          var url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
          return url.username || url.password ? "" : url.href;
        } catch (e) { return ""; }
      },
      hostFromUri: function (uri) {
        var url = this.websiteUrl(uri);
        return url ? new URL(url).hostname : "";
      },
      /** 取条目首个有效网址的主机名（仅登录类） */
      itemHost: function (it) {
        if (!it || it.type !== "login" || !it.login) return "";
        var uris = it.login.uris || [];
        for (var i = 0; i < uris.length; i += 1) {
          var h = this.hostFromUri(uris[i] && uris[i].uri);
          if (h) return h;
        }
        return "";
      },
      /**
       * 站点图标地址。直接取目标站点自身的 /favicon.ico——不经过任何第三方图标服务，
       * 既避免泄露到外部（CSP 的 img-src 已放行 https:），也能在受限网络下工作。
       * 返回空串表示不显示（功能关闭 / 无网址 / 已知失败且在 TTL 内）。
       */
      itemIcon: function (it) {
        if (!this.doc?.settings.showFavicons) return "";
        var host = this.itemHost(it);
        if (!host) return "";
        var failedAt = this.iconCache.err[host];
        if (failedAt && Date.now() - failedAt < ICON_ERR_TTL) return "";
        return "https://" + host + "/favicon.ico";
      },
      isIconLoaded: function (host) { return Boolean(host) && this.iconCache.ok[host] === true; },
      onIconLoad: function (it) {
        var host = this.itemHost(it);
        if (!host) return;
        this.iconCache.ok[host] = true;
        delete this.iconCache.err[host];
      },
      onIconError: function (it) {
        var host = this.itemHost(it);
        if (!host) return;
        delete this.iconCache.ok[host];
        this.iconCache.err[host] = Date.now();
      },
      formatTotp: function (code) { if (!code) return "------"; return code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : code; },
      ringOffset: function (id) {
        var t = this.totpMap[id];
        if (!t || !t.period) return 0;
        return this.ringLen * (1 - t.secondsLeft / t.period);
      },
      copyField: async function (value, message, sensitive) {
        var text = String(value == null ? "" : value);
        if (!text) return;
        var revision = ++this.clipboardRevision;
        clearTimeout(this.clipboardTimer);
        var ok = await KVault.copy(text);
        var unlocked = this.clipboardRevision === revision && this.phase === "unlocked";
        if (!ok) { if (unlocked) window.prompt("手动复制", text); return; }
        if (unlocked) this.showToast(message || "已复制", "success");

        var seconds = this.doc?.settings.clipboardClearSeconds || (unlocked ? 0 : 1);
        if (!sensitive || !(seconds > 0) || this.clipboardRevision !== revision) return;
        if (!navigator.clipboard?.readText || !navigator.permissions) {
          if (unlocked) this.showToast("已复制，浏览器无法保证自动清除剪贴板。", "info");
          return;
        }
        var self = this;
        this.clipboardTimer = setTimeout(async function () {
          try {
            var permission = await navigator.permissions.query({ name: "clipboard-read" });
            if (self.clipboardRevision !== revision) return;
            if (permission.state !== "granted") {
              if (self.phase === "unlocked") self.showToast("剪贴板权限未授予，请手动清除。", "info");
              return;
            }
            var current = await navigator.clipboard.readText();
            if (current === text && self.clipboardRevision === revision) await navigator.clipboard.writeText("");
          } catch (_) {
            if (self.phase === "unlocked" && self.clipboardRevision === revision) {
              self.showToast("剪贴板权限未授予，请手动清除。", "info");
            }
          }
        }, seconds * 1000);
      },
      copyPassword: function (pw) { this.copyField(pw, "密码已复制", true); },

      /* ---------------- 初始化 / 认证 ---------------- */
      init: async function () {
        this.phase = "loading";
        await this.checkAuth();
        if (!this.authenticated) return;
        if (!this.cryptoOk || !SYNC) { this.phase = "unsupported"; return; }

        var localState = SYNC.readLocalState();
        var cloud = null;
        try {
          cloud = await SYNC.pull({ metaOnly: false });
        } catch (e) {
          if (e.status === 503) this.cloudWritable = false;
          cloud = null;
        }

        if (!this.authenticated) return;

        // 版本号优先于设备本地时钟，避免多端时钟偏差误选旧版本；
        // 若本地有尚未推送的离线修改（pendingPush），先保留本地信封，解锁后立刻自动与云端合并推送。
        if (cloud) this.cloudWritable = cloud.writable;
        this.recoveryCount = SYNC.readRecovery().length;
        var chosenEnv = localState.envelope;
        var chosenRev = localState.revision;
        var pending = localState.pendingPush;

        if (cloud) {
          try { await SYNC.inspectRemote(cloud); }
          catch (error) { this.syncAlert = error.message; cloud = null; }
        }
        if (!chosenEnv && cloud?.exists && cloud.envelope) {
          this.pendingRemote = cloud;
          chosenEnv = cloud.envelope;
          chosenRev = cloud.revision;
        }
        if (chosenEnv) {
          this.envelope = chosenEnv;
          this.syncRevision = chosenRev;
          this.hasPendingLocalChanges = pending;
          this.phase = "locked";
        } else if (cloud && cloud.exists === false) {
          this.envelope = null;
          this.syncRevision = 0;
          this.hasPendingLocalChanges = false;
          this.phase = "setup";
        } else {
          // A failed read (or an unreadable existing envelope) isn't proof of an empty vault.
          this.phase = "read-error";
        }
      },
      refreshLockedFromCloud: async function () {
        if (!SYNC || !this.authenticated || this.envelope) return;
        try {
          var cloud = await SYNC.pull();
          await SYNC.inspectRemote(cloud);
          if (!cloud.exists || !cloud.envelope || this.phase === "unlocked") return;
          this.pendingRemote = cloud;
          this.envelope = cloud.envelope;
          this.syncRevision = cloud.revision;
          this.phase = "locked";
        } catch (error) {
          if (error.code) this.syncAlert = error.message;
        }
      },
      invalidateSession: function () {
        if (this.sessionExpired) return;
        this.authenticated = false;
        this.sessionExpired = true;
        SYNC?.stop();
        this.lock({ save: false, broadcast: false });
        this.phase = "locked";
        this.syncState = "idle";
      },
      checkAuth: async function () {
        try {
          var data = await KVault.fetchJSON("./api/auth/check");
          if (!data || typeof data.authRequired !== "boolean") throw new Error("无法确认登录状态");
          this.authenticated = data.authenticated === true || !data.authRequired;
          if (data && data.authRequired && !data.authenticated) {
            this.invalidateSession();
            location.href = "./login.html?redirect=" + encodeURIComponent("/vault.html");
          }
        } catch (e) {
          this.authenticated = false;
          this.phase = "read-error";
        }
      },

      /* ---------------- 本地 UI 偏好 ---------------- */
      restoreUi: function () {
        try {
          var s = JSON.parse(localStorage.getItem(LS_SETTINGS) || "{}");
          if (s.sort) this.sort = s.sort;
          if (s.gen) this.gen = READ.normalizeGeneratorSettings(s.gen);
        } catch (e) {}
      },
      persistUi: function () {
        try { localStorage.setItem(LS_SETTINGS, JSON.stringify({ sort: this.sort, gen: this.gen })); } catch (e) {}
      },

      /* ---------------- 云端双向同步（乐观锁 + 冲突合并） ---------------- */
      _runSave: function () {
        return this.syncNow({ silent: true });
      },
      _flushSave: function () {
        if (this.enqueueSave && this.enqueueSave.flush) this.enqueueSave.flush();
        else if (this.hasPendingLocalChanges) this._runSave();
      },
      markDirty: function () {
        if (this.phase !== "unlocked") return;
        this.hasPendingLocalChanges = true;
        this.editRevision += 1;
        if (this.doc) this.doc.updatedAt = Date.now();
        if (this.enqueueSave) this.enqueueSave();
      },
      /** @param {VaultPageSyncOptions} [opts] */
      syncNow: function (opts) {
        var self = this;
        var o = { ...opts, epoch: this.unlockEpoch };
        this.saveChain = this.saveChain
          .then(function () { return self._performSync(o); })
          .catch(function () {});
        return this.saveChain;
      },
      /** @param {VaultPageSyncOptions} opts @returns {Promise<VaultSyncOutcome | null>} */
      _performSync: async function (opts) {
        if (!this.authenticated) return null;
        if (opts.epoch != null && opts.epoch !== this.unlockEpoch && !opts.detached) return null;
        var epoch = this.unlockEpoch;
        var doc = (opts && opts.doc) || this.doc;
        var editRevision = this.editRevision;
        var key = (opts && opts.key) || this.key;
        var kdf = (opts && opts.kdf) || this.kdf;
        var detached = Boolean(opts && opts.detached);
        if (!SYNC || !doc || !key || !kdf) return null;
        var manual = Boolean(opts && opts.manual);
        var silent = Boolean(opts && opts.silent);
        var shouldPush = Boolean(opts && opts.push) || this.hasPendingLocalChanges;
        var snapshot = JSON.parse(JSON.stringify(doc));

        this.syncState = "syncing";
        try {
          var result = await SYNC.sync({
            doc: snapshot,
            key: key,
            kdf: kdf,
            revision: this.syncRevision,
            hasLocalChanges: shouldPush,
            upgrade: opts.upgrade
          });

          if (epoch !== this.unlockEpoch || detached) return result;
          this.syncAlert = "";
          if (result.action === "deleted") {
            this.syncState = "deleted";
            return result;
          }
          if (result.action === "reauth_required") {
            if (!detached && this.doc && this.editRevision !== editRevision) {
              SYNC.preserveRecovery(await READ.encryptVault(this.doc, key, kdf));
            }
            this.recoveryCount = SYNC.readRecovery().length;
            this.pendingRemote = result;
            this.envelope = result.envelope || this.envelope;
            this.syncRevision = result.revision || this.syncRevision;
            this.syncState = "idle";
            if (!detached) {
              if (this.phase === "unlocked") this.lock({ save: false });
              this.showToast("主密码已在其他设备变更，请使用新主密码重新解锁", "info");
            }
            return result;
          }

          var editedWhileSyncing = this.editRevision !== editRevision;
          var existingIds = new Set(snapshot.items.concat(snapshot.deleted).map(function (item) { return item.id; }));
          var hasNewConflicts = result.doc && (result.doc.items || []).concat(result.doc.deleted || []).some(function (/** @type {{conflictOf?: unknown, id?: unknown}} */ item) {
            return item.conflictOf && !existingIds.has(item.id);
          });
          if (!detached && this.phase === "unlocked" && result.doc) {
            if (result.action === "pulled" || result.action === "pushed" || result.action === "local") {
              var currentSettings = this.doc.settings;
              var changedSettings = editedWhileSyncing && JSON.stringify(currentSettings) !== JSON.stringify(snapshot.settings);
              this.doc = normalizeDoc(editedWhileSyncing ? READ.mergeProtected(this.doc, result.doc, snapshot) : result.doc);
              if (changedSettings) this.doc.settings = currentSettings;
            }
            if (this.selectedId && !this.doc.items.concat(this.doc.deleted).some(function (x) { return x.id === this.selectedId; }, this)) {
              this.selectedId = null;
              if (this.uiView === "detail") this.uiView = "list";
            }
          }
          if (result.key && result.kdf) {
            this.key = result.key;
            this.kdf = result.kdf;
          }
          if (result.envelope) this.envelope = result.envelope;
          if (result.revision != null) this.syncRevision = result.revision;
          if (result.updatedAt) this.lastSyncedAt = result.updatedAt;
          if (!editedWhileSyncing) this.hasPendingLocalChanges = result.action === "local" && shouldPush;
          if (!detached && (result.action === "pulled" || result.action === "merged")) {
            this.tickTotp();
          }

          this.syncState = result.action === "local" ? "idle" : "synced";
          var self = this;
          setTimeout(function () { if (self.syncState === "synced") self.syncState = "idle"; }, 2200);

          if (!detached) {
            if (hasNewConflicts) {
              this.showToast("已保留双方修改。请检查带有「冲突副本」标记的条目。", "info");
            } else if (manual) {
              if (result.action === "pulled") this.showToast("已拉取云端最新记录（v" + this.syncRevision + "）", "success");
              else if (result.action === "merged") this.showToast("已与云端合并并同步（v" + this.syncRevision + "）", "success");
              else if (result.action === "pushed") this.showToast("已同步到云端（v" + this.syncRevision + "）", "success");
              else this.showToast("已是最新版本（v" + this.syncRevision + "）", "success");
            } else if (result.action === "pulled" && !silent) {
              this.showToast("已自动同步其他设备的更新", "info");
            } else if (result.action === "merged") {
              this.showToast("已自动合并多端修改并同步（v" + this.syncRevision + "）", "success");
            }
          }
          return result;
        } catch (e) {
          if (epoch !== this.unlockEpoch || detached) return null;
          this.syncState = "failed";
          this.syncAlert = e.message;
          if (shouldPush) {
            this.hasPendingLocalChanges = true;
            var local = SYNC.readLocalState();
            if (local.pendingPush && local.envelope?.kdf.salt === READ.b64encode(kdf.salt)) this.envelope = local.envelope;
          }
          if (!detached && (!silent || manual || shouldPush)) {
            this.showToast("云端同步失败：" + (e && e.message ? e.message : "网络错误"), "error");
          }
          return null;
        }
      },

      /* ---------------- 主密码 ---------------- */
      /* 主密码尝试限流：失败累计 -> 指数退避冷却；状态持久化，刷新不可绕过 */
      unlockBackoffMs: function (fails) {
        if (fails < UNLOCK_FREE_ATTEMPTS) return 0;
        var step = Math.min(fails - UNLOCK_FREE_ATTEMPTS, 20); // 防止指数溢出
        return Math.min(UNLOCK_BACKOFF_CAP_MS, UNLOCK_BACKOFF_BASE_MS * Math.pow(2, step));
      },
      restoreUnlockGuard: function () {
        try {
          var s = JSON.parse(localStorage.getItem(LS_UNLOCK_GUARD) || "{}");
          if (s && typeof s === "object") {
            this.unlockGuard.fails = Math.max(0, Number(s.fails) || 0);
            this.unlockGuard.lockUntil = Math.max(0, Number(s.lockUntil) || 0);
          }
        } catch (e) {}
      },
      persistUnlockGuard: function () {
        try { localStorage.setItem(LS_UNLOCK_GUARD, JSON.stringify(this.unlockGuard)); } catch (e) {}
      },
      resetUnlockGuard: function () {
        this.unlockGuard.fails = 0;
        this.unlockGuard.lockUntil = 0;
        this.persistUnlockGuard();
      },
      /** 毫秒 -> 「X 分 Y 秒」/「Z 秒」 */
      formatDuration: function (ms) {
        var total = Math.max(0, Math.ceil(Number(ms) / 1000));
        var m = Math.floor(total / 60);
        var s = total % 60;
        if (m > 0) return m + " 分 " + (s > 0 ? s + " 秒" : "");
        return s + " 秒";
      },
      /** 设置/修改主密码时的强度提示文案 */
      strengthAdviceText: function (pw) {
        if (!pw) return "";
        var lv = READ.estimateStrength(pw);
        if (lv >= 4) return "强度：强";
        if (lv === 3) return "强度：良好";
        if (lv === 2) return "强度：一般 —— 再长一些或增加字符种类会更安全。";
        return "强度：弱 —— 建议至少 12 位，混合大小写字母、数字与符号。";
      },
      strengthAdviceClass: function (pw) {
        if (!pw) return "";
        var lv = READ.estimateStrength(pw);
        return lv >= 3 ? "ok" : (lv === 2 ? "warn" : "danger");
      },
      startNewVault: async function () {
        if (this.busy || this.syncState !== "deleted" || !this.doc) return;
        this.busy = true;
        try {
          await this.saveChain;
          SYNC.preserveRecovery(await READ.encryptVault(this.doc, this.key, this.kdf));
          this.recoveryCount = SYNC.readRecovery().length;
          this.lock({ save: false });
          this.phase = "setup";
        } catch (error) {
          this.showToast("无法保留本地副本：" + error.message, "error");
        } finally {
          this.busy = false;
        }
      },
      setupVault: async function () {
        if (!this.authenticated || this.busy) return;
        var epoch = this.unlockEpoch;
        this.lockError = "";
        if (String(this.masterPassword).length < 12) { this.lockError = "主密码至少 12 位。"; return; }
        if (this.masterPassword !== this.masterPassword2) { this.lockError = "两次输入的主密码不一致。"; return; }
        this.busy = true;
        try {
          // 创建前再次检查云端是否已在另一台设备建库，防止双端各自建空库分叉
          /** @type {VaultPull | VaultCommitOk | null} */
          var existingCloud = await SYNC.pull({ metaOnly: false });
          await SYNC.inspectRemote(existingCloud);
          if (epoch !== this.unlockEpoch) return;
          if (existingCloud.exists && existingCloud.envelope) {
            this.pendingRemote = existingCloud;
            this.envelope = existingCloud.envelope;
            this.syncRevision = existingCloud.revision;
            this.phase = "locked";
            this.masterPassword = ""; this.masterPassword2 = "";
            this.showToast("检测到云端已有密码库，请直接输入主密码解锁", "info");
            return;
          }

          var doc = emptyDoc();
          var sealed = await READ.sealVault(doc, this.masterPassword, READ.KDF_ITERATIONS);
          if (epoch !== this.unlockEpoch) return;
          if (existingCloud?.deleted) {
            if (!window.confirm("确认创建新的云端密码库？")) return;
            var grant = await KVaultPasskey.stepUp("vault:recreate:" + existingCloud.revision);
            if (epoch !== this.unlockEpoch) return;
            var created = await SYNC.commitEnvelope(doc, sealed.key, sealed.kdf, existingCloud, true, { [KVaultPasskey.header]: grant });
            if (created.status !== "ok") throw new Error("云端版本已更新，请重新打开页面。");
            existingCloud = created;
          } else {
            existingCloud = null;
          }
          if (epoch !== this.unlockEpoch) return;
          this.key = sealed.key; this.kdf = sealed.kdf; this.envelope = existingCloud?.envelope || sealed.envelope; this.doc = doc;
          this.syncRevision = existingCloud?.revision || 0;
          this.hasPendingLocalChanges = !existingCloud;
          SYNC.writeLocalState({ revision: this.syncRevision, envelope: this.envelope, updatedAt: doc.updatedAt, pendingPush: this.hasPendingLocalChanges });
          this.resetUnlockGuard();
          this.phase = "unlocked";
          this.masterPassword = ""; this.masterPassword2 = "";
          this.afterUnlock();
          if (this.hasPendingLocalChanges) await this.syncNow({ push: true });
          if (!this.hasPendingLocalChanges) {
            this.showToast("密码库已创建并同步至云端", "success");
          }
        } catch (e) {
          if (e.name !== "AbortError") this.lockError = "创建失败：" + e.message;
        } finally { this.busy = false; }
      },
      useLocalVault: function () {
        var copy = SYNC.readLocalState();
        if (!copy.envelope) {
          this.showToast("此设备没有已保存的副本。", "error");
          return;
        }
        this.pendingRemote = null;
        this.envelope = copy.envelope;
        this.syncRevision = copy.revision;
        this.hasPendingLocalChanges = copy.pendingPush;
        this.masterPassword = "";
      },
      unlock: async function () {
        if (!this.authenticated || this.busy) return;
        this.lockError = "";
        if (this.unlockLockedSeconds > 0) {
          this.lockError = "尝试过于频繁，请 " + this.formatDuration(this.unlockLockedSeconds * 1000) + "后再试。";
          return;
        }
        if (!this.masterPassword) { this.lockError = "请输入主密码。"; return; }
        this.busy = true;
        try {
          await this.saveChain;
          var epoch = this.unlockEpoch;
          var opened = await READ.openVault(this.masterPassword, this.envelope);
          var upgrade = null;
          if (this.envelope.v === 1 && opened.kdf.iterations < READ.KDF_ITERATIONS) {
            upgrade = await READ.sealVault(opened.doc, this.masterPassword, READ.KDF_ITERATIONS);
          }
          if (epoch !== this.unlockEpoch) return;
          if (this.pendingRemote && this.pendingRemote.envelope === this.envelope) {
            if (SYNC.readLocalState().pendingPush) SYNC.preserveRecovery(SYNC.readLocalState().envelope);
            await SYNC.acceptRemote(this.pendingRemote);
            if (epoch !== this.unlockEpoch) return;
            this.pendingRemote = null;
            this.hasPendingLocalChanges = false;
          }
          this.key = opened.key; this.kdf = opened.kdf; this.doc = normalizeDoc(opened.doc);
          this.resetUnlockGuard();
          this.phase = "unlocked";
          this.masterPassword = "";
          this.afterUnlock();
          this.syncNow({ silent: true, upgrade: upgrade });
        } catch (e) {
          this.unlockGuard.fails += 1;
          var wait = this.unlockBackoffMs(this.unlockGuard.fails);
          if (wait > 0) this.unlockGuard.lockUntil = Date.now() + wait;
          this.persistUnlockGuard();
          this.lockError = wait > 0
            ? "解锁失败：主密码错误或数据已损坏。已连续失败 " + this.unlockGuard.fails + " 次，请等待 " + this.formatDuration(wait) + "后再试。"
            : "解锁失败：主密码错误或数据已损坏。（剩余 " + this.unlockFailsLeft + " 次尝试）";
        } finally { this.busy = false; }
      },
      recoverPendingVault: async function () {
        if (this.busy || !this.doc) return;
        this.busy = true;
        try {
          for (var copy of SYNC.readRecovery()) {
            var opened;
            try { opened = await READ.openVault(this.recoveryPassword, copy); } catch (_) { continue; }
            if (!this.doc || this.phase !== "unlocked") return;
            this.doc = normalizeDoc(READ.mergeProtected(this.doc, opened.doc));
            this.hasPendingLocalChanges = true;
            var result = await this.syncNow({ push: true });
            // The copy is removed only after openVault accepted its envelope and the sync succeeded.
            if (result && ["pushed", "merged"].includes(result.action)) SYNC.removeRecovery(/** @type {VaultCheckedWire} */ (copy));
            this.recoveryCount = SYNC.readRecovery().length;
            this.showToast("已合并待同步编辑", "success");
            return;
          }
          this.showToast("旧主密码无法解锁待同步副本", "error");
        } finally {
          this.recoveryPassword = "";
          this.busy = false;
        }
      },
      afterUnlock: function () {
        this.resetAutoLock();
        this.tickTotp();
        if (this.uiView === "editor") { this.editor = null; this.draft = null; this.uiView = "list"; }
      },
      lock: function (options) {
        this.unlockEpoch += 1;
        window.KVaultPasskey?.cancelStepUp();
        this.lockDeadline = 0;
        this.generatorResult = "";
        this.masterPassword2 = "";
        if (options?.broadcast !== false) {
          try { localStorage.setItem(LOCK_EVENT, READ.uuid()); } catch (_) {}
        }
        if (this.phase !== "unlocked") {
          this.masterPassword = "";
          return;
        }
        if (options?.save !== false && this.hasPendingLocalChanges && this.doc && this.key && this.kdf) {
          this.syncNow({ push: true, silent: true, detached: true, doc: this.doc, key: this.key, kdf: this.kdf });
        }
        this.doc = null; this.key = null; this.kdf = null;
        this.selectedId = null; this.editor = null; this.draft = null; this.revealed = {};
        this.totpMap = {};
        this.iconCache = { ok: {}, err: {} };
        this.uiView = "list";
        this.returnFocus = null;
        this.closeNewMenu();
        this.closeMoreMenu();
        this.closeFilterMenu();
        this.filterConflict = false;
        this.cancelAddFolder();
        this.search = "";
        this.closeGenerator();
        this.closeSecurity();
        this.closeIo();
        this.recoveryPassword = "";
        this.closeSettings();
        KVault.clearToasts();
        if (this.lockTimer) { clearTimeout(this.lockTimer); this.lockTimer = null; }
        this.phase = "locked";
        this.masterPassword = "";
        this.lockError = "";
      },
      lockAndClose: function () { this.showSettings = false; this.lock(); },
      resetAutoLock: function () {
        if (this.lockTimer) { clearTimeout(this.lockTimer); this.lockTimer = null; }
        if (this.phase !== "unlocked" || !this.doc) return;
        if (this.lockDeadline && Date.now() >= this.lockDeadline) { this.lock(); return; }
        var min = Number(this.doc.settings.autoLockMinutes);
        this.lockDeadline = min > 0 ? Date.now() + min * 60000 : 0;
        if (!(min > 0)) return;
        var self = this;
        this.lockTimer = setTimeout(function () { self.lock(); }, min * 60000);
      },
      onSettingsChange: function () { this.markDirty(); this.resetAutoLock(); },
      deleteCloudVault: async function () {
        if (this.busy || this.phase !== "unlocked" || !window.confirm("确认删除云端密码库？此设备会保留加密副本。")) return;
        var epoch = this.unlockEpoch;
        this.busy = true;
        try {
          await this.saveChain;
          if (epoch !== this.unlockEpoch || !this.doc) return;
          var copy = await READ.encryptVault(this.doc, this.key, this.kdf);
          SYNC.preserveRecovery(copy);
          if (epoch !== this.unlockEpoch) return;
          var revision = this.syncRevision;
          var grant = await KVaultPasskey.stepUp("vault:delete:" + revision);
          if (epoch !== this.unlockEpoch) return;
          await SYNC.deleteCloud(revision, { [KVaultPasskey.header]: grant });
          if (epoch !== this.unlockEpoch) return;
          this.recoveryCount = SYNC.readRecovery().length;
          this.syncState = "deleted";
          this.showToast("云端密码库已删除，本地副本已保留", "success");
        } catch (error) {
          if (error.name !== "AbortError") this.showToast(error.message, "error");
        } finally {
          this.busy = false;
        }
      },
      changeMasterPassword: async function () {
        if (this.busy) return;
        this.settingsError = "";
        if (this.newMaster.length < 12) { this.settingsError = "新主密码至少 12 位。"; return; }
        if (this.newMaster !== this.newMaster2) { this.settingsError = "两次输入的新主密码不一致。"; return; }
        this.busy = true;
        var self = this;
        var password = this.newMaster;
        try {
          this.saveChain = this.saveChain.then(async function () {
            if (!self.showSettings || self.phase !== "unlocked") return;
            var synced = await self._performSync({ silent: true });
            if (!self.showSettings || self.phase !== "unlocked") return;
            if (!synced) { self.settingsError = "请先同步密码库，再修改主密码。"; return; }

            var key = self.key;
            var revision = self.syncRevision;
            var editRevision = self.editRevision;
            var sealed = await READ.sealVault(self.doc, password, READ.KDF_ITERATIONS);
            if (!self.showSettings || self.key !== key) return;
            var cloud = await SYNC.pull();
            if (cloud.revision !== revision || cloud.deleted) {
              self.settingsError = "云端记录有更新，请重新点击修改主密码。";
              return;
            }
            var result = await SYNC.commitEnvelope(self.doc, sealed.key, sealed.kdf, cloud);
            if (result.status === "conflict") {
              if (self.showSettings) self.settingsError = "云端记录有更新，请重新点击修改主密码。";
              return;
            }

            self.envelope = result.envelope;
            self.syncRevision = result.revision;
            self.lastSyncedAt = result.updatedAt;
            var pending = self.editRevision !== editRevision;
            if (!pending) self.hasPendingLocalChanges = false;
            SYNC.writeLocalState({
              revision: result.revision,
              envelope: result.envelope,
              updatedAt: result.updatedAt,
              pendingPush: false
            });
            if (self.phase === "unlocked" && self.key === key) {
              self.key = sealed.key;
              self.kdf = sealed.kdf;
              self.closeSettings();
              self.showToast("主密码已更新并同步至云端", "success");
            }
          }).catch(function (error) {
            if (self.showSettings) self.settingsError = "主密码修改结果未确认：" + error.message;
          });
          await this.saveChain;
        } finally { this.busy = false; }
      },

      /* ---------------- 列表交互 ---------------- */
      clearSearch: function () { this.search = ""; this.$refs.searchInput?.focus(); },
      folderCount: function (id) {
        if (!this.doc) return 0;
        return this.doc.items.filter(function (it) { return it.folderId === id; }).length;
      },
      /** @param {KeyboardEvent} event @param {"newMenu" | "moreMenu"} refName */
      onMenuKeydown: function (event, refName) {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        var root = this.$refs[refName];
        if (!root) return;
        var items = Array.prototype.slice.call(root.querySelectorAll(".menu-item"));
        if (!items.length) return;
        event.preventDefault();
        var idx = items.indexOf(document.activeElement);
        if (event.key === "Home") { items[0].focus(); return; }
        if (event.key === "End") { items[items.length - 1].focus(); return; }
        var step = event.key === "ArrowDown" ? 1 : -1;
        var next = idx < 0 ? (step > 0 ? 0 : items.length - 1) : (idx + step + items.length) % items.length;
        items[next].focus();
      },
      toggleNewMenu: function () {
        if (this.menuNew) { this.closeNewMenu(); return; }
        this.closeMoreMenu();
        this.closeFilterMenu();
        this.menuNew = true;
        this.$nextTick(function () { this.$refs.newMenu?.querySelector(".menu-item")?.focus(); });
      },
      closeNewMenu: function (focus) {
        if (!this.menuNew) return;
        this.menuNew = false;
        if (focus) this.$refs.newTrigger?.focus();
      },
      toggleMoreMenu: function () {
        if (this.menuMore) { this.closeMoreMenu(); return; }
        this.closeNewMenu();
        this.closeFilterMenu();
        this.menuMore = true;
        this.$nextTick(function () { this.$refs.moreMenu?.querySelector(".menu-item")?.focus(); });
      },
      closeMoreMenu: function (focus) {
        if (!this.menuMore) return;
        this.menuMore = false;
        if (focus) this.$refs.moreTrigger?.focus();
      },
      runMoreAction: function (action) {
        this.closeMoreMenu();
        if (action === "generator") this.openGenerator();
        else if (action === "security") this.openSecurity();
        else if (action === "io") this.showIo = true;
        else if (action === "settings") this.showSettings = true;
      },
      toggleFilterMenu: function () {
        if (this.menuFilter) { this.closeFilterMenu(); return; }
        this.closeNewMenu();
        this.closeMoreMenu();
        this.menuFilter = true;
        this.$nextTick(function () { this.$refs.filterMenu?.querySelector(".filter-opt")?.focus(); });
      },
      closeFilterMenu: function (focus) {
        if (!this.menuFilter) return;
        this.menuFilter = false;
        this.folderMenuId = null;
        this.cancelAddFolder();
        if (focus) this.$refs.filterTrigger?.focus();
      },
      onFilterEsc: function () {
        if (this.addingFolder) { this.cancelAddFolder(); return; }
        if (this.folderMenuId) {
          var id = this.folderMenuId;
          this.folderMenuId = null;
          this.$nextTick(function () {
            this.$refs.filterMenu?.querySelector('[data-folder-trigger="' + id + '"]')?.focus();
          });
          return;
        }
        this.closeFilterMenu(true);
      },
      toggleFolderMenu: function (id) {
        this.folderMenuId = this.folderMenuId === id ? null : id;
      },
      onRenameFolder: function (f) {
        this.folderMenuId = null;
        this.renameFolder(f);
      },
      onDeleteFolder: function (f) {
        this.folderMenuId = null;
        this.deleteFolder(f);
      },
      selectFilter: function (key) {
        this.closeFilterMenu();
        this.setFilter(key);
      },
      selectFolder: function (id) {
        this.closeFilterMenu();
        this.setFolder(id);
      },
      viewConflicts: function () {
        this.closeNewMenu();
        this.closeMoreMenu();
        this.closeFilterMenu();
        this.filterConflict = true;
        this.filterType = "all";
        this.filterFolder = null;
        this.search = "";
        this.backToList(false);
      },
      clearFilters: function (focus) {
        this.filterConflict = false;
        this.filterType = "all";
        this.filterFolder = null;
        this.closeFilterMenu();
        this.backToList(false);
        if (focus) this.$nextTick(function () { this.$refs.filterTrigger?.focus(); });
      },
      setFilter: function (key) {
        this.filterConflict = false;
        this.filterType = key;
        this.filterFolder = null;
        this.backToList(false);
      },
      setFolder: function (id) {
        this.filterConflict = false;
        this.filterType = "all";
        this.filterFolder = id;
        this.backToList(false);
      },
      backToList: function (focus) {
        this.uiView = "list";
        this.selectedId = null;
        this.editor = null;
        this.draft = null;
        this.revealed = {};
        this.closeNewMenu();
        this.closeMoreMenu();
        this.closeFilterMenu();
        var target = this.returnFocus;
        this.returnFocus = null;
        if (focus !== false) this.$nextTick(function () {
          if (target?.isConnected) target.focus();
          else this.$refs.searchInput?.focus();
        });
      },
      openItem: function (it, event) {
        this.returnFocus = event?.currentTarget || null;
        this.selectedId = it.id;
        this.revealed = {};
        this.editor = null; this.draft = null;
        this.uiView = "detail";
        this.$nextTick(function () { this.$refs.detailTitle?.focus(); });
      },
      jumpToItem: function (id) {
        this.closeSecurity();
        if (!this.doc) return;
        var it = this.doc.items.find(function (x) { return x.id === id; });
        if (it) { this.filterConflict = false; this.filterType = "all"; this.filterFolder = null; this.search = ""; this.openItem(it); }
      },

      /* ---------------- CRUD ---------------- */
      newItem: function (type) {
        this.closeNewMenu();
        this.filterConflict = false;
        this.returnFocus = this.$refs.newTrigger;
        var draft = buildEmptyDraft(type);
        draft.folderId = this.filterFolder;
        this.draft = draft;
        this.editor = draft;
        this.selectedId = null;
        this.uiView = "editor";
        if (this.filterType === "trash" || this.filterType === "totp" || this.filterType === "favorites" ||
            (this.filterType !== "all" && this.filterType !== type)) this.filterType = "all";
        this.$nextTick(function () { this.$refs.recordName?.focus(); });
      },
      editItem: function (it) {
        var draft = draftFromItem(it);
        this.draft = draft;
        this.editor = draft;
        this.uiView = "editor";
        this.revealed = {};
        this.$nextTick(function () { this.$refs.recordName?.focus(); });
      },
      cancelEdit: function () {
        if (!this.selectedId) { this.backToList(); return; }
        this.editor = null; this.draft = null;
        this.uiView = "detail";
        this.$nextTick(function () { this.$refs.detailTitle?.focus(); });
      },
      addCustomField: function () {
        this.draft.fields.push({ id: READ.uuid(), name: "", type: "text", value: "" });
      },
      saveDraft: function () {
        var d = this.draft;
        if (!d || !String(d.name || "").trim()) { this.showToast("项目名称不能为空", "error"); return; }
        if (d.type === "login" && d.login.totp !== (this.selected?.login?.totp || "") && !validTotp(d.login.totp)) {
          this.showToast("请输入有效的 Base32 密钥或 TOTP 链接", "error");
          return;
        }
        if (d._isNew) {
          var item = draftToItem(d);
          item.createdAt = Date.now(); item.updatedAt = Date.now();
          this.doc.items.unshift(item);
          this.selectedId = item.id;
        } else {
          var existing = this.doc.items.find(function (x) { return x.id === d.id; });
          if (!existing) { this.showToast("项目已被删除", "error"); return; }
          var oldPw = existing.login && existing.login.password;
          var updated = draftToItem(d);
          updated.createdAt = existing.createdAt;
          updated.updatedAt = nextItemStamp(existing);
          if (d.type === "login" && updated.login.password !== oldPw) {
            var hist = (existing.passwordHistory || []).slice();
            if (oldPw) hist.unshift({ password: oldPw, updatedAt: Date.now() });
            var limit = Number(this.doc.settings.passwordHistoryLimit || 5);
            updated.passwordHistory = hist.slice(0, limit);
          } else {
            updated.passwordHistory = existing.passwordHistory || [];
          }
          var idx = this.doc.items.indexOf(existing);
          this.doc.items.splice(idx, 1, updated);
          this.selectedId = updated.id;
        }
        this.editor = null; this.draft = null; this.uiView = "detail";
        this.revealed = {};
        this.markDirty();
        this.tickTotp();
        this.$nextTick(function () { this.$refs.detailTitle?.focus(); });
        this.showToast("已保存", "success");
      },
      deleteItem: function (id) {
        var it = this.doc.items.find(function (x) { return x.id === id; });
        if (!it) return;
        if (!window.confirm("删除「" + (it.name || "未命名") + "」？将移入回收站。")) return;
        var now = nextItemStamp(it);
        it.deletedAt = now;
        it.updatedAt = now;
        this.doc.items = this.doc.items.filter(function (x) { return x.id !== id; });
        this.doc.deleted.unshift(it);
        if (this.selectedId === id || this.editor?.id === id) this.backToList();
        this.markDirty();
        this.showToast("已移入回收站", "success");
      },
      restoreItem: function (it) {
        if (!this.doc.deleted.includes(it)) return;
        this.doc.deleted = this.doc.deleted.filter(function (entry) { return entry.id !== it.id; });
        it.updatedAt = nextItemStamp(it);
        delete it.deletedAt;
        if (!this.doc.folders.some(function (folder) { return folder.id === it.folderId; })) it.folderId = null;
        this.doc.items.unshift(it);
        this.markDirty();
        this.search = "";
        this.filterConflict = false;
        this.filterType = "all";
        this.filterFolder = null;
        this.openItem(it);
        this.tickTotp();
        this.showToast("已恢复记录", "success");
      },
      purgeItem: function (it) {
        if (!this.doc.deleted.includes(it) || !window.confirm("永久删除「" + (it.name || "未命名") + "」？此操作无法撤销。")) return;
        this.doc.deleted = this.doc.deleted.filter(function (entry) { return entry.id !== it.id; });
        this.doc.purged.push({ id: it.id, purgedAt: nextItemStamp(it) });
        this.markDirty();
        this.backToList();
        this.showToast("已永久删除", "success");
      },
      toggleFavorite: function (it) {
        it.favorite = !it.favorite;
        it.updatedAt = nextItemStamp(it);
        this.markDirty();
      },

      /* ---------------- 文件夹 ---------------- */
      startAddFolder: function () {
        this.addingFolder = true;
        this.newFolderName = "";
        this.$nextTick(function () { this.$refs.folderInput?.focus(); });
      },
      cancelAddFolder: function () { this.addingFolder = false; this.newFolderName = ""; },
      confirmAddFolder: function () {
        var name = String(this.newFolderName || "").trim();
        this.addingFolder = false;
        this.newFolderName = "";
        if (!name) return;
        this.doc.folders.push({ id: READ.uuid(), name: name, createdAt: Date.now(), updatedAt: Date.now() });
        this.markDirty();
      },
      renameFolder: function (f) {
        var name = window.prompt("重命名文件夹", f.name);
        if (name == null) return;
        name = String(name).trim();
        if (!name) return;
        f.name = name; f.updatedAt = Date.now();
        this.markDirty();
      },
      deleteFolder: function (f) {
        if (!window.confirm("删除文件夹「" + f.name + "」？其中的项目会移到「无文件夹」。")) return;
        var now = Date.now();
        this.doc.folders = this.doc.folders.filter(function (x) { return x.id !== f.id; });
        if (!Array.isArray(this.doc.deletedFolders)) this.doc.deletedFolders = [];
        this.doc.deletedFolders.unshift({ id: f.id, deletedAt: now });
        var fid = f.id;
        this.doc.items.forEach(function (it) { if (it.folderId === fid) { it.folderId = null; it.updatedAt = now; } });
        if (this.filterFolder === f.id) this.filterFolder = null;
        this.markDirty();
      },

      /* ---------------- 定时 ---------------- */
      tick: function () {
        if (this.phase === "unlocked" && this.lockDeadline && Date.now() >= this.lockDeadline) this.lock();
        this.nowTs = Date.now();               // 供锁定倒计时 / 同步点等计时显示
        if (this.phase === "unlocked") this.tickTotp();
      },
      tickTotp: async function () {
        if (!this.doc) return;
        var items = this.doc.items.filter(function (it) { return it.type === "login" && it.login && it.login.totp; });
        var key = this.key;
        var draftTotp = this.draft?.login?.totp || "";
        var jobs = items.map(function (it) { return { id: it.id, secret: it.login.totp }; });
        if (draftTotp && validTotp(draftTotp)) jobs.push({ id: "__draft__", secret: draftTotp });
        if (!jobs.length) { this.totpMap = {}; return; }
        var results = await Promise.all(jobs.map(function (j) {
          return READ.calcTotpNow(j.secret).then(function (r) { return { id: j.id, r: r }; }, function () { return { id: j.id, r: null }; });
        }));
        if (this.phase !== "unlocked" || this.key !== key || (this.draft?.login?.totp || "") !== draftTotp) return;
        var map = {};
        results.forEach(function (x) { if (x.r) map[x.id] = x.r; });
        this.totpMap = map;
      },

      /* ---------------- 生成器 ---------------- */
      openGenerator: function (mode, forDraft) {
        if (mode) this.gen.mode = mode;
        this.generatorTarget = forDraft ? "draft" : null;
        this.showGenerator = true;
        this.regenerate();
      },
      closeGenerator: function () {
        this.showGenerator = false;
        this.generatorTarget = null;
        this.generatorResult = "";
      },
      regenerate: function () {
        var mode = this.gen.mode;
        if (mode === "passphrase") this.generatorResult = READ.generatePassphrase(this.gen);
        else if (mode === "pin") this.generatorResult = READ.generatePin(this.gen);
        else this.generatorResult = READ.generatePassword(this.gen);
        this.persistUi();
      },
      regenIfNeeded: function () { this.regenerate(); },
      copyGenerator: function () { this.copyField(this.generatorResult, "已复制", true); },
      applyGeneratorToDraft: function () {
        if (this.draft && this.draft.type === "login") {
          this.draft.login.password = this.generatorResult;
          this.draft._revealPw = true;
          this.showToast("已填入当前条目密码", "success");
          this.closeGenerator();
        }
      },

      /* ---------------- 安全检查 ---------------- */
      openSecurity: function () { this.showSecurity = true; this.runSecurityCheck(); },
      closeSecurity: function () {
        this.showSecurity = false;
        this.security = null;
        this.revealed = {};
      },
      runSecurityCheck: async function () {
        this.securityLoading = true;
        try {
          var key = this.key;
          var report = await READ.analyzePasswords(this.doc.items);
          if (this.showSecurity && this.key === key) {
            this.security = report;
            this.secFilter = "all";
          }
        } finally { this.securityLoading = false; }
      },

      /* ---------------- 导入导出 ---------------- */
      closeIo: function () { this.showIo = false; this.importFile = null; this.backupPassword = ""; },
      closeSettings: function () {
        this.showSettings = false;
        this.newMaster = "";
        this.newMaster2 = "";
        this.settingsError = "";
      },
      onImportFile: function (e) {
        var f = e.target.files && e.target.files[0];
        this.importFile = f || null;
      },
      doExport: async function () {
        if (this.busy || this.phase !== "unlocked") return;
        var content, filename;
        if (this.exportFormat === "encrypted") {
          if (this.backupPassword.length < 12) {
            this.showToast("加密备份密码至少 12 位。", "error");
            return;
          }
          var epoch = this.unlockEpoch;
          this.busy = true;
          try {
            var sealed = await READ.sealVault(this.doc, this.backupPassword, READ.KDF_ITERATIONS,
              { purpose: "backup", id: READ.uuid(), generation: 1, revision: 0, parent: "" });
            if (this.unlockEpoch !== epoch || !this.showIo) return;
            await download("kvault-encrypted.json", JSON.stringify({ format: "kvault-encrypted", envelope: sealed.envelope }), "application/json");
            this.showToast("加密备份已导出", "success");
          } catch (error) {
            this.showToast("加密备份失败：" + error.message, "error");
          } finally {
            this.backupPassword = "";
            this.busy = false;
          }
          return;
        }
        if (!window.confirm("此格式包含明文密码和验证码种子。确认导出？")) return;
        if (this.exportFormat === "bitwarden_json") {
          content = JSON.stringify(READ.toBitwardenJson(this.doc), null, 2);
          filename = "kvault-bitwarden.json";
        } else if (this.exportFormat === "bitwarden_csv") {
          content = READ.toBitwardenCsv(this.doc);
          filename = "kvault-bitwarden.csv";
        } else {
          content = READ.nativeExport(this.doc);
          filename = "kvault-vault.json";
        }
        this.busy = true;
        try {
          await download(filename, content, this.exportFormat === "bitwarden_csv" ? "text/csv" : "application/json");
          this.showToast("导出完成", "success");
        } catch (error) {
          this.showToast("导出失败：" + error.message, "error");
        } finally {
          this.busy = false;
        }
      },
      doImport: async function () {
        if (!this.importFile) return;
        this.busy = true;
        try {
          var key = this.key;
          if (this.importFile.size > 8 * 1024 * 1024) throw new Error("导入文件超过 8 MiB。");
          var text = await this.importFile.text();
          if (!this.showIo || this.key !== key) return;
          var fmt = this.importFormat;
          if (fmt === "auto") {
            var head = text.trimStart();
            if (head.charAt(0) === "{" || head.charAt(0) === "[") {
              var probe = JSON.parse(text);
              fmt = probe?.format === "kvault-encrypted" ? "encrypted" :
                (probe && (probe.vault || probe.format === "kvault-vault")) ? "native" : "bitwarden_json";
            } else fmt = "bitwarden_csv";
          }
          var imported;
          if (fmt === "encrypted") {
            var backup = JSON.parse(text);
            if (backup.format !== "kvault-encrypted" || backup.envelope?.context?.purpose !== "backup" || !this.backupPassword) {
              throw new Error("请选择加密备份并输入备份密码。");
            }
            imported = (await READ.openVault(this.backupPassword, backup.envelope)).doc;
            if (!this.showIo || this.key !== key) return;
          } else if (fmt === "native") imported = READ.nativeImport(JSON.parse(text));
          else if (fmt === "bitwarden_json") imported = READ.fromBitwardenJson(JSON.parse(text));
          else imported = READ.fromBitwardenCsv(text);
          imported = normalizeDoc(imported);
          if (fmt === "encrypted" && !this.doc.items.length && !this.doc.deleted.length &&
              !this.doc.purged.length && !this.doc.folders.length && !this.doc.deletedFolders.length) {
            this.doc = imported;
            this.markDirty();
            this.resetAutoLock();
            this.tickTotp();
            this.showToast("已从加密备份恢复密码库", "success");
            this.closeIo();
            return;
          }

          // 合并：文件夹按名去重，条目追加
          var self = this;
          var folderMap = Object.create(null);
          var itemIds = new Set(this.doc.items.concat(this.doc.deleted, this.doc.purged).map(function (it) { return it.id; }));
          this.doc.folders.forEach(function (f) { folderMap[f.name.toLowerCase()] = f.id; });
          (imported.folders || []).forEach(function (f) {
            var key = f.name.toLowerCase();
            if (folderMap[key] == null) {
              var nf = { id: READ.uuid(), name: f.name, createdAt: Date.now(), updatedAt: Date.now() };
              self.doc.folders.push(nf);
              folderMap[key] = nf.id;
            }
          });
          var added = 0;
          var deleted = new Set(imported.deleted || []);
          (imported.items || []).concat(fmt === "encrypted" ? imported.deleted || [] : []).forEach(function (it) {
            if (!it.id || itemIds.has(it.id)) it.id = READ.uuid();
            itemIds.add(it.id);
            if (it.folderId) {
              var fname = (imported.folders || []).find(function (f) { return f.id === it.folderId; });
              it.folderId = fname ? folderMap[fname.name.toLowerCase()] : null;
            }
            it.createdAt = it.createdAt || Date.now();
            it.updatedAt = Date.now();
            (deleted.has(it) ? self.doc.deleted : self.doc.items).unshift(it);
            added += 1;
          });
          this.markDirty();
          this.showToast("已导入 " + added + " 条记录", "success");
          this.closeIo();
        } catch (e) {
          this.showToast("导入失败：" + e.message, "error");
        } finally { this.busy = false; }
      }
    }
  });

  /* ================= 辅助函数（组件外部，纯函数） ================= */
  var collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

  function nextItemStamp(item) {
    return Math.max(Date.now(), num(item.updatedAt) + 1, num(item.deletedAt) + 1, num(item.createdAt) + 1);
  }

  function validTotp(value) {
    var input = String(value || "").trim();
    if (!input) return true;
    if (/^otpauth:/i.test(input) && !/^otpauth:\/\/totp\//i.test(input)) return false;
    var secret = READ.parseTotpConfig(input).secret.replace(/[\s-]/g, "");
    return /^[a-z2-7]{2,}=*$/i.test(secret) && READ.base32ToBytes(secret).length > 0;
  }

  function num(v) { return Number(v) || 0; }

  function bySortDir(sort) {
    if (sort === "name") return function (a, b) { return collator.compare(a.name || "", b.name || ""); };
    if (sort === "created") return function (a, b) { return num(b.createdAt) - num(a.createdAt); };
    return function (a, b) { return num(b.updatedAt) - num(a.updatedAt); };
  }

  function emptyDoc() {
    return {
      schema: 1,
      vaultId: READ.uuid(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      settings: { autoLockMinutes: 15, clipboardClearSeconds: 30, itemSort: "edited", folderSort: "name", passwordHistoryLimit: 5, showFavicons: false },
      folders: [],
      deletedFolders: [],
      items: [],
      deleted: [],
      purged: []
    };
  }

  function normalizeDoc(doc) {
    if (!doc || typeof doc !== "object") return emptyDoc();
    doc.schema = 1;
    doc.vaultId = doc.vaultId || READ.uuid();
    doc.createdAt = num(doc.createdAt) || Date.now();
    doc.updatedAt = num(doc.updatedAt) || Date.now();
    doc.settings = Object.assign({ autoLockMinutes: 15, clipboardClearSeconds: 30, itemSort: "edited", folderSort: "name", passwordHistoryLimit: 5, showFavicons: false }, doc.settings || {});
    doc.folders = Array.isArray(doc.folders) ? doc.folders : [];
    doc.deletedFolders = Array.isArray(doc.deletedFolders) ? doc.deletedFolders : [];
    doc.items = Array.isArray(doc.items) ? doc.items : [];
    doc.deleted = Array.isArray(doc.deleted) ? doc.deleted : [];
    doc.purged = Array.isArray(doc.purged) ? doc.purged : [];
    doc.items.concat(doc.deleted).forEach(function (it) {
      it.id = it.id || READ.uuid();
      it.type = ["login", "card", "identity", "note"].includes(it.type) ? it.type : "login";
      it.fields = Array.isArray(it.fields) ? it.fields : [];
      it.favorite = !!it.favorite;
      it.passwordHistory = Array.isArray(it.passwordHistory) ? it.passwordHistory : [];
      if (it.type === "login" && !it.login) it.login = { username: "", password: "", totp: "", uris: [] };
      if (it.type === "login" && !Array.isArray(it.login.uris)) it.login.uris = [];
      if (it.type === "card" && !it.card) it.card = { cardholderName: "", number: "", brand: "", expMonth: "", expYear: "", code: "" };
      if (it.type === "identity" && !it.identity) it.identity = emptyIdentity();
    });
    return doc;
  }

  function buildEmptyDraft(type) {
    var d = {
      id: READ.uuid(), type: type, name: "", folderId: null, favorite: false, notes: "",
      fields: [], _isNew: true, _revealPw: false
    };
    if (type === "login") d.login = { username: "", password: "", totp: "", uris: [] };
    if (type === "card") d.card = { cardholderName: "", number: "", brand: "", expMonth: "", expYear: "", code: "" };
    if (type === "identity") d.identity = emptyIdentity();
    return d;
  }

  function draftFromItem(it) {
    var d = {
      id: it.id, type: it.type, name: it.name || "", folderId: it.folderId || null,
      favorite: !!it.favorite, notes: it.notes || "",
      fields: (it.fields || []).map(function (f) { return { id: f.id, name: f.name, type: f.type, value: f.value }; }),
      _isNew: false, _revealPw: false
    };
    if (it.type === "login") d.login = { username: it.login.username || "", password: it.login.password || "", totp: it.login.totp || "", uris: (it.login.uris || []).map(function (u) { return { uri: u.uri, match: u.match == null ? null : u.match }; }) };
    if (it.type === "card") d.card = Object.assign({ cardholderName: "", number: "", brand: "", expMonth: "", expYear: "", code: "" }, it.card || {});
    if (it.type === "identity") d.identity = Object.assign(emptyIdentity(), it.identity || {});
    return d;
  }

  function draftToItem(d) {
    var it = {
      id: d.id, type: d.type, name: String(d.name || "").trim(), folderId: d.folderId || null,
      favorite: !!d.favorite, notes: d.notes || "", reprompt: !!d.reprompt,
      fields: (d.fields || []).filter(function (f) { return String(f.name || "").trim(); }).map(function (f) {
        return { id: f.id || READ.uuid(), name: String(f.name).trim(), type: f.type, value: f.value };
      }),
      createdAt: 0, updatedAt: 0, deletedAt: null, passwordHistory: []
    };
    if (d.type === "login") it.login = { username: d.login.username || "", password: d.login.password || "", totp: (d.login.totp || "").trim(), uris: (d.login.uris || []).filter(function (u) { return u && u.uri; }) };
    if (d.type === "card") it.card = d.card;
    if (d.type === "identity") it.identity = d.identity;
    return it;
  }

  async function download(filename, content, mime) {
    var blob = new Blob([content], { type: (mime || "application/octet-stream") + ";charset=utf-8" });
    var handoff = await window.KVault.scheduleDownload({ blob: blob, fileName: filename });
    if (handoff.kind !== "handed-off" || handoff.method !== "blob") {
      throw new Error(("feedback" in handoff && handoff.feedback?.message) || "浏览器未能开始保存文件，请检查下载权限。");
    }
  }

  vaultApp.component("vault-seal", {
    props: { compact: Boolean },
    render: VaultRender.seal
  });

  vaultApp.directive("seal-motion", {
    mounted: function (element) {
      var preference = window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
      var frame = 0;
      var latest;
      var controller = new AbortController();
      var options = { passive: true, signal: controller.signal };
      function enabled() { return preference.matches && document.documentElement.dataset.perf !== "low"; }
      function reset() {
        cancelAnimationFrame(frame);
        frame = 0;
        element.style.removeProperty("--seal-tilt-x");
        element.style.removeProperty("--seal-tilt-y");
      }
      element.addEventListener("pointermove", function (event) {
        if (!enabled() || event.pointerType === "touch") return;
        latest = event;
        if (frame) return;
        frame = requestAnimationFrame(function () {
          frame = 0;
          if (!enabled()) { reset(); return; }
          var rect = element.getBoundingClientRect();
          var x = (latest.clientX - rect.left) / rect.width - .5;
          var y = (latest.clientY - rect.top) / rect.height - .5;
          element.style.setProperty("--seal-tilt-x", (-y * 16) + "deg");
          element.style.setProperty("--seal-tilt-y", (x * 20) + "deg");
        });
      }, options);
      element.addEventListener("pointerleave", reset, options);
      preference.addEventListener("change", reset, { signal: controller.signal });
      element.vaultSealCleanup = function () { reset(); controller.abort(); };
    },
    beforeUnmount: function (element) { element.vaultSealCleanup(); }
  });

  vaultApp.directive("vault-dialog", {
    mounted: function (dialog) { dialog.showModal(); },
    beforeUnmount: function (dialog) { dialog.close(); }
  });
  window.KVaultControls?.installVue(vaultApp);
  vaultApp.mount("#app");
})();
