import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as childProcess from 'node:child_process';
import Database from '../skills/comm-bridge/scripts/sqlite-driver.js';
import { guardDatabase } from '../skills/comm-bridge/scripts/sqlite-schema.js';
import * as schedulerSchema from '../skills/scheduler/scripts/schema.js';
import { createSessionObservations, createInstancePayloadReader } from '../skills/dashboard/src/lib/session-observations.js';
import { CoreState } from '../skills/dashboard/src/lib/core-state.js';
import { Store } from '../skills/dashboard/src/lib/store.js';
import { generateApiKey, hashApiKey, hashPassword } from '../skills/dashboard/src/lib/auth.js';
import { createGroupSnapshot, systemSample } from '../skills/dashboard/src/lib/workbench/group-snapshot.js';
import { loadCoreModule as originalLoadCoreModule, resolveCoreDirectory } from '../skills/dashboard/src/lib/core-modules.js';
import { readSessionModeStatus } from '../cli/lib/session-mode-status.js';
import { SseHub } from '../skills/dashboard/src/lib/sse.js';
import { ChatChangeObserver } from '../skills/dashboard/src/lib/chat/change-observer.js';
import { loadCoreModule as loadTranscriptCore } from '../skills/dashboard/src/lib/core-modules.js';
const { getRuntime: getTranscriptRuntime } = await loadTranscriptCore('runtime/index.js');
const { transcript: claudeTranscript } = (await getTranscriptRuntime('claude')).usage;

// Real HTTP, auth, SQLite, group projection and usage boundary. Run when these
// object routes or authorization rules change; skip unrelated presentation work.
// The official runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR before any
// import. This fixture owns its root and DBs; no runtime, PM2 or tmux is started.
// Action/deletion/CLI/IPC adapters are deterministic; HTTP binds loopback only,
// HTTPS and every other child process are rejected. Teardown closes streams,
// server connections and DB handles before deleting only this fixture's root.
test('dashboard object APIs expose both modes and reject retired routes and unauthorized writes', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-objects-'));
  const data = path.join(root, 'components/dashboard');
  for (const dir of [data, path.join(root, '.zylos'), path.join(root, 'activity-monitor'), path.join(root, 'comm-bridge')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Singapore\n');
  fs.writeFileSync(path.join(root, 'activity-monitor/restart-requests.json'), '[]');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ auth: { enabled: true, password: hashPassword('fixture-password') }, fleet: { agents: ['remote-fixture', 'remote-alpha', 'remote-beta'].map(name => ({ name, base_url: 'http://127.0.0.1:1', read_api_key: 'fixture' })) }, chat: { allowRemote: true } }));
  const configFile = path.join(root, '.zylos/config.json');
  let usageVersion = '1.0.0', usageModel = 'fixture-model', usageEffort = 'high', modeStatusReadable = true, originRun = 'fixture-run';
  let mode = 'single', clock = Date.now(), server, seedStore, catalogReadable = true, groupListReadable = true;
  let originRuntime = 'claude', originReady = true, pinWorking = false, workingRuntime = 'claude', overrideFixture = [];
  const isOrigin = key => key === null || key === 'origin';
  const actionCalls = [], cliCalls = [], runtimeCalls = [], records = [];
  const coreCli = fileURLToPath(new URL('../cli/zylos.js', import.meta.url));
  const upgradeInvoker = [process.execPath, coreCli];
  const upgradeCalls = from => cliCalls.slice(from).filter(call => call.includes('upgrade'));
  let checker, installedCore = '1.4.0', tags = ['v1.5.2', 'v2.0.0', 'v1.6.0-beta.1'];
  let runtimeHold = null; // while set, the next `zylos runtime` answers only when this promise settles
  let backgroundCheck;
  const savedRoot = process.env.ZYLOS_DIR;
  const savedCodexBin = process.env.CODEX_BIN;
  const savedAgyBin = process.env.AGY_BIN;
  const codexBin = path.join(root, 'codex-fixture');
  const agyBin = path.join(root, 'agy-fixture');
  fs.writeFileSync(codexBin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  fs.writeFileSync(agyBin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.CODEX_BIN = codexBin;
  process.env.AGY_BIN = agyBin;
  process.env.ZYLOS_DIR = root;
  const writeMode = next => { mode = next; clock += 3000; fs.writeFileSync(configFile, JSON.stringify({ session_mode: mode, runtime: 'claude' })); };
  writeMode('single');
  const c4 = new Database(path.join(root, 'comm-bridge/c4.db'));
  c4.pragma('journal_mode = WAL');
  c4.exec(`CREATE TABLE conversations(id INTEGER PRIMARY KEY,timestamp TEXT,direction TEXT,channel TEXT,endpoint_id TEXT,content TEXT,session_group TEXT,status TEXT,delivery_action TEXT);
    CREATE INDEX idx_conv_group_id ON conversations(session_group, id);
    CREATE TABLE slot_occupancy(session_group TEXT,run_id TEXT,state TEXT,held_until INTEGER,created_at INTEGER);`);
  c4.prepare('INSERT INTO conversations VALUES(1,?,?,?,?,?,?,?,NULL)').run(new Date().toISOString(), 'in', 'telegram', 'fixture', 'Fixture message', 'telegram:working', 'delivered');
  c4.close();
  fs.mkdirSync(path.join(root, 'memory')); fs.writeFileSync(path.join(root, 'memory/example.md'), '# Fixture memory\n');
  fs.mkdirSync(path.join(root, 'scheduler'));
  const scheduler = new Database(path.join(root, 'scheduler/scheduler.db'));
  const scriptSummary = 'df -h /\n# ' + '🧪'.repeat(190);
  const scriptCommand = scriptSummary + '结尾';
  const now = Math.floor(clock / 1000);
  try {
    guardDatabase(scheduler, schedulerSchema);
    // The object routes need one script and one prompt task with history.
    scheduler.transaction(() => {
      const addTask = scheduler.prepare(`INSERT INTO tasks
        (id, name, prompt, type, cron_expression, next_run_at, created_at, updated_at, command, timeout_seconds)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      addTask.run('minute', 'Script fixture', '', 'recurring', '* * * * *', (Math.floor(now / 60) + 1) * 60, now, now, scriptCommand, 1800);
      addTask.run('once', 'Prompt fixture', 'Fixture reminder', 'one-time', null, now + 3600, now, now, null, null);
      scheduler.prepare(`INSERT INTO task_history (task_id, executed_at, completed_at, status, duration_ms)
        VALUES ('once', ?, ?, 'success', 1000)`).run(now - 60, now - 59);
    })();
  } finally {
    scheduler.close();
  }
  const previousGet = https.get;
  https.get = () => {
    const request = Object.assign(new EventEmitter(), { destroy() {}, end() {} });
    setImmediate(() => request.emit('error', new Error('HTTPS blocked by isolated fixture')));
    return request;
  };
  t.after(async () => {
    https.get = previousGet;
    if (server) { await server.closeAttachments?.(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    seedStore?.close();
    if (savedRoot === undefined) delete process.env.ZYLOS_DIR; else process.env.ZYLOS_DIR = savedRoot;
    if (savedCodexBin === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = savedCodexBin;
    if (savedAgyBin === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = savedAgyBin;
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.ok(root.startsWith(process.env.TMPDIR + path.sep));
  console.log('Dashboard object API isolation:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: process.env.ZYLOS_DIR,
    PM2_HOME: process.env.PM2_HOME, TMPDIR: process.env.TMPDIR, root, database: path.join(data, 'dashboard.db'), c4: path.join(root, 'comm-bridge/c4.db'),
    tmux: 'none; no subprocess allowed', IPC: 'injected', network: 'loopback HTTP only; HTTPS blocked' }));

  const catalog = () => ['origin', 'telegram:working', 'telegram:child', ...Array.from({ length: 57 }, (_, i) => `telegram:offline-${i}`)]
    .map(sessionGroup => ({ sessionGroup, componentName: sessionGroup === 'origin' ? null : 'telegram', sessionGroupName: sessionGroup.split(':')[1],
      lastActivityAt: clock - (sessionGroup.includes('offline') ? 9 * 86400000 : 1000), preview: {
        timestamp: clock - (sessionGroup === 'telegram:working' ? 100 : 1000),
        text: sessionGroup === 'telegram:working' ? 'Latest channel message' : 'Fixture message',
        message: sessionGroup === 'telegram:working' ? 'Latest channel message' : 'Fixture message',
        messageSource: sessionGroup === 'telegram:working' ? { kind: 'header' } : undefined,
        messageRaw: sessionGroup === 'telegram:working' ? '[Telegram fixture] Latest channel message' : 'Fixture first message' } }));
  const cli = { runC4Db: async args => {
    cliCalls.push(args);
    if (!catalogReadable && args[0] === 'groups') return { ok: false, reason: 'fixture_catalog_failed' };
    return { ok: true, data: args[0] === 'groups' ? args.includes('--raw') ? catalog().filter(row => row.sessionGroup === args[2]) : args.includes('--active-since') ? { groups: catalog(), hasOlder: false } : catalog()
      : args[0] === 'unsummarized' ? { count: 0, firstAt: null } : { groups: [{ sessionGroup: 'telegram:working', pending: { count: 3, oldestAt: clock - 1000, head: { id: 1, priority: 0 } }, running: { count: 0 } }], globalFence: null } };
  } };
  // The snapshot reads the same fixture catalog and queues in process; calls are recorded in the command's argument form.
  const coreReads = {
    groups: (options = {}) => cli.runC4Db(options.keyMatch === undefined ? ['groups', '--json']
      : ['groups', '--key-match', options.keyMatch, '--limit', String(options.limit), '--raw', '--json']),
    groupQueues: () => cli.runC4Db(['group-queues', '--json']),
    readOverrides: async () => ({ ok: true, data: { baseline: { runtime: JSON.parse(fs.readFileSync(configFile)).runtime },
      runtime: pinWorking ? [{ sessionGroup: 'telegram:working', runtime: workingRuntime }] : overrideFixture, model: [] } }) };
  const fakeExecute = (file, args, options, callback) => {
    if (typeof options === 'function') callback = options;
    cliCalls.push([String(file), ...args]);
    let data;
    if (file === 'curl') {
      assert.equal(args.at(-1), 'https://api.github.com/repos/zylos-ai/zylos-core/tags?per_page=100');
      queueMicrotask(() => tags ? callback(null, JSON.stringify(tags.map(name => ({ name }))), '')
        : callback(new Error('fixture tags unavailable'), '', ''));
      return { stdin: Object.assign(new EventEmitter(), { end() {} }) };
    }
    if (file === agyBin && args.at(-1) === 'models') {
      callback(Object.assign(new Error('fixture login required'), { code: 1,
        stdout: '', stderr: 'Please sign in' }), '', 'Please sign in');
      return new EventEmitter();
    }
    if (file === 'zylos' && args[0] === 'group' && args[1] === 'overrides') data = { baseline: { runtime: 'claude' }, runtime: [], model: [], runtimeTotal: 0, nextAfter: null };
    else if (file === 'zylos' && args[0] === 'group') data = { resolved: args[1] === 'runtime' ? { runtime: 'claude' } : { runtime: 'claude', mode: 'default' } };
    else if (file === 'zylos' && args[0] === 'runtime' && runtimeHold) {
      const hold = runtimeHold;
      runtimeHold = null;
      hold.then(() => fakeExecute(file, args, options, callback));
      return new EventEmitter();
    }
    else if (file === process.execPath && args[0] === coreCli && args[1] === 'runtime' && args[2] === 'upgrade') {
      assert.equal(options.timeout, 365_000);
      const runtime = args[3];
      const code = !args.includes('--yes') ? 'CONFIRMATION_REQUIRED'
        : { claude: 'RUNTIME_UPGRADE_FAILED', agy: 'RUNTIME_UPGRADE_TIMEOUT' }[runtime];
      if (code) {
        const error = new Error(code);
        error.stdout = JSON.stringify({ ok: false, error: { code, message: 'Fixture upgrade response',
          ...(code === 'CONFIRMATION_REQUIRED' && { groups: ['telegram:working'] }) } });
        callback(error);
        return new EventEmitter();
      }
      data = { result: 'updated', groups: [{ sessionGroup: 'telegram:working', runId: 'working-run',
        restart: { status: 'not_restarted', reason: 'stale_target' } }], groupsComplete: false,
        observationErrors: [{ source: 'session', sessionGroup: 'origin', code: 'READ_FAILED', message: 'Fixture read failed' }] };
    }
    else if (file === 'zylos' && args[0] === 'runtime') {
      runtimeCalls.push(args);
      const requested = args[1];
      if (requested === 'agy') {
        callback(null, JSON.stringify({ ok: false, error: { code: 'AUTH_FAILED', message: 'Fixture login was rejected' } }), '');
        return new EventEmitter();
      }
      const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (current.runtime !== requested) fs.writeFileSync(configFile, JSON.stringify({ ...current, runtime: requested }));
      data = { result: current.runtime === requested ? 'unchanged' : 'saved', baseline: requested };
      if (backgroundCheck && data.result === 'saved') Object.assign(data, {
        sessionMode: mode, waiting: 1, groups: [{ sessionGroup: 'origin', restart: {
          status: 'waiting', runId: originRun, runtime: originRuntime, reason: 'starting', deadlineAt: clock + 74000,
        } }],
      });
    }
    else if (file === process.execPath && args[0]?.endsWith('/c4-control.js') && args[1] === 'enqueue') data = { id: 7 };
    else if (file === process.execPath && args[0]?.endsWith('/scheduler/scripts/cli.js')) { callback(null, JSON.stringify({ ok: true, data: { id: 'fixture-task' } }), ''); return new EventEmitter(); }
    else throw new Error(`Unexpected child process in HTTP fixture: ${file} ${args[0]}`);
    callback(null, JSON.stringify({ ok: true, data }), ''); return new EventEmitter();
  };
  fakeExecute[Symbol.for('nodejs.util.promisify.custom')] = (file, args, options) => new Promise((resolve, reject) => {
    fakeExecute(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
  });
  t.mock.module('node:child_process', { namedExports: { ...childProcess, execFile: fakeExecute,
    execFileSync: () => { throw new Error('Synchronous child processes are forbidden in HTTP fixture'); } } });
  t.mock.module('../skills/dashboard/src/lib/installed-versions.js', { namedExports: { createInstalledVersionReader: () => async () => ({ zylos: installedCore, claude: '1.0.0', codex: '1.0.0' }) } });
  const { VersionChecker } = await import('../skills/dashboard/src/lib/version-checker.js');
  t.mock.method(VersionChecker.prototype, 'start', function () { checker = this; });
  t.mock.module('../skills/dashboard/src/lib/workbench/core-cli.js', { namedExports: { createCoreCli: () => cli } });
  const names = await import('../skills/dashboard/src/lib/workbench/display-names.js');
  t.mock.module('../skills/dashboard/src/lib/workbench/display-names.js', { namedExports: { ...names,
    createDisplayNames: options => names.createDisplayNames({ ...options, runC4Db: cli.runC4Db }),
  } });
  t.mock.module('../skills/dashboard/src/lib/workbench/group-actions.js', { namedExports: {
    createGroupActions: () => async (key, action, body) => { actionCalls.push({ key, action, body }); return { ok: true, action, submission: 'submitted' }; },
  } });
  const deletion = await import('../skills/dashboard/src/lib/workbench/group-deletion.js');
  t.mock.module('../skills/dashboard/src/lib/workbench/group-deletion.js', { namedExports: { ...deletion,
    createGroupDeletionRoutes: options => deletion.createGroupDeletionRoutes({ ...options, core: async (target, options) => {
      actionCalls.push({ deletion: target, preview: options.preview }); return { ok: true, preview: options.preview, operationId: 'fixture-operation', cutoffId: 1 };
    } }),
  } });
  // One health record per engine credential, as in production: the status view and each session's own read see the same one.
  const rateLimited = () => ({ health: 'rate_limited', cooldownUntil: clock / 1000 + 60, updatedAt: clock });
  const reader = { readSessionState: async key => {
    const runtime = isOrigin(key) ? originRuntime : key === 'telegram:working' ? workingRuntime : 'claude';
    const usage = key === 'telegram:working' && runtime === 'codex'
      ? { model: usageModel }
      : { version: usageVersion, effort: { level: usageEffort }, model: { id: usageModel }, context_window: { used_percentage: 25 } };
    return {
      identity: { present: isOrigin(key) || ['telegram:working', 'telegram:child'].includes(key),
        ready: isOrigin(key) ? originReady : true, runtime,
        runId: isOrigin(key) ? originRun : 'fixture-run', sessionId: 'fixture-session', createdAt: clock / 1000 - 10,
        launchConfig: { runtime, mode: 'default' } },
      status: { valid: true, sampledAt: clock, value: { state: key === 'telegram:working' ? 'busy' : 'idle' } },
      usage: { valid: true, value: usage },
    };
  },
    readLiveIdentity: async key => ({ ...(await reader.readSessionState(key)).identity, tmuxName: 'zylos-group-origin' }),
    readRuntimeHealth: async () => rateLimited(), readAccountUsage: async () => null,
    resolveTargetRuntime: async () => 'claude' };
  reader.readSessionStates = async (groups, { includeAllLive }) => {
    const keys = includeAllLive ? [...new Set([...groups, 'origin', 'telegram:working', 'telegram:child'])] : groups;
    return new Map(await Promise.all(keys.map(async key => [key, await reader.readSessionState(key)])));
  };
  const core = async name => {
    if (name === 'config-restart.js' && backgroundCheck) return {
      ...await originalLoadCoreModule(name), waitForConfigRestart: backgroundCheck,
    };
    if (name === 'config.js') return { ...await originalLoadCoreModule(name), readSessionMode: () => {
      if (mode === 'unreadable') throw Object.assign(new Error('fixture configuration unreadable'), { code: 'CONFIG_UNREADABLE' });
      return { mode };
    } };
    if (name === 'am-sock-client.js') return { submit: async () => ({ kind: 'rejected', reply: { code: 'invalid_request' } }),
      lookupRestartRequest: async (requestId, options) => {
        assert.equal(options.sessionGroup, 'origin', 'the request lookup is bound to the group named in the HTTP path');
        assert.equal(requestId, '11111111-1111-4111-8111-111111111111');
        return 'done';
      } };
    if (name === 'session-mode-status.js') return { readSessionModeStatus: options => { if (!modeStatusReadable) throw Object.assign(new Error('fixture status failure'), { code: 'FIXTURE_UNREADABLE' }); return readSessionModeStatus({ ...options,
      db: { getModeTransition: async () => ({ run_id: 'fixture-transition', source_mode: 'single', target_mode: 'multi', phase: 'draining', reason: 'fixture-block', created_at: Math.floor(clock / 1000) - 1, updated_at: Math.floor(clock / 1000) }),
        getDrainFence: async () => null, getLastCompletedModeTransition: async () => null },
      readEvents: () => [{ run_id: 'fixture-transition', event: 'transition_blocked', reason: 'fixture-block', ts: clock - 1000 }],
      probeSupervisor: async () => false }); } };
    if (name === 'session-state-reader.js') return reader;
    return originalLoadCoreModule(name);
  };
  t.mock.module('../skills/dashboard/src/lib/core-modules.js', { namedExports: { loadCoreModule: core, resolveCoreDirectory } });
  const actions = await import('../skills/dashboard/src/lib/actions.js');
  t.mock.module('../skills/dashboard/src/lib/actions.js', { namedExports: { ...actions,
    handleAction: async (action, body, config) => {
      actionCalls.push({ action, body });
      return action === 'upgrade-cc' || action === 'switch-runtime' && body.runtime ? actions.handleAction(action, body, config) : { ok: true, action };
    } } });
  // The real shared provider was imported before the module mock above. Inject
  // its Core loader explicitly so the batch and HTTP routes share this fixture.
  t.mock.module('../skills/dashboard/src/lib/session-observations.js', { namedExports: {
    createSessionObservations: options => createSessionObservations({ ...options, loadCoreModule: core, now: () => clock }),
    createInstancePayloadReader,
  } });
  const originState = () => ({ state: 'IDLE', runtime: 'claude', ready: true, sampledAt: clock, sessionId: 'fixture-session', runId: 'fixture-run',
    running_tools: [], active_subagents: [], subagent_tools: [], source: {}, updated_at: new Date(clock).toISOString() });
  t.mock.method(CoreState.prototype, 'refresh', async function (options) {
    // Like the real refresh, a failed observation read is recorded, not thrown.
    try { await this.sessionObservations.get(options); } catch { /* reported by the snapshot */ }
    return originState();
  });
  t.mock.method(CoreState.prototype, 'getState', originState);
  t.mock.method(CoreState.prototype, 'getUsageObservation', () => ({ valid: true, value: { model: { id: 'fixture-model' }, context_window: { used_percentage: 25 } } }));
  t.mock.module('../skills/dashboard/src/lib/cgroup-resources.js', { namedExports: { createCgroupCollector: () => ({ sample() {}, read: () => ({}) }) } });
  const { SystemCollector } = await import('../skills/dashboard/src/lib/collectors/system-collector.js');
  t.mock.method(SystemCollector.prototype, 'getLatestSystemData', () => ({ collectedAt: clock, resource_scope: 'container', cpu_source: 'container', mem_source: 'container', disk_total_bytes: 4096, cpu_pct: 20, cpu_count: 2, mem_pct: 25, mem_used_bytes: 256, mem_total_bytes: 1024, disk_used_pct: 40, disk_free_bytes: 2048 }));
  const { collectStatus } = await import('../cli/lib/status-view.js');
  t.mock.module('../skills/dashboard/src/lib/workbench/group-snapshot.js', { namedExports: { systemSample,
    createGroupSnapshot: options => createGroupSnapshot({ ...options, now: () => clock, core: coreReads,
      loadCoreModule: async name => name === 'status-view.js' ? { collectStatus: options => collectStatus({ ...options,
        mode: () => ({ mode }), resolveRoot: () => root, configIssue: () => null, requests: () => [], now: () => clock,
        list: () => {
          if (!groupListReadable) throw new Error('fixture group list unavailable');
          return [{ sessionGroup: 'telegram:working' }, { sessionGroup: 'telegram:child' }];
        },
        facts: () => ({ originNeed: null }), health: () => rateLimited(),
      }) } : name === 'config.js' ? { readSessionMode: () => ({ mode }) }
        : name === 'session-pool-config.js' ? { readPoolCapacity: () => ({ k: 3, valid: true, fresh: true }) } : core(name),
    }),
  } });
  const { writeMemory } = await import('../skills/zylos-memory/scripts/memory-write.js');
  t.mock.module('../skills/dashboard/src/lib/workbench/memory-write.js', { namedExports: {
    createMemoryWriter: () => (rel, { text, sha256 }) => writeMemory({ path: rel, sha256, content: text, env: { HOME: process.env.HOME, ZYLOS_DIR: root } }, { currentRunId: async () => null }),
    executeMemoryWrite: () => { throw new Error('CLI transport is replaced by the real in-process memory writer in this fixture'); },
  } });
  const nameCalls = [];
  t.mock.module('../skills/dashboard/src/lib/naming-model.js', { namedExports: {
    createNamingModel: () => ({
      nameConversation: async (_runtime, messages) => { nameCalls.push(messages); return 'Fixture title'; },
      nameBatch: async () => '[]',
      validateTitle: () => null,
    }),
  } });
  const { createServer } = await import('../skills/dashboard/src/index.js');
  const watch = t.mock.method(ChatChangeObserver.prototype, 'subscribe', () => () => {});
  server = createServer();
  watch.mock.restore();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  seedStore = new Store(path.join(data, 'dashboard.db'));
  // Real server startup owns the sampler. Disable the built-in Fleet subscription
  // while creating the server and exercise C4 commits before any HTTP requests.
  await t.test('server names a first reply without chat subscriptions', async () => {
    const db = new Database(path.join(root, 'comm-bridge/c4.db'));
    const group = 'dashboard:naming-fixture';
    try {
      seedStore.db.prepare(`INSERT INTO chat_conversations(local_id,namespace,state,created_at,updated_at)
        VALUES ('naming-fixture','dashboard','active',0,0)`).run();
      const add = db.prepare(`INSERT INTO conversations(timestamp,direction,channel,endpoint_id,content,session_group,status)
        VALUES (?,?,'dashboard','naming-fixture',?,?,'delivered')`);
      add.run(new Date().toISOString(), 'in', 'Fixture question', group);
      add.run(new Date().toISOString(), 'out', 'Fixture answer', group);
      const deadline = Date.now() + 3000;
      while (!seedStore.getGroupDisplayName(group) && Date.now() < deadline) await delay(25);
      assert.equal(seedStore.getGroupDisplayName(group)?.display_name, 'Fixture title');
      assert.deepEqual(nameCalls, [['Fixture question', 'Fixture answer']]);
    } finally {
      db.prepare('DELETE FROM conversations WHERE session_group=?').run(group);
      seedStore.db.prepare('DELETE FROM chat_conversations WHERE local_id=?').run('naming-fixture');
      seedStore.writeGroupDisplayName(group, null, 'human', { clear: true });
      db.close();
    }
  });
  seedStore.insertEvent({ id: 'fixture-main-prompt', ingest_id: 'fixture-main-prompt', timestamp: new Date(clock - 1000).toISOString(),
    session_group: 'telegram:working', run_id: 'fixture-run', event_type: 'user_prompt_submit', category: 'agent' });
  seedStore.insertEvent({ id: 'fixture-child', ingest_id: 'fixture-child', timestamp: new Date(clock - 1000).toISOString(), session_group: 'telegram:child', run_id: 'fixture-run',
    event_type: 'subagent_start', category: 'agent', metadata: { agent_id: 'fixture-child' } });
  for (const [group, child] of [['origin', 'hook-child'], [null, 'legacy-child']]) seedStore.insertEvent({
    id: 'fixture-origin-' + child, ingest_id: 'fixture-origin-' + child, timestamp: new Date(clock - 10000).toISOString(),
    session_group: group, run_id: 'fixture-run', event_type: 'subagent_start', category: 'agent', metadata: { agent_id: child } });
  seedStore.insertEvent({ id: 'fixture-failed-offline', ingest_id: 'fixture-failed-offline', timestamp: new Date(clock - 1000).toISOString(), session_group: 'telegram:offline-0',
    event_type: 'activate_failed', category: 'session', metadata: { reason: 'fixture launch failure' } });
  for (const [group, value] of [[null, 11], ['telegram:working', 17], ['telegram:child', 23]]) seedStore.insertMetric({ metric_name: 'usage_event', metric_value: value, timestamp: new Date().toISOString(), runtime: 'claude',
    session_group: group, source: 'fixture', dimensions: { total_input: value, output: 3, cache_read_input_tokens: 2, cost: value / 100, model: 'fixture-model' } });
  const tokens = {};
  for (const scope of ['read', 'admin']) {
    const key = generateApiKey(); seedStore.insertApiKey({ name: `fixture-${scope}`, keyHash: hashApiKey(key), scope });
    const response = await fetch(`${origin}/api/auth/token`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } });
    assert.equal(response.status, 200); tokens[scope] = (await response.json()).token;
  }
  const login = await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'fixture-password' }), redirect: 'manual' });
  assert.equal(login.status, 302);
  const cookie = login.headers.getSetCookie().find(value => value.startsWith('__Secure-zylos_dashboard_session=')).split(';')[0];
  // Independent of the declared field catalogue: catch missed nested ISO clocks
  // and unit errors in every actual HTTP/SSE response in both session modes.
  const isoCounts = { single: 0, multi: 0 };
  const assertIsoYears = (value, location) => {
    if (typeof value === 'string' && /^(?:[+-]\d{6}|\d{4})-\d{2}-\d{2}T/.test(value)) {
      const year = new Date(value).getUTCFullYear();
      assert.ok(year >= 2000 && year <= 2100, `${location}: ISO year outside 2000–2100: ${value}`);
      isoCounts[mode]++;
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) assertIsoYears(child, `${location}.${key}`);
    }
  };
  const request = async (route, { method = 'GET', body, identity = 'read', expected = 200, originHeader = true } = {}) => {
    const headers = identity === 'cookie' ? { Cookie: cookie, ...(originHeader ? { Origin: origin } : {}) }
      : identity === 'none' ? {} : { Authorization: `Bearer ${tokens[identity]}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${origin}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) });
    const text = await response.text(); let value;
    try { value = JSON.parse(text); } catch { value = text; }
    assertIsoYears(value, `${mode} ${method} ${route}`);
    records.push({ mode, method, route, identity, status: response.status, body: value });
    if (response.status >= 400) { assert.equal(value.ok, false); assert.equal(typeof value.error?.code, 'string'); assert.equal(typeof value.error?.message, 'string'); }
    assert.equal(response.status, expected, `${method} ${route}: ${text.slice(0, 300)}`);
    return value;
  };

  await t.test('read authentication and runtime options retain read-key access', async () => {
    await request('/api/instance', { identity: 'none', expected: 401 });
    await request('/api/instance/runtime-options?runtime=claude');
  });
  // Same isolated HTTP fixture, exercising the production poll and CLI action
  // with fixture tag and executable responses. Run when instance upgrade routes
  // or version selection change. Rendering-only changes can skip this boundary.
  await t.test('instance upgrade routes expose cached Core tags and require an explicit CLI runtime', async () => {
    const coreUpdate = '/api/instance/core-update';
    const upgrade = '/api/instance/actions/upgrade-runtime';
    await request(coreUpdate, { identity: 'none', expected: 401 });
    const before = cliCalls.length;
    assert.deepEqual(await request(coreUpdate), { current: '1.4.0', latest: null, hasUpdate: false, checkedAt: null });
    assert.equal(cliCalls.length, before);
    await request('/api/instance/actions/upgrade', { method: 'POST', identity: 'cookie', expected: 404 });
    for (const body of [undefined, { runtime: 'foo' }, undefined]) {
      const invalid = await request(upgrade, { method: 'POST', identity: 'admin', body, expected: 400 });
      assert.equal(invalid.error.code, 'RUNTIME_UNSUPPORTED');
    }
    assert.equal(upgradeCalls(before).length, 0);

    const checkStarted = Date.now();
    await checker.check();
    const updated = await request(coreUpdate);
    assert.deepEqual(updated, { current: '1.4.0', latest: '1.5.2', hasUpdate: true, checkedAt: updated.checkedAt });
    assert.ok(Date.parse(updated.checkedAt) >= checkStarted && Date.parse(updated.checkedAt) <= Date.now());
    tags = null;
    await checker.check();
    const callsAfterCheck = cliCalls.length;
    assert.deepEqual(await request(coreUpdate), updated);
    assert.equal(cliCalls.length, callsAfterCheck, 'reads do not query GitHub');

    const requestUpgrade = (body, expected) => request(upgrade, { method: 'POST', identity: 'admin', body, expected });
    for (const confirmation of [{}, { confirmed: 'true' }]) {
      const rejected = await requestUpgrade({ runtime: 'codex', ...confirmation }, 409);
      assert.deepEqual(rejected.error, { code: 'CONFIRMATION_REQUIRED', message: 'Fixture upgrade response', groups: ['telegram:working'] });
    }

    installedCore = '1.5.2';
    const result = await requestUpgrade({ runtime: 'codex', confirmed: true }, 200);
    assert.equal(result.messageKey, 'result.runtime_updated');
    assert.deepEqual(result.messageParams, { runtime: 'Codex' });
    assert.deepEqual(result.data, { result: 'updated', groups: [{ sessionGroup: 'telegram:working', runId: 'working-run',
      restart: { status: 'not_restarted', reason: 'stale_target' } }], groupsComplete: false,
      observationErrors: [{ source: 'session', sessionGroup: 'origin', code: 'READ_FAILED', message: 'Fixture read failed' }] });
    for (const [runtime, status, code] of [['claude', 502, 'RUNTIME_UPGRADE_FAILED'], ['agy', 504, 'RUNTIME_UPGRADE_TIMEOUT']]) {
      const rejected = await requestUpgrade({ runtime, confirmed: true }, status);
      assert.deepEqual(rejected.error, { code, message: 'Fixture upgrade response' });
    }
    assert.deepEqual(upgradeCalls(before), [
      [...upgradeInvoker, 'runtime', 'upgrade', 'codex', '--json'],
      [...upgradeInvoker, 'runtime', 'upgrade', 'codex', '--json'],
      [...upgradeInvoker, 'runtime', 'upgrade', 'codex', '--json', '--yes'],
      [...upgradeInvoker, 'runtime', 'upgrade', 'claude', '--json', '--yes'],
      [...upgradeInvoker, 'runtime', 'upgrade', 'agy', '--json', '--yes'],
    ]);
    tags = ['v2.0.0', 'v1.5.2'];
    await checker.check();
    const equal = await request(coreUpdate);
    assert.deepEqual(equal, { current: '1.5.2', latest: '1.5.2', hasUpdate: false, checkedAt: equal.checkedAt });
  });
  // Real createServer composition, group catalog, history parser and HTTP auth.
  // Run when history group admission or server wiring changes; unrelated UI may
  // skip. Mode and installation observations are supplied by this fixture;
  // HistoryService, group admission and the index.js callback remain real.
  // Transcript and event DB stay under the outer runner's private paths; the
  // enclosing fixture owns server/DB teardown and this case removes its file.
  await t.test('assembled history routes reject unknown groups and retain offline history', async t => {
    const { ObserverCoordinator } = await import('../skills/dashboard/src/lib/observer-coordinator.js');
    t.mock.method(ObserverCoordinator.prototype, 'historyStatus', async () => ({ state: 'installed', desired: { enabled: true } }));
    writeMode('multi');
    const sessionId = 'offline-history-session';
    const project = claudeTranscript.projectDir({ home: os.homedir(), zylosDir: root });
    const transcript = path.join(project, `${sessionId}.jsonl`);
    assert.ok(project.startsWith(process.env.HOME + path.sep));
    console.log('History composition fixture:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: root,
      transcript, database: path.join(data, 'dashboard.db'), tmux: 'unused; offline files only' }));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date(clock).toISOString(),
      message: { content: [{ type: 'text', text: 'Offline history remains readable' }] } }) + '\n');
    t.after(() => { fs.rmSync(project, { recursive: true, force: true }); writeMode('single'); });
    seedStore.insertEvent({ id: 'fixture-offline-history', ingest_id: 'fixture-offline-history',
      timestamp: new Date(clock).toISOString(), session_id: sessionId, session_group: 'telegram:offline-0',
      runtime: 'claude', event_type: 'session_start', category: 'lifecycle' });
    const rejected = await request('/api/observer/history/sessions?session_group=nosuch%3Agroup',
      { identity: 'cookie', expected: 400 });
    assert.equal(rejected.error.code, 'invalid_parameter');
    assert.equal(rejected.error.param, 'session_group');
    const offline = await request('/api/groups/telegram%3Aoffline-0', { identity: 'cookie' });
    assert.equal(offline.state.kind, 'offline');
    const history = await request('/api/observer/history/sessions?session_group=telegram%3Aoffline-0', { identity: 'cookie' });
    assert.equal(history.current, null);
    assert.ok(history.items.some(session => session.id === sessionId), 'Catalogued offline history stays visible');
    writeMode('single');
    const single = await request('/api/observer/history/sessions?session_group=telegram%3Aoffline-0',
      { identity: 'cookie', expected: 400 });
    assert.equal(single.error.code, 'invalid_parameter');
    assert.equal(single.error.param, 'session_group');
  });
  const retired = ['/api/health?probe=ready', '/api/state', '/api/restart-status', '/api/session-mode', '/api/instance-status', '/api/timeline', '/api/system', '/api/summary', '/api/communication',
    '/api/metrics/history/cpu_pct', '/api/metrics/aggregate', '/api/metrics/cpu_pct', '/api/metrics/series', '/api/actions/meta', '/api/actions/interrupt', '/api/actions/chop-chop',
    '/api/workbench/groups', '/api/workbench/groups/search', '/api/workbench/activity', '/api/workbench/groups/telegram%3Aworking/raw', '/api/workbench/groups/telegram%3Aworking/config',
    '/api/workbench/usage', '/api/workbench/host', '/api/workbench/pricing', '/api/workbench/name-prompt', '/api/workbench/runtime-overrides', '/api/agent/name', '/api/settings', '/api/settings?all=1', '/api/workbench/schedule', '/api/workbench/schedule/preview', '/api/workbench/schedule/once', '/api/workbench/schedule/once/history', '/api/workbench/memory/backlog', '/api/chat/settings', '/api/chat/conversations'];
  await t.test('retired reads and actions return 404', async () => {
    for (const route of retired) await request(route, { identity: 'cookie', expected: 404 });
    for (const path of ['running', 'offline', 'search', 'runtime-overrides']) {
      const retiredList = await request('/api/groups/' + path, { identity: 'cookie', expected: 404 });
      assert.equal(retiredList.error.code, 'not_found');
    }
    for (const route of ['/api/actions/interrupt', '/api/actions/chop-chop', '/api/workbench/schedule', '/api/workbench/schedule/once/pause', '/api/workbench/schedule/once/resume', '/api/chat/settings', '/api/chat/drafts', '/api/settings']) for (const identity of ['cookie', 'read']) await request(route, { method: 'POST', body: {}, identity, expected: 404 });
  });
  const writes = [
    ['/api/settings/pricing', 'PUT', { runtimes: { claude: { fastModeMultiplier: 2.5 } } }],
    ['/api/settings/chat', 'PUT', { chat_allow_remote: true }],
    ['/api/settings/timezone', 'PUT', { tz: 'Asia/Singapore' }],
    ['/api/settings/timezone/actions/restart-services', 'POST', {}],
    ['/api/schedules', 'POST', { prompt: 'Fixture', schedule: { kind: 'every', value: '1h' } }],
    ['/api/schedules/once', 'PUT', { name: 'Fixture' }],
    ['/api/schedules/once', 'DELETE'],
    ...['pause', 'resume'].map(action => [`/api/schedules/once/actions/${action}`, 'POST', {}]),
    ['/api/instance/defaults', 'PUT', { kind: 'model', model: 'fixture-model' }], ['/api/instance/name', 'PUT', { name: 'fixture-agent' }],
    ...['switch-mode', 'switch-runtime'].map(action => [`/api/instance/actions/${action}`, 'POST', {}]),
    ['/api/groups/telegram%3Aworking/config', 'PUT', { kind: 'runtime', value: 'claude' }],
    ['/api/groups/telegram%3Aworking/name', 'PUT', { name: 'Fixture group' }], ['/api/groups/telegram%3Aworking/name', 'DELETE'],
    ...['interrupt', 'chop-chop', 'restart'].map(action => [`/api/groups/telegram%3Aworking/actions/${action}`, 'POST', { runId: 'fixture-run' }]),
    ['/api/groups/telegram%3Aworking', 'DELETE', { confirmed: true, operationId: 'fixture-operation', cutoffId: 1 }],
    ['/api/groups/naming-prompt', 'POST'],
  ];
  await t.test('every object API write requires admin and every browser write requires same origin', async () => {
    const initial = actionCalls.length;
    const allWrites = [...writes,
      ['/api/instance/actions/upgrade-runtime', 'POST', { runtime: 'codex' }],
      ['/api/keys', 'POST', {}], ['/api/keys/reader/rotate', 'POST', {}], ['/api/keys/reader', 'DELETE'], ['/api/keys/purge-revoked', 'POST', {}],
      ['/api/fleet/agents', 'POST', {}], ['/api/fleet/agents/test', 'POST', {}], ['/api/fleet/agents/remote-fixture', 'DELETE'],
      ['/api/conversations/drafts', 'POST', {}], ['/api/conversations/origin', 'PATCH', {}], ['/api/conversations/origin/send', 'POST', {}],
      ['/api/conversations/origin/answers', 'POST', {}], ['/api/conversations/origin/uploads', 'POST', {}], ['/api/conversations/drafts/fixture', 'DELETE', {}],
      ...['install', 'enable', 'disable', 'agent-size', 'leases', 'leases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/renew', 'leases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/release']
        .map(action => [`/api/observer/${action}`, 'POST', {}]), ['/api/observer/install', 'DELETE'],
    ];
    for (const [route, method, body] of allWrites) {
      await Promise.all([
        request(route, { method, body, identity: 'none', expected: 401 }),
        request(route, { method, body, expected: 403 }),
        request(route, { method, body, identity: 'cookie', originHeader: false, expected: 403 }),
      ]);
    }
    assert.equal(actionCalls.length, initial, 'denied writes never reach action adapters');
  });
  // Same isolated HTTP fixture and its Dashboard config file. Run when the Fleet
  // list order, list paging or the registry reorder write changes; presentation
  // work on Fleet pages can skip it. Remote machines are unreachable loopback
  // registrations: only the registry and list order are read.
  const dashboardConfig = path.join(data, 'config.json');
  const registryNames = () => JSON.parse(fs.readFileSync(dashboardConfig, 'utf8')).fleet.agents.map(agent => agent.name);
  const fleetListNames = async () => {
    const wall = await request('/api/fleet');
    assert.equal(wall.items[0].self, true, 'this machine leads the Fleet wall');
    const settings = await request('/api/fleet/agents', { identity: 'admin' });
    return [wall.items.slice(1).map(agent => agent.name), settings.items.map(agent => agent.name)];
  };
  await t.test('both Fleet lists follow the registry order, across pages and after a reorder', async () => {
    assert.deepEqual(registryNames(), ['remote-fixture', 'remote-alpha', 'remote-beta']);
    assert.deepEqual(await fleetListNames(), [registryNames(), registryNames()]);
    const first = await request('/api/fleet/agents?limit=2', { identity: 'admin' });
    const second = await request(`/api/fleet/agents?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`, { identity: 'admin' });
    assert.deepEqual([...first.items, ...second.items].map(agent => agent.name), registryNames());
    const order = ['remote-beta', 'remote-fixture', 'remote-alpha'];
    assert.deepEqual(await request('/api/fleet/agents', { method: 'PUT', body: { order }, identity: 'admin' }), { ok: true, order });
    assert.deepEqual(registryNames(), order);
    assert.deepEqual(await fleetListNames(), [order, order]);
  });
  await t.test('a reorder that is not a permutation of the registry changes nothing', async () => {
    const saved = fs.readFileSync(dashboardConfig, 'utf8');
    const names = registryNames();
    for (const order of [names.slice(1), [...names, 'remote-unknown'], [names[0], ...names.slice(0, -1)], names.join(',')]) {
      const result = await request('/api/fleet/agents', { method: 'PUT', body: { order }, identity: 'admin', expected: 409 });
      assert.equal(result.error.code, 'order_mismatch');
      assert.equal(fs.readFileSync(dashboardConfig, 'utf8'), saved);
    }
  });
  for (const next of ['single', 'multi']) await t.test(`${next} mode calls each object endpoint over HTTP`, async () => {
    writeMode(next);
    for (const route of ['/api/memory/entries', '/api/memory/backlog', '/api/schedules/once/history', '/api/schedules/preview?kind=every&value=1h', '/api/settings/pricing', '/api/settings/timezone', '/api/settings/chat']) await request(route);
    const schedules = await request('/api/schedules');
    const script = schedules.items.find(task => task.id === 'minute');
    assert.equal(script.commandSummary, scriptSummary);
    assert.equal(script.commandTruncated, true);
    assert.equal(script.timeoutSeconds, 1800);
    assert.equal(Object.hasOwn(script, 'command'), false);
    const ordinary = schedules.items.find(task => task.id === 'once');
    assert.equal(ordinary.commandSummary, null);
    assert.equal(ordinary.commandTruncated, false);
    assert.equal(ordinary.timeoutSeconds, null);
    const scriptDetail = (await request('/api/schedules/minute')).task;
    assert.equal(scriptDetail.command, scriptCommand);
    assert.equal(scriptDetail.timeoutSeconds, 1800);
    const ordinaryDetail = (await request('/api/schedules/once')).task;
    assert.equal(ordinaryDetail.command, null);
    assert.equal(ordinaryDetail.timeoutSeconds, null);
    const file = await request('/api/memory/file?path=example.md', { identity: 'cookie' });
    assert.equal(file.text, '# Fixture memory\n');
    await request('/api/memory/git?path=example.md', { identity: 'cookie' });
    for (const identity of ['none', 'read']) await request('/api/memory/file?path=example.md', { method: 'PUT', body: { text: 'denied', sha256: file.sha256 }, identity, expected: identity === 'none' ? 401 : 403 });
    await request('/api/memory/file?path=example.md', { method: 'PUT', body: { text: file.text, sha256: file.sha256 }, identity: 'cookie', originHeader: false, expected: 403 });
    await request('/api/memory/file?path=example.md', { method: 'PUT', body: { text: file.text, sha256: file.sha256 }, identity: 'cookie' });
    const key = 'origin', encoded = encodeURIComponent(key);
    for (const route of ['/api/health', '/api/health/ready']) await request(route, { identity: 'none' });
    const instance = await request('/api/instance'); assert.equal(instance.session_mode.sessionMode, next); assert.equal(instance.resources.scope, 'container');
    assert.equal(Object.hasOwn(instance, 'system'), false); assert.equal(Object.hasOwn(instance, 'runtime_info'), false);
    assert.equal(Object.hasOwn(instance, 'poolCapacityRecord'), false);
    assert.equal(instance.resources.cpu_source, 'container'); assert.equal(instance.resources.mem_source, 'container');
    assert.equal(instance.versions.claude.installed, '1.0.0');
    assert.equal(instance.resources.sampledAt, new Date(clock).toISOString());
    assert.equal(instance.session_mode.transition.createdAt, new Date((Math.floor(clock / 1000) - 1) * 1000).toISOString());
    assert.equal(instance.session_mode.transition.updatedAt, new Date(Math.floor(clock / 1000) * 1000).toISOString());
    assert.equal(Object.hasOwn(instance, 'chat_allow_remote'), false);
    assert.equal(instance.session_mode.transition.phase, 'draining'); assert.equal(instance.session_mode.blocked.reason, 'fixture-block');
    assert.equal(instance.session_mode.blocked.since, new Date(clock - 1000).toISOString()); assert.equal(instance.session_mode.supervisor, 'unreachable');
    assert.equal(Object.hasOwn(instance, 'context_pct'), false); assert.equal(Object.hasOwn(instance, 'cost'), false);
    await request('/api/instance/resources?range=6h');
    const options = await request('/api/instance/runtime-options?runtime=claude');
    for (const field of ['running_model', 'running_effort']) assert.equal(Object.hasOwn(options, field), false);
    if (next === 'single') {
      // Runtime options and instance projection. Run for runtime-catalog or
      // instance payload changes; skip for unrelated UI-only changes.
      const saved = fs.readFileSync(configFile, 'utf8');
      fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(saved), agy_session_model: 'gemini-4-neon-high' }));
      try {
        const catalogCalls = () => cliCalls.filter(([file, ...args]) => file === agyBin && args.at(-1) === 'models').length;
        const before = catalogCalls();
        assert.equal((await request('/api/instance')).defaults.agy.model, 'gemini-4-neon');
        assert.equal(catalogCalls(), before);
        const sessionOptions = await request('/api/instance/runtime-options?runtime=agy&model=gemini-4-neon');
        const globalOptions = await request('/api/instance/runtime-options?runtime=agy');
        for (const options of [sessionOptions, globalOptions]) {
          assert.equal(options.catalog_error, null);
          assert.equal(options.combined_model_effort, true);
          assert.equal(options.current_model, 'gemini-4-neon');
          assert.equal(options.current_effort, 'high');
          assert.ok(options.efforts_by_model['gemini-4-neon'].includes('high'));
          assert.equal(options.models.find(model => model.id === 'gemini-helium')?.display_name, 'Gemini Helium');
          assert.deepEqual(options.efforts_by_model['gemini-helium'], ['low', 'medium', 'high', 'xhigh']);
          for (const id of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator']) {
            assert.ok(options.models.some(model => model.id === id));
            assert.deepEqual(options.efforts_by_model[id], []);
          }
        }
        const customModel = 'orchestrator-custom:gemini-4-carbon-medium:';
        fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(saved), agy_session_model: customModel }));
        const defaults = (await request('/api/instance')).defaults.agy;
        const options = await request('/api/instance/runtime-options?runtime=agy');
        assert.equal(defaults.model, customModel);
        assert.equal(options.current_model, customModel);
        assert.deepEqual(defaults.session_model.current.selections, ['gemini-4-carbon-medium', '']);
        assert.deepEqual(options.session_model, defaults.session_model);
        assert.equal(catalogCalls(), before);
      } finally {
        fs.writeFileSync(configFile, saved);
      }
    }
    const counts = await request('/api/groups/counts'), running = await request('/api/groups?side=running');
    assert.equal(running.items.some(row => row.state.kind === 'offline'), false);
    assert.equal(JSON.stringify(counts).includes('offline-'), false);
    assert.equal(Object.hasOwn(counts, 'mode'), false);
    const runningKeys = ['id', 'displayName', 'channel', 'runtime', 'model', 'state', 'duration', 'flags', 'health', 'mainAgent', 'contextPct', 'lastActivityAt', 'currentAction', 'runtimeOverridden', 'modelOverridden'].sort();
    for (const row of running.items) assert.deepEqual(Object.keys(row).sort(), runningKeys);
    if (next === 'single') {
      const originRow = running.items.find(row => row.id === 'origin');
      assert.equal(originRow.state.kind, 'working'); assert.equal(originRow.mainAgent, 'idle');
      assert.equal(originRow.flags.queued.count, 3, 'single Origin owns pending input from every channel');
      assert.equal(originRow.flags.queued.oldestAt, new Date(clock - 1000).toISOString());
      assert.equal(counts.running.flags.queued, 1, 'queued counts rows, not messages');
      assert.equal(originRow.currentAction.message, 'Latest channel message');
      assert.equal(originRow.currentAction.receivedAt, new Date(clock - 100).toISOString());
      const detail = await request('/api/groups/origin?include=');
      assert.deepEqual(detail.currentAction, originRow.currentAction, 'HTTP detail and list share compact action projection');
      assert.equal(detail.queue.pending.count, originRow.flags.queued.count);
      assert.equal(detail.preview.text, originRow.currentAction.message);
      const expanded = await request('/api/groups/origin?include=raw');
      assert.deepEqual(expanded.preview.source, { kind: 'channel' });
      assert.equal(expanded.raw, '[Telegram fixture] Latest channel message', 'raw follows the selected channel preview');
      assert.equal(Object.hasOwn(expanded, 'groupEvidence'), false, 'snapshot source mapping stays private');
      assert.ok(cliCalls.some(args => args[0] === 'groups' && args.includes('--raw') && args[2] === 'telegram:working'));
      assert.equal(detail.working.main, null, 'only child agents work while the main status remains idle');
      assert.equal(detail.working.subagents.count, 2, 'current hook origin and historical null records both contribute');
      assert.ok(detail.duration > 0);
      const timeline = await request('/api/groups/origin/events?runId=fixture-run');
      assert.equal(timeline.items.filter(event => event.event_type === 'subagent_start').length, 2);
      assert.ok(timeline.items.every(event => event.session_group === null || event.session_group === 'origin'));
      const first = await request('/api/groups/origin/events?runId=fixture-run&limit=1');
      const second = await request('/api/groups/origin/events?' + new URLSearchParams({ runId: 'fixture-run', limit: 1, cursor: first.nextCursor }));
      assert.equal(first.items.length, 1); assert.equal(second.items.length, 1); assert.notEqual(first.items[0].event_seq, second.items[0].event_seq);
      const incompatible = await request('/api/groups/origin/events?' + new URLSearchParams({ runId: 'fixture-run', filter: 'tools', cursor: first.nextCursor }), { expected: 400 });
      assert.equal(incompatible.error.code, 'invalid_cursor');
    }
    if (next === 'multi') {
      assert.equal(counts.offline.total, 57);
      const child = running.items.find(row => row.id === 'telegram:child'); assert.equal(child.state.kind, 'working'); assert.equal(child.mainAgent, 'idle');
      const work = running.items.find(row => row.id === 'telegram:working'); assert.equal(work.state.kind, 'working'); assert.equal(work.flags.queued.count, 3); assert.equal(work.flags.blocked.reason, 'rate_limited'); assert.equal(work.flags.blocked.recoveryAt, new Date(clock + 60000).toISOString());
      const offline = await request('/api/groups?side=offline&flag=startFailed&limit=1');
      assert.equal(offline.items.length, 1); assert.equal(offline.items[0].id, 'telegram:offline-0');
      assert.deepEqual(Object.keys(offline.items[0]).sort(), ['id', 'displayName', 'channel', 'lastActivityAt', 'flags', 'health', 'runtimeOverridden', 'modelOverridden'].sort());
      assert.equal(offline.items[0].flags.startFailed.count, 1);
      assert.equal((await request('/api/groups?side=offline&flag=startFailed&q=not-found')).items.length, 0);
      await request('/api/groups?side=offline&flag=invalid', { expected: 400 });
      const lean = await request('/api/groups/origin?include=');
      assert.equal(Object.hasOwn(lean, 'raw'), false); assert.equal(Object.hasOwn(lean, 'config'), false);
      assert.equal(lean.runtimeInfo.runningVersion, '1.0.0'); assert.equal(lean.runtimeInfo.model, 'fixture-model'); assert.equal(lean.runtimeInfo.effort, 'high');
      await request('/api/groups/origin?include=invalid', { expected: 400 });
    }
    for (const route of ['/api/groups?side=offline&limit=10', '/api/groups?q=telegram', '/api/groups/activity?range=60m&ids=origin', `/api/groups/${encoded}`, `/api/groups/${encoded}/usage`,
      `/api/groups/${encoded}/runs`, `/api/groups/${encoded}/messages`, `/api/groups/${encoded}/events`, `/api/groups/${encoded}/backlog`,
      '/api/groups?runtimeOverridden=true', '/api/usage/summary', '/api/usage/pricing']) await request(route);
    const restart = await request(`/api/groups/${encoded}/restarts/11111111-1111-4111-8111-111111111111`);
    assert.equal(restart.group.ready, true, 'a present ready replacement run is visible to restart callers');
    assert.equal(restart.completion, 'done');
    for (const range of ['24h', '7d', '30d']) await request(`/api/usage/series?range=${range}`);
    await request('/api/groups/telegram%3Aworking/deletion-preview', { identity: 'cookie' });
    const namingPath = '/api/groups/naming-prompt';
    const controlsBefore = () => cliCalls.filter(call => call[1]?.endsWith('/c4-control.js')).length;
    for (const [route, method, body] of writes) {
      if (route !== namingPath) await request(route, { method, body, identity: 'cookie' });
    }
    const controls = controlsBefore();
    const naming = await request(namingPath, { method: 'POST', identity: 'cookie', expected: 202 });
    assert.equal(naming.ok, true);
    const query = namingPath + '?' + new URLSearchParams({ batchId: naming.batchId });
    const batch = await request(query, { identity: 'cookie' });
    assert.equal(batch.batchId, naming.batchId);
    assert.ok(['running', 'completed', 'failed'].includes(batch.status));
    await request(query, { expected: 403 });
    assert.equal(controlsBefore(), controls, 'naming does not enqueue an Origin control');
    const summary = await request('/api/usage/summary');
    const groups = await Promise.all(['origin', 'telegram:working', 'telegram:child'].map(group => request(`/api/groups/${encodeURIComponent(group)}/usage`)));
    assert.equal(groups.reduce((sum, group) => sum + group.today.tokens, 0), summary.today.tokens);
    assert.ok(summary.today.tokens > 0);
  });
  // Pricing saves through the real handler and the Dashboard config file. Run when the pricing save,
  // the price-table merge in config.js or the built-in price tables change.
  await t.test('a pricing save stores only the rows that differ from the built-in prices', async () => {
    const stored = () => JSON.parse(fs.readFileSync(dashboardConfig, 'utf8'));
    const save = runtimes => request('/api/settings/pricing', { method: 'PUT', identity: 'admin', body: { runtimes } });
    const { claude, codex } = (await request('/api/settings/pricing')).runtimes;
    const [edited, untouched] = Object.keys(claude.defaultModelPrices);
    const editedPrice = { ...claude.defaultModelPrices[edited], input: 123 };
    const custom = { input: 1, output: 2, cacheRead: 0.1, cacheCreation: 1.5 };
    await save({ claude: { modelPrices: { ...claude.defaultModelPrices, [edited]: editedPrice, 'fixture-model': custom } } });
    assert.deepEqual(stored().runtimeModelPrices.claude, { [edited]: editedPrice, 'fixture-model': custom });
    assert.deepEqual(stored().modelPrices, { [edited]: editedPrice, 'fixture-model': custom }, 'the legacy key holds the same rows');
    let read = (await request('/api/settings/pricing')).runtimes.claude;
    assert.deepEqual(read.modelPrices[untouched], claude.defaultModelPrices[untouched]);
    assert.deepEqual(read.modelPrices[edited], editedPrice);
    assert.deepEqual(read.modelPrices['fixture-model'], custom);
    // After a save, rows the user did not change follow a catalog price update without a restart.
    const cacheFile = path.join(root, '.zylos', 'model-catalog-cache.json');
    const catalog = JSON.parse(fs.readFileSync(new URL('../cli/lib/model-catalog/models.json', import.meta.url), 'utf8'));
    catalog.revision++;
    catalog.runtimes.claude.pricing[untouched].input = 97;
    catalog.runtimes.claude.pricing[edited].input = 98;
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ schemaVersion: 1, catalog }));
    try {
      read = (await request('/api/settings/pricing')).runtimes.claude;
      assert.equal(read.defaultModelPrices[untouched].input, 97);
      assert.equal(read.modelPrices[untouched].input, 97);
      assert.deepEqual(read.modelPrices[edited], editedPrice);
    } finally {
      fs.rmSync(cacheFile, { force: true });
    }
    // Built-in rows left out of a save use the built-in price again.
    await save({ claude: { modelPrices: { 'fixture-model': custom } } });
    assert.deepEqual(stored().runtimeModelPrices.claude, { 'fixture-model': custom });
    read = (await request('/api/settings/pricing')).runtimes.claude;
    assert.deepEqual(read.modelPrices[edited], claude.defaultModelPrices[edited]);
    const tier = codex.fastMode.serviceTier, [priority] = Object.keys(codex.defaultPriorityModelPrices);
    const priorityPrice = { ...codex.defaultPriorityModelPrices[priority], output: 77 };
    await save({ codex: { priorityModelPrices: { ...codex.defaultPriorityModelPrices, [priority]: priorityPrice } } });
    assert.deepEqual(stored().runtimeServiceTierModelPrices.codex[tier], { [priority]: priorityPrice });
    read = (await request('/api/settings/pricing')).runtimes.codex;
    assert.deepEqual(read.priorityModelPrices, { ...codex.defaultPriorityModelPrices, [priority]: priorityPrice });
    await save({ claude: { modelPrices: {} }, codex: { priorityModelPrices: {} } });
  });
  // Real group routes, indexed C4 reads and HTTP error serialization in the isolated
  // parent fixture. Run for list filters, cursor, ordering or detail-query changes.
  await t.test('groups use signed keyset pages, strict parameters and received-message order', async () => {
    writeMode('multi');
    const db = new Database(path.join(root, 'comm-bridge/c4.db'));
    const text = n => new Date(clock - 2000 + n).toISOString();
    const receivedSecond = Math.floor((clock - 5000) / 1000) * 1000;
    const originAt = new Date(receivedSecond - 1000).toISOString();
    const workingAt = new Date(receivedSecond).toISOString();
    const childAt = new Date(receivedSecond + 1000).toISOString();
    const groups = '/api/groups';
    const list = filter => request(groups + '?' + filter);
    const seed = db.prepare("INSERT INTO conversations(timestamp,direction,channel,endpoint_id,content,session_group,status) VALUES(?,?,?,'fixture','fixture message',?,'delivered')");
    try {
      seed.run(originAt, 'in', 'telegram', 'origin');
      seed.run(workingAt.slice(0, 19).replace('T', ' '), 'in', 'telegram', 'telegram:working');
      seed.run(childAt, 'in', 'telegram', 'telegram:child');
      seed.run(text(3), 'out', 'telegram', 'telegram:working');
      seed.run(text(4), 'in', 'control', 'telegram:working');
      const before = await list('side=running&limit=3&include=total');
      assert.deepEqual(before.items.slice(0, 3).map(row => row.id), ['origin', 'telegram:child', 'telegram:working']);
      assert.equal(before.items[0].lastActivityAt, originAt);
      assert.equal(before.items[1].lastActivityAt, childAt);
      assert.equal(before.items[2].lastActivityAt, workingAt);
      const firstPage = await list('side=running&limit=2');
      const secondPage = await list('side=running&limit=2&cursor=' + encodeURIComponent(firstPage.nextCursor));
      assert.deepEqual(secondPage.items.map(row => row.id), ['telegram:working']);
      const scheduledAt = text(5);
      seed.run(scheduledAt, 'in', 'system', 'telegram:working'); clock += 3000;
      const after = await list('side=running&limit=3');
      assert.deepEqual(after.items.slice(0, 3).map(row => row.id), ['origin', 'telegram:working', 'telegram:child']);
      assert.equal(after.items[1].lastActivityAt, scheduledAt);
      assert.equal(after.items[1].currentAction.message, before.items[2].currentAction.message);

      overrideFixture = [...Array.from({ length: 24 }, (_, index) => ({ sessionGroup: 'telegram:offline-' + index, runtime: 'claude' })),
        { sessionGroup: 'telegram:zzz-override-only', runtime: 'codex' }];
      for (const [index, override] of overrideFixture.slice(0, -1).entries()) {
        seed.run(text(index), 'out', 'telegram', override.sessionGroup);
        seed.run(text(index + 100), 'out', 'telegram', override.sessionGroup);
      }
      const firstVisibleAt = text(23);
      clock += 3000;
      const filter = 'runtimeOverridden=true&limit=8&include=total';
      let continuation = '';
      const seen = new Set();
      for (const count of [8, 8, 8, 1]) {
        const page = await list(filter + continuation);
        assert.equal(page.total, 25);
        assert.equal(page.items.length, count);
        for (const item of page.items) {
          assert.equal(seen.has(item.id), false);
          seen.add(item.id);
        }
        continuation = page.nextCursor ? '&cursor=' + encodeURIComponent(page.nextCursor) : '';
        if (seen.size === 8) {
          assert.equal(page.items[0].id, 'telegram:offline-23');
          assert.equal(page.items[0].lastActivityAt, firstVisibleAt);
        }
        if (count === 1) {
          assert.equal(page.nextCursor, null);
          assert.equal(page.items[0].id, 'telegram:zzz-override-only');
          assert.equal(page.items[0].lastActivityAt, null);
        }
      }
      assert.equal((await list('runtimeOverridden=true&q=zzz-override-only&include=total')).total, 1);

      writeMode('single');
      assert.equal((await list('side=offline&include=total')).total, 0);
      assert.equal((await request('/api/groups/counts')).offline.total, 0);
      writeMode('multi');

      for (const [query, param] of [['offset=1', 'offset'], ['side=running&side=offline', 'side'],
        ['limit=101', 'limit'], ['flag=x', 'flag'], ['include=raw', 'include']]) {
        const bad = await request(groups + '?' + query, { expected: 400 });
        assert.equal(bad.error.code, 'invalid_parameter');
        assert.equal(bad.error.param, param);
      }
      const { nextCursor } = await list('side=offline&limit=1');
      const wrongFilter = await request(groups + '?side=running&cursor=' + encodeURIComponent(nextCursor), { expected: 400 });
      assert.equal(wrongFilter.error.code, 'invalid_cursor');
      const [body, signature] = nextCursor.split('.');
      const tampered = await request(groups + '?side=offline&cursor=' + body + 'x.' + signature, { expected: 400 });
      assert.equal(tampered.error.code, 'invalid_cursor');
      const invalidInclude = await request(groups + '/telegram%3Aworking?include=config,config', { expected: 400 });
      assert.equal(invalidInclude.error.code, 'invalid_parameter');
      assert.equal(invalidInclude.error.param, 'include');

      groupListReadable = false;
      clock += 3000;
      const query = 'runtimeOverridden=true&q=zzz-override-only';
      const unknown = await list('side=running&' + query);
      assert.equal(unknown.listKnown, false);
      assert.equal(unknown.items.length, 1);
      assert.equal(unknown.items[0].id, 'telegram:zzz-override-only');
      assert.equal(unknown.items[0].state.kind, 'unknown');
      assert.equal((await list('side=offline&' + query)).items.length, 0);
    } finally {
      db.close();
      overrideFixture = [];
      groupListReadable = true;
      writeMode('multi');
    }
  });
  await t.test('ordinary stream publishes instance and counts payloads matching GET in both modes', async () => {
    for (const next of ['single', 'multi']) {
    writeMode(next);
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 3000);
    const response = await fetch(`${origin}/api/stream`, { headers: { Authorization: `Bearer ${tokens.read}` }, signal: controller.signal });
    const reader = response.body.getReader(); let text = '';
    try {
      while (!text.includes('event: groups\n')) {
        const { value, done } = await reader.read(); if (done) break;
        text += new TextDecoder().decode(value); assert.ok(text.length < 65536);
      }
      const events = text.split('\n\n').filter(chunk => chunk.includes('event:')).map(chunk => {
        const type = chunk.match(/event: ([^\n]+)/)[1]; return { type, data: JSON.parse(chunk.match(/data: ([^\n]+)/)[1]) };
      });
      const instance = events.find(event => event.type === 'instance'), groups = events.find(event => event.type === 'groups');
      assert.ok(instance); assert.ok(groups);
      for (const event of events) assertIsoYears(event.data, `${mode} SSE ${event.type}`);
      const expectedInstance = await request('/api/instance'), expectedGroups = await request('/api/groups/counts');
      assert.equal(JSON.stringify(instance.data), JSON.stringify(expectedInstance)); assert.equal(JSON.stringify(groups.data), JSON.stringify(expectedGroups));
      assert.equal(events.some(event => ['state_change', 'fleet_state', 'system_update', 'health_update'].includes(event.type)), false);
      records.push({ mode, method: 'GET', route: '/api/stream', status: response.status, events });
    } finally { clearTimeout(timeout); await reader.cancel(); controller.abort(); }
    }
  });
  // Covers the instance write and default readers on the actual Dashboard HTTP
  // server. Run for switch-runtime or default publication changes; skip visual-only edits.
  // Core CLI responses and configuration are owned by the isolated fixture above.
  await t.test('a default runtime save updates existing instance streams and leaves the live run attributed', async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    const response = await fetch(`${origin}/api/stream`, { headers: { Authorization: `Bearer ${tokens.read}` }, signal: controller.signal });
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    const nextDefault = async expected => {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'the existing instance stream stays open');
        buffer += decoder.decode(value, { stream: true });
        assert.ok(buffer.length < 65536);
        for (let split; (split = buffer.indexOf('\n\n')) >= 0;) {
          const packet = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const lines = packet.split('\n');
          if (lines.includes('event: instance') && JSON.parse(lines.find(line => line.startsWith('data: ')).slice(6)).default_runtime === expected) return;
        }
      }
      assert.fail(`Missing instance update for ${expected}`);
    };
    const action = '/api/instance/actions/switch-runtime';
    const save = (runtime, expected = 200) => request(action, { method: 'POST',
      body: { runtime, confirmed: true }, identity: 'admin', expected });
    const detail = key => request('/api/groups/' + encodeURIComponent(key) + (key === 'origin' ? '?include=' : ''));
    const observer = () => request('/api/observer/status?session_group=origin', { identity: 'cookie' });
    try {
      await nextDefault('claude');
      pinWorking = true;
      clock += 3000;
      assert.equal((await detail('telegram:working')).runtimeOverridden, true, 'a pin equal to the default is still an override');
      const before = await request('/api/health');
      assert.equal((await save('codex')).data.result, 'saved');
      assert.deepEqual(runtimeCalls.at(-1), ['runtime', 'codex', '--json', '--no-wait', '--yes']);
      await nextDefault('codex');
      assert.equal((await request('/api/health')).bootId, before.bootId);
      assert.equal((await request('/api/instance')).default_runtime, 'codex');
      assert.equal((await request('/api/instance/runtime-options')).runtime_cli, 'codex');
      assert.equal((await request('/api/settings/pricing')).active, 'codex');
      assert.equal((await detail('origin')).effective.runtime, 'claude');
      assert.equal((await detail('origin')).runtimeOverridden, false, 'the old runtime does not turn an inheriting run into an override');
      assert.equal((await observer()).target.runtime, 'claude');
      originRuntime = 'codex';
      originRun = 'replacement-run';
      originReady = false;
      clock += 3000;
      assert.equal((await detail('origin')).effective.runtime, null);
      assert.equal((await observer()).target, null);
      originReady = true;
      clock += 3000;
      assert.equal((await detail('origin')).effective.runtime, 'codex');
      assert.equal((await observer()).target.runtime, 'codex');
      const rejected = await save('agy', 403);
      assert.equal(rejected.error.message, 'Fixture login was rejected');
      assert.equal((await request('/api/instance')).default_runtime, 'codex');
    } finally {
      clearTimeout(timeout);
      await reader.cancel().catch(() => {});
      controller.abort();
      writeMode(mode);
      originRuntime = 'claude';
      originRun = 'fixture-run';
      originReady = true;
      pinWorking = false;
    }
  });
  // One Dashboard slot holds a default runtime switch or a CLI upgrade on the real server. Run when either
  // route or the instance payload changes. The held `zylos runtime` answer is released by the test.
  await t.test('a running runtime switch refuses another switch or upgrade and is reported until it ends', async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    const response = await fetch(`${origin}/api/stream`, { headers: { Authorization: `Bearer ${tokens.read}` }, signal: controller.signal });
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    const nextOperation = async matches => {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'the instance stream stays open');
        buffer += decoder.decode(value, { stream: true });
        for (let split; (split = buffer.indexOf('\n\n')) >= 0;) {
          const lines = buffer.slice(0, split).split('\n');
          buffer = buffer.slice(split + 2);
          if (!lines.includes('event: instance')) continue;
          const operation = JSON.parse(lines.find(line => line.startsWith('data: ')).slice(6)).operation_in_progress;
          if (matches(operation)) return operation;
        }
      }
      assert.fail('Missing instance update');
    };
    const switchRoute = '/api/instance/actions/switch-runtime';
    let release;
    runtimeHold = new Promise(resolve => { release = resolve; });
    try {
      assert.equal((await request('/api/instance')).operation_in_progress, null);
      const calls = runtimeCalls.length, updates = upgradeCalls().length;
      const first = request(switchRoute, { method: 'POST', body: { runtime: 'codex' }, identity: 'admin' });
      const pushed = await nextOperation(operation => operation !== null);
      const running = (await request('/api/instance')).operation_in_progress;
      assert.deepEqual(running, pushed);
      assert.deepEqual(Object.keys(running), ['action', 'runtime', 'started_at']);
      assert.equal(running.action, 'switch-runtime');
      assert.equal(running.runtime, 'codex');
      assert.equal(new Date(running.started_at).toISOString(), running.started_at);
      for (const [route, body] of [[switchRoute, { runtime: 'claude', confirmed: true }], ['/api/instance/actions/upgrade-runtime', { runtime: 'codex' }]]) {
        const refused = await request(route, { method: 'POST', body, identity: 'admin', expected: 409 });
        assert.equal(refused.error.code, 'operation_in_progress');
        assert.equal(refused.messageKey, 'result.operation_in_progress');
        assert.deepEqual(refused.operation, running);
      }
      let finishCheck, startedCheck;
      const started = new Promise(resolve => { startedCheck = resolve; });
      const pending = new Promise(resolve => { finishCheck = resolve; });
      let checkFinished = false;
      backgroundCheck = async (group, sessionMode) => {
        startedCheck([group, sessionMode]);
        await pending;
        checkFinished = true;
        return { status: 'effective' };
      };
      t.after(finishCheck);
      release();
      const firstResult = await first;
      assert.equal(firstResult.data.result, 'saved');
      assert.equal(firstResult.data.waiting, 1);
      const [group, observedMode] = await Promise.race([started, new Promise((_, reject) => {
        controller.signal.throwIfAborted();
        controller.signal.addEventListener('abort', () => reject(new Error('Background check did not start')), { once: true });
      })]);
      assert.equal(group.restart.status, 'waiting');
      assert.equal(observedMode, mode);
      assert.equal(checkFinished, false);
      assert.equal(await nextOperation(operation => operation === null), null);
      assert.equal((await request('/api/instance')).operation_in_progress, null);
      assert.equal(runtimeCalls.length, calls + 1, 'refused requests run no command');
      assert.equal(upgradeCalls().length, updates);
      assert.equal(checkFinished, false, 'slot is free while the background check remains pending');
      finishCheck();
      backgroundCheck = undefined;
      assert.equal((await request(switchRoute, { method: 'POST', body: { runtime: 'claude', confirmed: true }, identity: 'admin' })).data.result, 'saved');
    } finally {
      release();
      runtimeHold = null;
      clearTimeout(timeout);
      await reader.cancel().catch(() => {});
      controller.abort();
      writeMode(mode);
    }
  });
  await t.test('real HTTP and SSE clocks have plausible years in both session modes', () => {
    for (const mode of ['single', 'multi']) assert.ok(isoCounts[mode] > 0, `${mode} must expose ISO fields`);
  });
  await t.test('a catalog failure leaves Fleet and the ordinary stream available but keeps list reads explicit', async () => {
    catalogReadable = false; clock += 3000;
    try {
      await request('/api/groups/counts', { expected: 502 });
      await request('/api/groups?side=offline', { expected: 503 });
      await request('/api/groups?q=fixture', { expected: 503 });
      const fleet = await request('/api/fleet');
      assert.ok(fleet.items.some(agent => agent.name === 'remote-fixture'), 'other Fleet records survive local catalog failure');
      assert.equal(fleet.items.find(agent => agent.self).group_summary.listKnown, false);
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(`${origin}/api/stream`, { headers: { Cookie: cookie }, signal: controller.signal });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      try {
        let data = '';
        while (!data.includes('event: groups')) { const item = await reader.read(); assert.equal(item.done, false); data += new TextDecoder().decode(item.value); }
        const block = data.split('event: groups\ndata: ')[1].split('\n\n')[0];
        assert.equal(JSON.parse(block).listKnown, false);
        assert.ok(data.includes('event: instance'));
      } finally { clearTimeout(timer); await reader.cancel(); controller.abort(); }
    } finally { catalogReadable = true; clock += 3000; }
  });
  await t.test('state-only details avoid configuration and original-message commands', async () => {
    const before = cliCalls.length;
    const value = await request('/api/groups/origin?include=');
    assert.equal(value.id, 'origin'); assert.equal(Object.hasOwn(value, 'raw'), false); assert.equal(Object.hasOwn(value, 'config'), false);
    assert.equal(cliCalls.slice(before).filter(args => args.includes('--raw') || args[0] === 'group').length, 0);
  });
  await t.test('chat connection overflow is an explicit HTTP error', async () => {
    const mock = t.mock.method(SseHub.prototype, 'canAddChatClient', () => false);
    try { const value = await request('/api/stream?chat=1', { identity: 'cookie', expected: 429 }); assert.equal(value.error.code, 'chat_connection_limit'); }
    finally { mock.mock.restore(); }
  });
  await t.test('detail restart hints use observed CLI and current configuration without leaking into instance', async () => {
    writeMode('multi');
    const settingsDir = path.join(root, '.claude'); fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, 'settings.json'), JSON.stringify({ model: 'fixture-model', effortLevel: 'high' }));
    let value = await request('/api/groups/origin?include=');
    assert.equal(value.runtimeInfo.pendingRestart, false);
    usageVersion = '0.9.0'; clock += 3000;
    value = await request('/api/groups/origin?include='); assert.equal(value.runtimeInfo.pendingRestart, true);
    usageVersion = '1.0.0'; usageModel = 'old-model'; clock += 3000;
    value = await request('/api/groups/origin?include='); assert.equal(value.runtimeInfo.pendingRestart, true);
    usageModel = 'fixture-model'; usageEffort = 'low'; clock += 3000;
    value = await request('/api/groups/origin?include='); assert.equal(value.runtimeInfo.pendingRestart, true);
    value = await request('/api/groups/telegram%3Aoffline-0'); assert.equal(value.runtimeInfo.pendingRestart, false);
    usageVersion = null; usageModel = null; usageEffort = null; clock += 3000;
    value = await request('/api/groups/origin?include='); assert.equal(value.runtimeInfo.runningVersion, null); assert.equal(value.runtimeInfo.pendingRestart, false);
    const codexDir = path.join(root, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-6.2-sol"\n');
    pinWorking = true;
    workingRuntime = 'codex';
    usageModel = 'gpt-6.2-sol';
    clock += 3000;
    try {
      const group = await request('/api/groups/telegram%3Aworking');
      assert.equal(group.runtimeInfo.runtime, 'codex');
      assert.equal(group.runtimeInfo.model, 'gpt-6.2-sol');
      assert.equal(group.runtimeInfo.pendingRestart, false, 'the Codex group matches its own default on a Claude instance');
    } finally {
      pinWorking = false;
      workingRuntime = 'claude';
      usageModel = null;
      clock += 3000;
    }
    const instance = await request('/api/instance'); assert.equal(Object.hasOwn(instance, 'runtime_info'), false);
  });
  await t.test('no-response uses the existing reminder and main-response history and ends with the run', async () => {
    writeMode('multi');
    let seq = 0;
    const insert = (event_type, metadata = {}) => seedStore.insertEvent({ id: 'response-proof-' + (++seq), ingest_id: 'response-proof-' + seq,
      timestamp: new Date(clock - 500).toISOString(), session_group: 'origin', run_id: originRun, event_type, category: 'agent', metadata });
    insert('no_response_nudge'); clock += 3000;
    let running = await request('/api/groups?side=running'), counts = await request('/api/groups/counts');
    let row = running.items.find(row => row.id === 'origin');
    assert.ok(row.flags.noResponse.since); assert.equal(counts.running.flags.noResponse, 1);
    const fleet = await request('/api/fleet');
    const summary = fleet.items.find(agent => agent.self).group_summary;
    assert.equal(summary.noResponse.count, counts.running.flags.noResponse);
    assert.ok(summary.problems.find(row => row.reason === 'no_response').durationSeconds >= 3);
    insert('assistant_message', { agent_id: 'child' }); clock += 3000;
    counts = await request('/api/groups/counts'); assert.equal(counts.running.flags.noResponse, 1, 'a child response is not the main agent responding');
    insert('assistant_message'); clock += 3000;
    counts = await request('/api/groups/counts'); assert.equal(counts.running.flags.noResponse, 0, 'main response clears the reminder');
    insert('no_response_nudge'); clock += 3000;
    assert.equal((await request('/api/groups/counts')).running.flags.noResponse, 1);
    originRun = 'replacement-run'; clock += 3000;
    running = await request('/api/groups?side=running'); row = running.items.find(row => row.id === 'origin');
    assert.equal(Object.hasOwn(row.flags, 'noResponse'), false, 'a prior run reminder cannot enter its replacement');
    assert.equal((await request('/api/groups/counts')).running.flags.noResponse, 0);
  });
  // Unreadable mode through the shared snapshot and real Core mode status to
  // /api/instance reports 'unreadable', never null. Run for instance mode-reporting
  // changes; UI-only changes may skip. Same isolated fixture as this file.
  await t.test('unreadable mode configuration reports unreadable on the instance', async () => {
    mode = 'unreadable'; clock += 3000;
    try {
      const value = (await request('/api/instance')).session_mode;
      assert.equal(value.sessionMode, 'unreadable');
    } finally { writeMode('multi'); }
  });
  await t.test('mode status read failure retains mode but reports transition uncertainty', async () => {
    modeStatusReadable = false;
    clock += 5001; // Expire the instance observation before checking transition evidence.
    const value = (await request('/api/instance')).session_mode;
    assert.equal(value.sessionMode, 'multi'); assert.equal(value.supervisor, 'unknown'); assert.equal(value.globalGate, null);
    assert.equal(value.error.code, 'FIXTURE_UNREADABLE');
  });
  const evidence = process.env.ZYLOS_API_EVIDENCE;
  if (evidence) {
    const destination = path.resolve(evidence);
    if (destination === root || destination.startsWith(root + path.sep)) throw new Error('Evidence must survive fixture cleanup');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, JSON.stringify({ isolation: { runtime: 'not started', tmux: 'not started', adapters: ['Core observations', 'CLI', 'IPC', 'upgrade/restart actions', 'deletion'],
      reads: 'real product HTTP/auth/group projection/usage SQLite', limitations: 'Deterministic adapters prove routing and authorization; no real runtime, upgrade, restart or deletion is performed.' }, records }, null, 2));
    console.log(`HTTP evidence written: ${destination}; ${records.length} requests/streams`);
  }
});
