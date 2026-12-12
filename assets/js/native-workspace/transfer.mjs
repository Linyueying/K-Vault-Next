// @ts-check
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

/** Direct native file drops include folders. Traverse bounded batches serially; an epoch
 * change drops pending picks instead of admitting them as the next identity.
 * @param {DataTransfer} data @param {()=>boolean} valid @returns {Promise<{files:File[],truncated:boolean}>}
 */
export async function droppedFiles(data,valid) {
  const entries=Array.from(data.items || []).filter(i=>i.kind==='file').map(i=>i.webkitGetAsEntry?.()).filter(Boolean);
  if(!entries.some(e=>e.isDirectory)) return {files:Array.from(data.files || []),truncated:false};
  const files=[]; let truncated=false;
  const walk=async (e,depth) => {
    if (!valid()) return;
    if (files.length>=5000 || depth>20) {truncated=true;return;}
    if(e.isFile) {
      const f=await new Promise(resolve=>e.file(resolve,()=>resolve(null)));
      if(f && !/^(?:\.DS_Store|\.localized|thumbs\.db|desktop\.ini)$/i.test(f.name)) files.push(f);
    } else if(e.isDirectory) {
      const reader=e.createReader();
      while(valid() && files.length<5000) {
        const batch=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
        if(!batch.length)break;
        for(const child of batch) {await walk(child,depth+1);if(files.length>=5000){truncated=true;break;}}
      }
    }
  };
  for(const e of entries)await walk(e,0);
  return {files,truncated};
}

const phases={queued:'等待中',running:'进行中',paused:'已暂停',cancelling:'正在取消',cancelled:'已取消',failed:'失败',unknown:'结果待核对',done:'已完成','handed-off':'已交给浏览器'};
function bytes(size) {
  if (size===null || size===undefined) return '';
  if (size<1024) return size+' B';
  const unit=size<1048576?1024:size<1073741824?1048576:1073741824;
  return (size/unit).toFixed(1)+' '+({1024:'KiB',1048576:'MiB',1073741824:'GiB'}[unit]);
}

/** One native view definition. The five-section host only instantiates its inline
 * version; older staged shells can retain the dialog while migrating. No nested
 * Vue app, duplicated picker, second queue or template fetch.
 * @param {boolean} inline */
function transferSurface(inline){return {
  name:inline?'NativeTransferView':'NativeTransferPanel',components:{TransferHistory},props:{workspace:{type:Object,required:true}},
  setup(props) {
    const {ref,computed,watch,onMounted,onBeforeUnmount,nextTick}=/** @type {any} */(window).Vue;
    const ws=props.workspace, tx=ws.transfers, s=tx.state;
    if(inline)tx.bindSection(true);
    const dialog=ref(null), picker=ref(null), tabFirst=ref(null), limit=ref(60);
    const batch=ref(null);
    const cooldownNow=ref(Date.now());let clock=null,previous=null,pickMode='file';
    const isAdmin=computed(()=>ws.auth.status==='admin');
    function onDrop(e) {
      if(!Array.from(e.dataTransfer?.types || []).includes('Files') || e.defaultPrevented)return;
      e.preventDefault();
      if(ws.auth.checking || !['admin','guest','open'].includes(ws.auth.status))return;
      if(!['home','files'].includes(ws.route.section)&&!(s.open&&s.tab==='queue'))return;
      if(s.entry&&!(s.entry.kind==='folder'&&s.entry.ready))return;
      const path=tx.destination(), epoch=ws.auth.epoch, valid=()=>ws.auth.epoch===epoch && !ws.auth.checking;
      void droppedFiles(e.dataTransfer,valid).then(async result=>{
        if(!valid())return; await tx.drop(result.files,path);
        if(valid() && result.truncated)s.message='文件夹较大，已达到本次读取的数量或层级上限。';
      }).catch(()=>{if(valid())s.message='读取拖入的文件夹失败，请直接选择文件。';});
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
        limit.value=60;cooldownNow.value=Date.now();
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
      tx.bindPicker(null);if(clock)clearInterval(clock);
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
    function pct(r) {
      if(r.status==='done')return 100;
      const total=r.driver?.totalBytes ?? r.total, done=r.driver?.receivedBytes ?? r.bytes;
      return total>0 ? Math.min(99,Math.max(0,Math.floor(100*done/total))) : null;
    }
    const mayPause=r=>r.status==='queued' || (r.status==='running' && r.pauseable && (r.kind!=='url' || r.driver?.rangeChunked && !r.driver.pendingUrlComplete));
    const mayRetry=r=>r.status!=='unknown' && (r.status==='paused' || r.retryable) && r.cooldownUntil <= cooldownNow.value;
    async function copy(url){try{await navigator.clipboard.writeText(new URL(url,location.origin).href);s.message='已复制链接。';}
      catch{s.message='浏览器未允许复制，请长按结果链接。';}}
    const exclusive=computed(()=>s.entry && !(s.entry.kind==='folder'&&s.entry.ready));
    async function pasteUrls(){
      const epoch=ws.auth.epoch;
      try{const text=await navigator.clipboard.readText();if(epoch!==ws.auth.epoch||ws.auth.checking||!s.open||s.tab!=='url')return;
        const urls=[];for(const token of text.split(/\s+/)){try{const u=new URL(token);if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!urls.includes(u.href))urls.push(u.href);}catch{} if(urls.length===21)break;}
        if(!urls.length){s.message='剪贴板里没有 HTTP/HTTPS 文件链接。';return;}
        tx.cancelProbe();s.urlText=urls.slice(0,20).join('\n');s.message=urls.length>20?'只已填入前 20 个链接，尚未提交。':'已填入 '+urls.length+' 个链接，尚未提交。';
      }catch{if(epoch===ws.auth.epoch)s.message='未获剪贴板权限，请直接粘贴。';}
    }
    function bulk(verb){const ids=tx.urlBatch(verb),epoch=ws.auth.epoch;if(!ids.length)return;
      if(verb==='retry')void tx.applyUrlBatch(verb,ids,epoch);else batch.value={verb,ids,epoch};}
    function doBatch(){const b=batch.value;batch.value=null;if(b)void tx.applyUrlBatch(b.verb,b.ids,b.epoch);}
    watch(()=>[ws.auth.epoch,s.open,s.tab],()=>{batch.value=null;});
    return {tx,s,ws,inline,isAdmin,batch,bulk,doBatch,pasteUrls,exclusive,chooseOriginal,dialog,picker,chooseFolder,tabFirst,picked,phases,bytes,pct,mayPause,mayRetry,copy,limit,
      tab:name=>tx.selectSurfaceTab(name), items:computed(()=>s.tasks.slice(-limit.value).reverse())};
  },
  template:`
    <div class="ntx-root">
      <input ref="picker" type="file" multiple hidden @change="picked" @cancel.stop="picked">
      ${inline?'<section class="ntx ntx-inline" aria-labelledby="ntx-title" data-native-transfer-view>':'<dialog ref="dialog" class="ntx" aria-labelledby="ntx-title" @cancel.prevent="tx.close()" @click.self="tx.close()">'}
        <section v-if="s.open" class="ntx-inner">
          ${inline?'<header class="nv-page-title ntx-page-title"><div><p class="nv-kicker">工作台</p><h1 id="ntx-title">传输</h1></div><small v-if="tx.count" role="status">{{tx.count}} 项待处理</small></header>':
            '<header class="ntx-heading"><div><small>工作台</small><h2 id="ntx-title">传输面板</h2></div><button ref="tabFirst" type="button" aria-label="关闭传输面板" @click="tx.close()">关闭</button></header>'}
          <template v-if="exclusive">
            <h3>{{s.entry.kind==='retry'?'重试原传输':'核对传输入口'}}</h3>
            <p v-if="s.entry.name"><strong>{{s.entry.name}}</strong><br>{{bytes(s.entry.size)}} · {{s.entry.mode}} · {{s.entry.path || '根目录'}}</p>
            <p role="status">{{s.entry.text}}</p>
            <template v-if="s.entry.kind==='retry' && s.entry.ready">
              <p class="ntx-hint">不会自动重传、切换存储节点或目录。旧记录不保存密码，请核对本次分享设置。</p>
              <label>分享设置<select v-model="s.entry.shareChoice"><option disabled value="">请选择</option>
              <option v-if="!s.entry.requiresShare" value="plain">不设置分享保护（可用文件直链）</option><option value="protected">填写原短链、密码或有效期</option></select></label>
              <template v-if="s.entry.shareChoice==='protected'"><label>原短链别名<input v-model="s.entry.slug" maxlength="64"></label>
              <label>原访问密码<input v-model="s.entry.password" type="password" maxlength="200" autocomplete="off"></label>
              <label>原有效期<select v-model.number="s.entry.ttl"><option v-for="([v,t]) in [[0,'不限'],[3600,'1 小时'],[86400,'1 天'],[604800,'7 天'],[2592000,'30 天'],[31536000,'365 天']]" :value="v">{{t}}</option></select></label></template>
              <button type="button" :disabled="s.entry.checking || !s.entry.shareChoice" @click="chooseOriginal">{{s.entry.checking?'正在校验':'选择原文件并重试'}}</button>
            </template>
            <button v-if="isAdmin && s.entry.path!=null" type="button" @click="ws.navigate('files',{path:s.entry.path,scope:'folder',q:'',category:''});tx.close()">核对原目录</button>
            <button v-if="inline" type="button" @click="tx.ordinaryQueue()">退出此入口，进入普通队列</button>
          </template><template v-else>
          <div class="ntx-switch" role="group" aria-label="传输面板内容">
            <button v-for="([k,n]) in [['queue','队列'],['url',isAdmin?'URL 转存':'访客 URL 转存'],['history',isAdmin?'本机历史':'我的本机记录']]" :key="k"
              type="button" :aria-pressed="s.tab===k" @click="tab(k)">{{n}}</button>
          </div>
          <p v-if="s.message" class="ntx-msg" role="status">{{s.message}}</p>
          <template v-if="s.tab!=='history'">
            <p class="ntx-dest">目标目录 <strong>{{isAdmin?(s.path===null?'请先进入目标目录':s.path || '根目录'):'访客上传'}}</strong>
              <button v-if="inline && isAdmin" type="button" @click="ws.navigate('files',{path:s.path || '',scope:'folder',q:'',category:''})">去文件区选择目录</button></p>
            <details class="ntx-options"><summary>传输选项<span>{{s.nodes.find(n=>n.id===s.selected)?.label || '选择节点'}}</span></summary>
              <label>存储节点<select v-model="s.selected" @change="tx.cancelProbe();tx.savePreference('storageMode')"><option disabled value="">请选择</option>
                <option v-for="n in s.nodes" :key="n.id" :value="n.id">{{n.label}} · {{bytes(n.maxBytes)}}</option></select></label>
              <label v-if="isAdmin"><input v-model="s.parallel" @change="tx.savePreference('parallelUpload')" type="checkbox"> 并行传输</label>
              <label v-if="isAdmin"><input v-model="s.overflow" @change="tx.cancelProbe();tx.savePreference('overflowFallback')" type="checkbox"> 单文件超限时使用可用的备用节点</label>
              <label v-if="isAdmin"><input v-model="s.shareEnabled" type="checkbox"> 上传时设置分享选项</label>
              <template v-if="isAdmin && s.shareEnabled">
                <label>自定义短链<input v-model="s.slug" maxlength="64" placeholder="可选"></label>
                <label>访问密码<input v-model="s.password" type="password" maxlength="200" autocomplete="off" placeholder="可选"></label>
                <label>有效期<select v-model.number="s.ttl"><option v-for="([v,t]) in [[0,'不限'],[3600,'1 小时'],[86400,'1 天'],[604800,'7 天'],[2592000,'30 天'],[31536000,'365 天']]" :value="v">{{t}}</option></select></label>
              </template>
            </details>
          </template>
          <template v-if="s.tab==='queue'">
            <div class="ntx-actions"><button class="ntx-primary" type="button" :disabled="s.path===null" @click="tx.choose(s.path)">选择文件</button>
              <button type="button" :disabled="s.path===null" @click="chooseFolder">选择文件夹</button></div>
            <details v-if="s.tasks.some(r=>r.kind==='url')" class="ntx-options"><summary>批量操作 URL 任务</summary>
              <div class="ntx-actions"><button type="button" :disabled="!tx.urlBatch('retry').length" @click="bulk('retry')">重试可重试的失败项</button>
              <button type="button" :disabled="!tx.urlBatch('cancel').length" @click="bulk('cancel')">取消进行中或等待的 URL 任务…</button>
              <button type="button" :disabled="!tx.urlBatch('clear').length" @click="bulk('clear')">移除已结束的 URL 任务…</button></div>
              <div v-if="batch" class="ntx-msg" role="group"><p>{{batch.verb==='cancel'?'取消所选的':'只从队列移除'}} {{batch.ids.length}} 项。结果未定的任务不在其中。</p>
              <button type="button" @click="batch=null">返回</button> <button type="button" @click="doBatch">确认</button></div></details>
            <p v-if="!s.tasks.length && !s.observed.length" class="ntx-empty">还没有传输任务。选择文件或直接拖入，切换分区不会中断传输。</p>
            <ol v-if="s.tasks.length" class="ntx-list"><li v-for="r in items" :key="r.id">
              <div class="ntx-line"><strong>{{r.name}}</strong><small>{{r.status==='done'?'已保存':phases[r.status]}}</small></div>
              <small>{{r.storage}} · {{r.path || '根目录'}} <template v-if="r.total!=null"> · {{bytes(r.total)}}</template></small>
              <progress v-if="['running','done'].includes(r.status)" max="100" :value="pct(r) ?? undefined" :aria-label="r.name+'传输进度'"></progress>
              <p>{{r.status==='unknown'?r.detail:r.driver?.message || r.detail}}</p>
              <div class="ntx-row-actions">
                <button v-if="mayPause(r)" type="button" @click="tx.pause(r)">暂停</button>
                <button v-if="mayRetry(r)" type="button" @click="tx.retry(r)">{{r.status==='paused'?'继续':'重试'}}</button>
                <button v-if="['queued','running','paused'].includes(r.status)" type="button" @click="tx.cancel(r)">取消</button>
                <a v-if="r.status==='done' && r.link" :href="r.link" target="_blank" rel="noopener noreferrer">打开文件</a>
                <button v-if="r.status==='done' && r.link" type="button" @click="copy(r.link)">复制链接</button>
                <button v-if="r.status==='unknown' && (r.checking || tx.canInspect(r))" :disabled="r.checking" type="button" @click="tx.inspect(r)">{{r.checking?'正在核对…':'向服务器核对原任务'}}</button>
                <button v-if="r.status==='unknown' && isAdmin" type="button" @click="tx.close();ws.navigate('files',{path:r.path,scope:'folder',q:'',category:''})">核对目标目录</button>
              </div>
            </li></ol>
            <button v-if="s.tasks.length>limit" type="button" @click="limit+=60">显示更多</button>
            <details v-if="isAdmin" class="ntx-options" @toggle="$event.target.open && tx.refreshRecords()"><summary>本机传输回执</summary>
              <p class="ntx-hint">只在创建记录的浏览器可用。未确认的写入不会重传。</p><p v-if="!s.records.length">暂无其他传输回执。</p>
              <ol class="ntx-list"><li v-for="r in s.records.slice(0,limit)" :key="r.id"><div class="ntx-line"><strong>{{r.name}}</strong><small>{{r.status==='success'?'已成功':r.outcomeUnknown?'结果待核对':'失败'}}</small></div>
              <button type="button" @click="tx.reviewRecord(r.id)">{{r.status==='failed'&&!r.outcomeUnknown?'核对并选择原文件':'查看记录'}}</button></li></ol>
              <button v-if="s.records.length>limit" type="button" @click="limit+=60">显示更多回执</button></details>
            <details v-if="isAdmin && s.observed.length" :open="!s.tasks.length || undefined" class="ntx-options"><summary>下载与其他传输<span>{{s.observed.length}} 条</span></summary>
              <p class="ntx-hint">其他标签页和上次会话的任务只读；进度未确认不代表文件已保存。</p>
              <ol class="ntx-list"><li v-for="r in s.observed.slice(0,limit)" :key="r.id">
                <div class="ntx-line"><strong>{{r.name}}</strong><small>{{phases[r.status]}}</small></div>
                <small>{{{upload:'上传',download:'下载',move:'移动',airdrop:'隔空投送'}[r.kind]}} · {{r.local?'本标签页':'其他标签页 · 只读'}}</small>
                <div v-if="r.local" class="ntx-row-actions"><template v-for="([a,k,n]) in [['pause','canPause','暂停'],['resume','canResume','继续'],['retry','canRetry','重试'],['cancel','canCancel','取消']]">
                  <button v-if="r[k]" type="button" @click="tx.observedAction(r,a)">{{n}}</button></template></div>
              </li></ol>
            </details>
          </template>
          <form v-else-if="s.tab==='url'" class="ntx-url" @submit.prevent="tx.addLinks(s.urlText,s.path)">
            <label>文件直链<textarea v-model="s.urlText" @input="tx.cancelProbe()" rows="4" placeholder="每行一个 HTTP/HTTPS 链接，最多 20 个" required></textarea></label>
            <label>自定义文件名<input v-model="s.urlName" @input="tx.cancelProbe()" maxlength="255" placeholder="单个链接可用"></label>
            <label>来源页 Referer<input v-model="s.referer" @input="tx.cancelProbe()" placeholder="可选" type="url"></label>
            <p v-if="s.probeLabel" role="status">{{s.probeLabel}}</p>
            <div class="ntx-actions"><button type="button" @click="pasteUrls">粘贴链接</button><button type="button" :disabled="s.probing || !s.urlText.trim()" @click="tx.probe()">{{s.probing?'预检中…':'预检链接'}}</button>
              <button class="ntx-primary" type="submit" :disabled="s.path===null || !s.urlText.trim()">加入转存队列</button></div>
          </form>
          <transfer-history v-else :tx="tx" :workspace="ws" :bytes="bytes"/>
          </template>

        </section>
      ${inline?'</section>':'</dialog>'}
    </div>`,
};}

/** Single primary transfer content area. Mount exactly once with v-show, not
 * alongside TransferPanel. Stable picker and queue work while another tab is visible. */
export const TransferView=transferSurface(true);
/** Compatibility component for older staged hosts only; not used by the five primary sections. */
export const TransferPanel=transferSurface(false);
