# 架构守卫

使用现有开发依赖中锁定的 TypeScript 解析语法树。检查独立于普通类型检查，不打包、无生产依赖，不连接站点或存储商。CI 继续运行原有的类型、静态和浏览器测试。

```sh
npm ci
npm run test:architecture
npm run check:architecture
```

## 第一批规则

| 规则 | 阻止的变更 | 推荐处理 |
| --- | --- | --- |
| `dependency-cycle` | 向静态可解析的本地模块循环增加依赖边。 | 把共享数据契约放到中立模块，保持依赖单向。 |
| `core-strict-bypass` | 关闭严格检查、移除首批核心文件、用大范围类型忽略绕过门禁。 | 修正数据契约；既有逐条、说明原因的类型例外规则仍适用。 |
| `route-credential-verification` | 路由新写一套原始凭据验证，而不是调用已有鉴权入口。 | 复用现有认证、会话和限流工具。 |
| `sensitive-log` | 将可识别的凭据、未筛选请求/响应内容或上游异常写进日志。 | 使用允许列表的事件名和公共状态，不记录原始值。 |
| `request-timeout` / `request-retry` | 重点传输路径新增没有可识别取消信号的裸请求，或明显不设上限的请求重试。 | 复用有预算的传输工具，显式传递能取消的信号；区分可重试与结果不明。 |
| `cross-module-state` | 写入其他模块拥有的导入状态或浏览器全局模块对象。 | 通过状态所有者公开的方法更新，不修改其内部对象。 |

扫描 Pages Functions、第一方 `assets/js` 和根目录 HTML 中的可执行内联脚本；排除第三方 vendor 与生成的 Vault 渲染文件。不解析运行时计算的模块路径，也不宣称能追踪所有动态数据、判断任意重试是否安全，或取代代码评审。修改鉴权、日志或传输仍需现有定向测试。

## 遗留项只能减少

`scripts/architecture/baseline.json` 记录首次启用时的遗留项。身份由规则、相对路径和稳定指纹组成，有出现次数，不依赖行号。报告不输出源代码、日志参数或凭据；先按规则和文件定位。为修复留下的遗留项，应在同一个 PR 删除或减小对应基线条目。重复同一项也计为新增，不能靠增加基线条目放行。

仓库检查会区分 `NEW`（新增）、`REMOVE-LEGACY-ENTRY`（代码已经修掉，收紧基线）和 `BASELINE-INCREASE`（相对目标分支增加基线）。CI 有目标提交时还会比较目标分支的基线；只有目标提交尚没有基线时允许首次启用。可以本地比较：

```sh
npm run check:architecture -- --base "$(git rev-parse origin/dev)"
node scripts/check_architecture.cjs --inventory > /tmp/kvault-current-architecture.json
```

最后一条仅生成用于核对的清单，不改基线。不要直接用它覆盖已提交的基线；检测边界变化或误报应审查规则和定向测试。
