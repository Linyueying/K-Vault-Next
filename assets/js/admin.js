// @ts-check
/* ============ q-tip：标题旁的灰色小问号 + 说明浮层 ============
   把设置区大量常驻的「功能解释」收进浮层，悬停显示、点击固定。

   内容走默认插槽而非字符串 prop —— 槽内的 {{ 插值 }}、<code>、<strong>、
   <template v-if> 都由 Vue 正常渲染，插值保持响应式，不会退化成静态文本。

   浮层 teleport 到 body：设置区都在带 overflow-y:auto 的 .dialog-panel 里，
   挂在原地会被裁掉。代价是失去 CSS 定位上下文，改由 place() 按视口坐标
   写 left/top，并把「外部点击」的判定同时看 dot 与浮层两处。 */
const QTIP_GAP = 8;   // 浮层与问号的间距
const QTIP_PAD = 10;  // 浮层与视口边缘的最小留白

const qTipComponent = {
  name: 'q-tip',
  props: { glyph: { type: String, default: 'i' } },
  data() { return { open: false, pinned: false, pos: { left: '0px', top: '0px' } }; },
  mounted() {
    this._onDocDown = (e) => {
      if (!this.open) return;
      const pop = this.$refs.pop;
      const inDot = this.$el.contains(e.target);
      const inPop = pop && pop.contains(e.target);
      if (!inDot && !inPop) { this.open = false; this.pinned = false; }
    };
    this._onKey = (e) => {
      if (e.key === 'Escape' && this.open) { this.open = false; this.pinned = false; }
    };
    /* 页面滚动 / 窗口缩放后 fixed 坐标会失真，直接收起而不是重算。
       L7：scroll 监听必须标 passive —— 不标的话浏览器每帧都要先等这个监听
       跑完、确认它不 preventDefault，才敢继续滚动。回调体本身只是两次布尔
       读取加一次可能的一行赋值，rAF 合帧纯属多余，passive 就够了。 */
    this._onReflow = () => { if (this.open && !this.pinned) this.open = false; };
    document.addEventListener('pointerdown', this._onDocDown, true);
    document.addEventListener('keydown', this._onKey);
    window.addEventListener('scroll', this._onReflow, { capture: true, passive: true });
    window.addEventListener('resize', this._onReflow, { passive: true });
  },
  beforeUnmount() {
    document.removeEventListener('pointerdown', this._onDocDown, true);
    document.removeEventListener('keydown', this._onKey);
    window.removeEventListener('scroll', this._onReflow, true);
    window.removeEventListener('resize', this._onReflow);
  },
  methods: {
    show() { if (!this.open) this.open = true; this.$nextTick(this.place); },
    /* 点击时如果处于固定态就关闭；否则打开并固定（触屏只能靠点击） */
    toggle() {
      if (this.open && this.pinned) { this.open = false; this.pinned = false; }
      else { this.open = true; this.pinned = true; this.$nextTick(this.place); }
    },
    hide() { if (!this.pinned) this.open = false; },
    /* 按问号的视口坐标摆放浮层：默认在下方，靠视口下缘时翻到上方，
       再分别做左右 / 上下钳制，保证任何位置都不会被裁掉。 */
    place() {
      const pop = this.$refs.pop;
      const dot = this.$refs.dot;
      if (!pop || !dot) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const d = dot.getBoundingClientRect();
      const pw = pop.offsetWidth;
      const ph = pop.offsetHeight;

      let left = d.left;
      if (left + pw > vw - QTIP_PAD) left = vw - QTIP_PAD - pw;
      if (left < QTIP_PAD) left = QTIP_PAD;

      let top = d.bottom + QTIP_GAP;
      if (top + ph > vh - QTIP_PAD) {
        const above = d.top - QTIP_GAP - ph;   // 下方放不下就翻到问号上方
        /* 上方也放不下（浮层比视口还高）时退化为「贴视口顶部」——
           Math.max 里的第二项可能为负，必须再兜一层 PAD，否则浮层会溢出到屏幕外。 */
        top = above >= QTIP_PAD ? above : QTIP_PAD;
      }

      this.pos = { left: Math.round(left) + 'px', top: Math.round(top) + 'px' };
    },
  },
  template: `
    <span class="qtip"
          @mouseenter="show"
          @mouseleave="hide"
          @focusin="show"
          @focusout="hide">
      <button type="button" class="qtip__dot" ref="dot"
              aria-label="查看说明"
              :aria-expanded="String(open)"
              @click.stop="toggle"><i class="qtip__glyph">{{ glyph }}</i></button>
      <teleport to="body">
        <span class="qtip__pop" v-show="open" ref="pop" role="tooltip"
              :style="pos"
              @mouseenter="pinned ? null : (open = true)"
              @mouseleave="hide"><slot></slot></span>
      </teleport>
    </span>
`,
};

/** @param {ClassicAdminWorkspaceContext|null} [workspace] Existing shell context; null denotes a standalone page. */
function createAdminApp(workspace = null) {
const __kvApp = /** @type {ClassicVueFactory<ClassicAdminRuntime>} */ (Vue.createApp)({
  mixins: [window.KVaultCollectAdmin, window.KVaultAdminUpload],
  components: {
    'folder-node': window.KVaultAdminFiles.folderNodeComponent,
    'q-tip': qTipComponent,
  },
  data() { return {
    currentTheme: window.KVaultAdminBrand.defaults.currentTheme,
    baseURL: location.origin,
    ...window.KVaultAdminFiles.stageState(),
    /* ===== 板块分页（dock 导航） =====
       activeSection 是唯一真源；URL 路径 /admin/<section> 与之双向同步
       （见 goSection / mounted）。
       dockDrag 是滑动指示器的跟手拖拽状态，pos 以「格」为单位（可为小数）。 */
    activeSection: adminSectionFromPath(location.pathname),
    animateSectionSwitch: false,
    deploymentVersionReady: false,
    deploymentVersionPilot: null,
    deploymentVersionModuleLoading: false,
    deploymentVersionModuleRetryAt: 0,
    sessionSaving: false,
    sessionSource: 'env',
    sessionEnvBaseline: { rememberHours: 24 },
    sessionForm: { rememberHours: 24 },
    sessionTtlOptions: [
      { value: 12,   label: '12 小时' },
      { value: 24,   label: '1 天' },
      { value: 72,   label: '3 天' },
      { value: 168,  label: '7 天' },
      { value: 336,  label: '14 天' },
      { value: 720,  label: '30 天' },
      { value: 2160, label: '90 天' },
      { value: 8760, label: '365 天' }
    ],
    passkeyAvailable: false,
    passkeyBrowserSupported: window.KVaultPasskey.supported(),
    passkeyBusy: false, passkeysLoaded: false,
    passkeyLabel: '',
    passkeyRp: '',
    passkeyError: '',
    passkeys: [],
    ...window.KVaultAdminAccess.stepUpDefaults,
    ...window.KVaultAdminFiles.trashState(),
    transferRecords: [],
    transferRecordsError: false,
    transferFilter: 'all', transferKind: 'all', transferLiveRows: [], transferUnseen: false,
    transferNotice: '', transferAnnouncement: '', transferHistoryEnabled: false,
    transferCenterAvailable: Boolean(window.KVaultTransferCenter?.subscribe),
    dockDrag: window.KVaultAdminBrand.createDockDrag(),
    /* ===== 动效状态 ===== */
    booted: false,
    viewTransition: window.KVaultAdminBrand.defaults.viewTransition,
    /* 导航序号：只在「真实目录导航」时 +1（进入子目录、返回上级/根目录、
       删除当前目录回父级），编进视图分支 key（'grid:'+navSeq / 'list:'+navSeq）
       驱动 <transition> 换 key 重挂载 → 触发方向感知转场。
       翻页 / 搜索 / 筛选 / 排序 / 重命名当前目录都不动它 —— 分支 key 不变，
       分支不重挂载，内容按 :key 原地更新，零转场、零位移。 */
    navSeq: 0,
    statusChecking: false,
    ...window.KVaultAdminBrand.syncState(),
    ...window.KVaultAdminFiles.listState(),
    d1Upgrade: null, d1UpgradeBusy: false, d1UpgradeLocatorResult: '',
    ...window.KVaultAdminFiles.queryState(),
    viewMode: initialAdminViewMode(),
    ...window.KVaultAdminFiles.folderState(),
    logoSrc: '/assets/img/logo-64.png',
    ...window.KVaultAdminFiles.actionState(),
    ...window.KVaultAdminShares.formState(),

    status: { telegram:{}, kv:{}, r2:{}, s3:{}, discord:{}, huggingface:{}, github:{} },

    openMenu: null,
    menuUp: false,
    ...window.KVaultAdminFiles.interactionState(),
    ...window.KVaultAdminStorage.showLibraryData(),

    dialog: {
      visible: false, title: '', message: '', html: '',
      input: false, value: '', placeholder: '',
      okText: '确定', danger: false, showCancel: true, resolve: null
    },

    statusItems: [
      { key:'telegram',    short:'TG', icon:'fab fa-telegram' },
      { key:'kv',          short:'KV', icon:'fas fa-database' },
      { key:'r2',          short:'R2', icon:'fas fa-cloud' },
      { key:'s3',          short:'S3', icon:'fas fa-server' },
      { key:'discord',     short:'DC', icon:'fab fa-discord' },
      { key:'huggingface', short:'HF', icon:'fas fa-robot' },
      { key:'github',      short:'GH', icon:'fab fa-github' }
    ],
    ...window.KVaultAdminFiles.filterOptions(),
    ...window.KVaultAdminStorage.usageData(),
    ...window.KVaultAdminStorage.consistencyData(),
    ...window.KVaultAdminStorage.globalConsistencyData(),

    ...window.KVaultAdminAccess.tokenData(),
    /* ---------- 访客上传设置 ---------- */
    ...window.KVaultSettingsGroups.data(),
    workspaceAuthMessage: '认证检查失败，请重试',
    settingsLoading: false,
    settingsLoadState: {
      settings:     { loaded: false, hintVisible: false, entering: false },
      thumb:        { loaded: false, hintVisible: false, entering: false },
      airdrop:      { loaded: false, hintVisible: false, entering: false },
      airdropStats: { loaded: false, hintVisible: false, entering: false },
    },
    ...window.KVaultAdminStorage.uploadData(),

    ...window.KVaultAdminAccess.serviceData(),
    ...window.KVaultAdminStorage.thumbData(),
    ...window.KVaultAdminAirdrop.data(),
    ...window.KVaultAdminBrand.data(),
    ...window.KVaultAdminStorage.downloadAndShowData(),

    ...window.KVaultAdminShares.listState(),

    /* ---------- 设置卡片修改快照（仅改动后显示保存/恢复默认） ---------- */
    cfgSaveFailed: {},
    cfgSnapshots: {
      guest: '',
      storage: '',
      thumb: '',
      airdrop: '',
      branding: '',
      show: '',
      session: ''
    }
  } },

  computed: {
    ...window.KVaultAdminStorage.drafts,
    airdropDirty: window.KVaultAdminAirdrop.airdropDirty,
    brandingDirty: window.KVaultAdminBrand.computed.brandingDirty,
    showDirty: window.KVaultAdminStorage.display.showDirty,
    sessionDirty() {
      return Boolean(this.cfgSnapshots.session) && JSON.stringify(this.sessionForm) !== this.cfgSnapshots.session;
    },
    sessionTtlLabel() {
      const hours = Number(this.sessionForm.rememberHours) || 24;
      const hit = (this.sessionTtlOptions || []).find(opt => opt.value === hours);
      if (hit) return hit.label;
      if (hours >= 24 && hours % 24 === 0) return (hours / 24) + ' 天';
      return hours + ' 小时';
    },
    ...window.KVaultAdminFormat.transferComputed,
    /* 面板可见性由板块派生：这些面板已内联为板块内容，
       「打开 X 面板」等价于「切到 X 所在板块」。
       好处：面板内部那些 `if (this.xxxPanelVisible)` 的刷新守卫语义自动正确。 */
    ...window.KVaultAdminShares.panelComputed,
    tokenPanelVisible: window.KVaultAdminAccess.tokenComputed.tokenPanelVisible,
    brandingPanelVisible: window.KVaultAdminBrand.computed.brandingPanelVisible,
    deploymentVersion() { return this.deploymentVersionPilot?.state.report ?? null; },
    deploymentVersionBusy() { return this.deploymentVersionModuleLoading || this.deploymentVersionPilot?.state.busy === true; },
    deploymentVersionFailed() { return this.deploymentVersionModuleRetryAt !== 0 || this.deploymentVersionPilot?.state.failed === true; },
    deploymentVersionChannel() { return this.deploymentVersionPilot?.channel ?? '分支未识别'; },
    deploymentVersionState() {
      if (this.deploymentVersionModuleLoading) return '检查中…';
      if (this.deploymentVersionModuleRetryAt) return '暂时无法检查';
      return this.deploymentVersionPilot?.message ?? '等待检查';
    },
    deploymentVersionCompareLink() { return this.deploymentVersionPilot?.compareLink ?? ''; },

    ...window.KVaultAdminAccess.serviceComputed,
    /* ---------- 长列表双路降级 ----------
       分享 / 合集 / Token 三张表都走后端 limit=1000 且没有分页。条目一多，
       <transition-group> 就要重蹈 index 侧的覆辙（详见 index.js 里 resultLean 的注释）：
         · render 期对每个既有子节点无条件 getBoundingClientRect() 记 FLIP 位置，
           与 :css / .list-move 有没有过渡都无关，必然发生；
         · 子节点被挂上 .transition 后，Vue 的 shouldUpdateComponent 开头那句
           `if (nv.dirs || nv.transition) return true` 会让全表无条件重渲染。
       超过阈值统一换成普通 <div>，与 index.html 的 resultListWrap /
       historyListWrap 同一套路。阈值取 40：短列表仍保留进出场与位移动画，
       长列表本来也看不清那点位移，白付这笔开销不值得。 */
    ...window.KVaultAdminShares.leanComputed,
    tokenListLean: window.KVaultAdminAccess.tokenComputed.tokenListLean,
    /* Vue.TransitionGroup 是全局构建导出的组件对象；不能写成字符串
       '<transition-group>' —— 内置组件不在字符串组件注册表里，那样只会
       渲染出一个同名的自定义元素。 */
    ...window.KVaultAdminShares.wrapComputed,
    tokenListWrap: window.KVaultAdminAccess.tokenComputed.tokenListWrap,
    dockIndicatorIndex: window.KVaultAdminBrand.computed.dockIndicatorIndex,
    dockDragActive: window.KVaultAdminBrand.computed.dockDragActive,
    ...window.KVaultAdminAirdrop.backendComputed,
    syncDotClass: window.KVaultAdminBrand.computed.syncDotClass,
    syncDotTitle: window.KVaultAdminBrand.computed.syncDotTitle,
    ...window.KVaultAdminShares.filterComputed,
    ...window.KVaultAdminFiles.listComputed,
    showLegacyWriteSetting: window.KVaultAdminStorage.display.showLegacyWriteSetting,
    d1UpgradeLocatorRows() {
      const status = this.d1Upgrade;
      if (status?.phase === 'review') return status.locators || [];
      return status?.phase === 'ready' ? status.cleanup?.locators || [] : [];
    },
    d1UpgradeTitle() {
      return {
        ready: '迁移成功 · D1 已接管',
        idle: '待开始一次性迁移', kv: '纯 KV 兼容模式', checking: '迁移进行中',
        review: 'D1 切换等待处理', binding_mismatch: 'D1 绑定不匹配', unavailable: 'D1 暂不可用',
        unknown: '无法读取状态',
      }[this.d1Upgrade?.phase] || '正在读取状态…';
    },
    d1UpgradeD1Label() {
      return {
        ready: '已接管业务', idle: '已绑定', kv: '未绑定', checking: '迁移中', review: '等待处理',
        binding_mismatch: '绑定不匹配', unavailable: '暂不可用',
      }[this.d1Upgrade?.phase] || '待确认';
    },
    d1UpgradeKvLabel() {
      return {
        ready: '配置与临时数据', idle: '迁移来源', kv: '兼容模式数据源', checking: '历史数据核对来源',
        review: '历史数据核对来源', binding_mismatch: '已读取切换标记',
      }[this.d1Upgrade?.phase] || '待确认';
    },
    d1UpgradeDetail() {
      const status = this.d1Upgrade;
      switch (status?.phase) {
        case 'ready': {
          const switched = '切换时间 ' + this.formatDateTime(status.readyAt) + '。';
          const cleanup = status.cleanup;
          if (cleanup?.phase === 'done') {
            return switched + `旧 KV 清理结束，已删除 ${cleanup.deleted} 条，保留 ${cleanup.retained} 条无法确认的历史记录。`;
          }
          if (cleanup?.phase === 'running') return switched + `旧 KV 清理进行中，已删除 ${cleanup.deleted} 条。`;
          if (cleanup?.phase === 'paused') return switched + `旧 KV 清理暂时失败，已删除 ${cleanup.deleted} 条，可从断点继续。`;
          return switched + '可清理已确认由 D1 接管的旧 KV 数据。';
        }
        case 'idle':
          return '请选择业务低峰期，等待在途上传与写入完成，再开始迁移。迁移期间业务接口暂停。';
        case 'kv':
          return '保留原 KV（img_url），在 Cloudflare Pages 绑定 D1（DB）并重新部署后，可在此手动发起迁移。';
        case 'checking':
          return `已检查 ${status.scanned || 0} 个 KV 键，补录 ${status.imported || 0} 条记录。核对完成后 D1 接管业务。`;
        case 'review':
          return '历史记录需要处理，D1 切换已暂停。';
        case 'binding_mismatch':
          return 'DB 指向的数据库与此前启用的数据库不一致。请恢复原绑定。';
        case 'unavailable':
          return '请检查 DB 绑定、数据库用量和迁移状态。恢复后可继续核对。';
        case 'unknown':
          return '状态请求失败，请稍后刷新。';
        default:
          return '';
      }
    },
    ...window.KVaultAdminFiles.workspaceComputed,
    ...window.KVaultAdminShares.formComputed,
    ...window.KVaultAdminFiles.filterComputed,
    headerStatusColor() {
      if (this.statusChecking) return '#f59e0b';
      const items = this.statusItems || [];
      let hasConnected = false;
      for (const item of items) {
        const s = this.status?.[item.key];
        if (!s) continue;
        if (s.connected) hasConnected = true;
        else if (!this.unconf(s)) return '#ef4444';
      }
      return hasConnected ? '#22c55e' : '#94a3b8';
    },
    ...window.KVaultAdminStorage.labels,
    airdropDaysLabel: window.KVaultAdminAirdrop.airdropDaysLabel,
  },

  created() {
    if (this.activeSection === 'files') this.checkExplicitUploadDestination();
    /* 实例级（非响应式）状态 */
    const dragPointer = matchMedia('(any-hover: hover) and (any-pointer: fine)');
    this._updateDragPointer = () => { this.desktopDrag = dragPointer.matches; };
    this._updateDragPointer();
    dragPointer.addEventListener?.('change', this._updateDragPointer);
    this._detachDragPointer = () => dragPointer.removeEventListener?.('change', this._updateDragPointer);
    this._trashListSeq = 0;

    /* 同步状态点：状态机在共享层，这里只创建 + 订阅。
       失败重试 2 次由 track() 内部完成（退避 600ms / 1500ms），
       重试期间保持「同步中」不闪红，只有真正耗尽才置红。 */
    try {
      this.syncTracker = KVault.createSyncTracker({ maxRetries: 2 });
      /* 验证管理器：写请求成功后黄点保持，周期性 fresh 读回云端 KV，
         亲眼确认变更已生效才点亮绿点（绿点 = 确切证据，不是请求成功） */
      this.syncVerifier = KVault.createSyncVerifier({
        tracker: this.syncTracker,
        /* 证据判定用全量列表（不带 storage 过滤，过滤维度会干扰路径判定） */
        fetcher: () => fetch('/api/manage/folders?fresh=1&_t=' + Date.now(), { credentials: 'include' })
          .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }),
        onApply: (folders) => {
          if (!this.folderDataIsStale(Array.isArray(folders) ? folders : [])) {
            this.folders = Array.isArray(folders) ? folders : [];
          }
        },
      });
      this._syncUnsub = this.syncTracker.subscribe((state, detail) => {
        const prev = this.syncState;
        this.syncState = state;
        this.syncDetail = detail || { attempts: 0, lastError: null };
        /* 只在「刚转为失败」的那一次提示，避免重试期间的中间态也弹 toast */
        if (state === 'failed' && prev !== 'failed') {
          const err = this.syncDetail.lastError;
          const msg = (err && (typeof err === 'object' || typeof err === 'function') && 'message' in err && err.message) ? err.message : '网络异常';
          this.showToast(`同步失败（已自动重试 2 次）：${msg}`, 'error');
        }
      });
    } catch (e) {
      this.syncTracker = null;
    }
  },

  methods: {
    ...window.KVaultSettingsGroups.methods,
    ...window.KVaultAdminFormat.methods,
    ...window.KVaultAdminFiles.thumbnailMethods,
    ...window.KVaultAdminStorage.consistencyMethods,
    ...window.KVaultAdminStorage.globalConsistencyMethods,
    dot(k) {
      const s = this.status[k] || {};
      return s.connected ? '#22c55e' : (this.unconf(s) ? '#94a3b8' : '#ef4444');
    },
    /* 状态用「形状 + 颜色」双通道表达，不再只靠颜色区分 */
    statusIcon(k) {
      const s = this.status[k] || {};
      if (s.connected) return 'fa-circle-check';
      return this.unconf(s) ? 'fa-circle-minus' : 'fa-circle-exclamation';
    },

    /* ================= 交互 ================= */
    toggleMenu(name, trigger) {
      this.openMenu = this.openMenu === name ? null : name;
      this.menuUp = false;
      if (!this.openMenu) return;
      this.$nextTick(() => {
        if (this.openMenu !== name) return;
        const panel = trigger.nextElementSibling;
        if (!panel?.matches('.dropdown-panel')) return;
        const rect = trigger.getBoundingClientRect();
        const height = document.documentElement.clientHeight;
        const obstacles = [...document.querySelectorAll('.dock, .batch-dock')]
          .map(element => element.getBoundingClientRect())
          .filter(bounds => bounds.height && bounds.top > 0 && bounds.top < height);
        const below = Math.min(height, ...obstacles.map(bounds => bounds.top)) - rect.bottom - 8;
        const above = rect.top - 8;
        this.menuUp = panel.offsetHeight > below && above > below;
        panel.style.maxHeight = Math.max(56, this.menuUp ? above : below) + 'px';
      });
    },
    toggleCfgPicker(key, hostEl, withinDialog) {
      this.openMenu = this.openMenu === key ? null : key;
      this.menuUp = false;
      if (!this.openMenu) return;
      this.$nextTick(() => {
        if (this.openMenu !== key) return;
        const panel = hostEl?.querySelector?.('.cfg-popover');
        if (!panel) return;
        const rect = hostEl.getBoundingClientRect();
        const height = document.documentElement.clientHeight;
        if (withinDialog) {
          const bounds = withinDialog.getBoundingClientRect();
          const below = Math.min(bounds.bottom, height) - rect.top - 12;
          const above = rect.bottom - Math.max(bounds.top, 0) - 12;
          this.menuUp = panel.offsetHeight > below && above > below;
          panel.style.maxHeight = 'min(60vh, 360px, ' + Math.max(48, this.menuUp ? above : below) + 'px)';
          return;
        }
        const obstacles = [...document.querySelectorAll('.dock, .batch-dock')]
          .map(element => element.getBoundingClientRect())
          .filter(bounds => bounds.height && bounds.top > 0 && bounds.top < height);
        const below = Math.min(height, ...obstacles.map(bounds => bounds.top)) - rect.bottom - 12;
        const above = rect.top - 12;
        this.menuUp = panel.offsetHeight > below && above > below;
      });
    },
    selectThumbBackend: window.KVaultAdminStorage.pickers.selectThumbBackend,
    selectSessionTtl(hours) {
      this.openMenu = null;
      if (this.sessionForm.rememberHours === hours) return;
      this.sessionForm.rememberHours = hours;
      this.flushAutoSave('session');
    },
    pickShowStyle: window.KVaultAdminStorage.pickers.pickShowStyle,
    selectAirdropDays: window.KVaultAdminAirdrop.selectAirdropDays,
    ...window.KVaultAdminFiles.selectionMethods,
    ...window.KVaultAdminStorage.showLibrary,
    ...window.KVaultAdminFiles.filterMethods,
    ...window.KVaultAdminBrand.viewMethods,
    ...window.KVaultAdminFiles.stageMethods,
    ...window.KVaultAdminBrand.syncMethods,
    showToast(message, type = 'info', options) {
      KVault.showToast(message, type, options);
    },
    showUndoToast(message, onUndo) {
      KVault.showToast(message, 'undo', { duration: UNDO_MS, action: onUndo });
    },
    ...window.KVaultAdminFiles.downloadMethods,
    /* ================= 通用对话框 ================= */
    askConfirm(message, title = '操作确认', danger = false, okText = danger ? '确认删除' : '确定') {
      return new Promise(resolve => {
        this.dialog = {
          visible: true, title, message: message || '', html: '',
          input: false, value: '', placeholder: '',
          okText,
          danger, showCancel: true, resolve
        };
      });
    },
    askPrompt(title, value = '', placeholder = '') {
      return new Promise(resolve => {
        this.dialog = {
          visible: true, title, message: '', html: '',
          input: true, value, placeholder,
          okText: '确定', danger: false, showCancel: true, resolve
        };
        this.$nextTick(() => { if (this.$refs.dialogInput) this.$refs.dialogInput.focus(); });
      });
    },
    showInfo(title, html) {
      return new Promise(resolve => {
        this.dialog = {
          visible: true, title, message: '', html,
          input: false, value: '', placeholder: '',
          okText: '知道了', danger: false, showCancel: false, resolve
        };
      });
    },
    dialogOk() {
      const d = this.dialog;
      if (d.input && !String(d.value || '').trim()) {
        this.showToast('内容不能为空', 'error');
        return;
      }
      d.visible = false;
      if (d.resolve) d.resolve(d.input ? d.value : true);
    },
    dialogCancel() {
      const d = this.dialog;
      d.visible = false;
      if (d.resolve) d.resolve(d.input ? null : false);
    },

    /* ================= 数据加载 ================= */
    d1UpgradeIssue(kind) {
      return {
        file_identity: '同一文件标识对应不同存储记录',
        file_metadata: '文件的 D1 与 KV 元数据不一致，需确认目录、回收与分享状态',
        file_origin: '旧文件来源未确认，需避免恢复已删除的文件记录',
        file_identity_or_slug: '文件标识或分享短链冲突',
        bundle_slug: '文件短链和合集短链冲突',
        bundle: '合集缺少成员或旧元数据不完整',
        bundle_origin: '旧合集来源未确认，需避免恢复已删除的分享',
        bundle_members_unverified: 'D1 合集缺少成员，旧 KV 成员来源未确认；请先核对合集',
        folder_origin: '旧目录来源未确认，需避免恢复已删除或移动的目录',
        token_origin: '旧 Token 来源未确认，需避免恢复已撤销的凭据',
        paste_origin: '旧粘贴来源未确认，需避免恢复已删除的内容',
        token: '旧 Token 缺少凭据摘要',
        vault: '旧密码库密文格式无法识别',
        vault_revision: 'KV 密码库修订更新，或同一修订的密文不一致',
        kv_trash: 'KV 回收站仍有目录任务或归档，请先在回收站处理',
        schema: '数据库表结构未通过核对',
        invalid_record: '旧记录格式无法识别',
      }[kind] || '待核对的历史记录';
    },
    d1UpgradeLocatorLabel(item) {
      if (this.d1Upgrade?.phase === 'review') return this.d1UpgradeIssue(item.kind);
      const labels = {
        file: '文件记录', folder: '目录标记', bundle: '合集', token: 'Token',
        paste: '粘贴', token_stat: '使用统计', vault: '密码库密文记录',
        audit: '审计记录', tree: '回收站记录',
      };
      return (labels[item.recordType] || '旧记录') + '未能确认与 D1 等价，已保留';
    },
    async matchD1UpgradeLocator() {
      const input = this.$refs.d1LocatorKey;
      if (!input?.value) return;
      const key = input.value;
      input.value = '';
      try {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
        const locator = Array.from(new Uint8Array(digest, 0, 8),
          byte => byte.toString(16).padStart(2, '0')).join('');
        this.d1UpgradeLocatorResult = this.d1UpgradeLocatorRows.some(item => item.locator === locator)
          ? '与当前样本匹配：' + locator
          : '未出现在当前样本中：' + locator + '。这不能排除该记录有差异。';
      } catch {
        this.d1UpgradeLocatorResult = '当前浏览器无法计算编号，请通过 HTTPS 打开后台再试。';
      }
    },
    async startD1Upgrade() {
      if (await this.askConfirm(
        '请先等待在途上传与写入完成。迁移期间业务接口暂停，核对通过后 D1 接管。关闭后台后可手动继续。',
        '一次性迁移到 D1', false, '开始迁移'
      )) await this.checkD1Upgrade({ action: 'start' });
    },
    async startD1Cleanup() {
      const phase = this.d1Upgrade?.cleanup?.phase;
      if (['idle', 'done'].includes(phase) && !await this.askConfirm(
        '将永久删除已确认由 D1 接管的旧 KV 记录。来源不明的记录、运行配置和上传暂存会保留。',
        '清理旧 KV 数据', true, '开始清理'
      )) return;
      await this.checkD1Upgrade({ action: phase === 'done' ? 'cleanup_restart' : 'cleanup' });
    },
    /** @param {{action?:string}} [options] */
    async checkD1Upgrade({ action } = {}) {
      if (this._d1UpgradeStopped) return;
      if (this.d1UpgradeBusy) {
        if (action) this._d1UpgradeTimer = setTimeout(() => this.checkD1Upgrade({ action }), 750);
        return;
      }
      if (action) clearTimeout(this._d1UpgradeTimer);
      if (action === 'start' || action === 'cleanup_restart') this.d1UpgradeLocatorResult = '';
      this.d1UpgradeBusy = true;
      const previous = this.d1Upgrade?.phase;
      try {
        const result = await KVault.fetchJSON('/api/admin/d1-upgrade',
          action ? { method: 'POST', body: { action } } : undefined);
        if (this._d1UpgradeStopped) return;
        this.d1Upgrade = result;
        if (action === 'start' || action === 'continue') {
          const nextAction = result.busy ? action : 'continue';
          if (result.busy || result.phase === 'checking') {
            this._d1UpgradeTimer = setTimeout(() => this.checkD1Upgrade({ action: nextAction }), result.retryAfter || 750);
          }
        } else if (['cleanup', 'cleanup_restart'].includes(action) && (result.busy || result.cleanup?.phase === 'running')) {
          const nextAction = result.busy ? action : 'cleanup';
          this._d1UpgradeTimer = setTimeout(() => this.checkD1Upgrade({ action: nextAction }), result.retryAfter || 750);
        }
        if ((result.phase === 'ready' && previous && previous !== 'ready') || (action === 'pause' && result.phase === 'idle')) {
          await this.refresh();
        }
      } catch (error) {
        if (!this._d1UpgradeStopped) {
          this.d1Upgrade = { phase: error.data?.phase === 'unavailable' ? 'unavailable' : 'unknown' };
        }
      } finally {
        this.d1UpgradeBusy = false;
      }
    },
    ...window.KVaultAdminFiles.listMethods,
    /** @returns {{key: string, folder: string|null}|null} */
    readUploadResultLocation() {
      const params = new URLSearchParams(location.search);
      const value = params.get('locate') || '';
      const key = value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value) ? value : '';
      const path = params.get('folder');
      const folder = path !== null && path.length <= 1024 && !/[\x00-\x1f\x7f]/.test(path) &&
        this.normalizeFolderPath(path) === path ? path : null;
      return key || folder !== null ? {key, folder} : null;
    },
    checkExplicitUploadDestination() {
      const params = new URLSearchParams(location.search);
      const target = this.readUploadResultLocation();
      this.fileUploadRouteState = target ? 'waiting' : (params.has('folder') || params.has('locate') ? 'missing' : '');
      return target;
    },
    useRootUploadDestination() {
      const path = new URL(location.href);
      path.searchParams.delete('locate');
      path.searchParams.delete('folder');
      path.searchParams.delete('q');
      path.searchParams.delete('scope');
      path.searchParams.delete('type');
      this.fileUploadRouteState = '';
      this._explicitFileQuery = this._explicitScopedSearch = false;
      this.libraryCategory = this.search = '';
      this.searchScope = 'folder';
      try { history.pushState({kvaultFileFolder:'',kvaultFileTrail:[]},'',path); } catch { /* History is optional. */ }
      this.selectFolder('');
      this.queueScopedFileList();
    },
    /** @param {{key: string, folder: string|null}} target @returns {Promise<void>} */
    async showUploadResultLocation({key, folder}) {
      if (this.loadError || (folder !== null && this.folderLoadError)) {
        this.fileUploadRouteState = 'failed';
        return;
      }
      if (!this.fileListReady || this.loadingMore || (folder !== null && (!this.folderListReady || this.folderLoading))) return;
      const file = key ? this.files.find(item => item.name === key) : null;
      const destination = file ? this.entryParent(file) : folder;
      if (destination === null || (!file && destination &&
          !this.folderTreeNodes.some(node => node.path === destination || node.path.startsWith(destination + '/')) &&
          !this.files.some(item => this.entryParent(item) === destination))) {
        this.fileUploadRouteState = 'missing';
        this.showToast(key ? '暂未找到该文件，可刷新页面后再试。' : '暂未找到该文件夹。', 'info');
        return;
      }
      this.folderPath = destination;
      this.fileUploadRouteState = '';
      this.currentPage = 1;
      if (destination) this.autoExpandAncestors(destination);
      if (!file) return;
      await this.$nextTick();
      const index = this.currentEntries.findIndex(entry => !entry.__isFolder && entry.name === key);
      if (index < 0) return;
      this.currentPage = Math.floor(index / this.pageSize) + 1;
      await this.$nextTick();
      if (this.activeSection === 'files') this.focusFileEntry(index % this.pageSize);
    },
    async initializeFileWorkspace() {
      if (['checking', 'ready', 'redirecting'].includes(this.fileWorkspaceAuth)) return;
      this.fileWorkspaceAuth = 'checking';
      let a;
      try {
        if (workspace) {
          a = workspace.session;
          if (a.authenticated !== true || a.authRequired !== true) throw new Error('管理员权限未确认');
        } else {
          const response = await fetch('/api/auth/check', { credentials: 'include' });
          if (response.status === 401) {
            a = { authRequired: true, authenticated: false };
          } else {
            if (!response.ok) throw new Error('认证服务暂不可用');
            a = await response.json();
            if (typeof a?.authRequired !== 'boolean' || typeof a.authenticated !== 'boolean') {
              throw new Error('认证响应无效');
            }
          }
        }
      } catch {
        this.fileWorkspaceAuth = 'failed';
        if (this.activeSection !== 'files') this.showToast('认证检查失败', 'error');
        return;
      }
      if (a.authRequired && !a.authenticated) {
        this.fileWorkspaceAuth = 'redirecting';
        // Only a settings group from the public allowlist may be forwarded through login.
        const hash = this.activeSection === 'system' && window.KVaultSettingsGroups.fromRoute('',location.hash)
          ? location.hash : '';
        location.href = '/login.html?redirect=' + encodeURIComponent(location.pathname + location.search + hash);
        return;
      }

      if (!a.authRequired) {
        this.fileWorkspaceAuth = 'failed';
        this.workspaceAuthMessage = '此站点尚未配置管理员登录';
        return;
      }
      this.fileWorkspaceAuth = 'ready';
      this.passkeyAvailable = a.passkeyAvailable === true;
      this.collectAdmin.authReady = true;
      this.deploymentVersionReady = a.authenticated === true && a.authRequired === true;
      this.transferHistoryEnabled = a.authenticated === true && a.authRequired === true;
      window.KVaultTransferCenter?.setHistoryEnabled(this.transferHistoryEnabled);
      this.loadTransferRecords();
      if (this.activeSection === 'transfers') this.checkD1Upgrade();
      fetch('/api/status', { credentials: 'include' })
        .then(r => r.json())
        .then(r => { this.status = Object.assign({}, this.status, r, { github: r.github || this.status.github }); })
        .catch(() => {});
      await this.onSectionEnter(this.activeSection);
    },
    async initializeFileListing() {
      if (this._fileListingStarted || this.fileWorkspaceAuth !== 'ready' || this.activeSection !== 'files') return;
      this._fileListingStarted = true;
      this._workspaceFilesDirty = false;
      this.checkD1Upgrade();

      const locationTarget = this.checkExplicitUploadDestination();
      /* 恢复偏好；显式定位不应用可能遮住目标的旧筛选。 */
      try {
        this.sort      = localStorage.getItem('sort') || this.sort;
        if (!locationTarget) {
          this.filter   = localStorage.getItem('filter') || this.filter;
          this.fileType = localStorage.getItem('fileType') || this.fileType;
          this.storage  = localStorage.getItem('storage') || this.storage;
          this.folderPath = this.normalizeFolderPath(localStorage.getItem('adminFolderPath') || '');
        }
      } catch (e) {}
      this.applyScopedFileRoute();
      if (locationTarget) {
        this.search = '';
        this._explicitFileQuery = false;
      }

      /* 展开态必须在 loadFolders 之前恢复：loadFolders 成功后会用 pruneExpanded
         按实际目录清单裁剪展开键，若此刻尚未载入，就会把全部键清空。 */
      this.restoreExpanded();
      if (this.folderPath) this.autoExpandAncestors(this.folderPath);

      await this.refresh();
    },
    ...window.KVaultAdminFiles.treeMethods,
    ...window.KVaultAdminStorage.usage,

    async runTransferAction(action, id) {
      const applied = await window.KVaultTransferCenter?.[action]?.(id);
      if (applied === false) this.showToast('操作未执行，请查看任务的最新状态。', 'info');
    },
    subscribeTransfers() {
      const center = window.KVaultTransferCenter;
      if (!center?.subscribe) return;
      this._unsubscribeTransfers = center.subscribe((rows, change) => {
        this.transferLiveRows = rows;
        if (!change?.local || !['begin','finish'].includes(change.type) || !change.row) return;
        if (change.type === 'finish' && this.activeSection !== 'transfers') this.transferUnseen = true;
        // One short notice for a synchronous batch (including immediate browser handoff).
        // Never steal scroll/focus, and never announce progress, replay or another tab's storage events.
        if (!this._pendingTransferNotes) this._pendingTransferNotes = new Map();
        this._pendingTransferNotes.set(change.row.id, { type:change.type, row:change.row });
        if (!this._transferNoteDelay) this._transferNoteDelay = setTimeout(() => this.flushTransferNotes(), 120);
      });
    },
    flushTransferNotes() {
      this._transferNoteDelay = null;
      const notes = [...(this._pendingTransferNotes?.values() || [])];
      this._pendingTransferNotes?.clear();
      if (!notes.length) return;
      const counts = new Map();
      for (const {type, row} of notes) {
        const label = type === 'begin' ? (row.status === 'queued' ? '已加入队列' : '已开始') : this.transferStatusLabel(row.status);
        counts.set(label, (counts.get(label) || 0) + 1);
      }
      const {row} = notes[0];
      const text = notes.length === 1
        ? this.transferKindLabel(row.kind) + [...counts.keys()][0] + '：' + row.name
        : [...counts].map(([label,n]) => n + ' 项' + label).join('，');
      this.transferAnnouncement = text;
      if (this.activeSection !== 'transfers') {
        this.transferNotice = text;
        this.releaseTransferNotice();
      }
    },
    holdTransferNotice() { clearTimeout(this._transferNoticeEnd); this._noticeFocused = true; },
    releaseTransferNotice(event) {
      if (event?.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      if (event) this._noticeFocused = false;
      clearTimeout(this._transferNoticeEnd);
      if (!this._noticeFocused) this._transferNoticeEnd = setTimeout(() => this.dismissTransferNotice(), 7000);
    },
    openTransferNotice() {
      this.goSection('transfers');
      this.$nextTick(() => this.$refs.transferHeading?.focus({ preventScroll:true }));
    },
    dismissTransferNotice() {
      this._noticeFocused = false;
      clearTimeout(this._transferNoticeEnd);
      this.transferNotice = '';
    },
    loadTransferRecords(event) {
      if (this.activeSection !== 'transfers' || !this.transferHistoryEnabled) return;
      const store = /** @type {Window & ClassicAdminExtensions} */ (window).KVaultTransferRecords;
      if (event?.type === 'storage' && event.key && !event.key.startsWith(store?.prefix || 'kvault:transfer:')) return;
      try {
        this.transferRecords = store.list();
        this.transferRecordsError = false;
      } catch {
        this.transferRecordsError = true;
      }
    },

    /** @param {boolean} [force] @returns {Promise<void>} */
    async loadDeploymentVersion(force = false) {
      if (!this.deploymentVersionReady || this.deploymentVersionModuleLoading) return;
      if (this.deploymentVersionPilot) return this.deploymentVersionPilot.load(force);
      if (!force && Date.now() < this.deploymentVersionModuleRetryAt) return;
      // The classic entry still mounts synchronously. Only the authenticated
      // system panel loads this controller; navigation and other reads never wait.
      this.deploymentVersionModuleLoading = true;
      this.deploymentVersionModuleRetryAt = 0;
      try {
        const { createDeploymentVersion } = await import('./admin-deployment-version.js');
        this.deploymentVersionPilot = createDeploymentVersion({
          reactive: Vue.reactive,
          read: () => KVault.fetchJSON('/api/manage/version'),
          now: Date.now,
        });
      } catch {
        this.deploymentVersionModuleRetryAt = Date.now() + 30000;
      } finally {
        this.deploymentVersionModuleLoading = false;
      }
      if (this.deploymentVersionReady && this.deploymentVersionPilot) return this.deploymentVersionPilot.load(force);
    },

    /* ================= 板块分页导航（dock） ================= */
    /* 从真实路径末段取板块名；旧存储与接入入口保留兼容。
       非 /admin/* 的路径（如直接开 /admin.html）与未知段一律回落 'files'，
       由 mounted 里的 replaceState 一次性规范化成 /admin/<section>。 */
    sectionFromPath(path = location.pathname) {
      return adminSectionFromPath(path);
    },
    /** @param {string} [path] @returns {string} Original aliases still lead directly to the associated settings group. */
    legacySettingsHash(path = location.pathname) {
      return /^\/admin\/(storage|access)\/?$/.test(path) ? '#'+window.KVaultSettingsGroups.fromRoute(path,'')+'-settings' : '';
    },
    revealStorageSettings() {
      if (this.activeSection !== 'system' || location.hash !== STORAGE_SETTINGS_HASH) return;
      this.$nextTick(() => {
        if (this.activeSection === 'system' && location.hash === STORAGE_SETTINGS_HASH) {
          document.getElementById('storage-settings')?.scrollIntoView({ block: 'start' });
        }
      });
    },
    /* 切板块唯一入口：改状态 + 写路径 + 触发进入钩子。
       同一板块重复点击直接返回，避免在浏览器历史里堆栈。
       用真实路径（非 hash）是为了去掉锚点滚动与历史污染带来的卡顿。 */
    workspaceAdminHref(name, href) {
      return workspace ? workspace.adminHref(name, href) : href;
    },
    navigateWorkspaceAdmin(href) {
      if (!workspace) return false;
      if ((location.pathname + location.search + location.hash) !== href) workspace.navigate(href);
      return true;
    },
    async activateWorkspaceAdmin(route, historyReplay = false) {
      if (!workspace) return;
      const section = workspace.sectionOf(route), previousRoute = this._workspaceAdminRoute;
      const targetKey = route.url.pathname + route.url.search + route.url.hash;
      const changing = this.activeSection !== section;
      if (historyReplay) this.animateSectionSwitch = false;
      if (previousRoute === targetKey && !this._workspaceAdminInactive) {
        // Folder steps may return to the same last shell URL with different
        // native history state; restore the folder without restarting the view.
        const folder = history.state?.kvaultFileFolder;
        if (section === 'files' && this._fileListingStarted && typeof folder === 'string' && folder !== this.folderPath) {
          this.restoreFileFolderHistory(folder);
        }
        return;
      }
      this._workspaceAdminRoute = targetKey;
      this._workspaceAdminInactive = false;
      if (this.activeSection === 'system' && changing) this.leaveSettingsGroup();
      if (this.activeSection === 'shares' && changing) this.clearCollectSecret();
      if (changing) {
        KVaultQuickLook.close();
        this.closeAccessSheet();
        this.openMenu = null;
        this._clearSettingsEntering();
        this.animateSectionSwitch = Boolean(previousRoute) && !historyReplay;
      }
      this.activeSection = section;
      if (section === 'shares') this.readCollectShareRoute();
      if (section === 'files' && this._fileListingStarted) {
        this.applyScopedFileRoute();
        this.restoreFileFolderHistory(history.state?.kvaultFileFolder);
        const target = this.checkExplicitUploadDestination();
        if (target) {
          // Explicit destinations take precedence over an old library query.
          this.libraryCategory = '';
          this.search = '';
          this._explicitFileQuery = false;
          this._temporaryFileFilters = true;
          this.fileType = this.filter = this.storage = 'all';
          await this.refresh();
          return;
        }
      }
      if (this.fileWorkspaceAuth === 'ready') await this.onSectionEnter(section);
      else await this.initializeFileWorkspace();
    },
    deactivateWorkspaceAdmin() {
      if (!workspace) return;
      this._workspaceAdminInactive = true;
      this.clearCollectSecret();
      if (this.activeSection === 'system') this.leaveSettingsGroup();
      this.closeAccessSheet();
      this.openMenu = null;
      this.closeFileActions?.();
      if (this.$refs.adminUploadDialog?.open) this.closeAdminUpload();
      KVaultQuickLook.close();
    },
    goSection(name, href = null) {
      if (name === 'access') name = 'system';
      if (!FILE_SUB_SECTIONS.includes(name) && !SECTION_ORDER.includes(name)) name = 'files';
      if (workspace) {
        const target = href || (name === 'shares' ? this.collectTabHref(this.shareTab) : null);
        return this.navigateWorkspaceAdmin(this.workspaceAdminHref(name, target));
      }
      if (this.activeSection === name) return;
      if (this.activeSection === 'system') this.leaveSettingsGroup();
      if (this.activeSection === 'shares') this.clearCollectSecret();
      this.animateSectionSwitch = true;
      this.activeSection = name;
      try { history.pushState(null, '', href || (name === 'shares' ? this.collectTabHref(this.shareTab) : '/admin/' + name)); }
      catch (e) { /* 极端环境下 pushState 不可用：状态照切，只是地址栏不同步 */ }
      KVaultQuickLook.close();
      this.openMenu = null;
      this.closeAccessSheet();
      this._clearSettingsEntering();
      window.scrollTo(0, 0);
      if (name === 'files' && this._fileListingStarted && this.checkExplicitUploadDestination()) {
        this.refresh();
      } else this.onSectionEnter(name);
    },
    /* 进入板块时的按需加载：每个板块只在进入时拉自己的数据，
       避免首屏把各板块的接口一次性打满。 */
    onSectionEnter(name) {
      if (this.fileWorkspaceAuth !== 'ready') return;
      if (name === 'files') {
        if (!this._fileListingStarted) return this.initializeFileListing();
        if (this._workspaceFilesDirty) {
          this._workspaceFilesDirty = false;
          return this.refresh();
        }
        this.queueScopedFileList();
        return;
      }
      if (name === 'shares') {
        this.shareFilter = 'all';
        this.shareSearch = '';
        this.shareBundleSearch = '';
        this.loadShares();
        this.loadShareBundles();
        if (this.shareTab === 'collect') this.activateCollectPanel();
      } else if (name === 'trash') {
        this.loadTrash();
      } else if (name === 'transfers') {
        this.transferUnseen = false;
        this.dismissTransferNotice();
        this.loadTransferRecords();
      } else if (name === 'system') {
        return this.enterSettingsGroup();
      }
    },
    ...window.KVaultAdminBrand.dockMethods,
    ...window.KVaultAdminFiles.actionMethods,
    copyText(t) {
      /* 能力检测、Promise 兜底、execCommand 降级统一由共享层处理 */
      KVault.copy(t);
    },
    ...window.KVaultAdminFiles.previewMethods,
    ...window.KVaultAdminAccess.sheetMethods,
    /* ================= 上传设置（访客上传） ================= */
    _isSettingsGroupVisible(key) {
      if (key === 'settings' || key === 'thumb') return this.activeSection === 'system';
      if (key === 'airdrop' || key === 'airdropStats') return this.activeSection === 'system' && this.settingsGroup === 'security';
      return false;
    },
    _clearSettingsEntering() {
      const enterTimers = this._settingsEnterTimers;
      if (enterTimers) {
        Object.keys(enterTimers).forEach((k) => {
          clearTimeout(enterTimers[k]);
          delete enterTimers[k];
        });
      }
      Object.values(this.settingsLoadState).forEach((st) => { st.entering = false; });
    },
    _beginSettingsLoad(key) {
      const st = this.settingsLoadState[key];
      if (!st) return 0;
      const seqs = this._settingsLoadSeq || (this._settingsLoadSeq = Object.create(null));
      const seq = (seqs[key] || 0) + 1;
      seqs[key] = seq;

      const hintTimers = this._settingsHintTimers || (this._settingsHintTimers = Object.create(null));
      if (hintTimers[key]) {
        clearTimeout(hintTimers[key]);
        delete hintTimers[key];
      }

      if (st.loaded) {
        st.hintVisible = false;
        return seq;
      }

      st.hintVisible = false;
      hintTimers[key] = setTimeout(() => {
        delete hintTimers[key];
        if ((this._settingsLoadSeq?.[key] || 0) !== seq || st.loaded) return;
        st.hintVisible = true;
      }, SETTINGS_HINT_DELAY_MS);
      return seq;
    },
    _endSettingsLoad(key, seq, succeeded = true) {
      const st = this.settingsLoadState[key];
      if (!st) return;
      const isLatest = (this._settingsLoadSeq?.[key] || 0) === seq;
      const wasLoaded = st.loaded;
      if (succeeded) st.loaded = true;
      if (!isLatest) {
        if (succeeded) {
          const hintTimers = this._settingsHintTimers;
          if (hintTimers && hintTimers[key]) {
            clearTimeout(hintTimers[key]);
            delete hintTimers[key];
          }
          st.hintVisible = false;
        }
        return;
      }

      const hintTimers = this._settingsHintTimers;
      if (hintTimers && hintTimers[key]) {
        clearTimeout(hintTimers[key]);
        delete hintTimers[key];
      }

      const showedHint = st.hintVisible;
      st.hintVisible = false;

      if (!wasLoaded && showedHint && this._isSettingsGroupVisible(key) && !this._prefersReducedMotion()) {
        const enterTimers = this._settingsEnterTimers || (this._settingsEnterTimers = Object.create(null));
        if (enterTimers[key]) clearTimeout(enterTimers[key]);
        st.entering = true;
        enterTimers[key] = setTimeout(() => {
          delete enterTimers[key];
          st.entering = false;
        }, SETTINGS_ENTER_ANIM_MS + 40);
      }
    },
    ...window.KVaultAdminAirdrop.methods,
    async readSettingsForView() {
      const res = await fetch('/api/manage/settings', { credentials: 'include' });
      return { ok: res.ok, data: await res.json() };
    },

    /** Apply only a visible group's portion of the aggregated response; a departed group's read cannot write over new edits.
     * @param {Promise<{ok:boolean,data:object}>} [read] @param {string} [id] @param {number} [visit] @returns {Promise<boolean>} */
    async loadSettings(read = this.readSettingsForView(), id, visit) {
      const loadSeq = this._beginSettingsLoad('settings');
      this.settingsLoading = true;
      let loadedOk = false;
      try {
        const { ok, data } = await read;
        if (!ok) throw new Error(KVault.errorMessage(data, '读取设置失败'));
        if ((this._settingsLoadSeq?.settings || 0) !== loadSeq || (visit !== undefined && this._groupVisit !== visit)) return false;
        if (!id) this.applySettingsView(data);
        else for (const key of ({
          security:['guest','session','hotlink','airdrop'], storage:['thumb','download'],
          services:['webdav','mcp'], site:['branding','show','office'], maintenance:['storage']
        })[id] || []) {
          // Never overwrite an unsaved draft or an in-flight save, including edits made just before a group switch.
          if (this[key+'Dirty'] || this[key+'Saving'] || this._cfgSaveInFlight?.[key]) continue;
          if (key === 'airdrop') this.applyAirdropView(data);
          else if (key === 'thumb') this.applyThumbView(data);
          else this.applySettingsView(data, key);
        }
        loadedOk = true;
      } catch (e) {
        if (visit === undefined || this._groupVisit === visit) this.showToast(e.message || '读取设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.settings || 0) === loadSeq) this.settingsLoading = false;
        this._endSettingsLoad('settings', loadSeq, loadedOk);
      }
      return loadedOk;
    },

    /* 把后端返回的视图铺进表单：字节 → MB 便于填写 */
    applySettingsView(data, group) {
      window.KVaultAdminStorage.applyUploadView.call(this, data, group);
      if (!group || group === 'webdav') window.KVaultAdminAccess.applyWebdavView.call(this, data);
      if (!group || group === 'branding') {
        window.KVaultAdminBrand.applySettingsView.call(this, data);
      }
      if (!group || group === 'mcp') window.KVaultAdminAccess.applyMcpView.call(this, data);
      window.KVaultAdminStorage.applyShowView.call(this, data, group);
      if (!group || group === 'session') {
        const session = data.session || {};
        const sessionBase = data.sessionEnvBaseline || {};
        this.sessionSource = session.source === 'kv' ? 'kv' : 'env';
        this.sessionEnvBaseline = {
          rememberHours: Number(sessionBase.rememberHours) || 24
        };
        this.sessionForm = {
          rememberHours: Number(session.rememberHours) || this.sessionEnvBaseline.rememberHours
        };
        this.cfgSnapshots.session = this.settingsDraft('session');
      }
      window.KVaultAdminStorage.applyHotlinkView.call(this, data, group);
    },

    /* ================= 设置项即点即生效（自动保存） ================= */
    scheduleAutoSave(key) {
      if (!this._cfgSaveTimers) this._cfgSaveTimers = {};
      clearTimeout(this._cfgSaveTimers[key]);
      this._cfgSaveTimers[key] = setTimeout(() => {
        this.flushAutoSave(key);
      }, 650);
    },

    settingsDraft(key) {
      return JSON.stringify(this[key + 'Form']);
    },

    applyAutoSaveResult(key, submitted, data) {
      const draft = this.settingsDraft(key);
      if (key === 'thumb') this.applyThumbView(data);
      else if (key === 'airdrop') this.applyAirdropView(data);
      else this.applySettingsView(data, key);

      if (draft !== submitted) {
        this[key + 'Form'] = JSON.parse(draft);
      }
      return true;
    },

    async flushAutoSave(key) {
      clearTimeout(this._cfgSaveTimers?.[key]);
      if (this._cfgSaveTimers) delete this._cfgSaveTimers[key];
      if (!this._cfgSaveInFlight) this._cfgSaveInFlight = {};
      if (this._cfgSaveInFlight[key] || !this[key + 'Dirty']) return;

      const save = {
        guest: this.saveGuestSettings,
        storage: this.saveStorageSettings,
        thumb: this.saveThumbSettings,
        airdrop: this.saveAirdropSettings,
        branding: this.saveBrandingSettings,
        show: this.saveShowSettings,
        session: this.saveSessionSettings
      }[key];
      this._cfgSaveInFlight[key] = true;
      try {
        while (this[key + 'Dirty']) {
          const submitted = this.settingsDraft(key);
          this.cfgSaveFailed[key] = !(await save.call(this, submitted));
          if (this.settingsDraft(key) === submitted || !this[key + 'Dirty']) break;
        }
      } finally {
        delete this._cfgSaveInFlight[key];
      }
    },

    ...window.KVaultAdminStorage.uploadAndShowSettings,

    ...window.KVaultAdminAccess.serviceMethods,
    ...window.KVaultAdminStorage.thumbAndHotlink,
    ...window.KVaultAdminBrand.methods,
    async saveSessionSettings(submitted) {
      const hours = Number(this.sessionForm.rememberHours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 8760) {
        this.showToast('登录态保持时间需为 1 ~ 8760 小时之间的整数', 'error');
        return;
      }
      this.sessionSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: { rememberHours: hours } })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('session', submitted, data);
        this.showToast('登录态保持时间已保存（新登录生效）', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.sessionSaving = false;
      }
    },

    async resetSessionSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的登录态保持时间，恢复为环境变量配置（或默认的 1 天）。确定继续吗？',
        '恢复默认登录态保持时间'
      );
      if (!ok) return;

      this.sessionSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=session', {
          method: 'DELETE',
          credentials: 'include'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复失败'));
        this.applySettingsView(data, 'session');
        this.showToast('已恢复为默认登录态保持时间', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复失败', 'error');
      } finally {
        this.sessionSaving = false;
      }
    },

    ...window.KVaultAdminStorage.downloadAndShow,

    ...window.KVaultAdminAccess.tokenMethods,
    ...window.KVaultAdminShares.methods,

    /* ================= 状态 / 退出 ================= */
    async checkStatus() {
      this.statusChecking = true;
      try {
        const r = await fetch('/api/status', { credentials: 'include' }).then(r => r.json());
        this.status = Object.assign({}, this.status, r, { github: r.github || this.status.github });

        const row = (k, n, i) => {
          const s = this.status[k] || {};
          const ok = s.connected;
          const color = this.dot(k);
          const shape = this.statusIcon(k);
          return `<div style="display:flex;align-items:center;gap:9px;padding:7px 0;border-bottom:1px solid var(--glass-border-ice);">
            <i class="${i}" style="width:18px;text-align:center;color:${color};font-size:.85rem"></i>
            <b style="font-size:.84rem;min-width:88px">${n}</b>
            <span style="color:${color};font-size:.8rem;font-weight:700;display:inline-flex;align-items:center;gap:5px">
              <i class="fas ${shape}" style="font-size:.7rem"></i>${ok ? '已连接' : (this.unconf(s) ? '未配置' : '异常')}
            </span>
            <span style="margin-left:auto;color:var(--text-muted);font-size:.75rem;text-align:right">${this.escapeHtml(s.message || '')}</span>
          </div>`;
        };

        const html =
          row('telegram', 'Telegram', 'fab fa-telegram') +
          row('kv', 'KV 存储', 'fas fa-database') +
          row('r2', 'Cloudflare R2', 'fas fa-cloud') +
          row('s3', 'Amazon S3', 'fas fa-server') +
          row('discord', 'Discord', 'fab fa-discord') +
          row('huggingface', 'HuggingFace', 'fas fa-robot') +
          row('github', 'GitHub', 'fab fa-github');

        this.showInfo('系统连接状态', html);
      } catch (e) {
        this.showToast('检查状态失败', 'error');
      } finally {
        this.statusChecking = false;
      }
    },

    goHome() { if (workspace) workspace.goHome(); else location.href = '/'; },

    async loadPasskeys() {
      const seq = this._passkeyReadSeq = (this._passkeyReadSeq || 0) + 1;
      this.passkeyBusy = true;
      this.passkeyError = '';
      try {
        const data = await KVaultPasskey.list();
        if (this._passkeyReadSeq !== seq) return;
        if (!Array.isArray(data.credentials)) throw new Error('Passkey 列表格式无效');
        this.passkeys = data.credentials;
        this.passkeysLoaded = true;
        this.passkeyRp = data.rpID;
      } catch (error) {
        if (this._passkeyReadSeq === seq) this.passkeyError = error.message;
      } finally {
        if (this._passkeyReadSeq === seq) this.passkeyBusy = false;
      }
    },

    async addPasskey() {
      if (this.passkeyBusy || !this.passkeyLabel) return;
      this.passkeyBusy = true;
      try {
        await KVaultPasskey.register(this.passkeyLabel);
        this.passkeyLabel = '';
        await this.loadPasskeys();
      } catch (error) {
        if (error.name !== 'AbortError') this.showToast(error.message, 'error');
      } finally {
        this.passkeyBusy = false;
      }
    },

    async removePasskey(id) {
      if (this.passkeyBusy || !await this.askConfirm(
        '撤销此 Passkey 并退出使用它登录的会话？', '撤销 Passkey', true, '确认撤销'
      )) return;
      this.passkeyBusy = true;
      try {
        const result = await KVaultPasskey.revoke(id);
        if (result.signedOut) {
          location.replace('/login.html?redirect=' + encodeURIComponent(this.settingsHref('security')));
          return;
        }
        await this.loadPasskeys();
      } catch (error) {
        if (error.name !== 'AbortError') this.showToast(error.message, 'error');
      } finally {
        this.passkeyBusy = false;
      }
    },

    ...window.KVaultAdminAccess.stepUpMethods,
    async logout() {
      const ok = await this.askConfirm('确定要退出当前登录状态吗？', '退出登录', false);
      if (!ok) return;
      try {
        const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
        if (!response.ok) throw new Error('退出失败');
        this.transferHistoryEnabled = false;
        window.KVaultTransferCenter?.setHistoryEnabled(false);
        this.transferRecords = [];
        this.transferLiveRows = [];
        this.dismissTransferNotice();
        sessionStorage.clear();
        this.showToast('已退出登录', 'success');
        setTimeout(() => location.replace('/login.html'), 300);
      } catch (e) {
        this.showToast('退出失败', 'error');
      }
    }
  },

  async mounted() {
    Object.assign(this.cfgSnapshots, {
      guest: this.settingsDraft('guest'),
      thumb: JSON.stringify(this.thumbForm),
      airdrop: JSON.stringify(this.airdropForm),
      branding: JSON.stringify(this.brandingForm),
      show: JSON.stringify(this.showForm),
      session: JSON.stringify(this.sessionForm)
    });

    /* 主题：无显式偏好时跟随系统（HIG 要求） */
    if (workspace) this.currentTheme = document.documentElement.dataset.theme || 'light';
    else try {
      const saved = localStorage.getItem('theme');
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      this.currentTheme = saved || (mq.matches ? 'dark' : 'light');
    } catch (e) {
      this.currentTheme = 'light';
    }
    if (!workspace) document.documentElement.setAttribute('data-theme', this.currentTheme);

    /* 系统深浅色切换时同步（仅在用户未手动覆盖时） */
    if (!workspace) try {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      this._schemeHandler = (e) => {
        let hasPref = false;
        try { hasPref = !!localStorage.getItem('theme'); } catch (err) {}
        if (hasPref) return;
        this.currentTheme = e.matches ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', this.currentTheme);
      };
      mq.addEventListener('change', this._schemeHandler);
    } catch (e) {}

    /* 性能分级说明：不再做硬件自动检测。
       原先这里按 hardwareConcurrency / deviceMemory / saveData 自动打上
       data-perf="low"，但那套判据误判率很高（deviceMemory 只有 Chromium 支持，
       cores <= 2 在中端机上也会命中），结果是不少设备被动失去全部动效。
       现在一律不降级 —— 只有用户在设置里主动关掉「灵动引擎」时才切到低性能模式，
       即 data-perf 的写入点只保留 index.html 的 applyPerfMode()。 */

    /* ==== 首屏入场编排 ==== */
    const bootDelay = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) ? 60 : 780;
    setTimeout(() => {
      this.booted = true;
      /* 兜底：直接给 #app 写上 is-booted。
         全站首屏错峰动画都由 #app:not(.is-booted) 门控。实测 booted 从未置位
         （轮询 4s 始终查不到 is-booted），门控等于永久打开 —— 于是 riseIn 这类
         「从下方 16px 升起」的首屏动画，会在每次切目录时被新卡片反复重播，
         这正是切目录抽搐的根因。这里直接操作 DOM class，绕开响应式，
         保证门控一定关得上。 */
      const appEl = document.getElementById(workspace ? 'admin-app' : 'app');
      if (appEl) appEl.classList.add('is-booted');
    }, bootDelay);

    /* 点击空白关闭下拉菜单 */
    this._closeMenusHandler = () => { this.openMenu = null; };
    document.addEventListener('click', this._closeMenusHandler);

    /* 键盘：Esc 关闭弹层（按层级从前往后）。
       板块本身不响应 Esc —— 它是页面结构，不是浮层。 */
    this._escHandler = (e) => {
      if (workspace && !['files','settings'].includes(workspace.getRoute().view)) return;
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (this.accessSheet) { this.closeAccessSheet(); return; }
      if (this.qrVisible) { this.qrVisible = false; return; }
      if (this.bundleVisible) { this.closeBundleShare(); return; }
      if (this.moveVisible) { this.closeMovePicker(); return; }
      if (this.dialog.visible) { this.dialogCancel(); return; }
      if (this.openMenu) { this.openMenu = null; return; }
      if (this.filterSheetOpen && this.activeSection === 'files') { this.setFileFiltersOpen(false); return; }
      if (this.activeSection === 'files' && (this.longPressActive || this.selectedCount)) this.clearSelection();
    };
    document.addEventListener('keydown', this._escHandler);

    /* ===== 板块分页：真实路径同步 =====
       /admin/<section> 是「可刷新 / 可分享 / 可前进后退」的唯一入口。
       初始以路径为准；/admin（裸路径）与 /admin.html（旧入口）都会被
       replaceState 规范化到 /admin/<section>，且不留额外历史记录。 */
    this.subscribeTransfers();
    window.addEventListener('storage', this.loadTransferRecords);
    window.addEventListener('pageshow', this.loadTransferRecords);
    window.addEventListener('pagehide', this.clearCollectSecret);
    window.addEventListener('pagehide', this.pauseGlobalConsistency);
    if (workspace) {
      this._noteWorkspacePublish = () => {
        this._workspaceFilesDirty = true;
        if (this.activeSection === 'files' && !this._workspaceAdminInactive && workspace.getRoute().view === 'files') {
          this.onSectionEnter('files');
        }
      };
      window.addEventListener('kvault:upload-published',this._noteWorkspacePublish);
      return;
    }
    if (this.activeSection === 'files') this.search = new URLSearchParams(location.search).get('q') || '';
    if (this.activeSection === 'shares') this.readCollectShareRoute();
    const initialHash = this.legacySettingsHash() || location.hash;
    try { history.replaceState(null, '', '/admin/' + this.activeSection + location.search + initialHash); } catch (e) { /* noop */ }
    // Privileged section loading only starts after the administrative session is confirmed.
    /* pushState 不触发 hashchange，历史回退走 popstate */
    this._popHandler = (event) => {
      const s = this.sectionFromPath();
      const settingsHash = this.legacySettingsHash();
      if (settingsHash) {
        try { history.replaceState(null, '', '/admin/system' + location.search + settingsHash); } catch (e) { /* noop */ }
      }
      if (s === 'shares') this.readCollectShareRoute();
      else if (this.activeSection === 'shares') this.clearCollectSecret();
      if (s !== this.activeSection) {
        if (this.activeSection === 'system') this.leaveSettingsGroup();
        this.animateSectionSwitch = false;
        this.activeSection = s;
        KVaultQuickLook.close();
        this.openMenu = null;
        this.closeAccessSheet();
        this._clearSettingsEntering();
        window.scrollTo(0, 0);
        this.onSectionEnter(s);
      } else if (s === 'system') {
        this.enterSettingsGroup();
      }
      if (s === 'files') {
        this.restoreFileFolderHistory(event.state?.kvaultFileFolder);
        this.applyScopedFileRoute();
        const target = this.checkExplicitUploadDestination();
        if (target && this.fileWorkspaceAuth === 'ready' && this._fileListingStarted) this.refresh();
        else this.queueScopedFileList();
      }
      this.revealStorageSettings();
    };
    window.addEventListener('popstate', this._popHandler);
    this._settingsHashHandler = () => {
      if (this.activeSection === 'system' && this.settingsGroup !== window.KVaultSettingsGroups.fromRoute(location.pathname, location.hash)) {
        this.enterSettingsGroup();
      }
    };
    window.addEventListener('hashchange', this._settingsHashHandler);

    await this.initializeFileWorkspace();
  },

  beforeUnmount() {
    this.pauseGlobalConsistency();
    this.cancelConsistency();
    this._d1UpgradeStopped = true;
    clearTimeout(this._d1UpgradeTimer);
    this.cancelCardPress();
    clearTimeout(this._scopedFileTimer);
    this._detachDragPointer?.();
    document.removeEventListener('click', this._closeMenusHandler);
    document.removeEventListener('keydown', this._escHandler);
    window.removeEventListener('popstate', this._popHandler);
    window.removeEventListener('hashchange', this._settingsHashHandler);
    this._unsubscribeTransfers?.();
    clearTimeout(this._transferNoteDelay);
    this.dismissTransferNotice();
    window.removeEventListener('storage', this.loadTransferRecords);
    window.removeEventListener('pageshow', this.loadTransferRecords);
    if (this._noteWorkspacePublish) window.removeEventListener('kvault:upload-published', this._noteWorkspacePublish);
    window.removeEventListener('pagehide', this.clearCollectSecret);
    window.removeEventListener('pagehide', this.pauseGlobalConsistency);
    if (this._stageLockTimer) { clearTimeout(this._stageLockTimer); this._stageLockTimer = null; }
    if (this._stageSettleRaf) { cancelAnimationFrame(this._stageSettleRaf); this._stageSettleRaf = 0; }
    if (this._stagePreRaf) { cancelAnimationFrame(this._stagePreRaf); this._stagePreRaf = 0; }
    if (this._settingsHintTimers) {
      Object.values(this._settingsHintTimers).forEach(clearTimeout);
      this._settingsHintTimers = null;
    }
    this._clearSettingsEntering();
    this.stageSettling = false;
    try {
      if (this._schemeHandler) {
        window.matchMedia('(prefers-color-scheme: dark)').removeEventListener('change', this._schemeHandler);
      }
    } catch (e) {}
    /* 解除同步状态订阅，避免组件销毁后回调仍改已卸载的响应式状态 */
    try { if (this._syncUnsub) this._syncUnsub(); } catch (e) {}
  },

  watch: {
    activeSection(next) {
      if (next !== 'system') { this.pauseGlobalConsistency(); this.cancelConsistency(); }
    },
    search() { this.resetFileQuerySelection(); this.syncExplicitFileQuery(); this.queueScopedFileList(); },
    searchScope() { this.resetFileQuerySelection(); this.syncExplicitFileQuery(); this.queueScopedFileList(); },
    folderPath() { this.queueScopedFileList(); },
    sort(v)      { try { localStorage.setItem('sort', v); } catch (e) {} },
    filter(v)    { this.resetFileQuerySelection(); try { if (!this._temporaryFileFilters) localStorage.setItem('filter', v); } catch (e) {} },
    fileType(v)  { this.resetFileQuerySelection(); try { if (!this._temporaryFileFilters) localStorage.setItem('fileType', v); } catch (e) {} },
    storage(v)   { this.resetFileQuerySelection(); try { if (!this._temporaryFileFilters) localStorage.setItem('storage', v); } catch (e) {} },
    totalPages(total) {
      this.currentPage = Math.min(this.currentPage, total);
    },
    currentPage(v) {
      if (v > this.totalPages) this.currentPage = this.totalPages;
    }
  }
});
/** @type {Window & ClassicAdminExtensions} */ (window).KVaultControls?.installVue(__kvApp);
return __kvApp;
}
window.KVaultAdminWorkspace = {
  mount(host, workspace) { return createAdminApp(workspace).mount(host); }
};
if (typeof document === 'undefined' || !document.getElementById?.('workspace-entry')) {
  window.kvApp = createAdminApp().mount('#app');
}
