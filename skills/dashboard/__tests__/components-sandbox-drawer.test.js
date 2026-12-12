import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, tick } from './fixtures/workbench-dom.js';
import { DASHBOARD_API_TIERS, defaultProfile } from '../public/js/wb/sandbox-profile.js';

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
function drawer(detail, { saveAnswer, t = key => key, allowDialogs = false, deniedItems = [] } = {}) {
  const document = createDocument();
  const puts = [];
  const posts = [];
  const dialogs = [];
  const ui = createSandboxUi({
    document, t,
    call: async target => (target.startsWith('/api/sandbox/components/') ? { ok: true, status: 200, body: detail } :
      { ok: true, status: 200, body: { items: target === '/api/sandbox/denied' ? deniedItems : [] } }),
    put: async (target, body) => { puts.push({ target, body }); return saveAnswer(body); },
    post: async (target, body) => { posts.push({ target, body }); return { ok: true, status: 200, body: {} }; },
    modal({ build }) {
      assert.ok(allowDialogs, 'no dialog expected');
      const content = document.createElement('div'), ok = document.createElement('button');
      ok.disabled = true;
      build({ content, ok });
      const dialog = { content, ok, close() {} };
      dialogs.push(dialog);
      return dialog;
    }, closeDialog() { dialogs.at(-1).close(); }, rerender() {}, renderSide() {},
  });
  const render = () => ui.drawerSection(detail.name, null);
  const nodes = () => allNodes(render());
  const apiRow = action => nodes().find(node => node.classList.contains('cs-sbx-api-row') &&
    node.textContent.includes(`wb.cs.sbx.api.${action}`));
  const checkbox = row => allNodes(row).find(node => node.tagName === 'INPUT');
  const text = () => nodes().map(node => node.text).join('\n');
  return { ui, puts, posts, nodes, apiRow, checkbox, text, dialogs, document };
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

test('RPC denial review shows the applicable restriction and gates automatic upgrades on acknowledgement', async () => {
  const messages = JSON.parse(readFileSync(new URL('../public/i18n/wb.zh.json', import.meta.url), 'utf8'));
  const entry = { source: 'component:openmax', reasonCode: 'RPC_NOT_ALLOWED', grantable: true };
  const { ui, document, dialogs, posts, checkbox } = drawer(hostDetail(), {
    allowDialogs: true,
    t: key => messages[key] ?? key,
    deniedItems: [
      { ...entry, id: 'notice', action: 'c4.control', target: 'enqueue' },
      { ...entry, id: 'upgrade', action: 'component.upgrade', target: 'upgrade' },
      { ...entry, id: 'send', action: 'c4.send', target: 'openmax', grantable: false },
    ],
  });
  await ui.loadDenied();
  const section = document.createElement('section');
  ui.renderDenied(section);
  const row = id => allNodes(section).find(el => el.dataset.denied === id);
  const review = id => allNodes(row(id)).find(el => el.tagName === 'BUTTON');
  const grantableReason = messages['wb.cs.sbx.deniedReason.RPC_NOT_ALLOWED.grantable'];
  const fixedReason = messages['wb.cs.sbx.deniedReason.RPC_NOT_ALLOWED'];
  assert.ok(row('notice').textContent.includes(grantableReason));
  assert.ok(row('send').textContent.includes(fixedReason));
  assert.ok(!row('send').textContent.includes(grantableReason));
  assert.equal(review('send'), undefined);
  review('notice').dispatch('click');
  assert.ok(dialogs.at(-1).content.textContent.includes(messages['wb.cs.sbx.grant.ownControlNote']));
  assert.equal(dialogs.at(-1).ok.disabled, false);
  dialogs.at(-1).ok.dispatch('click');
  await tick();
  review('upgrade').dispatch('click');
  const { ok, content } = dialogs.at(-1);
  assert.ok(content.textContent.includes(messages['wb.cs.sbx.autoUpgrade.risk']));
  assert.equal(ok.disabled, true);
  ok.dispatch('click');
  assert.equal(posts.length, 1);
  const ack = checkbox(content);
  ack.checked = true;
  ack.dispatch('change');
  assert.equal(ok.disabled, false);
  ok.dispatch('click');
  await tick();
  assert.deepEqual(posts, [
    { target: '/api/sandbox/denied/notice/grant', body: {} },
    { target: '/api/sandbox/denied/upgrade/grant', body: { acknowledged: true } },
  ]);
});

test('both locales explain every grant and every all-channel scope', () => {
  const missing = [];
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    for (const { action, scoped } of Object.values(DASHBOARD_API_TIERS).flat()) {
      for (const suffix of scoped ? ['', '.all'] : ['']) {
        for (const kind of ['allow', 'deny']) {
          const key = `wb.cs.sbx.apiNote.${action}${suffix}.${kind}`;
          if (!messages[key]?.trim()) missing.push(`${lang}: ${key}`);
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('assigning a component grants all public domains only when selected', async () => {
  for (const [lang, label] of [['en', 'Connect to all public domains (*)'], ['zh', '连接所有公网域名（*）']]) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    for (const selected of [false, true]) {
      const detail = hostDetail();
      detail.preview.requested.domains = ['*'];
      const { ui, nodes, dialogs, checkbox, puts } = drawer(detail, {
        allowDialogs: true, t: key => messages[key] ?? key, saveAnswer: body => ({ ok: true, body: { profile: body } }),
      });
      await ui.openComponent(detail.name);
      nodes().find(el => el.tagName === 'BUTTON' && el.textContent === messages['wb.cs.sbx.action.assign']).dispatch('click');
      const { content, ok } = dialogs.at(-1);
      const row = allNodes(content).find(el => el.tagName === 'LABEL' && el.textContent === label);
      assert.ok(row, label);
      const box = checkbox(row);
      assert.equal(Boolean(box.checked), false);
      box.checked = selected;
      box.dispatch('change');
      ok.dispatch('click');
      await tick();
      assert.deepEqual(puts[0].body.network.allowDomains, selected ? ['*'] : []);
    }
  }
});

test('the drawer explains unavailable peer checks only when full access is selected', async () => {
  const full = [{ action: 'schedules.read', scope: { channel: '*' } }];
  const own = [{ action: 'schedules.read', scope: { channel: 'openmax' } }];
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const warning = messages['wb.cs.sbx.peerUnavailable'];
    const warningPrefix = warning?.split('{reason}')[0];
    for (const reason of ['linux_required', 'ss_or_socket_unavailable', 'pm2_unavailable', 'unknown']) {
      assert.ok(messages[`wb.cs.sbx.peerReason.${reason}`], reason);
    }
    assert.ok(warning?.includes('{reason}'));
    const t = (key, vars = {}) => (messages[key] ?? key).replaceAll('{reason}', vars.reason ?? '');
    const unavailable = { available: false, reason: 'linux_required' };
    for (const [dashboardApi, peerAvailability, visible] of [
      [full, unavailable, true],
      [own, unavailable, false],
      [[{ action: 'instance.read' }], unavailable, false],
      [full, { available: true, reason: null }, false],
    ]) {
      const fixture = drawer(hostDetail({ profile: { ...defaultProfile('openmax'), dashboardApi }, peerAvailability }), { t });
      await fixture.ui.openComponent('openmax');
      const expected = warning.replace('{reason}', messages['wb.cs.sbx.peerReason.linux_required']);
      assert.equal(fixture.text().includes(warningPrefix), visible);
      if (visible) assert.ok(fixture.text().includes(expected));
      assert.doesNotMatch(fixture.text(), /wb\.cs\.sbx\.peer/);
    }
  }
});

test('the host setting request explains which actions the component can take', async () => {
  const action = 'instance.settings.request';
  const { ui, apiRow } = drawer(hostDetail({ hostDefaults: [{ action }] }));
  await ui.openComponent('openmax');
  const row = apiRow(action);
  assert.equal(row.dataset.hostDefault, 'true');
  for (const kind of ['allow', 'deny']) {
    assert.ok(row.textContent.includes(`wb.cs.sbx.capability.do.${kind}`), row.textContent);
  }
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

test('host defaults stay fixed and the drawer omits the retired stream permission', async () => {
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

  assert.equal(apiRow('stream.read'), undefined);

  // Turning off instance.read keeps the host-granted counts visible.
  const hostOnly = drawer(hostDetail({ hostDefaults: [{ action: 'groups.counts' }] }));
  await hostOnly.ui.openComponent('openmax');
  await tick();
  const own = hostOnly.checkbox(hostOnly.apiRow('instance.read'));
  own.checked = false;
  own.dispatch('change');
  await tick();
  assert.equal(hostOnly.checkbox(hostOnly.apiRow('groups.counts')).checked, true);
  assert.equal(hostOnly.apiRow('stream.read'), undefined);
});

test('a rejected mount shows the Core error in the drawer', async () => {
  const message = 'Mount /srv/example is forbidden because it overlaps a control-plane path.';
  const { ui, nodes, text, apiRow, checkbox } = drawer(hostDetail(), {
    t: (key, values) => key === 'wb.cs.sbx.err.invalidDetail' ? values.detail : key,
    saveAnswer: () => ({ ok: false, status: 400, body: { error: { code: 'invalid_profile', message } } }),
  });
  await ui.openComponent('openmax');
  await tick();
  const grant = checkbox(apiRow('instance.read'));
  grant.checked = false;
  grant.dispatch('change');
  nodes().find(node => node.tagName === 'BUTTON' && node.text === 'wb.cs.sbx.save.save').dispatch('click');
  await tick();
  assert.ok(text().includes(message));
});

async function editable(grants = [{ action: 'instance.read' }]) {
  const profile = { ...defaultProfile('openmax'), enabled: true, dashboardApi: grants };
  const fixture = drawer(hostDetail({ profile }), {
    allowDialogs: true, saveAnswer: body => ({ ok: true, body: { profile: body } }),
  });
  const { ui, nodes, dialogs, checkbox, puts } = fixture;
  await ui.openComponent('openmax');
  const save = () => nodes().find(el => el.text === 'wb.cs.sbx.save.save');
  return { ...fixture, save,
    control: id => nodes().find(el => el.dataset?.grantControl === id),
    async accept() {
      const { content, ok } = dialogs.at(-1);
      assert.equal(ok.disabled, true);
      const box = checkbox(content);
      box.checked = true;
      box.dispatch('change');
      assert.equal(ok.disabled, false);
      ok.dispatch('click');
      await tick();
    },
    async saveGrants() {
      assert.equal(save().disabled, false);
      save().dispatch('click');
      await tick();
      return puts.at(-1).body.dashboardApi;
    },
  };
}

test('presets ask once, leave the draft alone on cancel and omit highly sensitive actions', async () => {
  const read = ['instance.read', 'instance.accounts', 'groups.counts', 'groups.read', 'usage.read',
    'memory.list', 'schedules.read', 'fleet.read'];
  const extra = ['instance.ops', 'instance.settings', 'instance.settings.request', 'groups.control', 'groups.settings',
    'memory.read', 'conversations.read', 'terminal.read'];
  for (const id of ['readOnly', 'all']) {
    const f = await editable();
    assert.equal(f.apiRow('terminal.control'), undefined);
    f.control(id).dispatch('click');
    f.dialogs.at(-1).close();
    await tick();
    assert.equal(f.save().disabled, true);
    f.control(id).dispatch('click');
    await f.accept();
    assert.equal(f.dialogs.length, 2);
    const grants = await f.saveGrants();
    assert.deepEqual(grants.map(g => g.action).sort(), (id === 'all' ? [...read, ...extra] : [...read]).sort());
    for (const grant of grants.filter(item => ['groups.read', 'groups.control', 'schedules.read'].includes(item.action))) {
      assert.equal(grant.scope.channel, '*');
    }
  }
});

test('scope expansion needs confirmation, narrowing does not and wildcard wins on save', async () => {
  const group = channel => ({ action: 'groups.read', scope: { channel } });
  const f = await editable([group('openmax'), group('*')]);
  assert.equal(f.control('groups.read-all').getAttribute('aria-pressed'), 'true');
  const read = f.control('instance.read');
  read.checked = true;
  read.dispatch('change');
  assert.deepEqual((await f.saveGrants()).filter(g => g.action === 'groups.read'), [group('*')]);
  f.control('groups.read-own').dispatch('click');
  assert.equal(f.dialogs.length, 0);
  f.control('groups.read-all').dispatch('click');
  assert.match(f.dialogs.at(-1).content.textContent, /sensitive\.groups\.read\.all/);
  f.dialogs.at(-1).close();
  await tick();
  assert.deepEqual((await f.saveGrants()).filter(g => g.action === 'groups.read'), [group('openmax')]);
});

test('highly sensitive grants require their own explicit acknowledgements', async () => {
  for (const action of ['memory.write', 'schedules.write']) {
    const f = await editable([]);
    const box = f.control(action);
    box.checked = true;
    box.dispatch('change');
    assert.ok(f.dialogs.at(-1).content.textContent.includes('wb.cs.sbx.sensitive.' + action));
    f.dialogs.at(-1).close();
    await tick();
    assert.equal(box.checked, false);
    assert.equal(f.save().disabled, true);
    box.checked = true;
    box.dispatch('change');
    await f.accept();
    assert.deepEqual(await f.saveGrants(), [{ action }]);
  }
});
