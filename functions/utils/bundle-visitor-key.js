// @ts-check
// Only the already authorized bundle write endpoint calls ensureBundleVisitorKey.
// Public access only reads the confirmed key state; it never creates or repairs it.
import { envValue } from './env-config.js';
import { isD1Required, readCurrentD1Markers, readD1UpgradeIdentity } from './d1-authority.js';

/** @typedef {{kind:'public'}} PublicBundleKey */
/** @typedef {{kind:'env',key:CryptoKey}} EnvironmentBundleKey */
/** @typedef {{kind:'d1',id:string,key:CryptoKey}} DatabaseBundleKey */
/** @typedef {PublicBundleKey|EnvironmentBundleKey|DatabaseBundleKey} BundleVisitorKey */
/** @typedef {{bind:(...args:string[])=>KeyStatement,first:()=>Promise<unknown>,all:()=>Promise<unknown>,run:()=>Promise<unknown>}} KeyStatement */
/** @typedef {Record<string,unknown> & {DB?:{prepare:(sql:string)=>KeyStatement},img_url?:{get:(key:string,type?:string)=>Promise<unknown>}}} KeyEnv */
/** @typedef {{state:0}|{state:1,secret:string}} KeyState */

const encoder = new TextEncoder();
const publicKey = /** @type {PublicBundleKey} */ ({kind:'public'});
/** @type {WeakMap<object,{secret:string,key:Promise<CryptoKey>}>} */
const environmentKeys = new WeakMap();

/** @returns {Error & {code:string,status:number}} */
export function bundleVisitorKeyUnavailable() {
  return Object.assign(new Error('访问签名密钥暂不可用，请联系分享者检查配置或恢复原数据库。'), {
    code:'BUNDLE_VISITOR_KEY_UNAVAILABLE',status:503
  });
}

/** @param {ArrayBuffer|Uint8Array} bytes @returns {string} */
export function bundleKeyHex(bytes) {
  return Array.from(new Uint8Array(bytes), value=>value.toString(16).padStart(2,'0')).join('');
}

/** @param {string} secret @returns {Promise<CryptoKey>} */
function importKey(secret) {
  return crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}

/** @param {Record<string,unknown>} env @param {string} secret @returns {Promise<EnvironmentBundleKey>} */
async function environmentKey(env,secret) {
  let cached=environmentKeys.get(env);
  if(cached?.secret !== secret) {
    cached={secret,key:importKey(secret)};
    environmentKeys.set(env,cached);
  }
  return {kind:'env',key:await cached.key};
}

/** @param {KeyEnv} env @returns {Promise<string>} */
async function currentDatabaseId(env) {
  // This is not a cached admission decision. The key is only usable with the
  // actual completed owner, including when the previous operational gate was
  // successful but the current marker/identity becomes unavailable.
  const {authority,maintenance}=await readCurrentD1Markers(env);
  if(!authority || (maintenance!==null && maintenance!==authority.databaseId)) throw bundleVisitorKeyUnavailable();
  const row=await readD1UpgradeIdentity(env);
  if(row?.database_id!==authority.databaseId || typeof row.ready_at!=='number' ||
      !Number.isSafeInteger(row.ready_at) || row.ready_at<=0 || row.active!==0) {
    throw bundleVisitorKeyUnavailable();
  }
  return authority.databaseId;
}

/** @param {KeyEnv} env @param {string} databaseId @returns {Promise<KeyState>} */
async function readKeyState(env,databaseId) {
  const receipt=await env.DB?.prepare('SELECT singleton,state,database_id,signing_key FROM bundle_visitor_key LIMIT 2').all();
  if(!receipt || typeof receipt!=='object' || !('success' in receipt) || !Object.hasOwn(receipt,'success') || receipt.success!==true ||
      !('results' in receipt) || !Object.hasOwn(receipt,'results') || !Array.isArray(receipt.results) || receipt.results.length!==1) {
    throw bundleVisitorKeyUnavailable();
  }
  const row=receipt.results[0];
  if(!row || typeof row!=='object' || Array.isArray(row) || row.singleton!==1 ||
      !['singleton','state','database_id','signing_key'].every(field=>Object.hasOwn(row,field))) {
    throw bundleVisitorKeyUnavailable();
  }
  if(row.state===0 && row.database_id===null && row.signing_key===null) return {state:0};
  if(row.state!==1 || row.database_id!==databaseId || typeof row.signing_key!=='string' ||
      !/^[a-f0-9]{64}$/.test(row.signing_key)) throw bundleVisitorKeyUnavailable();
  return {state:1,secret:row.signing_key};
}

/** @param {string} secret @returns {Promise<DatabaseBundleKey>} */
async function databaseKey(secret) {
  // A stable, non-secret generation hint selects the exact v2 key. It cannot
  // substitute for the signature, fresh membership or password verification.
  const identifier=bundleKeyHex(await crypto.subtle.digest('SHA-256',encoder.encode('k-vault:bundle-key-id:v2:'+secret))).slice(0,32);
  return {kind:'d1',id:identifier,key:await importKey(secret)};
}

/** Resolve once per ordinary request. Legacy direct/internal fixtures with no
 * authoritative D1 source retain the old keyless behavior. No D1 key state,
 * validity or admission result is cached across requests.
 * @param {KeyEnv} env @returns {Promise<BundleVisitorKey>}
 */
export async function readBundleVisitorKey(env) {
  const secret=envValue(env,'FILE_URL_SECRET');
  if(secret) return environmentKey(env,secret);
  try {
    if(!await isD1Required({img_url:env.img_url,KVAULT_REQUIRE_D1:String(env.KVAULT_REQUIRE_D1 || '')})) return publicKey;
    const databaseId=await currentDatabaseId(env);
    const state=await readKeyState(env,databaseId);
    return state.state===0 ? publicKey : await databaseKey(state.secret);
  } catch {
    throw bundleVisitorKeyUnavailable();
  }
}

/** Initialize only after the administrator's actual bundle write has passed
 * its validation, and enforce a fresh completed D1 owner before any mutation.
 * Atomic conditional update selects a single winner even across isolates.
 * A lost or invalid write receipt never selects the unconfirmed local random
 * value: a positively confirmed current active row is the only usable key.
 * @param {KeyEnv} env @returns {Promise<void>}
 */
export async function ensureBundleVisitorKey(env) {
  if(envValue(env,'FILE_URL_SECRET')) return;
  try {
    if(!await isD1Required({img_url:env.img_url,KVAULT_REQUIRE_D1:String(env.KVAULT_REQUIRE_D1 || '')})) return; // historical direct/internal path, never an ordinary root request
    const databaseId=await currentDatabaseId(env);
    const state=await readKeyState(env,databaseId);
    if(state.state===1) return;
    const candidate=bundleKeyHex(crypto.getRandomValues(new Uint8Array(32)));
    try {
      await env.DB?.prepare(`UPDATE bundle_visitor_key SET state=1,database_id=?,signing_key=?
        WHERE singleton=1 AND state=0 AND database_id IS NULL AND signing_key IS NULL
        AND EXISTS(SELECT 1 FROM deployment_d1_upgrade WHERE singleton=1 AND database_id=?
          AND typeof(ready_at)='integer' AND ready_at>0 AND ready_at<=9007199254740991
          AND json_type(state)='object' AND COALESCE(json_extract(state,'$.active'),0)=0)`)
        .bind(databaseId,candidate,databaseId).run();
    } catch {
      // May already have committed; never repeat this write or use candidate.
    }
    if(await currentDatabaseId(env)!==databaseId || (await readKeyState(env,databaseId)).state!==1) {
      throw bundleVisitorKeyUnavailable();
    }
  } catch {
    // Do not log D1 error details: they may contain sensitive bound values.
    throw bundleVisitorKeyUnavailable();
  }
}
