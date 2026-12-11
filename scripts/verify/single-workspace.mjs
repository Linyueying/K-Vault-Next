// Cross-entry integration against the real local Pages Functions. No hosted account, service or storage.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';

const pathname = req => new URL(req.url()).pathname;

/** Confirm legacy query URLs restore a business view (not just the address bar).
 * @param {object} env Isolated browser contexts and bindings from withNavigationFixture. @returns {Promise<object>} */
export async function verifyWorkspaceRoutes(env) {
  await env.activateD1();
  const pages = env.adminContext.request;
  const folder = 'single-routes', name = 'single-route-needle.txt';
  const created = await pages.post('/api/manage/folders',{data:{path:folder}});
  assert.equal(created.status(),200);
  const upload = await pages.post('/upload',{multipart:{storageMode:'r2',folderPath:folder,
    file:{name,mimeType:'text/plain',buffer:Buffer.from('one workspace, one owner')}}});
  assert.equal(upload.status(),200);
  const receipt = await upload.json();
  const path = (Array.isArray(receipt) ? receipt[0] : receipt).src;
  assert.ok(path.startsWith('/file/'));
  const key = decodeURIComponent(path.slice('/file/'.length));
  const file = await pages.get(path);
  assert.equal(await file.text(),'one workspace, one owner');
  const page = await env.adminContext.newPage();
  const requests = [], documents = [], errors = [], uploads = [];
  page.on('request',r => {
    requests.push(pathname(r));
    if (r.method()==='POST' && (pathname(r)==='/upload' || pathname(r).startsWith('/api/chunked-upload/'))) uploads.push(pathname(r));
    if (r.resourceType() === 'document' && r.frame() === page.mainFrame()) documents.push(pathname(r));
  });
  page.on('pageerror',e => errors.push(e.message));
  try {
    await page.goto('/?airdrop=817263');
    await page.locator('#airdropModal[open]').waitFor();
    assert.equal(await page.locator('#airdropCodeInput').inputValue(),'817263');
    assert.ok(await page.locator('#airdropPaneRecv').isVisible());
    assert.ok(!requests.some(p => p.startsWith('/api/manage/') || p.endsWith('/admin.js')));
    await page.locator('#closeAirdropModal').click();
    assert.ok(await page.getByRole('link',{name:'打开上传台：批量、大文件与 URL 转存'}).isVisible());
    const input = page.getByRole('searchbox',{name:'搜索全盘文件'});
    await input.fill(' single-route-needle '); await input.press('Enter');
    await page.waitForFunction(({name}) => window.kvApp?.fileListReady && window.kvApp.currentEntries.some(row=>row.metadata?.fileName === name),{name});
    assert.equal(new URL(page.url()).searchParams.get('q'),'single-route-needle');
    assert.equal(new URL(page.url()).searchParams.get('scope'),'all');
    await page.goBack();
    await page.locator('#airdropModal[open]').waitFor();
    assert.equal(await page.locator('#airdropCodeInput').inputValue(),'817263');
    await page.locator('#closeAirdropModal').click();
    await page.goForward();
    await page.waitForFunction(()=>window.kvApp?.search==='single-route-needle' && window.kvApp.activeSection==='files');

    // Exercise the router's actual same-origin link delegation for a bookmarked locator and retry.
    // The temporary anchors stand for previously generated links; the target UI/API are not mocked.
    async function followBookmark(href) {
      await page.evaluate(href => {
        const a=document.createElement('a'); a.href=href;
        document.querySelector('#kv-workspace').append(a); a.click(); a.remove();
      },href);
    }
    await followBookmark('/admin/files?folder='+encodeURIComponent(folder));
    await page.waitForFunction(folder=>window.kvApp?.folderPath===folder && !window.kvApp.fileUploadRouteState,folder);
    const locator = '/admin/files?locate='+encodeURIComponent(key)+'&folder='+encodeURIComponent(folder)+'&scope=all&type=image&q=wrong';
    await followBookmark(locator);
    await page.waitForFunction(({folder,key})=>window.kvApp?.folderPath===folder && !window.kvApp.fileUploadRouteState &&
      !window.kvApp.search && !window.kvApp.libraryCategory && window.kvApp.currentEntries.some(row=>row.name===key),{folder,key});
    await followBookmark('/upload?retry=shell-route-1234567');
    await page.getByText('此浏览器找不到这条传输记录。',{exact:true}).waitFor();
    await page.goBack(); await page.waitForFunction(()=>window.kvApp?.activeSection==='files' && !window.kvApp.fileUploadRouteState);
    assert.equal(new URL(page.url()).searchParams.get('locate'),key);
    await page.goForward(); await page.getByText('此浏览器找不到这条传输记录。',{exact:true}).waitFor();
    assert.deepEqual(documents,['/']);
    assert.deepEqual(errors,[]);
    assert.deepEqual(uploads,[], 'a retry bookmark never resubmits a file');
    return {documents:1,privateHomeReads:0,airdropReopened:true,searchScope:'all',verifiedFolder:folder,
      locatorPrecedence:true,retryDoesNotResend:true};
  } finally {await page.close();}
}
/**
 * Delay only the return of a genuine R2 upload receipt. If the admin cookie expires meanwhile,
 * the Files tab becomes a *login document*; it must not take the active owner with it.
 * @param {object} env Local Pages fixture. @returns {Promise<object>}
 */
export async function verifyWorkspaceLoginGuard(env) {
  const context=await env.browser.newContext({baseURL:env.origin,viewport:{width:360,height:800},colorScheme:'dark'});
  const page=await context.newPage(), held=Promise.withResolvers(), release=Promise.withResolvers();
  await context.addInitScript(()=>localStorage.setItem('theme','dark'));
  const documents=[];
  try {
    await env.login(page,'/');
    await page.locator('#quickUploadBtn:enabled').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    page.on('request',r => {if(r.resourceType()==='document' && r.frame()===page.mainFrame()) documents.push(pathname(r));});
    await page.route('**/upload',async route=>{
      if(route.request().method()!=='POST') return route.continue();
      const response=await route.fetch();
      held.resolve(response.status());
      await release.promise;
      await route.fulfill({response});
    });
    await page.locator('#quickUploadInput').setInputFiles({name:'held-receipt.txt',mimeType:'text/plain',buffer:Buffer.from('a real reply')});
    assert.equal(await held.promise,200);
    await context.clearCookies();
    await page.locator('[data-workspace-dock] a[href="/admin/files"]').click();
    const guard=page.getByRole('dialog',{name:'本页还有传输任务'});
    const login=guard.getByRole('link',{name:'在新标签页打开'});
    await login.waitFor();
    assert.equal(new URL(await login.getAttribute('href')).searchParams.get('redirect'),'/admin/files');
    assert.equal(await login.getAttribute('target'),'_blank');
    assert.equal(new URL(page.url()).pathname,'/');
    await guard.getByRole('button',{name:'留在本页'}).click();
    release.resolve();
    await page.locator('#quickUploadStatusTitle').getByText('已上传：held-receipt.txt',{exact:true}).waitFor();
    assert.deepEqual(documents,[],'an admin link with an expired session never leaves its active upload owner');
    return {protectedLogin:'new-tab',documents:0,receiptPreserved:true};
  } finally {release.resolve();await context.close();}
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repo=resolve(process.argv[2] || '.');
  console.log(JSON.stringify(await withNavigationFixture(repo, fixture=>fixture.withPages(async env => ({routes:await verifyWorkspaceRoutes(env),guard:await verifyWorkspaceLoginGuard(env)}))),null,2));
}
