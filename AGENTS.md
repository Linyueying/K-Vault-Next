# K-Vault-Next：开发指引

## 开工

- 项目是个人云盘／图床，部署于 Cloudflare Pages + Pages Functions。优先用现有机制解决实际需求；即使典型并发低，也要保留跨标签、重复请求和断线重试时的鉴权、数据隔离、原子限额及防重复处理。不可把已有的原子配额预占／条件写改为先读再写，也不可把 KV 的尽力限制当成跨实例硬上限。
- 先读[架构设计规范](architecture-design-spec.md)确定改动归属。按需查[前端设计规范](design.md)、[传输参考](docs/reference/upload-download-optimization.md)、[D1 迁移清单](docs/guides/d1-migration-checklist.md)与[文档导航](docs/README.md)，不用通读全部材料。
- 先定位入口、存储后端和出错阶段；先用最小回归固定行为，再动实现。改共享逻辑还要抽查主要调用方。

## 改动边界

- 保持零生产运行时 npm 依赖、无编译打包、根目录可直接发布。通用工具复用 `app-core.js`，上传和下载复用各自引擎；公共样式以 `assets/css/design-system.css` 为准，不在 HTML 内联样式定义 `@keyframes`。
- 页面入口只编排本页；模块按职责拆，保留脚本装载、首屏、生命周期和 CSS 级联。首页、文件、分享、传输、设置共用一个 [Vue 工作台](docs/reference/native-workspace-five-sections.md)、一套主导航、一个上传队列和一个隔空投送会话。旧管理和上传地址的 GET/HEAD 是兼容入口，不恢复旧 HTML；保留原 `POST /upload`。预览渲染模块不接管权限、下载或请求取消。先原样移动，再改变职责；不为满足行数指标顺手改行为。
- 直链和分片完成的 Pages 路由保留公开契约及执行顺序，新增实现归对应的 `functions/utils/file-delivery/` 或 `functions/utils/upload-completion/`。不改变管理端默认拒绝、分享访问、受保护内容的缓存隔离及锁的生命周期。上传完成以回执为准，结果未知不盲目重发；取消后不自动重启。保持流式和有界内存。
- Vault 的明文、主密码和派生密钥不离开客户端；保留密文同步的 D1 版本条件写、冲突合并、防回滚及删除／重建校验。涉及 Vault 跑 `npm run test:vault`；涉及页面行为另跑 `npm run test:vault:browser`。
- 保持文件、分享短链、API 和配置兼容。不把某个存储后端的假设套给其他后端；不记录真实凭据。涉及 API 或配置按[开发指南](docs/development.md)同步文档；D1 只修改 `functions/utils/schema.js`，用 `npm run d1:migrations` 生成 SQL。涉及既有数据要说明升级及回退路径。

## 验证与交付

- 遵循最小必要测试原则：只验证本次改动直接影响的核心功能与必要的安全、数据完整性约束，优先复用已有定向用例。避免重复测试、全量回归和过度边界测试；必要验证通过后即结束，不额外跑同等覆盖的检查。只有改动风险、排查需要、用户明确要求或既有 CI 门禁要求时，才扩大范围。
- 优先使用已有兼容 Node；按需跑定向测试和相关的 `npm run check`，不为常规验证临时切换 Node 22。纯文档只校对改动内容和涉及的链接，不跑应用测试。
- 新增 JavaScript 文件、新增公开方法、改动公开方法签名时，为模块导出与跨模块调用补 JSDoc：写清参数和返回值（适用时用 `@param`、`@returns`；复用已有 `@typedef`）。不要为通过检查改变行为，不给生成文件加注解。新文件优先用 `// @ts-check`；旧文件按模块逐步开启，不打开全库 `checkJs`。
- `npm run check:types` 单独运行，CI 必须通过；不并入 `npm run check`。PR 描述列出类型检查结果。优先修正类型；确实无法合理表达的例外用 `@ts-expect-error` 并写一行具体原因，每个 PR 最多新增 3 处，禁止裸 `@ts-ignore`。
- 界面检查实际入口及窄屏；传输用模拟存储验证关键契约。保留已有断言，新增回归纳入 CI。报告通过、失败与跳过，分清本地模拟、真机、CI 和部署。性能结论要有同条件前后对照。
- 局部交互增强、小功能补齐、文档等常规改动完成必要本地验证后直接提交到 `dev`，无需开 PR；涉及功能完整性或架构大修的改动再开 PR 到 `dev`，按 [.node-version](.node-version) 的 GitHub CI 全量、静态及 Chromium 均通过后再合入。不要直接改 `main` 或部署配置；只改本次授权的范围。
