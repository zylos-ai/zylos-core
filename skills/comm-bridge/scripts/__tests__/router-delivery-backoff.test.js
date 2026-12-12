import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture } from './helpers/router-fixture.js';

function setup(t, { mode = 'multi', timeout = false } = {}) {
  const f = routerFixture(t, { mode, poolSize: 1 });
  const group = mode === 'single' ? 'origin' : 'a';
  if (mode === 'multi') f.put('origin');
  const row = f.add(mode === 'single' ? 'system' : group);
  const launch = f.deps.session.launch;
  let failing = true;
  f.deps.session.launch = async input => {
    if (!failing || input.sessionGroup !== group) return launch(input);
    f.calls.push(['launch', input]);
    if (timeout) f.put(group, { ready: false, runId: input.runId });
    else throw Object.assign(Error('injected launch failure'), { code: 'START_FAILED' });
  };
  f.deps.deliverConversation = async (row, live) => {
    f.calls.push(['conversation', row.id]);
    return { delivered: f.db.markDelivered(row.id, { sessionId: live.sessionId }) };
  };
  const terminalAlerts = [];
  f.deps.sendFailureAlert = (...args) => terminalAlerts.push(args);
  return {
    ...f, message: row, group, terminalAlerts,
    get router() { return f.router; },
    launches: () => f.calls.filter(([kind, input]) => kind === 'launch' && input.sessionGroup === group).length,
    alerts: () => f.calls.filter(([kind, event]) => kind === 'alert' && event === 'delivery_backoff'),
    setFailing: value => { failing = value; },
    async start() {
      await f.create().initialize();
      await f.rounds(3);
      if (mode === 'single') { f.advance(5000); await f.rounds(3); }
    },
    async after(ms) { f.advance(ms); await f.rounds(3); },
  };
}

for (const timeout of [false, true]) {
  test(`${timeout ? 'readiness timeout' : 'launch exception'} requeues the message and leaves the only slot available`, async t => {
    const f = setup(t, { timeout });
    await f.start();
    if (timeout) {
      assert.equal(f.row(f.message.id).status, 'running');
      await f.after(1000);
    }
    const ledger = () => f.sqlite.prepare('SELECT status, retry_count FROM conversations WHERE id=?').get(f.message.id);
    assert.deepEqual(ledger(), { status: 'pending', retry_count: 0 });
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM conversations WHERE delivery_action='failure_receipt'").get().n, 0);
    assert.deepEqual(f.terminalAlerts, []);
    assert.deepEqual(f.db.listSlotOccupancy(), []);
    const other = f.add('b');
    await f.after(59000);
    assert.equal(f.launches(), 1);
    assert.equal(f.row(other.id).status, 'delivered');
    const live = f.scene.get('b');
    f.scene.delete('b');
    await f.after(0);
    assert.equal(f.db.releaseSlot('b', { runId: live.runId, prior: null }).released, true);
    await f.after(1000);
    assert.equal(f.launches(), 2);
  });
}

for (const mode of ['multi', 'single']) {
  test(`${mode} retry delays grow to one hour and delivery resets delay and alert count`, async t => {
    const f = setup(t, { mode });
    await f.start();
    assert.equal(f.launches(), 1);
    for (const [index, delay] of [60000, 300000, 1500000, 3600000, 3600000].entries()) {
      await f.after(delay - 1);
      assert.equal(f.launches(), index + 1);
      await f.after(1);
      assert.equal(f.launches(), index + 2);
      assert.equal(f.alerts().length, 1);
    }
    f.setFailing(false);
    await f.after(3600000);
    assert.equal(f.row(f.message.id).status, 'delivered');
    const live = f.scene.get(f.group);
    f.scene.delete(f.group);
    await f.after(0);
    if (mode === 'multi') assert.equal(f.db.releaseSlot(f.group, { runId: live.runId, prior: null }).released, true);
    const next = f.add(mode === 'single' ? 'system' : f.group);
    f.setFailing(true);
    await f.after(0);
    if (mode === 'single') await f.after(60001);
    assert.equal(f.launches(), 8, JSON.stringify({ now: f.now(), next: f.row(next.id), events: f.events.slice(-4),
      live: f.router.state.live.get(f.group), slots: f.db.listSlotOccupancy(), resident: f.router.state.resident }));
    await f.after(59999);
    assert.equal(f.launches(), 8);
    await f.after(1);
    assert.equal(f.launches(), 9);
    assert.deepEqual(f.alerts().map(([, , { failures }]) => failures), [2, 2]);
  });

  test(`${mode} tries again immediately after runtime health recovers`, async t => {
    const f = setup(t, { mode });
    await f.start();
    for (const delay of [60000, 300000, 1500000]) await f.after(delay);
    assert.equal(f.launches(), 4);
    f.health.set('claude', { health: 'auth_failed' });
    await f.after(1);
    assert.equal(f.launches(), 4);
    f.health.set('claude', { health: 'ok' });
    await f.after(1);
    assert.equal(f.launches(), 5);
    assert.equal(f.alerts().length, 1);
    await f.after(60000);
    assert.equal(f.launches(), 6);
    assert.equal(f.alerts().length, 2);
  });
}

test('router restart drops the delay for pending rows and still counts orphan running rows', async t => {
  const f = setup(t);
  await f.start();
  assert.equal(f.launches(), 1);
  const orphan = f.add('system');
  assert.equal(f.db.claimConversation(orphan.id), true);
  await f.router.stop();
  f.setFailing(false);
  await f.create().initialize();
  await f.after(0);
  const ledger = id => f.sqlite.prepare('SELECT status,retry_count FROM conversations WHERE id=?').get(id);
  assert.deepEqual(ledger(f.message.id), { status: 'delivered', retry_count: 0 });
  assert.deepEqual(ledger(orphan.id), { status: 'delivered', retry_count: 1 });
});
