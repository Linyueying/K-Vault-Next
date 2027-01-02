// @ts-check
import {fileDialog,dialogActions,folderPickerBody} from './file-dialog.mjs';
import { isFolderPath } from './files2-controller.mjs';
import { planOrganizerMove, runOrganizerMove } from './files4-move-set.mjs';
import { actionsState, createFileActions } from './files3-actions.mjs';

/** @typedef {import('./files2-controller.mjs').FileEntry} FileEntry */
/** @typedef {import('./files2-controller.mjs').FilesWorkspace} Workspace */
/** @typedef {import('./files3-actions.mjs').Command} Command */
/** @typedef {{kind:'create'|'rename-folder'|'move-folder',path:string}|{kind:'rename-file'|'move-file',row:FileEntry}} Operation */
/** @typedef {{mayFile:(r:FileEntry)=>boolean, has:(p:string)=>boolean,
 * children:(p:string)=>import('./files2-controller.mjs').FolderEntry[], crumbs:(p:string,enter:(p:string)=>void)=>any,
 * ready:()=>boolean, folderLoading?:()=>boolean, folderError?:()=>string,
 * load:()=>Promise<unknown>, refresh:()=>Promise<unknown>, listReady:()=>boolean}} Context */
const titles={'move-set':'批量移动',create:'新建文件夹','rename-folder':'重命名文件夹','move-folder':'移动文件夹','rename-file':'重命名文件','move-file':'移动文件'};
const adding='确认后将在这个目录下新建一个空文件夹。';
const moving='移动后，若目标目录已分享，能访问该分享的人也可能看到移入的内容。';
const parent=p=>p.slice(0,Math.max(0,p.lastIndexOf('/')));
const leaf=p=>p.slice(p.lastIndexOf('/')+1);
const join=(p,n)=>p?p+'/'+n:n;
const label=p=>p||'根目录';
const under=(p,a)=>p===a||p.startsWith(a+'/');
const path=v=>isFolderPath(v)&&v.length<=2048;
const key=v=>typeof v==='string'&&v!==''&&v!=='.'&&v!=='..'&&!/[\x00-\x1f\x7f]/u.test(v)&&new TextEncoder().encode(v).length<=512;
function insist(x, msg='目标已变化，请重新读取列表。'){if(!x)throw Error(msg);}
function name(v,n){insist(typeof v==='string'&&v.length>0&&v.length<=n&&v===v.trim()&&v!=='.'&&v!=='..'&&!/[\\/\x00-\x1f\x7f]/u.test(v),'请输入单个名称，不能包含斜杠、控制字符或首尾空格。');return v;}
const count=n=>Number.isSafeInteger(n)&&n>=0;
/** Capture only an actual list identity and its visible version; delivery receipts cannot supply a target.
 * @param {FileEntry} row */
export function indexedOrganizerTarget(row){
  const m=row?.metadata,t=Number(m?.TimeStamp);
  insist(key(row?.name)&&typeof m?.fileName==='string'&&m.fileName&&m.fileName.length<=2048&&path(m.folderPath)&&Number.isSafeInteger(t)&&t>0&&
    (!Object.hasOwn(row,'id')||key(row.id)),'索引未提供可核对的文件标识，请刷新。');
  return {key:row.name,name:m.fileName,folder:m.folderPath,time:t,...(row.id?{id:row.id}:{})};
}

/** Build one pinned confirmation; validate current source and selected destination again immediately before dispatch.
 * @param {Operation} op @param {string|null} input @param {(p:string)=>boolean} has @returns {Command} */
export function organizerCommand(op,input,has){
  const k=op.kind,move=k.startsWith('move-');
  if('row' in op){
    const t=indexedOrganizerTarget(op.row),value=input;
    if(move)insist(value!==null&&path(value)&&has(value)&&t.folder!==value,'请选择不同的现有目录（根目录也须明确选择）。');
    else {name(value,180);insist(value!==t.name,'文件名没有变化。');}
    return {kind:k,target:move?value:t.key,lock:'organize-file:'+t.key,subject:t.name,warning:(move?'从「'+label(t.folder)+'」移动到「'+label(value)+'」。'+moving:'将「'+t.name+'」改名为「'+value+'」，文件链接不变。'),
      url:move?'/api/manage/files/move-folder':'/api/manage/editName/'+encodeURIComponent(t.key),
      // Old handlers reject both shapes (no ids/files; no query-string newName). Never supply aliases or a display name as an ID.
      body:move?{exactFile:t,targetFolderPath:value}:{exactFile:t,displayName:value},
      success(b){insist(b?.success===true&&b.key===t.key&&(move?b.targetFolderPath===value&&b.requested===1&&b.moved===1&&Array.isArray(b.notFound)&&b.notFound.length===0:b.fileName===value));
        return {toast:move?'文件已移动':'文件已重命名'};}};
  }
  const source=op.path;insist(path(source)&&has(source)&&(k==='create'||source!==''));
  let target;
  if(move){insist(input!==null&&path(input)&&has(input)&&!under(input,source),'不能移动到自身或子目录，请明确选择已有目录。');target=join(input,leaf(source));}
  else target=join(k==='create'?source:parent(source),name(input,512));
  insist(path(target)&&target!==source&&!has(target),'名称未变化、目标过长或已有同名目录。');
  const create=k==='create';
  return {kind:k,target,lock:'organize-folder:'+source,subject:create?'父目录：'+label(source):source,warning:create?adding+' 新目录：'+target:
    '整棵目录「'+source+'」及其内容将变为「'+target+'」。'+(move?moving:'旧目录路径将不再可用。'),
    url:'/api/manage/folders',method:create?'POST':'PUT',
    // Older services do not read nested exactFolder paths, so they reject
    // rather than ignoring the absence requirement and merging directories.
    body:create?{path:target}:{requireAbsentTarget:true,exactFolder:{sourcePath:source,targetPath:target}},
    success(b){insist(b?.success===true&&(create?b.path===target:b.requireAbsentTarget===true&&b.sourcePath===source&&b.targetPath===target&&count(b.updatedFiles)&&count(b.updatedMarkers)&&b.updatedFiles+b.updatedMarkers>0));
      return {toast:create?'文件夹已创建':move?'文件夹已移动':'文件夹已重命名',...(!create?{source,target}:{})};}};
}

/** Native edit/confirm UI; independent of routes and legacy markup. No fetch or write occurs on mounting.
 * @param {Workspace} ws @param {Context} ctx */
export function useFileOrganizer(ws,ctx){
  const {Vue,KVault}=/** @type {any} */(globalThis);
  const {h,ref,shallowRef,shallowReactive,watch,nextTick,onBeforeUnmount}=Vue;
  const a=shallowReactive(actionsState()),op=shallowRef(null),panel=ref(false),field=ref(''),dest=ref(null),filter=ref(''),limit=ref(40);
  const error=ref(''),reviewed=ref(false),dialog=ref(null),input=ref(null),head=ref(null);
  const report=shallowRef(null),setBusy=ref(false),setNeedsReview=ref(false);
  let opener=null,stamp=0,dirty=false,setJob=null,owner=0;
  /** @type {{dismiss?:()=>void}|null} */ let singleProgress=null;
  function dismissSingleProgress(progress=singleProgress){
    if(!progress||singleProgress!==progress)return;
    singleProgress=null;progress.dismiss?.();
  }
  const admitted=()=>ws.route.section==='files'&&ws.route.tool!=='trash'&&ws.auth.status==='admin'&&!ws.auth.covered&&!ws.auth.checking;
  const validSelection=i=>i?.kind==='file'?ctx.mayFile(i.row):i?.kind==='folder'&&Boolean(i.path)&&ctx.ready()&&ctx.has(i.path);
  const writable=(cfg)=>admitted()&&(cfg.kind==='move-set'?cfg.items.every(validSelection):'row' in cfg?ctx.mayFile(cfg.row):ctx.ready()&&ctx.has(cfg.path));
  const setOps={valid:validSelection,has:ctx.has,command:(i,d)=>organizerCommand(i.kind==='file'?{kind:'move-file',row:i.row}:{kind:'move-folder',path:i.path},d,ctx.has)};
  const writes=createFileActions(ws,a,location.origin,async(cmd,res)=>{
    dismissSingleProgress();
    dirty=true;if(!admitted())return;
    if(res.source&&under(ws.route.path,res.source)){
      const p=res.target+ws.route.path.slice(res.source.length);
      ws.navigate('files',{path:p,category:'',q:'',scope:'folder'},{replace:true});
      if(admitted()&&res.toast)ws.feedback?.(res.toast);
    }
    if(admitted()){dirty=false;await ctx.refresh();}
  });
  function hideDialog(focus=true){
    stamp++;panel.value=false;op.value=null;field.value=filter.value=error.value='';dest.value=null;reviewed.value=false;
    const el=dialog.value;if(el?.open)el.close();const back=opener;opener=null;
    if(focus)nextTick(()=>{if(admitted()&&back?.isConnected&&!back.closest('[inert]'))back.focus({preventScroll:true});});
  }
  function close(focus=true){
    if(setJob)setJob.stop=true;hideDialog(focus);writes.hide();
  }
  const forgetSet=()=>{owner++;if(setJob)setJob.stop=true;setJob=null;report.value=null;setBusy.value=setNeedsReview.value=false;};
  watch(()=>[ws.auth.status,ws.auth.epoch],()=>{dismissSingleProgress();close(false);writes.invalidate();forgetSet();dirty=false;},{flush:'sync'});
  watch(()=>[ws.route.section,ws.route.path,ws.route.category,ws.route.q,ws.route.scope,ws.route.storage,ws.route.tool,ws.auth.checking,ws.auth.covered],()=>{
    if(setJob)setJob.stop=true;
    if(panel.value)close(false);if(dirty&&admitted()){dirty=false;void ctx.refresh();}
  },{flush:'sync'});
  onBeforeUnmount(()=>{dismissSingleProgress();close(false);writes.invalidate();forgetSet();});
  const btn=(s,fn,extra={})=>h('button',{type:'button',onClick:fn,...extra},s),msg=s=>h('p',{class:'nf-note',role:'status'},s);
  function open(cfg,e){
    if(!admitted()||(cfg&&!writable(cfg)))return false;
    if(cfg&&(setBusy.value||setNeedsReview.value||a.needsReview||a.busy))cfg=null;
    if(cfg)report.value=null;
    if(panel.value)return false;
    opener=e?.currentTarget;panel.value=true;op.value=cfg;filter.value=error.value='';dest.value=null;limit.value=40;reviewed.value=false;
    if(cfg?.kind==='move-folder')dest.value=parent(cfg.path);
    if(cfg?.kind==='move-file')dest.value=cfg.row.metadata.folderPath;
    if(cfg?.kind==='move-set')dest.value=ctx.has(ws.route.path)?ws.route.path:'';
    field.value=cfg?.kind==='rename-file'?cfg.row.metadata.fileName:cfg?.kind==='rename-folder'?leaf(cfg.path):'';
    if(cfg?.kind.startsWith('move-')&&!ctx.ready())void ctx.load();
    nextTick(()=>{const el=dialog.value;if(!panel.value||!el||!admitted())return;
      if(!el.open){if(el.showModal)el.showModal();else el.setAttribute('open','');}
      const f=input.value||head.value;f?.focus({preventScroll:true});if(input.value&&cfg?.kind.startsWith('rename-'))input.value.select();
    });return true;
  }
  /** @param {import('./files4-move-set.mjs').Selected[]} items @param {Event} event */
  function moveSelected(items,event){
    if(!Array.isArray(items)||!items.length||items.length>100||!items.every(validSelection))throw Error('所选项不再符合条件，请重新选择。');
    // A shallow copy freezes the selection membership. The index rows are rechecked again at review and dispatch.
    return open({kind:'move-set',items:items.slice()},event);
  }
  async function confirmSet(plan){
    if(!plan||setBusy.value||setNeedsReview.value||!admitted()||!plan.items.every(i=>i.check())){
      if(admitted())ws.feedback?.('所选项目已变化，未提交','error');
      return;
    }
    setBusy.value=true;const job=setJob={stop:false},generation=owner;
    const current=()=>owner===generation&&setJob===job;
    let progress=null,progressTried=false;
    const note=text=>{
      if(progress){progress.update(text);return;}
      if(progressTried)return;
      progressTried=true;
      ws.feedback?.(text,'info',{duration:300000,onProgressReady:c=>{progress=c;}});
    };
    const endProgress=()=>{progress?.dismiss();progress=null;};
    try{
      note('正在移动所选项目…');
      const states=await runOrganizerMove(plan,{active:()=>current()&&!job.stop&&admitted(),fetch:(url,init)=>ws.verifiedFetch(url,init),
        observe:marks=>{
          if(!current())return;
          report.value={dest:plan.dest,names:plan.items.map(i=>i.label),states:marks,covered:plan.covered};
          const moved=marks.filter(x=>x==='已确认').length;
          if(moved)note('正在移动… 已确认 '+moved+' 项');
        }});
      endProgress();
      if(!current())return;
      const allDone=!job.stop&&states.every(x=>x==='已确认'||x==='已在目标，不移动');
      if(allDone)report.value=null;
      if(admitted()&&allDone){
        const moved=states.filter(x=>x==='已确认').length;
        if(moved)ws.feedback?.('已移动 '+moved+' 项');
        else ws.feedback?.('所选项目已在目标目录，未移动','info');
      }else if(admitted()){
        const moved=states.filter(x=>x==='已确认').length;
        if(job.stop)ws.feedback?.('已停止移动，已确认 '+moved+' 项','warn');
        else ws.feedback?.('移动未全部完成：已确认 '+moved+' 项，请核对','error');
      }
      setNeedsReview.value=states.some(x=>x==='回执不明'||x.startsWith('服务器拒绝')||x.startsWith('未能确认目标'));
      // Only refresh once the run has stopped, never between accepted members. This avoids invalidating the user's source row pointers mid-batch.
      if(states.some(x=>x!=='未提交'&&x!=='已在目标，不移动')){
        dirty=true;
        if(admitted()){dirty=false;await ctx.refresh();}
      }
    }finally{endProgress();if(current()){setBusy.value=false;setJob=null;}}
  }
  function drawSetResult(r){
    const marks=r.states;
    return h('div',{class:'nf3-confirm'},[h('strong','目标：'+label(r.dest)),
      (setBusy.value||marks.some(x=>x!=='已确认'&&x!=='已在目标，不移动'))&&msg('已确认 '+marks.filter(x=>x==='已确认').length+' 项，未提交 '+marks.filter(x=>x==='未提交').length+' 项。'+(setBusy.value?'正在逐项提交。':'本次已停止，不会自动重发。')),
      h('ul',{class:'nf3-rows'},r.names.map((n,i)=>h('li',{key:i},n+' · '+marks[i]))),
      setBusy.value&&btn('停止后续项目',()=>{if(setJob)setJob.stop=true;})]);
  }
  function confirmWrite(){
    if(!a.confirmation)return;
    const title=titles[a.confirmation.kind];
    hideDialog();
    const done=writes.confirm();
    // The modal is already gone. Keep the pending operation visible until
    // its feedback arrives, without delaying or changing the write itself.
    if(!a.busy)return;
    /** @type {{dismiss?:()=>void}} */ const progress={};
    singleProgress=progress;
    ws.feedback?.('正在'+title+'…','info',{duration:300000,onProgressReady:c=>{progress.dismiss=c.dismiss;}});
    void done.finally(()=>dismissSingleProgress(progress));
  }
  function stage(){
    const cfg=op.value;if(!cfg)return;if(!writable(cfg)){error.value='目标已变化，未提交。请重新读取并选择。';return;}error.value='';
    try{
      const value=cfg.kind.startsWith('move-')?dest.value:field.value;
      // Moves dismiss the dialog and execute immediately once the destination is
      // chosen; the result surfaces only in the top capsule. Rename/create keep
      // their confirmation step and dismiss upon confirmation.
      if(cfg.kind==='move-set'){const plan=planOrganizerMove(cfg.items,value,setOps);hideDialog();void confirmSet(plan);return;}
      const command=organizerCommand(cfg,value,ctx.has);
      const valid=()=>{
        if(!writable(cfg))return false;
        try{const fresh=organizerCommand(cfg,value,ctx.has);
          // Passwords are never involved. Compare the immutable source and destination, not just display labels.
          return fresh.url===command.url&&JSON.stringify(fresh.body)===JSON.stringify(command.body);
        }catch{return false;}
      };
      if(!writes.stage(command,valid)){error.value='无法提交，请先核对上次操作。';return;}
      if(cfg.kind.startsWith('move-'))confirmWrite();
      else {
        // The editor and its focused control are replaced by the review. Focus the
        // existing heading, not the write button, so keyboard focus stays in the dialog.
        const confirmation=a.confirmation,n=stamp;
        void nextTick(()=>{if(n===stamp&&panel.value&&op.value===cfg&&a.confirmation===confirmation&&admitted())head.value?.focus({preventScroll:true});});
      }
    }catch(e){error.value=e.message||'请核对输入。';}
  }
  const file=(row,e,kind)=>open({kind,row},e);
  const folder=(p,e,kind)=>open({kind,path:p},e);
  function fileButtons(row){
    if(!ctx.mayFile(row))return [];
    try{indexedOrganizerTarget(row);}catch{return [];}
    return [btn('重命名',e=>file(row,e,'rename-file')),btn('移动到…',e=>file(row,e,'move-file'))];
  }
  function folderButtons(p){
    if(!p||!ctx.ready()||!ctx.has(p))return [];
    return [btn('重命名文件夹',e=>folder(p,e,'rename-folder')),btn('移动文件夹',e=>folder(p,e,'move-folder'))];
  }
  /** @param {string} p @param {boolean} canCreate @param {boolean} [inMenu]
   * @returns {any[]} Creation and pending review controls for the current folder. */
  function header(p,canCreate,inMenu=false){
    return [canCreate&&ctx.ready()&&ctx.has(p)&&btn(inMenu?titles.create:[
      h('svg',{class:'nf-glyph',viewBox:'0 0 24 24','aria-hidden':'true',fill:'none',stroke:'currentColor','stroke-width':1.75,'stroke-linecap':'round'},
        [h('path',{d:'M12 10v6M9 13h6M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'})]),
      h('span',['新建',h('span',{class:'nf-folder-label'},'文件夹')])
    ],e=>folder(p,e,'create'),{class:inMenu?undefined:'nf-new-folder','aria-label':titles.create,title:titles.create}),(a.needsReview||setNeedsReview.value||(!setBusy.value&&report.value))&&btn('核对上次整理',e=>open(null,e))];
  }
  const cancel=()=>close();
  function folderPicker(cfg){
    if(!ctx.ready())return folderPickerBody({ready:false,loading:ctx.folderLoading?.(),error:ctx.folderError?.(),
      here:'',term:'',limit:limit.value,matches:[],confirmLabel:'移动到此处',
      onEnter:()=>{},onFilter:()=>{},onMore:()=>{},onReload:()=>ctx.load(),onCancel:cancel,onConfirm:stage});
    const here=dest.value,term=filter.value.trim().toLowerCase();
    const batch=cfg.kind==='move-set',folder=cfg.kind==='move-folder';
    const excluded=new Set(batch?cfg.items.filter(i=>i.kind==='folder').map(i=>i.path):folder?[cfg.path]:[]);
    // Only direct children are reachable, so skipping a folder also skips its subtree.
    const matches=ctx.children(here).filter(node=>!excluded.has(node.path)&&node.name.toLowerCase().includes(term));
    const enter=p=>{
      dest.value=p;filter.value=error.value='';limit.value=40;
      nextTick(()=>dialog.value?.querySelector('[aria-current="location"]')?.focus({preventScroll:true}));
    };
    const same=batch?cfg.items.every(i=>(i.kind==='folder'?parent(i.path):i.row.metadata.folderPath)===here):
      (folder?parent(cfg.path):cfg.row.metadata.folderPath)===here;
    const target=folder?join(here,leaf(cfg.path)):here;
    const hint=same?'请选择其他位置':!ctx.has(here)?'目录已失效':!path(target)?'目标路径过长':
      folder&&ctx.has(target)?'此处已有同名文件夹':'';
    /** @param {MouseEvent} [event] */
    const revealFolders=event=>{
      const start=limit.value,origin=event?.currentTarget,el=dialog.value,n=stamp,search=filter.value;
      const keyboard=event?.detail===0&&origin instanceof HTMLButtonElement&&document.activeElement===origin;
      const list=keyboard?origin.closest('.nf-folder-list'):null;
      limit.value+=40;
      if(!list)return;
      // New directories precede More, which may disappear on the last page.
      // Resume keyboard traversal without stealing pointer or newer focus.
      void nextTick(()=>{
        if(!panel.value||!admitted()||stamp!==n||op.value!==cfg||dialog.value!==el||!el?.open||
            !list.isConnected||dest.value!==here||filter.value!==search||limit.value!==start+40||
            (document.activeElement!==origin&&document.activeElement!==document.body))return;
        const first=list.querySelectorAll('.kv-command-item')[start];
        if(first instanceof HTMLButtonElement)first.focus();
      });
    };
    return folderPickerBody({
      ready:true,here,term:filter.value,limit:limit.value,matches,hint,crumbs:ctx.crumbs(here,enter),
      confirmLabel:'移动到此处',confirmDisabled:Boolean(hint),
      onEnter:enter,onFilter:v=>{filter.value=v;limit.value=40;},onMore:revealFolders,
      onReload:()=>ctx.load(),onCancel:cancel,onConfirm:stage
    });
  }
  function editor(cfg,move){
    const file=cfg.kind==='rename-file',create=cfg.kind==='create';
    const original=file?cfg.row.metadata.fileName:create?'':leaf(cfg.path||'');
    return h(move?'div':'form',{class:'nf-folder-editor',onSubmit:e=>{e.preventDefault();stage();}},[
      error.value&&h('p',{role:'alert'},error.value),
      move?folderPicker(cfg):[
        h('label',{class:'cfg-row nf-folder-name'},[
          h('span',create?'新文件夹名称':'新名称'),
          h('input',{class:'cfg-input',ref:input,value:field.value,required:true,maxlength:file?180:512,autocomplete:'off',
            placeholder:file?'输入文件名':'输入文件夹名称',onInput:e=>{field.value=e.target.value;error.value='';}})
        ]),
        dialogActions(cancel,h('button',{type:'submit',class:'btn btn--primary',disabled:!field.value.trim()||field.value===original},'下一步'))
      ]
    ]);
  }
  function returnToEditor(){
    const cfg=op.value,n=stamp;
    writes.discard();
    // The input is remounted; keep the edited draft and continue typing there.
    void nextTick(()=>{if(n===stamp&&panel.value&&op.value===cfg&&!a.confirmation&&admitted())input.value?.focus({preventScroll:true});});
  }
  function render(){
    if(!panel.value||!admitted())return null;
    const cfg=op.value,k=cfg?.kind,move=k?.startsWith('move-'),confirm=a.confirmation;
    const editing=cfg&&!confirm&&!report.value&&!a.busy&&!a.feedback&&!a.needsReview&&!setNeedsReview.value;
    const meta=cfg?.row?.metadata;
    const source=meta?join(meta.folderPath,meta.fileName):k==='move-set'?'已选择 '+cfg.items.length+' 项':
      k==='create'?'父目录：'+label(cfg.path):cfg?.path;
    const icon=meta?KVault?.fileIconClass?.(meta.fileName,meta.mimeType,false)||'kv-file-icon kv-file-icon--file':
      k==='move-set'?'fas fa-layer-group':undefined;
    return fileDialog({dialog,heading:head,id:'nf4-organize-title',title:k?titles[k]:'核对文件整理',icon,
      subject:editing?source:confirm?.kind==='move-file'?confirm.subject:undefined,
      close:cancel,showClose:!editing,browsing:editing&&move},[
      !editing&&error.value&&msg(error.value),a.feedback&&msg(a.feedback),a.busy?msg('正在等待服务器确认，不会重复提交。'):null,
      report.value&&drawSetResult(report.value),
      (a.needsReview||setNeedsReview.value)?h('div',{class:'nf3-confirm'},[msg('上次操作未完整确认。先重新读取并核对实际目录与文件，再决定是否重新操作。'),
        btn('重新读取文件和目录',async()=>{const n=stamp;await ctx.refresh();if(admitted()&&!ctx.ready())await ctx.load();if(n===stamp)reviewed.value=ctx.ready()&&ctx.listReady();}),
        reviewed.value&&btn('我已核对，不自动重试',()=>{setNeedsReview.value=false;report.value=null;close();writes.reviewed();})]):
      report.value?null:confirm?h('div',{class:'nf3-confirm'},[
        msg(confirm.warning),
        dialogActions(returnToEditor,btn(k==='create'?'确认新建':'确认重命名',confirmWrite,{class:'btn btn--primary'}),'返回修改')
      ]):editing?editor(cfg,move):null
    ]);
  }
  return {render,fileButtons,folderButtons,header,moveSelected};
}
