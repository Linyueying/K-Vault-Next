// @ts-check
// These are locators, not bearer credentials. Password/expiry and current membership are always checked independently.
import { getRecordWithKey, listRecordsInFolder } from './file-record.js';
import { normalizeKey, shouldIncludeKey } from './file-list.js';
import { listFolderMembersLive, MAX_BUNDLE_FILES } from './share-bundle.js';
import { BUNDLE_MEMBER_PREFIX } from './bundle-visitor.js';
import { readBundleVisitorKey, bundleKeyHex } from './bundle-visitor-key.js';

/** @typedef {import('./bundle-store.js').BundleRecord} Bundle */
/** @typedef {import('./file-record.js').FileLookup} Lookup */
const encoder = new TextEncoder();

/** @typedef {import('./bundle-visitor-key.js').BundleVisitorKey} VisitorKey */

/** @param {VisitorKey} context @param {Bundle} bundle @param {string} key
 * @param {string} version Empty for the original locator; a v2 generation hint otherwise. */
async function identity(context,bundle,key,version) {
  if(version) {
    if(context.kind!=='d1' || context.id!==version) return '';
    const message=encoder.encode(JSON.stringify(['k-vault:bundle-member:v2',context.id,bundle.slug,bundle.createdAt,key]));
    return bundleKeyHex(await crypto.subtle.sign('HMAC',context.key,message));
  }
  const message=encoder.encode(JSON.stringify(['k-vault:bundle-member:v1',bundle.slug,bundle.createdAt,key]));
  if(context.kind==='env') return bundleKeyHex(await crypto.subtle.sign('HMAC',context.key,message));
  // Old keyless public locators remain usable after first D1 initialization,
  // but only while the bundle itself has no password. Individual file
  // protection and present membership are still checked at the delivery gate.
  if(bundle.passwordHash) return '';
  return bundleKeyHex(await crypto.subtle.digest('SHA-256',message));
}

/** @param {Parameters<typeof readBundleVisitorKey>[0]} env @param {Bundle} bundle
 * @param {string} key Snapshot source ID, or canonical live-folder key.
 * @param {string} hint Index for a snapshot / KV listing or D1 row hint.
 * @param {VisitorKey} [context] Request-local key result. @returns {Promise<string>} */
export async function bundleMemberUrl(env,bundle,key,hint,context) {
  context ||= await readBundleVisitorKey(env);
  const version=context.kind==='d1' ? context.id : '';
  const tag=await identity(context,bundle,key,version);
  if(!tag) throw new Error('Bundle member identity unavailable');
  return '/file/' + BUNDLE_MEMBER_PREFIX + bundle.slug + '/' + hint + '.' +
    (version ? 'v2.'+version+'.' : '') + tag;
}

/** @param {string} path Already decoded once by the file router. */
export function parseBundleMember(path) {
  const match = /^__kvault_internal\/bundle\/([a-z0-9_-]{1,64})\/([sdk])(0|[1-9]\d{0,15})\.(?:v2\.([a-f0-9]{32})\.)?([a-f0-9]{64})$/.exec(path);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  return {slug:match[1], kind:match[2], index:Number(match[3]), generation:match[4] || '', tag:match[5]};
}

/** @param {Bundle} bundle @param {string} scope */
function folderMatches(bundle, scope) {
  if (!bundle.includeSubfolders) return scope === bundle.folderPath;
  return bundle.folderPath === '' || scope === bundle.folderPath || scope.startsWith(bundle.folderPath + '/');
}

/** @param {Parameters<typeof getRecordWithKey>[0]} env @param {Bundle} bundle
 * @param {NonNullable<ReturnType<typeof parseBundleMember>>} target
 * @param {VisitorKey} [context] Request-local signing context. @returns {Promise<Lookup|null>} */
export async function resolveBundleMember(env,bundle,target,context) {
  context ||= await readBundleVisitorKey(env);
  let key = '';
  if (bundle.type === 'files') {
    if (target.kind !== 's') return null;
    // A changed slot cannot silently retarget a saved URL to another file.
    key = bundle.fileIds[target.index];
    if (!key || await identity(context,bundle,key,target.generation) !== target.tag) {
      // Snapshot lists are capped at 100. Surviving members remain resumable after a reorder; never switch files.
      if (target.index >= MAX_BUNDLE_FILES || bundle.fileIds.length > MAX_BUNDLE_FILES) return null;
      key = '';
      for (const candidate of bundle.fileIds) {
        if (await identity(context,bundle,candidate,target.generation) === target.tag) { key = candidate; break; }
      }
      if (!key) return null;
    }
  } else if (target.kind === 'd') {
    // The SQLite row number is only a lookup hint, never a /file ID or a grant. Use the *listing's* folder predicate
    // and a point query; do not load an entire folder (or all manifests) for every Range request.
    const hit = await listRecordsInFolder(env,bundle.folderPath,bundle.includeSubfolders,{memberRow:target.index});
    if (hit.error) throw new Error('Folder member lookup unavailable');
    const member = hit.member;
    if (!member?.record?.metadata || /^(?:r2:)?__kvault_internal\//.test(member.kvKey) ||
        await identity(context,bundle,member.kvKey,target.generation) !== target.tag) return null;
    return member; // The same fresh row supplies the directory, file protections and provider metadata.
  } else if (target.kind === 'k') {
    // Legacy KV has no indexed row. The listing is only a locator; it may be briefly cached.
    const rows = await listFolderMembersLive(env,bundle.folderPath,bundle.includeSubfolders,{memberHints:true});
    const item = rows[target.index];
    if (!item || item.bundleRow !== undefined || await identity(context,bundle,item.name,target.generation) !== target.tag) return null;
    key = item.name;
  } else return null;

  const hit = await getRecordWithKey(env,key,{fresh:true,strictIndex:true});
  if (!hit.record?.metadata || hit.trashedAt || /^(?:r2:)?__kvault_internal\//.test(hit.kvKey)) return null;
  if (bundle.type === 'folder') {
    if (hit.kvKey !== key) return null;
    const entry = {name:key,metadata:hit.record.metadata};
    if (!folderMatches(bundle,normalizeKey(entry).metadata.folderPath) ||
        (target.kind === 'k' && !shouldIncludeKey(entry))) return null;
  }
  return hit;
}
