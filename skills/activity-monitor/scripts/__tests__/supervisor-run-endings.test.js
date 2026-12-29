import test from 'node:test';
import assert from 'node:assert/strict';
import { launcherProcess } from '../../../../cli/lib/launcher-process.js';
import { runEndingFixture } from './helpers/run-ending-fixture.js';

// Integration boundary: real reconciliation and Store transactions with injected
// scene observations and clock. Run for run-ending/occupancy wiring changes;
// skip unrelated UI. Official runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR.
// Fixture owns its root and memory SQLite, creates no tmux/runtime/network or
// subprocesses, and closes/removes its resources through test teardown.
test('first reconciliation after restart records each missing run exactly once without a file cache', async t => {
  const f = await runEndingFixture(t); await f.add(); await f.write('origin'); f.context.scenes = [];
  f.now += 31000; await f.step();
  assert.deepEqual(f.records().map(row => row.sessionGroup), ['origin', 'test:a']);
  assert.ok(f.records().every(row => row.reason === 'unexpected' && row.continuationPending === 1));
  assert.equal(f.db.prepare('SELECT count(*) n FROM control_queue').get().n, 0);
  const writes = f.db.prepare('SELECT total_changes() n').get().n;
  const reads = f.fileReads.length, fresh = f.identityReads.length;
  for (let i = 0; i < 3; i++) await f.step();
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n, writes);
  assert.equal(f.fileReads.length, reads + 3, 'absent Origin is reread, held ordinary group is no longer a candidate');
  assert.equal(f.identityReads.length, fresh);
  f.restart(); await f.step(); assert.equal(f.records().length, 2);
});

test('an identity read exception never becomes evidence that a running slot is absent', async t => {
  const f = await runEndingFixture(t); await f.add(); f.now += 31000;
  let reads = 0;
  f.service.readIdentity = () => { reads++; throw Object.assign(new Error('tmux timed out'), { code: 'TMUX_TIMEOUT' }); };
  await f.step(); await f.step(60000);
  assert.ok(reads > 0); assert.equal(f.records().length, 0);
  assert.equal(f.slots().length, 1); assert.equal(f.slots()[0].state, 'running');
  assert.equal(f.failures().length, 0);
});

test('ten-minute launch reservations expire when tmux confirms the session is absent', async t => {
  const f = await runEndingFixture(t);
  f.context.scenes = [];
  const status = launcherProcess.status;
  t.mock.method(launcherProcess, 'status', record => record.sessionGroup === 'test:a' ? 'alive' : status(record));
  const launcher = { bootId: 'test-boot', pid: 42, startedAt: '100' };
  const options = { launcher, launchConfig: { runtime: 'claude', mode: 'default' } };
  assert.equal(f.store.takeSlot('test:a', { ...options, runId: 'group-launch', k: 1 }).taken, true);
  assert.equal(f.store.claimOriginRun({ launchConfig: options.launchConfig, runId: 'origin-launch' }).taken, true);
  const runs = () => f.store.listSessionRuns().map(row => row.runId).sort();
  const expectedRuns = ['group-launch', 'origin-launch'];
  assert.deepEqual(runs(), expectedRuns);
  const emptyIdentity = f.store.listSessionRuns().find(row => row.sessionGroup === 'origin');
  assert.deepEqual([emptyIdentity.bootId, emptyIdentity.pid, emptyIdentity.startedAt], [null, null, null]);

  await f.step(599_000);
  assert.deepEqual(runs(), expectedRuns);
  assert.deepEqual(f.alerts, []);

  f.service.readIdentity = () => { throw new Error('tmux timed out'); };
  await f.step(1_000);
  assert.deepEqual(runs(), expectedRuns);
  assert.deepEqual(f.alerts, []);

  f.service.readIdentity = f.deps.readIdentity;
  await f.step();
  assert.deepEqual(runs(), [], 'ten-minute reservations with alive or unknown launcher status are reclaimed');
  const expires = f.alerts.map(({ event, session_group, run_id, age_ms, launcher_status }) =>
    [event, session_group, run_id, age_ms, launcher_status]).sort();
  assert.deepEqual(expires, [
    ['launch_reservation_expired', 'origin', 'origin-launch', 600_000, 'unknown'],
    ['launch_reservation_expired', 'test:a', 'group-launch', 600_000, 'alive'],
  ]);
  await f.step();
  assert.equal(f.alerts.length, 2);

  assert.equal(f.store.takeSlot('test:b', { ...options, runId: 'racing-launch', k: 1 }).taken, true);
  const [racingRun] = f.store.listSessionRuns();
  const replacementPid = launcher.pid + 1;
  // Use a group with no prior alert so throttling cannot mask a premature notification.
  // Change the launcher after pruning snapshots the row, keeping its run ID and age.
  f.service.readIdentity = group => {
    if (group === 'test:b') {
      f.db.prepare('UPDATE slot_occupancy SET launcher_pid=? WHERE session_group=?')
        .run(replacementPid, group);
    }
    return f.deps.readIdentity(group);
  };
  await f.step(600_000);
  assert.deepEqual(f.store.listSessionRuns(), [{ ...racingRun, pid: replacementPid }]);
  assert.deepEqual(f.alerts.slice(2).map(event => event.event), [],
    'an expired reservation that survives the conditional delete must not trigger an alert');
});
