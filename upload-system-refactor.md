# K-Vault-Next 上传系统重构

审计基线为 `87bf4a9`。本文记录本次工作分支上的实现、证据及尚未完成的工作。部署目标为 Cloudflare Pages + Pages Functions。此次改动沿用已有绑定、数据表与文件标识，未增加服务、运行时依赖或构建步骤。

## 1. 交付结论

| 领域 | 已完成 | 仍有边界 |
| --- | --- | --- |
| 浏览器 | 上传工作台与管理端复用文件协议选择；文件队列与 URL 队列使用同一个调度实现。请求和清理结束才释放名额 | 两个队列分别配置公平性和容量。浏览器跨标签页、移动网络和后台挂起仍待实机验证 |
| URL 转存 | 分离单请求源站读取、严格 Range 获取、目标写入。断点恢复核对源站版本和分片回执 | 单请求转存、分片转存和 v1 图片导入的限额与鉴权仍各自独立 |
| 存储适配 | 五种缓冲写入后端共享对象定位、版本回执、文件元数据映射和补偿删除；R2 与 Telegram 保留原生传输 | 第三方内部可以先写成再断线。缺少供应商回执时不能承诺自动恢复 |
| 分片控制 | 统一任务归属、计划长度和任务读取；本地与远程 R2 分片共用写入与确认。暂存最终写入增加提交记录 | D1 可以原子取得写入资格。仅有 KV 时，跨 isolate 同时请求仍可能重复写入 |
| 文件发布 | 工作台直传及 URL 转存首次登记就包含密码、过期时间等分享保护 | 物理存储和索引跨系统，仍有已写入对象但文件尚未发布的中间态 |
| 验证 | 本地 22 个定向测试脚本全部成功；静态检查通过；完成一次同条件模拟对照 | Node 22 全量 CI、Chromium、真实 Pages 和存储供应商验收待做 |

**合入判断。** 功能分支可以审阅。上线前先完成第 9 节中的分支集成、CI、运行时与恢复验证。单凭本地测试无法判断边缘运行时内存峰值或真实上传吞吐。

## 2. 源码审计与设计依据

| 基线发现 | 用户可见影响 | 本次处理 |
| --- | --- | --- |
| 工作台文件上传在页面再次选择直传或分片，管理端已经使用共享引擎；文件与 URL 存在两套队列推进逻辑 | 修改阈值、暂停或完成逻辑时容易只修一个入口。暂停后快速继续，旧请求的收尾可能影响新请求 | 文件传输收口到引擎。调度器持有活动任务集合，页面只负责选取和界面状态 |
| Range 恢复把服务端的已传序号直接并入确认集合 | 缺少 ETag 也会跳过某片，最后无法交出完整合并清单 | 分片序号、有效 ETag 及可用的大小信息决定是否跳过；缺回执就重新获取该片 |
| 工作台直传、URL 镜像、暂存合并和 v1 图片导入分别映射 S3、Discord、Hugging Face、WebDAV、GitHub 的写入结果 | 同后端在不同入口产生的文件定位或版本信息不一致。基线的 v1 Discord 调用还遗漏了文件名参数，参数位置与供应商函数不匹配 | 共用五种写入映射，保留入口响应外形；通过五组 v1 正常路由测试核对最终文件定位 |
| 本地 R2 和 Range R2 各自实现读取、定长写入及回执保存 | 生成相同种类的分片回执，却可能在落库失败时给出不同确认 | 共享 R2 part 服务；区分可重放的缓冲和一次性正文流 |
| 通用任务读取放在 Telegram permit 模块；部分路由从其他路由导入协议函数 | 修改 Telegram 专用流程会影响其他后端，协议与 HTTP 路由相互依赖 | 把任务读取、归属和精确分片长度下沉为独立模块 |
| 带分享保护的直传和 URL 转存先登记文件，解析成功响应，再回读并补写保护 | 同一文件被重复登记，首次可见记录可能缺少预期的保护 | 在首次文件登记时写入保护。签名 Telegram 公共 ID 与内部元数据键分别处理 |
| 暂存合并可能在重复提交时再次向第三方发送；R2 的通用异常收尾可能在状态读取失败时执行 abort | 可能出现重复消息、重复版本，或中断原本能恢复的 multipart 会话 | 暂存写入先取得提交资格、保存物理回执，再发布索引；R2 未知完成状态保留会话 |
| 仅预检 Content-Length 的地方仍可能在解析表单时读取超过预算的正文 | 无长度或声明失实时，单请求可能消耗过多 isolate 内存 | 浏览器与 v1 multipart 入口共用实际字节计数；暂存的原始分片按协商长度限读 |
| URL 来源 GET 与最终目标写入共用相似的重试习惯；Discord Bot 失败后可能转发 Webhook | 来源 GET 可以重读，第三方 POST 的丢回包却可能掩盖已创建的消息 | 分离源读取和目标写入的重试；Discord 只在明确拒绝的状态下尝试另一发送方式 |

## 3. 调用关系与模块归属

~~~mermaid
flowchart TD
    UI[上传工作台] --> SCH[文件与 URL 任务调度]
    SCH --> FILE[共享文件上传引擎]
    ADMIN[管理端内联上传] --> FILE
    FILE --> DIRECT[直传入口]
    FILE --> PARTS[分片控制路由]
    ADMIN --> GATE[管理端操作鉴权与路由]
    GATE --> DIRECT
    GATE --> PARTS
    SCH --> MIRROR[URL 探测及转存]
    MIRROR --> SOURCE[远程源站读取]
    SCH --> RANGE[URL Range 分片]
    RANGE --> PARTS
    REST[v1 upload] --> DIRECT
    IMPORT[v1 import 图片校验和去重] --> BUFFER[五种缓冲存储适配]
    DIRECT --> BUFFER
    MIRROR --> BUFFER
    PARTS --> BUFFER
    DIRECT --> NATIVE[R2 与 Telegram 专用路径]
    MIRROR --> NATIVE
    PARTS --> NATIVE
    PARTS --> S3[S3 原生 multipart]
    BUFFER --> RECORD[文件记录与分享保护]
    NATIVE --> RECORD
    S3 --> RECORD
~~~

| 模块 | 当前责任和调用方 |
| --- | --- |
| [upload-engine.js](assets/js/upload-engine.js) | 计划、切片、进度、回执、重试与传输协调；导出任务调度器和文件上传器。允许页面注入请求端点、凭据、持久化及完成回调 |
| [index.js](assets/js/index.js) | 工作台用户意图、队列优先级、历史、断点、显示、URL 任务编排与取消控制器。范围预检和选择结果仍由工作台管理 |
| [管理上传入口](functions/api/manage/upload/%5Boperation%5D.js) | 根据管理端身份、同源检查、操作白名单转发；能力查询直接依赖 [upload-capabilities.js](functions/utils/upload-capabilities.js) |
| [upload.js](functions/upload.js)、[v1/upload.js](functions/api/v1/upload.js) | 工作台访客与管理员策略、直传、平台特例；v1 在外层处理令牌策略、幂等键、去重和 API 响应，可向直传注入文件记录写入函数 |
| [upload-from-url.js](functions/api/upload-from-url.js)、[v1/import.js](functions/api/v1/import.js) | 前者接受工作台转存、探测以及 NDJSON 进度；后者处理图片签名识别、SVG 限制、令牌策略、内容哈希和去重 |
| [remote-upload-source.js](functions/utils/remote-upload-source.js)、[range-upload-source.js](functions/utils/range-upload-source.js) | 整体来源读取、重定向、限量缓冲、条件续读，以及指定 Range 的校验、读取和异常映射。访问目标受已有 [ssrf-guard.js](functions/utils/ssrf-guard.js) 约束 |
| [upload-task.js](functions/utils/upload-task.js)、[chunk-state.js](functions/utils/chunk-state.js) | 按任务命名空间读取权威契约；处理分片键、过期、回执和清理。依据保存的暂存后端恢复会话 |
| [分片路由](functions/api/chunked-upload/) | init 建立或恢复计划；prepare 取得 Telegram 发送许可；chunk 接收浏览器字节；url-chunk 自源站取片；complete 校验与发布；abort 检查归属并释放会话 |
| [r2-upload-part.js](functions/utils/r2-upload-part.js)、[s3-native-upload.js](functions/utils/s3-native-upload.js)、[telegram-transfer.js](functions/utils/telegram-transfer.js) | 分别承担 R2 part、S3 原生会话、Telegram 许可和发送回执的供应商语义 |
| [buffered-upload.js](functions/utils/buffered-upload.js)、[upload-record.js](functions/utils/upload-record.js) | 五种目标的物理写入和回滚定位；文件登记和分享摘要。普通直传、转存、暂存合并和图片导入按各自契约复用 |
| [upload-body.js](functions/utils/upload-body.js)、[idempotency.js](functions/utils/idempotency.js) | 限制 multipart 总体与原始分片的实际字节；复用已有幂等存储记录暂存上传的最终物理写入 |

**相邻入口。** CLI 的文件上传对接 REST v1，MCP 转发给相应 API，因此需保留认证方式、字段和错误形状。入站 WebDAV PUT 有挂载目录和覆盖语义，出站 WebDAV 是存储适配器。收集链接有独立的授权、提交配额及收件流程；隔空投送有配对、期限与投递状态；Telegram Webhook 是来自平台的入站消息。这些入口需要自己的权限边界，本次保留既有协议。见 [CLI](scripts/kvault-upload.mjs)、[MCP](functions/mcp/)、[WebDAV 服务](functions/utils/webdav-server.js)、[收件分片](functions/utils/collect-multipart.js)、[隔空投送](functions/api/airdrop/)、[Telegram Webhook](functions/api/telegram/webhook.js)。

## 4. 协议、数据流与状态

### 4.1 本地文件与浏览器队列

1. 工作台创建任务，固定文件、目标节点、目录和分享选项。队列选取满足用户意图、并发限制且尚未运行的任务。管理端通过自己的鉴权入口执行相同文件协议。
2. 上传器按现有会话和能力选择直传或分片。直传表单保持兼容，满足能力条件的 Telegram 请求继续使用原始流。成功响应要有可用文件链接。
3. 分片 init 的结果决定片宽、片数、后端和断点。客户端依据任务指纹和适用的分片哈希核验续传，收到云端确认后才登记该片。XHR 的已发送字节可用于显示，但进度 100% 留给最终完成回执。
4. 暂停、取消和继续都可能发生在等待 fetch、XHR 或供应商许可期间。旧尝试持有的名额持续到 finally 收尾，随后调度器才会启动下一尝试；已取消的请求不能借助断线重试自动恢复。

### 4.2 URL 转存

- **单请求。** 页面发送 URL、目标、目录和分享设置。服务端检查权限、访客额度、来源与重定向，按声明和实际字节执行限额。源站支持且提供可验证版本时，读取中断可对同一最终 URL、同一版本续读。R2 可逐片写入，Telegram 按配置使用单消息或虚拟清单，其余走有界缓冲。最终文件链接与中途进度使用不同消息。
- **多请求 Range。** probe 判定文件大小、范围支持、强 ETag 和目标能力；init 将来源版本绑定到任务。url-chunk 由服务端按计划拉取指定字节，检查 206、Content-Range、总长、版本及实际片长。本地 chunk 入口拒绝向这种会话注入正文。恢复时仅使用有效 part 回执；降级要清理或放弃旧计划，并遵守用户取消。
- **v1 图片导入。** 下载前检查令牌与 URL，逐跳校验；读完后嗅探图片、计算 SHA-256，再决定是否去重及写入。保持既有图片 API 上限。由于完整哈希先于存储选择，这条路径仍需完整有界缓冲，较大输入属于实机内存验收重点。

### 4.3 分片状态归属

| 数据 | 归属 | 恢复含义 |
| --- | --- | --- |
| 用户操作、XHR、AbortController、队列运行槽 | 当前页面 | 可以取消本次尝试。页面内状态不足以证明云端已保存 |
| 客户端断点、传输记录 | 浏览器本地 | 重选文件后用于定位候选会话；服务端仍检查 owner、计划与文件内容 |
| 普通任务 `upload:<id>`、S3 原生任务 `s3-native-upload:<id>`、Telegram 会话 | KV 或 Telegram D1 会话表 | 保持原命名空间和任务形状；分片读取、完成、取消均依据任务认证。已有任务没有新增字段时走兼容分支 |
| R2/S3/TG 分片回执；暂存字节 | D1、KV、供应商或历史 R2 暂存，取决于模式 | 回执描述已写分片；暂存字节只用于合并。旧 R2 客户端可提供兼容 ETag，带哈希或远程来源的 R2 分片要求保存回执成功 |
| 暂存目标写入资格与物理回执 | 新任务记录 `commitBackend`；D1 使用已有 `api_idempotency`，KV 使用分开的 pending/stored 键 | 对同一任务限定写入者，回执保存后可重试登记。D1 路径不会因普通租约过时而重新发送未知写入；KV 两键避开短时间连续写同一键 |
| 最终文件记录、分享字段、完成快照 | 项目原有 D1/KV 权威规则、R2 完成回执与旧协议完成快照 | 快照重放受归属、有效期及适用的摘要约束。目标存储回执、登记成功、向客户端返回是三个独立时间点 |

典型顺序为 **创建任务 → 确认分片 → 合并或取得物理定位 → 登记文件与保护 → 保存完成回执 → 清理临时状态**。原始会话的 90 分钟暂存 TTL、原生任务常用的 24 小时有效期、约 10 分钟的 KV 完成快照服务不同目的。排障要先识别所处阶段和具体存储。见 [分片状态](functions/utils/chunk-state.js)、[完成端点](functions/api/chunked-upload/complete.js)。

## 5. 存储边界、内存和并发预算

下表单位为 MiB/GiB，即二进制字节数。网页通常以 20 MiB 选择直传或分片，服务端单次直传文件的通用上限为 40 MiB，multipart 总正文另留 1 MiB 表单开销。访客、令牌和供应商允许值可更低。实际以能力响应和 init 下发的任务计划为准。

| 最终存储 | 主要路径与预算 | 必须保存的证据或特例 |
| --- | --- | --- |
| R2 | 网页原生 multipart 最高 10 GiB；标准片宽 50 MiB，全局最多 256 片。单请求 URL 转存上限 250 MiB，8 MiB 缓冲片、最多两个在途写入 | 对象键、partNumber、ETag、长度与适用的 SHA。Workers 本地/Range 原生片经 FixedLengthStream；单请求镜像有独立缓冲预算 |
| Telegram | 网页单消息 20 MiB；大文件 18 MiB 虚拟片，条件满足时最高 2 GiB。单请求 URL 虚拟分片上限 180 MiB | 消息与文件 ID、清单、签名链接、逐频道发送许可、429 冷却。保留低 KV 元数据模式及其对分享保护的限制 |
| S3 | 网页默认暂存和有界拼装，上限 40 MiB。显式开启原生选项且哈希、目录、目标及流能力均匹配时走原生 multipart | 对象键、版本 ID、ETag。普通直传及 URL 使用平坦对象键，已有暂存合并使用带目录语义的键 |
| Discord | 网页最高 25 MiB，实际还受服务器和频道限制 | 消息、频道、附件、Bot/Webhook 模式及相关定位。Bot 明确拒绝时可按既有配置回退；丢失发送回包时终止自动转发 |
| Hugging Face | 网页最高 35 MiB；由供应商适配器选择 regular/LFS | 仓库路径与实际提交结果；regular 路径编码会产生额外内存 |
| WebDAV | 网页通用拼装上限 40 MiB，目录与认证由适配器维护 | 规范化路径、可用的 ETag，用于定位和条件补偿 |
| GitHub | 网页通用上限 40 MiB；Contents 适配器另有 20 MiB 约束。Releases 使用资产写入协议 | Contents 保存路径、分支、SHA；Releases 保存 release 与 asset 定位。Base64 和 JSON 会放大 Contents 的峰值 |

KV 暂存的常规片宽为 20 MiB，原始分片端点另有 64 MiB 硬上限及 KV 路径的 24 MiB 防线。对已声明大小的缓冲路径按额度分配；对流式路径保持背压，取消失败的源或目标。原生 R2 的热路径保留客户端 SHA 回执、HTTPS、准确长度和供应商 ETag，服务端不会为每片再复制整片算一次摘要。请求可并发不表示可以把同样数量的大文件同时拼装。各模式限制见 [chunk-limits.js](functions/utils/chunk-limits.js)、[upload-capabilities.js](functions/utils/upload-capabilities.js)、[URL 转存](functions/api/upload-from-url.js)。

## 6. 异常处理、幂等与安全

| 故障或竞争 | 本次行为 | 运维或用户应观察的证据 |
| --- | --- | --- |
| 文件已发送，直传发生网络错误、5xx 或成功响应缺少链接 | 结果不明，页面停止盲目重发该文件 | 核对文件列表或目标端记录后再决定是否重传 |
| R2 已经写片但必要回执写入失败 | 带哈希或远程来源的分片返回可重试错误；同会话按原序号恢复 | 区分物理 part 与已记录 part，保留 uploadId |
| R2 complete 时无法读取可靠状态 | 返回可重试状态并保留任务；不在通用 catch 中放弃 multipart | 再次 complete 核对完成回执、对象、长度和任务相位 |
| 两个请求同时尝试把暂存片发送到 WebDAV 等后端 | D1 原子竞争，同一任务的另一请求看到正在处理或已有回执；KV 受最终一致性限制 | 记录两次请求返回值和供应商实际写入次数 |
| 目标已确认但文件登记失败 | 暂存流程保留目标回执，后续完成请求可重试登记。直接写入的补偿先检查对象是否已登记或已进回收站 | 调查目标定位、版本和权威索引，避免删除已经发布的对象 |
| 外部 POST 已生效但持久回执丢失 | 没有可验证定位时保留未知状态。请求超时不能视为第三方拒绝 | 检查供应商消息、对象版本或提交记录。不得单凭超时重发 |
| URL 当前返回的 ETag、有效 URL 或 Range 与任务不匹配 | 拒绝拼接不同源版本；可安全放弃旧计划时才允许重新开始 | 保留最终 URL 的受限诊断信息，避免记录带凭据的 URL |
| 非所有者、缺少归属或读取任务失败 | 所有者校验和状态读取先于读取上传正文或销毁会话。管理端仍有独立鉴权及同源检查 | 区分不存在、无权、暂时不可读；授权失败后供应商写入次数应为零 |

分享密码的盐和哈希与文件首次登记一起写入。保留站点原有的分享有效期、slug 唯一性处理、受保护下载检查和缓存隔离。部分部署使用 Telegram 签名直链，记录查找与回滚使用内部文件键。URL 提供的 Referer、重定向目标、Range、原始长度和内容类型均须在对应边界验证；日志及公开返回不得包含令牌、许可票据或存储凭据。

## 7. 兼容、部署与回退

- 路由、页面、Cloudflare 绑定和部署形态保持现有约定。无需执行新 SQL 迁移。D1 暂存提交记录复用已有幂等表和独立作用域；新增 KV 键带过期时间。
- `POST /upload` 和 `POST /api/v1/upload` 仍接受 multipart/form-data。`POST /api/chunked-upload/chunk?uploadId=…&chunkIndex=…` 的 v2 分片上传使用原始正文与准确长度。基线的旧传输文档有“FormData 分片仍兼容”的文字，与实际路由不一致。旧文件或旧任务可读，与支持任意旧客户端发送格式是不同的兼容承诺。
- 文件键前缀、既有外链、目录语义和 v1 结果格式保留。旧 R2 暂存、普通 KV 暂存、Telegram D1 会话、S3 原生任务分别按原权威位置读取。已有任务缺少新字段时按兼容分支处理。
- 前后端应由同次 Pages 发布提供，上传页已更新静态脚本引用版本。回滚应用版本前先让正在执行的暂存最终写入收尾；旧版本不能识别新提交记录，对结果未明的任务应先核对目标。回滚无需批量改写既有文件数据。
- 分支评审和生产发布各自独立。仓库规定以 dev 集成，先核对本分支与最新 dev 的差异，完成 CI 后再决定合并与部署。

## 8. 本地验证与性能证据

验证环境为 Node v24.22.3，使用仓库既有测试、内存 KV、模拟供应商及本地数据库替身。下表列出的 22 个脚本逐一执行成功，退出码均为 0。运行命令为 `node scripts/test-名称.mjs`，另执行 `npm run check` 与 `git diff --check`。不同脚本分别统计用例或断言，因此以脚本为总计单位。

| 范围 | 测试脚本（省略 test- 与 .mjs） | 检查内容 |
| --- | --- | --- |
| 页面与协议引擎 | upload-engine、upload-engine-console、upload-reconnect、upload-bootstrap、upload-metrics | 片确认、乱序、Range 降级、断网重连、取消、恢复、页面引导与指标 |
| 管理端 | admin-inline-upload-ui、admin-inline-upload-transport、admin-upload-routes | 管理权限、端点转发、凭据与同源要求、小屏交互逻辑和传输错误 |
| 分片与供应商 | chunk-upload-size、r2-upload-opt、s3-native-multipart、telegram-chunked、telegram-prehash-init、url-transfer-enhanced | 长度、快照、元数据失败、D1 回执、S3 原生状态、Telegram 许可/冷却、URL 来源变化 |
| 发布、权限与集成 | upload-p1、upload-dedup-write、idempotency、metadata-write-d1、d1-authority、public-protection、kvault-upload、mcp | 真实路由入口配合模拟后端，检查存储定位、分享保护、令牌行为、去重、文件索引、CLI 和 MCP |

**跟本次改动直接相关的断言**包括立即暂停再继续只有一次活动尝试、Range 只有序号时重取该片、源站绑定任务拒绝本地字节、R2 完成记录读取失败不销毁任务、仍可读到暂存活跃任务时重放完成结果、首次文件记录已经带密码、无长度超限正文被取消、五种存储的 v1 导入均能按返回 ID 找回文件记录，以及 Discord 结果不明时只发送一次。另通过 D1 并发场景阻塞第一次 WebDAV PUT：第二个 complete 收到 409，随后注入文件登记失败，恢复 complete 成功且整个过程只有一次 PUT。见 [上传回归](scripts/test-upload-p1.mjs)、[工作台回归](scripts/test-upload-engine-console.mjs)、[R2 回归](scripts/test-r2-upload-opt.mjs)。

**同条件对照。** 基线与分支各以同一 Node、同一进程内模拟 R2/KV、同一 128 KiB 带密码文件，走管理员 `POST /upload`；并发为 1，每版先预热 3 次，再采样 30 次。每次都检查返回成功并带分享保护。计数包含读取权威状态等 KV 调用，“文件记录写入”仅统计 `r2:` 文件键。

| 30 次请求合计 | 基线 | 本分支 |
| --- | ---: | ---: |
| 模拟 R2 对象写入 | 30 | 30 |
| KV 文件记录写入 | 60 | 30 |
| KV 读取 | 60 | 30 |
| 本地耗时中位数 / P95 | 1.09 / 1.93 ms | 1.04 / 1.77 ms |

此对照验证了密码直传每个文件少一次记录写入及一次 KV 读取。耗时为本地单轮模拟观察值，对真实的上传吞吐、内存峰值、弱网延迟或 Cloudflare 免费额度消耗没有定量预测能力。按 AGENTS.md，本地选择受影响脚本；Node 22 全量和 Chromium 留给 PR CI。

## 9. 没做完的工作与验收标准

| 优先级 | 待完成项 | 实施或验收方法 |
| --- | --- | --- |
| 合入前 | 与当前 dev 集成，执行 Node 22 全量 CI 和 Chromium | 在评审分支处理基线之后的变动；认证、管理端、公开分享和上传用例全部通过，记录跳过项。前端 CI 覆盖暂停→继续、刷新重选、双标签页和移动视口 |
| 上线前 | 真实 Pages 和供应商验证 | 使用专用测试绑定、测试频道及测试目录。七种目标各做上传、下载比对和删除；S3 分别验暂存与 native，GitHub 区分 Contents/Releases。保存匿名化后的响应码、回执和清理结果 |
| 上线前 | 容量与真实性能 | 同一客户端、文件、后端、并发与网络条件做前后对照。覆盖直传阈值两侧、40 MiB 拼装、50 MiB R2 片、18 MiB TG 片、无长度和被取消请求。记录 MB/s、P50/P95、峰值内存、1102、请求数和供应商 429 |
| 可靠性 | KV-only 并发提交与未知供应商写入 | 两个隔离实例同时 complete，注入“供应商成功、回包丢失”和“回执落库失败”。记录可重放、需人工核对、孤立对象三种结果。若必须跨实例严格排重，应明确要求带原子写能力的状态库 |
| 恢复 | 暂存提交记录的生命周期与人工对账 | 对长时间 pending、已保存物理回执但元数据始终失败、绑定切换和保留期之后的重访分别验收。确定哪些对象可按版本补偿、哪些需保留给管理员；避免对未知的外部 POST 自动重发 |
| 内存 | v1 图片导入历史 100 MiB 上限与编码型后端 | 已知长度尽量一次分配，未知长度按预算增长；哈希、Base64、JSON、供应商缓冲可能重叠。实测接近边界时的峰值，再决定流式摘要或临时对象方案；若调整上限需明确 API 兼容策略 |
| 文档 | 将本报告中的契约同步到原参考文档与 OpenAPI | 更正旧 FormData 分片说明，补充表单总量 413、暂存提交未知结果及恢复步骤；逐条对照实际端点，保持对接示例可运行 |
| 后续维护 | 完成端点剩余编排、能力描述与协议历史用例 | complete 仍协调多种模式，单请求 URL 与 Range 仍有不同的超时边界。先补真实失败用例，再按提交阶段抽取；核对不同存储模式所宣告的限额与实际供应商限制 |
| 运维 | 明确回退时如何处理在途任务 | 在测试部署演练旧前端/新后端、新前端/旧后端、跨版本恢复及旧版接手新提交记录。验收旧文件、分享链接、既有凭据和目录均可继续使用 |

本次可以交付的是工作分支中的代码、测试与上述审计结果。生产发布、真实供应商验收以及 KV-only 的严格跨实例排重仍为待办。

## 10. 后续验收记录

本节记录从功能分支 `35a8062` 继续完成的工作；第 1 至 9 节为该提交的历史快照。集成时保留了 `dev` 已有的会话初始化、暂停断点及会话清理，并在新的共享队列中验证这些行为。

- **恢复与防重复。** 暂存写入账本与普通 API 幂等键分开管理语义，仍复用已有 D1 表。已有可靠写入回执时，文件登记可在暂存分片不可读后重试。缺少回执时保留人工核对状态，批量操作不重新发送可能已经提交的文件。本项目不把 KV-only 当作跨实例原子锁。
- **浏览器与容量。** [Chromium 回归](scripts/test-upload-browser.mjs)使用真实页面和路由处理器，验证立即暂停续传、移动视口刷新重选及两个标签页接续同一文件。URL 上限来自同一套后端能力规则，超时或失去最终确认时不会由批量操作重发。近 100 MiB 的 v1 导入在本地 workerd 用 R2 替身验证已知和未知长度，均通过 SHA-256 下载比对；该接口的全局上限保持不变，节点可更低。
- **实际运行时。** [本地编译的 Pages Functions](scripts/verify/upload-pages-local.mjs) 在 workerd 验收揭示了供应商删除维护路径上的重定向选项不兼容。兼容实现仍然不跟随重定向；依供应商已经记录的版本或定位确认删除。
- **实验数据。** [图片导入内存实验](scripts/verify/import-memory-local.mjs)中，单次隔离 Node 进程的峰值 RSS：99.5 MiB 已知长度 R2 样本约 246 → 150 MiB，未知长度约 246 → 148 MiB；19.75 MiB GitHub Contents 样本约 250 → 83 MiB，34.75 MiB Hugging Face regular 样本约 464 → 123 MiB。RSS 不是托管 Pages isolate 内存。传输对照包含 20 MiB 阈值两侧、50 MiB R2 大片、40 MiB WebDAV 拼装、18 MiB Telegram 片、无长度及主动取消；写入、校验和清理成功，但在每轮 8 样本的交叉对照中，20 MiB 以下 R2 直传的本地中位耗时约由 285–293 ms 增至 431–443 ms。不能据此宣称提速或推断真实网络表现。
- **版本兼容。** 本地工作环境持久化同一组测试 KV / D1 / R2 绑定，在旧版和新版之间双向切换：已确认的首片不重送，原登录、目录和短链保留，最终下载 SHA-256 匹配。此结果不涵盖托管环境或历史版本接手结果未知的外部写入，该类回退必须先隔离。
- **外部验收。** 本地 Chromium、Node 或模拟的 Pages 环境均不等于真实 Pages 与供应商验证。生产发布前仍需连接独立测试 Pages 环境和专用供应商目标，按[上传验收及回退手册](docs/guides/upload-acceptance.md)执行并保留经过脱敏的证据。不要把生产站、生产凭据或用户文件作为测试替代。
