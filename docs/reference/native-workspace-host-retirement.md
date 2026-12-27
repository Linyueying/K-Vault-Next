# Retiring the Legacy Workspace Documents

这是一份只影响前端入口的回退与依赖清单，不是“已迁完”或“已放行”的记录。最终删除根目录的 `admin.html`、`upload.html` 单独提交，与 URL/客户端路由切换分开；不删除存储对象、D1/KV 数据、队列账本或在途任务。

## 哪些依赖必须留下

- **HTTP 合约**：`functions/admin/[[path]].js`、`functions/upload.js`、`functions/_middleware.js` 和 `functions/utils/workspace-page.js` 保留。只在 GET/HEAD 将旧文档 URL 内部指向根首页，静态错址不返回伪 HTML，.html 别名不接收上传 POST。serve 时不外发访客 Cookie/查询到静态资源，不改变地址栏，不缓存受限文档。旧路径仍然是对外产品接口。
- **外部使用者**：独立 `collect-admin.html` 会向旧分享管理入口传入收件目录；`index2.html`、`promo.html`、`share.html`、`show.html`、`vault.html`、`webdav.html` 仍可链接旧地址。客户端还包括 `collect-admin-redirect.js`、`collect-admin.js`、`download-engine.js`（接收下载指引）、`index-share.js`（locate/folder）、`promo.js`（登录回跳）、`vault-render.js`、`home-workbench.js` 和已打开的老 admin/index 客户端。**这些是 URL 消费者，不是必须保留旧 HTML 的原因。**
- **在途和共享模块**：旧静态模块 URL、`_redirects` 中的两条模块名兼容别名、上传/下载引擎、传输主控/账本、`airdrop-wire`、认证和目标存储绑定不随 HTML 删除。已打开旧页的用户不能被迫重载来完成原操作。公开分享、保险箱、预览和收件等独立页也不删。
- **功能交接**：文件创建/改名/移动、收藏与批量、Telegram→R2（不是普通目录移动）、全套排序和后端筛选、受保护分享/回收、配置与安全设置、在途重试/取消和上传历史均须有原生主人。不要用“更多/完整管理”链接回已经切换的同一个 URL；不要丢弃历史失败项，或用成功的 HTTP 响应替代上传/下载回执。

## 删除旧 HTML 前需迁移的验证

旧 UI 的独立对照与新应用的验收是两种检查。根页面删除后，不得让源码读取器自动拼出一套旧模板，更不能用它作为真实页面。浅克隆 CI 不保证有历史 Git 对象。如确需留旧对照，固定真实旧文档为**测试专用且不能发布访问**的输入，或在原阶段提交运行它；真实 URL 测试仍取当前纯原生文档。

| 检查类别 | 现有消费者 | 处理 |
| --- | --- | --- |
| 真实路由与旧书签 | `test-workspace-legacy-page/router`、`verify/phase4-route-compatibility`、`verify/native-stage2-legacy-pages` | GET/HEAD、原查询、静态 404、错误 HTML 503、独立页面及 `POST /upload` 原样保留。Stage2 脚本验证两个真实旧文档，只能用于 Stage2；五区版需在真实入口验证分区、登录回跳及历史，不用旧选择器。 |
| 浏览器里单独验证旧组件 | `test-admin-deployment-version`、`test-admin-transfer-hub`、`test-data-consistency`、`test-consistency-{ui,global-ui,telegram-ui,telegram-retry-ui}`、`test-product-{data,nav}-first-paint`、`test-upload-browser`、`verify/admin-dock` | 这些测试目前显式使用 `historicWorkspaceFixtureFile`。保留传输/安全/只读语义对照；分区、弹窗、导航、首屏指标迁到五区真实 DOM，不声称旧组件的断言覆盖它。 |
| 源码、图标和模板检查 | `source-pages.mjs`、`page_sources.py`、`test-utils`；`test-admin-{autosave,entry-click,file-first-load,folder-create,inline-upload-ui,settings-load,transfer-hub}`、`test-collect-admin-ui`、`test-product-nav-first-paint`；`check_shared.py`、`check_style.py`、`check_styles.py`、`check_tokens.py`、`subset-fontawesome.py` 与 `verify-templates.mjs` | 枚举实际发布的 HTML；五个组件的内容/样式/图标在**真实导入图**中检查。旧模块的契约输入可单独显式读取，不能再被当作可部署文档。 |
| 已开标签页与在途任务 | `phase4-browser`、阶段 0/2/3 验证脚本、原传输与投送协议测试 | 旧证据保留在原提交，新运行使用五区实际选择器。对账按文件/任务所有者和服务端回执，不因迁移自动重发、重设取消标志或发布第二条记录。 |

## 代码回退顺序

1. 记录候选 SHA、上一个**可实际访问**的预览部署，以及测试任务标识/回执；不要复制 Cookie、带密钥的 URL 或生产数据。没有已隔离的 QA 资源就不做线上演练。
2. 需要撤回时先恢复物理文件退役提交，再撤回本阶段的客户端目标映射与 GET/HEAD 切换；一起部署同一份 HTML、脚本和 Functions。若仅需快速恢复预览，回到记录的完整上一部署，而不是逐文件热改。数据库、KV、存储后端不回滚。
3. 上一版本重新接管旧 URL 后，分别核对已有回执、隔离环境文件字节、待传/取消记录和旧书签。无法确认结果的任务保留“待核对”；不据此删除对象、重放上传、恢复取消任务或宣布回退验证成功。
