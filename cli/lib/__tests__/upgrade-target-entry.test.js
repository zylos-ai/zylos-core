import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { inspectUpgradeSource, runUpgradeEntry, installUpgradeTarget } from '../upgrade-entry.js';
import { readBootId, readProcStat } from '../sandbox/run-record.js';

function fixture(t, version = '0.9.3') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-target-entry-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const prefix=path.join(root,'prefix');
  const input = {schemaVersion:1, fromVersion:version, installedRoot:path.join(prefix, 'lib/node_modules/zylos'), tempDir:path.join(root, 'target'), zylosDir:path.join(root, 'deployment')};
  for (const [directory, packageVersion] of [[input.installedRoot, version], [input.tempDir, '1.0.0']]) {
    fs.mkdirSync(directory, {recursive:true});
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({type:'module', name:'zylos', version:packageVersion}));
  }
  fs.mkdirSync(path.join(prefix,'bin'),{recursive:true});
  fs.mkdirSync(input.zylosDir);
  return input;
}

function pipeline(input, failAt) {
  const calls = [];
  const npmCli = path.join(input.tempDir, 'npm-cli.js');
  fs.writeFileSync(npmCli, `process.stdout.write(${JSON.stringify(path.dirname(input.installedRoot))});`);
  const ctx = {coreDir:input.installedRoot, tempDir:input.tempDir, zylosDir:input.zylosDir, skillsDir:path.join(input.zylosDir, '.claude/skills')};
  const step = name => () => {calls.push(name); if (name === failAt) throw Error(name);};
  const deps = {maintenance:{discover:() => ({candidates:[], diagnostics:[], marker:null})},
    inspect:() => ctx, resolveNpm:() => npmCli,
    begin(context) {calls.push('begin'); context.transactionDir = '/fixture/transaction'; context.upgradeProtected = true;},
    savePackage:step('savePackage'), saveCode:step('saveCode'), prepare:step('prepare'), install:step('install'),
    finalize:() => {calls.push('finalize'); return {success:true};},
    recover:() => {calls.push('recover'); return {attempted:true, completed:true};}};
  ctx.releaseControl = step('release');
  return {calls, deps};
}

test('source inspection checks snapshot safety in both modes and preflights live databases only for migrations', t => {
  const input = fixture(t);
  const backupRoot = path.join(input.zylosDir, '.backup');
  fs.mkdirSync(backupRoot);
  const outside = path.join(path.dirname(input.zylosDir), 'other');
  fs.mkdirSync(outside);
  const snapshotRoot = path.join(backupRoot, 'db');
  fs.symlinkSync(outside, snapshotRoot, 'dir');

  let needsMigration = false;
  let preflights = 0;
  const deps = {
    maintenance: {validateSupportedGlobalLayout() {}},
    probe: () => ({databases: [{}, {}], needsMigration}),
    preflight: () => {preflights += 1;},
  };
  assert.throws(() => inspectUpgradeSource(input, deps), /Unsafe database snapshot destination/);
  assert.equal(preflights, 0);
  fs.unlinkSync(snapshotRoot);
  fs.mkdirSync(snapshotRoot);

  assert.equal(inspectUpgradeSource(input, deps).databaseMode, 'unchanged');
  assert.equal(preflights, 0);
  needsMigration = true;
  assert.equal(inspectUpgradeSource(input, deps).databaseMode, 'migrate');
  assert.equal(preflights, 1);
});

test('source inspection applies the migration space requirement from the version probe', t => {
  const input = fixture(t);
  const database = path.join(input.zylosDir, 'comm-bridge', 'c4.db');
  fs.mkdirSync(path.dirname(database));
  fs.writeFileSync(database, Buffer.alloc(16));
  const reserve = 64n * 1024n * 1024n;
  const available = reserve + 22n;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: available, bsize: 1n }));

  let needsMigration = false;
  const deps = {
    maintenance: {validateSupportedGlobalLayout() {}},
    probe: () => ({databases: [{}, {}], needsMigration}),
    preflight: () => assert.fail('Insufficient space must stop inspection before the migration preflight'),
  };

  assert.equal(inspectUpgradeSource(input, deps).databaseMode, 'unchanged');
  needsMigration = true;
  assert.throws(
    () => inspectUpgradeSource(input, deps),
    new RegExp(`Insufficient database snapshot space: required ${reserve + 24n} bytes, available ${available} bytes`),
  );
});

test('protected entry saves original package before code, stops, snapshot and installation', async t => {
  const input = fixture(t), f = pipeline(input);
  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, true);
  assert.deepEqual(f.calls, ['begin', 'savePackage', 'saveCode', 'prepare', 'install', 'finalize', 'release']);
});

for (const failure of ['savePackage', 'saveCode', 'prepare', 'install']) test(`entry compensates ${failure} failure and never finalizes`, async t => {
  const input = fixture(t), f = pipeline(input, failure);
  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, false);
  assert.equal(result.rollback.completed, true);
  assert.equal(f.calls.includes('finalize'), false);
  assert.equal(f.calls.at(-1), 'recover');
});

test('entry refuses ambiguous prior transactions without inspecting, installing, or recovering them', async t => {
  const input = fixture(t), f = pipeline(input);
  f.deps.maintenance.discover = () => ({candidates:[], diagnostics:['untrusted'], marker:null});
  f.deps.inspect = () => assert.fail('prechecks must not run');
  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.code, 'UPGRADE_RECOVERY_REQUIRED');
  assert.match(result.next,/zylos recovery status.*zylos recovery resume/);
  assert.equal(result.recovery_required,true);
  assert.deepEqual(result.persisted,[]);
  assert.deepEqual(f.calls, []);
});

function writeSandboxEntry(input, directory, filename, data = {}) {
  const dir = path.join(input.zylosDir, 'sandbox', directory);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), typeof data === 'string' ? data : JSON.stringify(data));
}

function liveOperationOwner() {
  return {
    bootId: readBootId(),
    ownerPid: process.pid,
    ownerPidStartTime: readProcStat(process.pid).startTime,
  };
}

test('entry refuses recent pending and running switches before opening a transaction', async t => {
  const input = fixture(t), f = pipeline(input);
  const owner = { ...liveOperationOwner(), startedAt: new Date().toISOString() };
  writeSandboxEntry(input, 'operations', 'demo-pending.json', { ...owner, phase: 'pending' });
  writeSandboxEntry(input, 'operations', 'demo-running.json', { ...owner, phase: 'installing' });

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.code, 'COMPONENT_OPERATION_IN_PROGRESS');
  assert.match(result.error, /demo-pending/);
  assert.match(result.error, /demo-running.*sandbox mode switch in progress/);
  assert.match(result.next, /wait for the mode switch/i);
  assert.doesNotMatch(result.next, /gateway/i);
  assert.deepEqual(f.calls, []);
  assert.equal(result.rollback.performed, false);
});

const upgradeBlockers = [
  {
    title: 'a restart pending with a recorded first failure time',
    files: { 'demo-component.restart': { restartService: 'zylos-demo', restartFailedAt: 1_000 } },
    reason: /service restart pending after a sandbox upgrade/,
    next: /10 minutes.*pm2 logs zylos-demo/,
  },
  {
    title: 'a restart pending without a first failure time',
    files: { 'demo-component.restart': { restartService: 'zylos-demo' } },
    reason: /service restart pending after a sandbox upgrade/,
    next: /Check owner alerts.*pm2 logs zylos-demo/,
    unexpected: /10 minutes|stop retrying/,
  },
  {
    title: 'a restart pending with a string first failure time',
    files: { 'demo-component.restart': { restartService: 'zylos-demo', restartFailedAt: '1000' } },
    reason: /service restart pending after a sandbox upgrade/,
    next: /Check owner alerts.*pm2 logs zylos-demo/,
    unexpected: /10 minutes|stop retrying/,
  },
  {
    title: 'an upgrade transaction',
    files: { 'demo-component.json': { phase: 'probing' } },
    reason: /sandbox upgrade in progress, phase probing/,
    next: /gateway will complete or roll back the upgrade automatically/,
  },
  {
    title: 'an unreadable upgrade transaction',
    files: { 'demo-component.json': '{' },
    reason: /sandbox upgrade record unreadable/,
    next: /pm2 logs sandbox-gateway/,
  },
  {
    title: 'an upgrade transaction and a restart receipt',
    files: {
      'demo-component.json': { phase: 'publishing' },
      'demo-component.restart': { restartService: 'zylos-demo' },
    },
    reason: /sandbox upgrade in progress, phase publishing/,
    next: /gateway will complete or roll back/,
    unexpected: /restart pending|pm2 logs zylos-demo/,
  },
  {
    title: 'cleanup pending',
    files: { 'demo-component.restart': { restartService: null } },
    reason: /sandbox upgrade cleanup pending/,
    next: /gateway will retry cleanup/,
    unexpected: /service restart|pm2 logs zylos-demo/,
  },
  {
    title: 'an unreadable restart receipt',
    files: { 'demo-component.restart': '{' },
    reason: /sandbox restart record unreadable/,
    next: /pm2 logs sandbox-gateway/,
  },
  {
    title: 'a rollback notice ready to send',
    files: { 'demo-component.restart': { restartService: 'zylos-demo', rollbackNotice: 'ready' } },
    reason: /rollback notice pending/,
    next: /rollback is complete.*retry the owner notice/i,
    unexpected: /service restart|pm2 logs zylos-demo/,
  },
];

for (const { title, files, reason, next, unexpected } of upgradeBlockers) {
  test('entry refuses a component with ' + title, async t => {
    const input = fixture(t), f = pipeline(input);
    for (const [file, record] of Object.entries(files)) {
      writeSandboxEntry(input, 'upgrades', file, record);
    }
    const result = await runUpgradeEntry(input, f.deps);
    assert.equal(result.code, 'COMPONENT_OPERATION_IN_PROGRESS');
    assert.match(result.error, /demo-component/);
    assert.match(result.error, reason);
    assert.match(result.next, next);
    if (unexpected) assert.doesNotMatch(result.error + ' ' + result.next, unexpected);
    assert.deepEqual(f.calls, []);
    assert.equal(result.rollback.performed, false);
  });
}

test('entry ignores interrupted operations and previous-profile snapshots', async t => {
  const input = fixture(t), f = pipeline(input);
  writeSandboxEntry(input, 'operations', 'interrupted.json', { phase: 'preparing', bootId: 'previous-boot' });
  writeSandboxEntry(input, 'upgrades', 'demo.prev-profile.json');

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, true);
  assert.equal(f.calls[0], 'begin');
});

test('entry reaches begin when finished operations still have a live owner', async t => {
  const input = fixture(t), f = pipeline(input);
  const owner = liveOperationOwner();
  for (const phase of ['switched', 'restart_pending', 'failed']) {
    writeSandboxEntry(input, 'operations', `demo-${phase}.json`, { ...owner, phase });
  }

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, true, result.error);
  assert.equal(f.calls[0], 'begin');
});

test('entry reaches begin when an expired pending operation still has a live owner', async t => {
  const input = fixture(t), f = pipeline(input);
  writeSandboxEntry(input, 'operations', 'expired.json', {
    ...liveOperationOwner(), phase: 'pending', startedAt: new Date(0).toISOString(),
  });

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, true, result.error);
  assert.equal(f.calls[0], 'begin');
});

test('entry reaches begin when an ended operation has an invalid profile', async t => {
  const input = fixture(t), f = pipeline(input);
  const name = 'finished';
  writeSandboxEntry(input, 'operations', name + '.json', { phase: 'failed' });
  const profiles = path.join(input.zylosDir, 'sandbox/profiles/components');
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profiles, name + '.json'), '{', { mode: 0o600 });

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.success, true);
  assert.equal(f.calls[0], 'begin');
});

test('entry refuses to upgrade when a component operation record is unreadable', async t => {
  const input = fixture(t), f = pipeline(input);
  writeSandboxEntry(input, 'operations', 'broken-record.json', '{');

  const result = await runUpgradeEntry(input, f.deps);
  assert.equal(result.code, 'COMPONENT_OPERATION_IN_PROGRESS');
  assert.match(result.error, /broken-record.*record unreadable/);
  assert.deepEqual(f.calls, []);
  assert.equal(result.rollback.performed, false);
});

test('downloaded executable redacts paths from its main-block failure', t => {
  const privatePath=path.join(fixture(t).zylosDir,'private-handoff.json');
  const child=spawnSync(process.execPath,[path.resolve('cli/lib/upgrade-entry.js')],{input:privatePath,encoding:'utf8'});
  assert.equal(child.status,1,child.stderr);
  const result=JSON.parse(child.stdout);
  assert.equal(result.code,'INVALID_UPGRADE_HANDOFF');
  assert.deepEqual(result.persisted,[]);
  assert.doesNotMatch(result.error,new RegExp(privatePath.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.match(result.error,/<path>/);
  assert.doesNotMatch(result.error,/\n| at /);
});


test('target packing precedes installation intent and rejects unsafe npm archive filenames', t => {
  const input = fixture(t);
  const ctx = {...input, journal:{}, maintenance:{update(_dir,journal,changes){Object.assign(journal,changes);}},
    protectedNpmCli:'/fixture/npm-cli.js'};
  const calls = [];
  const deps = {runInstaller(context, options) {calls.push(options.stage); return JSON.stringify([{filename:'target.tgz'}]);}, markInstallationIntent() {calls.push('intent');}};
  installUpgradeTarget(ctx, deps);
  assert.deepEqual(calls, ['pack-target', 'intent', 'install']);
  calls.length = 0;
  deps.runInstaller = () => JSON.stringify([{filename:'../escape.tgz'}]);
  assert.throws(() => installUpgradeTarget(ctx, deps), /Invalid target npm pack/);
  assert.deepEqual(calls, []);
});

function copyTargetModules(input) {
  const source = path.resolve('.');
  for (const relative of ['cli/lib', 'skills/activity-monitor/scripts', 'skills/comm-bridge/scripts', 'skills/dashboard/public/js/wb']) {
    fs.cpSync(path.join(source, relative), path.join(input.tempDir, relative), {recursive:true,
      filter:file => !file.split(path.sep).includes('__tests__') && !file.split(path.sep).includes('node_modules')});
  }
}

test('downloaded executable rejects unsupported source without target node_modules', t => {
  const input = fixture(t, '0.9.2');
  copyTargetModules(input);
  assert.equal(fs.existsSync(path.join(input.tempDir, 'node_modules')), false);
  const child = spawnSync(process.execPath, [path.join(input.tempDir, 'cli/lib/upgrade-entry.js')], {input:JSON.stringify(input), encoding:'utf8', timeout:10000});
  assert.equal(child.status, 1, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.code, 'UPGRADE_SOURCE_TOO_OLD');
  assert.equal(fs.existsSync(path.join(input.zylosDir, '.backup')), false);
});

test('downloaded profile storage loads without dependencies and refuses credential validation', t => {
  const input = fixture(t);
  copyTargetModules(input);
  assert.equal(fs.existsSync(path.join(input.tempDir, 'node_modules')), false);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import os from 'node:os';
    import path from 'node:path';
    import { validateMountPath } from './cli/lib/sandbox/profile-storage.js';

    assert.throws(() => validateMountPath(path.join(os.homedir(), '.claude'), { root: process.argv[1] }),
      { code: 'ERR_MODULE_NOT_FOUND', message: /dotenv/ });
  `, input.zylosDir], { cwd: input.tempDir, encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
});
