// @ts-check
// Temporary compatibility entry, referenced only by admin.html before the server switches that route.
(() => {
  const win = /** @type {any} */ (window);
  const app = win.Vue.createApp(win.KVaultAdminView);
  win.KVaultControls?.installVue(app);
  const owner = app.mount('#app');
  window.addEventListener('popstate',event => owner.resumeWorkspace(event.state));
})();
