// @ts-check
import {createWorkspace} from './state.mjs';
import {installWorkspaceTransfers} from './transfer.mjs';
import {prepareFilesBrowser} from './files2-controller.mjs';
import {createReceiptShelf} from './files3-receipts.mjs';
import {createHomeRecent} from './home.mjs';

// The head and app import this same module. ES module evaluation runs once,
// even when the remaining scripts are slower than the admission check.
const win=/** @type {Window & {Vue?:import('./state.mjs').NativeVue,KVaultInitialAdmission?:Promise<unknown>}} */(window);
if(!win.Vue)throw Error('VUE_UNAVAILABLE');
const vue=win.Vue;
/** The document's only session, navigation and transfer owner. */
const workspace=createWorkspace(vue,win);
installWorkspaceTransfers(workspace).bindSection(true);
const narrow=win.matchMedia('(max-width:959px)');
/** Shared breakpoint for the mobile dock and the private Home summary. */
const compact=vue.ref(narrow.matches);
const syncWidth=()=>{compact.value=narrow.matches;};
narrow.addEventListener('change',syncWidth);
const recent=createHomeRecent(workspace,win,compact);
let mounted=false;
const first=win.KVaultInitialAdmission;
delete win.KVaultInitialAdmission;
void workspace.verify(first).then(()=>{
  if(!mounted)prepareFilesBrowser(workspace,vue);
});

/** Hand the live session to the root and transfer cleanup to Vue.
 * @returns {{w:typeof workspace,compact:typeof compact,summary:typeof recent.summary,shelf:ReturnType<typeof createReceiptShelf>}} */
export function claimWorkspace(){
  mounted=true;
  // Until Files mounts, only the receipt shelf needs to observe completed
  // uploads. The view installs its own reconciliation hook on first visit.
  const shelf=createReceiptShelf(workspace,win.location.origin,vue);
  vue.watch(()=>workspace.auth.epoch,()=>{
    shelf.receipts.clear();
    workspace.onUploadReceipt=entry=>shelf.receipts.add(entry,[]);
  },{immediate:true,flush:'sync'});
  vue.onBeforeUnmount(()=>{narrow.removeEventListener('change',syncWidth);recent.dispose();});
  return {w:workspace,compact,summary:recent.summary,shelf};
}
