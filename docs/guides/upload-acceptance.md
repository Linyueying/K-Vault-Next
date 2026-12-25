# 上传验收、对账与版本回退

这是一份**测试部署操作手册，不是实测结果**。代码和本地替身通过，不表示 Cloudflare Pages、弱网、真实供应商或生产发布已经通过。未具备隔离环境和授权的行标为「未执行」，不可填 0 或「通过」。

## 1. 准备与退出条件

- 由测试环境负责人确认两套可切换的测试构建（基准 / 候选），使用专用 Pages 项目或 Preview、KV、D1、桶、测试频道、测试仓库与目录；旧、新版本能在同一测试站点域名和同一组**测试**绑定上演练。不要用生产绑定、生产频道、公开分享或真实用户文件。预览需启用站点认证，不以开放预览代替登录。测试凭据只放在本地权限受限的凭据文件或预览密钥中。
- 记录两个提交 SHA、客户端/版本、访问地区、后端模式及配置（仅名称、无值）。给本轮一个唯一的 `runId`，每份测试文件使用新名字、确定的内容和已知 SHA-256；只清理本轮创建且定位明确的对象。记录测试配额、字节预算和取消条件。首次出现 1102、配额不足、持续 429、目标不明或清理失败即停止该行，不扩大并发。
- 每个用例分开记录：授权、上传状态和物理回执、文件登记、经站点下载的字节数/摘要、清理结果。进度 100%、单独一个 200、只在文件列表里看到名字，都不是端到端成功。未确认清理的标成「待清理」，不要仅删除本地记录掩盖残留。

## 2. 对照入口与一次最小往返

| 入口 | 凭据和载荷 | 最终确认 |
| --- | --- | --- |
| `POST /upload` | 站点会话 / Basic 或获准访客；通常为 multipart `file`、`storageMode` | 响应数组中发布项的 `src`；若带保护，首次登记即应受保护 |
| `POST /api/v1/upload`、`POST /api/v1/import` | Bearer `upload`；前者 multipart `file`、`storage`，后者 JSON `url`、`storage` 且仅导入图片 | 直传读顶层 `file/links`，图片导入读 `data.file/data.links`。仅直传支持请求幂等键 |
| `POST /api/upload-from-url` | 站点用户或获准访客；JSON `url`、`storageMode`。同路由 `action: "probe"` 只探测 | 请求 NDJSON 时须见 `type: "result"`，再核对事件内的状态、数据和发布链接；心跳不是结果 |
| `POST /api/chunked-upload/{init,prepare,url-chunk,complete,abort}` | 可识别的站点用户；JSON；本地 `chunk` 则为**查询坐标 + 原始字节 + 准确长度**。Telegram 的 prepare 是许可，URL 分片须使用原来源的强 ETag | 成功的 complete 提供 `src`；init 的 HTTP 200 可能只是创建计划 |
| `/api/manage/upload/{operation}` | 管理端认证；GET 仅 `options`；POST 要求与请求同源的 `Origin`，仅允许 `direct/init/prepare/chunk/complete/abort` | 和被转发的对应操作相同。它不是 v1 Bearer 或访客入口 |

下面是一个**单片暂存写到专用 WebDAV 目录**的 Bash 示例，不是对七种后端的替代。需要 `curl`、`jq`、`cmp` 和已绑定测试 WebDAV 的测试站点。令 `KVAULT_TEST_ORIGIN` 等于经确认的无尾斜杠 HTTPS 测试源，`KVAULT_TEST_NETRC` 为权限 0600 且只含该测试主机站点 Basic 凭据的 netrc 文件。不要把站点凭据发往返回的第三方地址。脚本没有重试失败写入的行为；任一步失败，请先按下文对账。

```bash
set -euo pipefail
umask 077
: "${KVAULT_TEST_ORIGIN:?请先确认隔离测试站点}" "${KVAULT_TEST_NETRC:?仅用测试凭据文件}"
base=${KVAULT_TEST_ORIGIN%/}
[[ "$base" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || exit 2
t=$(mktemp -d)
# 正常退出才移除本地临时数据；失败保留记录以便核对，不公开其内容。
cleanup() {
  if (( $? == 0 )); then
    rm -f -- "$t/in" "$t/out" "$t/plan" "$t/part" "$t/result"; rmdir -- "$t"
  else
    printf '未确认成功；私有对账文件保留在 %s。请勿重新发送。\n' "$t" >&2
  fi
}
trap cleanup EXIT
run="kv-$(date -u +%Y%m%dT%H%M%SZ)-${RANDOM}"
printf '测试文件：%s.bin\n' "$run"
printf '%s\n' "$run:local-chunk" > "$t/in"
n=$(wc -c < "$t/in")
api() { curl --silent --show-error --fail --proto '=https' --netrc-file "$KVAULT_TEST_NETRC" "$@"; }
json=(-H 'Content-Type: application/json' -H "Origin: $base")
plan=$(jq -nc --arg name "$run.bin" --argjson n "$n" --arg folder "qa/$run" \
  '{uploadProtocol:2,storageMode:"webdav",fileName:$name,fileSize:$n,totalChunks:1,folderPath:$folder}')
api "${json[@]}" --data "$plan" "$base/api/chunked-upload/init" > "$t/plan"
id=$(jq -er 'select(.success and .totalChunks == 1) | .uploadId | select(test("^[0-9a-fA-F]{16,64}$"))' "$t/plan")
api -H 'Content-Type: application/octet-stream' -H "Origin: $base" --data-binary @"$t/in" \
  "$base/api/chunked-upload/chunk?uploadId=$id&chunkIndex=0" > "$t/part"
jq -e --argjson n "$n" '.success and .chunkIndex == 0 and .size == $n' "$t/part" >/dev/null
api "${json[@]}" --data "$(jq -nc --arg id "$id" '{uploadId:$id}')" \
  "$base/api/chunked-upload/complete" > "$t/result"
src=$(jq -er 'select(.success) | .src | select(startswith("/file/"))' "$t/result")
api "$base$src" -o "$t/out"
cmp "$t/in" "$t/out"
printf '文件比对通过。请按本轮测试名 %s.bin 完成清理并核对供应商。\n' "$run"
```

示例故意不调用批量删除。由管理员按本轮唯一测试名定位文件；先将它移入回收站，再仅对该项执行永久清理并核对目标对象。若使用具有 `delete` 权限的**测试 v1 Token** 对已核对的文件 ID 调用 `DELETE /api/v1/file/{id}`，HTTP 202 / `deletion:"trashed"` 不是物理清理成功；HTTP 200 的 `payloadOutcome:"shared"` 表示共享对象有意保留，不能当成可手动删除的孤儿。见[删除与回收站说明](storage-backends.md)。

## 3. 真实供应商矩阵

小文件应用端探针与本地替身见[存储后端集成验证](provider-integration.md)。探针通过不代表真实供应商的物理写入及清理已确认。

每行至少做一次「上传 → 从发布链接下载并比对摘要 → 删除 → 核对目标」；不要用一个供应商的回执替另一个打勾。用途是验收真实 API 而非对供应商压测。对外报告只给回执类型、是否匹配及匿名测试编号；保留真实定位的审计副本只给该测试项目的管理员。

| 专用目标 | 应走的路径、要核对的物理证据 |
| --- | --- |
| R2 测试桶 | 小文件直传；大文件按 init 的片宽、ETag 与有序 partNumber 合并。上传中止时检查 multipart，已发布时检查对象字节/版本与桶内清理 |
| Telegram 测试频道 | 单消息与受支持的 18 MiB 虚拟片；核对消息/文件回执、清单顺序、完整下载摘要、所有测试消息的清理。不外发 Bot 令牌、许可或带签名链接 |
| S3 暂存 | 关闭 native，核对暂存合并后的对象键（含目录语义）、长度与提供的版本号，清理仅限该测试版本 |
| S3 native | 显式启用且满足前置条件；不能仅看 `storageMode: s3`。确认 init 给出的 `chunkBackend: s3-native`、UploadPart/ListParts/Complete、对象及版本；另建任务取消后检查原生会话清理。见[原生 S3 指南](../reference/s3-native-multipart.md) |
| Discord 测试频道 | 按已配置的 Bot 或 Webhook 发一份允许大小的文件；核对频道、消息和附件。结果不明不得自动切到另一发送方式。删除后检查原消息 |
| Hugging Face 测试仓库 | 在专用路径核对实际提交与文件；启用 LFS 的测试仓库另验其路径。删除核对当前分支，历史 Git 提交中的字节不等于现行文件仍公开 |
| WebDAV 测试目录 | 查看准确路径及可用的强 ETag；从站点读回同字节，再核对该路径。不同 ETag 时不可删除后续版本 |
| GitHub Contents | 独立测试仓库/分支，用不超过 20 MiB 的文件；核对路径、分支与内容 SHA，删除后验证当前分支路径不存在，不重写 Git 历史 |
| GitHub Releases | 专用测试 release，核对 release 与 asset 的匹配关系、下载文件及清理；不把 Contents 成功记作 Releases 成功 |

容量与性能另记。对照两套构建时固定客户端、后端、文件、并发、网络和保护设置；每条记录预热/采样次数与失败、超时、取消数。至少覆盖：20 MiB 直传阈值两侧、可拼装后端的 40 MiB、R2 50 MiB 片加尾片、Telegram 18 MiB 片加尾片、无 `Content-Length` 来源、客户端取消，以及 v1/import 接近该目标许可边界的图片（已知/未知长度）。记录传输 MB/s（写明单位）、从请求到完成的 P50/P95、网络/存储请求数、峰值内存、1102 和供应商 429；保留样本数和测量来源。如果 Pages 不提供该样本峰值，填「不可观测」，不要用 Node RSS 或能否上传倒推。用少量分批试验，不为追求统计值耗尽测试配额。

历史本地演练（接管门禁引入前的构建）：安装好仓库现有开发依赖后，在对应仓库根目录执行 `node scripts/verify/upload-pages-local.mjs --samples 5`（[脚本](../../scripts/verify/upload-pages-local.mjs)）。当前脚本新建隔离 D1/KV 但不完成接管；须先补齐本地接管流程再用它验收本版本，不能将旧版结果当作本版本通过。脚本只运行本地编译的 Pages Functions、Miniflare 和测试目标，不能填入真实供应商矩阵，也不能测得托管 Pages 的内存峰值。

在上述历史演练适用的基线与候选工作树中，要只比较该传输路径，可将同一份脚本分别指向两者：`node scripts/verify/upload-pages-local.mjs --root <工作树> --wrangler <同一份本地 wrangler.js> --scenario r2-negotiated-below-20MiB,webdav-fixture-40MiB-assembly --samples 8`。每场景先预热一次，再统计从准备请求到获得文件链接的 P50、P95 和中位吞吐；另列 R2 请求正文的准备时间。登录探测仅决定模拟客户端用 form 还是 raw，不计入请求耗时。脚本另行下载比对 SHA-256 并清理；它不运行真实浏览器，也不衡量公网提速。

## 4. 回执、对账与故障验收

| 状态/注入点 | 判据与处理 |
| --- | --- |
| D1 同时收到两个 complete | 同一任务只允许一个物理发送；另一请求可报告结果未知或重放已发布结果。记录供应商**实际**写入数，而不是只数 HTTP 200 |
| 历史 KV-only 两个独立实例同时 complete（仅旧版本/离线兼容验证） | 两份实例状态、同一任务、共享最终一致的 KV；记录拒绝、单写或重复写的实际结果。KV 没有原子条件写，严格跨实例排重需要 D1；同一进程、串行两次不能验收此项。本版本普通业务必须通过 D1 接管核对，不部署 KV-only 实例进行此项测试 |
| 目标已接收但响应丢失；或收到响应后持久化回执失败 | 暂存 complete 返回 409 `UPLOAD_RESULT_UNKNOWN`，不要重新 init、切换后端、清 pending 或把 15 分钟超时当作未写。按原绑定、目录、版本/消息和上传时间对照目标与权威文件记录（包括回收站）。没有可信定位即保留给管理员 |
| 已有持久化物理回执、文件登记一直失败 | 原任务仍在且物理回执可验证时，即使暂存片已丢失，也只需修复原元数据绑定或索引，以原用户和原校验清单重试同一 complete，不再写一次目标；确认最终文件记录只有一条、保护字段首写有效。不要因登记报错就直接删除物理对象 |
| 长时间 pending、绑定切换或保留期后回访 | 账本与新暂存成功快照保留约 24 小时，不等于普通暂存片的 90 分钟 TTL。503 `STAGED_COMMIT_UNAVAILABLE` 仅可携同一 ID 重试。原任务消失、仍有本人未发布的写入证据时返回 409，而非重发。记录原 `commitBackend`、原测试节点、任务创建时间；不要更换绑定后用同名文件猜测目标，也不要把 404 或账本到期当作“供应商未写”。恢复原绑定进行核对；过期后单靠已清除的应用状态不能证明成功或失败 |

回执可用于**定位**，不一定足以授权删除。对账时先查权威文件和回收站以及其他引用；仅对已证明确属本次、无引用、且能指向特定版本/消息/资产的测试对象做条件清理（如 WebDAV 强 ETag、S3 version ID、GitHub 路径分支和 SHA）。若版本不匹配、只有名称、提供商未给条件凭证或无法确认所有引用，保留对象与证据，不自动补偿或重送。分开标记「已重放同一回执」「待人工核对」「发现孤立对象／已核准清理」。

## 5. 混合版本与回退演练

在专用站点保留基准与候选构建、同一套测试绑定、同一 origin；用两个独立浏览器配置保留旧/新资源。记录脚本与后端部署版本，不靠“刷新过页面了”判断。以下四行分别执行，禁止把旧处理器指向真实在途任务。

| 组合 | 操作与验收 |
| --- | --- |
| 旧前端 → 新后端 | 旧构建开始并暂停 v2 上传；仅切后端，继续或刷新重选原文件，检查相同会话、确认片和下载摘要。若更老客户端把坐标塞进 FormData，应明确拒绝；操作者刷新至匹配的构建，不能把拒绝记作上传成功 |
| 新前端 → 旧后端 | 检查直传、旧版本支持的 v2 路径，以及不受支持的能力；须成功或可解释地拒绝。曾发出但结果未知时不得静默重建、改存储或把未受保护的文件当作成功 |
| 跨版本恢复 | 对原生与暂存各保留一项至少有一个已确认片的任务，切版本后同一用户、同一文件重选，记录 uploadId 是否复用、供应商调用、最终摘要。无法理解的会话退回原构建处理，不盲重传 |
| 旧后端接手新提交记录 | 对测试任务分别制造 pending、物理回执已存但未登记。旧版不认识新账本。先用测试目标的独立副本与可计数的供应商替身记录旧版是否重复发送（不对实际未知对象重放）；再按正式回退顺序，在新版清点/完成或标记隔离，切回旧版并核对两项的供应商写入计数没有增加。不是强迫旧版恢复新格式 |

每种组合还要抽查同一批回退前创建的测试文件、目录、分享短链（密码错误/正确、过期）、既有站点凭据与低权限 v1 Token。确认保护失败时不能得到私有字节，下载文件 SHA、目录归属、短链目标未变。停止新任务和自动重试 → 清点在途任务/孤立对象 → 排空能确认的写入 → 隔离所有未知写入 → 前后端一起回退 → 再复核上面这些读取与权限。不要批量改写文件、删除临时记录或切换 D1/KV 权威来“完成”回退。无法隔离在途任务时停止回退。

## 6. 证据摘要模板

| 时间（UTC）/构建 | 环境与场景 | 路由/状态码与应用错误码 | 文件大小/摘要匹配 | 物理写次数/回执类型 | 清理/残留 | 性能与来源 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 待填写 | 例如：测试站点 A / WebDAV 登记重试 | 待测 | 待测 | 待测 | 待测 | 待测 | 未执行 |

不贴 Cookie、令牌、许可票据、私有源 URL、签名下载地址、实际频道/仓库/对象键或原始报文；用本轮匿名代号关联基准、候选与清理记录。正式部署、真实供应商验收、GitHub CI 和本地模拟分别下结论。
