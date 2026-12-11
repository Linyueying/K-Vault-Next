// Real auth, Pages Functions, D1/KV and local R2. The fault cases change only
// the browser-facing response; this never connects to external storage.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pathOf = req => new URL(req.url()).pathname;
const air = '/api/airdrop/';
const roomStatus = (code, token) => air+'status?'+new URLSearchParams({code,token});

async function homeSender(page, origin, file) {
  await page.goto(origin+'/');
  await page.locator('#openAirdropSend').click();
  const create = page.waitForResponse(r=>pathOf(r)===air+'create');
  await page.locator('#airdropFile').setInputFiles(file);
  const response=await create;
  assert.equal(response.status(),200);
  const room = await response.json();
  assert.equal(room.ok,true); assert.match(room.code,/^\d{6}$/);
  await page.locator('#airdropCodePanel.is-show').waitFor();
  return { room, async send() {}, async done() {
    await page.locator('#airdropSendInfo').getByText('对方已接收，临时文件已销毁。').waitFor();
  }};
}

async function index2Sender(page, origin, file) {
  await page.goto(origin+'/index2.html');
  await page.locator('#dockAirdrop').click();
  await page.locator('#adChooseBtn').waitFor();
  const create = page.waitForResponse(r=>pathOf(r)===air+'create');
  await page.locator('#airdropFileInput').setInputFiles(file);
  const response=await create;
  assert.equal(response.status(),200);
  const room=await response.json();
  assert.equal(room.ok,true); assert.match(room.code,/^\d{6}$/);
  await page.locator('.code-digits').waitFor();
  return { room, async send() {}, async done() {
    await page.locator('#adSendStatus').getByText('对方已全部接收，临时文件已销毁。').waitFor();
  }};
}

async function advancedSender(page, origin, file) {
  await page.goto(origin+'/?view=uploads');
  await page.getByRole('button',{name:'隔空投送',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'隔空投送',exact:true});
  const create = page.waitForResponse(r=>pathOf(r)===air+'create');
  await panel.getByRole('button',{name:/发送/}).click();
  const response=await create;
  assert.equal(response.status(),200);
  const room=await response.json();
  assert.equal(room.ok,true); assert.match(room.code,/^\d{6}$/);
  return { room, async send() {
    await panel.getByRole('button',{name:'从本地选取'}).waitFor();
    await panel.locator('input[type="file"]').setInputFiles(file);
    await panel.getByRole('button',{name:'发送 1 个文件',exact:true}).click();
  }, async done() { await panel.getByText('对方已接收文件。').waitFor(); }};
}

async function homeReceiver(page, origin, code, guest) {
  await page.goto(origin+(guest ? '/?airdrop='+code : '/'));
  if (!guest) {
    await page.locator('#openAirdropRecv').click();
    await page.locator('#airdropCodeInput').fill(code);
  } else {
    await page.locator('#airdropCodeInput').waitFor();
    assert.equal(await page.locator('#airdropCodeInput').inputValue(),code);
  }
  await page.locator('#airdropRecvBtn').click();
  await page.locator('#airdropRecvInfo').getByText(/已连接|对方正在上传/).waitFor();
  return { async done() { await page.locator('#airdropRecvInfo').getByText('已接收 1 个文件。').waitFor(); }};
}

async function index2Receiver(page, origin, code) {
  await page.goto(origin+'/index2.html?airdrop='+code);
  await page.locator('#adRecvStatus').getByText(/已配对|发送方正在上传/).waitFor();
  return { async done() {
    await page.locator('#adRecvStatus').getByText('已接收全部 1 个文件，临时文件已销毁。').waitFor();
  }};
}

async function advancedReceiver(page, origin, code) {
  await page.goto(origin+'/?view=uploads');
  await page.getByRole('button',{name:'隔空投送',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'隔空投送',exact:true});
  await panel.getByRole('button',{name:/接收/}).click();
  await panel.getByRole('textbox',{name:'连接码'}).fill(code);
  await panel.getByRole('button',{name:'连接',exact:true}).click();
  await panel.getByText('等待对方发送文件').waitFor();
  return { async done() { await panel.getByText('文件已交给浏览器保存。').waitFor(); }};
}

async function scenario(env, {send, receive, guest=false, fault='', width=1100}) {
  const sender=await env.adminContext.newPage(), receiver=await (guest?env.guestContext:env.adminContext).newPage();
  const operations=[], errors=[], realFaults=[], responses=[];
  let receiverDownloads=0;
  const name='airdrop-'+(fault||send)+'-fixture.txt', bytes=Buffer.from('isolated relay bytes '+name);
  const receiverInfo=receive==='index2'?'#adRecvStatus':'#airdropRecvInfo';
  try {
    sender.on('pageerror',error=>errors.push(error.message));
    receiver.on('pageerror',error=>errors.push(error.message));
    receiver.on('download',()=>receiverDownloads++);
    for (const [role,page] of [['send',sender],['recv',receiver]]) page.on('response', response=>{
      if (pathOf(response).startsWith(air)) responses.push([role,pathOf(response),response.status()]);
    });
    await sender.setViewportSize({width,height:760});
    await receiver.setViewportSize({width,height:760});
    await sender.addInitScript(()=>localStorage.setItem('kvChunkLaunchSeen:v1','1'));
    await receiver.addInitScript(()=>localStorage.setItem('kvChunkLaunchSeen:v1','1'));
    receiver.on('request',req=>{
      const path=pathOf(req);
      if(path===air+'download'||path===air+'complete') {
        operations.push({path,method:req.method(),receipt:!!req.headers()['x-kvault-download-receipt']});
      }
    });
    if(fault==='missing receipt') await receiver.route(url=>url.pathname===air+'download',async route=>{
      if(route.request().method()!=='GET')return route.continue();
      const response=await route.fetch();
      assert.equal(response.status(),200);
      const headers=response.headers();
      assert.ok(headers['x-kvault-download-receipt']);
      delete headers['x-kvault-download-receipt'];
      realFaults.push('receipt removed after real storage read');
      await route.fulfill({response,headers});
    });
    if(fault==='unconfirmed completion') await receiver.route(url=>url.pathname===air+'complete',async route=>{
      realFaults.push('completion denied before server execution');
      await route.fulfill({status:409,json:{error:'测试：还有文件未确认。'}});
    });
    const sent=await ({home:homeSender,advanced:advancedSender,index2:index2Sender}[send])(sender,env.origin,{name,mimeType:'text/plain',buffer:bytes});
    const downloaded=fault==='missing receipt'?null:receiver.waitForEvent('download');
    void downloaded?.catch(() => {});
    const got=await ({home:homeReceiver,advanced:advancedReceiver,index2:index2Receiver}[receive])(receiver,env.origin,sent.room.code,guest);
    await sent.send();
    if(fault) {
      const expected=fault==='missing receipt'?/未收到下载回执/:/还有文件未确认/;
      await receiver.locator(receiverInfo).getByText(expected).waitFor();
      assert.equal(await receiver.locator(receiverInfo).getByText(/已接收(?:全部)? .*个文件/).count(),0);
      assert.equal(realFaults.length,1);
      if(fault==='missing receipt') {
        assert.deepEqual(operations.map(a=>a.method),['GET']);
        assert.equal(receiverDownloads,0,'a receipt-less response is never handed off');
      } else {
        assert.deepEqual(operations.map(a=>a.method),['GET','POST','POST']);
        assert.equal(operations[1].receipt,true);
        assert.deepEqual(await readFile(await (await downloaded).path()),bytes);
      }
      const response=await env.adminContext.request.get(roomStatus(sent.room.code,sent.room.senderToken));
      assert.equal(response.status(),200);
      assert.equal((await response.json()).session.status,'uploaded');
      return {receive,fault,operations:operations.map(x=>x.method),cloudNotCompleted:true};
    }
    const download=await downloaded;
    assert.equal(download.suggestedFilename(),name);
    assert.deepEqual(await readFile(await download.path()),bytes);
    await got.done();
    await sent.done();
    assert.equal(operations.filter(row=>row.method==='POST'&&row.path===air+'download'&&row.receipt).length,1);
    assert.equal(operations.filter(row=>row.method==='POST'&&row.path===air+'complete').length,1);
    assert.deepEqual(errors,[]);
    const status=await env.adminContext.request.get(roomStatus(sent.room.code,sent.room.senderToken));
    assert.equal((await status.json()).session.status,'done');
    return {send,receive,guest,width,bytes:bytes.length,sha256:digest(bytes),serverConfirmed:true};
  } catch (error) {
    console.error('Airdrop fixture failure', {send,receive,guest,fault,responses,errors,
      sender:await sender.locator('#airdropSendInfo,#adSendStatus,.ad-status__title,.ad-notice').allTextContents(),
      receiver:await receiver.locator('#airdropRecvInfo,#adRecvStatus,.ad-status__title,.ad-notice').allTextContents()});
    throw error;
  } finally { await receiver.close(); await sender.close(); }
}

const repo=resolve(process.argv[2]||'.');
const workbenchCases=[
  {send:'home',receive:'advanced',width:1100},
  {send:'advanced',receive:'home',guest:true,width:360},
  {send:'home',receive:'home',guest:true,fault:'missing receipt',width:360},
  {send:'home',receive:'home',guest:true,fault:'unconfirmed completion',width:360},
];
const compatibilityCases=[
  {send:'index2',receive:'home',guest:true,width:1100},
  {send:'advanced',receive:'index2',guest:true,width:360},
  {send:'home',receive:'index2',guest:true,fault:'missing receipt',width:360},
  {send:'home',receive:'index2',guest:true,fault:'unconfirmed completion',width:360},
];
async function run(cases) {
  return withNavigationFixture(repo, fixture=>fixture.withPages(async env=>{
    await env.activateD1();
    const changed=await env.adminContext.request.post('/api/manage/settings',{data:{
      airdrop:{enabled:true,guestAllowed:false,guestReceiveAllowed:true,maxFileSize:64*1024,dailyLimit:10},
    }});
    assert.equal(changed.status(),200);
    const checked=await env.adminContext.request.get('/api/manage/settings');
    const {airdrop}=await checked.json();
    assert.deepEqual([airdrop.enabled,airdrop.guestAllowed,airdrop.guestReceiveAllowed],[true,false,true]);
    assert.equal((await env.guestContext.request.post(air+'create')).status(),401);
    assert.equal((await env.guestContext.request.get('/api/manage/settings')).status(),401);
    const results=[];
    for(const caseOf of cases) {
      results.push(await scenario(env,caseOf));
      console.log(JSON.stringify(results.at(-1)));
    }
  }));
}
if (process.env.KVAULT_AIRDROP_SURFACE !== 'index2') await run(workbenchCases);
if (process.env.KVAULT_AIRDROP_SURFACE !== 'workbench') await run(compatibilityCases);
