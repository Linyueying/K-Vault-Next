// @ts-check
// Continuous rounded corners for product surfaces (border-shape with an SVG
// border-image fallback). Pure presentation: no page data, requests or auth.
import { getContinuousSvgPath } from './corner-geometry.mjs';

/**
 * SVG 边框几何（outline 算出的中心线路径与盒尺寸；b 为边框宽度）。
 * @typedef {{d: string, w: number, h: number, b: number}} CornerGeometry
 */

/**
 * 单个候选元素的渲染记录（candidates Map 的值；size 由 ResizeObserver 供给，
 * near 由 IntersectionObserver 供给；geometryKey / paintKey 用于判断是否需要重绘）。
 * @typedef {{
 *   near: boolean, intersects?: boolean, renderer: ''|'native'|'svg', wrote: string,
 *   geometry: CornerGeometry|null, geometryKey?: string,
 *   size?: {inlineSize: number, blockSize: number}|null,
 *   paintKey?: string, inline?: string|null, wasTopLayer?: boolean
 * }} CornerRecord
 */

/**
 * 可写入的边框渲染方案（native 用 border-shape，svg 用 border-image）。
 * @typedef {{mode: 'native'|'svg', key: string, value: () => string}} CornerPaint
 */

const ROOT = '[data-product-corners]';
const SELECTOR = [
  // Shared surfaces and form controls.
  'dialog', '.modal', '.dialog-panel', '.modal-card', '.cfg-group', '.cfg-popover',
  '.kv-command-surface', '.kv-choice-panel', '.card', '.liquid-card', '.ui-group',
  '.kv-transfer-card', '.kv-segment', '.kv-segment__item',
  '.search-box', '.input', '.select', '.textarea', '.field-input', '.cfg-input',
  '.dialog-input', '.btn', '.tool-btn',
  // Page-owned surfaces, not arbitrary content and not every rendered node.
  '.vault-card', '.vault-row', '.vault-gateway', '.vault-surface', '.home-work-card', '.home-row',
  '.spotlight', '.dock-item', '.dock-item__ico', '.kv-bottom-dock', '.dock__indicator', '.dock__btn',
  '.card-thumb', '.row-thumb', '.state-box', 'body > .box', '#viewer', '.ql-reader-bar',
  '.ql-button', '.stack-card', '.stack-card__media', '.gallery-tile',
  '.gallery-tile__media', '.film-frame', '.film-frame__media', '.stack__controls',
  '[data-smoothed-surface]',
].join(',');
const PATH_PROBE = 'path("M 0 0 H 20 V 20 H 0 Z")';
const RADII = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'];
const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
const MARK = 'data-kv-corner-renderer', IMAGE = '--kv-corner-image';
const ROUND = '[data-corner-profile="round"], .btn--icon, .act, input[type="radio"], input[type="range"], progress, meter';
const MAX_PER_FRAME = 64;
const NS = 'http://www.w3.org/2000/svg';

/**
 * 是否为像素值（如 '8px'；其它单位一律不处理）。
 * @param {string} value - CSS 长度值
 * @returns {boolean}
 */
const isPixel = value => /^(?:\d+\.?\d*|\.\d+)px$/.test(value);
/**
 * 算出元素的边框中心线几何（圆角须全为像素值、边框须等宽实线同色；否则返回 null）。
 * @param {CSSStyleDeclaration} style - 元素计算样式
 * @param {Element} el - 候选元素
 * @param {CornerRecord} record - 渲染记录（调用方已保证 size 非空）
 * @returns {CornerGeometry|null}
 */
function outline(style, el, record) {
  if (el.matches(ROUND) || ['round', 'superellipse(1)'].includes(style.getPropertyValue('corner-shape').trim())) return null;
  const radii = RADII.map(c => style['border' + c + 'Radius']);
  if (!radii.every(isPixel)) return null;
  const weights = SIDES.map(s => parseFloat(style['border' + s + 'Width']));
  const b = weights[0];
  if (!Number.isFinite(b) || weights.some(i => i !== b)) return null;
  if (b && SIDES.some(s => style['border' + s + 'Style'] !== 'solid' ||
      style['border' + s + 'Color'] !== style.borderTopColor)) return null;
  const vertical = /^(vertical|sideways)/.test(style.writingMode);
  const { inlineSize, blockSize } = record.size;
  const w = vertical ? blockSize : inlineSize, h = vertical ? inlineSize : blockSize;
  const key = [w, h, b, ...radii].join('/');
  if (record.geometryKey !== key) {
    record.geometryKey = key;
    const [tl, tr, br, bl] = radii.map(v => Math.max(0, parseFloat(v) - b / 2));
    // corner-geometry.mjs 未标注解，tsc 从解构推断出的入参类型缺 width/height
    // （实参里它俩是必填的）；先抽为同值局部变量再传，避免对象字面量的多余属性检查。
    /** @type {{width: number, height: number, topLeftCornerRadius: number, topRightCornerRadius: number, bottomRightCornerRadius: number, bottomLeftCornerRadius: number}} */
    const opts = {
      width: w - b, height: h - b, topLeftCornerRadius: tl, topRightCornerRadius: tr,
      bottomRightCornerRadius: br, bottomLeftCornerRadius: bl,
    };
    const d = getContinuousSvgPath(opts);
    record.geometry = d ? { d, w, h, b } : null;
  }
  return record.geometry;
}

// The SVG is an image, not an embedded document. No source URL, markup or CSS
// from a page is inserted as geometry; colors must be recognized CSS colors.
/**
 * 转义 SVG 属性值里的 XML 特殊字符。
 * @param {string} text - 原文本
 * @returns {string}
 */
const xml = text => text.replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[c]);
/**
 * 把 SVG 文本包成 data: URL（border-image 用）。
 * @param {string} svg - SVG 文本
 * @returns {string}
 */
const imageURL = svg => 'data:image/svg+xml,' + encodeURIComponent(svg);
/**
 * 按边框几何生成 SVG 边框图片的 CSS 值（参数非法时返回空串，即不写边框图片）。
 * @param {CornerGeometry} geometry - 边框几何
 * @param {string} fill - 填充色
 * @param {string} stroke - 描边色（无边框时为 'none'）
 * @returns {string} `url("data:image/svg+xml,...")` 或 ''
 */
export function createSvgBorderImage({ d, w, h, b }, fill, stroke) {
  // Same centerline as CSS border-shape's half-border-box. Border-image paints
  // once in border-box coordinates. No wrapper, extra pseudo, clip or stacking.
  if (typeof d !== 'string' || !d || ![w,h,b].every(Number.isFinite) || w <= 0 || h <= 0 ||
      b < 0 || typeof fill !== 'string' || typeof stroke !== 'string') return '';
  const svg = '<svg xmlns="' + NS + '" width="' + w + '" height="' + h +
    '" viewBox="0 0 ' + w + ' ' + h + '"><path d="' + xml(d) + '" transform="translate(' + b / 2 + ' ' +
    b / 2 + ')" fill="' + xml(fill) + '" stroke="' + xml(stroke) +
    '" stroke-width="' + b + '"/></svg>';
  return 'url("' + imageURL(svg) + '")';
}
/**
 * 取元素的 border-box 尺寸（新版取 borderBoxSize 首项，旧版取单个对象；都没有时由 contentRect + 内边距/边框算出）。
 * @param {ResizeObserverEntry} entry - 尺寸变化条目
 * @returns {{inlineSize: number, blockSize: number}}
 */
function bufferedSize(entry) {
  const modern = /** @type {any} */ (entry.borderBoxSize?.[0] || entry.borderBoxSize);
  if (modern && Number.isFinite(modern.inlineSize)) return modern;
  const el = entry.target, s = getComputedStyle(el), r = entry.contentRect;
  const side = name => parseFloat(s['padding' + name]) + parseFloat(s['border' + name + 'Width']);
  const w = r.width + side('Left') + side('Right'), h = r.height + side('Top') + side('Bottom');
  return /^(vertical|sideways)/.test(s.writingMode) ? { inlineSize:h, blockSize:w } : { inlineSize:w, blockSize:h };
}

/**
 * 在根元素下安装圆角渲染（原生 border-shape 优先，否则用 SVG border-image；
 * 不支持时直接返回，不改任何样式）。
 * @param {Element} root - 根元素（通常是 document.documentElement）
 * @returns {void}
 */
function install(root) {
  if (!root.matches(ROOT) || !globalThis.CSS?.supports || typeof ResizeObserver !== 'function') return;
  const native = CSS.supports('border-shape', PATH_PROBE);
  const canSVG = CSS.supports('border-image', 'linear-gradient(red, blue) 0 fill / 0 / 0 stretch');
  if (!native && !canSVG) return;
  /** @type {Map<Element, CornerRecord>} */
  const candidates = new Map();
  /** @type {Set<Element>} */
  const pending = new Set();
  /** @type {Map<Element, Map<string, number>>} */
  const activeTransitions = new Map();
  const forced = matchMedia('(forced-colors: active)'), print = matchMedia('print');
  let frame = 0, svgOK = false;
  /**
   * 把元素排入下一帧绘制（未进入视口附近或无尺寸时不排）。
   * @param {Element} el - 候选元素
   * @returns {void}
   */
  function enqueue(el) {
    const r = candidates.get(el);
    if (!r?.near || !r.size) return;
    pending.add(el);
    if (!frame) frame = requestAnimationFrame(flush);
  }
  /**
   * 对元素自身及其后代候选元素各调一次 fn（非元素节点跳过）。
   * @param {Node} el - 起点节点
   * @param {(el: Element) => void} fn - 处理函数
   * @returns {void}
   */
  function children(el, fn) {
    if (!(el instanceof HTMLElement)) return;
    fn(el);
    el.querySelectorAll(SELECTOR).forEach(fn);
  }
  /**
   * 清掉元素上本模块写过的边框样式与标记（只清自己写过的值）。
   * @param {Element} el - 候选元素
   * @param {CornerRecord} r - 渲染记录
   * @returns {void}
   */
  function clear(el, r) {
    if (!r.renderer) return;
    const host = /** @type {HTMLElement} */ (el);
    const prop = r.renderer === 'native' ? 'border-shape' : IMAGE;
    if (host.style.getPropertyValue(prop) === r.wrote) host.style.removeProperty(prop);
    if (el.getAttribute(MARK) === r.renderer) el.removeAttribute(MARK);
    r.renderer = ''; r.wrote = ''; r.paintKey = ''; r.inline = el.getAttribute('style');
  }
  /**
   * 算出元素当前应有的渲染方案（强制颜色/打印、未连接、行内覆盖、已有边框图片等情况返回 null）。
   * @param {Element} el - 候选元素
   * @param {CornerRecord} r - 渲染记录（调用方已保证 size 非空）
   * @returns {CornerPaint|null}
   */
  function resolve(el, r) {
    if (forced.matches || print.matches || !r.size || !el.isConnected) return null;
    // Respect entry-specific shapes and authored inline overrides.
    const host = /** @type {HTMLElement} */ (el);
    const marker = el.getAttribute(MARK);
    if (marker && marker !== r.renderer) return null;
    const inlinePath = host.style.getPropertyValue('border-shape');
    if (inlinePath && (r.renderer !== 'native' || inlinePath !== r.wrote)) return null;
    if (host.style.getPropertyValue(IMAGE) && (r.renderer !== 'svg' || host.style.getPropertyValue(IMAGE) !== r.wrote)) return null;
    const s = getComputedStyle(el);
    const cssPath = s.getPropertyValue('border-shape').trim();
    if (!inlinePath && cssPath && cssPath !== 'none') return null;
    if (r.renderer !== 'svg' && s.borderImageSource && s.borderImageSource !== 'none') return null;
    const g = outline(s, el, r);
    if (!g) return null;
    if (native) {
      return { mode:'native', key:r.geometryKey, value:() => 'path("' + g.d + '")' };
    }
    const inlineImage = host.style.getPropertyValue('border-image-source');
    if (!svgOK || s.backgroundImage !== 'none' || (inlineImage && inlineImage !== 'none')) return null;
    // A border-image paints the box but cannot clip descendant pixels. Preserve
    // existing media clip/backdrops/inset shadows rather than masking the host.
    // webkitBackdropFilter 不在 TS DOM lib 里；旧 WebKit 用它做毛玻璃，须与 backdropFilter 同判。
    const webkitBackdrop = /** @type {string|undefined} */ (/** @type {any} */ (s).webkitBackdropFilter);
    if ((s.backdropFilter && s.backdropFilter !== 'none') ||
        (webkitBackdrop && webkitBackdrop !== 'none') ||
        s.boxShadow.includes('inset') ||
        ((s.overflowX !== 'visible' || s.overflowY !== 'visible') &&
          el.matches('.row-thumb,.card-thumb,.gallery-tile__media,.stack-card__media,.film-frame__media,[data-corner-media]') &&
          el.querySelector('img,picture,canvas,video,iframe'))) return null;
    let fill = s.getPropertyValue('--kv-corner-fill').trim();
    if (!fill || !CSS.supports('color', fill) || /(?:light-dark|var)\s*\(/i.test(fill)) return null;
    fill = fill.replace(/\bcurrentColor\b/ig, s.color);
    const stroke = g.b ? s.borderTopColor : 'none';
    return { mode:'svg', key:r.geometryKey + '/' + fill + '/' + stroke, value:() => createSvgBorderImage(g, fill, stroke) };
  }
  /**
   * 执行一帧绘制（每帧最多 64 个元素，超时提前停；写操作集中在最后批量执行）。
   * @returns {void}
   */
  function flush() {
    frame = 0;
    /** @type {Array<() => void>} */
    const writes = [];
    let processed = 0;
    const start = performance.now();
    for (const el of pending) {
      pending.delete(el);
      const r = candidates.get(el);
      if (r?.near && el.isConnected) {
        const next = resolve(el, r);
        if (!next) {
          if (r.renderer) writes.push(() => clear(el, r));
        } else {
          const prop = next.mode === 'svg' ? IMAGE : 'border-shape';
          if (r.renderer !== next.mode || r.paintKey !== next.key || !/** @type {HTMLElement} */ (el).style.getPropertyValue(prop)) {
            const value = next.value();
            writes.push(() => {
              const host = /** @type {HTMLElement} */ (el);
              if (r.renderer && r.renderer !== next.mode) clear(el, r);
              host.style.setProperty(prop, value);
              r.wrote = host.style.getPropertyValue(prop);
              if (!r.wrote) { clear(el, r); return; }
              r.paintKey = next.key; r.renderer = next.mode;
              el.setAttribute(MARK, next.mode);
              r.inline = el.getAttribute('style');
            });
          }
        }
      }
      if (++processed >= MAX_PER_FRAME || (processed >= 8 && performance.now() - start > 6)) break;
    }
    writes.forEach(write => write());
    // Only animated, visible border colors need paint samples. Abandoned
    // transitions cannot sustain a frame loop (expiry also covers old WebKit).
    const now = performance.now();
    for (const [el, props] of activeTransitions) {
      for (const [prop, deadline] of props) if (deadline <= now) props.delete(prop);
      if (!props.size || !candidates.get(el)?.near) activeTransitions.delete(el);
      else enqueue(el);
    }
    if (pending.size && !frame) frame = requestAnimationFrame(flush);
  }
  /** 尺寸变化时更新记录并排入绘制（只处理已进入视口附近的元素）。 */
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) {
      const r = candidates.get(entry.target);
      if (r?.near) { r.size = bufferedSize(entry); enqueue(entry.target); }
    }
  });
  const popoverSelector = CSS.supports('selector(:popover-open)');
  /**
   * 元素是否在顶层（打开的 dialog，或已打开的 popover）。
   * @param {Element} el - 候选元素
   * @returns {boolean}
   */
  const inTopLayer = el => (el.tagName === 'DIALOG' && /** @type {HTMLDialogElement} */ (el).open) ||
    (popoverSelector && el.hasAttribute('popover') && el.matches(':popover-open'));
  /**
   * 更新元素的"在视口附近"状态（离开时取消观察并清掉渲染；刚打开的顶层元素先用 offset 尺寸播种）。
   * @param {Element} el - 候选元素
   * @param {CornerRecord} r - 渲染记录
   * @returns {void}
   */
  function visibility(el, r) {
    const eager = inTopLayer(el);
    const near = !viewport || r.intersects || eager;
    if (r.near !== near) {
      r.near = near;
      if (near) sizes.observe(el, { box:'border-box' });
      else {
        sizes.unobserve(el); r.size = null; pending.delete(el); activeTransitions.delete(el);
        clear(el,r); r.geometry = null; r.geometryKey = '';
      }
    }
    if (eager && !r.wasTopLayer) {
      // Opening a top-layer element may precede its first nonzero observer
      // delivery. Seed only this interactive surface; the observer then supplies
      // fractional sizes. offsetWidth/Height ignore entry transforms.
      const host = /** @type {HTMLElement} */ (el);
      const w = host.offsetWidth, h = host.offsetHeight;
      if (w > 0 && h > 0) {
        const vertical = /^(vertical|sideways)/.test(getComputedStyle(el).writingMode);
        r.size = { inlineSize:vertical ? h : w, blockSize:vertical ? w : h };
        enqueue(el);
      }
    }
    r.wasTopLayer = eager;
  }
  const viewport = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const r = candidates.get(target);
      if (!r) continue;
      r.intersects = isIntersecting; visibility(target,r);
    }
  }, { rootMargin:'200px' }) : null;
  /**
   * 同步单个元素（在视口内且匹配选择器时建记录并观察，否则清掉并取消观察）。
   * @param {Element} el - 候选元素
   * @returns {void}
   */
  function sync(el) {
    let r = candidates.get(el);
    if (el.isConnected && el.matches(SELECTOR)) {
      if (!r) {
        r = { near:false, intersects:false, renderer:'', wrote:'', geometry:null };
        candidates.set(el,r);
        viewport?.observe(el);
      }
      visibility(el,r);
      enqueue(el);
    } else if (r) {
      clear(el,r); candidates.delete(el); pending.delete(el); activeTransitions.delete(el);
      viewport?.unobserve(el); sizes.unobserve(el);
    }
  }
  document.addEventListener('toggle', e => { if (e.target instanceof HTMLElement) sync(e.target); }, true);
  /** 强制颜色 / 打印 / 深色模式变化时重排全部候选元素。 */
  const invalidate = () => {
    if (forced.matches || print.matches) {
      for (const [el,r] of candidates) clear(el,r);
    }
    for (const el of candidates.keys()) enqueue(el);
  };
  ['(forced-colors: active)', 'print', '(prefers-color-scheme: dark)'].forEach(query => {
    const mq = matchMedia(query);
    if (mq.addEventListener) mq.addEventListener('change', invalidate);
    else mq.addListener(invalidate);
  });
  // CSS can still report the old corner profile on the first mutation frame
  // (including a 0.01ms reduced-motion transition). Resample the actual final
  // geometry once instead of continuously polling every candidate.
  for (const type of /** @type {Array<'transitionend'|'transitioncancel'>} */ (['transitionend','transitioncancel'])) {
    document.addEventListener(type, e => {
      // 过渡事件的目标是元素（圆角/半径/边框宽度变化时重排）。
      if (!e.pseudoElement && /^(?:corner-(?:(?:top|bottom)-(?:left|right)-)?shape|border-(?:(?:top|bottom)-(?:left|right)-)?radius|border-(?:top|right|bottom|left)-width)$/.test(e.propertyName)) enqueue(/** @type {Element} */ (e.target));
    }, { capture:true, passive:true });
  }
  if (!native) {
    // Fail open to ordinary CSS if an embedding policy blocks data: images.
    const test = new Image();
    test.onload = () => { svgOK = true; invalidate(); };
    test.src = imageURL('<svg xmlns="' + NS + '" width="1" height="1"/>');
    /**
     * 从事件目标向上逐级重排祖先元素（指针/焦点事件只影响目标及其祖先的边框）。
     * @param {EventTarget|null} target - 事件目标
     * @returns {void}
     */
    const related = target => {
      for (let el = target; el instanceof HTMLElement; el = el.parentElement) enqueue(el);
    };
    for (const type of /** @type {Array<'pointerover'|'pointerout'|'pointerdown'|'pointerup'|'pointercancel'|'focusin'|'focusout'>} */ (['pointerover', 'pointerout', 'pointerdown', 'pointerup', 'pointercancel', 'focusin', 'focusout'])) {
      document.addEventListener(type, e => { related(e.target); related(e.relatedTarget); }, { capture:true, passive:true });
    }
    for (const type of /** @type {Array<'transitionrun'|'transitionstart'|'transitionend'|'transitioncancel'>} */ (['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel'])) {
      document.addEventListener(type, e => {
        // 边框颜色过渡的目标是元素；2 秒内持续采样边框色，过期后停止。
        const target = /** @type {Element} */ (e.target);
        if (!/^border-(top|right|bottom|left)-color$/.test(e.propertyName) || e.pseudoElement || !candidates.get(target)?.near) return;
        const props = activeTransitions.get(target) || new Map();
        if (type === 'transitionrun' || type === 'transitionstart') props.set(e.propertyName, performance.now() + 2000);
        else props.delete(e.propertyName);
        if (props.size) activeTransitions.set(target, props); else activeTransitions.delete(target);
        enqueue(target);
      }, { capture:true, passive:true });
    }
  }
  children(document.body, sync);
  window.addEventListener('resize', invalidate, { passive:true });
  new MutationObserver(records => {
    for (const rec of records) {
      if (!(rec.target instanceof HTMLElement)) continue;
      if (rec.type === 'attributes') {
        if (rec.attributeName === 'style' && candidates.get(rec.target)?.inline === rec.target.getAttribute('style')) continue;
        if (rec.target === root) invalidate();
        else {
          sync(rec.target);
          // Authored state classes on a container may control descendant paint.
          if (rec.attributeName !== 'style') rec.target.querySelectorAll(SELECTOR).forEach(enqueue);
        }
      } else {
        rec.addedNodes.forEach(node => children(node, sync));
        rec.removedNodes.forEach(node => { if (!node.isConnected) children(node, sync); });
        enqueue(rec.target);
      }
    }
  }).observe(root, {
    childList:true, subtree:true, attributes:true,
    attributeFilter:['class','style','data-theme','dir','data-corner-profile','data-smoothed-surface','open','disabled','aria-selected','aria-expanded'],
  });
}

if (typeof document !== 'undefined') install(document.documentElement);
