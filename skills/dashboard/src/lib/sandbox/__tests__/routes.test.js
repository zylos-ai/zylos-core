import { upgradeRestartState } from '../../../../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AuthGate } from '../../auth.js';
import { API_KEY_PERMISSIONS } from '../../../../public/js/wb/api-key-permissions.js';
import { defaultProfile } from '../../../../public/js/wb/sandbox-profile.js';
import { createSandboxRoutes, sandboxRouteAccess } from '../routes.js';
import { createCoreSandbox } from '../core-bridge.js';
import { createGatewayClient } from '../gateway.js';
import { launchHash, sandboxPaths } from '../files.js';
import { assertComponentAdmission, withComponentAdmission } from '../../../../../../cli/lib/sandbox/admission.js';
import * as operations from '../../../../../../cli/lib/sandbox/component-operation.js';
import { validateComponentProfile } from '../../../../../../cli/lib/sandbox/profile.js';
import { previewSandboxSwitch } from '../../../../../../cli/lib/sandbox/switch-to-sandbox.js';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const COOKIE = 'c'.repeat(64);
const TOKENS = { read: 'r', admin: 'a', custom: 'x' };
const bearer = scope => ({ authorization: `Bearer zylos_st_${TOKENS[scope].repeat(64)}` });
const owner = { cookie: `__Secure-zylos_dashboard_session=${COOKIE}`, 'sec-fetch-site': 'same-origin' };

const ROUTES = [
  ['GET', '/api/sandbox/support'], ['GET', '/api/sandbox/components'], ['GET', '/api/sandbox/components/pages'],
  ['PUT', '/api/sandbox/components/pages'], ['POST', '/api/sandbox/components/pages/restart'],
  ['POST', '/api/sandbox/components/pages/switch'],
  ['POST', '/api/sandbox/reload'], ['POST', '/api/sandbox/gateway/restart'], ['GET', '/api/sandbox/denied'],
  ['POST', '/api/sandbox/denied/d1/grant'],
  ['GET', '/api/sandbox/network-errors'],
];

function request(method, pathname, headers, body) {
  const payload = body === undefined ? (method === 'PUT' ? defaultProfile('pages') : method === 'POST' ? {} : null) : body;
  const req = Readable.from(payload === null ? [] : [Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))]);
  return Object.assign(req, { method, url: pathname, headers: { host: 'dash.test', ...headers } });
}

function response() {
  return { status: null, body: null, setHeader() {}, getHeader() {}, writeHead(status) { this.status = status; },
    end(text) { this.body = text ? JSON.parse(text) : null; } };
}

/**
 * The real AuthGate in front of the real sandbox routes, over a temporary zylos directory. The gateway client is the
 * real one with its socket request and PM2 status replaced; Core's validator, the probe and PM2 restarts are stubs.
 */
function harness(t, { gatewayAnswer = { kind: 'response', status: 200, body: { ok: true } }, pm2Status = async () => 'online',
  coreValidate = () => {}, lifecycle = {}, gatewayHealthy = true, events = [], assigned = false, skill = { lifecycle: { service: { name: 'zylos-pages' } } } } = {}) {
  const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-routes-'));
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'components.json'), JSON.stringify({
    pages: { version: '0.19.0', repo: 'zylos-ai/zylos-pages' }, telegram: { version: '1.0.0' },
  }));

  const now = Date.now();
  const scopes = { read: 'read', admin: 'admin', custom: API_KEY_PERMISSIONS.join(',') };
  const sessions = new Map(Object.entries(TOKENS).map(([name, letter]) => [sha256(`zylos_st_${letter.repeat(64)}`),
    { api_key_id: 1, scope: scopes[name], key_scope: scopes[name], expires_at: now + 60_000, key_revoked_at: null }]));
  const gate = new AuthGate({ auth: { password: 'scrypt:fixture' } }, {
    getSession: hash => (hash === sha256(COOKIE) ? { created_at: now, last_activity_at: now, remember: 0 } : null),
    touchSession() {}, deleteSession() {},
    getApiSession: hash => sessions.get(hash) ?? null,
    cleanupSessions() {}, cleanupExpiredApiSessions() {},
  });
  t.after(() => clearInterval(gate._cleanupTimer));

  const calls = { reload: [], restarts: [], updates: [], gatewayRestarts: 0, probes: 0, validated: 0 };
  const gateway = createGatewayClient({
    socketPath: sandboxPaths(zylosDir).adminSocket,
    request: async (socketPath, { path: route, body }) => {
      if (route === '/admin/health') return { kind: 'response', status: gatewayHealthy ? 200 : 503 };
      events.push('reload');
      calls.reload.push(body);
      return typeof gatewayAnswer === 'function' ? gatewayAnswer(body) : gatewayAnswer;
    },
    processStatus: pm2Status,
    restartProcess: async () => { calls.gatewayRestarts += 1; },
  });
  const handler = createSandboxRoutes({
    auth: gate, zylosDir, home: '/home/owner', log: () => {}, gateway,
    loadCore: async () => ({ parseSkillMd: () => ({ frontmatter: skill }) }),
    validateCoreProfile: async (profile, name) => { calls.validated += 1; coreValidate(profile, name, zylosDir); },
    probe: async () => { calls.probes += 1; return { ok: true, executable: '/usr/bin/bwrap' }; },
    restartService: async name => { calls.restarts.push(name); events.push('restart'); },
    previewSwitch: async () => null,
    gatewayNeeded: async () => true,
    ensureGateway: async () => {},
    stopGatewayIfIdle: async () => {},
    async updateSandboxProfile(name, profile) {
      calls.updates.push(name);
      seed(profile);
      return { status: 200, ok: true, profile };
    },
    ...lifecycle,
    liveRun: () => false,
  });
  const serve = async (req, res = response()) => {
    const url = new URL(req.url, 'http://dash.test');
    if (!(await gate.handle(req, res, url))) assert.equal(await handler(req, res, url), true, req.url);
    return res;
  };
  const profileFile = name => path.join(zylosDir, 'sandbox', 'profiles', 'components', `${name}.json`);
  const seed = (profile = enabled()) => {
    const file = profileFile(profile.name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  };
  if (assigned) seed();
  const readSaved = name => JSON.parse(fs.readFileSync(profileFile(name), 'utf8'));
  const writeDenied = entries => {
    fs.mkdirSync(path.join(zylosDir, 'sandbox'), { recursive: true });
    fs.writeFileSync(path.join(zylosDir, 'sandbox', 'denied.json'), JSON.stringify({ schemaVersion: 1, entries }));
  };
  const work = () => calls.reload.length + calls.restarts.length + calls.updates.length +
    calls.gatewayRestarts + calls.probes + calls.validated;
  return { serve, calls, zylosDir, profileFile, readSaved, writeDenied, work, seed };
}

const enabled = (changes = {}) => ({ ...defaultProfile('pages'), enabled: true, ...changes });

const dnsEntry = {
  id: '1111111111111111', source: 'component:pages', action: 'network.connect', target: 'api.example.com',
  reasonCode: 'DNS_RESOLUTION_FAILED', errorCode: 'ETIMEOUT',
  firstSeen: '2026-12-15T14:10:00.000Z', lastSeen: '2026-12-15T14:11:00.000Z', count: 3,
};

test('network errors preserve the gateway fields and page by last seen and ID', async t => {
  const { serve, zylosDir } = harness(t);
  const endpoint = '/api/sandbox/network-errors';
  const load = suffix => serve(request('GET', endpoint + suffix, owner));
  const dir = path.join(zylosDir, 'sandbox');
  fs.mkdirSync(dir);
  const entry = dnsEntry;
  const second = { ...entry, id: '2222222222222222', errorCode: 'UNKNOWN' };
  const latest = { ...entry, id: '3333333333333333', lastSeen: '2026-12-15T14:12:00.000Z' };
  fs.writeFileSync(path.join(dir, 'network-errors.json'), JSON.stringify({
    schemaVersion: 1, entries: [second, latest, entry], migrationId: 'ignored',
  }));
  const first = await load('?limit=1&include=total');
  assert.equal(first.status, 200);
  const expected = { id: entry.id, component: 'pages', domain: entry.target, errorCode: entry.errorCode,
    count: entry.count, firstSeen: entry.firstSeen, lastSeen: entry.lastSeen };
  assert.deepEqual(first.body.items, [{ ...expected, id: latest.id, lastSeen: latest.lastSeen }]);
  assert.equal(first.body.total, 3);
  assert.equal(typeof first.body.nextCursor, 'string');
  const next = await load('?limit=2&cursor=' + encodeURIComponent(first.body.nextCursor));
  assert.equal(next.status, 200);
  assert.deepEqual(next.body, {
    items: [expected, { ...expected, id: second.id, errorCode: second.errorCode }],
    nextCursor: null,
  });
  const invalid = await load('?cursor=invalid');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'invalid_cursor');
  assert.equal((await load('?limit=101')).body.error.param, 'limit');
  assert.equal((await serve(request('POST', endpoint, owner))).status, 405);
  assert.equal((await serve(request('POST', `${endpoint}/${entry.id}/grant`, owner))).status, 404);
});

test('one invalid network diagnostic invalidates the collection', async t => {
  const { serve, zylosDir } = harness(t);
  const file = sandboxPaths(zylosDir).networkErrors;
  fs.mkdirSync(path.dirname(file));
  const valid = { ...dnsEntry, id: '2222222222222222' };
  const invalidFields = [
    ['source', 'pages'], ['source', 'component:invalid/name'], ['source', 123],
    ['action', 'network.listen'],
    ['id', 'bad-id'], ['id', 1234567890123456], ['id', valid.id],
    ['errorCode', 'invalid code'], ['errorCode', 3],
    ['count', 0], ['count', 1.5], ['count', Number.MAX_SAFE_INTEGER + 1],
    ['firstSeen', 'invalid date'], ['firstSeen', ['2026-12-15']],
    ['lastSeen', 'invalid date'], ['lastSeen', ['2026-12-15']],
    ['target', ''], ['target', 123],
  ];
  const cases = [
    ...invalidFields.map(([field, value]) => [
      `${field}=${JSON.stringify(value)}`,
      { schemaVersion: 1, entries: [valid, { ...dnsEntry, [field]: value }] },
    ]),
    ['unknown schema version', { schemaVersion: 2, entries: [valid] }],
    ['entries is not an array', { schemaVersion: 1, entries: { 0: valid } }],
  ];
  for (const [label, payload] of cases) {
    fs.writeFileSync(file, JSON.stringify(payload));
    const result = await serve(request('GET', '/api/sandbox/network-errors', bearer('admin')));
    assert.equal(result.status, 200, label);
    assert.deepEqual(result.body, { items: [], nextCursor: null }, label);
  }
});

test('network errors return an empty collection for missing, unreadable or malformed files', async t => {
  const { serve, zylosDir } = harness(t);
  const file = path.join(zylosDir, 'sandbox', 'network-errors.json');
  const expectEmpty = async () => {
    const result = await serve(request('GET', '/api/sandbox/network-errors', bearer('admin')));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { items: [], nextCursor: null });
  };
  await expectEmpty();
  fs.mkdirSync(path.dirname(file));
  for (const contents of ['{', '{"schemaVersion":2,"entries":[]}', '{"schemaVersion":1,"entries":[{}]}']) {
    fs.writeFileSync(file, contents);
    await expectEmpty();
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  await expectEmpty();
});

test('an enabled save or grant starts the idle gateway before applying the profile', async t => {
  const events = [];
  const { serve, readSaved, writeDenied } = harness(t, { assigned: true, gatewayHealthy: false, events, lifecycle: {
    gatewayNeeded: async () => false,
    ensureGateway: async () => { assert.equal(readSaved('pages').enabled, true); events.push('ensure'); },
  } });
  const saved = await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  assert.equal(saved.status, 200);
  writeDenied([{ id: 'd1', source: 'component:pages', action: 'network.connect', target: 'api.example.com',
    reasonCode: 'DOMAIN_NOT_ALLOWED', grantable: true }]);
  const granted = await serve(request('POST', '/api/sandbox/denied/d1/grant', owner));
  assert.equal(granted.status, 200);
  assert.deepEqual(events, ['ensure', 'reload', 'ensure', 'reload']);
});

test('a disabled save can skip the idle gateway and a later restart tolerates reclamation failure', async t => {
  const events = [];
  const { serve } = harness(t, { gatewayHealthy: false, events, lifecycle: {
    gatewayNeeded: async () => false,
    stopGatewayIfIdle: async () => { events.push('stop'); throw new Error('cleanup failed'); },
  } });
  const saved = await serve(request('PUT', '/api/sandbox/components/pages', owner));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.profile.enabled, false);
  const restarted = await serve(request('POST', '/api/sandbox/components/pages/restart', owner));
  assert.equal(restarted.status, 200);
  assert.deepEqual(events, ['restart', 'stop']);
});

test('unassignment finishes after a disconnect and a queued restart waits for it', { timeout: 3000 }, async t => {
  const events = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { serve, seed, readSaved, calls } = harness(t, { assigned: true, events, lifecycle: {
    async updateSandboxProfile(name, profile) {
      assert.equal(name, 'pages');
      assert.equal(profile.enabled, false);
      seed(profile);
      started.resolve();
      await finish.promise;
      events.push('core restart complete');
      return { status: 200, ok: true, profile };
    },
    async profileSaved(name) { events.push('saved ' + name); },
  } });
  const res = response();
  const pathname = '/api/sandbox/components/pages';
  const saving = serve(request('PUT', pathname, owner), res);
  try {
    await started.promise;
    res.destroyed = true;
    res.end = () => {};
    const restarting = serve(request('POST', pathname + '/restart', owner));
    const during = await serve(request('GET', pathname, owner));
    assert.equal(during.body.profile.enabled, false);
    assert.deepEqual(events, []);
    finish.resolve();
    await saving;
    assert.equal((await restarting).status, 200);
    assert.equal(readSaved('pages').enabled, false);
    assert.deepEqual(events, ['core restart complete', 'saved pages', 'restart']);
    assert.deepEqual(calls.reload, []);
  } finally {
    finish.resolve();
  }
});

for (const [label, code] of [
  ['a component upgrade', 'UPGRADE_IN_PROGRESS'],
  ['a conflicting Host command', 'bin_conflict'],
]) {
  test(`unassignment reports ${label} as an HTTP conflict`, async t => {
    const { serve, zylosDir, readSaved } = harness(t, {
      assigned: true,
      lifecycle: {
        updateSandboxProfile(name, profile) {
          const core = createCoreSandbox({
            zylosDir,
            coreDirectory: () => path.join(zylosDir, 'core'),
            execute: async () => ({ stdout: JSON.stringify({
              error: { code, message: 'Core rejected the profile' },
            }) }),
          });
          return core.updateSandboxProfile(name, profile);
        },
      },
    });
    const res = await serve(request('PUT', '/api/sandbox/components/pages', owner));
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, code);
    assert.equal(readSaved('pages').enabled, true);
  });
}

async function admissionResponse(request) {
  const { status, body } = await request();
  return [status, body.error];
}

function expectedRestartAdmission(corrupt) {
  return corrupt ? [503, {
    code: 'UPGRADE_STATE_UNREADABLE', message: 'Cannot verify Core upgrade state. Retry when the state is readable.',
  }] : [409, {
    code: 'UPGRADE_IN_PROGRESS', message: 'Core is being upgraded.', phase: 'restart', waiting: 2,
  }];
}

for (const [label, method, suffix, profile] of [
  ['save', 'PUT', '', enabled({ network: { allowDomains: ['example.com'] } })],
  ['unassign', 'PUT', '', defaultProfile('pages')],
  ['restart', 'POST', '/restart', undefined],
  ['denial grant', 'POST', null, undefined],
]) {
  test(`Core upgrade state blocks Dashboard ${label} before side effects`, async t => {
    const fixture = harness(t, { assigned: true, lifecycle: {
      withAdmission(name, operation) {
        return createCoreSandbox({
          zylosDir: fixture.zylosDir,
          coreDirectory: () => new URL('../../../../../../cli/lib', import.meta.url).pathname,
        }).withAdmission(name, operation);
      },
    } });
    const { zylosDir, calls, serve, profileFile, writeDenied } = fixture;
    writeDenied([{ id: 'dom', source: 'component:pages', action: 'network.connect', target: 'api.example.com',
      reasonCode: 'PERMISSION_DENIED', grantable: true }]);
    const marker = path.join(zylosDir, '.zylos', 'upgrade', 'active.json');
    fs.mkdirSync(path.dirname(marker));
    fs.writeFileSync(marker, '{}');
    const before = fs.readFileSync(profileFile('pages'));
    const endpoint = suffix === null ? '/api/sandbox/denied/dom/grant' : '/api/sandbox/components/pages' + suffix;
    const run = () => serve(request(method, endpoint, owner, profile));
    assert.deepEqual(await admissionResponse(run), [409, {
      code: 'UPGRADE_IN_PROGRESS', message: 'Core is being upgraded.', phase: 'install',
    }]);
    fs.unlinkSync(marker);
    for (const corrupt of [false, true]) {
      const clear = upgradeRestartState(zylosDir, { corrupt });
      assert.deepEqual(await admissionResponse(run), expectedRestartAdmission(corrupt));
      clear();
    }
    assert.deepEqual(fs.readFileSync(profileFile('pages')), before);
    assert.deepEqual(calls.updates, []);
    assert.deepEqual(calls.restarts, []);
    assert.deepEqual(calls.reload, []);
    assert.equal((await run()).status, 200);
  });
}

test('explicit reload starts a required gateway and skips an absent idle gateway', async t => {
  const events = [];
  let needed = false;
  const { serve } = harness(t, { gatewayHealthy: false, events, lifecycle: {
    gatewayNeeded: async () => needed,
    ensureGateway: async () => { events.push('ensure'); },
  } });
  const reload = () => serve(request('POST', '/api/sandbox/reload', owner));
  const idle = await reload();
  assert.equal(idle.status, 200);
  assert.deepEqual(idle.body, { ok: true });
  assert.deepEqual(events, []);
  needed = true;
  assert.equal((await reload()).status, 200);
  assert.deepEqual(events, ['ensure', 'reload']);
});

test('the owner password session reaches every sandbox route', async t => {
  const { serve, writeDenied } = harness(t, { assigned: true });
  writeDenied([{ id: 'd1', source: 'component:pages', action: 'network.connect', target: 'api.example.com',
    reasonCode: 'DOMAIN_NOT_ALLOWED', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 }]);
  assert.equal((await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()))).status, 200);
  for (const [method, pathname] of ROUTES) {
    const res = await serve(request(method, pathname, owner));
    assert.ok(![401, 403].includes(res.status), `${method} ${pathname} answered ${res.status}`);
  }
});

test('an admin API key reaches every sandbox route, writes included, without any browser Origin', async t => {
  const { serve, writeDenied, readSaved, calls } = harness(t, { assigned: true });
  writeDenied([{ id: 'd1', source: 'component:pages', action: 'network.connect', target: 'api.example.com',
    reasonCode: 'DOMAIN_NOT_ALLOWED', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 }]);
  const saved = await serve(request('PUT', '/api/sandbox/components/pages', bearer('admin'), enabled()));
  assert.equal(saved.status, 200);
  assert.equal(readSaved('pages').enabled, true);
  for (const [method, pathname] of ROUTES) {
    const res = await serve(request(method, pathname, bearer('admin'), method === 'PUT' ? enabled() : undefined));
    assert.ok(![401, 403].includes(res.status), `${method} ${pathname} answered ${res.status}`);
  }
  assert.deepEqual(readSaved('pages').network.allowDomains, ['api.example.com']);
  assert.ok(calls.reload.length > 0 && calls.restarts.includes('zylos-pages') && calls.gatewayRestarts === 1);
});

test('read and custom API keys are refused on every sandbox route before any work', async t => {
  const { serve, work, profileFile } = harness(t);
  for (const scope of ['read', 'custom']) {
    for (const [method, pathname] of [...ROUTES, ['GET', '/api/sandbox/unknown'], ['DELETE', '/api/sandbox/components/pages']]) {
      const res = await serve(request(method, pathname, bearer(scope)));
      assert.equal(res.status, 403, `${scope} ${method} ${pathname}`);
      assert.equal(res.body.error.code, 'insufficient_scope', `${scope} ${method} ${pathname}`);
      assert.equal(res.body.required, 'admin', `${scope} ${method} ${pathname}`);
    }
  }
  assert.equal(work(), 0);
  assert.equal(fs.existsSync(profileFile('pages')), false);
});

test('the route check itself, apart from the API key gate: cookie or admin only, and only cookie writes need the same origin', () => {
  const access = (context, method, headers = {}) => sandboxRouteAccess({ method, headers: { host: 'dash.test', ...headers } },
    { resolveAuthContext: () => context });
  for (const method of ['GET', 'PUT', 'POST']) {
    assert.deepEqual(access(null, method), { status: 401, error: 'authentication_required' });
    for (const scope of ['read', 'instance.read,groups.read']) {
      assert.deepEqual(access({ kind: 'api', scope }, method), { status: 403, error: 'insufficient_scope', required: 'admin' });
    }
    assert.equal(access({ kind: 'api', scope: 'admin' }, method), null);
    assert.equal(access({ kind: 'api', scope: 'admin' }, method, { 'sec-fetch-site': 'cross-site' }), null);
    assert.equal(access({ kind: 'cookie', scope: 'admin' }, method, { 'sec-fetch-site': 'same-origin' }), null);
  }
  assert.equal(access({ kind: 'cookie', scope: 'admin' }, 'GET'), null);
  for (const method of ['PUT', 'POST']) {
    assert.deepEqual(access({ kind: 'cookie', scope: 'admin' }, method), { status: 403, error: 'same_origin_required' });
  }
});

test('no session is 401, and owner password-session writes must come from this Dashboard\'s own page', async t => {
  const { serve, work } = harness(t, { assigned: true });
  assert.equal((await serve(request('GET', '/api/sandbox/support', {}))).status, 401);
  const session = { cookie: owner.cookie };
  for (const [method, pathname] of ROUTES.filter(([method]) => method !== 'GET')) {
    for (const headers of [{ ...session, 'sec-fetch-site': 'cross-site' }, { ...session, origin: 'https://other.test' }, session]) {
      const res = await serve(request(method, pathname, headers));
      assert.equal(res.status, 403, `${method} ${pathname} ${JSON.stringify(headers)}`);
      assert.equal(res.body.error.code, 'same_origin_required');
    }
  }
  // Reads need no Origin, and a same-origin write by Origin header (no Sec-Fetch-Site) is accepted.
  assert.equal((await serve(request('GET', '/api/sandbox/components', session))).status, 200);
  assert.equal(work(), 0);
  const byOrigin = await serve(request('PUT', '/api/sandbox/components/pages', { ...session, origin: 'http://dash.test' }, enabled()));
  assert.equal(byOrigin.status, 200);
});

test('a valid profile is written and reloaded for its component', async t => {
  const { serve, calls, readSaved } = harness(t, { assigned: true });
  const changed = enabled({ mount: { ...enabled().mount, persistentHome: true } });
  const res = await serve(request('PUT', '/api/sandbox/components/pages', owner, changed));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.effect, 'restart_required');
  assert.deepEqual(res.body.changes.boundary, ['mount']);
  assert.equal(res.body.isolation.state, 'pending_restart');
  assert.deepEqual(readSaved('pages'), changed);
  assert.deepEqual(calls.reload, [{ source: 'component:pages' }]);
  assert.equal(calls.validated, 1);

  const channelOnly = await serve(request('PUT', '/api/sandbox/components/pages', owner,
    { ...changed, network: { allowDomains: ['api.example.com'] } }));
  assert.equal(channelOnly.body.effect, 'immediate');
  assert.deepEqual(channelOnly.body.changes, { channel: ['network'], boundary: [] });
});

test('public web profile saves validate the route and align Caddy after gateway reload', async t => {
  const events = [];
  const { serve, readSaved } = harness(t, { assigned: true,
    events,
    coreValidate: (profile, name, root) => validateComponentProfile(profile, { root, name, checkPublicWeb: true }),
    lifecycle: {
      async reconcilePublicRoutes(name) {
        assert.equal(name, 'pages');
        assert.equal(readSaved(name).publicWeb.enabled, true);
        events.push('caddy');
        return { success: true, action: 'updated' };
      },
    },
  });
  const route = '/api/sandbox/components/pages';
  const withRoute = pathname => ({ ...enabled(), publicWeb: { enabled: true, routes: [pathname] } });
  const allowed = await serve(request('PUT', route, owner, withRoute('/pages/site')));
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.effect, 'restart_required');
  assert.deepEqual(allowed.body.caddy, { success: true, action: 'updated' });
  assert.deepEqual(events, ['reload', 'caddy']);

  const refused = await serve(request('PUT', route, owner, withRoute('/elsewhere')));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.field, 'publicWeb.routes');
  assert.equal(refused.body.error.route, '/elsewhere');
  assert.deepEqual(readSaved('pages').publicWeb.routes, ['/pages/site']);
  assert.deepEqual(events, ['reload', 'caddy']);
});

test('unknown fields and raw bwrap arguments are refused with 400 and nothing is written', async t => {
  const { serve, calls, profileFile } = harness(t);
  for (const body of [
    { ...enabled(), bwrapArgs: ['--bind', '/', '/'] },
    enabled({ mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false, args: ['--bind'] } }),
    enabled({ dashboardApi: [{ action: 'instance.read' }, { action: 'keys.write' }] }),
    enabled({ dashboardApi: [{ action: 'groups.read' }] }),
    enabled({ dashboardApi: [{ action: 'stream.read' }] }),
    { ...enabled(), name: 'telegram' },
  ]) {
    const res = await serve(request('PUT', '/api/sandbox/components/pages', owner, body));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'invalid_profile');
  }
  assert.equal(fs.existsSync(profileFile('pages')), false);
  assert.equal(calls.reload.length + calls.validated, 0);
});

test('Core profile validation can reject the write', async t => {
  const refused = harness(t, { coreValidate: () => { throw Object.assign(new Error('Invalid component sandbox field mount path /'), { code: 'INVALID_SANDBOX_PROFILE' }); } });
  const res = await refused.serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  assert.equal(res.status, 400);
  assert.equal(res.body.error.reason, 'INVALID_SANDBOX_PROFILE');
  assert.equal(fs.existsSync(refused.profileFile('pages')), false);
});

test('the owner can remove a credential mount from a stored profile and save', async t => {
  const { serve, zylosDir, profileFile, readSaved, seed, calls } = harness(t, {
    coreValidate: (profile, name, root) => validateComponentProfile(profile, { name, root }),
  });
  const route = '/api/sandbox/components/pages';
  const profile = enabled();
  const blocked = path.join(zylosDir, '.env');
  profile.mount.extraReadOnly = [blocked];
  seed(profile);
  const before = fs.readFileSync(profileFile('pages'), 'utf8');
  const refused = await serve(request('PUT', route, owner, profile));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.reason, 'INVALID_SANDBOX_PROFILE');
  assert.ok(refused.body.error.message.includes(blocked));
  assert.match(refused.body.error.message, /credentials/);
  assert.equal(fs.readFileSync(profileFile('pages'), 'utf8'), before);

  const opened = await serve(request('GET', route, owner));
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body.profile, profile);
  opened.body.profile.mount.extraReadOnly = [];
  const saved = await serve(request('PUT', route, owner, opened.body.profile));
  assert.equal(saved.status, 200);
  assert.deepEqual(readSaved('pages').mount.extraReadOnly, []);
  assert.deepEqual(calls.restarts, []);
  assert.equal((await serve(request('POST', route + '/restart', owner))).status, 200);
  assert.deepEqual(calls.restarts, ['zylos-pages']);
});

test('Dashboard refuses a newly added runtime credential mount', async t => {
  const { serve, seed, readSaved } = harness(t, {
    coreValidate: (profile, name, root) => validateComponentProfile(profile, { name, root }),
  });
  const profile = enabled();
  seed(profile);
  profile.mount.extraReadOnly = [path.join(os.homedir(), '.claude')];
  const refused = await serve(request('PUT', '/api/sandbox/components/pages', owner, profile));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.reason, 'INVALID_SANDBOX_PROFILE');
  assert.match(refused.body.error.message, /credentials/);
  assert.deepEqual(readSaved('pages').mount.extraReadOnly, []);
});

test('the Core save subprocess rejects credential mounts and returns JSON', async t => {
  const { zylosDir, profileFile, seed } = harness(t);
  const profile = defaultProfile('pages');
  seed(profile);
  const before = fs.readFileSync(profileFile('pages'), 'utf8');
  profile.mount.extraReadOnly = [path.join(zylosDir, '.env')];
  const execute = promisify(execFile);
  const core = createCoreSandbox({
    zylosDir,
    coreDirectory: () => fileURLToPath(new URL('../../../../../../cli/lib/', import.meta.url)),
    execute: (file, args, options) => execute(file, args, {
      ...options,
      env: { ...options.env, PATH: '/usr/bin:/bin' },
    }),
  });
  await assert.rejects(core.updateSandboxProfile('pages', profile),
    { code: 'INVALID_SANDBOX_PROFILE', message: /credentials/ });
  assert.equal(fs.readFileSync(profileFile('pages'), 'utf8'), before);
});

test('a failed reload answers 503 GATEWAY_RELOAD_FAILED with the exact reason, and the profile stays written', async t => {
  const cases = [
    ['gateway answered with a failure', { gatewayAnswer: { kind: 'response', status: 500, body: { error: 'apply_failed', reason: 'GATEWAY_APPLY_FAILED', message: 'bad rule' } } }, 'GATEWAY_APPLY_FAILED'],
    ['gateway answered non-2xx without a reason', { gatewayAnswer: { kind: 'response', status: 422, body: null } }, 'GATEWAY_APPLY_FAILED'],
    ['socket refused and PM2 shows the gateway stopped', { gatewayAnswer: { kind: 'refused', code: 'ECONNREFUSED' }, pm2Status: async () => 'stopped' }, 'GATEWAY_UNREACHABLE'],
    ['socket missing and the gateway is not in PM2', { gatewayAnswer: { kind: 'refused', code: 'ENOENT' }, pm2Status: async () => null }, 'GATEWAY_UNREACHABLE'],
    ['socket refused but PM2 still shows it online', { gatewayAnswer: { kind: 'refused', code: 'ECONNREFUSED' }, pm2Status: async () => 'online' }, 'GATEWAY_RELOAD_TIMEOUT'],
    ['socket refused and PM2 cannot be asked', { gatewayAnswer: { kind: 'refused', code: 'ENOENT' }, pm2Status: async () => { throw new Error('pm2 down'); } }, 'GATEWAY_RELOAD_TIMEOUT'],
    ['request timed out', { gatewayAnswer: { kind: 'timeout' } }, 'GATEWAY_RELOAD_TIMEOUT'],
    ['connection broke mid-request', { gatewayAnswer: { kind: 'broken', code: 'ECONNRESET' } }, 'GATEWAY_RELOAD_TIMEOUT'],
  ];
  for (const [label, options, reason] of cases) {
    const { serve, readSaved } = harness(t, { ...options, assigned: true });
    const res = await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
    assert.equal(res.status, 503, label);
    assert.equal(res.body.error.code, 'GATEWAY_RELOAD_FAILED', label);
    assert.equal(res.body.error.reason, reason, label);
    assert.equal(res.body.error.saved, true, label);
    assert.deepEqual(readSaved('pages'), enabled(), label);

    const retry = await serve(request('POST', '/api/sandbox/reload', owner, { source: 'component:pages' }));
    assert.equal(retry.status, 503, label);
    assert.equal(retry.body.error.reason, reason, label);
  }
});

test('reload accepts only an installed component as its source', async t => {
  const { serve, calls } = harness(t);
  assert.equal((await serve(request('POST', '/api/sandbox/reload', owner, {}))).status, 200);
  assert.equal((await serve(request('POST', '/api/sandbox/reload', owner, { source: 'component:pages' }))).status, 200);
  for (const source of ['component:nope', 'pages', 'component:../x']) {
    assert.equal((await serve(request('POST', '/api/sandbox/reload', owner, { source }))).status, 400, source);
  }
  assert.equal((await serve(request('POST', '/api/sandbox/reload', owner, { source: 'component:pages', force: true }))).status, 400);
  assert.deepEqual(calls.reload, [{}, { source: 'component:pages' }]);
});

test('denied entries are listed exactly as the gateway wrote them', async t => {
  const { serve, writeDenied } = harness(t);
  writeDenied([
    { id: 'old', source: 'component:pages', action: 'network.connect', target: 'a.example.com', reasonCode: 'DOMAIN_NOT_ALLOWED', grantable: true, firstSeen: '2026-12-08T01:00:00Z', lastSeen: '2026-12-08T01:00:00Z', count: 1 },
    { id: 'new', source: 'component:pages', action: 'mount.read', target: '/home/owner/.ssh', reasonCode: 'FIXED_BOUNDARY', grantable: false, firstSeen: '2026-12-08T01:00:00Z', lastSeen: '2026-12-08T02:00:00Z', count: 7 },
  ]);
  const res = await serve(request('GET', '/api/sandbox/denied', owner));
  assert.deepEqual(res.body.items.map(item => [item.id, item.grantable, item.count]), [['new', false, 7], ['old', true, 1]]);
});

test('a fixed-boundary refusal cannot be granted and leaves the profile alone', async t => {
  const { serve, calls, readSaved, writeDenied } = harness(t, { assigned: true });
  await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  calls.reload.length = 0;
  writeDenied([{ id: 'fixed', source: 'component:pages', action: 'dashboard.api', target: 'POST /api/keys', reasonCode: 'API_NOT_ALLOWED', grantable: false, firstSeen: 'a', lastSeen: 'b', count: 3 }]);
  const res = await serve(request('POST', '/api/sandbox/denied/fixed/grant', owner));
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'not_grantable');
  assert.deepEqual(readSaved('pages'), enabled());
  assert.equal(calls.reload.length, 0);
});

test('a grantable domain refusal is written into the profile and reloaded', async t => {
  const { serve, calls, readSaved, writeDenied } = harness(t, { assigned: true });
  await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  calls.reload.length = 0;
  writeDenied([{ id: 'dom', source: 'component:pages', action: 'network.connect', target: 'api.example.com', reasonCode: 'PERMISSION_DENIED', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 2 }]);
  const res = await serve(request('POST', '/api/sandbox/denied/dom/grant', owner));
  assert.equal(res.status, 200);
  assert.equal(res.body.effect, 'immediate');
  assert.deepEqual(readSaved('pages').network.allowDomains, ['api.example.com']);
  assert.deepEqual(calls.reload, [{ source: 'component:pages' }]);
});

test('RPC grants update only the matching field and automatic upgrades require acknowledgement', async t => {
  const { serve, calls, readSaved, writeDenied } = harness(t, { assigned: true });
  const initial = enabled({ control: { allowActions: [], hostedTargets: ['mapped:room'] } });
  await serve(request('PUT', '/api/sandbox/components/pages', owner, initial));
  calls.reload.length = 0;
  const entry = { source: 'component:pages', reasonCode: 'RPC_NOT_ALLOWED', grantable: false };
  writeDenied([
    { ...entry, id: 'notice', action: 'c4.control', target: 'enqueue' },
    { ...entry, id: 'upgrade', action: 'component.upgrade', target: 'upgrade' },
    { ...entry, id: 'send', action: 'c4.send', target: 'pages' },
    { ...entry, id: 'namespace', action: 'c4.db', target: 'unknown' },
  ]);
  const listed = await serve(request('GET', '/api/sandbox/denied', owner));
  assert.deepEqual(listed.body.items.map(({ id, grantable }) => [id, grantable]),
    [['notice', true], ['upgrade', true], ['send', false], ['namespace', false]]);
  assert.equal(Object.hasOwn(listed.body.items[0], 'currentHost'), false);
  const grant = (id, body) => serve(request('POST', `/api/sandbox/denied/${id}/grant`, owner, body));
  for (const id of ['send', 'namespace']) {
    const refusal = await grant(id);
    assert.equal(refusal.status, 403);
    assert.equal(refusal.body.error.code, 'not_grantable');
  }
  for (const input of [null, { acknowledged: false }, { acknowledged: 'true' }]) {
    const refusal = await grant('upgrade', input);
    assert.equal(refusal.status, 400);
    assert.equal(refusal.body.error.code, 'auto_upgrade_ack_required');
  }
  assert.deepEqual(readSaved('pages'), initial);
  assert.deepEqual(calls.reload, []);
  const notice = await grant('notice');
  assert.equal(notice.status, 200);
  assert.deepEqual(notice.body.granted, { id: 'notice', field: 'control.allowActions', value: 'enqueue' });
  const withNotice = { ...initial, control: { ...initial.control, allowActions: ['enqueue'] } };
  assert.deepEqual(readSaved('pages'), withNotice);
  const upgrade = await grant('upgrade', { acknowledged: true });
  assert.equal(upgrade.status, 200);
  assert.deepEqual(upgrade.body.granted, { id: 'upgrade', field: 'autoUpgrade', value: true });
  assert.deepEqual(readSaved('pages'), { ...withNotice, autoUpgrade: true });
  assert.deepEqual(calls.reload, [{ source: 'component:pages' }, { source: 'component:pages' }]);
});

test('a hosted notice grant records only the exact source and refuses a stale hosting relationship', async t => {
  let host = 'origin';
  const target = 'mapped:room';
  const { serve, calls, readSaved, writeDenied } = harness(t, { assigned: true, lifecycle: {
    controlTarget: async (name, group) => name === 'pages' && group === target && host
      ? { hostedSource: group, sessionGroup: host } : null,
  } });
  await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  const denial = { id: 'notice', source: 'component:pages', action: 'c4.control', target,
    reasonCode: 'CROSS_CHANNEL_FORBIDDEN', grantable: true };
  writeDenied([denial]);
  const load = () => serve(request('GET', '/api/sandbox/denied', owner));
  const grant = () => serve(request('POST', '/api/sandbox/denied/notice/grant', owner));
  assert.equal((await load()).body.items[0].currentHost, 'origin');
  host = null;
  calls.reload.length = 0;
  assert.equal((await load()).body.items[0].currentHost, null);
  assert.equal((await grant()).body.error.code, 'hosted_target_unavailable');
  assert.deepEqual(calls.reload, []);
  host = 'other:room';
  const result = await grant();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.granted, { id: 'notice', field: 'control.hostedTargets', value: target });
  assert.deepEqual(readSaved('pages').control, { allowActions: [], hostedTargets: [target] });
  assert.deepEqual(calls.reload, [{ source: 'component:pages' }]);
  assert.equal((await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled({
    control: { allowActions: [], hostedTargets: [] },
  })))).status, 200);
  assert.deepEqual(readSaved('pages').control, { allowActions: [] });
});

test('a refused Dashboard API read is granted through the grant route table, scoped to the own channel', async t => {
  const { serve, calls, readSaved, writeDenied } = harness(t, { assigned: true });
  const before = enabled();
  before.dashboardApi.push({ action: 'schedules.read', scope: { channel: '*' } });
  assert.equal((await serve(request('PUT', '/api/sandbox/components/pages', owner, before))).status, 200);
  calls.reload.length = 0;
  writeDenied([
    { id: 'usage', source: 'component:pages', action: 'dashboard.api', target: 'GET /api/usage/series', reasonCode: 'PERMISSION_DENIED', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'group', source: 'component:pages', action: 'dashboard.api', target: 'GET /api/groups/telegram/runs', reasonCode: 'PERMISSION_DENIED', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
  ]);
  const usage = await serve(request('POST', '/api/sandbox/denied/usage/grant', owner));
  assert.equal(usage.status, 200);
  assert.deepEqual(usage.body.granted, { id: 'usage', field: 'dashboardApi', value: { action: 'usage.read' } });
  assert.deepEqual(readSaved('pages').dashboardApi, [...before.dashboardApi, { action: 'usage.read' }]);
  const group = await serve(request('POST', '/api/sandbox/denied/group/grant', owner));
  assert.equal(group.status, 200);
  assert.deepEqual(readSaved('pages').dashboardApi,
    [...before.dashboardApi, { action: 'usage.read' }, { action: 'groups.read', scope: { channel: 'pages' } }]);
  assert.deepEqual(calls.reload, [{ source: 'component:pages' }, { source: 'component:pages' }]);
});

test('grants that do not map to a profile rule, or name another component, are refused', async t => {
  const { serve, writeDenied, readSaved } = harness(t, { assigned: true });
  await serve(request('PUT', '/api/sandbox/components/pages', owner, enabled()));
  writeDenied([
    { id: 'tier3', source: 'component:pages', action: 'dashboard.api', target: 'GET /api/keys', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'messages', source: 'component:pages', action: 'dashboard.api', target: 'GET /api/groups/telegram/messages', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'write', source: 'component:pages', action: 'dashboard.api', target: 'POST /api/groups', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'port', source: 'component:pages', action: 'network.connect', target: 'api.example.com:443', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'send', source: 'component:pages', action: 'messaging.send', target: 'telegram', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'control', source: 'component:pages', action: 'control.action', target: 'groups.restart', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'odd', source: 'component:pages', action: 'mount.write', target: '/srv', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
    { id: 'other', source: 'component:ghost', action: 'network.connect', target: 'x.example.com', reasonCode: 'X', grantable: true, firstSeen: 'a', lastSeen: 'b', count: 1 },
  ]);
  for (const id of ['tier3', 'messages', 'write', 'port', 'send', 'control', 'odd']) {
    const res = await serve(request('POST', `/api/sandbox/denied/${id}/grant`, owner));
    assert.equal(res.status, 400, id);
    assert.equal(res.body.error.code, 'grant_unsupported', id);
  }
  assert.equal((await serve(request('POST', '/api/sandbox/denied/other/grant', owner))).status, 404);
  assert.equal((await serve(request('POST', '/api/sandbox/denied/missing/grant', owner))).status, 404);
  assert.deepEqual(readSaved('pages'), enabled());
});

test('detail shows the saved profile, the SKILL.md request preview and the run state', async t => {
  const { serve, zylosDir, seed } = harness(t, { skill: { lifecycle: { service: { name: 'zylos-pages' } },
    sandbox: { env: ['PAGES_TOKEN'], domains: ['API.example.com', '*'], public_web: { routes: ['/', '/hooks'] },
      dashboard_api: [{ action: 'instance.read' }, { action: 'groups.read', scope: 'own_channel' }, { action: 'keys.write' }] } } });
  const before = await serve(request('GET', '/api/sandbox/components/pages', owner));
  assert.equal(before.status, 200);
  assert.equal(before.body.profile, null);
  assert.equal(before.body.isolation.state, 'unisolated');
  assert.deepEqual(before.body.preview.profile.dashboardApi, [{ action: 'instance.read' }]);
  assert.deepEqual(before.body.preview.profile.messaging, { outboundChannels: ['pages'] });
  assert.deepEqual(before.body.preview.profile.network.allowDomains, []);
  assert.deepEqual(before.body.preview.requested, { env: ['PAGES_TOKEN'], domains: ['api.example.com', '*'], publicWeb: ['/', '/hooks'],
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'pages' } }] });
  assert.equal(before.body.paths.root, zylosDir);

  fs.mkdirSync(path.join(zylosDir, 'sandbox', 'run'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, 'sandbox', 'run', 'r1.json'), JSON.stringify({ id: 'r1', kind: 'component',
    target: 'component:pages', state: 'failed', startedAt: '2026-12-08T01:00:00Z', lastError: 'bwrap: setting up uid map: Permission denied',
    profileHash: launchHash(enabled()) }));
  seed();
  const after = await serve(request('GET', '/api/sandbox/components/pages', owner));
  assert.equal(after.body.isolation.state, 'blocked');
  assert.match(after.body.isolation.lastError, /uid map/);
  const list = await serve(request('GET', '/api/sandbox/components', owner));
  assert.deepEqual(list.body.items.map(item => [item.name, item.state]), [['pages', 'blocked'], ['telegram', 'unisolated']]);
});

test('a host component reports the grants it holds without its profile, and saving one reapplies them', async t => {
  const saved = [];
  let failing = false;
  let zylosDir;
  // Core's rule, as a stub: the saved (or default) profile's grants plus the non-sensitive actions SKILL.md requests.
  const hostGrants = async name => {
    if (failing) throw new Error('components.json unreadable');
    const file = path.join(zylosDir, 'sandbox', 'profiles', 'components', `${name}.json`);
    const profile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : defaultProfile(name);
    const grants = [...profile.dashboardApi];
    for (const action of ['groups.counts', 'usage.read']) if (!grants.some(grant => grant.action === action)) grants.push({ action });
    return grants;
  };
  const fixture = harness(t, {
    skill: { sandbox: { dashboard_api: ['groups.counts', 'usage.read', { action: 'groups.read', scope: 'own_channel' }] } },
    lifecycle: { hostGrants, profileSaved: async name => { saved.push(name); } },
  });
  ({ zylosDir } = fixture);
  const { serve } = fixture;
  const detail = async () => (await serve(request('GET', '/api/sandbox/components/pages', owner))).body.hostDefaults;
  assert.deepEqual(await detail(), [{ action: 'groups.counts' }, { action: 'usage.read' }]);

  // An owner grant of a requested non-sensitive action still holds on the host if it is unchecked later; a sensitive
  // one holds only through the profile.
  const own = { ...defaultProfile('pages'), dashboardApi: [{ action: 'instance.read' }, { action: 'groups.counts' },
    { action: 'groups.read', scope: { channel: 'pages' } }] };
  const put = await serve(request('PUT', '/api/sandbox/components/pages', owner, own));
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.hostDefaults, [{ action: 'groups.counts' }, { action: 'usage.read' }]);
  assert.deepEqual(saved, ['pages']);

  fixture.seed({ ...own, enabled: true });
  const assigned = await serve(request('PUT', '/api/sandbox/components/pages', owner, { ...own, enabled: true }));
  assert.equal(assigned.body.hostDefaults, null);
  assert.equal(await detail(), null);
  assert.deepEqual(saved, ['pages', 'pages']);

  const unassigned = await serve(request('PUT', '/api/sandbox/components/pages', owner, own));
  assert.equal(unassigned.status, 200);
  assert.deepEqual(fixture.calls.updates, ['pages']);
  assert.equal(fixture.readSaved('pages').enabled, false);
  assert.deepEqual(saved, ['pages', 'pages', 'pages']);
  failing = true;
  assert.equal(await detail(), null);
});

test('restart restarts only the component service; unknown components and components without one are refused', async t => {
  const { serve, calls } = harness(t);
  const res = await serve(request('POST', '/api/sandbox/components/pages/restart', owner));
  assert.equal(res.status, 200);
  assert.deepEqual(calls.restarts, ['zylos-pages']);
  assert.equal((await serve(request('POST', '/api/sandbox/components/ghost/restart', owner))).status, 404);
  const none = harness(t, { skill: {} });
  assert.equal((await none.serve(request('POST', '/api/sandbox/components/pages/restart', owner))).status, 409);
  assert.deepEqual(none.calls.restarts, []);
});

test('gateway restart waits for the admin socket health check', async t => {
  const { serve, calls } = harness(t);
  const res = await serve(request('POST', '/api/sandbox/gateway/restart', owner));
  assert.equal(res.status, 200);
  assert.equal(res.body.ready, true);
  assert.equal(calls.gatewayRestarts, 1);
});

test('Host profiles cannot be enabled by saving them', async t => {
  const { serve, seed, profileFile, calls } = harness(t);
  const endpoint = '/api/sandbox/components/pages';
  const refuse = async () => {
    const response = await serve(request('PUT', endpoint, owner, enabled()));
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, 'sandbox_switch_required');
  };
  await refuse();
  assert.equal(fs.existsSync(profileFile('pages')), false);
  seed(defaultProfile('pages'));
  const before = fs.readFileSync(profileFile('pages'), 'utf8');
  await refuse();
  assert.equal(fs.readFileSync(profileFile('pages'), 'utf8'), before);
  assert.equal(calls.reload.length, 0);
});

test('saving and restarting a component with an active switch return the admission conflict', async t => {
  let restartChecks = 0;
  const endpoint = '/api/sandbox/components/pages';
  const { serve, seed, profileFile, zylosDir, calls } = harness(t, { lifecycle: {
    async withAdmission(name, operation) {
      if (!operation) restartChecks += 1;
      return withComponentAdmission(zylosDir, name, () => {
        assertComponentAdmission(zylosDir, name);
        return operation?.();
      });
    },
  } });
  seed(defaultProfile('pages'));
  const before = fs.readFileSync(profileFile('pages'), 'utf8');
  operations.begin(zylosDir, 'pages', { kind: 'switch', opId: 'switch-active', phase: 'preparing',
    initiator: 'cli', request: { approval: 'approved-digest', decline: [] } });
  for (const [method, target] of [['PUT', endpoint], ['POST', endpoint + '/restart']]) {
    const conflict = await serve(request(method, target, owner));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'operation_in_progress');
  }
  assert.equal(restartChecks, 1);
  assert.equal(calls.restarts.length, 0);
  assert.equal(calls.reload.length, 0);
  assert.equal(fs.readFileSync(profileFile('pages'), 'utf8'), before);
});

test('restart reports a switch that starts during service lookup as an admission conflict', async t => {
  let checks = 0;
  const { serve, zylosDir, calls } = harness(t, { lifecycle: {
    async withAdmission(name) {
      checks += 1;
      if (checks === 2) {
        operations.begin(zylosDir, name, { kind: 'switch', opId: 'switch-active', phase: 'preparing',
          initiator: 'cli', request: { approval: 'approved-digest', decline: [] } });
      }
      assertComponentAdmission(zylosDir, name);
    },
  } });
  const restart = await serve(request('POST', '/api/sandbox/components/pages/restart', owner));
  assert.equal(restart.status, 409);
  assert.equal(restart.body.error.code, 'operation_in_progress');
  assert.equal(calls.restarts.length, 0);
});

for (const corrupt of [false, true]) {
  test(`restart rechecks ${corrupt ? 'unreadable' : 'pending'} upgrade state after service lookup`, async t => {
    let checks = 0;
    let clear;
    const coreDirectory = () => new URL('../../../../../../cli/lib', import.meta.url).pathname;
    const { serve, zylosDir, calls } = harness(t, { lifecycle: {
      async withAdmission(name) {
        if (++checks === 2) clear = upgradeRestartState(zylosDir, { corrupt });
        return createCoreSandbox({ zylosDir, coreDirectory }).withAdmission(name);
      },
    } });
    const restart = () => serve(request('POST', '/api/sandbox/components/pages/restart', owner));
    assert.deepEqual(await admissionResponse(restart), expectedRestartAdmission(corrupt));
    assert.equal(checks, 2);
    assert.deepEqual(calls.restarts, []);
    clear();
    assert.equal((await restart()).status, 200);
    assert.deepEqual(calls.restarts, ['zylos-pages']);
  });
}

function switchHarness(t, lifecycle = {}) {
  const tasksDigest = 'preview-tasks-digest';
  const requested = [{ id: 'domain:api.example.com' }, { id: 'domain:*' }];
  const ids = requested.map(item => item.id);
  const endpoint = '/api/sandbox/components/pages';
  const { serve, seed, calls, zylosDir } = harness(t, { lifecycle: {
    previewSwitch: async (name, declines = []) => {
      if (name === 'telegram') return { eligible: false, reason: 'HOST_SERVICES_MISMATCH', items: [] };
      if (declines.some(id => !ids.includes(id))) {
        throw Object.assign(new Error('Unknown decline'), { code: 'invalid_decline' });
      }
      return { eligible: true, reason: null, items: requested, approvalDigest: 'approved-digest', tasksDigest };
    },
    componentOperations: async () => operations,
    ...lifecycle,
  } });
  const confirm = (input = { items: ids, tasksDigest }, base = endpoint) => serve(request('POST', base + '/switch', owner, input));
  return { confirm, detail: () => serve(request('GET', endpoint, owner)), seed, calls, ids, zylosDir, tasksDigest };
}

test('switch validates the complete permission set before reserving an operation', async t => {
  const { confirm, detail, seed, calls, ids } = switchHarness(t, {
    componentOperations: async () => ({ read: () => null, begin: () => assert.fail('Unexpected begin') }),
  });
  assert.equal((await detail()).body.switch.items.length, 2);
  assert.equal(calls.probes, 0);
  for (const invalid of [{}, { items: 'wrong' }, { items: ids, digest: 'wrong' }]) {
    assert.equal((await confirm(invalid)).status, 400);
  }
  const unknown = await confirm({ items: ids, decline: ['domain:unknown.example.com'] });
  assert.equal(unknown.body.error.code, 'unknown_item');
  const changed = await confirm({ items: ids.slice(1) });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, 'switch_items_changed');
  const ineligible = await confirm({ items: [] }, '/api/sandbox/components/telegram');
  assert.equal(ineligible.status, 409);
  assert.equal(ineligible.body.error.code, 'switch_not_eligible');
  assert.equal(ineligible.body.error.reason, 'HOST_SERVICES_MISMATCH');
  seed();
  assert.equal((await confirm()).body.error.code, 'already_sandboxed');
});

test('Dashboard refuses switching a Host provider before reserving an operation', async t => {
  const { serve, zylosDir, profileFile } = harness(t, { lifecycle: {
    previewSwitch: (name, declines) => previewSandboxSwitch(zylosDir, name, { declines, probeSupport: false, bindSource: false }),
    componentOperations: async () => assert.fail('Ineligible switch reserved an operation'),
  } });
  const directory = path.join(zylosDir, '.claude/skills/pages');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), [
    '---', 'name: pages', 'provides:', '  protocol: 1', '  target: 127.0.0.1:4600', '  capabilities: [stt]',
    'lifecycle:', '  service:', '    entry: main.js', 'sandbox:', '---', '',
  ].join('\n'));
  const result = await serve(request('POST', '/api/sandbox/components/pages/switch', owner, { items: [] }));
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, 'switch_not_eligible');
  assert.equal(result.body.error.reason, 'PROVIDER_HOST_REQUIRED');
  assert.equal(fs.existsSync(profileFile('pages')), false);
});

test('switch detail includes an upstream proxy warning only for eligible Host components when available', async t => {
  let warning = 'Check the upstream proxy configuration';
  let checks = 0;
  const logs = [];
  const { serve, seed } = harness(t, { lifecycle: {
    previewSwitch: async name => ({ eligible: name === 'pages', reason: name === 'pages' ? null : 'HOST_SERVICES_MISMATCH', items: [] }),
    proxyWarning: async () => {
      checks += 1;
      if (warning instanceof Error) throw warning;
      return warning;
    },
    log: message => logs.push(message),
  } });
  const detail = name => serve(request('GET', '/api/sandbox/components/' + name, owner));
  assert.equal((await detail('pages')).body.switch.proxyWarning, warning);
  assert.equal(Object.hasOwn((await detail('telegram')).body.switch, 'proxyWarning'), false);
  assert.equal(checks, 1);
  warning = null;
  assert.equal(Object.hasOwn((await detail('pages')).body.switch, 'proxyWarning'), false);
  warning = new Error('Proxy check failed');
  const failedCheck = await detail('pages');
  assert.equal(failedCheck.status, 200);
  assert.equal(Object.hasOwn(failedCheck.body.switch, 'proxyWarning'), false);
  assert.deepEqual(logs, ['[sandbox] could not check upstream proxy settings']);
  seed();
  assert.equal((await detail('pages')).body.switch, null);
  assert.equal(checks, 3);
});

test('switch starts a worker and returns the public operation after it is claimed', async t => {
  let input, root;
  const { confirm, detail, ids, seed, calls, tasksDigest } = switchHarness(t, {
    componentOperations: async () => ({
      ...operations,
      begin(dir, name, request) {
        root = dir;
        input = request;
        return operations.begin(dir, name, request);
      },
    }),
    launchSwitchWorker: async (name, opId) => { operations.claim(root, name, opId); },
  });
  assert.equal((await detail()).body.operation, null);
  const accepted = await confirm({ items: [...ids].reverse(), decline: ['domain:*'], tasksDigest });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.ok, true);
  const acceptedOpId = input.opId;
  assert.equal(input.kind, 'switch');
  assert.equal(input.initiator, 'dashboard');
  assert.equal(input.phase, 'pending');
  assert.deepEqual(input.request, { approval: 'approved-digest', decline: ['domain:*'] });
  assert.equal(accepted.body.operation.opId, acceptedOpId);
  assert.equal(accepted.body.operation.phase, 'preparing');
  assert.equal(Object.hasOwn(accepted.body.operation, 'request'), false);
  assert.equal((await detail()).body.operation.opId, acceptedOpId);
  const acceptedRecord = operations.readRecord(root, 'pages');
  const conflict = await confirm();
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'operation_in_progress');
  assert.deepEqual(operations.readRecord(root, 'pages'), acceptedRecord);
  assert.equal(calls.reload.length, 0);
  seed();
  const sandboxed = await detail();
  assert.equal(sandboxed.body.switch, null);
  assert.equal(sandboxed.body.operation.opId, acceptedOpId);
});

test('switch reports Core upgrade state without starting the worker', async t => {
  let workers = 0;
  const { confirm, zylosDir } = switchHarness(t, {
    launchSwitchWorker: (name, opId) => {
      workers += 1;
      operations.claim(zylosDir, name, opId);
    },
  });
  const marker = path.join(zylosDir, '.zylos/upgrade/active.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '{}');

  assert.deepEqual(await admissionResponse(confirm), [409, {
    code: 'UPGRADE_IN_PROGRESS', message: 'Core is being upgraded.', phase: 'install',
  }]);
  fs.unlinkSync(marker);
  for (const corrupt of [false, true]) {
    const clear = upgradeRestartState(zylosDir, { corrupt });
    assert.deepEqual(await admissionResponse(confirm), expectedRestartAdmission(corrupt));
    assert.equal(operations.readRecord(zylosDir, 'pages'), null);
    assert.equal(workers, 0);
    clear();
  }
  assert.equal((await confirm()).status, 202);
  assert.equal(workers, 1);
});

test('switch expires an unclaimed operation when startup fails or times out', async t => {
  for (const shouldThrow of [true, false]) {
    const { confirm, detail } = switchHarness(t, {
      switchClaimTimeoutMs: 15,
      launchSwitchWorker: async () => {
        if (shouldThrow) throw new Error('Launch failed');
      },
    });
    const failed = await confirm();
    assert.equal(failed.status, 502);
    assert.equal(failed.body.error.code, 'switch_start_failed');
    assert.equal((await detail()).body.operation.failure, 'SWITCH_START_FAILED');
  }
});

test('switch accepts a claim even if the launcher subsequently reports an error', async t => {
  let root;
  const { confirm } = switchHarness(t, {
    componentOperations: async () => ({
      ...operations,
      begin(dir, name, input) {
        root = dir;
        return operations.begin(dir, name, input);
      },
    }),
    launchSwitchWorker: async (name, opId) => {
      operations.claim(root, name, opId);
      throw new Error('Launcher failed after starting the worker');
    },
  });
  const result = await confirm();
  assert.equal(result.status, 202);
  assert.equal(result.body.operation.phase, 'preparing');
});

test('component detail separates requested inference quota and round-trips owner approval', async t => {
  const quota = { rpm: 60, concurrency: 2 };
  const { serve } = harness(t, {
    skill: { sandbox: { dashboard_api: [{ action: 'infer.use', quota }] } },
    coreValidate: (profile, name, root) => validateComponentProfile(profile, { name, root }),
  });
  const route = '/api/sandbox/components/pages';
  const detail = () => serve(request('GET', route, owner));
  const initial = await detail();
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body.inferQuota, { effective: { rpm: 30, concurrency: 2 }, source: 'default', requested: quota });
  assert.deepEqual(initial.body.preview.requested.dashboardApi, [{ action: 'infer.use' }]);
  const dashboardApi = [{ action: 'infer.use', quota }];
  const saved = await serve(request('PUT', route, owner, { ...defaultProfile('pages'), dashboardApi }));
  assert.equal(saved.status, 200);
  const approved = await detail();
  assert.deepEqual(approved.body.profile.dashboardApi, dashboardApi);
  assert.deepEqual(approved.body.inferQuota, { effective: quota, source: 'approved', requested: quota });
});

test('component detail reports no requested inference quota for an undeclared request', async t => {
  const { serve } = harness(t);
  const res = await serve(request('GET', '/api/sandbox/components/pages', owner));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.inferQuota, { effective: { rpm: 30, concurrency: 2 }, source: 'default', requested: null });
});

test('switch requires approval of the task list from the detail response', async t => {
  let tasksDigest = 'first-preview';
  let workers = 0;
  const { confirm, detail, zylosDir } = switchHarness(t, {
    previewSwitch: async () => ({ eligible: true, items: [], tasksDigest, approvalDigest: 'full-digest' }),
    launchSwitchWorker: (name, opId) => { workers++; operations.claim(zylosDir, name, opId); },
  });
  const initial = (await detail()).body.switch.tasksDigest;
  for (const stale of [undefined, initial, 'preview-with-new-task']) {
    tasksDigest = stale === initial ? 'preview-with-new-task' : 'preview-with-updated-task';
    const rejected = await confirm(stale === undefined ? { items: [] } : { items: [], tasksDigest: stale });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.error.code, 'switch_tasks_changed');
    assert.equal(operations.readRecord(zylosDir, 'pages'), null);
  }
  assert.equal(workers, 0);
  assert.equal((await confirm({ items: [], tasksDigest })).status, 202);
  assert.equal(workers, 1);
});
