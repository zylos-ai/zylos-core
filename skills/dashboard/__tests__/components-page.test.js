import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';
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
const { createComponentsPage } = await import('../public/js/wb/components-page.js');

const NOW = Date.parse('2026-12-24T12:02:30.000Z');
const LABELS = { 'chat.activity.hours': '{h}h {m}m', 'chat.activity.seconds': '{s}s', 'chat.activity.minutes': '{m}m {s}s' };
const t = key => LABELS[key] ?? key;

// The fixture DOM plus the few document and element methods the whole page calls.
function pageDocument() {
  const document = createDocument();
  const makeElement = document.createElement;
  const matches = (node, selector) => selector.split(',').some(part => node.classList?.contains(part.trim().replace(/^\./, '')));
  const querySelector = function (selector) {
    for (const child of this.children) {
      if (matches(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  };
  const lastChild = { get() { return this.childNodes.at(-1) ?? null; } };
  document.createElement = tag => Object.defineProperty(Object.assign(makeElement(tag), { querySelector }), 'lastChild', lastChild);
  document.createDocumentFragment = () => document.createElement('#fragment');
  document.addEventListener = () => {};
  document.removeEventListener = () => {};
  return document;
}

const json = body => ({ ok: true, status: 200, json: async () => body });

// Opens the page, clicks the component's row and returns the text shown for 「Running for」.
async function runningFor(service) {
  const document = pageDocument();
  const root = document.createElement('div');
  const item = { name: 'telegram', summary: '', version: '1.0.0', latestVersion: null, updateAvailable: false,
    source: { kind: 'github', repo: 'zylos-ai/zylos-telegram' }, service: { name: service.name, status: service.status }, localChanges: 0 };
  const detail = { name: 'telegram', version: '1.0.0', description: '', source: item.source, installedAt: null, upgradedAt: null,
    dependencies: [], dependents: [], skillDir: '/skills/telegram', dataDir: '/data/telegram', service, changes: null, update: null };
  const answers = {
    '/api/components': { items: [item], nextCursor: null, unowned: { services: [], directories: [] }, updates: null },
    '/api/skills': { items: [], nextCursor: null, counts: {} },
    '/api/components/telegram': detail,
  };
  const page = createComponentsPage({ root, t, document, now: () => NOW, request: async path => json(answers[path]) });
  page.open();
  await tick();
  const [row] = root.querySelectorAll('.cs-row');
  assert.ok(row, 'component row is listed');
  row.dispatch('click');
  await tick();
  const rows = root.querySelectorAll('.cs-kv').flatMap(list => list.children);
  const label = rows.findIndex(node => node.tagName === 'DT' && node.textContent === 'wb.cs.detail.uptime');
  assert.ok(label >= 0, 'Running for row is shown');
  page.destroy();
  return rows[label + 1].textContent;
}

// The page reads uptimeSince in the format the API sends (docs/api.md): the ISO start time of an online
// service, or null when PM2 gives no start time.
test('an online service shows how long it has run from the API uptimeSince', async () => {
  assert.equal(await runningFor({ name: 'zylos-telegram', status: 'online', uptimeSince: '2026-12-24T11:00:00.000Z' }), '1h 2m');
  assert.equal(await runningFor({ name: 'zylos-telegram', status: 'online', uptimeSince: null }), 'wb.cs.none');
});

// ─── Refreshing after a sandbox action ───
const failure = status => ({ ok: false, status, json: async () => ({ ok: false, error: { code: 'component_info_failed' } }) });
const componentItem = (name, status) => ({ name, summary: '', version: '1.0.0', latestVersion: null, updateAvailable: false,
  source: { kind: 'github', repo: `zylos-ai/zylos-${name}` }, service: { name: `zylos-${name}`, status }, localChanges: 0 });
const componentDetail = (name, uptimeSince) => ({ name, version: '1.0.0', description: '', source: null, installedAt: null,
  upgradedAt: null, dependencies: [], dependents: [], skillDir: `/skills/${name}`, dataDir: `/data/${name}`,
  service: { name: `zylos-${name}`, status: 'online', uptimeSince }, changes: null, update: null });
// A sandboxed component waiting for a restart, so the drawer offers 「重启」.
const sandboxDetail = name => ({ name, profile: { ...defaultProfile(name), enabled: true }, preview: { profile: defaultProfile(name),
  requested: { env: [], domains: [], publicWeb: [], dashboardApi: [] } }, isolation: { state: 'pending_restart', lastError: null, run: null },
  hostDefaults: null, paths: { root: '/home/owner/zylos', home: '/home/owner' }, switch: null, operation: null });
const SANDBOX_READS = {
  '/api/skills': { items: [], nextCursor: null, counts: {} },
  '/api/sandbox/support': { status: 'supported', executable: 'bwrap' },
  '/api/sandbox/components': { items: [] },
  '/api/sandbox/denied': { items: [] },
  '/api/sandbox/network-errors': { items: [], nextCursor: null },
  '/api/sandbox/components/telegram': sandboxDetail('telegram'),
  '/api/sandbox/components/openmax': sandboxDetail('openmax'),
};

// The page with the sandbox controls on. `route(method, path)` answers a request (a Response-like value, a body or a
// promise of either); unrouted reads fall back to SANDBOX_READS. `requests` lists every request as 'METHOD path'.
function sandboxPage(route, { mode = 'local' } = {}) {
  const document = pageDocument();
  const root = document.createElement('div');
  const requests = [];
  const page = createComponentsPage({ root, t, document, now: () => NOW, sandbox: () => mode,
    request: async (path, init = {}) => {
      const method = init.method ?? 'GET';
      requests.push(`${method} ${path}`);
      const answer = await (route(method, path) ?? SANDBOX_READS[path]);
      return typeof answer?.json === 'function' ? answer : json(answer);
    } });
  const nodes = () => allNodes(root);
  const button = key => nodes().find(node => node.tagName === 'BUTTON' && node.textContent === key);
  const row = name => nodes().find(node => node.classList?.contains('cs-row') && node.dataset.component === name);
  const pill = name => allNodes(row(name)).find(node => node.classList.contains('wb-pill'))?.className ?? null;
  const count = request => requests.filter(entry => entry === request).length;
  const refreshFailed = () => nodes().filter(node => node.classList?.contains('cs-refresh-failed')).length;
  function runningFor() {
    const rows = root.querySelectorAll('.cs-kv').flatMap(list => list.children);
    const label = rows.findIndex(node => node.tagName === 'DT' && node.textContent === 'wb.cs.detail.uptime');
    return label >= 0 ? rows[label + 1].textContent : null;
  }
  // The drawer's 「允许的域名」 entry box, where an owner types a domain before pressing Add.
  const domainInput = () => nodes().find(node => node.tagName === 'INPUT' && node.placeholder === 'api.example.com');
  const drawerPill = () => allNodes(root.querySelectorAll('.wb-d-top')[0]).find(node => node.classList?.contains('wb-pill'))?.className ?? null;
  return { page, root, document, requests, nodes, button, row, pill, count, refreshFailed, runningFor, domainInput, drawerPill };
}

// Queues answers per request: each call takes the next one, the last one repeats.
function answers(table) {
  const used = new Map();
  return (method, path) => {
    const list = table[`${method} ${path}`];
    if (!list) return undefined;
    const index = used.get(path + method) ?? 0;
    used.set(path + method, index + 1);
    return list[Math.min(index, list.length - 1)];
  };
}

test('a restart, answered or failed, reads the list and the open detail again in the background', async () => {
  const restartFailed = { ok: false, status: 502, json: async () => ({ ok: false, error: { code: 'restart_failed', message: 'pm2 start failed' } }) };
  for (const restart of [json({ ok: true, isolation: { state: 'sandboxed' } }), restartFailed]) {
    const f = sandboxPage(answers({
      'GET /api/components': [{ items: [componentItem('telegram', 'online')], unowned: { services: [], directories: [] }, updates: null },
        { items: [componentItem('telegram', 'stopped')], unowned: { services: [], directories: [] }, updates: null }],
      'GET /api/components/telegram': [componentDetail('telegram', '2026-12-24T11:00:00.000Z'), componentDetail('telegram', '2026-12-24T12:02:00.000Z')],
      'POST /api/sandbox/components/telegram/restart': [restart],
    }));
    f.page.open();
    await tick();
    f.row('telegram').dispatch('click');
    await tick();
    assert.equal(f.runningFor(), '1h 2m');
    f.button('wb.cs.sbx.action.restart').dispatch('click');
    await tick();
    assert.equal(f.count('GET /api/components/telegram'), 2, `restart ${restart.status}: the detail is read again`);
    assert.equal(f.runningFor(), '30s', `restart ${restart.status}: Running for comes from the new process`);
    assert.equal(f.count('GET /api/components'), 2, `restart ${restart.status}: the list is read again`);
    assert.match(f.pill('telegram'), /wb-stopped/);
    const section = f.nodes().find(node => node.classList?.contains('cs-sbx-section'));
    // The drawer's restart notice survives the refresh: 「已重启」 on success, the error on failure.
    const shown = allNodes(section).filter(node => node.getAttribute?.('role') === 'status' && !node.hidden);
    const notice = shown.find(node => node.classList.contains('cs-sbx-notice') || node.classList.contains('cs-error'));
    assert.ok(notice, `restart ${restart.status}: the restart notice stays shown`);
    if (restart.status === 502) assert.ok(notice.classList.contains('cs-error'), 'restart 502: the notice is the error');
    else assert.equal(notice.textContent, 'wb.cs.sbx.notice.restarted', 'restart 200: the notice says it restarted');
    f.page.destroy();
  }
});

test('a restart answered after the owner opened another component refreshes the list but not the other detail', async () => {
  const held = deferred();
  const f = sandboxPage(answers({
    'GET /api/components': [{ items: [componentItem('telegram', 'online'), componentItem('openmax', 'online')], unowned: { services: [], directories: [] }, updates: null },
      { items: [componentItem('telegram', 'stopped'), componentItem('openmax', 'online')], unowned: { services: [], directories: [] }, updates: null }],
    'GET /api/components/telegram': [componentDetail('telegram', '2026-12-24T11:00:00.000Z')],
    'GET /api/components/openmax': [componentDetail('openmax', '2026-12-24T12:00:00.000Z')],
    'POST /api/sandbox/components/telegram/restart': [held.promise],
  }));
  f.page.open();
  await tick();
  f.row('telegram').dispatch('click');
  await tick();
  f.button('wb.cs.sbx.action.restart').dispatch('click');
  f.row('openmax').dispatch('click');
  await tick();
  assert.equal(f.runningFor(), '2m 30s', 'the openmax detail is shown');
  const input = f.domainInput();
  assert.ok(input, 'the openmax drawer offers a domain entry');
  input.value = 'api.openmax.test';
  input.focus();
  held.resolve(json({ ok: true }));
  await tick();
  assert.ok(f.nodes().includes(input), 'the openmax drawer is not rebuilt');
  assert.equal(input.value, 'api.openmax.test', 'an unsent domain entry is kept');
  assert.equal(f.document.activeElement, input, 'focus stays in the entry');
  assert.equal(f.count('GET /api/components'), 2, 'the list is read again');
  assert.match(f.pill('telegram'), /wb-stopped/);
  assert.equal(f.count('GET /api/components/telegram'), 1, 'the closed detail is not read again');
  assert.equal(f.count('GET /api/components/openmax'), 1);
  assert.equal(f.runningFor(), '2m 30s', 'the open detail is untouched');
  f.page.destroy();
});

test('a background detail read updates the service state in place, keeping an entry being typed', async () => {
  const held = deferred(), statesHeld = deferred();
  let restarted = false;
  const route = answers({
    'GET /api/components': [{ items: [componentItem('telegram', 'online')], unowned: { services: [], directories: [] }, updates: null },
      { items: [componentItem('telegram', 'stopped')], unowned: { services: [], directories: [] }, updates: null }],
    'GET /api/components/telegram': [componentDetail('telegram', '2026-12-24T11:00:00.000Z'), held.promise],
    'POST /api/sandbox/components/telegram/restart': [json({ ok: true })],
  });
  // After the restart the isolation states are read too; that answer is held like the detail's.
  const f = sandboxPage((method, path) => (restarted && path === '/api/sandbox/components' ? statesHeld.promise : route(method, path)));
  const isolation = () => allNodes(f.row('telegram')).find(node => node.classList?.contains('cs-iso'))?.dataset.isolation ?? null;
  f.page.open();
  await tick();
  f.row('telegram').dispatch('click');
  await tick();
  const statesReads = f.count('GET /api/sandbox/components');
  restarted = true;
  f.button('wb.cs.sbx.action.restart').dispatch('click');
  await tick();
  assert.equal(f.count('GET /api/components/telegram'), 2, 'the detail is read again');
  assert.equal(f.count('GET /api/sandbox/components'), statesReads + 1, 'the isolation states are read again');
  assert.equal(f.runningFor(), '1h 2m', 'the old detail stays until the read answers');
  const input = f.domainInput();
  input.value = 'api.telegram.test';
  input.focus();
  held.resolve(json({ ...componentDetail('telegram', null), service: { name: 'zylos-telegram', status: 'stopped', uptimeSince: null } }));
  await tick();
  statesHeld.resolve(json({ items: [{ name: 'telegram', state: 'sandboxed' }] }));
  await tick();
  assert.equal(f.runningFor(), 'wb.cs.service.stopped', 'the service section shows the new state');
  assert.equal(isolation(), 'sandboxed', 'the list shows the new isolation state');
  assert.match(f.drawerPill(), /wb-stopped/, 'the drawer header shows the new state');
  assert.ok(f.nodes().includes(input), 'the rest of the drawer is not rebuilt');
  assert.equal(input.value, 'api.telegram.test');
  assert.equal(f.document.activeElement, input);
  f.page.destroy();
});

test('a failed background read keeps the list and detail shown, says so, and clears that line on the next success', async () => {
  const list = status => ({ items: [componentItem('telegram', status)], unowned: { services: [], directories: [] }, updates: null });
  const f = sandboxPage(answers({
    'GET /api/components': [list('online'), failure(502), list('stopped')],
    'GET /api/components/telegram': [componentDetail('telegram', '2026-12-24T11:00:00.000Z'), failure(502), componentDetail('telegram', '2026-12-24T12:02:00.000Z')],
    'POST /api/sandbox/components/telegram/restart': [json({ ok: true })],
  }));
  f.page.open();
  await tick();
  f.row('telegram').dispatch('click');
  await tick();
  f.button('wb.cs.sbx.action.restart').dispatch('click');
  await tick();
  assert.ok(f.row('telegram'), 'the list rows stay');
  assert.match(f.pill('telegram'), /wb-online/);
  assert.equal(f.runningFor(), '1h 2m', 'the detail stays');
  assert.ok(f.button('wb.cs.sbx.action.restart'), 'the sandbox section stays');
  assert.equal(f.refreshFailed(), 2, 'one line above the list and one in the service section');
  assert.equal(f.nodes().filter(node => node.className?.includes?.('cs-error') && node.textContent === 'wb.cs.err.info').length, 0);

  f.button('wb.cs.sbx.action.restart').dispatch('click');
  await tick();
  assert.equal(f.refreshFailed(), 0, 'a later success clears both lines');
  assert.match(f.pill('telegram'), /wb-stopped/);
  assert.equal(f.runningFor(), '30s');
  f.page.destroy();

  // Without a list yet, a failure is shown as before: the whole section is the error.
  const first = sandboxPage(answers({ 'GET /api/components': [failure(502)] }));
  first.page.open();
  await tick();
  assert.ok(first.nodes().some(node => node.className?.includes?.('cs-error') && node.textContent === 'wb.cs.err.info'));
  assert.equal(first.refreshFailed(), 0);
  first.page.destroy();
});

test('a list read during a pending sandbox probe on another machine does not drop the probe', async () => {
  const probe = deferred();
  const f = sandboxPage(answers({
    'GET /api/components': [{ items: [componentItem('telegram', 'online')], unowned: { services: [], directories: [] }, updates: { checkedAt: null, failed: [] } }],
    'GET /api/sandbox/components': [probe.promise],
    'POST /api/components/updates/check': [json({ ok: true })],
  }), { mode: 'remote' });
  f.page.open();
  await tick();
  f.button('wb.cs.check').dispatch('click');
  await tick();
  assert.equal(f.count('GET /api/components'), 2, 'the update check read the list again');
  probe.resolve(json({ items: [{ name: 'telegram', state: 'sandboxed' }] }));
  await tick();
  assert.ok(f.nodes().some(node => node.dataset?.isolation === 'sandboxed'), 'the sandbox column appears');
  f.page.destroy();
});
