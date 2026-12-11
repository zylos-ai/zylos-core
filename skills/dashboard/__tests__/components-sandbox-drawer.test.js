import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, tick } from './fixtures/workbench-dom.js';
import { defaultProfile } from '../public/js/wb/sandbox-profile.js';

// The page's runtime descriptors are generated at install time; the source module stands in for them.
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
const { createSandboxUi } = await import('../public/js/wb/components-sandbox.js');

// The sandbox section of the component drawer, rendered into the fixture DOM with stubbed Dashboard answers.
function drawer(detail, { saveAnswer } = {}) {
  const document = createDocument();
  const puts = [];
  const ui = createSandboxUi({
    document, t: key => key,
    call: async target => (target.startsWith('/api/sandbox/components/') ? { ok: true, status: 200, body: detail } :
      { ok: true, status: 200, body: { items: [] } }),
    put: async (target, body) => { puts.push({ target, body }); return saveAnswer(body); },
    post: async () => ({ ok: true, status: 200, body: {} }),
    modal() { throw new Error('no dialog expected'); }, closeDialog() {}, rerender() {}, renderSide() {},
  });
  const render = () => ui.drawerSection(detail.name, null);
  const nodes = () => allNodes(render());
  const apiRow = action => nodes().find(node => node.classList.contains('cs-sbx-api-row') &&
    node.textContent.includes(`wb.cs.sbx.api.${action}`));
  const checkbox = row => allNodes(row).find(node => node.tagName === 'INPUT');
  const text = () => nodes().map(node => node.text).join('\n');
  return { ui, puts, nodes, apiRow, checkbox, text };
}

const hostDetail = (overrides = {}) => ({
  name: 'openmax', profile: null,
  preview: { profile: defaultProfile('openmax'), requested: { env: [], domains: [], publicWeb: [],
    dashboardApi: [{ action: 'groups.counts' }, { action: 'usage.read' }] } },
  isolation: { state: 'unisolated', lastError: null, run: null },
  hostDefaults: [{ action: 'groups.counts' }, { action: 'usage.read' }],
  paths: { root: '/home/owner/zylos', home: '/home/owner' },
  ...overrides,
});

test('a host component without a profile gets the editor, with its host defaults shown as on and fixed', async () => {
  const { ui, apiRow, checkbox, text } = drawer(hostDetail());
  await ui.openComponent('openmax');
  await tick();
  assert.match(text(), /wb\.cs\.sbx\.hostNote/);
  assert.match(text(), /wb\.cs\.sbx\.hostDefault\.note/);
  for (const action of ['groups.counts', 'usage.read']) {
    const row = apiRow(action);
    assert.equal(row.dataset.hostDefault, 'true', action);
    assert.equal(checkbox(row).checked, true, action);
    assert.equal(checkbox(row).disabled, true, action);
    assert.match(row.textContent, /wb\.cs\.sbx\.hostDefault\.tag/, action);
  }
  // The profile's own grant stays an ordinary checkbox; sensitive actions are never on by default.
  for (const [action, checked] of [['instance.read', true], ['groups.read', false]]) {
    const row = apiRow(action);
    assert.equal(row.dataset.hostDefault, undefined, action);
    assert.equal(checkbox(row).checked, checked, action);
    assert.equal(checkbox(row).disabled, false, action);
  }

  // Once the component is in the sandbox only its profile counts: no host defaults and no host note.
  const sandboxed = drawer(hostDetail({ profile: { ...defaultProfile('openmax'), enabled: true }, hostDefaults: null,
    isolation: { state: 'sandboxed', lastError: null, run: null } }));
  await sandboxed.ui.openComponent('openmax');
  await tick();
  assert.doesNotMatch(sandboxed.text(), /wb\.cs\.sbx\.host/);
  assert.equal(sandboxed.apiRow('groups.counts').dataset.hostDefault, undefined);
  assert.equal(sandboxed.checkbox(sandboxed.apiRow('groups.counts')).checked, false);
});

test('saving a host component writes an unassigned profile and shows the host defaults from the answer', async () => {
  const fixture = drawer(hostDetail(), {
    saveAnswer: body => ({ ok: true, status: 200, body: { ok: true, profile: body, changes: { channel: ['dashboardApi'], boundary: [] },
      effect: 'immediate', isolation: { state: 'unisolated', lastError: null, run: null }, hostDefaults: [{ action: 'usage.read' }] } }),
  });
  const { ui, puts, nodes, apiRow, checkbox } = fixture;
  await ui.openComponent('openmax');
  await tick();
  const saveButton = () => nodes().find(node => node.tagName === 'BUTTON' && node.text === 'wb.cs.sbx.save.save');
  assert.equal(saveButton().disabled, true);

  // Untick the profile's own grant: the draft now differs from the default profile, so it can be saved.
  const unchecked = checkbox(apiRow('instance.read'));
  unchecked.checked = false;
  unchecked.dispatch('change');
  await tick();
  assert.equal(saveButton().disabled, false);
  saveButton().dispatch('click');
  await tick();

  assert.equal(puts.length, 1);
  assert.equal(puts[0].target, '/api/sandbox/components/openmax');
  assert.equal(puts[0].body.enabled, false);
  assert.deepEqual(puts[0].body.dashboardApi, []);
  // The answer's host defaults replace the ones the drawer opened with.
  assert.equal(apiRow('groups.counts').dataset.hostDefault, undefined);
  assert.equal(checkbox(apiRow('groups.counts')).checked, false);
  assert.equal(apiRow('usage.read').dataset.hostDefault, 'true');
  assert.equal(saveButton().disabled, true);
});

test('host defaults stay fixed when the profile lists them, and the stream needs a carrier in the profile itself', async () => {
  // groups.counts is requested and also ticked in the saved profile; it holds on the host either way.
  const profile = { ...defaultProfile('openmax'), dashboardApi: [{ action: 'instance.read' }, { action: 'groups.counts' }] };
  const { ui, apiRow, checkbox } = drawer(hostDetail({ profile, hostDefaults: [{ action: 'groups.counts' }] }));
  await ui.openComponent('openmax');
  await tick();
  const counts = apiRow('groups.counts');
  assert.equal(counts.dataset.hostDefault, 'true');
  assert.equal(checkbox(counts).checked, true);
  assert.equal(checkbox(counts).disabled, true);
  assert.match(counts.textContent, /wb\.cs\.sbx\.hostDefault\.tag/);

  // The profile still carries the stream through its own groups.counts and instance.read.
  assert.equal(checkbox(apiRow('stream.read')).disabled, false);

  // A profile with only a host-held carrier: the stream cannot be ticked, since the profile check would refuse it.
  const hostOnly = drawer(hostDetail({ hostDefaults: [{ action: 'groups.counts' }] }));
  await hostOnly.ui.openComponent('openmax');
  await tick();
  const own = hostOnly.checkbox(hostOnly.apiRow('instance.read'));
  own.checked = false;
  own.dispatch('change');
  await tick();
  assert.equal(hostOnly.checkbox(hostOnly.apiRow('groups.counts')).checked, true);
  assert.equal(hostOnly.checkbox(hostOnly.apiRow('stream.read')).checked, false);
  assert.equal(hostOnly.checkbox(hostOnly.apiRow('stream.read')).disabled, true);
});
