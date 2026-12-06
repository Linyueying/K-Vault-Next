import { collectMessage } from './collect-message.js';
(() => {
  const el=id=>document.getElementById(id);
  const token=location.hash.slice(1);
  const selected=el('files'),send=el('send'),queue=el('queue'),status=el('status');
  let items=[],limit=0,busy=false;
  function draw() {
    queue.replaceChildren();
    for (const item of items) {
      const li=document.createElement('li'),line=document.createElement('span');
      line.textContent=item.file.name+' · '+item.message; li.append(line);
      if (item.running) { const progress=document.createElement('progress'); progress.max=100; progress.value=item.percent; progress.setAttribute('aria-label','上传进度'); li.append(progress); }
      queue.append(li);
    }
    send.disabled=busy || !items.some(x=>!x.done && x.valid);
    selected.disabled=busy || !limit;
  }
  selected.addEventListener('change',()=>{
    items=Array.from(selected.files).slice(0,50).map(file=>{
      const valid=file.size>0 && file.size<=limit;
      return {file,valid,key:crypto.randomUUID(),message:valid?'等待提交':'不符合文件大小限制'};
    }); status.textContent=selected.files.length>50?'每批最多选择 50 个文件。':''; draw();
  });
  function transmit(item) {
    return new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest(); xhr.open('POST','/api/collect');
      xhr.timeout=90000; xhr.responseType='json';
      xhr.setRequestHeader('Authorization','Collect '+token);
      xhr.setRequestHeader('Content-Type','application/octet-stream');
      xhr.setRequestHeader('X-File-Name',encodeURIComponent(item.file.name));
      xhr.setRequestHeader('X-File-Size',String(item.file.size));
      xhr.setRequestHeader('X-Submission-Key',item.key);
      xhr.upload.onprogress=e=>{if(e.lengthComputable){item.percent=Math.floor(100*e.loaded/e.total); item.message=item.percent===100?'等待收件确认':item.percent+'%'; draw();}};
      xhr.onload=()=>{if(xhr.status===201 && xhr.response?.received) resolve(); else reject(new Error(collectMessage(xhr.response,'提交失败，请稍后重试。')));};
      xhr.onerror=xhr.ontimeout=()=>reject(new Error('网络中断，可以重试本批次。'));
      xhr.send(item.file);
    });
  }
  send.addEventListener('click',async()=>{
    if(busy) return;
    busy=true; status.textContent='正在提交，请保持页面打开。'; draw();
    for (const item of items) {
      if (!item.valid || item.done) continue;
      item.running=true; item.percent=0; item.message='正在上传'; draw();
      try {await transmit(item); item.done=true; item.message='已投递';}
      catch(error){item.message=error.message; item.running=false; draw(); break;}
      item.running=false; draw();
    }
    busy=false; status.textContent='已投递 '+items.filter(i=>i.done).length+' 个文件。'; draw();
  });
  async function init(){
    if(!/^[a-f0-9]{64}$/.test(token)) throw new Error('链接不完整，请重新打开收件人发来的完整链接。');
    const response=await fetch('/api/collect',{headers:{Authorization:'Collect '+token},credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
    const data=await response.json(); if(!response.ok) throw new Error(collectMessage(data,'链接不可用。'));
    limit=data.maxFileBytes; el('title').textContent=data.title;
    el('limit').textContent='单文件上限 '+(limit/1048576).toLocaleString()+' MiB · 截止 '+new Date(data.expiresAt).toLocaleString(); draw();
  }
  init().catch(e=>{el('limit').textContent=e.message;});
})();
