import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROUTE_PERMISSIONS, SANDBOX_ORIGIN_METRICS, STREAM_CARRIERS } from '../../../../public/js/wb/dashboard-routes.js';
import { DASHBOARD_API_FORBIDDEN, dashboardApiAction } from '../../../../public/js/wb/sandbox-profile.js';
import { apiKeyRequestDecision, routePermission } from '../../api-key-scope.js';
import { dashboardRequestDecision } from '../../../../../../cli/lib/sandbox/dashboard-policy.js';
import { SseHub } from '../../sse.js';
import {
  INTERNAL_SOCKET, SANDBOX_ROUTES, createHostComponentHandler, createSandboxInternalHandler, hostContext,
  hostGrantsLost, listenSandboxInternal, sandboxContext, sandboxGroupView, sandboxInstanceView, sandboxOriginMetricsView, stripSandboxHeaders,
} from '../internal-channel.js';

const ALL = 'groups.control,groups.counts,groups.read,instance.read,schedules.read,usage.read';
const trusted = (actions = ALL, extra = {}) => ({
  'x-zylos-sandbox-source': 'component:telegram', 'x-zylos-sandbox-channel': 'telegram',
  'x-zylos-sandbox-actions': actions, ...extra,
});

function response() {
  return {
    status: null, body: null, headersSent: false, setHeader() {},
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

// Every handler records which route reached it; none of them checks permissions itself.
function harness(overrides = {}, options) {
  const calls = [];
  const handlers = Object.fromEntries(SANDBOX_ROUTES.map(route => [route.handler, async request => {
    calls.push({ handler: route.handler, params: request.params, headers: { ...request.req.headers }, context: request.context });
    request.res.writeHead(200);
    request.res.end('{}');
  }]));
  const handle = createSandboxInternalHandler({ ...handlers, ...overrides }, options);
  return {
    calls,
    async send(target, headers = trusted(), method = 'GET') {
      const res = response();
      await handle({ method, url: target, headers: { ...headers } }, res);
      return res;
    },
  };
}

test('sandbox context needs a component source and well-formed actions, and binds the channel to the source', () => {
  const context = sandboxContext(trusted('instance.read,groups.read,future.read'));
  assert.equal(context.component, 'telegram');
  assert.equal(context.channel, 'telegram');
  assert.deepEqual([...context.actions].sort(), ['groups.read', 'instance.read']);
  assert.equal(sandboxContext(trusted('instance.read', { 'x-zylos-sandbox-channel': undefined })).channel, null);
  for (const headers of [
    {},
    trusted('instance.read', { 'x-zylos-sandbox-source': undefined }),
    trusted('instance.read', { 'x-zylos-sandbox-source': 'telegram' }),
    trusted('instance.read', { 'x-zylos-sandbox-source': 'component:../x' }),
    trusted('instance.read', { 'x-zylos-sandbox-actions': undefined }),
    trusted(''),
    // Two copies of a header arrive joined with ", ".
    trusted('instance.read, groups.read'),
    trusted('instance.read,'),
    trusted('instance.read', { 'x-zylos-sandbox-channel': 'slack' }),
    trusted('instance.read', { 'x-zylos-sandbox-channel': 'telegram, telegram' }),
  ]) assert.equal(sandboxContext(headers), null, JSON.stringify(headers));
});

test('missing or malformed context is refused before any route is matched', async () => {
  const { calls, send } = harness();
  for (const headers of [{}, trusted(''), trusted('instance.read', { 'x-zylos-sandbox-source': 'component:slack' })]) {
    const res = await send('/api/instance', headers);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SANDBOX_CONTEXT_INVALID');
  }
  assert.equal(calls.length, 0);
});

test('protected and unlisted paths stay closed with every grant', async () => {
  const { calls, send } = harness();
  const closed = [
    '/api/sandbox/components', '/api/sandbox/denied', '/api/keys', '/api/keys/k1', '/api/auth/token',
    '/api/components', '/api/components/pages/upgrade', '/api/skills', '/api/observer/status', '/observer/stream',
    '/api/fleet', '/api/fleet/agents', '/fleet/other/api/instance', '/api/conversations', '/api/memory/file',
    '/api/groups/telegram%3Aa/messages', '/api/groups/telegram%3Aa/restarts/r1', '/api/usage/pricing',
    '/api/schedules/t1/history/raw', '/api/instance/runtime-options', '/api/instance/core-update',
    '/api//instance', '/api/instance/', '/api/settings/pricing',
  ];
  for (const forbidden of DASHBOARD_API_FORBIDDEN) closed.push(forbidden.replace('/*', '/x'));
  for (const target of closed) {
    const res = await send(target);
    assert.equal(res.status, 403, target);
    assert.equal(res.body.error.code, 'API_NOT_REGISTERED', target);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
    assert.equal((await send('/api/instance', trusted(), method)).status, 403, method);
  }
  assert.equal(calls.length, 0);
});

test('only the three registered group actions accept POST with the group control grant and channel', async () => {
  const { calls, send } = harness();
  const base = '/api/groups/telegram%3Aa/actions/';
  for (const action of ['restart', 'chop-chop', 'interrupt']) {
    const path = base + action;
    assert.equal((await send(path, trusted('groups.read'), 'POST')).body.error.code, 'API_NOT_ALLOWED');
    assert.equal((await send(path, trusted('groups.control', { 'x-zylos-sandbox-channel': undefined }), 'POST'))
      .body.error.code, 'SANDBOX_CHANNEL_REQUIRED');
    assert.equal((await send(path, trusted('groups.control'))).body.error.code, 'API_NOT_REGISTERED');
    assert.equal((await send(path, trusted('groups.control'), 'POST')).apiWrite, true);
  }
  assert.equal((await send(base + 'start', trusted(), 'POST')).body.error.code, 'API_NOT_REGISTERED');
  assert.deepEqual(calls.map(call => [call.handler, ...call.params]), ['restart', 'chop-chop', 'interrupt']
    .map(action => ['groupControl', 'telegram%3Aa', action]));
});

test('sandbox readiness forwards the handler response only for GET with instance.read', async () => {
  let ready = false;
  let calls = 0;
  const { send } = harness({
    healthReady({ res }) {
      calls++;
      res.writeHead(ready ? 200 : 503);
      res.end(JSON.stringify({ ready, reason: ready ? null : 'supervisor_unavailable' }));
    },
  });
  const target = '/api/health/ready';
  const noGrant = await send(target, trusted('groups.read'));
  assert.equal(noGrant.status, 403);
  assert.equal(noGrant.body.error.code, 'API_NOT_ALLOWED');
  const wrongMethod = await send(target, trusted('instance.read'), 'POST');
  assert.equal(wrongMethod.status, 403);
  assert.equal(wrongMethod.body.error.code, 'API_NOT_REGISTERED');
  assert.equal(calls, 0);

  const unavailable = await send(target, trusted('instance.read'));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.body, { ready: false, reason: 'supervisor_unavailable' });
  ready = true;
  const available = await send(target, trusted('instance.read'));
  assert.equal(available.status, 200);
  assert.deepEqual(available.body, { ready: true, reason: null });
  assert.equal(calls, 2);
});

test('each route is served by its own handler only when its grant and channel are present', async () => {
  const { calls, send } = harness();
  const cases = [
    ['/api/health', 'health', 'instance.read'], ['/api/instance', 'instance', 'instance.read'],
    ['/api/instance/resources?range=1h', 'resources', 'instance.read'], ['/api/groups?limit=1', 'groupList', 'groups.read'],
    ['/api/groups/counts', 'groupCounts', 'groups.counts'], ['/api/groups/activity', 'groupActivity', 'groups.read'],
    ['/api/groups/telegram%3Aa', 'group', 'groups.read'], ['/api/groups/telegram%3Aa/events', 'groupPart', 'groups.read'],
    ['/api/usage/summary', 'usageSummary', 'usage.read'], ['/api/usage/series', 'usageSeries', 'usage.read'],
    ['/api/schedules', 'scheduleList', 'schedules.read'], ['/api/schedules/t1', 'schedule', 'schedules.read'],
    ['/api/schedules/t1/history', 'scheduleHistory', 'schedules.read'],
    ['/api/stream', 'stream', 'instance.read,groups.counts'],
  ];
  for (const [target, handler, action] of cases) {
    calls.length = 0;
    const others = ALL.split(',').filter(name => !action.split(',').includes(name)).join(',');
    const refused = await send(target, trusted(others));
    assert.equal(refused.status, 403, target);
    assert.equal(refused.body.error.code, 'API_NOT_ALLOWED', target);
    assert.equal((await send(target, trusted(action.split(',')[0]))).status, 200, target);
    assert.deepEqual(calls.map(call => call.handler), [handler], target);
  }
  calls.length = 0;
  const unscoped = trusted(ALL, { 'x-zylos-sandbox-channel': undefined });
  for (const target of ['/api/groups', '/api/groups/activity', '/api/groups/telegram%3Aa',
    '/api/groups/telegram%3Aa/usage', '/api/schedules', '/api/schedules/t1', '/api/schedules/t1/history']) {
    const res = await send(target, unscoped);
    assert.equal(res.status, 403, target);
    assert.equal(res.body.error.code, 'SANDBOX_CHANNEL_REQUIRED', target);
  }
  assert.equal((await send('/api/instance', unscoped)).status, 200);
  assert.equal((await send('/api/groups/counts', unscoped)).status, 200);
  assert.deepEqual(calls.map(call => call.handler), ['instance', 'groupCounts']);
});

test('the stream needs instance reads or aggregate counts', async () => {
  const { calls, send } = harness();
  assert.equal((await send('/api/stream', trusted('stream.read'))).status, 403);
  assert.equal((await send('/api/stream', trusted('usage.read,schedules.read'))).status, 403);
  assert.equal((await send('/api/stream', trusted('groups.read'))).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await send('/api/stream', trusted('groups.counts', { 'x-zylos-sandbox-channel': undefined }))).status, 200);
  assert.equal(calls.length, 1);
});

test('credentials never reach an internal handler and the TCP listener drops all sandbox headers', async () => {
  const { calls, send } = harness();
  await send('/api/instance', trusted('instance.read', { authorization: 'Bearer zylos_st_x', cookie: 'session=x' }));
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers.cookie, undefined);

  const req = {
    headers: { host: 'h', authorization: 'Bearer b', ...trusted(), 'x-zylos-sandbox-other': '1' },
    rawHeaders: ['Host', 'h', 'X-Zylos-Sandbox-Source', 'component:telegram', 'Authorization', 'Bearer b',
      'x-zylos-sandbox-actions', ALL, 'X-ZYLOS-SANDBOX-CHANNEL', 'telegram'],
  };
  stripSandboxHeaders(req);
  assert.deepEqual(req.headers, { host: 'h', authorization: 'Bearer b' });
  assert.deepEqual(req.rawHeaders, ['Host', 'h', 'Authorization', 'Bearer b']);
});

test('the instance view keeps only the listed fields', () => {
  const view = sandboxInstanceView({
    agent: { name: 'felix', color: '#123456', avatar_version: 'v1', hash: 7, hue: 1, avatar: 'secret.png' },
    tz: 'UTC',
    public_address: { public_url: 'https://example.test', listen: { domain: 'localhost', protocol: 'http', port: 3800, extra: true }, extra: true },
    session_mode: { sessionMode: 'multi', transition: {}, globalGate: {}, blocked: {}, supervisor: 'x', lastCompleted: {}, lastEvents: [1] },
    default_runtime: 'claude', defaults: { model: 'm' }, versions: { zylos: {} }, runtimeHealth: { claude: {} },
    resources: { cpu: 1 }, services: { online: 1 },
    accounts: { claude: { email: 'owner@example.com' } }, supervisorPaused: true, autoRestarts: 3,
    operation_in_progress: { action: 'switch-runtime' }, subscription: 'max', apiKey: 'sk-x',
  });
  assert.deepEqual(view, {
    agent: { name: 'felix', color: '#123456', avatar_version: 'v1' }, tz: 'UTC', session_mode: { sessionMode: 'multi' },
    public_address: { public_url: 'https://example.test', listen: { domain: 'localhost', protocol: 'http', port: 3800 } },
    default_runtime: 'claude', defaults: { model: 'm' }, versions: { zylos: {} }, runtimeHealth: { claude: {} },
    resources: { cpu: 1 }, services: { online: 1 },
  });
});

test('Origin metrics are a route only while single-session mode is explicitly confirmed', async () => {
  assert.equal(SANDBOX_ORIGIN_METRICS.action, 'groups.counts');
  let single, reads = 0;
  const { calls, send } = harness({}, { singleSession: async () => { reads++; return single(); } });
  const unscoped = actions => trusted(actions, { 'x-zylos-sandbox-channel': undefined });

  single = () => true;
  assert.equal((await send('/api/groups/origin?include=', unscoped('groups.counts'))).status, 200);
  assert.deepEqual(calls.map(call => call.handler), ['originMetrics']);
  const others = ALL.split(',').filter(name => name !== 'groups.counts').join(',');
  const refused = await send('/api/groups/origin', trusted(others));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'API_NOT_ALLOWED');
  // Only the literal Origin path is the metrics row; an encoded name, a sub-resource or another group keeps its route.
  calls.length = 0;
  for (const target of ['/api/groups/%6Frigin', '/api/groups/origin/usage', '/api/groups/telegram%3Aa']) {
    assert.equal((await send(target, trusted('groups.read'))).status, 200, target);
  }
  assert.deepEqual(calls.map(call => call.handler), ['group', 'groupPart', 'group']);

  // Anything but true, a rejection included, is the multi-session route table: the group detail row decides.
  for (const answer of [() => false, () => 'single', () => undefined, () => { throw new Error('unreadable'); }]) {
    single = answer;
    calls.length = 0;
    const counts = await send('/api/groups/origin', unscoped('groups.counts'));
    assert.equal(counts.status, 403);
    assert.equal(counts.body.error.code, 'API_NOT_ALLOWED');
    const channelless = await send('/api/groups/origin', unscoped(ALL));
    assert.equal(channelless.body.error.code, 'SANDBOX_CHANNEL_REQUIRED');
    assert.equal((await send('/api/groups/origin', trusted('groups.read'))).status, 200);
    assert.deepEqual(calls.map(call => call.handler), ['group']);
  }

  // The mode is read only for a request the Origin row matches.
  reads = 0;
  for (const target of ['/api/instance', '/api/groups/counts', '/api/groups/telegram%3Aa', '/api/groups/origin/usage']) {
    await send(target, trusted());
  }
  assert.equal(reads, 0);
  await send('/api/groups/origin', trusted());
  assert.equal(reads, 1);
  // Without a reader the Origin row never applies.
  const plain = harness();
  assert.equal((await plain.send('/api/groups/origin', unscoped('groups.counts'))).body.error.code, 'API_NOT_ALLOWED');
});

test('the Origin metrics view keeps only the listed fields', () => {
  const detail = {
    id: 'origin', displayName: '唯一会话', presence: 'running', side: 'running', channel: null,
    state: { kind: 'idle', since: null, stale: true, sampledAt: 5, lastState: 'idle', extra: 'x' },
    duration: 12, flags: { queued: { count: 1, oldestAt: 't', waitSeconds: 3 } }, mainAgent: 'idle', contextPct: 42.5,
    lastActivityAt: '2026-12-11T00:00:00.000Z', readAt: 9,
    runtimeInfo: { runtime: 'claude', model: 'opus', effort: 'high', runningVersion: '1', installedVersion: '2',
      update: { latest: '3' }, modelMatches: true, pendingRestart: true, secret: 'x' },
    effective: { runtime: 'claude', model: 'opus', effort: 'high', runtimeOverridden: false, modelOverridden: null, extra: 1 },
    preview: { text: 'telegram says hello' }, currentAction: { tool: 'Bash', message: 'telegram says hello' },
    tools: [{ name: 'Bash', detail: 'cat secrets' }], queue: { pending: { head: 'queued text' } },
    live: { last_message: 'x' }, raw: 'stored message', rawError: null, config: { a: 1 }, run: { runId: 'r', sessionId: 's' },
    launchConfig: { model: 'opus' }, target: {}, c4: {}, customModel: { label: 'x' }, rotationThreshold: 80, futureField: 'x',
  };
  assert.deepEqual(sandboxOriginMetricsView(detail), {
    id: 'origin', presence: 'running', side: 'running',
    state: { kind: 'idle', since: null, stale: true, sampledAt: 5, lastState: 'idle' },
    duration: 12, mainAgent: 'idle', contextPct: 42.5, readAt: 9,
    runtimeInfo: { runtime: 'claude', model: 'opus', effort: 'high', runningVersion: '1', installedVersion: '2',
      update: { latest: '3' }, pendingRestart: true, modelMatches: true },
    effective: { runtime: 'claude', model: 'opus', effort: 'high', runtimeOverridden: false, modelOverridden: null },
  });
  const empty = sandboxOriginMetricsView({ state: { kind: 'offline' } });
  assert.deepEqual(empty.state, { kind: 'offline', since: null });
  assert.equal(empty.contextPct, null);
  assert.equal(Object.hasOwn(empty.runtimeInfo, 'modelMatches'), false);
});

test('stream subscribers with a projection receive only what it returns', () => {
  const hub = new SseHub(60_000);
  const sink = () => {
    const chunks = [];
    return { chunks, writableLength: 0, on() {}, writeHead() {}, write(chunk) { chunks.push(chunk); return true }, end() {} };
  };
  const plain = sink(), scoped = sink();
  hub.addClient(plain);
  const client = hub.addClient(scoped, null, {
    project: (type, data, source) => type === 'groups' ? { n: source.n } : type === 'instance' ? { name: data.name } : undefined,
  });
  hub.broadcast('instance', { name: 'a', accounts: 1 });
  hub.broadcast('groups', { all: 9 }, { n: 2 });
  hub.broadcast('metric_update', { cpu: 1 });
  hub.broadcast('fleet', { agents: [] });
  hub.sendTo(client, 'history_changed', {});
  hub.closeAll();
  const events = chunks => chunks.filter(chunk => chunk.startsWith('id:')).map(chunk => chunk.split('\n').slice(1, 3).join('|'));
  assert.deepEqual(events(scoped.chunks), ['event: instance|data: {"name":"a"}', 'event: groups|data: {"n":2}']);
  assert.equal(events(plain.chunks).length, 4);
});

test('the internal socket is owner-only, replaces a stale socket and refuses a live or foreign one', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-int-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: req.url })); };
  const file = path.join(root, 'sandbox', INTERNAL_SOCKET);

  const server = await listenSandboxInternal(root, handler);
  assert.equal(fs.statSync(path.join(root, 'sandbox')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const body = await new Promise((resolve, reject) => {
    http.get({ socketPath: file, path: '/api/instance' }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject);
  });
  assert.deepEqual(body, { url: '/api/instance' });
  await assert.rejects(listenSandboxInternal(root, handler), { code: 'socket_busy' });
  await new Promise(resolve => server.close(resolve));

  // A socket left by a stopped process is replaced.
  const { createServer } = await import('node:net');
  const leftover = createServer();
  await new Promise(resolve => leftover.listen(path.join(root, 'leftover.sock'), resolve));
  fs.renameSync(path.join(root, 'leftover.sock'), file);
  leftover.close();
  const again = await listenSandboxInternal(root, handler);
  await new Promise(resolve => again.close(resolve));

  fs.writeFileSync(file, 'not a socket');
  await assert.rejects(listenSandboxInternal(root, handler), { code: 'unsafe_socket' });
  fs.rmSync(file);
  fs.chmodSync(path.join(root, 'sandbox'), 0o750);
  await assert.rejects(listenSandboxInternal(root, handler), { code: 'unsafe_directory' });
});

// The host component socket: the caller names itself, a stub stands in for Core's lookup and the gateway pre-checks.
function hostHarness({ grants = { openmax: [{ action: 'instance.read' }] }, resolve, admit = async () => null } = {}) {
  const calls = [], tracked = [], logs = [];
  const handlers = Object.fromEntries(SANDBOX_ROUTES.map(route => [route.handler, async request => {
    calls.push({ handler: route.handler, headers: { ...request.req.headers }, context: request.context });
    request.res.writeHead(200);
    request.res.end('{}');
  }]));
  const lookup = resolve ?? (async value => (Object.hasOwn(grants, value) ? { name: value, dashboardApi: grants[value] } : null));
  const handle = createHostComponentHandler(handlers, {
    resolve: lookup, admit, track: entry => tracked.push(entry), log: message => logs.push(message),
  });
  return {
    calls, tracked, logs,
    async send(target, headers = { 'x-zylos-component': 'openmax' }, method = 'GET') {
      const res = response();
      await handle({ method, url: target, headers: { ...headers } }, res);
      return res;
    },
  };
}

// Expand the route table's path patterns into representative literal paths, including alternatives.
function samplePaths(pattern) {
  const simplified = pattern.source.replace(/^\^|\$$/g, '').replaceAll('\\/', '/')
    .replace(/\(\?![^)]*\)/g, '').replaceAll('[^/]+', 'sample').replace(/\.[+*]/g, 'sample');
  const expand = text => {
    const group = /\((?:\?:)?([^()]*)\)(\?)?/.exec(text);
    if (!group) return [text];
    const choices = group[1].split('|');
    if (group[2]) choices.push('');
    return choices.flatMap(choice => expand(text.slice(0, group.index) + choice + text.slice(group.index + group[0].length)));
  };
  return expand(simplified);
}

test('each shared route agrees across custom keys, the gateway and both component sockets', async () => {
  const sandbox = harness();
  const openmax = [];
  const host = hostHarness({ grants: { openmax }, admit: async (req, component) =>
    dashboardRequestDecision(req.method, req.url, component).reasonCode ?? null });
  for (const [methods, pattern, permission, handler] of ROUTE_PERMISSIONS) {
    for (const method of methods) for (const target of samplePaths(pattern)) {
      const label = method + ' ' + target;
      assert.ok(pattern.test(target), pattern.source);
      const componentOnly = dashboardApiAction(permission)?.componentOnly === true;
      assert.deepEqual(routePermission(method, target), componentOnly ? null : permission, label);
      const alternatives = [permission].flat();
      assert.equal(apiKeyRequestDecision('none', method, target).allowed, false, label);
      assert.deepEqual(dashboardRequestDecision(method, target, 'openmax').grant?.key, handler ? permission : undefined, label);
      for (const action of alternatives) {
        assert.equal(apiKeyRequestDecision(action, method, target).allowed, !componentOnly, label);
        const rule = dashboardApiAction(action);
        openmax.splice(0, openmax.length, { action, ...(rule?.scoped && { scope: { channel: 'openmax' } }) });
        assert.equal((await host.send(target, undefined, method)).status, handler ? 200 : 403, label);
        assert.equal((await sandbox.send(target, trusted(action), method)).status, handler ? 200 : 403, label);
      }
      openmax.splice(0, openmax.length, { action: 'future.read' });
      assert.equal((await host.send(target, undefined, method)).status, 403, label);
      assert.equal((await sandbox.send(target, trusted('future.read'), method)).status, 403, label);
    }
  }
  const origin = SANDBOX_ORIGIN_METRICS.path;
  assert.equal(routePermission('GET', origin), 'groups.read');
  assert.equal(dashboardRequestDecision('GET', origin, 'openmax', { singleSession: () => true }).grant.key, 'groups.counts');
  const { send } = harness({}, { singleSession: () => true });
  assert.equal((await send(origin, trusted('groups.counts'))).status, 200);
  assert.equal((await send(origin, trusted('groups.read'))).status, 403);
});

test('the host socket refuses a request that names no component before looking anything up', async () => {
  let lookups = 0;
  const { calls, send } = hostHarness({ resolve: async () => { lookups++; return null; } });
  for (const headers of [{}, { 'x-zylos-component': '' }]) {
    const res = await send('/api/instance', headers);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'COMPONENT_IDENTITY_REQUIRED');
  }
  assert.equal(lookups, 0);
  // A lookup that finds no identity is refused the same way, never served as an anonymous caller.
  assert.equal((await send('/api/instance')).body.error.code, 'COMPONENT_IDENTITY_REQUIRED');
  assert.equal(calls.length, 0);
});

test('the host socket refuses when the component or its profile cannot be confirmed', async () => {
  const coded = code => Object.assign(new Error(code), { code });
  for (const [thrown, expected, logged] of [
    [coded('COMPONENT_IDENTITY_INVALID'), 'COMPONENT_IDENTITY_INVALID', false],
    [coded('INVALID_SANDBOX_PROFILE'), 'INVALID_SANDBOX_PROFILE', false],
    [coded('EACCES'), 'COMPONENT_IDENTITY_INVALID', true],
    [new Error('unexpected'), 'COMPONENT_IDENTITY_INVALID', true],
  ]) {
    const { calls, logs, send } = hostHarness({ resolve: async () => { throw thrown; } });
    const res = await send('/api/instance');
    assert.equal(res.status, 403, thrown.message);
    assert.equal(res.body.error.code, expected, thrown.message);
    assert.equal(logs.length, logged ? 1 : 0, thrown.message);
    assert.equal(calls.length, 0, thrown.message);
  }
});

test('the host socket ignores sandbox context and credentials sent by the caller', async () => {
  const { calls, send } = hostHarness();
  const forged = { 'x-zylos-component': 'openmax', ...trusted(ALL, { 'x-zylos-sandbox-channel': 'openmax',
    'x-zylos-sandbox-source': 'component:openmax' }), authorization: 'Bearer zylos_ak_x', cookie: 'session=x' };
  const refused = await send('/api/usage/summary', forged);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'API_NOT_ALLOWED');
  assert.equal((await send('/api/instance', forged)).status, 200);
  assert.equal(calls.length, 1);
  for (const name of Object.keys(calls[0].headers)) assert.ok(!name.startsWith('x-zylos-sandbox-'), name);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers.cookie, undefined);
  assert.deepEqual([...calls[0].context.actions], ['instance.read']);
  assert.equal(calls[0].context.channel, 'openmax');
});

test('the host socket serves only granted routes, its own channel scope and what the pre-checks admit', async () => {
  const admitted = [];
  const { calls, tracked, send } = hostHarness({
    grants: { openmax: [{ action: 'groups.counts' }, { action: 'future.read' },
      { action: 'groups.read', scope: { channel: 'telegram' } }, { action: 'schedules.read', scope: { channel: 'openmax' } }] },
    admit: async (req, name) => { admitted.push([req.url, name]); return req.url.includes('telegram') ? 'CROSS_CHANNEL_FORBIDDEN' : null; },
  });
  assert.equal((await send('/api/groups/counts')).status, 200);
  assert.equal((await send('/api/schedules')).status, 200);
  assert.equal((await send('/api/stream')).status, 200);
  // Another channel's scoped grant gives nothing.
  assert.equal((await send('/api/groups')).body.error.code, 'API_NOT_ALLOWED');
  assert.equal((await send('/api/instance')).body.error.code, 'API_NOT_ALLOWED');
  assert.equal((await send('/api/schedules/telegram-task')).body.error.code, 'CROSS_CHANNEL_FORBIDDEN');
  assert.equal((await send('/api/keys')).body.error.code, 'API_NOT_REGISTERED');
  assert.deepEqual(calls.map(call => call.handler), ['groupCounts', 'scheduleList', 'stream']);
  assert.ok(admitted.every(([, name]) => name === 'openmax'));
  assert.deepEqual(tracked.map(entry => [entry.component, entry.action, entry.events]), [
    ['openmax', 'groups.counts', null], ['openmax', 'schedules.read', null],
    ['openmax', STREAM_CARRIERS, { instance: false, groups: true, history_changed: true, fleet: false, metric_update: false }],
  ]);
});

test('host grants map to actions of the own channel, and a lost grant closes what relied on it', () => {
  const context = hostContext('openmax', [{ action: 'instance.read' }, { action: 'groups.read', scope: { channel: 'slack' } },
    { action: 'groups.read', scope: { channel: 'openmax' } }, { action: 'future.read' }]);
  assert.equal(context.source, 'component:openmax');
  assert.equal(context.channel, 'openmax');
  assert.deepEqual([...context.actions].sort(), ['groups.read', 'instance.read']);

  const stream = { action: STREAM_CARRIERS, events: { instance: true, groups: false } };
  assert.equal(hostGrantsLost(stream, new Set(['instance.read'])), false);
  assert.equal(hostGrantsLost(stream, new Set(['groups.counts'])), true);
  assert.equal(hostGrantsLost({ action: 'usage.read', events: null }, new Set(['usage.read'])), false);
  assert.equal(hostGrantsLost({ action: 'usage.read', events: null }, new Set()), true);
});

test('host streams close when a subscribed usage or history event loses its grant', () => {
  for (const [event, grant] of [['metric_update', 'usage.read'], ['history_changed', 'groups.counts']]) {
    const stream = { action: STREAM_CARRIERS, events: { instance: true, [event]: true } };
    assert.equal(hostGrantsLost(stream, new Set(['instance.read', grant])), false, event);
    assert.equal(hostGrantsLost(stream, new Set(['instance.read'])), true, event);
  }
});

// Every credential path is removed from a copy; the paths are listed here on their own.
test('sandboxGroupView removes every credential path from a copy and keeps everything else', () => {
  const B = 'credbsentnl1';
  const row = {
    id: 'telegram:own', displayName: 'Own', runtime: 'claude',
    config: { runtime: { ok: true }, credential: { configured: B }, credentialError: { code: 'CREDENTIAL_ERROR' } },
    launchConfig: { runtime: 'claude', credential: B }, target: { runtime: 'claude', credential: B },
    live: { runId: 'run-1', credential: B }, desired: { mode: 'inherit', credential: B, credentialName: B, credentialSource: 'group' },
    wait: { kind: 'auth_wait', credential: B, credentialName: B },
    flags: { queued: { count: 1 }, blocked: { reason: 'auth_failed', credential: B, credentialName: B } },
  };
  const before = structuredClone(row);
  const view = sandboxGroupView(row);
  assert.deepEqual(view, {
    id: 'telegram:own', displayName: 'Own', runtime: 'claude', config: { runtime: { ok: true } },
    launchConfig: { runtime: 'claude' }, target: { runtime: 'claude' }, live: { runId: 'run-1' }, desired: { mode: 'inherit' },
    wait: { kind: 'auth_wait' }, flags: { queued: { count: 1 }, blocked: { reason: 'auth_failed' } },
  });
  assert.deepEqual(row, before);
  // Missing or null parents, list items and non-objects pass through.
  assert.deepEqual(sandboxGroupView({ id: 'a', config: null, live: null, flags: { blocked: null } }),
    { id: 'a', config: null, live: null, flags: { blocked: null } });
  assert.deepEqual(sandboxGroupView({ id: 'b', flags: { blocked: { credential: B } } }), { id: 'b', flags: { blocked: {} } });
  assert.equal(sandboxGroupView(null), null);
});
