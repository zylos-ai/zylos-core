import test from 'node:test';
import assert from 'node:assert/strict';
import { SupervisorLifecycle } from '../skills/activity-monitor/scripts/supervisor-lifecycle.js';
import { fixture } from '../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';

// Boundary: the real C4 occupancy store composed with the supervisor's idle-TTL check.
// A `--ttl-exempt` mark lives on the occupancy row, so it must survive an unexpected run end
// (container restart, crash) when the continuation takes over the held slot, and must be lost
// when the held row expires before any run takes it over. Run when idle TTL, the exemption,
// run endings or slot takeover change. In-memory DB, injected clocks; no tmux/PM2/network.
const start = 1800000000;
const HOT_TTL_SECONDS = 1800;

function compose(t) {
  let nowMs = start * 1000;
  const { store } = fixture(t, { now: () => nowMs });
  const controls = [], fences = [];
  let observed = { present: false };
  const scene = runId => ({ sessionGroup: 'test:a', runId, sessionId: `session-${runId}`, runtime: 'claude',
    present: true, ready: true, processRunning: true, state: 'idle', idleSince: 0, createdAt: 0,
    runDir: '/isolated/run', launchConfig: { runtime: 'claude', mode: 'default' } });
  const db = { getModeTransition: () => null, listDrainFences: () => fences,
    listSlotOccupancy: () => store.listSlotOccupancy(),
    getLastActivity: () => ({ ts: 0 }), getUnsummarizedRange: () => ({ count: 0 }),
    getControlById: id => controls.find(row => row.id === id),
    insertControl: (content, options) => { const row = { id: controls.length + 1, status: 'pending', content, ...options }; controls.push(row); return row; },
    setDrainFence: (group, fence) => fences.push({ sessionGroup: group, ...fence }) };
  // The lifecycle clock runs far enough past the hot TTL that every check below is an idle-TTL decision.
  const lifecycle = new SupervisorLifecycle({ db, observeGroup: () => observed, requests: { read: () => [] },
    bindTarget: s => ({ expectedRunId: s.runId }), prompts: { PRE_RECLAIM_CHECK_PROMPT: 'check' } },
  { now: () => 10 * HOT_TTL_SECONDS * 1000 });
  const check = async current => {
    observed = current;
    const context = { configuration: { mode: 'multi', hotTtlSeconds: HOT_TTL_SECONDS }, scenes: [current], fences, restartRequests: [] };
    await lifecycle.checkTtl(current, context);
  };
  return { store, controls, fences, lifecycle, scene, check, advance: ms => { nowMs += ms; } };
}

test('a TTL-exempt mark survives an unexpected run end when the next run takes over the held slot', async t => {
  const f = compose(t);
  assert.equal(f.store.takeSlot('test:a', { runId: 'first', k: 2 }).taken, true);
  assert.deepEqual(f.store.markSlotTtlExempt('test:a', { runId: 'first' }), { marked: true });
  await f.check(f.scene('first'));
  assert.equal(f.controls.length, 0, 'the marked run is not prepared for idle TTL');

  // The session process disappears: the run ends as unexpected and its row is held for 120 s.
  f.store.recordRunEnd('test:a', { runId: 'first', reason: 'unexpected' });
  assert.equal(f.store.listSlotOccupancy()[0].state, 'held');
  f.advance(119000);
  const takeover = f.store.takeSlot('test:a', { runId: 'second', k: 2 });
  assert.equal(takeover.taken, true); assert.equal(takeover.prior.runId, 'first');

  const [row] = f.store.listSlotOccupancy();
  assert.deepEqual([row.runId, row.state, row.ttlExempt], ['second', 'running', true]);
  await f.check(f.scene('second'));
  assert.equal(f.controls.length, 0, 'the continuation run is still exempt from idle TTL');
  assert.equal(f.fences.length, 0);
  assert.equal(f.lifecycle.ttlPreparation.has('test:a'), false);
});

test('a held TTL-exempt row that expires before any takeover drops the mark', async t => {
  const f = compose(t);
  f.store.takeSlot('test:a', { runId: 'first', k: 2 });
  f.store.markSlotTtlExempt('test:a', { runId: 'first' });
  f.store.recordRunEnd('test:a', { runId: 'first', reason: 'unexpected' });

  // No run takes the slot within the hold window; the expired row is pruned with its mark.
  f.advance(120000);
  assert.deepEqual(f.store.listSlotOccupancy(), []);
  assert.equal(f.store.takeSlot('test:a', { runId: 'late', k: 2 }).taken, true);
  const [row] = f.store.listSlotOccupancy();
  assert.deepEqual([row.runId, row.prior, row.ttlExempt], ['late', undefined, false]);

  await f.check(f.scene('late'));
  assert.deepEqual(f.controls.map(control => control.content), ['check'], 'the late run is prepared for idle TTL like any other');
});
