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
    agy: ['--settings', JSON.stringify({ trustedWorkspaces: [root] }), '-i', buildKickPrompt()],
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

test('subscription account checks stop foreground and background launches', { timeout: 5000 }, async t => {
  const { fileURLToPath } = await import('node:url');
  const { removeOwnedTree } = await import('../../../../skills/comm-bridge/scripts/remove-owned-tree.js');
  const { createDreamModel } = await import('../../../../skills/zylos-memory/scripts/dream-model.js');
  const { createNamingModel } = await import('../../../../skills/dashboard/src/lib/naming-model.js');
  const { createRuntimeInfer } = await import('../../../../skills/dashboard/src/lib/infer-runtime.js');
  const account = await import('../../credentials/account.js');
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'subscription-account-'));
  t.after(() => removeOwnedTree(process.env.ZYLOS_DIR, root));
  const executable = path.join(root, 'agy-fixture');
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/agy-subscription-status.sh', import.meta.url)), executable);
  fs.chmodSync(executable, 0o700);
  const log = path.join(root, 'status.log');
  const values = { AGY_BIN: executable, AGY_FIXTURE_LOG: log, AGY_FIXTURE_STATUS: 'mismatch' };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  const meta = { v: 1, id, runtime: 'agy', kind: 'login', baseUrl: null,
    rev: '1111111111111111', account: 'saved@example.test' };
  const tokenDir = path.join(dir, 'antigravity-cli');
  fs.mkdirSync(tokenDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(tokenDir, 'antigravity-oauth-token'), 'fixture');
  const runtime = { ...await getRuntime('agy'), identity: { findExecutable: () => executable } };
  const credential = { id, kind: 'login', dir, meta };
  const env = { ...values, HOME: root, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' };
  const messages = [{ role: 'user', parts: [{ type: 'text', text: 'Fixture input' }] }];
  let invocations = 0;
  const modules = {
    'runtime/index.js': { getRuntime: async () => runtime, SUPPORTED_RUNTIMES: ['agy'] },
    'runtime/session-command.js': { launchEnvironment: () => env, backgroundCredential: () => credential },
    'credentials/account.js': account,
    'runtime/run-model.js': { runModel() { invocations++; } },
    'dream-settings.js': { dreamSettings: () => ({ model: 'fixture' }) },
    'model-call-usage.js': {},
    'model-catalog.js': { currentCatalog() {}, modelsFor: () => [{ id: 'fixture' }], modelSelectionError() {} },
  };
  const loadCore = async name => modules[name];
  const dream = await createDreamModel(root, { runtime: 'agy' }, { loadCore });
  const naming = createNamingModel({ root, loadCore });
  const logs = [];
  const warn = t.mock.method(console, 'warn', (...args) => logs.push(args));
  const infer = createRuntimeInfer({ root, loadCore, installedVersions: () => ({}), log: (...args) => logs.push(args) });
  const { plan } = await infer.resolve('agy', 'fixture');
  const deadline = Date.now() + 4000;
  const signal = new AbortController().signal;
  const launch = () => launchSession({
    runtime: 'agy', sessionGroup: 'origin', runId: 'fixture', sessionMode: 'multi',
    launchConfig: { runtime: 'agy', mode: 'default', credential: id },
  }, { root, paths: { tmuxNameForGroup() { invocations++; throw new Error('Unexpected tmux access'); } } });

  probes.length = 0;
  for (const [name, invoke, expected] of [
    ['launch', launch, { code: 'CREDENTIAL_UNAVAILABLE', reason: 'account_mismatch' }],
    ['dreaming', () => dream({ stage: 'stage1', instructions: '', input: 'fixture' }), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'account_mismatch' }],
    ['naming', () => naming.nameConversation('agy', ['fixture'], { deadline }), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'account_mismatch' }],
    ['inference', () => infer.run(plan, { model: 'fixture' }, messages, { signal, deadline }), { code: 'provider_error' }],
  ]) {
    await t.test(name, async () => {
      const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      await assert.rejects(invoke(), expected);
      assert.equal(fs.readFileSync(log, 'utf8'), before + 'status\n');
      assert.equal(invocations, 0);
    });
  }
  process.env.AGY_FIXTURE_STATUS = 'unverified';
  await assert.rejects(launch(), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'account_unverified' });
  assert.deepEqual(probes, []);
  assert.equal(invocations, 0);
  assert.doesNotMatch(JSON.stringify(logs), /@example\.test/);
  warn.mock.restore();
});
