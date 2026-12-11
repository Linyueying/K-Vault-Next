// Offline boundary rehearsal: native workerd R2 + local encoded-provider stand-ins.
// node scripts/verify/import-memory-local.mjs [--root OTHER_CHECKOUT] [--wrangler PATH]
// Add --profile for fresh Node processes and peak RSS, not Cloudflare memory/CPU.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  root: { type: 'string' }, wrangler: { type: 'string' }, profile: { type: 'boolean' }, case: { type: 'string' },
} });
const root = resolve(values.root ?? fileURLToPath(new URL('../..', import.meta.url)));
const cases = [['r2', 99.5, true], ['r2', 99.5, false], ['github', 19.75, true], ['huggingface', 34.75, false]];
const bindings = { GITHUB_REPO:'fixture/images', GITHUB_TOKEN:'test', GITHUB_MODE:'contents',
  GITHUB_BRANCH:'test', HF_REPO:'fixture/images', HF_TOKEN:'test' };
function sample() {
  const a = new Uint8Array(65536).fill(0x5a);
  a.set([137, 80, 78, 71, 13, 10, 26, 10]);
  return a;
}

// This function also runs inside the separate workerd fixture. No network
// fallback. FixedLengthStream makes the "known" Content-Length observable.
async function fixture(request) {
  const url = new URL(request.url);
  if (url.hostname === 'origin.example') {
    const size = Number(url.searchParams.get('bytes')), block = sample();
    let offset = 0;
    let stream = new ReadableStream({ pull(c) {
      if (offset === size) { c.close(); return; }
      const bytes = block.subarray(0, Math.min(block.length, size - offset));
      offset += bytes.length;
      c.enqueue(bytes);
    } }, { highWaterMark: 0 });
    const headers = { 'Content-Type':'image/png' };
    if (url.searchParams.has('known')) {
      headers['Content-Length'] = String(size);
      if (typeof FixedLengthStream === 'function') stream = stream.pipeThrough(new FixedLengthStream(size));
    }
    return new Response(stream, { headers });
  }
  if (url.hostname === 'api.github.com' && request.method === 'GET') return new Response(null, { status:404 });
  if (url.hostname === 'huggingface.co' && url.pathname.includes('preupload')) return Response.json({ files:[] });
  if (url.hostname !== 'api.github.com' && url.hostname !== 'huggingface.co') throw Error('Unexpected fixture request');
  const reader = request.body.getReader();
  let size = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; }
  const declared = request.headers.get('Content-Length');
  if (!size || (declared !== null && size !== Number(declared))) throw Error('Incorrect provider body length');
  return Response.json({ content:{sha:'fixture'}, commitOid:'fixture' });
}

async function hashBody(body) {
  const h = createHash('sha256');
  if (body instanceof ArrayBuffer) h.update(new Uint8Array(body));
  else for await (const chunk of body) h.update(chunk);
  return h.digest('hex');
}

async function run(which, dispatch, verify) {
  const [storage, mib, known] = cases[which], size = Math.round(mib * 1048576);
  const h = createHash('sha256'), block = sample();
  for (let i = 0; i < size; i += block.length) h.update(block.subarray(0, Math.min(block.length, size - i)));
  const sha = h.digest('hex');
  const url = `https://origin.example/test.png?bytes=${size}${known ? '&known' : ''}`;
  const start = performance.now(), rss = process.resourceUsage().maxRSS;
  const res = await dispatch('https://vault.example/api/v1/import', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ storage, url }),
  });
  const result = await res.json();
  assert.equal(res.status, 201, JSON.stringify(result));
  assert.equal(result.data.file.size, size);
  assert.equal(result.data.file.sha256, sha);
  const elapsedMs = Math.round(performance.now() - start);
  const peak = process.resourceUsage().maxRSS;
  if (storage === 'r2') await verify(result.data.file.id, sha);
  console.log(JSON.stringify({ storage, mib, known, status:res.status, elapsedMs, ...(values.case !== undefined ? {
    node:process.version, peakRssMiB:+(peak/1024).toFixed(1), deltaRssMiB:+((peak-rss)/1024).toFixed(1),
  } : { runtime:'local workerd', r2ReadBack: storage === 'r2' }) }));
}

if (values.case !== undefined) {
  // Standard Node lacks the Workers digest writer. Supply a streaming hash
  // shim, not a heap-limit emulator. Both revisions use identical fixtures.
  if (!crypto.DigestStream) {
    class DigestStream extends WritableStream {
      constructor() {
        const h = createHash('sha256');
        let resolve, reject; const digest = new Promise((a,b) => { resolve=a; reject=b; });
        super({ write(c) { h.update(c); }, close() {
          const bytes = h.digest(); resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
        }, abort(e) { reject(e); } });
        this.digest = digest;
      }
    }
    Object.defineProperty(crypto, 'DigestStream', { value:DigestStream });
  }
  globalThis.fetch = (url, options) => fixture(new Request(url, options));
  const { onRequestPost } = await import(pathToFileURL(join(root,'functions/api/v1/import.js')));
  let stored;
  const env = { ...bindings, R2_BUCKET:{ async put(_, bytes) { stored = await hashBody(bytes); } } };
  globalThis.gc?.();
  await run(Number(values.case),
    (url, init) => onRequestPost({ request:new Request(url, init), env, data:{ apiToken:{id:'fixture'} } }),
    (_, sha) => assert.equal(stored, sha));
} else if (values.profile) {
  for (let i = 0; i < cases.length; i++) {
    execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--root', root, '--case', String(i)], { stdio:'inherit' });
  }
} else {
  const cli = resolve(values.wrangler ?? join(root, 'node_modules/wrangler/bin/wrangler.js'));
  const require = createRequire(cli), { Miniflare } = require('miniflare');
  const { outputFiles } = await require('esbuild').build({ stdin:{ resolveDir:root, contents:
    "import {onRequestPost} from './functions/api/v1/import.js';export default {fetch(request,env){return onRequestPost({request,env,data:{apiToken:{id:'fixture'}}})}}" },
    bundle:true, format:'esm', write:false });
  const common = { modules:true, compatibilityDate:'2024-09-23', compatibilityFlags:['enable_request_signal'] };
  const mf = new Miniflare({ workers:[
    { ...common, name:'app', script:outputFiles[0].text, r2Buckets:['R2_BUCKET'], bindings, outboundService:'fixtures' },
    { ...common, name:'fixtures', script:sample.toString() + '\n' + fixture.toString() + '\nexport default {fetch:fixture};' },
  ] });
  try {
    const r2 = await mf.getR2Bucket('R2_BUCKET', 'app');
    for (let i = 0; i < cases.length; i++) {
      await run(i, (url, init) => mf.dispatchFetch(url, init), async (key, expected) => {
        assert.equal(await hashBody((await r2.get(key)).body), expected);
        await r2.delete(key);
        assert.equal(await r2.head(key), null);
      });
    }
  } finally { await mf.dispose(); }
}
