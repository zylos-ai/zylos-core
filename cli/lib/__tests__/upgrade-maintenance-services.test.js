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

function dashboardListenerFixture(t, {status = 'stopped', registeredPid = 0, parent = 8701, table = 'tcp', inaccessible = false} = {}) {
  const f = serviceRestartFixture(t);
  const script = path.join(f.skillsDir, 'dashboard/src/index.js');
  const config = path.join(f.j.zylosDir, 'components/dashboard/config.json');
  fs.mkdirSync(path.dirname(config), {recursive: true});
  fs.writeFileSync(config, JSON.stringify({port: 15381}));
  fs.writeFileSync(path.join(f.env.PM2_HOME, 'pm2.pid'), '8701\n');
  f.records([{name: 'zylos-dashboard', pid: registeredPid, pm2_env: {status, pm_exec_path: script}}]);

  const daemon = '/proc/8701';
  const listener = '/proc/8702';
  const stat = (pid, ppid) => `${pid} (fixture) S ${ppid} ${'0 '.repeat(17)}123456 0\n`;
  const rows = 'header\n   0: 0100007F:3C15 00000000:0000 0A 0:0 0:0 0 0 0 42321\n';
  const files = new Map([
    ['/proc/net/tcp', table === 'tcp' ? rows : 'header\n'],
    ['/proc/net/tcp6', table === 'tcp6' ? rows : 'header\n'],
    [daemon + '/cmdline', `PM2 v7.0.4: God Daemon (${f.env.PM2_HOME})\0`],
    [daemon + '/stat', stat(8701, 1)],
    [listener + '/cmdline', `node ${script}\0`],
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
  t.mock.method(fs, 'readlinkSync', (file, ...args) =>
    file === listener + '/fd/9' ? 'socket:[42321]' : readlink(file, ...args));
  t.mock.method(fs, 'statSync', (file, ...args) =>
    [daemon, listener].includes(file) ? {uid: process.getuid()} : fileStat(file, ...args));
  return f;
}

for (const entry of ['stop', 'stopObserved']) {
  test(`${entry} rejects an untracked Dashboard listener when PM2 reports stopped/0`, {skip: process.platform !== 'linux'}, t => {
    const f = dashboardListenerFixture(t, {table: entry === 'stop' ? 'tcp' : 'tcp6'});
    assert.throws(() => m[entry](f.j), {
      message: 'Dashboard port 15381 is still held by PID 8702, an untracked child of the PM2 daemon.',
      next: 'Verify that PID 8702 is the old Dashboard process, then stop it manually and retry the upgrade.',
    });
    assert.deepEqual(f.calls(), [['jlist'], ['jlist'], ['jlist']]);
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
