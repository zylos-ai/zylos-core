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

const { createGroupConfig, renderGroupConfig } = await import('../public/js/wb/group-config.js');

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
          { id: 'neon', display_name: 'Gemini Neon' },
          { id: 'carbon', display_name: 'Gemini Carbon' },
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
    checkModel: async () => {},
    closeCustom: () => {},
    closeEditor: () => {},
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

test('engine switch waits for target model catalog, runtime-only override avoids unsolicited save, and custom editor enforces validSelections', () => {
  // 1. Switching from Follow global default to another supported engine while its meta is loading or failed keeps Save disabled.
  const loading = createFixture({ runtime: 'claude', defaultRuntime: 'claude', savedRuntimeMode: 'inherit' });
  const rtSelect = loading.findSelect('wb.term.runtime');
  rtSelect.value = 'codex';
  rtSelect.dispatch('change');
  assert.equal(loading.findCheckbox().checked, false);
  assert.equal(loading.findButton('wb.config.save').disabled, true);

  loading.state.meta.codex = { models: [], catalog_error: { code: 'command_failed' } };
  loading.render();
  assert.equal(loading.findButton('wb.config.save').disabled, true);

  // 2. Opening a saved runtime-only override after meta loads does not enable Save without a user edit.
  const legacyRtOnly = createFixture({
    runtime: 'claude',
    defaultRuntime: 'claude',
    savedRuntimeMode: 'override',
    savedRuntime: 'claude',
    savedModel: '',
    savedEffort: '',
    metaOverrides: {
      combined_model_effort: false,
      current_model: 'sonnet',
      current_effort: 'medium',
      models: [{ id: 'sonnet', display_name: 'Sonnet' }],
      efforts_by_model: { sonnet: ['low', 'medium', 'high'] },
    },
  });
  assert.equal(legacyRtOnly.findCheckbox().checked, false);
  assert.equal(legacyRtOnly.findButton('wb.config.save').disabled, true);
  const legacyEffort = legacyRtOnly.findSelect('wb.term.effort');
  legacyEffort.value = 'high';
  legacyEffort.dispatch('change');
  assert.equal(legacyRtOnly.findButton('wb.config.save').disabled, false);

  // 3. Global custom Orchestrator uses session_model.current and gates Save on validSelections().
  const customEditor = createFixture({
    runtime: 'agy',
    defaultRuntime: 'agy',
    savedRuntimeMode: 'inherit',
    metaOverrides: {
      current_model: 'raw-unstructured',
      current_effort: 'not_applicable',
      session_model: {
        id: 'orchestrator-custom',
        label: 'wb.config.customOrchestrator',
        effort: 'not_applicable',
        current: { id: 'orchestrator-custom', selections: ['planner-1', ''] },
      },
    },
  });
  assert.equal(customEditor.findSelect('wb.config.model').value, 'orchestrator-custom');
  // Unchecking Follow global while custom roles are still loading keeps Save disabled.
  const cb = customEditor.findCheckbox();
  cb.checked = false;
  cb.dispatch('change');
  assert.equal(customEditor.findButton('wb.config.save').disabled, true);

  // Once custom roles load and validate, Save enables and submits the nonempty global selections.
  customEditor.state.custom = {
    runtime: 'agy',
    roles: [
      { label: 'Planner', models: [{ variants: [{ id: 'planner-1', label: 'Planner 1' }] }] },
      { label: 'Executor', models: [{ variants: [{ id: 'exec-1', label: 'Exec 1' }] }] },
    ],
  };
  customEditor.render();
  assert.equal(customEditor.findButton('wb.config.save').disabled, false);
  customEditor.findButton('wb.config.save').dispatch('click');
  assert.deepEqual(customEditor.saved, [[
    { kind: 'model', runtime: 'agy', model: { id: 'orchestrator-custom', selections: ['planner-1', ''] }, effort: 'not_applicable' },
  ]]);

  // Checking Follow global default previews the global custom Orchestrator roles, not the saved session's roles.
  const customReset = createFixture({
    runtime: 'agy',
    defaultRuntime: 'agy',
    savedRuntimeMode: 'override',
    savedRuntime: 'agy',
    savedModel: 'orchestrator-custom',
    savedEffort: 'not_applicable',
    metaOverrides: {
      current_model: 'raw-unstructured',
      current_effort: 'not_applicable',
      session_model: {
        id: 'orchestrator-custom',
        label: 'wb.config.customOrchestrator',
        effort: 'not_applicable',
        current: { id: 'orchestrator-custom', selections: ['planner-global', ''] },
      },
    },
  });
  customReset.state.value.model.data.desired.custom = {
    id: 'orchestrator-custom',
    selections: ['planner-session', ''],
    labels: ['Session Planner', null],
  };
  customReset.state.custom = {
    runtime: 'agy',
    roles: [
      { label: 'Planner', models: [{ variants: [{ id: 'planner-global', label: 'Global Planner' }, { id: 'planner-session', label: 'Session Planner' }] }] },
      { label: 'Executor', models: [{ variants: [{ id: 'exec-1', label: 'Exec 1' }] }] },
    ],
  };
  customReset.render();
  assert.equal(customReset.findSelect('Planner').value, 'planner-session');
  const resetCb = customReset.findCheckbox();
  resetCb.checked = true;
  resetCb.dispatch('change');
  assert.equal(customReset.findSelect('Planner').value, 'planner-global');
});

test('createGroupConfig.save refreshes canonical detail on model save, unified reset, and partial save', async () => {
  const calls = [];
  let serverConfig = {
    runtime: { ok: true, data: { desired: { mode: 'inherit' }, resolved: { runtime: 'claude' }, running: { status: 'applied' } } },
    model: { ok: true, data: { runtime: 'claude', desired: { runtime: 'claude', mode: 'default' }, resolved: { runtime: 'claude', model: 'sonnet', effort: 'medium' }, running: { status: 'applied' } } },
    modelOverrides: [],
  };
  const request = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : null });
    if ((options.method ?? 'GET') === 'GET') return { config: structuredClone(serverConfig) };
    const body = JSON.parse(options.body);
    if (body.kind === 'model' && body.model === 'fail-second') {
      return { ok: false, error: { code: 'MODEL_CONFIG_INVALID', message: 'bad model' } };
    }
    if (body.kind === 'model') {
      serverConfig = {
        runtime: { ok: true, data: { desired: { mode: 'override', runtime: body.runtime }, resolved: { runtime: body.runtime, model: body.model, effort: body.effort }, running: { status: 'pending' } } },
        model: { ok: true, data: { runtime: body.runtime, desired: { runtime: body.runtime, mode: 'override', model: body.model, effort: body.effort }, resolved: { runtime: body.runtime, model: body.model, effort: body.effort }, running: { status: 'pending' } } },
        modelOverrides: [{ runtime: body.runtime, model: body.model, effort: body.effort }],
      };
      return { ok: true, data: serverConfig.model.data };
    }
    if (body.kind === 'runtime' && body.value === 'inherit') {
      serverConfig = {
        runtime: { ok: true, data: { desired: { mode: 'inherit' }, resolved: { runtime: 'claude', model: 'sonnet', effort: 'medium' }, running: { status: 'pending' } } },
        model: { ok: true, data: { runtime: 'claude', desired: { runtime: 'claude', mode: 'default' }, resolved: { runtime: 'claude', model: 'sonnet', effort: 'medium' }, running: { status: 'pending' } } },
        modelOverrides: [],
      };
      return { ok: true, data: serverConfig.runtime.data };
    }
    serverConfig.runtime = { ok: true, data: { desired: { mode: 'override', runtime: body.value }, resolved: { runtime: body.value }, running: { status: 'pending' } } };
    return { ok: true, data: serverConfig.runtime.data };
  };

  const controller = createGroupConfig({ key: 'chat:1', request });
  await controller.load();

  // Model save from follow-global pins runtime and refreshes canonical detail.
  await controller.save([{ kind: 'model', runtime: 'codex', model: 'gpt-5', effort: 'high' }]);
  assert.equal(controller.state.error, null);
  assert.deepEqual(controller.state.value.runtime.data.desired, { mode: 'override', runtime: 'codex' });
  assert.deepEqual(controller.state.value.modelOverrides, [{ runtime: 'codex', model: 'gpt-5', effort: 'high' }]);

  // Unified reset clears both tables and updates model resolved/running from canonical detail.
  await controller.save([{ kind: 'runtime', value: 'inherit' }]);
  assert.equal(controller.state.error, null);
  assert.deepEqual(controller.state.value.runtime.data.desired, { mode: 'inherit' });
  assert.deepEqual(controller.state.value.model.data.desired, { runtime: 'claude', mode: 'default' });
  assert.deepEqual(controller.state.value.model.data.resolved, { runtime: 'claude', model: 'sonnet', effort: 'medium' });
  assert.deepEqual(controller.state.value.modelOverrides, []);

  // Partial save (1st write succeeds, 2nd fails) keeps error and refreshes canonical detail for 1st write.
  await controller.save([
    { kind: 'runtime', value: 'codex' },
    { kind: 'model', runtime: 'codex', model: 'fail-second', effort: 'high' },
  ]);
  assert.ok(controller.state.error);
  assert.deepEqual(controller.state.value.runtime.data.desired, { mode: 'override', runtime: 'codex' });
});
