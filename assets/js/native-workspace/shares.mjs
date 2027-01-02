// @ts-check
import {watchPanel,watchTabs} from './panel-motion.mjs';
import {useNativeFileTools} from './files3-tools-view.mjs';
import {isFolderPath} from './files2-controller.mjs';

const tabs={files:'文件分享',bundles:'合集分享',collect:'收文件'};
const safePath=p=>isFolderPath(p)&&p.length<=512;
const strokes={
  more:'M5 12h.5m6.25 0h.5m6.25 0h.5',
  plus:'M12 5v14M5 12h14',
  search:'M20 20l-5-5M10.5 3.5a7 7 0 1 0 0 14a7 7 0 1 0 0-14',
  refresh:'M20.5 9a8.5 8.5 0 0 0-15-3L3 8.5M3 3v5.5h5.5M3.5 15a8.5 8.5 0 0 0 15 3l2.5-2.5M21 21v-5.5h-5.5',
  open:'M13 4h7v7m0-7-9 9m-1-7H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5',
  copy:'M10 15h-2a4 4 0 0 1 0-8h4m1 2h3a4 4 0 0 1 0 8h-4m-4-5h8',
  edit:'m4 16-.9 4.9 4.9-.9L20.3 7.7a2.6 2.6 0 0 0-3.7-3.7L4 16zm10.5-10.5 3.7 3.7',
  qr:'M3 3h6v6H3zm12 0h6v6h-6zM3 15h6v6H3zm9-3h3v3h-3zm6 0h3v3m-9 3h3v3m3-3h3v3',
  revoke:'M9 3h6m-12 4h18m-15 0 1 13h10l1-13m-8 4v6m4-6v6',
  stack:'m3 7 9-4 9 4-9 4-9-4zm0 5 9 4 9-4m-18 5 9 4 9-4',
  inbox:'m3 13 3-8h12l3 8v6H3v-6zm0 0h5l2 3h4l2-3h5',
  folder:'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
  lock:'M6 10h12v10H6zm2 0V7a4 4 0 0 1 8 0v3',
};
const filters={all:'全部',active:'生效中',expired:'已过期',password:'密码保护'};
const providers={r2:'R2',telegram:'Telegram',s3:'S3',webdav:'WebDAV',github:'GitHub',discord:'Discord',huggingface:'Hugging Face'};
const iconLabel={'编辑':'edit','复制链接':'copy','查看分享二维码':'qr','查看分享':'open','撤销分享':'revoke'};
const secondaryGlyphs=new Set(['open','qr','revoke']);
const shortAction={copy:'复制',edit:'编辑',qr:'二维码',open:'查看',revoke:'撤销'};
const nonnegative=n=>Number.isSafeInteger(n)&&n>=0;
const expiry=n=>{if(n===0)return '永久有效';if(!nonnegative(n))return '';const d=new Date(n);return Number.isFinite(d.getTime())?'有效至 '+d.toLocaleDateString('zh-CN'):'';};
/** Presentation-only filtering of a verified, already loaded share list. Never fetch another section, calculate server totals or derive a capability. */
export function filterShareDisplay(rows,kind,input,status){
  if(!['shares','bundles'].includes(kind))return rows;
  const q=String(input||'').trim().toLowerCase();
  return rows.filter(r=>(kind!=='shares'||status==='all'||(status==='password'?r.passwordProtected===true:status==='active'?r.active===true:status==='expired'&&r.expired===true))&&
    (!q||(kind==='shares'?[r.fileName,r.shareSlug]:[r.folderPath,r.title,r.slug]).some(v=>typeof v==='string'&&v.toLowerCase().includes(q))));
}
/** Primary Shares content. It uses the established share/Collect reader, command confirmations and local QR encoder.
 * No new app, nested page chrome or mounted legacy template. The only automatic reads belong to the selected tab. */
export const SharesView={name:'SharesView',props:{workspace:{type:Object,required:true}},setup({workspace:ws}){
  const {h,ref,shallowRef,computed,watch,nextTick,onBeforeUnmount,Transition}=/** @type {any} */(globalThis).Vue;
  const active=()=>ws.auth.status==='admin'&&ws.route.section==='shares'&&!ws.auth.covered&&!ws.auth.checking;
  const tab=()=>Object.hasOwn(tabs,ws.route.shareTab)?ws.route.shareTab:'files';
  // Never normalize a missing/malformed explicit destination into a writable root.
  const folder=()=>typeof ws.route.path==='string'?ws.route.path:ws.route.path==null?'':'/';
  const paths=shallowRef(new Set()),status=ref('idle'),pick=ref(false),term=ref(''),cap=ref(40);
  const search=ref(''),filter=ref('all'),searchInput=ref(null),searchFocused=ref(false),folderToggle=ref(null),folderList=ref(null);
  const retainTools=ref(false);
  const compact=globalThis.matchMedia('(max-width:680px)'),narrow=ref(compact.matches),expanded=shallowRef(null);
  let resizeRevision=0;
  const resize=()=>{
    const revision=++resizeRevision,control=document.activeElement,next=compact.matches;
    const row=control?.matches('.nshare .ns-row-actions .ns-iconbtn')?control.closest('.ns-row'):null;
    const name=row&&control.getAttribute('aria-label'),epoch=ws.auth.epoch,shareTab=tab(),path=folder();
    narrow.value=next;expanded.value=null;
    if(!row||!name||!active())return;
    // An action that moved into More has no visible equivalent until disclosed.
    // When the More trigger itself disappears, the first revealed action is its replacement.
    const targetName=next&&secondaryGlyphs.has(iconLabel[name])?'更多操作':
      !next&&name==='更多操作'?'查看分享':name;
    void nextTick(()=>{
      if(revision!==resizeRevision||!active()||narrow.value!==next||ws.auth.epoch!==epoch||tab()!==shareTab||folder()!==path||
        !row.isConnected||row.closest('[hidden],[inert]')||
        (document.activeElement!==control&&document.activeElement!==document.body))return;
      const target=Array.from(row.querySelectorAll('.ns-row-actions .ns-iconbtn')).find(el=>
        el.getAttribute('aria-label')===targetName&&!el.matches(':disabled')&&
        !el.closest('[hidden],[inert]')&&el.getClientRects().length);
      if(target instanceof HTMLElement&&target!==document.activeElement)target.focus({preventScroll:true});
    });
  };
  compact.addEventListener('change',resize);
  onBeforeUnmount(()=>{resizeRevision++;compact.removeEventListener('change',resize);});
  watch(()=>[active(),tab(),folder(),search.value,filter.value,ws.auth.epoch],()=>{expanded.value=null;},{flush:'sync'});
  const tabTrack=ref(null);
  watchTabs(watch,tabTrack,()=>active()?tab():null);
  watchPanel(watch,()=>active()?tab()+':'+filter.value:null,'.nshare > [role=tabpanel]:not([hidden])');
  let job=null,alive=true;const abort=()=>{job?.abort();job=null;paths.value=new Set();status.value='idle';};
  const folderKnown=p=>active()&&status.value==='ready'&&p===folder()&&paths.value.has(p);
  const needsTree=()=>active()&&(tab()==='collect'||(tab()==='bundles'&&(pick.value||folder()!=='')));
  async function loadFolders(){
    if(!needsTree()||job)return;const own=job=new AbortController(),epoch=ws.auth.epoch;
    const same=()=>alive&&active()&&job===own&&epoch===ws.auth.epoch&&needsTree();status.value='loading';
    try{const r=await ws.verifiedFetch('/api/manage/folders',{signal:own.signal,headers:{Accept:'application/json'}});
      if(!r.ok)throw Error();const b=await r.json();if(!same())return;if(b.success!==true||!Array.isArray(b.folders))throw Error();
      // Render only a bounded slice even when the existing folder catalog is large.
      const set=new Set(['']);for(const f of b.folders)if(typeof f?.path==='string'&&f.path&&safePath(f.path))set.add(f.path);
      paths.value=set;status.value='ready';
    }catch{if(same()){paths.value=new Set();status.value='error';}}finally{if(job===own)job=null;}
  }
  watch(()=>[ws.route.section,ws.route.shareTab,ws.auth.epoch,ws.auth.status,ws.auth.checking,ws.auth.covered],()=>{
    abort();pick.value=searchFocused.value=retainTools.value=false;term.value=search.value='';filter.value='all';cap.value=40;
  },{flush:'sync'});
  watch(()=>[needsTree(),ws.auth.epoch,tab()],()=>{
    // A dismissed picker must not strand a future open in the loading state.
    if(!needsTree()){if(status.value==='loading')abort();return;}
    if(status.value==='idle')void loadFolders();
  },{immediate:true,flush:'post'});
  const list=computed(()=>{const q=term.value.toLowerCase(),out=[];for(const p of paths.value){if(!q||p.toLowerCase().includes(q)){out.push(p);if(out.length>cap.value)break;}}return out;});
  const kv=/** @type {any} */(globalThis).KVault;
  const ico=key=>h('svg',{class:'ns-ico',viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},[h('path',{d:strokes[key]})]);
  const chip=(text,kind='')=>text&&h('span',{class:['ns-badge',kind&&'ns-badge--'+kind]},text);
  const byStatus=r=>r.expired===true?'已过期':r.active===true?'生效中':'状态未返回';
  function row({r,k,label,sub,controls,key}){
    const file=k==='shares',bundle=k==='bundles',link=k==='links',folderShare=bundle&&r.folderShare;
    const title=file?r.fileName||'未命名文件':bundle?(folderShare?r.folderPath||r.title:r.title)||'文件合集':label;
    const media=file||k==='inbox',fIcon=media&&kv?.fileIconClass?.(r.fileName||r.name||'',r.fileType||'',false);
    const icon=fIcon?h('i',{class:fIcon}):ico(folderShare?'folder':bundle?'stack':'inbox');
    const meta=file?[r.shareSlug?'/s/'+r.shareSlug:'自动短链',nonnegative(r.fileSize)?kv?.formatBytes?.(r.fileSize):'',expiry(r.shareExpiresAt),providers[r.storageType]||'']:
      bundle?[nonnegative(r.fileCount)?r.fileCount+' 个文件':'',expiry(r.expiresAt),nonnegative(r.missingCount)&&r.missingCount>0?'有 '+r.missingCount+' 个成员未找到':'']:
      link?[r.folder_path||'根目录',!r.revoked&&r.expires_at>0?expiry(r.expires_at):'']:
      [sub];
    const linkStatus=link&&(r.revoked?'已撤销':r.target_lost?'目标不可用':!nonnegative(r.expires_at)||r.expires_at===0?'状态未返回':r.expires_at<=Date.now()?'已到期':'收件中');
    const badges=file||bundle?[folderShare&&chip('实时'),r.passwordProtected===true&&chip([ico('lock'),'密码'],'lock'),byStatus(r)!=='生效中'&&chip(byStatus(r),'warn')]:link?[chip(linkStatus,linkStatus==='收件中'?'':'warn')]:[];
    const nameTag=file?r.shareTitle:folderShare?r.title:'';
    // Only presentation changes: exact handlers, disabled state, href and protections remain owned by the original controls.
    const compactActions=narrow.value&&(file||bundle),open=expanded.value===r;
    const rendered=[],secondary=[];
    for(const node of controls.filter(Boolean)){
      const action=node.children,glyph=iconLabel[action];
      if(!glyph){rendered.push(node);continue;}
      const group=compactActions&&secondaryGlyphs.has(glyph)?secondary:rendered;
      group.push(h(node.type,{...node.props,key:glyph,class:['ns-iconbtn',glyph==='revoke'&&'is-danger',glyph==='copy'&&'ns-copy'],
        'aria-label':action,title:action},[ico(glyph),compactActions&&shortAction[glyph]]));
    }
    if(compactActions){
      rendered.push(h('button',{key:'more',type:'button',class:'ns-iconbtn ns-more','aria-label':'更多操作','aria-expanded':open,
        onClick:()=>{expanded.value=open?null:r;}},[ico('more'),'更多']));
      // Reuse the picker’s reversible disclosure; a closing row goes inert immediately.
      rendered.push(h('div',{key:'secondary',class:'collapse ns-picker-fold',inert:!open||undefined},[
        h(Transition,{name:'ns-picker'},()=>open?h('div',{class:'collapse__inner ns-secondary'},secondary):null)
      ]));
    }
    const escape=e=>{
      if(e.key!=='Escape'||!open||e.isComposing)return;
      e.preventDefault();e.stopPropagation();expanded.value=null;
      e.currentTarget.querySelector('.ns-more')?.focus({preventScroll:true});
    };
    return h('li',{class:['ns-row',link&&'ns-collect-row',(r.expired===true||link&&r.revoked)&&'is-muted'],key},[
      h('div',{class:'ns-main'},[h('span',{class:['ns-file-icon',folderShare&&'is-folder'],'aria-hidden':'true'},[icon]),h('div',{class:'ns-body'},[
        h('div',{class:'ns-name-line'},[h('strong',{class:'ns-name',title},title),nameTag&&nameTag!==title&&h('span',{class:'ns-tag',title:nameTag},nameTag)]),
        h('div',{class:'ns-meta'},[...meta.filter(Boolean).map((v,i)=>h('span',{class:['ns-meta-piece',file&&i===0&&'ns-slug']},v)),...badges])])]),
      h('div',{class:['ns-row-actions',compactActions&&'ns-compact'],onKeydown:open?escape:undefined,role:'group','aria-label':'行操作'},rendered)]);
  }
  // Static line art, never a thumbnail or an external share URL.
  const documentMark=()=>h('svg',{class:'ns-ico',viewBox:'0 0 32 32','aria-hidden':'true',focusable:'false'},[
    h('path',{d:'M11 27H7.5A3.5 3.5 0 0 1 4 23.5v-17A3.5 3.5 0 0 1 7.5 3H17l7 7v3M17 3v5a2 2 0 0 0 2 2h5M9 13h7M9 18h3'}),
    h('path',{d:'M17 21l-1.5 1.5a4 4 0 0 0 5.7 5.7l2-2m-2.3-8.4 2-2a4 4 0 0 1 5.7 5.7L27 23m-8.5 2.5 7-7'})
  ]);
  function displayState(k,type){
    if(type==='loading')return h('div',{class:'ns-empty is-loading',role:'status'},[
      h('span',{class:'spinner-ring','aria-hidden':'true'}),h('strong','正在加载…')]);
    const noMatch=type==='filter',bundle=k==='bundles';
    const [title,hint]=noMatch?['没有匹配的分享','试试其他关键词，或清除筛选。']:({
      shares:['暂无文件分享','在文件的「···」菜单里选择「分享文件」，即可创建链接。'],
      bundles:['暂无合集或目录分享','选择多个文件创建合集，或在上方选择要分享的目录。'],
      links:['还没有收件链接','新建链接后，其他人就能向你提交文件。'],
      inbox:['暂无投递记录','收到的文件会显示在这里，检查后再接收。']
    })[k];
    return h('div',{class:['ns-empty',noMatch?'is-filter':'is-blank'],role:'status'},[
      h('span',{class:'ns-empty-mark','aria-hidden':'true'},[noMatch?ico('search'):k==='shares'?documentMark():ico(bundle?'stack':'inbox')]),
      h('strong',title),h('span',{class:'ns-empty-hint'},hint),
      noMatch?btn('清除筛选',()=>{
        search.value='';filter.value='all';searchInput.value?.focus({preventScroll:true});
      }):(k==='shares'||bundle)&&createLink(bundle?'选择多个文件':'选择文件')
    ]);
  }
  const appearance={row,displayState,collectDestination:folders,filterRows:(rows,k)=>filterShareDisplay(rows,k,search.value,filter.value)};
  const tools=useNativeFileTools(ws,{mayFile:()=>false,selected:()=>[],folder,mayFolder:folderKnown,
    refresh:async()=>{},committed:()=>{},appearance},'shares');
  onBeforeUnmount(()=>{alive=false;abort();});
  const btn=(label,click,extra={})=>h('button',{type:'button',onClick:click,...extra},label);
  const go=(section,patch)=>{if(active())ws.navigate(section,patch);};
  const jump=(label,section,patch,other={})=>h('a',{...other,href:ws.href(section,patch),onClick:e=>{
    if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();go(section,patch);
  }},label);
  function createLink(label){
    const hasDirectory=tab()==='bundles'&&folder()!==''&&folderKnown(folder());
    return jump([ico('plus'),h('span',label)],'files',
      {path:'',q:'',category:'',scope:'folder',favorite:false,storage:'',tool:''},
      {class:['btn ns-create',hasDirectory?'ns-create--secondary':'btn--primary'],title:'前往文件选择'});
  }
  function closePicker(){
    pick.value=false;term.value='';cap.value=40;folderToggle.value?.focus({preventScroll:true});
  }
  function picked(p){
    if(!pick.value||!active()||status.value!=='ready'||!paths.value.has(p))return;
    closePicker();go('shares',{shareTab:tab(),path:p,collectDraft:false});
  }
  /** @param {MouseEvent} event */
  function revealFolders(event){
    const first=cap.value,origin=event.currentTarget,grid=folderList.value;
    const keyboard=event.detail===0&&document.activeElement===origin;
    cap.value+=40;
    if(!keyboard||!grid)return;
    void nextTick(()=>{
      if(folderList.value!==grid||!grid.isConnected||grid.closest('[inert]')||
        (document.activeElement!==origin&&document.activeElement!==document.body))return;
      const target=grid.children[first];
      if(target instanceof HTMLButtonElement)target.focus();
    });
  }
  function picker(p){
    return h('div',{class:'collapse__inner'},[
      h('div',{class:'nshare-picker',id:'ns-folders',onKeydown:e=>{
        if(e.key==='Escape'&&!e.isComposing){e.preventDefault();e.stopPropagation();closePicker();}
      }},[
        h('input',{type:'search','aria-label':'筛选目标目录',placeholder:'输入目录名',value:term.value,onInput:e=>{term.value=e.target.value;cap.value=40;}}),
        status.value==='loading'&&h('p',{role:'status'},'正在读取目录…'),
        status.value==='ready'&&!list.value.length&&h('p',{role:'status'},'没有匹配的目录。'),
        h('div',{class:'nf3-actions',ref:folderList},list.value.slice(0,cap.value).map(x=>btn(x||'根目录',()=>picked(x),{key:x,'aria-pressed':String(x===p)}))),
        list.value.length>cap.value&&btn('显示更多目录',revealFolders)
      ])
    ]);
  }
  /** @param {{create:()=>void,disabled:boolean,notice:string}} [collect] */
  function folders(collect){
    const p=folder(),label=collect?'收件目标目录':'实时分享目录';
    return h('section',{class:['nshare-destination',collect&&'ns-collect-create'],'aria-label':label},[
      h('div',{class:'nf3-actions'},[
        collect&&h('span',{class:'ns-file-icon','aria-hidden':'true'},[ico('folder')]),
        h('strong',{class:'ns-destination-label'},label),
        h('span',{class:'ns-destination-path',title:p||'根目录'},p||'根目录'),
        btn(pick.value?'收起目录':'选择目录',()=>{if(pick.value)closePicker();else pick.value=true;},{
          class:'ns-folder-toggle',ref:folderToggle,'aria-expanded':String(pick.value),'aria-controls':pick.value?'ns-folders':undefined
        })
      ]),
      status.value==='error'&&h('p',{role:'status'},['目录未能读取。不会改为写入根目录。 ',btn('重读目录',loadFolders)]),
      status.value==='ready'&&!paths.value.has(p)&&h('p',{role:'status'},'此目录不存在或无法核实，请重新选择。'),
      // Keep only the grid track mounted so rapid reversals retain their height.
      h('div',{class:'collapse ns-picker-fold',inert:!pick.value||undefined},[
        h(Transition,{name:'ns-picker'},()=>pick.value?picker(p):null)
      ]),
      collect?.notice&&h('p',{role:'status'},collect.notice),
      collect&&btn([ico('plus'),h('span','新建收件链接')],()=>{
        if(pick.value)closePicker();
        collect.create();
      },{class:'btn btn--primary ns-create',disabled:collect.disabled})
    ]);
  }
  function tabBar(current){
    return h('div',{class:'ns-toolbar'},[
      h('div',{ref:tabTrack,class:'kv-segment kv-segment--scroll ns-tabs',role:'tablist','data-kv-tabkeys':'','aria-label':'分享类型'},
        Object.entries(tabs).map(([key,title])=>jump([h('span',title)],'shares',
          {shareTab:key,path:current===key?folder():'',collectDraft:false},{
            key,id:'nshare-tab-'+key,class:'kv-segment__item',role:'tab','aria-selected':String(current===key),
            'aria-controls':'nshare-page-'+key,tabindex:current===key?0:-1,
            onKeydown:e=>{if(e.key===' '&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){e.preventDefault();e.currentTarget.click();}}
          })))
    ]);
  }
  function searchTools(bundle,locked){
    const ph=bundle?'搜索目录路径、标题或短链':'搜索文件名或短链';
    return h('div',{class:'ns-tools'},[
      h('label',{class:'ns-search'},[ico('search'),h('input',{
        ref:searchInput,type:'search',placeholder:ph,'aria-label':ph,disabled:locked,value:search.value,
        onInput:e=>{search.value=e.target.value;},onFocus:()=>{searchFocused.value=true;},onBlur:()=>{searchFocused.value=false;}
      })]),
      !bundle&&h('div',{class:'kv-segment kv-segment--scroll ns-filters',role:'group','aria-label':'按分享状态筛选'},
        Object.entries(filters).map(([id,label])=>btn([h('span',label)],()=>{filter.value=id;},{
          key:id,class:'kv-segment__item',disabled:locked,'aria-pressed':String(filter.value===id)
        })))
    ]);
  }
  async function refresh(){
    const state=tools.listDisplay();
    if(!state.canRefresh)return;
    // Keep the controls in place during a refresh, never the previous records.
    expanded.value=null;retainTools.value=state.hasRows;
    try{await tools.refreshCurrent();}finally{retainTools.value=false;}
  }
  return ()=>{
    if(!active())return h('section',{class:'nshare','aria-label':'分享'},[h('h2','分享'),h('p','请先验证管理员身份。')]);
    const k=tab(),state=tools.listDisplay(),bundle=k==='bundles',collect=k==='collect';
    const hasList=state.hasRows||retainTools.value;
    const showTools=!collect&&(hasList||searchFocused.value||search.value!==''||filter.value!=='all');
    return h('article',{class:'nshare','data-tab':k,'aria-labelledby':'nshare-title'},[
      h('header',{class:'ns-bar'},[
        h('h1',{id:'nshare-title'},'分享管理'),
        h('div',{class:'ns-bar-actions'},[
          btn(ico('refresh'),refresh,{class:'ns-iconbtn ns-refresh','aria-label':'刷新分享列表',title:'刷新分享列表','aria-busy':String(state.busy),disabled:!state.canRefresh}),
          !collect&&hasList&&!state.locked&&createLink(bundle?'新建合集':'新建分享')
        ])
      ]),
      tabBar(k),
      showTools&&searchTools(bundle,state.locked),
      ...Object.keys(tabs).map(key=>h('section',{key,id:'nshare-page-'+key,role:'tabpanel','aria-labelledby':'nshare-tab-'+key,hidden:k!==key},k===key?[
        bundle?folders():null,
        tools.render()
      ]:[])),
    ]);
  };
}};
export const ShareView=SharesView;
