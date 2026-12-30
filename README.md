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

> 不用买服务器，也不用装 Docker。Cloudflare Pages 直接用你 GitHub 仓库里的代码建站。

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

**收文件链接：** 打开后台的「分享」标签页，切换到「收文件链接」，可创建限时、限量的访客投递入口。D1 接管后可启用；默认复用现有 Bot 存入 Telegram 私有会话，也可在后台选私有 R2。支持分片上传，单文件最多 2 GiB。管理员审核接收前文件不会进入公开目录。[使用与恢复指南](docs/guides/file-requests.md)

## 快速部署

第一次装？**用 Cloudflare Pages + R2 最省事**，不用服务器，也不用准备 Telegram Bot。顶部按钮只打开 Cloudflare 控制台，下面四步需要自己点。

1. **复制代码。** 点 [Fork 仓库](https://github.com/Linyueying/K-Vault-Next/fork)，把代码复制到自己的 GitHub。Fork 好后，确认你的仓库里有上游发布分支 `main`；不要把默认浏览的 `dev` 当成生产分支。
2. **在 Cloudflare 建站。** [打开控制台](https://dash.cloudflare.com/?to=/:account/workers-and-pages)，选「创建应用 → Pages → 导入现有 Git 仓库」。选刚复制的仓库，生产分支选 `main`，框架选 `None`，**默认不填构建命令，发布仓库根目录**（如果界面要求填输出目录，就填 `.`），然后点部署。可选的版本标记设置见[部署与恢复手册](docs/guides/pages-deployment.md)。
3. **接上存储，设置后台密码。** 在 Cloudflare 创建下表里的资源，再到 Pages 项目的「设置 → 绑定」把它们接上。绑定名照抄，不是资源本身的名字。

   | 创建什么 | 绑定名 | 用来做什么 |
   | :--- | :--- | :--- |
   | D1 数据库（必需） | `DB` | 保存文件索引、目录和分享链接 |
   | KV 命名空间（必需） | `img_url` | 保存站点设置和临时状态 |
   | R2 存储桶（推荐，可用其他文件存储替代） | `R2_BUCKET` | 存文件，建议新手用它 |

   **D1 和 KV 缺一不可。** 请在生产和实际使用的预览环境分别配置两种真实绑定（不是同名文本变量）。缺少任何一个或类型错误时站点返回 HTTP 503，页面提示应绑定的资源，登录、上传、下载及管理 API 均不可用。添加正确绑定后重新部署；不要删除或替换原有数据库、命名空间。单有两种绑定不等于 D1 已接管；普通业务在有效接管前（包括暂停或待核对阶段）一律返回 `D1_UNAVAILABLE`，在原绑定和身份有效时，登录及已鉴权的数据库维护仍可用。使用 Wrangler 配置原生 R2 时，参考[本地配置检查器](docs/guides/storage-backends.md#r2-绑定排障)，只读校验现有设置，不自动覆盖真实配置。

   在「设置 → 变量和机密」添加 `BASIC_USER`（后台用户名）、`BASIC_PASS`（自己设的强密码，存为机密）。普通业务门禁不依赖 `KVAULT_REQUIRE_D1`。只有按需启用新的高级暂存分片会话时，须显式配置 `KVAULT_REQUIRE_D1=1` 和 `UPLOAD_STAGED_SESSIONS_D1=1`；两开关关闭后仍可发现已接管站点的现有进行中会话，排空须保留原 DB、img_url 和接管标记。如果不用 R2，也可以用 Telegram，填好 `TG_BOT_TOKEN` 和 `TG_CHAT_ID`；其他存储见 [配置清单](.env.example)。改完后到「部署 → 重试部署」，让设置生效。
4. **登录后台，完成数据库接管并试传文件。** 用刚设的账号密码登录，进入「设置 → 系统维护 → 数据库维护」（也可直接打开 `/?view=settings&group=maintenance`）。点击「开始或重启迁移」并确认；若显示「正在迁移或核对」，点击「继续下一批迁移」，或单独确认「连续推进已开始的迁移」。新站也需完成这一步，不用自己写 SQL；即使接管前普通设置暂不可用，数据库维护仍可独立打开；按诊断结果推进，若状态未核验请检查原绑定后重新读取。等页面显示「D1 已接管」，回首页上传一个文件，再点生成的链接验证下载。保留原 DB 与 img_url 绑定，旧 KV 索引清理不是必需步骤。

## 稳定版与升级

生产部署跟随 `main`，`dev` 用于开发和隔离预览。稳定版本及其变更见 [GitHub Releases](https://github.com/Linyueying/K-Vault-Next/releases)。已有站点可以使用原 Pages 项目升级，不必重建。

**从 v1.3.0 起有不兼容变更：** 不再支持纯 KV 运行。旧站须先备份，保留原 KV（`img_url`）并配置 D1（`DB`）；新站同样需要双绑定。所有实例都须确认 D1 接管完成后才可使用普通业务。升级请按 [D1 迁移清单](docs/guides/d1-migration-checklist.md) 操作。

部署包含此功能的代码后，「系统设置 → 版本更新」按当前部署频道比较上游：`main` 对 `main`，`dev` 对 `dev`。若需要此卡片但它显示版本未知，可为 Git 集成部署启用可选的版本标记：构建命令 `npm run build`、输出目录 `.`。该命令不编译前端，更新检查也不会自动合并、部署或迁移数据。

升级前先备份并记录旧部署和绑定；确认上线后仍能打开旧链接、目录及回收站。应用代码回退不会撤销 D1 迁移或恢复数据。详见[部署、升级与恢复手册](docs/guides/pages-deployment.md)和 [D1 迁移清单](docs/guides/d1-migration-checklist.md)。

### 设备与会话

D1（`DB`）接管后，可在后台「设置 → 访问与安全 → 登录设备」查看当前及其他浏览器会话，或退出指定的其他会话和所有其他会话。会话表自动创建；「保持登录」的默认有效期为 24 小时，可在「登录会话」中调整。会话校验不会持续更新最近活动时间，请勿据此判断设备是否在线。

在 Cloudflare Pages 修改 `BASIC_PASS` 并重新部署后，旧会话在新部署上无法通过鉴权。首次使用新密码成功登录时会清理该账户的旧会话记录。升级前仅存于 KV 的旧会话需重新登录；保留原 D1 绑定和原登录凭据时，未过期且未撤销的 D1 会话仍可继续使用。本版本要求同时绑定 D1 和 KV；设备列表和跨设备撤销使用 D1。

### 管理员 Passkey

在常用 HTTPS 域名上登录后台，打开「设置 → 访问与安全 → 通行密钥」，用站点密码或现有 Passkey 确认后添加凭据。每个登录域名可登记最多 20 枚凭据。撤销凭据会退出使用它签发的会话，密码登录仍可用于恢复。功能使用已有的 `DB` 绑定并自动建表，`http://localhost` 可用于本地测试。

凭据增删、退出其他会话、D1 上的 API Token 变更、Vault 云端删除与重建都要求浏览器二次认证。可用 Passkey 或站点登录密码确认。授权与当前会话和具体操作绑定，2 分钟内只能使用一次。Vault 主密码和加密格式保持独立。

---

## 本地开发

```bash
npm install
read -rs -p '设置本地开发密码: ' BASIC_PASS; echo
[ -n "$BASIC_PASS" ] && npm --silent start -- --binding BASIC_USER=admin --binding "BASIC_PASS=$BASIC_PASS" --log-level warn
npm run check      # 运行静态守卫与模板编译校验
```

打开 `http://localhost:8080`，用 `admin` 和刚输入的密码登录。仅用本地开发密码，不要复用线上密码。更多用法见[本地开发指南](docs/development.md)。如需通过命令行直接发布到 Cloudflare Pages，请先核对目标项目和环境；CLI 上传不提供后台更新卡片所需的 Git 构建元数据：

```bash
npm run pages:deploy
```

---

## 存储后端与单文件上限

| 存储后端 | 单文件上限 | 说明 |
| :--- | :---: | :--- |
| **Cloudflare R2** | **10GB** | 原生 Multipart 分片，大文件首选 |
| **Telegram** | **2GB** | ≤20MB 直传，>20MB 自动走 18MB 虚拟分片直传（免费，需开启元数据持久化） |
| **S3 兼容** | 默认 40 MiB；可选原生分片 256 MiB | 扩展上限仅适用于满足条件的本地文件，见[原生分片配置](docs/reference/s3-native-multipart.md) |
| **WebDAV** | 40 MiB | OpenList / NAS / 坚果云等 |
| **GitHub** | 40MB | Releases 模式 40MB，Contents 模式 20MB |
| **HuggingFace** | 35MB | Dataset 仓库 |
| **Discord** | 25MB | Bot Token 或 Webhook |

### R2 和 Telegram 进阶用法

工作台批量上传到 Telegram 时会根据回执速度自动调整在途文件数。遇到明确的频道限流时，工作台会等待并只重试被拒的文件。显示「结果待核对」时，请先检查频道和目标目录。[上传策略和测试条件](docs/reference/upload-download-optimization.md#工作台批量上传到-telegram)

跨地域上传可在主桶 Settings 中启用 [R2 Local Uploads](https://developers.cloudflare.com/r2/buckets/local-uploads/)，分别测量上传完成和异地首次读取耗时。带司法辖区限制的桶不支持此功能。

在管理后台的文件列表打开 Telegram 文件的「更多操作 → 移动到 R2」。此操作使用文件索引 `DB` 和主存储桶 `R2_BUCKET`。传输由服务端完成，分片进度保存在 D1，中断后可再次点击继续。超过一天未推进的任务会在后续发起迁移时分批回收。校验成功后，原链接和分享设置随原记录保留。Telegram 源副本进入回收站，彻底删除时才会尝试清理频道消息。

[网页下载](docs/reference/web-download-scheduler.md)自动选择传输方式。普通文件交给浏览器保存，分享页无需手选下载模式。工作台、分享、预览、展廊和直链下载单个 Telegram 分片文件时，浏览器按网络与设备能力调节并发。每次 Range 只读取一个分片并透传上游响应体。自建 Telegram 文件代理支持 HTTP Range 时，可设置 `TG_FILE_RANGE=1` 减少冷读取流量。

网页下载写盘时可同时接收下一批数据。桌面浏览器支持时，浏览器私有存储（OPFS）由独立 Worker 写入。可选的 `TG_DOWNLOAD_PATH_PREFETCH=1` 会提前解析后续分片路径，默认关闭。启用前建议在预览环境对比耗时和限流情况，详见[下载验证与回退](docs/telegram-download-verification.md)。

**自动下载链接：** 符合条件的公开 Telegram 多分片单文件，普通下载页提供「复制自动下载链接」。用户主动用浏览器打开该专用链接时可自动开始常规下载；未自动启动时，按页面显示点击「开始下载」或「由浏览器保存」；需要选定保存位置时，点击「选择保存位置」。原链接不会自动开始，此功能无需启用实验模式，也不是通用下载器的整文件直链。详见[打开后自动下载](docs/telegram-download-verification.md#打开后自动下载普通浏览器下载)。

要**试用流式下载**，请在管理后台 → 设置 → 存储与传输 → 实验下载中启用默认关闭的「开放实时下载选项」，再点击「检查更改」并「确认保存」。保存后，支持该方式的浏览器可以在 Telegram 分片文件的单文件下载页选择「流式下载（实验）」，省去整份文件的中间暂存。普通下载、批量下载及其他存储的策略不变。关闭同一开关即可撤回新任务的选项。设置使用现有 KV，无需迁移，不同边缘节点可能稍后才读到变更。

Android 或 Via 浏览器对符合条件的 2 至 8 个分片的公开 Telegram 单文件选择「流式下载（实验）」后，若页面显示「已请求系统下载」，请在[系统下载器](docs/telegram-download-verification.md#android-系统下载器)中确认并查看进度。这不是默认下载方式。由网页接收分片时请保持页面打开，最终保存结果以浏览器下载列表为准。

---

## 在后台选择多个文件

在包含长按多选功能的版本中，管理员可在手机端打开「文件」，按住已索引的文件或已确认的文件夹约 0.4 秒进入多选；随后轻点其他可选条目即可选中或取消选中。顶部「完成」退出多选并清空选择。拖动滚动会取消尚未触发的长按；未进入多选时，轻点仍按原方式打开文件或文件夹。待索引确认的上传回执不支持长按多选。

## 在后台查看传输

在桌面顶端或窄屏底部的主导航打开 **传输**（`/?view=transfers`，旧书签 `/admin/transfers` 仍可用）。在「队列」查看上传进度；有下载、移动等记录时，展开「下载与其他传输」查看状态。「URL 转存」有独立标签；在「队列」或「URL 转存」发起新任务前，点击「目标目录」旁的当前目录，逐级浏览或搜索当前目录下的文件夹，最后点击「选择此目录」。使用支持文件夹拖放的桌面浏览器时，可将资源管理器中的文件夹拖入「队列」的上传区域；浏览器支持目录选择时，也可点击「选择文件夹」选取整个文件夹。

「本机历史」保存当前浏览器的上传记录，不是云端文件清单。可按文件名或链接搜索，展开「筛选、排序与链接格式」按文件类型筛选并调整排序、链接格式；勾选单条记录或点击「选择全部匹配项」，即可按可用操作复制链接、下载普通文件、导出或移除本机记录。移除本机记录不会删除云端文件或分享。历史仅在本浏览器已验证的管理会话中读取。

在工作台内切换分区不打断当前页面的任务；关闭或刷新页面不保证任务继续。已交给浏览器的下载不会被标记为完成，最终结果请查看浏览器下载列表。其他页面的任务不能在此直接操作。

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
