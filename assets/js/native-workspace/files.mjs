// @ts-check
import {createBookmarkLocator} from './files4-locate.mjs';
import {handoffPublication,handoffPublications,publicationFromRow} from './settings-advanced-model.mjs';
import {handoffCheck,validCheckTarget} from './settings-consistency.mjs';
import {useFileOrganizer} from './files4-organize.mjs';
import {useFileSpecialties} from './files4-specialty-view.mjs';
import {useNativeFileTools} from './files3-tools-view.mjs';
import {createFileReceipts} from './files3-receipts.mjs';
import { createFilesBrowser, fileCategories, fileStorages, fileSorts, fileHref, filesQuery, filesState, isFolderPath } from './files2-controller.mjs';

/** @typedef {import('./files2-controller.mjs').FilesWorkspace & {href:(section:string,patch?:object)=>string,canUploadHere?:(()=>boolean)|null,onUploadReceipt?:((value:unknown)=>boolean)|null,transfers?:{observeDownload?:()=>boolean}}} Workspace */
/** @typedef {import('./files2-controller.mjs').FilesRoute} Route */
/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {import('./files2-controller.mjs').FolderEntry} FolderEntry */
const batch = 40;
const emptyRoute = () => ({section:'files',path:'',category:'',q:'',scope:'folder',storage:'',sort:'',favorite:false});
/** @param {FileEntry} row */
const displayName = row => String(row.metadata.fileName || row.name);
const directoryLink = (/** @type {string} */ path) => ({path,category:'',q:'',scope:'folder'});
/** @param {Route} route @returns {string} */
function legacyFiles(route) {
  const params = new URLSearchParams(); const query = filesQuery(route);
  if (!query) return '/admin/files';
  if (!query.cross) params.set('folder',route.path);
  if (route.q) params.set('q',route.q);
  if (route.category) params.set('type',route.category);
  if (route.favorite) params.set('favorite','1');if(route.storage)params.set('storage',route.storage);if(route.sort)params.set('sort',route.sort);
  if (route.q || route.category || route.favorite || route.storage) params.set('scope',query.cross ? 'all' : 'folder');
  return '/admin/files?' + params;
}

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

/** Native file browser. It never starts a Vue app or owns site navigation, auth or transfer scheduling. */
export const FilesView = {
  name:'FilesView', props:{workspace:{type:Object,required:true}},
  /** @param {{workspace:Workspace}} props */
  setup({workspace}) {
    const browser = /** @type {any} */ (globalThis);
    const {Vue, KVault:kv} = browser;
    const {h, ref, shallowRef, shallowReactive, computed, watch, onBeforeUnmount, TransitionGroup} = Vue;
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
    const mode = ref('grid'), cap = ref(batch), menu = ref('');
    const treeOpen = ref(false), expanded = ref(new Set()), treeCap = ref(batch);
    const transfer = shallowRef(null);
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
      mayWrite:tools.canCopy,openTrash:e=>tools.visit('trash',e),
      fileSelected:()=>[...selected.value.values()],toggleFile:toggleSelected,clearFiles:()=>{selected.value=new Map();},
      moveSelected:(items,event)=>organizer.moveSelected(items,event),
      copySelected:rows=>copyFiles(rows),downloadSelected:rows=>downloadFiles(rows),
    });
    let ownsPreview = false;
    const closePreview = () => { if (ownsPreview) { browser.KVaultQuickLook?.close(); ownsPreview = false; } };
    const previewCovered = () => workspace.auth.checking || workspace.auth.covered || workspace.auth.status !== 'admin';
    watch(previewCovered, covered => { if (covered) closePreview(); },{flush:'sync'});
    const cleanControls = () => { selected.value = new Map(); menu.value = ''; treeOpen.value = false; expanded.value = new Set(); treeCap.value = cap.value = batch; closePreview(); };
    watch(() => [workspace.auth.status,workspace.auth.epoch], () => {
      io.resetAuth(); receipts.clear(); cleanControls(); endDownload(); seen.value = false; route.value = emptyRoute(); draft.value = ''; scope.value = 'folder';
    },{flush:'sync'});
    watch(() => [workspace.auth.status,workspace.auth.epoch,workspace.route.section,workspace.route.path,workspace.route.q,workspace.route.category,workspace.route.scope,workspace.route.favorite,workspace.route.storage,workspace.route.tool,tools.fence.version], () => {
      if (workspace.auth.status === 'admin' && workspace.route.section === 'files') {
        const next = workspace.route;
        if (!seen.value) { try { mode.value = localStorage.getItem('adminViewMode') === 'list' ? 'list' : 'grid';const old=localStorage.getItem('sort')||'';rememberedSort.value=Object.hasOwn(fileSorts,old)?old:'dateDesc'; } catch { /* local preference optional */ } }
        if (!seen.value || next.q !== route.value.q || next.scope !== route.value.scope || next.path !== route.value.path || next.category !== route.value.category || next.favorite !== route.value.favorite || next.storage !== route.value.storage || next.tool !== route.value.tool) {
          cleanControls(); draft.value = next.q; scope.value = next.category || next.scope === 'all' ? 'all' : 'folder';
          route.value = {...next};
        }
        seen.value = true;
      } else { menu.value = ''; closePreview(); }
      if(workspace.route.section==='files'&&workspace.auth.status==='admin'&&visibleProtection.value!==tools.fence.version)void refreshProtectedIndex();else void io.sync();
    }, {immediate:true});
    onBeforeUnmount(() => {
      if (workspace.canUploadHere === allowDrop) workspace.canUploadHere = null;
      if (workspace.onUploadReceipt === onReceipt) workspace.onUploadReceipt = null;
      closePreview(); endDownload(); receipts.clear(); bookmark.reset(); io.dispose();
    });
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
    const icon = (row,folder=false) => h('span',{class:'nf-icon','aria-hidden':'true'},[
      h('i',{class:kv?.fileIconClass?.(folder ? '' : displayName(row),folder ? '' : row.metadata.mimeType,folder) || 'kv-file-icon'})]);
    const switchMode = value => { mode.value = value; try { localStorage.setItem('adminViewMode',value); } catch { /* continue in memory */ } };
    const submit = event => { event.preventDefault(); change({path:route.value.path,category:route.value.category,q:draft.value.trim(),scope:route.value.category ? 'all' : scope.value}); };
    const parts = p => p.split('/').filter(Boolean);
    const crumbs = () => {
      const arr = parts(route.value.path); const root = button('根目录',() => openFolder(''),{'aria-current':!arr.length ? 'location' : undefined});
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
    const folderRow = (node) => h('li',{class:'nf-entry nf-dir',key:'dir:'+node.path},[
      button([icon(node,true),h('span',{class:'nf-identity'},[h('strong',node.name),h('small',node.count === null ? '文件夹' : `${node.count} 个直属文件`)])],
        () => openFolder(node.path),{class:'nf-main',title:'打开 '+node.path,'aria-label':'打开文件夹 '+node.name}),
      specialties.selection(node.path,'folder'),
      button('···',()=>{if(io.current()&&io.hasFolder(node.path))menu.value=menu.value==='folder:'+node.path?'':'folder:'+node.path;},
        {class:'nf-more','aria-expanded':String(menu.value==='folder:'+node.path),'aria-label':'目录操作：'+node.name}),
      menu.value==='folder:'+node.path&&h('div',{class:'nf-actions',role:'group','aria-label':'目录操作'},organizer.folderButtons(node.path))]);
    let focused='';
    watch(()=>[workspace.auth.epoch,workspace.route.section,workspace.route.locate],()=>{focused='';});
    const fileRow = (row) => {
      const isReceipt = receipts.matches(row,route.value);
      const name = displayName(row); const meta = row.metadata; const size = meta.fileSize == null ? '大小未知' : kv?.formatBytes?.(meta.fileSize) || '';
      const dir = isFolderPath(meta.folderPath) ? meta.folderPath : null;
      const href = '/preview.html?' + new URLSearchParams({url:fileHref(row),title:name,...(meta.fileSize > 0 ? {size:String(meta.fileSize)} : {})});
      const opened = menu.value === row.name;
      const managed=!isReceipt && io.mayOpen(row);
      const target=workspace.route.locate===row.name && located.phase==='found' && dir===workspace.route.path;
      return h('li',{class:'nf-entry',key:'file:'+row.name,...(target&&{tabindex:-1,'data-native-located':'',
        ref:el=>{if(el && focused!==row.name && !workspace.auth.covered) {focused=row.name;Vue.nextTick(()=>{
          if(el.isConnected && workspace.route.locate===row.name && workspace.route.section==='files' && !workspace.auth.covered)el.focus();
        });}}}),'data-file-origin':isReceipt ? 'receipt' : 'index'},[
        h('a',{class:'nf-main',href,title:name,onClick:e => preview(row,e)},[icon(row),h('span',{class:'nf-identity'},[
          h('strong',name),h('small',[(isReceipt ? '存储已回执，索引待确认 · ' : '')+size,cross.value && dir !== null ? ` · ${dir || '根目录'}` : ''].join(''))])]),
        managed&&specialties.selection(row,'file'),
        button('···',() => { if (mayRead(row)) menu.value = opened ? '' : row.name; },{class:'nf-more','aria-expanded':String(opened),'aria-label':'文件操作：'+name,title:'文件操作'}),
        opened && h('div',{class:'nf-actions',role:'group','aria-label':'文件操作'},[
          ...(managed?[...organizer.fileButtons(row),...specialties.fileActions(row)]:[]),button('下载',() => download(row)),managed&&button('分享文件',e=>tools.shareFile(row,e)),managed&&button(selected.value.has(row.name)?'移出所选':'加入所选',()=>specialties.toggle(row,'file')),
          managed&&publicationFromRow(row)&&button('准备公开到影像展',()=>handoffPublication(workspace,row,io.mayOpen)),
          managed&&checkLinks.file(row)&&button('核对文件一致性',()=>checkLinks.openFile(row)),
          managed&&button('移入回收站',e=>tools.trashFile(row,e)),button(copyDestination(row) ? '复制链接' : '分享链接待确认',() => copy(row),{disabled:!copyDestination(row)}),isReceipt && button('隐藏本次回执',() => receipts.forget(row)),cross.value && dir !== null && button('打开所在目录',() => { if (mayRead(row)) openFolder(dir); }),
        ])]);
    };
    const note = (msg,action,label='重试') => h('div',{class:'nf-note',role:'status'},[h('span',msg),action && button(label,action)]);
    function fileAreas(){return h('div',{class:'nshare-tabs',role:'group','aria-label':'文件区域'},[['','全部文件'],['trash','回收站']].map(([tool,label])=>{
      const current=(workspace.route.tool||'')===tool;return h('a',{key:label,href:workspace.href('files',{tool}),'aria-current':current?'true':undefined,onClick:e=>{
        if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();
        if(!current&&workspace.route.section==='files'&&workspace.auth.status==='admin'&&!workspace.auth.checking&&!workspace.auth.covered)workspace.navigate('files',{tool});
      }},label);
    }));}
    return () => {
      if (workspace.auth.status !== 'admin' || !seen.value) return h('section',{class:'nf-view','aria-label':'文件'},[
        h('h2','文件'),h('p',{class:'nf-note'},workspace.auth.status === 'pending' ? '确认身份后显示文件。' : '文件管理仅对已验证的管理员开放。')]);
      if(workspace.route.tool==='trash')return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        h('div',{class:'nf-intro'},[h('div',[h('h2',{id:'nf-title'},'文件'),h('p','查看已回收项目，按原记录恢复或永久删除。')])]),fileAreas(),tools.render()]);
      if (!filesQuery(route.value)) return h('section',{class:'nf-view','aria-label':'文件'},[h('h2','文件'),
        fileAreas(),note('目录或筛选条件无效，尚未读取文件。',() => change({...directoryLink(''),storage:'',favorite:false}),'清除条件，回到根目录')]);
      const {category,path,q} = route.value, all = entries.value;
      const folderMissing = !cross.value && state.folderReady && path && !io.hasFolder(path);
      return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        h('div',{class:'nf-intro'},[h('div',[h('h2',{id:'nf-title'},'文件'),h('p',cross.value ? '跨目录检索整个文件库。' : '浏览目录，预览或下载文件。')]),
          !cross.value && button('上传到当前目录',() => { if (io.mayUpload()) workspace.uploadTo(workspace.route.path); },{class:'btn btn--primary',disabled:!io.mayUpload()})]),
        fileAreas(),h('div',{class:'nf-card'},[
          h('div',{class:'nf-categories',role:'group','aria-label':'文件分类'},Object.entries({'':'目录',...fileCategories}).map(([id,label]) =>
            button(label,() => change({path,category:id,q:'',scope:id ? 'all' : 'folder'}),{key:id,'aria-pressed':String(category === id)}))),
          !cross.value && crumbs(),
          h('form',{class:'nf-search',onSubmit:submit},[h('input',{type:'search',value:draft.value,placeholder:category ? '搜索此分类中的文件' : '搜索文件名','aria-label':'搜索文件名',
            onInput:e => { draft.value = e.target.value; }}),!category && button(scope.value === 'all' ? '全库' : '本目录',() => { scope.value = scope.value === 'all' ? 'folder' : 'all'; },
              {'aria-label':'搜索范围：'+(scope.value === 'all' ? '全库' : '本目录')+'，点击切换'}),h('button',{type:'submit'},'搜索'),
            q && button('清除',() => change({path,category,q:'',scope:category ? 'all' : 'folder'}))]),
          !cross.value && state.folderReady && tree(),
        ]),
        h('div',{class:'nf3-entry',role:'group','aria-label':'文件工具'},[!cross.value&&path&&io.mayUpload()&&button('回收当前目录',e=>tools.trashFolder(e)),!cross.value&&checkLinks.folder(path)&&button('核对当前目录',()=>checkLinks.openFolder(path)),!cross.value&&path&&io.mayUpload()&&button('分享当前目录',e=>tools.shareFolder(e)),selected.value.size>1&&button(`分享所选（${selected.value.size}）`,e=>tools.shareSelected(e)),
          selected.value.size>0&&button(`核对公开所选（${selected.value.size}）`,reviewSelected,{disabled:!publicationSelection(),title:'选择 1 至 24 个可公开的当前图片或视频；进入设置后仍需逐步核对。'})]),
        h('div',{class:'nf3-entry'},organizer.header(path,!cross.value)), tools.render(), organizer.render(), specialties.toolbar(), specialties.render(),
        h('div',{class:'nf-toolbar'},[h('h3',category ? `${fileCategories[category]}文件` : q ? '搜索结果' : path ? parts(path).at(-1) : '根目录'),
          h('div',{class:'nf-options'},[button('刷新',refreshProtectedIndex,{disabled:state.busy || state.folderBusy}),
            h('details',{class:'nf-sort'},[h('summary',route.value.storage?'存储：'+fileStorages[route.value.storage]:'全部存储'),h('div',Object.entries({'':'全部存储',...fileStorages}).map(([id,label])=>button(label,e=>{
              e.currentTarget.closest('details').open=false;change({storage:id});},{'aria-pressed':String(id===(route.value.storage||''))}))) ]),
            h('details',{class:'nf-sort'},[h('summary','排序'),h('div',[h('small','对已载入项排序'),...Object.entries(fileSorts).map(([id,label]) => button(label,e => {
              e.currentTarget.closest('details').open = false; change({sort:id});
            },{'aria-pressed':String(id === sort.value)}))])]),
            ...[['list','列表'],['grid','网格']].map(([id,label]) => button(label,() => switchMode(id),{'aria-pressed':String(mode.value === id)}))])]),
        located.phase==='loading' && note('正在索引中定位指定文件…'),
        located.phase==='more' && note('已核对部分索引，尚未定位文件。',bookmark.more,'继续定位'),
        located.phase==='error' && note('暂时无法核对目标文件，未更改文件。',bookmark.more),
        located.phase==='missing' && note('当前索引中没有找到该文件；未执行上传或其他操作。'),
        !cross.value && state.folderError && note(state.folderError,io.retryFolders),
        folderMissing && note('目录不存在或已移动。不会改为上传到根目录。',() => openFolder(''),'回到根目录'),
        state.listError && note(state.listError,filesQuery(route.value) ? io.retryList : () => openFolder(''),filesQuery(route.value) ? '重试' : '回到根目录'),
        h(TransitionGroup,{tag:'ul',name:'nf-item',class:['nf-list','nf-list--'+mode.value],'aria-label':'文件与文件夹'},
          () => all.slice(0,cap.value).map(item => 'metadata' in item ? fileRow(item) : folderRow(item))),
        transfer.value && note('下载 '+transfer.value.name+'：'+transfer.value.info,downloadJob?.cancel || batchDownload ? endDownload : null,'取消下载'),
        state.busy && note('正在读取文件…'),
        state.listReady && !state.listError && !all.length && !state.busy && !folderMissing &&
          (state.after ? note('这批记录没有匹配项，还有记录未搜索。') : !state.folderBusy && !state.folderError && note(route.value.favorite ? '没有匹配的收藏文件。' : q || category || route.value.storage ? '没有匹配的文件。' : '这个目录是空的。')),
        h('div',{class:'nf-bottom'},[all.length > cap.value ? button('显示更多条目',() => { cap.value += batch; }) : state.after && !state.listError ?
          button('继续读取下一批',io.next,{disabled:state.busy}) : null,
          h('a',{href:legacyFiles(route.value)},'更多操作（批量管理） ↗')]),
      ]);
    };
  },
};
