// @ts-check
import { alignMarker } from './panel-motion.mjs';
import { claimWorkspace } from './startup.mjs';
import { HomeView } from './home.mjs';
import { FilesView } from './files.mjs';
import { clearedSearch, filesQuery } from './files2-controller.mjs';
import { SharesView } from './shares.mjs';
import { createWorkspaceAirdrop, WorkspaceAirdropPanel } from './airdrop.mjs';
import { uploadRole, publicUploadNodes } from './transfer-state.mjs';
import { SettingsView } from './settings.mjs';
import { TransferView } from './transfer.mjs';

// Only one application owns the actual document markup and every retained section.
const root = document.getElementById('workspace-entry');
if (!(root instanceof HTMLElement)) throw new Error('WORKSPACE_ROOT_UNAVAILABLE');
const win = /** @type {Window & {Vue?:import('./state.mjs').NativeVue,AirdropPanel?:object}} */ (window);
if (!win.Vue) throw new Error('VUE_UNAVAILABLE');
const {createApp,reactive,ref,watch,computed,watchSyncEffect,nextTick,onBeforeUnmount} = win.Vue;
const app = createApp({
  components:{HomeView,FilesView,SharesView,TransferView,SettingsView,WorkspaceAirdropPanel},
  setup() {
    const {w,compact,summary,shelf}=claimWorkspace();
    const query = ref(''), account = ref(/** @type {HTMLDetailsElement|null} */ (null));
    watch(()=>compact.value,()=>account.value?.removeAttribute('open'),{flush:'sync'});
    const pending = computed(() => w.auth.status === 'pending');
    const admin = computed(() => w.auth.status === 'admin');
    const admitted = computed(() => ['admin','guest','open'].includes(w.auth.status));
    // Retain visited sections for this session only.
    const visited=reactive(new Set());
    watch(()=>w.auth.epoch,()=>visited.clear(),{flush:'sync'});
    watchSyncEffect(()=>{if(admitted.value)visited.add(w.route.section);});
    const airdrop=createWorkspaceAirdrop(w,win,()=>{
      if (win.AirdropPanel) app.component('airdrop-panel',win.AirdropPanel);
    });
    const transferMember=computed(()=>admin.value||['guest-upload','open'].includes(w.auth.session?.mode));
    const mayUpload=computed(()=>{
      const role=uploadRole(w.auth);
      return !w.auth.checking&&!w.auth.covered&&(role==='admin'||!!role&&publicUploadNodes(w.auth.session,role).length>0);
    });
    // Cross-folder results and Trash have no implicit upload destination, even
    // when their URL remembers a folder. Offer an explicitly labelled root action.
    const rootUpload = computed(() => {
      if (!admin.value || w.route.section!=='files' || w.route.locate) return false;
      const target = filesQuery(w.route);
      return !!target && (target.cross || w.route.tool==='trash');
    });
    const activeSearch = computed(() => admin.value && w.route.section==='files' && !w.route.tool && w.route.scope==='all' ? w.route.q : '');
    /** @param {SubmitEvent} event */
    function searchFiles(event) {
      if (!admin.value || w.auth.checking || w.auth.covered) return;
      const q = query.value.trim();
      query.value = q;
      if (q) w.navigate('files',{q,scope:'all',path:'',category:'',storage:'',favorite:false});
      else if (activeSearch.value) {
        // Clearing an active search removes its submit button.
        if (event.submitter===document.activeElement && event.currentTarget instanceof HTMLFormElement) {
          const input=event.currentTarget.querySelector('input[type=search]');
          if(input instanceof HTMLInputElement)input.focus({preventScroll:true});
        }
        w.navigate('files',clearedSearch(w.route));
      }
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
    watch(() => [w.auth.status,w.route.section,w.route.q,w.route.scope,w.route.tool],() => {
      query.value = activeSearch.value;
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
    // Admission may already have finished before Vue replaces the public HTML.
    // Keep only the inert skeleton for the duration of the first Home reveal.
    const revealing = ref(false);
    watch(() => w.auth.status, async (status, previousStatus) => {
      revealing.value = status === 'admin' && (previousStatus === 'pending' || previousStatus === undefined)
        && w.route.section === 'home' && !w.auth.covered && activeMotion();
      if (!revealing.value) return;
      await nextTick();
      const grid = root.querySelector('.nv-home-grid');
      const reveal = grid?.getAnimations?.().find(a => a instanceof CSSAnimation && a.animationName === 'nv-home-in');
      await reveal?.finished.catch(() => {});
      revealing.value = false;
    }, {immediate:true});
    function settle() {
      arriving?.removeAttribute('data-nv-enter');
      arriving = null;
    }
    const finish = (/** @type {AnimationEvent} */ e) => {
      if (e.target === arriving && e.animationName === 'nv-page-reveal') settle();
    };
    const align = (travel = false) => alignMarker(marker, 'a[aria-current="page"]', travel);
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
    const stopMotion = () => { revealing.value = false; settle(); marker?.removeAttribute('data-nv-travel'); };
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
      revealing.value = false;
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
    return {w,compact,pending,admin,admitted,revealing,visited,summary,shelf,transferMember,mayUpload,rootUpload,airdrop,query,activeSearch,account,searchFiles,go,current};
  },
});
/** @type {Window & {KVaultControls?:{installVue:(app:any)=>void}}} */ (window).KVaultControls?.installVue(app);
// Vue replaces the static capsule. Continue its animation instead of popping twice.
const capsuleAnimation = () => root.querySelector('.nv-verification .toast')?.getAnimations?.()
  .find(a => a instanceof CSSAnimation && a.animationName === 'toastCapsuleIn');
const started = capsuleAnimation()?.startTime;
app.mount(root);
if (started != null) {
  const entrance = capsuleAnimation();
  if (entrance) entrance.startTime = started;
}
root.setAttribute('data-workspace-ready','');
