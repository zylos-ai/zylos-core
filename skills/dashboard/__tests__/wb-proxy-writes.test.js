import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { AuthGate } from '../src/lib/auth.js';
import { FleetProxy } from '../src/lib/fleet-proxy.js';
import { workbenchWriteRoutes } from './fixtures/workbench-write-routes.js';
import { CREDENTIAL_PATH_CASES } from './fixtures/credential-path-cases.js';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function fixture(t, remoteScope) {
  const localToken = `zylos_st_${'a'.repeat(64)}`;
  const cookie = 'private-browser-session';
  const store = {
    getSession: hash => hash === digest(cookie) ? { created_at: Date.now(), last_activity_at: Date.now(), remember: 0 } : null,
    touchSession() {}, deleteSession() {}, cleanupSessions() {}, cleanupExpiredApiSessions() {},
    getApiSession: hash => hash === digest(localToken) ? {
      api_key_id: 1, scope: 'read', key_scope: 'read', expires_at: Date.now() + 60_000, key_revoked_at: null,
    } : null,
  };
  const auth = new AuthGate({ auth: { enabled: true, password: 'scrypt:fixture' } }, store);
  t.after(() => clearInterval(auth._cleanupTimer));
  const forwarded = [];
  let tokenReads = 0;
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: 'https://remote.invalid/dashboard' }] } },
    poller: { getSessionToken: async () => { tokenReads++; return remoteScope === 'admin' ? 'remote-admin-fixture' : 'remote-read-fixture'; } },
    fetch: async (url, options) => {
      let received = '';
      if (options.body && typeof options.body !== 'string' && !Buffer.isBuffer(options.body)) {
        for await (const chunk of options.body) received += chunk.toString();
      } else received = options.body?.toString() || '';
      forwarded.push({ url, method: options.method || 'GET', body: received, headers: options.headers });
      const body = remoteScope !== 'admin' ? { ok: false, error: { code: 'insufficient_scope', message: 'insufficient_scope' }, required: 'admin' }
        : url.endsWith('/uploads/config') ? { maxUploadBytes: 1024 * 1024 } : { ok: true, data: { accepted: true } };
      return new Response(JSON.stringify(body), { status: remoteScope === 'admin' ? 200 : 403,
        headers: { 'content-type': 'application/json', 'x-remote-result': 'preserved' } });
    },
  });
  async function request(route, localScope = 'admin', requestOrigin = 'http://hub.test') {
    const req = Readable.from(route.body === null ? [] : [Buffer.from(route.body)]);
    req.method = route.method;
    req.url = `/fleet/Remote${route.path}${route.attachment ? '' : '?exact=1'}`;
    req.headers = { host: 'hub.test', origin: 'http://hub.test', 'content-type': route.contentType || 'application/json',
      ...(localScope === 'read' ? { authorization: `Bearer ${localToken}` } : { cookie: `__Secure-zylos_dashboard_session=${cookie}` }) };
    if (requestOrigin === null) delete req.headers.origin; else req.headers.origin = requestOrigin;
    const response = Object.assign(new EventEmitter(), { status: null, headers: {}, body: '',
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); },
      end(body) { this.body += body?.toString() ?? ''; this.writableFinished = true; },
    });
    const url = new URL(req.url, 'http://hub.test');
    if (!await auth.handle(req, response, url)) await proxy.handle(req, response, url);
    return response;
  }
  return { request, forwarded, tokenReads: () => tokenReads };
}

// Cross-module permission integration: actual AuthGate and FleetProxy, in-memory
// sessions and an injected upstream transport. Run for workbench write routes or
// either allowlist; skip UI-only edits. No sockets, child processes, DB, PM2 or
// tmux. Auth cleanup timer belongs to this test and is removed in teardown.
for (const route of workbenchWriteRoutes) {
  test(`workbench proxy ${route.method} ${route.path} follows local and remote key scopes`, { timeout: 5000 }, async t => {
    const adminRemote = fixture(t, 'admin');
    let response = await adminRemote.request(route, 'read');
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.body), { ok: false, error: { code: 'insufficient_scope', message: 'insufficient_scope' }, required: 'admin' });
    assert.equal(adminRemote.forwarded.length, 0);
    response = await adminRemote.request(route);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { ok: true, data: { accepted: true } });
    assert.equal(response.headers['x-remote-result'], 'preserved');
    assert.equal(adminRemote.forwarded.length, route.attachment ? 2 : 1);
    if (route.attachment) {
      assert.equal(adminRemote.forwarded[0].method, 'GET');
      assert.equal(adminRemote.forwarded[0].url, 'https://remote.invalid/dashboard' + route.path + '/config');
    }
    const forwarded = adminRemote.forwarded.at(-1);
    assert.deepEqual({ ...forwarded, headers: undefined }, {
      url: `https://remote.invalid/dashboard${route.path}${route.attachment ? '' : '?exact=1'}`, method: route.method,
      body: route.body ?? '', headers: undefined,
    });
    assert.equal(forwarded.headers.authorization, 'Bearer remote-admin-fixture');
    const readRemote = fixture(t, 'read');
    response = await readRemote.request(route);
    assert.equal(response.status, 403);
    assert.equal(readRemote.forwarded.length, 1);
    assert.deepEqual(JSON.parse(response.body), { ok: false, error: { code: 'insufficient_scope', message: 'insufficient_scope' }, required: 'admin' });
    assert.equal(readRemote.forwarded[0].headers.authorization, 'Bearer remote-read-fixture');
  });
}

test('workbench proxy rejects writes outside the registered table before upstream', { timeout: 5000 }, async t => {
  const f = fixture(t, 'admin');
  for (const route of [
    { method: 'POST', path: '/api/groups/telegram%3Ateam/name', body: '{}' },
    { method: 'PUT', path: '/api/groups/telegram%3Ateam/unregistered', body: '{}' },
    { method: 'POST', path: '/api/instance/actions/upgrade', body: '{}' },
  ]) {
    const response = await f.request(route);
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.body), { ok: false, error: { code: 'not_allowed_via_fleet', message: "This change can't be made when opening another agent from the fleet" } });
    assert.equal(f.forwarded.length, 0);
  }
});


// The object API proxy must enforce browser origin before exchanging a remote
// credential; all transports and sessions here are in memory, no network starts.
test('object proxy writes reject missing or cross-site browser origins before remote access', async t => {
  const f = fixture(t, 'admin');
  for (const route of workbenchWriteRoutes.filter(route => route.path.startsWith('/api/groups/')).concat([
    {method:'PUT',path:'/api/instance/defaults',body:'{"kind":"effort","effort":"high"}'},
    {method:'POST',path:'/api/instance/actions/upgrade-runtime',body:'{"runtime":"codex"}'},
    {method:'POST',path:'/api/instance/actions/switch-runtime',body:'{"runtime":"codex"}'},
  ])) {
    for (const origin of [null,'https://another-site.invalid']) {
      const response = await f.request(route, 'admin', origin);
      assert.equal(response.status,403);
      assert.deepEqual(JSON.parse(response.body),{ ok: false, error: { code: 'same_origin_required', message: 'same_origin_required' } });
      assert.equal(f.forwarded.length,0);
      assert.equal(f.tokenReads(),0);
    }
  }
});

// Credential sign-ins show a link and device code: a local read key is refused before any remote request, while the
// same read through a local administrator reaches the remote machine.
test('credential sign-in reads through the fleet need a local administrator', { timeout: 5000 }, async t => {
  for (const path of ['/api/instance/credential-logins/login-fixture', '/api/instance/credential-logins']) {
    const f = fixture(t, 'admin');
    let response = await f.request({ method: 'GET', path, body: null }, 'read');
    assert.equal(response.status, 403, path);
    assert.equal(f.forwarded.length, 0, path);
    assert.equal(f.tokenReads(), 0, path);
    response = await f.request({ method: 'GET', path, body: null });
    assert.equal(response.status, 200, path);
    assert.equal(f.forwarded.length, 1, path);
    assert.equal(f.forwarded[0].url, `https://remote.invalid/dashboard${path}?exact=1`);
  }
  // The credential list stays readable to a read key, as other instance reads are.
  const f = fixture(t, 'admin');
  const response = await f.request({ method: 'GET', path: '/api/instance/credentials', body: null }, 'read');
  assert.equal(response.status, 200);
  assert.equal(f.forwarded.length, 1);
});

test('credential writes outside the allowed method and path pairs are not forwarded', { timeout: 5000 }, async t => {
  const f = fixture(t, 'admin');
  for (const route of [
    { method: 'PATCH', path: '/api/instance/credentials/abcdefghijkl', body: '{}' },
    { method: 'POST', path: '/api/instance/credentials/abcdefghijkl', body: '{}' },
    { method: 'PUT', path: '/api/instance/credentials', body: '{}' },
    { method: 'DELETE', path: '/api/instance/credentials', body: null },
    { method: 'DELETE', path: '/api/instance/credentials/default', body: null },
    { method: 'POST', path: '/api/instance/credentials/default', body: '{}' },
    { method: 'PUT', path: '/api/instance/credential-logins/login-fixture', body: '{}' },
    { method: 'POST', path: '/api/instance/credential-logins/login-fixture', body: '{}' },
    { method: 'PUT', path: '/api/instance/credential-logins/login-fixture/code', body: '{}' },
    { method: 'POST', path: '/api/instance/credentials/abcdefghijkl/extra', body: '{}' },
  ]) {
    const response = await f.request(route);
    assert.equal(response.status, 403, `${route.method} ${route.path}`);
    assert.equal(JSON.parse(response.body).error.code, 'not_allowed_via_fleet', `${route.method} ${route.path}`);
  }
  assert.equal(f.forwarded.length, 0);
});

// Piper review 1, item 3: the fleet matches credential writes on the path the local handler matches (repeated slashes
// merged), so the edge cases the local handler test sends are forwarded, or refused, alike.
test('credential writes at path edges are forwarded exactly when the local handler accepts them', { timeout: 5000 }, async t => {
  for (const route of CREDENTIAL_PATH_CASES) {
    const f = fixture(t, 'admin');
    const label = `${route.method} ${route.path}`;
    const response = await f.request({ ...route, body: route.body === undefined ? null : JSON.stringify(route.body) });
    if (route.op) {
      assert.equal(response.status, 200, label);
      assert.equal(f.forwarded.length, 1, label);
      assert.equal(f.forwarded[0].method, route.method, label);
      assert.equal(f.forwarded[0].url, `https://remote.invalid/dashboard${route.path}?exact=1`, label);
    } else {
      assert.equal(response.status, 403, label);
      assert.equal(f.forwarded.length, 0, label);
    }
  }
});
