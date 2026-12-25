# 核心数据契约（JSDoc）

本文约定 **JavaScript 模块之间** 的公共契约。类型只参与静态检查，不引入运行时依赖或编译，也不改变已部署的 HTTP、WebDAV、MCP 或 D1/KV 数据格式。

## 公共类型与归属

基础共享类型从 [`core-contracts.js`](../../functions/utils/core-contracts.js) 以 JSDoc `import()` 引用，不用运行时导入。现有领域类型仍由原模块导出，基础模块不反向依赖它们。

| 类型 | 含义与边界 |
| :--- | :--- |
| `StorageBackend` / `StoredFileBackend` | 前者仅描述七种受支持的写入后端；后者额外支持旧文件索引中的 `kv`。不把历史标签当成新上传目标。外部字符串仍须经过入口校验。 |
| `FileMetadata` / `FileRecord` | 分别从 [元数据模块](../../functions/utils/metadata-d1.js) 和 [文件记录模块](../../functions/utils/file-record.js) 引用，不另定义一份字段。历史索引可缺少字段，提供商特有元数据由原模块解释；内部记录不能原样当成公开 API 响应。 |
| `LocatedFileRecord` / `FileDeliveryAdapter` | R2、S3、Discord、Hugging Face、WebDAV、GitHub 的物理读取器接收路由已定位的记录，不额外探测旧 KV 记录来猜测文件身份。Telegram 无元数据签名直链仍走独立授权契约。 |
| `SessionMethod` | 新签发会话的认证方式为 `password` 或 `passkey`；不是 Basic 鉴权、站点公开模式或请求鉴权结果。旧持久化数据不因类型别名而变成已验证输入。 |
| `Result<Success, Code, Failure>` | 新增或对照确认已经同形的内部结果，使用字面量 `ok` 分支。成功字段与 `ok: true` 同层；失败至少为 `{ ok: false, code, message }`，可附该入口已有的字段。成功载荷和失败附加字段不要复用保留字段 `ok`、`code`、`message`。 |
| `ApiErrorBody<Code>` | 仅描述 [`apiError` 已有的 v1 错误信封](../../functions/utils/api-v1.js) `{ success: false, error: { code, message, ... } }`。HTTP 状态、缓存头和序列化仍由原入口决定。 |

示例：[`validateRemoteUrl`](../../functions/utils/ssrf-guard.js) 的成功值含有 `URL` 对象，失败值含机器码与说明。调用方先检查 `if (!result.ok)`，再分别读 `result.code` 或 `result.url`。已有 `null`、`Response`、`authenticated` 等约定保持原样；不要为统一类型重包或重写线上的响应。

## 错误码与恢复边界

`StableErrorCode` 是第一批现有核心机器码的类型索引，不是全站错误清单或生成器。按入口选用窄的子集；添加新公共码时，应在拥有该语义的模块和测试中先固定含义。程序按 `code` 分支，不匹配面向人的 `message`；公开错误不得暴露凭据、签名 URL、堆栈或正文。

| 契约 | 现有语义 |
| :--- | :--- |
| `PasskeyErrorCode`、`PREVIEW_AUTH_NOT_CONFIGURED` | 区分无效输入、会话需重新认证、限流、不可用等；现有状态码、挑战与处理分支不变。 |
| `RemoteImportErrorCode` | 区分不合法的原始 URL、无法解析的跳转及目标未通过现有策略；校验本身不承诺 DNS 或网络出口行为。 |
| `D1_UNAVAILABLE`、`METADATA_WRITE_FAILED` | 区分权威 D1 无法使用和登记失败；不能据此推断供应商写入没有发生或自动切换权威存储。 |
| `UploadRecoveryErrorCode` | 区分分片缺失/不完整、任务过期、内容冲突、原任务暂需重试、结果未知。处理保留各入口自己的状态与 `retryable`；`UPLOAD_RESULT_UNKNOWN` 不允许盲目重发。 |

现有分片、站点认证和 MCP JSON-RPC 分别有自己的响应形状（例如分片使用顶层 `code`，JSON-RPC 错误码为数字）。类型合约不是把它们迁移为 v1 的许可；已有对外响应以 [OpenAPI](openapi.yaml) 与实际入口为准。


## 严格类型门禁

`npm run check:types:core` 使用 [`tsconfig.core.json`](../../tsconfig.core.json) 与同一锁定版本 TypeScript，按 `strict + checkJs` 检查核心契约、站点认证、会话和 Passkey 存储。CI 会同时运行原有的 `npm run check:types`；没有替换它。

严格检查会解析全部依赖；首批只把配置中显式列出的文件和无文件定位的诊断当成阻塞项。工具会报告范围外诊断数量；本地可用 `npx --no-install tsc --noEmit -p tsconfig.core.json` 查看未过滤的明细。扩大范围时先处理该模块的严格诊断，再将其加入显式清单；不要用 `@ts-nocheck` 掩盖问题。

认证结果仍以 `authenticated` 和 `reason` 区分。历史 KV 会话可能没有 D1 会话标识，但本版本不再接受 KV 会话作为成功认证，旧 KV 会话须重新登录。当前浏览器会话身份来自核验通过的 D1 行，包含会话标识；Passkey 新会话需要凭据 ID。Basic 和公开访问的认证形状保持独立。D1 查询结果的类型断言局限在 SQL 投影边界，不额外改变持久化内容或鉴权行为。
