// @ts-check
/**
 * 已挂载的 select 增强实例（按 select 元素取；sync 刷新显示，destroy 拆掉增强并恢复原 select）。
 * @typedef {{sync: () => void, destroy: () => void}} ChoiceInstance
 */

/**
 * 对外暴露的产品控件接口（admin.js / index.js / vault-page.js 的 installVue 调用）。
 * @typedef {{
 *   installVue: (app: {directive:(name:string, hooks:object)=>unknown}) => void,
 *   mountChoice: (select: HTMLSelectElement) => void,
 *   syncChoice: (select: HTMLSelectElement) => void,
 *   destroyChoice: (select: HTMLSelectElement) => void
 * }} ProductControlsApi
 */

/* Product-only controls. The page owns the data and saves; this layer owns presentation and focus. */
(() => {
  'use strict';

  /** @type {WeakMap<HTMLSelectElement, ChoiceInstance>} */
  const instances = new WeakMap();
  let serial = 0;

  // Only opt-in tablists without an existing keyboard handler. Their existing click path remains authoritative.
  document.addEventListener('keydown', event => {
    // 事件目标是当前聚焦的 tab（webdav.html 里均为 <button role="tab">）。
    const tab = /** @type {Element|null} */ (event.target)?.closest?.('[role="tab"]');
    const group = tab?.parentElement;
    if (!group?.matches('[data-kv-tabkeys][role="tablist"]') || event.altKey || event.ctrlKey || event.metaKey) return;
    const tabs = Array.from(group.children).filter(node => node.matches('[role="tab"]:not(:disabled)'));
    const i = tabs.indexOf(tab);
    let next;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else if (event.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (i + tabs.length - 1) % tabs.length;
    else return;
    event.preventDefault();
    /** @type {HTMLElement} */ (tabs[next]).focus();
    /** @type {HTMLElement} */ (tabs[next]).click();
  });

  // A bounded, single-valued setting. Keep the actual select (and its existing Vue/form change contract).
  // Native fallback on browsers without top-layer popovers; never render an inaccessible/clipped fake menu.
  /**
   * 给一个 select 挂上弹出式单选增强（保留原 select 与其 change 契约；无顶层 popover 时不增强）。
   * @param {HTMLSelectElement} select - 待增强的 select（单选、有可读标签）
   * @returns {void}
   */
  function mountChoice(select) {
    if (instances.has(select) || !('showPopover' in HTMLElement.prototype)) return;
    const host = select.parentElement;
    const label = select.getAttribute('aria-label') || select.labels?.[0]?.textContent.trim();
    if (!label || select.multiple) return;
    const id = 'kv-choice-' + (++serial);
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'cfg-picker-val kv-choice-trigger';
    trigger.setAttribute('aria-controls', id);
    const hint = select.getAttribute('aria-describedby');
    if (hint) trigger.setAttribute('aria-describedby', hint);
    const value = document.createElement('span');
    const arrows = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arrows.setAttribute('viewBox', '0 0 24 24'); arrows.setAttribute('aria-hidden', 'true'); arrows.setAttribute('class','cfg-picker-arrows');
    const path = document.createElementNS(/** @type {string} */ (arrows.namespaceURI), 'path');
    path.setAttribute('d','m7 9 5-5 5 5m-10 6 5 5 5-5'); arrows.append(path);
    trigger.append(value, arrows);
    const panel = document.createElement('div');
    panel.id = id; panel.popover = 'auto'; panel.className = 'cfg-popover kv-choice-panel';
    panel.setAttribute('role', 'radiogroup'); panel.setAttribute('aria-label', label);
    panel.inert = true;
    panel.addEventListener('beforetoggle', event => { panel.inert = event.newState === 'closed'; });
    host.append(trigger, panel);
    trigger.popoverTargetElement = panel;
    select.hidden = true;

    const open = () => panel.matches(':popover-open');
    function sync() {
      value.textContent = select.selectedOptions[0]?.text || '请选择';
      trigger.setAttribute('aria-label', label + '：' + value.textContent);
      trigger.disabled = select.disabled || !select.options.length;
      trigger.setAttribute('aria-expanded', String(open()));
      if (trigger.disabled && open()) panel.hidePopover();
      else if (open()) {
        const radios=Array.from(panel.querySelectorAll('input'));
        const options=Array.from(select.options);
        // Only update the checkmarks of a panel still describing the same options.
        if(radios.length===options.length&&radios.every((radio,i)=>
          radio.parentElement?.querySelector(':scope > span')?.textContent===options[i].text&&radio.disabled===options[i].disabled))
          radios.forEach((radio,i)=>{radio.checked=options[i].selected;});
      }
    }
    function close(restoreFocus = false) {
      if (open()) panel.hidePopover();
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && !trigger.disabled && trigger.isConnected) trigger.focus();
    }
    function position() {
      if (!open()) return;
      const b = trigger.getBoundingClientRect(), edge = 8, gap = 4;
      const w = document.documentElement.clientWidth, h = document.documentElement.clientHeight;
      const below = h - b.bottom - edge - gap, above = b.top - edge - gap;
      const up = below < Math.min(panel.scrollHeight, 240) && above > below;
      panel.classList.toggle('is-up', up);
      panel.style.maxHeight = Math.min(360, Math.max(0, up ? above : below)) + 'px';
      panel.style.left = Math.max(edge, Math.min(b.right - panel.offsetWidth, w - edge - panel.offsetWidth)) + 'px';
      panel.style.top = Math.max(edge, up ? b.top - gap - panel.offsetHeight : b.bottom + gap) + 'px';
    }
    function commit(index) {
      if (select.disabled || !select.options[index] || select.options[index].disabled) return close();
      const changed = index !== select.selectedIndex;
      select.selectedIndex = index;
      close(true);
      if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
      sync();
    }
    function show() {
      if (open() || trigger.disabled) return;
      panel.replaceChildren();
      Array.from(select.options).forEach((option, i) => {
        const row = document.createElement('label');
        row.className = 'cfg-popover__opt kv-choice-row';
        const radio = document.createElement('input');
        radio.type = 'radio'; radio.name = id; radio.checked = option.selected; radio.disabled = option.disabled;
        // Keep focus inside until label activation. Otherwise a click on the
        // text can focus the surrounding page and dismiss before the radio click.
        row.addEventListener('mousedown', event => {
          if (event.button === 0 && event.target !== radio) event.preventDefault();
        });
        // Selection is committed on activation; arrow/Home/End only preview focus.
        radio.addEventListener('click', () => commit(i));
        const text = document.createElement('span'); text.textContent = option.text;
        const check = document.createElementNS(/** @type {string} */ (arrows.namespaceURI), 'svg');
        check.setAttribute('class','cfg-popover__check'); check.setAttribute('viewBox','0 0 24 24'); check.setAttribute('aria-hidden','true');
        const tick = document.createElementNS(/** @type {string} */ (arrows.namespaceURI),'path'); tick.setAttribute('d','m4 12 5 5 11-11'); check.append(tick);
        row.append(radio, text, check); panel.append(row);
      });
      panel.showPopover();
      trigger.setAttribute('aria-expanded', 'true');
      position();
      // 面板里只有 radio 输入框，首个可选的获得焦点。
      const firstInput = /** @type {HTMLInputElement|null} */ (panel.querySelector('input:checked:not(:disabled)') || panel.querySelector('input:not(:disabled)'));
      firstInput?.focus();
    }
    trigger.addEventListener('click', event => { event.preventDefault(); open() ? close(true) : show(); });
    trigger.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(); }
    });
    panel.addEventListener('keydown', event => {
      const radios = Array.from(panel.querySelectorAll('input:not(:disabled)'));
      const i = radios.indexOf(/** @type {Element} */ (event.target));
      if (i < 0) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
      // 到这里事件目标必是上面 radios 中的一个 radio 输入框。
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); /** @type {HTMLElement} */ (event.target).click(); return; }
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = radios.length - 1;
      else if (['ArrowDown','ArrowRight'].includes(event.key)) next = (i + 1) % radios.length;
      else if (['ArrowUp','ArrowLeft'].includes(event.key)) next = (i + radios.length - 1) % radios.length;
      else return;
      event.preventDefault(); /** @type {HTMLElement} */ (radios[next]).focus();
    });
    panel.addEventListener('focusout', event => {
      if (event.relatedTarget && !host.contains(/** @type {Node|null} */ (event.relatedTarget))) close();
    });
    function scroll(event) { if (!panel.contains(event.target)) position(); }
    panel.addEventListener('toggle', () => {
      trigger.setAttribute('aria-expanded', String(open()));
      if (open()) {
        window.addEventListener('resize', position); document.addEventListener('scroll', scroll, true);
      } else {
        window.removeEventListener('resize', position); document.removeEventListener('scroll', scroll, true);
      }
    });
    const destroy = () => {
      close(); window.removeEventListener('resize', position); document.removeEventListener('scroll', scroll, true);
      trigger.remove(); panel.remove(); select.hidden = false; instances.delete(select);
    };
    instances.set(select, { sync, destroy }); sync();
  }
  (/** @type {Window & {KVaultControls?: ProductControlsApi}} */ (window)).KVaultControls = Object.freeze({
    /**
     * 给 Vue app 装 product-choice 指令（select 增强；见 mountChoice）。
     * @param {any} app - Vue 应用实例
     * @returns {void}
     */
    installVue(app) {
      app.directive('product-choice', {
        mounted: mountChoice,
        updated: select => instances.get(select)?.sync(),
        unmounted: select => instances.get(select)?.destroy()
      });
    },
    mountChoice,
    syncChoice: select => instances.get(select)?.sync(),
    destroyChoice: select => instances.get(select)?.destroy()
  });
})();
