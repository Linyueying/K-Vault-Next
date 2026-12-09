window.KVaultAdminAirdrop = {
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
  airdropDirty() {
      return Boolean(this.cfgSnapshots.airdrop) && JSON.stringify(this.airdropForm) !== this.cfgSnapshots.airdrop;
    },
  airdropDaysLabel() {
      const hit = (this.airdropDayOptions || []).find(d => d.value === this.airdropDays);
      return hit ? hit.label : (this.airdropDays + ' 天');
    },
  backendComputed: {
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
  },
  selectAirdropDays(days) {
      this.openMenu = null;
      if (this.airdropDays === days) return;
      this.airdropDays = days;
      this.loadAirdropStats();
    },
  methods: {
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
  },
};
