// Build detached, read-only views from text. The page owns requests, access, budgets and the viewer lifecycle.
(function (global) {
  "use strict";

  function createPlainView(text) {
    const pre = document.createElement("pre");
    pre.className = "text-view";
    pre.textContent = text;
    return pre;
  }

  function createMarkdownView(text) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-view";
    const page = document.createElement("article");
    page.className = "markdown-page";
    appendMarkdown(page, text);
    wrapper.appendChild(page);
    return wrapper;
  }

  function appendMarkdown(page, source) {
    const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    let paragraph = [];
    let list = null;
    let codeLines = null;

    const flushParagraph = () => {
      if (!paragraph.length) return;
      const p = document.createElement("p");
      appendInlineText(p, paragraph.join(" "));
      page.appendChild(p);
      paragraph = [];
    };

    const closeList = () => {
      if (list) {
        page.appendChild(list);
        list = null;
      }
    };

    for (const line of lines) {
      const fence = line.match(/^```/);
      if (fence && codeLines) {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = codeLines.join("\n");
        pre.appendChild(code);
        page.appendChild(pre);
        codeLines = null;
        continue;
      }
      if (codeLines) {
        codeLines.push(line);
        continue;
      }
      if (fence) {
        flushParagraph();
        closeList();
        codeLines = [];
        continue;
      }

      if (!line.trim()) {
        flushParagraph();
        closeList();
        continue;
      }

      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        flushParagraph();
        closeList();
        const level = Math.min(3, heading[1].length);
        const h = document.createElement(`h${level}`);
        appendInlineText(h, heading[2].trim());
        page.appendChild(h);
        continue;
      }

      const quote = line.match(/^>\s?(.+)$/);
      if (quote) {
        flushParagraph();
        closeList();
        const block = document.createElement("blockquote");
        appendInlineText(block, quote[1].trim());
        page.appendChild(block);
        continue;
      }

      const bullet = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/);
      if (bullet) {
        flushParagraph();
        if (!list) list = /^\s*\d+\./.test(line) ? document.createElement("ol") : document.createElement("ul");
        const item = document.createElement("li");
        appendInlineText(item, bullet[1].trim());
        list.appendChild(item);
        continue;
      }

      paragraph.push(line.trim());
    }

    if (codeLines) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      page.appendChild(pre);
    }
    flushParagraph();
    closeList();

    if (!page.childElementCount) {
      const empty = document.createElement("p");
      empty.textContent = "Markdown 文件没有可展示的内容。";
      page.appendChild(empty);
    }
  }

  function appendInlineText(parent, text) {
    const parts = String(text || "").split(/(`[^`]+`)/g);
    for (const part of parts) {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
        const code = document.createElement("code");
        code.className = "inline-code";
        code.textContent = part.slice(1, -1);
        parent.appendChild(code);
      } else if (part) {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function createJsonView(text, { truncated, sizeLabel, createPage }) {
    let formatted = text;
    let summary = "源码";
    let valid = false;

    try {
      if (truncated) throw new Error("仅显示文件开头");
      const parsed = JSON.parse(stripJsonComments(text));
      formatted = JSON.stringify(parsed, null, 2);
      summary = summarizeJsonValue(parsed);
      valid = true;
    } catch (error) {
      summary = error.message || "解析失败";
    }

    const title = valid ? "JSON 结构预览" : "JSON 源码预览";
    const detail = valid ? "已格式化为只读结构，适合快速检查 API 响应、配置和元数据。" : "以只读源码展示。";
    const wrapper = createPage(title, detail, [
      ["状态", valid ? "解析成功" : "回退源码"],
      ["结构", summary],
      ["大小", sizeLabel],
      ["行数", String(formatted.split("\n").length)]
    ]);

    const pre = document.createElement("pre");
    pre.className = "data-code";
    pre.textContent = formatted;
    wrapper.firstElementChild.appendChild(pre);
    return wrapper;
  }

  function stripJsonComments(text) {
    return String(text || "")
      .replace(/^\uFEFF/, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1")
      .replace(/,\s*([}\]])/g, "$1");
  }

  function summarizeJsonValue(value) {
    if (Array.isArray(value)) return `数组 · ${value.length} 项`;
    if (value && typeof value === "object") return `对象 · ${Object.keys(value).length} 个键`;
    if (value === null) return "null";
    return typeof value;
  }

  function tryFormatJson(text) {
    try {
      return JSON.stringify(JSON.parse(stripJsonComments(text)), null, 2);
    } catch {
      return text;
    }
  }

  function createTableView(text, extension, { truncated, sizeLabel, createPage }) {
    const delimiter = extension === "tsv" ? "\t" : ",";
    const rows = parseDelimited(text, delimiter, truncated).filter((row) => row.some((cell) => cell !== ""));

    if (!rows.length) return null;

    const maxCols = Math.min(40, Math.max(...rows.map((row) => row.length)));
    const previewRows = rows.slice(0, 260);
    const title = `${extension.toUpperCase()} 表格预览`;
    const wrapper = createPage(title, "只渲染前 260 行和前 40 列，避免大文件阻塞浏览器。", [
      [truncated ? "已读取行数" : "总行数", String(rows.length)],
      ["预览行", String(previewRows.length)],
      ["列数", String(maxCols)],
      ["大小", sizeLabel]
    ]);

    const scroll = document.createElement("div");
    scroll.className = "table-scroll";
    const table = document.createElement("table");
    table.className = "table-preview";

    const thead = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const header = previewRows[0] || [];
    for (let col = 0; col < maxCols; col += 1) {
      const th = document.createElement("th");
      th.textContent = header[col] || `列 ${col + 1}`;
      headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const row of previewRows.slice(1)) {
      const tr = document.createElement("tr");
      for (let col = 0; col < maxCols; col += 1) {
        const td = document.createElement("td");
        td.textContent = row[col] || "";
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    wrapper.firstElementChild.appendChild(scroll);
    return wrapper;
  }

  function parseDelimited(text, delimiter, truncated) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    const input = String(text || "");

    for (let index = 0; index < input.length; index += 1) {
      const char = input[index];
      const next = input[index + 1];

      if (char === '"' && quoted && next === '"') {
        cell += '"';
        index += 1;
        continue;
      }
      if (char === '"') {
        quoted = !quoted;
        continue;
      }
      if (!quoted && char === delimiter) {
        row.push(cell);
        cell = "";
        continue;
      }
      if (!quoted && (char === "\n" || char === "\r")) {
        if (char === "\r" && next === "\n") index += 1;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
        continue;
      }
      cell += char;
    }

    if (!truncated) {
      row.push(cell);
      rows.push(row);
    }
    return rows;
  }

  global.KVaultPreviewText = { createPlainView, createMarkdownView, createJsonView, createTableView, tryFormatJson };
})(globalThis);
