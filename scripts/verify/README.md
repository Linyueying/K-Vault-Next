# `scripts/verify/` —— 浏览器与运行时回归脚本

`npm run check`（`scripts/check_*.py` + `scripts/verify-templates.mjs`）提供静态守卫，`npm test` 提供零依赖 Node 后端单测。本目录存放**真实 Chromium / Miniflare 运行时验证脚本**，覆盖静态分析测不到的布局、交互、样式计算值与全栈浏览器链路。

---

## 前置准备

```bash
# 1) 安装开发依赖（含 playwright-core 与 wrangler）
npm install

# 2) 确保有 Chromium（已安装系统 chromium / google-chrome 时 _playwright.mjs 会自动探测）
npx playwright install chromium
# 或通过环境变量显式指定：CHROME_PATH=/usr/bin/google-chrome
```

### 两种运行模式

- **静态页面 + 路由 Mock 类**（默认 `BASE=http://127.0.0.1:8788`）：
  ```bash
  python3 -m http.server 8788 --bind 127.0.0.1 &
  node scripts/verify/<script>.mjs
  ```
- **本地全栈类**（默认 `BASE=http://127.0.0.1:8099`，详见 [`docs/development.md`](../../docs/development.md)）：
  ```bash
  npx wrangler pages dev ./ \
    --kv "img_url" --d1 DB --r2=R2_BUCKET \
    --compatibility-date=2026-05-03 \
    --port 8099 --persist-to /tmp/kvdata \
    --binding BASIC_USER=admin --binding "BASIC_PASS=${BASIC_PASS:?请先设置本地开发密码}" \
    --log-level warn
  BASE=http://127.0.0.1:8099 node scripts/verify/<script>.mjs
  ```
  使用隔离的本地测试 D1 与 KV，首次开始前先登录后台，在「设置 → 系统维护 → 数据库维护」明确完成接管，确认 ready。两绑定存在不代表普通业务已可用。需要登录的验证脚本请按脚本头部提示，通过 `BASIC_USER` / `BASIC_PASS` 或 `ADMIN_USER` / `ADMIN_PASS` 提供同一组本地凭据。
- **自包含 Miniflare 类**（无需先启服务）：旧版 `download-content-length.mjs`、`upload-pages-local.mjs` 与 `perf-budget.mjs` 编译真实 Pages，但当前各自的本地测试库尚未完成管理员接管准备；只运行建表或预置历史 KV 不足以通过本版门禁，须补齐隔离测试库的接管流程再作全栈验收。
- **直接处理器验证**：`r2-pinned-local-stream.mjs` 使用独立 Workerd 与真实本地 R2 绑定、调用实际上传处理器（不经过完整 Pages 入口），可用于验证 R2 分片流和回执，不代替双绑定及接管门禁的全栈验收。

---

## 脚本清单（共 18 个验证脚本 + 2 个共享辅助）

### 共享辅助
- `_playwright.mjs`：`playwright-core` 与 Chromium/Chrome 路径自动发现（支持 `PW_CORE`、`CHROME_PATH`、`KVAULT_CHROMIUM`、`$HOME/.cache/ms-playwright` 与系统浏览器）。
- `_seed-kv.mjs`：仅供已知旧版纯 KV 的历史兼容演练预置 Miniflare SQLite 种子文件（旧 `share-bundle.mjs`、`share-page.mjs` 仍依赖它）。当前已接管 D1 实例不会仅凭这种 KV 种子显示文件；这两个旧脚本尚需改为真实 D1 fixture 才能作为本版本的全栈验收。只对隔离本地数据使用。

### A. 静态服务器即可运行（7 个）

| 脚本 | 覆盖范围 |
| :--- | :--- |
| `smoke.mjs` | 当前 10 个实际静态活跃文档（`index` / `index2` / `collect` / `show` / `vault` / `share` / `preview` / `webdav` / `login` / `promo`）桌面 + 移动双视口：主文档 HTTP 成功、零 `pageerror`、零死选择器、主题切换可用（`show.html` 使用独立预设跳过 `ThemeManager`）。旧 `/admin*`、`/upload*` 路由另由 [phase4-route-compatibility.mjs](phase4-route-compatibility.mjs) 在真实本地 Pages 验证；静态冒烟不替代原生页面业务和路由验收。 |
| `audit-theme-toggle.mjs` | 盘点全部加载 `theme.js` 的 9 个活跃页，确认 `data-own-theme-toggle` 页面不被重复注入浮动按钮、其余页面恰好 1 个开关。 |
| `guest-banner-login.mjs` | `upload.html` 与 `login.html`：访客上传开关提示、站点品牌标题、键盘登录与登录后回跳原地址。 |
| `airdrop-ui.mjs` | `upload.html` 隔空投送面板全流程 UI 回归：发/收配对、小屏（`360×570`）命中、云端选文件、下载回执（`X-KVault-Download-Receipt` + `POST` ACK）、风险提示门与减弱动效。 |
| `blur-lifecycle.mjs` | `upload` / `share` / `admin` / `webdav` 遮罩层 `backdrop-filter` 过渡稳定性（打开/关闭期间模糊半径不抖动，弱动效与低性能模式自动退化）。 |
| `tg-chunked-ratelimit.mjs` | `upload.html` Telegram 分片上传协议 v2（`/api/chunked-upload/prepare` 领票 + `X-Upload-Permit`、严格单并发、频道冷却与 429/503 恢复、>300s 长冷却保留断点）及 `KVault.downloadResumable` 1:1 分片对齐下载。 |
| `dead-selectors.mjs` | 删 CSS 前的运行时全站选择器探测（覆盖 10 个活跃页面）：`node scripts/verify/dead-selectors.mjs .cls1 .cls2`。 |

### B. 需本地全栈 `wrangler pages dev`（10 个）

| 脚本 | 覆盖范围 |
| :--- | :--- |
| `folder-ops.mjs` | `admin.html`（文件夹卡片/行、`新建文件夹`）与 `upload.html`（上传设置抽屉 → `上传目录` tab）的乐观创建/删除/失败回滚；加 `SIM_LATENCY=1` 验证界面耗时与网络延迟解耦。 |
| `sync-status.mjs` | `admin.html` 与 `upload.html` 共享 `.sync-dot` 状态机（idle 隐藏、写入黄点、KV 证据确认绿点、传播延迟保持黄点、失败重试 3 次红点常驻 + toast、点击说明弹窗）。 |
| `select-bar-actions.mjs` | `upload.html` 交付结果条与历史记录条批量操作：按钮集合、未登录隐藏「分享」并置灰云端操作、移动到目录、`POST /api/manage/trash` 移入回收站及批量下载节流。 |
| `queue-collapse.mjs` | `upload.html` 上传队列与交付结果面板 `.collapse` 展开/收起高度插值曲线（真实 R2 上传）。 |
| `queue-node-badge.mjs` | `upload.html` 上传队列存储节点标签在 5 档视口 × `r2`/`telegram` 下的右侧操作列落位与短名切换。 |
| `overflow-x.mjs` | `upload.html` 390px 移动视口真实上传长文件名后的横向溢出检查（`scrollWidth <= clientWidth` 及在流元素右边界）。 |
| `dock-indicator.mjs` | `upload.html` 底部 Dock 液态玻璃、点击 0→3 滑块位移、`storage`/`folder` 共槽映射、2px 步长跟手拖拽无瞬移及移动端 blur 降级。 |
| `glass-fx.mjs` | `upload.html` 桌面端 `#glassfx-refract` 滤镜注入、`.glass` 材质与光标 `--glass-mx` 追踪、移动端 `.dock.glass` 模糊降级（≤14px）。 |
| `share-bundle.mjs` | 合集分享与目录分享全链路：创建、`/s/:slug` 跳转、密码 401/403、过期 410、撤销 404、动态空目录允许（200）与快照空目录拒绝（400）、单文件分享无回归。 |
| `share-page.mjs` | `share.html` 双栏骨架、单文件 5 行元信息与过期阻断、合集图片缩略图 + 非图片图标分色、搜索、排序、全选范围、静默刷新保勾选、密码门与失效态（支持 `BREAK_TONE=1` / `BREAK_ALLPICK=1` 故障注入）。 |

### C. 自包含 Miniflare（1 个）

| 脚本 | 覆盖范围 |
| :--- | :--- |
| `download-content-length.mjs` | 历史验收脚本（待更新本地 D1 接管和索引 fixture）：直接用 `wrangler` 内置 Miniflare 启动真实 Functions，验证 `/file/` 与 `/api/airdrop/download` 的 `Content-Length`、`no-transform`、Range `206`、字节缓存及 `upstreamByteLength()` 边界。 |

---

## 专项浏览器测试（位于 `scripts/` 根目录）

以下两项已挂载到 `package.json`，同样需要带 `--d1 DB --r2 R2_BUCKET` 的本地 Wrangler 实例：

- `npm run test:passkey:browser`（`scripts/test-passkey-browser.mjs`）：CDP 虚拟 WebAuthn 认证器 Passkey 注册/二次认证/登录/撤销闭环。
- `npm run test:vault:browser`（`scripts/test-vault-browser.mjs`）：桌面与 iPhone 13 视口密码库创建/解锁/导入导出/CSP/HTML MIME 隔离/跨标签页同步锁定。

---

## 提交前推荐自检

```bash
# 1. 静态守卫 + 模板编译（含 upload/admin/share/vault 4 页 Vue 模板）
npm run check

# 2. 全量单元测试（零外部服务依赖）
npm test

# 3. 改动前端页面时额外跑静态页冒烟
python3 -m http.server 8788 --bind 127.0.0.1 &
node scripts/verify/smoke.mjs
```

## Retired host scopes

`/admin*`、`/upload`、`/upload.html` 是原生工作台的长期 HTTP 入口，不是磁盘文件名。
五区验收必须访问真实 Pages 入口；`phase4-route-compatibility.mjs` 验证实际 GET/HEAD/POST 响应，
原生 UI 脚本检查真实渲染。路由或页面失效不能以“找不到就跳过”代替。

原 admin/upload 组件的单独对照仅使用 `scripts/fixtures/legacy-workspace/*.fixture`。
它们是以 SHA‑256 固定的两份 gzip **数据**，不是可打开的 HTML。只有 Node
的 `historic-document.mjs` 解码；没有浏览器入口、部署步骤或服务端读取。
`_routes.json` 仍把非 assets 路径交给 Functions；中间件在静态文件查找前对
`/scripts/` 返回 404。当前产品检查不应把这些对照算成原生体验测试。

老 `dock-indicator`、`folder-ops`、`glass-fx`、`guest-banner-login`、`overflow-x`、
`queue-collapse`、`queue-node-badge`、`select-bar-actions`、`sync-status` 等脚本针对旧界面控件；
`phase2-shell`、`phase4-browser` 和 `phase5-management-names` 也各自描述其原阶段，
不用于证明当前五区通过。这些手工对照可在保留原文档的阶段 2/3 工作树运行。
`native-stage2-legacy-pages.mjs <旧阶段工作树>` 会在其真实双文档路由上检查，不在当前
部署临时补回页面。公开分享、Vault、收件和原上传协议的独立检查不受退役影响。
