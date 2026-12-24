// @ts-check
/* 后台文件、合集和目录分享。脚本由 admin.js 按原先顺序装入同一 Vue 应用。 */
{
const published = {};
published.KVaultAdminShares = {
  formState() { return {
    /* 合集分享：把选中文件聚合成一个分享链接 */
    bundleVisible: false,
    bundleFiles: [],
    bundleBusy: false,
    bundleError: '',
    bundleResult: null,
    /* 只有创建成功的对话框，关闭时才刷新分享管理。 */
    bundleWaitAndClose: false,
    /* files 分享所选文件；folder 实时分享整个目录。 */
    bundleMode: 'files',
    /* 目录模式下的目标目录：{ path, name, fileCount, includeSubfolders } */
    bundleFolder: null,
    /* 同一对话框：空值新建，bundle 编辑合集或目录，file 编辑单文件的分享属性。 */
    bundleEditKind: '',
    bundleEditSlug: '',
    /* 合集/目录创建成功后回写的 slug：没有它，"再改一次"会变成新建。 */
    bundleSlug: '',
    bundleForm: { expiresIn: 0, password: '', slug: '', title: '', description: '' },
    /* 分享二维码弹层 */
    qrVisible: false,
    qrUrl: '',
    qrTitle: '',
  }; },
  listState() { return {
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
  }; },
  panelComputed: { sharePanelVisible()     { return this.activeSection === 'shares'; } },
  leanComputed: {
    shareListLean()  { return (this.filteredShares || []).length > 40; },
    bundleListLean() { return (this.filteredShareBundles || []).length > 40; },
  },
  wrapComputed: {
    shareListWrap()  { return this.shareListLean  ? 'div' : Vue.TransitionGroup; },
    bundleListWrap() { return this.bundleListLean ? 'div' : Vue.TransitionGroup; },
  },
  filterComputed: {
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
  },
  formComputed: {
    /* ---------- 合集分享 ---------- */
    bundleFileNames() {
      return this.bundleFiles.map(f => f.fileName || f.name || f.id || '').filter(Boolean);
    },
    /* 文件名预览：超过 4 个就省略，避免对话框被长清单撑长。 */
    /** @this {{bundleFileNames:string[]}} */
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
  },
  methods: {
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
      if (this.navigateWorkspaceAdmin?.(this.workspaceAdminHref('shares', href))) return;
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
  },
};
window.KVaultAdminShares = published.KVaultAdminShares;
// TypeScript imports the real fragment through the Node test entry; the browser uses its existing binding.
if (typeof module === "object" && module?.exports) module.exports = published.KVaultAdminShares;
}
