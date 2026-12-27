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
    const historyList=ref(null), historyTitle=ref(null), keepButton=ref(null);
    /** @type {HTMLButtonElement|null} */let reviewOrigin=null;
    watch([query,filter,sort,()=>s.history.length],()=>{
      if(active())win.KVault?.animateListUpdate?.(historyList.value,win.Vue.nextTick);
    });
    const checked=computed(()=>list.value.filter(r=>selected.value.has(r.identity)));
    function toggle(row){const n=new Set(selected.value);if(n.has(row.identity))n.delete(row.identity);else n.add(row.identity);selected.value=n;}
    function all(){const n=new Set(selected.value),off=checked.value.length===list.value.length;for(const r of list.value)off?n.delete(r.identity):n.add(r.identity);selected.value=n;}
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
      try{await navigator.clipboard.writeText(links.join('\n'));if(active())s.message=feedback('已复制 '+links.length+' 条链接。');}
      catch{if(active())s.message='未获剪贴板权限，请长按文件链接复制。';}}
    async function save(){if(!active())return;const rows=checked.value.length?checked.value:list.value;
      if(!rows.length)return;
      const lines=rows.map(r=>[r.name,absolute(r,location.origin)||'分享链接待核对',r.size,r.uploadTime?new Date(r.uploadTime).toISOString():''].map(safeCell).join('\t'));
      try{const result=await win.KVault.scheduleDownload({blob:new Blob([lines.join('\n')],{type:'text/plain;charset=utf-8'}),fileName:'upload-history-'+new Date().toISOString().slice(0,10)+'.txt',trackTransfer:false});
        if(active())s.message=result.kind==='handed-off'||result.kind==='saved'?feedback('已将 '+rows.length+' 条记录交给浏览器保存。','info'):'导出未确认，请重试。';}catch{if(active())s.message='浏览器未能导出历史。';}}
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
    const icon=r=>win.KVault?.fileIconClass?.(r.name,'',false)||'kv-file-icon kv-file-icon--file';
    return {s,icon,historyList,historyTitle,keepButton,query,filter,sort,format,count,selected,checked,list,confirm,review,closeReview,remove,all,toggle,save,copy,scanLinks,stop,checking,progress};
  },
  template:`<section class="ntx-history" aria-labelledby="ntx-history-title">
    <h2 ref="historyTitle" id="ntx-history-title" tabindex="-1" class="ntx-section-title">上传记录</h2>
    <p v-if="!s.history.length" class="ntx-empty">还没有本机上传记录。</p>
    <template v-else><label class="ntx-search">查找历史<input v-model="query" type="search" placeholder="文件名或链接"></label>
    <details class="ntx-options ntx-group"><summary>筛选、排序与链接格式</summary>
      <div class="ntx-setting"><label for="ntx-history-type">类型</label><span class="kv-choice"><select v-model="filter" id="ntx-history-type" aria-label="类型" v-product-choice><option v-for="([v,t]) in [['all','全部'],['image','图片'],['video','视频'],['audio','音频'],['doc','文档'],['other','其他']]" :key="v" :value="v">{{t}}</option></select></span></div>
      <div class="ntx-setting"><label for="ntx-history-sort">排序</label><span class="kv-choice"><select v-model="sort" id="ntx-history-sort" aria-label="排序" v-product-choice><option v-for="([v,t]) in [['new','最新'],['old','最早'],['name','名称'],['size','大小']]" :key="v" :value="v">{{t}}</option></select></span></div>
      <div class="ntx-setting"><label for="ntx-history-format">链接格式</label><span class="kv-choice"><select v-model="format" id="ntx-history-format" aria-label="链接格式" v-product-choice><option v-for="([v,t]) in [['url','链接'],['markdown','Markdown'],['html','HTML'],['bbcode','BBCode'],['ubb','UBB']]" :key="v" :value="v">{{t}}</option></select></span></div>
    </details>
    <p v-if="!list.length" class="ntx-empty kv-feedback">没有匹配记录。</p><div v-else class="ntx-actions">
      <button class="btn btn--sm" type="button" @click="all">{{checked.length===list.length?'取消全选':'选择全部匹配项'}}</button>
      <button class="btn btn--sm" type="button" @click="save">{{checked.length?'导出所选':'导出匹配项'}}</button>
      <template v-if="checked.length">
        <button class="btn btn--ghost btn--sm" type="button" @click="copy(checked)">复制所选链接</button>
        <button class="btn btn--sm" type="button" :disabled="s.historyDownloadBusy || !checked.some(r=>r.link===r.url)" @click="tx.downloadHistory(checked.map(r=>r.identity),workspace.auth.epoch)">下载所选普通文件</button>
        <button class="btn btn--sm" type="button" @click="review(checked,$event)">移除所选本机记录</button>
      </template></div>
    <ol v-if="list.length" ref="historyList" class="ntx-list kv-reorder"><li v-for="r in list.slice(0,count)" :key="r.identity" class="kv-transfer-card ntx-card ntx-history-card">
      <label class="ntx-check"><input type="checkbox" :checked="selected.has(r.identity)" @change="toggle(r)" :aria-label="'选择 '+r.name"></label>
      <span class="nf-icon ntx-card__icon" aria-hidden="true"><i :class="icon(r)"></i></span>
      <div class="kv-transfer-card__body"><div class="ntx-line ntx-card__head"><span class="kv-transfer-card__name"><a v-if="r.link" :href="r.link" target="_blank" rel="noopener noreferrer">{{r.name}}</a><span v-else>{{r.name}} · 分享链接待核对</span></span></div>
      <p class="kv-transfer-card__meta ntx-card__meta">{{bytes(r.size)}} · {{r.folderPath || '根目录'}} · {{r.storageMode}}<template v-if="r.uploadTime"> · {{new Date(r.uploadTime).toLocaleDateString()}}</template></p>
      <div class="ntx-card__actions ntx-history-actions"><button class="ntx-card__action" v-if="r.link===r.url" :disabled="s.historyDownloadBusy" type="button" @click="tx.downloadHistory([r.identity],workspace.auth.epoch)">下载</button><button class="ntx-card__action" v-if="r.link" type="button" @click="copy([r])">复制链接</button>
      <button class="ntx-card__action" v-if="workspace.auth.status==='admin'" type="button" @click="tx.close();workspace.navigate('files',{path:r.folderPath,scope:'folder',q:'',category:''})">查看云端目录</button>
      <button class="ntx-card__action" type="button" @click="review([r],$event)">移除本机记录</button></div></div></li></ol>
    <button class="btn btn--sm" v-if="list.length>count" type="button" @click="count+=60">显示更多</button>
    <details class="ntx-options ntx-group"><summary>维护本机记录</summary><div class="ntx-actions"><button class="btn btn--sm" type="button" v-if="checking" @click="stop">停止核对（{{progress}}）</button>
    <button class="btn btn--sm" v-else type="button" :disabled="!list.length" @click="scanLinks">检查匹配的失效链接</button><button class="btn btn--sm" type="button" @click="review(s.history,$event)">清空本机历史…</button></div></details>
    <transition name="collapse" @before-leave="el=>el.inert=true">
      <div v-if="confirm" class="collapse"><div class="collapse__inner">
        <div class="ntx-msg" role="group" aria-label="确认移除本机记录" @keydown.esc.prevent.stop="closeReview(true)"><p>仅移除这 {{confirm.length}} 条本机记录，云端文件和分享不会改变。</p>
          <button ref="keepButton" class="btn btn--sm" type="button" @click="closeReview(true)">保留</button> <button class="btn btn--sm" type="button" @click="remove">确认移除</button>
        </div>
      </div></div>
    </transition></template></section>`,
};
