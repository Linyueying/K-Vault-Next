# 本地性能基线与资源预算

这是 **离线、合成数据、环回** 的对照试验，用于发现比同条件基线慢的变更。当前仅覆盖 D1 文件列表、R2 下载和后台文件页，不是 Cloudflare 边缘、真实存储商、移动网速或生产 SLO。

## 固定口径

- Linux 主机，`127.0.0.1`，不施加额外网络／CPU 限速，单请求顺序运行。每轮重启原生 workerd 和 Chromium；应用是当前检出的编译 Pages Functions，静态文件由本地 ASSETS 绑定读取。浏览器仅访问此环回源。Worker 出站和 Miniflare 拉取地理元数据都已禁用。
- 独立本地 D1、KV 和 R2，无真实凭据。D1 建 2,000 个合成索引（根目录 250 条），另有一条对应 32 MiB 本地 R2 对象的记录。仅测对象下载，不给其它合成索引创建对象。
- 三轮，每项每轮 2 次预热后采 7 次，共 **21 个有效样本/项**。记录全部原始值、整体中位数和 p95；p95 是描述统计，不是门禁。轮内固定顺序为列表、首字节、带内存采样的下载、页面。校验真实响应条数、文件 SHA-256 和真实 UI 内容，不把错误响应或缺失 LCP 算成快。

| 指标 | 测量范围 | 警告预算 |
| :--- | :--- | :--- |
| D1 列表端到端（ms） | 已预热运行时下认证读根目录第一页 100 条；计至客户端 JSON 解码完成。返回必须来自 D1 且有分页游标。 | 同配置基线中位数 × 1.20 |
| R2 下载首字节（ms） | 已预热运行时下直链完整下载；从发出 GET 到第一个非空正文块，不是到响应头。固定 32 MiB，测试有效期使产品跳过字节缓存；每次校验完整体积及 SHA-256。 | 同配置基线中位数 × 1.20 |
| 管理页 LCP（ms） | Chromium 1365×900、缩放 1、每次新上下文、无浏览器 HTTP 缓存，从真实 `/admin/files` 导航。使用产品会话，不计登录；实际列表条目出现后观察 750 ms，读浏览器真实 LCP，最长观察 6 秒。 | 同配置基线中位数 × 1.20 |
| R2 下载 workerd 峰值 RSS（MiB） | 与首字节采样分开，对同一 32 MiB 下载每约 5 ms 读取独立 workerd 进程 RSS。绝对峰值包括运行时常驻内存；不含 Chromium、Node 或独立磁盘缓存，可能漏掉采样间隔内尖峰。不是进程内纯传输分配、上传峰值或 Cloudflare 单请求内存。 | 同配置基线中位数 × 1.20 |

## 复跑与对照

用同一台 Linux 机器、相同 Node、锁定开发依赖及真实 Chromium，避开其他重负载任务。前后两个工作树用**同一版**的 `scripts/verify/perf-budget.mjs` 和 `scripts/verify/perf-budget-report.mjs`；保持被测应用工作树干净，不要改代码来对齐数字。脚本会记录代码提交、工具版本、可用 CPU、内核、容器资源限制和固定场景指纹。

```bash
# 首次安装（POSIX shell，按需准备 Chromium 系统依赖）
npm ci
npx playwright-core install chromium

# 在基线工作树中
node scripts/verify/perf-budget.mjs > /tmp/kvault-before.json
# 在候选工作树中
node scripts/verify/perf-budget.mjs > /tmp/kvault-after.json
node scripts/verify/perf-budget.mjs --baseline /tmp/kvault-before.json --report /tmp/kvault-after.json
node --test scripts/test-perf-budget.mjs
```

独立工具安装可设 `KVAULT_WRANGLER_CLI`、`KVAULT_PLAYWRIGHT_MODULE` 和 `KVAULT_CHROMIUM` 指向本机已安装的程序。对照需要完整样本且配置一致；跨机器、变更依赖或调整测量脚本后应重采当地基线。**中位数高于基线 20% 时输出 WARNING，恰好 20% 不报警；警告退出码为 0，不拦 CI。** 配置不同、样本未完成或无真实数据则报错，不算通过。警告后先重复基线与候选、确认机器负载及每轮分布，再决定是否整改；不挑选最优轮次。

## 首次实测记录

在 `cc29d95`、Linux Xeon 8573C 上用 `taskset -c 4-8` 固定五个逻辑 CPU，Node 24.22.3、Chromium 153.0.8010.0。[基线](perf-budget-baseline.json)和[同代码复测](perf-budget-repeat.json)各含每项 21 个样本，四项复测中位数的差异均小于 6%；不因此保证尾延迟。

| 指标 | 基线中位数 | 基线 p95 | 同代码复测中位数 | 本机警告预算 |
| :--- | ---: | ---: | ---: | ---: |
| D1 列表（ms） | 9.10 | 12.10 | 8.60 | 10.92 |
| R2 首字节（ms） | 8.98 | 18.00 | 8.60 | 10.77 |
| 管理页 LCP（ms） | 596.00 | 668.00 | 588.00 | 715.20 |
| workerd 下载峰值 RSS（MiB） | 371.18 | 382.07 | 376.66 | 445.42 |

该报告用于追溯基线，并不是其他机器的阈值。生产或 RC 若需形成预算，应另立报告，记录实际地区／边缘、设备与网络、命中或回源、后端、文件大小和并发；不能用这里的数字代替。
