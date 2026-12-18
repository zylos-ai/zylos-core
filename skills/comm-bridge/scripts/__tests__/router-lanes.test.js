import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture, deferred, flush } from './helpers/router-fixture.js';
const pump = async f => { for (let i = 0; i < 4; i++) { f.router.tick(); await flush(); } };

test('one blocked delivery does not prevent another ready lane or new activation', async t => {
  for (const existing of [true, false]) await t.test(`B existing=${existing}`, async t => {
    const f = routerFixture(t); f.put('origin'); f.put('a'); if (existing) f.put('b');
    const a = f.add('a'), b = f.add('b'); const hold = deferred(); const delivered = [];
    f.deps.deliverConversation = async (row, live) => { if (row.id === a.id) await hold.promise;
      delivered.push(row.id); f.db.markDelivered(row.id, { sessionId: live.sessionId }); };
    const router = f.create(); await router.initialize(); await pump(f);
    assert.equal(f.row(a.id).status, 'running'); assert.equal(f.row(b.id).status, 'delivered');
    assert.deepEqual(delivered, [b.id]);
    hold.resolve(); await router.idle(); assert.deepEqual(delivered, [b.id, a.id]);
  });
});

test('recovery control before startup prompt before triggering conversation; clear reloads identity', async t => {
  const f = routerFixture(t); f.put('origin'); const row = f.add('a');
  const launch = f.deps.session;
  f.deps.session = { ...launch, launch: async input => {
    await launch.launch(input);
    const prompt = f.db.insertControl('prompt', { sessionGroup: 'a', priority: 2, appendAckSuffix: false });
    const recovery = f.db.insertControl('recovery', { sessionGroup: 'a', priority: 0, bypassState: true, appendAckSuffix: false });
    f.current.get('a').startupControlIds = [prompt.id];
    f.calls.push(['expected', recovery.id, prompt.id]);
  } };
  const router = f.create(); await router.initialize(); await f.rounds(7);
  const expected = f.calls.find(x => x[0] === 'expected').slice(1);
  assert.deepEqual(f.calls.filter(x => x[0] === 'control').map(x => x[1]), expected);
  assert.equal(f.row(row.id).status, 'delivered');
  const prompt2 = f.db.insertControl('clear prompt', { sessionGroup: 'a', appendAckSuffix: false });
  f.put('a', { runId: f.scene.get('a').runId, sessionId: 'clear-id' });
  f.current.get('a').startupControlIds = [prompt2.id]; const later = f.add('a'); await f.rounds(4);
  assert.equal(f.row(later.id).session_id, 'clear-id');
  assert.equal(f.calls.findIndex(x => x[0] === 'control' && x[1] === prompt2.id) < f.calls.findIndex(x => x[0] === 'conversation' && x[1] === later.id), true);
});

test('stop notice comes after Escape and before other queued input', async t => {
  const f = routerFixture(t);
  f.put('origin');
  const live = f.put('a');
  f.add('a');
  const normal = f.db.insertControl('older control', { sessionGroup: 'a', priority: 0, appendAckSuffix: false });
  const stopped = f.db.cancelQueued('a', { requestId: 'stop', notice: 'Stop your earlier work', sendNotice: true,
    targetBinding: { expectedRunId: live.runId, tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } } });
  const note = f.sqlite.prepare('SELECT id FROM conversations WHERE content=?').get('[System note] Stop your earlier work');
  const fresh = f.add('a');
  const deliver = f.deps.deliverControl;
  f.deps.deliverControl = async (row, target) => {
    await deliver(row, target);
    return { delivered: true };
  };
  const router = f.create();
  await router.initialize();
  await f.rounds(5);
  assert.deepEqual(f.calls.filter(([kind]) => ['control', 'conversation'].includes(kind)), [
    ['control', stopped.interrupt.controlId], ['control', normal.id], ['conversation', note.id], ['conversation', fresh.id],
  ]);
});

test('a stop notice expires when fresh input activates a replacement and cannot launch it by itself', async t => {
  const f = routerFixture(t);
  f.add('a');
  const targetBinding = { expectedRunId: 'old-run', tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } };
  const stop = group => f.db.cancelQueued(group, { requestId: group, notice: 'Stop notice', sendNotice: true, targetBinding });
  stop('origin');
  const { interrupt } = stop('a');
  f.sqlite.prepare("UPDATE control_queue SET status='done' WHERE id=?").run(interrupt.controlId);
  assert.equal(f.db.getOriginNeed().controls.count, 0);
  const note = f.db.getNextPending({ sessionGroups: ['a'] });
  assert.equal(f.db.listPendingSessionGroups().some(row => row.sessionGroup === 'a'), false);
  const sent = [];
  const deliver = f.deps.deliverControl;
  f.deps.deliverControl = async (row, target) => {
    sent.push([row.content, target.runId]);
    await deliver(row, target);
    return { delivered: true };
  };
  const router = f.create();
  await router.initialize();
  await f.rounds(4);
  assert.equal(f.calls.some(([kind]) => kind === 'launch'), false);
  assert.equal(f.row(note.id).status, 'cancelled');
  assert.deepEqual(f.db.listPendingSessionGroups(), []);
  assert.equal(f.db.listGroupQueues({ sessionGroups: ['a'] }).groups[0]?.pending.count ?? 0, 0);
  const history = f.db.getUnsummarizedConversations('a', { upToConversationId: note.id });
  assert.deepEqual(history.map(row => row.id), [note.id]);
  assert.equal(f.db.createCheckpoint('a', note.id, 'stop recorded').end_conversation_id, note.id);
  assert.deepEqual(f.db.getRecentDeliveredConversations('a', { limit: 6 }).rows.map(row => row.id), [note.id]);
  const fresh = f.add('a');
  await f.rounds(7);
  assert.deepEqual(sent, []);
  assert.equal(f.row(note.id).status, 'cancelled');
  assert.equal(f.row(fresh.id).status, 'delivered');
});

test('unconfigured single Origin dispatches only stop controls to a live session', async t => {
  const f = routerFixture(t, { mode: 'single', keyPresent: false });
  const binding = { expectedRunId: 'run-origin', tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } };
  const ordinary = f.db.insertControl('ordinary Origin control', { sessionGroup: 'origin', priority: 0, appendAckSuffix: false });
  const supervisor = f.db.insertControl('[KEYSTROKE]Escape', {
    targetBinding: binding, priority: 0, bypassState: true, appendAckSuffix: false,
  });
  assert.equal(supervisor.session_group, null);

  const idleStop = f.db.queueBoundInterrupt('origin', { targetBinding: binding, deduplicate: true });
  assert.equal(idleStop.id, supervisor.id);
  assert.equal(f.db.getNextPendingControl(undefined, { sessionGroups: ['origin'], stopOnly: true }).id, supervisor.id);
  const busyStop = f.db.queueBoundInterrupt('origin', { targetBinding: binding, notice: 'Stop notice', deduplicate: true });
  assert.equal(busyStop.id, supervisor.id);
  const note = f.sqlite.prepare('SELECT id FROM conversations WHERE content=?').get('[System note] Stop notice');

  const observe = f.deps.readLiveIdentity;
  let observable = false;
  f.deps.readLiveIdentity = async group => observable ? observe(group) : undefined;
  const router = f.create();
  await router.initialize();
  await f.rounds(3);
  assert.equal(f.calls.some(([kind]) => kind === 'launch' || kind === 'control'), false);
  assert.equal(f.row(note.id).status, 'pending');
  observable = true;
  f.put('origin');
  await f.rounds(4);
  assert.deepEqual(f.calls.filter(([kind]) => ['control', 'conversation'].includes(kind)),
    [['control', supervisor.id], ['conversation', note.id]]);
  assert.equal(f.db.getControlById(ordinary.id).status, 'pending');

  const next = f.db.queueBoundInterrupt('origin', {
    targetBinding: { ...binding, expectedRunId: 'replacement' }, deduplicate: true,
  });
  assert.equal(f.db.getControlById(next.id).session_group, null);
});

test('an Origin drain fence blocks picking and claiming an ungrouped Escape', t => {
  const f = routerFixture(t, { mode: 'single', keyPresent: false });
  const binding = { expectedRunId: 'run-origin', tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } };
  const { id } = f.db.queueBoundInterrupt('origin', { targetBinding: binding, deduplicate: true });
  const filter = { sessionGroups: ['origin'], stopOnly: true };
  assert.equal(f.db.getNextPendingControl(undefined, filter).id, id);
  f.db.setDrainFence('origin', { reason: 'manual_restart', runId: binding.expectedRunId });
  assert.equal(f.db.getNextPendingControl(undefined, filter), null);
  assert.equal(f.db.claimControl(id), false);
  f.db.clearDrainFence('origin', { expectedReason: 'manual_restart', expectedRunId: binding.expectedRunId });
  assert.equal(f.db.claimControl(id), true);
});

test('a single-session lane can deliver inbound with no keyPresent field on its state', async t => {
  const f = routerFixture(t, { mode: 'single' });
  f.put('origin');
  const inbound = f.add('telegram');
  const router = f.create();
  await router.initialize();
  delete router.state.keyPresent;
  await f.rounds(3);
  assert.equal(f.row(inbound.id).status, 'delivered');
});
