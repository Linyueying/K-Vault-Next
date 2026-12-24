// @ts-check
// Local changes only. A route outside this section reads as null, so admission,
// initial render and the first render after a section change never animate twice.
// Vue stops the watcher with its view. The controlled panel stays mounted; never
// defer a read, recreate a picker, replay focus or wait for an outgoing panel.
/** @template T
 * @param {(source:()=>T, changed:(next:T, previous:T, cleanup:(effect:()=>void)=>void)=>void, options:{flush:'post'})=>unknown} watch
 * @param {()=>T} key Current local panel; a null value means no active view.
 * @param {string} selector
 * @returns {void}
 */
export function watchPanel(watch, key, selector) {
  let alternate = false;
  watch(key, (next, previous, cleanup) => {
    if (previous == null || next == null || next === previous || typeof document === 'undefined') return;
    const el = document.querySelector(selector);
    if (!el || el.closest('[data-nv-enter], [data-nv-panel-enter], [data-native-covered], [data-perf=low]') ||
        globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    alternate = !alternate;
    const name = alternate ? 'paneItemIn' : 'riseInSm';
    /** @param {AnimationEvent} [event] Also invoked without an event on watcher cleanup. */
    const clear = event => {
      if (event && (event.target !== el || event.animationName !== name)) return;
      el.removeAttribute('data-nv-panel-enter');
      el.removeEventListener('animationend', clear);
      el.removeEventListener('animationcancel', clear);
    };
    // Alternate existing design-system keyframes so quick tab presses can
    // interrupt the last entrance without scheduling a frame or forcing layout.
    el.setAttribute('data-nv-panel-enter', alternate ? 'a' : 'b');
    el.addEventListener('animationend', clear);
    el.addEventListener('animationcancel', clear);
    cleanup(clear);
  }, {flush:'post'});
}

/** Measure the selected target in its track, independent of scroll and press scale.
 * @param {HTMLElement|null} track
 * @param {string} selector
 * @param {boolean} [travel] Only animate deliberate changes in a visible track.
 * @returns {void}
 */
export function alignMarker(track, selector, travel = false) {
  const active = track?.querySelector(selector);
  if (!track || !(active instanceof HTMLElement)) return;
  const {offsetLeft:x,offsetTop:y,offsetWidth:w,offsetHeight:h} = active;
  if (active.offsetParent !== track || !w || !h) {
    track.removeAttribute('data-nv-marker');
    return;
  }
  const pos = `translate3d(${x}px,${y}px,0)`;
  if (!travel && track.style.getPropertyValue('--nv-pose') === pos &&
      track.style.getPropertyValue('--nv-span') === w+'px' &&
      track.style.getPropertyValue('--nv-height') === h+'px' && track.hasAttribute('data-nv-marker')) return;
  track.toggleAttribute('data-nv-travel',travel && track.hasAttribute('data-nv-marker'));
  track.style.setProperty('--nv-pose',pos);
  track.style.setProperty('--nv-span',w+'px');
  track.style.setProperty('--nv-height',h+'px');
  track.setAttribute('data-nv-marker','');
}

/** Keep a local tab marker aligned through wrapping, font changes and remounts.
 * @param {Function} watch Vue watcher bound to the current component
 * @param {{value: HTMLElement|null}} track Template ref for the tablist
 * @param {() => string|null} selection Active tab or null outside the section
 * @returns {void}
 */
export function watchTabs(watch, track, selection) {
  if (typeof ResizeObserver === 'undefined') return;
  const align = travel => alignMarker(track.value, '[role=tab][aria-selected=true]', travel);
  watch(track, (el, _, cleanup) => {
    if (!el) return;
    align(false);
    const resize = new ResizeObserver(() => align(false));
    resize.observe(el);
    for (const tab of el.children) resize.observe(tab);
    cleanup(() => resize.disconnect());
  }, {flush:'post'});
  watch(selection, (next, previous) => {
    if (next != null) align(previous != null);
  }, {flush:'post'});
}
