import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { componentAccess, inferenceQuotaHint } from '../component-access.js';
import { sandboxCommand } from '../sandbox.js';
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
  const save = changes => fs.writeFileSync(file, JSON.stringify({ ...defaultProfile('example'), ...changes }));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const access = (verb, ...args) => componentAccess(root, 'example', verb, args);
  return { root, cli, run, read, save, file, access, dir, skill };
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
