import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture } from '../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { createGroupActions } from '../src/lib/workbench/group-actions.js';
import { defaultStopNotice, prepareCurrentInterrupt, readSandboxControlBody, stopAll } from '../src/lib/workbench/stop-all.js';

const group = 'test:room';
const requestId = '5656af56-1571-4703-8630-3165572c847a';
const body = { cancelQueued: true, requestId };
const enqueue = store => store.insertConversation('in', 'test', 'endpoint', 'queued', { groupName: 'room' });
const readSessionMode = () => ({ mode: 'multi', keyPresent: true });
const observe = async ({ sessionGroup }) => ({
  sessionGroup, runId: 'observed', runtime: 'claude',
  currentSession: { runId: 'observed', sessionId: 'session' },
  tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' },
});
const json = value => Readable.from([Buffer.from(JSON.stringify(value))]);

test('sandbox accepts stop-all with notice and without a run; rejected fields remain rejected', async t => {
  const { store } = fixture(t);
  const queued = enqueue(store);
  let originCalls = 0;
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    handleCoreAction: async () => { originCalls++; return { ok: false, error: 'TARGET_REQUIRED' }; },
    execute: async () => assert.fail('no run must not send Escape'), sendCancellationReceipts: async () => {}, now: () => 0 });
  const input = await readSandboxControlBody(json({ ...body, notice: ' platform notice ' }), 'interrupt');
  const result = await action(group, 'interrupt', input);
  assert.deepEqual(result.interrupt, { status: 'skipped', reason: 'no_target', controlId: null });
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  const fresh = enqueue(store);
  assert.equal(store.getQueueCancellationNotice(group, fresh.id), null);
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: [group] }), null);
  const origin = await action('origin', 'interrupt', { ...body, requestId: '280ac919-d446-486c-a010-50134faed6b9' });
  assert.equal(origin.interrupt.status, 'skipped');
  assert.equal(originCalls, 0);
  for (const invalid of [{ ...body, requestId: 'bad UUID' }, { cancelQueued: true }, { ...body, unknown: true }]) {
    await assert.rejects(readSandboxControlBody(json(invalid), 'interrupt'), { code: 'INVALID_ARGUMENT', statusCode: 400 });
  }
  await assert.rejects(readSandboxControlBody(json({ ...body, runId: 'r' }), 'restart'), { statusCode: 400 });
});

test('main and sandbox return INVALID_NOTICE before mutating the queue and allow a retry with the default', async t => {
  const { store } = fixture(t);
  const queued = enqueue(store);
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }), sendCancellationReceipts: async () => {}, now: () => 0 });
  for (const invalid of [
    { ...body, notice: '' }, { ...body, notice: '   ' }, { ...body, notice: 8 },
    { ...body, notice: 'x'.repeat(501) }, { ...body, notice: 'a\nb' }, { ...body, notice: 'a\r' },
    { ...body, notice: '<x' }, { ...body, notice: 'x>' }, { ...body, notice: 'a\x00b' },
    { ...body, notice: 'a\u0085b' }, { ...body, notice: 'a\u2028b' },
    { runId: 'run', notice: 'missing cancel flag' }, { ...body, cancelQueued: false, notice: 'false flag' },
  ]) {
    const error = { code: 'INVALID_NOTICE', statusCode: 400 };
    await assert.rejects(action(group, 'interrupt', invalid), error);
    await assert.rejects(readSandboxControlBody(json(invalid), 'interrupt'), error);
    assert.equal(store.getNextPending().id, queued.id);
  }
  const result = await action(group, 'interrupt', body);
  assert.equal(result.cancel.replayed, false);
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  assert.equal(store.getQueueCancellationNotice(group, enqueue(store).id), null);
});

test('concurrent replays queue one Escape and one standalone notice with the original cutoff', async t => {
  const { db, store } = fixture(t, { resolveTarget: observe });
  const first = enqueue(store);
  let notified = 0;
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    now: () => Date.UTC(2026, 0, 1, 5, 12),
    sendCancellationReceipts: async () => { notified++; },
  });
  const input = { ...body, runId: 'observed' };
  const [initial, concurrent] = await Promise.all([action(group, 'interrupt', input), action(group, 'interrupt', input)]);
  assert.equal(initial.cancel.replayed, false);
  assert.equal(concurrent.cancel.replayed, true);
  assert.equal(initial.interrupt.status, 'queued');
  const fresh = enqueue(store);
  const replay = await action(group, 'interrupt', { ...input, notice: 'replay ignored' });
  assert.deepEqual(replay, { ...initial, cancel: { ...initial.cancel, replayed: true } });
  assert.equal(replay.cancel.cutoffId, first.id);
  assert.equal(notified, 1);
  assert.equal(store.getNextPending().id, fresh.id);

  const [escape, note] = db.prepare('SELECT * FROM control_queue ORDER BY priority').all();
  assert.equal(escape.id, initial.interrupt.controlId);
  assert.equal(escape.content, '[KEYSTROKE]Escape');
  assert.equal(note.content, defaultStopNotice(Date.UTC(2026, 0, 1, 5, 12)));
  assert.match(note.content, /^\[System note\] The user stopped your current work in this conversation at 13:12 \(\+08:00\)\./);
  assert.equal(note.require_idle, 1);
  assert.equal(note.target_binding, null);
  assert.equal(store.getQueueCancellationNotice(group, fresh.id), null);
});

test('Origin still cancels inbound when the target run has changed', async t => {
  const { store } = fixture(t, { resolveTarget: observe });
  const queued = store.insertConversation('in', 'dashboard', 'origin', 'queued');
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    sendCancellationReceipts: async () => {},
  });
  const result = await action('origin', 'interrupt', { ...body, runId: 'old' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  assert.deepEqual(result.interrupt, { status: 'rejected', reason: 'TARGET_MISMATCH', controlId: null, currentRunId: 'observed' });
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: ['origin'] }), null);
});

test('a receipt send failure after cancellation does not change the successful result', async t => {
  const { store } = fixture(t);
  const queued = enqueue(store);
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    sendCancellationReceipts: async records => {
      assert.equal(store.getNextPending(), null);
      assert.equal(records[0].id, queued.id);
      throw Error('send failed');
    },
  });
  const result = await action(group, 'interrupt', body);
  assert.equal(result.ok, true);
  assert.equal(result.cancel.count, 1);
});

test('expiring only a failure-retry Continue sends no receipt', async t => {
  const { db, store } = fixture(t);
  const queued = enqueue(store);
  assert.equal(store.claimConversation(queued.id), true);
  assert.equal(store.markDelivered(queued.id), true);
  const control = store.insertControl('Continue', {
    sessionGroup: group, priority: 0, requireIdle: true, appendAckSuffix: false, availableAt: 1000,
    targetBinding: { expectedRunId: 'observed', expectedSessionId: 'session',
      tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } },
  });
  let sent = 0;
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    sendCancellationReceipts: async () => { sent++; },
  });
  const result = await action(group, 'interrupt', body);
  assert.equal(result.cancel.count, 0);
  assert.equal(db.prepare('SELECT status FROM control_queue WHERE id=?').pluck().get(control.id), 'timeout');
  assert.equal(sent, 0);
});

test('current-target interrupts deduplicate concurrent and recent Escapes within each group', async t => {
  let clock = 10000;
  const { db, store } = fixture(t, { now: () => clock,
    resolveTarget: async input => ({ ...await observe(input), busy: true }) });
  enqueue(store);
  store.insertConversation('in', 'test', 'other', 'queued', { groupName: 'other' });
  const invoke = (requestId, sessionGroup = group, hints = {}) => stopAll(store, sessionGroup, {
    requestId, ...hints,
  }, {
    targetGroup: sessionGroup, prepareInterrupt: prepareCurrentInterrupt, onInterrupt: () => {},
    now: () => clock, sendCancellationReceipts: async () => {},
  });
  const [first, concurrent] = await Promise.all([invoke('one'), invoke('two')]);
  assert.equal(first.interrupt.status, 'queued');
  assert.equal(concurrent.interrupt.controlId, first.interrupt.controlId);
  assert.equal(first.data.targetBinding.expectedRunId, 'observed');
  assert.equal(first.data.targetBinding.expectedSessionId, 'session');
  const rows = () => db.prepare('SELECT * FROM control_queue WHERE session_group=? ORDER BY id').all(group);
  assert.equal(rows().length, 2);
  const escape = first.interrupt.controlId;
  const settle = () => db.prepare("UPDATE control_queue SET status='done',updated_at=? WHERE id=?").run(clock / 1000, escape);
  clock = 12000;
  settle();
  clock = 16000;
  assert.equal((await invoke('recent', group, { runId: 'stale', sessionId: 'stale' })).interrupt.controlId, escape);
  assert.equal((await invoke('one')).cancel.replayed, true);
  assert.equal(rows().length, 2);
  assert.notEqual((await invoke('other', 'test:other')).interrupt.controlId, escape);

  clock = 17000;
  const boundary = await invoke('boundary');
  assert.notEqual(boundary.interrupt.controlId, escape, 'the five-second boundary admits anew');
  assert.equal(rows().length, 4);
  db.prepare("UPDATE control_queue SET status='done',updated_at=? WHERE id=?").run(17, boundary.interrupt.controlId);
  clock = 23000;
  assert.notEqual((await invoke('later')).interrupt.controlId, boundary.interrupt.controlId);
});

test('a supervisor Escape is reused and stays ahead of a newly queued stop notice', async t => {
  const { db, store } = fixture(t, { now: () => 12000,
    resolveTarget: async input => ({ ...await observe(input), busy: true }) });
  enqueue(store);
  const supervisor = store.insertControl('[KEYSTROKE]Escape', {
    sessionGroup: group, priority: 0, bypassState: true, appendAckSuffix: false,
    targetBinding: JSON.parse((await store.observeCurrentInterruptTarget(group)).targetBinding),
  });
  const result = await stopAll(store, group, body, { targetGroup: group, now: () => 12000,
    prepareInterrupt: prepareCurrentInterrupt, onInterrupt: () => {}, sendCancellationReceipts: async () => {} });
  assert.equal(result.interrupt.controlId, supervisor.id);
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: [group] }).id, supervisor.id);
  assert.equal(db.prepare('SELECT COUNT(*) FROM control_queue').pluck().get(), 2);
});

test('a current idle session gets Escape only and an absent session gets no controls', async t => {
  let present = true;
  const { db, store } = fixture(t, { resolveTarget: async input => present ? observe(input) : null });
  enqueue(store);
  const invoke = (requestId, hints) => stopAll(store, group, { requestId, ...hints }, {
    targetGroup: group, prepareInterrupt: prepareCurrentInterrupt, onInterrupt: () => {},
    now: Date.now, sendCancellationReceipts: async () => {},
  });
  assert.equal((await invoke('idle')).interrupt.status, 'queued');
  assert.deepEqual(db.prepare('SELECT content FROM control_queue').pluck().all(), ['[KEYSTROKE]Escape']);
  present = false;
  assert.deepEqual((await invoke('absent')).interrupt, { status: 'skipped', reason: 'no_target', controlId: null });
  assert.deepEqual((await invoke('absent-hint', { runId: 'gone' })).interrupt,
    { status: 'rejected', reason: 'TARGET_NOT_RUNNING', controlId: null, currentRunId: null });
  assert.equal(db.prepare('SELECT COUNT(*) FROM control_queue').pluck().get(), 1);
});
