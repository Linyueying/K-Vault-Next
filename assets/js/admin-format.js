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
// Inline outlines match the admin toolbar and do not depend on the subset icon font.
const TRANSFER_ICON_PATHS = {
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  move: ['M3 7h18m-4-4 4 4-4 4M21 17H3m4-4-4 4 4 4'],
  airdrop: ['M22 2 15 22l-4-9-9-4 20-7ZM22 2 11 13'],
  file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6'],
};
const TRANSFER_STATES = {
  queued: ['排队中', 'info'], running: ['进行中', 'info'], paused: ['已暂停', 'warn'],
  done: ['已完成', 'success'], failed: ['失败', 'error'], cancelled: ['已取消', 'warn'],
  'handed-off': ['已交给浏览器', 'info'], unknown: ['待确认', 'warn'],
};
/** @typedef {'active' | 'ended' | 'attention'} AdminTransferGroup */
/**
 * Admin rows merge current registry views with older workbench receipts, so
 * progress, local actions and the creation time may be absent on legacy rows.
 * @typedef {Pick<TransferView, 'id' | 'kind' | 'name' | 'status' | 'updatedAt'> & Partial<TransferView> & { retryLegacy?: boolean, legacyInfo?: string }} AdminTransferRow
 */
/**
 * @typedef {object} AdminTransferSource
 * @property {readonly TransferView[]} transferLiveRows
 * @property {readonly UploadTransferRecord[]} transferRecords
 */
/** @typedef {{__isFolder?: false, name: string, metadata: {fileName?: string, folderPath?: string|null}}} AdminDisplayFile */
/** @typedef {{__isFolder: true, path: string, folderName: string}} AdminDisplayFolder */
/** @typedef {AdminDisplayFile | AdminDisplayFolder} AdminDisplayEntry */

/** @param {TransferStatus} status @returns {AdminTransferGroup} */
function transferGroup(status) {
  if (['queued', 'running', 'paused'].includes(status)) return 'active';
  return ['done', 'handed-off', 'cancelled'].includes(status) ? 'ended' : 'attention';
}
const FILE_SUB_SECTIONS = ['trash'];
const DOCK_SLOT_BY_SECTION = Object.fromEntries(SECTION_ORDER.map((section, index) => [section, index]));

/** @param {string|null} path @returns {string} */
function adminSectionFromPath(path) {
  const seg = String(path || '').split('/').filter(Boolean).pop() || '';
  if (seg === 'access' || seg === 'storage') return 'system';
  return FILE_SUB_SECTIONS.includes(seg) || SECTION_ORDER.includes(seg) ? seg : 'files';
}

/* 长按判定阈值（毫秒）。450~500ms 是移动端长按的常见区间：
   短于 400ms 会与「点按」混淆，长于 600ms 用户会以为没反应。 */
const LONG_PRESS_MS = 380;
/* 后台展示与路径格式化。传输视图只投影已获准读取的行，不读取存储或控制传输。 */
window.KVaultAdminFormat = {
  transferComputed: {
    /** @returns {{value: string, label: string}[]} */
    transferKinds() {
      return [{ value: 'all', label: '全部类型' }, ...Object.entries(TRANSFER_KINDS).map(([value, label]) => ({ value, label }))];
    },
    /** @returns {{value: 'all'|AdminTransferGroup, label: string}[]} */
    transferFilters() {
      return [{value:'all',label:'全部状态'}, {value:'active',label:'进行中'}, {value:'attention',label:'需查看'}, {value:'ended',label:'已结束'}];
    },
    /** @this {AdminTransferSource} @returns {AdminTransferRow[]} */
    transferRows() {
      const history = new Map(this.transferRecords.map(record => [record.id, record]));
      /** @type {AdminTransferRow[]} */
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
    /** @this {{transferRows: AdminTransferRow[], transferKind: 'all'|TransferKind, transferFilter: 'all'|AdminTransferGroup}} @returns {AdminTransferRow[]} */
    visibleTransferRecords() {
      return this.transferRows.filter(row => (this.transferKind === 'all' || row.kind === this.transferKind)
        && (this.transferFilter === 'all' || transferGroup(row.status) === this.transferFilter));
    },
    /** @this {Pick<AdminTransferSource, 'transferLiveRows'>} @returns {number} */
    transferActiveCount() { return this.transferLiveRows.filter(row => transferGroup(row.status) === 'active').length; },
    /** @this {{transferActiveCount: number, transferUnseen: boolean}} @returns {string} */
    transferDockLabel() {
      return '传输' + (this.transferActiveCount ? '，' + this.transferActiveCount + ' 项进行中' : '') + (this.transferUnseen ? '，有新结果' : '');
    },
  },
  methods: {
    /** @param {string|null} v @returns {string} */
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
    /* 缩略图地址：/file/<key> → /thumb/<key>（走共享层，避免各页各造一份）。
       缩略图缺失或文件受保护时，服务端会 302 回原图，故这里无需回退分支。 */
    /** @param {{name?: string}|null} item @returns {string} */
    thumbOf(item) {
      if (!item || !item.name) return '';
      return KVault.thumbUrl('/file/' + item.name);
    },
    /* 交给共享层：与全站其它页面同一份实现，避免各页漂移 */
    /** @param {number|string|null} b @returns {string} */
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
    /** @param {Pick<AdminDisplayFolder, '__isFolder' | 'path'> | Pick<AdminDisplayFile, '__isFolder' | 'name'>} item @returns {string} */
    entryKey(item) {
      return item.__isFolder ? 'folder:' + item.path : 'file:' + item.name;
    },
    /** @param {AdminDisplayEntry} item @returns {string} */
    entryName(item) {
      return item.__isFolder ? item.folderName : (item.metadata.fileName || item.name);
    },
    /** @param {Pick<AdminDisplayFolder, '__isFolder' | 'path'> | AdminDisplayFile} item @returns {string} */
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
    fileActionIcon(icon) {
      return ({
        'fa-circle-check': ['M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z', 'm9 12 2 2 4-4'],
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
    compareEntryNames(a, b) {
      const left = String(a || ''), right = String(b || '');
      return left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' }) ||
        (left < right ? -1 : left > right ? 1 : 0);
    },
    /** @param {TransferKind} kind @returns {string} */
    transferKindLabel(kind) { return TRANSFER_KINDS[kind] || '传输'; },
    /** @param {TransferStatus} status @returns {string} */
    transferStatusLabel(status) { return TRANSFER_STATES[status]?.[0] || '待确认'; },
    /** @param {TransferStatus} status @returns {string} */
    transferStatusClass(status) { return 'kv-transfer-card__status--' + (TRANSFER_STATES[status]?.[1] || 'warn'); },
    /** @param {TransferKind} kind @returns {string[]} */
    transferIconPaths(kind) {
      return Object.hasOwn(TRANSFER_ICON_PATHS, kind) ? TRANSFER_ICON_PATHS[kind] : TRANSFER_ICON_PATHS.file;
    },
    opPercent(op) {
      if (!op || !op.limit) return 0;
      return Math.min(100, (op.used / op.limit) * 100).toFixed(1);
    },
    isOpLow(op) {
      if (!op || !op.limit) return 0;
      return op.remaining < op.limit * 0.2;
    },
    escapeHtml(s) {
      return KVault.escapeHtml(s);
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
    /* 交给 Intl，自动获得本地化日期格式（含 29 个地区的差异） */
    formatTokenTime(ts) {
      const value = Number(ts || 0);
      if (!value) return '—';
      return TIME_FMT.format(new Date(value));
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
  },
};
