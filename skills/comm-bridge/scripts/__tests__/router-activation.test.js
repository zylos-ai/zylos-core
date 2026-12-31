import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture, deferred, flush } from './helpers/router-fixture.js';

async function pump(f, count = 4) { for (let i = 0; i < count; i++) { f.router.tick(); await flush(); } }
const calls = (f, kind) => f.calls.filter(row => row[0] === kind);

test('same runtime single-flight, independent runtime advances, U suppresses current round only', async t => {
  const f = routerFixture(t, { poolSize: 4 });
  f.health.set('claude', { health: 'unavailable' }); f.health.set('codex', { health: 'rate_limited' });
  f.add('a'); f.add('b'); f.add('c');
  const resolve = f.db.readSessionLaunchConfig;
  f.db.readSessionLaunchConfig = input => input.sessionGroup === 'c' ? { launchConfig: { runtime: 'codex', mode: 'default' }, runtimeSource: 'override' } : resolve(input);
  const hold = deferred(); const submitted = [];
  f.deps.submit = async request => { submitted.push(request); if (request.runtime === 'claude') return hold.promise;
    return { kind: 'rejected', sent: true, reply: { ...request, ok: false, code: 'probe_inflight' } }; };
  const router = f.create(); await router.initialize(); await pump(f);
  assert.equal(submitted.filter(x => x.runtime === 'claude').length, 1);
  assert.ok(submitted.some(x => x.runtime === 'codex'));
  assert.equal(calls(f,'launch').length, 0);
  hold.resolve({ kind: 'timeout', sent: true }); await router.idle();
  const old = submitted[0]; await f.rounds(1);
  const next = submitted.filter(x => x.runtime === 'claude')[1];
  assert.ok(next); assert.notEqual(next.requestId, old.requestId); assert.notEqual(next.runId, old.runId);
  assert.equal(calls(f,'launch').length, 0);
});

test('missing/unreadable health fail open, auth blocks, existing runtime avoids registration', async t => {
  for (const state of ['missing','unreadable','auth_failed','ok','scene']) {
    await t.test(state, async t => {
      const f = routerFixture(t); f.put('origin', { runtime: state === 'scene' ? 'claude' : 'codex' }); const row = f.add('a');
      f.health.set('claude', ['missing','unreadable'].includes(state) ? { [state]: true } : { health: state === 'scene' ? 'down' : state });
      const router = f.create(); await router.initialize(); await f.rounds(5);
      assert.equal(calls(f,'submit').length, 0);
      assert.equal(calls(f,'launch').length, state === 'auth_failed' ? 0 : 1);
      assert.equal(f.row(row.id).status, state === 'auth_failed' ? 'pending' : 'delivered');
    });
  }
});

// Timeout reads readiness once; adapter.stop success authorizes release.
for (const ready of [false, true]) {
  test(`timeout observes readiness and uses the adapter stop result; READY=${ready}`, async t => {
    const f = routerFixture(t, { poolSize: 1 }); f.put('origin');
    const row = f.add('a'), launch = deferred();
    const adapter = f.deps.session;
    f.deps.session = { ...adapter, launch: async input => {
      f.calls.push(['launch', input]);
      await launch.promise;
      f.put(input.sessionGroup, { ready, runId: input.runId });
    } };
    const router = f.create(); await router.initialize(); await pump(f, 2);
    f.advance(2000);
    const read = f.deps.readLiveIdentity; let reads = 0;
    f.deps.readLiveIdentity = async group => { if (group === 'a') reads++; return read(group); };
    launch.resolve(); await router.idle();
    assert.equal(reads, 1);
    assert.equal(calls(f, 'stop').length, ready ? 0 : 1);
    assert.equal(f.row(row.id).retry_count, 0);
    assert.equal(f.row(row.id).status, ready ? 'running' : 'pending');
    assert.equal(router.state.activations.has('a'), ready);
  });
}

test('failed launcher identity still allows activation and settlement', async t => {
  for (const group of ['a', 'origin']) {
    await t.test(group, async t => {
      const { launcherProcess } = await import('../../../../cli/lib/launcher-process.js');
      const f = routerFixture(t);
      if (group === 'origin') f.add('system');
      else { f.put('origin'); f.add(group); }
      t.mock.method(launcherProcess, 'identity', () => null);

      await f.create().initialize();
      await f.rounds(2);
      f.advance(5000);
      await f.rounds(3);
      assert.equal(calls(f, 'launch').length, 1);
      assert.equal(calls(f, 'launch')[0][1].sessionGroup, group);
      const [record] = f.db.listSessionRuns();
      assert.equal(record.runId, calls(f, 'launch')[0][1].runId);
      assert.equal(record.phase, 'settled');
      assert.deepEqual([record.bootId, record.pid, record.startedAt], [null, null, null]);
    });
  }
});

test('activation reads the credentials of Origin, queued groups and continuations', async t => {
  const f = routerFixture(t, { poolSize: 4 });
  const blocked = f.add('a');
  const allowed = f.add('b');
  f.db.getOriginNeed = () => ({ controls: { count: 1 } });
  const previous = f.add('c');
  f.sqlite.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(previous.id);
  f.db.recordRunEnd('c', { runId: 'old-c', reason: 'unexpected' });
  const credentials = new Map([['origin', 'x'], ['a', 'y'], ['c', 'z'], ['b', 'w']]);
  const blockedCredentials = new Set(['x', 'y', 'z']);
  const readLaunch = f.db.readSessionLaunchConfig;
  f.db.readSessionLaunchConfig = input => {
    const launch = readLaunch(input);
    return { ...launch, launchConfig: { ...launch.launchConfig, credential: credentials.get(input.sessionGroup) } };
  };
  const reads = [], submissions = [];
  let blockedHealth = 'rate_limited';
  f.deps.submit = async request => {
    submissions.push(request);
    return { kind: 'rejected', sent: true, reply: { ...request, ok: false, code: 'probe_inflight' } };
  };
  f.deps.readRuntimeHealth = (runtime, credential) => {
    reads.push([runtime, credential]);
    return { health: blockedCredentials.has(credential) ? blockedHealth : 'ok' };
  };
  await f.create().initialize();
  await f.rounds(2);
  f.advance(5000);
  await f.rounds(4);
  assert.deepEqual(calls(f, 'launch').map(([, input]) => input.sessionGroup), ['b']);
  assert.equal(f.row(blocked.id).status, 'pending');
  assert.equal(f.row(allowed.id).status, 'delivered');
  assert.deepEqual(new Set(reads.map(([, credential]) => credential)), new Set(credentials.values()));
  assert.ok(reads.every(([runtime]) => runtime === 'claude'));
  const requested = new Map(submissions.map(request => [request.sessionGroup, request.credential]));
  assert.deepEqual(requested, new Map([['origin', 'x'], ['a', 'y'], ['c', 'z']]));
  assert.ok(f.events.some(event => event.session_group === 'c' && event.code === 'probe_inflight'));
  assert.ok(f.events.some(event => event.session_group === 'origin' && event.code === 'probe_inflight'));
  blockedHealth = 'auth_failed';
  const before = submissions.length;
  const launches = calls(f, 'launch').length;
  f.advance(5000);
  await f.rounds(4);
  assert.ok(f.events.some(event => event.session_group === 'origin' && event.code === 'auth_blocked'));
  assert.equal(submissions.length, before);
  assert.equal(calls(f, 'launch').length, launches);
});

test('activation rechecks the credential after claiming a launch', async t => {
  for (const kind of ['queued', 'continuation', 'origin']) {
    for (const changed of [true, false]) {
      await t.test(`${kind} with ${changed ? 'a changed credential' : 'builtin'}`, async t => {
        const f = routerFixture(t);
        const group = kind === 'origin' ? 'origin' : 'a';
        if (kind === 'origin') f.add('system');
        else {
          f.put('origin');
          const row = f.add(group);
          if (kind === 'continuation') {
            f.sqlite.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(row.id);
            f.db.recordRunEnd(group, { runId: 'old-a', reason: 'unexpected' });
          }
        }
        const readLaunch = f.db.readSessionLaunchConfig;
        let reads = 0;
        f.db.readSessionLaunchConfig = input => {
          const result = readLaunch(input);
          if (input.sessionGroup !== group) return result;
          reads++;
          if (!changed) return result;
          return { ...result, launchConfig: { ...result.launchConfig, credential: reads % 2 ? 'first' : 'second' } };
        };
        const router = f.create();
        await router.initialize();
        await f.rounds(2);
        f.advance(5000);
        await f.rounds(4);
        assert.ok(reads >= 2);
        assert.equal(calls(f, 'launch').filter(([, input]) => input.sessionGroup === group).length, changed ? 0 : 1);
      });
    }
  }
});

test('Origin alerts on the fifth settled launch failure and resets on router-owned READY', async t => {
  for (const failure of ['launch_error', 'timeout']) {
    await t.test(failure, async t => {
      const f = routerFixture(t);
      f.add('system');
      let failing = true;
      const launch = f.deps.session.launch;
      f.deps.session.launch = async input => {
        if (!failing) return launch(input);
        f.calls.push(['launch', input]);
        if (failure === 'launch_error') {
          throw Object.assign(Error('credential unavailable'), { code: 'CREDENTIAL_UNAVAILABLE' });
        }
        f.put('origin', { ready: false, runId: input.runId });
      };
      const notices = () => f.calls.filter(([kind, event]) => kind === 'alert' && event === 'continuation_start_failed');
      const after = async ms => { f.advance(ms); await f.rounds(3); };
      const failOnce = async () => {
        const launches = calls(f, 'launch').length;
        await after(60000);
        assert.equal(calls(f, 'launch').length, launches + 1);
        if (failure === 'timeout') {
          assert.equal(f.scene.get('origin').ready, false);
          const stops = calls(f, 'stop').length;
          await after(1000);
          assert.equal(calls(f, 'stop').length, stops + 1);
        }
        assert.equal(f.scene.has('origin'), false);
      };

      await f.create().initialize();
      await f.rounds(3);
      for (let streak = 0; streak < 2; streak++) {
        for (let count = 1; count <= 5; count++) {
          await failOnce();
          assert.equal(notices().length, streak + Number(count === 5));
        }
        const [, , notice] = notices().at(-1);
        assert.equal(notice.sessionGroup, 'origin');
        assert.equal(notice.failures, 5);
        assert.equal(notice.reason.kind, failure);
        if (failure === 'launch_error') assert.equal(notice.reason.code, 'CREDENTIAL_UNAVAILABLE');
        if (streak === 0) {
          await failOnce();
          assert.equal(notices().length, 1, 'continued failures are limited within the same alert window');
          failing = false;
          await after(60000);
          const live = f.scene.get('origin');
          assert.equal(live?.ready, true);
          assert.equal(live.runId, calls(f, 'launch').at(-1)[1].runId);
          await after(1800001);
          f.scene.delete('origin');
          f.db.recordRunEnd('origin', { runId: live.runId, reason: 'unexpected' });
          f.add('system');
          failing = true;
          await f.rounds(3);
        }
      }
    });
  }
});

test('ordinary inbound launch failures trigger delivery backoff without a restart alert', async t => {
  const f = routerFixture(t, { poolSize: 1 });
  const group = 'a';
  f.put('origin');
  const row = f.add(group);
  f.deps.session.launch = async input => {
    f.calls.push(['launch', input]);
    throw Object.assign(Error('injected launch failure'), { code: 'START_FAILED' });
  };
  const alerts = event => calls(f, 'alert').filter(([, name]) => name === event);
  const runIds = new Set();

  await f.create().initialize();
  for (const [index, delay] of [0, 60000, 300000, 1500000, 3600000].entries()) {
    f.advance(delay);
    await f.rounds(3);
    const launches = calls(f, 'launch');
    assert.equal(launches.length, index + 1);
    const [, input] = launches.at(-1);
    assert.equal(input.sessionGroup, group);
    assert.equal(runIds.has(input.runId), false);
    runIds.add(input.runId);
    assert.equal(f.row(row.id).status, 'pending');
    assert.equal(f.router.state.activations.has(group), false);
    assert.equal(alerts('continuation_start_failed').length, 0);
    assert.equal(alerts('delivery_backoff').length, Number(index >= 1));
  }

  const [, , notice] = alerts('delivery_backoff')[0];
  assert.equal(notice.sessionGroup, group);
  assert.equal(notice.failures, 2);
  assert.equal(notice.reason.code, 'START_FAILED');
});
