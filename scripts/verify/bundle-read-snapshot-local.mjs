// Opt-in, isolated real Workerd/D1 data-consistency rehearsal. Uses existing
// data helpers, not live accounts, routes, object bytes, or providers.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureSchema} from '../../functions/utils/schema.js';

const root=fileURLToPath(new URL('../..',import.meta.url));
const cli=resolve(process.env.KVAULT_WRANGLER_CLI || join(root,'node_modules/wrangler/bin/wrangler.js'));
const {Miniflare}=createRequire(cli)('miniflare');
const scratch=await mkdtemp(join(tmpdir(),'kvault-bundle-read-'));
const workerSource=`
import {ensureSchema} from './functions/utils/schema.js';
import {readBundleRecord,listBundleRecords,writeBundleRecord} from './functions/utils/bundle-store.js';
const check=(condition,label)=>{if(!condition)throw Error(label)};
const fileIds=revision=>['second-'+revision,'first-'+revision];
export default {async fetch(request,env){
  const {DB}=env;
  check((await ensureSchema(env)).ok,'schema ready');
  const write=async(slug,body,plan)=>check((await writeBundleRecord(env,{slug,...body},plan)).ok,'fixture write');
  const point=key=>readBundleRecord(env,key,{strict:true});
  const listing=()=>listBundleRecords(env,{confirmed:true});
  check((await listing()).bundles.length===0,'real empty');
  await write('fixed',{type:'files',title:'0',fileIds:fileIds(0),createdAt:1},{mode:'create'});
  await write('live',{type:'folder',folderPath:'documents',createdAt:2},{mode:'create'});
  // Imported historical shell and orphan are not cleaned or returned.
  await DB.batch([
    DB.prepare("INSERT INTO bundles (slug, type, created_at) VALUES ('shell','files',3)"),
    DB.prepare("INSERT INTO bundle_files (bundle_slug, position, file_id) VALUES ('orphan',0,'historical')")
  ]);
  check(await point('shell')===null && await point('absent')===null,'real shell/missing');
  let revision=0, checked=0;
  function verifyFixed(record){
    check(record?.type==='files' && /^[a-f0-9]{32}$/.test(record.mutationGeneration),'definition and generation');
    check(JSON.stringify(record.fileIds)===JSON.stringify(fileIds(Number(record.title))),'ordered members from same definition revision');
    checked++;
  }
  for(let next=1;next<=16;next++){
    const previous=await point('fixed');
    const [one,list]=await Promise.all([
      point('fixed'), listing(),
      write('fixed',{type:'files',title:String(next),fileIds:fileIds(next),createdAt:1},
        {mode:'update',sourceSlug:'fixed',expectedGeneration:previous.mutationGeneration})
    ]);
    verifyFixed(one);
    check(!list.error && list.bundles.map(b=>b.slug).join(',')==='live,fixed','stable list order/orphan/shell omitted');
    verifyFixed(list.bundles[1]);
    check(list.bundles[0].type==='folder' && list.bundles[0].fileIds.length===0,'dynamic folder');
    revision=next;
  }
  const final=await point('fixed');
  check(final.title===String(revision),'latest committed revision'); verifyFixed(final);
  // The real D1 batch succeeds, but the adapter deliberately loses the second
  // receipt for a normal read. No partial definition/list is accepted.
  let incomplete=false,batches=0,folderMemberRows=null,folderRowsRead=null;
  const readDB={
    prepare:sql=>DB.prepare(sql),
    async batch(statements){
      const receipts=await DB.batch(statements);
      batches++;
      if(receipts[0]?.results?.[0]?.type==='folder' && receipts[0].results.length===1){
        folderMemberRows=receipts[1]?.results?.length;
        folderRowsRead=receipts[1]?.meta?.rows_read??null;
      }
      return incomplete?receipts.slice(0,1):receipts;
    }
  };
  const readEnv={...env,DB:readDB};
  check((await ensureSchema(readEnv)).ok,'read fixture schema');
  batches=0;
  const live=await readBundleRecord(readEnv,'live',{strict:true});
  check(live.type==='folder' && live.fileIds.length===0 && batches===1 && folderMemberRows===0,'single batch, no folder member rows');
  incomplete=true;
  let rejected=false;
  try {await readBundleRecord(readEnv,'fixed',{strict:true});} catch {rejected=true;}
  const failed=await listBundleRecords(readEnv,{confirmed:true});
  check(rejected && !!failed.error && failed.bundles.length===0,'incomplete read receipts rejected');
  incomplete=false;
  const restored=await listBundleRecords(readEnv,{confirmed:true});
  check(restored.bundles.length===2 && restored.bundles[1].title===String(revision),'fresh read restored');
  check((await DB.prepare("SELECT COUNT(*) AS n FROM bundle_files WHERE bundle_slug='orphan'").first()).n===1,'historical relation unchanged');
  return Response.json({checked,revision,folderMemberRows,folderRowsRead,incompleteRejected:true,restored:true});
}};
`;
let mf;
try {
  mf=new Miniflare({modules:true,modulesRules:[{type:'ESModule',include:['**/*.js','**/*.mjs']}],
    modulesRoot:root,scriptPath:join(root,'bundle-read-snapshot-verifier.mjs'),script:workerSource,
    rootPath:scratch,host:'127.0.0.1',cf:false,compatibilityDate:'2026-05-03',
    kvNamespaces:['img_url'],d1Databases:['DB'],outboundService:()=>{throw Error('unexpected external request')}});
  assert.equal((await ensureSchema(await mf.getBindings())).ok,true);
  const response=await mf.dispatchFetch('http://localhost/verify');
  const body=await response.text();
  assert.equal(response.status,200,body);
  const result=JSON.parse(body);
  assert.equal(result.checked,33);
  assert.equal(result.revision,16);
  assert.equal(result.folderMemberRows,0);
  assert.equal(result.incompleteRejected,true);
  assert.equal(result.restored,true);
  console.log('PASS local Workerd read transaction:',JSON.stringify(result));
}finally{
  await mf?.dispose();
  await rm(scratch,{recursive:true,force:true});
}
