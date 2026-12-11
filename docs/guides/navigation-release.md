# 导航改版：候选与回退验收

本轮保留可直接发布的多文档：`/` 是首页，`/admin/files` 与 `/admin/system` 是同一管理工作区，`/upload` 是高级任务页。收件、分享、密码库、预览等仍有自己的入口和文档策略。验收的对象是**一个提交里的静态文件和 Functions**，不是单独替换 HTML。

## 本地对照

使用仓库指定的 Node 版本、锁定的 Wrangler / Playwright 和配套 Chromium。运行目录需要有旧版和候选的 Git 提交。仅用本机开发依赖，不需要 Cloudflare 或供应商凭据。

```bash
npm ci
npx playwright-core install chromium
node scripts/verify/navigation-release.mjs \
  --baseline ecabb4eb54edd9b3c1420514a19972ef730f88a6 \
  --candidate HEAD --samples 3 --evidence /tmp/kvault-navigation-evidence
```

旧锁文件有些 tarball 地址指向私有镜像。若上面的 `npm ci` 因镜像不可达而失败，改用 CI 同一个准备脚本：它只重写临时副本的下载地址，保留版本、依赖树、overrides 和 SHA-512 校验；不改仓库锁文件。以下命令从仓库根目录执行：

```bash
tools_dir="$(mktemp -d)"
node scripts/verify/prepare-navigation-tools.mjs "$tools_dir"
npm ci --prefix "$tools_dir" --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund
export KVAULT_WRANGLER_CLI="$tools_dir/node_modules/wrangler/bin/wrangler.js"
export KVAULT_PLAYWRIGHT_MODULE="$tools_dir/node_modules/playwright-core/index.mjs"
export PLAYWRIGHT_BROWSERS_PATH="$tools_dir/browsers"
node "$tools_dir/node_modules/playwright-core/cli.js" install chromium
```

随后直接运行上面的 `navigation-release.mjs`，不用再安装仓库依赖。缺少浏览器系统库时请在 CI 配好的 Linux 环境执行，或为本机安装对应系统库。

脚本按提交导出已跟踪的产品文件，忽略工作区修改；先用旧版建立数据，再依次启动「旧版对照 → 候选 → 旧版回退」。各实例不同时运行，使用相同的本地 D1、KV、R2 数据和真实 Pages 路由；每次通过登录页建立新会话。旧版建目录、上传已知字节，分别创建有密码、无密码的分享；候选通过原链接下载并核对 SHA-256，新写入一个文件并修改测试设置；切回旧版后复核两个时期的文件、权限、目录、设置，并还原设置。跨版本原生 R2 分片在单独的 Workerd 沙箱中检查：保留首片，旧到新、新到旧各完成一次，对账并清理。整个脚本不接受目标站点 URL，也不改 Git 分支。

同时检查：

- 旧的收件、回收站、传输、设置别名；未登录设置书签登录后保留定位。触控、键盘和浏览器前进后退在同一管理文档内工作。
- 收件访客的 fragment 不出现在 HTTP URL / Referer。收件、Vault 不缓存、不允许嵌入；预览保留自己的受限嵌入策略。Vault 加密数据的备份恢复与新浏览器解锁另用[恢复演练](release-recovery.md)。
- 同一数据量、同一浏览器与角色，按桌面／窄屏、浅色／深色比较请求数、接口分布和文件可操作时间。对照与候选从各自新启动、预热步骤相同的 Pages 进程开始测量，候选测量在新写入前完成；使用中位数，不把单次冷启动或本地响应时间当作生产速度。每轮目录包含截图；首次可见文件行在浏览器渲染帧内打点，避免把驱动轮询时间算作页面耗时；文件样本还附文档响应结束与列表／目录读取结束时刻。最终 `summary.json` 只记提交、环境、测试结论、合成样本摘要和测量，不记录登录状态或签名地址。失败时只有 `incomplete.json`，不能作为通过凭据。

## 托管 Preview 不能由本地结果代替

1. 从候选 SHA 的 Cloudflare Pages 检查取得**该次不可变的 Preview URL**并核对构建 SHA。分支别名会移动；GitHub CI 绿、Cloudflare 构建成功，均不证明业务通过。
2. 先用 Preview 的只读入口检查访问机制，再由资源负责人核对 D1、KV 和受影响提供方的绑定确实属于独立测试资源、可安全写入。保护页返回 403（例如 `PREVIEW_AUTH_NOT_CONFIGURED`）、没有可用测试登录、无法证实绑定隔离时，停止远端写入，记“待验”，不借生产账号、文件或绑定代替。
3. 用管理员、允许访客上传、私有站点未登录三种模式，在同一候选上重跑分类、设置、上传和旧链接主链。保存提交/部署、角色、响应码、独立业务回读/摘要和测试数据清理结果；不保存 Cookie、令牌、签名链接或主密码。服务端过滤覆盖跨目录、跨页、回收站排除，以及适用的 D1/KV 路径。
4. 在隔离测试环境排空可确认的写入，记录结果未知的任务，不重发、不用删除替代对账；将前端与 Functions 一起切换回旧版，保持**同一套测试数据**，核对两代客户端可读的新旧文件、旧链接权限和设置。代码回退不撤销已完成的写入。生产备份和实际发布另行处理。

复验记录按一行一个角色／用例交接，不把不同环境的结果合并填写：

| 提交 / 部署编号 | 环境与绑定类型 | 角色、操作、测试编号 | 接口与响应码 | 独立回读（字节数 / SHA-256 / 生效策略） | 清理及回退 | 通过 / 失败 / 待验、证据 |
| --- | --- | --- | --- | --- | --- | --- |
| 填实际值 | 本地 / 托管 Preview / 外部提供方 | 仅填合成测试编号 | 不含凭据或签名 query | 填实际值，不以“接口 200”替代回读 | 已核对 / 待核对 | 结果、原因、报告位置 |

每个必测项分别标记「本地真实 Functions/模拟绑定」「托管 Preview/测试绑定」「真实供应商」；标明通过、失败或待验。有不明写入、越权、重复发布、设置覆盖、断链或必测环境缺失时，不判定可以上线。更多提供方、断线和混合版本用例见[上传验收](upload-acceptance.md)。
