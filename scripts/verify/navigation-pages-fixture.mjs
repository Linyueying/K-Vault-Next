// @ts-check
// Isolated, loopback-only test runner. No deployed URL or cloud credentials accepted.
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { withLocalPages } from './local-pages-runtime.mjs';

const user = 'navigation-fixture';
const password = 'local-navigation-test-only';

/**
 * Own a disposable browser, runtime and local D1/KV/R2 directories. Each withPages()
 * starts a fresh copy of the specified worktree, reusing only the chosen local state;
 * compiled Functions, matching assets and isolated credentials travel together.
 * @template T
 * @param {string} worktree Local repository to exercise (never a network origin).
 * @param {(fixture: {dir:string,state:string,withPages:Function}) => Promise<T>} callback
 * @param {{tempParent?:string}} [options]
 * @returns {Promise<T>}
 */
export async function withNavigationFixture(worktree, callback, {tempParent = tmpdir()} = {}) {
  assert.notEqual(process.platform, 'win32', 'run the local Pages harness on POSIX');
  const cli = resolve(process.env.KVAULT_WRANGLER_CLI || join(worktree, 'node_modules/wrangler/bin/wrangler.js'));
  await access(cli);
  const { chromium } = await import(process.env.KVAULT_PLAYWRIGHT_MODULE || 'playwright-core');
  const dir = await mkdtemp(join(tempParent, 'kvault-navigation-'));
  const state = join(dir, 'state');
  const interruption = new AbortController();
  const stop = () => interruption.abort(new Error('navigation rehearsal interrupted'));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let browser;
  try {
    browser = await chromium.launch({
      ...(process.env.KVAULT_CHROMIUM || process.env.CHROME_PATH ? {executablePath: process.env.KVAULT_CHROMIUM || process.env.CHROME_PATH} : {}),
      args: ['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--no-proxy-server'],
    });
    let running = false;
    return await callback({dir, state, async withPages(run, {source = worktree, state: data = state, d1 = true} = {}) {
      const subdir = relative(dir, data);
      assert.ok(subdir && !subdir.startsWith('..') && !isAbsolute(subdir), 'bindings must remain inside this fixture');
      assert.equal(running, false, 'workerd processes must not share a live SQLite store');
      running = true;
      const site = await mkdtemp(join(dir, 'site-'));
      try {
        // Copy only product files, not node_modules, local config, secrets or arbitrary untracked files.
        for (const entry of await readdir(source, {withFileTypes: true})) {
          if ((entry.isDirectory() && ['functions', 'assets'].includes(entry.name)) ||
              (entry.isFile() && (/^[a-zA-Z0-9_-]+\.html$/.test(entry.name) || ['_headers','_routes.json','_redirects'].includes(entry.name)))) {
            await cp(join(source, entry.name), join(site, entry.name), {recursive: true});
          }
        }
        await mkdir(data, {recursive:true});
        return await withLocalPages(site, dir, data, async origin => {
          const contexts = [];
          try {
            for (let i = 0; i < 2; i++) contexts.push(await browser.newContext({baseURL:origin, viewport:{width:1100, height:800}}));
            for (const context of contexts) context.setDefaultTimeout(30000);
            const [adminContext, guestContext] = contexts;
            const login = async (page, returnPath = '/admin/files') => {
              const next = new URL(returnPath, origin);
              assert.equal(next.origin, origin);
              await page.goto(origin + '/login.html?redirect=' + encodeURIComponent(next.pathname + next.search + next.hash));
              await page.locator('#username').fill(user);
              await page.locator('#password').fill(password);
              const loginResult = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST');
              await page.locator('#loginBtn').click();
              assert.equal((await loginResult).status(), 200);
              await page.waitForURL(url => url.origin === origin && !/^\/login(?:\.html)?$/.test(url.pathname), {waitUntil:'commit'});
              const auth = await page.context().request.get(origin + '/api/auth/check');
              assert.equal((await auth.json()).authenticated, true);
            };
            const authPage = await adminContext.newPage();
            // Navigate to a public, inexpensive page; do not prime file/settings requests.
            await login(authPage, '/');
            await authPage.close();
            const activateD1 = async () => {
              assert.equal(d1, true, 'D1 binding missing');
              const path = origin + '/api/admin/d1-upgrade';
              const phaseOf = async response => {
                assert.equal(response.status(), 200, 'D1 upgrade endpoint');
                return (await response.json()).phase;
              };
              let phase = await phaseOf(await adminContext.request.get(path));
              if (phase === 'ready') return;
              if (phase === 'idle') phase = await phaseOf(await adminContext.request.post(path,{data:{action:'start'}}));
              for (let n = 0; n < 40 && phase === 'checking'; n++) {
                phase = await phaseOf(await adminContext.request.post(path,{data:{action:'continue'}}));
              }
              assert.equal(phase, 'ready');
            };
            const confirmFixturePassword = async page => {
              assert.equal(new URL(page.url()).origin,origin);
              const dialog=page.locator('dialog.kv-step-up[open]');
              await dialog.locator('input[type=password]').fill(password);
              await dialog.getByRole('button',{name:'验证密码'}).click();
            };
            return await run({origin, browser, login, adminContext, guestContext, activateD1, confirmFixturePassword});
          } finally {
            for (const context of contexts) await context.close();
          }
        }, {cli, user, sitePassword:password, interruption, d1});
      } finally {
        running = false;
        await rm(site, {recursive:true,force:true});
      }
    }});
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await browser?.close();
    await rm(dir, {recursive:true,force:true});
  }
}
