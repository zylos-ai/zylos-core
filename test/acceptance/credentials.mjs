// Runner entry point: node test/acceptance/credentials.mjs
// Run under the dedicated integration-test user with local-only network access.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scenarios = ['A1', 'A2', 'A3', 'A4', 'A5'];
const key1 = 'fixture-only-anthropic-1111';
const key2 = 'fixture-only-anthropic-2222';
const codexKey = 'sk-fixture-only-openai-5555';
const script = fileURLToPath(import.meta.url);

function result(status, scenario, evidence) {
  console.log(status, scenario, JSON.stringify(evidence));
}

function killGroup(pid) {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function runScenario(scenario) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'za-')));
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'h'),
    ZYLOS_DIR: path.join(base, 'z'), TMPDIR: path.join(base, 't'),
    PM2_HOME: path.join(base, 'p'), TZ: 'Asia/Singapore' };
  const socketPath = path.join(env.TMPDIR, 'tmux-' + process.getuid(), 'default');
  let child;
  let output = '';
  let deadline;
  let interrupted = false;
  let line;
  let failure;
  const interrupt = () => { interrupted = true; killGroup(child?.pid); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    for (const directory of ['HOME', 'ZYLOS_DIR', 'TMPDIR', 'PM2_HOME']) fs.mkdirSync(env[directory], { mode: 0o700 });
    child = spawn(process.execPath, [script, '--scenario', scenario], {
      env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-32768); });
    child.stderr.resume();
    deadline = setTimeout(() => killGroup(child.pid), 90000);
    const [code, signal] = await once(child, 'close');
    line = output.split('\n').find(value => new RegExp('^(PASS|FAIL|SKIP) ' + scenario + ' ').test(value));
    if (!line) failure = { reason: 'worker exited before reporting', code, signal };
    if (code !== 0) process.exitCode = 1;
  } catch (error) {
    failure = { reason: error.message };
  } finally {
    clearTimeout(deadline);
    killGroup(child?.pid);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    try {
      if (fs.existsSync(socketPath)) {
        const stop = spawnSync('tmux', ['-S', socketPath, 'kill-server'], { env: { PATH: env.PATH }, timeout: 3000 });
        if (stop.error) throw stop.error;
        const { waitForServerExit } = await import('../helpers/isolated-tmux.js');
        await waitForServerExit({ binary: 'tmux', socketPath });
      }
      fs.rmSync(base, { recursive: true, force: true });
    } catch (error) {
      failure = { ...failure, cleanup: error.message };
    }
  }
  if (failure) {
    const evidence = line ? JSON.parse(line.slice(line.indexOf('{'))) : { servers: null };
    result('FAIL', scenario, { ...evidence, ...failure });
    process.exitCode = 1;
  } else console.log(line);
  return interrupted;
}

async function listen(cleanup) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const suffix = (request.headers.authorization ?? request.headers['x-api-key'] ?? '').slice(-4) || null;
    requests.push({ method: request.method, path: request.url, suffix });
    request.resume();
    request.on('end', () => {
      if (request.method === 'POST' && request.url === '/v1/responses') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const state = { id: 'resp_fixture', object: 'response', model: 'gpt-5.4', created_at: 0, output: [], status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
        const item = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Fixture response.', annotations: [] }] };
        const events = [
          { type: 'response.created', response: { ...state, status: 'in_progress' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { ...state, output: [item] } },
        ];
        for (const event of events) {
          response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        }
        response.end();
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [] }));
      }
    });
  });
  server.on('connect', (request, socket) => {
    requests.push({ method: 'CONNECT', path: request.url, suffix: null });
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  cleanup.push(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { address: 'http://127.0.0.1:' + server.address().port, requests };
}

function assertTraffic(server, suffix, expected) {
  assert.equal(server.requests.length, expected);
  assert.ok(server.requests.every(request => request.suffix === suffix));
}

async function fixture(cleanup) {
  const root = process.env.ZYLOS_DIR;
  const home = process.env.HOME;
  const config = { runtime: 'claude', session_mode: 'multi' };
  fs.mkdirSync(path.join(root, '.zylos'));
  const configFile = path.join(root, '.zylos/config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  const { readCredentialMeta } = await import('../../cli/lib/credentials/store.js');
  const { fixture: storeFixture } = await import('../../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js');
  const dependencies = { readConfig: () => ({ state: 'ok', config: JSON.parse(fs.readFileSync(configFile, 'utf8')) }),
    readCredentialMeta: id => readCredentialMeta(root, id), checkCredentialOverride() {} };
  const t = { after: callback => cleanup.push(callback) };
  const save = async (server, secret) => {
    const { credentialDirectory, credentialStoreRoot, newCredentialId } = await import('../../cli/lib/credentials/store.js');
    const id = newCredentialId();
    fs.mkdirSync(credentialStoreRoot(root), { recursive: true, mode: 0o700 });
    const dir = credentialDirectory(root, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      v: 1, id, runtime: 'claude', kind: 'api-key', name: id, rev: '1111111111111111',
      baseUrl: server.address, last4: secret.slice(-4),
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'secret'), secret, { mode: 0o600 });
    return { id, dir };
  };
  return { root, home, configFile, t, dependencies, save, ...storeFixture(t, dependencies) };
}

function assertLoopback(url, servers) {
  assert.ok(servers.some(server => server.address === new URL(url).origin), 'request destination must be a fixture server');
}

async function runtimeLaunchOptions(f, servers) {
  const { execFileSync } = await import('node:child_process');
  process.env.TMUX_TMPDIR = process.env.TMPDIR;
  const socketDirectory = path.join(process.env.TMUX_TMPDIR, 'tmux-' + process.getuid());
  const socketPath = path.join(socketDirectory, 'default');
  fs.mkdirSync(socketDirectory, { mode: 0o700 });
  const tmux = { socketPath, configFile: '/dev/null' };
  const env = { PATH: process.env.PATH, HOME: f.home, TMPDIR: process.env.TMPDIR, TZ: process.env.TZ };
  const client = (...args) => execFileSync('tmux', ['-f', '/dev/null', '-S', socketPath, ...args],
    { env, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  client('new-session', '-d', '-s', 'fixture-anchor');
  assert.doesNotMatch(client('show-environment', '-g'), /^(?:-)?ZYLOS_/m);
  const executable = path.join(f.root, 'claude-fixture.mjs');
  fs.writeFileSync(executable, '#!' + process.execPath + '\n' + `
    if (process.argv.includes('--help') || process.argv.includes('--version')) process.exit(0);
    const url = new URL('/v1/messages', process.env.ANTHROPIC_BASE_URL);
    if (!${JSON.stringify(servers.map(server => server.address))}.includes(url.origin)) process.exit(3);
    const response = await fetch(url, {
      method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) process.exit(4);
    await response.text();
    setInterval(() => {}, 1000);
  `, { mode: 0o700 });
  return { root: f.root, env: { ...env, CLAUDE_BIN: executable }, tmux, runtimeExecutable: () => executable };
}

async function poll(check, tick = () => {}) {
  for (let n = 0; n < 200; n++) {
    await tick();
    if (check()) return;
    await delay(25);
  }
  assert.fail('condition did not converge');
}

async function a1(f, servers) {
  const { launchSession } = await import('../../cli/lib/runtime/launch-flow.js');
  const options = await runtimeLaunchOptions(f, servers);
  const selected = await Promise.all([f.save(servers[0], key1), f.save(servers[1], key2)]);
  const launches = selected.map(({ id }, index) => {
    const sessionGroup = 'chat:' + index;
    f.store.insertConversation('in', 'chat', 'endpoint', 'fixture', { groupName: String(index) });
    f.store.setSessionCredentialConfig({ sessionGroup, runtime: 'claude', credential: id });
    const sessionMode = 'multi';
    const { launchConfig } = f.store.readSessionLaunchConfig({ sessionGroup, sessionMode });
    assert.equal(launchConfig.credential, id);
    return launchSession({ runtime: 'claude', sessionGroup, runId: randomUUID(), launchConfig, sessionMode }, options);
  });
  const outcomes = await Promise.allSettled(launches);
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  await poll(() => servers.every(server => server.requests.length >= 1));
  assertTraffic(servers[0], '1111', 1);
  assertTraffic(servers[1], '2222', 1);
  return { runtime: 'Claude CLI stand-in consumes production launch environment' };
}

async function a2(f, servers) {
  const { setDefaultCredential } = await import('../../cli/lib/credentials/api.js');
  const { observeRuntimeGroups, requestConfigRestart } = await import('../../cli/lib/config-restart.js');
  const { id } = await f.save(servers[0], key1);
  const override = await f.save(servers[1], key2);
  for (const name of ['inherit', 'pinned']) f.store.insertConversation('in', 'chat', 'endpoint', name, { groupName: name });
  f.store.setSessionCredentialConfig({ sessionGroup: 'chat:pinned', runtime: 'claude', credential: override.id });
  const list = () => ['chat:inherit', 'chat:pinned'].map(sessionGroup => ({ sessionGroup }));
  const readIdentity = sessionGroup => sessionGroup === 'origin' ? { present: false } : {
    present: true, ready: true, runId: sessionGroup + '-run', runtime: 'claude',
    launchConfig: { runtime: 'claude', mode: 'default' },
  };
  const restarts = [];
  const deps = { root: f.root, database: () => f.db, readIdentity,
    observe: (baseline, mode, options) => observeRuntimeGroups(baseline, mode, { ...options, list }),
    restart: target => requestConfigRestart(target, async request => {
      restarts.push([request.sessionGroup, request.expectedRunId]);
      return { kind: 'accepted', reply: { result: 'accepted' } };
    }),
  };
  const input = { runtime: 'claude', id };
  const preview = await setDefaultCredential(input, deps);
  assert.equal(preview.error?.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(preview.error.affected, [{ sessionGroup: 'chat:inherit', runId: 'chat:inherit-run' }]);
  assert.equal(preview.error.groups.find(group => group.sessionGroup === 'chat:pinned').status, 'override_kept');
  assert.deepEqual(restarts, []);
  assert.equal((await setDefaultCredential({ ...input, confirmed: true }, deps)).ok, true);
  assert.deepEqual(restarts, [['chat:inherit', 'chat:inherit-run']]);
  for (const [sessionGroup, expected] of [['chat:inherit', id], ['chat:pinned', override.id]]) {
    assert.equal(f.store.readSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' }).launchConfig.credential, expected);
  }
  return { restarts, standIn: 'live identity and restart transport' };
}

async function a3(f, servers) {
  const { routerFixture } = await import('../../skills/comm-bridge/scripts/__tests__/helpers/router-fixture.js');
  const { launchSession } = await import('../../cli/lib/runtime/launch-flow.js');
  const r = routerFixture(f.t, { storeDependencies: f.dependencies });
  const row = r.add('chat', { groupName: 'missing' });
  const group = row.session_group;
  const { id, dir } = await f.save(servers[0], key1);
  r.store.setSessionCredentialConfig({ sessionGroup: group, runtime: 'claude', credential: id });
  fs.rmSync(dir, { recursive: true });
  r.db.setDrainFence('origin', { reason: 'upgrade', runId: 'fixture-fence' });
  const options = await runtimeLaunchOptions(f, servers);
  // Both builtin and a recovered credential would reach a recorded server.
  fs.writeFileSync(path.join(f.root, '.env'), 'ANTHROPIC_BASE_URL=' + servers[1].address + '\nANTHROPIC_API_KEY=' + key2 + '\n');
  const launches = [];
  r.deps.session.launch = async input => { launches.push(input); return launchSession(input, options); };
  r.create();
  await r.router.initialize();
  await poll(() => r.calls.some(([kind, event]) => kind === 'alert' && event === 'delivery_backoff'), async () => {
    r.advance(120000);
    await r.rounds();
  });
  assert.ok(r.events.some(event => event.event === 'activate_failed' && event.reason === 'CREDENTIAL_UNAVAILABLE'));
  const alert = r.calls.find(([kind, event]) => kind === 'alert' && event === 'delivery_backoff');
  assert.deepEqual(alert[2].reason, { kind: 'launch_error', code: 'CREDENTIAL_UNAVAILABLE' });
  assert.equal(alert[2].noticeCode, 'could_not_restart');
  assert.ok(launches.length >= 2 && launches.every(input => input.launchConfig.credential === id));
  assert.equal(r.row(row.id).status, 'pending');
  assert.equal(r.scene.has(group), false);
  servers.forEach(server => assertTraffic(server, null, 0));
  return { notice: alert[2].noticeCode, diagnostic: alert[2].reason.code, standIn: 'delivery notification sink' };
}

async function a4(f, servers) {
  fs.mkdirSync(path.join(f.root, '.claude/skills/dashboard'), { recursive: true });
  const { receive } = await import('../../skills/comm-bridge/scripts/c4-receive.js');
  const { submitGroupStart } = await import('../../cli/lib/group-start.js');
  const { SupervisorAdmission } = await import('../../skills/activity-monitor/scripts/supervisor-admission.js');
  const { SupervisorLifecycle } = await import('../../skills/activity-monitor/scripts/supervisor-lifecycle.js');
  const { id } = await f.save(servers[0], key1);
  const db = { ...f.store, loadModelValidation: async () => {} };
  const draft = await receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft',
    '--content', 'credential acceptance fixture'], {
    db, runtimeExecutable: () => process.execPath, queryRoute: async () => ({ runtime: 'claude', health: 'ok' }),
    readSessionMode: () => ({ mode: 'multi', keyPresent: true }), appendEntryEvent() {},
  }, { launchConfig: { runtime: 'claude', credential: id } });
  assert.equal(draft.action, 'queued');
  assert.equal(f.db.prepare('SELECT status FROM conversations WHERE id=?').get(draft.id).status, 'pending');
  const stopped = f.store.insertConversation('in', 'chat', 'endpoint', 'fixture', { groupName: 'manual' });
  const lifecycle = new SupervisorLifecycle({ db });
  const admission = new SupervisorAdmission({ db, startGroup: request => lifecycle.requestStart(request, {
    configuration: { mode: 'multi', capacity: 3 }, scenes: [],
  }) });
  admission.openEntry();
  const start = await submitGroupStart({ sessionGroup: stopped.session_group, credential: id }, {
    zylosDir: f.root, deadlineAt: Date.now() + 5000, submit: async request => ({ reply: await admission.handle(request) }),
  });
  assert.equal(start.reply.result, 'accepted');
  for (const sessionGroup of [draft.sessionGroup, stopped.session_group]) {
    assert.equal(f.store.readSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' }).launchConfig.credential, id);
    assert.equal(f.db.prepare('SELECT credential_id FROM group_credential_overrides WHERE session_group=? AND runtime=?')
      .get(sessionGroup, 'claude').credential_id, id);
  }
  assert.equal(f.db.prepare('SELECT runtime FROM group_runtime_overrides WHERE session_group=?')
    .get(stopped.session_group).runtime, 'claude');
  return { draft: draft.sessionGroup, start: stopped.session_group, standIn: 'route status and in-process supervisor transport' };
}

async function childExit(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'ignore'] });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 20000);
  try {
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, 'Codex process terminated by a signal');
    return code;
  } finally {
    clearTimeout(timeout);
  }
}

function snapshot(directory) {
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    return [name, stat.mode, stat.ino, stat.mtimeMs, stat.isDirectory() ? snapshot(file)
      : stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file).toString('base64')];
  });
}

async function a5(f, servers, evidence) {
  const { addCredential } = await import('../../cli/lib/credentials/api.js');
  const { loadCredential } = await import('../../cli/lib/credentials/store.js');
  const { credentials } = await import('../../cli/lib/runtime/codex/credentials.js');
  const { prepare, buildArgs } = await import('../../cli/lib/runtime/codex/launch.js');
  const { codexHooksPath, extractTrustSnapshot, readHooksState, writeCodexConfig } =
    await import('../../cli/lib/runtime/codex/hooks.js');
  const { runtimeExecutable, launchEnvironment } = await import('../../cli/lib/runtime/session-command.js');
  const [server1, server2] = servers;
  const shared = path.join(f.home, '.codex');
  const sharedConfig = path.join(shared, 'config.toml');
  fs.mkdirSync(path.join(shared, 'sessions'), { recursive: true });
  fs.writeFileSync(sharedConfig, [
    'openai_base_url = ' + JSON.stringify(server1.address + '/v1'),
    'model = "gpt-5.4"',
    'model_provider = "decoy"',
    '[model_providers.decoy]',
    'name = "Decoy"',
    'base_url = ' + JSON.stringify(server1.address + '/v1'),
    'wire_api = "responses"',
    'requires_openai_auth = true',
    // The app-server otherwise syncs the curated plugin marketplace on startup.
    '[features]',
    'plugins = false',
    // Statsig gate initialization is independent of analytics consent.
    'statsig_gates = false',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n'));
  const realFetch = globalThis.fetch;
  const official = [];
  const savedCredential = { runtime: 'codex', kind: 'api-key', name: 'Selected', secret: codexKey, baseUrl: server2.address + '/v1' };
  let saved;
  try {
    globalThis.fetch = (url, options) => {
      const target = new URL(url);
      if (target.origin === 'https://api.openai.com') {
        official.push({ url: target.href, suffix: options.headers.Authorization.slice(-4) });
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      assertLoopback(target, servers);
      return realFetch(target, options);
    };
    saved = await addCredential(savedCredential, { root: f.root });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const builtinAddress = await addCredential({ ...savedCredential, name: 'Official', baseUrl: null }, { root: f.root });
    assert.equal(builtinAddress.ok, true, JSON.stringify(builtinAddress));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(official, [{ url: 'https://api.openai.com/v1/models', suffix: '5555' }]);
  evidence.officialProbe = official[0];
  assertTraffic(server1, null, 0);
  assertTraffic(server2, '5555', 1);
  assert.equal(server2.requests[0].path, '/v1/models');
  let executable;
  try { executable = runtimeExecutable('codex', process.env); }
  catch (error) {
    if (error.code !== 'RUNTIME_NOT_INSTALLED') throw error;
    return { skip: 'Codex CLI missing from Runner PATH; both add probes passed' };
  }

  // Match init's project config, shared project trust and hook installation.
  assert.equal(writeCodexConfig(f.root, { bypassPermissions: false }), true);
  const loaded = loadCredential('codex', saved.data.id, { root: f.root, adapter: credentials });
  const link = path.join(loaded.dir, 'config.toml');
  const originalConfig = fs.readFileSync(sharedConfig, 'utf8');
  const proxy = { HTTP_PROXY: server1.address, HTTPS_PROXY: server1.address, ALL_PROXY: server1.address,
    NO_PROXY: '127.0.0.1,localhost' };
  fs.writeFileSync(path.join(f.root, '.zylos/runtime-env.manifest'),
    Object.keys(proxy).map(key => 'inherit ' + key).join('\n') + '\n');
  const env = { ...process.env, ...proxy };
  const adapter = { credentials };
  const sessionEnv = launchEnvironment(f.root, env, { credential: loaded, adapter });
  assert.deepEqual(readHooksState(sharedConfig), {});
  try {
    await prepare({ root: f.root, env, credential: loaded, runtimeExecutable: () => executable });
  } finally {
    evidence.sharedHookState = readHooksState(sharedConfig);
  }
  assert.ok(Object.keys(extractTrustSnapshot(evidence.sharedHookState, codexHooksPath(f.root))).length > 0,
    'app-server did not persist project hook trust in the shared config');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.realpathSync(link), sharedConfig);
  assert.notEqual(fs.readFileSync(sharedConfig, 'utf8'), originalConfig);
  evidence.sharedConfigUpdated = true;
  assertTraffic(server1, null, 0);

  const args = buildArgs({ runtime: 'codex', mode: 'default' }, { credential: loaded, bypassPermissions: false });
  args.pop(); // exec supplies a short acceptance prompt in place of the interactive kick prompt.
  const execArgs = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply briefly.'];
  const checkProvider = async (scope, profileArgs) => {
    const start = server2.requests.length;
    const code = await childExit(executable, [...args, ...profileArgs, ...execArgs], { cwd: f.root, env: sessionEnv });
    const requests = server2.requests.slice(start);
    evidence[scope] = { requests, exit: code };
    assertTraffic(server1, null, 0);
    assert.ok(requests.some(request => request.method === 'POST' && request.path === '/v1/responses'),
      'real Codex did not send a Responses request (exit ' + code + ')');
    assert.ok(requests.every(request => request.suffix === '5555'));
    assert.equal(code, 0, 'real Codex exec did not complete the fixture response');
  };
  await checkProvider('sharedConfigProviderOverride', []);

  // The optional profile case uses a fixture-created link. The ordinary
  // credential launch above only has the links created by Core.
  const profileFile = path.join(shared, 'server1.config.toml');
  fs.writeFileSync(profileFile, 'model_provider = "decoy"\n');
  fs.symlinkSync(profileFile, path.join(loaded.dir, path.basename(profileFile)));
  await checkProvider('fixtureLinkedProfileOverride', ['--profile', 'server1']);

  const missing = path.join(path.dirname(loaded.dir), 'missing-codex-home');
  const before = snapshot(shared);
  const counts = servers.map(server => server.requests.length);
  const code = await childExit(executable, [...args, ...execArgs], { cwd: f.root, env: { ...sessionEnv, CODEX_HOME: missing } });
  evidence.missingHomeExit = code;
  assert.notEqual(code, 0);
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(servers.map(server => server.requests.length), counts);
  assert.deepEqual(snapshot(shared), before);
  return { runtime: 'real Codex exec and hook trust app-server', missingHomeRequests: [0, 0] };
}

async function worker(scenario) {
  const cleanup = [];
  const servers = [];
  const evidence = {};
  let status = 'PASS';
  try {
    servers.push(await listen(cleanup));
    servers.push(await listen(cleanup));
    const f = await fixture(cleanup);
    const details = await ({ A1: a1, A2: a2, A3: a3, A4: a4, A5: a5 })[scenario](f, servers, evidence);
    Object.assign(evidence, details);
    if (details.skip) status = 'SKIP';
  } catch (error) {
    status = 'FAIL';
    evidence.reason = error.message;
    if (error.stack) evidence.location = error.stack.split('\n').find(line => line.includes('credentials.mjs'))?.trim();
  } finally {
    for (const release of cleanup.reverse()) {
      try { await release(); }
      catch (error) { status = 'FAIL'; evidence.cleanup = error.message; }
    }
    evidence.servers = servers.map(({ address, requests }) => ({ address, count: requests.length, requests }));
    result(status, scenario, evidence);
    if (status === 'FAIL') process.exitCode = 1;
  }
}

if (process.argv[2] === '--scenario' && scenarios.includes(process.argv[3])) {
  const root = path.dirname(process.env.ZYLOS_DIR);
  assert.equal(process.env.HOME, path.join(root, 'h'));
  assert.equal(process.env.TMPDIR, path.join(root, 't'));
  assert.match(path.basename(root), /^za-/);
  await worker(process.argv[3]);
} else {
  for (const scenario of scenarios) if (await runScenario(scenario)) break;
}
