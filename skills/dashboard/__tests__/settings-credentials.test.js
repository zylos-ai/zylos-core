import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Node, allNodes, createDocument, tick } from './fixtures/workbench-dom.js';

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
const { mountCredentials } = await import('../public/js/wb/settings-credentials.js');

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

const engines = {
  claude: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret' }, { kind: 'auth-token', baseUrl: 'required', input: 'secret' },
    { kind: 'setup-token', baseUrl: 'none', input: 'secret' }] },
  codex: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret' }, { kind: 'login', baseUrl: 'none', input: 'login' }] },
};
const credential = (over = {}) => ({ id: 'abcdefabcdef', runtime: 'claude', name: 'Team key', kind: 'api-key',
  baseHost: 'https://api.example.com', last4: 'wxyz', builtin: false, isDefault: false, health: { state: 'ok', until: null },
  quota: null, users: { count: 2 }, ...over });
const builtin = { ...credential({ id: 'builtin', name: null, kind: null, baseHost: null, last4: null, builtin: true, isDefault: true,
  users: { count: 1 } }) };
const list = (credentials = [builtin, credential()]) => ({ items: credentials, nextCursor: null, engines });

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

test('adding: the types follow the engine and neither keys nor sign-in codes are kept in the browser', async context => {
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
    // The types are the engine's own: this one offers no sign-in.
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

    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const logins = '/api/instance/credential-logins';
    const authorization = 'AUTHORIZATION-SENTINEL-2F67';
    let loginId = 'a'.repeat(32);
    const login = requests((method, path) => ({
      ok: true,
      data: method === 'POST' && path === logins ? {
        ok: true, loginId: loginId, url: 'https://login.example.test/authorize', needsCode: true,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      } : { ok: true },
    }));
    const signIn = await mount({ request: login.request, runtime: 'codex' });
    const startSignIn = async () => {
      byId(signIn.root, 'settings-credential-add').dispatch('click');
      const box = signIn.dialog();
      const form = formOf(box);
      const types = allNodes(form).find(node => node.tagName === 'SELECT');
      types.value = 'login'; types.dispatch('change');
      type(allNodes(form).find(node => node.tagName === 'INPUT'), 'Subscription');
      assert.equal(buttons(box, 'wb.cred.login.start')[0].disabled, false);
      form.dispatch('submit', { preventDefault() {} });
      await tick();
      assert.deepEqual(login.writes().at(-1),
        { method: 'POST', path: logins, body: { runtime: 'codex', name: 'Subscription' } });
      const code = allNodes(box).find(node => node.tagName === 'INPUT' && !form.contains(node));
      assert.equal(code.type, 'password');
      assert.equal(code.autocomplete, 'off');
      type(code, authorization);
      return { box, code };
    };
    const entered = await startSignIn();
    buttons(entered.box, 'wb.cred.login.submit')[0].dispatch('click');
    await tick();
    assert.deepEqual(login.writes().at(-1),
      { method: 'POST', path: logins + '/' + loginId + '/code', body: { code: authorization } });
    assert.equal(entered.code.value, '');
    assert.equal(signIn.document.body.textContent.includes(authorization), false);
    signIn.document.key('Escape');
    await tick();
    assert.equal(signIn.dialog(), null);

    loginId = 'b'.repeat(32);
    const abandoned = await startSignIn();
    assert.equal(signIn.document.body.textContent.includes(authorization), false);
    buttons(abandoned.box, 'btn.cancel').find(button => !formOf(abandoned.box).contains(button)).dispatch('click');
    await tick();
    assert.deepEqual(login.writes().at(-1), { method: 'DELETE', path: logins + '/' + loginId, body: undefined });
    assert.equal(signIn.dialog(), null);
    assert.equal(abandoned.code.value, '');
    assert.equal(signIn.root.textContent.includes(authorization), false);
    assert.equal(signIn.document.body.textContent.includes(authorization), false);
    assert.deepEqual(storage.writes, []);
  } finally { storage.restore(); }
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

test('closing a sign-in reads the list only once the machine has handled the cancel, and says a refused one', async () => {
  const logins = '/api/instance/credential-logins';
  let cancelled = null;
  const { request, calls } = requests((method, path) => {
    if (method === 'DELETE') return cancelled.promise;
    return { ok: true, data: { ok: true, loginId: 'c'.repeat(32), url: 'https://login.example.test/device', userCode: 'ABCD-12345',
      needsCode: false, expiresAt: new Date(Date.now() + 300_000).toISOString() } };
  });
  const { root, document, dialog } = await mount({ request, runtime: 'codex' });
  const closeOnce = async answer => {
    byId(root, 'settings-credential-add').dispatch('click');
    const form = formOf(dialog());
    const types = allNodes(form).find(node => node.tagName === 'SELECT');
    types.value = 'login'; types.dispatch('change');
    const name = allNodes(form).find(node => node.tagName === 'INPUT');
    name.value = 'Subscription'; name.dispatch('input');
    form.dispatch('submit', { preventDefault() {} });
    await tick();
    cancelled = { promise: null };
    cancelled.promise = new Promise(resolve => { cancelled.resolve = resolve; });
    document.key('Escape');
    assert.equal(dialog(), null, 'the dialog closes at once');
    const before = calls.length;
    await tick(); await tick();
    assert.deepEqual(calls.slice(before), [], 'the list waits for the cancel');
    assert.equal(calls.at(-1).method, 'DELETE');
    assert.equal(calls.at(-1).path, logins + '/' + 'c'.repeat(32));
    cancelled.resolve(answer);
    await tick(); await tick();
    assert.deepEqual(calls.slice(before).map(call => [call.method, call.path]), [['GET', BASE]]);
  };
  await closeOnce({ ok: true, data: { ok: true } });
  assert.equal(texts(root).includes('wb.cred.login.error'), false);
  await closeOnce({ ok: false, data: { ok: false, error: { code: 'CREDENTIAL_ERROR', message: 'x' } } });
  assert.ok(texts(root).includes('wb.cred.login.error'), 'a refused cancel is said on the card');
});
