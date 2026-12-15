import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { effortAfterModelChange } from '../public/js/runtime-ui.js';

const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) {
      return next(sourceDescriptors, context);
    }
    return next(specifier, context);
  },
});
const { modelDraftChanges } = await import('../public/js/wb/settings-defaults.js');

test('saving a custom Orchestrator threshold targets the shared Neon model', () => {
  const model = 'orchestrator-custom';
  const thresholdModel = 'gemini-pro-orchestrator-neon';
  const selections = ['gemini-4-neon-medium', 'gemini-4-hydrogen-medium'];
  const metadata = { agy: {
    current_model: thresholdModel,
    session_model: { id: model, threshold_model: thresholdModel, current: null },
    model_thresholds: { [thresholdModel]: 35 },
  } };
  const switchModel = { runtime: 'agy', action: 'switch-model', key: 'model', value: { id: model, selections } };
  const setThreshold = { runtime: 'agy', action: 'set-threshold', key: 'value', model: thresholdModel, value: 40 };

  assert.deepEqual(modelDraftChanges(metadata, { agy: { model, selections, threshold: 40 } }),
    [switchModel, setThreshold]);
  assert.deepEqual(modelDraftChanges(metadata, { agy: { model, selections, threshold: 35 } }),
    [switchModel]);
});

test('changing models retains a compatible effort and restores the saved effort when returning', () => {
  const saved = ['low', 'medium', 'high', 'xhigh'];
  const alternate = ['low', 'medium', 'high'];
  const cleared = effortAfterModelChange(alternate, 'xhigh');
  assert.equal(cleared, '');
  assert.equal(effortAfterModelChange(saved, cleared, 'xhigh'), 'xhigh');
  assert.equal(effortAfterModelChange(saved, 'low', 'xhigh'), 'low');
});
