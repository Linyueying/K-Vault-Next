// @ts-check
import markup from './home-template.js';
import {mountHome} from './home-behavior.js';
import {homeStyles,homeScripts} from './workspace-resources.js';
import {loadStyle,loadScript} from './workspace-assets.js';
/** @returns {Promise<object>} A persistent, lazily bound home workbench. */
export async function loadHomeView() {
  await Promise.all([...homeStyles.map(url => loadStyle(url,'home')), ...homeScripts.map(loadScript)]);
  const win = /** @type {any} */ (window);
  return {
    name:'HomeWorkbench',
    props:{routeHref:String, workspaceActive:Boolean},
    render() { return win.Vue.h('div',{innerHTML:markup}); },
    mounted() {
      this._home = mountHome(this.$el.firstElementChild);
      // The first view may have arrived after DOMContentLoaded (including on Back).
      win.ThemeManager?.bindControls?.();
      win.applySiteBranding?.();
    },
    watch:{
      workspaceActive(active) {
        if (active) { this._home?.activate(); win.applySiteBranding?.(); }
        else this._home?.leave();
      },
      routeHref() { if (this.workspaceActive) this._home?.activate(); },
    },
  };
}
