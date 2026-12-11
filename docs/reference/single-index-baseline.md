# 单 index 迁移：原版本的对照数据

原版本 `4488978a59435ddbfb63240e237b8652cf3c62e1`。前端与 Functions 取自同次检出；真实登录、列表、上传和下载请求均不拦截。Node 22、Wrangler 本地 Pages/workerd、一次性 D1／KV／R2、Chromium 153.0.8010.0。没有访问生产数据、托管 Preview 或外部服务。

## 现有入口与数据边界

原树共有 **15 个**根目录 HTML，不是只数待删除的 14 个。必须保持如下客户路径：

| 原页面（含 .html 和无扩展名入口） | 语义与边界 |
| --- | --- |
| index | 首页；保留 `/?airdrop=` 等参数。|
| admin | 管理工作区；`/admin/files` 的目录／搜索／定位，分享和收件标签、回收站、传输、设置、storage/access 旧入口；先确认身份。|
| upload | 高级上传；`GET/HEAD /upload` 给页面，`POST /upload` 继续处理文件。|
| login、webdav | 登录后返回原站内地址；服务说明界面不接管 WebDAV 协议。|
| share | 单文件和合集的原分享落地页。`/s/:slug` 仍先走短链解析。|
| collect、collect-admin | 访客收件的秘密 fragment 不上行；管理旧入口只转发允许的目录字段至 `/admin/shares?tab=collect`。|
| preview、vault、paste | 预览可按原策略嵌入；Vault 使用原严格策略并保留锁定／同步；paste 将原 query、hash 跳转至 Vault。|
| show、gallery、promo、index2 | Show、旧展廊到 Show、独立宣传样式和备用首页／投送。|

## 阶段 0 实测

- 使用原页面登录，在文件区新建 `nav-baseline`，由原目录上传弹窗写入 50 字节 `nav-baseline.txt`。刷新后独立读回目录、文件、大小。原生下载与输入逐字节相等。新建测试密码短链，访客裸直链、未提供密码的分享信息均为 401；通过旧短链提交测试密码后浏览器下载仍是同一文件。SHA-256：`9c00d43f078e444dce5e804178391c44927d9ff833b1f38d2d34f24d30536b7c`。
- 管理员、私有站点未登录者、允许上传的访客：首页均仅调用 `auth/check`、`site-branding`、`status` 各一次。访客不读取管理列表，允许上传不授予管理权限。
- 设置直开只调用 `auth/check`、`status` 各一次，不读文件列表。直开测试目录时共有五个 API 请求，其中列表／目录各一次；首页到测试文件夹两次点击。
- 冷浏览器、关闭前等待网络空闲，从导航至第一帧可操作目标行可见的单次样本：

| 视口、主题 | 首页（管理员，请求总数） | 设置（请求总数） | 测试目录（请求总数） | 目标行可见 |
| --- | ---: | ---: | ---: | ---: |
| 1100×800 浅色 | 22 | 44 | 48 | 458 ms |
| 1100×800 深色 | 22 | 44 | 48 | 386 ms |
| 360×800 浅色 | 21 | 43 | 47 | 477 ms |
| 360×800 深色 | 21 | 43 | 47 | 444 ms |

四种视口／主题 × 五种角色或页面场景共 20 张实拍。单样本不代表生产延迟或提速幅度。运行会生成截图及含合成文件标识和各页详细请求的 `baseline.json`，不提交 Cookie、访问口令、数据库或截图。

## 重跑

使用带有 [导航基线工具](../../scripts/verify/navigation-baseline.mjs) 的检出，按[原工具说明](navigation-migration-baseline.md#重跑)准备 Node 22、锁定版本的 Wrangler、Chromium 与 Playwright；指定原提交的干净检出和输出路径：

```sh
node scripts/verify/navigation-baseline.mjs /path/to/checkout-at-4488978 /tmp/single-index-baseline
```

托管 Preview + 专用测试绑定、真实受影响供应商账号、线上部署/回退均不在此阶段实测范围；本地就绪不能替代这些验收。
