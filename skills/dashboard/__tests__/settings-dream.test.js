import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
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
const { renderDefaults } = await import('../public/js/wb/settings-defaults.js');
const { renderDream } = await import('../public/js/wb/settings-dream.js');

// The fixture's elements are plain objects; give selects the browser's `options` and keep `value` and
// `selectedIndex` in step, as the dream card reads the selected effort option through them.
function selectDocument() {
  const document = createDocument(), make = document.createElement;
  document.createElement = tag => {
    const node = make(tag);
    if (tag === 'select') {
      let index = -1;
      Object.defineProperties(node, {
        options: { get: () => node.children },
        selectedIndex: { get: () => index, set: value => { index = value; } },
        value: {
          get: () => node.children[index]?.value ?? '',
          set: value => { index = node.children.findIndex(child => child.value === value); },
        },
      });
    }
    return node;
  };
  return document;
}
const byId = (root, id) => allNodes(root).find(node => node.id === id);
const values = select => select.children.map(node => node.value);
const labels = select => select.children.map(node => node.textContent);
const choose = (select, value) => { select.value = value; select.dispatch('change'); };
const t = (key, params) => params?.value != null ? `${key}(${params.value})` : key;

const agyDream = (model = null, effort = null) => ({ model, effort, default_model: 'gemini-helium', default_effort: 'medium',
  efforts: ['low', 'medium', 'high', 'xhigh'] });
// What settings.js holds for a combined runtime before its catalog is read.
const pending = { runtime: 'agy', current_model: 'gemini-helium', current_effort: 'high', combined_model_effort: true,
  catalog_strict: true, models: [], catalogPending: true };
const loaded = { runtime: 'agy', current_model: 'gemini-helium', current_effort: 'high', combined_model_effort: true,
  catalog_strict: true, catalog_error: null, model_thresholds: {},
  models: [{ id: 'gemini-helium', display_name: 'Gemini Helium' }, { id: 'gemini-4-carbon', display_name: 'Gemini Carbon' },
    { id: 'gemini-pro-orchestrator', display_name: 'Orchestrator (Carbon)' }],
  efforts_by_model: { 'gemini-helium': ['low', 'medium', 'high', 'xhigh'], 'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-pro-orchestrator': [] } };

function renderAgy(saved = agyDream()) {
  const document = selectDocument(), root = document.createElement('div'), catalog = deferred();
  const read = async url => url === '/api/instance/runtime-options?runtime=agy' ? catalog.promise : null;
  renderDefaults(root, { document, read, metadata: { agy: { ...pending } },
    instance: { default_runtime: 'agy', defaults: { agy: { dream: saved } } } });
  return { root, catalog };
}

function card(runtime, saved, options, extra = {}) {
  const document = selectDocument(), root = document.createElement('div');
  const api = renderDream(root, { document, t, runtimeOptions: () => options, ...extra,
    instance: { default_runtime: runtime, defaults: { [runtime]: { dream: saved } } } });
  const model = () => byId(root, 'settings-dream-model'), effort = () => byId(root, 'settings-dream-effort');
  const effortShown = () => !allNodes(root).find(node => node.contains?.(effort()) && node.tagName === 'LABEL').hidden;
  return { root, api, model, effort, effortShown, save: () => byId(root, 'settings-dream-save') };
}

test('the dream model list follows a catalog that arrives after the card is drawn', async () => {
  const { root, catalog } = renderAgy();
  const model = () => byId(root, 'settings-dream-model');
  assert.deepEqual(values(model()), ['']);
  catalog.resolve(loaded);
  await tick();
  // Dreaming stores the catalog's models; the effort is chosen separately.
  assert.deepEqual(values(model()), ['', 'gemini-helium', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
});

test('a catalog that cannot load is shown on the dream card, with a retry that reloads it', async () => {
  const document = selectDocument(), root = document.createElement('div'), attempts = [deferred(), deferred()];
  let reads = 0;
  const read = async url => url === '/api/instance/runtime-options?runtime=agy' ? attempts[reads++].promise : null;
  renderDefaults(root, { document, read, metadata: { agy: { ...pending } },
    instance: { default_runtime: 'agy', defaults: { agy: { dream: agyDream() } } } });
  const note = () => byId(root, 'settings-dream-catalog'), retry = () => byId(root, 'settings-dream-catalog-retry');
  const rowShown = () => !allNodes(root).find(node => node.tagName === 'DIV' && node.children.includes(note())).hidden;
  assert.equal(note().textContent, 'wb.catalog.loading');
  assert.equal(retry().hidden, true, 'no retry while the first read is under way');
  attempts[0].reject(new Error('offline'));
  await tick();
  assert.equal(note().textContent, 'wb.catalog.command_failed');
  assert.equal(rowShown(), true);
  assert.equal(retry().hidden, false);
  assert.equal(retry().textContent, 'wb.catalog.retry');
  retry().dispatch('click');
  assert.equal(reads, 2, 'retry reads the catalog again');
  assert.equal(note().textContent, 'wb.catalog.loading');
  assert.equal(retry().hidden, true);
  attempts[1].resolve(loaded);
  await tick();
  assert.deepEqual(values(byId(root, 'settings-dream-model')), ['', 'gemini-helium', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
  assert.equal(rowShown(), false, 'a loaded catalog leaves no status');
});

test('a dream catalog retry that cannot start shows the failure again', async () => {
  const loads = [];
  const { root } = card('agy', agyDream(), { ...loaded, models: [], catalog_error: { code: 'command_failed' } },
    { loadCatalog: runtime => { loads.push(runtime); } });
  const note = () => byId(root, 'settings-dream-catalog'), retry = () => byId(root, 'settings-dream-catalog-retry');
  assert.equal(retry().hidden, false);
  retry().dispatch('click');
  assert.deepEqual(loads, ['agy']);
  await tick();
  assert.equal(note().textContent, 'wb.catalog.command_failed');
  assert.equal(retry().hidden, false);
});

test('a runtime without a combined catalog shows its catalog failure without a retry', () => {
  const { root } = card('codex', { model: null, effort: null, default_model: 'gpt-a', default_effort: 'medium', efforts: ['medium'] },
    { runtime: 'codex', models: [{ id: 'gpt-a' }], catalog_error: { code: 'command_failed' } });
  assert.equal(byId(root, 'settings-dream-catalog').textContent, 'wb.catalog.command_failed');
  assert.equal(byId(root, 'settings-dream-catalog-retry').hidden, true);
});

test('a dream edit survives the catalog arriving', async () => {
  const { root, catalog } = renderAgy(agyDream('gemini-helium', 'high'));
  const model = byId(root, 'settings-dream-model');
  choose(model, '');
  choose(byId(root, 'settings-dream-effort'), 'low');
  catalog.resolve(loaded);
  await tick();
  const redrawn = byId(root, 'settings-dream-model');
  assert.notEqual(redrawn, model);
  assert.equal(redrawn.value, '');
  assert.equal(byId(root, 'settings-dream-effort').value, 'low');
  assert.equal(byId(root, 'settings-dream-save').disabled, false);
});

test('the dream efforts follow the selected Antigravity model and hide for a model without efforts', () => {
  const view = card('agy', agyDream(), loaded);
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high', 'xhigh']);
  // An effort without a translation shows its value.
  assert.equal(labels(view.effort())[0], 'wb.settings.dream.default(medium)');
  choose(view.model(), 'gemini-4-carbon');
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high']);
  // Core resolves another model's default effort when it is saved.
  assert.equal(labels(view.effort())[0], 'wb.settings.dream.defaultPlain');
  choose(view.model(), 'gemini-pro-orchestrator');
  assert.equal(view.effortShown(), false);
  choose(view.model(), 'gemini-helium');
  assert.equal(view.effortShown(), true);
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high', 'xhigh']);
});

test('a drafted model keeps its own efforts when the card redraws', () => {
  const view = card('agy', agyDream(), loaded);
  choose(view.model(), 'gemini-4-carbon');
  view.api.refreshModels('agy');
  assert.equal(view.model().value, 'gemini-4-carbon');
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high']);
});

test('a drafted effort the new model lacks falls back to its default', () => {
  const view = card('agy', agyDream('gemini-helium', 'xhigh'), loaded);
  choose(view.effort(), 'high');
  choose(view.model(), 'gemini-4-carbon');
  assert.equal(view.effort().value, 'high', 'an effort the new model accepts is kept');
  choose(view.model(), 'gemini-helium');
  choose(view.effort(), 'xhigh');
  choose(view.model(), 'gemini-4-carbon');
  assert.equal(view.effort().value, '');
  assert.equal(view.save().disabled, false);
});

test('a picked Default effort stays Default when the model changes, and is saved', async () => {
  const sent = [];
  const execute = async (action, body) => { sent.push([action, body]); return { dream: agyDream('gemini-4-carbon') }; };
  const view = card('agy', agyDream('gemini-helium', 'high'), loaded, { execute, confirm: async () => true });
  choose(view.effort(), '');
  choose(view.model(), 'gemini-4-carbon');
  assert.equal(view.effort().value, '', 'Carbon accepts the saved high, but Default was picked');
  view.save().dispatch('click');
  await tick();
  assert.deepEqual(sent, [['set-dream-model', { runtime: 'agy', model: 'gemini-4-carbon' }],
    ['set-dream-effort', { runtime: 'agy', effort: null }]]);
});

test('choosing the default model while the catalog loads keeps a saved effort it accepts', async () => {
  const saved = { ...agyDream('gemini-4-carbon', 'high'), efforts: ['low', 'medium', 'high'] };
  const sent = [];
  const execute = async (action, body) => { sent.push([action, body]); return { dream: agyDream(null, 'high') }; };
  const loading = card('agy', saved, { ...pending, current_model: 'gemini-4-carbon' }, { execute, confirm: async () => true });
  choose(loading.model(), '');
  assert.equal(loading.effortShown(), false, 'Helium\'s efforts are not known yet');
  loading.save().dispatch('click');
  await tick();
  assert.deepEqual(sent, [['set-dream-model', { runtime: 'agy', model: null }]], 'the saved effort is left to Core');

  const { root, catalog } = renderAgy(saved);
  choose(byId(root, 'settings-dream-model'), '');
  catalog.resolve(loaded);
  await tick();
  assert.equal(byId(root, 'settings-dream-model').value, '');
  assert.equal(byId(root, 'settings-dream-effort').value, 'high', 'the load does not replay the hidden effort as a clear');
});

test('saving a model without efforts also clears the saved effort', async () => {
  const sent = [];
  const execute = async (action, body) => { sent.push([action, body]); return { dream: agyDream('gemini-pro-orchestrator') }; };
  const view = card('agy', agyDream('gemini-helium', 'xhigh'), loaded, { execute, confirm: async () => true });
  choose(view.model(), 'gemini-pro-orchestrator');
  assert.equal(view.effortShown(), false);
  view.save().dispatch('click');
  await tick();
  assert.deepEqual(sent, [['set-dream-model', { runtime: 'agy', model: 'gemini-pro-orchestrator' }],
    ['set-dream-effort', { runtime: 'agy', effort: null }]]);
});

test('choosing the default model shows the default model\'s efforts', () => {
  const view = card('agy', { ...agyDream('gemini-4-carbon', null), default_effort: 'medium', efforts: ['low', 'medium', 'high'] }, loaded);
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high']);
  choose(view.model(), '');
  assert.deepEqual(values(view.effort()), ['', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(labels(view.effort())[0], 'wb.settings.dream.defaultPlain');
});

test('a saved effort the saved model no longer accepts stays shown as unavailable until the model changes', () => {
  const saved = { ...agyDream('gemini-helium', 'max') };
  const view = card('agy', saved, loaded);
  assert.equal(view.effort().children[1].disabled, true);
  assert.equal(view.effort().selectedIndex, 1);
  view.api.refresh();
  assert.equal(view.save().disabled, true, 'nothing changed');
  choose(view.model(), 'gemini-4-carbon');
  assert.equal(view.effort().value, '');
  assert.equal(view.effort().children.some(node => node.disabled), false);
});

test('Claude and Codex dream efforts follow the selected model too', () => {
  const claude = card('claude', { model: null, effort: null, default_model: 'claude-sonnet-5-5', default_effort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { runtime: 'claude', catalog_strict: false,
    models: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-sonnet-4-6' }],
    efforts_by_model: { 'claude-sonnet-5-5': ['low', 'medium', 'high', 'xhigh', 'max'], 'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
      '*': ['low', 'medium', 'high'] } });
  choose(claude.model(), 'claude-sonnet-4-6');
  assert.deepEqual(values(claude.effort()), ['', 'low', 'medium', 'high', 'max']);
  // A custom model takes the runtime's general efforts.
  choose(claude.model(), '__custom__');
  const custom = byId(claude.root, 'settings-dream-model-custom');
  custom.value = 'claude-next';
  custom.dispatch('input');
  assert.deepEqual(values(claude.effort()), ['', 'low', 'medium', 'high']);
  // A typed ID the options know takes that model's efforts.
  custom.value = 'claude-sonnet-4-6';
  custom.dispatch('input');
  assert.deepEqual(values(claude.effort()), ['', 'low', 'medium', 'high', 'max']);

  const codex = card('codex', { model: 'gpt-6.1-terra', effort: 'ultra', default_model: 'gpt-6.1-terra', default_effort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }, { runtime: 'codex', catalog_strict: true,
    models: [{ id: 'gpt-6.1-terra' }, { id: 'gpt-6-luna' }],
    efforts_by_model: { 'gpt-6.1-terra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'] } });
  assert.equal(codex.effort().value, 'ultra');
  choose(codex.model(), 'gpt-6-luna');
  assert.deepEqual(values(codex.effort()), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(codex.effort().value, '');
  // A custom Codex model has no listed efforts until Core accepts it.
  choose(codex.model(), '__custom__');
  const typed = byId(codex.root, 'settings-dream-model-custom');
  typed.value = 'gpt-next';
  typed.dispatch('input');
  assert.equal(codex.effortShown(), false);
});

test('a dream effort edit survives a redraw of its runtime only', () => {
  const document = selectDocument(), root = document.createElement('div');
  let options = { runtime: 'codex', models: [{ id: 'gpt-a' }] };
  const api = renderDream(root, { document, runtimeOptions: () => options,
    instance: { default_runtime: 'codex', defaults: { codex: { dream: { model: null, effort: null, default_model: 'gpt-a',
      default_effort: 'low', efforts: ['low', 'high'] } } } } });
  const effort = byId(root, 'settings-dream-effort');
  choose(effort, 'high');
  options = { runtime: 'codex', models: [{ id: 'gpt-a' }, { id: 'gpt-b' }] };
  api.refreshModels('agy');
  assert.equal(byId(root, 'settings-dream-effort'), effort, 'another runtime\'s catalog leaves the card alone');
  api.refreshModels('codex');
  assert.notEqual(byId(root, 'settings-dream-effort'), effort);
  assert.equal(byId(root, 'settings-dream-effort').value, 'high');
  assert.deepEqual(values(byId(root, 'settings-dream-model')), ['', 'gpt-a', 'gpt-b', '__custom__']);
});

test('the dream card loads the catalog of a runtime the model editor is not showing', async () => {
  const document = selectDocument(), root = document.createElement('div'), catalog = deferred();
  const reads = [];
  const read = async url => { reads.push(url); return url === '/api/instance/runtime-options?runtime=agy' ? catalog.promise : null; };
  const defaults = { codex: { dream: { model: null, effort: null, default_model: 'gpt-a', default_effort: null, efforts: [] } },
    agy: { dream: agyDream() } };
  const panel = renderDefaults(root, { document, read, instance: { default_runtime: 'codex', defaults },
    metadata: { codex: { runtime: 'codex', current_model: 'gpt-a', models: [{ id: 'gpt-a' }] }, agy: { ...pending } } });
  assert.equal(reads.includes('/api/instance/runtime-options?runtime=agy'), false);
  panel.applyInstance({ default_runtime: 'agy', defaults });
  assert.equal(byId(root, 'settings-engine').value, 'codex', 'the model editor still shows the previous runtime');
  catalog.resolve(loaded);
  await tick();
  assert.deepEqual(values(byId(root, 'settings-dream-model')), ['', 'gemini-helium', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
});

// ─── Automatic dreaming switch (workspace-wide `instance.dream_enabled`) ───

const codexDream = { model: null, effort: null, default_model: 'gpt-a', default_effort: null, efforts: [] };
function switchCard(dreamEnabled, extra = {}) {
  const document = selectDocument(), root = document.createElement('div');
  const instance = { default_runtime: 'codex', defaults: { codex: { dream: codexDream }, agy: { dream: agyDream() } },
    ...(dreamEnabled !== undefined && { dream_enabled: dreamEnabled }) };
  const api = renderDream(root, { document, t, runtimeOptions: () => ({ runtime: 'codex', models: [{ id: 'gpt-a' }] }), instance, ...extra });
  const node = id => byId(root, 'settings-dream-enabled' + id);
  const row = () => allNodes(root).find(item => item.contains?.(node('')) && item.className?.includes('wb-dream-enabled'));
  return { root, api, instance, toggle: () => node(''), note: () => node('-note'), result: () => node('-result'), row };
}
const flip = (toggle, checked) => { toggle.checked = checked; toggle.dispatch('change'); };

test('the dream switch shows the workspace value and keeps it when the runtime changes', () => {
  const view = switchCard(false);
  assert.equal(view.row().hidden, false);
  assert.equal(view.toggle().checked, false);
  assert.equal(view.toggle().disabled, false);
  assert.equal(view.note().textContent, 'wb.settings.dream.enabledOff');
  const toggle = view.toggle();
  view.api.apply({ ...view.instance, default_runtime: 'agy' });
  assert.equal(view.toggle(), toggle, 'the switch is not redrawn with the runtime fields');
  assert.equal(view.toggle().checked, false);
  view.api.apply({ ...view.instance, default_runtime: 'agy', dream_enabled: true });
  assert.equal(view.toggle().checked, true, 'a value saved elsewhere replaces the shown one');
  assert.equal(view.note().textContent, 'wb.settings.dream.enabledOn');
});

test('a machine that does not report the dream switch shows none', () => {
  const view = switchCard(undefined);
  assert.equal(view.row().hidden, true);
  assert.equal(view.toggle().disabled, true);
});

test('turning the dream switch off asks first, then sends a strict boolean and shows the saved value', async () => {
  const sent = [], asked = [];
  const execute = async (action, body, options) => { sent.push([action, body, options]); return { ok: true, dream_enabled: false }; };
  const view = switchCard(true, { execute, confirm: async (text, options) => { asked.push([text, options.title]); return true; } });
  flip(view.toggle(), false);
  assert.equal(view.toggle().checked, true, 'the saved value stays shown until the server accepts the change');
  await tick(); await tick();
  assert.deepEqual(asked, [['wb.settings.dream.confirmOff', 'wb.settings.confirm.dream']]);
  assert.deepEqual(sent, [['set-dream-enabled', { enabled: false }, { confirmed: true }]]);
  assert.equal(view.toggle().checked, false);
  assert.equal(view.note().textContent, 'wb.settings.dream.enabledOff');
  assert.equal(view.result().textContent, 'wb.settings.dream.enabledSaved');
  view.api.apply(null, 'codex');
  assert.equal(view.toggle().checked, false, 'a later redraw keeps the accepted value');
});

test('a cancelled or failed dream switch change puts the saved value back', async () => {
  let fail = false;
  const sent = [];
  const execute = async (action, body) => { sent.push(body); if (fail) throw new Error('disk full'); return false; };
  let answer = false;
  const view = switchCard(true, { execute, confirm: async () => answer });
  flip(view.toggle(), false);
  await tick(); await tick();
  assert.deepEqual(sent, [], 'a cancelled confirmation sends nothing');
  assert.equal(view.toggle().checked, true);
  answer = true;
  flip(view.toggle(), false);
  await tick(); await tick();
  assert.equal(view.toggle().checked, true, 'an action that did not run leaves the switch on');
  assert.equal(view.result().textContent, 'wb.settings.saveFailed');
  fail = true;
  flip(view.toggle(), false);
  await tick(); await tick();
  assert.equal(view.toggle().checked, true);
  assert.equal(view.result().textContent, 'disk full');
  assert.equal(view.toggle().disabled, false, 'the switch is usable again after a failure');
});

test('the dream switch is locked while the page is not writable', () => {
  const view = switchCard(true, { writable: () => false });
  assert.equal(view.toggle().disabled, true);
});

test('the dream switch is saved through the instance defaults resource', async () => {
  const { instanceActionRequest } = await import('../public/js/wb/group-data.js');
  assert.deepEqual(instanceActionRequest('set-dream-enabled', { enabled: false }),
    { method: 'PUT', path: '/api/instance/defaults', body: { enabled: false, kind: 'dream-enabled' } });
});
