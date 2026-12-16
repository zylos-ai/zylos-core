import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture } from '../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { createGroupActions } from '../src/lib/workbench/group-actions.js';
import { defaultStopNotice, readSandboxControlBody } from '../src/lib/workbench/stop-all.js';

const group = 'test:room';
const requestId = '5656af56-1571-4703-8630-3165572c847a';
const body = { cancelQueued: true, requestId };
const enqueue = store => store.insertConversation('in', 'test', 'endpoint', 'queued', { groupName: 'room' });
const json = value => Readable.from([Buffer.from(JSON.stringify(value))]);

test('sandbox accepts stop-all with notice and without a run; rejected fields remain rejected', async t => {
  const { store } = fixture(t);
  const queued = enqueue(store);
  let originCalls = 0;
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode: () => ({ mode: 'multi' }) }),
    handleCoreAction: async () => { originCalls++; return { ok: false, error: 'TARGET_REQUIRED' }; },
    execute: async () => assert.fail('no run must not send Escape'), now: () => 0 });
  const input = await readSandboxControlBody(json({ ...body, notice: ' platform notice ' }), 'interrupt');
  const result = await action(group, 'interrupt', input);
  assert.deepEqual(result.interrupt, { status: 'skipped', reason: 'no_target', controlId: null });
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  const fresh = enqueue(store);
  assert.deepEqual(store.getQueueCancellationNotice(group, fresh.id), { requestId, notice: ' platform notice ' });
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
    loadCoreModule: async () => ({ readSessionMode: () => ({ mode: 'multi' }) }), now: () => 0 });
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
  assert.equal(store.getQueueCancellationNotice(group, enqueue(store).id).notice, defaultStopNotice(0));
});

test('replay returns the original receipt and never sends a second Escape or advances the cutoff', async t => {
  const { store } = fixture(t);
  const first = enqueue(store);
  let submitted = 0;
  let release;
  let begin;
  const started = new Promise(resolve => { begin = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const action = createGroupActions({ zylosDir: process.env.ZYLOS_DIR, loadCancellationStore: async () => store, now: () => Date.UTC(2026, 0, 1, 5, 12),
    loadCoreModule: async () => ({ readSessionMode: () => ({ mode: 'multi' }) }),
    execute: async (_binary, argv) => {
      submitted++;
      assert.ok(argv.includes('[KEYSTROKE]Escape'));
      assert.ok(argv.includes('observed'));
      assert.equal(store.getNextPending(), null);
      begin();
      await blocked;
      return { stdout: '{"ok":true,"data":{"id":42}}' };
    } });
  const input = { ...body, runId: 'observed' };
  const firstCall = action(group, 'interrupt', input);
  await Promise.race([started, firstCall.then(() => assert.fail('stop returned before submitting Escape'))]);
  const fresh = enqueue(store);
  const pendingReplay = await action(group, 'interrupt', { ...input, notice: 'replay ignored' });
  assert.equal(pendingReplay.cancel.replayed, true);
  assert.equal(pendingReplay.interrupt.status, 'unknown');
  release();
  const initial = await firstCall;
  assert.deepEqual(initial.interrupt, { status: 'queued', reason: null, controlId: 42 });
  const replay = await action(group, 'interrupt', input);
  assert.deepEqual(replay, { ...initial, cancel: { ...initial.cancel, replayed: true } });
  assert.equal(replay.cancel.cutoffId, first.id);
  assert.equal(submitted, 1);
  assert.equal(store.getNextPending().id, fresh.id);
  const notice = store.getQueueCancellationNotice(group, fresh.id).notice;
  assert.match(notice, /^\[System note\] The owner stopped all of your earlier replies in this conversation at 13:12 \(\+08:00\)\./);
  assert.match(notice, /background tasks.*Handle new messages normally.*explicitly asks/);
});

test('Origin returns cancellation when the existing Escape path rejects a stale run', async t => {
  const { store } = fixture(t);
  const queued = store.insertConversation('in', 'dashboard', 'origin', 'queued');
  let called = false;
  const action = createGroupActions({ loadCancellationStore: async () => store,
    loadCoreModule: async () => ({ readSessionMode: () => ({ mode: 'multi' }) }),
    handleCoreAction: async (name, input) => {
      called = true;
      assert.equal(name, 'interrupt');
      assert.equal(input.runId, 'old');
      return { ok: false, rejectionCode: 'TARGET_MISMATCH', currentRunId: 'current' };
    } });
  const result = await action('origin', 'interrupt', { ...body, runId: 'old' });
  assert.equal(called, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cancel.cancelled.map(row => row.id), [queued.id]);
  assert.deepEqual(result.interrupt, { status: 'rejected', reason: 'TARGET_MISMATCH', controlId: null, currentRunId: 'current' });
});
