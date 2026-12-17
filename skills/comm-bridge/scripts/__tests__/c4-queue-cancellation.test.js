import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createStore } from '../c4-v2-store.js';
import { initializeRouter } from '../router/startup.js';
import { formatConversation } from '../router/format.js';
import { fixture } from './c4-v2-test-helpers.js';
import { deliveryFixture } from './helpers/session-delivery-fixture.js';
import { processFailureContinuation } from '../../../activity-monitor/scripts/failure-continuation.js';

const add = (store, group = 'a') => store.insertConversation('in', group, 'endpoint', 'payload');
const stop = (store, group = 'a', requestId = 'request', notice = 'Stop earlier replies.') =>
  store.cancelQueued(group, { requestId, notice, interrupt: { status: 'skipped' } });
const status = (db, id) => db.prepare('SELECT status FROM conversations WHERE id=?').pluck().get(id);

for (const mode of ['multi', 'single']) test(`${mode} stop expires only in-scope pending failure retries and clears retry state on the next tick`, async t => {
  const { db, store } = fixture(t, { readConfig: () => ({ state: 'ok', config: { session_mode: mode } }) });
  const getControl = id => db.prepare('SELECT * FROM control_queue WHERE id=?').get(id);
  const now = 1000, dueAt = now + 30000;
  const target = { ready: true, runId: 'run', runtime: 'codex', sessionId: 'runtime-session' };
  const bindTarget = async () => ({ expectedRunId: target.runId, tmuxTarget: { serverGeneration: '1', sessionId: '$1', paneId: '%1' } });
  const states = new Map();
  const persistence = { read: group => states.get(group), write: (state, group) => states.set(group, state) };
  const tick = (group, time) => processFailureContinuation({
    store: persistence, scene: { sessionGroup: group, runtime: target.runtime },
    identity: async () => target, bindTarget, insertControl: store.insertControl, getControl,
    getPending: store.getNextPending, now: () => time,
  });
  for (const group of ['a', 'b']) {
    add(store, group);
    states.set(group, { failure_retry: { dueAt, runId: target.runId, sessionId: target.sessionId } });
    await tick(group, now);
    assert.equal(getControl(states.get(group).failure_retry.controlId).status, 'pending');
  }
  const ordinary = store.insertControl('Continue', { sessionGroup: 'a', requireIdle: true, appendAckSuffix: false });
  const cancelled = states.get('a').failure_retry.controlId;
  const other = states.get('b').failure_retry.controlId;
  stop(store, mode === 'single' ? 'origin' : 'a');
  assert.equal(getControl(cancelled).status, 'timeout');
  assert.equal(getControl(cancelled).last_error, 'QUEUE_CANCELLED');
  assert.equal(store.claimControl(cancelled), false);
  assert.equal(getControl(other).status, mode === 'single' ? 'timeout' : 'pending');
  assert.equal(store.getNextPendingControl(dueAt / 1000, { sessionGroups: ['a'] }).id, ordinary.id);
  await tick('a', now + 1);
  assert.equal(states.get('a').failure_retry, undefined);
});

test('stop and claim serialize across connections in either order, with a persistent pick and claim guard', t => {
  const { filename, db, dependencies, store } = fixture(t, {}, true);
  const other = new Database(filename);
  t.after(() => other.close());
  const stopper = createStore(other, dependencies);
  const claimed = add(store);
  assert.equal(store.claimConversation(claimed.id), true);
  const stalePick = add(store);
  assert.equal(store.getNextPending().id, stalePick.id);
  assert.deepEqual(stop(stopper).cancel.cancelled, [{ id: stalePick.id, channel: 'a', endpoint: 'endpoint', type: 'external' }]);
  assert.equal(status(db, claimed.id), 'running');
  assert.equal(store.claimConversation(stalePick.id), false);
  // Simulate a stale writer so the pick/claim predicates are independently exercised.
  db.prepare("UPDATE conversations SET status='pending' WHERE id=?").run(stalePick.id);
  assert.equal(store.getNextPending(), null);
  assert.equal(store.claimConversation(stalePick.id), false);
  assert.equal(store.markDelivered(claimed.id), true);
  const fresh = add(store);
  assert.equal(store.getNextPending().id, fresh.id);
  assert.equal(store.claimConversation(fresh.id), true);
});

test('requeue, failed paste, and dispatcher startup recovery respect a durable cutoff', async t => {
  const { db, store, filename, dependencies } = fixture(t, {}, true);
  const [requeued, failed, orphan] = Array.from({ length: 3 }, () => add(store));
  for (const item of [requeued, failed, orphan]) assert.equal(store.claimConversation(item.id), true);
  stop(store);
  assert.equal(store.requeueConversation(requeued.id), false);
  assert.equal(status(db, requeued.id), 'cancelled');
  assert.equal(store.failDelivery(failed.id, { maxRetries: 3 }).status, 'cancelled');
  const postStop = add(store);
  assert.equal(store.claimConversation(postStop.id), true);
  const restartDb = new Database(filename);
  t.after(() => restartDb.close());
  const restarted = createStore(restartDb, dependencies);
  const state = {};
  await initializeRouter({ state, deps: { db: restarted, readSessionMode: () => ({ mode: 'multi', keyPresent: true }) },
    diagnostic() {}, refreshScene: async () => {
      assert.equal(status(restartDb, orphan.id), 'cancelled');
      assert.equal(status(restartDb, postStop.id), 'pending');
    } });
  assert.equal(state.ready, true);
});

test('single Origin cancels all groups, preserves the global cutoff through a multi Origin stop, and clears continuation', t => {
  let mode = 'single';
  const { db, store } = fixture(t, { readConfig: () => ({ state: 'ok', config: { session_mode: mode } }) });
  const first = add(store, 'a');
  const beforeSwitch = add(store, 'b');
  const afterSwitch = add(store, 'c');
  const queued = add(store, 'b');
  assert.equal(store.claimConversation(beforeSwitch.id), true);
  assert.equal(store.claimConversation(afterSwitch.id), true);
  db.exec("INSERT INTO run_endings(session_group,run_id,reason,ended_at,continuation_pending) VALUES('origin','r','manual_restart',1,1),('b','s','manual_restart',1,1)");
  assert.deepEqual(stop(store, 'origin').cancel.cancelled.map(row => row.id), [first.id, queued.id]);
  assert.equal(store.requeueConversation(beforeSwitch.id), false);
  assert.equal(status(db, beforeSwitch.id), 'cancelled');
  assert.deepEqual(db.prepare('SELECT continuation_pending FROM run_endings ORDER BY session_group').pluck().all(), [1, 0]);
  mode = 'multi';
  const other = add(store, 'a');
  const origin = store.insertConversation('in', 'dashboard', 'origin', 'payload');
  assert.equal(origin.session_group, 'origin');
  assert.deepEqual(stop(store, 'origin', 'second').cancel.cancelled.map(row => row.id), [origin.id]);
  assert.equal(status(db, other.id), 'pending');
  assert.equal(store.requeueConversation(afterSwitch.id), false);
  assert.equal(status(db, afterSwitch.id), 'cancelled');
});

test('stop sends an internal cancellation receipt and the checkpoint frontier passes cancelled input', t => {
  const { db, store } = fixture(t);
  const first = add(store, 'a');
  add(store, 'b');
  const { inRow } = store.insertInternalMessage('b', 'a', 'do something');
  const result = stop(store);
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [first.id, inRow.id]);
  const receipt = db.prepare("SELECT * FROM conversations WHERE delivery_action='failure_receipt'").get();
  assert.equal(receipt.session_group, 'b');
  assert.match(receipt.content, /cancelled|取消/);
  assert.equal(store.getDeliveredFrontier('a'), inRow.id);
  assert.equal(store.createCheckpoint('a', inRow.id, null, { noContent: true }).end_conversation_id, inRow.id);
});

test('the router honors a stored legacy notice on the first successful delivery only', async t => {
  const storage = fixture(t, { readConfig: () => ({ state: 'ok', config: { session_mode: 'single' } }) });
  const f = deliveryFixture(t, { mode: 'single', storage });
  const { store } = f;
  const pasted = [];
  const deliver = f.delivery;
  f.deps.session.sendText = async ({ text }) => pasted.push(text);
  f.deps.formatConversation = (row, options) => formatConversation(row, options);
  const old = add(store);
  assert.equal(store.claimConversation(old.id), true);
  stop(store, 'origin', 'first', 'Old notice');
  stop(store, 'origin', 'second', 'Verbatim note. 停止。');
  assert.equal(stop(store, 'origin', 'first', 'Replay must be ignored').cancel.replayed, true);
  storage.db.prepare("UPDATE queue_cancel_cutoffs SET notice_pending=1 WHERE session_group='origin'").run();
  const first = add(store);
  const next = add(store);
  for (const row of [old, first, next]) {
    if (row !== old) assert.equal(store.claimConversation(row.id), true);
    assert.equal((await deliver.deliverConversation(row)).delivered, true, JSON.stringify(f.events));
  }
  assert.match(pasted[0], /^payload/);
  assert.match(pasted[1], /^Verbatim note\. 停止。\npayload/);
  assert.match(pasted[2], /^payload/);
  assert.equal(store.getQueueCancellationNotice('origin', next.id), null);
});

test('cancellation lists external, internal, and system inputs with their source type', t => {
  const { store } = fixture(t, { readConfig: () => ({ state: 'ok', config: { session_mode: 'single' } }) });
  const external = add(store, 'a');
  add(store, 'b');
  const { inRow: internal } = store.insertInternalMessage('b', 'a', 'internal');
  const system = store.insertConversation('in', 'system', 'origin', 'scheduled');
  const cancelled = stop(store, 'origin').cancel.cancelled;
  assert.deepEqual(cancelled.filter(row => [external.id, internal.id, system.id].includes(row.id)), [
    { id: external.id, channel: 'a', endpoint: 'endpoint', type: 'external' },
    { id: internal.id, channel: 'internal', endpoint: 'b', type: 'internal' },
    { id: system.id, channel: 'system', endpoint: 'origin', type: 'system' },
  ]);
  assert.deepEqual(stop(store, 'origin').cancel.cancelled, cancelled);
});

test('failure to enqueue the stop notice rolls back Escape, cancellation, and its receipt', t => {
  const { db, store } = fixture(t);
  const inbound = add(store);
  const targetBinding = {
    expectedRunId: 'observed', expectedSessionId: 'session',
    tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' },
  };
  const options = { requestId: 'atomic', notice: 'Continue', sendNotice: true, targetBinding };
  db.exec(`CREATE TRIGGER fail_stop_notice BEFORE INSERT ON control_queue
    WHEN NEW.content='Continue' BEGIN SELECT RAISE(ABORT, 'test rejects notice'); END`);
  assert.throws(() => store.cancelQueued('a', options), /test rejects notice/);
  assert.equal(store.getNextPending().id, inbound.id);
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: ['a'] }), null);
  assert.equal(store.getQueueCancellationReplay('a', options.requestId), null);

  db.exec('DROP TRIGGER fail_stop_notice');
  const result = store.cancelQueued('a', options);
  assert.equal(result.interrupt.status, 'queued');
  assert.equal(status(db, inbound.id), 'cancelled');
  stop(store, 'a', 'second-stop');
  assert.equal(db.prepare("SELECT status FROM control_queue WHERE content='Continue'").pluck().get(), 'pending');
});

test('Escape dedup ignores undelivered terminal rows and controls bound to another run', t => {
  let now = 10000;
  const { db, store } = fixture(t, { now: () => now });
  const bindingFor = expectedRunId => ({ expectedRunId,
    tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } });
  const enqueue = runId => store.queueBoundInterrupt('origin', { targetBinding: bindingFor(runId), deduplicate: true });
  let prior = enqueue('current');
  for (const status of ['timeout', 'failed', 'superseded']) {
    db.prepare('UPDATE control_queue SET status=? WHERE id=?').run(status, prior.id);
    const next = enqueue('current');
    assert.notEqual(next.id, prior.id, status);
    prior = next;
  }
  assert.equal(enqueue('current').id, prior.id);
  assert.notEqual(enqueue('replacement').id, prior.id);
  now += 6000;
  assert.equal(enqueue('current').id, prior.id, 'a still-pending matching Escape is reused');
});

test('a later stop supersedes an undelivered stop notice and the replacement expires', t => {
  let now = 10000;
  const { db, store } = fixture(t, { now: () => now });
  const enqueue = expectedRunId => store.queueBoundInterrupt('origin', {
    targetBinding: { expectedRunId, tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } },
    notice: 'Stop notice', deduplicate: true,
  });
  enqueue('old');
  enqueue('new');
  const notes = db.prepare("SELECT status,ack_deadline_at FROM control_queue WHERE raw_content LIKE 'stop-notice:%' ORDER BY id").all();
  assert.deepEqual(notes.map(row => row.status), ['superseded', 'pending']);
  assert.equal(notes[1].ack_deadline_at, 1810);
  db.prepare("UPDATE control_queue SET status='done' WHERE content='[KEYSTROKE]Escape'").run();
  now = 1811000;
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: ['origin'] }), null);
});
