import test from 'node:test';
import assert from 'node:assert/strict';
import { createNamingModel } from '../naming-model.js';
import { Sanitizer } from '../sanitizer.js';

function modelFixture(output) {
  const preparations = [];
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      identity: { findExecutable: () => 'test-runtime' },
      launch: {},
      naming: { defaultModel: 'fixture' },
      dream: { prepare: request => { preparations.push(request); return {}; } },
    }) },
    'runtime/session-command.js': { launchEnvironment: () => ({}) },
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
  let args;
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({ ...runtime, identity: { findExecutable: () => 'test-runtime' } }) },
    'runtime/session-command.js': { launchEnvironment: () => ({ GEMINI_API_KEY: 'fixture-key' }) },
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
