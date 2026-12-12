// Needs the integrated Phase 3 index with its local vendored auth assets. Local Pages only.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const root=resolve(process.argv[2] || fileURLToPath(new URL('../..',import.meta.url)));
const checks=[];
await withNavigationFixture(root,fixture=>fixture.withPages(async({origin,browser,adminContext,activateD1,confirmFixturePassword})=>{
  assert.match(origin,/^http:\/\/localhost:\d+$/);await activateD1();
  const ctx=await browser.newContext({baseURL:origin,viewport:{width:360,height:800},storageState:{cookies:await adminContext.cookies(),origins:[]}});
  try{
    const page=await ctx.newPage(),errors=[],code=[];
    // Never permit a test page to contact external systems. No route supplies or fakes private settings responses.
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    page.on('pageerror',e=>errors.push(e.name));
    page.on('request',r=>{const url=new URL(r.url());if(/\.(?:js|mjs|css)$/.test(url.pathname))code.push(url.pathname);});
    await page.goto('/?view=settings&group=services');
    const settings=page.locator('[data-native-settings]');await settings.getByRole('button',{name:'API Token',exact:true}).waitFor();
    const initial=code.length;
    await settings.getByRole('button',{name:'API Token',exact:true}).click();
    let pane=page.locator('[data-settings-panel=tokens]');
    await pane.getByRole('button',{name:'新建 Token',exact:true}).click();
    await pane.getByLabel('名称',{exact:true}).fill('本地一次性检验');
    await pane.getByRole('button',{name:'检查 Token 更改'}).click();
    await pane.getByRole('button',{name:'确认操作'}).click();await confirmFixturePassword(page);
    const secret=pane.getByLabel('新密钥',{exact:true});await secret.waitFor();
    assert.ok(await secret.evaluate(el=>el.value.startsWith('kvault_') && ![localStorage,sessionStorage].some(store=>
      Object.keys(store).some(k=>(store.getItem(k)||'').includes(el.value)))));
    await pane.getByRole('button',{name:'已保存，清除显示'}).click();assert.equal(await secret.count(),0);
    const token=pane.getByRole('listitem').filter({hasText:'本地一次性检验'});
    await token.getByRole('button',{name:'删除',exact:true}).click();await pane.getByRole('button',{name:'确认操作'}).click();await confirmFixturePassword(page);
    await token.waitFor({state:'detached'});checks.push('360px: target-specific password step-up, created and removed isolated Token; no client persistence');

    await pane.getByRole('button',{name:'关闭此项'}).click();await settings.getByRole('link',{name:'‹ 全部设置'}).click();
    await settings.locator('[data-settings-group=security]').click();await settings.getByRole('button',{name:'通行密钥',exact:true}).click();
    pane=page.locator('[data-settings-panel=passkeys]');
    const cdp=await ctx.newCDPSession(page);await cdp.send('WebAuthn.enable');
    const {authenticatorId}=await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',transport:'internal',
      hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true}});
    try{
      await pane.getByLabel('新通行密钥备注').fill('本地浏览器验证');
      await pane.getByRole('button',{name:'登记通行密钥',exact:true}).click();await pane.getByRole('button',{name:'确认操作'}).click();await confirmFixturePassword(page);
      const key=pane.getByRole('listitem').filter({hasText:'本地浏览器验证'});await key.waitFor();
      await key.getByRole('button',{name:'撤销此通行密钥'}).click();await pane.getByRole('button',{name:'确认操作'}).click();await confirmFixturePassword(page);
      await key.waitFor({state:'detached'});checks.push('vendored WebAuthn with Chromium virtual authenticator: registration and revocation through the new settings UI');
    }finally{await cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId});await cdp.detach();}
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    assert.deepEqual(code.slice(initial),[],'opening settings groups/panels must not start code requests');
    assert.deepEqual(errors,[]);checks.push('no new JS/CSS on panel switching; narrow page fits viewport');
  }finally{await ctx.close();}
}));
console.log(JSON.stringify({lane:'isolated local Pages/D1/KV/R2, Chromium virtual authenticator (not physical hardware)',checks},null,2));
