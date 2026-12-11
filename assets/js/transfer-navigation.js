// @ts-check
/** @typedef {{ watch: (check: () => boolean) => () => void, hasActive: () => boolean, offerLogin: (href: string) => boolean }} TransferNavigation */
// Leave in-document work running; shared history in another tab never owns a task.
(function (win, doc) {
  'use strict';
  if (win.KVaultTransferNavigation) return;
  /** @type {Set<() => boolean>} */
  const checks = new Set();
  /** @type {HTMLDialogElement} */ let dialog;
  /** @type {HTMLAnchorElement} */ let next;
  /** @type {HTMLElement} */ let opener;
  /** Register additional task ownership that only this document can observe (e.g. guest uploads).
   * @param {() => boolean} check @returns {() => void} */
  function watch(check) {
    checks.add(check);
    return () => { checks.delete(check); };
  }
  /** @returns {boolean} */
  function active() {
    return Boolean(win.KVaultTransferCenter?.hasLocalActive?.()) || [...checks].some(check => check());
  }
  function getDialog() {
    if (dialog) return dialog;
    dialog = doc.createElement('dialog');
    dialog.className = 'kv-transfer-leave';
    dialog.setAttribute('aria-labelledby', 'kv-transfer-leave-title');
    dialog.setAttribute('aria-describedby', 'kv-transfer-leave-detail');
    const title = doc.createElement('h2'), detail = doc.createElement('p'), actions = doc.createElement('div');
    title.id = 'kv-transfer-leave-title'; title.textContent = '本页还有传输任务';
    detail.id = 'kv-transfer-leave-detail'; detail.textContent = '离开可能中断任务。可以在新标签页打开目标，保留本页继续传输。';
    const stay = doc.createElement('button');
    stay.type = 'button'; stay.className = 'btn'; stay.textContent = '留在本页'; stay.autofocus = true;
    stay.addEventListener('click', () => dialog.close());
    next = doc.createElement('a');
    next.className = 'btn btn--primary'; next.textContent = '在新标签页打开'; next.target = '_blank'; next.rel = 'noopener noreferrer';
    next.addEventListener('click', () => dialog.close());
    actions.append(stay, next);
    dialog.append(title, detail, actions);
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      next.removeAttribute('href');
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      opener = null;
    });
    doc.body.append(dialog);
    return dialog;
  }
  /** Preserve the owning document until this navigation can open in a separate tab.
   * @param {Event|null} event @param {URL} url @param {HTMLElement} trigger @returns {void} */
  function guard(event, url, trigger) {
    if (!active()) return;
    event?.preventDefault();
    const modal = getDialog();
    if (typeof modal.showModal !== 'function') {
      if (win.confirm('本页还有传输任务。在新标签页打开目标？')) win.open(url.href, '_blank', 'noopener,noreferrer');
      return;
    }
    opener = trigger;
    next.href = url.href;
    if (!modal.open) modal.showModal();
  }
  // Bubble after page/SPA handlers: the Files ⇄ Settings route already prevented its native navigation.
  doc.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download') || (link.target && link.target.toLowerCase() !== '_self')) return;
    const url = new URL(link.href, win.location.href);
    if (!['http:', 'https:'].includes(url.protocol) || (link.hash && url.origin === win.location.origin &&
      url.pathname === win.location.pathname && url.search === win.location.search)) return;
    guard(event, url, link);
  });
  // Only opted-in, same-origin GET search forms. Never replay a POST or serialize a file.
  doc.addEventListener('submit', event => {
    const form = event.target;
    if (event.defaultPrevented || !(form instanceof HTMLFormElement) || !form.hasAttribute('data-transfer-guard') ||
      form.method !== 'get' || (form.target && form.target.toLowerCase() !== '_self')) return;
    const submitter = event.submitter;
    // A button that overrides the form's action/method/target isn't this simple GET.
    if (submitter && ['formaction', 'formmethod', 'formtarget', 'formenctype'].some(name => submitter.hasAttribute(name))) return;
    const url = new URL(form.action, win.location.href);
    if (url.origin !== win.location.origin || !['http:', 'https:'].includes(url.protocol)) return;
    url.search = '';
    for (const [name, value] of new FormData(form, submitter)) {
      if (typeof value !== 'string') return;
      url.searchParams.append(name, value);
    }
    const trigger = doc.activeElement instanceof HTMLElement && form.contains(doc.activeElement) ?
      doc.activeElement : form.querySelector('button[type="submit"]');
    if (trigger instanceof HTMLElement) guard(event, url, trigger);
  });
  /** A workspace link may need a whole-document login. Don't abandon its guest upload.
   * @param {string} href @returns {boolean} True when the owning document was retained. */
  function offerLogin(href) {
    const url = new URL(href, win.location.href);
    if (!active() || url.origin !== win.location.origin || url.pathname !== '/login.html') return false;
    guard(null, url, doc.activeElement instanceof HTMLElement ? doc.activeElement : doc.body);
    return true;
  }
  win.KVaultTransferNavigation = { watch, hasActive:active, offerLogin };
})(/** @type {Window & {KVaultTransferCenter?: TransferRegistry, KVaultTransferNavigation?: TransferNavigation}} */ (window), document);
