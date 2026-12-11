// @ts-check
// app-core.js 与 theme.js 已先行加载并安装 window.KVault / window.ThemeManager
// （admin.html 里 theme.js 在前，app-core.js 在前，本文件在后）。
// 用 globalThis 取（浏览器里 globalThis 即 window；vm 沙箱里裸全局也挂在 globalThis 上）。
// 本文件是顶层对象字面量（非 IIFE），捕获名须与同页其它脚本的顶层绑定互不重名，故用 KVaultBrand。
const KVaultBrand = /** @type {KVaultBrandApi} */ (/** @type {any} */ (globalThis).KVault);

/**
 * 共享层里品牌设置用到的接口（app-core.js）。
 * @typedef {{
 *   escapeHtml: (str: string) => string,
 *   errorMessage: (payload: any, fallback: string) => string,
 *   measureBottomDock: (dock: HTMLElement|null|undefined) => {r: DOMRect, pad: number, gap: number, slotW: number, inner: number, step: number, count: number}|null,
 *   focusBottomDock: (event: KeyboardEvent) => void
 * }} KVaultBrandApi
 */

/**
 * 品牌表单（站名与标题；fragment 里两字段始终是字符串，与后端可选字段的 BrandingConfig 不同）。
 * @typedef {{siteName: string, siteTitle: string}} AdminBrandForm
 */

/**
 * 同步状态说明（fragment 初始值只有 attempts/lastError，at 由追踪器后续填入）。
 * @typedef {{attempts: number, lastError: unknown, at?: number, label?: string, verifying?: boolean, timedOut?: boolean}} BrandSyncDetail
 */

/**
 * Dock 拖拽状态（el 为拖拽起点的 dock 容器元素）。
 * @typedef {{
 *   active: boolean, lock: string, x0: number, y0: number, pos0: number, pos: number,
 *   from: number, to: number, moved: boolean, pointerId: number, el: HTMLElement|null
 * }} DockDragState
 */

/**
 * 同步追踪器在本 fragment 里用到的接口（app-core.js 的 createSyncTracker 返回对象的一部分）。
 * @typedef {{
 *   track: (fn: () => Promise<any>, meta?: {label?: string, settle?: string}) => Promise<any>,
 *   explain: () => string
 * }} BrandSyncTracker
 */

/**
 * 品牌设置 fragment 实例（admin.js 的 data/computed/methods 混入后；具名成员是本 fragment 与 host 实际用到的，
 * 其余混入方法经索引签名取用——方法集散在 admin.js / admin-files.js / admin-shares.js 等多个文件里）。
 * @typedef {{
 *   currentTheme: string, viewMode: string, viewTransition: string, openMenu: string|null,
 *   dockDrag: DockDragState, activeSection: string,
 *   syncState: string, syncDetail: BrandSyncDetail, syncTracker: BrandSyncTracker|null,
 *   cfgSnapshots: Record<string, string>,
 *   brandingForm: AdminBrandForm, brandingSaving: boolean, brandingSource: 'env'|'kv',
 *   brandingEnvBaseline: AdminBrandForm,
 *   brandingDirty: boolean, brandingPanelVisible: boolean,
 *   dockIndicatorIndex: number, dockDragActive: boolean,
 *   syncDotClass: string, syncDotTitle: string,
 *   _dockSuppressClick: boolean,
 *   $refs: {dockEl?: HTMLElement},
 *   lockStageHeight: () => void,
 *   goSection: (name: string, href?: string|null) => void,
 *   showToast: (message: string, type?: string) => void,
 *   showInfo: (title: string, html: string) => Promise<any>,
 *   askConfirm: (message: string, title?: string, danger?: boolean, okText?: string) => Promise<boolean>,
 *   applyAutoSaveResult: (key: string, submitted: any, data: any) => boolean,
 *   settingsDraft: (key: string) => string,
 *   applySettingsView: (data: any, group: string) => void,
 *   dockSlotRect: () => {r: DOMRect, pad: number, gap: number, slotW: number, inner: number, step: number, count: number}|null,
 *   dockActivate: (slot: number) => void,
 *   setDockPos: (v: number) => void,
 *   clearDockPos: () => void,
 *   [key: string]: any
 * }} AdminBrandInstance
 */

/**
 * 品牌设置 fragment（admin.js 按名取用；host 的 applySettingsView(data, group) 会调本 fragment 的 1 参数版）。
 * @typedef {{
 *   defaults: {currentTheme: string, viewTransition: string},
 *   createDockDrag: () => DockDragState,
 *   syncState: () => {syncState: string, syncDetail: BrandSyncDetail, syncTracker: null},
 *   data: () => {brandingSaving: boolean, brandingSource: 'env'|'kv', brandingEnvBaseline: AdminBrandForm, brandingForm: AdminBrandForm},
 *   computed: Record<string, any>,
 *   viewMethods: Record<string, any>,
 *   syncMethods: Record<string, any>,
 *   dockMethods: Record<string, any>,
 *   methods: Record<string, any>,
 *   applySettingsView: (data: any) => void
 * }} AdminBrandFragment
 */

(/** @type {Window & {KVaultAdminBrand?: AdminBrandFragment}} */ (window)).KVaultAdminBrand = {
  defaults: { currentTheme: 'light', viewTransition: 'view-forward' },
  /**
   * 新建一个 Dock 拖拽状态（未开始拖拽）。
   * @returns {DockDragState}
   */
  createDockDrag() { return { active:false, lock:'', x0:0, y0:0, pos0:0, pos:0, from:-1, to:-1, moved:false, pointerId:-1, el:null }; },
  /**
   * 新建一份同步状态（追踪器由 host 在 created 里挂上）。
   * @returns {{syncState: string, syncDetail: BrandSyncDetail, syncTracker: null}}
   */
  syncState() { return {
    /* ===== 同步状态点（黄=同步中 / 绿=已同步 / 红=失败）=====
       状态机与重试逻辑在共享层 KVault.createSyncTracker()，页面只做绑定。
       追踪范围：目录的新建/重命名/删除（写操作）。读操作不驱动状态点；
       写请求成功后黄点保持，绿点由 syncVerifier 拿到确切 KV 证据后点亮。 */
    syncState: 'idle', syncDetail: { attempts: 0, lastError: null }, syncTracker: null
  }; },
  /**
   * @returns {{brandingSaving: boolean, brandingSource: 'env'|'kv', brandingEnvBaseline: AdminBrandForm, brandingForm: AdminBrandForm}}
   */
  data() { return {
    /* 站点品牌（自定义网站名 / 标题）。各状态工厂由 Vue 实例在原选项位置调用。 */
    brandingSaving: false, brandingSource: 'env',
    brandingEnvBaseline: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' },
    brandingForm: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' }
  }; },
  computed: {
    /**
     * 表单是否与已保存快照不同。
     * @this {AdminBrandInstance}
     * @returns {boolean}
     */
    brandingDirty() {
      return Boolean(this.cfgSnapshots.branding) && JSON.stringify(this.brandingForm) !== this.cfgSnapshots.branding;
    },
    /**
     * 品牌面板是否可见（仅 system 板块）。
     * @this {AdminBrandInstance}
     * @returns {boolean}
     */
    brandingPanelVisible()  { return this.activeSection === 'system'; },
    /* Dock 指示器落点（0-3）：拖拽中用手势的浮点 pos，否则按当前板块查表 */
    /**
     * @this {AdminBrandInstance}
     * @returns {number}
     */
    dockIndicatorIndex() {
      const key = FILE_SUB_SECTIONS.includes(this.activeSection) ? 'files' : this.activeSection;
      const slot = DOCK_SLOT_BY_SECTION[key];
      return typeof slot === 'number' ? slot : 0;
    },
    /**
     * 是否正在横向拖 Dock。
     * @this {AdminBrandInstance}
     * @returns {boolean}
     */
    dockDragActive() { return this.dockDrag.active && this.dockDrag.lock === 'x'; },
    /* ---------- 同步状态点（绑到 .sync-dot 的 class / title） ---------- */
    /**
     * @this {AdminBrandInstance}
     * @returns {string}
     */
    syncDotClass() {
      /** @type {Record<string, string>} */
      const map = { syncing: 'is-syncing', synced: 'is-synced', failed: 'is-failed' };
      return map[this.syncState] || '';
    },
    /**
     * @this {AdminBrandInstance}
     * @returns {string}
     */
    syncDotTitle() {
      const d = /** @type {BrandSyncDetail} */ (this.syncDetail || {});
      if (this.syncState === 'syncing') {
        if (d.timedOut) return '云端确认超时，仍在低频重试验证…（点击查看说明）';
        if (d.verifying) {
          const n = d.attempts || 0;
          return `已提交云端，正在确认 KV 同步…${n > 0 ? `（第 ${n} 次验证）` : ''}（点击查看说明）`;
        }
        return '同步中…（点击查看说明）';
      }
      if (this.syncState === 'synced') return '已在云端确认同步（点击查看说明）';
      if (this.syncState === 'failed') {
        // lastError 是追踪器记下的错误对象（运行时为 Error 或 null）。
        const err = /** @type {{message?: string}|null|undefined} */ (this.syncDetail && this.syncDetail.lastError);
        return `同步失败：${(err && err.message) || '网络异常'}（点击查看详情）`;
      }
      return '同步状态（点击查看说明）';
    },
  },
  viewMethods: {
    /* 主题切换带非线性色彩过渡；未表态时跟随系统，手动切换后偏好写入 localStorage。 */
    /**
     * 切换主题（有 ThemeManager 时走其统一入口，否则本地切换并持久化）。
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    toggleTheme() {
      /* 走 theme.js 统一入口：由它负责写 data-theme、持久化、并广播给所有切换入口。
         本页用 data-own-theme-toggle 声明「自带按钮」，theme.js 不会另造浮动按钮。 */
      const themeManager = /** @type {{toggleTheme: () => string}|undefined} */ (/** @type {any} */ (globalThis).ThemeManager);
      if (themeManager) {
        this.currentTheme = themeManager.toggleTheme();
        return;
      }
      this.currentTheme = this.currentTheme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', this.currentTheme);
      try { localStorage.setItem('theme', this.currentTheme); } catch (e) {}
    },
    /* ================= 视图切换（方向感知转场） ================= */
    /**
     * 切换 grid/list 视图（先锁高防塌陷，方向记入转场；选择记入 localStorage）。
     * @this {AdminBrandInstance}
     * @param {string} mode - 'grid' 或 'list'
     * @param {string} dir - 'back' 或其它
     * @returns {void}
     */
    setView(mode, dir) {
      if (this.viewMode === mode) return;
      this.viewTransition = dir === 'back' ? 'view-back' : 'view-forward';
      this.lockStageHeight();          /* 先锁高，再切换，杜绝高度塌陷 */
      this.viewMode = mode;
      this.openMenu = null;
      try { localStorage.setItem(ADMIN_VIEW_MODE_KEY, mode); } catch (e) {}
    },
  },
  syncMethods: {
    /* 把一次网络动作交给共享状态机：自动「同步中→已同步/失败+重试2次」。
       目录写操作传 { settle: 'evidence' }：请求成功只保持黄点，
       绿点由验证管理器拿到确切 KV 证据后点亮（见 created 里的 syncVerifier）。
       失败时给错误打上 _syncedShown，调用方的 catch 据此避免重复弹 toast。 */
    /**
     * 把一次网络动作交给同步追踪器（无追踪器时直接执行）。
     * @this {AdminBrandInstance}
     * @param {() => Promise<any>} fn - 网络动作
     * @param {string} label - 状态说明
     * @param {{label?: string, settle?: string}} [opts] - 追踪选项（如 {settle: 'evidence'}）
     * @returns {Promise<any>}
     */
    _syncTrack(fn, label, opts = {}) {
      if (!this.syncTracker) return Promise.resolve().then(fn);
      return this.syncTracker.track(fn, Object.assign({ label }, opts)).catch((err) => {
        if (err && typeof err === 'object') {
          try { err._syncedShown = true; } catch (e) { /* 冻结对象等边角情况 */ }
        }
        throw err;
      });
    },
    /* 点击圆点：解释「为什么会有延迟、为什么无法避免」 */
    /**
     * 弹窗解释当前同步状态（文案在共享层，与 index 页口径一致）。
     * @this {AdminBrandInstance}
     * @returns {Promise<void>}
     */
    async showSyncExplain() {
      /* 文案在共享层，保证 admin / index 两页口径完全一致 */
      const base = this.syncTracker ? this.syncTracker.explain() : '';
      let head = '';
      if (this.syncState === 'failed') {
        // lastError 是追踪器记下的错误对象（运行时为 Error 或 null）。
        const err = /** @type {{message?: string}|null|undefined} */ (this.syncDetail && this.syncDetail.lastError);
        const tries = (this.syncDetail && this.syncDetail.attempts) || 0;
        head = `<p style="margin:0 0 10px;color:var(--c-danger);font-weight:700;">`
          + `上次同步失败，已自动重试 ${Math.max(tries - 1, 0)} 次仍失败：`
          + `${KVaultBrand.escapeHtml((err && err.message) || '网络异常')}</p>`;
      } else if (this.syncState === 'synced') {
        head = '<p style="margin:0 0 10px;color:var(--c-success-text);font-weight:700;">已在云端 KV 确认到你的变更，当前内容与云端一致。</p>';
      } else if (this.syncState === 'syncing') {
        const d = /** @type {BrandSyncDetail} */ (this.syncDetail || {});
        if (d.timedOut) {
          head = '<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">改动已提交云端，但 KV 确认超时（通常 ≤60 秒），仍在低频重试验证，界面保持乐观状态。</p>';
        } else if (d.verifying) {
          head = `<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">改动已提交云端，正在回到 KV 读取确认（已验证 ${d.attempts || 0} 次）。确认到证据前黄点不会变绿。</p>`;
        } else {
          head = '<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">正在同步中，界面已先行更新，写入在后台进行。</p>';
        }
      }
      const body = KVaultBrand.escapeHtml(base).replace(/\n/g, '<br>');
      await this.showInfo('关于同步与延迟', head + body);
    },
  },
  dockMethods: {
    /* ================= Dock 滑动指示器：点击 / 跟手拖拽 =================
       用 Pointer Events 单通道覆盖鼠标 + 触摸；setPointerCapture 让指针移出
       dock 后仍能收到 move/up。touch-action:pan-y 把纵向留给页面滚动，
       只在横向明显占优时锁定手势。
       位移模型：位置 = 单一浮点 pos（单位：格）× 步长。
       pos 为整数 -> 落停某格；为小数 -> 停在两格之间。
       拖拽只改 pos，不叠加任何像素偏移（双变量叠加是「瞬移」的根因）。 */
    /**
     * 读 Dock 槽位几何（共享层量法；dock 不存在时为 null）。
     * @this {AdminBrandInstance}
     * @returns {{r: DOMRect, pad: number, gap: number, slotW: number, inner: number, step: number, count: number}|null}
     */
    dockSlotRect() { return KVaultBrand.measureBottomDock(this.$refs.dockEl); },

    /* 由 clientX 反推最近槽位（0..count-1），带边界夹取 */
    /**
     * @this {AdminBrandInstance}
     * @param {number} clientX - 指针横坐标
     * @returns {number} 最近槽位，量不到时为 -1
     */
    dockSlotFromX(clientX) {
      const g = this.dockSlotRect();
      if (!g || !g.slotW) return -1;
      const rel = clientX - g.r.left - g.pad;
      return Math.max(0, Math.min(g.count - 1, Math.round(rel / g.step)));
    },
    /* 把连续格位置直接写到 DOM（不走响应式，避免每帧 setState 掉帧） */
    /**
     * @this {AdminBrandInstance}
     * @param {number} v - 格位置（浮点）
     * @returns {void}
     */
    setDockPos(v) {
      const el = this.$refs.dockEl;
      if (el) el.style.setProperty('--dock-pos', String(v));
    },
    /* 移除内联值，回落到模板里的整数落点，让 CSS 弹簧接手吸附 */
    /**
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    clearDockPos() {
      const el = this.$refs.dockEl;
      if (el) el.style.removeProperty('--dock-pos');
    },
    /**
     * Dock 按下：记起点与起始格（不立即捕获指针，免得丢按钮 click）。
     * @this {AdminBrandInstance}
     * @param {PointerEvent} e - 指针事件
     * @returns {void}
     */
    onDockPointerDown(e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // 事件目标是 dock 里的槽位按钮（admin.html 里均为 <button data-dock-slot>）。
      const btn = /** @type {HTMLElement|null} */ (/** @type {Element|null} */ (e.target)?.closest?.('[data-dock-slot]'));
      const slot = btn ? Number(btn.dataset.dockSlot) : this.dockSlotFromX(e.clientX);
      const d = this.dockDrag;
      d.active = true; d.lock = '';
      d.x0 = e.clientX; d.y0 = e.clientY;
      /* 从「当前指示器所在格」起步，而不是手指下的格 —— 轻拖不会先把胶囊弹过去 */
      d.pos0 = this.dockIndicatorIndex;
      d.pos = d.pos0;
      d.from = slot; d.to = slot; d.moved = false;
      d.pointerId = e.pointerId;
      // 监听器挂在 dock 容器（<nav>）上，currentTarget 即该容器。
      d.el = /** @type {HTMLElement} */ (e.currentTarget);
      /* 此处不 setPointerCapture：一旦捕获，按钮的原生 click 会被重定向到容器而丢失。
         只在真正锁定为横向拖拽后才捕获（见 onDockPointerMove）。 */
    },
    /**
     * Dock 拖动：6px 死区后锁定横向，跟手更新连续格位置。
     * @this {AdminBrandInstance}
     * @param {PointerEvent} e - 指针事件
     * @returns {void}
     */
    onDockPointerMove(e) {
      const d = this.dockDrag;
      if (!d.active) return;
      const dx = e.clientX - d.x0;
      const dy = e.clientY - d.y0;
      if (!d.lock) {
        /* 6px 死区；横向需明显占优才抢，否则让给页面纵向滚动 */
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        d.lock = Math.abs(dx) >= Math.abs(dy) * 1.2 ? 'x' : 'y';
        if (d.lock === 'y') { d.active = false; return; }
        if (d.el && d.el.setPointerCapture) {
          try { d.el.setPointerCapture(d.pointerId); } catch (err) { /* noop */ }
        }
        /* 锁定瞬间锚点归零：死区内已移动的几像素不计入，免得刚锁定就跳一下 */
        d.x0 = e.clientX;
        d.y0 = e.clientY;
      }
      if (d.lock !== 'x') return;
      const g = this.dockSlotRect();
      if (!g || !g.step) return;
      /* 唯一公式：格位置 = 起始格 + 像素位移 / 步长；不做 round，连续小数才跟手 */
      const raw = d.pos0 + (e.clientX - d.x0) / g.step;
      d.pos = Math.max(0, Math.min(g.count - 1, raw));
      if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
      d.to = Math.max(0, Math.min(g.count - 1, Math.round(d.pos)));
      this.setDockPos(d.pos);
    },
    /**
     * Dock 松开：拖过则激活落点槽位并吞掉随后的合成 click，否则交给按钮 click。
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    onDockPointerUp() {
      const d = this.dockDrag;
      if (!d.active) return;
      const wasDrag = d.lock === 'x' && d.moved;
      const target = d.to;
      d.active = false; d.lock = '';
      if (!wasDrag) { this.clearDockPos(); return; }   // 没拖动 -> 交给按钮自己的 click
      /* 拖拽已生效：撤掉内联 --dock-pos 与 is-dragging，由整数落点与 CSS 过渡完成归位 */
      this.clearDockPos();
      this._dockSuppressClick = true;
      setTimeout(() => { this._dockSuppressClick = false; }, 350);
      this.dockActivate(target);
    },
    /**
     * Dock 拖拽取消：复位拖拽态并清内联位置。
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    onDockPointerCancel() {
      const d = this.dockDrag;
      d.active = false; d.lock = '';
      this.clearDockPos();
    },
    /**
     * Dock 方向键导航（走共享层焦点移动）。
     * @this {AdminBrandInstance}
     * @param {KeyboardEvent} event - 键盘事件
     * @returns {void}
     */
    onDockNavKey(event) { KVaultBrand.focusBottomDock(event); },
    /** Guard the native mouse click following a drag, not an intentional keyboard/programmatic link.
     * @this {AdminBrandInstance} @param {MouseEvent} event @returns {void} */
    guardDockHomeClick(event) {
      if (event.detail && this._dockSuppressClick) event.preventDefault();
    },
    /* 统一入口：拖拽后的合成 click 直接吞掉 */
    /**
     * @this {AdminBrandInstance}
     * @param {number} slot - 槽位序号
     * @param {unknown} fn - 槽位行为（函数时执行）
     * @returns {void}
     */
    onDockClick(slot, fn) {
      if (this._dockSuppressClick) return;
      if (typeof fn === 'function') fn();
    },
    /* 执行某个 dock 槽位对应的行为 */
    /**
     * @this {AdminBrandInstance}
     * @param {number} slot - 槽位序号（0..3）
     * @returns {void}
     */
    dockActivate(slot) {
      const name = SECTION_ORDER[slot];
      if (name === 'home') {
        const link = this.$refs.dockEl?.querySelector('a[href="/"]');
        if (link instanceof HTMLAnchorElement) link.click();
      } else if (name) this.goSection(name);
    },
  },
  methods: {
    /**
     * 打开品牌面板（跳 system 板块）。
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    openBrandingPanel() { this.openSettingsGroup('site'); },
    /**
     * 关闭品牌面板（内联后无关闭语义）。
     * @this {AdminBrandInstance}
     * @returns {void}
     */
    closeBrandingPanel() { /* no-op：内联后无关闭语义 */ },
    /**
     * 保存品牌设置（空值与超长先拦；成功后按 host 的自动保存结果回写）。
     * @this {AdminBrandInstance}
     * @param {any} submitted - 提交时的表单快照（透传给 host）
     * @returns {Promise<boolean|undefined>}
     */
    async saveBrandingSettings(submitted) {
      const name = String(this.brandingForm.siteName || '').trim();
      const title = String(this.brandingForm.siteTitle || '').trim();
      if (!name) { this.showToast('网站名字不能为空', 'error'); return; }
      if (!title) { this.showToast('网站标题不能为空', 'error'); return; }
      if (name.length > 120 || title.length > 120) {
        this.showToast('内容不能超过 120 个字符', 'error');
        return;
      }

      this.brandingSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            branding: { siteName: name, siteTitle: title }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVaultBrand.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('branding', submitted, data);
        this.showToast('网站信息已保存，立即生效', 'success');
        if (!this.brandingDirty) this.closeBrandingPanel();
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.brandingSaving = false;
      }
    },
    /**
     * 恢复默认品牌（确认后删后台保存值，回落环境变量或默认值）。
     * @this {AdminBrandInstance}
     * @returns {Promise<void>}
     */
    async resetBrandingSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的网站名称与标题，改回 Cloudflare Pages 环境变量（或默认的 K-Vault-NEXT）。确定继续吗？',
        '恢复默认网站信息'
      );
      if (!ok) return;

      this.brandingSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=branding', {
          method: 'DELETE',
          credentials: 'include'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVaultBrand.errorMessage(data, '恢复失败'));
        this.applySettingsView(data, 'branding');
        this.showToast('已恢复为默认网站信息', 'success');
        this.closeBrandingPanel();
      } catch (e) {
        this.showToast(e.message || '恢复失败', 'error');
      } finally {
        this.brandingSaving = false;
      }
    },
  },
  /**
   * 按后台返回回填品牌表单与快照（host 的 2 参数版会调本方法；缺省回落 K-Vault-NEXT）。
   * @this {AdminBrandInstance}
   * @param {any} data - /api/manage/settings 返回
   * @returns {void}
   */
  applySettingsView(data) {
    // 站点品牌：站点显示名与浏览器标题，缺省回落 K-Vault-NEXT
    const branding = data.branding || {};
    this.brandingSource = branding.source === 'kv' ? 'kv' : 'env';
    this.brandingEnvBaseline = {
      siteName: (data.brandingEnvBaseline && data.brandingEnvBaseline.siteName) || 'K-Vault-NEXT',
      siteTitle: (data.brandingEnvBaseline && data.brandingEnvBaseline.siteTitle) || 'K-Vault-NEXT'
    };
    this.brandingForm = {
      siteName: branding.siteName || 'K-Vault-NEXT',
      siteTitle: branding.siteTitle || 'K-Vault-NEXT'
    };
    this.cfgSnapshots.branding = this.settingsDraft("branding");
  },
};
