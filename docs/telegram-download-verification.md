# 纯 Telegram 下载部署与验证

## 请求上限

Cloudflare Workers Free 每次调用允许 50 个外部子请求。Cache API 与外部 fetch 共享这项额度。D1、KV 等内部服务另有额度。Pages Functions 使用 Workers 配额。[Workers 限额](https://developers.cloudflare.com/workers/platform/limits/#subrequests) · [Pages Functions 配额](https://developers.cloudflare.com/pages/functions/pricing/)

以一个 2 GiB 文件为例，按 18 MiB 分片会产生 114 片。冷路径通常每片调用一次 `getFile` 加一次文件 GET，旧的单次下载约有 228 次 Telegram 请求，重试还会增加调用数。

常规分片请求最多交付一片，打开文件、路径解析和重试共享 8 次 Telegram 外部请求预算，另有路径缓存操作。完整分片直接透传上游响应流。Telegram fetch 不跟随重定向，使用自定义 Bot API 地址时应配置直达端点。普通 HEAD 只读取清单和鉴权所需的元数据，Telegram 请求数为零。[Android 系统下载器](#android-系统下载器)的实验附件另有请求上限。

## 首片启动

网页下载引擎对已识别的同源 Telegram 分片文件，在开始下载的 `/file/` HEAD 请求上发送 `X-KVault-Download-Start: 1`。通过权限、条件请求和清单校验后，服务端默认仅在后台准备首片路径。开启 `TG_DOWNLOAD_PATH_PREFETCH=1` 后，超过 18 MiB 的普通单文件直链可同时用 `X-KVault-Path-Prefetch: 2` 或 `3` 指定首批路径总数。每条路径冷启动最多调用一次 `getFile`，不预读字节，也不等待路径返回。普通 HEAD、仅打开落地页、鉴权失败和 304 响应均不触发预取。旧客户端和旧服务端仍可按原流程下载。

首个有界 Range 仍会独立鉴权、验证版本和区间。同一 Worker 实例会直接复用正在进行的 `getFile`，省去再次查询边缘缓存的等待。相同路径的预取如遇 429，前台会收到剩余冷却时间。同一节点的其他实例可以使用已写入边缘缓存的路径，写入前仍可能重复查询。首片启动与 `TG_DOWNLOAD_PATH_PREFETCH` 控制的后续分片预取相互独立。

普通 Telegram 文件的元数据标明大小超过 8 MiB 时，会略过无法命中的整文件字节缓存。完整 GET 收到未压缩、长度可信且超过 8 MiB 的响应时，直接转发原流。普通文件的回源 HEAD 仅在上游声明支持字节范围，或省略该声明但配置了 `TG_FILE_RANGE=1` 时返回 `Accept-Ranges: bytes`。这样网页探测器遇到不支持分段的上游时只发一次完整 GET。明确指定 Range 的客户端仍可请求区间。

普通文件和虚拟分片遇到路径失效时，同一实例内对同一文件 ID 的并发请求共用一次刷新。旧路径清理和查询新路径可以并行，清理完成后再写回，避免读到刚删除的旧值。

验收时，固定文件、网络、并发数和保存方式，分别用冷缓存和热缓存对比引擎的 `metrics.firstByteMs`。首个 Range 的 `Server-Timing` 中可查看 `tgPath` 和 `tgOpen`，并核对 HEAD 和 Range 合计的 `getFile` 次数。

含多个分片的单文件直链在浏览器导航时显示下载页。点击开始后按分片下载。脚本和下载工具的完整 GET 在接触 Telegram 前返回 `422` 和 `X-KVault-Download-Error: range-required`。有效的开放式或过宽 Range 在起始分片末尾截断，并返回实际区间的 `206`、`Content-Range` 和 `Content-Length`。客户端以实际区间末尾加一作为续拉起点。文件版本变化且整份重取会超限时返回 `412`，页面重新探测版本。

### 打开后自动下载（普通浏览器下载）

未设置密码和有效期的公开 Telegram 多分片文件可在下载页点击「复制自动下载链接」。用浏览器打开这个专用链接后，简洁下载页仅显示文件名称、大小、格式及状态；若浏览器支持且由用户主动打开，将自动开始普通下载。下载期间请保持网页打开，不要刷新。原链接仍显示下载按钮，不会自动开始。这个链接不是可交给 IDM 的整文件 HTTP 附件，也不需要启用实验模式。

浏览器要求选择保存位置时，请点击「选择保存位置」；其他未自动启动的情形，请点击页面主按钮「开始下载」或「由浏览器保存」。若页面脚本未能加载，可点击「打开普通下载页」，不会卡在未启动的进度条上。若未看到文件，请先检查浏览器下载列表，再决定是否手动重试。合集成员、收件审核页以及带访问条件的链接保持原流程，无需更改存储配置。

## 超过 18 MiB 的单文件直链

从工作台、传输历史、分享、预览、展廊或直链页下载单个同源 `/file/…` 文件时，HEAD 确认 Telegram 分片、强 ETag、总大小超过 18 MiB 和多片布局后，支持流式读取的浏览器自动启用以下调度。仍以实际清单划分每个 Range，适用于旧的不等长分片，无需重新上传。

- 桌面 Blob 和用户选择的文件以最多 3 路启动。专用 OPFS 写入器就绪后可从 2 路启动，普通 OPFS 写入器先用 1 路。每个 Range 最多带动新增一路。浏览器报告页面使用 HTTP/2 或 HTTP/3 时，桌面上限为 12 路，HTTP/1.1 或协议未知时仍为 6 路。调用方指定的更低 `maxConcurrency` 始终有效。可选路径预取最多向后看 6 片。
- Blob 每封装 1 MiB 就保留一个续传点，第一批即可触发提速。写盘在本次请求成功写入 2 MiB 后开始判断，较短的分片等到完成。写入耗时已经包含排队时间。当前并发为 n 时，只有该路累计写入耗时乘以 `(n + 1) / n` 仍不超过正文接收时长，才允许增加一路。接收时长扣除等待上一批写完的时间。
- Blob 窗口从最早未完成分片起算，包含后面已完成的分片。桌面 6 路最多 108 MiB，12 路最多 216 MiB。移动端和报告内存不超过 4 GB 的设备最多 36 MiB，足够并行两片 18 MiB，保持原有最多 3 路、OPFS 最多 2 路。整文件 Blob 预算仍为 256 MiB。写盘每路仅预留两批各 1 MiB，12 路合计最多 24 MiB。浏览器内部缓冲和进程内存另计。
- 手动暂停不算网络故障，继续时先限制到常规并发，收到新数据后可再次提速。断网中断或重试后停止快速增加并发，恢复原窗口。收到 429 或 503 后等在途请求结束，按单路恢复，429 还遵循同源冷却和 `Retry-After`。连续成功后逐步恢复到常规上限。批量下载、实验流式下载、收件检查和其他后端保持原有调度。
- 成功结果的 `metrics.peakLanes` 记录实际同时在途的 Range 峰值，`metrics.peakWindowBytes` 记录 Blob 窗口或写盘预留峰值。每个 Range 仍独立鉴权，验证版本、字节区间、长度与 EOF。回退时一并恢复上一版下载引擎、分享页、首页、传输历史和 Telegram 文件交付模块。既有数据、链接和配置均无需迁移。

### 传输列表中的分片交接

工作台单文件下载与当前显示的分区无关。移动端原来的 32 MiB 窗口只能放一片 18 MiB。现在用 36 MiB 容纳两片。对于等长分片的 Blob 下载，如果首批请求会占满窗口且还有后续分片，收到第一笔数据时再启动首批最后一路。这样当前片传输时就能建立下一条连接。传输列表按实际收到的字节计算进度，百分比最多保留两位小数，GiB 容量显示三位小数，确认保存后才显示 100%。

在 Chromium 156.0.8078.79 中从工作台文件菜单点击下载，切换到「传输」观察「下载与其他传输」。用 390 px 窄屏模拟 4 GB 设备，关闭可选路径预取。SQLite 模拟 D1，回环 Bot API 每片等待 1.8 秒查询路径、1 秒打开文件，每 200 毫秒发送最多 1 MiB，合计约 3 秒收到首字节。以下为 `7aa1afc` 与修复版各一次的对照。

| 文件与保存方式 | 列表已下载量最长更新间隔 | 分片间累计等待 | 点击至落盘可读 |
| --- | ---: | ---: | ---: |
| 72 MiB + 37 B，Blob | 3.042 → 0.302 秒 | 9.087 → 0.031 秒 | 26.389 → 16.536 秒 |
| 256 MiB + 37 B，OPFS | 3.272 → 0.381 秒 | 27.180 → 0.004 秒 | 66.059 → 52.796 秒 |

两组分别请求 5 片、15 片，每片只有一次路径查询和一次正文 GET，落盘 SHA-256 均与源文件一致。列表间隔取实际显示的已下载量相邻两次变化之间的最大值，分片间累计等待取引擎的 `betweenBodiesMs`。首次连接仍需等待。若下一片首字节耗时长于当前片剩余传输时间、上游限流或设备写入缓慢，仍可能出现间隔。

```sh
baseline=$(mktemp)
git show 7aa1afc:assets/js/download-engine.js > "$baseline"
node scripts/verify/telegram-direct-download.mjs --transfers --narrow --stall --baseline="$baseline"
node scripts/verify/telegram-direct-download.mjs --transfers --narrow --stall --opfs --baseline="$baseline"
```

### 桌面 HTTP/2 单文件测速

在 Linux 上用 Chromium 156.0.8078.79 分别点击直链页和分享页的普通下载按钮。每组交替运行 `e70e6bf` 与新版各三次，使用默认调度，同一个 180 MiB + 37 B 文件、同一套 `/file/` 处理器和 SQLite 模拟 D1。浏览器到站点使用本机 HTTP/2，回环 Bot API 每片等待 120 ms 查询路径、60 ms 打开文件，各连接独立按表中节奏发送最多 1 MiB。每轮清空路径缓存，关闭可选路径预取。

| 入口 | 每块等待 | 点击至落盘中位数，旧版 → 新版 | 耗时减少 |
| --- | ---: | ---: | ---: |
| 分享页 | 350 ms | 28.500 → 10.186 秒 | 64.3% |
| 直链页 | 350 ms | 15.945 → 10.744 秒 | 32.6% |
| 直链页 | 100 ms | 7.699 → 7.124 秒 | 7.5% |

每轮校验落盘 SHA-256，均为 1 次 HEAD、11 个 Range、11 次 `getFile` 和 11 次正文 GET，未发生重试。新旧版传输字节数相同。上游单路速度较低时并发收益更大。真实 Telegram 限流、共享带宽和本机处理速度都会影响结果。

复测需安装 Chromium、项目开发依赖和 OpenSSL。`--http2` 使用仅本轮有效的本地测试证书，`--block-ms` 控制每块发送前的等待时间。

```sh
baseline=$(mktemp)
share=$(mktemp)
git show e70e6bf:assets/js/download-engine.js > "$baseline"
git show e70e6bf:share.html > "$share"
node scripts/verify/telegram-direct-download.mjs --http2 --baseline="$baseline" --block-ms=350 --share --baseline-share="$share"
node scripts/verify/telegram-direct-download.mjs --http2 --baseline="$baseline" --block-ms=350
node scripts/verify/telegram-direct-download.mjs --http2 --baseline="$baseline"
```

### 单文件直链测速

以下是此前六路调度的历史对照。同一台 Linux 机器上用 Chromium 156.0.8078.79 点击实际直链下载页，交替运行 `7aa1afc` 与当时的改进版各三次，取中位数。两版均使用同一 `/file/` 处理器、SQLite 模拟 D1、默认并发和相同文件，每轮清空路径缓存。回环 Bot API 每片等待 120 ms 解析路径、60 ms 打开文件，各连接独立按表中节奏传输，每块最多 1 MiB。仅下表窄屏组开启路径预取。

| 保存方式 | 每块等待 | 首字节，原版 → 本版 | 点击至落盘，原版 → 本版 | 落盘耗时减少 |
| --- | ---: | ---: | ---: | ---: |
| 桌面 Blob，180 MiB + 37 B | 100 ms | 314 → 311 ms | 5.518 → 5.227 s | 5.3% |
| 浏览器 OPFS 暂存，256 MiB + 37 B | 100 ms | 317 → 311 ms | 8.327 → 7.971 s | 4.3% |
| 原生写入接口，256 MiB + 37 B | 25 ms | 252 → 234 ms | 4.531 → 3.591 s | 20.7% |
| 390 px 窄屏 Blob，模拟 4 GB 内存，180 MiB + 37 B | 25 ms | 236 → 243 ms | 3.818 → 3.763 s | 1.4% |

每轮核对落盘 SHA-256。两档文件分别发出 11、15 个 Range，每片各一次 `getFile` 和正文 GET，无重试。原生写入组用私有文件句柄替代系统选择框，计至真实 `createWritable()` 写入器关闭、任务成功。该组单轮波动较大，原版 3.937–7.052 s，本版 2.902–5.399 s。窄屏均为两路，时间差很小。公网共享带宽、真实设备和 Telegram 限流仍需单独验证。

测速脚本的 `toPeakMs` 从本机服务收到首个 Range 算至首次达到本轮峰值并发。桌面 Blob 和 OPFS 均达到 6 路，分别从 623 ms 降到 312 ms、从 2317 ms 降到 801 ms。只有两三片的文件在桌面上通常已能同时启动全部分片。

**断流对照**使用 18 MiB + 37 B 文件，窄屏、关闭路径预取。首片发出 12 MiB + 37 B 后断开浏览器连接。两版均只重试一次，散列均匹配。原版从片头重取，本版从字节 12582912 继续，浏览器多收的数据从 12 MiB + 37 B 降至 37 B。默认上游仍从片头读取并由服务端裁切，每块等待 25 ms 时落盘中位数为 1.711 → 1.726 s。模拟支持精确 Range 的上游并开启 `TG_FILE_RANGE=1` 时，每块等待 100 ms，落盘中位数为 4.056 → 2.866 s。两组仅在各自相同条件下比较。

安装项目开发依赖和 Chromium 后可用以下命令复测。省略 `--baseline` 时只测当前引擎一次。

```sh
baseline=$(mktemp)
git show 7aa1afc:assets/js/download-engine.js > "$baseline"
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline"
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --opfs
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --writer --fast
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --narrow --fast --prefetch
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --narrow --interrupt --fast
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --narrow --interrupt --origin-range
```

<details>
<summary>历史对照，首次启用六路并发</summary>

在同一台 Linux 机器上用 Chromium 156.0.8078.79 点击实际直链页面。每组交替运行 `72244b8` 和 `7aa1afc` 的下载引擎各三次，以下为中位时间。两版都用同一 `/file/` 处理器、SQLite 模拟 D1、默认并发设置和关闭后续路径预取的配置。每轮清空路径缓存。回环 Bot API 每片模拟 120 ms 的 `getFile` 和 60 ms 的文件打开延迟，每条连接独立按表中节奏传输，每块最多 1 MiB。

| 保存方式 | 每块等待 | 旧版 | 新版 | 耗时减少 |
| --- | ---: | ---: | ---: | ---: |
| 桌面 Blob，180 MiB + 37 B | 100 ms | 8.972 s | 5.264 s | 41.3% |
| 390 px 窄屏 Blob，模拟 4 GB 内存，同一文件 | 100 ms | 21.173 s | 11.116 s | 47.5% |
| 原生写入接口，256 MiB + 37 B | 100 ms | 10.814 s | 6.459 s | 40.3% |
| 浏览器 OPFS 暂存，256 MiB + 37 B | 100 ms | 18.116 s | 7.541 s | 58.4% |
| 桌面 Blob，180 MiB + 37 B | 25 ms | 3.637 s | 2.372 s | 34.8% |
| 浏览器 OPFS 暂存，256 MiB + 37 B | 25 ms | 8.123 s | 6.600 s | 18.7% |

Blob 和浏览器暂存从点击计到浏览器附件落盘可读。原生写入组用站点私有文件句柄替代系统选择框，调用真实 `createWritable()`，计到写入器关闭、任务成功。每轮校验最终文件的 SHA-256，两个文件分别只发 11 和 15 个 Range，每片各一次 `getFile` 和正文 GET，无重试或限流。100 ms 组的桌面 Blob 下载，片间等待中位数从 643 ms 降到 0，首字节从 337 ms 变为 335 ms。桌面只有两三片的文件本来就能同时请求全部分片，不能套用表中的提速幅度。

在 `7aa1afc` 检出目录使用项目开发依赖和 Chromium 复测。追加 `--fast` 可改为每块等待 25 ms。

```sh
baseline=$(mktemp)
git show 72244b8:assets/js/download-engine.js > "$baseline"
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline"
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --narrow
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --writer
node scripts/verify/telegram-direct-download.mjs --baseline="$baseline" --opfs
```

</details>

## 写盘与恢复

普通 Telegram 分片下载时，每路同时最多写入一批数据，每批不超过 1 MiB。写入期间可接收下一批。上述大文件直链使用浏览器原生文件写入器时，可通过 BYOB 直接读入缓冲区，写入完成后复用。最后一批在确认响应长度和 EOF 后才写入。暂停、网络中断或重试时先等待已提交的写入结束。有强 ETag 时从已成功写入的位置续传，未写入的预读数据会丢弃。没有强 ETag 时仍从原分片起点重取。

上述大文件直链使用 Blob 时，暂停或读流异常后可以复用分片内已封装的完整 1 MiB 批次。最后一批要等到长度和 EOF 都通过校验。正常读到 EOF 但长度不足时，丢弃本次响应的新批次，按本次请求的原区间重试。续传仍使用同一强 ETag 和原分片末尾，版本改变后丢弃旧数据并重新探测。续传点只保留在当前页面内，取消或刷新后失效。其他 Blob 和实验流式下载继续按整片重试。

选择「由浏览器保存」且需要 OPFS 暂存时，桌面浏览器可用专用 Worker 打开临时文件的 `FileSystemSyncAccessHandle`。页面把批次的缓冲区转交给 Worker，写完交还复用。页面只发送临时文件句柄、写入位置、数据和控制指令。Worker 确认长度、刷新并释放独占句柄后，原 Service Worker 才接收附件任务。仍需预留整份文件的暂存空间。

移动设备、报告内存不超过 4 GB 的设备以及无法初始化专用写入器的浏览器继续用 `createWritable()`。用户选择的文件不会传给 Worker。若某次写入失败、Worker 失联或用户取消，任务会停止并尝试移除暂存文件，不会中途切换写入器或自动重新下载。重新部署时一并更新下载引擎、`assets/js/telegram-spool-worker.js` 和 Functions。回退时一并恢复上一版，无需迁移原文件或重签链接。

### 浏览器暂存对照

在同一台 Linux 机器上用 Chromium 156.0.8078.79 交替运行旧版 `c399e97` 和新版。两版都走普通 OPFS 保存，最多两路并发。每版三次，使用下方 `--compare-opfs` 的本地回环源、256 MiB + 37 B 文件和不等长分片。每次都发出 15 个 Range，零重试，落盘 SHA-256 均为 `3fbbf1f480cf9ed2c847bde15c58e95b10b9d7a8f25d7728b636036dd5b8b52d`。可在两份检出目录分别运行该命令，对比 `opfs-baseline` 行，新版的 `dedicatedWriter: true` 表示实际用到了专用写入器。

| 三次运行的中位数 | 旧版 | 新版 |
| --- | ---: | ---: |
| 引擎启动至首个网络字节 | 145 ms | 146 ms |
| 点击至浏览器出现附件 | 9.383 s | 3.714 s |
| 点击至落盘可读 | 12.674 s | 7.823 s |
| Chromium 进程合计 PSS 的采样峰值 | 413 MiB | 505 MiB |

这组测试的首字节时间相近，收益集中在暂存阶段。浏览器进程内存采样随运行环境变化，不能用应用层缓冲区大小代替。另用同一回环源测试了 2 GiB 文件，专用写入器完成 115 个 Range，零重试，落盘散列与下文 2 GiB 参考值一致。390 像素窄屏模拟 4 GB 内存时，256 MiB + 37 B 文件经原接口保存并通过散列校验。公网、真实 Telegram 和移动设备仍需单独验证。

## 批量下载对照

在同一台 Linux 桌面上，用 Chromium 156.0.8078.79 点击实际分享页的「下载全部」，交替运行 `7808266` 和新版下载引擎各三次。下表是从进入调度器到整批交付完成的中位数。每份浏览器落盘文件另行校验 SHA-256。模拟源运行在本机回环地址，HEAD 延迟 35 ms，完整 18 MiB 分片延迟 215 ms，尾片延迟 55 ms。实际公网速度还受 Telegram、网络和设备影响。

| 同一批文件 | 每轮 HEAD / Range | 峰值请求数 | 原版 | 新版 | 耗时下降 |
| --- | --- | --- | --- | --- | --- |
| Blob，6 份各 21 MiB + 37 B | 6 / 12 | 3 | 1.758 s | 1.143 s | 35% |
| OPFS，2 份各 256 MiB + 37 B | 2 / 30 | 2 | 9.733 s | 7.982 s | 18% |

每轮均按选择顺序交付，所有散列匹配，无重复 Range。新版两组分别提前发出 5 和 3 次 Range。6 份 Blob 在批次结果中保留的引用合计从 126 MiB + 222 B 降至 0 B。这个数字只统计结果对象持有的文件大小，浏览器仍需为下载和对象 URL 分配存储。390 像素窄屏、模拟 4 GB 内存时，第一组在 32 MiB 窗口内仅提前 HEAD，6 份文件也通过校验。

用下列命令复测。省略 `KVAULT_BATCH_BASELINE` 时脚本只测试当前引擎一次。需要已安装的项目开发依赖和 Chromium，必要时设置 `CHROME_PATH`。

```sh
baseline=$(mktemp)
git show 7808266:assets/js/download-engine.js > "$baseline"
KVAULT_BATCH_BASELINE="$baseline" node scripts/verify/telegram-batch-download.mjs
KVAULT_BATCH_BASELINE="$baseline" node scripts/verify/telegram-batch-download.mjs --opfs
node scripts/verify/telegram-batch-download.mjs --narrow
```

可从 `outcomes[].details.metrics.overlappedRanges` 查看该项在前台交接前派发的分片数，缺省为 0。桌面 OPFS 如有强 ETag 且写入跟得上，首片成功即可开启第二路。低内存设备仍先观察 4 片。断网事件会中断在途 Telegram 请求，联网后保留已验证的分片与可恢复写入。

在单个 Worker 实例内，同一作用域同一分片的 `getFile` 如收到 429，后续请求可直接得到剩余冷却时间。其他分片的前台读取仍可继续。客户端断开时，支持请求取消信号的运行时会停止该次文件 GET 和重试，保留其他读者共用的路径查询。响应头发出前识别到的客户端取消以内部状态 499 结束。

## 单文件流式下载（实验）

**默认关闭。** 管理后台 → 设置 → 存储与传输 → 实验下载，启用「开放实时下载选项」，点击「检查更改」并「确认保存」。保存后，符合条件的 Telegram 单文件直链下载页会多一个「流式下载（实验）」按钮；普通下载按钮、批量下载、分享权限和其他存储的交付方式不变。只在确认过下面验收项的环境试用。关闭同一开关即可撤回新任务，不会主动中断已开始的附件。

实验模式要求安全上下文，以及 HEAD 返回强 ETag、精确长度和可验证的物理分片布局。页面接收分片时，通过 Service Worker 和可转移字节流建立一次性附件，再下载、校验并顺序提交分片，不创建整份 OPFS 暂存。**请保持来源页打开。** 页面提示「已交付浏览器」不等于磁盘保存成功，最终结果以下载管理器为准。尝试打开附件后，页面不会自动另起下载。

### Android 系统下载器

部分 Android 浏览器会在首片校验完成、首次写入时把下载地址交给系统。系统无法访问仅在网页 Service Worker 内有效的一次性地址。首片大小默认为 18 MiB，因此页面可能停在「已验证 18 MiB」，系统下载器报 `HTTP Data Error`。

- 对 2 至 8 片的公开 Telegram 单文件直链，Android 或 Via 下载页选择实验按钮后，系统下载器可直接接收 HTTP 附件。页面显示「已请求系统下载」，请在弹窗确认，并在系统下载列表查看进度和保存结果。页面不再显示进度百分比。
- 服务器在下载器开始接收当前片后，提前打开本次请求范围内的相邻一片，仅先读一次上游数据，按清单顺序交付。当前片中断时从已发送的位置续读，保留相邻片。取消会释放两条字节流。跨片流每片最多使用 6 次 Telegram 请求，含路径解析和重试，合计最多 48 次，不读写路径边缘缓存。带密码、有效期、合集或收件限制的文件不使用此方式。识别为 Via 或 WebView 且不满足条件时，请使用常规下载或更换浏览器。
- 仅显式选择时探测 `/file/…?dl=1&downloadMode=tg-attachment`。HEAD 需返回 `X-KVault-Telegram-Attachment: 1`，GET 另带 `tgVersion`（编码后的强 ETag）。包括下载器重发的 HEAD、GET 和 Range，每次均重新校验访问权限和实验开关。版本不符返回 412，超出支持范围返回 422，关闭开关后新请求返回 409。原有普通直链和 `tg-live` 分片协议保持不变。

### 可重复的本机验收

`npm run test:telegram-download` 包含原三种路径、分享鉴权、Worker 协议、分片调度、错误/暂停/取消和入口回归。有 CI 的现成 Chromium 环境时，此命令还会跑小文件的真实浏览器回归；没有启用浏览器时，这一项显示 **SKIP**。手动验收用以下命令，缺少浏览器或 Playwright 会直接报错，不会自动改用 mock：

```sh
# 配置已安装的 playwright-core 和 Chromium；使用 Playwright 已安装的 Chromium 可不设 CHROME_PATH。
export KVAULT_PLAYWRIGHT_MODULE=/absolute/path/to/playwright-core/index.mjs
export CHROME_PATH=/absolute/path/to/chromium
export KVAULT_LIVE_SCRATCH=/absolute/path/to/existing/disk-backed/scratch
npm run test:telegram-live-browser                   # Android 窄屏模拟 81.9 MiB、8 MiB + 37 B、停写、版本变化、取消、关闭页面
npm run test:telegram-live-browser -- --full         # 另加 256 MiB、2 GiB；至少预留 2.2 GiB 可用磁盘
npm run test:telegram-live-browser -- --compare-opfs # 等条件对照，大小 256 MiB + 37 B，超过旧 Blob 阈值
```

脚本只监听回环地址；页面、Range 源和 Worker 都在本地，不访问 Telegram、生产数据或账户。每个用例创建独立浏览器配置，结束时清理。本地按偏移生成 AES-128-CTR（全零 key/IV、输入全零）的已知字节，不生成 2 GiB 源文件。脚本逐块读取**浏览器实际落盘的文件**计算 SHA-256，不使用额外的 `saveAs` 副本。可独立重算 2 GiB 参考值：

```sh
head -c 2147483648 /dev/zero | openssl enc -aes-128-ctr -nosalt \
  -K 00000000000000000000000000000000 -iv 00000000000000000000000000000000 | sha256sum
```

### 已实测：Linux 桌面 Chromium

2026-12-09，Debian GNU/Linux 13 x86_64，Linux 6.18.64，Chromium Headless **153.0.8010.0**。使用实际的直链页面、Service Worker 和原生下载管理器；只是 Telegram Range 源为本地可控数据，**不是线上吞吐或品牌浏览器/手机版认证**。

| 文件大小 | 最终落盘 SHA-256 | 首次附件 / 落盘可读 | 峰值应用分片预留 |
| --- | --- | --- | --- |
| 8 MiB + 37 B | `cebe352d64a3dd7d23f0dbb42bcb03a4e14315d94e9e23af35a64ec097f41360` | 0.479 s / 0.623 s | 2 MiB，2 片 |
| 256 MiB | `87ce2d77e0b6dd1326c473b66de288b27003c21c03a110cdb31323491ab28f44` | 0.691 s / 2.617 s | 36 MiB，2 片 |
| 2 GiB（2,147,483,648 B） | `4307f3021c3663d132ea979a1cbe701feadb62c92a83d573c311954fa5a01daa` | 0.457 s / 10.250 s | 36 MiB，2 片 |

- 三个文件均使用不等长清单和中文名「分片验收-云盘.bin」。每个任务只有一条原生附件，在允许发送末片**之前**已出现。首片故意只返回 64 KiB，整片重取一次，其他片未重取。2 GiB 一共 115 片、116 次 Range；落盘大小、散列和文件名均匹配；开始时、附件出现时和结束时 OPFS 文件总字节均为 0，页面未创建 OPFS 暂存文件。
- 额外的停写测试仅挂起第一个真实 writer 调用，模拟下游背压；已校验窗口内的两片，此时已交付 0 B，网络只发出两个 Range，未派发第三个。释放后原生附件散列相同。停写点浏览器进程合计 PSS 采样为 188 MiB。它不是慢磁盘真机测试。PSS 是根据 Chromium CDP 进程列表对 Linux `smaps_rollup` 的实际采样，约每 500 ms 一次，不是分片逻辑上限或整机峰值。2 GiB 一次运行的 PSS 为起始 168 MiB、采样峰值 613 MiB、末尾 580 MiB（22 次采样，峰值时四个进程）。
- 浏览器下载管理器取消：页面收到取消，两个在途 Range 均中止，没有新 Range 或第二个附件。关闭来源页同样中止两个在途 Range。已启动后注入 412：页面报告中断，浏览器附件失败，没有自动创建第二条；未把中断标为完成。
- **强制停止 Worker 是已知例外。** 在两个 Range 被暂时阻塞时通过 DevTools 强停 Worker，浏览器取消了唯一附件，但页面没收到可识别的终态，5 秒后仍显示传输中。放开上游后又派发两个有界 Range，再等 5 秒仍未报告成功或失败；点页面「取消」即可结束，未出现第二个附件。若看到下载列表中断但页面仍显示传输中，应手动取消。不能把暂停、限流或暂时没进度当作 Worker 已死；不支持跨标签页或重载续传。
- 真机后台/锁屏、长时间真实弱网、慢磁盘/磁盘写满、线上 Telegram 及其限流：**待验证**。同一桌面上的品牌 Chrome、Edge（Windows/macOS）、macOS Safari、Android Chrome、iOS Safari 和其他 Android 浏览器也均**待验证**，不因同内核或能力探测通过就声明支持。扩大开放或改为默认前，每个平台分别做小文件、256 MiB、2 GiB 散列和上述异常场景。错误、混入其他版本、重复下载或无法收尾时，先关闭新任务的实验开关。

### 与旧 OPFS 暂存的对照

以下仅为同一桌面 Chromium、同一回环源、相同非等长分片和两路并发、同一份 256 MiB + 37 B 文件的单次对照；未注入错误或阻塞末片。两次均发出 15 个 Range、无重试、核对同一落盘 SHA-256（`3fbbf1f480cf9ed2c847bde15c58e95b10b9d7a8f25d7728b636036dd5b8b52d`）。这能说明附件出现的阶段和暂存占用差异，不代表公网或其他设备提速比例。

| 路径 | 首个附件 | 能读到落盘文件 | OPFS 暂存 |
| --- | --- | --- | --- |
| 普通「由浏览器保存」 | 2.842 s，末片之后 | 4.238 s | 268,435,493 B，交付后清理 |
| 「流式下载（实验）」 | 0.105 s，末片之前 | 1.491 s | 0 B |

两种路径从引擎启动到首个网络字节均为 32 ms；实验路径首批字节在 67 ms 时交给 writer，逻辑预留最高 36 MiB。旧路径不提供对应的顺序交付/预留计数，不能填成 0；表中最终文件的时间独立于 UI 成功回执。

## 发布

1. 在本地运行以下命令。首次提交前用 `git diff` 检查工作区。

   ```sh
   npm run test:telegram-download
   node scripts/test-telegram-chunked.mjs
   git diff --check
   ```

2. 通过功能分支向 `dev` 提交 PR，待 CI 通过后合入。在 Cloudflare Pages 的 Git 集成里确认 `dev` 已启用预览部署。等对应提交显示部署成功后，检查预览环境沿用 Telegram 和元数据绑定，并在预览 URL 上测试。先确认 Pages 项目的生产分支，再把通过验证的提交合入生产分支。生产分支本身是 `dev` 时，使用独立分支做预览再合回 `dev`。项目提供的 GitHub Actions 工作流只显示部署说明，自动发布由 Pages 的 Git 集成完成。

## 用真实文件验证

1. 使用一个超过 256 MiB 的真实 Telegram 分片文件和一个接近 2 GiB 的文件。保留原文件 SHA-256。最好使用刚上传、尚未下载的测试文件测冷路径，再重复下载测热路径。
2. 对测试文件的 /file URL 发送 HEAD，确认 `X-KVault-Storage: telegram-chunked`、`X-KVault-Max-Chunk-Span: 1`、总 `Content-Length` 和 ETag。用 `Range: bytes=0-1048575` 取首段，应返回 `206`、`Content-Range: bytes 0-1048575/<总大小>` 和恰好 1 MiB。对多片文件验证 `Range: bytes=0-` 返回有界 `206` 并能按响应区间继续请求，再用 `curl` 发不带 Range 的 GET 确认收到 `422`。用浏览器地址栏打开同一链接，确认显示文件信息和下载按钮，点击后才请求文件区间。
3. 在桌面和至少一台手机上，从首页、单文件分享页和直链下载页下载同一文件。也用原有的分享链接验证可重复下载。用浏览器网络面板确认请求为闭合 Range，每片返回 `206`。手机没有保存选择器时，确认浏览器能授权该站点使用私有存储且空间足够。在分片接近结束时断网，恢复后按[写盘与恢复](#写盘与恢复)检查 Range 起点。最终用 `sha256sum 文件名` 或 `shasum -a 256 文件名` 比对结果。
4. 在 Pages 对应部署的实时日志里筛选 `Telegram chunked download failed`。用响应头 `X-KVault-Download-Id` 或 Cloudflare Ray ID 关联故障。若用 Wrangler 导出，仅保留该应用日志对象，避免共享带有请求 URL 的完整平台事件。

   ```sh
   npx wrangler pages deployment tail YOUR_DEPLOYMENT_ID --project-name YOUR_PAGES_PROJECT --format json |
     jq -c '.logs[]? | select(.message[0] == "Telegram chunked download failed") | .message[1]'
   ```

   `phase=range_span` 及 `originRequests=0` 说明过宽请求被拦截。首片收到上游 `429` 时应保留 `Retry-After`，收到确定的 `404` 应呈现 `404`。后续片失败会出现在 `stage=after_headers`，保留实际 `upstreamStatus` 和 `sentBytes`，客户端按 Range 重试。发布后用相同文件、入口和网络条件对照实际完成数、5xx 和流中断。额度问题的验收信号是大文件正常完成，同批完整单片 Range 没有平台级 `outcome: "exceededCpu"`、子请求超限异常或应用日志中的 `subrequestLimit: true`。在 Pages 实时日志中查看平台级结果，Worker 被终止时可能来不及写入应用错误日志。

## 吞吐与恢复验证

- 在同一浏览器、网络和并发上限下对比冷下载、重复下载、片尾短读和临时限流。记录成功文件数、SHA-256、完成时间中位数和 P95。用已校验文件大小除以下载至保存完成的时间计算有效吞吐。OPFS 的完成时间计至应用完成附件交付，系统下载管理器的最终写盘时间需另行记录。
- `KVault.downloadResumable(...).promise` 的成功结果和最后一次进度回调均含 `metrics`。其中 `firstByteMs` 从任务启动计到首次收到字节，`betweenBodiesMs` 累计分片间没有响应体在消费的等待时间，`writeMs` 累计 Telegram 分批写入耗时（多路写入可重叠），`elapsedMs` 包含重试等待和保存。单版本成功任务可用 `receivedBytes - size` 计算浏览器额外接收的字节。限流次数见 `rateLimits`，重试计数见 `retries`。
- 成功的分片响应在 `Server-Timing` 中报告路径解析耗时 `tgPath` 和打开字节流耗时 `tgOpen`。`X-KVault-TgPath` 给出路径来源，`X-KVault-Tg-Open-Requests` 是发出响应头前消耗的 Telegram 请求数。默认上游从物理片头取数据，客户端的片内恢复可节省浏览器重复接收的字节。支持精确 Range 的上游可设置 `TG_FILE_RANGE=1`，并通过上游日志验证其实际返回了对应区间的 206。
- 后续路径预取默认关闭。设置 `TG_DOWNLOAD_PATH_PREFETCH=1` 后，HEAD 响应以 `X-KVault-Path-Prefetch: 1` 表示可用。同源 `/file/` 普通分片下载会在整片 Range 上发送同名请求头，值 1 至 6 表示相对当前分片向后的距离。六路并发时第 1 片可准备第 7 片的路径。旧服务端会忽略不支持的距离。每个符合条件的 Range 至多额外调用一次 `getFile`，目标只从已鉴权文件的清单中选取，共用当前请求预算，不预读文件内容。
- 暂停或重试后，网页停止发送后续预取提示。`getFile` 返回 429 后，当前实例在冷却期内停止发起新的后台路径查询，已发出的查询可能完成。用日志 `Telegram download path prefetch` 合并统计预取与前台回源次数，分别固定单路和多路对比片间等待、总耗时及 429 频率。限流增多时移除该变量或设为 `0` 后重新部署。

## 纯 Telegram 的边界

- 文件上传上限为 2 GiB。常规请求最多交付一个物理分片，默认 18 MiB，实际边界以清单为准。外部下载器需要能控制每次发出的 Range 长度，大文件的任意开尾 Range 可能超过上限。
- 未启用或未选择上述实验时，Blob 内存预算为 256 MiB。更大的文件需要浏览器支持选文件写盘，或在 HTTPS 下支持本地下载 Worker、且有空间使用站点私有文件系统（OPFS）。OPFS 会用本机存储暂存一份文件。浏览器读完附件流，或下载失败、取消时，页面和本地下载 Worker 会清理暂存。首页、分享页和直链下载页初始化时会清理超过 24 小时的遗留文件。设备或内置浏览器缺少这些能力时，使用支持固定 Range 的下载器，或换可写盘的浏览器。
- Telegram 全面限流、文件永久缺片或平台自身故障仍可能导致失败。页面可以延迟重试或恢复区间，永久缺片需要从原文件补传。
