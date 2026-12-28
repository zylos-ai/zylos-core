// Run as a dedicated user in the Linux Agent Runner with the locked dependencies installed.
// From the repository root: node test/helpers/verify-macos-peer-pm2.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHostPeerCheck } from '../../skills/dashboard/src/lib/host-peer.js';

assert.equal(process.platform, 'linux', 'run this verification on the Linux Agent Runner');
const pm2Root = fileURLToPath(new URL('../../node_modules/pm2/', import.meta.url));
const packageFile = path.join(pm2Root, 'package.json');
assert.equal(JSON.parse(fs.readFileSync(packageFile, 'utf8')).version, '7.0.4');
const cli = path.join(pm2Root, 'bin/pm2');
fs.accessSync(cli, fs.constants.R_OK);
const root = fs.mkdtempSync('/tmp/peer-pm2-');
const env = {
  HOME: root, PM2_HOME: path.join(root, 'pm2'), TMPDIR: root,
  PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  TZ: 'Asia/Singapore', PM2_DISABLE_OVIZION: 'true',
};
const flag = '--disable-sigusr1';
const inspect = '--inspect=127.0.0.1:0';
const names = ['clean', 'via-node-args', 'via-node-options'];
const fixturePids = new Map();
const pm2 = (...args) => execFileSync(process.execPath, [cli, ...args], {
  cwd: root, env, encoding: 'utf8', timeout: 8000, maxBuffer: 1024 * 1024,
});
function processStart(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

let interrupted;
const interrupt = signal => { interrupted = signal; };
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
function checkInterrupted() {
  if (interrupted) throw new Error('Verification interrupted by ' + interrupted);
}

async function cleanUp() {
  const daemonPidFile = path.join(env.PM2_HOME, 'pm2.pid');
  if (fs.existsSync(daemonPidFile)) {
    const pid = Number(fs.readFileSync(daemonPidFile, 'utf8'));
    const start = processStart(pid);
    if (start) fixturePids.set(pid, start);
  }
  try {
    if (fs.existsSync(path.join(env.PM2_HOME, 'rpc.sock'))) pm2('kill');
  } finally {
    try {
      for (const [pid, start] of fixturePids) {
        if (processStart(pid) === start) process.kill(pid, 'SIGTERM');
        for (let i = 0; i < 40 && processStart(pid) === start; i++) await delay(25);
        assert.notEqual(processStart(pid), start, 'private PM2 process should exit');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

try {
  fs.mkdirSync(env.PM2_HOME);
  const script = path.join(root, 'component.mjs');
  const config = path.join(root, 'ecosystem.config.cjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import inspector from 'node:inspector';
    const output = process.env.REPORT;
    fs.writeFileSync(output + '.tmp', JSON.stringify({
      pid: process.pid, nodeArgs: process.execArgv, nodeOptions: process.env.NODE_OPTIONS || '',
      inspector: Boolean(inspector.url()),
    }), { mode: 0o600 });
    fs.renameSync(output + '.tmp', output);
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(config, 'module.exports = ' + JSON.stringify({ apps: names.map(name => ({
    name, script, cwd: root, interpreter: process.execPath, exec_mode: 'fork', autorestart: false,
    node_args: name === 'via-node-args' ? [flag, inspect] : [flag],
    env: {
      REPORT: path.join(root, name + '.json'), ZYLOS_COMPONENT: name,
      ...(name === 'via-node-options' ? { NODE_OPTIONS: inspect } : {}),
    },
  })) }));
  pm2('start', config);
  const output = pm2('jlist');
  const apps = JSON.parse(output);
  for (const { name, pid } of apps) {
    assert.ok(names.includes(name) && Number.isSafeInteger(pid) && pid > 0);
    const start = processStart(pid);
    assert.ok(start, 'the PM2 fixture must be running');
    fixturePids.set(pid, start);
  }
  assert.equal(apps.length, names.length);
  for (const name of names) {
    const app = apps.find(record => record.name === name);
    assert.equal(app?.pm2_env.status, 'online');
    const report = path.join(root, name + '.json');
    for (let i = 0; i < 100 && !fs.existsSync(report); i++) {
      checkInterrupted();
      await delay(25);
    }
    const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(seen.pid, app.pid);
    assert.deepEqual(seen.nodeArgs, app.pm2_env.node_args);
    assert.equal(seen.nodeOptions, app.pm2_env.NODE_OPTIONS ?? '');
    assert.deepEqual(seen.nodeArgs, name === 'via-node-args' ? [flag, inspect] : [flag]);
    assert.equal(seen.nodeOptions, name === 'via-node-options' ? inspect : '');
    assert.equal(seen.inspector, name !== 'clean');

    const start = app.pm2_env.pm_uptime * 1000;
    const check = createHostPeerCheck({
      platform: 'darwin',
      run: async () => output,
      macPeer: async () => ({ complete: 1, pid: app.pid, start, node: 1, argvDebug: 0 }),
    });
    const result = await check({}, name, start + 1000);
    assert.equal(result.peerMatches, name === 'clean');
    if (name !== 'clean') assert.match(result.reason, /^unsafe_node_flags:/);
    console.log(name + ' matches PM2 and has the expected Darwin verdict');
  }
  checkInterrupted();
} finally {
  try {
    await cleanUp();
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
  }
}
