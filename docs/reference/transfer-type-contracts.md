# 核心传输类型契约（JSDoc 阶段 3）

这些契约描述已有行为；不是新的协议、迁移或部署开关。

| 边界 | 依据 | 不可混淆的含义 |
| --- | --- | --- |
| 上传与完成 | [complete 路由](../../functions/api/chunked-upload/complete.js)、[校验与回执](../../functions/utils/upload-completion/contract.js) | 持久回执的 `partNumber` 从 1 开始，给客户端的 `missingChunks` 从 0 开始；少回执/摘要不匹配不等于可以发布文件。准备函数可能直接返回终止流程的 HTTP 响应（错误、冲突、已完成重放），只有准备产物才继续登记。 |
| R2 | [原生完成](../../functions/utils/upload-completion/native-r2.js)、[读取](../../functions/utils/file-delivery/r2.js) | 原生分片的 ETag、对象的 ETag、持久完成回执是不同证据。合并响应丢失时保留恢复材料；原生读取可区分正常范围、越界、暂时不可读。 |
| S3 | [原生分片](../../functions/utils/s3-native-upload.js)、[发布](../../functions/utils/upload-completion/native-s3.js) | 对照远端已上传分片和本地回执；版本 ID 可空。确认对象并不自动意味着已恢复原登记；错误分支不携带可发布对象键。读取使用 S3 自己的 HEAD/Range 语义。 |
| Telegram | [清单写入](../../functions/utils/upload-completion/telegram-manifest.js)、[虚拟分片读取](../../functions/utils/file-delivery/telegram-chunks.js) | D1 中的 etag 是编码后的消息定位信息，不是 S3/R2 的对象 ETag。清单使用从 0 开始的序号；旧回执可缺大小，末片按总长度校验。虚拟文件发布不重新下载各片。 |
| 公共下载边界 | [入口](../../functions/file/%5B%5Bpath%5D%5D.js)、[HTTP 条件与范围](../../functions/utils/file-delivery/conditions.js)、[响应](../../functions/utils/file-delivery/responses.js) | 三种后端都交付 HTTP Response，不保证成功或带 body。未给定长度时后缀/开放区间不能当成已解析的字节偏移；已知长度时无效请求、明确越界和有效闭区间应分别处理。HEAD 不应取代 GET 或破坏权限、缓存与取消边界。 |

[共享字段](../../functions/utils/core-contracts.js)不把历史文件元数据当成已验证清单；[模拟协议断言](../../types/transfer-contracts.test.d.ts)从实现导出推导类型，随 `npm run check:types` 检查。严格根另由 `npm run check:types:core` 验证，不代表被导入的全部旧实现或真实云服务已验证。

在基准 `3ba55a6` 上，未过滤的严格检查得到 187 条间接诊断：`runtime-config.js` 119 条（隐式参数 111、属性 5、动态索引 3），`schema.js` 65 条（隐式参数 35、动态索引 11、空值/赋值/属性/迭代 19），`public-request-limits.js` 3 条（隐式参数 2、迭代器可能为空 1）。这不是三个存储后端各自的错误数。重算用 `tsc --noEmit -p tsconfig.core.json`；不要删旧根、放宽配置或重置架构基线来减少数字。
