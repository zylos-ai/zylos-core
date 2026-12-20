import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertIsolatedTestHome } from '../test-home-guard.js';
import { writePaneProcess } from '../runtime/pane-process.js';
import { readProcessStart } from '../../../skills/activity-monitor/scripts/claude-pid.js';
import { buildChain } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { hookTimeoutSeconds, shardBackstopMs } from '../../../skills/activity-monitor/scripts/startup-clock.js';

const {
  desiredClaudeHooks,
  persistInstalledSettingsAndSyncCoupledThreshold,
  syncHooks,
  syncTemplateSetting,
} = await import('../runtime/claude/hooks.js');
const { hookScriptBaseKey, extractShardArg } = await import('../hook-utils.js');
const {
  syncCodexConfig, codexHooksPath, installCoreCodexHook,
  renderCodexGlobalConfig,
  renderCodexProjectConfig,
} = await import('../runtime/codex/hooks.js');
const { activateFreshSplitInstructions, instructionPaths } = await import('../runtime/instruction-builder.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INIT_MODULE_PATH = path.join(__dirname, '..', '..', 'commands', 'init.js');

function fixtureZylosDir() {
  assertIsolatedTestHome();
  return path.resolve(process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'));
}

const CORE_SHARD_SEQUENCE = [
  'identity',
  'references',
  'custom',
  'component-hooks',
  'c4-conversations',
  'onboarding',
  'fg',
  'start-prompt',
];

describe('desiredClaudeHooks', () => {

  it('fresh init deploy syncs exactly one assembler hook for startup, clear, and compact', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-init-hooks-'));
    const zylosDir = path.join(homeDir, 'zylos');
    fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(zylosDir, '.zylos', 'config.json'), JSON.stringify({ runtime: 'claude' }));
    const controlPath = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-control.js');
    const restartLog = path.join(homeDir, 'restart.jsonl');
    fs.mkdirSync(path.dirname(controlPath), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(controlPath), 'package.json'), '{"type":"module"}');
    fs.writeFileSync(controlPath, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(restartLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`);
    execFileSync(process.execPath, [
      '--input-type=module',
      '--eval',
      `import { deployTemplates } from ${JSON.stringify(INIT_MODULE_PATH)}; await deployTemplates({ freshInstall: true });`,
    ], {
      stdio: 'pipe',
      env: { ...process.env, HOME: homeDir, ZYLOS_DIR: zylosDir },
    });
    const settings = JSON.parse(fs.readFileSync(path.join(zylosDir, '.claude', 'settings.json'), 'utf8'));
    for (const matcher of ['startup', 'clear', 'compact']) {
      const groups = settings.hooks.SessionStart.filter(group => group.matcher === matcher);
      assert.equal(groups.length, 1);
      assert.equal(groups[0].hooks.filter(hook => hook.command.includes('assembler.mjs')).length, 1);
    }
    assert.equal(fs.existsSync(restartLog), false, 'fresh init must never enqueue a restart');
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('the real clear hook rebuilds changed user instructions in a sandbox', () => {
    const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-clear-hook-smoke-'));
    const templatesDir = path.join(__dirname, '..', '..', '..', 'templates');
    activateFreshSplitInstructions({ zylosDir, templatesDir });
    const paths = instructionPaths('claude', { zylosDir });
    fs.appendFileSync(paths.userPath, '\nCLEAR_HOOK_SENTINEL\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(paths.userPath, future, future);
    const clearGroup = desiredClaudeHooks({ zylosDir }).SessionStart.find(group => group.matcher === 'clear');
    const assemblerHook = clearGroup.hooks.find(hook => hook.command.includes('assembler.mjs'));
    // The hook runs through the real entry as the run's pane process (this test process).
    const repoRoot = path.join(__dirname, '..', '..', '..');
    fs.mkdirSync(path.join(zylosDir, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(repoRoot, 'skills'), path.join(zylosDir, '.claude', 'skills'));
    writePaneProcess(path.join(zylosDir, 'activity-monitor', 'session-groups', 'origin'),
      { runId: 'clear-hook-run', runtime: 'claude', panePid: process.pid, paneStart: readProcessStart(process.pid) });
    execSync(assemblerHook.command, { stdio: 'pipe',
      env: { ...process.env, ZYLOS_DIR: zylosDir, ZYLOS_RUN_ID: 'clear-hook-run', ZYLOS_PACKAGE_ROOT: repoRoot } });
    assert.equal(fs.existsSync(path.join(zylosDir, 'activity-monitor', 'hook-activity-errors.log')), false);
    assert.match(fs.readFileSync(paths.outputPath, 'utf8'), /CLEAR_HOOK_SENTINEL/);
    fs.rmSync(zylosDir, { recursive: true, force: true });
  });

});

describe('persistInstalledSettingsAndSyncCoupledThreshold', () => {
  const normalizeBackupPath = (filePath) => filePath.replace(/\.bak\.\d+$/, '.bak.<ts>');

  it('backs up existing settings before writing', () => {
    const calls = [];
    persistInstalledSettingsAndSyncCoupledThreshold({
      installedSettings: { hooks: {} },
      settingsPath: '/tmp/zylos/.claude/settings.json',
      mkdirSync: (dir, opts) => calls.push(['mkdir', dir, opts]),
      existsSync: () => true,
      copyFileSync: (from, to) => calls.push(['copy', normalizeBackupPath(from), normalizeBackupPath(to)]),
      writeFileSync: (filePath, content) => calls.push(['writeSettings', filePath, JSON.parse(content)]),
      syncThreshold: () => ({ changed: false }),
    });

    assert.deepEqual(calls, [
      ['mkdir', '/tmp/zylos/.claude', { recursive: true }],
      ['copy', '/tmp/zylos/.claude/settings.json', '/tmp/zylos/.claude/settings.json.bak.<ts>'],
      ['writeSettings', '/tmp/zylos/.claude/settings.json', { hooks: {} }],
    ]);
  });

  it('restores the backup when writing settings fails', () => {
    const calls = [];
    assert.throws(() => persistInstalledSettingsAndSyncCoupledThreshold({
      installedSettings: { hooks: {} },
      settingsPath: '/tmp/zylos/.claude/settings.json',
      mkdirSync: () => {},
      existsSync: () => true,
      copyFileSync: (from, to) => calls.push(['copy', normalizeBackupPath(from), normalizeBackupPath(to)]),
      writeFileSync: () => { throw new Error('disk full'); },
      syncThreshold: () => { throw new Error('should not sync threshold after failed write'); },
    }), /disk full/);

    assert.deepEqual(calls, [
      ['copy', '/tmp/zylos/.claude/settings.json', '/tmp/zylos/.claude/settings.json.bak.<ts>'],
      ['copy', '/tmp/zylos/.claude/settings.json.bak.<ts>', '/tmp/zylos/.claude/settings.json'],
    ]);
  });
});

describe('syncTemplateSetting', () => {

  it('preserves an existing user-configured setting', () => {
    const installedSettings = { autoDreamEnabled: true };

    const result = syncTemplateSetting('autoDreamEnabled', {
      templateSettings: { autoDreamEnabled: false },
      installedSettings,
      log: () => { throw new Error('should not log'); },
    });

    assert.equal(result.changed, false);
    assert.equal(installedSettings.autoDreamEnabled, true);
  });

});

describe('syncCodexConfig', () => {

  function makeCodexHooksEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hooks-sync-test-'));
    const homeDir = path.join(root, 'home');
    const projectDir = path.join(root, 'zylos');
    const globalConfigPath = path.join(homeDir, '.codex', 'config.toml');
    const projectConfigPath = path.join(projectDir, '.codex', 'config.toml');
    // Both TOML configs are already in their desired state, so only
    // .codex/hooks.json can drift.
    const files = new Map([
      [globalConfigPath, renderCodexGlobalConfig(projectDir, '')],
      [projectConfigPath, renderCodexProjectConfig('')],
    ]);
    const writes = [];
    const logs = [];
    const sync = (opts = {}) => syncCodexConfig({
      cfg: { runtime: 'codex' },
      homeDir,
      projectDir,
      existsSync: (filePath) => files.has(filePath),
      readFileSync: (filePath) => files.get(filePath),
      writeConfig: (dir) => {
        writes.push(dir);
        installCoreCodexHook({ zylosDir: dir });
        return true;
      },
      log: (line) => logs.push(line),
      ...opts,
    });
    return { root, projectDir, hooksPath: codexHooksPath(projectDir), writes, logs, sync };
  }


  function hookShardNames(hooksPath) {
    const config = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    return config.hooks.SessionStart
      .flatMap(group => group.hooks.map(h => h.command.match(/--shard (\S+)$/)?.[1]))
      .filter(Boolean);
  }

  it('restores missing core hook entries in .codex/hooks.json', (t) => {
    const env = makeCodexHooksEnv();
    t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
    installCoreCodexHook({ zylosDir: env.projectDir });
    const config = JSON.parse(fs.readFileSync(env.hooksPath, 'utf8'));
    config.hooks.SessionStart[0].hooks.pop();
    fs.writeFileSync(env.hooksPath, JSON.stringify(config, null, 2) + '\n');

    const result = env.sync();

    assert.equal(result.changed, true);
    assert.equal(result.hooksChanged, true);
    assert.equal(hookShardNames(env.hooksPath).at(-1), 'start-prompt');
  });

});

// --- Helpers ---
function makeHook(scriptPath, timeout = 10000) {
  return { type: 'command', command: `node ${scriptPath}`, timeout };
}

function makeOrchestratorTemplate() {
  const { SessionStart } = desiredClaudeHooks({ existsSync: () => true });
  return { hooks: { SessionStart } };
}

function assertShardTimeouts(hooks, zylosDir) {
  const { chain } = buildChain({ zylosDir });
  const budgets = new Map(chain.map(({ name, chainIndex }) => [
    name,
    shardBackstopMs({ kind: 'content', before: chainIndex >= chain.length - 2 ? chainIndex : Math.min(chainIndex, 2), chainLength: chain.length }),
  ]));
  budgets.set('fg', shardBackstopMs({ kind: 'side-effect' }));
  budgets.set('start-prompt', shardBackstopMs({
    kind: 'side-effect', startPrompt: true, chainLength: chain.length,
  }));
  assert.deepEqual(hooks.map(hook => extractShardArg(hook.command)), [...budgets.keys()]);
  for (const { command, timeout } of hooks) {
    const name = extractShardArg(command);
    const backstopMs = budgets.get(name);
    assert.equal(timeout, hookTimeoutSeconds(backstopMs), name);
    assert.ok(timeout * 1000 > backstopMs, name);
  }
}

function assertSessionStartUsesOrchestrator(settings) {
  assert.equal(settings.hooks.SessionStart.length, 3);
  for (const group of settings.hooks.SessionStart) {
    const coreHooks = group.hooks.filter(h => h.command?.includes('session-start-orchestrator.js'));
    assert.deepEqual(coreHooks.map(h => extractShardArg(h.command)), CORE_SHARD_SEQUENCE);
    assertShardTimeouts(coreHooks, fixtureZylosDir());
  }
}

describe('syncHooks SessionStart orchestrator convergence', () => {
  const noopLog = () => {};

  it('preserves user command hooks and non-command hooks while installing core shards', () => {
    const installed = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup',
            hooks: [
              makeHook('/custom/my-session-start.js', 5000),
              { type: 'prompt', prompt: 'keep me' },
            ],
          },
        ],
      },
    };

    const template = makeOrchestratorTemplate();
    syncHooks(installed, template, { desiredHooks: template.hooks, log: noopLog });

    const startup = installed.hooks.SessionStart.find(group => group.matcher === 'startup');
    assert.ok(startup.hooks.some(h => h.command?.includes('session-start-orchestrator.js')));
    assert.ok(startup.hooks.some(h => h.command?.includes('/custom/my-session-start.js')));
    assert.ok(startup.hooks.some(h => h.type === 'prompt'));
  });

  it('is idempotent when installed hooks already match the template', () => {
    const template = makeOrchestratorTemplate();
    const installed = structuredClone(template);

    const result = syncHooks(installed, template, {
      log: noopLog,
      desiredHooks: template.hooks,
    });

    assert.deepEqual(result, { added: 0, updated: 0, removed: 0 });
    assertSessionStartUsesOrchestrator(installed);
  });
});

describe('Claude hook timeouts', () => {
  function generateHooks(zylosDir = process.env.ZYLOS_DIR) {
    return desiredClaudeHooks({
      zylosDir,
      existsSync: () => true,
      stopFailureSupported: true,
      subagentHooksSupported: true,
    });
  }

  it('generates all managed hook timeouts in seconds', () => {
    for (const [event, groups] of Object.entries(generateHooks())) {
      for (const { hooks } of groups) {
        for (const { timeout, command } of hooks) {
          assert.ok(Number.isInteger(timeout) && timeout > 0 && timeout <= 120,
            `${event} hook has an invalid timeout in seconds (${timeout}): ${command}`);
        }
      }
    }
  });

  it('uses each registered shard’s backstop and leaves the assembler at 20 seconds', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-shard-timeout-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const declarationsDir = path.join(root, '.zylos', 'shards.d');
    fs.mkdirSync(declarationsDir, { recursive: true });

    // Six built-in content shards plus 10 or 18 declarations.
    for (const declarationCount of [10, 18]) {
      for (let i = 0; i < declarationCount; i++) {
        const name = `extra-${i}`;
        fs.writeFileSync(path.join(declarationsDir, `${name}.json`), JSON.stringify({
          name,
          order: 10 + i,
          emitter: `skills/test/${name}.js`,
        }));
      }
      for (const { hooks } of generateHooks(root).SessionStart) {
        const shardHooks = hooks.filter(hook => extractShardArg(hook.command));
        assert.equal(shardHooks.length, declarationCount + 8); // Includes fg and start-prompt.
        assertShardTimeouts(shardHooks, root);
        assert.equal(hooks.find(hook => hook.command.includes('assembler.mjs')).timeout, 20);
      }
    }
  });

  it('rewrites legacy timeouts in place and preserves the user hook timeout', () => {
    const desiredHooks = generateHooks();
    const installed = { hooks: structuredClone(desiredHooks) };
    for (const { hooks } of installed.hooks.SessionStart) {
      for (const hook of hooks) {
        if (hook.command.includes('session-start-orchestrator.js') || hook.command.includes('assembler.mjs')) {
          hook.timeout = 20000;
        }
      }
    }
    installed.hooks.PermissionRequest[0].hooks[0].timeout = 5000;
    const customHook = makeHook('/custom/permission-hook.js', 5000);
    installed.hooks.PermissionRequest[0].hooks.push(customHook);
    const sync = () => syncHooks(installed, {}, { desiredHooks, log: () => {} });

    const { added, updated, removed } = sync();
    assert.equal(added, 0);
    assert.ok(updated > 0);
    assert.equal(removed, 0);
    assert.deepEqual(installed.hooks.SessionStart, desiredHooks.SessionStart);
    for (const { hooks } of installed.hooks.SessionStart) {
      assert.equal(hooks.find(hook => hook.command.includes('assembler.mjs')).timeout, 20);
    }
    assert.deepEqual(installed.hooks.PermissionRequest[0].hooks, [
      { ...desiredHooks.PermissionRequest[0].hooks[0], timeout: 5 },
      customHook,
    ]);
    assert.deepEqual(sync(), { added: 0, updated: 0, removed: 0 });
  });
});

describe('syncHooks SessionStart matcher reconciliation', () => {
  const noopLog = () => {};

  it('adds missing template hooks to existing matcher groups while preserving user hooks', () => {
    const template = makeOrchestratorTemplate();
    const startup = template.hooks.SessionStart.find(group => group.matcher === 'startup');
    const userHook = makeHook('/custom/user-hook.js', 5000);
    const installed = {
      hooks: { SessionStart: [{ ...startup, hooks: [...startup.hooks.slice(0, -1), userHook] }] },
    };

    syncHooks(installed, template, { desiredHooks: template.hooks, log: noopLog });

    assertSessionStartUsesOrchestrator(installed);
    assert.ok(installed.hooks.SessionStart.find(group => group.matcher === 'startup').hooks.includes(userHook));
  });

  it('moves core hooks from a catch-all group to specific matchers', () => {
    const template = makeOrchestratorTemplate();
    const startup = template.hooks.SessionStart.find(group => group.matcher === 'startup');
    const installed = {
      hooks: { SessionStart: [{ matcher: '', hooks: startup.hooks.map(hook => ({ ...hook })) }] },
    };

    syncHooks(installed, template, { desiredHooks: template.hooks, log: noopLog });

    assert.deepEqual(installed.hooks.SessionStart.map(group => group.matcher).sort(), ['clear', 'compact', 'startup']);
    assertSessionStartUsesOrchestrator(installed);
  });
});
