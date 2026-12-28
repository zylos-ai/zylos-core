import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { componentAccess, inferenceQuotaHint } from '../component-access.js';
import { sandboxCommand } from '../sandbox.js';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { begin } from '../../lib/sandbox/component-operation.js';
import { upgradeTransactionPath } from '../../lib/sandbox/admission.js';
import { updateSandboxProfile } from '../../lib/sandbox/profile-control.js';
import { readBootId, readProcStat } from '../../lib/sandbox/run-record.js';
import { generateManifest, saveMergeBaseline } from '../../lib/manifest.js';

const schedule = { action: 'schedules.read', scope: { channel: '*' } };
const own = { action: 'schedules.read', scope: { channel: 'example' } };
const linux = { skip: process.platform !== 'linux' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'access-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.zylos', '.claude/skills/example', 'components/example', 'sandbox/profiles/components', 'bin']) {
    fs.mkdirSync(path.join(root, dir), { mode: 0o700, recursive: true });
  }
  const file = path.join(root, 'sandbox/profiles/components/example.json');
  const dir = path.join(root, '.claude/skills/example');
  const skill = '---\nname: example\nversion: 1.0.0\nsandbox:\n  dashboard_api:\n    - usage.read\n    - memory.list\n---\n';
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skill);
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ example: { version: '1.0.0' } }));
  fs.writeFileSync(path.join(root, 'bin/pm2'), '#!/bin/sh\necho "[]"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: path.join(root, 'bin/pm2') }));
  const run = (entry, ...args) => spawnSync(process.execPath, [new URL(entry, import.meta.url).pathname, ...args], {
    encoding: 'utf8', timeout: 15_000, env: {
      ZYLOS_DIR: root, HOME: root, PM2_HOME: path.join(root, '.pm2'), PATH: path.join(root, 'bin') + ':' + process.env.PATH,
      TZ: 'Asia/Singapore', TMPDIR: root,
    },
  });
  const cli = (...args) => run('../../zylos.js', ...args);
  const save = changes => fs.writeFileSync(file, JSON.stringify({ ...defaultProfile('example'), ...changes }), { mode: 0o600 });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const access = (verb, ...args) => componentAccess(root, 'example', verb, args);
  return { root, cli, run, read, save, file, access, dir, skill };
}

for (const args of [
  ['sandbox', 'enable', 'example'],
  ['sandbox', 'disable', 'example'],
  ['sandbox', 'auto-upgrade', 'example', 'on'],
  ['sandbox', 'auto-upgrade', 'example', 'off'],
  ['sandbox', 'grant', '0000000000000001'],
  ['component', 'access', 'example', 'grant', 'memory.list'],
  ['component', 'access', 'example', 'revoke', 'instance.read'],
]) {
  test('CLI refuses ' + args.join(' ') + ' while Core is upgrading', linux, t => {
    const { root, cli, save, file, dir, skill } = fixture(t);
    const command = args[1];
    save({ enabled: command === 'enable' || command === 'disable', autoUpgrade: args.at(-1) === 'off' });
    if (command === 'grant') {
      const entry = {
        id: args[2], source: 'component:example', action: 'network.connect', target: 'api.example.org',
        reasonCode: 'PERMISSION_DENIED', grantable: true, lastSeen: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(root, 'sandbox/denied.json'), JSON.stringify({ schemaVersion: 1, entries: [entry] }));
    }

    // Keep CLI subprocesses isolated even if a guard is removed.
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.replace('sandbox:', [
      'lifecycle:', '  service:', '    entry: service.js', 'sandbox:',
    ].join('\n')));
    const pm2 = path.join(root, 'bin/pm2');
    const pm2Log = path.join(root, 'pm2-calls');
    fs.writeFileSync(pm2, [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$(dirname "$0")/../pm2-calls"',
      `if [ "$1" = jlist ]; then echo '[{"name":"zylos-example","pm2_env":{"status":"online"}}]'; fi`,
      'if [ "$1" = startOrRestart ]; then exit 1; fi',
      '',
    ].join('\n'), { mode: 0o700 });
    fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: pm2 }));
    fs.mkdirSync(path.join(root, 'pm2'));
    fs.writeFileSync(path.join(root, 'pm2/ecosystem.config.cjs'), '');
    const marker = path.join(root, '.zylos/upgrade/active.json');
    fs.mkdirSync(path.dirname(marker));
    fs.writeFileSync(marker, '{}');
    const before = fs.readFileSync(file);

    const result = cli(...args);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.deepEqual(fs.readFileSync(file), before);
    if (command === 'enable') {
      const output = JSON.parse(result.stdout);
      assert.equal(output.error, 'UPGRADE_IN_PROGRESS');
      assert.equal(output.phase, 'install');
    } else {
      assert.match(result.stderr, /Core upgrade is installing/);
    }
    if (command === 'disable') assert.equal(fs.existsSync(pm2Log), false);
  });
}

test('component access CLI grants across channels, limits a grant, then revokes all saved grants', linux, t => {
  const { cli, read, file } = fixture(t);
  function invoke(...args) {
    const child = cli('component', 'access', 'example', ...args);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  const auto = [{ action: 'usage.read' }];
  assert.deepEqual(invoke('show'), { component: 'example', dashboardApi: [{ action: 'instance.read' }, ...auto], lastUsed: null,
    inferQuota: { effective: { rpm: 30, concurrency: 2 }, source: 'default', requested: null } });
  assert.equal(fs.existsSync(file), false);
  invoke('grant', 'schedules.read', '--yes');
  assert.deepEqual(read().dashboardApi, [{ action: 'instance.read' }, schedule]);
  invoke('grant', 'schedules.read', '--yes', '--own-channel');
  assert.deepEqual(read().dashboardApi, [{ action: 'instance.read' }, own]);
  assert.deepEqual(invoke('revoke', '--all').dashboardApi, auto);
  assert.deepEqual(read().dashboardApi, []);
});

test('show reports the latest successful use by this component', async t => {
  const { root, access } = fixture(t);
  const rows = [
    { component: 'example', time: '2026-01-01T00:00:00Z', status: 200 },
    { component: 'other', time: '2026-01-01T01:00:00Z', status: 200 },
    { component: 'example', time: '2026-01-01T02:00:00Z', status: 403 },
  ];
  fs.writeFileSync(path.join(root, 'sandbox/host-access.log'), rows.map(row => JSON.stringify(row)).join('\n'));
  assert.equal((await access('show')).lastUsed, rows[0].time);
});

test('sensitive grants require confirmation, highly sensitive grants require a separate command', linux, async t => {
  const { access, file, read } = fixture(t);
  for (const args of [['memory.write'], ['schedules.write'], ['groups.read'], ['--all'],
    ['memory.write', '--yes', 'memory.list'], ['--all', '--yes', 'schedules.write'],
    ['terminal.control', '--yes'], ['unknown'], ['memory.list', '--own-channel']]) {
    await assert.rejects(access('grant', ...args));
    assert.equal(fs.existsSync(file), false);
  }
  await access('grant', '--all', '--yes');
  const actions = read().dashboardApi.map(grant => grant.action);
  assert.ok(actions.includes('groups.read'));
  for (const action of ['terminal.control', 'memory.write', 'schedules.write']) assert.ok(!actions.includes(action));
  for (const action of ['memory.write', 'schedules.write']) {
    await access('grant', action, '--yes');
    assert.ok(read().dashboardApi.some(grant => grant.action === action));
    await access('revoke', action);
    assert.ok(!read().dashboardApi.some(grant => grant.action === action));
  }
});

test('saving unrelated grants canonicalizes scope, toggling sandbox switches preserves grants', linux, async t => {
  const { root, access, save, read } = fixture(t);
  save({ dashboardApi: [own, schedule] });
  await access('grant', 'memory.list');
  const grants = [schedule, { action: 'memory.list' }];
  assert.deepEqual(read().dashboardApi, grants);
  for (const changes of [{ enabled: true }, { autoUpgrade: true }, { enabled: false }]) {
    await updateSandboxProfile(root, 'example', changes, {
      ensure: async () => {}, reload: async () => ({ status: 200 }), stopIfIdle: async () => {},
      pm2: { readPm2List: () => [] },
    });
    assert.deepEqual(read().dashboardApi, grants);
    if (changes.enabled) assert.deepEqual((await access('show')).dashboardApi, grants);
  }
});

test('failed uninstall preflight leaves grants untouched', linux, t => {
  const { root, save, read, cli } = fixture(t);
  save({ dashboardApi: [schedule] });
  fs.mkdirSync(path.join(root, 'http'));
  fs.writeFileSync(path.join(root, 'http/Caddyfile'), 'example.org {\n    # BEGIN zylos-component:example\n}\n');
  const result = cli('uninstall', 'example', '--yes', '--json');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Unpaired Caddy route markers/);
  assert.deepEqual(read().dashboardApi, [schedule]);
});

for (const code of ['operation_in_progress', 'UPGRADE_IN_PROGRESS']) {
  test('uninstall --json reports contention and preserves the component: ' + code, linux, t => {
    const { root, cli, save, file, dir } = fixture(t);
    save({ enabled: true });
    const registration = path.join(root, '.zylos/components.json');
    const data = path.join(root, 'components/example/data');
    fs.writeFileSync(data, 'keep');
    if (code === 'operation_in_progress') {
      begin(root, 'example', { kind: 'switch', opId: 'switch-active', initiator: 'cli', phase: 'preparing', request: {} });
    } else {
      const transaction = upgradeTransactionPath(root, 'example');
      fs.mkdirSync(path.dirname(transaction), { mode: 0o700 });
      fs.writeFileSync(transaction, JSON.stringify({ opId: 'upgrade-active', phase: 'draining' }), { mode: 0o600 });
    }
    const files = [registration, file, path.join(dir, 'SKILL.md'), data];
    const before = files.map(entry => fs.readFileSync(entry));

    const result = cli('uninstall', 'example', '--json', '--yes');
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.trim(), 'Expected a JSON failure on stdout');
    const receipt = JSON.parse(result.stdout);
    assert.deepEqual({ ...receipt, message: typeof receipt.message, reply: typeof receipt.reply }, {
      action: 'uninstall', component: 'example', error: code, message: 'string', success: false, reply: 'string',
    });
    assert.deepEqual(files.map(entry => fs.readFileSync(entry)), before);
  });
}

test('uninstall leaves a missing host profile absent for the next install', linux, t => {
  const { cli, file } = fixture(t);
  const result = cli('uninstall', 'example', '--json', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(file), false);
  assert.equal(JSON.parse(result.stdout).steps.some(step => step.action === 'Component profile reset'), false);
});

function sandboxState(root, name = 'example', operation = { phase: 'switched' }) {
  const profile = path.join(root, 'sandbox/profiles/components', name + '.json');
  const profileLock = profile + '.lock';
  const record = path.join(root, 'sandbox/operations', name + '.json');
  const admissionLock = path.join(root, 'sandbox/admission', name + '.lock');
  fs.writeFileSync(profile, JSON.stringify({
    ...defaultProfile(name), enabled: true, autoUpgrade: true, dashboardApi: [schedule],
    hooks: { approved: ['session_start'] }, network: { allowDomains: ['example.org'] },
    env: { allowNames: ['LANG'] }, messaging: { outboundChannels: ['other'] },
  }), { mode: 0o600 });
  for (const file of [profileLock, record, admissionLock]) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, file === record ? JSON.stringify(operation) : '', { mode: 0o600 });
  }
  return { profile, profileLock, record, admissionLock };
}

function uninstall(cli, ...flags) {
  const result = cli('uninstall', 'example', '--json', '--yes', ...flags);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.success, true);
  return output.steps;
}

test('uninstall resets the entire profile and retains locks and the operation record', linux, async t => {
  const { cli, read, root, access } = fixture(t);
  const { profileLock, record, admissionLock } = sandboxState(root);
  const steps = uninstall(cli);
  assert.equal(fs.existsSync(path.join(root, 'components/example')), true);
  assert.deepEqual(read(), { ...defaultProfile('example'), enabled: true, autoUpgrade: true });
  for (const file of [profileLock, record, admissionLock]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(steps.some(step => step.action === 'Sandbox state removed'), false);
  await assert.rejects(access('grant', 'memory.list'), /not installed/);
});

test('uninstall --purge removes component sandbox state and keeps the admission lock and adjacent files', linux, async t => {
  const { cli, root, access } = fixture(t);
  const { profile, profileLock, record, admissionLock } = sandboxState(root);
  const adjacent = sandboxState(root, 'example-x');
  const untouched = Object.entries(adjacent).map(([name, file]) => [name, fs.readFileSync(file)]);
  const steps = uninstall(cli, '--purge');
  assert.equal(fs.existsSync(path.join(root, 'components/example')), false);
  for (const file of [profile, profileLock, record]) assert.equal(fs.existsSync(file), false, file);
  assert.equal(fs.existsSync(admissionLock), true);
  assert.ok(steps.some(step => step.action === 'Sandbox state removed' && step.success === true));
  for (const [name, before] of untouched) assert.deepEqual(fs.readFileSync(adjacent[name]), before);
  await assert.rejects(access('grant', 'memory.list'), /not installed/);
});

test('uninstall --purge removes a malformed sandbox profile and its state', linux, t => {
  const { cli, root } = fixture(t);
  // Failed rollback skips the profile read that can block uninstall during admission for other completed operations.
  const { profile, profileLock, record } = sandboxState(root, 'example', { phase: 'failed', rollback: 'failed' });
  fs.writeFileSync(profile, '{invalid');
  uninstall(cli, '--purge');
  for (const file of [profile, profileLock, record]) assert.equal(fs.existsSync(file), false, file);
});

test('uninstall --purge preserves sandbox state while a component operation is active', linux, t => {
  const { cli, root } = fixture(t);
  const state = sandboxState(root, 'example', {
    phase: 'preparing', opId: 'active-operation', bootId: readBootId(), ownerPid: process.pid,
    ownerPidStartTime: readProcStat(process.pid).startTime,
  });
  const result = cli('uninstall', 'example', '--json', '--yes', '--purge');
  assert.equal(result.status, 1);
  assert.match(result.stderr + result.stdout, /Component operation in progress/);
  for (const file of Object.values(state)) assert.equal(fs.existsSync(file), true, file);
});

test('uninstall --purge continues removing sandbox state after one unlink fails', linux, t => {
  const { cli, root } = fixture(t);
  const { profile, profileLock, record, admissionLock } = sandboxState(root);
  fs.unlinkSync(profileLock);
  fs.mkdirSync(profileLock);
  const steps = uninstall(cli, '--purge');
  assert.equal(fs.existsSync(profile), false);
  assert.equal(fs.statSync(profileLock).isDirectory(), true);
  assert.equal(fs.existsSync(record), false);
  assert.equal(fs.existsSync(admissionLock), true);
  assert.ok(steps.some(step => step.success === false && step.error?.includes(profileLock)));
  assert.ok(steps.some(step => step.action === 'Sandbox state removed' && step.success === true));
});

test('component upgrade retains saved grants', linux, t => {
  const { run, root, save, read, dir, skill } = fixture(t);
  const before = path.join(root, 'old');
  const after = path.join(root, 'next');
  fs.mkdirSync(before);
  fs.mkdirSync(after);
  fs.writeFileSync(path.join(before, 'SKILL.md'), skill);
  fs.writeFileSync(path.join(after, 'SKILL.md'), skill.replace('1.0.0', '2.0.0'));
  saveMergeBaseline(dir, before, generateManifest(before));
  save({ dashboardApi: [schedule] });
  const child = run('../../../test/helpers/run-upgrade-driver.mjs', 'example', after, '2.0.0');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).success, true, child.stdout);
  assert.deepEqual(read().dashboardApi, [schedule]);
});

for (const occupied of [false, true]) {
  test(`switching to Host ${occupied ? 'preserves a conflicting command' : 'rebuilds its command entries'}`, linux, async t => {
    const { root, save, read, dir, skill } = fixture(t);
    const first = path.join(root, 'bin/first-command');
    const second = path.join(root, 'bin/second-command');
    const target = path.join(dir, 'command.js');
    fs.writeFileSync(target, '#!/usr/bin/env node\n');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.replace('sandbox:', [
      'bin:', '  first-command: command.js', '  second-command: command.js', 'sandbox:',
    ].join('\n')));
    save({ enabled: true });
    if (occupied) fs.writeFileSync(second, 'another command');
    const disable = () => updateSandboxProfile(root, 'example', { enabled: false }, {
      needed: async () => false, health: async () => ({ status: 503 }),
      reconcile: async () => {}, stopIfIdle: async () => {}, pm2: { readPm2List: () => [] },
    });
    await disable();
    assert.equal(read().enabled, false);
    assert.match(fs.readFileSync(first, 'utf8'), /exec zylos component exec --declared example -- first-command/);
    if (occupied) {
      assert.equal(fs.readFileSync(second, 'utf8'), 'another command');
    } else {
      assert.match(fs.readFileSync(second, 'utf8'), /exec zylos component exec --declared example -- second-command/);
    }
  });
}

function declareInferenceQuota(dir) {
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---
name: example
sandbox:
  dashboard_api:
    - action: infer.use
      quota: { rpm: 60, concurrency: 2 }
---
`);
}

test('component access requires both quota flags, saves approval and restores the default', linux, async t => {
  const { access, read, dir, file } = fixture(t);
  declareInferenceQuota(dir);
  const quota = { rpm: 60, concurrency: 2 };
  const initial = await access('show');
  assert.deepEqual(initial.inferQuota, { effective: { rpm: 30, concurrency: 2 }, source: 'default', requested: quota });
  assert.ok(initial.dashboardApi.some(grant => grant.action === 'infer.use'));
  assert.deepEqual(initial.dashboardApi.find(grant => grant.action === 'infer.use'), { action: 'infer.use' });

  for (const flags of [
    ['grant', 'infer.use', '--rpm', '60'],
    ['grant', 'infer.use', '--concurrency', '2'],
    ['grant', 'stt.use', '--rpm', '60', '--concurrency', '2'],
    ['grant', 'infer.use', '--rpm', '601', '--concurrency', '2'],
    ['revoke', 'infer.use', '--rpm', '60', '--concurrency', '2'],
  ]) await assert.rejects(access(...flags), /Usage/);
  assert.equal(fs.existsSync(file), false);

  await access('grant', 'infer.use', '--rpm', '60', '--concurrency', '2');
  assert.deepEqual(read().dashboardApi.find(grant => grant.action === 'infer.use'), { action: 'infer.use', quota });
  assert.deepEqual((await access('show')).inferQuota, { effective: quota, source: 'approved', requested: quota });
  await access('grant', '--all', '--yes');
  assert.deepEqual((await access('show')).inferQuota, { effective: quota, source: 'approved', requested: quota });
  await access('grant', 'infer.use');
  assert.deepEqual(read().dashboardApi.find(grant => grant.action === 'infer.use'), { action: 'infer.use' });
  assert.deepEqual((await access('show')).inferQuota, initial.inferQuota);
});

test('install quota hint includes the approval command only when the request exceeds the saved quota', t => {
  const { root, dir, save, read } = fixture(t);
  declareInferenceQuota(dir);
  const requested = { rpm: 60, concurrency: 2 };
  const command = 'zylos component access example grant infer.use --rpm 60 --concurrency 2';
  const hint = () => inferenceQuotaHint(root, 'example', dir);
  assert.deepEqual(hint(), { requested, effective: { rpm: 30, concurrency: 2 }, command });
  save({ dashboardApi: [{ action: 'infer.use', quota: { rpm: 100, concurrency: 1 } }] });
  assert.deepEqual(hint(), { requested, effective: { rpm: 100, concurrency: 1 }, command });
  save({ dashboardApi: [{ action: 'infer.use', quota: requested }] });
  assert.equal(hint(), null);
  assert.deepEqual(read().dashboardApi, [{ action: 'infer.use', quota: requested }]);
});

test('sandbox upgrade-status keeps JSON output and includes quota hints only after upgrade', async t => {
  const { root, dir, save } = fixture(t);
  declareInferenceQuota(dir);
  const messages = t.mock.method(console, 'log', () => {});
  const run = async phase => {
    const status = { status: 200, phase };
    await sandboxCommand(['upgrade-status', 'example'], { root, readUpgradeStatus: async () => status });
    const call = messages.mock.calls.at(-1);
    assert.equal(call.arguments.length, 1);
    return JSON.parse(call.arguments[0]);
  };
  assert.deepEqual(await run('installing'), { status: 200, phase: 'installing' });
  const expected = {
    requested: { rpm: 60, concurrency: 2 },
    effective: { rpm: 30, concurrency: 2 },
    command: 'zylos component access example grant infer.use --rpm 60 --concurrency 2',
  };
  for (const phase of ['upgraded', 'restart_pending']) assert.deepEqual((await run(phase)).inferQuotaHint, expected);
  save({ dashboardApi: [{ action: 'infer.use', quota: expected.requested }] });
  assert.deepEqual(await run('upgraded'), { status: 200, phase: 'upgraded' });
  assert.equal(messages.mock.callCount(), 4);
});

test('sandbox upgrade-status reports command entry errors for an already committed upgrade', async t => {
  const { root } = fixture(t);
  const log = t.mock.method(console, 'log', () => {});
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const commandEntryError = {
    code: 'BIN_ENTRY_UPDATE_FAILED', commands: ['demo-cli'],
    message: 'Could not update demo-cli. Run zylos doctor. The next component operation will rebuild command entries.',
  };
  for (const phase of ['upgraded', 'restart_pending']) {
    process.exitCode = 0;
    const status = { status: 200, phase, commandEntryError };
    await sandboxCommand(['upgrade-status', 'example'], { root, readUpgradeStatus: async () => status });
    assert.equal(process.exitCode, 1);
    assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]), status);
  }
});
