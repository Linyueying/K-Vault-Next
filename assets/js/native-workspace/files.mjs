// @ts-check
import {useFilesMotion} from './files-motion.mjs';
import {useFileCommandMenu} from './file-command-menu.mjs';
import {createBookmarkLocator} from './files4-locate.mjs';
import {handoffPublication,publicationFromRow} from './settings-advanced-model.mjs';
import {handoffCheck,validCheckTarget} from './settings-consistency.mjs';
import {useFileOrganizer} from './files4-organize.mjs';
import {useFileSpecialties} from './files4-specialty-view.mjs';
import {useNativeFileTools} from './files3-tools-view.mjs';
import {createReceiptShelf} from './files3-receipts.mjs';
import { takeFilesBrowser, fileCategories, fileStorages, fileSorts, fileHref, filesQuery, clearedSearch, isFolderPath, readStorage } from './files2-controller.mjs';

/** @typedef {import('./files2-controller.mjs').FilesWorkspace & {href:(section:string,patch?:object)=>string,canUploadHere?:(()=>boolean)|null,onUploadReceipt?:((value:unknown)=>boolean)|null,onUploadFolders?:((path?:string)=>void)|null,revealDownloadQueue?:(()=>void)|null,transfers?:{observeDownload?:()=>boolean}}} Workspace */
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

const LONG_PRESS_MS = 380;
const LONG_PRESS_MOVE_PX = 14;
const LONG_PRESS_SUPPRESS_MS = 500;
const LONG_PRESS_EXCLUDED = '.nf-more, .nf4-check, dialog, input, select, textarea';

/** Pointer handlers are shared by real DOM events and the vendored Vue renderer.
 * Targets are not necessarily Elements; only probe the optional capabilities used below.
 * @typedef {object & {closest?: (selector: string) => unknown, isConnected?: boolean}} PressNode
 */
/** @typedef {Partial<Pick<PointerEvent, 'pointerId'|'pointerType'|'isPrimary'|'button'|'metaKey'|'ctrlKey'|'shiftKey'|'altKey'|'clientX'|'clientY'>> & {target?: PressNode|null, currentTarget?: PressNode|null}} PressPointer */
/** @typedef {Partial<Pick<Event, 'preventDefault'|'stopPropagation'>>} PressClick */
/** @typedef {Pick<PressPointer, 'pointerType'|'target'> & Pick<PressClick, 'preventDefault'>} PressMenu */

/**
 * Long-press coordinator for file and folder list entries.
 * Arms on primary pointer press (touch, pen, or unmodified primary mouse button),
 * cancels on movement, multi-touch, scroll, drag, blur or reset, and suppresses
 * the trailing click and touch context menu once triggered.
 * @template T
 * @param {{
 *   delay?: number,
 *   tolerance?: number,
 *   suppressMs?: number,
 *   canActivate: (key: string, target: T) => boolean,
 *   activate: (key: string, target: T) => boolean,
 *   vibrate?: (pointerType: string) => void,
 * }} options
 * @returns {{
 *   bind: (key: string, target: T) => {
 *     onPointerdown: (event: PressPointer) => void, onPointermove: (event: PressPointer) => void,
 *     onPointerup: (event: PressPointer) => void, onPointercancel: (event: PressPointer) => void,
 *     onDragstart: (event?: unknown) => void, onKeydown: (event?: unknown) => void,
 *     onContextmenu: (event: PressMenu) => void, onClick: (event: PressClick) => void,
 *   },
 *   consumeClick: (key: string, event?: PressClick) => boolean,
 *   cancel: () => void,
 *   reset: () => void,
 *   dispose: () => void,
 * }}
 */
export function createEntryLongPress(options) {
  const delay = options.delay ?? LONG_PRESS_MS;
  const tolerance = options.tolerance ?? LONG_PRESS_MOVE_PX;
  const suppressMs = options.suppressMs ?? LONG_PRESS_SUPPRESS_MS;
  const vibrate = options.vibrate || (type => {
    if (type !== 'mouse') {
      try { globalThis.navigator?.vibrate?.(12); } catch { /* vibration optional */ }
    }
  });
  /** @type {ReturnType<typeof setTimeout>|null} */ let timer = null;
  /** @type {ReturnType<typeof setTimeout>|null} */ let clearTimer = null;
  /** @type {{key:string,target:T,pointerId:number,pointerType:string,x:number,y:number,el:PressNode|null}|null} */
  let pending = null;
  /** @type {number|null} */ let firedPointerId = null;
  let firedPointerType = '';
  /** @type {string|null} */ let suppressedKey = null;
  let suppressedPointerType = '';
  /** @type {string|null} */ let lastTouchKey = null;
  let lastTouchAt = 0;
  /** @type {{el: any, href: string}|null} */ let suspendedLink = null;
  let globalArmed = false;
  let releaseListening = false;

  const isExcluded = (/** @type {Pick<PressPointer, 'target'>} */ event) =>
    Boolean(event?.target?.closest?.(LONG_PRESS_EXCLUDED));

  const restoreLink = () => {
    if (!suspendedLink) return;
    const { el, href } = suspendedLink;
    suspendedLink = null;
    if (el && typeof el.getAttribute === 'function' && el.getAttribute('href') === null) {
      el.setAttribute?.('href', href);
    }
  };

  const suspendLink = (/** @type {Pick<PressPointer, 'target'>} */ event) => {
    restoreLink();
    const anchor = /** @type {any} */ (event?.target?.closest?.('a[href]'));
    if (!anchor || typeof anchor.getAttribute !== 'function' || typeof anchor.removeAttribute !== 'function') return;
    const href = anchor.getAttribute('href');
    if (href === null) return;
    anchor.removeAttribute('href');
    suspendedLink = { el: anchor, href };
  };

  const clearSuppressed = () => {
    if (clearTimer !== null) { clearTimeout(clearTimer); clearTimer = null; }
    suppressedKey = null;
    suppressedPointerType = '';
  };

  const onOtherPointerDown = (/** @type {PressPointer} */ event) => {
    if (pending && event?.pointerId !== undefined && event.pointerId !== pending.pointerId) cancel();
  };

  const detachGlobal = () => {
    if (!globalArmed) return;
    globalArmed = false;
    globalThis.removeEventListener?.('pointerdown', onOtherPointerDown, true);
    globalThis.removeEventListener?.('pointermove', move, true);
    globalThis.removeEventListener?.('pointerup', end, true);
    globalThis.removeEventListener?.('pointercancel', end, true);
    globalThis.removeEventListener?.('scroll', cancel, true);
    globalThis.removeEventListener?.('blur', cancel);
    globalThis.document?.removeEventListener?.('visibilitychange', onVisibility);
  };

  const attachGlobal = () => {
    if (globalArmed) return;
    globalArmed = true;
    globalThis.addEventListener?.('pointerdown', onOtherPointerDown, { capture: true, passive: true });
    globalThis.addEventListener?.('pointermove', move, { capture: true, passive: true });
    globalThis.addEventListener?.('pointerup', end, { capture: true, passive: true });
    globalThis.addEventListener?.('pointercancel', end, { capture: true, passive: true });
    globalThis.addEventListener?.('scroll', cancel, { capture: true, passive: true });
    globalThis.addEventListener?.('blur', cancel);
    globalThis.document?.addEventListener?.('visibilitychange', onVisibility);
  };

  const detachRelease = () => {
    if (!releaseListening) return;
    releaseListening = false;
    globalThis.removeEventListener?.('pointerup', onRelease, true);
    globalThis.removeEventListener?.('pointercancel', onRelease, true);
  };

  const attachRelease = () => {
    if (releaseListening) return;
    releaseListening = true;
    globalThis.addEventListener?.('pointerup', onRelease, { capture: true, passive: true });
    globalThis.addEventListener?.('pointercancel', onRelease, { capture: true, passive: true });
  };

  function onVisibility() {
    if (globalThis.document?.visibilityState === 'hidden') cancel();
  }

  function cancel() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    pending = null;
    detachGlobal();
    if (firedPointerId === null) restoreLink();
  }

  function finishFired() {
    firedPointerId = null;
    firedPointerType = '';
    detachRelease();
    restoreLink();
    if (suppressedKey !== null) {
      if (clearTimer !== null) clearTimeout(clearTimer);
      clearTimer = setTimeout(() => { clearTimer = null; suppressedKey = null; suppressedPointerType = ''; }, suppressMs);
    }
  }

  function onRelease(/** @type {PressPointer} */ event) {
    if (firedPointerId === null) return;
    if (event?.pointerId !== undefined && event.pointerId !== firedPointerId) return;
    finishFired();
  }

  function reset() {
    cancel();
    firedPointerId = null;
    firedPointerType = '';
    lastTouchKey = null;
    lastTouchAt = 0;
    detachRelease();
    restoreLink();
    clearSuppressed();
  }

  function start(/** @type {string} */ key, /** @type {T} */ target, /** @type {PressPointer} */ event) {
    if (pending !== null) { cancel(); return; }
    if (firedPointerId !== null) finishFired();
    clearSuppressed();
    if (!event || event.isPrimary === false) return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (isExcluded(event)) return;
    if (!options.canActivate(key, target)) return;
    const pointerType = typeof event.pointerType === 'string' ? event.pointerType : '';
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : 0;
    if (pointerType === 'touch' || pointerType === 'pen') {
      lastTouchKey = key;
      lastTouchAt = Date.now();
      suspendLink(event);
    }
    pending = {
      key,
      target,
      pointerId,
      pointerType,
      x: Number(event.clientX) || 0,
      y: Number(event.clientY) || 0,
      el: event.currentTarget || null,
    };
    attachGlobal();
    timer = setTimeout(() => {
      timer = null;
      const current = pending;
      pending = null;
      detachGlobal();
      if (!current) { restoreLink(); return; }
      if (current.el && current.el.isConnected === false) { restoreLink(); return; }
      if (current.el?.closest?.('[inert]')) { restoreLink(); return; }
      if (!options.canActivate(current.key, current.target)) { restoreLink(); return; }
      if (!options.activate(current.key, current.target)) { restoreLink(); return; }
      suppressedKey = current.key;
      suppressedPointerType = current.pointerType;
      firedPointerId = current.pointerId;
      firedPointerType = current.pointerType;
      attachRelease();
      vibrate(current.pointerType);
    }, delay);
  }

  function move(/** @type {PressPointer} */ event) {
    if (!pending) return;
    if (event?.pointerId !== undefined && event.pointerId !== pending.pointerId) return;
    const dx = (Number(event?.clientX) || 0) - pending.x;
    const dy = (Number(event?.clientY) || 0) - pending.y;
    if (Math.abs(dx) > tolerance || Math.abs(dy) > tolerance) cancel();
  }

  function end(/** @type {PressPointer} */ event) {
    if (pending && (event?.pointerId === undefined || event.pointerId === pending.pointerId)) cancel();
    if (firedPointerId !== null && (event?.pointerId === undefined || event.pointerId === firedPointerId)) finishFired();
  }

  function onContextMenu(/** @type {string} */ key, /** @type {T} */ target, /** @type {PressMenu} */ event) {
    if (!event || isExcluded(event)) return;
    const recentTouch = lastTouchKey === key && (Date.now() - lastTouchAt) < 1500;
    const type = event.pointerType || (pending?.key === key ? pending.pointerType : firedPointerId !== null ? firedPointerType : suppressedKey === key ? suppressedPointerType : recentTouch ? 'touch' : '');
    if (type !== 'touch' && type !== 'pen') return;
    if (pending?.key === key || firedPointerId !== null || suppressedKey === key || recentTouch || options.canActivate(key, target)) {
      event.preventDefault?.();
    }
  }

  function consumeClick(/** @type {string} */ key, /** @type {PressClick | undefined} */ event) {
    restoreLink();
    if (suppressedKey !== key) return false;
    clearSuppressed();
    event?.preventDefault?.();
    event?.stopPropagation?.();
    return true;
  }

  return {
    bind(key, target) {
      return {
        onPointerdown: event => start(key, target, event),
        onPointermove: move,
        onPointerup: end,
        onPointercancel: end,
        onDragstart: () => { cancel(); if (firedPointerId !== null) finishFired(); },
        onContextmenu: event => onContextMenu(key, target, event),
        onKeydown: () => { if (suppressedKey === key) clearSuppressed(); },
        onClick: event => { consumeClick(key, event); },
      };
    },
    consumeClick,
    cancel,
    reset,
    dispose: reset,
  };
}

/** A bounded, expandable slice of the folder tree; no recursive render or offscreen subtree mounting.
 * @param {Pick<Map<string,FolderEntry[]>,'get'|'has'>} children @param {Set<string>} expanded @param {number} cap */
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

/** Directory navigation is distinct from the row's disclosure action.
 * @param {{path:string,children:Pick<Map<string,FolderEntry[]>,'get'|'has'>,expanded:Set<string>,cap:number,enter:(path:string,event:MouseEvent)=>void,toggle:(path:string)=>void,more:(event:MouseEvent)=>void}} props */
function FolderTreePanel(props) {
  const {h,TransitionGroup} = (/** @type {any} */ (globalThis)).Vue;
  const marks = {
    home:'m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
    folder:'M3 8V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8Zm0 1h18',
    check:'m5 12 5 5L20 7',
    chevron:'m9 5 7 7-7 7',
    plus:'M12 5v14M5 12h14'
  };
  const icon=(/** @type {keyof typeof marks} */ kind)=>h('svg',{
    class:'nf-switcher-icon',viewBox:'0 0 24 24','aria-hidden':'true',fill:'none',stroke:'currentColor','stroke-width':1.75,
    'stroke-linecap':'round','stroke-linejoin':'round'
  },[h('path',{d:marks[kind]})]);
  const current=(/** @type {string} */ path)=>props.path===path?'location':undefined;
  const destination=(/** @type {string} */ path,/** @type {string} */ name)=>h('button',{
    type:'button',class:'nf-folder-destination','aria-current':current(path),title:path||name,onClick:(/** @type {MouseEvent} */ event)=>props.enter(path,event)
  },[
    h('span',{class:['nf-folder-badge',!path&&'nf-folder-badge--root']},icon(path?'folder':'home')),
    h('span',{class:'nf-switcher-name'},name),
    current(path)&&h('span',{class:'nf-folder-current'},icon('check'))
  ]);
  const rows=treeSlice(props.children,props.expanded,props.cap);
  return h('nav',{id:'nf-folder-switcher','aria-label':'切换目录',class:'nf-folder-switcher','data-smoothed-surface':'',
    onVnodeMounted:({el})=>{
      const selected=el.querySelector('.nf-tree-items [aria-current=location]');
      const list=el.querySelector('.nf-tree-items');
      if(selected&&list)list.scrollTop=Math.max(0,selected.getBoundingClientRect().top-list.getBoundingClientRect().top-list.clientHeight/2);
    }
  },[
    h('header',{class:'nf-folder-switcher-head'},h('span','切换目录')),
    h(TransitionGroup,{tag:'ul',name:'nf-branch',class:'nf-tree-items'},()=>[
      h('li',{key:'root:',class:'nf-tree-root'},destination('','根目录')),
      ...rows.slice(0,props.cap).map(({node,level})=>{
        const expanded=props.expanded.has(node.path);
        return h('li',{key:'branch:'+node.path,class:['nf-tree-row',level>1&&'is-nested',current(node.path)&&'is-current'],
          style:{'--nf-depth':Math.min(level-1,4)}},[
          destination(node.path,node.name),
          props.children.has(node.path)&&h('button',{type:'button',class:'nf-folder-disclosure','aria-expanded':String(expanded),
            'aria-label':(expanded?'收起 ':'展开 ')+node.path,onClick:()=>props.toggle(node.path)},icon('chevron'))
        ]);
      }),
      rows.length>props.cap&&h('li',{key:'more:',class:'nf-tree-more'},h('button',{
        type:'button',onClick:props.more,class:'nf-folder-more'
      },[icon('plus'),h('span','显示更多目录')]))
    ])
  ]);
}

// Only directory browsing and local text searches include folder rows.
const showsFolders=(route,cross)=>!cross&&!route.storage&&!route.favorite;

// Keep display snapshots separate from the controller's authoritative rows,
// cursors and permissions. A cached directory is read-only until revalidated.
function filePresentation(Vue,workspace,state,route,entries,cap,pending) {
  const recent=new Map(), positions=new Map();
  // Offset and expansion are safe to keep even when the row cache is
  // invalidated, too large or filtered. Never store a different tab's scroll.
  const positionKey=r=>!r.tool&&!r.locate&&filesQuery(r)?.query;
  let target=null;
  function remember(){
    const key=positionKey(route.value);
    if(!key||pending.value||!state.listReady)return;
    positions.delete(key);
    positions.set(key,{top:globalThis.scrollY||0,cap:cap.value});
    if(positions.size>32)positions.delete(positions.keys().next().value);
  }
  const retained=Vue.shallowRef(null), skeleton=Vue.ref(false);
  const ordinary=r=>!r.tool&&!r.locate&&!r.category&&!r.q&&!r.storage&&!r.favorite&&isFolderPath(r.path);
  const begin=(rows=null)=>{
    retained.value=rows?.length?rows:null;
    pending.value=true;
  };
  const clear=()=>{
    recent.clear();target=null;
    retained.value=null;
    pending.value=false;
  };
  function navigate(next,initial) {
    const prior=route.value;
    if(next.tool){clear();return batch;}
    if(!initial&&prior.path!==next.path&&ordinary(prior)&&!pending.value&&state.listReady&&state.folderReady&&
        !state.listError&&!state.folderError&&!state.busy&&!state.folderBusy&&cap.value<=400){
      const rows=entries.value.slice(0,cap.value);
      recent.delete(prior.path);
      recent.set(prior.path,rows);
      if(recent.size>8)recent.delete(recent.keys().next().value);
    }
    const saved=ordinary(next)?recent.get(next.path):null;
    // Preserve keyed matches while a filter on the same directory is pending.
    const same=!initial&&prior.path===next.path&&!prior.tool&&!prior.locate&&!next.locate;
    begin(same&&state.listReady?entries.value.slice(0,cap.value):saved);
    const position=positions.get(positionKey(next));
    const changed=prior.path!==next.path;
    const parent=changed&&(!next.path||prior.path.startsWith(next.path+'/'));
    target=null;
    if(!next.locate){
      if(parent||prior.tool||(!changed&&position))target=position?.top||0;
      else if(changed)target=0;
    }
    return position?.cap||batch;
  }
  function reload(keep=false) {
    recent.clear();
    begin(keep?entries.value.slice(0,cap.value):null);
  }
  // Only gate a new query. A local retry or pagination must leave usable rows
  // mounted. Skip empty scan pages until we have a hit or the bounded run ends.
  Vue.watchEffect(()=>{
    if(!pending.value||workspace.route.section!=='files')return;
    const r=route.value, query=filesQuery(r);
    // When re-entering an interrupted read, sync may still be queued this tick.
    if(query&&!state.listReady&&!state.listError)return;
    if(query&&showsFolders(r,query.cross)&&!state.folderReady&&!state.folderError)return;
    if(state.busy&&!state.rows.length&&!state.listError)return;
    retained.value=null;
    pending.value=false;
  });
  const loading=Vue.computed(()=>pending.value&&!retained.value);
  Vue.watch([pending,route,()=>workspace.route.section],([waiting,,section],_,cleanup)=>{
    skeleton.value=false;
    if(!waiting||section!=='files')return;
    // A cached slice bridges a quick response only. Expire it directly into
    // the placeholder; the request and its authorization gate stay active.
    const timer=setTimeout(()=>{
      retained.value=null;
      skeleton.value=true;
    },retained.value?1000:150);
    cleanup(()=>clearTimeout(timer));
  });
  const visible=Vue.computed(()=>pending.value?retained.value||[]:entries.value);
  return {pending,loading,visible,skeleton,navigate,reload,clear,remember,
    reset:()=>{positions.clear();clear();},scrollTarget:()=>target,invalidate:()=>recent.clear()};
}

// Measure the same responsive tracks as real rows, only while a placeholder
// is mounted. A long refresh can start with the sheet far above the viewport.
function fileSkeleton(Vue,mode) {
  const {h}=Vue, count=Vue.ref(1);
  let disconnect;
  const measure=el=>{
    if(!el.isConnected||!el.firstElementChild)return;
    const style=getComputedStyle(el);
    const columns=style.display==='grid'?style.gridTemplateColumns.split(' ').length:1;
    const stride=el.firstElementChild.offsetHeight+(parseFloat(style.rowGap)||0);
    if(!stride)return;
    const available=innerHeight-Math.max(0,el.firstElementChild.getBoundingClientRect().top);
    count.value=Math.min(batch,columns*Math.max(1,Math.ceil(available/stride)));
  };
  const mount=({el})=>{
    const resize=()=>measure(el);
    resize();
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(resize);
    observer?.observe(el);
    window.addEventListener('resize',resize);
    disconnect=()=>{
      observer?.disconnect();
      window.removeEventListener('resize',resize);
    };
  };
  return ()=>{
    const list=mode.value==='list';
    return h('ul',{class:['nf-list','nf-list--'+mode.value,'nf-skeleton'],'aria-hidden':'true',inert:true,
      onVnodeMounted:mount,onVnodeUpdated:({el})=>measure(el),onVnodeBeforeUnmount:()=>disconnect?.()},
      Array.from({length:count.value},(_,i)=>h('li',{class:'nf-entry',key:i},[
        h('span',{class:'nf-main'},[
          h('span',{class:'nf-icon'}),
          h('span',{class:'nf-identity'},[h('i'),h('i')])
        ]),
        list&&['time','size','storage'].map(kind=>h('span',{class:'nf-col nf-col--'+kind}))
      ])));
  };
}

/** Native file browser. It never starts a Vue app or owns site navigation, auth or transfer scheduling. */
export const FilesView = {
  name:'FilesView', props:{workspace:{type:Object,required:true},compact:Boolean,airdrop:Object,shelf:Object},
  /** @param {{workspace:Workspace,compact:boolean,shelf?:ReturnType<typeof createReceiptShelf>,airdrop?:ReturnType<typeof import('./airdrop.mjs').createWorkspaceAirdrop>}} props */
  setup(props) {
    const {workspace,airdrop}=props;
    const browser = /** @type {any} */ (globalThis);
    const {Vue, KVault:kv} = browser;
    const {h, ref, shallowRef, shallowReactive, computed, watch, onBeforeUnmount, Transition, TransitionGroup, withDirectives, resolveDirective} = Vue;
    const {state,io} = takeFilesBrowser(workspace,Vue);
    const located=shallowReactive({phase:'idle',row:null}), bookmark=createBookmarkLocator(workspace,located);
    const pendingRead=ref(false);
    const directoryReady=()=>!pendingRead.value&&io.current()&&state.folderReady&&!state.folderBusy&&!state.folderError;
    const verifiedFolder=io.mayUpload;
    io.mayUpload=()=>!pendingRead.value&&verifiedFolder() && (!workspace.route.locate || (located.phase==='found' &&
      located.row?.name===workspace.route.locate && located.row?.metadata.folderPath===workspace.route.path));
    watch(()=>[workspace.auth.status,workspace.auth.epoch,workspace.auth.covered,workspace.auth.checking,
      workspace.route.section,workspace.route.tool,workspace.route.locate,workspace.route.path==='/'],bookmark.sync,{immediate:true});
    const checkLinks=createFileCheckLinks(workspace,io);
    function reload(keep=true) {
      if(workspace.route.tool==='trash')presentation.clear();
      else presentation.reload(keep);
      return io.sync(true);
    }
    const organizer=useFileOrganizer(workspace,{mayFile:io.mayOpen,has:io.hasFolder,
      children:p=>children.value.get(p)||[],crumbs:(p,enter)=>crumbs(p,enter,'目标路径'),
      ready:directoryReady,folderLoading:()=>state.folderBusy,folderError:()=>state.folderError,load:io.retryFolders,refresh:reload,
      listReady:()=>io.current()&&state.listReady&&!state.listError});
    const {received,receipts}=props.shelf||createReceiptShelf(workspace,location.origin,Vue);
    const allowDrop = () => io.mayUpload();
    const onReceipt = entry => receipts.add(entry,state.rows,path=>{
      presentation.invalidate();
      io.uploaded(path);
    });
    // Private shared store only; never consume a global DOM event or infer a management identity from a delivery URL.
    workspace.canUploadHere = allowDrop; workspace.onUploadReceipt = onReceipt; workspace.onUploadFolders = io.foldersChanged;
    watch(() => state.rows,rows => receipts.reconcile(rows),{flush:'sync'});
    const route = shallowRef(emptyRoute()), seen = ref(false), draft = ref(''), scope = ref('folder');
    const rememberedSort=ref('dateDesc'),sort=computed(()=>workspace.route.sort||rememberedSort.value);
    const mode = ref('grid'), cap = ref(batch);
    const skeleton=fileSkeleton(Vue,mode);
    /** @param {MouseEvent} event */
    const revealMore=event=>{
      const offset=cap.value;
      cap.value+=batch;
      if(event?.detail!==0)return;
      const trigger=/** @type {HTMLButtonElement} */ (event.currentTarget);
      const stage=trigger?.closest('.nf-stage'),snapshot=presentation.visible.value,current=route.value;
      // The paging button follows all rows and can disappear on the last slice.
      // Keyboard traversal resumes at the first newly mounted entry.
      void Vue.nextTick(()=>{
        if(!active()||previewCovered()||presentation.pending.value||cap.value!==offset+batch||
          current!==route.value||snapshot!==presentation.visible.value||!stage?.isConnected||
          (document.activeElement!==trigger&&document.activeElement!==document.body))return;
        const rows=stage.querySelectorAll('.nf-content:not([inert]) .nf-list > .nf-entry:not([inert])');
        const target=rows[offset]?.querySelector('.nf-main');
        if(target instanceof HTMLElement)target.focus();
      });
    };
    const searchOpen=ref(false), searchInput=ref(null), searchToggle=ref(null);
    const treeOpen = ref(false), expanded = ref(new Set()), treeCap = ref(batch), treeRoot=ref(null), treeTrigger=ref(null);
    watch(treeOpen,(open,_,cleanup)=>{
      if(!open)return;
      const outside=(/** @type {PointerEvent} */ event)=>{
        if(treeRoot.value&&!event.composedPath().includes(treeRoot.value))treeOpen.value=false;
      };
      document.addEventListener('pointerdown',outside,true);
      cleanup(()=>document.removeEventListener('pointerdown',outside,true));
    });
    const selecting = ref(false), filterOpen = ref(false);
    const selectButton=ref(null), finishButton=ref(null), mobileMoreButton=ref(null);
    const selectionStart=()=>props.compact?mobileMoreButton.value:selectButton.value;
    const startSelection=()=>{
      menu.close();selecting.value=true;
      void Vue.nextTick(()=>{if(selecting.value&&!previewCovered())finishButton.value?.focus({preventScroll:true});});
    };
    const clearBatch=()=>{
      menu.close();specialties.clearSelection();
      void Vue.nextTick(()=>{if(!previewCovered()&&workspace.route.section==='files')
        (selecting.value?finishButton.value:selectionStart())?.focus({preventScroll:true});});
    };
    const finishSelection=()=>{longPress.reset();selecting.value=false;clearBatch();};
    const productChoice=browser.KVaultControls ? resolveDirective('product-choice') : null;
    const selected = shallowRef(new Map());
    // Reuse one precise current-list membership set; replaced index rows are not selections.
    const renderedRows=computed(()=>state.listReady&&io.current()?new Set(state.rows):null);
    const selectedFiles=computed(()=>{
      const rows=renderedRows.value;
      return [...selected.value.values()].filter(row=>rows?.has(row));
    });
    const mayFile=row => io.mayOpen(row) || (io.current() && Number.isFinite(row.metadata.TimeStamp) && state.rows.some(hit=>
      hit.name===row.name && hit.metadata.TimeStamp===row.metadata.TimeStamp && hit.metadata.folderPath===row.metadata.folderPath && hit.metadata.fileSize===row.metadata.fileSize && hit.metadata.storageType===row.metadata.storageType));
    const toggleSelected = row => {
      if(!io.mayOpen(row))return;
      const set=new Map(selectedFiles.value.map(row=>[row.name,row]));
      if(set.has(row.name))set.delete(row.name);else if(set.size<100)set.set(row.name,row);else {kv?.showToast?.('单个合集最多 100 个文件','info');return;}
      selected.value=set;
    };
    const singlePreview=shallowRef([]),trashSources=new WeakMap();
    const focusSelection=()=>(selecting.value?finishButton.value:selectionStart())?.focus({preventScroll:true});
    // Presentation only: the existing serialized writer still owns confirmation,
    // permissions, duplicate suppression, exact receipts and undo.
    function previewRecycle(command,row) {
      trashSources.set(command,row);
      const item={kind:'file',row};
      singlePreview.value=[...singlePreview.value,item];
      const release=()=>{
        if(singlePreview.value.includes(item))singlePreview.value=singlePreview.value.filter(t=>t!==item);
      };
      // A hung request must not hide the row indefinitely. Expiring its visual
      // mask does not release the write lock, retry or infer a failed write.
      const timer=setTimeout(release,15000);
      return ()=>{clearTimeout(timer);release();};
    }
    const tools = useNativeFileTools(workspace,{mayFile,mayFolder:path=>path===workspace.route.path && io.mayUpload(),
      mayRecycle:io.mayOpen,previewRecycle,focusSelection,
      folder:()=>workspace.route.path,selected:()=>selectedFiles.value,refresh:reload,committed:(command,result)=>{
        presentation.invalidate();
        if(command.kind!=='trash-file'||result.pending)return;
        const source=trashSources.get(command),current=state.rows.find(row=>row.name===command.target);
        // A concurrent read may already hold a different version at this key.
        if(!source||current&&current!==source&&(!Number.isFinite(source.metadata.TimeStamp)||JSON.stringify(source)!==JSON.stringify(current)))return;
        if(workspace.route.locate===command.target){bookmark.reset();located.phase='missing';}
        if(current)state.rows=state.rows.filter(row=>row!==current);
        const set=new Map(selected.value);set.delete(command.target);selected.value=set;
      }});
    const visibleProtection=ref(tools.fence.version);
    async function refreshProtectedIndex(keep=false){
      const version=tools.fence.version,epoch=workspace.auth.epoch;
      await reload(keep);
      if(epoch===workspace.auth.epoch&&version===tools.fence.version&&io.current()&&state.listReady&&!state.listError)visibleProtection.value=version;
    }
    let downloadJob = null, batchDownload = null;
    const endDownload = () => {
      const job = downloadJob, queued = batchDownload;
      downloadJob = batchDownload = null;
      queued?.stop(); job?.cancel?.();
    };
    const specialties=useFileSpecialties(workspace,{
      mayFile:io.mayOpen,mayFolder:path=>directoryReady()&&io.hasFolder(path),
      refresh:reload,readReady:()=>io.current()&&state.listReady&&!state.listError&&!state.busy,
      mayWrite:tools.canCopy,showFavoriteToggle:false,openTrash:e=>tools.visit('trash',e),
      fileSelected:()=>selectedFiles.value,toggleFile:toggleSelected,clearFiles:()=>{selected.value=new Map();},
      focusSelection,
      moveSelected:(items,event)=>organizer.moveSelected(items,event),
      copySelected:rows=>copyFiles(rows),downloadSelected:rows=>downloadFiles(rows),
      shareSelected:e=>tools.shareSelected(e),shareCount:()=>selectedFiles.value.length,
    });
    let ownsPreview = false;
    const closePreview = () => { if (ownsPreview) { browser.KVaultQuickLook?.close(); ownsPreview = false; } };
    const previewCovered = () => workspace.auth.checking || workspace.auth.covered || workspace.auth.status !== 'admin';
    const menu=useFileCommandMenu(Vue,()=>!previewCovered()&&workspace.route.section==='files'&&!workspace.route.tool);
    const touchQuery=browser.matchMedia?.('(pointer: coarse), (hover: none)');
    const touchPrimary=ref(Boolean(touchQuery?.matches));
    const syncTouch=()=>{touchPrimary.value=Boolean(touchQuery?.matches);};
    touchQuery?.addEventListener?.('change',syncTouch);
    const canLongPress=(/** @type {{kind:'file',row:FileEntry}|{kind:'folder',path:string}} */ target)=>{
      if(!active()||previewCovered()||presentation.pending.value||workspace.route.tool)return false;
      if(target.kind==='file')return !receipts.matches(target.row,route.value)&&Boolean(renderedRows.value?.has(target.row))&&io.mayOpen(target.row);
      return directoryReady()&&io.hasFolder(target.path);
    };
    const longPress=createEntryLongPress({
      canActivate:(_key,/** @type {Parameters<typeof canLongPress>[0]} */ target)=>canLongPress(target),
      activate:(entryKey,target)=>{
        if(!canLongPress(target))return false;
        menu.close();treeOpen.value=false;
        const wasSelecting=selecting.value, alreadySelected=selectionKeys.value.has(entryKey);
        selecting.value=true;
        if(!wasSelecting&&alreadySelected)return true;
        specialties.toggle(target.kind==='file'?target.row:target.path,target.kind);
        return true;
      },
    });
    watch(previewCovered, covered => { if (covered) {longPress.reset();treeOpen.value=false;menu.close();closePreview();} else io.scheduleUploads(); },{flush:'sync'});
    watch(()=>[workspace.route.section,workspace.route.tool,mode.value,state.rows,state.folders],()=>{longPress.cancel();menu.close();},{flush:'sync'});
    watch(()=>props.compact,()=>{longPress.cancel();menu.close();treeOpen.value=false;});
    const cleanControls = () => { longPress.reset(); searchOpen.value=false; selecting.value=false; selected.value = new Map(); menu.close(); treeOpen.value = false; expanded.value = new Set(); treeCap.value = cap.value = batch; closePreview(); };
    // Reuse one collator only after Files is actually browsed, not on the Home bootstrap.
    let collator;
    const byName = (a,b) => (collator ||= new Intl.Collator('zh-CN',{numeric:true})).compare(a,b);
    const children = computed(() => {
      /** @type {Map<string,FolderEntry[]>} */ const groups = new Map();
      for (const node of state.folders) { if (!groups.has(node.parent)) groups.set(node.parent,[]); groups.get(node.parent).push(node); }
      // Sorting a collapsed subtree is unnecessary just to show its child count.
      const sorted=new Set();
      return {
        has:path=>groups.has(path),
        count:path=>groups.get(path)?.length||0,
        get(path){
          const list=groups.get(path);
          if(list&&list.length>1&&!sorted.has(path)){
            list.sort((a,b)=>byName(a.name,b.name));sorted.add(path);
          }
          return list;
        },
      };
    });
    const cross = computed(() => Boolean(filesQuery(route.value)?.cross));
    // Never mutate the live index or selection authority for an optimistic
    // transition. Only the readback immediately following an exact receipt
    // may shadow a stale duplicate; a new version or later read wins.
    const recyclePreview=computed(()=>singlePreview.value.length?[...specialties.preview(),...singlePreview.value]:specialties.preview());
    const recycling=()=>specialties.recycling()||singlePreview.value.length>0;
    const staleFiles=shallowRef(null),staleFolders=shallowRef(null);
    watch([route,()=>workspace.route.section,()=>workspace.route.locate,previewCovered,()=>workspace.auth.epoch],
      ()=>{
        staleFiles.value=staleFolders.value=null;
        if(singlePreview.value.length)singlePreview.value=[];
      },{flush:'sync'});
    // A completed head read can reuse identical row objects. Expire by read
    // rather than object lifetime; pagination does not revalidate the head.
    watch(()=>state.busy,busy=>{
      if(busy||state.paging||!io.current()||previewCovered()||!state.listReady||state.listError)return;
      staleFiles.value=null;
      const confirmed=specialties.preview();
      if(!confirmed.length||specialties.recycling())return;
      const files=new Map(confirmed.flatMap(t=>t.kind==='file'?[[t.row.name,t.row]]:[]));
      // A legacy locate pin is a separate snapshot, not a new listing.
      if(files.has(workspace.route.locate))bookmark.reset();
      staleFiles.value=new Set(state.rows.filter(row=>{
        const previous=files.get(row.name);
        return previous&&Number.isFinite(previous.metadata.TimeStamp)&&JSON.stringify(previous)===JSON.stringify(row);
      }));
    },{flush:'sync'});
    watch(()=>state.folderBusy,busy=>{
      if(busy||!io.current()||previewCovered()||!state.folderReady||state.folderError)return;
      staleFolders.value=null;
      const confirmed=specialties.preview();
      if(!confirmed.length||specialties.recycling())return;
      const folders=new Set(confirmed.flatMap(t=>t.kind==='folder'?[t.path]:[]));
      staleFolders.value=new Set(state.folders.filter(node=>folders.has(node.path)));
    },{flush:'sync'});
    // Directory and receipt updates leave the sorted file page intact.
    const sortedFiles = computed(() => {
      const order=sort.value,field=order.startsWith('size')?'fileSize':'TimeStamp';
      const numeric=!order.startsWith('name'),direction=order.endsWith('Desc')?-1:1;
      return state.rows.slice().sort((a,b) => {
        if(numeric){
          const delta=(Number(a.metadata[field])||0)-(Number(b.metadata[field])||0);
          if(delta)return direction*delta;
        }
        const n=byName(displayName(a),displayName(b));
        return (order==='nameDesc'?-n:n)||byName(a.name,b.name);
      });
    });
    const entries = computed(() => {
      const term = route.value.q.trim().toLowerCase();
      const dirs = !showsFolders(route.value,cross.value) || !state.folderReady ? [] : (children.value.get(route.value.path) || []).filter(node => !term || node.name.toLowerCase().includes(term));
      // Name descending applies to the displayed directories too, not the shared navigation tree.
      if(sort.value==='nameDesc')dirs.sort((a,b)=>byName(b.name,a.name));
      let files = sortedFiles.value;
      let pin=null;
      if (bookmark.has(located.row)) {
        const idx=files.findIndex(it=>it.name===located.row.name);
        pin=idx<0?located.row:files[idx];
        if(idx>=0)files=files.filter(it=>it!==pin);
      }
      const hidden=new Set(recyclePreview.value.map(it=>it.kind==='file'?it.row:it.path));
      const list=[...(pin?[pin]:[]),...received.value.filter(row => (!pin||row.name!==pin.name)&&receipts.matches(row,route.value)), ...dirs, ...files];
      if(!hidden.size&&!staleFiles.value&&!staleFolders.value)return list;
      return list.filter(row=>'metadata' in row?!staleFiles.value?.has(row)&&!hidden.has(row)
        :!staleFolders.value?.has(row)&&!hidden.has(row.path));
    });
    const presentation=filePresentation(Vue,workspace,state,route,entries,cap,pendingRead);
    watch(() => [workspace.auth.status,workspace.auth.epoch], () => {
      presentation.reset();
      filterOpen.value=false;io.resetAuth(); receipts.clear(); cleanControls(); endDownload(); seen.value = false; route.value = emptyRoute(); draft.value = ''; scope.value = 'folder';
    },{flush:'sync'});
    watch(() => [workspace.auth.status,workspace.auth.epoch,workspace.route.section,workspace.route.path,workspace.route.q,workspace.route.category,workspace.route.scope,workspace.route.favorite,workspace.route.storage,workspace.route.tool,tools.fence.version], (_,previous) => {
      const wasFiles=previous?.[2]==='files';
      if (workspace.auth.status === 'admin' && workspace.route.section === 'files') {
        const next = workspace.route;
        if (!seen.value) {
          mode.value=props.compact?'list':'grid';
          try {
            const saved=localStorage.getItem('adminViewMode');
            if(saved==='list'||saved==='grid')mode.value=saved;
            const old=localStorage.getItem('sort')||'';
            rememberedSort.value=Object.hasOwn(fileSorts,old)?old:'dateDesc';
          } catch { /* local preference optional */ }
        }
        if (!seen.value || next.q !== route.value.q || next.scope !== route.value.scope || next.path !== route.value.path || next.category !== route.value.category || next.favorite !== route.value.favorite || next.storage !== route.value.storage || next.tool !== route.value.tool) {
          if(wasFiles)presentation.remember();
          const limit=presentation.navigate(next,!seen.value);
          cleanControls(); draft.value = next.q; scope.value = next.category || next.scope === 'all' ? 'all' : 'folder';
          cap.value=limit;
          route.value = {...next};
        }
        seen.value = true;
      } else {
        if(wasFiles)presentation.remember();
        longPress.reset(); treeOpen.value=false; menu.close(); filterOpen.value=false; closePreview();
      }
      if(workspace.route.section==='files'&&workspace.auth.status==='admin'&&visibleProtection.value!==tools.fence.version)void refreshProtectedIndex();else void io.sync();
    }, {immediate:true});
    onBeforeUnmount(() => {
      if (workspace.canUploadHere === allowDrop) workspace.canUploadHere = null;
      if (workspace.onUploadReceipt === onReceipt) workspace.onUploadReceipt = null;
      if (workspace.onUploadFolders === io.foldersChanged) workspace.onUploadFolders = null;
      touchQuery?.removeEventListener?.('change',syncTouch);
      longPress.dispose(); closePreview(); endDownload(); receipts.clear(); bookmark.reset(); presentation.clear(); io.dispose();
    });
    const motion=useFilesMotion(Vue,workspace,{mode,route,cap,presentation,received,state,preview:()=>recyclePreview.value});
    const dialogView=child=>h(Transition,{css:false,onLeave:motion.leaveDialog},
      ()=>child?Vue.cloneVNode(child,{closedby:'any'}):null);
    const dragging=ref(false);
    const dragEnd=()=>{dragging.value=false;};
    const dragStart=e=>{
      dragging.value=allowDrop()&&!previewCovered()&&Array.from(e.dataTransfer?.types||[]).includes('Files');
    };
    watch([previewCovered,route,()=>workspace.route.section],dragEnd);
    globalThis.addEventListener?.('dragend',dragEnd);
    globalThis.addEventListener?.('blur',dragEnd);
    onBeforeUnmount(()=>{
      globalThis.removeEventListener?.('dragend',dragEnd);
      globalThis.removeEventListener?.('blur',dragEnd);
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
    const openFolder = (path) => { treeOpen.value=false; if (isFolderPath(path)) change(directoryLink(path)); };
    const notify = (message,type,options=undefined) => kv?.showToast?.(message,type,options);
    // One notice per selection. The transfer queue owns progress, controls and results.
    function downloadFeedback(allowStart) {
      let started=false;
      const guarded=action=>()=>{if(allowStart())action();};
      return {
        onStart(){
          if(started)return;
          started=true;
          if(!allowStart()||!active())return;
          notify('下载已开始','info',{
            duration:4000,actionLabel:'查看传输',
            action:guarded(()=>{
              workspace.navigate('transfers',{transferTab:'queue'});
              workspace.revealDownloadQueue?.();
            }),
          });
        },
        notify(message,type,options){
          if(!allowStart() || started && !options?.action && (type==='success'||type==='info'))return;
          notify(message,type,options?.action?{...options,action:guarded(options.action)}:options);
        },
      };
    }
    const download = (row) => {
      if (!mayRead(row)) return;
      if (typeof kv?.scheduleDownload !== 'function') return notify('下载引擎未就绪，请稍后重试','error');
      if (downloadJob || batchDownload) return notify('已有文件正在下载','info');
      const job = {cancel:null}, epoch = workspace.auth.epoch, name = displayName(row);
      const sameUser = () => workspace.auth.status === 'admin' && workspace.auth.epoch === epoch;
      const allowStart = () => sameUser() && !previewCovered();
      return kv.scheduleDownload({url:new URL(fileHref(row),location.origin).href,fileName:name,file:row,source:'admin',
        allowStart,observeNativeAdmin:workspace.transfers?.observeDownload,...downloadFeedback(allowStart),
        onPrepare:() => { if (sameUser()) downloadJob = job; },
        onJob:handle => { if (!sameUser() || downloadJob !== job) handle.cancel(); else job.cancel = handle.cancel; },
        onSettled:() => { if (downloadJob === job) downloadJob = null; },
      });
    };
    const preview = (row,event,href='') => {
      if (previewCovered() || !mayRead(row)) { event.preventDefault(); return; }
      const quick = browser.KVaultQuickLook;
      if (!quick || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        if (href && event.currentTarget?.tagName === 'BUTTON') {
          if (event.metaKey || event.ctrlKey || event.shiftKey) browser.open?.(href,'_blank','noopener');
          else browser.location?.assign?.(href);
        }
        return; // Native standalone preview link is the fallback.
      }
      event.preventDefault(); const files = entries.value.slice(0,cap.value).filter(item => 'metadata' in item);
      ownsPreview = true;
      quick.open(files,files.indexOf(row),event.currentTarget,item => {
        const url = new URL(fileHref(item),location.origin).href;
        return {key:item.name,url,name:displayName(item),size:item.metadata.fileSize,nativeImage:true,copyUrl:copyDestination(item),
          mayPlay:() => !previewCovered() && mayRead(item),download:() => download(item)};
      });
    };
    const copy = async (row,trigger) => {
      if (!mayRead(row)) return;
      const link=copyDestination(row); if (!link) return notify('尚未收到有效的分享链接，不提供替代直链','info');
      const ok = await kv.copyText(link);
      if(ok&&mayRead(row)&&trigger?.isConnected)motion.copied(trigger);
      if (mayRead(row)) notify(ok ? '已复制文件链接' : '未能复制，请重试',ok ? 'success' : 'error');
    };
    async function copyFiles(rows) {
      if (!rows.length || !rows.every(io.mayOpen) || previewCovered() || !tools.canCopy()) return false;
      const links=rows.map(copyDestination);
      if (links.some(link=>!link)) { notify('部分分享链接尚未确认，本次没有复制','info');return false; }
      const epoch=workspace.auth.epoch, ok=await kv.copyText(links.join('\n'));
      if (workspace.auth.epoch===epoch && !previewCovered()) notify(ok?'已复制 '+links.length+' 个链接':'未能复制，请重试',ok?'success':'error');
      return ok;
    }
    function downloadFiles(rows) {
      if (!rows.length || !rows.every(io.mayOpen) || previewCovered() || downloadJob || batchDownload) return false;
      if (typeof kv?.scheduleDownload!=='function') return notify('下载引擎未就绪，请稍后重试','error');
      const epoch=workspace.auth.epoch, handles=new Set();
      let stopped=false;
      const allowStart=()=>!stopped && workspace.auth.epoch===epoch && !previewCovered();
      const action={stop(){stopped=true;for(const handle of handles)handle.cancel();handles.clear();}};
      const feedback=downloadFeedback(allowStart);
      batchDownload=action;
      return kv.scheduleDownload(rows.map(row=>{
        let job;
        return {url:new URL(fileHref(row),location.origin).href,fileName:displayName(row),file:row,source:'admin',allowStart,observeNativeAdmin:workspace.transfers?.observeDownload,
          ...feedback,
          onJob:handle=>{if(!allowStart())handle.cancel();else{job=handle;handles.add(handle);}},
          onSettled:()=>{if(job)handles.delete(job);},
        };
      })).finally(()=>{if(batchDownload===action)batchDownload=null;});
    }
    const button = (label,action,other={}) => h('button',{type:'button',onClick:action,...other},label);
    const glyphs={
      plus:'M12 4v16M4 12h16',back:'m15 5-7 7 7 7',down:'m5 9 7 7 7-7',
      star:'m12 3 2.85 5.8 6.4.93-4.63 4.5 1.1 6.37L12 17.6l-5.72 3 1.1-6.37-4.63-4.5 6.4-.93Z',

      search:'m21 21-4.3-4.3M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
      refresh:'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16M16 16h5v5',
      upload:'M12 16V3m-5 5 5-5 5 5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4',
      filter:'M3 4h7m4 0h7M3 12h5m4 0h9M3 20h9m4 0h5M14 2v4M8 10v4m8 4v4',
      grid:[3,14].flatMap(x=>[3,14].map(y=>`M${x} ${y+1}q0-1 1-1h5q1 0 1 1v5q0 1-1 1h-5q-1 0-1-1Z`)).join(''),
      list:'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
      home:'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      bookmark:'m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z',
      close:'M6 6l12 12M6 18 18 6'
    };
    const glyph=k=>h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.75','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',class:'nf-glyph'},[h('path',{d:glyphs[k]})]);
    const selectionKeys=computed(()=>new Set(specialties.selected().map(x=>x.kind==='file'?'file:'+x.row.name:'dir:'+x.path)));
    // Decode once per mounted thumbnail. A failed image leaves the type icon intact.
    const thumbnailReady=async e=>{
      const img=e.currentTarget,url=img.currentSrc,epoch=workspace.auth.epoch;
      try { await img.decode?.(); } catch { if(!img.naturalWidth)return; }
      if(img.isConnected&&img.currentSrc===url&&img.naturalWidth&&epoch===workspace.auth.epoch)
        img.dataset.ready='';
    };
    /** @type {WeakMap<FileEntry|FolderEntry,{name:string,mime:unknown,folder:boolean,family:string,className:string}>} */
    const glyphCache=new WeakMap();
    const icon = (row,folder=false,thumbnail=false) => {
      const name=folder?'':displayName(row), mime=folder?'':row.metadata.mimeType;
      let glyphEntry=glyphCache.get(row);
      if(!glyphEntry||glyphEntry.name!==name||glyphEntry.mime!==mime||glyphEntry.folder!==folder){
        glyphEntry={name,mime,folder,family:kv?.fileIconFamily?.(name,mime,folder)||'file',
          className:kv?.fileIconClass?.(name,mime,folder)||'kv-file-icon'};
        glyphCache.set(row,glyphEntry);
      }
      const family=glyphEntry.family;
      const guarded=!folder&&(row.metadata.sharePasswordHash||row.metadata.shareExpiresAt||row.metadata.shareMaxDownloads);
      return h('span',{class:'nf-icon','data-family':family,'aria-hidden':'true'},[
        h('i',{class:glyphEntry.className}),
        thumbnail&&kv?.thumbUrl&&!guarded&&family==='image'&&!/\.svgz?$/i.test(name)&&h('img',{
          src:kv.thumbUrl(fileHref(row))+'?thumbOnly=1',alt:'',loading:'lazy',decoding:'async',draggable:false,
          onVnodeMounted:({el})=>{if(el.complete&&el.naturalWidth){el.dataset.instant='';el.dataset.ready='';}},
          onLoad:thumbnailReady,onError:e=>{delete e.currentTarget.dataset.ready;e.currentTarget.hidden=true;}
        }),
        !folder&&row.metadata.liked&&h('span',{class:'nf-favorite-mark'},glyph('bookmark'))
      ]);
    };
    const timeFormat=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
    const timeText=raw=>{const n=Number(raw);return Number.isFinite(n)&&n>0&&n<8640000000000000?timeFormat.format(n).replaceAll('/','-'):'—';};
    /** @param {(raw:unknown)=>string} format */
    function memoizedNumberLabel(format){
      /** @type {WeakMap<FileEntry,{raw:number,label:string}>} */const cache=new WeakMap();
      /** @param {FileEntry} row @param {unknown} raw */
      function label(row,raw){
        if(typeof raw!=='number'||!Number.isFinite(raw))return format(raw);
        const hit=cache.get(row);
        if(hit&&Object.is(hit.raw,raw))return hit.label;
        const text=format(raw);cache.set(row,{raw,label:text});return text;
      }
      return label;
    }
    const sizeLabel=memoizedNumberLabel(raw=>raw==null?'—':kv?.formatBytes?.(raw)||'—');
    const timeLabel=memoizedNumberLabel(timeText);
    const dataCell=(value,kind)=>h('span',{class:'nf-col nf-col--'+kind,title:value},value);
    const switchMode = (value,event) => {
      const group=event?.currentTarget?.parentElement;
      mode.value=value;
      try { localStorage.setItem('adminViewMode',value); } catch { /* continue in memory */ }
      // On narrow layouts only the alternative view remains visible.
      if(props.compact&&group&&event.detail===0)Vue.nextTick(()=>group.querySelector('[aria-pressed=false]')?.focus({preventScroll:true}));
    };
    const submit = event => {
      event.preventDefault();
      const q=draft.value.trim();
      if(!q)return clearSearch();
      draft.value=q;
      change({path:route.value.path,category:route.value.category,q,scope:route.value.category?'all':scope.value});
    };
    const parts = p => p.split('/').filter(Boolean);
    const crumbs = (path=route.value.path,enter=openFolder,title='当前路径') => {
      const arr = parts(path);
      const root = button([glyph('home'),h('span','根目录')],() => enter(''),{
        'aria-label':'根目录','aria-current':!arr.length ? 'location' : undefined
      });
      return h('ol',{
        key:path,class:'nf-crumbs','aria-label':title,
        onVnodeMounted:({el})=>{if(arr.length)el.scrollLeft=el.scrollWidth;}
      },[h('li',{key:''},root),...arr.map((part,i) => {
        const p = arr.slice(0,i+1).join('/'); return h('li',{key:p},button([h('span',part)],() => enter(p),{title:part,'aria-current':i === arr.length-1 ? 'location' : undefined}));
      })]);
    };
    function toggleTree(){
      if(!treeOpen.value){
        const trail=parts(route.value.path),open=new Set(expanded.value);
        for(let n=1;n<trail.length;n++)open.add(trail.slice(0,n).join('/'));
        expanded.value=open;
      }
      treeOpen.value=!treeOpen.value;
    }
    const tree = (title='目录树') => h('div',{class:'nf-tree',ref:treeRoot,
      onKeydown:e=>{
        if(e.key!=='Escape'||!treeOpen.value)return;
        e.preventDefault();e.stopPropagation();treeOpen.value=false;
        treeTrigger.value?.focus({preventScroll:true});
      },
      onFocusout:e=>{if(e.relatedTarget&&!e.currentTarget.contains(e.relatedTarget))treeOpen.value=false;}
    },[
      button(props.compact?[h('span',title),state.folderReady&&glyph('down')]:title,
        toggleTree,
        {class:'nf-nav-item',ref:treeTrigger,disabled:!state.folderReady,'aria-label':props.compact?title+'，目录树':'目录树',
          'aria-current':props.compact?'location':undefined,title:route.value.path||'目录树',
          'aria-controls':treeOpen.value?'nf-folder-switcher':undefined,'aria-expanded':String(treeOpen.value)}),
      h(Transition,{name:'nf-folders-pop',onBeforeEnter:el=>{el.inert=false;},onBeforeLeave:el=>{el.inert=true;}},
        ()=>treeOpen.value&&h(FolderTreePanel,{
          path:route.value.path,children:children.value,expanded:expanded.value,cap:treeCap.value,
          enter:(path,event)=>{
            if(previewCovered()||!state.folderReady||(path!==''&&!io.hasFolder(path)))return;
            openFolder(path);
            if(event.detail===0)void Vue.nextTick(()=>treeTrigger.value?.focus({preventScroll:true}));
          },
          toggle:path=>{const set=new Set(expanded.value);if(set.has(path))set.delete(path);else set.add(path);expanded.value=set;},
          more:event=>{
            const offset=treeCap.value,trigger=event.currentTarget;
            treeCap.value+=batch;
            if(event.detail!==0)return;
            const list=trigger.closest('.nf-tree-items');
            // New rows precede the paging button, which may disappear entirely.
            // Resume keyboard traversal at the first revealed folder, not the page.
            void Vue.nextTick(()=>{
              if(!treeOpen.value||treeCap.value!==offset+batch||!list?.isConnected||
                (document.activeElement!==trigger&&document.activeElement!==document.body))return;
              list.querySelectorAll('.nf-tree-row .nf-folder-destination')[offset]?.focus();
            });
          }
        }))
    ]);
    const compactPath = (path,category) => {
      if(cross.value)return h('div',{class:'nf-cross-label'},[
        button([glyph('back'),'全部文件'],()=>change(library)),
        h('strong',category?fileCategories[category]:route.value.favorite?'我的收藏':'全部目录')
      ]);
      const names=parts(path),parent=names.slice(0,-1).join('/');
      return h('ol',{key:path,class:'nf-crumbs','aria-label':'当前路径'},[
        path&&h('li',button([glyph('back'),h('span',names.at(-2)||'根目录')],()=>openFolder(parent),{title:parent||'根目录','aria-label':'返回 '+(names.at(-2)||'根目录')})),
        h('li',tree(names.at(-1)||'全部文件'))
      ]);
    };
    const folderRow = (node) => {
      const entryKey='dir:'+node.path, active=selectionKeys.value.has(entryKey), menuKey='folder:'+node.path;
      const folders=children.value.count(node.path);
      const summary=[
        folders ? folders+' 个文件夹' : '',
        node.count!==null&&(!folders||node.count) ? node.count+' 个文件' : ''
      ].filter(Boolean).join(' · ');
      return h('li',{'data-corner-profile':'round',class:['nf-entry nf-dir',active&&'is-selected'],key:entryKey,...longPress.bind(entryKey,{kind:'folder',path:node.path})},[
        button([icon(node,true),h('span',{class:'nf-identity'},[h('strong',node.name),summary&&h('small',summary)])],
          e => {if(longPress.consumeClick(entryKey,e))return;if(selecting.value)specialties.toggle(node.path,'folder');else openFolder(node.path);},{class:'nf-main',title:selecting.value?(active?'取消选择 ':'选择 ')+node.path:'打开 '+node.path,
          'aria-label':(selecting.value?'选择文件夹 ':'打开文件夹 ')+node.name,
          'aria-pressed':selecting.value?String(active):undefined}),
        mode.value==='list'&&[dataCell('—','time'),dataCell('—','size'),dataCell('—','storage')],
        (selecting.value||active)&&specialties.selection(node.path,'folder'),
        ...menu.render(menuKey,'目录操作：'+node.name,()=>io.current()&&state.folderReady&&!state.folderBusy&&!state.folderError&&io.hasFolder(node.path),()=>{
          const [rename,move]=organizer.folderButtons(node.path);
          return [{rename,move}];
        })]);
    };
    let focused='';
    watch(()=>[workspace.auth.epoch,workspace.route.section,workspace.route.locate],()=>{focused='';});
    const fileRow = (row) => {
      const isReceipt = receipts.matches(row,route.value);
      const name = displayName(row); const meta = row.metadata; const size = sizeLabel(row,meta.fileSize);
      const storage=fileStorages[readStorage(meta.storageType)]||'—';
      const dir = isFolderPath(meta.folderPath) ? meta.folderPath : null;
      const context=[isReceipt?'索引待确认':'',cross.value&&dir!==null?dir||'根目录':''].filter(Boolean).join(' · ');
      const details=mode.value==='grid'
        ? (context?'':size)
        : [size,storage].filter(text=>text!=='—').join(' · ');
      const href = '/preview.html?' + new URLSearchParams({url:fileHref(row),title:name,...(meta.fileSize > 0 ? {size:String(meta.fileSize)} : {})});
      const managed=!isReceipt && renderedRows.value?.has(row);
      const target=workspace.route.locate===row.name && located.phase==='found' && dir===workspace.route.path;
      const entryKey='file:'+row.name, chosen=selectionKeys.value.has(entryKey);
      const openMain=e=>{
        if(longPress.consumeClick(entryKey,e))return;
        if(selecting.value&&managed&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){e.preventDefault();specialties.toggle(row,'file');}
        else preview(row,e,href);
      };
      const mainBody=[icon(row,false,(managed||presentation.pending.value&&!isReceipt)&&!previewCovered()),h('span',{class:'nf-identity'},[
        h('strong',name),
        (context||details)&&h('small',{class:context?'nf-caption nf-caption--always':'nf-caption',title:context||undefined},
          [context,details&&h('span',{class:'nf-inline-meta'},(context?' · ':'')+details)])])];
      return h('li',{'data-corner-profile':'round',class:['nf-entry',chosen&&'is-selected'],'data-ql-key':row.name,'data-liked':meta.liked?'':null,key:entryKey,...longPress.bind(entryKey,{kind:'file',row}),...(target&&{tabindex:-1,'data-native-located':'',
        ref:el=>{if(el && focused!==row.name && !workspace.auth.covered) {focused=row.name;Vue.nextTick(()=>{
          if(el.isConnected && workspace.route.locate===row.name && workspace.route.section==='files' && !workspace.auth.covered)el.focus();
        });}}}),'data-file-origin':isReceipt ? 'receipt' : 'index'},[
        touchPrimary.value
          ? button(mainBody,openMain,{class:'nf-main',title:name})
          : h('a',{class:'nf-main',href,title:name,draggable:false,onClick:openMain},mainBody),
        mode.value==='list'?[dataCell(timeLabel(row,meta.TimeStamp),'time'),dataCell(size,'size'),dataCell(storage,'storage')]:null,
        (selecting.value||chosen)&&managed&&specialties.selection(row,'file'),
        ...menu.render('file:'+row.name,'文件操作：'+name,()=>mayRead(row),()=>{
          const [rename,move]=managed?organizer.fileButtons(row):[];
          const [favorite,cloud]=managed?specialties.fileActions(row):[];
          const copyable=copyDestination(row);
          return [
            {download:button('下载',()=>download(row)),check:managed&&checkLinks.file(row)&&button('核对文件一致性',()=>checkLinks.openFile(row)),
              folder:cross.value&&dir!==null&&button('打开所在目录',()=>{if(mayRead(row))openFolder(dir);})},
            {shares:managed&&button('分享文件',e=>tools.shareFile(row,e)),link:button(copyable?'复制链接':'分享链接待确认',e=>copy(row,e.currentTarget),{disabled:!copyable}),
              show:managed&&publicationFromRow(row)&&button('准备公开到影像展',()=>handoffPublication(workspace,row,io.mayOpen))},
            {rename,favorite,move,cloud},
            {trash:managed&&button('移入回收站',e=>tools.trashFile(row,e),{class:'is-danger'}),hide:isReceipt&&button('隐藏本次回执',()=>receipts.forget(row))},
          ];
        })]);
    };
    const note = (msg,action,label='重试') => h('div',{class:'nf-note',role:'status'},[h('span',msg),action && button(label,action)]);
    const empty = (msg,filtered) => h('div',{class:'nf-note nv-empty empty-state','data-corner-profile':'round',role:'status'},[
      h('i',{'aria-hidden':'true',class:filtered?'fas fa-magnifying-glass':'fas fa-folder-open'}),h('span',msg),
      filtered?button('清除筛选并返回根目录',()=>change(library)):props.compact&&!route.value.path&&io.mayUpload()&&uploadButton()]);
    const library = {...directoryLink(''),storage:'',favorite:false,tool:''};
    const uploadButton=()=>button([glyph('upload'),h('span','上传')],()=>{if(io.mayUpload())workspace.uploadTo(workspace.route.path);},
      {class:'nf-upload',disabled:!io.mayUpload(),'aria-label':'上传到当前目录',title:'上传到当前目录'});
    const clearSearch=()=>{
      const reset=clearedSearch(route.value),path=route.value.path,origin=document.activeElement;
      draft.value='';
      searchOpen.value=false;
      scope.value=reset.scope;
      if(route.value.q)change(reset);
      // The clear button disappears, and on phones the search input becomes inert.
      // Keep keyboard focus on the remaining search control, not the page body.
      void Vue.nextTick(()=>{
        if(!active()||previewCovered()||workspace.route.tool||workspace.route.path!==path||workspace.route.q||
          (document.activeElement!==origin&&document.activeElement!==document.body))return;
        (props.compact?searchToggle.value:searchInput.value)?.focus({preventScroll:true});
      });
    };
    const toggleSearch=()=>{
      treeOpen.value=false;
      if(searchOpen.value||route.value.q){
        clearSearch();
      }else{
        searchOpen.value=true;
        Vue.nextTick(()=>searchInput.value?.focus());
      }
    };
    const addMenu = path => {
      const [create,review]=organizer.header(path,!cross.value,true);
      const air=airdrop?.available.value;
      const unavailable=cross.value&&!air&&!review;
      const result=menu.render('add','添加',active,()=>[
        {upload:!cross.value&&button('上传文件',()=>{if(io.mayUpload())workspace.uploadTo(path);},{disabled:!io.mayUpload()}),
          create,check:review},
        {air:air&&button(airdrop.loading?.value?'加载中…':'隔空投送',()=>airdrop.open(),{'aria-busy':airdrop.loading?.value,disabled:!airdrop.canOpen.value})}
      ],glyph('plus'),unavailable);
      return [Vue.cloneVNode(result[0],{class:'nf-quick-add',title:unavailable?'进入目录后添加':'添加'}),...result.slice(1)];
    };
    const refreshList=()=>refreshProtectedIndex(true);
    const refreshButton=compact=>button(glyph('refresh'),refreshList,{onVnodeBeforeUpdate:motion.finishSpin,class:['nf-icon-control',compact&&'nf-quick-refresh'],'aria-label':'刷新文件列表',title:'刷新文件列表',disabled:state.busy||state.folderBusy,'aria-busy':state.busy||state.folderBusy});
    const focusFilterTrigger=()=>{if(props.compact)mobileMoreButton.value?.focus({preventScroll:true});else browser.document.querySelector('.nf-filter-trigger')?.focus();};
    const toggleMobileFilter=()=>{
      filterOpen.value=!filterOpen.value;
      if(filterOpen.value)void Vue.nextTick(()=>browser.document.querySelector('#nf-file-filters :is(.kv-choice-trigger,select)')?.focus({preventScroll:true}));
    };
    const applySort=next=>{
      if(next===sort.value||!Object.hasOwn(fileSorts,next))return;
      change({sort:next});
      if(workspace.route.sort!==next)return;
      // Remember explicit choices in the existing local preference. Reading a
      // bookmark or restoring history must not overwrite the device default.
      rememberedSort.value=next;
      try{localStorage.setItem('sort',next);}catch{/* preference optional */}
    };
    const viewChoices=compact=>h('div',{class:'kv-segment nf-view-toggle',role:'group','aria-label':'显示选项'},[['grid','平铺视图'],['list','列表视图']].map(([id,label])=>
      button(compact?[glyph(id),h('span',label)]:glyph(id),e=>{if(compact)menu.close(true);switchMode(id,e);},{class:'kv-segment__item','aria-label':label,title:label,'aria-pressed':String(mode.value===id)})));
    const mobileTools=()=>h('div',{class:'nf-mobile-tools',role:'group','aria-label':'文件显示设置'},[
      h('div',{class:'nf-menu-setting'},[h('span','排序'),choice('排序方式',fileSorts,sort.value,next=>{menu.close(true);applySort(next);},'nf-file-sort')]),
      h('div',{class:'nf-menu-setting'},[h('span','视图'),viewChoices(true)])
    ]);
    const directoryMenu = (path,pending,filterCount) => {
      const here=!cross.value&&path&&io.mayUpload();
      const check=!cross.value&&checkLinks.folder(path);
      if(!props.compact&&!here&&!check)return [];
      const result=menu.render('directory','更多操作',active,()=>[
        props.compact?{
          select:!selecting.value&&button('选择',startSelection,{class:'nf-select-mode',disabled:pending,'aria-pressed':'false'}),
          filter:button(filterCount?'筛选（'+filterCount+'）':'筛选',toggleMobileFilter,{class:'nf-menu-filter', 'aria-expanded':String(filterOpen.value),'aria-controls':'nf-file-filters'}),
          favorite:button('我的收藏',()=>change({...library,favorite:true,scope:'all'})),
          trash:button('回收站',e=>tools.visit('trash',e))
        }:{},
        {shares:here&&button('分享当前目录',e=>tools.shareFolder(e)),
          check:check&&button('核对当前目录',()=>checkLinks.openFolder(path))},
        {trash:here&&button('回收当前目录',e=>tools.trashFolder(e),{class:'is-danger'})}
      ],undefined,false,props.compact?mobileTools:undefined);
      return props.compact?[Vue.cloneVNode(result[0],{class:'nf-directory-more',ref:mobileMoreButton,title:'更多操作'}),...result.slice(1)]:result;
    };
    const heading = () => h('header',{class:'nf-intro nf-original-title'},[
      h('h2',{id:'nf-title'},'文件'),fileAreas()
    ]);
    function choice(label,options,value,select,kind){
      const items=Object.entries(options);
      const control=h('select',{'aria-label':label,value,onChange:e=>{const next=e.currentTarget.value;if(next!==value&&Object.hasOwn(options,next))select(next);}},
        items.map(([id,text])=>h('option',{key:id,value:id},text)));
      // Keep pointer focus inside the picker until the label activates its radio.
      // Otherwise the focusable workspace main closes the popover on mousedown.
      return h('span',{class:['kv-choice',kind,value&&'is-set'],tabindex:-1},[
        productChoice?withDirectives(control,[[productChoice]]):control
      ]);
    }
    // The type picker and its chip change one facet, not the submitted search.
    // A bare library returns to its directory; remaining global filters keep their scope.
    const setCategory=category=>change({category,scope:filesQuery({...route.value,category})?.cross?'all':'folder'});
    const setStorage=storage=>change(storage?{storage}:{storage,scope:filesQuery({...route.value,storage})?.cross?'all':'folder'});
    const setFavorite=favorite=>change(favorite?{favorite}:{favorite,scope:filesQuery({...route.value,favorite})?.cross?'all':'folder'});
    const pill=(key,label,clear)=>button([label,glyph('close')],e=>{
      // A keyboard-activated chip disappears on removal; keep focus on the stable filter entry.
      if(e.detail===0&&e.currentTarget===browser.document.activeElement)focusFilterTrigger();
      clear();
    },{key,'aria-label':'移除筛选：'+label});
    function fileAreas(){return h('div',{class:'kv-segment nf-file-areas',role:'group','aria-label':'文件区域'},[['','全部文件'],['trash','回收站']].map(([tool,label])=>{
      const current=(workspace.route.tool||'')===tool&&!cross.value;return h('a',{key:label,class:'kv-segment__item',href:workspace.href('files',!tool&&!workspace.route.tool?library:{tool}),'aria-current':current?'true':undefined,'aria-selected':undefined,onClick:e=>{
        if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();
        if(!current&&workspace.route.section==='files'&&workspace.auth.status==='admin'&&!workspace.auth.checking&&!workspace.auth.covered)workspace.navigate('files',!tool&&!workspace.route.tool?library:{tool});
      }},label);
    }));}
    return () => {
      if (workspace.auth.status !== 'admin' || !seen.value) return h('section',{class:'nf-view','aria-label':'文件'},[
        h('h2','文件'),h('p',{class:'nf-note'},workspace.auth.status === 'pending' ? '正在验证身份…' : '仅管理员可管理文件。')]);
      if(workspace.route.tool==='trash')return h('section',{class:'nf-view','aria-labelledby':'nf-title'},[
        heading(),h('div',{class:'nf-sheet',ref:motion.sheet},[tools.render()])]);
      if (!filesQuery(route.value)) return h('section',{class:'nf-view','aria-label':'文件'},[h('h2','文件'),
        fileAreas(),note('目录或筛选无效，未读取文件。',() => change({...directoryLink(''),storage:'',favorite:false}),'清除筛选并返回根目录')]);
      const {category,path,q} = route.value, all = presentation.visible.value;
      const pending=presentation.pending.value, showSkeleton=presentation.loading.value&&presentation.skeleton.value;
      const needsTree=showsFolders(route.value,cross.value);
      const searching=searchOpen.value||!!q;
      const batchMode=selecting.value||selectionKeys.value.size>0;
      const select=selecting.value?null:button('选择',startSelection,{ref:selectButton,class:'nf-select-mode',disabled:pending,'aria-pressed':'false'});
      const more=all.length>cap.value ? button('显示更多条目',revealMore) :
        state.after&&!state.listError ? button('读取下一批',io.next,{disabled:state.busy}) : null;
      const filterCount = Number(!!category)+Number(!!route.value.storage)+Number(!!route.value.favorite);
      const folderMissing = !cross.value && state.folderReady && path && !io.hasFolder(path);
      return h('section',{class:['nf-view nf-browser',dragging.value&&'nf-dragging'],'aria-label':'文件',
        onDragenter:dragStart,onDragleave:e=>{if(!e.currentTarget.contains(e.relatedTarget))dragEnd();},onDrop:dragEnd},[
        h('div',{class:'ambient-glow','aria-hidden':'true'},[
          h('div',{class:'ambient-orb orb-1'}),h('div',{class:'ambient-orb orb-2'})
        ]),
        batchMode&&specialties.selectionHeader(finishSelection,finishButton),
        h('div',{class:'nf-card nf-classic-toolbar'},[
          h('div',{class:['nf-pathline',props.compact&&'nf-pathline--compact']},[
            props.compact?compactPath(path,category):cross.value?h('span',{class:'nf-cross-label'},category?fileCategories[category]+' · 全部目录':'全部目录'):crumbs(),
            (state.busy||state.folderBusy)&&h('span',{class:'nf-sync',role:'status'},'正在同步'),
            props.compact?[
              button(glyph(searching?'close':'search'),toggleSearch,{ref:searchToggle,class:'nf-search-toggle',
                'aria-label':searching?'关闭搜索':'展开搜索','aria-expanded':String(searching)}),
              refreshButton(true),...addMenu(path)
            ]:[
              !cross.value&&state.folderReady&&tree(),
              h('a',{class:'nf-favorites','aria-label':'我的收藏',title:'我的收藏',
                'aria-current':route.value.favorite&&cross.value?'page':undefined,
                href:workspace.href('files',{...library,favorite:true,scope:'all'}),
                onClick:e=>{
                  if(e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
                  e.preventDefault();if(!previewCovered())change({...library,favorite:true,scope:'all'});
                }},[glyph('star')]),fileAreas()],
            ...directoryMenu(path,pending,filterCount)]),
          h('div',{class:['nf-searchline',props.compact&&'nf-mobile-search'],'aria-hidden':props.compact&&!searching?'true':undefined,
            inert:props.compact&&!searching||undefined},[
            h('form',{class:'nf-search',onSubmit:submit},[
              button(glyph('search'),null,{type:'submit',class:'nf-search-submit','aria-label':'搜索',title:'搜索'}),
              h('input',{ref:searchInput,type:'search',value:draft.value,maxlength:240,placeholder:category?'搜索此分类':scope.value==='all'?'搜索全库':'搜索当前目录','aria-label':'搜索文件名',
                onInput:e=>{draft.value=e.target.value;},onKeydown:e=>{
                  if(e.key!=='Escape')return;
                  // A search input's native Escape clears the entire draft, including text before the IME candidate.
                  e.preventDefault();if(e.isComposing)return;
                  if(props.compact)toggleSearch();else clearSearch();
                }}),
              draft.value&&!category&&button(scope.value==='all'?'全库':'本目录',()=>{scope.value=scope.value==='all'?'folder':'all';},{'aria-label':'搜索范围：'+(scope.value==='all'?'全库':'本目录')}),
              q&&button('清除',()=>clearSearch())]),
            !props.compact&&refreshButton(false)]),
          !props.compact&&h('div',{class:'nf-classic-actions'},[
            h('div',{class:'nf-local-buttons'},[
              ...organizer.header(path,!cross.value),
              select,
              !cross.value&&button([glyph('upload'),'上传至此'],()=>{if(io.mayUpload())workspace.uploadTo(workspace.route.path);},{disabled:!io.mayUpload(),'aria-label':'上传到当前目录',title:'上传到当前目录'})
            ]),
            h('div',{class:'nf-options'},[
              choice('排序方式',fileSorts,sort.value,applySort,'nf-file-sort'),
              button([glyph('filter'),filterCount?h('i',{key:filterCount,class:'nf-filter-count'},filterCount):null],
                ()=>{filterOpen.value=!filterOpen.value;},{class:'nf-filter-trigger',title:'筛选','aria-label':'筛选','aria-expanded':String(filterOpen.value),'aria-controls':'nf-file-filters'}),
              viewChoices(false)
            ])
          ]),
          h(Transition,{name:'collapse'},()=>filterOpen.value?h('div',{id:'nf-file-filters',class:'collapse'},[h('div',{class:'collapse__inner'},[
            h('div',{class:'nf-inline-filter',onKeydown:e=>{if(e.key==='Escape'){e.preventDefault();filterOpen.value=false;focusFilterTrigger();}}},[
              h('div',{class:'nf-filter-field'},[h('strong','文件类型'),
                choice('文件类型',{'':'全部类型',...fileCategories},category,setCategory,'nf-filter-choice')]),
              h('div',{class:'nf-filter-field'},[h('strong','存储节点'),
                choice('存储节点',{'':'全部存储',...fileStorages},route.value.storage||'',setStorage,'nf-filter-choice')]),
              h('div',{class:'nf-filter-field'},[h('strong','范围'),
                h('label',{class:'nf-favorite-switch'},[glyph('bookmark'),h('span','仅看收藏'),h('span',{class:'switch'},[
                h('input',{type:'checkbox',role:'switch','aria-label':'仅看收藏',checked:route.value.favorite,onChange:e=>setFavorite(e.currentTarget.checked)}),
                h('span',{class:'switch__track'}),h('span',{class:'switch__thumb'})
              ])])])
            ])
          ])]):null),
          h(Transition,{name:'collapse'},()=>filterCount?h('div',{class:'collapse'},[
            h('div',{class:'collapse__inner'},[h(TransitionGroup,{tag:'div',name:'pop',class:'nf-active-filters'},()=>[
              h('span',{key:'label'},'仅显示符合条件的文件'),
              category&&pill('category',fileCategories[category],()=>setCategory('')),
              route.value.storage&&pill('storage',fileStorages[route.value.storage],()=>setStorage('')),
              route.value.favorite&&pill('favorite','仅收藏',()=>setFavorite(false)),
              // For an all-library query, clearing every filter also restores folder scope.
              (filterCount>1||(!category&&route.value.scope==='all'))&&button('清除筛选',e=>{
                if(e.detail===0&&e.currentTarget===browser.document.activeElement)focusFilterTrigger();
                change({storage:'',favorite:false,category:'',scope:'folder'});
              },{key:'clear',class:'nf-clear'})
            ])])]):null),
        ]),
        dialogView(tools.render()),dialogView(organizer.render()),
        specialties.toolbar(selecting.value,menu,clearBatch),dialogView(specialties.render()),
        located.phase==='loading' && note('正在查找文件…'),
        located.phase==='more' && note('已查部分索引，暂未找到。',bookmark.more,'继续定位'),
        located.phase==='error' && note('暂时无法核对，文件未更改。',bookmark.more),
        located.phase==='missing' && note('索引中未找到文件，未上传或更改。'),
        !pending && !cross.value && state.folderError && note(state.folderError,io.retryFolders),
        !pending && folderMissing && note('目录不存在或已移动，不会上传到根目录。',() => openFolder(''),'回到根目录'),
        !pending && state.listError && note(state.listError,filesQuery(route.value) ? io.retryList : () => openFolder(''),filesQuery(route.value) ? '重试' : '回到根目录'),
        h('div',{key:'stage',class:'nf-stage',ref:motion.stage},[
        mode.value==='list'&&(all.length>0||showSkeleton)&&h('div',{class:'nf-list-heading','aria-hidden':'true'},['名称','上传时间','大小','存储节点',''].map(x=>h('span',x))),
        h('div',{key:'sheet',ref:motion.sheet,class:'nf-sheet','aria-busy':String(state.busy||state.folderBusy||recycling())},[
          h(Transition,{name:'nf-placeholder'},()=>showSkeleton?skeleton():null),
          h(Transition,{css:false,onLeave:motion.leaveFolder},()=>h('div',{key:'directory:'+path,class:'nf-content',inert:pending||undefined},[
            h(TransitionGroup,motion.group(),
              () => all.slice(0,cap.value).map(item => 'metadata' in item ? fileRow(item) : folderRow(item)))
          ]))
        ]),
        state.paging && note('正在加载更多…'),
        !pending && !recycling() && state.listReady && !state.listError && !all.length && !state.busy && !folderMissing &&
          (state.after ? note('本批无匹配项，还有记录待查。') : (!needsTree || (!state.folderBusy && !state.folderError)) && empty(route.value.favorite ? '没有匹配的收藏' : q || category || route.value.storage ? '没有匹配的文件' : '目录为空',q||category||route.value.storage||route.value.favorite)),
        !pending && more && h('div',{class:'nf-bottom'},[more]),
        ]),
      ]);
    };
  },
};
