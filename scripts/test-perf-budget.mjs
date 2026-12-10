// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareReports, summarize } from './verify/perf-budget-report.mjs';

/** @param {number} value */
function report(value) {
  const one = Array.from({ length: 5 }, () => value);
  return {
    profile: { rounds: 2, samplesPerLane: 5, id: 'fixture-profile-only' },
    rounds: [0, 1].map(() => ({
      listJsonMs: [...one], downloadTtfbMs: [...one], adminLcpMs: [...one], transferPeakRssMiB: [...one],
    })),
  };
}

test('summary takes the median and nearest rank p95 without mutating samples', () => {
  const values = [7, 9, 3, 1, 8, 2];
  assert.deepEqual(summarize(values), { median: 5, p95: 9, min: 1, max: 9 });
  assert.deepEqual(values, [7, 9, 3, 1, 8, 2]);
  for (const invalid of [[], [0], [Infinity], [-10], [NaN]]) assert.throws(() => summarize(invalid));
});

test('only a strictly >20% increase in like-for-like medians warns', () => {
  const baseline = report(100);
  const candidate = report(120);
  candidate.rounds[0].listJsonMs[0] = 999;
  assert.ok(compareReports(baseline, candidate).every(row => !row.warn));
  const out = compareReports(baseline, report(120.001));
  assert.ok(out.every(row => row.warn && row.budget === 120));
  assert.ok(compareReports(baseline, report(80)).every(row => !row.warn));
});

test('missing samples, incomplete rounds or mismatched profiles cannot report a pass', () => {
  const baseline = report(100);
  const changed = report(200);
  changed.profile.id = 'wrong-fixture';
  assert.throws(() => compareReports(baseline, changed), /incomparable reports/);
  const incomplete = report(100);
  incomplete.rounds[0].downloadTtfbMs.pop();
  assert.throws(() => compareReports(baseline, incomplete), /all lane samples required/);
  incomplete.rounds.pop();
  assert.throws(() => compareReports(baseline, incomplete), /all independent rounds required/);
});

test('CLI emits warnings, no gate failure for real comparisons; incomparable is an error', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kvault-perf-comparison-test-'));
  try {
    const baseline = join(tmp, 'before.json');
    const candidate = join(tmp, 'after.json');
    const cli = fileURLToPath(new URL('./verify/perf-budget.mjs', import.meta.url));
    const compare = () => spawnSync(process.execPath, [cli, '--baseline', baseline, '--report', candidate],
      { encoding: 'utf8' });
    writeFileSync(baseline, JSON.stringify(report(100)));
    const measured = report(125);
    writeFileSync(candidate, JSON.stringify(measured));
    const result = compare();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/^WARNING/gm)?.length, 4);
    measured.profile.id = 'other';
    writeFileSync(candidate, JSON.stringify(measured));
    const invalid = compare();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /incomparable reports/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
