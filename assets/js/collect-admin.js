/* 收文件链接只作为管理后台的 Vue 分区挂载，和普通分享共享登录、主题和弹窗。 */
(function () {
  'use strict';
  const apiPath = '/api/manage/collect';
  const tabs = ['files', 'bundles', 'collect'];
  const statuses = {
    received: '待处理', accepted: '已接收', discard: '待清理', rejected: '已拒收',
    mp_open: '传输中 / 回执待确认', mp_cleanup: '待清理未完成文件',
    tg_discard: '已拒收，等待 Telegram 确认删除',
  };
  const storage = value => value === 'r2' ? 'r2' : 'telegram';
  const list = value => Array.isArray(value) ? value : [];
  const merge = (a, b) => Array.from(new Map(a.concat(b).map(value => [value.id, value])).values());
  const MiB = 1024 * 1024;

  function tabFromUrl(url) {
    const tab = url.searchParams.get('tab');
    return tabs.includes(tab) ? tab : 'files';
  }
  function tabHref(tab, folder = null) {
    const params = new URLSearchParams();
    if (tab !== 'files' && tabs.includes(tab)) params.set('tab', tab);
    if (tab === 'collect' && folder !== null) params.set('folder', String(folder).slice(0, 512));
    return '/admin/shares' + (params.size ? '?' + params.toString() : '');
  }
  function loginHref(path) {
    return '/login.html?redirect=' + encodeURIComponent(path || tabHref('collect'));
  }

  window.KVaultCollectAdmin = {
    data() {
      return { collectAdmin: {
        authReady: false, loginRequired: false, loginHref: loginHref(),
        loaded: false, linksLoading: false, linksError: '', links: [], linkOffset: 0, hasMoreLinks: false,
        inbox: null, entriesLoading: false, entriesError: '', entries: [], entryOffset: 0, hasMoreEntries: false, entrySeq: 0,
        draft: { title: '', folderPath: '', storage: 'telegram', days: 7, maxFiles: 20, fileMiB: 2048, totalMiB: 2048 },
        storageEdited: false, defaultStorage: 'telegram', savedDefault: 'telegram', backends: null,
        formOpen: false, secret: '', error: '', busy: '', locators: null,
      }};
    },
    methods: {
      collectTabHref: tabHref,
      readCollectShareRoute() {
        const url = new URL(window.location.href);
        const tab = tabFromUrl(url);
        if (this.shareTab === 'collect' && tab !== 'collect') this.clearCollectSecret();
        this.shareTab = tab;
        if (tab === 'collect') {
          if (url.searchParams.has('folder')) this.prefillCollectFolder(url.searchParams.get('folder'));
          this.activateCollectPanel();
        }
      },
      prefillCollectFolder(folder) {
        const next = String(folder || '').slice(0, 512);
        if (this.collectAdmin.draft.folderPath !== next) this.clearCollectSecret();
        this.collectAdmin.draft.folderPath = next;
        this.collectAdmin.formOpen = true;
      },
      openCollectFolder(folder) {
        this.prefillCollectFolder(folder);
        this.switchShareTab('collect', this.collectAdmin.draft.folderPath);
        this.$nextTick(() => this.$refs.collectTitle?.focus());
      },
      handleShareTabsKey(event) {
        const current = event.target.closest('[role="tab"][data-share-tab]');
        if (!current) return;
        const index = tabs.indexOf(current.dataset.shareTab);
        let next;
        if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        this.switchShareTab(tabs[next]);
        event.currentTarget.querySelector('[data-share-tab="' + tabs[next] + '"]')?.focus();
      },
      activateCollectPanel() {
        const c = this.collectAdmin;
        if (c.authReady && !c.loaded && !c.linksLoading && !c.loginRequired) this.loadCollectLinks();
      },
      clearCollectSecret() {
        this.collectAdmin.secret = '';
      },
      openCollectForm() {
        this.collectAdmin.formOpen = true;
        this.$nextTick(() => this.$refs.collectTitle?.focus());
      },
      collectStorageLabel(value) { return value === 'r2' ? '私有 R2' : 'Telegram'; },
      collectLinkStatus(link) {
        return link.revoked ? '已撤销' : Number(link.expires_at) <= Date.now() ? '已过期' : '收件中';
      },
      collectEntryStatus(entry) { return statuses[entry.state] || entry.state; },
      collectCanLocate(entry) {
        return entry.storage === 'telegram' && ['mp_open', 'mp_cleanup', 'tg_discard'].includes(entry.state);
      },
      downloadCollectEntry(entry) {
        return window.KVault.scheduleDownload({
          url: apiPath + '?download=' + encodeURIComponent(entry.id),
          fileName: entry.name, guideUrl: '/admin/shares',
        });
      },
      async collectRequest(payload, offset = 0) {
        const c = this.collectAdmin;
        const response = await fetch(payload ? apiPath : apiPath + '?offset=' + offset, {
          method: payload ? 'POST' : 'GET',
          headers: { 'Accept': 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
          credentials: 'same-origin', cache: 'no-store',
        });
        if (response.status === 401) {
          c.loginRequired = true;
          c.loginHref = loginHref(location.pathname + location.search);
          this.clearCollectSecret();
          c.links = []; c.loaded = false; c.hasMoreLinks = false; c.linkOffset = 0;
          this.closeCollectInbox();
          throw new Error('登录已过期，请重新登录后再管理收文件链接。');
        }
        const data = await response.json().catch(() => null);
        if (!response.ok || !data) {
          throw new Error(KVault.errorMessage(data, '收文件操作失败，请检查站点配置后重试。'));
        }
        c.loginRequired = false;
        return data;
      },
      async loadCollectLinks(append = false) {
        const c = this.collectAdmin;
        if (c.linksLoading || (append && !c.hasMoreLinks)) return;
        c.linksLoading = true; c.linksError = '';
        try {
          const offset = append ? c.linkOffset : 0;
          const data = await this.collectRequest(null, offset);
          const rows = list(data.links);
          c.links = offset ? merge(c.links, rows) : rows;
          c.linkOffset = offset + rows.length;
          c.hasMoreLinks = Boolean(data.hasMore);
          c.loaded = true;
          if (!append) {
            const nextDefault = storage(data.defaultStorage);
            const pending = c.defaultStorage !== c.savedDefault;
            c.savedDefault = nextDefault;
            if (!pending) c.defaultStorage = nextDefault;
            if (!c.storageEdited) c.draft.storage = nextDefault;
            c.backends = data.storages || null;
          }
        } catch (error) { c.linksError = error.message; }
        finally { c.linksLoading = false; }
      },
      closeCollectInbox() {
        const c = this.collectAdmin;
        c.entrySeq++; c.inbox = null; c.entries = []; c.entryOffset = 0;
        c.entriesLoading = false; c.entriesError = ''; c.hasMoreEntries = false; c.locators = null;
      },
      async openCollectInbox(link) {
        const c = this.collectAdmin;
        if (c.inbox?.id !== link.id) this.closeCollectInbox();
        c.inbox = link;
        const loaded = this.loadCollectEntries();
        await this.$nextTick(() => this.$refs.collectInboxHead?.focus());
        await loaded;
      },
      async loadCollectEntries(append = false) {
        const c = this.collectAdmin, link = c.inbox;
        if (!link || (append && (!c.hasMoreEntries || c.entriesLoading))) return;
        const sequence = ++c.entrySeq;
        c.entriesLoading = true; c.entriesError = '';
        try {
          const offset = append ? c.entryOffset : 0;
          const data = await this.collectRequest({action: 'submissions', id: link.id, offset});
          if (c.entrySeq !== sequence) return;
          const rows = list(data.entries);
          c.entries = offset ? merge(c.entries, rows) : rows;
          c.entryOffset = offset + rows.length;
          c.hasMoreEntries = Boolean(data.hasMore);
        } catch (error) {
          if (c.entrySeq === sequence) c.entriesError = error.message;
        } finally {
          if (c.entrySeq === sequence) c.entriesLoading = false;
        }
      },
      async refreshCollectPanel() {
        if (!this.collectAdmin.authReady || this.collectAdmin.loginRequired) return;
        await Promise.all([this.loadCollectLinks(), this.loadCollectEntries()]);
      },
      async runCollectAction(action, work) {
        const c = this.collectAdmin;
        if (c.busy || c.loginRequired) return;
        c.busy = action; c.error = '';
        try { await work(); }
        catch (error) { c.error = error.message; }
        finally { c.busy = ''; }
      },
      async saveCollectDefault() {
        const c = this.collectAdmin;
        return this.runCollectAction('default', async () => {
          const next = c.defaultStorage;
          await this.collectRequest({action: 'set-default-storage', storage: next});
          c.savedDefault = next;
          c.defaultStorage = next;
          if (!c.storageEdited) c.draft.storage = next;
          this.showToast('已保存新链接的默认存储。原链接不变。', 'success');
        });
      },
      async submitCollectLink() {
        const c = this.collectAdmin, draft = {...c.draft};
        if (Number(draft.totalMiB) < Number(draft.fileMiB)) {
          c.error = '总容量不能小于单文件上限。';
          return;
        }
        return this.runCollectAction('create', async () => {
          const result = await this.collectRequest({action: 'create', title: draft.title, folderPath: draft.folderPath,
            storage: draft.storage, days: Number(draft.days), maxFiles: Number(draft.maxFiles),
            maxFileBytes: Number(draft.fileMiB) * MiB, maxTotalBytes: Number(draft.totalMiB) * MiB});
          c.draft.title = '';
          if (this.activeSection === 'shares' && this.shareTab === 'collect') {
            c.secret = typeof result.url === 'string' ? result.url : '';
            await this.$nextTick(() => { this.$refs.collectSecret?.focus(); this.$refs.collectSecret?.select(); });
          }
          this.showToast('收文件链接已创建。', 'success');
          await this.loadCollectLinks();
        });
      },
      async copyCollectSecret() {
        const url = this.collectAdmin.secret;
        if (!url) return;
        let copied = false;
        try { copied = await KVault.copy(url); } catch { /* 手动复制仍可用。 */ }
        if (copied) this.showToast('已复制收文件链接。', 'success');
        else {
          this.$refs.collectSecret?.focus(); this.$refs.collectSecret?.select();
          this.showToast('链接已选中，请手动复制。', 'info');
        }
      },
      async revokeCollectLink(link) {
        if (!await this.askConfirm('立即停止接收新文件？已投递的文件会保留。', '撤销收文件链接', true, '确认撤销')) return;
        return this.runCollectAction(link.id, async () => {
          await this.collectRequest({action: 'revoke', id: link.id});
          this.clearCollectSecret();
          this.showToast('收文件链接已撤销。', 'success');
          await this.loadCollectLinks();
        });
      },
      async collectEntryAction(action, entry) {
        const prompts = {
          accept: ['接收到目录', '确认接收到链接指定的目录？如果该目录已分享，其他人也可能看到文件。', '确认接收'],
          reject: ['拒收文件', '拒收并清理文件内容？文件名、大小和投递记录仍会保留。', '确认拒收'],
          'stop-telegram': ['停止此投递', '已发送至 Telegram 的分片须另行清理。', '确认停止'],
          'confirm-telegram-cleanup': ['确认手动清理', '请先在原 Telegram 会话逐项核对并删除残留。此操作只记录你的确认，不会向 Telegram 发起删除。', '已手动核对'],
        };
        const p = prompts[action];
        if (!p || !await this.askConfirm(p[1], p[0], action !== 'accept', p[2])) return;
        const c = this.collectAdmin;
        return this.runCollectAction(entry.id, async () => {
          const result = await this.collectRequest({action, id: entry.id, ...(action === 'confirm-telegram-cleanup' ? {confirmed: true} : {})});
          c.locators = null;
          const message = action === 'accept' ? '已接收，可在指定目录查看。'
            : action === 'stop-telegram' ? '已停止投递，等待清理。'
            : action === 'confirm-telegram-cleanup' ? '已记录手动核对，不是 Telegram 自动删除回执。'
            : result.pendingCleanup ? '已拒收。Telegram 端仍待清理。' : '已拒收。';
          this.showToast(message, 'success');
          await this.loadCollectEntries();
        });
      },
      async showCollectLocators(entry) {
        const c = this.collectAdmin, linkId = c.inbox?.id;
        return this.runCollectAction(entry.id, async () => {
          const result = await this.collectRequest({action: 'telegram-locators', id: entry.id});
          if (c.inbox?.id === linkId) c.locators = list(result.locators);
        });
      },
      async cleanupCollectEntries() {
        return this.runCollectAction('cleanup', async () => {
          const result = await this.collectRequest({action: 'cleanup'});
          this.showToast('本批已清理 ' + result.cleaned + ' / ' + result.examined + ' 条。', 'success');
          await this.loadCollectEntries();
        });
      },
    },
  };
})();
