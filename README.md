<div align="center">

<img src="assets/img/logo.png" alt="K-Vault-Next Logo" width="120">

# K-Vault-Next

**跑在 Cloudflare Pages 上的轻量文件层：图床 · 网盘 · WebDAV · MCP**

[![部署到 Cloudflare Pages](https://img.shields.io/badge/Cloudflare%20Pages-%E9%83%A8%E7%BD%B2-F38020?logo=cloudflare&logoColor=white)](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
![Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
![Storage Backends](https://img.shields.io/badge/storage%20backends-7-blue)
![Max File Size](https://img.shields.io/badge/single%20file-up%20to%2010GB-orange)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)

[部署步骤](#快速部署) · [Fork 仓库](https://github.com/Linyueying/K-Vault-Next/fork)

**中文** | [English](README-EN.md)

</div>

> 零构建、零运行时依赖、无 VPS / Docker。Fork 仓库，在 Cloudflare Pages 绑定资源并填好变量，5 分钟上线。

## 稳定版与升级

当前稳定版：[v1.1.0](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0)。Cloudflare Pages 从 Git 分支部署源码，无需下载二进制安装包。新建项目建议选 `main` 为生产分支；`dev` 用于预览。已有项目请先核对 Pages 当前的生产分支和绑定。

| 当前实例 | 建议 |
| :--- | :--- |
| **新部署** | 同时绑定 D1（`DB`）和 KV（`img_url`），设置 `KVAULT_REQUIRE_D1=1`。先登录后台完成初次接管，再测试上传。 |
| **已有纯 KV** | 可保留原 `img_url` 继续兼容运行。需要升级时再添加 `DB`，按迁移指南操作。 |
| **已有 D1 + KV** | 保留原绑定，先备份 D1 和 KV，在后台「系统设置 → 数据库状态」手动发起一次性迁移。若提示有待核对项，先处理差异，不要强行导入旧记录。 |

接管后，D1 管理文件和目录索引、回收站、分享和管理会话等业务数据；KV 仍保存运行配置、缓存和临时状态。文件本体不搬迁，**不要解绑 KV**。先验证旧链接、目录和回收站，再考虑是否清理旧 KV 副本。错绑 D1 时恢复原绑定，不要通过删除迁移标记绕过；回退代码不会还原数据。

[迁移与恢复指南](docs/guides/d1-migration-checklist.md) · [版本说明](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0)

---

## 核心特性

| 能力 | 说明 |
| :--- | :--- |
| **大文件分片上传 & 加速下载** | **R2** 原生分片最高 **10GB**；**Telegram** 虚拟分片直传最高 **2GB**（自适应频控冷却 + 断点续传 + 原生 Range 分段下载 + 边缘缓存零 KV 消耗） |
| **7 种存储后端** | Telegram、Cloudflare R2、S3 兼容、WebDAV、GitHub、HuggingFace、Discord，按需启用 |
| **WebDAV 服务端** | `/dav` 直接挂载到 Finder / Windows 资源管理器 / 手机 App / rclone，支持独立账密与只读模式 |
| **AI & 自动化接口** | 完整 REST API v1 + 原生无状态 `/mcp`（11 个工具，支持细粒度 Token 策略）+ 零依赖 CLI |
| **分享落地页** | `/s/:slug` 支持密码、有效期与自定义短链 |
| **实用附加工具** | **隔空投送（Airdrop）** 6 位码传完即焚；**本地零知识密码库**（`/vault.html`，浏览器端 AES-GCM 加密 + TOTP）；**Show** 公开展示页 |
| **安全默认** | 管理面 fail-closed、URL 导入 SSRF 防护、登录防爆破、无遥测、高频配置后台在线修改即时生效 |

---

## 快速部署

> **快速入口：** 先 [Fork 仓库](https://github.com/Linyueying/K-Vault-Next/fork)，取消勾选「仅复制 `dev` 分支」，让 Fork 包含 `main`。接着[打开 Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages)，选择「创建应用 → Pages → 导入现有 Git 仓库」，选中你的 Fork，把 `main` 设为生产分支。
>
> 按钮只打开控制台，不会自动部署或创建资源。请按下面步骤绑定 D1（`DB`）和 KV（`img_url`）、填写管理员账号和密码，再完成首次 D1 接管。

### 第 1 步：准备资源（Cloudflare 控制台）

在 Cloudflare Dashboard 左侧提前创建所需绑定资源：

1. **KV 命名空间（必需）**：`Workers & Pages → KV → Create a namespace`（例如命名 `kvault-kv`）。
2. **R2 存储桶（推荐，开启 10GB 大文件）**：`R2 → Create bucket`。
3. **D1 数据库（新部署必需，提供文件索引与完整管理能力）**：`Workers & Pages → D1 → Create database`（首次访问会自动建表迁移，无需手动执行 SQL）。

### 第 2 步：Fork 并创建 Pages 项目

1. Fork 本仓库到你的 GitHub 账号。
2. 进入 Cloudflare Dashboard → `Workers & Pages → Create → Pages → Connect to Git`，选择刚 Fork 的仓库。
3. 新项目的生产分支选择 `main`。构建配置按如下填写，然后点击 **Save and Deploy**：
   - **Framework preset**：`None`
   - **Build command**：**留空**（本项目无构建步骤，无需安装开发依赖）
   - **Build output directory**：**留空**（或 `/`）

### 第 3 步：添加 Pages 绑定（Functions Bindings）

进入项目 `Settings → Functions`（或 `Settings → Bindings`），严格按以下**变量名**添加绑定（**这是绑定，不是环境变量**）：

| 资源类型 | 变量名（必须完全一致） | 是否必需 | 用途 |
| :--- | :--- | :---: | :--- |
| **KV Namespace** | `img_url` | **必需** | 运行时配置、缓存、临时上传状态、纯 KV 兼容记录 |
| **R2 Bucket** | `R2_BUCKET` | 推荐 | R2 对象存储（单文件最高 10GB） |
| **D1 Database** | `DB` | 新部署必需，纯 KV 存量兼容 | 文件与回收站索引、分片状态、分享、会话、审计日志 |

跨地域上传可在主桶 Settings 中启用 [R2 Local Uploads](https://developers.cloudflare.com/r2/buckets/local-uploads/)，分别测量上传完成和异地首次读取耗时。带司法辖区限制的桶不支持此功能。

在管理后台的文件列表打开 Telegram 文件的「更多操作 → 移动到 R2」。此操作使用文件索引 `DB` 和主存储桶 `R2_BUCKET`。传输由服务端完成，分片进度保存在 D1，中断后可再次点击继续。超过一天未推进的任务会在后续发起迁移时分批回收。校验成功后，原链接和分享设置随原记录保留。Telegram 源副本进入回收站，彻底删除时才会尝试清理频道消息。

Telegram 分片下载一次只读取一个分片并直接透传上游响应体，跨片由下载页按分片大小逐段 Range 请求完成。自建 Telegram 文件代理支持 HTTP Range 时，可设置 `TG_FILE_RANGE=1` 减少冷读取流量。

### 第 4 步：配置环境变量

进入项目 `Settings → Environment variables`，填入**最小必填集**：

```env
# 1. 管理员账密（公网部署必填，不配则管理后台 fail-closed 返回 503）
BASIC_USER=admin
BASIC_PASS=请替换为强密码
KVAULT_REQUIRE_D1=1

# 2. 至少配置一个存储后端（以免费的 Telegram 为例；若已绑 R2 可选填）
TG_BOT_TOKEN=你的_Bot_Token
TG_CHAT_ID=你的频道或群组_Chat_ID
```

> - 环境变量大小写自动兼容（如 `TG_BOT_TOKEN` / `TG_Bot_Token` 填一个即可）。
> - 完整变量清单（S3 / WebDAV / GitHub / HuggingFace / Discord / Webhook 等）见 [`.env.example`](.env.example)。
> - **保存绑定和环境变量后，务必在 `Deployments` 中触发一次重新部署（Retry deployment）使其生效。**

### 第 5 步：验证上线

1. 访问 `https://你的域名/admin/files`，用 `BASIC_USER` / `BASIC_PASS` 登录后台。
2. **新部署**：打开「系统设置 → 数据库状态」，点「开始一次性迁移」，等到显示「D1 已接管」。旧实例请先看[迁移指南](docs/guides/d1-migration-checklist.md)。
3. 回到首页上传测试文件，再打开获得的直链，验证下载；可访问 `/api/status` 检查存储状态。

### D1 强制模式与存量升级

- 新部署请同时绑定 `DB` 和 `img_url`，并设置 `KVAULT_REQUIRE_D1=1`，让业务 API 等待核对完成。
- 确认在途上传和写入已完成后，在「数据库状态」点击「开始一次性迁移」。业务接口在核对期间暂停，核对通过后由 D1 接管。接管后先验证旧链接、目录和回收站，清理旧 KV 副本不是必需步骤。
- 纯 KV 实例仍可使用兼容功能。后台会提示可用范围。绑定 D1 后仍应使用原 KV 命名空间。单文件永久删除、设备管理等功能需要 D1。
- 切换后若 `DB` 丢失或指向其他数据库，业务 API 将返回 503。管理诊断和升级接口仍可用，恢复原绑定即可继续。

[查看数据分工和历史冲突处理说明](docs/guides/d1-migration-checklist.md)

### 设备与会话

D1（`DB`）接管后，可在后台「设置 → 设备与会话」查看当前及其他浏览器会话、登录时间和最近活动时间，或退出指定会话和所有其他会话。会话表自动创建，登录有效期为 24 小时，活动时间最多每 5 分钟更新一次。

在 Cloudflare Pages 修改 `BASIC_PASS` 并重新部署后，旧会话在新部署上无法通过鉴权。首次使用新密码成功登录时会清理该账户的旧会话记录。升级前的 KV 会话需重新登录。仅绑定 KV 的实例仍支持站点登录，设备列表和跨设备撤销需要 D1。

### 管理员 Passkey

在常用 HTTPS 域名上登录后台，打开「设置 → Passkey」，用站点密码或现有 Passkey 确认后添加凭据。每个登录域名可登记最多 20 枚凭据。撤销凭据会退出使用它签发的会话，密码登录仍可用于恢复。功能使用已有的 `DB` 绑定并自动建表，`http://localhost` 可用于本地测试。

凭据增删、退出其他会话、D1 上的 API Token 变更、Vault 云端删除与重建都要求浏览器二次认证。可用 Passkey 或站点登录密码确认。授权与当前会话和具体操作绑定，2 分钟内只能使用一次。Vault 主密码和加密格式保持独立。

---

## 本地开发

```bash
npm install
npm start          # 启动 wrangler pages dev (http://localhost:8080，默认账密 admin / 123)
npm run check      # 运行静态守卫与模板编译校验
```

本地开发读取根目录 `.dev.vars` / `.env`；如需通过命令行直接发布到 Cloudflare Pages：

```bash
npm run pages:deploy
```

---

## 存储后端与单文件上限

| 存储后端 | 单文件上限 | 说明 |
| :--- | :---: | :--- |
| **Cloudflare R2** | **10GB** | 原生 Multipart 分片，大文件首选 |
| **Telegram** | **2GB** | ≤20MB 直传，>20MB 自动走 18MB 虚拟分片直传（免费，需开启元数据持久化） |
| **S3 兼容 / WebDAV** | 40MB | 支持 AWS S3 / MinIO / B2 / OSS 及 OpenList / NAS / 坚果云 |
| **GitHub** | 40MB | Releases 模式 40MB，Contents 模式 20MB |
| **HuggingFace** | 35MB | Dataset 仓库 |
| **Discord** | 25MB | Bot Token 或 Webhook |

---

## 常用接入方式

| 入口 | 地址 / 用法 | 说明 |
| :--- | :--- | :--- |
| **WebDAV 挂载** | `https://你的域名/dav`（Windows 用 `\\你的域名@SSL\dav`） | 后台「系统设置」在线开启并配置独立账密，务必使用 HTTPS |
| **REST API v1** | `/api/v1/**`（`Authorization: Bearer kvault_<id>_<secret>`） | 支持 `upload / read / delete / paste / share` 五种细粒度 scope |
| **MCP 端点** | `POST /mcp`（JSON-RPC 2.0，无状态 Streamable HTTP） | 默认关闭，后台一键开关并可逐个控制 11 个工具 |

零依赖命令行上传（Node 22+）：

```bash
export KVAULT_ENDPOINT="https://你的域名"
export KVAULT_TOKEN="kvault_<id>_<secret>"
node scripts/kvault-upload.mjs upload ./demo.png --folder blog
```

---

## 文档导航

- [`docs/README.md`](docs/README.md) — 完整文档索引
- [`.env.example`](.env.example) — 全部环境变量清单
- [`docs/guides/storage-backends.md`](docs/guides/storage-backends.md) — 七种存储后端与 WebDAV 服务端配置教程
- [`docs/guides/d1-migration-checklist.md`](docs/guides/d1-migration-checklist.md) — D1 迁移与灰度验证清单
- [`docs/reference/agent-integration.md`](docs/reference/agent-integration.md) — API v1 / MCP / CLI 接入指南
- [`docs/reference/openapi.yaml`](docs/reference/openapi.yaml) — OpenAPI 规范定义
- [`docs/reference/architecture.md`](docs/reference/architecture.md) — 项目架构与目录说明
- [`docs/development.md`](docs/development.md) — 本地开发、校验守卫与贡献指南

---

## 版权与开源协议

Copyright © 2026 **Linyueying**. All rights reserved.

本项目基于 **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** 开源：你可以自由使用、修改与自托管本项目；但如果你修改了本项目代码并对外提供网络服务，须同样以 AGPL-3.0 协议公开修改后的完整源码，并保留原作者版权与许可声明。

早期后端基础能力衍生自 [katelya77/K-Vault](https://github.com/katelya77/K-Vault)（CC0 1.0 Universal 公有领域奉献，本仓库为纯 Cloudflare Pages 精简强化版，移除 Docker / 遥测 / 内容审核，新增大文件分片、WebDAV 服务端、分享落地页、隔空投送、密码库、Show 展廊与 MCP）。完整版权与上游声明请参阅 [NOTICE](NOTICE)。
