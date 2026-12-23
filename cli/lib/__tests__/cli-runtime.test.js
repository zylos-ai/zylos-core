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
import { executeRuntimeSwitch, runtimeCommand } from '../../commands/runtime.js';
import { observeRuntimeGroups, requestConfigRestart } from '../config-restart.js';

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
  return { PATH: '', TZ: process.env.TZ, HOME: home, ZYLOS_DIR: root };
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

test('runtime prechecks are ordered and stop before persistence', async () => {
  const success = fixture();
  assert.equal((await success.run()).data.result, 'saved');
  assert.deepEqual(success.calls, ['adapter', 'read', 'exists', 'hooks', 'auth', 'observe', 'write']);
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

test('default switch warns in both output formats when session restarts are not accepted', async t => {
  const requests = [];
  let acceptAll = false;
  const f = fixture({
    observe: async (baseline, mode) => observeRuntimeGroups(baseline, mode, {
      list: () => ['chat:a', 'chat:b', 'chat:c', 'chat:explicit', 'chat:starting'].map(sessionGroup => ({ sessionGroup })),
      overrides: () => [{ sessionGroup: 'chat:explicit' }],
      identity: sessionGroup => sessionGroup === 'origin' ? { present: false }
        : { present: true, ready: acceptAll || sessionGroup !== 'chat:starting', runId: `run-${sessionGroup}`, runtime: 'claude', launchConfig: { runtime: 'claude', mode: 'default' } },
    }),
    restart: target => requestConfigRestart(target, request => {
      requests.push([request.type, request.sessionGroup, request.expectedRunId, f.calls.at(-1)]);
      if (!acceptAll && request.sessionGroup === 'chat:a') {
        return { kind: 'rejected', sent: true, reply: { ok: false, result: 'rejected', reason: 'restart_all_pending' } };
      }
      if (!acceptAll && request.sessionGroup === 'chat:b') return { kind: 'no_reply', sent: true };
      return { kind: 'accepted', sent: true, reply: { ok: true, result: 'accepted' } };
    }),
  });
  const unconfirmed = await f.run();
  assert.equal(unconfirmed.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(unconfirmed.error.groups, ['chat:a', 'chat:b', 'chat:c']);
  assert.equal(f.calls.includes('write'), false);
  assert.deepEqual(requests, []);

  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  const run = flags => runtimeCommand(['codex', '--yes', ...flags], { execute: (_target, args) => f.run(args) });
  const result = await run(['--json']);
  assert.equal(result.ok, true);
  assert.equal(result.data.result, 'saved');
  assert.deepEqual(requests, ['chat:a', 'chat:b', 'chat:c'].map(group => ['manual_restart', group, `run-${group}`, 'write']));
  assert.deepEqual(result.data.groups.map(row => [row.sessionGroup, row.restart?.reason ?? row.restart?.status ?? row.status]), [
    ['chat:a', 'restart_all_pending'], ['chat:b', 'no_reply'], ['chat:c', 'accepted'],
    ['chat:explicit', 'override_kept'], ['chat:starting', 'not_ready'], ['origin', 'not_running'],
  ]);
  assert.equal(stdout.mock.callCount(), 1);
  assert.equal(stderr.mock.callCount(), 0);
  const [warning] = JSON.parse(stdout.mock.calls[0].arguments[0]).data.warnings;
  assert.equal(warning.code, 'SESSIONS_NOT_RESTARTED');
  assert.deepEqual(warning.groups, [
    { sessionGroup: 'chat:a', status: 'not_restarted', reason: 'restart_all_pending' },
    { sessionGroup: 'chat:b', status: 'unknown', reason: 'no_reply' },
    { sessionGroup: 'chat:starting', status: 'not_restarted', reason: 'not_ready' },
  ]);

  await run([]);
  const lines = stderr.mock.calls.map(call => call.arguments[0]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /SESSIONS_NOT_RESTARTED/);
  for (const { sessionGroup, reason } of warning.groups) {
    assert.ok(lines[0].includes(`${sessionGroup} (${reason})`));
  }
  assert.doesNotMatch(lines[0], /chat:c/);

  acceptAll = true;
  requests.length = 0;
  const accepted = await f.run(['--yes']);
  assert.equal(accepted.data.result, 'saved');
  assert.deepEqual(requests, ['chat:a', 'chat:b', 'chat:c', 'chat:starting'].map(group => ['manual_restart', group, `run-${group}`, 'write']));
  assert.deepEqual(accepted.data.groups.flatMap(({ restart }) => restart ? [restart.status] : []),
    ['accepted', 'accepted', 'accepted', 'accepted']);
  assert.deepEqual(accepted.data.warnings, []);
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
