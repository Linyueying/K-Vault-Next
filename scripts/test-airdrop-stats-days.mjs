import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequestGet } from '../functions/api/manage/airdrop-stats.js';
import { resetAirdropStatsColumns } from '../functions/utils/airdrop.js';
import { airdropReport } from '../assets/js/native-workspace/settings-reports.mjs';
import { makeMigratedEnv } from './test-utils.mjs';

const DAY = 86400000;
const NOW = Date.parse('2026-12-26T16:00:00Z');
const day = n => new Date(n).toISOString().slice(0, 10);

function fixture(t) {
  const env = makeMigratedEnv();
  t.after(() => { env._db.close(); resetAirdropStatsColumns(); });
  t.mock.method(Date, 'now', () => NOW);
  resetAirdropStatsColumns();
  // Normal management read with a disposable binding. No actual storage call.
  env.img_url = { async get() { return null; } };
  const insert = env._db.prepare(`INSERT INTO airdrop_stats
    (code,role,file_name,file_size,outcome,created_at)
    VALUES(?,'sender','fixture-file',?,?,?)`);
  function add(id, timestamp, size, outcome = 'completed') {
    insert.run(id, size, outcome, timestamp);
  }
  async function read(days) {
    const response = await onRequestGet({
      env, request: new Request('https://stats-fixture.invalid/api/manage/airdrop-stats?days=' + days),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.statsError, '');
    return { stats: body.stats, projected: airdropReport(body) };
  }
  return { env, add, read };
}

test('30-day management chart includes every populated UTC day in the rolling window', async t => {
  const f = fixture(t);
  for (let i = 0; i <= 30; i++) f.add('fixture-' + i, NOW - i * DAY, 1024 + i);
  f.add('duplicate-day', NOW - 15 * DAY + 1000, 8, 'cancelled');
  f.add('older', NOW - 30 * DAY - 1, 9999);
  const original = JSON.stringify(f.env._db.prepare('SELECT * FROM airdrop_stats ORDER BY id').all());
  const { stats, projected } = await f.read(30);
  assert.equal(stats.range, 30);
  assert.equal(stats.total, 32);
  assert.equal(stats.completed, 31);
  assert.equal(stats.failed, 1);
  assert.equal(stats.bytes, 31 * 1024 + 465);
  assert.deepEqual(stats.byDay, Array.from({length:31}, (_,i) => ({
    day: day(NOW - i * DAY), total: i === 15 ? 2 : 1, completed: 1, bytes: 1024 + i,
  })));
  assert.equal(stats.byDay.reduce((n,r) => n + r.total,0), stats.total);
  assert.equal(stats.byDay.reduce((n,r) => n + r.completed,0), stats.completed);
  assert.equal(stats.byDay.reduce((n,r) => n + r.bytes,0), stats.bytes);
  assert.deepEqual(projected.days, stats.byDay.map(({day,total,completed}) => ({day,total,completed})));
  // The separately bounded recent-history list is unchanged.
  assert.equal(stats.recent.length,20);
  assert.equal(JSON.stringify(f.env._db.prepare('SELECT * FROM airdrop_stats ORDER BY id').all()),original);
});

test('normal 1-day and 7-day ranges retain their inclusive rolling cutoff, ordering and byte totals', async t => {
  const f = fixture(t);
  for(let i=0;i<=7;i++)f.add('fixture-'+i,NOW-i*DAY,100+i);
  f.add('before-week',NOW-7*DAY-1,8888);
  for(const range of [1,7]){
    const {stats,projected}=await f.read(range);
    assert.equal(stats.range,range);
    assert.equal(stats.total,range+1);
    assert.equal(stats.bytes,(range+1)*100+range*(range+1)/2);
    assert.deepEqual(stats.byDay.map(r=>r.day),Array.from({length:range+1},(_,i)=>day(NOW-i*DAY)));
    assert.equal(projected.days.length,range+1);
  }
});

test('empty normal range remains an empty date list and genuine zero counts', async t => {
  const f=fixture(t);
  const {stats,projected}=await f.read(30);
  assert.deepEqual(stats.byDay,[]);
  assert.deepEqual(stats.recent,[]);
  for(const key of ['total','completed','failed','bytes','successRate']) assert.equal(stats[key],0);
  assert.equal(projected.loaded,true);
  assert.deepEqual(projected.days,[]);
});
