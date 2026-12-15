// @ts-check
// Presentation adapter only. No requests for user content or remote fonts and no HTML insertion.
/** @typedef {{title?:string, rows:string[][]}} Sheet */
/** @typedef {{slides?:{svg:string,text:string}[],total?:number,sheets?:Sheet[],blocks?:{text?:string,rows?:string[][]}[],xml?:string,partial?:boolean}} Preview */
const unavailable = "无法在本地解析此文档，可能已加密、格式异常或超出预览限制。请下载后打开。";

/** @param {ArrayBuffer} buffer @param {string} ext @param {AbortSignal} signal @returns {Promise<Preview>} */
function parse(buffer, ext, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./preview-office-worker.js", import.meta.url));
    const cleanup = () => {
      worker.terminate();
      window.clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => { cleanup(); reject(signal.reason); };
    const fail = () => { cleanup(); reject(new Error(unavailable)); };
    const timer = window.setTimeout(fail, 20000);
    signal.addEventListener("abort", cancel, { once: true });
    worker.onerror = worker.onmessageerror = fail;
    worker.onmessage = ({ data }) => {
      if (!data) return fail();
      cleanup();
      resolve(data);
    };
    try { worker.postMessage({ buffer, ext }, [buffer]); } catch { fail(); }
  });
}

/** @param {string} tag @param {string} text @returns {HTMLElement} */
function label(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** @param {HTMLElement} page @param {Sheet} sheet */
function table(page, { title, rows }) {
  const section = document.createElement("section");
  section.className = "sheet-section";
  if (title) section.append(label("h2", title));
  if (rows.length) {
    const wrap = document.createElement("div");
    wrap.className = "sheet-scroll";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", title || "文档表格");
    const grid = document.createElement("table");
    grid.className = "sheet-table";
    for (const values of rows) {
      const row = grid.insertRow();
      for (const value of values) row.insertCell().textContent = value;
    }
    wrap.append(grid);
    section.append(wrap);
  } else section.append(label("p", "空表格"));
  page.append(section);
}

/**
 * Remove active nodes and non-local resources, then use only an image data URL.
 * Never put the document's SVG in this origin's live DOM or a navigable Blob URL.
 * @param {string} svg @returns {string}
 */
function slideImage(svg) {
  if (/<[!?]/.test(svg)) return "";
  const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  if (root.localName !== "svg" || root.querySelector("parsererror")) return "";
  const tags = /^(?:svg|g|defs|rect|line|circle|ellipse|polyline|polygon|path|text|tspan|textPath|image|pattern|linearGradient|radialGradient|stop|clipPath|mask|marker|symbol|use|filter|feGaussianBlur|feDropShadow|feOffset|feMerge|feMergeNode|a)$/;
  for (const node of [root, ...root.querySelectorAll("*")]) {
    if (!tags.test(node.localName) || node.namespaceURI !== "http://www.w3.org/2000/svg") {
      node.remove();
      continue;
    }
    for (const attr of [...node.attributes]) {
      const key = attr.localName.toLowerCase();
      const value = attr.value.trim();
      if (key === "href" && node.localName === "image" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(value)) continue;
      if (/^(?:on|style|base|src)/.test(key) ||
          (key === "href" && !/^#[\w.-]+$/.test(value)) ||
          (/url\s*\(|\\|\/\*/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value))) {
        node.removeAttributeNode(attr);
      }
    }
  }
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(root));
}

/** @param {HTMLElement} page @param {number} index @param {string} text @param {string} [svg] */
function slide(page, index, text, svg) {
  const section = document.createElement("section");
  section.className = "slide-section";
  const title = "第 " + (index + 1) + " 页";
  section.append(label("h2", title));
  const source = svg && slideImage(svg);
  if (source) {
    const image = new Image();
    image.alt = text || title;
    image.decoding = "async";
    image.loading = "lazy";
    image.onerror = () => image.replaceWith(label("p", text || "本页无法显示"));
    image.src = source;
    section.append(image);
  } else section.append(label("p", text || "本页没有可提取的文字。"));
  page.append(section);
}

/** @param {Element} element @param {string} name @returns {string} */
function attribute(element, name) {
  return [...element.attributes].find(attr => attr.localName === name)?.value || "";
}

/** @param {Element} element @param {string} name @returns {number} */
function repeated(element, name) {
  return Math.max(1, Number.parseInt(attribute(element, name), 10) || 1);
}

/**
 * XML is parsed as data only. Preserve headings, text, tab/line breaks and tables;
 * ignore stylesheets, OLE, drawing scripts, links, external references and hidden XML.
 * @param {HTMLElement} page @param {string} source @param {string} ext @returns {boolean}
 */
function structured(page, source, ext) {
  const xml = new DOMParser().parseFromString(source, "application/xml");
  const body = xml.querySelector("body");
  if (!body || xml.querySelector("parsererror")) throw new Error(unavailable);
  if (/^f?odp$/.test(ext)) {
    const slides = body.querySelectorAll("page");
    for (const [i, node] of [...slides].slice(0, 30).entries()) {
      slide(page, i, [...node.querySelectorAll("p,h")].map(el => el.textContent).join("\n"));
    }
    return slides.length > 30;
  }
  const word = /^do[ct][xm]$/.test(ext);
  /** @param {Element} node */
  const text = node => word ? [...node.querySelectorAll("t,tab,br,cr")].map(el =>
    el.localName === "t" ? el.textContent : el.localName === "tab" ? "\t" : "\n").join("") : node.textContent || "";
  let partial = false, cells = 16000, chars = 2 * 1024 ** 2;
  for (const node of body.querySelectorAll("p,h,tbl,table")) {
    if (node.parentElement?.closest("tbl,table,p,h")) continue;
    if (page.childElementCount >= 3000 || cells <= 0 || chars <= 0) return true;
    if (node.localName === "tbl" || node.localName === "table") {
      const rows = [];
      for (const row of node.querySelectorAll("tr,table-row")) {
        if (row.closest("tbl,table") !== node) continue;
        if (rows.length >= 200 || cells <= 0 || chars <= 0) { partial = true; break; }
        const values = [];
        for (const cell of row.children) {
          if (!/^(tc|table-cell|covered-table-cell)$/.test(cell.localName)) continue;
          if (values.length >= 32) { partial = true; break; }
          const repeat = repeated(cell, "number-columns-repeated");
          const value = text(cell).slice(0, 4096);
          for (let i = 0; i < repeat && values.length < 32; i++) values.push(value);
        }
        if (!values.length) continue;
        const size = values.reduce((sum, v) => sum + v.length, 0);
        const repeat = repeated(row, "number-rows-repeated");
        let i = 0;
        while (i < repeat && rows.length < 200 && cells >= values.length && chars >= size) {
          rows.push(values);
          cells -= values.length;
          chars -= size;
          i++;
        }
        partial ||= i < repeat;
      }
      table(page, { title: attribute(node, "name"), rows });
    } else {
      const value = text(node);
      const style = node.querySelector("pPr > pStyle");
      const type = style ? attribute(style, "val").toLowerCase() : "";
      const tag = /title/.test(type) ? "h1" : /heading ?2/.test(type) ? "h3" :
        /heading ?1/.test(type) || node.localName === "h" ? "h2" : "p";
      if (value.trim()) page.append(label(tag, value.slice(0, chars)));
      chars -= value.length;
    }
  }
  return partial || chars < 0;
}

/**
 * @param {ArrayBuffer} bytes - bounded, authorized response (transferred to worker)
 * @param {string} extension - extension only, never a URL
 * @param {AbortSignal} signal - current preview lifecycle
 * @returns {Promise<HTMLElement>}
 */
export async function createOfficeView(bytes, extension, signal) {
  const content = await parse(bytes, extension, signal);
  signal.throwIfAborted();
  const view = document.createElement("div");
  view.className = "doc-view";
  const page = document.createElement("article");
  page.className = "doc-page";
  let partial = content.partial;
  if (content.xml) partial = structured(page, content.xml, extension);
  if (content.slides) {
    for (const [i, item] of content.slides.entries()) slide(page, i, item.text, item.svg);
    partial = content.slides.length < (content.total || 0);
  }
  for (const sheet of content.sheets || []) table(page, sheet);
  for (const block of content.blocks || []) {
    if (block.rows) table(page, { rows: block.rows });
    else if (block.text) page.append(label("p", block.text));
  }
  if (!page.childElementCount) page.append(label("p", "没有可提取的内容，请下载原文件查看。"));
  const note = content.slides ? "静态幻灯片" : content.sheets || /^f?ods$/.test(extension)
    ? "表格仅显示保存的值，不计算公式" : "仅预览文字和表格";
  const info = label("p", note + (partial ? " · 已截取部分内容，请下载查看完整文件" : ""));
  info.className = "doc-note";
  page.prepend(info);
  view.append(page);
  return view;
}
