import { runtimeAuthFixture } from './helpers/runtime-auth.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateConfigWithLock } from '../config-lock.js';
import { readConfigStrict } from '../config-store.js';
import { executeRuntimeSwitch } from '../../commands/runtime.js';
import { observeRuntimeGroups } from '../config-restart.js';

for (const name of ['CLAUDE.md', 'AGENTS.md']) {
  fs.writeFileSync(path.join(process.env.ZYLOS_DIR, name), 'Legacy fixture instructions\n');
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
  const command = fileURLToPath(new URL('./fixtures/runtime-credential-command.js', import.meta.url));
  const value = 'runtime-stdin-fixture-value';
  for (const [target, flag, credential, file] of [
    ['claude', '--save-apikey', 'ANTHROPIC_API_KEY', 'zylos/.env'],
    ['claude', '--save-setup-token', 'CLAUDE_CODE_OAUTH_TOKEN', 'zylos/.env'],
    ['codex', '--save-apikey', 'OPENAI_API_KEY', '.codex/auth.json'],
    ['agy', '--save-apikey', 'GEMINI_API_KEY', 'zylos/.env'],
  ]) {
    const results = [];
    for (const fromStdin of [false, true]) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-stdin-'));
      const root = path.join(home, 'zylos');
      fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
      fs.writeFileSync(path.join(root, '.zylos', 'config.json'), JSON.stringify({ runtime: target }));
      for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) {
        fs.writeFileSync(path.join(root, name), 'Legacy fixture instructions\n');
      }
      const flags = fromStdin ? [`${flag}-stdin`] : [flag, value];
      const result = spawnSync(process.execPath, [command, target, ...flags, '--json'], {
        env: { PATH: '', TZ: process.env.TZ, HOME: home, ZYLOS_DIR: root },
        input: fromStdin ? ` \t${value}\r\n\n` : '',
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal((result.stdout + result.stderr).includes(value), false);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const saved = fs.readFileSync(path.join(home, file), 'utf8');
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
  const unreadable = () => {
    assert.fail('stdin must not be read for invalid options or a terminal');
  };
  const key = '--save-apikey-stdin';
  const token = '--save-setup-token-stdin';
  for (const [target, flags, stdin, expected] of [
    ['claude', [key], Readable.from([]), /Missing value on stdin/],
    ['claude', [token], Readable.from([' \n\t']), /Missing value on stdin/],
    ['claude', [key], { isTTY: true, setEncoding: unreadable }, /requires input from a pipe or file/],
    ['claude', [key], { setEncoding() { throw new Error('private input'); } }, /Could not read stdin/],
    ['claude', [key, '--save-apikey', 'fixture'], { setEncoding: unreadable }, /Choose either --save-apikey or/],
    ['claude', ['--save-setup-token', 'fixture', token], { setEncoding: unreadable }, /Choose either --save-setup-token or/],
    ['claude', [key, token], { setEncoding: unreadable }, /Choose either API key or setup token/],
    ['claude', [key, '--save-setup-token', 'fixture'], { setEncoding: unreadable }, /Choose either API key or setup token/],
    ['claude', ['--save-apikey', 'fixture', token], { setEncoding: unreadable }, /Choose either API key or setup token/],
    ['codex', [token], { setEncoding: unreadable }, /--save-setup-token-stdin requires claude/],
    ['claude', [key, key], { setEncoding: unreadable }, /Invalid or duplicate option/],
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
    stdin: Readable.from([value]),
    credentials: (_runtime, { apiKey }) => { throw new Error(`Could not save ${apiKey}`); },
  });
  const result = await f.run(['--save-apikey-stdin']);
  assert.equal(result.error.code, 'CREDENTIAL_SAVE_FAILED');
  assert.equal(JSON.stringify(result).includes(value), false);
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
    observe: async (baseline, mode) => observeRuntimeGroups(baseline, mode, {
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
  const result = await f.run(['--yes']);
  assert.equal(result.data.result, 'saved');
  assert.deepEqual(requests, [{ sessionGroup: 'chat:a', runId: 'run-chat:a' }, { sessionGroup: 'chat:b', runId: 'run-chat:b' }]);
  assert.deepEqual(result.data.groups.map(row => [row.sessionGroup, row.restart?.reason ?? row.restart?.status ?? row.status]), [
    ['chat:a', 'fence_conflict'], ['chat:b', 'accepted'], ['chat:explicit', 'override_kept'], ['chat:starting', 'not_ready'], ['origin', 'not_running'],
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
