import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { previewComponentProfile } from '../../sandbox/profile.js';
import { prepareSandboxSocketDir, readBootId, readProcStat, socketNames } from '../../sandbox/run-record.js';
import * as startAlerts from '../../sandbox/start-alert.js';

const [root, name, id, mode] = process.argv.slice(2);
const component = path.join(root, '.claude/skills', name);
const profiles = path.join(root, 'sandbox/profiles/components');
fs.mkdirSync(component, { recursive: true });
fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(root, 'components', name), { recursive: true });
fs.mkdirSync(path.join(root, '.zylos'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ [name]: { skillDir: component } }));
const type = mode.startsWith('channel-') ? '\ntype: communication' : '';
fs.writeFileSync(path.join(component, 'SKILL.md'), '---\nname: ' + name + type + '\n---\n');
const { profile } = previewComponentProfile(root, name, component);
fs.writeFileSync(path.join(profiles, name + '.json'), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });

const options = { root, name, id, command: 'unused' };
if (mode === 'staging') {
  options.staging = name + '-install';
  fs.mkdirSync(path.join(root, '.zylos/staging', options.staging), { recursive: true, mode: 0o700 });
}
if (mode === 'helper') options.role = 'helper';
if (mode === 'hook') options.hook = { entry: 'hook.js' };
if (mode === 'upgrade' || mode === 'upgrade-failure') {
  options.opId = 'upgrade-op';
  const upgrades = path.join(root, 'sandbox/upgrades');
  fs.mkdirSync(upgrades, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(upgrades, name + '.json'), JSON.stringify({
    opId: options.opId, runId: id, phase: 'probing', bootId: readBootId(),
    ownerPid: process.ppid, ownerPidStartTime: readProcStat(process.ppid).startTime,
  }), { mode: 0o600 });
}

// Use the runner's real fd handshake with a stand-in for bwrap and its sandbox entry.
const spawn = childProcess.spawn;
childProcess.spawn = (_command, _args, options) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    fs.writeFileSync(3, JSON.stringify({ 'child-pid': process.pid }));
    fs.closeSync(3);
    for (const fd of [5, 7]) fs.readFileSync(fd);
    fs.writeFileSync(4, 'R');
    fs.closeSync(4);
    const started = fs.readFileSync(6, 'utf8') === 'A';
    process.exitCode = ${JSON.stringify(mode)} === 'stop'
      ? (started && fs.readFileSync(10, 'utf8') === 'S' ? 23 : 99)
      : (started ? 2 : 99);
  `], { ...options, env: { ...options.env, ZYLOS_DIR: process.env.ZYLOS_DIR } });
  if (mode === 'feed-error') {
    const pipe = child.stdio[6];
    const end = pipe.end;
    pipe.end = function (chunk, ...args) {
      if (chunk !== 'A') return end.call(this, chunk, ...args);
      pipe.end = end;
      pipe.destroy(new Error('test feed failure'));
      return pipe;
    };
  }
  return child;
};
syncBuiltinESMExports();

const servers = [];
async function gateway(root, action, id) {
  if (action === 'unregister') {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    return;
  }
  const dir = prepareSandboxSocketDir(root, id);
  for (const name of socketNames) {
    const socket = path.join(dir, name);
    const server = net.createServer().listen(socket);
    servers.push(server);
    await once(server, 'listening');
    fs.chmodSync(socket, 0o600);
  }
}

const sent = [];
const dependencies = {
  alert: text => { sent.push(text); return true; },
  probe: () => ({ ok: true, executable: process.execPath }),
  gateway,
};
if (mode === 'channel-cancelled' || mode === 'channel-failure') {
  dependencies.userAlert = text => { sent.push(text); return true; };
  dependencies.probe = () => {
    if (mode === 'channel-cancelled') process.emit('SIGTERM');
    return { ok: false, code: 'SANDBOX_UNSUPPORTED', stderr: mode };
  };
}
if (mode === 'upgrade-failure') {
  dependencies.probe = () => ({ ok: false, code: 'SANDBOX_UNSUPPORTED', stderr: 'test failure' });
}
if (mode === 'stop') {
  dependencies.startAlerts = { ...startAlerts, clear: async () => {
    const stopped = once(process, 'SIGTERM');
    process.kill(process.pid, 'SIGTERM');
    await stopped;
  } };
}
if (mode === 'clear-error') {
  dependencies.startAlerts = { ...startAlerts, clear: () => { throw new Error('test cleanup failure'); } };
}
const { runComponentSandbox } = await import('../../sandbox/runner.js');
try {
  const exitCode = await runComponentSandbox(options, dependencies);
  console.log(JSON.stringify({ exitCode, sent }));
} catch (error) {
  console.log(JSON.stringify({ failure: error.message, sent }));
}
