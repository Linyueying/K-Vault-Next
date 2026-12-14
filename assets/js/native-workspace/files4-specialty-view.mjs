// @ts-check
import {fileDialog,dialogActions} from './file-dialog.mjs';
import {createFileSpecialties,MAX_SELECTION,mayMoveTelegram,planMixedSelection,specialtyState} from './files4-specialties.mjs';

/** @typedef {import('./files2-controller.mjs').FileEntry} File */
/** @typedef {import('./files2-controller.mjs').FilesWorkspace} Workspace */
/** @typedef {{kind:'file',row:File}|{kind:'folder',path:string}} Selection */
/** @typedef {{
 * mayFile:(r:File)=>boolean, mayFolder:(p:string)=>boolean, refresh:()=>unknown|Promise<unknown>,
 * readReady:()=>boolean, mayWrite?:()=>boolean, showFavoriteToggle?:boolean, openTrash?:(e:any)=>void,
 * fileSelected?:()=>File[], toggleFile?:(row:File)=>void, clearFiles?:()=>void,
 * moveSelected?:(items:Selection[],e:any)=>void, copySelected?:(files:File[])=>unknown,
 * downloadSelected?:(files:File[])=>unknown
 * }} Access */

/** Native Files-owned controls. These build VNodes only and do not create a second app or own navigation.
 * @param {Workspace} ws @param {Access} access */
export function useFileSpecialties(ws,access){
  const g=/** @type {any} */(globalThis);
  const {h,ref,shallowRef,shallowReactive,watch,onBeforeUnmount,nextTick}=g.Vue;
  const state=shallowReactive(specialtyState()), selected=shallowRef(new Map()), confirmation=shallowRef(null);
  const error=ref(''), dialog=ref(null), heading=ref(null), reviewedList=ref(false);
  const controller=createFileSpecialties(ws,access,state,g.KVaultTransferCenter);
  const sharedFiles=Boolean(access.fileSelected&&access.toggleFile&&access.clearFiles);
  let alive=true,revision=0,focusBack=null;
  const active=()=>alive&&ws.auth.status==='admin'&&!ws.auth.checking&&!ws.auth.covered&&ws.route.section==='files'&&ws.route.tool!=='trash';
  const canStart=()=>active()&&controller.available()&&(!access.mayWrite||access.mayWrite());
  const valid=item=>item.kind==='file'?access.mayFile(item.row):access.mayFolder(item.path);
  const btn=(label,fn,props={})=>h('button',{type:'button',onClick:fn,...props},label);
  function hide(){
    revision++;confirmation.value=null;
    if(dialog.value?.open)dialog.value.close();
    const target=focusBack;focusBack=null;
    nextTick(()=>{if(target?.isConnected&&active())target.focus({preventScroll:true});});
  }
  function clearSelection(){selected.value=new Map();if(sharedFiles)access.clearFiles();}
  function clear(){hide();clearSelection();error.value='';reviewedList.value=false;}
  watch(()=>[ws.auth.epoch,ws.auth.status],()=>{controller.forget();clear();},{flush:'sync'});
  watch(()=>[ws.route.section,ws.route.path,ws.route.q,ws.route.category,ws.route.scope,ws.route.storage,ws.route.tool,/** @type {any} */(ws.route).favorite],(next,last)=>{if(next.some((value,i)=>value!==last[i])){controller.interrupt();clear();}},{flush:'sync'});
  watch(()=>ws.auth.checking||ws.auth.covered,on=>{if(on){controller.interrupt();hide();}},{flush:'sync'});
  onBeforeUnmount(()=>{alive=false;controller.forget();clear();});
  const key=item=>item.kind==='file'?'file:'+item.row.name:'folder:'+item.path;
  /** @returns {Selection[]} */
  const members=()=>[
    ...selected.value.values(),
    ...(sharedFiles?access.fileSelected().map(row=>({kind:/** @type {'file'} */('file'),row})):[])
  ].filter(valid);
  const fileMembers=()=>members().flatMap(item=>item.kind==='file'?[item.row]:[]);
  const chosen=value=>value.kind==='file'&&sharedFiles?fileMembers().some(row=>row.name===value.row.name):selected.value.has(key(value));
  const entry=(item,kind)=>/** @type {Selection} */(kind==='folder'?{kind,path:item}:{kind,row:item});
  /** @param {File|string} item @param {'file'|'folder'} kind */
  function toggle(item,kind){
    const value=entry(item,kind);
    if(!active()||!valid(value))return;
    if(!chosen(value)&&members().length>=MAX_SELECTION){error.value='最多选择 100 个条目。';return;}
    if(value.kind==='file'&&sharedFiles)access.toggleFile(value.row);
    else {
      const id=key(value),set=new Map(selected.value);
      if(set.has(id))set.delete(id);else set.set(id,value);
      selected.value=set;
    }
    error.value='';
  }
  /** @param {File|string} item @param {'file'|'folder'} kind */
  function selection(item,kind){
    const value=entry(item,kind);
    if(!active()||!valid(value))return null;
    const name=value.kind==='folder'?value.path:String(value.row.metadata.fileName||value.row.name);
    return h('label',{class:'nf4-check'},[
      h('input',{type:'checkbox',checked:chosen(value),onChange:()=>toggle(item,kind),'aria-label':'批量选择：'+name}),
      h('span',{class:'nf-check-mark','aria-hidden':'true'},h('svg',{viewBox:'0 0 16 16',fill:'none'},
        h('path',{d:'m4 8 2.5 2.5L12 5.5',stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round'})))]);
  }
  function stage(kind,items,e){
    if(!canStart()||!items.length||!items.every(valid))return;
    let targets;
    try{targets=planMixedSelection(items);}catch(err){error.value=err.message;return;}
    focusBack=e?.currentTarget;confirmation.value={kind,items:items.slice(),targets};error.value='';
    nextTick(()=>{if(!active()||!confirmation.value||!dialog.value)return;dialog.value.showModal();heading.value?.focus({preventScroll:true});});
  }
  /** @param {File} row */
  function fileActions(row){
    if(!access.mayFile(row)||!active())return [];
    return [btn(row.metadata.liked?'取消收藏':'收藏',()=>{if(canStart())void controller.favorite(row);},{disabled:!canStart()}),
      ...(mayMoveTelegram(row)?[btn('移动到 R2',e=>stage('move', [{kind:'file',row}],e),{disabled:!canStart()})]:[])];
  }
  async function verifyRead(){
    const ticket=revision,epoch=ws.auth.epoch;reviewedList.value=false;
    try{await access.refresh();}catch{return;}
    if(active()&&epoch===ws.auth.epoch&&ticket===revision&&access.readReady())reviewedList.value=true;
  }
  const dockButton=(name,icon,text,click,props={})=>btn([
    h('i',{class:'fas fa-'+icon,'aria-hidden':'true'}),h('span',text)
  ],click,{'aria-label':name,title:name,...props});
  /** Render the current selection and its existing commands.
   * @param {(() => void) | null} [finish] Exit selection mode when active.
   * @returns {any} Vue toolbar node or null outside Files. */
  function toolbar(finish=null){
    if(!active())return null;
    const chosen=members(),ofFiles=fileMembers(),folders=chosen.length-ofFiles.length;
    const needsReview=['unknown','pending'].includes(state.status);
    const progress=state.kind==='move-r2'&&Number.isFinite(state.bytes)&&Number.isFinite(state.byteTotal)?` ${state.bytes} / ${state.byteTotal} 字节。`:'';
    const partial=state.kind==='trash-mixed'&&state.status!=='done'&&state.confirmed?` 已确认 ${state.confirmed} 项。`:'';
    return h('div',{class:'nf4-specialties'},[
      access.showFavoriteToggle!==false&&btn('收藏筛选',()=>ws.navigate('files',{favorite:!/** @type {any} */(ws.route).favorite}),{'aria-pressed':String(Boolean(/** @type {any} */(ws.route).favorite))}),
      h(g.Vue.Transition,{name:'bar',onBeforeLeave:el=>{el.inert=true;}},()=>chosen.length||finish?
        h('div',{class:'nf-actions nf-selection-bar',role:'group','aria-label':'收藏与批量操作'},[
          h('span',{role:'status'},['已选 ',h('b',{key:'f'+ofFiles.length},ofFiles.length+' '),'个文件、',h('b',{key:'d'+folders},folders+' '),'个文件夹']),
          h('div',{class:'nf-selection-commands'},[
            chosen.length>0&&dockButton('清空批量选择','check-double','清空',clearSelection),
            chosen.length>0&&access.moveSelected&&dockButton('批量移动','folder-tree','移动到',e=>{if(canStart())try{access.moveSelected?.(planMixedSelection(chosen),e);}catch(err){error.value=err.message;}},{disabled:!canStart()}),
            ofFiles.length>0&&access.copySelected&&dockButton('复制所选文件链接','link','复制链接',()=>{if(canStart())void access.copySelected?.(ofFiles);},{disabled:!canStart()}),
            ofFiles.length>0&&access.downloadSelected&&dockButton('下载所选文件','download','下载',()=>{if(canStart())void access.downloadSelected?.(ofFiles);},{disabled:!canStart()}),
            chosen.length>0&&dockButton('批量移入回收站','trash-can','回收',e=>stage('trash',chosen,e),{disabled:!canStart(),class:'is-danger'}),
            finish&&dockButton('退出选择','xmark','完成',finish)
          ])
        ]):null),
      error.value&&h('p',{class:'nf-note',role:'status'},error.value),
      state.message&&h('p',{class:'nf-note',role:'status'},state.message+progress+partial),
      (state.continuation||state.undo.length>0)&&access.openTrash&&btn('查看回收站',access.openTrash),
      needsReview&&btn('刷新文件列表核对',verifyRead),
      reviewedList.value&&needsReview&&btn('我已核对，不自动继续',()=>{if(controller.reviewed())reviewedList.value=false;}),
    ]);
  }
  function render(){
    const plan=confirmation.value;
    if(!plan||!active())return null;
    const move=plan.kind==='move',count=plan.targets.length;
    return fileDialog({dialog,heading,id:'nf4-heading',title:move?'确认移动到 R2':'确认批量回收',
      icon:move?'fas fa-cloud':'fas fa-trash-can',danger:!move,close:hide},[
      h('p',{class:'nf-note'},move?'先核对 R2 已配置，再开始迁移。原链接保持；Telegram 源副本回收状态以服务端回执为准。':'目录中所有内容一并回收；重复选中的子目录或文件不另行处理。遇到状态不明，不会重发或提交余下条目。'),
      h('ol',{class:'nf3-rows'},plan.targets.map(t=>h('li',{key:key(t)},t.kind==='folder'?'文件夹：'+t.path:'文件：'+(t.row.metadata.fileName||t.row.name)))),
      dialogActions(hide,btn(move?'核对 R2 并开始':`确认回收 ${count} 项`,()=>{
        if(!canStart()||confirmation.value!==plan||!plan.items.every(valid)){hide();return;}
        hide();reviewedList.value=false;
        if(move)void controller.moveR2(plan.targets[0].row);
        else {clearSelection();void controller.trashBatch(plan.items);}
      },{class:move?'btn btn--primary':'btn btn--danger-solid'}))]);
  }
  return {selection,toggle,clearSelection,fileActions,toolbar,render,selected:members,controller};
}
