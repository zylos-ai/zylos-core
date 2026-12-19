import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deferred, flush, routerFixture } from './helpers/router-fixture.js';
import { createDeliveryBackoff, RETRY_JITTER } from '../router/delivery-backoff.js';
import { createRouter } from '../router/scheduler.js';

function setup(t, { timeout = false } = {}) {
  const f = routerFixture(t, { poolSize: 1 });
  const group = 'a';
  f.put('origin');
  const row = f.add(group);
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

test('a held slot does not bypass the retry delay after a failed launch', async t => {
  const f = setup(t);
  const runId = 'previous-run';
  assert.equal(f.db.takeSlot(f.group, { runId, k: 1 }).taken, true);
  f.db.recordRunEnd(f.group, { runId, reason: 'unexpected' });
  const [held] = f.db.listSlotOccupancy();
  assert.equal(held.state, 'held');
  assert.ok(held.heldUntil * 1000 > f.now() + 60000);

  await f.start();
  assert.equal(f.launches(), 1);
  assert.deepEqual(f.db.listSlotOccupancy(), [held]);
  const pending = f.row(f.message.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.retry_count, 0);

  await f.after(0);
  assert.equal(f.launches(), 1, 'a later tick during backoff must not take the held slot');
  await f.after(59999);
  assert.equal(f.launches(), 1);
  await f.after(1);
  assert.equal(f.launches(), 2);
});

test('retry delays grow to one hour and delivery resets delay and alert count', async t => {
  const f = setup(t);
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
  assert.equal(f.db.releaseSlot(f.group, { runId: live.runId, prior: null }).released, true);
  f.add(f.group);
  f.setFailing(true);
  await f.after(0);
  assert.equal(f.launches(), 8);
  await f.after(59999);
  assert.equal(f.launches(), 8);
  await f.after(1);
  assert.equal(f.launches(), 9);
  assert.deepEqual(f.alerts().map(([, , { failures }]) => failures), [2, 2]);
});

test('the group tries again immediately after runtime health recovers', async t => {
  const f = setup(t);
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

test('an activation claim reaches the delivery health gate when runtime health changes during launch', async t => {
  const f = setup(t);
  const launch = f.deps.session.launch;
  const hold = deferred();
  f.deps.session.launch = async input => {
    if (f.launches() === 1) await hold.promise;
    await launch(input);
  };
  let attempts = 0;
  f.deps.deliverConversation = async row => {
    attempts++;
    assert.equal(f.health.get('claude').health, 'auth_failed');
    f.db.requeueConversation(row.id);
    return { delivered: false, blocked: true };
  };
  await f.start();
  f.setFailing(false);
  f.advance(60000);
  f.router.tick();
  try {
    await flush();
    assert.equal(f.row(f.message.id).status, 'running');
    f.health.set('claude', { health: 'auth_failed' });
    f.router.tick();
  } finally { hold.resolve(); }
  await f.router.idle();
  await f.after(0);
  assert.equal(attempts, 1);
  assert.equal(f.row(f.message.id).status, 'pending');
});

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

test('retry backoff is jittered by the injected random source and stays within ±25 % of the base delay', () => {
  assert.equal(RETRY_JITTER, 0.25);
  let clock = 1800000000000;
  const values = [0, 0.999999];
  // Default jitter (no retryJitter option), as in production.
  const backoff = createDeliveryBackoff({ deps: { random: () => values.shift() }, now: () => clock, diagnostic() {} });
  // Two groups fail at the same moment; the first failure's base delay is 60 s.
  backoff.failed('a', 'claude', 'could_not_restart', { kind: 'timeout', seconds: 30 });
  backoff.failed('b', 'claude', 'could_not_restart', { kind: 'timeout', seconds: 30 });
  clock += 45000;
  assert.equal(backoff.mayAttempt('a'), true);
  assert.equal(backoff.mayAttempt('b'), false, 'groups that failed together must not retry together');
  clock += 75000 - 45000;
  assert.equal(backoff.mayAttempt('b'), true);

  for (const r of [0, 0.1, 0.5, 0.9, 0.999999]) {
    let at = 0;
    const one = createDeliveryBackoff({ deps: { random: () => r }, now: () => at, diagnostic() {} });
    one.failed('g', 'claude', 'could_not_restart', {});
    let earliest = 0;
    while (!one.mayAttempt('g')) earliest = at += 1000;
    assert.ok(earliest >= 45000 && earliest <= 75000, `r=${r} retried at ${earliest}`);
  }
});

test('createRouter accepts retryJitter for tests and rejects values outside [0, 1)', t => {
  const f = routerFixture(t);
  for (const retryJitter of [-0.1, 1, Number.NaN, '0.25']) {
    assert.throws(() => createRouter(f.deps, { poolSize: () => 1, retryJitter }), /retryJitter must be a number in \[0, 1\)/);
  }
  assert.doesNotThrow(() => createRouter(f.deps, { poolSize: () => 1, retryJitter: 0 }));
});

test('with the default router configuration, two groups whose launches fail together retry at jittered times', async t => {
  const f = routerFixture(t, { poolSize: 2 });
  assert.equal('retryJitter' in f.options, false, 'this test must use the router default');
  f.put('origin');
  f.add('a');
  f.add('b');
  const launch = f.deps.session.launch;
  const launches = [];
  f.deps.session.launch = async input => {
    if (input.sessionGroup !== 'a' && input.sessionGroup !== 'b') return launch(input);
    launches.push(input.sessionGroup);
    throw Object.assign(Error('injected launch failure'), { code: 'START_FAILED' });
  };
  // The first failure draws r = 0 (-25 %), the second r ≈ 1 (+25 %).
  const draws = [0, 0.999999];
  f.deps.random = () => draws.shift() ?? 0.5;
  const after = async ms => { f.advance(ms); await f.rounds(3); };
  await f.create().initialize();
  await f.rounds(3);
  assert.deepEqual([...launches].sort(), ['a', 'b'], 'both groups fail their first launch in the same round');
  const [early, late] = launches;
  const count = group => launches.filter(g => g === group).length;

  await after(44999);
  assert.deepEqual([count(early), count(late)], [1, 1]);
  await after(1);
  assert.equal(count(early), 2, 'the r = 0 group may retry after 45 s (60 s - 25 %)');
  assert.equal(count(late), 1);
  await after(74999 - 45000);
  assert.equal(count(late), 1, 'the r ≈ 1 group must not retry before 75 s (60 s + 25 %)');
  await after(1);
  assert.equal(count(late), 2);
});
