import './upload-engine.js';
import { collectMessage } from './collect-message.js';
(() => {
  const engine=window.KVaultUploadEngine;
  const el=id=>document.getElementById(id);
  const token=location.hash.slice(1);
  const selected=el('files'),pick=el('pick'),send=el('send'),queue=el('queue'),status=el('status'),cancel=el('cancel');
  let items=[],limit=0,busy=false,builtFor=null,rows=[];
  function makeRow(item) {
    const li=document.createElement('li'),icon=document.createElement('span');
    const glyph=document.createElement('i'),body=document.createElement('div');
    const name=document.createElement('strong'),meta=document.createElement('div'),detail=document.createElement('span');
    const progress=document.createElement('progress');
    li.className='kv-transfer-card'; icon.className='kv-transfer-card__icon';
    icon.setAttribute('aria-hidden','true'); glyph.className=window.KVault.fileIconClass(item.file.name,item.file.type); icon.append(glyph);
    body.className='kv-transfer-card__body'; name.className='kv-transfer-card__name';
    name.textContent=item.file.name; name.title=item.file.name;
    meta.className='kv-transfer-card__meta'; detail.className='kv-transfer-card__status';
    progress.className='kv-transfer-progress'; progress.max=item.file.size || 1;
    progress.setAttribute('aria-label','上传进度：'+item.file.name);
    meta.append(detail); body.append(name,meta,progress); li.append(icon,body);
    return {li,detail,progress};
  }
  function draw() {
    if (builtFor!==items) {
      builtFor=items; rows=items.map(makeRow);
      queue.replaceChildren(...rows.map(({li})=>li));
    }
    for (let i=0;i<items.length;i++) {
      const item=items[i],{detail,progress}=rows[i];
      const failed=Boolean(item.failed||(!item.done&&!item.valid&&item.message!=='已取消'));
      detail.classList.toggle('kv-transfer-card__status--success',Boolean(item.done));
      detail.classList.toggle('kv-transfer-card__status--error',failed);
      if (detail.textContent!==item.message) detail.textContent=item.message;
      progress.classList.toggle('is-done',Boolean(item.done));
      progress.classList.toggle('is-err',failed);
      progress.hidden=!(item.running || item.done || item.uploaded>0);
      const amount=item.done ? item.file.size : (item.uploaded || 0);
      if (progress.value!==amount) progress.value=amount;
    }
    send.disabled=busy || !items.some(x=>!x.done && x.valid);
    const unfinished=items.some(x=>x.started && !x.done);
    selected.disabled=busy || !limit || unfinished;
    pick.disabled=selected.disabled;
    cancel.hidden=!unfinished; cancel.disabled=busy;
  }
  pick.addEventListener('click',()=>{if(!selected.disabled)selected.click();});
  selected.addEventListener('change',()=>{
    items=Array.from(selected.files).slice(0,50).map(file=>{
      const valid=file.size>0 && file.size<=limit;
      return {file,valid,key:crypto.randomUUID(),message:valid?'等待提交':'不符合文件大小限制'};
    });
    status.textContent=selected.files.length>50?'每批最多选择 50 个文件。':'';
    draw();
  });
  function networkError(payload,httpStatus,retryAfter) {
    const error=new Error(collectMessage(payload,httpStatus===429?'收件繁忙，请稍后重试。':'网络中断，可以重试本批次。'));
    error.httpStatus=httpStatus;
    error.retryAfter=Math.min(Math.max(Number(retryAfter)||0,0),60);
    return error;
  }
  function retry(run,item,reset) {
    return engine.retry(run,{maxAttempts:4,onFailure:async(error,{attempt,remaining})=>{
      reset?.();
      // 409 may be an ambiguous Telegram send to reconcile server-side.
      // Only the protocol's explicitly recoverable transport/status errors
      // may be retried automatically with the original submission key.
      if(!remaining || ![0,408,429,500,502,503,504].includes(error.httpStatus))return;
      const wait=Math.max(800*2**(attempt-1),error.retryAfter*1000);
      item.message='连接不稳定，'+Math.ceil(wait/1000)+' 秒后重试'; draw();
      await new Promise(resolve=>setTimeout(resolve,wait));
      return 'retry';
    }});
  }
  async function control(action,item) {
    const headers={Authorization:'Collect '+token,'X-Submission-Key':item.key};
    if(action==='init') {
      headers['X-File-Name']=encodeURIComponent(item.file.name);
      headers['X-File-Size']=String(item.file.size);
    }
    let result;
    try {
      result=await engine.fetchJson('/api/collect?action='+action,{timeoutMs:40000,
        request:{method:'POST',headers,credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'},
        parse:response=>response.json().catch(()=>null)});
    } catch {throw networkError(null,0,0);}
    const {response,data}=result;
    if(!response.ok || !data)throw networkError(data,response.status,response.headers.get('Retry-After'));
    return data;
  }
  async function transmit(item,number,bytes,onProgress) {
    let result;
    try {
      result=await engine.xhrJson('/api/collect?action=part&number='+number,{body:bytes,timeoutMs:285000,
        headers:{Authorization:'Collect '+token,'Content-Type':'application/octet-stream','X-Submission-Key':item.key},
        onProgress:loaded=>onProgress(loaded)});
    } catch {throw networkError(null,0,0);}
    if(result.status!==200 || !result.data?.uploaded)throw networkError(result.data,result.status,result.retryAfter);
  }
  async function submit(item) {
    const state=await retry(()=>control('init',item),item);
    item.started=true;
    if(state.received)return;
    if(state.partBytes>16*1048576 || !Array.isArray(state.uploadedParts))throw new Error('服务端分片配置无效。');
    const plan=engine.createPlan({size:item.file.size,partSize:state.partBytes,totalParts:state.totalParts,
      confirmed:state.uploadedParts.filter(Number.isInteger).map(number=>number-1)});
    await engine.runParts(plan,{
      concurrency:1,
      onProgress:progress=>{item.confirmed=progress.confirmedBytes; item.uploaded=progress.displayBytes; draw();},
      send:(part,lane)=>{
        const bytes=item.file.slice(part.start,part.end);
        return retry(()=>transmit(item,part.number,bytes,loaded=>{
          lane.report(loaded);
          const sent=lane.snapshot().displayBytes;
          item.message=sent===item.file.size?'等待收件确认':
            engine.computeProgressPercent(sent,item.file.size)+'% · 分片 '+part.number;
          draw();
        }),item,lane.reset);
      },
    });
    item.message='正在确认完整文件'; draw();
    const result=await retry(()=>control('complete',item),item);
    if(!result.received)throw new Error('尚未确认收件，请重试。');
  }
  send.addEventListener('click',async()=>{
    if(busy) return;
    busy=true; status.textContent='正在逐片提交，请保持页面打开。'; draw();
    for (const item of items) {
      if (!item.valid || item.done) continue;
      item.running=true; item.failed=false; item.uploaded=0; item.message='准备上传'; draw();
      try {await submit(item); item.done=true; item.message='已投递';}
      catch(error){item.message=error.message; item.failed=true; item.running=false; draw(); break;}
      item.running=false; draw();
    }
    busy=false;
    const left=items.some(i=>!i.done && i.valid);
    send.textContent=left?'重试 / 继续提交':'开始提交';
    status.textContent='已投递 '+items.filter(i=>i.done).length+' 个文件。'+(left?'保留本页文件选择即可继续。':'');
    draw();
  });
  cancel.addEventListener('click',async()=>{
    if(busy || !confirm('取消尚未投递的文件？已经收到的文件不受影响。'))return;
    busy=true; draw();
    try{
      for(const item of items){
        if(!item.started || item.done)continue;
        const result=await retry(()=>control('abort',item),item);
        item.started=false; item.valid=false; item.failed=false; item.done=Boolean(result.received);
        item.message=item.done?'已投递':'已取消';
      }
      status.textContent='未完成的投递已取消。';
    }catch(error){status.textContent=error.message;}
    finally{busy=false;draw();}
  });
  async function init(){
    if(!/^[a-f0-9]{64}$/.test(token)) throw new Error('链接不完整，请重新打开收件人发来的完整链接。');
    const {response,data}=await engine.fetchJson('/api/collect',{timeoutMs:40000,
      request:{headers:{Authorization:'Collect '+token},credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'},
      parse:response=>response.json().catch(()=>null)});
    if(!response.ok) throw Object.assign(new Error(collectMessage(data,'链接不可用。')), {status:response.status});
    if(!data || !Number.isFinite(data.maxFileBytes) || data.maxFileBytes<=0) throw new Error('暂时无法读取收件限制。');
    limit=data.maxFileBytes; el('title').textContent=data.title;
    el('limit').textContent='单文件上限 '+(limit/1048576).toLocaleString()+' MiB · 截止 '+new Date(data.expiresAt).toLocaleString(); draw();
  }
  const retryLimit=el('retry-limit');
  async function checkLink(){
    retryLimit.hidden=true;
    el('limit').textContent='正在检查收件链接…';
    try { await init(); }
    catch(e) {
      el('limit').textContent=e.message;
      retryLimit.hidden=!/^[a-f0-9]{64}$/.test(token) || (e.status>=400 && e.status<500 && ![408,429].includes(e.status));
    }
  }
  retryLimit.addEventListener('click',checkLink);
  void checkLink();
})();
