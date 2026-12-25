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
    assert.deepEqual(state.snapshot(), { auto_checkpoint: 1000, worker_failure: true, backlog: true });

    const clearWorker = () => state.recordWorkerSuccess();
    const clearBacklog = () => state.recordFrames(sample(90, 41), 5_000);
    assert.equal(state.recordFrames(sample(-1, -1, 1), 1), false);
    assert.equal(state.recordFrames(sample(-1, -1), 2), false);
    if (first === 'worker') clearWorker();
    else clearBacklog();
    assert.deepEqual(state.snapshot(), {
      auto_checkpoint: 1000, worker_failure: first === 'backlog', backlog: first === 'worker',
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
