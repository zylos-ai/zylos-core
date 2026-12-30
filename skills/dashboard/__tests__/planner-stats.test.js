import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { createMetricMaintenance } from '../src/lib/metric-maintenance.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-planner-stats-'));
  const file = path.join(dir, 'dashboard.db');
  const store = new Store(file);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, db: store.db, file };
}

const twoIndexes = `
  CREATE TABLE target (a, b);
  CREATE INDEX target_a ON target(a);
  CREATE INDEX target_b ON target(b);
  INSERT INTO target VALUES (0, 0);
`;
const growTarget = `
  WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 2000)
  INSERT INTO target SELECT n, n FROM rows;
`;
const stats = (db, table) => db.prepare('SELECT idx, stat FROM sqlite_stat1 WHERE tbl = ? ORDER BY idx').all(table);

function recordAnalyze(t, db) {
  const calls = [];
  const exec = db.exec;
  t.mock.method(db, 'exec', function (sql) {
    if (sql.startsWith('ANALYZE')) calls.push(sql);
    return exec.call(this, sql);
  });
  return calls;
}

for (const shrinking of [false, true]) {
  test(`a table that ${shrinking ? 'shrinks' : 'grows'} refreshes every index and leaves the control alone`, async t => {
    const { store, db } = fixture(t);
    db.exec(twoIndexes + 'CREATE TABLE control (value); CREATE INDEX control_value ON control(value); INSERT INTO control VALUES (1);');
    if (shrinking) db.exec(growTarget);
    db.exec('ANALYZE');
    const before = stats(db, 'control');
    db.exec(shrinking ? 'DELETE FROM target WHERE a > 0' : growTarget);
    const sql = recordAnalyze(t, db);

    const result = await store.refreshPlannerStats();
    assert.equal(result.error, undefined);
    assert.equal(result.changed, true);
    assert.deepEqual(result.analyzed.filter(row => row.changed).map(({ table, steps }) => ({ table, steps })), [{ table: 'target', steps: 2 }]);
    assert.deepEqual(sql.filter(statement => statement !== 'ANALYZE "main"."api_keys"').sort(),
      ['ANALYZE "main"."target_a"', 'ANALYZE "main"."target_b"']);
    assert.deepEqual(stats(db, 'target').map(row => row.stat), Array(2).fill(shrinking ? '1 1' : '2001 1'));
    assert.deepEqual(stats(db, 'control'), before);
  });
}

test('stable statistics on the real schema leave both read connections alone', async t => {
  const { store, db } = fixture(t);
  db.exec(twoIndexes + 'ANALYZE');
  const sql = recordAnalyze(t, db);
  const output = t.mock.method(process.stderr, 'write', () => true);
  const readers = { recycle: t.mock.fn() };
  const refresh = t.mock.method(store, 'refreshPlannerStats');
  const runs = [];
  const eventLoopMonitor = { runTask(name, task) {
    const run = task();
    runs.push(run);
    return run;
  } };
  const maintenance = createMetricMaintenance({ store, readers, eventLoopMonitor, requestCheckpoint: () => {} });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => maintenance.stop());
  maintenance.start();
  for (let round = 0; round < 3; round++) {
    if (round) t.mock.timers.tick(60 * 60 * 1000);
    await new Promise(resolve => setImmediate(resolve));
    await runs[round];
    await new Promise(resolve => setImmediate(resolve));
    const result = await refresh.mock.calls[round].result;
    assert.equal(result.error, undefined);
    assert.equal(result.changed, false);
    assert.deepEqual(sql.splice(0), ['ANALYZE "main"."api_keys"']);
    assert.equal(readers.recycle.mock.callCount(), 0);
    assert.equal(output.mock.calls.filter(({ arguments: [line] }) => line.startsWith('[db.stats]')).length, 0);
  }
});

test('a newly selected empty table uses its own pre-analysis statistics', async t => {
  const { store, db } = fixture(t);
  db.exec(twoIndexes + "INSERT INTO api_keys(name, key_hash) VALUES ('fixture', 'fixture'); ANALYZE;" + growTarget);
  const sql = recordAnalyze(t, db);
  const readers = { recycle: t.mock.fn() };
  const refresh = t.mock.method(store, 'refreshPlannerStats');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let run;
  const eventLoopMonitor = { runTask(_name, task) {
    run = task();
    return run;
  } };
  const maintenance = createMetricMaintenance({ store, readers, eventLoopMonitor, requestCheckpoint: () => {} });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => maintenance.stop());

  maintenance.start();
  await flush();
  await run;
  await flush();
  const first = await refresh.mock.calls[0].result;
  assert.equal(first.changed, true);
  assert.deepEqual(first.analyzed.map(row => row.table), ['target']);
  assert.deepEqual(sql.splice(0).sort(), ['ANALYZE "main"."target_a"', 'ANALYZE "main"."target_b"']);
  assert.equal(readers.recycle.mock.callCount(), 1);

  db.exec(`
    CREATE TABLE filtered (n INTEGER);
    CREATE INDEX filtered_positive ON filtered(n) WHERE n > 0;
    ANALYZE filtered;
  `);
  assert.deepEqual(stats(db, 'filtered'), [{ idx: 'filtered_positive', stat: '0 0' }]);
  t.mock.timers.tick(60 * 60 * 1000);
  await flush();
  await run;
  const second = await refresh.mock.calls[1].result;
  assert.deepEqual(sql, ['ANALYZE "main"."filtered"']);
  assert.equal(second.changed, false);
  assert.equal(second.analyzed[0].changed, false);
  assert.equal(readers.recycle.mock.callCount(), 1);
});

test('a new index triggers analysis with no row count change', async t => {
  const { store, db } = fixture(t);
  db.exec(twoIndexes + 'ANALYZE; CREATE INDEX target_ab ON target(a,b);');
  assert.equal(stats(db, 'target').length, 2);
  const first = await store.refreshPlannerStats();
  assert.equal(first.error, undefined);
  assert.equal(first.changed, true);
  assert.equal(stats(db, 'target').find(row => row.idx === 'target_ab')?.stat, '1 1 1');
  const sql = recordAnalyze(t, db);
  const second = await store.refreshPlannerStats();
  assert.equal(second.error, undefined);
  assert.equal(second.changed, false);
  assert.equal(second.analyzed.some(row => row.table === 'target'), false);
  assert.equal(sql.some(statement => /target/.test(statement)), false);
});

test('special tables are analyzed in one step per refresh', async t => {
  const { store, db } = fixture(t);
  db.exec(`
    CREATE TABLE "hourly""stats" (hour INTEGER, kind TEXT, n INTEGER, PRIMARY KEY (hour, kind)) WITHOUT ROWID;
    CREATE INDEX hourly_kind ON "hourly""stats"(kind);
    CREATE TABLE plain (n INTEGER);
    CREATE TABLE filtered (n INTEGER);
    CREATE INDEX filtered_positive ON filtered(n) WHERE n > 0;
    INSERT INTO "hourly""stats" VALUES (0, 'tool', 1);
    INSERT INTO plain VALUES (0);
    ANALYZE;
    INSERT INTO filtered VALUES (1), (0);
    WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 2000)
    INSERT INTO "hourly""stats" SELECT n, 'tool', 1 FROM rows;
    INSERT INTO plain SELECT hour FROM "hourly""stats" WHERE hour > 0;
  `);
  const sql = recordAnalyze(t, db);
  assert.equal(stats(db, 'filtered').some(row => row.idx === null), false);
  const expected = ['ANALYZE "main"."hourly""stats"', 'ANALYZE "main"."plain"'];
  for (const shrinking of [false, true]) {
    if (shrinking) db.exec('DELETE FROM "hourly""stats" WHERE hour > 0; DELETE FROM plain WHERE n > 0;');
    const result = await store.refreshPlannerStats();
    assert.equal(result.error, undefined);
    assert.deepEqual(sql.splice(0).filter(statement => statement !== 'ANALYZE "main"."api_keys"').sort(),
      shrinking ? expected : ['ANALYZE "main"."filtered"', ...expected]);
    assert.deepEqual(stats(db, 'hourly"stats').map(row => row.idx), ['hourly"stats', 'hourly_kind']);
    assert.deepEqual(stats(db, 'filtered').find(row => row.idx === null), { idx: null, stat: '2' });
    assert.deepEqual(stats(db, 'plain'), [{ idx: null, stat: shrinking ? '1' : '2001' }]);
  }
});

for (const interruption of ['abort', 'error']) {
  test(`a refresh resumes the remaining index after ${interruption}`, async t => {
    const { store, db } = fixture(t);
    // Give the partial index an entry so SQLite selects just the test table.
    db.exec(twoIndexes + "INSERT INTO api_keys(name, key_hash) VALUES ('fixture', 'fixture'); ANALYZE;" + growTarget);
    const controller = new AbortController();
    const exec = db.exec;
    let firstStep = true;
    let attempted = 0;
    const failure = new Error('ANALYZE failed');
    t.mock.method(db, 'exec', function (sql) {
      if (sql.startsWith('ANALYZE') && ++attempted === 2 && interruption === 'error') throw failure;
      return exec.call(this, sql);
    });
    // This callback runs at the first yield, after one index has committed.
    if (interruption === 'abort') setImmediate(() => {
      firstStep = attempted === 1;
      controller.abort();
    });
    const partial = await store.refreshPlannerStats({ signal: controller.signal });
    assert.equal(firstStep, true);
    assert.equal(partial.error, interruption === 'error' ? failure : undefined);
    assert.equal(partial.changed, false);
    assert.equal(partial.pending, 1);
    assert.deepEqual(stats(db, 'target').map(row => row.stat).sort(), ['1 1', '2001 1']);
    // SQLite already sees the table as refreshed. An implementation that
    // discards its pending steps will leave one index stale.
    assert.deepEqual(db.pragma('main.optimize(0x10003)'), []);
    const resumed = await store.refreshPlannerStats();
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.changed, true);
    assert.equal(resumed.analyzed[0].steps, 1);
    assert.equal(resumed.pending, 0);
    assert.deepEqual(stats(db, 'target').map(row => row.stat), ['2001 1', '2001 1']);
  });
}

test('a resumed refresh compares with the stats before the first index changed', async t => {
  const { store, db } = fixture(t);
  db.exec(twoIndexes + `
    INSERT INTO api_keys(name, key_hash) VALUES ('fixture', 'fixture');
    ANALYZE;
    CREATE INDEX target_new ON target(a, b);
  `);
  const before = stats(db, 'target');
  assert.equal(before.length, 2);
  const sql = recordAnalyze(t, db);
  const controller = new AbortController();
  setImmediate(() => controller.abort());

  const partial = await store.refreshPlannerStats({ signal: controller.signal });
  assert.equal(partial.error, undefined);
  assert.equal(partial.changed, false);
  assert.equal(partial.pending, 2);
  assert.deepEqual(sql.splice(0), ['ANALYZE "main"."target_new"']);
  const afterNewIndex = stats(db, 'target');
  assert.deepEqual(afterNewIndex, [...before, { idx: 'target_new', stat: '1 1 1' }]);
  assert.deepEqual(db.pragma('main.optimize(0x10003)'), []);

  const resumed = await store.refreshPlannerStats();
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.pending, 0);
  assert.deepEqual(sql.sort(), ['ANALYZE "main"."target_a"', 'ANALYZE "main"."target_b"']);
  assert.deepEqual(stats(db, 'target'), afterNewIndex);
  assert.equal(resumed.changed, true);
  assert.equal(resumed.analyzed[0].changed, true);
});

test('a refreshed writer chooses the new index and a prewarmed reader needs a new connection', async t => {
  const { store, db, file } = fixture(t);
  db.exec(twoIndexes + `
    WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 30)
    INSERT INTO target SELECT n, 0 FROM rows;
    ANALYZE;
    WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 2000)
    INSERT INTO target SELECT 0, n FROM rows;
  `);
  const explain = 'EXPLAIN QUERY PLAN SELECT * FROM target WHERE a = ? AND b = ?';
  const readPlan = stmt => stmt.all(0, 0).map(row => row.detail).join(' ');
  const prepared = db.prepare(explain);
  const reader = new Database(file, { readonly: true });
  t.after(() => reader.close());
  assert.match(readPlan(prepared), /INDEX target_a\b/);
  assert.match(readPlan(reader.prepare(explain)), /INDEX target_a\b/);

  const result = await store.refreshPlannerStats();
  assert.equal(result.error, undefined);
  assert.equal(result.changed, true);
  const freshReader = new Database(file, { readonly: true });
  t.after(() => freshReader.close());
  assert.match(readPlan(freshReader.prepare(explain)), /INDEX target_b\b/);
  assert.match(readPlan(reader.prepare(explain)), /INDEX target_a\b/);
  assert.match(readPlan(db.prepare(explain)), /INDEX target_b\b/);
  assert.match(readPlan(prepared), /INDEX target_b\b/);
});

test('a later table failure preserves the change reported for a completed table', async t => {
  const { store, db } = fixture(t);
  db.exec(`
    INSERT INTO api_keys(name, key_hash) VALUES ('fixture', 'fixture');
    CREATE TABLE first (n);
    CREATE TABLE second (n);
    INSERT INTO first VALUES (0);
    INSERT INTO second VALUES (0);
    ANALYZE;
    WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 2000)
    INSERT INTO first SELECT n FROM rows;
    INSERT INTO second SELECT n FROM first WHERE n > 0;
  `);
  const exec = db.exec;
  const failure = new Error('second ANALYZE failed');
  let steps = 0;
  t.mock.method(db, 'exec', function (sql) {
    if (sql.startsWith('ANALYZE') && ++steps === 2) throw failure;
    return exec.call(this, sql);
  });
  const result = await store.refreshPlannerStats();
  assert.equal(result.error, failure);
  assert.equal(result.changed, true);
  assert.equal(result.pending, 1);
  assert.equal(result.analyzed.length, 1);
  const [{ table, changed }] = result.analyzed;
  assert.equal(changed, true);
  assert.equal(stats(db, table)[0].stat, '2001');
  assert.equal(stats(db, table === 'first' ? 'second' : 'first')[0].stat, '1');
});
