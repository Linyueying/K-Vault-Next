# 原生文件专项：兼容性与验收边界

## 旧功能对照

- **收藏**：用原管理端 toggle 接口写入，按服务端返回的同一个键和布尔状态确认，不先乐观反转。
  原版会在未设置筛选时自动读全部分页再本地筛。本版对原生显式作用域使用
  `GET /api/manage/list?view=browser&scope=folder&folder=docs&favorite=1`；也支持 `scope=all`。
  使用同一 D1/KV 状态、相同有界游标。空且还有游标不等于没有收藏；存储不可读以请求失败报告。
- **Telegram → R2 存储迁移**：原写接口允许 D1 中的 `telegram` / `kv` 两类；迁移保留原链接并记录 Telegram
  源副本的回收结果。新按钮只取决于管理员 scoped list 的 `r2MoveSource:true`。
  它来自实际 D1 行和既有 Telegram 一致性定位验证，不靠 KV 标签、猜出的前缀或文件名。
  旧 `kv` 要有明确合法的 Telegram 定位/分片；普通旧 Telegram 只有真实完整的历史键可以沿用。
  这不是实时连通性保证；不新增向浏览器投影定位明细。
  用户确认后先 GET `/api/manage/upload/options` 核实 R2 配置，再 POST 原迁移接口。
  只在收到有效且递增的步骤收据后继续，切页、覆盖、未知回执和超过单次 64 步上限均不发送余下步骤。
  未知结果须重新读取核对，之前的会话和确认不会自动重放。不自行清理源副本、推测进度或写入存储节点。
- **文件和目录混选**：以真实可操作行和真实目录树为唯一依据；去重、折叠子目录以及被选目录中独立勾选的子文件。
  一次确认后按顺序发送既有回收接口，每项以自己的可信返回为准。
  目录 pending 时把结果留给原生回收站核对并继续同一任务，余项未提交；无效回执同样停下。
  目录/文件的新位置由另一个原生整理模块负责。复制/下载通过原生 Files 的已有受保护链接逻辑与调度器，不在专项模块另造协议。

## 接入契约（不挂第二个应用）

`useFileSpecialties(workspace,{mayFile,mayFolder,refresh,readReady,mayWrite,openTrash,fileSelected,toggleFile,clearFiles,moveSelected,copySelected,downloadSelected})`
返回 `toolbar()`、`selection(rowOrPath,'file'|'folder')`、`fileActions(row)`、`render()`、`toggle(rowOrPath,kind)`。
`fileSelected/toggleFile/clearFiles` 三个一起传入，保留原 Files 的选择 Map 为合集和批量操作共有的文件选择。
`moveSelected` 接已折叠的 `{kind:'file',row}` / `{kind:'folder',path}` 数组；
`copySelected` 和 `downloadSelected` 接经核对的当前文件行。
`readReady` 是独立重新读取真实列表完毕的信号，不以“框已关闭”或“请求已返回”替代。
不要向回执临时行提供写按钮，不用目录路径离开当前界面后的一次陈旧渲染授权写入。

## 已验证及仍需标注的边界

定向 18 项包括真实本地 D1 SQLite 的 scoped 分页/资格投影、KV 稀疏页/不可用、原迁移后端模拟供应商、
新控制器回执与中断、重复混选和共享状态适配。不代表完整单入口浏览器验证，
也不代表真实供应商连通或远端 CI。全集成为调用方负责的批量移动、复制和下载挂接提供可复用接口；
专项模块不修改 Files 视图或遗留管理入口。
