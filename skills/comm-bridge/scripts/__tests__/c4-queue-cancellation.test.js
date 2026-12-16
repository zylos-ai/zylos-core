import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createStore } from '../c4-v2-store.js';
import { initializeRouter } from '../router/startup.js';
import { formatConversation } from '../router/format.js';
import { fixture } from './c4-v2-test-helpers.js';
import { deliveryFixture } from './helpers/session-delivery-fixture.js';

const add = (store, group = 'a') => store.insertConversation('in', group, 'endpoint', 'payload');
const stop = (store, group = 'a', requestId = 'request', notice = 'Stop earlier replies.') =>
  store.cancelQueued(group, { requestId, notice, interrupt: { status: 'skipped' } });
const status = (db, id) => db.prepare('SELECT status FROM conversations WHERE id=?').pluck().get(id);

test('stop and claim serialize across connections in either order, with a persistent pick and claim guard', t => {
  const { filename, db, dependencies, store } = fixture(t, {}, true);
  const other = new Database(filename);
  t.after(() => other.close());
  const stopper = createStore(other, dependencies);
  const claimed = add(store);
  assert.equal(store.claimConversation(claimed.id), true);
  const stalePick = add(store);
  assert.equal(store.getNextPending().id, stalePick.id);
  assert.deepEqual(stop(stopper).cancel.cancelled, [{ id: stalePick.id, channel: 'a', endpoint: 'endpoint' }]);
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

test('the router pastes the latest pending notice verbatim on the first successful delivery only', async t => {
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
