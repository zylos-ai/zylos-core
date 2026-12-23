import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { AuthGate } from '../auth.js';
import { requireChatAccess } from '../chat/access.js';
import { attachComponent } from '../component-context.js';
import { auditAccess, lastUsed } from '../host-audit.js';
import { fullComponentGrant, ROUTE_PERMISSIONS } from '../../../public/js/wb/dashboard-routes.js';
import { DASHBOARD_PERMISSIONS } from '../../../public/js/wb/api-key-permissions.js';
import { dashboardRequestDecision } from '../../../../../cli/lib/sandbox/dashboard-policy.js';

test('component credentials remain private, synchronous and revocable without a password', () => {
  const gate = new AuthGate({});
  const req = { method: 'GET', headers: { 'x-zylos-component': 'example' } };
  assert.equal(gate.resolveAuthContext(req), null);
  let grants = [{ action: 'conversations.read' }];
  attachComponent(req, 'example', grants, () => grants);
  const ctx = gate.resolveAuthContext(req);
  assert.equal(ctx.principalId, 'component:example');
  assert.equal(Object.keys(ctx).includes('component'), false);
  assert.equal(requireChatAccess(req, gate, {}).error, 'remote_chat_disabled');
  const refresh = () => gate.revalidateAuthContext(ctx, { permission: 'conversations.read' });
  assert.equal(refresh().kind, 'api');
  grants = [];
  assert.equal(refresh(), null);
});

test('dashboard routes default closed and full grants stay permission-specific', () => {
  const all = Object.entries(DASHBOARD_PERMISSIONS).filter(([, entry]) => entry)
    .map(([action, entry]) => entry.scoped ? { action, scope: { channel: '*' } } : { action });
  const own = [{ action: 'schedules.read', scope: { channel: 'example' } }];
  const schedules = all.filter(g => g.action === 'schedules.read');
  for (const [methods, pattern, permission, handler] of ROUTE_PERMISSIONS) {
    const url = pattern.source.slice(1, -1).replaceAll('\\/', '/')
      .replace(/\(\?!.+?\$\)/g, '').replace(/\[\^\/\]\+/g, 'example')
      .replace(/\(\?:/g, '(').replace(/\([^()]+\)\?/g, '')
      .replace(/\(([^|()]+)(?:\|[^()]+)?\)/g, '$1').replace(/\(([^()]+)\)\?/g, '$1').replace('.+', 'example');
    assert.match(url, pattern);
    for (const method of methods) {
      const full = grants => fullComponentGrant(method, url, grants) ?? null;
      assert.equal(full([{ action: 'instance.read' }]), null, url);
      assert.equal(full(own), null, url);
      assert.equal(!!full(schedules), permission === 'schedules.read', url);
      const allowed = dashboardRequestDecision(method, url, 'example', { grants: all }).grant;
      const available = DASHBOARD_PERMISSIONS[permission] !== false && !!(handler || !['instance.read', 'usage.read'].includes(permission));
      assert.equal(!!allowed, available, method + ' ' + url);
      if (!handler && available) assert.ok(full(all), url);
    }
  }
  for (const route of ['GET /api/keys', 'PUT /api/sandbox/components/x', 'POST /api/auth/token',
    'PUT /api/settings/chat', 'POST /api/fleet', 'GET /fleet/x/api/groups', 'GET /api/session-hosts',
    'DELETE /api/groups/x', 'GET /api/groups/x/deletion', 'GET /api/conversations/drafts/x/deletion',
    'POST /api/skills/x/upgrade', 'DELETE /api/components/x', 'POST /api/conversations/x/messages']) {
    const [method, url] = route.split(' ');
    assert.equal(dashboardRequestDecision(method, url, 'example', { grants: all }).grant, undefined, route);
  }
});

test('capability discovery requires a capability grant from components', () => {
  const url = '/api/capabilities/v1';
  const groups = [{ action: 'groups.read', scope: { channel: '*' } }];
  assert.equal(fullComponentGrant('GET', url, groups), null);
  assert.equal(dashboardRequestDecision('POST', url + '/infer', 'example', { grants: [{ action: 'tts.use' }] }).grant, undefined);
  assert.equal(dashboardRequestDecision('POST', url + '/infer', 'example', { grants: [{ action: 'infer.use' }] }).grant?.key, 'infer.use');
  assert.equal(dashboardRequestDecision('GET', url, 'example', { grants: groups }).grant, undefined);

  for (const action of ['stt.use', 'tts.use', 'infer.use']) {
    const grant = { action };
    assert.deepEqual(fullComponentGrant('GET', url, [grant]), grant);
    assert.equal(dashboardRequestDecision('GET', url, 'example', { grants: [grant] }).grant?.key, action);
  }
});

test('access records omit queries, rotate once and cannot block the caller', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
  const file = path.join(root, 'sandbox/host-access.log');
  function request(statusCode, url = '/api/groups?private=query') {
    const res = Object.assign(new EventEmitter(), { statusCode, writeHead() {} });
    auditAccess(root, { method: 'GET', url }, res, { component: 'test', sandbox: false, permission: 'groups.read' });
    res.writeHead(statusCode);
    res.emit('close');
  }
  for (const code of [200, 403, 500]) request(code);
  request(200, '/api/stream');
  const log = fs.readFileSync(file, 'utf8');
  assert.ok(!log.includes('private'));
  const rows = log.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.status), [200, 403, 500, 200, 200]);
  assert.deepEqual(rows.slice(-2).map(row => row.event), ['start', 'end']);
  assert.equal(lastUsed(root, 'test'), rows.at(-1).time);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (let i = 0; i < 2; i++) {
    fs.truncateSync(file, 10 * 1024 * 1024);
    request(403);
  }
  assert.equal(fs.existsSync(file + '.1'), true);
  assert.equal(fs.existsSync(file + '.2'), false);
  const response = new EventEmitter();
  auditAccess(file, { url: '/' }, response, {});
  assert.doesNotThrow(() => response.emit('close'));
});

test('last-used lookups reuse unchanged history and pick up new successful requests', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cache-'));
  const file = path.join(root, 'sandbox/host-access.log');
  fs.mkdirSync(path.dirname(file));
  const row = (component, time, status = 200) => JSON.stringify({ component, time, status }) + '\n';
  fs.writeFileSync(file, row('one', 'old') + row('two', 'other'));
  const read = t.mock.method(fs, 'readFileSync');
  assert.equal(lastUsed(root, 'one'), 'old');
  assert.equal(lastUsed(root, 'two'), 'other');
  assert.equal(read.mock.callCount(), 1);
  fs.appendFileSync(file, row('one', 'new') + row('one', 'refused', 403));
  assert.equal(lastUsed(root, 'one'), 'new');
  assert.equal(read.mock.callCount(), 2);
  fs.renameSync(file, file + '.1');
  fs.writeFileSync(file, row('two', 'rotated'));
  assert.equal(lastUsed(root, 'one'), 'new');
  assert.equal(lastUsed(root, 'two'), 'rotated');
});
