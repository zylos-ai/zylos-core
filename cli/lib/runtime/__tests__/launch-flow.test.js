import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { buildKickPrompt } from '../kick-prompt.js';
import * as runtimes from '../index.js';
import * as commands from '../session-command.js';
import * as tmux from '../tmux-connection.js';
import { credentialDirectory } from '../../credentials/store.js';

import { effectiveLaunchConfig, launchEnvironment } from '../session-command.js';

const { getRuntime } = runtimes;
const probes = [];
let launchScript;
mock.module('../session-command.js', { namedExports: {
  ...commands,
  writeSessionLaunchScript(options) {
    launchScript = options;
    return { file: '/unused', cleanup() {} };
  },
} });
mock.module('../tmux-connection.js', { namedExports: {
  ...tmux,
  runTmuxCommand: async () => { throw new Error('isolated tmux boundary'); },
} });
mock.module('../index.js', { namedExports: {
  ...runtimes,
  getRuntime: async id => {
    const adapter = await getRuntime(id);
    return { ...adapter, launch: { ...adapter.launch, prepare: () => probes.push('prepare') } };
  },
} });
const { launchSession, LAUNCH_TIMEOUT_MS } = await import('../launch-flow.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'launch-credential-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_CLEAN_ENV=false\n');
  return root;
}

test('missing credential stops launch before runtime prepare or tmux access', async t => {
  probes.length = 0;
  const root = fixture(t);
  await assert.rejects(launchSession({
    runtime: 'claude', sessionGroup: 'origin', runId: 'fixture', sessionMode: 'multi',
    launchConfig: { runtime: 'claude', mode: 'default', credential: 'fixture00001' },
  }, { root, paths: { tmuxNameForGroup: () => assert.fail('tmux preflight') } }), {
    code: 'CREDENTIAL_UNAVAILABLE',
    launchTiming: { preflight_ms: 0, new_session_ms: 0, executor_init_ms: 0, exec_confirm_ms: 0,
      cleanup_ms: 0, total_ms: 0, timeout_ms: LAUNCH_TIMEOUT_MS, last_phase: 'preflight' },
  });
  assert.deepEqual(probes, []);
  assert.equal(fs.existsSync(path.join(root, '.agents')), false);
});

test('Codex launch binds the selected credential home and provider to the session command', async t => {
  const root = fixture(t);
  const id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  const baseUrl = 'https://selected.invalid/v1';
  const env = { HOME: root, PATH: '/bin', CODEX_HOME: path.join(root, 'inherited'), OPENAI_API_KEY: 'old fixture key' };
  const { credentials } = await getRuntime('codex');
  fs.mkdirSync(dir, { recursive: true });
  credentials.store(dir, { secret: 'selected fixture key' }, { env });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime: 'codex', kind: 'api-key', rev: '1111111111111111', baseUrl,
  }));

  await assert.rejects(launchSession({
    runtime: 'codex', sessionGroup: 'origin', runId: 'fixture', sessionMode: 'multi',
    launchConfig: { runtime: 'codex', mode: 'default', credential: id },
  }, {
    root, env, runtimeExecutable: () => '/unused/codex', runtimeHelp: async () => '',
    dependencies: {
      openTmuxConnection: async () => ({ close() {} }),
      observeSessionTarget: async () => ({ present: false }),
    },
  }), { code: 'LAUNCH_FAILED', message: 'isolated tmux boundary' });

  assert.equal(launchScript.env.CODEX_HOME, dir);
  assert.equal(Object.hasOwn(launchScript.env, 'OPENAI_API_KEY'), false);
  for (const override of ['model_provider="zcred"', 'model_providers.zcred.base_url="https://selected.invalid/v1"']) {
    const index = launchScript.args.indexOf(override);
    assert.ok(index > 0, 'missing Codex override: ' + override);
    assert.equal(launchScript.args[index - 1], '-c');
  }
});

test('builtin launch retains the recorded default snapshots and argv', async t => {
  const root = fixture(t);
  const cases = {
    claude: ['--disallowedTools=AskUserQuestion,EnterPlanMode,ExitPlanMode,Artifact,ReportFindings,Workflow'],
    codex: ['-c', 'tools.experimental_request_user_input.enabled=false', '-c', 'features.goals=false',
      '-c', 'features.apps=false', '-c', 'project_doc_max_bytes=65536', buildKickPrompt()],
    agy: ['--settings', JSON.stringify({ trustedWorkspaces: [root], agentMode: '' }), '-i', buildKickPrompt()],
  };
  for (const [id, args] of Object.entries(cases)) {
    const adapter = await getRuntime(id);
    const credential = { builtin: true, id: 'builtin', runtime: id };
    const snapshot = { runtime: id, mode: 'default' };
    const env = launchEnvironment(root, { HOME: root, PATH: '/bin' }, { credential, adapter });
    assert.deepEqual(env, { HOME: root, PATH: path.join(root, 'bin') + ':/bin', ZYLOS_DIR: root });
    assert.equal(JSON.stringify(effectiveLaunchConfig(adapter, snapshot, '')), `{"runtime":"${id}","mode":"default"}`);
    assert.deepEqual(adapter.launch.buildArgs(snapshot, { root, env, credential, bypassPermissions: false, defaultModel: {} }), args);
  }
});

test('Antigravity applies the selected key to one invocation and keeps shared settings on builtin', async t => {
  const root = fixture(t);
  const adapter = await getRuntime('agy');
  const processEnv = { HOME: root, PATH: '/bin' };
  const shared = path.join(root, '.gemini', 'antigravity-cli', 'settings.json');
  const config = { runtime: 'agy', mode: 'default' };
  await adapter.launch.prepare({ root, env: processEnv });
  const builtin = fs.readFileSync(shared, 'utf8');
  const credential = { kind: 'api-key', secret: 'fixture key', baseUrl: null };
  await adapter.launch.prepare({ root, env: processEnv, credential });
  assert.equal(fs.readFileSync(shared, 'utf8'), builtin);
  assert.equal(JSON.parse(builtin).modelProvider, undefined);
  for (const [selected, expected] of [[credential, 'gemini'], [{ builtin: true }, undefined]]) {
    const env = launchEnvironment(root, processEnv, { runtimeEnv: adapter.launch.env, credential: selected, adapter });
    const args = adapter.launch.buildArgs(config, { root, env, credential: selected, defaultModel: {} });
    assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).modelProvider, expected);
  }
});
