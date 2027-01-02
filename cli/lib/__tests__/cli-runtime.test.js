import { runtimeAuthFixture } from './helpers/runtime-auth.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateConfigWithLock } from '../config-lock.js';
import { readConfigStrict } from '../config-store.js';
import { executeRuntimeSwitch } from '../../commands/runtime.js';
import { observeRuntimeGroups } from '../config-restart.js';
import { credentialDirectory } from '../credentials/store.js';

for (const name of ['CLAUDE.md', 'AGENTS.md']) {
  fs.writeFileSync(path.join(process.env.ZYLOS_DIR, name), 'Legacy fixture instructions\n');
}

const runtimeCredentialCommand = fileURLToPath(new URL('./fixtures/runtime-credential-command.js', import.meta.url));

function runtimeCredentialEnv(target) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-stdin-'));
  const root = path.join(home, 'zylos');
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos', 'config.json'), JSON.stringify({ runtime: target }));
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) {
    fs.writeFileSync(path.join(root, name), 'Legacy fixture instructions\n');
  }
  return { PATH: '/usr/bin:/bin', TZ: process.env.TZ, HOME: home, ZYLOS_DIR: root };
}

function fixture({ target = 'codex', findExecutable, checkAuth, ...overrides } = {}) {
  const calls = [];
  const deps = {
    read: () => { calls.push('read'); return { state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }; },
    mode: () => ({ mode: 'multi' }),
    runtimeFor: id => {
      calls.push('adapter');
      return runtimeAuthFixture(id, {
        findExecutable: findExecutable ?? (() => { calls.push('exists'); return '/fixture/bin/' + id; }),
        auth: { checkAuth: checkAuth ?? (() => { calls.push('auth'); return { status: 'success' }; }) },
      });
    },
    credentials: () => { calls.push('credentials'); return true; },
    hooksReady: () => { calls.push('hooks'); return { ready: true, pendingMigration: false }; },
    write: () => { calls.push('write'); return { previous: { runtime: 'claude' }, config: { runtime: target, session_mode: 'multi' }, changed: true }; },
    observe: async () => { calls.push('observe'); return { groups: [], groupsComplete: true, observationErrors: [] }; },
    ...overrides,
  };
  return { calls, run: flags => executeRuntimeSwitch(target, flags || [], deps) };
}

test('runtime probes the selected engine default and names the failing saved credential', async t => {
  const id = 'fixture00021';
  const dir = credentialDirectory(process.env.ZYLOS_DIR, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime: 'codex', kind: 'api-key', name: 'Team key', baseUrl: null, rev: '1111111111111111',
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'secret'), 'fixture', { mode: 0o600 });
  const verify = t.mock.fn(async () => ({ ok: false, reason: 'unauthorized' }));
  const builtinAuth = t.mock.fn(async () => ({ status: 'success' }));
  const f = fixture({
    read: () => ({ state: 'ok', config: { runtime: 'claude', default_credentials: { codex: id } } }),
    runtimeFor: async runtime => {
      const adapter = await runtimeAuthFixture(runtime, { auth: { checkAuth: builtinAuth } });
      return { ...adapter, credentials: { ...adapter.credentials, verify } };
    },
  });
  const rejected = await f.run();
  assert.equal(rejected.error.code, 'AUTH_FAILED');
  assert.equal(rejected.error.authStatus, 'failure');
  assert.match(rejected.error.message, /Team key.*--replace fixture00021/);
  assert.equal(verify.mock.calls[0].arguments[0].id, id);
  assert.equal(builtinAuth.mock.callCount(), 0);
  assert.equal((await f.run(['--save-apikey', 'fixture-new'])).ok, true);
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(builtinAuth.mock.callCount(), 1);
});

test('runtime prechecks are ordered and stop before persistence', async () => {
  const success = fixture();
  assert.equal((await success.run()).data.result, 'saved');
  assert.deepEqual(success.calls, ['adapter', 'read', 'exists', 'hooks', 'auth', 'observe', 'write', 'observe']);
  for (const [override, code, expected] of [
    [{ findExecutable: () => null, prepareCli: () => { assert.fail('always-installed runtime must not run the installer'); } }, 'RUNTIME_NOT_INSTALLED', ['adapter', 'read']],
    [{ read: () => ({ state: 'error' }) }, 'CONFIG_UNREADABLE', ['adapter']],
    [{ hooksReady: () => ({ ready: false, pendingMigration: false }) }, 'RUNTIME_SETUP_INCOMPLETE', ['adapter', 'read', 'exists']],
    [{ checkAuth: () => ({ status: 'uncertain' }) }, 'AUTH_NOT_CONFIRMED', ['adapter', 'read', 'exists', 'hooks']],
  ]) {
    const f = fixture(override); const result = await f.run();
    if (code === 'RUNTIME_NOT_INSTALLED') assert.equal(result.error.message, 'codex CLI missing; run zylos init');
    assert.equal(result.error.code, code); assert.deepEqual(result.error.persisted, []); assert.deepEqual(f.calls, expected);
  }
  const invalid = fixture();
  assert.equal((await invalid.run(['--unknown'])).error.code, 'INVALID_ARGUMENT');
  assert.deepEqual(invalid.calls, ['adapter']);
});

test('piped credentials save the same values and report the same switch result as argument credentials', () => {
  const value = 'runtime-stdin-fixture-value';
  for (const [target, flag, credential, file] of [
    ['claude', '--save-apikey', 'ANTHROPIC_API_KEY', 'zylos/.env'],
    ['claude', '--save-setup-token', 'CLAUDE_CODE_OAUTH_TOKEN', 'zylos/.env'],
    ['codex', '--save-apikey', 'OPENAI_API_KEY', '.codex/auth.json'],
    ['agy', '--save-apikey', 'GEMINI_API_KEY', 'zylos/.env'],
  ]) {
    const results = [];
    for (const fromStdin of [false, true]) {
      const env = runtimeCredentialEnv(target);
      const flags = fromStdin ? [`${flag}-stdin`] : [flag, value];
      const result = spawnSync(process.execPath, [runtimeCredentialCommand, target, ...flags, '--json'], {
        env,
        input: fromStdin ? ` \t${value}\r\n\n` : '',
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal((result.stdout + result.stderr).includes(value), false);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const saved = fs.readFileSync(path.join(env.HOME, file), 'utf8');
      const savedValue = file.endsWith('.json')
        ? JSON.parse(saved)[credential]
        : saved.split('\n').find(line => line.startsWith(`${credential}=`))?.slice(credential.length + 1);
      assert.equal(savedValue, value);
      results.push({ data: JSON.parse(result.stdout), saved });
    }
    assert.deepEqual(results[0], results[1]);
  }
});

test('stdin credential input and option errors stop before configuration or persistence', async () => {
  const unreadable = {
    [Symbol.asyncIterator]() { assert.fail('stdin must not be read for invalid options or a terminal'); },
  };
  const key = '--save-apikey-stdin';
  const token = '--save-setup-token-stdin';
  for (const [target, flags, stdin, expected] of [
    ['claude', [key], Readable.from([]), /Missing value on stdin/],
    ['claude', [token], Readable.from([Buffer.from(' \n\t')]), /Missing value on stdin/],
    ['claude', [key], { isTTY: true, ...unreadable }, /requires input from a pipe or file/],
    ['claude', [key], { [Symbol.asyncIterator]() { throw new Error('private input'); } }, /Could not read stdin/],
    ['claude', [key, '--save-apikey', 'fixture'], unreadable, /Choose either --save-apikey or/],
    ['claude', ['--save-setup-token', 'fixture', token], unreadable, /Choose either --save-setup-token or/],
    ['claude', [key, token], unreadable, /Choose either API key or setup token/],
    ['claude', [key, '--save-setup-token', 'fixture'], unreadable, /Choose either API key or setup token/],
    ['claude', ['--save-apikey', 'fixture', token], unreadable, /Choose either API key or setup token/],
    ['codex', [token], unreadable, /--save-setup-token-stdin requires claude/],
    ['claude', [key, key], unreadable, /Invalid or duplicate option/],
  ]) {
    const f = fixture({ target, stdin });
    const result = await f.run(flags);
    assert.equal(result.error.code, 'INVALID_ARGUMENT');
    assert.match(result.error.message, expected);
    assert.doesNotMatch(result.error.message, /private input/);
    assert.deepEqual(result.error.persisted, []);
    assert.deepEqual(f.calls, ['adapter']);
  }
});

test('stdin credentials are absent from the result when saving throws', async () => {
  const value = 'runtime-stdin-fixture-value';
  const f = fixture({
    stdin: Readable.from([Buffer.from(value)]),
    credentials: (_runtime, { apiKey }) => { throw new Error(`Could not save ${apiKey}`); },
  });
  const result = await f.run(['--save-apikey-stdin']);
  assert.equal(result.error.code, 'CREDENTIAL_SAVE_FAILED');
  assert.equal(JSON.stringify(result).includes(value), false);
});

function assertCredentialInputError(output, env) {
  const { error } = JSON.parse(output.stdout);
  assert.equal(error.code, 'INVALID_ARGUMENT');
  assert.deepEqual(error.persisted, []);
  assert.doesNotMatch(output.stdout + output.stderr, /private-stdin-fixture/);
  assert.equal(fs.existsSync(path.join(env.ZYLOS_DIR, '.env')), false);
  assert.equal(fs.existsSync(path.join(env.HOME, '.codex', 'auth.json')), false);
}

test('internal control characters are rejected for both stdin flags before saving', () => {
  for (const [target, flag, control] of [
    ['claude', '--save-apikey-stdin', '\n'],
    ['codex', '--save-apikey-stdin', '\n'],
    ['agy', '--save-apikey-stdin', '\n'],
    ['claude', '--save-setup-token-stdin', '\n'],
    ['codex', '--save-apikey-stdin', '\t'],
    ['codex', '--save-apikey-stdin', '\x00'],
    ['codex', '--save-apikey-stdin', '\x7f'],
  ]) {
    const env = runtimeCredentialEnv(target);
    const result = spawnSync(process.execPath, [runtimeCredentialCommand, target, flag, '--json'], {
      env, input: `  private-stdin-fixture${control}tail\n`, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assertCredentialInputError(result, env);
  }
});

test('stdin accepts exactly 64 KiB of UTF-8, including surrounding whitespace', () => {
  const value = '\u00e9'.repeat(32 * 1024 - 1);
  const input = ` ${value}\n`;
  assert.equal(Buffer.byteLength(input), 64 * 1024);
  const env = runtimeCredentialEnv('codex');
  const result = spawnSync(process.execPath, [runtimeCredentialCommand, 'codex', '--save-apikey-stdin', '--json'], {
    env, input, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(env.HOME, '.codex', 'auth.json'), 'utf8'));
  assert.ok(saved.OPENAI_API_KEY === value);
  assert.equal((result.stdout + result.stderr).includes(value.slice(0, 16)), false);
});

test('stdin rejects the first byte over 64 KiB without waiting for the pipe to close', async () => {
  const flag = '--save-setup-token-stdin';
  const env = runtimeCredentialEnv('claude');
  const child = spawn(process.execPath, [runtimeCredentialCommand, 'claude', flag, '--json'], {
    env, timeout: 5000, killSignal: 'SIGKILL',
  });
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', chunk => { output[stream] += chunk; });
  }
  child.stdin.on('error', () => {}); // The child closes the pipe on rejection.
  const prefix = 'private-stdin-fixture';
  const input = prefix.padEnd(64 * 1024 - 1, 'x') + '\u00e9';
  assert.equal(Buffer.byteLength(input), 64 * 1024 + 1);
  child.stdin.write(input);
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 1);
  assertCredentialInputError(output, env);
});

for (const target of ['claude', 'codex', 'agy']) {
  test(`${target} runtime switch distinguishes rejected credentials from uncertain authentication`, async () => {
    const messages = [];
    for (const [status, code] of [['failure', 'AUTH_FAILED'], ['uncertain', 'AUTH_NOT_CONFIRMED'], ['throws', 'AUTH_NOT_CONFIRMED']]) {
      const result = await executeRuntimeSwitch(target, ['--save-apikey', 'fixture-key'], {
        read: () => ({ state: 'ok', config: { runtime: target === 'claude' ? 'codex' : 'claude', session_mode: 'multi' } }),
        runtimeFor: id => runtimeAuthFixture(id, { auth: { checkAuth: () => {
          if (status === 'throws') throw new Error('private probe error');
          return { status };
        } } }), credentials: () => true, hooksReady: () => ({ ready: true }),
        write: () => { assert.fail('must not save runtime after rejected or uncertain auth'); },
        observe: () => { assert.fail('must not observe sessions after failed precheck'); },
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.equal(result.error.authStatus, status === 'failure' ? 'failure' : 'uncertain');
      assert.deepEqual(result.error.persisted, ['apiKey']);
      messages.push(result.error.message);
      if (status === 'failure') {
        assert.match(result.error.message, /credentials rejected or not logged in/);
        assert.ok(result.error.message.includes(target === 'agy'
          ? 'zylos runtime agy --save-apikey <key>' : `zylos auth ${target}`));
      } else {
        assert.match(result.error.message, /check network\/proxy connectivity, then retry/);
        assert.doesNotMatch(result.error.message, /replace credentials|zylos auth|--save-apikey/);
      }
    }
    assert.notEqual(messages[0], messages[1]);
    assert.equal(messages[1], messages[2]);
  });
}

test('default switch submits confirmed runs after saving and reports each refusal independently', async () => {
  const requests = [];
  const f = fixture({
    observe: async (baseline, mode, options) => observeRuntimeGroups(baseline, mode, {
      ...options, runs: () => [],
      list: () => ['chat:a', 'chat:b', 'chat:explicit', 'chat:starting'].map(sessionGroup => ({ sessionGroup })),
      overrides: () => [{ sessionGroup: 'chat:explicit' }],
      identity: sessionGroup => sessionGroup === 'origin' ? { present: false }
        : { present: true, ready: sessionGroup !== 'chat:starting', runId: `run-${sessionGroup}`, runtime: 'claude', launchConfig: { runtime: 'claude', mode: 'default' } },
    }),
    restart: target => {
      assert.ok(f.calls.includes('write'));
      requests.push(target);
      return target.sessionGroup === 'chat:a' ? { status: 'not_restarted', reason: 'fence_conflict' } : { status: 'accepted' };
    },
  });
  const unconfirmed = await f.run();
  assert.equal(unconfirmed.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(unconfirmed.error.groups, ['chat:a', 'chat:b']);
  assert.equal(f.calls.includes('write'), false);
  const result = await f.run(['--yes', '--no-wait']);
  assert.equal(result.data.result, 'saved');
  assert.equal(result.data.waiting, 2);
  assert.deepEqual(requests.map(({ sessionGroup, runId }) => ({ sessionGroup, runId })), [
    { sessionGroup: 'chat:a', runId: 'run-chat:a' }, { sessionGroup: 'chat:b', runId: 'run-chat:b' },
  ]);
  assert.deepEqual(result.data.groups.map(row => [row.sessionGroup, row.restart?.reason ?? row.restart?.status ?? row.status]), [
    ['chat:a', 'fence_conflict'], ['chat:b', 'accepted'], ['chat:explicit', 'override_kept'], ['chat:starting', 'starting'], ['origin', 'not_running'],
  ]);
});

test('real writer preserves concurrent keys and returns the lock-time baseline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-control-runtime-config-'));
  const file = path.join(dir, 'config.json');
  const save = update => updateConfigWithLock({ configFile: file, lockFile: `${file}.lock`, update });
  try {
    for (const concurrentRuntime of ['codex', 'claude']) {
      fs.writeFileSync(file, JSON.stringify({ runtime: concurrentRuntime === 'codex' ? 'claude' : 'codex', session_mode: 'multi', keep: 1 }));
      const f = fixture({ read: () => readConfigStrict(file), hooksReady: () => {
        save({ set: { runtime: concurrentRuntime, concurrent: 2 } }); return { ready: true, pendingMigration: false };
      }, write: save });
      const result = await f.run(['--save-apikey', 'fixture-key']);
      assert.equal(result.ok, true); assert.equal(result.data.previousBaseline, concurrentRuntime);
      assert.equal(result.data.result, concurrentRuntime === 'codex' ? 'unchanged' : 'saved');
      assert.deepEqual(readConfigStrict(file).config, { runtime: 'codex', session_mode: 'multi', keep: 1, concurrent: 2 });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runtime switch reports upgrade rejection after saving without rolling back', async () => {
  const f = fixture({
    observe: async () => ({ groups: ['chat:a', 'chat:b'].map(sessionGroup => ({
      sessionGroup, runId: sessionGroup, inherits: true, status: 'restart_needed',
    })), groupsComplete: true, observationErrors: [] }),
    restart: ({ sessionGroup }) => sessionGroup === 'chat:a' ? { status: 'accepted' }
      : { status: 'not_restarted', reason: 'restart_all_pending' },
  });
  const result = await f.run(['--yes']);
  assert.equal(result.error.code, 'UPGRADE_IN_PROGRESS');
  assert.match(result.error.message, /Configuration was saved/);
  assert.deepEqual(result.error.persisted, ['runtime']);
  assert.equal(f.calls.filter(call => call === 'write').length, 1);
});

test('runtime switch checks again before installing, saving credentials and writing the baseline', async () => {
  for (const stage of ['install', 'credentials', 'baseline']) {
    let checks = 0;
    const f = fixture({
      ...(stage === 'install' && { target: 'agy', findExecutable: () => null,
        prepareCli: () => assert.fail('installer ran after upgrade began') }),
      guard() {
        if (++checks === (stage === 'baseline' ? 3 : 2)) {
          throw Object.assign(new Error('upgrade started'), { code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2 });
        }
      },
      restart: () => assert.fail('restart ran after upgrade began'),
    });
    const result = await f.run(stage === 'credentials' ? ['--save-apikey', 'fixture-key'] : ['--yes']);
    assert.deepEqual(result.error, { code: 'UPGRADE_IN_PROGRESS', message: 'upgrade started', phase: 'restart', waiting: 2, persisted: [] });
    assert.equal(f.calls.includes('credentials'), false);
    assert.equal(f.calls.includes('write'), false);
  }
});

function repairFixture({
  sessions = { 'chat:stale': { runtime: 'claude' } },
  overrides = () => [],
  list = () => Object.keys(sessions).map(sessionGroup => ({ sessionGroup })),
  guard = () => {},
  restartResult = { status: 'accepted' },
} = {}) {
  const requests = [];
  const f = fixture({
    read: () => ({ state: 'ok', config: { runtime: 'codex', session_mode: 'multi' } }),
    write: () => assert.fail('same-target repair must not write the baseline'),
    guard,
    observe: (baseline, mode) => observeRuntimeGroups(baseline, mode, {
      list,
      overrides,
      identity(sessionGroup) {
        const session = sessions[sessionGroup];
        if (!session) return { present: false };
        return { present: true, ready: true, runId: `run-${sessionGroup}`,
          launchConfig: { runtime: session.runtime, mode: 'default' }, ...session };
      },
    }),
    restart(request) {
      requests.push(request);
      return restartResult;
    },
  });
  return { ...f, requests };
}

function mixedRepairFixture() {
  return repairFixture({
    sessions: {
      'chat:stale': { runtime: 'claude' },
      'chat:override': { runtime: 'claude' },
      'chat:aligned': { runtime: 'codex' },
      'chat:starting': { runtime: 'claude', ready: false },
      'chat:unknown': { runtime: 'unknown', launchConfig: null },
      'chat:no-run-id': { runtime: 'claude', runId: null },
    },
    overrides: () => [{ sessionGroup: 'chat:override' }],
  });
}

test('same-target repair confirms only the stale group', async () => {
  const f = mixedRepairFixture();
  const result = await f.run();
  assert.equal(result.error?.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(result.error.groups, ['chat:stale']);
  assert.deepEqual(f.requests, []);
});

test('confirmed same-target repair restarts only the stale group', async () => {
  const f = mixedRepairFixture();
  const result = await f.run(['--yes']);
  assert.equal(result.data.result, 'unchanged');
  assert.deepEqual(f.requests, [{ sessionGroup: 'chat:stale', runId: 'run-chat:stale' }]);
  assert.deepEqual(result.data.groups.map(row => [row.sessionGroup, row.status, row.restart]), [
    ['chat:aligned', 'effective', undefined],
    ['chat:no-run-id', 'restart_needed', undefined],
    ['chat:override', 'override_kept', undefined],
    ['chat:stale', 'restart_needed', { status: 'accepted' }],
    ['chat:starting', 'starting', undefined],
    ['chat:unknown', 'unknown', undefined],
    ['origin', 'not_running', undefined],
  ]);
});

test('same-target repair restarts an identified stale session without launch config', async () => {
  const f = repairFixture({ sessions: { origin: { runtime: 'claude', launchConfig: null } } });
  const result = await f.run(['--yes']);
  assert.deepEqual(f.requests, [{ sessionGroup: 'origin', runId: 'run-origin' }]);
  assert.equal(result.data.groups[0].status, 'unknown');
  assert.deepEqual(result.data.groups[0].restart, { status: 'accepted' });
});

const upgradeError = () => Object.assign(new Error('Core upgrade is installing'), {
  code: 'UPGRADE_IN_PROGRESS', phase: 'install',
});

test('same-target repair rechecks the upgrade guard before restart', async () => {
  let observed = false;
  const f = repairFixture({
    list: () => { observed = true; return [{ sessionGroup: 'chat:stale' }]; },
    guard() { if (observed) throw upgradeError(); },
  });
  const result = await f.run(['--yes']);
  assert.equal(result.error?.code, 'UPGRADE_IN_PROGRESS');
  assert.equal(result.error.phase, 'install');
  assert.deepEqual(result.error.persisted, []);
  assert.deepEqual(f.requests, []);
});

test('same-target repair reports upgrade refusal with only newly persisted credentials', async () => {
  for (const [flags, persisted] of [[[], []], [['--save-apikey', 'fixture-key'], ['apiKey']]]) {
    const f = repairFixture({ restartResult: { status: 'not_restarted', reason: 'restart_all_pending' } });
    const result = await f.run(['--yes', ...flags]);
    assert.equal(result.error?.code, 'UPGRADE_IN_PROGRESS');
    assert.deepEqual(result.error.persisted, persisted);
    assert.match(result.error.message, /Some sessions may not have restarted/);
    assert.doesNotMatch(result.error.message, /Configuration was saved/);
    assert.deepEqual(f.requests, [{ sessionGroup: 'chat:stale', runId: 'run-chat:stale' }]);
  }
});

test('same-target repair uses identified stale groups when observation is incomplete', async () => {
  const f = repairFixture({
    sessions: { origin: { runtime: 'claude' } },
    list: () => { throw new Error('tmux listing unavailable'); },
  });
  const unconfirmed = await f.run();
  assert.equal(unconfirmed.error?.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(unconfirmed.error.groups, ['origin']);
  assert.deepEqual(f.requests, []);

  const result = await f.run(['--yes']);
  assert.deepEqual(f.requests, [{ sessionGroup: 'origin', runId: 'run-origin' }]);
  assert.equal(result.data.result, 'unchanged');
  assert.equal(result.data.groupsComplete, false);
  assert.deepEqual(result.data.observationErrors, [
    { source: 'tmux', sessionGroup: null, code: 'READ_FAILED', message: 'tmux listing unavailable' },
  ]);
});

test('same-target rerun without candidates keeps its observed status', async () => {
  for (const [sessions, status] of [
    [{}, 'not_running'],
    [{ origin: { runtime: 'codex', launchConfig: null } }, 'unknown'],
  ]) {
    const f = repairFixture({ sessions });
    for (const flags of [[], ['--yes']]) {
      const result = await f.run(flags);
      assert.equal(result.data.result, 'unchanged');
      assert.equal(result.data.groups[0].status, status);
    }
    assert.deepEqual(f.requests, []);
  }
});

test('same-target rerun keeps incomplete observation diagnostics without candidates', async () => {
  const f = repairFixture({
    sessions: { origin: { runtime: 'claude' } },
    overrides: () => { throw new Error('override lookup unavailable'); },
  });
  for (const flags of [[], ['--yes']]) {
    const result = await f.run(flags);
    assert.equal(result.data.result, 'unchanged');
    assert.equal(result.data.groupsComplete, false);
    assert.deepEqual(result.data.observationErrors, [
      { source: 'overrides', sessionGroup: null, code: 'READ_FAILED', message: 'override lookup unavailable' },
    ]);
    assert.equal(result.data.groups[0].status, 'unknown');
  }
  assert.deepEqual(f.requests, []);
});

test('same-target rerun rejects an upgrade already in progress', async () => {
  const f = repairFixture({
    list: () => assert.fail('must not observe sessions while upgrading'),
    guard: () => { throw upgradeError(); },
  });
  const result = await f.run(['--yes']);
  assert.equal(result.error?.code, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(f.requests, []);
});

test('the saved runtime is observed again and the restart deadline starts before that observation', async () => {
  let now = 1000;
  const requests = [];
  const observations = [];
  const f = fixture({
    restartOptions: { now: () => now, window: runtime => {
      assert.equal(runtime, 'claude');
      return 28750;
    } },
    observe: (runtime, mode, options) => {
      const saved = f.calls.includes('write');
      observations.push({ runtime, mode, afterSave: options.afterSave, saved });
      if (!saved) {
        now = 5000;
        return { groups: [], groupsComplete: true, observationErrors: [] };
      }
      now = 8000;
      return { groups: [{ sessionGroup: 'origin', runId: 'new-observation', liveRuntime: 'claude',
        status: 'restart_needed', inherits: true }], groupsComplete: true, observationErrors: [] };
    },
    restart: request => { requests.push(request); return { status: 'accepted' }; },
  });
  const result = await f.run();
  assert.equal(result.data.result, 'saved');
  assert.deepEqual(observations, [
    { runtime: 'codex', mode: 'multi', afterSave: false, saved: false },
    { runtime: 'codex', mode: 'multi', afterSave: true, saved: true },
  ]);
  assert.deepEqual(requests, [{ sessionGroup: 'origin', runId: 'new-observation', deadlineAt: 78750 }]);
});

test('an observation failure during the CLI wait is reported on that run and keeps the runtime saved', async () => {
  let now = 1000;
  const error = Object.assign(new Error('identity unavailable'), { code: 'READ_FAILED' });
  const f = fixture({
    observe: (_, __, { afterSave }) => ({
      groups: afterSave ? [{
        sessionGroup: 'chat:0', runId: 'run-0', liveRuntime: 'claude', status: 'starting', inherits: true,
      }] : [], groupsComplete: true, observationErrors: [],
    }),
    restartOptions: {
      now: () => now,
      pause: ms => { now += ms; },
      window: () => 25000,
      identity: () => { throw error; },
    },
    restart: () => assert.fail('an observation failure must not submit a restart'),
  });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.data.result, 'saved');
  assert.deepEqual(result.data.groups.map(group => group.restart), [
    { status: 'not_restarted', reason: 'READ_FAILED' },
  ]);
});
