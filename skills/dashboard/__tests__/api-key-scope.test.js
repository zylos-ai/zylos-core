import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { Readable } from 'node:stream';
import { AuthGate } from '../src/lib/auth.js';
import { createApiKeyRoutes } from '../src/lib/api-key-routes.js';
import { Store } from '../src/lib/store.js';
import { API_KEY_PERMISSIONS, normalizeApiKeyScope, projectApiKeyStreamEvent } from '../src/lib/api-key-scope.js';
import { SseHub } from '../src/lib/sse.js';
import { EventEmitter } from 'node:events';
import { DASHBOARD_PERMISSIONS } from '../public/js/wb/api-key-permissions.js';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// A real AuthGate over an in-memory API session whose key scope the test changes, as PATCH /api/keys does.
function gateWithKey(t, scope) {
  const token = `zylos_st_${'d'.repeat(64)}`, now = Date.now();
  const key = { scope };
  const gate = new AuthGate({ auth: { password: 'scrypt:fixture' } }, {
    getApiSession: hash => hash === sha256(token)
      ? { api_key_id: 5, scope: 'read', key_scope: key.scope, expires_at: now + 60_000, key_revoked_at: null } : null,
    cleanupSessions() {}, cleanupExpiredApiSessions() {},
  });
  t.after(() => clearInterval(gate._cleanupTimer));
  const send = async (method, path, headers = { authorization: `Bearer ${token}` }) => {
    const url = new URL(path, 'http://dashboard.test');
    const res = { status: null, body: null, setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    const handled = await gate.handle({ method, url: url.pathname + url.search, headers }, res, url);
    return handled ? { status: res.status, required: res.body.required } : { status: 'pass' };
  };
  return { gate, key, send, headers: { authorization: `Bearer ${token}` } };
}

test('a custom scope is stored as its known permission names, deduplicated and sorted', () => {
  assert.equal(normalizeApiKeyScope(' groups.read, groups.control ,groups.read'), 'groups.control,groups.read');
  assert.equal(normalizeApiKeyScope('read'), 'read');
  assert.equal(normalizeApiKeyScope('admin'), 'admin');
  for (const retired of ['conversations.write', 'stream.read']) assert.equal(Object.hasOwn(DASHBOARD_PERMISSIONS, retired), false);
  for (const invalid of ['', ' ', 'conversations.write', 'groups.read,', 'groups.read,unknown', 'read,groups.read', 'admin,groups.read', null, ['groups.read']]) {
    assert.equal(normalizeApiKeyScope(invalid), null, String(invalid));
  }
});

test('stored preset names in mixed scopes confer no preset privileges', async t => {
  const { key, send } = gateWithKey(t, 'read,conversations.write');
  assert.deepEqual(await send('GET', '/api/instance'), { status: 403, required: 'instance.read' });
  key.scope = 'admin,conversations.write,groups.read';
  assert.deepEqual(await send('GET', '/api/instance'), { status: 403, required: 'instance.read' });
  assert.deepEqual(await send('GET', '/api/groups/counts'), { status: 'pass' });
  assert.deepEqual(await send('POST', '/api/conversations/example/send'), { status: 403, required: 'conversations.send' });
});

test('a custom key reaches only the routes its permissions name', async t => {
  // One route per permission; each is refused naming that permission until the key holds it.
  const routes = {
    'instance.read': ['GET', '/api/instance'],
    'instance.settings': ['PUT', '/api/instance/defaults'],
    'instance.ops': ['POST', '/api/instance/actions/switch-runtime'],
    'groups.read': ['GET', '/api/groups/origin/messages'],
    'groups.counts': ['GET', '/api/groups/counts'],
    'groups.control': ['POST', '/api/groups/origin/actions/restart'],
    'groups.settings': ['PUT', '/api/groups/origin/config'],
    'usage.read': ['HEAD', '/api/usage/series'],
    'memory.list': ['GET', '/api/memory/entries'],
    'memory.read': ['GET', '/api/memory/file?path=state.md'],
    'memory.write': ['PUT', '/api/memory/file?path=state.md'],
    'schedules.read': ['GET', '/api/schedules/task-1/history'],
    'schedules.write': ['DELETE', '/api/schedules/task-1'],
    'conversations.read': ['GET', '/api/stream?chat=1'],
    'conversations.send': ['POST', '/api/conversations/example/send'],
    'conversations.mark_read': ['PUT', '/api/conversations/example/read'],
    'terminal.read': ['GET', '/api/observer/history/sessions'],
    'terminal.control': ['POST', '/api/observer/leases'],
    'fleet.read': ['GET', '/api/fleet'],
    'stt.use': ['POST', '/api/capabilities/v1/stt/transcribe'],
    'tts.use': ['POST', '/api/capabilities/v1/tts/synthesize'],
    'infer.use': ['POST', '/api/capabilities/v1/infer'],
  };
  assert.deepEqual(Object.keys(routes).sort(), [...API_KEY_PERMISSIONS].sort());
  const { key, send } = gateWithKey(t, 'groups.read');
  for (const permission of API_KEY_PERMISSIONS) {
    const [method, path] = routes[permission];
    key.scope = ['groups.read', 'groups.counts'].includes(permission) ? 'groups.control' : 'groups.read';
    assert.deepEqual(await send(method, path), { status: 403, required: permission }, `${method} ${path} without ${permission}`);
    key.scope = normalizeApiKeyScope(`${permission},groups.read`);
    assert.deepEqual(await send(method, path), { status: 'pass' }, `${method} ${path} with ${permission}`);
  }
  // Even every permission at once opens nothing outside the table: key management, the remote switch, Fleet
  // registration, session hosts, deletion, the Fleet proxy and routes the table does not name.
  key.scope = API_KEY_PERMISSIONS.join(',');
  for (const [method, path] of [['GET', '/api/keys'], ['PATCH', '/api/keys/reader'], ['PUT', '/api/settings/chat'],
    ['POST', '/api/fleet/agents'], ['GET', '/api/session-hosts'], ['GET', '/api/groups/g1/deletion-preview'],
    ['DELETE', '/api/groups/g1'], ['GET', '/api/conversations/drafts/d1/deletion'], ['GET', '/fleet/Remote/api/groups'],
    ['POST', '/api/instance/actions/unknown-future-action'], ['GET', '/api/schedules/task-1/runs'],
    ['POST', '/api/schedules/task-1/actions/run-now']]) {
    assert.deepEqual(await send(method, path), { status: 403, required: 'admin' }, `${method} ${path}`);
  }
});

test('discovery accepts any capability permission without granting use of the others', async t => {
  const { key, send } = gateWithKey(t, 'read');
  assert.equal((await send('GET', '/api/capabilities/v1')).status, 403);
  const routes = { 'stt.use': 'stt/transcribe', 'tts.use': 'tts/synthesize', 'infer.use': 'infer' };
  for (const scope of Object.keys(routes)) {
    key.scope = scope;
    assert.equal((await send('GET', '/api/capabilities/v1')).status, 'pass');
    for (const [permission, route] of Object.entries(routes)) {
      if (permission !== scope) assert.equal((await send('POST', '/api/capabilities/v1/' + route)).status, 403);
    }
  }
});

test('group reads retain aggregate counts and either carrier admits the ordinary stream', async t => {
  const { key, send } = gateWithKey(t, 'groups.read');
  for (const scope of ['groups.read', 'groups.counts', 'instance.read']) {
    key.scope = scope;
    assert.deepEqual(await send('GET', '/api/stream'), { status: 'pass' });
    assert.deepEqual(await send('GET', '/api/stream?chat=1'), { status: 403, required: 'conversations.read' });
    if (scope !== 'instance.read') assert.deepEqual(await send('GET', '/api/groups/counts'), { status: 'pass' });
  }
  key.scope = 'usage.read,fleet.read';
  assert.deepEqual(await send('GET', '/api/stream'), { status: 403, required: 'instance.read' });
});

test('stream broadcasts respect custom scopes and preserve the two preset streams', t => {
  const hub = new SseHub();
  t.after(() => hub.closeAll());
  const clients = new Map();
  for (const scope of ['groups.counts', 'groups.read', 'instance.read', 'fleet.read,instance.read,usage.read', 'read', 'admin']) {
    const res = new EventEmitter();
    const received = [];
    res.writeHead = () => {};
    res.write = chunk => { received.push(chunk); return true; };
    clients.set(scope, received);
    hub.addClient(res, null, { project: (event, data) => projectApiKeyStreamEvent(scope, event, data) });
  }
  const all = ['instance', 'groups', 'fleet', 'metric_update', 'history_changed'];
  for (const event of all) hub.broadcast(event, event === 'instance' ? { accounts: { retained: true } } : {});
  const events = scope => clients.get(scope).flatMap(chunk => chunk.match(/event: (\w+)/)?.[1] ?? []);
  assert.deepEqual(events('groups.counts'), ['groups', 'history_changed']);
  assert.deepEqual(events('groups.read'), ['groups', 'history_changed']);
  assert.deepEqual(events('instance.read'), ['instance']);
  assert.match(clients.get('instance.read').join(''), /"accounts":\{"retained":true\}/);
  assert.deepEqual(events('fleet.read,instance.read,usage.read'), ['instance', 'fleet', 'metric_update']);
  assert.deepEqual(events('read'), all);
  assert.deepEqual(events('admin'), all);
});

test('group start uses the group control scope and requires the API session in the Authorization header', async t => {
  const { key, send, headers } = gateWithKey(t, 'groups.settings');
  const path = '/api/groups/dashboard%3Anew/actions/start';
  assert.deepEqual(await send('POST', path, {}), { status: 401, required: undefined });
  assert.deepEqual(await send('POST', path), { status: 403, required: 'groups.control' });
  key.scope = 'groups.control';
  const token = headers.authorization.slice('Bearer '.length);
  assert.deepEqual(await send('POST', `${path}?token=${token}`, {}), { status: 401, required: undefined });
  assert.deepEqual(await send('POST', path), { status: 'pass' });
});

test('group stop uses the group control scope and requires the API session in the Authorization header', async t => {
  const { key, send, headers } = gateWithKey(t, 'groups.settings');
  const path = '/api/groups/dashboard%3Anew/actions/stop';
  assert.deepEqual(await send('POST', path, {}), { status: 401, required: undefined });
  assert.deepEqual(await send('POST', path), { status: 403, required: 'groups.control' });
  key.scope = 'groups.control';
  const token = headers.authorization.slice('Bearer '.length);
  assert.deepEqual(await send('POST', `${path}?token=${token}`, {}), { status: 401, required: undefined });
  assert.deepEqual(await send('POST', path), { status: 'pass' });
});

test('a scope change applies to an existing token at its next request and to long-lived access at its next check', async t => {
  const { gate, key, send, headers } = gateWithKey(t, 'groups.read,terminal.control');
  const terminal = gate.resolveAuthContext({ headers });
  assert.equal(terminal.scope, 'groups.read,terminal.control');
  assert.ok(gate.revalidateAuthContext(terminal, { permission: 'terminal.control' }));
  assert.equal(gate.revalidateAuthContext(terminal), null, 'without a named permission admin is still required');
  assert.deepEqual(await send('POST', '/api/groups/origin/actions/restart'), { status: 403, required: 'groups.control' });

  key.scope = 'groups.control,groups.read';
  assert.deepEqual(await send('POST', '/api/groups/origin/actions/restart'), { status: 'pass' });
  assert.equal(gate.revalidateAuthContext(terminal, { permission: 'terminal.control' }), null);

  key.scope = 'admin';
  assert.equal(gate.revalidateAuthContext(terminal, { permission: 'terminal.control' }).scope, 'admin');
});

test('checking runtime sign-in requires the instance settings permission', async t => {
  const { key, send } = gateWithKey(t, 'instance.read');
  const path = '/api/instance/actions/check-runtime-auth';
  assert.deepEqual(await send('POST', path), { status: 403, required: 'instance.settings' });
  key.scope = 'instance.settings';
  assert.deepEqual(await send('POST', path), { status: 'pass' });
});

function keyRoutes(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const route = createApiKeyRoutes({ auth: { resolveAuthContext: req => req.context }, store });
  const send = async (kind, method, endpoint, body) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, context: { kind, scope: 'admin' },
    });
    const url = new URL(endpoint, 'https://dashboard.invalid');
    const res = {
      apiPath: url.pathname,
      writeHead(status) { this.status = status; },
      end(data) { this.body = JSON.parse(data); },
    };
    assert.equal(await route(req, res, url), true);
    return res;
  };
  return { store, send };
}

test('editing a legacy key stores only valid permissions and refuses retired grants', async t => {
  const { store, send } = keyRoutes(t);
  const scope = 'conversations.write,groups.read';
  store.insertApiKey({ name: 'legacy', keyHash: 'fixture-legacy', scope });
  const edit = scope => send('cookie', 'PATCH', '/api/keys/legacy', { scope });
  const refused = await edit(scope);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'invalid_scope');
  assert.equal(store.getApiKeyByName('legacy').scope, scope);
  assert.equal((await edit('groups.read')).status, 200);
  assert.equal(store.getApiKeyByName('legacy').scope, 'groups.read');
});

test('only a password session may mutate administrator keys', async t => {
  const { store, send } = keyRoutes(t);
  const api = (...args) => send('api', ...args);
  const cookie = (...args) => send('cookie', ...args);
  const forbidden = async (...args) => {
    const res = await api(...args);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'local_cookie_required');
  };

  store.insertApiKey({ name: 'owner', keyHash: 'fixture-owner', scope: 'admin' });
  const owner = store.getApiKeyByName('owner');
  await forbidden('POST', '/api/keys', { name: 'second-owner', scope: 'admin' });
  await forbidden('PATCH', '/api/keys/owner', { scope: 'read' });
  await forbidden('POST', '/api/keys/owner/rotate');
  await forbidden('DELETE', '/api/keys/owner');
  await forbidden('DELETE', '/api/keys/owner?permanent=1');
  assert.deepEqual(store.getApiKeyByName('owner'), owner);
  assert.equal(store.getApiKeyByName('second-owner'), null);

  assert.equal((await api('GET', '/api/keys')).status, 200);
  const created = await api('POST', '/api/keys', { name: 'worker', scope: 'read' });
  assert.equal(created.status, 200);
  await forbidden('PATCH', '/api/keys/worker', { scope: 'admin' });
  const rotated = await api('POST', '/api/keys/worker/rotate');
  assert.equal(rotated.status, 200);
  assert.ok(rotated.body.plaintext_key);
  assert.notEqual(rotated.body.plaintext_key, created.body.plaintext_key);
  const updated = await api('PATCH', '/api/keys/worker', { scope: 'groups.read' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.key.scope, 'groups.read');
  assert.equal((await api('DELETE', '/api/keys/worker')).status, 200);
  assert.equal((await api('DELETE', '/api/keys/worker?permanent=1')).body.deleted, 1);

  assert.equal((await cookie('DELETE', '/api/keys/owner')).status, 200);
  // Names can be reused after revocation. Permanent deletion targets the historical rows.
  assert.equal((await api('POST', '/api/keys', { name: 'owner', scope: 'read' })).status, 200);
  await forbidden('DELETE', '/api/keys/owner?permanent=1');
  const historicalOwner = store.listApiKeys().find(key => key.id === owner.id);
  assert.equal(historicalOwner.scope, 'admin');
  assert.ok(historicalOwner.revoked_at);
  assert.equal((await cookie('DELETE', '/api/keys/owner?permanent=1')).body.deleted, 1);
  assert.equal(store.getApiKeyByName('owner').scope, 'read');
});

test('purging with an API session preserves revoked administrator keys and their sessions', async t => {
  const { store, send } = keyRoutes(t);
  const seed = () => {
    for (const scope of ['admin', 'read']) {
      const { lastInsertRowid } = store.insertApiKey({ name: scope, keyHash: scope, scope });
      store.insertApiSession({ tokenHash: scope, apiKeyId: lastInsertRowid, scope, createdAt: 1, expiresAt: 2 });
      store.revokeApiKey(scope);
    }
  };
  seed();
  const api = await send('api', 'POST', '/api/keys/purge-revoked');
  assert.equal(api.status, 200);
  assert.equal(api.body.purged, 1);
  assert.deepEqual(store.listApiKeys().map(key => key.scope), ['admin']);
  assert.ok(store.getApiSession('admin'));
  assert.equal(store.getApiSession('read'), null);

  store.purgeRevokedApiKeys();
  seed();
  const password = await send('cookie', 'POST', '/api/keys/purge-revoked');
  assert.equal(password.status, 200);
  assert.equal(password.body.purged, 2);
  assert.equal(store.listApiKeys().length, 0);
});

test('the auth gate refuses a read key every credential sign-in route before any handler', async t => {
  const { key, send } = gateWithKey(t, 'read');
  for (const method of ['GET', 'HEAD']) {
    for (const path of ['/api/instance/credential-logins', '/api/instance/credential-logins/login-1']) {
      key.scope = 'read';
      assert.deepEqual(await send(method, path), { status: 403, required: 'admin' }, `read ${method} ${path}`);
      key.scope = 'admin';
      assert.deepEqual(await send(method, path), { status: 'pass' }, `admin ${method} ${path}`);
    }
  }
  key.scope = 'read';
  assert.deepEqual(await send('GET', '/api/instance/credentials'), { status: 'pass' });
  assert.deepEqual(await send('POST', '/api/instance/credentials'), { status: 403, required: 'admin' });
  key.scope = 'instance.read';
  assert.deepEqual(await send('GET', '/api/instance/credentials'), { status: 'pass' });
  assert.deepEqual(await send('GET', '/api/instance/credential-logins/login-1'), { status: 403, required: 'instance.settings' });
  key.scope = 'instance.settings';
  assert.deepEqual(await send('GET', '/api/instance/credential-logins/login-1'), { status: 'pass' });
  assert.deepEqual(await send('PUT', '/api/instance/credentials/default'), { status: 'pass' });
});

