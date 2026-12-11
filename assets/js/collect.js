// @ts-check
import './upload-engine.js';
import { collectMessage } from './collect-message.js';

/**
 * 收件页的待提交文件（selected.files 映射而来；上传过程中补充进度字段）。
 * @typedef {{
 *   file: File, valid: boolean, key: string, message: string,
 *   started?: boolean, done?: boolean, failed?: boolean, running?: boolean,
 *   uploaded?: number, confirmed?: number
 * }} CollectItem
 */

/**
 * 收件失败的错误（Error 附带 HTTP 状态与服务端 Retry-After 秒数）。
 * @typedef {Error & {httpStatus?: number, retryAfter?: number}} CollectError
 */

/** @typedef {{index: number, number: number, start: number, end: number, size: number}} CollectPlanPart */

/**
 * 分片计划（upload-engine.js 的 createPlan 返回）。
 * @typedef {{
 *   size: number, partSize: number, totalParts: number, done: Set<number>,
 *   range: (index: number) => CollectPlanPart
 * }} CollectPlan
 */

/** @typedef {{confirmedBytes: number, displayBytes: number}} CollectProgress */

/**
 * 分片发送通道（upload-engine.js 的 runParts 传入；report 上报已发字节，
 * reset 清零本通道计数，snapshot 取当前进度）。
 * @typedef {{
 *   report: (loaded: number) => void,
 *   reset: () => void,
 *   snapshot: () => CollectProgress,
 *   canRetry: () => boolean
 * }} CollectLane
 */

/**
 * 收件页用到的上传引擎接口（upload-engine.js；本文件只用下列方法）。
 * @typedef {{
 *   fetchJson: (url: string, options?: {timeoutMs?: number, request?: RequestInit, parse?: (response: Response) => Promise<any>, fetcher?: (input: RequestInfo|URL, init?: RequestInit) => Promise<Response>}) => Promise<{response: Response, data: any}>,
 *   xhrJson: (url: string, options?: {body?: any, timeoutMs?: number, headers?: Record<string, string>, onProgress?: (loaded: number, total: number) => void, onBytes?: (loaded: number) => void, onSent?: () => void, signal?: AbortSignal, method?: string, withCredentials?: boolean}) => Promise<{status: number, ok: boolean, data: any, text: string, retryAfter: string|null}>,
 *   createPlan: (input: {size: number, partSize: number, totalParts: number, confirmed?: number[]}) => CollectPlan,
 *   runParts: (plan: CollectPlan, options: {concurrency?: number, onProgress?: (progress: CollectProgress, part?: CollectPlanPart) => void, send: (part: CollectPlanPart, lane: CollectLane) => Promise<void>, onConfirmed?: (part: CollectPlanPart, result: unknown, progress: CollectProgress) => void}) => Promise<{confirmedBytes: number, displayBytes: number, complete: boolean}>,
 *   retry: (operation: (attempt: number) => Promise<any>, options: {maxAttempts: number, assertActive?: () => void, onFailure?: (error: any, info: {attempt: number, remaining: number}) => Promise<string|undefined>}) => Promise<any>,
 *   computeProgressPercent: (displayBytes: number, fileSize: number) => number
 * }} CollectEngine
 */

/**
 * 共享层里收件页用到的接口（app-core.js）。
 * @typedef {{fileIconClass: (name: string, mime?: string, isFolder?: boolean) => string}} KVaultCollectApi
 */

(() => {
  // app-core.js 与 upload-engine.js 已先行加载并安装 window.KVault /
  // window.KVaultUploadEngine（collect.html 里 app-core.js 在 collect.js
  // 模块之前执行，模块脚本本身也在文档解析完成后才运行）。
  const engine = /** @type {CollectEngine} */ (/** @type {any} */ (window).KVaultUploadEngine);
  const KVault = /** @type {KVaultCollectApi} */ (/** @type {any} */ (window).KVault);
  /**
   * @param {string} id - 元素 id
   * @returns {HTMLElement|null}
   */
  const el = id => document.getElementById(id);
  const token = location.hash.slice(1);
  // collect.html 里的元素类型：files 是 file 输入框，pick/send/cancel 是按钮，
  // queue/status/title/limit 是普通容器，按实际类型转换。
  const selected = /** @type {HTMLInputElement} */ (el('files'));
  const pick = /** @type {HTMLButtonElement} */ (el('pick'));
  const send = /** @type {HTMLButtonElement} */ (el('send'));
  const queue = /** @type {HTMLElement} */ (el('queue'));
  const status = /** @type {HTMLElement} */ (el('status'));
  const cancel = /** @type {HTMLButtonElement} */ (el('cancel'));
  /** @type {CollectItem[]} */
  let items = [];
  let limit = 0;
  let busy = false;
  /** @type {CollectItem[]|null} */
  let builtFor = null;
  /** @type {{li: HTMLLIElement, detail: HTMLElement, progress: HTMLProgressElement}[]} */
  let rows = [];
  /**
   * 新建一条待提交文件的展示行。
   * @param {CollectItem} item - 待提交文件
   * @returns {{li: HTMLLIElement, detail: HTMLElement, progress: HTMLProgressElement}} 行元素与状态/进度控件
   */
  function makeRow(item) {
    const li=document.createElement('li'),icon=document.createElement('span');
    const glyph=document.createElement('i'),body=document.createElement('div');
    const name=document.createElement('strong'),meta=document.createElement('div'),detail=document.createElement('span');
    const progress=document.createElement('progress');
    li.className='kv-transfer-card'; icon.className='kv-transfer-card__icon';
    icon.setAttribute('aria-hidden','true'); glyph.className=KVault.fileIconClass(item.file.name,item.file.type); icon.append(glyph);
    body.className='kv-transfer-card__body'; name.className='kv-transfer-card__name';
    name.textContent=item.file.name; name.title=item.file.name;
    meta.className='kv-transfer-card__meta'; detail.className='kv-transfer-card__status';
    progress.className='kv-transfer-progress'; progress.max=item.file.size || 1;
    progress.setAttribute('aria-label','上传进度：'+item.file.name);
    meta.append(detail); body.append(name,meta,progress); li.append(icon,body);
    return {li,detail,progress};
  }
  /**
   * 按当前 items 重绘队列与各行状态（行结构变化时重建整列）。
   * @returns {void}
   */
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
  /**
   * 把一次失败包成可展示的错误（状态码与 Retry-After 供重试逻辑用）。
   * @param {any} payload - 服务端响应体（错误信封或任意 JSON）
   * @param {number} httpStatus - HTTP 状态码（网络中断时为 0）
   * @param {unknown} retryAfter - 服务端 Retry-After（秒数或响应头字符串）
   * @returns {CollectError}
   */
  function networkError(payload,httpStatus,retryAfter) {
    const error = /** @type {CollectError} */ (new Error(collectMessage(payload,httpStatus===429?'收件繁忙，请稍后重试。':'网络中断，可以重试本批次。')));
    error.httpStatus=httpStatus;
    error.retryAfter=Math.min(Math.max(Number(retryAfter)||0,0),60);
    return error;
  }
  /**
   * 带重试地执行一次操作（最多 4 次；只重试明确可恢复的传输/状态错误）。
   * @param {() => Promise<any>} run - 待执行的操作
   * @param {CollectItem} item - 待提交文件（重试时刷新其提示文案）
   * @param {(() => void)|undefined} [reset] - 重试前清零本通道计数
   * @returns {Promise<any>} 操作的返回值
   */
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
  /**
   * 调收件控制接口（init / complete / abort）。
   * @param {string} action - 动作名
   * @param {CollectItem} item - 待提交文件
   * @returns {Promise<any>} 服务端返回的 JSON
   */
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
  /**
   * 传一个分片（单分片 XHR；非 200 或未确认上传即按失败处理）。
   * @param {CollectItem} item - 待提交文件
   * @param {number} number - 分片编号（从 1 起）
   * @param {Blob} bytes - 分片内容
   * @param {(loaded: number) => void} onProgress - 已发字节回调
   * @returns {Promise<void>}
   */
  async function transmit(item,number,bytes,onProgress) {
    let result;
    try {
      result=await engine.xhrJson('/api/collect?action=part&number='+number,{body:bytes,timeoutMs:285000,
        headers:{Authorization:'Collect '+token,'Content-Type':'application/octet-stream','X-Submission-Key':item.key},
        onProgress:loaded=>onProgress(loaded)});
    } catch {throw networkError(null,0,0);}
    if(result.status!==200 || !result.data?.uploaded)throw networkError(result.data,result.status,result.retryAfter);
  }
  /**
   * 提交一个文件（初始化 → 按计划逐片传 → 确认收件）。
   * @param {CollectItem} item - 待提交文件
   * @returns {Promise<void>}
   */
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
  /**
   * 读收件链接的限制（校验 token、取单文件上限与标题/截止时间）。
   * @returns {Promise<void>}
   */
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
  /**
   * 检查收件链接是否可用（失败时在页面上显示原因，符合条件时露出重试入口）。
   * @returns {Promise<void>}
   */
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
