import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  defaultProfile, isSensitiveMount, profileChanges, requestedGrants, validateProfile,
} from '../../../../public/js/wb/sandbox-profile.js';
import { apiKeyRequestDecision } from '../../api-key-scope.js';
import { launchHash, runIsLive } from '../files.js';
import { createGatewayClient } from '../gateway.js';
import { isolationState } from '../state.js';

const profile = (changes = {}) => ({ ...defaultProfile('pages'), enabled: true, ...changes });
const run = (changes = {}) => ({ id: 'r1', kind: 'component', target: 'component:pages', state: 'running',
  startedAt: '2026-12-08T01:00:00Z', profileHash: launchHash(profile()), lastError: null, ...changes });
const live = () => true, dead = () => false;

test('isolation state comes from run records, never from enabled alone', () => {
  assert.equal(isolationState(null, []).state, 'unisolated');
  assert.equal(isolationState(profile({ enabled: false }), []).state, 'unisolated');
  assert.equal(isolationState(profile(), [run()], live).state, 'sandboxed');
  // Assigned but no live sandbox yet: wanting one is not having one.
  assert.equal(isolationState(profile(), [], live).state, 'pending_restart');
  assert.equal(isolationState(profile(), [run()], dead).state, 'pending_restart');
  // A live sandbox the profile no longer wants, or one started with another launch boundary.
  assert.equal(isolationState(profile({ enabled: false }), [run()], live).state, 'pending_restart');
  assert.equal(isolationState(profile({ env: { allowNames: ['TOKEN'] } }), [run()], live).state, 'pending_restart');
  // Channel grants are applied on reload and do not need a restart.
  assert.equal(isolationState(profile({ network: { allowDomains: ['api.example.com'] }, autoUpgrade: true }), [run()], live).state, 'sandboxed');
  const blocked = isolationState(profile(), [run({ state: 'failed', lastError: 'bwrap: No permissions to create new namespace' })], live);
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.lastError, /namespace/);
  assert.equal(isolationState(profile({ enabled: false }), [run({ state: 'failed' })], live).state, 'unisolated');
});

test('a run record is live only for this boot and the same runner start time', () => {
  const record = run({ bootId: 'boot-a', runnerPid: 42, runnerPidStartTime: '1000' });
  assert.equal(runIsLive(record, { bootId: 'boot-a', startTime: () => '1000' }), true);
  assert.equal(runIsLive(record, { bootId: 'boot-b', startTime: () => '1000' }), false);
  assert.equal(runIsLive(record, { bootId: 'boot-a', startTime: () => '2000' }), false);
  assert.equal(runIsLive(record, { bootId: 'boot-a', startTime: () => null }), false);
  assert.equal(runIsLive(record, { bootId: null, startTime: () => '1000' }), false);
});

test('the launch hash covers only the launch boundary, in Core\'s encoding', () => {
  assert.equal(launchHash(profile()), launchHash(profile({ network: { allowDomains: ['x.example.com'] }, dashboardApi: [] })));
  assert.notEqual(launchHash(profile()), launchHash(profile({ mount: { extraReadOnly: ['/srv'], extraReadWrite: [], persistentHome: false } })));
  assert.match(launchHash(profile()), /^[a-f0-9]{64}$/);
});

test('changes are split into channel grants and launch boundary', () => {
  assert.deepEqual(profileChanges(profile(), profile({ network: { allowDomains: ['a.example.com'] }, autoUpgrade: true })),
    { channel: ['network', 'autoUpgrade'], boundary: [] });
  assert.deepEqual(profileChanges(profile(), profile({ publicWeb: { enabled: true, routes: ['/'] } })), { channel: [], boundary: ['publicWeb'] });
  assert.deepEqual(profileChanges(profile({ env: { allowNames: ['A', 'B'] } }), profile({ env: { allowNames: ['B', 'A'] } })),
    { channel: [], boundary: [] });
});

test('the schema refuses forbidden or unknown actions, invalid scopes and malformed values', () => {
  const bad = [
    profile({ dashboardApi: [{ action: 'instance.read' }, { action: 'terminal.control' }] }),
    profile({ dashboardApi: [{ action: 'unknown.action' }] }),
    profile({ dashboardApi: [{ action: 'instance.read', scope: { channel: 'x' } }] }),
    profile({ dashboardApi: [{ action: 'schedules.read', scope: 'own_channel' }] }),
    profile({ dashboardApi: [{ action: 'instance.read' }, { action: 'instance.read' }] }),
    profile({ mount: { extraReadOnly: ['relative/path'], extraReadWrite: [], persistentHome: false } }),
    profile({ mount: { extraReadOnly: ['/a/../b'], extraReadWrite: [], persistentHome: false } }),
    profile({ network: { allowDomains: ['https://example.com'] } }),
    profile({ env: { allowNames: ['BAD-NAME'] } }),
    profile({ enabled: 'yes' }),
    { ...profile(), schemaVersion: 2 },
  ];
  for (const value of bad) assert.throws(() => validateProfile(value, { name: 'pages' }), /Invalid sandbox profile/, JSON.stringify(value));
  const good = profile({ dashboardApi: [
    { action: 'instance.read' },
    { action: 'groups.read', scope: { channel: 'pages' } },
    { action: 'memory.read' },
  ] });
  assert.deepEqual(validateProfile(good, { name: 'pages' }), good);
});

test('sensitive mounts need a second confirmation', () => {
  const where = { root: '/home/owner/zylos', home: '/home/owner' };
  for (const file of ['/home/owner/.ssh', '/home/owner/zylos/.env', '/srv/app/.env.local', '/home/owner/zylos/comm-bridge/c4.db',
    '/home/owner/zylos/memory', '/home/owner/.aws', '/home/owner/.config/gh', '/home/owner/zylos/workspace', '/home/owner']) {
    assert.equal(isSensitiveMount(file, where), true, file);
  }
  for (const file of ['/srv/data', '/home/owner/projects/site', '/opt/models']) assert.equal(isSensitiveMount(file, where), false, file);
});

test('SKILL.md sandbox requests keep known tier 2 grants and map own_channel to the component', () => {
  assert.deepEqual(requestedGrants({ env: ['A', 'A', 'bad-name'], domains: ['Example.com', 'not a domain'], public_web: { routes: ['/', '/a', '/a', 'relative', '/b/../c'] },
    dashboard_api: ['usage.read', { action: 'schedules.read', scope: 'own_channel' }, { action: 'groups.read' }, { action: 'keys.write' }] }, 'pages'),
  { env: ['A'], domains: ['example.com'], publicWeb: ['/', '/a'], dashboardApi: [{ action: 'usage.read' }, { action: 'schedules.read', scope: { channel: 'pages' } }],
    commands: [], persistentHome: false });
  assert.deepEqual(requestedGrants(null, 'pages'), { env: [], domains: [], dashboardApi: [], publicWeb: [], commands: [], persistentHome: false });
});

test('read and custom keys are refused the sandbox control plane at the API key gate, here and through the Fleet proxy', () => {
  const custom = 'instance.read,groups.read,usage.read';
  for (const local of ['/api/sandbox/support', '/api/sandbox/components/pages', '/api/sandbox/denied']) {
    for (const pathname of [local, `/fleet/Remote${local}`]) {
      assert.deepEqual(apiKeyRequestDecision('read', 'GET', pathname), { allowed: false, required: 'admin' }, pathname);
      assert.deepEqual(apiKeyRequestDecision(custom, 'GET', pathname), { allowed: false, required: 'admin' }, pathname);
      assert.deepEqual(apiKeyRequestDecision('admin', 'GET', pathname), { allowed: true }, pathname);
    }
  }
  for (const [method, pathname] of [['PUT', '/api/sandbox/components/pages'], ['POST', '/fleet/Remote/api/sandbox/reload']]) {
    assert.deepEqual(apiKeyRequestDecision(custom, method, pathname), { allowed: false, required: 'admin' }, pathname);
    assert.deepEqual(apiKeyRequestDecision('admin', method, pathname), { allowed: true }, pathname);
  }
});

// The real socket request against a local admin socket.
async function socketServer(t, handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-gw-'));
  const socketPath = path.join(dir, 'admin.sock');
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return socketPath;
}

test('the admin socket client tells the three failures apart on a real socket', async t => {
  const status = { value: 'online' };
  const client = socketPath => createGatewayClient({ socketPath, processStatus: async () => status.value,
    restartProcess: async () => {}, reloadTimeoutMs: 200 });

  let received = null;
  const ok = await socketServer(t, (req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => { received = { method: req.method, url: req.url, body: JSON.parse(text) }; res.end('{"ok":true}'); });
  });
  assert.deepEqual(await client(ok).reload('component:pages'), { ok: true });
  assert.deepEqual(received, { method: 'POST', url: '/admin/reload', body: { source: 'component:pages' } });

  const applyFailed = await socketServer(t, (req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'apply_failed', reason: 'GATEWAY_APPLY_FAILED', message: 'rule rejected' }));
  });
  const failed = await client(applyFailed).reload();
  assert.equal(failed.reason, 'GATEWAY_APPLY_FAILED');
  assert.equal(failed.gateway.message, 'rule rejected');

  const silent = await socketServer(t, () => {});
  assert.equal((await client(silent).reload()).reason, 'GATEWAY_RELOAD_TIMEOUT');

  const breaks = await socketServer(t, req => { req.socket.destroy(); });
  assert.equal((await client(breaks).reload()).reason, 'GATEWAY_RELOAD_TIMEOUT');

  const missing = path.join(path.dirname(ok), 'nothing.sock');
  status.value = 'online';
  assert.equal((await client(missing).reload()).reason, 'GATEWAY_RELOAD_TIMEOUT');
  status.value = 'stopped';
  assert.equal((await client(missing).reload()).reason, 'GATEWAY_UNREACHABLE');
});

test('gateway restart reports not ready when health never answers in time', async t => {
  let clock = 0;
  const client = createGatewayClient({ socketPath: '/nonexistent/admin.sock', processStatus: async () => 'online',
    restartProcess: async () => {}, request: async () => ({ kind: 'refused', code: 'ENOENT' }),
    readyDeadlineMs: 1000, sleep: async ms => { clock += ms; }, now: () => clock });
  assert.deepEqual(await client.restart(), { ok: false });
});
