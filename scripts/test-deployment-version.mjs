import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createVersionChecker, readDeploymentVersion } from '../functions/utils/deployment-version.js';
import { onRequestGet } from '../functions/api/manage/version.js';

const local = '1234567890abcdef'.padEnd(40, 'a');
const remote = 'fedcba0987654321'.padEnd(40, 'b');
const ancestor = 'aabbccddee'.padEnd(40, 'c');
const canonical = 'https://api.github.com/repos/Linyueying/K-Vault-Next';
const request = new Request('https://vault.example/api/manage/version?private=1', {
  headers: { Cookie: 'session=private', Authorization: 'Basic private' },
});

function github(branch, compare, head = remote) {
  const requests = [];
  return {
    requests,
    fetcher: async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, 'manual');
      assert.equal(new Headers(options.headers).get('Authorization'), null);
      assert.equal(new Headers(options.headers).get('Cookie'), null);
      if (url === canonical + '/git/ref/heads/' + branch) {
        return Response.json({ ref: 'refs/heads/' + branch, object: { type: 'commit', sha: head } });
      }
      assert.equal(url, canonical + '/compare/' + local + '...' + head + '?per_page=1&page=2');
      return typeof compare === 'number' ? new Response(null, { status: compare }) : Response.json(compare);
    },
  };
}

test('the build stamps the real Cloudflare metadata, hides custom names and clears a stale stamp', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'kvault-version-'));
  try {
    const script = join(folder, 'stamp.mjs');
    const marker = join(folder, 'deployment-version.generated.json');
    await copyFile(new URL('stamp-deployment-version.mjs', import.meta.url), script);
    const build = (branch, commit) => execFileSync(process.execPath, [script], {
      env: { CF_PAGES_BRANCH: branch, CF_PAGES_COMMIT_SHA: commit },
    });
    const readMarker = async () => JSON.parse(await readFile(marker, 'utf8'));
    build('dev', local.toUpperCase());
    assert.deepEqual(await readMarker(), { branch: 'dev', commit: local });
    build('main', local);
    assert.deepEqual(await readMarker(), { branch: 'main', commit: local });
    build('feature/private', local);
    assert.deepEqual(await readMarker(), { branch: 'other', commit: local });
    build('main', '1234567');
    await assert.rejects(readMarker(), { code: 'ENOENT' });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('reads an internal asset without request credentials; no authoritative build marker stays unknown', async () => {
  const fixture = body => ({ request, env: { ASSETS: { fetch: async req => {
    assert.equal(req.url, 'https://vault.example/scripts/deployment-version.generated.json');
    assert.equal(req.headers.get('Cookie'), null);
    assert.equal(req.headers.get('Authorization'), null);
    return Response.json(body);
  } } } });
  assert.deepEqual(await readDeploymentVersion(fixture({ branch: 'main', commit: local })), { branch: 'main', commit: local });
  assert.equal(await readDeploymentVersion(fixture({ branch: 'feature/private', commit: local })), null);
  assert.equal(await readDeploymentVersion(fixture({ branch: 'main', commit: '0'.repeat(40) })), null);
  assert.equal(await readDeploymentVersion(fixture({ branch: 'main', commit: local, payload: 'x'.repeat(300) })), null);
  const response = await onRequestGet({ request, env: { CF_PAGES_BRANCH: 'main', CF_PAGES_COMMIT_SHA: local } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { current: null, upstream: null, status: 'unknown' });
});

test('unknown and non-main/dev branches do not contact GitHub; identical SHA only reads the matching ref', async () => {
  const fixture = github('dev', null, local);
  const check = createVersionChecker(fixture);
  assert.equal((await check(null)).status, 'unknown');
  assert.equal((await check({ branch: 'other', commit: local })).status, 'unsupported');
  assert.deepEqual(fixture.requests, []);
  const status = await check({ branch: 'dev', commit: local });
  assert.equal(status.status, 'current');
  assert.deepEqual(status.upstream, { commit: local });
  assert.deepEqual(fixture.requests, [canonical + '/git/ref/heads/dev']);
});

const wrongBase = { sha: remote };
const base = { sha: local };
for (const [description, input, expected, aheadBy, behindBy] of [
  ['eligible same-branch update', { base_commit: base, merge_base_commit: base, status: 'ahead', ahead_by: 4, behind_by: 0 }, 'update', 0, 4],
  ['local deploy is ahead', { base_commit: base, merge_base_commit: wrongBase, status: 'behind', ahead_by: 0, behind_by: 3 }, 'ahead', 3, 0],
  ['diverged history', { base_commit: base, merge_base_commit: { sha: ancestor }, status: 'diverged', ahead_by: 5, behind_by: 2 }, 'diverged', 2, 5],
  ['not found comparison', 404, 'unrelated'],
  ['rate-limited comparison', 429, 'unavailable'],
  ['validation or secondary throttling is inconclusive', 422, 'unavailable'],
  ['refuses an inconsistent base', { base_commit: wrongBase, merge_base_commit: base, status: 'ahead', ahead_by: 2, behind_by: 0 }, 'unavailable'],
]) {
  test(description, async () => {
    const fixture = github('main', input);
    const now = () => 1234567890;
    const result = await createVersionChecker({ fetcher: fixture.fetcher, now })({ branch: 'main', commit: local });
    assert.deepEqual(result, {
      current: { branch: 'main', commit: local }, upstream: { commit: remote }, status: expected,
      aheadBy, behindBy, checkedAt: now(), nextCheckAt: now() + (expected === 'unavailable' ? 60000 : 600000),
    });
    assert.equal(fixture.requests.length, 2);
  });
}

test('simultaneous and repeated requests share a bounded cached check, then retry after expiry', async () => {
  const fixture = github('main', null, local);
  let at = 123;
  const check = createVersionChecker({ fetcher: fixture.fetcher, now: () => at });
  const version = { branch: 'main', commit: local };
  const [first, second] = await Promise.all([check(version), check(version)]);
  assert.equal(first, second);
  assert.equal(await check(version), first);
  assert.equal(fixture.requests.length, 1);
  at = first.nextCheckAt;
  assert.notEqual(await check(version), first);
  assert.equal(fixture.requests.length, 2);
});
