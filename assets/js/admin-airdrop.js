// @ts-check
/* 隔空投送（Beta）管理后台 fragment：访客权限与使用统计。只在进入分享板块时加载。 */

// app-core.js 已先行加载并安装 window.KVault（admin.html 里 app-core.js 在本文件之前执行）。
// 两个来源二选一：浏览器里 globalThis 即 window，两者同值；vm 沙箱里两者可能各只有一个
// （见第 18 批教训：test-admin-transfer-hub / test-collect-admin-ui 只给裸全局 KVault，
// test-web-download-scheduler 只给 window.KVault）。本文件是顶层对象字面量（非 IIFE），
// 捕获名须与同页其它脚本的顶层绑定互不重名，故用 KVaultAirdrop。
const KVaultAirdrop = /** @type {KVaultAirdropApi} */ ((/** @type {any} */ (globalThis).KVault) || (/** @type {any} */ (window).KVault));

/**
 * 共享层里隔空投送管理用到的接口（app-core.js）。
 * @typedef {{errorMessage: (payload: any, fallback: string) => string}} KVaultAirdropApi
 */

/**
 * 隔空投送表单（站内单位是 MB；后端单位是字节，转换在 apply/save 两端做）。
 * @typedef {{
 *   enabled: boolean, guestAllowed: boolean, guestReceiveAllowed: boolean,
 *   maxFileSizeMb: number, dailyLimit: number, ttlMinutes: number, statsRetention: number
 * }} AirdropForm
 */

/**
 * 隔空投送环境基线（未在后台保存过时的取值；后端单位是字节）。
 * @typedef {{
 *   enabled: boolean, guestAllowed: boolean, guestReceiveAllowed: boolean,
 *   maxFileSize: number, dailyLimit: number, ttlMinutes: number, statsRetention: number
 * }} AirdropEnvBaseline
 */

/**
 * 中转节点（由 /api/manage/airdrop-stats 回传；未绑定时 name 为 null）。
 * @typedef {{name: string|null, label: string, maxBytes: number}} AirdropBackend
 */

/** 统计天数选项。 @typedef {{value: number, label: string}} AirdropDayOption */

/** 按天统计行。 @typedef {{day: string, total: number, completed: number, bytes: number}} AirdropStatsDay */

/**
 * 最近投送记录行（getUsageStats 的 recent 映射；outcome 为 completed/uploaded/cancelled/failed/expired）。
 * @typedef {{
 *   code: string, role: string, isGuest: boolean, fileName: string, fileSize: number,
 *   fileCount: number, totalSize: number, senderIp: string, receiverIp: string,
 *   outcome: string, createdAt: number, completedAt: number
 * }} AirdropStatsRecent
 */

/**
 * 用量统计（getUsageStats 返回；本 fragment 只读 bytes，其余字段由模板展示）。
 * @typedef {{
 *   range: number, total: number, completed: number, failed: number, guestCount: number,
 *   bytes: number, lastAt: number, successRate: number,
 *   byDay: AirdropStatsDay[], recent: AirdropStatsRecent[], activeSessions: number
 * }} AirdropStats
 */

/**
 * /api/manage/settings 返回的 airdrop 配置组（字段缺失时按 applyAirdropView 的缺省规则处理）。
 * @typedef {{
 *   source?: 'env'|'kv', enabled?: boolean, guestAllowed?: boolean, guestReceiveAllowed?: boolean,
 *   maxFileSize?: number, dailyLimit?: number, ttlMinutes?: number, statsRetention?: number
 * }} AirdropConfigView
 */

/**
 * 隔空投送 fragment 实例（admin.js 的 data/computed/methods 混入后；具名成员是本 fragment 与 host 实际用到的，
 * 其余混入方法经索引签名取用——方法集散在 admin.js / admin-files.js 等多个文件里）。
 * @typedef {{
 *   airdropLoading: boolean, airdropSaving: boolean, airdropSource: 'env'|'kv',
 *   airdropEnvBaseline: AirdropEnvBaseline, airdropForm: AirdropForm, airdropBackend: AirdropBackend,
 *   airdropBackendLoaded: boolean, airdropDays: number, airdropDayOptions: AirdropDayOption[],
 *   airdropStatsLoading: boolean, airdropStats: AirdropStats|null, airdropStatsError: string,
 *   airdropDirty: boolean, airdropDaysLabel: string,
 *   airdropBackendName: string, airdropBackendLabel: string, airdropBackendMaxLabel: string, airdropBytesLabel: string,
 *   cfgSnapshots: Record<string, string>, openMenu: string|null,
 *   _settingsLoadSeq: Record<string, number>|undefined,
 *   _beginSettingsLoad: (key: string) => number,
 *   _endSettingsLoad: (key: string, seq: number, succeeded?: boolean) => void,
 *   formatSize: (bytes: number|string|null) => string,
 *   showToast: (message: string, type?: string) => void,
 *   askConfirm: (message: string, title?: string, danger?: boolean, okText?: string) => Promise<boolean>,
 *   applyAutoSaveResult: (key: string, submitted: any, data: any) => boolean,
 *   applyAirdropView: (data: any) => void,
 *   loadAirdropStats: () => Promise<void>,
 *   [key: string]: any
 * }} AdminAirdropInstance
 */

/**
 * 隔空投送 fragment（admin.js 按名取用：data 展开进 data，airdropDirty / airdropDaysLabel
 * 与 backendComputed 展开进 computed，selectAirdropDays 与 methods 展开进 methods）。
 * @typedef {{
 *   data: () => {airdropLoading: boolean, airdropSaving: boolean, airdropSource: 'env'|'kv',
 *     airdropEnvBaseline: AirdropEnvBaseline, airdropForm: AirdropForm, airdropBackend: AirdropBackend,
 *     airdropBackendLoaded: boolean, airdropDays: number, airdropDayOptions: AirdropDayOption[],
 *     airdropStatsLoading: boolean, airdropStats: AirdropStats|null, airdropStatsError: string},
 *   airdropDirty: () => boolean,
 *   airdropDaysLabel: () => string,
 *   backendComputed: Record<string, any>,
 *   selectAirdropDays: (days: number) => void,
 *   methods: Record<string, any>
 * }} AdminAirdropFragment
 */

(/** @type {Window & {KVaultAdminAirdrop?: AdminAirdropFragment}} */ (window)).KVaultAdminAirdrop = {
  /**
   * @returns {{airdropLoading: boolean, airdropSaving: boolean, airdropSource: 'env'|'kv',
   *   airdropEnvBaseline: AirdropEnvBaseline, airdropForm: AirdropForm, airdropBackend: AirdropBackend,
   *   airdropBackendLoaded: boolean, airdropDays: number, airdropDayOptions: AirdropDayOption[],
   *   airdropStatsLoading: boolean, airdropStats: AirdropStats|null, airdropStatsError: string}}
   */
  data() { return {
    /* 隔空投送（Beta）：访客权限与使用统计。只在进入分享板块时加载。 */
    airdropLoading: false, airdropSaving: false,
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
    airdropStatsLoading: false, airdropStats: null, airdropStatsError: ''
  }; },
  /**
   * 表单是否与已保存快照不同。
   * @this {AdminAirdropInstance}
   * @returns {boolean}
   */
  airdropDirty() {
      return Boolean(this.cfgSnapshots.airdrop) && JSON.stringify(this.airdropForm) !== this.cfgSnapshots.airdrop;
    },
  /**
   * 当前统计天数的文案（未命中选项时回落「N 天」）。
   * @this {AdminAirdropInstance}
   * @returns {string}
   */
  airdropDaysLabel() {
      const hit = (this.airdropDayOptions || []).find(d => d.value === this.airdropDays);
      return hit ? hit.label : (this.airdropDays + ' 天');
    },
  backendComputed: {
    /**
     * @this {AdminAirdropInstance}
     * @returns {string} 中转节点后端名（未绑定时为空串）
     */
    airdropBackendName() {
      return this.airdropBackend && this.airdropBackend.name ? this.airdropBackend.name : '';
    },
    /**
     * @this {AdminAirdropInstance}
     * @returns {string} 中转节点显示名（未配置时为「未配置」）
     */
    airdropBackendLabel() {
      return (this.airdropBackend && this.airdropBackend.label) || '未配置';
    },
    /**
     * @this {AdminAirdropInstance}
     * @returns {string} 节点单文件上限（无上限时为「—」）
     */
    airdropBackendMaxLabel() {
      const bytes = Number((this.airdropBackend && this.airdropBackend.maxBytes) || 0);
      return bytes ? this.formatSize(bytes) : '—';
    },
    /**
     * @this {AdminAirdropInstance}
     * @returns {string} 统计周期内已送达的总字节数
     */
    airdropBytesLabel() {
      const bytes = Number((this.airdropStats && this.airdropStats.bytes) || 0);
      return this.formatSize(bytes);
    },
  },
  /**
   * 切换统计天数（相同值不重载；换天后重载统计）。
   * @this {AdminAirdropInstance}
   * @param {number} days - 天数（1 / 7 / 30）
   * @returns {void}
   */
  selectAirdropDays(days) {
      this.openMenu = null;
      if (this.airdropDays === days) return;
      this.airdropDays = days;
      this.loadAirdropStats();
    },
  methods: {
    /**
     * 加载隔空投送设置（失败时 toast，不抛错）。
     * @this {AdminAirdropInstance}
     * @returns {Promise<void>}
     */
    async loadAirdropSettings() {
      const loadSeq = this._beginSettingsLoad('airdrop');
      this.airdropLoading = true;
      let loadedOk = false;
      try {
        const res = await fetch('/api/manage/settings', { credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVaultAirdrop.errorMessage(data, '读取设置失败'));
        this.applyAirdropView(data);
        loadedOk = true;
      } catch (e) {
        this.showToast(e.message || '读取隔空投送设置失败', 'error');
      } finally {
        if ((this._settingsLoadSeq?.airdrop || 0) === loadSeq) this.airdropLoading = false;
        this._endSettingsLoad('airdrop', loadSeq, loadedOk);
      }
    },
    /**
     * 按后台返回回填表单与快照（缺省规则见各字段注释；环境基线有则覆盖）。
     * @this {AdminAirdropInstance}
     * @param {{airdrop?: AirdropConfigView, airdropEnvBaseline?: AirdropEnvBaseline}} data - /api/manage/settings 返回
     * @returns {void}
     */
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
    /**
     * 保存隔空投送设置（先拦非法值；成功后按 host 的自动保存结果回写）。
     * @this {AdminAirdropInstance}
     * @param {any} submitted - 提交时的表单快照（透传给 host）
     * @returns {Promise<boolean|undefined>}
     */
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
        if (!res.ok) throw new Error(KVaultAirdrop.errorMessage(data, '保存失败'));
        const saved = this.applyAutoSaveResult('airdrop', submitted, data);
        this.showToast('隔空投送设置已保存', 'success');
        return saved;
      } catch (e) {
        this.showToast(e.message || '保存失败', 'error');
      } finally {
        this.airdropSaving = false;
      }
    },
    /**
     * 恢复默认隔空投送设置（确认后删后台保存值，回落环境变量基线）。
     * @this {AdminAirdropInstance}
     * @returns {Promise<void>}
     */
    async resetAirdropSettings() {
      this.airdropSaving = true;
      try {
        const res = await fetch('/api/manage/settings?group=airdrop', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVaultAirdrop.errorMessage(data, '恢复默认失败'));
        this.applyAirdropView(data);
        this.showToast('已恢复为环境变量基线', 'success');
      } catch (e) {
        this.showToast(e.message || '恢复默认失败', 'error');
      } finally {
        this.airdropSaving = false;
      }
    },
    /**
     * 加载用量统计与节点探测（统计失败时仍应用 backend / config；失败时记错误文案）。
     * @this {AdminAirdropInstance}
     * @returns {Promise<void>}
     */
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
        if (!res.ok) throw new Error(KVaultAirdrop.errorMessage(data, '读取统计失败'));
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
    /**
     * 清空使用记录（确认后删库并重载统计）。
     * @this {AdminAirdropInstance}
     * @returns {Promise<void>}
     */
    async clearAirdropStats() {
      const ok = await this.askConfirm('清空后不可恢复，确定要清空隔空投送的使用记录吗？', '清空使用记录', true);
      if (!ok) return;
      this.airdropStatsLoading = true;
      try {
        const res = await fetch('/api/manage/airdrop-stats', { method: 'DELETE', credentials: 'include' });
        const data = await res.json();
        if (!res.ok) throw new Error(KVaultAirdrop.errorMessage(data, '清空失败'));
        this.showToast('使用记录已清空', 'success');
        await this.loadAirdropStats();
      } catch (e) {
        this.showToast(e.message || '清空失败', 'error');
      } finally {
        this.airdropStatsLoading = false;
      }
    },
    /**
     * 投送结果文案（未知值原样显示，空值回落「—」）。
     * @this {AdminAirdropInstance}
     * @param {string} outcome - 投送结果（completed / uploaded / cancelled / failed / expired）
     * @returns {string}
     */
    airdropOutcomeLabel(outcome) {
      /** @type {Record<string, string>} */
      const map = { completed: '已送达', uploaded: '未取走', cancelled: '已取消', failed: '失败', expired: '已过期' };
      return map[outcome] || outcome || '—';
    },
  },
};
