// Covers the Router's launch reservation, the group configuration write and
// restart decision, and Supervisor reclamation and group deletion admission.
// Run when changing router activation or scheduling, C4 run records, group
// config writes or observations, launcher identity, or Supervisor run endings
// or deletion admission. Skip for unrelated presentation and documentation changes.
// Run only as a dedicated test system user separate from the live instance's
// user, with private HOME, ZYLOS_DIR, PM2_HOME, a short TMPDIR, a test database,
// and TZ=Asia/Singapore. Use test resources exclusively. The fixtures use an
// in-memory session scene and never start tmux.
// Test teardown stops the Router and reaps the child processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { routerFixture, deferred, flush } from '../skills/comm-bridge/scripts/__tests__/helpers/router-fixture.js';
import { createConfigHandler } from '../skills/comm-bridge/scripts/c4-config-handler.js';
import { SupervisorAdmission } from '../skills/activity-monitor/scripts/supervisor-admission.js';
import { SupervisorRunEndings } from '../skills/activity-monitor/scripts/supervisor-run-endings.js';
import { launcherProcess } from '../cli/lib/launcher-process.js';

const group = 'telegram';
const oldConfig = { runtime: 'claude', mode: 'default' };
const origin = 'origin';

function commands(f, mode, sessionGroup, observeRunning = f.deps.readLiveIdentity) {
  const restarts = [];
  const handle = createConfigHandler({
    store: f.db, readSessionMode: () => mode,
    observeRunning: async (request) => {
      const live = await observeRunning(request.sessionGroup);
      return live.present ? { ...live, hasProcess: true, identityVerified: true } : { hasProcess: false };
    },
    restart: target => { restarts.push(target); return { status: 'accepted' }; },
    guard: () => {},
  });
  const read = () => f.db.getSessionRuntimeConfig({ sessionGroup });
  return { restarts, read, set: (runtime = 'codex') => handle('runtime', { action: 'set', sessionGroup, runtime, yes: true }) };
}

async function pauseLaunch(f) {
  const release = deferred();
  let entered;
  const real = f.deps.session.launch;
  f.deps.session.launch = async input => {
    entered = input;
    await release.promise;
    await real(input);
  };
  const router = f.create();
  await router.initialize();
  for (let i = 0; i < 8 && !entered; i++) {
    router.tick();
    await flush();
    if (i === 2) f.advance(5000);
  }
  if (!entered) release.resolve();
  assert.ok(entered, 'Router reached the launch boundary');
  return { input: entered, release: release.resolve };
}

for (const { name, mode, scope, continuation } of [
  { name: 'new message', mode: 'multi', scope: group },
  { name: 'continuation', mode: 'multi', scope: group, continuation: true },
  { name: 'native single Origin', mode: 'single', scope: origin },
  { name: 'multi Origin', mode: 'multi', scope: origin },
]) {
  test(name + ' rejects group switching after the last configuration read', { timeout: 5000 }, async t => {
    const f = routerFixture(t, { mode });
    if (scope !== origin) {
      f.put(origin);
      if (continuation) {
        prepareContinuation(f);
      } else f.add(group);
    } else f.add('system');
    const paused = await pauseLaunch(f);
    try {
      assert.equal(paused.input.sessionGroup, scope);
      assert.deepEqual(paused.input.launchConfig, oldConfig);
      const { set, read, restarts } = commands(f, mode, scope);
      await assert.rejects(set(), { code: 'SESSION_STARTING', reason: 'starting' });
      assert.deepEqual(read(), { mode: 'inherit' });
      assert.deepEqual(restarts, []);
    } finally {
      paused.release();
      await f.router.idle();
    }
  });
}

function prepareContinuation(f) {
  const row = f.add(group);
  f.sqlite.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(row.id);
  f.db.recordRunEnd(group, { runId: 'prior-run', reason: 'unexpected' });
}

function deleteRequest() {
  return { version: 1, type: 'delete_group', requestId: 'request-delete', sessionGroup: group,
    actor: 'fixture', preview: { messages: 0 }, cutoffId: 0 };
}

function deletion(f) {
  const admission = new SupervisorAdmission({
    db: f.db, store: { read: () => [], write: () => {} }, readMode: () => ({ mode: 'multi' }),
    readRun: () => null, now: f.now,
  });
  admission.openEntry();
  return () => admission.handle(deleteRequest());
}

test('deletion before tmux creation refuses admission and preserves the continuation reservation', { timeout: 5000 }, async t => {
  const f = routerFixture(t);
  f.put(origin);
  prepareContinuation(f);
  const paused = await pauseLaunch(f);
  try {
    const reply = await deletion(f)();
    assert.equal(reply.reason, 'identity_unavailable');
    assert.equal(f.db.getGroupDeletionAudit(deleteRequest().requestId), null);
    assert.equal(f.db.getDrainFence(group), null);
    assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === group)?.runId, paused.input.runId);
  } finally {
    paused.release();
    await f.router.idle();
  }
});

test('a deletion fence prevents taking a slot in the write transaction', async t => {
  const f = routerFixture(t);
  assert.equal((await deletion(f)()).result, 'accepted');
  assert.deepEqual(f.db.takeSlot(group, { runId: 'competing', k: 1 }), { taken: false, reason: 'fenced' });
  assert.deepEqual(f.db.listSlotOccupancy(), []);
});

test('deletion admission still succeeds with no reservation', async t => {
  const f = routerFixture(t);
  assert.equal((await deletion(f)()).result, 'accepted');
  assert.equal(f.db.getDrainFence(group)?.reason, 'delete');
});

test('Supervisor preserves a dead launcher during its grace period, then deletion can retry', { timeout: 5000 }, async t => {
  const f = routerFixture(t);
  f.add(group);
  const change = commands(f, 'multi', group);
  const child = spawn(process.execPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  await once(child, 'message');
  const fields = { launcher: launcherProcess.identity(child.pid), launchConfig: oldConfig, runtimeSource: 'default' };
  assert.ok(fields.launcher);
  const supported = typeof f.db.listSessionRuns === 'function';
  f.db.takeSlot(group, { runId: 'orphan', k: 1, ...(supported && fields) });
  const endings = new SupervisorRunEndings({ db: f.db, now: f.now, readIdentity: () => ({ present: false }) });
  const context = { configuration: { mode: 'multi' }, scenes: [] };
  f.advance(31_000);
  await endings.prune(context);
  assert.equal(f.db.listSlotOccupancy().length, 1, 'a live launcher protects an old, absent session');
  await assert.rejects(change.set(), { code: 'SESSION_STARTING', reason: 'starting' });
  child.kill('SIGKILL');
  await exited;
  await endings.prune(context);
  f.advance(29_999);
  await endings.prune(context);
  assert.equal(f.db.listSlotOccupancy().length, 1, 'record still exists during the death grace period');
  assert.equal((await deletion(f)()).reason, 'identity_unavailable');
  f.advance(1001);
  await endings.prune(context);
  assert.equal(f.db.listSlotOccupancy().length, 0);
  assert.equal((await change.set()).data.changed, true);
  assert.equal((await deletion(f)()).result, 'accepted');
});

function reserve(f, scope, runId, launchConfig = oldConfig) {
  const newApi = typeof f.db.listSessionRuns === 'function';
  const options = { runId, launcher: launcherProcess.identity(), launchConfig, runtimeSource: 'default' };
  if (scope === origin) return f.db.claimOriginRun?.(options);
  return f.db.takeSlot(scope, { k: 3, ...(newApi ? options : { runId }) });
}

test('READY observed before settlement is still starting', async t => {
  const f = routerFixture(t);
  const scope = f.add(group).session_group ?? group;
  reserve(f, scope, 'starting');
  const live = f.put(scope, { runId: 'starting', ready: true });
  const { set, read, restarts } = commands(f, 'multi', scope, () => live);
  await assert.rejects(set(), { code: 'SESSION_STARTING', reason: 'starting' });
  assert.deepEqual(read(), { mode: 'inherit' });
  assert.deepEqual(restarts, []);
});

test('a run which settles after a not-ready observation remains outside that restart request', async t => {
  const f = routerFixture(t);
  f.add(group);
  reserve(f, group, 'starting');
  const { set, read, restarts } = commands(f, 'multi', group, () => {
    f.db.settleRun?.(group, 'starting');
    return f.identity(group, { runId: 'starting', ready: false });
  });
  await assert.rejects(set(), { code: 'SESSION_STARTING' });
  assert.deepEqual(read(), { mode: 'inherit' });
  assert.deepEqual(restarts, []);
});

test('a ready confirmed run is restarted with exactly the observed identity', async t => {
  const f = routerFixture(t);
  f.add(group);
  reserve(f, group, 'ready');
  f.db.settleRun?.(group, 'ready');
  f.put(group, { runId: 'ready' });
  const { set, read, restarts } = commands(f, 'multi', group);
  const result = await set();
  assert.deepEqual(result.data.restart, { status: 'accepted' });
  assert.deepEqual(read(), { mode: 'override', runtime: 'codex' });
  assert.deepEqual(restarts, [{ sessionGroup: group, runId: 'ready' }]);
});

test('a reservation that disappears before the write does not generate a restart', async t => {
  const f = routerFixture(t);
  f.add(group);
  const { prior } = reserve(f, group, 'failed');
  const { set, read, restarts } = commands(f, 'multi', group, () => {
    f.db.releaseSlot(group, { runId: 'failed', prior });
    return f.identity(group, { runId: 'failed', ready: false });
  });
  const result = await set();
  assert.equal(result.data.changed, true);
  assert.deepEqual(read(), { mode: 'override', runtime: 'codex' });
  assert.deepEqual(restarts, []);
});

test('late adoption cannot replace another launcher’s reservation', t => {
  const f = routerFixture(t);
  assert.equal(reserve(f, group, 'current').taken, true);
  assert.deepEqual(f.db.adoptSlot(group, { runId: 'late' }), { adopted: false, reason: 'launching' });
  assert.equal(f.db.listSlotOccupancy()[0].runId, 'current');
});

test('late end or cleanup of an older slot leaves the current ordinary run', t => {
  const f = routerFixture(t);
  assert.equal(reserve(f, group, 'current').taken, true);
  f.db.recordRunEnd(group, { runId: 'old', reason: 'unexpected' });
  f.db.pruneSlots({ orphans: [{ runId: 'old', sessionGroup: group }], minAgeSeconds: 0 });
  assert.equal(f.db.listSlotOccupancy()[0].runId, 'current');
});

test('replacement already settled after observation requires fresh confirmation scope', async t => {
  const f = routerFixture(t);
  f.add(group);
  let first = true;
  const { set, read, restarts } = commands(f, 'multi', group, () => {
    if (first) {
      first = false;
      reserve(f, group, 'replacement');
      f.db.settleRun?.(group, 'replacement');
      f.put(group, { runId: 'replacement' });
      return { present: false };
    }
    return f.scene.get(group);
  });
  await assert.rejects(set(), { code: 'SESSION_STARTING', reason: 'scope_changed' });
  assert.deepEqual(read(), { mode: 'inherit' });
  assert.deepEqual(restarts, []);
  assert.equal((await set()).data.changed, true);
  assert.deepEqual(restarts, [{ sessionGroup: group, runId: 'replacement' }]);
});

test('an active launch provision allows a same-value pin', async t => {
  const f = routerFixture(t);
  f.add(group);
  reserve(f, group, 'current');
  const { set, read, restarts } = commands(f, 'multi', group);
  assert.equal((await set('claude')).data.changed, true);
  assert.deepEqual(read(), { mode: 'override', runtime: 'claude' });
  assert.deepEqual(restarts, []);
});

test('a settled run can need a restart even when the stored override is already effective', async t => {
  const f = routerFixture(t);
  f.add(group);
  f.db.setSessionRuntimeConfig({ sessionGroup: group, runtime: 'codex' });
  reserve(f, group, 'same-value');
  f.db.settleRun?.(group, 'same-value');
  f.put(group, { runId: 'same-value' });
  const { restarts, read } = commands(f, 'multi', group);
  const handle = createConfigHandler({
    store: f.db, readSessionMode: () => 'multi', guard: () => {},
    observeRunning: async () => ({ ...f.scene.get(group), hasProcess: true, identityVerified: true }),
    restart: target => { restarts.push(target); return { status: 'accepted' }; },
  });
  // Saving a model for a runtime other than the per-group override changes a
  // stored row, and leaves the running configuration out of date.
  const result = await handle('model', { action: 'set', sessionGroup: group, runtime: 'claude',
    model: 'fixture', effort: 'medium', yes: true });
  assert.equal(result.data.changed, true);
  assert.deepEqual(read(), { mode: 'override', runtime: 'codex' });
  assert.deepEqual(restarts, [{ sessionGroup: group, runId: 'same-value' }]);
});

test('stopped group runtime switching still updates the override without restarting', async t => {
  const f = routerFixture(t);
  f.add(group);
  const { set, read, restarts } = commands(f, 'multi', group);
  assert.equal((await set()).data.changed, true);
  assert.deepEqual(read(), { mode: 'override', runtime: 'codex' });
  assert.deepEqual(restarts, []);
});

function afterFirstRead(f, scope, after) {
  const method = typeof f.db.readSessionLaunchConfig === 'function' ? 'readSessionLaunchConfig' : 'resolveSessionLaunchConfig';
  const original = f.db[method];
  let reads = 0;
  f.db[method] = input => {
    const value = original(input);
    if (input.sessionGroup === scope && ++reads === 1) after();
    return value;
  };
  return () => reads;
}

async function beginWithChangedConfig(f, scope) {
  if (scope === origin) f.add('system');
  await f.create().initialize();
  await f.rounds(2);
  if (scope === origin) f.advance(5000);
  await f.rounds(6);
  return f.calls.filter(([type]) => type === 'launch').map(([, launch]) => launch);
}

test('Origin starts with the configuration committed after the first read', async t => {
  const f = routerFixture(t, { mode: 'single' });
  afterFirstRead(f, origin, () => {
    assert.equal(f.db.setSessionRuntimeConfig({ sessionGroup: origin, runtime: 'codex' }).changed, true);
  });
  const launches = await beginWithChangedConfig(f, origin);
  assert.deepEqual(launches.map(launch => launch.launchConfig), [{ runtime: 'codex', mode: 'default' }],
    'the launch entry point must only receive the newly committed configuration');
});

for (const scope of [group, origin]) {
  test('a replacement Router settles a ready ' + scope + ' run then Supervisor prunes it', async t => {
    const f = routerFixture(t);
    if (scope !== origin) f.put(origin);
    reserve(f, scope, 'ready');
    f.put(scope, { runId: 'ready' });
    await f.create().initialize();
    await f.rounds(2);
    const record = f.db.listSessionRuns?.().find(row => row.sessionGroup === scope);
    assert.equal(record?.phase, 'settled');
    assert.equal(record.runId, 'ready');
    f.scene.delete(scope);
    f.advance(31_000);
    const endings = new SupervisorRunEndings({ db: f.db, now: f.now, readIdentity: f.deps.readLiveIdentity });
    await endings.prune({ configuration: { mode: 'multi' }, scenes: [] });
    assert.equal(f.db.listSessionRuns().some(row => row.sessionGroup === scope), false);
  });
}

test('a Router with an older observation does not start a second Origin', async t => {
  const f = routerFixture(t);
  afterFirstRead(f, origin, () => {
    reserve(f, origin, 'first');
    f.db.settleRun?.(origin, 'first');
    f.put(origin, { runId: 'first' });
  });
  const launches = await beginWithChangedConfig(f, origin);
  assert.deepEqual(launches, []);
  const { set, restarts } = commands(f, 'multi', origin);
  await set();
  assert.deepEqual(restarts, [{ sessionGroup: origin, runId: 'first' }]);
  if (f.db.listSessionRuns) {
    assert.equal(f.db.listSessionRuns().find(row => row.sessionGroup === origin)?.runId, 'first');
  }
});

test('late Origin end and prune preserve the replacement identity', t => {
  const f = routerFixture(t);
  reserve(f, origin, 'new');
  f.db.recordRunEnd(origin, { runId: 'old', reason: 'unexpected' });
  const runs = f.db.listSessionRuns?.() ?? [];
  assert.equal(runs.find(row => row.sessionGroup === origin)?.runId, 'new');
  f.db.pruneSlots({ orphans: [{ sessionGroup: origin, runId: 'old' }], minAgeSeconds: 0 });
  assert.equal(f.db.listSessionRuns()[0].runId, 'new');
});

for (const scope of [group, origin]) {
  test('same-value pin makes the Router retry launch preparation for ' + scope, async t => {
    const f = routerFixture(t);
    if (scope !== origin) { f.put(origin); f.add(group); }
    const getReads = afterFirstRead(f, scope, () => f.db.setSessionRuntimeConfig({ sessionGroup: scope, runtime: 'claude' }));
    const launch = f.deps.session.launch;
    let readsAtLaunch;
    f.deps.session.launch = input => {
      readsAtLaunch = getReads();
      return launch(input);
    };
    const launches = await beginWithChangedConfig(f, scope);
    assert.deepEqual(launches.map(input => input.launchConfig), [oldConfig], 'the launch entry point must receive one complete configuration');
    assert.ok(readsAtLaunch >= 3, 'Router must abandon the first configuration read and prepare a fresh launch');
    assert.equal(f.db.getSessionRuntimeConfig({ sessionGroup: scope }).mode, 'override');
  });
}

for (const failure of ['NAME_CONFLICT', 'HOOK_REJECTED']) {
  test(failure + ' releases a launch which previously blocked switching', async t => {
    const f = routerFixture(t);
    f.put(origin);
    f.add(group);
    const launch = f.deps.session.launch;
    f.deps.session.launch = async () => { throw Object.assign(new Error('fixture'), { code: failure }); };
    const paused = await pauseLaunch(f);
    const { set, read, restarts } = commands(f, 'multi', group);
    try {
      await assert.rejects(set(), { code: 'SESSION_STARTING', reason: 'starting' });
      assert.deepEqual(read(), { mode: 'inherit' });
    } finally {
      paused.release();
      await f.router.idle();
    }
    assert.equal((await set()).data.changed, true);
    assert.deepEqual(restarts, []);
    f.deps.session.launch = launch;
    f.advance(121_000);
    await f.rounds(8);
    assert.equal(f.scene.get(group)?.launchConfig.runtime, 'codex');
  });
}

test('Supervisor prunes an absent settled run while the same launcher still protects an unsettled run', async t => {
  const f = routerFixture(t);
  f.add(group);
  reserve(f, group, 'settled');
  reserve(f, origin, 'launching');
  f.db.settleRun?.(group, 'settled');
  f.advance(31_000);
  const endings = new SupervisorRunEndings({ db: f.db, now: f.now, readIdentity: f.deps.readLiveIdentity });
  await endings.prune({ configuration: { mode: 'multi' }, scenes: [] });
  const activeOrigin = commands(f, 'multi', origin);
  await assert.rejects(activeOrigin.set(), { code: 'SESSION_STARTING', reason: 'starting' });
  const absentGroup = commands(f, 'multi', group);
  assert.equal((await absentGroup.set()).data.changed, true);
  assert.deepEqual(absentGroup.restarts, []);
});

test('only one of two Router processes can claim Origin', { timeout: 8000 }, async t => {
  const f = routerFixture(t, { databaseFile: true });
  if (typeof f.db.claimOriginRun !== 'function') return t.skip('The Origin reservation is introduced in this change');
  const worker = fileURLToPath(new URL('./helpers/origin-run-claim-worker.js', import.meta.url));
  const children = ['first', 'second'].map(id => {
    const processHandle = spawn(process.execPath, [worker, f.filename, id], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(processHandle, 'exit');
    return { processHandle, exited, ready: once(processHandle, 'message') };
  });
  t.after(async () => {
    for (const { processHandle, exited } of children) {
      if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill('SIGKILL');
      await exited;
    }
  });
  for (const { ready } of children) {
    const [message] = await ready;
    assert.equal(message, 'ready');
  }
  const results = children.map(({ processHandle }) => once(processHandle, 'message'));
  for (const { processHandle } of children) processHandle.send('claim');
  const outcomes = (await Promise.all(results)).map(([outcome]) => outcome);
  assert.equal(outcomes.filter(outcome => outcome.taken).length, 1);
  assert.equal(f.db.listSessionRuns()[0]?.runId, outcomes.find(outcome => outcome.taken).runId);
});

test('prelaunch exception releases the reservation and allows a later launch', async t => {
  const f = routerFixture(t);
  f.add(group);
  f.put(origin);
  const change = commands(f, 'multi', group);
  const readIdentity = f.deps.readLiveIdentity;
  let blockingSwitch;
  f.deps.readLiveIdentity = async scope => {
    if (scope === group && !blockingSwitch && f.db.listSlotOccupancy().some(row => row.sessionGroup === group)) {
      blockingSwitch = change.set();
      await blockingSwitch.catch(() => {});
      throw new Error('prelaunch observation failed');
    }
    return readIdentity(scope);
  };
  await f.create().initialize();
  await f.rounds(2);
  assert.ok(blockingSwitch);
  await assert.rejects(blockingSwitch, { code: 'SESSION_STARTING', reason: 'starting' });
  f.deps.readLiveIdentity = readIdentity;
  const alternative = await change.set();
  assert.equal(alternative.data.changed, true);
  await f.rounds(6);
  assert.equal(f.scene.get(group)?.launchConfig.runtime, 'codex');
});

test('a group retries with new configuration when a switch commits before the slot is taken', async t => {
  const f = routerFixture(t);
  f.put(origin);
  f.add(group);
  afterFirstRead(f, group, () => {
    assert.equal(f.db.setSessionRuntimeConfig({ sessionGroup: group, runtime: 'codex' }).changed, true);
  });
  const launches = await beginWithChangedConfig(f, group);
  assert.deepEqual(launches.map(launch => launch.launchConfig), [{ runtime: 'codex', mode: 'default' }]);
});

test('early Origin return releases the claim after blocking a concurrent switch', async t => {
  const f = routerFixture(t, { mode: 'single' });
  f.add('system');
  const change = commands(f, 'single', origin);
  const read = f.deps.readLiveIdentity;
  let switching;
  f.deps.readLiveIdentity = async scope => {
    if (scope !== origin || switching) return read(scope);
    switching = change.set();
    await switching.catch(() => {});
    return f.identity(scope, { ready: false, runId: 'existing' });
  };
  await f.create().initialize();
  await f.rounds(2);
  f.advance(5000);
  await f.rounds(1);
  assert.ok(switching);
  await assert.rejects(switching, { code: 'SESSION_STARTING', reason: 'starting' });
  assert.deepEqual(f.calls.filter(([type]) => type === 'launch'), []);
  f.deps.readLiveIdentity = read;
  assert.equal((await change.set()).data.changed, true);
  await f.rounds(2);
  f.advance(5000);
  await f.rounds(5);
  assert.equal(f.scene.get(origin)?.launchConfig.runtime, 'codex');
});

test('a confirmed READY run replaced before the write requires a fresh restart target', async t => {
  const f = routerFixture(t);
  f.add(group);
  const { prior } = reserve(f, group, 'observed');
  f.db.settleRun?.(group, 'observed');
  const observed = f.put(group, { runId: 'observed' });
  let replace = true;
  const { set, read, restarts } = commands(f, 'multi', group, () => {
    if (!replace) return f.scene.get(group);
    replace = false;
    assert.equal(f.db.releaseSlot(group, { runId: 'observed', prior }).released, true);
    assert.equal(reserve(f, group, 'replacement').taken, true);
    f.db.settleRun?.(group, 'replacement');
    f.put(group, { runId: 'replacement' });
    return observed;
  });

  await assert.rejects(set(), { code: 'SESSION_STARTING', reason: 'scope_changed' });
  assert.deepEqual(read(), { mode: 'inherit' });
  assert.deepEqual(restarts, []);
  assert.equal((await set()).data.changed, true);
  assert.deepEqual(restarts, [{ sessionGroup: group, runId: 'replacement' }]);
});

test('a Router waits for the Origin reservation owner before any session is visible', async t => {
  const f = routerFixture(t, { mode: 'single' });
  const claim = reserve(f, origin, 'other-router');
  if (claim) assert.equal(claim.taken, true);
  assert.equal((await f.deps.readLiveIdentity(origin)).present, false);

  const launches = await beginWithChangedConfig(f, origin);
  assert.deepEqual(launches, [], 'only the reservation owner can start Origin');
  assert.equal(f.db.listSessionRuns().find(run => run.sessionGroup === origin)?.runId, 'other-router');
});
