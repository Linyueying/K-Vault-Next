# K-Vault-Next 架构设计规范

本规范记录项目的模块边界、不可破坏的行为和验收要求。项目介绍、目录及数据层概览见[架构说明](docs/reference/architecture.md)；本地启动和分支流程见[开发指南](docs/development.md)；开发任务从 [AGENTS.md](AGENTS.md) 开始。

## 1. 部署与设计原则

- 只支持 Cloudflare Pages + Pages Functions。仓库根目录可直接发布；不引入编译、打包步骤或生产运行时 npm 依赖。新增前端第三方资源应本地化，不新增外部 CDN 依赖；不要顺手改变已有预览集成的开关或加载策略。
- 按实际职责拆分，不按行数机械切文件。页面入口和公开路由负责组合、状态及执行顺序；可独立测试的渲染、协议处理和存储适配归各自模块。职责内共享代码可以抽取，不为单个调用新增通用框架。
- 面向个人站点优化，保留跨标签重复操作、断线重试、多访客等实际并发的防护。不为尚不存在的多租户或高并发场景预建基础设施。

## 2. 前端：页面管组合，共享层管机制

### 2.1 页面入口与兼容边界

下表以仓库根目录跟踪的 HTML 文件为准，共 15 个，包含兼容跳转和备用页面。新增、改名或移除入口时，应同步更新本表并检查旧链接和主要调用方。

| 页面 | 职责与约束 |
| :--- | :--- |
| 工作台 `index.html` | 工作台薄壳负责认证入口、路由、布局和视图装配。首页快传及投送代码在按需启动的首页模块，文件／设置／高级上传暂沿用旧页。 |
| 上传台 `upload.html` | `assets/js/index.js` 保留队列调度核心和页面生命周期；对话框、历史与鉴权、分享、缩略图、队列视图分别归 `index-dialog.js`、`index-history.js`、`index-share.js`、`index-thumb.js`、`index-queue-view.js`；投送组件由 `airdrop.js` 装配。 |
| 后台 `admin.html` | 页面保留模板和装配；`admin.js` 编排路由、首屏、各设置分组的加载与保存；文件、分享及各设置分组由对应 `admin-*.js` 负责。保留启动兜底、Vue 状态初始化、自动保存与权限边界。 |
| 预览 `preview.html` | `preview-page.js` 负责访问状态、读取预算、取消、下载与渲染选择；`preview-text.js` 只负责文本、Markdown、JSON 和表格渲染，不自行请求或绕过入口校验。手势和有界读取归 `preview-gestures.js`、`preview-read.js`。 |
| 密码库 `vault.html` | `vault-page.js` 编排本页状态与交互，`vault-render.js` 管渲染，`vault-core.js` 管客户端加解密与文档合并，`vault-envelope.js` 管密文信封，`vault-sync.js` 管本地状态和云同步。独立安全与同步约束见 §3.2。 |
| 展廊 `show.html` | 公开精选列表，页内启动请求与 `show.js` 消费 `/api/show`；只展示服务端授权公开的结果，不以管理 API 代替公共接口。 |
| 旧展廊 `gallery.html` | 兼容入口，跳转到 `/show` 并保留手动链接，不再维护第二套展廊。 |
| 分享 `share.html` | 接住 `/s/:slug` 的分享落地，负责访问提示、列表、预览与下载；复用传输能力，不在页面重做短链解析、密码或有效期判定。 |
| 旧文本粘贴 `paste.html` | 兼容跳转到 `vault.html`，脚本转发原 query 和 hash；保留无脚本兜底，不恢复独立粘贴业务。 |
| 收文件 `collect.html` | `collect.js` 编排外部提交，复用上传引擎并调用 `/api/collect`。收件凭证取自 URL fragment，经授权头发送，不改放查询字符串；保留重试提交标识及服务端权限和配额校验。 |
| 旧收件管理 `collect-admin.html` | 由 `collect-admin-redirect.js` 跳转到 `/admin/shares?tab=collect`，只按现有行为转发 `folder`，不扩大可转发参数。管理操作留在后台。 |
| 登录 `login.html` | 编排会话检查、密码与 Passkey 登录；复用 `passkey.js` 和 `/api/auth/`，站点会话由服务端校验，页面跳转不是权限边界。 |
| 接入 `webdav.html` | 展示接入说明、连接与挂载状态；WebDAV／MCP 的鉴权、协议和访问策略仍归 `/dav`、`/mcp` 和管理接口。 |
| 宣传 `promo.html` | 独立的普通未登录首屏，可读取公开展廊和品牌信息；呈现登录及显式访客入口，不承担会话鉴权职责。 |
| 备用首页 `index2.html` | 独立页面，仍有自己的行内启动、传输和投送交互；保留现有直接访问及回归覆盖，不把它当作跳转页或 `index.html` 的脚本所有者。 |

### 2.2 共享层与装载

通用工具复用 `assets/js/app-core.js`，传输机制复用 `upload-engine.js`、`download-engine.js`，不另造上传调度器。公共令牌、组件和动效以 `assets/css/design-system.css` 为准；页级样式只写增量，禁止在 HTML 内联样式定义 `@keyframes`。后台外置样式须保留级联位置。

保留入口现有的经典脚本或 ES module 装载方式及相对顺序，包括 `async`／`defer`、初始化和生命周期。先原样外提，再按职责拆；不要在同一个移动提交中更改 DOM、交互、首屏、队列合帧或其他性能参数。验证实际页面入口，不只测试工具函数。

### 2.3 单入口整合：先拆分，再组装

- 先机械拆出首页与宣传页的内联样式/脚本，再按[工作台壳与并行入口验收](docs/reference/single-entry-phase2.md)组装。
  选型固定为原生 ES Modules 编排与仓库本地 Vue 3；不增加构建步骤、不增加生产依赖。
- 工作台中已挂载的模块在分区切换时不销毁。按已确认的权限和首次访问加载数据与资产；
  直达设置不能借首页启动流程预读文件列表。旧管理、上传入口在对应阶段验收和切换前保持可用。
- 暂不合并隔空投送 UI 状态机。首页模块、上传台的 `airdrop.js` 和备用首页各自接入 `/api/airdrop/`；
  先对照连接码、发/收权限、轮询、交付回执、取消和重试，再仅提取已证明等价的协议行为。

## 3. 后端：路由保留顺序，存储差异留在适配层

### 3.1 公共入口与传输

- **认证与管理：** `functions/api/auth/` 管登录与会话；`functions/api/manage/` 和 `functions/api/admin/` 保留各自的管理鉴权和职责。设置接口负责校验并交给运行时配置层；API 的 CORS 来源白名单是后端配置，不是后台入口脚本的职责。
- **公开入口：** `/s/:slug` 解析短链，`/api/share-info` 提供获准的分享信息，`/api/show` 提供获准的展廊内容，`/api/collect` 管收件授权与提交；`/api/airdrop/` 管投送会话、发／收权限与交付状态。各自的作用域、有效期及缓存边界不得因前端复用而合并。
- **外部接入：** `/api/v1` 和 `/mcp` 共享 API Token、scope 与策略，MCP 工具应复用 v1 业务处理；`/dav` 保留自身的协议、凭据与挂载范围，不从接入页面推断授权。见[接入参考](docs/reference/agent-integration.md)。
- **文件直链 `functions/file/[[path]].js`：** Pages 入口负责编排。HTTP 条件与响应、字节缓存、访问校验和各后端读取分别归 `functions/utils/file-delivery/`。改动不得扩大内容的访问或缓存范围。保留公开路由、现有导出、访问控制相对位置、HEAD、Range、条件请求、取消与流式行为。提取协议帮助函数不等于重新定义各后端的响应语义。
- **分片完成 `functions/api/chunked-upload/complete.js`：** Pages 入口保留完成顺序和锁的生命周期。`functions/utils/upload-completion/` 分别持有存储路径、回执与校验、结果重放、元数据发布和清理。不把 R2、S3、Telegram 或暂存路径的假设强加给其他路径。存储明确确认后才能报告完成；结果未知时不盲目重发。保持重复完成、恢复、清理及失败状态的既有语义。
- 保留管理端默认拒绝、分享密码、有效期、权限校验和受保护内容的缓存隔离。不把真实凭据写到日志、提交或测试。保持现有文件、分享短链、API 和配置兼容；数据结构以 `functions/utils/schema.js` 为唯一真源，SQL 由 `npm run d1:migrations` 生成。保持既有 D1 权威模式及旧 KV 兼容边界，不因后端暂不可用而自行切换权威数据源。
- 对大文件保持有界分片、流式读写、背压与存储方限流；保留用户取消的结果，不自动切换下载方式或重启任务。调整策略必须与纯迁移拆成独立改动，并说明取舍与回退。

### 3.2 Vault：客户端明文，服务端密文

- 主密码经 PBKDF2 在浏览器派生密钥，文档以 AES-256-GCM 加密。本地持久副本及同步只保存／传输密文信封，不上传或记录主密码、派生密钥和明文。保留旧信封读取、升级和本地编辑／导出能力。
- [同步接口](functions/api/manage/vault.js)继承管理鉴权，保持同源与 `no-store`；[存储层](functions/utils/vault-store.js)只处理密文和版本元数据。云端写入及删除需要 D1，以 `expectedRevision` 作原子条件写；旧 KV 读取／迁移不是云端写入回退。删除和重建保留显式确认及绑定操作和版本的二次认证。
- 同步遇到版本冲突时在客户端拉取、解密、合并后有限重试，不以无条件覆盖解冲突。保留冲突副本、删除标记和本地待同步数据；保留 v2 信封的版本锚点、摘要链校验和回滚拦截。密钥参数改变、远端删除或历史异常时，不把本地未推送数据静默覆盖，也不自动重建云端。
- 涉及 Vault 时运行 `npm run test:vault`（同步、安全与模板校验）；改页面解锁、操作或装载时，另用一次性本地 Pages 预览设置 `KVAULT_VAULT_PREVIEW`，跑 `npm run test:vault:browser` 并确认 Chromium 用例实际执行。保留并发更新、冲突合并、删除／重建、回放防护和旧数据兼容的覆盖。

### 3.3 限额与并发

- 保留原子限额／配额预占和防重复处理。已有条件写的路径不得降级为分离的读、判定、写；保留预占、成功扣减和失败释放各自的时机。例如收件用 D1 在同一条写入中检查并预占容量（`collect-shared.js` 的 `reserveSubmission`）。用并发用例回归，不用两次串行请求代替。
- 区分真正的跨实例原子保证与兼容模式的尽力限制。隔空投送每日配额保留 isolate 内同步占位及失败归还，并用 KV 提供跨实例粗粒度约束；KV 不是强一致计数器，不承诺跨实例硬上限。参考[传输设计](docs/reference/upload-download-optimization.md)及 `scripts/test-airdrop-quota-race.mjs`。

## 4. 改动、验收与合并

1. 先确认入口、存储后端、出错阶段和可观察行为，再用一组定向测试固定基线。测试应覆盖已改边界及主要调用方，不删断言或把本应执行的用例改成跳过。
2. 模块迁移分别验证装载与行为：前端点验桌面和窄屏；纯外提校对字节或结构，有必要时做受控截图对比。后端通过实际 handler 使用模拟存储，覆盖该路径相关的访问、Range、缓存、完成重试、回执和取消。优先复用现有用例，例如 `test-preview-text-browser.mjs`、`test-file-delivery-providers.mjs`、`test-upload-completion-contract.mjs`；新增持久回归接入对应测试链。
3. 本地按影响范围跑定向测试和 `npm run check`；文档 PR 至少检查 Markdown 内容及相对链接。常规改动经 PR 合入 `dev`，确认 GitHub CI 全量、静态及 Chromium 检查通过。不直接改 `main` 或部署配置。
4. 分开报告本地与 CI 的通过、失败、跳过，以及部署和真机验收是否完成。模拟环境不写成真实设备或真实提供方；未做同后端、同文件、同网络与相同并发设置的前后对比，不声称性能提升。
