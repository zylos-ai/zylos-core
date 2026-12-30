import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchEnvironment, writeSessionLaunchScript } from '../session-command.js';
import { getRuntime } from '../index.js';
import { resolveCodexBypassPermissions } from '../codex/hooks.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runLaunchScript(t, { root, env, childCode, shellEnv = {} }) {
  const script = writeSessionLaunchScript({ root, env, multi: false,
    command: process.execPath, args: ['-e', childCode],
  });
  t.after(() => script.cleanup());
  const result = JSON.parse(execFileSync('/bin/sh', [script.file], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin', ...shellEnv, ZYLOS_RUN_ID: 'fixture', ZYLOS_MODEL_CONFIG: '{}' },
    encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  }));
  assert.equal(fs.existsSync(script.file), false);
  return result;
}

// Integration boundary: fixed environment from the real Claude adapter ->
// environment policy -> generated shell -> Node child, with no tmux, PM2,
// database or native runtime. Run when runtime fixed values, environment
// precedence, clean/compat selection or launch-script environment serialization
// change. Otherwise these cases can be skipped in a targeted run.
// Each case constructs its parent environment with a temporary HOME and
// supplies it explicitly instead of reading process.env for those values.
// Run only in an isolated environment under a dedicated test OS user, never
// against live resources: isolate HOME, ZYLOS_DIR, PM2_HOME and a short TMPDIR,
// use a private tmux socket and test database, and set TZ=Asia/Singapore.
for (const [mode, modeDotenv] of [['clean', ''], ['compat', 'ZYLOS_CLEAN_ENV=false\n']]) {
  for (const [source, parentEnv, sourceDotenv] of [
    ['missing', {}, ''],
    ['parent=0', { DISABLE_AUTOUPDATER: '0' }, ''],
    ['dotenv allowlist=0', {}, 'ZYLOS_TMUX_ENV=DISABLE_AUTOUPDATER\nDISABLE_AUTOUPDATER=0\n'],
  ]) {
    test(`Claude ${mode} launch disables auto-updates (${source})`, async t => {
      const root = fixture(t);
      fs.mkdirSync(path.join(root, '.zylos'));
      fs.writeFileSync(path.join(root, '.zylos', 'runtime-env.manifest'), '');
      fs.writeFileSync(path.join(root, '.env'), modeDotenv + sourceDotenv);
      const { launch } = await getRuntime('claude');
      const processEnv = { HOME: root, PATH: '/usr/bin:/bin', LAUNCH_ENV_COMPAT_PROBE: '1', ...parentEnv };
      const env = launchEnvironment(root, processEnv, { runtimeEnv: launch.env });
      assert.equal(Object.hasOwn(env, 'LAUNCH_ENV_COMPAT_PROBE'), mode === 'compat');
      const child = runLaunchScript(t, {
        root, env, shellEnv: processEnv,
        childCode: 'process.stdout.write(JSON.stringify(process.env.DISABLE_AUTOUPDATER ?? null))',
      });
      assert.deepEqual({ launch: env.DISABLE_AUTOUPDATER, child }, { launch: '1', child: '1' });
    });
  }
}

test('Codex Apps opt-in follows the launch environment and honors local overrides', async t => {
  const root = fixture(t);
  const { launch } = await getRuntime('codex');
  const processEnv = { HOME: root, PATH: '/bin' };
  const disablesApps = () => {
    const env = launchEnvironment(root, processEnv, { runtimeEnv: launch.env });
    return launch.buildArgs({ runtime: 'codex', mode: 'default' }, { root, env }).includes('features.apps=false');
  };
  assert.equal(disablesApps(), true);
  fs.writeFileSync(path.join(root, '.env'), 'CODEX_APPS_MODE=inherit\n');
  assert.equal(disablesApps(), false);
  fs.unlinkSync(path.join(root, '.env'));
  processEnv.CODEX_APPS_MODE = 'inherit';
  assert.equal(disablesApps(), false);
  for (const value of ['off', '', 'invalid']) {
    fs.writeFileSync(path.join(root, '.env'), `CODEX_APPS_MODE=${value}\n`);
    assert.equal(disablesApps(), true);
  }
});

for (const socketDirectory of [undefined, '', '/tmp/private tmux sockets']) {
  test(`clean launch environment inherits a ${socketDirectory === undefined ? 'missing' : socketDirectory === '' ? 'blank' : 'configured'} tmux directory`, t => {
    const root = fixture(t);
    const processEnv = { HOME: root, PATH: '/bin', TMUX: '/tmp/parent.sock,1,0', TMUX_PANE: '%1' };
    if (socketDirectory !== undefined) processEnv.TMUX_TMPDIR = socketDirectory;
    const env = launchEnvironment(root, processEnv);
    if (socketDirectory) assert.equal(env.TMUX_TMPDIR, socketDirectory);
    else assert.equal(Object.hasOwn(env, 'TMUX_TMPDIR'), false);
    assert.equal(Object.hasOwn(env, 'TMUX'), false);
    assert.equal(Object.hasOwn(env, 'TMUX_PANE'), false);
    assert.equal(env.ZYLOS_DIR, root);
  });
}

for (const mode of ['default', 'override']) {
  test(`Codex ${mode} launch respects the project permission opt-out`, async t => {
    const root = fixture(t);
    const { launch } = await getRuntime('codex');
    const config = { runtime: 'codex', mode, ...(mode === 'override' ? { model: 'fixture', effort: 'high' } : {}) };
    const flag = '--dangerously-bypass-approvals-and-sandbox';
    const expected = launch.buildArgs(config, { root, bypassPermissions: true });
    assert.equal(expected.includes(flag), true);
    const key = 'CODEX_BYPASS_PERMISSIONS';
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    for (const [file, inherited, bypass] of [
      [undefined, undefined, true], ['', undefined, true], ['invalid', undefined, true],
      ['true', undefined, true], ['false', undefined, false], [undefined, 'false', false],
      ['true', 'false', true], ['false', 'true', false], ['false', '', false],
      ['', 'false', true], ['invalid', 'false', true], ['FALSE', 'false', true],
    ]) {
      if (inherited === undefined) delete process.env[key];
      else process.env[key] = inherited;
      fs.writeFileSync(path.join(root, '.env'), file === undefined ? '' : `export ${key}="${file}" # fixture\n`);
      const label = `file=${file} inherited=${inherited}`;
      assert.equal(resolveCodexBypassPermissions(root), bypass, label);
      const env = launchEnvironment(root, process.env, { runtimeEnv: launch.env });
      const args = launch.buildArgs(config, { root, env });
      assert.deepEqual(args, bypass ? expected : expected.filter(arg => arg !== flag), label);
    }
  });
}

// Integration boundary: real dotenv -> environment policy -> generated shell ->
// a Node child, with no tmux, PM2, database or native runtime. Run when dotenv
// parsing, tmux socket-directory inheritance or launch-script environment serialization changes; skip otherwise.
// The runner isolates HOME, ZYLOS_DIR, PM2_HOME and short TMPDIR before imports.
// Run only in an isolated environment under a dedicated test OS user, never
// against live resources: isolate HOME, ZYLOS_DIR, PM2_HOME and a short TMPDIR,
// use a private tmux socket and test database, and set TZ=Asia/Singapore.
test('session launch script passes parsed dotenv values to a real child', t => {
  const root = fixture(t);
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(process.env[key]?.startsWith(os.tmpdir().split('/zylos-tests-')[0] + '/zylos-tests-'), key);
  }
  console.log('isolated launch paths', JSON.stringify(Object.fromEntries(
    ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR'].map(key => [key, process.env[key]]))));
  fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_TMUX_ENV=EXPORTED,COMMENTED\nexport EXPORTED="fixture # literal"\nCOMMENTED=first\nCOMMENTED=last # comment\n');
  const socketDirectory = path.join(root, 'tmux sockets');
  const env = launchEnvironment(root, { HOME: process.env.HOME, PATH: '/bin', TMUX_TMPDIR: socketDirectory });
  const result = runLaunchScript(t, { root, env,
    shellEnv: { ...process.env, TMUX: '/tmp/parent.sock,1,0' },
    childCode: 'process.stdout.write(JSON.stringify({exported:process.env.EXPORTED,commented:process.env.COMMENTED,root:process.cwd(),tmuxTmpdir:process.env.TMUX_TMPDIR,tmux:process.env.TMUX}))',
  });
  assert.equal(result.exported, 'fixture # literal');
  assert.equal(result.commented, 'last');
  assert.equal(result.root, root);
  assert.equal(result.tmuxTmpdir, socketDirectory);
  assert.equal(Object.hasOwn(result, 'tmux'), false);
});

for (const clean of [true, false]) {
  test(`agent PATH starts with the configured ZYLOS_DIR bin in ${clean ? 'clean' : 'compat'} mode`, t => {
    const home = fixture(t);
    const root = path.join(home, 'custom root');
    fs.mkdirSync(root);
    if (!clean) fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_CLEAN_ENV=false\n');
    const bin = path.join(root, 'bin');
    const env = launchEnvironment(root, { HOME: home, PATH: ['/usr/bin', bin, '/bin'].join(path.delimiter) });
    const entries = env.PATH.split(path.delimiter);
    assert.equal(entries[0], bin);
    assert.equal(entries.filter(entry => entry === bin).length, 1);
    assert.ok(entries.includes('/usr/bin'));
  });
}
