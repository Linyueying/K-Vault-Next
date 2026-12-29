// Canvas-only PDF.js reader. No document URL, scripting manager, forms, links or XFA.
import { AnnotationMode, PDFWorker, PDFDataRangeTransport, getDocument } from '../vendor/pdfjs/legacy/build/pdf.min.mjs';
import { openPdfSource } from './preview-pdf-source.mjs';

const vendor = new URL('../vendor/pdfjs/', import.meta.url);
const workerURL = new URL('legacy/build/pdf.worker.min.mjs', vendor);
const css = new URL('../css/preview-pdf.css', import.meta.url).href;
function loadStyles() {
  if (document.querySelector('link[href="' + css + '"]')?.sheet) return;
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = css;
    link.onload = () => resolve();
    link.onerror = () => { link.remove(); reject(new Error('PDF styles unavailable')); };
    document.head.append(link);
  });
}

function element(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label, icon, run) {
  const node = element('button', 'ql-button');
  node.type = 'button';
  node.title = label;
  node.setAttribute('aria-label', label);
  if (icon) {
    const glyph = element('i', 'fa-solid fa-' + icon);
    glyph.setAttribute('aria-hidden', 'true');
    node.append(glyph);
  }
  node.onclick = run;
  return node;
}

// Only read the requested page, and never interpret text as markup.
async function readPageText(page, stale) {
  const reader = page.streamTextContent().getReader();
  let text = '';
  try {
    while (!stale()) {
      const { done, value } = await reader.read();
      if (done) return text.trim() || '本页没有可提取的文字。';
      for (const item of value.items) {
        if (!item.str) continue;
        text += item.str + (item.hasEOL ? '\n' : '');
        if (text.length >= 65536) return text.slice(0, 65536) + '\n…本页文字较长，仅显示开头。';
      }
    }
    return '';
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function highlight(container, text, keyword) {
  container.replaceChildren();
  const query = keyword.trim();
  if (!query) { container.textContent = text; return; }
  let offset = 0;
  // Escape literal input and bound the number of nodes even on repetitive content.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  for (const match of text.matchAll(pattern)) {
    container.append(text.slice(offset, match.index), element('mark', '', match[0]));
    offset = match.index + match[0].length;
    if (container.childElementCount >= 256) break;
  }
  container.append(text.slice(offset));
  container.firstElementChild?.scrollIntoView({ block: 'nearest' });
}

/**
 * Attach a read-only PDF reader. The host owns authentication, cancellation,
 * permission prompts, the fallback and all original file actions.
 * @param {{viewer: HTMLElement, signal: AbortSignal,
 *   fetchWindow: (headers: Record<string, string>) => Promise<Response>,
 *   onFailure: (error: unknown) => void}} options
 * @returns {Promise<void>}
 */
export async function mountPdf({ viewer, signal, fetchWindow, onFailure }) {
  const [source] = await Promise.all([openPdfSource(fetchWindow), loadStyles()]);
  if (signal.aborted) return;
  const settings = {
    cMapUrl: new URL('cmaps/', vendor).href,
    standardFontDataUrl: new URL('standard_fonts/', vendor).href,
    wasmUrl: new URL('wasm/', vendor).href,
    useWasm: false, isEvalSupported: false, enableXfa: false, useSystemFonts: false,
    disableStream: true, disableAutoFetch: true,
    maxImageSize: 16 * 1024 * 1024, canvasMaxAreaInBytes: 32 * 1024 * 1024,
  };
  if ('data' in source) {
    settings.data = source.data;
  } else {
    const transport = new PDFDataRangeTransport(source.size, source.initial, true);
    transport.requestDataRange = (begin, end) => {
      if (signal.aborted) return;
      source.read(begin, end).then(bytes => {
        if (!signal.aborted) transport.onDataRange(begin, bytes);
      }).catch(onFailure);
    };
    settings.range = transport;
    settings.rangeChunkSize = source.chunk;
  }
  // A dedicated worker avoids global configuration and fake-worker/main-thread parsing.
  // If a read is rejected during initialization, terminate it without waiting on
  // PDF.js's graceful shutdown, which needs the outstanding range to resolve.
  const port = new Worker(workerURL, { type: 'module' });
  port.onerror = onFailure;
  const worker = new PDFWorker({ port });
  let revision = 0, rendering, resizeTimer, renderTimer, observer, activePage, pdf, task;
  function terminate() {
    worker.destroy();
    port.terminate();
  }
  signal.addEventListener('abort', () => {
    revision++;
    rendering?.cancel();
    observer?.disconnect();
    clearTimeout(resizeTimer);
    clearTimeout(renderTimer);
    if (pdf) task.destroy().then(terminate, terminate);
    else terminate();
  }, { once: true });
  task = getDocument({ ...settings, worker });
  pdf = await task.promise;
  if (signal.aborted) return;
  if (!pdf.numPages || pdf.numPages > 10000) throw new Error('Unsupported page count');

  let current = 1, zoom = 100, textMode = false, text = '';
  const root = element('section', 'ql-pdf');
  root.setAttribute('aria-label', 'PDF 阅读器');
  const bar = element('div', 'ql-pdf__bar');
  const pages = element('div', 'ql-pdf__group');
  const controls = element('div', 'ql-pdf__group');
  const stage = element('div', 'ql-pdf__stage');
  stage.tabIndex = 0;
  const status = element('span', 'ql-pdf__status');
  status.setAttribute('role', 'status');
  const field = element('input', 'ql-pdf__number');
  field.inputMode = 'numeric';
  field.maxLength = 5;
  field.setAttribute('aria-label', 'PDF 页码');
  field.onfocus = () => field.select();
  field.onchange = () => go(Number(field.value));
  field.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); go(Number(field.value)); }
  };
  const previous = button('上一页', 'chevron-left', () => go(current - 1));
  const next = button('下一页', 'chevron-right', () => go(current + 1));
  const minus = button('缩小', 'minus', () => setZoom(zoom - 25));
  const plus = button('放大', 'plus', () => setZoom(zoom + 25));
  const fit = button('适合宽度', '', () => setZoom(100));
  const toggle = button('本页文字', 'align-left', () => { textMode = !textMode; redraw(); });
  const search = element('input', 'ql-pdf__search');
  search.type = 'search';
  search.maxLength = 100;
  search.placeholder = '查找本页文字';
  search.setAttribute('aria-label', search.placeholder);
  const prose = element('div', 'ql-pdf__text');
  search.oninput = () => highlight(prose, text, search.value);
  pages.append(previous, field, element('span', 'ql-pdf__total', '/ ' + pdf.numPages), next);
  controls.append(minus, fit, plus, toggle);
  bar.append(pages, controls);
  root.append(bar, search, stage, status);
  viewer.replaceChildren(root);
  stage.onkeydown = event => {
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      go(current + (event.key === 'PageDown' ? 1 : -1));
    }
    // Quick Look owns file-to-file arrows, except when panning a zoomed PDF.
    if (stage.scrollWidth > stage.clientWidth && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.stopPropagation();
    }
  };

  function go(value) {
    if (Number.isInteger(value) && value > 0 && value <= pdf.numPages && value !== current) {
      current = value;
      redraw();
    }
    field.value = String(current);
  }
  function setZoom(value) {
    if (zoom === value) return;
    zoom = Math.max(50, Math.min(300, value));
    redraw();
  }
  function redraw() {
    if (signal.aborted) return;
    const token = ++revision;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => onFailure(new Error('PDF render timeout')), 30000);
    rendering?.cancel();
    rendering = null;
    const stale = () => revision !== token;
    draw(stale).catch(error => { if (!stale()) onFailure(error); });
  }
  async function draw(stale) {
    field.value = String(current);
    previous.disabled = current <= 1;
    next.disabled = current >= pdf.numPages;
    minus.disabled = zoom <= 50;
    plus.disabled = zoom >= 300;
    fit.textContent = zoom + '%';
    fit.setAttribute('aria-label', '适合宽度，当前缩放 ' + zoom + '%');
    minus.hidden = fit.hidden = plus.hidden = textMode;
    toggle.setAttribute('aria-pressed', String(textMode));
    search.hidden = !textMode;
    status.textContent = '正在读取第 ' + current + ' 页';
    stage.setAttribute('aria-busy', 'true');
    stage.replaceChildren();
    stage.scrollTo(0, 0);
    const page = await pdf.getPage(current);
    if (stale()) return;
    if (activePage !== page) activePage?.cleanup();
    activePage = page;
    if (textMode) {
      const value = await readPageText(page, stale);
      if (stale()) return;
      text = value;
      stage.append(prose);
      highlight(prose, text, search.value);
    } else {
      const base = page.getViewport({ scale: 1 });
      const width = Math.min(960, Math.max(1, stage.clientWidth - 24)) * zoom / 100;
      const height = width * base.height / base.width;
      if (!Number.isFinite(height) || height <= 0 || height > 32768) throw new Error('Invalid PDF page dimensions');
      const density = Math.min(devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (width * height)), 8192 / height);
      const viewport = page.getViewport({ scale: width * density / base.width });
      const canvas = element('canvas', 'ql-pdf__page');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = width + 'px';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'PDF 第 ' + current + ' 页');
      rendering = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE });
      await rendering.promise;
      if (stale()) return;
      rendering = null;
      stage.append(canvas);
    }
    clearTimeout(renderTimer);
    stage.setAttribute('aria-busy', 'false');
    status.textContent = '';
  }
  let width = root.clientWidth;
  observer = new ResizeObserver(() => {
    if (width === root.clientWidth) return;
    width = root.clientWidth;
    clearTimeout(resizeTimer);
    if (!textMode) resizeTimer = setTimeout(redraw, 120);
  });
  observer.observe(root);
  redraw();
}
