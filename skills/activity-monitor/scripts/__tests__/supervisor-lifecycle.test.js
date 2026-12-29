import { loadRuntimeContexts } from '../../../../cli/lib/model-rotation-thresholds.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SupervisorLifecycle, evictionDemand } from '../supervisor-lifecycle.js';
import { SupervisorAdmission } from '../supervisor-admission.js';
import { MANUAL_WAKE_PROMPT } from '../origin-prompts.js';
import { SupervisorScenes } from '../supervisor-scenes.js';

const contexts = await loadRuntimeContexts();

const fixtureRoots = [];
after(() => { for (const root of fixtureRoots) fs.rmSync(root, { recursive: true, force: true }); });

const scene = (sessionGroup = 'a', extra = {}) => ({ sessionGroup, present: true, ready: true,
  runId: `run-${sessionGroup}`, runtime: 'claude', sessionId: 'session-1', createdAt: 0,
  processRunning: true, state: 'idle', idleSince: 0, runDir: '/isolated/run',
  launchConfig: { runtime: 'claude', mode: 'default' }, ...extra });
function fixture(Class = SupervisorLifecycle) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-')); fixtureRoots.push(root);
  const env = { ...process.env, HOME: path.join(root, 'home'), ZYLOS_DIR: path.join(root, 'z'),
    PM2_HOME: path.join(root, 'pm2'), TMPDIR: path.join(root, 'tmp') };
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(env[key].startsWith(root + path.sep)); fs.mkdirSync(env[key], { recursive: true });
  }
  const f = { now: 2_000_000, scenes: [scene()], fences: new Map(), requests: [], controls: [], events: [], stops: [], forgotten: [],
    conversations: 0, runningControls: 0, lastActivity: 0,
    transition: null, pending: [],
    context: { configuration: { contexts, mode: 'multi', capacity: 1, hotTtlSeconds: 1800 } } };
  const configuration = f.context.configuration;
  Object.defineProperty(f, 'context', { get: () => ({ configuration, transition: f.transition,
    scenes: f.scenes.map(s => ({ ...s })), fences: [...f.fences].map(([sessionGroup, value]) => ({ sessionGroup, ...value })), restartRequests: [...f.requests] }) });
  f.db = {
    listSessionRuns: () => [], listSlotOccupancy: () => f.slots ?? f.scenes.filter(s => s.sessionGroup !== 'origin' && s.present).map(s => ({ sessionGroup: s.sessionGroup, runId: s.runId, state: 'running', heldUntil: null, createdAt: 0 })),
    getModeTransition: () => f.transition,
    listRunEndings: () => [],
    getLastCompletedModeTransition: () => null,
    getDrainFence: g => f.fences.get(g) ?? null,
    listDrainFences: () => [...f.fences].map(([sessionGroup, value]) => ({ sessionGroup, ...value })),
    setDrainFence: (g, value) => { if (!f.fences.has(g)) f.fences.set(g, { sessionGroup: g, ...value }); },
    clearDrainFence: g => f.fences.delete(g),
    recordRunEnd: (g, options) => { f.endings ??= []; f.endings.push({ sessionGroup: g, ...options }); f.fences.delete(g); return { recorded: true }; },
    countRunningConversations: () => f.conversations,
    countGlobalRunningConversations: () => f.conversations,
    countNonTerminalControls: () => ({ running: f.runningControls }),
    expireStaleRunningControls: () => [],
    getLastActivity: () => ({ ts: f.lastActivity }),
    listPendingSessionGroups: () => f.pending,
    listPendingContinuations: () => f.continuations ?? [],
    getControlById: id => f.controls.find(c => c.id === id),
    insertControl: (content, options) => { const row = { id: f.controls.length + 1, content, ...options, status: 'pending' }; f.controls.push(row); return row; },
  };
  f.deps = { db: f.db,
    observeGroup: group => f.scenes.find(s => s.sessionGroup === group || group === null && s.sessionGroup === 'origin') ?? { present: false },
    stop: s => { f.stops.push(s.runId); f.scenes = f.scenes.filter(x => x.runId !== s.runId); },
    intentionalStop: (group, runId) => { f.forgotten.push([group, runId]); },
    requests: { read: () => f.requests, remove: id => { f.requests = f.requests.filter(r => r.requestId !== id); } },
    bindTarget: s => ({ expectedRunId: s.runId }),
    diagnostic: e => f.events.push(e),
    prompts: { PRE_RECLAIM_CHECK_PROMPT: 'check', UPGRADE_RESTART_CHECK_PROMPT: 'upgrade check',
      ROTATION_PROMPT: 'rotate' },
  };
  f.lifecycle = new Class(f.deps, { now: () => f.now });
  f.settle = (status = 'done') => { for (const control of f.controls) control.status = status; };
  f.fence = (reason = 'ttl', group = 'a') => { const row = { sessionGroup: group, reason, runId: `run-${group}` }; f.fences.set(group, row); return row; };
  return f;
}

const slotRows = (f, marks = {}) => f.scenes.filter(s => s.sessionGroup !== 'origin' && s.present)
  .map(s => ({ sessionGroup: s.sessionGroup, runId: s.runId, state: 'running', heldUntil: null, createdAt: 0,
    evictExempt: false, ttlExempt: false, ...marks[s.sessionGroup] }));

// persisted fences resume from facts; in-flight work is never guessed away.
test('reclaim waits conversations and controls, then stops the same run and clears', async () => {
  const f = fixture(), row = f.fence(); f.conversations = 1;
  assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'waiting_inflight');
  f.conversations = 0; f.runningControls = 1;
  assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'waiting_inflight');
  f.runningControls = 0;
  assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'done');
  assert.deepEqual(f.stops, ['run-a']); assert.deepEqual(f.forgotten,[['a','run-a']]); assert.equal(f.fences.size, 0);
});
test('ordinary busy cancels with TTL reset', async () => {
  for (const reason of ['ttl', 'evict', 'upgrade', 'auth', 'mode_switch']) {
    const f = fixture(), row = f.fence(reason); f.scenes[0].state = 'busy';
    assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'cancelled');
    assert.equal(f.fences.size, 0); assert.deepEqual(f.stops, []);
    if (reason === 'ttl') { await f.lifecycle.checkTtl(f.scenes[0], f.context); assert.equal(f.fences.size, 0); }
  }
});
test('unconfirmed stop and failed DB reads cannot remove the durable fence', async () => {
  const f = fixture(), row = f.fence(); f.deps.stop = () => { throw Object.assign(new Error('stop failed'), { code: 'STOP_UNCONFIRMED' }); };
  await assert.rejects(f.lifecycle.advanceReclaim(row, f.context), { code: 'STOP_UNCONFIRMED' }); assert.equal(f.fences.size, 1); assert.deepEqual(f.forgotten,[]);
  f.db.countRunningConversations = () => { throw Object.assign(new Error('busy'), { code: 'DB_BUSY' }); };
  await assert.rejects(f.lifecycle.advanceReclaim(row, f.context), { code: 'DB_BUSY' }); assert.equal(f.fences.size, 1);
});
test('restarting the lifecycle object completes crash-after-stop and preserves manual fences', async () => {
  const f = fixture(), row = f.fence(); f.scenes = [];
  f.lifecycle = new SupervisorLifecycle(f.deps, { now: () => f.now });
  assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'done');
  const manual = f.fence('manual_restart', 'origin');
  assert.equal(await f.lifecycle.advanceReclaim(manual, f.context), 'ignored'); assert.equal(f.fences.size, 1);
});
test('TTL reclaim expires running controls only through the cutoff allowed by the observed run', async t => {
  const currentSessionTs = 1_990_000;
  const currentSessionSeconds = currentSessionTs / 1000;
  const cases = [
    { name: 'run is absent', scenes: [], runEnded: true },
    { name: 'same run process exited', scenes: [scene('origin', { currentSessionTs, processRunning: false })], runEnded: true },
    { name: 'replacement run is present', scenes: [scene('origin', { currentSessionTs, runId: 'run-replacement', processRunning: false })] },
    { name: 'same run process is alive', scenes: [scene('origin', { currentSessionTs })] },
    { name: 'same run process state is unknown', scenes: [scene('origin', { currentSessionTs, processRunning: undefined })] },
  ];

  for (const { name, scenes, runEnded } of cases) {
    await t.test(name, async () => {
      const f = fixture();
      const fence = f.fence('ttl', 'origin');
      f.scenes = scenes;
      f.runningControls = 1;
      const deliveredAt = f.now / 1000;
      const cutoffs = [];
      f.db.expireStaleRunningControls = (target, { deliveredBefore }) => {
        assert.deepEqual(target, { sessionGroup: 'origin' });
        cutoffs.push(deliveredBefore);
        if (deliveredAt >= deliveredBefore) return [];
        f.runningControls = 0;
        return [{ id: 1 }];
      };

      const result = await f.lifecycle.advanceReclaim(fence, f.context);
      assert.equal(result, runEnded ? 'done' : 'waiting_inflight');
      assert.deepEqual(cutoffs, [runEnded ? deliveredAt + 1 : currentSessionSeconds]);
      assert.equal(f.runningControls, runEnded ? 0 : 1);
      assert.equal(f.fences.has('origin'), !runEnded);
      assert.deepEqual(f.endings ?? [], runEnded ? [{ ...fence, clearFence: true }] : []);
      assert.deepEqual(f.events, runEnded ? [
        { event: 'control_expired', session_group: 'origin', control_id: 1, run_id: fence.runId },
        { event: 'reclaim_done', session_group: 'origin', run_id: fence.runId, reason: 'ttl' },
      ] : []);
    });
  }
});
// reclaim-policy: TTL preparation is cancellable; all real terminal statuses recheck.
test('TTL preparation cancels on new messages or replaced run without fencing', async () => {
  for (const change of ['message', 'replacement']) {
    const f = fixture();
    await f.lifecycle.checkTtl(f.scenes[0], f.context); assert.equal(f.fences.size, 0);
    assert.deepEqual(f.controls.map(control => control.content), ['check']);
    for (const control of f.controls) { assert.equal(control.requireIdle, true); assert.equal(control.appendAckSuffix, true); }
    if (change === 'message') f.lastActivity = f.now + 1; else f.scenes[0].runId = 'new';
    f.settle(); f.now += 10;
    await f.lifecycle.checkTtl(f.scenes[0], f.context); assert.equal(f.fences.size, 0);
  }
});
test('active subagents block TTL preparation, direct fences and capacity selection without changing idle', async () => {
  const f = fixture();
  f.scenes[0].activeSubagents = [{ agentId: 'child', lastActivityAt: f.now - 1 }];
  f.scenes[0].lastSubagentActivityAt = f.now - 1;
  assert.equal(await f.lifecycle.idle(f.scenes[0], f.context), true);
  await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.controls.length, 0); assert.equal(f.fences.size, 0);
  // A recent child can stay active past the eviction minimum, until hot TTL.
  f.now += 300_000;
  assert.equal((await f.lifecycle.evictionCandidates(f.scenes, f.context)).length, 0);
  for (const reason of ['ttl', 'evict']) assert.equal(await f.lifecycle.beginReclaim(f.scenes[0], reason, f.context), false);
  assert.equal(f.fences.size, 0);
});

test('Origin never participates in eviction candidates or in-flight capacity discount', async () => {
  const f = fixture(); f.scenes = [scene('origin')]; f.pending = [{ sessionGroup: 'waiting' }];
  assert.equal(await f.lifecycle.beginReclaim(f.scenes[0], 'evict', f.context), false);
  const counts = evictionDemand([], f.pending, [{ sessionGroup: 'origin', reason: 'ttl' }], 1);
  assert.deepEqual(counts, { waiting: 1, free: 1, inflight: 0, need: 0 });
  assert.equal((await f.lifecycle.checkEviction(f.scenes, f.context)).need, 0); assert.equal(f.fences.size, 0);
});
// rotation only from current valid sample, and successful writes own the cooldown.
test('rotation cooldown follows successful write and run/session pair', async () => {
  const f = fixture(); f.scenes[0].usagePercent = null;
  await f.lifecycle.checkRotation(f.scenes[0], f.context); assert.equal(f.controls.length, 0);
  f.scenes[0].usagePercent = 75; const insert = f.db.insertControl;
  f.db.insertControl = () => { throw new Error('write failed'); };
  await assert.rejects(f.lifecycle.checkRotation(f.scenes[0], f.context));
  f.db.insertControl = insert;
  await f.lifecycle.checkRotation(f.scenes[0], f.context); await f.lifecycle.checkRotation(f.scenes[0], f.context); assert.equal(f.controls.length, 1);
  assert.equal(f.controls[0].bypassState, true); assert.equal(f.controls[0].appendAckSuffix, false);
  f.scenes[0].sessionId = 'session-2'; await f.lifecycle.checkRotation(f.scenes[0], f.context);
  assert.equal(f.controls.length, 2); assert.equal(f.events.some(e => e.event === 'rotate_done'), false);
});

test('Claude samples drive rotation and compaction diagnostics on their separate denominators', async () => {
  const f = fixture();
  const observations = new SupervisorScenes();
  const run = async (window, tokens, nativePercent, overrides = {}) => {
    const current = scene('a', overrides);
    f.scenes[0] = current;
    observations.applyUsage(current, {
      identity: { runId: current.runId, sessionId: current.sessionId },
      usage: { valid: true, value: { model: { id: 'claude-opus-5-5' }, version: '2.1.336',
        context_window: { context_window_size: window, total_input_tokens: tokens, used_percentage: nativePercent } } },
    }, contexts.claude);
    await f.lifecycle.checkRotation(current, f.context);
    return current;
  };
  assert.equal((await run(1_000_000, 199_000, 50)).usagePercent, 19.9);
  await run(1_000_000, undefined, 99);
  await run(0, 200_000, 99);
  assert.equal(f.controls.length, 0);
  await run(1_000_000, 200_000, 50);
  await run(1_000_000, 200_000, 50);
  assert.equal(f.controls.length, 1);
  await run(200_000, 149_000, 75, { runId: 'run-200k' });
  assert.equal(f.controls.length, 1);
  await run(200_000, 150_000, 75, { runId: 'run-200k' });
  assert.equal(f.controls.length, 2);
  await run(200_000, 55_000, 28, { runId: 'run-200k-next' });
  assert.equal(f.controls.length, 2);
  assert.deepEqual(f.events, []);

  f.context.configuration.rotationPolicy = { model_rotation_thresholds: { claude: { 'claude-opus-5-5[1m]': 50 } } };
  await run(1_000_000, 200_000, 50);
  await run(1_000_000, 200_000, 50);
  assert.equal(f.controls.length, 2);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].event, 'rotation_threshold_above_compaction');
  assert.equal(f.events[0].compactionTriggerTokens, 367_000);
  await run(1_000_000, 200_000, 25);
  assert.equal(f.events.length, 1);
  await run(1_000_000, 200_000, 50);
  assert.equal(f.events.length, 2);
});
test('upgrade waits startup and unknown inventory; new run never joins original restart list', async () => {
  const f = fixture(); f.requests = [{ reason: 'upgrade', requestId: 'req', runIds: ['run-a'] }];
  f.scenes[0].ready = false; await f.lifecycle.advanceRestarts(f.context); assert.equal(f.fences.size, 0);
  f.scenes[0].runId = null; await assert.rejects(f.lifecycle.advanceRestarts(f.context), { code: 'INVALID_OBSERVATION' }); assert.equal(f.requests.length, 1);
  f.scenes[0].runId = 'new'; f.deps.diagnostic = () => { assert.equal(f.requests.length, 0); throw new Error('log failed'); };
  await f.lifecycle.advanceRestarts(f.context); assert.equal(f.requests.length, 0); assert.deepEqual(f.stops, []);
});
// run identity, crash windows, no idle/control-ack wait, no replacement retarget.
test('manual stops requested Origin run immediately then waits only real conversation drain', async () => {
  const f = fixture(); f.scenes = [scene('origin', { state: 'busy' })];
  f.requests = [{ reason: 'manual_restart', requestId: 'manual', mode: 'multi', expectedRunId: 'run-origin' }];
  f.conversations = 1; f.runningControls = 1;
  await f.lifecycle.advanceManual(f.context); assert.deepEqual(f.stops, ['run-origin']); assert.deepEqual(f.forgotten,[['origin','run-origin']]); assert.equal(f.requests.length, 1); assert.equal(f.fences.size, 1);
  f.scenes = [scene('origin', { runId: 'replacement' })]; f.conversations = 0;
  f.lifecycle = new SupervisorLifecycle(f.deps, { now: () => f.now });
  await f.lifecycle.advanceManual(f.context); assert.deepEqual(f.stops, ['run-origin']); assert.equal(f.requests.length, 0); assert.equal(f.fences.size, 0);
});
test('manual restart writes an unbound wake before clearing its fence and request', async () => {
  const f = fixture(); f.scenes = [scene('origin')];
  f.requests = [{ reason: 'manual_restart', requestId: 'manual', mode: 'multi', expectedRunId: 'run-origin' }];
  const insert = f.db.insertControl, record = f.db.recordRunEnd, remove = f.deps.requests.remove, order = [];
  f.db.insertControl = (content, options) => {
    assert.ok(f.fences.has('origin')); assert.equal(f.requests.length, 1);
    assert.equal(f.conversations, 0); assert.deepEqual(f.stops, ['run-origin']);
    order.push('wake'); return insert(content, options);
  };
  f.db.recordRunEnd = (group, options) => { order.push('clear'); return record(group, options); };
  f.deps.requests.remove = id => { order.push('remove'); return remove(id); };
  await f.lifecycle.advanceManual(f.context);
  assert.deepEqual(order, ['wake', 'clear', 'remove']);
  assert.deepEqual(f.controls, [{ id: 1, content: MANUAL_WAKE_PROMPT, sessionGroup: 'origin', priority: 2, appendAckSuffix: false, status: 'pending' }]);
});

// Review P2-4: replace the target between drain checks and the final stop guard.
async function replacementBeforeStopAssertion(Class) {
  const f = fixture(Class), row = f.fence(); let observations = 0;
  f.deps.observeGroup = () => {
    if (++observations === 1) f.scenes = [scene('a', { runId: 'replacement' })];
    return f.scenes[0] ?? { present: false };
  };
  assert.equal(await f.lifecycle.advanceReclaim(row, f.context), 'done');
  assert.deepEqual(f.stops, [], 'stop must not target a replacement run');
  assert.equal(f.scenes[0].runId, 'replacement'); assert.equal(f.fences.size, 0);
}
test('final runId guard refuses replacement', async () => {
  await replacementBeforeStopAssertion(SupervisorLifecycle);

});

test('LRU selects the oldest activity among multiple eligible idle groups regardless of enumeration order', async () => {
  for (const order of [['newer', 'oldest', 'middle'], ['middle', 'newer', 'oldest']]) {
    const f = fixture(); f.context.configuration.capacity = 3;
    f.scenes = order.map(group => scene(group)); f.pending = [{ sessionGroup: 'waiting' }];
    const activity = { oldest: 100, middle: 200, newer: 300 };
    f.db.getLastActivity = group => ({ ts: activity[group] });
    await f.lifecycle.checkEviction(f.scenes, f.context);
    assert.deepEqual(f.controls.map(control => control.sessionGroup), ['oldest']); f.settle();
    const result = await f.lifecycle.checkEviction(f.scenes, f.context);
    assert.equal(result.need, 1); assert.equal(result.selected, 1);
    assert.deepEqual([...f.fences.keys()], ['oldest']);
    assert.equal(f.fences.get('oldest').reason, 'evict');
    assert.equal(f.fences.get('oldest').runId, 'run-oldest');
    assert.deepEqual(f.stops, []);
  }
});

// Both eviction paths ask the selected group to check waiting work first and wait only briefly.
// Run for eviction, memory-pressure, or check-control changes; unrelated Sync changes may skip.
const EVICTION_PATHS = ['capacity_demand', 'memory_pressure'];
function evictionFixture(groups = ['a']) {
  const f = fixture();
  f.scenes = groups.map((group, index) => scene(group, { lastActivityAt: 1000 + index }));
  f.context.configuration.capacity = groups.length; f.pending = [{ sessionGroup: 'waiting' }];
  return f;
}
const evictionRound = (f, path) => path === 'memory_pressure'
  ? f.lifecycle.checkCapacityPressure(f.context) : f.lifecycle.checkEviction(f.scenes, f.context);

test('eviction sends a bound check first and fences only after the check is answered', async () => {
  for (const path of EVICTION_PATHS) {
    const f = evictionFixture(), asked = f.now;
    await evictionRound(f, path);
    assert.equal(f.fences.size, 0, path);
    assert.equal(f.controls.length, 1, path);
    const [control] = f.controls;
    assert.equal(control.content, 'check'); assert.equal(control.sessionGroup, 'a');
    assert.deepEqual(control.targetBinding, { expectedRunId: 'run-a' });
    assert.equal(control.requireIdle, true); assert.equal(control.appendAckSuffix, true);
    assert.equal(control.ackDeadlineAt, Math.floor((asked + 60000) / 1000));
    f.now += 30000; control.status = 'running';
    await evictionRound(f, path);
    assert.equal(f.fences.size, 0, `${path}: no fence while the check is unanswered`);
    control.status = 'done';
    await evictionRound(f, path);
    assert.equal(f.fences.get('a')?.reason, 'evict', path);
    assert.equal(f.events.find(event => event.event === 'reclaim_started').subreason, path);
    assert.equal(f.controls.length, 1, path);
  }
});

// A group marked --ttl-exempt skips only automatic idle TTL; the mark is read from its own run's occupancy row.
// Run for idle TTL, exemption or occupancy changes.
test('idle TTL skips a group whose running slot is marked TTL-exempt and still reclaims an unmarked one', async () => {
  const marked = fixture();
  marked.slots = slotRows(marked, { a: { ttlExempt: true } });
  await marked.lifecycle.checkTtl(marked.scenes[0], marked.context);
  assert.equal(marked.controls.length, 0); assert.equal(marked.fences.size, 0);
  marked.now += 10 * 3_600_000;
  await marked.lifecycle.checkTtl(marked.scenes[0], marked.context);
  assert.equal(marked.controls.length, 0); assert.equal(marked.fences.size, 0);
  assert.equal(marked.lifecycle.ttlPreparation.has('a'), false);
  // A mark on another run of the group, or only the eviction mark, does not exempt the observed run.
  for (const marks of [{ a: { ttlExempt: true, runId: 'older' } }, { a: { evictExempt: true } }]) {
    const other = fixture();
    other.slots = slotRows(other, marks);
    await other.lifecycle.checkTtl(other.scenes[0], other.context);
    assert.deepEqual(other.controls.map(control => control.content), ['check']);
  }
  const plain = fixture();
  plain.slots = slotRows(plain);
  await plain.lifecycle.checkTtl(plain.scenes[0], plain.context);
  assert.deepEqual(plain.controls.map(control => control.content), ['check']);
  plain.settle(); plain.now += 10;
  await plain.lifecycle.checkTtl(plain.scenes[0], plain.context);
  assert.equal(plain.fences.get('a')?.reason, 'ttl');
});

test('marking a group TTL-exempt during TTL preparation drops the preparation without fencing', async () => {
  const f = fixture();
  await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.lifecycle.ttlPreparation.has('a'), true);
  f.slots = slotRows(f, { a: { ttlExempt: true } });
  f.settle(); f.now += 10;
  await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.fences.size, 0); assert.equal(f.lifecycle.ttlPreparation.has('a'), false);
});

test('a TTL-exempt group is still chosen by memory pressure and capacity eviction and can release itself', async () => {
  for (const path of EVICTION_PATHS) {
    const f = evictionFixture();
    f.slots = slotRows(f, { a: { ttlExempt: true } });
    await evictionRound(f, path);
    assert.deepEqual(f.controls.map(control => control.sessionGroup), ['a'], path);
    f.settle();
    await evictionRound(f, path);
    assert.equal(f.fences.get('a')?.reason, 'evict', path);
  }
  const f = fixture();
  f.slots = slotRows(f, { a: { ttlExempt: true } });
  assert.equal((await f.lifecycle.requestRelease(f.scenes[0], f.context)).result, 'accepted');
  await f.lifecycle.advanceReleases(f.context); f.settle();
  await f.lifecycle.advanceReleases(f.context);
  assert.equal(f.fences.get('a')?.reason, 'release');
});

// An upgrade restart asks each due run to check waiting work first and waits at most 60 seconds for the ACK.
// Run for upgrade restart or check-control changes; unrelated Sync or eviction changes may skip.
function upgradeFixture(groups = ['a']) {
  const f = fixture();
  f.scenes = groups.map(group => scene(group));
  f.requests = [{ reason: 'upgrade', requestId: 'upgrade', runIds: groups.map(group => `run-${group}`) }];
  return f;
}

test('upgrade restart sends a bound check first and fences only after it is answered', async () => {
  const f = upgradeFixture(), asked = f.now;
  await f.lifecycle.advanceRestarts(f.context);
  assert.equal(f.fences.size, 0);
  assert.equal(f.controls.length, 1);
  const [control] = f.controls;
  assert.equal(control.content, 'upgrade check'); assert.equal(control.sessionGroup, 'a');
  assert.deepEqual(control.targetBinding, { expectedRunId: 'run-a' });
  assert.equal(control.requireIdle ?? false, false); assert.equal(control.appendAckSuffix, true);
  assert.equal(control.ackDeadlineAt, Math.floor((asked + 60000) / 1000));
  f.now = asked + 30000; control.status = 'running';
  await f.lifecycle.advanceRestarts(f.context);
  assert.equal(f.fences.size, 0, 'no fence while the check is unanswered');
  control.status = 'done';
  await f.lifecycle.advanceRestarts(f.context);
  assert.equal(f.fences.get('a')?.reason, 'upgrade');
  assert.equal(f.controls.length, 1);
});

const deferRequest = (extra = {}) => ({ sessionGroup: 'a', expectedRunId: 'run-a', reason: 'background command', ...extra });

test('only an eligible run with a timely upgrade ACK and fresh idle confirmation can skip continuation', async t => {
  const finishCheck = f => {
    f.now += 3000;
    f.scenes[0].lastActivityAt = f.now;
    f.scenes[0].idleSince = f.now;
    f.now += 3000;
  };
  for (const [label, change, skips, idleSeconds] of [
    ['idle at the threshold, with a closing reply after ACK', finishCheck, true],
    ['inbound activity after ACK', f => { finishCheck(f); f.lastActivity = f.now; }, false],
    ['recently active at dispatch', () => {}, false],
    ['400 seconds idle with a 300-second eviction threshold', finishCheck, true, 400],
    ['299 seconds idle with a 300-second eviction threshold', finishCheck, false, 299],
    ['active subagent', f => { f.scenes[0].activeSubagents = [{ lastActivityAt: f.now }]; }, false],
    ['new child activity within the ACK window', f => { f.scenes[0].lastSubagentActivityAt = f.now; }, false],
    ['failed control', f => { f.controls[0].status = 'failed'; }, false],
    ['timed-out control', f => { f.now += 60000; f.controls[0].status = 'timeout'; }, false],
    ['late ACK', f => { f.controls[0].updated_at += 61; f.now += 61000; }, false],
    ['missing binding', () => {}, false],
    ['Origin', () => {}, false],
  ]) {
    await t.test(label, async () => {
      const group = label === 'Origin' ? 'origin' : 'a';
      const f = upgradeFixture([group]);
      f.context.configuration.hotTtlSeconds = 3300;
      f.context.configuration.evictMinIdleSeconds = idleSeconds === undefined ? 600 : 300;
      const idleMs = label === 'recently active at dispatch' ? 599999 : (idleSeconds ?? 600) * 1000;
      f.lastActivity = f.now - idleMs;
      if (label === 'missing binding') f.deps.bindTarget = () => null;
      await f.lifecycle.advanceRestarts(f.context);
      f.now += 5000;
      if (f.controls.length) Object.assign(f.controls[0], { status: 'done', updated_at: f.now / 1000 });
      change(f);
      await f.lifecycle.advanceRestarts(f.context);
      assert.equal(await f.lifecycle.advanceReclaim(f.fences.get(group), f.context), 'done');
      assert.deepEqual(f.stops, [`run-${group}`]);
      assert.equal(f.endings[0].skipContinuation ?? false, skips);
    });
  }
});

test('upgrade defer-reclaim registers work during the same run check without delaying the stop', async () => {
  const f = upgradeFixture();
  await f.lifecycle.advanceRestarts(f.context);
  f.now += 5000;
  const [control] = f.controls;
  assert.deepEqual(await f.lifecycle.deferReclaim(deferRequest(), f.context),
    { ok: false, result: 'rejected', reason: 'restart_pending' });
  control.status = 'running';
  assert.equal((await f.lifecycle.deferReclaim(deferRequest({ expectedRunId: 'replacement' }), f.context)).ok, false);
  assert.deepEqual(await f.lifecycle.deferReclaim(deferRequest(), f.context), { ok: true, result: 'accepted' });
  Object.assign(control, { status: 'done', updated_at: f.now / 1000 });
  await f.lifecycle.advanceRestarts(f.context);
  assert.equal(await f.lifecycle.advanceReclaim(f.fences.get('a'), f.context), 'done');
  assert.deepEqual(f.stops, ['run-a']);
  assert.equal(f.endings[0].skipContinuation ?? false, false);
});

test('upgrade fence recovered after stop records a normal continuation without the original sample', async () => {
  const f = upgradeFixture();
  const fence = f.fence('upgrade');
  f.scenes = [];
  const restarted = new SupervisorLifecycle(f.deps, { now: () => f.now });
  assert.equal(await restarted.advanceReclaim(fence, f.context), 'done');
  assert.deepEqual(f.endings, [{ sessionGroup: 'a', runId: 'run-a', reason: 'upgrade', clearFence: true }]);
});

test('accepted deferral immediately cancels TTL preparation and starts the entire idle interval again', async () => {
  const f = fixture();
  await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.lifecycle.ttlPreparation.has('a'), true);
  f.now += 60000;
  const acceptedAt = f.now;
  assert.deepEqual(await f.lifecycle.deferReclaim(deferRequest(), f.context), { ok: true, result: 'accepted' });
  f.settle();
  assert.equal(f.lifecycle.ttlPreparation.has('a'), false);
  assert.equal(f.lifecycle.evictionPreparation.has('a'), false);
  assert.deepEqual(f.lifecycle.ttlReset.get('a'), { runId: 'run-a', at: acceptedAt });
  await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.fences.size, 0); assert.equal(f.controls.length, 1);
  f.now = acceptedAt + 1799999; await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.controls.length, 1);
  f.now = acceptedAt + 1800000; await f.lifecycle.checkTtl(f.scenes[0], f.context);
  assert.equal(f.controls.length, 2); assert.equal(f.fences.size, 0);
  const event = f.events.find(event => event.event === 'reclaim_deferred');
  assert.equal(event.session_group, 'a'); assert.equal(event.run_id, 'run-a');
  assert.equal(event.reason, 'background command'); assert.equal(Object.hasOwn(event, 'defer_until'), false);
});

test('voluntary intent accepts busy, repeats by run and reclaims only after idle without TTL delay',async()=>{
 for(const group of ['a','origin']){
  const f=fixture();f.scenes=[scene(group,{createdAt:f.now-4000,state:'busy',idleSince:null})];
  assert.equal((await f.lifecycle.requestRelease(f.scenes[0],f.context)).result,'accepted');
  assert.equal((await f.lifecycle.requestRelease(f.scenes[0],f.context)).result,'already_accepted');
  await f.lifecycle.advanceReleases(f.context);assert.equal(f.fences.size,0);
  Object.assign(f.scenes[0],{state:'idle',idleSince:f.now-3000,lastSubagentActivityAt:f.now-1});
  await f.lifecycle.advanceReleases(f.context);assert.deepEqual(f.controls.map(c=>c.content),['check']);assert.equal(f.fences.size,0);f.settle();await f.lifecycle.advanceReleases(f.context);const row=f.fences.get(group);assert.equal(row.reason,'release');
  assert.equal(await f.lifecycle.advanceReclaim(row,f.context),'done');assert.equal(f.endings[0].reason,'release');assert.equal(f.controls.length,1);
 }
});
test('new delivered conversation or control cancels intent with new_work before fencing',async()=>{
 for(const identity of [{conversationId:7},{controlId:7}]){
  const f=fixture();f.scenes[0].state='busy';await f.lifecycle.requestRelease(f.scenes[0],f.context);
  await f.lifecycle.workDelivered({sessionGroup:'a',runId:'run-a',pastedAt:f.now+1,...identity});
  assert.equal(f.lifecycle.releasePreparation.size,0);assert.equal(f.events.at(-1).event,'reclaim_cancelled');assert.equal(f.events.at(-1).reason,'new_work');
  f.scenes[0].state='idle';await f.lifecycle.advanceReleases(f.context);assert.equal(f.fences.size,0);
 }
});

test('native single reclaims only after global conversations and Origin controls drain', async () => {
  const f = fixture(); f.context.configuration.mode = 'single'; f.scenes = [scene('origin')];
  let global = 1; const targets = [];
  f.db.countRunningConversations = () => { throw new Error('must count every conversation'); };
  f.db.countGlobalRunningConversations = () => global;
  f.db.countNonTerminalControls = target => { targets.push(target); return {running:f.runningControls}; };
  const fence = f.fence('upgrade', 'origin');
  assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'waiting_inflight');
  global = 0; f.runningControls = 1;
  assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'waiting_inflight');
  f.runningControls = 0;
  assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'done');
  assert.ok(targets.every(target => target.sessionGroup === 'origin'));
  assert.equal(f.endings[0].sessionGroup, 'origin');
});


test('external default stop waits for the turn and check, records the ending and frees the slot', async () => {
  const f = fixture();
  const group = 'telegram:a';
  f.scenes = [scene(group, { state: 'busy', busySince: f.now - 10, idleSince: null, turnOpen: true })];
  const { runId } = f.scenes[0];
  const admission = stopAdmission(f);
  await f.lifecycle.workDelivered({ sessionGroup: group, runId, pastedAt: f.now - 1 });
  const accepted = await admission.handle(stopRequest(group));
  assert.equal(accepted.result, 'accepted');
  assert.equal(accepted.runId, runId);
  assert.equal((await admission.handle(stopRequest(group))).result, 'already_accepted');
  await f.lifecycle.advanceReleases(f.context);
  assert.deepEqual(f.controls, []);
  assert.equal(f.fences.size, 0);
  assert.deepEqual(f.stops, []);
  Object.assign(f.scenes[0], { state: 'idle', idleSince: f.now - 3000, turnOpen: false });
  await f.lifecycle.advanceReleases(f.context);
  assert.deepEqual(f.controls.map(control => control.content), ['check']);
  assert.equal(f.fences.size, 0);
  f.settle();
  await f.lifecycle.advanceReleases(f.context);
  assert.equal((await admission.handle(stopRequest(group))).result, 'already_accepted');
  assert.equal(await f.lifecycle.advanceReclaim(f.fences.get(group), f.context), 'done');
  assert.deepEqual(f.stops, [runId]);
  assert.equal(f.endings[0].reason, 'release');
  assert.equal(f.events.some(event => event.reason === 'new_work'), false);
  assert.deepEqual(f.db.listSlotOccupancy(), []);
});

function stopAdmission(f) {
  const admission = new SupervisorAdmission({
    db: f.db, store: f.deps.requests,
    readMode: () => f.context.configuration,
    readRun: group => f.scenes.find(item => item.sessionGroup === group) ?? null,
    requestRelease: (run, options) => f.lifecycle.requestRelease(run, f.context, options),
    interruptRelease: (run, fence) => f.lifecycle.interruptRelease(run, fence, f.context),
  });
  admission.openEntry();
  return admission;
}

const stopRequest = (sessionGroup, interrupt = false) =>
  ({ version: 1, type: 'stop_group', requestId: 'stop-test', sessionGroup, interrupt });

const selfRelease = (sessionGroup, expectedRunId) =>
  ({ version: 1, type: 'request_release', requestId: 'self-release', sessionGroup, expectedRunId });

test('external stop survives delivery before the reclaim check and after its ACK', async () => {
  const f = fixture(), group = 'telegram:a';
  f.scenes = [scene(group, { turnOpen: true, state: 'busy', busySince: f.now })];
  const current = f.scenes[0];
  const { runId } = f.scenes[0];
  const admission = stopAdmission(f);
  assert.equal((await admission.handle(stopRequest(group))).result, 'accepted');
  assert.equal((await admission.handle(selfRelease(group, runId))).result, 'already_accepted');
  assert.equal(f.lifecycle.releasePreparation.get(group).external, true);
  await f.lifecycle.workDelivered({ sessionGroup: group, runId, pastedAt: ++f.now });
  await f.lifecycle.advanceReleases(f.context);
  assert.deepEqual(f.controls, []);

  Object.assign(current, { turnOpen: false, state: 'idle', idleSince: f.now });
  f.now += 3000;
  await f.lifecycle.advanceReleases(f.context);
  assert.deepEqual(f.controls.map(control => control.content), ['check']);
  assert.equal(f.fences.size, 0);
  f.settle();
  Object.assign(current, { turnOpen: true, state: 'busy', busySince: ++f.now });
  await f.lifecycle.workDelivered({ sessionGroup: group, runId, pastedAt: f.now });
  await f.lifecycle.advanceReleases(f.context);
  assert.equal(f.fences.size, 0);
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.lifecycle.deliveredWork.get(group), { runId, pastedAt: f.now });

  Object.assign(current, { turnOpen: false, state: 'idle', idleSince: f.now });
  f.now += 3000;
  await f.lifecycle.advanceReleases(f.context);
  const fence = f.fences.get(group);
  assert.equal(fence?.reason, 'release');
  assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'done');
  assert.equal(f.endings[0].reason, 'release');
  assert.equal(f.events.some(event => event.reason === 'new_work'), false);
});

test('external stop promotes a prepared voluntary release in place', async () => {
  const f = fixture(), group = 'telegram:a';
  f.scenes = [scene(group)];
  const { runId } = f.scenes[0];
  const admission = stopAdmission(f);
  assert.equal((await admission.handle(selfRelease(group, runId))).result, 'accepted');
  await f.lifecycle.advanceReleases(f.context);
  const intent = f.lifecycle.releasePreparation.get(group);
  assert.deepEqual(intent.controlIds, [f.controls[0].id]);
  assert.equal(intent.prepared, true);
  const expected = { ...intent, controlIds: [...intent.controlIds], external: true };
  assert.equal((await admission.handle(stopRequest(group))).result, 'already_accepted');
  assert.equal(f.lifecycle.releasePreparation.get(group), intent);
  assert.deepEqual(intent, expected);
  assert.equal((await admission.handle(stopRequest(group))).result, 'already_accepted');
  assert.deepEqual(f.events.filter(event => event.event === 'release_escalated'),
    [{ event: 'release_escalated', session_group: group, run_id: runId }]);
  await f.lifecycle.workDelivered({ sessionGroup: group, runId, pastedAt: ++f.now });
  assert.equal(f.lifecycle.releasePreparation.get(group), intent);
  f.settle();
  await f.lifecycle.advanceReleases(f.context);
  const fence = f.fences.get(group);
  assert.equal(fence?.reason, 'release');
  assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'done');
  assert.equal(f.endings[0].reason, 'release');
  assert.equal(f.controls.length, 1);
});

test('a fenced external stop still cancels for a busy run or active subagent', async () => {
  for (const reason of ['not_idle', 'subagent_activity']) {
    const f = fixture(), group = 'telegram:a';
    f.scenes = [scene(group)];
    assert.equal((await stopAdmission(f).handle(stopRequest(group))).result, 'accepted');
    await f.lifecycle.advanceReleases(f.context);
    f.settle();
    await f.lifecycle.advanceReleases(f.context);
    const fence = f.fences.get(group);
    assert.equal(fence?.reason, 'release');
    if (reason === 'not_idle') f.scenes[0].state = 'busy';
    else f.scenes[0].activeSubagents = [{ agentId: 'child', lastActivityAt: f.now }];
    assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'cancelled');
    assert.equal(f.events.at(-1).reason, reason);
    assert.equal(f.fences.size, 0);
    assert.deepEqual(f.stops, []);
  }
});

test('interrupt fences a busy run with active children or escalates its existing release fence', async () => {
  for (const existingFence of [false, true]) {
    const f = fixture(), group = 'telegram:a';
    f.scenes = [scene(group, { turnOpen: true, state: 'busy', idleSince: null,
      activeSubagents: [{ agentId: 'child', lastActivityAt: f.now - 1 }] })];
    const { runId } = f.scenes[0];
    const admission = stopAdmission(f);
    assert.equal((await admission.handle(selfRelease(group, runId))).result, 'accepted');
    if (existingFence) f.fence('release', group);
    const result = await admission.handle(stopRequest(group, true));
    assert.equal(result.result, existingFence ? 'already_accepted' : 'accepted');
    assert.equal(result.runId, runId);
    assert.equal(f.lifecycle.releasePreparation.size, 0);
    assert.equal(await f.lifecycle.advanceReclaim(f.fences.get(group), f.context), 'done');
    assert.deepEqual(f.stops, [runId]);
    assert.deepEqual(f.controls, []);
    assert.equal(f.endings[0].reason, 'release');
    assert.equal(f.lifecycle.releaseInterrupts.size, 0);
  }
});

test('only a marked release for the same run can interrupt a busy group', async () => {
  for (const [reason, markedRun] of [['release', null], ['release', 'old-run'], ['ttl', 'run-a'], ['evict', 'run-a']]) {
    const f = fixture();
    Object.assign(f.scenes[0], { state: 'busy', turnOpen: true });
    if (markedRun) f.lifecycle.releaseInterrupts.set('a', markedRun);
    const fence = f.fence(reason);
    assert.equal(await f.lifecycle.advanceReclaim(fence, f.context), 'cancelled');
    assert.deepEqual(f.stops, []);
    await f.lifecycle.pruneInterrupts();
    assert.equal(f.lifecycle.releaseInterrupts.size, 0);
  }
});
