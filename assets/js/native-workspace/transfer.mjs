// @ts-check
import {fileDialog,folderPickerBody} from './file-dialog.mjs';
import {isFolderPath} from './files2-controller.mjs';
import {watchPanel,watchTabs} from './panel-motion.mjs';
import {TransferHistory} from './transfer-history.mjs';
import {createWorkspaceTransfers} from './transfer-state.mjs';
export {createWorkspaceTransfers} from './transfer-state.mjs';

/**
 * Install only at the root of the Phase 3 application; Phase 2/legacy documents do not
 * opt in. Home, Files and the top bar call the same stable functions on workspace.
 * @param {any} workspace @param {any} [hooks] @returns {ReturnType<typeof createWorkspaceTransfers>}
 */
export function installWorkspaceTransfers(workspace, hooks) {
  if (workspace.transfers?.syncSession) return workspace.transfers;
  const transfers=createWorkspaceTransfers(workspace,hooks);
  workspace.transfers=transfers;
  workspace.uploadTo=path=>transfers.choose(path);
  workspace.openTransfers=(tab,path)=>transfers.open(tab,path);
  transfers.syncSession();
  return transfers;
}

/**
 * Capture entries in the drop event, then read their children serially. Keep
 * relative folders separate from File objects (not writable on all browsers).
 * @param {DataTransfer} data @param {()=>boolean} valid
 * @returns {Promise<{files:File[], folders:Map<File,string>, empty:string[], directories:boolean, truncated:boolean}>}
 */
export async function droppedFiles(data,valid) {
  const items=Array.from(data.items||[]).filter(i=>i.kind==='file').map(item=>{
    const entry=item.webkitGetAsEntry?.();
    return {entry,file:entry?null:item.getAsFile?.()};
  });
  const directories=items.some(i=>i.entry?.isDirectory);
  /** @type {File[]} */ const files=[];
  /** @type {Map<File,string>} */ const folders=new Map();
  /** @type {string[]} */ const empty=[];
  if(!directories)return {files:Array.from(data.files||[]),folders,empty,directories,truncated:false};
  let truncated=false,visited=0;
  const stop=()=>files.length>=5000||visited>=10000;
  /** @param {FileSystemEntry} entry @param {string} parent @param {number} depth */
  async function walk(entry,parent,depth) {
    if(!valid())return;
    if(stop()||depth>20){truncated=true;return;}
    visited++;
    if(entry.isFile) {
      /** @type {File} */ const file=await new Promise((resolve,reject)=>(/** @type {FileSystemFileEntry} */(entry)).file(resolve,reject));
      if(valid()&&!/^(?:\.DS_Store|\.localized|thumbs\.db|desktop\.ini)$/i.test(file.name)){
        files.push(file);if(parent)folders.set(file,parent);
      }
    } else if(entry.isDirectory) {
      if(!entry.name||entry.name.includes('/'))throw Error('Invalid folder entry');
      const path=parent?parent+'/'+entry.name:entry.name;
      const reader=(/** @type {FileSystemDirectoryEntry} */(entry)).createReader();
      let content=false;
      while(valid()&&!stop()){
        /** @type {FileSystemEntry[]} */ const batch=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
        if(!batch.length){if(!content&&valid()&&!truncated)empty.push(path);return;}
        for(const child of batch) {
          const before=files.length+empty.length;
          await walk(child,path,depth+1);
          content ||= files.length+empty.length>before;
          if(stop()){truncated=true;return;}
        }
      }
    }
  }
  for(const {entry,file} of items){
    if(!valid())break;
    if(stop()){truncated=true;break;}
    if(entry)await walk(entry,'',0);else if(file)files.push(file);
  }
  return {files,folders,empty,directories,truncated};
}

const phases={queued:'等待中',running:'进行中',paused:'已暂停',cancelling:'正在取消',cancelled:'已取消',failed:'失败',unknown:'结果待核对',done:'已完成','handed-off':'已交给浏览器'};
function bytes(size) {
  if (size===null || size===undefined) return '';
  if (size<1024) return size+' B';
  const unit=size<1048576?1024:size<1073741824?1048576:1073741824;
  return (size/unit).toFixed(1)+' '+({1024:'KiB',1048576:'MiB',1073741824:'GiB'}[unit]);
}

function downloadBytes(size) {
  return size>=1024**3 ? (size/1024**3).toFixed(3)+' GiB' : bytes(size);
}

function remainingTime(seconds) {
  if(!(seconds>0))return '';
  return '剩余约 '+(seconds<60?seconds+' 秒':Math.round(seconds/60)+' 分钟');
}

// A URL task can initially contain a decoded path segment or a reflected signed
// URL. Keep inferred names in this view, out of both history and the registry.
function urlName(task) {
  const probe=task.probeMeta?.fileName;
  const names=task.fileName===task.fallbackName ? [probe,task.fallbackName] : [task.fileName,probe,task.fallbackName];
  return [task.customFileName,...names]
    .find(name=>typeof name==='string' && name.trim() && name!=='remote_file' && name.length<=1024 &&
      !/[\\/:?#&=\u0000-\u001f\u007f]/.test(name));
}

/** Present one live queue row without changing the task used by its controls.
 * @param {any} row
 * @returns {{name:string,storage:string,status:string,percent:number|null,amount:string,detail:string,rate:string,eta:string}}
 */
export function taskCard(row) {
  const task=row.driver, running=row.status==='running', done=row.status==='done';
  const connecting=task?.phase==='connecting';
  const total=task && !done ? task.totalBytes ?? (connecting ? task.probeMeta?.size : null) : row.total;
  const received=task?.receivedBytes ?? row.bytes;
  const percent=done ? 100 : total>0 && Number.isFinite(received)
    ? Math.min(99,Math.max(0,Math.floor(100*received/total))) : null;
  const card={name:row.name,storage:row.storage,status:done?'上传完成':phases[row.status],percent,
    amount:bytes(total),detail:row.detail,rate:'',eta:''};
  if(row.kind==='file' && (running || row.status==='paused') && total>0) {
    // Keep large-file progress readable in the same unit without rounding the
    // sent amount and total to different precisions. Retain early KiB feedback.
    const mib=1024**2;
    card.amount=Number.isFinite(total)&&Number.isFinite(received)&&total>=1024*mib&&received>=mib
      ? '已发送约 '+Math.floor(received/mib)+' / '+Math.floor(total/mib)+' MiB'
      : '已发送 '+bytes(received)+' / '+bytes(total);
    if(running && row.speedBps>0 && received<total) {
      card.rate=bytes(Math.round(row.speedBps))+'/s';
      card.eta=remainingTime(Math.ceil((total-received)/row.speedBps));
    }
  }
  if(!task || done)return card;
  card.name=urlName(task) || row.name;
  card.storage=(connecting && task.probeMeta?.storage) || task.storage || row.storage;
  if(!running && row.status!=='paused')return card;

  // Range progress counts confirmed parts. A streamed transfer can read ahead
  // of the storage provider, so label its two counters separately.
  const range=task.rangeChunked, uploaded=task.uploadedBytes;
  if(received>0 || total>0 && !connecting) {
    card.amount=(range?'已上传 ':'已读取 ')+bytes(received)+(total>0?' / '+bytes(total):'');
  }
  if(!running){card.detail=task.message || row.detail;return card;}
  const parts=task.chunkIndex>0 || range && task.totalChunks>0
    ? '分片 '+task.chunkIndex+(task.totalChunks>0?'/'+task.totalChunks:'') : '';
  const progress=[!range && uploaded>0 && '已上传 '+bytes(uploaded),parts].filter(Boolean).join(' · ');
  const phase=connecting && received>0 && !range ? 'transferring' : task.phase;
  switch(phase) {
    case 'connecting':
      card.status=range?'准备上传':'连接中';
      card.detail=range?'正在核对分片进度':'正在连接源站';
      break;
    case 'transferring':
      card.status=range || task.telegramChunked || uploaded>0?'上传中':'读取中';
      card.detail=progress || (task.telegramChunked?'边读取边上传':'正在读取源文件');
      if(task.speedBps>0 && !task.message && (!total || received<total)) {
        card.rate=(range?'':'读取 ')+bytes(Math.round(task.speedBps))+'/s';
        if(total>0)card.eta=remainingTime(task.etaSeconds);
      }
      break;
    case 'resuming':
      card.status=task.cooldownSeconds>0?'等待重试':'续传中';
      card.detail=task.cooldownSeconds>0?task.cooldownSeconds+' 秒后重试':
        '正在断点续传'+(task.resumeMax>0?'（'+task.resumeAttempt+'/'+task.resumeMax+'）':'');
      break;
    case 'saving':
      card.status='写入中';
      card.detail=progress || '正在写入存储节点';
      break;
    case 'finalizing':
      card.status='确认中';
      card.detail=range?'正在合并分片并确认回执':'正在确认存储回执';
      break;
  }
  if(task.message)card.detail=task.message;
  return card;
}

/** Parse authenticated folder tree entries from /api/manage/folders.
 * @param {any} body @returns {Array<{path:string,name:string,parent:string}>} */
function parseFolderEntries(body){
  if(!Array.isArray(body?.folders)||body.success===false)throw Error();
  /** @type {Map<string,{path:string,name:string,parent:string}>} */
  const unique=new Map();
  for(const item of body.folders){
    if(!isFolderPath(item?.path)||!item.path)throw Error();
    const cut=item.path.lastIndexOf('/');
    unique.set(item.path,{path:item.path,name:item.path.slice(cut+1),parent:cut<0?'':item.path.slice(0,cut)});
  }
  return [...unique.values()];
}

const TransferFolderDialog={
  name:'TransferFolderDialog',
  props:{renderDialog:{type:Function,required:true}},
  setup(props){return ()=>props.renderDialog();},
};

/** One native view definition. The five-section host only instantiates its inline
 * version; older staged shells can retain the dialog while migrating. No nested
 * Vue app, duplicated picker, second queue or template fetch.
 * @param {boolean} inline */
function transferSurface(inline){
  // Keep the picker and drop listeners mounted globally. Vue only compiles
  // the queue, history and URL forms when this surface actually opens.
  const TransferContent={
    name:'TransferContent',components:{TransferHistory,TransferFolderDialog},props:{bindings:{type:Object,required:true}},
    setup:props=>props.bindings,
    template:transferContent(inline),
  };
  return {
  name:inline?'NativeTransferView':'NativeTransferPanel',components:{TransferHistory,TransferContent},props:{workspace:{type:Object,required:true}},
  setup(props) {
    const {h,ref,shallowRef,computed,watch,onMounted,onBeforeUnmount,nextTick}=/** @type {any} */(window).Vue;
    const ws=props.workspace, tx=ws.transfers, s=tx.state;
    const feedback=ws.feedback??(message=>message);
    if(inline)tx.bindSection(true);
    const tabTrack=ref(null);
    if(inline){
      const selection=()=>ws.route.section==='transfers'&&s.open&&!ws.auth.covered?s.tab:null;
      watchPanel(watch,selection,'.ntx-inline #ntx-content');
      watchTabs(watch,tabTrack,selection);
    }
    const pageSize=60;
    const dialog=ref(null), picker=ref(null), tabFirst=ref(null), limit=ref(pageSize), observedLimit=ref(pageSize);
    const batch=ref(null),dragging=ref(false);
    const queueTitle=ref(null),clearButton=ref(null),keepButton=ref(null),clearNotice=ref('');
    const downloadDisclosure=ref(null);
    // Auto-expand for active observed transfers, but preserve the user's disclosure state at completion.
    watch([downloadDisclosure,()=>!s.tasks.length&&s.observed.some(r=>['running','queued','paused','unknown','failed'].includes(r.status))],([el,open])=>{
      if(el&&open)el.open=true;
    },{flush:'post'});
    // Reveal the existing group only for the explicit download notice action.
    function revealDownloadQueue(){
      const epoch=ws.auth.epoch;
      void nextTick(()=>{
        if(ws.revealDownloadQueue===revealDownloadQueue&&ws.auth.epoch===epoch&&!ws.auth.checking&&!ws.auth.covered&&
          ws.route.section==='transfers'&&s.open&&s.tab==='queue'&&downloadDisclosure.value?.isConnected)
          downloadDisclosure.value.open=true;
      });
    }
    if(inline)ws.revealDownloadQueue=revealDownloadQueue;
    // Byte progress can rerender cards without changing the pending total.
    const pendingCount=computed(()=>tx.count);
    const clearable=computed(()=>tx.clearableIds());
    const clearing=computed(()=>batch.value?.verb==='clear'?batch.value:null);
    const node=computed(()=>s.nodes.find(n=>n.id===s.selected));
    // A large file pick queues its oldest items first. Keep those live rows in
    // the first page without reordering on progress or changing scheduler order.
    /** @param {number} visibleLimit @param {boolean} [keepPausedDownloads] */
    function pageRows(rows,visibleLimit,keepPausedDownloads=false){
      if(rows.length<=pageSize)return rows;
      const live=[],paused=[],rest=[];
      for(const r of rows){
        if(r.status==='running'||r.status==='cancelling')live.push(r);
        // A pending download in this tab should remain recoverable without
        // paging through completed history. Keep running tasks ahead of it.
        else if(keepPausedDownloads&&r.local===true&&r.kind==='download'&&r.status==='paused')paused.push(r);
        else rest.push(r);
      }
      return live.concat(paused,rest).slice(0,visibleLimit);
    }
    const items=computed(()=>pageRows(s.tasks.slice().reverse(),limit.value));
    const taskList=ref(null);
    watch(items,(next,previous)=>{
      if(!taskList.value||ws.auth.checking||ws.auth.covered||ws.route.section!=='transfers'||
          next.length===previous.length&&next.every((r,i)=>r.id===previous[i].id))return;
      /** @type {any} */(window).KVault?.animateListUpdate?.(taskList.value,nextTick,true);
    });
    // Keep a computed presentation for each visible row, so byte progress does not reformat unrelated cards.
    const cardModels=computed(()=>items.value.map(r=>computed(()=>{
      const card=taskCard(r);
      if(r.kind==='url')card.storage=s.nodes.find(n=>n.id===card.storage)?.label || r.storage;
      const badge=r.status==='running' && card.percent!==null ? card.percent+'%' : card.status;
      const meta=[card.storage,r.path || '根目录',card.amount].filter(Boolean).join(' · ');
      const foot=r.status==='done' && card.detail==='上传完成'
        ? '已保存到'+(r.path || '根目录')
        : [card.detail,card.rate,card.eta].filter(Boolean).join(' · ');
      const nameId=r.kind==='file' ? 'ntx-queue-name-'+r.id : undefined;
      return {r,card,badge,meta,foot,nameId,iconFamily:family(r,card.name),iconClass:icon(r,card.name)};
    })));
    const cards=computed(()=>cardModels.value.map(model=>model.value));
    const observed=computed(()=>pageRows(s.observed,observedLimit.value,true).map(r=>{
      const active=r.kind==='download' && (r.status==='running' || r.status==='paused');
      const amount=active && r.bytes!=null ? '已下载 '+downloadBytes(r.bytes)+(r.total>0?' / '+downloadBytes(r.total):'') : '';
      // At 2 GiB a single whole percentage can hide over 20 MiB. Use the
      // reported bytes and reserve 100% for a confirmed save.
      const progress=active && r.progress!=null && r.bytes!=null && r.total>0
        ? Math.min(99.99,Math.floor(10000*r.bytes/r.total)/100) : r.progress;
      const rate=active && r.speedBps>0 ? bytes(r.speedBps)+'/s' : '';
      const nameId=r.kind==='download'&&r.local ? (inline?'ntx-observed-name-':'ntx-dialog-observed-name-')+r.id : undefined;
      return {r,amount,progress,rate,eta:rate && remainingTime(r.etaSeconds),nameId};
    }));
    const urlActions=computed(()=>s.tasks.some(r=>r.kind==='url'&&
      (['queued','running','paused'].includes(r.status)||r.status==='failed'&&r.retryable)));
    const family=(r,name=r.name)=>/** @type {any} */(window).KVault?.fileIconFamily?.(name,'',r.isFolder===true)||'file';
    const icon=(r,name=r.name)=>/** @type {any} */(window).KVault?.fileIconClass?.(name,'',r.isFolder===true)||'kv-file-icon kv-file-icon--file';
    const tone=k=>({running:'info',queued:'info',paused:'warn',cancelling:'warn',unknown:'warn',failed:'error',done:'success'}[k]||'');
    function drag(e){dragging.value=!ws.auth.checking && s.path!==null && Array.from(e.dataTransfer?.types||[]).includes('Files');}
    function dropClick(e){if(!e.target?.closest?.('button') && s.path!==null)tx.choose(s.path);}
    function invalid(e){
      const field=e.target, form=e.currentTarget, d=field.closest('details');
      if(!d||d.open)return;
      d.open=true;
      // An opening disclosure may still be inert during native validation.
      // Only retry focus for the first invalid control, never resubmit.
      const previous=document.activeElement;
      function reveal(retry){
        if(!field.isConnected||!d.open||!s.open||s.tab!=='url'||ws.auth.covered||ws.auth.checking||
          form.querySelector('textarea:invalid,input:invalid,select:invalid')!==field||
          (document.activeElement!==previous&&document.activeElement!==document.body))return;
        field.focus();
        if(retry&&document.activeElement!==field)requestAnimationFrame(()=>reveal(false));
      }
      requestAnimationFrame(()=>reveal(true));
    }
    function leave(e){if(!e.currentTarget.contains(e.relatedTarget))dragging.value=false;}
    const cooldownNow=ref(Date.now());let clock=null,previous=null,pickMode='file';
    const isAdmin=computed(()=>ws.auth.status==='admin');
    function onDrop(e) {
      dragging.value=false;
      if(!Array.from(e.dataTransfer?.types || []).includes('Files') || e.defaultPrevented)return;
      e.preventDefault();
      if(ws.auth.checking || ws.auth.covered || !['admin','guest','open'].includes(ws.auth.status))return;
      if(!['home','files'].includes(ws.route.section)&&!(s.open&&s.tab==='queue'))return;
      if(s.entry&&!(s.entry.kind==='folder'&&s.entry.ready))return;
      const path=tx.destination(), epoch=ws.auth.epoch, valid=()=>ws.auth.epoch===epoch && !ws.auth.checking && !ws.auth.covered;
      void droppedFiles(e.dataTransfer,valid).then(async result=>{
        if(!valid())return;
        const ok=await tx.drop(result.files,path,result.directories?result:null);
        if(valid()&&ok&&result.truncated)s.message='文件夹较大，本次只处理了上限以内的内容。';
      }).catch(()=>{
        if(!valid())return;
        const message='读取拖入的文件夹失败，请直接选择文件。';
        // A read failure occurs before opening Transfers. Use the existing
        // inline feedback only when visible; otherwise notify the current view.
        const visible=s.open&&!s.entry&&(!inline||ws.route.section==='transfers');
        s.message=visible?message:feedback(message,'error');
      });
    }
    function over(e) {
      if(Array.from(e.dataTransfer?.types || []).includes('Files'))e.preventDefault();
    }
    function paste(e) {
      if(e.defaultPrevented || e.target?.closest?.('input, textarea, [contenteditable="true"]') || !e.clipboardData?.files?.length) return;
      // Unlike an explicit drag, a paste outside the upload surface (e.g. Settings)
      // is not consent to upload the clipboard.
      if(ws.route.section!=='home' && !(s.open && s.tab==='queue') && !(ws.route.section==='files' && ws.canUploadHere?.()))return;
      if(ws.auth.checking || !['admin','guest','open'].includes(ws.auth.status))return;
      e.preventDefault();void tx.drop(e.clipboardData.files,tx.destination());
    }

    if(inline)watch(()=>[ws.route.section,ws.route.transferTab,ws.auth.status,ws.auth.epoch,ws.auth.checking],()=>{
      if(!ws.auth.checking)tx.activateSection(ws.route.transferTab);
    },{immediate:true,flush:'post'});
    watch(()=>s.open,async open=>{
      if(clock){clearInterval(clock);clock=null;}
      if(open){
        limit.value=pageSize;observedLimit.value=pageSize;cooldownNow.value=Date.now();
        clock=setInterval(()=>{cooldownNow.value=Date.now();},1000);
      }
      // Inline has no top-layer element; never steal focus from an Android
      // picker that was just opened in the same gesture on another section.
      if(inline)return;
      const el=dialog.value;if(!el)return;
      if(open){
        previous=document.activeElement;if(!el.open)el.showModal?.();
        if(!el.open)el.setAttribute('open','');
        await nextTick();tabFirst.value?.focus();
      }else{
        if(el.open&&el.close)el.close();else el.removeAttribute('open');
        if(previous?.isConnected)previous.focus?.();previous=null;
      }
    },{flush:'post',immediate:inline});
    onMounted(()=>{
      tx.bindPicker(clickPicker);
      window.addEventListener('dragover',over);window.addEventListener('drop',onDrop);window.addEventListener('paste',paste);
    });
    onBeforeUnmount(()=>{
      tx.bindPicker(null);if(clock)clearInterval(clock);invalidatePaste();
      if(inline&&ws.revealDownloadQueue===revealDownloadQueue)ws.revealDownloadQueue=null;
      // Presentation is a document capability, not this admission's lifetime.
      // Keep its fail-closed guest deep-link policy across logout / re-admission.
      window.removeEventListener('dragover',over);window.removeEventListener('drop',onDrop);window.removeEventListener('paste',paste);
      // The root, not this presentation component, owns .dispose().
    });
    function clickPicker(mode='file'){
      const el=picker.value;if(!el)return;
      if(mode==='folder'&&!('webkitdirectory' in el)){s.message='此浏览器不能选择整个文件夹，可改为多选文件。';return;}
      pickMode=mode;el.value='';el.multiple=mode!=='retry';
      el.toggleAttribute('webkitdirectory',mode==='folder');el.click();
    }
    const chooseFolder=()=>tx.choose(s.path,'folder');
    function chooseOriginal(){if(tx.beginOriginalPick())clickPicker('retry');}
    function picked(e){
      const input=e.target,files=Array.from(input.files||[]),mode=pickMode;
      input.value='';pickMode='file';
      if(mode==='retry')void tx.pickedOriginal(files[0]||null);else void tx.picked(files);
    }
    const mayPause=r=>r.status==='queued' || (r.status==='running' && r.pauseable && (r.kind!=='url' || r.driver?.rangeChunked && !r.driver.pendingUrlComplete));
    const mayRetry=r=>r.status!=='unknown' && (r.status==='paused' || r.retryable) && r.cooldownUntil <= cooldownNow.value;
    function mayInspect(r){
      // Subscribe only during a real cooldown. The existing queue clock redraws
      // the control; the action still checks eligibility and never runs on a tick.
      if(r.cooldownUntil>Date.now() && cooldownNow.value<r.cooldownUntil)return false;
      return tx.canInspect(r);
    }
    async function copy(url){
      const epoch=ws.auth.epoch;let ok=false;
      try{await navigator.clipboard.writeText(new URL(url,location.origin).href);ok=true;}catch{}
      if(epoch!==ws.auth.epoch||ws.auth.checking||ws.auth.covered||!s.open||s.tab!=='queue')return;
      s.message=ok?feedback('已复制链接'):'浏览器未允许复制，请长按结果链接。';
    }
    const exclusive=computed(()=>s.entry && !(s.entry.kind==='folder'&&s.entry.ready));
    let pasteGeneration=0;
    const invalidatePaste=()=>{++pasteGeneration;};
    // Clipboard permission/read can outlive the intended draft and even a
    // round trip through another tab. Only the latest still-current action wins.
    watch(()=>[ws.auth.epoch,ws.auth.checking,ws.auth.covered,ws.route.section,ws.route.transferTab,s.open,s.tab,s.entry,s.urlText],invalidatePaste,{flush:'sync'});
    async function pasteUrls(){
      const epoch=ws.auth.epoch,generation=++pasteGeneration;
      const current=()=>generation===pasteGeneration&&epoch===ws.auth.epoch&&!ws.auth.checking&&!ws.auth.covered&&
        s.open&&s.tab==='url'&&(!inline||ws.route.section==='transfers');
      try{const text=await navigator.clipboard.readText();if(!current())return;
        const urls=[];for(const token of text.split(/\s+/)){try{const u=new URL(token);if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!urls.includes(u.href))urls.push(u.href);}catch{} if(urls.length===21)break;}
        if(!urls.length){s.message='剪贴板里没有 HTTP/HTTPS 文件链接。';return;}
        tx.cancelProbe();s.urlText=urls.slice(0,20).join('\n');s.message=urls.length>20?'只填入前 20 个链接，尚未提交。':feedback('已填入 '+urls.length+' 个链接，尚未提交','info');
      }catch{if(current())s.message='未获剪贴板权限，请直接粘贴。';}
    }
    function bulk(verb){
      const ids=tx.urlBatch(verb),epoch=ws.auth.epoch;if(!ids.length)return;
      batch.value=null;clearNotice.value='';
      if(verb==='retry')void tx.applyUrlBatch(verb,ids,epoch);else batch.value={verb,ids,epoch};
    }
    function closeClear(confirmed=false){
      batch.value=null;
      nextTick(()=>{(confirmed?queueTitle.value:clearButton.value||queueTitle.value)?.focus({preventScroll:true});});
    }
    function reviewClear(){
      if(clearing.value)return closeClear();
      // Confirm these attempts only. Newly settled transfers must remain visible.
      const ids=tx.clearableIds();if(!ids.length)return;
      clearNotice.value='';batch.value={verb:'clear',ids,epoch:ws.auth.epoch};
      nextTick(()=>keepButton.value?.focus());
    }
    function doBatch(verb){
      const b=batch.value;if(!b||b.verb!==verb)return;
      if(b.verb==='clear'){
        closeClear(true);
        const count=tx.clearCompleted(b.ids,b.epoch);
        clearNotice.value=count?feedback('已从本页移除 '+count+' 条记录'):feedback('记录已变化，未清理','info');
      }else{
        batch.value=null;void tx.applyUrlBatch(b.verb,b.ids,b.epoch);
      }
    }
    watch(()=>[ws.auth.epoch,ws.auth.checking,ws.auth.covered,s.open,s.tab,s.entry],()=>{
      batch.value=null;dragging.value=false;clearNotice.value='';
    },{flush:'sync'});
    watch(urlActions,available=>{if(!available&&batch.value?.verb==='cancel')batch.value=null;});

    const folderOpen=ref(false),folderReady=ref(false),folderLoading=ref(false),folderError=ref('');
    const folderDest=ref(''),folderFilter=ref(''),folderLimit=ref(40);
    const folderDialog=ref(null),folderHead=ref(null);
    /** @type {{value:Array<{path:string,name:string,parent:string}>}} */
    const folderNodes=shallowRef([]);
    /** @type {{value:Set<string>}} */
    const folderKnown=shallowRef(new Set());
    /** @type {AbortController|null} */ let folderJob=null;
    /** @type {HTMLElement|null} */ let folderOpener=null;
    /** @type {Intl.Collator|null} */ let folderCollator=null;
    const mayPickFolder=()=>isAdmin.value&&!ws.auth.checking&&!ws.auth.covered&&s.open&&s.tab!=='history'&&!exclusive.value&&(!inline||ws.route.section==='transfers');
    const hasFolder=p=>folderReady.value&&(p===''||folderKnown.value.has(p));
    const folderChildren=computed(()=>{
      /** @type {Map<string,Array<{path:string,name:string,parent:string}>>} */ const groups=new Map();
      for(const item of folderNodes.value){
        let list=groups.get(item.parent);
        if(!list){list=[];groups.set(item.parent,list);}
        list.push(item);
      }
      const sorted=new Set();
      return p=>{
        const list=groups.get(p);
        if(list&&list.length>1&&!sorted.has(p)){
          const collator=(folderCollator ||= new Intl.Collator('zh-CN',{numeric:true}));
          list.sort((a,b)=>collator.compare(a.name,b.name));sorted.add(p);
        }
        return list||[];
      };
    });
    async function loadFolders(){
      if(!mayPickFolder()||!folderOpen.value)return;
      folderJob?.abort();
      const epoch=ws.auth.epoch,own=folderJob=new AbortController();
      const timer=setTimeout(()=>own.abort(),15000);
      folderLoading.value=true;folderError.value='';
      try{
        const res=await ws.verifiedFetch('/api/manage/folders',{
          signal:own.signal,cache:'no-store',headers:{Accept:'application/json','X-KVault-List':'workspace'}
        });
        if(!res.ok)throw Error();
        const data=await res.json();
        if(folderJob!==own||!folderOpen.value||!mayPickFolder()||ws.auth.epoch!==epoch)return;
        const nodes=parseFolderEntries(data);
        folderNodes.value=nodes;
        folderKnown.value=new Set(nodes.map(n=>n.path));
        folderReady.value=true;
      }catch{
        if(folderJob===own&&folderOpen.value&&mayPickFolder()&&ws.auth.epoch===epoch){
          folderReady.value=false;folderError.value='目录树未能读取，请重试。';
        }
      }finally{
        clearTimeout(timer);
        if(folderJob===own){folderJob=null;folderLoading.value=false;}
      }
    }
    function closeFolderPicker(focus=true){
      folderJob?.abort();folderJob=null;folderLoading.value=false;
      folderOpen.value=false;folderFilter.value='';folderError.value='';
      const el=folderDialog.value;if(el?.open)el.close();
      const back=folderOpener;folderOpener=null;
      if(focus)nextTick(()=>{if(mayPickFolder()&&back?.isConnected&&!back.closest('[inert]'))back.focus({preventScroll:true});});
    }
    function openFolderPicker(e){
      if(!mayPickFolder()||folderOpen.value)return;
      folderOpener=e?.currentTarget instanceof HTMLElement?e.currentTarget:null;
      folderOpen.value=true;folderReady.value=false;folderError.value='';folderFilter.value='';folderLimit.value=40;
      folderDest.value=typeof s.path==='string'&&isFolderPath(s.path)?s.path:'';
      void loadFolders();
      nextTick(()=>{
        const el=folderDialog.value;if(!folderOpen.value||!el||!mayPickFolder())return;
        if(!el.open){if(el.showModal)el.showModal();else el.setAttribute('open','');}
        folderHead.value?.focus({preventScroll:true});
      });
    }
    function enterFolder(p){
      folderDest.value=p;folderFilter.value='';folderLimit.value=40;
      nextTick(()=>folderDialog.value?.querySelector('[aria-current="location"]')?.focus({preventScroll:true}));
    }
    function showMoreFolders(){
      const start=folderLimit.value, el=folderDialog.value;
      const more=el?.querySelector('.nf-folder-list > .btn--block');
      const focused=more&&document.activeElement===more;
      const here=folderDest.value, filter=folderFilter.value;
      folderLimit.value+=40;
      if(!focused)return;
      // New folders precede the More button; its final removal also loses focus.
      // Hand keyboard focus to the first new folder only in this same view.
      nextTick(()=>{
        if(!folderOpen.value||!mayPickFolder()||folderDialog.value!==el||!el.open||
            folderDest.value!==here||folderFilter.value!==filter||folderLimit.value!==start+40||
            (document.activeElement!==more&&(more.isConnected||document.activeElement!==document.body)))return;
        el.querySelectorAll('.nf-folder-list > .kv-command-item')[start]?.focus();
      });
    }
    function confirmFolder(){
      if(!mayPickFolder()||!hasFolder(folderDest.value))return;
      if(tx.setDestination(folderDest.value))closeFolderPicker(true);
    }
    function renderFolderDialog(){
      if(!folderOpen.value||!mayPickFolder())return null;
      const here=folderDest.value,term=folderFilter.value.trim().toLowerCase();
      const matches=folderReady.value?folderChildren.value(here).filter(item=>item.name.toLowerCase().includes(term)):[];
      const hint=folderReady.value&&!hasFolder(here)?'目录已失效':'';
      return fileDialog({
        dialog:folderDialog,heading:folderHead,id:inline?'ntx-folder-title':'ntx-dialog-folder-title',
        title:'选择上传目录',subject:'当前：'+(s.path===null?'未选择':s.path||'根目录'),
        close:()=>closeFolderPicker(true),browsing:true
      },[
        h('div',{class:'nf-folder-editor'},folderPickerBody({
          ready:folderReady.value,loading:folderLoading.value,error:folderError.value,
          here,term:folderFilter.value,limit:folderLimit.value,matches,hint,
          confirmLabel:'选择此目录',confirmDisabled:!hasFolder(here),
          onEnter:enterFolder,onFilter:v=>{folderFilter.value=v;folderLimit.value=40;},
          onMore:showMoreFolders,onReload:loadFolders,
          onCancel:()=>closeFolderPicker(true),onConfirm:confirmFolder
        }))
      ]);
    }
    watch(()=>[ws.auth.epoch,ws.auth.status],()=>{
      closeFolderPicker(false);folderReady.value=false;folderNodes.value=[];folderKnown.value=new Set();
    },{flush:'sync'});
    watch(()=>[ws.auth.checking,ws.auth.covered,ws.route.section,s.open,s.tab,exclusive.value],()=>{
      if(folderOpen.value&&!mayPickFolder())closeFolderPicker(false);
    },{flush:'sync'});
    onBeforeUnmount(()=>closeFolderPicker(false));

    const bindings={tx,s,ws,inline,tabTrack,isAdmin,node,pendingCount,cards,taskList,observed,urlActions,dragging,drag,leave,dropClick,invalid,icon,family,tone,batch,bulk,doBatch,pasteUrls,invalidatePaste,exclusive,chooseOriginal,chooseFolder,tabFirst,phases,bytes,mayPause,mayRetry,mayInspect,copy,limit,observedLimit,pageSize,
      queueTitle,clearButton,keepButton,downloadDisclosure,clearable,clearing,clearNotice,reviewClear,closeClear,openFolderPicker,renderFolderDialog,tab:name=>tx.selectSurfaceTab(name)};
    return {bindings,tx,s,dialog,picker,picked};
  },
  template:`
    <div class="ntx-root">
      <input ref="picker" type="file" multiple hidden @change="picked" @cancel.stop="picked">
      ${inline?'<section class="ntx ntx-inline" aria-labelledby="ntx-title" data-native-transfer-view>':'<dialog ref="dialog" class="ntx" aria-labelledby="ntx-title" @cancel.prevent="tx.close()" @click.self="tx.close()">'}
        <transfer-content v-if="s.open" :bindings="bindings"/>
      ${inline?'</section>':'</dialog>'}
    </div>`,
};}

/** @param {boolean} inline @returns {string} */
function transferContent(inline){
  return `<section class="ntx-inner">
          ${inline?'<header class="nv-page-title ntx-page-title"><h1 id="ntx-title">传输</h1><small v-if="pendingCount" role="status">{{pendingCount}} 项待处理</small></header>':
            '<header class="ntx-heading"><div><small>工作台</small><h2 id="ntx-title">传输面板</h2></div><button class="btn btn--sm" ref="tabFirst" type="button" aria-label="关闭传输面板" @click="tx.close()">关闭</button></header>'}
          <template v-if="exclusive">
            <h3>{{s.entry.kind==='retry'?'重试原传输':'核对传输入口'}}</h3>
            <p v-if="s.entry.name"><strong>{{s.entry.name}}</strong><br>{{bytes(s.entry.size)}} · {{s.entry.mode}} · {{s.entry.path || '根目录'}}</p>
            <p role="status">{{s.entry.text}}</p>
            <template v-if="s.entry.kind==='retry' && s.entry.ready">
              <p class="ntx-hint">不会自动重传、切换存储节点或目录。旧记录不保存密码，请核对本次分享设置。</p>
              <div class="ntx-setting"><label for="ntx-resume-share">分享设置</label><span class="kv-choice"><select id="ntx-resume-share" aria-label="分享设置" v-model="s.entry.shareChoice" v-product-choice><option disabled value="">请选择</option>
              <option v-if="!s.entry.requiresShare" value="plain">不设置分享保护（可用文件直链）</option><option value="protected">填写原短链、密码或有效期</option></select></span></div>
              <template v-if="s.entry.shareChoice==='protected'"><label>原短链别名<input v-model="s.entry.slug" maxlength="64"></label>
              <label>原访问密码<input v-model="s.entry.password" type="password" maxlength="200" autocomplete="off"></label>
              <div class="ntx-setting"><label for="ntx-resume-ttl">原有效期</label><span class="kv-choice"><select id="ntx-resume-ttl" aria-label="原有效期" v-model.number="s.entry.ttl" v-product-choice><option v-for="([v,t]) in [[0,'不限'],[3600,'1 小时'],[86400,'1 天'],[604800,'7 天'],[2592000,'30 天'],[31536000,'365 天']]" :value="v">{{t}}</option></select></span></div></template>
              <button class="btn btn--sm" type="button" :disabled="s.entry.checking || !s.entry.shareChoice" @click="chooseOriginal">{{s.entry.checking?'正在校验':'选择原文件并重试'}}</button>
            </template>
            <button class="btn btn--sm" v-if="isAdmin && s.entry.path!=null" type="button" @click="ws.navigate('files',{path:s.entry.path,scope:'folder',q:'',category:''});tx.close()">核对原目录</button>
            <button class="btn btn--sm" v-if="inline" type="button" @click="tx.ordinaryQueue()">退出此入口，进入普通队列</button>
          </template><template v-else>
          <div ref="tabTrack" class="kv-segment kv-segment--wrap ntx-switch" role="tablist" data-kv-tabkeys aria-label="传输工具">
            <button v-for="([k,n]) in [['queue','队列'],['url',isAdmin?'URL 转存':'访客 URL 转存'],['history',isAdmin?'本机历史':'我的本机记录']]" :key="k"
              class="kv-segment__item" type="button" role="tab" :id="'ntx-tab-'+k" aria-controls="ntx-content" :aria-selected="s.tab===k" :tabindex="s.tab===k?0:-1" @click="tab(k)">{{n}}</button>
          </div>
          <div id="ntx-content" role="tabpanel" :aria-labelledby="'ntx-tab-'+s.tab" tabindex="0">
          <p v-if="s.message" class="ntx-msg kv-feedback" role="status">{{s.message}}</p>
          <section v-if="s.tab==='queue'" class="kv-transfer-drop ntx-drop" :class="{dragover:dragging}" aria-labelledby="ntx-upload"
            @dragenter="drag" @dragover="drag" @dragleave="leave" @click="dropClick">
            <div class="kv-transfer-drop__icon" aria-hidden="true"><svg viewBox="0 0 24 24" class="ntx-glyph"><path d="M7 17H6a4.5 4.5 0 0 1-.6-9 7 7 0 0 1 13.2-1 5 5 0 0 1 .4 10h-2M12 21V11m-4 4 4-4 4 4"/></svg></div>
            <h2 class="kv-transfer-drop__title" id="ntx-upload">上传文件</h2>
            <p class="kv-transfer-drop__hint">将文件拖到这里，也可以直接粘贴。</p>
            <div class="ntx-actions"><button class="btn btn--primary" type="button" :disabled="s.path===null" @click="tx.choose(s.path)">选择文件</button>
              <button class="btn" type="button" :disabled="s.path===null" @click="chooseFolder">选择文件夹</button></div>
          </section>
          <form v-if="s.tab==='url'" id="ntx-url-form" class="ntx-url" aria-labelledby="ntx-url-heading" @invalid.capture="invalid" @submit.prevent="invalidatePaste();tx.addLinks(s.urlText,s.path)">
            <h2 class="ntx-section-title" id="ntx-url-heading">从链接转存</h2>
            <label>文件直链<textarea v-model="s.urlText" @input="invalidatePaste();tx.cancelProbe()" rows="4" placeholder="每行一个 HTTP/HTTPS 链接，最多 20 个" required></textarea></label>
            <details class="ntx-options"><summary>可选参数</summary>
            <label>自定义文件名<input v-model="s.urlName" @input="tx.cancelProbe()" maxlength="255" placeholder="单个链接可用"></label>
            <label>来源页 Referer<input v-model="s.referer" @input="tx.cancelProbe()" placeholder="可选" type="url"></label></details>
            <p v-if="s.probeLabel" class="kv-feedback" role="status">{{s.probeLabel}}</p>
          </form>
          <div v-if="s.tab!=='history'" class="ntx-config">
            <div class="ntx-setting ntx-dest"><span><svg aria-hidden="true" class="ntx-glyph"><use href="#nv-folder"/></svg> 目标目录</span>
              <button v-if="isAdmin" class="text-btn" type="button" @click="openFolderPicker($event)"
                :aria-label="'选择上传目录，当前：'+(s.path===null?'未选择':s.path || '根目录')">{{s.path===null?'选择目录':s.path || '根目录'}} <span aria-hidden="true">›</span></button>
              <strong v-else>访客上传</strong></div>
            <transfer-folder-dialog :render-dialog="renderFolderDialog"/>
            <details class="ntx-options"><summary><span><svg aria-hidden="true" class="ntx-glyph"><use href="#nv-settings"/></svg> 传输选项</span><small>{{node?node.label+' · '+bytes(node.maxBytes):s.loading?'正在读取…':'选择节点'}}</small></summary>
              <div class="ntx-setting"><label for="ntx-node">存储节点</label><span class="kv-choice"><select id="ntx-node" aria-label="存储节点" v-model="s.selected" v-product-choice @change="tx.cancelProbe();tx.savePreference('storageMode')"><option disabled value="">请选择</option>
                <option v-for="n in s.nodes" :key="n.id" :value="n.id">{{n.label}} · {{bytes(n.maxBytes)}}</option></select></span></div>
              <label v-if="isAdmin" class="ntx-setting">
                <span class="ntx-pref-copy">文件过大时改用备用节点<small :id="inline?'ntx-overflow-help':'ntx-dialog-overflow-help'">仅当文件超过所选节点的单文件大小上限时，才尝试改用能容纳该文件的备用节点。首选节点不变。</small></span>
                <span class="ui-switch"><input v-model="s.overflow" @change="tx.cancelProbe();tx.savePreference('overflowFallback')" type="checkbox" role="switch" aria-label="文件过大时改用备用节点" :aria-describedby="inline?'ntx-overflow-help':'ntx-dialog-overflow-help'"><span aria-hidden="true"></span></span>
              </label>
              <label v-if="isAdmin" class="ntx-setting">上传时设置分享选项<span class="ui-switch"><input v-model="s.shareEnabled" type="checkbox" role="switch"><span aria-hidden="true"></span></span></label>
              <transition v-if="isAdmin" name="collapse" @before-leave="el=>el.inert=true">
                <div v-if="s.shareEnabled" class="collapse ntx-share-options"><div class="collapse__inner">
                  <label class="ntx-setting">自定义短链<input v-model="s.slug" maxlength="64" placeholder="可选"></label>
                  <label class="ntx-setting">访问密码<input v-model="s.password" type="password" maxlength="200" autocomplete="off" placeholder="可选"></label>
                  <div class="ntx-setting"><label for="ntx-ttl">有效期</label><span class="kv-choice"><select id="ntx-ttl" aria-label="有效期" v-model.number="s.ttl" v-product-choice><option v-for="([v,t]) in [[0,'不限'],[3600,'1 小时'],[86400,'1 天'],[604800,'7 天'],[2592000,'30 天'],[31536000,'365 天']]" :key="v" :value="v">{{t}}</option></select></span></div>
                </div></div>
              </transition>
            </details>
          </div>
          <template v-if="s.tab==='queue'">
            <div class="ntx-heading ntx-queue-head">
              <h2 ref="queueTitle" tabindex="-1" class="ntx-section-title">传输队列</h2>
              <button ref="clearButton" v-if="clearable.length || clearing" type="button" class="btn btn--danger btn--sm"
                :aria-expanded="!!clearing" :aria-controls="clearing?'ntx-clear-review':undefined" @click="reviewClear">清理已结束（{{clearing?clearing.ids.length:clearable.length}}）</button>
            </div>
            <transition name="collapse" @before-leave="el=>el.inert=true">
              <div v-if="clearing" class="collapse" id="ntx-clear-review">
                <div class="collapse__inner">
                  <div class="ntx-msg" role="group" aria-labelledby="ntx-clear-title" aria-describedby="ntx-clear-note" @keydown.esc.prevent.stop="closeClear()">
                    <strong id="ntx-clear-title">仅从本页移除这 {{clearing.ids.length}} 条记录？</strong>
                    <p class="ntx-hint" id="ntx-clear-note">不会停止下载、删除文件或本机历史。其他标签页不受影响，刷新后部分记录可能重新出现。</p>
                    <div class="ntx-actions">
                      <button class="btn btn--sm" ref="keepButton" type="button" @click="closeClear()">保留</button>
                      <button class="btn btn--danger-solid btn--sm" type="button" @click="doBatch('clear')">确认清理</button>
                    </div>
                  </div>
                </div>
              </div>
            </transition>
            <p v-if="clearNotice" class="ntx-hint kv-feedback" role="status">{{clearNotice}}</p>
            <details v-if="urlActions" class="ntx-options"><summary>批量操作 URL 任务</summary>
              <div class="ntx-actions"><button class="btn btn--sm" type="button" :disabled="!tx.urlBatch('retry').length" @click="bulk('retry')">重试可重试的失败项</button>
              <button class="btn btn--sm" type="button" :disabled="!tx.urlBatch('cancel').length" @click="bulk('cancel')">取消进行中或等待的 URL 任务…</button></div>
              <transition name="collapse" @before-leave="el=>el.inert=true">
                <div v-if="batch?.verb==='cancel'" class="collapse"><div class="collapse__inner">
                  <div class="ntx-msg" role="group"><p>取消所选的 {{batch.ids.length}} 项。结果未定的任务不在其中。</p>
                    <button class="btn btn--sm" type="button" @click="batch=null">返回</button>
                    <button class="btn btn--sm" type="button" @click="doBatch('cancel')">确认</button>
                  </div>
                </div></div>
              </transition>
            </details>
            <p v-if="!s.tasks.length && !s.observed.length" class="ntx-empty nv-empty"><svg class="nv-empty-mark" aria-hidden="true"><use href="#nv-transfer"/></svg>队列为空。开始传输后，进度会显示在这里。</p>
            <ol ref="taskList" v-show="s.tasks.length" class="ntx-list kv-reorder" aria-label="本次传输"><li v-for="{r,card,badge,meta,foot,nameId,iconFamily,iconClass} in cards" :key="r.id" class="kv-transfer-card ntx-card">
              <span class="nf-icon ntx-card__icon" :data-family="iconFamily" aria-hidden="true"><i :class="iconClass"></i></span>
              <div class="kv-transfer-card__body" :class="{'ntx-url-task':r.kind==='url'}">
              <div class="ntx-line ntx-card__head"><strong class="kv-transfer-card__name" :id="nameId" :title="card.name">{{card.name}}</strong><span class="kv-transfer-card__status" :class="'kv-transfer-card__status--'+tone(r.status)">{{badge}}</span></div>
              <p class="kv-transfer-card__meta ntx-card__meta">{{meta}}</p>
              <progress v-if="['running','done'].includes(r.status) || r.status==='paused' && card.percent!==null" class="kv-transfer-progress" :class="{'is-done':r.status==='done'}" max="100" :value="card.percent ?? undefined" :aria-label="card.name+'传输进度'"></progress>
              <div class="ntx-card__foot" :class="{'ntx-card__foot--review':r.status==='unknown'}">
                <details v-if="r.status==='failed' && foot" class="ntx-options ntx-card__failure">
                  <summary :aria-label="'失败原因：'+card.name">
                    <span class="kv-transfer-card__detail">{{foot}}</span><span class="ntx-card__failure-label">失败原因</span>
                  </summary>
                  <p class="kv-transfer-card__detail">{{foot}}</p>
                </details>
                <p v-else class="kv-transfer-card__detail" :class="{'ntx-card__detail--live':card.rate}">{{foot}}</p>
                <div v-if="r.status==='done' && r.link" class="ntx-card__actions" role="group" aria-label="文件操作">
                  <a class="ntx-card__action" :aria-describedby="nameId" :href="r.link" target="_blank" rel="noopener noreferrer">打开文件</a>
                  <button class="ntx-card__action" type="button" :aria-describedby="nameId" @click="copy(r.link)">复制链接</button>
                </div>
                <div v-else class="ntx-card__actions">
                  <button class="ntx-card__action" v-if="mayPause(r)" type="button" :aria-describedby="nameId" @click="tx.pause(r)">暂停</button>
                  <button class="ntx-card__action" v-if="mayRetry(r)" type="button" :aria-describedby="nameId" @click="tx.retry(r)">{{r.status==='paused'?'继续':'重试'}}</button>
                  <button class="ntx-card__action" v-if="['queued','running','paused'].includes(r.status)" type="button" :aria-describedby="nameId" @click="tx.cancel(r)">取消</button>
                  <button class="ntx-card__action" v-if="r.status==='unknown' && (r.checking || mayInspect(r))" :disabled="r.checking" type="button" @click="tx.inspect(r)">{{r.checking?'正在核对…':'向服务器核对原任务'}}</button>
                  <button class="ntx-card__action" v-if="r.status==='unknown' && isAdmin" type="button" @click="tx.close();ws.navigate('files',{path:r.path,scope:'folder',q:'',category:''})">核对目标目录</button>
                </div>
              </div>
              </div>
            </li></ol>
            <button class="btn btn--sm" v-if="s.tasks.length>limit" type="button" @click="limit+=pageSize">显示更多</button>
            <details v-if="isAdmin && s.observed.length" ref="downloadDisclosure" class="ntx-options ntx-group"><summary>下载与其他传输<small>{{s.observed.length}} 项</small></summary>
              <ol class="ntx-list ntx-compact nf-file-rows" aria-label="下载与其他传输"><li v-for="{r,amount,progress,rate,eta,nameId} in observed" :key="r.id">
                <span class="nf-icon" :data-family="family(r)" aria-hidden="true"><i :class="icon(r)"></i></span>
                <div class="kv-transfer-card__body"><div class="ntx-line ntx-card__head"><strong class="kv-transfer-card__name" :id="nameId" :title="r.name">{{r.name}}</strong><span class="kv-transfer-card__status" :class="'kv-transfer-card__status--'+tone(r.status)">{{phases[r.status]}}</span></div>
                <p class="kv-transfer-card__meta"><span>{{{upload:'上传',download:'下载',move:'移动',airdrop:'隔空投送'}[r.kind]}} · {{r.local?'本标签页':'只读记录'}}</span><span v-if="!amount && r.total!=null">{{bytes(r.total)}}</span></p>
                <p v-if="amount" class="kv-transfer-card__meta ntx-progress-amount">
                  <span>{{amount}}</span><strong v-if="progress!=null">{{progress}}%</strong>
                </p>
                <progress v-if="r.status==='running' && (r.local || progress!=null) || r.status==='paused' && progress!=null" class="kv-transfer-progress" max="100" :value="progress ?? undefined" :aria-label="r.name+'传输进度'"></progress>
                <p v-if="rate" class="kv-transfer-card__meta kv-transfer-card__detail">
                  <span class="kv-transfer-card__detail--speed">{{rate}}</span><span v-if="eta">{{eta}}</span>
                </p>
                <p v-else-if="r.kind==='download' && r.local && r.detail" class="kv-transfer-card__detail">{{r.detail}}</p>
                <div v-if="r.local && (r.canPause || r.canResume || r.canRetry || r.canCancel)" class="ntx-row-actions"><template v-for="([a,k,n]) in [['pause','canPause','暂停'],['resume','canResume','继续'],['retry','canRetry','重试'],['cancel','canCancel','取消']]">
                  <button class="btn btn--ghost btn--sm" v-if="r[k]" type="button" :aria-describedby="nameId" @click="tx.observedAction(r,a)">{{n}}</button></template></div></div>
              </li></ol><button class="btn btn--sm" v-if="s.observed.length>observedLimit" type="button" @click="observedLimit+=pageSize">显示更多任务</button>
            </details>
          </template>
          <div v-else-if="s.tab==='url'" class="ntx-actions ntx-url-actions"><button class="btn btn--sm" type="button" @click="pasteUrls">粘贴链接</button><button class="btn btn--sm" type="button" :disabled="s.probing || !s.urlText.trim()" @click="invalidatePaste();tx.probe()">{{s.probing?'预检中…':'预检链接'}}</button>
            <button class="btn btn--primary" type="submit" form="ntx-url-form" :disabled="s.path===null || !s.urlText.trim()">加入转存队列</button></div>
          <transfer-history v-else :tx="tx" :workspace="ws" :bytes="bytes"/>
          </div></template>

        </section>`;
}

/** Single primary transfer content area. Mount exactly once with v-show, not
 * alongside TransferPanel. Stable picker and queue work while another tab is visible. */
export const TransferView=transferSurface(true);
/** Compatibility component for older staged hosts only; not used by the five primary sections. */
export const TransferPanel=transferSurface(false);
