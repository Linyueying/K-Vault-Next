// @ts-check
import '../index-url-transfer.js';

/** @param {string} value @param {string} message @returns {URL} */
function httpSource(value, message) {
  let url;
  try { url=new URL(value); } catch { throw Error(message); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error(message);
  return url;
}

/** Validate both preflight and queue input without persisting private source URLs.
 * @param {string} raw
 * @param {{urlName:string,referer:string}} fields
 * @returns {{name:string,referer:string,urls:string[]}}
 */
export function parseTransferUrls(raw, fields) {
  const name=fields.urlName.trim(), referer=fields.referer.trim();
  if (name && (name.length>255 || /[\\/:?#&=\u0000-\u001f\u007f]/.test(name))) throw Error('请输入不含路径或链接的文件名。');
  if (referer) httpSource(referer,'来源页必须是无用户名和密码的 HTTP/HTTPS 链接。');
  const urls=new Set();
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    urls.add(httpSource(token,'请输入有效的 HTTP/HTTPS 文件直链。').href);
  }
  if (!urls.size || urls.size>20) throw Error('每批可加入 1 至 20 个链接。');
  return {name,referer,urls:[...urls]};
}

/** Build only the request payload; auth, cancellation and session-scoped reuse stay in the queue.
 * @param {string} url @param {string} name @param {string} referer
 * @param {string} storageMode @param {string} fallback
 * @returns {{action:string,url:string,fileName:string,referer?:string,customFileName?:string,storageMode:string,overflowFallback:boolean,overflowFallbackMode:string}}
 */
export function urlProbeBody(url,name,referer,storageMode,fallback) {
  return {action:'probe',url,fileName:name || new URL(url).pathname.split('/').pop() || 'remote_file',
    referer:referer || undefined,customFileName:name || undefined,storageMode,overflowFallback:!!fallback,overflowFallbackMode:fallback};
}

// Bind the existing Range/Telegram/NDJSON state machine to ONE row of the native
// queue. It owns source probes, server part receipts, recovery and cooldown.
// Do not mount the old console, start its scheduler, or allocate another lane.
/**
 * @param {any} binding Auth-bound engine, transport, admission and receipt hooks.
 * @param {any} item A single admitted URL, destination and options snapshot.
 * @returns {{task:any, run:()=>Promise<void>, pause:()=>void, cancel:()=>Promise<void>, requeue:()=>void, canInspect:()=>boolean, inspect:(signal:AbortSignal)=>Promise<void>, stop:()=>void, label:()=>string, percent:()=>number|null}}
 */
export function bindUrlTask(binding, item) {
  const {engine, protocol, role, fetcher, guard, publish, origin, reactive, win} = binding;
  const nop = () => {};
  const legacy = win.KVaultUploadUrlTransfer({
    UploadEngine:engine, r2UploadWindow:protocol.r2UploadWindow, withR2RequestSlot:protocol.withR2RequestSlot,
    withTelegramSlot:protocol.withTelegramSlot, trackWorkbenchUpload:nop, finishWorkbenchUpload:nop,
    workbenchSnapshot:() => ({}), settledUpload:new Set(),
  }).methods;
  // Keep the accepted init contract private to this row. Changing a picker,
  // source field, folder or storage preference cannot redirect a later lookup.
  let sentInit=null, original=null;
  const host = {
    ...legacy, baseURL:origin, workspaceRole:role, urlTasks:[], urlMaxConcurrency:1,
    folderPath:item.path, storageMode:item.storage, overflowFallbackActive:!!item.fallback, overflowFallbackMode:item.fallback,
    guestUploadConfig:role === 'admin' ? null : {}, buildShareOptions:() => item.share,
    get workspaceSessionExpired() { return !binding.current(); },
    guardNewUpload:() => { guard(); return true; }, guardUploadAllowed:() => { guard(); return true; },
    // The outer queue schedules file and URL work together and preserves row identity.
    pumpUrlQueue:nop, ensureUrlTicker:nop, stopUrlTicker:nop, showToast:nop,
    measureUpload:(task, field, fn) => win.KVaultUploadMetrics ? win.KVaultUploadMetrics.measure(task,field,fn) : fn(),
    measureUploadRetry:(task, cooldown, fn) => host.measureUpload(task, cooldown ? 'cooldownMs' : 'retryWaitMs', fn),
    get urlActiveCount() { return host.urlTasks.filter(t => !['canceled','failed','done','paused'].includes(t.phase)).length; },
    uploadResponseError:engine.uploadResponseError, parseRetryAfterMs:engine.parseRetryAfterMs, formatRetryReason:engine.formatRetryReason,
    recordUploadAccessError:(error) => {
      if (error?.status===401 && role==='admin') binding.expire();
      if(error?.retryAfterMs>0) task.nativeCooldownUntil=Date.now()+error.retryAfterMs;
      return '';
    },
    workspaceUrlFetch:(url,init)=>{
      if(new URL(url,origin).pathname==='/api/chunked-upload/init'){
        sentInit=null;try{sentInit=JSON.parse(init.body);}catch{}
      }
      return fetcher(url,init);
    },
    onUrlOriginalSession:(id,fileId,storage)=>{
      const input=sentInit;
      if(!input || input.fileId!==fileId || input.storageMode!==storage || input.folderPath!==item.path ||
        !/^[0-9a-f]{16,64}$/i.test(id) || !input.rangeSource?.url)return;
      original={id,storage,size:input.fileSize,body:JSON.stringify({...input,uploadId:id,resume:true,resumeOnly:true,recoverCompleted:true})};
    },
    prepareTelegramSend:(part, signal, onWait, task, pacing) => engine.prepareTelegramSend(part, {
      endpoint:'/api/manage/upload/prepare', signal, onWait, task, pacing, doc:win.document, fetcher,
      perfNow:() => performance.now(), dateNow:Date.now, metrics:win.KVaultUploadMetrics,
      measure:(field, fn) => host.measureUpload(task, field, fn),
      sleep:(ms, sig, tick) => engine.sleepWithSignal(ms, sig, tick),
    }),
    startTelegramPart:(task, pacing) => engine.startTelegramPart(task, pacing, win.KVaultUploadMetrics, () => performance.now()),
    noteTelegramReceipt:(pacing, receipt) => engine.noteTelegramReceipt(pacing, receipt, () => performance.now()),
    async readUrlTransfer(response, task, signal) {
      const reply = await legacy.readUrlTransfer.call(host, response, task, signal);
      const cooldown=engine.parseRetryAfterMs(response.headers?.get('Retry-After'));
      if(cooldown>0)task.nativeCooldownUntil=Date.now()+cooldown;
      // A gateway returning a bare failure after dispatch is not proof of rollback.
      if (reply.status >= 500 || reply.status === 408) {
        const code = reply.data?.code || reply.data?.error?.code;
        if (!code || task.singleDispatched && !['TG_RATE_LIMITED'].includes(code)) throw engine.unknownCompletion();
      }
      return reply;
    },
    applyUrlTaskSuccess(task, receipt, storage) {
      const record = publish(receipt, storage);
      task.storage = storage; task.resultUrl = record.url; task.receivedBytes = task.totalBytes = record.size;
      task.fileName = record.name; task.uploadId = ''; task.phase = 'done'; task.finishedAt = Date.now();
      delete task.pendingUrlComplete; delete task.reconcileOnly;
    },
  };
  legacy.enqueueUrlItems.call(host, [{url:item.url, customFileName:item.name, referer:item.referer, probe:item.probe}]);
  const task = reactive(host.urlTasks[0]);
  host.urlTasks = [task]; host.urlTransfer = task;
  const canInspect=()=>role==='admin' && !!original && task.uploadId===original.id && !!task.rangeChunked && !task.cancelPending;
  async function inspect(signal) {
    guard();if(!canInspect())throw engine.unknownCompletion();const pinned=original;
    // Server guarantees resumeOnly may read the original or reject, but cannot
    // initialize a replacement. No new range request or complete on this path.
    const {response,data}=await engine.fetchJson('/api/chunked-upload/init',{fetcher,timeoutMs:engine.controlTimeoutMs('resume',pinned.storage),
      request:{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},signal,body:pinned.body}});
    guard();signal.throwIfAborted();
    if(response.status===429)task.nativeCooldownUntil=Date.now()+engine.parseRetryAfterMs(response.headers.get('Retry-After'));
    if(original!==pinned || !canInspect() || !response.ok || data?.completed!==true || !data.result?.src ||
      (data.uploadId&&data.uploadId!==pinned.id) || (data.storageMode&&data.storageMode!==pinned.storage) ||
      [data.result.size,data.result.fileSize].some(n=>n!=null && n!==pinned.size))throw engine.unknownCompletion();
    host.applyUrlTaskSuccess(task,data.result,pinned.storage);
  }
  return {task,canInspect,inspect, run:() => host.runUrlTask(task), pause:() => host.pauseUrlTask(task), cancel:() => host.cancelUrlTask(task),
    requeue:() => host.requeueUrlTask(task), stop:() => host._urlAborts?.get(task.id)?.abort(),
    label:() => host.urlTaskPhaseLabel(task), percent:() => host.urlTaskPercent(task)};
}
