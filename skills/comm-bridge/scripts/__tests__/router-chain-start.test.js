import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture, flush } from './helpers/router-fixture.js';

// READY deadline alignment: the readiness-publishing SessionStart hook records
// when its own window started (chain start) and how long it is. The router's
// fixed readyTimeoutMs counts from the launch; once that record exists, the
// deadline is never before the hook's window ends plus two polls.
const POLL_MS = 1000;
const READY_TIMEOUT_MS = 30000;
// A 24-shard chain at the default T_LINK: backstop 28 s + exit grace 2 s.
const HOOK_WINDOW_MS = 30000;
const calls = (f, kind) => f.calls.filter(row => row[0] === kind);
async function settle(router, rounds = 4) { for (let i = 0; i < rounds; i++) { await flush(); await router.idle(); } }
async function pollOnce(t, router) { t.mock.timers.tick(POLL_MS); await settle(router); }
async function advanceTo(t, f, router, launchedAt, offsetMs) {
  while (f.now() < launchedAt + offsetMs) { f.advance(Math.min(POLL_MS, launchedAt + offsetMs - f.now())); await pollOnce(t, router); }
}

async function launching(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = routerFixture(t, { poolSize: 2, readyTimeoutMs: READY_TIMEOUT_MS });
  f.put('origin');
  const records = new Map();
  f.deps.readChainStart = async group => records.get(group) ?? null;
  f.deps.session = { ...f.deps.session, launch: async input => {
    f.calls.push(['launch', input]);
    f.put(input.sessionGroup, { runId: input.runId, ready: false });
  } };
  const deliverControl = f.deps.deliverControl;
  f.deps.deliverControl = async (...args) => { await deliverControl(...args); return { delivered: true, blocked: false }; };
  const row = f.add('a');
  const router = f.create();
  await router.start();
  for (let i = 0; i < 5 && !calls(f, 'launch').length; i++) await pollOnce(t, router);
  assert.equal(calls(f, 'launch').length, 1);
  const runId = calls(f, 'launch')[0][1].runId;
  const launchedAt = router.state.activations.get('a').startedAt;
  return { f, router, row, runId, records, launchedAt };
}

function publishReady(f, runId) {
  const control = f.db.insertControl('startup prompt', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
  f.put('a', { runId, ready: true });
  f.current.get('a').startupControlIds = [control.id];
  return control;
}

test('a chain that starts 15 s after the launch still gets its whole window: READY at launch + 44 s is delivered, not stopped', async t => {
  const { f, router, row, runId, records, launchedAt } = await launching(t);
  await advanceTo(t, f, router, launchedAt, 15000);
  records.set('a', { runId, startedAt: launchedAt + 15000, windowMs: HOOK_WINDOW_MS });
  // Past the fixed 30 s from the launch, still inside the hook's window (ends at launch + 45 s).
  await advanceTo(t, f, router, launchedAt, 40000);
  assert.equal(calls(f, 'stop').length, 0, 'the router must not stop a session whose hook is still inside its window');
  assert.equal(router.state.activations.has('a'), true);
  await advanceTo(t, f, router, launchedAt, 44000);
  const control = publishReady(f, runId);
  for (let i = 0; i < 3 && !calls(f, 'control').length; i++) await pollOnce(t, router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
  assert.equal(calls(f, 'stop').length, 0);
  assert.equal(calls(f, 'launch').length, 1, 'no relaunch');
});

test('a chain that started but never publishes READY is stopped once its window plus two polls has passed', async t => {
  const { f, router, runId, records, launchedAt } = await launching(t);
  records.set('a', { runId, startedAt: launchedAt + 15000, windowMs: HOOK_WINDOW_MS });
  const deadline = 15000 + HOOK_WINDOW_MS + 2 * POLL_MS;
  await advanceTo(t, f, router, launchedAt, deadline - POLL_MS);
  assert.equal(calls(f, 'stop').length, 0);
  await advanceTo(t, f, router, launchedAt, deadline);
  await pollOnce(t, router);
  assert.equal(calls(f, 'stop').length, 1);
});

test('a chain that never starts takes the fixed exit: stopped at the fixed READY timeout from the launch', async t => {
  const { f, router, launchedAt } = await launching(t);
  await advanceTo(t, f, router, launchedAt, READY_TIMEOUT_MS - POLL_MS);
  assert.equal(calls(f, 'stop').length, 0);
  await advanceTo(t, f, router, launchedAt, READY_TIMEOUT_MS);
  await pollOnce(t, router);
  assert.equal(calls(f, 'stop').length, 1);
});

test('a chain-start record from another run does not extend this run', async t => {
  const { f, router, records, launchedAt } = await launching(t);
  records.set('a', { runId: 'some-other-run', startedAt: launchedAt + 15000, windowMs: HOOK_WINDOW_MS });
  await advanceTo(t, f, router, launchedAt, READY_TIMEOUT_MS);
  await pollOnce(t, router);
  assert.equal(calls(f, 'stop').length, 1);
});
