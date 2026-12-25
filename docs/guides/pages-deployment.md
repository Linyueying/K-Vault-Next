# Cloudflare Pages 部署、升级与恢复

新装先按 [README 的快速部署](../../README.md#快速部署)配置 Pages、绑定和管理员凭据。本页说明生产与预览的区别、可选版本标记，以及已有站点如何升级和恢复。

## 选分支与发布设置

生产项目的 **Production branch** 推荐设为上游发布分支 `main`；在 GitHub 上默认打开的分支不等于生产分支。如果 Fork 只复制了默认分支，先把上游 `main` 同步到自己的 Fork，再设置生产分支。`dev` 用于开发和预览，预览使用独立的 D1、KV、测试存储和凭据，不接生产资源。要核对某个发布版本，请查看 [GitHub Releases](https://github.com/Linyueying/K-Vault-Next/releases) 和实际部署的提交，不把 `dev` 的新功能当成已经发版。

| Pages 设置 | 默认：直接发布 | 可选：后台识别 Git 部署版本 |
| --- | --- | --- |
| Framework preset | `None` | `None` |
| Root directory | 仓库根目录 | 仓库根目录 |
| Build command | 留空 | `npm run build` |
| Build output directory | 发布仓库根目录；要求填写时用 `.` | `.` |

两种方式发布的都是仓库根目录，包括静态页与 Pages Functions，不使用 `dist/`。参见 [Cloudflare Pages 构建设置](https://developers.cloudflare.com/pages/configuration/build-configuration/)。

可选命令只调用 [版本标记脚本](../../scripts/stamp-deployment-version.mjs)，读取 Cloudflare Git 构建提供的 `CF_PAGES_BRANCH` 和 `CF_PAGES_COMMIT_SHA`，不需要额外绑定或 GitHub Token。部署包含此功能的代码后，后台「系统设置 → 版本更新」只对比同频道的上游分支（`main` 对 `main`，`dev` 对 `dev`）；没有标记时显示未知，非这两个分支不支持对比。不影响上传下载。使用 CLI 直接上传时没有该 Git 构建标记；不要拿标签名或前端显示的版本号代替实际提交。更新检查是只读提示，不会自动合并、发布或迁移。

## 必需的运行时绑定

所有实际运行的 Pages 部署均须绑定 D1 数据库（`DB`）和 KV 命名空间（`img_url`），生产与预览分别配置，预览不要复用生产资源。登录前即可出现站点配置指引；任一缺少或类型错误时，所有业务请求返回 HTTP 503，API 使用 `REQUIRED_BINDINGS_MISSING` 及 `missingBindings`。绑定存在但 D1 尚未接管、库身份不匹配或服务暂不可用时，普通业务返回 HTTP 503、`D1_UNAVAILABLE`，不是缺绑定。管理员仍可登录和使用已鉴权的诊断与接管流程。

在 Pages 项目 **设置 → 绑定** 选择已有或专门创建的资源，绑定名称须完全一致，随后重新部署。Git 集成构建成功不代表运行时绑定已正确配置；不能用同名文本变量替代绑定。在 Pages 配置中选择 Functions **Fail closed**，这样额度耗尽时不会绕过 Functions 回落到静态文件。静态 `/assets/*` 无业务数据，可以继续提供。参见 [Cloudflare Pages 绑定](https://developers.cloudflare.com/pages/functions/bindings/) 与 [路由和额度耗尽行为](https://developers.cloudflare.com/pages/functions/routing/)。

仓库中的 `wrangler.toml` 是本地开发示例，不设置 `pages_build_output_dir`，避免覆盖 Pages 控制台的资源配置。需要改为 Wrangler 部署配置时，先核对现存资源的配置和生产、预览环境的独立性，再配置两类绑定；生产配置文件启用后将作为绑定配置真源。参见 [Pages Wrangler 配置](https://developers.cloudflare.com/pages/functions/wrangler-configuration/)。使用原生 R2 时，可按 [R2 绑定排障](storage-backends.md#r2-绑定排障) 用本地检查器只读校验已有 JSONC 或创建新候选。它不会覆盖、替换真实配置，也不能验证 Dashboard 实际绑定或发布结果。

## 升级已有站点

1. 记录生产项目、部署提交、原始 D1/KV/存储绑定与备份时间，不记录密钥。阅读目标版本发布说明；在隔离预览按实际使用的存储和功能完成一次上传、下载、旧链接访问和管理员登录。
2. 若涉及 D1 接管、建表或已存在的业务数据，先按 [D1 迁移清单](d1-migration-checklist.md)区分纯 KV、历史双绑定和已接管实例，准备可用备份或恢复点。等待在途上传或转存结束；待确认回执不要自动重发。
3. 在自己的 Fork 同步同频道分支。若与上游分歧，先审查自有改动，不强行覆盖。由 Pages Git 集成部署，随后在 **Deployments** 核对目标提交和成功状态。只有确有迁移要求时，才按清单操作；升级代码与接管数据是两步。
4. 用已知测试文件和旧链接做最小验收，再核对目录、回收、权限以及实际启用的功能。未确认数据完整前保留原绑定及旧 KV 副本。真实后端和回执核对见 [上传验收与回退手册](upload-acceptance.md)。

## 恢复：先分清代码、绑定与数据

- **应用版本问题：** 在 Pages **Deployments** 选择保留的、曾成功部署的生产版本，并按 [Cloudflare Pages 回退说明](https://developers.cloudflare.com/pages/configuration/rollbacks/)操作。预览版本不是生产回退目标。回退前确认旧代码兼容当前表结构和最近写入；无法确认时先暂停写入、在隔离环境验证，不能只看旧页面是否能打开。
- **绑定连接错误：** 比对记录，恢复原绑定并重新部署，再核对管理员登录、旧数据和文件下载；不要临时接空库、解绑 KV，或删除迁移标记来掩盖异常。
- **数据恢复：** 应用代码回退不会还原 D1 表、KV 键或物理存储对象。先停写，按 [D1 异常恢复说明](d1-migration-checklist.md#旧-kv-清理与异常恢复)核对恢复点及之后的写入，再决定恢复范围。不要把恢复沙盘指向生产存储。

需要发布候选版或验证备份可恢复时，用[发布验收与备份恢复演练](release-recovery.md)记录各阶段结果。
