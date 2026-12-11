// Real, un-intercepted Pages browser + HTTP checks. Only the seed is synthetic.
// Run: KVAULT_WRANGLER_CLI=... node scripts/verify/navigation-categories.mjs [checkout]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { withNavigationFixture } from './navigation-pages-fixture.mjs';

// IDs deliberately sort the sparse images after a completely unrelated first page.
function dataset() {
  return [...Array.from({length:201},(_,i)=>['note-'+i+'.txt',i===1?'docs/nested':'docs','document']),
    ['gallery-first.HEIF','album/a','image'],['gallery-second.AVIF','album/b','image'],
    ['hidden.jpg','album/a','image',true],['','docs','document'],['clip.OGG','videos','video'],
    ...Array.from({length:204},(_,i)=>['sound-'+i+'.opus','music','audio']), ['根目录 + #.pdf','','document']]
    .map(([name,folder,type,trash],i)=>({id:'nav-'+String(i).padStart(4,'0'), name, folder, type, trash:!!trash}));
}

// Seed stopped, fixture-owned local bindings only. Deliberately give display names
// opaque storage keys and simulate pre-file_type metadata for one image.
async function seed(state, d1) {
  const dir=join(state,'v3',d1?'d1':'kv',d1?'miniflare-D1DatabaseObject':'miniflare-KVNamespaceObject');
  const files=(await readdir(dir)).filter(n=>n.endsWith('.sqlite') && n!=='metadata.sqlite');
  assert.equal(files.length,1,'isolated fixture has one binding of this type');
  const db=new DatabaseSync(join(dir,files[0]));
  try {
    if (d1) {
      const insert=db.prepare('INSERT INTO files(id,kv_key,file_name,folder_path,storage,file_size,uploaded_at,file_type,trashed_at) VALUES(?,?,?,?,?,?,?,?,?)');
      db.exec('BEGIN');
      for (const [i,r] of dataset().entries()) insert.run(r.id,'r2:'+r.id+'.bin',r.name,r.folder,'r2',1,100+i,r.name.endsWith('HEIF')?'document':r.type,r.trash?1000:null);
      db.exec('COMMIT');
    } else {
      const blobs=join(state,'v3','kv','img_url','blobs');
      await mkdir(blobs,{recursive:true});
      const insert=db.prepare('INSERT INTO _mf_entries(key,blob_id,expiration,metadata) VALUES(?,?,NULL,?)');
      db.exec('BEGIN');
      for (const [i,r] of dataset().entries()) {
        const blob=createHash('sha256').update(r.id).digest('hex')+'000001a0d2cd58c0';
        await writeFile(join(blobs,blob),'x');
        insert.run('r2:'+r.id+'.bin',blob,JSON.stringify({fileName:r.name,TimeStamp:100+i,fileSize:1,folderPath:r.folder,storage:'r2',...(r.trash?{trashedAt:1000}:{})}));
      }
      db.exec('COMMIT');
    }
  } finally {db.close();}
}

async function readLibrary(env, type) {
  const rows=[], seen=new Set();
  let after=null, bytes=0, requests=0, start=performance.now();
  do {
    const query=new URLSearchParams({view:'browser',...(type?{type,scope:'all'}:{}),...(after?{after}:{})});
    const response=await env.adminContext.request.get('/api/manage/list?'+query);
    assert.equal(response.status(),200);
    const body=await response.body(), result=JSON.parse(body);
    if (type) assert.ok(result.keys.length<=200);
    rows.push(...result.keys); bytes+=body.byteLength; requests++; after=result.after;
    assert.ok(!seen.has(after),'no repeated cursors'); seen.add(after);
  } while (after);
  assert.equal(new Set(rows.map(r=>r.name)).size,rows.length);
  return {rows,bytes,requests,elapsedMs:Math.round(performance.now()-start)};
}

// Exercise the same GET entry point a homepage form submits, using the real login
// UI and unmodified Pages Functions. No data is taken from browser upload history.
async function exerciseGlobalSearch(env, d1) {
  const page = await env.adminContext.newPage(), guest = await env.guestContext.newPage();
  const route = '/admin/files?' + new URLSearchParams({q:'gallery-', scope:'all'});
  const prefs = {adminViewMode:'list', adminFolderPath:'music', storage:'telegram', fileType:'audio', filter:'favorites'};
  try {
    const guestReads = [];
    guest.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/manage/')) guestReads.push(req.url()); });
    await guest.goto(env.origin + route);
    await guest.waitForURL(url => /^\/login(?:\.html)?$/.test(url.pathname));
    const returnTo = new URL(guest.url()).searchParams.get('redirect');
    assert.equal(returnTo, route);
    assert.deepEqual(guestReads, [], 'the search cannot query file data before login');
    const signedOutPrivateReads = guestReads.length;
    await env.login(guest, returnTo);
    await guest.getByRole('listitem', {name:'gallery-first.HEIF',exact:true}).waitFor();
    assert.equal(new URL(guest.url()).search, new URL(route, env.origin).search);

    await page.setViewportSize({width:d1 ? 1100 : 360,height:780});
    await page.addInitScript(values => {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    }, prefs);
    await page.goto(env.origin + route);
    const section = page.locator('[data-section="files"]'), search = section.getByRole('searchbox');
    const scopes = section.getByRole('combobox', {name:'搜索范围'}), item = name => section.getByRole('listitem', {name,exact:true});
    await item('gallery-first.HEIF').waitFor(); await item('gallery-second.AVIF').waitFor();
    assert.equal(await scopes.inputValue(), 'all');
    assert.equal(await page.evaluate(() => localStorage.getItem('adminFolderPath')), 'music');
    assert.deepEqual(await page.evaluate(() => ['filter','storage','fileType'].map(k => localStorage.getItem(k))), ['favorites','telegram','audio']);

    const reads = [];
    page.on('request', req => { if (new URL(req.url()).pathname === '/api/manage/list') reads.push(req.url()); });
    await search.fill('gallery-first');
    await page.waitForURL(u => u.searchParams.get('q') === 'gallery-first' && u.searchParams.get('scope') === 'all');
    assert.equal(await item('gallery-second.AVIF').count(), 0);
    await item('gallery-first.HEIF').getByRole('button', {name:'album/a',exact:true}).click();
    await page.waitForURL(u => u.searchParams.get('folder') === 'album/a' && !u.searchParams.has('q') && !u.searchParams.has('scope'));
    await item('gallery-first.HEIF，已选中').waitFor();
    await page.goBack();
    await item('gallery-first.HEIF').waitFor();
    assert.equal(await search.inputValue(), 'gallery-first');
    assert.equal(await scopes.inputValue(), 'all');
    await scopes.selectOption('folder');
    await page.waitForURL(u => u.searchParams.get('scope') === 'folder');
    assert.equal(await item('gallery-first.HEIF').count(), 0);
    assert.deepEqual(reads, [], 'editing search, revealing a folder, and Back reuse the authorized index');

    const postReadySearchListRequests = reads.length;
    await page.reload();
    await section.locator('.empty-state').getByText('没有符合条件的项目', {exact:true}).waitFor();
    assert.equal(await scopes.inputValue(), 'folder');
    await scopes.selectOption('all'); await item('gallery-first.HEIF').waitFor();
    // Native clear/Escape cancels only this query and never overwrites device filters.
    await search.press('Escape');
    await page.waitForURL(u => !u.searchParams.has('q') && !u.searchParams.has('scope'));
    await item('docs，文件夹').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('filter')), 'favorites');
    // A folder locator keeps its established precedence even when a query is present.
    await page.goto(env.origin + route + '&folder=videos');
    await item('clip.OGG').waitFor();
    assert.equal(await search.inputValue(), '');
    // Root hits also get a real location: reload must not re-apply the old storage
    // filter and hide the file; Back restores the literal UTF-8 query (+ and #).
    const name = '根目录 + #.pdf';
    await page.goto(env.origin + '/admin/files?' + new URLSearchParams({q:name,scope:'all'}));
    await item(name).getByRole('button', {name:'根目录',exact:true}).click();
    await page.waitForURL(u => u.searchParams.get('folder') === '' && !u.searchParams.has('q'));
    await item(name + '，已选中').waitFor();
    await page.reload(); await item(name).waitFor();
    await page.goBack(); await item(name).getByRole('button', {name:'根目录',exact:true}).waitFor();
    assert.equal(await search.inputValue(), name);
    return {viewport:d1 ? 1100 : 360, signedOutPrivateReads, postReadySearchListRequests};
  } finally { await guest.close(); await page.close(); }
}

async function exercise(env,d1) {
  const expected=dataset().filter(r=>!r.trash && r.name);
  const wanted=type=>expected.filter(r=>!type || r.type===type).map(r=>r.name).sort();
  const metrics={};
  for(const type of [null,'image','video','audio','document']) {
    const {rows,...stats}=await readLibrary(env,type);
    assert.deepEqual(rows.map(r=>r.metadata.fileName).sort(),wanted(type));
    metrics[type||'legacy']=stats;
  }
  assert.ok(metrics.image.bytes<metrics.legacy.bytes/8);
  if(d1) assert.ok(metrics.audio.requests>=2,'type-specific D1 pagination continued');
  const page=await env.adminContext.newPage(); const guest=await env.guestContext.newPage();
  try {
    const privateReads=[];
    guest.on('request',req=>{if(new URL(req.url()).pathname.startsWith('/api/manage/'))privateReads.push(req.url())});
    await guest.goto(env.origin+'/');
    await guest.locator('#privateGate').waitFor();
    assert.equal(await guest.getByRole('navigation',{name:'文件分类'}).isVisible(),false);
    await guest.locator('[data-workspace-dock] a[href="/admin/files"]').click();
    await guest.waitForURL(url=>url.pathname==='/login' || url.pathname==='/login.html');
    assert.deepEqual(privateReads,[]);
    assert.equal((await env.guestContext.request.get('/api/manage/list?view=browser&scope=all&type=image')).status(),401);
    await page.addInitScript(()=>{localStorage.setItem('adminViewMode','list');localStorage.setItem('fileType','audio');localStorage.setItem('adminFolderPath','music')});
    const homeReads=[];
    const onHomeRequest=req=>{if(new URL(req.url()).pathname.startsWith('/api/manage/'))homeReads.push(req.url());};
    page.on('request',onHomeRequest);
    await page.goto(env.origin+'/');
    const category=page.getByRole('navigation',{name:'文件分类'}).getByRole('link',{name:'图片',exact:true});
    const seenResponses=[];
    page.on('response',r=>{const u=new URL(r.url());if(u.pathname==='/api/manage/list' && u.searchParams.get('type')==='image')seenResponses.push(r.status())});
    const start=performance.now();
    await category.waitFor();
    page.off('request',onHomeRequest);
    assert.deepEqual(homeReads,[],'home category links do not prefetch private listings');
    await category.click(); const section=page.locator('[data-section="files"]');
    const row=section.getByRole('listitem',{name:'gallery-second.AVIF',exact:true}); await row.waitFor();
    metrics.uiReadyMs=Math.round(performance.now()-start);
    assert.deepEqual((await section.locator('[data-file-entry]').evaluateAll(els=>els.map(el=>el.getAttribute('aria-label')))).sort(),wanted('image'));
    assert.ok(seenResponses.length && seenResponses.every(s=>s===200));
    await row.getByRole('button',{name:'album/b',exact:true}).click();
    await page.waitForURL(u=>u.searchParams.get('folder')==='album/b'&&!u.searchParams.has('type'));
    await section.locator('.toolbar-crumbs').getByText('b',{exact:true}).waitFor();
    await section.getByRole('listitem',{name:'gallery-second.AVIF，已选中',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem('fileType')),'audio','direct link did not overwrite a preference');
    await page.goBack();
    await section.getByRole('listitem',{name:'gallery-first.HEIF',exact:true}).waitFor();
    await page.goForward(); await section.locator('.toolbar-crumbs').getByText('b',{exact:true}).waitFor();
    await page.reload(); await row.waitFor();
    // A real explicit locate beats the category and the stored folder/type.
    const text=expected.find(r=>r.name==='note-200.txt'); // Same rendered page as the child folder.
    await page.goto(env.origin+'/admin/files?type=image&scope=all&locate='+encodeURIComponent('r2:'+text.id+'.bin'));
    await section.getByRole('listitem',{name:text.name,exact:true}).waitFor();
    await section.locator('.toolbar-crumbs').getByText('docs',{exact:true}).waitFor();
    await section.getByRole('listitem',{name:'nested，文件夹',exact:true}).click();
    await section.locator('.toolbar-crumbs').getByText('nested',{exact:true}).waitFor();
    await page.goBack();
    const focused=section.getByRole('listitem',{name:text.name,exact:true});
    await focused.waitFor();
    await page.waitForFunction(key => document.activeElement?.getAttribute('data-entry-key')===key,'file:r2:'+text.id+'.bin');
    // Explicit q survives independently of locating a file or restoring a device preference.
    await page.goto(env.origin+'/admin/files?type=image&scope=all&q=gallery-first');
    await section.getByRole('listitem',{name:'gallery-first.HEIF',exact:true}).getByRole('button',{name:'album/a',exact:true}).click();
    await page.goBack();
    assert.equal(await section.getByRole('searchbox').inputValue(),'gallery-first');
    await section.locator('.toolbar-crumbs').getByText('图片 · 全部目录',{exact:true}).waitFor();
    assert.equal(await section.getByRole('combobox',{name:'搜索范围'}).count(),0,'no conflicting current-folder selector in an all-library category');
    await section.getByRole('listitem',{name:'gallery-first.HEIF',exact:true}).waitFor();
    assert.equal(await section.getByRole('listitem',{name:'gallery-second.AVIF',exact:true}).count(),0);
    // Clearing a category from a different file tool must also replace the remembered
    // URL, even if Back leaves its new root view before an in-app section switch.
    const dock=page.getByRole('navigation',{name:'主导航'});
    const fileTools=page.getByRole('navigation',{name:'文件工具'});
    await fileTools.getByRole('link',{name:'回收站',exact:true}).click();
    await fileTools.getByRole('link',{name:'全部文件',exact:true}).click();
    await page.waitForURL(u=>u.pathname==='/admin/files' && !u.search);
    await section.getByRole('listitem',{name:'docs，文件夹',exact:true}).waitFor();
    await page.goBack();
    await page.waitForURL(u=>u.pathname==='/admin/trash');
    await dock.getByRole('link',{name:'文件',exact:true}).click();
    await section.getByRole('listitem',{name:'docs，文件夹',exact:true}).waitFor();
    assert.equal(new URL(page.url()).search,'','File tab URL and root results agree after Back');
    if(d1){
      const tools=page.getByRole('navigation',{name:'文件工具'});
      for (const [name,path,fragment] of [['分享与合集','/admin/shares','/api/manage/shares'],['收文件','/admin/shares','/api/manage/collect'],['回收站','/admin/trash','/api/manage/trash']]) {
        const ready=page.waitForResponse(r=>new URL(r.url()).pathname.startsWith(fragment) && r.status()===200);
        await tools.getByRole('link',{name,exact:true}).click(); await ready;
        assert.equal(new URL(page.url()).pathname,path);
        assert.equal(await page.locator('[data-workspace-dock] [aria-current="page"]').innerText(),'文件');
      }
    }
    metrics.globalSearch = await exerciseGlobalSearch(env, d1);
    return metrics;
  } finally {await guest.close();await page.close();}
}

/** Compare same-fixture full/category API payloads, D1 and KV; exercise browser links.
 * @param {string} root checkout to test @returns {Promise<Record<string, unknown>>} */
export async function verifyCategories(root) {
  return withNavigationFixture(root,async fixture=>{
    const results={};
    for (const d1 of [true,false]) {
      const state=join(fixture.dir,d1?'d1-fixture':'kv-fixture');
      await fixture.withPages(async env=>{if(d1) await env.activateD1();},{state,d1});
      await seed(state,d1);
      results[d1?'d1':'kv']=await fixture.withPages(env=>exercise(env,d1),{state,d1});
    }
    return results;
  });
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await verifyCategories(resolve(process.argv[2]||'.')),null,2));
}
