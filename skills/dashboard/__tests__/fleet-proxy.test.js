import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { publicDir } from '../src/lib/config.js';
import { FleetProxy } from '../src/lib/fleet-proxy.js';

import { acceptObserverWebSocket, connectObserverWebSocket } from '../src/lib/observer-websocket.js';

const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) return next(sourceDescriptors, context);
    return next(specifier, context);
  },
});

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    server,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

test('fleet proxy injects session token for API and keeps token out of client response', async () => {
  let seenAuth = null;
  const remote = await listen((req, res) => {
    seenAuth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'bad=secret' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin, read_api_key: 'zylos_ak_secret' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'zylos_st_secret' }
  });
  const hub = await listen((req, res) => {
    const url = new URL(req.url, 'http://hub.test');
    proxy.handle(req, res, url);
  });
  try {
    const resp = await fetch(`${hub.origin}/fleet/Remote/api/instance?x=1`);
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('set-cookie'), null);
    assert.equal(seenAuth, 'Bearer zylos_st_secret');
    const body = await resp.text();
    assert.match(body, /"ok":true/);
    assert.equal(body.includes('zylos_st_secret'), false);
    assert.equal(body.includes('zylos_ak_secret'), false);
  } finally {
    await hub.close();
    await remote.close();
  }
});

// Real Fleet proxy with an injected upstream response. Run for Fleet read
// permissions or relay projection changes. Uses no sockets, services or database.
test('fleet proxy omits upstream chat summaries for a read-scope caller', async () => {
  const agent = { name: 'Remote', base_url: 'https://producer.invalid' };
  const chat = {
    latest: { at: '2026-11-28T02:03:04.000Z', title: 'Private chat', preview: 'Private preview' },
    unread_conversations: 1,
  };
  const proxy = new FleetProxy({
    config: { fleet: { agents: [agent] } },
    poller: { getSessionToken: async () => 'remote-admin-token' },
    authGate: { resolveAuthContext: req => req._authContext },
    fetch: async (url, options) => {
      assert.equal(String(url), 'https://producer.invalid/api/fleet');
      assert.equal(options.headers.authorization, 'Bearer remote-admin-token');
      return Response.json({ items: [{ name: 'Remote', chat }], nextCursor: null });
    }
  });
  const req = { method: 'GET', headers: {}, _authContext: { kind: 'api', scope: 'read' } };
  const res = {
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); },
  };
  assert.equal(await proxy.handle(req, res, new URL('https://hub.invalid/fleet/Remote/api/fleet')), true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { items: [{ name: 'Remote' }], nextCursor: null });
});

test('fleet Observer cookie writes require the exact consumer Origin before any upstream write', async () => {
  let forwarded = 0;
  let tokenFetches = 0;
  const proxy = new FleetProxy({
    config: {},
    poller: { getSessionToken: async () => { tokenFetches += 1; return 'remote-admin-token'; } },
    fetch: async () => {
      forwarded += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const principal = { kind: 'cookie', principalId: 'local-admin', scope: 'admin' };
  const agent = { name: 'Remote', base_url: 'https://producer.invalid' };
  const request = (origin) => {
    const req = Readable.from([]);
    req.method = 'POST';
    req.headers = { host: 'hub.example.com', ...(origin === undefined ? {} : { origin }) };
    req._authContext = principal;
    return req;
  };
  const response = () => ({
    status: null,
    writeHead(status) { this.status = status; },
    setHeader() {},
    end() {}
  });

  for (const origin of [undefined, 'https://evil.example.com', 'http://hub.example.com/']) {
    const res = response();
    await proxy.proxyApi(request(origin), res, agent, '/api/observer/disable', '');
    assert.equal(res.status, 403);
    assert.equal(forwarded, 0);
    assert.equal(tokenFetches, 0);
  }

  const res = response();
  await proxy.proxyApi(request('http://hub.example.com'), res, agent, '/api/observer/disable', '');
  assert.equal(res.status, 200);
  assert.equal(forwarded, 1);
  assert.equal(tokenFetches, 1);
});

test('fleet Observer WebSocket relays display only and closes on browser input', async () => {
  const leaseId = 'w'.repeat(32);
  let upstreamAuth = null;
  let upstreamSocket = null;
  const remote = await listen((req, res) => {
    if (req.method === 'POST' && req.url === '/api/observer/leases') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: leaseId, expiresAt: new Date(Date.now() + 30_000).toISOString(), preset: 'standard' }));
      return;
    }
    res.writeHead(404).end();
  });
  remote.server.on('upgrade', (req, socket, head) => {
    upstreamAuth = req.headers.authorization;
    upstreamSocket = acceptObserverWebSocket(req, socket, head, 'zylos-observer-v1');
    upstreamSocket.activate();
    upstreamSocket.sendBinary(Buffer.from('REMOTE DISPLAY'));
  });
  const principal = { kind: 'cookie', principalId: 'local-admin', scope: 'admin' };
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'remote-admin-token' },
    authGate: { revalidateAuthContext: (value) => value }
  });
  const hub = await listen((req, res) => {
    req._authContext = principal;
    proxy.handle(req, res, new URL(req.url, 'http://hub.test'));
  });
  hub.server.on('upgrade', (req, socket, head) => {
    req._authContext = principal;
    proxy.handleUpgrade(req, socket, head);
  });
  let browser;
  try {
    const lease = await fetch(`${hub.origin}/fleet/Remote/api/observer/leases`, { method: 'POST', headers: { Origin: hub.origin } });
    assert.equal(lease.status, 201);
    browser = await connectObserverWebSocket({
      port: hub.server.address().port,
      path: '/fleet/Remote/observer/stream',
      headers: {
        Origin: hub.origin,
        Cookie: 'session=test',
        'Sec-WebSocket-Protocol': `zylos-observer-v1, lease.${leaseId}`,
      },
    });
    const messages = [];
    browser.on('message', (payload) => messages.push(payload));
    browser.activate();
    const deadline = Date.now() + 2_000;
    while (!messages.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(Buffer.from(messages[0]).toString(), 'REMOTE DISPLAY');
    assert.equal(upstreamAuth, 'Bearer remote-admin-token');
    browser.sendText('forbidden input');
    await new Promise((resolve) => browser.once('close', resolve));
    assert.equal(proxy.observerStreams.size, 0);
  } finally {
    browser?.destroy();
    upstreamSocket?.destroy();
    await hub.close();
    await remote.close();
  }
});

test('fleet proxy blocks reflected session token in proxied response body', async () => {
  const remote = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ reflected: req.headers.authorization }));
  });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin, read_api_key: 'zylos_ak_secret' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'zylos_st_reflected_secret' }
  });
  const hub = await listen((req, res) => {
    const url = new URL(req.url, 'http://hub.test');
    proxy.handle(req, res, url);
  });
  try {
    const resp = await fetch(`${hub.origin}/fleet/Remote/api/debug-echo`);
    assert.equal(resp.status, 502);
    const body = await resp.text();
    assert.match(body, /secret_leak_blocked/);
    assert.equal(body.includes('Bearer'), false);
    assert.equal(body.includes('zylos_st_'), false);
    assert.equal(body.includes('zylos_ak_'), false);
  } finally {
    await hub.close();
    await remote.close();
  }
});

test('fleet proxy keeps non-whitelisted writes read-only', async () => {
  let remoteHit = false;
  const remote = await listen((_req, res) => {
    remoteHit = true;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin, read_api_key: 'zylos_ak_secret' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'zylos_st_secret' }
  });
  const hub = await listen((req, res) => {
    const url = new URL(req.url, 'http://hub.test');
    proxy.handle(req, res, url);
  });
  try {
    const token = await fetch(`${hub.origin}/fleet/Remote/api/auth/token`, { method: 'POST' });
    assert.equal(token.status, 403);
    const del = await fetch(`${hub.origin}/fleet/Remote/api/settings`, { method: 'DELETE' });
    assert.equal(del.status, 403);
    assert.equal(remoteHit, false);
  } finally {
    await hub.close();
    await remote.close();
  }
});

test('fleet proxy refuses local-only management routes before contacting upstream', async () => {
  let remoteHit = false;
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: 'https://producer.invalid' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'upstream-token' },
    fetch: async () => {
      remoteHit = true;
      return Response.json({});
    },
  });
  const cases = [
    ['GET', '/api/fleet/agents'],
    ['POST', '/api/fleet/agents'],
    ['POST', '/api/fleet/agents/test'],
    ['PUT', '/api/instance/name'],
    ['PUT', '/api/settings/chat'],
    ['GET', '/api/device-pairing/requests/BCDF-GHJK'],
    ['POST', '/api/device-pairing/requests/BCDF-GHJK/approve'],
    ['POST', '/api/device-pairing/requests/BCDF-GHJK/deny'],
    ['POST', '/api/fleet/agents%2Ftest'],
    ['GET', '/api/fleet%2Fagents'],
    ['PUT', '/api%2Fagent%2Fname'],
    ['DELETE', '/api/keys%2Fproducer-read'],
    ['GET', '/api%2Fkeys'],
  ];
  for (const [method, endpoint] of cases) {
    const req = Object.assign(Readable.from([]), {
      method, headers: {}, _authContext: { kind: 'api', scope: 'admin' },
    });
    const res = {
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    };
    const url = new URL(`/fleet/Remote${endpoint}`, 'https://hub.invalid');
    assert.equal(await proxy.handle(req, res, url), true);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'local_endpoint_not_proxyable');
    assert.equal(remoteHit, false);
  }
});

test('fleet proxies hosting, key settings and components only for local administrators', async () => {
  const remoteOrigin = 'https://producer.invalid';
  const forwarded = [];
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remoteOrigin }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'upstream-token' },
    fetch: async (url, init) => {
      forwarded.push([init.method, String(url), init.headers.authorization]);
      return Response.json({ upstream: true });
    },
  });
  const paths = [
    ['GET', '/api/session-hosts'],
    ['GET', '/api/session-hosts/channels'],
    ['POST', '/api/session-hosts'],
    ['GET', '/api/keys'],
    ['GET', '/api/keys/reader'],
    ['POST', '/api/keys'],
    ['PATCH', '/api/keys/reader'],
    ['DELETE', '/api/keys/reader?permanent=1'],
    ['POST', '/api/keys/reader/rotate'],
    ['POST', '/api/keys/purge-revoked'],
    ['GET', '/api/components'],
    ['GET', '/api/components/updates'],
    ['POST', '/api/components/updates/check'],
    ['GET', '/api/components/pages'],
    ['GET', '/api/components/pages/upgrade-preview'],
    ['GET', '/api/components/pages/uninstall-preview'],
    ['POST', '/api/components/pages/upgrade'],
    ['POST', '/api/components/pages/uninstall'],
    ['GET', '/api/skills'],
  ];
  for (const [method, endpoint] of paths) {
    const url = new URL(`/fleet/Remote${endpoint}`, 'https://hub.invalid');
    const request = scope => Object.assign(Readable.from([]), {
      method, headers: {}, _authContext: { kind: 'api', scope },
    });
    const response = () => ({
      status: null,
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    });
    const denied = response();
    assert.equal(await proxy.handle(request('read'), denied, url), true);
    assert.equal(denied.status, 403);
    assert.equal(forwarded.length, 0);
    const allowed = response();
    assert.equal(await proxy.handle(request('admin'), allowed, url), true);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.upstream, true);
    assert.deepEqual(forwarded.splice(0), [[method, remoteOrigin + endpoint, 'Bearer upstream-token']]);
  }
});

test('fleet proxies the sandbox control plane only for local administrators, writes by the write allowlist', async () => {
  const remoteOrigin = 'https://producer.invalid';
  const forwarded = [];
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remoteOrigin }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'upstream-token' },
    fetch: async (url, init) => {
      forwarded.push([init.method, String(url), init.headers.authorization]);
      return Response.json({ upstream: true });
    },
  });
  const send = async (method, endpoint, context, headers = {}) => {
    const req = Object.assign(Readable.from([]), { method, headers, _authContext: context });
    const res = { status: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    assert.equal(await proxy.handle(req, res, new URL(`/fleet/Remote${endpoint}`, 'https://hub.invalid')), true);
    return res;
  };
  const routes = [
    ['GET', '/api/sandbox/support'],
    ['GET', '/api/sandbox/components'],
    ['GET', '/api/sandbox/components/pages'],
    ['GET', '/api/sandbox/denied'],
    ['GET', '/api/sandbox/network-errors'],
    ['PUT', '/api/sandbox/components/pages'],
    ['POST', '/api/sandbox/components/pages/restart'],
    ['POST', '/api/sandbox/components/pages/switch'],
    ['POST', '/api/sandbox/reload'],
    ['POST', '/api/sandbox/gateway/restart'],
    ['POST', '/api/sandbox/denied/d1/grant'],
  ];
  const custom = 'instance.read,instance.settings,groups.read';
  for (const [method, endpoint] of routes) {
    const read = await send(method, endpoint, { kind: 'api', scope: 'read' });
    assert.equal(read.status, 403, `read ${method} ${endpoint}`);
    assert.equal(read.body.error.code, 'admin_required');
    const customKey = await send(method, endpoint, { kind: 'api', scope: custom });
    assert.equal(customKey.status, 403, `custom ${method} ${endpoint}`);
    assert.equal(customKey.body.error.code, 'insufficient_scope');
    assert.equal(forwarded.length, 0);

    // An admin key writes with no browser Origin; a browser session writes only from this Dashboard's own page.
    const admin = await send(method, endpoint, { kind: 'api', scope: 'admin' });
    assert.equal(admin.status, 200, `admin ${method} ${endpoint}`);
    assert.equal(admin.body.upstream, true);
    assert.deepEqual(forwarded.splice(0), [[method, remoteOrigin + endpoint, 'Bearer upstream-token']]);
    if (method === 'GET') continue;
    const crossSite = await send(method, endpoint, { kind: 'cookie', scope: 'admin' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403, `cross-site ${method} ${endpoint}`);
    assert.equal(crossSite.body.error.code, 'same_origin_required');
    assert.equal(forwarded.length, 0);
    const sameSite = await send(method, endpoint, { kind: 'cookie', scope: 'admin' }, { 'sec-fetch-site': 'same-origin' });
    assert.equal(sameSite.status, 200, `same-origin ${method} ${endpoint}`);
    assert.deepEqual(forwarded.splice(0), [[method, remoteOrigin + endpoint, 'Bearer upstream-token']]);
  }
  // A sandbox write outside the allowlist stays closed through the Fleet, even for an admin.
  for (const [method, endpoint] of [['DELETE', '/api/sandbox/components/pages'], ['PUT', '/api/sandbox/denied'],
    ['POST', '/api/sandbox/components/pages/stop']]) {
    const res = await send(method, endpoint, { kind: 'api', scope: 'admin' });
    assert.equal(res.status, 403, `${method} ${endpoint}`);
    assert.equal(res.body.error.code, 'not_allowed_via_fleet');
  }
  assert.equal(forwarded.length, 0);
});

test('fleet relays only a one-time API key in successful create and rotation responses', async () => {
  const upstreamToken = 'private-upstream-token';
  const plaintextKey = 'zylos_ak_newly_generated';
  const body = { ok: true, key: { name: 'reader', scope: 'read' }, plaintext_key: plaintextKey };
  const send = async (method, endpoint, upstream) => {
    const proxy = new FleetProxy({
      config: { fleet: { agents: [{ name: 'Remote', base_url: 'https://producer.invalid' }] } },
      rootDir: publicDir(),
      poller: { getSessionToken: async () => upstreamToken },
      fetch: async () => upstream,
    });
    const req = Object.assign(Readable.from([]), {
      method, headers: {}, _authContext: { kind: 'api', scope: 'admin' },
    });
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(data) { this.text = String(data); this.body = JSON.parse(data); },
    };
    const url = new URL(`/fleet/Remote${endpoint}`, 'https://hub.invalid');
    assert.equal(await proxy.handle(req, res, url), true);
    return res;
  };
  const blocked = async (method, endpoint, upstream) => {
    const res = await send(method, endpoint, upstream);
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'secret_leak_blocked');
  };

  for (const endpoint of ['/api/keys', '/api/keys/reader/rotate']) {
    const relayed = await send('POST', endpoint, Response.json(body));
    assert.equal(relayed.status, 200);
    assert.equal(relayed.headers['cache-control'], 'no-store');
    assert.deepEqual(relayed.body, body);
    await blocked('POST', endpoint, Response.json({ ...body, other: plaintextKey }));
  }
  await blocked('GET', '/api/keys', Response.json(body));
  await blocked('POST', '/api/keys/purge-revoked', Response.json(body));
  await blocked('POST', '/api/keys', Response.json({ ...body, plaintext_key: `zylos_ak_${upstreamToken}` }));
  await blocked('POST', '/api/keys', Response.json(body, { status: 400 }));
  await blocked('POST', '/api/keys', new Response(JSON.stringify(body)));
  await blocked('POST', '/api/keys', Response.json(body, { headers: { 'x-upstream-secret': plaintextKey } }));
  const json = { headers: { 'content-type': 'application/json' } };
  await blocked('POST', '/api/keys', new Response(`{"plaintext_key":"${plaintextKey}"`, json));
  const repeated = await send('POST', '/api/keys', new Response(
    `{"plaintext_key":"zylos_ak_previous","plaintext_key":"${plaintextKey}"}`, json,
  ));
  assert.equal(repeated.status, 200);
  assert.equal(repeated.text, JSON.stringify({ plaintext_key: plaintextKey }));

  const overwritten = await send('POST', '/api/keys', new Response(
    `{"overwritten":"zylos_\\u0061k_hidden","overwritten":"safe","plaintext_key":"${plaintextKey}"}`, json,
  ));
  assert.equal(overwritten.status, 200);
  assert.equal(overwritten.text, JSON.stringify({ overwritten: 'safe', plaintext_key: plaintextKey }));
});

test('fleet proxy allows admin memory GETs and validates memory query paths consumer-side', async () => {
  const seen = [];
  const remote = await listen((req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin, read_api_key: 'zylos_ak_secret' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'zylos_st_secret' }
  });
  const hub = await listen((req, res) => {
    req._authContext = { kind: 'api', scope: 'admin', principalId: 'fixture' };
    const url = new URL(req.url, 'http://hub.test');
    proxy.handle(req, res, url);
  });
  try {
    const entries = await fetch(`${hub.origin}/fleet/Remote/api/memory/entries?dir=reference&limit=50`);
    assert.equal(entries.status, 200);
    assert.deepEqual(await entries.json(), { ok: true, method: 'GET', url: '/api/memory/entries?dir=reference&limit=50' });

    const nested = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=reference%2Fprojects.md`);
    assert.equal(nested.status, 200);
    assert.deepEqual(await nested.json(), { ok: true, method: 'GET', url: '/api/memory/file?path=reference%2Fprojects.md' });

    const put = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=identity.md`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '# Identity\n', sha256: 'a'.repeat(64) })
    });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { ok: true, method: 'PUT', url: '/api/memory/file?path=identity.md' });

    const expandedPut = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=identity.md`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '\n'.repeat(1024 * 1024), sha256: 'a'.repeat(64) })
    });
    assert.equal(expandedPut.status, 200);
    assert.deepEqual(await expandedPut.json(), { ok: true, method: 'PUT', url: '/api/memory/file?path=identity.md' });

    const unsafe = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=..%2Fstate.md`);
    assert.equal(unsafe.status, 400);
    assert.deepEqual(await unsafe.json(), { ok: false, error: { code: 'invalid_memory_path', message: 'invalid_memory_path' } });

    const unsafePut = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=..%2Fstate.md`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(unsafePut.status, 400);
    assert.deepEqual(await unsafePut.json(), { ok: false, error: { code: 'invalid_memory_path', message: 'invalid_memory_path' } });

    const write = await fetch(`${hub.origin}/fleet/Remote/api/memory/file?path=identity.md`, {
      method: 'POST',
      body: '{}'
    });
    assert.equal(write.status, 403);
    assert.deepEqual(await write.json(), { ok: false, error: { code: 'not_allowed_via_fleet', message: "This change can't be made when opening another agent from the fleet" } });

    assert.deepEqual(seen, [
      { method: 'GET', url: '/api/memory/entries?dir=reference&limit=50' },
      { method: 'GET', url: '/api/memory/file?path=reference%2Fprojects.md' },
      { method: 'PUT', url: '/api/memory/file?path=identity.md' },
      { method: 'PUT', url: '/api/memory/file?path=identity.md' }
    ]);
  } finally {
    await hub.close();
    await remote.close();
  }
});

test('fleet proxy blocks split session token in SSE chunks', async () => {
  const remote = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: debug\ndata: {"token":"zylos_');
    setTimeout(() => {
      res.end('st_split_secret"}\n\n');
    }, 5);
  });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'Remote', base_url: remote.origin, read_api_key: 'zylos_ak_secret' }] } },
    rootDir: publicDir(),
    poller: { getSessionToken: async () => 'zylos_st_secret' }
  });
  const hub = await listen((req, res) => {
    const url = new URL(req.url, 'http://hub.test');
    proxy.handle(req, res, url);
  });
  try {
    const resp = await fetch(`${hub.origin}/fleet/Remote/api/stream`);
    assert.equal(resp.status, 200);
    const body = await resp.text();
    assert.match(body, /secret_leak_blocked/);
    assert.equal(body.includes('zylos_st_'), false);
    assert.equal(body.includes('Bearer'), false);
  } finally {
    await hub.close();
    await remote.close();
  }
});

test('history GET routes require admin and retain secret response guard', async () => {
  let responseBody = { entries: [{ fields: { body: { preview: '[redacted]' } } }] };
  const remote = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(responseBody)); });
  const proxy = new FleetProxy({
    config: { fleet: { agents: [{ name: 'History', base_url: remote.origin, read_api_key: 'zylos_ak_fixture' }] } },
    rootDir: publicDir(), poller: { getSessionToken: async () => 'zylos_st_fixture' },
  });
  const hub = await listen((req, res) => {
    req._authContext = { kind: 'cookie', principalId: 'owner', scope: req.headers['x-test-scope'] || 'admin' };
    proxy.handle(req, res, new URL(req.url, 'http://hub.test'));
  });
  try {
    for (const route of ['sessions', 'entries', 'content', 'search']) {
      const response = await fetch(`${hub.origin}/fleet/History/api/observer/history/${route}?session=fixture`);
      assert.equal(response.status, 200, route); assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const denied = await fetch(`${hub.origin}/fleet/History/api/observer/history/sessions`, { headers: { 'x-test-scope': 'read' } });
    assert.equal(denied.status, 403);
    const unknown = await fetch(`${hub.origin}/fleet/History/api/observer/history/write`);
    assert.equal(unknown.status, 403);
    responseBody = { text: 'zylos_st_must_be_blocked' };
    const leaked = await fetch(`${hub.origin}/fleet/History/api/observer/history/content`);
    assert.equal(leaked.status, 502); assert.equal((await leaked.json()).error.code, 'secret_leak_blocked');
  } finally { await hub.close(); await remote.close(); }
});

// Integration: actual Fleet HTTP forwarding to a strict legacy-query producer fixture.
// Run for chat locale transport or proxy header/query changes; skip for body styling.
// Use isolated HOME/ZYLOS_DIR/PM2_HOME, short TMPDIR, private socket/DB paths;
// only loopback servers are opened, and both are closed even on failure/timeout.

// Workbench proxy integration: injected transport or private loopback only, no
// child processes, filesystem mutations, PM2 or tmux. Run for proxy page/write
// routing; skip rendering-only changes. Each owned server is closed in finally.

// Permission integration: only the real proxy and injected fetch are used. Run
// when timezone routes or proxy write authorization change; skip display-only
// changes. No DB or child process; every relay is awaited before returning.

// Every hub signs in, so a write without a local principal is refused. Admin principals
// keep the explicit write allowlist and the cookie same-origin boundary.
test('fleet object writes need a local admin principal and keep the write allowlist', async () => {
  const agent = { name: 'Remote', base_url: 'https://remote.invalid' };
  let calls = 0;
  const proxy = new FleetProxy({ config: { fleet: { agents: [agent] } },
    poller: { getSessionToken: async () => 'remote-fixture' },
    fetch: async () => { calls++; return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); },
  });
  const admin = { scope: 'admin', kind: 'api', principalId: 'local-fixture' };
  for (const [method, suffix, context, status] of [
    ['PUT', '/api/instance/defaults', undefined, 403],
    ['POST', '/api/groups/dashboard%3Aa/actions/interrupt', undefined, 403],
    ['PUT', '/api/instance/defaults', admin, 200],
    ['POST', '/api/instance/actions/switch-mode', admin, 200],
    ['PUT', '/api/groups/dashboard%3Aa/config', admin, 200],
    ['POST', '/api/groups/dashboard%3Aa/actions/interrupt', admin, 200],
    ['POST', '/api/groups/dashboard%3Aa/actions/unregistered', admin, 403],
    ['DELETE', '/api/groups/dashboard%3Aa', admin, 200],
    ['POST', '/api/groups/dashboard%3Aa/actions/interrupt', { scope: 'admin', kind: 'cookie' }, 403],
  ]) {
    const req = Readable.from([Buffer.from('{"confirmed":true}')]);
    req.method = method; req.headers = { 'content-type': 'application/json' }; req._authContext = context;
    const res = Object.assign(new EventEmitter(), { status: null,
      writeHead(code) { this.status = code; }, end() { this.writableFinished = true; } });
    const before = calls;
    await proxy.proxyApi(req, res, agent, suffix, '');
    assert.equal(res.status, status, `${method} ${suffix}`);
    assert.equal(calls - before, status === 200 ? 1 : 0, 'rejected requests do not reach the producer');
  }
});

// Real proxy handlers with isolated loopback servers. Run for route migrations,
// local-only paths or write authorization; no child process or live resource.

// Loopback HTTP proxy boundary; no real destination, credential or process is used.
// Run when the Fleet schedule allowlist changes; unrelated UI work can skip.
