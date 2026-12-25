import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/lib/store.js';
import { readUsageSeries } from '../src/lib/workbench/usage-series.js';
import { costRows, otherCallerItem, otherCostByCaller, summarizeOtherCost } from '../src/lib/workbench/cost-query.js';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const AT = '2026-12-24T08:00:00.000Z';
const BOUNDS = { since: '2026-12-01T00:00:00.000Z', until: '2026-12-31T00:00:00.000Z' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-other-'));
  const store = new Store(path.join(dir, 'dashboard.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return store;
}

// A priced model call that zylos made itself (Other unless a group or run is set).
function call(store, cost, dimensions = {}, { group = null, metric = 'usage_event', at = AT } = {}) {
  const priced = metric === 'usage_event';
  store.insertMetric({ timestamp: at, runtime: 'claude', session_group: group, metric_name: metric,
    metric_value: priced ? 1 : cost, dimensions: { child: true, ...(priced ? { cost } : {}), ...dimensions }, source: 'model_call' });
}

const byKey = breakdown => Object.fromEntries(breakdown.map(item => [item.key, item.cost]));
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≈ ${expected}`);

test('callers map to categories; a component named like a built-in category stays its own item', () => {
  assert.deepEqual(otherCallerItem('naming', 'text'), { key: 'naming', category: 'naming' });
  assert.deepEqual(otherCallerItem('dream:consolidate', 'text'), { key: 'dreaming', category: 'dreaming' });
  assert.deepEqual(otherCallerItem('infer', 'text'), { key: 'infer', category: 'infer' });
  assert.deepEqual(otherCallerItem('infer:naming', 'text'), { key: 'component:naming', category: 'component', name: 'naming' });
  assert.deepEqual(otherCallerItem(' infer:lark ', 'text'), { key: 'component:lark', category: 'component', name: 'lark' });
  assert.deepEqual(otherCallerItem('upgrade-check', 'text'), { key: 'caller:upgrade-check', category: 'caller', name: 'upgrade-check' });
  assert.deepEqual(otherCallerItem('infer:', 'text'), { key: 'caller:infer:', category: 'caller', name: 'infer:' });
  for (const [caller, kind] of [[null, null], [null, 'null'], ['', 'text'], ['   ', 'text'], [42, 'integer'], ['{"a":1}', 'object'], ['naming', 'array']]) {
    assert.deepEqual(otherCallerItem(caller, kind), { key: 'unlabeled', category: 'unlabeled' }, `${caller}/${kind}`);
  }
});

test('Other splits by caller, merges dreaming stages and adds up to the Other total', t => {
  const store = fixture(t);
  call(store, 0.004, { caller: 'infer:lark' });
  call(store, 0.001, { caller: 'infer:lark' });
  call(store, 0.002, { caller: 'dream:extract' });
  call(store, 0.003, { caller: 'dream:consolidate' });
  call(store, 0.0004, { caller: 'naming' });
  call(store, 0.0003, { caller: 'infer:naming' });
  call(store, 0.0002, { caller: 'infer' });
  call(store, 0.0001, { caller: 'future-caller' });
  call(store, 0.0006, {});
  call(store, 0.0007, { caller: null });
  call(store, 0.0008, { caller: '  ' });
  call(store, 0.0009, { caller: 7 });
  // JSON object text must not pass for a string caller.
  call(store, 0.0005, { caller: { name: 'naming' } });
  call(store, 0.0002, { caller: ['infer:lark'] }, { metric: 'api_request_cost' });
  // A request cost sample (the other stored cost form) without a caller.
  call(store, 0.01, {}, { metric: 'api_request_cost' });
  // Not Other: a caller inside a group, or a run, or outside the period.
  call(store, 5, { caller: 'infer:lark' }, { group: 'telegram:1' });
  call(store, 6, { caller: 'naming', run_id: 'r1' });
  call(store, 7, { caller: 'naming' }, { at: '2026-11-01T00:00:00.000Z' });

  const { total, breakdown } = summarizeOtherCost(otherCostByCaller(store, BOUNDS));
  const items = byKey(breakdown);
  assert.deepEqual(Object.keys(items).sort(), ['caller:future-caller', 'component:lark', 'component:naming', 'dreaming', 'infer', 'naming', 'unlabeled']);
  close(items['component:lark'], 0.005);
  close(items.dreaming, 0.005);
  close(items.naming, 0.0004);
  close(items['component:naming'], 0.0003);
  close(items.infer, 0.0002);
  close(items['caller:future-caller'], 0.0001);
  close(items.unlabeled, 0.0006 + 0.0007 + 0.0008 + 0.0009 + 0.0005 + 0.0002 + 0.01);
  // The same rows as the Other scope of the cost query, so the total is unchanged.
  close(total, costRows(store, { ...BOUNDS, bucket: 'total', other: true }).reduce((sum, row) => sum + row.value, 0));
  assert.equal(breakdown.reduce((sum, item) => sum + item.cost, 0), total);
  assert.deepEqual(breakdown.map(item => item.key).slice(0, 2), ['unlabeled', 'component:lark'], 'largest first, ties by key');
  assert.equal(breakdown.find(item => item.key === 'component:lark').name, 'lark');
});

test('the total is the sum of the returned items, also when callers merge at sub-cent amounts', t => {
  const store = fixture(t);
  // Summed per raw caller these give 0.015; merged into one item they give
  // 0.015000000000000001, which formats a cent higher. The total follows the items.
  call(store, 0.001, { caller: ' infer:lark' });
  call(store, 0.002, { caller: 'future-caller' });
  call(store, 0.012, { caller: 'infer:lark' });
  const { total, breakdown } = summarizeOtherCost(otherCostByCaller(store, BOUNDS));
  assert.deepEqual(breakdown.map(item => item.key), ['component:lark', 'caller:future-caller']);
  assert.equal(total, breakdown.reduce((sum, item) => sum + item.cost, 0));
});

test('the usage series reports the breakdown with its total, and nothing to split for an empty period', t => {
  const store = fixture(t);
  let { series } = readUsageSeries(store, { range: '7d', tz: 'UTC', now: NOW });
  assert.equal(series.totals.otherCost, 0);
  assert.deepEqual(series.totals.otherBreakdown, []);

  call(store, 0.0004, { caller: 'naming' });
  call(store, 0.0001, { caller: 'naming' }, { at: '2026-12-24T09:00:00.000Z' });
  call(store, 0, { caller: 'infer:quiet' });
  call(store, 0.000004, {});
  ({ series } = readUsageSeries(store, { range: '7d', tz: 'UTC', now: NOW }));
  close(series.totals.otherCost, 0.000504);
  // Zero-cost callers are left out; a sub-cent amount is kept at full precision.
  assert.deepEqual(series.totals.otherBreakdown.map(({ key, category }) => ({ key, category })),
    [{ key: 'naming', category: 'naming' }, { key: 'unlabeled', category: 'unlabeled' }]);
  close(series.totals.otherBreakdown[1].cost, 0.000004);
  assert.equal(series.totals.otherCost, series.totals.otherBreakdown.reduce((sum, item) => sum + item.cost, 0));
  close(series.totals.cost, 0.000504);
});
