import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHostPeerCheck } from '../host-peer.js';
import { linuxProcSkip, realPeerSkip } from './helpers/host-peer-prerequisites.js';

const flag = '--disable-sigusr1';
const realPeer = { skip: realPeerSkip, timeout: 15000 };

let serial = 0;
async function connection(t, flags = [flag], options = '', title = '') {
  const pathname = join(tmpdir(), 'peer-' + process.pid + '-' + ++serial + '.sock');
  const server = net.createServer().listen(pathname);
  await once(server, 'listening');
  t.after(() => server.close());
  const started = Date.now();
  const child = spawn(process.execPath, [...flags, '-e', [
    "if (process.argv[2]) process.title = process.argv[2];",
    "const client = require('net').connect(process.argv[1]);",
    "process.on('message', action => action === 'share'",
    "  ? process.send('shared', client, { keepOpen: true })",
    "  : process.send(require('inspector').url() || 'off'));",
  ].join('\n'), pathname, title], {
    env: { HOME: process.env.HOME, PM2_HOME: process.env.PM2_HOME, ZYLOS_DIR: process.env.ZYLOS_DIR, NODE_OPTIONS: options },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'exit');
    }
  });
  const [socket] = await once(server, 'connection');
  t.after(() => socket.destroy());
  const app = { pid: child.pid, pm2_env: {
    status: 'online', pm_uptime: started, exec_mode: 'fork_mode',
    node_args: flags, exec_interpreter: 'node', ZYLOS_COMPONENT: 'demo',
  } };
  return { app, socket, child };
}

function checker(apps, errors = {}, beforeLaunch) {
  const calls = {};
  let clock = 0;
  const check = createHostPeerCheck({
    now: () => clock,
    run: async (file, args, timeout) => {
      calls[file] = (calls[file] || 0) + 1;
      if (errors[file]) throw new Error('unavailable');
      if (file === 'pm2') return JSON.stringify(apps);
      if (file === 'getconf') await beforeLaunch?.();
      return execFileSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
    },
  });
  return { check, calls, expire: () => { clock += 5001; } };
}

test('real socket accepts one Node owner, caches it and rechecks after PM2 changes', realPeer, async t => {
  const { socket, app, child } = await connection(t);
  const { check, calls, expire } = checker([app]);
  const result = await check(socket, 'demo');
  assert.equal(result.peerMatches, true, result.reason);
  assert.equal(result.peerPid, child.pid);
  assert.deepEqual(await check(socket, 'demo'), result);
  assert.equal(calls.ss, 1);
  expire();
  assert.equal((await check(socket, 'demo')).peerMatches, true);
  assert.equal(calls.pm2, 1, 'idle time alone must not trigger a PM2 query');
  const replacement = await connection(t);
  app.pid = replacement.app.pid;
  app.pm2_env = replacement.app.pm2_env;
  assert.equal((await check(replacement.socket, 'demo')).peerMatches, true);
  for (let i = 0; i < 3; i++) {
    const rejected = await check(socket, 'demo');
    assert.equal(rejected.reason, 'peer_pid_mismatch');
    assert.equal(rejected.peerPid, child.pid);
  }
  assert.equal(calls.pm2, 2);
  child.kill('SIGUSR1');
  child.send('inspector');
  assert.equal((await once(child, 'message'))[0], 'off');
});

test('matches both ends of a real connection when ss prints signed inodes', realPeer, async t => {
  const { socket, app, child } = await connection(t);
  const readlink = fsPromises.readlink;
  const local = (await readlink('/proc/self/fd/' + socket._handle.fd)).match(/^socket:\[(\d+)\]$/)[1];
  const rows = execFileSync('ss', ['-xpnH'], { encoding: 'utf8' }).trim().split('\n')
    .map(line => line.trim().split(/\s+/, 9))
    .filter(fields => fields[0] === 'u_str' && fields[1] === 'ESTAB' &&
      [fields[5], fields[7]].some(inode => String(Number(inode) >>> 0) === local));
  assert.equal(rows.length, 2);
  const client = rows.find(fields => String(Number(fields[7]) >>> 0) === local);
  const remote = String(Number(client[5]) >>> 0);
  // Put both live socket inodes above INT32_MAX even on a freshly booted host.
  const inodes = new Map([[local, 0x80000000], [remote, 0x80000001]]);
  const signedRows = rows.map(fields => fields.map((value, index) =>
    index === 5 || index === 7 ? String(inodes.get(String(Number(value) >>> 0)) | 0) : value).join(' ')).join('\n');
  t.mock.module('node:fs/promises', { namedExports: { ...fsPromises, async readlink(path) {
    const link = await readlink(path);
    const ino = link.match(/^socket:\[(\d+)\]$/)?.[1];
    return inodes.has(ino) ? 'socket:[' + inodes.get(ino) + ']' : link;
  } } });
  const { createHostPeerCheck } = await import('../host-peer.js?signed-inodes');
  const check = createHostPeerCheck({ run: async (file, args) => {
    if (file === 'ss') return signedRows;
    if (file === 'pm2') return JSON.stringify([app]);
    return execFileSync(file, args, { encoding: 'utf8' });
  } });
  const result = await check(socket, 'demo');
  assert.equal(result.peerMatches, true, result.reason);
  assert.equal(result.peerPid, child.pid);
});

test('PM2 process title preserves the marker but cannot override unsafe node_args', realPeer, async t => {
  const { socket, app } = await connection(t, [flag], '', 'node --disable-sigusr1 demo');
  assert.equal((await checker([app]).check(socket, 'demo')).peerMatches, true);
  app.pm2_env.node_args = [];
  assert.match((await checker([app]).check(socket, 'demo')).reason, /restart the component/);
  app.pm2_env.node_args = [flag, '--inspect=0'];
  assert.match((await checker([app]).check(socket, 'demo')).reason, /restart the component/);
});

test('implicit Node entries report how to configure signal protection', realPeer, async t => {
  const { socket, app } = await connection(t);
  for (const script of ['/fixture/service.ts', '/fixture/service']) {
    app.pm2_env.pm_exec_path = script;
    app.pm2_env.node_args = [];
    assert.match((await checker([app]).check(socket, 'demo')).reason, /^node_entry_requires_interpreter:/);
    app.pm2_env.node_args = [flag];
    assert.equal((await checker([app]).check(socket, 'demo')).peerMatches, true);
  }
});

test('gateway requires its own PM2 identity and handles restart immediately', realPeer, async t => {
  const first = await connection(t, [flag], '', 'node gateway-service.js');
  const next = await connection(t, [flag], '', 'node gateway-service.js');
  for (const { app } of [first, next]) {
    app.name = 'sandbox-gateway';
    app.pm2_env.ZYLOS_COMPONENT = '';
  }
  const apps = [first.app];
  const { check, calls } = checker(apps);
  assert.equal((await check(first.socket, null)).peerMatches, true);
  apps[0] = next.app;
  assert.equal((await check(next.socket, null)).peerMatches, true);
  assert.equal((await check(first.socket, null)).reason, 'peer_pid_mismatch');
  assert.equal(calls.pm2, 2);
  assert.equal((await check(next.socket, 'sandbox-gateway')).peerMatches, false);
  for (const [name, component] of [['scheduler', ''], ['sandbox-gateway', 'demo'], ['sandbox-gateway', undefined]]) {
    const app = { ...next.app, name, pm2_env: { ...next.app.pm2_env, ZYLOS_COMPONENT: component } };
    assert.equal((await checker([app]).check(next.socket, null)).peerMatches, false);
  }
});

test('PM2 misses are rate limited per identity and recover after five seconds', realPeer, async t => {
  const { socket, app } = await connection(t);
  const apps = [];
  const { check, calls, expire } = checker(apps);
  for (let i = 0; i < 3; i++) assert.equal((await check(socket, 'other')).peerMatches, false);
  assert.equal(calls.pm2, 1);
  apps.push(app);
  assert.equal((await check(socket, 'demo')).peerMatches, true);
  assert.equal(calls.pm2, 2);
  expire();
  assert.equal((await check(socket, 'other')).peerMatches, false);
  assert.equal(calls.pm2, 3);
});

test('a concurrent refresh only invalidates a changed launch', realPeer, async t => {
  const { socket, app } = await connection(t);
  const other = await connection(t);
  other.app.pm2_env.ZYLOS_COMPONENT = 'other';
  for (const changed of [false, true]) {
    const apps = [structuredClone(app)];
    const { check, calls, expire } = checker(apps, {}, async () => {
      if (calls.getconf > 1) return;
      apps.push(other.app);
      if (changed) apps[0].pm2_env.pm_uptime++;
      expire();
      await check(other.socket, 'other');
    });
    const result = await check(socket, 'demo');
    assert.equal(calls.pm2, 2);
    assert.equal(result.reason, changed ? 'peer_changed' : null);
  }
});

test('a backward wall clock step is tolerated but a later process needs a restart', realPeer, async t => {
  const { socket, app } = await connection(t);
  app.pm2_env.pm_uptime += 10000;
  assert.equal((await checker([app]).check(socket, 'demo')).peerMatches, true);
  app.pm2_env.pm_uptime -= 20000;
  assert.match((await checker([app]).check(socket, 'demo')).reason, /start_time_mismatch.*restart the component/);
});

test('reject a socket held by a second process', realPeer, async t => {
  const { socket, app, child } = await connection(t);
  child.send('share');
  const [, duplicate] = await once(child, 'message');
  t.after(() => duplicate.destroy());
  assert.equal((await checker([app]).check(socket, 'demo')).reason, 'single_peer_required');
});

test('reject mismatched start, cluster, shell, ambiguous and unavailable process data', realPeer, async t => {
  const { socket, app } = await connection(t);
  for (const [apps, errors, reason] of [
    [[], {}, 'single_pm2_node_fork_required'],
    [[app, app], {}, 'single_pm2_node_fork_required'],
    [[app], { pm2: true }, 'pm2_unavailable'],
  ]) assert.equal((await checker(apps, errors).check(socket, 'demo')).reason, reason);
  for (const [change, reason] of [
    [{ exec_mode: 'cluster_mode' }, 'single_pm2_node_fork_required'],
    [{ exec_interpreter: 'bash' }, 'single_pm2_node_fork_required'],
  ]) {
    const fake = { ...app, pm2_env: { ...app.pm2_env, ...change } };
    assert.equal((await checker([fake]).check(socket, 'demo')).reason, reason);
  }
});

test('refuses peer verification when the platform evidence is unavailable', {
  skip: process.platform === 'linux' && linuxProcSkip, timeout: 15000,
}, async t => {
  const { socket, app } = await connection(t);
  const { check, calls } = checker([app], { ss: true });
  const result = process.platform === 'darwin'
    ? await createHostPeerCheck({ run: async () => JSON.stringify([app]), macPeer: async () => null })(socket, 'demo')
    : await check(socket, 'demo');
  assert.equal(result.peerMatches, false);
  const reasons = { linux: 'ss_or_socket_unavailable', darwin: 'macos_peer_unavailable' };
  assert.equal(result.reason, reasons[process.platform] ?? 'linux_required');
  assert.equal(calls.ss ?? 0, process.platform === 'linux' ? 1 : 0);
});

for (const [name, flags, options] of [
  ['old process', [], ''], ['inspector', [flag, '--inspect=0'], ''],
  ['NODE_OPTIONS', [flag], '--inspect-port=0'],
]) {
  test('reject ' + name, realPeer, async t => {
    const { socket, app } = await connection(t, flags, options);
    assert.match((await checker([app]).check(socket, 'demo')).reason, /restart the component/);
  });
}
