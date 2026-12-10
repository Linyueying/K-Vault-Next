// @ts-check
/* 收文件链接只作为管理后台的 Vue 分区挂载，和普通分享共享登录、主题和弹窗。 */
(function () {
  'use strict';

  // app-core.js 已先行加载并安装 window.KVault（admin.html 里 app-core.js 在本文件之前执行）。
  // 两个来源二选一：浏览器里 globalThis 即 window，两者同值；vm 沙箱里两者可能各只有一个——
  // test-admin-transfer-hub / test-collect-admin-ui 只给裸全局 KVault，
  // test-web-download-scheduler 只给 window.KVault（app-core.js 在该上下文里装的）。
  // window 上的属性在浏览器里也是裸标识符可用；这里取一份同值局部绑定，供类型检查与后续调用使用。
  const KVault = /** @type {KVaultCollectAdminApi} */ ((/** @type {any} */ (globalThis).KVault) || (/** @type {any} */ (window).KVault));

  /**
   * 共享层里收集箱管理用到的接口（app-core.js / download-engine.js）。
   * @typedef {{
   *   errorMessage: (payload: any, fallback: string) => string,
   *   copy: (text: string) => Promise<boolean>,
   *   scheduleDownload: (input: KVaultDownloadRequest | ReadonlyArray<KVaultDownloadRequest>) => Promise<KVaultDownloadOutcome>
   * }} KVaultCollectAdminApi
   */

  /**
   * 收集箱链接行（GET /api/manage/collect 返回的 links 行；后端 SELECT 列见 collect.js）。
   * @typedef {{
   *   id: string, title: string, folder_path: string, created_at: string,
   *   expires_at: string|null, max_files: number|null, max_file_bytes: number|null,
   *   max_total_bytes: number|null, revoked: number, target_lost: number,
   *   backend: 'telegram'|'r2'
   * }} CollectLinkRow
   */

  /**
   * 收集箱条目行（GET /api/manage/collect 返回的 entries 行；后端 SELECT 列见 collect.js）。
   * @typedef {{
   *   id: string, name: string, bytes: number, state: string, created_at: string,
   *   storage: 'telegram'|'r2'
   * }} CollectEntryRow
   */

  /** Telegram 分片定位器（name 为分片标识，status 为清理状态）。 @typedef {{name: string, status: string}} CollectLocator */

  /**
   * 收集箱管理状态（Vue data 的 collectAdmin 字段）。
   * @typedef {{
   *   authReady: boolean, loginRequired: boolean, loginHref: string,
   *   loaded: boolean, linksLoading: boolean, linksError: string,
   *   links: CollectLinkRow[], linkOffset: number, hasMoreLinks: boolean,
   *   inbox: CollectLinkRow|null, entriesLoading: boolean, entriesError: string,
   *   entries: CollectEntryRow[], entryOffset: number, hasMoreEntries: boolean, entrySeq: number,
   *   draft: {
   *     title: string, folderPath: string, storage: 'telegram'|'r2',
   *     days: number, maxFiles: number, fileMiB: number, totalMiB: number
   *   },
   *   storageEdited: boolean, defaultStorage: 'telegram'|'r2', savedDefault: 'telegram'|'r2',
   *   backends: {telegram: boolean, r2: boolean}|null,
   *   formOpen: boolean, secret: string, error: string, busy: string, locators: CollectLocator[]|null
   * }} CollectAdminState
   */

  /**
   * 收集箱管理 mixin 实例（admin.js 的 methods/data 混入后；具名成员是本 mixin 与 host 实际用到的，
   * 其余混入方法经索引签名取用——mixin 方法集散在 admin.js / admin-shares.js 等多个文件里）。
   * @typedef {{
   *   collectAdmin: CollectAdminState,
   *   shareTab: string, activeSection: string,
   *   showToast: (message: string, type?: string) => void,
   *   askConfirm: (message: string, title?: string, danger?: boolean, okText?: string) => Promise<boolean>,
   *   switchShareTab: (tab: string, folder?: string|null) => void,
   *   $nextTick: (callback?: () => void) => Promise<void>,
   *   $refs: {collectTitle?: HTMLInputElement, collectSecret?: HTMLInputElement, collectInboxHead?: HTMLHeadingElement},
   *   [key: string]: any
   * }} CollectAdminInstance
   */

  /**
   * 收集箱管理 mixin（admin.js 的 KVaultCollectAdmin；host 方法在 admin.js 里定义）。
   * @typedef {{data: () => {collectAdmin: CollectAdminState}, methods: Record<string, any>}} CollectAdminMixin
   */

  const apiPath = '/api/manage/collect';
  const tabs = ['files', 'bundles', 'collect'];
  /** @type {Record<string, string>} */
  const statuses = {
    received: '待处理', accepted: '已接收', discard: '待清理', rejected: '已拒收',
    mp_open: '传输中 / 回执待确认', mp_cleanup: '待清理未完成文件',
    tg_discard: '已拒收，等待 Telegram 确认删除',
  };
  /**
   * 存储后端归一化（非 r2 一律按 telegram 处理）。
   * @param {any} value - 后端名
   * @returns {'telegram'|'r2'}
   */
  const storage = value => value === 'r2' ? 'r2' : 'telegram';
  /**
   * 非数组一律按空数组处理（后端字段缺失时不抛错）。
   * @param {any} value - 待处理值
   * @returns {any[]}
   */
  const list = value => Array.isArray(value) ? value : [];
  /**
   * 按 id 合并两批行（后一批覆盖前一批的同 id 行）。
   * @param {any[]} a - 已有行
   * @param {any[]} b - 新行
   * @returns {any[]}
   */
  const merge = (a, b) => Array.from(new Map(a.concat(b).map(value => [value.id, value])).values());
  const MiB = 1024 * 1024;

  /**
   * 从 URL 取分享分区（未知值回落 files）。
   * @param {URL} url - 当前地址
   * @returns {string} 'files' | 'bundles' | 'collect'
   */
  function tabFromUrl(url) {
    const tab = url.searchParams.get('tab');
    return tabs.includes(tab) ? tab : 'files';
  }
  /**
   * 分享分区链接（files 分区不带 tab 参数；collect 分区可带 folder）。
   * @param {string} tab - 分区名
   * @param {string|null} [folder] - 收集箱目录
   * @returns {string}
   */
  function tabHref(tab, folder = null) {
    const params = new URLSearchParams();
    if (tab !== 'files' && tabs.includes(tab)) params.set('tab', tab);
    if (tab === 'collect' && folder !== null) params.set('folder', String(folder).slice(0, 512));
    return '/admin/shares' + (params.size ? '?' + params.toString() : '');
  }
  /**
   * 登录跳转链接（默认回收集箱分区）。
   * @param {string} [path] - 登录后回跳路径
   * @returns {string}
   */
  function loginHref(path) {
    return '/login.html?redirect=' + encodeURIComponent(path || tabHref('collect'));
  }

  (/** @type {Window & {KVaultCollectAdmin?: CollectAdminMixin}} */ (window)).KVaultCollectAdmin = {
    /**
     * @returns {{collectAdmin: CollectAdminState}}
     */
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
      /**
       * 按 URL 恢复分享分区（collect 分区时预填目录并激活面板）。
       * @this {CollectAdminInstance}
       * @returns {void}
       */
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
      /**
       * 预填收集目录（换目录时清掉已生成的链接秘钥）。
       * @this {CollectAdminInstance}
       * @param {string|null} folder - 目录路径
       * @returns {void}
       */
      prefillCollectFolder(folder) {
        const next = String(folder || '').slice(0, 512);
        if (this.collectAdmin.draft.folderPath !== next) this.clearCollectSecret();
        this.collectAdmin.draft.folderPath = next;
        this.collectAdmin.formOpen = true;
      },
      /**
       * 打开指定目录的收集箱并聚焦标题输入框。
       * @this {CollectAdminInstance}
       * @param {string} folder - 目录路径
       * @returns {void}
       */
      openCollectFolder(folder) {
        this.prefillCollectFolder(folder);
        this.switchShareTab('collect', this.collectAdmin.draft.folderPath);
        this.$nextTick(() => this.$refs.collectTitle?.focus());
      },
      /**
       * 分享分区 tab 的方向键切换（事件目标是当前聚焦的 tab 按钮）。
       * @this {CollectAdminInstance}
       * @param {KeyboardEvent} event - 键盘事件
       * @returns {void}
       */
      handleShareTabsKey(event) {
        const current = /** @type {HTMLElement|null} */ (/** @type {Element|null} */ (event.target)?.closest?.('[role="tab"][data-share-tab]'));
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
        // 下一个 tab 是 admin.html 里的 <button data-share-tab>。
        const nextTab = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.currentTarget).querySelector('[data-share-tab="' + tabs[next] + '"]'));
        nextTab?.focus();
      },
      /**
       * 首次进入 collect 分区时加载链接列表。
       * @this {CollectAdminInstance}
       * @returns {void}
       */
      activateCollectPanel() {
        const c = this.collectAdmin;
        if (c.authReady && !c.loaded && !c.linksLoading && !c.loginRequired) this.loadCollectLinks();
      },
      /**
       * 清掉已生成的链接秘钥（不关闭表单）。
       * @this {CollectAdminInstance}
       * @returns {void}
       */
      clearCollectSecret() {
        this.collectAdmin.secret = '';
      },
      /**
       * 打开新建链接表单并聚焦标题输入框。
       * @this {CollectAdminInstance}
       * @returns {void}
       */
      openCollectForm() {
        this.collectAdmin.formOpen = true;
        this.$nextTick(() => this.$refs.collectTitle?.focus());
      },
      /**
       * 存储后端显示名（r2 为私有 R2，其余为 Telegram）。
       * @this {CollectAdminInstance}
       * @param {string} value - 后端名
       * @returns {string}
       */
      collectStorageLabel(value) { return value === 'r2' ? '私有 R2' : 'Telegram'; },
      /**
       * 链接状态（已撤销 / 已过期 / 收件中）。
       * @this {CollectAdminInstance}
       * @param {CollectLinkRow} link - 链接行
       * @returns {string}
       */
      collectLinkStatus(link) {
        return link.revoked ? '已撤销' : Number(link.expires_at) <= Date.now() ? '已过期' : '收件中';
      },
      /**
       * 条目状态文案（未知状态原样显示）。
       * @this {CollectAdminInstance}
       * @param {CollectEntryRow} entry - 条目行
       * @returns {string}
       */
      collectEntryStatus(entry) { return statuses[entry.state] || entry.state; },
      /**
       * 该条目是否可查 Telegram 分片定位器（仅 Telegram 存储的未完成/待清理条目）。
       * @this {CollectAdminInstance}
       * @param {CollectEntryRow} entry - 条目行
       * @returns {boolean}
       */
      collectCanLocate(entry) {
        return entry.storage === 'telegram' && ['mp_open', 'mp_cleanup', 'tg_discard'].includes(entry.state);
      },
      /**
       * 下载单条投递（走下载引擎；失败时由引擎提示）。
       * @this {CollectAdminInstance}
       * @param {CollectEntryRow} entry - 条目行
       * @returns {Promise<KVaultDownloadOutcome>}
       */
      downloadCollectEntry(entry) {
        return KVault.scheduleDownload({
          url: apiPath + '?download=' + encodeURIComponent(entry.id),
          fileName: entry.name, guideUrl: '/admin/shares',
        });
      },
      /**
       * 收集箱接口调用（401 时标登录过期并清空列表；其余失败抛错）。
       * @this {CollectAdminInstance}
       * @param {any} payload - 请求体（null 为 GET 列表）
       * @param {number} [offset] - 分页偏移
       * @returns {Promise<any>} 响应 JSON
       */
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
      /**
       * 加载链接列表（append 时追加一页，否则重载；首载同步默认存储与后端）。
       * @this {CollectAdminInstance}
       * @param {boolean} [append] - 是否追加
       * @returns {Promise<void>}
       */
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
      /**
       * 关闭收件箱（序号 +1 使在途的条目加载失效）。
       * @this {CollectAdminInstance}
       * @returns {void}
       */
      closeCollectInbox() {
        const c = this.collectAdmin;
        c.entrySeq++; c.inbox = null; c.entries = []; c.entryOffset = 0;
        c.entriesLoading = false; c.entriesError = ''; c.hasMoreEntries = false; c.locators = null;
      },
      /**
       * 打开某链接的收件箱并聚焦标题（加载完成后再返回）。
       * @this {CollectAdminInstance}
       * @param {CollectLinkRow} link - 链接行
       * @returns {Promise<void>}
       */
      async openCollectInbox(link) {
        const c = this.collectAdmin;
        if (c.inbox?.id !== link.id) this.closeCollectInbox();
        c.inbox = link;
        const loaded = this.loadCollectEntries();
        await this.$nextTick(() => this.$refs.collectInboxHead?.focus());
        await loaded;
      },
      /**
       * 加载当前收件箱的条目（append 时追加一页；序号变化时丢弃旧响应）。
       * @this {CollectAdminInstance}
       * @param {boolean} [append] - 是否追加
       * @returns {Promise<void>}
       */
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
      /**
       * 并行刷新链接与条目（未登录时不发请求）。
       * @this {CollectAdminInstance}
       * @returns {Promise<void>}
       */
      async refreshCollectPanel() {
        if (!this.collectAdmin.authReady || this.collectAdmin.loginRequired) return;
        await Promise.all([this.loadCollectLinks(), this.loadCollectEntries()]);
      },
      /**
       * 串行执行一个收集箱写操作（进行中再点无效；失败记到表单错误区）。
       * @this {CollectAdminInstance}
       * @param {string} action - 占用 busy 的操作名
       * @param {() => Promise<void>} work - 实际工作
       * @returns {Promise<void>}
       */
      async runCollectAction(action, work) {
        const c = this.collectAdmin;
        if (c.busy || c.loginRequired) return;
        c.busy = action; c.error = '';
        try { await work(); }
        catch (error) { c.error = error.message; }
        finally { c.busy = ''; }
      },
      /**
       * 保存新链接的默认存储（原链接不变）。
       * @this {CollectAdminInstance}
       * @returns {Promise<void>}
       */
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
      /**
       * 提交新建链接（总容量小于单文件上限时直接报错；成功后显示秘钥链接）。
       * @this {CollectAdminInstance}
       * @returns {Promise<void>}
       */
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
      /**
       * 复制秘钥链接（复制失败时选中链接请用户手动复制）。
       * @this {CollectAdminInstance}
       * @returns {Promise<void>}
       */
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
      /**
       * 撤销链接（确认后停止接收新文件，已投递的文件保留）。
       * @this {CollectAdminInstance}
       * @param {CollectLinkRow} link - 链接行
       * @returns {Promise<void>}
       */
      async revokeCollectLink(link) {
        if (!await this.askConfirm('立即停止接收新文件？已投递的文件会保留。', '撤销收文件链接', true, '确认撤销')) return;
        return this.runCollectAction(link.id, async () => {
          await this.collectRequest({action: 'revoke', id: link.id});
          this.clearCollectSecret();
          this.showToast('收文件链接已撤销。', 'success');
          await this.loadCollectLinks();
        });
      },
      /**
       * 条目操作（接收 / 拒收 / 停止投递 / 确认手动清理），先弹窗确认再执行。
       * @this {CollectAdminInstance}
       * @param {string} action - 操作名
       * @param {CollectEntryRow} entry - 条目行
       * @returns {Promise<void>}
       */
      async collectEntryAction(action, entry) {
        /** @type {Record<string, string[]>} */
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
      /**
       * 拉取某条目的 Telegram 分片定位器（仅同收件箱内有效）。
       * @this {CollectAdminInstance}
       * @param {CollectEntryRow} entry - 条目行
       * @returns {Promise<void>}
       */
      async showCollectLocators(entry) {
        const c = this.collectAdmin, linkId = c.inbox?.id;
        return this.runCollectAction(entry.id, async () => {
          const result = await this.collectRequest({action: 'telegram-locators', id: entry.id});
          if (c.inbox?.id === linkId) c.locators = list(result.locators);
        });
      },
      /**
       * 清理本批待清理条目并刷新列表。
       * @this {CollectAdminInstance}
       * @returns {Promise<void>}
       */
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
