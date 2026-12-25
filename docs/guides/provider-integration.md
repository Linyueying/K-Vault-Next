# 存储后端集成验证

每层能证明的事不同。没有独立测试资源时，供应商验收记「未执行」，不可用本地通过代替。

| 层级 | 入口 | 判定 |
| --- | --- | --- |
| PR 单测 | `npm run test:provider-integration`（纳入现有 `npm test`） | 不联网。验证七种后端清单、凭据隔离、未配置或跳转时不写、索引与摘要不匹配时报错、结果不明不重试。 |
| 本地运行时 | `npm run test:provider-integration:local` | 编译本仓库的 Pages Functions，使用临时 workerd、D1、KV；R2 使用本地绑定模拟器，Telegram 与 S3 使用进程内协议替身。验证文件登记、读回 SHA-256、产品删除响应、API 404 和替身实物消失；不是供应商实测。 |
| 定时集成 | `node scripts/verify/provider-integration.mjs --tier scheduled --provider r2` | 由测试环境负责人在满足下方隔离条件后启用私有定时任务；单次选一个后端、不重试。仓库不新增排程，也不会从 PR 自动访问供应商。脚本只报告应用端往返；还需人工确认目标回执和清理。 |
| 发布验收 | `node scripts/verify/provider-integration.mjs --tier release --provider r2` | 已确认候选提交部署到专用 QA Pages 后，逐后端运行并在供应商侧核实。该小文件探针不等于发布通过；还要补齐[验收矩阵](upload-acceptance.md#3-真实供应商矩阵)中的边界和回退证据。 |

运行本地层前先按本仓库锁文件装好开发依赖（`npm ci`）；也可通过 `KVAULT_WRANGLER_CLI` 指定已安装的锁定版本 Wrangler CLI 本地路径。工具不需要连接或登录 Cloudflare。每次本地运行都用新目录，未预期的外部请求一律拦截；不使用任何配置的站点凭据或本地真实数据。完整 Pages 本地层须在隔离测试库明确完成管理员接管并确认 ready 才进行业务往返；旧版仅建表或预置 KV 的运行结果不等于本版本的端到端验收。

## 后端覆盖

| 后端 | 本地应用往返 | 已实现的真实 QA 入口 | 发布另验 |
| --- | --- | --- | --- |
| R2 | Workerd + 临时 R2 模拟绑定 | `r2` | 专用桶的对象、multipart 回执与中止清理 |
| Telegram | Bot API 文件发送、获取和删除替身 | `telegram` | 专用测试 Bot/会话中的单消息、虚拟分片回执及消息清理；维护者需先确认允许用途 |
| S3 兼容 | 签名请求形状与 PUT 内容摘要检查，临时对象替身 | `s3` | 专用桶的对象／版本；暂存、native 与中止分别验收 |
| Discord | 无 | 手工，未接入探针 | 独立测试频道的消息及附件 |
| Hugging Face | 无 | 手工，未接入探针 | 独立测试仓库的提交与文件；LFS 另验 |
| WebDAV | 此框架无；[另有本地演练](upload-acceptance.md#3-真实供应商矩阵) | 手工，未接入探针 | 专用测试目录、强 ETag 与准确清理 |
| GitHub | 无 | 手工，未接入探针 | 独立测试仓库和分支；Contents 与 Releases 分开验 |

## 启用真实 QA 前

1. 维护者核对候选提交、专用 `kvault-qa-*.pages.dev` 项目及其独立 D1、KV、桶、Bot 会话或仓库。凭据 ACL 只允许该测试目标；不要复用生产绑定，不要输入生产账号或数据。若无法确认隔离，停止。域名规则和令牌策略是防误操作护栏，不能证实服务端绑定的确独立。
2. 在 QA 站点建单后端、短期 v1 Token：只勾 `read`、`upload`，期限不超过七天，MIME 仅 `application/octet-stream`、目录前缀 `kvault-provider-qa`、最大文件大小 128–4096 字节。不加 `delete`、`share`。将 Token 放进私有运行环境的 `KVAULT_QA_TOKEN`，不要把值写进命令、代码、报告或命令回显。
3. 将逐字核对的无尾斜杠测试源设为 `KVAULT_QA_ORIGIN` 和本次预先批准的 `KVAULT_QA_ALLOWED_ORIGIN`。只有核对了隔离绑定后，才设 `KVAULT_QA_PROVIDER_ACK=dedicated-test-bindings-confirmed`；只有上一次探针对象均已对账后，才设 `KVAULT_QA_PRIOR_FIXTURES=accounted-for`。不要把这两项永久硬设在定时配置中。每次只跑一个后端；上次运行未清点或令牌过期时停止，不把错误当跳过或通过。

## 结果与清理

脚本先看能力和 Token 策略，之后只上传一份随机命名的小文件，不跟随跳转，不发送 Share 请求，也不访问上传响应的外部链接。验证索引中仅有本次文件，再通过带 Token 的 v1 下载比对长度及 SHA-256。超时、回执不匹配或写入结果不明时不重传；用输出的唯一文件名找管理员核对测试目标和权威索引。

真实 QA 不自动删除，即使应用往返通过也只输出 `app-roundtrip-awaiting-provider-reconciliation`。负责人与测试目标的管理员从本轮文件名定位记录，先核对后端对象、消息或版本及其他引用，再按[回执对账规则](upload-acceptance.md#4-回执对账与故障验收)只清理本轮已确认的专用测试对象，并复核文件不可读和供应商侧状态。无法证明目标、共享引用或删除结果时，停下并标记待核查，不开启后续定时运行。发布记录至少包含候选 SHA、环境类别、后端、字节与摘要、供应商回执类别、是否确认清理；不记录令牌、真实对象定位或签名地址。
