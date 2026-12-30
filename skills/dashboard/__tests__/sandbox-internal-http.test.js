import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { hashApiKey, hashPassword } from '../src/lib/auth.js';
import { componentAccess } from '../../../cli/commands/component-access.js';
import { StateEngine } from '../src/lib/state-engine.js';
import { EventLoopMonitor } from '../src/lib/event-loop-monitor.js';
import { publicationKey, SseHub } from '../src/lib/sse.js';
import { VersionChecker } from '../src/lib/version-checker.js';
import { defaultProfile } from '../public/js/wb/sandbox-profile.js';
import { createGroupActions } from '../src/lib/workbench/group-actions.js';
import { SupervisorAdmission } from '../../activity-monitor/scripts/supervisor-admission.js';
import { createTargetBindingBuilder } from '../../comm-bridge/scripts/c4-target-binding.js';
import { nudgeSession } from '../../../cli/lib/session-nudge.js';
import { dashboardBackend } from '../../../cli/lib/sandbox/gateway-backends.js';
import { gatewayRequest } from '../../../cli/lib/sandbox/gateway-client.js';
import { startSandboxGateway } from '../../../cli/lib/sandbox/host-gateway.js';
import { hashComponentProfile } from '../../../cli/lib/sandbox/profile.js';
import { prepareSandboxSocketDir, writeSandboxRun } from '../../../cli/lib/sandbox/run-record.js';
import { deniedGrant } from '../public/js/wb/sandbox-profile.js';

// HTTP integration of the sandbox internal channel: the real createServer handlers behind the internal socket and the
// host component socket (with Core's real identity lookup), and the TCP listener ignoring forged sandbox headers. Run for internal-channel, sandbox route table, instance view or
// stream projection changes. Private fixture root, random loopback port and a socket under the fixture; no CLI, PM2,
// tmux or production data. Requests have a 3s limit and the case a 20s limit.
test('the internal socket serves granted sandbox reads and TCP ignores sandbox headers', { timeout: 20000 }, async t => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-http-'));
  const data = path.join(fixtureRoot, 'components/dashboard');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    auth: { enabled: true, password: hashPassword('sandbox-test-password') },
  }));
  const previousRoot = process.env.ZYLOS_DIR;
  const group = 'telegram:own';
  const controls = [];
  const writes = [];
  let peerMatches = true;
  t.mock.module('../src/lib/host-peer.js', { namedExports: {
    checkHostPeer: async () => ({ peerMatches, peerPid: 42, executable: '/fixture/node',
      reason: peerMatches ? null : 'peer_pid_mismatch' }),
    checkGatewayPeer: async () => ({ peerMatches, peerPid: 42, executable: '/fixture/node',
      reason: peerMatches ? null : 'peer_pid_mismatch' }),
  } });
  const { listenHostComponent, listenSandboxInternal } = await import('../src/lib/sandbox/internal-channel.js');
  let currentRunId = 'run-1', restartRequests = [], mode = 'multi';
  const readMode = () => ({ mode });
  const admission = new SupervisorAdmission({
    store: { read: () => restartRequests, write: rows => { restartRequests = rows; } },
    db: { getModeTransition: () => null, getDrainFence: () => null },
    readMode,
    readRun: async sessionGroup => {
      assert.equal(sessionGroup, group);
      return { runId: currentRunId, sessionId: 'session-1', ready: true };
    },
  });
  admission.openEntry();
  const bindTarget = createTargetBindingBuilder({
    baseline: () => ({ sessionMode: mode, keyPresent: true }),
    snapshot: callback => callback(), get: () => null, knownGroup: (_db, key) => assert.equal(key, group),
    resolveTarget: async ({ sessionGroup }) => ({
      sessionGroup, runId: currentRunId, runtime: 'claude',
      currentSession: { runId: currentRunId, sessionId: 'session-1' },
      tmuxTarget: { serverGeneration: 'fixture', sessionId: '$1', paneId: '%1' },
    }),
  });
  const timers = [], originalInterval = globalThis.setInterval;
  const streams = [];
  let server, internal, host, engine, hub;
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.ZYLOS_DIR;
    else process.env.ZYLOS_DIR = previousRoot;
    for (const stream of streams) stream.destroy();
    for (const listener of [internal, host]) {
      listener?.closeAllConnections();
      if (listener?.listening) await new Promise(resolve => listener.close(resolve));
    }
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await server?.closeAttachments?.();
    for (const timer of timers) clearInterval(timer);
    engine?.stopSnapshotTimer();
    engine?.store.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const timer = originalInterval(...args); timers.push(timer); return timer;
  });
  t.mock.method(EventLoopMonitor.prototype, 'start', function () { return this; });
  t.mock.method(VersionChecker.prototype, 'start', () => {});
  t.mock.module('node:child_process', { namedExports: { ...childProcess,
    execFileSync: () => '1.0.0', execFile: () => assert.fail('CLI child forbidden') } });
  t.mock.module('../src/lib/state-engine.js', { namedExports: {
    StateEngine: class extends StateEngine { constructor(...args) { super(...args); engine = this; } },
  } });
  t.mock.module('../src/lib/sse.js', { namedExports: {
    publicationKey,
    SseHub: class extends SseHub { constructor(...args) { super(...args); hub = this; } },
  } });
  // The own-channel group runs on credential B; each path a credential can appear in carries B.
  const CRED_B = 'credbsentnl1';
  const snapshot = {
    readAt: Date.now(), listKnown: true, instance: { pool: { used: 2, capacity: 4 } },
    rows: [
      { sessionGroup: 'telegram:own', c4: { componentName: 'telegram' }, presence: 'running',
        live: { status: { valid: true, state: 'idle' }, runId: 'run-1', credential: CRED_B },
        launchConfig: { runtime: 'claude', mode: 'default', credential: CRED_B },
        target: { runtime: 'claude', credential: CRED_B },
        desired: { mode: 'inherit', credential: CRED_B, credentialName: CRED_B, credentialSource: 'group' },
        wait: { kind: 'fixture', credential: CRED_B, credentialName: CRED_B },
        // A queued message on a failing B puts flags.blocked (with B) on the list item too.
        queue: { known: true, pending: { count: 1, oldestAt: Date.now() / 1000 - 5 }, running: { count: 0 } } },
      { sessionGroup: 'openmax:foreign', c4: { componentName: 'openmax' }, presence: 'running',
        live: { status: { valid: true, state: 'busy' } }, working: { on: true } },
    ],
    groupEvidence: { healthTargets: new Map([['telegram:own', { runtime: 'claude', credential: CRED_B, credentialName: CRED_B }]]),
      credentialHealth: { ['claude.' + CRED_B]: { source: 'record', health: 'auth_failed', cooldownUntil: null } } },
  };
  let current = snapshot;
  t.mock.module('../src/lib/workbench/group-snapshot.js', { namedExports: {
    createGroupSnapshot: () => ({ getSnapshot: async () => current, getCachedSnapshot: () => current }),
  } });
  t.mock.module('../src/lib/workbench/group-config.js', { namedExports: {
    createGroupConfig: () => ({ get: async () => ({ runtime: { ok: true, data: { resolved: { runtime: 'claude' } } }, model: null,
      credential: { configured: CRED_B, resolved: { id: CRED_B, source: 'group' }, running: CRED_B, options: [{ id: CRED_B, name: CRED_B, kind: 'api-key' }] },
      credentialError: { code: 'CREDENTIAL_ERROR', message: CRED_B } }),
    submit: async (key, body) => {
      writes.push(['config', key, body]);
      return { ok: true };
    } }),
  } });
  const recordStarts = submit => (key, action, body) => {
    if (action === 'start') {
      writes.push(['start', key, body]);
      return { ok: true };
    }
    return submit(key, action, body);
  };
  t.mock.module('../src/lib/workbench/group-actions.js', { namedExports: {
    createGroupActions: options => recordStarts(createGroupActions({
      ...options,
      loadCancellationStore: async () => ({
        observeCurrentInterruptTarget: sessionGroup => bindTarget({ sessionGroup }, { current: true }),
        queueBoundInterrupt: (_group, { targetBinding }) => {
          const parsed = JSON.parse(targetBinding);
          controls.push({ content: '[KEYSTROKE]Escape', target: parsed });
          return { id: controls.length, targetBinding: parsed };
        },
      }),
      loadCoreModule: async name => {
        if (name === 'config.js') return { ZYLOS_DIR: fixtureRoot, readSessionMode: readMode };
        if (name === 'session-nudge.js') return { nudgeSession };
        assert.equal(name, 'am-sock-client.js');
        return { submit: async request => {
          const reply = await admission.handle(request);
          return { kind: reply.ok ? 'accepted' : 'rejected', reply };
        } };
      },
      execute: async (file, [script, command, ...args]) => {
        assert.equal(file, process.execPath);
        assert.equal(path.basename(script), 'c4-control.js');
        assert.equal(command, 'enqueue');
        const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
        const target = { sessionGroup: argument('--group'), expectedRunId: argument('--target-run'),
          expectedSessionId: argument('--expected-session') };
        let binding;
        try { binding = await bindTarget(target); }
        catch (error) {
          return { stdout: JSON.stringify({ ok: false, error: { code: error.code, runId: error.runId } }) };
        }
        controls.push({ content: argument('--content'), target: JSON.parse(binding) });
        return { stdout: JSON.stringify({ ok: true, data: { id: controls.length } }) };
      },
      onInterrupt: () => {},
    })),
  } });
  const scheduleRead = await import('../src/lib/workbench/schedule-read.js');
  t.mock.module('../src/lib/workbench/schedule-read.js', { namedExports: {
    ...scheduleRead,
    scheduleReadResponse(reader, pathname, params, options) {
      if (options?.channel === 'telegram' && params.get('q') === 'fixture-failure') {
        throw new Error('scoped schedule read failed');
      }
      return scheduleRead.scheduleReadResponse(reader, pathname, params, options);
    },
  } });
  process.env.ZYLOS_DIR = fixtureRoot;
  const { createServer } = await import(`../src/index.js?sandbox-internal=${Date.now()}`);
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  internal = await listenSandboxInternal(fixtureRoot, server.sandboxInternal);
  const socketPath = path.join(fixtureRoot, 'sandbox/dashboard-internal.sock');
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);

  const trusted = (actions, channel = 'telegram') => ({
    'X-Zylos-Sandbox-Source': 'component:telegram',
    ...(channel ? { 'X-Zylos-Sandbox-Channel': channel } : {}),
    ...(actions === null ? {} : { 'X-Zylos-Sandbox-Actions': actions }),
  });
  const open = (route, headers, body, via = socketPath, method) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: via, path: route, headers, timeout: 3000,
      method: method ?? (body === undefined ? 'GET' : 'POST') }, resolve);
    req.once('timeout', () => req.destroy(new Error('request timed out: ' + route)));
    req.once('error', error => reject(new Error(req.method + ' ' + route + ': ' + error.message, { cause: error })));
    req.end(body);
  });
  const internalJson = async (route, headers, payload, via, method) => {
    const res = await open(route, headers, payload, via, method);
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body: JSON.parse(body) };
  };

  await t.test('the scoped schedule read logs a generic failure once and keeps bad requests quiet', async caseTest => {
    const log = caseTest.mock.method(console, 'error', () => {});
    const headers = trusted('schedules.read');
    assert.equal((await internalJson('/api/schedules?limit=0', headers)).status, 400);
    assert.equal(log.mock.callCount(), 0);
    const response = await internalJson('/api/schedules?q=fixture-failure', headers);
    assert.deepEqual(response, { status: 500,
      body: { ok: false, error: { code: 'internal_error', message: 'internal_error' } } });
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
      ['[http] internal_error method=GET path=/api/schedules code=- error=scoped schedule read failed'],
    ]);
  });
  const sttPath = '/api/capabilities/v1/stt/stream';
  const issueTicket = async (via, headers) => {
    const { status, body } = await internalJson(sttPath + '-ticket', headers, undefined, via, 'POST');
    assert.equal(status, 200);
    assert.equal(typeof body.ticket, 'string');
    return body.ticket;
  };
  const upgradeStt = (via, ticket, route = sttPath, headers = {}) => new Promise((resolve, reject) => {
    const protocols = ticket === undefined ? 'zylos.stt.v1' : 'zylos.stt.v1, ticket.' + ticket;
    const req = http.request({ socketPath: via, path: route, agent: false, timeout: 3000, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Protocol': protocols, ...headers,
    } });
    req.once('upgrade', (res, socket) => {
      socket.setTimeout(0);
      streams.push(socket);
      resolve({ status: res.statusCode, protocol: res.headers['sec-websocket-protocol'], socket });
    });
    req.once('response', async res => {
      try {
        let body = '';
        for await (const chunk of res) body += chunk;
        resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null });
      } catch (error) { reject(error); }
    });
    req.once('timeout', () => req.destroy(new Error('STT upgrade timed out')));
    req.once('error', error => error.code === 'ECONNRESET' ? resolve({ status: 0 }) : reject(error));
    req.end();
  });
  const assertSttUpgrade = result => {
    assert.equal(result.status, 101);
    assert.equal(result.protocol, 'zylos.stt.v1');
    return result.socket;
  };
  const refusedWith = async (route, headers, code) => {
    const { status, body } = await internalJson(route, headers);
    assert.equal(status, 403, route);
    assert.equal(body.error.code, code, route);
  };
  const streamEvents = async (route, headers, initialCount, onInitial, isLastEvent, via) => {
    const res = await open(route, headers, undefined, via);
    streams.push(res);
    assert.equal(res.statusCode, 200, route);
    const events = [];
    let buffer = '';
    let reached, reject;
    const published = new Promise((resolve, fail) => { reached = resolve; reject = fail; });
    const timeout = setTimeout(() => reject(new Error('stream publication timed out')), 3000);
    res.once('error', reject);
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.+)$/m.exec(frame)?.[1];
        if (!name) continue;
        const data = JSON.parse(/^data: (.*)$/m.exec(frame)[1]);
        events.push({ name, data });
        if (events.length === initialCount) onInitial();
        if (isLastEvent(name, data)) reached();
      }
    });
    try {
      await published;
      return events;
    } finally {
      clearTimeout(timeout);
      res.destroy();
    }
  };
  const names = events => [...new Set(events.map(event => event.name))].sort();
  const checkAccounts = async (via, headers, accounts) => {
    const response = await internalJson('/api/instance', headers, undefined, via);
    assert.equal(response.status, 200);
    const events = await streamEvents('/api/stream', headers, 1, () => {
      hub.broadcast('instance', { agent: { name: 'Account fixture' }, accounts: { quota: 123 },
        supervisorPaused: true, autoRestarts: [1], operation_in_progress: true });
    }, (name, data) => name === 'instance' && data.agent?.name === 'Account fixture', via);
    for (const payload of [response.body, events.at(-1).data]) {
      assert.equal(Object.hasOwn(payload, 'accounts'), accounts, JSON.stringify(payload));
      for (const key of ['supervisorPaused', 'autoRestarts', 'operation_in_progress']) {
        assert.equal(Object.hasOwn(payload, key), false, key);
      }
    }
    if (accounts) assert.deepEqual(events.at(-1).data.accounts, { quota: 123 });
  };
  const assertInstanceView = data => {
    assert.deepEqual(Object.keys(data).sort(), ['agent', 'default_runtime', 'defaults', 'public_address', 'resources', 'runtimeHealth',
      'services', 'session_mode', 'tz', 'versions']);
    assert.deepEqual(Object.keys(data.agent).sort(), ['avatar_version', 'color', 'name']);
    assert.deepEqual(Object.keys(data.public_address).sort(), ['listen', 'public_url']);
    assert.deepEqual(Object.keys(data.public_address.listen).sort(), ['domain', 'port', 'protocol']);
    assert.deepEqual(Object.keys(data.session_mode), ['sessionMode']);
  };

  await t.test('TCP ignores forged sandbox and component headers with or without a read key', async () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { ...trusted('instance.read,groups.read,usage.read,schedules.read'),
      'X-Zylos-Component': 'telegram' };
    const res = await fetch(origin + '/api/instance', { signal: AbortSignal.timeout(3000), headers });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
    const token = 'zylos_st_' + '7'.repeat(64);
    const key = engine.store.insertApiKey({ name: 'fixture-reader', scope: 'read',
      keyHash: hashApiKey('zylos_ak_' + '8'.repeat(64)) });
    engine.store.insertApiSession({ apiKeyId: Number(key.lastInsertRowid), scope: 'read',
      tokenHash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), expiresAt: Date.now() + 60000 });
    headers.Authorization = 'Bearer ' + token;
    const read = await fetch(origin + '/api/instance', { signal: AbortSignal.timeout(3000), headers });
    assert.equal(read.status, 200);
    assert.ok(Object.hasOwn(await read.json(), 'accounts'));
    const write = await fetch(origin + '/api/groups/telegram%3Aown/actions/start',
      { signal: AbortSignal.timeout(3000), headers, method: 'POST' });
    assert.equal(write.status, 403);
    await write.arrayBuffer();
    assert.deepEqual(writes, []);
  });

  // The route table itself is covered by internal-channel.test.js; the chat refusal lives in the server's stream handler.
  await t.test('the stream handler refuses chat subscriptions', async () => {
    await refusedWith('/api/stream?chat=1', trusted('instance.read'), 'API_NOT_ALLOWED');
  });

  await t.test('instance reads return only the whitelisted view', async () => {
    const { status, body } = await internalJson('/api/instance', trusted('instance.read'));
    assert.equal(status, 200);
    assertInstanceView(body);
  });

  // A component reads groups and the instance without any engine credential metadata. The expected paths are
  // listed here on their own, not taken from CREDENTIAL_PATHS. The list item carries B in flags.blocked, so the list
  // scan tests a real removal.
  await t.test('a component reads groups and the instance without credential metadata', async () => {
    const paths = [['config', 'credential'], ['config', 'credentialError'], ['launchConfig', 'credential'], ['target', 'credential'],
      ['live', 'credential'], ['desired', 'credential'], ['desired', 'credentialName'], ['desired', 'credentialSource'],
      ['wait', 'credential'], ['wait', 'credentialName']];
    const at = (value, path) => path.reduce((node, key) => node?.[key], value);
    const deepScan = (value, label) => {
      const text = JSON.stringify(value);
      assert.equal(text.includes(CRED_B), false, label);
      assert.equal(/"credential[^"]*":/i.test(text), false, label);
    };
    const origin = `http://127.0.0.1:${server.address().port}`;
    const token = 'zylos_st_' + '5'.repeat(64);
    const key = engine.store.insertApiKey({ name: 'fixture-read', scope: 'read', keyHash: hashApiKey('zylos_ak_' + '6'.repeat(64)) });
    engine.store.insertApiSession({ apiKeyId: Number(key.lastInsertRowid), scope: 'read',
      tokenHash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), expiresAt: Date.now() + 60000 });
    const ordinary = async route => {
      const res = await fetch(origin + route, { signal: AbortSignal.timeout(3000), headers: { Authorization: 'Bearer ' + token } });
      assert.equal(res.status, 200, route);
      return res.json();
    };
    const assertOrdinary = async () => {
      const detail = await ordinary('/api/groups/telegram%3Aown?include=config');
      // Each path is present (carrying B, or the fixture's source), so the component assertions below test a real removal.
      for (const path of paths) {
        const value = JSON.stringify(at(detail, path) ?? null);
        assert.equal(path.at(-1) === 'credentialSource' ? value === '"group"' : value.includes(CRED_B), true, path.join('.'));
      }
      const item = (await ordinary('/api/groups')).items.find(row => row.id === 'telegram:own');
      assert.deepEqual([item.flags.blocked.credential, item.flags.blocked.credentialName], [CRED_B, CRED_B]);
    };
    await assertOrdinary();

    const reads = trusted('groups.read');
    for (const route of ['/api/groups/telegram%3Aown', '/api/groups/telegram%3Aown?include=config']) {
      const { status, body } = await internalJson(route, reads);
      assert.equal(status, 200, route);
      assert.equal(body.id, 'telegram:own', route);
      assert.equal(body.launchConfig.runtime, 'claude', route);
      assert.equal(body.live.runId, 'run-1', route);
      assert.equal(body.desired.mode, 'inherit', route);
      assert.equal(body.wait.kind, 'fixture', route);
      for (const path of paths) {
        if (path[0] === 'config' && !route.includes('config')) continue;
        assert.equal(Object.hasOwn(at(body, path.slice(0, -1)), path.at(-1)), false, route + ' ' + path.join('.'));
      }
      if (route.includes('config')) assert.equal(body.config.runtime.data.resolved.runtime, 'claude');
      deepScan(body, route);
    }
    const list = await internalJson('/api/groups', reads);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map(item => item.id), ['telegram:own']);
    deepScan(list.body, 'list');

    const instance = await internalJson('/api/instance', trusted('instance.read'));
    assert.equal(instance.status, 200);
    deepScan(instance.body, 'instance');
    const events = await streamEvents('/api/stream', trusted('instance.read'), 1, () => {
      hub.broadcast('instance', { agent: { name: 'credential fixture' }, credentialHealth: { [CRED_B]: { status: 'ok' } }, defaultCredentials: { claude: CRED_B } });
    }, (name, data) => name === 'instance' && data.agent?.name === 'credential fixture');
    deepScan(events, 'stream');

    // The shared snapshot row is untouched: the ordinary view still shows B.
    await assertOrdinary();
  });

  await t.test('Dashboard checks group ownership and validates writes before submitting any action', async () => {
    const headers = trusted('groups.control');
    const suffix = '/actions/interrupt';
    for (const id of ['origin', 'openmax%3Aforeign', 'telegram%3Aunknown']) {
      const result = await internalJson('/api/groups/' + id + suffix, headers, '{"runId":"current"}');
      assert.equal(result.status, 403, id);
      assert.equal(result.body.error.code, 'CROSS_CHANNEL_FORBIDDEN', id);
    }
    const target = '/api/groups/telegram%3Aown' + suffix;
    for (const payload of ['', '{', 'null', '[]', '{"runId":3}', '{"runId":" "}',
      '{"runId":"current","sessionId":3}', '{"runId":"current","extra":true}']) {
      const result = await internalJson(target, headers, payload);
      assert.equal(result.status, 400, payload);
      assert.equal(result.body.error.code, 'INVALID_ARGUMENT', payload);
    }
    assert.equal((await internalJson(target, headers, ' '.repeat(4097))).status, 413);
    assert.deepEqual(controls, []);
    assert.deepEqual(restartRequests, []);
  });

  await t.test('interrupt resolves the current run while restart and chop-chop reject stale requests', async () => {
    const headers = trusted('groups.control');
    const groupPath = '/api/groups/telegram%3Aown/actions/';
    const payload = JSON.stringify({ runId: currentRunId, sessionId: 'session-1' });
    const send = (action, input = payload) => internalJson(groupPath + action, headers, input);
    for (const [action, submission] of [['restart', 'accepted'], ['interrupt', 'submitted'], ['chop-chop', 'submitted']]) {
      const result = await send(action);
      assert.equal(result.status, 200, action);
      assert.equal(result.body.ok, true, action);
      assert.equal(result.body.submission, submission, action);
    }
    assert.equal(restartRequests[0]?.expectedRunId, 'run-1');
    assert.deepEqual(controls.map(control => control.content), ['[KEYSTROKE]Escape', '[KEYSTROKE]Escape', 'continue']);
    assert.ok(controls.every(control => control.target.expectedRunId === 'run-1'));

    restartRequests = [];
    controls.length = 0;
    currentRunId = 'run-2';
    for (const [action, code] of [['restart', 'stale_target'], ['chop-chop', 'TARGET_MISMATCH']]) {
      const result = await send(action);
      assert.equal(result.body.ok, false, action);
      assert.equal(result.body.submission, 'rejected', action);
      assert.equal(result.body.error.code, code, action);
    }
    assert.deepEqual(controls, []);
    assert.deepEqual(restartRequests, []);
    for (const input of [payload, '{}']) {
      const interrupted = await send('interrupt', input);
      assert.equal(interrupted.status, 200);
      assert.equal(interrupted.body.data.targetBinding.expectedRunId, 'run-2');
    }
    mode = 'single';
    const { status, body } = await send('restart');
    assert.equal(status, 409);
    assert.equal(body.error.code, 'not_multi');
    mode = 'multi';
  });

  await t.test('only the counts grant reads or subscribes to instance-wide counts', async () => {
    const { status, body } = await internalJson('/api/groups/counts', trusted('groups.counts', null));
    assert.equal(status, 200);
    assert.equal(body.running.states.working, 1);
    assert.equal(body.running.states.idle, 1);
    assert.deepEqual(body.pool, { used: 2, capacity: 4 });
    const metric = { metric_name: 'fixture_usage', value: 7 };
    let initialClients = 0;
    const onInitial = () => {
      if (++initialClients !== 3) return;
      const updated = { ...snapshot, rows: [snapshot.rows[0], { ...snapshot.rows[1], working: { on: false } }] };
      hub.broadcast('groups', null, updated);
      hub.broadcast('metric_update', metric);
      hub.broadcast('history_changed', {});
      hub.broadcast('instance', { agent: { name: 'Updated fixture' } });
    };
    const updatedInstance = (name, data) => name === 'instance' && data.agent?.name === 'Updated fixture';
    const [instanceOnly, withUsage, countsOnly] = await Promise.all([
      streamEvents('/api/stream', trusted('instance.read,groups.read'), 1, onInitial, updatedInstance),
      streamEvents('/api/stream', trusted('instance.read,groups.counts,usage.read'), 2, onInitial, updatedInstance),
      streamEvents('/api/stream', trusted('groups.counts'), 1, onInitial, name => name === 'history_changed'),
    ]);
    assert.deepEqual(names(instanceOnly), ['instance']);
    assert.deepEqual(names(withUsage), ['groups', 'history_changed', 'instance', 'metric_update']);
    assert.deepEqual(names(countsOnly), ['groups', 'history_changed']);
    assert.deepEqual(withUsage.find(event => event.name === 'metric_update')?.data, metric);
    for (const event of [...instanceOnly, ...withUsage].filter(event => event.name === 'instance')) assertInstanceView(event.data);
    const groupEvents = withUsage.filter(event => event.name === 'groups').map(event => event.data);
    assert.deepEqual(groupEvents[0], body);
    assert.deepEqual(groupEvents.at(-1), { ...body, running: { ...body.running,
      states: { ...body.running.states, idle: 2, working: 0 } } });
  });

  await t.test('scheduled task history uses the same channel boundary as task detail', async () => {
    const scheduler = path.join(fixtureRoot, 'scheduler');
    fs.mkdirSync(scheduler);
    const db = new Database(path.join(scheduler, 'scheduler.db'));
    try {
      db.exec(`
        CREATE TABLE tasks (id TEXT PRIMARY KEY, session_component TEXT, session_group_name TEXT, reply_channel TEXT);
        CREATE TABLE task_history (id INTEGER PRIMARY KEY, task_id TEXT, status TEXT, executed_at INTEGER,
          completed_at INTEGER, duration_ms INTEGER, error TEXT);
        INSERT INTO tasks VALUES ('own', 'telegram', 'own', NULL), ('foreign', 'openmax', 'foreign', NULL);
        ALTER TABLE tasks ADD name TEXT DEFAULT 'fixture';
        ALTER TABLE tasks ADD priority INTEGER DEFAULT 1;
        ALTER TABLE tasks ADD status TEXT DEFAULT 'pending';
        ALTER TABLE tasks ADD type TEXT DEFAULT 'once';
        ALTER TABLE tasks ADD cron_expression TEXT;
        ALTER TABLE tasks ADD interval_seconds INTEGER;
        ALTER TABLE tasks ADD next_run_at INTEGER DEFAULT 1234;
        ALTER TABLE tasks ADD updated_at INTEGER DEFAULT 1234;
        INSERT INTO task_history VALUES (1, 'own', 'completed', 1, 2, 1000, NULL),
          (2, 'foreign', 'failed', 1, 2, 1000, 'foreign history');
      `);
    } finally {
      db.close();
    }
    const headers = trusted('schedules.read');
    const history = await internalJson('/api/schedules/own/history', headers);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.deepEqual(history.body.items.map(item => item.id), [1]);
    for (const route of ['/api/schedules/foreign', '/api/schedules/foreign/history', '/api/schedules/missing/history']) {
      const denied = await internalJson(route, headers);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, 'CROSS_CHANNEL_FORBIDDEN');
    }
  });

  // Origin takes every channel's messages in single-session mode, so its detail carries other channels'
  // content and queue. The planted SECRET values must never come back; only the metrics view does, and only in
  // explicit single mode. The S3 cases are the configurations that keep the multi-session rules.
  const zylosConfig = path.join(fixtureRoot, '.zylos/config.json');
  const writeConfig = text => {
    fs.mkdirSync(path.dirname(zylosConfig), { recursive: true });
    fs.rmSync(zylosConfig, { force: true });
    if (text !== null) fs.writeFileSync(zylosConfig, text);
  };
  const otherModes = [['multi', JSON.stringify({ session_mode: 'multi' })], ['no key', '{}'], ['no file', null],
    ['invalid value', JSON.stringify({ session_mode: 'bogus' })], ['broken JSON', '{'],
    ['unreadable', JSON.stringify({ session_mode: 'single' }), 0o000]];
  const withOrigin = { ...snapshot, rows: [...snapshot.rows, {
    sessionGroup: null, origin: true, presence: 'running', working: { on: true },
    live: { status: { valid: true, state: 'busy' }, last_message: 'SECRET-LIVE' },
    contextPct: 42.5, model: 'fixture-model', effort: 'high', modelObserved: true, runningVersion: '9.9.9',
    target: { runtime: 'claude', model: 'default' },
    preview: { text: 'SECRET-PREVIEW from openmax', timestamp: Date.now() },
    tools: [{ id: 'tool-1', name: 'Bash', detail: 'SECRET-TOOL', startedAt: Date.now() }],
    queue: { pending: { count: 1, oldestAt: Date.now(), head: 'SECRET-QUEUE' }, running: { count: 1 } },
  }] };
  const metricsKeys = ['contextPct', 'duration', 'effective', 'id', 'mainAgent', 'presence', 'readAt', 'runtimeInfo',
    'side', 'state'];
  const assertMetrics = (body, route) => {
    assert.deepEqual(Object.keys(body).sort(), metricsKeys, route);
    assert.equal(body.id, 'origin');
    assert.equal(body.contextPct, 42.5);
    assert.equal(body.runtimeInfo.model, 'fixture-model');
    assert.equal(body.runtimeInfo.effort, 'high');
    assert.equal(body.state.kind, 'working');
    assert.doesNotMatch(JSON.stringify(body), /SECRET/, route);
  };

  await t.test('single-session mode opens only the Origin metrics view, and every other mode keeps the old refusal', async () => {
    current = withOrigin;
    const counts = trusted('groups.counts', null);
    const reads = trusted('groups.read');
    try {
      writeConfig(JSON.stringify({ session_mode: 'single' }));
      // Origin's and telegram:own's pending queues are queued flags in the instance counts; the metrics view leaves flags out.
      assert.equal((await internalJson('/api/groups/counts', counts)).body.running.flags.queued, 2);
      // S1: the counts grant reads the metrics view, also in the form openmax sends (?include=).
      for (const route of ['/api/groups/origin', '/api/groups/origin?include=']) {
        const { status, body } = await internalJson(route, counts);
        assert.equal(status, 200, route);
        assertMetrics(body, route);
      }
      // S2: no include value is accepted, raw least of all; the group read grant alone is not the metrics grant.
      for (const query of ['?include=raw', '?include=config', '?include=raw,config', '?include=&include=raw', '?include=,']) {
        await refusedWith('/api/groups/origin' + query, counts, 'API_NOT_ALLOWED');
      }
      await refusedWith('/api/groups/origin', reads, 'API_NOT_ALLOWED');
      // Nothing else about Origin opens: its parts still carry conversation content.
      for (const part of ['runs', 'events', 'backlog', 'usage']) {
        await refusedWith('/api/groups/origin/' + part, reads, 'CROSS_CHANNEL_FORBIDDEN');
      }
      assert.equal((await internalJson('/api/groups/telegram%3Aown', reads)).status, 200);

      // S3: multi, no key, no file, an invalid value, broken JSON or an unreadable file are the multi-session rules.
      for (const [, text, mode] of otherModes) {
        writeConfig(text);
        if (mode !== undefined) fs.chmodSync(zylosConfig, mode);
        await refusedWith('/api/groups/origin', counts, 'API_NOT_ALLOWED');
        await refusedWith('/api/groups/origin?include=', counts, 'API_NOT_ALLOWED');
        await refusedWith('/api/groups/origin', reads, 'CROSS_CHANNEL_FORBIDDEN');
        await refusedWith('/api/groups/origin?include=raw', reads, 'CROSS_CHANNEL_FORBIDDEN');
        await refusedWith('/api/groups/origin', trusted('groups.read,groups.counts', null), 'SANDBOX_CHANNEL_REQUIRED');
        if (mode !== undefined) fs.chmodSync(zylosConfig, 0o600);
      }
      // The mode is read per request: switching back to single opens the view without a restart.
      writeConfig(JSON.stringify({ session_mode: 'single' }));
      assert.equal((await internalJson('/api/groups/origin', counts)).status, 200);
    } finally {
      current = snapshot;
      fs.rmSync(path.dirname(zylosConfig), { recursive: true, force: true });
    }
  });

  // The component never reaches the internal socket itself: the real gateway decides first, with its own reading of
  // the mode, then forwards to the handlers above. Same S1/S2/S3 from the component's dashboard.sock.
  await t.test('the component socket reaches the Origin metrics view only through the gateway in single-session mode', async st => {
    current = withOrigin;
    const sockets = prepareSandboxSocketDir(fixtureRoot, 'run-1');
    const profiles = path.join(fixtureRoot, 'sandbox/profiles/components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    const profile = dashboardApi => ({
      schemaVersion: 1, kind: 'component', name: 'telegram', enabled: true, autoUpgrade: false,
      mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false },
      env: { allowNames: [] }, network: { allowDomains: ['example.org'] },
      dashboardApi, messaging: { outboundChannels: [] }, control: { allowActions: [] },
      publicWeb: { enabled: false, routes: [] }, hooks: { approved: [] },
    });
    const counts = { action: 'groups.counts' }, reads = { action: 'groups.read', scope: { channel: 'telegram' } };
    const admin = (action, data) => gatewayRequest(fixtureRoot, 'POST', '/admin/' + action, data);
    const save = (grants, enabled = true) => {
      fs.writeFileSync(path.join(profiles, 'telegram.json'), JSON.stringify({ ...profile(grants), enabled }), { mode: 0o600 });
    };
    const apply = async grants => {
      save(grants);
      assert.equal((await admin('reload', { source: 'component:telegram' })).status, 200);
    };
    // openmax's real profile: the metrics grant without group reads.
    fs.writeFileSync(path.join(profiles, 'telegram.json'), JSON.stringify(profile([counts])), { mode: 0o600 });
    const record = {
      id: 'run-1', kind: 'component', target: 'component:telegram', state: 'admitted',
      runnerPid: 1, runnerPidStartTime: '1', pgid: 1, bootId: 'test',
      childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
      socketDir: sockets, profileHash: hashComponentProfile(profile([counts])),
      startedAt: new Date().toISOString(), lastError: null,
    };
    writeSandboxRun(fixtureRoot, record, { create: true });
    const gateway = await startSandboxGateway({
      root: fixtureRoot, verify: async () => ({ status: 'live', runner: 'verified' }),
      dashboard: dashboardBackend(fixtureRoot),
      ownsGroup: async (component, group) => component === 'telegram' && group === 'telegram:own',
    });
    let closed = false;
    st.after(async () => {
      if (!closed) await gateway.close();
      current = snapshot;
      fs.rmSync(path.dirname(zylosConfig), { recursive: true, force: true });
    });
    assert.equal((await admin('register', { id: record.id })).status, 200);
    writeSandboxRun(fixtureRoot, { ...record, state: 'running', childPid: 2, childPidStartTime: '1', innerPid: 3,
      innerPidStartTime: '1' });
    // The component's own headers are dropped; the gateway sets the trusted ones.
    const component = route => new Promise((resolve, reject) => {
      const req = http.request({ socketPath: path.join(sockets, 'dashboard.sock'), path: route, agent: false,
        timeout: 3000, headers: { 'X-Zylos-Sandbox-Actions': 'groups.read,groups.counts', 'X-Zylos-Sandbox-Channel': 'forged' } },
      async res => {
        let text = '';
        for await (const chunk of res) text += chunk;
        const body = JSON.parse(text);
        resolve({ status: res.statusCode, body, code: body.code ?? body.error?.code });
      });
      req.once('timeout', () => req.destroy(new Error('request timed out: ' + route)));
      req.once('error', reject);
      req.end();
    });

    // S1 and S2 in single-session mode.
    writeConfig(JSON.stringify({ session_mode: 'single' }));
    for (const route of ['/api/groups/origin', '/api/groups/origin?include=']) {
      const { status, body } = await component(route);
      assert.equal(status, 200, route);
      assertMetrics(body, route);
    }
    for (const route of ['/api/groups/origin?include=raw', '/api/groups/origin?include=config']) {
      const { status, code } = await component(route);
      assert.deepEqual([status, code], [403, 'API_NOT_ALLOWED'], route);
    }
    // S3: the gateway refuses Origin as a group read before Dashboard is asked, as it did before.
    for (const [label, text, mode] of otherModes) {
      writeConfig(text);
      if (mode !== undefined) fs.chmodSync(zylosConfig, mode);
      for (const route of ['/api/groups/origin', '/api/groups/origin?include=']) {
        const { status, code } = await component(route);
        assert.deepEqual([status, code], [403, 'CROSS_CHANNEL_FORBIDDEN'], `${label} ${route}`);
      }
      if (mode !== undefined) fs.chmodSync(zylosConfig, 0o600);
    }
    // Single-session mode without the metrics grant: the gateway refuses, and the refusal grants groups.counts only.
    writeConfig(JSON.stringify({ session_mode: 'single' }));
    await apply([reads]);
    assert.equal((await component('/api/groups/telegram%3Aown')).status, 200);
    const missing = await component('/api/groups/origin');
    assert.deepEqual([missing.status, missing.code], [403, 'SANDBOX_PERMISSION_DENIED']);
    const originRows = () => JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'sandbox/denied.json'), 'utf8'))
      .entries.filter(row => row.target === 'GET /api/groups/origin');
    // Reload prunes the grantable refusal only once the grant it lacks is present: group reads do not satisfy it.
    // New refusals reach the file at most once a second, so wait for this one before reloading.
    for (let waited = 0; !originRows().some(row => row.grantable); waited += 50) {
      assert.ok(waited < 5000, 'the refusal was not persisted');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await apply([reads]);
    let origin = originRows();
    const grantable = origin.filter(row => row.grantable);
    assert.equal(grantable.length, 1);
    assert.deepEqual(deniedGrant(grantable[0], 'telegram'),
      { field: 'dashboardApi', value: { action: 'groups.counts' }, sensitive: false });
    assert.ok(origin.some(row => !row.grantable && row.reasonCode === 'CROSS_CHANNEL_FORBIDDEN'));
    await apply([reads, counts]);
    assert.equal((await component('/api/groups/origin')).status, 200);
    origin = originRows();
    assert.deepEqual(origin.filter(row => row.grantable), []);
    assert.ok(origin.some(row => !row.grantable && row.reasonCode === 'CROSS_CHANNEL_FORBIDDEN'));
    const via = path.join(sockets, 'dashboard.sock');
    for (const accounts of [false, true]) {
      await apply([{ action: 'instance.read' }, ...(accounts ? [{ action: 'instance.accounts' }] : [])]);
      await checkAccounts(via, {}, accounts);
    }
    for (const channel of ['telegram', '*']) {
      const dashboardApi = [{ action: 'schedules.read', scope: { channel } }];
      await apply(dashboardApi);
      assert.deepEqual((await component('/api/host/grants')).body, { component: 'telegram', dashboardApi });
      const list = await component('/api/schedules');
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.deepEqual(list.body.items.map(item => item.id).sort(), channel === '*' ? ['foreign', 'own'] : ['own']);
    }
    const allSchedules = { action: 'schedules.read', scope: { channel: '*' } };
    const instance = { action: 'instance.read' };
    const fullHeaders = {
      ...trusted('instance.read,schedules.read'),
      'X-Zylos-Sandbox-Grants': Buffer.from(JSON.stringify([instance, allSchedules])).toString('base64'),
    };
    await st.test('a disabled saved profile refuses both full access and own-channel access', async () => {
      save([instance, allSchedules], false);
      for (const route of ['/api/schedules', '/api/instance']) {
        const result = await internalJson(route, fullHeaders);
        assert.deepEqual([result.status, result.body.error?.code], [403, 'API_NOT_ALLOWED'], route);
      }
      save([instance, allSchedules]);
      assert.equal((await internalJson('/api/schedules', fullHeaders)).status, 200);
      assert.equal((await internalJson('/api/instance', fullHeaders)).status, 200);
    });
    await st.test('a forwarded wildcard preserves the saved own-channel scope', async () => {
      const ownSchedules = { action: 'schedules.read', scope: { channel: 'telegram' } };
      save([instance, ownSchedules]);
      const response = await internalJson('/api/schedules', fullHeaders);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.items.map(item => item.id), ['own']);
      assert.deepEqual((await internalJson('/api/host/grants', fullHeaders)).body.dashboardApi, [instance, ownSchedules]);
      save([instance, allSchedules]);
      const expanded = await internalJson('/api/schedules', fullHeaders);
      assert.equal(expanded.status, 200);
      assert.deepEqual(expanded.body.items.map(item => item.id).sort(), ['foreign', 'own']);
    });
    save([instance]);
    assert.equal((await internalJson('/api/schedules', fullHeaders)).status, 403);
    assert.deepEqual((await internalJson('/api/host/grants', fullHeaders)).body.dashboardApi, [instance]);
    await apply([instance, allSchedules]);
    peerMatches = false;
    try {
      assert.equal((await component('/api/schedules')).status, 403);
    } finally { peerMatches = true; }
    assert.equal((await component('/api/schedules')).status, 200);
    const stream = await open('/api/stream', fullHeaders);
    streams.push(stream);
    assert.equal(stream.statusCode, 200);
    stream.resume();
    const disconnected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Dashboard did not close the revoked stream')), 1800);
      stream.once('close', () => { clearTimeout(timer); resolve(); });
    });
    save([instance]);
    await disconnected;
    assert.equal((await component('/api/schedules')).status, 403);
    await st.test('STT upgrades through the sandbox gateway and closes when its grant is revoked', async () => {
      const grant = { action: 'stt.use' };
      await apply([grant]);

      // Revoking the grant closes the established tunnel.
      const used = await issueTicket(via, {});
      const socket = assertSttUpgrade(await upgradeStt(via, used));
      const disconnected = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
      await apply([]);
      await disconnected;

      // The gateway logs a missing grant, and relays ticket rejections without logging a channel denial.
      const deniedRows = () => JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'sandbox/denied.json'), 'utf8'))
        .entries.filter(row => row.source === 'component:telegram');
      const waitForDenied = async target => {
        for (let waited = 0; waited < 4000; waited += 50) {
          const rows = deniedRows();
          const refusal = rows.find(row => row.target === target && row.reasonCode === 'API_NOT_REGISTERED');
          if (refusal) return refusal;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail('The gateway did not persist the refusal for ' + target);
      };
      const rejected = await upgradeStt(via);
      assert.deepEqual(rejected, { status: 403, body: { code: 'API_NOT_REGISTERED' } });
      assert.equal((await waitForDenied('GET ' + sttPath)).count, 1);
      await apply([grant]);
      for (const ticket of ['0'.repeat(43), used]) {
        assert.deepEqual(await upgradeStt(via, ticket), { status: 403, body: null });
      }

      // A new denied key shares the pending-new-row flush with any erroneous channel denial.
      // A repeat of the existing upgrade denial would use the separate duplicate-write interval.
      await apply([]);
      const ticketPath = sttPath + '-ticket';
      const sentinel = await internalJson(ticketPath, {}, undefined, via, 'POST');
      assert.deepEqual(sentinel, { status: 403, body: { code: 'API_NOT_REGISTERED' } });
      assert.equal((await waitForDenied('POST ' + ticketPath)).count, 1);
      assert.equal(deniedRows().some(row => row.target === 'GET ' + sttPath &&
        row.reasonCode === 'CROSS_CHANNEL_FORBIDDEN'), false);
      await apply([grant]);

      // Tickets issued to another host component or through an API key cannot open the sandbox stream.
      const hostName = 'host-stt-fixture';
      fs.mkdirSync(path.join(fixtureRoot, '.zylos'), { recursive: true });
      fs.writeFileSync(path.join(fixtureRoot, '.zylos/components.json'),
        JSON.stringify({ [hostName]: { version: '1.0.0' } }));
      fs.writeFileSync(path.join(profiles, hostName + '.json'),
        JSON.stringify({ ...defaultProfile(hostName), dashboardApi: [grant] }), { mode: 0o600 });
      host = await listenHostComponent(fixtureRoot, server.hostComponent);
      const hostSocket = path.join(fixtureRoot, 'sock/dashboard.sock');
      const hostTicket = await issueTicket(hostSocket, { 'X-Zylos-Component': hostName });
      assert.deepEqual(await upgradeStt(via, hostTicket), { status: 403, body: null });

      const token = 'zylos_st_' + '9'.repeat(64);
      const key = engine.store.insertApiKey({ name: 'fixture-stt', scope: 'stt.use',
        keyHash: hashApiKey('zylos_ak_' + '9'.repeat(64)) });
      engine.store.insertApiSession({ apiKeyId: Number(key.lastInsertRowid), scope: 'stt.use',
        tokenHash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), expiresAt: Date.now() + 60000 });
      const ticketResponse = await fetch(`http://127.0.0.1:${server.address().port}` + sttPath + '-ticket',
        { method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(3000) });
      assert.equal(ticketResponse.status, 200);
      const { ticket: apiTicket } = await ticketResponse.json();
      assert.equal(typeof apiTicket, 'string');
      assert.deepEqual(await upgradeStt(via, apiTicket), { status: 403, body: null });

      // Excluded paths and missing sandbox context leave the ticket usable.
      const ticket = await issueTicket(via, {});
      const headers = trusted('stt.use');
      assert.equal((await upgradeStt(socketPath, ticket, sttPath + '/extra', headers)).status, 0);
      assert.equal((await upgradeStt(socketPath, ticket)).status, 0);
      for (const route of ['/ws', sttPath + '/extra']) {
        assert.equal((await upgradeStt(via, ticket, route)).status, 0);
      }
      assertSttUpgrade(await upgradeStt(socketPath, ticket, sttPath, headers)).destroy();
    });
    await gateway.close();
    closed = true;
  });

  // The host component socket: telegram runs on the host here, named by its own header and granted by Core.
  await t.test('the host socket gives a host component the sandbox view, under its own grants and channel', async st => {
    fs.mkdirSync(path.join(fixtureRoot, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, '.zylos', 'components.json'), JSON.stringify({ telegram: { version: '1.0.0' } }));
    const skillDir = path.join(fixtureRoot, '.claude', 'skills', 'telegram');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
      '---\nname: telegram\ndescription: Fixture channel.\nsandbox:\n  dashboard_api:\n    - groups.counts\n---\n');
    const profileFile = path.join(fixtureRoot, 'sandbox', 'profiles', 'components', 'telegram.json');
    const writeProfile = profile => {
      // Core reads profiles only from owner-only directories, as Dashboard writes them.
      fs.mkdirSync(path.dirname(profileFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(profileFile, typeof profile === 'string' ? profile : JSON.stringify(profile), { mode: 0o600 });
    };
    // The gateway subtest above leaves telegram assigned to the sandbox; this one starts from a host component
    // without a profile.
    fs.rmSync(profileFile, { force: true });
    host ??= await listenHostComponent(fixtureRoot, server.hostComponent);
    const hostSocket = path.join(fixtureRoot, 'sock', 'dashboard.sock');
    assert.equal(fs.statSync(hostSocket).mode & 0o777, 0o600);
    const viaHost = (route, headers = { 'X-Zylos-Component': 'telegram' }) => internalJson(route, headers, undefined, hostSocket);

    // S1: the same reads answer the same on both sockets. Counts come from the non-sensitive SKILL.md request alone.
    for (const [route, actions] of [['/api/instance', 'instance.read'], ['/api/groups/counts', 'groups.counts']]) {
      const sandboxed = await internalJson(route, trusted(actions));
      const hosted = await viaHost(route);
      assert.equal(hosted.status, 200, route + ' ' + JSON.stringify(hosted.body));
      assert.deepEqual(hosted.body, sandboxed.body, route);
    }
    assertInstanceView((await viaHost('/api/instance')).body);

    // S2: sandbox headers sent by the caller grant nothing on the host socket.
    const forged = await viaHost('/api/usage/summary', { 'X-Zylos-Component': 'telegram',
      ...trusted('instance.read,groups.read,usage.read,schedules.read') });
    assert.equal(forged.status, 403);
    assert.equal(forged.body.error.code, 'API_NOT_ALLOWED');

    // S3: no identity, an unknown component and sensitive reads without the owner's grant are refused.
    for (const [headers, code] of [[{}, 'COMPONENT_IDENTITY_REQUIRED'], [{ 'X-Zylos-Component': '' }, 'COMPONENT_IDENTITY_REQUIRED'],
      [{ 'X-Zylos-Component': 'ghost' }, 'COMPONENT_IDENTITY_INVALID'], [{ 'X-Zylos-Component': '../telegram' }, 'COMPONENT_IDENTITY_INVALID']]) {
      const refused = await viaHost('/api/instance', headers);
      assert.equal(refused.status, 403, JSON.stringify(headers));
      assert.equal(refused.body.error.code, code, JSON.stringify(headers));
    }
    assert.equal((await viaHost('/api/schedules/own/history')).body.error.code, 'API_NOT_ALLOWED');
    const headers = { 'X-Zylos-Component': 'telegram' };
    const target = '/api/groups/openmax%3Aforeign';
    const write = (suffix, method) => internalJson(target + suffix, headers, '{}', hostSocket, method);
    const save = (...dashboardApi) => writeProfile({ ...defaultProfile('telegram'), dashboardApi });
    const read = { action: 'instance.read' };
    const allSchedules = { action: 'schedules.read', scope: { channel: '*' } };
    const audit = () => fs.readFileSync(path.join(fixtureRoot, 'sandbox/host-access.log'), 'utf8')
      .trim().split('\n').map(row => JSON.parse(row)).filter(row => !row.sandbox);
    const expectClosed = async revoke => {
      const stream = await open('/api/stream', headers, undefined, hostSocket);
      streams.push(stream);
      assert.equal(stream.statusCode, 200);
      stream.resume();
      const closed = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('revocation left stream open')), 1800);
        stream.once('close', () => { clearTimeout(timer); resolve(); });
      });
      await revoke();
      await closed;
      assert.equal((await viaHost('/api/schedules')).status, 403);
    };
    // #1932 S1. Only the default grant and requested ordinary grant are active.
    assert.deepEqual((await viaHost('/api/host/grants')).body.dashboardApi.map(g => g.action).sort(),
      ['groups.counts', 'instance.read']);
    assert.equal((await viaHost('/api/schedules')).status, 403);
    assert.equal((await write('/actions/start', 'POST')).status, 403);
    await checkAccounts(hostSocket, headers, false);
    save(read, { action: 'instance.accounts' });
    await checkAccounts(hostSocket, headers, true);
    // #1932 S2. Full reads see both channels. Peer refusal and successful use are audited.
    save(read, allSchedules, { action: 'instance.accounts' }, { action: 'groups.read', scope: { channel: '*' } });
    peerMatches = false;
    const denied = await viaHost('/api/schedules');
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.error.code, 'COMPONENT_PEER_MISMATCH');
    assert.equal(audit().at(-1).peerMatches, false);
    peerMatches = true;
    const before = audit().length;
    const schedules = await viaHost('/api/schedules');
    assert.equal(schedules.status, 200, JSON.stringify(schedules.body));
    assert.deepEqual(schedules.body.items.map(item => item.id).sort(), ['foreign', 'own']);
    assert.deepEqual(audit().slice(before).map(row => [row.permission, row.status]), [['schedules.read', 200]]);
    assert.equal((await write('/config', 'PUT')).status, 403);
    await checkAccounts(hostSocket, headers, true);
    // #1932 S3. Only the explicit write grants can reach command submission.
    save(read, allSchedules, { action: 'groups.control', scope: { channel: '*' } }, { action: 'groups.settings' });
    assert.equal((await write('/actions/start', 'POST')).status, 200);
    assert.equal((await write('/config', 'PUT')).status, 200);
    assert.equal((await internalJson(target, headers, undefined, hostSocket, 'DELETE')).status, 403);
    assert.deepEqual(writes, [['start', 'openmax:foreign', {}], ['config', 'openmax:foreign', {}]]);
    // #1932 S4 and S6. File edits and Core's real profile writer both revoke the live stream.
    await expectClosed(() => save(read));
    const access = (verb, ...args) => componentAccess(fixtureRoot, 'telegram', verb, args,
      { needed: async () => false, health: async () => ({ status: 'idle' }) });
    await access('grant', 'schedules.read', '--yes');
    assert.equal((await viaHost('/api/schedules')).status, 200);
    await assert.rejects(access('grant', 'memory.write'), /requires --yes/);
    await expectClosed(() => access('revoke', '--all'));

    // Origin's single-session metrics view (#1915) follows the same rule here: the counts grant reads it only while
    // the instance is explicitly in single-session mode; any include value and every other mode stay refused.
    current = withOrigin;
    try {
      writeConfig(JSON.stringify({ session_mode: 'single' }));
      for (const route of ['/api/groups/origin', '/api/groups/origin?include=']) {
        const hosted = await viaHost(route);
        assert.equal(hosted.status, 200, route + ' ' + JSON.stringify(hosted.body));
        assertMetrics(hosted.body, route);
      }
      assert.equal((await viaHost('/api/groups/origin?include=raw')).body.error.code, 'API_NOT_ALLOWED');
      for (const [name, text] of [['multi', JSON.stringify({ session_mode: 'multi' })], ['no file', null]]) {
        writeConfig(text);
        const refused = await viaHost('/api/groups/origin');
        assert.equal(refused.status, 403, name);
        assert.doesNotMatch(JSON.stringify(refused.body), /SECRET/, name);
      }
    } finally {
      current = snapshot;
      fs.rmSync(path.join(fixtureRoot, '.zylos', 'config.json'), { force: true });
    }

    // The owner's grant in an unassigned profile applies, with the channel boundary of the sandbox entry.
    writeProfile({ ...defaultProfile('telegram'), dashboardApi: [{ action: 'instance.read' },
      { action: 'schedules.read', scope: { channel: 'telegram' } }] });
    const history = await viaHost('/api/schedules/own/history');
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.deepEqual(history.body, (await internalJson('/api/schedules/own/history', trusted('schedules.read'))).body);
    assert.equal((await viaHost('/api/schedules/foreign/history')).body.error.code, 'CROSS_CHANNEL_FORBIDDEN');
    assert.equal((await viaHost('/api/groups/counts')).status, 200);

    // A broken profile refuses every read; a component assigned to the sandbox is not a host caller.
    writeProfile('{');
    assert.equal((await viaHost('/api/instance')).body.error.code, 'INVALID_SANDBOX_PROFILE');
    writeProfile({ ...defaultProfile('telegram'), enabled: true });
    assert.equal((await viaHost('/api/instance')).body.error.code, 'COMPONENT_IDENTITY_INVALID');

    await st.test('STT upgrades only its exact host socket route and refuses unusable tickets', async () => {
      const stt = { action: 'stt.use' };
      save(stt);
      // Excluded routes leave the ticket usable on the exact route.
      const ticket = await issueTicket(hostSocket, headers);
      for (const route of ['/ws', '/api/ws', sttPath + '/extra', sttPath + '/']) {
        assert.equal((await upgradeStt(hostSocket, ticket, route)).status, 0);
      }
      assertSttUpgrade(await upgradeStt(hostSocket, ticket, sttPath + '?fixture=1')).destroy();
      // Unusable tickets and tickets whose grant was revoked are refused.
      for (const value of [undefined, 'invalid', '0'.repeat(43), ticket]) {
        assert.equal((await upgradeStt(hostSocket, value)).status, 403);
      }
      const revoked = await issueTicket(hostSocket, headers);
      save(read);
      assert.equal((await upgradeStt(hostSocket, revoked)).status, 403);
      writeProfile({ ...defaultProfile('telegram'), enabled: true });
    });

    // S4: the internal socket still serves the sandbox context unchanged.
    assert.equal((await internalJson('/api/instance', trusted('instance.read'))).status, 200);
  });
});
