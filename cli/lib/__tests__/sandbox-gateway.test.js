import { c4HostRoutes } from '../sandbox/c4-host-routes.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { PassThrough, Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { dialPinnedAddress, isPublicAddress, parseUpstreamProxy, resolvePublicAddresses } from '../sandbox/egress.js';
import { atomicJson, openDeniedStore } from '../sandbox/denied-store.js';
import { sandboxCommand } from '../../commands/sandbox.js';
import { gatewayExited, gatewayRequest, reloadSandboxGateway, restartSandboxGateway } from '../sandbox/gateway-client.js';
import { dashboardRequestDecision, explicitSingleSession } from '../sandbox/dashboard-policy.js';
import { dashboardBackend } from '../sandbox/gateway-backends.js';
import { recoverSandboxRuns } from '../sandbox/gateway-recovery.js';
import { guardHostRpc } from '../sandbox/host-rpc.js';
import { makeServer, listen, requestTimeout } from '../sandbox/gateway-http.js';
import { updateSandboxProfile } from '../sandbox/profile-control.js';
import { deniedGrant } from '../sandbox/policy.js';
import { createPm2Helpers } from '../pm2.js';
import { startSandboxGateway } from '../sandbox/host-gateway.js';
import { configureUpstreamProxies } from '../sandbox/upstream-proxy.js';
import { hashComponentProfile } from '../sandbox/profile.js';
import { prepareSandboxSocketDir, readBootId, writeSandboxRun } from '../sandbox/run-record.js';
import { notifyOwner } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { bindIngressSocket } from '../sandbox/runner.js';
import { stagingProfileHash } from '../sandbox/staging.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t) {
  const root = await mkdtemp('/tmp/zg-');
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('mixed DNS answers and non-public address classes fail closed', async () => {
  assert.equal(isPublicAddress('9.9.9.9'), true);
  assert.equal(isPublicAddress('2606:4700::1111'), true);
  for (const address of ['10.0.0.1', '100.64.0.1', '169.254.169.254', '224.0.0.1',
    '::ffff:9.9.9.9', '64:ff9b::a00:1', '2002:a00:1::', 'fe80::1%eth0']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  const v4 = async name => {
    assert.equal(name, 'example.org.');
    return ['9.9.9.9'];
  };
  await assert.rejects(resolvePublicAddresses('example.org', { v4, v6: async () => ['fc00::1'] }), /exclusively/);
  const v6 = async () => { throw Object.assign(new Error('No IPv6'), { code: 'ENODATA' }); };
  assert.deepEqual(await resolvePublicAddresses('example.org', { v4, v6 }), ['9.9.9.9']);
});

test('upstream sees an IP CONNECT and rejection never falls back to a hostname', async t => {
  const seen = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    seen.push([request.url, request.headers.host]);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  await assert.rejects(dialPinnedAddress('2606:4700::1111', 443, {
    proxy: parseUpstreamProxy('http://127.0.0.1:' + proxy.address().port),
  }), /rejected CONNECT/);
  assert.deepEqual(seen, [['[2606:4700::1111]:443', '[2606:4700::1111]:443']]);
});

test('deny store evicts within each source, deduplicates and awaits persisted pruning', async t => {
  const root = await fixture(t);
  const file = path.join(root, 'denied.json');
  let clock = 0;
  const store = await openDeniedStore(file, { now: () => clock });
  const detail = target => ({ action: 'network.connect', target });
  for (let n = 0; n <= 100; n += 1) {
    clock += 1;
    store.record('foo', detail('host-' + n));
  }
  store.record('bar', detail('host-0'));
  for (let n = 0; n < 1000; n += 1) store.record('foo', detail('host-1'));
  await store.prune(() => false);
  const read = async () => JSON.parse(await readFile(file, 'utf8')).entries;
  const rows = await read();
  assert.equal(rows.length, 101);
  assert.equal(rows.find(row => row.source === 'component:foo' && row.target === 'host-0'), undefined);
  const kept = rows.find(row => row.source === 'component:foo' && row.target === 'host-1');
  assert.match(kept.id, /^[a-f0-9]{16}$/);
  assert.equal(kept.count, 1001);
  store.record('foo', detail('host-1'));
  await store.prune(row => row.source === 'component:bar');
  assert.equal((await read()).find(row => row.id === kept.id).count, 1001);
  assert.equal((await read()).some(row => row.source === 'component:bar'), false);
  await store.close();
});

test('direct dialing receives the already verified address and its family', async () => {
  const connected = new EventEmitter();
  const socket = await dialPinnedAddress('9.9.9.9', 443, {
    connect(options) {
      assert.equal(options.host, '9.9.9.9');
      assert.equal(options.family, 4);
      assert.equal(options.port, 443);
      queueMicrotask(() => connected.emit('connect'));
      return connected;
    },
  });
  assert.equal(socket, connected);
});

test('reload distinguishes confirmed process exit from an unconfirmed transport failure', async t => {
  const root = await fixture(t);
  assert.equal((await reloadSandboxGateway(root, undefined, { exited: async () => true })).reason, 'GATEWAY_UNREACHABLE');
  assert.equal((await reloadSandboxGateway(root, undefined, { exited: async () => false })).reason, 'GATEWAY_RELOAD_TIMEOUT');
});

test('reload reads the PM2 list to tell an absent gateway from an unconfirmed one', async t => {
  const root = await fixture(t);
  const row = (name, status, pid = 0) => ({ name, pid, pm2_env: { status } });
  const notice = '[PM2] Spawning PM2 daemon with pm2_home=/tmp/pm2\n[PM2] PM2 Successfully daemonized\n';
  const cases = [
    ['an empty list', '[]', 'GATEWAY_UNREACHABLE'],
    ['only unrelated processes', JSON.stringify([row('c4-dispatcher', 'online', 42)]), 'GATEWAY_UNREACHABLE'],
    ['a stopped gateway', JSON.stringify([row('sandbox-gateway', 'stopped')]), 'GATEWAY_UNREACHABLE'],
    ['an errored gateway', JSON.stringify([row('sandbox-gateway', 'errored')]), 'GATEWAY_UNREACHABLE'],
    ['an online gateway', JSON.stringify([row('sandbox-gateway', 'online', 42)]), 'GATEWAY_RELOAD_TIMEOUT'],
    ['two gateway entries', JSON.stringify([row('sandbox-gateway', 'stopped'), row('sandbox-gateway', 'stopped')]), 'GATEWAY_RELOAD_TIMEOUT'],
    ['a daemon notice before an empty list', notice + '[]', 'GATEWAY_UNREACHABLE'],
    ['only a daemon notice', notice, 'GATEWAY_RELOAD_TIMEOUT'],
    ['malformed JSON', '[{"name":', 'GATEWAY_RELOAD_TIMEOUT'],
    ['an unnamed row', '[{}]', 'GATEWAY_RELOAD_TIMEOUT'],
    ['a failed PM2 command', new Error('pm2 failed'), 'GATEWAY_RELOAD_TIMEOUT'],
  ];
  for (const [label, output, reason] of cases) {
    const runPm2 = async () => { if (output instanceof Error) throw output; return { stdout: output }; };
    const result = await reloadSandboxGateway(root, undefined, { exited: () => gatewayExited({ runPm2 }) });
    assert.deepEqual(result, { status: 503, error: 'GATEWAY_RELOAD_FAILED', reason }, label);
  }
});

async function runFixture(t, root) {
  root ??= await fixture(t);
  const sockets = prepareSandboxSocketDir(root, 'run-1');
  const profileDir = path.join(root, 'sandbox/profiles/components');
  await mkdir(profileDir, { mode: 0o700, recursive: true });
  const save = async profile => writeFile(path.join(profileDir, 'test.json'), JSON.stringify(profile), { mode: 0o600 });
  const profile = {
    schemaVersion: 1, kind: 'component', name: 'test', enabled: true, autoUpgrade: false,
    mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false },
    env: { allowNames: [] }, network: { allowDomains: ['example.org'] },
    dashboardApi: [], messaging: { outboundChannels: [] }, control: { allowActions: [] },
    publicWeb: { enabled: false, routes: [] }, hooks: { approved: [] },
  };
  await save(profile);
  const record = {
    id: 'run-1', kind: 'component', target: 'component:test', state: 'admitted',
    runnerPid: 1, runnerPidStartTime: '1', pgid: 1, bootId: 'test',
    childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
    socketDir: sockets, profileHash: hashComponentProfile(profile), startedAt: new Date().toISOString(), lastError: null,
  };
  writeSandboxRun(root, record, { create: true });
  const running = () => writeSandboxRun(root, {
    ...record, state: 'running', childPid: 2, childPidStartTime: '1', innerPid: 3, innerPidStartTime: '1',
  });
  const admin = (action, data) => gatewayRequest(root, 'POST', '/admin/' + action, data);
  return { root, sockets, save, profile, record, running, admin };
}

test('ordinary registration checks the profile of a recovered run', async t => {
  async function recoveredRun(t, { staging } = {}) {
    const fixture = await runFixture(t);
    const { root, sockets, record } = fixture;
    if (staging) {
      writeSandboxRun(root, {
        ...record, staging, profileHash: stagingProfileHash(root, staging),
      });
    }
    const gateway = await startSandboxGateway({
      root,
      verify: async () => ({ status: 'live', runner: 'verified' }),
      limits: { runs: 1, sockets: 16, perComponent: 8, rpc: 1 },
    });
    t.after(gateway.close);
    // Recovery has opened the listener and filled the run limit before the request.
    assert.ok((await lstat(path.join(sockets, 'egress.sock'))).isSocket());
    return {
      ...fixture,
      async register() {
        const { status, body } = await unixHttp(path.join(root, 'sandbox/admin.sock'), '/admin/register', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, chunks: [JSON.stringify({ id: record.id })],
        });
        return { status, body: JSON.parse(body) };
      },
    };
  }

  await t.test('accepts an unchanged profile at the run limit', async t => {
    const { register } = await recoveredRun(t);
    assert.deepEqual(await register(), { status: 200, body: { ok: true } });
  });

  await t.test('rejects a profile disabled after recovery', async t => {
    const { profile, save, register } = await recoveredRun(t);
    await save({ ...profile, enabled: false });
    assert.deepEqual(await register(), { status: 403, body: { code: 'SANDBOX_PROFILE_CHANGED' } });
  });

  await t.test('rejects a staging profile whose registry changed after recovery', async t => {
    const { root, register } = await recoveredRun(t, { staging: 'test-install' });
    await mkdir(path.join(root, '.zylos'), { recursive: true });
    await writeFile(path.join(root, '.zylos/config.json'), '{"npm_registry":"https://registry.example.org/"}');
    assert.deepEqual(await register(), { status: 403, body: { code: 'SANDBOX_PROFILE_CHANGED' } });
  });
});

test('a child can accept the published ingress socket after the host releases its listener', { timeout: 6000 }, async t => {
  const dir = await fixture(t);
  const listener = await bindIngressSocket(dir);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:net';
    const server = createServer(socket => { socket.end('fd-ok'); server.close(); });
    server.listen({ fd: 3 }, () => console.log('ready'));
  `], { stdio: ['ignore', 'pipe', 'inherit', listener.fd] });
  const exited = once(child, 'exit');
  t.after(() => child.kill());
  listener.close();
  await once(child.stdout, 'data');
  const address = path.join(dir, 'ingress.sock');
  assert.equal((await lstat(address)).mode & 0o777, 0o600);
  const client = createConnection(address);
  const [message] = await once(client, 'data');
  assert.equal(message.toString(), 'fd-ok');
  assert.deepEqual(await exited, [0, null]);
});

test('public web checks keep-alive requests, disconnects WebSockets on revoke and closes on failed reload', { timeout: 8000 }, async t => {
  const root = await mkdtemp('/tmp/zg-');
  let gateway;
  t.after(async () => {
    await gateway?.close();
    await rm(root, { recursive: true, force: true });
  });
  const { sockets, save, profile, record, running, admin } = await runFixture(t, root);
  const publicWeb = { enabled: true, routes: ['/test/web'] };
  await save({ ...profile, publicWeb });
  record.publicWebRoutes = [...publicWeb.routes];
  record.profileHash = hashComponentProfile({ ...profile, publicWeb });
  writeSandboxRun(root, record);
  const upstream = http.createServer((req, res) => {
    res.end(JSON.stringify({ url: req.url, grant: req.headers['x-zylos-public-route'] ?? null }));
  });
  const ingressPath = path.join(sockets, 'ingress.sock');
  const upgraded = new Set();
  upstream.on('upgrade', (req, socket) => {
    if (req.url === '/rejected-upgrade') {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  await listen(upstream, ingressPath);
  t.after(() => {
    for (const socket of upgraded) socket.destroy();
    upstream.close();
  });
  const socketPath = path.join(root, 'sandbox/web/test.sock');
  const nativeListen = http.Server.prototype.listen;
  let publicTimeouts;
  t.mock.method(http.Server.prototype, 'listen', function (address, ...args) {
    if (address === socketPath) publicTimeouts = [this.headersTimeout, this.requestTimeout];
    return nativeListen.call(this, address, ...args);
  });
  const nativeRequest = http.request;
  const upstreamTimeouts = [];
  t.mock.method(http, 'request', (options, ...args) => {
    const req = nativeRequest(options, ...args);
    if (options.socketPath === ingressPath) {
      const setTimeout = req.setTimeout;
      t.mock.method(req, 'setTimeout', function (timeout, ...args) {
        upstreamTimeouts.push(timeout);
        return setTimeout.call(this, timeout, ...args);
      });
    }
    return req;
  });
  gateway = await startSandboxGateway({ root, verify: async () => ({ status: 'live', runner: 'verified' }) });
  assert.deepEqual(publicTimeouts, [requestTimeout, 0]);
  const publicDirectory = await lstat(path.dirname(socketPath));
  const publicSocket = await lstat(socketPath);
  assert.equal(publicDirectory.uid, process.getuid());
  assert.equal(publicDirectory.mode & 0o777, 0o700);
  assert.equal(publicSocket.uid, process.getuid());
  assert.equal(publicSocket.mode & 0o777, 0o600);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const request = (key, requestPath = '/item?q=1') => new Promise((resolve, reject) => {
    const headers = { 'x-zylos-public-route': key };
    const req = http.get({ path: requestPath, socketPath, headers, agent }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body), reused: req.reusedSocket }));
    });
    req.once('error', reject);
  });
  assert.equal((await request('/test/web')).status, 503);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const absolute = await request('/test/web', 'http://example.invalid/item?q=%2F');
  assert.equal(absolute.status, 200);
  assert.deepEqual(absolute.body, { url: '/item?q=%2F', grant: null });
  for (const target of ['*', '//example.invalid/item', 'http://example.invalid//item']) {
    assert.equal((await request('/test/web', target)).status, 400, target);
  }
  assert.deepEqual(upstreamTimeouts, []);
  assert.deepEqual((await request('/test/web')).body, { url: '/item?q=1', grant: null });
  await new Promise(resolve => setImmediate(resolve));
  const rejected = await request('/test/ungranted');
  assert.equal(rejected.reused, true);
  assert.equal(rejected.status, 404);

  const rejectedUpgrade = createConnection(socketPath);
  const rejectedResponse = once(rejectedUpgrade, 'data');
  rejectedUpgrade.write('GET /rejected-upgrade HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Zylos-Public-Route: /test/web\r\n\r\n');
  assert.match((await rejectedResponse)[0].toString(), /^HTTP\/1\.1 503/);

  const client = createConnection(socketPath);
  const closed = once(client, 'close');
  client.write('GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Zylos-Public-Route: /test/web\r\n\r\n');
  assert.match((await once(client, 'data'))[0].toString(), /^HTTP\/1\.1 101/);
  await save({ ...profile, publicWeb: { ...publicWeb, routes: [] } });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  await closed;
  assert.equal((await request('/test/web')).status, 404);

  await save({ ...profile, publicWeb });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  assert.equal((await request('/test/web')).status, 200);
  assert.equal((await admin('unregister', { id: record.id })).status, 200);
  assert.equal((await request('/test/web')).status, 503);

  await writeFile(path.join(root, 'sandbox/profiles/components/test.json'), 'invalid JSON');
  assert.equal((await admin('reload', { source: 'component:test' })).status, 503);
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});


test('STT gateway cancels a pending upgrade on revocation and holds its RPC slot until close', { timeout: 8000 }, async t => {
  const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
  const permitted = { ...profile, dashboardApi: [{ action: 'stt.use' }] };
  await save(permitted);
  record.profileHash = hashComponentProfile(permitted);
  writeSandboxRun(root, record);
  const reload = async profile => {
    await save(profile);
    assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  };
  const sttPath = '/api/capabilities/v1/stt/stream';
  const upstream = http.createServer((_req, res) => res.end('{}'));
  const upstreamSockets = new Set();
  const pending = deferred();
  let pause = true;
  const reply101 = socket => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  };
  upstream.on('upgrade', (_req, socket) => {
    socket.on('end', () => socket.destroy());
    socket.resume();
    upstreamSockets.add(socket);
    socket.once('close', () => upstreamSockets.delete(socket));
    if (pause) {
      // The simulated late reply can race the gateway closing its end.
      socket.on('error', error => assert.ok(['EPIPE', 'ECONNRESET'].includes(error.code), error.message));
      pending.resolve({ socket, closed: new Promise(resolve => socket.once('close', resolve)) });
    } else reply101(socket);
  });
  await listen(upstream, path.join(root, 'sandbox/dashboard-internal.sock'));
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), dashboard: dashboardBackend(root),
    limits: { runs: 8, sockets: 16, perComponent: 8, rpc: 1 },
  });
  t.after(async () => {
    await gateway.close();
    for (const socket of upstreamSockets) socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
  });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();

  const socketPath = path.join(sockets, 'dashboard.sock');
  const connectStt = () => {
    const socket = createConnection(socketPath);
    socket.write('GET ' + sttPath + ' HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    return socket;
  };
  const requestGrants = () => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: '/api/host/grants', agent: false, timeout: 1000 }, async res => {
      try {
        let data = '';
        for await (const chunk of res) data += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(data) });
      } catch (error) { reject(error); }
    });
    req.once('timeout', () => req.destroy(new Error('grants request timed out')));
    req.once('error', reject);
  });

  // Pause at the upstream listener so revocation happens before the handshake reply.
  const first = connectStt();
  const firstClosed = once(first, 'close');
  let received = '';
  first.on('data', chunk => { received += chunk; });
  const held = await pending.promise;
  await reload(profile);
  if (!held.socket.destroyed) reply101(held.socket);
  await Promise.all([firstClosed, held.closed]);
  assert.doesNotMatch(received, /^HTTP\/1\.1 101/);

  // The live tunnel holds the only RPC slot until its downstream socket closes.
  pause = false;
  await reload(permitted);
  const second = connectStt();
  const secondClosed = once(second, 'close');
  assert.match((await once(second, 'data'))[0].toString(), /^HTTP\/1\.1 101/);
  assert.deepEqual(await requestGrants(), { status: 429, body: { code: 'SANDBOX_OPERATION_LIMIT' } });
  const [upstreamSocket] = upstreamSockets;
  const upstreamClosed = once(upstreamSocket, 'close');
  second.end();
  await Promise.all([secondClosed, upstreamClosed]);
  assert.equal((await requestGrants()).status, 200);
});

test('register publishes private sockets, reload blocks an in-flight dial, and disable prunes denied rows', { timeout: 5000 }, async t => {
  const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
  const starting = deferred();
  const dns = deferred();
  let dialCount = 0;
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { starting.resolve(); return await dns.promise; },
    dial: async () => { dialCount += 1; throw new Error('Unexpected dial'); },
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  for (const name of ['egress.sock', 'dashboard.sock', 'host.sock']) {
    assert.equal((await lstat(path.join(sockets, name))).mode & 0o777, 0o600);
  }
  running();
  function connect(target) {
    const socket = createConnection(path.join(sockets, 'egress.sock'));
    socket.setEncoding('utf8');
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('connect', () => socket.write('CONNECT ' + target + ':443 HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'));
    return once(socket, 'close').then(() => data);
  }
  assert.match(await connect('denied.example'), /403/);
  const connection = connect('example.org');
  await starting.promise;
  await save({ ...profile, network: { allowDomains: [] } });
  assert.equal((await reloadSandboxGateway(root, 'component:test')).status, 200);
  dns.resolve(['9.9.9.9']);
  assert.doesNotMatch(await connection, /200/);
  await delay(5);
  assert.equal(dialCount, 0);
  await save({ ...profile, enabled: false });
  assert.equal((await reloadSandboxGateway(root, 'component:test')).status, 200);
  assert.equal((await admin('unregister', { id: record.id })).status, 200);
  const entries = await readFile(path.join(root, 'sandbox/denied.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{"entries":[]}';
  });
  assert.deepEqual(JSON.parse(entries).entries, []);
});

async function connectEgress(sockets, target) {
  const socket = createConnection(path.join(sockets, 'egress.sock'));
  socket.setEncoding('utf8');
  let data = '';
  socket.on('data', chunk => { data += chunk; });
  socket.on('connect', () => socket.write('CONNECT ' + target + ':443 HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'));
  await once(socket, 'close');
  return Number(data.split(' ')[1]);
}

async function readSandboxEntries(root, file) {
  try {
    return JSON.parse(await readFile(path.join(root, 'sandbox', file), 'utf8')).entries;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

test('staging egress uses approved domains and persists boundary refusals before replying', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const id = 'staging-run';
  const staging = 'test-install';
  const sockets = prepareSandboxSocketDir(root, id);
  const stagingDomains = ['api.example.com', '*.cdn.example.net', '*.npmjs.org'];
  const record = {
    id, kind: 'component', target: 'component:test', state: 'running', staging, stagingDomains,
    runnerPid: 1, runnerPidStartTime: '1', pgid: 1, bootId: 'test',
    childPid: 2, childPidStartTime: '2', innerPid: 3, innerPidStartTime: '3',
    socketDir: sockets, profileHash: stagingProfileHash(root, staging, undefined, stagingDomains),
    startedAt: new Date().toISOString(), lastError: null,
  };
  const resolved = [];
  const dialed = [];
  const gateway = await startSandboxGateway({
    root,
    proxy: 'http://proxy.example.org:8080',
    verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async domain => { resolved.push(domain); return ['9.9.9.9']; },
    dial: async (address, port) => { dialed.push([address, port]); return new PassThrough(); },
    dialProxy: async () => assert.fail('Staging must resolve locally'),
  });
  t.after(gateway.close);
  const register = async () => {
    const { status, body } = await unixHttp(path.join(root, 'sandbox/admin.sock'), '/admin/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, chunks: [JSON.stringify({ id })],
    });
    return { status, error: JSON.parse(body).code };
  };
  assert.notEqual(record.profileHash, stagingProfileHash(root, staging));
  writeSandboxRun(root, { ...record, stagingDomains: ['other.example.org'] }, { create: true });
  assert.deepEqual(await register(), { status: 403, error: 'SANDBOX_PROFILE_CHANGED' });
  const invalid = ['https://api.example.com'];
  writeSandboxRun(root, { ...record, stagingDomains: invalid,
    profileHash: stagingProfileHash(root, staging, undefined, invalid) });
  assert.deepEqual(await register(), { status: 403, error: 'SANDBOX_PROFILE_CHANGED' });
  writeSandboxRun(root, record);
  assert.equal((await register()).status, 200);

  async function connect(authority) {
    const socket = createConnection(path.join(sockets, 'egress.sock'));
    try {
      await once(socket, 'connect');
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
      const [response] = await once(socket, 'data');
      return Number(response.toString().split(' ')[1]);
    } finally {
      socket.destroy();
    }
  }
  assert.equal(await connect('api.example.com:443'), 200);
  assert.equal(await connect('x.cdn.example.net:8443'), 200);
  assert.equal(await connect('other.example.org:443'), 403);
  assert.equal(await connect('other.example.org:443'), 403);
  const rows = await readSandboxEntries(root, 'denied.json');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'component:test');
  assert.equal(rows[0].action, 'network.connect');
  assert.equal(rows[0].target, 'other.example.org');
  assert.equal(rows[0].reasonCode, 'STAGING_NOT_ALLOWED');
  assert.equal(rows[0].grantable, false);
  assert.equal(rows[0].count, 2);
  assert.equal(await connect('registry.npmjs.org:8443'), 403);
  assert.deepEqual(resolved, ['api.example.com', 'x.cdn.example.net']);
  assert.deepEqual(dialed, [['9.9.9.9', 443], ['9.9.9.9', 8443]]);
});

test('DNS timeouts accrue diagnostics without adding a denied request', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const log = t.mock.method(console, 'error', () => {});
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { throw Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' }); },
    dial: async () => assert.fail('DNS failure must not dial upstream'),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
  }
  await gateway.close();
  assert.deepEqual(await readSandboxEntries(root, 'denied.json'), []);
  const entries = await readSandboxEntries(root, 'network-errors.json');
  assert.equal(entries.length, 1);
  const { id, firstSeen, lastSeen, ...diagnostic } = entries[0];
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.ok(Date.parse(firstSeen) <= Date.parse(lastSeen));
  assert.deepEqual(diagnostic, {
    source: 'component:test', action: 'network.connect', target: 'example.org',
    reasonCode: 'DNS_RESOLUTION_FAILED', errorCode: 'ETIMEOUT', count: 2,
  });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[sandbox] DNS resolution failed: component=test domain=example.org code=ETIMEOUT'],
  ]);
});

test('DNS diagnostics retain ENODATA and sanitize invalid resolver codes', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const noData = async () => { throw Object.assign(new Error('No answer'), { code: 'ENODATA' }); };
  const lookups = [
    domain => resolvePublicAddresses(domain, { v4: noData, v6: noData }),
    async () => { throw Object.assign(new Error('Invalid code'), { code: 'bad code\n' }); },
    async () => { throw new Error('No code'); },
  ];
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: domain => lookups.shift()(domain),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
  }
  await gateway.close();
  assert.deepEqual(await readSandboxEntries(root, 'denied.json'), []);
  const entries = await readSandboxEntries(root, 'network-errors.json');
  assert.deepEqual(entries.map(({ errorCode, count }) => ({ errorCode, count })), [
    { errorCode: 'ENODATA', count: 1 }, { errorCode: 'UNKNOWN', count: 2 },
  ]);
});

test('a non-public DNS result stays a fixed denial', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { throw Object.assign(new Error('Non-public address'), { code: 'NON_PUBLIC_ADDRESS' }); },
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  assert.equal(await connectEgress(sockets, 'example.org'), 403);
  await gateway.close();
  const [denial, ...others] = await readSandboxEntries(root, 'denied.json');
  assert.deepEqual(others, []);
  assert.equal(denial.target, 'example.org');
  assert.equal(denial.grantable, false);
  assert.equal(denial.reasonCode, 'NON_PUBLIC_ADDRESS');
  assert.deepEqual(await readSandboxEntries(root, 'network-errors.json'), []);
});

const legacyDns = {
  id: 'b79ec53f1d85fe0a', source: 'component:test', action: 'network.connect',
  target: 'example.org', reasonCode: 'DNS_RESOLUTION_FAILED', grantable: false,
  firstSeen: '2026-12-14T18:20:00.000Z', lastSeen: '2026-12-14T18:24:00.000Z', count: 44,
};

test('gateway startup migrates DNS history and preserves permission denials', { timeout: 5000 }, async t => {
  const { root } = await runFixture(t);
  const dns = legacyDns;
  const denial = { ...dns, id: 'a79ec53f1d85fe0a', target: 'denied.example', reasonCode: 'PERMISSION_DENIED' };
  const deniedFile = path.join(root, 'sandbox/denied.json');
  const networkErrorsFile = path.join(root, 'sandbox/network-errors.json');
  const before = JSON.stringify({ schemaVersion: 1, entries: [dns, denial] });
  await writeFile(deniedFile, before, { mode: 0o600 });
  const { id, grantable, ...history } = dns;
  for (const startup of ['first boot', 'restart', 'interrupted migration retry']) {
    if (startup === 'interrupted migration retry') {
      const diagnostics = JSON.parse(await readFile(networkErrorsFile, 'utf8'));
      const migrationId = createHash('sha256').update(JSON.stringify([dns])).digest('hex');
      await writeFile(networkErrorsFile, JSON.stringify({ ...diagnostics, migrationId }));
      await writeFile(deniedFile, before);
    }
    const gateway = await startSandboxGateway({ root });
    try {
      assert.deepEqual(await readSandboxEntries(root, 'denied.json'), [denial], startup);
      const entries = await readSandboxEntries(root, 'network-errors.json');
      assert.equal(entries.length, 1, startup);
      const { id: migratedId, ...migrated } = entries[0];
      assert.notEqual(migratedId, id);
      assert.deepEqual(migrated, { ...history, errorCode: 'UNKNOWN' }, startup);
      assert.deepEqual(JSON.parse(await readFile(networkErrorsFile, 'utf8')), { schemaVersion: 1, entries }, startup);
    } finally {
      await gateway.close();
    }
  }
});

test('gateway recovers corrupt diagnostics and imports legacy DNS history once', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const dns = legacyDns;
  const migrationId = createHash('sha256').update(JSON.stringify([dns])).digest('hex');
  const { id, grantable, ...history } = dns;
  const key = [dns.source, dns.action, dns.target, dns.reasonCode, 'UNKNOWN'];
  const diagnosticId = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
  const diagnostic = { ...history, id: diagnosticId, errorCode: 'UNKNOWN' };
  const networkErrorsFile = path.join(root, 'sandbox/network-errors.json');
  await writeFile(networkErrorsFile, JSON.stringify({
    schemaVersion: 1, migrationId, entries: [diagnostic, { ...diagnostic, id: 'invalid' }],
  }));
  await writeFile(path.join(root, 'sandbox/denied.json'), JSON.stringify({ schemaVersion: 1, entries: [dns] }));
  const log = t.mock.method(console, 'error', () => {});

  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { throw new Error('Resolver error without a code'); },
  });
  try {
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /network-errors\.json/);
    assert.deepEqual(await readSandboxEntries(root, 'denied.json'), []);
    const migrated = JSON.parse(await readFile(networkErrorsFile, 'utf8'));
    assert.deepEqual(migrated, { schemaVersion: 1, entries: [diagnostic] });
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
  } finally {
    await gateway.close();
  }
  const entries = await readSandboxEntries(root, 'network-errors.json');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].errorCode, 'UNKNOWN');
  assert.equal(entries[0].count, 45);
  assert.deepEqual(await readSandboxEntries(root, 'denied.json'), []);
});

test('gateway shutdown replaces corrupt diagnostics when no requests arrive', async t => {
  const root = await fixture(t);
  const directory = path.join(root, 'sandbox');
  const file = path.join(directory, 'network-errors.json');
  await mkdir(directory, { mode: 0o700 });
  await writeFile(file, '{');
  t.mock.method(console, 'error', () => {});

  const gateway = await startSandboxGateway({ root });
  await gateway.close();

  const empty = { schemaVersion: 1, entries: [] };
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), empty);
  const log = t.mock.method(console, 'log', () => {});
  await sandboxCommand(['network-errors'], { root });
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])), [empty]);
});

test('gateway still rejects a corrupt denied store', async t => {
  const { root } = await runFixture(t);
  await writeFile(path.join(root, 'sandbox/denied.json'), '{');
  await assert.rejects(startSandboxGateway({ root }), SyntaxError);
});

test('unreadable network diagnostics do not block egress or permission recording', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  await mkdir(path.join(root, 'sandbox/network-errors.json'));
  const log = t.mock.method(console, 'error', () => {});
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { throw Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' }); },
  });
  try {
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /network-errors\.json/);
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
    assert.equal(await connectEgress(sockets, 'denied.example'), 403);
  } finally {
    await gateway.close();
  }
  const entries = await readSandboxEntries(root, 'denied.json');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].target, 'denied.example');
});

test('unreadable diagnostic history survives until a readable restart', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const diagnosticsFile = path.join(root, 'sandbox/network-errors.json');
  const deniedFile = path.join(root, 'sandbox/denied.json');
  const { grantable, ...row } = legacyDns;
  const history = { ...row, id: '0123456789abcdef', target: 'history.example', errorCode: 'ETIMEOUT', count: 7 };
  const original = Buffer.from(JSON.stringify({ schemaVersion: 1, entries: [history] }, null, 2) + '\n');
  await writeFile(diagnosticsFile, original);
  await writeFile(deniedFile, JSON.stringify({ schemaVersion: 1, entries: [legacyDns] }));
  const log = t.mock.method(console, 'error', () => {});
  const write = t.mock.fn(atomicJson);

  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    readNetworkErrors: async () => { throw Object.assign(new Error('Unreadable diagnostics'), { code: 'EACCES' }); },
    writeNetworkErrors: write,
    resolve: async () => { throw Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' }); },
  });
  try {
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
    assert.equal(await connectEgress(sockets, 'example.org'), 502);
    assert.equal(await connectEgress(sockets, 'denied.example'), 403);
    await delay(10);
  } finally {
    await gateway.close();
  }
  assert.deepEqual(await readFile(diagnosticsFile), original);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(log.mock.calls.filter(call => /DNS resolution failed/.test(call.arguments[0])).length, 1);
  const denied = await readSandboxEntries(root, 'denied.json');
  assert.deepEqual(denied.find(row => row.id === legacyDns.id), legacyDns);
  assert.ok(denied.some(row => row.target === 'denied.example'));

  const restarted = await startSandboxGateway({ root });
  try {
    const diagnostics = await readSandboxEntries(root, 'network-errors.json');
    assert.equal(diagnostics.length, 2);
    assert.deepEqual(diagnostics.find(row => row.id === history.id), history);
    assert.equal(diagnostics.find(row => row.errorCode === 'UNKNOWN').count, 44);
    assert.deepEqual((await readSandboxEntries(root, 'denied.json')).map(row => row.target), ['denied.example']);
  } finally {
    await restarted.close();
  }
});

test('a failed diagnostic import preserves legacy DNS history through subsequent denial writes', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin, profile, save } = await runFixture(t);
  await writeFile(path.join(root, 'sandbox/denied.json'), JSON.stringify({ schemaVersion: 1, entries: [legacyDns] }));
  const log = t.mock.method(console, 'error', () => {});
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    writeNetworkErrors: async () => { throw new Error('Simulated diagnostic write failure'); },
  });
  try {
    assert.ok(log.mock.callCount() > 0);
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    await save({ ...profile, enabled: false });
    assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
    await save(profile);
    assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
    assert.equal(await connectEgress(sockets, 'denied.example'), 403);
  } finally {
    await gateway.close();
  }
  const entries = await readSandboxEntries(root, 'denied.json');
  assert.deepEqual(entries.find(row => row.id === legacyDns.id), legacyDns);
  assert.ok(entries.some(row => row.target === 'denied.example'));

  const restarted = await startSandboxGateway({ root });
  try {
    const migrated = await readSandboxEntries(root, 'network-errors.json');
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0].count, legacyDns.count);
    assert.deepEqual((await readSandboxEntries(root, 'denied.json')).map(row => row.target), ['denied.example']);
  } finally {
    await restarted.close();
  }
});

test('a failed diagnostic migration marker cleanup does not block startup', { timeout: 5000 }, async t => {
  const { root } = await runFixture(t);
  await writeFile(path.join(root, 'sandbox/denied.json'), JSON.stringify({ schemaVersion: 1, entries: [legacyDns] }));
  t.mock.method(console, 'error', () => {});
  const gateway = await startSandboxGateway({
    root,
    writeNetworkErrors: async (file, payload) => {
      if (!payload.migrationId) throw new Error('Simulated migration marker cleanup failure');
      await atomicJson(file, payload);
    },
  });
  try {
    assert.deepEqual(await readSandboxEntries(root, 'denied.json'), []);
    const persisted = JSON.parse(await readFile(path.join(root, 'sandbox/network-errors.json'), 'utf8'));
    assert.ok(persisted.migrationId);
    assert.equal(persisted.entries[0].count, legacyDns.count);
  } finally {
    await gateway.close();
  }
});

test('Dashboard routes derive a source scope and exclude chat, messages, and encoded separators', () => {
  const decision = (url, method = 'GET') => dashboardRequestDecision(method, url, 'openmax');
  assert.deepEqual(decision('/api/groups/openmax%3Agroup/usage').grant, {
    source: 'dashboardApi', key: 'groups.read', scope: { channel: 'openmax' },
  });
  assert.deepEqual(decision('/api/groups/telegram%3Agroup/usage').groups, ['telegram:group']);
  assert.deepEqual(decision('/api/groups/counts').grant, { source: 'dashboardApi', key: 'groups.counts' });
  assert.deepEqual(decision('/api/schedules/report/history').grant, {
    source: 'dashboardApi', key: 'schedules.read', scope: { channel: 'openmax' },
  });
  const streamWithChat = decision('/api/stream?chat=private');
  assert.equal(streamWithChat.target, 'GET /api/stream');
  assert.equal(streamWithChat.grant, undefined);
  assert.equal(streamWithChat.reasonCode, 'CROSS_CHANNEL_FORBIDDEN');
  for (const route of ['/api/groups/openmax:group/messages', '/api/keys', '/api/groups/openmax%2Fprivate']) {
    assert.equal(decision(route).grant, undefined);
  }
  assert.deepEqual(decision('/api/health/ready').grant, { source: 'dashboardApi', key: 'instance.read' });
  assert.equal(decision('/api/health/ready', 'POST').reasonCode, 'API_NOT_REGISTERED');
  assert.equal(decision('/api/health', 'POST').grant, undefined);
});

test('Origin is the metrics grant only while single-session mode is explicitly confirmed', async t => {
  const root = await fixture(t);
  const decision = (url, singleSession, method = 'GET') => dashboardRequestDecision(method, url, 'openmax', { singleSession });
  const metrics = { source: 'dashboardApi', key: 'groups.counts' };
  for (const url of ['/api/groups/origin', '/api/groups/origin?include=']) {
    assert.deepEqual(decision(url, () => true), { target: 'GET /api/groups/origin', grant: metrics });
  }
  // Anything but true, a failure included, keeps the group read rule, whose Origin ownership check always refuses.
  for (const reader of [undefined, () => false, () => 'single', () => { throw new Error('unreadable'); }]) {
    const { grant, groups } = decision('/api/groups/origin', reader);
    assert.deepEqual(grant, { source: 'dashboardApi', key: 'groups.read', scope: { channel: 'openmax' } });
    assert.deepEqual(groups, ['origin']);
  }
  // Only the literal GET path asks for the mode.
  let reads = 0;
  const counting = () => { reads += 1; return true; };
  for (const url of ['/api/groups/%6Frigin', '/api/groups/origin/usage', '/api/groups/openmax%3Aa']) {
    assert.equal(decision(url, counting).grant.key, 'groups.read', url);
  }
  assert.equal(decision('/api/groups/origin', counting, 'POST').reasonCode, 'API_NOT_REGISTERED');
  assert.equal(reads, 0);
  // Reload prunes a grantable Origin refusal against the metrics grant; other group refusals keep the group read.
  const refusal = target => deniedGrant({ action: 'dashboard.api', target, source: 'component:openmax' });
  assert.deepEqual(refusal('GET /api/groups/origin'), metrics);
  for (const target of ['GET /api/groups/origin/usage', 'GET /api/groups/openmax%3Aa']) {
    assert.deepEqual(refusal(target), { source: 'dashboardApi', key: 'groups.read', scope: { channel: 'openmax' } }, target);
  }

  const file = path.join(root, '.zylos/config.json');
  await mkdir(path.dirname(file), { recursive: true });
  for (const [text, expected, mode] of [[null, false], ['{}', false], ['{"session_mode":"multi"}', false],
    ['{"session_mode":"bogus"}', false], ['{', false], ['{"session_mode":"single"}', false, 0o000],
    ['{"session_mode":"single"}', true]]) {
    await rm(file, { force: true });
    if (text !== null) await writeFile(file, text, { mode: mode ?? 0o600 });
    assert.equal(explicitSingleSession(root), expected, `${text} ${mode ?? ''}`);
  }
});

test('Dashboard group writes forward only authorized own-channel requests within the body limit', { timeout: 5000 }, async t => {
  const root = await mkdtemp('/tmp/zg-');
  const { sockets, save, profile, record, running, admin } = await runFixture(t, root);
  const grant = { action: 'groups.control', scope: { channel: 'test' } };
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, channel: req.headers['x-zylos-sandbox-channel'],
      actions: req.headers['x-zylos-sandbox-actions'], body: Buffer.concat(chunks).toString() });
    res.end('{"ok":true,"submission":"accepted"}');
  });
  let gateway;
  t.after(async () => {
    try {
      await gateway?.close();
      if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
      const { entries } = JSON.parse(await readFile(path.join(root, 'sandbox/denied.json'), 'utf8'));
      const origin = entries.find(row => row.target === 'POST /api/groups/origin/actions/restart');
      assert.equal(origin?.grantable, false);
      assert.equal(origin?.reasonCode, 'CROSS_CHANNEL_FORBIDDEN');
      const missing = entries.find(row => row.target === 'POST /api/groups/test%3Aown/actions/restart');
      assert.equal(missing?.grantable, true);
      assert.equal(missing?.reasonCode, 'API_NOT_ALLOWED');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
  await once(upstream, 'listening');
  gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), dashboard: dashboardBackend(root),
    ownsGroup: async (_component, group) => group === 'test:own',
  });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const target = '/api/groups/test%3Aown/actions/restart';
  const body = '{"runId":"current"}';
  const post = (url, chunks = [body]) => unixHttp(path.join(sockets, 'dashboard.sock'), url,
    { method: 'POST', chunks, headers: { 'X-Zylos-Sandbox-Channel': 'forged' } });
  const denied = await post(target);
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).code, 'SANDBOX_PERMISSION_DENIED');
  assert.equal(requests.length, 0);
  await save({ ...profile, dashboardApi: [grant] });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  for (const group of ['origin', 'other%3Aforeign']) {
    const response = await post(`/api/groups/${group}/actions/restart`);
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).code, 'CROSS_CHANNEL_FORBIDDEN');
  }
  assert.equal(JSON.parse((await post(target.replace('restart', 'start'))).body).code, 'API_NOT_REGISTERED');
  assert.equal((await post(target, [' '.repeat(4096), ' '])).status, 413);
  assert.equal(requests.length, 0);
  assert.deepEqual(JSON.parse((await post(target)).body), { ok: true, submission: 'accepted' });
  assert.deepEqual(requests, [{ method: 'POST', url: target, channel: 'test', actions: 'groups.control', body }]);
  await save(profile);
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  assert.equal(JSON.parse((await post(target)).body).code, 'SANDBOX_PERMISSION_DENIED');
  assert.equal(requests.length, 1);
});

test('full-access memory writes forward exactly 2 MiB + 64 KiB and reject one byte more', { timeout: 10000 }, async t => {
  const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
  await save({ ...profile, dashboardApi: [{ action: 'memory.write' }] });
  const forwarded = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push(Buffer.concat(chunks));
    res.end('{}');
  });
  upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), dashboard: dashboardBackend(root),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const put = chunks => unixHttp(path.join(sockets, 'dashboard.sock'), '/api/memory/file?path=state.md',
    { method: 'PUT', chunks });
  const body = Buffer.from('{"text":"test"}'.padEnd(2 * 1024 * 1024 + 64 * 1024));
  assert.equal((await put([body])).status, 200);
  assert.equal((await put([body, ' '])).status, 413);
  assert.deepEqual(forwarded, [body]);
});

test('capability grants forward bounded bodies, speech provider selection and response headers', { timeout: 10000 }, async t => {
  const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
  await save({ ...profile, dashboardApi: [{ action: 'stt.use' }, { action: 'tts.use' }, { action: 'infer.use' }] });
  const forwarded = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    forwarded.push({ url: req.url, body, type: req.headers['content-type'] });
    if (req.url.endsWith('/infer')) {
      res.writeHead(429, { 'Retry-After': '3' }).end();
      return;
    }
    res.writeHead(200, { 'X-Zylos-Provider': 'b', 'X-Zylos-Warnings': '[]' });
    res.end('audio');
  });
  upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), dashboard: dashboardBackend(root),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const post = (suffix, type, chunks) => unixHttp(path.join(sockets, 'dashboard.sock'), '/api/capabilities/v1/' + suffix,
    { method: 'POST', headers: { 'Content-Type': type }, chunks });
  const audio = Buffer.alloc(8192);
  const body = Buffer.from('{"text":"hello","provider":"b"}'.padEnd(65536));
  const stt = await post('stt/transcribe?provider=b', 'audio/webm;codecs=opus', [audio]);
  assert.equal(stt.status, 200);
  assert.equal(stt.headers['x-zylos-provider'], 'b');
  const tts = await post('tts/synthesize', 'application/json', [body]);
  assert.equal(tts.status, 200);
  assert.equal(tts.headers['x-zylos-provider'], 'b');
  assert.equal(tts.headers['x-zylos-warnings'], '[]');
  assert.equal((await post('tts/synthesize', 'application/json', [Buffer.alloc(65537)])).status, 413);
  const inferBody = Buffer.alloc(8 * 1024 * 1024);
  const infer = await post('infer', 'application/json', [inferBody]);
  assert.equal(infer.status, 429);
  assert.equal(infer.headers['retry-after'], '3');
  assert.equal((await post('infer', 'application/json', [inferBody, ' '])).status, 413);
  assert.deepEqual(forwarded, [
    { url: '/api/capabilities/v1/stt/transcribe?provider=b', body: audio, type: 'audio/webm;codecs=opus' },
    { url: '/api/capabilities/v1/tts/synthesize', body, type: 'application/json' },
    { url: '/api/capabilities/v1/infer', body: inferBody, type: 'application/json' },
  ]);
});

test('Dashboard setting requests forward the bounded JSON body only with the request grant', { timeout: 5000 }, async t => {
  const root = await mkdtemp('/tmp/zg-');
  const { sockets, save, profile, record, running, admin } = await runFixture(t, root);
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ source: req.headers['x-zylos-sandbox-source'], body: Buffer.concat(chunks).toString() });
    res.writeHead(202);
    res.end('{"status":"pending"}');
  });
  let gateway;
  t.after(async () => {
    await gateway?.close();
    if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
  await once(upstream, 'listening');
  gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), dashboard: dashboardBackend(root),
  });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const body = '{"key":"tz","value":"Asia/Shanghai","reason":"Match workspace"}';
  const post = (chunks = [body]) => unixHttp(path.join(sockets, 'dashboard.sock'), '/api/instance/settings/requests',
    { method: 'POST', chunks });
  assert.equal((await post()).status, 403);
  await save({ ...profile, dashboardApi: [{ action: 'instance.settings.request' }] });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  assert.equal((await post([' '.repeat(4097)])).status, 413);
  assert.deepEqual(requests, []);
  assert.equal((await post()).status, 202);
  assert.deepEqual(requests, [{ source: 'component:test', body }]);
});

test('an admitted Dashboard write receives its reply after the setup deadline', { timeout: 1000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), requestTimeout);
  const forwarded = deferred();
  t.mock.method(http, 'request', ({ signal }, respond) => {
    const upstream = new EventEmitter();
    upstream.end = () => {
      signal.addEventListener('abort', () => upstream.emit('error', signal.reason), { once: true });
      forwarded.resolve(() => {
        if (signal.aborted) return;
        const reply = Readable.from(['{"ok":true,"submission":"accepted"}']);
        Object.assign(reply, { statusCode: 200, headers: {} });
        respond(reply);
      });
      return upstream;
    };
    return upstream;
  });
  let payload = '';
  let status;
  const res = new Writable({
    write(chunk, _encoding, done) { payload += chunk.toString(); done(); },
  });
  res.writeHead = code => { status = code; };
  const req = Readable.from([Buffer.from('{"runId":"current"}')]);
  Object.assign(req, {
    method: 'POST', url: '/api/groups/test%3Aown/actions/restart',
    socket: { gatewayReady: () => clearTimeout(deadline) },
  });
  const finished = dashboardBackend('/unused')({
    req, res, key: 'groups.control', component: 'test', signal: controller.signal,
    actions: () => ['groups.control'], check: () => {},
  });
  const reply = await forwarded.promise;
  t.mock.timers.tick(requestTimeout + 1);
  reply();
  await finished;
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(payload), { ok: true, submission: 'accepted' });
});

test('Dashboard SSE uses trusted identity and disconnects after a dependency is revoked', { timeout: 5000 }, async t => {
  const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
  const instance = { action: 'instance.read' };
  const groups = { action: 'groups.counts' };
  await save({ ...profile, dashboardApi: [instance, groups] });
  const upstreamClosed = deferred();
  const upstreamRequest = deferred();
  const upstream = http.createServer((req, res) => {
    upstreamRequest.resolve(req.headers);
    res.once('close', upstreamClosed.resolve);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: instance\ndata: {}\n\n');
  });
  upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
  await once(upstream, 'listening');
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    dashboard: dashboardBackend(root),
  });
  t.after(async () => { await gateway.close(); upstream.close(); });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();

  const request = http.get({ socketPath: path.join(sockets, 'dashboard.sock'), path: '/api/stream',
    headers: { 'X-Zylos-Sandbox-Channel': 'forged', Authorization: 'ignored' } });
  const [stream] = await once(request, 'response');
  const [body] = await once(stream, 'data');
  assert.match(String(body), /event: instance/);
  const headers = await upstreamRequest.promise;
  assert.equal(headers['x-zylos-sandbox-source'], 'component:test');
  assert.equal(headers['x-zylos-sandbox-channel'], 'test');
  assert.equal(headers['x-zylos-sandbox-actions'], 'groups.counts,instance.read');
  assert.equal(headers.authorization, undefined);

  const closed = new Promise(resolve => stream.once('close', resolve));
  stream.on('error', () => {});
  const result = await updateSandboxProfile(root, 'test', { dashboardApi: [instance] });
  assert.equal(result.status, 200);
  await Promise.all([closed, upstreamClosed.promise]);

  await writeFile(path.join(root, 'sandbox/profiles/components/test.json'), '{');
  assert.equal((await reloadSandboxGateway(root, 'component:test')).reason, 'GATEWAY_APPLY_FAILED');
});

for (const revoked of ['instance.read', 'groups.counts', 'usage.read']) {
  test(`Dashboard SSE forwards only authoritative headers and closes when ${revoked} is revoked`, { timeout: 5000 }, async t => {
    const { root, sockets, save, profile, record, running, admin } = await runFixture(t);
    const grants = [
      { action: 'instance.read' }, { action: 'groups.counts' }, { action: 'usage.read' },
    ];
    await save({ ...profile, dashboardApi: grants });
    const upstreamClosed = deferred();
    const upstreamRequest = deferred();
    const upstream = http.createServer((req, res) => {
      upstreamRequest.resolve(req.headers);
      res.once('close', upstreamClosed.resolve);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: instance\ndata: {}\n\n');
    });
    upstream.listen(path.join(root, 'sandbox/dashboard-internal.sock'));
    await once(upstream, 'listening');
    const gateway = await startSandboxGateway({
      root, verify: async () => ({ status: 'live', runner: 'verified' }),
      dashboard: dashboardBackend(root),
    });
    t.after(async () => { await gateway.close(); upstream.close(); });
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();

    const request = http.get({ socketPath: path.join(sockets, 'dashboard.sock'), path: '/api/stream', headers: {
      Authorization: 'Bearer forged', Cookie: 'zylos_session=forged',
      'X-Zylos-Sandbox-Source': 'component:other', 'X-Zylos-Sandbox-Channel': 'other',
      'X-Zylos-Sandbox-Actions': 'instance.read,groups.read,stream.read,usage.read,schedules.read',
      'X-Zylos-Forwarded-User': 'owner',
    } });
    const [stream] = await once(request, 'response');
    stream.on('error', () => {});
    await once(stream, 'data');
    const headers = await upstreamRequest.promise;
    assert.equal(headers['x-zylos-sandbox-source'], 'component:test');
    assert.equal(headers['x-zylos-sandbox-channel'], 'test');
    assert.equal(headers['x-zylos-sandbox-actions'], 'groups.counts,instance.read,usage.read');
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.deepEqual(Object.keys(headers).filter(name => name.startsWith('x-zylos-')).sort(),
      ['x-zylos-sandbox-actions', 'x-zylos-sandbox-channel', 'x-zylos-sandbox-grants', 'x-zylos-sandbox-source']);
    assert.deepEqual(JSON.parse(Buffer.from(headers['x-zylos-sandbox-grants'], 'base64')), grants);

    const closed = new Promise(resolve => stream.once('close', resolve));
    const kept = grants.filter(grant => grant.action !== revoked);
    assert.equal((await updateSandboxProfile(root, 'test', { dashboardApi: kept })).status, 200);
    await Promise.all([closed, upstreamClosed.promise]);
  });
}

// Exercise the gateway over private Unix sockets when network policy or revocation changes.
test('wildcard egress admits public tunnels, rejects non-public addresses, and closes revoked tunnels', { timeout: 5000 }, async t => {
  const { root, sockets, profile, save, record, running, admin } = await runFixture(t);
  await save({ ...profile, network: { allowDomains: ['*'] } });
  const upstreamClosed = deferred();
  let upstreamSocket;
  const upstream = createServer(socket => {
    upstreamSocket = socket;
    socket.once('close', upstreamClosed.resolve);
    socket.on('data', chunk => socket.write(chunk));
  });
  let gateway, socket;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening', { signal: t.signal });
    gateway = await startSandboxGateway({
      root, verify: async () => ({ status: 'live', runner: 'verified' }),
      resolve: domain => resolvePublicAddresses(domain, {
        v4: async () => [domain === 'private.example.org' ? '10.0.0.1' : '9.9.9.9'],
        v6: async () => { throw Object.assign(new Error('No IPv6'), { code: 'ENODATA' }); },
        interfaces: () => ({}),
      }),
      dial: async (address, port, { proxy }) => {
        assert.equal(address, '9.9.9.9');
        assert.equal(port, 443);
        assert.equal(proxy, undefined);
        const socket = createConnection(upstream.address().port, '127.0.0.1');
        await once(socket, 'connect', { signal: t.signal });
        return socket;
      },
    });
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    const egress = path.join(sockets, 'egress.sock');
    for (const target of ['127.0.0.1', 'private.example.org', '169.254.169.254']) {
      const denied = await unixHttp(egress, 'http://' + target + '/');
      assert.equal(denied.status, 403, target);
      assert.equal(JSON.parse(denied.body).code, 'NON_PUBLIC_ADDRESS', target);
    }
    socket = createConnection(egress);
    const closed = once(socket, 'close');
    closed.catch(() => {});
    await once(socket, 'connect', { signal: t.signal });
    socket.write('CONNECT example.org:443 HTTP/1.1\r\nHost: example.org\r\n\r\n');
    assert.match(String((await once(socket, 'data', { signal: t.signal }))[0]), /200 Connection Established/);
    socket.write('hello');
    assert.equal(String((await once(socket, 'data', { signal: t.signal }))[0]), 'hello');

    assert.equal((await updateSandboxProfile(root, 'test', {
      network: { ...profile.network, allowDomains: [] },
    })).status, 200);
    await Promise.all([closed, upstreamClosed.promise]);
  } finally {
    socket?.destroy();
    upstreamSocket?.destroy();
    const results = await Promise.allSettled([
      gateway?.close(),
      upstream.listening && new Promise((resolve, reject) => {
        upstream.close(error => error ? reject(error) : resolve());
      }),
    ]);
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to close the gateway test fixtures');
  }
});

async function unixHttp(socketPath, target, { method = 'GET', headers, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method, headers, agent: false }, async response => {
      try {
        const body = [];
        for await (const chunk of response) body.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(body).toString() });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

function gatewayProxyOptions(settings, diagnostics = {}) {
  return { proxies: configureUpstreamProxies(settings, {
    env: {}, log: () => {}, warn: () => {}, ...diagnostics,
  }) };
}

for (const [label, name, expectedProxy, expectedDirect, invalid] of [
  ['HTTPS_PROXY', 'HTTPS_PROXY', ['9.9.9.9:443'], [80]],
  ['HTTP_PROXY', 'HTTP_PROXY', ['9.9.9.9:80'], [443]],
  ['PROXY', 'PROXY', [], [443, 80]],
  ['invalid HTTPS_PROXY', 'HTTPS_PROXY', [], [443, 80], 'socks5://fake-user:fake-pass@127.0.0.1:7890'],
]) {
  test(`upstream environment: only ${label} is set`, { timeout: 5000 }, async t => {
    const { root, sockets, record, running, admin } = await runFixture(t);
    const seen = [];
    const direct = [];
    const warnings = [];
    const tunnels = new Set();
    const origin = http.createServer((_req, res) => res.end('origin'));
    const echo = createServer(socket => socket.pipe(socket));
    const upstream = http.createServer();
    upstream.on('connect', (request, socket) => {
      seen.push(request.url);
      tunnels.add(socket);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (request.url.endsWith(':80')) origin.emit('connection', socket);
      else socket.pipe(socket);
    });
    for (const server of [origin, echo, upstream]) {
      server.listen(0, '127.0.0.1');
      t.after(() => new Promise(resolve => {
        for (const socket of tunnels) socket.destroy();
        server.close(resolve);
      }));
      await once(server, 'listening', { signal: t.signal });
    }
    const gateway = await startSandboxGateway({
      root, verify: async () => ({ status: 'live', runner: 'verified' }), resolve: async () => ['9.9.9.9'],
      ...gatewayProxyOptions({ [name]: invalid ?? 'http://127.0.0.1:' + upstream.address().port }, {
        warn: warning => warnings.push(warning),
      }),
      dial: async (address, port, options) => {
        if (options.proxy) return dialPinnedAddress(address, port, options);
        direct.push(port);
        const socket = createConnection((port === 80 ? origin : echo).address().port, '127.0.0.1');
        await once(socket, 'connect', { signal: t.signal });
        return socket;
      },
    });
    let socket;
    try {
      assert.equal((await admin('register', { id: record.id })).status, 200);
      running();
      const egress = path.join(sockets, 'egress.sock');
      socket = createConnection(egress);
      await once(socket, 'connect', { signal: t.signal });
      socket.write('CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n');
      assert.match(String((await once(socket, 'data', { signal: t.signal }))[0]), /200 Connection Established/);
      const response = await unixHttp(egress, 'http://example.org/path');
      assert.equal(response.status, 200);
      assert.equal(response.body, 'origin');
      assert.deepEqual(seen, expectedProxy);
      assert.deepEqual(direct, expectedDirect);
      if (invalid) {
        assert.match(warnings.join(' '), /skipped HTTPS_PROXY/);
        assert.doesNotMatch(warnings.join(' '), /fake-user|fake-pass|127[.]0[.]0[.]1/);
      } else if (name === 'PROXY') assert.match(warnings.join(' '), /no longer reads PROXY/);
      else if (name === 'HTTP_PROXY') assert.match(warnings.join(' '), /Set HTTPS_PROXY/);
      else assert.deepEqual(warnings, []);
    } finally {
      socket?.destroy();
      await gateway.close();
    }
  });
}

test('upstream environment: .env and uppercase take precedence and startup logs redact credentials', () => {
  const logs = [];
  const { proxies } = gatewayProxyOptions({
    HTTPS_PROXY: 'http://fake-user:fake-pass@connect.example',
    http_proxy: 'http://lower-http.example',
  }, {
    env: {
      HTTPS_PROXY: 'http://other-connect.example', https_proxy: 'http://lower-connect.example',
      HTTP_PROXY: 'http://process-http.example',
    },
    log: line => logs.push(line),
  });
  assert.equal(proxies?.connect?.hostname, 'connect.example');
  assert.equal(proxies?.http?.hostname, 'process-http.example');
  assert.match(logs.join(' '), /CONNECT upstream via HTTPS_PROXY/);
  assert.match(logs.join(' '), /HTTP upstream via HTTP_PROXY/);
  assert.doesNotMatch(logs.join(' '), /fake-user|fake-pass/);
});

test('upstream environment: ignores the gateway listener and empty values', () => {
  const { proxies } = gatewayProxyOptions({
    HTTPS_PROXY: 'http://127.0.0.1:18080',
    https_proxy: 'http://connect.example',
    HTTP_PROXY: '',
  }, { env: { http_proxy: 'http://http.example' } });
  assert.equal(proxies?.connect?.hostname, 'connect.example');
  assert.equal(proxies?.http?.hostname, 'http.example');
  assert.equal(gatewayProxyOptions({ HTTP_PROXY: 'http://127.0.0.1:18080' }).proxies?.http, null);
});

test('upstream environment: skips invalid values before selecting the lowercase variable', () => {
  const warnings = [];
  const { proxies } = gatewayProxyOptions({
    HTTPS_PROXY: '127.0.0.1:7890',
    https_proxy: 'http://connect.example',
    HTTP_PROXY: 'socks5://127.0.0.1:7890',
    http_proxy: 'http://plain.example',
  }, { warn: line => warnings.push(line) });
  assert.equal(proxies.connect.hostname, 'connect.example');
  assert.equal(proxies.http.hostname, 'plain.example');
  assert.match(warnings.join(' '), /skipped HTTPS_PROXY/);
  assert.match(warnings.join(' '), /skipped HTTP_PROXY/);
});

function sameUpstream(server) {
  const value = 'http://127.0.0.1:' + server.address().port;
  return { proxies: { connect: new URL(value), http: new URL(value) } };
}

test('configured upstream proxy receives no connections for denied targets on either egress path', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  let proxyConnections = 0;
  const upstream = createServer(socket => {
    proxyConnections++;
    socket.destroy();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening', { signal: t.signal });
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const resolve = t.mock.fn(async () => ['9.9.9.9']);
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), resolve,
    ...sameUpstream(upstream),
  });
  try {
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();

    for (const target of ['127.0.0.1', '10.0.0.1', '[::1]', '[2001::6ca0:a36a]', 'other.example']) {
      assert.equal(await connectEgress(sockets, target), 403, target);
      const response = await unixHttp(path.join(sockets, 'egress.sock'), 'http://' + target + '/');
      assert.equal(response.status, 403, target);
      assert.equal(JSON.parse(response.body).code,
        target === 'other.example' ? 'SANDBOX_PERMISSION_DENIED' : 'NON_PUBLIC_ADDRESS', target);
    }
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(proxyConnections, 0);
  } finally {
    await gateway.close();
  }
});

test('owner-enabled proxy resolution sends listed names, but not names allowed only by *, to the upstream proxy', { timeout: 5000 }, async t => {
  const { root, sockets, profile, save, record, running, admin } = await runFixture(t);
  await save({ ...profile, network: { allowDomains: ['*', 'api.example.org', '*.example.net'], proxyResolve: true } });
  // A CONNECT proxy that records each authority and answers with an echo (port 443) or an HTTP origin (port 80).
  const seen = [];
  const tunnels = new Set();
  const origin = http.createServer((req, res) => res.end('origin ' + req.headers.host + req.url));
  const proxyServer = http.createServer();
  proxyServer.on('connect', (request, socket) => {
    seen.push(request.url);
    tunnels.add(socket);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (request.url.endsWith(':80')) origin.emit('connection', socket);
    else socket.on('data', chunk => socket.write(chunk));
  });
  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening', { signal: t.signal });
  t.after(() => new Promise(resolve => { for (const socket of tunnels) socket.destroy(); proxyServer.close(resolve); }));
  const resolve = t.mock.fn(async () => { throw Object.assign(new Error('poisoned'), { code: 'ESERVFAIL' }); });
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), resolve,
    ...sameUpstream(proxyServer),
  });
  let socket;
  try {
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    const egress = path.join(sockets, 'egress.sock');

    for (const target of ['dev.localhost', '127.0.0.1', '[::1]']) {
      assert.equal(await connectEgress(sockets, target), 403, target);
      const denied = await unixHttp(egress, 'http://' + target + '/');
      assert.equal(JSON.parse(denied.body).code, 'NON_PUBLIC_ADDRESS', target);
    }
    assert.deepEqual(seen, []);

    const response = await unixHttp(egress, 'http://api.example.org/path?q=1');
    assert.equal(response.status, 200);
    assert.equal(response.body, 'origin api.example.org/path?q=1');

    socket = createConnection(egress);
    const closed = once(socket, 'close');
    closed.catch(() => {});
    await once(socket, 'connect', { signal: t.signal });
    socket.write('CONNECT api.example.org:443 HTTP/1.1\r\nHost: api.example.org:443\r\n\r\n');
    assert.match(String((await once(socket, 'data', { signal: t.signal }))[0]), /200 Connection Established/);
    socket.write('hello');
    assert.equal(String((await once(socket, 'data', { signal: t.signal }))[0]), 'hello');
    const tunnel = createConnection(egress);
    tunnel.setEncoding('utf8');
    await once(tunnel, 'connect', { signal: t.signal });
    tunnel.write('CONNECT cdn.example.net:443 HTTP/1.1\r\nHost: cdn.example.net:443\r\n\r\n');
    assert.match((await once(tunnel, 'data', { signal: t.signal }))[0], /200 Connection Established/);
    tunnel.destroy();
    assert.deepEqual(seen, ['api.example.org:80', 'api.example.org:443', 'cdn.example.net:443']);
    assert.equal(resolve.mock.callCount(), 0);

    // A name allowed only by "*" is still resolved on the host (poisoned here, so it fails) and never reaches the proxy.
    assert.equal(await connectEgress(sockets, 'other.test'), 502);
    assert.equal((await unixHttp(egress, 'http://other.test/')).status, 502);
    assert.equal(resolve.mock.callCount(), 2);
    assert.equal(seen.length, 3);

    // Removing the listed entry closes its proxy tunnel even with the option still on, as "*" alone no longer
    // qualifies; the name then goes through the host resolver.
    assert.equal((await updateSandboxProfile(root, 'test',
      { network: { allowDomains: ['*', '*.example.net'], proxyResolve: true } })).status, 200);
    await closed;
    assert.equal(await connectEgress(sockets, 'api.example.org'), 502);
    assert.equal(resolve.mock.callCount(), 3);

    // Turning the option off sends listed names through the host resolver again.
    assert.equal((await updateSandboxProfile(root, 'test', { network: { allowDomains: ['*', '*.example.net'] } })).status, 200);
    assert.equal(await connectEgress(sockets, 'cdn.example.net'), 502);
    assert.equal(resolve.mock.callCount(), 4);
    assert.equal(seen.length, 3);
  } finally {
    socket?.destroy();
    await gateway.close();
  }
});

test('plain HTTP through a configured upstream proxy reaches the checked public address', { timeout: 5000 }, async t => {
  const { root, sockets, record, running, admin } = await runFixture(t);
  const seen = [];
  const tunnels = new Set();
  const origin = http.createServer((req, res) => res.end('origin ' + req.headers.host + req.url));
  const proxyServer = http.createServer();
  proxyServer.on('connect', (request, socket) => {
    seen.push(request.url);
    tunnels.add(socket);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    origin.emit('connection', socket);
  });
  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening', { signal: t.signal });
  t.after(() => new Promise(resolve => { for (const socket of tunnels) socket.destroy(); proxyServer.close(resolve); }));
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }), resolve: async () => ['9.9.9.9'],
    ...sameUpstream(proxyServer),
  });
  try {
    assert.equal((await admin('register', { id: record.id })).status, 200);
    running();
    const response = await unixHttp(path.join(sockets, 'egress.sock'), 'http://example.org/path?q=1');
    assert.equal(response.status, 200);
    assert.equal(response.body, 'origin example.org/path?q=1');
    assert.deepEqual(seen, ['9.9.9.9:80']);
  } finally {
    await gateway.close();
  }
});

test('public addresses configured on a host interface are rejected in both families', async () => {
  const interfaces = () => ({ eth0: [{ address: '9.9.9.9' }, { address: '2606:4700:0:0::1111' }] });
  assert.equal(isPublicAddress('2606:4700::1111', interfaces), false);
  const v6 = async () => { throw Object.assign(new Error('No IPv6'), { code: 'ENODATA' }); };
  await assert.rejects(resolvePublicAddresses('example.org', { v4: async () => ['9.9.9.9'], v6, interfaces }),
    { code: 'NON_PUBLIC_ADDRESS' });
});

test('plain HTTP uses the same pinned IP and returns redirects without following them', { timeout: 5000 }, async t => {
  const { root, sockets, record, admin, running } = await runFixture(t);
  const seen = [];
  const destination = http.createServer((req, res) => {
    seen.push([req.url, req.headers.host, req.headers['proxy-authorization']]);
    res.writeHead(302, { Location: 'http://other.example/redirect' });
    res.end('redirect');
  });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async domain => { assert.equal(domain, 'example.org'); return ['9.9.9.9']; },
    dial: async (address, port) => {
      assert.equal(address, '9.9.9.9');
      assert.equal(port, 80);
      const socket = createConnection(destination.address().port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  });
  t.after(async () => { await gateway.close(); destination.close(); });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const res = await unixHttp(path.join(sockets, 'egress.sock'), 'http://example.org/path?q=1',
    { headers: { 'Proxy-Authorization': 'local credentials' } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, 'http://other.example/redirect');
  assert.deepEqual(seen, [['/path?q=1', 'example.org', undefined]]);
});

test('recovery retains uncertain records and active upgrades and removes verified leftovers', async t => {
  const { root, record } = await runFixture(t);
  const upgrades = path.join(root, 'sandbox/upgrades');
  await mkdir(upgrades);
  const protectedFile = path.join(upgrades, 'protected.json');
  await writeFile(protectedFile, 'unchanged');
  const admitted = id => ({ ...record, id, socketDir: prepareSandboxSocketDir(root, id) });
  const running = id => ({
    ...admitted(id), state: 'running', childPid: 2, childPidStartTime: '1', innerPid: 3, innerPidStartTime: '1',
  });
  const records = [
    { ...running('live'), state: 'running' },
    admitted('live-admitted'), admitted('dead-admitted'),
    { ...admitted('failed'), state: 'failed' }, { ...admitted('old-boot'), bootId: 'old' },
    running('dead'), running('bound'), { ...running('upgrade'), target: 'component:protected' },
  ];
  for (const row of records) writeSandboxRun(root, row, { create: true });
  for (const file of ['exec.sock', '.ex.sock']) {
    const socket = createServer();
    const socketPath = path.join(root, 'sandbox/sockets/dead', file);
    await listen(socket, socketPath + '-temporary');
    // Closing a Unix listener unlinks its original pathname.
    const { rename } = await import('node:fs/promises');
    await rename(socketPath + '-temporary', socketPath);
    await new Promise(resolve => socket.close(resolve));
  }
  const recovered = [];
  await recoverSandboxRuns({
    root,
    boot: async () => 'test',
    bindings: async directory => directory.endsWith('/bound'),
    verify: async ({ id, state, bootId }) => ({
      status: id.startsWith('live') ? 'live' : state === 'admitted' && bootId === 'test' ? 'unverifiable' : 'exited',
      runner: id.startsWith('live') ? 'verified' : 'exited',
    }),
    register: async id => recovered.push(id),
  });
  assert.deepEqual(recovered.sort(), ['live', 'live-admitted']);
  for (const row of records) {
    const file = path.join(root, 'sandbox/run', row.id + '.json');
    if (['dead', 'old-boot'].includes(row.id)) {
      await assert.rejects(lstat(file), { code: 'ENOENT' });
      await assert.rejects(lstat(row.socketDir), { code: 'ENOENT' });
    } else assert.equal((await lstat(file)).isFile(), true, row.id);
  }
  assert.equal(await readFile(protectedFile, 'utf8'), 'unchanged');
});

test('chunked host RPC above one MiB returns a 413', { timeout: 5000 }, async t => {
  const root = await fixture(t);
  const file = path.join(root, 'host.sock');
  const host = guardHostRpc();
  const listener = makeServer((req, res) => host('test', req, res));
  await listen(listener.server, file);
  t.after(listener.close);
  const response = await unixHttp(file, '/c4/send', { method: 'POST',
    chunks: [Buffer.alloc(512 * 1024), Buffer.alloc(512 * 1024 + 1)] });
  assert.equal(response.status, 413);
  assert.equal(JSON.parse(response.body).code, 'SANDBOX_RPC_BODY_TOO_LARGE');
});

test('per-source connection budget rejects connection 257 with an HTTP 429', { timeout: 5000 }, async t => {
  const { root, sockets, record, admin, running } = await runFixture(t);
  const gateway = await startSandboxGateway({ root, verify: async () => ({ status: 'live', runner: 'verified' }) });
  const clients = [];
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    await gateway.close();
  });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const file = path.join(sockets, 'egress.sock');
  for (let n = 0; n < 256; n += 1) {
    const socket = createConnection(file);
    clients.push(socket);
    await once(socket, 'connect');
  }
  assert.equal((await unixHttp(file, 'http://example.org/')).status, 429);
});

test('host RPC permits eight active jobs and sixteen queued jobs per source', { timeout: 5000 }, async t => {
  const root = await fixture(t);
  const file = path.join(root, 'host.sock');
  const gate = deferred();
  const limited = deferred();
  let started = 0;
  const routes = new Map([['/c4/send', () => ({})]]);
  const host = guardHostRpc({ routes, run: async () => { started += 1; await gate.promise; } });
  const listener = makeServer((req, res) => host('test', req, res));
  await listen(listener.server, file);
  t.after(() => { gate.resolve(); return listener.close(); });
  const requests = Array.from({ length: 25 }, () =>
    unixHttp(file, '/c4/send', { method: 'POST', chunks: ['{}'] }).then(reply => {
      if (reply.status === 429) limited.resolve();
      return reply;
    }));
  await limited.promise;
  assert.equal(started, 8);
  gate.resolve();
  const replies = await Promise.all(requests);
  assert.equal(replies.filter(reply => reply.status === 429).length, 1);
  assert.equal(replies.filter(reply => reply.status === 200).length, 24);
});

test('sandbox CLI reads status, profiles and denials and applies profile and gateway operations', async t => {
  const { root, record, profile, save } = await runFixture(t);
  const grants = [{ action: 'schedules.read', scope: { channel: '*' } }];
  await save({ ...profile, dashboardApi: grants });
  writeSandboxRun(root, { ...record, bootId: readBootId() });
  const gateway = await startSandboxGateway({ root, verify: async () => ({ status: 'live', runner: 'verified' }) });
  t.after(gateway.close);
  const log = t.mock.method(console, 'log', () => {});
  await mkdir(path.join(root, '.zylos'));
  const skillDir = path.join(root, 'test-skill');
  await mkdir(skillDir);
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: test\n---\n');
  await writeFile(path.join(root, '.zylos/components.json'), JSON.stringify({ test: { skillDir } }));
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  process.exitCode = 0;
  const restart = root => restartSandboxGateway(root, { runPm2: async (command, args) => {
    assert.equal(command, 'pm2');
    if (args[0] !== 'save') assert.deepEqual(args.slice(2), ['--only', 'sandbox-gateway', '--update-env']);
  } });
  const run = async (...args) => {
    await sandboxCommand(args, { root, restart });
    return JSON.parse(log.mock.calls.at(-1).arguments[0]);
  };
  assert.equal((await run('status')).gateway.status, 200);
  assert.equal((await run('profile', 'test')).enabled, true);
  assert.deepEqual((await run('denied')).entries, []);
  for (const [command, ...args] of [['auto-upgrade', 'test', 'on'], ['auto-upgrade', 'test', 'off'],
    ['disable', 'test']]) {
    const result = await run(command, ...args);
    assert.equal(result.status, 200);
    if (command === 'disable') {
      assert.equal(process.exitCode, 0);
      assert.equal(Object.hasOwn(result, 'commandEntryError'), false);
    }
    const saved = await run('profile', 'test');
    assert.equal(saved.enabled, command !== 'disable');
    assert.equal(saved.autoUpgrade, args[1] === 'on');
    assert.deepEqual(saved.dashboardApi, grants, command);
  }
  assert.equal((await run('reload', 'test')).sources[0].source, 'component:test');
  assert.equal((await run('reload')).status, 200);
  assert.equal((await run('gateway', 'restart')).status, 200);
  assert.deepEqual(await reloadSandboxGateway(root, 'invalid'), { status: 400, error: 'INVALID_SANDBOX_SOURCE' });
});

test('sandbox CLI reports when the component is already running in the requested mode', async t => {
  const root = await fixture(t);
  const { record } = await profileToggleFixture(t, root);
  writeSandboxRun(root, { ...record, bootId: readBootId() });
  const gateway = await startSandboxGateway({ root, verify: async () => ({ status: 'live', runner: 'verified' }) });
  t.after(gateway.close);

  // Keep the child in the runner-owned environment and pass the short socket root to the CLI.
  const pm2 = path.join(root, 'pm2-mock', 'pm2');
  await mkdir(path.dirname(pm2));
  await writeFile(pm2, '#!/bin/sh\ncase "$1" in\n  jlist) cat "$(dirname "$0")/../pm2-list.json";;\n  delete|start|save) exit 0;;\n  *) exit 1;;\nesac\n',
    { mode: 0o700 });
  await mkdir(path.join(root, 'pm2'));
  await writeFile(path.join(root, 'pm2/ecosystem.config.cjs'), '');
  const module = new URL('../../commands/sandbox.js', import.meta.url).href;
  const run = async (action, row) => {
    await writeFile(path.join(root, 'pm2-list.json'), JSON.stringify([row]));
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      `import { sandboxCommand } from ${JSON.stringify(module)}; await sandboxCommand([process.argv[1], 'test'], { root: process.argv[2] });`, action, root],
    { env: { ...process.env, PATH: path.dirname(pm2) + path.delimiter + process.env.PATH }, timeout: 5000 });
    return JSON.parse(stdout);
  };

  assert.equal((await run('enable', sandboxServiceRow(root))).reply,
    'Component is already running in the sandbox. It was not restarted.');
  const switched = await run('disable', sandboxServiceRow(root));
  assert.equal(switched.status, 200);
  assert.equal(Object.hasOwn(switched, 'reply'), false);
  assert.equal((await run('disable', hostServiceRow())).reply,
    'Component is already running on Host. It was not restarted.');
});

test('sandbox network-errors CLI returns empty or stored diagnostics', async t => {
  const root = await fixture(t);
  const log = t.mock.method(console, 'log', () => {});
  const run = async () => {
    await sandboxCommand(['network-errors'], { root });
    return JSON.parse(log.mock.calls.at(-1).arguments[0]);
  };
  assert.deepEqual(await run(), { schemaVersion: 1, entries: [] });
  const diagnostics = { schemaVersion: 1, entries: [{ target: 'example.org', errorCode: 'ETIMEOUT', count: 2 }] };
  await mkdir(path.join(root, 'sandbox'));
  await writeFile(path.join(root, 'sandbox/network-errors.json'), JSON.stringify(diagnostics));
  assert.deepEqual(await run(), diagnostics);
});

test('sandbox grant CLI reloads a permitted domain and rejects fixed or unsupported requests', async t => {
  const { root, profile, save, sockets, record, running, admin } = await runFixture(t);
  await mkdir(path.join(root, '.zylos'));
  await writeFile(path.join(root, '.zylos/components.json'), '{"test":{},"no-profile":{}}');
  const row = { source: 'component:test', action: 'network.connect', target: 'api.example.org',
    reasonCode: 'PERMISSION_DENIED', grantable: true, lastSeen: new Date().toISOString() };
  const fixtures = [
    { ...row, id: '0000000000000001' },
    { ...row, id: '0000000000000002', target: '127.0.0.1', reasonCode: 'NON_PUBLIC_ADDRESS', grantable: false },
    { ...row, id: '0000000000000003', target: 'blocked.example.org', reasonCode: 'STAGING_NOT_ALLOWED', grantable: false },
    { ...row, id: '0000000000000004', action: 'component.upgrade', target: 'upgrade', reasonCode: 'RPC_NOT_ALLOWED' },
    { ...row, id: '0000000000000005', source: 'component:unknown' },
    { ...row, id: '0000000000000006', source: 'component:no-profile' },
    { ...row, id: '0000000000000007', action: 'unsupported' },
  ];
  await writeFile(path.join(root, 'sandbox/denied.json'), JSON.stringify({ schemaVersion: 1, entries: fixtures }));
  await save(profile);
  const resolved = [];
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async domain => { resolved.push(domain); return ['9.9.9.9']; },
    dial: async () => { throw new Error('Injected dial failure'); },
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const log = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const file = path.join(root, 'sandbox/profiles/components/test.json');
  const before = await readFile(file, 'utf8');
  for (const [id, error] of [
    [fixtures[1].id, /not_grantable/], [fixtures[2].id, /not_grantable/],
    [fixtures[3].id, /grant_unsupported:.*zylos sandbox auto-upgrade test on/],
    [fixtures[4].id, /unknown_component/], [fixtures[5].id, /no_profile/],
    [fixtures[6].id, /grant_unsupported/], ['missing', /denied_entry_not_found/],
  ]) {
    process.exitCode = 0;
    await sandboxCommand(['grant', id], { root });
    assert.equal(process.exitCode, 1);
    assert.match(errors.mock.calls.at(-1).arguments[0], error);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(log.mock.callCount(), 0);
  }
  assert.equal(await connectEgress(sockets, row.target), 403);
  assert.deepEqual(resolved, []);
  process.exitCode = 0;
  await sandboxCommand(['grant', fixtures[0].id], { root });
  assert.equal(process.exitCode, 0);
  const result = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.granted, { id: fixtures[0].id, field: 'network.allowDomains', value: row.target, sensitive: false });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).network.allowDomains, ['example.org', row.target]);
  assert.equal(await connectEgress(sockets, row.target), 502);
  assert.deepEqual(resolved, [row.target]);
});

test('sandbox CLI checks partial approval support before sending decline options', async t => {
  const root = await fixture(t);
  await mkdir(path.join(root, 'sandbox'));
  const calls = [];
  let approval = { grants: {} };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push([request.url, JSON.parse(body)]);
    const isStatus = request.url === '/admin/upgrade/status';
    response.writeHead(isStatus ? 200 : 202);
    response.end(JSON.stringify(isStatus ? { phase: 'awaiting_approval', approval } : { phase: 'installing' }));
  });
  await listen(server, path.join(root, 'sandbox/admin.sock'));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const error = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const approve = (...flags) => sandboxCommand(['upgrade-approve', 'test', 'op', ...flags], { root });
  const statusCall = ['/admin/upgrade/status', { name: 'test' }];
  const approveCall = ['/admin/upgrade/approve', { name: 'test', opId: 'op' }];
  const decline = ['env:DROP_ENV', 'domain:*'];
  const flags = decline.flatMap(id => ['--decline', id]);

  await approve(...flags);
  assert.equal(process.exitCode, 1);
  assert.match(error.mock.calls[0].arguments[0], /zylos sandbox gateway restart/);
  assert.deepEqual(calls.splice(0), [statusCall]);
  process.exitCode = previousExitCode;

  await approve();
  assert.deepEqual(calls.splice(0), [approveCall]);

  approval = { items: decline.map(id => ({ id })) };
  await approve(...flags);
  assert.equal(process.exitCode, previousExitCode);
  assert.deepEqual(calls.splice(0), [statusCall, [approveCall[0], { ...approveCall[1], decline }]]);

  await approve('--decline');
  assert.equal(process.exitCode, 1);
  assert.deepEqual(calls, []);
});

function hostServiceRow(status = 'online', name = 'zylos-test') {
  return { name, pm2_env: { status, ZYLOS_COMPONENT: 'test' } };
}

function sandboxServiceRow(root, overrides = {}) {
  return {
    name: 'zylos-test',
    pm2_env: {
      status: 'online',
      exec_interpreter: 'none',
      args: ['--disable-sigusr1', path.join(root, 'cli/lib/sandbox/runner.js'),
        JSON.stringify({ root, name: 'test', role: 'service', ...overrides })],
    },
  };
}

async function profileToggleFixture(t, testRoot) {
  const fixture = await runFixture(t, testRoot);
  const { root } = fixture;
  const skillDir = path.join(root, 'test-skill');
  await mkdir(skillDir);
  await mkdir(path.join(root, '.zylos'));
  await writeFile(path.join(root, '.zylos/components.json'), JSON.stringify({ test: { skillDir } }));
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: test\nlifecycle:\n  service:\n    entry: service.js\n---\n');
  const profilePath = path.join(root, 'sandbox/profiles/components/test.json');
  const calls = [];
  const update = (changes, rows, options = {}) => updateSandboxProfile(root, 'test', changes, {
    ensure: async () => { calls.push('ensure'); },
    needed: async () => false,
    health: async () => ({ status: 200 }),
    reload: async () => { calls.push('reload'); return { status: 200, ok: true }; },
    reconcile: async () => { calls.push('caddy'); return { success: true }; },
    stopIfIdle: async () => { calls.push('stop'); },
    pm2: {
      readPm2List: () => rows,
      restartFromEcosystem(services, { replace, save }) {
        assert.deepEqual(services, ['zylos-test']);
        assert.equal(replace, true);
        assert.equal(save, true);
        calls.push('delete/start');
      },
    },
    ...options,
  });
  return { ...fixture, profilePath, calls, update };
}

test('sandbox disable skips restarting a component already running on Host', async t => {
  const { profile, save, calls, update } = await profileToggleFixture(t);
  await save({ ...profile, enabled: false });
  const result = await update({ enabled: false }, [hostServiceRow()]);
  assert.deepEqual(calls, ['reload', 'caddy', 'stop']);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox enable skips restarting a component already running in the sandbox', async t => {
  const { root, calls, update } = await profileToggleFixture(t);
  const result = await update({ enabled: true }, [sandboxServiceRow(root)]);
  assert.deepEqual(calls, ['ensure', 'reload', 'caddy']);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox enable recognizes the sandbox service through a symlinked root', async t => {
  const { root, calls, update } = await profileToggleFixture(t);
  const alias = path.join(root, 'alias');
  await symlink(root, alias);
  const row = sandboxServiceRow(root, { root: alias });
  const result = await update({ enabled: true }, [row]);
  assert.deepEqual(calls, ['ensure', 'reload', 'caddy']);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox disable restarts an online sandbox service after a failed reload', async t => {
  const { root, profilePath, calls, update } = await profileToggleFixture(t);
  const rows = [sandboxServiceRow(root)];
  const changes = { enabled: false };
  const failed = await update(changes, rows, {
    reload: async () => { calls.push('reload'); return { status: 503, ok: false }; },
  });
  assert.equal(failed.status, 503);
  assert.deepEqual(calls.splice(0), ['reload', 'caddy']);
  assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).enabled, false);
  const retried = await update(changes, rows);
  assert.equal(retried.status, 200);
  assert.equal(retried.alreadyInMode, undefined);
  assert.deepEqual(calls, ['reload', 'caddy', 'delete/start', 'stop']);
});

test('sandbox disable restarts when PM2 service ownership is ambiguous', async t => {
  const { root, profile, save, calls, update } = await profileToggleFixture(t);
  await save({ ...profile, enabled: false });
  const malformed = sandboxServiceRow(root);
  malformed.pm2_env.args[2] = '{';
  const cases = [
    ['another root', [sandboxServiceRow(root, { root: path.join(root, 'other') })]],
    ['upgrade operation', [sandboxServiceRow(root, { opId: 'upgrade-1' })]],
    ['another component', [sandboxServiceRow(root, { name: 'other' })]],
    ['malformed runner arguments', [malformed]],
    ['duplicate rows', [hostServiceRow(), hostServiceRow('stopped')]],
  ];
  for (const [label, rows] of cases) {
    const result = await update({ enabled: false }, rows);
    assert.equal(result.alreadyInMode, undefined, label);
    assert.deepEqual(calls.splice(0), ['reload', 'caddy', 'delete/start', 'stop'], label);
  }
});

test('sandbox disable without a profile leaves an online Host component alone', async t => {
  const { profilePath, calls, update } = await profileToggleFixture(t);
  await rm(profilePath);
  await assert.rejects(lstat(profilePath), { code: 'ENOENT' });
  const result = await update({ enabled: false }, [hostServiceRow()]);
  await assert.rejects(lstat(profilePath), { code: 'ENOENT' });
  assert.deepEqual(calls, []);
  assert.equal(result.profile.enabled, false);
  assert.equal(result.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox disable without a profile leaves an offline component alone', async t => {
  const { profilePath, calls, update } = await profileToggleFixture(t);
  await rm(profilePath);
  const result = await update({ enabled: false }, [hostServiceRow('stopped')]);
  await assert.rejects(lstat(profilePath), { code: 'ENOENT' });
  assert.deepEqual(calls, []);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox disable without a profile recovers an online sandbox service', async t => {
  const { root, profilePath, calls, update } = await profileToggleFixture(t);
  await rm(profilePath);
  const result = await update({ enabled: false }, [sandboxServiceRow(root)]);
  assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).enabled, false);
  assert.deepEqual(calls, ['reload', 'caddy', 'delete/start', 'stop']);
  assert.equal(result.alreadyInMode, undefined);
});

test('sandbox disable without a profile restarts a service with ambiguous PM2 ownership', async t => {
  const { root, profilePath, calls, update } = await profileToggleFixture(t);
  await rm(profilePath);
  await assert.rejects(lstat(profilePath), { code: 'ENOENT' });
  const result = await update({ enabled: false }, [sandboxServiceRow(root), hostServiceRow('stopped')]);
  assert.equal(result.status, 200);
  assert.equal(result.alreadyInMode, undefined);
  assert.equal(JSON.parse(await readFile(profilePath, 'utf8')).enabled, false);
  assert.deepEqual(calls, ['reload', 'caddy', 'delete/start', 'stop']);
});

test('sandbox auto-upgrade still creates a missing profile', async t => {
  const { profilePath, calls, update } = await profileToggleFixture(t);
  for (const autoUpgrade of [true, false]) {
    await rm(profilePath);
    await update({ autoUpgrade }, [hostServiceRow()]);
    const saved = JSON.parse(await readFile(profilePath, 'utf8'));
    assert.equal(saved.enabled, false);
    assert.equal(saved.autoUpgrade, autoUpgrade);
    assert.deepEqual(calls.splice(0), ['reload']);
  }
});

test('sandbox disable skips reload when the gateway is idle and unhealthy', async t => {
  const { profile, save, calls, update } = await profileToggleFixture(t);
  await save({ ...profile, enabled: false });
  const result = await update({ enabled: false }, [hostServiceRow()], {
    health: async () => ({ status: 503 }),
  });
  assert.deepEqual(calls, ['caddy', 'stop']);
  assert.equal(result.status, 200);
  assert.equal(result.alreadyInMode, true);
});

test('sandbox toggles replace and save only online component services after reload', async t => {
  const { shellTool } = await import('../../../skills/comm-bridge/scripts/tool-paths.js');
  const command = shellTool('pm2');
  const { root, profile, save } = await runFixture(t);
  await save({ ...profile, enabled: false });
  const skillDir = path.join(root, 'test-skill');
  const ecosystemPath = path.join(root, 'pm2/ecosystem.config.cjs');
  const profilePath = path.join(root, 'sandbox/profiles/components/test.json');
  await mkdir(skillDir);
  await mkdir(path.join(root, '.zylos'));
  await writeFile(path.join(root, '.zylos/components.json'), JSON.stringify({ test: { skillDir } }));

  const cases = [
    { changes: { enabled: true }, status: 'online', named: true, replace: true },
    { changes: { enabled: false }, status: 'online', replace: true },
    { changes: { enabled: true }, status: 'stopped' },
    { changes: { enabled: false } },
    { changes: { enabled: true }, status: 'online', declaration: false },
    { changes: { enabled: false }, status: 'online', reloadStatus: 503 },
    { changes: { autoUpgrade: true }, status: 'online' },
    { changes: { autoUpgrade: false }, status: 'online' },
  ];
  for (const { changes, status, named, replace, declaration = true, reloadStatus = 200 } of cases) {
    const serviceName = named ? 'custom-service' : 'zylos-test';
    const service = declaration ? 'lifecycle:\n  service:\n    entry: service.js\n' : '';
    await writeFile(path.join(skillDir, 'SKILL.md'),
      '---\nname: test\n' + service + (named ? '    name: custom-service\n' : '') + '---\n');
    const calls = [];
    const pm2 = createPm2Helpers({
      exists: file => file === ecosystemPath,
      exec(command) {
        calls.push(command);
        return JSON.stringify(status ? [changes.enabled === false && status === 'online'
          ? sandboxServiceRow(root)
          : hostServiceRow(status, serviceName)] : []);
      },
    });
    const result = await updateSandboxProfile(root, 'test', changes, {
      pm2,
      ensure: async () => {},
      health: async () => ({ status: 200 }),
      stopIfIdle: async () => false,
      async reconcile(target, name) {
        assert.equal(target, root);
        assert.equal(name, 'test');
        calls.push('caddy');
        return { success: true, action: 'updated' };
      },
      async reload(target, source) {
        assert.equal(target, root);
        assert.equal(source, 'component:test');
        const saved = JSON.parse(await readFile(profilePath, 'utf8'));
        for (const [key, value] of Object.entries(changes)) assert.equal(saved[key], value);
        calls.push('reload');
        return { status: reloadStatus };
      },
    });
    const expected = ['reload'];
    if (Object.hasOwn(changes, 'enabled')) expected.push('caddy');
    if (declaration && reloadStatus === 200 && Object.hasOwn(changes, 'enabled')) {
      expected.push('pm2 jlist 2>/dev/null');
    }
    if (replace) {
      expected.push(
        `pm2 delete "${serviceName}" 2>/dev/null`,
        `pm2 start "${ecosystemPath}" --only "${serviceName}" --update-env 2>/dev/null`,
        'pm2 jlist 2>/dev/null',
        'pm2 save 2>/dev/null',
      );
    }
    assert.equal(result.status, reloadStatus);
    assert.deepEqual(calls, expected.map(line => line.replace(/^pm2 /, () => command + ' ')), JSON.stringify(changes));
  }
});

test('disabling a sandbox retains the gateway when the online component cannot restart', async t => {
  const { root } = await runFixture(t);
  const skillDir = path.join(root, 'test-skill');
  await mkdir(skillDir);
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: test\nlifecycle:\n  service:\n    entry: service.js\n---\n');
  await mkdir(path.join(root, '.zylos'));
  await writeFile(path.join(root, '.zylos/components.json'), JSON.stringify({ test: { skillDir } }));
  const calls = [];
  await assert.rejects(updateSandboxProfile(root, 'test', { enabled: false }, {
    health: async () => ({ status: 200 }),
    reload: async () => { calls.push('reload'); return { status: 200 }; },
    pm2: {
      readPm2List: () => [sandboxServiceRow(root)],
      restartFromEcosystem() { calls.push('restart'); throw new Error('PM2 restart failed'); },
    },
    stopIfIdle: async () => { calls.push('stop'); },
  }), /PM2 restart failed/);
  assert.deepEqual(calls, ['reload', 'restart']);
});

test('reload preserves allowed in-flight work, suspends on invalid policy, and recovers on retry', { timeout: 5000 }, async t => {
  const { root, sockets, profile, record, admin, running, save } = await runFixture(t);
  const destination = createServer();
  destination.on('connection', socket => socket.on('data', chunk => socket.write(chunk)));
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  const pending = deferred();
  const dns = deferred();
  const blocked = deferred();
  const secondDns = deferred();
  let queries = 0;
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => {
      if (++queries === 1) { pending.resolve(); return dns.promise; }
      if (queries === 2) { blocked.resolve(); return secondDns.promise; }
      return ['9.9.9.9'];
    },
    dial: async () => {
      const socket = createConnection(destination.address().port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  });
  t.after(async () => { dns.resolve([]); secondDns.resolve([]); await gateway.close(); destination.close(); });
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  async function connect() {
    const socket = createConnection(path.join(sockets, 'egress.sock'));
    await once(socket, 'connect');
    socket.write('CONNECT example.org:443 HTTP/1.1\r\nHost: example.org\r\n\r\n');
    return socket;
  }
  const active = await connect();
  const activeHeaders = once(active, 'data');
  await pending.promise;
  await save({ ...profile, network: { allowDomains: ['example.org', 'new.example.org'] } });
  assert.equal((await reloadSandboxGateway(root, 'component:test')).status, 200);
  dns.resolve(['9.9.9.9']);
  assert.match(String((await activeHeaders)[0]), /200 Connection Established/);

  const inFlight = await connect();
  const closed = [once(active, 'close'), once(inFlight, 'close')];
  await blocked.promise;
  await writeFile(path.join(root, 'sandbox/profiles/components/test.json'), '{');
  assert.equal((await reloadSandboxGateway(root, 'component:test')).reason, 'GATEWAY_APPLY_FAILED');
  secondDns.resolve(['9.9.9.9']);
  await Promise.all(closed);
  assert.equal((await unixHttp(path.join(sockets, 'egress.sock'), 'http://example.org/')).status, 403);
  await save(profile);
  assert.equal((await reloadSandboxGateway(root, 'component:test')).sources[0].suspended, false);
  const repaired = await connect();
  assert.match(String((await once(repaired, 'data'))[0]), /200 Connection Established/);
  repaired.destroy();
});

test('run sockets reject foreign identity, unapproved control and mixed group lists', { timeout: 5000 }, async t => {
  const root = await mkdtemp('/tmp/zg-');
  const ownsGroup = async (component, group) => component === 'test' && group === 'mapped:own';
  const commands = [];
  let fixtureData;
  try {
    fixtureData = await runFixture(t, root);
    const gateway = await startSandboxGateway({
      root, ownsGroup, hostRoutes: c4HostRoutes(root, {
        controlTarget: async (component, group) => {
          if (component === 'test' && ['mapped:hosted', 'mapped:hosted-other'].includes(group)) {
            return { sessionGroup: 'origin', hostedSource: group };
          }
          return await ownsGroup(component, group) ? { sessionGroup: group } : null;
        },
      }),
      verify: async () => ({ status: 'live', runner: 'verified' }),
      runHostChild: async spec => { commands.push(spec); return { exitCode: 0 }; },
      dashboard: ({ res }) => res.end('ok'),
    });
    t.after(async () => {
      await gateway.close();
      const { entries } = JSON.parse(await readFile(path.join(root, 'sandbox/denied.json'), 'utf8'));
      const denial = entries.find(row => row.target === 'GET /api/groups/counts');
      assert.equal(denial?.grantable, true);
      assert.equal(denial.reasonCode, 'API_NOT_ALLOWED');
      for (const [action, reasonCode, target] of [
        ['c4.send', 'CROSS_CHANNEL_FORBIDDEN', 'c4.send'],
        ['c4.control', 'CROSS_CHANNEL_FORBIDDEN', 'c4.control'],
        ['c4.control', 'CONTROL_ACTION_FORBIDDEN', 'c4.control'],
        ['c4.send', 'RPC_NOT_ALLOWED', 'test'],
      ]) {
        const row = entries.find(item => item.action === action && item.reasonCode === reasonCode && item.target === target);
        assert.equal(row?.grantable, false, `${action} ${reasonCode}`);
      }
    });
  } finally {
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const { sockets, save, profile, record, running, admin } = fixtureData;

  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const rpc = (action, data) => unixHttp(path.join(sockets, 'host.sock'), '/c4/' + action,
    { method: 'POST', chunks: [JSON.stringify(data)] });
  const control = (group, content, extra = {}) => rpc('control', { action: 'enqueue', group, content, ...extra });
  const deniedOwnControl = await control('mapped:own', 'hello');
  assert.equal(deniedOwnControl.status, 403);
  assert.equal(JSON.parse(deniedOwnControl.body).code, 'SANDBOX_PERMISSION_DENIED');
  const deniedOwnSend = await rpc('send', { args: ['test', '--stdin'], content: 'hello' });
  assert.equal(deniedOwnSend.status, 403);
  assert.equal(JSON.parse(deniedOwnSend.body).code, 'SANDBOX_PERMISSION_DENIED');
  for (const group of ['mapped:hosted', 'mapped:hosted-other']) {
    const refused = await control(group, 'hello');
    assert.equal(refused.status, 403);
    assert.equal(JSON.parse(refused.body).code, 'CROSS_CHANNEL_FORBIDDEN');
  }
  const deniedFile = path.join(root, 'sandbox/denied.json');
  const persisted = async () => {
    try { return JSON.parse(await readFile(deniedFile, 'utf8')).entries; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const hostedRows = rows => rows.filter(row => row.action === 'c4.control' && row.target.startsWith('mapped:hosted'));
  const deadline = Date.now() + 3000;
  let before = await persisted();
  while (hostedRows(before).length < 2 && Date.now() < deadline) {
    await delay(25);
    before = await persisted();
  }
  assert.deepEqual(hostedRows(before).map(row => [row.target, row.grantable, row.reasonCode]).sort(), [
    ['mapped:hosted', true, 'CROSS_CHANNEL_FORBIDDEN'],
    ['mapped:hosted-other', true, 'CROSS_CHANNEL_FORBIDDEN'],
  ]);
  assert.equal(before.find(row => row.action === 'c4.control' && row.target === 'enqueue' &&
    row.reasonCode === 'RPC_NOT_ALLOWED')?.grantable, true);
  await save({ ...profile, control: { allowActions: [], hostedTargets: ['mapped:hosted'] } });
  assert.equal((await reloadSandboxGateway(root, 'component:test')).sources[0].suspended, false);
  const entries = await persisted();
  assert.equal(entries.find(row => row.action === 'c4.control' && row.target === 'mapped:hosted'), undefined);
  const remaining = entries.find(row => row.action === 'c4.control' && row.target === 'mapped:hosted-other');
  assert.equal(remaining?.grantable, true);
  assert.equal(remaining.reasonCode, 'CROSS_CHANNEL_FORBIDDEN');
  assert.equal((await control('mapped:hosted', 'hello')).status, 200);
  assert.equal(JSON.parse(commands.pop().input).group, 'mapped:hosted');
  assert.equal((await control('mapped:hosted-other', 'hello')).status, 403);
  assert.equal((await control('mapped:own', 'hello')).status, 403);
  // Own namespace lookups need no profile grant; the worker gets only the canonical host argv.
  for (const [data, status, code] of [
    [{ args: ['session-group', 'other'] }, 403, 'CROSS_CHANNEL_FORBIDDEN'],
    [{ args: ['namespace', 'ensure', 'other', '--json'] }, 403, 'CROSS_CHANNEL_FORBIDDEN'],
    [{ args: ['namespace', 'register', 'test', 'other'] }, 400, 'INVALID_ARGS'],
    [{ args: ['groups', '--match', 'test'] }, 400, 'INVALID_ARGS'],
    [{ args: ['session-group', 'test', '--group', 'dm-1'] }, 400, 'INVALID_ARGS'],
    [{ args: ['namespace', 'get', 'test'], group: 'test:dm-1' }, 400, 'INVALID_ARGS'],
    [{ args: 'session-group test' }, 400, 'INVALID_SANDBOX_RPC'],
  ]) {
    const response = await rpc('db', data);
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(JSON.parse(response.body).code, code, JSON.stringify(data));
  }
  assert.equal(commands.length, 0);
  for (const args of [['namespace', 'get', 'test'], ['namespace', 'ensure', '--json', 'test'],
    ['session-group', '--json', 'test', '--session-group', 'dm-1']]) {
    assert.equal((await rpc('db', { args })).status, 200, args.join(' '));
  }
  assert.deepEqual(commands.splice(0).map(spec => [spec.args.slice(-2), JSON.parse(spec.input)]), [
    [['db', 'test'], { args: ['namespace', 'get', 'test'] }],
    [['db', 'test'], { args: ['namespace', 'ensure', 'test', '--json'] }],
    [['db', 'test'], { args: ['session-group', 'test', '--session-group', 'dm-1', '--json'] }],
  ]);
  await save({
    ...profile, control: { allowActions: ['enqueue'] }, messaging: { outboundChannels: ['test'] },
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'test' } }],
  });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  assert.ok(!(await persisted()).some(row => row.action === 'c4.control' &&
    row.target === 'enqueue' && row.reasonCode === 'RPC_NOT_ALLOWED'));
  const foreignReceive = await rpc('receive', { args: ['--channel', 'other', '--content', 'hello'] });
  assert.equal(foreignReceive.status, 403);
  assert.equal(JSON.parse(foreignReceive.body).code, 'CROSS_CHANNEL_FORBIDDEN');
  const foreignSend = await rpc('send', { args: ['other', '--stdin'], content: 'hello' });
  assert.equal(foreignSend.status, 403);
  assert.equal(JSON.parse(foreignSend.body).code, 'CROSS_CHANNEL_FORBIDDEN');
  for (const [data, reasonCode] of [
    [{ action: 'enqueue', group: 'mapped:own', content: '[KEYSTROKE]Enter' }, 'CONTROL_ACTION_FORBIDDEN'],
    [{ action: 'status', group: 'mapped:own', content: 'hello' }, 'CONTROL_ACTION_FORBIDDEN'],
    [{ action: 'enqueue', group: 'mapped:unknown', content: 'hello' }, 'CROSS_CHANNEL_FORBIDDEN'],
  ]) {
    const refusal = await rpc('control', data);
    assert.equal(refusal.status, 403, JSON.stringify(data));
    assert.equal(JSON.parse(refusal.body).code, reasonCode);
  }
  for (const extra of [{ ackDeadline: 0 }, { ackDeadline: 3601 }, { ackDeadline: 1.5 }, { ackDeadline: '60' },
    { ackDeadline: null }, { noAckSuffix: true, ackDeadline: null }, { noAckSuffix: 'true' }, { noAckSuffix: null }]) {
    const invalid = await control('mapped:own', 'hello', extra);
    assert.equal(invalid.status, 400, JSON.stringify(extra));
    assert.equal(JSON.parse(invalid.body).code, 'INVALID_ARGS');
  }
  const extraKey = await control('mapped:own', 'hello', { priority: 1 });
  assert.equal(extraKey.status, 403);
  assert.equal(JSON.parse(extraKey.body).code, 'CONTROL_ACTION_FORBIDDEN');
  assert.equal(commands.length, 0);
  assert.equal((await control('mapped:own', 'hello')).status, 200);
  assert.equal((await control('mapped:own', 'hello', { noAckSuffix: true })).status, 200);
  assert.equal((await control('mapped:own', 'hello', { ackDeadline: 1 })).status, 200);
  assert.equal((await control('mapped:own', 'hello', { noAckSuffix: true, ackDeadline: 3600 })).status, 200);
  assert.deepEqual(commands.splice(0).map(spec => [spec.args.slice(-2), JSON.parse(spec.input)]), [
    [['control', 'test'], { group: 'mapped:own', content: 'hello', noAckSuffix: false, ackDeadline: null }],
    [['control', 'test'], { group: 'mapped:own', content: 'hello', noAckSuffix: true, ackDeadline: null }],
    [['control', 'test'], { group: 'mapped:own', content: 'hello', noAckSuffix: false, ackDeadline: 1 }],
    [['control', 'test'], { group: 'mapped:own', content: 'hello', noAckSuffix: true, ackDeadline: 3600 }],
  ]);
  assert.equal((await rpc('receive', { args: ['--channel', 'test', '--content', 'hello'] })).status, 200);
  assert.equal((await rpc('send', { args: ['test', '--stdin'], content: 'hello' })).status, 200);
  assert.deepEqual(commands.map(spec => spec.args.slice(-2)), [['receive', 'test'], ['send', 'test']]);
  const dashboard = path.join(sockets, 'dashboard.sock');
  const countsDenied = await unixHttp(dashboard, '/api/groups/counts');
  assert.equal(countsDenied.status, 403);
  assert.equal(JSON.parse(countsDenied.body).code, 'SANDBOX_PERMISSION_DENIED');
  assert.equal((await unixHttp(dashboard, '/api/groups/mapped%3Aown')).status, 200);
  for (const url of ['/api/groups/mapped%3Aunknown', '/api/groups/activity?ids=mapped:own,other:group',
    '/api/groups?groups=mapped:own&groups=other:group']) {
    const response = await unixHttp(dashboard, url);
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).code, 'CROSS_CHANNEL_FORBIDDEN');
  }
});

test('owner notices validate text and deliver to the current host-configured destination', { timeout: 5000 }, async t => {
  const { root, sockets, save, profile, record, admin, running } = await runFixture(t);
  const calls = [];
  const origin = { channel: 'dashboard', endpoint: 'origin' };
  const custom = { channel: 'test-channel', endpoint: 'private-recipient' };
  let alertTarget;
  let responses = [];
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    runHostChild: t.mock.fn(() => { throw new Error('An owner notice must not run a host RPC worker'); }),
    hostRoutes: c4HostRoutes(root, {
      notifyOwner: message => notifyOwner(message, {
        readConfig: () => ({ alert_target: alertTarget }),
        audience: 'user',
        reportUnknown: true,
        sendAlert: (target, text) => {
          calls.push({ target, text });
          const outcome = responses.shift();
          if (outcome === 'timeout') {
            throw Object.assign(new Error('Unconfirmed delivery'), { code: 'OWNER_NOTICE_SEND_UNKNOWN' });
          }
          return outcome !== false;
        },
      }),
    }),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const request = data => unixHttp(path.join(sockets, 'host.sock'), '/c4/owner-notice', {
    method: 'POST', headers: { 'X-Zylos-Sandbox-Channel': 'other' }, chunks: [JSON.stringify(data)],
  });
  const notice = () => request({ text: '  quota exceeded  ' });
  async function checkDelivery(targets, outcomes, code) {
    calls.length = 0;
    responses = [...outcomes];
    const response = await notice();
    assert.equal(response.status, code ? 502 : 200);
    assert.deepEqual(JSON.parse(response.body), code ? { code } : { ok: true });
    assert.deepEqual(calls, targets.map(target => ({
      target, text: 'Component notice from test\nquota exceeded',
    })));
    assert.deepEqual(responses, []);
  }
  for (const setting of [undefined, 'default', 'invalid']) {
    alertTarget = setting;
    await checkDelivery([origin], [true]);
  }
  alertTarget = 'test-channel:private-recipient';
  await checkDelivery([custom], [true]);
  await checkDelivery([custom, origin], [false, true]);
  await checkDelivery([custom], ['timeout'], 'OWNER_NOTICE_SEND_UNKNOWN');
  await checkDelivery([custom, origin], [false, false], 'OWNER_NOTICE_SEND_FAILED');
  await checkDelivery([custom, origin], [false, 'timeout'], 'OWNER_NOTICE_SEND_UNKNOWN');
  alertTarget = 'dashboard:origin';
  await checkDelivery([origin], [false], 'OWNER_NOTICE_SEND_FAILED');

  calls.length = 0;
  for (const payload of [{}, { text: 1 }, { text: '  \n' }, { text: 'has\0NUL' },
    { text: 'hello', endpoint: 'other' }, { text: '  [C4-JSON]\n{}' },
    { text: '[C4-JSON]\nbroken' }]) {
    assert.equal((await request(payload)).status, 400);
  }
  assert.equal((await request({ text: 'x'.repeat(1024 * 1024) })).status, 413);
  assert.deepEqual(calls, []);

  await save({ ...profile, enabled: false });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  const denied = await notice();
  assert.equal(denied.status, 403);
  assert.deepEqual(calls, []);
  await gateway.close();
  const entries = await readFile(path.join(root, 'sandbox/denied.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{"entries":[]}';
  });
  assert.deepEqual(JSON.parse(entries).entries, []);
});

test('host upgrade requests honor opt-in, component identity, and duplicate admission', { timeout: 5000 }, async t => {
  const { root, sockets, save, profile, record, admin, running } = await runFixture(t);
  let requests = 0;
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    hostRoutes: c4HostRoutes(root, {
      requestUpgrade(component, options) {
        assert.equal(component, 'test');
        assert.deepEqual(options, { automatic: true });
        if (requests++) throw Object.assign(new Error('Duplicate upgrade'), { code: 'UPGRADE_IN_PROGRESS', status: 409 });
        return { phase: 'preparing' };
      },
    }),
  });
  t.after(gateway.close);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  running();
  const request = data => unixHttp(path.join(sockets, 'host.sock'), '/component/upgrade-request', {
    method: 'POST', chunks: [JSON.stringify(data)],
  });
  const disabled = await request({});
  assert.equal(disabled.status, 403);
  assert.equal(JSON.parse(disabled.body).code, 'AUTO_UPGRADE_DISABLED');
  assert.equal(requests, 0);
  const deniedFile = path.join(root, 'sandbox/denied.json');
  const entries = async () => {
    try { return JSON.parse(await readFile(deniedFile, 'utf8')).entries; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const upgradeDenial = rows => rows.find(row => row.action === 'component.upgrade' &&
    row.reasonCode === 'RPC_NOT_ALLOWED' && row.target === 'upgrade');
  const deadline = Date.now() + 3000;
  let denial = upgradeDenial(await entries());
  while (!denial && Date.now() < deadline) {
    await delay(25);
    denial = upgradeDenial(await entries());
  }
  assert.equal(denial?.grantable, true);
  await save({ ...profile, autoUpgrade: true });
  assert.equal((await admin('reload', { source: 'component:test' })).status, 200);
  assert.equal(upgradeDenial(await entries()), undefined);
  assert.equal((await request({ component: 'other' })).status, 400);
  assert.equal((await request({})).status, 202);
  const duplicate = await request({});
  assert.equal(duplicate.status, 409);
  assert.equal(JSON.parse(duplicate.body).code, 'UPGRADE_IN_PROGRESS');
});
