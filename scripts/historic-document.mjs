// Node/test-only. These are immutable compressed data under the middleware-blocked
// /scripts tree, never HTML files, URL rewrites, browser modules or deployed entries.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
const snapshot=Object.freeze({
  'admin.html':{file:'admin.fixture',bytes:220706,sha:'6bf19dcb8750709db7365d1a7322231dcb8cc65044272e8e5dfcca9751d5c06a'},
  'upload.html':{file:'upload.fixture',bytes:95001,sha:'a895a8d719e224ac3442d8f4d89fb223bf822114934bb70a8a98c6d18db38c20'},
});
export const historicNames=Object.freeze(Object.keys(snapshot));
const cache=new Map();
/** Only an explicitly named historical test may ask for one of the two documents.
 * Non-matches return null so ordinary file reads keep their normal behavior.
 * Missing, damaged or mismatched recordings throw; never substitute native index.html.
 * @param {string} path @returns {Buffer|null} */
export function historicDocumentBytes(path) {
  const name=typeof path==='string'?path.replace(/^\//,''):'';
  if(!Object.hasOwn(snapshot,name))return null;
  if(!cache.has(name)){
    const {file,bytes,sha}=snapshot[name];
    const zip=readFileSync(new URL('./fixtures/legacy-workspace/'+file,import.meta.url));
    const plain=gunzipSync(zip,{maxOutputLength:bytes});
    assert.equal(plain.byteLength,bytes,'historical document length: '+name);
    assert.equal(createHash('sha256').update(plain).digest('hex'),sha,'historical document identity: '+name);
    cache.set(name,plain);
  }
  return Buffer.from(cache.get(name));
}
