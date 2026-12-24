import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { componentAccess } from '../component-access.js';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { updateSandboxProfile } from '../../lib/sandbox/profile-control.js';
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
      assert.equal(JSON.parse(result.stdout).error, 'core_upgrade_in_progress');
    } else {
      assert.match(result.stderr, /Core upgrade is in progress/);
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
  assert.deepEqual(invoke('show'), { component: 'example', dashboardApi: [{ action: 'instance.read' }, ...auto], lastUsed: null });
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

test('uninstall leaves a missing host profile absent for the next install', linux, t => {
  const { cli, file } = fixture(t);
  const result = cli('uninstall', 'example', '--json', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(file), false);
  assert.equal(JSON.parse(result.stdout).steps.some(step => step.action === 'Component profile reset'), false);
});

for (const purge of [true, false]) {
  test('uninstall resets the entire profile while preserving switches, purge=' + purge, linux, async t => {
    const { cli, save, read, root, access } = fixture(t);
    save({
      enabled: true, autoUpgrade: true, dashboardApi: [schedule], hooks: { approved: ['session_start'] },
      network: { allowDomains: ['example.org'] }, env: { allowNames: ['LANG'] }, messaging: { outboundChannels: ['other'] },
    });
    const result = cli('uninstall', 'example', '--json', '--yes', ...(purge ? ['--purge'] : []));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).success, true);
    assert.equal(fs.existsSync(path.join(root, 'components/example')), !purge);
    assert.deepEqual(read(), { ...defaultProfile('example'), enabled: true, autoUpgrade: true });
    await assert.rejects(access('grant', 'memory.list'), /not installed/);
  });
}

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
  test(`switching to Host ${occupied ? 'preserves a conflicting command and rolls back' : 'restores its owned commands'}`, linux, async t => {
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
    const registry = () => JSON.parse(fs.readFileSync(path.join(root, '.zylos/components.json')));
    if (occupied) {
      await assert.rejects(disable(), { code: 'bin_conflict' });
      assert.equal(read().enabled, true);
      assert.equal(fs.lstatSync(first, { throwIfNoEntry: false }), undefined);
      assert.equal(fs.readFileSync(second, 'utf8'), 'another command');
      assert.equal(registry().example.bin, undefined);
    } else {
      await disable();
      assert.equal(read().enabled, false);
      assert.equal(fs.readlinkSync(first), target);
      assert.equal(fs.readlinkSync(second), target);
      assert.deepEqual(registry().example.bin, { 'first-command': first, 'second-command': second });
    }
  });
}
