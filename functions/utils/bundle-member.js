// @ts-check
// These are locators, not bearer credentials. Password/expiry and current membership are always checked independently.
import { getRecordWithKey, listRecordsInFolder } from './file-record.js';
import { normalizeKey, shouldIncludeKey } from './file-list.js';
import { listFolderMembersLive, MAX_BUNDLE_FILES } from './share-bundle.js';
import { BUNDLE_MEMBER_PREFIX, bundleSigningKey, hasBundleVisitorKey } from './bundle-visitor.js';

/** @typedef {import('./bundle-store.js').BundleRecord} Bundle */
/** @typedef {import('./file-record.js').FileLookup} Lookup */
const encoder = new TextEncoder();

// With no signing key only password-free bundles are eligible. Their digest detects index changes,
// not secrecy of an independently guessable public file ID.
/** @param {Record<string,unknown>} env @param {Bundle} bundle @param {string} key */
async function identity(env, bundle, key) {
  const message = encoder.encode(JSON.stringify(['k-vault:bundle-member:v1',bundle.slug,bundle.createdAt,key]));
  const bytes = hasBundleVisitorKey(env) ? await crypto.subtle.sign('HMAC',await bundleSigningKey(env),message)
    : await crypto.subtle.digest('SHA-256',message);
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
}

/** @param {Record<string,unknown>} env @param {Bundle} bundle @param {string} key Snapshot source ID, or canonical live-folder key.
 * @param {string} hint Index for a snapshot / KV listing or D1 row hint. @returns {Promise<string>} */
export async function bundleMemberUrl(env, bundle, key, hint) {
  return '/file/' + BUNDLE_MEMBER_PREFIX + bundle.slug + '/' + hint + '.' + await identity(env,bundle,key);
}

/** @param {string} path Already decoded once by the file router. */
export function parseBundleMember(path) {
  const match = /^__kvault_internal\/bundle\/([a-z0-9_-]{1,64})\/([sdk])(0|[1-9]\d{0,15})\.([a-f0-9]{64})$/.exec(path);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  return {slug:match[1], kind:match[2], index:Number(match[3]), tag:match[4]};
}

/** @param {Bundle} bundle @param {string} scope */
function folderMatches(bundle, scope) {
  if (!bundle.includeSubfolders) return scope === bundle.folderPath;
  return bundle.folderPath === '' || scope === bundle.folderPath || scope.startsWith(bundle.folderPath + '/');
}

/** @param {Parameters<typeof getRecordWithKey>[0]} env @param {Bundle} bundle
 * @param {NonNullable<ReturnType<typeof parseBundleMember>>} target @returns {Promise<Lookup|null>} */
export async function resolveBundleMember(env, bundle, target) {
  let key = '';
  if (bundle.type === 'files') {
    if (target.kind !== 's') return null;
    // A changed slot cannot silently retarget a saved URL to another file.
    key = bundle.fileIds[target.index];
    if (!key || await identity(env,bundle,key) !== target.tag) {
      // Snapshot lists are capped at 100. Surviving members remain resumable after a reorder; never switch files.
      if (target.index >= MAX_BUNDLE_FILES || bundle.fileIds.length > MAX_BUNDLE_FILES) return null;
      key = '';
      for (const candidate of bundle.fileIds) {
        if (await identity(env,bundle,candidate) === target.tag) { key = candidate; break; }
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
        await identity(env,bundle,member.kvKey) !== target.tag) return null;
    return member; // The same fresh row supplies the directory, file protections and provider metadata.
  } else if (target.kind === 'k') {
    // Legacy KV has no indexed row. The listing is only a locator; it may be briefly cached.
    const rows = await listFolderMembersLive(env,bundle.folderPath,bundle.includeSubfolders,{memberHints:true});
    const item = rows[target.index];
    if (!item || item.bundleRow !== undefined || await identity(env,bundle,item.name) !== target.tag) return null;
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
