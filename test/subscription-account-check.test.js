import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import * as runtimes from '../cli/lib/runtime/index.js';
import { assertIsolatedTestHome } from '../cli/lib/test-home-guard.js';
import { credentialDirectory } from '../cli/lib/credentials/store.js';

assertIsolatedTestHome();

const { getRuntime } = runtimes;
const probes = [];
const stopAfterAccountCheck = new Error('Fixture stops before tmux');
let stopAtPrepare = false;
mock.module('../cli/lib/runtime/index.js', { namedExports: {
  ...runtimes,
  getRuntime: async id => {
    const adapter = await getRuntime(id);
    return { ...adapter, launch: { ...adapter.launch, prepare() {
      probes.push('prepare');
      if (stopAtPrepare) throw stopAfterAccountCheck;
    } } };
  },
} });

const { launchSession } = await import('../cli/lib/runtime/launch-flow.js');

test('subscription account checks stop foreground and background launches', { timeout: 5000 }, async t => {
  const { fileURLToPath } = await import('node:url');
  const { removeOwnedTree } = await import('../skills/comm-bridge/scripts/remove-owned-tree.js');
  const { createDreamModel } = await import('../skills/zylos-memory/scripts/dream-model.js');
  const { createNamingModel } = await import('../skills/dashboard/src/lib/naming-model.js');
  const { createRuntimeInfer } = await import('../skills/dashboard/src/lib/infer-runtime.js');
  const account = await import('../cli/lib/credentials/account.js');
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'subscription-account-'));
  t.after(() => removeOwnedTree(process.env.ZYLOS_DIR, root));
  const executable = path.join(root, 'agy-fixture');
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/agy-subscription-status.sh', import.meta.url)), executable);
  fs.chmodSync(executable, 0o700);
  const log = path.join(root, 'status.log');
  const previousProxy = process.env.HTTPS_PROXY;
  delete process.env.HTTPS_PROXY;
  t.after(() => {
    if (previousProxy !== undefined) process.env.HTTPS_PROXY = previousProxy;
  });
  const values = { AGY_BIN: executable, AGY_FIXTURE_LOG: log, AGY_FIXTURE_STATUS: 'mismatch' };
  fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_TMUX_INHERIT=AGY_BIN,AGY_FIXTURE_LOG,AGY_FIXTURE_STATUS\n');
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

test('Antigravity account checks and login use the proxy from the instance environment file', { timeout: 5000 }, async t => {
  const { fileURLToPath } = await import('node:url');
  const { removeOwnedTree } = await import('../skills/comm-bridge/scripts/remove-owned-tree.js');
  const { createLoginOperations } = await import('../cli/lib/credentials/login.js');
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'subscription-proxy-'));
  t.after(() => removeOwnedTree(process.env.ZYLOS_DIR, root));

  const previousProxy = process.env.HTTPS_PROXY;
  delete process.env.HTTPS_PROXY;
  t.after(() => {
    if (previousProxy !== undefined) process.env.HTTPS_PROXY = previousProxy;
  });

  const proxy = 'http://proxy.example.test:1';
  const log = path.join(root, 'proxy.log');
  fs.mkdirSync(path.join(root, 'bin'));
  const executable = path.join(root, 'bin', 'agy');
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/agy-subscription-status.sh', import.meta.url)), executable);
  fs.chmodSync(executable, 0o700);
  fs.writeFileSync(path.join(root, '.env'), [
    'ZYLOS_TMUX_ENV=AGY_BIN,AGY_FIXTURE_LOG,AGY_FIXTURE_STATUS',
    'AGY_BIN=' + executable, 'AGY_FIXTURE_LOG=' + log, 'AGY_FIXTURE_STATUS=match',
    'HTTPS_PROXY=' + proxy, 'GEMINI_API_KEY=fixture-env-key',
  ].join('\n') + '\n');

  const id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime: 'agy', kind: 'login', baseUrl: null,
    rev: '1111111111111111', account: 'saved@example.test',
  }));

  stopAtPrepare = true;
  try {
    await assert.rejects(launchSession({
      runtime: 'agy', sessionGroup: 'origin', runId: 'fixture', sessionMode: 'multi',
      launchConfig: { runtime: 'agy', mode: 'default', credential: id },
    }, { root }), error => error === stopAfterAccountCheck);
  } finally {
    stopAtPrepare = false;
  }

  const login = createLoginOperations({ root });
  const started = await login.startLogin({ runtime: 'agy', name: 'Proxy fixture' });
  assert.equal(started.ok, true, JSON.stringify(started.error));
  try {
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['status:' + proxy, 'login:' + proxy]);
  } finally {
    await login.cancelLogin(started.data);
  }

  const runtime = await getRuntime('agy');
  const { PassThrough } = await import('node:stream');
  const proxyValues = [];
  const verified = await runtime.credentials.verify({ kind: 'api-key', secret: 'fixture-key' }, {
    root,
    execFile(_command, _args, { env }, callback) {
      proxyValues.push(env.https_proxy);
      queueMicrotask(() => callback(null, '200'));
      return { stdin: new PassThrough() };
    },
  });
  assert.deepEqual(verified, { ok: true });
  assert.deepEqual(proxyValues, [proxy]);

  const envFile = path.join(root, '.env');
  fs.renameSync(envFile, envFile + '.fixture');
  fs.mkdirSync(envFile);
  assert.deepEqual(await runtime.credentials.accountIdentity({ dir }, { root }),
    { ok: false, reason: 'unreadable' });
  assert.deepEqual(await runtime.credentials.verify({ kind: 'api-key', secret: 'fixture-key' }, {
    root, execFile: () => assert.fail('Request started before the environment loaded'),
  }), { ok: false, reason: 'unavailable', uncertain: true });
});
