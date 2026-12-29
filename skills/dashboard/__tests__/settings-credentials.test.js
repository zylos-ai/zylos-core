import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Node, allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';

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
const { mountCredentials, credentialErrorText, healthText, restartText } = await import('../public/js/wb/settings-credentials.js');
const { renderDefaults } = await import('../public/js/wb/settings-defaults.js');

const SAVED = 'SAVED-SENTINEL-9f2c';
const SUBMIT = 'SUBMIT-SENTINEL-"\\</é-41ab';
const BASE = '/api/instance/credentials';

// The fixture document plus what the dialog needs: a body to open in, document key listeners, inputs that start empty
// and selects whose value follows their options.
function dialogDocument() {
  const document = createDocument(), make = document.createElement;
  document.createElement = tag => {
    const node = make(tag);
    // A browser input starts with an empty value.
    if (tag === 'input') node.value = '';
    if (tag === 'select') {
      let index = -1;
      Object.defineProperties(node, {
        options: { get: () => node.children },
        selectedIndex: { get: () => index, set: value => { index = value; } },
        value: {
          get: () => node.children[index >= 0 ? index : 0]?.value ?? '',
          set: value => { index = node.children.findIndex(child => child.value === value); },
        },
      });
    }
    return node;
  };
  const body = new Node('body', document);
  Object.defineProperty(body, 'lastElementChild', { get: () => body.children.at(-1) ?? null });
  const listeners = new Map();
  Object.assign(document, {
    body,
    addEventListener: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    removeEventListener: (name, fn) => listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== fn)),
    key: key => (listeners.get('keydown') ?? []).forEach(fn => fn({ key, preventDefault() {}, stopPropagation() {} })),
  });
  return document;
}

const t = (key, params) => params ? `${key}${JSON.stringify(params)}` : key;
const texts = root => allNodes(root).map(node => node.textContent);
const byId = (root, id) => allNodes(root).find(node => node.id === id);
const formOf = root => { const forms = allNodes(root).filter(node => node.tagName === 'FORM'); assert.equal(forms.length, 1, 'the dialog has one form'); return forms[0]; };
const buttons = (root, text) => allNodes(root).filter(node => node.tagName === 'BUTTON' && node.textContent === text);
const rowOf = (root, id) => allNodes(root).find(node => node.tagName === 'TR' && node.dataset.credential === id);
const cells = row => row.children.map(cell => cell.textContent);

const engines = {
  claude: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret' }, { kind: 'auth-token', baseUrl: 'required', input: 'secret' },
    { kind: 'setup-token', baseUrl: 'none', input: 'secret' }, { kind: 'login', baseUrl: 'none', input: 'login' }] },
  codex: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret' }] },
};
const credential = (over = {}) => ({ id: 'abcdefabcdef', runtime: 'claude', name: 'Team key', kind: 'api-key',
  baseHost: 'https://api.example.com', last4: 'wxyz', builtin: false, isDefault: false, health: { state: 'ok', until: null },
  quota: null, users: { count: 2 }, ...over });
const builtin = { ...credential({ id: 'builtin', name: null, kind: null, baseHost: null, last4: null, builtin: true, isDefault: true,
  users: { count: 1 } }) };
const list = (credentials = [builtin, credential()]) => ({ ok: true, engines, credentials });

// A request double: every call is recorded; answers come from `answer(method, path, body)` or the GET list.
function requests(answer = () => ({ ok: true, data: { ok: true } }), listed = () => list()) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body: body === undefined ? undefined : structuredClone(body) });
    if (method === 'GET' && path === BASE) {
      const value = listed();
      if (value instanceof Error) throw value;
      return { ok: true, data: value };
    }
    return answer(method, path, body);
  };
  return { calls, request, writes: () => calls.filter(call => call.method !== 'GET') };
}

async function mount({ request, confirm = async () => true, writable = () => true, runtime = 'claude' } = {}) {
  const document = dialogDocument(), root = document.createElement('div');
  const api = mountCredentials(root, { document, t, request, confirm, writable, runtime });
  await tick();
  return { document, root, api, dialog: () => document.body.children.at(-1) ?? null };
}

// Browser storage that records every write, installed for one test.
function watchStorage() {
  const writes = [];
  const store = () => ({ setItem: (key, value) => writes.push([key, value]), getItem: () => null, removeItem() {} });
  const saved = [globalThis.localStorage, globalThis.sessionStorage];
  globalThis.localStorage = store(); globalThis.sessionStorage = store();
  return { writes, restore: () => { [globalThis.localStorage, globalThis.sessionStorage] = saved; } };
}

test('the card lists only the chosen engine’s credentials, with the columns the list answers', async () => {
  const { calls, request } = requests(undefined, () => list([builtin, credential({
    health: { state: 'rate_limited', until: '2026-01-01T08:30:00.000Z' } }), credential({ id: 'codexcodex12', runtime: 'codex', name: 'Codex key' })]));
  const { root } = await mount({ request });
  assert.deepEqual(calls.map(call => [call.method, call.path]), [['GET', BASE]]);
  assert.equal(rowOf(root, 'codexcodex12'), undefined, 'another engine’s credential is not listed');
  const row = cells(rowOf(root, 'abcdefabcdef'));
  assert.equal(row[0], 'Team key');
  assert.equal(row[1], 'wb.cred.kind.api-key');
  assert.equal(row[2], 'api.example.com', 'the address shows its host only');
  assert.equal(row[3], '••••wxyz');
  assert.match(row[4], /^wb\.cred\.health\.rate_limitedUntil\{"time":".+"\}$/);
  assert.equal(row[5], '—', 'quota is unknown until it has its own change');
  assert.equal(row[6], 'wb.cred.users{"count":2}');
  assert.deepEqual(rowOf(root, 'abcdefabcdef').children[7].children[0].children.map(node => node.textContent),
    ['wb.cred.setDefault', 'wb.cred.replace', 'wb.cred.remove']);
  // The local login: its own name and the default badge, no Replace or Delete, and the note on how it is managed.
  const local = rowOf(root, 'builtin');
  assert.equal(local.children[0].textContent, 'wb.cred.builtin wb.cred.default');
  assert.equal(local.children[3].textContent, '', 'no last four characters for the local login');
  assert.deepEqual(local.children[7].children[0].children, [], 'the default local login has no action');
  assert.ok(texts(root).includes('wb.cred.builtinNote'));
  assert.equal(byId(root, 'settings-credential-add').hidden, false);
});

test('helpers: unknown codes, states and restart lists read as the fixed wording', () => {
  assert.equal(credentialErrorText('CREDENTIAL_NAME_TAKEN'), 'wb.cred.error.CREDENTIAL_NAME_TAKEN');
  assert.equal(credentialErrorText('SOMETHING_NEW'), 'wb.cred.error.CREDENTIAL_ERROR');
  assert.equal(credentialErrorText(undefined), 'wb.cred.error.CREDENTIAL_ERROR');
  assert.equal(healthText({ state: 'weird' }), 'wb.cred.health.unknown');
  assert.equal(healthText(null), 'wb.cred.health.unknown');
  assert.equal(healthText({ state: 'rate_limited', until: null }), 'wb.cred.health.rate_limited');
  assert.equal(healthText({ state: 'rate_limited', until: 'not a time' }), 'wb.cred.health.rate_limited');
  assert.deepEqual(restartText({ accepted: [{ sessionGroup: 'a', displayName: 'Alpha' }], notRestarted: [],
    unknown: [{ sessionGroup: 'b', displayName: null }] }, t), ['wb.cred.result.accepted{"groups":"Alpha"}', 'wb.cred.result.unknown{"groups":"b"}']);
});

test('first load shows placeholders, a failure offers Retry, and a failed refresh keeps the list with a line above it', async () => {
  const answers = [deferred(), deferred(), deferred(), deferred()];
  let reads = 0;
  const document = dialogDocument(), root = document.createElement('div');
  const request = async (method, path) => {
    assert.equal(`${method} ${path}`, `GET ${BASE}`);
    return answers[reads++].promise;
  };
  const api = mountCredentials(root, { document, t, request, runtime: 'claude' });
  assert.equal(root.querySelectorAll('.wb-cred-placeholder').length, 2);
  assert.equal(byId(root, 'settings-credential-add').hidden, true, 'nothing to add to before the list is read');
  answers[0].resolve({ ok: false, data: { ok: false, error: { code: 'CREDENTIAL_ERROR' } } });
  await tick();
  assert.equal(root.querySelectorAll('.wb-cred-placeholder').length, 0);
  assert.ok(texts(root).includes('wb.cred.loadFailed'));
  buttons(root, 'wb.cred.retry')[0].dispatch('click');
  assert.equal(reads, 2);
  assert.equal(root.querySelectorAll('.wb-cred-placeholder').length, 2, 'retrying shows the placeholders again');
  answers[1].resolve({ ok: true, data: list() });
  await tick();
  assert.ok(rowOf(root, 'abcdefabcdef'));
  void api.reload();
  answers[2].reject(new Error('offline'));
  await tick();
  assert.ok(rowOf(root, 'abcdefabcdef'), 'the earlier list stays');
  const failure = root.querySelectorAll('.wb-cred-failure');
  assert.equal(failure.length, 1);
  assert.equal(failure[0].children[0].textContent, 'wb.cred.refreshFailed');
  failure[0].children[1].dispatch('click');
  assert.ok(rowOf(root, 'abcdefabcdef'), 'retrying a refresh keeps the list');
  answers[3].resolve({ ok: true, data: list() });
  await tick();
  assert.equal(root.querySelectorAll('.wb-cred-failure').length, 0);
});

test('a read-only page lists credentials without any action', async () => {
  const { request, writes } = requests();
  const { root } = await mount({ request, writable: () => false });
  assert.equal(byId(root, 'settings-credential-add').hidden, true);
  assert.deepEqual(rowOf(root, 'abcdefabcdef').children[7].children[0].children, []);
  assert.ok(texts(root).includes('wb.readOnly'));
  assert.equal(writes().length, 0);
});

test('adding: the types and address follow the engine, the key leaves with the dialog and is never stored (T15)', async () => {
  const storage = watchStorage();
  try {
    const { request, writes } = requests((method, path, body) => body.name === 'Taken'
      ? { ok: false, data: { ok: false, error: { code: 'CREDENTIAL_NAME_TAKEN', message: 'x' } } }
      : { ok: true, data: { ok: true, credential: { id: 'newnewnewnew' } } });
    const { root, document, dialog } = await mount({ request });
    byId(root, 'settings-credential-add').dispatch('click');
    const box = dialog();
    const inputs = allNodes(box).filter(node => node.tagName === 'INPUT');
    const [name, baseUrl, secret] = inputs;
    const kind = allNodes(box).find(node => node.tagName === 'SELECT');
    const save = buttons(box, 'wb.cred.add')[0];
    const field = control => allNodes(box).find(node => node.tagName === 'LABEL' && node.contains(control));
    // Only typed secrets are offered; a subscription login is not.
    assert.deepEqual(kind.children.map(node => node.value), ['api-key', 'auth-token', 'setup-token']);
    assert.equal(secret.type, 'password');
    assert.equal(secret.autocomplete, 'new-password');
    assert.equal(secret.spellcheck, false);
    assert.equal(save.disabled, true);
    const type = (control, value) => { control.value = value; control.dispatch('input'); };
    type(name, 'Taken'); type(secret, SUBMIT);
    assert.equal(field(baseUrl).hidden, false, 'an optional address is shown');
    assert.equal(save.disabled, false, 'an optional address may stay empty');
    kind.value = 'auth-token'; kind.dispatch('change');
    assert.equal(baseUrl.required, true);
    assert.equal(save.disabled, true, 'a required address must be filled in');
    kind.value = 'setup-token'; kind.dispatch('change');
    assert.equal(field(baseUrl).hidden, true, 'a type without an address hides it');
    type(baseUrl, 'https://left.example');
    kind.value = 'api-key'; kind.dispatch('change');
    // A refusal keeps what was typed in the field, so it can be corrected.
    formOf(box).dispatch('submit', { preventDefault() {} });
    await tick();
    assert.deepEqual(writes().at(-1), { method: 'POST', path: BASE,
      body: { runtime: 'claude', name: 'Taken', kind: 'api-key', secret: SUBMIT, baseUrl: 'https://left.example' } });
    assert.equal(dialog(), box, 'the dialog stays open');
    assert.equal(secret.value, SUBMIT);
    assert.ok(texts(box).includes('wb.cred.error.CREDENTIAL_NAME_TAKEN'));
    // A type without an address sends none, even when one was typed before.
    type(name, 'Mine');
    kind.value = 'setup-token'; kind.dispatch('change');
    formOf(box).dispatch('submit', { preventDefault() {} });
    await tick();
    assert.deepEqual(writes().at(-1).body, { runtime: 'claude', name: 'Mine', kind: 'setup-token', secret: SUBMIT });
    assert.equal(dialog(), null, 'success closes the dialog');
    assert.equal(secret.value, '', 'the key field is emptied');
    assert.ok(texts(root).includes('wb.cred.added'));
    // The key is in no page text, no storage write and no other field.
    assert.ok(!JSON.stringify(texts(root)).includes('SUBMIT-SENTINEL'));
    assert.ok(!JSON.stringify(texts(document.body)).includes('SUBMIT-SENTINEL'));
    assert.deepEqual(storage.writes, []);
    // Cancelling also empties the field.
    byId(root, 'settings-credential-add').dispatch('click');
    const again = allNodes(dialog()).filter(node => node.tagName === 'INPUT').at(-1);
    type(again, SAVED);
    buttons(dialog(), 'btn.cancel')[0].dispatch('click');
    assert.equal(dialog(), null);
    assert.equal(again.value, '');
    // Escape closes it too.
    byId(root, 'settings-credential-add').dispatch('click');
    const third = allNodes(dialog()).filter(node => node.tagName === 'INPUT').at(-1);
    type(third, SAVED);
    document.key('Escape');
    assert.equal(dialog(), null);
    assert.equal(third.value, '');
    assert.deepEqual(storage.writes, []);
  } finally { storage.restore(); }
});

test('replacing takes only the new key: no address input, no empty submit, never a baseUrl (T17)', async () => {
  const affected = [{ sessionGroup: 'openmax:g1', displayName: 'Ops' }, { sessionGroup: 'origin', displayName: null }];
  const { request, writes } = requests((method, path, body) => body.confirmed === true
    ? { ok: true, data: { ok: true, restart: { accepted: [{ sessionGroup: 'openmax:g1', displayName: 'Ops' }], notRestarted: [], unknown: [] } } }
    : { ok: false, data: { ok: false, error: { code: 'CONFIRMATION_REQUIRED', affected } } });
  const asked = [];
  const { root, dialog } = await mount({ request, confirm: async (text, options) => { asked.push({ text, options }); return true; } });
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.replace')[0].dispatch('click');
  const box = dialog();
  const inputs = allNodes(box).filter(node => node.tagName === 'INPUT');
  assert.equal(inputs.length, 1, 'only the key can be typed');
  assert.equal(inputs[0].type, 'password');
  assert.equal(allNodes(box).some(node => node.tagName === 'SELECT'), false);
  const fixed = box.querySelectorAll('.wb-cred-fixed').map(node => node.textContent);
  assert.deepEqual(fixed, ['Team key', 'wb.cred.kind.api-key', 'api.example.com']);
  assert.ok(texts(box).includes('wb.cred.addressFixed'));
  // An empty or blank key is not sent.
  const save = buttons(box, 'wb.cred.replace')[0];
  assert.equal(save.disabled, true);
  inputs[0].value = '   '; inputs[0].dispatch('input');
  assert.equal(save.disabled, true);
  formOf(box).dispatch('submit', { preventDefault() {} });
  await tick();
  assert.equal(writes().length, 0);
  inputs[0].value = SUBMIT; inputs[0].dispatch('input');
  formOf(box).dispatch('submit', { preventDefault() {} });
  await tick();
  assert.deepEqual(writes(), [
    { method: 'PUT', path: BASE + '/abcdefabcdef', body: { secret: SUBMIT } },
    { method: 'PUT', path: BASE + '/abcdefabcdef', body: { secret: SUBMIT, confirmed: true } },
  ]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].text, 'wb.cred.confirmReplace{"name":"Team key"}\nwb.cred.confirmRestart{"groups":"Ops, origin"}'
    .replace(', ', 'wb.settings.listSep'));
  assert.equal(asked[0].options.danger, true);
  assert.equal(dialog(), null);
  assert.equal(inputs[0].value, '');
  assert.ok(texts(root).includes('wb.cred.replaced\nwb.cred.result.accepted{"groups":"Ops"}'));
});

test('making a credential the default asks with the affected groups first; declining sends nothing more', async () => {
  let accept = false;
  const { request, writes } = requests((method, path, body) => body.confirmed ? { ok: true, data: { ok: true, restart: null } }
    : { ok: false, data: { ok: false, error: { code: 'CONFIRMATION_REQUIRED', affected: [{ sessionGroup: 'g', displayName: 'G' }] } } });
  const { root } = await mount({ request, confirm: async () => accept });
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.setDefault')[0].dispatch('click');
  await tick();
  assert.deepEqual(writes(), [{ method: 'PUT', path: BASE + '/default', body: { runtime: 'claude', id: 'abcdefabcdef' } }]);
  accept = true;
  await tick();
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.setDefault')[0].dispatch('click');
  await tick(); await tick();
  assert.deepEqual(writes().slice(1), [
    { method: 'PUT', path: BASE + '/default', body: { runtime: 'claude', id: 'abcdefabcdef' } },
    { method: 'PUT', path: BASE + '/default', body: { runtime: 'claude', id: 'abcdefabcdef', confirmed: true } },
  ]);
  assert.ok(texts(root).includes('wb.cred.defaultSaved'));
});

test('deleting asks first; a credential in use names its groups and whether it is the default', async () => {
  const { request, writes } = requests(() => ({ ok: false, data: { ok: false, error: { code: 'IN_USE', isDefault: true,
    references: [{ sessionGroup: 'g1', displayName: 'Support' }] } } }));
  const asked = [];
  const { root } = await mount({ request, confirm: async (text, options) => { asked.push(options); return true; } });
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.remove')[0].dispatch('click');
  await tick(); await tick();
  assert.equal(asked[0].danger, true);
  assert.deepEqual(writes(), [{ method: 'DELETE', path: BASE + '/abcdefabcdef', body: undefined }]);
  assert.ok(texts(root).includes(['wb.cred.inUse{"name":"Team key"}', 'wb.cred.inUseGroups{"groups":"Support"}',
    'wb.cred.inUseDefault', 'wb.cred.inUseHint'].join('\n')));
});

test('a lost reply reads as unknown and an unrecognised refusal as the generic failure', async () => {
  let fail = 'lost';
  const { request } = requests(() => {
    if (fail === 'lost') throw new Error('network');
    return { ok: false, data: { ok: false, error: { code: 'NEW_CODE' } } };
  });
  const { root } = await mount({ request, confirm: async () => true });
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.remove')[0].dispatch('click');
  await tick(); await tick();
  assert.ok(texts(root).includes('wb.cred.resultUnknown'));
  fail = 'refused';
  buttons(rowOf(root, 'abcdefabcdef'), 'wb.cred.remove')[0].dispatch('click');
  await tick(); await tick();
  assert.ok(texts(root).includes('wb.cred.error.CREDENTIAL_ERROR'));
});

test('switching engines shows the other engine’s list without reading again', async () => {
  const { calls, request } = requests(undefined, () => list([builtin, credential(), credential({ id: 'codexcodex12', runtime: 'codex', name: 'Codex key' })]));
  const { root, api } = await mount({ request });
  api.setRuntime('codex');
  assert.equal(rowOf(root, 'abcdefabcdef'), undefined);
  assert.ok(rowOf(root, 'codexcodex12'));
  assert.equal(calls.length, 1);
});

test('the AI settings mount the credentials card and move it with the engine select', async () => {
  const document = dialogDocument(), root = document.createElement('div');
  const { calls, request } = requests(undefined, () => list([builtin, credential(), credential({ id: 'codexcodex12', runtime: 'codex', name: 'Codex key' })]));
  const view = renderDefaults(root, { document, t, read: async () => null, credentialRequest: request,
    instance: { default_runtime: 'claude', defaults: {} } });
  await tick();
  assert.ok(byId(root, 'settings-credentials'), 'the card is in the AI settings');
  assert.ok(rowOf(root, 'abcdefabcdef'));
  const select = byId(root, 'settings-engine');
  select.value = 'codex'; select.dispatch('change');
  assert.ok(rowOf(root, 'codexcodex12'));
  assert.equal(rowOf(root, 'abcdefabcdef'), undefined);
  assert.equal(calls.length, 1);
  view.destroy();
  // Without a request function the page has no card.
  const plain = document.createElement('div');
  renderDefaults(plain, { document, t, read: async () => null, instance: { default_runtime: 'claude', defaults: {} } });
  assert.equal(byId(plain, 'settings-credentials'), undefined);
});
