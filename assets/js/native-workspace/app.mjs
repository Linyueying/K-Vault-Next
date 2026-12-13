// @ts-check
import { createWorkspace } from './state.mjs';
import { HomeView } from './home.mjs';
import { FilesView } from './files.mjs';
import { SharesView } from './shares.mjs';
import { createWorkspaceAirdrop, WorkspaceAirdropPanel } from './airdrop.mjs';
import { uploadRole, publicUploadNodes } from './transfer-state.mjs';
import { SettingsView } from './settings.mjs';
import { installWorkspaceTransfers, TransferView } from './transfer.mjs';

// Only one application owns the actual document markup and every retained section.
const root = document.getElementById('workspace-entry');
if (!(root instanceof HTMLElement)) throw new Error('WORKSPACE_ROOT_UNAVAILABLE');
const win = /** @type {Window & {Vue?:import('./state.mjs').NativeVue,AirdropPanel?:object,KVaultInitialAdmission?:Promise<unknown>}} */ (window);
if (!win.Vue) throw new Error('VUE_UNAVAILABLE');
const {createApp,ref,watch,computed,watchSyncEffect,nextTick,onBeforeUnmount} = win.Vue;
const workspace = createWorkspace(win.Vue,win);
// Declare the section host before even a cold bookmark can restore a transfer.
installWorkspaceTransfers(workspace).bindSection(true);
const app = createApp({
  components:{HomeView,FilesView,SharesView,TransferView,SettingsView,WorkspaceAirdropPanel},
  setup() {
    const w = workspace, query = ref(''), account = ref(/** @type {HTMLDetailsElement|null} */ (null));
    // Match the breakpoint where the single navigation strip becomes a bottom dock.
    const narrow = win.matchMedia('(max-width:959px)');
    const compact = ref(narrow.matches);
    const syncWidth = () => { compact.value = narrow.matches; account.value?.removeAttribute('open'); };
    narrow.addEventListener('change',syncWidth);
    onBeforeUnmount(()=>narrow.removeEventListener('change',syncWidth));
    const admin = computed(() => w.auth.status === 'admin');
    const admitted = computed(() => ['admin','guest','open'].includes(w.auth.status));
    const airdrop=createWorkspaceAirdrop(w,win);
    const transferMember=computed(()=>admin.value||['guest-upload','open'].includes(w.auth.session?.mode));
    const mayUpload=computed(()=>{
      const role=uploadRole(w.auth);
      return !w.auth.checking&&!w.auth.covered&&(role==='admin'||!!role&&publicUploadNodes(w.auth.session,role).length>0);
    });
    function searchFiles() {
      const q = query.value.trim();
      if (admin.value && q) w.navigate('files',{q,scope:'all',path:'',category:'',storage:'',favorite:false});
    }
    // Leave native modified clicks/new tabs alone. All ordinary section changes
    // update history + the shared route without fetching markup or scripts.
    function go(e,section) {
      if(!admitted.value||w.auth.checking||(['files','shares'].includes(section)&&!admin.value)||(section==='transfers'&&!transferMember.value)){
        e.preventDefault();return;
      }
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault(); account.value?.removeAttribute('open'); w.navigate(section);
    }
    const current = section => w.route.section === section ? 'page' : undefined;
    watch(() => w.auth.epoch,() => { query.value = ''; account.value?.removeAttribute('open'); },{flush:'sync'});
    watch(() => [w.route.section,w.route.q,w.route.scope],() => {
      if (w.route.section === 'files') query.value = w.route.scope === 'all' ? w.route.q : '';
    },{immediate:true});
    // Animate only the incoming, already admitted section. Never hold an outgoing
    // view open, clone its contents, delay navigation, or touch the transfer owner.
    let previous = w.route.section;
    let arriving = /** @type {HTMLElement|null} */ (null);
    let marker = /** @type {HTMLElement|null} */ (null);
    let resize = /** @type {ResizeObserver|null} */ (null);
    const order = ['home','files','shares','transfers','settings'];
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const activeMotion = () => !reduced.matches && document.documentElement.dataset.perf !== 'low';
    function settle() {
      arriving?.removeAttribute('data-nv-enter');
      arriving = null;
    }
    const finish = (/** @type {AnimationEvent} */ e) => {
      if (e.target === arriving && e.animationName === 'nv-page-reveal') settle();
    };
    // The single link strip changes position, size and safe-area insets. Read
    // the actual item, not a viewport fraction or assumed tab width.
    function align(travel = false) {
      const dock = marker, active = dock?.querySelector('a[aria-current="page"]');
      if (!dock || !(active instanceof HTMLElement)) return;
      const {offsetLeft:x,offsetTop:y,offsetWidth:w,offsetHeight:h} = active;
      if (active.offsetParent !== dock || !w || !h) {
        dock.removeAttribute('data-nv-marker');
        return;
      }
      const pos = `translate3d(${x}px,${y}px,0)`;
      if (!travel && dock.style.getPropertyValue('--nv-pose') === pos &&
          dock.style.getPropertyValue('--nv-span') === w+'px' &&
          dock.style.getPropertyValue('--nv-height') === h+'px' && dock.hasAttribute('data-nv-marker')) return;
      dock.toggleAttribute('data-nv-travel',travel && dock.hasAttribute('data-nv-marker'));
      dock.style.setProperty('--nv-pose',pos);
      dock.style.setProperty('--nv-span',w+'px');
      dock.style.setProperty('--nv-height',h+'px');
      dock.setAttribute('data-nv-marker','');
    }
    // Initial selection and resizes snap into place. Without ResizeObserver
    // the original, semantic aria-current styling is the no-script fallback.
    void nextTick().then(() => {
      const dock = root.querySelector('.nv-dock');
      if (!(dock instanceof HTMLElement) || typeof ResizeObserver === 'undefined') return;
      marker = dock;
      resize = new ResizeObserver(() => align());
      resize.observe(dock);
      for (const a of dock.querySelectorAll('a[data-section]')) resize.observe(a);
    });
    // A CSS animation disabled before its first paint may never dispatch cancel.
    // Do not let a later settings change replay that stale transition.
    const stopMotion = () => { settle(); marker?.removeAttribute('data-nv-travel'); };
    const perf = new MutationObserver(stopMotion);
    perf.observe(document.documentElement,{attributes:true,attributeFilter:['data-perf']});
    reduced.addEventListener?.('change',stopMotion);
    root.addEventListener('animationend',finish);
    root.addEventListener('animationcancel',finish);
    onBeforeUnmount(() => {
      resize?.disconnect(); perf.disconnect(); reduced.removeEventListener?.('change',stopMotion);
      root.removeEventListener('animationend',finish);
      root.removeEventListener('animationcancel',finish);
    });
    watch(() => w.auth.covered, covered => {
      if (covered) stopMotion();
    },{flush:'sync'});
    // v-show gives every hidden row the same (0,0) bounds. Skip the Files
    // TransitionGroup move probe only for this patch, not for the duration of
    // the reveal: even a sort on the next tick must still animate normally.
    watch(() => w.route.section, (to, from) => {
      if (to !== 'files' && from !== 'files') return;
      root.setAttribute('data-nv-swapping-files','');
      void nextTick().then(() => root.removeAttribute('data-nv-swapping-files'));
    });
    watch(() => w.route.section, section => {
      account.value?.removeAttribute('open');
      const from = previous;
      previous = section;
      settle();
      const motion = admitted.value && !w.auth.covered && !w.auth.checking && activeMotion();
      align(motion);
      // Files owns a content-only reveal; its tools and view stay anchored.
      if (!motion || section==='files') return;
      const target = root.querySelector('[data-native-view="'+section+'"]');
      if (target instanceof HTMLElement) {
        arriving = target;
        target.dataset.nvEnter = order.indexOf(section) > order.indexOf(from) ? 'next' : 'previous';
      }
    },{flush:'post'});
    document.addEventListener('click',e => {
      if (e.target instanceof Node && !account.value?.contains(e.target)) account.value?.removeAttribute('open');
    });
    document.addEventListener('keydown',e => {
      if (e.key === 'Escape' && account.value?.open) {
        account.value.open = false; account.value.querySelector('summary')?.focus();
      }
    });
    watchSyncEffect(() => { root.dataset.authState = w.auth.status; root.dataset.section = w.route.section; });
    return {w,compact,admin,admitted,transferMember,mayUpload,airdrop,query,account,searchFiles,go,current};
  },
});
if (win.AirdropPanel) app.component('airdrop-panel',win.AirdropPanel);
/** @type {Window & {KVaultControls?:{installVue:(app:any)=>void}}} */ (window).KVaultControls?.installVue(app);
app.mount(root);
root.setAttribute('data-workspace-ready','');
const first = win.KVaultInitialAdmission;
delete win.KVaultInitialAdmission;
void workspace.verify(first);
