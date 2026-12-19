import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, flush, routerFixture } from './helpers/router-fixture.js';

async function setup(t, launch, { poolSize = 5, originReady = true } = {}) {
  const f = routerFixture(t, { poolSize });
  f.options.launchConcurrency = 1;
  f.deps.session.launch = async input => {
    f.calls.push(['launch', input]);
    return launch(f, input);
  };
  if (originReady) f.put('origin');
  const router = f.create();
  await router.initialize();
  await router.idle();
  return f;
}

const launches = f => f.calls.filter(([kind]) => kind === 'launch').map(([, input]) => input);
const launchedGroups = f => launches(f).map(input => input.sessionGroup);

function startUnready(f, input) {
  f.put(input.sessionGroup, { runId: input.runId, ready: false });
  return { launchTiming: { launch_ms: 1 } };
}

function queueContinuation(f, group) {
  const previous = f.add(group);
  f.sqlite.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(previous.id);
  f.db.recordRunEnd(group, { runId: `old-${group}`, reason: 'unexpected' });
}

async function pollWhileBlocked(f) {
  for (let i = 0; i < 3; i++) {
    f.router.tick();
    await flush();
  }
}

async function queueFirstLaunch(f, trigger) {
  if (trigger === 'message') {
    f.add('a');
  } else {
    queueContinuation(f, 'a');
    await f.rounds(2);
    f.advance(5000);
  }
}

async function setupBlockedPreflight(t, trigger, gate) {
  const f = await setup(t, startUnready, { originReady: false });
  f.health.set('claude', { health: 'recovering' });
  const submit = f.deps.submit;
  let preflight;
  f.deps.submit = async request => {
    if (request.sessionGroup === 'a') {
      preflight = request;
      if (await gate.promise === 'reject') {
        return { kind: 'rejected', sent: true, reply: { ...request, ok: false, code: 'probe_inflight' } };
      }
    }
    return submit(request);
  };
  await queueFirstLaunch(f, trigger);
  await pollWhileBlocked(f);
  assert.equal(preflight?.type, 'start_attempt');
  assert.deepEqual(launchedGroups(f), []);
  return { f, runId: preflight.runId };
}

test('launch-only wait keeps messages pending and leaves Origin and live delivery independent', async t => {
  const f = await setup(t, startUnready, { originReady: false });
  await f.rounds(2);
  f.advance(5000);
  f.put('running');
  f.add('a');
  const waiting = f.add('b');
  const last = f.add('c');
  const delivered = f.add('running');
  await f.rounds(3);
  assert.deepEqual(launchedGroups(f), ['a']);
  assert.equal(f.row(waiting.id).status, 'pending');
  assert.ok(!f.db.listSlotOccupancy().some(row => row.sessionGroup === 'b'));
  assert.equal(f.row(delivered.id).status, 'delivered');
  assert.ok(!f.events.some(event => event.session_group === 'b' && event.event.includes('capacity')));

  const first = launches(f)[0];
  const firstLaunchedAt = f.router.state.activations.get('a').startedAt;
  f.deps.readSessionStart = async group => group === 'a' ? firstLaunchedAt : null;
  f.deps.readyWindowMs = async () => 10000;
  f.db.insertControl('Role instruction', { sessionGroup: 'origin', appendAckSuffix: false });
  await f.rounds(1);
  assert.deepEqual(launchedGroups(f), ['a', 'origin']);

  // Keep A in the hook window beyond the fixed timeout while B remains queued.
  f.advance(1500);
  f.put('origin', { runId: launches(f)[1].runId });
  await f.rounds(2);
  assert.equal(f.row(waiting.id).status, 'pending');
  f.put('a', { runId: first.runId, ready: true });
  const beganAt = f.now();
  f.router.wake('a');
  await flush();
  await f.router.idle();
  await f.rounds(2);
  assert.deepEqual(launchedGroups(f), ['a', 'origin', 'b']);
  assert.equal(f.router.state.activations.get('b').startedAt, beganAt);
  assert.equal(f.row(last.id).status, 'pending');
  assert.ok(!f.calls.some(([kind]) => kind === 'stop'));
});

test('a later continuation cannot take the last launch position ahead of the queue head', async t => {
  const f = await setup(t, startUnready);
  for (const group of ['b', 'c']) {
    queueContinuation(f, group);
  }
  f.add('a');
  await f.rounds(3);
  assert.deepEqual(launchedGroups(f), ['a']);
  const [first] = launches(f);

  const headPreflight = deferred();
  let headWaiting = false;
  let laterReachedPreflight = false;
  const readLiveIdentity = f.deps.readLiveIdentity;
  f.deps.readLiveIdentity = async group => {
    if (group === 'b') {
      headWaiting = true;
      await headPreflight.promise;
    }
    if (group === 'c') laterReachedPreflight = true;
    return readLiveIdentity(group);
  };
  try {
    f.advance(5000);
    f.put('a', { runId: first.runId });
    f.router.wake('a');
    for (let i = 0; i < 4; i++) { f.router.tick(); await flush(); }
    assert.ok(headWaiting);
    assert.ok(laterReachedPreflight);
    assert.deepEqual(launchedGroups(f), ['a'], 'the later continuation must wait for the queue head');
    headPreflight.resolve();
    await f.rounds(3);
    assert.deepEqual(launchedGroups(f), ['a', 'b']);
  } finally {
    headPreflight.resolve();
  }
});

for (const exit of ['READY', 'launch failure', 'READY timeout']) {
  test(`the next pending group starts when the first exits with ${exit}`, async t => {
    const firstLaunch = deferred();
    const delivery = deferred();
    const f = await setup(t, async (fixture, input) => {
      if (input.sessionGroup === 'a' && exit === 'launch failure') {
        await firstLaunch.promise;
        throw Object.assign(new Error('launch failed'), { launchTiming: { launch_ms: 1 } });
      }
      return startUnready(fixture, input);
    });
    const deliver = f.deps.deliverConversation;
    f.deps.deliverConversation = async (row, live) => {
      if (live.sessionId === 'session-a' && exit === 'READY') await delivery.promise;
      return deliver(row, live);
    };
    try {
      f.add('a');
      f.add('b');
      if (exit === 'launch failure') {
        // A deferred launch remains in the first lane while the second is observed.
        for (let i = 0; i < 3; i++) { f.router.tick(); await flush(); }
      } else {
        await f.rounds(3);
      }
      assert.deepEqual(launchedGroups(f), ['a']);
      const [first] = launches(f);
      if (exit === 'READY') {
        f.put('a', { runId: first.runId });
        f.router.wake('a');
        for (let i = 0; i < 3; i++) await flush();
      } else {
        if (exit === 'launch failure') firstLaunch.resolve();
        else f.advance(1000);
        await f.rounds(3);
      }
      assert.deepEqual(launchedGroups(f), ['a', 'b']);
      if (exit === 'READY timeout') {
        assert.ok(f.events.some(event => event.event === 'session_launch_failed' && event.cause === 'ready_timeout'));
      }
    } finally {
      firstLaunch.resolve();
      delivery.resolve();
    }
  });
}

for (const trigger of ['message', 'continuation']) {
  test(`the next group starts after a ${trigger} launch reports NAME_CONFLICT`, async t => {
    const conflict = deferred();
    const f = await setup(t, async (fixture, input) => {
      if (input.sessionGroup === 'a') {
        await conflict.promise;
        throw Object.assign(new Error('session already exists'), { code: 'NAME_CONFLICT' });
      }
      return startUnready(fixture, input);
    });
    try {
      await queueFirstLaunch(f, trigger);
      await pollWhileBlocked(f);
      const waiting = f.add('b');
      await pollWhileBlocked(f);
      assert.deepEqual(launchedGroups(f), ['a']);
      assert.equal(f.row(waiting.id).status, 'pending');

      f.put('a', { runId: 'competing-run' });
      conflict.resolve();
      await f.rounds(3);
      assert.deepEqual(launchedGroups(f), ['a', 'b']);
    } finally {
      conflict.resolve();
    }
  });

  test(`the next group starts after a ${trigger} start_attempt is rejected`, async t => {
    const gate = deferred();
    try {
      const { f } = await setupBlockedPreflight(t, trigger, gate);
      const waiting = f.add('b');
      await pollWhileBlocked(f);
      assert.deepEqual(launchedGroups(f), []);
      assert.equal(f.row(waiting.id).status, 'pending');

      gate.resolve('reject');
      await f.rounds(3);
      assert.ok(f.events.some(event => event.session_group === 'a' && event.event === 'wait_health' &&
        event.code === 'probe_inflight'));
      assert.deepEqual(launchedGroups(f), ['b']);
    } finally {
      gate.resolve();
    }
  });
}

test('a continuation gets a full READY window after slow start_attempt preflight', async t => {
  const gate = deferred();
  try {
    const { f } = await setupBlockedPreflight(t, 'continuation', gate);
    f.advance(f.options.readyTimeoutMs + 1);
    gate.resolve();
    await f.rounds(2);
    assert.deepEqual(launchedGroups(f), ['a']);
    assert.ok(!f.calls.some(([kind]) => kind === 'stop'));

    f.advance(f.options.readyTimeoutMs - 1);
    await f.rounds(2);
    assert.ok(!f.calls.some(([kind]) => kind === 'stop'));
    f.advance(1);
    await f.rounds(2);
    const [launch] = launches(f);
    assert.ok(f.calls.some(([kind, input]) => kind === 'stop' && input.expectedRunId === launch.runId));
    assert.ok(f.events.some(event => event.session_group === 'a' && event.event === 'session_launch_failed' &&
      event.cause === 'ready_timeout'));
  } finally {
    gate.resolve();
  }
});

test('a continuation blocked in start_attempt emits one launch_pending alert at the READY timeout', async t => {
  const gate = deferred();
  try {
    const { f, runId } = await setupBlockedPreflight(t, 'continuation', gate);
    const alerts = () => f.calls.filter(([kind, event]) => kind === 'alert' && event === 'launch_pending');
    f.advance(f.options.readyTimeoutMs - 1);
    await pollWhileBlocked(f);
    assert.deepEqual(alerts(), []);

    f.advance(1);
    await pollWhileBlocked(f);
    assert.deepEqual(launchedGroups(f), []);
    assert.deepEqual(alerts(), [['alert', 'launch_pending', { sessionGroup: 'a', runId }]]);
  } finally {
    gate.resolve();
  }
});

test('a group with a held pool slot still waits for a launch position', async t => {
  const f = await setup(t, startUnready, { poolSize: 2 });
  f.add('a');
  await f.rounds(3);
  assert.deepEqual(launchedGroups(f), ['a']);

  assert.equal(f.db.takeSlot('b', { runId: 'old-b', k: 2 }).taken, true);
  f.db.recordRunEnd('b', { runId: 'old-b', reason: 'unexpected' });
  const waiting = f.add('b');
  await f.rounds(3);
  assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'b').state, 'held');
  assert.equal(f.row(waiting.id).status, 'pending');
  assert.deepEqual(launchedGroups(f), ['a']);

  f.put('a', { runId: launches(f)[0].runId });
  await f.rounds(3);
  assert.deepEqual(launchedGroups(f), ['a', 'b']);
});

test('a real pool shortage still enters the capacity notice path when the launch limit is reached', async t => {
  const f = await setup(t, startUnready, { poolSize: 1 });
  f.add('a');
  f.add('b');
  await f.rounds(4);
  assert.deepEqual(launchedGroups(f), ['a']);
  assert.ok(f.events.some(event => event.session_group === 'b' && event.event === 'wait_capacity'));
});

for (const exit of ['READY', 'launch failure']) {
  test(`a continuation occupies a launch position until ${exit}`, async t => {
    const fail = deferred();
    const f = await setup(t, async (fixture, input) => {
      if (input.sessionGroup === 'a' && exit === 'launch failure') {
        await fail.promise;
        throw new Error('continuation launch failed');
      }
      return startUnready(fixture, input);
    });
    try {
      await queueFirstLaunch(f, 'continuation');
      for (let i = 0; i < 4 && !launches(f).length; i++) { f.router.tick(); await flush(); }
      assert.deepEqual(launchedGroups(f), ['a']);
      const waiting = f.add('b');
      for (let i = 0; i < 3; i++) { f.router.tick(); await flush(); }
      assert.deepEqual(launchedGroups(f), ['a']);
      assert.equal(f.row(waiting.id).status, 'pending');
      if (exit === 'READY') f.put('a', { runId: launches(f)[0].runId });
      else fail.resolve();
      await f.rounds(3);
      assert.deepEqual(launchedGroups(f), ['a', 'b']);
    } finally {
      fail.resolve();
    }
  });
}

for (const trigger of ['message', 'continuation']) {
  test(`a failed ${trigger} launch releases its position only after cleanup`, async t => {
    const fail = deferred();
    const stopped = deferred();
    let stopping = false;
    const f = await setup(t, async (fixture, input) => {
      if (input.sessionGroup === 'a') {
        await fail.promise;
        throw new Error('launch failed');
      }
      return startUnready(fixture, input);
    });
    const stop = f.deps.session.stop;
    f.deps.session.stop = async input => {
      stopping = true;
      await stopped.promise;
      await stop(input);
    };
    try {
      await queueFirstLaunch(f, trigger);
      await pollWhileBlocked(f);
      assert.deepEqual(launchedGroups(f), ['a']);
      const waiting = f.add('b');
      await pollWhileBlocked(f);
      assert.equal(f.row(waiting.id).status, 'pending');

      fail.resolve();
      await pollWhileBlocked(f);
      assert.ok(stopping);
      assert.deepEqual(launchedGroups(f), ['a']);

      stopped.resolve();
      await f.rounds(3);
      assert.deepEqual(launchedGroups(f), ['a', 'b']);
    } finally {
      fail.resolve();
      stopped.resolve();
    }
  });
}

for (const cleanup of ['confirmed', 'unconfirmed']) {
  test(`a timed-out launch releases its position after cleanup is ${cleanup}`, async t => {
    const stopped = deferred();
    let stopping = false;
    const f = await setup(t, startUnready);
    const stop = f.deps.session.stop;
    f.deps.session.stop = async input => {
      stopping = true;
      await stopped.promise;
      if (cleanup === 'unconfirmed') throw new Error('stop not confirmed');
      await stop(input);
    };
    try {
      f.add('a');
      f.add('b');
      await f.rounds(3);
      assert.deepEqual(launchedGroups(f), ['a']);
      f.advance(1000);
      for (let i = 0; i < 3; i++) { f.router.tick(); await flush(); }
      assert.ok(stopping);
      assert.deepEqual(launchedGroups(f), ['a']);
      stopped.resolve();
      await f.rounds(3);
      assert.deepEqual(launchedGroups(f), ['a', 'b']);
    } finally {
      stopped.resolve();
    }
  });
}
