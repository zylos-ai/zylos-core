import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createConnection } from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { dialPinnedAddress, isPublicAddress, parseUpstreamProxy, resolvePublicAddresses } from '../sandbox/egress.js';
import { openDeniedStore } from '../sandbox/denied-store.js';
import { gatewayRequest, reloadSandboxGateway } from '../sandbox/gateway-client.js';
import { startSandboxGateway } from '../sandbox/host-gateway.js';
import { hashComponentProfile } from '../sandbox/profile.js';
import { prepareSandboxSocketDir, writeSandboxRun } from '../sandbox/run-record.js';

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
  }), /rejected IP CONNECT/);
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
  store.record('foo', detail('host-1'));
  await store.prune(() => false);
  const read = async () => JSON.parse(await readFile(file, 'utf8')).entries;
  const rows = await read();
  assert.equal(rows.length, 101);
  assert.equal(rows.find(row => row.source === 'component:foo' && row.target === 'host-0'), undefined);
  const kept = rows.find(row => row.source === 'component:foo' && row.target === 'host-1');
  assert.match(kept.id, /^[a-f0-9]{16}$/);
  assert.equal(kept.count, 2);
  store.record('foo', detail('host-1'));
  await store.prune(row => row.source === 'component:bar');
  assert.equal((await read()).find(row => row.id === kept.id).count, 2);
  assert.equal((await read()).some(row => row.source === 'component:bar'), false);
  await store.close();
});

test('reload distinguishes confirmed process exit from an unconfirmed transport failure', async t => {
  const root = await fixture(t);
  assert.equal((await reloadSandboxGateway(root, undefined, { exited: async () => true })).reason, 'GATEWAY_UNREACHABLE');
  assert.equal((await reloadSandboxGateway(root, undefined, { exited: async () => false })).reason, 'GATEWAY_RELOAD_TIMEOUT');
});

test('register publishes private sockets, reload blocks an in-flight dial, and disable prunes denied rows', { timeout: 5000 }, async t => {
  const root = await fixture(t);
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
  const starting = deferred();
  const dns = deferred();
  let dialCount = 0;
  const gateway = await startSandboxGateway({
    root, verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async () => { starting.resolve(); return await dns.promise; },
    dial: async () => { dialCount += 1; throw new Error('Unexpected dial'); },
  });
  t.after(gateway.close);
  const admin = (action, data) => gatewayRequest(root, 'POST', '/admin/' + action, data);
  assert.equal((await admin('register', { id: record.id })).status, 200);
  for (const name of ['egress.sock', 'dashboard.sock', 'host.sock']) {
    assert.equal((await lstat(path.join(sockets, name))).mode & 0o777, 0o600);
  }
  writeSandboxRun(root, {
    ...record, state: 'running', childPid: 2, childPidStartTime: '1', innerPid: 3, innerPidStartTime: '1',
  });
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
