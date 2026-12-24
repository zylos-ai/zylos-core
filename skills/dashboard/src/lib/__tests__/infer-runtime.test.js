import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createRuntimeInfer, runtimeMessages } from '../infer-runtime.js';

const makeRuntime = options => createRuntimeInfer({
  log() {},
  ...options,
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
