
/* ============ 展示层格式化器（避免每次调用都新建实例） ============ */
const TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
});
/* 删除的撤销窗口（同时用作撤销 Toast 的停留时长） */
const UNDO_MS = 8000;
/* 删除离场 / 兄弟补位 / 撤销恢复动画时长（毫秒）。与 design-system.css 里
   .vault-card.is-deleting / .is-restoring 的 animation-duration 保持一致。 */
const DELETE_ANIM_MS = 240;
const REFLOW_ANIM_MS = 280;
const RESTORE_ANIM_MS = 280;
const TRASH_PENDING_DELAY_MS = 80;
/* 选项加载过渡时长（毫秒）：复用删除过渡的 80ms 防闪屏延迟与 240ms 短促节奏，
   与 design-system.css 中 --dur-base 及 .is-settings-entering 保持一致。 */
const SETTINGS_HINT_DELAY_MS = TRASH_PENDING_DELAY_MS;
const SETTINGS_ENTER_ANIM_MS = DELETE_ANIM_MS;

/* ===== 目录树递归组件 =====
   与 index 的 folder-node 同构，但沿用 admin 的 .folder-tree-* 类名以复用现有样式；
   index 版无拖拽，这里额外把 dragover/dragleave/drop 透传给根组件，保持 admin
   「拖文件到目录行即移动」的既有能力。纯展示 + 事件冒泡，不持有任何业务状态。

   注意模板必须单根（<div> 包裹）—— 子层的 <transition name="tree-children">
   需要一个唯一根才能正确参与进出场；多根会报警且动画失效。 */
const folderNodeComponent = {
  name: 'folder-node',
  props: {
    node:        { type: Object, required: true },
    depth:       { type: Number, default: 0 },
    currentPath: { type: String, default: '' },
    expanded:    { type: Object, default: () => ({}) },
    dragTarget:  { type: String, default: null },
  },
  computed: {
    hasChildren() { return !!(this.node.children && this.node.children.length); },
    isExpanded()  { return !!this.expanded[this.node.path]; },
    isActive()    { return this.node.path === this.currentPath; },
    isDropTarget() { return this.dragTarget === this.node.path; },
  },
  methods: {
    onSelect() { this.$emit('select', this.node.path); },
    onToggle(e) {
      e.stopPropagation();
      if (!this.hasChildren) return;
      this.$emit('toggle', this.node.path);
    },
    onRename(e) { e.stopPropagation(); this.$emit('rename', this.node); },
    onMove(e)   { e.stopPropagation(); this.$emit('move', this.node); },
    onDelete(e) { e.stopPropagation(); this.$emit('delete', this.node); },
    onShare(e)  { e.stopPropagation(); this.$emit('share', this.node); },
    onDragOver()  { this.$emit('dragover-node', this.node.path); },
    onDragLeave() { this.$emit('dragleave-node'); },
    onDrop(e)     { e.preventDefault(); this.$emit('drop-node', this.node.path, e); },
  },
  template: `
    <div>
      <div class="folder-tree-row"
           :class="{ active: isActive, 'drop-target': isDropTarget }"
           :style="{ paddingLeft: (10 + depth * 16) + 'px' }"
           @click="onSelect"
           @dragover.prevent="onDragOver"
           @dragleave="onDragLeave"
           @drop.prevent="onDrop">
        <span class="folder-tree-arrow" :class="{ empty: !hasChildren }" @click="onToggle">
          <i v-if="hasChildren" class="fas fa-chevron-right"
             :style="{ transform: isExpanded ? 'rotate(90deg)' : 'none' }"></i>
        </span>
        <i class="fas folder-tree-icon"
           :class="(hasChildren && isExpanded) ? 'fa-folder-open' : 'fa-folder'"></i>
        <span class="folder-tree-name" :title="node.path">{{ node.name }}</span>
        <transition name="count">
          <span class="folder-tree-count" v-if="node.fileCount">{{ node.fileCount }}</span>
        </transition>
        <div class="folder-tree-acts">
          <button class="folder-tree-act" @click="onShare" title="分享此目录"><i class="fas fa-share-nodes"></i></button>
          <button class="folder-tree-act" @click="onMove" title="移动目录"><i class="fas fa-folder-tree"></i></button>
          <button class="folder-tree-act" @click="onRename" title="重命名"><i class="fas fa-pen"></i></button>
          <button class="folder-tree-act danger" @click="onDelete" title="删除目录"><i class="fas fa-trash"></i></button>
        </div>
      </div>

      <transition name="tree-children">
        <div class="tree-children" v-if="hasChildren && isExpanded">
          <div>
            <folder-node v-for="child in node.children" :key="child.path"
                         :node="child" :depth="depth + 1"
                         :current-path="currentPath" :expanded="expanded"
                         :drag-target="dragTarget"
                         @select="$emit('select', $event)"
                         @toggle="$emit('toggle', $event)"
                         @rename="$emit('rename', $event)"
                         @move="$emit('move', $event)"
                         @delete="$emit('delete', $event)"
                         @share="$emit('share', $event)"
                         @dragover-node="$emit('dragover-node', $event)"
                         @dragleave-node="$emit('dragleave-node')"
                         @drop-node="(p, ev) => $emit('drop-node', p, ev)"></folder-node>
          </div>
        </div>
      </transition>
    </div>
  `,
};

/* Dock 顺序同时用于后台路径和滑动指示器格位。 */
const SECTION_ORDER = ['files', 'shares', 'system', 'transfers'];
const STORAGE_SETTINGS_HASH = '#storage-settings';
const ADMIN_VIEW_MODE_KEY = 'adminViewMode';

function initialAdminViewMode() {
  // The keyed view and its toggle must mount in the same mode, before any auth/network reads.
  try { return localStorage.getItem(ADMIN_VIEW_MODE_KEY) === 'list' ? 'list' : 'grid'; }
  catch { return 'grid'; }
}

const TRANSFER_KINDS = { upload: '上传', download: '下载', move: '移动', airdrop: '隔空投送' };
const TRANSFER_STATES = {
  queued: ['排队中', 'info'], running: ['进行中', 'info'], paused: ['已暂停', 'warn'],
  done: ['已完成', 'success'], failed: ['失败', 'error'], cancelled: ['已取消', 'warn'],
  'handed-off': ['已交给浏览器', 'info'], unknown: ['待确认', 'warn'],
};
function transferGroup(status) {
  if (['queued', 'running', 'paused'].includes(status)) return 'active';
  return ['done', 'handed-off', 'cancelled'].includes(status) ? 'ended' : 'attention';
}

const FILE_SUB_SECTIONS = ['trash'];
const DOCK_SLOT_BY_SECTION = Object.fromEntries(SECTION_ORDER.map((section, index) => [section, index]));

function adminSectionFromPath(path) {
  const seg = String(path || '').split('/').filter(Boolean).pop() || '';
  if (seg === 'access' || seg === 'storage') return 'system';
  return FILE_SUB_SECTIONS.includes(seg) || SECTION_ORDER.includes(seg) ? seg : 'files';
}


/* 长按判定阈值（毫秒）。450~500ms 是移动端长按的常见区间：
   短于 400ms 会与「点按」混淆，长于 600ms 用户会以为没反应。 */
const LONG_PRESS_MS = 380;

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

// DOM-only tickets: a cancelled animation from an older open cycle cannot close a reopened dialog.
const fileDialogExits = new WeakMap();
const __kvApp = Vue.createApp({
  mixins: [window.KVaultCollectAdmin, window.KVaultAdminUpload],
  components: {
    'folder-node': folderNodeComponent,
    'q-tip': qTipComponent,
  },
  data() { return {
    currentTheme: 'light',
    baseURL: location.origin,

    /* 视图切换锁高：true 时 .view-stage 带 min-height（值由 --stage-lock-h
       提供）。见 lockStageHeight 的说明。 */
    stageLocking: false,
    /* 解锁沉降：锁高移除时若新内容更矮，把 min-height 从旧锁定高度渐变到
       新内容高度（见 unlockStageHeight 与 .view-stage.is-settling）。
       必须走响应式绑定：手动 classList.add 会被 patchClass 冲掉
       （同 is-booted 的坑，见其注释）。 */
    stageSettling: false,

    /* ===== 板块分页（dock 导航） =====
       activeSection 是唯一真源；URL 路径 /admin/<section> 与之双向同步
       （见 goSection / mounted）。
       dockDrag 是滑动指示器的跟手拖拽状态，pos 以「格」为单位（可为小数）。 */
    activeSection: adminSectionFromPath(location.pathname),
    deploymentVersion: null,
    deploymentVersionReady: false,
    deploymentVersionBusy: false,
    deploymentVersionFailed: false,
    deploymentVersionRecheckAt: 0,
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
    tokenStepUpRequired: false,
    trashItems: [],
    trashChecked: [],
    trashNext: null,
    trashLoadOffset: 0,
    trashLoading: false,
    trashError: '',
    trashPurgeResult: null,
    trashBusyMessage: '',
    trashBusy: false,
    transferRecords: [],
    transferRecordsError: false,
    transferFilter: 'all', transferKind: 'all', transferLiveRows: [], transferUnseen: false,
    transferNotice: '', transferAnnouncement: '', transferHistoryEnabled: false,
    transferCenterAvailable: Boolean(window.KVaultTransferCenter?.subscribe),
    dockDrag: { active:false, lock:'', x0:0, y0:0, pos0:0, pos:0, from:-1, to:-1, moved:false, pointerId:-1, el:null },

    /* ===== 动效状态 ===== */
    booted: false,
    viewTransition: 'view-forward',
    /* 导航序号：只在「真实目录导航」时 +1（进入子目录、返回上级/根目录、
       删除当前目录回父级），编进视图分支 key（'grid:'+navSeq / 'list:'+navSeq）
       驱动 <transition> 换 key 重挂载 → 触发方向感知转场。
       翻页 / 搜索 / 筛选 / 排序 / 重命名当前目录都不动它 —— 分支 key 不变，
       分支不重挂载，内容按 :key 原地更新，零转场、零位移。 */
    navSeq: 0,
    statusChecking: false,

    /* ===== 同步状态点（黄=同步中 / 绿=已同步 / 红=失败）=====
       状态机与重试逻辑在共享层 KVault.createSyncTracker()，页面只做绑定。
       追踪范围：目录的新建/重命名/删除（写操作）。读操作不驱动状态点；
       写请求成功后黄点保持，绿点由 syncVerifier 拿到确切 KV 证据后点亮。 */
    syncState: 'idle',
    syncDetail: { attempts: 0, lastError: null },
    syncTracker: null,

    files: [], folders: [], nextCursor: null, total: 0, loadingMore: false,
    /* 删除请求中 / 离场 / 撤销恢复的动画标记（存条目 name，文件夹为 dir:<path>）。
       列表刻意不用 transition-group（见 <style> 里「目录切换改回原地换内容」注释），
       动画由类标记 + 本地移除后的 WAAPI FLIP 驱动：请求中挂 is-trashing，确认后播
       is-deleting 离场，离场结束立刻本地移除并清标记（杜绝接口未归时的闪回）同时
       令兄弟节点 FLIP 补位；撤销时先挂 is-restoring 再落地数据。 */
    trashingNames: [], deletingNames: [], restoringNames: [],
    loadError: '', folderLoadError: '',
    fileWorkspaceAuth: 'pending', fileListReady: false, folderListReady: false,
    fileWorkspaceRevealed: false,
    d1Upgrade: null, d1UpgradeBusy: false, d1UpgradeLocatorResult: '',

    search: '', searchScope: 'folder', currentPage: 1, pageSize: 24,
    /* 搜索框是否展开：默认收起为一个图标（工具栏要压成一行） */
    sort: 'dateDesc', filter: 'all', fileType: 'all', storage: 'all', viewMode: initialAdminViewMode(),

    folderPath: '', folderLoading: false,
    folderPanelCollapsed: false,
    expandedFolders: {},

    logoSrc: '/assets/img/logo-64.png',

    fileActionItem: null,
    fileActionOpenKey: null,
    r2Move: null,
    focusedEntryKey: null,
    selectionAnchor: null,
    desktopDrag: false,
    drag: { ids: [], folderPath: '', target: null },

    moveVisible: false, moveBusy: false, moveError: '', moveFiles: [], moveFolderSources: [], moveTarget: '', moveSearch: '', moveLimit: 50, newFolder: '', moveNewOpen: false, moveNewError: '',
    folderCreate: { parent: '', name: '', source: '', error: '' },

    /* 合集分享：把选中文件聚合成一个分享链接 */
    bundleVisible: false,
    bundleFiles: [],
    bundleBusy: false,
    bundleError: '',
    bundleResult: null,
    /**
     * 「取消」是唯一的关闭动作。创建成功后再点它，关闭时顺手刷新分享管理，
     * 避免把「刚建的合集在管理里看不到」当成没生效。
     */
    bundleWaitAndClose: false,
    /* 分享形态：'files' = 选中的文件（1 个或多个）；'folder' = 整个目录（实时同步）。
       以前 admin 只有 files 一种，目录分享是 index 独有的能力 ——
       两边能力不齐，同一个后端却只在一侧暴露，属于纯粹的前端缺口。 */
    bundleMode: 'files',
    /* 目录模式下的目标目录：{ path, name, fileCount, includeSubfolders } */
    bundleFolder: null,
    /* 编辑既有分享时的定位信息。
         bundleEditKind = ''       → 新建
         bundleEditKind = 'bundle' → 改合集 / 目录（走 share-bundle update）
         bundleEditKind = 'file'   → 改单文件的分享属性（走 share/:id update）
       两者共用同一个对话框，用户不需要分辨"我这是在改哪一种"。 */
    bundleEditKind: '',
    bundleEditSlug: '',
    /* 合集/目录创建成功后回写的 slug：没有它，"再改一次"会变成新建。 */
    bundleSlug: '',
    bundleForm: { expiresIn: 0, password: '', slug: '', title: '', description: '' },

    /* 分享二维码弹层 */
    qrVisible: false,
    qrUrl: '',
    qrTitle: '',

    status: { telegram:{}, kv:{}, r2:{}, s3:{}, discord:{}, huggingface:{}, github:{} },

    openMenu: null,
    menuUp: false,
    /* 长按多选：longPressActive 为真时卡片/行处于「点一下就切换选中」模式 */
    longPressActive: false,
    selectedFolders: [],
    filterSheetOpen: false,

    telegramDownload: null,
    showEntries: [], showNext: null, showLoading: false, showBusy: false,
    showError: '', showEditing: null,
    showPublishFiles: [], showPublishTag: '', showPublishError: '',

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

    typeOptions: [
      { value:'all',      label:'全部类型', icon:'fas fa-layer-group' },
      { value:'image',    label:'图片',     icon:'fas fa-image' },
      { value:'video',    label:'视频',     icon:'fas fa-video' },
      { value:'audio',    label:'音频',     icon:'fas fa-music' },
      { value:'document', label:'文件',     icon:'fas fa-file-lines' }
    ],

    storageOptions: [
      { value:'all',         label:'全部存储',   icon:'fas fa-database' },
      { value:'telegram',    label:'Telegram',   icon:'fab fa-telegram' },
      { value:'r2',          label:'Cloudflare R2', icon:'fas fa-cloud' },
      { value:'s3',          label:'Amazon S3',  icon:'fas fa-server' },
      { value:'discord',     label:'Discord',    icon:'fab fa-discord' },
      { value:'huggingface', label:'HuggingFace',icon:'fas fa-robot' },
      { value:'webdav',      label:'WebDAV',     icon:'fas fa-hard-drive' },
      { value:'github',      label:'GitHub',     icon:'fab fa-github' }
    ],

    sortOptions: [
      { value:'nameDesc', label:'按名称降序', icon:'fas fa-arrow-down-a-z' },
      { value:'sizeAsc',  label:'按大小升序', icon:'fas fa-arrow-down-wide-short' },
      { value:'dateAsc',  label:'按时间升序', icon:'fas fa-clock-rotate-left' },
      { value:'dateDesc', label:'按时间倒序', icon:'fas fa-clock-rotate-left' },
      { value:'nameAsc',  label:'按名称升序', icon:'fas fa-arrow-down-a-z' },
      { value:'sizeDesc', label:'按大小倒序', icon:'fas fa-arrow-down-wide-short' }
    ],

    /* ================= KV / R2 用量监控（手动触发） ================= */
    kvUsage: {
      visible: false,
      loaded: false,
      loading: false,
      configured: true,
      planType: '',
      detectionError: '',
      kv: {
        storage: { usedBytes: 0, totalBytes: null, keyCount: 0, usagePercent: null },
        operations: {
          read:   { used: 0, limit: 0, remaining: 0 },
          write:  { used: 0, limit: 0, remaining: 0 },
          delete: { used: 0, limit: 0, remaining: 0 },
          list:   { used: 0, limit: 0, remaining: 0 }
        },
        error: ''
      },
      r2Buckets: [],
      r2Available: true,
      r2Source: null,
      d1: {
        error: '',
        storage: { usedBytes: 0, totalBytes: null, usagePercent: null, sizeEstimated: false, rowsByTable: {}, tableCount: 0, expectedTableCount: 0 },
        operations: {
          rowsRead:    { used: 0, limit: 0, remaining: 0 },
          rowsWritten: { used: 0, limit: 0, remaining: 0 }
        },
        queries: null,
        rowsSource: null,
        analyticsError: '',
        schema: { healthy: false, missing: [], error: '' }
      },
      d1Available: true,
      date: '',
      resetAt: '',
      error: ''
    },
    kvOpDefs: [
      { key:'read',   label:'读取', icon:'fas fa-eye',   color:'#22c55e' },
      { key:'write',  label:'写入', icon:'fas fa-pen',   color:'#f59e0b' },
      { key:'delete', label:'移入回收站', icon:'fas fa-trash', color:'#ef4444' },
      { key:'list',   label:'列表', icon:'fas fa-list',  color:'#8b5cf6' }
    ],
    r2OpDefs: [
      { key:'classA', label:'Class A', icon:'fas fa-upload',   color:'#f59e0b' },
      { key:'classB', label:'Class B', icon:'fas fa-download', color:'#22c55e' }
    ],
    d1OpDefs: [
      { key:'rowsRead',    label:'读取行数', icon:'fas fa-eye',       color:'#22c55e' },
      { key:'rowsWritten', label:'写入行数', icon:'fas fa-pen',       color:'#f59e0b' }
    ],

    /* ================= API Token 管理 ================= */
    tokenLoading: false, tokenLoaded: false, tokenReadSeq: 0, tokenReadError: '',
    tokenSubmitting: false,
    tokens: [],
    accessSheet: '',
    tokenEditingId: '',
    tokenSecret: null,
    tokenScopeCatalog: [
      { value:'upload', label:'上传', desc:'写入新文件（POST /api/v1/upload、/import）' },
      { value:'read',   label:'读取', desc:'列出文件、下载、查询元信息与粘贴' },
      { value:'delete', label:'删除', desc:'删除文件与粘贴' },
      { value:'paste',  label:'粘贴', desc:'创建文本粘贴' },
      { value:'share',  label:'分享', desc:'为已有文件创建 / 修改 / 取消分享链接' }
    ],
    tokenPolicyStorages: ['telegram','r2','s3','discord','huggingface','webdav','github'],
    tokenForm: {
      name: '',
      scopes: ['upload','read'],
      expiresInSeconds: 0,
      allowedStorages: [],
      folderPrefix: '',
      maxFileSizeMb: 0,
      enabled: true
    },

    /* ---------- 访客上传设置 ---------- */
    settingsLoading: false,
    settingsLoadState: {
      settings:     { loaded: false, hintVisible: false, entering: false },
      thumb:        { loaded: false, hintVisible: false, entering: false },
      airdrop:      { loaded: false, hintVisible: false, entering: false },
      airdropStats: { loaded: false, hintVisible: false, entering: false },
    },
    settingsSaving: false,
    hotlinkForm: null,
    hotlinkSaving: false,
    /* 配置来源：kv = 已在后台保存过；env = 取自环境变量 */
    settingsSource: 'env',
    settingsEnvBaseline: { enabled: false, maxFileSize: 5 * 1024 * 1024, dailyLimit: 10 },
    guestForm: { enabled: false, maxFileSizeMb: 5, dailyLimit: 10 },

    /* 存储回滚模式：true = 继续把文件元数据写进 KV（默认，行为与迁移前一致） */
    storageForm: { writeKvLegacy: true },
    storageSource: 'env',
    storageSaving: false,

    /* ---------- WebDAV 服务端（让别人把本站当网盘挂载） ---------- */
    /* 注意：这里的「WebDAV 服务端」与上方 storageOptions 里的 webdav 是两回事：
       后者是"文件存到哪个后端"（本项目作为 WebDAV 客户端），
       这里是"对外提供 WebDAV 服务"（本项目作为 WebDAV 服务端）。 */
    webdavSaving: false,
    webdavSource: 'env',
    /* 环境变量基线（不含密码明文，只有 hasPassword） */
    webdavEnvBaseline: { enabled: false, username: '', hasPassword: false, readOnly: false, backend: 'telegram' },
    webdavHasPassword: false,
    /* password 字段始终留空：留空 = 不修改（与后端归一化层约定一致） */
    webdavForm: { enabled: false, username: '', password: '', readOnly: false, backend: 'telegram' },
    webdavBackendOptions: [
      { value:'telegram', label:'Telegram' },
      { value:'r2',       label:'Cloudflare R2' }
    ],
    webdavAddrCopied: false,
    webdavMountLoading: false,
    webdavMountSaving: false,
    webdavMountLoaded: false,
    webdavMountError: '',
    /* WebDAV 服务端挂载根目录（D1 webdav_mount 表）：status = library | ready | missing | unsupported */
    webdavMount: { status: 'library', rootPath: '', folders: [] },
    webdavMountSelected: '',

    /* ---------- MCP 端点（把本项目的上传/读取/删除能力开放给 AI Agent） ----------
       与 WebDAV 服务端同构：默认关闭，由管理员在后台显式开启。
       多出来一层"工具级开关"：即使 MCP 总开关开着，也能逐个体关闭某个工具
       （例如只允许上传、不允许删除）。 */
    mcpSaving: false,
    mcpSource: 'env',
    /* 环境变量基线（只含总开关；工具清单没有环境变量形态） */
    mcpEnvBaseline: { enabled: false },
    /* 表单值。disabledTools 是被禁用的工具名数组（存"禁用"而非"启用"：
       后端将来新增工具时默认可用，不会因为不在旧白名单里而被静默关掉） */
    mcpForm: { enabled: false, disabledTools: [] },
    /* 工具目录：由接口下发（名字 + 中文说明 + 所需 scope），前端不自己维护清单 */
    mcpTools: [],
    mcpAddrCopied: false,

    /* ---------- 图片缩略图 ---------- */
    thumbLoading: false,
    thumbSaving: false,
    /* 配置来源：kv = 已在后台保存过；env = 取自环境变量 */
    thumbSource: 'env',
    thumbEnvBaseline: { enabled: true, maxEdge: 400, quality: 0.72, backend: 'kv' },
    thumbForm: { enabled: true, maxEdge: 400, quality: 0.72, backend: 'kv' },
    /* 可选后端：由接口按**实际绑定**下发（未绑定的不进这个列表，也就选不到） */
    thumbBackends: [{ value: 'kv', label: 'KV 存储（默认）' }],

    /* ---------- 隔空投送（Beta）：访客使用权限 + 使用情况 ---------- */
    airdropLoading: false,
    airdropSaving: false,
    /* 配置来源：kv = 已在后台保存过；env = 取自环境变量 */
    airdropSource: 'env',
    airdropEnvBaseline: {
      enabled: true, guestAllowed: false, guestReceiveAllowed: true,
      maxFileSize: 100 * 1024 * 1024, dailyLimit: 50, ttlMinutes: 5, statsRetention: 500
    },
    /* guestReceiveAllowed 缺省 true（与 guestAllowed 相反）：授权用户开好房间，
       访客扫码即可接收；接收不消耗每日次数 */
    airdropForm: {
      enabled: true, guestAllowed: false, guestReceiveAllowed: true,
      maxFileSizeMb: 100, dailyLimit: 50, ttlMinutes: 5, statsRetention: 500
    },
    /* 中转节点：由接口回传。它决定了单文件上限"还能不能设这么高" */
    airdropBackend: { name: null, label: '未配置', maxBytes: 0 },
    /* 是否已成功拿到过后端返回的节点信息。
       缺节点警告必须等它为 true 才显示，否则加载中途会误报"没有绑定"。 */
    airdropBackendLoaded: false,
    airdropDays: 7,
    airdropDayOptions: [
      { value: 1, label: '近 24 小时' },
      { value: 7, label: '近 7 天' },
      { value: 30, label: '近 30 天' },
    ],
    airdropStatsLoading: false,
    airdropStats: null,
    airdropStatsError: '',

    /* ---------- 站点品牌（自定义网站名 / 标题） ---------- */
    brandingSaving: false,
    brandingSource: 'env',
    brandingEnvBaseline: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' },
    brandingForm: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' },

    officeOnlineEnabled: false,
    officeOnlineSaving: false,
    // null：尚未读到当前部署支持的开关（包括旧后端），不允许提交。
    telegramLiveEnabled: null,
    telegramLiveSaving: false,

    /* ---------- Show 公开影像展设置 ---------- */
    showConfigSaving: false,
    showConfigSource: 'env',
    showConfigEnvBaseline: {
      enabled: true,
      style: 'journal',
      title: 'Show',
      eyebrow: '影像手记',
      intro: '用照片和视频记录值得分享的片刻。',
      pageSize: 12,
      showShareButton: true,
      showTagFilter: true,
      showCaptions: true,
      allowDownload: false
    },
    showStyleOptions: [
      {
        value: 'journal',
        label: '纸感手记',
        badge: '默认',
        desc: '暖米纸面与斜放拍立得照片叠，支持拖拽翻页与两列错落排版。'
      },
      {
        value: 'gallery',
        label: '暗房画廊',
        badge: '深色展墙',
        desc: '暖炭美术馆暗房质感，作品平铺装裱展示，高对比沉浸观影。'
      },
      {
        value: 'filmstrip',
        label: '极简印样',
        badge: '横向胶片',
        desc: '瑞士画册索引排版，按标签分章节横向胶片条滑览，锐利克制。'
      }
    ],
    showForm: {
      enabled: true,
      style: 'journal',
      title: 'Show',
      eyebrow: '影像手记',
      intro: '用照片和视频记录值得分享的片刻。',
      pageSize: 12,
      showShareButton: true,
      showTagFilter: true,
      showCaptions: true,
      allowDownload: false
    },

    /* ---------- 分享管理 ---------- */
    sharesLoading: false, sharesLoaded: false, sharesReadSeq: 0, sharesReadError: '',
    shares: [],
    shareStats: null,
    shareFilter: 'all',
    shareSearch: '',
    shareRevokingKey: '',
    shareFilters: [
      { value: 'all',       label: '全部' },
      { value: 'active',    label: '生效中' },
      { value: 'expired',   label: '已过期' },
      { value: 'password',  label: '密码保护' }
    ],

    /* ---------- 合集 / 目录分享管理 ---------- */
    shareTab: 'files',
    shareBundles: [],
    shareBundlesLoading: false, shareBundlesLoaded: false, shareBundlesReadSeq: 0, shareBundlesReadError: '',
    shareBundleRevokingSlug: '',
    shareBundleSearch: '',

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
    guestDirty() {
      return Boolean(this.cfgSnapshots.guest) && this.settingsDraft('guest') !== this.cfgSnapshots.guest;
    },
    storageDirty() {
      return Boolean(this.cfgSnapshots.storage) && this.settingsDraft('storage') !== this.cfgSnapshots.storage;
    },
    thumbDirty() {
      return Boolean(this.cfgSnapshots.thumb) && JSON.stringify(this.thumbForm) !== this.cfgSnapshots.thumb;
    },
    airdropDirty() {
      return Boolean(this.cfgSnapshots.airdrop) && JSON.stringify(this.airdropForm) !== this.cfgSnapshots.airdrop;
    },
    brandingDirty() {
      return Boolean(this.cfgSnapshots.branding) && JSON.stringify(this.brandingForm) !== this.cfgSnapshots.branding;
    },
    showDirty() {
      return Boolean(this.cfgSnapshots.show) && JSON.stringify(this.showForm) !== this.cfgSnapshots.show;
    },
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
    /* ---------- 板块分页 / Dock ---------- */
    transferKinds() {
      return [{ value: 'all', label: '全部类型' }, ...Object.entries(TRANSFER_KINDS).map(([value, label]) => ({ value, label }))];
    },
    transferFilters() {
      return [{value:'all',label:'全部状态'}, {value:'active',label:'进行中'}, {value:'attention',label:'需查看'}, {value:'ended',label:'已结束'}];
    },
    transferRows() {
      const history = new Map(this.transferRecords.map(record => [record.id, record]));
      const rows = this.transferLiveRows.map(row => {
        const record = row.kind === 'upload' ? history.get(row.id) : null;
        if (!record) return row;
        history.delete(row.id);
        return { ...row, retryLegacy: row.status === 'failed' && record.status === 'failed' && !record.outcomeUnknown };
      });
      for (const record of history.values()) {
        rows.push({ id: record.id, kind: 'upload', name: record.name, total: record.size,
          status: record.status === 'success' ? 'done' : record.outcomeUnknown ? 'unknown' : 'failed',
          detail: record.error, legacyInfo: [record.folderPath || '根目录', String(record.mode || '').toUpperCase()].filter(Boolean).join(' · '),
          updatedAt: record.updatedAt, retryLegacy: record.status === 'failed' && !record.outcomeUnknown });
      }
      // Keep running tasks visible and stable while parallel progress updates arrive.
      return rows.sort((a, b) => Number(transferGroup(b.status) === 'active') - Number(transferGroup(a.status) === 'active')
        || (b.createdAt || b.updatedAt || 0) - (a.createdAt || a.updatedAt || 0));
    },
    visibleTransferRecords() {
      return this.transferRows.filter(row => (this.transferKind === 'all' || row.kind === this.transferKind)
        && (this.transferFilter === 'all' || transferGroup(row.status) === this.transferFilter));
    },
    transferActiveCount() { return this.transferLiveRows.filter(row => transferGroup(row.status) === 'active').length; },
    transferDockLabel() {
      return '传输' + (this.transferActiveCount ? '，' + this.transferActiveCount + ' 项进行中' : '') + (this.transferUnseen ? '，有新结果' : '');
    },
    /* 面板可见性由板块派生：这些面板已内联为板块内容，
       「打开 X 面板」等价于「切到 X 所在板块」。
       好处：面板内部那些 `if (this.xxxPanelVisible)` 的刷新守卫语义自动正确。 */
    sharePanelVisible()     { return this.activeSection === 'shares'; },
    tokenPanelVisible()     { return this.activeSection === 'access'; },
    brandingPanelVisible()  { return this.activeSection === 'system'; },

    deploymentVersionChannel() {
      const branch = this.deploymentVersion?.current?.branch;
      return { main: '稳定版 · main', dev: '开发版 · dev', other: '其他分支' }[branch] || '分支未识别';
    },
    deploymentVersionState() {
      if (this.deploymentVersionBusy) return '检查中…';
      if (this.deploymentVersionFailed) return '暂时无法检查';
      const state = this.deploymentVersion;
      return {
        unknown: '缺少部署信息', unsupported: '不检查此分支', current: '已是最新',
        update: '有更新 · ' + state?.behindBy + ' 个提交', ahead: '当前部署领先上游',
        diverged: '当前部署与上游已分叉', unrelated: '无法确认与上游的关系',
        unavailable: '暂时无法访问上游',
      }[state?.status] || '等待检查';
    },
    deploymentVersionCompareLink() {
      const { current, upstream, status } = this.deploymentVersion || {};
      if (!['update', 'ahead', 'diverged'].includes(status) ||
          !/^[a-f0-9]{40}$/.test(current?.commit || '') || !/^[a-f0-9]{40}$/.test(upstream?.commit || '')) return '';
      return 'https://github.com/Linyueying/K-Vault-Next/compare/' + current.commit + '...' + upstream.commit;
    },

    /* ---------- 接入摘要 ---------- */
    webdavAccessSummary() {
      if (!this.webdavForm.enabled) return '挂载为网络磁盘';
      const short = { telegram: 'Telegram', r2: 'Cloudflare R2', s3: 'S3', webdav: 'WebDAV', github: 'GitHub' };
      let text = (this.webdavForm.readOnly ? '只读' : '读写') + ' · ' + (short[this.webdavForm.backend] || this.webdavForm.backend);
      if (this.webdavMountLoaded) {
        if (this.webdavMount.status === 'missing') text += ' · 挂载目录已失效';
        else if (this.webdavMount.rootPath) text += ' · /' + this.webdavMount.rootPath;
      }
      return text;
    },
    webdavMountDisabled() {
      return this.webdavMountLoading || this.webdavMountSaving || this.webdavMount.status === 'unsupported';
    },
    webdavMountCanSave() {
      if (this.webdavMountDisabled || !this.webdavMountLoaded) return false;
      if (this.webdavMountSelected === '__missing__') return false;
      if (this.webdavMount.status === 'missing') return true;
      return this.webdavMountSelected !== this.webdavMount.rootPath;
    },
    webdavMountStatusText() {
      if (this.webdavMountLoading) return '正在读取挂载根目录…';
      if (this.webdavMountError) return this.webdavMountError;
      if (!this.webdavMountLoaded) return '';
      if (this.webdavMount.status === 'missing') return '原文件夹已被删除或移动，WebDAV 已暂停。请重新选择并保存。';
      if (this.webdavMount.status === 'unsupported') return '设置独立挂载目录需要绑定 D1 文件数据库。';
      if (!this.webdavMount.folders.length) return '在文件管理中新建文件夹后，点击刷新即可选择。';
      return '当前挂载：' + (this.webdavMount.rootPath || '文件库根目录');
    },
    mcpAccessSummary() {
      if (!this.mcpForm.enabled) return '让 AI 直接读写文件';
      return '已开启 · ' + (this.mcpTools.length || 0) + ' 个工具';
    },
    webdavServiceUrl() {
      try { return window.location.origin + '/dav'; } catch (e) { return '/dav'; }
    },
    mcpEndpointUrl() {
      try { return window.location.origin + '/mcp'; } catch (e) { return '/mcp'; }
    },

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
    shareListLean()  { return (this.filteredShares || []).length > 40; },
    bundleListLean() { return (this.filteredShareBundles || []).length > 40; },
    tokenListLean()  { return (this.tokens || []).length > 40; },
    /* Vue.TransitionGroup 是全局构建导出的组件对象；不能写成字符串
       '<transition-group>' —— 内置组件不在字符串组件注册表里，那样只会
       渲染出一个同名的自定义元素。 */
    shareListWrap()  { return this.shareListLean  ? 'div' : Vue.TransitionGroup; },
    bundleListWrap() { return this.bundleListLean ? 'div' : Vue.TransitionGroup; },
    tokenListWrap()  { return this.tokenListLean  ? 'div' : Vue.TransitionGroup; },

    /* Dock 指示器落点（0-3）：拖拽中用手势的浮点 pos，否则按当前板块查表 */
    dockIndicatorIndex() {
      if (this.dockDrag.active && this.dockDrag.lock === 'x') return this.dockDrag.pos;
      const key = FILE_SUB_SECTIONS.includes(this.activeSection) ? 'files' : this.activeSection;
      const slot = DOCK_SLOT_BY_SECTION[key];
      return typeof slot === 'number' ? slot : 0;
    },
    dockDragActive() { return this.dockDrag.active && this.dockDrag.lock === 'x'; },

    /* ---------- 隔空投送 ---------- */
    airdropBackendName() {
      return this.airdropBackend && this.airdropBackend.name ? this.airdropBackend.name : '';
    },
    airdropBackendLabel() {
      return (this.airdropBackend && this.airdropBackend.label) || '未配置';
    },
    airdropBackendMaxLabel() {
      const bytes = Number((this.airdropBackend && this.airdropBackend.maxBytes) || 0);
      return bytes ? this.formatSize(bytes) : '—';
    },
    airdropBytesLabel() {
      const bytes = Number((this.airdropStats && this.airdropStats.bytes) || 0);
      return this.formatSize(bytes);
    },
    /* ---------- 同步状态点（绑到 .sync-dot 的 class / title） ---------- */
    syncDotClass() {
      const map = { syncing: 'is-syncing', synced: 'is-synced', failed: 'is-failed' };
      return map[this.syncState] || '';
    },
    syncDotTitle() {
      const d = this.syncDetail || {};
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
        const err = this.syncDetail && this.syncDetail.lastError;
        return `同步失败：${(err && err.message) || '网络异常'}（点击查看详情）`;
      }
      return '同步状态（点击查看说明）';
    },

    /* ---------- 分享筛选 ---------- */
    filteredShares() {
      const kw = this.shareSearch.trim().toLowerCase();
      return this.shares.filter(s => {
        if (this.shareFilter === 'active' && !s.active) return false;
        if (this.shareFilter === 'expired' && !s.expired) return false;
        if (this.shareFilter === 'password' && !s.passwordProtected) return false;
        if (!kw) return true;
        return String(s.fileName || '').toLowerCase().includes(kw)
            || String(s.shareSlug || '').toLowerCase().includes(kw);
      });
    },

    shareFilterCounts() {
      const counts = { all: this.shares.length, active: 0, expired: 0, password: 0 };
      for (const s of this.shares) {
        if (s.active) counts.active += 1;
        if (s.expired) counts.expired += 1;
        if (s.passwordProtected) counts.password += 1;
      }
      return counts;
    },

    /* ---------- 合集 / 目录分享筛选 ---------- */
    filteredShareBundles() {
      const kw = this.shareBundleSearch.trim().toLowerCase();
      return this.shareBundles.filter((b) => {
        if (!kw) return true;
        return String(b.folderPath || '').toLowerCase().includes(kw)
          || String(b.title || '').toLowerCase().includes(kw)
          || String(b.slug || '').toLowerCase().includes(kw);
      });
    },

    /* ---------- 过滤 / 排序 / 分页 ---------- */
    filtered() {
      const s = this.search.trim().toLowerCase();
      const curFolder = this.normalizeFolderPath(this.folderPath);
      return this.files.filter(f => {
        const fileFolder = this.normalizeFolderPath((f.metadata && f.metadata.folderPath) || '');
        if (!this.searchAcrossFolders && fileFolder !== curFolder) return false;

        const n = String(f.metadata.fileName || f.name || '').toLowerCase();
        if (s && !n.includes(s) && !String(f.name).toLowerCase().includes(s)) return false;
        if (this.filter === 'favorites' && !f.metadata.liked) return false;
        const t = this.type(f.name);
        if (this.fileType === 'document' ? t !== 'file' : (this.fileType !== 'all' && t !== this.fileType)) return false;
        if (this.storage !== 'all' && (f.metadata.storageType || this.storageType(f.name)) !== this.storage) return false;
        return true;
      });
    },
    searchAcrossFolders() { return Boolean(this.search.trim()) && this.searchScope === 'all'; },
    sorted() {
      const entries = this.filtered.slice();
      const order = this.sort;
      return entries.sort((a, b) => {
        const field = order.startsWith('size') ? 'fileSize' : 'TimeStamp';
        const difference = order.startsWith('name') ? 0 : (Number(a.metadata[field]) || 0) - (Number(b.metadata[field]) || 0);
        const byName = this.compareEntryNames(a.metadata.fileName, b.metadata.fileName);
        return (order.endsWith('Desc') ? -difference : difference) ||
          (order === 'nameDesc' ? -byName : byName) || this.compareEntryNames(a.name, b.name);
      });
    },
    /* ===== 当前目录下的条目：子文件夹 + 文件，混排 =====
       标准云盘（百度网盘 / 阿里云盘）的浏览方式：文件夹不单独占一栏导航，
       而是和文件一样作为卡片排进内容区，点文件夹卡片即进入。

       为什么文件夹排前面：与主流云盘一致；也让「先进目录、后看文件」的
       视觉动线稳定，不随文件名排序来回穿插。

       文件夹条目的形状刻意与文件条目区分：
         · __isFolder = true  →  模板据此走文件夹分支
         · name 用 `dir:<path>` 前缀  →  保证与真实文件名不冲突（:key 唯一）
         · id 同样是 `dir:<path>`，拖拽时不会被误当成文件 id */
    directSubFolderCounts() {
      const counts = Object.create(null);
      const seen = new Set();
      (this.folders || []).forEach(f => {
        const p = this.normalizeFolderPath(f.path || f.folderPath || '');
        if (!p) return;
        const parts = p.split('/').filter(Boolean);
        let cur = '';
        for (let i = 0; i < parts.length; i++) {
          const parent = cur;
          cur = cur ? cur + '/' + parts[i] : parts[i];
          if (seen.has(cur)) continue;
          seen.add(cur);
          if (parent) counts[parent] = (counts[parent] || 0) + 1;
        }
      });
      return counts;
    },
    currentFolders() {
      if (this.activeFilterCount) return [];
      const cur = this.normalizeFolderPath(this.folderPath);
      const prefix = cur ? cur + '/' : '';
      const term = this.search.trim().toLowerCase();
      const subFolderCounts = this.directSubFolderCounts;
      const out = [];
      (this.folders || []).forEach(f => {
        const p = this.normalizeFolderPath(f.path || f.folderPath || '');
        if (!p) return;
        if (!this.searchAcrossFolders) {
          if (!p.startsWith(prefix) || p === cur || p.slice(prefix.length).includes('/')) return;
        }
        if (term && !(f.name || p.split('/').pop()).toLowerCase().includes(term)) return;
        out.push({
          __isFolder: true,
          id: 'dir:' + p,
          name: 'dir:' + p,
          path: p,
          folderName: f.name || p.split('/').pop() || p,
          folderCount: subFolderCounts[p] || 0,
          fileCount: f.fileCount || 0,
          selected: this.selectedFolders.indexOf(p) > -1,
        });
      });
      const direction = this.sort === 'nameDesc' ? -1 : 1;
      return out.sort((a, b) => direction * this.compareEntryNames(a.folderName, b.folderName) ||
        this.compareEntryNames(a.path, b.path));
    },
    /* 文件夹在前 + 文件在后，作为内容区的统一数据源 */
    currentEntries() {
      return this.currentFolders.concat(this.sorted);
    },
    pageEntries() {
      return this.currentEntries.slice((this.currentPage - 1) * this.pageSize, this.currentPage * this.pageSize);
    },
    showLegacyWriteSetting() {
      return !this.settingsLoading && Boolean(this.cfgSnapshots.storage) && this.d1Upgrade?.canConfigureLegacyWrite === true;
    },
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
    fileWorkspaceInitialLoading() {
      return this.fileWorkspaceAuth !== 'failed' && !this.fileWorkspaceRevealed;
    },
    fileWorkspaceLoading() {
      return this.fileWorkspaceInitialLoading || this.loadingMore || this.folderLoading ||
        (!this.fileWorkspaceError && (!this.fileListReady || !this.folderListReady));
    },
    visibleFileEntries() {
      return this.fileWorkspaceInitialLoading ? [] : this.pageEntries;
    },
    fileWorkspaceError() {
      if (this.fileWorkspaceAuth === 'failed') return '认证检查失败，请重试';
      return [this.loadError, this.folderLoadError].filter(Boolean).join('。');
    },
    fileTabStopKey() {
      const entries = this.pageEntries;
      if (entries.some(item => this.entryKey(item) === this.focusedEntryKey)) return this.focusedEntryKey;
      return entries.length ? this.entryKey(entries[0]) : null;
    },
    entriesTotal() { return this.currentEntries.length; },
    totalPages() { return Math.max(1, Math.ceil(this.entriesTotal / this.pageSize)); },
    pageNumbers() {
      const tp = this.totalPages, cur = this.currentPage, out = [];
      let start = Math.max(1, cur - 2);
      let end = Math.min(tp, start + 4);
      start = Math.max(1, end - 4);
      for (let i = start; i <= end; i++) out.push(i);
      return out;
    },
    selectedFiles() { return this.files.filter(f => f.selected); },

    activeFilterCount() {
      let n = 0;
      if (this.fileType !== 'all') n += 1;
      if (this.storage !== 'all') n += 1;
      if (this.filter === 'favorites') n += 1;
      return n;
    },

    /* ---------- 目录 ---------- */
    folderTreeNodes() {
      const countByFolder = {};
      this.files.forEach(f => {
        const fp = this.normalizeFolderPath((f.metadata && f.metadata.folderPath) || '');
        if (fp) countByFolder[fp] = (countByFolder[fp] || 0) + 1;
      });

      const out = [];
      (this.folders || []).forEach(f => {
        const p = this.normalizeFolderPath(f.path || f.folderPath || '');
        if (!p) return;
        out.push({
          path: p,
          name: f.name || p.split('/').pop() || p,
          depth: f.depth || p.split('/').length,
          fileCount: countByFolder[p] || 0
        });
      });
      return out.sort((x, y) => x.path.localeCompare(y.path, 'zh-CN'));
    },
    /* 把扁平列表折叠成递归树，供 <folder-node> 渲染。
       根容器 path='' 不出现在 UI（模板只渲染 .children）。

       为什么要「补中间层级」：后端理论上返回全部层级路径，但若某一层因
       KV 分片 / 迁移缺失而缺席，直接按扁平列表成树就会让子孙节点挂不到
       根部、变成树里看不见的孤儿。这里按路径分段补出缺失的中间节点，
       保证任何路径都能从根一路展开到它。 */
    folderTreeRoot() {
      const root = { name: '', path: '', children: [] };
      const map = { '': root };

      this.folderTreeNodes.forEach(node => {
        const parts = node.path.split('/').filter(Boolean);
        let cur = '';
        let parent = root;
        parts.forEach((part, i) => {
          cur = cur ? cur + '/' + part : part;
          if (!map[cur]) {
            const isLeaf = i === parts.length - 1;
            map[cur] = {
              name: part,
              path: cur,
              depth: i + 1,
              fileCount: isLeaf ? node.fileCount : 0,
              children: [],
            };
            parent.children.push(map[cur]);
          }
          parent = map[cur];
        });
        /* 叶子可能与先前补出的中间节点重合，回填真实 fileCount */
        if (map[node.path]) map[node.path].fileCount = node.fileCount;
      });

      const sortRec = (n) => {
        n.children.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        n.children.forEach(sortRec);
      };
      sortRec(root);
      return root;
    },
    crumbs() {
      const parts = this.normalizeFolderPath(this.folderPath).split('/').filter(Boolean);
      const out = [];
      for (let i = 0; i < parts.length; i++) {
        out.push({ name: parts[i], path: parts.slice(0, i + 1).join('/') });
      }
      return out;
    },
    selectedCount() {
      return this.selectedFiles.length + this.selectedFolders.length;
    },
    selectedTrashItems() {
      return this.trashItems.filter(item => this.trashChecked.includes(this.trashKey(item)));
    },
    offPageSelectionCount() {
      return this.selectedCount - this.pageEntries.filter(item => item.selected).length;
    },
    canShareSelection() {
      return this.selectedFolders.length === 0 ? this.selectedFiles.length > 0
        : this.selectedFolders.length === 1 && this.selectedFiles.length === 0;
    },
    fileActionGroups() {
      const item = this.fileActionItem;
      const action = (id, label, icon, run, danger = false) => ({ id, label, icon, run, danger });
      if (item?.__isFolder) return [
        [action('open', '打开', 'fa-folder-open', () => this.openEntry(item))],
        [action('share', '分享文件夹', 'fa-share-nodes', () => this.openFolderShare(item.path, item.folderName)),
         action('collect', '收文件链接', 'fa-link', () => this.openCollectFolder(item.path))],
        [
          action('rename', '重命名', 'fa-pen', () => this.renameFolderAt(item.path)),
          action('move', '移动到…', 'fa-folder-tree', () => this.openMoveFolder(item.path)),
        ],
        [action('trash', '移入回收站', 'fa-trash', () => this.deleteFolderAt(item.path), true)],
      ];
      if (item) {
        const sharing = [
          action('share', '分享', 'fa-share-nodes', () => this.openBundleShare([item])),
          action('copy', '复制直链', 'fa-link', () => this.copy(item)),
        ];
        if (this.isShowMedia(item) && !this.showBusy) sharing.push(
          action('show', '添加到 Show', 'fa-images', () => this.publishShow([item]))
        );
        return [
          [
            action('preview', '预览', 'fa-eye', trigger => this.openEntry(item, trigger)),
            action('download', '下载', 'fa-download', () => this.downloadEntry(item)),
          ],
          sharing,
          [
            action('rename', '重命名', 'fa-pen', () => this.editName(item)),
            action('like', item.metadata.liked ? '取消收藏' : '收藏', 'fa-bookmark', () => this.toggleLike(item)),
            action('move', '移动到…', 'fa-folder-tree', () => this.openMove(item)),
            ...(!this.r2Move && ['telegram', 'kv'].includes(item.metadata.storageType || item.metadata.storage || this.storageType(item.name))
              ? [action('move-r2', '移动到 R2', 'fa-cloud-arrow-up', () => this.moveToR2(item))] : []),
          ],
          [action('trash', '移入回收站', 'fa-trash', () => this.deleteFile(item), true)],
        ];
      }
      if (!this.selectedCount) return [];
      const files = this.selectedFiles.length;
      const share = [];
      if (files) {
        share.push(
          action('share-files', `分享 ${files} 个文件`, 'fa-share-nodes', () => this.openBundleShare()),
          action('copy', `复制 ${files} 个文件的直链`, 'fa-link', () => this.batchCopy())
        );
      }
      if (this.selectedFolders.length === 1) {
        const path = this.selectedFolders[0];
        share.push(action('share-folder', '分享所选文件夹', 'fa-share-nodes', () => this.openFolderShare(path, path.split('/').pop())));
      }
      const showFiles = this.selectedFiles.filter(file => this.isShowMedia(file)).length;
      if (showFiles && !this.showBusy) share.push(
        action('show', `添加 ${showFiles} 项到 Show`, 'fa-images', () => this.publishShow())
      );

      const organize = [action('move', '移动到…', 'fa-folder-tree', () => this.openMoveSelected())];
      if (this.selectedCount === 1) organize.unshift(action('rename', '重命名', 'fa-pen', () => this.renameSelectedSingle()));
      return [
        files ? [action('download', `下载 ${files} 个文件`, 'fa-download', () => this.batchDownload())] : [],
        share,
        organize,
        [action('trash', '移入回收站', 'fa-trash', () => this.batchDeleteSelected(), true)],
      ].filter(group => group.length);
    },
    allPageSelected() {
      const entries = this.pageEntries || [];
      return entries.length > 0 && entries.every(x => x.selected);
    },
    // The API already returns the complete folder inventory independently of file
    // pagination. Index it once per snapshot, including implicit parents in old KV.
    moveFolderIndex() {
      const children = new Map([['', []]]);
      for (const folder of this.folders || []) {
        let path = this.normalizeFolderPath(folder.path || folder.folderPath);
        while (path && !children.has(path)) {
          const parent = this.moveParentPath(path);
          children.set(path, []);
          path = parent;
        }
      }
      for (const path of children.keys()) {
        if (path) children.get(this.moveParentPath(path)).push({ path, name: path.split('/').pop() });
      }
      return children;
    },
    moveDialogTitle() {
      return this.moveFolderSources.length ? (this.moveFiles.length ? '移动已选项目' : '移动文件夹') : '移动文件';
    },
    moveSourceSummary() {
      const count = this.moveFolderSources.length + this.moveFiles.length;
      const name = this.moveFolderSources[0]?.split('/').pop() || this.moveFiles[0]?.metadata?.fileName || this.moveFiles[0]?.name;
      return count === 1 ? '为「' + name + '」选择目标目录' : '为 ' + count + ' 个项目选择目标目录';
    },
    moveCrumbs() {
      const crumbs = [{ name: '根目录', path: '' }];
      for (const name of this.moveTarget.split('/').filter(Boolean)) {
        const parent = crumbs.at(-1).path;
        crumbs.push({ name, path: parent ? parent + '/' + name : name });
      }
      return crumbs;
    },
    moveOptions() {
      const kw = this.moveSearch.trim().toLowerCase();
      return (this.moveFolderIndex.get(this.moveTarget) || [])
        .filter(f => !this.isInsideMoveSource(f.path) && (!kw || f.name.toLowerCase().includes(kw)))
        .sort((a, b) => this.compareEntryNames(a.name, b.name));
    },
    moveBlockReason() {
      if (!this.moveVisible || this.folderLoading || this.folderLoadError) return '';
      return this.moveDestinationProblem(this.moveTarget);
    },

    /* ---------- 合集分享 ---------- */
    bundleFileNames() {
      return this.bundleFiles.map(f => f.fileName || f.name || f.id || '').filter(Boolean);
    },
    /* 文件名预览：超过 4 个就省略，避免对话框被长清单撑长。 */
    bundleNamesPreview() {
      const names = this.bundleFileNames;
      if (!names.length) return '';
      const head = names.slice(0, 4).join('、');
      return names.length > 4 ? `${head} 等 ${names.length} 个文件` : head;
    },
    /* 对话框标题：三种形态各有各的说法，"创建分享"这种泛泛之词反而让人
       不确定自己到底在建什么。 */
    bundleDialogTitle() {
      if (this.bundleEditKind) return '修改分享';
      if (this.bundleMode === 'folder') return '分享整个目录';
      return this.bundleFiles.length === 1 ? '创建文件分享' : '创建合集分享';
    },
    bundleTargetLabel() {
      if (this.bundleMode === 'folder' && this.bundleFolder) {
        const p = this.bundleFolder.path || '根目录';
        const c = this.bundleFolder.fileCount > 0 ? `（${this.bundleFolder.fileCount} 个文件）` : '';
        return `目录：${p}${c}`;
      }
      return this.bundleNamesPreview;
    },
    /* 标题占位文案：把"不填会显示什么"直接写进框里，省掉一行小字说明。 */
    bundleTitlePlaceholder() {
      if (this.bundleMode === 'folder' && this.bundleFolder) {
        return `留空则显示「${this.bundleFolder.name}」`;
      }
      if (this.bundleFiles.length === 1) {
        return `留空则显示「${this.bundleFileNames[0] || '文件名'}」`;
      }
      return `留空则显示「${this.bundleFiles.length} 个文件的合集」`;
    },
    /* 二维码：内容与 index 一致 —— 就是分享链接本身，纯前端生成。
       分享链接属敏感信息，不过任何第三方服务。 */
    bundleQr() {
      const url = this.bundleResult && this.bundleResult.url;
      if (!url || typeof window === 'undefined' || !window.QRCode) return '';
      try {
        return window.QRCode.toSvg(url, { ecl: 'M', margin: 1, dark: 'currentColor' });
      } catch (err) {
        return '';
      }
    },
    /* 分享管理列表里点二维码图标时展示的图。与 bundleQr 同源，
       只是取数位置不同（一个来自创建结果，一个来自列表行）。 */
    qrSvg() {
      if (!this.qrUrl || typeof window === 'undefined' || !window.QRCode) return '';
      try {
        return window.QRCode.toSvg(this.qrUrl, { ecl: 'M', margin: 2, dark: 'currentColor' });
      } catch (err) {
        return '';
      }
    },

    /* ---------- 图标 / 标签 ---------- */
    typeIcon() {
      return { all:'fas fa-layer-group', image:'fas fa-image', video:'fas fa-video', audio:'fas fa-music', document:'fas fa-file-lines' }[this.fileType] || 'fas fa-layer-group';
    },
    typeLabel() {
      return { all:'全部类型', image:'图片', video:'视频', audio:'音频', document:'文件' }[this.fileType] || '全部类型';
    },
    storageIcon() {
      return {
        all:'fas fa-database', telegram:'fab fa-telegram', r2:'fas fa-cloud', s3:'fas fa-server',
        discord:'fab fa-discord', huggingface:'fas fa-robot', webdav:'fas fa-hard-drive', github:'fab fa-github'
      }[this.storage] || 'fas fa-database';
    },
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
    thumbBackendLabel() {
      const hit = (this.thumbBackends || []).find(b => b.value === this.thumbForm.backend);
      return hit ? hit.label : (this.thumbForm.backend || '');
    },
    showStyleLabel() {
      const hit = (this.showStyleOptions || []).find(o => o.value === this.showForm.style);
      return hit ? hit.label : (this.showForm.style || '');
    },
    airdropDaysLabel() {
      const hit = (this.airdropDayOptions || []).find(d => d.value === this.airdropDays);
      return hit ? hit.label : (this.airdropDays + ' 天');
    },
  },

  created() {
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
          const msg = (err && err.message) ? err.message : '网络异常';
          this.showToast(`同步失败（已自动重试 2 次）：${msg}`, 'error');
        }
      });
    } catch (e) {
      this.syncTracker = null;
    }
  },

  methods: {
    /* ================= 工具函数 ================= */
    normalizeFolderPath(v) {
      const a = [];
      String(v || '').replace(/\\/g, '/').split('/').forEach(p => {
        p = p.trim();
        if (!p || p === '.') return;
        if (p === '..') a.pop(); else a.push(p);
      });
      return a.join('/');
    },
    type(n) {
      const e = String(n || '').split('.').pop().toLowerCase();
      if ('jpg jpeg png gif webp bmp svg ico heic avif'.split(' ').includes(e)) return 'image';
      if ('mp4 webm ogg mov avi mkv m4v'.split(' ').includes(e)) return 'video';
      if ('mp3 wav ogg flac aac m4a opus'.split(' ').includes(e)) return 'audio';
      return 'file';
    },
    icon(n) {
      const t = this.type(n);
      return t === 'image' ? 'fas fa-file-image'
           : t === 'video' ? 'fas fa-file-video'
           : t === 'audio' ? 'fas fa-file-audio'
           : 'fas fa-file';
    },
    /* 缩略图地址：/file/<key> → /thumb/<key>（走共享层，避免各页各造一份）。
       缩略图缺失或文件受保护时，服务端会 302 回原图，故这里无需回退分支。 */
    thumbOf(item) {
      if (!item || !item.name) return '';
      return KVault.thumbUrl('/file/' + item.name);
    },
    /* 一次降级：缩略图失败先退回原图，原图也失败就交给浏览器自身的破图表现。 */
    onThumbError(event, item) {
      if (!event || !event.target || !item) return;
      if (!item._thumbFallback) {
        item._thumbFallback = true;
        event.target.src = '/file/' + item.name;
      }
    },
    /* 交给共享层：与全站其它页面同一份实现，避免各页漂移 */
    formatSize(b) {
      return KVault.formatBytes(b);
    },
    storageType(n) {
      n = String(n || '');
      if (n.startsWith('r2:')) return 'r2';
      if (n.startsWith('s3:')) return 's3';
      if (n.startsWith('discord:')) return 'discord';
      if (n.startsWith('hf:')) return 'huggingface';
      if (n.startsWith('webdav:')) return 'webdav';
      if (n.startsWith('github:')) return 'github';
      return 'telegram';
    },
    storageLabelOf(v) {
      return {
        all:'全部存储', telegram:'Telegram', r2:'Cloudflare R2', s3:'Amazon S3',
        discord:'Discord', huggingface:'HuggingFace', webdav:'WebDAV', github:'GitHub'
      }[v] || '全部存储';
    },
    unconf(s) {
      const m = String((s && s.message) || '').toLowerCase();
      return m === '未配置' || m.includes('not configured');
    },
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
    selectThumbBackend(value) {
      this.openMenu = null;
      if (this.thumbForm.backend === value) return;
      this.thumbForm.backend = value;
      this.flushAutoSave('thumb');
    },
    selectSessionTtl(hours) {
      this.openMenu = null;
      if (this.sessionForm.rememberHours === hours) return;
      this.sessionForm.rememberHours = hours;
      this.flushAutoSave('session');
    },
    pickShowStyle(style) {
      this.openMenu = null;
      this.selectShowStyle(style);
    },
    selectAirdropDays(days) {
      this.openMenu = null;
      if (this.airdropDays === days) return;
      this.airdropDays = days;
      this.loadAirdropStats();
    },

    /* ================= 长按选择（替代常显的圆形勾选框） =================
       移动端「长按进入多选」是相册类界面的既定手势：常显勾选框会白占一列宽度、
       打断「缩略图 + 文件名」的阅读节奏，且桌面端很少用得到多选。
       这里统一用 Pointer Events：按下起计时，超过阈值判定为长按；
       期间任意移动 / 抬起 / 取消都会撤销，避免与滚动、拖拽冲突。 */
    setFolderSelected(path, selected) {
      const p = this.normalizeFolderPath(path || '');
      if (!p) return;
      const idx = this.selectedFolders.indexOf(p);
      if (selected && idx === -1) this.selectedFolders.push(p);
      else if (!selected && idx > -1) this.selectedFolders.splice(idx, 1);
    },

    entryKey(item) {
      return item.__isFolder ? 'folder:' + item.path : 'file:' + item.name;
    },
    entryName(item) {
      return item.__isFolder ? item.folderName : (item.metadata.fileName || item.name);
    },
    entryParent(item) {
      return item.__isFolder ? item.path.split('/').slice(0, -1).join('/') : (item.metadata.folderPath || '');
    },
    formatFolderSummary(folderCount, fileCount) {
      const dirs = Number(folderCount) || 0;
      const files = Number(fileCount) || 0;
      if (dirs && files) return `${dirs} 个文件夹 · ${files} 个文件`;
      if (dirs) return `${dirs} 个文件夹`;
      return `${files} 个文件`;
    },
    setEntrySelected(item, selected) {
      if (item.__isFolder) this.setFolderSelected(item.path, selected);
      else item.selected = selected;
    },
    openEntry(item, trigger) {
      if (item.__isFolder) this.selectFolder(item.path);
      else this.openPreview(item, trigger);
    },
    fileTabIndex(item) {
      return this.entryKey(item) === this.fileTabStopKey ? 0 : -1;
    },
    disableOutgoingFileEntries(element) {
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    },
    focusFileEntry(index) {
      const list = this.$refs.viewStage?.querySelector('[data-entry-collection]:not([inert])');
      const entry = list?.children[index];
      if (entry?.hasAttribute('data-file-entry')) entry.focus();
      else this.$refs.searchInput?.focus();
    },
    async revealEntryFolder(item) {
      const key = this.entryKey(item);
      this.search = '';
      this.selectFolder(this.entryParent(item));
      await this.$nextTick();
      const index = this.currentEntries.findIndex(entry => this.entryKey(entry) === key);
      if (index < 0) return;
      const entry = this.currentEntries[index];
      this.setEntrySelected(entry, true);
      this.selectionAnchor = key;
      this.currentPage = Math.floor(index / this.pageSize) + 1;
      await this.$nextTick();
      this.focusFileEntry(index % this.pageSize);
    },
    selectEntry(item, event) {
      const additive = event.metaKey || event.ctrlKey || event.key === ' ' || this.longPressActive;
      const key = this.entryKey(item);
      const anchor = this.selectionAnchor;
      const wasSelected = Boolean(item.selected);
      if (!additive) this.clearSelection();
      if (event.shiftKey && anchor) {
        const entries = this.currentEntries;
        const keys = entries.map(this.entryKey);
        const start = keys.indexOf(anchor);
        const end = keys.indexOf(key);
        if (start >= 0 && end >= 0) {
          for (const entry of entries.slice(Math.min(start, end), Math.max(start, end) + 1)) {
            this.setEntrySelected(entry, true);
          }
          this.selectionAnchor = anchor;
          return;
        }
      }
      this.setEntrySelected(item, additive ? !wasSelected : true);
      this.selectionAnchor = key;
    },
    onEntryClick(item, event) {
      const key = this.entryKey(item);
      if (this._pressFiredId === key) {
        this._pressFiredId = null;
        return;
      }
      if (this.longPressActive || event.shiftKey || event.ctrlKey || event.metaKey) {
        this.selectEntry(item, event);
        return;
      }
      // A double-click already opened on its first click. Don't reopen the
      // preview or navigate again on the second click in that sequence.
      if (event.detail > 1) return;
      this.openEntry(item, event.currentTarget);
    },
    onEntryKey(item, index, event) {
      const source = event.currentTarget;
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ContextMenu' ||
          (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        if (event.key === 'Enter') {
          this.openEntry(item, source);
          if (item.__isFolder) this.$nextTick(() => this.focusFileEntry(0));
        } else if (event.key === ' ') this.selectEntry(item, event);
        else this.openEntryContext(item, event);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        this.toggleSelectAllPage(true);
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const grid = this.viewMode === 'grid';
      const columns = grid ? getComputedStyle(source.parentElement).gridTemplateColumns.split(/\s+/).length : 1;
      const offsets = { ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 };
      if (!grid && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? this.pageEntries.length - 1 : index + offsets[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      const target = source.parentElement.children[next];
      if (!target?.hasAttribute('data-file-entry')) return;
      target.focus();
      if (event.shiftKey) {
        this.selectionAnchor ||= this.entryKey(item);
        this.selectEntry(this.pageEntries[next], event);
      }
    },
    fileActionIcon(icon) {
      return ({
        'fa-eye': ['M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
        'fa-download': ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
        'fa-share-nodes': ['M18 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z', 'M6 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z', 'M18 16a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z', 'm8.59 13.51 6.83 3.98', 'm15.41 6.51-6.82 3.98'],
        'fa-link': ['M9 17H7A5 5 0 0 1 7 7h2', 'M15 7h2a5 5 0 1 1 0 10h-2', 'M8 12h8'],
        'fa-images': ['M18 22H4a2 2 0 0 1-2-2V6', 'm22 13-1.296-1.296a2.41 2.41 0 0 0-3.408 0L11 18', 'M12 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z', 'M8 2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z'],
        'fa-pen': ['M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z'],
        'fa-bookmark': ['m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z'],
        'fa-folder-tree': ['M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z', 'M12 10v6', 'm15 13-3-3-3 3'],
        'fa-cloud-arrow-up': ['M12 13v8', 'M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242', 'm8 17 4-4 4 4'],
        'fa-trash': ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'],
        'fa-folder-open': ['m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'],
      })[icon] || ['M12 12h.01'];
    },
    showFileActions(item, trigger, event) {
      const dialog = this.$refs.fileActionDialog;
      if (!dialog) return;
      clearTimeout(this._fileActionCloseTimer);
      if (dialog.open) {
        dialog.classList.remove('is-open', 'is-closing', 'is-up');
        dialog.close();
      }
      this.openMenu = null;
      this.fileActionItem = item?.selected && this.selectedCount > 1 ? null : item;
      this.fileActionOpenKey = item ? this.entryKey(item) : null;
      this._fileActionTrigger = trigger;
      this.$nextTick(() => {
        if (dialog.open || !dialog.isConnected) return;
        dialog.classList.remove('is-up', 'is-open', 'is-closing');
        const width = document.documentElement.clientWidth;
        const height = document.documentElement.clientHeight;
        const batchDock = trigger?.closest?.('.batch-dock');
        const obstacles = [...document.querySelectorAll('.dock, .batch-dock')]
          .map(element => element.getBoundingClientRect())
          .filter(bounds => bounds.height && bounds.top > 0 && bounds.top < height);
        const dockTop = obstacles.length ? Math.min(...obstacles.map(bounds => bounds.top)) : height;
        const safeBottom = batchDock
          ? Math.max(120, batchDock.getBoundingClientRect().top - 8)
          : (dockTop - 10 >= 260 ? Math.min(height - 12, dockTop - 10) : height - 12);
        const maxH = Math.max(180, Math.min(520, safeBottom - 12));
        dialog.style.setProperty('--actions-max-h', maxH + 'px');
        dialog.showModal();
        const menuW = dialog.offsetWidth;
        const menuH = dialog.offsetHeight;
        const atPointer = event?.type === 'contextmenu' && (event.clientX || event.clientY);
        let left;
        let top;
        let isUp = false;
        let originX = 'right';
        if (atPointer) {
          const flipLeft = event.clientX + menuW > width - 12 && event.clientX - menuW >= 12;
          left = Math.max(12, Math.min(flipLeft ? event.clientX - menuW : event.clientX, width - menuW - 12));
          originX = flipLeft ? 'right' : 'left';
          const below = safeBottom - event.clientY;
          const above = event.clientY - 12;
          isUp = menuH > below && above > below;
          top = Math.max(12, Math.min(isUp ? event.clientY - menuH : event.clientY, safeBottom - menuH));
        } else if (trigger) {
          const rect = trigger.getBoundingClientRect();
          left = Math.max(12, Math.min(rect.right - menuW, width - menuW - 12));
          const triggerCenter = (rect.left + rect.right) / 2;
          originX = (triggerCenter - left) < (left + menuW - triggerCenter) ? 'left' : 'right';
          if (batchDock) {
            isUp = true;
            top = Math.max(12, safeBottom - menuH);
          } else {
            const below = safeBottom - rect.top;
            const above = rect.bottom - 12;
            isUp = menuH > below && above > below;
            top = Math.max(12, Math.min(isUp ? rect.bottom - menuH : rect.top, safeBottom - menuH));
          }
        } else {
          left = Math.max(12, Math.round((width - menuW) / 2));
          top = Math.max(12, Math.round((safeBottom - menuH) / 2));
        }
        dialog.style.setProperty('--actions-left', Math.round(left) + 'px');
        dialog.style.setProperty('--actions-top', Math.round(top) + 'px');
        dialog.style.setProperty('--actions-origin', `${isUp ? 'bottom' : 'top'} ${originX}`);
        dialog.classList.toggle('is-up', isUp);
        void dialog.offsetWidth;
        requestAnimationFrame(() => {
          if (dialog.open) dialog.classList.add('is-open');
        });
      });
    },
    closeFileActions(immediate = false) {
      const dialog = this.$refs.fileActionDialog;
      this.fileActionOpenKey = null;
      if (!dialog || !dialog.open) return;
      clearTimeout(this._fileActionCloseTimer);
      const reduced = immediate || matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduced) {
        dialog.classList.remove('is-open', 'is-closing', 'is-up');
        dialog.close();
        return;
      }
      if (dialog.classList.contains('is-closing')) return;
      dialog.classList.remove('is-open');
      dialog.classList.add('is-closing');
      const finish = () => {
        clearTimeout(this._fileActionCloseTimer);
        dialog.removeEventListener('transitionend', onEnd);
        dialog.classList.remove('is-closing', 'is-up');
        if (dialog.open) dialog.close();
      };
      const onEnd = (e) => { if (e.target === dialog) finish(); };
      dialog.addEventListener('transitionend', onEnd);
      this._fileActionCloseTimer = setTimeout(finish, 190);
    },
    openEntryContext(item, event) {
      if (event.type === 'contextmenu' && ['touch', 'pen'].includes(event.pointerType || this._entryPointerType)) return;
      this.showFileActions(item, event.currentTarget, event);
    },
    runFileAction(action) {
      const trigger = this._fileActionTrigger;
      this.closeFileActions(true);
      this.restoreFileActionFocus();
      action.run(trigger?.closest('[data-file-entry]') || trigger);
    },
    restoreFileActionFocus() {
      const dialog = this.$refs.fileActionDialog;
      if (dialog?.open) return;
      dialog?.classList.remove('is-open', 'is-closing', 'is-up');
      this._fileActionTrigger?.focus({ preventScroll:true });
      this._fileActionTrigger = null;
      this.fileActionItem = null;
      this.fileActionOpenKey = null;
    },

    onCardPressStart(item, event) {
      this._entryPointerType = event.pointerType;
      this._pressFiredId = null;
      this.cancelCardPress();
      if (event.pointerType === 'mouse' || !event.isPrimary || event.button !== 0 ||
          event.target.closest('button, a, input')) return;
      this._pressStart = { x: event.clientX, y: event.clientY };
      this._pressTimer = setTimeout(() => {
        this._pressTimer = null;
        this._pressFiredId = this.entryKey(item);
        this.selectionAnchor = this._pressFiredId;
        this.openMenu = null;
        this.setEntrySelected(item, true);
        this.longPressActive = true;
        try { navigator.vibrate?.(12); } catch (error) {}
      }, LONG_PRESS_MS);
    },

    /* 按下后一旦移动超过容差就取消长按 —— 否则「按住滑动列表」会误触发多选 */
    onCardPressMove(event) {
      if (!this._pressTimer || !this._pressStart) return;
      const dx = Math.abs((event?.clientX ?? 0) - this._pressStart.x);
      const dy = Math.abs((event?.clientY ?? 0) - this._pressStart.y);
      if (dx > 14 || dy > 14) this.cancelCardPress();
    },

    toggleSelectAllPage(selected = !this.allPageSelected) {
      if (!this.pageEntries.length) return;
      this.pageEntries.forEach(entry => this.setEntrySelected(entry, selected));
    },

    renameSelectedSingle() {
      if (this.selectedFiles.length === 1 && !this.selectedFolders.length) {
        this.editName(this.selectedFiles[0]);
      } else if (this.selectedFolders.length === 1 && !this.selectedFiles.length) {
        this.renameFolderAt(this.selectedFolders[0]);
      }
    },

    shareSelected() {
      if (!this.canShareSelection) return;
      if (this.selectedFiles.length) this.openBundleShare();
      else {
        const path = this.selectedFolders[0];
        this.openFolderShare(path, path.split('/').pop());
      }
    },

    openMoveSelected() {
      if (!this.selectedCount) { this.showToast('请先选择文件或文件夹', 'error'); return; }
      this.showMovePicker(this.selectedFiles, this.selectedFolders, this.folderPath);
    },

    async batchDeleteSelected() {
      const selected = this.selectedFolders.slice().sort((a, b) => a.length - b.length);
      const folders = selected.filter(path => !selected.some(parent => path.startsWith(parent + '/')));
      const files = this.selectedFiles.filter(item => {
        const path = this.normalizeFolderPath(item.metadata.folderPath || '');
        return !folders.some(folder => path === folder || path.startsWith(folder + '/'));
      });
      const items = [
        ...folders.map(id => ({ id, kind: 'folder' })),
        ...files.map(item => ({ id: item.name, kind: 'file', name: item.metadata.fileName || item.name })),
      ];
      if (!items.length || this.trashBusy) return;
      const ok = await this.askConfirm(
        `将 ${folders.length} 个文件夹和 ${files.length} 个独立文件移入回收站？文件夹内的全部内容和目录层级将一并保留。`,
        '移入回收站', true
      );
      if (ok) await this.applyTrash('trash', items);
    },

    onCardPressEnd() {
      this.cancelCardPress();
      this._pressStart = null;
    },

    cancelCardPress() {
      if (this._pressTimer) {
        clearTimeout(this._pressTimer);
        this._pressTimer = null;
      }
    },

    /* 工具栏「选择」按钮：桌面端的多选入口（触屏用长按）。
       进入时不预选任何项 —— 用户下一步自己点选，比替他猜一个更省事；
       退出时顺手清空已选，避免残留选中态在下次进入时「诈尸」。 */
    toggleSelectionMode() {
      if (this.longPressActive) this.exitLongPress();
      else { this.longPressActive = true; this.openMenu = null; }
    },

    /* 退出多选模式 */
    exitLongPress() {
      this.longPressActive = false;
      this.clearSelection();
    },
    isShowMedia(item) {
      const kind = item.metadata?.fileType || this.type(item.name);
      return (kind === 'image' || kind === 'video') &&
        !/\.svgz?$/i.test(item.metadata?.fileName || '') && !/\.svgz?$/i.test(item.name);
    },
    async showRequest(body, before) {
      const response = await fetch('/api/manage/show' + (before ? '?before=' + before : ''), {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(KVault.errorMessage(data, 'Show 操作失败，请稍后再试。'));
      return data;
    },
    publishShow(files = this.selectedFiles) {
      if (this.showBusy || this.$refs.showPublishDialog.open) return;
      const media = new Map(files.filter(file => this.isShowMedia(file)).map(file => [file.name, file]));
      if (!media.size) return;
      this.showPublishFiles = Array.from(media, ([key, file]) => ({
        key, name: file.metadata?.fileName || key, title: '',
      }));
      this.showPublishTag = '';
      this.showPublishError = '';
      this.$refs.showPublishDialog.showModal();
    },
    async submitShowPublication() {
      if (this.showBusy || !this.showPublishFiles.length) return;
      this.showBusy = true;
      this.showPublishError = '';
      let added = 0;
      let existing = 0;
      let rejected = 0;
      try {
        while (this.showPublishFiles.length) {
          const entries = this.showPublishFiles.slice(0, 24).map(({ key, title }) => ({ key, title }));
          const result = await this.showRequest({ action: 'publish', entries, tag: this.showPublishTag });
          added += result.added;
          existing += result.existing;
          rejected += result.rejected;
          this.showPublishFiles.splice(0, entries.length);
        }
        this.$refs.showPublishDialog.close();
        const summary = [`已发布 ${added} 项`];
        if (existing) summary.push(`${existing} 项已在 Show`);
        if (rejected) summary.push(`${rejected} 项因分享限制、格式或文件状态无法发布`);
        this.showToast(summary.join(' · '), rejected ? 'info' : 'success');
      } catch (error) {
        this.showPublishError = (added ? `已发布 ${added} 项。可继续提交余下作品。 ` : '') + error.message;
      } finally {
        this.showBusy = false;
      }
    },
    openShowManager() {
      const dialog = this.$refs.showDialog;
      if (!dialog.open) dialog.showModal();
      this.showEditing = null;
      void this.loadShowEntries();
    },
    async loadShowEntries(before = null) {
      if (this.showLoading) return;
      this.showLoading = true;
      this.showError = '';
      if (!before) {
        this.showEntries = [];
        this.showNext = null;
      }
      try {
        const data = await this.showRequest(null, before);
        this.showEntries = before ? this.showEntries.concat(data.items) : data.items;
        this.showNext = data.next;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showLoading = false;
      }
    },
    editShowEntry(entry) {
      this.showEditing = { id: entry.id, title: entry.customTitle, caption: entry.caption, tag: entry.tag };
    },
    async saveShowEntry(entry) {
      if (this.showBusy || this.showEditing?.id !== entry.id) return;
      this.showBusy = true;
      this.showError = '';
      try {
        const data = await this.showRequest({ action: 'edit', ...this.showEditing });
        entry.customTitle = data.title;
        entry.title = data.title || entry.fileName.replace(/\.[^.]+$/, '');
        entry.caption = data.caption;
        entry.tag = data.tag;
        this.showEditing = null;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showBusy = false;
      }
    },
    async removeShowEntry(entry) {
      if (this.showBusy) return;
      this.showBusy = true;
      this.showError = '';
      try {
        await this.showRequest({ action: 'remove', id: entry.id });
        this.showEntries = this.showEntries.filter(item => item.id !== entry.id);
        if (this.showEditing?.id === entry.id) this.showEditing = null;
      } catch (error) {
        this.showError = error.message;
      } finally {
        this.showBusy = false;
      }
    },

    /* ================= 筛选 ================= */
    compareEntryNames(a, b) {
      const left = String(a || ''), right = String(b || '');
      return left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' }) ||
        (left < right ? -1 : left > right ? 1 : 0);
    },
    resetFileQuerySelection() {
      this.clearSelection();
      this.selectionAnchor = null;
      this.currentPage = 1;
    },
    setType(v) {
      this.fileType = v;
      this.currentPage = 1;
      this.openMenu = null;
    },
    setStorage(v) {
      if (this.storage === v) { this.openMenu = null; return; }
      this.storage = v;
      this.currentPage = 1;
      this.openMenu = null;
    },
    setSort(v) {
      this.sort = v;
      this.currentPage = 1;
      this.openMenu = null;
    },
    setFilter(v) {
      this.filter = v;
      this.currentPage = 1;
      this.openMenu = null;
    },
    clearFileFilters() {
      this.fileType = 'all';
      this.storage = 'all';
      this.filter = 'all';
      this.currentPage = 1;
      this.openMenu = null;
    },
    clearAllFilters() {
      this.clearFileFilters();
      this.search = '';
    },

    /* ================= 主题（带非线性色彩过渡） ================= */
    /* 用户未表态时跟随系统；一旦手动切换就写入 localStorage 成为显式偏好 */
    toggleTheme() {
      /* 走 theme.js 统一入口：由它负责写 data-theme、持久化、并广播给所有切换入口。
         本页用 data-own-theme-toggle 声明「自带按钮」，theme.js 不会另造浮动按钮。 */
      if (window.ThemeManager) {
        this.currentTheme = window.ThemeManager.toggleTheme();
        return;
      }
      this.currentTheme = this.currentTheme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', this.currentTheme);
      try { localStorage.setItem('theme', this.currentTheme); } catch (e) {}
    },

    /* ================= 视图切换（方向感知转场） ================= */
    setView(mode, dir) {
      if (this.viewMode === mode) return;
      this.viewTransition = dir === 'back' ? 'view-back' : 'view-forward';
      this.lockStageHeight();          /* 先锁高，再切换，杜绝高度塌陷 */
      this.viewMode = mode;
      this.openMenu = null;
      try { localStorage.setItem(ADMIN_VIEW_MODE_KEY, mode); } catch (e) {}
    },

    /* 视图切换锁高：把切换前 .view-stage 的实测高度写进 --stage-lock-h，
       撑住 min-height。离场视图是 absolute（必须如此，否则两视图叠加会把
       scrollHeight 翻倍、innerHeight 被撑大 37px 顶偏 dock），脱离文档流的
       那一帧舞台高度会塌陷 —— min-height 正是把这一帧吞掉，保证页面
       scrollHeight 与 window.innerHeight 全程恒定，fixed dock 零重排。
       释放时机：等过渡走完（0.52s，覆盖 0.46s 入场），期间若内容已长回
       原高度则提前释放，不留多余空白。
       解锁时若新内容矮于一屏，scrollHeight 骤减会把 scrollTop clamp 回
       顶部（"点进文件夹页面被弹回顶上"）—— 由 unlockStageHeight 把锁定
       高度渐变到新内容高度（is-settling），整页缓动滑到合法位置，零突变。 */
    lockStageHeight() {
      const el = this.$refs.viewStage;
      if (!el) return;
      /* 新锁高开始：取消可能仍在跑的沉降/预收敛动画（快速连续导航的竞态防护） */
      if (this._stageSettleRaf) { cancelAnimationFrame(this._stageSettleRaf); this._stageSettleRaf = 0; }
      if (this._stagePreRaf) { cancelAnimationFrame(this._stagePreRaf); this._stagePreRaf = 0; }
      this.stageSettling = false;
      const h = el.getBoundingClientRect().height;
      if (!h) return;
      this._stageLockH = Math.round(h);
      this.stageLocking = true;
      el.style.setProperty('--stage-lock-h', this._stageLockH + 'px');
      if (this._stageLockTimer) clearTimeout(this._stageLockTimer);
      this._stageLockTimer = setTimeout(() => this.unlockStageHeight(), 520);
      /* 新分支挂载后（下一帧）立刻并行收敛滚动，与转场动画同帧推进 ——
         见 preSettleStage 的机理说明 */
      this.$nextTick(() => this.preSettleStage());
    },
    /* 转场并行收敛：新分支挂载后立刻把越界的 scrollY 平滑送到合法位置，
       与转场动画（0.47s）同帧推进 —— 而不是等转场放完再滚。后者会让用户
       先盯着 0.5s 的错误位置：实测移动端 427ms 那帧几乎全白，新内容的
       滑入全程发生在视口外（视口还停在旧目录的滚动位置），观感极怪。
       min-height 全程保持锁定不动：旧内容 absolute 且高度 = 锁定值，
       完整覆盖舞台，既不裁剪也不溢出，转场画面照旧；scrollHeight 恒定，
       fixed dock 零重排。这里只动 scrollY（420ms smoothstep）；转场结束时
       unlockStageHeight 会发现位置已合法，直接移除锁高 —— 零 clamp、
       零二次动画，整个切换一次完成。 */
    preSettleStage() {
      const el = this.$refs.viewStage;
      const lockH = this._stageLockH;
      if (!el || !lockH || this._stagePreRaf) return;
      /* 量新内容自然高度（同 unlockStageHeight：摘锁 + 同步 reflow + 恢复，
         并补回被 reflow 顺手 clamp 掉的 scrollTop） */
      const yKeep = window.scrollY;
      el.style.setProperty('--stage-lock-h', '0px');
      void el.offsetHeight;
      const hNatural = Math.round(el.getBoundingClientRect().height);
      el.style.setProperty('--stage-lock-h', lockH + 'px');
      if (window.scrollY !== yKeep) window.scrollTo(0, yKeep);
      const y1 = Math.max(0, (document.documentElement.scrollHeight - lockH + hNatural) - window.innerHeight);
      /* 起点与终态上限都延到下一帧再读：进入文件夹后面包屑变长等布局变化
         会触发 scroll anchoring，浏览器在渲染阶段把 scrollTop 顶高（实测
         +34px），同步阶段读不到 —— 拿旧值当起点会让首帧反向跳一下
         （实测 534→475，−59px）。下一帧读到的才是 anchoring 后的真值。 */
      this._stagePreRaf = requestAnimationFrame(() => {
        this._stagePreRaf = 0;
        const y0 = window.scrollY;
        /* 内容没变矮、或位置本就合法（桌面端 sy=0 常见）→ 无需收敛 */
        if (!(hNatural && hNatural < lockH) || y0 <= y1) return;
        /* 一帧到位，不做逐帧滚动动画。
           ── 为什么放弃 420ms 缓动（2026-12-05 实测）──
           逐帧 window.scrollTo() 会在 420ms 内持续派发 scroll 事件，移动端
           浏览器据此判定「用户正在向下滚动」→ 地址栏收起，动画结束后又
           展开。布局视口高度随之变化，position:fixed 的底部 dock 就在这段
           时间里先下沉再回弹，dock 内的指示器胶囊同步位移 —— 这正是用户
           报的「进入文件夹时导航栏和提示胶囊移动抽搐」。
           越界的 scrollY 本来就必须让位（新内容更矮，不滚也会被浏览器
           clamp），区别只在于「跳一次」还是「抖 420ms」。这里选择跳一次：
           位置在转场第一帧就落到终态，此后画面完全静止，地址栏不会再被
           反复触发的 scroll 事件推来推去。
           min-height 仍保持锁定（见 lockStageHeight），新内容更长时不会有
           高度塌陷；这里只处理「变矮且越界」这一种必须让位的情况。 */
        window.scrollTo(0, y1);
      });
    },
    unlockStageHeight() {
      if (this._stageLockTimer) { clearTimeout(this._stageLockTimer); this._stageLockTimer = null; }
      const el = this.$refs.viewStage;
      this.stageLocking = false;
      const lockH = this._stageLockH;
      this._stageLockH = 0;
      if (!el) return;
      /* 新内容比旧内容矮时，不能把 min-height 直接抹掉 —— scrollHeight 会在
         一帧内骤减，越界的 scrollTop 被浏览器 clamp 瞬移，用户视角就是
         「点进文件夹后页面被弹回顶上」（转场先保持、解锁瞬间突跳）。
         改为把锁定高度渐变到新内容的实际高度：min-height 逐帧收缩 →
         scrollHeight 逐帧收缩 → scrollTop 每帧只被 clamp 一小步，
         整页持续缓动滑到合法位置，零突变。新内容更高 / 等高时无此过程，
         直接移除即可。 */
      /* 量新内容的自然高度：不能用量子元素 rect —— .view-stage 是 flex
         column + align-items:stretch，锁定期子项被拉伸到锁定高度，量出来
         还是旧高度（实测 list 被拉伸到 1184，误判"没变矮"→ 直接移除 →
         clamp 突跳）。临时把锁定高度摘掉、同步 reflow 量 stage 自身高度
         再恢复：同一同步块内无重绘，用户无感。 */
      const yKeep = window.scrollY;
      el.style.setProperty('--stage-lock-h', '0px');
      void el.offsetHeight;
      const hNatural = Math.round(el.getBoundingClientRect().height);
      el.style.setProperty('--stage-lock-h', lockH + 'px');
      /* 坑中坑：强制 reflow（offsetHeight）时 Chromium 会顺手把越界的
         scrollTop clamp 掉 —— 这才是「点进文件夹被弹回顶上」的真正元凶。
         clamp 单向不恢复，若不补回，下面 y0 读到的已是 0，settle 插值
         0→0 全程无感，min-height 渐变得再平滑也救不回位置。scrollHeight
         已随 lockH 同步复原，scrollTo 合法；同一同步块内无渲染，用户无感。 */
      if (window.scrollY !== yKeep) window.scrollTo(0, yKeep);
      const y0 = window.scrollY;
      const newSH = document.documentElement.scrollHeight - lockH + hNatural;
      const y1 = Math.max(0, newSH - window.innerHeight);   /* 终态合法滚动上限 */
      if (hNatural && hNatural < lockH) {
        /* 只有「滚动位置需要收敛」（y0 > y1）才值得做渐变。位置本就合法时
           （桌面端 sy 恒 0、移动端已在顶部，都极常见），渐变毫无意义 ——
           它只是在缓慢收起一大片空白（实测桌面端 stage 476→183 耗时
           600ms，观感像页面在塌陷），纯视觉噪音。此时直接移除锁高：
           终态 maxScroll = y1 ≥ y0，scrollTop 一步到位仍合法，不触发 clamp。 */
        if (y0 <= y1) {
          el.style.removeProperty('--stage-lock-h');
          return;
        }
        /* min-height 与 scrollY 并行双动画（JS rAF 驱动，smoothstep 缓动）：
           min-height 逐帧收缩 → scrollHeight 每帧只减一小步；
           scrollY 同步逐帧插值到合法位置，主动覆盖 clamp 的被动突跳
           （只收 min-height 的话，scrollHeight 余量耗尽后 clamp 会集中在
           曲线加速段几帧内完成，实测每帧 ~120px）。 */
        this.stageSettling = true;
        /* dur 自适应收缩总距：峰值帧跌幅 ≈ 1.5×总距×16.7/dur，取系数 0.5
           把峰值压在 ~50px（<60px 突变感知阈值）。固定 600ms 在总距小时
           会显得拖沓，总距大时又不够平滑。 */
        const from = lockH, to = hNatural, span = from - to;
        const dur = Math.max(300, Math.min(700, Math.round(span * 0.5)));
        const t0 = performance.now();
        if (this._stageSettleRaf) cancelAnimationFrame(this._stageSettleRaf);
        const tick = (now) => {
          const p = Math.min(1, (now - t0) / dur);
          /* cubic-out（1−(1−p)³）：起步快（新内容尽快入画，见
             preSettleStage 的机理）、收尾极缓（无硬停感）。
             smoothstep 慢启动会把「新内容在视口外」的空白期拉长到
             ~200ms；ease-in-out cubic 中段导数 3×，实测单帧 115px */
          const e = 1 - Math.pow(1 - p, 3);
          el.style.setProperty('--stage-lock-h', Math.round(from + (to - from) * e) + 'px');
          const y = Math.round(y0 + (y1 - y0) * e);
          if (y !== window.scrollY) window.scrollTo(0, y);
          /* 实际位置已归位即收尾：后段 scrollY 由 maxScroll 主导，会比
             插值曲线更早触底（实测 e≈0.76 时已到位），此后剩余的高度
             收缩都在视口外（页面无法再滚），走完曲线只是白耗时间。
             此刻移除锁高安全：scrollHeight 落到终态 newSH，而
             scrollY = y1 正是终态合法上限，不会被 clamp。 */
          if (window.scrollY <= y1) {
            el.style.removeProperty('--stage-lock-h');
            this._stageSettleRaf = 0;
            this.stageSettling = false;
            return;
          }
          if (p < 1) { this._stageSettleRaf = requestAnimationFrame(tick); }
          else {
            this._stageSettleRaf = 0;
            this.stageSettling = false;
            el.style.removeProperty('--stage-lock-h');
          }
        };
        this._stageSettleRaf = requestAnimationFrame(tick);
        return;
      }
      el.style.removeProperty('--stage-lock-h');
    },

    /* ================= 同步状态点 ================= */
    /* 把一次网络动作交给共享状态机：自动「同步中→已同步/失败+重试2次」。
       目录写操作传 { settle: 'evidence' }：请求成功只保持黄点，
       绿点由验证管理器拿到确切 KV 证据后点亮（见 created 里的 syncVerifier）。
       失败时给错误打上 _syncedShown，调用方的 catch 据此避免重复弹 toast。 */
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
    async showSyncExplain() {
      /* 文案在共享层，保证 admin / index 两页口径完全一致 */
      const base = this.syncTracker ? this.syncTracker.explain() : '';
      let head = '';
      if (this.syncState === 'failed') {
        const err = this.syncDetail && this.syncDetail.lastError;
        const tries = (this.syncDetail && this.syncDetail.attempts) || 0;
        head = `<p style="margin:0 0 10px;color:var(--c-danger);font-weight:700;">`
          + `上次同步失败，已自动重试 ${Math.max(tries - 1, 0)} 次仍失败：`
          + `${KVault.escapeHtml((err && err.message) || '网络异常')}</p>`;
      } else if (this.syncState === 'synced') {
        head = '<p style="margin:0 0 10px;color:var(--c-success-text);font-weight:700;">已在云端 KV 确认到你的变更，当前内容与云端一致。</p>';
      } else if (this.syncState === 'syncing') {
        const d = this.syncDetail || {};
        if (d.timedOut) {
          head = '<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">改动已提交云端，但 KV 确认超时（通常 ≤60 秒），仍在低频重试验证，界面保持乐观状态。</p>';
        } else if (d.verifying) {
          head = `<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">改动已提交云端，正在回到 KV 读取确认（已验证 ${d.attempts || 0} 次）。确认到证据前黄点不会变绿。</p>`;
        } else {
          head = '<p style="margin:0 0 10px;color:var(--c-warn);font-weight:700;">正在同步中，界面已先行更新，写入在后台进行。</p>';
        }
      }
      const body = KVault.escapeHtml(base).replace(/\n/g, '<br>');
      await this.showInfo('关于同步与延迟', head + body);
    },

    showToast(message, type = 'info', options) {
      KVault.showToast(message, type, options);
    },
    showUndoToast(message, onUndo) {
      KVault.showToast(message, 'undo', { duration: UNDO_MS, action: onUndo });
    },

    downloadRequest(item) {
      const url = this.baseURL + '/file/' + encodeURIComponent(item.name);
      const fileName = this.entryName(item);
      return {
        url, fileName, file: item, source: 'admin',
        notify: (message, type, options) => this.showToast(message, type, options),
        onPrepare: (size) => {
          this.telegramDownload = { fileName, loaded: 0, total: size, status: '准备下载…', cancel: null };
        },
        onJob: (job) => { this.telegramDownload.cancel = job.cancel; },
        onProgress: (update) => {
          const current = this.telegramDownload;
          if (!current) return;
          const total = Number.isSafeInteger(update.total) && update.total > 0 ? update.total : current.total;
          const loaded = Number.isSafeInteger(update.loaded) ? Math.max(0, update.loaded) : 0;
          current.total = total;
          current.loaded = total > 0 ? Math.min(loaded, total) : loaded;
          const amount = `${KVault.formatBytes(current.loaded)} / ${total > 0 ? KVault.formatBytes(total) : '未知大小'}`;
          const detail = update.status === 'cooldown' ? `限流等待 ${update.cooldownSec || 1} 秒`
            : update.status === 'retrying' ? '正在重试'
            : update.status === 'saving' ? '正在保存到本地'
            : '';
          current.status = detail ? `${detail} · ${amount}` : amount;
        },
        onSettled: () => { this.telegramDownload = null; },
      };
    },
    downloadEntry(item) {
      if (this.telegramDownload) {
        this.showToast('已有文件下载正在进行', 'info');
        return;
      }
      return KVault.scheduleDownload(this.downloadRequest(item));
    },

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

    async loadList(opts = {}) {
      const sequence = this._fileLoadSeq = (this._fileLoadSeq || 0) + 1;
      if (!opts.silent) this.loadingMore = true;
      this.loadError = '';
      try {
        const files = [];
        let after = null;
        do {
          const params = new URLSearchParams({ view: 'browser' });
          if (after) params.set('after', after);
          const result = await KVault.fetchJSON('/api/manage/list?' + params);
          if (sequence !== this._fileLoadSeq) return;
          if (!Array.isArray(result?.keys) || result.success === false) throw new Error('文件列表响应无效');
          for (const item of result.keys) {
            files.push({
              ...item,
              selected: false,
              metadata: Object.assign({ liked:false, fileName:item.name, fileSize:0, TimeStamp:0 }, item.metadata)
            });
          }
          after = result.after;
        } while (after);
        const selected = new Set(this.selectedFiles.map(item => item.name));
        files.forEach(item => { item.selected = selected.has(item.name); });
        const snap = typeof opts.beforeApply === 'function' ? opts.beforeApply() : null;
        this.files = files;
        this.fileListReady = true;
        this.nextCursor = null;
        this.total = files.length;
        this.currentPage = Math.min(this.currentPage, this.totalPages);
        if (typeof opts.afterApply === 'function') opts.afterApply(snap);
      } catch (e) {
        if (sequence !== this._fileLoadSeq) return;
        this.loadError = '文件列表加载失败：' + (e.message || '网络异常');
      } finally {
        // A silent refresh can supersede a visible one; the latest request owns clearing it.
        if (sequence === this._fileLoadSeq) {
          this.loadingMore = false;
          this.revealFileWorkspace();
        }
      }
    },

    async loadFolders(opts = {}) {
      const sequence = this._folderLoadSeq = (this._folderLoadSeq || 0) + 1;
      if (!opts.silent) this.folderLoading = true;
      this.folderLoadError = '';
      try {
        const p = new URLSearchParams();
        p.set('_t', Date.now());
        /* fresh=1：写操作成功后的静默校正专用。绕开后端 fstat: 快照直扫 KV ——
           快照键在 KV 最终一致/边缘缓存（最长 60s）下可能读到旧值，
           把刚删的目录刷回界面。读操作【不】走同步状态点：
           绿点只由用户的写操作驱动，否则后台刷新会给过期数据"背书"。 */
        if (opts.fresh) p.set('fresh', '1');
        const r = await fetch('/api/manage/folders?' + p, { credentials: 'include' }).then(r => {
          if (!r.ok) throw new Error(`目录列表获取失败（HTTP ${r.status}）`);
          return r.json();
        });
        if (sequence !== this._folderLoadSeq) return;
        if (!Array.isArray(r?.folders) || r.success === false) throw new Error('目录列表响应无效');
        const incoming = r.folders;
        /* 防回退：结果与「刚完成的乐观写操作」矛盾（如刚删的目录复活）
           说明拿到的是过期数据 —— 丢弃本次刷新，保持乐观状态不动 */
        if (this.folderDataIsStale(incoming)) {
          if (!this.folderListReady) throw new Error('目录列表尚未同步，请重试');
          return;
        }
        const snap = typeof opts.beforeApply === 'function' ? opts.beforeApply() : null;
        this.folders = incoming;
        this.folderListReady = true;
        this.pruneExpanded();
        if (typeof opts.afterApply === 'function') opts.afterApply(snap);
      } catch (e) {
        if (sequence === this._folderLoadSeq) this.folderLoadError = e.message || '目录加载失败';
      } finally {
        if (sequence === this._folderLoadSeq) {
          this.folderLoading = false;
          this.revealFileWorkspace();
        }
      }
    },

    /* ============ 写后校正的防回退登记 ============ */
    /* 近期乐观写操作：[{ type: 'create'|'delete'|'rename', path, to?, until }]。
       写成功后登记；loadFolders 应用数据前比对，矛盾即判定为过期快照并丢弃。
       默认窗口与验证期对齐（90s 验证 + 余量）：KV 最终一致窗口内，
       普通刷新拿到的旧数据同样会被丢弃，防止界面闪回旧状态。 */
    rememberFolderOp(op, ms = 95000) {
      if (!this._recentFolderOps) this._recentFolderOps = [];
      this._recentFolderOps.push(Object.assign({ until: Date.now() + ms }, op));
    },
    folderDataIsStale(incoming) {
      const ops = this._recentFolderOps || [];
      if (!ops.length) return false;
      const now = Date.now();
      const has = (p) => incoming.some(f => this.normalizeFolderPath(f.path) === p);
      for (const op of ops) {
        if (op.until < now) continue;
        if (op.type === 'delete' && has(op.path)) return true;    /* 刚删的又回来 */
        if (op.type === 'create' && !has(op.path)) return true;   /* 刚建的不在   */
        if (op.type === 'rename' && !has(op.to)) return true;     /* 刚改名的没变 */
      }
      /* 清理已过期的登记 */
      this._recentFolderOps = ops.filter(o => o.until >= now);
      return false;
    },

    revealFileWorkspace() {
      // First paint waits for both lists. A failure reveals any usable partial result
      // alongside its error; later retries never hide already visible rows.
      if (this.fileWorkspaceAuth === 'ready' && !this.loadingMore && !this.folderLoading &&
          (this.fileListReady || this.loadError) && (this.folderListReady || this.folderLoadError)) {
        this.fileWorkspaceRevealed = true;
      }
    },

    async refresh() {
      if (this.fileWorkspaceAuth !== 'ready') return this.initializeFileWorkspace();
      await Promise.all([this.loadFolders(), this.loadList()]);
    },

    async initializeFileWorkspace() {
      if (['checking', 'ready', 'redirecting'].includes(this.fileWorkspaceAuth)) return;
      this.fileWorkspaceAuth = 'checking';
      let a;
      try {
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
      } catch {
        this.fileWorkspaceAuth = 'failed';
        if (this.activeSection !== 'files') this.showToast('认证检查失败', 'error');
        return;
      }
      if (a.authRequired && !a.authenticated) {
        this.fileWorkspaceAuth = 'redirecting';
        location.href = '/login.html?redirect=' + encodeURIComponent(location.pathname + location.search);
        return;
      }

      this.fileWorkspaceAuth = 'ready';
      this.passkeyAvailable = a.passkeyAvailable === true;
      if (this.passkeyAvailable && this.activeSection === 'system') this.loadPasskeys();
      this.collectAdmin.authReady = true;
      this.deploymentVersionReady = a.authenticated === true && a.authRequired === true;
      this.transferHistoryEnabled = a.authenticated === true && a.authRequired === true;
      window.KVaultTransferCenter?.setHistoryEnabled(this.transferHistoryEnabled);
      this.loadTransferRecords();
      if (this.activeSection === 'system') this.loadDeploymentVersion();
      if (this.activeSection === 'shares' && this.shareTab === 'collect') this.activateCollectPanel();

      this.checkD1Upgrade();

      /* 恢复偏好 */
      try {
        this.sort      = localStorage.getItem('sort') || this.sort;
        this.filter    = localStorage.getItem('filter') || this.filter;
        this.fileType  = localStorage.getItem('fileType') || this.fileType;
        this.storage   = localStorage.getItem('storage') || this.storage;
        this.folderPath = this.normalizeFolderPath(localStorage.getItem('adminFolderPath') || '');
      } catch (e) {}

      /* 展开态必须在 loadFolders 之前恢复：loadFolders 成功后会用 pruneExpanded
         按实际目录清单裁剪展开键，若此刻尚未载入，就会把全部键清空。 */
      this.restoreExpanded();
      if (this.folderPath) this.autoExpandAncestors(this.folderPath);

      await this.refresh();

      fetch('/api/status', { credentials: 'include' })
        .then(r => r.json())
        .then(r => { this.status = Object.assign({}, this.status, r, { github: r.github || this.status.github }); })
        .catch(() => {});
    },

    /* ================= 目录树展开态 =================
       与 index 的 folderTreeExpanded 分开存（key 不同），两页展开态互不污染。 */
    persistExpanded() {
      try { localStorage.setItem('adminFolderTreeExpanded', JSON.stringify(this.expandedFolders)); } catch (e) {}
    },
    restoreExpanded() {
      try {
        const raw = localStorage.getItem('adminFolderTreeExpanded');
        if (raw) this.expandedFolders = JSON.parse(raw) || {};
      } catch (e) { this.expandedFolders = {}; }
    },
    toggleFolderExpand(path) {
      const p = this.normalizeFolderPath(path);
      if (!p) return;
      this.expandedFolders = Object.assign({}, this.expandedFolders, { [p]: !this.expandedFolders[p] });
      this.persistExpanded();
    },
    /* 自动展开某路径的祖先链（不含自身），使目标节点在树中可见 */
    autoExpandAncestors(path) {
      const parts = this.normalizeFolderPath(path).split('/').filter(Boolean);
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? cur + '/' + parts[i] : parts[i];
        this.expandedFolders[cur] = true;
      }
      this.persistExpanded();
    },
    /* 清理已不存在的目录的展开键，避免 localStorage 无限增长、
       以及「删掉 A 又新建同名 A」继承旧的展开状态 */
    pruneExpanded() {
      const live = new Set((this.folders || [])
        .map(f => this.normalizeFolderPath(f.path || f.folderPath || ''))
        .filter(Boolean));
      const next = {};
      Object.keys(this.expandedFolders || {}).forEach(k => {
        if (live.has(k)) next[k] = true;
      });
      this.expandedFolders = next;
      this.persistExpanded();
    },

    /* 拖拽：由递归组件 $emit 上来 */
    onTreeNodeDragover(path) { this.drag.target = path; },
    onTreeNodeDragleave() { this.drag.target = null; },
    onTreeNodeDrop(path, e) { return this.dropFolder(path, e); },

    selectFolder(path) {
      const next = this.normalizeFolderPath(path);
      if (next === this.folderPath) return;
      /* 方向感知转场：进入子目录（路径深度增加）→ view-forward，新目录从右侧
         推入、旧目录向左退出；返回上级/根目录（深度减少）→ view-back，方向相反。
         复用视图切换那套 .view-forward/back（design-system.css）：非线性
         cubic-bezier 缓动 + 逐格 paneItemIn 错峰入场，不再有早年「整体重挂载 +
         高度 FLIP」的整页抖动。navSeq++ 编进分支 key 触发 <transition>；
         lockStageHeight 把舞台锁在切换前高度 0.52s，兜住离场视图 absolute
         脱流造成的高度塌陷，保证转场期间 scrollHeight / innerHeight 恒定、
         fixed dock 零重排（机理同 setView，见 lockStageHeight 注释）。 */
      const curDepth = this.folderPath.split('/').filter(Boolean).length;
      const nextDepth = next.split('/').filter(Boolean).length;
      this.viewTransition = nextDepth > curDepth ? 'view-forward' : 'view-back';
      this.lockStageHeight();
      this.navSeq++;
      this.openMenu = null;
      this.folderPath = next;
      this.resetFileQuerySelection();
      try { localStorage.setItem('adminFolderPath', this.folderPath); } catch (e) {}
      /* 选中即展开祖先链，保证该节点在树里可见（对齐 index 的 selectUploadFolder） */
      if (next) this.autoExpandAncestors(next);
    },



    /* ================= 用量监控（KV + R2） ================= */
    toggleKvUsage() {
      this.kvUsage.visible = !this.kvUsage.visible;
      if (this.kvUsage.visible && !this.kvUsage.loaded && !this.kvUsage.loading) {
        this.loadKvUsage();
      }
    },

    async loadKvUsage() {
      this.kvUsage.loading = true;
      this.kvUsage.error = '';
      try {
        const r = await fetch('/api/manage/usage?_t=' + Date.now(), { credentials: 'include' }).then(r => r.json());
        if (!r.success) {
          this.kvUsage.configured = r.configured === false ? false : true;
          this.kvUsage.error = r.error || '查询失败';
          return;
        }
        this.kvUsage.configured = true;

        const plan = r.plan || {};
        this.kvUsage.planType = plan.type || '';
        this.kvUsage.detectionError = plan.detectionError || '';

        if (r.kv) {
          const st = r.kv.storage || {};
          const ops = r.kv.operations || {};
          this.kvUsage.kv = {
            error: r.kv.error || '',
            storage: {
              usedBytes: Number(st.usedBytes || 0),
              totalBytes: st.totalBytes != null ? Number(st.totalBytes) : null,
              keyCount: Number(st.keyCount || 0),
              usagePercent: st.usagePercent != null ? Number(st.usagePercent) : null
            },
            operations: {
              read:   { used: Number(ops.read?.used || 0),   limit: Number(ops.read?.limit || 0),   remaining: Number(ops.read?.remaining || 0) },
              write:  { used: Number(ops.write?.used || 0),  limit: Number(ops.write?.limit || 0),  remaining: Number(ops.write?.remaining || 0) },
              delete: { used: Number(ops.delete?.used || 0), limit: Number(ops.delete?.limit || 0), remaining: Number(ops.delete?.remaining || 0) },
              list:   { used: Number(ops.list?.used || 0),   limit: Number(ops.list?.limit || 0),   remaining: Number(ops.list?.remaining || 0) }
            }
          };
        }

        this.kvUsage.r2Available = r.r2Available !== false;
        this.kvUsage.r2Source = r.r2Source || null;
        this.kvUsage.r2Buckets = (r.r2 || []).map(bucket => ({
          binding: bucket.binding || '',
          bucketName: bucket.bucketName || '',
          source: bucket.source || 'binding',
          error: bucket.error || '',
          storage: {
            usedBytes: Number(bucket.storage?.usedBytes || 0),
            payloadSize: Number(bucket.storage?.payloadSize || 0),
            metadataSize: Number(bucket.storage?.metadataSize || 0),
            objectCount: Number(bucket.storage?.objectCount || 0),
            uploadCount: Number(bucket.storage?.uploadCount || 0),
            totalBytes: bucket.storage?.totalBytes != null ? Number(bucket.storage.totalBytes) : null,
            usagePercent: bucket.storage?.usagePercent != null ? Number(bucket.storage.usagePercent) : null
          },
          operations: {
            classA: {
              used: Number(bucket.operations?.classA?.used || 0),
              limit: Number(bucket.operations?.classA?.limit || 0),
              remaining: bucket.operations?.classA?.remaining != null ? Number(bucket.operations.classA.remaining) : null
            },
            classB: {
              used: Number(bucket.operations?.classB?.used || 0),
              limit: Number(bucket.operations?.classB?.limit || 0),
              remaining: bucket.operations?.classB?.remaining != null ? Number(bucket.operations.classB.remaining) : null
            }
          }
        }));

        this.kvUsage.date = r.date || '';
        this.kvUsage.resetAt = r.resetAt || '';

        /* D1 用量 */
        this.kvUsage.d1Available = r.d1Available !== false;
        if (r.d1) {
          const st = r.d1.storage || {};
          const ops = r.d1.operations || {};
          this.kvUsage.d1 = {
            error: '',
            storage: {
              usedBytes: Number(st.usedBytes || 0),
              totalBytes: st.totalBytes != null ? Number(st.totalBytes) : null,
              usagePercent: st.usagePercent != null ? Number(st.usagePercent) : null,
              sizeEstimated: st.sizeEstimated === true,
              rowsByTable: st.rowsByTable || {},
              tableCount: Number(st.tableCount || 0),
              expectedTableCount: Number(st.expectedTableCount || 0)
            },
            operations: {
              rowsRead:    { used: Number(ops.rowsRead?.used || 0),    limit: Number(ops.rowsRead?.limit || 0),    remaining: Number(ops.rowsRead?.remaining || 0) },
              rowsWritten: { used: Number(ops.rowsWritten?.used || 0), limit: Number(ops.rowsWritten?.limit || 0), remaining: Number(ops.rowsWritten?.remaining || 0) }
            },
            queries: r.d1.queries ? { read: Number(r.d1.queries.read || 0), write: Number(r.d1.queries.write || 0) } : null,
            rowsSource: r.d1.rowsSource || null,
            analyticsError: r.d1.analyticsError || '',
            schema: {
              healthy: r.d1.schema?.healthy === true,
              missing: r.d1.schema?.missing || [],
              error: r.d1.schema?.error || ''
            }
          };
        }
      } catch (e) {
        this.kvUsage.error = '网络异常，无法获取用量数据';
      } finally {
        this.kvUsage.loaded = true;
        this.kvUsage.loading = false;
      }
    },

    transferKindLabel(kind) { return TRANSFER_KINDS[kind] || '传输'; },
    transferStatusLabel(status) { return TRANSFER_STATES[status]?.[0] || '待确认'; },
    transferStatusClass(status) { return 'kv-transfer-card__status--' + (TRANSFER_STATES[status]?.[1] || 'warn'); },
    transferIcon(kind) { return 'fas ' + ({upload:'fa-arrow-up', download:'fa-arrow-down', move:'fa-arrow-right-arrow-left', airdrop:'fa-paper-plane'}[kind] || 'fa-file'); },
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
      const store = window.KVaultTransferRecords;
      if (event?.type === 'storage' && event.key && !event.key.startsWith(store?.prefix || 'kvault:transfer:')) return;
      try {
        this.transferRecords = store.list();
        this.transferRecordsError = false;
      } catch {
        this.transferRecordsError = true;
      }
    },

    async loadDeploymentVersion(force = false) {
      if (!this.deploymentVersionReady || this.deploymentVersionBusy ||
          (!force && Date.now() < this.deploymentVersionRecheckAt)) return;
      this.deploymentVersionBusy = true;
      this.deploymentVersionFailed = false;
      try {
        const data = await KVault.fetchJSON('/api/manage/version');
        if (!['unknown','unsupported','current','update','ahead','diverged','unrelated','unavailable'].includes(data?.status) ||
            (data.current && !/^[a-f0-9]{40}$/.test(data.current.commit)) ||
            (data.upstream && (!data.current || !/^[a-f0-9]{40}$/.test(data.upstream.commit)))) {
          throw new Error('Invalid deployment version response');
        }
        this.deploymentVersion = data;
        const ttl = Math.max(1000, Number(data.nextCheckAt) - Number(data.checkedAt));
        this.deploymentVersionRecheckAt = Date.now() + (Number.isFinite(ttl) ? Math.min(ttl, 600000) : 60000);
      } catch {
        this.deploymentVersionFailed = true;
        this.deploymentVersionRecheckAt = Date.now() + 30000;
      } finally {
        this.deploymentVersionBusy = false;
      }
    },

    /* ================= 板块分页导航（dock） ================= */
    /* 从真实路径末段取板块名；旧存储与接入入口保留兼容。
       非 /admin/* 的路径（如直接开 /admin.html）与未知段一律回落 'files'，
       由 mounted 里的 replaceState 一次性规范化成 /admin/<section>。 */
    sectionFromPath(path = location.pathname) {
      return adminSectionFromPath(path);
    },
    isLegacyStorageRoute(path = location.pathname) {
      return /^\/admin\/storage\/?$/.test(path);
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
    goSection(name, href = null) {
      if (name === 'access') name = 'system';
      if (!FILE_SUB_SECTIONS.includes(name) && !SECTION_ORDER.includes(name)) name = 'files';
      if (this.activeSection === name) return;
      if (this.activeSection === 'shares') this.clearCollectSecret();
      this.activeSection = name;
      try { history.pushState(null, '', href || (name === 'shares' ? this.collectTabHref(this.shareTab) : '/admin/' + name)); }
      catch (e) { /* 极端环境下 pushState 不可用：状态照切，只是地址栏不同步 */ }
      KVaultQuickLook.close();
      this.openMenu = null;
      this.closeAccessSheet();
      this._clearSettingsEntering();
      window.scrollTo(0, 0);
      this.onSectionEnter(name);
    },
    /* 进入板块时的按需加载：每个板块只在进入时拉自己的数据，
       避免首屏把各板块的接口一次性打满。 */
    onSectionEnter(name) {
      if (name === 'shares') {
        this.shareFilter = 'all';
        this.shareSearch = '';
        this.shareBundleSearch = '';
        this.loadShares();
        this.loadShareBundles();
        if (this.shareTab === 'collect') this.activateCollectPanel();
        // 隔空投送的设置卡片已迁到「分享」分区，数据也必须在这里加载。
        // 之前挂在 storage 分支下是搬迁时漏改的：进「分享」不加载 → airdropBackend
        // 保持初始 { name: null } → 误显示"未检测到 R2"；手动切天数走 @change
        // 才拉到数据，于是出现"一进来报错、点一下就好"的怪象。
        this.loadAirdropSettings();
        this.loadAirdropStats();
      } else if (name === 'trash') {
        this.loadTrash();
      } else if (name === 'transfers') {
        this.transferUnseen = false;
        this.dismissTransferNotice();
        this.loadTransferRecords();
      } else if (name === 'system') {
        this.loadDeploymentVersion();
        if (this.d1Upgrade && !this.d1UpgradeBusy) this.checkD1Upgrade();
        if (this.passkeyAvailable) this.loadPasskeys();
        const settingsRead = this.readSettingsForView();
        this.loadSettings(settingsRead);
        this.loadThumbSettings(settingsRead);
        this.loadWebdavMountRoot();
        this.tokenSecret = null;
        this.resetTokenForm();
        this.loadTokens();
      }
    },

    /* ================= Dock 滑动指示器：点击 / 跟手拖拽 =================
       用 Pointer Events 单通道覆盖鼠标 + 触摸；setPointerCapture 让指针移出
       dock 后仍能收到 move/up。touch-action:pan-y 把纵向留给页面滚动，
       只在横向明显占优时锁定手势。

       位移模型：位置 = 单一浮点 pos（单位：格）× 步长。
       pos 为整数 -> 落停某格；为小数 -> 停在两格之间。
       拖拽只改 pos，不叠加任何像素偏移（双变量叠加是「瞬移」的根因）。 */
    dockSlotRect() {
      const dock = this.$refs.dockEl;
      if (!dock) return null;
      const r = dock.getBoundingClientRect();
      const cs = getComputedStyle(dock);
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.borderLeftWidth) || 0);
      const padEnd = (parseFloat(cs.paddingRight) || 0) + (parseFloat(cs.borderRightWidth) || 0);
      const gap = parseFloat(cs.columnGap) || 0;
      const inner = r.width - pad - padEnd;
      const count = dock.querySelectorAll('[data-dock-slot]').length || 1;
      const slotW = (inner - gap * (count - 1)) / count;
      return { r, pad, gap, slotW, inner, step: slotW + gap, count };
    },
    /* 由 clientX 反推最近槽位（0..count-1），带边界夹取 */
    dockSlotFromX(clientX) {
      const g = this.dockSlotRect();
      if (!g || !g.slotW) return -1;
      const rel = clientX - g.r.left - g.pad;
      return Math.max(0, Math.min(g.count - 1, Math.round(rel / g.step)));
    },
    /* 把连续格位置直接写到 DOM（不走响应式，避免每帧 setState 掉帧） */
    setDockPos(v) {
      const el = this.$refs.dockEl;
      if (el) el.style.setProperty('--dock-pos', String(v));
    },
    /* 移除内联值，回落到模板里的整数落点，让 CSS 弹簧接手吸附 */
    clearDockPos() {
      const el = this.$refs.dockEl;
      if (el) el.style.removeProperty('--dock-pos');
    },
    onDockPointerDown(e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const btn = e.target && e.target.closest ? e.target.closest('[data-dock-slot]') : null;
      const slot = btn ? Number(btn.dataset.dockSlot) : this.dockSlotFromX(e.clientX);
      const d = this.dockDrag;
      d.active = true; d.lock = '';
      d.x0 = e.clientX; d.y0 = e.clientY;
      /* 从「当前指示器所在格」起步，而不是手指下的格 —— 轻拖不会先把胶囊弹过去 */
      d.pos0 = this.dockIndicatorIndex;
      d.pos = d.pos0;
      d.from = slot; d.to = slot; d.moved = false;
      d.pointerId = e.pointerId;
      d.el = e.currentTarget;
      /* 此处不 setPointerCapture：一旦捕获，按钮的原生 click 会被重定向到容器而丢失。
         只在真正锁定为横向拖拽后才捕获（见 onDockPointerMove）。 */
    },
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
    onDockPointerCancel() {
      const d = this.dockDrag;
      d.active = false; d.lock = '';
      this.clearDockPos();
    },
    onDockNavKey(event) {
      const slots = [...this.$refs.dockEl.querySelectorAll('[data-dock-slot]')];
      const index = slots.indexOf(event.target);
      if (index < 0 || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? slots.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + slots.length) % slots.length;
      slots[next].focus();
    },
    /* 统一入口：拖拽后的合成 click 直接吞掉 */
    onDockClick(slot, fn) {
      if (this._dockSuppressClick) return;
      if (typeof fn === 'function') fn();
    },
    /* 执行某个 dock 槽位对应的行为 */
    dockActivate(slot) {
      const name = SECTION_ORDER[slot];
      if (name) this.goSection(name);
    },

    opPercent(op) {
      if (!op || !op.limit) return 0;
      return Math.min(100, (op.used / op.limit) * 100).toFixed(1);
    },
    isOpLow(op) {
      if (!op || !op.limit) return 0;
      return op.remaining < op.limit * 0.2;
    },

    /* ================= 目录操作 ================= */
    folderNameProblem(name) {
      if (!name) return '请输入目录名称。';
      if (name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)) {
        return '请输入单个目录名称，不能包含斜杠或使用「.」「..」。';
      }
      return '';
    },
    createFolder() {
      this.openFolderNameEditor(this.normalizeFolderPath(this.folderPath));
    },
    showFileOperationDialog(dialog) {
      // Also reset a close interrupted by dialog removal or an external native close.
      fileDialogExits.get(dialog)?.reset();
      dialog.showModal();
    },
    fileOperationDialogClosing(dialog) {
      return !!dialog && fileDialogExits.has(dialog);
    },
    closeFileOperationDialog(dialog, afterClose) {
      if (!dialog?.open || this.fileOperationDialogClosing(dialog)) return;
      const content = dialog.firstElementChild;
      // Native close is the fallback (including reduced motion). There is no fake overlay
      // and no guessed timer: the CSS exit keeps native modality until the animation settles.
      if (!content || !dialog.getAnimations || this._prefersReducedMotion()) {
        dialog.close();
        afterClose?.();
        return;
      }
      // If dismissed mid-entry, start fading from what is on screen, not from full opacity.
      const interrupted = dialog.getAnimations().some(animation =>
        animation.animationName === 'adminFileDialogIn' && animation.playState === 'running');
      if (interrupted) {
        const panel = getComputedStyle(dialog), backdrop = getComputedStyle(dialog, '::backdrop');
        dialog.style.setProperty('--file-dialog-exit-opacity', panel.opacity);
        dialog.style.setProperty('--file-dialog-exit-transform', panel.transform);
        dialog.style.setProperty('--file-dialog-exit-backdrop', backdrop.opacity);
      }
      const wasInert = content.inert;
      const exit = { reset() {
        fileDialogExits.delete(dialog);
        content.inert = wasInert;
        dialog.removeAttribute('data-file-dialog-closing');
        if (interrupted) {
          for (const property of ['opacity', 'transform', 'backdrop']) {
            dialog.style.removeProperty('--file-dialog-exit-' + property);
          }
        }
      } };
      fileDialogExits.set(dialog, exit);
      content.inert = true;
      dialog.setAttribute('data-file-dialog-closing', '');
      const finish = () => {
        if (fileDialogExits.get(dialog) !== exit) return;
        if (dialog.open) dialog.close();
        exit.reset();
        afterClose?.();
      };
      const motion = dialog.getAnimations().find(animation => animation.animationName === 'adminFileDialogOut');
      if (motion?.finished) motion.finished.then(finish, finish);
      else finish();
    },
    restoreFolderDialogFocus() {
      // A successful move/rename can remove the row that opened this native dialog.
      // The browser handles normal cancellation; retain a useful stop if that row vanished.
      this.$nextTick(() => {
        if (document.activeElement === document.body && !document.querySelector('dialog[open]')) {
          this.$refs.fileSelectionToggle?.focus({ preventScroll: true });
        }
      });
    },
    openFolderNameEditor(parent, source = '') {
      const dialog = this.$refs.folderCreateDialog;
      if (!dialog || dialog.open) return;
      this.folderCreate = { parent, source, name: source.split('/').pop(), error: '' };
      this.showFileOperationDialog(dialog);
      this.$nextTick(() => {
        if (!dialog.open || this.fileOperationDialogClosing(dialog)) return;
        this.$refs.folderCreateName?.focus();
        if (source) this.$refs.folderCreateName?.select();
      });
    },
    closeFolderCreate() {
      this.closeFileOperationDialog(this.$refs.folderCreateDialog);
    },
    async submitCreateFolder() {
      const dialog = this.$refs.folderCreateDialog;
      if (!dialog?.open || this.fileOperationDialogClosing(dialog)) return;
      const { parent, source } = this.folderCreate;
      const name = String(this.folderCreate.name || '').trim();
      const path = parent ? parent + '/' + name : name;
      if (source && path === source) return;
      this.folderCreate.error = this.folderNameProblem(name);
      if (!this.folderCreate.error && source && (this.folderLoading || this.folderLoadError)) {
        this.folderCreate.error = '目录列表暂不可用，请稍后重试。';
      }
      if (!this.folderCreate.error && source && this.moveFolderIndex.has(path)) {
        this.folderCreate.error = '同一位置已有这个名称的目录。';
      }
      if (this.folderCreate.error) {
        this.$refs.folderCreateName?.focus();
        return;
      }
      this.closeFolderCreate();
      if (source) return this.applyFolderRename(source, path);

      // 乐观更新：先本地插入目录，界面即时响应；请求转后台，失败回滚
      const foldersSnapshot = this.folders;
      const expandedSnapshot = Object.assign({}, this.expandedFolders);
      const exists = (this.folders || []).some(f => this.normalizeFolderPath(f.path) === path);
      if (!exists) {
        this.folders = [...(this.folders || []), { path, name: path.split('/').pop() || path, depth: path.split('/').length, fileCount: 0 }];
      }
      /* 新目录作为「当前目录」的子节点出现在树里：展开祖先链让它可见、
       自身也展开、并选中它 —— 全程不跳页，只是树内的展开 + 高亮迁移。 */
      this.autoExpandAncestors(path);
      this.expandedFolders = Object.assign({}, this.expandedFolders, { [path]: true });
      this.persistExpanded();
      this.selectFolder(path);

      try {
        /* 成功判定必须放在被追踪函数内部：HTTP 500 不会让 fetch reject，
           只有在 track() 内部抛错，状态机才会走「失败→重试→红点」链路。
           settle:'evidence'：请求成功后黄点保持，等验证管理器读到确切 KV
           证据（目录列表里真的有这个路径）才点亮绿点 */
        const r = await this._syncTrack(async () => {
          const res = await fetch('/api/manage/folders', {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path })
          });
          const d = await res.json();
          if (!res.ok || !d.success) throw new Error(KVault.errorMessage(d, '创建失败'));
          return d;
        }, '新建目录', { settle: 'evidence' });
        this.showToast('目录已创建', 'success');
        /* 防回退登记 + 证据验证：KV 最终一致窗口内普通刷新拿到的旧数据
           会被丢弃；绿点要等 fresh 读回列表里真的出现这个目录才亮 */
        this.rememberFolderOp({ type: 'create', path });
        if (this.syncVerifier) this.syncVerifier.queueVerify([{ type: 'create', path }], '新建目录');
      } catch (e) {
        this.folders = foldersSnapshot;
        /* 展开态与选中态一并回滚，避免留下「指向不存在目录」的展开键 */
        this.expandedFolders = expandedSnapshot;
        this.persistExpanded();
        /* 追踪器失败时已弹过 toast（e._syncedShown），这里不再重复提示 */
        if (!e || !e._syncedShown) this.showToast(e.message || '创建失败', 'error');
      }
    },

    /* 工具栏入口：重命名「当前选中目录」 */
    async renameFolder() { return this.renameFolderAt(this.folderPath); },

    /* 重命名实现：path 为要改的目录（行内按钮传 node.path，工具栏传 folderPath）。
       根目录不可改名，空路径直接返回。 */
    async renameFolderAt(path) {
      const source = this.normalizeFolderPath(path || '');
      if (!source) return;
      this.openFolderNameEditor(this.moveParentPath(source), source);
    },

    async applyFolderRename(source, target) {
      const prefix = source + '/';

      // 乐观更新：先本地改目录树与当前路径，界面即时响应；请求转后台，失败回滚
      const foldersSnapshot = this.folders;
      const pathSnapshot = this.folderPath;
      const expandedSnapshot = Object.assign({}, this.expandedFolders);
      this.folders = this.folders.map(f => {
        const p = this.normalizeFolderPath(f.path);
        if (p === source) return Object.assign({}, f, { path: target, name: target.split('/').pop() || target });
        if (p.startsWith(prefix)) {
          const np = target + p.slice(source.length);
          return Object.assign({}, f, { path: np, name: np.split('/').pop() || np });
        }
        return f;
      });
      /* 当前路径若位于被改目录内，跟着一起迁移；否则保持不动
         （行内重命名一个「非当前」目录时不该把右侧内容切走） */
      const inRenamed = this.folderPath === source || this.folderPath.startsWith(prefix);
      if (inRenamed) {
        const suffix = this.folderPath.slice(source.length);
        this.folderPath = target + suffix;
        try { localStorage.setItem('adminFolderPath', this.folderPath); } catch (e) {}
      }
      /* 展开态键随路径迁移，保住用户已展开的层级 */
      const nextExpanded = {};
      Object.keys(expandedSnapshot).forEach(k => {
        if (k === source) nextExpanded[target] = true;
        else if (k.startsWith(prefix)) nextExpanded[target + k.slice(source.length)] = true;
        else nextExpanded[k] = true;
      });
      this.expandedFolders = nextExpanded;
      this.persistExpanded();

      try {
        /* 成功判定在追踪函数内部（理由同上），失败才触发重试与红点。
           settle:'evidence'：请求成功后黄点保持，等验证管理器确认
           「新路径已出现、旧路径已消失」才点亮绿点 */
        const r = await this._syncTrack(async () => {
          const res = await fetch('/api/manage/folders', {
            method: 'PUT', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sourcePath: source, targetPath: target })
          });
          const d = await res.json();
          if (!res.ok || !d.success) throw new Error(KVault.errorMessage(d, '重命名失败'));
          return d;
        }, '重命名目录', { settle: 'evidence' });
        this.showToast('目录已重命名', 'success');
        /* 防回退登记 + 证据验证：子目录一并登记/验证（旧路径不该再出现、
           新路径必须真的在），否则 KV 传播期间旧子目录可能闪回 */
        const oldPaths = foldersSnapshot
          .map(f => this.normalizeFolderPath(f.path))
          .filter(p => p === source || p.startsWith(prefix));
        const newPaths = oldPaths.map(p => p === source ? target : target + p.slice(source.length));
        oldPaths.forEach(p => this.rememberFolderOp({ type: 'delete', path: p }));
        newPaths.forEach(p => this.rememberFolderOp({ type: 'create', path: p }));
        if (this.syncVerifier) {
          const expected = oldPaths.map(p => ({ type: 'delete', path: p }))
            .concat(newPaths.map(p => ({ type: 'create', path: p })));
          this.syncVerifier.queueVerify(expected, '重命名目录');
        }
      } catch (e) {
        this.folders = foldersSnapshot;
        this.folderPath = pathSnapshot;
        this.expandedFolders = expandedSnapshot;
        this.persistExpanded();
        try { localStorage.setItem('adminFolderPath', pathSnapshot); } catch (e2) {}
        if (!e || !e._syncedShown) this.showToast(e.message || '重命名失败', 'error');
      }
    },

    /* 递归组件 @rename 回调：node → path */
    handleRenameFolderNode(node) { if (node && node.path) this.renameFolderAt(node.path); },

    /* 删除目录：把目录内文件移回根目录（文件不删、直链不失效）。
       后端要逐个改写目录内所有文件的 metadata，文件多时为串行耗时可达数秒。
       因此这里采用【乐观更新】：先本地移除目录并跳回父目录，界面即时响应；
       请求在后台进行，成功静默校正、失败回滚。 */
    /* 工具栏入口：删除「当前选中目录」 */
    async deleteFolder() { return this.deleteFolderAt(this.folderPath); },

    /* 删除实现：path 为要删的目录（行内按钮传 node.path，工具栏传 folderPath）。
       根目录不可删，空路径直接返回。 */
    async deleteFolderAt(path) {
      const target = this.normalizeFolderPath(path);
      if (!target || this.trashBusy) return;
      const ok = await this.askConfirm(
        '将此文件夹及其全部文件和子文件夹移入回收站？可以按原目录层级恢复。',
        '将文件夹移入回收站', true
      );
      if (ok) await this.applyTrash('trash', [{ id: target, kind: 'folder' }]);
    },

    /* 递归组件 @delete 回调：node → path */
    handleDeleteFolderNode(node) { if (node && node.path) this.deleteFolderAt(node.path); },

    /* ================= 拖拽移动 ================= */
    dragStart(item, e) {
      if (!this.desktopDrag || this._entryPointerType !== 'mouse' ||
          (item.selected && this.selectedFolders.length && this.selectedCount > 1)) {
        e.preventDefault();
        return;
      }
      this.cancelCardPress();
      if (item && item.__isFolder) {
        const folderPath = this.normalizeFolderPath(item.path || '');
        if (!folderPath) return;
        this.drag.folderPath = folderPath;
        this.drag.ids = [];
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', 'folder:' + folderPath);
        }
        return;
      }
      const ids = (item.selected && this.selectedFiles.length)
        ? this.selectedFiles.map(f => f.id || f.name)
        : [item.id || item.name];
      this.drag.folderPath = '';
      this.drag.ids = ids;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', ids.join(','));
      }
    },
    dragEnd() { this.drag.ids = []; this.drag.folderPath = ''; this.drag.target = null; },
    onEntryDragOver(item, event) {
      const source = this.drag.folderPath;
      if (!item.__isFolder || !this.desktopDrag || (!this.drag.ids.length && !source)) return;
      if (source && (item.path === source || item.path.startsWith(source + '/'))) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      this.drag.target = item.path;
    },
    onEntryDragLeave(item, event) {
      if (this.drag.target === item.path && !event.currentTarget.contains(event.relatedTarget)) {
        this.drag.target = null;
      }
    },

    async dropFolder(path, e) {
      e.preventDefault();
      if (!this.desktopDrag || (!this.drag.folderPath && !this.drag.ids.length)) return;
      const draggingFolder = this.drag.folderPath;
      if (draggingFolder) {
        this.dragEnd();
        try {
          await this.moveFolderInto(draggingFolder, path);
        } catch (err) {
          this.showToast(err.message || '移动文件夹失败', 'error');
        }
        return;
      }
      const ids = this.drag.ids;
      const files = ids.map(id => this.files.find(f => (f.id || f.name) === id)).filter(Boolean);
      this.dragEnd();
      if (!files.length) return;
      try {
        await this.moveTo(files, path);
      } catch (err) {
        this.showToast(err.message || '移动失败', 'error');
      }
    },

    moveParentPath(path) {
      const i = path.lastIndexOf('/');
      return i < 0 ? '' : path.slice(0, i);
    },
    moveFileParent(file) {
      return this.normalizeFolderPath(file.metadata?.folderPath || '');
    },
    isInsideMoveSource(path) {
      return this.moveFolderSources.some(source => path === source || path.startsWith(source + '/'));
    },
    moveDestinationProblem(path) {
      if (this.isInsideMoveSource(path)) return '不能移动到自身或子目录内。';
      if (!this.moveFolderIndex.has(path)) return '目标目录已不存在，请重新选择。';
      const names = new Set();
      let changes = this.moveFiles.some(f => this.moveFileParent(f) !== path);
      for (const src of this.moveFolderSources) {
        const name = src.split('/').pop();
        const target = path ? path + '/' + name : name;
        if (names.has(name) || (target !== src && this.moveFolderIndex.has(target))) {
          return '目标位置会有同名文件夹，请选择其他目录。';
        }
        names.add(name);
        changes ||= target !== src;
      }
      return changes ? '' : '项目已在此处，请选择其他目录。';
    },
    openMove(files) {
      if (files && !Array.isArray(files)) files = [files];
      files = files || this.selectedFiles;
      if (!files.length) { this.showToast('请先选择文件', 'error'); return; }
      this.showMovePicker(files, [], files.length === 1 ? this.moveFileParent(files[0]) : this.folderPath);
    },
    openMoveFolder(path) {
      const source = this.normalizeFolderPath(path || '');
      if (source) this.showMovePicker([], [source], this.moveParentPath(source));
    },
    showMovePicker(files, folders, start) {
      const dialog = this.$refs.movePickerDialog;
      if (!dialog || dialog.open || this.moveBusy) return;
      const all = [...new Set(folders.map(p => this.normalizeFolderPath(p)).filter(Boolean))];
      this.moveFolderSources = all.filter(p => !all.some(a => p.startsWith(a + '/')));
      this.moveFiles = files.filter(f => !this.isInsideMoveSource(this.moveFileParent(f)));
      this.openMenu = null;
      this.moveVisible = true;
      this.browseMoveTarget(!this.isInsideMoveSource(start) && this.moveFolderIndex.has(start) ? start : '', false);
      this.showFileOperationDialog(dialog);
      this.$nextTick(() => {
        if (dialog.open && !this.fileOperationDialogClosing(dialog)) this.$refs.movePickerHeading?.focus({ preventScroll: true });
      });
    },
    browseMoveTarget(path, focus = true) {
      if (this.moveBusy || this.isInsideMoveSource(path) || !this.moveFolderIndex.has(path)) return;
      this.moveTarget = path;
      this.moveSearch = '';
      this.moveLimit = 50;
      this.moveNewOpen = false;
      this.newFolder = '';
      this.moveNewError = '';
      this.moveError = '';
      this.$nextTick(() => {
        const list = this.$refs.moveFolderList, nav = this.$refs.moveBreadcrumbs;
        if (list) list.scrollTop = 0;
        if (nav) nav.scrollLeft = nav.scrollWidth;
        if (focus) nav?.querySelector('[aria-current="location"]')?.focus({ preventScroll: true });
      });
    },
    handleMoveFolderNode(node) { if (node && node.path) this.openMoveFolder(node.path); },

    async requestMoveStep(task, url, options) {
      let response, result;
      try {
        response = await fetch(url, options);
        result = await response.json();
      } catch (error) {
        task?.finish({status:'unknown', detail:'未取得服务端回执，请刷新文件列表核对结果。'});
        throw error;
      }
      if (response.ok === false || result?.success !== true) {
        const unknown = response.status >= 500 || typeof result?.success !== 'boolean';
        const detail = KVault.errorMessage(result, '未能确认移动结果');
        task?.finish({status: unknown ? 'unknown' : 'failed', detail});
        throw new Error(detail);
      }
      return result;
    },
    async moveFolderInto(sourcePath, targetParentPath, opts = {}) {
      const source = this.normalizeFolderPath(sourcePath || '');
      const parent = this.normalizeFolderPath(targetParentPath || '');
      if (!source) return false;
      const folderName = source.split('/').pop();
      const targetPath = this.normalizeFolderPath(parent ? parent + '/' + folderName : folderName);
      if (targetPath === source) {
        if (!opts.silent) this.showToast('文件夹已在目标目录下，无需移动', 'info');
        return false;
      }
      if (targetPath === source || targetPath.startsWith(source + '/')) {
        throw new Error('不能将文件夹移动到自身或子目录内');
      }
      const task = window.KVaultTransferCenter?.begin({kind:'move', name:folderName, status:'running', detail:'正在移动文件夹'});
      await this.requestMoveStep(task, '/api/manage/folders', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: source, targetPath })
      });
      task?.finish({status:'done', detail:'文件夹已移动到 ' + (parent || '根目录')});

      if (this.folderPath === source || this.folderPath.startsWith(source + '/')) {
        const suffix = this.folderPath === source ? '' : this.folderPath.slice(source.length);
        this.folderPath = targetPath + suffix;
        try { localStorage.setItem('adminFolderPath', this.folderPath); } catch (e) {}
      }
      if (!opts.silent) {
        if (!task) this.showToast(`已将文件夹移动到 ${parent || '根目录'}`, 'success');
        await this.refresh();
      }
      return true;
    },

    async executeMoveModal(targetParent) {
      const folders = this.moveFolderSources.slice();
      const files = this.moveFiles.filter(f => this.moveFileParent(f) !== targetParent);
      let moved = 0;
      try {
        for (const src of folders) {
          if (this.moveParentPath(src) === targetParent) continue;
          await this.moveFolderInto(src, targetParent, { silent: true });
          moved++;
          // A later failure must not retry a folder that already moved.
          this.moveFolderSources = this.moveFolderSources.filter(p => p !== src);
        }
        if (files.length) {
          await this.moveTo(files, targetParent);
        } else if (moved) {
          if (!window.KVaultTransferCenter) this.showToast('已移动 ' + moved + ' 个文件夹到 ' + (targetParent || '根目录'), 'success');
          this.clearSelection();
          await this.refresh();
        }
      } catch (error) {
        if (moved) {
          await this.refresh();
          throw new Error('已移动 ' + moved + ' 个文件夹；其余未完成：' + (error.message || '移动失败'));
        }
        throw error;
      }
    },
    closeMovePicker() {
      if (this.moveBusy) return;
      this.closeFileOperationDialog(this.$refs.movePickerDialog, () => {
        this.moveVisible = false;
        this.moveFiles = [];
        this.moveFolderSources = [];
      });
    },
    async confirmMove() {
      if (!this.moveVisible || this.fileOperationDialogClosing(this.$refs.movePickerDialog) ||
          this.moveBusy || this.moveNewOpen || this.folderLoading || this.folderLoadError) return;
      this.moveError = this.moveDestinationProblem(this.moveTarget);
      if (this.moveError) return;
      this.moveBusy = true;
      try {
        await this.executeMoveModal(this.moveTarget);
      } catch (e) {
        this.moveError = e.message || '移动失败';
        return;
      } finally {
        this.moveBusy = false;
      }
      this.closeMovePicker();
    },
    toggleMoveNew() {
      if (this.moveBusy) return;
      this.moveNewOpen = !this.moveNewOpen;
      this.newFolder = '';
      this.moveError = this.moveNewError = '';
      this.$nextTick(() => (this.moveNewOpen ? this.$refs.moveNewName : this.$refs.moveNewToggle)?.focus());
    },
    async createMoveDestination() {
      if (!this.moveVisible || this.fileOperationDialogClosing(this.$refs.movePickerDialog) ||
          !this.moveNewOpen || this.moveBusy || this.folderLoading || this.folderLoadError) return;
      const name = String(this.newFolder || '').trim();
      const parent = this.moveTarget;
      const path = parent ? parent + '/' + name : name;
      this.moveNewError = this.folderNameProblem(name);
      if (!this.moveNewError && (this.isInsideMoveSource(path) || !this.moveFolderIndex.has(parent))) this.moveNewError = '不能在此位置创建目录。';
      if (!this.moveNewError && this.moveFolderIndex.has(path)) this.moveNewError = '同一位置已有这个名称的目录。';
      if (this.moveNewError) { this.$refs.moveNewName?.focus(); return; }
      this.moveBusy = true;
      try {
        const res = await fetch('/api/manage/folders', {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path })
        });
        const r = await res.json();
        if (!res.ok || !r.success) throw new Error(KVault.errorMessage(r, '创建失败'));
        if (!this.moveFolderIndex.has(path)) this.folders = [...this.folders, { path, name, fileCount: 0 }];
        this.rememberFolderOp({ type: 'create', path });
      } catch (e) {
        this.moveNewError = e.message || '创建失败';
        return;
      } finally {
        this.moveBusy = false;
      }
      this.browseMoveTarget(path);
    },

    async moveTo(files, target) {
      const ids = files.map(f => f.id || f.name).filter(Boolean);
      const payload = files.map(f => ({
        id: f.id || f.name,
        name: f.name,
        key: f.key || '',
        fileName: (f.metadata && f.metadata.fileName) || '',
        metadata: {
          id: (f.metadata && f.metadata.id) || '',
          fileId: (f.metadata && f.metadata.fileId) || '',
          fileName: (f.metadata && f.metadata.fileName) || ''
        }
      }));

      if (!ids.length) return;
      const name = ids.length === 1 ? (files[0].metadata?.fileName || files[0].name) : ids.length + ' 个文件';
      const task = window.KVaultTransferCenter?.begin({kind:'move', name, status:'running', detail:'正在移动到 ' + (target || '根目录')});
      const r = await this.requestMoveStep(task, '/api/manage/files/move-folder', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, files: payload, targetFolderPath: target })
      });
      const requested = Number.isSafeInteger(r.requested) ? r.requested : ids.length;
      if (requested <= 0 || !Number.isSafeInteger(r.moved) || r.moved < 0 || r.moved > requested) {
        task?.finish({status:'unknown', detail:'未取得有效移动数量，请刷新文件列表核对。'});
        throw new Error('服务端未确认移动数量');
      }
      const detail = `已移动 ${r.moved}/${requested} 个文件到 ${target || '根目录'}`;
      task?.finish({status:r.moved === requested ? 'done' : 'failed', detail});
      if (!r.moved) throw new Error('没有移动任何文件');
      if (!task) this.showToast(detail, r.moved === requested ? 'success' : 'info');
      this.clearSelection();
      await this.refresh();
    },

    /* 清空选择的同时退出长按多选模式 —— 二者是同一状态的两面，
       只清 selected 而留下 longPressActive 会让界面停在"点一下变选中"的怪状态。 */
    finishFileSelection() {
      this.clearSelection();
      this.$refs.fileSelectionToggle?.focus({ preventScroll:true });
    },
    clearSelection() {
      this.files.forEach(f => { f.selected = false; });
      this.selectedFolders = [];
      this.longPressActive = false;
      this.selectionAnchor = null;
    },

    /* ================= 单文件操作 ================= */
    async toggleLike(item) {
      const old = !!item.metadata.liked;
      item.metadata.liked = !old;
      try {
        const r = await fetch('/api/manage/toggleLike/' + encodeURIComponent(item.name), { credentials: 'include' }).then(r => r.json());
        if (!r.success) throw 0;
        this.showToast(item.metadata.liked ? '已加入收藏' : '已取消收藏', 'success');
            } catch (e) {
        item.metadata.liked = old;
        this.showToast('操作失败', 'error');
      }
    },

    /* ================= 回收站 ================= */
    _prefersReducedMotion() {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    },
    _setNameList(prop, names, active) {
      if (!names || !names.length) return;
      const targets = new Set(names);
      if (active) {
        const next = this[prop].slice();
        targets.forEach(n => { if (!next.includes(n)) next.push(n); });
        this[prop] = next;
      } else {
        this[prop] = this[prop].filter(n => !targets.has(n));
      }
    },
    _setTrashing(names, active) { this._setNameList('trashingNames', names, active); },
    _setDeleting(names, active) { this._setNameList('deletingNames', names, active); },
    _clearRestoring(names) {
      if (!names || !names.length) return;
      const timers = this._restoreTimers;
      if (timers) {
        names.forEach(n => {
          if (timers[n]) { clearTimeout(timers[n]); delete timers[n]; }
        });
      }
      this._setNameList('restoringNames', names, false);
    },
    _beginRestoring(names) {
      if (!names || !names.length) return;
      const timers = this._restoreTimers || (this._restoreTimers = Object.create(null));
      names.forEach(n => {
        if (timers[n]) { clearTimeout(timers[n]); delete timers[n]; }
      });
      this._setNameList('restoringNames', names, true);
    },
    _finishRestoring(names) {
      if (!names || !names.length) return;
      if (this._prefersReducedMotion()) {
        this._clearRestoring(names);
        return;
      }
      const timers = this._restoreTimers || (this._restoreTimers = Object.create(null));
      names.forEach(n => {
        if (timers[n]) clearTimeout(timers[n]);
        timers[n] = setTimeout(() => {
          delete timers[n];
          this._setNameList('restoringNames', [n], false);
        }, RESTORE_ANIM_MS + 80);
      });
    },
    _captureEntryRects(excludeKeys = null) {
      if (this.activeSection !== 'files' || this._prefersReducedMotion()) return null;
      const stage = this.$refs.viewStage;
      const list = stage?.querySelector('[data-entry-collection]:not([inert])');
      if (!stage || !list) return null;
      const rects = new Map();
      const nodes = list.querySelectorAll('[data-file-entry]');
      for (const el of nodes) {
        const key = el.getAttribute('data-entry-key');
        if (!key || (excludeKeys && excludeKeys.has(key))) continue;
        rects.set(key, el.getBoundingClientRect());
      }
      return {
        rects,
        stageHeight: Math.round(stage.getBoundingClientRect().height),
        hadEntries: this.pageEntries.length > 0,
      };
    },
    _settleStageHeightAfterReflow(fromH, toH, duration = REFLOW_ANIM_MS, yKeep = window.scrollY) {
      const stage = this.$refs.viewStage;
      if (!stage || this.stageLocking || !(fromH > toH + 2) || this._prefersReducedMotion()) return;
      if (this._stageSettleRaf) { cancelAnimationFrame(this._stageSettleRaf); this._stageSettleRaf = 0; }
      this.stageSettling = true;
      stage.style.setProperty('--stage-lock-h', fromH + 'px');
      if (window.scrollY !== yKeep) window.scrollTo(0, yKeep);
      const y0 = window.scrollY;
      const newSH = document.documentElement.scrollHeight - fromH + toH;
      const y1 = Math.max(0, newSH - window.innerHeight);
      const needScrollSettle = y0 > y1;
      const t0 = performance.now();
      const tick = (now) => {
        const p = Math.min(1, (now - t0) / duration);
        const e = 1 - Math.pow(1 - p, 3);
        stage.style.setProperty('--stage-lock-h', Math.round(fromH + (toH - fromH) * e) + 'px');
        if (needScrollSettle) {
          const y = Math.round(y0 + (y1 - y0) * e);
          if (y !== window.scrollY) window.scrollTo(0, y);
        }
        if (p < 1) {
          this._stageSettleRaf = requestAnimationFrame(tick);
        } else {
          this._stageSettleRaf = 0;
          this.stageSettling = false;
          stage.style.removeProperty('--stage-lock-h');
        }
      };
      this._stageSettleRaf = requestAnimationFrame(tick);
    },
    _playEntryFlip(snapshot) {
      if (!snapshot || this.activeSection !== 'files' || this._prefersReducedMotion()) return;
      const stage = this.$refs.viewStage;
      const list = stage?.querySelector('[data-entry-collection]:not([inert])');
      if (!stage || !list) return;
      const yKeep = window.scrollY;
      const entries = Array.from(list.querySelectorAll('[data-file-entry]'));
      for (const el of entries) {
        if (el._kvFlipAnim) { el._kvFlipAnim.cancel(); el._kvFlipAnim = null; }
      }
      const lastRects = entries.map(el => el.getBoundingClientRect());
      const nextStageHeight = Math.round(stage.getBoundingClientRect().height);
      let matched = 0;
      for (const el of entries) {
        if (snapshot.rects.has(el.getAttribute('data-entry-key'))) matched++;
      }
      if (snapshot.stageHeight > nextStageHeight + 2) {
        this._settleStageHeightAfterReflow(snapshot.stageHeight, nextStageHeight, REFLOW_ANIM_MS, yKeep);
      }
      for (let i = 0; i < entries.length; i++) {
        const el = entries[i];
        if (typeof el.animate !== 'function') continue;
        const key = el.getAttribute('data-entry-key');
        const first = snapshot.rects.get(key);
        if (first) {
          const last = lastRects[i];
          const dx = first.left - last.left;
          const dy = first.top - last.top;
          if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
            const anim = el.animate(
              [
                { transform: `translate3d(${dx}px, ${dy}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: REFLOW_ANIM_MS, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            el._kvFlipAnim = anim;
            anim.onfinish = anim.oncancel = () => { if (el._kvFlipAnim === anim) el._kvFlipAnim = null; };
          }
        } else if (matched > 0 && !el.classList.contains('is-restoring')) {
          const anim = el.animate(
            [
              { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.95)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            ],
            { duration: REFLOW_ANIM_MS, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
          );
          el._kvFlipAnim = anim;
          anim.onfinish = anim.oncancel = () => { if (el._kvFlipAnim === anim) el._kvFlipAnim = null; };
        }
      }
      if (!entries.length && snapshot.hadEntries) {
        const empty = list.querySelector('.empty-state');
        if (empty && typeof empty.animate === 'function') {
          empty.animate(
            [
              { opacity: 0, transform: 'translate3d(0, 8px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ],
            { duration: 240, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
          );
        }
      }
    },

    trashKey(item) { return (item.kind || 'file') + ':' + item.id; },
    trashOriginalFolder(item) {
      const path = item.folderPath || '';
      return (item.kind === 'folder' ? this.entryParent({ __isFolder: true, path }) : path) || '根目录';
    },
    toggleTrashSelection() {
      this.trashChecked = this.trashChecked.length === this.trashItems.length
        ? [] : this.trashItems.map(item => this.trashKey(item));
    },
    async loadTrash(offset = 0) {
      const seq = ++this._trashListSeq;
      this.trashLoadOffset = offset;
      this.trashLoading = true;
      this.trashError = '';
      try {
        const data = await KVault.fetchJSON('/api/manage/trash?offset=' + offset);
        if (!data?.success) throw new Error('无法读取回收站。');
        if (seq !== this._trashListSeq) return;
        this.trashItems = offset ? this.trashItems.concat(data.entries) : data.entries;
        this.trashNext = data.next;
        const visible = new Set(this.trashItems.map(item => this.trashKey(item)));
        this.trashChecked = this.trashChecked.filter(key => visible.has(key));
      } catch (e) {
        if (seq === this._trashListSeq) this.trashError = e.message || '回收站加载失败。';
      } finally {
        if (seq === this._trashListSeq) this.trashLoading = false;
      }
    },

    async applyTrash(action, items) {
      if (!items.length || this.trashBusy) return;
      this.trashBusy = true;
      const changed = [];
      const errors = [];
      const purging = action === 'purge' || (action === 'resume' && items.some(item => item.operation === 'purge'));
      const purgeDetails = [];
      this.trashBusyMessage = purging ? '正在彻底删除所选项目…' : '正在处理所选项目…';
      if (purging) this.trashPurgeResult = null;
      let completed = action;
      const trashStartedAt = performance.now();
      const pendingNames = action === 'trash'
        ? items.map(item => item.kind === 'folder'
          ? 'dir:' + this.normalizeFolderPath(item.folderPath || item.id)
          : item.id).filter(Boolean)
        : [];
      let activeDeletingNames = [];
      let activeRestoringNames = [];
      if (pendingNames.length) {
        this._clearRestoring(pendingNames);
        this._setTrashing(pendingNames, true);
      }
      const sortedItems = action === 'restore'
        ? items.slice().sort((a, b) => {
          const depth = item => item.kind === 'folder' ? item.folderPath.split('/').length : Infinity;
          return depth(a) - depth(b);
        })
        : items;
      try {
        for (const item of sortedItems) {
          const telegramCleanup = [];
          const name = item.name || item.id;
          const path = item.kind === 'folder' ? item.folderPath : [item.folderPath, name].filter(Boolean).join('/');
          try {
            let data;
            let operation;
            if (action === 'trash' && item.kind === 'folder') operation = 'tree:' + crypto.randomUUID();
            let body = { action, kind: item.kind || 'file', id: item.id, trashedAt: item.trashedAt, operation };
            let continuationRetries = 0;
            do {
              try {
                data = await KVault.fetchJSON('/api/manage/trash', { method: 'POST', body });
                continuationRetries = 0;
              } catch (error) {
                if (body.action !== 'resume' || error.status !== 404 || continuationRetries >= 3) throw error;
                data = { success: true, pending: true, retryAfter: 1200 * 2 ** continuationRetries++ };
              }
              if (!data?.success) throw new Error('回收站操作失败。');
              if (data.telegramCleanup) telegramCleanup.push(data.telegramCleanup);
              if (data.pending && data.entry?.processing) {
                body = { action: 'resume', kind: 'folder', id: data.entry.id, trashedAt: data.entry.trashedAt };
              }
              if (data.pending && data.retryAfter) {
                await new Promise(resolve => setTimeout(resolve, data.retryAfter));
              }
            } while (data.pending);
            changed.push({ item, data });
            if ((purging || data.completedAction === 'purge') && (telegramCleanup.length || ['telegram', 'kv'].includes(item.storage))) {
              purgeDetails.push({ key: this.trashKey(item), name: path || name, telegram: this.telegramPurgeMessage(telegramCleanup) });
            }
          } catch (error) {
            const message = error.message || '未收到删除完成的确认。';
            errors.push(name + ' — ' + message);
            if (purging) purgeDetails.push({
              key: this.trashKey(item), name: path || name, error: message,
              telegram: telegramCleanup.length ? this.telegramPurgeMessage(telegramCleanup) : '',
            });
          }
        }
        completed = action === 'resume' ? changed[0]?.data.completedAction : action;
        if (changed.length && completed === 'trash') {
          const paths = changed
            .filter(({ item }) => item.kind === 'folder')
            .map(({ item, data }) => this.normalizeFolderPath(data.entry?.folderPath || item.folderPath || item.id))
            .filter(Boolean);
          const changedFiles = new Set(changed.filter(({ item }) => item.kind !== 'folder').map(({ item }) => item.id));
          const inDeletedFolder = (folderPath) => {
            const p = this.normalizeFolderPath(folderPath || '');
            return paths.some(parent => p === parent || p.startsWith(parent + '/'));
          };
          const removeDeletedLocally = () => {
            this.selectedFolders = this.selectedFolders.filter(path => !inDeletedFolder(path));
            this.selectedFiles.forEach(file => {
              if (changedFiles.has(file.name) || inDeletedFolder(file.metadata?.folderPath)) {
                file.selected = false;
              }
            });
            if (!this.selectedCount) this.longPressActive = false;
            this.files = this.files.filter(file =>
              !changedFiles.has(file.name) && !(paths.length && inDeletedFolder(file.metadata?.folderPath)));
            this.total = this.files.length;
            if (paths.length) {
              this.folders = (this.folders || []).filter(folder => !inDeletedFolder(folder.path || folder.folderPath));
              this.pruneExpanded();
            }
            this.currentPage = Math.min(this.currentPage, this.totalPages);
          };
          const current = paths.find(path => this.folderPath === path || this.folderPath.startsWith(path + '/'));
          if (current != null) {
            removeDeletedLocally();
            if (pendingNames.length) this._setTrashing(pendingNames, false);
            this.selectFolder(current.split('/').slice(0, -1).join('/'));
          } else {
            const visibleDeletedNames = new Set([...changedFiles, ...paths.map(path => 'dir:' + path)]);
            const excludeKeys = new Set();
            this.pageEntries.forEach(entry => {
              const hit = visibleDeletedNames.has(entry.name) ||
                (paths.length && inDeletedFolder(entry.__isFolder ? entry.path : entry.metadata?.folderPath));
              if (hit) {
                visibleDeletedNames.add(entry.name);
                excludeKeys.add(this.entryKey(entry));
              }
            });
            const hasVisibleTargets = this.activeSection === 'files' && excludeKeys.size > 0;
            if (hasVisibleTargets && !this._prefersReducedMotion()) {
              /* 若接口在 pending 延迟（80ms）内就返回，元素尚未变暗，先清 is-trashing
                 让退场从 opacity:1 完整播放；若已开始变暗，则保留 is-trashing 使退场
                 从当前半透明平滑衔接到 0，避免回亮闪一下。 */
              if (pendingNames.length && (performance.now() - trashStartedAt) < TRASH_PENDING_DELAY_MS) {
                this._setTrashing(pendingNames, false);
              }
              activeDeletingNames = [...visibleDeletedNames];
              this._setDeleting(activeDeletingNames, true);
              await new Promise(resolve => setTimeout(resolve, DELETE_ANIM_MS));
            }
            const flipSnapshot = hasVisibleTargets ? this._captureEntryRects(excludeKeys) : null;
            removeDeletedLocally();
            if (activeDeletingNames.length) {
              this._setDeleting(activeDeletingNames, false);
              activeDeletingNames = [];
            }
            if (pendingNames.length) this._setTrashing(pendingNames, false);
            await this.$nextTick();
            this._playEntryFlip(flipSnapshot);
          }
        }
        if (changed.length && completed !== 'purge') {
          if (completed === 'restore') {
            activeRestoringNames = changed.map(({ item, data }) =>
              data.restoredPath ? 'dir:' + this.normalizeFolderPath(data.restoredPath) : item.id
            ).filter(Boolean);
            this._beginRestoring(activeRestoringNames);
            const flipHooks = {
              silent: true,
              beforeApply: () => this._captureEntryRects(),
              afterApply: (snap) => { if (snap) this.$nextTick(() => this._playEntryFlip(snap)); },
            };
            await Promise.all([
              this.loadList(flipHooks),
              this.loadFolders({ fresh: 1, ...flipHooks }),
            ]);
            await this.$nextTick();
            this._finishRestoring(activeRestoringNames);
            activeRestoringNames = [];
            const relocated = changed.flatMap(({ item, data }) => {
              const original = item.kind === 'folder'
                ? item.folderPath : [item.folderPath, item.name].filter(Boolean).join('/');
              const actual = data.restoredPath || data.restoredFilePath;
              return actual && actual !== original ? [actual] : [];
            });
            const summary = `已恢复 ${changed.length} 项`;
            this.showToast(relocated.length ? `${summary}，另存到 ${relocated.join('、')}` : summary, 'success');
          } else {
            await Promise.all([this.loadList({ silent: true }), this.loadFolders({ fresh: 1, silent: true })]);
          }
        }
        if (this.activeSection === 'trash') await this.loadTrash();
        if (purging || completed === 'purge') {
          this.trashPurgeResult = { deleted: changed.length, unconfirmed: errors.length, details: purgeDetails };
        } else if (errors.length) {
          if (sortedItems.some(item => item.kind === 'folder')) {
            this.showToast(`${errors[0]}。若任务已启动，可在回收站继续。`, 'error');
          } else this.showToast(`${errors.length} 项操作未完成：${errors[0]}`, 'error');
        }
      } finally {
        if (pendingNames.length) this._setTrashing(pendingNames, false);
        if (activeDeletingNames.length) this._setDeleting(activeDeletingNames, false);
        if (activeRestoringNames.length) this._finishRestoring(activeRestoringNames);
        this.trashBusy = false;
      }
      if (completed === 'trash' && changed.length) {
        this.showUndoToast(`已将 ${changed.length} 项移入回收站`,
          () => this.applyTrash('restore', changed.map(({ data }) => data.entry)));
      }
    },

    telegramPurgeMessage(results) {
      if (!results.length) return '这次没有收到 Telegram 清理结果。';
      const count = field => results.reduce((sum, result) => sum + (Number(result[field]) || 0), 0);
      const confirmed = count('confirmed');
      const unconfirmed = count('unconfirmed');
      const shared = count('shared');
      const incomplete = count('incomplete');
      const reasons = new Set(results.flatMap(result => result.reasons || [result.reason]));
      const details = [];
      if (confirmed) details.push(`${confirmed} 条已确认删除或已不存在`);
      if (unconfirmed) details.push(`${unconfirmed} 条未确认删除，可能仍在原频道`);
      if (shared) details.push(`${shared} 个引用因其他文件仍在使用而跳过`);
      if (incomplete) details.push(`${incomplete} 个文件缺少完整的消息 ID`);
      const reasonText = {
        configuration: '缺少 Bot Token 或频道配置',
        channel: '当前配置与原频道不匹配',
        ownership: '无法核对部分消息是否仍被引用',
        unknown: '部分文件没有可用的清理结果',
        rejected: 'Telegram 拒绝删除消息',
        permission: 'Bot 授权或频道删除权限不足',
        rateLimit: 'Telegram 限流',
        timeout: 'Telegram 清理超时',
        attemptLimit: '达到本次尝试上限',
      };
      for (const [reason, text] of Object.entries(reasonText)) {
        if (reasons.has(reason)) details.push(text);
      }
      return `本次 Telegram 清理结果为 ${details.join('，')}。` +
        (unconfirmed || incomplete ? '如需确认剩余消息，请查看原 Telegram 频道。' : '');
    },

    async confirmPurge(...items) {
      if (!items.length || this.trashBusy) return;
      const target = items.length > 1 ? `选中的 ${items.length} 项` : `「${this.escapeHtml(items[0].name || items[0].id)}」`;
      const description = `彻底删除${target}？删除后无法从回收站恢复。`;
      const hasFolder = items.some(item => item.kind === 'folder');
      const telegramNotice = hasFolder || items.some(item => ['telegram', 'kv'].includes(item.storage))
        ? 'Telegram 文件会先尝试删除频道消息。即使消息未能删除，K-Vault 中的记录仍会移除，原消息可能留在频道。' : '';
      const ok = await this.askConfirm(
        description + (hasFolder ? '所选文件夹及其内容也会一并处理。' : '') +
          (telegramNotice ? '<br><br>' + telegramNotice : ''),
        '彻底删除', true
      );
      if (ok) await this.applyTrash('purge', items);
    },

    deleteFile(item) {
      return this.applyTrash('trash', [{ id: item.name, name: item.metadata.fileName || item.name }]);
    },

    async moveToR2(item) {
      if (this.r2Move) return;
      const name = this.entryName(item);
      const ok = await this.askConfirm(
        `将「${this.escapeHtml(name)}」移动到 R2？原链接继续有效。迁移完成后，Telegram 源副本会进入回收站，可在那里彻底删除。分片传输中断后可再次点击继续。`,
        '移动到 R2', false, '开始移动'
      );
      if (!ok || this.r2Move) return;
      const total = Number(item.metadata.fileSize) || null;
      const task = window.KVaultTransferCenter?.begin({kind:'move', name, status:'running', total, detail:'正在移动到 R2'});
      this.r2Move = { name, bytes: 0, total };
      try {
        let start = true;
        while (true) {
          const result = await this.requestMoveStep(task, '/api/manage/files/move-r2', {
            method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: item.name, start }),
          });
          if (result.done === true) {
            const detail = result.warning || '已移动到 R2，Telegram 源副本已进入回收站';
            task?.finish({status:'done', detail, bytes:result.bytes, total:result.total});
            if (!task) this.showToast(detail, result.warning ? 'info' : 'success');
            await this.refresh();
            break;
          }
          if (result.done !== false || !Number.isSafeInteger(result.bytes) || !Number.isSafeInteger(result.total)
              || result.bytes < 0 || result.bytes > result.total) {
            task?.finish({status:'unknown', detail:'服务端未确认本步进度，请再次点击移动到 R2 核对。'});
            throw new Error('迁移进度未确认');
          }
          this.r2Move = { name, bytes: result.bytes, total: result.total };
          task?.update({bytes:result.bytes, total:result.total, detail:result.bytes === result.total ? '已传完，正在校验' : '正在移动到 R2'});
          start = false;
        }
      } catch (error) {
        if (!task) this.showToast(error.message || '传输中断，可再次点击移动到 R2 以继续', 'error');
      } finally {
        this.r2Move = null;
      }
    },

    async editName(item) {
      const val = await this.askPrompt('重命名文件', item.metadata.fileName || item.name, '输入新的文件名');
      if (val === null) return;
      try {
        const r = await fetch(
          '/api/manage/editName/' + encodeURIComponent(item.name) + '?newName=' + encodeURIComponent(val),
          { credentials: 'include' }
        ).then(r => r.json());
        if (!r.success) throw new Error(KVault.errorMessage(r, '重命名失败'));
        item.metadata.fileName = val;
        this.showToast('重命名成功', 'success');
      } catch (e) {
        this.showToast(e.message || '重命名失败', 'error');
      }
    },

    copy(item) {
      this.copyText(this.baseURL + '/file/' + item.name);
      this.showToast('已复制文件链接', 'success');
    },
    batchCopy() {
      if (!this.selectedFiles.length) return;
      this.copyText(this.selectedFiles.map(f => this.baseURL + '/file/' + f.name).join('\n'));
      this.showToast(`已复制 ${this.selectedFiles.length} 条链接`, 'success');
    },
    batchDownload() {
      if (!this.selectedFiles.length || this.telegramDownload) return;
      return KVault.scheduleDownload(this.selectedFiles.map(item => this.downloadRequest(item)));
    },

    copyText(t) {
      /* 能力检测、Promise 兜底、execCommand 降级统一由共享层处理 */
      KVault.copy(t);
    },
    escapeHtml(s) {
      return KVault.escapeHtml(s);
    },

    /* ================= 预览 ================= */
    openPreview(item, source) {
      if (item.__isFolder) return;
      const entries = this.pageEntries.filter(file => !file.__isFolder);
      const files = entries.includes(item) ? entries : [item];
      KVaultQuickLook.open(files, files.indexOf(item), source, file => {
        const url = this.baseURL + '/file/' + file.name;
        const name = file.metadata.fileName || file.name;
        return {
          key: file.name, url, name, size: file.metadata.fileSize, nativeImage: true,
          copyUrl: url,
          download: () => this.downloadEntry(file),
        };
      });
    },

    onSearchEscape(event) {
      if (!this.search) return;
      event.stopPropagation();
      this.search = '';
    },

    /* ================= 接入 Sheet ================= */
    openAccessSheet(name) {
      this.accessSheet = name;
      document.documentElement.classList.add('ui-sheet-open');
      if (name === 'webdav') this.loadWebdavMountRoot();
    },
    closeAccessSheet() {
      if (!this.accessSheet) return;
      this.accessSheet = '';
      document.documentElement.classList.remove('ui-sheet-open');
    },

    /* ================= 上传设置（访客上传） ================= */
    _isSettingsGroupVisible(key) {
      if (key === 'settings' || key === 'thumb') return this.activeSection === 'system';
      if (key === 'airdrop' || key === 'airdropStats') return this.activeSection === 'shares';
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

    /* ================= 隔空投送（Beta） ================= */
    async loadAirdropSettings() {
      const loadSeq = this._beginSettingsLoad('airdrop');
      this.airdropLoading = true;
      let loadedOk = false;
      try {
        const res = await fetch('/api/manage/settings', { credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '读取设置失败'));
        this.applyAirdropView(data);
        loadedOk = true;
      } catch (e) {
        this.showToast(e.message || '读取隔空投送设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.airdrop || 0) === loadSeq) this.airdropLoading = false;
        this._endSettingsLoad('airdrop', loadSeq, loadedOk);
      }
    },

    applyAirdropView(data) {
      const a = (data && data.airdrop) || {};
      this.airdropSource = a.source || this.airdropSource;
      this.airdropForm = {
        enabled: a.enabled !== false,
        guestAllowed: a.guestAllowed === true,
        /* 缺省 true，判据用 !== false —— 老配置里没有这个字段时也应显示为"开" */
        guestReceiveAllowed: a.guestReceiveAllowed !== false,
        maxFileSizeMb: Math.round((Number(a.maxFileSize) || 100 * 1024 * 1024) / 1024 / 1024),
        dailyLimit: Number(a.dailyLimit) || 50,
        ttlMinutes: Number(a.ttlMinutes) || 5,
        /* 0 是合法值（=不自动清理），所以判据是"是否为有限数"而不是 `|| 500` */
        statsRetention: Number.isFinite(Number(a.statsRetention)) ? Number(a.statsRetention) : 500
      };
      if (data && data.airdropEnvBaseline) this.airdropEnvBaseline = data.airdropEnvBaseline;
      this.cfgSnapshots.airdrop = JSON.stringify(this.airdropForm);
    },

    async saveAirdropSettings(submitted) {
      const mb = Number(this.airdropForm.maxFileSizeMb);
      const daily = Number(this.airdropForm.dailyLimit);
      const ttl = Number(this.airdropForm.ttlMinutes);
      const retention = Number(this.airdropForm.statsRetention);
      if (!Number.isFinite(mb) || mb <= 0) { this.showToast('单文件上限需为正数', 'error'); return; }
      if (!Number.isInteger(daily) || daily <= 0) { this.showToast('每日次数需为正整数', 'error'); return; }
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) { this.showToast('房间有效期需为 1 ~ 1440 分钟', 'error'); return; }
      if (!Number.isInteger(retention) || retention < 0 || retention > 100000) {
        this.showToast('使用记录保留条数需为 0 ~ 100000 的整数（0 = 不自动清理）', 'error'); return;
      }

      this.airdropSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            airdrop: {
              enabled: this.airdropForm.enabled,
              guestAllowed: this.airdropForm.guestAllowed,
              guestReceiveAllowed: this.airdropForm.guestReceiveAllowed,
              maxFileSize: Math.round(mb * 1024 * 1024),
              dailyLimit: daily,
              ttlMinutes: ttl,
              statsRetention: retention
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('airdrop', submitted, data);
        this.showToast('隔空投送设置已保存', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.airdropSaving = false;
      }
    },

    async resetAirdropSettings() {
      this.airdropSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=airdrop', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复默认失败'));
        this.applyAirdropView(data);
        this.showToast('已恢复为环境变量基线', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复默认失败', 'error');
      } finally {
        this.airdropSaving = false;
      }
    },

    async loadAirdropStats() {
      const loadSeq = this._beginSettingsLoad('airdropStats');
      this.airdropStatsLoading = true;
      this.airdropStatsError = '';
      let loadedOk = false;
      try {
        const res = await fetch('/api/manage/airdrop-stats?days=' + encodeURIComponent(this.airdropDays), {
          credentials: 'include',
          cache: 'no-store'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '读取统计失败'));
        this.airdropStats = data.stats || null;
        // 统计与节点探测彼此独立：统计失败时后端仍会返回 backend / config，
        // 这里照常应用 —— 避免把「统计读不到」误显示成「没有中转节点」。
        if (data.backend) this.airdropBackend = data.backend;
        // 只要接口成功返回过（哪怕 backend.name 是 null），就说明"探测已完成"，
        // 此时再显示缺节点警告才是真实结论。
        this.airdropBackendLoaded = true;
        if (data.config) this.applyAirdropView({ airdrop: data.config });
        if (data.statsError) this.airdropStatsError = data.statsError;
        loadedOk = Boolean(this.airdropStats);
      } catch (e) {
        this.airdropStats = null;
        this.airdropStatsError = e.message || '读取统计失败';
      } finally {
        if ((this._settingsLoadSeq?.airdropStats || 0) === loadSeq) this.airdropStatsLoading = false;
        this._endSettingsLoad('airdropStats', loadSeq, loadedOk);
      }
    },

    async clearAirdropStats() {
      const ok = await this.askConfirm('清空后不可恢复，确定要清空隔空投送的使用记录吗？', '清空使用记录', true);
      if (!ok) return;
      this.airdropStatsLoading = true;
      try {
        const res = await fetch('/api/manage/airdrop-stats', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '清空失败'));
        this.showToast('使用记录已清空', 'success');
        await this.loadAirdropStats();
      } catch (e) {
        this.showToast(e.message || '清空失败', 'error');
      } finally {
        this.airdropStatsLoading = false;
      }
    },

    airdropOutcomeLabel(outcome) {
      const map = { completed: '已送达', uploaded: '未取走', cancelled: '已取消', failed: '失败', expired: '已过期' };
      return map[outcome] || outcome || '—';
    },

    /* 使用记录里的时间：精确到分钟就够，前台不需要秒级 */
    formatDateTime(ts) {
      const n = Number(ts) || 0;
      if (!n) return '—';
      const d = new Date(n);
      const p = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    },

    /* 耗时：从发端生成房间到收端取走的毫秒差；
       未取走（completedAt 为空）或异常时显示「—」。 */
    formatDuration(ms) {
      const n = Number(ms) || 0;
      if (!n) return '—';
      if (n < 1000) return n + 'ms';
      const s = Math.round(n / 1000);
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      return m + 'm' + (s % 60) + 's';
    },

    async readSettingsForView() {
      const res = await fetch('/api/manage/settings', { credentials: 'include' });
      return { ok: res.ok, data: await res.json() };
    },

    async loadSettings(read = this.readSettingsForView()) {
      const loadSeq = this._beginSettingsLoad('settings');
      this.settingsLoading = true;
      let loadedOk = false;
      try {
        const { ok, data } = await read;
        if (!ok) throw new Error(KVault.errorMessage(data, '读取设置失败'));
        this.applySettingsView(data);
        loadedOk = true;
      } catch (e) {
        this.showToast(e.message || '读取设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.settings || 0) === loadSeq) this.settingsLoading = false;
        this._endSettingsLoad('settings', loadSeq, loadedOk);
      }
    },

    /* 把后端返回的视图铺进表单：字节 → MB 便于填写 */
    applySettingsView(data, group) {
      if ((!group || group === 'download') && !this.telegramLiveSaving) {
        this.telegramLiveEnabled = typeof data.download?.telegramLiveEnabled === 'boolean' ? data.download.telegramLiveEnabled : null;
      }
      if (!group && !this.officeOnlineSaving) this.officeOnlineEnabled = data.office?.enabled === true;
      if (!group || group === 'guest') {
        const guest = data.guest || {};
        this.settingsSource = guest.source === 'kv' ? 'kv' : 'env';
        this.settingsEnvBaseline = {
          enabled: Boolean(data.envBaseline && data.envBaseline.enabled),
          maxFileSize: (data.envBaseline && data.envBaseline.maxFileSize) || 5 * 1024 * 1024,
          dailyLimit: (data.envBaseline && data.envBaseline.dailyLimit) || 10
        };
        this.guestForm = {
          enabled: Boolean(guest.enabled),
          maxFileSizeMb: Math.max(1, Math.round((guest.maxFileSize || 5 * 1024 * 1024) / 1024 / 1024)),
          dailyLimit: Number(guest.dailyLimit) || 10
        };
        this.cfgSnapshots.guest = this.settingsDraft('guest');
      }
      if ((!group || group === 'storage') && data.storage) {
        const storage = data.storage;
        this.storageSource = storage.source === 'kv' ? 'kv' : 'env';
        this.storageForm = { writeKvLegacy: storage.writeKvLegacy !== false };
        this.cfgSnapshots.storage = this.settingsDraft('storage');
      }
      if (!group || group === 'webdav') {
        // WebDAV 服务端：密码永不下发明文，前端只知"是否已设置"
        const webdav = data.webdav || {};
        const webdavBaseline = data.webdavEnvBaseline || {};
        this.webdavSource = webdav.source === 'kv' ? 'kv' : 'env';
        this.webdavEnvBaseline = {
          enabled: Boolean(webdavBaseline.enabled),
          username: webdavBaseline.username || '',
          hasPassword: Boolean(webdavBaseline.hasPassword),
          readOnly: Boolean(webdavBaseline.readOnly),
          backend: webdavBaseline.backend || 'telegram'
        };
        this.webdavHasPassword = Boolean(webdav.hasPassword);
        // password 始终留空（留空 = 不修改），避免把占位符当成真实值回传
        this.webdavForm = {
          enabled: webdav.enabled === true,
          username: webdav.username || '',
          password: '',
          readOnly: webdav.readOnly === true,
          backend: webdav.backend || 'telegram'
        };
      }
      if (!group || group === 'branding') {
        // 站点品牌：站点显示名与浏览器标题，缺省回落 K-Vault-NEXT
        const branding = data.branding || {};      this.brandingSource = branding.source === 'kv' ? 'kv' : 'env';
        this.brandingEnvBaseline = {
          siteName: (data.brandingEnvBaseline && data.brandingEnvBaseline.siteName) || 'K-Vault-NEXT',
          siteTitle: (data.brandingEnvBaseline && data.brandingEnvBaseline.siteTitle) || 'K-Vault-NEXT'
        };
        this.brandingForm = {
          siteName: branding.siteName || 'K-Vault-NEXT',
          siteTitle: branding.siteTitle || 'K-Vault-NEXT'
        };
        this.cfgSnapshots.branding = this.settingsDraft("branding");
      }
      if (!group || group === 'mcp') {
        // MCP 端点：总开关 + 工具级禁用清单。
        // 工具目录由后端下发（data.mcp.tools），前端只做展示与翻译，
        // 不自己维护工具名清单 —— 那是最容易与后端 tools.js 漂移的地方。
        const mcp = data.mcp || {};
        this.mcpSource = mcp.source === 'kv' ? 'kv' : 'env';
        this.mcpEnvBaseline = {
          enabled: !!(data.mcpEnvBaseline && data.mcpEnvBaseline.enabled)
        };
        this.mcpForm = {
          enabled: mcp.enabled === true,
          disabledTools: Array.isArray(mcp.disabledTools) ? [...mcp.disabledTools] : []
        };
        // 把后端下发的工具目录补上中文标签与 scope 说明（仅用于展示）
        const MCP_TOOL_META = {
          kvault_capabilities:  { label:'探测服务端能力',   scope:'公开' },
          kvault_token_info:    { label:'查看当前 Token',   scope:'任意 Token' },
          kvault_upload_file:   { label:'上传文件',         scope:'upload' },
          kvault_import_url:    { label:'从 URL 导入',      scope:'upload' },
          kvault_list_files:    { label:'列出文件',         scope:'read' },
          kvault_get_file_info: { label:'查看文件详情',     scope:'read' },
          kvault_get_file:      { label:'下载文件内容',     scope:'read' },
          kvault_manage_share:  { label:'管理分享链接',     scope:'share' },
          kvault_delete_file:   { label:'删除文件',         scope:'delete' },
          kvault_create_paste:  { label:'创建文本粘贴',     scope:'paste' },
          kvault_list_pastes:   { label:'列出文本粘贴',     scope:'read' }
        };
        this.mcpTools = (Array.isArray(mcp.tools) ? mcp.tools : []).map((t) => {
          const meta = MCP_TOOL_META[t.name] || {};
          return {
            name: t.name,
            label: meta.label || t.name,
            scope: meta.scope || '—',
            enabled: t.enabled !== false
          };
        });
      }
      if (!group || group === 'show') {
        // Show 公开影像展设置
        const show = data.show || {};
        const showBase = data.showEnvBaseline || {};
        this.showConfigSource = show.source === 'kv' ? 'kv' : 'env';
        this.showConfigEnvBaseline = {
          enabled: showBase.enabled !== false,
          style: showBase.style || 'journal',
          title: showBase.title || 'Show',
          eyebrow: showBase.eyebrow || '影像手记',
          intro: showBase.intro || '用照片和视频记录值得分享的片刻。',
          pageSize: Number(showBase.pageSize) || 12,
          showShareButton: showBase.showShareButton !== false,
          showTagFilter: showBase.showTagFilter !== false,
          showCaptions: showBase.showCaptions !== false,
          allowDownload: showBase.allowDownload === true
        };
        this.showForm = {
          enabled: show.enabled !== false,
          style: show.style || this.showConfigEnvBaseline.style,
          title: show.title || this.showConfigEnvBaseline.title,
          eyebrow: show.eyebrow || this.showConfigEnvBaseline.eyebrow,
          intro: show.intro || this.showConfigEnvBaseline.intro,
          pageSize: Number(show.pageSize) || this.showConfigEnvBaseline.pageSize,
          showShareButton: show.showShareButton !== false,
          showTagFilter: show.showTagFilter !== false,
          showCaptions: show.showCaptions !== false,
          allowDownload: show.allowDownload === true
        };
        this.cfgSnapshots.show = this.settingsDraft("show");
      }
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
      if (!group || group === 'hotlink') {
        const hotlink = data.hotlink || {};
        this.hotlinkForm = {
          enabled: hotlink.enabled === true,
          origins: Array.isArray(hotlink.allowedOrigins) ? hotlink.allowedOrigins.join('\n') : ''
        };
      }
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

    selectShowStyle(style) {
      if (this.showForm.style === style) return;
      this.showForm.style = style;
      this.flushAutoSave('show');
    },

    async saveGuestSettings(submitted) {
      const guest = JSON.parse(submitted);
      const mb = Number(guest.maxFileSizeMb);
      const limit = Number(guest.dailyLimit);
      if (!Number.isFinite(mb) || mb <= 0) { this.showToast('单文件上限需为正数（MB）', 'error'); return; }
      if (!Number.isInteger(limit) || limit <= 0) { this.showToast('每日次数需为正整数', 'error'); return; }

      this.settingsSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guest: {
              enabled: guest.enabled,
              maxFileSize: Math.round(mb * 1024 * 1024),
              dailyLimit: limit
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('guest', submitted, data);
        this.showToast('设置已保存，立即生效', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.settingsSaving = false;
      }
    },

    async resetGuestSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的访客上传设置，改为使用 Cloudflare Pages 上配置的环境变量。确定继续吗？',
        '恢复默认访客上传设置'
      );
      if (!ok) return;

      this.settingsSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=guest', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '重置失败'));
        this.applySettingsView(data, 'guest');

        this.showToast('已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.settingsSaving = false;
      }
    },

    async saveStorageSettings(submitted) {
      if (!this.showLegacyWriteSetting || this.d1UpgradeBusy) return false;
      const storage = JSON.parse(submitted);
      this.storageSaving = true;
      try {
        if (!storage.writeKvLegacy) {
          const ok = await this.askConfirm(
            '关闭后，新的文件元数据将不再同步到 KV。确定关闭吗？',
            '关闭 KV 双写'
          );
          if (!ok || !this.showLegacyWriteSetting || this.d1UpgradeBusy) {
            if (this.settingsDraft('storage') === submitted) {
              this.storageForm = JSON.parse(this.cfgSnapshots.storage);
            }
            return true;
          }
        }
        const data = await KVault.fetchJSON('/api/manage/settings', { method: 'POST', body: { storage } });
        const saved = this.applyAutoSaveResult('storage', submitted, data);
        this.showToast(storage.writeKvLegacy ? 'KV 双写已开启' : 'KV 双写已关闭', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.storageSaving = false;
      }
    },

    async resetStorageSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的双写设置，恢复为环境变量配置。确定继续吗？',
        '恢复默认双写设置'
      );
      if (!ok || !this.showLegacyWriteSetting || this.d1UpgradeBusy) return;

      this.storageSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings?group=storage', { method: 'DELETE' });
        this.applySettingsView(data, 'storage');
        this.showToast('双写已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.storageSaving = false;
      }
    },

    /* ================= WebDAV 服务端 ================= */

    /* 完整的 WebDAV 挂载地址（供复制）。用当前 origin + /dav，确保与部署域名一致 */

    async copyWebdavUrl() {
      const url = this.webdavServiceUrl;
      try {
        await navigator.clipboard.writeText(url);
        this.webdavAddrCopied = true;
        this.showToast('服务地址已复制', 'success');
        setTimeout(() => { this.webdavAddrCopied = false; }, 2000);
      } catch (e) {
        /* 剪贴板不可用（非 HTTPS / 权限被拒）时退化为提示，不静默失败 */
        this.showToast('复制失败，请手动选择地址复制', 'error');
      }
    },

    async saveWebdavSettings() {
      const username = String(this.webdavForm.username || '').trim();
      const password = String(this.webdavForm.password || '');

      // 前端预校验：把明显的错误在请求前拦下，给出更直接的中文提示
      if (this.webdavForm.enabled) {
        if (!username) { this.showToast('启用 WebDAV 服务端时必须填写用户名', 'error'); return; }
        // 密码留空 = 不修改；仅在"从未设置过密码"且留空时报错
        if (!password && !this.webdavHasPassword) {
          this.showToast('请设置 WebDAV 密码（至少 6 位）', 'error');
          return;
        }
        if (password && password.length < 6) {
          this.showToast('WebDAV 密码至少需要 6 个字符', 'error');
          return;
        }
      }

      this.webdavSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            webdav: {
              enabled: this.webdavForm.enabled,
              username,
              // 空串交给后端解释为"不修改"
              password,
              readOnly: this.webdavForm.readOnly,
              backend: this.webdavForm.backend
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        this.applySettingsView(data, 'webdav');
        this.showToast(
          this.webdavForm.enabled ? 'WebDAV 服务端已开启，立即生效' : 'WebDAV 服务端已关闭',
          'success'
        );
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.webdavSaving = false;
      }
    },

    async resetWebdavSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的 WebDAV 服务端设置，改为使用 Cloudflare Pages 上配置的环境变量。已挂载的客户端可能因此断开。确定继续吗？',
        '恢复 WebDAV 默认设置'
      );
      if (!ok) return;

      this.webdavSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=webdav', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '重置失败'));
        this.applySettingsView(data, 'webdav');
        this.showToast('已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.webdavSaving = false;
      }
    },

    applyWebdavMountView(data) {
      const status = data && data.status ? String(data.status) : 'library';
      const rootPath = data && typeof data.rootPath === 'string' ? data.rootPath : '';
      const folders = Array.isArray(data && data.folders) ? data.folders : [];
      this.webdavMount = { status, rootPath, folders };
      this.webdavMountSelected = status === 'missing' ? '__missing__' : rootPath;
      this.webdavMountLoaded = true;
      this.webdavMountError = '';
    },

    async loadWebdavMountRoot() {
      this.webdavMountLoading = true;
      this.webdavMountError = '';
      try {
        const res = await fetch('/api/manage/webdav-root', { credentials: 'include', cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(KVault.errorMessage(data, '暂时无法读取挂载根目录，请刷新重试。'));
        this.applyWebdavMountView(data);
      } catch (e) {
        this.webdavMountError = e.message || '暂时无法读取挂载根目录，请刷新重试。';
      } finally {
        this.webdavMountLoading = false;
      }
    },

    async saveWebdavMountRoot() {
      if (!this.webdavMountCanSave) return;
      const path = this.webdavMountSelected;
      const label = path || '文件库根目录';
      const ok = await this.askConfirm(
        '将所有 WebDAV 客户端的挂载根目录切换到「' + label + '」？切换前建议暂停备份任务。',
        '切换 WebDAV 挂载根目录'
      );
      if (!ok) return;

      this.webdavMountSaving = true;
      this.webdavMountError = '';
      try {
        const res = await fetch('/api/manage/webdav-root', {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rootPath: path })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          await this.loadWebdavMountRoot();
          const msg = KVault.errorMessage(data, '目标文件夹已不存在，请刷新后重新选择。');
          this.webdavMountError = msg;
          this.showToast(msg, 'error');
          return;
        }
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存挂载根目录失败'));
        this.applyWebdavMountView(data);
        this.showToast('WebDAV 挂载根目录已切换为：' + label, 'success');
      } catch (e) {
        const msg = e.message || '保存挂载根目录失败，请重试。';
        this.webdavMountError = msg;
        this.showToast(msg, 'error');
      } finally {
        this.webdavMountSaving = false;
      }
    },

    /* ================= MCP 端点 ================= */

    /* 完整的 MCP 服务地址（供复制）。用当前 origin + /mcp，确保与部署域名一致 */

    /* 单个工具开关：勾选 = 启用。内部存的是"禁用清单"，这里做一次反转，
       让模板里写 :checked="tool.enabled" 更直观。 */
    setMcpToolEnabled(tool, enabled) {
      const name = tool && tool.name;
      if (!name) return;
      const set = new Set(this.mcpForm.disabledTools || []);
      if (enabled) set.delete(name);
      else set.add(name);
      this.mcpForm.disabledTools = [...set];
      if (tool) tool.enabled = !!enabled;
    },

    async copyMcpEndpoint() {
      const url = this.mcpEndpointUrl;
      try {
        await navigator.clipboard.writeText(url);
        this.mcpAddrCopied = true;
        this.showToast('MCP 服务地址已复制', 'success');
        setTimeout(() => { this.mcpAddrCopied = false; }, 2000);
      } catch (e) {
        this.showToast('复制失败，请手动选择地址复制', 'error');
      }
    },

    async saveMcpSettings() {
      /* 前端预校验：把明显的错误在请求前拦下，给出更直接的中文提示。
         与后端 validateMcp 的口径保持一致（后端仍会再校验一遍）。 */
      const disabled = Array.isArray(this.mcpForm.disabledTools) ? this.mcpForm.disabledTools : [];
      if (this.mcpForm.enabled && disabled.length >= this.mcpTools.length && this.mcpTools.length > 0) {
        const ok = await this.askConfirm(
          '当前所有工具都被关闭，开启 MCP 后 Agent 将无法调用任何工具（tools/list 会返回空列表）。确定继续吗？',
          '全部工具已关闭'
        );
        if (!ok) return;
      }

      this.mcpSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mcp: {
              enabled: this.mcpForm.enabled,
              disabledTools: disabled
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        this.applySettingsView(data, 'mcp');
        this.showToast(
          this.mcpForm.enabled ? 'MCP 已开启，立即生效' : 'MCP 已关闭',
          'success'
        );
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.mcpSaving = false;
      }
    },

    async resetMcpSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的 MCP 设置（含工具级开关），改为使用 Cloudflare Pages 上配置的环境变量 MCP_ENABLED。已连接的 Agent 可能因此断开。确定继续吗？',
        '恢复 MCP 默认设置'
      );
      if (!ok) return;

      this.mcpSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=mcp', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '重置失败'));
        this.applySettingsView(data, 'mcp');
        this.showToast('已恢复为环境变量配置', 'success');
      } catch (e) {
        this.showToast(e.message || '重置失败', 'error');
      } finally {
        this.mcpSaving = false;
      }
    },

    /* ================= 图片缩略图 ================= */
    async loadThumbSettings(read = this.readSettingsForView()) {
      const loadSeq = this._beginSettingsLoad('thumb');
      this.thumbLoading = true;
      let loadedOk = false;
      try {
        const { ok, data } = await read;
        if (!ok) throw new Error(KVault.errorMessage(data, '读取缩略图设置失败'));
        this.applyThumbView(data);
        loadedOk = true;
      } catch (e) {
        this.showToast(e.message || '读取缩略图设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.thumb || 0) === loadSeq) this.thumbLoading = false;
        this._endSettingsLoad('thumb', loadSeq, loadedOk);
      }
    },

    applyThumbView(data) {
      const t = (data && data.thumb) || {};
      this.thumbSource = t.source || this.thumbSource;
      this.thumbForm = {
        /* 缺省 true，判据用 !== false —— 老配置里没有该字段时也应显示为"开" */
        enabled: t.enabled !== false,
        maxEdge: Number(t.maxEdge) || 400,
        quality: Number(t.quality) || 0.72,
        backend: t.backend || 'kv'
      };

      /* 下拉项按接口下发的「实际可用后端」渲染。
         若当前配置的后端已不可用（比如 R2 被解绑），仍把它列出来并标注，
         否则 select 会因为没有对应 option 而显示空白，用户看不出问题在哪。 */
      const labels = { kv: 'KV 存储（默认）', d1: 'D1 数据库', r2: 'R2 对象存储' };
      const available = Array.isArray(t.available) && t.available.length ? t.available : ['kv'];
      const options = available.map((value) => ({ value, label: labels[value] || value }));
      if (this.thumbForm.backend && !available.includes(this.thumbForm.backend)) {
        options.unshift({
          value: this.thumbForm.backend,
          label: `${labels[this.thumbForm.backend] || this.thumbForm.backend}（未配置，不可用）`
        });
      }
      this.thumbBackends = options;

      if (data && data.thumbEnvBaseline) this.thumbEnvBaseline = data.thumbEnvBaseline;
      this.cfgSnapshots.thumb = JSON.stringify(this.thumbForm);
    },

    async saveThumbSettings(submitted) {
      const edge = Number(this.thumbForm.maxEdge);
      const quality = Number(this.thumbForm.quality);
      if (!Number.isInteger(edge) || edge < 64 || edge > 2048) {
        this.showToast('最长边需为 64 ~ 2048 之间的整数', 'error'); return;
      }
      if (!Number.isFinite(quality) || quality < 0.1 || quality > 1) {
        this.showToast('质量需为 0.1 ~ 1 之间的数值', 'error'); return;
      }

      this.thumbSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            thumb: {
              enabled: this.thumbForm.enabled,
              maxEdge: edge,
              quality,
              backend: this.thumbForm.backend
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('thumb', submitted, data);
        this.showToast('缩略图设置已保存', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.thumbSaving = false;
      }
    },

    async resetThumbSettings() {
      this.thumbSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=thumb', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复默认失败'));
        this.applyThumbView(data);
        this.showToast('已恢复为环境变量基线', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复默认失败', 'error');
      } finally {
        this.thumbSaving = false;
      }
    },

    async saveHotlinkSettings() {
      this.hotlinkSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hotlink: {
              enabled: this.hotlinkForm.enabled,
              allowedOrigins: this.hotlinkForm.origins.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean)
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存防盗链设置失败'));
        this.hotlinkForm.origins = data.hotlink.allowedOrigins.join('\n');
        this.showToast('防盗链设置已保存', 'success');
      } catch (e) {
        this.showToast(e.message || '保存防盗链设置失败', 'error');
      } finally {
        this.hotlinkSaving = false;
      }
    },

    /* ================= 站点品牌（自定义网站名 / 标题） ================= */
    openBrandingPanel() { this.goSection('system'); },    closeBrandingPanel() { /* no-op：内联后无关闭语义 */ },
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
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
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
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复失败'));
        this.applySettingsView(data, 'branding');
        this.showToast('已恢复为默认网站信息', 'success');
        this.closeBrandingPanel();
      } catch (e) {
        this.showToast(e.message || '恢复失败', 'error');
      } finally {
        this.brandingSaving = false;
      }
    },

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

    async saveTelegramLive(enabled) {
      const previous = this.telegramLiveEnabled;
      if (previous === null || this.telegramLiveSaving || this.settingsLoading || previous === enabled) return;
      this.telegramLiveEnabled = enabled;
      this.telegramLiveSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings', {
          method: 'POST', body: { download: { telegramLiveEnabled: enabled } },
        });
        if (data?.success !== true || data.download?.telegramLiveEnabled !== enabled) throw new Error();
        this.showToast(enabled ? '已开放实验下载选项' : '已关闭实验下载选项', 'success');
      } catch (error) {
        this.telegramLiveEnabled = previous;
        this.showToast(error.message || '未确认保存，请刷新设置后核对', 'error');
      } finally {
        this.telegramLiveSaving = false;
      }
    },

    async saveOfficeOnline(enabled) {
      const previous = this.officeOnlineEnabled;
      this.officeOnlineEnabled = enabled;
      this.officeOnlineSaving = true;
      try {
        const data = await KVault.fetchJSON('/api/manage/settings', {
          method: 'POST', body: { office: { enabled } },
        });
        this.officeOnlineEnabled = data.office?.enabled === true;
        this.showToast('Office 在线预览设置已保存', 'success');
      } catch (error) {
        this.officeOnlineEnabled = previous;
        this.showToast(error.message || '保存 Office 在线预览设置失败', 'error');
      } finally {
        this.officeOnlineSaving = false;
      }
    },

    /* ================= Show 公开影像展设置 ================= */
    async saveShowSettings(submitted) {
      const pageSize = Number(this.showForm.pageSize);
      if (!Number.isInteger(pageSize) || pageSize < 6 || pageSize > 36) {
        this.showToast('每页加载作品数需为 6 ~ 36 之间的整数', 'error');
        return;
      }
      const title = String(this.showForm.title || '').trim();
      const eyebrow = String(this.showForm.eyebrow || '').trim();
      const intro = String(this.showForm.intro || '').trim();
      if (title.length > 40 || eyebrow.length > 40) {
        this.showToast('主标题与眉标不能超过 40 个字符', 'error');
        return;
      }
      if (intro.length > 160) {
        this.showToast('封面简介不能超过 160 个字符', 'error');
        return;
      }

      this.showConfigSaving = true;
      try {
        const res = await fetch('/api/manage/settings', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            show: {
              enabled: this.showForm.enabled === true,
              style: this.showForm.style,
              title,
              eyebrow,
              intro,
              pageSize,
              showShareButton: this.showForm.showShareButton === true,
              showTagFilter: this.showForm.showTagFilter === true,
              showCaptions: this.showForm.showCaptions === true,
              allowDownload: this.showForm.allowDownload === true
            }
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('show', submitted, data);
        this.showToast('Show 设置已保存，立即生效', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.showConfigSaving = false;
      }
    },

    async resetShowSettings() {
      const ok = await this.askConfirm(
        '将清除后台保存的 Show 样式与展示设置，恢复为默认配置（纸感手记）。确定继续吗？',
        '恢复默认 Show 设置'
      );
      if (!ok) return;

      this.showConfigSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=show', {
          method: 'DELETE',
          credentials: 'include'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(KVault.errorMessage(data, '恢复失败'));
        this.applySettingsView(data, 'show');
        this.showToast('已恢复为默认 Show 设置', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复失败', 'error');
      } finally {
        this.showConfigSaving = false;
      }
    },

    /* ================= API Token 管理 ================= */
    openTokenPanel() {
      this.goSection('system');
      this.tokenSecret = null;
      this.resetTokenForm();
      this.loadTokens();
      this.$nextTick(() => this.openAccessSheet('token'));
    },
    closeTokenPanel() {
      /* 内联后无关闭语义，只把一次性密钥与表单状态复位 */
      this.tokenSecret = null;
      this.resetTokenForm();
    },

    resetTokenForm() {
      this.tokenEditingId = '';
      this.tokenForm = {
        name: '',
        scopes: ['upload','read'],
        expiresInSeconds: 0,
        allowedStorages: [],
        folderPrefix: '',
        maxFileSizeMb: 0,
        enabled: true
      };
    },
    async loadTokens() {
      const seq = ++this.tokenReadSeq;
      this.tokenLoading = true;
      this.tokenReadError = '';
      try {
        const res = await fetch('/api/admin/tokens', { credentials: 'include' });
        const data = await res.json().catch(() => ({}));
        if (seq !== this.tokenReadSeq) return;
        if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        this.tokenStepUpRequired = data.stepUpRequired === true;
        if (!Array.isArray(data.tokens)) throw new Error('列表格式无效');
        this.tokens = data.tokens;
        this.tokenLoaded = true;
      } catch (e) {
        if (seq !== this.tokenReadSeq) return;
        this.tokenReadError = e.message || '读取失败';
        this.showToast('读取 Token 列表失败：' + (e.message || ''), 'error');
      } finally {
        if (seq === this.tokenReadSeq) this.tokenLoading = false;
      }
    },
    toggleTokenScope(scope) {
      const idx = this.tokenForm.scopes.indexOf(scope);
      if (idx > -1) this.tokenForm.scopes.splice(idx, 1);
      else this.tokenForm.scopes.push(scope);
    },
    toggleTokenStorage(name) {
      const idx = this.tokenForm.allowedStorages.indexOf(name);
      if (idx > -1) this.tokenForm.allowedStorages.splice(idx, 1);
      else this.tokenForm.allowedStorages.push(name);
    },
    buildTokenPolicies() {
      const policies = {};
      if (this.tokenForm.allowedStorages.length) {
        policies.allowedStorages = this.tokenForm.allowedStorages.slice();
      }
      const prefix = String(this.tokenForm.folderPrefix || '').replace(/^\/+/, '').replace(/\/+$/, '').trim();
      if (prefix) policies.folderPrefix = prefix;
      const mb = Number(this.tokenForm.maxFileSizeMb) || 0;
      if (mb > 0) policies.maxFileSize = Math.round(mb * 1024 * 1024);
      return Object.keys(policies).length ? policies : null;
    },
    startEditToken(token) {
      this.tokenEditingId = token.id;
      this.tokenSecret = null;
      this.tokenForm = {
        name: token.name || '',
        scopes: Array.isArray(token.scopes) ? token.scopes.slice() : [],
        expiresInSeconds: 0,
        allowedStorages: token.policies && Array.isArray(token.policies.allowedStorages)
          ? token.policies.allowedStorages.slice() : [],
        folderPrefix: (token.policies && token.policies.folderPrefix) || '',
        maxFileSizeMb: token.policies && token.policies.maxFileSize
          ? Math.round(Number(token.policies.maxFileSize) / 1024 / 1024) : 0,
        enabled: token.enabled !== false
      };
      this.showToast('正在编辑 ' + token.id + '；有效期选择「永久」表示不修改', 'info');
    },
    async submitTokenForm() {
      if (this.tokenSubmitting) return;
      const scopes = this.tokenForm.scopes.slice();
      const name = String(this.tokenForm.name || '').trim();

      if (!this.tokenEditingId) {
        if (!name) { this.showToast('请填写 Token 名称', 'error'); return; }
        if (!scopes.length) { this.showToast('请至少勾选一个权限', 'error'); return; }
      }

      const policies = this.buildTokenPolicies();
      const payload = { scopes, enabled: Boolean(this.tokenForm.enabled) };
      if (Number(this.tokenForm.expiresInSeconds) > 0) {
        payload.expiresInSeconds = Number(this.tokenForm.expiresInSeconds);
      }
      if (policies) payload.policies = policies;

      this.tokenSubmitting = true;
      try {
        if (this.tokenEditingId) {
          const res = await fetch('/api/admin/tokens/' + encodeURIComponent(this.tokenEditingId), {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...await this.tokenStepUp('update:' + this.tokenEditingId) },
            body: JSON.stringify(payload)
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
          this.showToast('已保存 ' + this.tokenEditingId, 'success');
          this.resetTokenForm();
        } else {
          payload.name = name;
          const res = await fetch('/api/admin/tokens', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...await this.tokenStepUp('create') },
            body: JSON.stringify(payload)
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
          this.tokenSecret = { token: String(data.token || ''), mode: 'create' };
          this.showToast('Token 已创建，请立即保存密钥', 'success');
          this.resetTokenForm();
        }
        await this.loadTokens();
      } catch (e) {
        if (e.name !== 'AbortError') this.showToast('提交失败：' + (e.message || ''), 'error');
      } finally {
        this.tokenSubmitting = false;
      }
    },
    async toggleTokenEnabled(token) {
      try {
        const res = await fetch('/api/admin/tokens/' + encodeURIComponent(token.id), {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', ...await this.tokenStepUp('update:' + token.id) },
          body: JSON.stringify({ enabled: !token.enabled })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        token.enabled = !token.enabled;
        this.showToast(token.id + (token.enabled ? ' 已启用' : ' 已禁用'), 'success');
      } catch (e) {
        if (e.name !== 'AbortError') this.showToast('操作失败：' + (e.message || ''), 'error');
      }
    },
    /* 原来用 window.confirm，与全站玻璃拟态弹窗不一致且会阻塞主线程，已改为 askConfirm */
    async rotateToken(token) {
      const ok = await this.askConfirm(
        `轮换 <strong>${this.escapeHtml(token.id)}</strong> 的密钥？<br>
         <span style="color:var(--text-muted);font-size:.8rem">旧密钥立即失效，调用方需要同步更新配置。</span>`,
        '轮换密钥', true
      );
      if (!ok) return;
      try {
        const res = await fetch('/api/admin/tokens/' + encodeURIComponent(token.id) + '/rotate', {
          method: 'POST',
          credentials: 'include',
          headers: await this.tokenStepUp('rotate:' + token.id),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        this.tokenSecret = { token: String(data.token || ''), mode: 'rotate' };
        this.showToast('已轮换，请立即保存新密钥', 'success');
        await this.loadTokens();
      } catch (e) {
        if (e.name !== 'AbortError') this.showToast('轮换失败：' + (e.message || ''), 'error');
      }
    },
    async deleteToken(token) {
      const ok = await this.askConfirm(
        `删除 Token「<strong>${this.escapeHtml(token.name || token.id)}</strong>」？<br>
         <span style="color:var(--text-muted);font-size:.8rem">使用该密钥的调用方会立即失效。</span>`,
        '删除 Token', true
      );
      if (!ok) return;
      try {
        const res = await fetch('/api/admin/tokens/' + encodeURIComponent(token.id), {
          method: 'DELETE',
          credentials: 'include',
          headers: await this.tokenStepUp('delete:' + token.id),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        this.tokens = this.tokens.filter(t => t.id !== token.id);
        if (this.tokenEditingId === token.id) this.resetTokenForm();
        this.showToast('已删除 ' + token.id, 'success');
      } catch (e) {
        if (e.name !== 'AbortError') this.showToast('删除失败：' + (e.message || ''), 'error');
      }
    },
    isTokenExpired(token) {
      const exp = Number(token && token.expiresAt);
      return Number.isFinite(exp) && exp > 0 && Date.now() > exp;
    },
    /* 交给 Intl，自动获得本地化日期格式（含 29 个地区的差异） */
    formatTokenTime(ts) {
      const value = Number(ts || 0);
      if (!value) return '—';
      return TIME_FMT.format(new Date(value));
    },
    formatTokenExpiry(expiresAt) {
      const exp = Number(expiresAt);
      if (!Number.isFinite(exp) || exp <= 0) return '永久有效';
      if (Date.now() > exp) return '已过期（' + this.formatTokenTime(exp) + '）';
      return '剩余 ' + Math.ceil((exp - Date.now()) / 86400000) + ' 天';
    },
    tokenPoliciesLabel(token) {
      const p = token && token.policies;
      if (!p) return '';
      const parts = [];
      if (Array.isArray(p.allowedStorages) && p.allowedStorages.length) parts.push('存储 ' + p.allowedStorages.join('/'));
      if (p.folderPrefix) parts.push('目录 ' + p.folderPrefix + '/');
      if (p.maxFileSize) parts.push('≤ ' + Math.round(Number(p.maxFileSize) / 1024 / 1024) + 'MB');
      return parts.join(' · ');
    },
    copyTokenText(value, message) {
      const text = String(value == null ? '' : value);
      if (!text) return;
      this.copyText(text);
      this.showToast(message || '已复制', 'success');
    },

    /* ================= 分享管理 =================
       原模态已内联进「分享管理」板块，open/close 改为导航垫片；
       数据加载由 onSectionEnter('shares') 负责。 */
    openSharePanel() { this.goSection('shares'); },
    closeSharePanel() { /* no-op：内联后无关闭语义 */ },
    async loadShares() {
      const seq = ++this.sharesReadSeq;
      this.sharesLoading = true;
      this.sharesReadError = '';
      try {
        const res = await fetch('/api/manage/shares', {
          headers: { 'Accept': 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store'
        });
        if (res.status === 401) {
          throw new Error('登录已过期，请重新登录');
        }
        const data = await res.json().catch(() => ({}));
        if (seq !== this.sharesReadSeq) return;
        if (!res.ok || data.success === false) {
          throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        }
        if (!Array.isArray(data.shares)) throw new Error('列表格式无效');
        this.shares = data.shares;
        this.sharesLoaded = true;
        this.shareStats = data.stats || null;
      } catch (err) {
        if (seq !== this.sharesReadSeq) return;
        this.sharesReadError = err.message || '读取失败';
        console.error('加载分享列表失败:', err);
        this.showToast('加载分享列表失败：' + (err.message || '未知错误'), 'error');
      } finally {
        if (seq === this.sharesReadSeq) this.sharesLoading = false;
      }
    },

    /* ================= 合集 / 目录分享管理 ================= */
    switchShareTab(tab, folder = null) {
      if (!['files', 'bundles', 'collect'].includes(tab)) return;
      if (tab === this.shareTab && folder === null && this.activeSection === 'shares') return;
      if (this.shareTab === 'collect' && tab !== 'collect') this.clearCollectSecret();
      this.shareTab = tab;
      const href = this.collectTabHref(tab, folder);
      if (this.activeSection !== 'shares') {
        this.goSection('shares', href);
        return;
      }
      if (location.pathname + location.search !== href) {
        try { history.pushState(null, '', href); } catch (e) { /* noop */ }
      }
      if (tab === 'bundles' && !this.shareBundles.length && !this.shareBundlesLoading) this.loadShareBundles();
      if (tab === 'collect') this.activateCollectPanel();
    },

    async loadShareBundles() {
      const seq = ++this.shareBundlesReadSeq;
      this.shareBundlesLoading = true;
      this.shareBundlesReadError = '';
      try {
        const res = await fetch('/api/manage/share-bundles', {
          headers: { 'Accept': 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store'
        });
        if (res.status === 401) {
          throw new Error('登录已过期，请重新登录');
        }
        const data = await res.json().catch(() => ({}));
        if (seq !== this.shareBundlesReadSeq) return;
        if (!res.ok || data.success === false) {
          throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        }
        // 后端按目录实时统计，因此这里的 fileCount 永远是当前真实成员数 —— 分享管理同步更新。
        if (!Array.isArray(data.bundles)) throw new Error('列表格式无效');
        this.shareBundles = data.bundles;
        this.shareBundlesLoaded = true;
      } catch (err) {
        if (seq !== this.shareBundlesReadSeq) return;
        this.shareBundlesReadError = err.message || '读取失败';
        console.error('加载合集分享列表失败:', err);
        this.showToast('加载合集分享列表失败：' + (err.message || '未知错误'), 'error');
      } finally {
        if (seq === this.shareBundlesReadSeq) this.shareBundlesLoading = false;
      }
    },

    bundleFullUrl(b) {
      const path = b.sharePath || ('/s/' + encodeURIComponent(b.slug || ''));
      return this.baseURL + path;
    },
    copyBundleLink(b) {
      this.copyText(this.bundleFullUrl(b));
      this.showToast('分享链接已复制', 'success');
    },
    openBundlePage(b) {
      window.open(this.bundleFullUrl(b), '_blank', 'noopener');
    },

    async revokeShareBundle(b) {
      // 这段文案最终进 v-html 的确认弹窗（dialog.message）。folderPath 来自
      // 目录名、slug 来自合集标识，两者都可以带尖括号，不转义就是一个
      // 「把文件夹命名成 <img src=x onerror=...> 即可在后台弹窗里执行脚本」
      // 的存储型 XSS。这里与其余 askConfirm 调用方（轮换密钥/删除 Token/
      // 取消单文件分享）保持一致，统一过 escapeHtml。
      const label = b.folderShare
        ? ('目录「' + this.escapeHtml(b.folderPath || '根目录') + '」')
        : ('合集 ' + this.escapeHtml(b.slug || ''));
      const ok = await this.askConfirm(
        `确定取消${label}的分享？<br>
         <span style="color:var(--text-muted);font-size:.8rem">取消后分享链接立即失效。</span>`,
        '取消分享', true
      );
      if (!ok) return;
      this.shareBundleRevokingSlug = b.slug;
      try {
        const res = await fetch('/api/manage/share-bundle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ action: 'revoke', slug: b.slug })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        }
        this.showToast('已取消分享', 'success');
        this.shareBundles = this.shareBundles.filter((item) => item.slug !== b.slug);
      } catch (err) {
        console.error('取消合集分享失败:', err);
        this.showToast('取消分享失败：' + (err.message || '未知错误'), 'error');
      } finally {
        this.shareBundleRevokingSlug = '';
      }
    },

    bundleExpiryText(b) {
      if (!b.expiresAt) return '永久有效';
      const remain = Number(b.expiresAt) - Date.now();
      if (remain <= 0) return '已过期（' + this.formatTokenTime(b.expiresAt) + '）';
      return '还剩 ' + this.formatShareDuration(remain) + '（至 ' + this.formatTokenTime(b.expiresAt) + '）';
    },

    shareFullUrl(s) {
      const path = s.sharePath || ('/s/' + encodeURIComponent(s.kvKey || ''));
      return this.baseURL + path;
    },
    copyShareLink(s) {
      this.copyText(this.shareFullUrl(s));
      this.showToast('分享链接已复制', 'success');
    },
    openSharePage(s) {
      window.open(this.shareFullUrl(s), '_blank', 'noopener');
    },

    /* ================= 分享：文件 / 合集 / 目录 三合一 =================
       三种形态共用同一个对话框与同一套后端能力：自定义短链、标题、说明、
       有效期、次数、密码。以前 admin 只有"多文件合集"一种，短链还写死
       系统生成 —— 那是前端自缚，不是后端限制。 */
    openBundleShare() {
      const files = (arguments.length && Array.isArray(arguments[0]) ? arguments[0] : this.selectedFiles) || [];
      if (!files.length) { this.showToast('请先选择文件', 'error'); return; }
      /* 单个文件也允许分享：对话框标题会自动切成「文件分享」。
         后端 share-bundle 本就接受 1..N 个文件（「合集至少需要一个文件」），
         之前前端强制 >=2 反而把「就想分享一个文件」的常见诉求挡在门外。
         单文件合集与文件自身的分享属性是两套体系，互不影响。 */
      this.bundleFiles = files.slice();
      this.bundleMode = 'files';
      this.bundleFolder = null;
      this.bundleEditKind = '';
      this.bundleEditSlug = '';
      this.bundleSlug = '';
      this.resetBundleForm();
      this.bundleVisible = true;
      this.openMenu = null;
    },

    /* 目录分享入口。此前 index 有、admin 没有 —— 同一个后端接口，
       只在一侧暴露入口，用户自然会当成"admin 不支持"。 */
    shareCurrentFolder() {
      this.openFolderShare(this.folderPath || '', this.currentFolderName());
    },
    shareFolderNode(node) {
      if (!node) return;
      this.openFolderShare(node.path || '', node.name || '');
    },
    openFolderShare(path, name) {
      const p = this.normalizeFolderPath(path || '');
      this.bundleFiles = [];
      this.bundleMode = 'folder';
      this.bundleFolder = {
        path: p,
        name: name || (p ? p.split('/').pop() : '根目录'),
        fileCount: 0,
        includeSubfolders: false,
      };
      this.bundleEditKind = '';
      this.bundleEditSlug = '';
      this.bundleSlug = '';
      this.resetBundleForm();
      /* 目录名天然就是个好标题，只做预填 —— 用户随时能改。 */
      this.bundleForm.title = this.bundleFolder.name;
      this.bundleVisible = true;
      this.openMenu = null;
    },
    currentFolderName() {
      const p = this.normalizeFolderPath(this.folderPath || '');
      return p ? p.split('/').pop() : '根目录';
    },

    /* 编辑既有分享：合集 / 目录走 share-bundle update，单文件走 share/:id update。
       两者对使用者来说是同一件事 —— "改一下我之前发出去的那个链接"。 */
    editBundleFromPanel(b) {
      if (!b) return;
      this.bundleFiles = [];
      this.bundleMode = b.folderShare ? 'folder' : 'files';
      this.bundleFolder = b.folderShare
        ? { path: b.folderPath || '', name: (b.folderPath || '根目录').split('/').pop() || '根目录', fileCount: b.fileCount || 0, includeSubfolders: Boolean(b.includeSubfolders) }
        : null;
      this.bundleEditKind = 'bundle';
      this.bundleEditSlug = b.slug || '';
      this.bundleSlug = b.slug || '';
      this.resetBundleForm();
      this.bundleForm.slug = b.slug || '';
      this.bundleForm.title = b.title || '';
      this.bundleForm.description = b.description || '';
      this.bundleVisible = true;
    },
    editShareFromPanel(s) {
      if (!s) return;
      this.bundleFiles = [s];
      this.bundleMode = 'files';
      this.bundleFolder = null;
      this.bundleEditKind = 'file';
      /* 单文件的定位键是 kvKey（不是 slug）—— 命名沿用同一个字段，
         语义是"定位键"，取哪种由 bundleEditKind 决定。 */
      this.bundleEditSlug = s.kvKey || '';
      this.bundleSlug = '';
      this.resetBundleForm();
      this.bundleForm.slug = s.shareSlug || '';
      this.bundleForm.title = s.shareTitle || '';
      this.bundleForm.description = s.shareDescription || '';
      this.bundleVisible = true;
    },
    resetBundleForm() {
      this.bundleBusy = false;
      this.bundleError = '';
      this.bundleResult = null;
      this.bundleWaitAndClose = false;
      this.bundleForm = { expiresIn: 0, password: '', slug: '', title: '', description: '' };
    },

    closeBundleShare() {
      this.bundleVisible = false;
      this.bundleFiles = [];
      this.bundleFolder = null;
      this.bundleEditKind = '';
      this.bundleEditSlug = '';
      this.bundleSlug = '';
      this.bundleError = '';
      this.bundleResult = null;
      /* 创建成功后关闭对话框即刷新列表：新建的分享要让用户在
         「分享管理」里能看到，否则会以为没生效。 */
      if (this.bundleWaitAndClose && this.sharePanelVisible) {
        this.loadShares();
        this.loadShareBundles();
      }
      this.bundleWaitAndClose = false;
    },
    /* 「继续修改」：收起结果面板回到表单。前提是已回写 slug 且切到编辑态，
       否则再点一次提交就是又建一个新链接 —— 用户会以为"改了但没生效"。 */
    editBundleAgain() {
      this.bundleResult = null;
      this.bundleError = '';
      this.bundleForm.slug = '';
    },
    copyBundleUrl() {
      if (!this.bundleResult || !this.bundleResult.url) return;
      this.copyText(this.bundleResult.url);
      this.showToast('分享链接已复制', 'success');
    },
    showShareQr(url, title) {
      if (!url) { this.showToast('该分享还没有可用的链接', 'error'); return; }
      this.qrUrl = url;
      this.qrTitle = String(title || '');
      this.qrVisible = true;
    },
    copyQrUrl() {
      if (!this.qrUrl) return;
      this.copyText(this.qrUrl);
      this.showToast('分享链接已复制', 'success');
    },

    async submitBundleShare() {
      const form = this.bundleForm || {};

      const title = String(form.title || '').trim();
      const description = String(form.description || '').trim();
      if (title.length > 200) { this.bundleError = '分享标题最多 200 个字符。'; return; }
      if (description.length > 2000) { this.bundleError = '分享说明最多 2000 个字符。'; return; }

      const slugRaw = String(form.slug || '').trim();
      const slug = slugRaw.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
      if (slugRaw && !slug) { this.bundleError = '短链只能包含小写字母、数字、下划线或短横线。'; return; }


      if (this.bundleEditKind === 'file') {
        await this.submitFileShareUpdate({ expiresIn: Number(form.expiresIn) || 0, password: String(form.password || ''), slug, title, description });
        return;
      }

      const isFolder = this.bundleMode === 'folder';
      const currentSlug = String(this.bundleSlug || this.bundleEditSlug || '').trim();
      const isUpdate = Boolean(this.bundleEditKind === 'bundle' && currentSlug);

      const body = { action: isUpdate ? 'update' : 'create' };
      if (isUpdate) {
        /* ⚠️ slug 用于「定位」，改名要用 newSlug。混用会让服务端去查一个
           还不存在的合集，返回误导性的 404「短链不存在」。 */
        body.slug = currentSlug;
        body.newSlug = slug || currentSlug;
        body.expiresIn = Number(form.expiresIn) > 0 ? Number(form.expiresIn) : -1;
        body.password = String(form.password || '') === '' ? -1 : String(form.password || '');
      } else {
        if (slug) body.slug = slug;
        body.expiresIn = Number(form.expiresIn) || 0;
        body.password = String(form.password || '');
        if (isFolder) {
          if (!this.bundleFolder) { this.bundleError = '未指定要分享的目录。'; return; }
          body.folderPath = this.bundleFolder.path;
          body.includeSubfolders = Boolean(this.bundleFolder.includeSubfolders);
          /* 目录分享默认实时同步：分享的是目录本身，不是创建时刻的快照。 */
          body.live = true;
        } else {
          if (!this.bundleFiles.length) { this.bundleError = '没有可分享的文件'; return; }
          /* 文件 ID 的取法与「批量复制链接」保持一致：优先 id，回落到 name。
             服务端会用 getRecordWithKey 兼容裸 ID 与带前缀两种形式。 */
          const fileIds = this.bundleFiles.map(f => String(f.id || f.name || '').trim()).filter(Boolean);
          if (!fileIds.length) { this.bundleError = '无法识别所选文件，请刷新列表后重试。'; return; }
          body.fileIds = fileIds;
        }
      }
      body.title = title;
      body.description = description;

      this.bundleBusy = true;
      this.bundleError = '';
      this.bundleResult = null;
      try {
        const res = await fetch('/api/manage/share-bundle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          const messages = Array.isArray(data.messages) ? data.messages : [];
          this.bundleError = messages[0] || data.message || data.error || ('请求失败（HTTP ' + res.status + '）');
          return;
        }

        const path = data.sharePath || '';
        /* 把失效文件 ID 还原成文件名：用户看不懂 ID 代表哪一个文件。 */
        const files = this.bundleFiles || [];
        const missingIds = Array.isArray(data.missing) ? data.missing : [];
        const missingNames = missingIds.map(id => {
          const hit = files.find(f => String(f.id || f.name || '').trim() === String(id));
          return hit ? (hit.fileName || hit.name || id) : String(id);
        });

        this.bundleResult = {
          url: path ? this.baseURL + path : '',
          slug: data.slug || '',
          fileCount: Number(data.fileCount) || 0,
          title: String(data.title || ''),
          description: String(data.description || ''),
          missingNames,
        };
        /* 回写 slug + 切到编辑态：下一次提交就是 update，而不是又建一个。 */
        this.bundleSlug = data.slug || currentSlug;
        this.bundleEditKind = 'bundle';
        this.bundleForm.slug = '';
        /* 只有真正建出来才置位：否则用户点「取消」关掉一个失败的对话框时，
           会莫名其妙多刷新一次分享管理。 */
        this.bundleWaitAndClose = true;
        this.bundleError = '';
        this.showToast(
          missingNames.length
            ? '分享已创建，' + missingNames.length + ' 个文件未加入'
            : (isFolder ? '目录分享已创建（' + this.bundleResult.fileCount + ' 个文件）' : '分享已创建（' + this.bundleResult.fileCount + ' 个文件）'),
          'success'
        );
        if (this.sharePanelVisible) this.loadShareBundles();
      } catch (err) {
        console.error('创建分享失败:', err);
        this.bundleError = '网络错误，请稍后重试。';
      } finally {
        this.bundleBusy = false;
      }
    },

    /* 单文件分享的字段级修改。与合集走不同端点，但对用户是同一件事。
       未填写的项一律 -1（保持不变）—— 想改标题就不该顺手把有效期抹掉。 */
    async submitFileShareUpdate({ expiresIn, password, slug, title, description }) {
      const key = String(this.bundleEditSlug || '').trim();
      if (!key) { this.bundleError = '无法定位该分享，请刷新后重试。'; return; }

      const body = { action: 'update' };
      body.expiresIn = expiresIn > 0 ? expiresIn : -1;
      body.password = password === '' ? -1 : password;
      /* 短链留空＝保持不变。要换一个就直接填新的。 */
      body.slug = slug || -1;
      body.title = title;
      body.description = description;

      this.bundleBusy = true;
      this.bundleError = '';
      this.bundleResult = null;
      try {
        const res = await fetch('/api/manage/share/' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          const messages = Array.isArray(data.messages) ? data.messages : [];
          this.bundleError = messages[0] || data.message || data.error || ('请求失败（HTTP ' + res.status + '）');
          return;
        }
        const path = data.sharePath || (data.shareSlug ? '/s/' + encodeURIComponent(data.shareSlug) : '');
        this.bundleResult = {
          url: path ? this.baseURL + path : '',
          slug: data.shareSlug || '',
          fileCount: 0,
          title: String(data.shareTitle || ''),
          description: String(data.shareDescription || ''),
          missingNames: [],
        };
        this.bundleWaitAndClose = true;
        this.showToast('分享已更新', 'success');
        if (this.sharePanelVisible) this.loadShares();
      } catch (err) {
        console.error('更新分享失败:', err);
        this.bundleError = '网络错误，请稍后重试。';
      } finally {
        this.bundleBusy = false;
      }
    },

    /* 原为 window.confirm，已统一到站内对话框 */
    async revokeShareFromPanel(s) {
      const name = s.fileName || s.kvKey;
      const ok = await this.askConfirm(
        `确定取消「<strong>${this.escapeHtml(name)}</strong>」的分享？<br>
         <span style="color:var(--text-muted);font-size:.8rem">取消后分享链接立即失效。</span>`,
        '取消分享', true
      );
      if (!ok) return;

      this.shareRevokingKey = s.kvKey;
      try {
        const res = await fetch('/api/manage/share/' + encodeURIComponent(s.kvKey), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ action: 'revoke' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(KVault.errorMessage(data, 'HTTP ' + res.status));
        }
        this.showToast('已取消分享', 'success');
        // 本地剔除，避免整表重拉
        this.shares = this.shares.filter(item => item.kvKey !== s.kvKey);
        if (this.shareStats) {
          this.shareStats = {
            ...this.shareStats,
            total: Math.max(0, this.shareStats.total - 1),
            active: Math.max(0, this.shareStats.active - (s.active ? 1 : 0)),
            expired: Math.max(0, this.shareStats.expired - (s.expired ? 1 : 0)),
            passwordProtected: Math.max(0, this.shareStats.passwordProtected - (s.passwordProtected ? 1 : 0))
          };
        }
      } catch (err) {
        console.error('取消分享失败:', err);
        this.showToast('取消分享失败：' + (err.message || '未知错误'), 'error');
      } finally {
        this.shareRevokingKey = '';
      }
    },

    /* ---------- 分享展示格式化 ---------- */
    formatShareExpiry(s) {
      if (!s.shareExpiresAt) return '永久有效';
      const remain = Number(s.shareExpiresAt) - Date.now();
      if (remain <= 0) return '已过期（' + this.formatTokenTime(s.shareExpiresAt) + '）';
      return '还剩 ' + this.formatShareDuration(remain) + '（至 ' + this.formatTokenTime(s.shareExpiresAt) + '）';
    },
    formatShareDuration(ms) {
      const seconds = Math.max(0, Math.floor(ms / 1000));
      if (seconds < 60) return seconds + ' 秒';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + ' 分钟';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' 小时';
      return Math.floor(hours / 24) + ' 天';
    },
    formatShareSize(bytes) {
      return KVault.formatBytes(bytes, { zero: '—' });
    },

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

    goHome() { location.href = '/'; },

    async loadPasskeys() {
      this.passkeyBusy = true;
      this.passkeyError = '';
      try {
        const data = await KVaultPasskey.list();
        if (!Array.isArray(data.credentials)) throw new Error('Passkey 列表格式无效');
        this.passkeys = data.credentials;
        this.passkeysLoaded = true;
        this.passkeyRp = data.rpID;
      } catch (error) {
        this.passkeyError = error.message;
      } finally {
        this.passkeyBusy = false;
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
          location.replace('/login.html?redirect=%2Fadmin%2Fsystem');
          return;
        }
        await this.loadPasskeys();
      } catch (error) {
        if (error.name !== 'AbortError') this.showToast(error.message, 'error');
      } finally {
        this.passkeyBusy = false;
      }
    },

    async tokenStepUp(target) {
      return this.tokenStepUpRequired
        ? { [KVaultPasskey.header]: await KVaultPasskey.stepUp('api-token:' + target) }
        : {};
    },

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
    try {
      const saved = localStorage.getItem('theme');
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      this.currentTheme = saved || (mq.matches ? 'dark' : 'light');
    } catch (e) {
      this.currentTheme = 'light';
    }
    document.documentElement.setAttribute('data-theme', this.currentTheme);

    /* 系统深浅色切换时同步（仅在用户未手动覆盖时） */
    try {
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
      const appEl = document.getElementById('app');
      if (appEl) appEl.classList.add('is-booted');
    }, bootDelay);

    /* 点击空白关闭下拉菜单 */
    this._closeMenusHandler = () => { this.openMenu = null; };
    document.addEventListener('click', this._closeMenusHandler);

    /* 键盘：Esc 关闭弹层（按层级从前往后）。
       板块本身不响应 Esc —— 它是页面结构，不是浮层。 */
    this._escHandler = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (this.accessSheet) { this.closeAccessSheet(); return; }
      if (this.qrVisible) { this.qrVisible = false; return; }
      if (this.bundleVisible) { this.closeBundleShare(); return; }
      if (this.moveVisible) { this.closeMovePicker(); return; }
      if (this.dialog.visible) { this.dialogCancel(); return; }
      if (this.openMenu) { this.openMenu = null; return; }
      if (this.filterSheetOpen && this.activeSection === 'files') { this.filterSheetOpen = false; return; }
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
    if (this.activeSection === 'files') this.search = new URLSearchParams(location.search).get('q') || '';
    if (this.activeSection === 'shares') this.readCollectShareRoute();
    const initialHash = this.isLegacyStorageRoute() ? STORAGE_SETTINGS_HASH : location.hash;
    try { history.replaceState(null, '', '/admin/' + this.activeSection + location.search + initialHash); } catch (e) { /* noop */ }
    this.onSectionEnter(this.activeSection);
    this.revealStorageSettings();
    /* pushState 不触发 hashchange，历史回退走 popstate */
    this._popHandler = () => {
      const s = this.sectionFromPath();
      if (this.isLegacyStorageRoute()) {
        try { history.replaceState(null, '', '/admin/system' + location.search + STORAGE_SETTINGS_HASH); } catch (e) { /* noop */ }
      }
      if (s === 'shares') this.readCollectShareRoute();
      else if (this.activeSection === 'shares') this.clearCollectSecret();
      if (s !== this.activeSection) {
        this.activeSection = s;
        KVaultQuickLook.close();
        this.openMenu = null;
        this.closeAccessSheet();
        this._clearSettingsEntering();
        window.scrollTo(0, 0);
        this.onSectionEnter(s);
      }
      this.revealStorageSettings();
    };
    window.addEventListener('popstate', this._popHandler);

    await this.initializeFileWorkspace();
  },

  beforeUnmount() {
    this._d1UpgradeStopped = true;
    clearTimeout(this._d1UpgradeTimer);
    this.cancelCardPress();
    this._detachDragPointer?.();
    document.removeEventListener('click', this._closeMenusHandler);
    document.removeEventListener('keydown', this._escHandler);
    window.removeEventListener('popstate', this._popHandler);
    this._unsubscribeTransfers?.();
    clearTimeout(this._transferNoteDelay);
    this.dismissTransferNotice();
    window.removeEventListener('storage', this.loadTransferRecords);
    window.removeEventListener('pageshow', this.loadTransferRecords);
    window.removeEventListener('pagehide', this.clearCollectSecret);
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
    search() { this.resetFileQuerySelection(); },
    searchScope() { this.resetFileQuerySelection(); },
    sort(v)      { try { localStorage.setItem('sort', v); } catch (e) {} },
    filter(v)    { this.resetFileQuerySelection(); try { localStorage.setItem('filter', v); } catch (e) {} },
    fileType(v)  { this.resetFileQuerySelection(); try { localStorage.setItem('fileType', v); } catch (e) {} },
    storage(v)   { this.resetFileQuerySelection(); try { localStorage.setItem('storage', v); } catch (e) {} },
    totalPages(total) {
      this.currentPage = Math.min(this.currentPage, total);
    },
    currentPage(v) {
      if (v > this.totalPages) this.currentPage = this.totalPages;
    }
  }
});
window.KVaultControls?.installVue(__kvApp);
window.kvApp = __kvApp.mount('#app');
