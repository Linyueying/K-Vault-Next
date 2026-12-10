import { getContinuousSvgPath } from './corner-geometry.mjs';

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

const isPixel = value => /^(?:\d+\.?\d*|\.\d+)px$/.test(value);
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
    const d = getContinuousSvgPath({
      width: w - b, height: h - b, topLeftCornerRadius: tl, topRightCornerRadius: tr,
      bottomRightCornerRadius: br, bottomLeftCornerRadius: bl,
    });
    record.geometry = d ? { d, w, h, b } : null;
  }
  return record.geometry;
}

// The SVG is an image, not an embedded document. No source URL, markup or CSS
// from a page is inserted as geometry; colors must be recognized CSS colors.
const xml = text => text.replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[c]);
const imageURL = svg => 'data:image/svg+xml,' + encodeURIComponent(svg);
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
function bufferedSize(entry) {
  const modern = entry.borderBoxSize?.[0] || entry.borderBoxSize;
  if (modern && Number.isFinite(modern.inlineSize)) return modern;
  const el = entry.target, s = getComputedStyle(el), r = entry.contentRect;
  const side = name => parseFloat(s['padding' + name]) + parseFloat(s['border' + name + 'Width']);
  const w = r.width + side('Left') + side('Right'), h = r.height + side('Top') + side('Bottom');
  return /^(vertical|sideways)/.test(s.writingMode) ? { inlineSize:h, blockSize:w } : { inlineSize:w, blockSize:h };
}

function install(root) {
  if (!root.matches(ROOT) || !globalThis.CSS?.supports || typeof ResizeObserver !== 'function') return;
  const native = CSS.supports('border-shape', PATH_PROBE);
  const canSVG = CSS.supports('border-image', 'linear-gradient(red, blue) 0 fill / 0 / 0 stretch');
  if (!native && !canSVG) return;
  const candidates = new Map(), pending = new Set(), activeTransitions = new Map();
  const forced = matchMedia('(forced-colors: active)'), print = matchMedia('print');
  let frame = 0, svgOK = false;
  function enqueue(el) {
    const r = candidates.get(el);
    if (!r?.near || !r.size) return;
    pending.add(el);
    if (!frame) frame = requestAnimationFrame(flush);
  }
  function children(el, fn) {
    if (!(el instanceof HTMLElement)) return;
    fn(el);
    el.querySelectorAll(SELECTOR).forEach(fn);
  }
  function clear(el, r) {
    if (!r.renderer) return;
    const prop = r.renderer === 'native' ? 'border-shape' : IMAGE;
    if (el.style.getPropertyValue(prop) === r.wrote) el.style.removeProperty(prop);
    if (el.getAttribute(MARK) === r.renderer) el.removeAttribute(MARK);
    r.renderer = ''; r.wrote = ''; r.paintKey = ''; r.inline = el.getAttribute('style');
  }
  function resolve(el, r) {
    if (forced.matches || print.matches || !r.size || !el.isConnected) return null;
    // Respect entry-specific shapes and authored inline overrides.
    const marker = el.getAttribute(MARK);
    if (marker && marker !== r.renderer) return null;
    const inlinePath = el.style.getPropertyValue('border-shape');
    if (inlinePath && (r.renderer !== 'native' || inlinePath !== r.wrote)) return null;
    if (el.style.getPropertyValue(IMAGE) && (r.renderer !== 'svg' || el.style.getPropertyValue(IMAGE) !== r.wrote)) return null;
    const s = getComputedStyle(el);
    const cssPath = s.getPropertyValue('border-shape').trim();
    if (!inlinePath && cssPath && cssPath !== 'none') return null;
    if (r.renderer !== 'svg' && s.borderImageSource && s.borderImageSource !== 'none') return null;
    const g = outline(s, el, r);
    if (!g) return null;
    if (native) {
      return { mode:'native', key:r.geometryKey, value:() => 'path("' + g.d + '")' };
    }
    const inlineImage = el.style.getPropertyValue('border-image-source');
    if (!svgOK || s.backgroundImage !== 'none' || (inlineImage && inlineImage !== 'none')) return null;
    // A border-image paints the box but cannot clip descendant pixels. Preserve
    // existing media clip/backdrops/inset shadows rather than masking the host.
    if ((s.backdropFilter && s.backdropFilter !== 'none') ||
        (s.webkitBackdropFilter && s.webkitBackdropFilter !== 'none') ||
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
  function flush() {
    frame = 0;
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
          if (r.renderer !== next.mode || r.paintKey !== next.key || !el.style.getPropertyValue(prop)) {
            const value = next.value();
            writes.push(() => {
              if (r.renderer && r.renderer !== next.mode) clear(el, r);
              el.style.setProperty(prop, value);
              r.wrote = el.style.getPropertyValue(prop);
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
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) {
      const r = candidates.get(entry.target);
      if (r?.near) { r.size = bufferedSize(entry); enqueue(entry.target); }
    }
  });
  const popoverSelector = CSS.supports('selector(:popover-open)');
  const inTopLayer = el => (el.tagName === 'DIALOG' && el.open) ||
    (popoverSelector && el.hasAttribute('popover') && el.matches(':popover-open'));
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
      const w = el.offsetWidth, h = el.offsetHeight;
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
  for (const type of ['transitionend','transitioncancel']) {
    document.addEventListener(type, e => {
      if (!e.pseudoElement && /^(?:corner-(?:(?:top|bottom)-(?:left|right)-)?shape|border-(?:(?:top|bottom)-(?:left|right)-)?radius|border-(?:top|right|bottom|left)-width)$/.test(e.propertyName)) enqueue(e.target);
    }, { capture:true, passive:true });
  }
  if (!native) {
    // Fail open to ordinary CSS if an embedding policy blocks data: images.
    const test = new Image();
    test.onload = () => { svgOK = true; invalidate(); };
    test.src = imageURL('<svg xmlns="' + NS + '" width="1" height="1"/>');
    const related = target => {
      for (let el = target; el instanceof HTMLElement; el = el.parentElement) enqueue(el);
    };
    for (const type of ['pointerover', 'pointerout', 'pointerdown', 'pointerup', 'pointercancel', 'focusin', 'focusout']) {
      document.addEventListener(type, e => { related(e.target); related(e.relatedTarget); }, { capture:true, passive:true });
    }
    for (const type of ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel']) {
      document.addEventListener(type, e => {
        if (!/^border-(top|right|bottom|left)-color$/.test(e.propertyName) || e.pseudoElement || !candidates.get(e.target)?.near) return;
        const props = activeTransitions.get(e.target) || new Map();
        if (type === 'transitionrun' || type === 'transitionstart') props.set(e.propertyName, performance.now() + 2000);
        else props.delete(e.propertyName);
        if (props.size) activeTransitions.set(e.target, props); else activeTransitions.delete(e.target);
        enqueue(e.target);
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
