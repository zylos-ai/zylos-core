import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const root = process.env.ZYLOS_DIR;
const calls = [];
let failInstall = false;
let onUpgradeHook;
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
      onUpgradeHook?.();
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

function source(version, { shardNames = [], packageJson = false, component = name, bins = {}, schedules = [] } = {}) {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR, 'source-'));
  const shards = shardNames.map((name, index) => ({ name, order: 60 + index, entry: 'context.mjs' }));
  const lines = [
    '---', 'name: ' + component, 'version: ' + version, 'description: Shard fixture',
    'lifecycle:', '  hooks:', '    post-install: install.mjs', '    post-upgrade: upgrade.mjs',
    '    pre-uninstall: uninstall.mjs',
    ...(Object.keys(bins).length ? ['bin: ' + JSON.stringify(bins)] : []),
    ...(schedules.length ? ['schedules: ' + JSON.stringify(schedules)] : []),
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

for (const [variant, rejectedFlag] of [
  ['unrelated external link'], ['malformed frontmatter'],
  ['external manifest link', '--check'], ['external manifest link', '--yes'],
]) {
  test('Host upgrade with ' + variant + (rejectedFlag ? ' ' + rejectedFlag : ''), async t => {
    const component = 'upgrade-source-' + variant.replaceAll(' ', '-') + (rejectedFlag ?? '');
    const first = source('1.0.0', { component });
    const log = t.mock.method(console, 'log', () => {});
    const syncRuntimeHooks = () => ({});
    fs.mkdirSync(path.dirname(componentsFile), { recursive: true });
    await addComponent([first, '--host', '--json', '--yes'], undefined, { syncRuntimeHooks });

    const directory = fs.mkdtempSync(path.join(process.env.TMPDIR, 'upgrade-source-'));
    const next = path.join(directory, component);
    fs.mkdirSync(next);
    fs.writeFileSync(path.join(next, 'VERSION'), '2.0.0\n');
    const manifest = '---\nname: ' + component + '\n---\n';
    const skill = path.join(next, 'SKILL.md');
    if (variant === 'external manifest link') {
      const linkedSkill = path.join(directory, 'target.md');
      fs.writeFileSync(linkedSkill, manifest);
      fs.symlinkSync(linkedSkill, skill);
    } else {
      fs.writeFileSync(skill, variant === 'malformed frontmatter' ? '---\ndescription: [\n---\n' : manifest);
      if (variant === 'unrelated external link') {
        fs.writeFileSync(path.join(directory, 'notes.md'), 'Outside the package');
        fs.symlinkSync('../notes.md', path.join(next, 'notes.md'));
      }
    }

    async function run(...args) {
      const previousExitCode = process.exitCode;
      try {
        await upgradeComponent([next, '--json', '--skip-eval', ...args], undefined, { syncRuntimeHooks });
        return JSON.parse(log.mock.calls.at(-1).arguments[0]);
      } finally {
        process.exitCode = previousExitCode;
      }
    }

    if (variant === 'external manifest link') {
      const version = () => JSON.parse(fs.readFileSync(componentsFile))[component].version;
      const profile = path.join(root, 'sandbox', 'profiles', 'components', component + '.json');
      fs.mkdirSync(path.dirname(profile), { recursive: true, mode: 0o700 });
      const profileContent = JSON.stringify({ ...defaultProfile(component), enabled: false }) + '\n';
      fs.writeFileSync(profile, profileContent, { mode: 0o600 });
      assert.equal(version(), '1.0.0');
      const rejected = await run(rejectedFlag);
      assert.equal(rejected.error, 'INVALID_SKILL_MD');
      assert.match(rejected.message, /outside the downloaded package/);
      assert.equal(version(), '1.0.0');
      assert.equal(fs.readFileSync(profile, 'utf8'), profileContent);
    } else {
      const preview = await run('--check');
      assert.equal(preview.success, true, preview.message);
      assert.match(preview.approvalDigest, /^[a-f0-9]{64}$/);
      const result = await run('--yes', '--approve', preview.approvalDigest);
      assert.equal(result.success, true, result.message ?? result.error);
      const record = JSON.parse(fs.readFileSync(componentsFile))[component];
      assert.equal(record.version, '2.0.0');
      if (variant === 'malformed frontmatter') assert.deepEqual(record.commandBins, {});
    }
  });
}

for (const flag of ['--yes', '--check']) {
  test('Host upgrade rejects a non-mapping bin in the new source (' + flag + ')', async t => {
    const component = 'invalid-new-bin-' + flag.slice(2);
    const command = component + '-command';
    const bins = { [command]: 'old.mjs' };
    const options = { syncRuntimeHooks: () => ({}) };
    const log = t.mock.method(console, 'log', () => {});
    const previousExitCode = process.exitCode;
    t.after(() => { process.exitCode = previousExitCode; });

    await addComponent([source('1.0.0', { component, bins }), '--yes'], undefined, options);
    const skill = path.join(root, '.claude', 'skills', component, 'SKILL.md');
    const manifest = fs.readFileSync(skill);
    const entry = path.join(root, 'bin', command);
    const entryBefore = fs.readFileSync(entry);
    const next = source('2.0.0', { component, bins: ['x.mjs'] });
    const callCount = calls.length;
    await upgradeComponent([next, '--json', '--skip-eval', flag], undefined, options);

    const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
    assert.equal(result.success, false);
    assert.equal(result.error, 'INVALID_SKILL_MD');
    assert.match(result.message, /bin/);
    const record = JSON.parse(fs.readFileSync(componentsFile))[component];
    assert.equal(record.version, '1.0.0');
    assert.deepEqual(record.commandBins, bins);
    assert.deepEqual(fs.readFileSync(skill), manifest);
    assert.deepEqual(fs.readFileSync(entry), entryBefore);
    assert.ok(!calls.slice(callCount).includes('upgrade.mjs'));
  });
}

for (const valid of [false, true]) {
  test('Host upgrade handles ' + (valid ? 'valid' : 'invalid') + ' bin declarations retained by smart merge', async t => {
    const component = valid ? 'valid-merged-bin' : 'invalid-merged-bin';
    const upstreamCommand = component + '-upstream';
    const bins = { [upstreamCommand]: 'command.mjs' };
    const localBins = valid ? { 'local-merge-command': 'command.mjs' } : ['command.mjs'];
    const options = { syncRuntimeHooks: () => ({}) };
    const log = t.mock.method(console, 'log', () => {});
    const previousExitCode = process.exitCode;
    t.after(() => {
      process.exitCode = previousExitCode;
      onUpgradeHook = undefined;
    });

    const first = source('1.0.0', { component, bins });
    const next = source('2.0.0', { component, bins });
    const manifest = fs.readFileSync(path.join(first, 'SKILL.md'), 'utf8').replace('version: 1.0.0\n', '');
    // Identical upstream manifests let smart merge retain the locally edited one.
    for (const [directory, version] of [[first, '1.0.0'], [next, '2.0.0']]) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), manifest);
      fs.writeFileSync(path.join(directory, 'VERSION'), version + '\n');
    }
    await addComponent([first, '--yes'], undefined, options);
    const installedDir = path.join(root, '.claude', 'skills', component);
    const skill = path.join(installedDir, 'SKILL.md');
    const localManifest = Buffer.from(manifest.replace('bin: ' + JSON.stringify(bins), 'bin: ' + JSON.stringify(localBins)));
    fs.writeFileSync(skill, localManifest);
    if (valid) {
      // The hook adds a declaration while leaving the local command executable.
      // Reading SKILL.md after the hook would register the extra command.
      onUpgradeHook = () => {
        const hookBins = { ...localBins, 'hook-merge-command': 'command.mjs' };
        fs.writeFileSync(skill, manifest.replace('bin: ' + JSON.stringify(bins), 'bin: ' + JSON.stringify(hookBins)));
      };
    }

    const callCount = calls.length;
    await upgradeComponent([next, '--json', '--yes', '--skip-eval'], undefined, options);
    const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
    const record = JSON.parse(fs.readFileSync(componentsFile))[component];
    if (valid) {
      assert.equal(result.success, true, result.message ?? result.error);
      assert.equal(record.version, '2.0.0');
      assert.deepEqual(record.commandBins, localBins);
      assert.equal(Object.hasOwn(result, 'commandBins'), false);
      assert.deepEqual(calls.slice(callCount), ['upgrade.mjs']);
      const bin = path.join(root, 'bin');
      assert.match(fs.readFileSync(path.join(bin, 'local-merge-command'), 'utf8'), /--declared valid-merged-bin -- local-merge-command/);
      assert.equal(fs.existsSync(path.join(bin, upstreamCommand)), false);
      assert.equal(fs.existsSync(path.join(bin, 'hook-merge-command')), false);
    } else {
      assert.equal(result.failedStep, 3);
      assert.equal(result.success, false);
      assert.match(result.error, /bin/);
      assert.equal(result.rollback.performed, true);
      assert.equal(result.rollback.steps.find(step => step.action === 'restore_files')?.success, true);
      assert.equal(fs.readFileSync(path.join(installedDir, 'VERSION'), 'utf8'), '1.0.0\n');
      assert.deepEqual(fs.readFileSync(skill), localManifest);
      assert.equal(record.version, '1.0.0');
      assert.deepEqual(record.commandBins, bins);
      assert.ok(!calls.slice(callCount).includes('upgrade.mjs'));
    }
  });
}

test('Host CLI upgrade adds, removes and changes declared scheduler rows', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const log = t.mock.method(console, 'log', () => {});
  const component = 'schedule-upgrade-fixture';
  const options = { syncRuntimeHooks: () => ({}) };
  const run = 'upgrade-rollup';
  const bins = { [run]: 'rollup.mjs' };
  const read = () => withScheduleDatabase(root, db => db.prepare(`
    SELECT owner_schedule_id AS id, interval_seconds AS seconds, timeout_seconds AS timeout
    FROM tasks WHERE owner_component = ? ORDER BY owner_schedule_id
  `).all(component));
  const oldSource = source('1.0.0', { component, bins, schedules: [
    { id: 'keep', every: '1m', run }, { id: 'remove', every: '1m', run },
  ] });
  await addComponent([oldSource, '--host', '--yes'], undefined, options);
  assert.deepEqual(read(), [{ id: 'keep', seconds: 60, timeout: null }, { id: 'remove', seconds: 60, timeout: null }]);

  const newSource = source('2.0.0', { component, bins, schedules: [
    { id: 'keep', every: '2m', timeout: '1m', run }, { id: 'add', every: '3m', run },
  ] });
  await upgradeComponent([newSource, '--json', '--yes', '--skip-eval'], undefined, options);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(result.success, true, result.message);
  assert.deepEqual(read(), [{ id: 'add', seconds: 180, timeout: null }, { id: 'keep', seconds: 120, timeout: 60 }]);
});

test('Host CLI uninstall removes schedules by component ownership', async t => {
  const { reconcileComponentSchedules, withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const log = t.mock.method(console, 'log', () => {});
  const component = 'schedule-uninstall-fixture';
  const other = 'schedule-other-owner';
  const options = { syncRuntimeHooks: () => ({}) };
  const run = 'uninstall-rollup';
  const componentSource = source('1.0.0', {
    component, bins: { [run]: 'rollup.mjs' }, schedules: [{ id: 'daily', every: '1m', run }],
  });
  await addComponent([componentSource, '--host', '--yes'], undefined, options);
  reconcileComponentSchedules(root, other, [{ id: 'daily', intervalSeconds: 180 }]);
  const read = () => withScheduleDatabase(root, db => db.prepare(
    'SELECT * FROM tasks WHERE owner_component IN (?, ?) ORDER BY owner_component',
  ).all(component, other));
  const before = read();
  assert.equal(before.length, 2);
  const retained = before.find(task => task.owner_component === other);

  await uninstallComponent([component, '--json', '--yes'], options);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(result.success, true, result.message);
  assert.deepEqual(read(), [retained]);
});
