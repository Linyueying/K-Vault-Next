// @ts-check
/** @typedef {{entries: () => { name:string, uncompressedSize:number, encrypted:boolean }[], text: (name:string) => Promise<string>}} BookPackage */

/**
 * Read EPUB 2/3 in spine order. Only local, size-checked members are accessed; no book
 * elements, attributes, links, styles, fonts or images are attached to the live DOM.
 * @param {BookPackage} zip
 * @param {HTMLElement} page
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
export async function createBook(zip, page, signal) {
  const entries = new Map(zip.entries().map(item => [item.name, item]));
  const read = async (/** @type {string} */ path) => {
    signal.throwIfAborted();
    const entry = entries.get(path);
    if (!entry || entry.encrypted || entry.uncompressedSize > 2 * 1024 * 1024) {
      throw new Error("章节不存在、已加密或超过 2 MiB，请下载后阅读。");
    }
    const text = await zip.text(path);
    signal.throwIfAborted();
    return text;
  };
  const container = parsePackage(await read("META-INF/container.xml"));
  const root = container.getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
  if (!root) throw new Error("电子书缺少目录索引。");
  const book = parsePackage(await read(root));
  const catalog = new Map();
  for (const item of book.getElementsByTagNameNS("*", "item")) {
    const href = item.getAttribute("href");
    const id = item.getAttribute("id");
    if (!href || !id || !/^(application\/xhtml\+xml|text\/html)$/.test(item.getAttribute("media-type") || "")) continue;
    try {
      // Used only for resolving relative paths. Never send a request to the resulting URL.
      const entry = new URL(href, new URL(root, "https://book.invalid/"));
      if (entry.origin !== "https://book.invalid") continue;
      const path = decodeURIComponent(entry.pathname.slice(1));
      if (entries.has(path)) catalog.set(id, path);
    } catch { /* Ignore malformed references. */ }
  }
  const chapters = [];
  for (const ref of book.getElementsByTagNameNS("*", "itemref")) {
    const path = catalog.get(ref.getAttribute("idref"));
    if (path && chapters.length < 2048) chapters.push(path);
  }
  if (!chapters.length) throw new Error("未找到可读的电子书章节。");
  const title = document.createElement("h2");
  title.textContent = book.getElementsByTagNameNS("*", "title")[0]?.textContent?.slice(0, 256) || "电子书";
  const navigation = document.createElement("nav");
  navigation.className = "ebook-navigation";
  navigation.setAttribute("aria-label", "章节");
  const back = document.createElement("button");
  const next = document.createElement("button");
  back.type = next.type = "button";
  back.className = next.className = "btn btn--sm";
  back.textContent = "上一章";
  next.textContent = "下一章";
  const select = document.createElement("select");
  select.setAttribute("aria-label", "选择章节");
  for (const [index, chapter] of chapters.entries()) {
    select.add(new Option(`${index + 1} / ${chapters.length} · ${chapter.split("/").pop().slice(0, 100)}`, String(index)));
  }
  const content = document.createElement("p");
  content.setAttribute("aria-live", "polite");
  navigation.append(back, select, next);
  page.append(title, navigation, content);
  const show = async (/** @type {number} */ index, /** @type {HTMLButtonElement|HTMLSelectElement|null} */ focusControl = null) => {
    if (signal.aborted || !chapters[index]) return;
    select.selectedIndex = index;
    back.disabled = next.disabled = select.disabled = true;
    content.textContent = "正在读取章节…";
    try {
      const text = await read(chapters[index]);
      // Template contents use the inert template document, unlike loading HTML in an iframe.
      const template = document.createElement("template");
      template.innerHTML = text;
      template.content.querySelectorAll("script, style, iframe, object, svg, link, title, noscript").forEach(node => node.remove());
      template.content.querySelectorAll("p, h1, h2, h3, h4, h5, li, br, blockquote, div").forEach(node => node.after("\n"));
      content.textContent = template.content.textContent?.replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n\n").trim() ||
        "此章节没有可显示的文字，图片和音视频请下载后查看。";
    } catch (error) {
      if (!signal.aborted) content.textContent = error.message || "此章节暂不可读。";
    } finally {
      back.disabled = index === 0;
      next.disabled = index === chapters.length - 1;
      select.disabled = false;
      if (page.parentElement) page.parentElement.scrollTop = 0;
      if (focusControl && !signal.aborted && navigation.isConnected &&
          (document.activeElement === document.body || document.activeElement === focusControl)) {
        (focusControl.disabled ? select : focusControl).focus({ preventScroll: true });
      }
    }
  };
  select.onchange = () => show(select.selectedIndex, document.activeElement === select ? select : null);
  back.onclick = event => show(select.selectedIndex - 1, event.detail === 0 && document.activeElement === back ? back : null);
  next.onclick = event => show(select.selectedIndex + 1, event.detail === 0 && document.activeElement === next ? next : null);
  await show(0);
}

/** @param {string} text @returns {XMLDocument} */
function parsePackage(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("不支持含外部声明的电子书索引。");
  const xml = new DOMParser().parseFromString(text, "application/xml");
  if (xml.getElementsByTagName("parsererror").length) throw new Error("电子书索引无效。");
  return xml;
}
