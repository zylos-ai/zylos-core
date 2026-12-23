import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { currentCatalog, modelEntry, validateCatalog } from '../model-catalog.js';
import { dreamModelEntry, dreamSettingUpdate, dreamSettings } from '../dream-settings.js';
import { effectiveLaunchConfig, validateLaunchConfig } from '../runtime/session-command.js';
import { buildArgs as codexArgs } from '../runtime/codex/launch.js';
import { context as claudeContext } from '../runtime/claude/context.js';
import { context as agyContext } from '../runtime/agy/context.js';
import { releaseRows, modelVariants, loadReleaseCatalog } from '../runtime/agy/model-catalog.js';
import { getDashboardRuntime } from '../../../skills/dashboard/src/lib/runtime/index.js';

const read = path => readFileSync(new URL(path, import.meta.url));
const raw = () => JSON.parse(read('../model-catalog/models.json'));
// Values captured from the base revision's model, price, and context adapters.
const baseline = JSON.parse(read('./fixtures/model-catalog-baseline.json'));

const claudeNames = {
  'claude-fable-5-2': 'Claude Fable 5.2',
  'claude-fable-5-1[1m]': 'Claude Fable 5.1 (1M)',
  'claude-fable-5[1m]': 'Claude Fable 5 (1M)',
  'claude-opus-5-6': 'Claude Opus 5.6',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-opus-5': 'Claude Opus 5',
  'claude-opus-5[1m]': 'Claude Opus 5 (1M)',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-sonnet-5': 'Claude Sonnet 5',
  'claude-opus-4-8': 'Claude Opus 4.8',
  'claude-opus-4-8[1m]': 'Claude Opus 4.8 (1M)',
  'claude-opus-4-7': 'Claude Opus 4.7',
  'claude-opus-4-7[1m]': 'Claude Opus 4.7 (1M)',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-opus-4-6[1m]': 'Claude Opus 4.6 (1M)',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
};

function assertRates(actual, expected, label) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), label);
  for (const [key, value] of Object.entries(expected)) {
    const field = `${label}.${key}`;
    if (typeof value === 'object') assertRates(actual[key], value, field);
    else {
      assert.equal(typeof actual[key], 'number', field);
      assert.ok(Math.abs(actual[key] - value) <= Math.abs(value) * 1e-12, field);
    }
  }
}

test('the bundled catalog preserves the published snapshot bytes', () => {
  const bytes = read('../model-catalog/models.json');
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '81ad062b0eb1b03fefffe6f26dd55d0b8791087f60c5290db4d63a1f0d117fd1');
  assert.deepEqual(currentCatalog(), validateCatalog(JSON.parse(bytes)));
});

test('each runtime bills the same price keys, rates, and Codex priority rates', async () => {
  for (const id of ['claude', 'codex', 'agy']) {
    const { pricing } = await getDashboardRuntime(id);
    assertRates(pricing.defaultModelPrices, baseline[id].pricing, id);
    if (id === 'codex') assertRates(pricing.serviceTiers, baseline[id].serviceTiers, 'codex priority');
  }
});

test('Dashboard model IDs, display names, and effort choices match the expected migration', async () => {
  const { modelCatalog: claude } = await getDashboardRuntime('claude');
  assert.deepEqual(claude.models(), baseline.claude.models.map(model =>
    Object.hasOwn(claudeNames, model.id) ? { ...model, display_name: claudeNames[model.id] } : model));
  const fourEfforts = ['claude-opus-4-6', 'claude-opus-4-6[1m]', 'claude-sonnet-4-6'];
  for (const { id } of baseline.claude.models) {
    assert.deepEqual(claude.effortsFor(id), fourEfforts.includes(id)
      ? ['low', 'medium', 'high', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max'], id);
  }
  assert.deepEqual(claude.effortsFor('claude-haiku-custom'), ['low', 'medium', 'high']);

  const { modelCatalog: codex } = await getDashboardRuntime('codex');
  assert.deepEqual(codex.models(), baseline.codex.models);
  for (const [id, efforts] of Object.entries(baseline.codex.efforts)) {
    assert.deepEqual(codex.effortsFor(id), id === 'gpt-5.6-terra' ? [...efforts, 'ultra'] : efforts, id);
  }
});

test('Antigravity rows, variant labels and order, and configured windows are preserved', () => {
  assert.deepEqual(releaseRows, baseline.agy.releaseRows);
  assert.deepEqual(modelVariants, baseline.agy.modelVariants);
  assert.deepEqual(loadReleaseCatalog(), baseline.agy.catalog);
  for (const { id } of modelVariants) {
    assert.equal(agyContext.contextWindowFor(id), id.startsWith('claude-') ? 1_000_000 : 1_048_576, id);
  }
  assert.equal(agyContext.contextWindowFor('unknown'), null);

  for (const [id, window] of Object.entries(baseline.claude.windows)) {
    assert.equal(claudeContext.contextWindowFor(id), window, id);
  }
  assert.equal(claudeContext.contextWindowFor('custom[1m]'), null);
});

test('known fields are validated and unknown fields are discarded at every nested level', async t => {
  const catalog = raw();
  const claude = catalog.runtimes.claude;
  const [model] = claude.models;
  const price = Object.values(claude.pricing)[0];
  for (const object of [catalog, catalog.runtimes, claude, model, model.sources, price]) object.future = 42;
  assert.deepEqual(validateCatalog(catalog), currentCatalog());

  const cases = [
    ['schema version', c => c.schemaVersion = 2, /schemaVersion/],
    ['revision', c => c.revision = 1.5, /revision/],
    ['date', c => c.updatedAt = '2026-02-30', /updatedAt/],
    ['runtime', c => delete c.runtimes.agy, /runtimes.agy/],
    ['ID grammar', (_, models) => models[0].id = 'bad/id', /\.id/],
    ['duplicate ID', (_, models) => models[1].id = models[0].id, /duplicate ID/],
    ['display name', (_, models) => models[0].displayName = '', /displayName/],
    ['effort', (_, models) => models[0].efforts.push('unsupported'), /efforts/],
    ['default effort', (_, models) => models[0].defaultEffort = 'minimal', /defaultEffort/],
    ['window', (_, models) => models[0].contextWindow = 10_000_001, /contextWindow/],
    ['runtime version', (_, models) => models[0].minRuntimeVersion = '2.0', /minRuntimeVersion/],
    ['deprecated', (_, models) => models[0].deprecated = 'true', /deprecated/],
    ['model sources', (_, models) => delete models[0].sources.efforts, /sources.efforts/],
    ['pricing sources', c => c.runtimes.claude.pricingSources = [], /pricingSources/],
    ['price key', c => c.runtimes.claude.pricing['bad/key'] = {}, /bad\/key/],
    ['negative rate', (c, _, price) => price.input = -1, /input/],
    ['oversized rate', (c, _, price) => price.output = 1001, /output/],
    ['fast mode multiplier', (c, _, price) => price.fastModeMultiplier = 101, /fastModeMultiplier/],
    ['long-context threshold', (c, _, price) => price.longContext = {
      inputTokenThreshold: 0, input: 1, output: 1, cacheRead: 1, cacheCreation: 1,
    }, /inputTokenThreshold/],
  ];
  for (const [name, mutate, error] of cases) {
    await t.test(name, () => {
      const value = raw();
      const { models, pricing } = value.runtimes.claude;
      mutate(value, models, Object.values(pricing)[0]);
      assert.throws(() => validateCatalog(value), error);
    });
  }
});

const codexRuntime = {
  id: 'codex',
  dream: { defaultModel: 'gpt-6.1-terra', defaultEffort: 'medium' },
  launch: { efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], overrideHelpFlags: ['--model'] },
};
const stored = { runtime: 'codex', mode: 'override', model: 'gpt-6.1-terra', effort: 'minimal' };
const help = '  --model <model>\n';
const catalogWithModel = fields => {
  const catalog = raw();
  Object.assign(modelEntry('codex', stored.model, catalog), fields);
  return validateCatalog(catalog);
};

test('starting with a saved model preserves its stored effort and passes the fallback to the CLI', () => {
  const catalog = catalogWithModel({ deprecated: true, minRuntimeVersion: '9.0.0' });
  const effective = effectiveLaunchConfig(codexRuntime, stored, help, catalog);
  assert.equal(stored.effort, 'minimal');
  assert.equal(effective.model, stored.model);
  assert.ok(codexArgs(effective, { help, env: {} }).includes('model_reasoning_effort="medium"'));
  assert.throws(() => effectiveLaunchConfig(codexRuntime, stored, '', catalog), { code: 'MODEL_CONFIG_REJECTED' });
});

test('saving validates effort and blocks new selections for deprecated or higher-version models', () => {
  const pair = { ...stored, effort: 'high' };
  const deprecated = catalogWithModel({ deprecated: true });
  assert.throws(() => validateLaunchConfig(codexRuntime, pair, help, { catalog: deprecated }), /deprecated/);
  assert.equal(validateLaunchConfig(codexRuntime, pair, help, { catalog: deprecated, currentModel: pair.model }), true);
  assert.throws(() => validateLaunchConfig(codexRuntime, stored, help, { currentModel: pair.model }), { code: 'MODEL_CONFIG_REJECTED' });
  const catalog = catalogWithModel({ minRuntimeVersion: '9.0.0' });
  assert.throws(() => validateLaunchConfig(codexRuntime, pair, help, { catalog, installedVersion: '2.1.356' }), /9\.0\.0/);
  assert.equal(validateLaunchConfig(codexRuntime, pair, help, { catalog }), true);
});

test('dream effort follows its selected model and a deprecated model cannot be newly selected', () => {
  const config = { memory_dream_model: { codex: stored.model }, memory_dream_effort: { codex: 'minimal' } };
  const catalog = catalogWithModel({ deprecated: true });
  assert.equal(dreamSettings(config, codexRuntime, { catalog }).effort, 'medium');
  assert.equal(config.memory_dream_effort.codex, 'minimal');
  assert.throws(() => dreamSettingUpdate(codexRuntime, 'model', stored.model, {
    config: { memory_dream_model: { codex: 'gpt-6.1-sol' } }, catalog,
  }), { code: 'invalid_model' });
  assert.throws(() => dreamSettingUpdate(codexRuntime, 'effort', 'minimal', { config, catalog }), {
    code: 'invalid_effort',
  });
  assert.equal(dreamSettings({ ...config, memory_dream_model: { codex: 'custom' } }, codexRuntime).effort, 'minimal');
});

test('Antigravity dream reads recognized legacy variants and preserves opaque model IDs', async () => {
  const { getRuntime } = await import('../runtime/index.js');
  const runtime = await getRuntime('agy');
  for (const [model, saved, expectedModel, effort] of [
    [null, null, 'gemini-helium', 'medium'],
    ['gemini-helium-high', null, 'gemini-helium', 'high'],
    ['gemini-helium-high', 'low', 'gemini-helium', 'low'],
    ['gemini-helium-high', 'max', 'gemini-helium', 'high'],
    ['gemini-helium', 'xhigh', 'gemini-helium', 'xhigh'],
    ['gemini-helium-max', 'medium', 'gemini-helium-max', null],
    ['custom-high', 'medium', 'custom-high', null],
    ['orchestrator-custom:custom-high', 'medium', 'orchestrator-custom:custom-high', null],
    ['gemini-pro-orchestrator', 'medium', 'gemini-pro-orchestrator', null],
  ]) {
    const config = { memory_dream_model: { agy: model }, memory_dream_effort: { agy: saved } };
    const settings = dreamSettings(config, runtime);
    assert.equal(settings.model, expectedModel, model);
    assert.equal(settings.effort, effort, model);
    assert.equal(config.memory_dream_model.agy, model);
    assert.equal(config.memory_dream_effort.agy, saved);
  }
});

test('Antigravity dream saves canonical model and effort together and resets legacy effort', async () => {
  const { getRuntime } = await import('../runtime/index.js');
  const { evaluateConfigUpdate } = await import('../config-store.js');
  const runtime = await getRuntime('agy');
  const config = { memory_dream_model: { agy: 'gemini-helium-high', claude: 'claude-opus-5-5' } };
  const save = (current, kind, value) => evaluateConfigUpdate(current,
    dreamSettingUpdate(runtime, kind, value, { config: current })).config;
  const cleared = save(config, 'effort', null);
  assert.deepEqual(cleared.memory_dream_model, { agy: 'gemini-helium', claude: 'claude-opus-5-5' });
  assert.equal(cleared.memory_dream_effort.agy, null);
  assert.equal(dreamSettings(cleared, runtime).effort, 'medium');
  const changed = save(config, 'effort', 'low');
  assert.equal(changed.memory_dream_model.agy, 'gemini-helium');
  assert.equal(changed.memory_dream_effort.agy, 'low');
  const legacy = save(changed, 'model', 'claude-opus-5-5-high');
  assert.equal(legacy.memory_dream_model.agy, 'claude-opus-5-5');
  assert.equal(legacy.memory_dream_effort.agy, 'high');
  const orchestrator = save(legacy, 'model', 'gemini-pro-orchestrator');
  assert.equal(orchestrator.memory_dream_effort.agy, null);
  assert.throws(() => save(orchestrator, 'effort', 'medium'), { code: 'invalid_effort' });
  assert.throws(() => save(config, 'effort', 'not_applicable'), { code: 'invalid_effort' });
});

test('Antigravity legacy model selections use normalized catalog checks and current-model exemption', async () => {
  const { getRuntime } = await import('../runtime/index.js');
  const runtime = await getRuntime('agy');
  const catalog = raw();
  const entry = modelEntry('agy', 'gemini-4-hydrogen', catalog);
  entry.deprecated = true;
  const value = 'gemini-4-hydrogen-high';
  assert.equal(dreamModelEntry(runtime, value, catalog), entry);
  assert.throws(() => dreamSettingUpdate(runtime, 'model', value, { catalog }), /deprecated/);
  const config = { memory_dream_model: { agy: 'gemini-4-hydrogen-low' } };
  assert.doesNotThrow(() => dreamSettingUpdate(runtime, 'model', value, { catalog, config }));
  entry.deprecated = false;
  entry.minRuntimeVersion = '9.0.0';
  assert.throws(() => dreamSettingUpdate(runtime, 'model', value, { catalog, installedVersion: '1.6.1' }), /9.0.0/);
});
