import { getContinuousSvgPath } from '../vendor/smoothed-corners/path.mjs';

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
  '.spotlight', '.dock-item', '.dock-item__ico', '.admin-dock', '.dock__indicator', '.dock__btn',
  '.card-thumb', '.row-thumb', '.state-box', 'body > .box', '#viewer', '.ql-reader-bar',
  '.ql-button', '.stack-card', '.stack-card__media', '.gallery-tile',
  '.gallery-tile__media', '.film-frame', '.film-frame__media', '.stack__controls',
  '[data-smoothed-surface]',
].join(',');
const PATH_PROBE = 'path("M 0 0 H 20 V 20 H 0 Z")';
const SMOOTHING = 0.6;
const CORNERS = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'];
const SIDES = ['Top', 'Right', 'Bottom', 'Left'];

function radiusInPixels(value) {
  // Leave elliptical and percentage radii to the original CSS profile.
  const match = /^(\d+(?:\.\d+)?)px$/.exec(value);
  return match ? Number(match[1]) : NaN;
}

function pathValue(style, width, height) {
  const profile = style.getPropertyValue('corner-shape').trim();
  if (profile === 'superellipse(1)' || profile === 'round') return '';
  const radii = CORNERS.map(corner => radiusInPixels(style['border' + corner + 'Radius']));
  if (!radii.every(Number.isFinite) || !radii.some(radius => radius > 0)) return '';

  // A single path is stroked on the half-border box. Leave custom borders,
  // e.g. the dashed upload target, and nonuniform borders to the CSS renderer.
  const [weight, ...others] = SIDES.map(side => parseFloat(style['border' + side + 'Width']));
  if (!Number.isFinite(weight) || others.some(value => value !== weight)) return '';
  if (weight && SIDES.some(side => style['border' + side + 'Style'] !== 'solid' ||
      style['border' + side + 'Color'] !== style.borderTopColor)) return '';

  const w = width - weight;
  const h = height - weight;
  if (!(w > 0 && h > 0)) return '';
  const [tl, tr, br, bl] = radii.map(radius => Math.max(0, radius - weight / 2));
  const path = getContinuousSvgPath({
    width: w, height: h,
    topLeftCornerRadius: tl, topRightCornerRadius: tr,
    bottomRightCornerRadius: br, bottomLeftCornerRadius: bl,
    cornerSmoothing: SMOOTHING,
  });
  return path ? 'path("' + path + '")' : '';
}

function install() {
  const root = document.documentElement;
  if (!root.matches(ROOT) || !globalThis.CSS?.supports('border-shape', PATH_PROBE) ||
      !CSS.supports('corner-shape', 'superellipse(2)') ||
      typeof ResizeObserver !== 'function') return;

  const observed = new Map();
  const pending = new Set();
  let frame = 0;
  function enqueue(el) {
    pending.add(el);
    if (!frame) frame = requestAnimationFrame(flush);
  }
  function clearOwnedPath(el, record) {
    if (record.owned && el.style.getPropertyValue('border-shape') === record.owned) {
      el.style.removeProperty('border-shape');
    }
    record.owned = '';
  }
  function flush() {
    frame = 0;
    const updates = [];
    for (const el of pending) {
      const record = observed.get(el);
      if (!el.isConnected || !record?.size) continue;
      const inline = el.style.getPropertyValue('border-shape');
      if (inline && inline !== record.owned) continue;
      const style = getComputedStyle(el);
      const authored = style.getPropertyValue('border-shape').trim();
      if (!record.owned && authored && authored !== 'none') continue;
      const { inlineSize, blockSize } = record.size;
      const vertical = /^(vertical|sideways)/.test(style.writingMode);
      const value = pathValue(style, vertical ? blockSize : inlineSize, vertical ? inlineSize : blockSize);
      if (value !== record.requested || (!inline && value)) updates.push([el, record, value]);
    }
    pending.clear();
    for (const [el, record, value] of updates) {
      record.requested = value;
      if (value) {
        el.style.setProperty('border-shape', value);
        record.owned = el.style.getPropertyValue('border-shape');
      } else {
        clearOwnedPath(el, record);
      }
    }
  }
  const sizes = new ResizeObserver(entries => {
    for (const {target, borderBoxSize} of entries) {
      const record = observed.get(target), box = borderBoxSize?.[0];
      if (!record || !box) continue;
      record.size = box;
      enqueue(target);
    }
  });
  function sync(el) {
    const record = observed.get(el);
    if (el.matches(SELECTOR) && el.isConnected) {
      if (record) {
        enqueue(el);
      } else {
        observed.set(el, { size: null, owned: '', requested: '' });
        sizes.observe(el, { box: 'border-box' });
      }
    } else if (record) {
      observed.delete(el);
      sizes.unobserve(el);
      pending.delete(el);
      clearOwnedPath(el, record);
    }
  }
  function scan(el) {
    if (!(el instanceof HTMLElement)) return;
    sync(el);
    el.querySelectorAll(SELECTOR).forEach(sync);
  }
  scan(document.body);
  new MutationObserver(records => {
    let checkRemoved = false;
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target === root) {
          for (const item of observed.keys()) enqueue(item);
        } else if (record.target instanceof HTMLElement) {
          sync(record.target);
        }
      } else {
        record.addedNodes.forEach(scan);
        checkRemoved ||= [...record.removedNodes].some(node => node instanceof HTMLElement);
      }
    }
    if (checkRemoved) {
      for (const el of observed.keys()) {
        if (!el.isConnected) sync(el);
      }
    }
  }).observe(root, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'data-theme', 'dir', 'data-corner-profile', 'data-smoothed-surface'],
  });
}

install();
