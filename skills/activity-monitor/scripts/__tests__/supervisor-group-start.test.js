import test from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture } from '../../../comm-bridge/scripts/__tests__/helpers/router-fixture.js';
import { PRE_RECLAIM_CHECK_PROMPT } from '../reclaim-prompts.js';
import { SupervisorLifecycle } from '../supervisor-lifecycle.js';

// Integration boundary: real Router activation, lifecycle start admission and eviction,
// and Store occupancy/run-ending transactions. Run for group start, continuation or
// capacity eviction changes; skip unrelated adapters and UI. The official runner isolates
// HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR/TMUX_TMPDIR; memory SQLite and injected scene/stop
// I/O create no tmux/socket/process/network resources. Teardown is bound to the fixture.
async function fixture(t, { capacity = 2, groups = [] } = {}) {
  const f = routerFixture(t, { poolSize: () => capacity, storeDependencies: {
    checkCredentialOverride() {}, readCredentialMeta: () => ({ runtime: 'claude' }),
  } });
  f.put('origin');
  for (const [group, age] of groups) {
    f.put(group, { createdAt: Math.floor((f.now() - age) / 1000),
      lastActivityAt: f.now() - age, idleSince: f.now() - age, processRunning: true, state: 'idle' });
  }
  await f.create().initialize(); await f.rounds(3);
  f.lifecycle = new SupervisorLifecycle({ db: f.db,
    observeGroup: async group => {
      const live = f.scene.get(group);
      return live ? { ...live, sessionGroup: group, createdAt: live.createdAt * 1000 } : { present: false };
    },
    bindTarget: scene => ({ expectedRunId: scene.runId, tmuxTarget: { serverGeneration: 'private-server', sessionId: '$1', paneId: '%1' } }),
    prompts: { PRE_RECLAIM_CHECK_PROMPT },
    stop: async () => assert.fail('no group is stopped in this case'),
  }, { now: f.now });
  f.context = () => ({ configuration: { mode: 'multi', capacity }, transition: null, restartRequests: [],
    fences: f.db.listDrainFences(), scenes: [...f.scene].map(([sessionGroup, live]) =>
      ({ ...live, sessionGroup, createdAt: live.createdAt * 1000 })) });
  f.start = (sessionGroup, requestId = `start-${sessionGroup}`, config) =>
    f.lifecycle.requestStart({ version: 1, type: 'start_group', requestId, sessionGroup, ...config }, f.context());
  f.checks = () => f.sqlite.prepare('SELECT session_group FROM control_queue WHERE raw_content=? ORDER BY id').pluck().all(PRE_RECLAIM_CHECK_PROMPT);
  return f;
}

test('a requested start with a free slot is started by the Router without any message', async t => {
  const f = await fixture(t, { groups: [['test:busy', 600000]] });
  assert.deepEqual(await f.start('test:warm'), { ok: true, result: 'accepted' });
  assert.deepEqual(f.db.listRunEndings(['test:warm']).map(({ runId, reason, continuationPending }) => ({ runId, reason, continuationPending })),
    [{ runId: 'start-test:warm', reason: 'start', continuationPending: 1 }]);
  // The Router keeps its ordinary continuation backoff before the first start.
  await f.rounds(2);
  assert.equal(f.scene.has('test:warm'), false);
  f.advance(5000); await f.rounds(4);
  assert.equal(f.scene.has('test:warm'), true);
  const slot = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:warm');
  assert.equal(slot.state, 'running');
  assert.equal(f.db.listPendingContinuations().some(row => row.sessionGroup === 'test:warm'), false);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) FROM conversations WHERE session_group='test:warm'").pluck().get(), 0);
  assert.deepEqual(await f.start('test:warm', 'start-again'), { ok: true, result: 'already_running', runId: slot.runId });
});

test('a full pool with only exempt groups answers no_capacity and leaves no start mark', async t => {
  const f = await fixture(t, { groups: [['test:exempt', 900000], ['test:other', 900000]] });
  for (const row of f.db.listSlotOccupancy()) f.db.markSlotEvictExempt(row.sessionGroup, { runId: row.runId });
  assert.deepEqual(await f.start('test:new', 'full-pool', { runtime: 'codex' }), { ok: true, result: 'no_capacity' });
  assert.deepEqual(f.db.listOverridesForGroups(['test:new']), { runtime: [], model: [], credential: [], defaultCredentials: {} });
  assert.deepEqual(f.db.listRunEndings(['test:new']), []);
  assert.deepEqual(f.db.listPendingContinuations(), []);
  await f.lifecycle.checkEviction(f.context().scenes, f.context());
  assert.deepEqual(f.checks(), []);
});

test('a full pool with an idle candidate accepts the start and capacity eviction makes room', async t => {
  const f = await fixture(t, { groups: [['test:exempt', 900000], ['test:plain', 600000]] });
  const exempt = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:exempt');
  f.db.markSlotEvictExempt('test:exempt', { runId: exempt.runId });
  assert.deepEqual(await f.start('test:new'), { ok: true, result: 'accepted' });
  assert.deepEqual(f.db.listPendingContinuations().map(row => row.sessionGroup), ['test:new']);
  const context = f.context();
  assert.deepEqual(await f.lifecycle.checkEviction(context.scenes, context),
    { waiting: 1, free: 0, inflight: 0, need: 1, selected: 0, preparing: 1 });
  assert.deepEqual(f.checks(), ['test:plain']);
});

test('a group holding its own slot is accepted even when the pool is full', async t => {
  const f = await fixture(t, { groups: [['test:held', 900000], ['test:other', 900000]] });
  const held = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:held');
  f.db.recordRunEnd('test:held', { runId: held.runId, reason: 'model_config' });
  f.db.clearContinuation('test:held', { runId: 'someone-else' });
  f.scene.delete('test:held');
  f.db.markSlotEvictExempt('test:other', { runId: f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:other').runId });
  assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:held').state, 'held');
  assert.deepEqual(await f.start('test:held'), { ok: true, result: 'accepted' });
  // An existing ending keeps its run identity and reason; only the pending mark is set.
  assert.deepEqual(f.db.listRunEndings(['test:held']).map(({ runId, reason, continuationPending }) => ({ runId, reason, continuationPending })),
    [{ runId: held.runId, reason: 'model_config', continuationPending: 1 }]);
});

// Delivery note: an upgrade/unexpected continuation whose 120 s held slot expired now also
// counts as demand, so a full pool evicts an idle group for it instead of leaving it waiting.
test('a continuation without a slot counts as eviction demand after its held slot expires', async t => {
  const f = await fixture(t, { groups: [['test:upgraded', 900000], ['test:idle', 900000]] });
  const upgraded = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:upgraded');
  f.db.recordRunEnd('test:upgraded', { runId: upgraded.runId, reason: 'upgrade' });
  f.scene.delete('test:upgraded');
  f.put('test:late', { createdAt: Math.floor(f.now() / 1000), processRunning: true, state: 'busy' });
  f.db.adoptSlot('test:late', { runId: f.scene.get('test:late').runId });
  f.advance(121000);
  assert.deepEqual(f.db.listSlotOccupancy().map(row => row.sessionGroup), ['test:idle', 'test:late']);
  assert.deepEqual(f.db.listPendingContinuations().map(row => row.sessionGroup), ['test:upgraded']);
  const context = f.context();
  assert.equal((await f.lifecycle.checkEviction(context.scenes, context)).need, 1);
  assert.deepEqual(f.checks(), ['test:idle']);
});

test('start requests are rejected outside multi mode, during a transition and under a group fence', async t => {
  const f = await fixture(t, { groups: [['test:fenced', 900000]] });
  const request = group => ({ version: 1, type: 'start_group', requestId: 'start-x', sessionGroup: group });
  assert.deepEqual(await f.lifecycle.requestStart({ ...request('test:new'), runtime: 'codex' }, {
    ...f.context(), configuration: { mode: 'single', capacity: 2 },
  }), { ok: false, result: 'rejected', reason: 'not_multi' });
  assert.deepEqual(f.db.listOverridesForGroups(['test:new']), { runtime: [], model: [], credential: [], defaultCredentials: {} });
  const runId = f.db.listSlotOccupancy()[0].runId;
  f.db.setDrainFence('test:fenced', { reason: 'release', runId });
  f.scene.delete('test:fenced');
  assert.deepEqual(await f.start('test:fenced'), { ok: false, result: 'rejected', reason: 'fence_conflict' });
  f.db.setDrainFence('*');
  assert.deepEqual(await f.start('test:new'), { ok: false, result: 'rejected', reason: 'transition_open' });
  assert.deepEqual(f.db.listRunEndings(['test:new', 'test:fenced']), []);
});

test('conflicting starts preserve the accepted launch configuration while queued and running', async t => {
  const f = await fixture(t);
  const group = 'test:configured';
  const selected = { runtime: 'codex', model: 'example-model', effort: 'high' };
  const different = { ...selected, effort: 'low' };
  assert.equal((await f.start(group, 'first-start', selected)).result, 'accepted');
  assert.deepEqual(await f.start(group, 'queued-conflict', different),
    { ok: false, result: 'rejected', reason: 'start_config_conflict' });
  await f.rounds(2);
  f.advance(5000);
  await f.rounds(4);
  const live = f.scene.get(group);
  assert.ok(live);
  assert.deepEqual(await f.start(group, 'running-conflict', different),
    { ok: false, result: 'rejected', reason: 'start_config_conflict' });
  assert.deepEqual(await f.start(group, 'same-config', selected),
    { ok: true, result: 'already_running', runId: live.runId });
  assert.deepEqual(f.db.resolveSessionLaunchConfig({ sessionGroup: group, sessionMode: 'multi' }),
    { ...selected, mode: 'override' });
  assert.equal(f.calls.filter(([type, input]) => type === 'launch' && input.sessionGroup === group).length, 1);
});

test('start admission rejects invalid configuration and unavailable channels before writing', async t => {
  const f = await fixture(t);
  f.dependencies.validateComponent = name => name === 'test';
  f.dependencies.validateModel = () => false;
  for (const [group, config, reason] of [
    ['missing:new', { runtime: 'codex' }, 'SESSION_GROUP_INVALID'],
    ['test:new', { runtime: 'invalid' }, 'RUNTIME_UNSUPPORTED'],
    ['test:new', { model: 'example-model' }, 'MODEL_PAIR_REQUIRED'],
    ['test:new', { model: 'example-model', effort: 'invalid' }, 'MODEL_CONFIG_INVALID'],
  ]) {
    assert.deepEqual(await f.start(group, 'invalid-start', config), { ok: false, result: 'rejected', reason });
  }
  assert.deepEqual(f.db.listOverridesForGroups(['test:new', 'missing:new']), { runtime: [], model: [], credential: [], defaultCredentials: {} });
  assert.deepEqual(f.db.listPendingContinuations(), []);
});

// Run when start commits or Router slot acquisition changes. The injected slot
// call models a commit by the supervisor between the Router's read and claim.
test('inbound activation rechecks launch configuration after acquiring its slot', async t => {
  const f = await fixture(t);
  const group = 'test:race';
  const runtime = 'codex';
  const takeSlot = f.db.takeSlot;
  let committed = false;
  f.db.takeSlot = (sessionGroup, options) => {
    if (sessionGroup === group && !committed) {
      committed = true;
      const config = f.db.prepareGroupStart(group, { runtime });
      f.db.markGroupStart(group, { requestId: 'concurrent-start', config });
    }
    return takeSlot(sessionGroup, options);
  };
  f.add('test', { groupName: 'race' });
  await f.rounds(4);
  assert.equal(committed, true);
  const launches = f.calls.filter(([type, input]) => type === 'launch' && input.sessionGroup === group);
  assert.equal(launches.length, 1);
  assert.equal(launches[0][1].launchConfig.runtime, runtime);
});

test('a failed start marker rolls back both launch overrides', async t => {
  const f = await fixture(t);
  const group = 'test:rollback';
  f.sqlite.exec(`
    CREATE TRIGGER reject_start BEFORE INSERT ON run_endings
    BEGIN SELECT RAISE(ABORT, 'start marker unavailable'); END;
  `);
  const result = await f.start(group, 'failed-start', {
    runtime: 'codex', model: 'example-model', effort: 'high',
  });
  assert.deepEqual(result, { ok: false, result: 'rejected', reason: 'DB_WRITE_FAILED' });
  assert.deepEqual(f.db.listOverridesForGroups([group]), { runtime: [], model: [], credential: [], defaultCredentials: {} });
  assert.deepEqual(f.db.listRunEndings([group]), []);
});

test('requested start awaits model validation before checking session mode only for model or effort', async () => {
  const calls = [];
  const lifecycle = new SupervisorLifecycle({
    db: { async loadModelValidation() {
      calls.push('load');
      await Promise.resolve();
      calls.push('loaded');
    } },
  });
  const context = { get configuration() {
    calls.push('mode');
    return { mode: 'single' };
  } };
  for (const [pair, expected] of [
    [{ model: 'm' }, ['load', 'loaded', 'mode']],
    [{ effort: 'high' }, ['load', 'loaded', 'mode']],
    [{ runtime: 'claude' }, ['mode']],
  ]) {
    calls.length = 0;
    assert.deepEqual(await lifecycle.requestStart({ sessionGroup: 'origin', ...pair }, context),
      { ok: false, result: 'rejected', reason: 'not_multi' });
    assert.deepEqual(calls, expected);
  }
});

test('a credential-only request matches both the credential and runtime of the running snapshot', async t => {
  const group = 'test:running';
  const f = await fixture(t, { groups: [[group, 600000]] });
  const running = f.scene.get(group);
  running.launchConfig = { runtime: 'claude', mode: 'default', credential: 'fixture00001' };
  assert.equal((await f.start(group)).result, 'already_running');
  assert.equal((await f.start(group, 'other-credential', { credential: 'fixture00002' })).reason, 'start_config_conflict');
  assert.equal((await f.start(group, 'same-credential', { credential: 'fixture00001' })).result, 'already_running');
  running.launchConfig = { runtime: 'claude', mode: 'default' };
  f.add('test', { groupName: 'running' });
  f.db.setSessionRuntimeConfig({ sessionGroup: group, runtime: 'codex' });
  assert.equal((await f.start(group, 'other-engine', { credential: 'builtin' })).reason, 'start_config_conflict');
});

test('credential-only start refuses a different queued credential or a removed credential', async t => {
  const f = await fixture(t);
  const group = 'test:start-credential';
  assert.equal((await f.start(group, 'initial-credential', { credential: 'fixture00001' })).result, 'accepted');
  assert.equal((await f.start(group, 'different-credential', { credential: 'fixture00002' })).reason, 'start_config_conflict');
  assert.equal(f.db.listOverridesForGroups([group]).credential[0].credentialId, 'fixture00001');

  const request = 'removed-during-start';
  // The fixture clears the material at the mark boundary, after prepare returns.
  const mark = f.db.markGroupStart;
  f.db.markGroupStart = (name, options) => {
    const dependencies = f.dependencies;
    const readMeta = dependencies.readCredentialMeta;
    dependencies.readCredentialMeta = () => { throw Object.assign(new Error('Removed fixture'), { code: 'CREDENTIAL_NOT_FOUND' }); };
    try { return mark(name, options); }
    finally { dependencies.readCredentialMeta = readMeta; }
  };
  const result = await f.start('test:removed', request, { credential: 'fixture00001' });
  assert.equal(result.reason, 'CREDENTIAL_NOT_FOUND');
  assert.deepEqual(f.db.listOverridesForGroups(['test:removed']).credential, []);
});

test('credential-only start propagates unavailable credential material without saving a start', async t => {
  const f = await fixture(t);
  const group = 'test:unavailable';
  f.dependencies.checkCredentialOverride = () => {
    throw Object.assign(new Error('Fixture credential replacement in progress'), { code: 'CREDENTIAL_UNAVAILABLE' });
  };
  assert.equal((await f.start(group, 'unavailable-credential', { credential: 'fixture00001' })).reason, 'CREDENTIAL_UNAVAILABLE');
  assert.deepEqual(f.db.listRunEndings([group]), []);
  assert.deepEqual(f.db.listOverridesForGroups([group]).credential, []);
});
