// @ts-check
// Browser receipts are not a management index. Local maintenance never calls
// a mutation endpoint, and only the owner's safe, share-aware link is exported.
const limit=500;
export const historyLimit=limit;

/** Stable identity for rereads, including legacy entries without an id. A newer
 * receipt for the same name/link is not part of an older removal confirmation.
 * @param {any} row @returns {string} */
export function historyIdentity(row) {
  return JSON.stringify([typeof row.id==='string'?row.id:'',row.url || row.path || '',Number(row.uploadTime || row.time) || 0]);
}

const safeCell=v=>{const s=String(v??'').replace(/[\u0000-\u001f\u007f]/g,' ');return /^[=+@-]/.test(s)?"'"+s:s;};
const html=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const docs=new Set(['pdf','document','presentation','spreadsheet','text']);
/** @type {Record<string,string>} */
const providers={r2:'R2',telegram:'Telegram',s3:'S3',webdav:'WebDAV',github:'GitHub',discord:'Discord',huggingface:'Hugging Face'};
/** @type {readonly [string,string][]} */
const filterOptions=[['all','全部'],['image','图片'],['video','视频'],['audio','音频'],['doc','文档'],['other','其他']];
/** @type {readonly [string,string][]} */
const sortOptions=[['new','最新'],['old','最早'],['name','名称'],['size','大小']];
/** @type {readonly [string,string][]} */
const formatOptions=[['url','链接'],['markdown','Markdown'],['html','HTML'],['bbcode','BBCode'],['ubb','UBB']];
/** @param {readonly [string,string][]} options @param {string} value @returns {string} */
const optionLabel=(options,value)=>options.find(([v])=>v===value)?.[1]||'';
/** @param {unknown} mode @returns {string} */
const providerLabel=mode=>providers[String(mode||'').toLowerCase()]||String(mode||'');
/** @param {number|string|null|undefined} ts @returns {string} */
const formatDate=ts=>{if(!ts)return '';const d=new Date(ts);return Number.isFinite(d.getTime())?d.toLocaleDateString('zh-CN'):'';};
function kind(row,kv){const f=kv?.fileIconFamily?.(row.name,'',false);return ['image','video','audio'].includes(f)?f:docs.has(f)?'doc':'other';}
function absolute(row,origin) {
  if(!row?.link)return '';
  try {const u=new URL(row.link,origin);return u.origin===origin&&!u.username&&!u.password&&!u.search&&!u.hash&&/^\/(?:file|s)\/[^/]/.test(u.pathname)?u.href:'';}catch{return '';}
}
/** Build clipboard text from the *share-aware* display link; a missing protected
 * link is never replaced with row.url. @param {any} row @param {string} format
 * @param {string} origin @param {any} kv @returns {string} */
export function receiptLinkText(row,format,origin,kv) {
  const url=absolute(row,origin);if(!url)return '';
  const image=kind(row,kv)==='image' && !new URL(url).pathname.startsWith('/s/');
  const label=String(row.name||'文件').replace(/[\r\n]/g,' ');
  if(format==='markdown')return (image?'!':'')+'['+label.replace(/[\\[\]]/g,'\\$&')+']('+url.replace(/[()]/g,c=>c==='('? '%28':'%29')+')';
  if(format==='html')return image?'<img src="'+html(url)+'" alt="'+html(label)+'">':'<a href="'+html(url)+'">'+html(label)+'</a>';
  if(format==='bbcode'||format==='ubb'){const tag=image?'img':'url',t=format==='ubb'?tag.toUpperCase():tag;return '['+t+']'+url.replace(/\[/g,'%5B').replace(/\]/g,'%5D')+'[/'+t+']';}
  return url;
}

/** Small presentation component shared by old bookmarks and the native panel.
 * No page template import, and no history/clipboard/probe before explicit action. */
export const TransferHistory={
  name:'NativeTransferHistory',props:{tx:Object,workspace:Object,bytes:Function},
  setup(p){
    const win=/** @type {any} */(window),{ref,computed,onBeforeUnmount,watch,nextTick}=win.Vue;
    const query=ref(''),filter=ref('all'),sort=ref('new'),format=ref('url'),count=ref(60),selected=ref(new Set()),confirm=ref(null),checking=ref(false),progress=ref(0);
    let scan=null;
    const feedback=p.workspace.feedback??(message=>message);
    const epoch=p.workspace.auth.epoch, active=()=>p.tx.historyActive(epoch),s=p.tx.state;
    const list=computed(()=>{const kw=query.value.trim().toLowerCase();return s.history.filter(r=>(!kw||[r.name,r.link].some(v=>String(v||'').toLowerCase().includes(kw)))&&(filter.value==='all'||kind(r,win.KVault)===filter.value)).sort((a,b)=>sort.value==='name'?a.name.localeCompare(b.name,'zh-CN'):sort.value==='size'?b.size-a.size:sort.value==='old'?a.uploadTime-b.uploadTime:b.uploadTime-a.uploadTime);});
    const historyList=ref(null), historyTitle=ref(null), keepButton=ref(null), searchInput=ref(null);
    /** @param {MouseEvent} event */
    function revealMore(event){
      const offset=count.value,snapshot=list.value,trigger=event.currentTarget;
      count.value+=60;
      if(event.detail!==0)return;
      void nextTick(()=>{
        if(!active()||s.tab!=='history'||count.value!==offset+60||list.value!==snapshot||
          !historyList.value?.isConnected||
          (document.activeElement!==trigger&&document.activeElement!==document.body))return;
        const target=historyList.value.children[offset]?.querySelector('input[type=checkbox]');
        if(target instanceof HTMLInputElement)target.focus();
      });
    }
    /** @type {HTMLButtonElement|null} */let reviewOrigin=null;
    watch([query,filter,sort,()=>s.history.length],()=>{
      if(active())win.KVault?.animateListUpdate?.(historyList.value,win.Vue.nextTick);
    });
    const checked=computed(()=>list.value.filter(r=>selected.value.has(r.identity)));
    const filtered=computed(()=>Boolean(query.value.trim())||filter.value!=='all');
    const optionsSummary=computed(()=>[optionLabel(filterOptions,filter.value),optionLabel(sortOptions,sort.value),optionLabel(formatOptions,format.value)].filter(Boolean).join(' · '));
    function toggle(row){const n=new Set(selected.value);if(n.has(row.identity))n.delete(row.identity);else n.add(row.identity);selected.value=n;}
    function all(){const n=new Set(selected.value),off=checked.value.length===list.value.length;for(const r of list.value)off?n.delete(r.identity):n.add(r.identity);selected.value=n;}
    function clearQuery(){query.value='';nextTick(()=>searchInput.value?.focus({preventScroll:true}));}
    function resetFilter(){query.value='';filter.value='all';nextTick(()=>searchInput.value?.focus({preventScroll:true}));}
    /** @param {{identity:string}[]} rows @param {Event} [event] */
    function review(rows,event){
      if(!active()||!rows.length)return;
      const trigger=event?.currentTarget;
      reviewOrigin=typeof HTMLButtonElement!=='undefined'&&trigger instanceof HTMLButtonElement?trigger:null;
      confirm.value=rows.map(r=>r.identity);
      // An asynchronously completed link check may expose a review, but must not steal focus.
      if(reviewOrigin){
        const source=reviewOrigin,snapshot=confirm.value,focused=document.activeElement;
        nextTick(()=>{if(active()&&reviewOrigin===source&&confirm.value===snapshot&&document.activeElement===focused)keepButton.value?.focus();});
      }
    }
    /** @param {boolean} restore */
    function closeReview(restore=false){
      const source=reviewOrigin;reviewOrigin=null;confirm.value=null;
      if(!restore)return;
      const focused=document.activeElement;
      nextTick(()=>{
        if(!active()||confirm.value||(document.activeElement!==focused&&document.activeElement!==document.body))return;
        if(source?.isConnected&&!source.disabled){source.focus();if(document.activeElement===source)return;}
        historyTitle.value?.focus();
      });
    }
    function remove(){if(active()&&confirm.value){p.tx.removeLocalHistory(confirm.value,epoch);closeReview(true);selected.value=new Set();}}
    async function copy(rows){if(!active())return;const links=rows.map(r=>receiptLinkText(r,format.value,location.origin,win.KVault)).filter(Boolean);
      if(!links.length){s.message='没有可安全复制的链接。';return;}
      try{await navigator.clipboard.writeText(links.join('\n'));if(active())s.message=feedback('已复制 '+links.length+' 条链接');}
      catch{if(active())s.message='未获剪贴板权限，请长按文件链接复制。';}}
    async function save(){if(!active())return;const rows=checked.value.length?checked.value:list.value;
      if(!rows.length)return;
      const lines=rows.map(r=>[r.name,absolute(r,location.origin)||'分享链接待核对',r.size,r.uploadTime?new Date(r.uploadTime).toISOString():''].map(safeCell).join('\t'));
      try{const result=await win.KVault.scheduleDownload({blob:new Blob([lines.join('\n')],{type:'text/plain;charset=utf-8'}),fileName:'upload-history-'+new Date().toISOString().slice(0,10)+'.txt',trackTransfer:false});
        if(active())s.message=result.kind==='handed-off'||result.kind==='saved'?feedback('已将 '+rows.length+' 条记录交给浏览器保存','info'):'导出未确认，请重试。';}catch{if(active())s.message='浏览器未能导出历史。';}}
    async function scanLinks(){if(checking.value||!active())return;
      // Never HEAD the raw target behind a password/TTL/share. Login errors and
      // offline/redirected links are not evidence of a missing file.
      const rows=list.value.filter(r=>absolute(r,location.origin)===r.url), missing=[];let cursor=0;
      if(!rows.length){s.message='没有可直接核对的普通链接；受保护分享已跳过。';return;}
      checking.value=true;progress.value=0;const job=scan=new AbortController();
      async function worker(){while(active()&&!job.signal.aborted&&cursor<rows.length){const r=rows[cursor++];
        try{const resp=await fetch(r.url,{method:'HEAD',credentials:'same-origin',redirect:'error',cache:'no-store',signal:job.signal});if(resp.status===404||resp.status===410)missing.push(r);}catch{}
        if(active()&&!job.signal.aborted)progress.value++;}}
      await Promise.all(Array.from({length:Math.min(3,rows.length)},worker));if(scan!==job)return;
      scan=null;checking.value=false;if(!active())return;
      s.message=missing.length?'发现 '+missing.length+' 条明确返回 404/410 的本机记录，可仅移除这些记录。':'未发现明确返回 404/410 的链接；未能访问不代表文件不存在。';
      if(missing.length)review(missing);
    }
    function stop(){scan?.abort();scan=null;checking.value=false;}
    onBeforeUnmount(stop);watch(()=>[query.value,filter.value,sort.value],()=>{count.value=60;closeReview();});
    watch(()=>p.workspace.auth.checking,b=>{if(b){stop();closeReview();}},{flush:'sync'});
    const family=r=>win.KVault?.fileIconFamily?.(r.name,'',false)||'file';
    const icon=r=>win.KVault?.fileIconClass?.(r.name,'',false)||'kv-file-icon kv-file-icon--file';
    const visibleRows=computed(()=>list.value.slice(0,count.value).map(r=>({
      r,iconFamily:family(r),iconClass:icon(r),displayDate:formatDate(r.uploadTime)
    })));
    return {s,family,icon,providerLabel,formatDate,filterOptions,sortOptions,formatOptions,optionsSummary,filtered,historyList,historyTitle,keepButton,searchInput,query,filter,sort,format,count,selected,checked,list,visibleRows,revealMore,confirm,review,closeReview,remove,all,toggle,clearQuery,resetFilter,save,copy,scanLinks,stop,checking,progress};
  },
  template:`<section class="ntx-history" aria-labelledby="ntx-history-title">
    <header class="ntx-history-head">
      <h2 ref="historyTitle" id="ntx-history-title" tabindex="-1" class="ntx-section-title">上传记录</h2>
      <span v-if="s.history.length" class="ntx-history-tally">{{filtered ? list.length+' / '+s.history.length+' 条' : '共 '+s.history.length+' 条'}}</span>
    </header>
    <div v-if="!s.history.length" class="ntx-empty nv-empty" role="status">
      <svg class="nv-empty-mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v4.8l3.2 1.8"/></svg>
      <p class="ntx-empty__title">还没有本机上传记录。</p>
      <p class="ntx-empty__hint">在此设备完成上传后，记录会保存在当前浏览器中。</p>
    </div>
    <template v-else>
      <div class="ntx-history-controls">
        <label class="ntx-history-search">
          <svg class="ntx-glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg>
          <input ref="searchInput" v-model="query" type="search" aria-label="查找历史" placeholder="文件名或链接">
          <button v-if="query" class="ntx-history-search__clear" type="button" aria-label="清空查找" @click="clearQuery">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>
          </button>
        </label>
        <details class="ntx-options ntx-group ntx-history-options">
          <summary><span><svg class="ntx-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h8m5 0h3M4 12h2m5 0h9M4 18h9m5 0h2"/><circle cx="14.5" cy="6" r="2.2"/><circle cx="8.5" cy="12" r="2.2"/><circle cx="15.5" cy="18" r="2.2"/></svg> 筛选、排序与链接格式</span><small>{{optionsSummary}}</small></summary>
          <div class="ntx-setting"><label for="ntx-history-type">类型</label><span class="kv-choice"><select v-model="filter" id="ntx-history-type" aria-label="类型" v-product-choice><option v-for="([v,t]) in filterOptions" :key="v" :value="v">{{t}}</option></select></span></div>
          <div class="ntx-setting"><label for="ntx-history-sort">排序</label><span class="kv-choice"><select v-model="sort" id="ntx-history-sort" aria-label="排序" v-product-choice><option v-for="([v,t]) in sortOptions" :key="v" :value="v">{{t}}</option></select></span></div>
          <div class="ntx-setting"><label for="ntx-history-format">链接格式</label><span class="kv-choice"><select v-model="format" id="ntx-history-format" aria-label="链接格式" v-product-choice><option v-for="([v,t]) in formatOptions" :key="v" :value="v">{{t}}</option></select></span></div>
        </details>
      </div>
      <div v-if="!list.length" class="ntx-empty nv-empty kv-feedback" role="status">
        <svg class="nv-empty-mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg>
        <p class="ntx-empty__title">没有匹配记录。</p>
        <button v-if="filtered" class="ntx-tool-btn ntx-tool-btn--accent" type="button" @click="resetFilter">重置筛选</button>
      </div>
      <div v-else class="ntx-history-bar" :class="{'is-selecting':checked.length}">
        <div class="ntx-history-bar__lead">
          <span v-if="checked.length" class="ntx-history-selected">已选 {{checked.length}} 项</span>
          <button class="ntx-tool-btn" :class="{'ntx-tool-btn--subtle':checked.length}" type="button" @click="all">
            <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3.5"/><path v-if="checked.length===list.length" d="M8 12h8"/><path v-else d="m8.2 12.2 2.5 2.5 5.1-5.4"/></svg>
            <span>{{checked.length===list.length?'取消全选':'选择全部匹配项'}}</span>
          </button>
        </div>
        <div class="ntx-history-bar__actions">
          <template v-if="checked.length">
            <button class="ntx-tool-btn ntx-tool-btn--accent" type="button" @click="copy(checked)">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 15H8a4 4 0 0 1 0-8h4m2 2h2a4 4 0 0 1 0 8h-4m-4-5h8"/></svg>
              <span>复制所选链接</span>
            </button>
            <button class="ntx-tool-btn" type="button" :disabled="s.historyDownloadBusy || !checked.some(r=>r.link===r.url)" @click="tx.downloadHistory(checked.map(r=>r.identity),workspace.auth.epoch)">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14"/></svg>
              <span>下载所选普通文件</span>
            </button>
          </template>
          <button class="ntx-tool-btn" type="button" @click="save">
            <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4m-4 4 4-4 4 4M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>
            <span>{{checked.length?'导出所选':'导出匹配项'}}</span>
          </button>
          <button v-if="checked.length" class="ntx-tool-btn ntx-tool-btn--danger" type="button" @click="review(checked,$event)">
            <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6m-11 3h16m-13 0 1 12a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-12m-7 4v5m4-5v5"/></svg>
            <span>移除所选本机记录</span>
          </button>
        </div>
      </div>
      <transition name="collapse" @before-leave="el=>el.inert=true">
        <div v-if="confirm" class="collapse"><div class="collapse__inner">
          <div class="ntx-msg ntx-history-confirm" role="group" aria-label="确认移除本机记录" @keydown.esc.prevent.stop="closeReview(true)">
            <div class="ntx-history-confirm__copy">
              <strong>移除 {{confirm.length}} 条本机记录？</strong>
              <p class="ntx-hint">仅移除这 {{confirm.length}} 条本机记录，云端文件和分享不会改变。</p>
            </div>
            <div class="ntx-actions">
              <button ref="keepButton" class="btn btn--sm" type="button" @click="closeReview(true)">保留</button>
              <button class="btn btn--danger-solid btn--sm" type="button" @click="remove">确认移除</button>
            </div>
          </div>
        </div></div>
      </transition>
      <ol v-if="list.length" ref="historyList" class="ntx-list kv-reorder ntx-history-list">
        <li v-for="{r,iconFamily,iconClass,displayDate} in visibleRows" :key="r.identity" class="kv-transfer-card ntx-card ntx-history-card" :class="{'is-selected':selected.has(r.identity)}">
          <div class="ntx-history-card__main">
            <label class="ntx-check">
              <input type="checkbox" :checked="selected.has(r.identity)" @change="toggle(r)" :aria-label="'选择 '+r.name">
              <span class="ntx-check__box" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.5 8.2 6.6 11.3 12.6 4.8"/></svg></span>
            </label>
            <span class="nf-icon ntx-card__icon ntx-history-icon" :data-family="iconFamily" aria-hidden="true"><i :class="iconClass"></i></span>
            <div class="kv-transfer-card__body">
              <div class="ntx-line ntx-card__head">
                <span class="kv-transfer-card__name">
                  <a v-if="r.link" class="ntx-history-link" :href="r.link" target="_blank" rel="noopener noreferrer" :title="r.name">{{r.name}}</a>
                  <span v-else class="ntx-history-name" :title="r.name">{{r.name}}</span>
                </span>
                <span v-if="!r.link" class="ntx-history-badge ntx-history-badge--warn">分享链接待核对</span>
              </div>
              <div class="kv-transfer-card__meta ntx-card__meta ntx-history-meta">
                <span class="ntx-meta-piece">{{bytes(r.size)}}</span>
                <span class="ntx-meta-piece">{{r.folderPath || '根目录'}}</span>
                <span v-if="r.storageMode" class="ntx-meta-piece ntx-history-provider">{{providerLabel(r.storageMode)}}</span>
                <span v-if="r.uploadTime" class="ntx-meta-piece">{{displayDate}}</span>
              </div>
            </div>
          </div>
          <div class="ntx-card__actions ntx-history-actions" role="group" aria-label="记录操作">
            <button class="ntx-history-btn" v-if="r.link===r.url" :disabled="s.historyDownloadBusy" type="button" aria-label="下载" title="下载" @click="tx.downloadHistory([r.identity],workspace.auth.epoch)">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14"/></svg>
              <span>下载</span>
            </button>
            <button class="ntx-history-btn ntx-history-btn--accent" v-if="r.link" type="button" aria-label="复制链接" title="复制链接" @click="copy([r])">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 15H8a4 4 0 0 1 0-8h4m2 2h2a4 4 0 0 1 0 8h-4m-4-5h8"/></svg>
              <span>复制</span>
            </button>
            <button class="ntx-history-btn ntx-history-btn--icon-desktop" v-if="workspace.auth.status==='admin'" type="button" aria-label="查看云端目录" title="查看云端目录" @click="tx.close();workspace.navigate('files',{path:r.folderPath,scope:'folder',q:'',category:''})">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
              <span>目录</span>
            </button>
            <button class="ntx-history-btn ntx-history-btn--danger ntx-history-btn--icon-desktop" type="button" aria-label="移除本机记录" title="移除本机记录" @click="review([r],$event)">
              <svg class="ntx-history-btn__ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6m-11 3h16m-13 0 1 12a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-12m-7 4v5m4-5v5"/></svg>
              <span>移除</span>
            </button>
          </div>
        </li>
      </ol>
      <div v-if="list.length>count" class="ntx-history-more">
        <button class="ntx-tool-btn ntx-tool-btn--accent" type="button" @click="revealMore">显示更多</button>
      </div>
      <details class="ntx-options ntx-group ntx-history-maint">
        <summary><span><svg class="ntx-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3z"/><path d="m9.5 12.2 1.8 1.8 3.5-3.8"/></svg> <span>维护本机记录</span></span></summary>
        <p class="ntx-hint ntx-history-maint__note">仅检查或清理当前浏览器记录，不会删除云端文件或分享。</p>
        <div class="ntx-actions ntx-history-maint__actions">
          <button class="ntx-tool-btn" type="button" v-if="checking" @click="stop">停止核对（{{progress}}）</button>
          <button class="ntx-tool-btn" v-else type="button" :disabled="!list.length" @click="scanLinks">检查匹配的失效链接</button>
          <button class="ntx-tool-btn ntx-tool-btn--danger" type="button" @click="review(s.history,$event)">清空本机历史…</button>
        </div>
      </details>
    </template>
  </section>`,
};
