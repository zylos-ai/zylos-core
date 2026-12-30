import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { migrateDashboardFile } from './helpers/explicit-migration.js';

import { migrateSchema13 } from './fixtures/schema13.js';
import { createMetricMaintenance, runMetricMaintenance } from '../src/lib/metric-maintenance.js';

const sunday = new Date('2026-06-07T01:00:00Z');
const retentionAnchor = new Date('2026-06-10T14:40:03.250Z');

function event(id, timestamp) {
  return { id, ingest_id: id, timestamp, session_id: id, event_type: 'post_tool_use', category: 'tool' };
}

function fixture(t, { legacy = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-maintenance-'));
  const file = path.join(dir, 'dashboard.db');
  if (legacy) {
    const db = new Database(file);
    migrateSchema13(db);
    db.exec('CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES (\'keep me\')');
    db.close();
    migrateDashboardFile(file);
  }
  const store = new Store(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return store;
}

// SQLite integration: run for schema/Store or maintenance changes; skip UI-only
// edits. Fixture owns its temporary database and closes it before cleanup; no
// child processes, network, PM2 or tmux are used.

test('hourly retention uses rolling ISO cutoffs and exact metric names', async (t) => {
  const store = fixture(t);
  const timestamp = (days, seconds) => new Date(retentionAnchor.getTime() - days * 86400000 + seconds * 1000).toISOString();
  for (const seconds of [-1, 0, 1]) {
    store.insertEvent(event(`event-${seconds}`, timestamp(7, seconds)));
    for (const [metric_name, days] of [['usage_event', 90], ['system_summary', 14], ['ttft_legacy', 90]]) {
      store.insertMetric({ metric_name, timestamp: timestamp(days, seconds), metric_value: seconds, source: 'collector' });
    }
  }
  store.insertMetric({ metric_name: 'systemXsummary', timestamp: timestamp(14, -1), metric_value: 1, source: 'collector' });

  const checkpoint = t.mock.method(store, 'walCheckpoint');
  await runMetricMaintenance(store, { now: retentionAnchor });
  assert.equal(checkpoint.mock.callCount(), 1);

  assert.deepEqual(store.eventsSince(0).map(row => row.id), ['event-0', 'event-1']);
  for (const name of ['usage_event', 'system_summary', 'ttft_legacy']) {
    assert.deepEqual(store.queryMetrics({ name }).map(row => row.metric_value), [0, 1], name);
  }
  assert.equal(store.queryMetrics({ name: 'systemXsummary' }).length, 1);
});

test('hourly retention drains expired events in batches of 10 and yields between them', async (t) => {
  const store = fixture(t);
  store.db.transaction(() => {
    for (let index = 0; index < 25; index++) {
      store.insertEvent(event(`expired-${index}`, '2026-06-01T00:00:00.000Z'));
    }
  })();
  assert.equal(store.getHistoryAttribution().length, 25);
  const revision = store.historyRevision;
  const count = store.db.prepare('SELECT COUNT(*) FROM runtime_events').pluck();
  const countsBetweenBatches = [];
  const observations = new Promise(resolve => {
    function observe() {
      countsBetweenBatches.push(count.get());
      if (countsBetweenBatches.length === 3) resolve();
      else setImmediate(observe);
    }
    setImmediate(observe);
  });

  await Promise.all([runMetricMaintenance(store, { now: retentionAnchor }), observations]);

  assert.deepEqual(countsBetweenBatches, [15, 5, 0]);
  assert.equal(count.get(), 0);
  assert.equal(store.historyRevision, revision + 1);
  assert.deepEqual(store.getHistoryAttribution(), []);
});

test('hourly incremental vacuum frees pages in chunks of at most 50 pages', async (t) => {
  const store = fixture(t);
  assert.equal(store.autoVacuumMode(), 2);
  const recent = new Date(retentionAnchor.getTime() - 3600000).toISOString();
  store.db.transaction(() => {
    for (let index = 0; index < 40; index++) {
      store.insertMetric({ metric_name: 'scratch', timestamp: recent, metric_value: index, source: 'collector', dimensions: { pad: 'x'.repeat(12000) } });
    }
  })();
  store.db.prepare("DELETE FROM metric_points WHERE metric_name = 'scratch'").run();
  store.walCheckpoint();
  const freePages = store.spaceUsage().freePages;
  assert.ok(freePages > 100, `expected more than two chunks of free pages, got ${freePages}`);

  store.walCheckpoint = () => assert.fail('retention checkpoint must use the worker');
  let checkpointRequests = 0;
  const result = await runMetricMaintenance(store, {
    now: retentionAnchor,
    requestCheckpoint: () => { checkpointRequests++; },
  });
  assert.equal(checkpointRequests, 2);

  assert.equal(result.pagesFreed, freePages);
  assert.equal(result.chunks, Math.ceil(freePages / 50));
  assert.equal(store.spaceUsage().freePages, 0);
});

test('Sunday converts once and later Sundays never do a full VACUUM', async (t) => {
  const store = fixture(t, { legacy: true });
  let fullVacuums = 0;
  const vacuum = store.vacuum.bind(store);
  store.vacuum = () => { fullVacuums++; return vacuum(); };
  const first = await runMetricMaintenance(store, { now: sunday });
  assert.equal(first.conversion.converted, true);
  assert.equal(store.autoVacuumMode(), 2);
  assert.equal(fullVacuums, 1);
  const again = await runMetricMaintenance(store, { now: new Date('2026-06-14T01:00:00Z') });
  assert.equal(again.conversion, null);
  assert.equal(fullVacuums, 1);
  assert.equal(store.db.prepare('SELECT value FROM retained').get().value, 'keep me');
});

for (const [name, space, disk, reason] of [
  ['effective data over 2 GiB', 2 * 1024 ** 3 + 4096, 10 * 1024 ** 3, 'effective_data_too_large'],
  ['disk below twice effective data', 1024, 2047, 'insufficient_disk_space'],
  ['unknown disk space', 1024, null, 'disk_space_unknown'],
]) {
  test(`Sunday conversion skips ${name}, logs both sizes, and is not retried that day`, async (t) => {
    const store = fixture(t, { legacy: true });
    store.spaceUsage = () => ({ effectiveBytes: space });
    store.diskFreeBytes = () => disk;
    const lines = [];
    t.mock.method(process.stderr, 'write', (line) => { lines.push(line); return true; });
    const first = await runMetricMaintenance(store, { now: sunday });
    assert.equal(first.conversion.reason, reason);
    assert.equal(store.autoVacuumMode(), 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`effectiveBytes=${space}, freeBytes=${disk ?? 'unknown'}`));
    assert.match(lines[0], /docs\/modules\/db-maintenance\.md/);
    const again = await runMetricMaintenance(store, { now: sunday, lastConversionDate: first.lastConversionDate });
    assert.equal(again.conversion, null);
    assert.equal(lines.length, 1);
  });
}

const hour = 60 * 60 * 1000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function schedulerFixture(t, store, { requestCheckpoint = () => {}, release = () => {} } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: sunday });
  const runTask = t.mock.fn((_name, task) => task());
  const recycle = t.mock.fn();
  const maintenance = createMetricMaintenance({
    store, readers: { recycle }, eventLoopMonitor: { runTask }, requestCheckpoint,
  });
  t.after(async () => {
    release();
    await maintenance.stop();
  });
  return { maintenance, runTask, recycle };
}

test('startup and hourly maintenance share one slot and retain Sunday conversion state on refresh failure', async t => {
  const store = fixture(t);
  const startup = Promise.withResolvers();
  const refresh = t.mock.method(store, 'refreshPlannerStats', () => startup.promise);
  t.mock.method(store, 'autoVacuumMode', () => 0);
  const convert = t.mock.method(store, 'enableIncrementalVacuum', () => ({ converted: true }));
  const { maintenance, runTask, recycle } = schedulerFixture(t, store, { release: () => startup.resolve({ changed: false }) });
  maintenance.start();
  await flush();
  t.mock.timers.tick(hour);
  await flush();
  assert.deepEqual(runTask.mock.calls.map(call => call.arguments[0]), ['db.stats']);
  startup.resolve({ changed: true });
  await flush();
  assert.equal(recycle.mock.callCount(), 1);

  refresh.mock.mockImplementationOnce(() => { throw new Error('refresh failure'); });
  t.mock.timers.tick(hour);
  await flush();
  assert.equal(convert.mock.callCount(), 1);
  assert.equal(recycle.mock.callCount(), 2);

  refresh.mock.mockImplementation(() => ({ changed: false }));
  t.mock.timers.tick(hour);
  await flush();
  assert.equal(convert.mock.callCount(), 1);
  assert.equal(recycle.mock.callCount(), 2);
  assert.equal(refresh.mock.callCount(), 3);

  refresh.mock.mockImplementation(() => ({ changed: true, error: new Error('later table failed') }));
  t.mock.timers.tick(hour);
  await flush();
  assert.equal(recycle.mock.callCount(), 3);
});

test('hourly maintenance reports checkpoint errors with the retention prefix', async t => {
  const store = fixture(t);
  const refresh = t.mock.method(store, 'refreshPlannerStats', () => ({ changed: false }));
  const output = t.mock.method(process.stderr, 'write', () => true);
  const { maintenance } = schedulerFixture(t, store, {
    requestCheckpoint: () => { throw new Error('checkpoint failed'); },
  });
  maintenance.start();
  await flush();
  t.mock.timers.tick(hour);
  await flush();
  const lines = output.mock.calls.map(({ arguments: [line] }) => line);
  assert.deepEqual(lines.filter(line => line.includes('checkpoint failed')), ['[retention] Error: checkpoint failed\n']);
  assert.equal(refresh.mock.callCount(), 1);
});

test('Sunday conversion recycles the readers when the stats check finds no change', async t => {
  const store = fixture(t);
  t.mock.method(store, 'autoVacuumMode', () => 0);
  const convert = t.mock.method(store, 'enableIncrementalVacuum', () => ({ converted: true }));
  t.mock.method(store, 'refreshPlannerStats', () => ({ changed: false }));
  const { maintenance, recycle } = schedulerFixture(t, store);
  maintenance.start();
  await flush();
  assert.equal(recycle.mock.callCount(), 0);
  t.mock.timers.tick(hour);
  await flush();
  assert.equal(convert.mock.callCount(), 1);
  assert.equal(recycle.mock.callCount(), 1);
});

test('stop aborts and waits for an active stats refresh', async t => {
  const store = fixture(t);
  const gate = Promise.withResolvers();
  const refresh = t.mock.method(store, 'refreshPlannerStats', () => gate.promise);
  const { maintenance } = schedulerFixture(t, store, { release: () => gate.resolve({ changed: false }) });
  maintenance.start();
  await flush();
  let stopped = false;
  const shutdown = maintenance.stop().then(() => { stopped = true; });
  const [{ signal }] = refresh.mock.calls[0].arguments;
  await flush();
  assert.equal(signal.aborted, true);
  assert.equal(stopped, false);
  gate.resolve({ changed: false });
  await shutdown;
});

test('stop during the final maintenance checkpoint skips the stats refresh', async t => {
  const store = fixture(t);
  const gate = Promise.withResolvers();
  const refresh = t.mock.method(store, 'refreshPlannerStats', () => ({ changed: false }));
  t.mock.method(store, 'spaceUsage', () => ({ freePages: 1 }));
  t.mock.method(store, 'incrementalVacuum', () => 10_000);
  const reached = Promise.withResolvers();
  const checkpoint = t.mock.fn(() => {});
  checkpoint.mock.mockImplementationOnce(() => {
    reached.resolve();
    return gate.promise;
  }, 1);
  const { maintenance, recycle } = schedulerFixture(t, store, { requestCheckpoint: checkpoint, release: () => gate.resolve() });
  maintenance.start();
  await flush();
  t.mock.timers.tick(hour);
  await reached.promise;
  assert.equal(checkpoint.mock.callCount(), 2);
  const shutdown = maintenance.stop();
  gate.resolve();
  await shutdown;
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(recycle.mock.callCount(), 0);
});
