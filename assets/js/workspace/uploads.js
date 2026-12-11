// @ts-check
import { loadClassic, loadStyle } from './assets.js';
import { uploadTemplate } from './upload-template.js';

/** @typedef {import('./routes.js').WorkspaceRoute} Route */
/** @typedef {{getRoute(): Route, session:{role:string}, navigate(href:string): void}} UploadContext */
export { uploadTemplate };

// An advanced upload lives in this document until the document is genuinely
// left. In particular an observer/new tab may inspect the receipt, not inherit
// the original File, controllers, resume state or existing handles.
export const styles = [
  '/assets/vendor/fontawesome/css/all.min.css', '/assets/vendor/glassfx/glass.css',
  '/assets/css/design-system.css', '/assets/css/theme.css', '/assets/css/transfer-console.css',
  '/assets/css/index.css?v=result-file-menu-1', '/assets/css/airdrop.css', '/assets/css/quick-look.css',
  '/assets/css/product-controls.css',
];
export const scripts = [
  '/assets/js/product-controls.js', '/assets/js/app-core.js', '/assets/js/download-engine.js',
  '/assets/js/preview-gestures.js', '/assets/js/quick-look.js', '/assets/vendor/qrcode.js',
  '/assets/js/upload-engine.js?v=4', '/assets/js/airdrop-wire.js', '/assets/js/airdrop.js',
  '/assets/js/transfer-records.js', '/assets/js/transfer-center.js',
  '/assets/js/upload-metrics.js', '/assets/js/index-folder-node.js', '/assets/js/index-dialog.js',
  '/assets/js/index-history.js', '/assets/js/index-share.js', '/assets/js/index-thumb.js',
  '/assets/js/index-url-transfer.js', '/assets/js/index-queue-view.js',
  '/assets/js/index.js?v=transfer-center-1',
];

/**
 * @param {HTMLElement} host
 * @param {UploadContext} context
 */
export async function mount(host, context) {
  /** @type {Window & {Vue?:any, KVaultUploadConsole?:object, KVaultControls?:{installVue(app:any):void}, KVaultQuickLook?:{close(): void}}} */
  const win = window;
  host.setAttribute('data-upload-module-host', '');
  host.setAttribute('data-upload-root', '');
  try {
    await Promise.all([
      Promise.all(styles.map(loadStyle)),
      // Native smoothing is optional on unsupported browsers; basic controls
      // and stylesheet assets still must load before claiming a ready view.
      import('../product-corner-path.js').catch(() => {}),
      (async () => { for (const url of scripts) await loadClassic(url); })(),
    ]);
  } catch (error) {
    host.removeAttribute('data-upload-module-host');
    host.removeAttribute('data-upload-root');
    throw error;
  }
  const { Vue, KVaultUploadConsole } = win;
  if (!Vue || !KVaultUploadConsole) throw new Error('UPLOAD_VIEW_UNAVAILABLE');

  const state = Vue.reactive({ active: false, routeHref: '' });
  const component = { ...KVaultUploadConsole, template: uploadTemplate, name: 'WorkspaceUploadConsole' };
  let app;
  host.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const link = event.target.closest('a[href="/?view=files"]');
    if (!link) return;
    event.preventDefault();
    context.navigate('/?view=files');
  });

  return {
    /** @param {Route} route */
    activate(route) {
      host.setAttribute('data-upload-active', '');
      state.routeHref = route.url.pathname + route.url.search + route.url.hash;
      state.active = true;
      if (!app) {
        app = Vue.createApp({
          render: () => Vue.h(component, {
            workspaceRole: context.session.role, workspaceActive: state.active, routeHref: state.routeHref,
          }),
        });
        win.KVaultControls?.installVue(app);
        app.mount(host);
      }
    },
    deactivate() {
      host.removeAttribute('data-upload-active');
      state.active = false;
      win.KVaultQuickLook?.close();
    },
  };
}
