// @ts-check
/**
 * 数据视图的选项（preview-page.js 的 textDataOptions 传入；createPage 返回一个元素，fields 为 [标签, 值] 对）。
 * @typedef {{
 *   truncated: boolean,
 *   sizeLabel: string,
 *   createPage: (title: string, detail: string, fields: Array<[string, string]>) => HTMLElement
 * }} DataViewOptions
 */

/**
 * 对外暴露的文本预览接口（preview-page.js 按名取用）。
 * @typedef {{
 *   createCueView: (text: string, extension: string) => HTMLDivElement|null,
 *   createPlainView: (text: string) => HTMLPreElement,
 *   createMarkdownView: (text: string) => HTMLDivElement,
 *   createJsonView: (text: string, options: DataViewOptions) => HTMLElement,
 *   createTableView: (text: string, extension: string, options: DataViewOptions) => HTMLElement|null,
 *   tryFormatJson: (text: string) => string
 * }} PreviewTextApi
 */

// Build detached, read-only views from text. The page owns requests, access, budgets and the viewer lifecycle.
(function (global) {
  "use strict";

  /**
   * 纯文本视图（pre 包裹原文）。
   * @param {string} text - 文本内容
   * @returns {HTMLPreElement}
   */
  function createPlainView(text) {
    const pre = document.createElement("pre");
    pre.className = "text-view";
    pre.textContent = text;
    return pre;
  }

  /**
   * SRT、WebVTT 与 LRC 的只读时间轴。字幕标签不解释为 HTML；复杂或超量时保留原文。
   * @param {string} text - 已按预览预算截取的文本
   * @param {string} extension - 小写扩展名
   * @returns {HTMLDivElement|null}
   */
  function createCueView(text, extension) {
    if (!["srt", "vtt", "lrc"].includes(extension)) return null;
    const list = document.createElement("div");
    list.className = "ql-cues";
    list.tabIndex = 0;
    const lyrics = extension === "lrc";
    const lyricTag = /^\[(\d{1,3}:\d\d(?:[.:,]\d{1,3})?)\](.*)/;
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const match = lyrics ? lyricTag.exec(lines[i]) :
        /^((?:\d{1,3}:)?\d\d:\d\d[.,]\d{3})\s+-->\s+\d/.exec(lines[i]);
      if (!match) continue;
      const start = i + 1;
      if (!lyrics) while (lines[i + 1]?.trim()) i++;
      let body = lyrics ? match[2] : lines.slice(start, i + 1).join("\n");
      const times = [match[1]];
      // LRC can repeat the same text at consecutive leading time tags.
      // Keep the original line/tag order, and count expanded cues against the same limit.
      if (lyrics) {
        let next;
        while ((next = lyricTag.exec(body))) {
          times.push(next[1]);
          if (times.length > 800) return null;
          body = next[2];
        }
      }
      if (!body) continue;
      if (list.childElementCount + times.length > 800) return null;
      for (const time of times) {
        const cue = document.createElement("p");
        const stamp = document.createElement("span");
        stamp.textContent = time;
        cue.append(stamp, body);
        list.appendChild(cue);
      }
    }
    return list.childElementCount ? list : null;
  }

  /**
   * Markdown 视图（只支持标题 / 引用 / 列表 / 代码块 / 行内代码的轻量渲染）。
   * @param {string} text - Markdown 源码
   * @returns {HTMLDivElement}
   */
  function createMarkdownView(text) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-view";
    const page = document.createElement("article");
    page.className = "markdown-page";
    appendMarkdown(page, text);
    wrapper.appendChild(page);
    return wrapper;
  }

  /**
   * 把 Markdown 源码渲染进已建好的 article（段落按空行合并；未闭合的代码块在末尾收尾）。
   * @param {HTMLElement} page - 目标 article
   * @param {string} source - Markdown 源码
   * @returns {void}
   */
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

      const bullet = line.match(/^\s*(?:[-*+]|(\d+)\.)\s+(.+)$/);
      if (bullet) {
        flushParagraph();
        const number = bullet[1];
        if (list && list.tagName !== (number ? "OL" : "UL")) closeList();
        if (!list) {
          if (number) {
            const ordered = document.createElement("ol");
            const start = Number(number);
            // HTMLOListElement.start is a signed long; do not wrap oversized source labels.
            if (Number.isInteger(start) && start <= 0x7fffffff) ordered.start = start;
            list = ordered;
          } else list = document.createElement("ul");
        }
        const item = document.createElement("li");
        appendInlineText(item, bullet[2].trim());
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

  /**
   * 行内文本（含 `code` 行内代码段）追加进父元素。
   * @param {HTMLElement} parent - 目标元素
   * @param {string} text - 行内文本
   * @returns {void}
   */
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

  /**
   * JSON 视图（可解析时格式化为只读结构并给摘要；截断或解析失败时回退源码展示）。
   * @param {string} text - JSON 文本
   * @param {DataViewOptions} options - 数据视图选项
   * @returns {HTMLElement}
   */
  function createJsonView(text, { truncated, sizeLabel, createPage }) {
    let formatted = text;
    let summary = "源码";
    let valid = false;

    try {
      if (truncated) throw new Error("仅显示文件开头");
      const parsed = parseJsonForPreview(text);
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

  /**
   * 去掉 JSON 文本里的 BOM、块注释、行注释与尾逗号（仅为预览宽容解析用）。
   * @param {string} text - JSON 文本
   * @returns {string}
   */
  function stripJsonComments(text) {
    return String(text || "")
      .replace(/^\uFEFF/, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1")
      .replace(/,\s*([}\]])/g, "$1");
  }

  /**
   * 解析用于预览的 JSON；超出安全整数或有限数值范围时，交由调用方保留原文。
   * @param {string} text - JSON 文本
   * @returns {unknown}
   */
  function parseJsonForPreview(text) {
    return JSON.parse(stripJsonComments(text), (_key, value) => {
      if (typeof value === "number" && (!Number.isFinite(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error("包含过大的数值，保留原文以免精度丢失");
      }
      return value;
    });
  }

  /**
   * JSON 值的结构摘要（数组项数 / 对象键数 / null / 基础类型名）。
   * @param {any} value - JSON 值
   * @returns {string}
   */
  function summarizeJsonValue(value) {
    if (Array.isArray(value)) return `数组 · ${value.length} 项`;
    if (value && typeof value === "object") return `对象 · ${Object.keys(value).length} 个键`;
    if (value === null) return "null";
    return typeof value;
  }

  /**
   * 尝试格式化 JSON（失败时原样返回）。
   * @param {string} text - JSON 文本
   * @returns {string}
   */
  function tryFormatJson(text) {
    try {
      return JSON.stringify(parseJsonForPreview(text), null, 2);
    } catch {
      return text;
    }
  }

  /**
   * CSV/TSV 表格视图（只渲染前 260 行和前 40 列；空表返回 null）。
   * @param {string} text - 表格文本
   * @param {string} extension - 'csv' 或 'tsv'
   * @param {DataViewOptions} options - 数据视图选项
   * @returns {HTMLElement|null}
   */
  function createTableView(text, extension, { truncated, sizeLabel, createPage }) {
    const delimiter = extension === "tsv" ? "\t" : ",";
    const { rowsRead, maxCols, maxColsRead, previewRows } = parseDelimited(text, delimiter, truncated);

    if (!rowsRead) return null;
    const title = `${extension.toUpperCase()} 表格预览`;
    const wrapper = createPage(title, "只渲染前 260 行和前 40 列，避免大文件阻塞浏览器。", [
      [truncated ? "已读取行数" : "总行数", String(rowsRead)],
      ["预览行", String(previewRows.length)],
      ["列数", String(maxColsRead)],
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

  /**
   * 解析分隔符文本（支持引号包裹与双引号转义；截断时不补最后一行）。
   * 保留可展示的前 260 行、前 40 列，其余完整非空行只参与统计。
   * @param {string} text - 表格文本
   * @param {string} delimiter - 分隔符（',' 或 '\t'）
   * @param {boolean} truncated - 是否只读了文件开头
   * @returns {{rowsRead:number,maxCols:number,maxColsRead:number,previewRows:string[][]}}
   */
  function parseDelimited(text, delimiter, truncated) {
    const previewRows = [];
    let rowsRead = 0;
    let maxColsRead = 0;
    let row = [];
    let cell = "";
    let quoted = false;
    const input = String(text || "");
    function finishRow() {
      row.push(cell);
      if (row.some(value => value !== "")) {
        rowsRead++;
        maxColsRead = Math.max(maxColsRead, row.length);
        if (previewRows.length < 260) {
          if (row.length > 40) row.length = 40;
          previewRows.push(row);
        }
      }
      row = [];
      cell = "";
    }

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
        finishRow();
        continue;
      }
      cell += char;
    }

    if (!truncated) finishRow();
    return { rowsRead, maxCols: Math.min(40, maxColsRead), maxColsRead, previewRows };
  }

  (/** @type {typeof globalThis & {KVaultPreviewText?: PreviewTextApi}} */ (global)).KVaultPreviewText = { createPlainView, createCueView, createMarkdownView, createJsonView, createTableView, tryFormatJson };
})(globalThis);
