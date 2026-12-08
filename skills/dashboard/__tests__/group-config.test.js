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

function createFixture({
  runtime = 'agy',
  defaultRuntime = runtime,
  savedRuntimeMode = 'inherit',
  savedRuntime = runtime,
  savedModel = '',
  savedEffort = '',
  metaOverrides = {},
  extraMeta = {},
} = {}) {
  const document = createDocument();
  const root = document.createElement('div');
  const saved = [];
  const state = {
    value: {
      runtime: {
        ok: true,
        data: {
          desired: savedRuntimeMode === 'override'
            ? { mode: 'override', runtime: savedRuntime }
            : { mode: 'inherit' },
          resolved: { runtime: savedRuntimeMode === 'override' ? savedRuntime : defaultRuntime },
        },
      },
      model: {
        ok: true,
        data: {
          runtime: savedRuntimeMode === 'override' ? savedRuntime : defaultRuntime,
          desired: savedModel
            ? { mode: 'override', runtime: savedRuntimeMode === 'override' ? savedRuntime : defaultRuntime, model: savedModel, effort: savedEffort }
            : { mode: 'default', runtime: savedRuntimeMode === 'override' ? savedRuntime : defaultRuntime },
        },
      },
      modelOverrides: savedModel
        ? [{ runtime: savedRuntimeMode === 'override' ? savedRuntime : defaultRuntime, model: savedModel, effort: savedEffort }]
        : [],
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
      ...extraMeta,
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
    renderGroupConfig(root, controller, { document, defaultRuntime, onSave: controller.save });
  };
  render();
  const findCheckbox = () => allNodes(root).find(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  const findSelect = ariaLabel => allNodes(root).find(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === ariaLabel);
  const findButton = text => allNodes(root).find(n => n.tagName === 'BUTTON' && n.textContent === text);
  return { root, state, saved, findCheckbox, findSelect, findButton, render };
}

test('single follow-global checkbox displays concrete defaults, unchecks on effort edit without auto-revert, and saves atomic edits', () => {
  const f = createFixture();
  const follow = f.findCheckbox();
  const runtime = f.findSelect('wb.term.runtime');
  const model = f.findSelect('wb.config.model');
  const effort = f.findSelect('wb.term.effort');
  const save = f.findButton('wb.config.save');

  assert.equal(follow.checked, true);
  assert.equal(runtime.value, 'agy');
  assert.equal(runtime.children.some(opt => opt.value === 'inherit'), false);
  assert.equal(model.value, 'neon');
  assert.equal(model.children.some(opt => opt.value === ''), false);
  assert.equal(effort.disabled, false);
  assert.equal(effort.value, 'xhigh');
  assert.equal(save.disabled, true);

  // Editing effort leaves follow-global and saves a single atomic model edit (core pins runtime).
  effort.value = 'medium';
  effort.dispatch('change');
  assert.equal(follow.checked, false);
  assert.equal(save.disabled, false);
  save.dispatch('click');
  assert.deepEqual(f.saved, [[
    { kind: 'model', runtime: 'agy', model: 'neon', effort: 'medium' },
  ]]);

  // Changing effort back to the default value does NOT auto-revert to follow-global.
  effort.value = 'xhigh';
  effort.dispatch('change');
  assert.equal(follow.checked, false);
  assert.equal(save.disabled, false);

  // Re-checking the single top checkbox is the only path back to follow-global.
  follow.checked = true;
  follow.dispatch('change');
  assert.equal(f.findCheckbox().checked, true);
  assert.equal(f.findButton('wb.config.save').disabled, true);
});

test('custom and legacy mixed overrides reset cleanly through the single follow-global checkbox', () => {
  // Legacy mixed row: runtime is inherit, model override is present.
  const f = createFixture({
    runtime: 'claude',
    defaultRuntime: 'claude',
    savedRuntimeMode: 'inherit',
    savedModel: 'sonnet',
    savedEffort: 'medium',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'opus',
      current_effort: 'high',
      models: [{ id: 'opus', display_name: 'Opus' }, { id: 'sonnet', display_name: 'Sonnet' }],
      efforts_by_model: { opus: ['low', 'medium', 'high'], sonnet: ['low', 'medium', 'high'] },
      model_thresholds: { opus: 70, sonnet: 70 },
    },
  });

  // Displays as custom (unchecked), showing saved model/effort.
  const follow = f.findCheckbox();
  assert.equal(follow.checked, false);
  assert.equal(f.findSelect('wb.config.model').value, 'sonnet');
  assert.equal(f.findSelect('wb.term.effort').value, 'medium');
  assert.equal(f.findButton('wb.config.save').disabled, true);

  // Checking follow-global previews global defaults and saves a single unified runtime inherit reset.
  follow.checked = true;
  follow.dispatch('change');
  assert.equal(f.findCheckbox().checked, true);
  assert.equal(f.findSelect('wb.config.model').value, 'opus');
  assert.equal(f.findSelect('wb.term.effort').value, 'high');
  const save = f.findButton('wb.config.save');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  assert.deepEqual(f.saved, [[{ kind: 'runtime', value: 'inherit' }]]);
});

test('non-strict custom default model is selectable and explicit empty-effort models hide effort', () => {
  const custom = createFixture({
    runtime: 'claude',
    defaultRuntime: 'claude',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'claude-custom-1',
      current_effort: 'medium',
      models: [{ id: 'sonnet', display_name: 'Sonnet' }, { id: 'haiku', display_name: 'Haiku' }],
      efforts_by_model: { '*': ['low', 'medium', 'high'], haiku: [] },
      model_thresholds: { 'claude-custom-1': 70 },
    },
  });

  assert.equal(custom.findSelect('wb.config.model').value, 'claude-custom-1');
  const effort = custom.findSelect('wb.term.effort');
  assert.equal(effort.disabled, false);
  assert.equal(effort.value, 'medium');
  effort.value = 'high';
  effort.dispatch('change');
  custom.findButton('wb.config.save').dispatch('click');
  assert.deepEqual(custom.saved, [[
    { kind: 'model', runtime: 'claude', model: 'claude-custom-1', effort: 'high' },
  ]]);

  // Explicit empty effort list (e.g. Haiku) hides and disables effort field.
  const haiku = createFixture({
    runtime: 'claude',
    defaultRuntime: 'claude',
    metaOverrides: {
      combined_model_effort: false,
      catalog_strict: false,
      current_model: 'haiku',
      current_effort: null,
      models: [{ id: 'sonnet', display_name: 'Sonnet' }, { id: 'haiku', display_name: 'Haiku' }],
      efforts_by_model: { sonnet: ['low', 'medium', 'high'], haiku: [] },
      model_thresholds: { haiku: 70 },
    },
  });
  const haikuEffort = haiku.findSelect('wb.term.effort');
  assert.equal(haikuEffort.disabled, true);
  assert.equal(haikuEffort.parentNode.parentNode.hidden, true);
});
