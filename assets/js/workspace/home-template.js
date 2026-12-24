// @ts-check
// Static workbench document fragment, preserved from the original index.
// No user-controlled text enters this template.
export const homeTemplate = `
  <div class="ambient-glow" aria-hidden="true">
    <div class="ambient-orb home-orb-1"></div>
    <div class="ambient-orb home-orb-2"></div>
  </div>

  <!-- 统一顶栏 -->
  <div class="kv-header-wrap kv-header-wrap--static wb-header-wrap">
    <header class="kv-header" data-kv-header>
      <a class="kv-brand" href="/">
        <span class="kv-brand__mark"><img src="/assets/img/logo-64.png" alt="" width="24" height="24"></span>
        <span class="kv-brand__name" data-brand-name>K-Vault-NEXT</span>
        <span class="kv-brand__tag">工作台</span>
      </a>
      <nav class="kv-nav" aria-label="主导航">
        <span class="kv-nav__pill" aria-hidden="true"></span>
        <a href="/" aria-current="page">首页</a>
        <a href="/upload.html" data-auth-only hidden>上传</a>
        <a href="/admin.html" data-auth-only hidden>后台</a>
        <a href="/vault.html">密码库</a>
        <a href="/webdav.html" data-auth-only hidden>接入</a>
        <a href="/show.html">Show</a>
      </nav>
      <div class="kv-actions">
        <a class="kv-pill-btn kv-pill-btn--primary" id="loginNavBtn" href="/login.html?redirect=%2F" hidden>登录</a>
        <button type="button" class="kv-pill-btn" id="logoutNavBtn" hidden>退出</button>
        <button class="kv-theme" type="button" data-theme-toggle aria-label="切换主题">
          <svg class="kv-theme__ico kv-theme__ico--moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
          </svg>
          <svg class="kv-theme__ico kv-theme__ico--sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l1.41 1.41" />
          </svg>
        </button>
        <button class="kv-nav-toggle" type="button" data-kv-nav-toggle aria-label="展开导航菜单" aria-expanded="false">
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 7h16" />
            <path d="M4 12h16" />
            <path d="M4 17h16" />
          </svg>
        </button>
      </div>
    </header>
  </div>

  <main class="home-main">
    <!-- 顶部标题与状态 -->
    <section class="home-head home-head--compact" aria-labelledby="workbenchHeading">
      <h1 class="home-head__title home-head__title--sr" id="workbenchHeading">云盘工作台</h1>
      <div class="home-telemetry-tray">
        <div class="home-status-strip" id="statusStrip" aria-live="polite">
          <span class="home-pill"><span class="home-dot" aria-hidden="true"></span>正在连接…</span>
        </div>
        <button type="button" class="home-telemetry-refresh" id="refreshTelemetryBtn" aria-label="刷新状态" title="刷新状态">
          <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
        </button>
      </div>
    </section>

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
            <h2 id="privateGateHeading">需要登录</h2>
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
                <span>公开展示</span>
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

      <!-- 主工作区：左侧上传 + 右侧文件管理与隔空投送 -->
      <div class="home-primary-grid">
        <!-- 左：上传 -->
        <article class="home-work-card home-work-card--upload">
          <div class="home-work-card__top">
            <div class="home-work-card__lead">
              <div class="home-work-card__icon" aria-hidden="true">
                <svg class="lucide-ico" viewBox="0 0 24 24">
                  <path d="M12 13v8" />
                  <path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2" />
                  <path d="m8 17 4-4 4 4" />
                </svg>
              </div>
              <div class="home-work-card__titles">
                <h2>上传</h2>
              </div>
            </div>
            <span class="home-pill home-pill--primary" id="uploadLimitBadge">检测中…</span>
          </div>

          <div class="home-nodes-row">
            <span class="home-nodes-row__label">存储</span>
            <div class="home-node-tags" id="nodeTags" role="group" aria-label="存储节点"></div>
          </div>

          <div class="home-dropzone" id="quickDropZone" role="button" tabindex="0" aria-label="点击选择文件、拖入或粘贴上传">
            <div class="home-dropzone__aperture" aria-hidden="true">
              <svg class="lucide-ico" viewBox="0 0 24 24">
                <path d="M12 3v12" />
                <path d="m7 8 5-5 5 5" />
                <path d="M4 16v2a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-2" />
              </svg>
            </div>
            <div class="home-dropzone__title">拖入、粘贴或点击上传</div>
            <div class="home-dropzone__hint">≤ 20 MB 直接上传，大文件或批量进入上传台</div>
          </div>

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

          <div class="home-work-card__actions">
            <a class="btn btn--primary" href="/upload.html" id="openUploadBtn">
              <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 13v8M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2M8 17l4-4 4 4"/></svg>
              <span>进入上传台</span>
            </a>
            <button type="button" class="btn home-btn" id="quickUploadBtn">
              <i class="fas fa-bolt" aria-hidden="true"></i>
              <span>选择文件</span>
            </button>
            <input type="file" id="quickUploadInput" hidden>
          </div>
        </article>

        <!-- 右：文件管理 + 隔空投送 -->
        <div class="home-side-stack">
          <article class="home-work-card home-work-card--files">
            <div class="home-work-card__top">
              <div class="home-work-card__lead">
                <div class="home-work-card__icon" aria-hidden="true">
                  <svg class="lucide-ico" viewBox="0 0 24 24"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/></svg>
                </div>
                <div class="home-work-card__titles">
                  <h2>文件管理</h2>
                  <p>浏览文件、分享与存储设置</p>
                </div>
              </div>
              <span class="home-pill home-pill--soft" id="adminBadge" hidden></span>
            </div>

            <nav class="home-partition-links" id="adminPartitionLinks" aria-label="快捷入口">
              <a class="home-partition-chip" href="/admin/shares">外链</a>
              <a class="home-partition-chip" href="/admin/shares?tab=collect">收件</a>
              <a class="home-partition-chip" href="/admin/trash">回收站</a>
              <a class="home-partition-chip" href="/admin/system#storage-settings">存储</a>
            </nav>

            <div class="home-work-card__actions">
              <a class="btn home-btn" href="/admin.html" id="adminTile">
                <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/></svg>
                <span>打开文件管理</span>
              </a>
            </div>
          </article>

          <article class="home-work-card home-work-card--airdrop" id="airdropTile">
            <div class="home-work-card__top">
              <div class="home-work-card__lead">
                <div class="home-work-card__icon" aria-hidden="true">
                  <svg class="lucide-ico" viewBox="0 0 24 24"><path d="m22 2-7 20-4-9-9-4Zm-11 11L22 2"/></svg>
                </div>
                <div class="home-work-card__titles">
                  <h2>隔空投送</h2>
                  <p>扫码或 6 位码临时传文件</p>
                </div>
              </div>
              <span class="home-pill home-pill--soft" id="airdropBadge">传完即焚</span>
            </div>

            <div class="home-airdrop-actions">
              <button type="button" class="btn btn--primary" id="openAirdropSend">
                <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V3m-5 5 5-5 5 5M5 16v4h14v-4"/></svg>
                <span>发送文件</span>
              </button>
              <button type="button" class="btn home-btn" id="openAirdropRecv">
                <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5l2-10ZM2 14h6l2 3h4l2-3h6"/></svg>
                <span>接收文件</span>
              </button>
            </div>

            <div class="home-airdrop-inline">
              <input type="text" class="home-airdrop-inline__input" id="inlineAirdropCode" inputmode="numeric" maxlength="6" placeholder="输入 6 位取件码" autocomplete="off" aria-label="输入 6 位取件码">
              <button type="button" class="home-airdrop-inline__btn" id="inlineAirdropGo">取件</button>
            </div>
          </article>
        </div>
      </div>

      <!-- 更多入口：密码库 · 外部接入 · 公开展示 -->
      <div class="home-bento-trio">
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
          <p class="home-module-card__desc">本地加密保存密码与笔记</p>
        </article>

        <article class="home-module-card" data-smoothed-surface>
          <div class="home-module-card__head">
            <div class="home-module-card__lead">
              <span class="home-module-card__icon" aria-hidden="true">
                <svg class="lucide-ico" viewBox="0 0 24 24"><rect x="8" y="2" width="8" height="6" rx="1.5"/><rect x="2" y="16" width="6" height="5" rx="1.5"/><rect x="16" y="16" width="6" height="5" rx="1.5"/><path d="M12 8v4m-7 4v-4h14v4"/></svg>
              </span>
              <a class="home-module-card__link" href="/webdav.html">
                <span>外部接入</span>
                <svg class="lucide-ico home-module-card__arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>
              </a>
            </div>
            <span class="home-pill home-pill--soft" id="webdavBadge" hidden></span>
          </div>
          <div class="home-ep-bar" role="group" aria-label="复制接入地址">
            <button type="button" class="home-ep-chip" data-copy-ep="/dav" title="复制 WebDAV 地址">
              <span>/dav</span>
              <span class="home-ep-chip__hint">复制</span>
            </button>
            <button type="button" class="home-ep-chip" data-copy-ep="/mcp" title="复制 MCP 地址">
              <span>/mcp</span>
              <span class="home-ep-chip__hint">复制</span>
            </button>
          </div>
        </article>

        <article class="home-module-card" data-smoothed-surface>
          <div class="home-module-card__head">
            <div class="home-module-card__lead">
              <span class="home-module-card__icon" aria-hidden="true">
                <svg class="lucide-ico" viewBox="0 0 24 24"><rect x="5" y="3" width="16" height="15" rx="2"/><circle cx="10" cy="8" r="1.5"/><path d="m5 15 4-4 3 3 3-3 6 5M3 7v13a1 1 0 0 0 1 1h13"/></svg>
              </span>
              <a class="home-module-card__link" href="/show.html">
                <span>公开展示</span>
                <svg class="lucide-ico home-module-card__arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>
              </a>
            </div>
          </div>
          <p class="home-module-card__desc">公开图片与精选画廊</p>
        </article>
      </div>

      <!-- 最近直链 -->
      <section class="home-section" id="recentSection" aria-labelledby="recentSectionTitle">
        <div class="home-section-head">
          <div class="home-section-head__left">
            <h2 class="home-section-title" id="recentSectionTitle">最近直链</h2>
            <span class="home-pill home-pill--soft" id="recentCountBadge" hidden>0</span>
          </div>
          <div class="home-section-ops">
            <div class="kv-segment" id="recentFormatSeg" role="group" aria-label="复制格式" hidden>
              <button type="button" class="kv-segment__item" data-link-fmt="url" aria-pressed="true">URL</button>
              <button type="button" class="kv-segment__item" data-link-fmt="md" aria-pressed="false">Markdown</button>
              <button type="button" class="kv-segment__item" data-link-fmt="html" aria-pressed="false">HTML</button>
            </div>
            <button type="button" class="btn btn--ghost btn--sm" id="clearRecentBtn" hidden>清空</button>
          </div>
        </div>
        <div class="home-group" data-smoothed-surface>
          <div class="home-recent-list" id="recentList" hidden></div>
          <div class="home-recent-empty" id="recentEmpty">
            <i class="fas fa-clock-rotate-left" aria-hidden="true"></i>
            <span>暂无记录，快速上传后的链接会显示在这里。</span>
          </div>
        </div>
      </section>
    </div>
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

`;
