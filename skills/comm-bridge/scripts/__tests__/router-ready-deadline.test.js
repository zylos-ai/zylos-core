import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { routerFixture, flush } from './helpers/router-fixture.js';
import { findLaunchSessionStart } from '../../../../cli/lib/event-log.js';

// READY deadline alignment. The router's fixed readyTimeoutMs counts from the
// launch. Once this run's SessionStart is recorded in the group's events.jsonl
// (the activity hook's session_start row), the deadline is never before the
// hooks' READY window, measured from that row, ends plus two polls.
const POLL_MS = 1000;
const READY_TIMEOUT_MS = 30000;
// A 24-shard chain at the default T_LINK: start-prompt backstop 28 s + exit grace 2 s.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-ready-deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = path.join(dir, 'events.jsonl');
  const windows = [];
  f.deps.readSessionStart = async (group, query) => (group === 'a' ? findLaunchSessionStart(events, query) : null);
  f.deps.readyWindowMs = async runtime => { windows.push(runtime); return HOOK_WINDOW_MS; };
  f.deps.session = { ...f.deps.session, launch: async input => {
    f.calls.push(['launch', input]);
    f.put(input.sessionGroup, { runId: input.runId, ready: false });
    return { launchTiming: { launch_ms: 1 } };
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
  const append = record => fs.appendFileSync(events,
    JSON.stringify({ v: 1, runtime: 'claude', session_group: 'a', session_id: 's', ...record }) + '\n');
  return { f, router, row, runId, launchedAt, append, windows };
}

function publishReady(f, runId) {
  const control = f.db.insertControl('startup prompt', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
  f.put('a', { runId, ready: true });
  f.current.get('a').startupControlIds = [control.id];
  return control;
}

const launchFailures = f => f.events.filter(row => row.event === 'session_launch_failed');

async function expectFixedStop(t, f, router, launchedAt) {
  await advanceTo(t, f, router, launchedAt, READY_TIMEOUT_MS - POLL_MS);
  assert.equal(calls(f, 'stop').length, 0, 'not stopped one poll early');
  await advanceTo(t, f, router, launchedAt, READY_TIMEOUT_MS);
  await pollOnce(t, router);
  assert.equal(calls(f, 'stop').length, 1, 'stopped at the fixed READY timeout from the launch');
  assert.equal(launchFailures(f)[0]?.timeout_ms, READY_TIMEOUT_MS);
}

test('a SessionStart 15 s after the launch still gets its whole window: READY at launch + 44 s is delivered, not stopped', async t => {
  const { f, router, row, runId, launchedAt, append, windows } = await launching(t);
  await advanceTo(t, f, router, launchedAt, 15000);
  append({ ts: launchedAt + 15000, event: 'session_start', run_id: runId });
  // Past the fixed 30 s from the launch, still inside the hooks' window (ends at launch + 45 s).
  await advanceTo(t, f, router, launchedAt, 40000);
  assert.equal(calls(f, 'stop').length, 0, 'the router must not stop a session whose hooks are still inside their window');
  assert.deepEqual(windows, ['claude'], 'the window is computed once, for the launched runtime');
  await advanceTo(t, f, router, launchedAt, 44000);
  const control = publishReady(f, runId);
  for (let i = 0; i < 3 && !calls(f, 'control').length; i++) await pollOnce(t, router);
  assert.deepEqual(calls(f, 'control').map(([, id]) => id), [control.id]);
  assert.deepEqual(calls(f, 'conversation').map(([, id]) => id), [row.id]);
  assert.equal(calls(f, 'stop').length, 0);
  assert.equal(calls(f, 'launch').length, 1, 'no relaunch');
});

test('a run that reached SessionStart but never publishes READY is stopped once its window plus two polls has passed', async t => {
  const { f, router, runId, launchedAt, append } = await launching(t);
  append({ ts: launchedAt + 15000, event: 'session_start', run_id: runId });
  // A later compact start of the same run is not the launch.
  append({ ts: launchedAt + 25000, event: 'session_start', run_id: runId });
  const deadline = 15000 + HOOK_WINDOW_MS + 2 * POLL_MS;
  await advanceTo(t, f, router, launchedAt, deadline - POLL_MS);
  assert.equal(calls(f, 'stop').length, 0);
  await advanceTo(t, f, router, launchedAt, deadline);
  await pollOnce(t, router);
  assert.equal(calls(f, 'stop').length, 1);
  assert.equal(launchFailures(f)[0]?.timeout_ms, deadline, 'reports the deadline that applied');
});

test('no session_start row: the runtime never reached SessionStart, stopped at the fixed 30 s', async t => {
  const { f, router, launchedAt } = await launching(t);
  await expectFixedStop(t, f, router, launchedAt);
});

test('a session_start row from another run does not extend this run', async t => {
  const { f, router, launchedAt, append } = await launching(t);
  append({ ts: launchedAt + 15000, event: 'session_start', run_id: 'some-other-run' });
  await expectFixedStop(t, f, router, launchedAt);
});

test('a subagent session_start row of this run does not extend it', async t => {
  const { f, router, runId, launchedAt, append } = await launching(t);
  append({ ts: launchedAt + 15000, event: 'session_start', run_id: runId, agent_id: 'sub-1' });
  await expectFixedStop(t, f, router, launchedAt);
});
