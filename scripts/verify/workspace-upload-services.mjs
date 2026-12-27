// Test the URL and guest lanes against actual Pages Functions. Only an in-process source
// and a disposable Telegram HTTP substitute are reachable; never loads cloud credentials.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {extname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo=resolve(process.argv[2] || fileURLToPath(new URL('../..',import.meta.url)));
const cli=resolve(process.env.KVAULT_WRANGLER_CLI || join(repo,'node_modules/wrangler/bin/wrangler.js'));
const {Miniflare}=createRequire(cli)('miniflare');
const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
const tmp=await mkdtemp(join(tmpdir(),'nav-upload-services-')), build=join(tmp,'build');
const source='https://source.example/nav-url.txt', tg='https://telegram-fixture.invalid';
const bytes=Buffer.from('K-Vault isolated admin-workspace URL transfer\n'), guestBytes=Buffer.from('synthetic visitor\n');
const digest=body=>createHash('sha256').update(body).digest('hex');
const bad=[],objects=new Map(), mime='application/octet-stream';
let upstreamGets=0, tgWrites=0, mf,browser;
async function outbound(req) {
  const url=new URL(req.url), op=url.pathname.split('/').pop();
  if(url.href===source && ['HEAD','GET'].includes(req.method)) {
    if(req.method==='GET') upstreamGets++;
    return new Response(req.method==='HEAD'?null:bytes,{headers:{'Content-Type':'text/plain','Content-Length':String(bytes.length)}});
  }
  if(url.origin===tg && op==='sendDocument' && req.method==='POST') {
    const file=(await req.formData()).get('document'), id='fixture_'+ ++tgWrites;
    assert.equal(file.name,'nav-guest.bin'); objects.set(id,Buffer.from(await file.arrayBuffer()));
    return Response.json({ok:true,result:{message_id:tgWrites,document:{file_id:id,file_size:file.size}}});
  }
  if(url.origin===tg && op==='getFile') {
    const id=url.searchParams.get('file_id'); assert.ok(objects.has(id));
    return Response.json({ok:true,result:{file_id:id,file_path:'objects/'+id}});
  }
  if(url.origin===tg && url.pathname.startsWith('/file/') && objects.has(op)) {
    return new Response(objects.get(op),{headers:{'Content-Type':mime,'Content-Length':String(objects.get(op).length)}});
  }
  bad.push(req.method+' '+url.hostname);return new Response(null,{status:404});
}
async function assets(request) {
  const pathname=new URL(request.url).pathname;
  const path=pathname==='/' ? '/index.html' : pathname;
  if(!/^\/(?:index\.html|assets\/[A-Za-z0-9_./-]+)$/.test(path) || path.includes('..')) return new Response(null,{status:404});
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png'};
  try {return new Response(await readFile(join(repo,path)),{headers:{'Content-Type':types[extname(path)]||mime}});}
  catch { return new Response(null,{status:404}); }
}
try {
  execFileSync(process.execPath,[cli,'pages','functions','build','functions','--outdir',build,'--compatibility-date','2026-05-03','--compatibility-flag','enable_request_signal'],{cwd:repo,stdio:'pipe',env:{...process.env,WRANGLER_SEND_METRICS:'false',XDG_CONFIG_HOME:tmp}});
  mf=new Miniflare({modules:true,modulesRoot:build,scriptPath:join(build,'index.js'),rootPath:tmp,host:'127.0.0.1',
    cf:false,compatibilityDate:'2026-05-03',compatibilityFlags:['enable_request_signal'],kvNamespaces:['img_url'],
    r2Buckets:['R2_BUCKET'],d1Databases:['DB'],serviceBindings:{ASSETS:assets},outboundService:outbound,
    bindings:{BASIC_USER:'navigation-fixture',BASIC_PASS:'local-navigation-test-only',CUSTOM_BOT_API_URL:tg,TG_BOT_TOKEN:'123456:fixture',TG_CHAT_ID:'-100123456',
      TELEGRAM_METADATA_MODE:'on',TG_UPLOAD_NOTIFY:'false',GUEST_UPLOAD:'true',GUEST_DAILY_LIMIT:'1',GUEST_MAX_FILE_SIZE:'256'}});
  const ready=new URL(await mf.ready); ready.hostname='localhost'; const origin=ready.origin;
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
  const admin=await browser.newContext({baseURL:origin}), guest=await browser.newContext({baseURL:origin,viewport:{width:360,height:780}});
  for(const ctx of [admin,guest]) {
    ctx.setDefaultTimeout(15000);
    await ctx.addInitScript(()=>localStorage.setItem('kvChunkLaunchSeen:v1','1'));
  }
  const login=await admin.request.post(origin+'/api/auth/login',{data:{username:'navigation-fixture',password:'local-navigation-test-only'}});
  assert.equal(login.status(),200); await admin.addInitScript(()=>localStorage.setItem('storageMode','r2'));
  const page=await admin.newPage(); await page.goto(origin+'/?view=uploads');
  await page.locator('.upload-zone .upload-destination').waitFor();
  await page.getByRole('button',{name:'URL 转存',exact:true}).click();
  await page.getByRole('textbox',{name:'源文件 URL'}).fill(source);
  const managed = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/manage/upload/url' &&
    r.request().method()==='POST' && r.request().headers()['accept']?.includes('application/x-ndjson'));
  await page.getByRole('button',{name:'开始转存'}).click();
  assert.equal((await managed).status(),200);
  const result=page.locator('.url-task.is-done'); await result.waitFor();
  const url=await result.locator('a[aria-label="新窗口打开"]').getAttribute('href');
  assert.equal(new URL(url,origin).origin,origin);
  const downloaded=await admin.request.get(new URL(url,origin).href);
  assert.equal(downloaded.status(),200); assert.deepEqual(await downloaded.body(),bytes); assert.ok(upstreamGets>0);
  const list=await page.evaluate(async()=>{const r=await fetch('/api/manage/list?view=browser'); if(!r.ok)throw Error('index read '+r.status);return r.json();});
  assert.equal(list.keys.filter(row=>row.metadata.fileName==='nav-url.txt').length,1);

  // A former owner's localStorage exists in this browser; anonymous guest UI must never read or expose it.
  await guest.addInitScript(()=>{localStorage.setItem('uploadHistory',JSON.stringify([{name:'owner-private-marker',url:'/file/private'}]));});
  const visitor=await guest.newPage(); await visitor.goto(origin+'/?view=uploads&upload=1');
  const refused=await guest.request.post(origin+'/api/manage/upload/url',{
    data:{url:source},headers:{Origin:origin},
  });
  assert.equal(refused.status(),401);
  const beforeGuest=upstreamGets;
  await visitor.locator('.upload-zone .upload-destination').waitFor();
  assert.equal(await visitor.locator('a[href="/admin/transfers"]').count(),0);
  await visitor.getByRole('button',{name:'本地历史',exact:true}).click();
  assert.equal(await visitor.getByText('owner-private-marker').count(),0);
  await visitor.keyboard.press('Escape');
  async function upload(name,body) {
    const [choose]=await Promise.all([visitor.waitForEvent('filechooser'),visitor.getByRole('button',{name:'选择文件',exact:true}).click()]);
    const received=visitor.waitForResponse(r=>new URL(r.url()).pathname==='/upload' && r.request().method()==='POST');
    await choose.setFiles({name,mimeType:mime,buffer:body});
    return received;
  }
  const first=await upload('nav-guest.bin',guestBytes);
  assert.equal(first.status(),200);
  const [published]=await first.json(); assert.ok(published.src);
  const delivered=await guest.request.get(origin+published.src);
  assert.equal(delivered.status(),200);assert.deepEqual(await delivered.body(),guestBytes);
  const quota=await upload('nav-guest-over-quota.bin',Buffer.from('do not store'));
  assert.equal(quota.status(),429); assert.equal((await quota.json()).code,'GUEST_DAILY_LIMIT_REACHED');
  assert.equal(tgWrites,1);
  assert.equal((await guest.request.get(origin+'/api/manage/list?view=browser')).status(),401);
  assert.equal(JSON.parse(await visitor.evaluate(()=>localStorage.getItem('uploadHistory')))[0].name,'owner-private-marker');
  assert.equal(upstreamGets,beforeGuest);
  assert.deepEqual(bad,[]);
  console.log(JSON.stringify({url:{source:'protocol fixture',storage:'local R2',sha256:digest(bytes)},guest:{provider:'Telegram protocol fixture',sha256:digest(guestBytes),writes:tgWrites,nextStatus:quota.status()}},null,2));
} finally {
  await browser?.close(); await mf?.dispose(); await rm(tmp,{recursive:true,force:true});
}
