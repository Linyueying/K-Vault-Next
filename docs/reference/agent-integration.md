# K-Vault Agent 接入指南（API Token / MCP）

面向机器客户端 —— MCP Agent、GitHub Actions、Coze Workflow、ShareX、自动化脚本 —— 的 K-Vault 图床接入说明。**第 3 节是原生 MCP 端点（推荐）**；第 4 节是直接调 REST 的对照表。机器可读接口定义见 [openapi.yaml](./openapi.yaml)。

所有示例中的 `https://your-kvault-domain` 替换为你的部署地址；`$KVAULT_API_TOKEN` 为 Token 明文（形如 `kvault_<id>_<secret>`），仅创建/轮换时返回一次，切勿写入仓库、日志或截图。

## 1. 准备 Token

### 方式 A：管理后台

登录 → 「API Token 管理」→ 新建：填写名称、勾选 scopes、可选过期时间与策略（allowedStorages / folderPrefix / maxFileSize，界面按 MB 填写大小）。明文仅创建时展示一次。

### 方式 B：Admin API（Basic 认证）

```bash
curl -X POST "https://your-kvault-domain/api/admin/tokens" \
  -u "$BASIC_USER:$BASIC_PASS" \
  -H "Content-Type: application/json" \
  -d '{"name":"blog-bot","scopes":["upload","read"],"expiresAtMs":1790000000000,"policies":{"folderPrefix":"blog"}}'
```

> 未配置 `BASIC_USER` / `BASIC_PASS` 时 admin API 整体 fail-closed，返回 503 `ADMIN_AUTH_NOT_CONFIGURED`。普通业务还必须同时绑定 `DB` 和 `img_url` 并通过 D1 接管身份核验：缺绑定返回 503 `REQUIRED_BINDINGS_MISSING`，双绑定未接管或原库核验失败返回 503 `D1_UNAVAILABLE`。不要换空库或删接管标记来绕过错误。

Telegram 实验下载属于站点管理设置，不属于 REST v1 Token 或 MCP 的权限。管理员通过 `GET /api/manage/settings` 查看 `download.telegramLiveEnabled`；向同一路径 POST `{"download":{"telegramLiveEnabled":true}}` 开放可选入口，传 `false` 关闭。只接受 JSON 布尔值，`DELETE /api/manage/settings?group=download` 恢复默认关闭。客户端的普通文件下载不需要读管理设置。

同一开关控制单文件下载页的 [Android 系统下载器兼容方式](../telegram-download-verification.md#android-系统下载器)。仅公开、无访问限制的 2 至 8 片 Telegram 文件可通过网页协商 HTTP 附件。REST v1 和 MCP 仍按原有的分片 Range 规则下载。

### 工作台文件列表（仅管理员）

`GET /api/manage/list` 和 `GET /api/manage/folders` 的 `X-KVault-List` 只控制工作台的返回字段与读取方式，不能授予管理权限。已有管理客户端省略该头即可保持兼容。机器客户端继续使用 REST v1 或 MCP 的 `kvault_list_files`。详见[工作台文件列表协议](../development.md#工作台文件列表的空页合并)。

### 影像展来源复核（仅管理员）

`GET /api/show` 是公开清单，不含待核对的作品、候选文件或核对值。按 `next` 继续翻页，不能把带游标的空页当作结束。`/api/manage/show` 只接受站点管理员会话或 Basic，不属于 REST v1 Token 的 `share` 权限。管理端 GET 可返回 `sourcePending: true`；只有合格的当前 D1 文件才有 `candidate`，这不是原文件身份的证明。保留原展品文案时，先请管理员在“设置 → 站点与展示 → 影像展作品”核对具体文件和公开范围，确认后才向同一路径 POST `{action:"confirm-source", id, stamp: candidate.stamp}`。不要自动批量确认。只编辑待核对的标题、说明或标签用 `edit-pending`，不公开文件。若收到 409 则重新读取并核对；回执未知不要重发。见[来源与回退边界](native-settings-parity.md#indexed-publication-contract)。

### 数据一致性诊断（仅管理员）

浏览器会话或管理员 Basic 可调用 `GET /api/admin/db-status?check=consistency`。不要发送 REST v1 Token：这是独立的只读管理检查，同源、禁止缓存，也不接受 `apply=1`。默认抽查；指定目标时传 `target=file&fileId=...`（精确 D1 文件 ID）或 `target=folder&folderPath=...`（规范目录路径），返回单个 `records` 检查。 定向全局核对传 `target=global&scope=records`；首次省略 `after` 和 `through`，随后把响应的 `through` 原样随 `after=next` 发送，至 `next` 为空结束。全局只查仍在使用的索引文件，不做孤儿对象扫描，也不是跨系统快照。继续分页时保留同一目标，传该类别的 `scope` 与 `after=next`；单文件不分页并自动核对 Telegram；目录与全局可明确加 `telegram=1`（续页保持相同选项）。Telegram 限流时 `records.retryAfter` 返回应等待的秒数，未核对的文件不记入当页计数；等待后有 `next` 就从它继续，否则重试本页。若首次全局检查就在第一条被限流，用 `after=0` 和响应的 `through` 重试，保留原扫描范围。结果区分 `scanned`、`verified`、`notChecked` 和 `sampled`（首尾通过但未覆盖整文件，是 `notChecked` 的子集）。只在 `records` 返回经授权的 `problemFiles`（确认的问题）及 `reviewFiles`（已尝试但需复查的 Telegram 文件），只给文件名、目录、固定原因和不透明定位编号。只有 `no_issues_found` 表示当前报告范围内有实际核对且未发现异常；其他状态不代表全站异常或正常。结果仅供复核，不提供修复或删除；详见[开发指南](../development.md#数据一致性检查)。

### Scopes

同一套 scope 同时约束 REST 与 MCP：REST 按请求路径推导所需 scope，MCP 按被调用的**工具**推导。

| Scope | REST 能力 | MCP 工具 |
| --- | --- | --- |
| `upload` | `POST /api/v1/upload`、`POST /api/v1/import` | `kvault_upload_file`、`kvault_import_url` |
| `read` | `GET /api/v1/files`、`GET /api/v1/file/:id`、`GET /api/v1/file/:id/info` | `kvault_list_files`、`kvault_get_file_info`、`kvault_get_file`、`kvault_list_pastes` |
| `delete` | `DELETE /api/v1/file/:id` | `kvault_delete_file` |
| `paste` | Paste 相关端点 | `kvault_create_paste` |
| `share` | `GET` / `PATCH /api/v1/file/:id/share` | `kvault_manage_share` |

`kvault_capabilities`（公开）与 `kvault_token_info`（任意有效 Token）不要求额外 scope。

> **`share` 为什么单独一个 scope，而不是复用 `upload`？**
> 「能不能上传」与「能不能把**已有**东西公开出去」是两种风险。前者是往你自己的空间里放东西，后者是**改变一个已存在对象的对外可见性**——包括给别人的文件挂上公开短链。把 publish 能力与 write 能力绑死，会让「只想让 Agent 传个图」的场景被迫附带对外发布权，所以这里刻意拆开。
>
> **已签发的 Token 不会自动获得 `share`**：scope 是白名单，新增 scope 后旧 Token 仍然只持有签发时的那个集合（fail-closed）。需要时到后台给对应 Token 勾上 `share`，或直接重新签发一个。

### 策略（policies，可选）

创建/更新时传入，服务端对每次请求强制执行：

| 字段 | 说明 | 违规返回 |
| --- | --- | --- |
| `allowedStorages` | 限定存储后端（telegram / r2 / s3 / discord / huggingface / webdav / github） | 403 `POLICY_DENIED` |
| `folderPrefix` | 限定目录前缀 | 403 `POLICY_DENIED` |
| `maxFileSize` | 单文件字节上限（管理界面按 MB 输入，自动换算） | 413 `POLICY_FILE_TOO_LARGE` |

## 2. 鉴权与通用约定

- 除 `GET /api/v1/capabilities` 外，所有 v1 端点需要 `Authorization: Bearer $KVAULT_API_TOKEN`。
- 成功响应：`{"success": true, ...}`；失败：`{"success": false, "error": {"code": "...", "message": "...", "detail": "..."}}`。
- 常见错误码：
  - 401 `TOKEN_MISSING` / `TOKEN_INVALID` / `TOKEN_EXPIRED` / `TOKEN_DISABLED`
  - 403 `SCOPE_REQUIRED` / `POLICY_DENIED`
  - 413 `FILE_TOO_LARGE`（文件或整份 multipart 表单）、`POLICY_FILE_TOO_LARGE`（令牌）、`IMPORT_TOO_LARGE`（图片导入）
  - 触发令牌级限流返回 429
- 仅 `POST /api/v1/upload` 实现 `Idempotency-Key`（≤200 字符）：同一 Token、Key、文件完整字节和上传选项在 24 小时内可重放已记录的结果，响应头带 `Idempotency-Replayed: true`。同名、同尺寸、同格式但字节不同会返回 409（不能用元信息代替内容）；表单 boundary 改变不影响同一请求。这不保证超时的第三方写入一定没有发生。`/api/v1/import` 不提供此类请求键重放；它的 `deduplicate: true` 是按已发布图片的内容查重，不能排除并发写入。

## 3. MCP 端点（原生，推荐 Agent 使用）

K-Vault-Next **原生实现**了 MCP（Model Context Protocol），不依赖任何第三方 SDK。相比自己拼 REST 调用，直接用 MCP 的优势是：工具描述与参数 schema 由协议自动下发给模型，无需人工维护提示词。

### 3.1 端点形态

| 方法 | 路径 | 行为 |
| :--- | :--- | :--- |
| POST | `/mcp` | JSON-RPC 2.0 请求（单条对象，或批量数组） |
| GET | `/mcp` | `405 Method Not Allowed` —— 无状态模式不提供 SSE 流 |
| OPTIONS | `/mcp` | `204` 预检 |

`/mcp/anything` 与 `/mcp` 等价：会话信息走 header 不走路由，路径段无语义。

**传输**：Streamable HTTP。响应 `Content-Type: application/json`。

### 3.2 开启方式与权限控制

默认**关闭**。未开启时 `/mcp` 返回 `404`（等同不存在，不给探测者正面信号）。

#### 方式一：后台设置（推荐，改完即时生效）

进入 **管理后台 → 系统设置 → MCP 端点**：

- **总开关**：启用 / 关闭 `/mcp`。保存写入 KV，**立即生效，无需重新部署**。
- **工具级开关**：逐个启用 / 关闭 11 个工具。关闭后该工具
  - 不出现在 Agent 的 `tools/list` 里；
  - 即使 Agent 硬编码工具名直接 `tools/call`，也会被拒绝，返回
    `result.isError=true` 且 `error.code = "TOOL_DISABLED"`。
- **服务地址**：一键复制 `/mcp` 完整地址，供填进 MCP 客户端。

工具级开关是**部署级上限**，与 API Token 的 scope 是**「与」**的关系：
某个工具既要未被后台关闭，又要 Token 具备它所需的 scope，才能调用成功。

#### 方式二：环境变量（部署期基线）

```bash
# Cloudflare Pages → Settings → Environment variables
MCP_ENABLED=true
```

优先级：**后台设置（KV）覆盖环境变量**。点击后台「恢复默认」会清除 KV 覆盖，
回退到 `MCP_ENABLED`。工具级禁用清单**没有**环境变量形态，只在后台维护。
`MCP_ENABLED` 取值兼容 `true / 1 / yes / on`（大小写不敏感）。

> **生效时机（易踩坑）**：`/mcp` 的开关判定**每个请求都重新读一次配置**
> （KV 覆盖 > 环境变量，带 30 秒 isolate 缓存），因此后台改完开关**立即生效**，
> 也不会因为请求落到不同 isolate 而失效。
>
> 早期版本为了「零 KV 往返」改为读进程内内存镜像，结果镜像只在「刚保存过配置
> 的那个 isolate」、且仅 30 秒内有效；一旦过期就回退到环境变量 `MCP_ENABLED`，
> 而后台保存的开关只存在 KV 里 —— 表现为「后台明明开着 MCP，过一会儿访问
> `/mcp` 却一直 404」。现已改为回源读取，不再有此问题。

> 工具级清单存的是「**禁用**」名单而非「启用」名单：将来新增工具时，
> 存量部署的配置里没有它的名字，因此默认可用 —— 不会因为不在旧白名单里
> 而被静默关闭。

开启后复用与 `/api/v1` **完全相同**的 API Token、scope 与策略体系；跨域白名单也复用 `API_CORS_ORIGINS`，不新增变量。

### 3.3 无状态设计（重要）

本服务端**不分配 `Mcp-Session-Id`**：

- Cloudflare Pages Functions 无常驻进程，维护会话需落 KV + 每请求回读，而 KV 免费额度仅 1000 写/天；
- MCP 规范明确允许服务端不分配会话，此时客户端**不得**发送 `Mcp-Session-Id`；
- 每个 POST 自包含，天然吻合 Serverless 请求模型。

客户端若发送 `Mcp-Session-Id`，服务端会忽略且不回传该响应头，客户端应自动降级为无状态模式。

### 3.4 鉴权粒度：握手免鉴权，tools 强制鉴权

MCP 端点的鉴权**按 JSON-RPC 方法区分**，而不是在 HTTP 层一刀切：

| 方法 | 是否需要 Token | 说明 |
| :--- | :--- | :--- |
| `initialize` | 否 | 协议握手。带 Token 才返回 `capabilities.tools` 与 `instructions` |
| `ping` | 否 | 连通性探测 |
| `notifications/*` | 否 | 单向通知，服务端回 `202` 无 body |
| `tools/list` | **是** | 缺失 → HTTP `401` |
| `tools/call` | **是** | 缺失 → HTTP `401` |

这样设计的原因：

1. **客户端行为契合**：主流 MCP 客户端（Claude Desktop、各语言 SDK）在 `initialize` 阶段还不一定发送 `Authorization`，它们把「建立连接」和「提供凭据」分两步。若握手就 401，客户端在拿到 `capabilities` 之前就断了，无法协商、无法降级。
2. **不泄露信息**：匿名 `initialize` 只返回协议版本与 `serverInfo`，**不声明 tools 能力、不返回 `instructions`**。工具清单属于需要 Token 才可见的资产。
3. **失败仍然关闭**：`tools/list` 与 `tools/call` 强制鉴权；MCP 总开关（后台或 `MCP_ENABLED`）未开启时整个端点 404。

> 批量请求（数组）逐条独立判定。若批内任一条是 `tools/*` 且未带 Token，整个 HTTP 请求按 `401` 返回——因为「这次请求本身没通过鉴权」是传输层事实，逐条 200 会掩盖它。

### 3.5 协议握手与版本协商

> **`initialize` / `ping` / `notifications/*` 是握手方法，无需 Token**（见 3.3 的鉴权粒度说明）。
> 不带 `Authorization` 也能完成握手，但响应的 `capabilities` 会是空对象、不返回 `instructions`——
> 即**不暴露工具清单**。要拿到完整能力声明与 `tools/list`，仍需在请求上带 Token。

匿名握手（可用于探测服务端是否支持 MCP）：

```bash
curl -s -X POST "https://your-kvault-domain/mcp" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize",
       "params":{"protocolVersion":"2025-06-18",
                 "capabilities":{},
                 "clientInfo":{"name":"my-agent","version":"1.0"}}}'
```

匿名响应（注意 `capabilities` 为空）：

```json
{"jsonrpc":"2.0","id":1,"result":{
  "protocolVersion":"2025-06-18",
  "capabilities":{},
  "serverInfo":{"name":"k-vault-next","version":"1.0.0"}}}
```

带上 Token 后，同样的请求会返回完整能力与引导语：

```bash
curl -s -X POST "https://your-kvault-domain/mcp" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize",
       "params":{"protocolVersion":"2025-06-18",
                 "capabilities":{},
                 "clientInfo":{"name":"my-agent","version":"1.0"}}}'
```

```json
{"jsonrpc":"2.0","id":1,"result":{
  "protocolVersion":"2025-06-18",
  "capabilities":{"tools":{"listChanged":false}},
  "serverInfo":{"name":"k-vault-next","version":"1.0.0"},
  "instructions":"K-Vault-Next 是一个 serverless 文件托管服务……"}}
```

**版本协商规则**：服务端支持 `2025-06-18` / `2025-03-26` / `2024-11-05`。客户端给的版本命中列表则原样回显；**未命中时回服务端最新版，而不是报错**——按规范，服务端必须返回一个自己支持的版本，由客户端决定是否继续。

`capabilities` 中**只声明 `tools`**：未实现的能力不会声明，否则会诱导客户端调用不存在的 `resources/*` 或 `prompts/*` 并收到 `-32601`。

握手后客户端应发送 `notifications/initialized` 通知（无 `id`），服务端回 `202` 且无响应体。

### 3.6 列出工具

```bash
curl -s -X POST "https://your-kvault-domain/mcp" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

响应 `result.tools[]`，每项含 `name` / `description` / `inputSchema`。

> ⚠️ **`tools/list` 只返回当前 Token 有权限调用的工具。** 这是刻意的：工具清单会被客户端喂给模型，列出必然被拒的工具等于诱导模型反复调用并拿到错误。
>
> 注意这只是**可见性过滤**，不是安全边界——`tools/call` 每次仍会按 scope 二次校验。

### 3.7 调用工具

```bash
curl -s -X POST "https://your-kvault-domain/mcp" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
       "params":{"name":"kvault_list_files",
                 "arguments":{"limit":10,"storage":"r2"}}}'
```

成功响应：

```json
{"jsonrpc":"2.0","id":3,"result":{
  "content":[{"type":"text","text":"{\"success\":true,\"files\":[...],\"pagination\":{...}}"}],
  "isError":false}}
```

**结果的 `content[0].text` 是 JSON 字符串**（而非自然语言），可直接解析出 `id` / `links` 等字段。所有工具的产出都是这一形态，跨客户端兼容性最好。

### 3.8 工具清单（11 个）

| Tool | 所需 scope | 说明 |
| :--- | :--- | :--- |
| `kvault_capabilities` | 公开 | 已启用的存储后端、上传上限、图片类型 |
| `kvault_token_info` | 任意 Token | 当前 Token 的 scopes / policies / 用量 |
| `kvault_upload_file` | `upload` | base64 上传，**适合 ≤512KB**；支持 slug / 有效期 / 密码。返回含顶层 `directLink` |
| `kvault_import_url` | `upload` | 服务端抓取远程 URL 入库，**远程大文件走这个**（带 SSRF 防护） |
| `kvault_list_files` | `read` | 游标分页列表 |
| `kvault_get_file_info` | `read` | 文件元信息（JSON） |
| `kvault_get_file` | `read` | 下载链接、状态和可选的小文件文本预览（不内联二进制） |
| `kvault_manage_share` | `share` | 为**已有**文件创建 / 修改 / 取消 / 查询分享。支持短链 slug、有效期、次数、密码、标题描述 |
| `kvault_delete_file` | `delete` | 永久删除 |
| `kvault_create_paste` | `paste` | 创建文本片段 |
| `kvault_list_pastes` | `read` | 文本片段列表 |

**大文件的三条出口**（同时也是工具 `description` 里强调的内容）：

| 场景 | 走哪条路 |
| :--- | :--- |
| 远程 URL | `kvault_import_url` —— 服务端抓取，内容不经过模型上下文 |
| **本地文件**（不超过 v1 直传上限，至多 40 MiB） | 命令行 `node scripts/kvault-upload.mjs upload <路径>`（见 §3.13） |
| 超过当前目标直传上限 | 网页端**分片上传**（R2 原生 multipart，最高 10 GiB）—— 需 Cookie/Basic 会话，不接受 API Token |

工作台的 [Telegram 批量调度与拒绝回执](upload-download-optimization.md#工作台批量上传到-telegram) 只用于浏览器上传。v1 / MCP 不使用 `directRejected` 或分片许可。请勿根据 HTTP 429 自动重发整批文件。

> 为什么本地文件不该硬塞进 `kvault_upload_file`：base64 会使体积膨胀约 33%，而 `/mcp` 请求体上限 1MiB，实际只能传约 750KB 的原文件。超过后模型只能反复重试同一个必然失败的工具。

**`kvault_get_file` 的文件响应**统一返回 `download`、`fileId`、`status` 和 `contentType`，包括 MIME 为 `application/json` 的用户文件。仅当实际文件内容不超过 4096 字节、完整读取成功且 UTF-8 解码结果非空时，才增加文本字段 `preview`。预览不是解析后的 JSON 控制响应；大文件用 `download` 获取。REST v1 仍返回文件字节，密码、权限、过期等错误仍由 MCP 透传为 v1 的 JSON 错误信封。

**`kvault_upload_file` / `kvault_import_url` 的返回含顶层 `directLink`**：等于 `links.download`，另附 `note: "Direct link: <url>"`。这是 MCP 适配层额外加的，**直接调 REST 的客户端不会看到该字段**。

#### `kvault_manage_share` 的增量语义（重要）

这个工具解决的是「文件已经在存储里了，我想给它挂个分享链接」——此前只能重新上传一遍。

| `action` | 行为 |
| :--- | :--- |
| `create`（默认） | 创建或**覆盖**分享配置 |
| `update` | **增量**修改，只改传入的字段 |
| `revoke` | 取消分享：清空全部限制并删除短链映射 |
| `get` | 只查询当前分享状态，不改数据 |

**增量语义是「字段缺席 = 保持不变，字段存在但为空/0 = 清除」**：

| 你传的 | 效果 |
| :--- | :--- |
| 不传 `expiresIn` | 保持原有有效期 |
| `"expiresIn": 0` | **清除**有效期限制 |
| `"password": ""` | **清除**密码 |
| `"slug": ""` | **清除**自定义短链（回落自动 slug） |

**下载次数限制已退役。** REST、MCP 和 Web 新建或修改分享均不支持设置下载次数。历史元数据中的上限和计数字段为迁移兼容保留，不代表当前访问限制：下载不会按次数拒绝或累计。请使用访问密码和有效期保护分享，不要依赖旧的 `maxDownloads` / `max_downloads` 参数。

> 这层语义由 `utils/share-options.js` 集中实现，REST 与 MCP 共用同一份逻辑。`runManageShare` 只把**实际出现在 args 里**的字段转发给端点——漏掉这层过滤，`update` 就会退化成 `create`，把用户没提的限制悄悄清掉。

**返回**：含 `links.share`（短链）、`links.download`（直链），以及扁平的 `shareSlug` / `shareExpiresAt` / `sharePasswordProtected` / `shareTitle` / `active`。

**`revoke` 的一个已知行为**：`/s/<slug>` 是**基于文件路径**的静态 302 路由，取消分享不会删除该路由本身；但数据层已不再认识这个 slug，访问 `/api/share-info` 会得到 `SHARE_NOT_FOUND`，分享页因此正确显示「分享不存在」。也就是说**权限已失效，只是短链地址本身还能解析到一次 302**。

### 3.13 命令行上传客户端（本地文件推荐）

上面 §3.8 的表格里，**本地文件**这条路上 MCP 工具会吃亏：内容得先编码成 base64 塞进 JSON，而 `/mcp` 请求体上限 1MiB，实际只能传约 750KB。当你要传的是本机上的文件时，用 CLI 更直接——**它连的是 v1 REST 端点，不是 MCP**，因此没有 1MiB 约束（文件至多 40 MiB，令牌/后端可更低）。

```bash
export KVAULT_ENDPOINT="https://your-kvault-domain"
export KVAULT_TOKEN="kvault_<id>_<secret>"

node scripts/kvault-upload.mjs upload ./cover.png
```

**零 npm 依赖**：只用 Node 22 内置的 `parseArgs` / `fetch` / `FormData` / `Blob` / `fs.globSync`，不需要 `npm install`。

| 选项 | 环境变量 | 说明 |
| :--- | :--- | :--- |
| `-e, --endpoint` | `KVAULT_ENDPOINT` | 站点地址（`KVAULT_BASE_URL` 亦可；自动补 `https://`、去掉尾部路径） |
| `-t, --token` | `KVAULT_TOKEN` / `KVAULT_API_TOKEN` | API Token，需 `upload` scope |
| `-s, --storage` | — | 存储后端 |
| `-f, --folder` | — | 目录前缀（服务端字段名是 `folderPath`） |
| `-p, --password` | — | 分享密码 |
| `--expires-in` | — | 分享有效期（秒） |
| `--slug` | — | 自定义分享 slug |
| `--dedupe` | — | 请求服务端按内容去重 |
| `--json` / `-q, --quiet` | — | 结构化输出 / 只输出直链（互斥） |

优先级：**命令行参数 > 环境变量**。

输入形态可以混用：

```bash
node scripts/kvault-upload.mjs upload ./a.png ./b.jpg     # 多文件（逐个独立成败）
node scripts/kvault-upload.mjs upload './shots/*.png'     # glob（支持 **）
node scripts/kvault-upload.mjs upload ./dist/             # 目录递归
cat report.pdf | node scripts/kvault-upload.mjs upload -  # 标准输入
```

退出码与输出：

| 退出码 | 含义 |
| :--- | :--- |
| `0` | 全部成功 |
| `1` | 有文件上传失败（批量模式下只要有一个失败就是 1） |
| `2` | 用法 / 配置错误（参数非法、缺 Token、路径不存在、单文件超过 40 MiB） |

- `--quiet` 只输出直链（每行一个），可直接用于 `LINK=$(...)`
- `--json` 每文件输出一个 JSON 对象，含 `directLink` / `links` / `file` / `sha256`
- **错误隔离**：批量模式下某个文件失败不影响其余；失败项的 `error.code` 原样保留在 `--json` 输出里

**边界**：

- 单文件至多 40 MiB（另受服务端令牌和后端约束）。更大的文件走网页端**分片上传**——那条链路需要 Cookie/Basic 会话，不接受 API Token，本 CLI 刻意不覆盖。
- 不做流式上传：Node 原生 `FormData`/`Blob` 要求内容全量驻留内存。手写 multipart 流式编码器会引入 boundary 生成 / 分块拼接 / 背压处理一整套复杂度，对「零依赖小工具」不值得；CLI 按直传文件上限进行本地预检。
- CLI 是**服务端到服务端**调用（无 `Origin` 头），因此不受 CORS 约束。

#### `share` 子命令（管理已有文件的分享）

上传时就能带分享参数（`--slug` / `--expires-in` / `--password`）。但如果文件**已经在存储里**，重传一遍只为挂个链接显然不合理——这时用 `share`：

```bash
FID='r2:r2_123_abc.png'

node scripts/kvault-upload.mjs share "$FID" --slug promo --expires-in 3600
node scripts/kvault-upload.mjs share "$FID" --action get       # 只看状态，不改动
node scripts/kvault-upload.mjs share "$FID" --action revoke    # 取消分享
LINK=$(node scripts/kvault-upload.mjs share "$FID" --action get -q)   # 取链接
```

**位置参数是一个文件 ID**（不是路径），因此不做 glob 展开、不做体积预检；一次只处理一个 ID（要批量请自己循环）。

| 选项 | 说明 |
| :--- | :--- |
| `-a, --action` | `create`（默认）/ `update` / `revoke` / `get` |
| `--slug` | 自定义短链标识（字母 / 数字 / 下划线 / 短横线） |
| `--title` / `--desc` | 分享页标题 / 描述 |
| `-p, --password` | 分享密码（传空串 = 清除） |
| `--expires-in` | 有效期秒数，`0` = 永久（传 `0` = 清除） |

**增量语义**：`update` 只改**显式传入**的字段，不传的保持原样；传 `0` 或空串表示**清除**该限制。这与 `kvault_manage_share` 的语义完全一致（同一份 `utils/share-options.js`）——CLI 里 `upload` 与 `share` 共用同一套分享选项，唯一的差别是 `upload` 把「空串」当作「未提供」，而 `share` 把它当作「清除」，因为后者的使用场景就是要能清掉旧限制。

**需要 `share` scope**（与 `upload` 不同）。退出码沿用 `0` / `1` / `2`：参数非法或 `revoke`/`get` 误带分享参数 → `2`，且**不会发出请求**。

### 3.9 错误分层（务必区分）

| 层 | 表现 | 何时出现 |
| :--- | :--- | :--- |
| 传输鉴权失败 | HTTP `401` / `403`，body 为 `{success:false,error:{code,message}}` | `tools/list` / `tools/call` 缺少 Token，或 Token 无效/过期/被禁用 |
| JSON-RPC 协议错误 | HTTP **`200`**，body 含 `error.code`（`-32700`/`-32600`/`-32601`/`-32602`/`-32603`） | JSON 非法、信封不合法、方法不存在、参数结构错误 |
| 工具业务失败 | HTTP **`200`**，`result.isError=true`，`content[0].text` 内是业务错误 JSON | 文件不存在、scope 不足（`TOKEN_SCOPE_DENIED`）、参数值非法 |

**关键**：协议层错误走 HTTP 200 + `error` 信封（JSON-RPC over HTTP 的约定），只有**传输层鉴权**才用 401/403。**判断工具是否成功要看 `result.isError`，不能只看 HTTP 状态码**。

两个容易混淆的「参数错误」，分属不同层：

| 情况 | 返回 | 层 |
| :--- | :--- | :--- |
| `tools/call` 缺 `params.name` | `error.code = -32602` | 协议层（JSON-RPC 结构不合法） |
| `kvault_upload_file` 缺 `contentBase64` | `result.isError = true`，文本内是 `VALIDATION_ERROR` | 业务层（协议合法，工具自己校验失败） |

所有错误 `message` 都经过脱敏，即使内部异常文本夹带了凭证也不会外泄。

### 3.10 批量请求

`POST /mcp` 接受 JSON-RPC 批量数组，逐条独立处理——单条失败不影响同批次其它请求：

```bash
curl -s -X POST "https://your-kvault-domain/mcp" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '[{"jsonrpc":"2.0","id":1,"method":"ping"},
       {"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}]'
```

若整批都是通知（无 `id`），返回 `202` 且无响应体（规范允许）。

### 3.11 已知限制

- **不提供 SSE**（`GET /mcp` 返回 405）：Serverless 环境不适合长连接。因此也无法推送 `tools/list_changed` 通知（`capabilities.tools.listChanged` 声明为 `false`）。
- **不支持取消**：`notifications/cancelled` 在无状态模式下一旦请求分发就无法中断。
- **请求体上限 1MiB**：主要约束 base64 上传（原文件实际约 750KB）。远程大文件请用 `kvault_import_url`，**本地文件**在直传上限内才可用 CLI，超限改用支持所需容量的网页分片（§3.13）。
- **`kvault_upload_file` 依赖上游 multipart 处理**：该工具会合成 `multipart/form-data` 请求转发给 `/api/v1/upload`，因此继承上游的一切行为与限制（含请求体上限与存储后端配置）。若上游 multipart 链路异常，本工具会一并失败——这与 `DELETE /file/<id>`、`GET /file/<id>` 等工具的失败表现一致。

### 3.12 测试与验证

MCP 端点有两层测试，职责互补：

| 脚本 | 类型 | 运行方式 |
| :--- | :--- | :--- |
| `scripts/test-mcp.mjs` | 纯函数单测（协议层 / 工具表 / 适配层契约），无需起服务 | `npm test` 已包含 |
| `scripts/test-kvault-upload.mjs` | CLI 纯函数单测（上传 + 分享：参数 / 路径展开 / 请求构造 / 错误翻译 / 退出码，注入 fetch 替身） | `npm test` 已包含 |
| `scripts/test-upload-dedup-write.mjs` | 内容去重写入回归（指纹必须落库，否则 `--dedupe` 永不命中） | `npm test` 已包含 |
| `scripts/test-mcp-e2e.py` | 真实 HTTP 端到端，需先手动启动 `wrangler pages dev` | 见脚本头部注释 |

端到端脚本覆盖：握手与版本协商、匿名 vs 带 Token 的能力差异、`tools/list` 的 scope 过滤、各工具成功与错误路径、错误分层、`401`/`405`/`413`/`204` 边界、批量请求、paste 读写闭环。

---

## 4. HTTP 端点 ↔ MCP Tool 概念映射

> 本节是**自己拼 REST 调用**时的参考。若使用上面的原生 MCP 端点，可跳过。

| 概念 Tool | 对应 HTTP | 说明 |
| :--- | :--- | :--- |
| `kvault_health` | GET /api/v1/capabilities | 存活/就绪探测（200 且 `data.apiVersion` 存在即健康） |
| `kvault_capabilities` | GET /api/v1/capabilities | 能力清单：可用存储后端、大小上限、图片类型 |
| `kvault_token_info` | GET /api/v1/me | 当前 Token 的 scopes / policies / 用量 |
| `kvault_upload_file` | POST /api/v1/upload | multipart 文件上传 |
| `kvault_import_url` | POST /api/v1/import | 远程 URL 导入（内置 SSRF 防护） |
| `kvault_list_files` | GET /api/v1/files | 游标分页列表 |
| `kvault_get_file` | GET /api/v1/file/:id/info；GET /api/v1/file/:id | 元信息 JSON / 字节流（支持 Range） |

### 4.1 kvault_health / kvault_capabilities

```bash
curl "https://your-kvault-domain/api/v1/capabilities"
```

```json
{"success":true,"data":{"apiVersion":"v1","upload":true,"importFromUrl":true,"maxUploadSize":41943040,"maxUploadFormBytes":42991616,"maxImportSize":104857600,"storages":["telegram","r2"],"imageTypes":["image/jpeg","image/png","image/webp","image/avif","image/gif","image/bmp","image/x-icon"]}}
```

`storages` 仅表示已配置，不证明提供商在线。`maxUploadSize` 是直传文件上限，`maxUploadFormBytes` 是整份 multipart 上限，`maxImportSize` 是远程图片上限（均为字节）。实际目标、令牌和账户限制可更低。

### 4.2 kvault_token_info

```bash
curl -H "Authorization: Bearer $KVAULT_API_TOKEN" "https://your-kvault-domain/api/v1/me"
```

返回 `data.token`：`id / name / scopes / expiresAt / enabled / policies / createdAt / lastUsedAt / usageCount`。适合 Agent 启动时自检凭据权限。

### 4.3 kvault_upload_file

| 参数 | 位置 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file` | form-data | 是 | 文件本体；最多 40 MiB。文件、字段与边界的总字节不超过 41 MiB；无 Content-Length 仍按实读字节检查 |
| `deduplicate` | form-data | 否 | 显式传 `true` 才按内容查重 |
| `storage` | form-data | 否 | telegram / r2 / s3 / discord / huggingface / webdav / github，缺省为 telegram |
| `folderPath` | form-data | 否 | 目录前缀 |
| `slug` | form-data | 否 | 自定义分享 slug（冲突返回 409 `SLUG_CONFLICT`） |
| `expires_in` | form-data | 否 | 分享链接有效秒数 |
| `password` | form-data | 否 | 分享密码 |

```bash
curl -X POST "https://your-kvault-domain/api/v1/upload" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Idempotency-Key: post-42-cover" \
  -F "file=@./cover.png" -F "storage=r2" -F "folderPath=blog/2026"
```

成功：`{"success":true,"file":{"id":"...","name":"cover.png",...},"links":{"download":"...","share":"...","delete":"..."}}`。启用内容去重且符合匹配条件（包括文件 ≤25 MiB）时，命中索引会附加 `"deduplicated": true` 并返回已有文件。

普通成功回执使用本次已登记的文件元数据，不以历史 KV 记录代替本次登记。Telegram 关闭元数据时，只有已配置的签名直链模式可发起新上传（`links.delete: null`，无新的管理索引）；非签名模式的新发送返回 409 `TELEGRAM_METADATA_REQUIRED`，需先修正配置。此前同任务的已确认回执与显式 D1 查重命中仍可直接返回。新的分享保护需登记元数据，关闭元数据时返回 409 `SHARE_METADATA_UNAVAILABLE`。

若目标可能已接收文件、但返回的成功响应缺少应有的文件标识或元数据登记回执，REST v1 返回 409 `UPLOAD_RESULT_UNKNOWN`（`error.retryable: false`）。请先核对原任务与目标存储，不要自动重传；提供了 `Idempotency-Key` 且结果成功记入账本时，按既有 24 小时窗口重放同一未确认结果。若账本写入不可确认，保留原处理租约而不主动释放；既有 15 分钟处理过期规则和 24 小时账本期限不是永久防重复保证。

提供 `Idempotency-Key` 时，D1 预占结果无法确认会在发起目标存储写入前返回 503 `D1_UNAVAILABLE`，请保留原键稍后重试。若已尝试目标写入或完成回执但未能确认账本，亦返回 503；请保留原键并先核对文件列表及目标，不换键或盲目重传。D1 故障不回落 KV 幂等账本。

提供请求键时必须确认整个已解析文件的 SHA-256。普通 ≤25 MiB 文件复用已有可信指纹，其他请求键上传使用原生流式摘要（不另分配大文件完整副本；会增加读取与哈希 CPU 时间）。摘要无法确认在新幂等租约和目标存储写入前返回 503 `IDEMPOTENCY_CONTENT_UNAVAILABLE`；确认在发起目标写入前取消本次请求返回 408 `UPLOAD_ABORTED`。不要盲目换键，按原任务核对；无请求键的上传与原 25 MiB 显式查重限制不变。

**升级注意**：此前仅文件元信息和选项的请求键账本无法普遍证明原文件字节。仅同 Token、Key 与旧请求哈希的、未过期且完整的成功去重回执中保存的 SHA-256 与本次完整摘要相同，才可只读重放。其他旧键（包括未知、进行中及没有内容证明的普通成功回执）返回 409 `IDEMPOTENCY_CONFLICT`；请保留旧键、核对原文件/任务，不因升级自动换键重传。不要将可变文件索引中的旧指纹当成原请求的证明。宜避免新旧版本同时处理上传，并在切换前排空在途请求；24 小时是已完成回执的重放窗口，而非永久的防重复保证。

默认不查重：相同指纹可以登记多个独立文件 ID，不合并存储对象；Telegram 若返回同一文件 ID 和扩展名，仍沿用其既有文件标识。显式查重只复用 90 天内未回收的候选，按最近上传时间、再按文件 ID 选取；有目录范围策略时只查目标目录；新的分享设置不复用已有文件。查重不预占物理对象，不保证不同请求同时查重时只发生一次写入。请求重放使用同一 `Idempotency-Key`，并遵循前述请求键约束，不等于按内容自动合并任务。

显式查重预检重新核对当前 D1+KV 权威标记、实际数据库身份及索引；若权威状态、索引迁移或查询结果不可用，在目标存储写入前返回 503 `DEDUP_INDEX_UNAVAILABLE`（`Retry-After`、`Cache-Control: no-store`），不会把故障当成未命中、回退到陈旧 KV 或多存一份。按原请求键重试；已记录的请求键成功回执仍优先重放。仅成功的 D1 查询明确未命中才允许继续写入；默认不查重行为不变。

### 4.4 kvault_import_url

| 参数 | 位置 | 必填 | 说明 |
| --- | --- | --- | --- |
| `url` | JSON | 是 | 远程地址 |
| `storage` | JSON | 否 | 同上传 |
| `folder` | JSON | 否 | 目录前缀 |
| `deduplicate` | JSON | 否 | 默认关闭；显式传 JSON 布尔值 `true` 启用内容查重 |

```bash
curl -X POST "https://your-kvault-domain/api/v1/import" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://cdn.example.com/cover.jpg","storage":"r2","folder":"agent"}'
```

返回 `data.file`（含 `sha256`）、`data.links.download / share`、`data.source.url`、`data.deduplicated`。导入全局上限仍是 100 MiB。GitHub Contents 实际写入最多 20 MiB：不查重的超限请求直接返回 413 `IMPORT_TOO_LARGE`；显式查重可在有效导入上限内查找已有文件，未命中仍不能写超大对象。未编码来源若实读长度与声明不一致，返回 502 `IMPORT_UPSTREAM_ERROR`，而非登记部分文件；编码后的传输长度不拿来和解码后的文件字节硬比。

源图读取及摘要完成后，显式查重重新核对当前 D1 权威；标记缺失、数据库变化或索引故障时同样返回 503 `DEDUP_INDEX_UNAVAILABLE`。此时可能已读取源图，但尚未写入目标存储，也不会读取旧 KV 查重回执。重试仍是内容查重，不提供请求键重放。

Telegram 关闭元数据时，普通新导入须启用可用的签名直链，否则返回 409 `TELEGRAM_METADATA_REQUIRED`。源站可能已读取（显式查重需先计算内容指纹），但不会新发送到 Telegram；显式查重命中的已有 D1 文件仍直接返回，不新创建目标对象。已选择其他存储的导入不受此 Telegram 配置影响。

SSRF 防护：仅允许 http/https；端口白名单 80 / 443 / 8080 / 8443；内网、环回、链路本地、CGNAT、云厂商 metadata 主机与字面 IP 一律拒绝（Docker 侧对每个 DNS 解析结果复检）；每一跳重定向都重新校验。

### 4.5 kvault_list_files

```bash
curl -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  "https://your-kvault-domain/api/v1/files?limit=50&storage=r2&search=cover"
```

可选 query：`limit`（默认 50，最大 200）、`cursor`、`storage`、`search`、`listType`、`folderPath`。返回 `files[]` 与 `pagination{cursor, listComplete, pageCount, total}`；下一页传 `cursor=<pagination.cursor>`。

### 4.6 kvault_get_file

```bash
# 元信息（JSON，含原始字段 raw）
curl -H "Authorization: Bearer $KVAULT_API_TOKEN" "https://your-kvault-domain/api/v1/file/<id>/info"

# 字节流（支持 Range，受分享密码保护约束）
curl -H "Authorization: Bearer $KVAULT_API_TOKEN" "https://your-kvault-domain/api/v1/file/<id>"
```

### 4.7 分享（`kvault_manage_share` 对应端点）

同一端点，靠方法与 body 里的 `action` 分流：

```bash
# 查询当前分享状态（scope: share）
curl -H "Authorization: Bearer $KVAULT_API_TOKEN" \
  "https://your-kvault-domain/api/v1/file/<id>/share"

# 创建 / 覆盖（scope: share）
curl -X PATCH "https://your-kvault-domain/api/v1/file/<id>/share" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"create","slug":"promo","expiresIn":3600,"password":"s3cret","title":"标题"}'

# 增量修改：只改传入字段（scope: share）
curl -X PATCH "https://your-kvault-domain/api/v1/file/<id>/share" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"update","expiresIn":7200}'
# 清除限制：空串 / 0
curl -X PATCH "https://your-kvault-domain/api/v1/file/<id>/share" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"update","password":"","expiresIn":0}'

# 取消分享（scope: share）
curl -X PATCH "https://your-kvault-domain/api/v1/file/<id>/share" \
  -H "Authorization: Bearer $KVAULT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"revoke"}'
```

`<id>` 可能自身含 `/`（如 `gh:blog/2026/a.png`），但端点尾部固定是 `/share`，服务端会剥掉这一段再解析 ID，因此无需额外转义斜杠（URL 编码整个 ID 即可）。

成功响应含 `links.share` / `links.download`，以及扁平字段 `active` / `shareSlug` / `sharePath` / `shareExpiresAt` / `sharePasswordProtected` / `shareTitle` / `shareDescription`。

常见错误码：

| 状态 | `error.code` | 含义 |
| :--- | :--- | :--- |
| 400 | `VALIDATION_ERROR` | `action` 非法或请求体不是合法 JSON |
| 400 | `VALIDATION_FAILED` | 字段值不合法（如 slug 含非法字符、数值为负） |
| 403 | `TOKEN_SCOPE_DENIED` | Token 缺 `share` scope |
| 404 | `FILE_NOT_FOUND` | 文件 ID 不存在 |
| 409 | `SLUG_CONFLICT` | 短链已被**别的**文件占用 |
| 409 | `SHARE_UNSUPPORTED_STORAGE` | 该存储后端不支持分享 |

## 5. 其他端点

- `POST /api/v1/paste`（scope: `paste`）：`{"content":"...","language":"text","expires_in":86400,"password":""}` → 201 + `paste{id, language, createdAt, expiresAt, hasPassword}` 与 `links.view / links.raw`。
- `GET /api/v1/pastes`：分页列表。
- `DELETE /api/v1/file/:id`（scope: `delete`）：删除文件。

## 6. 安全须知（Agent 开发者）

1. Token 明文只在创建/轮换时返回一次，服务端只存哈希；疑似泄露立即 rotate，旧密钥即刻失效。
2. 禁用的 Token 立即失效，且不能被任何遥测写入"复活"（用量统计与凭据分离存储，60 秒防抖）。
3. 上传默认拒绝 SVG；URL 导入仅 http(s) + 端口白名单。
4. 为 Agent 配最小权限：推荐 `upload` scope + `folderPrefix` 策略。**只在确有必要时才加 `share`**——它能改变已有对象的对外可见性（含给别的文件挂公开短链）。
5. 浏览器前端直连需配置 `API_CORS_ORIGINS` 白名单；纯服务端调用无需 CORS。
