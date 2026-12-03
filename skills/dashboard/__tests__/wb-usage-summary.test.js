import test from 'node:test';
import assert from 'node:assert/strict';
import { createUsageSummaryReader, usageSummary } from '../src/lib/workbench/usage-api.js';

test('the instance usage cache expires and follows local-day boundaries and clock rollback', async () => {
  let at = Date.parse('2026-03-07T04:54:59Z');
  let queries = 0;
  let failNextRead = false;
  const failure = new Error('Usage read failed');
  const store = { db: { prepare(sql) {
    assert.match(sql, /FROM metric_points/);
    queries++;
    return { all: () => [] };
  } } };
  const read = createUsageSummaryReader(async options => {
    if (failNextRead) {
      failNextRead = false;
      throw failure;
    }
    return usageSummary(store, options);
  }, { now: () => at });
  const options = { tz: 'America/New_York' };
  const first = await read(options);
  assert.equal(queries, 4);
  at += 299_999;
  assert.strictEqual(await read(options), first);
  assert.equal(queries, 4);

  at++;
  const second = await read(options);
  assert.notStrictEqual(second, first);
  assert.equal(queries, 8);
  at += 1000;
  const nextDay = await read(options);
  assert.equal(nextDay.today.since, '2026-03-07T05:00:00.000Z');
  assert.equal(queries, 12);

  at += 2000;
  assert.strictEqual(await read(options), nextDay);
  at -= 1000;
  assert.notStrictEqual(await read(options), nextDay);
  assert.equal(queries, 16);

  assert.equal((await read({ tz: 'UTC' })).tzFallback, false);
  assert.equal((await read({ tz: 'unrecognized' })).tzFallback, true);
  assert.equal(queries, 24);

  at += 300_000;
  failNextRead = true;
  const fallback = { tz: 'unrecognized' };
  await assert.rejects(read(fallback), error => error === failure);
  assert.equal(queries, 24);
  assert.equal((await read(fallback)).tzFallback, true);
  assert.equal(queries, 28);
});
