import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';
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
const { createSandboxUi, operationView, SWITCH_POLL_MS } = await import('../public/js/wb/components-sandbox.js');
const { formatZoned } = await import('../public/js/wb/instance-zone.js');

// A detail read that fails, as the page's call() reports it: a network error has no status.
const READ_FAILED = Symbol('read failed');
const failedRead = (status, body) => ({ [READ_FAILED]: true, status, body });
const readAnswer = body => (body?.[READ_FAILED] ? { ok: false, status: body.status, body: body.body } : { ok: true, status: 200, body });

// The sandbox section of the component drawer, rendered into the fixture DOM with stubbed Dashboard answers.
function drawer(detail, { saveAnswer, t = key => key, allowDialogs = false, deniedItems = [], postAnswer = () => ({ ok: true, status: 200, body: {} }),
  detailAnswer = () => detail } = {}) {
  const document = createDocument();
  const puts = [];
  const posts = [];
  const dialogs = [];
  const reads = [];
  const changed = [];
  const ui = createSandboxUi({
    document, t, processChanged: name => changed.push(name),
    call: async target => (target.startsWith('/api/sandbox/components/') ? (reads.push(target), readAnswer(await detailAnswer())) :
      { ok: true, status: 200, body: { items: target === '/api/sandbox/denied' ? deniedItems : [] } }),
    put: async (target, body) => {
      puts.push({ target, body });
      const answer = saveAnswer(body);
      if (answer.ok && answer.body.profile) detail = { ...detail, ...answer.body };
      return answer;
    },
    post: async (target, body) => { posts.push({ target, body }); return postAnswer(target, body); },
    modal({ build }) {
      assert.ok(allowDialogs, 'no dialog expected');
      const content = document.createElement('div'), ok = document.createElement('button');
      const cancel = document.createElement('button'), result = document.createElement('div');
      ok.disabled = true; result.hidden = true;
      build({ content, ok, cancel, result });
      // close is a closure, like the real modal's, so code that keeps a detached reference to it still works.
      const dialog = { content, ok, cancel, result, closed: false };
      dialog.close = () => { dialog.closed = true; };
      dialogs.push(dialog);
      return dialog;
    },
    // Like the page: only the last dialog can be open, and a handle closes it only while it is that one.
    closeDialog(only) { const open = dialogs.at(-1); if (!only || only === open) open.close(); }, rerender() {}, renderSide() {},
  });
  const render = () => ui.drawerSection(detail.name, null);
  const nodes = () => allNodes(render());
  const apiRow = action => nodes().find(node => node.classList.contains('cs-sbx-api-row') &&
    node.textContent.includes(`wb.cs.sbx.api.${action}`));
  const checkbox = row => allNodes(row).find(node => node.tagName === 'INPUT');
  const text = () => nodes().map(node => node.text).join('\n');
  return { ui, puts, posts, reads, changed, nodes, apiRow, checkbox, text, dialogs, document };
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

test('a disconnected unassignment rereads the running state and leaves restart to the owner', async () => {
  const profile = { ...defaultProfile('openmax'), enabled: true };
  let actual = hostDetail({ profile, isolation: { state: 'sandboxed' } });
  const { ui, nodes, dialogs, posts } = drawer(actual, {
    allowDialogs: true,
    detailAnswer: () => actual,
    saveAnswer: body => {
      actual = hostDetail({ profile: body, isolation: { state: 'pending_restart' } });
      return { ok: false, status: 0, body: {} };
    },
  });
  await ui.openComponent('openmax');
  nodes().find(node => node.tagName === 'BUTTON' && node.textContent === 'wb.cs.sbx.action.unassign').dispatch('click');
  dialogs.at(-1).ok.dispatch('click');
  await tick();
  assert.deepEqual(posts, []);
  assert.equal(nodes().find(node => node.tagName === 'BUTTON' && node.textContent === 'wb.cs.sbx.action.unassign'), undefined);
  const restart = nodes().find(node => node.tagName === 'BUTTON' && node.textContent === 'wb.cs.sbx.action.restart');
  assert.ok(restart && !restart.disabled);
  restart.dispatch('click');
  await tick();
  assert.deepEqual(posts, [{ target: '/api/sandbox/components/openmax/restart', body: {} }]);
});

test('successful unassignment only requests a restart while the component is pending restart', async () => {
  const profile = { ...defaultProfile('openmax'), enabled: true };
  for (const state of ['unisolated', 'pending_restart']) {
    const { ui, nodes, dialogs, posts } = drawer(hostDetail({ profile, isolation: { state: 'sandboxed' } }), {
      allowDialogs: true,
      saveAnswer: body => ({
        ok: true, status: 200, body: { profile: body, isolation: { state } },
      }),
    });
    await ui.openComponent('openmax');
    nodes().find(node => node.tagName === 'BUTTON' && node.textContent === 'wb.cs.sbx.action.unassign').dispatch('click');
    dialogs.at(-1).ok.dispatch('click');
    await tick();
    assert.deepEqual(posts, state === 'pending_restart' ?
      [{ target: '/api/sandbox/components/openmax/restart', body: {} }] : [], state);
  }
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

const networkEndpoint = '/api/sandbox/network-errors';
const networkEntry = {
  id: 'dns-1', component: 'openmax', domain: 'api.example.com', errorCode: 'ETIMEOUT', count: 42,
  firstSeen: '2026-12-15T14:10:28.000Z', lastSeen: '2026-12-15T14:11:39.000Z',
};
const networkPage = (items, nextCursor = null) => ({ ok: true, status: 200, body: { items, nextCursor } });

function networkSection(...responses) {
  const document = createDocument();
  const section = document.createElement('section');
  section.querySelector = selector => section.querySelectorAll(selector)[0] ?? null;
  const requests = [];
  const denied = { id: 'denied', source: 'component:openmax', action: 'network.connect', target: 'restricted.example.com',
    reasonCode: 'DOMAIN_NOT_ALLOWED', grantable: true };
  const ui = createSandboxUi({
    document, t: key => key,
    call: async target => {
      if (target === '/api/sandbox/denied') return networkPage([denied]);
      requests.push(target);
      assert.ok(responses.length, `Unexpected request: ${target}`);
      return responses.shift();
    },
    rerender() {
      section.hidden = !ui.hasNetworkErrorsView();
      if (!section.hidden) ui.renderNetworkErrors(section);
    },
  });
  return { ui, document, section, requests,
    rows: () => allNodes(section).filter(node => node.dataset.networkError),
    more: () => section.querySelector('.cs-network-more') };
}

test('a DNS error shows all six fields and only the section refresh control', async () => {
  const { ui, section, rows, requests } = networkSection(networkPage([networkEntry]));
  await ui.loadNetworkErrors();
  assert.deepEqual(requests, [networkEndpoint]);
  assert.equal(section.hidden, false);
  assert.equal(rows().length, 1);
  const nodes = allNodes(rows()[0]);
  assert.deepEqual(nodes.filter(node => node.tagName === 'SPAN').map(node => node.textContent),
    [networkEntry.component, networkEntry.domain]);
  assert.deepEqual(nodes.filter(node => node.tagName === 'DD').map(node => node.textContent),
    [networkEntry.errorCode, String(networkEntry.count), formatZoned(networkEntry.firstSeen), formatZoned(networkEntry.lastSeen)]);
  assert.deepEqual(allNodes(section).filter(node => node.tagName === 'BUTTON').map(node => node.textContent),
    ['wb.cs.sbx.denied.refresh']);
  assert.equal(nodes.some(node => node.tagName === 'A'), false);
});

test('an empty network collection shows the empty state without a failure', async () => {
  const { ui, section, rows } = networkSection(networkPage([]));
  await ui.loadNetworkErrors();
  assert.equal(section.hidden, false);
  assert.match(section.textContent, /wb\.cs\.sbx\.network\.empty/);
  assert.equal(section.querySelector('.cs-error'), null);
  assert.deepEqual(rows(), []);
});

test('network errors hide the section for 404 and 403 without losing denied requests', async () => {
  for (const status of [404, 403]) {
    const { ui, document, section } = networkSection({ ok: false, status, body: null });
    await ui.loadNetworkErrors();
    assert.equal(ui.hasNetworkErrorsView(), false, String(status));
    assert.equal(section.hidden, true, String(status));
    await ui.loadDenied();
    const denied = document.createElement('section');
    ui.renderDenied(denied);
    const row = allNodes(denied).find(node => node.dataset.denied === 'denied');
    assert.ok(allNodes(row).some(node => node.tagName === 'BUTTON' && node.textContent === 'wb.cs.sbx.denied.review'));
  }
});

test('a failed network request shows the error state and leaves the section visible', async () => {
  const { ui, section, rows } = networkSection({ ok: false, status: 500, body: null });
  await ui.loadNetworkErrors();
  assert.equal(section.hidden, false);
  assert.equal(section.querySelector('.cs-error')?.textContent, 'wb.cs.sbx.network.failed');
  assert.doesNotMatch(section.textContent, /wb\.cs\.sbx\.network\.empty/);
  assert.deepEqual(rows(), []);
});

test('loading more network errors appends new IDs and replaces rows with overlapping IDs', async () => {
  const secondEntry = { ...networkEntry, id: 'dns-2', domain: 'updates.example.com' };
  const { ui, rows, more, requests } = networkSection(networkPage([networkEntry], 'next/page'),
    networkPage([{ ...networkEntry, count: 43 }, secondEntry]));
  await ui.loadNetworkErrors();
  more().dispatch('click');
  await tick();
  assert.deepEqual(requests, [networkEndpoint, networkEndpoint + '?cursor=next%2Fpage']);
  assert.deepEqual(rows().map(node => node.dataset.networkError), [networkEntry.id, secondEntry.id]);
  assert.ok(allNodes(rows()[0]).some(node => node.tagName === 'DD' && node.textContent === '43'));
  assert.equal(more(), null);
});

test('an invalid network cursor replaces the old rows with the first page', async () => {
  const freshEntry = { ...networkEntry, id: 'dns-fresh', domain: 'fresh.example.com' };
  const { ui, section, rows, more, requests } = networkSection(
    networkPage([networkEntry], 'expired'), { ok: false, status: 400, body: { error: { code: 'invalid_cursor' } } },
    networkPage([freshEntry], 'fresh-cursor'), networkPage([]));
  await ui.loadNetworkErrors();
  more().dispatch('click');
  await tick();
  assert.deepEqual(requests, [networkEndpoint, networkEndpoint + '?cursor=expired', networkEndpoint]);
  assert.deepEqual(rows().map(node => node.dataset.networkError), [freshEntry.id]);
  assert.equal(section.querySelector('.cs-error'), null);
  more().dispatch('click');
  await tick();
  assert.equal(requests.at(-1), networkEndpoint + '?cursor=fresh-cursor');
});

test('switching machines clears network rows and ignores a late page or cursor recovery', async () => {
  const fresh = { ...networkEntry, id: 'dns-new-machine' };
  const stale = { ...networkEntry, id: 'dns-old-machine' };
  const invalid = { ok: false, status: 400, body: { error: { code: 'invalid_cursor' } } };
  for (const duringRecovery of [false, true]) {
    const pending = Promise.withResolvers();
    const oldResponses = duringRecovery ? [invalid, pending.promise] : [pending.promise];
    const { ui, section, rows, requests } = networkSection(
      networkPage([networkEntry], 'old-cursor'), ...oldResponses, networkPage([fresh]));
    const ids = () => rows().map(row => row.dataset.networkError);
    await ui.loadNetworkErrors();
    assert.deepEqual(ids(), [networkEntry.id]);
    const oldLoad = ui.loadNetworkErrors('old-cursor');
    await tick();
    const expectedRequests = [networkEndpoint, networkEndpoint + '?cursor=old-cursor'];
    if (duringRecovery) expectedRequests.push(networkEndpoint);
    assert.deepEqual(requests, expectedRequests);

    ui.reset();
    ui.renderNetworkErrors(section);
    assert.deepEqual(ids(), [], 'the previous machine rows clear immediately');
    await ui.loadNetworkErrors();
    assert.deepEqual(ids(), [fresh.id], 'the new machine loads while the previous response is pending');
    pending.resolve(networkPage([stale]));
    await oldLoad;
    assert.deepEqual(ids(), [fresh.id], 'the previous response cannot change the new machine rows');
    assert.deepEqual(requests, [...expectedRequests, networkEndpoint]);
  }
});

test('both locales name and explain every grant and every all-channel scope', () => {
  const missing = [];
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    for (const { action, scoped } of Object.values(DASHBOARD_API_TIERS).flat()) {
      const title = `wb.cs.sbx.api.${action}`;
      if (!messages[title]?.trim()) missing.push(`${lang}: ${title}`);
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

test('the proxy resolution switch is written only while on and states its risk without a dialog', async () => {
  const sandboxed = network => hostDetail({ profile: { ...defaultProfile('openmax'), enabled: true, network },
    hostDefaults: null, isolation: { state: 'sandboxed', lastError: null, run: null } });
  const saved = body => ({ ok: true, status: 200, body: { ok: true, profile: body, changes: { channel: ['network'], boundary: [] },
    effect: 'immediate', isolation: { state: 'sandboxed', lastError: null, run: null } } });
  const open = async (network, options) => {
    const fixture = drawer(sandboxed(network), { saveAnswer: saved, ...options });
    await fixture.ui.openComponent('openmax');
    await tick();
    const row = () => fixture.nodes().find(node => node.tagName === 'LABEL' && node.textContent === 'wb.cs.sbx.field.proxyResolve');
    const save = () => fixture.nodes().find(node => node.tagName === 'BUTTON' && node.text === 'wb.cs.sbx.save.save');
    const flip = async checked => {
      const box = fixture.checkbox(row());
      box.checked = checked;
      box.dispatch('change');
      await tick();
    };
    return { ...fixture, row, save, flip };
  };

  // Explicit domains: no dialog; the risk is stated next to the switch, and turning it off removes the field.
  const explicit = await open({ allowDomains: ['api.telegram.org'] });
  assert.equal(explicit.checkbox(explicit.row()).checked, false);
  assert.match(explicit.text(), /wb\.cs\.sbx\.proxyResolve\.risk/);
  await explicit.flip(true);
  explicit.save().dispatch('click');
  await tick();
  assert.deepEqual(explicit.puts[0].body.network, { allowDomains: ['api.telegram.org'], proxyResolve: true });
  await explicit.flip(false);
  explicit.save().dispatch('click');
  await tick();
  assert.deepEqual(explicit.puts[1].body.network, { allowDomains: ['api.telegram.org'] });

  // "*" never qualifies a name for the proxy, so turning the switch on next to it needs no extra dialog.
  const wildcard = await open({ allowDomains: ['*', 'api.telegram.org'] }, { allowDialogs: true });
  await wildcard.flip(true);
  assert.equal(wildcard.dialogs.length, 0);
  wildcard.save().dispatch('click');
  await tick();
  assert.deepEqual(wildcard.puts[0].body.network, { allowDomains: ['*', 'api.telegram.org'], proxyResolve: true });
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
    'memory.read', 'conversations.read', 'terminal.read', 'stt.use', 'tts.use', 'infer.use'];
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

// ─── Host to Sandbox switch ───
const switchDetail = (overrides = {}) => hostDetail({
  switch: { eligible: true, reason: null, items: [
    { id: 'env:API_TOKEN', kind: 'env', value: 'API_TOKEN', sensitive: false },
    { id: 'domain:*', kind: 'domain', value: '*', sensitive: false, wildcard: true },
    { id: 'dashboard:memory.write', kind: 'dashboard', value: { action: 'memory.write' }, sensitive: true },
  ], schedules: [], legacySchedules: [], tasksDigest: 'tasks-digest-1' },
  operation: null,
  ...overrides,
});
const sandboxedDetail = (overrides = {}) => hostDetail({ profile: { ...defaultProfile('openmax'), enabled: true }, switch: null,
  isolation: { state: 'sandboxed', lastError: null, run: null }, hostDefaults: null, operation: null, ...overrides });
const operation = (status, extra = {}) => ({ kind: 'switch', opId: 'switch-1', phase: status === 'running' ? 'preparing' : status,
  status, initiator: 'dashboard', startedAt: '2026-12-21T07:00:00.000Z', updatedAt: '2026-12-21T07:00:05.000Z',
  finishedAt: status === 'running' || status === 'recovering' ? null : '2026-12-21T07:03:00.000Z', failure: null, rollback: null, ...extra });
const accepted = op => ({ ok: true, status: 202, body: { ok: true, operation: op } });
const buttonNamed = (nodes, key) => nodes.find(el => el.tagName === 'BUTTON' && el.textContent === key);
const change = (box, checked) => { box.checked = checked; box.dispatch('change'); };
const opLine = f => f.nodes().find(el => el.dataset?.switchOp);
// Opens the switch dialog, acknowledges the sensitive row and confirms.
async function confirmSwitch(f) {
  buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const dialog = f.dialogs.at(-1);
  change(f.checkbox(allNodes(dialog.content).find(el => el.classList.contains('cs-sbx-warn'))), true);
  dialog.ok.dispatch('click');
  await tick();
  return dialog;
}

test('a restart answered after the page left (or switched machine) does not tell the page anything', async () => {
  // The page tests cover restarts that succeed, fail, or finish after another component opened; only this drawer test
  // closes the visit while the restart is pending.
  const late = deferred();
  const left = drawer(hostDetail({ profile: { ...defaultProfile('openmax'), enabled: true }, isolation: { state: 'pending_restart' } }),
    { postAnswer: () => late.promise });
  await left.ui.openComponent('openmax');
  buttonNamed(left.nodes(), 'wb.cs.sbx.action.restart').dispatch('click');
  left.ui.reset();
  late.resolve({ ok: true, status: 200, body: {} });
  await tick();
  assert.deepEqual(left.changed, []);
});

test('operationView maps each recorded switch state to what the drawer shows', () => {
  const cases = [
    [operation('running', { phase: 'pending' }), true, 'preparing'],
    [operation('running', { phase: 'preparing' }), true, 'preparing'],
    [operation('running', { phase: 'installing' }), true, 'installing'],
    [operation('running', { phase: 'switching' }), true, 'switching'],
    [operation('recovering', { phase: 'switching' }), true, 'recovering'],
    [operation('switched'), false, 'switched'],
    [operation('restart_pending'), false, 'restartPending'],
    [operation('interrupted', { phase: 'installing' }), false, 'interrupted'],
    [operation('failed', { rollback: 'none' }), false, 'failed'],
    [operation('failed', { rollback: 'succeeded' }), false, 'failed'],
    [operation('failed', { rollback: 'failed' }), false, 'failedStuck'],
  ];
  for (const [op, active, key] of cases) {
    const view = operationView(op);
    assert.equal(view.active, active, `${op.status}/${op.phase}`);
    assert.equal(view.key, key, `${op.status}/${op.phase}`);
    assert.equal(view.at, active ? null : op.finishedAt, `${op.status}/${op.phase}`);
  }
  assert.equal(operationView(null), null);
  assert.equal(operationView({ ...operation('running'), kind: 'upgrade' }), null);
  assert.equal(operationView(operation('unknown')), null);
  const failed = operationView(operation('failed', { failure: 'npm_install_failed', rollback: 'none' }));
  assert.equal(failed.failure, 'npm_install_failed');
  assert.equal(failed.rollback, 'none');
});

test('the switch dialog checks every item, gates sensitive ones and sends every item with the unticked ones declined', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = drawer(switchDetail(), { allowDialogs: true, postAnswer: () => accepted(operation('running', { phase: 'pending' })) });
  await f.ui.openComponent('openmax');
  buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const dialog = f.dialogs.at(-1);
  const { content, ok } = dialog;
  const row = id => allNodes(content).find(el => el.dataset.switchItem === id);
  const ids = ['env:API_TOKEN', 'domain:*', 'dashboard:memory.write'];
  for (const id of ids) assert.equal(f.checkbox(row(id)).checked, true, id);
  const warn = allNodes(content).find(el => el.classList.contains('cs-sbx-warn'));
  const ack = f.checkbox(warn);
  assert.equal(warn.hidden, false);
  assert.equal(ok.disabled, true);

  change(f.checkbox(row('dashboard:memory.write')), false);
  assert.equal(warn.hidden, true);
  assert.equal(ok.disabled, false);
  change(f.checkbox(row('dashboard:memory.write')), true);
  assert.equal(ok.disabled, true);
  change(ack, true);
  assert.equal(ok.disabled, false);

  change(f.checkbox(row('env:API_TOKEN')), false);
  ok.dispatch('click');
  await tick();
  assert.deepEqual(f.posts, [{ target: '/api/sandbox/components/openmax/switch', body: { items: ids, decline: ['env:API_TOKEN'], tasksDigest: 'tasks-digest-1' } }]);
  assert.equal(f.puts.length, 0);
  assert.equal(dialog.closed, true, 'an accepted switch closes the dialog');
});

test('the switch dialog shows Core\'s upstream proxy warning before confirming, in both locales, and only when there is one', async () => {
  const detailText = 'The sandbox gateway no longer reads PROXY. Set HTTPS_PROXY (and HTTP_PROXY if needed).';
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const t = (key, params = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
    assert.ok(messages['wb.cs.sbx.switch.proxyWarning']?.includes('{detail}'), lang);
    const base = switchDetail();
    const f = drawer(switchDetail({ switch: { ...base.switch, proxyWarning: detailText } }), { t, allowDialogs: true });
    await f.ui.openComponent('openmax');
    buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']).dispatch('click');
    const { content, ok } = f.dialogs.at(-1);
    const warn = allNodes(content).find(el => el.dataset.switchProxyWarning !== undefined);
    assert.ok(warn, lang);
    assert.equal(warn.textContent, t('wb.cs.sbx.switch.proxyWarning', { detail: detailText }), lang);
    assert.ok(warn.classList.contains('cs-warn'), lang);
    assert.equal(content.children.at(-1), warn, `${lang}: the warning is the last thing above the confirm button`);
    assert.equal(ok.disabled, true, `${lang}: the warning does not replace the sensitive-grant acknowledgement`);

    const quiet = drawer(switchDetail(), { t, allowDialogs: true });
    await quiet.ui.openComponent('openmax');
    buttonNamed(quiet.nodes(), messages['wb.cs.sbx.action.assign']).dispatch('click');
    assert.equal(allNodes(quiet.dialogs.at(-1).content).find(el => el.dataset.switchProxyWarning !== undefined), undefined, lang);
  }
});

test('the switch dialog lists schedules and marks legacy tasks that stay unchanged', async () => {
  const schedules = [
    { id: 'sync', run: 'openmax-sync', args: ['--quiet'], cron: '0 * * * *', timeout: '5m', timeoutSeconds: 300, mode: 'sandbox' },
    { id: 'poll', run: 'openmax-poll', args: [], every: '10m', intervalSeconds: 600, mode: 'sandbox' },
  ];
  const legacySchedules = [
    { id: 'task-a', name: 'nightly', command: '~/zylos/bin/openmax-sync', status: 'pending', updated_at: 1 },
    { id: 'task-b', name: 'busy', command: 'node ~/zylos/.claude/skills/openmax/run.js', status: 'running', updated_at: 2 },
    { id: 'task-c', name: 'stopped', command: 'node ~/zylos/.claude/skills/openmax/old.js', status: 'paused', updated_at: 3 },
  ];
  const base = switchDetail();
  const f = drawer(switchDetail({ switch: { ...base.switch, schedules, legacySchedules } }), { allowDialogs: true });
  await f.ui.openComponent('openmax');
  buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const nodes = allNodes(f.dialogs.at(-1).content);
  assert.deepEqual(nodes.map(el => el.dataset.switchSchedule).filter(Boolean), ['sync', 'poll']);
  const legacy = nodes.filter(el => el.dataset.switchLegacyTask);
  assert.deepEqual(legacy.map(el => el.dataset.switchLegacyTask), ['task-a', 'task-b', 'task-c']);
  assert.deepEqual(legacy.map(el => el.textContent.includes('wb.cs.sbx.switch.notPaused')), [false, false, true]);

  const quiet = drawer(switchDetail(), { allowDialogs: true });
  await quiet.ui.openComponent('openmax');
  buttonNamed(quiet.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const quietNodes = allNodes(quiet.dialogs.at(-1).content);
  for (const key of ['wb.cs.sbx.switch.schedules', 'wb.cs.sbx.switch.legacy']) {
    assert.ok(!quietNodes.some(el => el.textContent === key));
  }
});

test('while a switch runs the drawer shows its step and keeps the assign button and Save locked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = drawer(switchDetail(), { allowDialogs: true, postAnswer: () => accepted(operation('running', { phase: 'pending' })) });
  await f.ui.openComponent('openmax');
  await confirmSwitch(f);
  assert.equal(opLine(f).dataset.switchOp, 'preparing');
  assert.equal(opLine(f).getAttribute('aria-busy'), 'true');
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.switching').disabled, true);
  // An edit would change the profile the switch is about to write, so Save waits for the switch.
  change(f.nodes().find(el => el.dataset?.grantControl === 'memory.list'), true);
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.save.undo').disabled, false, 'the draft is dirty');
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.save.save').disabled, true);
  assert.ok(f.text().includes('wb.cs.sbx.save.switchingHint'));
});

test('an accepted switch is followed through its steps until it ends in the sandbox', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = switchDetail();
  const f = drawer(current, { allowDialogs: true, detailAnswer: () => current,
    postAnswer: () => accepted(operation('running', { phase: 'pending' })) });
  await f.ui.openComponent('openmax');
  await confirmSwitch(f);
  const reads = f.reads.length;

  current = switchDetail({ operation: operation('running', { phase: 'installing' }) });
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(f.reads.length, reads + 1);
  assert.equal(opLine(f).dataset.switchOp, 'installing');

  current = switchDetail({ operation: operation('running', { phase: 'switching' }) });
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(opLine(f).dataset.switchOp, 'switching');
  assert.deepEqual(f.changed, [], 'a running switch does not tell the page its process changed');

  change(f.nodes().find(el => el.dataset?.grantControl === 'memory.list'), true);
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.save.undo').disabled, false, 'an edit made during the switch');

  current = sandboxedDetail({ operation: operation('switched') });
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(opLine(f).dataset.switchOp, 'switched', 'the drawer that watched it shows the result');
  assert.ok(f.text().includes('wb.cs.sbx.op.switched'));
  assert.ok(buttonNamed(f.nodes(), 'wb.cs.sbx.action.unassign'));
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.save.undo').disabled, true, 'the draft restarts from the profile the switch saved');
  assert.deepEqual(f.changed, ['openmax'], 'the end of the watched switch tells the page once');

  const done = f.reads.length;
  t.mock.timers.tick(SWITCH_POLL_MS * 3);
  await tick();
  assert.equal(f.reads.length, done, 'polling stops once the switch has ended');
  assert.deepEqual(f.changed, ['openmax']);
});

test('a drawer opened on a switch started elsewhere shows it, polls it and unlocks when it fails', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = switchDetail({ operation: operation('running', { phase: 'installing', initiator: 'cli' }) });
  const f = drawer(current, { detailAnswer: () => current });
  await f.ui.openComponent('openmax');
  assert.equal(opLine(f).dataset.switchOp, 'installing');
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.switching').disabled, true);

  current = switchDetail({ operation: operation('failed', { initiator: 'cli', rollback: 'succeeded', failure: 'SANDBOX_SWITCH_INTERRUPTED' }) });
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(opLine(f).dataset.switchOp, 'failed');
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').disabled, false);
});

test('a switch Core is recovering keeps every action locked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = drawer(switchDetail({ operation: operation('recovering', { phase: 'switching' }) }));
  await host.ui.openComponent('openmax');
  assert.equal(opLine(host).dataset.switchOp, 'recovering');
  assert.equal(buttonNamed(host.nodes(), 'wb.cs.sbx.action.switching').disabled, true);

  // The new code may already be in place when the switch process died; removing it now would race the recovery.
  const sandboxed = drawer(sandboxedDetail({ operation: operation('recovering', { phase: 'switching' }) }));
  await sandboxed.ui.openComponent('openmax');
  assert.equal(opLine(sandboxed).dataset.switchOp, 'recovering');
  assert.equal(buttonNamed(sandboxed.nodes(), 'wb.cs.sbx.action.unassign').disabled, true);
});

test('a failed switch says whether the component is back on the host, why in plain words, and when', async () => {
  const t = (key, params = {}) => (Object.keys(params).length ? `${key}${JSON.stringify(params)}` : key);
  const finishedAt = '2026-12-21T07:03:00.000Z';
  const back = drawer(switchDetail({ operation: operation('failed', { rollback: 'succeeded', failure: 'npm_install_failed' }) }), { t });
  await back.ui.openComponent('openmax');
  const line = opLine(back);
  assert.equal(line.dataset.switchOp, 'failed');
  assert.ok(line.classList.contains('cs-error'));
  assert.ok(line.textContent.includes('wb.cs.sbx.op.why.npm_install_failed'));
  assert.ok(!line.textContent.includes('wb.cs.sbx.op.code'));
  assert.ok(line.textContent.includes(JSON.stringify({ time: formatZoned(finishedAt) })));
  assert.equal(buttonNamed(back.nodes(), 'wb.cs.sbx.action.assign').disabled, false);

  const reasonOf = async failure => {
    const f = drawer(switchDetail({ operation: operation('failed', { rollback: 'succeeded', failure }) }), { t });
    await f.ui.openComponent('openmax');
    return opLine(f).textContent;
  };
  assert.ok((await reasonOf('SCHEDULE_RUNNING')).includes('wb.cs.sbx.op.why.SCHEDULE_RUNNING'));
  const generic = await reasonOf('sandbox_switch_failed');
  assert.ok(!generic.includes('sandbox_switch_failed') && !generic.includes('wb.cs.sbx.op.why'));
  assert.ok((await reasonOf('ENOSPC')).includes(`wb.cs.sbx.op.code${JSON.stringify({ code: 'ENOSPC' })}`));

  const stuck = drawer(switchDetail({ operation: operation('failed', { rollback: 'failed', failure: 'SANDBOX_SWITCH_INTERRUPTED' }) }), { t });
  await stuck.ui.openComponent('openmax');
  assert.equal(opLine(stuck).dataset.switchOp, 'failedStuck');
});

test('an interrupted switch stays shown and the component can be moved again', async () => {
  const f = drawer(switchDetail({ operation: operation('interrupted', { phase: 'installing' }) }));
  await f.ui.openComponent('openmax');
  assert.equal(opLine(f).dataset.switchOp, 'interrupted');
  assert.ok(opLine(f).classList.contains('cs-error'));
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').disabled, false);
});

test('a finished switch the drawer did not watch leaves no notice behind', async () => {
  for (const status of ['switched', 'restart_pending']) {
    const f = drawer(sandboxedDetail({ operation: operation(status) }));
    await f.ui.openComponent('openmax');
    assert.equal(opLine(f), undefined, status);
  }
});

test('a refused switch shows its reason in both locales and keeps the dialog open and usable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Each refusal as the route sends it: invalid_request is a bare string, the others carry a code and a message.
  const refusals = [[400, 'invalid_request'], [409, 'already_sandboxed'], [409, 'switch_items_changed'], [409, 'switch_tasks_changed'],
    [400, 'unknown_item'], [409, 'operation_in_progress'], [409, 'UPGRADE_IN_PROGRESS'], [409, 'UPGRADE_IN_PROGRESS', { phase: 'install' }, 'wb.cs.sbx.err.core_upgrading'],
    [409, 'UPGRADE_IN_PROGRESS', { phase: 'restart', waiting: 2 }, 'wb.cs.sbx.err.core_upgrading'],
    [503, 'UPGRADE_STATE_UNREADABLE', {}, 'result.upgrade_state_unreadable'],
    [502, 'switch_start_failed'],
    // An unexpected server error arrives as the generic 500 body; its English message must not reach the dialog.
    [500, 'internal_error', { message: 'Request failed' }]];
  for (const lang of ['en', 'zh']) {
    // Real messages: an error code is shown by its own text only when the page has a translation for it.
    const messages = Object.assign(
      JSON.parse(readFileSync(new URL(`../public/i18n/${lang}.json`, import.meta.url), 'utf8')),
      JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8')),
    );
    for (const [status, code, details, key = `wb.cs.sbx.err.${code}`] of refusals) {
      assert.ok(messages[key], `${lang} ${key}`);
      const body = code === 'invalid_request' ? { error: code } : { error: { code, message: `Core text for ${code}`, ...details } };
      const f = drawer(switchDetail(), { allowDialogs: true, t: key => messages[key] ?? key,
        postAnswer: () => ({ ok: false, status, body }) });
      await f.ui.openComponent('openmax');
      buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']).dispatch('click');
      const dialog = f.dialogs.at(-1);
      change(f.checkbox(allNodes(dialog.content).find(el => el.classList.contains('cs-sbx-warn'))), true);
      dialog.ok.dispatch('click');
      await tick();
      assert.equal(dialog.result.textContent, messages[key], `${lang} ${key}`);
      assert.notEqual(dialog.result.textContent, body.error?.message, `${lang} ${key} shows its own text, not the server message`);
      assert.equal(dialog.closed, false);
      assert.equal(dialog.ok.disabled, false);
      assert.ok(buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']));
      const reads = f.reads.length;
      t.mock.timers.tick(SWITCH_POLL_MS);
      await tick();
      assert.equal(f.reads.length, reads, 'a refused switch starts no polling');
    }
  }
});

test('after Core refuses a changed preview, the next switch dialog shows the current tasks and sends their digest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = switchDetail();
  const answers = [{ ok: false, status: 409, body: { error: { code: 'switch_tasks_changed', message: 'changed' } } },
    accepted(operation('running', { phase: 'pending' }))];
  const f = drawer(current, { allowDialogs: true, detailAnswer: () => current, postAnswer: () => answers.shift() });
  await f.ui.openComponent('openmax');
  // A host task that runs the component's code appears after the drawer read the preview.
  current = switchDetail({ switch: { ...current.switch, tasksDigest: 'tasks-digest-2',
    legacySchedules: [{ id: 'task-new', name: 'late', command: '~/zylos/bin/openmax-sync', status: 'pending', updated_at: 4 }] } });
  const first = await confirmSwitch(f);
  // The refusal text itself is checked with the real translations in the refused-switch test.
  assert.equal(first.closed, false);
  assert.equal(first.result.hidden, false);
  await tick();

  const second = await confirmSwitch(f);
  assert.ok(allNodes(second.content).some(el => el.dataset.switchLegacyTask === 'task-new'));
  assert.deepEqual(f.posts.map(({ body }) => body.tasksDigest), ['tasks-digest-1', 'tasks-digest-2']);
  assert.equal(second.closed, true);
});

test('an accepted switch answered after the drawer was reopened does not touch the new drawer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const f = drawer(switchDetail(), { allowDialogs: true, postAnswer: () => pending.promise });
  await f.ui.openComponent('openmax');
  await confirmSwitch(f);
  assert.equal(f.posts.length, 1);

  // The owner moves to another machine and back before the answer arrives; the new drawer reads its own detail.
  f.ui.reset();
  await f.ui.openComponent('openmax');
  pending.resolve(accepted(operation('running', { phase: 'pending' })));
  await tick();
  assert.equal(opLine(f), undefined);
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').disabled, false);
  const reads = f.reads.length;
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(f.reads.length, reads, 'no polling was started for the old drawer');
});

test('closing the drawer stops polling a running switch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = drawer(switchDetail({ operation: operation('running', { phase: 'installing' }) }));
  await f.ui.openComponent('openmax');
  f.ui.closeComponent();
  const reads = f.reads.length;
  t.mock.timers.tick(SWITCH_POLL_MS * 2);
  await tick();
  assert.equal(f.reads.length, reads);
});

test('an ineligible component cannot be switched and the drawer says why in both locales', async () => {
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const t = (key, params = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
    for (const reason of ['NOT_A_SERVICE', 'HOST_SERVICES_MISMATCH',
      'PROVIDER_HOST_REQUIRED']) {
      const f = drawer(switchDetail({ switch: { eligible: false, reason, items: [] } }), { t });
      await f.ui.openComponent('openmax');
      assert.equal(buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']).disabled, true);
      const why = messages[`wb.cs.sbx.switch.reason.${reason}`];
      assert.ok(why, `${lang} ${reason}`);
      assert.ok(f.text().includes(t('wb.cs.sbx.err.switch_not_eligible', { reason: why })), `${lang} ${reason}`);
    }
  }
});

test('a machine whose Dashboard has no switch endpoint cannot be switched and the drawer says so in both locales', async () => {
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const detail = hostDetail();
    assert.equal('switch' in detail, false);
    const f = drawer(detail, { allowDialogs: true, t: key => messages[key] ?? key });
    await f.ui.openComponent(detail.name);
    const assign = buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']);
    assert.equal(assign.disabled, true, lang);
    assert.ok(messages['wb.cs.sbx.switch.outdated'], lang);
    assert.ok(f.text().includes(messages['wb.cs.sbx.switch.outdated']), lang);
    assert.ok(!f.text().includes(messages['wb.cs.sbx.switch.unavailable']), lang);
  }
  // A Host component whose switch preview Core could not read still says to look again later.
  const f = drawer(switchDetail({ switch: null }));
  await f.ui.openComponent('openmax');
  assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').disabled, true);
  assert.ok(f.text().includes('wb.cs.sbx.switch.unavailable'));
});

test('the switch dialog stays locked while its request is pending and unlocks when it is refused', async t => {
  // Mocked so that a switch shown by mistake cannot leave a real poll running.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const f = drawer(switchDetail(), { allowDialogs: true, postAnswer: () => pending.promise });
  await f.ui.openComponent('openmax');
  buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const { content, ok } = f.dialogs.at(-1);
  const boxes = () => allNodes(content).filter(el => el.tagName === 'INPUT');
  const ack = f.checkbox(allNodes(content).find(el => el.classList.contains('cs-sbx-warn')));
  change(ack, true);
  ok.dispatch('click');
  await tick();
  assert.equal(ok.disabled, true);
  assert.ok(boxes().every(box => box.disabled), 'every pick and acknowledgement is locked');
  // A change event that still reaches the dialog cannot re-enable confirm or start a second request.
  change(f.checkbox(allNodes(content).find(el => el.dataset.switchItem === 'env:API_TOKEN')), false);
  assert.equal(ok.disabled, true);
  ok.dispatch('click');
  await tick();
  assert.equal(f.posts.length, 1);

  pending.resolve({ ok: false, status: 409, body: { error: { code: 'already_sandboxed' } } });
  await tick();
  assert.ok(boxes().every(box => !box.disabled), 'a refused request unlocks the dialog');
  assert.equal(ok.disabled, false);
});

test('a switch that turned ineligible is refused with its reason in both locales', async () => {
  for (const lang of ['en', 'zh']) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const t = (key, params = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
    const f = drawer(switchDetail(), { allowDialogs: true, t, postAnswer: () => ({ ok: false, status: 409,
      body: { error: { code: 'switch_not_eligible', message: 'This component cannot switch to Sandbox.', reason: 'HOST_SERVICES_MISMATCH' } } }) });
    await f.ui.openComponent('openmax');
    buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']).dispatch('click');
    const dialog = f.dialogs.at(-1);
    change(f.checkbox(allNodes(dialog.content).find(el => el.classList.contains('cs-sbx-warn'))), true);
    dialog.ok.dispatch('click');
    await tick();
    const why = messages['wb.cs.sbx.switch.reason.HOST_SERVICES_MISMATCH'];
    assert.ok(why, lang);
    assert.equal(dialog.result.textContent, t('wb.cs.sbx.err.switch_not_eligible', { reason: why }), lang);
    assert.equal(dialog.closed, false);
  }
});

test('a switch Core reports as already over when it accepts it is read again and shown as the drawer\'s result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [answered, after, key] of [
    [operation('switched'), sandboxedDetail({ operation: operation('switched') }), 'switched'],
    [operation('restart_pending'), sandboxedDetail({ operation: operation('restart_pending') }), 'restartPending'],
    [null, sandboxedDetail({ operation: operation('switched') }), 'switched'],
    [operation('failed', { failure: 'npm_install_failed', rollback: 'none' }),
      switchDetail({ operation: operation('failed', { failure: 'npm_install_failed', rollback: 'none' }) }), 'failed'],
  ]) {
    let current = switchDetail();
    const f = drawer(current, { allowDialogs: true, detailAnswer: () => current, postAnswer: () => accepted(answered) });
    await f.ui.openComponent('openmax');
    const reads = f.reads.length;
    current = after;
    await confirmSwitch(f);
    await tick();
    assert.equal(f.reads.length, reads + 1, `${key}: the detail is read at once, without waiting for a poll`);
    assert.equal(opLine(f)?.dataset.switchOp, key, `${key}: the drawer that started it shows the result`);
    assert.deepEqual(f.changed, ['openmax'], `${key}: the reread result tells the page its process changed`);
    if (key !== 'failed') {
      assert.ok(buttonNamed(f.nodes(), 'wb.cs.sbx.action.unassign'), `${key}: the drawer shows the sandbox profile`);
      assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign'), undefined, key);
    }
    t.mock.timers.tick(SWITCH_POLL_MS * 2);
    await tick();
    assert.equal(f.reads.length, reads + 1, `${key}: nothing is polled after that`);
  }
});

test('a switch Core reports as already over keeps being read when that read fails, with the actions locked meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const failure of [failedRead(undefined, { error: { code: 'network', message: 'offline' } }),
    failedRead(503, { error: { code: 'unavailable', message: 'busy' } })]) {
    let current = switchDetail();
    const f = drawer(current, { allowDialogs: true, detailAnswer: () => current, postAnswer: () => accepted(operation('switched')) });
    await f.ui.openComponent('openmax');
    const reads = f.reads.length;
    current = failure;
    await confirmSwitch(f);
    await tick();
    assert.equal(f.reads.length, reads + 1, 'the detail is read at once');
    assert.deepEqual(f.changed, [], 'a failed read does not tell the page its process changed');
    const assign = buttonNamed(f.nodes(), 'wb.cs.sbx.action.switching');
    assert.ok(assign?.disabled, 'the stale host profile cannot be acted on');
    current = sandboxedDetail({ operation: operation('switched') });
    t.mock.timers.tick(SWITCH_POLL_MS);
    await tick();
    assert.equal(f.reads.length, reads + 2, 'the failed read is retried');
    assert.deepEqual(f.changed, ['openmax'], 'the successful retry tells the page once');
    assert.equal(opLine(f)?.dataset.switchOp, 'switched');
    assert.ok(buttonNamed(f.nodes(), 'wb.cs.sbx.action.unassign'), 'the drawer shows the sandbox profile');
    assert.equal(buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign'), undefined);
    t.mock.timers.tick(SWITCH_POLL_MS * 2);
    await tick();
    assert.equal(f.reads.length, reads + 2, 'nothing is polled after a successful read');
    assert.deepEqual(f.changed, ['openmax'], 'and only once');
  }
});

test('an accepted switch closes only its own dialog, not one opened while it was pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const f = drawer(switchDetail(), { allowDialogs: true, postAnswer: () => pending.promise });
  await f.ui.openComponent('openmax');
  const first = await confirmSwitch(f);
  first.close(); // Cancel or Escape while the request is pending
  buttonNamed(f.nodes(), 'wb.cs.sbx.action.assign').dispatch('click');
  const second = f.dialogs.at(-1);
  assert.notEqual(second, first);
  pending.resolve(accepted(operation('running', { phase: 'pending' })));
  await tick();
  assert.equal(second.closed, false, 'the replacement dialog stays open');
  assert.equal(opLine(f).dataset.switchOp, 'preparing', 'the drawer still follows the accepted switch');
});

test('a poll answered after the drawer was closed and reopened does not overwrite the new drawer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred();
  const answers = [switchDetail({ operation: operation('running', { phase: 'installing' }) }), late.promise,
    switchDetail({ operation: operation('running', { phase: 'switching' }) })];
  const f = drawer(answers[0], { detailAnswer: () => answers.shift() ?? switchDetail({ operation: operation('running', { phase: 'switching' }) }) });
  await f.ui.openComponent('openmax');
  t.mock.timers.tick(SWITCH_POLL_MS); // the first drawer's poll is now waiting for its answer
  await tick();
  f.ui.closeComponent();
  await f.ui.openComponent('openmax');
  assert.equal(opLine(f).dataset.switchOp, 'switching');
  const reads = f.reads.length;
  late.resolve(sandboxedDetail({ operation: operation('switched') }));
  await tick();
  assert.equal(opLine(f).dataset.switchOp, 'switching', 'the old answer is dropped');
  assert.ok(buttonNamed(f.nodes(), 'wb.cs.sbx.action.switching'));
  t.mock.timers.tick(SWITCH_POLL_MS);
  await tick();
  assert.equal(f.reads.length, reads + 1, 'only the new drawer polls');
});

const quotaControl = (fixture, id) => allNodes(fixture.apiRow('infer.use')).find(node => node.dataset?.quotaControl === id);

test('the drawer approves a requested inference quota and restores the default with the CLI grant shape', async () => {
  const requested = { rpm: 60, concurrency: 4 };
  const fixture = drawer(hostDetail({
    hostDefaults: [{ action: 'infer.use' }],
    inferQuota: { effective: { rpm: 30, concurrency: 2 }, source: 'default', requested },
  }), {
    saveAnswer: body => ({ ok: true, status: 200, body: { ok: true, profile: body, changes: { channel: ['dashboardApi'], boundary: [] },
      effect: 'immediate', isolation: { state: 'unisolated', lastError: null, run: null }, hostDefaults: [{ action: 'infer.use' }] } }),
  });
  const { ui, puts, nodes } = fixture;
  const save = () => nodes().find(node => node.tagName === 'BUTTON' && node.text === 'wb.cs.sbx.save.save');
  const saved = () => puts.at(-1).body.dashboardApi.filter(grant => grant.action === 'infer.use');
  await ui.openComponent('openmax');
  await tick();

  quotaControl(fixture, 'approve').dispatch('click');
  await tick();
  save().dispatch('click');
  await tick();
  assert.deepEqual(saved(), [{ action: 'infer.use', quota: requested }]);

  // The saved answer becomes the draft, so restoring the default drops the quota and keeps the grant.
  quotaControl(fixture, 'restore').dispatch('click');
  await tick();
  save().dispatch('click');
  await tick();
  assert.deepEqual(saved(), [{ action: 'infer.use' }]);
});

test('an approved inference quota survives other grant changes and goes away with its grant', async () => {
  const approved = { action: 'infer.use', quota: { rpm: 60, concurrency: 4 } };
  const f = await editable([{ action: 'instance.read' }, approved]);
  const usage = f.checkbox(f.apiRow('usage.read'));
  usage.checked = true;
  usage.dispatch('change');
  await tick();
  f.control('readOnly').dispatch('click');
  await f.accept();
  let grants = await f.saveGrants();
  assert.ok(grants.some(grant => grant.action === 'groups.read'));
  assert.deepEqual(grants.filter(grant => grant.action === 'infer.use'), [approved]);

  // Removing infer.use removes its quota; granting it again starts from the default.
  // Each lookup renders the drawer again, so tick and dispatch on the same checkbox.
  const toggleInfer = checked => { const box = f.checkbox(f.apiRow('infer.use')); box.checked = checked; box.dispatch('change'); };
  toggleInfer(false);
  await tick();
  grants = await f.saveGrants();
  assert.equal(grants.some(grant => grant.action === 'infer.use'), false);
  toggleInfer(true);
  await tick();
  grants = await f.saveGrants();
  assert.deepEqual(grants.filter(grant => grant.action === 'infer.use'), [{ action: 'infer.use' }]);
});

test('the switch dialog renders NO_SANDBOX_SECTION and systemPackages notices accurately', async () => {
  const messages = JSON.parse(readFileSync(new URL('../public/i18n/wb.en.json', import.meta.url), 'utf8'));
  const format = (key, params = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '');
  const cases = [
    {
      name: 'NO_SANDBOX_SECTION',
      switchData: { eligible: true, reason: null, items: [], notice: 'NO_SANDBOX_SECTION' },
      expectIncluded: [messages['wb.cs.sbx.switch.notice.NO_SANDBOX_SECTION']],
      expectAbsent: [messages['wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_EMPTY']],
    },
    {
      name: 'non-empty systemPackages',
      switchData: { eligible: true, reason: null, items: [], notice: null, systemPackages: { apt: ['ffmpeg'], pip: ['yt-dlp'] } },
      expectIncluded: [format('wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_DECLARED', { value: 'apt: ffmpeg; pip: yt-dlp' })],
      expectAbsent: [messages['wb.cs.sbx.switch.notice.NO_SANDBOX_SECTION'], messages['wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_EMPTY']],
    },
    {
      name: 'empty systemPackages',
      switchData: { eligible: true, reason: null, items: [], notice: null, systemPackages: { apt: [], pip: [] } },
      expectIncluded: [messages['wb.cs.sbx.switch.notice.SYSTEM_PACKAGES_EMPTY']],
      expectAbsent: [messages['wb.cs.sbx.switch.notice.NO_SANDBOX_SECTION'], '()'],
    },
  ];
  for (const c of cases) {
    const f = drawer(hostDetail({ switch: c.switchData, operation: null }), { allowDialogs: true, t: format });
    await f.ui.openComponent('openmax');
    buttonNamed(f.nodes(), messages['wb.cs.sbx.action.assign']).dispatch('click');
    const text = f.dialogs.at(-1).content.textContent;
    for (const expected of c.expectIncluded) assert.ok(text.includes(expected), `${c.name}: missing ${expected}`);
    for (const absent of c.expectAbsent) assert.ok(!text.includes(absent), `${c.name}: unexpected ${absent}`);
  }
});
