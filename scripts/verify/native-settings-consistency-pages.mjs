// Explicit opt-in. Only synthetic files in temporary loopback Pages/D1/KV/R2.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const root=resolve(process.argv[2]||'.');
const checks=await withNavigationFixture(root,f=>f.withPages(async({origin,adminContext,activateD1})=>{
  assert.match(origin,/^http:\/\/localhost:\d+$/);
  await activateD1();
  const api=adminContext.request, folder='consistency-browser-qa', name='local-consistency.txt';
  assert.ok((await api.post('/api/manage/folders',{data:{path:folder}})).ok());
  const upload=await api.post('/upload',{multipart:{folderPath:folder,storageMode:'r2',
    file:{name,mimeType:'text/plain',buffer:Buffer.from('temporary consistency browser fixture')}}});
  assert.equal(upload.status(),200);
  const list=await api.get('/api/manage/list?'+new URLSearchParams({view:'browser',scope:'folder',folder}));
  assert.equal(list.status(),200);
  const entry=(await list.json()).keys.find(row=>row.metadata.fileName===name);
  assert.ok(entry?.id && entry.id!==entry.name, 'a D1 row ID is not its object key');
  const page=await adminContext.newPage(), requests=[], errors=[];
  const endpoint='/api/admin/db-status';
  await page.setViewportSize({width:360,height:800});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  page.on('pageerror',e=>errors.push(e.name));
  page.on('request',r=>{const url=new URL(r.url());if(url.pathname===endpoint&&url.searchParams.get('check')==='consistency')requests.push({
    method:r.method(),target:url.searchParams.get('target'),id:url.searchParams.get('fileId'),telegram:url.searchParams.get('telegram'),
  });});
  const button=(where,label)=>where.getByRole('button',{name:label,exact:true});
  const panel=page.locator('[data-native-consistency]');
  const waitClean=()=>panel.locator('[data-check-verdict="ok"]').waitFor();
  try {
    await page.goto('/?'+new URLSearchParams({view:'files',folder}));
    const time=await page.evaluate(()=>performance.timeOrigin);
    const row=page.locator('[data-file-origin="index"]').filter({hasText:name});
    await button(row,'文件操作：'+name).click();
    await button(row,'核对文件一致性').click();
    await panel.waitFor();
    assert.deepEqual(requests,[]);
    const url=new URL(page.url());assert.equal(url.searchParams.get('view'),'settings');
    assert.ok(!url.href.includes(encodeURIComponent(entry.id))&&!url.href.includes(name));
    assert.equal(await page.evaluate(()=>performance.timeOrigin),time);
    await button(panel,'开始新检查').click();
    await waitClean();
    assert.ok(requests.length>0 && requests.every(x=>x.method==='GET' && x.target==='file' && x.id===entry.id));
    const targeted=requests.length;
    await panel.getByRole('radio',{name:'全局记录',exact:true}).check();
    assert.equal(requests.length,targeted);
    await button(panel,'开始新检查').click();
    await panel.getByText('全局核对完成，未发现问题',{exact:true}).waitFor();
    assert.ok(requests.length>targeted && requests.slice(targeted).every(x=>x.method==='GET' && !x.id && x.telegram!=='1'));
    assert.ok(await page.evaluate(({id,file})=>![localStorage,sessionStorage].some(s=>Object.keys(s).some(k=>{
      const value=s.getItem(k)||'';return value.includes(id)||value.includes(file);
    })),{id:entry.id,file:name}), 'neither target ID nor name may persist');
    assert.deepEqual(errors,[]);
    return ['single-file D1 identity; no scan on navigation', 'explicit global read-only scan against disposable D1 and R2; no vendor calls', 'no persisted target ID or filename'];
  } finally {await page.close();}
}));
console.log(JSON.stringify({lane:'synthetic loopback Pages/D1/KV/R2',checks},null,2));
