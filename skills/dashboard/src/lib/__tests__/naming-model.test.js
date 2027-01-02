import test from 'node:test';
import assert from 'node:assert/strict';
import { createNamingModel } from '../naming-model.js';
import { Sanitizer } from '../sanitizer.js';
import { recordCallUsage } from '../../../../../cli/lib/model-call-usage.js';

function modelFixture(output) {
  const preparations = [];
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      identity: { findExecutable: () => 'test-runtime' },
      launch: {},
      naming: { defaultModel: 'fixture' },
      dream: { prepare: request => { preparations.push(request); return {}; } },
    }) },
    'runtime/session-command.js': { launchEnvironment: () => ({}), backgroundCredential: () => ({ builtin: true }) },
    'model-call-usage.js': { recordCallUsage },
    'runtime/run-model.js': { runModel: async () => output() },
  };
  const root = process.env.ZYLOS_DIR;
  const model = createNamingModel({ root, sanitizer: new Sanitizer(root), loadCore: async name => modules[name] });
  const options = { deadline: Date.now() + 30000 };
  return { model, options, preparations };
}

test('naming prepares both calls with tools disabled and rejects credential titles', async () => {
  const { model, options, preparations } = modelFixture(() => 'Bearer example');
  assert.equal(await model.nameConversation('test', ['message'], options), null);
  await model.nameBatch('test', [{ id: '1', messages: ['message'] }], options);
  assert.deepEqual(preparations.map(request => request.tools), [false, false]);
});

test('first-reply naming accepts longer English titles and rejects titles over the shared limit', async () => {
  let title = 'Landlord sink leak email';
  const { model, options } = modelFixture(() => title);
  const name = () => model.nameConversation('test', ['message'], options);
  assert.equal(await name(), title);
  title = 'a'.repeat(40);
  assert.equal(await name(), title);
  title += 'a';
  assert.equal(await name(), null);
});

test('Antigravity naming passes the same complete model ID as default dreaming', async () => {
  const { getRuntime } = await import('../../../../../cli/lib/runtime/index.js');
  const runtime = await getRuntime('agy');
  const account = await import('../../../../../cli/lib/credentials/account.js');
  let args;
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({ ...runtime, identity: { findExecutable: () => 'test-runtime' } }) },
    'runtime/session-command.js': { launchEnvironment: () => ({ GEMINI_API_KEY: 'fixture-key' }), backgroundCredential: () => ({ builtin: true }) },
    'credentials/account.js': account,
    'model-call-usage.js': { recordCallUsage },
    'runtime/run-model.js': { runModel: async (_command, prepared) => {
      args = prepared.args;
      return JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Fixture title' } });
    } },
  };
  const root = process.env.ZYLOS_DIR;
  const model = createNamingModel({ root, sanitizer: new Sanitizer(root), loadCore: async name => modules[name] });
  assert.equal(await model.nameConversation('agy', ['message'], { deadline: Date.now() + 30000 }), 'Fixture title');
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-helium-medium');
});

test('Codex naming records usage before reading the answer, with best-effort recording', async t => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { legacyRunDir, RUN_FILES } = await import('../../../../../cli/lib/session-group-paths.js');
  const { getRuntime } = await import('../../../../../cli/lib/runtime/index.js');
  const runtime = await getRuntime('codex');
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'naming-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root };
  const log = path.join(legacyRunDir(env), RUN_FILES.MODEL_CALLS);
  const stdout = '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":5}}';
  let missingAnswer = false, decodeFails = false;
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      ...runtime, identity: { findExecutable: () => 'fixture' },
      dream: { ...runtime.dream,
        prepare: ({ cwd }) => ({ answer: path.join(cwd, 'answer.txt') }),
        decodeUsage: (...args) => {
          if (decodeFails) throw Error('fixture');
          return runtime.dream.decodeUsage(...args);
        },
      },
    }) },
    'runtime/session-command.js': { launchEnvironment: () => env, backgroundCredential: () => ({ builtin: true }) },
    'model-call-usage.js': { recordCallUsage },
    'runtime/run-model.js': { runModel: async (_command, prepared) => {
      if (!missingAnswer) fs.writeFileSync(prepared.answer, 'Title from file');
      return stdout;
    } },
  };
  const model = createNamingModel({ root, sanitizer: new Sanitizer(root), loadCore: async name => modules[name] });
  const name = () => model.nameConversation('codex', ['message'], { deadline: Date.now() + 30000 });
  const rows = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(await name(), 'Title from file');
  assert.equal(rows().length, 1);
  assert.deepEqual(rows()[0].entries[0].usage, { input_tokens: 100, cached_input_tokens: 20, output_tokens: 5 });
  missingAnswer = true;
  await assert.rejects(name(), { code: 'ENOENT' });
  assert.equal(rows().length, 2);
  missingAnswer = false;
  decodeFails = true;
  assert.equal(await name(), 'Title from file');
  assert.equal(rows().length, 2);
  decodeFails = false;
  fs.renameSync(log, log + '.old');
  fs.mkdirSync(log);
  assert.equal(await name(), 'Title from file');
});

test('naming prepares with the loaded credential and refuses unavailable credentials', async () => {
  const root = process.env.ZYLOS_DIR;
  const credential = { id: 'fixture' };
  const env = { FIXTURE: 'selected' };
  let available = true;
  let calls = 0;
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      credentials: {}, launch: {}, naming: { defaultModel: 'test' },
      identity: { findExecutable: () => 'fixture' },
      dream: { prepare(options) {
        assert.equal(options.credential, credential);
        assert.equal(options.env, env);
        return { env };
      } },
    }) },
    'runtime/session-command.js': {
      backgroundCredential() {
        if (!available) throw new Error('Credential unavailable');
        return credential;
      },
      launchEnvironment(_root, _env, options) {
        assert.equal(options.credential, credential);
        return env;
      },
    },
    'model-call-usage.js': { recordCallUsage() {} },
    'runtime/run-model.js': { async runModel(_command, invocation) {
      calls++;
      assert.equal(invocation.env, env);
      return 'Valid title';
    } },
  };
  const model = createNamingModel({ root, sanitizer: new Sanitizer(root), loadCore: async name => modules[name] });
  const invoke = () => model.nameConversation('fixture', ['message'], { deadline: Date.now() + 5000 });
  assert.equal(await invoke(), 'Valid title');
  available = false;
  await assert.rejects(invoke(), /Credential unavailable/);
  assert.equal(calls, 1);
});
