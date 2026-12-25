import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/lib/store.js';
import { CheckpointFallback, createCheckpointService } from '../src/lib/checkpoint-service.js';
import { configureWalWriter, openDashboardDatabase, supportsCheckpointWorker } from '../src/lib/wal-settings.js';

const sample = (log, checkpointed, busy = 0) => ({ busy, log, checkpointed, duration_ms: 0 });
const threshold = state => state.snapshot().auto_checkpoint;

for (const first of ['worker', 'backlog']) {
  test(`auto-checkpoint stays on when ${first} recovers first`, () => {
    const state = new CheckpointFallback(100, 50);
    state.recordFrames(sample(120, 10), 0);
    for (let i = 0; i < 3; i++) state.recordFailure();
    assert.deepEqual(state.snapshot(), { auto_checkpoint: 1000, worker_failure: true, backlog: true, wal_not_reused: false });

    const clearWorker = () => state.recordWorkerSuccess();
    const clearBacklog = () => state.recordFrames(sample(90, 41), 5_000);
    assert.equal(state.recordFrames(sample(-1, -1, 1), 1), false);
    assert.equal(state.recordFrames(sample(-1, -1), 2), false);
    if (first === 'worker') clearWorker();
    else clearBacklog();
    assert.deepEqual(state.snapshot(), {
      auto_checkpoint: 1000, worker_failure: first === 'backlog', backlog: first === 'worker', wal_not_reused: false,
    });
    if (first === 'worker') clearBacklog();
    else clearWorker();
    assert.equal(threshold(state), 0);
  });
}

test('frame backlog follows the high and low thresholds and detects stalled partial backfill', () => {
  const state = new CheckpointFallback(100, 50);
  state.recordFrames(sample(120, 70), 0);
  assert.equal(threshold(state), 0);
  state.recordFrames(sample(130, 75), 5_000);
  state.recordFrames(sample(140, 75), 10_000);
  assert.equal(threshold(state), 0);
  state.recordFrames(sample(150, 75), 15_000);
  assert.equal(threshold(state), 1000);
  state.recordFrames(sample(150, 99), 20_000);
  assert.equal(threshold(state), 1000);
  state.recordFrames(sample(4, 4), 25_000);
  assert.equal(threshold(state), 0);
  assert.equal(state.noProgressSince, null);
});

test('runtime gate preserves existing auto-checkpoint without creating a worker', () => {
  assert.equal(supportsCheckpointWorker('3.51.2'), false);
  assert.equal(supportsCheckpointWorker('3.51.3'), true);
  assert.equal(supportsCheckpointWorker('3.53.2'), true);
  assert.equal(supportsCheckpointWorker('3.9.9'), false);
  const pragmas = [];
  const db = {
    prepare: () => ({ pluck: () => ({ get: () => '3.51.2' }) }),
    pragma: command => pragmas.push(command),
  };
  const checkpointWorkerEnabled = configureWalWriter(db);
  assert.equal(checkpointWorkerEnabled, false);
  const service = createCheckpointService({
    store: { checkpointWorkerEnabled, db }, createClient: () => assert.fail('worker is gated'),
  });
  service.start();
  service.request();
  assert.deepEqual(service.snapshot(), { enabled: false, auto_checkpoint: 1000 });
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000']);
});

test('Dashboard writers share WAL settings and the independent worker backfills committed frames', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dashboard-checkpoint-'));
  const dbPath = path.join(dir, 'dashboard.db');
  const store = new Store(dbPath);
  const service = createCheckpointService({ store, dbPath });
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const peer = openDashboardDatabase(dbPath, { fileMustExist: true });
  try {
    store.db.exec('CREATE TABLE checkpoint_fixture (value)');
    for (const db of [store.db, peer]) {
      assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 0);
      assert.equal(db.pragma('journal_size_limit', { simple: true }), 64 * 1024 ** 2);
    }
    peer.exec('INSERT INTO checkpoint_fixture VALUES (42)');
  } finally { peer.close(); }

  assert.equal(service.snapshot().last_checkpoint, null);
  const pending = service.request();
  assert.equal(service.request(), pending);
  await pending;
  const result = service.snapshot().last_checkpoint;
  assert.equal(result.busy, 0);
  assert.ok(result.log > 0, JSON.stringify(result));
  assert.equal(result.checkpointed, result.log);
  assert.equal(store.db.prepare('SELECT value FROM checkpoint_fixture').pluck().get(), 42);
});

test('production coordinator freezes backlog on busy and clears both reasons in one valid sample', async () => {
  let now = 0;
  const pragmas = [];
  const results = [sample(120, 10), null, null, null, sample(-1, -1, 1), sample(4, 4)];
  const service = createCheckpointService({
    store: {
      checkpointWorkerEnabled: true,
      db: { pragma(command) { if (command === 'page_size') return 4096; pragmas.push(command); } },
    },
    dbPath: path.join(tmpdir(), 'unused-checkpoint-fixture.db'),
    options: { highFrames: 100, lowFrames: 50 },
    clock: () => now,
    createClient: options => {
      assert.equal(options.waitForExit, true);
      return { run: async () => results.shift(), close() {} };
    },
  });
  for (let i = 0; i < 5; i++) {
    await service.request();
    now += 60_000;
  }
  assert.equal(service.snapshot().worker_failure, true);
  assert.equal(service.snapshot().backlog, true);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000']);
  await service.request();
  assert.equal(service.snapshot().worker_failure, false);
  assert.equal(service.snapshot().backlog, false);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000', 'wal_autocheckpoint = 0']);
  await service.close();
});

function coordinatorFixture(t, { results = [], highFrames = 100, lowFrames } = {}) {
  let now = 0;
  let walBytes = 0;
  let freeBytes = 2 * 1024 ** 3;
  const pragmas = [];
  const warnings = [];
  const transitions = [];
  const workerRequests = [];
  const service = createCheckpointService({
    store: {
      checkpointWorkerEnabled: true,
      db: { pragma(command) { if (command === 'page_size') return 4096; pragmas.push(command); } },
    },
    dbPath: path.join(tmpdir(), 'checkpoint-coordinator.db'),
    options: { highFrames, lowFrames },
    clock: () => now,
    readStat: async () => ({ size: walBytes }),
    readStatfs: async () => ({ bavail: freeBytes / 4096, bsize: 4096 }),
    createClient: () => ({
      async run() { workerRequests.push(now); return results.shift() ?? null; },
      close() {},
    }),
    onEvent(event, details) {
      if (event === 'warning') warnings.push(details);
      if (event === 'transition') transitions.push(details);
    },
  });
  t.after(() => service.close());
  return {
    service, pragmas, warnings, transitions, workerRequests,
    setDisk: (size, free = freeBytes) => { walBytes = size; freeBytes = free; },
    tick: async time => { now = time; await service.request(); },
  };
}

test('backlog can hand off to WAL reuse fallback without changing the main pragma', async t => {
  const { tick, pragmas, transitions } = coordinatorFixture(t, {
    results: [sample(398, 298), sample(400, 400), sample(99, 99)],
  });
  await tick(0);
  await tick(5_000);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000']);
  assert.deepEqual(transitions, [
    { auto_checkpoint: 1000, backlog: true, worker_failure: false, wal_not_reused: false },
    { auto_checkpoint: 1000, backlog: false, worker_failure: false, wal_not_reused: true },
  ]);
  await tick(10_000);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000', 'wal_autocheckpoint = 0']);
});

test('WAL reuse fallback compares valid samples and persists until below the high watermark', () => {
  const state = new CheckpointFallback(16_288, 8_144);
  state.recordFrames(sample(160_000, 160_000), 0);
  assert.equal(threshold(state), 0);
  state.recordFrames(sample(150_000, 150_000), 5_000);
  assert.equal(threshold(state), 0);
  state.recordFrames(sample(150_000, 150_000), 10_000);
  assert.equal(threshold(state), 1000);
  for (const [index, value] of [sample(0, 0, 1), sample(-1, 0), sample(0, -1)].entries()) {
    assert.equal(state.recordFrames(value, 11_000 + index), false);
    assert.equal(state.previous.log, 150_000);
    assert.equal(threshold(state), 1000);
  }
  state.recordFrames(sample(140_000, 140_000), 15_000);
  assert.equal(threshold(state), 1000);
  state.recordFrames(sample(16_288, 16_288), 20_000);
  assert.equal(threshold(state), 1000);
  state.recordFrames(sample(14_000, 14_000), 25_000);
  assert.equal(threshold(state), 0);
});

for (const first of ['worker', 'WAL reuse']) {
  test(`auto-checkpoint stays on when ${first} recovers ahead of the other cause`, () => {
    const state = new CheckpointFallback(100, 50);
    state.recordFrames(sample(398, 398), 0);
    state.recordFrames(sample(399, 399), 2_500);
    assert.equal(threshold(state), 0);
    state.recordFrames(sample(400, 400), 5_000);
    for (let i = 0; i < 3; i++) state.recordFailure();
    assert.equal(state.snapshot().wal_not_reused, true);
    const clearWorker = () => state.recordWorkerSuccess();
    const clearWal = () => state.recordFrames(sample(99, 99), 10_000);
    if (first === 'worker') clearWorker();
    else clearWal();
    assert.equal(threshold(state), 1000);
    if (first === 'worker') clearWal();
    else clearWorker();
    assert.equal(threshold(state), 0);
  });
}

test('oversized WAL alert requires a continuous minute and repeats at most every ten minutes without worker samples', async t => {
  const { service, setDisk, tick, warnings } = coordinatorFixture(t);
  const overLimit = 256 * 1024 ** 2 + 1;
  setDisk(overLimit);
  await tick(0);
  await tick(59_999);
  assert.equal(warnings.length, 0);
  setDisk(overLimit - 1);
  await tick(60_000);
  setDisk(overLimit);
  await tick(65_000);
  await tick(124_999);
  assert.equal(warnings.length, 0);
  await tick(125_000);
  assert.equal(service.snapshot().last_checkpoint, null);
  assert.equal(service.snapshot().worker_failure, true);
  assert.deepEqual(warnings, [{ wal_bytes: overLimit, free_bytes: 2 * 1024 ** 3, stalled_ms: 0 }]);
  await tick(724_999);
  assert.equal(warnings.length, 1);
  await tick(725_000);
  assert.equal(warnings.length, 2);
});

test('low disk space alerts immediately even when the WAL is below its size threshold', async t => {
  const { setDisk, tick, warnings } = coordinatorFixture(t);
  const gibibyte = 1024 ** 3;
  setDisk(4096, gibibyte);
  await tick(0);
  assert.equal(warnings.length, 0);
  setDisk(4096, gibibyte - 4096);
  await tick(5_000);
  const warning = { wal_bytes: 4096, free_bytes: gibibyte - 4096, stalled_ms: 0 };
  assert.deepEqual(warnings, [warning]);
  await tick(604_999);
  assert.equal(warnings.length, 1);
  await tick(605_000);
  assert.deepEqual(warnings, [warning, warning]);
});

test('stalled backfill keeps its five-minute threshold and one-minute alert interval', async t => {
  const unchanged = sample(16, 0);
  const { tick, warnings } = coordinatorFixture(t, { results: Array(73).fill(unchanged) });
  for (let time = 0; time < 295_000; time += 5_000) await tick(time);
  await tick(299_999);
  assert.equal(warnings.length, 0);
  await tick(300_000);
  assert.deepEqual(warnings.map(warning => warning.stalled_ms), [300_000]);
  for (let time = 305_000; time < 355_000; time += 5_000) await tick(time);
  await tick(359_999);
  assert.equal(warnings.length, 1);
  await tick(360_000);
  assert.equal(warnings.length, 2);
});

test('stalled partial backfill below the high watermark leaves auto-checkpoint off', () => {
  const state = new CheckpointFallback(100, 50);
  for (const now of [0, 5_000, 10_000]) state.recordFrames(sample(99, 40), now);
  assert.equal(state.snapshot().backlog, false);
  assert.equal(threshold(state), 0);
});

test('WAL reuse fallback emits its own entry and exit transitions', async t => {
  const { tick, transitions } = coordinatorFixture(t, {
    results: [sample(399, 399), sample(400, 400), sample(99, 99)],
  });
  for (const now of [0, 5_000, 10_000]) await tick(now);
  assert.deepEqual(transitions, [
    { auto_checkpoint: 1000, worker_failure: false, backlog: false, wal_not_reused: true },
    { auto_checkpoint: 0, worker_failure: false, backlog: false, wal_not_reused: false },
  ]);
});

test('worker retry backoff doubles to a one-minute cap', async t => {
  const { tick, workerRequests } = coordinatorFixture(t);
  let retryAt = 0;
  const expected = [retryAt];
  await tick(retryAt);
  for (const delay of [5, 10, 20, 40, 60, 60]) {
    retryAt += delay * 1000;
    await tick(retryAt - 1);
    assert.deepEqual(workerRequests, expected);
    await tick(retryAt);
    expected.push(retryAt);
    assert.deepEqual(workerRequests, expected);
  }
});

test('a configured low watermark at or above the high watermark uses half the high watermark', async t => {
  const { tick, pragmas } = coordinatorFixture(t, {
    lowFrames: 100,
    results: [sample(120, 20), sample(120, 69), sample(120, 71)],
  });
  await tick(0);
  await tick(5_000);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000']);
  await tick(10_000);
  assert.deepEqual(pragmas, ['wal_autocheckpoint = 1000', 'wal_autocheckpoint = 0']);
});

test('checkpoint worker backfills while an older read snapshot stays open', { timeout: 8_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dashboard-checkpoint-reader-'));
  const dbPath = path.join(dir, 'dashboard.db');
  const store = new Store(dbPath);
  const service = createCheckpointService({ store, dbPath });
  let reader;
  t.after(async () => {
    reader?.close();
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.db.exec('CREATE TABLE checkpoint_fixture (value); INSERT INTO checkpoint_fixture VALUES (1)');
  reader = openDashboardDatabase(dbPath, { readonly: true, fileMustExist: true });
  reader.exec('BEGIN');
  const read = reader.prepare('SELECT value FROM checkpoint_fixture').pluck();
  assert.equal(read.get(), 1);
  store.db.exec('UPDATE checkpoint_fixture SET value = 2');

  await service.request();
  const result = service.snapshot().last_checkpoint;
  assert.equal(result.busy, 0);
  assert.ok(result.checkpointed > 0 && result.checkpointed < result.log, JSON.stringify(result));
  assert.equal(read.get(), 1);
  assert.equal(reader.inTransaction, true);
});
