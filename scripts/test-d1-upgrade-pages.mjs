// Local Pages/workerd rehearsal. Uses disposable bindings, no Cloudflare account.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginD1Maintenance, recordD1Authority } from '../functions/utils/d1-authority.js';
import { prepareFileRecord } from '../functions/utils/metadata-d1.js';
import { ensureSchema, MIGRATIONS } from '../functions/utils/schema.js';

const root = fileURLToPath(new URL('..', import.meta.url));
// CI installs the locked toolchain in an isolated directory outside the repo.
const cli = process.env.KVAULT_WRANGLER_CLI || join(root, 'node_modules/wrangler/bin/wrangler.js');
const localDir = await mkdtemp(join(tmpdir(), 'kvault-d1-pages-'));
const buildDir = join(localDir, 'compiled');
const bundle = join(buildDir, 'index.js');
const origin = 'https://kvault-rehearsal.example.invalid';
process.env.XDG_CONFIG_HOME = join(localDir, 'config');
process.env.WRANGLER_SEND_METRICS = 'false';
// Resolve the workerd harness bundled by the project's pinned Wrangler version.
const { Miniflare } = createRequire(cli)('miniflare');
const password = 'fixture-only-never-use-in-production';
const auth = 'Basic ' + Buffer.from('fixture-admin:' + password).toString('base64');
const kvId = '000000000000000000000000000000f1';
const originalId = '52914303-ab7c-4eeb-843b-56844c780331';
const wrongId = '56c8bcdb-52b4-45be-b7f7-eaa85486496b';
const body = 'K-Vault local upgrade rehearsal\n';
const digest = value => createHash('sha256').update(value).digest('hex');
// An old session from the same disposable site. Do not migrate, refresh, or
// remove this historical KV value; a legitimate sign-in must issue a D1 row.
const legacyToken = 'c'.repeat(64);
const sessionDigest = token => createHmac('sha256', password)
  .update(JSON.stringify(['k-vault-session', 'fixture-admin', token])).digest('hex');
const legacyDigest = sessionDigest(legacyToken);
const legacyKey = 'session:v2:' + legacyDigest;
const legacyCookie = 'k_vault_session=' + legacyToken;
const legacyValue = JSON.stringify({ user: 'fixture-admin', method: 'password',
  createdAt: Date.now(), expiresAt: Date.now() + 3600_000 });
const oldFile = {
  fileName: 'upgrade-fixture.txt', fileSize: Buffer.byteLength(body), fileType: 'text/plain',
  TimeStamp: 1700000000000, storageType: 'r2', r2Key: 'upgrade-fixture.txt',
  folderPath: 'rehearsal', shareSlug: 'upgrade-fixture-old-link',
};

async function withPages(databaseId, callback, persistRoot = localDir, bindKV = true, legacyKvImport = false) {
  const worker = new Miniflare({
    modules: true,
    modulesRoot: buildDir,
    rootPath: localDir,
    scriptPath: bundle,
    compatibilityDate: '2026-05-03',
    compatibilityFlags: ['enable_request_signal'],
    bindings: {
      BASIC_USER: 'fixture-admin', BASIC_PASS: password,
      ...(legacyKvImport ? { KVAULT_LEGACY_KV_IMPORT: '1' } : {}),
      API_CORS_ORIGINS: 'https://cors-fixture.invalid', MCP_ENABLED: 'true',
      WEBDAV_SERVER_ENABLED: 'true', WEBDAV_SERVER_USERNAME: 'fixture-admin',
      WEBDAV_SERVER_PASSWORD: password, WEBDAV_SERVER_BACKEND: 'r2',
    },
    kvNamespaces: bindKV ? { img_url: kvId } : {},
    kvPersist: join(persistRoot, 'kv'),
    r2Buckets: { R2_BUCKET: 'kvault-upgrade-rehearsal' },
    r2Persist: join(persistRoot, 'r2'),
    d1Databases: databaseId ? { DB: databaseId } : {},
    d1Persist: join(persistRoot, 'd1'),
    serviceBindings: { ASSETS: () => new Response('Not Found', { status: 404 }) },
  });
  try {
    const call = (endpoint, options = {}) => worker.dispatchFetch(origin + endpoint, { redirect: 'manual', ...options });
    return await callback(call, worker);
  } finally {
    await worker.dispose();
  }
}

async function admin(call, path, payload, status = 200) {
  const headers = { Authorization: auth };
  if (payload) headers['Content-Type'] = 'application/json';
  const response = await call(path, { method: payload ? 'POST' : 'GET', headers,
    ...(payload && { body: JSON.stringify(payload) }) });
  const raw = await response.text();
  assert.equal(response.status, status, raw.slice(0, 250));
  return JSON.parse(raw);
}

const upgrade = '/api/admin/d1-upgrade';
const filePath = '/file/upgrade-fixture.txt';
const shareInfo = '/api/share-info?s=upgrade-fixture-old-link';
const orphanKey = 'r2:possibly-deleted.txt';
const emptyBundle = 'unverified-bundle';
const bundleKey = 'bundle:' + emptyBundle;
const trash = '/api/manage/trash';

async function verifySession(call, cookie, authenticated, status = 200) {
  const response = await call('/api/auth/check', { headers: {
    Cookie: cookie, 'X-KVault-Session-Only': '1',
  } });
  const state = await response.json();
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(state.authRequired, true);
  assert.equal(state.authenticated, authenticated);
  if (status === 503) assert.equal(state.code, 'SESSION_UNAVAILABLE');
}
const sessionRow = (env, digest) => env.DB.prepare(
  'SELECT id,username,auth_method FROM auth_sessions WHERE token_digest = ?'
).bind(digest).first();

async function reloginLegacySession(call, env) {
  assert.equal(await env.img_url.get(legacyKey), legacyValue);
  assert.equal(await sessionRow(env, legacyDigest), null, 'migration must not import a historical KV session');
  await verifySession(call, legacyCookie, false);
  // The browser still has the old cookie when the ordinary administrator
  // explicitly enters the correct credentials. No automatic login or Basic
  // fallback: normal POST login supplies a new primary D1-backed cookie.
  const response = await call('/api/auth/login', { method: 'POST', headers: {
    Origin: origin, Cookie: legacyCookie, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ username: 'fixture-admin', password, remember: true }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  assert.match(cookie, /^k_vault_session=[a-f0-9]{64}$/);
  assert.notEqual(cookie, legacyCookie);
  const digest = sessionDigest(cookie.split('=')[1]);
  const row = await sessionRow(env, digest);
  assert.ok(row?.id);
  assert.equal(row.username, 'fixture-admin');
  assert.equal(row.auth_method, 'password');
  assert.equal(await sessionRow(env, legacyDigest), null);
  assert.equal(await env.img_url.get(legacyKey), legacyValue);
  await verifySession(call, cookie, true);
  return { cookie, digest, id: row.id };
}

async function verifyRecoveredSession(call, env, session) {
  await verifySession(call, session.cookie, true);
  assert.equal((await sessionRow(env, session.digest))?.id, session.id);
  assert.equal(await env.img_url.get(legacyKey), legacyValue);
}

// Invoke the built Pages entry, not the handler directly. Real workerd
// bindings are either mounted or absent; credentials must not bypass the gate.
async function verifyMissingBindings(call, missing) {
  for (const path of ['/', '/login.html', '/admin/files', '/upload.html', '/share.html', '/collect', '/vault.html']) {
    const res = await call(path);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.match(await res.text(), /站点尚未配置完成/);
    const head = await call(path, {method:'HEAD'});
    assert.equal(head.status,503);
    assert.equal(await head.text(),'');
  }
  for (const [path,method] of [['/api/auth/check','GET'],['/api/auth/login','POST'],[upgrade,'POST'],[upgrade,'GET'],
    ['/api/admin/db-status','GET'],[filePath,'GET'],[shareInfo,'GET'],['/api/collect','POST'],['/upload','POST'],
    ['/api/v1/files','OPTIONS'],['/mcp','POST'],['/dav/fixture','PROPFIND']]) {
    const res = await call(path,{method,headers:{Authorization:auth,'Content-Type':'application/json'}});
    assert.equal(res.status,503,path);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.headers.get('set-cookie'),null);
    const body = await res.json();
    assert.equal(body.code,'REQUIRED_BINDINGS_MISSING');
    assert.deepEqual(body.missingBindings,missing);
  }
  const head = await call(filePath,{method:'HEAD'});
  assert.equal(head.status,503);
  assert.equal(await head.text(),'');
}

async function verifyMissingBindingsInBrowser(worker) {
  // The sensitive-browser CI chain supplies the locked Chromium and module.
  // Running only the Workerd rehearsal locally does not require a browser.
  if (!process.env.KVAULT_FIRST_PAINT_BROWSER) return;
  const {chromium} = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const url = (await worker.ready).origin;
  try {
    for (const width of [320,1440]) {
      const page=await browser.newPage({viewport:{width,height:780}});
      try {
        const api=[],errors=[];
        page.on('request',req=>{if(new URL(req.url()).pathname.startsWith('/api/'))api.push(req.url());});
        page.on('pageerror',error=>errors.push(error.message));
        await page.route('**/*',route=>new URL(route.request().url()).origin===url?route.continue():route.abort());
        const res=await page.goto(url+'/admin/files');
        assert.equal(res.status(),503);
        await page.getByRole('heading',{name:'站点尚未配置完成',exact:true}).waitFor();
        assert.ok(await page.getByText('Site setup incomplete',{exact:true}).isVisible());
        assert.match(await page.locator('main').innerText(),/DB、?[^\n]*img_url|DB, img_url/);
        assert.equal(await page.locator('script,form').count(),0);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(api,[]);
        assert.deepEqual(errors,[]);
      }finally{await page.close();}
    }
    console.log('PASS: Chromium missing-bindings notice on desktop and narrow screen, no application startup');
  }finally{await browser.close();}
}

async function verifyPreTakeoverMethods(call) {
  const headers={Origin:'https://cors-fixture.invalid','Access-Control-Request-Method':'POST'};
  for (const path of ['/dav/','/mcp','/api/v1/files','/api/collect']) {
    const response=await call(path,{method:'OPTIONS',headers});
    assert.equal(response.status,503,path);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'),null);
    assert.equal((await response.json()).code,'D1_UNAVAILABLE');
  }
  const head=await call(filePath,{method:'HEAD'});
  assert.equal(head.status,503);
  assert.equal(head.headers.get('cache-control'),'no-store');
  assert.equal(head.headers.get('retry-after'),'30');
  assert.equal(await head.text(),'');
  // Valid-shaped collect credentials reach its own strict authority check;
  // invalid credentials remain private 404 and do not query files/tokens.
  for(const method of ['GET','POST']){
    assert.equal((await call('/api/collect',{method})).status,404);
    const blocked=await call('/api/collect',{method,headers:{Authorization:'Collect '+'a'.repeat(64)}});
    assert.equal(blocked.status,503);
    assert.match(blocked.headers.get('cache-control'),/no-store/);
  }
}

async function verifyReadyMethods(call) {
  for(const path of ['/mcp','/api/v1/files']){
    const response=await call(path,{method:'OPTIONS',headers:{Origin:'https://cors-fixture.invalid','Access-Control-Request-Method':'POST'}});
    assert.equal(response.status,204,path);
    assert.equal(response.headers.get('access-control-allow-origin'),'https://cors-fixture.invalid');
    assert.match(response.headers.get('access-control-allow-headers'),/Authorization/i);
  }
  const denied=await call('/dav/',{method:'OPTIONS'});
  assert.equal(denied.status,401);
  assert.match(denied.headers.get('www-authenticate'),/Basic/);
  const dav=await call('/dav/',{method:'OPTIONS',headers:{Authorization:auth}});
  assert.equal(dav.status,200);
  assert.equal(dav.headers.get('dav'),'1, 2');
  assert.match(dav.headers.get('allow'),/PROPFIND/);
  assert.equal((await call('/api/collect',{method:'OPTIONS'})).status,405);
}

async function verifyDownload(call, path) {
  const response = await call(path);
  assert.equal(response.status, 200);
  assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(body));
}

async function verifyFile(call) {
  await verifyDownload(call, filePath);
  const share = await call('/s/upgrade-fixture-old-link');
  assert.equal(share.status, 302);
  assert.equal(new URL(share.headers.get('location')).searchParams.get('s'), 'upgrade-fixture-old-link');
  const info = await call(shareInfo);
  const raw = await info.text();
  assert.equal(info.status, 200, raw.slice(0, 250));
  const payload = JSON.parse(raw);
  assert.equal(payload.fileName, oldFile.fileName);
  assert.equal(payload.fileUrl, '/file/' + encodeURIComponent('r2:' + oldFile.r2Key));
}

// A different, genuinely historical pure-KV site. Seed only the original
// namespace and local object, not a D1 file row. A temporary operator-approved
// source flag permits the first import; remove it after confirmed takeover.
async function rehearsePureKvTakeover() {
  const persistRoot = join(localDir, 'historical-pure-kv');
  const fileKey = 'r2:' + oldFile.r2Key;
  const markerKey = 'folder:' + oldFile.folderPath;
  const shareKey = 'share_slug:' + oldFile.shareSlug;
  const folder = { folderMarker: true, folderPath: oldFile.folderPath };
  async function verifyHistory(env) {
    const file = await env.img_url.getWithMetadata(fileKey);
    const marker = await env.img_url.getWithMetadata(markerKey);
    assert.equal(file.value, '');
    assert.deepEqual(file.metadata, oldFile);
    assert.equal(marker.value, '');
    assert.deepEqual(marker.metadata, folder);
    assert.equal(await env.img_url.get(shareKey), fileKey);
    const object = await env.R2_BUCKET.get(oldFile.r2Key);
    assert.ok(object);
    assert.equal(digest(Buffer.from(await object.arrayBuffer())), digest(body));
  }
  await withPages(null, async (call, worker) => {
    const env = await worker.getBindings();
    assert.equal(env.DB, undefined, 'historical site has never had a D1 binding');
    await env.R2_BUCKET.put(oldFile.r2Key, body);
    await env.img_url.put(fileKey, '', { metadata: oldFile });
    await env.img_url.put(markerKey, '', { metadata: folder });
    await env.img_url.put(shareKey, fileKey);
    assert.equal(await env.img_url.get('config:d1-authority'), null);
    await verifyHistory(env);
    assert.equal((await call(filePath)).status, 503);
  }, persistRoot);

  async function verifyTakenOver(call, env) {
    const status = await admin(call, upgrade);
    assert.equal(status.phase, 'ready');
    assert.equal(status.cleanup.phase, 'idle');
    const rows = await env.DB.prepare(
      'SELECT id,kv_key,folder_path,is_folder FROM files ORDER BY id'
    ).all();
    assert.equal(rows.success, true);
    assert.deepEqual(rows.results, [
      { id: markerKey, kv_key: markerKey, folder_path: oldFile.folderPath, is_folder: 1 },
      { id: oldFile.r2Key, kv_key: fileKey, folder_path: oldFile.folderPath, is_folder: 0 },
    ]);
    const folders = await admin(call, '/api/manage/folders');
    assert.equal(folders.success, true);
    assert.deepEqual(folders.folders.map(node => node.path), [oldFile.folderPath]);
    const listing = await admin(call, '/api/manage/list?' + new URLSearchParams({
      view: 'browser', scope: 'folder', folder: oldFile.folderPath,
    }));
    assert.deepEqual(listing.keys.map(item => [item.name, item.metadata.fileName, item.metadata.folderPath]),
      [[fileKey, oldFile.fileName, oldFile.folderPath]]);
    await verifyFile(call);
    await verifyHistory(env);
  }
  await withPages(originalId, async (call, worker) => {
    const env = await worker.getBindings();
    assert.equal(env.KVAULT_LEGACY_KV_IMPORT, '1');
    assert.equal(await env.DB.prepare("SELECT name FROM sqlite_master WHERE name='files'").first(), null,
      'the target database starts empty');
    assert.equal((await admin(call, upgrade)).phase, 'idle');
    assert.equal((await call(filePath)).status, 503);
    let state = await admin(call, upgrade, { action: 'start' });
    assert.equal(state.phase, 'checking');
    for (let step = 0; step < 25 && state.phase === 'checking'; step += 1) {
      state = await admin(call, upgrade, { action: 'continue' });
    }
    assert.equal(state.phase, 'ready', JSON.stringify(state));
    await verifyTakenOver(call, env);
  }, persistRoot, true, true);

  await withPages(originalId, async (call, worker) => {
    const env = await worker.getBindings();
    assert.equal(env.KVAULT_LEGACY_KV_IMPORT, undefined);
    await verifyTakenOver(call, env);
  }, persistRoot);
  console.log('PASS: pure-KV history imports into empty D1, preserves old bytes/folder/link and remains ready without the temporary source flag');
}

// Reopen a persisted 0040 schema, not the current schema with a marker removed.
// No legacy KV file metadata: only an operational authoritative D1 can serve this URL.
async function rehearseContentLookupUpgrade() {
  const persistRoot = join(localDir, 'historical-0040');
  const from = '0040_show_source_lifecycle';
  const to = '0041_file_content_lookup';
  const cutoff = MIGRATIONS.findIndex(migration => migration.id === from);
  assert.notEqual(cutoff, -1);
  const contentSha = digest(body);
  const fixture = { ...oldFile, contentSha };
  const readIdentity = db => db.prepare(
    'SELECT id, kv_key, storage_key, file_name, file_size, folder_path, share_slug, content_sha FROM files WHERE id = ?'
  ).bind(fixture.r2Key).first();
  const indexes = async db => new Map((await db.prepare('PRAGMA index_list(files)').all()).results
    .map(row => [row.name, row]));
  const hasMarker = (db, version) => db.prepare('SELECT version FROM schema_migrations WHERE version = ?')
    .bind(version).first('version');
  const before = await withPages(originalId, async (_call, worker) => {
    const env = await worker.getBindings();
    const db = env.DB;
    await db.prepare('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER)').run();
    for (const { id, statements } of MIGRATIONS.slice(0, cutoff + 1)) {
      await db.batch([...statements.map(sql => db.prepare(sql)),
        db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').bind(id, fixture.TimeStamp)]);
    }
    await db.prepare('INSERT INTO deployment_d1_upgrade(singleton, database_id, ready_at) VALUES (1, ?, ?)')
      .bind(originalId, fixture.TimeStamp).run();
    await beginD1Maintenance(env, originalId);
    await recordD1Authority(env, originalId);
    await env.R2_BUCKET.put(fixture.r2Key, body);
    await prepareFileRecord(env, fixture.r2Key, 'r2:' + fixture.r2Key, fixture).run();
    const row = await readIdentity(db);
    assert.equal(row?.content_sha, contentSha);
    return row;
  }, persistRoot);
  await withPages(originalId, async (call, worker) => {
    const env = await worker.getBindings();
    const db = env.DB;
    assert.equal(await env.img_url.get('r2:' + fixture.r2Key), null);
    assert.equal(await env.img_url.get('share_slug:' + fixture.shareSlug), null);
    const prior = await indexes(db);
    assert.equal(await hasMarker(db, from), from);
    assert.equal(await hasMarker(db, to), null);
    assert.equal(prior.get('idx_files_active_content_sha')?.unique, 1);
    assert.equal(prior.has('idx_files_content_lookup'), false);

    // This is the first HTTP request to the newly built Pages isolate.
    await verifyDownload(call, filePath);
    assert.equal(await hasMarker(db, to), to);
    const current = await indexes(db);
    assert.equal(current.get('idx_files_content_lookup')?.unique, 0);
    assert.equal(current.get('idx_files_content_lookup')?.partial, 1);
    assert.equal(current.has('idx_files_active_content_sha') || current.has('idx_files_content_sha'), false);
    assert.deepEqual(await readIdentity(db), before);

    const copy = 'upgrade-fixture-copy.txt';
    await env.R2_BUCKET.put(copy, body);
    await prepareFileRecord(env, copy, 'r2:' + copy, { ...fixture, fileName: copy, r2Key: copy, shareSlug: '' }).run();
    const matches = await db.prepare('SELECT id FROM files WHERE content_sha = ? ORDER BY id').bind(contentSha).all();
    assert.deepEqual(matches.results.map(row => row.id), [copy, fixture.r2Key].sort());
    await verifyDownload(call, '/file/' + copy);
    await verifyFile(call);
    console.log('PASS: first D1-backed download upgrades 0040 to 0041; old file, share and same-content copy survive');
  }, persistRoot);
}

try {
  execFileSync(process.execPath, [cli, 'pages', 'functions', 'build', 'functions', '--outdir', buildDir,
    '--compatibility-date', '2026-05-03', '--compatibility-flag', 'enable_request_signal'], { cwd: root, stdio: 'inherit' });
  await rehearsePureKvTakeover();
  await rehearseContentLookupUpgrade();
  await withPages(originalId, async (_call, worker) => {
    const env = await worker.getBindings();
    assert.equal((await ensureSchema(env)).ok, true);
    await env.R2_BUCKET.put(oldFile.r2Key, body);
    await env.img_url.put('r2:' + oldFile.r2Key, '', { metadata: oldFile });
    await env.img_url.put('share_slug:' + oldFile.shareSlug, 'r2:' + oldFile.r2Key);
    await env.img_url.put('config:legacy-fixture', 'preserve');
    await env.img_url.put(legacyKey, legacyValue, { expirationTtl: 3600 });
    await prepareFileRecord(env, oldFile.r2Key, 'r2:' + oldFile.r2Key, oldFile).run();
  });
  await withPages(null, async call => {
    await verifyMissingBindings(call,['DB']);
    console.log('PASS: KV-only deployment blocks even existing legacy file, login and setup before cutover');
  });
  await withPages(originalId, async (call, worker) => {
    const db = (await worker.getBindings()).DB;
    const before = await db.prepare('SELECT id,kv_key FROM files ORDER BY id').all();
    await verifyMissingBindings(call,['img_url']);
    const after = await db.prepare('SELECT id,kv_key FROM files ORDER BY id').all();
    // D1 reports execution timing in meta; compare successful read results,
    // not nondeterministic query duration, to establish the index is unchanged.
    assert.equal(before.success,true);
    assert.equal(after.success,true);
    assert.deepEqual(after.results,before.results);
    console.log('PASS: D1-only deployment cannot read or change an existing database');
  },localDir,false);
  await withPages(null, async (call, worker) => {
    await verifyMissingBindings(call,['DB','img_url']);
    await verifyMissingBindingsInBrowser(worker);
    console.log('PASS: deployment with neither binding exposes only the setup notice');
  },localDir,false);
  let session;
  await withPages(originalId, async (call, worker) => {
    const env = await worker.getBindings();
    await env.img_url.put(orphanKey, '', { metadata: { ...oldFile, fileName: 'possibly-deleted.txt',
      r2Key: 'possibly-deleted.txt', shareSlug: '' } });
    await env.DB.prepare("INSERT INTO bundles(slug,type,created_at) VALUES (?,'files',?)")
      .bind(emptyBundle, oldFile.TimeStamp).run();
    await env.img_url.put(bundleKey, '', { metadata: {
      createdAt: oldFile.TimeStamp, type: 'files', fileIds: [oldFile.r2Key, 'missing-file.txt'],
    } });
    assert.equal((await admin(call, upgrade)).phase, 'idle');
    assert.equal((await call(filePath)).status,503);
    assert.equal((await call(shareInfo)).status,503);
    assert.equal((await call('/api/status',{headers:{Authorization:auth}})).status,503);
    await verifyPreTakeoverMethods(call);
    assert.equal((await admin(call, upgrade, { action: 'start' })).phase, 'checking');
    assert.equal((await call(filePath)).status, 503);
    assert.equal((await admin(call, upgrade, { action: 'pause' })).phase, 'idle');
    assert.equal((await call(filePath)).status,503);
    assert.equal((await call(shareInfo)).status,503);
    assert.ok((await env.img_url.getWithMetadata('r2:' + oldFile.r2Key)).metadata);
    assert.ok(await env.R2_BUCKET.head(oldFile.r2Key));
    async function finishMigration() {
      await admin(call, upgrade, { action: 'start' });
      for (let step = 0; step < 25; step += 1) {
        const state = await admin(call, upgrade, { action: 'continue' });
        if (state.phase !== 'checking') return state;
      }
      assert.fail('Upgrade did not reach a terminal phase');
    }
    const review = await finishMigration();
    assert.equal(review.phase, 'review', JSON.stringify(review));
    assert.equal(review.conflicts.file_origin, 1);
    const orphanLocator = review.locators?.find(item => item.kind === 'file_origin');
    assert.ok(orphanLocator?.locator);
    assert.equal(JSON.stringify(review).includes(orphanKey), false);
    assert.equal(await env.DB.prepare('SELECT id FROM files WHERE id = ?')
      .bind('possibly-deleted.txt').first(), null);
    assert.equal(review.conflicts.bundle_members_unverified, 1);
    assert.equal(await env.DB.prepare('SELECT 1 FROM bundle_files WHERE bundle_slug = ? LIMIT 1')
      .bind(emptyBundle).first(), null);
    assert.ok((await env.img_url.getWithMetadata(bundleKey)).metadata);
    console.log('PASS: unknown legacy file and empty bundle require review without importing records');
    // This fixture is known to be stale; remove only the test copy to resolve review.
    await env.img_url.delete(orphanKey);
    await env.img_url.delete(bundleKey);
    await env.DB.prepare('DELETE FROM bundles WHERE slug = ?').bind(emptyBundle).run();
    const state = await finishMigration();
    assert.equal(state?.phase, 'ready', JSON.stringify(state));
    assert.equal(state.cleanup.phase, 'idle');
    await verifyReadyMethods(call);
    console.log('PASS: pre-takeover OPTIONS and bodyless HEAD blocked; ready CORS and authenticated DAV preserved');
    await verifyFile(call);
    const removed = await admin(call, trash, { kind: 'folder', id: 'rehearsal', action: 'trash' });
    assert.equal(removed.success, true);
    assert.ok(Number.isSafeInteger(removed.entry?.trashedAt), JSON.stringify(removed));
    assert.equal((await call(filePath)).status, 404);
    const restored = await admin(call, trash, { kind: 'folder', id: removed.entry.id,
      trashedAt: removed.entry.trashedAt, action: 'restore' });
    assert.equal(restored.restoredPath, 'rehearsal');
    await verifyFile(call);
    session = await reloginLegacySession(call, env);
    console.log('PASS: dual-binding cutover, pause/restart, old link and directory restore');
  });
  await withPages(wrongId, async (call,worker) => {
    const {DB}=await worker.getBindings();
    // The local D1 runtime may lazily create its own _cf_METADATA table;
    // compare application schema, not the binding implementation's metadata.
    const tables=()=>DB.prepare("SELECT name FROM sqlite_master WHERE name <> '_cf_METADATA' ORDER BY name").all();
    const before=(await tables()).results;
    assert.equal((await admin(call, upgrade)).phase, 'binding_mismatch');
    assert.equal((await admin(call, upgrade,{action:'start'})).phase, 'binding_mismatch');
    assert.equal((await call(filePath)).status, 503);
    assert.equal((await call(shareInfo)).status, 503);
    // The same genuinely signed-in user's cookie cannot confirm a session
    // while that deployment points at a wrong database. Do not clear it.
    await verifySession(call, session.cookie, false, 503);
    assert.deepEqual((await tables()).results,before);
    console.log('PASS: wrong D1 blocks file and share, authorized upgrade cannot initialize wrong database');
  });
  await withPages(null, async call => {
    await verifyMissingBindings(call,['DB']);
    console.log('PASS: removed D1 binding remains blocked after cutover');
  });
  await withPages(originalId, async (call, worker) => {
    assert.equal((await admin(call, upgrade)).phase, 'ready');
    await verifyFile(call);
    await verifyRecoveredSession(call, await worker.getBindings(), session);
    console.log('PASS: restoring the original D1 binding recovers the old file and share');
  });
  const authorityKey = 'config:d1-authority';
  const savedAuthority = await withPages(originalId, async (_call, worker) => {
    const env = await worker.getBindings();
    const authority = await env.img_url.get(authorityKey);
    assert.ok(authority);
    assert.ok(await env.img_url.get('config:d1-migration'));
    // This namespace is disposable. Simulate an edge that sees maintenance
    // but not the authoritative marker; use the already initialized wrong DB.
    await env.img_url.delete(authorityKey);
    return authority;
  });
  await withPages(wrongId, async call => {
    const blocked = await call(filePath);
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).code, 'D1_UNAVAILABLE');
    assert.equal((await call(shareInfo)).status, 503);
    console.log('PASS: initialized wrong D1 cannot bypass the visible maintenance marker');
  });
  await withPages(originalId, async (call, worker) => {
    const env = await worker.getBindings();
    const maintenance = await env.img_url.get('config:d1-migration');
    await env.img_url.delete('config:d1-migration');
    const identity = () => env.DB.prepare('SELECT * FROM deployment_d1_upgrade').first();
    const before = await identity();
    for (const action of [undefined,{action:'continue'},{action:'cleanup'}]) {
      assert.equal((await admin(call, upgrade,action)).phase,'binding_mismatch');
    }
    assert.equal((await call(filePath)).status,503);
    assert.deepEqual(await identity(),before);
    assert.equal(await env.img_url.get(authorityKey),null);
    await env.img_url.put('config:d1-migration',maintenance);
    await env.img_url.put(authorityKey, savedAuthority);
    assert.equal(await env.img_url.get('config:legacy-fixture'), 'preserve');
    assert.ok((await env.img_url.getWithMetadata('r2:' + oldFile.r2Key)).metadata);
    console.log('PASS: invisible authority AND maintenance cannot re-adopt a ready D1 via recovery');
  });
  await withPages(originalId, async (call, worker) => {
    assert.equal((await admin(call, upgrade)).phase,'ready');
    await verifyFile(call);
    const env = await worker.getBindings();
    await verifyRecoveredSession(call, env, session);
    const response = await call('/api/auth/logout', { method: 'POST', headers: {
      Cookie: session.cookie, Origin: origin,
    } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal(await sessionRow(env, session.digest), null);
    await verifySession(call, session.cookie, false);
    assert.equal(await env.img_url.get(legacyKey), legacyValue);
    console.log('PASS: legacy KV session requires explicit D1 sign-in; original session recovers after wrong-binding restart and logs out');
  });
} finally {
  await rm(localDir, { recursive: true, force: true });
}
