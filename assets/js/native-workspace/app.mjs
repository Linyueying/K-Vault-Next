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
const {createApp,ref,watch,computed,watchSyncEffect} = win.Vue;
const workspace = createWorkspace(win.Vue,win);
// Declare the section host before even a cold bookmark can restore a transfer.
installWorkspaceTransfers(workspace).bindSection(true);
const app = createApp({
  components:{HomeView,FilesView,SharesView,TransferView,SettingsView,WorkspaceAirdropPanel},
  setup() {
    const w = workspace, query = ref(''), account = ref(/** @type {HTMLDetailsElement|null} */ (null));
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
    watch(() => w.route.section, section => {
      for (const el of root.querySelectorAll('[data-native-view]')) {
        if (el instanceof HTMLElement) el.classList.toggle('nv-section-enter',el.dataset.nativeView === section);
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
    return {w,admin,admitted,transferMember,mayUpload,airdrop,query,account,searchFiles,go,current};
  },
});
if (win.AirdropPanel) app.component('airdrop-panel',win.AirdropPanel);
/** @type {Window & {KVaultControls?:{installVue:(app:any)=>void}}} */ (window).KVaultControls?.installVue(app);
app.mount(root);
root.setAttribute('data-workspace-ready','');
const first = win.KVaultInitialAdmission;
delete win.KVaultInitialAdmission;
void workspace.verify(first);
