import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { C4Reader } from '../src/lib/c4-reader.js';
import { Store } from '../src/lib/store.js';
import { createUsageSeriesReader } from '../src/lib/workbench/usage-series-cache.js';
import { usageBounds, usageIntervals } from '../src/lib/workbench/cost-query.js';
import { createWorkbenchReadWorkers } from '../src/lib/workbench/read-workers.js';

test('usage series shares normalized in-flight requests and refreshes at 15 seconds', async () => {
  let now = Date.parse('2026-12-23T08:01:00.000Z');
  let newUsage = 0, calls = 0;
  let finish;
  const first = new Promise(resolve => { finish = resolve; });
  const read = createUsageSeriesReader(async () => {
    calls++;
    return calls === 1 ? first : { total: newUsage };
  }, { now: () => now, deletionVersion: () => 0 });
  const options = { range: 'custom', tz: 'Asia/Kolkata', since: '2026-12-23T12:30:00+05:30', until: '2026-12-23T08:00:00.000Z' };
  const pending = read(options);
  const duplicate = read({ ...options, since: '2026-12-23T07:00:00.000Z' });
  assert.equal(calls, 1);
  finish({ total: 0 });
  assert.deepEqual(await pending, await duplicate);
  newUsage = 1;
  now += 14_999;
  assert.deepEqual(await read(options), { total: 0 });
  now++;
  assert.deepEqual(await read(options), { total: 1 });
  assert.equal(calls, 2);
  assert.equal((await read({ ...options, until: '2026-12-23T07:59:00.000Z' })).total, 1);
  assert.equal((await read({ ...options, tz: 'UTC' })).total, 1);
  assert.equal(calls, 4, 'different custom bounds and time zones each have their own entry');
});

test('usage series invalidates on local midnight, UTC hour and deletion', async () => {
  let now = Date.parse('2026-12-23T18:29:59.999Z');
  let revision = 0, calls = 0;
  const read = createUsageSeriesReader(async () => ++calls, { now: () => now, deletionVersion: () => revision });
  const daily = { tz: 'Asia/Kolkata' }, hourly = { ...daily, range: '24h' };
  assert.equal(await read(daily), 1);
  assert.equal(await read(hourly), 2);
  now++;
  assert.equal(await read(daily), 3);
  assert.equal(await read(hourly), 2);
  revision++;
  assert.equal(await read(daily), 4);
  assert.equal(await read(hourly), 5);
  now = Date.parse('2026-12-23T18:59:59.999Z');
  assert.equal(await read(hourly), 6);
  now++;
  assert.equal(await read(hourly), 7);
});

test('usage series retries failures and drops a pending result on deletion', async () => {
  let revision = 0, calls = 0, finish;
  const first = new Promise(resolve => { finish = resolve; });
  const read = createUsageSeriesReader(async () => {
    switch (++calls) {
      case 1: return first;
      case 2: throw new Error('temporarily unavailable');
      default: return 'fresh';
    }
  }, { now: () => Date.parse('2026-12-23T08:00:00.000Z'), deletionVersion: () => revision });
  const pending = read({});
  revision++;
  await assert.rejects(read({}), /temporarily unavailable/);
  assert.equal(await read({}), 'fresh');
  finish('prior');
  await pending;
  assert.equal(await read({}), 'fresh');
  assert.equal(calls, 3);
});

test('reports worker preserves C4 mixed-format counts at millisecond and second boundaries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-series-reader-'));
  const c4Dir = path.join(root, 'comm-bridge');
  fs.mkdirSync(c4Dir);
  const c4 = new Database(path.join(c4Dir, 'c4.db'));
  const reader = new C4Reader(root);
  const dbPath = path.join(root, 'dashboard.db');
  const store = new Store(dbPath);
  const worker = createWorkbenchReadWorkers(dbPath, root);
  t.after(() => {
    worker.close();
    store.close();
    reader.close();
    c4.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  c4.exec(`
    CREATE TABLE conversations (timestamp TEXT, direction TEXT);
    CREATE INDEX idx_conversations_timestamp ON conversations(timestamp);
    CREATE TABLE group_deletion_audit (status TEXT, deleted_messages INTEGER);
  `);
  const insert = c4.prepare('INSERT INTO conversations VALUES (?, ?)');
  insert.run('2026-12-22 18:29:59.998', 'in');
  insert.run('2026-12-22T18:29:59.999Z', 'in');
  insert.run('2026-12-22 18:30:00', 'out');
  insert.run('2026-12-23T00:00:00.001+05:30', 'in');
  insert.run('2026-12-22T18:30:00.001Z', 'in');
  insert.run('2026-12-22T18:30:00.002Z', 'out');
  const options = { range: 'custom', tz: 'Asia/Kolkata', now: new Date('2026-12-23T08:00:00Z'),
    since: '2026-12-22T18:29:59.999Z', until: '2026-12-22T18:30:00.001Z' };
  const bounds = usageBounds(options);
  const intervals = usageIntervals(bounds);
  const baseline = reader.getMessageSeries({ ...bounds, intervals });
  assert.deepEqual(baseline.total, { in: 3, out: 1 });
  assert.equal(c4.prepare('SELECT COUNT(*) FROM conversations WHERE timestamp BETWEEN ? AND ?')
    .pluck().get(bounds.since, bounds.until), 2, 'text range drops mixed timestamp forms');
  const response = await worker.report('usageSeries', options);
  assert.deepEqual(response.messages, baseline.points);
  assert.deepEqual(response.totals.messages, baseline.total);
  assert.equal(response.messagesReason, baseline.reason);
  assert.ok(Date.parse(response.messagesSampledAt));

  const revision = store.db.prepare('SELECT version FROM usage_series_revision WHERE id = 1').pluck();
  const cached = createUsageSeriesReader(options => worker.report('usageSeries', options), {
    now: () => +options.now,
    deletionVersion: () => `${revision.get()}:${reader.messageDeletionVersion()}`,
  });
  assert.deepEqual((await cached(options)).totals.messages, { in: 3, out: 1 });
  const version = reader.messageDeletionVersion();
  insert.run('2026-12-22T18:30:00.000Z', 'in');
  assert.equal(reader.messageDeletionVersion(), version);
  assert.deepEqual((await cached(options)).totals.messages, { in: 3, out: 1 });
  c4.transaction(() => {
    c4.prepare("DELETE FROM conversations WHERE timestamp = '2026-12-22 18:30:00'").run();
    c4.prepare("INSERT INTO group_deletion_audit VALUES ('done', 1)").run();
  })();
  assert.notEqual(reader.messageDeletionVersion(), version);
  assert.deepEqual((await cached(options)).totals.messages, { in: 4, out: 0 });
});

test('workbench reader recycle replaces both production worker lanes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-read-lanes-'));
  const dbPath = path.join(root, 'dashboard.db');
  const store = new Store(dbPath);
  const readers = createWorkbenchReadWorkers(dbPath, root);
  t.after(() => {
    readers.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ids = new Map();
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, 'postMessage', function (message) {
    ids.set(message.operation, this.threadId);
    return postMessage.call(this, message);
  });
  const at = Date.UTC(2026, 5, 7);
  const readBoth = () => Promise.all([
    readers.readEvents({ at, requests: [{ sessionGroup: 'g', runId: 'r', working: true }] }),
    readers.report('usagePricing', {}),
  ]);
  await readBoth();
  assert.deepEqual(readers.getSnapshotCounts().fullReads, { cold: 1 });
  const before = new Map(ids);
  assert.ok(before.get('snapshot') > 0);
  assert.ok(before.get('usagePricing') > 0);
  await readBoth();
  assert.equal(readers.getSnapshotCounts().incrementalHits, 1);
  readers.recycle();
  await readBoth();
  assert.deepEqual(readers.getSnapshotCounts().fullReads, { cold: 1 });
  assert.notEqual(ids.get('snapshot'), before.get('snapshot'));
  assert.notEqual(ids.get('usagePricing'), before.get('usagePricing'));
});
