import { collectMessage } from './collect-message.js';
(() => {
  const el=id=>document.getElementById(id),status=el('status'),root='/api/manage/collect';
  let linkOffset=0,entryOffset=0,chosen=null;
  const form=el('create'); form.elements.folderPath.value=new URLSearchParams(location.search).get('folder')||'';
  const say=text=>{status.textContent=text;};
  async function api(payload,offset=0) {
    const response=await fetch(payload?root:root+'?offset='+offset,{method:payload?'POST':'GET',credentials:'same-origin',cache:'no-store',headers:payload?{'Content-Type':'application/json'}:{},body:payload?JSON.stringify(payload):undefined});
    if(response.status===401){el('login').hidden=false; throw new Error('请先登录管理后台，再回来刷新。');}
    const data=await response.json().catch(()=>null);
    if (!response.ok || !data) throw new Error(collectMessage(data,'操作失败，请检查设置后重试。'));
    return data;
  }
  function run(fn) {return async event=>{const button=event?.currentTarget;if(button instanceof HTMLButtonElement)button.disabled=true;
    try{await fn();}catch(error){say(error.message);}finally{if(button instanceof HTMLButtonElement)button.disabled=false;}};}
  function button(label,action){const b=document.createElement('button');b.type='button';b.className='subtle';b.textContent=label;b.addEventListener('click',run(action));return b;}
  function item(label,detail){const li=document.createElement('li'),title=document.createElement('span'),sub=document.createElement('small');title.textContent=label;sub.textContent=detail;li.append(title,sub);return li;}
  async function list(more=false) {
    const offset=more?linkOffset:0,data=await api(null,offset),box=el('links');
    if(!more) box.replaceChildren();
    for(const link of data.links) {
      const closed=link.revoked || link.expires_at<=Date.now();
      const li=item(link.title,(closed?'已关闭':'正在收件')+' · '+(link.folder_path||'根目录')+' · '+new Date(link.expires_at).toLocaleString());
      li.append(button('查看收件',async()=>{chosen=link;await entries();el('inbox').scrollIntoView({block:'start'});}));
      if(!closed)li.append(button('撤销链接',async()=>{if(!confirm('立即停止接收新文件？已投递的文件会保留。'))return;await api({action:'revoke',id:link.id});say('链接已撤销。');await list();}));
      box.append(li);
    }
    if(!offset && !data.links.length)box.textContent='还没有收文件链接。';
    linkOffset=offset+data.links.length;el('more-links').hidden=!data.hasMore;
  }
  async function entries(more=false) {
    if(!chosen)return;
    const link=chosen,offset=more?entryOffset:0,data=await api({action:'submissions',id:link.id,offset});
    if(chosen!==link)return;
    el('inbox').hidden=false;el('inbox-title').textContent=link.title+' · 收件记录';
    const box=el('entries');if(!more)box.replaceChildren();
    for(const e of data.entries){
      const label={received:'待处理',accepted:'已接收',discard:'待清理',rejected:'已拒收'}[e.state]||e.state;
      const li=item(e.name,label+' · '+e.bytes.toLocaleString()+' 字节');
      if(e.state==='received'){
        const a=document.createElement('a');a.href=root+'?download='+encodeURIComponent(e.id);a.textContent='下载检查';li.append(a,document.createTextNode(' '));
        li.append(button('接收到目录',async()=>{if(!confirm('接收到「'+(link.folder_path||'根目录')+'」？如果此目录已分享，其他人可能看到这个文件。'))return;await api({action:'accept',id:e.id});say('已接收，文件可在目录中查看。');await entries();}));
        li.append(button('拒收并删除',async()=>{if(!confirm('删除暂存的文件内容？文件名、大小和投递记录仍会保留，此操作不可撤销。'))return;await api({action:'reject',id:e.id});say('已拒收。');await entries();}));
      }box.append(li);
    }
    if(!offset && !data.entries.length)box.textContent='还没有已投递的文件。';
    entryOffset=offset+data.entries.length;el('more-entries').hidden=!data.hasMore;
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();const submit=form.querySelector('button');if(submit.disabled)return;submit.disabled=true;
    try {const v=Object.fromEntries(new FormData(form));const result=await api({action:'create',title:v.title,folderPath:v.folderPath,days:Number(v.days),maxFiles:Number(v.maxFiles),maxFileBytes:Number(v.fileMiB)*1048576,maxTotalBytes:Number(v.totalMiB)*1048576});
      el('secret').value=result.url;el('new-link').hidden=false;el('secret').focus();el('secret').select();say('链接已创建。只发给需要投递的人。');await list();
    }catch(error){say(error.message);}finally{submit.disabled=false;}
  });
  el('copy').addEventListener('click',run(async()=>{el('secret').select();try{await navigator.clipboard.writeText(el('secret').value);say('已复制。');}catch{say('链接已选中，请手动复制。');}}));
  el('hide').addEventListener('click',()=>{el('secret').value='';el('new-link').hidden=true;});
  el('refresh').addEventListener('click',run(async()=>{await list();await entries();}));
  el('cleanup').addEventListener('click',run(async()=>{const r=await api({action:'cleanup'});say('本批已清理 '+r.cleaned+' / '+r.examined+' 条。');await entries();}));
  el('more-links').addEventListener('click',run(()=>list(true)));el('more-entries').addEventListener('click',run(()=>entries(true)));
  list().catch(e=>say(e.message));
})();
