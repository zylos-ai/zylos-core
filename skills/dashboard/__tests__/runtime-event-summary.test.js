import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { migrateDatabase, inspectDatabase, TARGET_SCHEMA_VERSION } from '../src/lib/schema.js';
import { readUsageSeries } from '../src/lib/workbench/usage-series.js';
import { usageIntervals, usageBucketSql } from '../src/lib/workbench/cost-query.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-summary-'));
  const file = path.join(dir, 'dashboard.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

function event(id, timestamp, sessionGroup, eventType = 'post_tool_use', tool = 'read') {
  return { id, ingest_id: id, timestamp, session_group: sessionGroup, event_type: eventType,
    category: 'tool', metadata: { tool_name: tool } };
}

// Independent raw-event oracle including NULL group normalization.
function assertSummary(db) {
  assert.deepEqual(db.prepare('SELECT * FROM runtime_event_hourly ORDER BY 1,2,3,4').all(),
    db.prepare(`SELECT substr(timestamp,1,13)||':00:00.000Z' AS hour,
      COALESCE(session_group,'') AS session_group, event_type,
      CASE WHEN event_type='post_tool_use' THEN COALESCE(json_extract(metadata,'$.tool_name'),'unknown') ELSE '' END AS tool_name,
      COUNT(*) AS count FROM runtime_events WHERE event_type IN ('post_tool_use','rotate_done')
      GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`).all());
}

test('hourly counts survive duplicate events, transaction rollback and partial-hour retention', async t => {
  const store = new Store(fixture(t)); t.after(() => store.close());
  const now = '2026-12-23T12:30:00.000Z';
  const old = event('old', '2026-12-16T12:10:00.000Z', null);
  const boundary = event('boundary', '2026-12-16T12:30:00.000Z', null);
  const newer = event('new', '2026-12-22T10:30:00.000Z', 'g', 'rotate_done');
  for (const item of [old, boundary, newer]) {
    assert.equal(store.insertEvent(item).inserted, true);
    assert.equal(store.insertEvent(item).inserted, false);
  }
  assert.throws(() => store.db.transaction(() => {
    store.insertEvent(event('rollback', now, 'g'));
    throw new Error('failed');
  })(), /failed/);
  assertSummary(store.db);
  assert.equal((await store.deleteEventsOlderThan(7, now)).changes, 1);
  assertSummary(store.db);
  assert.equal(store.db.prepare('SELECT version FROM usage_series_revision').get().version, 1);
  assert.equal((await store.deleteEventsOlderThan(7, now)).changes, 0);
  assert.equal(store.db.prepare('SELECT version FROM usage_series_revision').get().version, 1);
});

test('v34 migration rolls back failed backfill, retries and is idempotent on restored v33 data', t => {
  const file = fixture(t);
  const store = new Store(file); store.close();
  const db = new Database(file); t.after(() => db.close());
  db.exec('DROP TABLE runtime_event_hourly; DROP TABLE usage_series_revision; DROP INDEX idx_events_type_seq; DROP INDEX idx_events_group_run_type_agent; DELETE FROM schema_migrations WHERE version IN (34, 35)');
  const raw = db.prepare(`INSERT INTO runtime_events(id,ingest_id,event_seq,timestamp,event_type,category,metadata)
    VALUES (?,?,?,'2026-12-23T00:00:00.000Z','post_tool_use','tool',?)`);
  raw.run('first', 'first', 1, '{"tool_name":"read"}');
  db.exec(`CREATE TRIGGER fail_v34_version BEFORE INSERT ON schema_migrations WHEN NEW.version = 34
    BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END`);
  assert.throws(() => migrateDatabase(db), /injected migration failure/);
  assert.equal(inspectDatabase(db).currentVersion, 33);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='runtime_event_hourly'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='usage_series_revision'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='idx_events_type_seq'").get(), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get().count, 1);
  db.exec('DROP TRIGGER fail_v34_version');
  raw.run('newer', 'newer', 3, '{"tool_name":"read"}');
  migrateDatabase(db);
  assert.equal(inspectDatabase(db).currentVersion, TARGET_SCHEMA_VERSION);
  assertSummary(db);
  migrateDatabase(db);
  assertSummary(db);
});

test('series matches raw event queries at daily and custom interval edges', t => {
  const store = new Store(fixture(t)); t.after(() => store.close());
  const now = new Date('2026-12-23T16:37:12.000Z');
  const timestamps = ['2026-12-21T18:29:59.999Z', '2026-12-21T18:30:00.000Z',
    '2026-12-22T18:29:59.999Z', '2026-12-22T18:30:00.000Z', '2026-12-23T16:37:12.000Z',
    '2026-12-23T16:37:12.001Z', '2026-12-22T10:01:00.000Z'];
  for (const [i, timestamp] of timestamps.entries()) {
    for (let n = 0; n < 12; n++) store.insertEvent(event(`tool-${i}-${n}`, timestamp, null, 'post_tool_use', `tool-${n}`));
    store.insertEvent(event(`rotate-${i}`, timestamp, 'g', 'rotate_done'));
  }
  for (const options of [{ range: '7d' }, { range: '24h' },
    { range: 'custom', since: timestamps[1], until: timestamps[4] }]) {
    const { series } = readUsageSeries(store, { ...options, tz: 'Asia/Kolkata', now });
    const { since, until } = series;
    const groups = usageBucketSql(usageIntervals(series));
    const expectedRotations = store.db.prepare(`SELECT ${groups.sql} AS at, COUNT(*) AS value
      FROM runtime_events WHERE event_type='rotate_done' AND timestamp BETWEEN @since AND @until
      GROUP BY at ORDER BY at`).all({ since, until, ...groups.params });
    const expectedTools = store.db.prepare(`SELECT COALESCE(json_extract(metadata,'$.tool_name'),'unknown') AS name, COUNT(*) AS count
      FROM runtime_events WHERE event_type='post_tool_use' AND timestamp BETWEEN ? AND ?
      GROUP BY name ORDER BY count DESC,name ASC LIMIT 10`).all(since, until);
    const expectedCount = store.db.prepare(`SELECT COUNT(*) AS count FROM runtime_events
      WHERE event_type='post_tool_use' AND timestamp BETWEEN ? AND ?`).get(since, until).count;
    assert.deepEqual(series.rotations, expectedRotations);
    assert.deepEqual(series.tools, expectedTools);
    assert.equal(series.totals.tools, expectedCount);
    assert.equal(series.runtimeEventsUnknown, false);
  }
  const { series } = readUsageSeries(store, { range: '30d', tz: 'Asia/Kolkata', now });
  assert.equal(series.rotations, null);
  assert.equal(series.tools, null);
  assert.equal(series.totals.tools, null);
  assert.equal(series.runtimeEventsUnknown, true);
});
