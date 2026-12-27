# K-Vault-Next 架构设计规范

本规范记录项目的模块边界、不可破坏的行为和验收要求。项目介绍、目录及数据层概览见[架构说明](docs/reference/architecture.md)；本地启动和分支流程见[开发指南](docs/development.md)；开发任务从 [AGENTS.md](AGENTS.md) 开始。

## 1. 部署与设计原则

- 只支持 Cloudflare Pages + Pages Functions。仓库根目录可直接发布；不引入编译、打包步骤或生产运行时 npm 依赖。新增前端第三方资源应本地化，不新增外部 CDN 依赖；不要顺手改变已有预览集成的开关或加载策略。
- 按实际职责拆分，不按行数机械切文件。页面入口和公开路由负责组合、状态及执行顺序；可独立测试的渲染、协议处理和存储适配归各自模块。职责内共享代码可以抽取，不为单个调用新增通用框架。
- 面向个人站点优化，保留跨标签重复操作、断线重试、多访客等实际并发的防护。不为尚不存在的多租户或高并发场景预建基础设施。

## 2. 前端：页面管组合，共享层管机制

### 2.1 页面入口与兼容边界

下表列出仓库根目录跟踪的 13 个 HTML 文件，包含兼容跳转和备用页面。旧管理和上传地址是 HTTP 入口，不是额外的 HTML 文件，见 §2.3。新增、改名或移除入口时，应同步更新本表并检查旧链接和主要调用方。

| 页面 | 职责与约束 |
| :--- | :--- |
| 工作台 `index.html` | HTML 直接显示首屏骨架；`assets/js/native-workspace/app.mjs` 装配唯一的 Vue 应用，`state.mjs` 编排会话和导航。首页、文件、分享、传输、设置是分区组件，不加载旧页模板。 |
| 预览 `preview.html` | `preview-page.js` 负责访问状态、读取预算、取消、下载与渲染选择；`preview-text.js` 只负责文本、Markdown、JSON 和表格渲染，不自行请求或绕过入口校验。手势和有界读取归 `preview-gestures.js`、`preview-read.js`。 |
| 密码库 `vault.html` | `vault-page.js` 编排本页状态与交互，`vault-render.js` 管渲染，`vault-core.js` 管客户端加解密与文档合并，`vault-envelope.js` 管密文信封，`vault-sync.js` 管本地状态和云同步。独立安全与同步约束见 §3.2。 |
| 展廊 `show.html` | 公开精选列表，页内启动请求与 `show.js` 消费 `/api/show`；只展示服务端授权公开的结果，不以管理 API 代替公共接口。 |
| 旧展廊 `gallery.html` | 兼容入口，跳转到 `/show` 并保留手动链接，不再维护第二套展廊。 |
| 分享 `share.html` | 接住 `/s/:slug` 的分享落地，负责访问提示、列表、预览与下载；复用传输能力，不在页面重做短链解析、密码或有效期判定。 |
| 旧文本粘贴 `paste.html` | 兼容跳转到 `vault.html`，脚本转发原 query 和 hash；保留无脚本兜底，不恢复独立粘贴业务。 |
| 收文件 `collect.html` | `collect.js` 编排外部提交，复用上传引擎并调用 `/api/collect`。收件凭证取自 URL fragment，经授权头发送，不改放查询字符串；保留重试提交标识及服务端权限和配额校验。 |
| 旧收件管理 `collect-admin.html` | 由 `collect-admin-redirect.js` 跳转到 `/admin/shares?tab=collect`，只按现有行为转发 `folder`，不扩大可转发参数。管理操作留在后台。 |
| 登录 `login.html` | `login-page.js` 编排会话检查、密码与 Passkey 登录；复用 `passkey.js` 和 `/api/auth/`，站点会话由服务端校验，页面跳转不是权限边界。 |
| 接入 `webdav.html` | 展示接入说明、连接与挂载状态；WebDAV／MCP 的鉴权、协议和访问策略仍归 `/dav`、`/mcp` 和管理接口。 |
| 宣传 `promo.html` | 独立的普通未登录首屏，可读取公开展廊和品牌信息；呈现登录及显式访客入口，不承担会话鉴权职责。 |
| 备用首页 `index2.html` | 独立页面，仍有自己的行内启动、传输和投送交互；保留现有直接访问及回归覆盖，不把它当作跳转页或 `index.html` 的脚本所有者。 |

### 2.2 共享层与装载

通用工具复用 `assets/js/app-core.js`，传输机制复用 `upload-engine.js`、`download-engine.js`，不另造上传调度器。公共令牌、组件和动效以 `assets/css/design-system.css` 为准；页级样式只写增量，禁止在 HTML 内联样式定义 `@keyframes`。后台外置样式须保留级联位置。

保留入口现有的经典脚本或 ES module 装载方式及相对顺序，包括 `async`／`defer`、初始化和生命周期。先原样外提，再按职责拆；不要在同一个移动提交中更改 DOM、交互、首屏、队列合帧或其他性能参数。验证实际页面入口，不只测试工具函数。

### 2.3 原生工作台和兼容地址

- 以[五区工作台](docs/reference/native-workspace-five-sections.md)为准；[工作台壳与并行入口验收](docs/reference/single-entry-phase2.md)仅是历史记录。原生 ES Modules 配合仓库本地 Vue 3，分区代码从 HTML 预加载，不为切换分区再取代码或重建应用。桌面顶栏与移动 Dock 只显示一套主导航。
- 按已确认的权限和首次访问加载分区数据；未认证不取私有数据，直达设置不预读文件列表。切换分区保留已挂载的视图和待传任务，身份失效时清除私有状态。上传与隔空投送是全局操作，各入口共享传输队列与投送会话；保留连接码、发/收权限、轮询、回执、取消及重试协议。
- 旧 `/admin`、`/admin/…`、`/admin.html`、`/upload`、`/upload.html` 的页面 GET/HEAD 内部返回工作台，无外部重定向；不能吞掉查询、片段或旧链接的认证意图。`assets/js/native-workspace/bookmark-target.mjs` 解释旧书签。管理端传输与获准访客上传虽同属传输区，权限不互换，打开书签不自动重试。原 `POST /upload` 仍交上传处理器；`POST /upload.html` 不是上传别名。
- 用[退役清单](docs/reference/native-workspace-host-retirement.md)核对旧客户端与在途任务兼容性。测试专用旧文档不能作为当前界面的验收证据；在本机 Pages 上跑 `node scripts/verify/phase4-route-compatibility.mjs` 和 `npm run test:native-workspace-transfer:pages` 验证真实入口及上传回执。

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
