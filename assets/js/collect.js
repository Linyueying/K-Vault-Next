import { collectMessage } from './collect-message.js';
(() => {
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
    icon.setAttribute('aria-hidden','true'); glyph.className='fas fa-file'; icon.append(glyph);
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
  async function retry(run,item) {
    for(let step=0;;step++) {
      try { return await run(); }
      catch(error){
        if(step>=3 || ![0,408,429,500,502,503,504].includes(error.httpStatus)) throw error;
        const wait=Math.max(800*2**step,error.retryAfter*1000);
        item.message='连接不稳定，'+Math.ceil(wait/1000)+' 秒后重试'; draw();
        await new Promise(resolve=>setTimeout(resolve,wait));
      }
    }
  }
  async function control(action,item) {
    const headers={Authorization:'Collect '+token,'X-Submission-Key':item.key};
    if(action==='init') {
      headers['X-File-Name']=encodeURIComponent(item.file.name);
      headers['X-File-Size']=String(item.file.size);
    }
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),40000);
    try {
      let response;
      try {
        response=await fetch('/api/collect?action='+action,{method:'POST',headers,credentials:'omit',cache:'no-store',signal:controller.signal,referrerPolicy:'no-referrer'});
      } catch { throw networkError(null,0,0); }
      const data=await response.json().catch(()=>null);
      if(!response.ok || !data) throw networkError(data,response.status,response.headers.get('Retry-After'));
      return data;
    } finally {clearTimeout(timer);}
  }
  function transmit(item,number,bytes) {
    return new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest(); xhr.open('POST','/api/collect?action=part&number='+number);
      xhr.timeout=285000; xhr.responseType='json';
      xhr.setRequestHeader('Authorization','Collect '+token);
      xhr.setRequestHeader('Content-Type','application/octet-stream');
      xhr.setRequestHeader('X-Submission-Key',item.key);
      xhr.upload.onprogress=e=>{
        item.uploaded=item.confirmed+Math.min(e.loaded,bytes.size);
        item.message=Math.floor(100*item.uploaded/item.file.size)+'% · 分片 '+number;
        if(item.uploaded===item.file.size) item.message='等待收件确认';
        draw();
      };
      xhr.onload=()=>{if(xhr.status===200 && xhr.response?.uploaded) resolve(); else reject(networkError(xhr.response,xhr.status,xhr.getResponseHeader('Retry-After')));};
      xhr.onerror=xhr.ontimeout=()=>reject(networkError(null,0,0));
      xhr.send(bytes);
    });
  }
  async function submit(item) {
    // Resume data lives on the server and is scoped to this random per-file
    // key. Only slice the requested part; never load the whole file into RAM.
    const state=await retry(()=>control('init',item),item);
    item.started=true;
    if(state.received) return;
    if(!Number.isSafeInteger(state.partBytes) || state.partBytes<1 || state.partBytes>16*1048576 ||
       state.totalParts!==Math.ceil(item.file.size/state.partBytes) || !Array.isArray(state.uploadedParts)) throw new Error('服务端分片配置无效。');
    const sent=new Set(state.uploadedParts);
    const sizeAt=n=>Math.min(state.partBytes,item.file.size-(n-1)*state.partBytes);
    item.confirmed=0;
    for(let n=1;n<=state.totalParts;n++) if(sent.has(n)) item.confirmed+=sizeAt(n);
    item.uploaded=item.confirmed; draw();
    for(let number=1;number<=state.totalParts;number++){
      if(sent.has(number))continue;
      const from=(number-1)*state.partBytes,bytes=item.file.slice(from,from+sizeAt(number));
      await retry(()=>transmit(item,number,bytes),item);
      item.confirmed+=bytes.size; item.uploaded=item.confirmed; draw();
    }
    item.message='正在确认完整文件'; draw();
    const result=await retry(()=>control('complete',item),item);
    if(!result.received) throw new Error('尚未确认收件，请重试。');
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
    const response=await fetch('/api/collect',{headers:{Authorization:'Collect '+token},credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
    const data=await response.json().catch(()=>null); if(!response.ok || !data) throw new Error(collectMessage(data,'链接不可用。'));
    limit=data.maxFileBytes; el('title').textContent=data.title;
    el('limit').textContent='单文件上限 '+(limit/1048576).toLocaleString()+' MiB · 截止 '+new Date(data.expiresAt).toLocaleString(); draw();
  }
  init().catch(e=>{el('limit').textContent=e.message;});
})();
