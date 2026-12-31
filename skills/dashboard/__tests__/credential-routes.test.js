import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { AuthGate } from '../src/lib/auth.js';
import { credentialError, handleCredentialRoutes, withholdSubmitted } from '../src/lib/credential-routes.js';
import { logInternalError, sendJson } from '../src/lib/http.js';
import { FleetProxy } from '../src/lib/fleet-proxy.js';
import { CREDENTIAL_PATH_CASES } from './fixtures/credential-path-cases.js';

// The real AuthGate and credential handler on a loopback server; only the Core credential module is a stub that
// records its calls. No Core, PM2, tmux, database or network beyond 127.0.0.1.

const SAVED = 'SAVED-SENTINEL-7f3a';
const SUBMIT = 'SUBMIT-SENTINEL-91c2';
const SUBMIT_SPECIAL = 'SUBMIT-SENTINEL-"\\</script>-é-✓';
const ADDRESS = 'https://ADDR-SENTINEL.example/path?k=ADDR-QUERY-5d1e';
const RAW = 'RAW-ADAPTER-SENTINEL-0b8c';
const SENTINELS = [SAVED, SUBMIT, SUBMIT_SPECIAL, 'ADDR-QUERY-5d1e', '/path?k=', RAW];
const ID = 'abcdefghijkl';
const NEW_ID = 'n2w3c4r5d6i7';
const LOGIN_ID = '0123456789abcdef'.repeat(2);
const LOGIN_PATH = '/api/instance/credential-logins';
const LOGIN_ITEM = `${LOGIN_PATH}/${LOGIN_ID}`;
const LOGIN_EXPIRES = { expiresAt: '2025-12-29T09:20:00.000Z', needsCode: true };
const LOGIN_TIME = { expiresAt: 1767000000000, needsCode: true };
const LOGIN_LINK = { url: 'https://login.example.test/authorize?scope=profile%20email', userCode: 'DEVICE-PJ54' };
const AUTH_CODE = 'AUTHORIZATION-TEST-57F3';
const TOKEN = 'TOKEN-TEST-519D';

// The expected refusal: the code with the handler's own wording (the module's wording never appears; the sentinels
// in each module reply check that).
const failure = (code, extra = {}) => credentialError(code, extra).body;

/** What a stub module returns on success: every public field, plus fields that must never leave the server. */
function successModule(calls) {
  const record = (name, value) => async args => { calls.push([name, args]); return value; };
  return {
    describeEngines: record('describeEngines', { ok: true, data: {
      claude: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret', hint: SAVED }, { kind: 'unknown-kind' }], extra: SAVED },
      codex: { kinds: [{ kind: 'login', baseUrl: 'none', input: 'login', verificationOrigins: [ADDRESS] }] },
      unsupported: { kinds: [{ kind: 'api-key', baseUrl: 'none', input: 'secret' }] },
    } }),
    listCredentials: record('listCredentials', { ok: true, data: [
      { id: 'aaaaaaaaaaaa', runtime: 'codex', name: 'Alpha', kind: 'login', builtin: false, isDefault: false,
        health: { state: 'ok', until: 'soon' }, users: { count: 0 }, quota: { recordedAt: 1767000000000, live: true, token: SAVED,
          fiveHour: { usedPercent: 12.5, resetsAt: 1767003600, detail: SAVED }, sevenDay: { usedPercent: 140, resetsAt: 1767500000 },
          pools: [{ id: 'pool-1', label: 'Pro', fiveHour: { usedPercent: 3, resetsAt: -1 }, sevenDay: { usedPercent: 40, resetsAt: null }, token: SAVED },
            { label: SAVED }] } },
      { id: ID, runtime: 'claude', name: 'Work', kind: 'api-key', baseHost: 'https://api.example.com', last4: 'WXYZ',
        builtin: false, isDefault: true, health: { state: 'rate_limited', until: '2025-12-29T17:20:00+08:00' }, users: { count: 2 },
        baseUrl: `${ADDRESS}&secret=${SAVED}`, quota: { token: SAVED }, path: `/home/agent/.zylos/credentials/${ID}` },
      { id: 'short0000001', runtime: 'claude', name: 'Short', kind: 'auth-token', baseHost: ADDRESS, last4: 'ABCDE',
        builtin: false, isDefault: 'yes', health: { state: 'other', until: { at: SAVED } }, users: { count: -1 } },
      { id: 'builtin', runtime: 'claude', name: 'Your login', kind: 'login', builtin: true, isDefault: false,
        health: { state: 'ok', until: null, detail: SAVED }, users: { count: 0, groups: ['openmax:group-a'] }, secret: SAVED },
      { id: 'zzzzzzzzzzzz', runtime: 'unsupported', name: SAVED, kind: 'api-key' },
      { id: '../../etc', runtime: 'claude', name: SAVED, kind: 'api-key' },
    ] }),
    addCredential: record('addCredential', { ok: true, data: { id: NEW_ID, secret: SAVED, path: '/home/agent/x' } }),
    replaceCredential: record('replaceCredential', { ok: true, data: { id: ID, secret: SAVED, restart: {
      accepted: [{ sessionGroup: 'openmax:group-a', runId: 'run-1', token: SAVED }],
      not_restarted: [{ sessionGroup: 'telegram:dm-b', reason: 'stopped' }], unknown: [], extra: [SAVED] } } }),
    removeCredential: record('removeCredential', { ok: true, data: { removed: SAVED } }),
    setDefaultCredential: record('setDefaultCredential', { ok: true, data: { previous: SAVED,
      restart: { accepted: [], not_restarted: [], unknown: [{ sessionGroup: 'openmax:group-a' }, { reason: 'observation_failed' }] } } }),
  };
}

// The stub lists out of order; the response sorts by engine, the engine's own login first, then by name.
const EXPECTED_LIST = {
  items: [
    { id: 'builtin', runtime: 'claude', name: 'Your login', kind: 'login', baseHost: null, last4: null, builtin: true,
      isDefault: false, health: { state: 'ok', until: null }, quota: null, users: { count: 0 } },
    { id: 'short0000001', runtime: 'claude', name: 'Short', kind: 'auth-token', baseHost: null, last4: null,
      builtin: false, isDefault: null, health: { state: 'unknown', until: null }, quota: null, users: { count: null } },
    { id: ID, runtime: 'claude', name: 'Work', kind: 'api-key', baseHost: 'https://api.example.com', last4: 'WXYZ',
      builtin: false, isDefault: true, health: { state: 'rate_limited', until: '2025-12-29T09:20:00.000Z' }, quota: null, users: { count: 2 } },
    { id: 'aaaaaaaaaaaa', runtime: 'codex', name: 'Alpha', kind: 'login', baseHost: null, last4: null, builtin: false,
      isDefault: false, health: { state: 'ok', until: null }, quota: { recordedAt: '2025-12-29T09:20:00.000Z', live: true,
        fiveHour: { usedPercent: 12.5, resetsAt: '2025-12-29T10:20:00.000Z' }, sevenDay: null,
        pools: [{ id: 'pool-1', label: 'Pro', fiveHour: null, sevenDay: { usedPercent: 40, resetsAt: null } }] }, users: { count: 0 } },
  ],
  nextCursor: null,
  engines: {
    claude: { kinds: [{ kind: 'api-key', baseUrl: 'optional', input: 'secret' }] },
    codex: { kinds: [{ kind: 'login', baseUrl: 'none', input: 'login' }] },
  } };

const ROUTES = {
  list: { method: 'GET', path: '/api/instance/credentials', op: 'list', expected: EXPECTED_LIST },
  add: { method: 'POST', path: '/api/instance/credentials', op: 'addCredential',
    body: { runtime: 'claude', name: 'Work 2', kind: 'api-key', secret: SUBMIT, baseUrl: 'https://api.example.com/v1' },
    args: { runtime: 'claude', name: 'Work 2', kind: 'api-key', secret: SUBMIT, baseUrl: 'https://api.example.com/v1' },
    expected: { ok: true, id: NEW_ID } },
  setDefault: { method: 'PUT', path: '/api/instance/credentials/default', op: 'setDefaultCredential',
    body: { runtime: 'claude', id: ID, confirmed: true }, args: { runtime: 'claude', id: ID, confirmed: true },
    expected: { ok: true, restart: { accepted: [], notRestarted: [],
      unknown: [{ sessionGroup: 'openmax:group-a', runId: null, displayName: 'Group A' }], incomplete: true } } },
  replace: { method: 'PUT', path: `/api/instance/credentials/${ID}`, op: 'replaceCredential',
    body: { secret: SUBMIT }, args: { id: ID, secret: SUBMIT },
    expected: { ok: true, id: ID, restart: {
      accepted: [{ sessionGroup: 'openmax:group-a', runId: 'run-1', displayName: 'Group A' }],
      notRestarted: [{ sessionGroup: 'telegram:dm-b', runId: null, displayName: null }], unknown: [], incomplete: false } } },
  remove: { method: 'DELETE', path: `/api/instance/credentials/${ID}`, op: 'removeCredential', args: { id: ID },
    expected: { ok: true } },
};

// Who may do what, written out here rather than derived from the permission tables.
const ALLOWED = {
  cookie: ['list', 'add', 'setDefault', 'replace', 'remove'],
  admin: ['list', 'add', 'setDefault', 'replace', 'remove'],
  read: ['list'],
  'instance.read': ['list'],
  'instance.settings': ['add', 'setDefault', 'replace', 'remove'],
  'groups.settings': [],
  'groups.read': [],
};

async function fixture(t, { module, captureStderr = false } = {}) {
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const cookie = 'credential-route-cookie';
  const scopes = Object.keys(ALLOWED).filter(name => name !== 'cookie');
  const tokens = Object.fromEntries(scopes.map((scope, index) => [scope, `zylos_st_${String(index).repeat(64)}`]));
  const authStore = {
    getSession: hash => hash === digest(cookie) ? { created_at: Date.now(), last_activity_at: Date.now() } : null,
    touchSession() {}, deleteSession() {}, cleanupSessions() {}, cleanupExpiredApiSessions() {},
    getApiSession(hash) {
      const scope = scopes.find(name => hash === digest(tokens[name]));
      return scope ? { api_key_id: scope, scope, key_scope: scope, expires_at: Date.now() + 60000 } : null;
    },
  };
  const auth = new AuthGate({ auth: { enabled: true, password: 'scrypt:fixture' } }, authStore);
  const calls = [];
  const state = { module: module ?? successModule(calls), requests: 0 };
  const server = http.createServer(async (req, res) => {
    state.requests++;
    const url = new URL(req.url, 'http://localhost');
    // As index.js does: the raw path names the response's timestamp catalogue.
    res.apiPath = url.pathname;
    if (await auth.handle(req, res, url)) return;
    try {
      if (await handleCredentialRoutes(req, res, url, { auth, runtimes: ['claude', 'codex'],
        credentials: async () => state.module,
        displayNames: () => key => ({ 'openmax:group-a': 'Group A', 'openmax:group-c': 'Group C' })[key] ?? null })) return;
    } catch (error) {
      logInternalError(res, error);
      sendJson(res, 500, { error: 'internal_error' });
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const logs = captureStderr ? [] : captureLogs(t);
  if (captureStderr) {
    const write = process.stderr.write;
    process.stderr.write = function (chunk, ...rest) {
      logs.push(String(chunk));
      return write.call(this, chunk, ...rest);
    };
    t.after(() => { process.stderr.write = write; });
  }
  t.after(async () => {
    clearInterval(auth._cleanupTimer); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  async function request(route, { identity = 'cookie', body = route.body, raw, origin = base } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (origin !== null) headers.origin = origin;
    if (identity === 'cookie') headers.cookie = `__Secure-zylos_dashboard_session=${cookie}`;
    else if (tokens[identity]) headers.authorization = `Bearer ${tokens[identity]}`;
    const response = await fetch(base + route.path, { method: route.method, headers,
      ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, headers: [...response.headers].flat().join('\n'), text, body: JSON.parse(text) };
  }
  async function head(pathname, identity) {
    const response = await fetch(base + pathname, { method: 'HEAD', headers: { authorization: `Bearer ${tokens[identity]}` } });
    return { status: response.status, text: await response.text() };
  }
  return { request, head, calls, logs, state, base, tokens, authStore };
}

/** Everything written to the console or the process streams while the test runs. */
const capturedLogs = new WeakMap();
function captureLogs(t) {
  if (capturedLogs.has(t)) return capturedLogs.get(t);
  const lines = [];
  capturedLogs.set(t, lines);
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of Object.keys(originals)) console[name] = (...args) => lines.push(args.map(String).join(' '));
  const writes = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = function (chunk, ...rest) { lines.push(String(chunk)); return writes.out.call(this, chunk, ...rest); };
  process.stderr.write = function (chunk, ...rest) { lines.push(String(chunk)); return writes.err.call(this, chunk, ...rest); };
  t.after(() => {
    Object.assign(console, originals);
    process.stdout.write = writes.out; process.stderr.write = writes.err;
  });
  return lines;
}

function assertNoSentinel(where, ...texts) {
  for (const text of texts) for (const sentinel of SENTINELS) {
    assert.equal(String(text).includes(sentinel), false, `${where} contains ${sentinel}`);
  }
}

test('each identity reaches exactly the credential routes it may use, and no response or log holds a secret', async t => {
  const f = await fixture(t);
  for (const [identity, allowed] of Object.entries(ALLOWED)) {
    for (const [name, route] of Object.entries(ROUTES)) {
      const where = `${identity} ${name}`;
      f.calls.length = 0;
      const response = await f.request(route, { identity });
      assertNoSentinel(where, response.text, response.headers);
      assert.match(response.headers, /cache-control\nno-store/, `${where} is not cached`);
      if (!allowed.includes(name)) {
        assert.equal(response.status, 403, where);
        assert.equal(response.body.error.code, 'insufficient_scope', where);
        assert.deepEqual(f.calls, [], `${where} never reaches the module`);
        continue;
      }
      assert.equal(response.status, 200, where);
      assert.deepEqual(response.body, route.expected, `${where} returns only the projected fields`);
      if (route.op === 'list') {
        assert.deepEqual(f.calls.map(([op]) => op).sort(), ['describeEngines', 'listCredentials'], where);
      } else {
        assert.deepEqual(f.calls, [[route.op, route.args]], `${where} hands the module exactly the accepted fields`);
      }
    }
  }
  assertNoSentinel('logs', f.logs.join('\n'));
});

test('a signed-in page writes only from its own origin, and an unauthenticated caller reaches nothing', async t => {
  const f = await fixture(t);
  for (const name of ['add', 'setDefault', 'replace', 'remove']) {
    const response = await f.request(ROUTES[name], { origin: 'https://elsewhere.example' });
    assert.deepEqual([response.status, response.body.error.code], [403, 'same_origin_required'], name);
  }
  for (const name of Object.keys(ROUTES)) {
    const response = await f.request(ROUTES[name], { identity: 'nobody' });
    assert.equal(response.status, 401, name);
  }
  assert.deepEqual(f.calls, []);
});

test('a replacement takes only the new key, and the list takes no parameters; both are refused before the module', async t => {
  const f = await fixture(t);
  // A replacement takes no address, with or without a new key, and always needs the new key.
  for (const body of [{ baseUrl: 'https://api.example.com/v1' }, { secret: SUBMIT, baseUrl: 'https://api.example.com/v1' },
    { secret: SUBMIT, baseUrl: '' }, { confirmed: true }, { secret: '   ', confirmed: true }]) {
    const response = await f.request(ROUTES.replace, { body });
    assert.deepEqual([response.status, response.body], [400, failure('INVALID_ARGUMENT')], JSON.stringify(body));
    assertNoSentinel('replace', response.text);
  }
  // The list takes no parameters and names the one it refuses (list API standard rule 2.5).
  const query = await f.request({ method: 'GET', path: '/api/instance/credentials?runtime=claude' });
  assert.deepEqual([query.status, query.body.error.code, query.body.error.param], [400, 'invalid_parameter', 'runtime']);
  assert.deepEqual(f.calls, []);
});

test('unknown codes, module wording and thrown errors become fixed errors; logs carry only the mapped code', async t => {
  const outcomes = [
    [{ ok: false, error: { code: `WEIRD_${SAVED}`, message: SAVED } }, 500, failure('CREDENTIAL_ERROR')],
    [{ ok: false, error: { code: 'CREDENTIAL_RUNTIME_MISMATCH', message: SAVED, stack: SAVED } }, 409, failure('CREDENTIAL_RUNTIME_MISMATCH')],
    [{ ok: false, error: { code: 'CREDENTIAL_UNAVAILABLE', message: SAVED } }, 503, failure('CREDENTIAL_UNAVAILABLE')],
    [{ ok: false }, 500, failure('CREDENTIAL_ERROR')],
    [{ ok: 'true', data: { id: NEW_ID } }, 500, failure('CREDENTIAL_ERROR')],
    [null, 500, failure('CREDENTIAL_ERROR')],
    ['throw', 500, failure('CREDENTIAL_ERROR')],
  ];
  for (const [index, [outcome, status, body]] of outcomes.entries()) {
    const module = { addCredential: async () => {
      if (outcome === 'throw') throw Object.assign(new Error(`adapter said ${SAVED}`), { code: 'CREDENTIAL_NAME_TAKEN' });
      return outcome;
    } };
    // Named by position: the runner prints test names while the logs are captured.
    await t.test(`outcome ${index}`, async t => {
      const f = await fixture(t, { module });
      const response = await f.request(ROUTES.add);
      assert.deepEqual([response.status, response.body], [status, body]);
      assertNoSentinel('response', response.text, response.headers);
      const logs = f.logs.join('\n');
      assertNoSentinel('logs', logs);
      assert.match(logs, new RegExp(`\\[credentials\\] add code=${body.error.code}`));
    });
  }
});

test('a refused write keeps only the lists needed to decide what to do next', async t => {
  const f = await fixture(t, { module: {
    replaceCredential: async () => ({ ok: false, error: { code: 'CONFIRMATION_REQUIRED', message: SAVED,
      affected: [{ sessionGroup: 'openmax:group-a', runId: 'run-1', secret: SAVED }, 'openmax:group-c', 42],
      groups: [{ sessionGroup: 'openmax:group-a', status: 'starting' }, { sessionGroup: 'openmax:group-c', status: SAVED }] } }),
    setDefaultCredential: async () => ({ ok: false, error: { code: 'CONFIRMATION_REQUIRED', message: SAVED, affected: [],
      groups: [{ sessionGroup: 'openmax:group-a', status: 'unaffected' }] } }),
    removeCredential: async () => ({ ok: false, error: { code: 'IN_USE', message: SAVED, isDefault: true,
      references: [{ sessionGroup: 'openmax:group-a', runId: 'run-1', runtime: 'claude' }], detail: SAVED } }),
  } });
  const replaced = await f.request(ROUTES.replace);
  assert.deepEqual([replaced.status, replaced.body], [409, failure('CONFIRMATION_REQUIRED', { affected: [
    { sessionGroup: 'openmax:group-a', runId: 'run-1', displayName: 'Group A', status: 'starting' },
    { sessionGroup: 'openmax:group-c', runId: null, displayName: 'Group C', status: 'unknown' }] })]);
  // No group listed but the sessions were not all read: still a question, with nothing named.
  const defaulted = await f.request(ROUTES.setDefault);
  assert.deepEqual([defaulted.status, defaulted.body], [409, failure('CONFIRMATION_REQUIRED', { affected: [] })]);
  const removed = await f.request(ROUTES.remove);
  assert.deepEqual([removed.status, removed.body], [409, failure('IN_USE', {
    references: [{ sessionGroup: 'openmax:group-a', displayName: 'Group A' }], isDefault: true })]);
  assertNoSentinel('responses', replaced.text, defaulted.text, removed.text, f.logs.join('\n'));
});

test('a failed verification shows neither the full address nor the adapter text', async t => {
  const FAILED = { code: 'CREDENTIAL_VERIFY_FAILED', reason: 'unauthorized' };
  const cases = [
    [{ ...FAILED, baseHost: 'https://ADDR-SENTINEL.example' },
      failure('CREDENTIAL_VERIFY_FAILED', { baseHost: 'https://ADDR-SENTINEL.example' })],
    [{ ...FAILED, baseHost: ADDRESS }, failure('CREDENTIAL_VERIFY_FAILED')],
    [{ ...FAILED, baseHost: 'https://user:pw@ADDR-SENTINEL.example' }, failure('CREDENTIAL_VERIFY_FAILED')],
    [FAILED, failure('CREDENTIAL_VERIFY_FAILED')],
    // A check the adapter could not finish, or one that threw, is not a rejected key.
    [{ ...FAILED, reason: 'rate_limited', uncertain: true }, failure('CREDENTIAL_VERIFY_UNCERTAIN'), 503],
    [{ ...FAILED, reason: 'network' }, failure('CREDENTIAL_VERIFY_UNCERTAIN'), 503],
  ];
  for (const [error, body, status = 422] of cases) {
    const f = await fixture(t, { module: { addCredential: async () => ({ ok: false, error: { ...error,
      message: `401 from ${ADDRESS}: ${RAW}`, url: ADDRESS, cause: { body: RAW, request: { url: ADDRESS } } } }) } });
    const response = await f.request(ROUTES.add);
    assert.deepEqual([response.status, response.body], [status, body], JSON.stringify(error));
    assertNoSentinel('verify failure', response.text, response.headers, f.logs.join('\n'));
  }
});

test('a response holding the submitted secret is replaced as a whole, whatever its characters', async t => {
  for (const [submitted, echoed] of [[SUBMIT, SUBMIT], [SUBMIT_SPECIAL, SUBMIT_SPECIAL], [`  ${SUBMIT}\n`, SUBMIT]]) {
    const f = await fixture(t, { module: { replaceCredential: async () => ({ ok: true, data: { id: ID,
      restart: { accepted: [{ sessionGroup: `openmax:group-${echoed}`, runId: 'run-1' }], notRestarted: [], unknown: [] } } }) } });
    const response = await f.request(ROUTES.replace, { body: { secret: submitted } });
    assert.deepEqual([response.status, response.body], [500, failure('CREDENTIAL_ERROR')], JSON.stringify(submitted));
    assert.equal(response.text.includes('SUBMIT-SENTINEL'), false);
    assert.match(f.logs.join('\n'), /\[credentials\] response withheld/);
  }
});

test('each credential method and path reaches the operation the table names, and nothing else does', async t => {
  const f = await fixture(t);
  const reached = async (method, path, body) => {
    f.calls.length = 0;
    const response = await f.request({ method, path, body }, { identity: 'admin' });
    return [response.status, f.calls.map(([op]) => op)];
  };
  assert.deepEqual(await reached('PUT', '/api/instance/credentials/default', ROUTES.setDefault.body), [200, ['setDefaultCredential']]);
  assert.deepEqual(await reached('PUT', `/api/instance/credentials/${ID}`, ROUTES.replace.body), [200, ['replaceCredential']]);
  assert.deepEqual(await reached('PUT', '/api/instance/credentials/builtin', ROUTES.replace.body), [200, ['replaceCredential']]);
  assert.deepEqual(await reached('PUT', `/api/instance/credentials/${ID}`, { ...ROUTES.replace.body, confirmed: true }), [200, ['replaceCredential']]);
  for (const [method, path] of [['GET', `/api/instance/credentials/${ID}`], ['PATCH', `/api/instance/credentials/${ID}`],
    ['DELETE', '/api/instance/credentials/default'], ['GET', '/api/instance/credentials/default'],
    ['PUT', '/api/instance/credentials'], ['DELETE', '/api/instance/credentials']]) {
    assert.deepEqual(await reached(method, path, method === 'GET' ? undefined : {}), [404, []], `${method} ${path}`);
  }
  // HEAD is looked up as GET: a read key may send it, the list operation runs and no body comes back.
  f.calls.length = 0;
  const head = await f.head(ROUTES.list.path, 'read');
  assert.deepEqual([head.status, head.text], [200, '']);
  assert.deepEqual(f.calls.map(([op]) => op).sort(), ['describeEngines', 'listCredentials']);
});

// The path edges the fleet proxy test sends too: the same requests reach the same operations.
test('credential writes at path edges reach the same operations as through the fleet', async t => {
  const f = await fixture(t);
  for (const route of CREDENTIAL_PATH_CASES) {
    f.calls.length = 0;
    const response = await f.request(route, { identity: 'admin' });
    const label = `${route.method} ${route.path}`;
    assert.deepEqual(f.calls.map(([op]) => op), route.op ? [route.op] : [], label);
    if (route.op) assert.equal(response.status, 200, label);
    else assert.ok(response.status >= 400, label);
  }
});

// The list's times go out as ISO times from the response's timestamp catalogue, which matches the path the handler
// matches: repeated slashes merged.
test('the list sends its health and quota times as ISO times, also on a path with repeated slashes', async t => {
  const f = await fixture(t);
  for (const path of [ROUTES.list.path, '/api//instance///credentials']) {
    const response = await f.request({ method: 'GET', path }, { identity: 'admin' });
    assert.deepEqual([response.status, response.body.items], [200, EXPECTED_LIST.items], path);
  }
});

// The fleet path: the real AuthGate and FleetProxy of a local Dashboard relay over loopback to the remote Dashboard of
// fixture() (its real AuthGate and credential handler; only the Core credential module is stubbed). The secret reaches
// the remote module and nothing else: neither reply nor the logs of either Dashboard (one process) hold a sentinel.
test('through the fleet, the remote receives the request and no reply or log on either side holds a secret', async t => {
  const remote = await fixture(t);
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const cookie = 'fleet-hub-cookie';
  // auth.js keeps one session store per process and the last AuthGate created sets it, so the two Dashboards of this
  // process share one store: the local browser session and the remote's keys.
  const hubAuth = new AuthGate({ auth: { enabled: true, password: 'scrypt:fixture' } }, { ...remote.authStore,
    getSession: hash => hash === digest(cookie) ? { created_at: Date.now(), last_activity_at: Date.now() } : remote.authStore.getSession(hash),
  });
  const proxy = new FleetProxy({ config: { fleet: { agents: [{ name: 'Remote', base_url: remote.base }] } },
    poller: { getSessionToken: async () => remote.tokens.admin }, authGate: hubAuth });
  const hub = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await hubAuth.handle(req, res, url)) return;
    if (!await proxy.handle(req, res, url)) sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  t.after(async () => {
    clearInterval(hubAuth._cleanupTimer); hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
  });
  for (const name of ['list', 'add', 'replace']) {
    const route = ROUTES[name];
    const where = `fleet ${name}`;
    remote.calls.length = 0;
    const response = await fetch(`${hubBase}/fleet/Remote${route.path}`, { method: route.method,
      headers: { 'content-type': 'application/json', origin: hubBase, cookie: `__Secure-zylos_dashboard_session=${cookie}` },
      ...(route.body ? { body: JSON.stringify(route.body) } : {}) });
    const text = await response.text();
    assertNoSentinel(where, text, [...response.headers].flat().join('\n'));
    assert.equal(response.status, 200, where);
    assert.deepEqual(JSON.parse(text), route.expected, `${where} relays only the projected fields`);
    if (route.op === 'list') {
      assert.deepEqual(remote.calls.map(([op]) => op).sort(), ['describeEngines', 'listCredentials'], where);
    } else {
      assert.deepEqual(remote.calls, [[route.op, route.args]], `${where} reaches the remote module with the secret`);
    }
  }
  let statusCalls = 0;
  remote.state.module.loginStatus = () => {
    statusCalls++;
    return { ok: true, data: { ...LOGIN_TIME, ...LOGIN_LINK, state: 'waiting' } };
  };
  const route = { method: 'GET', path: LOGIN_ITEM };
  for (const identity of ['read', 'instance.read']) {
    const local = await remote.request(route, { identity, origin: null });
    assert.equal(local.status, 403);
    assert.equal(statusCalls, 0);
    const before = remote.state.requests;
    const fleet = await fetch(`${hubBase}/fleet/Remote${LOGIN_ITEM}`, {
      headers: { authorization: `Bearer ${remote.tokens[identity]}` },
    });
    assert.equal(fleet.status, 403);
    await fleet.text();
    assert.equal(remote.state.requests, before);
  }
  const localAdmin = await remote.request(route, { identity: 'admin', origin: null });
  assert.deepEqual([localAdmin.status, localAdmin.body],
    [200, { ok: true, state: 'waiting', ...LOGIN_EXPIRES, ...LOGIN_LINK }]);
  const before = remote.state.requests;
  const fleetAdmin = await fetch(`${hubBase}/fleet/Remote${LOGIN_ITEM}`, {
    headers: { authorization: `Bearer ${remote.tokens.admin}` },
  });
  assert.deepEqual([fleetAdmin.status, await fleetAdmin.json()], [200, localAdmin.body]);
  assert.equal(remote.state.requests, before + 1);
  assert.equal(statusCalls, 2);
  assertNoSentinel('logs of both Dashboards', remote.logs.join('\n'));
});


test('subscription sign-in projects only public fields and contains Core errors before HTTP logs', async t => {
  const ok = data => ({ ok: true, data: { ...data, token: TOKEN, authorization: AUTH_CODE } });
  const denied = (code, fields = {}) => ({ ok: false, error: { code, message: TOKEN, ...fields } });
  const userCodeHint = { en: 'English hint', zh: '中文提示' };
  let start = ok({ loginId: LOGIN_ID, ...LOGIN_LINK, ...LOGIN_TIME, userCodeHint });
  let status = ok({ state: 'waiting', ...LOGIN_LINK, ...LOGIN_TIME });
  let submit = ok({});
  let cancellations = 0;
  const f = await fixture(t, { captureStderr: true, module: {
    startLogin: () => start,
    loginStatus: () => status,
    submitLoginCode: ({ code }) => {
      assert.equal(code, AUTH_CODE);
      return submit;
    },
    cancelLogin: ({ loginId }) => {
      assert.equal(loginId, LOGIN_ID);
      cancellations++;
      return ok({});
    },
  } });
  const check = async (method, path, expectedStatus, expectedBody, body) => {
    const response = await f.request({ method, path, body }, { origin: method === 'GET' ? null : f.base });
    assert.deepEqual([response.status, response.body], [expectedStatus, expectedBody]);
    for (const sentinel of [AUTH_CODE, TOKEN]) {
      assert.equal(response.text.includes(sentinel), false);
      assert.equal(response.headers.includes(sentinel), false);
    }
  };
  const requestBody = { runtime: 'codex', name: 'Work' };
  await check('POST', LOGIN_PATH, 200, { ok: true, loginId: LOGIN_ID, ...LOGIN_EXPIRES, ...LOGIN_LINK, userCodeHint }, requestBody);
  for (const phase of ['waiting', 'verifying']) {
    status = ok({ state: phase, ...LOGIN_LINK, ...LOGIN_TIME, userCodeHint });
    await check('GET', LOGIN_ITEM, 200, { ok: true, state: phase, ...LOGIN_EXPIRES, ...LOGIN_LINK });
  }
  await check('POST', LOGIN_ITEM + '/code', 200, { ok: true }, { code: AUTH_CODE });
  status = ok({ state: 'succeeded', ...LOGIN_TIME, ...LOGIN_LINK, credentialId: NEW_ID,
    restart: { accepted: [], not_restarted: [{ sessionGroup: 'openmax:group-a', token: TOKEN }], unknown: [] } });
  await check('GET', LOGIN_ITEM, 200, { ok: true, state: 'succeeded', ...LOGIN_EXPIRES, credentialId: NEW_ID,
    restart: { accepted: [], notRestarted: [{ sessionGroup: 'openmax:group-a', runId: null, displayName: 'Group A' }],
      unknown: [], incomplete: false } });
  await check('DELETE', LOGIN_ITEM, 200, { ok: true });
  assert.equal(cancellations, 1);
  for (const state of ['cancelled', 'expired']) {
    status = ok({ state, ...LOGIN_TIME, ...LOGIN_LINK });
    for (let attempt = 0; attempt < 2; attempt++) await check('GET', LOGIN_ITEM, 200, { ok: true, state, ...LOGIN_EXPIRES });
  }
  submit = denied('LOGIN_EXPIRED');
  await check('POST', LOGIN_ITEM + '/code', 410, failure('LOGIN_EXPIRED'), { code: AUTH_CODE });
  submit = denied('INVALID_ARGUMENT');
  await check('POST', LOGIN_ITEM + '/code', 400, failure('INVALID_ARGUMENT'), { code: AUTH_CODE });
  for (const [raw, code] of [['LOGIN_FAILED', 'LOGIN_FAILED'], [TOKEN, 'CREDENTIAL_ERROR']]) {
    status = ok({ state: 'failed', ...LOGIN_TIME, error: { code: raw, message: AUTH_CODE } });
    await check('GET', LOGIN_ITEM, 200, { ok: true, state: 'failed', ...LOGIN_EXPIRES, error: { code } });
  }
  start = denied('LOGIN_FAILED', { url: 'https://rejected.example.test/' });
  await check('POST', LOGIN_PATH, 422, failure('LOGIN_FAILED'), requestBody);
  for (const badField of [
    { url: 'http://login.example.test/' },
    { userCode: 'x'.repeat(17) },
    { userCodeHint: 'hint' },
    { userCodeHint: { en: 'hint' } },
    { userCodeHint: { ...userCodeHint, zh: 'x'.repeat(257) } },
    { userCodeHint: { ...userCodeHint, extra: TOKEN } },
  ]) {
    start = ok({ loginId: LOGIN_ID, ...LOGIN_TIME, ...LOGIN_LINK, ...badField });
    status = ok({ state: 'waiting', ...LOGIN_TIME, ...LOGIN_LINK, ...badField });
    const before = cancellations;
    await check('POST', LOGIN_PATH, 500, failure('CREDENTIAL_ERROR'), requestBody);
    assert.equal(cancellations, before + 1);
    if (Object.hasOwn(badField, 'userCodeHint')) {
      await check('GET', LOGIN_ITEM, 200, { ok: true, state: 'waiting', ...LOGIN_EXPIRES, ...LOGIN_LINK });
    } else {
      await check('GET', LOGIN_ITEM, 500, failure('CREDENTIAL_ERROR'));
    }
    assert.equal(cancellations, before + 1);
  }
  f.state.module.startLogin = () => { throw new Error(TOKEN); };
  await check('POST', LOGIN_PATH, 500, failure('CREDENTIAL_ERROR'), requestBody);
  const stderr = f.logs.join('');
  assert.match(stderr, /\[credentials\] startLogin code=CREDENTIAL_ERROR/);
  for (const sentinel of [AUTH_CODE, TOKEN, LOGIN_LINK.userCode, '[http] internal_error']) {
    assert.equal(stderr.includes(sentinel), false, sentinel);
  }
});

test('subscription sign-in withholds a projected response containing the submitted code', t => {
  const logs = captureLogs(t);
  const projected = { status: 200, body: { ok: true, nested: [{ note: `value:${AUTH_CODE}` }] } };
  assert.deepEqual(withholdSubmitted(projected, [`  ${AUTH_CODE}  `]), credentialError('CREDENTIAL_ERROR'));
  assert.deepEqual(logs, ['[credentials] response withheld']);
});
