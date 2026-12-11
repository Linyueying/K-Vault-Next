# 单入口整合：命名与迁移残留的审核范围

本项只改工作区模块名与确实退出使用的迁移工具，不合并到阶段 4 切换、不变更
用户 URL 或管理员权限。集成后的阶段 4 是本项验收基线，本地预案不代表已发布。

## 命名原则

| 项目 | 决定 | 理由 |
| --- | --- | --- |
| `assets/js/workspace/admin.js`、`admin-template.js` | 目标名为 `management.js`、`management-template.js` | 同一个工作区挂载负责文件、分享与收件、回收站、传输和设置，不是另一个 admin 文档。模块位置与含义变，路由分组、挂载方法、管理鉴权、视图状态与存储 API 不变。 |
| `/assets/js/admin.js`、`admin-settings-*.js`、`admin-files.js`、`admin-upload-ui.js`、`admin-shares.js` 等经典模块 | 保留 | 新工作区挂载仍显式按现有顺序加载；这些模块仍负责管理员能力。历史文档或浏览器标签可能继续请求已有公开静态路径，无充足理由改其 URL。 |
| `admin-deployment-version.js`、`/assets/css/admin.css` 等现行动态子模块和样式 | 保留 | 主模块动态导入版本面板，管理挂载按需装载样式；不是迁移副本。 |
| `data-section`、`data-workspace-view`、`KVaultAdminWorkspace` 等已用协议 | 保留 | DOM、样式、自动化和经典启动器仍引用；内部文件改名不是重新挂载或重写协议的理由。 |
| `/admin/*`、`/admin.html`、`/upload`、`/upload.html`、`/collect-admin.html` 等 | 保留 | 这是对外旧入口和方法契约，不是代码残留。收件管理仍转到管理员路径，旧上传 POST 不经过静态入口。 |

只改新入口引用；不要在应用里为了兼容再加载一份 JavaScript。若阶段 3/4 的旧版壳
已可保存在浏览器中，旧模块 URL 仍可能被懒加载，不能凭“仓库里没有当前 import”删掉。
在确认为纯静态承载且经托管 Preview 实测后，可对这两个**精确资产路径**采用
[Pages 同源 200 静态代理](https://developers.cloudflare.com/pages/configuration/redirects/#proxying)，
保留单次请求与原 MIME，不增加新入口模组负担；不能用 30x、JS shim、全局路径兜底或
放宽权限来代替。若托管环境不支持，保留旧物理路径再单独评估，不先移除它。

## 残留判断

- `scripts/generate-workspace-admin-template.mjs` 是从并存的 `admin.html` 单向抽取的阶段 3
  工具。阶段 4 退役物理 `admin.html` 后，先确认模板已经成为唯一手工编辑源，且脚本没有
  在 CI、开发文档、校验或回退命令中被调用，才允许在独立提交退休。旧阶段的原始复跑方式
  保持在各自的历史提交中，不能换掉已取证的基线。
- `scripts/verify/admin-dock.mjs`、`sync-status.mjs`、`folder-ops.mjs`、
  `airdrop-ui.mjs`、`tg-chunked-ratelimit.mjs` 等保护真实功能，不因年代久或请求旧地址删除。
  若静态测试夹具直接读取退役文件，修正夹具或迁到隔离 Pages；
  保留原断言、认证条件和旧路径覆盖，不能跳过。
- `collect-admin-redirect.js`、`gallery.html`、`paste.html` 是受支持的独立旧入口，
  `/admin/*` 的服务端兼容映射也是现有契约。按已知源码引用和公开书签处理，
  不能把没有外部遥测当成没有外部调用。
- 若同一检索既命中历史阶段审计记录又命中当前可执行代码，分别判断；历史证据不回写。
  未证明无依赖的项目保留，不做“清单顺手删”。

## 阶段 5 精确验收

- 逐项对照集成后的阶段 4：改名前后模块内容等价，动的只有加载路径、
  兼容映射及测试引用；无新的模块请求、挂载/卸载或浏览器文档导航。
- 校验新旧资产 GET/HEAD、ETag/缓存、MIME、查询串及没有 `Location` 跳转；
  静态兼容不能错误返回 SPA HTML。另检查不存在的路径仍按阶段 4 处理。
- 检查老壳仍在浏览器内时首次打开管理区、更新后经旧书签登录回跳；
  桌面和窄屏、深浅主题、不增加认证前的私有请求。运行完整 CI 及隔离 Preview 实测，
  二审后再决定是否推广。

### 生成器单独退役

`admin.html` 物理文件已在阶段 4 退役。旧生成器未被 CI、发布流程、静态门禁或
当前实测脚本调用，因此以独立提交移除。Vue 编译、样式完整性和图标覆盖继续
读实际工作区模块导出的模板；模板字符串与退役前逐字节相同。旧阶段的生成
方法仍可在当时的 Git 提交中复跑。

### 本地候选证据

以阶段 4 本地候选 `585277f` 为对照，使用相同 Wrangler Pages、Chromium 与
隔离 D1/KV/R2，真实进入 `/admin/files`。两个精确旧名与两个新名的 GET/HEAD 均
返回 JavaScript 200、`no-cache`、一致 ETag，GET 字节相同，没有浏览器重定向。
不相关静态路径响应未变。匿名管理列表仍为 401，旧管理书签在登录前未请求管理模块
或数据，登录后恢复旧地址与查询参数。

1100/360 px 与浅/深色交叉四组：新壳、保留旧壳、同时保留旧壳和旧适配器，
均只请求与改名前相同的 6 个工作区模块（比较归一化文件名），键盘或指针进入
设置时浏览器文档保持不变。同步校验的视图模板、资源顺序和图标来源与改名前
一致。以上是本地功能证据，不表示托管 Preview、全量 CI、真实云后端或二审已通过。
集成到最终阶段 4 基线后应复跑。

用阶段 0 同一套 Playwright、Chromium 和 Wrangler 工具对最终两棵本地树复查：

```bash
node scripts/verify/phase5-management-names.mjs <改名后工作树> <改名前工作树>
```
