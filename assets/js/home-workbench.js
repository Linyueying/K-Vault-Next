// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
  window.KVaultHomeWorkbench = function (session, isActive, firstStatus, goUploads) {
    'use strict';

    var MB = 1024 * 1024;
    var QUICK_UPLOAD_MAX = 20 * MB;
    var LS = { history: 'kv_home_history', storage: 'kv_home_storage', fmt: 'kv_home_link_fmt' };
    var NODE_LABELS = {
      r2: 'R2', telegram: 'Telegram', s3: 'S3', webdav: 'WebDAV',
      github: 'GitHub', huggingface: 'HuggingFace', discord: 'Discord'
    };

    var state = {
      phase: 'loading', // 'loading' | 'auth-error' | 'ready'
      auth: { authenticated: false, authRequired: false },
      guestUpload: null,
      airdrop: { enabled: false, guestAllowed: false, guestReceiveAllowed: true, nodes: [] },
      statusLoaded: false,
      statusFailed: false,
      enabledNodes: [],
      defaultUploadNode: 'telegram',
      limits: {},
      webdavServer: null,
      airdropNode: '',
      quickUploading: false,
      lastUploadedUrl: '',
      linkFormat: 'url'
    };

    var loadSeq = 0;
    var airdropHandledFromUrl = false;
    var lastAirdropTrigger = null;

    /**
     * Element types follow workspace/home-template.js; dynamic ids retain HTMLElement.
     */
    /** @typedef {"logoutNavBtn" | "refreshTelemetryBtn" | "retryInitBtn" | "gateAirdropBtn" | "retryStatusBtn" | "quickUploadCopyBtn" | "quickUploadBtn" | "openAirdropSend" | "openAirdropRecv" | "inlineAirdropGo" | "clearRecentBtn" | "closeAirdropModal" | "airdropTabSend" | "airdropTabRecv" | "airdropSendBtn" | "airdropCopyCodeBtn" | "airdropCopyLinkBtn" | "airdropSendCancelBtn" | "airdropRecvBtn" | "airdropRecvCancelBtn"} HomeButtonId */
    /** @typedef {"airdropModal"} HomeDialogId */
    /** @typedef {"quickUploadInput" | "inlineAirdropCode" | "airdropFile" | "airdropCodeInput"} HomeInputId */
    /** @typedef {"quickUploadProgress"} HomeProgressId */
    /** @template {string} Id
     * @typedef {Id extends HomeButtonId ? HTMLElementTagNameMap["button"] : Id extends HomeDialogId ? HTMLElementTagNameMap["dialog"] : Id extends HomeInputId ? HTMLElementTagNameMap["input"] : Id extends HomeProgressId ? HTMLElementTagNameMap["progress"] : HTMLElement} HomeElement
     */
    /** @template {string} Id @param {Id} id @returns {HomeElement<Id>|null} */
    var $ = function (id) { return /** @type {HomeElement<Id>|null} */ (document.getElementById(id)); };

    function read(k, fb) { try { var v = localStorage.getItem(k); return v == null ? fb : v; } catch (e) { return fb; } }
    function write(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
    function readJSON(k, fb) { try { return JSON.parse(read(k, '')) || fb; } catch (e) { return fb; } }

    var savedFmt = read(LS.fmt, 'url');
    if (savedFmt === 'url' || savedFmt === 'md' || savedFmt === 'html') {
      state.linkFormat = savedFmt;
    }

    function escapeHtml(s) {
      if (window.KVault && typeof window.KVault.escapeHtml === 'function') {
        return window.KVault.escapeHtml(s);
      }
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    function formatSize(bytes) {
      if (bytes == null || isNaN(Number(bytes))) return '';
      if (window.KVault && typeof window.KVault.formatBytes === 'function') {
        return window.KVault.formatBytes(bytes);
      }
      var n = Number(bytes) || 0;
      var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return (i ? n.toFixed(n >= 100 ? 0 : 1) : n) + ' ' + u[i];
    }

    function formatRelativeTime(ts) {
      if (!ts) return '';
      var diff = Math.max(0, Date.now() - Number(ts));
      if (diff < 60 * 1000) return '刚刚';
      if (diff < 3600 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
      if (diff < 86400 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
      var d = new Date(Number(ts));
      if (isNaN(d.getTime())) return '';
      return (d.getMonth() + 1) + '/' + d.getDate();
    }

    function errorMessage(payload, fallback) {
      if (window.KVault && typeof window.KVault.errorMessage === 'function') {
        return window.KVault.errorMessage(payload, fallback);
      }
      if (payload && typeof payload === 'object') {
        if (typeof payload.error === 'string' && payload.error) return payload.error;
        if (payload.error && typeof payload.error.message === 'string' && payload.error.message) return payload.error.message;
        if (typeof payload.message === 'string' && payload.message) return payload.message;
      }
      return fallback || '请求失败';
    }

    function isImage(name, type) {
      return /^image\//.test(type || '') || /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(name || '');
    }

    function setFileStatusText(node, text, file) {
      var glyph = document.createElement('i');
      glyph.className = KVault.fileIconClass(file.name, file.type || file.mime);
      glyph.setAttribute('aria-hidden', 'true');
      node.replaceChildren(glyph, document.createTextNode(' ' + text));
    }

    function absUrl(src) {
      return /^https?:\/\//i.test(src) ? src : location.origin + src;
    }

    function formatLinkOutput(item, fmt) {
      var url = absUrl(item.src);
      var rawName = String(item.name || 'file');
      if (fmt === 'md') {
        var safeMdName = rawName.replace(/[\[\]]/g, '');
        return isImage(item.name, item.type)
          ? '![' + safeMdName + '](' + url + ')'
          : '[' + safeMdName + '](' + url + ')';
      }
      if (fmt === 'html') {
        var safeAttrUrl = escapeHtml(url);
        var safeAttrName = escapeHtml(rawName);
        return isImage(item.name, item.type)
          ? '<img src="' + safeAttrUrl + '" alt="' + safeAttrName + '">'
          : '<a href="' + safeAttrUrl + '">' + safeAttrName + '</a>';
      }
      return url;
    }

    function formatActLabel() {
      if (state.linkFormat === 'md') return '复制 MD';
      if (state.linkFormat === 'html') return '复制 HTML';
      return '复制';
    }

    function toast(msg, kind, opts) {
      var tone = kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : kind === 'undo' ? 'undo' : kind === 'info' ? 'info' : 'success';
      if (window.KVault && typeof window.KVault.showToast === 'function') {
        window.KVault.showToast(msg, tone, opts);
      }
    }

    function copyText(text) {
      return window.KVault && typeof window.KVault.copy === 'function'
        ? window.KVault.copy(text)
        : Promise.resolve(false);
    }

    function getLoginHref() {
      var p = location.pathname || '/';
      if (p === '/index.html') p = '/';
      var target = p + (location.search || '') + (location.hash || '');
      if (!target || target.charAt(0) !== '/') target = '/';
      return '/login.html?redirect=' + encodeURIComponent(target);
    }

    function syncLoginLinks() {
      var href = getLoginHref();
      ['loginNavBtn', 'gateLoginBtn', 'errorLoginBtn'].forEach(function (id) {
        var el = $(id);
        if (el) el.setAttribute('href', href);
      });
    }
    syncLoginLinks();

    function canSendAirdrop() {
      var ad = state.airdrop;
      return Boolean(ad && ad.enabled && (state.auth.authenticated || !state.auth.authRequired || ad.guestAllowed));
    }

    function canRecvAirdrop() {
      var ad = state.airdrop;
      return Boolean(ad && ad.enabled && (state.auth.authenticated || !state.auth.authRequired || ad.guestReceiveAllowed));
    }

    function isPrivateLocked() {
      var auth = state.auth;
      return Boolean(auth.authRequired && !auth.authenticated && !(state.guestUpload && state.guestUpload.enabled));
    }

    function setAuthOnlyVisible(visible) {
      /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-auth-only]')).forEach(function (el) {
        el.hidden = !visible;
      });
    }

    /* ================= 退出登录 ================= */
    $('logoutNavBtn').addEventListener('click', async function () {
      var btn = this;
      btn.disabled = true;
      try {
        var res = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) throw new Error('退出失败 (HTTP ' + res.status + ')');
        toast('已退出登录', 'info');
        setTimeout(function () { location.reload(); }, 350);
      } catch (e) {
        btn.disabled = false;
        toast((e && e.message) || '退出失败', 'error');
      }
    });

    /* ================= 协议地址复制 ================= */
    document.addEventListener('click', function (e) {
      var epBtn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-copy-ep]'));
      if (!epBtn) return;
      e.preventDefault();
      e.stopPropagation();
      var ep = epBtn.getAttribute('data-copy-ep') || '';
      var full = location.origin + ep;
      copyText(full).then(function (ok) {
        toast(ok ? ('已复制：' + full) : '复制失败', ok ? 'success' : 'error');
      });
    });

    /* ================= 最近直链 ================= */
    function syncFormatSegment() {
      var seg = $('recentFormatSeg');
      if (!seg) return;
      seg.querySelectorAll('[data-link-fmt]').forEach(function (btn) {
        var active = btn.getAttribute('data-link-fmt') === state.linkFormat;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
    syncFormatSegment();

    $('recentFormatSeg').addEventListener('click', function (e) {
      var btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-link-fmt]'));
      if (!btn) return;
      var fmt = btn.getAttribute('data-link-fmt');
      if (!fmt || fmt === state.linkFormat) return;
      state.linkFormat = fmt;
      write(LS.fmt, fmt);
      syncFormatSegment();
      renderRecent();
    });

    function getValidRecentAll() {
      var raw = readJSON(LS.history, []);
      if (!Array.isArray(raw)) return [];
      return raw.filter(function (item) {
        return item && typeof item === 'object' && typeof item.src === 'string' && item.src;
      });
    }

    function renderRecent() {
      var all = getValidRecentAll();
      var list = all.slice(0, 6);
      var hasItems = list.length > 0;
      var listEl = $('recentList');
      listEl.hidden = !hasItems;
      $('recentEmpty').hidden = hasItems;
      $('clearRecentBtn').hidden = !hasItems;
      $('recentFormatSeg').hidden = !hasItems;
      $('recentCountBadge').hidden = !hasItems;
      $('recentCountBadge').textContent = String(list.length);
      listEl.setAttribute('data-count', String(list.length));

      if (!hasItems) {
        listEl.innerHTML = '';
        return;
      }

      var actText = formatActLabel();
      listEl.innerHTML = list.map(function (item, idx) {
        var iconCls = KVault.fileIconClass(item.name, item.type);
        var thumb = isImage(item.name, item.type)
          ? '<img src="' + escapeHtml(item.src) + '" alt="" loading="lazy">'
          : '<i class="' + iconCls + '" aria-hidden="true"></i>';
        var meta = [];
        if (item.size) meta.push(formatSize(item.size));
        if (item.node) meta.push(NODE_LABELS[item.node] || item.node);
        var relTime = formatRelativeTime(item.ts);
        if (relTime) meta.push(relTime);
        var fullHref = escapeHtml(absUrl(item.src));
        return '<div class="home-recent-item">' +
          '<button type="button" class="home-recent-item__main" data-recent="' + idx + '" title="点击复制">' +
            '<span class="home-recent-item__left">' +
              '<span class="home-recent-item__thumb">' + thumb + '</span>' +
              '<span class="home-recent-item__meta">' +
                '<span class="home-recent-item__name">' + escapeHtml(item.name || '未命名文件') + '</span>' +
                '<span class="home-recent-item__sub">' + escapeHtml(meta.join(' · ') || item.src) + '</span>' +
              '</span>' +
            '</span>' +
            '<span class="home-recent-item__act">' + escapeHtml(actText) + '</span>' +
          '</button>' +
          '<span class="home-recent-item__tools">' +
            '<a class="home-recent-tool" href="' + fullHref + '" target="_blank" rel="noopener noreferrer" title="打开" aria-label="新标签页打开">' +
              '<i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i>' +
            '</a>' +
            '<button type="button" class="home-recent-tool home-recent-tool--del" data-recent-del="' + idx + '" title="移除" aria-label="移除记录">' +
              '<i class="fas fa-xmark" aria-hidden="true"></i>' +
            '</button>' +
          '</span>' +
        '</div>';
      }).join('');
    }

    $('recentList').addEventListener('error', function (e) {
      var img = /** @type {Element|null} */ (e.target);
      if (!img || img.tagName !== 'IMG') return;
      var holder = img.closest('.home-recent-item__thumb');
      if (!holder) return;
      holder.innerHTML = '<i class="' + KVault.fileIconClass('', 'image/*') + '" aria-hidden="true"></i>';
    }, true);

    function pushRecent(entry) {
      var list = getValidRecentAll();
      list.unshift(entry);
      write(LS.history, JSON.stringify(list.slice(0, 30)));
      renderRecent();
    }

    $('recentList').addEventListener('click', function (e) {
      var delBtn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-recent-del]'));
      if (delBtn) {
        var delIdx = +delBtn.getAttribute('data-recent-del');
        var current = getValidRecentAll();
        if (delIdx >= 0 && delIdx < current.length) {
          current.splice(delIdx, 1);
          write(LS.history, JSON.stringify(current));
          renderRecent();
        }
        return;
      }

      var btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-recent]'));
      if (!btn) return;
      var item = getValidRecentAll()[+btn.dataset.recent];
      if (item && item.src) {
        var text = formatLinkOutput(item, state.linkFormat);
        var actBadge = btn.querySelector('.home-recent-item__act');
        copyText(text).then(function (ok) {
          toast(ok ? '已复制' : '复制失败', ok ? 'success' : 'error');
          if (ok && actBadge) {
            var prev = actBadge.textContent;
            actBadge.textContent = '已复制';
            actBadge.classList.add('is-copied');
            setTimeout(function () {
              if (actBadge.isConnected) {
                actBadge.textContent = prev;
                actBadge.classList.remove('is-copied');
              }
            }, 1200);
          }
        });
      }
    });

    $('clearRecentBtn').addEventListener('click', function () {
      var backup = getValidRecentAll();
      write(LS.history, '[]');
      renderRecent();
      if (backup.length) {
        toast('已清空记录', 'undo', {
          actionLabel: '撤销',
          action: function () {
            write(LS.history, JSON.stringify(backup));
            renderRecent();
            toast('已恢复', 'success');
          }
        });
      }
    });

    /* ================= 存储节点切换 ================= */
    function renderNodeRoutingTags() {
      var defaultLabel = NODE_LABELS[state.defaultUploadNode] || state.defaultUploadNode;
      $('nodeTags').innerHTML = state.enabledNodes.map(function (k) {
        var selected = k === state.defaultUploadNode;
        var lim = state.limits[k] && state.limits[k].maxBytes;
        var label = NODE_LABELS[k] || k;
        var title = lim ? (label + '（上限 ' + formatSize(lim) + '）') : label;
        return '<button type="button" class="home-node-tag' + (selected ? ' is-selected' : '') + '" data-pick-node="' + escapeHtml(k) + '" aria-pressed="' + (selected ? 'true' : 'false') + '" title="' + escapeHtml(title) + '">' +
          '<span class="home-node-tag__led" aria-hidden="true"></span>' +
          '<span>' + escapeHtml(label) + '</span>' +
        '</button>';
      }).join('');
      $('dragMaskRoute').textContent = '节点：' + defaultLabel;
    }

    $('nodeTags').addEventListener('click', function (e) {
      var btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-pick-node]'));
      if (!btn) return;
      var node = btn.getAttribute('data-pick-node');
      if (!node || state.enabledNodes.indexOf(node) === -1) return;
      if (node === state.defaultUploadNode) return;
      state.defaultUploadNode = node;
      write(LS.storage, node);
      renderNodeRoutingTags();
      toast('已切换到 ' + (NODE_LABELS[node] || node), 'info');
    });

    /* ================= 主工作台渲染 ================= */
    function renderWorkspace() {
      var locked = isPrivateLocked();

      if (state.phase === 'loading') {
        $('statusStrip').innerHTML = '<span class="home-pill"><span class="home-dot" aria-hidden="true"></span>正在连接…</span>';
        $('workspaceLoading').hidden = false;
        $('workspaceError').hidden = true;
        $('privateGate').hidden = true;
        $('workspaceMain').hidden = true;
        $('loginNavBtn').hidden = true;
        $('logoutNavBtn').hidden = true;
        setAuthOnlyVisible(false);
        return;
      }

      if (state.phase === 'auth-error') {
        $('statusStrip').innerHTML = '<span class="home-pill home-pill--error"><span class="home-dot home-dot--error" aria-hidden="true"></span>连接失败</span>';
        $('workspaceLoading').hidden = true;
        $('workspaceError').hidden = false;
        $('privateGate').hidden = true;
        $('workspaceMain').hidden = true;
        $('loginNavBtn').hidden = false;
        $('logoutNavBtn').hidden = true;
        setAuthOnlyVisible(false);
        return;
      }

      var auth = state.auth;
      var canSend = canSendAirdrop();
      var canRecv = canRecvAirdrop();

      $('workspaceLoading').hidden = true;
      $('workspaceError').hidden = true;
      $('loginNavBtn').hidden = !(auth.authRequired && !auth.authenticated);
      $('logoutNavBtn').hidden = !(auth.authRequired && auth.authenticated);
      $('privateGate').hidden = !locked;
      $('workspaceMain').hidden = locked;
      setAuthOnlyVisible(auth.authRequired && auth.authenticated);

      var pills = [];
      if (!auth.authRequired) {
        pills.push('<span class="home-pill"><span class="home-dot home-dot--ok" aria-hidden="true"></span>开放空间</span>');
      } else if (auth.authenticated) {
        pills.push('<span class="home-pill"><span class="home-dot home-dot--ok" aria-hidden="true"></span>已登录</span>');
      } else if (state.guestUpload && state.guestUpload.enabled) {
        pills.push('<span class="home-pill home-pill--primary"><span class="home-dot home-dot--info" aria-hidden="true"></span>访客模式</span>');
        if (state.guestUpload.maxDailyUploads) {
          pills.push('<span class="home-pill">每日上限 ' + escapeHtml(state.guestUpload.maxDailyUploads) + ' 次</span>');
        }
      } else {
        pills.push('<span class="home-pill home-pill--warn"><span class="home-dot home-dot--warn" aria-hidden="true"></span>需要登录</span>');
      }

      if (locked) {
        $('gateAirdropBtn').hidden = !canRecv;
        $('privateGateDesc').textContent = canRecv
          ? '请登录后使用，或凭 6 位取件码接收文件。'
          : '请登录后使用工作台。';
        if (canRecv) {
          pills.push('<span class="home-pill"><span class="home-dot home-dot--info" aria-hidden="true"></span>支持取件码</span>');
        }
        $('statusStrip').innerHTML = pills.join('');
        syncAirdropControls(canSend, canRecv);
        return;
      }

      $('statusAlert').hidden = !state.statusFailed;

      if (state.statusFailed) {
        pills.push('<span class="home-pill home-pill--warn"><span class="home-dot home-dot--warn" aria-hidden="true"></span>状态不可用</span>');
        $('uploadLimitBadge').textContent = '状态暂不可用';
        $('uploadLimitBadge').className = 'home-pill home-pill--warn';
        $('nodeTags').innerHTML = '<span class="home-node-empty">未能读取存储节点，可直接进入上传台。</span>';
      } else if (state.enabledNodes.length) {
        var names = state.enabledNodes.slice(0, 3).map(function (k) { return NODE_LABELS[k] || k; }).join(' · ');
        if (state.enabledNodes.length > 3) names += ' +' + (state.enabledNodes.length - 3);
        pills.push('<span class="home-pill"><span class="home-dot home-dot--ok" aria-hidden="true"></span>' + escapeHtml(names) + '</span>');
        renderNodeRoutingTags();
        var maxBytes = 0;
        state.enabledNodes.forEach(function (k) {
          var m = state.limits[k] && state.limits[k].maxBytes;
          if (m && m > maxBytes) maxBytes = m;
        });
        $('uploadLimitBadge').textContent = maxBytes ? ('最高 ' + formatSize(maxBytes)) : '分片上传';
        $('uploadLimitBadge').className = 'home-pill home-pill--primary';
      } else {
        pills.push('<span class="home-pill home-pill--warn"><span class="home-dot home-dot--warn" aria-hidden="true"></span>未配置节点</span>');
        $('uploadLimitBadge').textContent = '未配置节点';
        $('uploadLimitBadge').className = 'home-pill home-pill--warn';
        var cfgJump = (auth.authRequired && auth.authenticated)
          ? ' <a href="/admin/system#storage-settings">去配置</a>'
          : '';
        $('nodeTags').innerHTML = '<span class="home-node-empty">暂未检测到已启用的存储节点。' + cfgJump + '</span>';
      }

      var noAvailableNodes = !state.statusFailed && state.statusLoaded && state.enabledNodes.length === 0;
      var quickUploadBlocked = state.quickUploading || noAvailableNodes;
      $('quickUploadBtn').disabled = quickUploadBlocked;
      $('quickUploadBtn').title = noAvailableNodes ? '暂无可用存储节点' : '选择 ≤ 20 MB 文件上传';
      $('quickDropZone').setAttribute('aria-disabled', quickUploadBlocked ? 'true' : 'false');
      $('quickDropZone').tabIndex = quickUploadBlocked ? -1 : 0;

      if (!state.statusFailed && state.webdavServer && state.webdavServer.enabled) {
        var davLabel = state.webdavServer.readOnly ? '只读' : '运行中';
        pills.push('<span class="home-pill"><span class="home-dot home-dot--info" aria-hidden="true"></span>WebDAV</span>');
        $('webdavBadge').textContent = davLabel;
        $('webdavBadge').className = 'home-pill home-pill--primary';
        $('webdavBadge').hidden = false;
      } else {
        $('webdavBadge').hidden = true;
      }

      var isAdmin = auth.authRequired && auth.authenticated;
      var adminNeedsLogin = Boolean(auth.authRequired && !auth.authenticated);
      $('adminBadge').textContent = adminNeedsLogin ? '需登录' : '';
      $('adminBadge').className = adminNeedsLogin ? 'home-pill home-pill--warn' : 'home-pill home-pill--soft';
      $('adminBadge').hidden = !adminNeedsLogin;
      if ($('adminPartitionLinks')) {
        $('adminPartitionLinks').hidden = !isAdmin;
      }
      var adminTile = $('adminTile');
      adminTile.hidden = !isAdmin && !adminNeedsLogin;
      adminTile.setAttribute('href', isAdmin ? '/admin.html' : getLoginHref());
      adminTile.querySelector('span').textContent = isAdmin ? '打开文件管理' : '登录后管理文件';

      $('statusStrip').innerHTML = pills.join('');

      syncAirdropControls(canSend, canRecv);
      renderRecent();
    }

    function syncAirdropControls(canSend, canRecv) {
      /** @type {Partial<typeof state.airdrop>} */
      var ad = state.airdrop || {};
      $('openAirdropSend').disabled = !canSend;
      $('openAirdropRecv').disabled = !canRecv;
      $('openAirdropSend').title = canSend ? '选择文件发送' : (ad.enabled ? '登录后可发送' : '隔空投送未启用');
      $('openAirdropRecv').title = canRecv ? '输入 6 位取件码接收' : (ad.enabled ? '登录后可接收' : '隔空投送未启用');

      $('inlineAirdropCode').disabled = !canRecv;
      $('inlineAirdropGo').disabled = !canRecv;

      var badge = $('airdropBadge');
      if (!ad.enabled) {
        badge.textContent = '未启用';
        badge.className = 'home-pill home-pill--soft';
      } else if (!canSend && canRecv) {
        badge.textContent = '仅支持接收';
        badge.className = 'home-pill home-pill--warn';
      } else {
        badge.textContent = '传完即焚';
        badge.className = 'home-pill home-pill--primary';
      }

      $('airdropSendBtn').disabled = !canSend || Boolean(airdropSend.code) || airdropSend.uploading;
      $('airdropSendHint').textContent = canSend
        ? '选择文件生成取件码，对方接收后自动销毁。'
        : (ad.enabled ? '登录后可发送文件。' : '隔空投送未启用。');
      $('airdropRecvHint').textContent = canRecv
        ? '输入 6 位取件码即可下载文件。'
        : (ad.enabled ? '登录后可接收文件。' : '隔空投送未启用。');
      $('airdropRecvBtn').disabled = !canRecv || Boolean(airdropRecv.code) || airdropRecv.downloading;

      renderAirdropNodes();
    }

    /* ================= 隔空投送弹窗 ================= */
    var airdropSend = { code: '', token: '', files: [], node: '', timer: null, uploading: false, expiresAt: 0 };
    var airdropRecv = { code: '', token: '', timer: null, downloading: false };

    function renderAirdropNodes() {
      var nodes = window.KVaultAirdropWire.nodes(state.airdrop && state.airdrop.nodes);
      var row = $('airdropNodeRow');
      if (nodes.length <= 1) {
        row.hidden = true;
        state.airdropNode = nodes[0] ? nodes[0].key : '';
        return;
      }
      if (!nodes.some(function (n) { return n.key === state.airdropNode; })) state.airdropNode = nodes[0].key;
      row.hidden = false;
      $('airdropNodePills').innerHTML = nodes.map(function (n) {
        var active = n.key === state.airdropNode;
        return '<button type="button" class="home-node-pill' + (active ? ' is-active' : '') + '" data-adnode="' + escapeHtml(n.key) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' + escapeHtml(n.label) + '</button>';
      }).join('');
    }

    $('airdropNodePills').addEventListener('click', function (e) {
      var btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-adnode]'));
      if (!btn) return;
      state.airdropNode = btn.dataset.adnode;
      renderAirdropNodes();
    });

    function switchAirdropTab(mode, focusInput) {
      var nextMode = mode === 'recv' ? 'recv' : 'send';
      /** @type {NodeListOf<HTMLButtonElement>} */ ($('airdropSeg').querySelectorAll('button[role="tab"]')).forEach(function (b) {
        var active = b.dataset.mode === nextMode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.tabIndex = active ? 0 : -1;
      });
      /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.home-airdrop-pane')).forEach(function (p) {
        p.classList.toggle('is-active', p.dataset.pane === nextMode);
      });
      if (nextMode === 'recv' && focusInput !== false) {
        setTimeout(function () { $('airdropCodeInput').focus(); }, 40);
      }
    }

    function openAirdrop(mode, triggerEl) {
      lastAirdropTrigger = triggerEl || document.activeElement;
      var dialog = $('airdropModal');
      switchAirdropTab(mode || 'send', false);
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      if (mode === 'recv') {
        setTimeout(function () { $('airdropCodeInput').focus(); }, 40);
      } else {
        setTimeout(function () { $('airdropTabSend').focus(); }, 40);
      }
    }

    function closeAirdrop() {
      var dialog = $('airdropModal');
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
      if (lastAirdropTrigger && lastAirdropTrigger.isConnected && typeof lastAirdropTrigger.focus === 'function') {
        lastAirdropTrigger.focus();
      }
      lastAirdropTrigger = null;
    }

    $('inlineAirdropCode').addEventListener('input', function () {
      this.value = this.value.replace(/\D/g, '').slice(0, 6);
    });
    function triggerInlineAirdropPickup(triggerEl) {
      if (!canRecvAirdrop()) { toast('当前不可接收', 'error'); return; }
      var code = $('inlineAirdropCode').value.trim();
      if (code.length > 0 && code.length < 6) {
        toast('请输入 6 位数字取件码', 'warn');
        $('inlineAirdropCode').focus();
        return;
      }
      if (code.length === 6) {
        $('airdropCodeInput').value = code;
        $('inlineAirdropCode').value = '';
        openAirdrop('recv', triggerEl);
        setTimeout(function () {
          if (!$('airdropRecvBtn').disabled) $('airdropRecvBtn').click();
        }, 60);
      } else {
        openAirdrop('recv', triggerEl);
      }
    }
    $('inlineAirdropCode').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerInlineAirdropPickup(this);
      }
    });
    $('inlineAirdropGo').addEventListener('click', function () {
      triggerInlineAirdropPickup(this);
    });

    $('airdropSeg').addEventListener('click', function (e) {
      var btn = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('button[data-mode]'));
      if (btn) switchAirdropTab(btn.dataset.mode, true);
    });
    $('airdropSeg').addEventListener('keydown', function (e) {
      var tabs = Array.prototype.slice.call(this.querySelectorAll('button[role="tab"]'));
      var idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      var next = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next !== -1) {
        e.preventDefault();
        switchAirdropTab(tabs[next].dataset.mode, false);
        tabs[next].focus();
      }
    });

    $('openAirdropSend').addEventListener('click', function () { openAirdrop('send', this); });
    $('openAirdropRecv').addEventListener('click', function () { openAirdrop('recv', this); });
    $('gateAirdropBtn').addEventListener('click', function () { openAirdrop('recv', this); });
    $('closeAirdropModal').addEventListener('click', closeAirdrop);
    $('airdropModal').addEventListener('click', function (e) {
      if (e.target === this) closeAirdrop();
    });
    $('airdropModal').addEventListener('cancel', function (e) {
      e.preventDefault();
      closeAirdrop();
    });

    function stopAirdropSend(resetUi) {
      if (airdropSend.timer) { clearInterval(airdropSend.timer); airdropSend.timer = null; }
      airdropSend.code = ''; airdropSend.token = ''; airdropSend.files = []; airdropSend.uploading = false; airdropSend.expiresAt = 0;
      $('airdropSendBtn').disabled = !canSendAirdrop();
      $('airdropSendCancelBtn').hidden = true;
      if (resetUi) {
        $('airdropCodePanel').classList.remove('is-show');
        $('airdropSendInfo').hidden = true;
      }
    }

    function stopAirdropRecv(resetUi) {
      if (airdropRecv.timer) { clearInterval(airdropRecv.timer); airdropRecv.timer = null; }
      airdropRecv.code = ''; airdropRecv.token = ''; airdropRecv.downloading = false;
      $('airdropRecvBtn').disabled = !canRecvAirdrop();
      $('airdropRecvCancelBtn').hidden = true;
      if (resetUi) {
        $('airdropRecvInfo').hidden = true;
      }
    }

    $('airdropSendBtn').addEventListener('click', function () {
      if (!canSendAirdrop()) { toast('当前不可发送', 'error'); return; }
      $('airdropFile').click();
    });

    async function startAirdropSendWithFiles(files) {
      if (!files || !files.length) return;
      if (!canSendAirdrop() || airdropSend.code || airdropSend.uploading) return;
      stopAirdropSend(true);
      $('airdropSendBtn').disabled = true;
      var info = $('airdropSendInfo');
      info.hidden = false;
      info.textContent = '正在创建房间…';
      try {
        var res = await fetch('/api/airdrop/create', window.KVaultAirdropWire.request({ method: 'POST' }));
        var data = await res.json().catch(function () { return {}; });
        if (!window.KVaultAirdropWire.confirmed(res, data)) throw new Error(errorMessage(data, '创建失败 (HTTP ' + res.status + ')'));
        if (data.maxBytes) {
          var over = files.filter(function (f) { return f.size > data.maxBytes; })[0];
          if (over) {
            fetch('/api/airdrop/cancel', window.KVaultAirdropWire.jsonPost({ code: data.code, token: data.senderToken })).catch(function () {});
            throw new Error(over.name + ' 超过上限（' + formatSize(data.maxBytes) + '）');
          }
        }
        airdropSend.code = data.code;
        airdropSend.token = data.senderToken;
        airdropSend.files = files;
        airdropSend.node = state.airdropNode || data.backend || 'r2';
        airdropSend.expiresAt = Number(data.expiresAt) || 0;

        $('airdropCodeDigits').innerHTML = String(data.code).split('').map(function (c) {
          return '<span>' + escapeHtml(c) + '</span>';
        }).join('');
        var shareLink = location.origin + '/?airdrop=' + encodeURIComponent(data.code);
        var qrBox = $('airdropQr');
        if (window.QRCode && window.QRCode.canEncode(shareLink)) {
          window.QRCode.renderTo(qrBox, shareLink, { size: 148, margin: 2 });
          qrBox.hidden = false;
        } else {
          qrBox.hidden = true;
        }
        $('airdropCodePanel').classList.add('is-show');
        $('airdropSendCancelBtn').hidden = false;
        var total = files.reduce(function (a, f) { return a + f.size; }, 0);
        info.textContent = '已选 ' + files.length + ' 个文件（' + formatSize(total) + '），等待对方接收…';
        copyText(data.code).then(function (ok) { if (ok) toast('取件码已复制', 'success'); });
        airdropSend.timer = setInterval(pollAirdropSend, 1500);
      } catch (err) {
        info.textContent = (err && err.message) || '创建失败';
        toast(info.textContent, 'error');
        $('airdropSendBtn').disabled = !canSendAirdrop();
      }
    }

    $('airdropFile').addEventListener('change', function () {
      var files = Array.prototype.slice.call(this.files || []);
      this.value = '';
      startAirdropSendWithFiles(files);
    });

    $('airdropPaneSend').addEventListener('dragover', function (e) {
      if (!hasFiles(e) || !canSendAirdrop() || airdropSend.code || airdropSend.uploading) return;
      e.preventDefault();
      this.classList.add('is-dragover');
    });
    $('airdropPaneSend').addEventListener('dragleave', function (e) {
      if (!this.contains(/** @type {Node|null} */ (e.relatedTarget))) this.classList.remove('is-dragover');
    });
    $('airdropPaneSend').addEventListener('drop', function (e) {
      this.classList.remove('is-dragover');
      if (!hasFiles(e) || !canSendAirdrop() || airdropSend.code || airdropSend.uploading) return;
      e.preventDefault();
      e.stopPropagation();
      startAirdropSendWithFiles(Array.prototype.slice.call(e.dataTransfer.files || []));
    });

    $('airdropCopyCodeBtn').addEventListener('click', function () {
      if (!airdropSend.code) return;
      copyText(airdropSend.code).then(function (ok) {
        toast(ok ? '已复制取件码' : '复制失败', ok ? 'success' : 'error');
      });
    });

    $('airdropCopyLinkBtn').addEventListener('click', function () {
      if (!airdropSend.code) return;
      var url = location.origin + '/?airdrop=' + encodeURIComponent(airdropSend.code);
      copyText(url).then(function (ok) {
        toast(ok ? '已复制链接' : '复制失败', ok ? 'success' : 'error');
      });
    });

    async function pollAirdropSend() {
      var code = airdropSend.code, token = airdropSend.token;
      if (!code || !token) return;
      try {
        var res = await fetch(window.KVaultAirdropWire.status(code, token), window.KVaultAirdropWire.request());
        var data = await res.json().catch(function () { return {}; });
        if (airdropSend.code !== code || airdropSend.token !== token) return;
        if (!res.ok || !data.session) {
          $('airdropSendInfo').textContent = errorMessage(data, '房间已过期');
          stopAirdropSend(false);
          return;
        }
        var s = data.session;
        if (s.expiresAt) airdropSend.expiresAt = Number(s.expiresAt) || airdropSend.expiresAt;
        if (s.status === 'linked' && !airdropSend.uploading) {
          airdropSend.uploading = true;
          uploadAirdropFiles();
        } else if (s.status === 'uploaded') {
          $('airdropSendInfo').textContent = '等待对方下载（' + (s.downloadedCount || 0) + '/' + (s.fileCount || airdropSend.files.length) + '）…';
        } else if (s.status === 'done') {
          $('airdropSendInfo').textContent = '对方已接收，临时文件已销毁。';
          toast('投送完成', 'success');
          stopAirdropSend(false);
        } else if (s.status === 'cancelled' || s.status === 'expired' || s.status === 'failed') {
          $('airdropSendInfo').textContent = s.error || (s.status === 'cancelled' ? '已取消' : '已结束');
          stopAirdropSend(false);
        }
      } catch (e) { /* ignore transient poll failure */ }
    }

    async function uploadAirdropFiles() {
      var files = airdropSend.files.slice();
      var code = airdropSend.code, token = airdropSend.token, node = airdropSend.node;
      var info = $('airdropSendInfo');
      try {
        for (var i = 0; i < files.length; i++) {
          if (airdropSend.code !== code || airdropSend.token !== token) return;
          var f = files[i];
          var isFinal = i === files.length - 1;
          setFileStatusText(info, '正在发送 (' + (i + 1) + '/' + files.length + ')：' + f.name + '…', f);
          var fd = new FormData();
          fd.append('file', f, f.name);
          var url = window.KVaultAirdropWire.upload(code, token, node, isFinal);
          var sent = await window.KVaultAirdropWire.sendPendingFile(async function () {
            var result = await KVaultUploadEngine.fetchJson(url, {
              request: window.KVaultAirdropWire.request({ method: 'POST', body: fd }),
              parse: function (res) { return res.json().catch(function () { return {}; }); }
            });
            return { status: result.response.status, ok: result.response.ok, data: result.data, retryAfter: result.response.headers.get('Retry-After') };
          }, {
            telegram: node === 'telegram', active: () => airdropSend.code === code && airdropSend.token === token,
            expiresAt: () => airdropSend.expiresAt,
            onWaiting: seconds => setFileStatusText(info, seconds ? 'Telegram 频道冷却，等待 ' + seconds + ' 秒后继续当前文件：' + f.name
              : '正在发送 (' + (i + 1) + '/' + files.length + ')：' + f.name + '…', f),
          });
          if (!sent || airdropSend.code !== code || airdropSend.token !== token) return;
          if (!window.KVaultAirdropWire.confirmed(sent, sent.data)) {
            throw new Error(errorMessage(sent.data, '发送失败 (HTTP ' + sent.status + ')'));
          }
        }
        info.textContent = '已上传，等待对方接收…';
      } catch (err) {
        if (airdropSend.code !== code || airdropSend.token !== token) return;
        info.textContent = (err && err.message) || '发送失败';
        toast(info.textContent, 'error');
        stopAirdropSend(false);
      }
    }

    $('airdropSendCancelBtn').addEventListener('click', function () {
      var code = airdropSend.code, token = airdropSend.token;
      stopAirdropSend(true);
      if (code && token) {
        fetch('/api/airdrop/cancel', window.KVaultAirdropWire.jsonPost({ code: code, token: token })).catch(function () {});
      }
      toast('已取消', 'info');
    });

    $('airdropCodeInput').addEventListener('input', function () {
      this.value = this.value.replace(/\D/g, '').slice(0, 6);
    });
    $('airdropCodeInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('airdropRecvBtn').click();
    });

    $('airdropRecvBtn').addEventListener('click', async function () {
      if (!canRecvAirdrop()) { toast('当前不可接收', 'error'); return; }
      var code = $('airdropCodeInput').value.trim();
      if (code.length !== 6) { toast('请输入 6 位数字取件码', 'error'); return; }
      stopAirdropRecv(true);
      $('airdropRecvBtn').disabled = true;
      var info = $('airdropRecvInfo');
      info.hidden = false;
      info.textContent = '正在连接…';
      try {
        var res = await fetch('/api/airdrop/join', window.KVaultAirdropWire.jsonPost({ code: code }));
        var data = await res.json().catch(function () { return {}; });
        if (!window.KVaultAirdropWire.confirmed(res, data)) throw new Error(errorMessage(data, '连接失败 (HTTP ' + res.status + ')'));
        airdropRecv.code = data.code;
        airdropRecv.token = data.receiverToken;
        $('airdropRecvCancelBtn').hidden = false;
        info.textContent = '已连接，等待发送…';
        airdropRecv.timer = setInterval(pollAirdropRecv, 1500);
        pollAirdropRecv();
      } catch (err) {
        info.textContent = (err && err.message) || '连接失败';
        toast(info.textContent, 'error');
        $('airdropRecvBtn').disabled = !canRecvAirdrop();
      }
    });

    async function pollAirdropRecv() {
      var code = airdropRecv.code, token = airdropRecv.token;
      if (!code || !token) return;
      try {
        var res = await fetch(window.KVaultAirdropWire.status(code, token), window.KVaultAirdropWire.request());
        var data = await res.json().catch(function () { return {}; });
        if (airdropRecv.code !== code || airdropRecv.token !== token) return;
        if (!res.ok || !data.session) {
          $('airdropRecvInfo').textContent = errorMessage(data, '房间已过期');
          stopAirdropRecv(false);
          return;
        }
        var s = data.session;
        if (s.status === 'uploading') {
          $('airdropRecvInfo').textContent = '对方正在上传…';
        } else if (s.status === 'uploaded' && !airdropRecv.downloading) {
          airdropRecv.downloading = true;
          if (airdropRecv.timer) { clearInterval(airdropRecv.timer); airdropRecv.timer = null; }
          downloadAirdropFiles(s.files || []);
        } else if (s.status === 'done') {
          $('airdropRecvInfo').textContent = '接收完成。';
          stopAirdropRecv(false);
        } else if (s.status === 'cancelled' || s.status === 'expired' || s.status === 'failed') {
          $('airdropRecvInfo').textContent = s.error || (s.status === 'cancelled' ? '对方已取消' : '房间已结束');
          stopAirdropRecv(false);
        }
      } catch (e) { /* ignore transient poll failure */ }
    }

    async function downloadAirdropFiles(files) {
      var code = airdropRecv.code, token = airdropRecv.token;
      var info = $('airdropRecvInfo');
      function active() { return airdropRecv.code === code && airdropRecv.token === token; }
      try {
        for (var i = 0; i < files.length; i++) {
          if (!active()) return;
          var f = files[i];
          var idx = typeof f.idx === 'number' ? f.idx : i;
          setFileStatusText(info, '正在下载 (' + (i + 1) + '/' + files.length + ')：' + f.name + '…', f);
          var dlUrl = window.KVaultAirdropWire.download(code, token, idx);
          var receipt = '';
          var roomGuide = new URL(window.location.pathname, window.location.origin);
          roomGuide.searchParams.set('airdrop', code);
          var handoff = await window.KVault.scheduleDownload({
            guideUrl: roomGuide.href, quiet: true,
            fileName: f.name || ('airdrop-' + idx),
            loadBlob: async function () {
              var res = await fetch(dlUrl, window.KVaultAirdropWire.request());
              if (!res.ok) {
                var errData = await res.json().catch(function () { return {}; });
                throw new Error(errorMessage(errData, '下载失败 (HTTP ' + res.status + ')'));
              }
              receipt = window.KVaultAirdropWire.requireReceipt(res);
              var blob = await res.blob();
              return active() ? { blob: blob } : null;
            },
          });
          if (!active()) return;
          if (handoff.kind === 'guided') {
            info.textContent = '请在系统浏览器中继续接收。';
            stopAirdropRecv(false);
            return;
          }
          if (handoff.kind !== 'handed-off' || handoff.method !== 'blob') {
            throw ('error' in handoff && handoff.error) || new Error('浏览器未能保存文件，请检查下载权限。');
          }
          if (!await window.KVaultAirdropWire.acknowledge(dlUrl, receipt, active)) return;
        }
        if (!active()) return;
        if (!await window.KVaultAirdropWire.complete('/api/airdrop/complete', code, token, active)) return;
        if (!active()) return;
        info.textContent = '已接收 ' + files.length + ' 个文件。';
        toast('已接收 ' + files.length + ' 个文件', 'success');
        $('airdropCodeInput').value = '';
        stopAirdropRecv(false);
      } catch (err) {
        if (!active()) return;
        info.textContent = (err && err.message) || '下载失败';
        toast(info.textContent, 'error');
        stopAirdropRecv(false);
      }
    }

    $('airdropRecvCancelBtn').addEventListener('click', function () {
      var code = airdropRecv.code, token = airdropRecv.token;
      stopAirdropRecv(true);
      if (code && token) {
        fetch('/api/airdrop/cancel', window.KVaultAirdropWire.jsonPost({ code: code, token: token })).catch(function () {});
      }
      toast('已取消', 'info');
    });

    /* ================= 快速上传（点击、拖拽、粘贴） ================= */
    var dragDepth = 0;

    function hasFiles(e) {
      return Boolean(e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1);
    }

    function canQuickDrop() {
      var noNodes = !state.statusFailed && state.statusLoaded && state.enabledNodes.length === 0;
      return isActive() && state.phase === 'ready' && !isPrivateLocked() && !$('airdropModal').open && !state.quickUploading && !noNodes;
    }

    function normalizePastedFile(file) {
      if (!file) return null;
      var rawName = file.name || '';
      if (!rawName || /^image\.(png|jpe?g|webp|gif)$/i.test(rawName)) {
        var ext = (rawName.split('.').pop() || (file.type && file.type.split('/')[1]) || 'png').replace(/[^a-zA-Z0-9]/g, '');
        var now = new Date();
        var stamp = String(now.getHours()).padStart(2, '0') +
                    String(now.getMinutes()).padStart(2, '0') +
                    String(now.getSeconds()).padStart(2, '0');
        var named = 'clip-' + stamp + '.' + (ext || 'png');
        try {
          return new File([file], named, { type: file.type || 'image/png', lastModified: Date.now() });
        } catch (e) {
          return file;
        }
      }
      return file;
    }

    function handleQuickFiles(files) {
      if (!files.length) return;
      if (files.length > 1 || files[0].size > QUICK_UPLOAD_MAX) {
        toast('正在进入上传台…', 'info');
        setTimeout(function () { if (isActive()) goUploads(); }, 550);
        return;
      }
      quickUpload(files[0]);
    }

    $('quickUploadBtn').addEventListener('click', function () {
      if (!canQuickDrop()) return;
      $('quickUploadInput').click();
    });

    $('quickDropZone').addEventListener('click', function () {
      if (!canQuickDrop()) return;
      $('quickUploadInput').click();
    });

    $('quickDropZone').addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && canQuickDrop()) {
        e.preventDefault();
        $('quickUploadInput').click();
      }
    });

    $('quickUploadInput').addEventListener('change', function () {
      var files = Array.prototype.slice.call(this.files || []);
      this.value = '';
      handleQuickFiles(files);
    });

    $('quickUploadCopyBtn').addEventListener('click', function () {
      if (!state.lastUploadedUrl) return;
      copyText(state.lastUploadedUrl).then(function (ok) {
        toast(ok ? '已复制' : '复制失败', ok ? 'success' : 'error');
      });
    });

    window.addEventListener('paste', function (e) {
      if (!canQuickDrop()) return;
      var active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || /** @type {HTMLElement} */ (active).isContentEditable)) {
        return;
      }
      var cd = e.clipboardData;
      if (!cd) return;
      var files = [];
      if (cd.files && cd.files.length) {
        files = Array.prototype.slice.call(cd.files);
      } else if (cd.items && cd.items.length) {
        for (var i = 0; i < cd.items.length; i++) {
          if (cd.items[i].kind === 'file') {
            var f = cd.items[i].getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (!files.length) return;
      e.preventDefault();
      files[0] = normalizePastedFile(files[0]) || files[0];
      handleQuickFiles(files);
    });

    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e) || !canQuickDrop()) return;
      e.preventDefault();
      dragDepth++;
      $('dragMask').classList.add('is-show');
      $('quickDropZone').classList.add('is-dragover');
    });
    window.addEventListener('dragover', function (e) {
      if (hasFiles(e) && canQuickDrop()) e.preventDefault();
    });
    window.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      if (--dragDepth <= 0) {
        dragDepth = 0;
        $('dragMask').classList.remove('is-show');
        $('quickDropZone').classList.remove('is-dragover');
      }
    });
    window.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('dragMask').classList.remove('is-show');
      $('quickDropZone').classList.remove('is-dragover');
      if (!canQuickDrop()) return;
      handleQuickFiles(Array.prototype.slice.call(e.dataTransfer.files || []));
    });

    async function quickUpload(file) {
      var transfer = window.KVaultTransferCenter?.begin({kind: 'upload', status: 'running', name: file.name, total: file.size});
      state.quickUploading = true;
      state.lastUploadedUrl = '';
      $('quickUploadBtn').disabled = true;
      $('quickDropZone').setAttribute('aria-disabled', 'true');

      var box = $('quickUploadStatus');
      var iconEl = $('quickUploadStatusIcon');
      var titleEl = $('quickUploadStatusTitle');
      var detailEl = $('quickUploadStatusDetail');
      var progEl = $('quickUploadProgress');
      var actionsEl = $('quickUploadActions');

      box.hidden = false;
      actionsEl.hidden = true;
      iconEl.innerHTML = '<div class="spinner spinner--sm" aria-hidden="true"></div>';
      $('quickUploadFormatIcon').className = KVault.fileIconClass(file.name, file.type);
      titleEl.textContent = '正在上传：' + file.name;
      detailEl.textContent = formatSize(file.size) + ' · ' + (NODE_LABELS[state.defaultUploadNode] || state.defaultUploadNode);
      detailEl.className = 'kv-transfer-card__detail';
      progEl.removeAttribute('value');
      progEl.removeAttribute('max');
      progEl.className = 'kv-transfer-progress';
      progEl.hidden = false;

      var fd = new FormData();
      fd.append('file', file, file.name);
      fd.append('storageMode', state.defaultUploadNode);
      try {
        var sent = await KVaultUploadEngine.fetchJson('/upload', {
          request: { method: 'POST', credentials: 'same-origin', body: fd },
          parse: function (res) { return res.json().catch(function () { return null; }); }
        });
        var res = sent.response, data = sent.data;
        var src = Array.isArray(data) ? data[0] && data[0].src : data && (data.src || data.url);
        if (!res.ok || !src) {
          throw new Error(errorMessage(data, res.status === 401 ? '请先登录后再上传' : 'HTTP ' + res.status));
        }
        transfer?.finish({status: 'done', bytes: file.size, total: file.size, progress: 100});
        var entry = { name: file.name, src: src, type: file.type, size: file.size, node: state.defaultUploadNode, ts: Date.now() };
        state.lastUploadedUrl = formatLinkOutput(entry, state.linkFormat);
        pushRecent(entry);
        iconEl.innerHTML = '<i class="fas fa-circle-check" aria-hidden="true"></i>';
        titleEl.textContent = '已上传：' + file.name;
        detailEl.textContent = '已保存到下方最近直链。';
        detailEl.className = 'kv-transfer-card__detail kv-transfer-card__status--success';
        progEl.max = 100;
        progEl.value = 100;
        progEl.className = 'kv-transfer-progress is-done';
        actionsEl.hidden = false;
        copyText(state.lastUploadedUrl).then(function (ok) {
          toast(ok ? '已上传，链接已复制' : '上传成功', 'success');
        });
      } catch (err) {
        var msg = (err && err.message) || '未知错误';
        iconEl.innerHTML = '<i class="fas fa-triangle-exclamation" aria-hidden="true"></i>';
        var code = data && (data.code || (data.error && data.error.code) || (data[0] && data[0].code));
        var unknown = !res || (res.ok && !src) || res.status === 408 || res.status >= 500 ||
          KVaultUploadEngine.isUnknownResult({code: code});
        transfer?.finish({status: unknown ? 'unknown' : 'failed'});
        titleEl.textContent = (unknown ? '上传结果待确认：' : '上传失败：') + file.name;
        detailEl.textContent = unknown ? '尚未收到确认回执，请先查看文件列表，勿直接重传。' : msg;
        detailEl.className = 'kv-transfer-card__detail kv-transfer-card__detail--error';
        progEl.max = 100;
        progEl.value = 100;
        progEl.className = 'kv-transfer-progress is-err';
        toast(unknown ? detailEl.textContent : '上传失败：' + msg, unknown ? 'warn' : 'error');
      } finally {
        state.quickUploading = false;
        renderWorkspace();
      }
    }

    /* ================= 初始化与状态加载 ================= */
    async function loadWorkspaceStatus(initialAuth, initialStatus) {
      var seq = ++loadSeq;
      if (state.phase !== 'ready') {
        state.phase = 'loading';
        renderWorkspace();
      }
      var retryBtn = $('retryInitBtn');
      var statusRetryBtn = $('retryStatusBtn');
      var refreshBtn = $('refreshTelemetryBtn');
      if (retryBtn) retryBtn.disabled = true;
      if (statusRetryBtn) statusRetryBtn.disabled = true;
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.classList.add('is-spinning');
      }

      function fetchState(path) {
        return fetch(path, { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) {
            return r.json().catch(function () { return null; }).then(function (data) {
              return { ok: r.ok, status: r.status, data: data };
            });
          })
          .catch(function () { return { ok: false, status: 0, data: null }; });
      }

      var authRes = initialAuth
        ? {ok: true, status: 200, data: initialAuth}
        : await fetchState('/api/auth/check?upload=1');
      var authData = authRes.data;
      var authValid = authRes.ok && typeof authData?.authenticated === 'boolean' &&
        typeof authData?.authRequired === 'boolean' && (authData.authRequired || authData.authenticated);
      var upload = authData?.uploadBootstrap;
      var guestUpload = upload?.version === 1 && upload.status === 200
        ? upload.storage?.guestUpload : null;
      var admitted = session.mode !== 'guest-airdrop' && authValid &&
        (authData.authenticated || guestUpload?.enabled === true);
      var statusRes = admitted ? await (initialStatus || fetchState('/api/status')) : {ok: false, status: 0, data: null};
      if (seq !== loadSeq) return;
      if (retryBtn) retryBtn.disabled = false;
      if (statusRetryBtn) statusRetryBtn.disabled = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.classList.remove('is-spinning');
      }

      if (!authValid) {
        state.phase = 'auth-error';
        $('workspaceErrorText').textContent = authRes.status
          ? errorMessage(authRes.data, '认证服务异常（HTTP ' + authRes.status + '），请稍后重试。')
          : '无法连接认证服务，请稍后重试。';
        renderWorkspace();
        return;
      }

      state.auth = {
        authenticated: session.mode !== 'guest-airdrop' && Boolean(authData.authenticated),
        authRequired: session.mode === 'guest-airdrop' || Boolean(authData.authRequired)
      };
      state.guestUpload = session.mode === 'guest-airdrop' ? null
        : guestUpload || (authData.authenticated ? authData.guestUpload : null) || null;
      state.airdrop = authData.airdrop || { enabled: false, guestAllowed: false, guestReceiveAllowed: true, nodes: [] };
      if (session.mode === 'guest-airdrop' && !authData.authRequired) {
        state.airdrop = Object.assign({}, state.airdrop, {guestReceiveAllowed: true});
      }

      var statusData = statusRes.ok && statusRes.data && typeof statusRes.data === 'object' ? statusRes.data : null;
      if (statusData && statusData.guestUpload) {
        state.guestUpload = statusData.guestUpload;
      }

      var locked = isPrivateLocked();
      if (!locked && statusData) {
        state.statusLoaded = true;
        state.statusFailed = false;
        state.limits = statusData.uploadLimits || {};
        state.webdavServer = statusData.webdavServer || null;
        var keys = ['r2', 'telegram', 's3', 'webdav', 'github', 'huggingface', 'discord'];
        state.enabledNodes = keys.filter(function (k) {
          var v = statusData[k];
          return v && typeof v === 'object' && (v.connected || v.configured || v.enabled) && v.enabled !== false;
        });
        var saved = read(LS.storage, '');
        if (saved && state.enabledNodes.indexOf(saved) !== -1) state.defaultUploadNode = saved;
        else if (state.enabledNodes.length) state.defaultUploadNode = state.enabledNodes[0];
      } else if (!locked) {
        state.statusLoaded = false;
        state.statusFailed = true;
        state.limits = {};
        state.webdavServer = null;
        state.enabledNodes = [];
        $('statusAlertText').textContent = statusRes.status
          ? '存储状态读取失败（HTTP ' + statusRes.status + '），仍可直接进入各页面。'
          : '存储状态读取失败，请检查网络后重试。';
      } else {
        state.statusLoaded = false;
        state.statusFailed = false;
        state.limits = {};
        state.webdavServer = null;
        state.enabledNodes = [];
      }

      state.phase = 'ready';
      renderWorkspace();

      maybeOpenAirdrop();
    }

    function maybeOpenAirdrop() {
      if (state.phase !== 'ready' || !isActive() || !canRecvAirdrop() || airdropHandledFromUrl) return;
      var query = new URLSearchParams(location.search);
      var code = (query.get('airdrop') || '').replace(/\D/g, '').slice(0, 6);
      if (code.length === 6 || query.get('receive') === '1') {
        airdropHandledFromUrl = true;
        $('airdropCodeInput').value = code;
        openAirdrop('recv');
      }
    }

    $('retryInitBtn').addEventListener('click', function () { loadWorkspaceStatus(); });
    $('retryStatusBtn').addEventListener('click', function () { loadWorkspaceStatus(); });
    $('refreshTelemetryBtn').addEventListener('click', function () { loadWorkspaceStatus(); });

    loadWorkspaceStatus(session.auth, firstStatus);
    return {
      onRoute: function () { syncLoginLinks(); maybeOpenAirdrop(); },
      deactivate: function () {
        closeAirdrop();
        dragDepth = 0;
        $('dragMask').classList.remove('is-show');
        $('quickDropZone').classList.remove('is-dragover');
      }
    };
  };
