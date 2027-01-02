import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getRuntime } from '../index.js';
import { modelConfig } from '../agy/models.js';
import { groupRunDir } from '../../session-group-paths.js';
import { modelThreshold, readDefaultModels, loadRuntimeContexts } from '../../model-rotation-thresholds.js';
import { publishContextSample } from '../../../../skills/activity-monitor/scripts/context-monitor.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-statusline-'));
  const env = { ZYLOS_DIR: root, ZYLOS_RUN_ID: 'run', ZYLOS_MODEL_CONFIG: '{"runtime":"agy"}' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env, dir: groupRunDir('origin', env) };
}

test('subscription samples retain four reset-bounded windows and require the producing run', async t => {
  const { env, dir } = fixture(t);
  const { accountQuota, healthQuota } = (await getRuntime('agy')).usage;
  const now = Date.now();
  const bucket = (fraction, hours) => ({
    remaining_fraction: fraction, reset_time: new Date(now + hours * 3_600_000).toISOString(), email: 'fixture@example.test',
  });
  const identity = { runId: 'run', sessionId: 'session' };
  const read = overrides => accountQuota.readLiveSample({ env, identity, now, ...overrides });
  assert.equal(read(), null);
  const published = await publishContextSample({
    conversation_id: 'session', account_email: 'fixture@example.test',
    quota: { 'gemini-5h': bucket(0, 3), 'gemini-weekly': bucket(0.75, 120), '3p-5h': bucket(0.5, 2), '3p-weekly': bucket(1, 110) },
  }, { env, now });
  assert.doesNotMatch(JSON.stringify(published), /fixture@example/);
  const { value } = read();
  assert.equal(value.five_hour, value.pools[0].five_hour);
  assert.equal(value.seven_day, value.pools[0].seven_day);
  assert.deepEqual(value.pools.map(pool => [pool.label, pool.five_hour.used_percentage, pool.seven_day.used_percentage,
    pool.five_hour.resets_at, pool.seven_day.resets_at]), [
    ['Gemini', 100, 25, Math.floor(now / 1000) + 10800, Math.floor(now / 1000) + 432000],
    ['Claude/GPT', 50, 0, Math.floor(now / 1000) + 7200, Math.floor(now / 1000) + 396000],
  ]);
  assert.deepEqual(healthQuota({ runDir: dir, ...identity }).rateLimits, value);
  assert.equal(read({ identity: { ...identity, runId: 'different' } }), null);
  assert.deepEqual(accountQuota.readRecordedSamples({ env, sessionGroup: 'origin', now }), []);
  assert.equal(read({ now: now + 3 * 3_600_000 }).value.five_hour, undefined);
  await publishContextSample({ conversation_id: 'session' }, { env, now });
  assert.equal(read().value, null);
});

test('saved model IDs and observed display labels share the rotation policy entry', async t => {
  const { root } = fixture(t);
  const contexts = await loadRuntimeContexts();
  modelConfig.write(root, 'model', 'gemini-4-neon', { effort: 'high' });
  const defaults = readDefaultModels({ zylosDir: root, contexts });
  const context = contexts.agy;
  const facts = context.usageFacts({ model: { id: 'Gemini Neon (High)', effort: 'high' },
    context_window: { context_window_size: 1_048_576, used_percentage: 42 } });
  const options = { ...facts, context, runtime: 'agy', defaultModel: defaults.agy,
    launchConfig: { runtime: 'agy', mode: 'default' } };
  const config = { model_rotation_thresholds: { agy: { 'gemini-4-neon': 43 } } };
  assert.equal(defaults.agy, 'gemini-4-neon');
  assert.equal(facts.usedPercent, 42);
  assert.equal(modelThreshold(config, options), 43);
  assert.equal(modelThreshold(config, { ...options, model: 'Gemini 4 Carbon (High)' }), 20);
  assert.equal(context.usageFacts({ context_window: { context_window_size: 0 } }).contextWindow, null);
});

test('status line display names resolve to the model window and rotation threshold key', async () => {
  const { context } = await getRuntime('agy');
  const sample = context.usageFacts({ model: { id: 'Gemini Hydrogen (Medium)' } });
  assert.equal(context.contextWindowFor(sample.model), 1_048_576);
  assert.equal(context.thresholdKeys.key(sample.model), 'gemini-4-hydrogen');
  assert.equal(context.thresholdKeys.key('Gemini 4 Hydrogen (Medium)'), 'gemini-4-hydrogen');
  assert.equal(context.contextWindowFor('Gemini Helium (Medium)'), 1_048_576);
  assert.equal(context.thresholdKeys.key('Gemini Helium (Medium)'), 'gemini-helium');
});
