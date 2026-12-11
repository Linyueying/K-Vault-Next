// @ts-check
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

export const METRICS = Object.freeze({
  listJsonMs: 'D1 first-page response + JSON decode (ms)',
  downloadTtfbMs: 'R2 download first non-empty body chunk (ms)',
  adminLcpMs: 'Chromium admin files LCP (ms)',
  transferPeakRssMiB: 'workerd peak RSS during R2 download (MiB)',
});
export const REGRESSION_FACTOR = 1.2;

/** @typedef {keyof typeof METRICS} Metric */
/** @typedef {Record<Metric, number[]>} Samples */
/** @typedef {{profile: { rounds: number, samplesPerLane: number }, rounds: Samples[]}} Report */

/**
 * Calculate summary from actual samples; a failed lane must never be represented as zero.
 * @param {number[]} values
 * @returns {{median: number, p95: number, min: number, max: number}}
 */
export function summarize(values) {
  assert.ok(Array.isArray(values) && values.length > 0 && values.every(n => Number.isFinite(n) && n > 0),
    'missing or invalid positive measurement');
  const sorted = [...values].sort((a, b) => a - b);
  const halfway = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[halfway] : (sorted[halfway - 1] + sorted[halfway]) / 2;
  return { median, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], min: sorted[0], max: sorted.at(-1) };
}

/**
 * @param {Report} report
 * @param {Metric} metric
 * @returns {number[]}
 */
function lane(report, metric) {
  assert.ok(Array.isArray(report?.rounds) && report.rounds.length >= 2 &&
    report.rounds.length === report.profile.rounds, 'all independent rounds required');
  return report.rounds.flatMap(round => {
    const samples = round[metric];
    assert.ok(Array.isArray(samples) && samples.length >= 5 &&
      samples.length === report.profile.samplesPerLane, 'all lane samples required');
    summarize(samples);
    return samples;
  });
}

/**
 * Compare medians, never use a mismatch as a passing performance result.
 * @param {Report} before
 * @param {Report} after
 * @returns {{metric: Metric, description: string, baseline: number, budget: number, observed: number, changePercent: number, warn: boolean}[]}
 */
export function compareReports(before, after) {
  assert.ok(before?.profile && after?.profile && isDeepStrictEqual(before.profile, after.profile),
    'incomparable reports: fixture, harness, host resources and tools must match; repeat baseline here');
  return /** @type {Metric[]} */ (Object.keys(METRICS)).map(metric => {
    const baseline = summarize(lane(before, metric)).median;
    const observed = summarize(lane(after, metric)).median;
    const budget = baseline * REGRESSION_FACTOR;
    return {
      metric, description: METRICS[metric], baseline, budget, observed,
      changePercent: (observed / baseline - 1) * 100, warn: observed > budget,
    };
  });
}
