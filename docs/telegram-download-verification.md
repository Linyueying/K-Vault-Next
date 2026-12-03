# 纯 Telegram 下载部署与验证

## 请求上限

Cloudflare Workers Free 每次调用允许 50 个外部子请求。Cache API 与外部 fetch 共享这项额度。D1、KV 等内部服务另有额度。Pages Functions 使用 Workers 配额。[Workers 限额](https://developers.cloudflare.com/workers/platform/limits/#subrequests) · [Pages Functions 配额](https://developers.cloudflare.com/pages/functions/pricing/)

以一个 2 GiB 文件为例，按 18 MiB 分片会产生 114 片。冷路径通常每片调用一次 `getFile` 加一次文件 GET，旧的单次下载约有 228 次 Telegram 请求，重试还会增加调用数。

本次修改对每次回源请求最多规划 4 片。多片流跳过路径的 Cache API 和 KV，并把每片的 `getFile`、文件 GET 和所有重试合计限制在 6 次，最多 24 次 Telegram 外部请求。公共文件的通用字节缓存另有少量 Cache API 操作。单片最多 8 次 Telegram 外部请求，另有路径缓存操作。Telegram fetch 不跟随重定向，使用自定义 Bot API 地址时应配置直达端点。HEAD 只读取清单和鉴权所需的元数据，Telegram 请求数为零。

超过 4 片的单文件直链在浏览器导航时显示下载页。点击开始后按分片下载。脚本和下载工具的完整 GET 在接触 Telegram 前返回 `422` 和 `X-KVault-Download-Error: range-required`。有效的开放式或过宽 Range 在第四片末尾截断，并返回实际区间的 `206`、`Content-Range` 和 `Content-Length`。客户端以实际区间末尾加一作为续拉起点。文件版本变化且整份重取会超限时返回 `412`，页面重新探测版本。

## 发布

1. 在本地运行以下命令。首次提交前用 `git diff` 检查工作区。

   ```sh
   npm run test:telegram-download
   node scripts/test-telegram-chunked.mjs
   git diff --check
   git add -A -- .
   git commit -m "Bound Telegram download requests and recover segmented transfers"
   git push origin dev
   ```

2. 在 Cloudflare Pages 的 Git 集成里确认 `dev` 已启用预览部署。等对应提交显示部署成功后，检查预览环境沿用 Telegram 和元数据绑定，并在预览 URL 上测试。先确认 Pages 项目的生产分支，再把通过验证的提交合入生产分支。生产分支本身是 `dev` 时，使用独立分支做预览再合回 `dev`。项目提供的 GitHub Actions 工作流只显示部署说明，自动发布由 Pages 的 Git 集成完成。

## 用真实文件验证

1. 使用一个超过 256 MiB 的真实 Telegram 分片文件和一个接近 2 GiB 的文件。保留原文件 SHA-256。最好使用刚上传、尚未下载的测试文件测冷路径，再重复下载测热路径。
2. 对测试文件的 /file URL 发送 HEAD，确认 `X-KVault-Storage: telegram-chunked`、`X-KVault-Max-Chunk-Span: 4`、总 `Content-Length` 和 ETag。用 `Range: bytes=0-1048575` 取首段，应返回 `206`、`Content-Range: bytes 0-1048575/<总大小>` 和恰好 1 MiB。对超过四片的文件验证 `Range: bytes=0-` 返回有界 `206` 并能按响应区间继续请求，再用 `curl` 发不带 Range 的 GET 确认收到 `422`。用浏览器地址栏打开同一链接，确认显示文件信息和下载按钮，点击后才请求文件区间。
3. 在桌面和至少一台手机上，从首页、单文件分享页和直链下载页下载同一文件。也用原有的分享链接验证可重复下载。用浏览器网络面板确认请求为闭合 Range，每片返回 `206`。手机没有保存选择器时，确认浏览器能授权该站点使用私有存储且空间足够。临时断网后恢复，验证页面按原边界重试失败分片并下载完整。最终用 `sha256sum 文件名` 或 `shasum -a 256 文件名` 比对结果。
4. 在 Pages 对应部署的实时日志里筛选 `Telegram chunked download failed`。用响应头 `X-KVault-Download-Id` 或 Cloudflare Ray ID 关联故障。若用 Wrangler 导出，仅保留该应用日志对象，避免共享带有请求 URL 的完整平台事件。

   ```sh
   npx wrangler pages deployment tail YOUR_DEPLOYMENT_ID --project-name YOUR_PAGES_PROJECT --format json |
     jq -c '.logs[]? | select(.message[0] == "Telegram chunked download failed") | .message[1]'
   ```

   `phase=range_span` 及 `originRequests=0` 说明过宽请求被拦截。首片收到上游 `429` 时应保留 `Retry-After`，收到确定的 `404` 应呈现 `404`。后续片失败会出现在 `stage=after_headers`，保留实际 `upstreamStatus` 和 `sentBytes`，客户端按 Range 重试。发布后用相同文件、入口和网络条件对照实际完成数、5xx 和流中断。额度问题的验收信号是大文件正常完成，同批完整单片 Range 没有平台级 `outcome: "exceededCpu"`、子请求超限异常或应用日志中的 `subrequestLimit: true`。在 Pages 实时日志中查看平台级结果，Worker 被终止时可能来不及写入应用错误日志。

## 纯 Telegram 的边界

- 文件上传上限为 2 GiB。每个请求的上限是实际 4 个分片，按默认分片约 72 MiB，实际边界以清单为准。外部下载器需要能控制每次发出的 Range 长度，大文件的任意开尾 Range 可能超过上限。
- 当前页面的 Blob 内存预算为 256 MiB。更大的文件需要浏览器支持选文件写盘，或在 HTTPS 下支持本地下载 Worker、且有空间使用站点私有文件系统（OPFS）。OPFS 会用本机存储暂存一份文件。浏览器读完附件流，或下载失败、取消时，页面和本地下载 Worker 会清理暂存。首页、分享页和直链下载页初始化时会清理超过 24 小时的遗留文件。设备或内置浏览器缺少这些能力时，使用支持固定 Range 的下载器，或换可写盘的浏览器。
- Telegram 全面限流、文件永久缺片或平台自身故障仍可能导致失败。页面可以延迟重试或恢复区间，永久缺片需要从原文件补传。
