import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelThreshold, loadRuntimeContexts, migrateModelThresholds, setModelThreshold } from '../model-rotation-thresholds.js';
import { encodeOrchestrator, orchestratorPreset } from '../runtime/agy/orchestrator.js';

const contexts = await loadRuntimeContexts();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-threshold-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '.zylos/config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (relative, value) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { root, file, write, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('uses distinct model values and defaults for actual context windows', () => {
  const config = { model_rotation_thresholds: { claude: { sonnet: 65, 'opus[1m]': 35 }, codex: { 'model-a': 61 } } };
  assert.equal(modelThreshold(config, { runtime: 'claude', context: contexts.claude, model: 'claude-sonnet-4-6', contextWindow: 200000,
    launchConfig: { runtime: 'claude', mode: 'override', model: 'sonnet' } }), 65);
  assert.equal(modelThreshold(config, { runtime: 'claude', context: contexts.claude, model: 'claude-opus-4-6', contextWindow: 1000000,
    defaultModel: 'opus[1m]', launchConfig: { runtime: 'claude', mode: 'default' } }), 35);
  assert.equal(modelThreshold(config, { runtime: 'claude', context: contexts.claude, model: 'claude-haiku-4-5-20251001' }), 75);
  assert.equal(modelThreshold(config, { runtime: 'claude', context: contexts.claude, model: 'haiku[1m]' }), 20);
  assert.equal(modelThreshold(config, { runtime: 'codex', context: contexts.codex, model: 'model-a', contextWindow: 200000 }), 61);
});

test('a threshold set for the launch model applies when the session runs at a larger window', () => {
  const config = { model_rotation_thresholds: { claude: { opus: 40 } } };
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-5-5', contextWindow: 1000000 };
  assert.equal(modelThreshold(config, { ...session, defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } }), 40);
  assert.equal(modelThreshold(config, { ...session, launchConfig: { runtime: 'claude', mode: 'override', model: 'opus' } }), 40);
  assert.equal(modelThreshold(config, session), 20, 'without launch evidence the observed window decides');
  assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { opus: 40, 'claude-opus-5-5[1m]': 30 } } }, { ...session,
    defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } }), 40, 'the launch model setting wins over the observed key');
  assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { sonnet: 40 } } }, { ...session,
    launchConfig: { runtime: 'claude', mode: 'override', model: 'sonnet' } }), 20, 'a different launch model does not apply');
});

test('models in the runtime window table default to 1M and keep entries stored under their plain name', () => {
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-5-5', contextWindow: 1000000,
    defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } };
  const settings = { runtime: 'claude', context: contexts.claude, model: 'opus', defaultModel: 'opus' };
  for (const options of [session, settings]) {
    assert.equal(modelThreshold({}, options), 20, 'nothing set: the table window decides the default');
    assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { opus: 45 } } }, options), 45, 'an entry under the plain name applies');
    assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { opus: 45, 'opus[1m]': 50 } } }, options), 50, 'the current key wins');
  }
  assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { 'claude-opus-4-6': 60 } } }, { runtime: 'claude', context: contexts.claude,
    model: 'claude-opus-4-6', contextWindow: 1000000, launchConfig: { runtime: 'claude', mode: 'override', model: 'claude-opus-4-6[1m]' } }), 20,
    'a model outside the table keeps its window variants apart');
});

test('an exactly reported session window decides the default over the model table', () => {
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-5-5',
    defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } };
  assert.equal(modelThreshold({}, { ...session, contextWindow: 200000 }), 75);
  assert.equal(modelThreshold({}, { ...session, contextWindow: 1000000 }), 20);
  assert.equal(modelThreshold({}, session), 20, 'before the first sample the table decides');
  for (const contextWindow of [0, null]) {
    assert.equal(modelThreshold({}, { ...session, contextWindow }), 20, `a window of ${contextWindow} is not a sample`);
  }
});

test('windows above 900K count as the 1M class', () => {
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-5-5',
    defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } };
  assert.equal(modelThreshold({}, { ...session, contextWindow: 900000 }), 75);
  assert.equal(modelThreshold({}, { ...session, contextWindow: 900001 }), 20);
  assert.equal(modelThreshold({}, { ...session, contextWindow: 950000 }), 20);
  const codex = { runtime: 'codex', context: contexts.codex, model: 'model-x' };
  assert.equal(modelThreshold({}, { ...codex, contextWindow: 950000 }), 20, 'a reported window alone');
  assert.equal(modelThreshold({}, { ...codex, contextWindow: 475000 }), 75);
  assert.equal(modelThreshold({}, { ...codex, modelWindows: { codex: [{ slug: 'model-x', context_window: 950000 }] } }), 20,
    'a model table window');
  assert.equal(modelThreshold({}, { ...codex, modelWindows: { codex: [{ slug: 'model-x', context_window: 900000 }] } }), 75);
  assert.equal(modelThreshold({}, { runtime: 'agy', context: contexts.agy, model: 'model-x', contextWindow: 950000 }), 20);
});

test('the 900K default boundary does not change which stored threshold applies', () => {
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-4-6' };
  const config = { model_rotation_thresholds: { claude: { 'claude-opus-4-6': 68 } } };
  for (const contextWindow of [900000, 900001, 950000]) {
    assert.equal(modelThreshold(config, { ...session, contextWindow }), 68, `at ${contextWindow}`);
  }
  assert.equal(modelThreshold(config, { ...session, contextWindow: 1000000 }), 20, 'a 1M session uses the [1m] entry');
});

test('a threshold the user set applies whatever window the session reports', () => {
  const session = { runtime: 'claude', context: contexts.claude, model: 'claude-opus-5-5',
    defaultModel: 'opus', launchConfig: { runtime: 'claude', mode: 'default' } };
  for (const key of ['opus', 'opus[1m]', 'claude-opus-5-5[1m]']) {
    for (const contextWindow of [200000, 1000000]) {
      assert.equal(modelThreshold({ model_rotation_thresholds: { claude: { [key]: 40 } } }, { ...session, contextWindow }), 40,
        `${key} at ${contextWindow}`);
    }
  }
});

test('a reduced window report keeps the model table default', () => {
  const modelWindows = { codex: [{ slug: 'model-large', context_window: 1000000 }] };
  assert.equal(modelThreshold({}, { runtime: 'codex', context: contexts.codex, model: 'model-large', contextWindow: 950000, modelWindows }), 20);
  const tableAbove900K = { codex: [{ slug: 'model-large', context_window: 940000 }] };
  assert.equal(modelThreshold({}, { runtime: 'codex', context: contexts.codex, model: 'model-large', contextWindow: 893000,
    modelWindows: tableAbove900K }), 20, 'a report below 900K does not override a table window above it');
});

test('Antigravity settings and session samples use the same rotation policy', () => {
  const context = contexts.agy;
  const settings = { runtime: 'agy', context, model: 'claude-opus-5-5' };
  const session = { ...settings, ...context.usageFacts({
    model: { id: 'Claude Opus 5.5 (High)', effort: 'high' },
    context_window: { context_window_size: 1_000_000, used_percentage: 25 },
  }), launchConfig: { runtime: 'agy', mode: 'override', model: settings.model } };

  for (const options of [settings, session]) {
    assert.equal(modelThreshold({}, options), 20);
    for (const value of [42, 75]) {
      const config = { model_rotation_thresholds: { agy: { [settings.model]: value } } };
      assert.equal(modelThreshold(config, options), value);
    }
  }
  assert.equal(modelThreshold({}, { ...settings, model: 'unlisted-model' }), 75);
});

test('custom Antigravity Orchestrator uses its launch preset window before the first sample', () => {
  const model = encodeOrchestrator(['gemini-4-neon-high', 'gemini-4-hydrogen-high']);
  assert.ok(model);
  const options = { runtime: 'agy', context: contexts.agy, model };
  assert.equal(modelThreshold({}, options), 20);
  const config = { model_rotation_thresholds: { agy: { [orchestratorPreset]: 42 } } };
  assert.equal(modelThreshold(config, options), 20);
});

test('migration leaves absent or invalid legacy thresholds implicit instead of storing policy defaults', async t => {
  const f = fixture(t);
  f.write('.claude/settings.json', { model: 'opus[1m]' });
  f.write('.codex/config.toml', 'model = "small"\n');
  for (const value of [undefined, null, 'not-a-number', 0, 101]) {
    f.write('.zylos/config.json', { keep: true, new_session_threshold: value });
    const before = fs.readFileSync(f.file, 'utf8');
    const result = await migrateModelThresholds({ zylosDir: f.root, updateConfig: () => assert.fail('no legacy value needs a config write') });
    assert.equal(result.changed, false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.equal(Object.hasOwn(f.read(), 'model_rotation_thresholds'), false);
    assert.equal(modelThreshold(f.read(), { runtime: 'claude', context: contexts.claude, model: 'opus[1m]' }), 20);
  }
  f.write('.zylos/config.json', { new_session_threshold: 64 });
  assert.equal((await migrateModelThresholds({ zylosDir: f.root })).changed, true);
  assert.deepEqual(f.read().model_rotation_thresholds, { claude: { 'opus[1m]': 64 } });
});

test('migrates legacy values once without losing raw values', async t => {
  const f = fixture(t);
  f.write('.zylos/config.json', { new_session_threshold: 83, codex_new_session_threshold: 75, unknown: false });
  f.write('.claude/settings.json', { model: 'opus[1m]' });
  f.write('.codex/config.toml', 'model = "small"\n');
  assert.equal((await migrateModelThresholds({ zylosDir: f.root })).changed, true);
  const first = fs.readFileSync(f.file, 'utf8');
  assert.equal(f.read().model_rotation_thresholds.claude['opus[1m]'], 83);
  assert.equal(f.read().model_rotation_thresholds.codex.small, 75);
  assert.equal(modelThreshold(f.read(), { runtime: 'claude', context: contexts.claude, model: 'opus[1m]' }), 83);
  assert.equal(modelThreshold(f.read(), { runtime: 'claude', context: contexts.claude, model: 'claude-opus-4-6', contextWindow: 1000000 }), 20);
  assert.equal((await migrateModelThresholds({ zylosDir: f.root })).changed, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), first);
  f.write('.claude/settings.json', { model: 'claude-sonnet-4-6' });
  assert.equal((await migrateModelThresholds({ zylosDir: f.root })).changed, false);
  assert.equal(modelThreshold(f.read(), { runtime: 'claude', context: contexts.claude, model: 'claude-sonnet-4-6', defaultModel: 'claude-sonnet-4-6' }), 75);
});

test('one model update preserves sibling models and engine values', async t => {
  const f = fixture(t);
  f.write('.zylos/config.json', { model_rotation_thresholds: { claude: { 'claude-sonnet-4-6': 61, 'opus[1m]': 34 }, codex: { small: 73 } } });
  await setModelThreshold({ zylosDir: f.root, runtime: 'claude', model: 'claude-sonnet-4-6', value: 67 });
  assert.deepEqual(f.read().model_rotation_thresholds, { claude: { 'claude-sonnet-4-6': 67, 'opus[1m]': 34 }, codex: { small: 73 } });
  await assert.rejects(setModelThreshold({ zylosDir: f.root, runtime: 'claude', model: 'opus[1m]', value: 96 }), error => error.code === 'INVALID_MODEL_THRESHOLD');
  await assert.rejects(setModelThreshold({ zylosDir: f.root, runtime: 'codex', model: 'large', value: 96, modelWindows: { codex: [{ slug: 'large', context_window: 1000000 }] } }), error => error.code === 'INVALID_MODEL_THRESHOLD');
  await assert.rejects(setModelThreshold({ zylosDir: f.root, runtime: 'claude', model: 'claude-sonnet-4-6', value: 96 }), error => error.code === 'INVALID_MODEL_THRESHOLD');
});
