#!/usr/bin/env python3
"""
从 functions/utils/schema.js 生成 migrations/*.sql。

为什么要生成：Cloudflare Pages Functions 没有文件系统，读不到 .sql，
所以 DDL 必须以 JS 常量形式存在（schema.js 是唯一来源）。
但人工排查、本地 `wrangler d1 execute` 偶尔还是想要 .sql 文件 ——
于是由本脚本从 JS 生成，保证两处绝不漂移。

**不要手工编辑 migrations/*.sql**，改动请改 schema.js 后重跑本脚本。
"""
import re
import os
import textwrap

# 自定位到仓库根：不要写死绝对路径，否则仓库克隆到别处会立刻失效
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA = os.path.join(REPO_ROOT, "functions/utils/schema.js")
OUT_DIR = os.path.join(REPO_ROOT, "migrations")

# 每个迁移对应的说明文字（纯文档性质，不影响执行）
NOTES = {
    "0001_files": """--
-- 目标：把原本压在 KV 里的「文件记录 + 分享设置 + 下载计数 + 去重索引」
--       收敛到一张表，顺带消灭三个历史包袱：
--
--   1. `idxt:<裸ID>` 索引层      → D1 主键（id）天然是索引，直接删除
--   2. `dlc:<kvKey>` 独立计数键  → 表内字段 + 原子自增（不再 read-modify-write）
--   3. `sha_dup:<sha>` 去重索引  → content_sha 唯一索引（INSERT 冲突即命中）
--
-- 字段来源对照（原 KV metadata 字段 → 本表列）：
--   TimeStamp            → uploaded_at
--   fileName             → file_name
--   fileSize             → file_size
--   storageType/storage  → storage
--   r2Key / s3Key / ...  → storage_key
--   folderPath           → folder_path
--   ListType             → list_type
--   Label                → label
--   liked                → liked
--   shareSlug            → share_slug
--   sharePasswordSalt    → share_password_salt
--   sharePasswordHash    → share_password_hash
--   shareExpiresAt       → share_expires_at
--   shareMaxDownloads    → share_max_downloads
--   shareDownloadCount   → share_download_count
""",
    "0002_folder_markers": """--
-- 背景：0001 的 files 表只描述"文件"，但还有一类记录——**文件夹标记**
--       （KV 中的 `folder:<path>` 键，metadata.folderMarker=true）。
--       它让"空文件夹"也能在目录树里存在。
--
-- 为什么不做成独立的 folders 表：
--   文件夹标记与文件记录共享同一套生命周期（重命名目录时两者都要改
--   folder_path；删除目录时两者都要处理），且都需要按 folder_path 前缀查询。
--   放进同一张表，一次 UPDATE 就能同时覆盖"目录下的文件"与"目录的标记"。
--
-- 为什么用 is_folder 而不是复用 storage 列：
--   storage 表达的是"文件存在哪个后端"，把 'folder' 塞进去会污染取值域，
--   让所有 `storage = 'r2'` 这类查询必须额外排除文件夹行。
--   列级 DEFAULT 0 保证存量行自动获得 is_folder = 0，无需回填。
--
-- ⚠️ 注意：ALTER TABLE ADD COLUMN **不幂等**，重复执行会报
--    "duplicate column name"。运行时自动迁移靠 schema.js 里的 guard
--    （PRAGMA table_info 查列）保护；手动执行本文件时请确认只跑一次。
""",
    "0003_share_bundles": """--
-- 背景：`share-bundle.js` 把合集定义存在 KV 的 `bundle:<slug>` 键上，
--       再用 `bundle_slug:<slug>` 做存在性索引。
--
-- 为什么合集**不能**塞进 files 表：
--   files 的主键是"文件 ID"，每条记录对应一个可下载的实体。
--   合集不是文件——它是一个"链接"，指向若干文件（快照型）或一个目录
--   （实时型）。配额语义也不同：文件计数是"这个文件被下载几次"，
--   合集计数是"这个链接被打开几次"。同一文件可以既在合集里、
--   又有自己的单文件分享，两条配额线各算各的。
--
-- 表结构映射（原 KV metadata → 列）：
--   slug → slug（PRIMARY KEY）    type → type
--   fileIds → bundle_files 关联表  folderPath → folder_path
--   includeSubfolders → include_subfolders
--   expiresAt → expires_at        maxDownloads → max_downloads
--   downloadCount → download_count
--   passwordSalt → password_salt  passwordHash → password_hash
--   createdAt → created_at        label → label
--
-- 成员拆成独立表而非 JSON 数组：成员顺序需稳定保留（分享页按加入顺序
-- 展示），用 position 列表达；且需支持反查"某文件被哪些合集引用"。
""",
    "0006_files_share_title": """--
-- 背景：分享此前只有"系统给的名字"——单文件分享显示真实文件名，既不能
--       给访客一个更好懂的标题，也无处附一句说明。
--
-- 本列是单文件分享的**展示标题**（KV metadata 里的 shareTitle）。
-- 允许为 NULL：NULL 表示"回退到真实文件名"，存量数据因此零改动即可工作。
--
-- 为什么允许为空而不回填：分享标题是**可选增强**。强制必填会让每次创建
--       分享都要先想个名字；把回退逻辑放在读取侧（接口与页面各一处）
--       比在写入侧给历史数据造标题便宜得多。
--
-- ⚠️ ALTER TABLE ADD COLUMN 不幂等，靠 schema.js 的 guard 保护。
--    刻意**每条列一个迁移**：若四条 ALTER 挤在同一条迁移里，一旦出现
--    "files 已加列、bundles 未加列"的半应用状态，重跑时第一条 ALTER 就会
--    抛 duplicate column name，整段迁移失败且版本不被标记 —— 迁移将卡死。
""",
    "0007_files_share_description": """--
-- 单文件分享的**展示描述**（KV metadata 里的 shareDescription）。
-- 与 0006 的 share_title 同批次引入，理由与注意事项完全相同。
--
-- 标题回答"这是什么"，描述回答"有什么要注意的"（例如"原图未压缩，
-- 单张约 8 MB"）。两者都允许为空，空即不渲染对应区块。
""",
    "0008_bundles_title": """--
-- 合集 / 目录分享的**展示标题**（对应单文件侧的 files.share_title）。
--
-- 为什么合集更需要它：合集的默认标题只能是「N 个文件的合集」这种没有
--       辨识度的文案，而合集恰恰承载"一次打包若干文件给人"的场景 ——
--       一个能自己命名的标题（"年会照片"、"Q3 报销凭证"）价值最大。
--
-- 历史兼容：bundles 原本就有 label 列但从未被使用。这里新增 title 而不
--       复用 label，是为了让"标题"这个语义有唯一归属；读取侧以
--       "优先 title、为空回退 label"的顺序兼容早期可能写进 label 的数据。
""",
    "0009_bundles_description": """--
-- 合集 / 目录分享的**展示描述**（对应单文件侧的 files.share_description）。
-- 与 0008 的 title 同批次引入，理由与注意事项完全相同。
""",

}

HEADER = """-- ============================================================================
-- {filename} — {title}
-- ============================================================================
--
-- ⚠️ 本文件由 scripts/gen-migrations.py 从 functions/utils/schema.js
--    **自动生成**，请勿手工编辑（改动会被覆盖）。
--
--    运行时并不需要本文件 —— Cloudflare Pages Functions 没有文件系统，
--    读不到 .sql；实际建表由 schema.js 的 ensureSchema() 在首次访问 D1 时
--    自动完成（懒迁移）。本文件仅用于人工排查与本地兜底。
--
--    唯一来源：functions/utils/schema.js
--    重新生成：python3 scripts/gen-migrations.py
{notes}-- ============================================================================

"""

TITLES = {
    "0019_file_trash": "文件回收站（files.trashed_at）",
    "0020_trash_indexes": "回收站列表与在库文件去重索引",
    "0022_telegram_upload_guards": "Telegram 虚拟分片任务租约与终态",
    "0001_files": "K-Vault 文件元数据表（D1）",
    "0002_folder_markers": "文件夹标记纳入 files 表",
    "0003_share_bundles": "合集分享（bundle）纳入 D1",
    "0006_files_share_title": "分享标题（files.share_title）",
    "0007_files_share_description": "分享描述（files.share_description）",
    "0008_bundles_title": "合集分享标题（bundles.title）",
    "0009_bundles_description": "合集分享描述（bundles.description）",
}




class SchemaParseError(Exception):
    pass


def skip_js_comments(text: str, i: int) -> int:
    """跳过空白、行注释与块注释，返回下一个有效字符位置。"""
    n = len(text)
    while i < n:
        if text[i].isspace():
            i += 1
        elif text.startswith("//", i):
            j = text.find("\n", i + 2)
            i = n if j < 0 else j + 1
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            if j < 0:
                raise SchemaParseError("未闭合的块注释")
            i = j + 2
        else:
            break
    return i


def read_template_literal(text: str, i: int):
    """读取一个反引号模板字符串，返回 (内容, 结束位置)。"""
    if i >= len(text) or text[i] != "`":
        raise SchemaParseError("需要模板字符串")
    i += 1
    out = []
    while i < len(text):
        c = text[i]
        if c == "\\":
            if i + 1 >= len(text):
                raise SchemaParseError("未闭合的模板字符串")
            out.append(text[i:i + 2])
            i += 2
            continue
        if c == "`":
            return "".join(out), i + 1
        if c == "$" and i + 1 < len(text) and text[i + 1] == "{":
            raise SchemaParseError("模板字符串包含 ${} 插值，无法静态生成")
        out.append(c)
        i += 1
    raise SchemaParseError("未闭合的模板字符串")


def skip_js_string(text: str, i: int) -> int:
    quote = text[i]
    i += 1
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == quote:
            return i + 1
        if c == "\n":
            raise SchemaParseError("字符串未闭合")
        i += 1
    raise SchemaParseError("字符串未闭合")


def parse_template_array(body: str, label: str):
    """严格解析只含模板字符串的语句数组；遇到其他表达式直接报错。"""
    items = []
    i = skip_js_comments(body, 0)
    n = len(body)
    while i < n:
        if body[i] != "`":
            snippet = body[i:i + 36].replace("\n", "\\n")
            raise SchemaParseError(f"{label} 数组只允许模板字符串，遇到：{snippet}")
        value, i = read_template_literal(body, i)
        value = value.strip()
        if value:
            items.append(value)
        i = skip_js_comments(body, i)
        if i >= n:
            break
        if body[i] != ",":
            snippet = body[i:i + 36].replace("\n", "\\n")
            raise SchemaParseError(f"{label} 数组元素之间缺少逗号，遇到：{snippet}")
        i = skip_js_comments(body, i + 1)
    return items


def split_top_level_objects(body: str):
    """按花括号切出 MIGRATIONS 数组的每个对象条目。"""
    objects = []
    i = skip_js_comments(body, 0)
    n = len(body)
    while i < n:
        if body[i] != "{":
            snippet = body[i:i + 40].replace("\n", "\\n")
            raise SchemaParseError(f"MIGRATIONS 条目格式无法解析，遇到：{snippet}")
        start = i
        depth = 0
        while i < n:
            c = body[i]
            if c == "`":
                _, i = read_template_literal(body, i)
                continue
            if c in "'\"":
                i = skip_js_string(body, i)
                continue
            if body.startswith("//", i) or body.startswith("/*", i):
                i = skip_js_comments(body, i)
                continue
            if c == "{":
                depth += 1
                i += 1
                continue
            if c == "}":
                depth -= 1
                i += 1
                if depth == 0:
                    objects.append(body[start:i])
                    break
                continue
            i += 1
        else:
            raise SchemaParseError("MIGRATIONS 条目未闭合")
        i = skip_js_comments(body, i)
        if i < n:
            if body[i] != ",":
                raise SchemaParseError("MIGRATIONS 条目之间缺少逗号")
            i = skip_js_comments(body, i + 1)
    if not objects:
        raise SchemaParseError("MIGRATIONS 清单为空")
    return objects


def parse_migration_fields(entry: str):
    """解析对象条目的顶层字段，字段顺序任意，嵌套对象不打断解析。"""
    body = entry[1:-1]
    fields = {}
    i = skip_js_comments(body, 0)
    n = len(body)
    while i < n:
        m = re.match(r"[A-Za-z_$][\w$]*", body[i:])
        if not m:
            raise SchemaParseError(f"MIGRATIONS 条目字段无法解析：{body[i:i + 30]!r}")
        key = m.group(0)
        i = skip_js_comments(body, i + len(key))
        if i >= n or body[i] != ":":
            raise SchemaParseError(f"MIGRATIONS 字段 {key} 缺少冒号")
        i = skip_js_comments(body, i + 1)
        start = i
        depth = 0
        while i < n:
            c = body[i]
            if c == "`":
                _, i = read_template_literal(body, i)
                continue
            if c in "'\"":
                i = skip_js_string(body, i)
                continue
            if body.startswith("//", i) or body.startswith("/*", i):
                i = skip_js_comments(body, i)
                continue
            if c in "([{":
                depth += 1
                i += 1
                continue
            if c in ")]}":
                depth -= 1
                i += 1
                continue
            if c == "," and depth == 0:
                break
            i += 1
        fields[key] = body[start:i].strip()
        i = skip_js_comments(body, i)
        if i < n:
            if body[i] != ",":
                raise SchemaParseError(f"MIGRATIONS 字段 {key} 之后无法解析")
            i = skip_js_comments(body, i + 1)
    return fields


def parse_migrations(src: str):
    m = re.search(r"export\s+const\s+MIGRATIONS\s*=\s*\[", src)
    if not m:
        raise SchemaParseError("无法解析 MIGRATIONS 迁移清单")
    i = m.end()
    n = len(src)
    depth = 0
    start = i
    body = None
    while i < n:
        c = src[i]
        if c == "`":
            _, i = read_template_literal(src, i)
            continue
        if c in "'\"":
            i = skip_js_string(src, i)
            continue
        if src.startswith("//", i) or src.startswith("/*", i):
            i = skip_js_comments(src, i)
            continue
        if c == "[":
            depth += 1
            i += 1
            continue
        if c == "]":
            if depth == 0:
                body = src[start:i]
                break
            depth -= 1
            i += 1
            continue
        i += 1
    if body is None:
        raise SchemaParseError("MIGRATIONS 迁移清单未闭合")

    order = []
    for entry in split_top_level_objects(body):
        fields = parse_migration_fields(entry)
        raw_id = fields.get("id")
        if raw_id is None:
            raise SchemaParseError("MIGRATIONS 条目缺少 id")
        id_match = re.fullmatch(r"'([^'\\\n]+)'", raw_id)
        if not id_match:
            raise SchemaParseError(f"MIGRATIONS 条目的 id 只能使用单引号字符串：{raw_id}")
        mig_id = id_match.group(1)
        raw_statements = fields.get("statements")
        if raw_statements is None:
            raise SchemaParseError(f"迁移 {mig_id} 缺少 statements")
        stmts_match = re.fullmatch(r"([A-Za-z_$][\w$]*)", raw_statements)
        if not stmts_match:
            raise SchemaParseError(f"迁移 {mig_id} 的 statements 无法解析：{raw_statements}")
        order.append((mig_id, stmts_match.group(1)))
    return order


def main():
    src = open(SCHEMA, encoding="utf-8").read()

    # 提取形如 const M0001_FILES = [ `...`, `...` ]; 的数组
    blocks = {}
    block_errors = {}
    for m in re.finditer(r"const (M\d{4}_\w+)\s*=\s*\[(.*?)\n\];", src, re.S):
        name, body = m.group(1), m.group(2)
        try:
            blocks[name] = parse_template_array(body, name)
        except SchemaParseError as e:
            block_errors[name] = str(e)

    # 严格解析迁移清单：任意条目/字段无法识别都直接失败，不静默跳过。
    try:
        order = parse_migrations(src)
    except SchemaParseError as e:
        raise SystemExit(f"{e}；未写入迁移文件")

    if not order:
        raise SystemExit("没有解析到 MIGRATIONS 迁移条目；未写入迁移文件")
    seen = set()
    for mig_id, const_name in order:
        if mig_id in seen:
            raise SystemExit(f"重复迁移 ID {mig_id}；未写入迁移文件")
        seen.add(mig_id)
        if const_name in block_errors:
            raise SystemExit(
                f"迁移 {mig_id} 无法解析 {const_name} 的 SQL 内容：{block_errors[const_name]}；未写入迁移文件"
            )
        if not blocks.get(const_name):
            raise SystemExit(f"迁移 {mig_id} 无法解析 {const_name} 的 SQL 内容；未写入迁移文件")
    if block_errors:
        name, err = next(iter(block_errors.items()))
        raise SystemExit(f"常量 {name} 的 SQL 内容无法解析：{err}；未写入迁移文件")

    os.makedirs(OUT_DIR, exist_ok=True)

    for mig_id, const_name in order:
        stmts = blocks[const_name]

        filename = f"{mig_id}.sql"
        content = HEADER.format(
            filename=filename,
            title=TITLES.get(mig_id, mig_id),
            notes=NOTES.get(mig_id, ""),
        )
        content += "\n\n".join(stmt + ";" for stmt in stmts) + "\n"

        path = os.path.join(OUT_DIR, filename)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        print(f"生成 {filename}  （{len(stmts)} 条语句）")


if __name__ == "__main__":
    main()
