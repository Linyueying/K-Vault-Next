// @ts-check
/* 后台文件与回收站。脚本由 admin.js 按原先顺序装入同一 Vue 应用。 */
(function () {
// DOM-only tickets: a cancelled animation from an older open cycle cannot close a reopened dialog.
const fileDialogExits = new WeakMap();
/** @type {WeakMap<object, {id: number, x: number, y: number, path: string, seq: number}>} */
const folderSwipes = new WeakMap();

/** @returns {URL} */
function fileFolderHistoryUrl(path = '') {
  const url = new URL(location.href);
  // Upload-location links are one-time entry points, not the next folder's URL.
  url.searchParams.delete('locate');
  const scopedQuery = url.searchParams.has('q') && ['all', 'folder'].includes(url.searchParams.get('scope'));
  if (scopedQuery) url.searchParams.delete('q');
  url.searchParams.delete('scope');
  url.searchParams.delete('type');
  // Even the root is an explicit destination when revealing a search hit.
  if (path || scopedQuery) url.searchParams.set('folder', path);
  else url.searchParams.delete('folder');
  return url;
}

/** @param {string} from @param {string} to @returns {void} */
function recordFolderStep(from, to) {
  try {
    const state = history.state || {};
    const trail = state.kvaultFileFolder === from && Array.isArray(state.kvaultFileTrail) ? state.kvaultFileTrail : [];
    history.replaceState({ ...state, kvaultFileFolder: from, kvaultFileTrail: trail }, '');
    history.pushState({ kvaultFileFolder: to, kvaultFileTrail: [...trail.slice(-31), from] }, '', fileFolderHistoryUrl(to));
  } catch { /* In-app navigation still works without the History API. */ }
}

const fragment = {
  folderNodeComponent: window.KVaultAdminFolderNode,
  stageState() { return {
    /* 视图切换锁高：true 时 .view-stage 带 min-height（值由 --stage-lock-h
       提供）。见 lockStageHeight 的说明。 */
    stageLocking: false,
    /* 内容变矮时，由 unlockStageHeight 平滑释放 min-height；
       .is-settling 须响应式绑定，避免被 Vue 的 class 更新覆盖。 */
    stageSettling: false,
  }; },
  trashState() { return {
    trashItems: [],
    trashChecked: [],
    trashNext: null,
    trashLoadOffset: 0,
    trashLoading: false,
    trashError: '',
    trashPurgeResult: null,
    trashBusyMessage: '',
    trashBusy: false,
  }; },
  listState() { return {
    files: [], folders: [], nextCursor: null, total: 0, loadingMore: false,
    /* 文件用 name、目录用 dir:<path> 标记动画：请求中 is-trashing，确认后 is-deleting，
       本地移除后用 FLIP 补位；撤销先挂 is-restoring，再落地新数据。 */
    trashingNames: [], deletingNames: [], restoringNames: [],
    loadError: '', folderLoadError: '',
    fileWorkspaceAuth: 'pending', fileListReady: false, folderListReady: false,
    fileWorkspaceRevealed: false, libraryCategory: '', fileUploadRouteState: '',
  }; },
  queryState() { return {
    search: '', searchScope: 'folder', currentPage: 1, pageSize: 24,
    sort: 'dateDesc', filter: 'all', fileType: 'all', storage: 'all',
  }; },
  folderState() { return {
    folderPath: '', folderLoading: false,
    folderPanelCollapsed: false,
    expandedFolders: {},
  }; },
  actionState() { return {
    fileActionItem: null,
    fileActionOpenKey: null,
    r2Move: null,
    focusedEntryKey: null,
    selectionAnchor: null,
    desktopDrag: false,
    drag: { ids: [], folderPath: '', target: null },

    moveVisible: false, moveBusy: false, moveError: '', moveFiles: [], moveFolderSources: [], moveTarget: '', moveSearch: '', moveLimit: 50, newFolder: '', moveNewOpen: false, moveNewError: '',
    folderCreate: { parent: '', name: '', source: '', error: '' },
  }; },
  interactionState() { return {
    /* 长按多选：longPressActive 为真时卡片/行处于「点一下就切换选中」模式 */
    longPressActive: false,
    selectedFolders: [],
    filterSheetOpen: false,

    telegramDownload: null,
  }; },
  filterOptions() { return {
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
  }; },
  listComputed: {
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
        const t = f.metadata.fileType || this.type(f.metadata.fileName || f.name);
        const category = this.effectiveFileType || this.fileType;
        if (category !== 'all' && (t === 'file' ? 'document' : t) !== category) return false;
        if (this.storage !== 'all' && (f.metadata.storageType || this.storageType(f.name)) !== this.storage) return false;
        return true;
      });
    },
    searchAcrossFolders() { return Boolean(this.libraryCategory) || (Boolean(this.search.trim()) && this.searchScope === 'all'); },
    effectiveFileType() { return this.libraryCategory || this.fileType; },
    /** @this {{filtered:ClassicListedFile[],sort:string,compareEntryNames:(a:string,b:string)=>number}} */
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
    /* 当前目录先显示可进入的子目录，再显示排序后的文件。
       目录条目用 __isFolder 标识，name、id 均为 dir:<path>，避免与文件 key、拖拽 id 冲突。 */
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
      if (this.libraryCategory || this.activeFilterCount) return [];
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
    /** @this {{currentFolders:ClassicBrowserRow[],sorted:ClassicListedFile[]}} */
    currentEntries() {
      return this.currentFolders.concat(this.sorted);
    },
    /** @this {{currentEntries:ClassicBrowserRow[],currentPage:number,pageSize:number}} */
    pageEntries() {
      return this.currentEntries.slice((this.currentPage - 1) * this.pageSize, this.currentPage * this.pageSize);
    },
  },
  workspaceComputed: {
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
    /** @this {{entriesTotal:number,pageSize:number}} */
    totalPages() { return Math.max(1, Math.ceil(this.entriesTotal / this.pageSize)); },
    /** @this {{totalPages:number,currentPage:number}} */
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
      if ((this.effectiveFileType || this.fileType) !== 'all') n += 1;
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
    /* 用扁平路径构建 <folder-node> 树；根节点不渲染。
       旧 KV 或迁移数据可能缺父目录，沿路径补齐中间层，确保子节点从根可达。 */
    /** @this {{folderTreeNodes:Array<{path:string,fileCount:number}>}} */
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
    /** @this {{selectedCount:number,pageEntries:ClassicBrowserRow[]}} */
    offPageSelectionCount() {
      return this.selectedCount - this.pageEntries.filter(item => item.selected).length;
    },
    canShareSelection() {
      return this.selectedFolders.length === 0 ? this.selectedFiles.length > 0
        : this.selectedFolders.length === 1 && this.selectedFiles.length === 0;
    },
    /** @this {ClassicFileActionsView} */
    fileActionGroups() {
      const item = this.fileActionItem;
      const action = (id, label, icon, run, danger = false) => ({ id, label, icon, run, danger });
      const trash = item?.trashEntry;
      if (trash) {
        if (trash.processing) return [[action(
          'resume-trash', '继续' + ({ trash:'回收', restore:'恢复', purge:'删除' }[trash.operation] || '处理'),
          'fa-circle-check', () => this.applyTrash('resume', [trash])
        )]];
        return [
          [{ ...action('restore-trash', '恢复', 'fa-circle-check', () => this.applyTrash('restore', [trash])),
            disabled: this.trashBusy || trash.purging }],
          [action('purge-trash', trash.purging ? '继续删除' : '彻底删除', 'fa-trash', () => this.confirmPurge(trash), true)],
        ];
      }
      if (item?.__isFolder) return [
        [action('open', '打开', 'fa-folder-open', () => this.openEntry(item)),
         action('consistency', '检查一致性', 'fa-circle-check', () => this.openEntryConsistency(item))],
        [action('share', '分享文件夹', 'fa-share-nodes', () => this.openFolderShare(item.path, item.folderName)),
         action('collect', '收文件链接', 'fa-link', () => this.openCollectFolder(item.path))],
        [
          action('rename', '重命名', 'fa-pen', () => this.renameFolderAt(item.path)),
          action('move', '移动到…', 'fa-folder-tree', () => this.openMoveFolder(item.path)),
        ],
        [action('trash', '移入回收站', 'fa-trash', () => this.deleteFolderAt(item.path), true)],
      ];
      if (item) {
        // Trash wrappers and folders both returned above; this is a normalized list row.
        const file = /** @type {ClassicListedFile} */ (item);
        const sharing = [
          action('share', '分享', 'fa-share-nodes', () => this.openBundleShare([file])),
          action('copy', '复制直链', 'fa-link', () => this.copy(file)),
        ];
        if (this.isShowMedia(file) && !this.showBusy) sharing.push(
          action('show', '添加到 Show', 'fa-images', () => this.publishShow([file]))
        );
        return [
          [
            action('preview', '预览', 'fa-eye', trigger => this.openEntry(file, trigger)),
            action('download', '下载', 'fa-download', () => this.downloadEntry(file)),
            ...(file.id || file.metadata?.id ? [action('consistency', '检查一致性', 'fa-circle-check', () => this.openEntryConsistency(file))] : []),
          ],
          sharing,
          [
            action('rename', '重命名', 'fa-pen', () => this.editName(file)),
            action('like', file.metadata.liked ? '取消收藏' : '收藏', 'fa-bookmark', () => this.toggleLike(file)),
            action('move', '移动到…', 'fa-folder-tree', () => this.openMove(file)),
            ...(!this.r2Move && ['telegram', 'kv'].includes(file.metadata.storageType || file.metadata.storage || this.storageType(file.name))
              ? [action('move-r2', '移动到 R2', 'fa-cloud-arrow-up', () => this.moveToR2(file))] : []),
          ],
          [action('trash', '移入回收站', 'fa-trash', () => this.deleteFile(file), true)],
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
    /** @this {{moveSearch:string,moveTarget:string,moveFolderIndex:Map<string,Array<{path:string,name:string}>>,isInsideMoveSource:(path:string)=>boolean,compareEntryNames:(a:string,b:string)=>number}} */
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
  },
  filterComputed: {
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
  },
  thumbnailMethods: {
    formatFileIcon(name, mime, isFolder = false) {
      return KVault.fileIconClass(name, mime, isFolder);
    },
    /* 一次降级：缩略图失败先退回原图，原图也失败就交给浏览器自身的破图表现。 */
    onThumbError(event, item) {
      if (!event || !event.target || !item) return;
      if (!item._thumbFallback) {
        item._thumbFallback = true;
        event.target.src = '/file/' + item.name;
      }
    },
  },
  selectionMethods: {
    /* Pointer Events 长按进入多选；移动、抬起或取消都会清计时器，避免与滚动、拖拽冲突。 */
    setFolderSelected(path, selected) {
      const p = this.normalizeFolderPath(path || '');
      if (!p) return;
      const idx = this.selectedFolders.indexOf(p);
      if (selected && idx === -1) this.selectedFolders.push(p);
      else if (!selected && idx > -1) this.selectedFolders.splice(idx, 1);
    },

    setEntrySelected(item, selected) {
      if (item.__isFolder) this.setFolderSelected(item.path, selected);
      else item.selected = selected;
    },
    openEntry(item, trigger) {
      if (item.__isFolder) this.selectFolder(item.path, true);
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
      const target = this.entryParent(item);
      const needsList = this.libraryCategory || this.search.trim();
      const selected = this.selectFolder(target, true);
      if (needsList && selected) await selected;
      const nav = this.navSeq;
      await this.$nextTick();
      if (this.activeSection !== 'files' || this.folderPath !== target || this.search || this.libraryCategory || this.loadError) return;
      const index = this.currentEntries.findIndex(entry => this.entryKey(entry) === key);
      if (index < 0) return;
      const entry = this.currentEntries[index];
      this.setEntrySelected(entry, true);
      this.selectionAnchor = key;
      this.currentPage = Math.floor(index / this.pageSize) + 1;
      await this.$nextTick();
      if (this.navSeq === nav && this.activeSection === 'files') this.focusFileEntry(index % this.pageSize);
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
      this.fileActionOpenKey = item?.trashEntry ? 'trash:' + this.trashKey(item.trashEntry) : item ? this.entryKey(item) : null;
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

    /* 桌面用工具栏、触屏用长按进入多选；进入不预选，退出清空选择。 */
    toggleSelectionMode() {
      if (this.longPressActive) this.exitLongPress();
      else { this.longPressActive = true; this.openMenu = null; }
    },

    /* 退出多选模式 */
    exitLongPress() {
      this.longPressActive = false;
      this.clearSelection();
    },
  },
  filterMethods: {
    /* ================= 筛选 ================= */
    resetFileQuerySelection() {
      this.clearSelection();
      this.selectionAnchor = null;
      this.currentPage = 1;
    },
    /** @param {boolean} open @returns {void} */
    setFileFiltersOpen(open) {
      this.filterSheetOpen = open;
      if (!open) {
        this.openMenu = null;
        if (document.activeElement?.closest('#file-filters')) this.$refs.fileFilterTrigger?.focus({ preventScroll:true });
      }
    },
    /** Reuse the file list's keyed movement for a user-initiated sort or filter.
     * @param {() => void} change @returns {void} */
    _animateFileQuery(change) {
      const snapshot = document.documentElement.dataset.perf === 'low' ? null : this._captureEntryRects();
      change();
      this.currentPage = 1;
      this.openMenu = null;
      if (snapshot) this.$nextTick(() => this._playEntryFlip(snapshot));
    },
    setType(v) {
      this._animateFileQuery(() => {
        if (this.libraryCategory) this.setLibraryCategory(v === 'all' ? '' : v);
        else { this._temporaryFileFilters = false; this.fileType = v; }
      });
    },
    setStorage(v) {
      if (this.storage === v) { this.openMenu = null; return; }
      this._animateFileQuery(() => { this._temporaryFileFilters = false; this.storage = v; });
    },
    setSort(v) {
      this._animateFileQuery(() => { this.sort = v; });
    },
    setFilter(v) {
      this._animateFileQuery(() => { this._temporaryFileFilters = false; this.filter = v; });
    },
    clearFileFilters() {
      this._animateFileQuery(() => {
        if (this.libraryCategory) this.setLibraryCategory('');
        this._temporaryFileFilters = false;
        this.fileType = 'all';
        this.storage = 'all';
        this.filter = 'all';
      });
    },
    clearAllFilters() {
      this.clearFileFilters();
      this.search = '';
    },
  },
  stageMethods: {
    /* 离场分支为 absolute，固定切换前 .view-stage 的 min-height，避免页面塌陷和 dock 跳动。
       锁覆盖整个入场过渡；新内容长回原高度即可提前释放。
       新内容较矮时，由 unlockStageHeight 平滑释放锁，避免浏览器突然钳制 scrollTop。 */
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
    /* 新分支挂载就修正越界的 scrollY；平铺与列表的共用底板在首帧开始收起。 */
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
        if (!(hNatural && hNatural < lockH)) return;
        // 越界只校正一次，不用逐帧滚动触发移动浏览器的地址栏伸缩。
        if (window.scrollY > y1) window.scrollTo(0, y1);
        const y = window.scrollY;
        if (lockH <= hNatural + 2 || y > y1 || this._prefersReducedMotion()) return;
        // 两个分支仍在切换，先把锁高交给现有的沉降动画。离场分支脱离文档流，
        // 舞台从旧高度连续过渡，不用等到原锁高定时器结束才开始收白底。
        clearTimeout(this._stageLockTimer);
        this._stageLockTimer = null;
        this._stageLockH = 0;
        this.stageLocking = false;
        this._settleStageHeightAfterReflow(lockH, hNatural, 260, y);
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
        /* 舞台底板可见；若未在首帧开始收起，位置合法时复用文件移除的高度收敛，
           不发出额外滚动事件。 */
        if (y0 <= y1) {
          if (lockH > hNatural + 2 && !this._prefersReducedMotion()) {
            this._settleStageHeightAfterReflow(lockH, hNatural, 260, y0);
          } else {
            el.style.removeProperty('--stage-lock-h');
          }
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
  },
  downloadMethods: {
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
  },
  listMethods: {
    /** URLs explicitly request a cross-directory file category; prefer precise locators.
     * @returns {void} */
    applyScopedFileRoute() {
      const params = new URLSearchParams(location.search);
      const locate = params.has('locate');
      const q = params.get('q');
      const type = params.get('type');
      this.libraryCategory = !locate && !params.has('folder') && params.get('scope') === 'all' &&
        ['image','video','audio','document'].includes(type || '') ? type : '';
      if (this.libraryCategory || (q !== null && params.get('scope') === 'all')) {
        this._temporaryFileFilters = true;
        this.storage = this.filter = 'all';
        if (!this.libraryCategory) this.fileType = 'all';
      }
      if (locate || q !== null || this._explicitFileQuery) this.search = locate ? '' : (q || '');
      if (q !== null || this._explicitFileQuery) this.searchScope = params.get('scope') === 'all' ? 'all' : 'folder';
      this._explicitFileQuery = q !== null;
      this._explicitScopedSearch = this._explicitFileQuery && ['all','folder'].includes(params.get('scope') || '');
    },
    /** @param {string} value @returns {void} */
    setLibraryCategory(value) {
      this.libraryCategory = value;
      try {
        const url = new URL(location.href);
        if (value) {
          url.searchParams.set('type',value);
          url.searchParams.set('scope','all');
          url.searchParams.delete('folder');
          url.searchParams.delete('locate');
        } else {
          url.searchParams.delete('type');
          if (!url.searchParams.has('q')) url.searchParams.delete('scope');
        }
        history.replaceState(history.state,'',url);
      } catch { /* The in-page selection remains usable without History. */ }
      this.queueScopedFileList();
    },
    /** Decode the current input once; the value stays stable for a request and its continuation.
     * @returns {string} */
    scopedFileQuery() {
      const term = this.search.trim();
      if (!this.libraryCategory && (!term || (this.searchScope !== 'all' && !this._explicitScopedSearch))) return '';
      const cross = this.searchScope === 'all' || Boolean(this.libraryCategory);
      const params = new URLSearchParams({scope: cross ? 'all' : 'folder'});
      if (term) params.set('q',term);
      if (this.libraryCategory) params.set('type',this.libraryCategory);
      if (!cross) params.set('folder',this.folderPath);
      return params.toString();
    },
    /** Keep routed search refreshable. Editing a normal, local search still does not change URL. @returns {void} */
    syncExplicitFileQuery() {
      if (!this._explicitFileQuery || this.activeSection !== 'files') return;
      try {
        const url = new URL(location.href);
        if (this.search.trim()) {
          url.searchParams.set('q',this.search);
          if (!this.libraryCategory) url.searchParams.set('scope',this.searchScope);
        } else {
          url.searchParams.delete('q');
          if (!this.libraryCategory) url.searchParams.delete('scope');
          this._explicitFileQuery = false;
          this._explicitScopedSearch = false;
        }
        if (url.search !== location.search) history.replaceState(history.state,'',url);
      } catch { /* The in-page search remains usable without History. */ }
    },
    /** Discard results from an outdated search, including during the debounce window. @returns {void} */
    queueScopedFileList() {
      if (this._scopedFileTimer) clearTimeout(this._scopedFileTimer);
      this._scopedFileTimer = null;
      if (this.activeSection !== 'files' || this.fileWorkspaceAuth !== 'ready' || !this._fileListingStarted) return;
      const query = this.scopedFileQuery();
      if (query === this._activeFileQueryKey) return;
      this._fileLoadSeq = (this._fileLoadSeq || 0) + 1;
      this._activeFileQueryKey = null;
      this._scopedFileTimer = setTimeout(() => this.loadList(),160);
      this.files = [];
      this.nextCursor = null;
      this.fileListReady = false;
      this.loadError = '';
      this.loadingMore = true;
    },
    /** @returns {Promise<void>|undefined} */
    loadNextScopedFilePage() {
      if (this.loadingMore || !this.nextCursor || this.scopedFileQuery() !== this._activeFileQueryKey) return;
      return this.loadList({append:true});
    },
    async loadList(opts = {}) {
      if (this._scopedFileTimer) clearTimeout(this._scopedFileTimer);
      this._scopedFileTimer = null;
      const sequence = this._fileLoadSeq = (this._fileLoadSeq || 0) + 1;
      const query = this.scopedFileQuery();
      const append = Boolean(opts.append && query && query === this._activeFileQueryKey && this.nextCursor);
      this._activeFileQueryKey = query;
      if (!opts.silent) this.loadingMore = true;
      this.loadError = '';
      try {
        const files = append ? this.files.slice() : [];
        const seen = new Set(files.map(item => item.name));
        let after = append ? this.nextCursor : null;
        do {
          const params = new URLSearchParams(query);
          params.set('view','browser');
          if (after) params.set('after', after);
          const result = await KVault.fetchJSON(`/api/manage/list?${params}`);
          if (sequence !== this._fileLoadSeq || query !== this.scopedFileQuery()) return;
          if (!Array.isArray(result?.keys) || result.success === false ||
              (result.after && (typeof result.after !== 'string' || result.after === after))) throw new Error('文件列表响应无效');
          for (const item of result.keys) {
            if (seen.has(item.name)) continue;
            seen.add(item.name);
            files.push({
              ...item,
              selected: false,
              metadata: Object.assign({ liked:false, fileName:item.name, fileSize:0, TimeStamp:0 }, item.metadata)
            });
          }
          after = result.after;
        } while (after && !query);
        const selected = new Set(this.selectedFiles.map(item => item.name));
        files.forEach(item => { item.selected = selected.has(item.name); });
        const snap = typeof opts.beforeApply === 'function' ? opts.beforeApply() : null;
        this.files = files;
        this.fileListReady = true;
        this.nextCursor = query ? after : null;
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
        p.set('_t', String(Date.now()));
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
      const route = location.pathname + location.search;
      await Promise.all([this.loadFolders(), this.loadList()]);
      if (this.activeSection === 'files' && !this._workspaceAdminInactive &&
          location.pathname + location.search === route && this.fileUploadRouteState) {
        const target = this.readUploadResultLocation();
        if (target) await this.showUploadResultLocation(target);
      }
    },
  },
  treeMethods: {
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

    /** Apply a browser Back or Forward entry for this file workspace.
     * @param {unknown} path @returns {void} */
    restoreFileFolderHistory(path) {
      if (typeof path !== 'string' || this.normalizeFolderPath(path) !== path) return;
      let next = path;
      if (this.folderListReady && this.fileListReady) {
        const exists = dir => this.moveFolderIndex.has(dir) || this.files.some(file => this.entryParent(file) === dir);
        while (next && !exists(next)) next = next.slice(0, Math.max(0, next.lastIndexOf('/')));
      }
      this.selectFolder(next);
    },

    /** @returns {boolean} */
    canSwipeFileFolder() {
      return this.activeSection === 'files' && !!this.folderPath && !this.longPressActive &&
        !this.selectedCount && !this.filterSheetOpen && !this.openMenu && !document.querySelector('dialog[open]');
    },

    /** @param {TouchEvent} event @returns {void} */
    startFileFolderSwipe(event) {
      folderSwipes.delete(this);
      if (event.touches.length !== 1 || !this.canSwipeFileFolder() ||
          event.target instanceof Element && event.target.closest('button, a, input, textarea, select, [contenteditable]')) return;
      const finger = event.touches[0], left = this.$refs.viewStage.getBoundingClientRect().left;
      if (finger.clientX < left || finger.clientX - left > 36) return;
      folderSwipes.set(this, { id: finger.identifier, x: finger.clientX, y: finger.clientY,
        path: this.folderPath, seq: this.navSeq });
    },

    /** @param {TouchEvent} event @returns {void} */
    moveFileFolderSwipe(event) {
      const start = folderSwipes.get(this), finger = event.touches[0];
      if (!start) return;
      if (event.touches.length !== 1 || finger.identifier !== start.id ||
          (Math.abs(finger.clientY - start.y) > 14 &&
           Math.abs(finger.clientY - start.y) >= Math.abs(finger.clientX - start.x))) {
        this.cancelFileFolderSwipe();
      }
    },

    /** @returns {void} */
    cancelFileFolderSwipe() { folderSwipes.delete(this); },

    /** @param {TouchEvent} event @returns {void} */
    finishFileFolderSwipe(event) {
      const start = folderSwipes.get(this), finger = event.changedTouches[0];
      this.cancelFileFolderSwipe();
      if (!start || !finger || event.touches.length || start.id !== finger.identifier ||
          start.path !== this.folderPath || start.seq !== this.navSeq || !this.canSwipeFileFolder()) return;
      const dx = finger.clientX - start.x, dy = Math.abs(finger.clientY - start.y);
      if (dx < 76 || dy > 48 || dx < 2 * dy) return;
      if (event.cancelable) event.preventDefault(); // Avoid activating the item under the swipe.
      this.cancelCardPress();
      this.goToFileAncestor(this.folderPath.slice(0, Math.max(0, this.folderPath.lastIndexOf('/'))));
    },

    /** Navigate an existing breadcrumb without putting the child behind it in history.
     * @param {string} path @returns {void} */
    goToFileAncestor(path) {
      const current = this.folderPath;
      if (!current || (path && !current.startsWith(path + '/'))) return;
      try {
        const state = history.state || {}, trail = state.kvaultFileTrail;
        if (state.kvaultFileFolder === current && Array.isArray(trail)) {
          const index = trail.lastIndexOf(path);
          if (index !== -1) {
            history.go(index - trail.length);
            return;
          }
        }
        // A deep link or a restored location may not have an in-app Back entry.
        history.replaceState({ ...state, kvaultFileFolder: path, kvaultFileTrail: [] }, '', fileFolderHistoryUrl());
      } catch { /* Native history is optional; the in-page navigation still works. */ }
      this.selectFolder(path);
    },

    /** @param {string} path @param {boolean} [recordHistory] @returns {void} */
    selectFolder(path, recordHistory = false) {
      const next = this.normalizeFolderPath(path);
      const leaveSearch = recordHistory && Boolean(this.libraryCategory || this.search.trim());
      if (next === this.folderPath && !leaveSearch && !this.fileUploadRouteState) return;
      if (recordHistory) {
        this.fileUploadRouteState = '';
        recordFolderStep(this.folderPath, next);
      }
      if (leaveSearch) {
        this.libraryCategory = '';
        this._explicitFileQuery = false;
        this._explicitScopedSearch = false;
        this._temporaryFileFilters = true;
        this.search = '';
        this.searchScope = 'folder';
        this.storage = this.filter = this.fileType = 'all';
      }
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
      if (leaveSearch) return this.loadList();
    },
  },
  actionMethods: {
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

    /* 工具栏把当前目录及其内容移入回收站；行内操作复用 deleteFolderAt。 */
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
        const detail = url === '/api/manage/files/move-folder' && result?.error === 'D1_UNAVAILABLE' &&
          typeof result.message === 'string' && result.message
          ? result.message : KVault.errorMessage(result, '未能确认移动结果');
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
      const task = window.KVaultTransferCenter?.begin({kind:'move', name:folderName, isFolder:true, status:'running', detail:'正在移动文件夹'});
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
        const data = await KVault.fetchJSON(`/api/manage/trash?offset=${offset}`);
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

    /**
     * Serialize accepted recycle-bin operations through their final refresh, including undo.
     * @param {'trash'|'restore'|'purge'|'resume'} action
     * @param {Array<{id:string, name?:string, kind?:string, folderPath?:string, trashedAt?:number, operation?:string, storage?:string}>} items
     * @returns {Promise<void>}
     */
    async applyTrash(action, items) {
      if (!items.length) return;
      const previous = this._trashOperationTail;
      this.trashBusy = true;
      const task = Promise.resolve(previous).catch(() => {})
        .then(() => this._applyTrashOperation(action, items));
      this._trashOperationTail = task;
      try {
        await task;
      } finally {
        if (this._trashOperationTail === task) {
          this._trashOperationTail = null;
          this.trashBusy = false;
        }
      }
    },

    async _applyTrashOperation(action, items) {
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
            /** @type {{action:string,kind:string,id:string,trashedAt?:number,operation?:string}} */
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

    /**
     * Move the exact file to the recycle bin, coalescing clicks while it is queued or running.
     * @param {{name:string, metadata:{fileName?:string}}} item
     * @returns {Promise<void>}
     */
    async deleteFile(item) {
      const id = item.name;
      const pending = this._singleFileTrashPending || (this._singleFileTrashPending = new Set());
      if (pending.has(id)) return;
      pending.add(id);
      try {
        if (this.trashBusy) this.showToast('已排队，上一项完成后移入回收站。');
        await this.applyTrash('trash', [{ id, name: item.metadata.fileName || id }]);
      } finally {
        pending.delete(id);
      }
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
        if (!r.success) throw new Error(r.error === 'D1_UNAVAILABLE' && typeof r.message === 'string' && r.message
          ? r.message : KVault.errorMessage(r, '重命名失败'));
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
  },
  previewMethods: {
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
  },
};
window.KVaultAdminFiles = fragment;
// TypeScript imports the real fragment through the Node test entry; the browser uses its existing binding.
if (typeof module === "object" && module?.exports) module.exports = fragment;
})();
