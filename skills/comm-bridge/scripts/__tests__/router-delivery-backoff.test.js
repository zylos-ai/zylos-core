import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeliveryBackoff } from '../router/delivery-backoff.js';
import { deferred, flush, routerFixture } from './helpers/router-fixture.js';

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

test('with the default router configuration, two groups whose launches fail together retry at jittered times', async t => {
  const f = routerFixture(t, { poolSize: 2 });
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

function backoffFixture() {
  let clock = 0;
  const config = { runtime: 'codex', credential: 'x' };
  const revisions = new Map([['x', 1], ['y', 1]]);
  const health = new Map();
  const healthReads = [];
  let clockReads = 0;
  const state = { mode: 'multi' };
  const deps = {
    random: () => 0.5,
    db: { readSessionLaunchConfig: () => ({ launchConfig: { ...config } }) },
    readCredentialMeta: (_root, id) => {
      if (!revisions.has(id)) throw Error('metadata unavailable');
      return { rev: revisions.get(id) };
    },
    readRuntimeHealth: (runtime, id) => {
      healthReads.push([runtime, id]);
      return { health: health.get(id) ?? 'ok' };
    },
  };
  const backoff = createDeliveryBackoff({
    deps, state, now: () => { clockReads++; return clock; },
  });
  return {
    backoff, config, revisions, health, healthReads, deps,
    failed: () => backoff.failed('a', 'could_not_receive', { code: 'CONNECTION_FAILED' }),
    mayAttempt: () => backoff.mayAttempt('a'),
    advance: ms => { clock += ms; },
    clockReads: () => clockReads,
  };
}

test('a new revision advances the deadline once and preserves the next retry tier', () => {
  const f = backoffFixture();
  f.failed();
  f.advance(1);
  assert.equal(f.mayAttempt(), false);
  f.revisions.set('x', 2);
  f.backoff.refreshHealth();
  assert.equal(f.mayAttempt(), true);
  for (let round = 0; round < 2; round++) {
    f.advance(1);
    const reads = f.clockReads();
    f.backoff.refreshHealth();
    assert.equal(f.clockReads(), reads, 'unchanged revision must not reschedule the deadline');
    assert.equal(f.mayAttempt(), true);
  }

  f.failed();
  f.advance(299999);
  assert.equal(f.mayAttempt(), false);
  f.advance(1);
  assert.equal(f.mayAttempt(), true);
});

test('a configured credential switch uses the new target health, including builtin transitions', async t => {
  for (const [before, after, blocked] of [
    ['x', 'y', false], ['x', 'y', true], ['builtin', 'y', false], ['x', 'builtin', false],
  ]) {
    await t.test(`${before} to ${after} (${blocked ? 'restricted' : 'healthy'})`, () => {
      const f = backoffFixture();
      f.config.credential = before;
      f.health.set(before, 'auth_failed');
      if (blocked) f.health.set(after, 'auth_failed');
      f.failed();
      f.advance(1);
      f.backoff.refreshHealth();
      assert.deepEqual(f.healthReads.splice(0), [['codex', before]]);
      assert.equal(f.mayAttempt(), false);

      f.config.credential = after;
      f.backoff.refreshHealth();
      assert.deepEqual(f.healthReads, [['codex', after]]);
      assert.equal(f.mayAttempt(), !blocked);
      if (blocked) {
        f.health.set(after, 'ok');
        f.backoff.refreshHealth();
        assert.equal(f.mayAttempt(), true);
      }
    });
  }
});

test('unreadable configuration or metadata permits a later comparable change', async t => {
  await t.test('first observed target fills the baseline', () => {
    const f = backoffFixture();
    const readLaunch = f.deps.db.readSessionLaunchConfig;
    const unavailable = () => { throw Error('configuration unavailable'); };
    f.deps.db.readSessionLaunchConfig = unavailable;
    f.failed();
    f.advance(1);
    f.deps.db.readSessionLaunchConfig = readLaunch;
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), false);

    f.deps.db.readSessionLaunchConfig = unavailable;
    f.healthReads.length = 0;
    f.backoff.refreshHealth();
    assert.deepEqual(f.healthReads, [['codex', 'x']], 'keep the last known target during a read failure');
    assert.equal(f.mayAttempt(), false);

    f.deps.db.readSessionLaunchConfig = readLaunch;
    f.config.credential = 'y';
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), true);
    f.failed();
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), false);
  });

  await t.test('first observed revision fills the baseline', () => {
    const f = backoffFixture();
    f.revisions.delete('x');
    f.failed();
    f.advance(1);
    f.revisions.set('x', 1);
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), false);
    f.revisions.delete('x');
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), false);
    f.revisions.set('x', 2);
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), true);
    f.failed();
    f.backoff.refreshHealth();
    assert.equal(f.mayAttempt(), false);
  });

  await t.test('another group is scheduled when a retry configuration read throws', async t => {
    const f = setup(t);
    await f.start();
    assert.equal(f.launches(), 1);
    const readLaunch = f.db.readSessionLaunchConfig;
    const failures = [];
    f.db.readSessionLaunchConfig = args => {
      if (args.sessionGroup === f.group) {
        failures.push(args.sessionGroup);
        throw Error('configuration unavailable');
      }
      return readLaunch(args);
    };
    const other = f.add('b');
    await f.after(1);
    assert.ok(failures.length > 0);
    assert.equal(f.launches(), 1);
    assert.equal(f.row(other.id).status, 'delivered');
  });
});
