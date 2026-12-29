import './helpers/pm2-path.js';
import { shellTool, toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
const pm2Command = shellTool('pm2');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, it, test } from 'node:test';
import {serviceRestartFixture} from './helpers/service-restart-fixture.js';
import { generateManifest, saveMergeBaseline } from '../manifest.js';
import { printStep } from '../../commands/component.js';

const { rollback, step1_stopService, step7_runPostUpgradeHook, step8_startService } = await import('../upgrade.js');
const { restartErroredServices, step11_startCoreServices, step12_verifyServices } = await import('../self-upgrade.js');

function makeSkillDir(frontmatter) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-upgrade-hook-'));
  const skillDir = path.join(tmpDir, 'demo');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: demo\n${frontmatter}---\n`, 'utf8');
  return { tmpDir, skillDir };
}

describe('step7_runPostUpgradeHook', () => {

  for (const { name, declared, exists, child, status, ran, diagnostic } of [
    { name: 'undeclared', declared: false, status: 'skipped' },
    { name: 'missing', declared: true, exists: false, status: 'warning', ran: false, diagnostic: /hook not found/ },
    { name: 'nonzero exit', declared: true, exists: true, child: { status: 1, stderr: 'step7-stderr-marker' },
      status: 'warning', ran: true, diagnostic: /step7-stderr-marker/ },
    { name: 'spawn error', declared: true, exists: true, child: { error: new Error('spawn-error-marker' + 'x'.repeat(1024)) },
      status: 'warning', ran: true, diagnostic: /^spawn-error-marker/ },
    { name: 'success', declared: true, exists: true, child: { status: 0 }, status: 'done' },
  ]) {
    it(`reports a post-upgrade hook with ${name}`, t => {
      const { tmpDir, skillDir } = makeSkillDir(declared ? 'lifecycle:\n  hooks:\n    post-upgrade: upgrade.js\n' : '');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      if (exists) fs.writeFileSync(path.join(skillDir, 'upgrade.js'), '');
      const spawn = t.mock.fn(() => child);
      const result = step7_runPostUpgradeHook({ component: 'demo', skillDir, jsonOutput: true }, { spawnSync: spawn });
      assert.equal(result.status, status);
      assert.equal(spawn.mock.callCount(), child ? 1 : 0);
      if (status === 'warning') {
        assert.equal(result.ran, ran);
        assert.equal(result.hookPath, 'upgrade.js');
        assert.match(result.error, diagnostic);
        assert.ok(result.error.length <= 1000);
      }
    });
  }

  it('warns about hook paths that escape the skill directory', () => {
    const { tmpDir, skillDir } = makeSkillDir('lifecycle:\n  hooks:\n    post-upgrade: ../outside.js\n');

    try {
      const result = step7_runPostUpgradeHook({ component: 'demo', skillDir }, {
        existsSync: () => true,
        spawnSync: () => {
          throw new Error('should not run hook');
        },
      });

      assert.equal(result.status, 'warning');
      assert.equal(result.ran, false);
      assert.match(result.error, /escapes skill directory/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('warns about hook symlinks that resolve outside the skill directory', () => {
    const { tmpDir, skillDir } = makeSkillDir('lifecycle:\n  hooks:\n    post-upgrade: hooks/outside.js\n');
    const outsideHook = path.join(tmpDir, 'outside.js');
    const hookPath = path.join(skillDir, 'hooks', 'outside.js');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(outsideHook, 'console.log("outside");\n', 'utf8');
    fs.symlinkSync(outsideHook, hookPath);

    try {
      const result = step7_runPostUpgradeHook({ component: 'demo', skillDir }, {
        spawnSync: () => {
          throw new Error('should not run hook');
        },
      });

      assert.equal(result.status, 'warning');
      assert.equal(result.ran, false);
      assert.match(result.error, /escapes skill directory/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Runs the real runUpgrade() in a child process (ZYLOS_DIR fixture, PATH pm2 stub that
// logs every call; start lines end with the installed version). Installed 1.0.0 is
// upgraded to the version staged in next/. Like PM2, the stub's save rewrites dump.pm2
// in PM2_HOME and without --force skips an empty process list; start exits 0 without creating a process when the ecosystem
// does not define it (startCreatesNothing). A hook is declared only when preHook, postHook or
// rollbackExit is given. zylos-other stands for an unrelated service; soleService
// leaves it out. ecosystem (implied by soleService) adds ecosystem.config.cjs. coreEcosystem is the
// source of the deployed Core ecosystem (~/zylos/pm2/ecosystem.config.cjs); none by default.
function hookUpgrade(t, {
  preHook, postHook, rollbackExit, saveFails = false, soleService = false, ecosystem = soleService, coreEcosystem,
  failNewStart = rollbackExit !== undefined, startCreatesNothing = false, failCommit = false, failNewStop = false, failJlist = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-pre-hook-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'home/.claude/skills/example');
  const [oldSource, nextSource, bin] = ['old', 'next', 'bin'].map(d => path.join(root, d));
  const rollbackTest = rollbackExit !== undefined;
  const hookName = rollbackTest ? 'rollback' : postHook !== undefined ? 'post-upgrade' : 'pre-upgrade';
  const hooks = rollbackTest || preHook !== undefined || postHook !== undefined ? `  hooks:\n    ${hookName}: hooks/${hookName}.js\n` : '';
  const skill = version => `---\nname: example\nversion: ${version}\nlifecycle:\n  service:\n    name: zylos-example\n${version === '2.0.0' ? hooks : ''}---\n`;
  for (const [dir, version] of [[installed, '1.0.0'], [oldSource, '1.0.0'], [nextSource, '2.0.0']]) {
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill(version));
    if (rollbackTest) fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"example"}');
    if (ecosystem) fs.writeFileSync(path.join(dir, 'ecosystem.config.cjs'), "module.exports = { apps: [{ name: 'zylos-example' }] };\n");
  }
  const log = path.join(root, 'pm2.log');
  const logLine = text => `require('node:fs').appendFileSync(process.env.ZYLOS_TEST_PM2_LOG, ${text} + '\\n');\n`;
  const readStatus = "require('node:fs').readFileSync(process.env.ZYLOS_TEST_PM2_STATUS, 'utf8').trim()";
  const installedVersion = "require('node:fs').readFileSync(process.env.ZYLOS_TEST_INSTALLED + '/SKILL.md', 'utf8').match(/version: (.*)/)[1]";
  const hookSource = rollbackTest
    ? logLine(`'new rollback ' + ${readStatus} + ' cwd=' + require('node:path').basename(process.cwd()) + ' live=' + ${installedVersion}`) + `process.exit(${rollbackExit});\n`
    : postHook ?? preHook?.(logLine, readStatus);
  if (hookSource !== undefined) fs.writeFileSync(path.join(nextSource, 'hooks', `${hookName}.js`), hookSource);
  if (rollbackTest) {
    const hook = path.join('hooks', 'rollback.js');
    fs.writeFileSync(path.join(oldSource, hook), hookSource);
    fs.writeFileSync(path.join(installed, hook), logLine("'local rollback'"));
  }
  saveMergeBaseline(installed, oldSource, generateManifest(oldSource));
  if (coreEcosystem !== undefined) {
    fs.mkdirSync(path.join(root, 'home/pm2'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home/pm2/ecosystem.config.cjs'), coreEcosystem);
  }
  fs.mkdirSync(bin);
  const status = path.join(root, 'pm2.status');
  fs.writeFileSync(status, 'online\n');
  const pm2Home = path.join(root, 'pm2-home');
  fs.mkdirSync(pm2Home);
  const onlineDump = JSON.stringify([{ name: 'zylos-example', status: 'online' }, ...(soleService ? [] : [{ name: 'zylos-other', status: 'online' }])]);
  fs.writeFileSync(path.join(pm2Home, 'dump.pm2'), onlineDump);
  const fixtureEnv = {
    ZYLOS_DIR: path.join(root, 'home'), PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    ZYLOS_TEST_PM2_LOG: log, ZYLOS_TEST_PM2_STATUS: status, ZYLOS_TEST_INSTALLED: installed,
    ZYLOS_TEST_FAIL_NEW_RESTART: failNewStart ? '1' : '0', ZYLOS_TEST_START_CREATES_NOTHING: startCreatesNothing ? '1' : '0',
    ZYLOS_TEST_BASELINE_COMMIT_FAIL: failCommit ? '1' : '0',
    ZYLOS_TEST_FAIL_NEW_STOP: failNewStop ? '1' : '0', ZYLOS_TEST_FAIL_JLIST: failJlist ? '1' : '0',
    PM2_HOME: pm2Home, ZYLOS_TEST_PM2_SAVE_FAIL: saveFails ? '1' : '0', ZYLOS_TEST_PM2_OTHER: soleService ? '0' : '1',
  };
  const escapedFixtureEnv = JSON.stringify({ ...fixtureEnv, DEPLOYMENT_VALUE: 'before-upgrade' }).replaceAll("'", "'\"'\"'");
  fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/sh
if [ "$1" = start ]; then
  printf '%s\\n' "$DEPLOYMENT_VALUE" >> "$ZYLOS_TEST_PM2_LOG.starts"
  printf 'start %s %s %s %s %s\\n' "$(basename "$2")" "$3" "$4" "$5" "$(sed -n 's/^version: //p' "$ZYLOS_TEST_INSTALLED/SKILL.md")" >> "$ZYLOS_TEST_PM2_LOG"
else
  printf '%s\\n' "$*" >> "$ZYLOS_TEST_PM2_LOG"
fi
new_version() { grep -q 'version: 2.0.0' "$ZYLOS_TEST_INSTALLED/SKILL.md"; }
entry() { if [ "$3" = jlist ]; then printf '{"name":"%s","pm2_env":{"status":"%s","env":%s,%s}}' "$1" "$2" '${escapedFixtureEnv}' '${escapedFixtureEnv.slice(1, -1)}'; else printf '{"name":"%s","status":"%s"}' "$1" "$2"; fi; }
entries() {
  sep=''
  if [ "$(cat "$ZYLOS_TEST_PM2_STATUS")" != absent ]; then entry zylos-example "$(cat "$ZYLOS_TEST_PM2_STATUS")" "$1"; sep=','; fi
  if [ "$ZYLOS_TEST_PM2_OTHER" = 1 ]; then printf '%s' "$sep"; entry zylos-other online "$1"; fi
}
case "$1" in
  jlist) if [ "$ZYLOS_TEST_FAIL_JLIST" = 1 ]; then exit 1; fi; printf '['; entries jlist; printf ']\\n' ;;
  stop)
    if [ "$ZYLOS_TEST_FAIL_NEW_STOP" = 1 ] && new_version; then exit 1; fi
    if [ "$(cat "$ZYLOS_TEST_PM2_STATUS")" = absent ]; then exit 1; fi
    printf 'stopped\\n' > "$ZYLOS_TEST_PM2_STATUS" ;;
  delete) printf 'absent\\n' > "$ZYLOS_TEST_PM2_STATUS" ;;
  restart|start)
    # A failed restart leaves the process online (PM2 restarts it); a failed start adds nothing.
    if [ "$1" = restart ]; then printf 'online\\n' > "$ZYLOS_TEST_PM2_STATUS"; fi
    if [ "$ZYLOS_TEST_FAIL_NEW_RESTART" = 1 ] && new_version; then exit 1; fi
    if [ "$1" = start ] && [ "$ZYLOS_TEST_START_CREATES_NOTHING" = 1 ] && new_version; then exit 0; fi
    printf 'online\\n' > "$ZYLOS_TEST_PM2_STATUS"
    ;;
  save)
    if [ "$ZYLOS_TEST_PM2_SAVE_FAIL" = 1 ]; then echo 'EACCES: dump.pm2' >&2; exit 1; fi
    list="$(entries dump)"
    if [ -z "$list" ] && [ "$2" != --force ]; then echo 'PM2 is not managing any process, skipping save...'; exit 0; fi
    printf '[%s]\\n' "$list" > "$PM2_HOME/dump.pm2"
    ;;
esac
`, { mode: 0o755 });
  if (rollbackTest) {
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
printf 'npm %s\\n' "$(grep '^version:' SKILL.md)" >> "$ZYLOS_TEST_PM2_LOG"
`, { mode: 0o755 });
  }
  const snapshot = () => fs.readdirSync(installed, { recursive: true }).sort()
    .map(f => [f, fs.statSync(path.join(installed, f)).isFile() ? fs.readFileSync(path.join(installed, f), 'utf8') : 'dir']);
  const before = snapshot();
  const driver = new URL('../../../test/helpers/run-upgrade-driver.mjs', import.meta.url);
  const child = spawnSync(process.execPath, [driver.pathname, 'example', nextSource, '2.0.0'], {
    env: { ...process.env, ...fixtureEnv, DEPLOYMENT_VALUE: 'upgrade-caller' },
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  const saved = file => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(pm2Home, file), 'utf8')).map(app => [app.name, app.status]));
  return {
    result: JSON.parse(child.stdout), lines, before, after: snapshot(), status: fs.readFileSync(status, 'utf8').trim(),
    savedList: saved('dump.pm2'),
    startEnvironments: fs.existsSync(log + '.starts') ? fs.readFileSync(log + '.starts', 'utf8').trimEnd().split('\n') : [],
  };
}

describe('pre-upgrade hook (step 0)', () => {
  it('requires a PM2 status check when only the target declares a hook', t => {
    const { result, lines, before, after } = hookUpgrade(t, { preHook: () => '', failJlist: true });
    assert.equal(result.failedStep, 1);
    assert.deepEqual(lines, ['jlist']);
    assert.deepEqual(after, before);
  });

  it('restarts the service and leaves the installed files intact when the staged hook fails', t => {
    const cases = [
      [logLine => "process.stderr.write('config.json is not valid JSON');\nprocess.exit(1);\n", /config\.json is not valid JSON/],
      [null, /hook not found: hooks\/pre-upgrade\.js/],
    ];
    for (const [hook, error] of cases) {
      const { result, lines, before, after, status } = hookUpgrade(t, { preHook: hook });
      assert.equal(result.success, false);
      assert.equal(result.failedStep, 0);
      assert.match(result.error, error);
      assert.deepEqual(result.rollback, { performed: true, steps: [{ action: 'restart_service', success: true }] });
      assert.deepEqual(result.steps.map(s => [s.step, s.name, s.status]), [[1, 'stop_service', 'done'], [0, 'pre_upgrade_hook', 'failed']]);
      assert.deepEqual(lines, ['jlist', 'stop zylos-example', 'restart zylos-example', 'save']);
      assert.equal(status, 'online');
      assert.deepEqual(after, before, 'installed files unchanged, no .backup');
    }
  });

  it('runs the staged hook once after the service stops and before the backup', t => {
    const { result, lines } = hookUpgrade(t, { preHook: (logLine, readStatus) =>
      logLine(`'new hook service=' + ${readStatus} + ' cwd=' + require('node:path').basename(process.cwd()) + ' backup=' + require('node:fs').existsSync(process.env.ZYLOS_TEST_INSTALLED + '/.backup')`) + "console.log('pre-upgrade ok');\n" });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.to, '2.0.0');
    assert.deepEqual(result.steps.map(s => s.step), [1, 0, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(result.steps[1], { ...result.steps[1], name: 'pre_upgrade_hook', status: 'done', message: 'hooks/pre-upgrade.js', total: 9 });
    assert.match(result.steps[1].output.stdout, /pre-upgrade ok/);
    assert.equal(result.steps.find(s => s.name === 'stop_service').status, 'done');
    assert.equal(lines.filter(l => /hook/.test(l)).length, 1);
    assert.deepEqual(lines.slice(0, 3), ['jlist', 'stop zylos-example', 'new hook service=stopped cwd=next backup=false']);
  });
});

test('core restart starts ecosystem and saved custom services before strict verification', async t => {
  const f=serviceRestartFixture(t);f.custom();
  const ctx={journal:f.j,servicesWereRunning:f.j.originalServices.map(service=>service.name)};
  const result=await step11_startCoreServices(ctx,{zylosDir:f.env.ZYLOS_DIR,ecosystemPath:f.file});
  assert.equal(result.status,'done',JSON.stringify(result));
  assert.equal((await step12_verifyServices(ctx,{execSync:command=>command.startsWith('sleep')?'':JSON.stringify(f.records())})).status,'done');
  assert.ok(f.calls().some(args=>args[0]==='start'&&args.includes('scheduler')));
  assert.ok(f.calls().some(args=>JSON.stringify(args)===JSON.stringify(['restart','custom-service','--update-env'])));
  assert.ok(f.records().every(record=>record.pm2_env.status==='online'));
  assert.ok(!f.calls().some(args=>args[0]==='delete'));
});

// Run for Core self-upgrade service selection, startup, verification or PM2
// persistence changes. Unrelated UI changes can skip it. The fixture uses an
// isolated PM2 command stand-in and runs no service daemon.
test('Core self-upgrade starts a required gateway and saves only after health succeeds', { skip: process.platform !== 'linux' }, async t => {
  const gateway = 'sandbox-gateway';
  const f = serviceRestartFixture(t, { names: [gateway] });
  const upgrades = path.join(f.env.ZYLOS_DIR, 'sandbox/upgrades');
  fs.mkdirSync(upgrades, { recursive: true });
  fs.writeFileSync(path.join(upgrades, 'example.json'), '{}');
  const ctx = { journal: f.j, servicesWereRunning: [], zylosDir: f.env.ZYLOS_DIR };
  const calls = [];
  const started = await step11_startCoreServices(ctx, {
    zylosDir: f.env.ZYLOS_DIR, ecosystemPath: f.file,
    restartManagedProcess: name => calls.push(name),
    execSync: () => assert.fail('PM2 must not save when readiness is unconfirmed'),
  });
  assert.equal(started.status, 'done', JSON.stringify(started));
  assert.deepEqual(calls, [gateway]);
  const verified = await step12_verifyServices(ctx, {
    execSync(command) {
      if (command.startsWith('sleep ')) return '';
      if (command === `${pm2Command} jlist 2>/dev/null`) return JSON.stringify([f.record(gateway, 'online')]);
      calls.push(command);
    },
    gatewayHealth: async () => { calls.push('health'); return { status: 200 }; },
  });
  assert.equal(verified.status, 'done', JSON.stringify(verified));
  assert.deepEqual(calls, [gateway, 'health', `${pm2Command} save 2>/dev/null`]);
});

test('Core self-upgrade removes an idle gateway from PM2 and persists the result', async t => {
  const gateway = 'sandbox-gateway';
  const f = serviceRestartFixture(t);
  f.records([f.record(gateway)]);
  const ctx = { journal: f.j, servicesWereRunning: [gateway], zylosDir: f.env.ZYLOS_DIR };
  const started = await step11_startCoreServices(ctx, {
    zylosDir: f.env.ZYLOS_DIR, ecosystemPath: f.file,
    restartManagedProcess: name => assert.fail('Unexpected gateway restart: ' + name),
  });
  assert.equal(started.status, 'done', JSON.stringify(started));
  assert.deepEqual(f.records(), []);
  assert.deepEqual(f.calls().filter(args => args[0] !== 'jlist'), [['delete', gateway], ['save', '--force']]);
  assert.equal((await step12_verifyServices(ctx)).status, 'skipped');
});

describe('step8_startService', () => {

  it('restarts a component service that was errored before the upgrade', () => {
    const { tmpDir, skillDir } = makeSkillDir('lifecycle:\n  service:\n    name: zylos-demo\n');
    const ctx = { component: 'demo', skillDir };
    const commands = [];
    const restarts = [];

    try {
      const stopped = step1_stopService(ctx, {
        execSync: (command) => {
          commands.push(command);
          return command.startsWith(`${pm2Command} jlist`)
            ? JSON.stringify([{ name: 'zylos-demo', pm2_env: { status: 'errored', env: {} } }])
            : '';
        },
        execFileSync: (file, args) => commands.push([file, ...args].join(' ')),
      });
      const started = step8_startService(ctx, { execSync: command => restarts.push(command) });

      assert.equal(stopped.status, 'done');
      assert.equal(ctx.serviceWasRunning, true);
      assert.ok(commands.includes(toolPath('pm2') + ' stop zylos-demo'));
      assert.equal(started.status, 'done');
      assert.deepStrictEqual(restarts, [`${pm2Command} restart "zylos-demo" 2>/dev/null`]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('leaves a component service the user stopped before the upgrade stopped', () => {
    const { tmpDir, skillDir } = makeSkillDir('lifecycle:\n  service:\n    name: zylos-demo\n');
    const ctx = { component: 'demo', skillDir };
    const commands = [];
    const restarts = [];
    const execSync = command => restarts.push(command);

    try {
      const stopped = step1_stopService(ctx, {
        execSync: (command) => {
          commands.push(command);
          return command.startsWith(`${pm2Command} jlist`)
            ? JSON.stringify([{ name: 'zylos-demo', pm2_env: { status: 'stopped' } }])
            : '';
        },
        execFileSync: (file, args) => commands.push([file, ...args].join(' ')),
      });
      const started = step8_startService(ctx, { execSync });
      const rolledBack = rollback(ctx, { execSync });

      assert.equal(stopped.status, 'skipped');
      assert.equal(commands.some(command => command.startsWith(`${pm2Command} stop`)), false);
      assert.equal(started.status, 'skipped');
      assert.equal(rolledBack.some(item => item.action === 'restart_service'), false);
      assert.deepStrictEqual(restarts, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('component service start from ecosystem', () => {
  it('recreates the service from the new ecosystem in step 8 and saves the PM2 list only after the baseline commit', t => {
    const { result, lines, status, savedList } = hookUpgrade(t, { ecosystem: true });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.warnings, undefined);
    assert.deepEqual(lines, [
      'jlist', 'stop zylos-example', 'delete zylos-example',
      'start ecosystem.config.cjs --only zylos-example --update-env 2.0.0', 'jlist', 'save',
    ]);
    assert.equal(status, 'online');
    assert.equal(savedList['zylos-example'], 'online');
  });

  it('starts the upgraded Host service and reports a warning after its post-upgrade hook fails', t => {
    const { result, lines, status, savedList } = hookUpgrade(t, {
      ecosystem: true,
      postHook: "console.error('restart-hook-stderr-marker'); process.exit(1);",
    });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.rollback, undefined);
    assert.equal(result.to, '2.0.0');
    const hook = result.steps.find(step => step.name === 'post_upgrade_hook');
    assert.equal(hook.status, 'warning');
    assert.match(hook.error, /restart-hook-stderr-marker/);
    assert.match(result.warnings.join(' '), /Post-upgrade hook did not complete successfully/);
    assert.doesNotMatch(result.warnings.join(' '), /restart-hook-stderr-marker/);
    assert.ok(lines.includes('start ecosystem.config.cjs --only zylos-example --update-env 2.0.0'));
    assert.equal(status, 'online');
    assert.equal(savedList['zylos-example'], 'online');
  });

  it('fails step 8 and rolls back when PM2 lists no process after starting from the ecosystem', t => {
    const { result, lines, status, startEnvironments } = hookUpgrade(t, { ecosystem: true, startCreatesNothing: true });
    assert.equal(result.failedStep, 8);
    assert.match(result.error, /PM2 did not create zylos-example from ecosystem\.config\.cjs/);
    assert.deepEqual(result.rollback.steps.at(-1), { action: 'restart_service', success: true });
    assert.deepEqual(lines.slice(-3), ['start ecosystem.config.cjs --only zylos-example --update-env 1.0.0', 'jlist', 'save']);
    assert.equal(status, 'online');
    assert.deepEqual(startEnvironments, ['before-upgrade', 'before-upgrade']);
  });

  it('starts and restores the service from its own ecosystem when the Core ecosystem throws', t => {
    const coreEcosystem = "throw new Error('broken Core ecosystem');\n";
    const upgraded = hookUpgrade(t, { ecosystem: true, coreEcosystem });
    assert.equal(upgraded.result.success, true, JSON.stringify(upgraded.result));
    assert.ok(upgraded.lines.includes('start ecosystem.config.cjs --only zylos-example --update-env 2.0.0'));
    // The rollback restart of the old version must not depend on the Core ecosystem either.
    const { result, lines, status } = hookUpgrade(t, { ecosystem: true, coreEcosystem, startCreatesNothing: true });
    assert.equal(result.failedStep, 8);
    assert.deepEqual(result.rollback.steps.at(-1), { action: 'restart_service', success: true });
    assert.deepEqual(lines.slice(-3), ['start ecosystem.config.cjs --only zylos-example --update-env 1.0.0', 'jlist', 'save']);
    assert.equal(status, 'online');
  });

  it('recreates the old service definition when the baseline commit fails after step 8 started the new one', t => {
    const { result, lines, status } = hookUpgrade(t, { ecosystem: true, failCommit: true });
    assert.equal(result.failedStep, 9);
    assert.deepEqual(result.rollback.steps.at(-1), { action: 'restart_service', success: true });
    assert.deepEqual(lines.slice(2), [
      'delete zylos-example', 'start ecosystem.config.cjs --only zylos-example --update-env 2.0.0', 'jlist',
      'stop zylos-example', 'delete zylos-example', 'start ecosystem.config.cjs --only zylos-example --update-env 1.0.0', 'jlist', 'save',
    ]);
    assert.equal(status, 'online');
  });

  it('keeps a committed upgrade and returns a warning when the PM2 list cannot be saved', t => {
    const { result, status } = hookUpgrade(t, { ecosystem: true, saveFails: true });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.rollback, undefined);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /pm2 save failed: EACCES: dump\.pm2[\s\S]*run "pm2 save"/);
    assert.equal(status, 'online');
  });
});

describe('component upgrade rollback', () => {
  it('blocks file restoration and the hook if the upgraded service cannot be stopped', t => {
    const { result, lines, status, after } = hookUpgrade(t, { rollbackExit: 0, failNewStop: true });
    assert.equal(result.failedStep, 8);
    assert.deepEqual(result.rollback.steps.map(step => [step.action, step.success]), [
      ['stop_upgraded_service', false], ['keep_service_stopped', false],
    ]);
    assert.equal(lines.some(line => line.startsWith('new rollback') || line === 'npm version: 1.0.0'), false);
    assert.match(after.find(([name]) => name === 'SKILL.md')[1], /version: 2\.0\.0/);
    assert.equal(status, 'online');
  });

  it('runs the staged hook before restoring files and dependencies or restarting the service', t => {
    const { result, lines, status } = hookUpgrade(t, { rollbackExit: 0 });
    assert.equal(result.failedStep, 8);
    assert.deepEqual(result.rollback.steps, [
      { action: 'rollback_hook', success: true },
      { action: 'restore_files', success: true },
      { action: 'restore_dependencies', success: true },
      { action: 'restart_service', success: true },
    ]);
    assert.deepEqual(lines, [
      'jlist', 'stop zylos-example', 'npm version: 2.0.0', 'restart zylos-example',
      'stop zylos-example', 'new rollback stopped cwd=next live=2.0.0', 'npm version: 1.0.0', 'restart zylos-example', 'save',
    ]);
    assert.equal(status, 'online');
  });

  it('keeps the service stopped in PM2 and in the saved startup list when the staged hook exits nonzero', t => {
    const { result, lines, status, savedList } = hookUpgrade(t, { rollbackExit: 1 });
    assert.equal(result.failedStep, 8);
    assert.deepEqual(result.rollback.steps, [
      { action: 'rollback_hook', success: false, error: 'exit code 1' },
      { action: 'restore_files', success: true },
      { action: 'restore_dependencies', success: true },
      { action: 'keep_service_stopped', success: true },
    ]);
    assert.deepEqual(lines.slice(-5), [
      'stop zylos-example', 'new rollback stopped cwd=next live=2.0.0', 'npm version: 1.0.0', 'stop zylos-example', 'save',
    ]);
    assert.equal(status, 'stopped');
    assert.deepEqual(savedList, { 'zylos-example': 'stopped', 'zylos-other': 'online' });
  });

  it('removes the only PM2 service from the saved startup list after a failed step 8 deleted it and the staged hook failed', t => {
    const { result, lines, status, savedList } = hookUpgrade(t, { rollbackExit: 1, soleService: true });
    assert.equal(result.failedStep, 8);
    assert.deepEqual([result.rollback.steps[0], result.rollback.steps.at(-1)], [
      { action: 'rollback_hook', success: false, error: 'exit code 1' },
      { action: 'keep_service_stopped', success: true },
    ]);
    assert.ok(lines.includes('delete zylos-example'));
    assert.equal(lines.at(-1), 'save --force');
    assert.equal(lines.filter(line => line.startsWith('save')).length, 1);
    assert.equal(status, 'absent');
    assert.deepEqual(savedList, {});
  });

  it('reports a failed save of the stopped state alongside the failed rollback hook', t => {
    const { result, status } = hookUpgrade(t, { rollbackExit: 1, saveFails: true });
    assert.deepEqual([result.rollback.steps[0], result.rollback.steps.at(-1)].map(s => [s.action, s.success]), [['rollback_hook', false], ['keep_service_stopped', false]]);
    assert.match(result.rollback.steps.at(-1).error, /pm2 save[\s\S]*EACCES: dump\.pm2/);
    assert.equal(status, 'stopped');
  });

  it('restores from skillDir/.backup/<timestamp> and preserves backup metadata', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-upgrade-rollback-'));
    const skillDir = path.join(tmpDir, 'skills', 'demo');
    const backupDir = path.join(skillDir, '.backup', 'run-1');

    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(path.join(skillDir, '.zylos'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'SKILL.md'), 'old\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'broken\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'new-file.txt'), 'remove\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, '.zylos', 'manifest.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, '.zylos', 'other-metadata.json'), 'keep\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'node_modules', 'keep.txt'), 'deps\n', 'utf8');

    const results = rollback({
      backupDir,
      skillDir,
      serviceWasRunning: false,
    });

    assert.equal(results.some((item) => item.action === 'restore_files' && item.success), true);
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), 'old\n');
    assert.equal(fs.existsSync(path.join(skillDir, 'new-file.txt')), false);
    assert.equal(fs.readFileSync(path.join(skillDir, '.backup', 'run-1', 'SKILL.md'), 'utf8'), 'old\n');
    assert.equal(fs.readFileSync(path.join(skillDir, 'node_modules', 'keep.txt'), 'utf8'), 'deps\n');
    // #715 commit-boundary contract: rollback never touches .zylos because
    // the outer pipeline commits the new baseline only after every failing
    // step has succeeded. The pre-upgrade baseline and other metadata stay.
    assert.equal(results.some((item) => item.action === 'restore_baseline'), false);
    assert.equal(fs.readFileSync(path.join(skillDir, '.zylos', 'manifest.json'), 'utf8'), '{}\n');
    assert.equal(fs.readFileSync(path.join(skillDir, '.zylos', 'other-metadata.json'), 'utf8'), 'keep\n');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

});

describe('step11_startCoreServices', () => {
  function sandboxRestartFixture(t) {
    const f = serviceRestartFixture(t);
    const gateway = 'sandbox-gateway';
    fs.writeFileSync(f.file, `module.exports = { apps: ${JSON.stringify([
      { name: 'scheduler', script: f.scripts.scheduler },
      { name: gateway, script: path.join(f.root, 'gateway-service.js') },
      { name: 'sample', script: process.execPath, interpreter: 'none',
        args: [path.join(f.root, 'cli/lib/sandbox/runner.js'),
          JSON.stringify({ root: f.env.ZYLOS_DIR, name: 'sample', role: 'service' })] },
    ])} };`);
    f.j.initialIdentity.ecosystemHash = createHash('sha256').update(fs.readFileSync(f.file)).digest('hex');
    return {
      ctx: { journal: f.j, servicesWereRunning: ['scheduler', 'sample'] },
      deps: {
        zylosDir: f.env.ZYLOS_DIR,
        ecosystemPath: f.file,
        gatewayHealth: async () => ({ status: 200 }),
      },
    };
  }

  it('replaces a sandbox component PM2 record and starts the Core service normally', async t => {
    const { ctx, deps } = sandboxRestartFixture(t);
    const calls = [];
    let checks = 0;
    const result = await step11_startCoreServices(ctx, {
      ...deps,
      restartManagedProcess: (name, options) => calls.push([name, options.replace]),
      gatewayHealth: async () => {
        calls.push('health');
        return { status: ++checks === 1 ? 503 : 200 };
      },
      gatewayWait: { sleep: async () => {} },
      execSync: () => '',
    });
    assert.equal(result.status, 'done');
    assert.deepEqual(calls, [['sandbox-gateway', undefined], 'health', 'health', ['scheduler', undefined], ['sample', true]]);
  });

  it('keeps all saved services stopped if the gateway does not become ready', async t => {
    const { ctx, deps } = sandboxRestartFixture(t);
    const starts = [];
    let now = 0;
    const result = await step11_startCoreServices(ctx, {
      ...deps,
      restartManagedProcess: name => starts.push(name),
      gatewayHealth: async () => ({ status: 503 }),
      gatewayWait: { now: () => now, sleep: async () => { now = 10000; } },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Sandbox gateway did not become ready/);
    assert.deepEqual(starts, ['sandbox-gateway']);
  });

  it('replaces an errored sandbox service after migration and saves the successful restart', t => {
    const { ctx, deps } = sandboxRestartFixture(t);
    ctx.servicesWereRunning = [];
    ctx.serviceEcosystemPath = deps.ecosystemPath;
    ctx.journal.databaseMode = 'migrate';
    ctx.journal.erroredServices = ['scheduler', 'sample'];
    ctx.maintenance = { services: () => ['scheduler', 'sample'].map(name => ({ name, status: 'online', pid: 123 })) };
    const attempts = [], commands = [];
    const result = restartErroredServices(ctx, {
      ...deps,
      restartManagedProcess(name, options) { attempts.push([name, options.replace]); },
      execSync(command) { commands.push(command); },
    });
    assert.equal(result.status, 'done');
    assert.deepEqual(attempts, [['scheduler', undefined], ['sample', true]]);
    assert.deepEqual(commands, [`${pm2Command} save 2>/dev/null`]);
    assert.deepEqual(ctx.journal.serviceWarnings || [], []);
  });

  it('fails a sandbox component replacement without accepting an online PM2 record', async t => {
    const { ctx, deps } = sandboxRestartFixture(t);
    const commands = [];
    const result = await step11_startCoreServices(ctx, {
      ...deps,
      restartManagedProcess(name) {
        if (name === 'sample') throw new Error('start failed');
      },
      execSync(command) {
        commands.push(command);
        return JSON.stringify([{ name: 'sample', pm2_env: { status: 'online' } }]);
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'Failed to restart: sample');
    assert.deepEqual(commands, []);
  });

  it('fails before saving when activity-monitor restarts without refreshed package-root env', async t => {
    const f=serviceRestartFixture(t,{names:['activity-monitor']});
    const calls = [];
    const result = await step11_startCoreServices({
      tempDir: null,
      servicesWereRunning: ['activity-monitor'],
    }, {
      fs: {
        existsSync: () => true,
        mkdirSync: () => {},
        copyFileSync: () => {},
      },
      ecosystemPath: f.file,
      restartManagedProcess: (name, opts) => {
        calls.push({ name, opts });
      },
      verifyActivityMonitorEnv: () => false,
      execSync: (cmd) => calls.push({ type: 'exec', cmd }),
    });

    assert.equal(result.status, 'failed');
    assert.match(result.error, /ZYLOS_PACKAGE_ROOT/);
    assert.equal(calls.some(call => call.type === 'exec' && call.cmd === `${pm2Command} save 2>/dev/null`), false);
  });
});

test('printStep renders a hook warning and its diagnostic alongside existing step states', t => {
  const log = t.mock.method(console, 'log', () => {});
  const step = { step: 7, total: 9, name: 'post_upgrade_hook' };
  printStep({ ...step, status: 'done', message: 'upgrade.js' });
  printStep({ ...step, status: 'skipped', message: 'no post-upgrade hook' });
  printStep({ ...step, status: 'warning', message: 'upgrade.js', error: 'step-diagnostic-marker' });
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => line.replace(/\x1b\[[0-9;]*m/g, '').trim()), [
    '✓ [7/9] post_upgrade_hook (upgrade.js)',
    '○ [7/9] post_upgrade_hook (no post-upgrade hook)',
    '⚠ [7/9] post_upgrade_hook (upgrade.js)',
    'step-diagnostic-marker',
  ]);
});
