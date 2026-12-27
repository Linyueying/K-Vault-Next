// Synthetic only: production handlers, a migrated in-memory SQLite DB or a local Map, and an in-process R2 double.
import assert from 'node:assert/strict';
import {makeMigratedEnv} from './test-utils.mjs';
import {beginD1Maintenance,recordD1Authority,requireOperationalD1} from '../functions/utils/d1-authority.js';
import {registerFileRecord} from '../functions/utils/file-record.js';
import {buildPasswordFields} from '../functions/utils/share-options.js';
import {buildBundlePasswordFields,readBundle,writeBundle} from '../functions/utils/share-bundle.js';
import {putThumb} from '../functions/utils/thumb-store.js';
import {onRequest as info} from '../functions/api/share-info.js';
import {onRequest as file} from '../functions/file/[[path]].js';
import {onRequest as thumb} from '../functions/thumb/[[path]].js';
import {onRequest as shortlink} from '../functions/s/[slug].js';
import {onRequest as root} from '../functions/_middleware.js';
let fixtureSequence=0;

export const base = 'https://bundle-fixture.invalid';
export const groupPass = '合集测试 🌙 +';
export const memberPass = '文件测试 🍂 &';
export const cookiePair = res => res.headers.get('set-cookie')?.split(';')[0] || '';
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOMe3WFgYGBiYGBgYGBAQAZBAIgoDqoNQAAAABJRU5ErkJggg==','base64');
export const fixtures = [
  {id:'private-origin-id-img',name:'插画.png',folder:'photos',bytes:png},
  {id:'private-origin-id-text',name:'说明.txt',folder:'photos/child',bytes:Buffer.from('synthetic text for scoped ranges')},
  {id:'private-origin-id-extra',name:'独立密码.txt',folder:'private',bytes:Buffer.from('independent secret'),protected:true},
];

export async function createFixture({kvOnly=false,secret='local-random-test-signing-key-32-bytes'} = {}) {
  const obj = new Map(), records = new Map();
  const reads = {object:0,thumb:0};
  // Independent disposable sites share this test process, not one IP budget.
  const ip='192.0.2.'+(++fixtureSequence);
  const env = {...(kvOnly ? {} : makeMigratedEnv()),FILE_URL_SECRET:secret,
    img_url:{
      async get(key,format) {
        const value=records.get(key)?.value ?? null;
        return format==='json' && typeof value==='string' && value ? JSON.parse(value) : value;
      },
      async getWithMetadata(key,options={}) {
        if(key.startsWith('thumb:')) reads.thumb++;
        const r=records.get(key);
        if(!r) return null;
        return options.type==='arrayBuffer' && ArrayBuffer.isView(r.value)
          ? {...r,value:r.value.buffer.slice(r.value.byteOffset,r.value.byteOffset+r.value.byteLength)} : r;
      },
      async put(key,value,options={}) { records.set(key,{value,metadata:options.metadata || null}); },
      async delete(key) { records.delete(key); },
      async list({prefix='',limit=1000}={}) {
        const keys = [...records].filter(([key])=>key.startsWith(prefix)).slice(0,limit).map(([name,r])=>({name,metadata:r.metadata}));
        return {keys,list_complete:true};
      },
    },
    R2_BUCKET:{
      async head(key) { reads.object++; const data=obj.get(key); return data ? {size:data.length} : null; },
      async get(key,opts={}) { reads.object++; const data=obj.get(key); if(!data) return null;
        const r=opts.range, lo=r?.suffix ? data.length-r.suffix : r?.offset || 0;
        const view=r ? data.subarray(lo,r.length ? lo+r.length : undefined) : data;
        return {size:data.length,range:r,body:new Response(view).body};
      },
    },
  };
  if(!kvOnly) {
    const localDb='synthetic-bundle-fixture';
    // The known fixture owns both bindings; mirror the verified maintenance
    // marker + ready identity prerequisite, never relax the root gate.
    await beginD1Maintenance(env,localDb);
    env._db.prepare("INSERT OR REPLACE INTO deployment_d1_upgrade(singleton,database_id,ready_at,state) VALUES(1,?,1000,'{}')").run(localDb);
    await recordD1Authority(env,localDb);
    await requireOperationalD1(env);
  }
  for(const entry of fixtures) {
    const key='r2:'+entry.id;
    const meta={fileName:entry.name,storageType:'r2',fileType:entry.name.endsWith('.png')?'image':'document',
      fileSize:entry.bytes.length,folderPath:entry.folder,r2Key:entry.id,TimeStamp:1200,
      ...(entry.protected ? {shareSlug:'individual-test',...await buildPasswordFields(memberPass)} : {})};
    obj.set(entry.id,entry.bytes);
    if(kvOnly) await env.img_url.put(key,'',{metadata:meta});
    else assert.equal((await registerFileRecord(env,key,meta)).ok,true);
  }
  assert.ok((await putThumb(env,'r2:'+fixtures[0].id,Uint8Array.from(png),{contentType:'image/png'})).ok);
  const snapshot = {slug:'scope-a',type:'files',fileIds:fixtures.map(e=>'r2:'+e.id),createdAt:1200};
  await writeBundle(env,{...snapshot,...await buildBundlePasswordFields(groupPass)});
  await writeBundle(env,{slug:'scope-b',type:'files',fileIds:[snapshot.fileIds[0]],createdAt:1800,...await buildBundlePasswordFields(groupPass)});
  await writeBundle(env,{slug:'live-photos',type:'folder',folderPath:'photos',includeSubfolders:true,createdAt:2400});
  const dispatch = async request => {
    const url = new URL(request.url);
    if(url.pathname==='/api/share-info') return info({request,env});
    if(url.pathname.startsWith('/s/')) return shortlink({request,env,params:{slug:url.pathname.slice(3)}});
    const deferred=[];
    const handler=url.pathname.startsWith('/thumb/')?thumb:file;
    const response=await handler({request,env,params:{path:url.pathname.slice(url.pathname.indexOf('/',1)+1).split('/')},
      waitUntil(job){deferred.push(job);}});
    await Promise.all(deferred);
    return response;
  };
  const routeThroughRoot = request => {
    const headers=new Headers(request.headers);
    headers.set('CF-Connecting-IP',ip);
    const admittedRequest=new Request(request,{headers});
    return root({request:admittedRequest,env,params:{},waitUntil(){},next:()=>dispatch(admittedRequest)});
  };
  // Only the explicit historical KV-only test invokes the compatibility
  // helper directly. All normal D1 cases use the real root admission gate.
  const route = kvOnly ? dispatch : routeThroughRoot;
  const fetchRoute=(path,init)=>route(new Request(new URL(path,base),init));
  const fetchRoot=(path,init)=>routeThroughRoot(new Request(new URL(path,base),init));
  const list=(slug='scope-a',password=groupPass)=>fetchRoute('/api/share-info?b='+slug,
    {headers:password?{'X-KVault-Share-Password':encodeURIComponent(password)}:{}});
  const update=async (slug,delta)=>writeBundle(env,{...await readBundle(env,slug),...delta});
  return {env,reads,list,fetchRoute,fetchRoot,update,route,dispatch,records,close:()=>env._db?.close()};
}
