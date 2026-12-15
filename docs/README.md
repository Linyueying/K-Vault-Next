# 文档导航

K-Vault-Next 的完整文档索引，按使用场景快速定位：

| 我想…… | 去这里 |
| :--- | :--- |
| 5 分钟部署一个站点 | [`README.md`](../README.md)（[English](../README-EN.md)） |
| 设置版本标记、升级或恢复生产站点 | [Pages 部署与恢复手册](guides/pages-deployment.md) |
| 验收发布候选版或演练备份恢复 | [发布验收与备份恢复演练](guides/release-recovery.md) |
| 评估跨实例认证保护或配置 WAF 限流 | [密码认证防护](guides/auth-rate-limiting.md) |
| 查阅全部环境变量 | [`.env.example`](../.env.example) |
| 配置 7 大存储后端 / 排查 R2 绑定 | [`guides/storage-backends.md`](guides/storage-backends.md) |
| 核对存储后端分片、Range、上传流、续传与清理能力 | [七种存储后端的能力契约](reference/storage-capabilities.md) |
| 迁移或上线 Cloudflare D1 数据库 | [`guides/d1-migration-checklist.md`](guides/d1-migration-checklist.md) |
| 了解系统整体架构与目录说明 | [`reference/architecture.md`](reference/architecture.md) |
| 确认模块边界、开发约束和验收标准 | [架构设计规范](../architecture-design-spec.md) |
| 定位架构检查失败或缩减遗留基线 | [架构守卫](reference/architecture-guard.md) |
| 接入 REST API v1 / MCP Agent / CLI | [`reference/agent-integration.md`](reference/agent-integration.md) + [`reference/openapi.yaml`](reference/openapi.yaml) |
| 验收上传、核对未知回执或演练版本回退 | [上传验收与回退手册](guides/upload-acceptance.md) |
| 运行存储后端集成探针，区分本地替身和真实验收 | [存储后端集成验证](guides/provider-integration.md) |
| 了解大文件分片、配额与缓存机制 | [`reference/upload-download-optimization.md`](reference/upload-download-optimization.md) |
| 同条件复测列表、首字节、后台 LCP 与传输内存 | [本地性能基线与资源预算](reference/performance-budget.md) |
| 查找在线预览支持的文件类型和限制 | [文件在线预览](guides/file-preview.md) |
| 修改界面、查找现有组件与验收交互 | [前端设计规范](../design.md) |
| 本地开发、运行校验与参与贡献 | [`development.md`](development.md) + [`scripts/verify/README.md`](../scripts/verify/README.md) |

---

## 目录结构

### 配置与运维 `guides/`
- [`pages-deployment.md`](guides/pages-deployment.md) — 生产/预览分支、无需构建的默认配置、可选版本标记与回退
- [`storage-backends.md`](guides/storage-backends.md) — Telegram / R2（含绑定排障）/ S3 / Discord / HuggingFace / WebDAV / GitHub 七种后端逐步配置指南
- [`d1-migration-checklist.md`](guides/d1-migration-checklist.md) — 旧实例升级、KV / D1 分工、验收与异常恢复

### 技术参考 `reference/`
- [`architecture.md`](reference/architecture.md) — 项目定位、页面与后端模块、数据层（KV / R2 / D1）、缩略图与安全设计
- [核心数据契约](reference/core-contracts.md) — 公共 JSDoc 类型、内部结果分支和错误码边界
- [`agent-integration.md`](reference/agent-integration.md) — API Token、权限 Scope、原生 MCP 端点与 CLI 工具接入说明
- [`openapi.yaml`](reference/openapi.yaml) — OpenAPI 3 机器可读接口规范
- [`upload-download-optimization.md`](reference/upload-download-optimization.md) — 分片可重入状态机、内存安全边界、原子配额与边缘缓存设计

### 工程开发
- [`development.md`](development.md) — 本地 `wrangler` 调试、设计系统约束、`npm run check` 守卫与分支协作规范
