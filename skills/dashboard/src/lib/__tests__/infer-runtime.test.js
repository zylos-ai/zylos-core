import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendCallUsage } from '../../../../../cli/lib/model-call-usage.js';
import { legacyRunDir, RUN_FILES } from '../../../../../cli/lib/session-group-paths.js';
import { createRuntimeInfer, runtimeMessages } from '../infer-runtime.js';

const makeRuntime = ({ loadCore, ...options }) => createRuntimeInfer({
  log() {},
  ...options,
  loadCore: file => file === 'model-call-usage.js' ? { appendCallUsage } : loadCore(file),
});

test('instance admission applies live limits and reports invalid configuration once', () => {
  let configured;
  const warnings = [];
  const runtime = makeRuntime({ readConfig: () => ({ infer_runtime_concurrency: configured }), log: warning => warnings.push(warning) });
  const acquire = () => runtime.tryAcquire();
  const first = acquire();
  const second = acquire();
  assert.throws(acquire, { code: 'rate_limited' });
  configured = 3;
  const third = acquire();
  assert.throws(acquire, { code: 'rate_limited' });
  configured = 1;
  second();
  third();
  assert.throws(acquire, { code: 'rate_limited' });
  first();
  for (const value of [0, -1, 1.5, 'abc']) {
    configured = value;
    const leases = [acquire(), acquire()];
    assert.throws(acquire, { code: 'rate_limited' });
    leases.forEach(release => release());
  }
  assert.equal(warnings.length, 1);
  configured = 20;
  const leases = Array.from({ length: configured }, acquire);
  assert.throws(acquire, { code: 'rate_limited' });
  leases.forEach(release => release());
});

test('preparation shares the deadline, and expired preparation cannot launch inference', async () => {
  const signal = new AbortController().signal;
  const fields = { model: 'test' };
  let now = 1000;
  let cwd;
  let launches = 0;
  const runtime = makeRuntime({ now: () => now, loadCore: async () => ({
    runModel() { launches++; },
  }) });
  const plan = { vision: true, runtime: { id: 'dummy', infer: { prepare(options) {
    cwd = options.cwd;
    assert.equal(options.signal.aborted, false);
    now = 2000;
    return {};
  } } } };
  await assert.rejects(runtime.run(plan, fields, [], { signal, deadline: 2000 }), { code: 'provider_timeout' });
  assert.equal(launches, 0);
  assert.equal(fs.existsSync(cwd), false);
});

test('failed temporary-directory creation maps to a provider error', async () => {
  const runtime = makeRuntime({
    loadCore: async () => ({}),
    mkdtemp: async () => { throw new Error('Temporary directory unavailable'); },
  });
  await assert.rejects(runtime.run({ vision: true, runtime: { id: 'dummy' } }, {}, [], {
    signal: new AbortController().signal, deadline: Date.now() + 10_000,
  }), { code: 'provider_error' });
});

test('message conversion numbers only actual image parts across messages', () => {
  const image = { type: 'image_base64', media_type: 'image/png', data: 'YQ==' };
  const text = { type: 'text', text: '[image 1]' };
  assert.deepEqual(runtimeMessages({ messages: [
    { role: 'user', content: [text, image] },
    { role: 'assistant', content: 'Answer' },
    { role: 'user', content: [image] },
  ] }), [
    { role: 'user', parts: [text, { ...image, type: 'image', index: 1 }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'Answer' }] },
    { role: 'user', parts: [{ ...image, type: 'image', index: 2 }] },
  ]);
});

test('cleanup failures preserve successful inference and log only the failure type', async t => {
  let cwd;
  const logs = [];
  const runtime = makeRuntime({
    log: (...args) => logs.push(args),
    cleanup: () => { throw new TypeError('synthetic private data'); },
    loadCore: async () => ({ runModel: async () => 'answer' }),
  });
  t.after(() => { if (cwd) fs.rmdirSync(cwd); });
  const usage = { input_tokens: 1, output_tokens: 2 };
  const plan = { vision: true, runtime: { id: 'dummy', infer: { prepare(options) {
    cwd = options.cwd;
    return { decode: text => ({ text, usage }) };
  } } } };
  assert.deepEqual(await runtime.run(plan, { model: 'test' }, [], {
    signal: new AbortController().signal, deadline: Date.now() + 10_000,
  }), { ok: true, text: 'answer', backend: 'test', usage });
  assert.deepEqual(logs.filter(([event]) => event === '[infer] cleanup_failed'),
    [['[infer] cleanup_failed', 'TypeError']]);
});

test('runtime refuses an expired deadline before preparing or allocating a directory', async () => {
  const runtime = makeRuntime({ now: () => 1000, loadCore() { assert.fail('Entered the execution path'); } });
  await assert.rejects(runtime.run({ runtime: { id: 'dummy' } }, {}, [], {
    signal: new AbortController().signal, deadline: 1000,
  }), { code: 'provider_timeout' });
});

test('runtime maps subprocess failures and oversized stdout to a provider error', { timeout: 5000 }, async () => {
  const realRunner = await import('../../../../../cli/lib/runtime/run-model.js');
  const runtime = makeRuntime({ loadCore: async () => realRunner });
  for (const script of ['process.exitCode = 3', 'process.stdout.write("x".repeat(4 * 1024 * 1024 + 1))']) {
    let cwd;
    const plan = { vision: false, executable: process.execPath, env: process.env,
      runtime: { id: 'synthetic', infer: { prepare(options) {
        cwd = options.cwd;
        return { args: ['-e', script], env: options.env, decode() { assert.fail('Unexpected decode'); } };
      } } } };
    await assert.rejects(runtime.run(plan, {}, [], {
      signal: new AbortController().signal, deadline: Date.now() + 3000,
    }), { code: 'provider_error' });
    assert.equal(fs.existsSync(cwd), false);
  }
});

test('runtime waits for subprocess exit on deadline and caller cancellation', { timeout: 8000 }, async () => {
  const realRunner = await import('../../../../../cli/lib/runtime/run-model.js');
  const runtime = makeRuntime({ loadCore: async () => realRunner });
  for (const disconnect of [false, true]) {
    const caller = new AbortController();
    let cwd;
    const plan = {
      vision: false, executable: process.execPath, env: process.env,
      runtime: { id: 'synthetic', infer: { prepare(options) {
        cwd = options.cwd;
        return {
          args: ['-e', 'require("node:fs").writeFileSync("started", String(process.pid)); setInterval(() => {}, 1000)'],
          env: options.env,
          decode() { assert.fail('Unexpected decode'); },
        };
      } } },
    };
    const running = runtime.run(plan, {}, [], {
      signal: caller.signal, deadline: Date.now() + (disconnect ? 3000 : 1000),
    });
    const failure = assert.rejects(running, { [disconnect ? 'name' : 'code']: disconnect ? 'AbortError' : 'provider_timeout' });
    let pid;
    try {
      const until = Date.now() + 900;
      while (!pid && Date.now() < until) {
        if (cwd && fs.existsSync(cwd + '/started')) pid = Number(fs.readFileSync(cwd + '/started', 'utf8'));
        if (!pid) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(pid > 0);
    } finally {
      if (disconnect) caller.abort();
      await failure;
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(fs.existsSync(cwd), false);
  }
});

function usageFixture(t, decode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'infer-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root };
  const directory = legacyRunDir(env);
  const file = path.join(directory, RUN_FILES.MODEL_CALLS);
  const records = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse) : [];
  const controller = new AbortController();
  const deadline = 2000;
  const caller = 'infer:fixture';
  let now = 1000;
  const usage = { input_tokens: 12, output_tokens: 5 };
  const entries = [
    { model: 'fixture-main', usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 3 } },
    { model: 'fixture-sub', usage: { input_tokens: 7, output_tokens: 3, cached_input_tokens: 1 } },
  ];
  const result = { ok: true, text: 'answer', backend: 'fixture-main', usage };
  const runtime = makeRuntime({
    now: () => now,
    loadCore: async () => ({ runModel: async () => result.text }),
  });
  const plan = { env, runtime: { id: 'synthetic', infer: {
    prepare: () => ({
      decode(text) {
        decode?.({ expire: () => { now = deadline; }, controller });
        return { text, usage, entries };
      },
    }),
  } } };
  const run = () => runtime.run(plan, { model: result.backend }, [], { signal: controller.signal, deadline, caller });
  return { directory, records, run, entries, result, caller };
}

test('successful decode appends one model call and preserves the inference result', async t => {
  const f = usageFixture(t);
  const before = f.records().length;
  assert.deepEqual(await f.run(), f.result);
  const records = f.records();
  assert.equal(records.length - before, 1);
  const { runtime, caller, entries } = records[before];
  assert.deepEqual({ runtime, caller, entries }, { runtime: 'synthetic', caller: f.caller, entries: f.entries });
});

test('failed decode appends no model call', async t => {
  const f = usageFixture(t, () => { throw new Error('Malformed runtime output'); });
  const before = f.records().length;
  await assert.rejects(f.run(), { code: 'provider_error' });
  assert.equal(f.records().length - before, 0);
});

test('a deadline reached during decode still records the completed model call', async t => {
  const f = usageFixture(t, ({ expire }) => expire());
  const before = f.records().length;
  await assert.rejects(f.run(), { code: 'provider_timeout' });
  assert.equal(f.records().length - before, 1);
});

test('a disconnect during decode still records the completed model call', async t => {
  const f = usageFixture(t, ({ controller }) => controller.abort());
  const before = f.records().length;
  await assert.rejects(f.run(), { name: 'AbortError' });
  assert.equal(f.records().length - before, 1);
});

test('a failed usage append emits a diagnostic without private details and preserves the inference result', async t => {
  const f = usageFixture(t);
  const before = f.records().length;
  fs.writeFileSync(f.directory, 'fixture blocks the usage directory');
  let underlyingError;
  assert.throws(() => fs.mkdirSync(f.directory, { recursive: true }), error => {
    underlyingError = error;
    return true;
  });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(await f.run(), f.result);
  assert.equal(f.records().length - before, 0);
  assert.equal(stderr.mock.callCount(), 1);
  const diagnostic = String(stderr.mock.calls[0].arguments[0]);
  assert.ok(diagnostic.trim());
  for (const detail of [underlyingError.code, underlyingError.message, f.directory, f.result.text, f.result.backend]) {
    assert.equal(diagnostic.includes(detail), false);
  }
});

function discoveryFixture() {
  const ids = ['claude', 'codex', 'agy'];
  const runtime = {
    defaultId: 'agy',
    installed: new Set(ids),
    models: Object.fromEntries(ids.map(id => [id, [{ id: 'shared/model', efforts: ['high'] }]])),
    signIn: { claude: 'signed_in', codex: 'signed_out', agy: 'unknown' },
    checks: [],
    env: {},
  };
  const modules = {
    'runtime/index.js': { SUPPORTED_RUNTIMES: ids, getRuntime: async id => ({
      id, launch: {}, identity: { findExecutable: () => runtime.installed.has(id) ? id : null },
      infer: {
        prepare() {},
        vision: id !== 'agy',
        async localSignIn({ executable, env }) {
          runtime.checks.push([executable, env]);
          const result = runtime.signIn[id];
          if (result instanceof Error) throw result;
          return result;
        },
      },
    }) },
    'runtime/session-command.js': { launchEnvironment: () => runtime.env, backgroundCredential: () => ({ builtin: true }) },
    'model-catalog.js': {
      currentCatalog: () => ({}),
      modelsFor: id => runtime.models[id],
      modelSelectionError: (model, version) => model.deprecated || (model.minRuntimeVersion && version === '1.0.0'),
    },
  };
  const service = makeRuntime({
    defaultRuntimeId: () => runtime.defaultId,
    installedVersions: () => ({ claude: '1.0.0', codex: '1.0.0' }), loadCore: file => modules[file],
  });
  return { runtime, service };
}

test('discovery advertises each available runtime independently of the default', async () => {
  const { runtime, service } = discoveryFixture();
  const discovery = await service.discover();
  assert.deepEqual(discovery.runtimes, [
    { id: 'claude', available: true },
    { id: 'codex', available: false, reason: 'not_signed_in' },
    { id: 'agy', default: true, available: true },
  ]);
  assert.deepEqual(discovery.models, [
    { id: 'claude/shared/model', runtime: 'claude', vision: true, efforts: ['high'] },
    { id: 'agy/shared/model', runtime: 'agy', vision: false, efforts: ['high'] },
  ]);
  runtime.defaultId = 'codex';
  assert.equal((await service.discover()).runtimes.find(item => item.default).id, 'codex');
  const target = await service.resolve('agy', 'shared/model');
  assert.equal(target.plan.runtime.id, 'agy');
  assert.equal(target.rawModel, 'shared/model');
});

test('readiness checks isolate runtimes and use the updated environment', async () => {
  const { runtime, service } = discoveryFixture();
  runtime.signIn.codex = new Error('synthetic failure');
  const target = await service.resolve('claude', 'shared/model');
  assert.equal(target.plan.runtime.id, 'claude');
  assert.deepEqual(runtime.checks, [['claude', {}]]);
  const discovery = await service.discover();
  assert.equal(discovery.models.some(model => model.runtime === 'claude'), true);
  assert.equal(discovery.models.some(model => model.runtime === 'codex'), true);
  runtime.env = { TEST_SETTING: 'changed' };
  await service.resolve('claude', 'shared/model');
  assert.deepEqual(runtime.checks.at(-1), ['claude', { TEST_SETTING: 'changed' }]);
});

test('discovery distinguishes unavailable runtimes from a filtered catalog', async () => {
  const { runtime, service } = discoveryFixture();
  runtime.installed = new Set(['codex']);
  const signedOut = await service.discover();
  assert.equal(signedOut.reason, 'no_runtime_available');
  assert.deepEqual(signedOut.models, []);
  runtime.installed.add('claude');
  assert.deepEqual((await service.discover()).models.map(item => item.runtime), ['claude']);
  runtime.models.claude = [{ id: 'old', deprecated: true }, { id: 'future', minRuntimeVersion: '2.0.0' }];
  const filtered = await service.discover();
  assert.equal(filtered.reason, 'no_models');
  assert.deepEqual(filtered.models, []);
});

test('inference prepares with the loaded credential and rechecks sign-in after replacement', async () => {
  let credential = { id: 'fixture', meta: { rev: 'before' } };
  const env = { FIXTURE: 'selected' };
  let checks = 0;
  let launches = 0;
  const adapter = {
    id: 'fixture', credentials: {}, launch: {}, identity: { findExecutable: () => 'stand-in' },
    infer: {
      vision: true,
      async localSignIn() { checks++; return 'signed_in'; },
      async prepare(options) {
        assert.equal(options.credential, credential);
        assert.equal(options.env, env);
        return { env, decode: text => ({ text, usage: null }) };
      },
    },
  };
  const modules = {
    'runtime/index.js': { SUPPORTED_RUNTIMES: ['fixture'], getRuntime: async () => adapter },
    'runtime/session-command.js': {
      backgroundCredential() {
        if (!credential) throw new Error('Credential unavailable');
        return credential;
      },
      launchEnvironment(_root, _processEnv, options) {
        assert.equal(options.credential, credential);
        assert.equal(options.adapter, adapter);
        return env;
      },
    },
    'model-catalog.js': { currentCatalog: () => ({}), modelsFor: () => [{ id: 'model' }], modelSelectionError: () => null },
    'runtime/run-model.js': { async runModel(_command, invocation) {
      launches++;
      assert.equal(invocation.env, env);
      return 'answer';
    } },
  };
  const service = makeRuntime({ installedVersions: () => ({}), loadCore: async file => modules[file] });
  const resolve = () => service.resolve('fixture', 'model');
  const { plan } = await resolve();
  const result = await service.run(plan, { model: 'model' }, [], {
    signal: new AbortController().signal, deadline: Date.now() + 5000,
  });
  assert.equal(result.text, 'answer');
  await resolve();
  assert.equal(checks, 1);
  credential = { ...credential, meta: { rev: 'after' } };
  await resolve();
  assert.equal(checks, 2);
  credential = null;
  await assert.rejects(resolve(), /Credential unavailable/);
  assert.equal(launches, 1);
});
