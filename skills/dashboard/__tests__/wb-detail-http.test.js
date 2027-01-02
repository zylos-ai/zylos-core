import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import * as childProcess from 'node:child_process';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { routerFixture } from '../../comm-bridge/scripts/__tests__/helpers/router-fixture.js';
import { SupervisorLifecycle } from '../../activity-monitor/scripts/supervisor-lifecycle.js';
import { validateReply } from '../../../cli/lib/am-sock-client.js';
import { StateEngine } from '../src/lib/state-engine.js';
import { AuthGate, hashApiKey } from '../src/lib/auth.js';
import { C4Reader, prepareLatestReceived, receivedMessage } from '../src/lib/c4-reader.js';
import { EventLoopMonitor } from '../src/lib/event-loop-monitor.js';
import { VersionChecker } from '../src/lib/version-checker.js';

// HTTP integration: actual createServer, AuthGate, route dispatch, display-name
// service and read-only C4Reader over private SQLite. Run for detail routes,
// configuration writes or auth changes; skip rendering-only work. Isolate HOME,
// ZYLOS_DIR, PM2_HOME, short TMPDIR and TMUX_TMPDIR before loading this file.
// All child_process/Core inputs are injected; no real CLI, PM2 or tmux/socket is
// used. The loopback server and each request are bounded; teardown closes every
// server/database/auth timer and removes only the owned temporary directory.
test('group detail HTTP dispatch enforces local scopes and preserves group boundaries', { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-detail-http-'));
  const dashboardDir = path.join(root, 'components/dashboard');
  fs.mkdirSync(dashboardDir, { recursive: true });
  fs.writeFileSync(path.join(dashboardDir, 'config.json'), JSON.stringify({ auth: { enabled: true, password: 'fixture-password' } }));
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  const c4 = new Database(path.join(root, 'comm-bridge/c4.db'));
  // The columns and tables Core's unsummarized calculation reads, beside the legacy rows (with no group) the single view lists.
  c4.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY, session_group TEXT, direction TEXT, channel TEXT, timestamp TEXT, content TEXT, status TEXT DEFAULT 'delivered');
    CREATE TABLE checkpoints(id INTEGER PRIMARY KEY, session_group TEXT, end_conversation_id INTEGER, no_content INTEGER DEFAULT 0);
    CREATE TABLE mode_transitions(phase TEXT)`);
  const put = c4.prepare('INSERT INTO conversations(id,session_group,direction,channel,timestamp,content) VALUES(?,?,?,?,?,?)');
  put.run(1, null, 'in', 'telegram', '2026-10-01 12:00:00', 'private single body');
  put.run(2, 'origin', 'out', 'telegram', '2026-10-01 12:00:00', 'private Origin body');
  put.run(3, null, 'out', 'internal', '2026-10-01 12:00:00', 'private internal body');
  put.run(4, 'telegram:a', 'in', 'telegram', '2026-10-01 12:00:00', 'private ordinary body');
  let clock = 1800000000000;
  let engine, auth, reader, server, view = 'multi', cachedSnapshot = null;
  // Core checks a start's credential against its store; this fixture has one credential per runtime and no files.
  const credentialRuntimes = { abcdefghijkl: 'claude', mnopqrstuvwx: 'codex' };
  const router = routerFixture(t, { storeDependencies: {
    readCredentialMeta: id => {
      if (!Object.hasOwn(credentialRuntimes, id)) throw Object.assign(new Error('Credential not found'), { code: 'CREDENTIAL_NOT_FOUND' });
      return { id, runtime: credentialRuntimes[id] };
    },
    checkCredentialOverride: () => {},
  } });
  const startStore = router.db;
  const lifecycle = new SupervisorLifecycle({ db: startStore,
    observeGroup: async group => router.scene.get(group) ?? { present: false } }, { now: router.now });
  const calls = [], restarts = [], starts = [], stops = [], startArgs = [];
  let controlFailure = null;
  let coreMode = 'multi';
  let credentialReply = null;
  const previous = process.env.ZYLOS_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.ZYLOS_DIR; else process.env.ZYLOS_DIR = previous;
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    clearInterval(auth?._cleanupTimer);
    reader?.close();
    c4.close();
    engine?.store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(EventLoopMonitor.prototype, 'start', function () { return this; });
  t.mock.method(VersionChecker.prototype, 'start', () => {});
  // Version discovery is a startup dependency, outside the action transport
  // boundary whose exact child count and authorization this fixture proves.
  t.mock.module('../src/lib/installed-versions.js', { namedExports: {
    createInstalledVersionReader: () => async () => ({ zylos: '1.0.0', claude: '1.0.0', codex: '1.0.0' }),
  } });
  const groups = [
    { sessionGroup: 'telegram:recent', componentName: 'telegram', lastActivityAt: clock - 2 * 86400000 },
    { sessionGroup: 'telegram:old', componentName: 'telegram', lastActivityAt: clock - 5 * 86400000 },
    { sessionGroup: 'telegram:named', componentName: 'telegram', lastActivityAt: clock - 86400000 },
    { sessionGroup: 'origin', lastActivityAt: clock - 86400000 },
  ];
  const execute = (file, args) => {
    calls.push({ file, args });
    if (file === 'zylos' && args[0] === 'group' && args[1] === 'credential' && credentialReply) {
      const reply = credentialReply(args);
      if (reply instanceof Error) throw reply;
      return { stdout: JSON.stringify(reply) };
    }
    if (file === 'zylos' && args[0] === 'group') {
      return { stdout: JSON.stringify({ ok: true, data: { resolved: { runtime: 'claude' }, marker: 'configuration-handler' } }) };
    }
    if (args[0] === path.join(root, '.claude/skills/comm-bridge/scripts/c4-control.js')) {
      if (controlFailure) throw controlFailure;
      return { stdout: JSON.stringify({ ok: true, data: { id: 41 } }) };
    }
    if (args[0] === path.join(root, '.claude/skills/comm-bridge/scripts/c4-db.js') && args[1] === 'groups') {
      const cutoff = Number(args[args.indexOf('--active-since') + 1]);
      return { stdout: JSON.stringify({ ok: true, data: { groups: groups.filter(row => row.lastActivityAt >= cutoff), hasOlder: false } }) };
    }
    assert.fail(`Unexpected child request: ${file} ${args.join(' ')}`);
  };
  const execFile = () => assert.fail('callback child invocation must not bypass the injected transport');
  execFile[promisify.custom] = async (...args) => execute(...args);
  t.mock.module('node:child_process', { namedExports: {
    ...childProcess, execFile,
    execFileSync: (file, args) => { assert.deepEqual(args, ['--version']); return '1.0.0'; },
    spawn: () => assert.fail('HTTP fixture must not spawn a process'),
  } });
  t.mock.module('../src/lib/state-engine.js', { namedExports: {
    StateEngine: class extends StateEngine { constructor(...args) { super(...args); engine = this; } },
  } });
  t.mock.module('../src/lib/auth.js', { namedExports: {
    ...await import('../src/lib/auth.js'),
    AuthGate: class extends AuthGate { constructor(...args) { super(...args); auth = this; } },
  } });
  t.mock.module('../src/lib/c4-reader.js', { namedExports: {
    prepareLatestReceived, receivedMessage,
    C4Reader: class extends C4Reader { constructor(...args) { super(...args); reader = this; } },
  } });
  const snapshot = () => ({ view, rows: [{ sessionGroup: view === 'single' ? null : 'origin',
    live: { runId: view === 'single' ? 'single-run' : 'origin-run' } }], instance: {} });
  t.mock.module('../src/lib/workbench/group-snapshot.js', { namedExports: {
    createGroupSnapshot: () => ({
      getSnapshot: async () => { cachedSnapshot = snapshot(); return cachedSnapshot; },
      getCachedSnapshot: () => cachedSnapshot,
      channelRestartCounter: { update() {} },
    }),
  } });
  t.mock.module('../src/lib/core-modules.js', { namedExports: {
    resolveCoreDirectory: () => `${root}/no-core`,
    loadCoreModule: async name => {
      if (name === 'zone1970.js') return { readZone1970Table: () => null };
      if (['event-log.js', 'public-address.js', 'sandbox/profile.js', 'upgrade-block.js', 'runtime-credential.js', 'credentials/resolve.js', 'credentials/check-auth.js'].includes(name)) return import(new URL(`../../../cli/lib/${name}`, import.meta.url));
      if ([
        'runtime/descriptors.js', 'runtime/index.js', 'runtime/contract.js',
        'runtime/agy/models.js', 'runtime/agy/model-catalog.js', 'runtime/agy/orchestrator.js',
        'runtime/agy/usage.js', 'runtime/agy/transcript-steps.js',
      ].includes(name)) return import(new URL(`../../../cli/lib/${name}`, import.meta.url));
      if (name === 'group-start.js') {
        // Core's own start entry point, recording what the Dashboard hands it.
        const core = await import(new URL('../../../cli/lib/group-start.js', import.meta.url));
        return { ...core, submitGroupStart: (body, options) => { startArgs.push(body); return core.submitGroupStart(body, options); } };
      }
      if (['model-rotation-thresholds.js', 'session-usage-reader.js', 'session-hot-ttl.js', 'config-store.js', 'config-lock.js', 'private-file.js', 'pm2.js', 'session-nudge.js', 'session-group-paths.js', 'dream-settings.js', 'model-catalog.js', 'group-stop.js'].includes(name)) return import(new URL('../../../cli/lib/' + name, import.meta.url));
      if (name === 'cgroup-cpu.js') return import('../../../cli/lib/cgroup-cpu.js');
      if (name === 'config.js') return { ZYLOS_DIR: root, readSessionMode: () => ({ mode: coreMode }) };
      if (name === 'am-sock-client.js') return {
        submit: async request => {
          if (request.type === 'start_group') {
            starts.push(request);
            const result = await lifecycle.requestStart(request, {
              configuration: { mode: view, capacity: 2 }, fences: [], restartRequests: [],
              scenes: [...router.scene].map(([sessionGroup, live]) => ({ ...live, sessionGroup })),
            });
            const reply = { version: 1, type: request.type, requestId: request.requestId, ...result };
            assert.equal(validateReply(request, reply), true);
            return { kind: reply.ok ? 'accepted' : 'rejected', reply };
          }
          if (request.type === 'stop_group') {
            stops.push(request);
            const reply = { version: 1, type: request.type, requestId: request.requestId,
              ok: true, result: 'accepted', runId: 'selected-run' };
            assert.equal(validateReply(request, reply), true);
            return { kind: 'accepted', reply };
          }
          restarts.push(request);
          return { kind: 'accepted', reply: { result: 'accepted' } };
        },
        lookupRestartRequest: () => assert.fail('accepted restart must not query a second time'),
      };
      assert.fail(`Unexpected Core module: ${name}`);
    },
  } });
  const backlog = await import('../src/lib/workbench/memory-backlog.js');
  t.mock.module('../src/lib/workbench/memory-backlog.js', { namedExports: {
    ...backlog,
    readBacklogPage(read, params) {
      if (params.get('q') === 'fixture-failure') throw new Error('backlog projection failed');
      return backlog.readBacklogPage(read, params);
    },
  } });
  const scheduleRead = await import('../src/lib/workbench/schedule-read.js');
  t.mock.module('../src/lib/workbench/schedule-read.js', { namedExports: {
    ...scheduleRead,
    scheduleReadResponse(reader, pathname, params, options) {
      if (params.get('q') === 'fixture-failure') throw new Error('schedule read failed');
      return scheduleRead.scheduleReadResponse(reader, pathname, params, options);
    },
  } });
  t.mock.module('../src/lib/workbench/schedule-write.js', { namedExports: {
    createScheduleWrite: () => ({
      async write(_method, _pathname, readBody) {
        await readBody();
        throw new Error('schedule write failed');
      },
    }),
  } });
  process.env.ZYLOS_DIR = root;
  console.log('Detail HTTP isolation:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: root, PM2_HOME: process.env.PM2_HOME, TMPDIR: process.env.TMPDIR, database: path.join(dashboardDir, 'dashboard.db'), transport: 'loopback; all children injected' }));
  const { createServer } = await import(`../src/index.js?group-detail-http=${clock}`);
  if (previous === undefined) delete process.env.ZYLOS_DIR; else process.env.ZYLOS_DIR = previous;
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const tokens = {};
  for (const [index, scope] of ['read', 'admin', 'groups.control', 'groups.settings', 'groups.read'].entries()) {
    const token = `zylos_st_${String(index + 1).repeat(64)}`;
    const key = engine.store.insertApiKey({ name: `fixture-${scope}`, keyHash: hashApiKey(`zylos_ak_${String(index + 3).repeat(64)}`), scope });
    engine.store.insertApiSession({ apiKeyId: Number(key.lastInsertRowid), tokenHash: crypto.createHash('sha256').update(token).digest('hex'), createdAt: clock, scope, expiresAt: clock + 60000 });
    tokens[scope] = token;
  }
  const request = (route, scope = 'read', body) => fetch(origin + route, {
    signal: AbortSignal.timeout(3000),
    method: body === undefined ? 'GET' : route.endsWith('/config') ? 'PUT' : 'POST',
    headers: { Authorization: `Bearer ${tokens[scope]}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const writes = [
    { route: '/config', body: { kind: 'runtime', value: 'codex' } },
    { route: '/actions/start', body: {} },
    { route: '/actions/stop', body: {} },
    ...['interrupt', 'chop-chop', 'restart'].map(action => ({ route: `/actions/${action}`, body: { runId: 'fixture-run', sessionId: 'fixture-session' } })),
  ];

  await t.test('local read keys cannot submit configuration or any group action', async () => {
    const before = calls.length;
    for (const { route, body } of writes) {
      const response = await request('/api/groups/telegram%3Aa' + route, 'read', body);
      assert.equal(response.status, 403, route);
      assert.deepEqual(await response.json(), { ok: false, error: { code: 'insufficient_scope', message: 'insufficient_scope' }, required: 'admin' });
    }
    assert.equal(calls.length, before, 'denied writes must never reach a child transport');
    assert.equal(restarts.length, 0);
    assert.equal(starts.length, 0);
    assert.equal(stops.length, 0);
  });








  await t.test('invalid group keys are rejected before any child command or restart submission', async () => {
    const before = calls.length, restartBefore = restarts.length;
    for (const key of ['--json', 'a%2Fb']) {
      const base = '/api/groups/' + key;
      for (const suffix of ['/runs', '/events', '/messages', '/backlog', '']) {
        const response = await request(base + suffix, 'admin');
        assert.equal(response.status, 400, key + suffix);
        assert.equal((await response.json()).error.code, 'SESSION_GROUP_INVALID');
      }
      for (const { route, body } of writes) {
        const response = await request(base + route, 'admin', body);
        assert.equal(response.status, 400, key + route);
        assert.equal((await response.json()).error.code, 'SESSION_GROUP_INVALID');
      }
    }
    assert.equal(calls.length, before);
    assert.equal(restarts.length, restartBefore);
    assert.equal(starts.length, 0);
  });

  // A credential change goes to the Core CLI with only the id, asks for confirmation first, and answers with
  // known fields and fixed wording.
  await t.test('a credential change is confirmed before it is submitted, once, with the id only', async () => {
    const SENTINEL = 'CLI-TEXT-SENTINEL-6b0d';
    const route = '/api/groups/telegram%3Aa/config';
    const credentialCalls = () => calls.filter(({ file, args }) => file === 'zylos' && args[1] === 'credential').map(({ args }) => args);
    const base = ['group', 'credential', 'set', '--group', 'telegram:a', '--runtime', 'claude', '--credential', 'abcdefghijkl', '--json'];
    credentialReply = args => args.includes('--yes')
      // Core's reply: the credential the group now names, what it resolves to, the running one and the restart.
      ? { ok: true, data: { configured: 'abcdefghijkl', resolved: { id: 'abcdefghijkl', source: 'group' }, changed: true,
        running: 'abcdefghijkl', restart: { status: 'accepted', reason: SENTINEL }, path: SENTINEL } }
      : { ok: false, error: { code: 'CONFIRMATION_REQUIRED', message: `This change will interrupt ${SENTINEL}`, persisted: [] } };
    try {
      const unconfirmed = await request(route, 'admin', { kind: 'credential', runtime: 'claude', credentialId: 'abcdefghijkl' });
      assert.equal(unconfirmed.status, 409);
      // The wording is the Dashboard's own, never the CLI's (the module would be loaded before this file's mocks).
      const refusal = await unconfirmed.json();
      assert.deepEqual([refusal.ok, Object.keys(refusal.error).sort(), refusal.error.code], [false, ['code', 'message'], 'CONFIRMATION_REQUIRED']);
      assert.equal(refusal.error.message.includes(SENTINEL), false);
      assert.deepEqual(credentialCalls(), [base]);

      const confirmed = await request(route, 'admin', { kind: 'credential', runtime: 'claude', credentialId: 'abcdefghijkl', confirmed: true });
      assert.equal(confirmed.status, 200);
      assert.deepEqual(await confirmed.json(), { ok: true,
        data: { sessionGroup: 'telegram:a', desired: { credential: 'abcdefghijkl' }, restart: { status: 'accepted' } } });
      assert.deepEqual(credentialCalls(), [base, [...base, '--yes']]);

      credentialReply = () => ({ ok: true, data: { configured: null, resolved: { id: 'builtin', source: 'builtin' }, changed: true, running: null } });
      const reset = await request(route, 'admin', { kind: 'credential', runtime: 'codex', credentialId: null });
      assert.deepEqual([reset.status, await reset.json()], [200, { ok: true, data: { sessionGroup: 'telegram:a', desired: { credential: null } } }]);
      assert.deepEqual(credentialCalls().at(-1), ['group', 'credential', 'reset', '--group', 'telegram:a', '--runtime', 'codex', '--json']);

      // The least permissions: a groups.settings key saves a credential, a groups.read key reads the detail that names
      // it and cannot change it.
      const saved = credentialCalls().length;
      assert.equal((await request(route, 'groups.settings', { kind: 'credential', runtime: 'codex', credentialId: null })).status, 200);
      assert.equal(credentialCalls().length, saved + 1);
      const refusedRead = await request(route, 'groups.read', { kind: 'credential', runtime: 'codex', credentialId: null });
      assert.equal(refusedRead.status, 403);
      await refusedRead.arrayBuffer();
      assert.equal(credentialCalls().length, saved + 1);
      // A groups.read key reads the detail with its configuration; what config.credential holds is checked in
      // group-config-credential.test.js, since this server reads no Core configuration store.
      const detail = await request('/api/groups/origin?include=config', 'groups.read');
      assert.equal(detail.status, 200);
      await detail.arrayBuffer();

      const before = credentialCalls().length;
      for (const change of [{ kind: 'credential', runtime: 'claude', credentialId: '../x' },
        { kind: 'credential', credentialId: 'abcdefghijkl' }, { kind: 'credential', runtime: 'claude', credentialId: 'abcdefghijkl', confirmed: 'yes' }]) {
        const refused = await request(route, 'admin', change);
        assert.equal((await refused.json()).error.code, 'INVALID_ARGUMENT', JSON.stringify(change));
      }
      assert.equal(credentialCalls().length, before);

      // A CLI failure or crash shows only a known code with fixed wording.
      for (const [reply, code] of [
        [{ ok: false, error: { code: `ODD_${SENTINEL}`, message: SENTINEL } }, 'CREDENTIAL_ERROR'],
        [{ ok: false, error: { code: 'CREDENTIAL_NOT_FOUND', message: SENTINEL } }, 'CREDENTIAL_NOT_FOUND'],
        [Object.assign(new Error(SENTINEL), { stdout: '' }), 'RESULT_UNKNOWN'],
      ]) {
        credentialReply = () => reply;
        const response = await request(route, 'admin', { kind: 'credential', runtime: 'claude', credentialId: 'abcdefghijkl', confirmed: true });
        const text = await response.text();
        assert.equal(JSON.parse(text).error.code, code);
        assert.equal(text.includes(SENTINEL), false);
      }
      // A group that was starting or changed, and a save an upgrade kept from restarting, keep what the page shows.
      for (const [reply, extra] of [
        [{ code: 'SESSION_STARTING', reason: 'scope_changed', sessionGroup: 'telegram:a', stateUnverified: true },
          { reason: 'scope_changed', sessionGroup: 'telegram:a', stateUnverified: true }],
        [{ code: 'UPGRADE_IN_PROGRESS', persisted: ['credential'] }, { persisted: ['credential'] }],
      ]) {
        credentialReply = () => ({ ok: false, error: { ...reply, message: SENTINEL } });
        const response = await request(route, 'admin', { kind: 'credential', runtime: 'claude', credentialId: 'abcdefghijkl', confirmed: true });
        const { error } = await response.json();
        assert.deepEqual({ ...error, message: undefined }, { code: reply.code, message: undefined, ...extra });
        assert.equal(error.message.includes(SENTINEL), false);
      }
    } finally {
      credentialReply = null;
    }
  });

  await t.test('group stop submits its options and returns the accepted run', async () => {
    const route = '/api/groups/telegram%3Aa/actions/stop';
    assert.equal((await request(route, 'admin', { interrupt: 'true' })).status, 400);
    assert.equal((await request('/api/groups/origin/actions/stop', 'admin', {})).status, 400);
    coreMode = 'single';
    try {
      const single = await request(route, 'admin', {});
      assert.equal(single.status, 409);
      assert.equal((await single.json()).error.code, 'not_multi');
    } finally {
      coreMode = 'multi';
    }
    assert.deepEqual(stops, []);
    const response = await request(route, 'admin', { interrupt: true });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.submission, 'accepted');
    assert.equal(result.runId, 'selected-run');
    assert.deepEqual(stops, [{ version: 1, type: 'stop_group', requestId: result.requestId,
      sessionGroup: 'telegram:a', interrupt: true }]);
  });

  // Run when group start dispatch, body decoding, or supervisor admission transport changes.
  // Skip rendering-only changes. This uses the same private loopback and injected IPC above.
  await t.test('an asynchronous start applies the selected configuration and exemption to a new run', async () => {
    const response = await request('/api/groups/dashboard%3Anew/actions/start', 'admin', {
      runtime: 'codex', model: 'example-model', effort: 'high', evictExempt: true,
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.result, 'accepted');
    assert.equal(result.submission, 'accepted');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0], { version: 1, type: 'start_group', requestId: result.requestId,
      sessionGroup: 'dashboard:new', runtime: 'codex', model: 'example-model', effort: 'high', evictExempt: true });
    assert.deepEqual(startStore.resolveSessionLaunchConfig({ sessionGroup: 'dashboard:new', sessionMode: 'multi' }),
      { mode: 'override', runtime: 'codex', model: 'example-model', effort: 'high' });
    const group = 'dashboard:new';
    const slot = () => startStore.listSlotOccupancy().find(row => row.sessionGroup === group);
    const marker = () => router.sqlite.prepare('SELECT evict_exempt FROM run_endings WHERE session_group=?').get(group).evict_exempt;
    assert.equal(startStore.listPendingContinuations()[0]?.sessionGroup, group);
    assert.equal(slot(), undefined);
    assert.equal(marker(), 1);
    router.put('origin');
    await router.create().initialize();
    await router.rounds(2);
    router.advance(5000);
    await router.rounds(4);
    assert.equal(slot()?.evictExempt, true);
    assert.equal(marker(), 0);
    startStore.recordRunEnd(group, { runId: slot().runId, reason: 'ttl' });
    router.scene.delete(group);
    assert.equal(slot(), undefined);
    router.put(group, { runId: 'replacement' });
    assert.equal(slot()?.evictExempt, false);

    const inherited = await fetch(origin + '/api/groups/dashboard%3Ainherit/actions/start', {
      method: 'POST', headers: { Authorization: `Bearer ${tokens.admin}` }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(inherited.status, 200);
    assert.equal((await inherited.json()).result, 'accepted');
    assert.deepEqual(startStore.listOverridesForGroups(['dashboard:inherit']), { runtime: [], model: [], credential: [], defaultCredentials: {} });
  });

  // Run for the existing-run exemption path through HTTP and Supervisor admission.
  await t.test('a start for a compatible running group marks the current run exempt', async () => {
    const group = 'dashboard:new';
    const response = await request('/api/groups/dashboard%3Anew/actions/start', 'admin', { evictExempt: true });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.result, 'already_running');
    assert.equal(result.runId, 'replacement');
    assert.equal(result.evictExempt, true);
    assert.equal(startStore.listSlotOccupancy().find(row => row.sessionGroup === group)?.evictExempt, true);
  });

  // A start may name a credential with the group control permission alone. The Dashboard hands it to Core's start
  // entry point (Core's start request carries it once Core reads it) and answers with the known result fields.
  await t.test('a start naming a credential needs only group control and reaches Core with it', async () => {
    const route = '/api/groups/dashboard%3Acred/actions/start';
    const before = [starts.length, startArgs.length];
    for (const [scope, body, status] of [['read', { credential: 'abcdefghijkl' }, 403], ['groups.control', { credential: 7 }, 400],
      ['groups.control', { credential: ' ' }, 400]]) {
      const refused = await request(route, scope, body);
      assert.equal(refused.status, status, `${scope} ${JSON.stringify(body)}`);
      await refused.arrayBuffer();
    }
    assert.deepEqual([starts.length, startArgs.length], before);
    const response = await request(route, 'groups.control', { credential: 'abcdefghijkl' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(startArgs.slice(before[1]), [{ credential: 'abcdefghijkl', sessionGroup: 'dashboard:cred' }]);
    assert.equal(starts.length, before[0] + 1);
    // The pool may be full by now: either way the supervisor's own result comes back.
    assert.ok(['accepted', 'no_capacity'].includes(result.result), result.result);
    assert.deepEqual({ ...result, requestId: typeof result.requestId }, { ok: true, submission: 'accepted', result: result.result, requestId: 'string' });
  });

  const renamePath = '/api/groups/telegram%3Aa/name';
  const adminWrite = (route, method, body) => fetch(origin + route, {
    method, body, signal: AbortSignal.timeout(3000),
    headers: { Authorization: `Bearer ${tokens.admin}`, 'Content-Type': 'application/json' },
  });
  const failures = [
    {
      method: 'GET', path: '/api/memory/entries', message: 'display-name list failed',
      send: () => request('/api/memory/entries'),
      bad: () => request('/api/memory/entries?limit=0'),
      inject: mock => mock.method(engine.store, 'listGroupDisplayNames', () => { throw new Error('display-name list failed'); }),
    },
    {
      method: 'GET', path: '/api/memory/backlog', message: 'backlog projection failed',
      send: () => request('/api/memory/backlog?q=fixture-failure'),
      bad: () => request('/api/memory/backlog?limit=0'),
    },
    {
      method: 'GET', path: '/api/schedules', message: 'schedule read failed',
      send: () => request('/api/schedules?q=fixture-failure'),
      bad: () => request('/api/schedules?limit=0'),
    },
    {
      method: 'PUT', path: renamePath, message: 'display-name write failed',
      send: () => adminWrite(renamePath, 'PUT', '{"name":"New name"}'),
      bad: () => adminWrite(renamePath, 'PUT', '{"name":""}'),
      inject: mock => mock.method(engine.store, 'writeGroupDisplayName', () => { throw new Error('display-name write failed'); }),
    },
    {
      method: 'POST', path: '/api/schedules', message: 'schedule write failed',
      send: () => adminWrite('/api/schedules', 'POST', '{}'),
      bad: () => adminWrite('/api/schedules', 'POST', '{'),
    },
  ];
  for (const { method, path, message, send, bad, inject } of failures) {
    await t.test(`${method} ${path} logs a generic failure once and keeps bad requests quiet`, async caseTest => {
      const log = caseTest.mock.method(console, 'error', () => {});
      inject?.(caseTest.mock);
      const rejected = await bad();
      assert.equal(rejected.status, 400);
      await rejected.json();
      assert.equal(log.mock.callCount(), 0);

      const response = await send();
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { ok: false, error: { code: 'internal_error', message: 'internal_error' } });
      assert.deepEqual(log.mock.calls.map(call => call.arguments), [
        [`[http] internal_error method=${method} path=${path} code=- error=${message}`],
      ]);
    });
  }

  // Run when the automatic dreaming switch's instance field or defaults route changes, or how the backlog card reads it.
  // Uses the real Core config reader and lock on this fixture's private config file.
  await t.test('the automatic dreaming switch is read from and saved through the instance routes', async () => {
    const configFile = path.join(root, '.zylos/config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ memory_dream_enabled: 'false' }));
    const readSwitch = async () => {
      const response = await request('/api/instance');
      assert.equal(response.status, 200);
      return (await response.json()).dream_enabled;
    };
    const save = enabled => fetch(origin + '/api/instance/defaults', {
      method: 'PUT', signal: AbortSignal.timeout(3000),
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'dream-enabled', enabled }),
    });
    // Origin's months-old pending message: listed with its count either way, late only while dreaming is on.
    const readBacklog = async () => {
      const response = await request('/api/memory/backlog');
      assert.equal(response.status, 200);
      const { items, summary } = await response.json();
      const { count, aged } = items.find(row => row.sessionGroup === 'origin');
      return { count, aged, summaryAged: summary.aged };
    };
    assert.equal(await readSwitch(), false, 'a saved "false" string means automatic dreaming is off');
    const off = await readBacklog();
    assert.deepEqual({ aged: off.aged, summaryAged: off.summaryAged }, { aged: false, summaryAged: 0 });
    const saved = await save(true);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).dream_enabled, true);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).memory_dream_enabled, true);
    assert.equal(await readSwitch(), true);
    assert.deepEqual(await readBacklog(), { count: off.count, aged: true, summaryAged: 1 });
  });
});
