import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { probeSandboxSupport } from '../sandbox/probe.js';
import { hashComponentProfile, previewComponentProfile, readComponentProfile, validateComponentProfile } from '../sandbox/profile.js';
import { parseProcStat, prepareSandboxSocketDir, readSandboxRun, removeSandboxRun, verifySandboxRunIdentity, writeSandboxRun } from '../sandbox/run-record.js';
import { allows, deniedGrant } from '../sandbox/policy.js';
import { classifySandboxExit, componentHookProcess, projectedEnvironment, spawnComponentSandbox, waitForSandboxChild } from '../sandbox/runner.js';
import { UPGRADE_BLOCKED_EXIT } from '../sandbox/admission.js';
import { componentSandboxCommand } from '../sandbox/component-command.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('sandbox probe returns actionable codes and preserves unknown diagnostics', () => {
  const find = () => '/usr/bin/bwrap';
  const blocked = () => ({ status: 1, stderr: 'bwrap: Operation not permitted\n' });
  assert.equal(probeSandboxSupport({ platform: 'linux', find: () => null }).code, 'BWRAP_NOT_FOUND');
  assert.equal(probeSandboxSupport({ platform: 'linux', find, read: () => '0', spawn: assert.fail }).code, 'USERNS_DISABLED');
  const read = file => file.endsWith('apparmor_restrict_unprivileged_userns') ? '1' : null;
  const apparmor = probeSandboxSupport({ platform: 'linux', find, read, spawn: blocked });
  assert.equal(apparmor.code, 'APPARMOR_BLOCKED');
  assert.match(apparmor.repair, /abi <abi\/4\.0>,\ninclude <tunables\/global>/);
  assert.match(apparmor.repair, /apparmor_parser -r/);
  assert.doesNotMatch(apparmor.repair, /sysctl/);
  assert.deepEqual(probeSandboxSupport({ platform: 'linux', find, read: () => null, spawn: blocked }),
    { ok: false, code: 'UNKNOWN', repair: null, exitCode: 1, stderr: blocked().stderr });
});

test('sandbox probe accepts only Node release lines with native proxy support', () => {
  const probe = (nodeVersion, find) => probeSandboxSupport({
    platform: 'linux', nodeVersion, find, read: () => null, spawn: () => ({ status: 0 }),
  });
  for (const version of ['20.20.0', '22.20.9', '23.11.0', '24.4.0']) {
    const result = probe(version, assert.fail);
    assert.equal(result.ok, false, version);
    assert.equal(result.code, 'NODE_VERSION_UNSUPPORTED', version);
    assert.ok(result.repair, version);
  }
  for (const version of ['22.21.0', '22.23.5', '24.5.0', '24.23.0', '25.0.0']) {
    assert.equal(probe(version, () => '/usr/bin/bwrap').ok, true, version);
  }
});

test('sandbox environment turns on native Node proxy handling for the child', () => {
  const env = projectedEnvironment('/unused', { name: 'sample', env: { allowNames: [] } }, {});
  assert.equal(JSON.parse(env.json).NODE_USE_ENV_PROXY, '1');
  assert.match(env.dotenv, /^NODE_USE_ENV_PROXY=1$/m);
});

test('public egress wildcard is a saved profile rule and cannot be derived from a denial', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  profile.enabled = true;
  profile.network.allowDomains = ['*'];
  const validated = validateComponentProfile(profile, { root });
  assert.equal(allows(validated, { source: 'network', key: 'any-public.example' }), true);
  for (const target of ['*', '*.example.com']) {
    assert.equal(deniedGrant({ action: 'network.connect', target }), null);
  }
});

test('component claims are previewed without granting requested Dashboard or control permissions', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'SKILL.md'), [
    '---', 'sandbox:', '  autoUpgrade: true', '  control:', '    allowActions: [run]',
    '  dashboard_api:', '    - instance.read', '    - future.read',
    '    - action: groups.read', '      scope: own_channel',
    '    - action: groups.control', '      scope: own_channel', '---',
  ].join('\n'));
  const preview = previewComponentProfile(root, 'sample', root);
  assert.equal(preview.profile.autoUpgrade, false);
  assert.deepEqual(preview.profile.control.allowActions, []);
  assert.deepEqual(preview.profile.messaging.outboundChannels, ['sample']);
  assert.deepEqual(preview.profile.dashboardApi, [{ action: 'instance.read' }]);
  assert.deepEqual(preview.dashboardApi, [
    { action: 'instance.read', selected: true, requested: false },
    { action: 'groups.read', scope: { channel: 'sample' }, selected: false, requested: true },
    { action: 'groups.control', scope: { channel: 'sample' }, selected: false, requested: true },
  ]);
});

test('profile parser rejects unknown keys, wrong types, and mounts overlapping protected paths', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  const dir = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'sample.json'), JSON.stringify(profile), { mode: 0o600 });
  assert.deepEqual(readComponentProfile(root, 'sample'), profile);
  const invalid = draft => assert.throws(() => validateComponentProfile(draft, { root }),
    { code: 'INVALID_SANDBOX_PROFILE' });
  invalid({ ...profile, mount: { ...profile.mount, bwrapArgs: [] } });
  invalid({ ...profile, enabled: 'true' });
  invalid({ ...profile, schemaVersion: 2 });
  for (const scope of ['own_channel', { channel: 5 }, { channel: 'openmax', region: 'example' }]) {
    invalid({ ...profile, dashboardApi: [{ action: 'groups.read', scope }] });
  }
  for (const file of ['relative', '/srv/../tmp', path.join(root, 'sandbox/run'), root, path.dirname(root)]) {
    invalid({ ...profile, mount: { ...profile.mount, extraReadOnly: [file] } });
  }
  assert.equal(hashComponentProfile(profile), hashComponentProfile({ autoUpgrade: false, ...profile }));
});

function runFixture(root) {
  return {
    id: 'sample-one', state: 'admitted', kind: 'component', target: 'component:sample',
    bootId: 'current', pgid: 100, runnerPid: 100, runnerPidStartTime: '500',
    childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
    socketDir: prepareSandboxSocketDir(root, 'sample-one'), profileHash: 'a'.repeat(64),
    startedAt: new Date().toISOString(), lastError: null,
  };
}

test('admitted records are atomic and an existing ID cannot be reused', async t => {
  const root = fixture(t);
  const run = runFixture(root);
  writeSandboxRun(root, run, { create: true });
  assert.throws(() => writeSandboxRun(root, run, { create: true }), { code: 'EEXIST' });
  assert.deepEqual(await readSandboxRun(root, run.id), run);
  assert.throws(() => writeSandboxRun(root, { ...run, state: 'running' }));
});

test('only startup boundary changes affect profileHash', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  assert.equal(hashComponentProfile(profile), hashComponentProfile({
    ...profile, autoUpgrade: true, network: { allowDomains: ['example.com'] },
    control: { allowActions: ['batch.run'] }, messaging: { outboundChannels: ['openmax'] },
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'openmax' } }],
  }));
  assert.notEqual(hashComponentProfile(profile), hashComponentProfile({ ...profile, enabled: true }));
});

test('proc stat handles comm containing a closing parenthesis and whitespace', () => {
  assert.deepEqual(parseProcStat('65 (x ) y) S 21 65 ' + '0 '.repeat(16) + '98765 0'),
    { state: 'S', ppid: 21, pgid: 65, startTime: '98765' });
});

test('boot ID short-circuits all recorded PID reads', async t => {
  const run = runFixture(fixture(t));
  const result = await verifySandboxRunIdentity(run, { boot: async () => 'previous', stat: assert.fail });
  assert.equal(result.status, 'exited');
  assert.equal(result.pgid, null);
});

test('a missing admitted runner prevents drain and group signaling even with zero matching PIDs', async t => {
  const run = runFixture(fixture(t));
  const result = await verifySandboxRunIdentity(run, {
    boot: async () => run.bootId,
    stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); },
  });
  assert.equal(result.status, 'unverifiable');
  assert.equal(result.pgid, null);
});

test('verified children remain live without authorizing a numeric process group', async t => {
  const run = {
    ...runFixture(fixture(t)), state: 'running', childPid: 101, childPidStartTime: '501',
    innerPid: 102, innerPidStartTime: '502',
  };
  const result = await verifySandboxRunIdentity(run, {
    boot: async () => run.bootId,
    stat: async pid => ({ startTime: String(pid + 400), pgid: 900, ppid: pid - 1 }),
    read: async () => ['/usr/bin/bwrap', '--ro-bind', run.socketDir, '/zylos/sock'].join('\0'),
  });
  assert.deepEqual(result, { status: 'live', pgid: null, runner: 'unverifiable', child: 'verified', inner: 'verified' });
});

test('clean exit removes the run record when the gateway already removed its socket directory', async t => {
  const root = fixture(t);
  const run = runFixture(root);
  writeSandboxRun(root, run, { create: true });
  fs.rmdirSync(run.socketDir);

  removeSandboxRun(root, run);
  await assert.rejects(readSandboxRun(root, run.id), { code: 'ENOENT' });
  assert.doesNotThrow(() => removeSandboxRun(root, run));
});

test('failed exec settles the child wait without a close event', async () => {
  const child = new EventEmitter();
  const exited = waitForSandboxChild(child);
  const error = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });

  child.emit('error', error);
  assert.deepEqual(await exited, { error });
});

test('a child with a PID must close before its wait settles', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 101 });
  let settled = false;
  const exited = waitForSandboxChild(child).then(result => {
    settled = true;
    return result;
  });

  child.emit('error', new Error('signal delivery failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
});

for (const [label, options, expected] of [
  ['command exits with status 3', { code: 3 }, { exitCode: 3, stderr: 'Component sample exited with status 3' }],
  ['command exits with the reserved upgrade code', { code: UPGRADE_BLOCKED_EXIT }, { exitCode: 1, stderr: 'Component sample exited with status 75' }],
  ['command is killed by a signal', { code: null, signal: 'SIGKILL' }, { exitCode: 1, stderr: 'Component sample exited with status SIGKILL' }],
  ['service exits with status 2', { code: 2, service: true }, { exitCode: 2, failure: 'Component sandbox service for sample exited [SANDBOX_SERVICE_EXITED]: status 2' }],
  ['service is killed by a signal', { code: null, signal: 'SIGKILL', service: true }, { exitCode: 1, failure: 'Component sandbox service for sample exited [SANDBOX_SERVICE_EXITED]: status SIGKILL' }],
  ['service exits with the reserved upgrade code', { code: UPGRADE_BLOCKED_EXIT, service: true }, { exitCode: 1, failure: 'Component sandbox service for sample exited [SANDBOX_SERVICE_EXITED]: status 75' }],
  ['service exits successfully', { code: 0, service: true }, { exitCode: 0 }],
  ['PM2 stops the service', { code: null, signal: 'SIGKILL', service: true, stopped: true }, { exitCode: 1 }],
]) test(`running sandbox outcome when ${label}`, () => {
  assert.deepEqual(classifySandboxExit('sample', options), expected);
});

test('the detached runner preserves the PM2 service flag', async t => {
  const root = fixture(t);
  const child = spawnComponentSandbox({ root, name: 'sample', service: true, command: 'unused' }, { stdio: 'ignore' });
  const exited = waitForSandboxChild(child);
  assert.equal(JSON.parse(child.spawnargs[2]).service, true);
  await exited;
});

test('PM2 builds a Core runner service for an assigned component without evaluating its ecosystem', t => {
  const root = fixture(t);
  const component = path.join(root, '.claude/skills/sample');
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(component, { recursive: true });
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ sample: {} }));
  fs.writeFileSync(path.join(component, 'SKILL.md'), '---\nlifecycle:\n  service:\n    entry: service.js\n---\n');
  fs.writeFileSync(path.join(component, 'ecosystem.config.cjs'),
    "module.exports = { apps: [{ name: 'zylos-sample', script: 'legacy.js' }] };");
  const load = () => {
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
      const config = require('./templates/pm2/ecosystem.config.cjs');
      console.log(JSON.stringify(config.apps.find(app => app.name === 'zylos-sample')));
    `], { cwd: new URL('../../../', import.meta.url), env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(load().script, 'legacy.js');
  const { profile } = previewComponentProfile(root, 'sample', component);
  const file = path.join(profiles, 'sample.json');
  fs.writeFileSync(file, JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const assigned = load();
  assert.equal(assigned.script, process.execPath);
  assert.match(assigned.args[0], /sandbox\/runner\.js$/);
  assert.equal(JSON.parse(assigned.args[1]).service, true);
  assert.deepEqual(JSON.parse(assigned.args[1]).args, ['/zylos/component/service.js']);
  const command = componentSandboxCommand(root, 'sample', component, 'service.js');
  assert.equal(Object.hasOwn(JSON.parse(command.args[1]), 'service'), false);
  const hook = componentHookProcess(root, { component: 'sample', directory: component, entry: 'hook.js' });
  assert.equal(Object.hasOwn(JSON.parse(hook.args[1]), 'service'), false);
  fs.writeFileSync(file, '{"enabled":false}');
  assert.match(load().args[0], /sandbox\/runner\.js$/);
  fs.writeFileSync(file, JSON.stringify({ ...profile, enabled: false }));
  assert.equal(load().script, 'legacy.js');
});
