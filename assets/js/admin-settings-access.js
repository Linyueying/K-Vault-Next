// @ts-check
/* 接入与服务：WebDAV、MCP 与 API Token。设置读取和鉴权仍由主程序编排。 */
{
const fragment = {
  stepUpDefaults: { tokenStepUpRequired: false },
  tokenData() { return {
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
  }; },
  serviceData() { return {
    /* WebDAV 服务端供客户端挂载本站；它与上传用的 WebDAV 存储后端是两个设置。 */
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
    /* MCP 默认关闭；后台启用后，仍可单独关闭工具（例如开放上传但禁用删除）。 */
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
  }; },
  tokenComputed: {
    tokenPanelVisible()     { return this.activeSection === 'system' && this.settingsGroup === 'services'; },
    tokenListLean()  { return (this.tokens || []).length > 40; },
    tokenListWrap()  { return this.tokenListLean  ? 'div' : Vue.TransitionGroup; },
  },
  serviceComputed: {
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
  },
  applyWebdavView(data) {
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
  },
  applyMcpView(data) {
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
  },
  sheetMethods: {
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
  },
  serviceMethods: {
    /* WebDAV 服务端：复制本部署的 /dav 挂载地址。 */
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
      const seq = this._mountRootReadSeq = (this._mountRootReadSeq || 0) + 1;
      this.webdavMountLoading = true;
      this.webdavMountError = '';
      try {
        const res = await fetch('/api/manage/webdav-root', { credentials: 'include', cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (this._mountRootReadSeq !== seq) return;
        if (!res.ok) throw new Error(KVault.errorMessage(data, '暂时无法读取挂载根目录，请刷新重试。'));
        this.applyWebdavMountView(data);
      } catch (e) {
        if (this._mountRootReadSeq === seq) this.webdavMountError = e.message || '暂时无法读取挂载根目录，请刷新重试。';
      } finally {
        if (this._mountRootReadSeq === seq) this.webdavMountLoading = false;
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
    /* MCP 服务地址始终取当前部署的 /mcp。 */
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
  },
  tokenMethods: {
    openTokenPanel() {
      this.openSettingsGroup('services');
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
  },
  stepUpMethods: {
    async tokenStepUp(target) {
      return this.tokenStepUpRequired
        ? { [KVaultPasskey.header]: await KVaultPasskey.stepUp('api-token:' + target) }
        : {};
    },
  },
};
window.KVaultAdminAccess = fragment;
// TypeScript imports the real fragment through the Node test entry; the browser uses its existing binding.
if (typeof module === "object" && module?.exports) module.exports = fragment;
}
