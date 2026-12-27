# K-Vault-Next 项目介绍与技术架构

> 本篇回答「这个项目**是什么**、**为什么这么设计**」。
> 要动手部署请看 [`../../README.md`](../../README.md)，要按主题找文档请看 [`../README.md`](../README.md)。

## 项目定位

K-Vault-Next 是一个跑在 **Cloudflare Pages** 上的 Serverless 云盘 / 图床：文件存进你选的存储后端，元数据写进 Cloudflare KV，对外提供直链、预览、目录管理、分享控制、密码库与机器可调用的 API。

本仓库派生自 [katelya77/K-Vault](https://github.com/katelya77/K-Vault)。**定位上的关键取舍是：只保留 Cloudflare Pages 一种部署形态。** 上游的 Docker 自托管路线被完整移除，省下来的复杂度换成了 Pages 这条路本身的深度——前端统一、鉴权加固、分片上传升级、分享体系重构。

如果你需要「一台 VPS 上跑起来、后端随便换、配置存 Redis」，请直接使用上游的 Docker 版本；本仓库不做这件事。

---

## 与上游 katelya77/K-Vault 的区别

### 形态差异

| 维度 | katelya77/K-Vault | K-Vault-Next |
| :--- | :--- | :--- |
| 部署形态 | Cloudflare Pages + Docker 单镜像 | **仅 Cloudflare Pages** |
| 运行时依赖 | Sentry 等 | **零运行时依赖** |
| 遥测 | 内置 Sentry，`disable_telemetry` 关闭 | **无任何遥测代码** |
| 页面数量 | 6 | **15** 个根目录 HTML 文件，含兼容跳转与备用页 |
| 前端样式 | 各页面各写一份 | **`design-system.css` 单一事实来源** |
| 配置生效 | 改环境变量 → 重新部署 | 高频配置**后台可改，即时生效** |
| 环境变量写法 | 大小写两套名字，需「两个都写上」 | **统一读取层，任意写法都识别** |

### 移除的部分

- **Docker / 自托管整条链路**：`server/` Node 运行时、`docker-compose.yml`、`Dockerfile`、`README-DOCKER.md`、GHCR 镜像构建与配套服务端测试。
- **Docker 专属环境变量**：`DATA_DIR`、`DB_PATH`、`CHUNK_DIR`、`PORT`、`WEB_PORT`、`CONFIG_ENCRYPTION_KEY`、`SESSION_SECRET`、`SETTINGS_STORE`、`SETTINGS_REDIS_*`、`UPLOAD_MAX_SIZE`、`UPLOAD_SMALL_FILE_THRESHOLD`、`CHUNK_SIZE`、`DEFAULT_STORAGE_TYPE`。
- **Sentry 遥测**及其开关 `disable_telemetry`。
- **内容审核**（`ModerateContentApiKey`）与**黑白名单**（`WhiteList_Mode`）。
- **旧前端产物** `frontend/`（Vite/Vue）与 `_nuxt/`。

### 增强的部分

| 方向 | 变化 |
| :--- | :--- |
| 前端统一 | `design-system.css`：令牌、组件、动效关键帧、Vue 过渡族全站唯一来源 |
| 动效与无障碍 | Apple HIG 缓动/时长令牌、首屏错峰入场；`prefers-reduced-motion` / `prefers-reduced-transparency` / `html[data-perf="low"]` 分级降级 |
| 环境变量 | `functions/utils/env-config.js` 统一读取层，大小写与历史别名自动兼容 |
| 运行时配置 | `config:guest` / `config:cors` / `config:upload` / `config:mcp` / `config:thumb` 等存 KV，后台改即时生效 |
| 分片上传与转存 | R2 原生 multipart 最高 **10GB**；Telegram 虚拟分片流式聚合最高 **2GB**；支持 Range 多请求 URL 断点转存 |
| 路由 | `functions/file/[[path]].js` 支持任意层级路径与按需流式聚合 |
| 分享与展廊 | `/s/:slug` → `/share.html` 落地页（单文件 / 合集 / 隔空投送）；新增公开精选画廊 `/show.html` |
| 零知识密码库 | 新增端到端加密密码库 `/vault.html`（AES-256-GCM / TOTP / 生成器）；旧粘贴入口 `/paste.html` 跳转至密码库 |
| 管理后台 | 目录树、文件回收站（软删除与恢复）、收藏、重命名、批量移动、KV/R2 用量监控、Token 策略 |
| 上传调度 | 智能节点选择 + 并行上传双池调度 + 传输断点恢复 |
| 安全 | 管理面 fail-closed、统一限流、登录暴力破解防护、堆栈脱敏、URL 导入 SSRF 防护、依赖本地化 |
| 开放生态 | 原生无状态 MCP 端点 `/mcp`、REST API v1（见 [`openapi.yaml`](./openapi.yaml) 与 [`agent-integration.md`](./agent-integration.md)） |

### 上传限制对比

| 后端 | 上游 | 本项目 | 说明 |
| :--- | :--- | :--- | :--- |
| Telegram（Pages） | 20MB | **2GB** | 单片直传 20MB，大文件自动走虚拟分片流式聚合 |
| Cloudflare R2 | 100MB | **10GB** | R2 原生 multipart 分片上传 |
| S3 兼容 | 依供应商 | 暂存 40 MiB；可选原生 256 MiB | 原生仅限符合条件的本地文件；见 [S3 原生分片](s3-native-multipart.md) |
| WebDAV / GitHub | 未标注 | 40MB | Worker 内存拼装安全上限 |
| HuggingFace | 35MB / 50GB（LFS） | 35MB | 未接入 LFS 路径 |
| Discord | 25MB / 50–100MB（L2+） | 25MB | 取保守值 |

> 大文件请优先选择 **Cloudflare R2（10GB）** 或 **Telegram 虚拟分片（2GB）**；其余后端受 Cloudflare Workers 128MB 内存限制，统一收口在 40MB 安全上限内（详见 [`upload-download-optimization.md`](./upload-download-optimization.md)）。

---

## 技术架构

### 1. 前端

- **形态**：15 个根目录 HTML 文件（含兼容页）与 `assets/` 共享层，无构建步骤。共享 CSS / JS 放在 `assets/css/` 与 `assets/js/`；各入口保留本页装配和增量，部分仍有内联脚本。
- **设计系统**：`assets/css/design-system.css` 是全站唯一的设计令牌、通用组件与 `@keyframes` 事实来源
- **共享 JS**：`assets/js/app-core.js`（挂载在 `window.KVault`）—— `formatBytes` / `toast` / `copy` / `fetchJSON` / `formatTime` 等全局唯一实现；传输引擎独立拆分为 `assets/js/upload-engine.js`（`window.KVaultUploadEngine`）与 `assets/js/download-engine.js`（`window.KVaultDownloadEngine`，并自动镜像到 `window.KVault`）
- **页面级样式只允许写本页增量**，禁止在页面内联 `<style>` 定义 `@keyframes` 或覆盖共享实现
- **守卫脚本**：`npm run check` 一键串联 `check_style.py`、`check_tokens.py`、`check_styles.py`、`check_shared.py`、`check_functions.py` 与 `verify-templates.mjs`
- **页面清单及边界**：见[架构设计规范 §2](../../architecture-design-spec.md#2-前端页面管组合共享层管机制)，其中明确区分业务入口、兼容跳转和备用页。

### 2. 后端

Cloudflare Pages Functions（`functions/`），无 Node 服务器、无 Docker：

| 路径 | 职责 |
| :--- | :--- |
| `functions/api/auth/` | 登录 / 会话 / 登出 |
| `functions/api/manage/` | 文件与目录管理、回收站（`trash.js`）、Show 管理、分享管理、运行时配置 |
| `functions/api/admin/` | API Token 管理、用量监控 |
| `functions/api/v1/` | 对外 API v1（Token 鉴权、scope、策略） |
| `functions/mcp/` | MCP 端点（JSON-RPC 2.0 / Streamable HTTP，零 SDK 依赖） |
| `functions/api/chunked-upload/` | 分片上传（`init` / `chunk` / `complete`）与 Range URL 转存（`url-chunk`） |
| `functions/api/share-info.js` | 分享页只读信息（公开） |
| `functions/api/show.js` | 公开精选画廊列表接口 |
| `functions/api/status.js` | 后端连通性与配置状态 |
| `functions/api/upload-from-url.js` | URL 转存（带 SSRF 防护） |
| `functions/api/telegram/webhook.js` | Telegram Webhook 回链 |
| `functions/file/[[path]].js` | 文件直链（多层路径、密码校验、虚拟分片流式拼装） |
| `functions/thumb/[[path]].js` | 图片缩略图（独立于文件直链；命中返回 webp，否则 302 回退原图） |
| `functions/file-info/[[path]].js` | 文件元信息 |
| `functions/s/[slug].js` | 短分享链 → 302 到 `/share.html` |
| `functions/utils/` | 存储适配器、D1 接管与旧 KV 兼容、回收站与公共工具 |

#### 2.1 MCP 端点：传输与鉴权分层

`functions/mcp/` 原生实现了 MCP，**不引入任何运行时依赖**——`protocol.js` 手写 JSON-RPC 2.0 信封，`tools.js` 声明工具，`handlers.js` 把工具调用翻译成对 `api/v1` handler 的内部调用（合成 Request + 透传 context），因此策略、幂等、去重、审计全部继承，不存在第二份业务实现。

三处关键设计：

- **无状态**：不分配 `Mcp-Session-Id`。Pages Functions 无常驻进程，维护会话需落 KV 并每请求回读；MCP 规范明确允许服务端不分配会话。代价是不提供 SSE（`GET /mcp` → 405）与取消通知，收益是零额外存储开销且天然吻合 Serverless 模型。
- **鉴权分三层，且粒度按方法而非按连接**：L1（`mcp/_middleware.js`）校验 Token 有效性并注入 `context.data.apiToken` → L2 per-token 限流 → L3（`tools.js`）按**工具**声明的 scope 二次校验。MCP 是单一入口，工具名在 POST body 里，HTTP 层无从推导所需 scope，因此不能照搬 v1 的「按路径推 scope」。
- **握手方法免鉴权**：`initialize` / `ping` / `notifications/*` 不要求 Token，`tools/list` 与 `tools/call` 强制鉴权。之所以不在 HTTP 层一刀切，是因为主流 MCP 客户端在 `initialize` 阶段尚未发送 `Authorization`，握手即 401 会让客户端在拿到 `capabilities` 之前就断开。为保证不泄露信息，匿名 `initialize` 返回的 `capabilities` 为空对象且不含 `instructions`——工具清单只在带 Token 时才可见。实现上中间件**不解析 body**（读流会消费掉 `request.body`），而是「有 Token 就校验注入、无 Token 则裸放行不注入」，由路由层按 method 决定是否拒绝。
- **错误分三层**：传输鉴权失败走 HTTP 401/403；JSON-RPC 协议错误走 HTTP **200** + `error` 信封（JSON-RPC over HTTP 的约定）；工具业务失败走 HTTP **200** + `result.isError=true`。因此**判断工具是否成功必须看 `result.isError`，不能只看状态码**。

端点默认关闭（后台 `mcp` 配置组，回退环境变量 `MCP_ENABLED`），未开启时返回 404 —— 与「管理面 fail-closed」同一思路：新增网络面不因「部署时忘了配」而自动敞开。

开关与工具级清单存在 `config:mcp` 这个运行时配置组里（与 `webdav` / `airdrop` 等同构：KV 覆盖环境变量）。开关判定统一通过 `isMcpEnabled()` 回源 KV（带 30 秒 isolate 缓存），路由层复用 `context.data.mcpConfig`，避免跨 isolate 内存镜像漂移。工具级清单存**禁用**名单而非启用名单，这样将来新增工具在存量部署上默认可用。

两个关键工具模块：

- **`utils/env-config.js`** —— 环境变量统一读取层。为 `TG_BOT_TOKEN`、`TG_CHAT_ID`、`TG_UPLOAD_NOTIFY`、`TELEGRAM_WEBHOOK_SECRET`、`FILE_URL_SECRET`、`WEBDAV_BEARER_TOKEN` 声明可接受的写法列表，取第一个非空值，于是大小写与历史别名都能识别，部署时填一次即可。
- **`utils/runtime-config.js`** —— 「KV 覆盖 > 环境变量」的运行时配置。guest / cors / upload 三组存为 `config:<group>`，后台保存后即时生效，环境变量退化为基线值；后台可重置回基线。

#### 2.2 文件直链：准入、协议与存储分开

`functions/file/[[path]].js` 保留公共入口和既有导出。读代码先看 `handleRequest`：合集检查、读取最新记录和文件分享检查先于普通文件的字节缓存、条件响应及存储读取。签名链接、预览 HEAD 和 Telegram 下载页的分支也留在这个入口。最外层的 `onRequest` 先处理 HEAD 和实体标签，再决定字节缓存写入，最后按本次请求设置下载响应头。

实现位于 `functions/utils/file-delivery/`：

- `access.js` 读取文件与检查分享；`responses.js`、`conditions.js` 和 `context.js` 处理响应头、条件/范围请求和请求内后台任务。
- `byte-cache.js` 管理公开字节缓存的读写和并发缓冲预算；缓存键与上传预热继续共用上一级的 `utils/byte-cache.js`。
- `r2.js` 处理 R2 原生 Range；`http-providers.js` 保留 S3、Discord、HuggingFace、WebDAV、GitHub 各自的读取逻辑。
- `telegram.js` 区分普通文件、签名文件和分片；`telegram-chunks.js` 负责有界分片流，`telegram-origin.js` 负责路径解析与缓存，`telegram-page.js` 负责浏览器下载页。

### 3. 数据层

| 绑定 | 名称 | 用途 | 必需 |
| :--- | :--- | :--- | :---: |
| KV | **`img_url`** | 运行配置、缓存、上传暂存和接管标记；保留的业务历史副本供核对与清理 | ✅ |
| R2 | **`R2_BUCKET`** | 对象存储，支持原生分片上传 | 强烈推荐 |
| D1 | **`DB`** | 文件与目录索引、回收站、分享、管理会话和其他业务记录 | ✅（所有部署） |

三者都是 **Pages 绑定**（Settings → Bindings），**不是环境变量**。必需的 D1、KV 任一绑定缺少或不正确时，站点返回 503 并提示配置。

**绑定 D1 不等于接管**：所有实例（含新站）均须管理员明确启动核对。旧站应先保留原绑定。完成接管前普通业务返回 503；接管后 D1 是文件索引等业务数据的权威来源，原 D1 不可用、绑错库或接管标记未能核对时仍返回 503，而不是改读旧 KV。正确绑定及身份核验通过时，登录与已鉴权的接管、诊断入口保留。每次普通业务入场都重新核对身份；已经放行的业务固定使用 D1，不因同一 isolate 后续标记缓存失效而改读 KV，这不是缓存入场许可。

- **结构可自动补齐，但不能自动接管**：新站的授权初始化及接管流程可准备表结构；已接管站点先核对原库身份，再由 `functions/utils/schema.js` 的 `ensureSchema()` 按 `schema_migrations` 记账补齐。普通 `GET /api/admin/db-status` 只做诊断，不触发结构写入。DDL 的唯一真源是 `schema.js` 里的 JS 常量——Workers 没有文件系统，读不到 `.sql`；`migrations/*.sql` 只是 `scripts/gen-migrations.py` 生成的副本，**不要手改**（会被覆盖）
- **建库或绑定不替代迁移**：可在 Cloudflare 控制台准备数据库与 Pages 绑定，或使用仓库的建库脚本准备本地配置。上线前仍需按清单核对历史数据。
- 上线与灰度验证的完整清单见 [`guides/d1-migration-checklist.md`](../guides/d1-migration-checklist.md)

### 4. 存储后端

Telegram（默认）、Cloudflare R2、S3 兼容、Discord、HuggingFace、WebDAV、GitHub，共七种，通过同一个上传入口切换。指定后端未配置时回落 Telegram；**变量缺失不会静默降级到其他后端**，而是直接报错。

### 5. 图片缩略图（附属对象）

Workers 运行时不带图像库，服务端转码需付费能力，因此缩略图由**浏览器在上传时生成**（canvas → webp），上传成功后再 `PUT /api/thumb/<fileKey>` 单独提交。

关键在于它**不是元数据的一部分**：附属对象的 key 由原文件 key 纯派生（KV `thumb:<fileKey>` / R2 `thumb/<fileKey>`），所以

- 不需要 `schema.js` 迁移，也不给 `files` 表加列 → 存量文件零影响
- 上传 / 改名 / 移动 / 分享等既有路径**全部零改动**（`upload.js`、`chunked-upload/complete.js` 都没碰）
- 只有三处需要关心它：写入（`functions/api/thumb/`）、读取（`functions/thumb/`）、删除级联（`manage/delete`）

读取端点的回退语义是**唯一入口**：除了「有缩略图且文件可公开访问」，其余情况一律 `302` 到 `/file/<fileKey>`（含 query 透传），因此前端只需把 `src` 换成 `/thumb/<key>`，不必写 `@error` 兜底；受分享密码保护的文件不会被一张小图绕过。

缩略图存放位置由 `config:thumb` 的 `backend` 决定，**KV / D1 / R2 三选一、显式指定、不做自动降级**：

| 后端 | 位置 | 取舍 |
| :--- | :--- | :--- |
| **KV**（默认） | `thumb:<fileKey>` | 所有部署都可用（`img_url` 是必需绑定），但写额度最紧（免费 1k 写/天） |
| **D1** | `file_thumbs` 表（**独立表**，不给 files 加列，避免 `SELECT *` 把 BLOB 一起拉出） | 写额度大 100 倍（免费 100k 行/天），代价是读走单 primary、延迟略高于边缘 |
| **R2** | `thumb/<fileKey>` | 读写都在边缘、额度最大，图片量大时首选 |

未绑定的后端不可选 —— 后台下拉项由 `/api/manage/settings` 下发的 `thumb.available` 渲染，判据与运行时**同一个函数**，不会出现「后台说能用、运行时说 no-backend」。删除文件时三个后端都会清理（backend 被改过时旧副本会残留，只删当前那个等于制造永久孤儿）。

后台可在「系统设置 → 图片缩略图」在线调整，即时生效。

---

## 部署

### 唯一受支持的方式：Cloudflare Pages

仓库根目录就是静态页与 `functions/` 的发布入口，不需要编译打包。生产跟随发布分支 `main`，`dev` 只用于开发及隔离预览。Pages 框架选 `None`；默认构建命令留空、发布仓库根目录。对于支持后台更新卡片的 Git 集成部署，可选构建命令 `npm run build`、输出目录 `.`，仅写入部署版本标记，不生成 `dist/`。配置、升级及回退见 [Pages 部署与恢复手册](../guides/pages-deployment.md)。

不提供 Docker / Nginx 自托管路径，也不再使用 `frontend/dist`、`frontend/landing`、`_nuxt` 作为部署入口。

### 环境变量的三层配置

| 类型 | 配置位置 | 改完是否需重新部署 |
| :--- | :--- | :---: |
| 绑定（KV / R2） | Settings → **Functions** | ✅ 要 |
| 环境变量 | Settings → **Environment variables** | ✅ 要 |
| 后台配置（guest / cors / upload） | `/admin/system#storage-settings` → 设置内的「存储与上传」 | ❌ 不要，即时生效 |

三个最常见的问题：

1. 把绑定当环境变量填（在 Environment variables 里填 `img_url` 是无效的）
2. 改完没重新部署（必须 Retry deployment 或推送新提交）
3. 以为 Pages 会读 `.env`（不会；`.env.example` 只是清单。本地 `wrangler` 才读 `.env`）

### 最小部署集

1. 绑定 KV，绑定名 **`img_url`**。
2. 配置一种实际文件存储：新装推荐 R2（绑定 **`R2_BUCKET`**）；用 Telegram 时改填 `TG_BOT_TOKEN` 和 `TG_CHAT_ID`，不要求同时启用两种。
3. 设置 `BASIC_USER` 和 `BASIC_PASS`，密码保存为机密。
4. 所有部署均须同时绑定 D1（**`DB`**），从后台显式核对并完成接管；普通业务门禁不依赖 `KVAULT_REQUIRE_D1`；该变量仍用于保留的兼容契约及高级暂存分片新会话。新建高级会话仍须显式开启 `KVAULT_REQUIRE_D1=1` 和 `UPLOAD_STAGED_SESSIONS_D1=1`，已接管站点关闭两开关仍可发现原进行中会话，排空期间须保留原绑定和接管标记。旧 KV 单绑定不能运行本版本，保留原数据并按 [D1 迁移清单](../guides/d1-migration-checklist.md)处理。

> **公网部署必须设 `BASIC_USER` 与 `BASIC_PASS`**，否则管理接口一律 `503 ADMIN_AUTH_NOT_CONFIGURED`（fail-closed）。

完整步骤见 [README.md](../../README.md)。

---

## 安全设计

- **管理面 fail-closed**：未配置管理员账密时，管理接口直接 503，不对公网开放
- **统一限流**与**登录暴力破解防护**
- **响应脱敏**：异常堆栈不回传客户端
- **SSRF 防护**：URL 转存前校验目标地址
- **依赖本地化**：第三方前端资源放进 `vendor/`，不依赖外部 CDN
- **无遥测**：不内置任何上报
