// Opt-in native Workerd rehearsal of the *actual prior source* migrating a
// disposable D1 from 0042 to 0043. Run with its exact prior checkout as argv[2].
// No production data, binding, network provider or credential is used.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {cp,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../..',import.meta.url));
assert.ok(process.argv[2],'pass the exact preceding 0042 source checkout');
const oldRoot=resolve(process.argv[2]);
const cli=resolve(process.env.KVAULT_WRANGLER_CLI || join(root,'node_modules/wrangler/bin/wrangler.js'));
const {Miniflare}=createRequire(cli)('miniflare');
const oldRuntime=await import(pathToFileURL(join(oldRoot,'functions/utils/schema.js')).href);
const newRuntime=await import(pathToFileURL(join(root,'functions/utils/schema.js')).href);
assert.equal(oldRuntime.MIGRATIONS.at(-1).id,'0042_guest_upload_quota');
assert.equal(newRuntime.MIGRATIONS.at(-1).id,'0043_bundle_mutation_generation');
assert.deepEqual(newRuntime.MIGRATIONS.slice(0,-1),oldRuntime.MIGRATIONS);
const scratch=await mkdtemp(join(tmpdir(),'kvault-bundle-generation-upgrade-'));
const workerSource=`
import {ensureSchema as oldSetup} from './old/functions/utils/schema.js';
import {writeBundleRecord as oldWriteBundle} from './old/functions/utils/bundle-store.js';
import {ensureSchema as newSetup} from './new/functions/utils/schema.js';
import {readBundleRecord,writeBundleRecord} from './new/functions/utils/bundle-store.js';
const check=(ok,message)=>{if(!ok)throw Error(message)};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const withoutGeneration=({mutation_generation,...row})=>row;
export default {async fetch(request,env){
  const {DB}=env;
  check((await oldSetup(env)).ok,'actual 0042 source initializes D1');
  const history=async()=> (await DB.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).results.map(row=>row.version);
  const columns=async()=> (await DB.prepare('PRAGMA table_info(bundles)').all()).results.map(row=>row.name);
  const rows=async()=> (await DB.prepare('SELECT * FROM bundles ORDER BY slug').all()).results;
  const members=async()=> (await DB.prepare('SELECT * FROM bundle_files ORDER BY bundle_slug,position,file_id').all()).results;
  const beforeHistory=await history(),beforeColumns=await columns();
  check(beforeHistory.at(-1)==='0042_guest_upload_quota'&&!beforeColumns.includes('mutation_generation'),'true pre-upgrade schema');
  check((await oldWriteBundle(env,{slug:'archive',type:'files',title:'old title',label:'historical label',
    fileIds:['second','first'],createdAt:1})).ok,'old fixed definition');
  check((await oldWriteBundle(env,{slug:'folder',type:'folder',folderPath:'docs',includeSubfolders:true,createdAt:2})).ok,'old live definition');
  const oldRows=await rows(),oldMembers=await members();
  const upgraded=await newSetup(env);
  check(upgraded.ok&&equal(upgraded.applied,['0043_bundle_mutation_generation']),'only new migration applied');
  const newRows=await rows();
  check(equal(newRows.map(withoutGeneration),oldRows)&&newRows.every(row=>row.mutation_generation===null),'all prior values retained; new old generations NULL');
  check(equal(await members(),oldMembers),'original members/order retained');
  check(equal(await history(),[...beforeHistory,'0043_bundle_mutation_generation']),'exact ledger extension');
  check(equal(await columns(),[...beforeColumns,'mutation_generation']),'one new column');
  const first=await readBundleRecord(env,'archive',{strict:true});
  check(first?.mutationGeneration===null&&equal(first.fileIds,['second','first']),'legacy definition readable with NULL generation');
  const save=async(previous,title)=>{
    const result=await writeBundleRecord(env,{...previous,title},{
      mode:'update',sourceSlug:previous.slug,expectedGeneration:previous.mutationGeneration});
    check(result.ok,'ordinary confirmed update');
    const current=await readBundleRecord(env,previous.slug,{strict:true});
    check(current?.title===title&&/^[a-f0-9]{32}$/.test(current.mutationGeneration)&&
      equal(current.fileIds,previous.fileIds),'ordinary revision and order confirmed');
    return current;
  };
  const saved=await save(first,'new title');
  const later=await save(saved,'another title');
  check(later.mutationGeneration!==saved.mutationGeneration,'independent successive generations');
  const afterEdit=await rows();
  check(equal(afterEdit.find(row=>row.slug==='folder'),newRows.find(row=>row.slug==='folder')),'untouched live folder remains historical NULL');
  check(equal(await members(),oldMembers),'no historical member loss');
  const repeat=await newSetup(env,{force:true});
  check(repeat.ok&&equal(await history(),[...beforeHistory,'0043_bundle_mutation_generation']),'safe repeated check');
  check(equal(await rows(),afterEdit)&&equal(await members(),oldMembers),'migration rerun never rewrites generations or members');
  return Response.json({oldVersion:beforeHistory.at(-1),newVersion:'0043_bundle_mutation_generation',
    migrationApplied:upgraded.applied,oldRows:oldRows.length,oldMembers:oldMembers.length,
    retainedHistoricalNull:true,successiveConfirmedWrites:2,idempotent:true});
}};
`;
let mf;
try {
  // Copy only the source modules into a disposable module root: the actual
  // prior and next production schema helpers execute in the same local Worker.
  for(const [name,source] of [['old',oldRoot],['new',root]]){
    await mkdir(join(scratch,name),{recursive:true});
    await cp(join(source,'functions'),join(scratch,name,'functions'),{recursive:true});
  }
  mf=new Miniflare({modules:true,modulesRoot:scratch,
    scriptPath:join(scratch,'upgrade.mjs'),script:workerSource,
    modulesRules:[{type:'ESModule',include:['**/*.js','**/*.mjs']}],
    rootPath:scratch,host:'127.0.0.1',cf:false,compatibilityDate:'2026-05-03',
    kvNamespaces:['img_url'],d1Databases:['DB'],
    outboundService:()=>{throw Error('unexpected external connection')}});
  const res=await mf.dispatchFetch('http://localhost/verify');
  const body=await res.text();
  assert.equal(res.status,200,body);
  const value=JSON.parse(body);
  assert.deepEqual(value.migrationApplied,['0043_bundle_mutation_generation']);
  assert.equal(value.successiveConfirmedWrites,2);
  assert.equal(value.retainedHistoricalNull,true);
  assert.equal(value.idempotent,true);
  console.log('PASS native 0042 → 0043 migration:',JSON.stringify(value));
}finally{
  await mf?.dispose();
  await rm(scratch,{recursive:true,force:true});
}
