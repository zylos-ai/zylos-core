import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadReleaseCatalog, modelVariants } from '../agy/model-catalog.js';
import { buildArgs } from '../agy/launch.js';
import { loadModelCatalog, modelConfig, observedModelId, parseModels, validateOverride } from '../agy/models.js';

const groups = [
  ['gemini-4-neon', 'Gemini Neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-carbon', 'Gemini Carbon', ['low', 'medium', 'high']],
  ['claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']],
  ...['neon', ''].map(id => [`gemini-pro-orchestrator${id ? '-' + id : ''}`, 'Gemini Pro Orchestrator', []]),
];
const common = groups.flatMap(([id, label, efforts]) =>
  efforts.length ? efforts.map(effort => `${id}-${effort}\t${label} (${effort})`) : [`${id}\t${label}`]);
const catalog = size => [...common, ...Array.from({ length: size - common.length }, (_, i) =>
  `fixture-${i}\tFixture ${i}`)].join('\n');

test('catalog preserves base labels, available variants and models without independent effort across auth modes', () => {
  for (const size of [19, 25]) {
    const { models, effortsByModel } = parseModels(catalog(size));
    assert.equal(models[0].display_name, 'Gemini Neon');
    for (const [id, , efforts] of groups) assert.deepEqual(effortsByModel[id], efforts);
  }
});

test('the bundled catalog exposes a native variant label alongside its grouped model', () => {
  const variant = modelVariants.find(({ id }) => id === 'gemini-4-carbon-medium');
  assert.deepEqual(variant, {
    id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', effort: 'medium',
  });

  const { models, effortsByModel } = loadReleaseCatalog();
  assert.deepEqual(models.find(({ id }) => id === 'gemini-4-carbon'), {
    id: 'gemini-4-carbon', display_name: 'Gemini Carbon',
  });
  assert.ok(effortsByModel['gemini-4-carbon'].includes(variant.effort));
});

test('override validation admits only a catalog pair and uses the instance auth mode', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, AGY_BIN: process.execPath, GEMINI_API_KEY: 'fixture' };
  const validate = (model, effort) => validateOverride({ model, effort }, { root, env, execute: (_command, args, options) => {
    assert.equal(args.at(-1), 'models');
    assert.equal(JSON.parse(args[1]).modelProvider, 'gemini');
    assert.equal(options.env.GEMINI_API_KEY, 'fixture');
    return catalog(25);
  } });
  assert.equal(validate('gemini-4-neon', 'high'), true);
  assert.equal(validate('gemini-pro-orchestrator', 'not_applicable'), true);
  assert.equal(validate('gemini-4-carbon', 'xhigh').valid, false);
  assert.equal(validate('gemini-pro-orchestrator', 'low').valid, false);
  assert.equal(validate('gemini-4-neon', 'not_applicable').valid, false);
});

test('catalog failures return stable codes and a later read can recover', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, AGY_BIN: process.execPath };
  for (const [failure, code] of [
    [{ code: 'ENOENT' }, 'not_installed'],
    [{ code: 1, stderr: 'Please sign in' }, 'not_logged_in'],
    [{ signal: 'SIGKILL', killed: true }, 'timeout'],
    [{ code: 1, stderr: 'internal error' }, 'command_failed'],
  ]) {
    await assert.rejects(loadModelCatalog(root, { env, execute: async () => { throw failure; } }), { code });
  }
  await assert.rejects(loadModelCatalog(root, { env, execute: async () => ({ stdout: '' }) }), { code: 'empty_catalog' });
  const loaded = await loadModelCatalog(root, { env, execute: async () => ({ stdout: catalog(19) }) });
  assert.ok(loaded.models.length);
});

test('stored defaults and overrides launch with a single complete model ID', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = (config, id) => {
    const args = buildArgs(config, { root, env: {} });
    assert.equal(args[args.indexOf('--model') + 1], id);
    assert.ok(!args.includes('--effort'));
  };
  modelConfig.write(root, 'model', 'gemini-4-neon', { effort: 'high' });
  assert.deepEqual(modelConfig.read(root), { model: 'gemini-4-neon', effort: 'high' });
  modelConfig.write(root, 'effort', 'low');
  launch({ mode: 'default' }, 'gemini-4-neon-low');
  launch({ mode: 'override', model: 'gemini-4-neon', effort: 'high' }, 'gemini-4-neon-high');
  launch({ mode: 'override', model: 'gemini-pro-orchestrator', effort: 'not_applicable' }, 'gemini-pro-orchestrator');
  modelConfig.write(root, 'model', 'gemini-pro-orchestrator', { effort: null });
  assert.deepEqual(modelConfig.read(root), { model: 'gemini-pro-orchestrator', effort: null });
  launch({ mode: 'default' }, 'gemini-pro-orchestrator');
});

test('new and legacy status labels resolve to the same catalog IDs', () => {
  const pairs = [
    ['Gemini Neon', 'Gemini 4 Neon', 'gemini-4-neon'],
    ['Gemini Carbon (High)', 'Gemini 4 Carbon (High)', 'gemini-4-carbon-high'],
    ['Gemini Hydrogen (Medium)', 'Gemini 4 Hydrogen (Medium)', 'gemini-4-hydrogen-medium'],
    ['Gemini Helium (XHigh)', 'gemini-helium-xhigh', 'gemini-helium-xhigh'],
    ['Orchestrator (Neon)', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon'],
    ['Orchestrator (Carbon)', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator'],
  ];
  for (const [current, legacy, id] of pairs) {
    assert.equal(observedModelId(current), id, current);
    assert.equal(observedModelId(legacy), id, legacy);
  }
  assert.equal(observedModelId('Unknown Model (High)'), 'unknown-model-high');
});

test('default argv uses the supplied value and keeps direct-call disk reads', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  modelConfig.write(root, 'model', 'gemini-4-neon', { effort: 'low' });
  const args = ctx => buildArgs({ mode: 'default' }, { root, env: {}, ...ctx });
  const model = argv => argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : null;
  assert.equal(model(args()), 'gemini-4-neon-low');
  assert.equal(model(args({ defaultModel: { model: null } })), null);
  assert.equal(model(args({ defaultModel: { model: 'gemini-helium', effort: 'high' } })), 'gemini-helium-high');
});
