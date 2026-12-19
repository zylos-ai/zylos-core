import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture, deferred, flush } from './helpers/router-fixture.js';

// The Router's 1000 ms poll is a mocked setInterval: no test below advances it
// unless it says so. Wake batching and the fixture's flush use real setImmediate.
const POLL_MS = 1000;
const calls = (f, kind) => f.calls.filter(row => row[0] === kind);
async function settle(router, rounds = 4) { for (let i = 0; i < rounds; i++) { await flush(); await router.idle(); } }
async function pollOnce(t, router) { t.mock.timers.tick(POLL_MS); await settle(router); }

// A conversation for group a activates a session whose tmux pane is up but
// whose ready file has not been written yet.
async function launching(t, options = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = routerFixture(t, { poolSize: 2, readyTimeoutMs: 30000, ...options });
  f.put('origin');
  f.deps.session = { ...f.deps.session, launch: async input => {
    f.calls.push(['launch', input]);
    f.put(input.sessionGroup, { runId: input.runId, ready: false });
  } };
  // Like production delivery, a settled control lets the lane take the next item.
  const deliverControl = f.deps.deliverControl;
  f.deps.deliverControl = async (...args) => { await deliverControl(...args); return { delivered: true, blocked: false }; };
  const row = f.add('a');
  const router = f.create();
  await router.start();
  for (let i = 0; i < 5 && !calls(f, 'launch').length; i++) await pollOnce(t, router);
  assert.equal(calls(f, 'launch').length, 1);
  const runId = calls(f, 'launch')[0][1].runId;
  assert.equal(router.state.activations.get('a')?.launchSettled, true);
  assert.equal(router.state.live.get('a')?.ready, false);
  return { f, router, row, runId };
}

// bootstrap-ready order: the startup control row first, then the ready file.
function publishReady(f, runId) {
  const control = f.db.insertControl('startup prompt', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
  f.put('a', { runId, ready: true });
  f.current.get('a').startupControlIds = [control.id];
  return control;
}

test('a wake after the ready file delivers the startup control without waiting for a poll tick', async t => {
  const { f, router, row, runId } = await launching(t);
  const control = publishReady(f, runId);
  await settle(router);
  assert.equal(calls(f, 'control').length, 0, 'nothing may happen before the wake or a tick');
  router.wake('a');
  await settle(router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
  assert.equal(f.row(row.id).status, 'delivered');
  assert.equal(router.state.activations.has('a'), false);
  assert.equal(calls(f, 'launch').length, 1);
  assert.equal(calls(f, 'stop').length, 0);
});

test('control: without a wake, the poll tick still delivers the startup control', async t => {
  const { f, router, row, runId } = await launching(t);
  const control = publishReady(f, runId);
  await settle(router);
  assert.equal(calls(f, 'control').length, 0);
  for (let i = 0; i < 3 && !calls(f, 'control').length; i++) await pollOnce(t, router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
  assert.equal(calls(f, 'control').length, 1);
});

test('control: a wake before the ready file only observes; the later wake delivers once', async t => {
  const { f, router, row, runId } = await launching(t);
  const read = f.deps.readLiveIdentity; let reads = 0;
  f.deps.readLiveIdentity = async group => { if (group === 'a') reads++; return read(group); };
  // The control row's own enqueue wake arrives while the session is not READY.
  const control = f.db.insertControl('startup prompt', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
  router.wake('a');
  await settle(router);
  assert.equal(reads, 1);
  assert.equal(calls(f, 'control').length, 0);
  assert.equal(calls(f, 'conversation').length, 0);
  assert.equal(calls(f, 'stop').length, 0);
  assert.equal(router.state.activations.get('a')?.runId, runId);
  assert.equal(router.state.live.get('a')?.ready, false);
  assert.equal(f.row(row.id).status, 'running');
  f.put('a', { runId, ready: true });
  f.current.get('a').startupControlIds = [control.id];
  router.wake('a');
  await settle(router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
  assert.equal(calls(f, 'launch').length, 1);
});

test('control: wakes while the lane is delivering do not start a second run', async t => {
  const { f, router, row, runId } = await launching(t);
  const hold = deferred(); const deliver = f.deps.deliverControl;
  f.deps.deliverControl = async (...args) => { const result = await deliver(...args); await hold.promise; return result; };
  const control = publishReady(f, runId);
  router.wake('a');
  for (let i = 0; i < 4; i++) await flush();
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  const lane = router.state.lanes.get('a');
  assert.ok(lane.working, 'the lane is still delivering');
  const working = lane.working;
  router.wake('a'); router.wake('a');
  for (let i = 0; i < 4; i++) await flush();
  router.wake('a');
  for (let i = 0; i < 4; i++) await flush();
  assert.equal(router.state.lanes.get('a').working, working, 'no second lane run');
  assert.equal(calls(f, 'control').length, 1);
  assert.equal(calls(f, 'conversation').length, 0);
  hold.resolve();
  await settle(router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
});

test('control: a stopped Router ignores wakes', async t => {
  const { f, router, runId } = await launching(t);
  publishReady(f, runId);
  await router.stop();
  const read = f.deps.readLiveIdentity; let reads = 0;
  f.deps.readLiveIdentity = async group => { reads++; return read(group); };
  router.wake('a');
  await settle(router);
  assert.equal(reads, 0);
  assert.equal(calls(f, 'control').length, 0);
});
