import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture } from '../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { handleCoreAction } from '../src/lib/core-actions.js';
import { createGroupActions } from '../src/lib/workbench/group-actions.js';
import { defaultStopNotice, readSandboxControlBody, interruptSession } from '../src/lib/workbench/stop-all.js';

const group = 'test:room';
const requestId = '5656af56-1571-4703-8630-3165572c847a';
const body = { cancelQueued: true, requestId };
const enqueue = store => store.insertConversation('in', 'test', 'endpoint', 'queued', { groupName: 'room' });
const readSessionMode = () => ({ mode: 'multi', keyPresent: true });
const observe = async ({ sessionGroup }) => ({
  sessionGroup, runId: 'observed', runtime: 'claude', busy: true,
  currentSession: { runId: 'observed', sessionId: 'session' },
  tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' },
});
const json = value => Readable.from([Buffer.from(JSON.stringify(value))]);

test('sandbox accepts stop-all with notice and without a run; rejected fields remain rejected', async t => {
  const { store } = fixture(t, { resolveTarget: async () => null });
  const queued = enqueue(store);
  let originCalls = 0;
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    handleCoreAction: async () => { originCalls++; return { ok: false, error: 'TARGET_REQUIRED' }; },
    execute: async () => assert.fail('no run must not send Escape'), now: () => 0 });
  assert.deepEqual(await readSandboxControlBody(json({}), 'interrupt'), {});
  for (const bad of [{ runId: '' }, { sessionId: 3 }, { notice: 'ordinary' }])
    await assert.rejects(readSandboxControlBody(json(bad), 'interrupt'), { statusCode: 400 });
  const input = await readSandboxControlBody(json({ ...body, notice: ' platform notice ' }), 'interrupt');
  const result = await action(group, 'interrupt', input);
  assert.deepEqual(result.interrupt, { status: 'skipped', reason: 'no_target', controlId: null });
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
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
    loadCoreModule: async () => ({ readSessionMode }), now: () => 0 });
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
});

test('concurrent replays queue one Escape and one standalone notice with the original cutoff', async t => {
  const { db, store } = fixture(t, { resolveTarget: observe });
  const first = enqueue(store);
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
    now: () => Date.UTC(2026, 0, 1, 5, 12),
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
  assert.equal(db.prepare('SELECT status FROM conversations WHERE id=?').pluck().get(fresh.id), 'pending');

  const [escape] = db.prepare('SELECT * FROM control_queue').all();
  const note = store.getNextPending();
  assert.ok(note.id > initial.cancel.cutoffId);
  assert.equal(note.channel, 'system');
  assert.equal(note.endpoint_id, '');
  assert.equal(note.session_group, group);
  assert.equal(note.priority, -1);
  assert.equal(escape.id, initial.interrupt.controlId);
  assert.equal(escape.content, '[KEYSTROKE]Escape');
  assert.equal(note.content, defaultStopNotice(Date.UTC(2026, 0, 1, 5, 12)));
  assert.match(note.content, /^\[System note\] The user stopped your current work in this conversation at 13:12 \(\+08:00\)\./);
  assert.equal(note.require_idle, 0);
  assert.equal(note.session_id, null);
});

test('Origin still cancels inbound and interrupts the current run even with a stale hint', async t => {
  const { store } = fixture(t, { resolveTarget: observe });
  const queued = store.insertConversation('in', 'dashboard', 'origin', 'queued');
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
  });
  const result = await action('origin', 'interrupt', { ...body, runId: 'old' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  assert.equal(result.interrupt.status, 'queued');
  assert.equal(result.data.targetBinding.expectedRunId, 'observed');
});

test('expiring only a failure-retry Continue yields an empty cancellation list', async t => {
  const { db, store } = fixture(t);
  const queued = enqueue(store);
  assert.equal(store.claimConversation(queued.id), true);
  assert.equal(store.markDelivered(queued.id), true);
  const control = store.insertControl('Continue', {
    sessionGroup: group, priority: 0, requireIdle: true, appendAckSuffix: false, availableAt: 1000,
    targetBinding: { expectedRunId: 'observed', expectedSessionId: 'session',
      tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } },
  });
  const action = createGroupActions({
    loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }),
  });
  const result = await action(group, 'interrupt', body);
  assert.equal(result.cancel.count, 0);
  assert.equal(db.prepare('SELECT status FROM control_queue WHERE id=?').pluck().get(control.id), 'timeout');
  assert.deepEqual(result.cancel.cancelled, []);
});

test('current-target interrupts deduplicate concurrent and recent Escapes within each group', async t => {
  let clock = 10000;
  const { db, store } = fixture(t, { now: () => clock,
    resolveTarget: async input => ({ ...await observe(input), busy: true }) });
  enqueue(store);
  store.insertConversation('in', 'test', 'other', 'queued', { groupName: 'other' });
  const invoke = (requestId, sessionGroup = group, hints = {}) => interruptSession(store, sessionGroup, {
    cancelQueued: true, requestId, ...hints,
  }, {
    targetGroup: sessionGroup, onInterrupt: () => {},
    now: () => clock,
  });
  const [first, concurrent] = await Promise.all([invoke('one'), invoke('two')]);
  assert.equal(first.interrupt.status, 'queued');
  assert.equal(concurrent.interrupt.controlId, first.interrupt.controlId);
  assert.equal(first.data.targetBinding.expectedRunId, 'observed');
  assert.equal(first.data.targetBinding.expectedSessionId, 'session');
  const rows = () => db.prepare('SELECT * FROM control_queue WHERE session_group=? ORDER BY id').all(group);
  assert.equal(rows().length, 1);
  const escape = first.interrupt.controlId;
  const settle = () => db.prepare("UPDATE control_queue SET status='done',updated_at=? WHERE id=?").run(clock / 1000, escape);
  clock = 12000;
  settle();
  clock = 16000;
  assert.equal((await invoke('recent', group, { runId: 'stale', sessionId: 'stale' })).interrupt.controlId, escape);
  assert.equal((await invoke('one')).cancel.replayed, true);
  assert.equal(rows().length, 1);
  assert.notEqual((await invoke('other', 'test:other')).interrupt.controlId, escape);

  clock = 17000;
  const boundary = await invoke('boundary');
  assert.notEqual(boundary.interrupt.controlId, escape, 'the five-second boundary admits anew');
  assert.equal(rows().length, 2);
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
  const result = await interruptSession(store, group, body, { targetGroup: group, now: () => 12000,
    onInterrupt: () => {} });
  assert.equal(result.interrupt.controlId, supervisor.id);
  assert.equal(store.getNextPendingControl(undefined, { sessionGroups: [group] }).id, supervisor.id);
  assert.equal(db.prepare('SELECT COUNT(*) FROM control_queue').pluck().get(), 1);
  assert.equal(store.getNextPending().priority, -1);
});

for (const cancelQueued of [false, true]) {
  const action = cancelQueued ? 'stop with queue cancellation' : 'ordinary interrupt';
  const input = cancelQueued ? body : {};

  test(`${action} queues a notice bound to the same READY identity as Escape for an idle session`, async t => {
    const { db, store } = fixture(t, {
      resolveTarget: async options => ({ ...await observe(options), busy: false }),
    });
    enqueue(store);
    const result = await interruptSession(store, group, input, { targetGroup: group, now: () => 0 });
    const controls = db.prepare('SELECT * FROM control_queue').all();
    assert.equal(controls.length, 1);
    const [escape] = controls;
    const notice = store.getNextPending();
    assert.equal(result.controlId, escape.id);
    assert.equal(escape.content, '[KEYSTROKE]Escape');
    assert.equal(notice.content, defaultStopNotice(0));
    assert.equal(notice.session_id, null);
    assert.equal(notice.require_idle, 0);
    assert.deepEqual(result.data.targetBinding, {
      expectedRunId: 'observed', expectedSessionId: 'session',
      tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' },
    });
  });

  test(`${action} queues only Escape for a starting session`, async t => {
    const { db, store } = fixture(t, {
      resolveTarget: async options => ({ ...await observe(options), currentSession: null, busy: false }),
    });
    enqueue(store);
    const result = await interruptSession(store, group, input, { targetGroup: group });
    assert.equal(result.submission, 'submitted');
    assert.equal(result.data.targetBinding.expectedRunId, 'observed');
    assert.equal(result.data.targetBinding.expectedSessionId, undefined);
    assert.deepEqual(db.prepare('SELECT content FROM control_queue').pluck().all(), ['[KEYSTROKE]Escape']);
  });
}

test('an absent session gets no controls from either stop entry point', async t => {
  const { db, store } = fixture(t, { resolveTarget: async () => null });
  enqueue(store);
  const invoke = (requestId, hints) => interruptSession(store, group, { cancelQueued: true, requestId, ...hints }, {
    targetGroup: group, onInterrupt: () => {},
    now: Date.now,
  });
  const ordinary = await interruptSession(store, group, {}, { targetGroup: group });
  assert.equal(ordinary.rejectionCode, 'TARGET_NOT_RUNNING');
  const stopped = await invoke('absent');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.cancel.count, 1);
  assert.deepEqual(stopped.interrupt, { status: 'skipped', reason: 'no_target', controlId: null });
  assert.deepEqual((await invoke('absent-hint', { runId: 'gone' })).interrupt,
    { status: 'rejected', reason: 'TARGET_NOT_RUNNING', controlId: null, currentRunId: null });
  assert.equal(db.prepare('SELECT COUNT(*) FROM control_queue').pluck().get(), 0);
});

test('stop-all replaces a cancelled pending notice when it reuses Escape', async t => {
  const { db, store } = fixture(t, { resolveTarget: observe });
  const inbound = enqueue(store);
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }) });
  const first = await action(group, 'interrupt', body);
  const original = store.getNextPending();
  assert.ok(original.id > inbound.id);

  const second = await action(group, 'interrupt', {
    ...body, requestId: '5656af56-1571-4703-8630-3165572c847b',
  });
  assert.equal(second.interrupt.controlId, first.interrupt.controlId);
  assert.deepEqual(second.cancel.cancelled.map(row => row.id), [original.id]);
  const pending = db.prepare("SELECT id FROM conversations WHERE direction='in' AND status='pending'").pluck().all();
  assert.equal(pending.length, 1);
  assert.ok(pending[0] > second.cancel.cutoffId);
});

test('stop-all reuses Escape without replacing a delivered notice', async t => {
  let clock = 10000;
  const { db, store } = fixture(t, { resolveTarget: observe, now: () => clock });
  enqueue(store);
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode }) });
  const first = await action(group, 'interrupt', body);
  db.prepare("UPDATE control_queue SET status='done' WHERE id=?").run(first.interrupt.controlId);
  const notice = store.getNextPending();
  assert.equal(store.claimConversation(notice.id), true);
  assert.equal(store.markDelivered(notice.id, { sessionId: 'session' }), true);

  clock += 1000;
  const second = await action(group, 'interrupt', {
    ...body, requestId: '5656af56-1571-4703-8630-3165572c847b',
  });
  assert.equal(second.interrupt.controlId, first.interrupt.controlId);
  assert.equal(store.getNextPending(), null);
  assert.deepEqual(db.prepare("SELECT id FROM conversations WHERE channel='system'").pluck().all(), [notice.id]);
});

for (const keyPresent of [true, false]) {
  test(`direct Origin interrupt binds current identity with mode key ${keyPresent}`, async t => {
    let present = true;
    const { db, store } = fixture(t, {
      readConfig: () => ({ state: 'ok', config: keyPresent ? { session_mode: 'single' } : {} }),
      resolveTarget: async input => {
        assert.equal(input.sessionGroup, keyPresent ? 'origin' : null);
        if (!present) return null;
        return { ...await observe(input), sessionGroup: input.sessionGroup ?? undefined };
      },
    });
    const invoke = input => handleCoreAction('interrupt', input, {}, {
      readMode: () => ({ mode: keyPresent ? 'single' : null, keyPresent }),
      loadCancellationStore: async () => store,
    });
    const result = await invoke({});
    assert.equal(result.ok, true);
    assert.equal(result.data.targetBinding.expectedRunId, 'observed');
    assert.equal((await invoke({ runId: 'stale' })).controlId, result.controlId);
    assert.equal(db.prepare('SELECT count(*) FROM control_queue').pluck().get(), 1);
    assert.equal(db.prepare("SELECT count(*) FROM conversations WHERE channel='system'").pluck().get(), 1);
    present = false;
    const absent = await invoke({});
    assert.equal(absent.submission, 'rejected');
    assert.equal(absent.rejectionCode, 'TARGET_NOT_RUNNING');
    assert.equal(db.prepare('SELECT count(*) FROM control_queue').pluck().get(), 1);
    assert.equal(db.prepare("SELECT count(*) FROM conversations WHERE channel='system'").pluck().get(), 1);
  });
}

test('a caller notice with 500 characters after trimming is accepted and stored trimmed', async t => {
  const { db, store } = fixture(t, { resolveTarget: observe });
  enqueue(store);
  const note = '[系统提示] ' + '文'.repeat(493);
  assert.equal([...note].length, 500);
  const input = await readSandboxControlBody(json({ ...body, notice: ` ${note} ` }), 'interrupt');
  await interruptSession(store, group, input, { targetGroup: group });
  assert.equal(db.prepare("SELECT content FROM conversations WHERE channel='system' AND endpoint_id=''").pluck().get(), note);
});
