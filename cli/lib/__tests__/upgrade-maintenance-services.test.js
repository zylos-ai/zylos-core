import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import cp from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {serviceRestartFixture} from './helpers/service-restart-fixture.js';
import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
const require = createRequire(import.meta.url);
const m = require('../upgrade-maintenance.cjs');

function sandboxRow(f, name, { status = 'online', legacy = false, executable = process.execPath, ...options } = {}) {
  const runner = path.join(f.root, legacy ? 'original' : 'installed', 'cli/lib/sandbox/runner.js');
  return {
    name,
    pid: status === 'online' ? 123 : 0,
    pm2_env: {
      status,
      pm_exec_path: executable,
      exec_interpreter: 'none',
      args: ['--disable-sigusr1', runner,
        JSON.stringify({ root: f.j.zylosDir, name, command: '/zylos/runtime/bin/node',
          args: ['--disable-sigusr1', '/zylos/component/service.js'],
          ...(legacy ? {} : { role: 'service' }), ...options })],
    },
  };
}

test('managed services include both sandbox wrapper forms and retain their PM2 state', t => {
  const f = serviceRestartFixture(t);
  const rows = [
    f.record('scheduler', 'online'), sandboxRow(f, 'old-service', { legacy: true }),
    sandboxRow(f, 'new-service', { executable: path.join(f.root, 'runtime', 'zylos-node') }),
    sandboxRow(f, 'stopped-service', { status: 'stopped' }),
    sandboxRow(f, 'helper', { role: 'helper' }), sandboxRow(f, 'stage', { staging: 'test' }),
    sandboxRow(f, 'transaction', { opId: 'test' }), sandboxRow(f, 'foreign', { root: f.root }),
    sandboxRow(f, 'unrelated', { name: 'INVALID' }),
    { name: 'sandbox-gateway', pid: 123, pm2_env: { status: 'online', pm_exec_path: path.join(f.root, 'gateway-service.js') } },
  ];
  assert.deepEqual(m.services(f.j, rows).map(({ name, status, sandboxComponent }) => [name, status, sandboxComponent]), [
    ['scheduler', 'online', undefined], ['old-service', 'online', 'old-service'],
    ['new-service', 'online', 'new-service'], ['stopped-service', 'stopped', 'stopped-service'],
  ]);
});

for (const gatewayStatus of ['missing', 'stopped', 'online', 'unhealthy', 'host-only']) {
  test(`rollback gates service start on gateway readiness with initial state ${gatewayStatus}`, t => {
    const f = serviceRestartFixture(t);
    const gateway = 'sandbox-gateway';
    const sandboxed = gatewayStatus !== 'host-only';
    const row = sandboxRow(f, 'sandbox-service', { status: 'stopped', legacy: true });
    fs.writeFileSync(f.file, `module.exports = { apps: ${JSON.stringify([
      { name: 'scheduler', script: f.scripts.scheduler },
      { name: gateway, script: path.join(f.root, 'original/gateway-service.js') },
      { name: row.name, script: process.execPath, interpreter: 'none', args: row.pm2_env.args },
    ])} };`);
    f.j.nodePath = process.execPath;
    f.j.initialIdentity.ecosystemHash = m.hash(f.file);
    if (sandboxed) f.j.originalServices.push(...m.services(f.j, [row]));
    f.records([f.record('scheduler'), row, ...(gatewayStatus === 'missing' ? [] : [
      { name: gateway, pid: gatewayStatus === 'stopped' ? 0 : 456, pm2_env: {
        status: gatewayStatus === 'stopped' ? 'stopped' : 'online',
        pm_exec_path: path.join(f.root, 'target/gateway-service.js'),
      } },
    ])]);
    const calls = [];
    const spawn = cp.spawnSync;
    t.mock.method(cp, 'spawnSync', (file, args, options) => {
      if (file === toolPath('pm2') && args[0] === 'startOrRestart') {
        assert.deepEqual(args.slice(0, 3), ['startOrRestart', f.file, '--only']);
        calls.push(args[3]);
        if (args[3] === gateway) return { status: 0, stdout: '' };
      }
      if (file === process.execPath && args[0] === '-e' && args[1].includes('/admin/health')) {
        assert.equal(args[2], f.j.zylosDir);
        calls.push('health');
        return gatewayStatus === 'unhealthy'
          ? { status: 1, stderr: 'Sandbox gateway did not become ready' }
          : { status: 0, stdout: '' };
      }
      return spawn(file, args, options);
    });
    if (gatewayStatus === 'unhealthy') {
      assert.throws(() => m.start(f.j), /Sandbox gateway did not become ready/);
      assert.deepEqual(calls, [gateway, 'health']);
    } else {
      m.start(f.j);
      assert.deepEqual(calls, sandboxed ? [gateway, 'health', 'scheduler', row.name] : ['scheduler']);
    }
  });
}

test('one-shot writers are identified by the Node script argument for this instance', t => {
  const {j} = serviceRestartFixture(t);
  const script = path.join(j.skillsDir, 'comm-bridge', 'scripts', 'c4-send.js');
  const otherScript = path.join(j.zylosDir + '-other', 'c4-send.js');
  assert.equal(m.installWriter(j, ['/bin/bash', '-c', `${script} x; zylos upgrade --self`]), false);
  assert.equal(m.installWriter(j, ['node', otherScript, script]), false);
  assert.equal(m.installWriter(j, [process.execPath, script, 'x']), true);
});

for (const entry of ['stop', 'stopObserved']) {
  for (const state of [
    {status:'online',pid:4321},
    {status:'stopped',pid:4321},
    {status:'launching',pid:0},
  ]) test(`${entry} identifies every service that fails stopped verification with status ${state.status}`, t => {
    const f = serviceRestartFixture(t);
    const spawn = cp.spawnSync;
    let lists = 0;
    cp.spawnSync = (file, args, options) => {
      if (file !== toolPath('pm2')) return spawn(file, args, options);
      assert.equal(args[0], 'jlist');
      lists++;
      const records = [f.record('scheduler'), f.record('custom-service')];
      if (lists === 2) {
        Object.assign(records[0], {pid:state.pid});
        records[0].pm2_env.status = state.status;
        records[1] = f.record('custom-service', 'online');
        records.push({name:'unrelated',pid:9876,pm2_env:{status:'online',pm_exec_path:path.join(f.root,'outside.js')}});
      }
      return {status:0, stdout:JSON.stringify(records), stderr:''};
    };
    t.after(() => {cp.spawnSync = spawn;});
    assert.throws(() => m[entry](f.j), error => {
      assert.equal(error.message, `managed services not confirmed stopped: scheduler (status=${state.status}, pid=${state.pid}); custom-service (status=online, pid=123)`);
      return true;
    });
    assert.equal(lists, 2);
  });
}

function dashboardListenerFixture(t, {
  writeConfig = file => fs.writeFileSync(file, '{"port":15381}'), listenerPort = 15381,
  status = 'stopped', registeredPid = 0, parent = 8701, table = 'tcp', inaccessible = false,
  registeredDuringScan = false, differentPm2Home = false, foreignDaemon = false,
  socketState = '0A', otherScript = false, listenerReplaced = false, daemonReplaced = false,
  listenerClosed = false,
} = {}) {
  const f = serviceRestartFixture(t);
  const script = path.join(f.skillsDir, 'dashboard/src/index.js');
  const configPath = path.join(f.j.zylosDir, 'components/dashboard/config.json');
  fs.mkdirSync(path.dirname(configPath), {recursive: true});
  writeConfig(configPath);
  fs.writeFileSync(path.join(f.env.PM2_HOME, 'pm2.pid'), '8701\n');
  const dashboardRecord = pid => ({name: 'zylos-dashboard', pid, pm2_env: {status, pm_exec_path: script}});
  f.records([dashboardRecord(registeredPid)]);

  const daemon = '/proc/8701';
  const listener = '/proc/8702';
  const stat = (pid, ppid, start = 123456) => `${pid} (fixture) S ${ppid} ${'0 '.repeat(17)}${start} 0\n`;
  const daemonHome = differentPm2Home ? path.join(f.root, 'other-pm2') : f.env.PM2_HOME;
  const listenerScript = otherScript ? f.scripts['custom-service'] : script;
  const hexPort = listenerPort.toString(16).toUpperCase().padStart(4, '0');
  const rows = `header\n   0: 0100007F:${hexPort} 00000000:0000 ${socketState} 0:0 0:0 0 0 0 42321\n`;
  const files = new Map([
    ['/proc/net/tcp', table === 'tcp' ? rows : 'header\n'],
    ['/proc/net/tcp6', table === 'tcp6' ? rows : 'header\n'],
    [daemon + '/cmdline', `PM2 v7.0.4: God Daemon (${daemonHome})\0`],
    [daemon + '/stat', stat(8701, 1)],
    [listener + '/cmdline', `node ${listenerScript}\0`],
    [listener + '/stat', stat(8702, parent)],
  ]);
  const read = fs.readFileSync, readdir = fs.readdirSync, readlink = fs.readlinkSync, fileStat = fs.statSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!files.has(file)) return read(file, ...args);
    return args[0] === 'utf8' ? files.get(file) : Buffer.from(files.get(file));
  });
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === '/proc') return [...new Set([...readdir(dir, ...args), '8701', '8702'])];
    if (dir === listener + '/fd') {
      if (inaccessible) throw Object.assign(Error('Permission denied'), {code: 'EACCES'});
      return ['9'];
    }
    return readdir(dir, ...args);
  });
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    if (file !== listener + '/fd/9') return readlink(file, ...args);
    // Change the fixture after the initial scan and before the final checks.
    if (registeredDuringScan) f.records([dashboardRecord(8702)]);
    if (listenerReplaced) files.set(listener + '/stat', stat(8702, parent, 123457));
    if (daemonReplaced) files.set(daemon + '/stat', stat(8701, 1, 123457));
    if (listenerClosed) files.set(`/proc/net/${table}`, 'header\n');
    return 'socket:[42321]';
  });
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === daemon) return {uid: process.getuid() + Number(foreignDaemon)};
    if (file === listener) return {uid: process.getuid()};
    return fileStat(file, ...args);
  });
  return f;
}

for (const entry of ['stop', 'stopObserved']) {
  test(`${entry} rejects an untracked Dashboard listener when PM2 reports stopped/0`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, {table: entry === 'stop' ? 'tcp' : 'tcp6'});
    assert.throws(() => m[entry](f.j), error => {
      assert.equal(error.message, 'Dashboard port 15381 is still held by PID 8702, an untracked child of the PM2 daemon.');
      const ecosystem = path.join(f.j.zylosDir, 'pm2', 'ecosystem.config.cjs');
      const steps = [
        'pm2 stop zylos-dashboard',
        'Verify that PID 8702',
        'port 15381',
        'confirm the port is free',
        'pm2 delete zylos-dashboard',
        `pm2 start '${ecosystem}' --only zylos-dashboard`,
        'owns the listener on port 15381',
        'retry the upgrade',
      ];
      let offset = 0;
      for (const step of steps) {
        const index = error.next.indexOf(step, offset);
        assert.notEqual(index, -1, `missing or out-of-order recovery step: ${step}`);
        offset = index + step.length;
      }
      return true;
    });
    assert.deepEqual(f.calls(), [['jlist'], ['jlist'], ['jlist']]);
  });
}

for (const [description, contents] of [
  ['the port is zero', '{"port":0}'],
  ['the config file is missing', null],
  ['the config file contains invalid JSON', '{'],
]) {
  test(`stop verification reports an untracked listener on 3470 when ${description}`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, {
      listenerPort: 3470,
      writeConfig: file => {
        if (contents !== null) fs.writeFileSync(file, contents);
      },
    });
    assert.throws(() => m.stopObserved(f.j), {
      message: 'Dashboard port 3470 is still held by PID 8702, an untracked child of the PM2 daemon.',
    });
  });
}

for (const [description, writeConfig] of [
  ['the configured port is nonnumeric', file => fs.writeFileSync(file, '{"port":"abc"}')],
  ['the config file is a symbolic link', file => fs.symlinkSync(file + '.missing', file)],
]) {
  test(`stop verification skips the default listener when ${description}`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, {writeConfig, listenerPort: 3470});
    assert.doesNotThrow(() => m.stopObserved(f.j));
  });
}

test('stop verification reports the listener PID when the PM2 entry is waiting to restart', {skip: process.platform !== 'linux'}, t => {
  const f = dashboardListenerFixture(t, {status: 'waiting restart', registeredPid: 8703});
  const spawn = cp.spawnSync;
  t.mock.method(cp, 'spawnSync', (file, args, options) => {
    if (file === toolPath('pm2') && args[0] === 'stop') return {status: 0, stdout: '', stderr: ''};
    return spawn(file, args, options);
  });
  assert.throws(() => m.stopObserved(f.j), /Dashboard port 15381 is still held by PID 8702/);
});

test('stop verification keeps the existing PM2 error for a registered listener', {skip: process.platform !== 'linux'}, t => {
  const f = dashboardListenerFixture(t, {registeredPid: 8702});
  assert.throws(() => m.stopObserved(f.j), /managed services not confirmed stopped: zylos-dashboard \(status=stopped, pid=8702\)/);
});

for (const [description, options] of [
  ['a listener registered during the scan', {registeredDuringScan: true}],
  ['a daemon with a different PM2 home', {differentPm2Home: true}],
  ['a daemon owned by a different user', {foreignDaemon: true}],
  ['an established connection on the Dashboard port', {socketState: '01'}],
  ['a listener running a different script', {otherScript: true}],
  ['a listener PID reused during the scan', {listenerReplaced: true}],
  ['a daemon PID reused during the scan', {daemonReplaced: true}],
  ['a socket that stops listening during the scan', {listenerClosed: true}],
]) {
  test(`stop verification keeps the existing PM2 error for ${description}`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, {registeredPid: 8703, ...options});
    assert.throws(() => m.stopObserved(f.j), {
      message: 'managed services not confirmed stopped: zylos-dashboard (status=stopped, pid=8703)',
    });
  });
}

for (const [description, options] of [
  ['a listener under a different parent', {parent: 8801}],
  ['a listener with inaccessible descriptors', {inaccessible: true}],
]) {
  test(`stop verification falls back to PM2 for ${description}`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, options);
    assert.doesNotThrow(() => m.stopObserved(f.j));
  });
}

// Real recovery entry points and bounded PM2 children in a private fixture.
// Run for maintenance restart env changes; unrelated upgrade paths can skip.
// Fixture reads HOME/ZYLOS_DIR/PM2_HOME/TMPDIR/private PATH before launch; no
// native daemon, tmux, database or network, and teardown restores/removes paths.
test('maintenance service restarts omit session and component identity and retain unrelated environment', t => {
  const f = serviceRestartFixture(t); f.custom();
  const injected = { ZYLOS_RUN_ID: 'caller-run', ZYLOS_SESSION_GROUP: 'chat:caller', ZYLOS_COMPONENT: 'caller', SERVICE_SENTINEL: 'preserved' };
  const previous = Object.fromEntries(Object.keys(injected).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  Object.assign(process.env, injected);
  console.log('Maintenance isolation:', JSON.stringify(f.env));
  m.restartService('custom-service');
  m.start(f.j);
  const children = f.environments().filter(row => ['restart', 'startOrRestart'].includes(row.args[0]));
  assert.equal(children.length, 3);
  assert.equal(children.filter(row => row.args[0] === 'startOrRestart').length, 1);
  for (const row of children) {
    assert.equal(Object.hasOwn(row.env, 'ZYLOS_RUN_ID'), false);
    assert.equal(Object.hasOwn(row.env, 'ZYLOS_SESSION_GROUP'), false);
    assert.equal(Object.hasOwn(row.env, 'ZYLOS_COMPONENT'), false);
    assert.equal(row.env.SERVICE_SENTINEL, 'preserved');
    for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR', 'PATH']) assert.equal(row.env[key], f.env[key]);
  }
  assert.equal(process.env.ZYLOS_RUN_ID, 'caller-run');
  assert.equal(process.env.ZYLOS_SESSION_GROUP, 'chat:caller');
});
