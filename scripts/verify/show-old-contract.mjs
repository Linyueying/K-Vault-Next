// Optional, repeatable rollback check against an actual previous local checkout. No network or live credentials.
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeMigratedEnv} from '../test-utils.mjs';
if(!process.argv[2])throw Error('Provide a local checkout of a previous deployment');
const root=resolve(process.argv[2]);
const {onRequestPost:publish}=await import(pathToFileURL(join(root,'functions/api/manage/show.js')));
const {onRequest:middleware}=await import(pathToFileURL(join(root,'functions/api/manage/_middleware.js')));
const {DB,_db}=makeMigratedEnv();
try{
  DB.batch=async statements=>Promise.all(statements.map(s=>s.run()));
  const pass=crypto.randomUUID(),env={DB,BASIC_USER:'fixture',BASIC_PASS:pass,DISABLE_RATE_LIMIT:'true',img_url:{get:async()=>null,getWithMetadata:async()=>null}};
  _db.prepare("INSERT INTO files(id,kv_key,storage,file_name,file_size,uploaded_at) VALUES('asset.png','r2:asset.png','r2','合成作品.png',8,123)").run();
  const send=async action=>{const url='https://rollback-fixture.invalid/api/manage/show',origin=new URL(url).origin;
    const request=new Request(url,{method:'POST',headers:{Origin:origin,Authorization:'Basic '+btoa('fixture:'+pass),'Content-Type':'application/json'},
      body:JSON.stringify({action,entries:[{key:'r2:asset.png',title:'合成作品'}],ifMatch:{id:'asset.png',folder:'',fileName:'合成作品.png',size:8,at:123,version:0}})});
    const c={env,request,data:{}};const gates=Array.isArray(middleware)?middleware:[middleware];const call=i=>i===gates.length?publish(c):gates[i]({...c,next:()=>call(i+1)});
    return call(0);
  };
  assert.equal((await send('publish-indexed')).status,400);assert.equal(_db.prepare('SELECT count(*) AS n FROM show_entries').get().n,0);
  // Demonstrate that this old handler would ignore the new field on the old action (reason for the distinct discriminator).
  assert.deepEqual(await(await send('publish')).json(),{added:1,existing:0,rejected:0});
  console.log('PASS: actual previous handler rejected indexed publication with zero writes; legacy control published one synthetic work.');
}finally{_db.close();}
