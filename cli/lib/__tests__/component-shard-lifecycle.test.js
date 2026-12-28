import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';

const root = process.env.ZYLOS_DIR;
const calls = [];
let failInstall = false;
mock.module('node:child_process', {
  namedExports: {
    ...childProcess,
    execFileSync(file, args, options) {
      const command = path.basename(file);
      if (command === 'flock') return childProcess.execFileSync(file, args, options);
      if (command === 'pm2') {
        if (args[0] === 'jlist') return '[]';
        throw new Error('Fixture has no running services');
      }
      if (command === 'npm' && failInstall) throw new Error('Fixture dependency installation failed');
      if (command === 'npm') return '';
      if (file === process.execPath && ['install.mjs', 'upgrade.mjs', 'uninstall.mjs'].includes(path.basename(args[0]))) {
        calls.push(path.basename(args[0]));
        return '';
      }
      throw new Error('Unexpected fixture subprocess: ' + command);
    },
    spawnSync(file, args, options) {
      if (path.basename(file) === 'flock') return childProcess.spawnSync(file, args, options);
      assert.equal(file, process.execPath);
      assert.equal(path.basename(args[0]), 'upgrade.mjs');
      calls.push('upgrade.mjs');
      return { status: 0, stdout: '', stderr: '' };
    },
  },
});

const probe = new URL('../sandbox/probe.js', import.meta.url).href;
mock.module(probe, { namedExports: {
  ...await import(probe),
  probeSandboxSupport: () => ({ ok: false, code: 'BWRAP_NOT_FOUND' }),
} });

const { componentShareDirectory } = await import('../sandbox/share.js');
const { addComponent } = await import('../../commands/add.js');
const { upgradeComponent, uninstallComponent } = await import('../../commands/component.js');
const { desiredClaudeHooks, syncHooks } = await import('../runtime/claude/hooks.js');
const { codexHooksPath, installCoreCodexHook } = await import('../runtime/codex/hooks.js');
const { componentShardHook, loadComponentShardDeclarations } = await import('../../../skills/activity-monitor/scripts/shard-registry.js');
const { emitComponentHook } = await import('../../../skills/activity-monitor/scripts/component-session-start.js');
const { approveComponentHook, describeComponentHook } = await import('../component-hook-approvals.js');

const name = 'shard-fixture';
const installed = path.join(root, '.claude', 'skills', name);
const componentsFile = path.join(root, '.zylos', 'components.json');
const names = ['market-template-1', 'market-template-2', 'market-template-3', 'market-template-4'];

function source(version, { shardNames = [], packageJson = false, component = name, bins = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR, 'source-'));
  const shards = shardNames.map((name, index) => ({ name, order: 60 + index, entry: 'context.mjs' }));
  const lines = [
    '---', 'name: ' + component, 'version: ' + version, 'description: Shard fixture',
    'lifecycle:', '  hooks:', '    post-install: install.mjs', '    post-upgrade: upgrade.mjs',
    '    pre-uninstall: uninstall.mjs',
    ...(Object.keys(bins).length ? ['bin: ' + JSON.stringify(bins)] : []),
    ...(shards.length ? ['c4:', '  session_start_shards: ' + JSON.stringify(shards)] : []),
    '---', '',
  ];
  fs.writeFileSync(path.join(directory, 'SKILL.md'), lines.join('\n'));
  for (const file of ['context.mjs', 'install.mjs', 'upgrade.mjs', 'uninstall.mjs']) fs.writeFileSync(path.join(directory, file), '');
  for (const file of new Set(Object.values(bins))) fs.writeFileSync(path.join(directory, file), '#!/usr/bin/env node\n');
  if (packageJson) fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: component, version }));
  return directory;
}

function installedVersion() {
  return JSON.parse(fs.readFileSync(componentsFile))[name]?.version;
}

test('add, plain upgrade, rollback and remove sync the installed shard chain after lifecycle work', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const userHook = { type: 'command', command: 'node user-hook.js', timeout: 5 };
  const settings = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [userHook] }] } };
  fs.mkdirSync(path.dirname(componentsFile), { recursive: true });
  fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
  fs.writeFileSync(codexHooksPath(root), JSON.stringify(settings));
  fs.writeFileSync(componentsFile, '{}');
  let syncCount = 0;
  function syncRuntimeHooks({ zylosDir }) {
    assert.equal(zylosDir, root);
    syncCount++;
    const desiredHooks = desiredClaudeHooks({ zylosDir, existsSync: () => true });
    syncHooks(settings, {}, { zylosDir, desiredHooks, log: () => {} });
    installCoreCodexHook({ zylosDir });
    calls.push('sync');
    return {};
  }
  function assertCommands(expected) {
    for (const config of [settings, JSON.parse(fs.readFileSync(codexHooksPath(root)))]) {
      const hooks = config.hooks.SessionStart.flatMap(group => group.hooks);
      assert.ok(hooks.some(hook => hook.command === userHook.command));
      const managedNames = hooks.map(hook => hook.command?.match(/--shard (market-template-\d+)$/)?.[1]).filter(Boolean);
      assert.deepEqual([...new Set(managedNames)].sort(), expected);
    }
  }
  const firstSource = source('1.0.0');
  await addComponent([firstSource, '--yes'], undefined, { syncRuntimeHooks });
  assert.equal(installedVersion(), '1.0.0');
  assert.deepEqual(calls, ['install.mjs', 'sync']);
  assertCommands([]);

  const legacyDirectory = path.join(root, '.zylos', 'shards.d');
  fs.mkdirSync(legacyDirectory);
  for (const [index, shard] of names.entries()) {
    fs.writeFileSync(path.join(legacyDirectory, shard + '.json'), JSON.stringify({
      name: shard, order: 60 + index, emitter: 'skills/' + name + '/context.mjs',
    }));
  }
  const declarations = () => loadComponentShardDeclarations({ zylosDir: root }).declarations;
  async function assertEmits() {
    for (const group of ['origin', 'telegram:unrelated-room']) {
      for (const shard of declarations()) {
        assert.equal(await emitComponentHook(root, componentShardHook(shard, root), {}, {
          env: { ZYLOS_SESSION_GROUP: group },
          run: async () => ({ exitCode: 0, stdout: '{"version":1,"text":"Fixture template"}' }),
        }), 'Fixture template');
      }
    }
  }
  assert.equal(declarations().length, 4);
  await assertEmits();

  const nextSource = source('2.0.0', { shardNames: names, bins: { 'retained-command': 'current.mjs' } });
  await upgradeComponent([nextSource, '--json', '--yes', '--skip-eval'], undefined, { syncRuntimeHooks });
  const upgraded = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(upgraded.success, true, upgraded.message);
  assert.equal(upgraded.sessionShardsSync.success, true);
  assert.deepEqual(calls.slice(-2), ['upgrade.mjs', 'sync']);
  assert.equal(installedVersion(), '2.0.0');
  assert.deepEqual(fs.readdirSync(legacyDirectory), []);
  assert.equal(declarations().length, 4);
  assert.ok(declarations().every(shard => shard.hook.shard));
  assertCommands(names);
  await assertEmits();

  const restoredShard = names[0];
  const legacyFile = path.join(legacyDirectory, restoredShard + '.json');
  const legacyContents = JSON.stringify({ name: restoredShard, order: 60, emitter: 'skills/' + name + '/context.mjs' });
  fs.writeFileSync(legacyFile, legacyContents);
  const entry = path.join(root, 'bin/retained-command');
  fs.unlinkSync(entry);
  const brokenSource = source('3.0.0', { packageJson: true });
  const previousExitCode = process.exitCode;
  try {
    failInstall = true;
    await upgradeComponent([brokenSource, '--json', '--yes', '--skip-eval'], undefined, { syncRuntimeHooks });
  } finally {
    failInstall = false;
    process.exitCode = previousExitCode;
  }
  const broken = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(broken.success, false);
  assert.equal(broken.rollback?.performed, true);
  assert.match(fs.readFileSync(entry, 'utf8'), /--declared shard-fixture -- retained-command/);
  assert.equal(broken.sessionShardsSync.success, true);
  assert.match(fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8'), /version: 2\.0\.0/);
  assert.ok(fs.existsSync(legacyFile), 'rollback must preserve the legacy declaration for ' + restoredShard);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyContents);
  assertCommands(names);

  const declaration = componentShardHook(declarations()[0], root);
  approveComponentHook(root, declaration, describeComponentHook(declaration).digest, 'all');
  const approvalsDir = path.join(root, 'sandbox', 'hook-approvals');
  assert.equal(fs.readdirSync(approvalsDir).length, 1);
  const sharedFile = path.join(componentShareDirectory(root, name), 'retain.txt');
  fs.writeFileSync(sharedFile, 'keep');
  await uninstallComponent([name, '--json', '--yes', '--purge'], { syncRuntimeHooks });
  assert.equal(fs.readFileSync(sharedFile, 'utf8'), 'keep');
  const removed = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(removed.success, true);
  assert.equal(removed.sessionShardsSync.success, true);
  assert.deepEqual(calls.slice(-2), ['uninstall.mjs', 'sync']);
  assert.equal(installedVersion(), undefined);
  assert.deepEqual(declarations(), []);
  assert.deepEqual(fs.readdirSync(approvalsDir), []);
  assertCommands([]);
  assert.equal(syncCount, 4);

  await addComponent([nextSource, '--json', '--yes'], undefined, { syncRuntimeHooks });
  const installedFromJson = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(installedFromJson.success, true);
  assert.equal(installedFromJson.sessionShardsSync.success, true);
  assert.equal(syncCount, 5);
  assertCommands(names);
});

test('Host CLI upgrade removes the generated entry for a command dropped by the new version', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const component = 'bin-upgrade-fixture';
  const options = { syncRuntimeHooks: () => ({}) };
  const oldSource = source('1.0.0', { component, bins: { 'old-command': 'old.mjs' } });
  await addComponent([oldSource, '--yes'], undefined, options);
  const entry = path.join(root, 'bin', 'old-command');
  const target = path.join(root, '.claude', 'skills', component, 'old.mjs');
  assert.equal(fs.lstatSync(entry).isFile(), true);
  assert.ok(fs.statSync(target).isFile());

  const newSource = source('2.0.0', { component });
  await upgradeComponent([newSource, '--json', '--yes', '--skip-eval'], undefined, options);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(result.success, true, result.message);
  assert.equal(JSON.parse(fs.readFileSync(componentsFile))[component].version, '2.0.0');
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined);
});

test('Host CLI uninstall removes dropped commands and keeps the remaining shared provider', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const component = 'bin-uninstall-fixture';
  const owner = 'bin-shared-owner';
  const options = { syncRuntimeHooks: () => ({}) };
  const sharedBins = { 'shared-command': 'shared.mjs', 'dangling-command': 'dangling.mjs' };
  const first = source('1.0.0', { component, bins: { ...sharedBins, 'own-command': 'own.mjs' } });
  const second = source('1.0.0', { component: owner, bins: sharedBins });
  await addComponent([first, '--yes'], undefined, options);
  await addComponent([second, '--yes'], undefined, options);

  const ownEntry = path.join(root, 'bin', 'own-command');
  const sharedEntry = path.join(root, 'bin', 'shared-command');
  const danglingEntry = path.join(root, 'bin', 'dangling-command');
  const ownerDir = path.join(root, '.claude', 'skills', owner);
  const danglingTarget = path.join(ownerDir, 'dangling.mjs');
  assert.equal(fs.lstatSync(ownEntry).isFile(), true);
  const sharedBefore = fs.readFileSync(sharedEntry, 'utf8');
  assert.ok(sharedBefore.includes(component) && sharedBefore.includes(owner));
  assert.equal(fs.lstatSync(danglingEntry).isFile(), true);
  fs.unlinkSync(danglingTarget);

  await uninstallComponent([component, '--json', '--yes', '--purge'], options);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(result.success, true, result.message);
  const registered = JSON.parse(fs.readFileSync(componentsFile));
  assert.equal(registered[component], undefined);
  assert.deepEqual(registered[owner].commandBins, sharedBins);
  assert.equal(fs.lstatSync(ownEntry, { throwIfNoEntry: false }), undefined);
  const sharedAfter = fs.readFileSync(sharedEntry, 'utf8');
  assert.ok(sharedAfter.includes(owner));
  assert.ok(!sharedAfter.includes(component));
  assert.equal(fs.lstatSync(danglingEntry, { throwIfNoEntry: false }), undefined);
});

test('Host upgrade and uninstall report entry write failures after committing registration', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const component = 'entry-write-fixture';
  const other = 'entry-write-other';
  const options = { syncRuntimeHooks: () => ({}) };
  await addComponent([source('1.0.0', { component }), '--yes'], undefined, options);
  await addComponent([source('1.0.0', { component: other, bins: { 'remaining-command': 'other.mjs' } }), '--yes'], undefined, options);
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  const next = source('2.0.0', { component, bins: { 'new-command': 'new.mjs' } });
  const bin = path.join(root, 'bin');
  fs.unlinkSync(path.join(bin, 'remaining-command'));
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.dirname(to) === bin) throw Object.assign(new Error('entry write failed'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  for (const [action, invoke] of [
    ['upgrade', () => upgradeComponent([next, '--json', '--yes', '--skip-eval'], undefined, options)],
    ['uninstall', () => uninstallComponent([component, '--json', '--yes'], options)],
  ]) {
    process.exitCode = 0;
    await invoke();
    const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
    assert.equal(process.exitCode, 1);
    assert.equal(result.success, false);
    assert.equal(result.componentCommitted, true);
    assert.equal(result.code, 'BIN_ENTRY_UPDATE_FAILED');
    assert.match(result.error, /remaining-command/);
    if (action === 'uninstall') {
      assert.match(result.reply, /uninstalled with command entry errors.*zylos doctor/);
    }
    const registration = JSON.parse(fs.readFileSync(componentsFile, 'utf8'));
    assert.equal(registration[component]?.version, action === 'upgrade' ? '2.0.0' : undefined);
    assert.equal(registration[other].version, '1.0.0');
  }
});
