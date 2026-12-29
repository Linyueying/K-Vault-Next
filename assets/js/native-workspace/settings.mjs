// @ts-check
import {watchPanel} from './panel-motion.mjs';
// Auth, history, the document, and the sole root app belong to the workspace.
import {ConsistencySettings,takeCheck} from './settings-consistency.mjs';
import {takePublication} from './settings-advanced-model.mjs';
import {AdvancedSettings} from './settings-advanced.mjs';
import {GROUPS, NODE_LABELS, cardOf, groupOf, changes, canRestore, optionsFor, createSettingsStore} from './settings-model.mjs';

// Small standalone shapes, not icon fonts. Labels remain the accessible names.
const groupMarks = {
  device:'M8 2.5h8a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2ZM10 18.5h4',
  storage:'M7 18H6a4.5 4.5 0 0 1-.6-9A7 7 0 0 1 19 8a5 5 0 0 1-.5 10H17M12 21V10m-4 4 4-4 4 4',
  security:'M12 2 3.5 5v6c0 5 4.5 9 8.5 11 4-2 8.5-6 8.5-11V5zM8 12l2.5 2.5L16 9',
  services:'M9 14a4.5 4.5 0 0 0 6.4 0l4-4a4.5 4.5 0 0 0-6.4-6.4l-2 2M15 10a4.5 4.5 0 0 0-6.4 0l-4 4A4.5 4.5 0 0 0 11 20.4l2-2',
  site:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18M9 9v11M6 6.5h.2',
  maintenance:'M2 12h5l3-8 4 16 3-8h5',
};
const LOCAL = [
  ['overflowFallback','文件过大时改用备用节点','仅管理员可用。文件超过所选节点的单文件大小上限时，尝试改用能容纳该文件的备用节点。不会因空间不足或网络故障切换。'],
  ['liveEngine','界面动效','关闭可减少界面动效；同时尊重系统的减少动态效果设置。'],
];
function enabledNodes(ws) {
  const bootstrap=ws.auth.session?.auth?.uploadBootstrap;
  if(bootstrap?.version!==1 || bootstrap.status!==200) return [];
  return Object.keys(NODE_LABELS).filter(k=>bootstrap.storage?.[k]?.configured===true);
}
function valueText(f,x,meta) {
  if(f.type==='bool') return x ? '开启' : '关闭';
  if(f.type==='tools') return '停用 '+x.length+' 项';
  if(f.type==='select') return optionsFor(f,meta)[x] || x;
  if(f.type==='origins') return x.split('\n').filter(Boolean).length+' 个来源';
  return String(x).trim() || '部署默认值';
}
export const SettingsView={
  name:'SettingsView',props:{workspace:{type:Object,required:true}},
  setup(props,{slots}) {
    const {h,reactive,ref,watch,nextTick,onMounted,onBeforeUnmount,resolveDirective,withDirectives}=globalThis.Vue;
    const choice=globalThis.KVaultControls && resolveDirective('product-choice'),area=ref(null);
    const ws=props.workspace;
    watchPanel(watch,()=>ws.route.section==='settings'&&!ws.auth.covered?ws.route.group||'overview':null,'.native-settings .ns-pane');
    const store=createSettingsStore(ws,reactive), local=reactive(/** @type {{theme?:string,storageMode?:string,liveEngine?:boolean,overflowFallback?:boolean}} */ ({})), note=ref(''),copied=ref(/** @type {''|{key:string,message:string}|null} */ ('')), heading=ref(null),inspection=ref(null),publication=ref(null);
    const prefs=()=>globalThis.KVaultDevicePrefs, theme=()=>globalThis.ThemeManager;
    const canEditLocal=key=>ws.auth.status==='admin'||['theme','liveEngine','storageMode'].includes(key);
    const refreshLocal=()=>{
      local.theme=theme()?.getTheme?.() || 'light';
      local.storageMode=prefs()?.get('storageMode') || '';
      for(const [k] of LOCAL) if(canEditLocal(k)) local[k]=prefs()?.get(k)!=='0';
    };
    // A top-layer choice must not survive navigation or the foreground admission cover.
    const closeChoices=()=>{for(const el of area.value?.querySelectorAll?.('.kv-choice-panel')||[])if(el.matches(':popover-open'))el.hidePopover();};
    watch(()=>[ws.route.section,ws.route.group,ws.auth.epoch,ws.auth.status,ws.auth.covered],closeChoices,{flush:'sync'});
    const refreshEvent=()=>{ if(ws.route.section==='settings' && ws.route.group==='device') refreshLocal(); };
    onMounted(()=>{ for(const name of ['kvault:device-preference','theme:change','storage']) window.addEventListener(name,refreshEvent); });
    onBeforeUnmount(()=>{ closeChoices();store.dispose();for(const name of ['kvault:device-preference','theme:change','storage']) window.removeEventListener(name,refreshEvent); });
    watch(()=>[ws.route.section,ws.route.group,ws.auth.status,ws.auth.epoch,ws.auth.checking],([section,id],old)=>{
      copied.value='';
      if(section==='settings' && id==='maintenance' && ws.auth.status==='admin'){
        const seed=takeCheck(ws);if(seed)inspection.value={epoch:ws.auth.epoch,target:seed};
        if(inspection.value?.epoch!==ws.auth.epoch)inspection.value=null;
      }else inspection.value=null;
      // A File-row handoff opens an inspector, not the other maintenance or settings APIs.
      if(section==='settings' && id==='site' && ws.auth.status==='admin'){
        const selected=takePublication(ws);if(selected)publication.value={epoch:ws.auth.epoch,target:selected};
        if(publication.value?.epoch!==ws.auth.epoch)publication.value=null;
      }else publication.value=null;
      if(!inspection.value&&!publication.value)void store.sync();
      if(section==='settings' && id==='device') {refreshLocal();note.value='';}
      if(section==='settings' && old?.[0]===section && id!==old[1]) {
        void nextTick(()=>{if(ws.route.section===section && ws.route.group===id) heading.value?.focus({preventScroll:true});});
      }
    },{immediate:true});

    const title=(s)=>h('h2',{class:'ns-title',ref:heading,tabindex:-1},s);
    const action=(label,fn,attrs={})=>h('button',{type:'button',class:'ns-btn',onClick:fn,...attrs},label);
    const link=(id,children,attrs={})=>h('a',{
      href:ws.href('settings',{group:id}),...attrs,
      onClick:e=>{ if(e.defaultPrevented||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
        e.preventDefault();ws.navigate('settings',{group:id}); },
    },children);
    const head=(label,back=false)=>h('header',{class:'ns-head'},[
      back?link('','‹ 全部设置',{class:'ns-back',title:'返回全部设置'}):null,
      h('div',{class:'ns-head-row'},[title(label),slots.default?.()])]);
    const chevron=()=>h('svg',{class:'ns-chevron',viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},
      [h('path',{d:'m9 18 6-6-6-6'})]);
    const hint=(s)=>h('p',{class:'ns-hint'},s);
    function overview() {
      const isAdmin=ws.auth.status==='admin';
      return [head('设置'),h('ul',{class:'ns-groups','aria-label':'设置分组','data-smoothed-surface':''},
        GROUPS.map(g=>h('li',{key:g.id},[link(g.id,[
          h('svg',{class:'ns-group-mark',viewBox:'0 0 24 24','aria-hidden':'true'},[h('path',{d:groupMarks[g.id]})]),
          h('span',{class:'ns-group-text'},[
          h('strong',g.title),h('small',g.hint)]),
          !isAdmin?h('span',{class:'ns-scope'},g.id==='device'?'本机':'管理员'):null,chevron()],
          {class:'ns-group','data-settings-group':g.id})])))];
    }
    const saved=message=>ws.feedback?.(message)??message;
    function setLocal(key,value) {
      if(ws.route.section!=='settings' || ws.route.group!=='device' || ws.auth.checking || ws.auth.covered || !canEditLocal(key)) return;
      try {
        if(key==='theme') {
          if(!['light','dark'].includes(value) || !theme()) throw Error();
          theme().setTheme(value);
          // The shared theme engine can still apply a temporary theme when storage is denied.
          let persistent=false;try{persistent=window.localStorage.getItem('theme')===value;}catch{}
          note.value=persistent?saved('外观偏好已保存到本机。'):'外观已切换，但此浏览器未能保存。';
        } else {
          if(key==='storageMode' && value!=='' && !enabledNodes(ws).includes(value)) return;
          const encoded=key==='storageMode' ? value || null : value?'1':'0';
          if(!prefs()?.set(key,encoded)) throw Error();
          if(key==='liveEngine') prefs().applyMotion(value);
          note.value=saved('已保存到本机。');
        }
      } catch {note.value='本机未能保存此偏好。';}
      refreshLocal();
    }
    const labels=(label,desc,helpId)=>[h('span',label),desc?h('small',{id:helpId},desc):null];
    const row=(id,label,desc,control)=>h('div',{class:'ns-row'},[
      h('label',{for:id,class:'ns-row-title'},labels(label,desc,id+'-help')),control]);
    const toggleRow=(id,label,desc,checked,fn,disabled=false)=>h('label',{class:'ns-row ns-toggle-row',for:id},[
      h('span',{class:'ns-row-title'},labels(label,desc,id+'-help')),h('span',{class:'switch'},[
        h('input',{id,type:'checkbox',role:'switch','aria-label':label,'aria-describedby':desc?id+'-help':undefined,checked,disabled,onChange:e=>fn(e.target.checked,e.target)}),
        h('span',{class:'switch__track','aria-hidden':'true'}),h('span',{class:'switch__thumb','aria-hidden':'true'})])]);
    const opt=(value,label,disabled=false)=>h('option',{key:value,value,disabled},label);
    // The product picker only decorates the same select; the regular control still works without popovers.
    function picker(attrs,options){
      const el=h('select',attrs,options);
      return h('span',{class:'kv-choice ns-choice'},[choice?withDirectives(el,[[choice]]):el]);
    }
    function device(){
      const nodes=enabledNodes(ws);
      return [h('div',{class:'ns-card ns-options','data-smoothed-surface':''},[
        row('ns-theme','外观主题','',picker({id:'ns-theme','aria-label':'外观主题',value:local.theme,onChange:e=>setLocal('theme',e.target.value)},
          [opt('light','浅色'),opt('dark','深色')])),
        row('ns-default-node','首选上传节点',nodes.length?'只影响本机；上传时仍可单独选择。':'当前权限不提供可选节点。',
          picker({id:'ns-default-node','aria-label':'首选上传节点','aria-describedby':'ns-default-node-help',value:local.storageMode,onChange:e=>setLocal('storageMode',e.target.value)},[
            opt('','使用可用节点'),...(local.storageMode&&!nodes.includes(local.storageMode)?[opt(local.storageMode,'已保存的节点（当前不可选）',true)]:[]),
            ...nodes.map(k=>opt(k,NODE_LABELS[k]))])),
        ...LOCAL.filter(([k])=>canEditLocal(k)).map(([k,label,desc])=>toggleRow(k==='liveEngine'?'ns-live':'ns-'+k,label,desc,local[k],(v,input)=>{
          setLocal(k,v);
          // A failed localStorage write leaves the reactive value unchanged; restore the native switch too.
          input.checked=local[k];
        })),
      ]),hint('只影响当前浏览器，不会修改站点设置。'),
      ws.auth.status==='guest'&&h('div',{class:'ns-actions'},[h('a',{class:'ns-btn',href:ws.loginHref},'登录以管理文件和分享')]),
      note.value&&h('p',{role:'status',class:'ns-note kv-feedback'},note.value)];
    }
    function editor(g,key,c,f,meta,busy){
      const id='ns-'+key+'-'+f.key, v=c.draft[f.key], set=x=>store.edit(g.id,key,f.key,x);
      const shared={id,disabled:busy,value:v};
      if(f.type==='bool') return toggleRow(id,f.label,'',v,set,busy);
      if(f.type==='tools') return h('fieldset',{class:'ns-tools',disabled:busy},[
        h('legend',f.label),...meta.tools.map(name=>h('label',{key:name},[
          h('input',{type:'checkbox',checked:!v.includes(name),onChange:e=>set(e.target.checked?v.filter(x=>x!==name):[...new Set([...v,name])])}),
          h('span',name)])),!meta.tools.length?hint('未返回工具目录。'):null]);
      if(f.type==='select') {
        const labels=optionsFor(f,meta);
        return row(id,f.label,'',picker({...shared,'aria-label':f.label,onChange:e=>set(e.target.value)},[
          ...(!Object.hasOwn(labels,v) ? [opt(v,'现有值（当前不可选）',true)]:[]),...Object.entries(labels).map(([k,label])=>opt(k,label))]));
      }
      if(f.type==='origins') return row(id,f.label,'',h('textarea',{...shared,rows:3,maxlength:9700,onInput:e=>set(e.target.value)}));
      const number=f.type==='number'||f.type==='mib';
      return row(id,f.label,'',h('input',{...shared,type:number?'number':'text',min:f.min,max:number?f.max:undefined,
        step:f.step,maxlength:number?undefined:f.max,autocomplete:'off',onInput:e=>set(e.target.value)}));
    }
    function accessLinks(k){
      const url=globalThis.location.origin+(k==='mcp'?'/mcp':'/dav/'),go=k==='mcp'?'/webdav.html?tab=mcp':'/webdav.html';
      return h('div',[hint((k==='mcp'?'Streamable HTTP：':'挂载地址：')+url),
        h('div',{class:'ns-actions'},[action('复制地址',async()=>{
          const epoch=ws.auth.epoch;let ok=false;
          try{await navigator.clipboard.writeText(url);ok=true;}catch{}
          if(ws.auth.status!=='admin'||ws.auth.epoch!==epoch||ws.auth.covered||ws.route.section!=='settings'||ws.route.group!=='services')return;
          const message=ok?saved('地址已复制。'):'未能复制，可手动选取上方地址。';
          copied.value=message?{key:k,message}:null;
        }),h('a',{class:'ns-btn',href:go,target:'_blank',rel:'noopener noreferrer'},'打开接入说明')]),
        copied.value&&copied.value.key===k?h('p',{role:'status',class:'kv-feedback'},copied.value.message):null]);
    }
    function card(g,key,rec) {
      const [label,desc,fields]=cardOf(key),c=rec.cards[key];
      if(!c) return h('div',{key,class:'ns-card'},[h('h3',label),hint('此部署未返回完整配置，无法在这里编辑。')]);
      // The old value stays readable for compatibility, but a checked
      // (even disabled) switch would falsely advertise active dual writes.
      if(key==='storage')return h('section',{key,class:'ns-block','data-settings-card':key},[
        h('div',{class:'ns-section-lead'},[h('h3',label)]),
        h('div',{class:'ns-card','data-smoothed-surface':''},[
          h('strong','旧 KV 索引双写已退役'),hint(desc),
          h('p',{class:'ns-note'},'历史配置值：'+(c.base.writeKvLegacy?'开启':'关闭')),
          hint('来源：'+(c.source==='kv'?'后台 KV 设置':c.source==='env'?'部署配置或默认值':'未确认')),
        ])]);
      const busy=!rec.meta.kv || ['saving','checking','uncertain'].includes(c.status),dirty=changes(c);
      const review=c.status==='review';
      return h('section',{key,class:'ns-block','data-settings-card':key},[
        h('div',{class:'ns-section-lead'},[h('h3',label)]),
        h('div',{class:'ns-card ns-options','data-smoothed-surface':''},[
        ['mcp','webdav'].includes(key)&&c.base.enabled?accessLinks(key):null,
        key==='show'&&['journal','gallery','filmstrip'].includes(c.draft.style)?h('a',{class:'ns-btn',href:'/show?preview_style='+c.draft.style,target:'_blank',rel:'noopener noreferrer'},'在公开页预览样式'):null,
        ...fields.map(f=>editor(g,key,c,f,rec.meta,busy)),
        !rec.meta.kv ? hint('未绑定可写 KV。此处仅显示当前配置。') : null,
        review?h('div',{class:'ns-review kv-feedback'},[
          h('strong','确认更改「'+label+'」？'),
          h('ul',fields.filter(f=>dirty.includes(f.key)).map(f=>h('li',{key:f.key},f.label+'：'+valueText(f,c.base[f.key],rec.meta)+' → '+valueText(f,c.draft[f.key],rec.meta)))),
          hint(key==='mcp' && c.draft.enabled && rec.meta.tools.length && rec.meta.tools.every(name=>c.draft.disabledTools.includes(name)) ? '所有工具都已关闭，连接的客户端将无法调用任何工具。' : '更改保存在站点，与此设备的本机偏好无关。'),
        ]):null,
        dirty.length && !['checking','uncertain'].includes(c.status) ? h('div',{class:'ns-actions'},[
          action(review?'确认保存':c.status==='saving'?'正在保存…':'检查更改',()=>review ? void store.save(g.id,key):store.review(g.id,key),
            {class:'ns-btn ns-primary',disabled:busy}),
          action('撤销本项更改',()=>store.reset(g.id,key),{disabled:busy})]):null,
        canRestore(key,c) && rec.meta.kv && !dirty.length && !['uncertain','checking','saving'].includes(c.status) ?
          (c.status==='restore-review' ? h('div',{class:'ns-review kv-feedback'},[
            h('strong','恢复「'+label+'」的部署默认值？'),
            hint(key==='webdav'?'将删除后台保存的账号、密码及设置覆盖。已挂载客户端可能断开。':
              key==='mcp'?'将删除端点及工具开关的覆盖，已连接客户端可能断开。':'仅清除本站保存的这一组覆盖，恢复部署时的配置。'),
            h('div',{class:'ns-actions'},[action('确认恢复',()=>void store.restore(g.id,key)),action('取消',()=>store.reset(g.id,key))])]):
          action('恢复部署默认值',()=>store.reviewRestore(g.id,key))) : null,
        c.status==='uncertain'? action('重新读取此项',()=>void store.reloadCard(g.id,key)):null,
        c.status==='checking'?hint('正在核对当前设置…'):null,
        c.message?h('p',{class:'ns-note kv-feedback',role:['error','uncertain'].includes(c.status)?'alert':'status'},c.message):null,
      ])]);
    }
    function protectedView(g) {
      if(ws.auth.status!=='admin') return [h('div',{class:'ns-card'},[h('h3','此分组需要管理员登录'),
        hint('本机偏好仍然可以使用。'),link('device','打开本机偏好',{class:'ns-btn'}),
        h('a',{class:'ns-btn',href:ws.loginHref},'登录管理账户')])];
      if(g.id==='site' && publication.value?.epoch===ws.auth.epoch)return [
        h(AdvancedSettings,{workspace:ws,group:'site',initialPublication:publication.value.target,key:'publish'+ws.auth.epoch,
          onCloseFocused:()=>{publication.value=null;void store.sync();}})];
      if(g.id==='maintenance' && inspection.value?.epoch===ws.auth.epoch)return [
        h(ConsistencySettings,{workspace:ws,initialTarget:inspection.value.target,key:'focused'+ws.auth.epoch,
          onCloseFocused:()=>{inspection.value=null;void store.sync();}})];
      const extras=[h(AdvancedSettings,{key:g.id+ws.auth.epoch,workspace:ws,group:g.id,onSettingsChanged:(key,view)=>store.adopt(g.id,key,view)}),g.id==='maintenance'?h(ConsistencySettings,{key:'checks'+ws.auth.epoch,workspace:ws}):null];
      const rec=store.state.records[g.id];
      if(rec?.phase!=='ready') return [h('div',{class:'ns-card'},[
        h('p',{role:rec?.phase==='error'?'alert':'status'},rec?.message || '正在读取此分组…'),
        rec?.phase==='error' ? action('重新读取',()=>void store.load(g.id,true)):null]),
        // Maintenance is an authenticated recovery entry, not a dependent
        // result of ordinary settings. Those reads may be blocked before cutover.
        rec?.phase==='error'||g.id==='maintenance'?extras:null];
      return [
        g.id==='maintenance' ? h('dl',{class:'ns-bindings'},['d1','kv'].flatMap(k=>[
          h('dt',k.toUpperCase()+' 绑定'),h('dd',rec.meta[k]?'已配置':'未配置')])):null,
        ...g.keys.map(k=>card(g,k,rec)),extras,
        action('刷新本组',()=>void store.load(g.id,true),{disabled:Object.values(rec.cards).some(c=>changes(c).length || c?.status==='saving')}),
      ];
    }
    return ()=>{
      // On suspected expiry the root hides covered content immediately; additionally do not paint retained private cards here.
      const g=groupOf(ws.route.group);
      const content=g ? [head(g.title,ws.auth.status==='admin'),
        ...(g.id==='device'?device():protectedView(g))]:overview();
      return h('section',{class:'native-settings',ref:area,'aria-label':'设置','data-native-settings':''},[content[0],h('div',{class:'ns-pane'},content.slice(1))]);
    };
  },
};
