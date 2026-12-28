import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHostPeerCheck, readMacPeer } from '../host-peer.js';
import { createHostComponentHandler, listenHostComponent, SANDBOX_ROUTES } from '../sandbox/internal-channel.js';

const uptime = 1_790_000_000_000;
const started = uptime * 1000 + 100;
const accepted = started + 1000;
const pid = 42;
const flag = '--disable-sigusr1';

function fixture() {
  const app = { pid, pm2_env: {
    ZYLOS_COMPONENT: 'demo', status: 'online', exec_mode: 'fork_mode', exec_interpreter: 'node',
    pm_exec_path: '/fixture/demo.js', pm_uptime: uptime, node_args: [flag],
  } };
  const state = {
    apps: [app], probe: { complete: 1, pid, start: started, node: 1, argvDebug: 0 },
    socket: {}, accepted, clock: 0, lookups: 0, probes: 0,
  };
  const check = createHostPeerCheck({
    platform: 'darwin',
    now: () => state.clock,
    async run(file, args) {
      assert.equal(file, 'pm2');
      assert.deepEqual(args, ['jlist']);
      state.lookups++;
      return JSON.stringify(state.apps);
    },
    async macPeer() {
      state.probes++;
      return state.hold?.() ?? state.probe;
    },
  });
  return { app, state, check, verify: () => check(state.socket, 'demo', state.accepted) };
}

test('Darwin accepts a verified Node fork and uses fresh evidence on a cached PM2 table', async () => {
  const { state, verify } = fixture();
  assert.deepEqual(await verify(), { peerMatches: true, peerPid: pid, executable: null, reason: null });
  assert.equal((await verify()).peerMatches, true);
  assert.equal(state.probes, 3);
  assert.equal(state.lookups, 1);
  state.clock = 5000;
  assert.equal((await verify()).peerMatches, true);
  assert.equal(state.lookups, 1);
});

for (const changed of ['pid', 'start']) {
  test('Darwin refreshes after a restart that changes the ' + changed, async () => {
    const { app, state, verify } = fixture();
    assert.equal((await verify()).peerMatches, true);
    state.clock = 1000;
    if (changed === 'pid') app.pid = ++state.probe.pid;
    app.pm2_env.pm_uptime += 3000;
    state.probe.start += 3_000_000;
    state.accepted += 3_000_000;
    assert.equal((await verify()).peerMatches, true);
    assert.equal(state.lookups, 2);
    assert.equal(state.probes, 4);

    state.clock = 2000;
    state.probe.pid++;
    assert.equal((await verify()).reason, 'peer_pid_mismatch');
    assert.equal(state.lookups, 2);
    assert.equal(state.probes, 5);
  });
}

for (const [name, change, reason] of [
  ['unavailable helper', ({ state }) => { state.hold = () => { throw new Error('helper missing'); }; }, 'macos_peer_unavailable'],
  ['incomplete argv', ({ state }) => { state.probe.complete = 0; }, 'macos_peer_unavailable'],
  ['malformed evidence', ({ state }) => { delete state.probe.argvDebug; }, 'macos_peer_unavailable'],
  ['wrong PID', ({ state }) => { state.probe.pid++; }, 'peer_pid_mismatch'],
  ['non-Node executable', ({ state }) => { state.probe.node = 0; }, 'not_node'],
  ['PM2 start too early', ({ app }) => { app.pm2_env.pm_uptime -= 2000; }, 'start_time_mismatch'],
  ['PM2 start too late', ({ app }) => { app.pm2_env.pm_uptime += 2001; }, 'start_time_mismatch'],
  ['process started after acceptance', ({ state }) => { state.accepted = started - 1; }, 'peer_changed'],
  ['process started at acceptance', ({ state }) => { state.accepted = started; }, 'peer_changed'],
  ['acceptance time unavailable', ({ state }) => { delete state.accepted; }, 'peer_changed'],
  ['socket closed', ({ state }) => { state.socket.destroyed = true; }, 'peer_changed'],
  ['PM2 unavailable', ({ state }) => { state.apps = null; }, 'pm2_unavailable'],
  ['PM2 record missing', ({ state }) => { state.apps = []; }, 'single_pm2_node_fork_required'],
  ['multiple records', ({ app, state }) => { state.apps.push(app); }, 'single_pm2_node_fork_required'],
  ['cluster mode', ({ app }) => { app.pm2_env.exec_mode = 'cluster_mode'; }, 'single_pm2_node_fork_required'],
  ['shell interpreter', ({ app }) => { app.pm2_env.exec_interpreter = 'sh'; }, 'single_pm2_node_fork_required'],
  ['argv has inspector flags', ({ state }) => { state.probe.argvDebug = 1; }, 'unsafe_node_flags'],
  ['node_args restores SIGUSR1', ({ app }) => { app.pm2_env.node_args.push('--no_disable_sigusr1'); }, 'unsafe_node_flags'],
  ['NODE_OPTIONS has inspector flags', ({ app }) => { app.pm2_env.NODE_OPTIONS = '"--inspect=0"'; }, 'unsafe_node_flags'],
  ['PM2_NODE_OPTIONS has debug flags', ({ app }) => { app.pm2_env.PM2_NODE_OPTIONS = '--debug'; }, 'unsafe_node_flags'],
  ['node_args lacks required flag', ({ app }) => { app.pm2_env.node_args = []; }, 'unsafe_node_flags'],
]) {
  test('Darwin refuses ' + name, async () => {
    const context = fixture();
    change(context);
    const result = await context.verify();
    assert.equal(result.peerMatches, false);
    assert.equal(result.reason.split(':')[0], reason);
  });
}

test('Darwin refuses a new process with the same PID on an already accepted socket', async () => {
  const { state, verify } = fixture();
  assert.equal((await verify()).peerMatches, true);
  // Keep the new process within the PM2 start-time tolerance.
  state.probe.start = accepted + 1;
  assert.equal((await verify()).reason, 'peer_changed');
});

for (const field of ['pid', 'pm_uptime', 'pm_exec_path', 'node_args', 'NODE_OPTIONS', 'PM2_NODE_OPTIONS']) {
  test('Darwin rechecks the PM2 snapshot when refresh changes ' + field, async () => {
    const { app, state, verify } = fixture();
    assert.equal((await verify()).peerMatches, true);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    state.hold = () => pending;
    const old = verify();
    // Wait until the older request has taken its PM2 snapshot.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.probes, 3);
    const values = {
      pid: pid + 1, pm_uptime: uptime + 1, pm_exec_path: '/fixture/new.js', node_args: [flag, '--trace-warnings'],
      NODE_OPTIONS: '--inspect=0', PM2_NODE_OPTIONS: '--inspect=0',
    };
    if (field === 'pid') app.pid = values[field];
    else app.pm2_env[field] = values[field];
    state.clock = 5000;
    let first = true;
    state.hold = () => {
      if (!first) return state.probe;
      first = false;
      return { ...state.probe, pid: pid + 2 };
    };
    const fresh = await verify();
    const reason = fresh.reason?.split(':')[0] ?? null;
    assert.equal(reason, field === 'pid' ? 'peer_pid_mismatch' : field.endsWith('OPTIONS') ? 'unsafe_node_flags' : null);
    release(state.probe);
    assert.equal((await old).reason, 'peer_changed');
  });
}

test('the infer socket route allows a verified peer and refuses a changed peer on the same connection', async t => {
  const { state, check } = fixture();
  const root = await mkdtemp(join(tmpdir(), 'mac-peer-'));
  const grants = [{ action: 'infer.use' }];
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const served = [];
  const sockets = [];
  const handler = createHostComponentHandler(Object.fromEntries(SANDBOX_ROUTES.map(({ handler }) => [handler, assert.fail])), {
    root,
    resolve: () => ({ name: 'demo', dashboardApi: grants, read: () => grants }),
    admit: () => null,
    checkPeer(socket, name, acceptedAt) {
      sockets.push(socket);
      assert.ok(Number.isSafeInteger(acceptedAt));
      return check(socket, name, acceptedAt);
    },
    main(req, res) {
      served.push(req.url);
      res.writeHead(200);
      res.end('{}');
    },
  });
  let server;
  t.after(async () => {
    agent.destroy();
    try {
      if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  server = await listenHostComponent(root, handler, { platform: 'darwin' });
  const route = '/api/capabilities/v1/infer';
  const send = () => new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: join(root, 'sock', 'dashboard.sock'), method: 'POST', path: route, agent,
      headers: { 'x-zylos-component': 'demo' }, timeout: 3000,
    }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('infer route test timed out')));
    req.end();
  });

  assert.equal((await send()).status, 200);
  state.probe.pid++;
  const refused = await send();
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'COMPONENT_PEER_MISMATCH');
  assert.equal(refused.body.error.message, 'peer_pid_mismatch');
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0], sockets[1]);
  assert.deepEqual(served, [route]);
  assert.equal(state.probes, 4);
  assert.equal(state.lookups, 2);
});

const parser = fileURLToPath(new URL('../macos-peer.pl', import.meta.url));
function perl(source, input) {
  return JSON.parse(execFileSync('/usr/bin/perl', ['-MJSON::PP', '-e', source, parser], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 2000,
  }));
}

test('Darwin KERN_PROCARGS2 handles fixed bytes and fails closed on length, argc and terminators', () => {
  const path = Buffer.from('/usr/local/bin/node\0\0');
  const header = argc => {
    const bytes = Buffer.alloc(4);
    if (endianness() === 'LE') bytes.writeInt32LE(argc);
    else bytes.writeInt32BE(argc);
    return Buffer.concat([bytes, path]);
  };
  const sample = (argc, argv) => Buffer.concat([header(argc), Buffer.from(argv)]);
  const normal = sample(3, 'node\0\0app.js\0NODE_OPTIONS=--inspect\0');
  const debug = sample(2, 'node\0"--inspect_port=0"\0');
  const cases = [
    [normal, {}, { node: 1, argvDebug: 0 }],
    [debug, {}, { node: 1, argvDebug: 1 }],
    [normal, { length: -1 }, null],
    [normal, { length: 4 }, null],
    [normal, { length: normal.length + 1 }, null],
    [normal, { capacity: normal.length }, null],
    [normal, { expected: 4 }, null],
    [sample(0, 'node\0'), {}, null],
    [sample(-1, 'node\0'), {}, null],
    [sample(6, 'node\0'), {}, null],
    [sample(3, 'node\0app.js\0'), {}, null],
    [sample(2, 'node\0app.js'), {}, null],
    [Buffer.concat([header(1).subarray(0, 5), Buffer.from('node')]), {}, null],
  ];
  const results = perl(String.raw`
    require shift @ARGV;
    local $/;
    my $cases = decode_json(<STDIN>);
    print encode_json([map {
        scalar parse_arguments(pack('H*', $_->{hex}), @{$_}{qw(length expected capacity)})
    } @$cases]);
  `, cases.map(([data, override]) => ({
    hex: data.toString('hex'), length: data.length, expected: Math.ceil(data.length / 4) * 4, capacity: 1028, ...override,
  })));
  assert.deepEqual(results, cases.map(([, , expected]) => expected));
});

test('the Perl probe refuses a changed PID or start time on its second read', () => {
  const results = perl(String.raw`
    require shift @ARGV;
    local $/;
    my $cases = decode_json(<STDIN>);
    my @results;
    for my $case (@$cases) {
        my @pids = (42, $case->[0]);
        my @starts = (100, $case->[1]);
        no warnings 'redefine';
        local *peer_pid = sub { shift @pids };
        local *start_time = sub { shift @starts };
        local *arguments = sub { +{ node => 1, argvDebug => 0 } };
        push @results, scalar evidence(undef);
    }
    print encode_json(\@results);
  `, [[42, 100], [43, 100], [42, 101]]);
  assert.deepEqual(results, [{ complete: 1, pid: 42, start: 100, node: 1, argvDebug: 0 }, null, null]);
});

function readStubPeer(socket, script) {
  return readMacPeer(socket, script, (file, args, options) => {
    assert.deepEqual(options.env, {});
    // The test child guard requires the isolated HOME even for Perl.
    return spawn(file, args, { ...options, env: { HOME: process.env.HOME } });
  });
}

const evidenceJson = JSON.stringify({ complete: 1, pid, start: started, node: 1, argvDebug: 0 });
async function stubPerl(root, source, socketPath) {
  const script = join(root, 'peer.pl');
  await writeFile(script, String.raw`
    use strict;
    use warnings;
    use Socket qw(unpack_sockaddr_un);
    open(my $socket, '<&3') or exit 1;
    my $address = getsockname($socket);
    exit 1 unless defined($address) && unpack_sockaddr_un($address) eq q{${socketPath}};
    ${source}
  `);
  return script;
}

test('infer receives the entire POST body when the client finishes writing after the Perl probe', { timeout: 8000 }, async t => {
  const { state } = fixture();
  const root = await mkdtemp(join(tmpdir(), 'mac-body-'));
  const socketPath = join(root, 'sock', 'dashboard.sock');
  let server;
  let req;
  t.after(async () => {
    req?.destroy();
    try {
      if (server) await new Promise(resolve => server.close(resolve));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const script = await stubPerl(root, 'print q|' + evidenceJson + '|;', socketPath);
  let probes = 0;
  let release;
  const probed = new Promise(resolve => { release = resolve; });
  const checkPeer = createHostPeerCheck({
    platform: 'darwin',
    run: async () => JSON.stringify(state.apps),
    async macPeer(socket) {
      const result = await readStubPeer(socket, script);
      if (++probes === 2 || !result) release(result);
      return result;
    },
  });
  const grants = [{ action: 'infer.use' }];
  let received;
  const handler = createHostComponentHandler(Object.fromEntries(SANDBOX_ROUTES.map(({ handler }) => [handler, assert.fail])), {
    root,
    resolve: () => ({ name: 'demo', dashboardApi: grants, read: () => grants }),
    admit: () => null,
    checkPeer,
    async main(request, res) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      received = Buffer.concat(chunks).toString();
      res.end('{}');
    },
  });
  server = await listenHostComponent(root, handler, { platform: 'darwin' });
  req = http.request({
    socketPath, method: 'POST', path: '/api/capabilities/v1/infer',
    headers: { 'x-zylos-component': 'demo', 'content-length': '13' },
    timeout: 4000,
  });
  req.on('timeout', () => req.destroy(new Error('infer request timed out')));
  const response = once(req, 'response');
  // Observe errors while waiting for the probe to release the rest of the body.
  void response.catch(() => {});
  req.write('{"text":');
  const first = await Promise.race([probed, response.then(() => null)]);
  assert.deepEqual(first, JSON.parse(evidenceJson));
  req.end('"ok"}');
  const [res] = await response;
  res.resume();
  await once(res, 'end');
  assert.equal(res.statusCode, 200);
  assert.equal(received, '{"text":"ok"}');
  assert.equal(probes, 2);
});

test('a flowing socket reads client data after Perl exits', { timeout: 6000 }, async t => {
  const { root, path, peer, client } = await pausedSocket(t);
  const script = await stubPerl(root, 'print q|' + evidenceJson + '|;', path);
  const received = once(peer, 'data', { signal: AbortSignal.timeout(1500) });
  void received.catch(() => {});
  peer.resume();
  assert.equal(peer.readableFlowing, true);
  assert.deepEqual(await readStubPeer(peer, script), JSON.parse(evidenceJson));
  client.write('after Perl');
  assert.equal((await received)[0].toString(), 'after Perl');
});

test('Perl gets fd 3 and keeps a paused socket paused', { timeout: 6000 }, async t => {
  const socket = await pausedSocket(t);
  const script = await stubPerl(socket.root, 'print q|' + evidenceJson + '|;', socket.path);
  assert.equal(socket.peer.readableFlowing, false);
  assert.deepEqual(await readStubPeer(socket.peer, script), JSON.parse(evidenceJson));
  assert.equal(socket.peer.readableFlowing, false);
});

for (const [name, source] of [
  ['oversized output', 'print q|' + evidenceJson + '|, " " x 257;'],
  ['nonzero exit', 'print q|' + evidenceJson + '|; exit 1;'],
  ['timeout', '$| = 1; print q|' + evidenceJson + '|; sleep 30;'],
]) {
  test('Perl ' + name + ' yields null and denies the peer', { timeout: 7000 }, async t => {
    const socket = await pausedSocket(t);
    const script = await stubPerl(socket.root, source, socket.path);
    let evidence;
    let lookups = 0;
    const check = createHostPeerCheck({
      platform: 'darwin',
      async run() {
        lookups++;
        return '[]';
      },
      async macPeer(peer) {
        evidence = await readStubPeer(peer, script);
        return evidence;
      },
    });
    assert.equal((await check(socket.peer, 'demo', accepted)).reason, 'macos_peer_unavailable');
    assert.equal(evidence, null);
    assert.equal(lookups, 0);
  });
}

async function pausedSocket(t) {
  const root = await mkdtemp(join(tmpdir(), 'mac-fd-'));
  const path = join(root, 'test.sock');
  const server = net.createServer();
  let client, peer;
  t.after(async () => {
    client?.destroy();
    peer?.destroy();
    try {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  server.listen(path);
  await once(server, 'listening');
  const connected = once(server, 'connection');
  client = net.connect(path);
  [peer] = await connected;
  peer.pause();
  return { root, peer, path, client };
}
