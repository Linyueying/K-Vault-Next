// @ts-check
/* A group owns its deep link, reads and controls. The menu itself never requests private data. */
(() => {
  const groups = Object.freeze([
    {id:'device', title:'本机偏好', hint:'外观、动效与本机上传默认值'},
    {id:'storage', title:'存储与传输', hint:'存储用量、缩略图与下载'},
    {id:'security', title:'访问与安全', hint:'访客权限、隔空投送、登录与防盗链'},
    {id:'services', title:'接入服务', hint:'WebDAV、MCP 与 API Token'},
    {id:'site', title:'站点与展示', hint:'网站信息、在线预览与 Show'},
    {id:'maintenance', title:'系统维护', hint:'版本、数据库与一致性检查'}
  ]);
  /** @param {string} id @returns {string} Stable existing storage anchor; other groups follow the same scheme. */
  const href = id => '/admin/system' + (id ? '#' + id + '-settings' : '');
  /** @param {string} path @param {string} hash @returns {string} Selected group, or the overview for unknown routes. */
  function fromRoute(path, hash) {
    if (/\/admin\/storage\/?$/.test(path)) return 'storage';
    if (/\/admin\/access\/?$/.test(path)) return 'services';
    return groups.find(group => '#' + group.id + '-settings' === hash)?.id || '';
  }
  /** @type {any} */
  const win = window;
  win.KVaultSettingsGroups = {
    groups, href, fromRoute,
    /** @returns {object} Per-document state; no global mutable settings or privileged prefetch. */
    data() { return {settingsGroups:groups, settingsGroup:'', groupReady:false, groupFailed:false,
      devicePrefs:{storageMode:'', parallelUpload:false, overflowFallback:true, liveEngine:true}, deviceNodes:[]}; },
    methods:{
      /** @this {any} @param {string} id @returns {string} URL of a valid settings group. */
      settingsHref(id) {
        const path = href(groups.some(g => g.id === id) ? id : '');
        return this.workspaceAdminHref?.('system', path) || path;
      },
      /** @this {any} @param {string} id @returns {void} Push a group visit in the same document, retaining native Back. */
      openSettingsGroup(id) {
        const url = this.settingsHref(id);
        if (this.activeSection !== 'system') { this.goSection('system',url); return; }
        if (this.navigateWorkspaceAdmin?.(url)) return;
        if ((location.pathname + location.search + location.hash) !== url) history.pushState(null,'',url);
        this.enterSettingsGroup();
        this.$nextTick(() => document.getElementById(id ? 'settings-detail-title' : 'settings-overview-title')?.focus({preventScroll:true}));
        window.scrollTo(0,0);
      },
      /** @this {any} @returns {void} Deactivate stale reads, group state and confidential one-time values. */
      leaveSettingsGroup() {
        this._groupVisit = (this._groupVisit || 0) + 1;
        this.tokenSecret = null; this.closeAccessSheet();
        this.openMenu = null;
        if (this.settingsGroup === 'maintenance') { this.pauseGlobalConsistency(); this.cancelConsistency(); }
        this.groupReady = false; this.groupFailed = false;
      },
      /** @this {any} @returns {Promise<void>} Activate only the visible settings group, after authentication. */
      async enterSettingsGroup() {
        if (this.fileWorkspaceAuth !== 'ready' || this.activeSection !== 'system') return;
        this.leaveSettingsGroup();
        const visit = this._groupVisit;
        const id = this.settingsGroup = fromRoute(location.pathname,location.hash);
        if (!id) return;
        const current = () => this._groupVisit === visit && this.activeSection === 'system';
        if (id === 'device') {
          this.readDevicePrefs();
          this.deviceNodes = [];
          try {
            const {options} = await win.KVault.fetchJSON('/api/manage/upload/options');
            if (!current()) return;
            if (!Array.isArray(options)) throw Error();
            this.deviceNodes = options.filter((/** @type {{id:string}} */ node) => win.KVaultDevicePrefs.nodes.includes(node.id));
          } catch { if (current()) this.groupFailed = true; }
          if (current()) this.groupReady = true;
          return;
        }
        // One aggregate GET per group visit. Only this group's untouched forms consume its view.
        const read = this.readSettingsForView();
        if (id === 'security') {
          if (this.passkeyAvailable) this.loadPasskeys();
          this.loadAirdropStats();
        } else if (id === 'services') {
          this.resetTokenForm(); this.loadTokens();
        } else if (id === 'maintenance') {
          this.checkD1Upgrade(); this.loadDeploymentVersion();
        }
        const ready = await this.loadSettings(read, id, visit);
        if (!current()) return;
        this.groupReady = ready; this.groupFailed = !ready;
        if (ready && id === 'storage') this.revealStorageSettings();
        if (ready && id === 'maintenance' && this._focusConsistency) {
          this._focusConsistency = false;
          this.$nextTick(() => this.$refs.consistencyHeading?.focus());
        }
      },
      /** @this {any} @returns {void} Read the same keys as the independent upload console. */
      readDevicePrefs() {
        const p = win.KVaultDevicePrefs;
        this.devicePrefs = {storageMode:p.get('storageMode') || '', parallelUpload:p.get('parallelUpload') === '1',
          overflowFallback:p.get('overflowFallback') !== '0', liveEngine:p.get('liveEngine') !== '0'};
      },
      /** @this {any} @param {'storageMode'|'parallelUpload'|'overflowFallback'|'liveEngine'} key @param {string|boolean} value @returns {void} */
      writeDevicePref(key,value) {
        const encoded = key === 'storageMode' ? String(value) || null : value ? '1' : '0';
        if (key === 'storageMode' && encoded && !this.deviceNodes.some((/** @type {{id:string}} */ n) => n.id === encoded)) return;
        if (!win.KVaultDevicePrefs.set(key,encoded)) { this.showToast('本机未能保存此偏好','error'); this.readDevicePrefs(); return; }
        this.readDevicePrefs(); this.openMenu = null;
        if (key === 'liveEngine') win.KVaultDevicePrefs.applyMotion(this.devicePrefs.liveEngine);
      }
    }
  };
})();
