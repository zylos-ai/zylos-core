import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeRuntimeUpgrade, runtimeCommand } from '../runtime.js';
import { ZYLOS_DIR } from '../../lib/config.js';
import { observeRuntimeGroups, requestConfigRestart } from '../../lib/config-restart.js';
import { createUpgradeCli } from '../../lib/runtime/shared/upgrade-cli.js';

const running = (runtime, runId) => ({ present: true, ready: true, runtime, runId });
const codexGroups = {
  origin: running('claude', 'run-origin'),
  'chat:a': running('codex', 'run-a'),
  'chat:b': running('codex', 'run-b'),
};

function fixture({
  sessions = codexGroups, after = sessions, sessionMode = 'multi', listError,
  outcome = { outcome: 'updated' }, restartResult = () => ({ status: 'accepted' }),
  upgradeCli, runFile, guard,
} = {}) {
  const calls = [], requests = [], sampled = [];
  let snapshot = sessions;
  const dependencies = {
    mode: () => ({ mode: sessionMode }),
    runtimeFor: () => ({ install: { upgradeCli: upgradeCli ?? (({ root }) => {
      assert.equal(root, ZYLOS_DIR);
      calls.push('upgrade');
      snapshot = after;
      return outcome;
    }) } }),
    observe: (target, mode, options) => {
      calls.push('observe');
      return observeRuntimeGroups(target, mode, {
        ...options,
        list: () => {
          if (listError) throw listError;
          return Object.keys(snapshot).flatMap(sessionGroup => [{ sessionGroup }, { sessionGroup }]);
        },
        overrides: () => {
          calls.push('read overrides');
          return [{ sessionGroup: 'chat:a' }];
        },
        identity: group => {
          sampled.push(group);
          return snapshot[group] ?? { present: false };
        },
      });
    },
    restart: request => {
      calls.push('restart');
      requests.push(request);
      return restartResult(request);
    },
    runFile,
    guard,
  };
  return { calls, requests, sampled, run: (flags = [], target = 'codex') =>
    executeRuntimeUpgrade(target, flags, dependencies) };
}

test('a complete empty match list upgrades without confirmation or restart', async () => {
  const sessions = {
    origin: codexGroups.origin,
    'chat:starting': { ...running('codex', 'run-starting'), ready: false },
  };
  const f = fixture({ sessions, after: codexGroups });
  assert.deepEqual(await f.run(), { ok: true, data: {
    result: 'updated', groups: [], groupsComplete: true, observationErrors: [],
  } });
  assert.deepEqual(f.calls, ['observe', 'upgrade']);
  assert.deepEqual(f.requests, []);
});

test('live matches require confirmation before the adapter can upgrade', async () => {
  const f = fixture();
  const result = await f.run(['--json']);
  assert.equal(result.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(result.error.groups, ['chat:a', 'chat:b']);
  assert.match(result.error.message, /zylos runtime upgrade codex with --yes/);
  assert.deepEqual(f.calls, ['observe']);
});

test('an approved upgrade restarts each fresh matching run once', async () => {
  const f = fixture({ after: {
    origin: codexGroups.origin,
    'chat:a': running('codex', 'run-a-new'),
    'chat:b': running('claude', 'run-b-new'),
    'chat:new': running('codex', 'run-new'),
  } });
  const result = await f.run(['--yes']);
  assert.deepEqual(f.calls, ['observe', 'upgrade', 'observe', 'restart', 'restart']);
  assert.deepEqual(f.requests, [
    { sessionGroup: 'chat:a', runId: 'run-a-new' },
    { sessionGroup: 'chat:new', runId: 'run-new' },
  ]);
  assert.equal(result.data.groupsComplete, true);
  assert.deepEqual(result.data.groups.map(group => [group.sessionGroup, group.restart.status]),
    [['chat:a', 'accepted'], ['chat:new', 'accepted']]);
});

test('an upgrade failure returns its error without a restart or a second scan', async () => {
  const f = fixture({ outcome: { outcome: 'failed', error: 'update command failed' } });
  assert.deepEqual(await f.run(['--yes']), { ok: false, error: {
    code: 'RUNTIME_UPGRADE_FAILED', message: 'update command failed',
  } });
  assert.deepEqual(f.calls, ['observe', 'upgrade']);
  assert.deepEqual(f.requests, []);
});

test('an adapter timeout has its own error code and submits no restart', async () => {
  const f = fixture({ outcome: { outcome: 'timeout', timeoutMs: 300000 } });
  const result = await f.run(['--yes'], 'agy');
  assert.equal(result.error.code, 'RUNTIME_UPGRADE_TIMEOUT');
  assert.deepEqual(f.calls, ['observe', 'upgrade']);
  assert.deepEqual(f.requests, []);
});

test('a subprocess timeout reported as failed still has the timeout code', async () => {
  const upgradeCli = createUpgradeCli({
    id: 'codex', identity: { findExecutable: () => '/fixture/codex' }, timeoutMs: 60000,
  });
  const f = fixture({ upgradeCli, runFile: () => {
    throw Object.assign(new Error('update command killed'), { killed: true });
  } });
  assert.equal((await f.run(['--yes'])).error.code, 'RUNTIME_UPGRADE_TIMEOUT');
  assert.deepEqual(f.calls, ['observe']);
  assert.deepEqual(f.requests, []);
});

test('one refused restart keeps its reason without blocking another group', async () => {
  const sent = [];
  const f = fixture({ restartResult: target => requestConfigRestart(target, request => {
    sent.push([request.sessionGroup, request.expectedRunId]);
    return request.sessionGroup === 'chat:a'
      ? { kind: 'rejected', reply: { reason: 'fence_conflict' } }
      : { kind: 'accepted', reply: { result: 'accepted' } };
  }) });
  const result = await f.run(['--yes']);
  assert.deepEqual(sent, [['chat:a', 'run-a'], ['chat:b', 'run-b']]);
  assert.deepEqual(result.data.groups.map(group => group.restart), [
    { status: 'not_restarted', reason: 'fence_conflict' }, { status: 'accepted' },
  ]);
});

test('an incomplete list prompts even with no visible matches and remains incomplete after approval', async () => {
  const f = fixture({ listError: new Error('cannot list sessions') });
  const unconfirmed = await f.run();
  assert.equal(unconfirmed.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(unconfirmed.error.groups, []);
  assert.deepEqual(f.calls, ['observe']);
  const result = await f.run(['--yes']);
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls, ['observe', 'observe', 'upgrade', 'observe']);
  assert.equal(result.data.groupsComplete, false);
  assert.deepEqual(result.data.observationErrors, [
    { source: 'tmux', sessionGroup: null, code: 'READ_FAILED', message: 'cannot list sessions' },
  ]);
  assert.deepEqual(f.requests, []);
});

test('an unidentified running runtime warns without guessing its restart target', async () => {
  const f = fixture({ sessions: { ...codexGroups, 'chat:unknown': running('unknown', 'run-unknown') } });
  const result = await f.run(['--yes']);
  assert.equal(result.data.groupsComplete, false);
  assert.deepEqual(result.data.observationErrors.map(error => error.sessionGroup), ['chat:unknown']);
  assert.deepEqual(f.requests.map(request => request.sessionGroup), ['chat:a', 'chat:b']);
});

test('single-session mode samples and restarts only Origin', async () => {
  const f = fixture({ sessionMode: 'single', sessions: { ...codexGroups, origin: running('codex', 'run-origin') },
    listError: new Error('single mode must not list other groups'),
  });
  const result = await f.run(['--yes']);
  assert.equal(result.data.groupsComplete, true);
  assert.deepEqual(f.sampled, ['origin', 'origin']);
  assert.deepEqual(f.requests, [{ sessionGroup: 'origin', runId: 'run-origin' }]);
});

test('legacy session mode cannot silently treat an unverified inventory as empty', async () => {
  const f = fixture({ sessionMode: null });
  assert.equal((await f.run()).error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(f.calls, []);
  const result = await f.run(['--yes']);
  assert.equal(result.data.groupsComplete, false);
  assert.deepEqual(f.calls, ['upgrade']);
});

test('the runtime command dispatches upgrade and prints its JSON result', async t => {
  const print = t.mock.method(console, 'log', () => {});
  const f = fixture({ sessions: { origin: codexGroups.origin } });
  const result = await runtimeCommand(['upgrade', 'codex', '--json'], { upgrade: (target, flags) => f.run(flags, target) });
  assert.equal(result.data.result, 'updated');
  assert.deepEqual(f.calls, ['observe', 'upgrade']);
  assert.equal(print.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(print.mock.calls[0].arguments[0]), result);
});

test('runtime CLI update reports partial restart rejection after upgrading', async () => {
  const f = fixture({ restartResult: ({ sessionGroup }) => sessionGroup === 'chat:a'
    ? { status: 'accepted' } : { status: 'not_restarted', reason: 'restart_all_pending' } });
  const result = await f.run(['--yes']);
  assert.equal(result.error.code, 'UPGRADE_IN_PROGRESS');
  assert.match(result.error.message, /CLI was updated/);
  assert.deepEqual(f.calls, ['observe', 'upgrade', 'observe', 'restart', 'restart']);
});

test('runtime CLI update checks upgrade state again just before invoking the installer', async () => {
  let checks = 0;
  const f = fixture({ guard() {
    if (++checks === 2) throw Object.assign(new Error('upgrade started'), { code: 'UPGRADE_IN_PROGRESS', phase: 'install' });
  } });
  const result = await f.run(['--yes']);
  assert.equal(result.error.code, 'UPGRADE_IN_PROGRESS');
  assert.equal(result.error.phase, 'install');
  assert.deepEqual(f.calls, ['observe']);
});
