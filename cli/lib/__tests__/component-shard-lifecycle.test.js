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
    spawnSync(file, args) {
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

function source(version, { shardNames = [], packageJson = false } = {}) {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR, 'source-'));
  const shards = shardNames.map((name, index) => ({ name, order: 60 + index, entry: 'context.mjs' }));
  const lines = [
    '---', 'name: ' + name, 'version: ' + version, 'description: Shard fixture',
    'lifecycle:', '  hooks:', '    post-install: install.mjs', '    post-upgrade: upgrade.mjs',
    '    pre-uninstall: uninstall.mjs',
    ...(shards.length ? ['c4:', '  session_start_shards: ' + JSON.stringify(shards)] : []),
    '---', '',
  ];
  fs.writeFileSync(path.join(directory, 'SKILL.md'), lines.join('\n'));
  for (const file of ['context.mjs', 'install.mjs', 'upgrade.mjs', 'uninstall.mjs']) fs.writeFileSync(path.join(directory, file), '');
  if (packageJson) fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version }));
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

  const nextSource = source('2.0.0', { shardNames: names });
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
