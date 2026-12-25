# 本地开发与贡献指南

面向开发者与自动化助手的工程手册：本地全栈启动、架构硬约束、必跑校验与分支工作流。

新增或修改界面前，先读根目录的[前端设计规范](../design.md)，确认复用的组件，再按文末清单验收。

---

## 1. 快速启动本地全栈

本项目为纯 **Cloudflare Pages + Pages Functions** 架构，**无需编译打包、零运行时依赖**（仅需 Node 22+ 与 Python 3）：

```bash
npm install
read -rs -p '设置本地开发密码: ' BASIC_PASS; echo
[ -n "$BASIC_PASS" ] && npm --silent start -- --binding BASIC_USER=admin --binding "BASIC_PASS=$BASIC_PASS" --log-level warn
```

启动后访问 `http://localhost:8080`。上面的 Bash 示例隐藏输入，不把密码写入命令历史；本机进程参数仍可见，因此只使用专门的本地开发密码，不要复用线上密码。用户名可修改。不再提供默认账密。

需要自定义端口与持久化目录时，可直接运行：

```bash
npx wrangler pages dev ./ \
  --kv "img_url" \
  --r2=R2_BUCKET \
  --compatibility-date=2026-05-03 \
  --port 8099 \
  --persist-to /tmp/kvdata \
  --binding BASIC_USER=admin --binding "BASIC_PASS=$BASIC_PASS" \
  --log-level warn
```

关键说明：
- KV 绑定名必须为 `img_url`，R2 绑定名必须为 `R2_BUCKET`，D1 绑定名（可选）必须为 `DB`。
- 启动参数只为本次本地运行提供凭据。线上 Cloudflare Pages 仍使用控制台变量与绑定。
- 不传 `BASIC_USER` / `BASIC_PASS` 时，管理接口默认 Fail-Closed 返回 `503`（生产环境必须配置）。

### 合集成员的下载、预览和缩略图

`/s/:slug` → `/api/share-info?b=:slug` 返回的是**合集成员地址**，不是独立文件直链。拿到地址不等于已经通过密码验证。每次读取（包括 HEAD、Range、条件请求和缩略图）都按当前合集的密码、有效期、成员关系及文件自己的保护条件判断，不走共享字节缓存。不同合集开在不同标签页互不覆盖。浏览器在分享页输入密码，凭据不写进成员 URL；同时设有独立密码的文件需要单独解锁。面向 API 的调用方也可分别使用 `X-Share-Password`（合集）和 `X-File-Password`（成员文件）请求自有文件；非 ASCII 值可通过同名的 `X-KVault-Share-Password` / `X-KVault-File-Password` 头传入 `encodeURIComponent` 后的值。单文件分享接口保持原契约。

- **上线前置：** 启用密码合集时，在对应的 Cloudflare 环境显式配置高熵 `FILE_URL_SECRET`（兼容 `TG_FILE_URL_SECRET`），通过 HTTPS 访问。无此密钥，密码合集在验证密码后返回 `503 BUNDLE_VISITOR_KEY_REQUIRED`，不会降级为公开。公开合集本身无需密钥；若其成员另设文件密码，该成员的浏览器解锁同样需要签名密钥。不要复用管理员密码或把密钥写入仓库。旋转密钥使现有票据及此前生成的带签名成员地址失效，重新打开分享页即可；它同时是既有 Telegram 签名直链配置，变更前也须评估那些链接。
- **作用范围：** 票据是按路径隔离的 host-only、HttpOnly、Secure、SameSite=Strict Cookie，最长 12 小时且不超过合集有效期。改密码、撤销合集、移除成员或移出实时目录后，后续请求重新判定。不能撤回已经下载或已开始响应的字节，不能让文件过去独立公开的地址变成私有。需要文件本身受限时，应同时配置独立文件保护。没有做全盘私有化、删除旧链接或数据迁移。
- **兼容与回退：** 旧独立 `/file/:id`（包括已有单文件保护）继续走原有契约。D1 实时目录用受当前目录条件约束的索引点查；D1 行号只是定位提示，不是独立文件 ID 或授权。旧 KV 使用当前元数据复核目录，列表顺序变化时可能需要重新打开分享页，跨节点延迟仍受 KV 最终一致性约束。回退此代码不改变文件或数据库；已签发的新版成员地址在旧版本上不可用，旧页面会重新显示旧式文件地址，因此回退不保留新的合集访问保证。

Telegram 虚拟分片只有在保存分片凭据后才确认成功。绑定 D1 时通过自动迁移的
`telegram_upload_guards` 表协调分片、完成和取消；仅用 KV 时，完成链接仍固定，
但跨节点状态传播依赖 KV 最终一致性，取消后延迟清理。过期与待重试的消息清理
由后续分片初始化请求触发，空闲的 Pages 实例不会按时自行执行。

### 登录请求与会话确认

- 启用站点登录后，`POST /api/auth/login` 和 `POST /api/auth/passkey` 只接受 UTF-8 的 `application/json` 对象，正文最多 32 KiB。格式或字段错误返回 `400`，超限返回 `413`，媒体类型错误返回 `415`。密码登录支持 `username`、`password` 和旧别名 `user`、`pass`，两项须为非空字符串。可选的 `remember` 必须是布尔值，省略时保留原有的持久登录行为。
- 登录、退出和设备撤销拒绝跨源请求，包括同站不同子域。非浏览器客户端可以省略来源头。Passkey 操作仍要求明确匹配的 `Origin`。站点和 WebDAV 的 Basic 凭据按 UTF-8 严格解码并逐字匹配，不再自动转换 Unicode 规范化形式。
- 登录页调用 `GET /api/auth/check` 时发送 `X-KVault-Session-Only: 1`。该模式只检查浏览器会话，忽略 Basic 凭据，成功响应只含 `authenticated`、`authRequired` 和 `passkeyAvailable`。常规检查和工作台 `?upload=1` 的响应保持原样。网络请求超时或无法确认会话时，用户可单独重查登录状态，不自动重复提交密码或 Passkey。
- 升级时请同步发布登录页、脚本、响应头与 Functions。自行调用登录 API 的客户端需显式设置 JSON 媒体类型。无需迁移存储或重新签发已有会话，回退时一并恢复上一版静态资源和 Functions。

### 密码认证失败保护

网页登录、密码二次验证、管理 API 和已启用的 WebDAV 按 Cloudflare 边缘提供的客户端 IP 共用失败密码额度：60 秒内累计 30 次失败后，新的密码验证在最多 60 秒的冷却期间返回 `429` 和 `Retry-After`。网页登录每个 IP 每分钟最多尝试 15 次。网页登录和密码二次验证共用账户锁，配置的账户从首次失败起 15 分钟内连续失败 5 次会锁定 15 分钟。即使未绑定 KV 或 KV 暂不可用，当前实例也会记录失败。账户锁不影响 Passkey 验证。常规有效会话认证以及不带凭据的 WebDAV Basic 挑战不消耗这项额度；显式提供 Basic 凭据的管理登录跳转入口和管理恢复路径按实际尝试计算；匿名登录跳转保持可用；普通管理接口仍对未带 Basic 凭据的未认证请求应用独立的 30 次／分钟固定窗口，不消耗密码失败额度。WebDAV 未启用时仍返回 `404`。共享同一出口 IP 的新密码验证在冷却期间可能需要稍等。

保护以有容量上限的运行实例内计数为基础，KV 只提供最终一致的跨实例辅助，不是全局原子硬上限。缺少 Cloudflare 地址头时共用本地回退桶，不信任转发地址头。公开部署可在自定义域加边缘限流；WAF 仍不是全网统一计数器。WAF 配置与 D1 选型见[密码认证防护指南](guides/auth-rate-limiting.md)。不要在公开实例用 `DISABLE_RATE_LIMIT=true` 关闭节流。

### 工作台会话边界

最小化、切换标签页或返回前台，不会触发会话重验或暂停上传、下载。首次进入或从浏览器的前进后退缓存恢复页面时，仍向服务端验证会话；检查最多等待 12 秒，不重放写操作。受保护请求始终由服务端鉴权。

管理请求返回 `403` 时，工作台在后台核对会话，并发请求共用正在进行的检查。身份不变时由原页面处理拒绝，避免遮挡解除后自动重读同一列表。收到 `401`、会话服务不可用或跨标签页退出通知时，立即清除原有权限和私有状态，旧检查的结果不能恢复会话。

原生工作台向 `GET /api/auth/check?upload=1` 显式发送 `X-KVault-Continuity: 1` 时，仅已验证的 Cookie 会话可额外收到 `viewerTag`。它是按用途区分的随机会话标记摘要（D1 依据会话 UUID，KV 依据刚通过验证的随机令牌），不作为凭证，禁止记录或持久化。响应沿用 `no-store`。匿名、开放实例及 Basic 身份不返回此字段；缺失标记不能证明同一会话，不允许借此恢复草稿。

### 工作台文件列表的空页合并

管理员文件区访问 `GET /api/manage/list?view=browser&scope=folder` 或 `scope=all` 时，可在一轮读取的首个请求携带 `X-KVault-Skip-Empty: 1`。仅 D1 在当前扫描页没有匹配项时继续，最多跨过两个空页，第一个非空页立即整页返回。响应仍为 `{keys, after}`，仅跨页时附 `skipped`（依次经过的 D1 续页游标，最多两个）。客户端按 `1 + skipped.length` 扣减本轮三页预算，每页仍筛选最多 200 条候选，跨页仍无匹配且有 `after` 时不代表目录已空。中途失败不切换到 KV，保留已显示的记录，从本次请求起点重试。未带该头、旧服务端与 KV 均保留单页协议。无需改绑定或迁移数据。

### 数据一致性检查

后台「系统设置 → 数据一致性检查」可抽查，也可从文件区的文件或目录操作菜单选择指定目标。每次手动开始或继续最多发出三页请求，可中止等待，并保留已完成的结果；服务端每页仍设读取与探测预算。界面先给结论，核对范围、计数、跳过原因和定位编号在「展开详情」。只有当前范围实际核对了至少一项、没有未核对项或后续页、也没发现问题，才显示绿色勾；抽查正常不等于全站正常。

只读取已完成接管、与权威标记匹配的 D1，不补表、不写回索引、不触发迁移或清理。抽查继续分页核对文件记录、D1 暂存任务与分片，以及小范围 R2 候选未引用对象。指定文件使用精确 ID；指定目录分批检查当前目录和子目录内的文件。近期写入的对象可以在指定检查中确认存在，但近期未找到、正在处理的记录、无法定位到已配置目标的旧记录或供应商返回不确定结果，都不当作丢失。

R2 读取当前绑定的原生对象元数据。S3 仅核对同一已记录节点，不把普通 404 当作缺失；WebDAV 仅确认与记录中的强 ETag 和长度一致的对象存在，不把 404 判为缺失。Telegram 单文件检查默认做只读 Bot API 查询，目录或全局检查需显式打开 Telegram 核对。普通文件用当前 Bot 按已登记的文件 ID 核对，包括该 Bot 从其他会话通过 Webhook 收录的记录；已知来自另一 Bot 的记录不核对，Collect 仍要求匹配原 Bot 与会话。虚拟分片只查首尾（只有一两片时覆盖全部分片）。首尾通过但仍有未抽查的分片时标为「首尾抽查通过」，不等于完整文件健康。遇到 Telegram 限流会暂停，不跳过限流时尚未核对的文件；等提示的时间过后，再从原位置继续。限流、权限、无法确认原存储或上游错误都不判丢失。普通 Telegram 文件仅在使用官方 Bot API 时核对；自定义 Bot API 不会被绕过。Discord、Hugging Face 和 GitHub 目前按未覆盖报告。未引用对象抽查仍只限当前 R2 绑定，查 D1、移动任务和两种已知旧 KV 键；不能据此声称已列举全桶。

「全局检查」从文件索引正向核对所有仍在使用的文件记录，不反查桶里的孤儿对象。开始时固定 D1 行号上界，继续时沿索引逐页读取，不做全表计数；超过本次上界的新记录需要另开一轮。任务只在后台设置页面手动启动，暂停或离开页面会停止发出新请求；同一浏览器标签页可从已完成的批次继续。进度只保存在该标签页中，没有新增常驻 Worker、任务表或存储绑定。全局是遍历记录，不保证所有后端都能核验，也不是数据在同一时刻的快照。

报告分别给出读取、实际核对、首尾抽查、未核对与发现的数量。管理员可查看本轮确认存在问题的文件名和目录；不能显示的目录明确标注，不当作根目录。已尝试但判断不清的 Telegram 文件另列「待复查」，两者都不是删除依据。不持久保存清单，刷新后只续查已保存的计数和进度。报告不含文件内容、凭据或原始记录键；定位样本使用 UTF-8 SHA-256 的前 16 个十六进制字符：文件记录用 D1 文件 ID，R2 对象用对象键，上传任务用上传 ID，分片用 `上传ID:分片索引`。并发操作、保留期和存储可见性会改变结果；这不是数据内容校验、跨系统快照或删除依据。入口不提供自动修复或删除。

### 运维事件

在 Pages Functions 日志中按 `event` 与 `scope` 筛选。结构化事件仅使用两组固定标签，不写入 D1 / KV，也不改变限流、重试或 HTTP 响应。写日志失败不会覆盖业务结果。

| event | 含义 |
| --- | --- |
| `auth_throttled` | 认证节流实际拒绝请求，区分登录、管理 API 与 WebDAV；未记录账户或地址。 |
| `upstream_timeout` | 已确认的源站、分片或 Telegram 超时，不把客户端普通取消当作超时。 |
| `chunk_failure` | 准备之外的分片写入失败、回执不明或分片状态访问失败；不包含分片内容。 |
| `d1_unavailable`、`migration_failure` | 数据库保护或状态读取不可用；表迁移、接管推进或清理失败另分类。 |
| `consistency_anomaly` | 一致性检查在某类别的本页找到异常；不是全库结果，不包含计数或定位编号。 |

以上事件和新增观测禁止记录密码、Cookie、Token、Vault 明文、请求地址（含签名 URL）、原始异常、文件名/正文或请求标识。`upload_request` 耗时事件继续使用，但不再包含 Ray、上传 ID 或分片下标。不要通过字符串脱敏后再附加任意请求字段；新增诊断必须明确列入允许表。

---

## 2. 工程硬约束

| 维度 | 约定 |
| :--- | :--- |
| **无需编译打包** | 仓库根目录即发布产物，禁止引入 Vite / Webpack / TS 编译产物或 `dist/`。`npm run build` 只生成可选的部署版本信息。 |
| **零运行时依赖** | 业务代码仅使用 Cloudflare Workers / Web Standard API，禁止添加 `dependencies` |
| **样式单一真源** | 公共 Design Token、组件与 `@keyframes` 必须写在 `assets/css/design-system.css`；**严禁在任何 `.html` 页面内联 `<style>` 中定义 `@keyframes`** |
| **共享 JS 层** | 通用页面工具在 `assets/js/app-core.js`（`window.KVault`）；浏览器上传机制在 `assets/js/upload-engine.js`（`window.KVaultUploadEngine`）；浏览器下载机制在 `assets/js/download-engine.js`（`window.KVaultDownloadEngine`，自动镜像到 `window.KVault`），不在页面里重复实现 |
| **静态资源本地化** | 第三方前端库与图标字体放在 `assets/vendor/`，不引入外部 CDN（受严格 CSP 约束） |
| **D1 迁移真源** | 表结构唯一真源为 `functions/utils/schema.js`，修改后运行 `npm run d1:migrations` 自动生成 `migrations/*.sql`，不要手改 SQL 文件 |

---

## 3. 本地定向检查与合并前 CI

- 本地或 Codex 使用已有的兼容 Node 跑受影响的测试，按需运行 `npm run check`。文档改动优先检查内容和链接。常规任务不要求临时安装或切换到 Node 22，也不用重复执行全量 `npm test`。
- 合并前确认 [GitHub CI](../.github/workflows/ci.yml) 通过：CI 使用 `.node-version` 指定的版本，运行全量回归、Chromium 检查和 `npm run check`。本地无法运行的检查要注明待 CI 验证。
- 只有排查 CI 失败、Node 22 专属兼容性或按用户要求时，才在本地复跑相应的检查。

改动涉及前端渲染或动画交互时，可按需运行 `scripts/verify/` 下的 Playwright 浏览器验证脚本（详见 [`../scripts/verify/README.md`](../scripts/verify/README.md)）。

改动涉及 API 行为或新增配置项时，请同步更新：
- 环境变量清单：[`.env.example`](../.env.example) 与 [`README.md`](../README.md)
- API 规范：[`reference/openapi.yaml`](reference/openapi.yaml) 与 [`reference/agent-integration.md`](reference/agent-integration.md)

---

## 4. 浏览器上传引擎

复用 `assets/js/upload-engine.js` 的请求取消与超时、分片排程、并发控制、重试循环、进度统计和转存事件解析。新增上传入口优先接入共享引擎，只扩展需要的协议行为。

- “已发送”只是请求体已经发出，不能当作存储确认。适配器验证回执之后，引擎才计入已确认的分片；续传跳过的也是完成核对的分片。
- 鉴权、存储回执、重复请求是否安全由入口判断。上传台保留 Telegram 频道许可和 R2 分片回执；匿名收文件保留独立链接凭证与待审核流程。新增入口不能只因为遇到超时，就给没有幂等保证的直传加上自动重发。
- 浏览器共享层不负责服务端拉取 URL，也不改变 Pages Functions、WebDAV 或 API 的授权和存储规则。
- 后台文件页上传对话框固定打开或拖入时的目录，使用同一套上传台直传 / 分片传输，不加载另一个页面。它只通过同源的 `/api/manage/upload/*` 管理接口上传；会话失效时停止，不转为访客上传。回执不明确的直传不会自动重发。

### 性能基线

- 浏览器在内存累计阶段耗时与字节数，在上传成功、取消或最终失败后向 `/api/upload-metrics` 发送一次摘要。暂停和自动重试保留统计。上报采用尽力交付，失败不影响上传。客户端报告是非可信观测，日志只接受限定字段；URL 转存的源站发送量不在客户端估算。
- Pages Functions 全量记录上传异常，对成功请求按 `UPLOAD_METRICS_SAMPLE_RATE` 抽样记录 `upload_request`。默认 `0.01`，本地或预发可设为 `1`，也可设为 `0` 只保留异常。R2 / Telegram 分片分别记录存储及回执耗时，Telegram 记录分片锁竞争、回执写入失败、上游 429 和超时等原因。观测本身不写 D1/KV。并行请求的阶段耗时可重叠，端到端时长以 `elapsedMs` 为准。
- 新建本地 Telegram 分片任务可在 `init` 中申请首片许可。收到 `telegramPipeline: true` 后，浏览器可在上一片正文发完时[提前发下一片](reference/upload-download-optimization.md#本地分片提前发送)，服务端仍需按序取得许可。上传观测分开记录首片启动（`firstSendMs`）、申请耗时（`prepareMs`）与客户端频道等待（`permitWaitMs`）。提前发送时服务端等待交接的时间包含在分片请求耗时内。
- 浏览器 Telegram 分片上传与 URL 转存按频道共享冷却。仅 Bot API 的 HTTP 429 延长截止时间。D1 使用原子更新和 2 秒读取缓存，未绑定 D1 时用带过期时间的 KV 截止时间键，跨实例可见性遵循 KV 的最终一致性。
- 新版浏览器分片上传先读取最多 3 MiB 生成候选续传指纹。只有服务端确认存在匹配元数据的旧任务时，客户端才计算旧版全量指纹。候选任务先核对首末已上传分片，再并行核对其余分片；快速核对失败会保留旧会话并另建任务，后续不匹配的分片由当前任务补传。SHA-256 回执用于验证复用与完成，R2 ETag 继续用于 multipart。
- 比较时固定后端、文件大小、并发和网络条件。2 Mbps 档优先比较带宽利用率（已确认字节 ÷ 上行字节/秒 ÷ 总秒数）、重传字节率和续传成功率。10 Mbps 档同时看吞吐、首片启动和完成耗时。50 Mbps 档与大文件重点比较 P95 完成耗时和首片启动延迟。分开报告全新上传与续传，避免把之前已上传的字节计作当前网络吞吐。
- 验证命令为 `node --test scripts/test-upload-metrics.mjs scripts/test-r2-upload-opt.mjs`。

---

## 5. 分支与提交规范

- **`main`**：生产发布分支，不是仓库默认浏览分支；正式版本及变更见 [GitHub Releases](https://github.com/Linyueying/K-Vault-Next/releases)。
- **`dev`**：仓库默认分支，也是日常开发和隔离预览分支。新功能与修复先通过 PR 到 `dev`；生产由维护者按发布流程从通过验证的改动发布，不直接改写 `main`。Pages 配置及升级见[部署与恢复手册](guides/pages-deployment.md)。
- **提交前缀**：遵循 Conventional Commits（`feat:` / `fix:` / `style:` / `refactor:` / `perf:` / `docs:` / `chore:`）。
- **开源协议**：本项目遵循 **GNU AGPL-3.0**（详见 [`LICENSE`](../LICENSE) 与 [`NOTICE`](../NOTICE)）。

### 原生文件整理接口

已验证管理员在「文件」中创建、改名或移动目录，沿用 `/api/manage/folders` 的 POST/PUT。文件改名和移动使用原管理路由的精确模式：`POST /api/manage/editName/:key` 的 JSON 为 `{exactFile,displayName}`（不带 `newName` 查询），`POST /api/manage/files/move-folder` 的 JSON 为 `{exactFile,targetFolderPath}`（不含 `ids` 或 `files`）。`exactFile` 包含实际列表的 `key/name/folder/time` 和存在时的 D1 `id`；请求不接受上传回执作文件标识。旧服务不认识这两种形状时会拒绝，不按同名文件猜测。旧调用保持原契约。

D1 的单文件写在 UPDATE 中核对精确键、名称、目录与上传时间，移动同时要求目标目录仍存在；源不符返回冲突。旧纯 KV 无跨请求的条件事务，只在写前核对同一精确键。目标仅为隐式目录且没有可用快照时，单次最多查 8 页（每页 256 个键）、复核 4 个候选；证据不足返回 422 / FOLDER_TARGET_UNVERIFIED，不移动、不创建目标，也不退到根目录。无法核实的旧记录或未确认的目录不进入迁移写入；网络或回执不明先刷新核对，不自动重发。目录整树变更沿用其原有存储事务/最终一致性边界，没有新增迁移、权限或公开写入口。
