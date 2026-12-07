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

function createFixture({ savedModel = '', savedEffort = '', metaOverrides = {} } = {}) {
  const document = createDocument();
  const root = document.createElement('div');
  const saved = [];
  const state = {
    value: {
      runtime: { ok: true, data: { desired: { runtime: 'inherit' }, resolved: { runtime: 'agy' } } },
      model: {
        ok: true,
        data: {
          runtime: 'agy',
          desired: savedModel
            ? { mode: 'override', runtime: 'agy', model: savedModel, effort: savedEffort }
            : { mode: 'inherit', runtime: 'agy' },
        },
      },
      modelOverrides: [],
    },
    meta: {
      agy: {
        combined_model_effort: true,
        current_model: 'neon',
        current_effort: 'xhigh',
        models: [
          { id: 'neon', display_name: 'Gemini 4 Neon' },
          { id: 'orchestrator', display_name: 'Orchestrator' },
        ],
        efforts_by_model: {
          neon: ['medium', 'high', 'xhigh'],
          orchestrator: [],
        },
        model_thresholds: { neon: 70, orchestrator: 70 },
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
    loadMeta: async () => state.meta.agy,
    loadThreshold: async () => {},
    loadCustom: async () => {},
    closeCustom: () => {},
    redraw: () => render(),
    save: async edits => { saved.push(edits); },
  };
  const render = () => {
    root.replaceChildren();
    renderGroupConfig(root, controller, { document, defaultRuntime: 'agy', onSave: controller.save });
  };
  render();
  const findSelect = ariaLabel => allNodes(root).find(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === ariaLabel);
  const findButton = text => allNodes(root).find(n => n.tagName === 'BUTTON' && n.textContent === text);
  return { root, state, saved, findSelect, findButton, render };
}

test('follow-global default keeps effort enabled, promotes model+effort, and restores inherit on default effort', () => {
  const f = createFixture();
  const model = f.findSelect('wb.config.model');
  const effort = f.findSelect('wb.term.effort');
  const save = f.findButton('wb.config.save');

  assert.equal(model.value, '');
  assert.equal(model.children[0].textContent, 'wb.config.followGlobal · Gemini 4 Neon');
  assert.equal(effort.disabled, false);
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, true);

  // Picking another effort promotes effective model + effort and enables Save.
  effort.value = 'medium';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');
  assert.equal(effort.value, 'medium');
  assert.equal(save.disabled, false);

  // Returning to the inherited default effort restores follow-global default and disables Save.
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, '');
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, true);

  // Explicitly picking the model keeps it pinned even when returning to the default effort.
  model.value = 'neon';
  model.dispatch('change');
  assert.equal(model.value, 'neon');
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, false);

  effort.value = 'medium';
  effort.dispatch('change');
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(model.value, 'neon');
  assert.equal(save.disabled, false);

  effort.value = 'medium';
  effort.dispatch('change');
  save.dispatch('click');
  assert.deepEqual(f.saved, [[
    { kind: 'model', runtime: 'agy', model: 'neon', effort: 'medium' },
  ]]);
});

test('follow-global default hides effort field when default model has no efforts', () => {
  const f = createFixture({
    metaOverrides: { current_model: 'orchestrator', current_effort: '' },
  });
  const effort = f.findSelect('wb.term.effort');
  const effortField = effort.parentNode.parentNode;
  assert.equal(effortField.hidden, true);
});
