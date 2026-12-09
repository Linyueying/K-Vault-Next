window.KVaultAdminBrand = {
  defaults: { currentTheme: 'light', viewTransition: 'view-forward' },
  createDockDrag() { return { active:false, lock:'', x0:0, y0:0, pos0:0, pos:0, from:-1, to:-1, moved:false, pointerId:-1, el:null }; },
  syncState() { return {
    /* ===== 同步状态点（黄=同步中 / 绿=已同步 / 红=失败）=====
       状态机与重试逻辑在共享层 KVault.createSyncTracker()，页面只做绑定。
       追踪范围：目录的新建/重命名/删除（写操作）。读操作不驱动状态点；
       写请求成功后黄点保持，绿点由 syncVerifier 拿到确切 KV 证据后点亮。 */
    syncState: 'idle', syncDetail: { attempts: 0, lastError: null }, syncTracker: null
  }; },
  data() { return {
    /* 站点品牌（自定义网站名 / 标题）。各状态工厂由 Vue 实例在原选项位置调用。 */
    brandingSaving: false, brandingSource: 'env',
    brandingEnvBaseline: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' },
    brandingForm: { siteName: 'K-Vault-NEXT', siteTitle: 'K-Vault-NEXT' }
  }; },
  computed: {
    brandingDirty() {
      return Boolean(this.cfgSnapshots.branding) && JSON.stringify(this.brandingForm) !== this.cfgSnapshots.branding;
    },
    brandingPanelVisible()  { return this.activeSection === 'system'; },
    /* Dock 指示器落点（0-3）：拖拽中用手势的浮点 pos，否则按当前板块查表 */
    dockIndicatorIndex() {
      if (this.dockDrag.active && this.dockDrag.lock === 'x') return this.dockDrag.pos;
      const key = FILE_SUB_SECTIONS.includes(this.activeSection) ? 'files' : this.activeSection;
      const slot = DOCK_SLOT_BY_SECTION[key];
      return typeof slot === 'number' ? slot : 0;
    },
    dockDragActive() { return this.dockDrag.active && this.dockDrag.lock === 'x'; },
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
  },
  viewMethods: {
    /* 主题切换带非线性色彩过渡；未表态时跟随系统，手动切换后偏好写入 localStorage。 */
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
  },
  syncMethods: {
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
  },
  dockMethods: {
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
  },
  methods: {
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
  },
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
