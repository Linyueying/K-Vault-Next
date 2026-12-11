// @ts-check
import { envValue } from './env-config.js';
import { buildTelegramBotApiUrl, deleteTelegramMessagesBatch } from './telegram.js';

export const COLLECT_TG_PART_BYTES = 16 * 1024 * 1024;
export const COLLECT_TG_FILE_PREFIX = 'kvault-collect-';
const CALL_MS = 15000;

/**
 * Telegram 收件身份：创建收件链接时绑定的 Bot 与聊天。
 * @typedef {object} TelegramIdentity
 * @property {string | number} botId
 * @property {string | number} chatId
 */

/**
 * @typedef {object} TelegramConfig
 * @property {string} token
 * @property {string} botId
 * @property {string} chatId
 */

/**
 * @typedef {object} TelegramBotCall
 * @property {number} status
 * @property {boolean} ok
 * @property {any} json
 */

/**
 * @typedef {{kind: 'unknown'} | {kind: 'rate', retryAfter: number} | {kind: 'rejected'} | {kind: 'orphan', messageId: number} | {kind: 'receipt', messageId: number, fileId: string}} CollectPartResult
 */

/**
 * @param {Record<string, unknown>} env - Pages 环境
 * @returns {TelegramConfig | null}
 */
export function collectTelegramConfig(env) {
  const token=envValue(env,'TG_BOT_TOKEN'),chatId=envValue(env,'TG_CHAT_ID');
  const match=/^([1-9]\d{2,15}):([A-Za-z0-9_-]{16,128})$/.exec(token);
  if (!match || !/^-?[1-9][0-9]{0,15}$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) return null;
  return {token,botId:match[1],chatId};
}
/**
 * @param {Record<string, unknown>} env - Pages 环境
 * @param {TelegramIdentity | null} identity
 * @returns {Record<string, unknown> | null}
 */
export function collectTelegramEnv(env,identity) {
  const config=collectTelegramConfig(env);
  if (!config || !identity || config.chatId!==String(identity.chatId) || config.botId!==String(identity.botId)) return null;
  // This scoped path uses the existing bot, pinned to the original chat;
  // the credentials never go to a different API hostname or a redirect.
  return {...env,TG_Bot_Token:config.token,TG_BOT_TOKEN:config.token,
    TG_Chat_ID:config.chatId,TG_CHAT_ID:config.chatId,
    TG_API_BASE:'https://api.telegram.org',CUSTOM_BOT_API_URL:'https://api.telegram.org',TG_FILE_RANGE:'0',
    COLLECT_TELEGRAM_READ_SCOPE:config.botId+':'+config.chatId};
}
/**
 * @param {Record<string, unknown>} env - Pages 环境
 * @param {string} method
 * @param {FormData | Record<string, unknown>} [data]
 * @param {number} [ms]
 * @returns {Promise<TelegramBotCall>}
 */
async function botCall(env,method,data,ms=CALL_MS) {
  /** @type {RequestInit} */
  const options={redirect:'manual',signal:AbortSignal.timeout(ms)};
  if(data) Object.assign(options,{method:'POST',body:data instanceof FormData?data:JSON.stringify(data),
    ...(data instanceof FormData?{}:{headers:{'Content-Type':'application/json'}})});
  const response=await fetch(buildTelegramBotApiUrl(env,method),options);
  if(response.status>=300 && response.status<400)return {status:response.status,ok:false,json:null};
  const json=await response.json().catch(()=>null);
  return {status:response.status,ok:response.ok && json?.ok===true,json};
}
/**
 * @param {Record<string, unknown>} scoped - collectTelegramEnv 返回的限定环境
 * @param {TelegramIdentity} identity
 * @param {boolean} [verifyBot]
 * @returns {Promise<boolean>}
 */
export async function checkIntakePrivacy(scoped,identity,verifyBot=false) {
  try {
    if(verifyBot){
      const me=await botCall(scoped,'getMe');
      if(!me.ok || me.json.result?.is_bot!==true || String(me.json.result?.id)!==identity.botId)return false;
    }
    const chat=await botCall(scoped,'getChat',{chat_id:identity.chatId});
    const r=chat.json?.result;
    if(!chat.ok || !['private','group','supergroup','channel'].includes(r?.type) || String(r.id)!==identity.chatId ||
       (r.type!=='private' && (r.username || (Array.isArray(r.active_usernames)&&r.active_usernames.length) || r.linked_chat_id)))return false;
    return true;
  } catch {return false;}
}
/**
 * @param {string} entry
 * @param {number} number
 * @returns {string}
 */
export function collectPartName(entry,number) { return COLLECT_TG_FILE_PREFIX+entry+'-'+number+'.bin'; }
/**
 * @param {Record<string, unknown>} env - Pages 环境
 * @param {string} entry
 * @param {number} number
 * @param {Uint8Array<ArrayBuffer>} bytes - 分片字节，运行时恒为 ArrayBuffer 底层的视图（见 boundedBody）
 * @returns {Promise<CollectPartResult>}
 */
export async function sendCollectPart(env,entry,number,bytes) {
  const data=new FormData();
  data.append('chat_id',String(env.TG_CHAT_ID));
  data.append('protect_content','true');
  data.append('disable_notification','true');
  data.append('disable_content_type_detection','true');
  data.append('caption',collectPartName(entry,number));
  data.append('document',new Blob([bytes],{type:'application/octet-stream'}),collectPartName(entry,number));
  let response;
  try { response=await botCall(env,'sendDocument',data,120000); } catch { return {kind:'unknown'}; }
  const {status,json}=response;
  if(!response.ok){
    // A provider-confirmed 4xx rejection (except timeout) proves no send.
    // Do not retry on ambiguous HTTP/transport responses.
    if(status>=400 && status<500 && status!==408 && json?.ok===false && Number(json.error_code)===status){
      if(status===429)return {kind:'rate',retryAfter:Math.max(1,Math.min(3600,Number(json.parameters?.retry_after)||3))};
      return {kind:'rejected'};
    }
    return {kind:'unknown'};
  }
  const result=json?.result,document=result?.document;
  const messageId=Number(result?.message_id);
  if(String(result?.chat?.id)!==env.TG_CHAT_ID || !Number.isSafeInteger(messageId) || messageId<=0)return {kind:'unknown'};
  if(typeof document?.file_id!=='string' || !/^[A-Za-z0-9_-]{1,512}$/.test(document.file_id) || Number(document.file_size)!==bytes.byteLength){
    return {kind:'orphan',messageId};
  }
  return {kind:'receipt',messageId,fileId:document.file_id};
}
/**
 * @param {Record<string, unknown>} env - Pages 环境
 * @param {Array<string | number>} ids
 * @param {number} [maxFallback]
 * @returns {Promise<{deleted: number, total: number, method: string, truncated: boolean, pendingMessageIds?: Array<string | number>}>}
 */
export async function deleteCollectMessages(env,ids,maxFallback=3) {
  const signal=AbortSignal.timeout(8000);
  return deleteTelegramMessagesBatch(env,ids,{signal,includePending:true,missingIsSuccess:true,maxFallbackMessages:maxFallback,requireSingleConfirmation:true});
}
