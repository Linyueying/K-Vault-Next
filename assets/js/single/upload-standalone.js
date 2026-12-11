// Temporary old /upload.html bootstrap. Remove together with that HTML when its route is migrated.
// @ts-check
(() => {
  const host = /** @type {Window & {Vue?:any,KVaultUploadConsole?:object,KVaultControls?:{installVue:(app:any)=>void}}} */ (window);
  const app = host.Vue.createApp(host.KVaultUploadConsole);
  host.KVaultControls?.installVue(app);
  app.mount('#app');
})();
