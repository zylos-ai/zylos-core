import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createDocument, allNodes, deferred, tick } from './fixtures/workbench-dom.js';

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
const { draftConfigValue, launchConfigFromChanges } = await import('../public/js/wb/launch-config.js');

function createFixture({
  runtime = 'agy',
  defaultRuntime = runtime,
  savedRuntimeMode = 'inherit',
  savedRuntime = runtime,
  savedModel = '',
  savedEffort = '',
  metaOverrides = {},
  extraMeta = {},
  key = 'dashboard:test',
  renderOptions = {},
  credential,
  credentials,
  credentialError,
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
      ...(credential !== undefined ? { credential } : {}),
      ...(credentialError !== undefined ? { credentialError } : {}),
    },
    ...(credentials !== undefined ? { credentials } : {}),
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
    key,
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
    renderGroupConfig(root, controller, { document, defaultRuntime, onSave: controller.save, ...renderOptions });
  };
  render();
  const findCheckbox = () => allNodes(root).find(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  const findSelect = ariaLabel => allNodes(root).find(n => n.tagName === 'SELECT' && n.getAttribute('aria-label') === ariaLabel);
  const findButton = text => allNodes(root).find(n => n.tagName === 'BUTTON' && n.textContent === text);
  const notes = () => allNodes(root).filter(n => n.tagName === 'P').map(n => n.textContent);
  return { root, state, saved, findCheckbox, findSelect, findButton, notes, render };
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

// Saved default model check (#2288): the real controller and editor, with only the HTTP layer stubbed.
const agyDefaults = {
  runtime: 'agy', combined_model_effort: true, current_model: 'neon', current_effort: 'xhigh',
  models: [{ id: 'neon', display_name: 'Gemini Neon' }, { id: 'carbon', display_name: 'Gemini Carbon' }],
  efforts_by_model: { neon: ['medium', 'high', 'xhigh'], carbon: ['medium', 'high', 'xhigh'] },
  model_thresholds: { neon: 70, carbon: 70 },
};
const codexDefaults = {
  runtime: 'codex', current_model: 'gpt-old', current_effort: 'high',
  models: [{ id: 'gpt-new', display_name: 'GPT New' }], efforts_by_model: { 'gpt-new': ['low', 'medium', 'high'] },
  model_thresholds: { 'gpt-new': 70 },
};
const checkResult = (available, catalog_error) => ({ model_check: { available, ...(catalog_error && { catalog_error }) } });

// Saved group configuration as the group detail returns it. pinned: a runtime override; model: an override model.
// modelReadFailed: the group's model read failed; overridesRead: the separate override list was still read.
function savedConfig({ runtime = 'agy', pinned = false, model = '', effort = '', modelReadFailed = false, overridesRead = false } = {}) {
  return {
    runtime: { ok: true, data: { desired: pinned ? { mode: 'override', runtime } : { mode: 'inherit' }, resolved: { runtime } } },
    model: modelReadFailed ? { ok: false, error: { code: 'read_failed' } }
      : { ok: true, data: { runtime, desired: model ? { mode: 'override', runtime, model, effort } : { mode: 'default', runtime } } },
    ...((!modelReadFailed || overridesRead) && { modelOverrides: model ? [{ runtime, model, effort }] : [] }),
  };
}

function liveEditor({ config, defaultRuntime = 'agy', meta = { agy: agyDefaults, codex: codexDefaults }, onMeta, onCheck,
  onSave = () => ({ ok: true, data: {} }), detail = () => ({ config }) }) {
  const document = createDocument();
  const root = document.createElement('div');
  const checks = [], metaReads = [];
  const t = (key, params) => params?.config == null ? key : `${key}: ${params.config}`;
  const request = async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url, 'https://fixture.invalid');
    if (searchParams.has('check_model')) {
      const pair = [searchParams.get('runtime'), searchParams.get('check_model'), searchParams.get('check_effort')];
      checks.push(pair);
      return onCheck(pair, checks.length);
    }
    if (pathname === '/api/instance/runtime-options') {
      const runtime = searchParams.get('runtime');
      metaReads.push(runtime);
      return onMeta ? onMeta(runtime, metaReads.length) : structuredClone(meta[runtime]);
    }
    if (options.method === 'PUT') return onSave(JSON.parse(options.body));
    if (pathname === '/api/groups/dashboard%3Atest') return detail();
    throw new Error('unexpected request ' + url);
  };
  let controller;
  const render = () => {
    root.replaceChildren();
    renderGroupConfig(root, controller, { document, t, defaultRuntime });
  };
  controller = createGroupConfig({ key: 'dashboard:test', request, t, onChange: render });
  controller.state.value = config;
  render();
  const texts = () => allNodes(root).filter(node => !node.hidden && !node.children.length).map(node => node.textContent);
  const shows = prefix => texts().some(text => text.startsWith(prefix));
  const button = text => allNodes(root).find(node => node.tagName === 'BUTTON' && node.textContent === text);
  const selectNode = label => allNodes(root).find(node => node.tagName === 'SELECT' && node.getAttribute('aria-label') === label);
  const checkbox = () => allNodes(root).find(node => node.tagName === 'INPUT' && node.type === 'checkbox');
  return { root, controller, checks, metaReads, texts, shows, button, selectNode, checkbox, render };
}

test('a group following an unavailable default warns once with the AI settings text; an available default stays silent', async () => {
  const f = liveEditor({ config: savedConfig(), onCheck: () => checkResult(false) });
  await tick();
  assert.deepEqual(f.checks, [['agy', 'neon', 'xhigh']]);
  assert.ok(f.texts().includes('wb.config.defaultNotOffered: Gemini Neon · xhigh'));
  assert.equal(f.shows('wb.config.modelNotOffered'), false, 'the override text would point at this group');
  f.render();
  await tick();
  assert.equal(f.checks.length, 1, 'redraws reuse the check');

  for (const result of [checkResult(true), checkResult(null)]) {
    const quiet = liveEditor({ config: savedConfig(), onCheck: () => result });
    await tick();
    assert.equal(quiet.checks.length, 1);
    assert.equal(quiet.shows('wb.config.defaultNotOffered'), false);
    assert.equal(quiet.button('wb.catalog.retry'), undefined, 'a result without an error offers no Retry');
  }
});

test('a pinned runtime with its default model checks that runtime default; an override model keeps the override text', async () => {
  const pinned = liveEditor({ config: savedConfig({ runtime: 'codex', pinned: true }), onCheck: () => checkResult(false) });
  await tick();
  assert.deepEqual(pinned.checks, [['codex', 'gpt-old', 'high']]);
  assert.ok(pinned.texts().includes('wb.config.defaultNotOffered: gpt-old · high'));

  const override = liveEditor({ config: savedConfig({ model: 'carbon', effort: 'high' }), onCheck: () => checkResult(false) });
  await tick();
  assert.deepEqual(override.checks, [['agy', 'carbon', 'high']]);
  assert.ok(override.texts().includes('wb.config.modelNotOffered: Gemini Carbon · high'));
  assert.equal(override.shows('wb.config.defaultNotOffered'), false);
});

test('a custom session default is checked with the raw saved value and shown with the editor label', async () => {
  const custom = { ...agyDefaults, current_model: 'orchestrator-custom::a::b', current_effort: null,
    session_model: { id: 'orchestrator-custom', label: 'wb.config.customOrchestrator', effort: 'not_applicable',
      current: { id: 'orchestrator-custom', selections: ['a', 'b'], labels: [null, null] } } };
  const f = liveEditor({ config: savedConfig(), meta: { agy: custom }, onCheck: () => checkResult(false) });
  await tick();
  assert.deepEqual(f.checks, [['agy', 'orchestrator-custom::a::b', 'not_applicable']]);
  assert.ok(f.texts().includes('wb.config.defaultNotOffered: wb.config.customOrchestrator'));
});

test('only the saved configuration is checked: draft edits send no check and an unreadable model sends none', async () => {
  const f = liveEditor({ config: savedConfig(), onCheck: () => checkResult(false) });
  await tick();
  const runtime = f.selectNode('wb.term.runtime');
  runtime.value = 'codex';
  runtime.dispatch('change');
  await tick();
  assert.deepEqual(f.checks, [['agy', 'neon', 'xhigh']], 'a draft runtime is not the saved one');
  assert.equal(f.shows('wb.config.defaultNotOffered'), false);

  // Saved override, draft ticks "follow default": the saved override is still what is checked.
  const override = liveEditor({ config: savedConfig({ model: 'carbon', effort: 'high' }), onCheck: () => checkResult(false) });
  await tick();
  const follow = override.checkbox();
  follow.checked = true;
  follow.dispatch('change');
  await tick();
  assert.deepEqual(override.checks, [['agy', 'carbon', 'high']]);
  assert.equal(override.shows('wb.config.defaultNotOffered'), false);

  for (const overridesRead of [false, true]) {
    const unreadable = liveEditor({ config: savedConfig({ modelReadFailed: true, overridesRead }), onCheck: () => checkResult(false) });
    await tick();
    assert.deepEqual(unreadable.checks, [], `override list ${overridesRead ? 'read' : 'missing'}`);
    assert.equal(unreadable.shows('wb.config.defaultNotOffered'), false);
  }
});

test('a failed default check offers Retry, and one click sends exactly one check', async () => {
  const f = liveEditor({ config: savedConfig(),
    onCheck: (_, n) => n === 1 ? checkResult(null, { code: 'command_failed' }) : checkResult(false) });
  await tick();
  assert.equal(f.checks.length, 1);
  const retry = f.button('wb.catalog.retry');
  assert.ok(retry, 'the failed check shows its Retry');
  retry.dispatch('click');
  await tick();
  assert.deepEqual(f.checks, [['agy', 'neon', 'xhigh'], ['agy', 'neon', 'xhigh']]);
  assert.ok(f.texts().includes('wb.config.defaultNotOffered: Gemini Neon · xhigh'));
});

test('catalog Retry checks the reloaded default exactly once, even when the reload names another default', async () => {
  // The catalog and the check both failed; meanwhile the default changed on the AI settings page.
  for (const [reloaded, expected] of [[agyDefaults, ['agy', 'neon', 'xhigh']],
    [{ ...agyDefaults, current_model: 'carbon', current_effort: 'high' }, ['agy', 'carbon', 'high']]]) {
    const reload = deferred();
    const f = liveEditor({ config: savedConfig(),
      onMeta: (runtime, n) => n === 1 ? { ...structuredClone(agyDefaults), models: [], catalog_error: { code: 'command_failed' } } : reload.promise,
      onCheck: (_, n) => n === 1 ? checkResult(null, { code: 'command_failed' }) : checkResult(false) });
    await tick();
    assert.equal(f.checks.length, 1);
    f.button('wb.catalog.retry').dispatch('click');
    await tick();
    assert.equal(f.checks.length, 1, 'the default is unknown until the catalog reloads');
    reload.resolve(structuredClone(reloaded));
    await tick();
    assert.deepEqual(f.checks.slice(1), [expected], 'one check, for the reloaded default');
    assert.equal(f.metaReads.length, 2);
    const listed = reloaded.models.find(item => item.id === expected[1]).display_name;
    assert.ok(f.texts().includes(`wb.config.defaultNotOffered: ${listed} · ${expected[2]}`));
  }

  // The catalog read itself failed, so the default is unknown: nothing is checked until it recovers.
  let fail = true;
  const g = liveEditor({ config: savedConfig(),
    onMeta: () => { if (fail) throw new Error('offline'); return structuredClone(agyDefaults); },
    onCheck: () => checkResult(false) });
  await tick();
  assert.deepEqual(g.checks, []);
  fail = false;
  g.button('wb.catalog.retry').dispatch('click');
  await tick();
  assert.deepEqual(g.checks, [['agy', 'neon', 'xhigh']]);
});

test('saving an override group to follow the default drops the late override reply and checks the default', async () => {
  const late = deferred();
  let config = savedConfig({ model: 'carbon', effort: 'high' });
  const f = liveEditor({ config,
    onCheck: (_, n) => n === 1 ? late.promise : checkResult(false),
    onSave: () => { config = savedConfig(); return { ok: true, data: { desired: { mode: 'inherit' }, resolved: { runtime: 'agy' } } }; },
    detail: () => ({ config }) });
  await tick();
  assert.deepEqual(f.checks, [['agy', 'carbon', 'high']]);
  await f.controller.save([{ kind: 'runtime', value: 'inherit' }]);
  await tick();
  assert.deepEqual(f.checks, [['agy', 'carbon', 'high'], ['agy', 'neon', 'xhigh']]);
  late.resolve(checkResult(false));
  await tick();
  assert.equal(f.shows('wb.config.modelNotOffered'), false, 'the earlier override reply is dropped');
  assert.ok(f.texts().includes('wb.config.defaultNotOffered: Gemini Neon · xhigh'));
});

test('a new conversation keeps an engine chosen alone, so its model and effort follow that engine\'s defaults', () => {
  const codex = { combined_model_effort: false, current_model: 'gpt-5', current_effort: 'medium',
    models: [{ id: 'gpt-5', display_name: 'GPT-5' }, { id: 'gpt-5-mini', display_name: 'GPT-5 mini' }],
    efforts_by_model: { 'gpt-5': ['low', 'medium', 'high'], 'gpt-5-mini': ['low', 'medium', 'high'] },
    model_thresholds: { 'gpt-5': 70, 'gpt-5-mini': 70 } };
  const choose = (pinModel, pick = () => {}) => {
    const f = createFixture({ runtime: 'claude', key: null, extraMeta: { codex },
      renderOptions: { saveLabel: 'chat.launch.apply', ...(pinModel ? {} : { pinModel: false }) } });
    // The editor reads a new conversation's selection the way conversation-config.js hands it over.
    f.state.value = draftConfigValue(null, { defaultRuntime: 'claude' });
    f.render();
    const engine = f.findSelect('wb.term.runtime');
    engine.value = 'codex';
    engine.dispatch('change');
    f.render();
    assert.equal(f.findSelect('wb.config.model').value, 'gpt-5');
    pick(f);
    f.findButton('chat.launch.apply').dispatch('click');
    assert.equal(f.saved.length, 1);
    return launchConfigFromChanges(null, f.saved[0]);
  };
  assert.deepEqual(choose(false), { runtime: 'codex' });
  // A started group pins the pair it shows when it leaves the global defaults.
  assert.deepEqual(choose(true), { runtime: 'codex', model: 'gpt-5', effort: 'medium' });
  // A model picked on top of the engine is kept as the pair.
  assert.deepEqual(choose(false, f => {
    const model = f.findSelect('wb.config.model');
    model.value = 'gpt-5-mini';
    model.dispatch('change');
    f.render();
  }), { runtime: 'codex', model: 'gpt-5-mini', effort: 'medium' });
});

// The engine credential row of the AI configuration editor.
const CRED = 'abcdefghijkl';
const OTHER = 'mnopqrstuvwx';
const claudeCreds = [
  { id: CRED, runtime: 'claude', name: 'Team', kind: 'api-key', isDefault: false },
  { id: 'zyxwvutsrqpo', runtime: 'codex', name: 'Codex key', kind: 'api-key', isDefault: true },
];
const credentialRead = (configured, { running = null, resolved } = {}) => ({
  configured,
  resolved: resolved ?? (configured ? { id: configured, source: configured === 'builtin' ? 'builtin' : 'group' } : { id: 'builtin', source: 'builtin' }),
  running,
  options: [],
});
const credentialFixture = options => createFixture({ runtime: 'claude', defaultRuntime: 'claude', ...options });
const choose = (f, value) => {
  const node = f.findSelect('wb.cred.setting');
  node.value = value;
  node.dispatch('change');
  f.render();
};

test('an engine with only its own login shows no credential row', () => {
  for (const credentials of [[], [{ id: 'zyxwvutsrqpo', runtime: 'codex', name: 'Codex key', kind: 'api-key', isDefault: true }], undefined]) {
    const f = credentialFixture({ credential: credentialRead(null), credentials });
    assert.equal(f.findSelect('wb.cred.setting'), undefined, JSON.stringify(credentials));
    assert.equal(f.notes().includes('wb.cred.saveEngineFirst'), false);
  }
});

test('a listed credential can be chosen and saved as the group credential of its engine', () => {
  const f = credentialFixture({ credential: credentialRead(null), credentials: claudeCreds });
  const row = f.findSelect('wb.cred.setting');
  assert.equal(row.value, '');
  // Following the default, the engine's own login, and this engine's credentials only.
  assert.deepEqual(row.children.map(option => [option.value, option.textContent]),
    [['', 'wb.cred.follow'], ['builtin', 'wb.cred.builtin'], [CRED, 'Team']]);
  assert.equal(f.findButton('wb.config.save').disabled, true);
  choose(f, CRED);
  assert.equal(f.findSelect('wb.cred.setting').value, CRED);
  f.findButton('wb.config.save').dispatch('click');
  assert.deepEqual(f.saved, [[{ kind: 'credential', runtime: 'claude', credentialId: CRED }]]);
});

test('following the default saves null, and the engine\'s own login stays a choice of its own', () => {
  const chosen = credentialFixture({ credential: credentialRead(CRED), credentials: claudeCreds });
  assert.equal(chosen.findSelect('wb.cred.setting').value, CRED);
  choose(chosen, '');
  chosen.findButton('wb.config.save').dispatch('click');
  assert.deepEqual(chosen.saved, [[{ kind: 'credential', runtime: 'claude', credentialId: null }]]);

  const builtin = credentialFixture({ credential: credentialRead('builtin'), credentials: claudeCreds });
  assert.equal(builtin.findSelect('wb.cred.setting').value, 'builtin');
  assert.equal(builtin.findButton('wb.config.save').disabled, true);
  choose(builtin, '');
  builtin.findButton('wb.config.save').dispatch('click');
  assert.deepEqual(builtin.saved, [[{ kind: 'credential', runtime: 'claude', credentialId: null }]]);
});

// Guards the saved setting: an unlisted saved credential must not read as "follow the default", which a save would
// then write over it.
test('a saved credential that is no longer listed stays visible as missing', () => {
  const f = credentialFixture({ credential: credentialRead(OTHER), credentials: claudeCreds });
  const row = f.findSelect('wb.cred.setting');
  assert.equal(row.value, OTHER);
  assert.equal(row.children.find(option => option.value === OTHER).textContent, 'wb.cred.missing');
  assert.equal(f.findButton('wb.config.save').disabled, true);
});

test('a started group saves its engine before a credential of another engine, and a failed read says so', () => {
  const f = credentialFixture({ credential: credentialRead(CRED), credentials: claudeCreds,
    extraMeta: { codex: { combined_model_effort: false, current_model: 'gpt-5', current_effort: 'low',
      models: [{ id: 'gpt-5', display_name: 'GPT-5' }], efforts_by_model: { 'gpt-5': ['low'] }, model_thresholds: { 'gpt-5': 70 } } } });
  // A credential chosen for this engine is kept when the engine switch is undone.
  choose(f, 'builtin');
  const engine = f.findSelect('wb.term.runtime');
  engine.value = 'codex';
  engine.dispatch('change');
  f.render();
  assert.equal(f.findSelect('wb.cred.setting'), undefined);
  assert.ok(f.notes().includes('wb.cred.saveEngineFirst'));
  f.findSelect('wb.term.runtime').value = 'claude';
  f.findSelect('wb.term.runtime').dispatch('change');
  f.render();
  assert.equal(f.findSelect('wb.cred.setting').value, 'builtin');
  // The follow-global switch is about engine and model; the credential choice survives it.
  f.findCheckbox().checked = true;
  f.findCheckbox().dispatch('change');
  f.render();
  assert.equal(f.findSelect('wb.cred.setting').value, 'builtin');

  const failed = credentialFixture({ credential: null, credentialError: { code: 'INVALID_ARGS' }, credentials: claudeCreds });
  assert.equal(failed.findSelect('wb.cred.setting'), undefined);
  assert.ok(failed.notes().includes('wb.cred.readFailed'));
});

test('a new conversation chooses a credential with its engine while following the global defaults', () => {
  const f = createFixture({ runtime: 'claude', key: null, renderOptions: { saveLabel: 'chat.launch.apply', pinModel: false } });
  f.state.credentials = claudeCreds;
  f.state.value = draftConfigValue(null, { defaultRuntime: 'claude', credentials: claudeCreds });
  f.render();
  assert.equal(f.findCheckbox().checked, true);
  choose(f, CRED);
  f.findButton('chat.launch.apply').dispatch('click');
  assert.deepEqual(f.saved, [[{ kind: 'credential', runtime: 'claude', credentialId: CRED }]]);
  assert.deepEqual(launchConfigFromChanges(null, f.saved[0]), { runtime: 'claude', credential: CRED });
});

// A credential list read from an earlier editor opening never stands for the current one,
// whichever reply arrives first.
test('closing and reopening the editor drops the credential list of the earlier opening', async () => {
  const stale = [{ id: OTHER, runtime: 'claude', name: 'Removed', kind: 'api-key', isDefault: true }];
  for (const order of ['stale first', 'fresh first']) {
    const replies = [];
    const request = path => {
      assert.equal(path, '/api/instance/credentials');
      const reply = deferred();
      replies.push(reply);
      return reply.promise;
    };
    const controller = createGroupConfig({ key: 'dashboard:test', request });
    const first = controller.loadCredentials();
    controller.closeEditor();
    const second = controller.loadCredentials();
    assert.equal(replies.length, 2, order);
    const [older, newer] = replies;
    if (order === 'stale first') {
      older.resolve({ credentials: stale });
      await first;
      assert.equal(controller.state.credentials, null, order);
      newer.resolve({ credentials: claudeCreds });
    } else {
      newer.resolve({ credentials: claudeCreds });
      await second;
      older.resolve({ credentials: stale });
    }
    await Promise.all([first, second]);
    assert.deepEqual(controller.state.credentials, claudeCreds, order);
  }
});

// Without the instance list (a key without instance.read), the group detail still names the
// default while the group follows it; an explicitly chosen engine login says nothing about the default.
test('without the instance list, a group following the default names it from the detail', () => {
  const options = [{ id: 'builtin', name: null }, { id: CRED, name: 'Team' }];
  // A translator that shows its parameters, so the default's name is part of what is checked.
  const t = (key, params) => params ? `${key}(${Object.values(params).join(',')})` : key;
  const followLabel = credential => {
    const f = credentialFixture({ credential: { ...credential, running: null, options }, renderOptions: { t } });
    const row = f.findSelect('wb.cred.setting');
    assert.ok(row, JSON.stringify(credential));
    return row.children[0].textContent;
  };
  // No default set: the engine's own login is the default.
  assert.equal(followLabel({ configured: null, resolved: { id: 'builtin', source: 'builtin' } }), 'wb.cred.follow(wb.cred.builtin)');
  assert.equal(followLabel({ configured: null, resolved: { id: CRED, source: 'default' } }), 'wb.cred.follow(Team)');
  assert.equal(followLabel({ configured: 'builtin', resolved: { id: 'builtin', source: 'group' } }), 'wb.cred.followUnknown');
  assert.equal(followLabel({ configured: CRED, resolved: { id: CRED, source: 'group' } }), 'wb.cred.followUnknown');
});

// Core writes one setting at a time and a write that changes what a running group runs restarts it, so an engine or
// model change and a credential change for the running engine are saved one at a time.
const shown = (f, text) => allNodes(f.root).some(n => n.tagName === 'P' && !n.hidden && n.textContent === text);

test('a started group saves a model change and a credential change for its engine one at a time', () => {
  const f = credentialFixture({ credential: credentialRead(null), credentials: claudeCreds });
  const save = () => f.findButton('wb.config.save');
  const pickModel = value => {
    const model = f.findSelect('wb.config.model');
    model.value = value;
    model.dispatch('change');
    f.render();
  };
  // The credential alone can be saved.
  choose(f, CRED);
  assert.equal(save().disabled, false);
  assert.equal(shown(f, 'wb.cred.saveSeparately'), false);
  // With a model change on top, saving waits until one of them is undone.
  pickModel('carbon');
  assert.equal(save().disabled, true);
  assert.ok(shown(f, 'wb.cred.saveSeparately'));
  save().dispatch('click');
  assert.deepEqual(f.saved, []);
  // The model change alone can be saved.
  choose(f, '');
  assert.equal(save().disabled, false);
  assert.equal(shown(f, 'wb.cred.saveSeparately'), false);
  save().dispatch('click');
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].some(edit => edit.kind === 'credential'), false);
});

test('a new conversation sends a model and a credential together, as one launch configuration', () => {
  const f = createFixture({ runtime: 'claude', key: null, renderOptions: { saveLabel: 'chat.launch.apply', pinModel: false } });
  f.state.credentials = claudeCreds;
  f.state.value = draftConfigValue(null, { defaultRuntime: 'claude', credentials: claudeCreds });
  f.render();
  choose(f, CRED);
  const model = f.findSelect('wb.config.model');
  model.value = 'carbon';
  model.dispatch('change');
  f.render();
  assert.equal(shown(f, 'wb.cred.saveSeparately'), false);
  const apply = f.findButton('chat.launch.apply');
  assert.equal(apply.disabled, false);
  apply.dispatch('click');
  assert.equal(f.saved.length, 1);
  const config = launchConfigFromChanges(null, f.saved[0]);
  assert.equal(config.credential, CRED);
  assert.equal(config.model, 'carbon');
});

// A new conversation following the global defaults sends no launch configuration, which cannot carry a credential.
test('a new conversation that goes back to the global defaults drops its credential choice', () => {
  const f = createFixture({ runtime: 'claude', key: null, renderOptions: { saveLabel: 'chat.launch.apply', pinModel: false } });
  f.state.credentials = claudeCreds;
  const current = { runtime: 'claude', model: 'carbon', effort: 'xhigh', credential: CRED };
  f.state.value = draftConfigValue(current, { defaultRuntime: 'claude', credentials: claudeCreds });
  f.render();
  assert.equal(f.findCheckbox().checked, false);
  assert.equal(f.findSelect('wb.cred.setting').value, CRED);
  f.findCheckbox().checked = true;
  f.findCheckbox().dispatch('change');
  f.render();
  assert.equal(f.findSelect('wb.cred.setting').value, '');
  f.findButton('chat.launch.apply').dispatch('click');
  assert.equal(f.saved.length, 1);
  assert.equal(launchConfigFromChanges(current, f.saved[0]), null);
});
