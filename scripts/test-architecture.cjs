const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { collect, inlineScripts, parseBaseline, trustedPrevious, verify } = require('./check_architecture.cjs');
const graph = require('./architecture/graph-core.cjs').scan;
const secure = require('./architecture/secure-boundaries.cjs').scan;
const runtime = require('./architecture/runtime-boundaries.cjs').scan;
const paths = [
  'functions/utils/core-contracts.js', 'functions/utils/auth.js',
  'functions/utils/auth-sessions.js', 'functions/utils/passkey-store.js',
];
const configs = {
  'tsconfig.core.json': JSON.stringify({
    extends: './tsconfig.json',
    compilerOptions: { strict: true, checkJs: true },
    files: paths, include: [],
  }),
  'tsconfig.json': '{"compilerOptions":{"noEmit":true,"allowJs":true}}',
};
const scan = (sources, rule, config = configs) =>
  collect(new Map(Object.entries(sources)), name => config[name] ?? sources[name] ?? null, [rule]);

test('legacy findings are counted, removing them shrinks the baseline, and duplicates cannot hide', () => {
  const risk = 'synthetic internal detail';
  const rule = ({ add }) => add('test-rule', 'functions/example.js', risk);
  const old = collect(new Map(), () => null, [rule]);
  const doubled = collect(new Map(), () => null, [rule, rule]);
  assert.equal(doubled.length, 1);
  assert.equal(doubled[0].count, 2);
  assert.doesNotMatch(JSON.stringify(doubled), /synthetic internal detail/);
  assert.deepEqual(verify(old, old, old), { added: [], stale: [], inflated: [] });
  assert.equal(verify(doubled, old, old).added[0].count, 1);
  assert.equal(verify(old, doubled, old).inflated[0].count, 1);
  assert.deepEqual(verify([], [], old), { added: [], stale: [], inflated: [] });
  assert.equal(verify([], old, old).stale[0].count, 1);
  assert.throws(() => parseBaseline(JSON.stringify({ version: 1, entries: [...old, ...old] })), /Invalid architecture baseline/);
  assert.throws(() => parseBaseline(JSON.stringify({ version: 1, entries: [{ ...old[0], raw: risk }] })), /Invalid architecture baseline/);
});

test('trusted base permits only initial bootstrap and rejects unreadable commits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kvault-architecture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Architecture fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-qm', 'predates guard', '--allow-empty');
  const empty = git('rev-parse', 'HEAD');
  assert.equal(trustedPrevious(empty, dir), null);
  assert.throws(() => trustedPrevious('a'.repeat(40), dir));
  mkdirSync(join(dir, 'scripts', 'architecture'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'architecture', 'baseline.json'), '{"version":1,"entries":[]}');
  git('add', '.');
  git('commit', '-qm', 'guard baseline');
  assert.deepEqual(trustedPrevious(git('rev-parse', 'HEAD'), dir), []);
});

test('product HTML parses only inline executable scripts', () => {
  const html = `
    <!-- <script>notCode()</script> -->
    <script type="application/ld+json">notCode()</script>
    <script src="local.js">notCode()</script>
    <script type="module" data-x=">">first()</script>
    <script>second()</script>`;
  const source = inlineScripts(html);
  assert.match(source, /first\(\)/);
  assert.match(source, /second\(\)/);
  assert.doesNotMatch(source, /notCode/);
});

test('identifies a dependency cycle introduced by a static re-export', () => {
  const a = 'assets/js/a.js';
  const b = 'assets/js/b.js';
  const one = scan({ [a]: 'import "./b.js";', [b]: 'export const b = 1;' }, graph);
  const two = scan({ [a]: 'import "./b.js";', [b]: 'export * from "./a.js";' }, graph);
  assert.equal(one.filter(row => row.rule === 'dependency-cycle').length, 0);
  assert.equal(two.filter(row => row.rule === 'dependency-cycle').length, 2);
});

test('keeps strict roots mandatory and rejects active suppression', () => {
  const good = Object.fromEntries(paths.map(path => [path, 'export const typed = true;']));
  assert.doesNotThrow(() => scan(good, graph));
  assert.equal(scan(good, graph).filter(row => row.rule === 'core-strict-bypass').length, 0);
  const bad = { ...good, [paths[1]]: '// @ts-nocheck\nexport const typed = true;' };
  assert.ok(scan(bad, graph).some(row => row.rule === 'core-strict-bypass' && row.path === paths[1]));
  const documented = { ...good, [paths[1]]: '// @ts-expect-error: 记录第三方类型缺口\nexport const typed = true;' };
  assert.equal(scan(documented, graph).filter(row => row.rule === 'core-strict-bypass').length, 0);
  const undocumented = { ...good, [paths[1]]: '// @ts-expect-error\nexport const typed = true;' };
  assert.ok(scan(undocumented, graph).some(row => row.rule === 'core-strict-bypass'));
  const config = { ...configs, 'tsconfig.core.json': configs['tsconfig.core.json'].replace('"strict":true', '"strict":false') };
  assert.ok(scan(good, graph, config).some(row => row.rule === 'core-strict-bypass'));
});

test('transfer code needs an explicit request budget and a bounded retry loop', () => {
  const path = 'assets/js/upload-engine.js';
  const bad = scan({ [path]: 'async function task(url) { while (true) { await fetch(url); } }' }, runtime);
  assert.ok(bad.some(row => row.rule === 'request-timeout'));
  assert.ok(bad.some(row => row.rule === 'request-retry'));
  const good = scan({ [path]: `async function task(url) {
    for (let attempt = 0; attempt < 2; attempt++) { await fetch(url, { signal: AbortSignal.timeout(1000) }); }
  }` }, runtime);
  assert.equal(good.filter(row => row.rule === 'request-timeout' || row.rule === 'request-retry').length, 0);
});

test('detects writes to another module’s shared façade and leaves own registration and capabilities alone', () => {
  const owner = 'assets/js/owner.js';
  const guest = 'index.html';
  const entries = {
    [owner]: 'window.KVaultFixture = {items: [], add() {}};',
    [guest]: 'const foreign = window.KVaultFixture; foreign.items.push(1); window.KVaultFixture.add(1);',
  };
  const findings = scan(entries, runtime).filter(row => row.rule === 'cross-module-state');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].path, guest);
});

test('flags local credential comparison, not delegation to shared authentication', () => {
  const path = 'functions/api/admin/fixture.js';
  const direct = scan({ [path]: `function route({ request, env }) {
    const provided = request.headers.get('Authorization');
    return provided === env.BASIC_PASS;
  }` }, secure);
  assert.ok(direct.some(row => row.rule === 'route-credential-verification'), 'local credential decision must be flagged');
  const shared = scan({ [path]: `import { checkAuthentication } from '../../utils/auth.js';
    async function route(context) { return (await checkAuthentication(context)).authenticated; }` }, secure);
  assert.equal(shared.filter(row => row.rule === 'route-credential-verification').length, 0);
});

test('flags sensitive logging and preserves status-only logging without echoing argument text', () => {
  const path = 'functions/api/example.js';
  const direct = scan({ [path]: `function fixture(request, response) {
    const accessToken = request.headers.get('Authorization');
    console.warn('synthetic argument', accessToken);
    console.warn('status', response.status);
  }` }, secure);
  const findings = direct.filter(row => row.rule === 'sensitive-log');
  assert.equal(findings.reduce((n, row) => n + row.count, 0), 1);
  assert.doesNotMatch(JSON.stringify(findings), /synthetic argument|accessToken|Authorization/);
  const changed = scan({ [path]: `function fixture(request) {
    const secondToken = request.headers.get('Authorization');
    console.warn('different variable', secondToken);
  }` }, secure);
  assert.equal(verify(changed, findings).added.length, 1, 'a new call must not reuse a removed call’s allowance');
});
