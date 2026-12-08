import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createDocument, allNodes } from './fixtures/workbench-dom.js';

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

const { renderGroupConfig } = await import('../public/js/wb/group-config.js');

function createFixture({ runtime = 'agy', savedModel = '', savedEffort = '', metaOverrides = {} } = {}) {
  const document = createDocument();
  const root = document.createElement('div');
  const saved = [];
  const state = {
    value: {
      runtime: { ok: true, data: { desired: { runtime: 'inherit' }, resolved: { runtime } } },
      model: {
        ok: true,
        data: {
          runtime,
          desired: savedModel
            ? { mode: 'override', runtime, model: savedModel, effort: savedEffort }
            : { mode: 'inherit', runtime },
        },
      },
      modelOverrides: [],
    },
    meta: {
      [runtime]: {
        combined_model_effort: true,
        current_model: 'neon',
        current_effort: 'xhigh',
        models: [
          { id: 'neon', display_name: 'Gemini 4 Neon' },
          { id: 'carbon', display_name: 'Gemini 4 Carbon' },
          { id: 'orchestrator', display_name: 'Orchestrator' },
        ],
        efforts_by_model: {
          neon: ['medium', 'high', 'xhigh'],
          carbon: ['medium', 'high', 'xhigh'],
          orchestrator: [],
        },
        model_thresholds: { neon: 70, carbon: 70, orchestrator: 70 },
        ...metaOverrides,
      },
    },
    draft: {},
    busy: false,
    result: '',
    restartResult: '',
    error: null,
  };
  const controller = {
    key: 'dashboard:test',
    state,
    loadMeta: async () => state.meta[runtime],
    loadThreshold: async () => {},
    loadCustom: async () => {},
    closeCustom: () => {},
    redraw: () => render(),
    save: async edits => { saved.push(edits); },
  };
  const render = () => {
    root.replaceChildren();
    renderGroupConfig(root, controller, { document, defaultRuntime: runtime, onSave: controller.save });
  };
  render();
  const findSelect = ariaLabel => allNodes(root).find(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === ariaLabel);
  const findButton = text => allNodes(root).find(n => n.tagName === 'BUTTON' && n.textContent === text);
  return { root, state, saved, findSelect, findButton, render };
}

test('follow-global default keeps effort enabled, promotes model+effort for direct save, clears promotion on explicit model change, and restores inherit on default effort', () => {
  const f = createFixture();
  const model = f.findSelect('wb.config.model');
  const effort = f.findSelect('wb.term.effort');
  const save = f.findButton('wb.config.save');

  assert.equal(model.value, '');
  assert.equal(model.children[0].textContent, 'wb.config.followGlobal · Gemini 4 Neon');
  assert.equal(effort.disabled, false);
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, true);

  // Picking another effort promotes effective model + effort and saves the pair directly.
  effort.value = 'medium';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');
  assert.equal(effort.value, 'medium');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  assert.deepEqual(f.saved, [[
    { kind: 'model', runtime: 'agy', model: 'neon', effort: 'medium' },
  ]]);

  // Returning to the inherited default effort restores follow-global default and disables Save.
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, '');
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, true);

  // Changing model while auto-promoted clears the promotion flag so returning to default effort stays locked.
  effort.value = 'medium';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');
  model.value = 'carbon';
  model.dispatch('change');
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, 'carbon');
  assert.equal(save.disabled, false);

  // Explicitly picking the default model from inherit also keeps it pinned when returning to default effort.
  model.value = '';
  model.dispatch('change');
  model.value = 'neon';
  model.dispatch('change');
  effort.value = 'medium';
  effort.dispatch('change');
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');
  assert.equal(save.disabled, false);
});

test('saved override switching to inherit, adjusting effort, and returning to default effort saves reset: true', () => {
  const f = createFixture({ savedModel: 'neon', savedEffort: 'medium' });
  const model = f.findSelect('wb.config.model');
  const effort = f.findSelect('wb.term.effort');
  const save = f.findButton('wb.config.save');

  model.value = '';
  model.dispatch('change');
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, false);

  effort.value = 'high';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');

  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, '');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  assert.deepEqual(f.saved, [[
    { kind: 'model', runtime: 'agy', reset: true },
  ]]);
});

test('non-strict catalog promotes custom default model and hides effort only on explicit empty effort list', () => {
  const custom = createFixture({
    runtime: 'claude',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'claude-custom-1',
      current_effort: 'medium',
      models: [{ id: 'sonnet', display_name: 'Sonnet' }],
      efforts_by_model: { sonnet: ['low', 'medium', 'high'], '*': ['low', 'medium', 'high'] },
      model_thresholds: { 'claude-custom-1': 70, sonnet: 70 },
    },
  });
  const model = custom.findSelect('wb.config.model');
  const effort = custom.findSelect('wb.term.effort');
  const save = custom.findButton('wb.config.save');
  assert.equal(effort.disabled, false);
  assert.equal(effort.parentNode.parentNode.hidden, false);
  assert.equal(effort.value, 'medium');
  effort.value = 'high';
  effort.dispatch('change');
  assert.equal(model.value, 'claude-custom-1');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  assert.deepEqual(custom.saved, [[
    { kind: 'model', runtime: 'claude', model: 'claude-custom-1', effort: 'high' },
  ]]);

  const noEffortModel = createFixture({
    runtime: 'claude',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'haiku',
      current_effort: '',
      models: [{ id: 'haiku', display_name: 'Haiku' }, { id: 'sonnet', display_name: 'Sonnet' }],
      efforts_by_model: { haiku: [], sonnet: ['low', 'medium', 'high'], '*': ['low', 'medium', 'high'] },
    },
  });
  const haikuEffort = noEffortModel.findSelect('wb.term.effort');
  assert.equal(haikuEffort.parentNode.parentNode.hidden, true);
  assert.equal(haikuEffort.disabled, true);

  const missingMeta = createFixture({
    runtime: 'claude',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'sonnet',
      current_effort: 'medium',
      models: [{ id: 'sonnet', display_name: 'Sonnet' }],
      efforts_by_model: undefined,
    },
  });
  const fallbackEffort = missingMeta.findSelect('wb.term.effort');
  assert.equal(fallbackEffort.parentNode.parentNode.hidden, false);
  assert.equal(fallbackEffort.disabled, false);
  assert.equal(fallbackEffort.value, 'medium');
});

test('follow-global default hides effort field when combined-catalog default model has no efforts', () => {
  const f = createFixture({
    metaOverrides: { current_model: 'orchestrator', current_effort: '' },
  });
  const effort = f.findSelect('wb.term.effort');
  const effortField = effort.parentNode.parentNode;
  assert.equal(effortField.hidden, true);
});
