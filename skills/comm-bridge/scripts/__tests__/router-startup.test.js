import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSessionPoolBaseline } from '../../../../cli/lib/session-pool-config.js';
import { createFailureAlertSender } from '../failure-alert.js';
import { MAX_RETRIES } from '../c4-config.js';
import { routerFixture } from './helpers/router-fixture.js';

test('pool baseline uses environment then file then memory, minimum one', () => {
  const hardware = { platform: 'darwin', totalMemoryBytes: 8 * 1024 ** 3 };
  assert.deepEqual(resolveSessionPoolBaseline({ ...hardware, env: {}, config: {} }), { k: 6, fixed: false });
  assert.equal(resolveSessionPoolBaseline({ ...hardware, env: { ZYLOS_SESSION_POOL_SIZE: '25' }, config: { session_pool_size: 3 } }).k, 25);
  for (const value of ['0', '-1', '1.5', 'bogus', true, null]) {
    assert.equal(resolveSessionPoolBaseline({ ...hardware, env: { ZYLOS_SESSION_POOL_SIZE: value }, config: { session_pool_size: 3 } }).k, 3);
    assert.equal(resolveSessionPoolBaseline({ ...hardware, env: {}, config: { session_pool_size: value } }).k, 6);
  }
  assert.equal(resolveSessionPoolBaseline({ platform: 'darwin', totalMemoryBytes: 1024 ** 3, env: {}, config: {} }).k, 1);
});

test('router startup expires only running controls without an ack deadline', async t => {
  const f = routerFixture(t);
  f.put('origin');
  const orphan = f.db.insertControl('startup prompt', { sessionGroup: 'origin', appendAckSuffix: false });
  const awaitingAck = f.db.insertControl('heartbeat', { sessionGroup: 'origin', ackDeadlineAt: f.now() / 1000 + 300 });
  assert.equal(f.db.claimControl(orphan.id), true);
  assert.equal(f.db.claimControl(awaitingAck.id), true);
  const heartbeatBefore = f.db.getControlById(awaitingAck.id);
  f.advance(1000);

  await f.create().initialize();

  const expired = f.db.getControlById(orphan.id);
  assert.equal(expired.status, 'timeout');
  assert.equal(expired.last_error, 'ORPHAN_EXPIRED');
  assert.equal(expired.updated_at, f.now() / 1000);
  assert.deepEqual(f.db.getControlById(awaitingAck.id), heartbeatBefore);
  assert.equal(f.db.countNonTerminalControls({ sessionGroup: 'origin' }).running, 1);
  const summary = f.events.find(event => event.event === 'orphan_recovery_summary');
  assert.deepEqual(summary.controlsExpired, { ids: [orphan.id], count: 1 });
});

test('startup recovery preserves an exhausted stop notice without a failure alert', async t => {
  const f = routerFixture(t);
  const live = f.put('origin');
  f.db.queueBoundInterrupt('origin', {
    notice: 'Stop earlier work',
    targetBinding: { expectedRunId: live.runId, expectedSessionId: live.sessionId,
      tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } },
  });
  const note = f.db.getNextPending();
  f.sqlite.prepare('UPDATE conversations SET retry_count=? WHERE id=?').run(MAX_RETRIES - 1, note.id);
  assert.equal(f.db.claimConversation(note.id), true);
  const alerts = [];
  f.deps.sendFailureAlert = id => alerts.push(id);
  await f.create().initialize();
  const recovered = f.row(note.id);
  assert.equal(recovered.status, 'cancelled');
  assert.equal(recovered.delivery_action, note.delivery_action);
  assert.deepEqual(alerts, []);
  assert.deepEqual(f.db.getRecentDeliveredConversations('origin', { limit: 6 }).rows.map(row => row.id), [note.id]);

  const emitAlert = createFailureAlertSender({
    db: { reserveStatusNoticeCooldown: () => assert.fail('stop notice must not reserve an alert') },
    notifyOwner: () => assert.fail('stop notice must not alert the owner'),
  });
  await emitAlert(recovered);
});

test('startup waits for an observable identity before retiring a pending stop notice', async t => {
  const f = routerFixture(t);
  const group = 'a';
  const original = f.put(group);
  f.db.queueBoundInterrupt(group, {
    notice: 'Stop earlier work',
    targetBinding: { expectedRunId: original.runId, expectedSessionId: original.sessionId,
      tmuxTarget: { serverGeneration: 'server', sessionId: '$1', paneId: '%1' } },
  });
  const note = f.db.getNextPending({ sessionGroups: [group] });
  const observe = f.deps.readLiveIdentities;
  f.deps.readLiveIdentities = async () => new Map();
  const router = f.create();
  await router.initialize();
  await router.idle();
  assert.equal(f.row(note.id).status, 'pending');
  assert.equal(f.db.getDeliveredFrontier(group), note.id - 1);

  f.deps.readLiveIdentities = observe;
  f.put(group, { runId: 'replacement-run' });
  await f.rounds(4);
  assert.equal(f.row(note.id).status, 'cancelled');
  assert.deepEqual(f.db.getUnsummarizedConversations(group, { upToConversationId: note.id }).map(row => row.id), [note.id]);
  assert.equal(f.calls.some(([kind, id]) => kind === 'conversation' && id === note.id), false);
});
