import assert from 'node:assert/strict';
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from 'node:test';
import {
  configRestartMessage, observeRuntimeGroups, requestConfigRestart,
  restartAfterConfigSave, waitForConfigRestart,
} from '../config-restart.js';

const execFileAsync = promisify(execFile);
const switchFixture = fileURLToPath(new URL("./fixtures/config-restart-switch.js", import.meta.url));
const sessionGroup = 'chat:fixture';
const live = (runId = 'X', runtime = 'codex', ready = true) =>
  ({ present: true, ready, runId, runtime, launchConfig: { mode: 'default' } });
const waiting = (reason, deadlineAt = 3000) =>
  ({ sessionGroup, restart: { runId: 'X', reason, deadlineAt } });
const accepted = { status: 'accepted' };
const rejected = reason => ({ status: 'not_restarted', reason });

function clock() {
  let time = 0;
  return { now: () => time, pause: ms => { time += ms; }, advance: ms => { time += ms; } };
}

function dependencies(overrides = {}) {
  return {
    ...clock(), mode: () => ({ mode: 'multi' }), runs: () => [],
    desired: () => ({ runtime: 'codex' }), overrides: () => [],
    restart: () => assert.fail('unexpected supervisor request'), ...overrides,
  };
}

test('runtime and model changes submit the run that becomes ready', async () => {
  for (const modelRuntime of [undefined, 'codex']) {
    const runtime = modelRuntime ?? 'claude';
    let reads = 0;
    const observed = await observeRuntimeGroups('codex', 'multi', {
      afterSave: true, modelRuntime, runs: () => [], overrides: () => [],
      list: () => [{ sessionGroup }],
      identity: group => group === sessionGroup ? live('X', runtime, false) : { present: false },
    });
    const group = observed.groups.find(group => group.sessionGroup === sessionGroup);
    assert.equal(group.runId, 'X');
    assert.equal(group.status, 'starting');
    const deps = dependencies({
      identity: () => live('X', runtime, ++reads === 2),
      restart: request => {
        assert.equal(reads, 2);
        assert.deepEqual(request, { sessionGroup, runId: 'X', deadlineAt: 45027 });
        return accepted;
      },
    });
    await restartAfterConfigSave(observed, 'multi', { ...deps, observedAt: 0, window: () => 27, modelRuntime });
    assert.deepEqual(group.restart, accepted);
  }
});

test('disappearance and replacement are resolved against the current run', async () => {
  assert.deepEqual(await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
    identity: () => ({ present: false }),
  })), { status: 'not_running', reason: 'run_ended' });

  for (const runtime of ['codex', 'claude']) {
    const events = [];
    const time = clock();
    const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
      ...time, modelRuntime: 'codex',
      identity: () => time.now() === 0 ? live('X', 'codex', false) : live('Y', runtime),
      restart: request => { events.push(request); return accepted; },
    }));
    assert.deepEqual(result, runtime === 'codex' ? { status: 'effective' } : accepted);
    assert.deepEqual(events, runtime === 'codex' ? [] : [{ sessionGroup, runId: 'Y', deadlineAt: 3000 }]);
  }
});

test('conflicts reread identity before every retry and retain the final group-level reason', async () => {
  for (const reason of ['manual_restart_pending', 'fence_conflict', 'transition_open']) {
    const events = [];
    const time = clock();
    const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
      ...time, identity: () => { events.push(['read', time.now()]); return live('X', 'claude'); },
      restart: () => { events.push(['submit', time.now()]); return rejected(reason); },
    }));
    const times = reason === 'transition_open' ? [0] : [0, 1000, 2000];
    assert.deepEqual(events, times.flatMap(at => [['read', at], ['submit', at]]));
    assert.deepEqual(result, rejected(reason));
    assert.match(configRestartMessage(result), new RegExp(reason));
    assert.match(configRestartMessage(result), /Configuration saved/);
    if (reason !== 'transition_open') assert.match(configRestartMessage(result), /operation is occupying the session/);
  }
});

test('the launch budget starts at observation and uses the largest window for an unknown runtime', async () => {
  const group = { sessionGroup, status: 'starting', runId: 'X', liveRuntime: 'unknown' };
  const observed = { groups: [group] };
  const windows = { claude: 28750, codex: 31750, agy: 57000 };
  const time = clock();
  time.advance(9000);
  await restartAfterConfigSave(observed, 'multi', {
    ...dependencies(), ...time, observedAt: 1000, window: runtime => windows[runtime], noWait: true,
  });
  assert.equal(group.restart.deadlineAt, 103000);
  const result = await waitForConfigRestart(group, 'multi', dependencies({
    ...time, identity: () => live('X', 'codex', false),
  }));
  assert.equal(time.now(), 103000);
  assert.deepEqual(result, rejected('starting'));
  assert.match(configRestartMessage(result), /Still starting at the deadline/);
});

test('foreground handoff has one attempt and synchronous CLI retries not_ready', async () => {
  for (const reason of ['starting', 'not_ready', 'manual_restart_pending', 'fence_conflict', 'stale_target']) {
    let submissions = 0;
    const group = { sessionGroup, status: reason === 'starting' ? 'starting' : 'restart_needed',
      runId: 'X', liveRuntime: 'claude' };
    const result = { groups: [group] };
    await restartAfterConfigSave(result, 'multi', {
      ...dependencies(), observedAt: 2, noWait: true, window: () => 25,
      identity: () => assert.fail('foreground must not poll'),
      restart: () => { submissions++; return rejected(reason); },
    });
    assert.equal(submissions, Number(reason !== 'starting'));
    assert.equal(result.waiting, 1);
    assert.deepEqual(group.restart, { status: 'waiting', runId: 'X', runtime: 'claude', reason, deadlineAt: 45027 });
    if (reason === 'stale_target') {
      const events = [];
      let reads = 0;
      const terminal = await waitForConfigRestart(group, 'multi', dependencies({
        identity: () => { events.push('read'); return live(++reads === 1 ? 'X' : 'Y', 'claude'); },
        restart: request => { events.push(request.runId); return accepted; },
      }));
      assert.deepEqual(events, ['read', 'read', 'Y']);
      assert.deepEqual(terminal, accepted);
    }
  }

  const time = clock();
  const events = [];
  const group = { sessionGroup, status: 'restart_needed', runId: 'X', liveRuntime: 'claude' };
  await restartAfterConfigSave({ groups: [group] }, 'multi', {
    ...dependencies(), ...time, observedAt: -42600, window: () => 0,
    identity: () => live('X', 'claude'),
    restart: () => { events.push(time.now()); return rejected('not_ready'); },
  });
  assert.deepEqual(events, [0, 1000, 2000]);
  assert.equal(time.now(), 2400);
  assert.deepEqual(group.restart, rejected('not_ready'));
});

test('submission gets the smaller deadline and the last read can exhaust it', async () => {
  const bound = Date.now() + 200;
  await requestConfigRestart({ sessionGroup, runId: 'X', deadlineAt: bound }, (request, options) => {
    assert.equal(request.expectedRunId, 'X');
    assert.equal(options.deadlineAt, bound);
    return { kind: 'accepted', reply: { result: 'accepted' } };
  });

  for (const phase of ['identity', 'configuration']) {
    const time = clock();
    assert.deepEqual(await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
      ...time, identity: () => {
        if (phase === 'identity') time.advance(3000);
        return live('X', 'claude');
      },
      desired: () => {
        if (phase === 'configuration') time.advance(3000);
        return { runtime: 'codex' };
      },
    })), rejected('starting'));
  }
});

test('the new runtime can match while a default model save still needs a restart', async () => {
  for (const change of ['runtime switched back', 'default model switched back']) {
    let reads = 0;
    const modelRuntime = change === 'runtime switched back' ? undefined : 'codex';
    const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
      modelRuntime, identity: () => live('X', 'codex', ++reads === 2),
      restart: () => modelRuntime ? accepted : assert.fail('runtime already matches'),
    }));
    assert.deepEqual(result, modelRuntime ? accepted : { status: 'effective' });
  }
});

test('independent waits hand the losing request to the replacement without restarting it', async () => {
  for (const conflict of ['manual_restart_pending', 'fence_conflict']) {
    let run = 'X';
    const submissions = [];
    for (const modelRuntime of [undefined, 'claude']) {
      const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
        modelRuntime, identity: () => live(run, run === 'X' ? 'claude' : 'codex'),
        restart: request => {
          submissions.push(request.runId);
          if (submissions.length === 1) return accepted;
          run = 'Y';
          return rejected(conflict);
        },
      }));
      assert.deepEqual(result, modelRuntime ? { status: 'effective' } : accepted);
    }
    assert.deepEqual(submissions, ['X', 'X']);
  }
});

test('post-save observation includes filtered launch records before tmux exists', async () => {
  const runs = () => [
    ['origin', 'claude', 'default'], ['chat:runtime-pin', 'claude', 'default'],
    ['chat:model-pin', 'claude', 'default'], ['chat:inherited', 'claude', 'default'],
    ['chat:other-runtime', 'codex', 'default'], ['chat:explicit-launch', 'claude', 'override'],
  ].map(([sessionGroup, runtime, mode]) => ({ sessionGroup, runtime, mode, runId: sessionGroup, phase: 'launching' }));
  for (const sessionMode of ['single', 'multi']) {
    for (const modelRuntime of [undefined, 'claude']) {
      const observed = await observeRuntimeGroups('codex', sessionMode, {
        afterSave: true, modelRuntime, runs, list: () => [],
        identity: () => ({ present: false }),
        overrides: groups => groups.filter(group => group === (modelRuntime ? 'chat:model-pin' : 'chat:runtime-pin'))
          .map(sessionGroup => ({ sessionGroup })),
      });
      assert.deepEqual(observed.groups.filter(row => row.status === 'starting').map(row => row.runId), sessionMode === 'single'
        ? ['origin']
        : modelRuntime ? ['chat:inherited', 'chat:runtime-pin', 'origin']
          : ['chat:explicit-launch', 'chat:inherited', 'chat:model-pin', 'origin']);
    }
  }
});

test('a child CLI hands a conflict back as one JSON result', async () => {
  for (const reason of ['manual_restart_pending', 'fence_conflict']) {
    const { stdout } = await execFileAsync(process.execPath, [switchFixture, reason]);
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.data.waiting, 1);
    const group = result.data.groups[0];
    assert.equal(group.restart.reason, reason);
    assert.equal(group.restart.runId, 'X');
    const deps = dependencies({ identity: () => live('Y'), now: () => group.restart.deadlineAt - 5000 });
    assert.deepEqual(await waitForConfigRestart(group, 'multi', deps), { status: 'effective' });
  }
});

test('a model change keeps its restart after the runtime switches away and back', async () => {
  let baseline = 'agy', current = live('X', 'codex', false);
  const time = clock();
  const requests = [];
  const deps = dependencies({
    ...time, identity: () => current, desired: () => ({ runtime: baseline }),
    pause: async ms => {
      if (time.now() === 0) time.advance(ms);
      baseline = 'codex';
      current = live('X');
    },
    restart: ({ runId }) => {
      requests.push(runId);
      current = live('Y');
      return accepted;
    },
  });
  const results = await Promise.all([
    waitForConfigRestart(waiting('starting'), 'multi', deps),
    waitForConfigRestart(waiting('starting'), 'multi', { ...deps, modelRuntime: 'codex' }),
    waitForConfigRestart(waiting('starting'), 'multi', deps),
  ]);
  assert.deepEqual(requests, ['X']);
  assert.deepEqual(results, [{ status: 'effective' }, accepted, { status: 'effective' }]);
});

test('a mode change ends the pending check before reading or submitting the run', async () => {
  const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
    mode: () => ({ mode: 'single' }),
    identity: () => assert.fail('a changed mode should end the check'),
  }));
  assert.deepEqual(result, rejected('mode_changed'));
});

test('a starting session already on the saved runtime keeps its run without a background check', async () => {
  const observed = await observeRuntimeGroups('codex', 'multi', {
    afterSave: true, list: () => [{ sessionGroup }], runs: () => [], overrides: () => [],
    identity: name => name === sessionGroup ? live('X', 'codex', false) : { present: false },
  });
  const group = observed.groups.find(row => row.sessionGroup === sessionGroup);
  assert.equal(group.status, 'effective');
  assert.equal(group.runId, 'X');
  await restartAfterConfigSave(observed, 'multi', {
    ...dependencies(), observedAt: 0, noWait: true, window: () => 25000,
  });
  assert.equal(observed.waiting, 0);
  assert.equal(group.restart, undefined);
});

test('submission uses the earlier of the caller deadline and ten seconds from now', async t => {
  const now = 100000;
  t.mock.method(Date, 'now', () => now);
  for (const [deadlineAt, expected] of [[now + 3000, now + 3000], [now + 20000, now + 10000]]) {
    const send = t.mock.fn(() => ({ kind: 'accepted', reply: { result: 'accepted' } }));
    assert.deepEqual(await requestConfigRestart({ sessionGroup, runId: 'X', deadlineAt }, send), accepted);
    assert.equal(send.mock.calls.length, 1);
    assert.equal(send.mock.calls[0].arguments[1].deadlineAt, expected);
  }
});

test('a recorded run without live identity keeps waiting until it becomes ready', async () => {
  const time = clock();
  const submissions = [];
  const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
    ...time,
    identity: () => time.now() === 0 ? { present: false } : live('X', 'claude'),
    runs: () => [{ sessionGroup, runId: 'X', phase: 'launching' }],
    restart: request => { submissions.push([time.now(), request.runId]); return accepted; },
  }));
  assert.deepEqual(result, accepted);
  assert.deepEqual(submissions, [[1000, 'X']]);
});

test('a model override saved while a session starts prevents its default model restart', async () => {
  const time = clock();
  const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
    ...time, modelRuntime: 'codex',
    identity: () => live('X', 'codex', time.now() > 0),
    overrides: (groups, runtime) => {
      assert.deepEqual(groups, [sessionGroup]);
      assert.equal(runtime, 'codex');
      return time.now() > 0 ? [{ sessionGroup, runtime }] : [];
    },
  }));
  assert.deepEqual(result, { status: 'effective' });
});

test('a stale or stopped run is submitted only once while its replacement is checked', async () => {
  for (const reason of ['stale_target', 'already_stopped']) {
    const time = clock();
    const requests = [];
    const result = await waitForConfigRestart(waiting('starting'), 'multi', dependencies({
      ...time, identity: () => live(time.now() < 2000 ? 'X' : 'Y', 'claude'),
      restart: request => {
        requests.push([time.now(), request.runId, request.deadlineAt]);
        return request.runId === 'X' ? rejected(reason) : accepted;
      },
    }));
    assert.deepEqual(result, accepted);
    assert.deepEqual(requests, [[0, 'X', 3000], [2000, 'Y', 3000]]);
  }
});

test('a changed session mode blocks restart admission after the save', async () => {
  const group = { sessionGroup, status: 'restart_needed', runId: 'X', liveRuntime: 'claude' };
  const observed = { groups: [group] };
  const restart = () => assert.fail('restart must not be submitted after the mode changes');
  await restartAfterConfigSave(observed, 'single', {
    ...dependencies({ restart }), observedAt: 0, modeChanged: true, window: () => 25000,
  });
  assert.deepEqual(group.restart, rejected('mode_changed'));
});

test('a foreground already-stopped response hands replacement tracking to the background', async () => {
  const group = { sessionGroup, status: 'restart_needed', runId: 'X', liveRuntime: 'claude' };
  const observed = { groups: [group] };
  const requests = [];
  await restartAfterConfigSave(observed, 'multi', {
    ...dependencies({ restart: request => { requests.push(request.runId); return rejected('already_stopped'); } }),
    observedAt: 0, noWait: true, window: () => 25000,
  });
  assert.equal(observed.waiting, 1);
  assert.deepEqual(group.restart, {
    status: 'waiting', reason: 'stale_target', runId: 'X', runtime: 'claude', deadlineAt: 70000,
  });
  const time = clock();
  const result = await waitForConfigRestart(group, 'multi', dependencies({
    ...time, identity: () => live(time.now() === 0 ? 'X' : 'Y', 'claude'),
    restart: request => { requests.push(request.runId); return accepted; },
  }));
  assert.deepEqual(result, accepted);
  assert.deepEqual(requests, ['X', 'Y']);
});
