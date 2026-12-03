import test from 'node:test';
import assert from 'node:assert/strict';
import { createUsageSummaryReader } from '../src/lib/workbench/usage-api.js';

test('the instance usage cache expires and follows local-day boundaries and clock rollback', () => {
  let at = Date.parse('2026-03-07T04:54:59Z');
  let queries = 0;
  const store = { db: { prepare(sql) {
    assert.match(sql, /FROM metric_points/);
    queries++;
    return { all: () => [] };
  } } };
  const read = createUsageSummaryReader(store, { now: () => at });
  const options = { tz: 'America/New_York' };
  const first = read(options);
  assert.equal(queries, 4);
  at += 299_999;
  assert.strictEqual(read(options), first);
  assert.equal(queries, 4);

  at++;
  const second = read(options);
  assert.notStrictEqual(second, first);
  assert.equal(queries, 8);
  at += 1000;
  const nextDay = read(options);
  assert.equal(nextDay.today.since, '2026-03-07T05:00:00.000Z');
  assert.equal(queries, 12);

  at += 2000;
  assert.strictEqual(read(options), nextDay);
  at -= 1000;
  assert.notStrictEqual(read(options), nextDay);
  assert.equal(queries, 16);

  assert.equal(read({ tz: 'UTC' }).tzFallback, false);
  assert.equal(read({ tz: 'unrecognized' }).tzFallback, true);
  assert.equal(queries, 24);
});
