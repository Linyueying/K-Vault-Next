import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync, lstatSync} from 'node:fs';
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
