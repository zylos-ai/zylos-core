import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { effortAfterModelChange } from '../public/js/runtime-ui.js';
import { allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';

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
const { modelDraftChanges, modelSaveConfirmation, renderDefaults, restartFailures } = await import('../public/js/wb/settings-defaults.js');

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

const helium = 'gemini-helium';
const carbon = 'gemini-4-carbon';
const agyMeta = {
  runtime: 'agy', current_model: helium, current_effort: null,
  combined_model_effort: true, catalog_strict: true,
  models: [{ id: helium, display_name: 'Gemini Helium' }, { id: carbon, display_name: 'Gemini Carbon' }],
  efforts_by_model: { [helium]: [], [carbon]: [] },
  model_thresholds: { [helium]: 35, [carbon]: 35 },
};
const checked = (available, catalog_error) => ({ model_check: { available, ...(catalog_error && { catalog_error }) } });
const checkText = (key, params) => key === 'wb.settings.savedRestartWaiting' ? key + ' ' + params.count : params?.config == null ? key : `${key}: ${params.config}`;

function defaultsPanel({ meta = agyMeta, onCheck, onCatalog, execute, root, document = root?.ownerDocument ?? createDocument() }) {
  root ??= document.createElement('div');
  const checks = [];
  const panel = renderDefaults(root, {
    document, t: checkText, instance: { default_runtime: 'agy' }, metadata: { agy: structuredClone(meta) },
    confirm: async () => true, execute,
    read: async url => {
      const { pathname, searchParams } = new URL(url, 'https://fixture.invalid');
      if (searchParams.has('check_model')) {
        const pair = [searchParams.get('runtime'), searchParams.get('check_model'), searchParams.get('check_effort')];
        checks.push(pair);
        return onCheck(pair, checks.length);
      }
      if (pathname === '/api/instance/runtime-options') return onCatalog?.() ?? structuredClone(agyMeta);
      if (pathname === '/api/groups') return { total: 0, items: [] };
      return {};
    },
  });
  const visible = text => allNodes(root).some(node => !node.hidden && node.textContent === text);
  const node = id => allNodes(root).find(node => node.id === id);
  return { root, checks, panel, visible, node };
}

test('a saved default is checked once across initial render and catalog load', async () => {
  const catalog = deferred(), request = deferred();
  const f = defaultsPanel({
    meta: { ...agyMeta, catalogPending: true, models: [] },
    onCheck: () => request.promise, onCatalog: () => catalog.promise,
  });
  assert.deepEqual(f.checks, [['agy', helium, 'not_applicable']]);
  request.resolve(checked(false));
  await tick();
  catalog.resolve(structuredClone(agyMeta));
  await tick();
  assert.deepEqual(f.checks, [['agy', helium, 'not_applicable']]);
  assert.equal(f.visible('wb.settings.defaultNotOffered: Gemini Helium'), true);
});

test('a live catalog error retries the saved pair and an unsupported result clears the error', async () => {
  const f = defaultsPanel({
    onCheck: (_pair, count) => count === 1 ? checked(null, { code: 'timeout', message: 'fixture' }) : checked(null),
  });
  await tick();
  assert.equal(f.visible('wb.catalog.timeout'), true);
  assert.equal(f.visible('wb.settings.defaultNotOffered: Gemini Helium'), false);
  const retry = allNodes(f.root).find(node => node.tagName === 'BUTTON' &&
    node.textContent === 'wb.catalog.retry' && allNodes(f.root).some(parent => !parent.hidden && parent.children.includes(node)));
  assert.ok(retry);
  retry.dispatch('click');
  await tick();
  assert.deepEqual(f.checks, [['agy', helium, 'not_applicable'], ['agy', helium, 'not_applicable']]);
  assert.equal(f.visible('wb.catalog.timeout'), false);
  assert.equal(f.visible('wb.settings.defaultNotOffered: Gemini Helium'), false);
});

test('custom defaults send the encoded model and display the editor label', async () => {
  const model = 'orchestrator-custom:gemini-4-neon-high:';
  const f = defaultsPanel({
    meta: { ...agyMeta, current_model: model, session_model: structuredClone(editor) },
    onCheck: () => checked(false),
  });
  await tick();
  assert.deepEqual(f.checks, [['agy', model, 'not_applicable']]);
  assert.equal(f.visible('wb.settings.defaultNotOffered: wb.config.customOrchestrator'), true);
  assert.equal(f.visible('wb.settings.defaultNotOffered: ' + model), false);
});

test('a partial save checks the saved model and discards the earlier response', async () => {
  const previous = deferred(), actions = [];
  const f = defaultsPanel({
    onCheck: ([, model]) => model === helium ? previous.promise : checked(true),
    execute: async (action, body) => {
      actions.push([action, body]);
      return action === 'switch-model' ? { ok: true } : false;
    },
  });
  const model = f.node('settings-model-agy');
  model.value = carbon;
  model.dispatch('change');
  const threshold = f.node('settings-threshold-agy');
  threshold.value = '40';
  threshold.dispatch('input');
  const save = f.node('settings-save-models');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  await tick();
  assert.deepEqual(actions.map(([action]) => action), ['switch-model', 'set-threshold']);
  assert.equal(f.visible('wb.settings.partlySaved'), true);
  assert.deepEqual(f.checks, [['agy', helium, 'not_applicable'], ['agy', carbon, 'not_applicable']]);
  previous.resolve(checked(false));
  await tick();
  assert.equal(f.visible('wb.settings.defaultNotOffered: Gemini Helium'), false);
  assert.equal(f.visible('wb.settings.defaultNotOffered: Gemini Carbon'), false);
});

test('a destroyed instance discards its outstanding default model check', async () => {
  const oldCheck = deferred();
  const old = defaultsPanel({ onCheck: () => oldCheck.promise });
  const oldWarning = allNodes(old.root).find(node => node.className === 'wb-note wb-txt-warn');
  old.panel.destroy();
  const current = defaultsPanel({ root: old.root, onCheck: () => checked(true) });
  oldCheck.resolve(checked(false));
  await tick();
  assert.equal(oldWarning.hidden, true, 'late response does not modify the destroyed panel');
  assert.equal(current.visible('wb.settings.defaultNotOffered: Gemini Helium'), false);
});

test('waiting reasons are omitted from immediate failures', async () => {
  const groups = ['starting', 'not_ready', 'manual_restart_pending', 'fence_conflict', 'stale_target']
    .map(reason => ({ sessionGroup: reason, restart: { status: 'waiting', reason } }));
  const label = (key, { group }) => key + ' ' + group;
  assert.deepEqual(await restartFailures({ groups, waiting: 5 }, async () => assert.fail('waiting is not a failure'), label), []);
  groups.push({ sessionGroup: 'failed', restart: { status: 'not_restarted', reason: 'transition_open' } });
  assert.deepEqual(await restartFailures({ groups, waiting: 5 }, group => group, label), ['wb.settings.savedRestartFailed failed']);
});

test('a successful model save displays the waiting count once', async () => {
  const reasons = ['starting', 'not_ready', 'manual_restart_pending', 'fence_conflict', 'stale_target'];
  const f = defaultsPanel({
    onCheck: () => checked(true),
    execute: async action => {
      assert.equal(action, 'switch-model');
      return { ok: true, data: { waiting: reasons.length, groups: reasons.map(reason => ({
        sessionGroup: reason, restart: { status: 'waiting', reason },
      })) } };
    },
  });
  const model = f.node('settings-model-agy');
  model.value = carbon;
  model.dispatch('change');
  f.node('settings-save-models').dispatch('click');
  await tick();
  const feedback = allNodes(f.root).filter(node => !node.hidden && node.children.length === 0)
    .map(node => node.textContent).join('\n');
  assert.equal(feedback.match(/wb\.settings\.savedRestartWaiting 5/g)?.length, 1);
  assert.doesNotMatch(feedback, /wb\.settings\.savedRestartFailed/);
  f.panel.destroy();
});

test('a successful runtime save displays the waiting count once', async () => {
  const document = createDocument();
  const root = document.createElement('div');
  const calls = [];
  const panel = renderDefaults(root, {
    document, instance: { default_runtime: 'claude' }, t: checkText,
    read: async () => ({ total: 0, items: [], listKnown: true }),
    execute: async (action, body) => {
      calls.push([action, body]);
      return { ok: true, data: { baseline: 'codex', waiting: 2 } };
    },
  });
  const engine = allNodes(root).find(node => node.id === 'settings-engine');
  engine.value = 'codex';
  engine.dispatch('change');
  const save = allNodes(root).find(node => node.id === 'settings-set-default');
  assert.equal(save.disabled, false);
  save.dispatch('click');
  await tick();
  assert.deepEqual(calls, [['switch-runtime', { runtime: 'codex' }]]);
  const feedback = allNodes(root).filter(node => !node.hidden && node.children.length === 0)
    .map(node => node.textContent).join('\n');
  assert.equal(feedback.match(/wb\.settings\.savedRestartWaiting 2/g)?.length, 1);
  panel.destroy();
});
