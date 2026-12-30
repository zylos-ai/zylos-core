import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { modelConfig } from '../agy/models.js';
import { buildArgs } from '../agy/launch.js';
import { context } from '../agy/context.js';
import { decodeOrchestrator, encodeOrchestrator, loadOrchestratorChoices, orchestratorSettings, validateSessionOverride } from '../agy/orchestrator.js';

const neonPreset = 'gemini-pro-orchestrator-neon\tOrchestrator (Neon)';
const carbonPreset = 'gemini-pro-orchestrator\tOrchestrator (Carbon)';
const planner = 'gemini-4-carbon-medium';
const executor = 'gemini-4-neon-xhigh';
const plannerRow = planner + '\tGemini Carbon (Medium)';
const executorRow = executor + '\tGemini 4 Neon (XHigh)';
const settings = { root: process.env.ZYLOS_DIR, env: { AGY_BIN: process.execPath } };
const pair = (planner, executor) => ({ model: encodeOrchestrator([planner, executor]), effort: 'not_applicable' });

test('custom Orchestrator configurations share the Neon status line threshold key', () => {
  const key = context.thresholdKeys.key;
  assert.equal(key(pair(planner, executor).model), 'gemini-pro-orchestrator-neon');
  assert.equal(key(pair('', '').model), key('Orchestrator (Neon)'));
});

test('account choices and session writes share the same positive signal and variant intersection', async () => {
  const list = [neonPreset, carbonPreset, plannerRow, executorRow, 'gemini-4-carbon-high\tChanged label'].join('\n');
  const choices = await loadOrchestratorChoices(settings.root, { ...settings, execute: async () => ({ stdout: list }) });
  assert.deepEqual(choices.map(({ models }) => models.flatMap(({ variants }) => variants.map(({ id }) => id))), [
    [executor, planner, 'gemini-4-carbon-high'], [executor],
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

test('session launches map role variants to native labels in one settings argument for either config source', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orchestrator-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  const agyBin = path.join(root, 'agy');
  const legacyPlanner = 'Gemini 4 Carbon (Medium)';
  const legacyExecutor = 'Gemini 4 Neon (XHigh)';
  fs.writeFileSync(agyBin, [
    '#!/bin/sh',
    'test "$3" = models || exit 1',
    `printf '%s\\n' '${planner}\t${legacyPlanner}' '${executor}\t${legacyExecutor}'`,
    '',
  ].join('\n'), { mode: 0o700 });
  const launch = config => buildArgs(config, { root, env: { AGY_BIN: agyBin, GEMINI_API_KEY: 'fixture' } });
  const roleSettings = [
    [planner, executor, { planner: legacyPlanner, executor: legacyExecutor }],
    [planner, '', { planner: legacyPlanner }],
    ['', executor, { executor: legacyExecutor }],
    ['', '', {}],
  ];
  for (const [planningId, executionId, orchestrator] of roleSettings) {
    const selection = pair(planningId, executionId);
    modelConfig.write(root, 'model', selection.model, { effort: selection.effort });
    assert.equal(modelConfig.read(root).model, selection.model);
    for (const args of [launch({ mode: 'override', ...selection }), launch({ mode: 'default' })]) {
      assert.equal(args[args.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon');
      assert.equal(args.filter(arg => arg === '--settings').length, 1);
      assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), {
        trustedWorkspaces: [root], agentMode: '', modelProvider: 'gemini', orchestrator,
      });
    }
  }
  modelConfig.write(root, 'model', 'gemini-4-neon', { effort: 'high' });
  const args = launch({ mode: 'default' });
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-high');
  assert.equal(Object.hasOwn(JSON.parse(args[args.indexOf('--settings') + 1]), 'orchestrator'), false);
});

test('the AGY 1.6.1 account catalog offers supported roles including Helium as Executor', async () => {
  const stdout = fs.readFileSync(new URL('./fixtures/agy-models-1.6.1.tsv', import.meta.url), 'utf8');
  const choices = await loadOrchestratorChoices(settings.root, { ...settings, execute: async () => ({ stdout }) });
  const [planning, execution] = choices;
  assert.equal(planning.role, 'planner');
  assert.ok(planning.models.some(({ id }) => id === 'gemini-4-carbon'));
  assert.equal(planning.models.some(({ id }) => id === 'gemini-helium'), false);
  assert.equal(execution.role, 'executor');
  assert.deepEqual(execution.models.find(({ id }) => id === 'gemini-helium')?.variants.map(({ id }) => id), [
    'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh',
  ]);
});

test('Orchestrator settings use one native label lookup and fall back for unavailable labels', () => {
  const queries = [];
  const selections = [planner, executor];
  const overrides = orchestratorSettings(selections, { ...settings, execute: (_command, args) => {
    queries.push(args.at(-1));
    return planner + '\tGemini 4 Carbon (Medium)';
  } });
  assert.deepEqual(queries, ['models']);
  assert.deepEqual(overrides, { planner: 'Gemini 4 Carbon (Medium)', executor: 'Gemini Neon (XHigh)' });
  assert.deepEqual(orchestratorSettings(selections, { ...settings, execute: () => { throw new Error('offline'); } }), {
    planner: 'Gemini Carbon (Medium)', executor: 'Gemini Neon (XHigh)',
  });
});


test('saved Orchestrator selections remain decodable when the current catalog removes a variant', async t => {
  const file = path.join(process.env.ZYLOS_DIR, '.zylos', 'model-catalog-cache.json');
  const catalog = JSON.parse(fs.readFileSync(new URL('../../model-catalog/models.json', import.meta.url)));
  const saved = encodeOrchestrator([planner, executor]);
  assert.ok(saved);
  const entry = catalog.runtimes.agy.models.find(model => model.id === 'gemini-4-carbon');
  entry.efforts = entry.efforts.filter(effort => effort !== 'medium');
  if (entry.defaultEffort === 'medium') entry.defaultEffort = entry.efforts[0] ?? null;
  catalog.revision++;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, catalog }));
  t.after(() => fs.unlinkSync(file));

  assert.equal(encodeOrchestrator([planner, executor]), null);
  const choices = await loadOrchestratorChoices(settings.root, {
    ...settings, execute: async () => ({ stdout: [neonPreset, plannerRow, executorRow].join('\n') }),
  });
  assert.ok(choices[0].models.some(model => model.variants.some(variant => variant.id === executor)));
  assert.equal(choices.some(role => role.models.some(model => model.variants.some(variant => variant.id === planner))), false);
  assert.deepEqual(decodeOrchestrator(saved), [planner, executor]);
  assert.deepEqual(orchestratorSettings(decodeOrchestrator(saved)), {
    planner: 'Gemini Carbon (Medium)', executor: 'Gemini Neon (XHigh)',
  });
  assert.deepEqual(orchestratorSettings(decodeOrchestrator('orchestrator-custom:gemini-4-carbon-xhigh:')), {});
  for (const invalid of [
    'orchestrator-custom::gemini-4-carbon-medium',
    'orchestrator-custom:gemini-4-carbon:',
    'orchestrator-custom:gemini-4-carbon-medium',
    'orchestrator-custom:gemini-4-carbon-medium:gemini-4-neon-xhigh:',
  ]) {
    assert.throws(() => decodeOrchestrator(invalid), /Invalid custom Orchestrator configuration/);
  }
});
