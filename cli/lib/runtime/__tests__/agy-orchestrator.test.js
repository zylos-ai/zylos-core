import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildArgs } from '../agy/launch.js';
import { encodeOrchestrator, loadOrchestratorChoices, validateSessionOverride } from '../agy/orchestrator.js';

const neonPreset = 'gemini-pro-orchestrator-neon\tOrchestrator (Neon)';
const carbonPreset = 'gemini-pro-orchestrator\tOrchestrator (Carbon)';
const planner = 'gemini-4-carbon-medium';
const executor = 'gemini-4-neon-xhigh';
const plannerRow = planner + '\tGemini 4 Carbon (Medium)';
const executorRow = executor + '\tGemini 4 Neon (XHigh)';
const settings = { root: process.env.ZYLOS_DIR, env: { AGY_BIN: process.execPath } };
const pair = (planner, executor) => ({ model: encodeOrchestrator([planner, executor]), effort: 'not_applicable' });

test('account choices and session writes share the same positive signal and variant intersection', async () => {
  const list = [neonPreset, carbonPreset, plannerRow, executorRow, 'gemini-4-carbon-high\tChanged label'].join('\n');
  const choices = await loadOrchestratorChoices(settings.root, { ...settings, execute: async () => ({ stdout: list }) });
  assert.deepEqual(choices.map(({ models }) => models.flatMap(({ variants }) => variants.map(({ id }) => id))), [
    [executor, planner], [executor],
  ]);
  const validate = (model, stdout) => validateSessionOverride(model, { ...settings, execute: () => stdout });
  assert.equal(validate(pair(planner, executor), list), true);
  assert.equal(validate(pair(planner, executor), [carbonPreset, plannerRow, executorRow].join('\n')).valid, false);
  assert.equal(validate(pair(planner, executor), [neonPreset, executorRow].join('\n')).valid, false);
  assert.equal(validate({ model: 'orchestrator-custom::' + planner, effort: 'not_applicable' }, list).valid, false);
  assert.equal(validate({ model: 'orchestrator-custom:gemini-4-carbon-xhigh:', effort: 'not_applicable' }, list).valid, false);
  assert.throws(() => validateSessionOverride(pair(planner, executor), {
    ...settings, execute: () => { throw new Error('offline'); },
  }), { code: 'command_failed' });
  assert.equal(validate({ model: 'gemini-pro-orchestrator', effort: 'not_applicable' }, carbonPreset), true);
});

test('session launch maps stored variant IDs to native labels and merges one settings argument', () => {
  const roleSettings = [
    [planner, executor, { planner: 'Gemini 4 Carbon (Medium)', executor: 'Gemini 4 Neon (XHigh)' }],
    [planner, '', { planner: 'Gemini 4 Carbon (Medium)' }],
    ['', executor, { executor: 'Gemini 4 Neon (XHigh)' }],
    ['', '', {}],
  ];
  for (const [planningId, executionId, orchestrator] of roleSettings) {
    const args = buildArgs({ mode: 'override', ...pair(planningId, executionId) },
      { root: settings.root, env: { GEMINI_API_KEY: 'fixture' } });
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon');
    assert.equal(args.filter(arg => arg === '--settings').length, 1);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), {
      trustedWorkspaces: [settings.root], modelProvider: 'gemini', orchestrator,
    });
  }
});
