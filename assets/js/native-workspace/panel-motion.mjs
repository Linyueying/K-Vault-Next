// Local changes only. A route outside this section reads as null, so admission,
// initial render and the first render after a section change never animate twice.
// Vue stops the watcher with its view. The controlled panel stays mounted; never
// defer a read, recreate a picker, replay focus or wait for an outgoing panel.
export function watchPanel(watch, key, selector) {
  let alternate = false;
  watch(key, (next, previous, cleanup) => {
    if (previous == null || next == null || next === previous || typeof document === 'undefined') return;
    const el = document.querySelector(selector);
    if (!el || el.closest('[data-nv-enter], [data-native-covered], [data-perf=low]') ||
        globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    alternate = !alternate;
    const name = alternate ? 'paneItemIn' : 'riseInSm';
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
