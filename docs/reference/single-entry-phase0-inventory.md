# 单入口整合：阶段 0 功能与权限清单

基线 `81c13e73047f4956866bbad51101186b1d09fd42`，Git tree
`e9c9eb113ec58965d2e1d8217e5fdf1eca53a3ad`，与 `3a6d5ad` 完全一致。
本清单记录**现在**与**计划目标**，不是已迁移功能清单。新增/删减范围先更新此清单并再次验收。
[基线复跑与测量](single-entry-phase0-baseline.md)。

## 工作区功能

| 功能 | 基线页面与模块 | 目标归属 | 权限及验收边界 |
| --- | --- | --- | --- |
| 未登录首屏、站点品牌、宣传与登录入口 | `index.html` 的 gate 与经典内联脚本；`promo.html` 独立宣传页；`branding.js` | `promo.html` 保持独立，未获工作区资格时由 `index.html` 进入 | 公开；未确认会话不得发私有读取。保留登录及回跳。基线 gate 不等于目标 promo。 |
| 登录后首页、节点状态、快捷导航 | `index.html`、`branding.js`、`app-core.js` | index → 首页 | 完整状态仅管理员；未授权访客不得收到节点、凭据或私有能力。 |
| 访客上传入口与历史 | `index.html` gate/按钮、`upload.html`、`index.js` / `index-history.js` | index → 明确标识的访客上传分区，不进入文件/设置 | 有站点认证时由访客配置决定；未配置账号也不成为管理员。同一匿名身份配额、大小、后端能力、限流由服务端执行。浏览器历史不是服务端文件清单。 |
| 文件与目录浏览、跨目录分类、搜索 | `/admin/files`、`admin-files.js` / `admin-folder-node.js`、`/api/manage/list` / `folders` | index → 文件 | 管理员。验证分页、排序、搜索、过滤、目录与 `q/folder/locate`；不能预取私有数据或为计数全量加载。跨目录分类的原有能力与计划扩展须分开验收。 |
| 文件预览/缩略图、下载/文件夹打包 | `admin-files.js`、`quick-look.js`、`download-engine.js`、`preview.html`、`/file/*`、`/thumb/*` | index → 文件；独立预览仍可直达 | 后台列表只限管理员；直链内容按文件与分享授权，受保护响应不可落入公开缓存。 |
| 文件/文件夹新建、重命名、移动与二级任务 | `admin-files.js`、`/api/manage/folders` / `files/*` / `editName/*` | index → 文件及转移任务 | 管理员。保持同后端/跨后端任务状态、目录目标、错误提示、所有权。 |
| 回收站、恢复与清理 | `/admin/trash`、`admin-files.js` / `admin.js`、`/api/manage/trash` | index → 文件二级页 | 管理员；恢复、彻底删除及重叠队列行为照旧。 |
| 分享管理：单文件、目录、组合、密码/过期、撤销 | `/admin/shares`、`admin-shares.js`、`/api/manage/share*` | index → 分享管理二级页 | 管理员管理；对外访客只能使用授权的分享。独立分享和短链行为不变。 |
| 收文件链接管理、审核接收与拒收 | `/admin/shares` 的 Collect 分区、`collect-admin.js`、`/api/manage/collect` | index → 分享管理二级页 | 管理员管理，按 D1 能力启用；仅审批后的对象进入对应目录。公开投递页另计。 |
| 站点外观/品牌、存储与上传、下载与缩略、访客、WebDAV 根目录 | `/admin/system` 的 `admin-settings-{brand,storage,access}.js`、`/api/manage/settings` / `webdav-root` | index → 设置分组 | 管理员。站点持久化配置与各设备本地偏好明确区分；写后独立复读，切组不拉文件列表。 |
| 会话、Passkey、API Token、D1、版本、用量、一致性 | `/admin/system`、`admin.js` / `passkey.js`、`admin-settings-access.js`、`/api/auth/*`、`/api/admin/*`、`/api/manage/*` | index → 设置相应分组 | 管理员；依赖 D1 等能力时照旧，原有要求二次认证的动作仍二次认证。检查类动作与修复/写入分开。 |
| 小文件快传、文件/目录上传、目标目录选择 | `index.html` 的上传入口、`admin-upload-ui.js`、`upload.html` 的 `index.js`、`upload-engine.js`、`POST /upload` 及分片/管理写入接口 | index → 首页快传、文件目录上传、高级上传 | 现有管理员和访客通道分别保留；访客不得选择私有管理路径或升级到管理员分片能力。必须以实际回执核实，未知不盲重发。 |
| 高级上传：拖放、粘贴、批量、进度、历史、重试、URL 传输 | `upload.html`、`index-{dialog,history,share,thumb,url-transfer,queue-view}.js`、`/api/upload-from-url` | index → 高级上传及全局任务界面 | 遵循原有角色和存储能力；URL 传输、分片和策略检查保持原样。历史按浏览器保存，不冒充全盘列表。 |
| 传输中心：上传/下载/转移、通知、暂停/取消/恢复 | `/admin/transfers`、`transfer-center.js` / `transfer-records.js`，各文档各任务桥接 | index → 全局表面与传输分区 | 任务拥有者才可控制；观察者不能接管，切分区不中断，取消不自动复活。独立内容页不能因此跨越安全边界。 |
| Airdrop 的发送/接收、扫码、取件、配额和开关 | 首页内联 Airdrop、`upload.html` + `airdrop.js`、后台 `admin-airdrop.js`、`/api/airdrop/*` | index → Airdrop 界面和设置；阶段 3 仅统一等价处，阶段 5 处理差异 | 发起按站点配置、角色与配额；房间收发凭据保持不同权限，按配置决定组件开放；不可因整合获取管理授权。 |
| Show 发布管理 | `admin.html`、`/api/manage/show` | index → 原管理功能相应分区 | 管理员发布/撤回；公开浏览文档保持独立。 |

## 始终独立的页面与协议

| 基线入口 | 当前作用、计划归属和权限 |
| --- | --- |
| `promo.html` | 宣传/未登录首屏；始终是独立公开文档。 |
| `login.html` | 密码/Passkey 登录与安全回跳；独立文档，会话由服务端签发。 |
| `share.html`、`/s/:slug` | 分享容器、短链、密码/过期/权限；独立文档及短链 Function，不接入私有工作台路由。 |
| `collect.html` | 受邀投递，校验 link、限额/过期/私有存储；独立文档，不授予云盘浏览权。 |
| `preview.html` | 文件预览，跟随文件/分享授权与既有安全头；独立文档。 |
| `vault.html` | 密码库，站点会话与主密码解锁相互独立；本次不改加密、同步和恢复。 |
| `show.html`、`gallery.html` | 独立公开 Show；gallery 旧书签保持原转向。 |
| `paste.html`、`collect-admin.html` | 旧入口保留既有功能/跳转；私有收件管理目标由阶段 4 兼容映射，非放宽权限。 |
| `webdav.html`、`/dav/*` | 独立入口说明及 WebDAV 原有鉴权与协议；不拦截到 SPA。 |
| `index2.html` | 现有独立备用主页，不是新工作台主入口；未核对外部使用前不退役、不删。 |
| `/api/v1/*`、`/mcp/*` | 既有 Bearer + scope/令牌语义，非工作台页面；不改协议。 |

`admin.html`、`upload.html` 在阶段 3 保持原有文档，阶段 4 才退役物理文件。
`/admin/*` 保留对应深链；`/upload` 的 GET/HEAD 为页面，POST 是上传；保留 `q/folder/locate/retry/airdrop`、
登录回跳、刷新与前进后退。新的未知入口不能兜底成错误的 200 HTML。不要用网页可见性代替 API 的权限控制。
