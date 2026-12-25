import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { migrateDashboardFile } from './helpers/explicit-migration.js';

import { migrateSchema13 } from './fixtures/schema13.js';
import { runMetricMaintenance } from '../src/lib/metric-maintenance.js';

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
