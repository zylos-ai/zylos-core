import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { effortAfterModelChange } from '../public/js/runtime-ui.js';
import { allNodes, createDocument } from './fixtures/workbench-dom.js';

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
const { modelDraftChanges, modelSaveConfirmation, renderDefaults } = await import('../public/js/wb/settings-defaults.js');

const preset = 'gemini-pro-orchestrator-neon';
const presetName = 'Orchestrator (Neon)';
const editor = { id: 'orchestrator-custom', threshold_model: preset, threshold_model_display_name: presetName,
  label: 'wb.config.customOrchestrator', current: { id: 'orchestrator-custom', selections: ['', ''], labels: [null, null] } };

test('AI engine settings show the shared threshold note only for the custom model', () => {
  const document = createDocument();
  const root = document.createElement('div');
  const metadata = { agy: {
    current_model: 'orchestrator-custom::', session_model: editor, combined_model_effort: true,
    models: [{ id: preset, display_name: presetName }], model_thresholds: { [preset]: 35 },
  } };
  const t = (key, params) => key === 'wb.settings.sharedThresholdPreset' ? `Shared with the ${params.model} preset` : key;
  const panel = renderDefaults(root, { document, instance: { default_runtime: 'agy' }, metadata, t });
  const note = 'Shared with the Orchestrator (Neon) preset';
  const noteNode = () => allNodes(root).find(node => node.textContent === note && !node.children.length);
  const visibleNote = noteNode();
  assert.equal(visibleNote?.hidden, false, 'custom model displays the shared threshold note');
  const threshold = allNodes(root).find(node => node.id === 'settings-threshold-agy');
  assert.ok(visibleNote.id);
  assert.equal(threshold.getAttribute('aria-describedby'), visibleNote.id);
  const select = allNodes(root).find(node => node.id === 'settings-model-agy');
  select.value = preset;
  select.dispatch('change');
  assert.notEqual(noteNode()?.hidden, false, 'preset selection hides the custom model note');
  assert.equal(threshold.getAttribute('aria-describedby'), null);
  panel.destroy();
});

test('threshold confirmation uses the shared preset display name without a loaded catalog', () => {
  const change = { runtime: 'agy', action: 'set-threshold', key: 'value', model: preset, value: 40 };
  const t = (key, params) => key === 'wb.settings.changeThreshold' ? `${params.model} threshold: ${params.value}%` : key;
  const metadata = { agy: { session_model: editor, models: [] } };
  assert.equal(modelSaveConfirmation([change], t, metadata),
    'wb.settings.confirmModels\nOrchestrator (Neon) threshold: 40%');
});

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
