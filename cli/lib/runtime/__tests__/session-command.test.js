import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getRuntime } from '../index.js';
import { credentialDirectory } from '../../credentials/store.js';
import { backgroundCredential, launchEnvironment, runtimeHelp, runtimeHelpAsync, validateLaunchConfig } from '../session-command.js';

function fakeCli(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-command-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, 'fake-runtime');
  fs.writeFileSync(command, `#!/bin/sh\n[ "$1" = "--help" ] || exit 2\n${script}\n`, { mode: 0o700 });
  return command;
}

test('help probes accept model flags printed only to stderr', async t => {
  const command = fakeCli(t, 'printf "  --model MODEL\\n" >&2');
  const runtime = { id: 'fake', launch: { efforts: ['low'], overrideHelpFlags: ['--model'] } };
  const config = { runtime: runtime.id, mode: 'override', model: 'sample-model', effort: 'low' };

  assert.equal(validateLaunchConfig(runtime, config, runtimeHelp(command)), true);
  assert.equal(validateLaunchConfig(runtime, config, await runtimeHelpAsync(command)), true);
});

test('help probes retain help printed to both streams', async t => {
  const command = fakeCli(t, 'printf "Usage: runtime"\nprintf "  --model MODEL\\n" >&2');
  const help = 'Usage: runtime\n  --model MODEL\n';

  assert.equal(runtimeHelp(command), help);
  assert.equal(await runtimeHelpAsync(command), help);
});

test('help probes reject a nonzero exit even when help was printed', async t => {
  const command = fakeCli(t, 'printf "  --model MODEL\\n" >&2\nexit 7');
  const failure = { code: 'LAUNCH_FAILED', cause: 'error' };

  assert.throws(() => runtimeHelp(command), failure);
  await assert.rejects(runtimeHelpAsync(command), failure);
});

test('help probes classify timeouts as launch failures', async t => {
  const command = fakeCli(t, 'exec sleep 60');
  const failure = { code: 'LAUNCH_FAILED', cause: 'timeout' };
  const spawnSync = childProcess.spawnSync;
  const probe = t.mock.method(childProcess, 'spawnSync', (file, args, options) => {
    assert.equal(options.timeout, 10000);
    assert.equal(options.killSignal, 'SIGKILL');
    return spawnSync(file, args, { ...options, timeout: 30 });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => runtimeHelp(command), failure);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(runtimeHelpAsync(command, process.env, { timeoutMs: 30 }), failure);
});

test('selected credentials replace inherited credentials and endpoint in compatibility mode', async t => {
  const root = path.dirname(fakeCli(t, 'exit 0'));
  const runtime = await getRuntime('claude');
  fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_CLEAN_ENV=false\nANTHROPIC_BASE_URL=https://old.invalid\n');
  const credential = { kind: 'api-key', baseUrl: 'https://new.invalid', secret: 'new fixture value' };
  const env = launchEnvironment(root, {
    HOME: root, PATH: '/bin', ANTHROPIC_AUTH_TOKEN: 'old fixture token',
    CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'old fixture oauth', ANTHROPIC_API_KEY: 'old fixture key',
  }, { runtimeEnv: runtime.launch.env, credential, adapter: runtime });
  assert.equal(env.ANTHROPIC_API_KEY, credential.secret);
  assert.equal(env.ANTHROPIC_BASE_URL, credential.baseUrl);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(env.CLAUDE_CODE_USE_VERTEX, undefined);
  const codex = await getRuntime('codex');
  const selected = launchEnvironment(root, {
    HOME: root, PATH: '/bin', CODEX_API_KEY: 'old fixture key', OPENAI_API_KEY: 'old fixture key',
  }, { credential: { dir: root, baseUrl: 'https://selected.invalid/v1' }, adapter: codex });
  assert.equal(selected.CODEX_HOME, root);
  assert.equal(selected.CODEX_API_KEY, undefined);
  assert.equal(selected.OPENAI_API_KEY, undefined);
});

test('background credential loads the saved default and rejects a missing default without fallback', async t => {
  const root = path.dirname(fakeCli(t, 'exit 0'));
  const runtime = await getRuntime('claude');
  const id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime: runtime.id, kind: 'api-key', baseUrl: null, rev: '1111111111111111',
  }));
  fs.writeFileSync(path.join(dir, 'secret'), 'fixture material');
  const config = path.join(root, '.zylos', 'config.json');
  fs.writeFileSync(config, JSON.stringify({ default_credentials: { claude: id } }));
  const loaded = backgroundCredential(root, runtime);
  assert.equal(loaded.id, id);
  assert.equal(loaded.secret, 'fixture material');
  fs.renameSync(dir, dir + '.removed');
  assert.throws(() => backgroundCredential(root, runtime), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'missing' });
  fs.writeFileSync(config, '{}');
  assert.deepEqual(backgroundCredential(root, runtime), { id: 'builtin', runtime: 'claude', builtin: true });
});
