// @ts-check
import {useFileCommandMenu} from './file-command-menu.mjs';
import {createBookmarkLocator} from './files4-locate.mjs';
import {handoffPublication,handoffPublications,publicationFromRow} from './settings-advanced-model.mjs';
import {handoffCheck,validCheckTarget} from './settings-consistency.mjs';
import {useFileOrganizer} from './files4-organize.mjs';
import {useFileSpecialties} from './files4-specialty-view.mjs';
import {useNativeFileTools} from './files3-tools-view.mjs';
import {createFileReceipts} from './files3-receipts.mjs';
import { createFilesBrowser, fileCategories, fileStorages, fileSorts, fileHref, filesQuery, filesState, isFolderPath, readStorage } from './files2-controller.mjs';

/** @typedef {import('./files2-controller.mjs').FilesWorkspace & {href:(section:string,patch?:object)=>string,canUploadHere?:(()=>boolean)|null,onUploadReceipt?:((value:unknown)=>boolean)|null,transfers?:{observeDownload?:()=>boolean}}} Workspace */
/** @typedef {import('./files2-controller.mjs').FilesRoute} Route */
/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {import('./files2-controller.mjs').FolderEntry} FolderEntry */
const batch = 40;
const emptyRoute = () => ({section:'files',path:'',category:'',q:'',scope:'folder',storage:'',sort:'',favorite:false});
/** @param {FileEntry} row */
const displayName = row => String(row.metadata.fileName || row.name);
const directoryLink = (/** @type {string} */ path) => ({path,category:'',q:'',scope:'folder'});
// The D1 row ID is not necessarily the KV key. A receipt or a KV-only item does not establish it.
export function createFileCheckLinks(workspace,io) {
  const file=row=>{
    if(!io.mayOpen(row))return null;
    const t={kind:'file',value:row.id,label:row.metadata.fileName!==row.name?row.metadata.fileName:''};
    return validCheckTarget(t)?t:null;
  };
  const folder=path=>{const t={kind:'folder',value:path,label:path.split('/').at(-1)};
    return path===workspace.route.path && io.mayUpload() && validCheckTarget(t)?t:null;};
  return {file,folder,openFile:row=>handoffCheck(workspace,file(row)),openFolder:path=>handoffCheck(workspace,folder(path))};
}

/** A bounded, expandable slice of the folder tree; no recursive render or offscreen subtree mounting.
 * @param {Map<string,FolderEntry[]>} children @param {Set<string>} expanded @param {number} cap */
function treeSlice(children, expanded, cap) {
  const result = [];
  const stack = [{list:children.get('') || [], n:0}];
  while (stack.length && result.length <= cap) {
    const top = stack[stack.length-1];
    if (top.n >= top.list.length) { stack.pop(); continue; }
    const node = top.list[top.n++]; result.push({node,level:stack.length});
    if (expanded.has(node.path) && children.has(node.path)) stack.push({list:children.get(node.path),n:0});
  }
  return result;
}

// Only an addition or a real keyed reorder belongs to TransitionGroup. The
// first response, a late folder index and a layout switch are not new files.
function fileStage(Vue,workspace,state,mode,sort,route,cap,received,tools) {
  const stage=Vue.shallowRef(null),sheet=Vue.shallowRef(null);
  const reading=()=>state.busy&&!state.listReady;
  const blocked=()=>workspace.auth.status!=='admin'||workspace.auth.checking||workspace.auth.covered;
  const active=()=>workspace.route.section==='files'&&!workspace.route.tool&&!blocked();
  const motionAllowed=()=>globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches&&
    document.documentElement.dataset.perf!=='low';
  let reorder=false,adding=false;
  Vue.watch([sort,()=>state.rows,cap,received,()=>state.listReady],([order,rows,count,uploads,ready],[previous,old,limit,receipts,wasReady])=>{
    if(!active()||!motionAllowed()||!ready||!wasReady)return;
    adding=rows.length>old.length||count>limit||uploads.length>receipts.length;
    reorder=order!==previous||rows!==old||uploads!==receipts;
    void Vue.nextTick(()=>{reorder=adding=false;});
  });
  // A route change arms one entrance. The first committed result consumes
  // it, not the loading message, a delayed folder index or a failed request.
  const result=()=>workspace.route.tool==='trash'?tools.binResult():state.listError?'error':
    state.listReady&&(state.rows.length||!state.folderBusy)?'ready':'pending';
  let pendingReveal=false;
  Vue.watch(blocked,hidden=>{
    if(!hidden)return;
    pendingReveal=false;
    sheet.value?.querySelector('[data-nv-enter]')?.removeAttribute('data-nv-enter');
  },{flush:'sync'});
  Vue.watch([()=>workspace.route.section,mode,route,blocked,result],
    ([section,view,query,covered,status],[from,old,previous,wasCovered],cleanup)=>{
      if(section!=='files'||covered||wasCovered||status==='error'||!motionAllowed()){pendingReveal=false;return;}
      if(section!==from||view!==old||query!==previous)pendingReveal=true;
      if(!pendingReveal||status!=='ready')return;
      pendingReveal=false;
      const el=sheet.value?.querySelector('.nf-content,.nf-file-rows,.nv-empty');
      if(!el)return;
      let current=true;
      const clear=()=>{if(current)el.removeAttribute('data-nv-enter');};
      cleanup(()=>{clear();current=false;});
      el.setAttribute('data-nv-enter','content');
      // The parent's v-show patch can still be pending. Read the actual
      // animation after it, without waiting to show the result or restore focus.
      void Vue.nextTick(()=>{
        if(!current)return;
        const animation=el.getAnimations?.().find(a=>a.animationName==='kv-content-in');
        if(!animation){clear();return;}
        if(animation.currentTime>0)animation.currentTime=0;
        animation.finished.then(clear,clear);
      });
    },{flush:'post'});
  // Hold the previous geometry through the asynchronous loading gap.
  // A short destination needs just enough runway to keep its first row
  // below the sticky bar. Let native scroll clamping and history do the rest:
  // never scroll back over a gesture made while the request was in flight.
  let folderChange=false;
  Vue.watch([active,reading,mode,()=>route.value.path],([visible,pending,view,path],[wasVisible,,oldView,oldPath])=>{
    const el=stage.value,surface=sheet.value;
    if(!el)return;
    if(visible&&wasVisible&&(pending||view!==oldView)){
      if(path!==oldPath)folderChange=!workspace.route.locate;
      const height=el.offsetHeight;
      if(surface){surface.style.transition='none';surface.style.minHeight=surface.offsetHeight+'px';}
      el.style.transition='none';
      el.style.minHeight=height+'px';
    }
    if(!visible||!pending)void Vue.nextTick(()=>{
      if(el.style.transition!=='none'||!el.isConnected||(active()&&reading()))return;
      // Commit the lock before releasing it, including synchronous mode changes.
      void el.offsetHeight;
      let floor='';
      if(folderChange&&active()&&!workspace.route.locate&&window.scrollY>0){
        const bar=document.querySelector('.nv-bar')?.getBoundingClientRect().bottom||0;
        // In short landscape windows the bar scrolls out of view.
        const top=Math.max(el.getBoundingClientRect().top,Math.max(0,bar)+8);
        const bottom=parseFloat(getComputedStyle(el.closest('.nv-main')).paddingBottom)||0;
        floor=`max(0px, calc(100dvh - ${Math.round(top+bottom)}px))`;
      }
      folderChange=false;
      if(surface){surface.style.transition='';surface.style.minHeight='';}
      el.style.transition='';
      el.style.minHeight=floor;
    });
  });
  return {stage,sheet,group:()=>({
    tag:'ul',name:'nf-item',css:adding,
    moveClass:reorder?'nf-item-move':'nf-item-still',
    // Vue otherwise waits for the hover transition on every removed row.
    // The previous folder must be gone before painting the new breadcrumb.
    onLeave:(_el,done)=>done(),
    class:['nf-list','nf-list--'+mode.value],
    'aria-label':'文件与文件夹'
  })};
}

/** Native file browser. It never starts a Vue app or owns site navigation, auth or transfer scheduling. */
export const FilesView = {
  name:'FilesView', props:{workspace:{type:Object,required:true}},
  /** @param {{workspace:Workspace}} props */
  setup({workspace}) {
    const browser = /** @type {any} */ (globalThis);
    const {Vue, KVault:kv} = browser;
    const {h, ref, shallowRef, shallowReactive, computed, watch, onBeforeUnmount, Transition, TransitionGroup, withDirectives, resolveDirective} = Vue;
    const state = shallowReactive(filesState()); const io = createFilesBrowser(workspace,state);
    const located=shallowReactive({phase:'idle',row:null}), bookmark=createBookmarkLocator(workspace,located);
    const verifiedFolder=io.mayUpload;
    io.mayUpload=()=>verifiedFolder() && (!workspace.route.locate || (located.phase==='found' &&
      located.row?.name===workspace.route.locate && located.row?.metadata.folderPath===workspace.route.path));
    watch(()=>[workspace.auth.status,workspace.auth.epoch,workspace.auth.covered,workspace.auth.checking,
      workspace.route.section,workspace.route.tool,workspace.route.locate,workspace.route.path==='/'],bookmark.sync,{immediate:true});
    const checkLinks=createFileCheckLinks(workspace,io);
    const organizer=useFileOrganizer(workspace,{mayFile:io.mayOpen,has:io.hasFolder,folders:()=>state.folders.map(f=>f.path),
      ready:()=>io.current()&&state.folderReady&&!state.folderBusy&&!state.folderError,load:io.retryFolders,refresh:()=>io.sync(true),
      listReady:()=>io.current()&&state.listReady&&!state.listError});
    const received = shallowRef([]);
    const receipts = createFileReceipts(workspace,location.origin,rows => { received.value = rows; });
    const allowDrop = () => io.mayUpload();
    const onReceipt = entry => receipts.add(entry,state.rows);
    // Private shared store only; never consume a global DOM event or infer a management identity from a delivery URL.
    workspace.canUploadHere = allowDrop; workspace.onUploadReceipt = onReceipt;
    watch(() => state.rows,rows => receipts.reconcile(rows),{flush:'sync'});
    const route = shallowRef(emptyRoute()), seen = ref(false), draft = ref(''), scope = ref('folder');
    const rememberedSort=ref('dateDesc'),sort=computed(()=>workspace.route.sort||rememberedSort.value);
    const mode = ref('grid'), cap = ref(batch);
    // Back needs the original slice before the browser restores its offset.
    // Keep only display limits for recent expanded queries, never rows or cursors.
    const limits=new Map();
    const revealMore=()=>{
      cap.value+=batch;
      const key=filesQuery(route.value)?.query;
      if(!key)return;
      limits.delete(key);limits.set(key,cap.value);
      if(limits.size>16)limits.delete(limits.keys().next().value);
    };
    const treeOpen = ref(false), expanded = ref(new Set()), treeCap = ref(batch);
    const transfer = shallowRef(null), selecting = ref(false), filterOpen = ref(false);
    const toggleSelection=()=>{selecting.value=!selecting.value;if(!selecting.value)specialties.clearSelection();};
    const productChoice=browser.KVaultControls ? resolveDirective('product-choice') : null;
    const selected = shallowRef(new Map());
    const mayFile=row => io.mayOpen(row) || (io.current() && Number.isFinite(row.metadata.TimeStamp) && state.rows.some(hit=>
      hit.name===row.name && hit.metadata.TimeStamp===row.metadata.TimeStamp && hit.metadata.folderPath===row.metadata.folderPath && hit.metadata.fileSize===row.metadata.fileSize && hit.metadata.storageType===row.metadata.storageType));
    const toggleSelected = row => {
      if(!io.mayOpen(row))return;const set=new Map(selected.value);
      if(set.has(row.name))set.delete(row.name);else if(set.size<100)set.set(row.name,row);else {kv?.showToast?.('单个合集最多 100 个文件。','info');return;}
      selected.value=set;
    };
    // A review must name every selected item. Never truncate, silently replace stale rows, or publish a subset.
    const publicationSelection=()=>{
      const n=selected.value.size;if(n<1||n>24||workspace.auth.status!=='admin'||workspace.auth.checking||workspace.auth.covered)return null;
      const rows=[...selected.value.values()];return rows.every(r=>io.mayOpen(r)&&publicationFromRow(r))?rows:null;
    };
    const reviewSelected=()=>{const rows=publicationSelection();if(rows)handoffPublications(workspace,rows,io.mayOpen);};
    const tools = useNativeFileTools(workspace,{mayFile,mayFolder:path=>path===workspace.route.path && io.mayUpload(),
      folder:()=>workspace.route.path,selected:()=>[...selected.value.values()],refresh:()=>io.sync(true),committed:(command,result)=>{
        if(command.kind==='trash-file'&&!result.pending){if(workspace.route.locate===command.target){bookmark.reset();located.phase='missing';}state.rows=state.rows.filter(row=>row.name!==command.target);const set=new Map(selected.value);set.delete(command.target);selected.value=set;}
      }});
    const visibleProtection=ref(tools.fence.version);
    async function refreshProtectedIndex(){const version=tools.fence.version,epoch=workspace.auth.epoch;await io.sync(true);
      if(epoch===workspace.auth.epoch&&version===tools.fence.version&&io.current()&&state.listReady&&!state.listError)visibleProtection.value=version;}
    let downloadJob = null, batchDownload = null;
    const endDownload = () => {
      const job = downloadJob, queued = batchDownload;
      downloadJob = batchDownload = null; transfer.value = null;
      queued?.stop(); job?.cancel?.();
    };
    const specialties=useFileSpecialties(workspace,{
      mayFile:io.mayOpen,mayFolder:path=>io.current()&&state.folderReady&&!state.folderBusy&&!state.folderError&&io.hasFolder(path),
      refresh:()=>io.sync(true),readReady:()=>io.current()&&state.listReady&&!state.listError&&!state.busy,
      mayWrite:tools.canCopy,showFavoriteToggle:false,openTrash:e=>tools.visit('trash',e),
      fileSelected:()=>[...selected.value.values()],toggleFile:toggleSelected,clearFiles:()=>{selected.value=new Map();},
      moveSelected:(items,event)=>organizer.moveSelected(items,event),
      copySelected:rows=>copyFiles(rows),downloadSelected:rows=>downloadFiles(rows),
    });
    let ownsPreview = false;
    const closePreview = () => { if (ownsPreview) { browser.KVaultQuickLook?.close(); ownsPreview = false; } };
    const previewCovered = () => workspace.auth.checking || workspace.auth.covered || workspace.auth.status !== 'admin';
    const menu=useFileCommandMenu(Vue,()=>!previewCovered()&&workspace.route.section==='files'&&!workspace.route.tool);
    watch(previewCovered, covered => { if (covered) {menu.close();closePreview();} },{flush:'sync'});
    watch(()=>[workspace.route.section,workspace.route.tool,mode.value,state.rows,state.folders],()=>menu.close(),{flush:'sync'});
    const cleanControls = () => { selecting.value=false; selected.value = new Map(); menu.close(); treeOpen.value = false; expanded.value = new Set(); treeCap.value = cap.value = batch; closePreview(); };
    watch(() => [workspace.auth.status,workspace.auth.epoch], () => {
      limits.clear();
      filterOpen.value=false;io.resetAuth(); receipts.clear(); cleanControls(); endDownload(); seen.value = false; route.value = emptyRoute(); draft.value = ''; scope.value = 'folder';
    },{flush:'sync'});
    watch(() => [workspace.auth.status,workspace.auth.epoch,workspace.route.section,workspace.route.path,workspace.route.q,workspace.route.category,workspace.route.scope,workspace.route.favorite,workspace.route.storage,workspace.route.tool,tools.fence.version], () => {
      if (workspace.auth.status === 'admin' && workspace.route.section === 'files') {
        const next = workspace.route;
        if (!seen.value) { try { mode.value = localStorage.getItem('adminViewMode') === 'list' ? 'list' : 'grid';const old=localStorage.getItem('sort')||'';rememberedSort.value=Object.hasOwn(fileSorts,old)?old:'dateDesc'; } catch { /* local preference optional */ } }
        if (!seen.value || next.q !== route.value.q || next.scope !== route.value.scope || next.path !== route.value.path || next.category !== route.value.category || next.favorite !== route.value.favorite || next.storage !== route.value.storage || next.tool !== route.value.tool) {
          cleanControls(); draft.value = next.q; scope.value = next.category || next.scope === 'all' ? 'all' : 'folder';
          if(next.path!==route.value.path&&!next.tool&&!next.locate)cap.value=limits.get(filesQuery(next)?.query)||batch;
          route.value = {...next};
        }
        seen.value = true;
      } else { menu.close(); filterOpen.value=false; closePreview(); }
      if(workspace.route.section==='files'&&workspace.auth.status==='admin'&&visibleProtection.value!==tools.fence.version)void refreshProtectedIndex();else void io.sync();
    }, {immediate:true});
    onBeforeUnmount(() => {
      if (workspace.canUploadHere === allowDrop) workspace.canUploadHere = null;
      if (workspace.onUploadReceipt === onReceipt) workspace.onUploadReceipt = null;
      closePreview(); endDownload(); receipts.clear(); bookmark.reset(); io.dispose();
    });
    const motion=fileStage(Vue,workspace,state,mode,sort,route,cap,received,tools);
    // Reuse one collator only after Files is actually browsed, not on the Home bootstrap.
    let collator;
    const byName = (a,b) => (collator ||= new Intl.Collator('zh-CN',{numeric:true})).compare(a,b);
    const children = computed(() => {
      /** @type {Map<string,FolderEntry[]>} */ const groups = new Map();
      for (const node of state.folders) { if (!groups.has(node.parent)) groups.set(node.parent,[]); groups.get(node.parent).push(node); }
      for (const list of groups.values()) list.sort((a,b) => byName(a.name,b.name));
      return groups;
    });
    const cross = computed(() => Boolean(filesQuery(route.value)?.cross));
    const entries = computed(() => {
      const term = route.value.q.trim().toLowerCase();
      const dirs = route.value.storage || route.value.favorite || cross.value || !state.folderReady ? [] : (children.value.get(route.value.path) || []).filter(node => !term || node.name.toLowerCase().includes(term));
      const files = state.rows.slice().sort((a,b) => {
        const order=sort.value,field=order.startsWith('size')?'fileSize':'TimeStamp';
        const delta=order.startsWith('name')?0:(Number(a.metadata[field])||0)-(Number(b.metadata[field])||0);
        const n=byName(displayName(a),displayName(b));return (order.endsWith('Desc')?-delta:delta)||(order==='nameDesc'?-n:n)||byName(a.name,b.name);
      });
      let pin=null;
      if (bookmark.has(located.row)) {
        const idx=files.findIndex(it=>it.name===located.row.name);
        pin=idx<0?located.row:files.splice(idx,1)[0];
      }
      return [...(pin?[pin]:[]),...received.value.filter(row => (!pin||row.name!==pin.name)&&receipts.matches(row,route.value)), ...dirs, ...files];
    });
    const mayRead = row => io.mayOpen(row) || bookmark.has(row) || (io.current() && receipts.matches(row,workspace.route));
    const copyDestination = row => {
      if (!tools.canCopy()||visibleProtection.value!==tools.fence.version) return '';  // A write, or a lost acknowledgement, may have changed protection.
      if (receipts.matches(row,route.value)) return row.metadata.receiptCopy;
      const meta=row.metadata;
      // The authoritative file can always identify its own /s/ landing page. An upload-only
      // receipt cannot, so its unconfirmed requested protection deliberately disables copying.
      if (meta.shareSlug || meta.sharePasswordHash || meta.shareExpiresAt || meta.shareMaxDownloads) {
        return new URL('/s/'+encodeURIComponent(meta.shareSlug || row.name),location.origin).href;
      }
      return new URL(fileHref(row),location.origin).href;
    };
    const active = () => workspace.auth.status === 'admin' && workspace.route.section === 'files';
    const change = (patch) => { if (active()) workspace.navigate('files',patch); };
    const openFolder = (path) => { if (isFolderPath(path)) change(directoryLink(path)); };
    const notify = (message,type,options=undefined) => kv?.showToast?.(message,type,options);
    const download = (row) => {
      if (!mayRead(row)) return;
      if (typeof kv?.scheduleDownload !== 'function') return notify('下载引擎未就绪，请稍后重试。','error');
      if (transfer.value || batchDownload) return notify('已有文件正在下载。','info');
      const job = {cancel:null}, epoch = workspace.auth.epoch, name = displayName(row);
      const sameUser = () => workspace.auth.status === 'admin' && workspace.auth.epoch === epoch;
      return kv.scheduleDownload({url:new URL(fileHref(row),location.origin).href,fileName:name,file:row,source:'admin',
        allowStart:()=>sameUser()&&!previewCovered(),observeNativeAdmin:workspace.transfers?.observeDownload,
        notify:(msg,type,options) => { if (sameUser()) notify(msg,type,options?.action ? {...options,action:() => { if (sameUser()) options.action(); }} : options); },
        onPrepare:() => { if (sameUser()) { downloadJob = job; transfer.value = {name,info:'准备下载…'}; } },
        onJob:handle => { if (!sameUser()) handle.cancel(); else job.cancel = handle.cancel; },
        onProgress:p => { if (sameUser() && downloadJob === job) transfer.value = {name,info:
          p.status === 'cooldown' ? '等待限流冷却…' : p.status === 'retrying' ? '正在重试…' : p.status === 'saving' ? '正在保存…' :
            kv.formatBytes(p.loaded) + (p.total > 0 ? ' / ' + kv.formatBytes(p.total) : '')}; },
        onSettled:() => { if (downloadJob === job) { downloadJob = null; transfer.value = null; } },
      });
    };
    const preview = (row,event) => {
      if (previewCovered() || !mayRead(row)) { event.preventDefault(); return; }
      const quick = browser.KVaultQuickLook;
      if (!quick || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // Native standalone preview link is the fallback.
      event.preventDefault(); const files = entries.value.slice(0,cap.value).filter(item => 'metadata' in item);
      ownsPreview = true;
      quick.open(files,files.indexOf(row),event.currentTarget,item => {
        const url = new URL(fileHref(item),location.origin).href;
        return {key:item.name,url,name:displayName(item),size:item.metadata.fileSize,nativeImage:true,copyUrl:copyDestination(item),download:() => download(item)};
      });
    };
    const copy = async (row) => {
      if (!mayRead(row)) return;
      const link=copyDestination(row); if (!link) return notify('尚未收到有效的分享链接，不提供替代直链。','info');
      const ok = await kv.copyText(link);
      if (mayRead(row)) notify(ok ? '已复制文件链接' : '未能复制，请重试。',ok ? 'success' : 'error');
    };
    async function copyFiles(rows) {
      if (!rows.length || !rows.every(io.mayOpen) || previewCovered() || !tools.canCopy()) return false;
      const links=rows.map(copyDestination);
      if (links.some(link=>!link)) { notify('部分分享链接尚未确认，本次没有复制。','info');return false; }
      const epoch=workspace.auth.epoch, ok=await kv.copyText(links.join('\n'));
      if (workspace.auth.epoch===epoch && !previewCovered()) notify(ok?'已复制所选链接':'未能复制，请重试。',ok?'success':'error');
      return ok;
    }
    function downloadFiles(rows) {
      if (!rows.length || !rows.every(io.mayOpen) || previewCovered() || transfer.value || batchDownload) return false;
      if (typeof kv?.scheduleDownload!=='function') return notify('下载引擎未就绪，请稍后重试。','error');
      const epoch=workspace.auth.epoch, handles=new Set();
      let stopped=false;
      const allowStart=()=>!stopped && workspace.auth.epoch===epoch && !previewCovered();
      const action={stop(){stopped=true;for(const handle of handles)handle.cancel();handles.clear();}};
      batchDownload=action;
      return kv.scheduleDownload(rows.map(row=>{
        let job;
        return {url:new URL(fileHref(row),location.origin).href,fileName:displayName(row),file:row,source:'admin',allowStart,observeNativeAdmin:workspace.transfers?.observeDownload,
          onPrepare:()=>{if(allowStart())transfer.value={name:displayName(row),info:'准备批量下载…'};},
          onJob:handle=>{if(!allowStart())handle.cancel();else{job=handle;handles.add(handle);}},
          onSettled:()=>{if(job)handles.delete(job);},
          notify:(message,type,options)=>{if(allowStart())notify(message,type,options?.action?{...options,action:()=>{if(allowStart())options.action();}}:options);},
        };
      })).finally(()=>{if(batchDownload===action){batchDownload=null;transfer.value=null;}});
    }
    const button = (label,action,other={}) => h('button',{type:'button',onClick:action,...other},label);
    const glyphs={
      search:'m21 21-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
      refresh:'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16M16 16h5v5',
      folder:'M12 10v6M9 13h6M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
      upload:'M12 16V4m-5 5 5-5 5 5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4',
      filter:'M3 4h7m4 0h7M14 2v4M3 12h5m4 0h9M8 10v4M3 20h9m4 0h5M16 18v4',
      grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',list:'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
      home:'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      favorite:'M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4Z'
    };
    const glyph=k=>h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.75','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',class:'nf-glyph'},[h('path',{d:glyphs[k]})]);
    const toolFace=content=>h('span',{class:'nf-tool-face','data-smoothed-surface':''},content);
    // Sort and filters share the accessible product picker and its native select fallback.
    const choice=(label,value,options,apply,extra='')=>{
      const select=h('select',{class:'select','aria-label':label,value,onChange:e=>{
        const next=e.currentTarget.value;if(next!==value&&Object.hasOwn(options,next))apply(next);
      }},Object.entries(options).map(([id,text])=>h('option',{key:id,value:id},text)));
      return h('span',{class:['kv-choice',extra]},[productChoice?withDirectives(select,[[productChoice]]):select]);
    };
    const selectionKeys=computed(()=>new Set(specialties.selected().map(x=>x.kind==='file'?'file:'+x.row.name:'dir:'+x.path)));
    const icon = (row,folder=false,thumbnail=false,chosen=false) => {
      const name=folder?'':displayName(row), mime=folder?'':row.metadata.mimeType;
      const family=kv?.fileIconFamily?.(name,mime,folder)||'file';
      const guarded=!folder&&(row.metadata.sharePasswordHash||row.metadata.shareExpiresAt||row.metadata.shareMaxDownloads);
      return h('span',{class:'nf-icon','data-family':family,'aria-hidden':'true'},[
        h('i',{class:kv?.fileIconClass?.(name,mime,folder)||'kv-file-icon'}),
        thumbnail&&kv?.thumbUrl&&!guarded&&family==='image'&&!/\.svgz?$/i.test(name)&&h('img',{
          src:kv.thumbUrl(fileHref(row))+'?thumbOnly=1',alt:'',loading:'lazy',decoding:'async',draggable:false,
          onError:e=>{e.currentTarget.hidden=true;}
        }),
        chosen&&h('span',{class:'nf-picked'},'✓')
      ]);
    };
    const timeFormat=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
    const timeText=raw=>{const n=Number(raw);return Number.isFinite(n)&&n>0&&n<8640000000000000?timeFormat.format(n):'—';};
    const dataCell=(value,kind)=>h('span',{class:'nf-col nf-col--'+kind,title:value},value);
    const switchMode = value => { mode.value = value; try { localStorage.setItem('adminViewMode',value); } catch { /* continue in memory */ } };
    const submit = event => { event.preventDefault(); change({path:route.value.path,category:route.value.category,q:draft.value.trim(),scope:route.value.category ? 'all' : scope.value}); };
    const parts = p => p.split('/').filter(Boolean);
    const crumbs = () => {
      const arr = parts(route.value.path); const root = button([glyph('home'),'根目录'],() => openFolder(''),{'aria-current':!arr.length ? 'location' : undefined});
      return h('ol',{class:'nf-crumbs','aria-label':'当前路径'},[h('li',{key:''},root),...arr.map((part,i) => {
        const p = arr.slice(0,i+1).join('/'); return h('li',{key:p},button(part,() => openFolder(p),{'aria-current':i === arr.length-1 ? 'location' : undefined}));
      })]);
    };
    const tree = () => {
      const nodes = treeOpen.value ? treeSlice(children.value,expanded.value,treeCap.value) : [];
      return h('details',{class:'nf-tree',open:treeOpen.value,onToggle:e => { treeOpen.value = e.currentTarget.open; }},[
        h('summary','浏览目录树'),treeOpen.value && h('div',{class:'nf-tree-items'},[
          button('根目录',() => openFolder(''),{class:'nf-tree-root'}),...nodes.slice(0,treeCap.value).map(({node,level}) => {
            const hasChildren = children.value.has(node.path); const isOpen = expanded.value.has(node.path);
            return h('div',{key:node.path,class:'nf-tree-row',style:{'--nf-depth':Math.min(level,5)}},[
              hasChildren ? button(isOpen ? '−' : '+',() => { const set = new Set(expanded.value); if (isOpen) set.delete(node.path); else set.add(node.path); expanded.value = set; },
                {'aria-expanded':String(isOpen),'aria-label':(isOpen ? '收起 ' : '展开 ') + node.path}) : h('span',{'aria-hidden':'true'},'·'),
              button(node.name,() => openFolder(node.path),{title:node.path}),
            ]);
          }),nodes.length > treeCap.value && button('显示更多目录',() => { treeCap.value += batch; }),
        ])]);
    };
    const folderRow = (node) => {
      const active=selectionKeys.value.has('dir:'+node.path), menuKey='folder:'+node.path;
      return h('li',{class:['nf-entry nf-dir',active&&'is-selected'],key:'dir:'+node.path,'data-smoothed-surface':mode.value==='grid'?'':null},[
        button([icon(node,true,false,active),h('span',{class:'nf-identity'},[h('strong',node.name)])],
          () => selecting.value?specialties.toggle(node.path,'folder'):openFolder(node.path),{class:'nf-main',title:'打开 '+node.path,'aria-label':'打开文件夹 '+node.name}),
        mode.value==='list'?[dataCell('—','time'),dataCell('—','size'),dataCell('—','storage')]:null,
        selecting.value&&specialties.selection(node.path,'folder'),
        ...menu.render(menuKey,'目录操作：'+node.name,()=>io.current()&&state.folderReady&&!state.folderBusy&&!state.folderError&&io.hasFolder(node.path),()=>{
          const [rename,move]=organizer.folderButtons(node.path);
          return [{rename,move}];
        })]);
    };
    let focused='';
    watch(()=>[workspace.auth.epoch,workspace.route.section,workspace.route.locate],()=>{focused='';});
    const fileRow = (row) => {
      const isReceipt = receipts.matches(row,route.value);
      const name = displayName(row); const meta = row.metadata; const size = meta.fileSize == null ? '—' : kv?.formatBytes?.(meta.fileSize) || '—';
      const storage=fileStorages[readStorage(meta.storageType)]||'—', time=timeText(meta.TimeStamp);
      const dir = isFolderPath(meta.folderPath) ? meta.folderPath : null;
      const href = '/preview.html?' + new URLSearchParams({url:fileHref(row),title:name,...(meta.fileSize > 0 ? {size:String(meta.fileSize)} : {})});
      const managed=!isReceipt && io.mayOpen(row);
      const target=workspace.route.locate===row.name && located.phase==='found' && dir===workspace.route.path;
      const chosen=selectionKeys.value.has('file:'+row.name);
      return h('li',{class:['nf-entry',chosen&&'is-selected'],key:'file:'+row.name,'data-smoothed-surface':mode.value==='grid'?'':null,...(target&&{tabindex:-1,'data-native-located':'',
        ref:el=>{if(el && focused!==row.name && !workspace.auth.covered) {focused=row.name;Vue.nextTick(()=>{
          if(el.isConnected && workspace.route.locate===row.name && workspace.route.section==='files' && !workspace.auth.covered)el.focus();
        });}}}),'data-file-origin':isReceipt ? 'receipt' : 'index'},[
        h('a',{class:'nf-main',href,title:name,onClick:e=>{
          if(selecting.value&&managed&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){e.preventDefault();specialties.toggle(row,'file');}
          else preview(row,e);
        }},[icon(row,false,managed&&!previewCovered(),chosen),h('span',{class:'nf-identity'},[
          h('strong',name),
          h('small',{class:isReceipt||cross.value?'nf-caption nf-caption--always':'nf-caption'},
            [isReceipt?'索引待确认':'',cross.value&&dir!==null?dir||'根目录':'',size!=='—'?size:'',mode.value==='list'&&storage!=='—'?storage:''].filter(Boolean).join(' · '))])]),
        mode.value==='list'?[dataCell(time,'time'),dataCell(size,'size'),dataCell(storage,'storage')]:null,
        selecting.value&&managed&&specialties.selection(row,'file'),
        ...menu.render('file:'+row.name,'文件操作：'+name,()=>mayRead(row),()=>{
          const [rename,move]=managed?organizer.fileButtons(row):[];
          const [favorite,cloud]=managed?specialties.fileActions(row):[];
          const copyable=copyDestination(row);
          return [
            {download:button('下载',()=>download(row)),check:managed&&checkLinks.file(row)&&button('核对文件一致性',()=>checkLinks.openFile(row)),
              folder:cross.value&&dir!==null&&button('打开所在目录',()=>{if(mayRead(row))openFolder(dir);})},
            {shares:managed&&button('分享文件',e=>tools.shareFile(row,e)),link:button(copyable?'复制链接':'分享链接待确认',()=>copy(row),{disabled:!copyable}),
              show:managed&&publicationFromRow(row)&&button('准备公开到影像展',()=>handoffPublication(workspace,row,io.mayOpen))},
            {rename,favorite,move,cloud,select:managed&&button(selected.value.has(row.name)?'移出所选':'加入所选',()=>specialties.toggle(row,'file'))},
            {trash:managed&&button('移入回收站',e=>tools.trashFile(row,e),{class:'is-danger'}),hide:isReceipt&&button('隐藏本次回执',()=>receipts.forget(row))},
          ];
        })]);
    };
    const note = (msg,action,label='重试') => h('div',{class:'nf-note',role:'status'},[h('span',msg),action && button(label,action)]);
    const empty = (msg,filtered) => h('div',{class:'nf-note nv-empty',role:'status'},[
      h('svg',{'aria-hidden':'true',class:'nv-empty-mark'},[h('use',{href:filtered?'#nv-search':'#nv-folder'})]),h('span',msg)]);
    const heading = () => h('header',{class:'nf-intro nf-original-title'},[
      h('h2',{id:'nf-title'},'文件'),fileAreas()
    ]);
    function fileAreas(){return h('div',{class:'kv-segment nf-file-areas',role:'group','aria-label':'文件区域'},[['','全部文件'],['trash','回收站']].map(([tool,label])=>{
      const current=(workspace.route.tool||'')===tool;return h('a',{key:label,class:'kv-segment__item',href:workspace.href('files',{tool}),'aria-current':current?'true':undefined,'aria-selected':undefined,onClick:e=>{
        if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();
        if(!current&&workspace.route.section==='files'&&workspace.auth.status==='admin'&&!workspace.auth.checking&&!workspace.auth.covered)workspace.navigate('files',{tool});
      }},label);
    }));}
    return () => {
      if (workspace.auth.status !== 'admin' || !seen.value) return h('section',{class:'nf-view','aria-label':'文件'},[
        h('h2','文件'),h('p',{class:'nf-note'},workspace.auth.status === 'pending' ? '确认身份后显示文件。' : '文件管理仅对已验证的管理员开放。')]);
      if(workspace.route.tool==='trash')return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        heading(),h('div',{class:'nf-sheet',ref:motion.sheet},[tools.render()])]);
      if (!filesQuery(route.value)) return h('section',{class:'nf-view','aria-label':'文件'},[h('h2','文件'),
        fileAreas(),note('目录或筛选条件无效，尚未读取文件。',() => change({...directoryLink(''),storage:'',favorite:false}),'清除条件，回到根目录')]);
      const {category,path,q} = route.value, all = entries.value;
      const folderMissing = !cross.value && state.folderReady && path && !io.hasFolder(path);
      return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        heading(),
        h('div',{class:'nf-card nf-classic-toolbar'},[
          h('div',{class:'nf-pathline'},[cross.value?h('span',{class:'nf-cross-label'},category?`${fileCategories[category]} · 全部目录`:'全部目录'):crumbs(),
            (state.busy||state.folderBusy)&&h('span',{class:'nf-sync',role:'status'},'正在同步'),
            !cross.value&&state.folderReady&&tree()]),
          h('div',{class:'nf-searchline'},[
            h('form',{class:'nf-search',onSubmit:submit},[
              button(glyph('search'),null,{type:'submit',class:'nf-search-submit','aria-label':'搜索',title:'搜索'}),
              h('input',{type:'search',value:draft.value,maxlength:240,placeholder:category?'搜索此分类':scope.value==='all'?'搜索全库':'搜索本目录','aria-label':'搜索文件名',
                onInput:e=>{draft.value=e.target.value;},onKeydown:e=>{if(e.key==='Escape'){e.preventDefault();draft.value='';change({q:'',scope:category?'all':'folder'});}}}),
              draft.value&&!category&&button(scope.value==='all'?'全库':'本目录',()=>{scope.value=scope.value==='all'?'folder':'all';},{'aria-label':'搜索范围：'+(scope.value==='all'?'全库':'本目录')}),
              q&&button('清除',()=>change({q:'',scope:category?'all':'folder'}))]),
            button(glyph('refresh'),refreshProtectedIndex,{class:'nf-icon-control','aria-label':'刷新文件列表',title:'刷新文件列表',disabled:state.busy||state.folderBusy,'aria-busy':state.busy||state.folderBusy})]),
          h('div',{class:'nf-classic-actions'},[
            h('div',{class:'nf-local-buttons'},[
              ...organizer.header(path,!cross.value,toolFace([glyph('folder'),h('span',['新建',h('span',{class:'nf-folder-label'},'文件夹')])])),
              button(toolFace('选择'),toggleSelection,{class:'btn btn--ghost nf-select-mode','aria-label':'选择','aria-pressed':String(selecting.value)}),
              !cross.value&&button(toolFace([glyph('upload'),'上传']),()=>{if(io.mayUpload())workspace.uploadTo(workspace.route.path);},{class:'btn btn--ghost',disabled:!io.mayUpload(),'aria-label':'上传到当前目录',title:'上传到当前目录'})
            ]),
            h('div',{class:'nf-options'},[
              choice('排序方式',sort.value,fileSorts,next=>change({sort:next}),'nf-file-sort'),
              button([glyph('filter'),(category||route.value.storage||route.value.favorite)?h('i',{class:'nf-filter-count'},Number(!!category)+Number(!!route.value.storage)+Number(!!route.value.favorite)):null],
                ()=>{filterOpen.value=!filterOpen.value;},{class:'nf-filter-trigger',title:'筛选','aria-label':'筛选','aria-expanded':String(filterOpen.value),'aria-controls':'nf-file-filters'}),
              h('div',{class:'kv-segment nf-view-toggle',role:'group','aria-label':'显示选项'},[['grid','平铺视图'],['list','列表视图']].map(([id,label])=>
                button(glyph(id),()=>switchMode(id),{class:'kv-segment__item','aria-label':label,title:label,'aria-pressed':String(mode.value===id)})))
            ])
          ]),
          h(Transition,{name:'collapse'},()=>filterOpen.value?h('div',{id:'nf-file-filters',class:'collapse'},[h('div',{class:'collapse__inner'},[
            h('div',{class:'nf-inline-filter',onKeydown:e=>{if(e.key==='Escape'){e.preventDefault();filterOpen.value=false;browser.document.querySelector('.nf-filter-trigger')?.focus();}}},[
              h('div',{class:'nf-filter-field'},[h('strong','文件类型'),
                choice('文件类型',category||'',{'':'全部类型',...fileCategories},id=>change({path,category:id,q:'',scope:id?'all':'folder'}))]),
              h('div',{class:'nf-filter-field'},[h('strong','存储节点'),
                choice('存储节点',route.value.storage||'',{'':'全部存储',...fileStorages},id=>change({storage:id}))]),
              h('div',{class:'nf-filter-field'},[h('strong','范围'),
                h('label',{class:'nf-favorite-switch'},[glyph('favorite'),h('span','仅看收藏'),h('span',{class:'switch'},[
                  h('input',{type:'checkbox',role:'switch','aria-label':'仅看收藏',checked:route.value.favorite,onChange:e=>change({favorite:e.currentTarget.checked})}),
                  h('span',{class:'switch__track'}),h('span',{class:'switch__thumb'})
                ])])
              ])
            ])
          ])]):null),
          h(Transition,{name:'collapse'},()=>category||route.value.storage||route.value.favorite?h('div',{class:'collapse'},[
            h('div',{class:'collapse__inner'},[h('div',{class:'nf-active-filters'},[
              category&&button(fileCategories[category]+' ×',()=>change({category:'',scope:'folder'})),
              route.value.storage&&button(fileStorages[route.value.storage]+' ×',()=>change({storage:''})),
              route.value.favorite&&button('仅收藏 ×',()=>change({favorite:false})),
              button('清除筛选',()=>change({storage:'',favorite:false,category:'',scope:'folder'}))
            ])])]):null),
        ]),
        h('div',{class:'nf3-entry nf-context-actions',role:'group','aria-label':'文件工具'},[!cross.value&&path&&io.mayUpload()&&button('回收当前目录',e=>tools.trashFolder(e)),!cross.value&&checkLinks.folder(path)&&button('核对当前目录',()=>checkLinks.openFolder(path)),!cross.value&&path&&io.mayUpload()&&button('分享当前目录',e=>tools.shareFolder(e)),selected.value.size>1&&button(`分享所选（${selected.value.size}）`,e=>tools.shareSelected(e)),
          selected.value.size>0&&button(`核对公开所选（${selected.value.size}）`,reviewSelected,{disabled:!publicationSelection(),title:'选择 1 至 24 个可公开的当前图片或视频；进入设置后仍需逐步核对。'})]),
        tools.render(), organizer.render(), specialties.toolbar(), specialties.render(),
        located.phase==='loading' && note('正在索引中定位指定文件…'),
        located.phase==='more' && note('已核对部分索引，尚未定位文件。',bookmark.more,'继续定位'),
        located.phase==='error' && note('暂时无法核对目标文件，未更改文件。',bookmark.more),
        located.phase==='missing' && note('当前索引中没有找到该文件；未执行上传或其他操作。'),
        !cross.value && state.folderError && note(state.folderError,io.retryFolders),
        folderMissing && note('目录不存在或已移动。不会改为上传到根目录。',() => openFolder(''),'回到根目录'),
        state.listError && note(state.listError,filesQuery(route.value) ? io.retryList : () => openFolder(''),filesQuery(route.value) ? '重试' : '回到根目录'),
        h('div',{class:'nf-stage',ref:motion.stage},[
        mode.value==='list'&&(all.length>0||state.busy)&&h('div',{class:'nf-list-heading','aria-hidden':'true'},['名称','上传时间','大小','存储节点',''].map(x=>h('span',x))),
        h('div',{ref:motion.sheet,class:['nf-sheet','nf-sheet--'+mode.value],'data-smoothed-surface':'','aria-busy':String(state.busy||state.folderBusy)},[
          h('div',{class:'nf-content'},[
            h(TransitionGroup,motion.group(),
              () => all.slice(0,cap.value).map(item => 'metadata' in item ? fileRow(item) : folderRow(item))),
            state.busy && note('正在读取文件…'),
            state.listReady && !state.listError && !all.length && !state.busy && !folderMissing &&
              (state.after ? note('这批记录没有匹配项，还有记录未搜索。') : !state.folderBusy && !state.folderError && empty(route.value.favorite ? '没有匹配的收藏文件。' : q || category || route.value.storage ? '没有匹配的文件。' : '这个目录是空的。',q||category||route.value.storage||route.value.favorite)),
          ]),
        ]),
        transfer.value && note('下载 '+transfer.value.name+'：'+transfer.value.info,downloadJob?.cancel || batchDownload ? endDownload : null,'取消下载'),
        h('div',{class:'nf-bottom'},[all.length > cap.value ? button('显示更多条目',revealMore) : state.after && !state.listError ?
          button('继续读取下一批',io.next,{disabled:state.busy}) : null,
          state.listReady&&!state.listError&&all.length>0&&h('span',{class:'nf-total'},'已显示 '+Math.min(cap.value,all.length)+' 项'),
          all.length>0&&button(selecting.value?'完成选择':'批量管理',toggleSelection,{class:'nf-batch'})]),
        ]),
      ]);
    };
  },
};
