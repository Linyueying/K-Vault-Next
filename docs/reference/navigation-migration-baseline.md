# 导航改版：阶段 0 验收基线

**对照版本：** `ecabb4eb54edd9b3c1420514a19972ef730f88a6`。前端和 Functions 取自同一次检出；没有代理、拦截或替换业务响应。环境为 Node 22、Wrangler 4.98.0 的本地 Pages/workerd、一次性 D1/KV/R2，以及 Chromium 153。这不是托管 Preview 或外部供应商验收。

## 可复跑的业务证据

| 验证 | 原版本结果 |
| --- | --- |
| 角色与首页 | 使用登录表单建立真实管理员会话；管理员的 `auth/check`、`status` 均返回 200，状态含可用 R2。私有站点未登录者 `auth/check` 返回未登录、`status` 返回 401，不收到管理列表；允许访客上传时仍不能读取管理列表。 |
| 当前目录上传 | 在文件区新建 `nav-baseline`，通过弹窗原控件将 `nav-baseline.txt` 写到该目录。管理端 `upload/options` 提供 R2，`POST /api/manage/upload/direct` 返回 200 和文件标识；新请求读到同一文件、目录和大小。 |
| 下载与旧链接 | 原生下载的 50 字节与输入逐字节相等。创建受保护短链 `nav-baseline-share` 后，匿名直链和无密码分享信息均为 401；旧 `/s/:slug` 返回 302，经分享落地页输入约定的测试密码后再次点击下载，文件摘要仍为 `9c00d43f078e444dce5e804178391c44927d9ff833b1f38d2d34f24d30536b7c`。 |
| 恢复演练夹具 | 导航基线与原发布恢复演练共用一个仅监听环回的 Wrangler 启停器。离线恢复演练仍验证 D1 权威状态、旧短链、空目录及新 Chromium 会话解锁 Vault。 |

## 请求和操作基线

冷浏览器上下文，每次访问单独计数；管理员只带该站点的会话 Cookie，不复用文件数据、浏览器存储或缓存。页面请求统计截至网络空闲 500ms，独立的结果回读不计入。每种宽度和主题仅采一个文件页可用时间样本，从发起浏览器导航计到已上传的目标文件行可见；**不是 LCP，也不是生产延迟预算**。

| 操作 | 原版本 |
| --- | --- |
| 首页 | 管理员、私有站点未登录、允许上传的访客：首页各发 3 个 API 请求，为 `auth/check`、`site-branding`、`status`；未请求管理列表。 |
| 直开设置 | 10 个 API 请求，其中包括文件列表、目录、令牌、Passkey、WebDAV 根目录以及版本检查。 |
| 直开测试目录 | 5 个 API 请求，其中 `manage/list`、`manage/folders` 各 1 次。 |
| 首页 → 测试目录 | 点击文件入口，再点击目录，共 2 次；以测试文件行实际出现作为结束。 |

桌面 1100×800（浅／深）文件行可用时间单次记录为 1429／1087ms，窄屏 360×800 为 627／519ms。全部 20 组页面／角色／视口截图验证使用桌面 Chromium 模拟视口，不代表移动真机。具体标识、每条路径的请求次数、文件行可用毫秒数及分角色截图由运行产生；截图和测试数据库不入库。阶段 4 应在同一套测试数据和工具链下对照候选，不能由单个样本推出提速结论。

## 重跑

在带有本验收脚本的检出中，用 Node 22 安装锁定的开发依赖和 Chromium，然后指定要测的原版本。以下操作只创建本地 detached worktree 和一次性测试绑定，不创建或更新分支，也不需要 Cloudflare 账户。

```sh
npm ci
node node_modules/playwright-core/cli.js install chromium
base="$(mktemp -d)"
git worktree add --detach "$base" ecabb4eb54edd9b3c1420514a19972ef730f88a6
KVAULT_WRANGLER_CLI="$PWD/node_modules/wrangler/bin/wrangler.js" \
  node scripts/verify/navigation-baseline.mjs "$base" "$(mktemp -d)"
git worktree remove "$base"
```

已有兼容 Chromium 时可用 `CHROME_PATH` 指向其可执行文件，不必再下载浏览器。输出目录只保留 `baseline.json` 和截图，不保留密码、Cookie、验证码或带凭据的 URL。单机的 KV/D1/R2 在退出时删除；需跨版本验证时，在同一个 `withNavigationFixture` 里顺序启动旧版与候选，组件同时切换，绑定目录不变。
