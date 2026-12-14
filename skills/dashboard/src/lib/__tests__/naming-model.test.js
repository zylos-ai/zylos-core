import test from 'node:test';
import assert from 'node:assert/strict';
import { createNamingModel } from '../naming-model.js';
import { Sanitizer } from '../sanitizer.js';

test('naming prepares both calls with tools disabled and rejects credential titles', async () => {
  const preparations = [];
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      identity: { findExecutable: () => 'test-runtime' },
      launch: {},
      naming: { defaultModel: 'fixture' },
      dream: { prepare: request => { preparations.push(request); return {}; } },
    }) },
    'runtime/session-command.js': { launchEnvironment: () => ({}) },
    'runtime/run-model.js': { runModel: async () => 'Bearer example' },
  };
  const root = process.env.ZYLOS_DIR;
  const model = createNamingModel({ root, sanitizer: new Sanitizer(root), loadCore: async name => modules[name] });
  const options = { deadline: Date.now() + 30000 };
  assert.equal(await model.nameConversation('test', ['message'], options), null);
  await model.nameBatch('test', [{ id: '1', messages: ['message'] }], options);
  assert.deepEqual(preparations.map(request => request.tools), [false, false]);
});
