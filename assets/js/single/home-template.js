// @ts-check
// Authored, inert markup. Data and event handlers belong to the view, never the document shell.
export default `<div id="home-view">
<!-- 统一顶栏 -->
  <div class="kv-header-wrap kv-header-wrap--static wb-header-wrap">
    <header class="kv-header" data-kv-header>
      <a class="kv-brand" href="/">
        <span class="kv-brand__mark"><img src="/assets/img/logo-64.png" alt="" width="24" height="24"></span>
        <span class="kv-brand__name" data-brand-name>K-Vault-NEXT</span>

      </a>
      <div class="kv-actions">
        <a class="kv-pill-btn kv-pill-btn--primary" id="loginNavBtn" href="/login.html?redirect=%2F" hidden>登录</a>
        <a class="kv-pill-btn home-transfers" href="/admin/transfers" data-auth-only hidden><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7.5 19V5m-4 4 4-4 4 4m5-4v14m-4-4 4 4 4-4"/></svg>传输</a>
        <button class="kv-theme" type="button" data-theme-toggle aria-label="切换主题">
          <svg class="kv-theme__ico kv-theme__ico--moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
          </svg>
          <svg class="kv-theme__ico kv-theme__ico--sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l1.41 1.41" />
          </svg>
        </button>
      </div>
    </header>
  </div>

  <main class="home-main" aria-label="云盘工作台">
    <!-- 首次读取状态 -->
    <section class="home-state-card" id="workspaceLoading" data-smoothed-surface role="status" aria-live="polite">
      <div class="spinner spinner--sm" aria-hidden="true"></div>
      <span>正在加载…</span>
    </section>

    <!-- 认证接口异常态（fail-closed） -->
    <section class="home-state-card home-state-card--stack" id="workspaceError" data-smoothed-surface role="alert" hidden>
      <div class="home-state-card__title">
        <i class="fas fa-circle-exclamation" aria-hidden="true"></i>
        <span>无法连接服务</span>
      </div>
      <p id="workspaceErrorText">认证服务暂不可用，请稍后重试。</p>
      <div class="home-state-card__actions">
        <button type="button" class="btn btn--primary" id="retryInitBtn"><i class="fas fa-rotate-right" aria-hidden="true"></i>重试</button>
        <a class="btn home-btn" id="errorLoginBtn" href="/login.html?redirect=%2F">登录</a>
        <a class="btn btn--ghost" href="/show.html">公开展示</a>
        <a class="btn btn--ghost" href="/vault.html">密码库</a>
      </div>
    </section>

    <!-- 私有空间门禁 -->
    <section class="home-gate" id="privateGate" aria-labelledby="privateGateHeading" hidden>
      <div class="home-group home-gate__card" data-smoothed-surface>
        <div class="home-gate__head">
          <div class="home-gate__icon" aria-hidden="true"><i class="fas fa-shield-halved"></i></div>
          <div class="home-gate__heading">
            <h1 id="privateGateHeading">需要登录</h1>
            <p id="privateGateDesc">请登录后使用工作台。</p>
          </div>
        </div>
        <div class="home-gate__actions">
          <a class="btn btn--primary btn--lg btn--block" id="gateLoginBtn" href="/login.html?redirect=%2F">登录</a>
          <button type="button" class="btn home-btn btn--lg btn--block" id="gateAirdropBtn" hidden>取件码接收文件</button>
        </div>
      </div>

      <div class="home-gate__public-grid">
        <article class="home-module-card" data-smoothed-surface>
          <div class="home-module-card__head">
            <div class="home-module-card__lead">
              <span class="home-module-card__icon" aria-hidden="true">
                <svg class="lucide-ico" viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="16" rx="2.5"/><circle cx="9.5" cy="8.5" r="1.5"/><path d="m4 15.5 4.5-4.5 3.5 3.5 3-3 5 4.5"/></svg>
              </span>
              <a class="home-module-card__link" href="/show.html">
                <span>Show 公开展示</span>
                <svg class="lucide-ico home-module-card__arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>
              </a>
            </div>
          </div>
          <p class="home-module-card__desc">公开图片与作品</p>
        </article>
        <article class="home-module-card" data-smoothed-surface>
          <div class="home-module-card__head">
            <div class="home-module-card__lead">
              <span class="home-module-card__icon" aria-hidden="true">
                <svg class="lucide-ico" viewBox="0 0 24 24"><path d="m15.5 7.5 2 2M21 7a5 5 0 0 1-6.8 4.7L7 19H3v-4l7.3-7.2A5 5 0 1 1 21 7Z"/></svg>
              </span>
              <a class="home-module-card__link" href="/vault.html">
                <span>密码库</span>
                <svg class="lucide-ico home-module-card__arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>
              </a>
            </div>
          </div>
          <p class="home-module-card__desc">本地加密保存密码</p>
        </article>
      </div>
    </section>

    <!-- 已授权主工作台 -->
    <div class="home-workspace" id="workspaceMain" hidden>
      <!-- /api/status 失败时的非阻塞重试条 -->
      <div class="home-alert" id="statusAlert" role="alert" hidden>
        <div class="home-alert__text">
          <i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
          <span id="statusAlertText">存储状态读取失败，仍可直接进入各页面。</span>
        </div>
        <button type="button" class="btn home-btn btn--sm" id="retryStatusBtn"><i class="fas fa-rotate-right" aria-hidden="true"></i>重试</button>
      </div>

      <section class="home-hero" data-smoothed-surface aria-labelledby="workbenchHeading">
        <div class="home-hero-head">
          <div>
            <p class="home-eyebrow" id="workspaceEyebrow">个人存储空间</p>
            <h1 id="workbenchHeading">我的云盘</h1>
          </div>
          <div class="home-upload-actions">
            <a class="home-upload-console" href="/upload" aria-label="打开上传台：批量、大文件与 URL 转存">上传台</a>
            <button type="button" class="btn btn--primary home-upload" id="quickUploadBtn"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>上传</button>
          </div>
          <input type="file" id="quickUploadInput" hidden>
        </div>
        <form class="home-search" id="homeSearch" data-smoothed-surface action="/admin/files" method="get" role="search" aria-label="搜索全盘文件" data-transfer-guard data-auth-only hidden>
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
          <input type="search" name="q" placeholder="搜索全盘文件" aria-label="搜索全盘文件" inputmode="search" enterkeyhint="search" maxlength="200" required autocomplete="off">
          <input type="hidden" name="scope" value="all">
          <button type="submit">搜索</button>
        </form>
        <p class="home-desktop-hint" data-auth-only hidden>也可以直接拖入文件或粘贴截图，快速生成直链。</p>
        <p class="home-guest-tip" id="guestUploadTip" hidden>选择一个小文件生成直链，也可以拖入文件或粘贴截图。</p>
          <div class="kv-transfer-card" id="quickUploadStatus" role="status" hidden>
            <span class="kv-transfer-card__icon" id="quickUploadStatusIcon" aria-hidden="true"><i class="fas fa-bolt"></i></span>
            <div class="kv-transfer-card__body">
              <p class="kv-transfer-card__name"><i id="quickUploadFormatIcon" aria-hidden="true"></i> <span id="quickUploadStatusTitle"></span></p>
              <p class="kv-transfer-card__detail" id="quickUploadStatusDetail"></p>
              <progress class="kv-transfer-progress" id="quickUploadProgress" hidden></progress>
            </div>
            <div class="kv-transfer-card__actions" id="quickUploadActions" hidden>
              <button type="button" class="btn home-btn btn--sm" id="quickUploadCopyBtn"><i class="fas fa-copy" aria-hidden="true"></i>复制</button>
            </div>
          </div>
      </section>

      <div class="home-shortcuts">
        <nav class="home-shortcut-row" id="adminPartitionLinks" aria-label="文件分类" data-auth-only hidden>
          <a class="home-shortcut" href="/admin/files?type=image&amp;scope=all"><span class="home-shortcut-icon home-tone--image" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3.5" y="3.5" width="17" height="17" rx="2"/><circle cx="9" cy="8.5" r="1.25"/><path d="m4 16 4.5-4.5 3.5 3.5 3-3 5 5"/></svg></span><span>图片</span></a>
          <a class="home-shortcut" href="/admin/files?type=video&amp;scope=all"><span class="home-shortcut-icon home-tone--video" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="5.5" width="12.5" height="13" rx="2"/><path d="m15.5 10 5-3v10l-5-3"/></svg></span><span>视频</span></a>
          <a class="home-shortcut" href="/admin/files?type=audio&amp;scope=all"><span class="home-shortcut-icon home-tone--audio" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 17.5V5.5l11-2v12M9 8.5l11-2"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="17" cy="16" rx="3" ry="2.5"/></svg></span><span>音频</span></a>
          <a class="home-shortcut" href="/admin/files?type=document&amp;scope=all"><span class="home-shortcut-icon home-tone--document" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 2.5H6a1.5 1.5 0 0 0-1.5 1.5v16A1.5 1.5 0 0 0 6 21.5h12a1.5 1.5 0 0 0 1.5-1.5V8Zm0 0V8h5.5M8 12h8m-8 4h6"/></svg></span><span>其他文件</span></a>
        </nav>
        <nav class="home-shortcut-row" aria-label="常用工具">
          <div id="airdropTile" hidden>
            <button class="home-shortcut" type="button" id="openAirdropSend" aria-haspopup="dialog"><span class="home-shortcut-icon home-tone--send" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m21.5 2.5-6.8 19-3.6-8.6-8.6-3.6Zm-10.4 10.4L21.5 2.5"/></svg></span><span>隔空投送</span></button>
            <button class="home-shortcut" type="button" id="openAirdropRecv" aria-haspopup="dialog" hidden><span class="home-shortcut-icon home-tone--recv" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5l2-10ZM2 14h6l2 3h4l2-3h6"/></svg></span><span>取件码接收</span></button>
          </div>
          <a class="home-shortcut" href="/upload" id="uploadShortcut" hidden><span class="home-shortcut-icon home-tone--cloud" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 17H6a4.5 4.5 0 1 1 .6-9 6 6 0 0 1 11.7 1.6A3.8 3.8 0 0 1 18 17h-2m-4 4V11m-3.5 3.5L12 11l3.5 3.5"/></svg></span><span>上传台</span></a>
          <a class="home-shortcut" href="/admin/shares" data-auth-only hidden><span class="home-shortcut-icon home-tone--shares" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m10 14 4-4m-4.5-.5 2-2 2.3-2.3a4.3 4.3 0 0 1 6 6l-2.5 2.5a4.4 4.4 0 0 1-6.2 0m3.4.8-2.1 2.1-2.3 2.3a4.3 4.3 0 0 1-6-6l2.5-2.5a4.4 4.4 0 0 1 6.2 0"/></svg></span><span>分享与收件</span></a>
          <a class="home-shortcut" href="/show.html" id="guestShowShortcut" hidden><span class="home-shortcut-icon home-tone--show" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="5" y="3" width="16" height="15" rx="2"/><circle cx="10" cy="8" r="1.3"/><path d="m5 14 4-4 3.5 3.5 2.5-2.5 5.5 5M2 7v13a1 1 0 0 0 1 1h14"/></svg></span><span>公开展示</span></a>
          <a class="home-shortcut" href="/vault.html"><span class="home-shortcut-icon home-tone--vault" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4.5" y="10" width="15" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/></svg></span><span>密码库</span></a>
          <a class="home-shortcut" href="/webdav.html"><span class="home-shortcut-icon home-tone--connect" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8.5 3v4m7-4v4M6 7h12v3.5a6 6 0 0 1-12 0Zm6 9.5v5"/></svg></span><span>外部接入</span></a>
        </nav>
      </div>

      <section class="home-section" id="recentSection" aria-labelledby="recentSectionTitle">
        <div class="home-section-head">
          <div>
            <h2 class="home-section-title" id="recentSectionTitle">最近直链</h2>
            <p class="home-section-desc">仅此浏览器的快速上传记录</p>
          </div>
          <a class="home-view-all" id="adminTile" href="/admin/files" title="查看云盘全部文件" data-auth-only hidden>全部文件<svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 5 7 7-7 7"/></svg></a>
        </div>
        <div class="home-group" data-smoothed-surface>
          <div class="home-recent-list" id="recentList" hidden></div>
          <div class="home-recent-empty" id="recentEmpty"><span class="home-shortcut-icon home-tone--clock" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/></svg></span>
            <span><strong>还没有直链</strong><small>快速上传后，就能在这里复制链接。</small></span>
          </div>
        </div>
        <div class="home-section-ops" id="recentTools" hidden>
          <div class="kv-segment" id="recentFormatSeg" role="group" aria-label="复制格式" hidden>
            <button type="button" class="kv-segment__item" data-link-fmt="url" aria-pressed="true">URL</button>
            <button type="button" class="kv-segment__item" data-link-fmt="md" aria-pressed="false">Markdown</button>
            <button type="button" class="kv-segment__item" data-link-fmt="html" aria-pressed="false">HTML</button>
          </div>
          <button type="button" class="home-text-btn" id="clearRecentBtn" hidden>清空记录</button>
        </div>
      </section>

      <details class="home-details">
        <summary><span class="home-shortcut-icon home-tone--tools" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg></span><span><strong>工作台工具</strong><small>上传、公开展示与接入地址</small></span><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg></summary>
        <div class="home-detail-content">
          <div class="home-tool-links">
            <a class="home-tool-link" href="/upload" id="openUploadBtn"><span class="home-shortcut-icon home-tone--cloud" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 17H6a4.5 4.5 0 1 1 .6-9 6 6 0 0 1 11.7 1.6A3.8 3.8 0 0 1 18 17h-2m-4 4V11m-3.5 3.5L12 11l3.5 3.5"/></svg></span><span><strong>上传台</strong><small>批量、大文件与 URL 转存</small></span><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 5 7 7-7 7"/></svg></a>
            <a class="home-tool-link" href="/show.html"><span class="home-shortcut-icon home-tone--show" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="5" y="3" width="16" height="15" rx="2"/><circle cx="10" cy="8" r="1.3"/><path d="m5 14 4-4 3.5 3.5 2.5-2.5 5.5 5M2 7v13a1 1 0 0 0 1 1h14"/></svg></span><span><strong>Show 公开展示</strong><small>浏览公开图片与作品</small></span><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 5 7 7-7 7"/></svg></a>
            <a class="home-tool-link" href="/admin/shares?tab=collect" data-auth-only hidden><span class="home-shortcut-icon home-tone--recv" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5l2-10ZM2 14h6l2 3h4l2-3h6"/></svg></span><span><strong>收文件</strong><small>管理收件链接与提交记录</small></span><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 5 7 7-7 7"/></svg></a>
          </div>
          <div class="home-tool-group">
            <div class="home-group-heading"><h3>快速上传</h3><span class="home-pill" id="uploadLimitBadge">检测中…</span></div>
            <div class="home-nodes-row"><span class="home-nodes-row__label">存储节点</span><div class="home-node-tags" id="nodeTags" role="group" aria-label="存储节点"></div></div>
            <div class="home-dropzone" id="quickDropZone" role="button" tabindex="0" aria-label="点击选择文件、拖入或粘贴上传">
              <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 17H6a4.5 4.5 0 1 1 .6-9 6 6 0 0 1 11.7 1.6A3.8 3.8 0 0 1 18 17h-2m-4 4V11m-3.5 3.5L12 11l3.5 3.5"/></svg><span>拖入、粘贴或选择文件</span><small>单文件 ≤ 20 MB 在首页上传</small>
            </div>
          </div>
          <div class="home-tool-group" id="airdropTools" hidden>
            <div class="home-group-heading"><h3>取件码接收</h3><span class="home-pill" id="airdropBadge"></span></div>
            <div class="home-airdrop-inline">
              <input type="text" class="home-airdrop-inline__input" id="inlineAirdropCode" inputmode="numeric" maxlength="6" placeholder="输入 6 位取件码" autocomplete="off" aria-label="输入 6 位取件码">
              <button type="button" class="home-airdrop-inline__btn" id="inlineAirdropGo">取件</button>
            </div>
          </div>
          <div class="home-tool-group">
            <div class="home-group-heading"><h3>接入地址</h3><span class="home-pill" id="webdavBadge" hidden></span></div>
            <div class="home-ep-bar" role="group" aria-label="复制接入地址">
              <button type="button" class="home-ep-chip" data-copy-ep="/dav" title="复制 WebDAV 地址">WebDAV <span>/dav</span> · 复制</button>
              <button type="button" class="home-ep-chip" data-copy-ep="/mcp" title="复制 MCP 地址">MCP <span>/mcp</span> · 复制</button>
            </div>
          </div>
        </div>
      </details>
    </div>
    <details class="home-details home-details--status">
      <summary><span class="home-shortcut-icon home-tone--status" aria-hidden="true"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2 12h5l3-7 4 14 3-7h5"/></svg></span><span><strong>空间状态</strong></span><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg></summary>
      <div class="home-detail-content">
        <div class="home-telemetry-tray">
          <div class="home-status-strip" id="statusStrip" aria-live="polite"><span class="home-pill">正在连接…</span></div>
          <button type="button" class="home-telemetry-refresh" id="refreshTelemetryBtn" aria-label="刷新状态" title="刷新状态"><svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/></svg></button>
        </div>
        <div class="home-account-line"><span class="home-pill home-pill--soft" id="adminBadge" hidden></span>
          <button type="button" class="home-text-btn" id="logoutNavBtn" hidden>退出登录</button>
        </div>
      </div>
    </details>
  </main>



  <footer class="kv-site-footer wb-footer">
    <div class="kv-site-footer__meta">
      <span class="kv-site-footer__brand" data-brand-name>K-Vault-Next</span>
      <span class="kv-site-footer__dot" aria-hidden="true">·</span>
      <span class="kv-site-footer__copy">© 2026 Linyueying</span>
    </div>
    <nav class="kv-site-footer__links" aria-label="项目链接">
      <a href="https://github.com/Linyueying/K-Vault-Next" target="_blank" rel="noopener noreferrer">
        <svg class="kv-site-footer__gh-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.52 2.34 1.08 2.91.83.09-.65.35-1.08.63-1.33-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.56 9.56 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85v2.74c0 .27.18.58.69.48A10 10 0 0 0 12 2z"/></svg>
        <span>GitHub</span>
      </a>
      <a href="https://github.com/Linyueying/K-Vault-Next/blob/HEAD/LICENSE" target="_blank" rel="noopener noreferrer">AGPL-3.0</a>
      <a href="https://github.com/Linyueying/K-Vault-Next/blob/HEAD/NOTICE" target="_blank" rel="noopener noreferrer">署名声明</a>
    </nav>
  </footer>

  <!-- 隔空投送弹窗 -->
  <dialog class="home-dialog" id="airdropModal" aria-labelledby="airdropModalTitle">
    <div class="home-dialog__body">
      <div class="home-dialog__head">
        <div class="home-dialog__title-wrap">
          <span class="home-dialog__badge-icon" aria-hidden="true"><i class="fas fa-paper-plane"></i></span>
          <div class="home-dialog__title" id="airdropModalTitle">隔空投送</div>
        </div>
        <button type="button" class="btn btn--ghost btn--icon btn--sm" id="closeAirdropModal" aria-label="关闭">
          <i class="fas fa-xmark" aria-hidden="true"></i>
        </button>
      </div>

      <div class="kv-segment kv-segment--fill" id="airdropSeg" role="tablist" aria-label="隔空投送模式">
        <button type="button" role="tab" class="kv-segment__item is-active" id="airdropTabSend" data-mode="send" aria-selected="true" aria-controls="airdropPaneSend">
          <i class="fas fa-upload" aria-hidden="true"></i>发送
        </button>
        <button type="button" role="tab" class="kv-segment__item" id="airdropTabRecv" data-mode="recv" aria-selected="false" aria-controls="airdropPaneRecv">
          <i class="fas fa-inbox" aria-hidden="true"></i>接收
        </button>
      </div>

      <!-- 发送页签 -->
      <div class="home-airdrop-pane is-active" id="airdropPaneSend" data-pane="send" role="tabpanel" aria-labelledby="airdropTabSend">
        <p class="home-airdrop-hint" id="airdropSendHint">选择文件生成取件码，对方接收后自动销毁。</p>
        <div class="home-node-switch" id="airdropNodeRow" hidden>
          <span>中转节点</span>
          <div class="home-node-pills" id="airdropNodePills" role="group" aria-label="选择中转节点"></div>
        </div>
        <input type="file" id="airdropFile" multiple hidden>
        <button type="button" class="btn btn--primary btn--lg btn--block" id="airdropSendBtn">
          <i class="fas fa-upload" aria-hidden="true"></i>选择文件
        </button>
        <div class="home-code-panel" id="airdropCodePanel">
          <div class="home-code-digits" id="airdropCodeDigits" aria-live="polite"></div>
          <div class="home-qr-box" id="airdropQr" hidden></div>
          <div class="home-code-actions">
            <button type="button" class="btn home-btn btn--sm" id="airdropCopyCodeBtn"><i class="fas fa-hashtag" aria-hidden="true"></i>复制取件码</button>
            <button type="button" class="btn home-btn btn--sm" id="airdropCopyLinkBtn"><i class="fas fa-copy" aria-hidden="true"></i>复制链接</button>
          </div>
        </div>
        <div class="kv-transfer-card kv-transfer-card__detail" id="airdropSendInfo" role="status" hidden></div>
        <button type="button" class="btn btn--danger btn--block" id="airdropSendCancelBtn" hidden>
          <i class="fas fa-xmark" aria-hidden="true"></i>取消投送
        </button>
      </div>

      <!-- 接收页签 -->
      <div class="home-airdrop-pane" id="airdropPaneRecv" data-pane="recv" role="tabpanel" aria-labelledby="airdropTabRecv">
        <p class="home-airdrop-hint" id="airdropRecvHint">输入 6 位取件码即可下载文件。</p>
        <input type="text" class="home-code-input" id="airdropCodeInput" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="off" aria-label="6 位取件码">
        <button type="button" class="btn btn--primary btn--lg btn--block" id="airdropRecvBtn">
          <i class="fas fa-download" aria-hidden="true"></i>接收文件
        </button>
        <div class="kv-transfer-card kv-transfer-card__detail" id="airdropRecvInfo" role="status" hidden></div>
        <button type="button" class="btn btn--danger btn--block" id="airdropRecvCancelBtn" hidden>
          <i class="fas fa-xmark" aria-hidden="true"></i>取消接收
        </button>
      </div>
    </div>
  </dialog>

  <!-- 整页拖拽遮罩 -->
  <div class="home-drag-mask" id="dragMask" aria-hidden="true">
    <div class="kv-transfer-drop home-drag-mask__box">
      <span class="kv-transfer-drop__icon" aria-hidden="true"><i class="fas fa-cloud-arrow-up"></i></span>
      <strong class="kv-transfer-drop__title">松开上传</strong>
      <span class="kv-transfer-drop__hint">≤ 20 MB 直接上传，大文件转入上传台</span>
      <span class="home-drag-mask__route" id="dragMaskRoute">节点：就绪</span>
    </div>
  </div>
</div>`;
