// @ts-check
import {fileDialog,dialogActions} from './file-dialog.mjs';
import {createFileToolsReader,fileToolState} from './files3-tools-read.mjs';
import {isFolderPath} from './files2-controller.mjs';
import {actionsState,createFileActions,fileAction,shareFence} from './files3-actions.mjs';
const titles={shares:'单文件分享',bundles:'合集与目录分享',links:'收件箱',inbox:'投递记录',trash:'回收站'};
const labels={'share-file':'创建分享','edit-share':'保存分享更改','revoke-share':'撤销分享','share-folder':'创建实时目录分享','share-set':'创建文件合集','edit-bundle':'保存合集更改','revoke-bundle':'撤销合集',
  'collect-create':'创建收件链接','collect-revoke':'撤销收件链接','collect-accept':'接收到目录','collect-reject':'拒收','collect-set-default-storage':'设为默认收件存储',
  'collect-stop-telegram':'停止投递','collect-confirm-telegram-cleanup':'登记人工清理','collect-cleanup':'执行一批清理','trash-file':'移入回收站','trash-folder':'回收整个目录',restore:'恢复',purge:'永久删除',resume:'继续已确认的目录任务'};
const entryNames={received:'待处理',accepted:'已接收',discard:'待清理',rejected:'已拒收',mp_open:'投递中，回执待确认',mp_cleanup:'未完成文件待清理',tg_discard:'等待 Telegram 人工核对'};
/** Turn the vendored encoder's bit matrix into geometry, not markup or a URL. No image, telemetry or API request.
 * @param {any} encoder @param {'share'|'collect'} kind @param {string} raw @param {string} origin */
export function privateQrShape(encoder,kind,raw,origin){
  if(!['share','collect'].includes(kind)||typeof raw!=='string'||!raw||raw.length>4096||!encoder?.matrix)return null;
  try{const url=new URL(raw,origin);
    if(url.origin!==origin||url.username||url.password||url.search||!['http:','https:'].includes(url.protocol))return null;
    if(kind==='collect'){if(url.pathname!=='/collect.html'||!/^#[a-f0-9]{64}$/u.test(url.hash))return null;}
    else if(url.hash||!/^\/s\/[^/\\?#]+$/u.test(url.pathname))return null;
    const {size,modules}=encoder.matrix(url.href,{ecl:'M'});
    if(!Number.isSafeInteger(size)||size<21||size>57||(size-21)%4||!Array.isArray(modules)||modules.length!==size)return null;
    const path=[];
    for(let y=0;y<size;y++){
      const row=modules[y];if(!Array.isArray(row)||row.length!==size)return null;
      for(let x=0;x<size;){if(!row[x]){x++;continue;}const start=x;while(x<size&&row[x])x++;const n=x-start;path.push(`M${start+4} ${y+4}h${n}v1h-${n}z`);}
    }
    return {size:size+8,path:path.join('')}; // Four-module quiet zone. No source string in attributes, logs or persistent state.
  }catch{return null;}
}
/** Creates a content-local, keyboard-accessible modal within the one native Vue app.
 * @param {any} ws @param {{mayFile:(row:any)=>boolean,mayFolder:(path:string)=>boolean,refresh:()=>Promise<unknown>,selected:()=>any[],folder:()=>string,committed:(command:any,result:any)=>void,mayRecycle?:(row:any)=>boolean,previewRecycle?:(command:any,row:any)=>()=>void,focusSelection?:()=>void,appearance?:any}} files @param {'files'|'shares'} [owner] */
export function useNativeFileTools(ws,files,owner='files'){
  const browser=/** @type {any} */(globalThis),{Vue,KVault:kv}=browser;
  const {h,ref,shallowRef,shallowReactive,watch,onBeforeUnmount,nextTick}=Vue;
  const inline=owner==='shares', fence=shareFence(ws,shallowReactive);
  const bin=()=>owner==='files'&&ws.route.tool==='trash';
  const embedded=k=>inline||(k==='trash'&&bin());
  const tabKind=()=>({files:'shares',bundles:'bundles',collect:'links'})[ws.route.shareTab||'files']||'shares';
  const rs=shallowReactive(fileToolState()), reader=createFileToolsReader(ws,rs,owner), as=shallowReactive(actionsState());
  const appearance=inline?files.appearance:null;
  const filtered=Vue.computed(()=>appearance?appearance.filterRows(rs.rows,rs.kind):rs.rows);
  const panel=ref(''),editor=shallowRef(null),form=ref({}),error=ref(''),dialog=ref(null),heading=ref(null),locators=ref(null),limit=ref(30),checked=ref(false),reloaded=ref(false);
  let ticket=0,locatorSeq=0,focusBack=null,routeOpened=false;
  const compose=ref(false),qr=shallowRef(null),receiptEdge=ref('');
  let stagedFile=null;
  // Any new read, different receipt, write or uncertain result invalidates the previously rendered code.
  watch(()=>[rs.rows,as.secret,as.link,as.busy,as.needsReview],()=>{qr.value=null;},{flush:'sync'});
  const active=()=>ws.auth.status==='admin'&&!ws.auth.checking&&!ws.auth.covered&&ws.route.section===owner;
  const rowIs=(r,kind)=>active()&&rs.kind===kind&&rs.rows.includes(r)&&(kind!=='trash'||(!rs.busy&&!rs.error));
  const refreshPanel=async()=>{const k=rs.kind,id=rs.link;if(k)await reader.open(k,id);};
  const writes=createFileActions(ws,as,location.origin,async(command,result)=>{
    if(!active())return;files.committed(command,result);
    if(panel.value&&embedded(panel.value))await refreshPanel();
    if (active() && !result.pending && (command.kind==='restore'||command.kind==='resume'||command.kind==='trash-folder')) await files.refresh();
  },owner,fence);
  const wipe=()=>{stagedFile=null;receiptEdge.value='';qr.value=null;locatorSeq++;editor.value=null;form.value={};error.value='';checked.value=false;locators.value=null;};
  function close(){const single=receiptEdge.value,rev=++ticket;compose.value=false;reader.close();writes.hide();wipe();panel.value='';reloaded.value=false;
    const el=dialog.value;if(el?.open)el.close();const target=focusBack;focusBack=null;
    nextTick(()=>{
      if(!active()||rev!==ticket)return;
      if(target?.isConnected&&!target.closest('[inert]'))target.focus({preventScroll:true});
      else if(single&&!bin())files.focusSelection?.();
    });}
  function dismiss(){if(!panel.value)return;close();if(active()&&ws.route.tool)ws.closeFileTool?.();}
  // One suspended, non-reactive edit. Never retain a row, validation closure, command,
  // password, receipt, slug input, or policy changes across a private-screen cover.
  let suspended=null;
  const viewerTag=()=>ws.auth.session?.auth?.viewerTag;
  const shareId=r=>r.kvKey||r.slug;
  const published=r=>({title:r.shareTitle||r.title||'',description:r.shareDescription||r.description||'',slug:r.shareSlug||r.slug||''});
  function editListed(r,k,patch={}){
    const dirty=Object.fromEntries(Object.keys(patch).map(field=>[field,true]));
    edit(k==='shares'?'edit-share':'edit-bundle',listedTarget(r,k),()=>rowIs(r,k),{...published(r),...patch,dirty});
  }
  function conceal(){
    const cfg=editor.value,tag=viewerTag();
    if(inline&&ws.auth.status==='admin'&&['edit-share','edit-bundle'].includes(cfg?.kind)&&
      typeof tag==='string'&&/^[a-f0-9]{64}$/u.test(tag)&&!as.confirmation&&!as.busy&&!fence.busy&&!fence.review){
      const id=cfg.target.key||cfg.target.slug,r=rs.rows.find(row=>shareId(row)===id);
      const patch={};
      for(const field of ['title','description'])if(form.value.dirty[field])patch[field]=form.value[field];
      if(r&&Object.keys(patch).length)suspended={tag,epoch:ws.auth.epoch,kind:rs.kind,id,base:published(r),patch};
    }
    close();
  }
  if(inline)watch(()=>[rs.ready,rs.error,rs.busy],()=>{
    if(!suspended||rs.busy||(!rs.ready&&!rs.error))return;
    const draft=suspended;suspended=null;
    if(rs.error||!active()||editor.value||as.confirmation||draft.tag!==viewerTag()||draft.epoch!==ws.auth.epoch||
      draft.kind!==rs.kind||rs.kind!==tabKind()||panel.value!==rs.kind)return;
    const row=rs.rows.find(item=>shareId(item)===draft.id);
    if(!row)return;
    const now=published(row);
    if(Object.keys(now).some(key=>now[key]!==draft.base[key]))return;
    editListed(row,rs.kind,draft.patch);
    if(editor.value)error.value=ws.feedback?.('已恢复文字草稿，其他更改请重新填写。','info')??'已恢复文字草稿，其他更改请重新填写。';
  },{flush:'post'});
  function forgetPrivate(){suspended=null;routeOpened=false;close();writes.invalidate();shareFence(ws);}
  watch(()=>[ws.auth.status,ws.auth.epoch],forgetPrivate,{flush:'sync'});
  watch(()=>[ws.route.section,ws.route.path,ws.route.q,ws.route.category,ws.route.scope,ws.route.favorite,ws.route.storage,ws.route.tool,ws.route.shareTab,ws.route.collectDraft],(next,last)=>{if(next.some((v,i)=>v!==last[i])){suspended=null;routeOpened=false;if(panel.value)close();}},{flush:'sync'});
  watch(()=>Boolean(ws.auth.covered||ws.auth.checking),on=>{if(on)conceal();},{flush:'sync'});
  const covered=()=>{if(document.visibilityState==='hidden')conceal();else if(active()&&!panel.value&&(inline||bin()))show(inline?tabKind():'trash');};
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',covered);
  onBeforeUnmount(()=>{if(typeof document!=='undefined')document.removeEventListener('visibilitychange',covered);forgetPrivate();});
  /** @param {string} k @param {any} [event] @param {string} [link] */
  function show(k,event=undefined,link=''){if(!active()||!Object.hasOwn(titles,k)||(inline&&k==='trash'))return false;
    if(!panel.value&&event?.currentTarget)focusBack=event.currentTarget;ticket++;compose.value=false;wipe();writes.hide();limit.value=30;panel.value=k;reloaded.value=false;
    if(embedded(k))void reader.open(/** @type {import('./files3-tools-read.mjs').Kind} */(k),link);else reader.close();if(embedded(k))return true;nextTick(()=>{const el=dialog.value;if(!panel.value||!active()||!el)return;if(!el.open){if(typeof el.showModal==='function')el.showModal();else el.setAttribute('open','');}heading.value?.focus({preventScroll:true});});return true;}
  // A bookmark may select an existing panel and prefill a verified folder, never an action, ID or password.
  // The post-flush watcher sees the complete navigation; synchronous invalidation above wipes pending writes first.
  watch(()=>[active(),ws.auth.epoch,ws.route.tool,ws.route.shareTab,ws.route.path,ws.route.q,ws.route.category,ws.route.scope,ws.route.favorite,ws.route.storage,ws.route.collectDraft],()=>{
    const k=inline?tabKind():ws.route.tool;if(!active()||(!bin()&&!isFolderPath(ws.route.path??''))||(!inline&&k!=='trash')||(routeOpened&&panel.value))return;
    const draft=!routeOpened&&k==='links'&&ws.route.collectDraft===true;
    if(show(k)){routeOpened=true;compose.value=draft;}
  },{immediate:true,flush:'post'});
  function visit(k,e){if(!active()||!['shares','bundles','links','trash'].includes(k))return;
    if(k!=='trash'){ws.navigate('shares',{shareTab:k==='bundles'?'bundles':k==='links'?'collect':'files',path:'',collectDraft:false});return;}
    if(ws.route.tool===k)return show(k,e);
    ws.navigate('files',{tool:k},{replace:Boolean(ws.route.tool)});
    if(!panel.value&&e?.currentTarget)focusBack=e.currentTarget;
  }
  function startCollect(){const p=files.folder(),store=rs.backends?.[rs.defaultStorage]?rs.defaultStorage:['r2','telegram'].find(s=>rs.backends?.[s]);
    if(!active()||rs.kind!=='links'||!files.mayFolder(p)||!store){error.value='请先进入真实目录，并确认有可用的收件存储。';return;}
    edit('collect-create',{path:p,label:'目标目录：'+(p||'根目录')},()=>active()&&rs.kind==='links'&&files.mayFolder(p),{storage:store,days:7,maxFiles:20,fileMiB:10,totalMiB:100});}
  watch(()=>compose.value&&panel.value==='links'&&rs.ready&&active()&&files.mayFolder(files.folder()),ok=>{
    if(ok){compose.value=false;startCollect();} // An explicit legacy collect+folder may open a draft. No POST until manual confirmation.
  },{flush:'post'});
  function stage(kind,target,valid,data={}){qr.value=null;error.value='';if(!active()||!valid())return;try{const command=fileAction(kind,target,data);
    const present=panel.value==='trash'&&!bin()?trashSuccess:undefined;
    if(!writes.stage(command,valid,present)){error.value=as.needsReview?'请先核对上一次操作。':'相同操作仍在进行，或当前目标已变化。';return;}
    editor.value=null;form.value={};checked.value=false;return command;
  }catch(e){error.value=e.message||'请核对输入。';}}
  function edit(kind,target,valid,defaults={}){if(!active()||!valid()||as.needsReview||fence.review||fence.busy)return;writes.discard();wipe();as.feedback=as.secret=as.link='';
    editor.value={kind,target,valid};form.value={title:'',description:'',slug:'',password:'',days:kind.startsWith('edit-')?'':'7',recursive:false,dirty:{},...defaults};}
  function shareFile(row,e){if(!files.mayFile(row)||!show('shares',e))return;const m=row.metadata;
    const existing=Boolean(m.shareSlug||m.sharePasswordHash||m.shareExpiresAt||m.shareMaxDownloads);
    edit(existing?'edit-share':'share-file',{key:row.name,label:m.fileName||row.name},()=>files.mayFile(row),{title:m.shareTitle||'',description:m.shareDescription||'',slug:m.shareSlug||''});}
  function trashFile(row,e){
    const valid=()=>files.mayFile(row)&&(!files.mayRecycle||files.mayRecycle(row));
    if(!valid()||!show('trash',e))return;
    const command=stage('trash-file',{kind:'file',id:row.name,label:row.metadata.fileName||row.name,storage:row.metadata.storageType},valid);
    if(command)stagedFile={command,row,intent:as.confirmation};
  }
  function trashSuccess({toast,undo,message}){
    // Keep restore details or the inline undo control if a toast cannot carry it.
    if(message||!kv?.showToast)return ws.feedback?.(toast)??toast;
    close();
    if(!undo)return ws.feedback?.(toast);
    kv.showToast(toast,'success',{duration:6000,actionLabel:'撤销',action:()=>{
      const valid=()=>active()&&as.undo===undo;
      if(!active()||panel.value)return;
      if(!valid()){ws.feedback?.('请在回收站核对并恢复该项目。','info');return;}
      if(show('trash'))stage('restore',undo,valid);
    }});
  }
  function confirmTrash(intent){
    if(!intent||as.confirmation!==intent)return;
    const source=stagedFile;stagedFile=null;
    const done=writes.confirm();
    if(source?.intent!==intent||!writes.pending(source.command.lock))return done;
    const release=files.previewRecycle?.(source.command,source.row);
    // The modal still owns focus and errors while waiting. Keep its compact receipt
    // opposite the disappearing row, including when the list becomes empty.
    const box=focusBack?.getBoundingClientRect(),view=browser.visualViewport;
    receiptEdge.value=box&&box.top+box.height/2>(view?.offsetTop||0)+(view?.height||browser.innerHeight)/2?'top':'bottom';
    const rev=ticket;
    nextTick(()=>{if(active()&&rev===ticket)heading.value?.focus({preventScroll:true});});
    return done.finally(()=>release?.());
  }
  function withFolder(kind,e){const path=files.folder();if(!path||!files.mayFolder(path)||!show(kind==='share-folder'?'bundles':'trash',e))return;
    const target={kind:'folder',id:path,path,label:path};const valid=()=>files.mayFolder(path);
    if(kind==='share-folder')edit(kind,target,valid);else stage(kind,target,valid);}
  const btn=(label,action,extra={})=>h('button',{type:'button',onClick:action,...extra},label);
  const group=(children)=>h('div',{class:'nf3-actions'},children);
  const field=(label,key,type='text',attrs={})=>h('label',{class:'nf3-field'},[h('span',label),h('input',{type,value:form.value[key],onInput:e=>{form.value[key]=e.target.value;form.value.dirty[key]=true;},...attrs})]);
  const listedTarget=(r,kind)=>kind==='shares'?{key:r.kvKey,label:r.fileName||r.kvKey}:kind==='bundles'?{slug:r.slug,label:r.title||r.slug}:{...r,label:r.name||r.title||r.folderPath||r.id};
  const message=(msg)=>h('p',{class:'nf-note',role:'status'},msg);
  async function copy(value){
    if(!active()||!value)return;
    const epoch=ws.auth.epoch,rev=ticket;
    let ok=false;try{ok=await kv.copyText(value);}catch{}
    if(epoch!==ws.auth.epoch||rev!==ticket||!active())return;
    if(!ok){error.value='无法复制，请选中后手动复制。';return;}
    if(!inline&&value===as.link)close();
    error.value=ws.feedback?.('已复制。')??'已复制。';
  }
  function qrButton(kind,read,valid,label){return btn(label,()=>{
    qr.value=null;if(!active()||as.needsReview||fence.review||fence.busy||as.busy||!valid())return;
    const raw=read();if(kind==='collect'&&(!as.secret||raw!==as.secret))return; // Never regenerate a previous capability from an inbox row.
    const shape=privateQrShape(browser.QRCode,kind,raw,location.origin);
    if(!shape){error.value='此链接无法在本机生成二维码，可手动复制链接。';return;}
    error.value='';qr.value={...shape,label:kind==='collect'?'一次性收件链接二维码':'分享链接二维码'};
  },{disabled:Boolean(as.needsReview||as.busy||fence.busy||fence.review)});}
  const metricLabels={total:'总数',active:'生效中',expired:'已过期',passwordProtected:'口令保护',totalFiles:'收录成员（按合集计）',missingFiles:'未找到的成员'};
  const summary=k=>{
    if(!['shares','bundles'].includes(k)||rs.error||!rs.ready)return null;
    if(!rs.stats)return message('服务器未返回可核对的分享统计。');
    if(inline&&!rs.rows.length&&Object.values(rs.stats).every(n=>n===0))return null;
    return h(inline?'details':'section',{class:'ns-metrics','aria-label':'服务端分享统计'},[h(inline?'summary':'h4','分享统计'),h('dl',{class:'nf3-stats'},Object.entries(rs.stats).map(([key,n])=>h('div',{key},[h('dt',metricLabels[key]),h('dd',String(n))])))]);
  };
  async function getLocators(r){if(!rowIs(r,'inbox')||r.storage!=='telegram')return;const rev=ticket,seq=++locatorSeq,epoch=ws.auth.epoch;
    locators.value=null;error.value='';try{const res=await ws.verifiedFetch('/api/manage/collect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'telegram-locators',id:r.id})});
      const b=await res.json();if(rev!==ticket||seq!==locatorSeq||ws.auth.epoch!==epoch||!rowIs(r,'inbox'))return;if(!res.ok||!Array.isArray(b.locators))throw Error();
      locators.value={row:r,items:b.locators.filter(i=>typeof i.name==='string'&&typeof i.status==='string').slice(0,100),total:b.locators.length};checked.value=false;
    }catch{if(rev===ticket&&seq===locatorSeq&&active())error.value='未能核对定位信息。';}}
  // Match the Files list glyphs without fetching thumbnails for deleted objects.
  const binGlyph=(refresh=false,css='nf-glyph')=>h('svg',{class:css,'aria-hidden':'true',viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.7','stroke-linecap':'round','stroke-linejoin':'round'},[
    h('path',{d:refresh?'M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7':'M4 6h16M9 6V3h6v3m-9 1 1 12q0 2 2 2h6q2 0 2-2l1-12M10 10v7m4-7v7'})]);
  function binRow(r,t,valid){
    const folder=r.kind==='folder',name=r.name||r.folderPath||r.id;
    const family=kv?.fileIconFamily?.(name,'',folder)||(folder?'folder':'file');
    const icon=kv?.fileIconClass?.(name,'',folder)||'kv-file-icon kv-file-icon--'+family;
    const pending=r.processing||r.purging;
    const status=r.processing?(r.operation==='purge'?'永久删除待继续':r.operation==='restore'?'恢复待继续':'任务待继续'):r.purging?'永久删除中':'已回收';
    const path=r.folderPath||'根目录',size=!folder&&Number.isSafeInteger(r.size)&&r.size>=0?kv?.formatBytes?.(r.size):'';
    const remove=r.purging?'继续永久删除':'永久删除';
    return h('li',{class:'nf-bin-row',key:r.kind+':'+r.id},[
      h('span',{class:'nf-icon','data-family':family,'aria-hidden':'true'},[h('i',{class:icon})]),
      h('span',{class:'nf-identity'},[h('strong',{title:name},name),
        h('small',{title:path},[path,size].filter(Boolean).join(' · ')),
        h('small',{class:pending?'nf-bin-pending':'nf-bin-status'},status)]),
      group([r.processing?btn('继续该任务',()=>stage('resume',t,valid)):(!r.purging&&btn('恢复',()=>stage('restore',t,valid))),
        !r.processing&&btn(r.purging?remove:binGlyph(),()=>stage('purge',t,valid),{class:'nf-bin-remove','aria-label':remove,title:remove})])]);
  }
  function drawRow(r,k){const valid=()=>rowIs(r,k),t=listedTarget(r,k);
    const record=(key,label,sub,controls)=>appearance?appearance.row({r,k,key,label,sub,controls}):h('li',{key},[h('strong',label),message(sub),group(controls)]);
    const danger=inline?{class:'ns-danger-text'}:{};
    if(k==='shares'||k==='bundles')return record(t.key||t.slug,t.label,[(r.folderShare?'实时目录 · ':'')+(r.expired===true?'已到期':r.active===true?'分享中':'状态未返回'),r.passwordProtected?'需要口令':''].filter(Boolean).join(' · '),
      [h('a',{href:r.sharePath,target:'_blank',rel:'noopener noreferrer'},'查看分享'),qrButton('share',()=>r.sharePath,valid,'查看分享二维码'),btn('复制链接',()=>{if(valid())void copy(new URL(r.sharePath,location.origin).href);}),
        btn('编辑',()=>editListed(r,k)),
        btn('撤销分享',()=>stage(k==='shares'?'revoke-share':'revoke-bundle',t,valid))]);
    if(k==='links')return record(r.id,r.title,`${r.backend==='r2'?'私有 R2':'Telegram'} · ${r.folder_path||'根目录'} · ${r.revoked?'已撤销':r.target_lost?'目标不可用':Number(r.expires_at)<=Date.now()?'已到期':'收件中'}`,[
      btn('查看投递',e=>{if(valid())show('inbox',e,r.id);}),!r.revoked&&btn('撤销收件链接',()=>stage('collect-revoke',t,valid),danger)]);
    if(k==='inbox')return record(r.id,r.name,(entryNames[r.state]||'状态待核对')+(Number.isSafeInteger(r.bytes)&&r.bytes>=0?' · '+kv.formatBytes(r.bytes):''),[
      r.state==='received'&&btn('检查下载',()=>{if(valid())kv.scheduleDownload({url:location.origin+'/api/manage/collect?download='+encodeURIComponent(r.id),fileName:r.name,source:'direct',trackTransfer:true,telegram:r.storage==='telegram'});}),
      r.state==='received'&&btn('接收',()=>stage('collect-accept',t,valid)),['received','discard'].includes(r.state)&&btn('拒收或继续清理',()=>stage('collect-reject',t,valid),danger),
      r.storage==='telegram'&&r.state==='mp_open'&&btn('停止投递',()=>stage('collect-stop-telegram',t,valid),danger),
      r.storage==='telegram'&&['mp_open','mp_cleanup','tg_discard'].includes(r.state)&&btn('核对原频道定位',()=>getLocators(r))]);
    return binRow(r,t,valid);}
  function drawEditor(){const cfg=editor.value,k=cfg.kind,collect=k==='collect-create',editing=k.startsWith('edit-');return h('form',{class:'nf3-form',onSubmit:e=>{e.preventDefault();const fields={...form.value};if(editing){for(const key of ['title','description','slug','days','password'])if(!fields.dirty[key])delete fields[key];}stage(k,cfg.target,cfg.valid,fields);}},[
    h('h4',labels[k]),message(cfg.target.label),editing&&message('未改动的字段保持原设置；部分旧索引列表不返回原分享标题和说明。'),field(collect?'收件标题':'分享标题','title','text',{maxlength:collect?80:200,required:collect}),
    ...(collect?[h('div',{class:'nf3-field'},[h('span','收件存储'),group(['r2','telegram'].filter(s=>rs.backends?.[s]).map(s=>btn(s==='r2'?'私有 R2':'Telegram',()=>{form.value.storage=s;},{'aria-pressed':String(form.value.storage===s)})))]),
      field('可收文件数','maxFiles','number',{min:1,max:500}),field('单文件上限（MiB）','fileMiB','number',{min:1,max:2048}),field('总上限（MiB）','totalMiB','number',{min:1,max:4096})]
      :[field('说明','description','text',{maxlength:2000}),field(k==='edit-bundle'?'原合集短链名（不能直接改名）':'短链名（可选）','slug','text',{maxlength:64,autocomplete:'off',readonly:k==='edit-bundle'}),
        field(editing?'新口令（留空保留原设置）':'访问口令（可选）','password','password',{maxlength:200,autocomplete:'new-password'}),
        k==='share-folder'&&h('label',[h('input',{type:'checkbox',checked:form.value.recursive,onChange:e=>{form.value.recursive=e.target.checked;}}),' 包含子目录'])]),
    field(collect?'有效天数':editing?'有效天数（留空保留，0 为永久）':'有效天数（0 为永久）','days','number',{min:collect?1:0,max:collect?30:3650}),group([h('button',{type:'submit'},'核对并继续'),btn('取消',wipe)])]);}
  function shareSelected(e){const snapshot=files.selected();if(snapshot.length<2||snapshot.length>100||!snapshot.every(files.mayFile)||!show('bundles',e))return;
    edit('share-set',{keys:snapshot.map(r=>r.name),label:`选中的 ${snapshot.length} 个文件`},()=>snapshot.every(files.mayFile));}
  function tools(k){const current=files.folder(),selected=files.selected();
    const primary=inline?{class:'btn btn--primary ns-create'}:{};
    if(k==='shares'||k==='bundles')return group([
      k==='bundles'&&current&&files.mayFolder(current)&&btn('分享当前目录',e=>withFolder('share-folder',e),primary),selected.length>1&&btn(`分享所选 ${selected.length} 项`,()=>{
        const snapshot=selected.slice();edit('share-set',{keys:snapshot.map(r=>r.name),label:`选中的 ${snapshot.length} 个文件`},()=>snapshot.every(files.mayFile));})]);
    if(k==='links')return group([compose.value&&!files.mayFolder(files.folder())&&message('目标目录尚未核实，不会改用根目录。'),btn('新建收件链接',startCollect,{...primary,disabled:!rs.ready||!files.mayFolder(current)||!(rs.backends?.r2||rs.backends?.telegram)}),rs.ready&&!(rs.backends?.r2||rs.backends?.telegram)&&message('没有可用的收件存储。'),
      ...['r2','telegram'].filter(s=>rs.backends?.[s]&&rs.defaultStorage!==s).map(s=>btn('默认使用 '+(s==='r2'?'私有 R2':'Telegram'),()=>stage('collect-set-default-storage',{label:s},()=>rs.kind==='links'&&rs.backends?.[s],{storage:s}))),
      btn('核对并清理待处理项',()=>stage('collect-cleanup',{label:'已到期的待清理收件'},()=>rs.kind==='links'&&rs.ready),{disabled:!rs.ready})]);
    if(k==='inbox')return group([btn('返回收件链接',e=>show('links',e))]);
    return h('div',{class:'nf3-actions nf-bin-tools'},[btn('核对目录任务',async()=>{await refreshPanel();if(active()&&rs.kind==='trash'&&rs.ready&&rs.next===null&&!rs.error){writes.reconcileJobs(rs.rows);error.value='已核对回收站，未自动继续任务。';}},{'aria-label':'核对目录任务状态',disabled:rs.busy||as.busy>0}),
      current&&files.mayFolder(current)&&btn('回收当前目录',e=>withFolder('trash-folder',e)),
      btn(binGlyph(true),refreshPanel,{class:'nf-icon-control','aria-label':'刷新回收站',title:'刷新回收站','aria-busy':rs.busy,disabled:rs.busy||as.busy>0})]);}
  function undoButton(){
    const u=as.undo;
    return u&&btn('撤销回收：'+u.name,()=>stage('restore',u,()=>as.undo===u&&active()));
  }
  function trashDialog(id){
    const pending=as.confirmation,restore=pending?.kind==='restore';
    const danger=Boolean(pending&&!restore);
    const title=restore?(as.undo?.kind==='folder'?'恢复文件夹':'恢复文件'):danger?'移入回收站':titles.trash;
    const content=fileDialog({dialog,heading,id,title,subject:pending?.subject,close:dismiss,showClose:!pending,
      icon:restore?'fas fa-trash-arrow-up':'fas fa-trash-can',danger},[
      error.value&&message(error.value),
      as.busy>0&&message(`正在确认 ${as.busy} 项操作，请勿重复提交。`),
      !pending&&as.feedback&&message(as.feedback),
      fence.review&&btn('前往对应分享列表核对',()=>ws.navigate('shares',{shareTab:fence.review==='bundles'?'bundles':'files'})),
      as.needsReview&&message('未知结果不会重放。请先核对回收站和文件列表。'),
      pending?[
        message(restore?pending.warning:pending.kind==='trash-folder'?'文件夹及其全部内容将一起移入回收站。':'移入后，可在回收站中恢复此文件。'),
        dialogActions(dismiss,btn('确认：'+labels[pending.kind],()=>confirmTrash(pending),
          {class:danger?'btn btn--danger-solid':'btn btn--primary'}))
      ]:!as.busy&&h('div',{class:'nf-trash-result'},[
        !as.needsReview&&undoButton(),
        btn(as.needsReview?'前往回收站核对':'前往回收站',e=>visit('trash',e),{class:'btn btn--primary'})
      ])
    ]);
    return !pending&&receiptEdge.value?Vue.cloneVNode(content,{'data-nf-receipt':receiptEdge.value}):content;
  }
  function render(){if(!panel.value||!active())return null;const k=panel.value,l=locators.value;
    const binRows=k==='trash'&&bin();
    const animated=binRows||appearance&&rs.rows.length<=40,rowsTag=animated?Vue.TransitionGroup:'ul';
    const local=embedded(k),contextual=!local,id=inline?'nshare-panel-heading':local?'nf-bin-heading':'nf3-heading';
    if(contextual&&k==='trash')return trashDialog(id);
    return h(local?'section':'dialog',local?{class:inline?'nshare-panel':'nshare-panel nf-bin-panel','aria-labelledby':id}:{ref:dialog,class:'nf3-dialog','data-share-surface':'context','aria-labelledby':id,onCancel:e=>{e.preventDefault();dismiss();}},[
      h('div',{class:'nf3-head'},[h('h3',{id,ref:heading,tabindex:-1},titles[k]),!local&&btn('关闭',dismiss,{'aria-label':'关闭文件工具'})]),
      as.busy>0&&message(`正在确认 ${as.busy} 项操作，请勿重复提交。`),error.value&&message(error.value),as.feedback&&message(as.feedback),
      (as.needsReview||fence.review)&&h('div',{class:'nf3-confirm'},[message('未知结果不会重放。先刷新并核对实际列表，再决定下一步。'),
        fence.review&&(!inline||k!==fence.review)?btn('前往对应分享列表核对',()=>ws.navigate('shares',{shareTab:fence.review==='bundles'?'bundles':'files'})):
          group([btn('重新读取并核对',async()=>{const rev=ticket;await refreshPanel();await files.refresh();reloaded.value=rev===ticket&&rs.ready&&!rs.error;}),reloaded.value&&btn('我已核对列表',()=>{writes.reviewed(k);reloaded.value=false;})])]),
      as.confirmation ? h('div',{class:'nf3-confirm','data-destructive':/^(?:revoke|collect-revoke|collect-reject|collect-stop)/.test(as.confirmation.kind)?'':undefined},[h('h4',labels[as.confirmation.kind]),h('strong',as.confirmation.subject),message(as.confirmation.warning),group([btn('取消',writes.discard),btn('确认：'+labels[as.confirmation.kind],()=>writes.confirm(),{class:as.confirmation.kind==='purge'?'btn btn--danger-solid':'btn btn--primary'})])]) :
        editor.value ? drawEditor() : h('div',[as.secret&&h('div',{class:'nf3-confirm'},[message('仅此一次：保存后再关闭。'),h('input',{value:as.secret,readonly:true,'aria-label':'一次性收件链接',autocomplete:'off',spellcheck:false}),btn('复制收件链接',()=>copy(as.secret)),qrButton('collect',()=>as.secret,()=>panel.value==='links'&&Boolean(as.secret),'显示本次收件码'),btn('已保存，清除显示',()=>{writes.hide();wipe();})]),
          as.link&&group([h('a',{href:as.link,target:'_blank',rel:'noopener noreferrer'},'打开已确认分享'),btn('复制已确认分享',()=>copy(as.link)),qrButton('share',()=>as.link,()=>Boolean(as.link),'显示本次分享码')]),
          qr.value&&h('figure',{class:'nf3-qr'},[h('svg',{viewBox:`0 0 ${qr.value.size} ${qr.value.size}`,role:'img','aria-label':qr.value.label,'shape-rendering':'crispEdges'},[
            h('rect',{width:qr.value.size,height:qr.value.size,fill:'#fff'}),h('path',{d:qr.value.path,fill:'#111'})]),
            h('figcaption',qr.value.label+' · 仅在本机生成'),btn('隐藏二维码',()=>{qr.value=null;})]),
          !contextual&&summary(k),k==='trash'&&undoButton(),contextual?btn('前往分享管理',e=>visit(k,e)):tools(k),
          l&&k==='inbox'&&h('div',{class:'nf3-confirm'},[message(`原频道定位 ${l.total} 条，最多显示前 100 条。`),...l.items.map(i=>h('p',i.name+' · '+i.status)),
            ['mp_cleanup','tg_discard'].includes(l.row.state)&&h('label',[h('input',{type:'checkbox',checked:checked.value,onChange:e=>{checked.value=e.target.checked;}}),' 我已在原频道核对并删除残留']),
            checked.value&&btn('登记人工核对',()=>stage('collect-confirm-telegram-cleanup',listedTarget(l.row,k),()=>rowIs(l.row,k)&&locators.value===l,{attested:true})),btn('隐藏定位信息',()=>{locators.value=null;checked.value=false;})]),
          rs.error&&group([message(rs.error),btn('重试读取',reader.retry)]),rs.busy&&!(binRows&&rs.ready)&&(appearance&&!rs.ready?appearance.displayState(k,'loading'):message('正在读取此面板…')),
          rs.ready&&!filtered.value.length&&!rs.error&&(appearance?appearance.displayState(k,rs.rows.length?'filter':'empty'):k==='trash'?h('div',{class:'nv-empty',role:'status'},[binGlyph(false,'nv-empty-mark'),h('span','没有可显示的记录。')]):message('没有可显示的记录。')),
          !contextual&&(filtered.value.length>0||binRows&&rs.ready)&&h(rowsTag,{...(binRows?{
            name:'nf-bin',tag:'ul',inert:rs.busy||!!rs.error||undefined,
            onBeforeLeave:el=>{el.inert=true;el.style.top=el.offsetTop+'px';}
          }:animated?{name:'list',tag:'ul'}:{}),class:k==='trash'?'nf3-rows nf-file-rows':'nf3-rows','aria-label':titles[k]+'列表'},animated?{default:()=>filtered.value.slice(0,limit.value).map(r=>drawRow(r,k))}:filtered.value.slice(0,limit.value).map(r=>drawRow(r,k))),group([filtered.value.length>limit.value&&btn('显示更多',()=>{limit.value+=30;}),rs.next!==null&&btn('读取下一批',reader.next,{disabled:rs.busy})])])]);}
  // The toolbar only needs to know whether there are records to filter.
  function listDisplay(){const ok=inline&&active(),locked=Boolean(!ok||editor.value||as.confirmation||as.busy||as.secret||as.link);
    return {locked,canRefresh:!locked&&!rs.busy&&Boolean(panel.value),busy:ok&&rs.busy,
      hasRows:ok&&rs.ready&&!rs.error&&['shares','bundles'].includes(rs.kind)&&rs.rows.length>0};}
  function refreshCurrent(){if(listDisplay().canRefresh){qr.value=null;return refreshPanel();}}
  const binResult=()=>rs.error?'error':rs.kind==='trash'&&rs.ready?'ready':'pending';
  return {binResult,listDisplay,refreshCurrent,show,visit,render,shareFile,trashFile,shareSelected,trashFolder:e=>withFolder('trash-folder',e),shareFolder:e=>withFolder('share-folder',e),fence,canCopy:()=>!as.busy&&!as.needsReview&&!fence.busy&&!fence.review};
}
