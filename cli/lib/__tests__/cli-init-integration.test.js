import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const initUrl = new URL('../../commands/init.js', import.meta.url).href;
const dashboardAccessUrl = new URL('../dashboard-access.js', import.meta.url).href;
const toolsUrl = new URL('../../../skills/comm-bridge/scripts/tool-paths.js', import.meta.url).href;
const runtimeSetupUrl = new URL('../runtime-setup.js', import.meta.url).href;
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'p6-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'z');
  fs.mkdirSync(path.join(root, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(home, 'empty-bin'));
  return { home, root };
}
function run({ home, root }, source, env = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, HOME: home, ZYLOS_DIR: root,
      CODEX_BIN: path.join(home, 'unavailable-codex'), PATH: path.join(home, 'empty-bin'), ...env },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

const upstreamNonce = '01234567-89ab-4cde-8fab-0123456789ab';
const upstreamFiles = [
  'upstreams.json',
  'upstreams-cache.json',
  'upstreams-cache.lock',
  'upstreams-cache.lock.recovery',
  `upstreams-cache.lock.${upstreamNonce}.owner`,
  `upstreams-cache.lock.recovery.${upstreamNonce}.owner`,
  `upstreams.json.123.${upstreamNonce}.tmp`,
  `upstreams-cache.json.123.${upstreamNonce}.tmp`,
];

function installState(t, { files = [], dirs = [], skills = false } = {}) {
  const context = fixture(t);
  const config = path.join(context.root, '.zylos');
  fs.mkdirSync(config);
  for (const file of files) fs.writeFileSync(path.join(config, file), '');
  for (const dir of dirs) fs.mkdirSync(path.join(config, dir));
  if (skills) fs.mkdirSync(path.join(context.root, '.claude', 'skills'), { recursive: true });
  return run(context, `
    import { detectInstallState } from ${JSON.stringify(initUrl)};
    console.log(JSON.stringify(detectInstallState()));
  `);
}

test('init treats a config directory containing only upstream files as fresh', t => {
  assert.equal(installState(t, { files: upstreamFiles }), 'fresh');
});

test('init preserves other installation markers alongside upstream files', t => {
  assert.equal(installState(t, { files: [...upstreamFiles, 'config.json'] }), 'incomplete');
  assert.equal(installState(t, { files: [...upstreamFiles, 'upstreams-cache.lock.backup'] }), 'incomplete');
  assert.equal(installState(t, { files: upstreamFiles, dirs: ['migrations'] }), 'incomplete');
  assert.equal(installState(t, { files: ['upstreams.json'], dirs: ['upstreams-cache.json'] }), 'incomplete');
  assert.equal(installState(t, { files: upstreamFiles, skills: true }), 'incomplete');
  assert.equal(installState(t, { files: [...upstreamFiles, 'components.json'], skills: true }), 'complete');
  assert.equal(installState(t), 'incomplete');
});

test('default init imports real migration ensure and preserves unreadable records', t => {
  for (const state of ['fresh', 'existing', 'unreadable']) {
    const context = fixture(t);
    fs.writeFileSync(path.join(context.root, 'memory', 'references.md'), '# References\n');
    const recordPath = path.join(context.root, '.zylos', 'migrations', 'references-layout-v1.json');
    if (state === 'unreadable') {
      fs.mkdirSync(path.dirname(recordPath), { recursive: true });
      fs.writeFileSync(recordPath, '{broken record');
    }
    const result = run(context, `
      import { ensureInitMemoryMigration } from ${JSON.stringify(initUrl)};
      const warnings = [];
      const options = { freshInstall: ${state === 'fresh'}, warn: text => warnings.push(text) };
      const first = await ensureInitMemoryMigration(options);
      const second = await ensureInitMemoryMigration(options);
      console.log(JSON.stringify({ first, second, warnings }));
    `);
    assert.deepEqual(result.first, result.second);
    assert.equal(result.first.state, state === 'fresh' ? 'done' : state === 'existing' ? 'pending' : 'unreadable');
    const bytes = fs.readFileSync(recordPath, 'utf8');
    if (state === 'unreadable') {
      assert.equal(bytes, '{broken record');
      assert.equal(result.warnings.length, 2);
      assert.match(result.warnings[0], /RECORD_UNREADABLE/);
    } else {
      const record = JSON.parse(bytes);
      assert.equal(record.createdBy, 'init');
      assert.equal(record.evidence?.kind ?? null, state === 'fresh' ? 'fresh_install' : null);
      assert.equal(record.attempts, 0);
      assert.deepEqual(result.warnings, []);
    }
  }
});

test('init starts services with PM2 installed in the same process', t => {
  const context = fixture(t);
  const bin = path.join(context.home, 'empty-bin');
  const calls = path.join(context.home, 'pm2-calls');
  const pm2Fixture = path.join(context.home, 'pm2-fixture');
  fs.mkdirSync(path.join(context.root, '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(context.root, 'pm2'));
  fs.writeFileSync(path.join(context.root, 'pm2', 'ecosystem.config.cjs'),
    'module.exports = { apps: [{ name: "test-service" }] };\n');
  fs.writeFileSync(pm2Fixture, `
#!/bin/sh
echo "$1" >> "${calls}"
if [ "$1" = jlist ]; then
  echo '[{"name":"test-service","pm2_env":{"status":"online"}}]'
fi
`.trimStart(), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `
#!/bin/sh
[ "$*" = 'install -g pm2' ] || exit 1
exec /bin/cp "${pm2Fixture}" "${path.join(bin, 'pm2')}"
`.trimStart(), { mode: 0o755 });

  const result = run(context, `
    import assert from 'node:assert/strict';
    import { startCoreServices } from ${JSON.stringify(initUrl)};
    import { optionalToolPath } from ${JSON.stringify(toolsUrl)};
    import { installGlobalPackage } from ${JSON.stringify(runtimeSetupUrl)};
    assert.equal(optionalToolPath('pm2'), null);
    assert.equal(installGlobalPackage('pm2'), true);
    console.log(JSON.stringify({ started: await startCoreServices({ noCaddy: true }) }));
  `, { PM2_HOME: path.join(context.home, 'pm2-home') });
  assert.equal(result.started, 1);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['delete', 'start', 'save', 'jlist']);
});

function dashboardRouteFixture(t, { noCaddy = false, validationFails = false } = {}) {
  const context = fixture(t);
  const caddyfile = path.join(context.root, 'http/Caddyfile');
  const startedWith = path.join(context.home, 'caddyfile-at-start');
  const original = 'http://localhost:3800 {\n}\n';
  for (const dir of ['.claude/skills', 'http', 'bin', 'pm2']) {
    fs.mkdirSync(path.join(context.root, dir), { recursive: true });
  }
  fs.writeFileSync(caddyfile, original);
  fs.writeFileSync(path.join(context.root, 'pm2/ecosystem.config.cjs'),
    'module.exports = { apps: [{ name: "caddy" }] };\n');
  fs.writeFileSync(path.join(context.root, 'bin/caddy'), `#!/bin/sh
[ "$1" = validate ] || exit 1
${validationFails ? 'echo "fixture rejected Caddyfile" >&2\nexit 1' : 'exit 0'}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(context.home, 'empty-bin/pm2'), `#!/bin/sh
case "$1" in
  reload) exit 1 ;;
  start) /bin/cp "${caddyfile}" "${startedWith}" ;;
  jlist) echo '[{"name":"caddy","pm2_env":{"status":"online"}}]' ;;
esac
`, { mode: 0o755 });
  const result = run(context, `
    import { startCoreServices } from ${JSON.stringify(initUrl)};
    import { printDashboardInfo } from ${JSON.stringify(dashboardAccessUrl)};
    const access = { zylosDir: ${JSON.stringify(context.root)}, noCaddy: ${noCaddy}, quiet: true };
    const startup = [];
    const summary = [];
    const log = console.log;
    console.log = message => startup.push(String(message));
    let started;
    try { started = await startCoreServices(access); }
    finally { console.log = log; }
    printDashboardInfo(access, message => summary.push(String(message)));
    console.log(JSON.stringify({ started, startup, summary }));
  `, { PM2_HOME: path.join(context.home, 'pm2-home') });
  return { ...result, original, startedWith: fs.readFileSync(startedWith, 'utf8') };
}

test('init starts Caddy with the Dashboard route already on disk', t => {
  const result = dashboardRouteFixture(t);
  assert.equal(result.started, 1);
  assert.match(result.startedWith, /# BEGIN zylos-component:dashboard/);
  assert.doesNotMatch(result.startup.join('\n'), /Dashboard route requires attention/);
});

test('init Dashboard summary gives a recovery command only when route setup fails', t => {
  const failed = dashboardRouteFixture(t, { validationFails: true });
  assert.equal(failed.started, 1);
  assert.equal(failed.startedWith, failed.original);
  assert.match(failed.summary.find(line => line.includes('zylos init')) ?? '',
    /public Dashboard entry could not be configured.*fixture rejected Caddyfile\. Run "zylos init"/);

  const done = dashboardRouteFixture(t);
  assert.doesNotMatch(done.summary.join('\n'), /public Dashboard entry could not be configured/);

  const skipped = dashboardRouteFixture(t, { noCaddy: true });
  assert.equal(skipped.startedWith, skipped.original);
  assert.doesNotMatch(skipped.summary.join('\n'), /public Dashboard entry could not be configured/);
});

test('init recognizes configured tmux and PM2 outside PATH', t => {
  const context = fixture(t);
  const bin = path.join(context.home, 'empty-bin');
  const configDir = path.join(context.root, '.zylos');
  const tmux = path.join(context.home, 'configured-tmux');
  const pm2 = path.join(context.home, 'configured-pm2');
  for (const file of [tmux, pm2, path.join(bin, 'git'), path.join(bin, 'which')]) {
    fs.writeFileSync(file, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'config.json'),
    JSON.stringify({ tool_path_tmux: tmux, tool_path_pm2: pm2 }));

  const messages = run(context, `
    import { initCommand } from ${JSON.stringify(initUrl)};
    const stop = new Error('End after prerequisite checks');
    const messages = [];
    const log = console.log;
    console.log = message => {
      messages.push(String(message));
      if (messages.at(-1).includes('PM2 installed')) throw stop;
    };
    try {
      await initCommand(['--yes']);
      throw new Error('Init did not report PM2 installed');
    } catch (error) {
      if (error !== stop) throw error;
    } finally {
      console.log = log;
    }
    console.log(JSON.stringify(messages));
  `);
  assert.ok(messages.some(message => message.includes('tmux installed')));
  assert.ok(messages.some(message => message.includes('PM2 installed')));
  assert.doesNotMatch(messages.join('\n'), /Installing tmux|Installing pm2/);
});

// Real init asset/hook generation with private HOME/ZYLOS_DIR and an empty PATH;
// Codex is unavailable, with no real runtime, PM2, tmux or database reached.
// Run for init assets or model-threshold migration changes; unrelated work may
// skip. The official runner isolates PM2_HOME/short TMPDIR; fixtures are removed.
test('init template generator migrates legacy thresholds, prepares dual hooks and reports unavailable native trust', t => {
  const context = fixture(t);
  const instruction = path.join(context.root, 'instructions.md');
  fs.writeFileSync(instruction, '# Fixture instructions\n');
  fs.writeFileSync(path.join(context.root, 'CLAUDE.md'), '# Fixture instructions\n');
  const configPath = path.join(context.root, '.zylos', 'config.json');
  const config = JSON.stringify({ runtime: 'claude', session_mode: 'multi', new_session_threshold: 30, keep: true });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, config);
  const result = run(context, `
    import { prepareInitRuntimeAssets, syncSettingsHooksAfterTemplateDeploy } from ${JSON.stringify(initUrl)};
    await syncSettingsHooksAfterTemplateDeploy();
    const result = await prepareInitRuntimeAssets({ instruction: () => ${JSON.stringify(instruction)} });
    console.log(JSON.stringify(result));
  `);
  assert.deepEqual(result.completed, ['claude.instructions', 'claude.hooks', 'codex.instructions']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].item, 'codex.hooks');
  assert.match(result.failed[0].message, /unavailable-codex ENOENT/);
  const claude = JSON.parse(fs.readFileSync(path.join(context.root, '.claude', 'settings.json'), 'utf8'));
  const codex = JSON.parse(fs.readFileSync(path.join(context.root, '.codex', 'hooks.json'), 'utf8'));
  for (const hooks of [claude.hooks, codex.hooks]) {
    const commands = hooks.SessionStart.flatMap(group => group.hooks.map(hook => hook.command));
    assert.ok(commands.some(command => command.includes('session-start-orchestrator.js')));
  }
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop']) {
    assert.ok(codex.hooks[event].flatMap(group => group.hooks)
      .some(hook => hook.command.endsWith('/hook-activity.js')), `missing nondefault Codex ${event} activity hook`);
  }
  assert.equal(fs.existsSync(path.join(context.root, '.codex', 'hooks.trust.json')), false);
  // Hook sync pins the legacy value to the saved native model. Atomic config
  // writes preserve fields, not the input JSON's whitespace.
  assert.equal(typeof claude.model, 'string');
  assert.ok(claude.model.length > 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    ...JSON.parse(config),
    model_rotation_thresholds: { claude: { [claude.model]: 30 } },
  });
});
