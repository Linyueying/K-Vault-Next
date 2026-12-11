;(function () {
  "use strict";
  // 私有上传历史与访问状态；不在加载脚本时读取会话或存储。
  window.KVaultUploadHistory = ({ transfers, STORAGE_META }) => ({
    records(transferRetryId) { return { uploadHistory: [], historyScope: "", transferRecordsAllowed: false, transferRetryId,
        transferRetryRecord: null, transferRetryChecking: false, transferRetryError: "" }; },
    authDefaults: { isAuthenticated: false, authRequired: false, uploadAccessMessage: "" },
    accessDefaults: { storageState: "pending", authChecking: true, isGuest: false, guestUploadConfig: null, guestBlocked: false },
    filters() { return {
      historyCleanupRunning: false, historyCleanupProgress: { checked: 0, total: 0 },
      historySearch: "", historySort: "time-desc", historyView: "grid", historyTypeFilter: "all", historyOptionsOpen: false,
      historyMaxItems: 500, historyTypeTabs: [
        { value: "all", label: "全部" }, { value: "image", label: "图片" }, { value: "video", label: "视频" },
        { value: "audio", label: "音频" }, { value: "doc", label: "文档" }, { value: "other", label: "其他" },
      ] }; },
    computed: {
      loginUrl() {
        const back = this.routeHref ? new URL(this.routeHref, window.location.origin) : window.location;
        const target = back.pathname + back.search;
        return "/login.html?redirect=" + encodeURIComponent(target);
      },
      historyStats() {
        const list = this.uploadHistory || [];
        const totalSize = list.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
        return { count: list.length, totalSize };
      },
      historyTypeCounts() {
        const counts = { all: this.uploadHistory.length, image: 0, video: 0, audio: 0, doc: 0, other: 0 };
        this.uploadHistory.forEach((it) => {
          const cat = this.getFileCategory(this.getDisplayName(it));
          if (counts[cat] === undefined) counts[cat] = 0;
          counts[cat]++;
        });
        return counts;
      },
      historyFiltered() {
        const kw = (this.historySearch || "").trim().toLowerCase();
        let list = this.uploadHistory.slice();
        if (kw) {
          list = list.filter((it) => {
            const name = String(this.getDisplayName(it) || "").toLowerCase();
            const url = String(it.url || "").toLowerCase();
            return name.includes(kw) || url.includes(kw);
          });
        }
        if (this.historyTypeFilter !== "all") list = list.filter((it) => this.getFileCategory(this.getDisplayName(it)) === this.historyTypeFilter);
        return list;
      },
      /* 本地历史的精简双路，阈值比 QUEUE_LEAN_LIMIT 宽松一些：
         历史列表一次性可见的条目本来就少（网格 4 列、滚动才看得见），
         但它的规模可以到 historyMaxItems=500，而且**每个日期分组各一个
         transition-group** —— 分组一多就是 FG 套：500 行每渲染一次就要
         做 500 次 getBoundingClientRect，且 shouldUpdateComponent 全程放行。
         超过阈值后换普通 <div>，与 resultListWrap 同套路。 */
      historyLean() { return this.historySorted.length > 40; },
      historyListWrap() { return this.historyLean ? "div" : Vue.TransitionGroup; },
      historySorted() {
        const arr = this.historyFiltered.slice();
        switch (this.historySort) {
          case "time-asc": arr.sort((a, b) => (a.uploadTime || 0) - (b.uploadTime || 0)); break;
          case "name-asc": arr.sort((a, b) => String(this.getDisplayName(a)).localeCompare(String(this.getDisplayName(b)), "zh-CN")); break;
          case "size-desc": arr.sort((a, b) => (b.size || 0) - (a.size || 0)); break;
          default: arr.sort((a, b) => (b.uploadTime || 0) - (a.uploadTime || 0));
        }
        return arr;
      },
      historyGroups() {
        const list = this.historySorted;
        if (!this.historySort.startsWith("time")) return [{ label: "", items: list }];
        const dayMs = 86400000;
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const defs = [
          { label: "今天", from: startOfToday, to: Infinity },
          { label: "昨天", from: startOfToday - dayMs, to: startOfToday },
          { label: "最近 7 天", from: startOfToday - 7 * dayMs, to: startOfToday - dayMs },
          { label: "最近 30 天", from: startOfToday - 30 * dayMs, to: startOfToday - 7 * dayMs },
          { label: "更早", from: 0, to: startOfToday - 30 * dayMs },
        ];
        const groups = [];
        defs.forEach((def) => {
          const items = list.filter((it) => { const t = it.uploadTime || 0; return t >= def.from && t < def.to; });
          if (items.length) groups.push({ label: def.label, items });
        });
        return groups;
      },
      historyAllSelected() { const list = this.historySorted; return list.length > 0 && list.every((it) => it.selected); },
      historySelectedCount() { return this.historySorted.filter((it) => it.selected).length; },
    },
    methods: {
      formatHistoryTime(ts) {
        if (!ts) return "未知时间";
        const d = new Date(ts);
        if (isNaN(d.getTime())) return "未知时间";
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
        const y = new Date(now.getTime() - 86400000);
        if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
      },
      /* 历史落盘 = 一次全表 JSON.stringify + 一次同步的 localStorage.setItem。
         单文件上传时写一次无所谓；批量上传时每完成一个文件都会各写一次 ——
         100 个文件就是 100 次整表序列化，而 localStorage 是同步 API，每次都会把
         主线程钉住若干毫秒。这里改成防抖写：窗口内的多次变更合并为一次落盘，
         关页 / 卸载时再强制补写（见 flushHistoryNow 的调用方）。 */
      persistHistory(options) {
        if (options && options.immediate) {
          if (this._historyFlushTimer) { clearTimeout(this._historyFlushTimer); this._historyFlushTimer = null; }
          this.flushHistoryNow();
          return;
        }
        if (this._historyFlushTimer) return;
        this._historyFlushTimer = setTimeout(() => {
          this._historyFlushTimer = null;
          this.flushHistoryNow();
        }, 800);
      },
      /** @param {string} key Authorized browser history bucket, or empty while identity is unknown. */
      selectHistoryScope(key) {
        if (this.historyScope === key) return;
        if (this._historyFlushTimer) this.persistHistory({ immediate: true });
        this.uploadHistory = [];
        this.historyScope = key;
        if (key) this.loadHistory();
      },
      flushHistoryNow() {
        if (!this.historyScope) return;
        try {
          const serialized = this.uploadHistory.map((it) => ({
            id: it.id, name: it.name, fileName: it.fileName, url: it.url,
            size: it.size, storageMode: it.storageMode, folderPath: it.folderPath,
            uploadTime: it.uploadTime,
            shareSlug: it.shareSlug || "", sharePath: it.sharePath || "",
            shareExpiresAt: Number(it.shareExpiresAt) || 0,
            shareProtected: Boolean(it.shareProtected),
          }));
          localStorage.setItem(this.historyScope, JSON.stringify(serialized));
        } catch (e) {
          try {
            this.uploadHistory = this.uploadHistory.slice(0, Math.max(50, Math.floor(this.uploadHistory.length / 2)));
            localStorage.setItem(this.historyScope, JSON.stringify(this.uploadHistory));
          } catch (_) {}
        }
      },
      loadHistory() {
        try {
          const raw = localStorage.getItem(this.historyScope);
          if (!raw) return;
          const arr = JSON.parse(raw);
          if (!Array.isArray(arr)) return;
          this.uploadHistory = arr.map((it, i) => ({
            id: it.id || `h_legacy_${i}_${Math.random().toString(36).slice(2, 6)}`,
            name: it.name || "", fileName: it.fileName || it.name || "未命名文件",
            url: it.url || it.path || "", size: Number(it.size) || 0,
            storageMode: it.storageMode || "", folderPath: it.folderPath || "",
            uploadTime: Number(it.uploadTime || it.time) || 0, selected: false,
            shareSlug: it.shareSlug || "", sharePath: it.sharePath || "",
            shareExpiresAt: Number(it.shareExpiresAt) || 0,
            shareProtected: Boolean(it.shareProtected),
          }));
        } catch (e) { this.uploadHistory = []; }
      },
      addToHistory(file, modeOverride, folderPath = this.folderPath, ownerScope = this.historyScope) {
        // Capture the completed task's destination on the result, not the current picker.
        file.folderPath = folderPath ?? "";
        if (!this.historyScope || ownerScope !== this.historyScope) return;
        const url = this.getCleanFileUrl(file);
        const resolvedMode = modeOverride || file.storageMode || this.storageMode;
        const entry = {
          id: `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          name: file.name || "", fileName: file.fileName || file.name || "未命名文件",
          url: file.url || file.path || "", size: Number(file.size) || 0,
          storageMode: resolvedMode, folderPath: folderPath || "",
          uploadTime: Date.now(), selected: false,
          shareSlug: file.shareSlug || "", sharePath: file.sharePath || "",
          shareExpiresAt: Number(file.shareExpiresAt) || 0,
          shareProtected: Boolean(file.shareProtected),
        };
        const dupIdx = this.uploadHistory.findIndex((it) => this.getCleanFileUrl(it) === url);
        if (dupIdx > -1) this.uploadHistory.splice(dupIdx, 1);
        this.uploadHistory.unshift(entry);
        if (this.uploadHistory.length > this.historyMaxItems) this.uploadHistory = this.uploadHistory.slice(0, this.historyMaxItems);
        this.persistHistory();
      },
      async clearHistory() {
        if (!this.uploadHistory.length) return;
        const clearOk = await this.confirmDanger(`将清空全部 ${this.uploadHistory.length} 条本地历史记录。\n\n清空后无法恢复。`, {
          title: "清空历史",
          subtitle: "危险操作",
          confirmText: "全部清空",
          cancelText: "再想想",
          note: "仅影响本地记录，云端文件不受影响",
        });
        if (!clearOk) return;
        this.uploadHistory = [];
        try { localStorage.removeItem(this.historyScope); } catch (e) {}
        this.showToast("本地历史已清空", "success");
      },
      historyDelete(item) {
        const idx = this.uploadHistory.findIndex((it) => it.id === item.id);
        if (idx > -1) this.uploadHistory.splice(idx, 1);
        this.persistHistory();
        this.showToast("已删除该历史记录");
      },
      markHistoryAsMissing(url) {
        const cleanUrl = (u) => { if (!u) return ''; return u.startsWith('http') ? u : `${this.baseURL}${u}`; };
        const target = cleanUrl(url);
        const hit = this.uploadHistory.filter((it) => cleanUrl(this.getCleanFileUrl(it)) === target);
        if (!hit.length) return;
        const ids = new Set(hit.map((it) => it.id));
        this.uploadHistory = this.uploadHistory.filter((it) => !ids.has(it.id));
        this.persistHistory();
      },
      async cleanupExpiredHistory() {
        if (!this.uploadHistory.length) { this.showToast("历史记录为空"); return; }
        if (this.historyCleanupRunning) return;
        this.historyCleanupRunning = true;
        this.historyCleanupProgress = { checked: 0, total: this.uploadHistory.length };
        const items = [...this.uploadHistory];
        const expiredIds = new Set();
        let cursor = 0;
        const CONCURRENCY = 5;
        const worker = async () => {
          while (true) {
            const i = cursor++;
            if (i >= items.length) return;
            const item = items[i];
            const url = this.getCleanFileUrl(item);
            try {
              const res = await fetch(url, { method: 'HEAD', credentials: 'include' });
              if (res.status === 404 || res.status === 410) expiredIds.add(item.id);
            } catch (e) {}
            this.historyCleanupProgress.checked++;
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
        if (expiredIds.size > 0) {
          this.uploadHistory = this.uploadHistory.filter((it) => !expiredIds.has(it.id));
          this.persistHistory();
          this.showToast(`已清理 ${expiredIds.size} 条失效记录`, "success");
        } else {
          this.showToast("没有发现失效记录", "info");
        }
        this.historyCleanupRunning = false;
      },
      async deleteHistorySelected() {
        const list = this.historySorted.filter((it) => it.selected);
        if (!list.length) return;
        if (this.historyBatchBusy) return;
        if (!(await this.confirmDeleteFromCloud(list.length))) return;
        this.historyBatchBusy = true;
        try {
          await this.deleteItemsFromCloud(list, (item) => {
            this.uploadHistory = this.uploadHistory.filter((it) => it !== item);
            this.persistHistory();
          });
        } finally { this.historyBatchBusy = false; }
      },
      toggleHistorySelectAll() {
        const target = !this.historyAllSelected;
        this.historySorted.forEach((it) => { it.selected = target; });
      },
      historyCopyLink(item) { return this.copyLinkText(this.formatLink(item), "已复制链接"); },
      copyHistorySelected() {
        const list = this.historySorted.filter((it) => it.selected);
        if (!list.length) return;
        const text = list.map((it) => this.formatLink(it)).join("\n");
        return this.copyLinkText(text, `已复制 ${list.length} 条链接`);
      },
      historyPreview(item, source) { this.openPreview(item, source, this.historySorted); },
      historyDownload(item) { return this.downloadFile(item); },
      addHistorySelectedToResults() {
        const list = this.historySorted.filter((it) => it.selected);
        if (!list.length) return;
        let added = 0;
        list.forEach((it) => {
          const url = this.getCleanFileUrl(it);
          if (this.uploadedFiles.some((f) => this.getCleanFileUrl(f) === url)) return;
          this.uploadedFiles.unshift({
            name: it.name, fileName: it.fileName, url: it.url, size: it.size, selected: false,
            shareSlug: it.shareSlug || "", sharePath: it.sharePath || "",
            shareExpiresAt: Number(it.shareExpiresAt) || 0,
            shareProtected: Boolean(it.shareProtected),
          });
          added++;
        });
        if (added) this.showToast(`已加入 ${added} 条到交付结果`, "success");
        else this.showToast("所选记录已存在于结果列表中");
      },
      async exportHistory() {
        const list = this.historySorted;
        if (!list.length) return;
        const lines = list.map((it) => `${this.getDisplayName(it)}\t${this.getCleanFileUrl(it)}\t${this.formatSize(it.size)}\t${this.formatHistoryTime(it.uploadTime)}`);
        const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
        const outcome = await KVault.scheduleDownload({ blob, trackTransfer: this.isAuthenticated === true, fileName: `upload-history-${new Date().toISOString().slice(0, 10)}.txt` });
        if (outcome.kind === "handed-off") this.showToast(`已交给浏览器保存 ${list.length} 条记录`, "success");
      },
      async checkAuth() {
        const epoch = this.uploadAccessEpoch;
        this.authChecking = true;
        // During a new, gated route check keep already-authenticated owners and their outstanding
        // receipts; toggling the shared history off here would destroy the admin uploader's handles.
        const keepingOwner = Boolean(window.KVaultWorkspace && this.transferRecordsAllowed);
        if (!keepingOwner) this.selectHistoryScope("");
        this.transferRetryRecord = null;
        ++this.uploadFolderReadSeq; // ignore late directory responses from a previous identity
        this.uploadFolders = []; this.uploadFoldersFetched = false; this.expandedFolders = {};
        this.folderPath = "";
        this.uploadNodeMessage = "";
        if (!keepingOwner) this.isAuthenticated = this.transferRecordsAllowed = false;
        if (!window.KVaultWorkspace) window.KVaultTransferCenter?.setHistoryEnabled(false);
        try {
          const res = await fetch("/api/auth/check?upload=1", { credentials: "include" });
          const data = await res.json();
          if (epoch !== this.uploadAccessEpoch) return;
          if (!res.ok || typeof data?.authRequired !== "boolean" || typeof data?.authenticated !== "boolean") throw new Error("上传权限检查失败");
          // 隔空投送能力：无论后面走哪个分支（含访客早退），都要先落到 data 上。
          // 未登录时后端也会下发一份「收端够用」的最小能力（见 auth/check.js），
          // 否则扫码接收会被入口误判成"没有中转节点"。
          if (data.airdrop) {
            this.airdropCapability = data.airdrop;
            this.airdropCapabilityLoaded = true;
          }
          if (keepingOwner && !(data.authenticated === true && data.authRequired !== false)) {
            this.invalidateWorkspaceSession();
            window.dispatchEvent(new Event("kvault:session-lost"));
            return;
          }
          this.transferRecordsAllowed = data.authenticated === true && data.authRequired !== false;
          window.KVaultTransferCenter?.setHistoryEnabled(this.transferRecordsAllowed);
          if (this.transferRecordsAllowed && this.transferRetryId) {
            this.transferRetryRecord = transfers.read(this.transferRetryId);
          }
          this.authRequired = data.authRequired === true;
          this.isAuthenticated = Boolean(data.authenticated) && data.authRequired !== false;
          this.isGuest = !this.isAuthenticated;
          if (this.isAuthenticated) {
            try {
              const saved = JSON.parse(localStorage.getItem("folderTreeExpanded") || "{}");
              if (saved && typeof saved === "object" && !Array.isArray(saved)) this.expandedFolders = saved;
            } catch (_) {}
          }
          this.selectHistoryScope(this.transferRecordsAllowed ? "uploadHistory" : "kvault:guest-upload-history:v1");
          // 私有目录入口不能在会话过期时退化成投递到其他目录的访客上传。
          if (this.authRequired && this.isGuest && this.useUploadFolderHint) {
            this.guestUploadConfig = null;
            this.guestBlocked = true;
            this.storageState = "unavailable";
            this.uploadAccessMessage = "请登录后上传到指定目录";
            return;
          }
          this.guestBlocked = false;
          this.uploadAccessMessage = "";
          await this.checkStorageTarget(data.guestUpload, data.uploadBootstrap, epoch);
        } catch (e) {
          if (epoch !== this.uploadAccessEpoch) return;
          this.selectHistoryScope("");
          this.isAuthenticated = this.transferRecordsAllowed = false;
          // An inconclusive bootstrap cannot authorize private history; don't destroy another
          // independently authenticated view's active transfers on a transient network failure.
          if (!window.KVaultWorkspace) window.KVaultTransferCenter?.setHistoryEnabled(false);
          this.storageState = "error";
          this.guestBlocked = true;
          this.uploadAccessMessage = "暂时无法检查上传权限，请重试";
        } finally {
          this.authChecking = Boolean(this._uploadRouteDirty);
          // 将探测期间的点击交给已确认的隔空投送能力处理。
          if (this.pendingAirdropOpen) {
            this.pendingAirdropOpen = false;
            this.$nextTick(() => this.openAirdrop());
          }
        }
      },
      async checkStorageTarget(guestFromAuth, bootstrap, epoch = this.uploadAccessEpoch) {
        const modes = ["telegram", "r2", "s3", "discord", "huggingface", "github"];
        const hasBootstrap = bootstrap !== undefined;
        this.storageState = "pending";
        this.beginNodeSettle();
        try {
          let st, status;
          if (!hasBootstrap) {
            // Older auth handlers ignore the query and omit this field. A
            // failed, refused or malformed new response is not a downgrade.
            const response = await fetch("/api/status", { credentials: "include" });
            st = await response.json();
            if (epoch !== this.uploadAccessEpoch) return;
            status = response.status;
            if (!response.ok && !(status === 401 && this.isGuest)) throw new Error("暂时无法读取存储状态");
          } else {
            status = bootstrap?.status;
            st = bootstrap?.storage;
            const privateGuest = this.authRequired && this.isGuest;
            const validLimit = limit => Number.isSafeInteger(limit?.maxBytes) && limit.maxBytes > 0 &&
              Number.isSafeInteger(limit.directThreshold) && limit.directThreshold > 0 &&
              limit.directThreshold <= limit.maxBytes && typeof limit.supportsChunkUpload === "boolean" &&
              (limit.streamDirect === undefined || typeof limit.streamDirect === "boolean");
            const validStorage = () => {
              if (!st?.uploadLimits || typeof st.uploadLimits !== "object" || Array.isArray(st.uploadLimits)) return false;
              if (privateGuest) return st.guestUpload?.enabled === true && modes.every(mode => st[mode] === undefined) &&
                validLimit(st.uploadLimits.telegram);
              return typeof st.telegram?.configured === "boolean" && modes.every(mode => st[mode] === undefined ||
                (typeof st[mode]?.configured === "boolean" && (!st[mode].configured || validLimit(st.uploadLimits[mode]))));
            };
            if (bootstrap?.version !== 1 || (status !== 200 && status !== 401) ||
                (status === 401 && (!privateGuest || st !== null)) || (status === 200 && !validStorage())) {
              throw new Error("暂时无法读取存储状态");
            }
          }
          if (status === 401 && this.isGuest) {
            this.setGuestUploadAccess(null, 401);
            this.storageState = "unavailable";
            return;
          }
          if (!st || !(st.r2 || st.telegram || st.guestUpload || st.uploadLimits)) throw new Error("暂时无法读取存储状态");
          if (this.isGuest) this.setGuestUploadAccess(st.guestUpload || guestFromAuth, status);
          this.uploadLimits = st.uploadLimits || {};
          this.telegramAvailable = hasBootstrap && typeof st.telegram?.configured === "boolean"
            ? st.telegram.configured : null;
          const isEnabled = backend => hasBootstrap ? backend?.configured === true :
            !!(backend && (backend.connected || backend.configured || backend.enabled) && backend.enabled !== false);
          this.r2Available = isEnabled(st.r2);
          this.s3Available = isEnabled(st.s3);
          this.discordAvailable = isEnabled(st.discord);
          this.huggingfaceAvailable = isEnabled(st.huggingface);
          this.githubAvailable = isEnabled(st.github);
          if (Number.isFinite(st.smallFileThreshold) && st.smallFileThreshold > 0) this.uploadConfig.smallFileThreshold = st.smallFileThreshold;
          try {
            const savedFallback = window.KVaultDevicePrefs.get("overflowFallback");
            if (savedFallback === "0") this.overflowFallback = false;
            else if (savedFallback === "1") this.overflowFallback = true;
          } catch (e) {}
          this.restoreParallelSettings();
          let preference;
          try { preference = window.KVaultDevicePrefs.get("storageMode"); } catch (_) {}
          if (hasBootstrap) {
            if (this.guestBlocked) {
              this.storageState = "unavailable";
              return;
            }
            const eligible = modes.filter(mode =>
              (!this.isGuest || mode === "telegram" || mode === "r2") && this.isStorageAvailable(mode));
            if (!eligible.length || (preference && preference !== "auto" && !eligible.includes(preference))) {
              if (preference && Object.hasOwn(STORAGE_META, preference) && preference !== "auto") {
                this.storageMode = preference;
                this.storageTarget = STORAGE_META[preference].label;
              }
              this.uploadNodeMessage = eligible.length ? "原存储节点未配置，请选择可用节点" : "尚未配置可用的上传存储节点";
              this.storageState = "unavailable";
              return;
            }
            if (preference === "auto") {
              this.overflowFallback = true;
              try { window.KVaultDevicePrefs.set("overflowFallback", "1"); } catch (e) {}
            }
            // No saved destination: use the first configured node without
            // making the inferred default a permanent explicit preference.
            const effective = preference && preference !== "auto" ? preference : eligible[0];
            this.setStorageMode(effective, true, preference === "auto" && effective === "telegram");
            this.storageState = "ready";
            return;
          }

          // Do not change older servers' node choice on the compatibility path.
          const saved = preference || "telegram";
          if (saved === "auto") {
            // 兼容旧版「智能节点」：平滑迁移至 Telegram 主节点 + 超限自动回落开启
            this.overflowFallback = true;
            try { window.KVaultDevicePrefs.set("overflowFallback", "1"); } catch (e) {}
            this.setStorageMode("telegram", true);
          } else if (this.isStorageAvailable(saved)) {
            this.setStorageMode(saved, true);
          } else {
            this.setStorageMode("telegram", true);
          }
          this.storageState = "ready";
        } catch (e) {
          if (epoch !== this.uploadAccessEpoch) return;
          // Do not replace a user's saved R2/etc. destination with Telegram on a failed probe.
          this.storageState = "error";
          this.guestBlocked = true;
          this.uploadAccessMessage = "暂时无法确认上传存储位置";
          this.restoreParallelSettings();
        }
      },
      setGuestUploadAccess(config, status) {
        if (config?.enabled) {
          this.guestUploadConfig = {
            maxFileSize: config.maxFileSize || 5 * 1024 * 1024,
            maxDailyUploads: config.dailyLimit || 10,
          };
          this.guestBlocked = false;
          this.uploadAccessMessage = "";
          return;
        }
        this.guestUploadConfig = null;
        this.guestBlocked = true;
        if (status === 401 || config?.enabled === false) {
          this.uploadAccessMessage = this.authRequired ? "访客上传已关闭，请登录后上传" : "访客上传已关闭";
        } else {
          this.uploadAccessMessage = "暂时无法检查上传权限，请刷新后重试";
        }
      },
      async handleLogout() {
        try {
          await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
          this.isAuthenticated = this.transferRecordsAllowed = false;
          this.selectHistoryScope("");
          window.KVaultTransferCenter?.setHistoryEnabled(false);
          window.location.href = "/login.html";
        } catch (e) {}
      },
    },
  });
})();
