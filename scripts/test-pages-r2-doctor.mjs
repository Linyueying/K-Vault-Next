import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync, lstatSync, mkdirSync, copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const doctor=fileURLToPath(new URL('./cloudflare-pages-r2-doctor.js',import.meta.url));
const id='1'.repeat(32), dbId='11111111-2222-3333-4444-555555555555';
const otherId='2'.repeat(32), otherDb='22222222-3333-4444-5555-666666666666';
const bindingSet=(kvId=id,d1Id=dbId)=>({
  kv_namespaces:[{binding:'img_url',id:kvId}],
  d1_databases:[{binding:'DB',database_id:d1Id,database_name:'fixture-db'}],
  r2_buckets:[{binding:'R2_BUCKET',bucket_name:'fixture-r2'}],
});
const full=()=>({name:'fixture-site',pages_build_output_dir:'.',compatibility_date:'2026-05-03',...bindingSet()});
const args=['--compatibility-date','2026-05-03','--kv-id',id,'--d1-id',dbId,'--d1-name','fixture-db','--r2-bucket','fixture-r2'];

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'kvault-doctor-fixture-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'wrangler.jsonc');
  const run=(argv=[],file=path,env={})=>spawnSync(process.execPath,[doctor,'--config',file,...argv],{
    cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}),...env},
  });
  const write=config=>{
    const content=typeof config==='string'?config:JSON.stringify(config,null,2);
    writeFileSync(path,content,'utf8');return content;
  };
  return {dir,path,run,write};
}
const success=r=>{assert.equal(r.status,0,r.stderr);assert.equal(r.error,undefined);return r.stdout;};
function failure(r,pattern) {
  assert.notEqual(r.status,0,r.stdout);
  assert.equal(r.error,undefined);
  assert.match(r.stderr,pattern);
  assert.doesNotMatch(r.stderr,new RegExp(id+'|'+dbId+'|'+otherId+'|'+otherDb));
}
const parseGenerated=text=>JSON.parse(text.split('\n').filter(line=>!line.startsWith('//')).join('\n'));

test('check rejects missing, misnamed, malformed or duplicated required bindings',t=>{
  const {run,write,path}=fixture(t);
  const variations=[
    [c=>{delete c.d1_databases;},/DB/],
    [c=>{delete c.kv_namespaces;},/img_url/],
    [c=>{delete c.d1_databases;delete c.kv_namespaces;c.vars={DB:dbId,img_url:id};},/DB/],
    [c=>{c.d1_databases[0].binding='db';},/DB/],
    [c=>{c.kv_namespaces[0].binding='IMG_URL';},/img_url/],
    [c=>{c.d1_databases[0].database_id='not-a-uuid';},/database_id/],
    [c=>{c.d1_databases[0].database_name='';},/database_name/],
    [c=>{c.kv_namespaces[0].id='not-an-id';},/img_url/],
    [c=>{c.d1_databases={binding:'DB',database_id:dbId};},/DB/],
    [c=>{c.kv_namespaces.push({...c.kv_namespaces[0]});},/img_url/],
    [c=>{c.d1_databases.push({...c.d1_databases[0]});},/DB/],
    [c=>{c.vars={DB:'fixture-variable'};},/DB/],
    [c=>{c.r2_buckets[0].jurisdiction='wnam';},/jurisdiction/i],
  ];
  for(const [alter,expected] of variations) {
    const config=full();alter(config);const bytes=write(config);
    failure(run(['--check']),expected);
    assert.equal(readFileSync(path,'utf8'),bytes);
  }
});

test('generate and write require explicit KV and D1 details; default is read-only',t=>{
  const {run,path}=fixture(t);
  failure(run(['--kv-id',id]),/D1|--d1/i);
  failure(run(['--write','--kv-id',id]),/D1|--d1/i);
  failure(run(['--d1-id',dbId,'--d1-name','fixture-db']),/KV|--kv/i);
  failure(run(['--write','--d1-id',dbId,'--d1-name','fixture-db']),/KV|--kv/i);
  assert.equal(existsSync(path),false);
  failure(run(['--kv-id',id,'--d1-id',dbId]),/--d1-name|D1_DATABASE_NAME/);
  failure(run(['--allow-missing-kv','--d1-id',dbId,'--d1-name','fixture-db']),/allow-missing-kv/);
  failure(run(['--check','--write',...args]),/either --check or --write/);
  const generated=parseGenerated(success(run(args)));
  assert.deepEqual(generated.kv_namespaces,bindingSet().kv_namespaces);
  assert.deepEqual(generated.d1_databases,bindingSet().d1_databases);
  assert.deepEqual(generated.r2_buckets,bindingSet().r2_buckets);
  const fromEnv=parseGenerated(success(run([],path,{KV_NAMESPACE_ID:id,D1_DATABASE_ID:dbId,
    D1_DATABASE_NAME:'fixture-db',R2_BUCKET_NAME:'fixture-r2',PAGES_COMPATIBILITY_DATE:'2026-05-03'})));
  assert.deepEqual(fromEnv,generated);
  assert.equal(existsSync(path),false);
  success(run(['--write',...args]));
  assert.deepEqual(parseGenerated(readFileSync(path,'utf8')),generated);
  assert.match(success(run(['--check'])),/passed/i);
});

test('check honours Pages deployment environment overrides without assuming preview is used',t=>{
  const {run,write,path}=fixture(t);
  const cases=[
    [undefined,true],
    [{preview:{compatibility_flags:['nodejs_compat']}},true],
    [{production:{vars:{FIXTURE:'value'}}},false],
    [{preview:{kv_namespaces:bindingSet(otherId,otherDb).kv_namespaces}},false],
    [{production:{browser:{binding:'BROWSER'}}},false],
    [{production:{...bindingSet(),d1_databases:[]}},false],
    [{preview:{...bindingSet(otherId,otherDb),kv_namespaces:[]}},false],
    [{production:bindingSet(),preview:bindingSet(otherId,otherDb)},true],
    [{preview:null},false],
  ];
  for(const [env,valid] of cases){
    const c=full();if(env!==undefined)c.env=env;
    const bytes=write(c);const result=run(['--check']);
    if(valid)success(result);else failure(result,/env\.(preview|production)/);
    assert.equal(readFileSync(path,'utf8'),bytes);
  }
  const config={...full(),services:[{binding:'OTHER',service:'fixture-service'}],
    env:{preview:bindingSet(otherId,otherDb)}};
  const bytes=write(config);
  failure(run(['--check']),/env.preview: .*missing services/);
  assert.equal(readFileSync(path,'utf8'),bytes);
});

test('existing config including other bindings and full preview remains byte-exact, and write cannot follow aliases',t=>{
  const {dir,path,run,write}=fixture(t);
  const config={...full(),services:[{binding:'OTHER',service:'fixture-service'}],
    env:{preview:{...bindingSet(otherId,otherDb),services:[{binding:'OTHER',service:'fixture-preview'}]}}};
  const bytes='\uFEFF// owned setup; preserve the comment and id values\n'+JSON.stringify(config,null,2).replace(/\n\}$/u,',\n}')+'\n';
  write(bytes);
  success(run(['--check']));
  assert.equal(readFileSync(path,'utf8'),bytes);
  failure(run(['--write',...args]),/existing|overwrite|exists/i);
  failure(run(args),/existing|overwrite|exists/i);
  assert.equal(readFileSync(path,'utf8'),bytes);
  const link=join(dir,'link.jsonc');
  symlinkSync(path,link);
  failure(run(['--write',...args],link),/existing|overwrite|exists/i);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(path,'utf8'),bytes);
  const missing=join(dir,'missing.jsonc'),dangling=join(dir,'dangling.jsonc');
  symlinkSync(missing,dangling);
  failure(run(['--write',...args],dangling),/existing|overwrite|exists/i);
  assert.equal(existsSync(missing),false);
  assert.ok(lstatSync(dangling).isSymbolicLink());
});

test('generation never shadows an existing auto-discovered Wrangler configuration',t=>{
  const {dir,path,run}=fixture(t);
  const existing=join(dir,'wrangler.toml');
  const bytes='# existing binding and preview config\n[env.preview]\n';
  writeFileSync(existing,bytes,'utf8');
  failure(run(['--write',...args]),/existing Wrangler config/);
  assert.equal(existsSync(path),false);
  assert.equal(readFileSync(existing,'utf8'),bytes);
  const candidate=join(dir,'wrangler.candidate.jsonc');
  success(run(['--write',...args],candidate));
  success(run(['--check'],candidate));
  assert.equal(readFileSync(existing,'utf8'),bytes);
});

test('JSONC syntax errors do not echo private values and comments do not concatenate tokens',t=>{
  const {run,write}=fixture(t);
  const invalid='{"vars":{"PASSWORD":"fixture-secret-only"},"invalid":"fixture-secret-only" broken}';
  write(invalid);
  const syntax=run(['--check']);
  failure(syntax,/valid JSON\/JSONC/);
  assert.doesNotMatch(syntax.stderr,/fixture-secret-only/);
  const correct=JSON.stringify({...full(),vars:{FIXTURE:'https://fixture.invalid/a,}/* literal */'}});
  write(correct);success(run(['--check']));
  write(correct.replace('"fixture-r2"','"fixture-r2" /* unterminated'));
  failure(run(['--check']),/JSON\/JSONC/);
});

test('explicit relative --config uses the caller directory, while omitted path stays at the script repository',t=>{
  const {dir}=fixture(t);
  // The default path and all write targets belong to a disposable repository.
  const repository=join(dir,'repository'), scripts=join(repository,'scripts'), caller=join(dir,'caller');
  mkdirSync(scripts,{recursive:true});mkdirSync(caller);
  const isolated=join(scripts,'cloudflare-pages-r2-doctor.js');
  copyFileSync(doctor,isolated);
  const run=argv=>spawnSync(process.execPath,[isolated,...argv],{
    cwd:caller,encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})},
  });
  const defaultPath=join(repository,'wrangler.jsonc'), explicitPath=join(caller,'wrangler.jsonc');
  const defaultBytes=JSON.stringify(full()), explicitBytes=JSON.stringify({...full(),name:'caller-site'});
  writeFileSync(defaultPath,defaultBytes);
  writeFileSync(explicitPath,explicitBytes);
  success(run(['--check']));
  // A same-named repository file is deliberately invalid for this explicit check.
  writeFileSync(defaultPath,'invalid fixture');
  success(run(['--check','--config','wrangler.jsonc']));
  failure(run(['--check']),/valid JSON/);
  const candidate=join(caller,'candidate.jsonc');
  success(run(['--write','--config','candidate.jsonc',...args]));
  assert.equal(existsSync(candidate),true);
  assert.equal(existsSync(join(repository,'candidate.jsonc')),false);
  assert.equal(readFileSync(explicitPath,'utf8'),explicitBytes);
  assert.equal(readFileSync(defaultPath,'utf8'),'invalid fixture');
});

test('check warns about effective production/preview resource reuse without exposing identifiers or rejecting the configuration',t=>{
  const {run,write,path}=fixture(t);
  const shared=full();
  const mixedKv='abcd'.repeat(8), mixedDb='abcdefab-cdef-abcd-efab-cdefabcdefab';
  const cleanPreview={...bindingSet(otherId,otherDb),r2_buckets:[{binding:'R2_BUCKET',bucket_name:'distinct-preview'}]};
  const verify=(env,warnings)=>{
    const config={...shared,...(env?{env}:{})}, bytes=write(config);
    const result=run(['--check']);
    success(result);
    const output=result.stderr+'\n'+result.stdout;
    for(const name of ['img_url','DB','R2_BUCKET']){
      const matcher=new RegExp('Warning:.*'+name+'\\b','i');
      if(warnings.includes(name))assert.match(output,matcher);
      else assert.doesNotMatch(output,matcher);
    }
    assert.doesNotMatch(output,new RegExp(id+'|'+dbId+'|'+otherId+'|'+otherDb+'|'+mixedKv+'|'+mixedDb+'|fixture-r2|distinct-preview','i'));
    assert.equal(readFileSync(path,'utf8'),bytes);
  };
  verify(undefined,[]);
  verify({preview:{compatibility_flags:['nodejs_compat']}},['img_url','DB','R2_BUCKET']);
  verify({production:bindingSet(mixedKv,mixedDb),preview:bindingSet(mixedKv.toUpperCase(),mixedDb.toUpperCase())},['img_url','DB','R2_BUCKET']);
  verify({preview:cleanPreview},[]);
  verify({production:bindingSet(otherId,otherDb),preview:cleanPreview},['img_url','DB']);
  verify({preview:{...bindingSet(id,otherDb),r2_buckets:[{binding:'R2_BUCKET',bucket_name:'fixture-r2',jurisdiction:'eu'}]}},['img_url']);
});

test('compatibility dates require actual calendar dates for generation, default and overridden environments',t=>{
  const {run,write,dir}=fixture(t);
  for(const date of ['2026-99-99','2026-02-29','2026-04-31','2026-00-20','2026-05-00']){
    write({...full(),compatibility_date:date});
    failure(run(['--check']),/compatibility_date/);
    write({...full(),env:{preview:{compatibility_date:date}}});
    failure(run(['--check']),/env.preview:.*compatibility_date/);
    failure(run([...args,'--compatibility-date',date],join(dir,'new-candidate.jsonc')),/compatibility_date/);
  }
  for(const date of ['2024-02-29','2026-12-31']){
    write({...full(),compatibility_date:date,env:{production:{compatibility_date:'2026-02-28'}}});
    success(run(['--check']));
  }
});
