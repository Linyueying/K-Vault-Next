# Legacy DOM Fixtures

这两份 gzip 数据是旧组件的原始页面输入，不是可以发布的工作台页面。原始文档来自
`f5f63efd8774dc3ce4e64a2082301aade3926620`，逻辑文件名仅用于保留的旧回归：

| 逻辑名称 | 字节 | 原始 SHA-256 |
| --- | ---: | --- |
| admin.html | 220706 | 6bf19dcb8750709db7365d1a7322231dcb8cc65044272e8e5dfcca9751d5c06a |
| upload.html | 95001 | a895a8d719e224ac3442d8f4d89fb223bf822114934bb70a8a98c6d18db38c20 |

本地 Node 读取器会解压并核对长度和 SHA-256。不要把它们放回根目录、assets、
浏览器模块、Pages Functions 或部署脚本。当前原生页面用真实 `index.html` 验证，
不会从这里还原、拼装或加载旧 Vue 应用。移除或损坏样本应使指定的历史回归失败。
