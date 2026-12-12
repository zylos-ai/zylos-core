import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHostPeerCheck } from '../host-peer.js';

const flag = '--disable-sigusr1';
const linux = { skip: process.platform !== 'linux', timeout: 15000 };

async function connection(t, flags = [flag], options = '', title = '') {
  const pathname = join(tmpdir(), 'peer-' + process.pid + '.sock');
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

function checker(apps, errors = {}) {
  const calls = {};
  let clock = 0;
  const check = createHostPeerCheck({
    now: () => clock,
    run: async (file, args, timeout) => {
      calls[file] = (calls[file] || 0) + 1;
      if (errors[file]) throw new Error('unavailable');
      if (file === 'pm2') return JSON.stringify(apps);
      return execFileSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
    },
  });
  return { check, calls, expire: () => { clock += 5001; } };
}

test('real socket accepts one Node owner, caches it and rechecks after PM2 changes', linux, async t => {
  const { socket, app, child } = await connection(t);
  const { check, calls, expire } = checker([app]);
  const result = await check(socket, 'demo');
  assert.equal(result.peerMatches, true, result.reason);
  assert.equal(result.peerPid, child.pid);
  assert.deepEqual(await check(socket, 'demo'), result);
  assert.equal(calls.ss, 1);
  app.pid = process.pid;
  expire();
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

test('PM2 process title preserves the marker but cannot override unsafe node_args', linux, async t => {
  const { socket, app } = await connection(t, [flag], '', 'node --disable-sigusr1 demo');
  assert.equal((await checker([app]).check(socket, 'demo')).peerMatches, true);
  app.pm2_env.node_args = [flag, '--inspect=0'];
  assert.match((await checker([app]).check(socket, 'demo')).reason, /restart the component/);
});

test('reject a socket held by a second process', linux, async t => {
  const { socket, app, child } = await connection(t);
  child.send('share');
  const [, duplicate] = await once(child, 'message');
  t.after(() => duplicate.destroy());
  assert.equal((await checker([app]).check(socket, 'demo')).reason, 'single_peer_required');
});

test('reject mismatched start, cluster, shell, ambiguous and unavailable process data', linux, async t => {
  const { socket, app } = await connection(t);
  for (const [apps, errors, reason] of [
    [[], {}, 'single_pm2_node_fork_required'],
    [[app, app], {}, 'single_pm2_node_fork_required'],
    [[app], { ss: true }, 'ss_or_socket_unavailable'],
    [[app], { pm2: true }, 'pm2_unavailable'],
  ]) assert.equal((await checker(apps, errors).check(socket, 'demo')).reason, reason);
  for (const [change, reason] of [
    [{ exec_mode: 'cluster_mode' }, 'single_pm2_node_fork_required'],
    [{ exec_interpreter: 'bash' }, 'single_pm2_node_fork_required'],
    [{ pm_uptime: 1 }, 'start_time_mismatch'],
  ]) {
    const fake = { ...app, pm2_env: { ...app.pm2_env, ...change } };
    assert.equal((await checker([fake]).check(socket, 'demo')).reason, reason);
  }
});

for (const [name, flags, options] of [
  ['old process', [], ''], ['inspector', [flag, '--inspect=0'], ''],
  ['NODE_OPTIONS', [flag], '--inspect-port=0'],
]) {
  test('reject ' + name, linux, async t => {
    const { socket, app } = await connection(t, flags, options);
    app.pm2_env.node_args = [flag];
    assert.match((await checker([app]).check(socket, 'demo')).reason, /restart the component/);
  });
}
