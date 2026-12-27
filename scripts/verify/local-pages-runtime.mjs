// @ts-check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Allocate a loopback port for a test runtime; a concurrent port collision fails the rehearsal.
 * @returns {Promise<number>}
 */
function loopbackPort() {
  return new Promise((accept, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      server.close(error => error ? reject(error) : accept(address.port));
    });
  });
}

/**
 * Start real Wrangler Pages/workerd against a mutually exclusive persistence directory.
 * @template T
 * @param {string} site
 * @param {string} fixture
 * @param {string} state
 * @param {(origin: string) => Promise<T>} callback
 * @param {{ cli: string, user: string, sitePassword: string, interruption: AbortController, d1?: boolean }} options
 * @returns {Promise<T>}
 */
export async function withLocalPages(site, fixture, state, callback, {cli, user, sitePassword, interruption, d1 = true}) {
  interruption.signal.throwIfAborted();
  const port = await loopbackPort();
  interruption.signal.throwIfAborted();
  const origin = 'http://localhost:' + port;
  const child = spawn(process.execPath, [
    cli, 'pages', 'dev', '.', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--persist-to', state, '--compatibility-date', '2026-05-03',
    '--compatibility-flag', 'enable_request_signal',
    '--kv', 'img_url', ...(d1 ? ['--d1', 'DB'] : []), '--r2', 'R2_BUCKET',
    '--binding', 'BASIC_USER=' + user, '--binding', 'BASIC_PASS=' + sitePassword,
  ], {
    cwd: site, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    // Deliberately do not forward any host account, provider, proxy, or secret settings.
    env: {
      PATH: process.env.PATH,
      HOME: fixture,
      XDG_CONFIG_HOME: join(fixture, 'config'),
      TMPDIR: fixture,
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    },
  });
  let diagnostic = '';
  let childError;
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', value => { diagnostic = (diagnostic + value.toString()).slice(-12_000); });
  }
  const closed = new Promise(resolveClosed => {
    child.once('error', error => { childError = error; });
    child.once('close', resolveClosed);
  });
  const stopProcessGroup = (/** @type {NodeJS.Signals} */ signal) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH') throw error; }
  };
  const stopOnAbort = () => stopProcessGroup('SIGTERM');
  interruption.signal.addEventListener('abort', stopOnAbort, { once: true });
  let readyForChecks = false;
  try {
    let ready = false;
    for (let i = 0; i < 120 && child.exitCode === null && !childError; i += 1) {
      interruption.signal.throwIfAborted();
      try {
        const response = await fetch(origin + '/api/auth/check', { redirect: 'error', signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(2000)]) });
        if (response.ok) {
          const state = await response.json();
          if (state.authRequired === true && state.authenticated === false) {
            ready = true;
            break;
          }
        }
      } catch {
        // Wrangler has not bound the port yet.
      }
      await sleep(250);
    }
    interruption.signal.throwIfAborted();
    if (childError) throw childError;
    assert.ok(ready, 'disposable Pages runtime did not become ready');
    readyForChecks = true;
    return await callback(origin);
  } catch (error) {
    // Wrangler may log signed fixture URLs; never print query strings or header values.
    if (!readyForChecks) console.error(diagnostic.replace(/\?[^\s]+/g, '?…'));
    throw error;
  } finally {
    // Stop the whole Wrangler/workerd process group before touching SQLite files.
    interruption.signal.removeEventListener('abort', stopOnAbort);
    stopProcessGroup('SIGTERM');
    const stopped = await Promise.race([closed.then(() => true), sleep(8_000, false, { ref: false })]);
    if (!stopped) {
      stopProcessGroup('SIGKILL');
      await closed;
      assert.fail('Pages did not stop cleanly; snapshot is not safe to use');
    }
    interruption.signal.throwIfAborted();
  }
}
