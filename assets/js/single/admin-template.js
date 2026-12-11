// @ts-check
// Authored, inert markup. Data and event handlers belong to the view, never the document shell.
export default `<div id="app" :class="{'is-booted': booted}">

  <div class="ambient-glow" aria-hidden="true"><div class="ambient-orb orb-1"></div><div class="ambient-orb orb-2"></div></div>
  <!-- ===== 顶栏 ===== -->
  <div class="kv-header-wrap kv-header-wrap--static admin-header-wrap">
    <header class="kv-header" data-kv-header>
      <a class="kv-brand" href="/" title="返回首页">
        <span class="kv-brand__mark"><img src="/assets/img/logo-64.png" alt="K-Vault-Next" onerror="this.onerror=null;this.src='/assets/img/favicon.ico';" /></span>
        <span class="kv-brand__name" data-brand-name>K-Vault-Next</span>
      </a>
      <div class="kv-actions">
        <div class="dropdown-wrap hdr-menu-wrap">
          <button type="button" class="hdr-ghost-btn" :class="{'is-open': openMenu==='headerMore'}"
                  @click.stop="toggleMenu('headerMore', $event.currentTarget)"
                  title="更多操作" aria-label="更多操作" aria-haspopup="menu" :aria-expanded="String(openMenu==='headerMore')">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>
            </svg>
          </button>
          <transition name="menu">
          <div class="dropdown-panel right hdr-menu" role="menu" v-if="openMenu==='headerMore'">
            <button type="button" class="dropdown-item" role="menuitem" @click="openMenu=null; goSection('trash')">
              <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>
              </svg>
              <span>回收站</span>
            </button>
            <button type="button" class="dropdown-item" role="menuitem" @click="openMenu=null; openShowManager()">
              <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                <rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>
              </svg>
              <span>管理 Show</span>
            </button>
            <div class="dropdown-divider" role="separator"></div>
            <button type="button" class="dropdown-item" role="menuitem" @click="openMenu=null; toggleTheme()">
              <svg v-if="currentTheme==='dark'" class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>
              </svg>
              <svg v-else class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
              </svg>
              <span>{{ currentTheme==='dark' ? '浅色模式' : '深色模式' }}</span>
            </button>
            <button type="button" class="dropdown-item danger-item" role="menuitem" @click="openMenu=null; logout()">
              <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>
              </svg>
              <span>退出登录</span>
            </button>
          </div>
          </transition>
        </div>
      </div>
    </header>
  </div>

  <div class="admin-content">
  <!-- ===== 工具栏 ===== -->
  <!-- ===== 板块容器：Dock 的四个独立分区 =====
       文件浏览 / 分享管理 / 系统设置 / 传输。
       用 v-show 而非 v-if —— 切板块不重挂载，保留搜索词、列表与滚动位置，
       也不会重播首屏动画。 -->
  <aside v-if="activeSection !== 'system' && d1Upgrade && d1Upgrade.phase !== 'ready'" class="liquid-card d1-upgrade-notice" role="status">
    <div>
      <strong>{{ d1UpgradeTitle }}</strong>
      <p>{{ d1UpgradeDetail }}</p>
      <ul v-if="d1Upgrade.phase === 'review'">
        <li v-for="(count, kind) in d1Upgrade.conflicts" :key="kind">{{ d1UpgradeIssue(kind) }}（{{ count }}）</li>
      </ul>
    </div>
    <button v-if="['idle','checking','review','unavailable','binding_mismatch','unknown'].includes(d1Upgrade.phase)" class="btn btn--sm"
            type="button" @click="openSettingsGroup('maintenance')">查看迁移</button>
  </aside>

  <main class="section-host" :class="{'has-section-motion': animateSectionSwitch, 'has-batch-dock': activeSection==='files' && (longPressActive || selectedCount)}">

  <nav v-show="activeSection!=='system'" class="workspace-file-tools" aria-label="文件工具">
    <a href="/admin/files" data-workspace-section="files" data-file-root :aria-current="activeSection==='files' ? 'page' : null" @click="followWorkspaceLink($event, 'files')">全部文件</a>
    <a href="/admin/shares" data-workspace-section="shares" :aria-current="activeSection==='shares' && shareTab!=='collect' ? 'page' : null" @click="followWorkspaceLink($event, 'shares', 'files')">分享与合集</a>
    <a href="/admin/shares?tab=collect" data-workspace-section="shares" :aria-current="activeSection==='shares' && shareTab==='collect' ? 'page' : null" @click="followWorkspaceLink($event, 'shares', 'collect')">收文件</a>
    <a href="/admin/trash" data-workspace-section="trash" :aria-current="activeSection==='trash' ? 'page' : null" @click="followWorkspaceLink($event, 'trash')">回收站</a>
    <a href="/admin/transfers" data-workspace-section="transfers" :aria-current="activeSection==='transfers' ? 'page' : null" :aria-label="transferDockLabel" @click="followWorkspaceLink($event, 'transfers')">传输<small v-if="transferActiveCount || transferUnseen" aria-hidden="true">{{ transferActiveCount || '•' }}</small></a>
  </nav>

  <!-- ① 文件浏览：工具栏 + 文件列表（面包屑 / 网格 / 列表 / 分页） -->
  <section class="section" data-section="files" v-show="activeSection==='files'">

  <div v-if="telegramDownload && !transferCenterAvailable" class="kv-transfer-card admin-transfer-card">
    <span class="kv-transfer-card__icon" aria-hidden="true"><i class="fas fa-download"></i></span>
    <div class="kv-transfer-card__body">
      <strong class="kv-transfer-card__name admin-transfer-filename" :title="telegramDownload.fileName"><i :class="formatFileIcon(telegramDownload.fileName)" aria-hidden="true"></i>{{ telegramDownload.fileName }}</strong>
      <div class="kv-transfer-card__meta">
        <span v-if="telegramDownload.total">{{ formatSize(telegramDownload.loaded) }} / {{ formatSize(telegramDownload.total) }}</span>
        <span class="kv-transfer-card__status kv-transfer-card__status--info" role="status">{{ telegramDownload.status }}</span>
      </div>
      <progress v-if="telegramDownload.total" class="kv-transfer-progress" :value="telegramDownload.loaded"
                :max="telegramDownload.total" aria-label="下载进度"></progress>
    </div>
    <div v-if="telegramDownload.cancel" class="kv-transfer-card__actions">
      <button class="btn btn--ghost btn--sm" type="button" @click="telegramDownload.cancel()">取消</button>
    </div>
  </div>

  <div v-if="r2Move && !transferCenterAvailable" class="kv-transfer-card admin-transfer-card">
    <span class="kv-transfer-card__icon" aria-hidden="true"><i class="fas fa-cloud-arrow-up"></i></span>
    <div class="kv-transfer-card__body">
      <strong class="kv-transfer-card__name admin-transfer-filename" :title="r2Move.name"><i :class="formatFileIcon(r2Move.name)" aria-hidden="true"></i>{{ r2Move.name }}</strong>
      <div class="kv-transfer-card__meta">
        <span class="kv-transfer-card__status kv-transfer-card__status--info" role="status">{{ r2Move.total && r2Move.bytes === r2Move.total ? '正在校验' : '正在移动到 R2' }}</span>
        <span v-if="r2Move.total">{{ formatSize(r2Move.bytes) }} / {{ formatSize(r2Move.total) }}</span>
      </div>
      <progress v-if="r2Move.total" class="kv-transfer-progress" :value="r2Move.bytes" :max="r2Move.total" aria-label="迁移进度"></progress>
    </div>
  </div>

  <!-- ===== 文件操作栏（扁平去框：路径 / 搜索 / 左右分组操作） ===== -->
  <section class="toolbar-card">
    <div class="file-toolbar-path">
      <nav class="toolbar-crumbs" aria-label="当前目录路径">
        <button v-if="crumbs.length" type="button" class="folder-crumb entry-location" @click="goToFileAncestor('')">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          </svg>
          <span>根目录</span>
        </button>
        <span v-else class="folder-crumb" aria-current="location">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          </svg>
          <span>{{ libraryCategory ? (typeOptions.find(o => o.value===libraryCategory)?.label + ' · 全部目录') : '根目录' }}</span>
        </span>
        <span v-for="(c, index) in crumbs" :key="c.path" class="folder-crumb-segment">
          <svg class="lucide-ico lucide-ico--xs folder-crumb-sep" viewBox="0 0 24 24" aria-hidden="true">
            <path d="m9 18 6-6-6-6"/>
          </svg>
          <button v-if="index < crumbs.length - 1" type="button" class="folder-crumb entry-location"
                  :title="c.name" @click="goToFileAncestor(c.path)">{{ c.name }}</button>
          <span v-else class="folder-crumb" aria-current="location" :title="c.name">{{ c.name }}</span>
        </span>
      </nav>
      <button class="sync-dot-btn" type="button" :class="{ 'is-idle': syncState === 'idle' }"
              @click="showSyncExplain" :title="syncDotTitle" aria-label="同步状态">
        <span class="sync-dot" :class="syncDotClass"></span>
      </button>
    </div>

    <div class="toolbar-top file-search-tools">
      <div class="search-box">
        <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
        </svg>
        <input ref="searchInput" type="search" v-model="search" placeholder="搜索文件和文件夹"
               aria-label="搜索文件和文件夹" @keydown.esc="onSearchEscape">
        <select v-if="search.trim() && !libraryCategory" v-model="searchScope" aria-label="搜索范围">
          <option value="folder">当前目录</option>
          <option value="all">全部目录</option>
        </select>
      </div>
      <button class="tool-btn tool-ghost-btn file-refresh-trigger" type="button"
              @click="refresh" :disabled="fileWorkspaceLoading" :aria-busy="fileWorkspaceLoading"
              title="刷新文件列表" aria-label="刷新文件列表">
        <svg class="lucide-ico" :class="{'rec-spin': fileWorkspaceLoading}" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>
        </svg>
      </button>
    </div>

    <!-- 操作栏：左侧「新建 / 选择 / 上传」，右侧「排序 / 筛选 / 视图切换」 -->
    <div class="toolbar-tools">
      <div class="dir-actions">
        <button class="tool-btn file-new-folder" type="button" @click="createFolder" aria-label="新建文件夹" title="新建文件夹">
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>
          </svg>
          <span class="file-new-folder__full">新建文件夹</span>
          <span class="file-new-folder__short" aria-hidden="true">新建</span>
        </button>
        <button ref="fileSelectionToggle" type="button" class="tool-btn tool-ghost-btn" :class="{active:longPressActive}" :aria-pressed="longPressActive" @click="toggleSelectionMode">选择</button>
        <button class="tool-btn tool-ghost-btn file-upload-trigger" type="button"
                @click="openAdminUpload()" aria-haspopup="dialog" :disabled="adminUploadWaitsForLocation"
                :title="adminUploadLocationHint">
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
            <path v-for="path in transferIconPaths('upload')" :key="path" :d="path"/>
          </svg>
          <span>上传</span>
        </button>
      </div>

      <div class="file-view-options" role="group" aria-label="显示选项">
        <span class="kv-choice file-sort">
          <select v-product-choice aria-label="排序方式" :value="sort" @change="setSort($event.target.value)">
            <option v-for="option in sortOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </span>
        <button ref="fileFilterTrigger" class="tool-btn tool-ghost-btn filter-trigger" :class="{active: filterSheetOpen || activeFilterCount}"
                @click.stop="setFileFiltersOpen(!filterSheetOpen)" title="筛选" aria-label="筛选" :aria-expanded="filterSheetOpen" aria-controls="file-filters">
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
            <line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>
          </svg>
          <span class="badge-count" v-if="activeFilterCount" :key="activeFilterCount">{{ activeFilterCount }}</span>
        </button>
        <div class="view-toggle" :style="{'--vt-pos': viewMode==='grid' ? 0 : 1}">
          <span class="view-toggle__thumb" aria-hidden="true"></span>
          <button type="button" :class="{active: viewMode==='grid'}" :aria-pressed="viewMode==='grid'"
                  @click="setView('grid','back')" title="平铺视图" aria-label="平铺视图">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>
            </svg>
          </button>
          <button type="button" :class="{active: viewMode==='list'}" :aria-pressed="viewMode==='list'"
                  @click="setView('list','forward')" title="列表视图" aria-label="列表视图">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/>
            </svg>
          </button>
        </div>
      </div>
    </div>

    <!-- 筛选抽屉 -->
    <transition name="collapse" :css="fileWorkspaceRevealed">
      <div id="file-filters" class="collapse file-filter-reveal" v-show="filterSheetOpen" :inert="!filterSheetOpen">
        <div class="collapse__inner">
          <div class="filter-sheet">
            <div class="filter-field">
              <label>文件类型</label>
              <div class="dropdown-wrap">
                <button class="filter-select" :class="{on: fileType!=='all'}" @click.stop="toggleMenu('type', $event.currentTarget)">
                  <span>{{ typeLabel }}</span>
                  <svg class="lucide-ico lucide-ico--xs caret" viewBox="0 0 24 24" :style="{transform: openMenu==='type' ? 'rotate(180deg)' : 'none'}" aria-hidden="true">
                    <path d="m6 9 6 6 6-6"/>
                  </svg>
                </button>
                <transition name="menu">
                <div :class="['dropdown-panel',{'up':menuUp}]" v-if="openMenu==='type'">
                  <button class="dropdown-item" v-for="o in typeOptions" :key="o.value"
                          :class="{active: fileType===o.value}" @click="setType(o.value)">
                    <span>{{ o.label }}</span>
                    <svg v-if="fileType===o.value" class="lucide-ico lucide-ico--xs tick" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M20 6 9 17l-5-5"/>
                    </svg>
                  </button>
                </div>
                </transition>
              </div>
            </div>

            <div class="filter-field">
              <label>存储节点</label>
              <div class="dropdown-wrap">
                <button class="filter-select" :class="{on: storage!=='all'}" @click.stop="toggleMenu('storage', $event.currentTarget)">
                  <span>{{ storageLabelOf(storage) }}</span>
                  <svg class="lucide-ico lucide-ico--xs caret" viewBox="0 0 24 24" :style="{transform: openMenu==='storage' ? 'rotate(180deg)' : 'none'}" aria-hidden="true">
                    <path d="m6 9 6 6 6-6"/>
                  </svg>
                </button>
                <transition name="menu">
                <div :class="['dropdown-panel',{'up':menuUp}]" v-if="openMenu==='storage'">
                  <button class="dropdown-item" v-for="o in storageOptions" :key="o.value"
                          :class="{active: storage===o.value}" @click="setStorage(o.value)">
                    <span>{{ o.label }}</span>
                    <svg v-if="storage===o.value" class="lucide-ico lucide-ico--xs tick" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M20 6 9 17l-5-5"/>
                    </svg>
                  </button>
                </div>
                </transition>
              </div>
            </div>

            <!-- 收藏：开关 -->
            <div class="filter-field">
              <label>范围</label>
              <div class="filter-switch-row">
                <span class="switch-text">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>
                  </svg>
                  <span>仅看收藏</span>
                </span>
                <label class="switch">
                  <input type="checkbox" :checked="filter==='favorites'"
                         aria-label="仅看收藏" @change="setFilter(filter==='favorites'?'all':'favorites')">
                  <span class="switch__track"></span><span class="switch__thumb"></span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>
    </transition>

    <transition name="collapse" :css="fileWorkspaceRevealed">
      <div class="collapse file-filter-reveal" v-show="activeFilterCount" :inert="!activeFilterCount">
        <div class="collapse__inner">
          <transition-group name="pop" tag="div" class="active-filters" :css="fileWorkspaceRevealed">
            <span class="af-label" key="af-label">仅显示符合条件的文件</span>
            <button class="filter-pill" v-if="fileType!=='all'" key="af-type" @click="setType('all')">
              <span>{{ typeLabel }}</span>
              <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
            <button class="filter-pill" v-if="storage!=='all'" key="af-storage" @click="setStorage('all')">
              <span>{{ storageLabelOf(storage) }}</span>
              <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
            <button class="filter-pill" v-if="filter==='favorites'" key="af-fav" @click="setFilter('all')">
              <span>仅收藏</span>
              <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
            <button class="filter-pill clear-all" v-if="activeFilterCount > 1" key="af-clear" @click="clearFileFilters">
              清除筛选
            </button>
          </transition-group>
        </div>
      </div>
    </transition>
  </section>

  <!-- ===== 主布局 ===== -->
  <!-- 左侧「目录管理」树已移除：文件夹改为与文件同列的卡片，排在内容区里
       （对齐百度网盘 / 阿里云盘的浏览方式）。进入子目录靠点击文件夹卡片，
       返回上级靠上方面包屑。目录的新建 / 重命名 / 删除 / 分享入口保留在
       工具栏，操作对象即「当前目录」。 -->
  <div class="admin-layout admin-layout--single">

    <!-- 内容区 -->
    <section class="content-area">

      <div v-if="visibleFileEntries.length && fileWorkspaceError" class="file-workspace-error" role="alert">
        <span>{{ fileWorkspaceError }}</span><button type="button" class="btn btn--sm" @click="refresh">重试</button>
      </div>
      <div v-if="viewMode==='list' && visibleFileEntries.length" class="file-list-heading" aria-hidden="true">
        <span>名称</span><span>上传时间</span><span>大小</span><span>存储节点</span><span></span>
      </div>
      <div class="view-stage" ref="viewStage"
           :class="{'view-stage--grid': viewMode==='grid', 'can-swipe-folder': !!folderPath, 'is-locking': stageLocking, 'is-settling': stageSettling}"
           @touchstart.passive="startFileFolderSwipe" @touchmove.passive="moveFileFolderSwipe"
           @touchend="finishFileFolderSwipe" @touchcancel.passive="cancelFileFolderSwipe">
        <transition :name="viewTransition" @before-leave="disableOutgoingFileEntries">
          <div data-entry-collection :class="viewMode==='grid' ? 'vault-grid' : 'vault-list'"
               :key="viewMode + ':' + navSeq" :role="visibleFileEntries.length ? 'list' : null"
               :aria-label="visibleFileEntries.length ? '文件和文件夹' : null">
            <div v-for="(item, index) in visibleFileEntries" :key="entryKey(item)"
                 :class="[
                   viewMode==='grid' ? 'vault-card' : 'vault-row',
                   {
                     selected:item.selected, 'is-folder':item.__isFolder, picking:longPressActive,
                     'is-menu-open': fileActionOpenKey === entryKey(item),
                     dragging:item.__isFolder ? drag.folderPath===item.path : drag.ids.includes(item.id || item.name),
                     'drop-target':item.__isFolder && drag.target===item.path,
                     'is-trashing':trashingNames.includes(item.name),
                     'is-deleting':deletingNames.includes(item.name), 'is-restoring':restoringNames.includes(item.name)
                   }
                 ]"
                 role="listitem" :tabindex="fileTabIndex(item)" data-file-entry :data-entry-key="entryKey(item)"
                 data-corner-profile="round"
                 @focusin="focusedEntryKey = entryKey(item)"
                 :aria-label="entryName(item) + (item.__isFolder ? '，文件夹' : '') + (item.selected ? '，已选中' : '')"
                 :data-ql-key="item.__isFolder ? null : item.name"
                 :draggable="desktopDrag"
                 @click="onEntryClick(item, $event)"
                 @keydown.self="onEntryKey(item, index, $event)"
                 @contextmenu.prevent.stop="openEntryContext(item, $event)"
                 @pointerdown="onCardPressStart(item, $event)"
                 @pointermove="onCardPressMove($event)"
                 @pointerup="onCardPressEnd()"
                 @pointercancel="onCardPressEnd()"
                 @pointerleave="onCardPressEnd()"
                 @dragstart="dragStart(item, $event)"
                 @dragend="dragEnd"
                 @dragover="onEntryDragOver(item, $event)"
                 @dragleave="onEntryDragLeave(item, $event)"
                 @drop="item.__isFolder && dropFolder(item.path, $event)">
              <div class="file-entry-primary">
                <div :class="viewMode==='grid'
                       ? ['card-thumb', {'card-thumb--folder':item.__isFolder}]
                       : ['row-thumb', {'row-thumb--folder':item.__isFolder, 'row-thumb--media':!item.__isFolder && type(item.name)==='image'}]">
                  <img v-if="!item.__isFolder && type(item.name)==='image'" :src="thumbOf(item)"
                       loading="lazy" decoding="async" draggable="false" alt="" @error="onThumbError($event, item)">
                  <i v-else :class="formatFileIcon(entryName(item), item.metadata?.mime || item.metadata?.contentType, item.__isFolder)" aria-hidden="true"></i>
                  <span v-if="item.selected" class="card-picked" aria-hidden="true"><i class="fas fa-check"></i></span>
                </div>
                <div :class="viewMode==='grid' ? 'card-body' : 'row-info'">
                  <div :class="viewMode==='grid' ? 'card-name' : 'row-name'" :title="entryName(item)">{{ entryName(item) }}</div>
                  <div class="file-entry-subtitle">
                    <button v-if="searchAcrossFolders" type="button" class="entry-location" :tabindex="fileTabIndex(item)"
                            :title="'前往所在文件夹：' + (entryParent(item) || '根目录')"
                            @click.stop="revealEntryFolder(item)">{{ entryParent(item) || '根目录' }}</button>
                    <span v-else-if="item.__isFolder">{{ formatFolderSummary(item.folderCount, item.fileCount) }}</span>
                    <span v-else-if="viewMode==='list'" class="file-compact-details">
                      {{ formatSize(item.metadata.fileSize || 0) }} · {{ storageLabelOf(item.metadata.storageType || storageType(item.name)) }}
                    </span>
                    <span v-else>{{ formatSize(item.metadata.fileSize || 0) }}</span>
                  </div>
                </div>
              </div>
              <template v-if="viewMode==='list'">
                <span class="file-list-detail">{{ item.metadata?.TimeStamp ? formatDateTime(item.metadata.TimeStamp) : '—' }}</span>
                <span class="file-list-detail">{{ item.__isFolder ? '—' : formatSize(item.metadata.fileSize || 0) }}</span>
                <span class="file-list-detail">{{ item.__isFolder ? '—' : storageLabelOf(item.metadata.storageType || storageType(item.name)) }}</span>
              </template>
              <div :class="viewMode==='grid' ? 'card-actions' : 'row-actions'">
                <button class="act" type="button" :tabindex="fileTabIndex(item)" :aria-label="entryName(item) + '的更多操作'" aria-haspopup="menu"
                        :aria-expanded="String(fileActionOpenKey === entryKey(item))"
                        @click.stop="showFileActions(item, $event.currentTarget, $event)">
                  <i class="fas fa-ellipsis" aria-hidden="true"></i>
                </button>
              </div>
            </div>
            <div v-if="!visibleFileEntries.length" class="liquid-card empty-state" data-corner-profile="round">
              <template v-if="fileWorkspaceLoading">
                <div class="spinner-ring" aria-hidden="true"></div>
                <span role="status">正在加载文件和文件夹…</span>
              </template>
              <template v-else-if="fileWorkspaceError">
                <span role="alert">{{ fileWorkspaceError }}</span>
                <button class="btn btn--primary" type="button" @click="refresh">重试</button>
              </template>
              <template v-else-if="search.trim() || activeFilterCount">
                <i class="fas fa-magnifying-glass" aria-hidden="true"></i>
                <span>没有符合条件的项目</span>
                <button class="btn" type="button" @click="clearAllFilters">清除搜索和筛选</button>
              </template>
              <template v-else>
                <i class="fas fa-folder-open" aria-hidden="true"></i>
                <span>此文件夹为空</span>
                <button class="btn" type="button" @click="createFolder">新建文件夹</button>
              </template>
            </div>
          </div>
        </transition>
      </div>

      <div class="pager" v-if="!fileWorkspaceInitialLoading && entriesTotal > pageSize">
        <nav class="pager-pages" aria-label="文件分页">
          <button class="page-btn" aria-label="上一页" :disabled="currentPage<=1" @click="currentPage--">
            <i class="fas fa-chevron-left"></i>
          </button>
          <button class="page-btn" v-for="p in pageNumbers" :key="p"
                  :class="{active:p===currentPage}" :aria-current="p===currentPage ? 'page' : null" @click="currentPage=p">{{ p }}</button>
          <button class="page-btn" aria-label="下一页" :disabled="currentPage>=totalPages" @click="currentPage++">
            <i class="fas fa-chevron-right"></i>
          </button>
        </nav>
      </div>

    </section>
  </div>

  </section>
  <!-- /① 文件浏览（工具栏 + 工具箱 + 文件列表） -->

  <section class="section" data-section="trash" v-show="activeSection==='trash'">
    <section class="rec-page" aria-labelledby="trash-title">
      <header class="rec-bar">
        <div class="rec-bar__left">
          <button type="button" class="hdr-ghost-btn" @click="goSection('files')" title="返回文件" aria-label="返回文件">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>
          </button>
          <h2 id="trash-title" class="rec-bar__title">回收站</h2>
        </div>
        <div class="rec-bar__right">
          <button type="button" class="hdr-ghost-btn" :disabled="trashLoading || trashBusy" @click="loadTrash()" title="刷新" aria-label="刷新回收站">
            <svg class="lucide-ico" :class="{'rec-spin': trashLoading}" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>
            </svg>
          </button>
        </div>
      </header>

      <p v-if="trashBusy" class="trash-panel__hint" role="status">
        <svg class="lucide-ico lucide-ico--sm rec-spin" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
        <span>{{ trashBusyMessage }}</span>
      </p>

      <section v-if="trashPurgeResult" class="rec-notice" aria-label="本次彻底删除结果">
        <div class="rec-notice__head">
          <p role="status">
            <strong>已彻底删除 {{ trashPurgeResult.deleted }} 项</strong>
            <span v-if="trashPurgeResult.unconfirmed">，{{ trashPurgeResult.unconfirmed }} 项未确认</span>
          </p>
          <button type="button" class="cfg-reset-link" @click="trashPurgeResult = null">关闭</button>
        </div>
        <ul v-if="trashPurgeResult.details.length">
          <li v-for="detail in trashPurgeResult.details" :key="detail.key">
            <strong>{{ detail.name }}</strong>
            <p v-if="detail.error" class="transfer-error">{{ detail.error }}</p>
            <p v-if="detail.telegram" class="trash-panel__hint">{{ detail.telegram }}</p>
          </li>
        </ul>
      </section>

      <div v-if="trashError" class="rec-empty">
        <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
        <span role="alert">{{ trashError }}</span>
        <button type="button" class="rec-act rec-act--primary" :disabled="trashLoading || trashBusy" @click="loadTrash(trashLoadOffset)">重试</button>
      </div>

      <div v-if="trashItems.length" class="rec-toolbar">
        <div class="rec-toolbar__left">
          <button type="button" class="tool-btn tool-ghost-btn" :disabled="trashBusy || trashLoading" @click="toggleTrashSelection">
            {{ trashChecked.length === trashItems.length ? '取消全选' : '全选' }}
          </button>
          <span class="rec-count" aria-live="polite">
            <template v-if="trashChecked.length">已选 {{ trashChecked.length }} 项</template>
            <template v-else>{{ trashItems.length }} 项</template>
          </span>
        </div>
        <div v-if="selectedTrashItems.length" class="rec-toolbar__right" role="group" aria-label="批量操作">
          <button type="button" class="rec-act rec-act--primary"
                  :disabled="trashBusy || selectedTrashItems.some(item => item.purging || item.processing)"
                  @click="applyTrash('restore', selectedTrashItems)">恢复</button>
          <button type="button" class="rec-act rec-act--danger"
                  :disabled="trashBusy || selectedTrashItems.some(item => item.processing)"
                  @click="confirmPurge(...selectedTrashItems)">彻底删除</button>
        </div>
      </div>

      <div v-if="trashItems.length" class="view-stage">
        <ul class="vault-list" role="list" aria-label="已删除项目" :aria-busy="trashLoading || trashBusy">
          <li v-for="item in trashItems" :key="trashKey(item)" class="vault-row trash-list-row"
              :class="{selected: trashChecked.includes(trashKey(item)), 'is-menu-open': fileActionOpenKey === 'trash:' + trashKey(item)}"
              data-corner-profile="round">
            <label class="trash-row-check">
              <input class="rec-check" type="checkbox" v-model="trashChecked" :value="trashKey(item)" :disabled="trashBusy"
                     :aria-label="'选择 ' + item.name">
            </label>
            <div class="file-entry-primary">
              <div class="row-thumb" :class="{'row-thumb--folder': item.kind === 'folder'}" aria-hidden="true">
                <i :class="formatFileIcon(item.name, item.mime || item.contentType, item.kind === 'folder')"></i>
              </div>
              <div class="row-info">
                <div class="row-name" :title="item.name">{{ item.name }}</div>
                <div class="file-entry-subtitle" :title="trashOriginalFolder(item)">{{ trashOriginalFolder(item) }}</div>
                <div class="file-entry-subtitle trash-row-details">
                  <span>{{ item.kind === 'folder' ? '文件夹' : formatSize(item.size) }}</span>
                  <span v-if="item.kind !== 'folder' && item.storage">{{ item.storage === 'kv' ? 'KV' : storageLabelOf(item.storage) }}</span>
                  <span v-if="item.trashedAt">{{ formatDateTime(item.trashedAt) }}</span>
                </div>
                <span v-if="item.processing || item.purging" class="rec-badge">{{ item.purging ? '待继续删除' : '待继续处理' }}</span>
              </div>
            </div>
            <div class="row-actions">
              <button type="button" class="act" :disabled="trashBusy"
                      :aria-label="item.name + '的更多操作'" aria-haspopup="menu"
                      :aria-expanded="String(fileActionOpenKey === 'trash:' + trashKey(item))"
                      @click="showFileActions({ name: item.name, trashEntry: item }, $event.currentTarget, $event)">
                <i class="fas fa-ellipsis" aria-hidden="true"></i>
              </button>
            </div>
          </li>
        </ul>
      </div>
      <div v-else-if="!trashError" class="rec-empty">
        <template v-if="trashLoading">
          <div class="spinner-ring" aria-hidden="true"></div>
          <span role="status">正在加载…</span>
        </template>
        <template v-else>
          <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
          </svg>
          <strong>回收站为空</strong>
        </template>
      </div>

      <div v-if="trashNext !== null && !trashError" class="pager">
        <button type="button" class="rec-act" :disabled="trashLoading || trashBusy" @click="loadTrash(trashNext)">
          {{ trashLoading ? '加载中…' : '加载更多' }}
        </button>
      </div>
    </section>
  </section>

  <section class="section transfer-hub" data-section="transfers" v-show="activeSection==='transfers'">
    <section class="rec-page" aria-labelledby="transfers-title">
      <header class="transfer-overview">
        <h2 id="transfers-title" ref="transferHeading" tabindex="-1" class="rec-bar__title">传输</h2>
        <span v-if="transferActiveCount" class="transfer-overview__active">{{ transferActiveCount }} 项进行中</span>
        <p class="transfer-hint">上传、下载、移动和隔空投送。交给浏览器的下载，请在浏览器下载列表中查看是否完成。</p>
      </header>
      <div class="transfer-filters">
        <div class="transfer-filter">
          <span class="transfer-filter__label" aria-hidden="true">任务类型</span>
          <div class="kv-segment share-seg-scroll" role="group" aria-label="按传输类型筛选">
            <button v-for="kind in transferKinds" :key="kind.value" class="kv-segment__item" type="button"
                    :aria-pressed="transferKind === kind.value" @click="transferKind = kind.value">{{ kind.label }}</button>
          </div>
        </div>
        <div class="transfer-filter">
          <span class="transfer-filter__label" aria-hidden="true">任务状态</span>
          <div class="kv-segment share-seg-scroll" role="group" aria-label="按传输状态筛选">
            <button v-for="filter in transferFilters" :key="filter.value" class="kv-segment__item" type="button"
                    :aria-pressed="transferFilter === filter.value" @click="transferFilter = filter.value">{{ filter.label }}</button>
          </div>
        </div>
      </div>
      <div v-if="transferRecordsError" class="rec-toolbar transfer-history-alert">
        <span role="alert">未能读取本浏览器的上传历史，当前任务不受影响。</span>
        <button type="button" class="rec-act" @click="loadTransferRecords()">重试读取</button>
      </div>
      <div class="transfer-list-heading">
        <h3>任务列表</h3>
        <span v-if="fileWorkspaceAuth === 'ready' || visibleTransferRecords.length" class="rec-count">{{ visibleTransferRecords.length }} 项任务</span>
      </div>
      <ul v-if="visibleTransferRecords.length" class="admin-transfer-records" aria-label="传输任务">
        <li v-for="record in visibleTransferRecords" :key="record.id" class="kv-transfer-card">
          <span class="kv-transfer-card__icon" aria-hidden="true">
            <svg class="lucide-ico" viewBox="0 0 24 24">
              <path v-for="path in transferIconPaths(record.kind)" :key="path" :d="path"/>
            </svg>
          </span>
          <div class="kv-transfer-card__body">
            <strong class="kv-transfer-card__name" :title="record.name">{{ record.name }}</strong>
            <div class="kv-transfer-card__meta" :data-transfer-state="record.status">
              <span>{{ transferKindLabel(record.kind) }}</span>
              <span class="kv-transfer-card__status" :class="transferStatusClass(record.status)">{{ transferStatusLabel(record.status) }}</span>
              <i :class="formatFileIcon(record.name, null, record.isFolder)" aria-hidden="true"></i>
              <span v-if="record.bytes != null">{{ formatSize(record.bytes) }}<template v-if="record.total != null"> / {{ formatSize(record.total) }}</template></span>
              <span v-else-if="record.total != null">{{ formatSize(record.total) }}</span>
              <span v-if="record.progress != null">{{ Math.floor(record.progress) }}%</span>
              <span v-if="record.updatedAt">{{ formatDateTime(record.updatedAt) }}</span>
            </div>
            <div v-if="record.progress != null || (record.status === 'running' && record.local && !record.stale)"
                 class="admin-transfer-meter" :style="{ '--admin-transfer-progress': Number.isFinite(record.progress) ? record.progress / 100 : 0 }">
              <progress class="kv-transfer-progress admin-transfer-meter__value" :value="record.progress" max="100"
                        :aria-label="transferKindLabel(record.kind) + '进度'"></progress>
              <div class="kv-transfer-progress" aria-hidden="true">
                <div class="progress__val admin-transfer-meter__fill"></div>
              </div>
            </div>
            <p v-if="record.detail" class="kv-transfer-card__detail">{{ record.detail }}</p>
            <p v-else-if="record.stale" class="kv-transfer-card__detail">发起页面已关闭或暂未更新，无法确认最新结果。</p>
            <p v-else-if="record.local === false && ['queued','running','paused'].includes(record.status)" class="kv-transfer-card__detail">此任务在其他页面进行，请回到发起页面操作。</p>
            <p v-if="record.legacyInfo" class="kv-transfer-card__detail">{{ record.legacyInfo }}</p>
          </div>
          <div v-if="record.canPause || record.canResume || record.canCancel || record.canRetry || record.retryLegacy" class="kv-transfer-card__actions transfer-task-actions">
            <button v-if="record.canPause" type="button" class="btn btn--sm" :aria-label="'暂停 ' + record.name" @click="runTransferAction('pause',record.id)">暂停</button>
            <button v-if="record.canResume" type="button" class="btn btn--sm" :aria-label="'继续 ' + record.name" @click="runTransferAction('resume',record.id)">继续</button>
            <button v-if="record.canCancel" type="button" class="btn btn--ghost btn--sm" :aria-label="'取消 ' + record.name" @click="runTransferAction('cancel',record.id)">取消</button>
            <button v-if="record.canRetry" type="button" class="btn btn--sm" :aria-label="'重试 ' + record.name" @click="runTransferAction('retry',record.id)">重试</button>
            <a v-else-if="record.retryLegacy" class="btn btn--sm" :aria-label="'重新选择并上传 ' + record.name"
               :href="'/upload?retry=' + encodeURIComponent(record.id)">重新选择文件</a>
          </div>
        </li>
      </ul>
      <div v-else-if="fileWorkspaceAuth === 'checking' || fileWorkspaceAuth === 'pending'" class="rec-empty">正在读取任务…</div>
      <div v-else-if="fileWorkspaceAuth === 'failed'" class="rec-empty">
        <strong>未能验证后台登录状态</strong>
        <button type="button" class="rec-act" @click="initializeFileWorkspace()">重试</button>
      </div>
      <div v-else class="rec-empty">
        <span class="transfer-empty-mark" aria-hidden="true">
          <svg class="lucide-ico" viewBox="0 0 24 24"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4"/></svg>
        </span>
        <strong>{{ transferFilter === 'all' && transferKind === 'all' ? '暂无传输任务' : '没有符合条件的任务' }}</strong>
        <span v-if="transferFilter === 'all' && transferKind === 'all'">从文件列表开始下载、上传或移动后，可在这里查看进度。</span>
        <button v-else type="button" class="rec-act" @click="transferFilter = transferKind = 'all'">查看全部</button>
      </div>
    </section>
  </section>

  <!-- ② 分享管理 -->
  <section class="section" data-section="shares" v-show="activeSection==='shares'">
    <!-- ===== 分享管理 ===== -->
    <section class="rec-page" aria-labelledby="shares-title">
      <header class="rec-bar">
        <div class="rec-bar__left">
          <h2 id="shares-title" class="rec-bar__title">分享管理</h2>
        </div>
        <div class="rec-bar__right">
          <button type="button" class="hdr-ghost-btn"
                  :disabled="shareTab === 'collect' ? (!collectAdmin.authReady || collectAdmin.loginRequired || collectAdmin.linksLoading || collectAdmin.entriesLoading) : shareTab === 'files' ? sharesLoading : shareBundlesLoading"
                  @click="shareTab === 'collect' ? refreshCollectPanel() : shareTab === 'files' ? loadShares() : loadShareBundles()"
                  title="刷新" aria-label="刷新分享列表">
            <svg class="lucide-ico" :class="{'rec-spin': shareTab === 'collect' ? (collectAdmin.linksLoading || collectAdmin.entriesLoading) : shareTab === 'files' ? sharesLoading : shareBundlesLoading}" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>
            </svg>
          </button>
        </div>
      </header>

      <div v-if="shareTab !== 'collect'" class="toolbar-top">
        <div class="search-box">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
          </svg>
          <input v-if="shareTab === 'files'" type="search" v-model="shareSearch"
                 placeholder="搜索文件名或短链" aria-label="搜索文件名或短链">
          <input v-else type="search" v-model="shareBundleSearch"
                 placeholder="搜索目录路径、标题或短链" aria-label="搜索目录路径、标题或短链">
        </div>
      </div>

      <div class="share-controls">
        <div class="kv-segment" role="tablist" aria-label="分享类型" @keydown="handleShareTabsKey">
          <button type="button" class="kv-segment__item" :class="{'is-active': shareTab==='files'}"
                  id="share-tab-files" role="tab" data-share-tab="files" aria-controls="share-panel-files" :tabindex="shareTab==='files' ? 0 : -1" :aria-selected="String(shareTab==='files')"
                  @click="switchShareTab('files')">
            <span>文件分享</span>
            <span class="kv-segment__count">{{ sharesLoaded ? shares.length : '—' }}</span>
          </button>
          <button type="button" class="kv-segment__item" :class="{'is-active': shareTab==='bundles'}"
                  id="share-tab-bundles" role="tab" data-share-tab="bundles" aria-controls="share-panel-bundles" :tabindex="shareTab==='bundles' ? 0 : -1" :aria-selected="String(shareTab==='bundles')"
                  @click="switchShareTab('bundles')">
            <span>合集 / 目录</span>
            <span class="kv-segment__count">{{ shareBundlesLoaded ? shareBundles.length : '—' }}</span>
          </button>
          <button type="button" class="kv-segment__item" :class="{'is-active': shareTab==='collect'}"
                  id="share-tab-collect" role="tab" data-share-tab="collect" aria-controls="share-panel-collect"
                  :tabindex="shareTab==='collect' ? 0 : -1" :aria-selected="String(shareTab==='collect')"
                  @click="switchShareTab('collect')">收文件链接</button>
        </div>

        <div v-if="shareTab === 'files'" class="kv-segment share-seg-scroll" role="group" aria-label="按分享状态筛选">
          <button type="button" v-for="f in shareFilters" :key="f.value"
                  class="kv-segment__item" :class="{'is-active': shareFilter === f.value}"
                  :aria-pressed="String(shareFilter === f.value)"
                  @click="shareFilter = f.value">
            <span>{{ f.label }}</span>
            <span class="kv-segment__count" v-if="shareFilterCounts[f.value]">{{ shareFilterCounts[f.value] }}</span>
          </button>
        </div>
        <span v-else-if="shareTab === 'bundles' && shareBundlesLoaded" class="rec-count" aria-live="polite">{{ filteredShareBundles.length }} 项</span>
      </div>

      <section v-if="shareTab === 'files'" id="share-panel-files" role="tabpanel" aria-labelledby="share-tab-files" tabindex="0">
        <transition name="fade" mode="out-in">
          <div role="status" v-if="!sharesLoaded && !sharesReadError" class="rec-empty" key="loading">
            <div class="spinner-ring" aria-hidden="true"></div>
            <span role="status">正在加载…</span>
          </div>
          <div v-else-if="sharesReadError && !shares.length" class="rec-empty" key="shares-error" role="alert">
            <span>文件分享读取失败：{{ sharesReadError }}</span>
            <button type="button" class="btn btn--sm" @click="loadShares">重试</button>
          </div>
          <div v-else-if="!shares.length" class="rec-empty" key="empty">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
              <line x1="8.59" x2="15.42" y1="13.51" y2="17.49"/><line x1="15.41" x2="8.59" y1="6.51" y2="10.49"/>
            </svg>
            <strong>暂无文件分享</strong>
            <span>在「文件」页点击任意文件的分享即可创建外链</span>
          </div>
          <div v-else-if="!filteredShares.length" class="rec-empty" key="nofilter">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
            </svg>
            <strong>没有匹配的分享</strong>
            <button type="button" class="rec-act" @click="shareFilter = 'all'; shareSearch = ''">清除筛选</button>
          </div>
          <component :is="shareListWrap" v-else class="rec-group" key="list" :name="shareListLean ? undefined : 'list'" :tag="shareListLean ? undefined : 'div'">
            <div class="rec-row" v-for="s in filteredShares" :key="s.kvKey" :class="{'is-muted': !s.active}">
              <div class="rec-row__main">
                <div class="rec-ico" aria-hidden="true">
                  <i :class="formatFileIcon(s.fileName, s.mime || s.contentType)"></i>
                </div>
                <div class="rec-body">
                  <div class="rec-row__head">
                    <div class="rec-name" :title="s.fileName">{{ s.fileName }}</div>
                    <span class="rec-tag" v-if="s.shareTitle" :title="s.shareTitle">{{ s.shareTitle }}</span>
                  </div>
                  <div class="rec-meta">
                    <span class="rec-slug">{{ s.shareSlug ? '/s/' + s.shareSlug : '自动短链' }}</span>
                    <span class="rec-meta__dot" aria-hidden="true">·</span>
                    <span>{{ formatShareSize(s.fileSize) }}</span>
                    <span class="rec-meta__dot" aria-hidden="true">·</span>
                    <span>{{ formatShareExpiry(s) }}</span>
                    <span class="rec-meta__dot" aria-hidden="true">·</span>
                    <span>{{ s.storageType }}</span>
                    <template v-if="s.createdAt">
                      <span class="rec-meta__dot" aria-hidden="true">·</span>
                      <span>{{ formatTokenTime(s.createdAt) }}</span>
                    </template>
                    <span class="rec-badge rec-badge--lock" v-if="s.passwordProtected">
                      <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true">
                        <rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                      </svg>
                      <span>密码</span>
                    </span>
                    <span class="rec-badge rec-badge--warn" v-if="s.expired">已过期</span>
                  </div>
                </div>
              </div>
              <div class="rec-actions">
                <button type="button" class="share-icon-btn" @click="editShareFromPanel(s)" title="修改分享" aria-label="修改分享">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="copyShareLink(s)" title="复制分享链接" aria-label="复制分享链接">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="showShareQr(shareFullUrl(s), s.shareTitle || s.fileName)" title="二维码" aria-label="二维码">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/>
                    <path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/>
                    <path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="openSharePage(s)" title="打开分享页" aria-label="打开分享页">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn share-icon-btn--danger" @click="revokeShareFromPanel(s)" title="取消分享" aria-label="取消分享">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>
                  </svg>
                </button>
              </div>
            </div>
          </component>
        </transition>
      </section>

      <section v-else-if="shareTab === 'bundles'" id="share-panel-bundles" role="tabpanel" aria-labelledby="share-tab-bundles" tabindex="0">
        <transition name="fade" mode="out-in">
          <div role="status" v-if="!shareBundlesLoaded && !shareBundlesReadError" class="rec-empty" key="bloading">
            <div class="spinner-ring" aria-hidden="true"></div>
            <span role="status">正在加载…</span>
          </div>
          <div v-else-if="shareBundlesReadError && !shareBundles.length" class="rec-empty" key="shareBundles-error" role="alert">
            <span>合集分享读取失败：{{ shareBundlesReadError }}</span>
            <button type="button" class="btn btn--sm" @click="loadShareBundles">重试</button>
          </div>
          <div v-else-if="!shareBundles.length" class="rec-empty" key="bempty">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/>
              <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>
            </svg>
            <strong>暂无合集或目录分享</strong>
            <span>在「文件」页多选文件或直接分享文件夹即可创建</span>
          </div>
          <div v-else-if="!filteredShareBundles.length" class="rec-empty" key="bnofilter">
            <svg class="lucide-ico" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
            </svg>
            <strong>没有匹配的分享</strong>
            <button type="button" class="rec-act" @click="shareBundleSearch = ''">清除搜索</button>
          </div>
          <component :is="bundleListWrap" v-else class="rec-group" key="blist" :name="bundleListLean ? undefined : 'list'" :tag="bundleListLean ? undefined : 'div'">
            <div class="rec-row" v-for="b in filteredShareBundles" :key="b.slug" :class="{'is-muted': !b.active}">
              <div class="rec-row__main">
                <div class="rec-ico" :class="{'rec-ico--folder': b.folderShare}" aria-hidden="true">
                  <i v-if="b.folderShare" :class="formatFileIcon(b.folderPath, null, true)"></i>
                  <svg v-else class="lucide-ico" viewBox="0 0 24 24">
                    <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/>
                    <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>
                  </svg>
                </div>
                <div class="rec-body">
                  <div class="rec-row__head">
                    <div class="rec-name" :title="b.folderShare ? b.folderPath : (b.files[0] && b.files[0].fileName)">
                      {{ b.folderShare ? (b.folderPath || '根目录') : ((b.files[0] && b.files[0].fileName) || ('合集 ' + b.slug)) }}
                    </div>
                    <span class="rec-tag" v-if="b.title" :title="b.title">{{ b.title }}</span>
                  </div>
                  <div class="rec-meta">
                    <span>{{ b.fileCount }} 个文件</span>
                    <span class="rec-meta__dot" aria-hidden="true">·</span>
                    <span>{{ bundleExpiryText(b) }}</span>
                    <template v-if="b.createdAt">
                      <span class="rec-meta__dot" aria-hidden="true">·</span>
                      <span>{{ formatTokenTime(b.createdAt) }}</span>
                    </template>
                    <span class="rec-badge" v-if="b.folderShare">实时</span>
                    <span class="rec-badge" v-if="b.folderShare && b.includeSubfolders">含子目录</span>
                    <span class="rec-badge rec-badge--lock" v-if="b.passwordProtected">
                      <svg class="lucide-ico lucide-ico--xs" viewBox="0 0 24 24" aria-hidden="true">
                        <rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                      </svg>
                      <span>密码</span>
                    </span>
                    <span class="rec-badge rec-badge--warn" v-if="b.expired">已过期</span>
                  </div>
                </div>
              </div>
              <div class="rec-actions">
                <button type="button" class="share-icon-btn" @click="editBundleFromPanel(b)" title="修改分享" aria-label="修改分享">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="copyBundleLink(b)" title="复制分享链接" aria-label="复制分享链接">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="showShareQr(bundleFullUrl(b), b.title || (b.folderShare ? b.folderPath : b.slug))" title="二维码" aria-label="二维码">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/>
                    <path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/>
                    <path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn" @click="openBundlePage(b)" title="打开分享页" aria-label="打开分享页">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                  </svg>
                </button>
                <button type="button" class="share-icon-btn share-icon-btn--danger" @click="revokeShareBundle(b)" title="取消分享" aria-label="取消分享">
                  <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>
                  </svg>
                </button>
              </div>
            </div>
          </component>
        </transition>
      </section>

      <section v-else id="share-panel-collect" class="rec-page collect-manage" role="tabpanel" aria-labelledby="share-tab-collect" tabindex="0">
        <div class="rec-toolbar">
          <div class="rec-toolbar__left">
            <p class="collect-manage__intro">发一个链接让别人上传文件。访客不能浏览目录，文件由你审核后再接收。</p>
          </div>
          <div class="rec-toolbar__right">
            <button type="button" class="rec-act" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired || !collectAdmin.loaded" @click="cleanupCollectEntries">重试清理</button>
            <button type="button" class="rec-act rec-act--primary" :disabled="collectAdmin.loginRequired || !collectAdmin.authReady" @click="openCollectForm">
              <i class="fas fa-plus" aria-hidden="true"></i><span>新建收件链接</span>
            </button>
          </div>
        </div>

        <p v-if="collectAdmin.error" class="dialog-error" role="alert">{{ collectAdmin.error }}</p>
        <div v-if="collectAdmin.loginRequired" class="rec-notice" role="status">
          <span>登录已过期。重新登录后会回到此处。</span>
          <div><a class="rec-act rec-act--primary" :href="collectAdmin.loginHref">重新登录</a></div>
        </div>

        <form v-if="collectAdmin.formOpen" class="cfg-group collect-manage__form" @submit.prevent="submitCollectLink">
          <header class="rec-bar">
            <h3 class="rec-bar__title">新建收件链接</h3>
            <button type="button" class="rec-act" :disabled="collectAdmin.busy === 'create'" @click="collectAdmin.formOpen = false; clearCollectSecret()">收起</button>
          </header>
          <div class="collect-manage__fields">
            <label class="field-col">
              <span class="field-label">收件标题</span>
              <input ref="collectTitle" v-model="collectAdmin.draft.title" class="dialog-input mb0" required maxlength="80" placeholder="例如：十二月活动照片">
            </label>
            <label class="field-col">
              <span class="field-label">目标目录</span>
              <input v-model="collectAdmin.draft.folderPath" class="dialog-input mb0" maxlength="512" placeholder="留空表示根目录">
            </label>
            <label class="field-col collect-manage__wide">
              <span class="field-label">本链接收件存储（创建后不可更改）</span>
              <select v-model="collectAdmin.draft.storage" class="dialog-input mb0" @change="collectAdmin.storageEdited = true">
                <option value="telegram">Telegram · 复用现有 Bot 和私有会话</option>
                <option value="r2">Cloudflare R2 · 需私有桶</option>
              </select>
            </label>
          </div>
          <div class="collect-manage__limits">
            <label class="field-col"><span class="field-label">有效期（天）</span><input v-model.number="collectAdmin.draft.days" class="dialog-input mb0" type="number" min="1" max="30" required></label>
            <label class="field-col"><span class="field-label">总文件数</span><input v-model.number="collectAdmin.draft.maxFiles" class="dialog-input mb0" type="number" min="1" max="500" required></label>
            <label class="field-col"><span class="field-label">单文件上限（MiB）</span><input v-model.number="collectAdmin.draft.fileMiB" class="dialog-input mb0" type="number" min="1" max="2048" required></label>
            <label class="field-col"><span class="field-label">总容量（MiB）</span><input v-model.number="collectAdmin.draft.totalMiB" class="dialog-input mb0" type="number" min="1" max="4096" required></label>
          </div>
          <div class="rec-toolbar">
            <p class="dialog-hint">单文件最高 2 GiB（2048 MiB）。</p>
            <button type="submit" class="rec-act rec-act--primary" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired || !collectAdmin.loaded">
              {{ collectAdmin.busy === 'create' ? '正在创建…' : '创建收件链接' }}
            </button>
          </div>
        </form>

        <div v-if="collectAdmin.secret" class="rec-notice collect-manage__receipt" aria-labelledby="collect-secret-label">
          <label class="field-col">
            <span id="collect-secret-label" class="field-label">此链接只显示一次，请复制后发给投递人</span>
            <input ref="collectSecret" class="dialog-input mb0" :value="collectAdmin.secret" readonly autocomplete="off" spellcheck="false">
          </label>
          <div class="rec-actions">
            <button type="button" class="rec-act" @click="clearCollectSecret">隐藏链接</button>
            <button type="button" class="rec-act rec-act--primary" @click="copyCollectSecret">复制链接</button>
          </div>
        </div>

        <div class="rec-bar"><h3 class="rec-bar__title">收件链接</h3></div>
        <div v-if="collectAdmin.linksError" class="rec-notice" role="alert">
          <span>{{ collectAdmin.linksError }}</span>
          <div v-if="!collectAdmin.loginRequired"><button type="button" class="rec-act" @click="loadCollectLinks()">重新加载</button></div>
        </div>
        <div v-if="collectAdmin.linksLoading && !collectAdmin.links.length" class="rec-empty" role="status">
          <div class="spinner-ring" aria-hidden="true"></div><span>正在加载收件链接…</span>
        </div>
        <div v-else-if="collectAdmin.loaded && !collectAdmin.linksError && !collectAdmin.links.length" class="rec-empty">
          <i class="fas fa-link" aria-hidden="true"></i>
          <strong>还没有收件链接</strong><span>创建一个链接，就可以收作业、照片和其他文件。</span>
        </div>
        <ul v-if="collectAdmin.links.length" class="rec-group" aria-label="收件链接列表" :aria-busy="collectAdmin.linksLoading">
          <li v-for="link in collectAdmin.links" :key="link.id" class="rec-row" :class="{'is-selected': collectAdmin.inbox?.id === link.id}">
            <div class="rec-row__main">
              <div class="rec-ico" aria-hidden="true"><i class="fas fa-link"></i></div>
              <div class="rec-body">
                <div class="rec-name" :title="link.title">{{ link.title }}</div>
                <div class="rec-meta">
                  <span class="rec-badge" :class="{'rec-badge--warn': collectLinkStatus(link) !== '收件中'}">{{ collectLinkStatus(link) }}</span>
                  <span :title="link.folder_path">{{ link.folder_path || '根目录' }}</span>
                  <span>{{ collectStorageLabel(link.backend) }}</span>
                  <span>截止 {{ formatTokenTime(link.expires_at) }}</span>
                </div>
              </div>
            </div>
            <div class="rec-actions collect-manage__actions">
              <button type="button" class="rec-act" @click="openCollectInbox(link)" :disabled="collectAdmin.loginRequired">查看收件</button>
              <button v-if="collectLinkStatus(link) === '收件中'" type="button" class="rec-act rec-act--danger" @click="revokeCollectLink(link)" :disabled="!!collectAdmin.busy || collectAdmin.linksLoading || collectAdmin.loginRequired">撤销</button>
            </div>
          </li>
        </ul>
        <div v-if="collectAdmin.hasMoreLinks" class="rec-toolbar">
          <button type="button" class="rec-act" :disabled="collectAdmin.linksLoading" @click="loadCollectLinks(true)">加载更多链接</button>
        </div>

        <section v-if="collectAdmin.inbox" class="rec-page" aria-labelledby="collect-inbox-title">
          <header class="rec-bar">
            <div class="rec-bar__left"><h3 id="collect-inbox-title" ref="collectInboxHead" class="rec-bar__title" tabindex="-1">{{ collectAdmin.inbox.title }} · 收件记录</h3></div>
            <button type="button" class="rec-act" @click="closeCollectInbox">关闭收件记录</button>
          </header>
          <p class="collect-manage__intro">先下载检查再接收。接收到目录后，遵循原有的分享设置。</p>
          <div v-if="collectAdmin.entriesError" class="rec-notice" role="alert">
            <span>{{ collectAdmin.entriesError }}</span>
            <div v-if="!collectAdmin.loginRequired"><button type="button" class="rec-act" @click="loadCollectEntries()">重新加载</button></div>
          </div>
          <div v-if="collectAdmin.entriesLoading && !collectAdmin.entries.length" class="rec-empty" role="status"><span>正在加载收件…</span></div>
          <div v-else-if="!collectAdmin.entries.length && !collectAdmin.entriesError" class="rec-empty"><strong>这个链接还没有收件</strong></div>
          <ul v-if="collectAdmin.entries.length" class="rec-group" aria-label="收件记录列表" :aria-busy="collectAdmin.entriesLoading">
            <li v-for="entry in collectAdmin.entries" :key="entry.id" class="rec-row">
              <div class="rec-row__main">
                <div class="rec-ico" aria-hidden="true"><i :class="formatFileIcon(entry.name, entry.mime || entry.contentType)"></i></div>
                <div class="rec-body">
                  <div class="rec-name" :title="entry.name">{{ entry.name }}</div>
                  <div class="rec-meta"><span class="rec-badge">{{ collectEntryStatus(entry) }}</span><span>{{ formatShareSize(entry.bytes) }}</span></div>
                </div>
              </div>
              <div class="rec-actions collect-manage__actions">
                <template v-if="entry.state === 'received'">
                  <button class="rec-act" type="button" @click="downloadCollectEntry(entry)">下载检查</button>
                  <button type="button" class="rec-act rec-act--primary" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired" @click="collectEntryAction('accept', entry)">接收到目录</button>
                  <button type="button" class="rec-act rec-act--danger" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired" @click="collectEntryAction('reject', entry)">拒收并清理</button>
                </template>
                <template v-if="collectCanLocate(entry)">
                  <button type="button" class="rec-act" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired" @click="showCollectLocators(entry)">查看 Telegram 定位名</button>
                  <button v-if="entry.state === 'mp_open'" type="button" class="rec-act rec-act--danger" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired" @click="collectEntryAction('stop-telegram', entry)">停止投递</button>
                  <button v-else type="button" class="rec-act" :disabled="!!collectAdmin.busy || collectAdmin.loginRequired" @click="collectEntryAction('confirm-telegram-cleanup', entry)">确认手动清理</button>
                </template>
              </div>
            </li>
          </ul>
          <div v-if="collectAdmin.locators" class="rec-notice">
            <div class="rec-notice__head"><strong>Telegram 定位名</strong><button type="button" class="rec-act" @click="collectAdmin.locators = null">收起</button></div>
            <pre v-if="collectAdmin.locators.length" class="collect-manage__locators">{{ collectAdmin.locators.map(item => item.name).join('\\n') }}</pre>
            <p v-else>暂无待核对的 Telegram 消息。</p>
          </div>
          <div v-if="collectAdmin.hasMoreEntries" class="rec-toolbar">
            <button type="button" class="rec-act" :disabled="collectAdmin.entriesLoading" @click="loadCollectEntries(true)">加载更多收件</button>
          </div>
        </section>

        <details class="cfg-group collect-manage__preferences">
          <summary class="cfg-row cfg-row--btn">
            <span class="cfg-row__meta"><strong>默认收件存储</strong><span>只对以后创建的链接生效。</span></span>
            <span class="cfg-row__val">{{ collectStorageLabel(collectAdmin.savedDefault) }}</span>
            <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
          </summary>
          <form class="collect-manage__form" @submit.prevent="saveCollectDefault">
            <label class="field-col">
              <span class="field-label">新链接的默认存储</span>
              <select v-model="collectAdmin.defaultStorage" class="dialog-input mb0">
                <option value="telegram">Telegram</option><option value="r2">私有 R2</option>
              </select>
            </label>
            <div class="rec-toolbar">
              <p v-if="collectAdmin.backends" class="dialog-hint">
                {{ collectAdmin.backends.telegram ? '已有 Telegram 配置。' : 'Telegram 未配置。' }}
                {{ collectAdmin.backends.r2 ? '已绑定 R2。' : 'R2 未绑定。' }}
              </p>
              <button type="submit" class="rec-act rec-act--primary" :disabled="collectAdmin.defaultStorage === collectAdmin.savedDefault || !!collectAdmin.busy || collectAdmin.loginRequired || !collectAdmin.loaded">保存默认存储</button>
            </div>
          </form>
        </details>
      </section>

    </section>


  </section>

  <!-- ③ 系统设置 -->
  <section class="section" data-section="system" v-show="activeSection==='system'">
  <p v-if="fileWorkspaceAuth==='failed'" role="alert">{{ workspaceAuthMessage }} <button type="button" class="cfg-reset-link" @click="initializeFileWorkspace()">重试</button></p>
  <p v-else-if="fileWorkspaceAuth!=='ready'" role="status">正在确认登录状态…</p>
  <template v-else>
    <section class="cfg-section" v-if="!settingsGroup" aria-labelledby="settings-overview-title">
      <div class="cfg-group-head"><h2 id="settings-overview-title" class="cfg-group-title" tabindex="-1">设置</h2></div>
      <div class="cfg-group">
        <a class="cfg-row cfg-row--btn settings-group-link" v-for="g in settingsGroups" :key="g.id"
           :href="settingsHref(g.id)" @click.exact.prevent="openSettingsGroup(g.id)">
          <span class="cfg-row__meta"><strong>{{ g.title }}</strong><span>{{ g.hint }}</span></span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </a>
      </div>
    </section>
    <div class="cfg-group-head" v-else>
      <h2 id="settings-detail-title" tabindex="-1" class="cfg-group-title">{{ settingsGroups.find(g => g.id===settingsGroup)?.title }}</h2>
      <a class="cfg-reset-link" :href="settingsHref('')" @click.exact.prevent="openSettingsGroup('')">返回全部设置</a>
    </div>
    <p class="cfg-alert" v-if="groupFailed" role="alert">部分设置未能读取。<button class="cfg-reset-link" type="button" @click="enterSettingsGroup">重新读取</button></p>
    <p v-else-if="settingsGroup && !groupReady && settingsLoadState.settings.hintVisible" role="status">正在读取设置…</p>
  </template>
  <template v-if="settingsGroup==='device' && groupReady">
  <div class="cfg-group">
    <button type="button" class="cfg-row cfg-row--btn" @click="toggleTheme()"><span class="cfg-row__meta"><strong>外观主题</strong></span><span class="cfg-row__val">{{ currentTheme==='dark' ? '深色' : '浅色' }}</span></button>
    <div class="cfg-row cfg-row--picker" :class="{'is-picker-open':openMenu==='picker:deviceNode'}" @click.stop="toggleCfgPicker('picker:deviceNode',$event.currentTarget)">
      <span class="cfg-row__meta"><strong>上传台默认节点</strong><span>只影响本机；上传时仍可单独选择</span></span>
      <button type="button" class="cfg-picker-val" aria-label="上传台默认节点" aria-haspopup="listbox" :aria-expanded="String(openMenu==='picker:deviceNode')">{{ deviceNodes.find(n => n.id===devicePrefs.storageMode)?.label || (devicePrefs.storageMode ? '原选项不可用' : '使用可用节点') }}</button>
      <transition name="cfg-pop"><div v-if="openMenu==='picker:deviceNode'" class="cfg-popover" :class="{'is-up':menuUp}" role="listbox" aria-label="上传台默认节点" @click.stop>
        <button type="button" role="option" class="cfg-popover__opt" :aria-selected="String(!devicePrefs.storageMode)" @click="writeDevicePref('storageMode','')">使用可用节点</button>
        <button type="button" role="option" class="cfg-popover__opt" v-for="n in deviceNodes" :key="n.id" :aria-selected="String(devicePrefs.storageMode===n.id)" @click="writeDevicePref('storageMode',n.id)">{{ n.label }}</button>
      </div></transition>
    </div>
    <label v-for="o in [{key:'parallelUpload',label:'并行上传'},{key:'overflowFallback',label:'超限自动回落'},{key:'liveEngine',label:'灵动引擎'}]" :key="o.key" class="cfg-row cfg-row--switch">
      <span class="cfg-row__meta"><strong>{{ o.label }}</strong></span>
      <span class="switch"><input type="checkbox" role="switch" :aria-label="o.label" :checked="devicePrefs[o.key]" @change="writeDevicePref(o.key,$event.target.checked)"><span class="switch__track"></span><span class="switch__thumb"></span></span>
    </label>
  </div>
  </template>
  <template v-if="settingsGroup==='maintenance' && groupReady">
  <section class="cfg-section" aria-labelledby="deployment-version-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="deployment-version-title">版本更新
        <q-tip v-if="activeSection === 'system'" glyph="?">
          <template v-if="!deploymentVersionFailed && deploymentVersion?.status === 'update'">
            1. 查看变更，升级前备份 D1 和 KV。<br>
            2. 在 Cloudflare 所连接的 GitHub 仓库，把 <code>{{ deploymentVersion.current.branch }}</code> 同步到上游同名分支。不用切换分支。<br>
            3. 等 Cloudflare Pages 重新部署，再在这里核对提交号。
          </template>
          <template v-else-if="!deploymentVersionFailed && deploymentVersion?.status === 'unknown'">
            Cloudflare Pages Git 部署可把「构建命令」设为 <code>npm run build</code>，保持输出为项目根目录，重新部署后即可识别。直接上传没有 Git 构建信息时，可在 Cloudflare 的部署记录核对提交。
          </template>
          <template v-else-if="!deploymentVersionFailed && deploymentVersion?.status === 'unsupported'">
            仅自动检查 <code>main</code> 和 <code>dev</code>，不会把其他分支当成稳定版。
          </template>
          <template v-else-if="!deploymentVersionFailed && ['ahead', 'diverged', 'unrelated'].includes(deploymentVersion?.status)">
            当前部署和上游不能直接同步。先在 GitHub 核对分支与本地修改，不要强制覆盖。
          </template>
          <template v-else>比较当前部署和官方同名分支的提交，只检查，不会自动更新。</template>
        </q-tip>
      </h2>
      <div class="cfg-group-ops">
        <a v-if="!deploymentVersionFailed && deploymentVersionCompareLink" class="cfg-reset-link"
          :href="deploymentVersionCompareLink" target="_blank" rel="noopener noreferrer">{{ deploymentVersion?.status === 'update' ? '查看变更' : '对比提交' }}</a>
        <button type="button" class="cfg-reset-link" :disabled="deploymentVersionBusy || !deploymentVersionReady"
          @click="loadDeploymentVersion(true)">检查更新</button>
      </div>
    </div>
    <div class="cfg-group" :aria-busy="String(deploymentVersionBusy)">
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>当前部署</strong><span>{{ deploymentVersionChannel }}</span></div>
        <code v-if="deploymentVersion?.current" class="cfg-row__val"
          :title="deploymentVersion.current.commit" :aria-label="'提交 ' + deploymentVersion.current.commit">{{ deploymentVersion.current.commit.slice(0, 12) }}</code>
        <span v-else class="cfg-row__val">—</span>
      </div>
      <div v-if="deploymentVersion?.upstream" class="cfg-row">
        <div class="cfg-row__meta"><strong>上游 {{ deploymentVersion.current.branch }}</strong></div>
        <code class="cfg-row__val" :title="deploymentVersion.upstream.commit"
          :aria-label="'提交 ' + deploymentVersion.upstream.commit">{{ deploymentVersion.upstream.commit.slice(0, 12) }}</code>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta">
          <strong>更新状态</strong>
          <span v-if="deploymentVersion?.checkedAt">上次检查：{{ new Date(deploymentVersion.checkedAt).toLocaleString() }}</span>
        </div>
        <span role="status" class="cfg-pill cfg-pill--wrap"
          :class="{ 'cfg-pill--custom': !deploymentVersionFailed && deploymentVersion?.status === 'update' }">{{ deploymentVersionState }}</span>
      </div>
    </div>
  </section>
  <section class="cfg-section database-status" aria-labelledby="database-status-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="database-status-title">数据库状态</h2>
      <div class="cfg-group-ops">
        <button type="button" class="cfg-reset-link" :disabled="d1UpgradeBusy" @click="checkD1Upgrade()">刷新</button>
      </div>
    </div>
    <div class="cfg-group">
      <div class="cfg-row" role="status">
        <div class="cfg-row__meta"><strong>运行模式</strong></div>
        <span class="cfg-row__val database-status__mode">{{ d1UpgradeTitle }}</span>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>D1</strong></div>
        <span class="cfg-row__val">{{ d1UpgradeD1Label }}</span>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>KV</strong></div>
        <span class="cfg-row__val">{{ d1UpgradeKvLabel }}</span>
      </div>
      <div v-if="showLegacyWriteSetting" class="cfg-row cfg-row--switch" :class="{'is-settings-entering': settingsLoadState.settings.entering}">
        <div class="cfg-row__meta"><strong id="legacy-write-title">KV + D1 双写备份</strong></div>
        <div class="cfg-row__ctrl">
          <span v-if="storageSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
          <button v-else-if="cfgSaveFailed.storage && storageDirty" type="button" class="cfg-reset-link"
                  :disabled="d1UpgradeBusy" @click="flushAutoSave('storage')">重试保存</button>
          <button v-else-if="storageSource === 'kv'" type="button" class="cfg-reset-link"
                  :disabled="d1UpgradeBusy" @click="resetStorageSettings">恢复默认</button>
          <label class="switch">
            <input type="checkbox" role="switch" aria-labelledby="legacy-write-title"
                   v-model="storageForm.writeKvLegacy" :disabled="d1UpgradeBusy || storageSaving"
                   @change="flushAutoSave('storage')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
    </div>
    <ul v-if="d1Upgrade?.phase === 'review'" class="database-status__issues">
      <li v-for="(count, kind) in d1Upgrade.conflicts" :key="kind">{{ d1UpgradeIssue(kind) }}（{{ count }}）</li>
    </ul>
    <details v-if="d1UpgradeLocatorRows.length" class="database-status__locators">
      <summary>查看定位编号（抽样）</summary>
      <p>在 Cloudflare 的原 KV 命名空间，以候选记录的完整键名比对编号。比对只在本机进行，不上传键名或内容。</p>
      <ul>
        <li v-for="item in d1UpgradeLocatorRows" :key="item.kind + ':' + item.locator">
          <code>{{ item.locator }}</code> {{ d1UpgradeLocatorLabel(item) }}
        </li>
      </ul>
      <form class="database-status__match" @submit.prevent="matchD1UpgradeLocator">
        <label for="d1-locator-key">候选 KV 键名</label>
        <input id="d1-locator-key" ref="d1LocatorKey" class="cfg-input"
          type="password" autocomplete="off" maxlength="512" spellcheck="false" required>
        <button type="submit" class="btn btn--sm">比对</button>
      </form>
      <p v-if="d1UpgradeLocatorResult" role="status">{{ d1UpgradeLocatorResult }}</p>
    </details>
    <div v-if="['idle','checking','review'].includes(d1Upgrade?.phase) || (d1Upgrade?.phase === 'ready' && (d1Upgrade.cleanup?.phase !== 'done' || d1Upgrade.cleanup?.retained > 0))" class="cfg-actions">
      <button type="button" class="btn btn--sm" :disabled="d1UpgradeBusy"
        v-if="d1Upgrade.phase === 'idle' || d1Upgrade.phase === 'review'"
        @click="startD1Upgrade">{{ d1Upgrade.phase === 'review' ? '重新开始迁移' : '开始一次性迁移' }}</button>
      <template v-if="d1Upgrade.phase === 'checking'">
        <button type="button" class="btn btn--sm" :disabled="d1UpgradeBusy"
          @click="checkD1Upgrade({ action: 'continue' })">继续迁移</button>
        <button v-if="d1Upgrade.canPause" type="button" class="btn btn--sm" :disabled="d1UpgradeBusy"
          @click="checkD1Upgrade({ action: 'pause' })">暂停迁移</button>
      </template>
      <button v-if="d1Upgrade.phase === 'ready'" type="button" class="btn btn--sm" :disabled="d1UpgradeBusy"
        @click="startD1Cleanup">{{ d1Upgrade.cleanup?.phase === 'done' ? '重新检查保留项' : ['running', 'paused'].includes(d1Upgrade.cleanup?.phase) ? '继续清理旧 KV 数据' : '清理旧 KV 数据' }}</button>
    </div>
  </section>

  <section class="cfg-section" aria-labelledby="consistency-title">
    <div class="cfg-group-head">
      <h2 ref="consistencyHeading" class="cfg-group-title" tabindex="-1"><span id="consistency-title">数据一致性检查</span>
        <q-tip v-if="activeSection === 'system'" glyph="?">只读检查。可从文件或文件夹的「更多操作」选定范围。</q-tip>
      </h2>
      <div class="cfg-group-ops">
        <button v-if="consistencyTarget.kind !== 'sample'" type="button" class="cfg-reset-link"
                @click="setConsistencyTarget({kind:'sample',value:'',label:'抽样检查'})">改为抽样检查</button>
        <button v-if="consistencyBusy" type="button" class="cfg-reset-link" @click="cancelConsistency()">取消检查</button>
        <template v-else>
          <button v-if="consistencyQueue.length" type="button" class="cfg-reset-link"
                  @click="checkDataConsistency(true)">{{ consistencyError ? '重试检查' : '继续检查' }}</button>
          <button v-else type="button" class="cfg-reset-link" @click="checkDataConsistency()">运行只读检查</button>
        </template>
      </div>
    </div>
    <div class="cfg-group" :aria-busy="String(consistencyBusy)">
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>检查范围</strong></div>
        <span v-if="consistencyTarget.kind === 'sample'" class="cfg-row__val">抽样检查</span>
        <span v-else class="cfg-row__val cfg-row__val--wrap">{{ consistencyTarget.kind === 'file' ? '文件：' : '文件夹：' }}{{ consistencyTarget.label }}</span>
      </div>
      <div v-if="consistencyTarget.kind === 'folder'" class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta">
          <strong id="consistency-folder-telegram">核对 Telegram 文件</strong>
          <span id="consistency-folder-telegram-note">默认不核对 Telegram。超过两片时只抽查首尾，不代表整份文件完整。更改后需要重新检查。</span>
        </div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" role="switch" aria-labelledby="consistency-folder-telegram" aria-describedby="consistency-folder-telegram-note"
                   :checked="consistencyTelegram" :disabled="consistencyBusy"
                   @change="setFolderConsistencyTelegram($event.target.checked)">
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
      <div v-if="consistencyTarget.kind === 'file'" class="cfg-row">
        <div class="cfg-row__meta"><span>若文件存于 Telegram，会自动核对；超过两片时只抽查首尾，不代表整份文件完整。</span></div>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta">
          <strong>检查状态</strong>
          <span v-if="consistencyPages && (consistencyBusy || consistencyQueue.length)">已完成 {{ consistencyPages }} 批<template v-if="!consistencyBusy && consistencyQueue.length">，可继续核对</template></span>
        </div>
        <span role="status" class="cfg-pill cfg-pill--wrap"
              :class="{'consistency-health__summary--ok':consistencySummary().kind === 'ok'}">
          <i v-if="consistencySummary().kind === 'ok'" class="fas fa-circle-check" aria-hidden="true"></i>
          <span>{{ consistencySummary().title }}</span>
        </span>
      </div>
      <div v-if="!consistencyBusy &amp;&amp; !consistencyQueue.length &amp;&amp; consistencyProblemFiles.length" class="cfg-row">
        <div class="cfg-row__meta">
          <strong>已确认的问题文件</strong>
          <ul v-if="consistencyProblemFiles.length" class="cfg-diagnostic-list consistency-problem-list">
            <li v-for="(file,index) in consistencyFilePage(consistencyProblemFiles,consistencyProblemPage)" :key="index">
              <strong>{{ file.name }}</strong>
              <span>目录：{{ file.folderPath === '' ? '根目录' : (file.folderPath || '目录不可显示') }}</span>
              <span>{{ file.kinds.map(consistencyLabel).join('、') }}</span>
            </li>
          </ul>
          <div v-if="consistencyFilePages(consistencyProblemFiles) > 1" class="cfg-group-ops" role="group" aria-label="问题文件分页">
            <button type="button" class="cfg-reset-link" :disabled="consistencyProblemPage === 0"
                    aria-label="上一页问题文件" @click="consistencyProblemPage--">上一页</button>
            <span aria-live="polite">第 {{ consistencyProblemPage + 1 }} / {{ consistencyFilePages(consistencyProblemFiles) }} 页</span>
            <button type="button" class="cfg-reset-link" :disabled="consistencyProblemPage + 1 >= consistencyFilePages(consistencyProblemFiles)"
                    aria-label="下一页问题文件" @click="consistencyProblemPage++">下一页</button>
          </div>
        </div>
      </div>
      <div v-if="!consistencyBusy &amp;&amp; !consistencyQueue.length &amp;&amp; consistencyReviewFiles.length" class="cfg-row">
        <div class="cfg-row__meta">
          <strong>未能确认的文件</strong>
          <span>本次无法确认这些文件的状态，不表示文件缺失。</span>
          <ul v-if="consistencyReviewFiles.length" class="cfg-diagnostic-list consistency-problem-list">
            <li v-for="(file,index) in consistencyFilePage(consistencyReviewFiles,consistencyReviewPage)" :key="index">
              <strong>{{ file.name }}</strong>
              <span>目录：{{ file.folderPath === '' ? '根目录' : (file.folderPath || '目录不可显示') }}</span>
              <span>{{ file.kinds.map(consistencyLabel).join('、') }}</span>
            </li>
          </ul>
          <div v-if="consistencyFilePages(consistencyReviewFiles) > 1" class="cfg-group-ops" role="group" aria-label="未能确认的文件分页">
            <button type="button" class="cfg-reset-link" :disabled="consistencyReviewPage === 0"
                    aria-label="上一页未能确认的文件" @click="consistencyReviewPage--">上一页</button>
            <span aria-live="polite">第 {{ consistencyReviewPage + 1 }} / {{ consistencyFilePages(consistencyReviewFiles) }} 页</span>
            <button type="button" class="cfg-reset-link" :disabled="consistencyReviewPage + 1 >= consistencyFilePages(consistencyReviewFiles)"
                    aria-label="下一页未能确认的文件" @click="consistencyReviewPage++">下一页</button>
          </div>
        </div>
      </div>
      <details v-if="consistencyChecks.length" class="cfg-disclosure">
        <summary class="cfg-row cfg-row--btn">
          <span class="cfg-row__meta"><strong>展开详情</strong></span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </summary>
        <div v-for="check in consistencyChecks" :key="check.scope" class="cfg-row">
          <div class="cfg-row__meta">
            <strong>{{ consistencyLabel(check.scope) }}</strong>
            <span>{{ consistencyLabel(check.coverage) }}</span>
            <span v-if="check.reason && check.reason !== 'bounded_or_unverified'">{{ consistencyLabel(check.reason) }}</span>
            <span>读到 {{ check.scanned }} 条，完成核对 {{ check.verified || 0 }} 条，尚未核对 {{ check.notChecked }} 条</span>
            <ul v-if="Object.keys(check.skipReasons || {}).length" class="cfg-diagnostic-list">
              <li v-for="(count, kind) in check.skipReasons" :key="kind">{{ consistencyLabel(kind) }}（{{ count }}）</li>
            </ul>
            <ul v-if="Object.keys(check.findings).length" class="cfg-diagnostic-list">
              <li v-for="(count, kind) in check.findings" :key="kind">{{ consistencyLabel(kind) }}（{{ count }}）</li>
            </ul>
            <details v-if="check.examples.length" class="cfg-diagnostic-list">
              <summary>查看样本定位编号</summary>
              <ul>
                <li v-for="item in check.examples" :key="item.kind + ':' + item.locator">
                  <code>{{ item.locator }}</code> {{ consistencyLabel(item.kind) }}
                </li>
              </ul>
            </details>
          </div>
        </div>
        <div class="cfg-row">
          <div class="cfg-row__meta">
            <span v-if="consistencyQueue.length && !consistencyBusy && !consistencyError && !consistencyPaused">每次最多检查三批，剩余内容需要手动继续。</span>
            <span>抽样不是全量盘点。没有核对到不代表文件丢失；未引用对象只供复核，不能作为删除依据。</span>
          </div>
        </div>
      </details>
    </div>
    <div v-if="consistencyError" class="cfg-alert" role="alert"><span>{{ consistencyError }}</span></div>
  </section>

  <section class="cfg-section" aria-labelledby="consistency-global-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title"><span id="consistency-global-title">全局检查</span>
        <q-tip v-if="activeSection === 'system'" glyph="?">核对已登记的文件，不修改或删除数据。</q-tip>
      </h2>
      <div class="cfg-group-ops">
        <button v-if="globalCheckState === 'running'" type="button" class="cfg-reset-link" @click="pauseGlobalConsistency()">暂停全局检查</button>
        <template v-else>
          <button v-if="['paused','throttled','error','not_checked','unavailable'].includes(globalCheckState)" type="button" class="cfg-reset-link"
                  @click="checkGlobalConsistency(true)">继续全局检查</button>
          <button type="button" class="cfg-reset-link" @click="checkGlobalConsistency()">
            {{ globalCheckState === 'idle' ? '运行全局检查' : '重新开始全局检查' }}
          </button>
        </template>
      </div>
    </div>
    <div class="cfg-group" :aria-busy="String(globalCheckState === 'running')">
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>检查范围</strong></div>
        <span class="cfg-row__val cfg-row__val--wrap">所有已登记的文件</span>
      </div>
      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta">
          <strong id="consistency-global-telegram">核对 Telegram 文件</strong>
          <span id="consistency-global-telegram-note">默认不核对 Telegram。超过两片时只抽查首尾，不代表整份文件完整。更改后需要重新检查。</span>
        </div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" role="switch" aria-labelledby="consistency-global-telegram" aria-describedby="consistency-global-telegram-note"
                   :checked="globalCheckTelegram" :disabled="globalCheckState === 'running'"
                   @change="setGlobalConsistencyTelegram($event.target.checked)">
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta">
          <strong>检查状态</strong>
          <span v-if="globalCheckProgress">已核对 {{ globalCheckProgress.verified }} 条</span>
        </div>
        <span role="status" class="cfg-pill cfg-pill--wrap"
              :class="{'consistency-health__summary--ok':globalConsistencySummary().kind === 'ok'}">
          <i v-if="globalConsistencySummary().kind === 'ok'" class="fas fa-circle-check" aria-hidden="true"></i>
          <span>{{ globalConsistencySummary().title }}</span>
        </span>
      </div>
      <div v-if="globalCheckState === 'done' &amp;&amp; (globalProblemFiles.length || globalProblemReloaded)" class="cfg-row">
        <div class="cfg-row__meta">
          <strong>已确认的问题文件</strong>
          <span v-if="globalProblemReloaded">刷新前的问题文件列表未保留，需要时请重新开始检查。</span>
          <ul v-if="globalProblemFiles.length" class="cfg-diagnostic-list consistency-problem-list">
            <li v-for="(file,index) in consistencyFilePage(globalProblemFiles,globalProblemPage)" :key="index">
              <strong>{{ file.name }}</strong>
              <span>目录：{{ file.folderPath === '' ? '根目录' : (file.folderPath || '目录不可显示') }}</span>
              <span>{{ file.kinds.map(consistencyLabel).join('、') }}</span>
            </li>
          </ul>
          <div v-if="consistencyFilePages(globalProblemFiles) > 1" class="cfg-group-ops" role="group" aria-label="问题文件分页">
            <button type="button" class="cfg-reset-link" :disabled="globalProblemPage === 0"
                    aria-label="上一页问题文件" @click="globalProblemPage--">上一页</button>
            <span aria-live="polite">第 {{ globalProblemPage + 1 }} / {{ consistencyFilePages(globalProblemFiles) }} 页</span>
            <button type="button" class="cfg-reset-link" :disabled="globalProblemPage + 1 >= consistencyFilePages(globalProblemFiles)"
                    aria-label="下一页问题文件" @click="globalProblemPage++">下一页</button>
          </div>
        </div>
      </div>
      <div v-if="globalCheckState === 'done' &amp;&amp; (globalReviewFiles.length || globalReviewReloaded)" class="cfg-row">
        <div class="cfg-row__meta">
          <strong>未能确认的文件</strong>
          <span>本次无法确认这些文件的状态，不表示文件缺失。</span>
          <span v-if="globalReviewReloaded">刷新前的待核对文件列表未保留，需要时请重新开始检查。</span>
          <ul v-if="globalReviewFiles.length" class="cfg-diagnostic-list consistency-problem-list">
            <li v-for="(file,index) in consistencyFilePage(globalReviewFiles,globalReviewPage)" :key="index">
              <strong>{{ file.name }}</strong>
              <span>目录：{{ file.folderPath === '' ? '根目录' : (file.folderPath || '目录不可显示') }}</span>
              <span>{{ file.kinds.map(consistencyLabel).join('、') }}</span>
            </li>
          </ul>
          <div v-if="consistencyFilePages(globalReviewFiles) > 1" class="cfg-group-ops" role="group" aria-label="未能确认的文件分页">
            <button type="button" class="cfg-reset-link" :disabled="globalReviewPage === 0"
                    aria-label="上一页未能确认的文件" @click="globalReviewPage--">上一页</button>
            <span aria-live="polite">第 {{ globalReviewPage + 1 }} / {{ consistencyFilePages(globalReviewFiles) }} 页</span>
            <button type="button" class="cfg-reset-link" :disabled="globalReviewPage + 1 >= consistencyFilePages(globalReviewFiles)"
                    aria-label="下一页未能确认的文件" @click="globalReviewPage++">下一页</button>
          </div>
        </div>
      </div>
      <details class="cfg-disclosure">
        <summary class="cfg-row cfg-row--btn">
          <span class="cfg-row__meta"><strong>展开全局检查详情</strong></span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </summary>
        <div v-if="globalCheckProgress" class="cfg-row">
          <div class="cfg-row__meta">
            <strong>检查进度</strong>
            <span>已读 {{ globalCheckProgress.scanned }} 条 · 已核对 {{ globalCheckProgress.verified }} 条 · 未核对 {{ globalCheckProgress.unchecked }} 条 · 问题 {{ globalCheckProgress.issues }} 项</span>
            <span v-if="globalCheckProgress.sampled">仅抽查首尾 {{ globalCheckProgress.sampled }} 个 Telegram 文件，未核对整份文件。</span>
            <span>已完成 {{ globalCheckProgress.pages }} 批。留在此页面时会自动逐批检查，直至完成或暂停。</span>
          </div>
        </div>
        <div v-if="globalCheckReason || Object.keys(globalCheckReasons).length" class="cfg-row">
          <div class="cfg-row__meta">
            <strong>本次打开页面后记录的原因</strong>
            <span v-if="globalCheckReason">{{ consistencyLabel(globalCheckReason) }}</span>
            <ul v-if="Object.keys(globalCheckReasons).length" class="cfg-diagnostic-list">
              <li v-for="(count,reason) in globalCheckReasons" :key="reason">{{ consistencyLabel(reason) }}（{{ count }}）</li>
            </ul>
          </div>
        </div>
        <div class="cfg-row">
          <div class="cfg-row__meta">
            <span>刷新或离开设置会暂停，回到本标签页可继续；关闭页面后不会在后台继续。</span>
            <span>只核对开始时范围内的 D1 文件记录，不反查未引用对象。期间记录可能变化，发现问题或不能核对都不作为删除依据。</span>
          </div>
        </div>
      </details>
    </div>
    <div v-if="!globalCheckSaved" class="cfg-alert" role="alert"><span>此浏览器未能保存进度，刷新后可能需要重新检查。</span></div>
  </section>

  <!-- ===== 存储与上传（原独立分区） ===== -->

  </template>
  <template v-if="settingsGroup==='storage' && groupReady">
  <section id="storage-settings" class="storage-settings" aria-labelledby="storage-settings-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="storage-settings-title">存储与上传</h2>
    </div>
    <!-- ===== KV / R2 / D1 用量监控（按需点击展开） ===== -->
    <section class="cfg-section">
      <div class="cfg-group kv-usage-card">
        <button type="button" class="cfg-row cfg-row--btn kv-usage-trigger"
                :class="{'is-open': kvUsage.visible}"
                :aria-expanded="String(kvUsage.visible)"
                aria-controls="kv-usage-drawer"
                @click="toggleKvUsage">
          <span class="cfg-row__meta"><strong>用量监控</strong></span>
          <span class="cfg-row__ctrl">
            <svg class="cfg-row__chevron kv-usage-chevron" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m9 18 6-6-6-6"/>
            </svg>
          </span>
        </button>

        <div id="kv-usage-drawer" class="cfg-subrows" :class="{'is-open': kvUsage.visible}" :aria-hidden="String(!kvUsage.visible)">
          <div class="cfg-subrows__inner">
            <div class="kv-usage-drawer">
              <div class="kv-usage-bar" v-if="kvUsage.loaded && !kvUsage.loading">
                <div class="kv-usage-bar__meta">
                  <span class="kv-plan-badge" :class="kvUsage.planType || 'free'" v-if="kvUsage.planType" :key="kvUsage.planType">
                    {{ kvUsage.planType === 'paid' ? '付费计划' : '免费计划' }}
                  </span>
                  <span class="kv-usage-date" v-if="kvUsage.date">{{ kvUsage.date }}</span>
                </div>
                <button type="button" class="hdr-ghost-btn" @click="loadKvUsage" :disabled="kvUsage.loading" title="刷新用量" aria-label="刷新用量">
                  <svg class="lucide-ico" :class="{'rec-spin': kvUsage.loading}" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>
                  </svg>
                </button>
              </div>

              <transition name="pop">
              <div class="kv-usage-warn" v-if="kvUsage.loaded && kvUsage.detectionError">
                <i class="fas fa-triangle-exclamation"></i>
                <span>计划检测失败（已回退免费计划）：{{ kvUsage.detectionError }}。如需准确显示，请为 API Token 添加 <b>Account Settings:Read</b> 权限。</span>
              </div>
              </transition>

              <transition name="fade" mode="out-in">
              <div v-if="kvUsage.loading" class="kv-usage-empty" key="loading">
                <div class="spinner-ring" style="width:22px;height:22px;border-width:2px"></div>
                <span>正在查询用量…</span>
              </div>

              <div v-else-if="!kvUsage.configured || kvUsage.error" class="kv-usage-empty" key="no-cfg">
                <i class="fas fa-plug-circle-xmark"></i>
                <span>{{ kvUsage.error || '未检测到 KV 或 R2 绑定，请检查 Pages 项目设置' }}</span>
                <button type="button" class="rec-act" @click="loadKvUsage">重试</button>
              </div>

              <div v-else-if="kvUsage.loaded" class="kv-usage-body" key="body">

        <!-- KV 存储用量 -->
        <div class="kv-usage-block" v-if="kvUsage.kv">
          <div class="kv-usage-label">
            <span><i class="fas fa-database"></i> KV 存储用量</span>
            <span class="kv-usage-total">
              {{ formatSize(kvUsage.kv.storage.usedBytes) }}<template v-if="kvUsage.kv.storage.totalBytes"> / {{ formatSize(kvUsage.kv.storage.totalBytes) }}</template>
            </span>
          </div>

          <div v-if="kvUsage.kv.error" class="kv-usage-empty pad-sm">
            <i class="fas fa-triangle-exclamation"></i>
            <span class="tiny">{{ kvUsage.kv.error }}</span>
          </div>

          <template v-else>
            <div class="progress progress--lg" v-if="kvUsage.kv.storage.totalBytes" :key="'kv-'+kvUsage.kv.storage.usagePercent">
              <div class="progress__val"
                   :class="{ warn: (kvUsage.kv.storage.usagePercent || 0) > 70 && (kvUsage.kv.storage.usagePercent || 0) <= 90, danger: (kvUsage.kv.storage.usagePercent || 0) > 90 }"
                   :style="{ transform: 'scaleX(' + Math.min(100, kvUsage.kv.storage.usagePercent || 0) / 100 + ')' }"></div>
            </div>
            <div class="kv-usage-meta">
              <span>键数量 <strong>{{ kvUsage.kv.storage.keyCount }}</strong></span>
              <span v-if="kvUsage.kv.storage.totalBytes">已用 <strong>{{ (kvUsage.kv.storage.usagePercent || 0).toFixed(1) }}%</strong></span>
              <span v-else>付费计划 · 存储按量计费</span>
            </div>

            <!-- 标题在内容之前（原来挂在了操作项下方） -->
            <div class="kv-usage-label" style="margin-top:12px">
              <span><i class="fas fa-bolt"></i> {{ kvUsage.planType === 'paid' ? '本月操作次数' : '今日操作次数' }}</span>
            </div>
            <div class="kv-ops-grid">
              <template v-for="op in kvOpDefs" :key="op.key">
                <div class="kv-op-item" v-if="kvUsage.kv.operations[op.key]">
                  <div class="kv-op-head">
                    <i :class="op.icon" :style="{color: op.color}"></i>
                    <span>{{ op.label }}</span>
                  </div>
                  <div class="kv-op-bar">
                    <div class="kv-op-bar-inner"
                         :style="{ transform: 'scaleX(' + opPercent(kvUsage.kv.operations[op.key]) / 100 + ')', background: op.color }"></div>
                  </div>
                  <div class="kv-op-nums">
                    <span>{{ (kvUsage.kv.operations[op.key] && kvUsage.kv.operations[op.key].used) || 0 }} / {{ (kvUsage.kv.operations[op.key] && kvUsage.kv.operations[op.key].limit) || 0 }}</span>
                    <span class="kv-op-remain" :class="{ low: isOpLow(kvUsage.kv.operations[op.key]) }">
                      剩余 {{ (kvUsage.kv.operations[op.key] && kvUsage.kv.operations[op.key].remaining) || 0 }}
                    </span>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>

        <!-- R2 未绑定 -->
        <template v-if="!kvUsage.r2Available">
        <div class="kv-usage-block">
          <div class="kv-usage-label">
            <span><i class="fas fa-cloud"></i> R2 对象存储</span>
            <span class="kv-usage-total muted">未绑定</span>
          </div>
          <div class="kv-usage-empty pad-xs">
            <i class="fas fa-plug-circle-xmark" style="font-size:1.2rem"></i>
            <span class="tiny-muted">
              未检测到 R2 桶绑定。如需监控 R2 用量，请在 Pages 项目设置中绑定 R2 桶，
              或通过环境变量 <code class="kv-code">R2_BUCKET_NAMES</code> 指定桶名。
            </span>
          </div>
        </div>
        </template>

        <!-- R2 已绑定：v-for + v-else 在 Vue 3 中不可同标签共存，改用 template 包裹 -->
        <template v-for="r2 in kvUsage.r2Buckets" :key="r2.binding">
        <div class="kv-usage-block">
          <div class="kv-usage-label">
            <span>
              <i class="fas fa-cloud"></i> R2 · {{ r2.bucketName }}
              <span v-if="r2.source === 'env'" class="badge-env">环境变量</span>
            </span>
            <span class="kv-usage-total">
              {{ formatSize(r2.storage.usedBytes) }}<template v-if="r2.storage.totalBytes"> / {{ formatSize(r2.storage.totalBytes) }}</template>
            </span>
          </div>

          <div v-if="r2.error" class="kv-usage-empty pad-sm">
            <i class="fas fa-triangle-exclamation"></i>
            <span class="tiny">{{ r2.error }}</span>
          </div>

          <template v-else>
            <div class="progress progress--lg" v-if="r2.storage.totalBytes">
              <div class="progress__val"
                   :class="{ warn: (r2.storage.usagePercent || 0) > 70 && (r2.storage.usagePercent || 0) <= 90, danger: (r2.storage.usagePercent || 0) > 90 }"
                   :style="{ transform: 'scaleX(' + Math.min(100, r2.storage.usagePercent || 0) / 100 + ')' }"></div>
            </div>
            <div class="kv-usage-meta">
              <span>对象数 <strong>{{ r2.storage.objectCount }}</strong></span>
              <span v-if="r2.storage.uploadCount">分片上传 <strong>{{ r2.storage.uploadCount }}</strong></span>
              <span v-if="r2.storage.totalBytes">已用 <strong>{{ (r2.storage.usagePercent || 0).toFixed(1) }}%</strong></span>
              <span v-else>付费计划 · 按量计费</span>
            </div>

            <div class="kv-ops-grid" style="margin-top:10px">
              <template v-for="op in r2OpDefs" :key="op.key">
                <div class="kv-op-item" v-if="r2.operations && r2.operations[op.key]">
                  <div class="kv-op-head">
                    <i :class="op.icon" :style="{color: op.color}"></i>
                    <span>{{ op.label }}</span>
                  </div>
                  <div class="kv-op-bar">
                    <div class="kv-op-bar-inner"
                         :style="{ transform: 'scaleX(' + opPercent(r2.operations[op.key]) / 100 + ')', background: op.color }"></div>
                  </div>
                  <div class="kv-op-nums">
                    <span>{{ (r2.operations[op.key] && r2.operations[op.key].used) || 0 }} / {{ (r2.operations[op.key] && r2.operations[op.key].limit) || 0 }}</span>
                    <span class="kv-op-remain"
                          :class="{ low: isOpLow(r2.operations[op.key]) }"
                          v-if="r2.operations[op.key].remaining !== null">
                      剩余 {{ r2.operations[op.key].remaining }}
                    </span>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>
        </template>

        <!-- D1 未绑定 -->
        <div class="kv-usage-block" v-if="!kvUsage.d1Available">
          <div class="kv-usage-label">
            <span><i class="fas fa-table"></i> D1 数据库</span>
            <span class="kv-usage-total muted">未绑定</span>
          </div>
          <div class="kv-usage-empty pad-xs">
            <i class="fas fa-database" style="font-size:1.2rem"></i>
            <span class="tiny-muted">
              未检测到 D1 绑定，元数据目前完全存放在 KV。
              如需启用 SQL 分页与原子下载计数，请在 Pages 设置 → Functions → D1 database bindings
              绑定一个数据库，变量名填 <code class="kv-code">DB</code>。
            </span>
          </div>
        </div>

        <!-- D1 已绑定 -->
        <div class="kv-usage-block" v-else>
          <div class="kv-usage-label">
            <span><i class="fas fa-table"></i> D1 数据库 · 存储</span>
            <span class="kv-usage-total">
              <template v-if="kvUsage.d1.storage.sizeEstimated">—</template>
              <template v-else>{{ formatSize(kvUsage.d1.storage.usedBytes) }}<template v-if="kvUsage.d1.storage.totalBytes"> / {{ formatSize(kvUsage.d1.storage.totalBytes) }}</template></template>
            </span>
          </div>

          <div class="progress progress--lg" v-if="kvUsage.d1.storage.totalBytes && !kvUsage.d1.storage.sizeEstimated" :key="'d1-'+kvUsage.d1.storage.usagePercent">
            <div class="progress__val"
                 :class="{ warn: (kvUsage.d1.storage.usagePercent || 0) > 70 && (kvUsage.d1.storage.usagePercent || 0) <= 90, danger: (kvUsage.d1.storage.usagePercent || 0) > 90 }"
                 :style="{ transform: 'scaleX(' + Math.min(100, kvUsage.d1.storage.usagePercent || 0) / 100 + ')' }"></div>
          </div>

          <div class="kv-usage-meta">
            <span>表 <strong>{{ kvUsage.d1.storage.tableCount }}/{{ kvUsage.d1.storage.expectedTableCount }}</strong></span>
            <span v-for="(n, t) in kvUsage.d1.storage.rowsByTable" :key="t">{{ t }} <strong>{{ n == null ? '—' : n }}</strong></span>
            <span v-if="kvUsage.d1.storage.totalBytes && !kvUsage.d1.storage.sizeEstimated">已用 <strong>{{ (kvUsage.d1.storage.usagePercent || 0).toFixed(1) }}%</strong></span>
            <span v-else-if="kvUsage.d1.storage.sizeEstimated">大小不可用（未返回 size_after）</span>
          </div>

          <div v-if="!kvUsage.d1.schema.healthy" class="kv-usage-empty pad-sm">
            <i class="fas fa-triangle-exclamation"></i>
            <span class="tiny">{{ kvUsage.d1.schema.error || ('迁移缺失：' + kvUsage.d1.schema.missing.join(', ')) }}</span>
          </div>

          <template v-if="kvUsage.d1.operations">
            <div class="kv-usage-label" style="margin-top:12px">
              <span><i class="fas fa-bolt"></i> {{ kvUsage.planType === 'paid' ? '本周期行数' : '今日行数' }}</span>
            </div>
            <div class="kv-ops-grid">
              <template v-for="op in d1OpDefs" :key="op.key">
                <div class="kv-op-item" v-if="kvUsage.d1.operations[op.key]">
                  <div class="kv-op-head">
                    <i :class="op.icon" :style="{color: op.color}"></i>
                    <span>{{ op.label }}</span>
                  </div>
                  <div class="kv-op-bar">
                    <div class="kv-op-bar-inner"
                         :style="{ transform: 'scaleX(' + opPercent(kvUsage.d1.operations[op.key]) / 100 + ')', background: op.color }"></div>
                  </div>
                  <div class="kv-op-nums">
                    <span>{{ (kvUsage.d1.operations[op.key] && kvUsage.d1.operations[op.key].used) || 0 }} / {{ (kvUsage.d1.operations[op.key] && kvUsage.d1.operations[op.key].limit) || 0 }}</span>
                    <span class="kv-op-remain" :class="{ low: isOpLow(kvUsage.d1.operations[op.key]) }">
                      剩余 {{ (kvUsage.d1.operations[op.key] && kvUsage.d1.operations[op.key].remaining) || 0 }}
                    </span>
                  </div>
                </div>
              </template>
            </div>
            <div class="kv-usage-meta" v-if="kvUsage.d1.queries">
              <span>查询次数 读 <strong>{{ kvUsage.d1.queries.read }}</strong> · 写 <strong>{{ kvUsage.d1.queries.write }}</strong></span>
            </div>
          </template>

          <div v-if="kvUsage.d1.analyticsError" class="kv-usage-empty pad-xs">
            <i class="fas fa-circle-info"></i>
            <span class="tiny-muted">{{ kvUsage.d1.analyticsError }}</span>
          </div>
        </div>

        <div class="kv-usage-footer">
          <i class="fas fa-clock"></i> {{ kvUsage.planType === 'paid' ? '按月计费，超出按量付费' : 'KV 每日 00:00 UTC 重置 · R2 按月重置' }}
        </div>
              </div>
              </transition>
            </div>
          </div>
        </div>
      </div>
    </section>


    <!-- ===== 图片缩略图 ===== -->
    <section class="cfg-section">
      <div class="cfg-group-head">
        <span class="cfg-group-title">图片缩略图</span>
        <div class="cfg-group-ops">
          <button v-if="cfgSaveFailed.thumb && thumbDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('thumb')">重试保存</button>
          <span v-else-if="thumbSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
          <button v-else-if="thumbSource === 'kv'" type="button" class="cfg-reset-link" @click="resetThumbSettings">恢复默认</button>
        </div>
      </div>

      <div class="settings-loading" role="status" aria-live="polite" v-if="!settingsLoadState.thumb.loaded && thumbLoading">
        <span v-if="settingsLoadState.thumb.hintVisible" class="settings-loading__text">正在读取设置…</span>
      </div>

      <template v-else>
        <div class="cfg-group" :class="{'is-settings-entering': settingsLoadState.thumb.entering}" :aria-busy="String(thumbLoading)">
          <div class="cfg-row cfg-row--switch">
            <div class="cfg-row__meta"><strong id="thumb-settings-enabled">自动生成缩略图</strong></div>
            <div class="cfg-row__ctrl">
              <label class="switch">
                <input type="checkbox" v-model="thumbForm.enabled" role="switch" aria-labelledby="thumb-settings-enabled"
                       :aria-checked="String(thumbForm.enabled)"
                       @change="flushAutoSave('thumb')" />
                <span class="switch__track"></span>
                <span class="switch__thumb"></span>
              </label>
            </div>
          </div>

          <div class="cfg-row">
            <div class="cfg-row__meta"><strong>最长边尺寸</strong></div>
            <div class="cfg-row__ctrl">
              <div class="cfg-num-wrap">
                <input type="number" min="64" max="2048" v-model.number="thumbForm.maxEdge"
                       @input="scheduleAutoSave('thumb')" @change="flushAutoSave('thumb')"
                       aria-label="缩略图最长边">
                <span class="cfg-num-unit">px</span>
              </div>
            </div>
          </div>

          <div class="cfg-row">
            <div class="cfg-row__meta"><strong>WebP 压缩质量</strong></div>
            <div class="cfg-row__ctrl">
              <div class="cfg-num-wrap">
                <input type="number" min="0.1" max="1" step="0.01" v-model.number="thumbForm.quality"
                       @input="scheduleAutoSave('thumb')" @change="flushAutoSave('thumb')"
                       aria-label="缩略图质量">
                <span class="cfg-num-unit">Q</span>
              </div>
            </div>
          </div>

          <div class="cfg-row cfg-row--picker" :class="{'is-picker-open': openMenu==='picker:thumbBackend'}"
               @click.stop="toggleCfgPicker('picker:thumbBackend', $event.currentTarget)">
            <div class="cfg-row__meta"><strong>存储位置</strong></div>
            <div class="cfg-row__ctrl">
              <button type="button" class="cfg-picker-val" aria-haspopup="listbox"
                      :aria-expanded="String(openMenu==='picker:thumbBackend')" aria-label="缩略图存储位置">
                <span>{{ thumbBackendLabel }}</span>
                <svg class="cfg-picker-arrows" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3"/>
                </svg>
              </button>
            </div>
            <transition name="cfg-pop">
              <div v-if="openMenu==='picker:thumbBackend'" :class="['cfg-popover', {'is-up': menuUp}]"
                   role="listbox" aria-label="缩略图存储位置" @click.stop>
                <button type="button" v-for="b in thumbBackends" :key="b.value"
                        class="cfg-popover__opt" :class="{'is-selected': thumbForm.backend === b.value}"
                        role="option" :aria-selected="String(thumbForm.backend === b.value)"
                        @click="selectThumbBackend(b.value)">
                  <span>{{ b.label }}</span>
                  <svg v-if="thumbForm.backend === b.value" class="cfg-popover__check" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M20 6 9 17l-5-5"/>
                  </svg>
                </button>
              </div>
            </transition>
          </div>
        </div>
      </template>
    </section>
  </section>

  <section class="cfg-section" aria-labelledby="download-settings-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="download-settings-title">下载</h2>
      <span v-if="telegramLiveSaving" class="cfg-pill cfg-pill--custom" role="status">保存中…</span>
    </div>
    <div class="cfg-group">
      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta">
          <strong id="telegram-live-label">Telegram 分片流式下载（实验）</strong>
          <span id="telegram-live-help">默认关闭。开启后，用户可在单文件下载页自行选择流式下载；默认下载方式不变。关闭不会中断已开始的下载。</span>
        </div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" role="switch" aria-labelledby="telegram-live-label" aria-describedby="telegram-live-help"
                   :checked="telegramLiveEnabled === true" :disabled="telegramLiveEnabled === null || settingsLoading || telegramLiveSaving"
                   @change="saveTelegramLive($event.target.checked)">
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
    </div>
  </section>

  <!-- ===== 系统设置：在线预览 ===== -->

  </template>
  <template v-if="settingsGroup==='security' && groupReady">
    <!-- ===== 访客上传 ===== -->
    <section class="cfg-section">
      <div class="cfg-group-head">
        <span class="cfg-group-title">访客上传</span>
        <div class="cfg-group-ops">
          <button v-if="cfgSaveFailed.guest && guestDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('guest')">重试保存</button>
          <span v-else-if="settingsSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
          <button v-else-if="settingsSource === 'kv'" type="button" class="cfg-reset-link" @click="resetGuestSettings">恢复默认</button>
        </div>
      </div>

      <div class="settings-loading" role="status" aria-live="polite" v-if="!settingsLoadState.settings.loaded && settingsLoading">
        <span v-if="settingsLoadState.settings.hintVisible" class="settings-loading__text">正在读取设置…</span>
      </div>

      <template v-else>
        <div class="cfg-group" :class="{'is-settings-entering': settingsLoadState.settings.entering}" :aria-busy="String(settingsLoading)">
          <div class="cfg-row cfg-row--switch">
            <div class="cfg-row__meta"><strong id="guest-settings-enabled">允许访客上传</strong></div>
            <div class="cfg-row__ctrl">
              <label class="switch">
                <input type="checkbox" v-model="guestForm.enabled" role="switch" aria-labelledby="guest-settings-enabled"
                       :aria-checked="String(guestForm.enabled)"
                       @change="flushAutoSave('guest')" />
                <span class="switch__track"></span>
                <span class="switch__thumb"></span>
              </label>
            </div>
          </div>

          <div class="cfg-subrows" :class="{ 'is-open': guestForm.enabled }" :aria-hidden="String(!guestForm.enabled)">
            <div class="cfg-subrows__inner">
              <div class="cfg-row">
                <div class="cfg-row__meta"><strong>单文件上限</strong></div>
                <div class="cfg-row__ctrl">
                  <div class="cfg-num-wrap">
                    <input type="number" min="1" v-model.number="guestForm.maxFileSizeMb"
                           @input="scheduleAutoSave('guest')" @change="flushAutoSave('guest')"
                           aria-label="访客单文件上限">
                    <span class="cfg-num-unit">MB</span>
                  </div>
                </div>
              </div>

              <div class="cfg-row">
                <div class="cfg-row__meta"><strong>每日上传次数</strong></div>
                <div class="cfg-row__ctrl">
                  <div class="cfg-num-wrap">
                    <input type="number" min="1" step="1" v-model.number="guestForm.dailyLimit"
                           @input="scheduleAutoSave('guest')" @change="flushAutoSave('guest')"
                           aria-label="访客每日上传次数">
                    <span class="cfg-num-unit">次/天</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
    </section>

  <section class="cfg-section" aria-labelledby="session-settings-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="session-settings-title">登录态</h2>
      <div class="cfg-group-ops">
        <button v-if="cfgSaveFailed.session && sessionDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('session')">重试保存</button>
        <span v-else-if="sessionSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
        <button v-else-if="sessionSource === 'kv'" type="button" class="cfg-reset-link" @click="resetSessionSettings">恢复默认</button>
      </div>
    </div>
    <div class="cfg-group">
      <div class="cfg-row cfg-row--picker" :class="{'is-picker-open': openMenu==='picker:sessionTtl'}"
           @click.stop="toggleCfgPicker('picker:sessionTtl', $event.currentTarget)">
        <div class="cfg-row__meta"><strong>登录态保持时间</strong></div>
        <div class="cfg-row__ctrl">
          <button type="button" class="cfg-picker-val" aria-haspopup="listbox"
                  :aria-expanded="String(openMenu==='picker:sessionTtl')" aria-label="登录态保持时间">
            <span>{{ sessionTtlLabel }}</span>
            <svg class="cfg-picker-arrows" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3"/>
            </svg>
          </button>
        </div>
        <transition name="cfg-pop">
          <div v-if="openMenu==='picker:sessionTtl'" :class="['cfg-popover', {'is-up': menuUp}]"
               role="listbox" aria-label="登录态保持时间" @click.stop>
            <button type="button" v-for="opt in sessionTtlOptions" :key="opt.value"
                    class="cfg-popover__opt" :class="{'is-selected': sessionForm.rememberHours === opt.value}"
                    role="option" :aria-selected="String(sessionForm.rememberHours === opt.value)"
                    @click="selectSessionTtl(opt.value)">
              <span>{{ opt.label }}</span>
              <svg v-if="sessionForm.rememberHours === opt.value" class="cfg-popover__check" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20 6 9 17l-5-5"/>
              </svg>
            </button>
          </div>
        </transition>
      </div>
    </div>
  </section>

  <section class="cfg-section" v-if="passkeyAvailable" aria-labelledby="passkey-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="passkey-title">Passkey</h2>
    </div>
    <div class="cfg-group" :aria-busy="passkeyBusy">
      <div class="cfg-row" v-if="passkeyBrowserSupported">
        <form class="kv-passkey-form" style="width:100%" @submit.prevent="addPasskey">
          <input class="input" v-model.trim="passkeyLabel" maxlength="60" required aria-label="Passkey 名称" placeholder="Passkey 名称">
          <button class="btn btn--primary btn--sm" :disabled="passkeyBusy">添加 Passkey</button>
        </form>
      </div>
      <div class="cfg-row" v-else><span class="cfg-row__val">此浏览器无法注册 Passkey。</span></div>
      <div class="cfg-row" role="alert" v-if="passkeyError"><span class="cfg-row__val">{{ passkeyError }}</span><button v-if="passkeyAvailable" type="button" class="btn btn--sm" :disabled="passkeyBusy" @click="loadPasskeys">重新读取</button></div>
      <div class="cfg-row" v-else-if="passkeyAvailable && !passkeysLoaded" role="status">正在读取 Passkey…</div>
      <div class="cfg-row" v-else-if="passkeysLoaded && !passkeys.length"><span class="cfg-row__val">此域名尚未登记 Passkey。</span></div>
      <div class="cfg-row" v-for="key in passkeys" :key="key.id">
        <div class="cfg-row__meta"><strong>{{ key.label }}</strong></div>
        <div class="cfg-row__ctrl">
          <button class="cfg-reset-link cfg-reset-link--danger" type="button" :disabled="passkeyBusy" @click="removePasskey(key.id)">撤销</button>
        </div>
      </div>
    </div>
  </section>


      <section class="cfg-section" aria-labelledby="hotlink-title">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title" id="hotlink-title">
        直链防盗链
        <q-tip v-if="activeSection === 'system'">保护文件直链和缩略图。同源和地址栏直访自动放行。通过其他网站访问时，浏览器需提供允许的来源。</q-tip>
      </h2>
      <div class="cfg-group-ops" v-if="hotlinkForm">
        <button type="button" class="cfg-reset-link" :disabled="hotlinkSaving || settingsLoading" @click="saveHotlinkSettings">
          {{ hotlinkSaving ? '保存中…' : '保存设置' }}
        </button>
      </div>
    </div>
    <div class="settings-loading" role="status" aria-live="polite" v-if="!hotlinkForm && settingsLoading">
      <span v-if="settingsLoadState.settings.hintVisible" class="settings-loading__text">正在读取设置…</span>
    </div>
    <div class="cfg-group" v-else-if="hotlinkForm" :class="{'is-settings-entering': settingsLoadState.settings.entering}" :aria-busy="String(hotlinkSaving || settingsLoading)">
      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong id="hotlink-enabled-label">启用防盗链</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="hotlinkForm.enabled" role="switch"
                   aria-labelledby="hotlink-enabled-label" :disabled="hotlinkSaving || settingsLoading">
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
      <div class="cfg-row">
        <div class="cfg-row__meta">
          <label for="hotlink-origins"><strong>额外允许的来源</strong><span>每行一个，包含 http:// 或 https://</span></label>
          <textarea id="hotlink-origins" class="textarea" v-model="hotlinkForm.origins" rows="3"
                    :disabled="hotlinkSaving || settingsLoading" spellcheck="false" placeholder="https://example.com"></textarea>
        </div>
      </div>
    </div>
  </section>

  <!-- ===== 系统设置：Show 公开影像展 ===== -->
  <!-- ===== 隔空投送 ===== -->
  <section class="cfg-section">
    <div class="cfg-group-head">
      <span class="cfg-group-title">隔空投送</span>
      <div class="cfg-group-ops">
        <button v-if="cfgSaveFailed.airdrop && airdropDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('airdrop')">重试保存</button>
        <span v-else-if="airdropSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
        <button v-else-if="airdropSource === 'kv'" type="button" class="cfg-reset-link" @click="resetAirdropSettings">恢复默认</button>
      </div>
    </div>

    <div class="settings-loading" role="status" aria-live="polite" v-if="!settingsLoadState.airdrop.loaded && airdropLoading">
      <span v-if="settingsLoadState.airdrop.hintVisible" class="settings-loading__text">正在读取设置…</span>
    </div>

    <template v-else>
      <div class="cfg-group" :class="{'is-settings-entering': settingsLoadState.airdrop.entering}" :aria-busy="String(airdropLoading)">
        <div class="cfg-row cfg-row--switch">
          <div class="cfg-row__meta"><strong>启用隔空投送</strong></div>
          <div class="cfg-row__ctrl">
            <label class="switch">
              <input type="checkbox" v-model="airdropForm.enabled" role="switch"
                     :aria-checked="String(airdropForm.enabled)"
                     @change="flushAutoSave('airdrop')" />
              <span class="switch__track"></span>
              <span class="switch__thumb"></span>
            </label>
          </div>
        </div>

        <div class="cfg-row cfg-row--switch">
          <div class="cfg-row__meta"><strong>允许访客发起投送</strong></div>
          <div class="cfg-row__ctrl">
            <label class="switch">
              <input type="checkbox" v-model="airdropForm.guestAllowed" role="switch" aria-label="允许访客发起投送"
                     :aria-checked="String(airdropForm.guestAllowed)"
                     @change="flushAutoSave('airdrop')" />
              <span class="switch__track"></span>
              <span class="switch__thumb"></span>
            </label>
          </div>
        </div>

        <div class="cfg-row cfg-row--switch">
          <div class="cfg-row__meta"><strong>允许访客接收文件</strong></div>
          <div class="cfg-row__ctrl">
            <label class="switch">
              <input type="checkbox" v-model="airdropForm.guestReceiveAllowed" role="switch"
                     :aria-checked="String(airdropForm.guestReceiveAllowed)"
                     @change="flushAutoSave('airdrop')" />
              <span class="switch__track"></span>
              <span class="switch__thumb"></span>
            </label>
          </div>
        </div>
      </div>

      <div class="cfg-group-head" :class="{'is-settings-entering': settingsLoadState.airdrop.entering}" style="margin-top:12px">
        <span class="cfg-group-title">配额与有效期</span>
      </div>
      <div class="cfg-group" :class="{'is-settings-entering': settingsLoadState.airdrop.entering}" :aria-busy="String(airdropLoading)">
        <div class="cfg-row">
          <div class="cfg-row__meta"><strong>单文件上限</strong></div>
          <div class="cfg-row__ctrl">
            <div class="cfg-num-wrap">
              <input type="number" min="1" v-model.number="airdropForm.maxFileSizeMb"
                     @input="scheduleAutoSave('airdrop')" @change="flushAutoSave('airdrop')"
                     aria-label="隔空投送单文件上限">
              <span class="cfg-num-unit">MB</span>
            </div>
          </div>
        </div>

        <div class="cfg-row">
          <div class="cfg-row__meta"><strong>每 IP 每日次数</strong></div>
          <div class="cfg-row__ctrl">
            <div class="cfg-num-wrap">
              <input type="number" min="1" v-model.number="airdropForm.dailyLimit"
                     @input="scheduleAutoSave('airdrop')" @change="flushAutoSave('airdrop')"
                     aria-label="隔空投送每 IP 每日次数">
              <span class="cfg-num-unit">次/天</span>
            </div>
          </div>
        </div>

        <div class="cfg-row">
          <div class="cfg-row__meta"><strong>房间有效期</strong></div>
          <div class="cfg-row__ctrl">
            <div class="cfg-num-wrap">
              <input type="number" min="1" max="1440" v-model.number="airdropForm.ttlMinutes"
                     @input="scheduleAutoSave('airdrop')" @change="flushAutoSave('airdrop')"
                     aria-label="隔空投送房间有效期">
              <span class="cfg-num-unit">分钟</span>
            </div>
          </div>
        </div>

        <div class="cfg-row">
          <div class="cfg-row__meta"><strong>记录保留条数</strong></div>
          <div class="cfg-row__ctrl">
            <div class="cfg-num-wrap">
              <input type="number" min="0" max="100000" v-model.number="airdropForm.statsRetention"
                     @input="scheduleAutoSave('airdrop')" @change="flushAutoSave('airdrop')"
                     aria-label="使用记录保留条数">
              <span class="cfg-num-unit">条</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 使用情况 -->
      <div class="cfg-group-head" :class="{'is-settings-entering': settingsLoadState.airdrop.entering}" style="margin-top:14px">
        <span class="cfg-group-title">使用情况</span>
        <div class="cfg-group-ops">
          <div class="cfg-picker-inline" :class="{'is-picker-open': openMenu==='picker:airdropDays'}">
            <button type="button" class="cfg-picker-val" aria-haspopup="listbox"
                    :aria-expanded="String(openMenu==='picker:airdropDays')" aria-label="统计周期"
                    @click.stop="toggleCfgPicker('picker:airdropDays', $event.currentTarget.parentElement)">
              <span>{{ airdropDaysLabel }}</span>
              <svg class="cfg-picker-arrows" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3"/>
              </svg>
            </button>
            <transition name="cfg-pop">
              <div v-if="openMenu==='picker:airdropDays'" :class="['cfg-popover', {'is-up': menuUp}]"
                   role="listbox" aria-label="统计周期" @click.stop>
                <button type="button" v-for="d in airdropDayOptions" :key="d.value"
                        class="cfg-popover__opt" :class="{'is-selected': airdropDays === d.value}"
                        role="option" :aria-selected="String(airdropDays === d.value)"
                        @click="selectAirdropDays(d.value)">
                  <span>{{ d.label }}</span>
                  <svg v-if="airdropDays === d.value" class="cfg-popover__check" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M20 6 9 17l-5-5"/>
                  </svg>
                </button>
              </div>
            </transition>
          </div>
          <button type="button" class="cfg-reset-link cfg-reset-link--danger" @click="clearAirdropStats"
                  :disabled="airdropStatsLoading || !airdropStats || !airdropStats.total">
            清空
          </button>
        </div>
      </div>

      <div class="settings-loading" role="status" aria-live="polite" v-if="!settingsLoadState.airdropStats.loaded && airdropStatsLoading">
        <span v-if="settingsLoadState.airdropStats.hintVisible" class="settings-loading__text">正在统计…</span>
      </div>

        <template v-else-if="airdropStats">
          <div class="share-metrics share-metrics--6" :class="{'is-settings-entering': settingsLoadState.airdropStats.entering}" :aria-busy="String(airdropStatsLoading)">
            <div class="share-metric">
              <div class="share-metric__val">{{ airdropStats.total ?? 0 }}</div>
              <div class="share-metric__label">投递次数</div>
            </div>
            <div class="share-metric">
              <div class="share-metric__val is-ok">{{ airdropStats.completed ?? 0 }}</div>
              <div class="share-metric__label">成功送达</div>
            </div>
            <div class="share-metric">
              <div class="share-metric__val is-warn">{{ airdropStats.failed ?? 0 }}</div>
              <div class="share-metric__label">未完成</div>
            </div>
            <div class="share-metric">
              <div class="share-metric__val">{{ airdropBytesLabel }}</div>
              <div class="share-metric__label">传输流量</div>
            </div>
            <div class="share-metric">
              <div class="share-metric__val">{{ airdropStats.guestCount ?? 0 }}</div>
              <div class="share-metric__label">访客发起</div>
            </div>
            <div class="share-metric">
              <div class="share-metric__val">{{ airdropStats.successRate ?? 0 }}%</div>
              <div class="share-metric__label">成功率</div>
            </div>
          </div>

          <div class="airdrop-recent" v-if="airdropStats.recent && airdropStats.recent.length" :class="{'is-settings-entering': settingsLoadState.airdropStats.entering}" :aria-busy="String(airdropStatsLoading)">
            <div class="airdrop-recent__row airdrop-recent__row--head">
              <span>连接码</span><span>状态</span><span>收发 IP</span><span>角色</span><span>时间</span><span>耗时</span>
            </div>
            <div class="airdrop-recent__row" v-for="r in airdropStats.recent" :key="r.code + r.createdAt">
              <span class="mono">{{ r.code }}</span>
              <span>
                <span class="rec-badge" :class="{'rec-badge--warn': r.outcome !== 'completed'}">{{ airdropOutcomeLabel(r.outcome) }}</span>
              </span>
              <span class="airdrop-ip">
                <span :title="'发送端 IP：' + (r.senderIp || '未知')"><b>发</b><u>{{ r.senderIp || '—' }}</u></span>
                <span :title="'接收端 IP：' + (r.receiverIp || '未知')"><b>收</b><u>{{ r.receiverIp || '—' }}</u></span>
              </span>
              <span>
                <span class="rec-badge" :class="{'rec-badge--warn': r.isGuest}">{{ r.isGuest ? '访客' : '授权用户' }}</span>
              </span>
              <span>{{ formatDateTime(r.createdAt) }}</span>
              <span>{{ formatDuration(r.completedAt ? (r.completedAt - r.createdAt) : null) }}</span>
            </div>
          </div>
          <div class="cfg-empty" v-else :class="{'is-settings-entering': settingsLoadState.airdropStats.entering}">
            <span>暂无投送记录</span>
          </div>
        </template>

        <div class="cfg-alert" v-else-if="airdropStatsError" role="alert">
          <span>{{ airdropStatsError }}</span> <button type="button" class="cfg-reset-link" @click="loadAirdropStats">重新读取用量</button>
        </div>

    </template>
  </section>

  </template>
  <template v-if="settingsGroup==='services' && groupReady">
  <!-- ===== 接入与凭据 ===== -->
  <section class="cfg-section">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title">接入与服务</h2>
    </div>
    <div class="cfg-group">
      <button type="button" class="cfg-row cfg-row--btn" @click="openAccessSheet('webdav')">
        <span class="cfg-row__meta"><strong>WebDAV</strong></span>
        <span class="cfg-row__ctrl">
          <span class="cfg-row__val">{{ webdavForm.enabled ? '已开启' : '未开启' }}</span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </span>
      </button>

      <button type="button" class="cfg-row cfg-row--btn" @click="openAccessSheet('mcp')">
        <span class="cfg-row__meta"><strong>MCP</strong></span>
        <span class="cfg-row__ctrl">
          <span class="cfg-row__val">{{ mcpForm.enabled ? '已开启' : '未开启' }}</span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </span>
      </button>

      <button type="button" class="cfg-row cfg-row--btn" @click="openAccessSheet('token')">
        <span class="cfg-row__meta"><strong>API Token</strong></span>
        <span class="cfg-row__ctrl">
          <span class="cfg-row__val">{{ tokens.length }} 个</span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </span>
      </button>

      <button type="button" class="cfg-row cfg-row--btn" @click="checkStatus" :disabled="statusChecking">
        <span class="cfg-row__meta"><strong>连接状态检测</strong></span>
        <span class="cfg-row__ctrl">
          <span class="cfg-row__val">{{ statusChecking ? '检查中…' : '立即检查' }}</span>
          <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
        </span>
      </button>
    </div>
  </section>

    <transition name="veil">
      <div class="ui-sheet-mask" v-if="accessSheet" @click="closeAccessSheet"></div>
    </transition>
    <!-- WebDAV -->
    <transition name="access-panel">
    <section class="ui-sheet" v-if="accessSheet==='webdav'" role="dialog" aria-modal="true" aria-label="WebDAV 设置">
      <div class="ui-sheet__handle"></div>
      <header class="ui-sheet__head">
        <h2>WebDAV</h2>
        <button type="button" class="ui-sheet__close" @click="closeAccessSheet" aria-label="关闭"><i class="fas fa-xmark"></i></button>
      </header>
      <div class="ui-sheet__body">
        <div class="ui-group">
          <div class="ui-row ui-row--switch">
            <span class="ui-row__label">启用 WebDAV</span>
            <label class="ui-switch">
              <input type="checkbox" v-model="webdavForm.enabled" :aria-checked="String(webdavForm.enabled)" />
              <span></span>
            </label>
          </div>
        </div>

        <template v-if="webdavForm.enabled">
          <div class="ui-section-label" style="margin-top:22px">连接</div>
          <div class="ui-group">
            <div class="ui-field">
              <label class="ui-field__label">用户名</label>
              <input type="text" v-model="webdavForm.username" placeholder="kvault" autocomplete="off" spellcheck="false">
            </div>
            <div class="ui-field">
              <label class="ui-field__label">密码</label>
              <input type="password" v-model="webdavForm.password"
                     :placeholder="webdavHasPassword ? '留空不修改' : '至少 6 位'" autocomplete="new-password">
            </div>
            <div class="ui-row ui-row--switch">
              <span class="ui-row__label">只读</span>
              <label class="ui-switch">
                <input type="checkbox" v-model="webdavForm.readOnly" :aria-checked="String(webdavForm.readOnly)" />
                <span></span>
              </label>
            </div>
            <div class="ui-field">
              <label class="ui-field__label">存储</label>
              <span class="kv-choice"><select class="select" v-product-choice aria-label="WebDAV 存储" v-model="webdavForm.backend">
                <option v-for="opt in webdavBackendOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </select></span>
            </div>
            <div class="ui-field">
              <label class="ui-field__label">地址</label>
              <input type="text" :value="webdavServiceUrl" readonly @focus="$event.target.select()">
              <button type="button" class="ui-copy" :class="{'is-done': webdavAddrCopied}" @click="copyWebdavUrl" aria-label="复制地址">
                <i class="fas" :class="webdavAddrCopied ? 'fa-check' : 'fa-copy'"></i>
              </button>
            </div>
          </div>

          <div class="ui-actions">
            <button type="button" class="btn btn--lg btn--primary" :disabled="webdavSaving" @click="saveWebdavSettings">
              <i class="fas" :class="webdavSaving ? 'fa-circle-notch fa-spin' : 'fa-check'"></i>
              <span>{{ webdavSaving ? '保存中…' : '保存' }}</span>
            </button>
            <a class="btn btn--lg" href="/webdav.html" target="_blank" rel="noopener">打开接入页</a>
          </div>
          <button type="button" class="btn btn--danger" style="width:100%;margin-top:6px" :disabled="webdavSaving" @click="resetWebdavSettings">恢复默认</button>

          <div class="ui-section-label" style="margin-top:22px">挂载根目录</div>
          <div class="ui-group">
            <div class="ui-field">
              <label class="ui-field__label" for="adminDavRoot">目录</label>
              <select id="adminDavRoot" v-model="webdavMountSelected" :disabled="webdavMountDisabled" aria-describedby="adminDavRootStatus">
                <option v-if="webdavMount.status === 'missing'" value="__missing__" disabled>{{ webdavMount.rootPath }}（挂载已停用）</option>
                <option value="">文件库根目录（默认）</option>
                <option v-for="folder in webdavMount.folders" :key="folder" :value="folder">{{ folder }}</option>
              </select>
              <button type="button" class="ui-copy" :disabled="webdavMountLoading || webdavMountSaving" @click="loadWebdavMountRoot" aria-label="刷新文件夹列表" title="刷新文件夹列表">
                <i class="fas fa-rotate-right" :class="{ 'fa-spin': webdavMountLoading }"></i>
              </button>
            </div>
          </div>
          <p class="ui-note" id="adminDavRootStatus" role="status" v-if="webdavMountStatusText">{{ webdavMountStatusText }}</p>
          <p class="ui-note">保存后，所有使用 <code>/dav/</code> 的客户端都会看到所选目录的内容。切换前建议暂停备份任务。</p>
          <div class="ui-actions">
            <button type="button" class="btn btn--lg" :disabled="!webdavMountCanSave" @click="saveWebdavMountRoot">
              <i class="fas" :class="webdavMountSaving ? 'fa-circle-notch fa-spin' : 'fa-folder-tree'"></i>
              <span>{{ webdavMountSaving ? '保存中…' : '保存挂载目录' }}</span>
            </button>
          </div>
        </template>

        <p class="ui-note" v-else>关闭时 <code>/dav</code> 返回 404。</p>
      </div>
    </section>
    </transition>

    <!-- MCP -->
    <transition name="access-panel">
    <section class="ui-sheet" v-if="accessSheet==='mcp'" role="dialog" aria-modal="true" aria-label="MCP 设置">
      <div class="ui-sheet__handle"></div>
      <header class="ui-sheet__head">
        <h2>MCP</h2>
        <button type="button" class="ui-sheet__close" @click="closeAccessSheet" aria-label="关闭"><i class="fas fa-xmark"></i></button>
      </header>
      <div class="ui-sheet__body">
        <div class="ui-group">
          <div class="ui-row ui-row--switch">
            <span class="ui-row__label">启用 MCP</span>
            <label class="ui-switch">
              <input type="checkbox" v-model="mcpForm.enabled" :aria-checked="String(mcpForm.enabled)" />
              <span></span>
            </label>
          </div>
        </div>

        <template v-if="mcpForm.enabled">
          <div class="ui-section-label" style="margin-top:22px">连接</div>
          <div class="ui-group">
            <div class="ui-field">
              <label class="ui-field__label">地址</label>
              <input type="text" :value="mcpEndpointUrl" readonly @focus="$event.target.select()">
              <button type="button" class="ui-copy" :class="{'is-done': mcpAddrCopied}" @click="copyMcpEndpoint" aria-label="复制地址">
                <i class="fas" :class="mcpAddrCopied ? 'fa-check' : 'fa-copy'"></i>
              </button>
            </div>
            <div class="ui-row">
              <span class="ui-row__label">传输</span>
              <span class="ui-row__value">Streamable HTTP</span>
            </div>
          </div>

          <div class="ui-section-label" style="margin-top:22px">可用工具</div>
          <div class="ui-group">
            <div class="ui-row ui-row--switch" v-for="tool in mcpTools" :key="tool.name">
              <span class="ui-row__body">
                <span class="ui-row__title">{{ tool.label }}</span>
                <span class="ui-row__sub">{{ tool.name }} · {{ tool.scope }}</span>
              </span>
              <label class="ui-switch">
                <input type="checkbox" role="switch" :checked="tool.enabled"
                       :aria-checked="String(tool.enabled)"
                       @change="setMcpToolEnabled(tool, $event.target.checked)" />
                <span></span>
              </label>
            </div>
            <div class="ui-row" v-if="mcpTools.length === 0">
              <span class="ui-row__sub">正在加载工具清单…</span>
            </div>
          </div>
          <p class="ui-note">{{ mcpTools.length }} 个工具；关闭后不会下发给 Agent，仍受 Token scope 限制。</p>

          <div class="ui-actions">
            <button type="button" class="btn btn--lg btn--primary" :disabled="mcpSaving" @click="saveMcpSettings">
              <i class="fas" :class="mcpSaving ? 'fa-circle-notch fa-spin' : 'fa-check'"></i>
              <span>{{ mcpSaving ? '保存中…' : '保存' }}</span>
            </button>
            <a class="btn btn--lg" href="/webdav.html?tab=mcp" target="_blank" rel="noopener">打开接入页</a>
          </div>
          <button type="button" class="btn btn--danger" style="width:100%;margin-top:6px" :disabled="mcpSaving" @click="resetMcpSettings">恢复默认</button>
        </template>

        <p class="ui-note" v-else>关闭时 <code>/mcp</code> 返回 404。</p>
      </div>
    </section>
    </transition>

    <!-- API Token -->
    <transition name="access-panel">
    <section class="ui-sheet" v-if="accessSheet==='token'" role="dialog" aria-modal="true" aria-label="API Token">
      <div class="ui-sheet__handle"></div>
      <header class="ui-sheet__head">
        <h2>API Token</h2>
        <button type="button" class="ui-sheet__close" @click="closeAccessSheet" aria-label="关闭"><i class="fas fa-xmark"></i></button>
      </header>
      <div class="ui-sheet__body">


      <!-- 一次性密钥展示 -->
      <transition name="pop">
      <div class="token-secret" v-if="tokenSecret">
        <div class="token-secret-title">
          <i class="fas fa-circle-check"></i>
          <span>{{ tokenSecret.mode === 'rotate' ? '已轮换：新密钥仅显示这一次，旧密钥立即失效' : '创建成功：密钥仅显示这一次' }}</span>
        </div>
        <div class="token-secret-value">
          <code>{{ tokenSecret.token }}</code>
          <button class="btn" @click="copyTokenText(tokenSecret.token, '密钥已复制')"><i class="fas fa-copy"></i> 复制</button>
          <button class="mini-icon-btn" @click="tokenSecret = null" title="我已保存，隐藏"><i class="fas fa-xmark"></i></button>
        </div>
      </div>
      </transition>

      <!-- 创建 / 编辑 -->
      <div class="token-section">
        <div class="token-section-head">
          <h3 class="token-section-title">
            <i class="fas" :class="tokenEditingId ? 'fa-pen-to-square' : 'fa-plus'"></i>
            <span>{{ tokenEditingId ? ('编辑 Token：' + tokenEditingId) : '新建 Token' }}</span>
          </h3>
          <button class="btn" v-if="tokenEditingId" @click="resetTokenForm">取消编辑</button>
        </div>

        <div class="token-grid">
          <div class="token-field" v-if="!tokenEditingId">
            <label>名称</label>
            <input class="token-input" v-model="tokenForm.name" placeholder="例如 blog-bot" @keyup.enter="submitTokenForm">
          </div>
          <div class="token-field">
            <label>有效期</label>
            <select class="token-select" v-model.number="tokenForm.expiresInSeconds">
              <option :value="0">永久</option>
              <option :value="604800">7 天</option>
              <option :value="2592000">30 天</option>
              <option :value="7776000">90 天</option>
              <option :value="31536000">365 天</option>
            </select>
          </div>
        </div>

        <div class="token-field">
          <label>权限
            <q-tip>
              每个权限的作用见对应权限名上的悬停提示。
              <br>
              <strong>未勾选任何权限的 Token 无法调用任何 API</strong>，只能用于文件管理类操作。
            </q-tip>
          </label>
          <div class="seg">
            <button class="seg__opt" v-for="s in tokenScopeCatalog" :key="s.value"
                    :class="{'is-on': tokenForm.scopes.includes(s.value)}"
                    :title="s.desc" @click="toggleTokenScope(s.value)">
              <i class="fas fa-check" v-if="tokenForm.scopes.includes(s.value)"></i>{{ s.label }}
            </button>
          </div>
        </div>

        <div class="token-field">
          <label>存储后端</label>
          <div class="seg">
            <button class="seg__opt" v-for="name in tokenPolicyStorages" :key="name"
                    :class="{'is-on': tokenForm.allowedStorages.includes(name)}"
                    @click="toggleTokenStorage(name)">
              <i class="fas fa-check" v-if="tokenForm.allowedStorages.includes(name)"></i>{{ name }}
            </button>
          </div>
        </div>

        <div class="token-grid">
          <div class="token-field">
            <label>目录前缀</label>
            <input class="token-input" v-model="tokenForm.folderPrefix" placeholder="例如 blog（留空 = 不限制）">
          </div>
          <div class="token-field">
            <label>单文件上限</label>
            <input class="token-input" type="number" min="0" v-model.number="tokenForm.maxFileSizeMb" placeholder="0 = 不限制">
          </div>
        </div>

        <div class="ui-row ui-row--switch">
          <span class="ui-row__label">启用该 Token</span>
          <label class="ui-switch">
            <input type="checkbox" v-model="tokenForm.enabled">
            <span></span>
          </label>
        </div>

        <!-- 提交按钮。
             必须显式放一个按钮：此前 \`submitTokenForm\` 只挂在名称输入框的
             @keyup.enter 上，桌面端按回车能提交，**移动端没有回车键就无路可走**
             —— 表单填完却找不到任何可点的提交入口。
             桌面端按回车仍然照旧可用（未移除原快捷键）。 -->
        <div class="row" style="margin-top:12px">
          <button class="btn btn--primary" :disabled="tokenSubmitting" @click="submitTokenForm">
            <i class="fas" :class="tokenSubmitting ? 'fa-circle-notch fa-spin' : (tokenEditingId ? 'fa-floppy-disk' : 'fa-plus')"></i>
            <span>{{ tokenSubmitting ? '提交中…' : (tokenEditingId ? '保存修改' : '创建 Token') }}</span>
          </button>
          <button class="btn" v-if="tokenEditingId" :disabled="tokenSubmitting" @click="resetTokenForm">
            <i class="fas fa-xmark"></i>
            <span>取消编辑</span>
          </button>
        </div>

      </div>

      <div class="token-divider"></div>

      <!-- 列表 -->
      <div class="token-section no-margin">
        <div class="token-section-head">
          <h3 class="token-section-title"><i class="fas fa-list"></i><span>已有 Token（{{ tokenLoaded ? tokens.length : '—' }}）</span></h3>
          <button class="btn" :disabled="tokenLoading" @click="loadTokens">
            <i class="fas" :class="tokenLoading ? 'fa-circle-notch fa-spin' : 'fa-rotate'"></i> 刷新
          </button>
        </div>

        <transition name="fade" mode="out-in">
          <div role="status" v-if="!tokenLoaded && !tokenReadError" class="token-empty" key="loading"><i class="fas fa-circle-notch fa-spin"></i> 加载中…</div>
          <div v-else-if="tokenReadError && !tokens.length" class="rec-empty" key="token-error" role="alert">
            <span>Token读取失败：{{ tokenReadError }}</span>
            <button type="button" class="btn btn--sm" @click="loadTokens">重试</button>
          </div>
          <div v-else-if="!tokens.length" class="token-empty" key="empty">还没有任何 Token。</div>
          <component :is="tokenListWrap" v-else class="token-list" key="list" :name="tokenListLean ? undefined : 'list'" :tag="tokenListLean ? undefined : 'div'">
            <div class="token-row" v-for="t in tokens" :key="t.id" :class="{disabled: !t.enabled}">
              <div class="token-row-top">
                <span class="token-name">{{ t.name || '未命名' }}</span>
                <span class="token-preview">{{ t.tokenPreview || t.id }}</span>
                <span class="token-badge" :class="{off: !t.enabled}" :key="t.enabled ? 'on':'off'">{{ t.enabled ? '启用' : '已禁用' }}</span>
                <span class="token-badge warn" v-if="isTokenExpired(t)">已过期</span>
                <div class="token-row-actions">
                  <button class="mini-icon-btn" @click="startEditToken(t)" title="编辑"><i class="fas fa-pen"></i></button>
                  <button class="mini-icon-btn" @click="toggleTokenEnabled(t)" :title="t.enabled ? '禁用' : '启用'">
                    <i class="fas" :class="t.enabled ? 'fa-toggle-on' : 'fa-toggle-off'"></i>
                  </button>
                  <button class="mini-icon-btn" @click="rotateToken(t)" title="轮换密钥"><i class="fas fa-rotate"></i></button>
                  <button class="mini-icon-btn danger" @click="deleteToken(t)" title="删除"><i class="fas fa-trash"></i></button>
                </div>
              </div>
              <div class="token-row-meta">
                <span><i class="fas fa-shield-halved"></i> {{ (t.scopes && t.scopes.length) ? t.scopes.join(' / ') : '无权限' }}</span>
                <span><i class="fas fa-clock"></i> 创建 {{ formatTokenTime(t.createdAt) }}</span>
                <span><i class="fas fa-hourglass-half"></i> {{ formatTokenExpiry(t.expiresAt) }}</span>
                <span><i class="fas fa-bolt"></i> 调用 {{ t.usageCount || 0 }} 次</span>
                <span v-if="t.lastUsedAt"><i class="fas fa-history"></i> 最近 {{ formatTokenTime(t.lastUsedAt) }}</span>
                <span v-if="t.lastOperation"><i class="fas fa-tag"></i> {{ t.lastOperation }}</span>
                <span v-if="tokenPoliciesLabel(t)"><i class="fas fa-filter"></i> {{ tokenPoliciesLabel(t) }}</span>
              </div>
            </div>
          </component>
        </transition>
      </div>

      </div>
    </section>
    </transition>



  </template>
  <template v-if="settingsGroup==='site' && groupReady">
  <!-- ===== 系统设置：网站信息 ===== -->
  <section class="cfg-section">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title">网站信息</h2>
      <div class="cfg-group-ops">
        <button v-if="cfgSaveFailed.branding && brandingDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('branding')">重试保存</button>
        <span v-else-if="brandingSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
        <button v-else-if="brandingSource === 'kv'" type="button" class="cfg-reset-link" @click="resetBrandingSettings">恢复默认</button>
      </div>
    </div>

    <div class="cfg-group">
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>站点名称</strong></div>
        <div class="cfg-row__ctrl">
          <input class="cfg-input" type="text" maxlength="120" v-model="brandingForm.siteName"
                 @input="scheduleAutoSave('branding')" @change="flushAutoSave('branding')"
                 placeholder="K-Vault-Next" aria-label="站点名称" />
        </div>
      </div>

      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>浏览器标题</strong></div>
        <div class="cfg-row__ctrl">
          <input class="cfg-input" type="text" maxlength="120" v-model="brandingForm.siteTitle"
                 @input="scheduleAutoSave('branding')" @change="flushAutoSave('branding')"
                 placeholder="K-Vault-Next" aria-label="浏览器标题" />
        </div>
      </div>
    </div>
  </section>

  <section class="cfg-section" aria-labelledby="office-online-title">
    <div class="cfg-group-head">
      <span class="cfg-group-title">在线预览</span>
    </div>
    <div class="cfg-group">
      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong id="office-online-title">Microsoft Office 在线预览</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" role="switch" aria-labelledby="office-online-title"
                   :checked="officeOnlineEnabled" :disabled="settingsLoading || officeOnlineSaving"
                   @change="saveOfficeOnline($event.target.checked)">
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
    </div>
  </section>

  <!-- ===== 系统设置：直链防盗链 ===== -->
  <section class="cfg-section">
    <div class="cfg-group-head">
      <h2 class="cfg-group-title">Show 展示设置</h2>
      <div class="cfg-group-ops">
        <a class="cfg-reset-link" :href="'/show?preview_style=' + showForm.style" target="_blank" rel="noopener">预览</a>
        <button type="button" class="cfg-reset-link" @click="openShowManager">管理作品</button>
        <button v-if="cfgSaveFailed.show && showDirty" type="button" class="cfg-reset-link" @click="flushAutoSave('show')">重试保存</button>
        <span v-else-if="showConfigSaving" class="cfg-pill cfg-pill--custom">保存中…</span>
        <button v-else-if="showConfigSource === 'kv'" type="button" class="cfg-reset-link" @click="resetShowSettings">恢复默认</button>
      </div>
    </div>

    <div class="cfg-group">
      <div class="cfg-row cfg-row--picker" :class="{'is-picker-open': openMenu==='picker:showStyle'}"
           @click.stop="toggleCfgPicker('picker:showStyle', $event.currentTarget)">
        <div class="cfg-row__meta"><strong>展示样式</strong></div>
        <div class="cfg-row__ctrl">
          <button type="button" class="cfg-picker-val" aria-haspopup="listbox"
                  :aria-expanded="String(openMenu==='picker:showStyle')" aria-label="Show 展示样式">
            <span>{{ showStyleLabel }}</span>
            <svg class="cfg-picker-arrows" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3"/>
            </svg>
          </button>
        </div>
        <transition name="cfg-pop">
          <div v-if="openMenu==='picker:showStyle'" :class="['cfg-popover', {'is-up': menuUp}]"
               role="listbox" aria-label="Show 展示样式" @click.stop>
            <button type="button" v-for="opt in showStyleOptions" :key="opt.value"
                    class="cfg-popover__opt" :class="{'is-selected': showForm.style === opt.value}"
                    role="option" :aria-selected="String(showForm.style === opt.value)"
                    @click="pickShowStyle(opt.value)">
              <span>{{ opt.label }}</span>
              <svg v-if="showForm.style === opt.value" class="cfg-popover__check" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20 6 9 17l-5-5"/>
              </svg>
            </button>
          </div>
        </transition>
      </div>

      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong>开放公开 Show 页面</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="showForm.enabled" role="switch"
                   :aria-checked="String(showForm.enabled)"
                   @change="flushAutoSave('show')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>

      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong>显示分享按钮</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="showForm.showShareButton" role="switch"
                   :aria-checked="String(showForm.showShareButton)"
                   @change="flushAutoSave('show')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>

      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong>显示标签筛选栏</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="showForm.showTagFilter" role="switch"
                   :aria-checked="String(showForm.showTagFilter)"
                   @change="flushAutoSave('show')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>

      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong>卡片显示标题与说明</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="showForm.showCaptions" role="switch"
                   :aria-checked="String(showForm.showCaptions)"
                   @change="flushAutoSave('show')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>

      <div class="cfg-row cfg-row--switch">
        <div class="cfg-row__meta"><strong>允许灯箱下载原文件</strong></div>
        <div class="cfg-row__ctrl">
          <label class="switch">
            <input type="checkbox" v-model="showForm.allowDownload" role="switch"
                   :aria-checked="String(showForm.allowDownload)"
                   @change="flushAutoSave('show')" />
            <span class="switch__track"></span>
            <span class="switch__thumb"></span>
          </label>
        </div>
      </div>
    </div>

    <div class="cfg-group-head" style="margin-top:12px">
      <span class="cfg-group-title">封面与分页</span>
    </div>
    <div class="cfg-group">
      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>页面主标题</strong></div>
        <div class="cfg-row__ctrl">
          <input class="cfg-input" type="text" maxlength="40" v-model="showForm.title"
                 @input="scheduleAutoSave('show')" @change="flushAutoSave('show')"
                 :placeholder="showConfigEnvBaseline.title || 'Show'" aria-label="Show 主标题" />
        </div>
      </div>

      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>封面眉标</strong></div>
        <div class="cfg-row__ctrl">
          <input class="cfg-input" type="text" maxlength="40" v-model="showForm.eyebrow"
                 @input="scheduleAutoSave('show')" @change="flushAutoSave('show')"
                 :placeholder="showConfigEnvBaseline.eyebrow || '影像手记'" aria-label="Show 眉标" />
        </div>
      </div>

      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>封面简介</strong></div>
        <div class="cfg-row__ctrl">
          <input class="cfg-input" type="text" maxlength="160" v-model="showForm.intro"
                 @input="scheduleAutoSave('show')" @change="flushAutoSave('show')"
                 :placeholder="showConfigEnvBaseline.intro || '简介'" aria-label="Show 封面简介" />
        </div>
      </div>

      <div class="cfg-row">
        <div class="cfg-row__meta"><strong>每页加载数量</strong></div>
        <div class="cfg-row__ctrl">
          <div class="cfg-num-wrap">
            <input type="number" min="6" max="36" step="1" v-model.number="showForm.pageSize"
                   @input="scheduleAutoSave('show')" @change="flushAutoSave('show')"
                   aria-label="每页加载数量" />
            <span class="cfg-num-unit">条/页</span>
          </div>
        </div>
      </div>
    </div>
  </section>
  </template>

  </section>

  <!-- /① 文件浏览 -->

  <!-- ===== 底部批量操作栏（进出场由 <transition name="bar"> 统一负责） =====
       ⚠️ :duration 必须显式声明，别让 Vue 自己嗅探。
       背景（实测 bug：长按进入多选 → 点「完成」→ 底栏不消失）：
       Vue 判定离场完成的规则是「读取元素上所有 transition/animation 的时长，
       取最大值，等对应事件」。而 .batch-dock 自身带着一条静态配色过渡
       （transition: background-color .45s, border-color .45s,
       box-shadow .45s —— 见样式区），它比 .bar-leave-active 的
       animation(0.2s) 更长。那条 transition 的底层属性在离场时并不变化，
       永远不会派发 transitionend，于是 Vue 一直等它 —— 节点就永久残留在
       DOM 里（数据已清空、v-if 已为假，但节点不销毁，视觉上就是底栏不走）。
       :duration 直接给出 { enter: 340, leave: 200 }，与两个关键帧严格对齐，
       Vue 改用定时器收尾，不再嗅探、不再依赖事件是否真的派发 -->
  <transition name="bar" :duration="{ enter: 340, leave: 200 }">
  <div class="batch-dock" v-if="activeSection==='files' && (longPressActive || selectedCount)" role="group" aria-label="批量操作">
    <div class="batch-dock__info" role="status">
      <span>已选 <strong>{{ selectedCount }}</strong> 项</span>
      <small v-if="offPageSelectionCount">{{ offPageSelectionCount }} 项在其他页</small>
    </div>
    <div class="batch-dock__actions">
      <button class="dock-act" type="button" :disabled="!pageEntries.length" @click="toggleSelectAllPage()"
              :aria-label="allPageSelected ? '取消选中本页' : '全选本页'">
        <i class="fas fa-check-double" aria-hidden="true"></i><span>{{ allPageSelected ? '取消本页' : '全选本页' }}</span>
      </button>
      <button v-if="canShareSelection" class="dock-act" type="button" @click="shareSelected()">
        <i class="fas fa-share-nodes" aria-hidden="true"></i><span>分享</span>
      </button>
      <button v-if="selectedCount" class="dock-act" type="button" @click="openMoveSelected">
        <i class="fas fa-folder-tree" aria-hidden="true"></i><span>移动到</span>
      </button>
      <button v-if="selectedCount" class="dock-act" type="button" aria-haspopup="menu"
              @click="showFileActions(null, $event.currentTarget, $event)">
        <i class="fas fa-ellipsis" aria-hidden="true"></i><span>更多</span>
      </button>
      <button class="dock-act" type="button" @click="finishFileSelection" aria-label="退出选择">
        <i class="fas fa-xmark" aria-hidden="true"></i><span>完成</span>
      </button>
    </div>
  </div>
  </transition>

  </main>
  <!-- /.section-host -->

  <dialog ref="fileActionDialog" class="file-action-dialog kv-command-surface"
          :aria-label="fileActionItem ? (fileActionItem.trashEntry ? fileActionItem.name : entryName(fileActionItem)) + '的操作' : \`已选 \${selectedCount} 项的操作\`"
          @click.self="closeFileActions()" @cancel.prevent="closeFileActions()" @close="restoreFileActionFocus">
    <div class="file-action-body" role="menu">
      <div v-for="group in fileActionGroups" :key="group[0].id" class="file-action-group">
        <button v-for="action in group" :key="action.id" type="button" role="menuitem" :disabled="action.disabled"
                :class="['file-action-opt', 'kv-command-item', {'is-danger': action.danger}]"
                @click="runFileAction(action)">
          <span>{{ action.label }}</span>
          <svg class="file-action-opt__ico" viewBox="0 0 24 24" aria-hidden="true">
            <path v-for="(d, idx) in fileActionIcon(action.icon)" :key="idx" :d="d"/>
          </svg>
        </button>
      </div>
    </div>
  </dialog>

  <dialog ref="showPublishDialog" class="dialog-panel show-manager" aria-labelledby="show-publish-title"
          @cancel="showBusy && $event.preventDefault()" @close="showPublishFiles = []">
    <div class="show-manager__heading">
      <h2 id="show-publish-title" class="dialog-title"><i class="fas fa-images" aria-hidden="true"></i>发布到 Show</h2>
      <button type="button" class="icon-round" aria-label="关闭" :disabled="showBusy" @click="$refs.showPublishDialog.close()"><i class="fas fa-xmark" aria-hidden="true"></i></button>
    </div>
    <p class="dialog-message">可以修改作品在 Show 上显示的名称。相同标签会叠在一起，发布后访客即可浏览。</p>
    <form class="show-manager__edit" @submit.prevent="submitShowPublication">
      <label>标签（选填）
        <input class="dialog-input" v-model="showPublishTag" placeholder="例如：山间周末" maxlength="40" :disabled="showBusy">
      </label>
      <div class="show-publish__files">
        <label v-for="file in showPublishFiles" :key="file.key">展示名称 · {{ file.name }}
          <input class="dialog-input" v-model="file.title" :placeholder="file.name" maxlength="120" :disabled="showBusy">
        </label>
      </div>
      <p v-if="showPublishError" class="dialog-error" role="alert">{{ showPublishError }}</p>
      <div class="dialog-actions">
        <button type="button" class="btn" :disabled="showBusy" @click="$refs.showPublishDialog.close()">取消</button>
        <button type="submit" class="btn btn--primary" :disabled="showBusy || !showPublishFiles.length">{{ showBusy ? '正在发布…' : '发布作品' }}</button>
      </div>
    </form>
  </dialog>

  <dialog ref="showDialog" class="dialog-panel show-manager" aria-labelledby="show-manager-title" @close="showEditing = null">
    <div class="show-manager__heading">
      <h2 id="show-manager-title" class="dialog-title"><i class="fas fa-images" aria-hidden="true"></i>管理 Show</h2>
      <button type="button" class="icon-round" aria-label="关闭" @click="$refs.showDialog.close()"><i class="fas fa-xmark" aria-hidden="true"></i></button>
    </div>
    <p class="dialog-message">在文件列表中选择图片或视频，点击「添加到 Show」发布。任何访客都可以浏览已经发布的作品。</p>
    <div class="show-manager__links">
      <a class="btn" href="/show" target="_blank" rel="noopener">打开 Show</a>
      <button type="button" class="btn" @click="copyText(baseURL + '/show')">复制 Show 链接</button>
    </div>

    <p v-if="showError" class="dialog-message" role="status">{{ showError }}</p>
    <p v-else-if="!showEntries.length" class="dialog-message" role="status">{{ showLoading ? '正在载入作品…' : '还没有发布作品。' }}</p>

    <ul v-if="showEntries.length" class="show-manager__list">
      <li v-for="entry in showEntries" :key="entry.id" class="show-manager__entry">
        <div class="show-manager__entry-row">
          <div class="show-manager__work">
            <strong>{{ entry.title }}</strong>
            <span>{{ entry.kind === 'image' ? '图片' : entry.kind === 'video' ? '视频' : '原文件已不可公开' }}<template v-if="entry.tag"> · #{{ entry.tag }}</template></span>
          </div>
          <div class="show-manager__entry-actions">
            <button type="button" class="btn" :disabled="showBusy" @click="editShowEntry(entry)">编辑文案</button>
            <button type="button" class="btn" :disabled="showBusy" @click="removeShowEntry(entry)">撤下</button>
          </div>
        </div>
        <form v-if="showEditing?.id === entry.id" class="show-manager__edit" @submit.prevent="saveShowEntry(entry)">
          <label>展示名称<input class="dialog-input" v-model="showEditing.title" :placeholder="entry.fileName" maxlength="120"></label>
          <label>标签<input class="dialog-input" v-model="showEditing.tag" maxlength="40"></label>
          <label>说明<textarea class="dialog-input" v-model="showEditing.caption" rows="3" maxlength="800"></textarea></label>
          <div class="dialog-actions">
            <button type="button" class="btn" :disabled="showBusy" @click="showEditing = null">取消</button>
            <button type="submit" class="btn btn--primary" :disabled="showBusy">保存</button>
          </div>
        </form>
        <p v-else-if="entry.caption" class="show-manager__caption">{{ entry.caption }}</p>
      </li>
    </ul>
    <button v-if="showNext || showError" type="button" class="btn" :disabled="showLoading" @click="loadShowEntries(showNext)">
      {{ showLoading ? '载入中…' : showError ? '重试' : '查看更多' }}
    </button>
  </dialog>

  <!-- ===== 通用对话框（遮罩淡入 + 面板回弹放大）
       注意：危险操作点遮罩不关闭（HIG：不可逆操作不得因误触外部而取消）
       ============================================================ -->
  <transition name="dialog">
  <div class="overlay dialog-overlay" v-if="dialog.visible" @click.self="dialog.danger || dialogCancel()">
    <div class="dialog-panel">
      <h2 class="dialog-title" :class="{danger: dialog.danger}">
        <i :class="dialog.danger ? 'fas fa-triangle-exclamation' : 'fas fa-circle-info'"></i>
        <span>{{ dialog.title }}</span>
      </h2>
      <div class="dialog-message" v-if="dialog.message" v-html="dialog.message"></div>
      <div class="dialog-message" v-if="dialog.html" v-html="dialog.html"></div>
      <input v-if="dialog.input" ref="dialogInput" class="dialog-input" type="text"
             v-model="dialog.value" @keyup.enter="dialogOk" :placeholder="dialog.placeholder||''">
      <div class="dialog-actions">
        <button class="btn" @click="dialogCancel" v-if="dialog.showCancel!==false">取消</button>
        <button class="btn" :class="dialog.danger ? 'btn--danger-solid' : 'btn--primary'" @click="dialogOk">
          {{ dialog.okText || '确定' }}
        </button>
      </div>
    </div>
  </div>
  </transition>
  <!-- ===== 新建 / 重命名：同一个单名称编辑器，不接受路径 ===== -->
  <dialog ref="folderCreateDialog" class="folder-create-dialog admin-file-modal" aria-labelledby="folder-create-title"
          aria-describedby="folder-create-location" @cancel.prevent="closeFolderCreate" @click.self="closeFolderCreate" @close="restoreFolderDialogFocus">
    <form class="folder-create-form" @submit.prevent="submitCreateFolder">
      <header class="cfg-head">
        <div class="cfg-head__text">
          <h2 id="folder-create-title" class="cfg-head__title">{{ folderCreate.source ? '重命名目录' : '新建目录' }}</h2>
          <p id="folder-create-location" class="cfg-head__sub">位置：{{ folderCreate.parent || '根目录' }}</p>
        </div>
      </header>
      <div class="cfg-row folder-create-field">
        <label class="cfg-row__meta" for="folder-create-name"><strong>目录名称</strong></label>
        <div class="cfg-row__ctrl">
          <input id="folder-create-name" ref="folderCreateName" v-model="folderCreate.name" class="cfg-input" type="text"
                 placeholder="例如：学习笔记" autocomplete="off" autofocus
                 :aria-invalid="folderCreate.error ? 'true' : null"
                 :aria-describedby="folderCreate.error ? 'folder-create-error' : null"
                 @input="folderCreate.error = ''">
        </div>
      </div>
      <p v-if="folderCreate.error" id="folder-create-error" class="folder-create-error" role="alert">{{ folderCreate.error }}</p>
      <div class="folder-create-actions">
        <button class="btn" type="button" @click="closeFolderCreate">取消</button>
        <button class="btn btn--primary" type="submit" :disabled="!!folderCreate.source && folderCreate.name.trim() === folderCreate.source.split('/').pop()">{{ folderCreate.source ? '保存名称' : '创建' }}</button>
      </div>
    </form>
  </dialog>
  <!-- ===== 在当前目录内直接上传 ===== -->
  <div v-if="activeSection === 'files' && adminUpload.pageDrag" class="admin-upload-page-drag" aria-hidden="true">
    <div class="kv-transfer-drop dragover">
      <span class="kv-transfer-drop__icon"><i class="fas fa-cloud-arrow-up"></i></span>
      <p class="kv-transfer-drop__title">拖放文件到当前目录</p>
      <p class="kv-transfer-drop__hint">{{ folderPath || '根目录' }} · 松开后可预览并确认</p>
    </div>
  </div>
  <dialog ref="adminUploadDialog" class="admin-upload-dialog admin-file-modal" aria-labelledby="admin-upload-title"
          aria-describedby="admin-upload-location" @cancel.prevent="cancelAdminUploadDialog" @close="resetAdminUpload"
          @dragenter="onAdminUploadModalDrag" @dragover="onAdminUploadModalDrag"
          @dragleave="onAdminUploadModalDrag" @drop="onAdminUploadModalDrag">
    <form class="admin-upload-form" @submit.prevent="startAdminUpload">
      <header class="cfg-head">
        <div class="cfg-head__text">
          <h2 id="admin-upload-title" class="cfg-head__title">上传文件</h2>
          <p id="admin-upload-location" class="cfg-head__sub">目标目录：{{ adminUpload.folderPath || '根目录' }}</p>
        </div>
      </header>
      <input ref="adminUploadInput" type="file" multiple hidden @change="onAdminUploadPicked">
      <button v-if="!adminUpload.started" class="kv-transfer-drop admin-upload-drop" type="button"
              :class="{dragover: adminUpload.modalDrag}" @click="chooseAdminUploadFiles" autofocus>
        <span class="kv-transfer-drop__icon" aria-hidden="true"><i class="fas fa-cloud-arrow-up"></i></span>
        <span class="kv-transfer-drop__title">选择文件</span>
        <span class="kv-transfer-drop__hint">也可把文件拖进来</span>
      </button>
      <div class="cfg-group admin-upload-storage">
        <div ref="adminUploadStorage" class="cfg-row admin-upload-node"
             :class="{'cfg-row--picker': adminUploadCanPickStorage, 'is-picker-open': openMenu === 'picker:adminUploadStorage'}"
             @click.stop="toggleAdminUploadStorage($event)">
          <div class="cfg-row__meta">
            <strong id="admin-upload-node-label">存储位置</strong>
            <span v-if="adminUploadTarget && adminUploadTarget.maxBytes">单个文件最多 {{ formatSize(adminUploadTarget.maxBytes) }}</span>
          </div>
          <div class="cfg-row__ctrl">
            <button ref="adminUploadStorageButton" id="admin-upload-node" type="button" class="cfg-picker-val"
                    :disabled="!adminUploadCanPickStorage"
                    aria-labelledby="admin-upload-node-label admin-upload-node-value" aria-haspopup="listbox"
                    :aria-controls="openMenu === 'picker:adminUploadStorage' ? 'admin-upload-node-options' : null"
                    :aria-expanded="String(openMenu === 'picker:adminUploadStorage')"
                    @keydown.down.prevent.stop="openAdminUploadStorageByKeyboard">
              <span id="admin-upload-node-value">{{ adminUploadTarget?.label || (adminUpload.loading ? '正在读取…' : '没有可用存储') }}</span>
              <svg v-if="adminUploadCanPickStorage" class="cfg-picker-arrows" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5 6.2 8 3.2l3 3M5 9.8 8 12.8l3-3"/>
              </svg>
            </button>
          </div>
          <transition name="cfg-pop">
            <div v-if="openMenu === 'picker:adminUploadStorage'" id="admin-upload-node-options"
                 :class="['cfg-popover', {'is-up': menuUp}]" role="listbox"
                 aria-labelledby="admin-upload-node-label" @click.stop
                 @keydown="navigateAdminUploadStorage">
              <button type="button" v-for="node in adminUpload.targets" :key="node.id"
                      class="cfg-popover__opt" :class="{'is-selected': adminUpload.storage === node.id}"
                      role="option" :aria-selected="String(adminUpload.storage === node.id)"
                      @click="pickAdminUploadStorage(node.id)">
                <span>{{ node.label }}</span>
                <svg v-if="adminUpload.storage === node.id" class="cfg-popover__check" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5"/>
                </svg>
              </button>
            </div>
          </transition>
        </div>
      </div>
      <p v-if="adminUpload.optionsError" class="admin-upload-note admin-upload-note--error" role="alert">
        {{ adminUpload.optionsError }}
        <button class="btn btn--ghost btn--sm" type="button" @click="loadAdminUploadTargets">重试</button>
      </p>
      <p v-else-if="!adminUpload.loading && !adminUpload.targets.length" class="admin-upload-note" role="status">请先在部署中配置存储位置。</p>
      <p v-if="adminUpload.fileNotice" class="admin-upload-note" role="status">{{ adminUpload.fileNotice }}</p>
      <ul v-if="adminUpload.files.length" ref="adminUploadQueue" class="admin-upload-queue"
          role="list" tabindex="-1" aria-label="上传文件列表">
        <li v-for="item in adminUpload.files" :key="item.id" class="kv-transfer-card admin-upload-row">
          <span class="kv-transfer-card__icon" aria-hidden="true"><i :class="formatFileIcon(item.file.name, item.file.type)"></i></span>
          <div class="kv-transfer-card__body">
            <strong class="kv-transfer-card__name">{{ item.file.name }}</strong>
            <div class="kv-transfer-card__meta" :data-transfer-state="item.state">
              <span v-if="item.state === 'uploading'">{{ formatSize(item.bytes) }} / {{ formatSize(item.file.size) }}</span>
              <span v-else>{{ formatSize(item.file.size) }}</span>
              <span class="kv-transfer-card__status" :class="adminUploadStatusClass(item)">
                {{ adminUploadStatus(item) }}
              </span>
            </div>
            <div v-if="item.state === 'uploading'" class="admin-transfer-meter"
                 :style="{ '--admin-transfer-progress': Number.isFinite(item.percent) ? item.percent / 100 : 0 }">
              <progress class="kv-transfer-progress admin-transfer-meter__value" :value="item.percent" max="100"
                        :aria-label="item.file.name + '的上传进度'"></progress>
              <div class="kv-transfer-progress" aria-hidden="true">
                <div class="progress__val admin-transfer-meter__fill"></div>
              </div>
            </div>
            <p v-if="item.note" class="kv-transfer-card__detail" :class="{'kv-transfer-card__detail--error': item.state === 'failed'}">{{ item.note }}</p>
          </div>
          <div class="kv-transfer-card__actions" v-if="!adminUpload.started || item.state === 'uploading' || (!adminUpload.busy && item.retryable && ['failed', 'cancelled'].includes(item.state))">
            <button v-if="!adminUpload.started" class="btn btn--ghost btn--sm" type="button"
                    :aria-label="'移除 ' + item.file.name" @click="removeAdminUploadFile(item)">移除</button>
            <button v-else-if="item.state === 'uploading'" class="btn btn--ghost btn--sm" type="button"
                    :aria-label="'取消上传 ' + item.file.name" :disabled="item.cancelling" @click="cancelAdminUploadFile(item)">取消</button>
            <button v-else class="btn btn--ghost btn--sm" type="button"
                    :aria-label="'重试 ' + item.file.name" @click="retryAdminUpload(item)">重试</button>
          </div>
        </li>
      </ul>
      <p v-if="adminUploadResult" class="admin-upload-note" role="status">{{ adminUploadResult }}</p>
      <div class="admin-upload-actions">
        <a class="btn btn--sm" :href="'/upload?from=files&amp;folder='+encodeURIComponent(adminUpload.folderPath || '')">高级上传台</a>
        <button v-if="adminUpload.busy" class="btn" type="button"
                :disabled="adminUpload.stopRequested" @click="cancelAdminUploadBatch">停止队列</button>
        <button v-else class="btn" type="button" @click="closeAdminUpload">{{ adminUpload.started ? '关闭' : '取消' }}</button>
        <button v-if="adminUpload.started" type="button" class="btn" @click="viewAdminUploadTransfers">在传输中查看</button>
        <button v-if="!adminUpload.started" class="btn btn--primary" type="submit" :disabled="!adminUploadCanStart">开始上传</button>
      </div>
    </form>
  </dialog>
  <!-- ===== 逐层浏览目标目录；浏览、建目录和移动分别确认 ===== -->
  <dialog ref="movePickerDialog" class="folder-create-dialog folder-move-dialog admin-file-modal"
          aria-labelledby="move-picker-title" aria-describedby="move-picker-source"
          @cancel.prevent="closeMovePicker" @click.self="closeMovePicker" @close="restoreFolderDialogFocus">
    <div v-if="moveVisible" class="folder-move-body" :aria-busy="moveBusy">
      <header class="cfg-head">
        <div class="cfg-head__text">
          <h2 id="move-picker-title" ref="movePickerHeading" class="cfg-head__title" tabindex="-1">{{ moveDialogTitle }}</h2>
          <p id="move-picker-source" class="cfg-head__sub">{{ moveSourceSummary }}</p>
        </div>
      </header>
      <div class="folder-move-nav">
        <button v-if="moveTarget" class="tool-btn folder-move-up" type="button" aria-label="返回上一级" title="返回上一级"
                :disabled="moveBusy" @click="browseMoveTarget(moveParentPath(moveTarget))">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 19-7-7 7-7M5 12h14"/></svg>
        </button>
        <nav ref="moveBreadcrumbs" class="toolbar-crumbs" aria-label="移动目标位置">
          <span v-for="(crumb, index) in moveCrumbs" :key="crumb.path" class="folder-crumb-segment">
            <svg v-if="index" class="lucide-ico lucide-ico--xs folder-crumb-sep" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
            <button v-if="crumb.path !== moveTarget" type="button" class="folder-crumb entry-location" :title="crumb.name"
                    :disabled="moveBusy" @click="browseMoveTarget(crumb.path)">{{ crumb.name }}</button>
            <span v-else class="folder-crumb" aria-current="location" tabindex="-1" :title="crumb.path || crumb.name">{{ crumb.name }}</span>
          </span>
        </nav>
      </div>
      <div class="folder-move-tools">
        <label class="search-box">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
          <input type="search" v-model="moveSearch" :disabled="moveBusy" @input="moveLimit=50"
                 aria-label="筛选当前目录的文件夹" placeholder="筛选当前目录">
        </label>
        <button ref="moveNewToggle" class="tool-btn" type="button" :aria-expanded="moveNewOpen"
                :disabled="moveBusy || folderLoading || !!folderLoadError" @click="toggleMoveNew">
          <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/><path d="M12 10v6m-3-3h6"/></svg>
          新建目录
        </button>
      </div>
      <form v-if="moveNewOpen" class="folder-move-new" @submit.prevent="createMoveDestination">
        <div class="cfg-row folder-create-field">
          <label class="cfg-row__meta" for="move-new-name"><strong>目录名称</strong></label>
          <div class="cfg-row__ctrl">
            <input ref="moveNewName" id="move-new-name" class="cfg-input" v-model="newFolder" type="text" placeholder="输入目录名称"
                   autocomplete="off" :disabled="moveBusy" :aria-invalid="moveNewError ? 'true' : null"
                   :aria-describedby="moveNewError ? 'move-new-error' : null" @input="moveNewError=''">
          </div>
        </div>
        <p v-if="moveNewError" class="folder-create-error" id="move-new-error" role="alert">{{ moveNewError }}</p>
        <div class="folder-create-actions">
          <button class="tool-btn" type="button" :disabled="moveBusy" @click="toggleMoveNew">收起</button>
          <button class="btn btn--sm" type="submit" :disabled="moveBusy || !newFolder.trim()">创建并进入</button>
        </div>
      </form>
      <div class="cfg-group folder-move-list" ref="moveFolderList" aria-label="当前目录的子文件夹">
        <p v-if="folderLoading" class="folder-move-note folder-move-empty" role="status">正在加载目录…</p>
        <div v-else-if="folderLoadError" class="folder-move-empty">
          <p class="folder-move-note" role="alert">目录载入失败</p>
          <button type="button" class="tool-btn" @click="loadFolders">重试</button>
        </div>
        <template v-else>
          <button v-for="f in moveOptions.slice(0,moveLimit)" :key="f.path" type="button" class="cfg-row cfg-row--btn"
                  :aria-label="'进入 ' + f.name" :title="f.name" :disabled="moveBusy" @click="browseMoveTarget(f.path)">
            <svg class="lucide-ico folder-move-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/></svg>
            <span class="cfg-row__meta"><strong>{{ f.name }}</strong></span>
            <svg class="cfg-row__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
          </button>
          <button v-if="moveOptions.length > moveLimit" class="tool-btn" type="button" :disabled="moveBusy" @click="moveLimit+=50">显示更多目录</button>
          <p v-if="!moveOptions.length" class="folder-move-note folder-move-empty" role="status">{{ moveSearch.trim() ? '当前目录没有匹配的文件夹' : '没有可进入的子目录' }}</p>
        </template>
      </div>
      <p v-if="moveError" class="folder-create-error" role="alert">{{ moveError }}</p>
      <p v-else-if="moveBlockReason" class="folder-move-note" role="status">{{ moveBlockReason }}</p>
      <div class="folder-create-actions">
        <button class="btn" type="button" :disabled="moveBusy" @click="closeMovePicker">取消</button>
        <button class="btn btn--primary" type="button" :disabled="moveBusy || moveNewOpen || folderLoading || !!folderLoadError || !!moveBlockReason" @click="confirmMove">
          {{ moveBusy && !moveNewOpen ? '正在移动…' : '移动到此处' }}
        </button>
      </div>
    </div>
  </dialog>

  <!-- ===== 创建合集分享对话框 =====
       把选中的多个文件聚合成一个 /s/:slug 分享链接。
       与「分享管理」面板的单文件分享是两套东西：那个管的是每个文件自己的
       分享属性，这里建的是一个独立合集实体。 -->
  <transition name="dialog">
  <div class="overlay" v-if="bundleVisible" @click.self="closeBundleShare">
    <div class="dialog-panel">
      <h2 class="dialog-title">
        <i class="fas fa-share-nodes"></i>
        <span>{{ bundleDialogTitle }}</span>
      </h2>

      <!-- 形态切换：目录分享此前只存在于 index，admin 完全没有入口。
           两个形态共用同一个对话框与同一套后端接口，切换只是改成员来源。 -->
      <div class="seg seg--bar" v-if="!bundleEditKind">
        <button type="button" class="seg__opt"
                :class="{'is-on': bundleMode === 'files'}"
                :disabled="!bundleFiles.length"
                @click="bundleMode = 'files'">
          <i class="fas fa-layer-group"></i> 选中的文件<template v-if="bundleFiles.length">（{{ bundleFiles.length }}）</template>
        </button>
        <button type="button" class="seg__opt"
                :class="{'is-on': bundleMode === 'folder'}"
                @click="bundleMode = 'folder'">
          <i class="fas fa-folder-tree"></i> 整个目录
        </button>
      </div>

      <div class="dialog-message">
        <template v-if="bundleMode === 'folder'">
          将把<strong>{{ (bundleFolder && (bundleFolder.path || '根目录')) || '当前目录' }}</strong>
          作为一个实时分享链接：之后往该目录增删文件，分享页会自动同步。
        </template>
        <template v-else>
          已选 <strong>{{ bundleFileNames.length }}</strong> 个文件，将{{ bundleFiles.length === 1 ? '为其生成' : '合并为' }}一个分享链接。
        </template>
      </div>

      <div class="dialog-message" style="font-size:.78rem;color:var(--text-muted);word-break:break-all">
        {{ bundleTargetLabel }}
      </div>

      <!-- 用设计系统的 .check 组件而不是裸 <input type="checkbox">：
           后者在 admin 里完全没有样式来源（.share-keep 定义在 index.css，
           而 admin 不引那个文件），会渲染成浏览器默认的方形复选框，
           和整页的圆角胶囊风格对不上。
           真 input 放在 .check 内部 —— .check 自带 \`input{opacity:0;width:0}\`
           把它藏起来，只保留 v-model 的可访问性与键盘操作。 -->
      <label class="share-keep-check" v-if="bundleMode === 'folder'">
        <span class="check" :class="{ on: bundleFolder.includeSubfolders }">
          <input type="checkbox" v-model="bundleFolder.includeSubfolders" />
          <i class="fas fa-check"></i>
        </span>
        <span>同时包含子目录中的文件</span>
      </label>

      <!-- 分享标题 / 说明：以前分享页只能显示系统拼出来的名字，
           分享者想解释一句"这是未压缩原图"都无处可写。 -->
      <div class="field-col mb-sm">
        <label class="field-label">分享标题 <span class="field-label__opt">选填</span></label>
        <input class="dialog-input mb0" type="text" maxlength="200"
               v-model="bundleForm.title" :placeholder="bundleTitlePlaceholder">
      </div>

      <div class="field-col mb-sm">
        <label class="field-label">分享说明 <span class="field-label__opt">选填</span></label>
        <textarea class="dialog-input mb0 share-textarea" rows="2" maxlength="2000"
                  v-model="bundleForm.description"
                  placeholder="选填。访客会在文件上方看到这句话（例如：原图未压缩，单张约 8MB）"></textarea>
      </div>

      <!-- 自定义短链：此前只有单文件能改短链，多选与目录一律"系统自动生成"。
           其实服务端一直是支持的，缺的只是这个输入框。 -->
      <div class="field-col mb-sm">
        <label class="field-label">自定义短链 <span class="field-label__opt">选填</span></label>
        <div style="display:flex;align-items:center;gap:6px;">
          <span style="font-size:.76rem;color:var(--text-muted);flex:none;">/s/</span>
          <input class="dialog-input mb0" type="text" maxlength="64"
                 v-model="bundleForm.slug"
                 placeholder="留空则由系统自动生成"
                 @input="bundleForm.slug = bundleForm.slug.toLowerCase().replace(/[^a-z0-9_-]/g, '')">
        </div>
      </div>

      <div class="row-inline mb-sm">
        <div class="field-col grow">
          <label class="field-label">有效期<template v-if="bundleEditKind">（留空＝不变）</template></label>
          <select class="dialog-input mb0" v-model.number="bundleForm.expiresIn">
            <option :value="0">{{ bundleEditKind ? '保持不变' : '永久有效' }}</option>
            <option :value="3600">1 小时</option>
            <option :value="86400">1 天</option>
            <option :value="604800">7 天</option>
            <option :value="2592000">30 天</option>
            <option :value="31536000">365 天</option>
          </select>
        </div>
      </div>

      <div class="field-col mb-sm">
        <label class="field-label">访问密码</label>
        <input class="dialog-input mb0" type="password" autocomplete="new-password"
               v-model="bundleForm.password"
               :placeholder="bundleEditKind ? '留空表示不修改' : '留空表示不加密'">
      </div>

      <div class="dialog-message" style="font-size:.76rem;color:var(--text-muted)">
        <i class="fas fa-circle-info"></i>
        短链只能包含小写字母、数字、下划线与短横线。
      </div>

      <div class="dialog-error" v-if="bundleError">{{ bundleError }}</div>

      <!-- 创建 / 修改结果 -->
      <div class="bundle-result" v-if="bundleResult">
        <div class="bundle-result__head"><i class="fas fa-circle-check"></i> {{ bundleEditKind ? '分享已更新' : '分享已创建' }}</div>
        <div class="share-result__qr" v-if="bundleQr" v-html="bundleQr" @click="copyBundleUrl" title="点击复制链接"></div>
        <div class="share-result__url" style="display:flex;align-items:center;gap:7px">
          <code style="flex:1;min-width:0;word-break:break-all;font-size:.74rem">{{ bundleResult.url }}</code>
          <button class="mini-icon-btn" @click="copyBundleUrl" title="复制链接">
            <i class="fas fa-link"></i>
          </button>
        </div>
        <div class="dialog-message" style="font-size:.78rem" v-if="bundleResult.title">
          标题：<strong>{{ bundleResult.title }}</strong>
        </div>
        <div class="dialog-message" style="font-size:.78rem" v-if="bundleResult.fileCount">
          已收录 <strong>{{ bundleResult.fileCount }}</strong> 个文件。
        </div>
        <div class="dialog-message" v-if="bundleResult.missingNames.length"
             style="font-size:.78rem;color:var(--c-danger)">
          有 {{ bundleResult.missingNames.length }} 个文件已失效，未加入：{{ bundleResult.missingNames.join('、') }}
        </div>
      </div>

      <div class="dialog-actions">
        <button class="btn" @click="closeBundleShare">{{ bundleResult ? '完成' : '取消' }}</button>
        <!-- 结果出来后收起主按钮：此时再点只会又建一个链接，是误操作温床。
             想继续调参数走「继续修改」，它会复用同一个分享做 update。 -->
        <button class="btn" v-if="bundleResult" @click="editBundleAgain">
          <i class="fas fa-pen"></i> 继续修改
        </button>
        <button class="btn btn--primary" v-if="!bundleResult" :disabled="bundleBusy" @click="submitBundleShare">
          <i class="fas" :class="bundleBusy ? 'fa-circle-notch fa-spin' : 'fa-share-nodes'"></i>
          {{ bundleBusy ? '提交中…' : (bundleEditKind ? '保存修改' : (bundleMode === 'folder' ? '创建目录分享' : '创建分享')) }}
        </button>
      </div>
    </div>
  </div>
  </transition>

  <!-- ===== 分享二维码 =====
       手机上"让旁边的人扫一下"比复制一串链接再发过去快得多。
       纯前端生成（vendor/qrcode.js），链接不过任何第三方服务。 -->
  <transition name="dialog">
  <div class="overlay" v-if="qrVisible" @click.self="qrVisible = false">
    <div class="dialog-panel qr-panel">
      <h2 class="dialog-title">
        <i class="fas fa-hashtag"></i>
        <span>分享二维码</span>
      </h2>
      <div class="dialog-message" style="word-break:break-all">{{ qrTitle }}</div>
      <div class="qr-stage" v-if="qrSvg" v-html="qrSvg" @click="copyQrUrl" title="点击复制链接"></div>
      <div class="share-result__url" style="display:flex;align-items:center;gap:7px;margin-top:10px">
        <code style="flex:1;min-width:0;word-break:break-all;font-size:.74rem">{{ qrUrl }}</code>
        <button class="mini-icon-btn" @click="copyQrUrl" title="复制链接"><i class="fas fa-link"></i></button>
      </div>
      <div class="dialog-actions">
        <button class="btn" @click="qrVisible = false">关闭</button>
        <button class="btn btn--primary" @click="copyQrUrl"><i class="fas fa-copy"></i> 复制链接</button>
      </div>
    </div>
  </div>
  </transition>

  <!-- A stable live region announces lifecycle changes, never each progress tick. -->
  <p class="transfer-sr-only" role="status" aria-live="polite" aria-atomic="true">{{ transferAnnouncement }}</p>
  <aside v-if="transferNotice && activeSection !== 'transfers'" class="transfer-notice kv-transfer-card kv-transfer-card--raised"
         @focusin="holdTransferNotice" @focusout="releaseTransferNotice"
         :class="{'transfer-notice--above-selection': activeSection==='files' && (longPressActive || selectedCount)}" aria-label="传输提醒">
    <div class="kv-transfer-card__body">
      <strong class="kv-transfer-card__name">{{ transferNotice }}</strong>
    </div>
    <div class="kv-transfer-card__actions">
      <button type="button" class="btn btn--sm" @click="openTransferNotice">查看传输</button>
      <button type="button" class="hdr-ghost-btn" aria-label="关闭传输提醒" @click="dismissTransferNotice">
        <svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12m0-12L6 18"/></svg>
      </button>
    </div>
  </aside>

  <!-- ===== 底部 Dock：板块分页导航 ===== -->

  </div>
</div>`;
