import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseDotenv } from 'dotenv';
import { declaredInstallation, isSensitiveMount } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { launchEnvironment } from '../runtime/session-command.js';
import { componentShareDirectory } from '../sandbox/share.js';
import { componentMountArgs } from '../sandbox/mounts.js';
import { probeSandboxSupport } from '../sandbox/probe.js';
import { hashComponentProfile, previewComponentProfile, readComponentProfile, validateComponentProfile } from '../sandbox/profile.js';
import { parseProcStat, prepareSandboxSocketDir, readBootId, readProcStat, readSandboxRun, removeSandboxRun, verifySandboxRunIdentity, writeSandboxRun } from '../sandbox/run-record.js';
import { allows, deniedGrant } from '../sandbox/policy.js';
import { classifySandboxExit, componentHookProcess, projectedEnvironment, spawnComponentSandbox, waitForSandboxChild } from '../sandbox/runner.js';
import { UPGRADE_BLOCKED_EXIT } from '../sandbox/admission.js';
import { componentSandboxCommand } from '../sandbox/component-command.js';
import { startSandboxGateway } from '../sandbox/host-gateway.js';
import { gatewayRequest } from '../sandbox/gateway-client.js';
import { listen } from '../sandbox/gateway-http.js';
import { findService } from '../sandbox/upgrade-transaction.js';

test('persistent HOME requires a boolean opt-in in the sandbox manifest', () => {
  for (const sandbox of [{ persistent_home: true }, { persistent_home: 'true' },
    { persistent_home: 1 }, {}, undefined, 'true', true, [true]]) {
    assert.equal(declaredInstallation({ sandbox }).persistentHome, sandbox?.persistent_home === true);
  }
  assert.equal(declaredInstallation({}).persistentHome, false);
});

function fixture(t) {
  // Sandbox instance roots cannot live under the sandbox's /dev mount.
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp.startsWith('/dev/') ? '/tmp' : temp, 'sandbox-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('sandbox probe returns actionable codes and preserves unknown diagnostics', () => {
  const find = () => '/usr/bin/bwrap';
  const unsupported = probeSandboxSupport({
    platform: 'linux', find, read: () => null,
    spawn: (_, args) => {
      assert.deepEqual(args.slice(-4), ['--remount-ro', '/', '--', '/bin/true']);
      return { status: 1, stderr: 'unsupported --remount-ro' };
    },
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.stderr, 'unsupported --remount-ro');
  const blocked = () => ({ status: 1, stderr: 'bwrap: Operation not permitted\n' });
  assert.equal(probeSandboxSupport({ platform: 'linux', find: () => null }).code, 'BWRAP_NOT_FOUND');
  assert.equal(probeSandboxSupport({ platform: 'linux', find, read: () => '0', spawn: assert.fail }).code, 'USERNS_DISABLED');
  const read = file => file.endsWith('apparmor_restrict_unprivileged_userns') ? '1' : null;
  const apparmor = probeSandboxSupport({ platform: 'linux', find, read, spawn: blocked });
  assert.equal(apparmor.code, 'APPARMOR_BLOCKED');
  assert.match(apparmor.repair, /abi <abi\/4\.0>,\ninclude <tunables\/global>/);
  assert.match(apparmor.repair, /apparmor_parser -r/);
  assert.doesNotMatch(apparmor.repair, /sysctl/);
  assert.deepEqual(probeSandboxSupport({ platform: 'linux', find, read: () => null, spawn: blocked }),
    { ok: false, code: 'UNKNOWN', repair: null, exitCode: 1, stderr: blocked().stderr });
});

test('sandbox probe accepts only Node release lines with native proxy support', () => {
  const probe = (nodeVersion, find) => probeSandboxSupport({
    platform: 'linux', nodeVersion, find, read: () => null, spawn: () => ({ status: 0 }),
  });
  for (const version of ['20.20.0', '22.20.9', '23.11.0', '24.4.0']) {
    const result = probe(version, assert.fail);
    assert.equal(result.ok, false, version);
    assert.equal(result.code, 'NODE_VERSION_UNSUPPORTED', version);
    assert.ok(result.repair, version);
  }
  for (const version of ['22.21.0', '22.23.5', '24.5.0', '24.23.0', '25.0.0']) {
    assert.equal(probe(version, () => '/usr/bin/bwrap').ok, true, version);
  }
});

test('sandbox environment turns on native Node proxy handling for the child', () => {
  const env = projectedEnvironment('/unused', { name: 'sample', env: { allowNames: [] } }, {});
  assert.equal(JSON.parse(env.json).NODE_USE_ENV_PROXY, '1');
  assert.match(env.dotenv, /^NODE_USE_ENV_PROXY=1$/m);
});

test('sandbox dotenv round-trips values whose quote choices interact across lines', t => {
  const root = fixture(t);
  const values = { K: 'a #b\\', N: '#x' };
  fs.writeFileSync(path.join(root, '.env'), `K="${values.K}"\nN='${values.N}'\n`);
  const profile = { name: 'sample', env: { allowNames: ['K', 'N'] } };

  const { json, dotenv } = projectedEnvironment(root, profile, {});
  const parsed = parseDotenv(dotenv);
  assert.deepEqual(parsed, JSON.parse(json));
  assert.equal(parsed.K, values.K);
  assert.equal(parsed.N, values.N);
});

test('sandbox dotenv reports only the key when the greedy quote choices fail', t => {
  const root = fixture(t);
  // The input uses a viable quoting for K that greedy selection does not revisit.
  fs.writeFileSync(path.join(root, '.env'), 'K="a #b\\"\nN=\'#x\\n` y\'\n');
  const profile = { name: 'sample', env: { allowNames: ['K', 'N'] } };

  assert.throws(() => projectedEnvironment(root, profile, {}), {
    code: 'INVALID_SANDBOX_ENV',
    message: 'Cannot serialize sandbox environment variable N',
  });
});

test('public egress wildcard is a saved profile rule and cannot be derived from a denial', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  profile.enabled = true;
  profile.network.allowDomains = ['*'];
  const validated = validateComponentProfile(profile, { root });
  assert.equal(allows(validated, { source: 'network', key: 'any-public.example' }), true);
  for (const target of ['*', '*.example.com']) {
    assert.equal(deniedGrant({ action: 'network.connect', target }), null);
  }
});

test('component claims are previewed without granting requested Dashboard or control permissions', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'SKILL.md'), [
    '---', 'sandbox:', '  autoUpgrade: true', '  control:', '    allowActions: [run]',
    '  dashboard_api:', '    - instance.read', '    - future.read',
    '    - action: groups.read', '      scope: own_channel',
    '    - action: groups.control', '      scope: own_channel', '---',
  ].join('\n'));
  const preview = previewComponentProfile(root, 'sample', root);
  assert.equal(preview.profile.autoUpgrade, false);
  assert.deepEqual(preview.profile.control.allowActions, []);
  assert.deepEqual(preview.profile.messaging.outboundChannels, ['sample']);
  assert.deepEqual(preview.profile.dashboardApi, [{ action: 'instance.read' }]);
  assert.deepEqual(preview.dashboardApi, [
    { action: 'instance.read', selected: true, requested: false },
    { action: 'groups.read', scope: { channel: 'sample' }, selected: false, requested: true },
    { action: 'groups.control', scope: { channel: 'sample' }, selected: false, requested: true },
  ]);
});

test('profile preview and host grants do not probe sandbox support', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-preview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'SKILL.md'), '---\nname: sample\nlifecycle:\n  service:\n    entry: service.js\nsandbox:\n---\n');
  const probeModule = new URL('../sandbox/probe.js', import.meta.url).href;
  const profileModule = new URL('../sandbox/profile.js', import.meta.url).href;
  const hostModule = new URL('../sandbox/host-component.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    mock.module(${JSON.stringify(probeModule)}, { namedExports: {
      ...await import(${JSON.stringify(probeModule)}),
      probeSandboxSupport: () => assert.fail('Profile preview must not probe sandbox support'),
    } });
    const { previewComponentProfile } = await import(${JSON.stringify(profileModule)});
    const { hostComponentGrants } = await import(${JSON.stringify(hostModule)});
    const root = process.env.ZYLOS_DIR;
    const preview = previewComponentProfile(root, 'sample', root);
    assert.deepEqual(preview.manifest, { service: true, sandboxSection: true, systemPackages: null, persistentHome: false });
    assert.equal(preview.profile.enabled, false);
    assert.deepEqual(hostComponentGrants({ name: 'sample', skillDir: root, profile: null }, { root }),
      { dashboardApi: [{ action: 'instance.read' }], autoUpgrade: false });
  `;
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script],
    { env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('profile parser rejects unknown keys, wrong types, and mounts overlapping protected paths', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  const dir = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'sample.json'), JSON.stringify(profile), { mode: 0o600 });
  assert.deepEqual(readComponentProfile(root, 'sample'), profile);
  const invalid = draft => assert.throws(() => validateComponentProfile(draft, { root }),
    { code: 'INVALID_SANDBOX_PROFILE' });
  invalid({ ...profile, mount: { ...profile.mount, bwrapArgs: [] } });
  invalid({ ...profile, enabled: 'true' });
  invalid({ ...profile, schemaVersion: 2 });
  for (const scope of ['own_channel', { channel: 5 }, { channel: 'openmax', region: 'example' }]) {
    invalid({ ...profile, dashboardApi: [{ action: 'groups.read', scope }] });
  }
  // The host components' socket directory is as unmountable as the control plane: the entry there trusts the caller.
  for (const file of ['relative', '/srv/../tmp', path.join(root, 'sandbox/run'), path.join(root, 'sock'),
    path.join(root, 'sock/dashboard.sock'), root, path.dirname(root)]) {
    invalid({ ...profile, mount: { ...profile.mount, extraReadOnly: [file] } });
  }
  assert.equal(hashComponentProfile(profile), hashComponentProfile({ autoUpgrade: false, ...profile }));
});

test('Core enforces mount restrictions for both access modes and canonical paths', t => {
  const root = fixture(t);
  const external = fixture(t);
  const pm2 = path.join(root, 'pm2-state');
  const runtime = path.join(external, 'user-runtime');
  const previous = { PM2_HOME: process.env.PM2_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.PM2_HOME;
  delete process.env.XDG_RUNTIME_DIR;
  const { profile } = previewComponentProfile(root, 'sample', root);
  const validate = (field, file) => validateComponentProfile({
    ...profile, mount: { ...profile.mount, [field]: [file] },
  }, { root });
  const refuse = (field, file) => assert.throws(() => validate(field, file), error =>
    error.code === 'INVALID_SANDBOX_PROFILE' && error.message.includes(file));

  for (const field of ['extraReadOnly', 'extraReadWrite']) {
    for (const file of [path.join(os.homedir(), '.pm2'), '/var/run/docker.sock', '/run/docker.sock', `/run/user/${process.getuid()}`,
      ...['activity-monitor', 'comm-bridge', 'scheduler', 'web-console', 'components/dashboard']
        .map(dir => path.join(root, dir))]) refuse(field, file);
    assert.doesNotThrow(() => validate(field, runtime));
  }

  fs.mkdirSync(pm2);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(pm2, alias);
  process.env.PM2_HOME = alias;
  process.env.XDG_RUNTIME_DIR = runtime;
  for (const field of ['extraReadOnly', 'extraReadWrite']) {
    for (const file of [pm2, path.join(alias, 'child'), runtime]) refuse(field, file);
  }
  assert.doesNotThrow(() => validate('extraReadWrite', path.join(external, 'data')));

  const packageRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  t.mock.method(os, 'homedir', () => path.dirname(packageRoot));
  assert.equal(isSensitiveMount(packageRoot, { root, home: os.homedir() }), false);
  for (const file of [packageRoot, path.join(packageRoot, 'cli'),
    ...['.claude', '.claude/skills/sample', 'pm2', 'bin', 'components/sample'].map(dir => path.join(root, dir))]) {
    refuse('extraReadWrite', file);
    assert.doesNotThrow(() => validate('extraReadOnly', file));
  }
});

test('Core rejects credential mounts in both access modes and allows unrelated paths', t => {
  const root = fixture(t);
  const home = fixture(t);
  t.mock.method(os, 'homedir', () => home);
  const { profile } = previewComponentProfile(root, 'sample', root);
  const alias = path.join(fixture(t), 'alias');
  const claude = path.join(home, '.claude');
  const codexTarget = fixture(t);
  fs.mkdirSync(claude);
  fs.symlinkSync(claude, alias);
  fs.symlinkSync(codexTarget, path.join(home, '.codex'));

  const blocked = [path.join(root, '.env'), claude, path.join(home, '.claude.json'), path.join(home, '.codex'),
    path.join(home, '.gemini'), path.join(home, '.config/antigravity'), path.join(claude, '.credentials.json'),
    path.join(home, '.config'), alias, codexTarget];
  const allowed = [path.join(fixture(t), 'data'), ...['.claude-other', '.codexx', '.config/foo'].map(dir => path.join(home, dir))];
  for (const field of ['extraReadOnly', 'extraReadWrite']) {
    const validate = file => validateComponentProfile({ ...profile, mount: { ...profile.mount, [field]: [file] } }, { root });
    for (const file of blocked) {
      assert.throws(() => validate(file), { code: 'INVALID_SANDBOX_PROFILE', message: /credentials/ }, file);
    }
    for (const file of allowed) assert.doesNotThrow(() => validate(file));
  }
});

for (const mode of ['env', 'inherit', 'compat']) {
  test('Core resolves credential mount settings in ' + mode + ' mode', t => {
    const root = fixture(t);
    const home = fixture(t);
    const projectedHome = fixture(t);
    const hostCodex = path.join(home, 'custom-codex');
    const hostClaude = path.join(home, 'custom-claude');
    const projectedClaude = path.join(projectedHome, 'custom-claude');
    const previous = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    t.mock.method(os, 'homedir', () => home);
    const manifestDir = path.join(root, '.zylos');
    fs.mkdirSync(manifestDir);
    const manifest = path.join(manifestDir, 'runtime-env.manifest');
    const dotenv = path.join(root, '.env');
    const { profile } = previewComponentProfile(root, 'sample', root);
    const validate = file => validateComponentProfile({
      ...profile, mount: { ...profile.mount, extraReadOnly: [file] },
    }, { root });
    const refuse = file => assert.throws(() => validate(file),
      { code: 'INVALID_SANDBOX_PROFILE', message: /credentials/ }, file);
    const relativeCodex = path.join(root, 'shared', 'codex');
    const vars = `CODEX_HOME=shared/codex\nCLAUDE_CONFIG_DIR=${projectedClaude}\nHOME=${projectedHome}\n`;
    const directives = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME'];
    if (mode === 'inherit') {
      process.env.CODEX_HOME = 'shared/codex';
      process.env.CLAUDE_CONFIG_DIR = hostClaude;
      fs.writeFileSync(manifest, 'inherit CODEX_HOME\ninherit CLAUDE_CONFIG_DIR\n');
      fs.writeFileSync(dotenv, '');
      const launchEnv = launchEnvironment(root);
      assert.equal(launchEnv.CODEX_HOME, 'shared/codex');
      assert.equal(launchEnv.CLAUDE_CONFIG_DIR, hostClaude);
      refuse(relativeCodex);
      refuse(hostClaude);
      return;
    }

    delete process.env.CODEX_HOME;
    delete process.env.CLAUDE_CONFIG_DIR;
    fs.writeFileSync(manifest, directives.map(key => 'env ' + key).join('\n'));
    fs.writeFileSync(dotenv, mode === 'compat'
      ? 'ZYLOS_CLEAN_ENV=false\nZYLOS_TMUX_ENV=' + directives.join(',') + '\n' + vars
      : vars);
    for (const file of [relativeCodex, path.dirname(relativeCodex), projectedClaude,
      path.join(home, '.claude'), path.join(projectedHome, '.claude')]) refuse(file);

    process.env.CODEX_HOME = hostCodex;
    process.env.CLAUDE_CONFIG_DIR = hostClaude;
    for (const file of [hostCodex, hostClaude, relativeCodex, projectedClaude]) refuse(file);
  });
}

test('a profile can use a mount when PM2_HOME is unset', t => {
  const root = fixture(t);
  const previous = process.env.PM2_HOME;
  delete process.env.PM2_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.PM2_HOME;
    else process.env.PM2_HOME = previous;
  });
  const { profile } = previewComponentProfile(root, 'sample', root);
  const mount = path.join(root, 'data');
  fs.mkdirSync(mount);
  profile.mount.extraReadOnly = [mount];
  const checked = validateComponentProfile(profile, { root });
  assert.deepEqual(checked.mount.extraReadOnly, [mount]);
});

for (const type of ['control plane', 'runtime credentials', 'instance credentials']) {
  test('a saved profile with a mount overlapping ' + type + ' blocks startup and remains on disk', async t => {
    const root = fixture(t);
    const { profile } = previewComponentProfile(root, 'sample', root);
    profile.enabled = true;
    const blocked = type === 'control plane' ? path.join(root, 'activity-monitor')
      : type === 'runtime credentials' ? path.join(os.homedir(), '.claude') : path.join(root, '.env');
    profile.mount.extraReadOnly = [blocked];
    const dir = path.join(root, 'sandbox/profiles/components');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'sample.json');
    const contents = JSON.stringify(profile);
    fs.writeFileSync(file, contents, { mode: 0o600 });
    const runner = new URL('../sandbox/runner.js', import.meta.url).href;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { runComponentSandbox } from ${JSON.stringify(runner)};
      await runComponentSandbox({ root: process.argv[1], name: 'sample', id: 'sample-run', command: 'true' }, {
        probe: () => ({ ok: true }),
        alert: message => console.log(message),
        gateway: () => { throw new Error('Unexpected gateway registration'); },
      });
    `, root], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let notice = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { notice += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const { code, error } = await waitForSandboxChild(child);
    assert.ifError(error);
    assert.equal(code, 1, stderr);
    assert.match(notice, /INVALID_SANDBOX_PROFILE/);
    assert.ok(notice.includes(blocked), stderr);
    assert.match(notice, type === 'control plane' ? /control-plane path/ : /credentials/);
    assert.doesNotMatch(notice + stderr, /Unexpected gateway registration/);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  });
}

test('only temporary component homes get a notice for services and hooks', t => {
  const root = fs.realpathSync(fixture(t));
  for (const dir of ['.claude/skills/sample', 'components/sample']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const { profile } = previewComponentProfile(root, 'sample', root);
  const home = '/home/component';
  const notice = home + '/README-TEMPORARY';
  for (const hook of [false, true]) {
    profile.mount.persistentHome = false;
    const temporary = componentMountArgs(root, profile, path.join(root, 'sock'), { hook });
    const index = temporary.indexOf(notice);
    assert.ok(index >= 4);
    assert.deepEqual(temporary.slice(index - 4, index - 1), ['--tmpfs', home, '--ro-bind']);
    assert.equal(path.basename(temporary[index - 1]), 'README-TEMPORARY');
    assert.ok(fs.statSync(temporary[index - 1]).isFile());

    profile.mount.persistentHome = true;
    const persistent = componentMountArgs(root, profile, path.join(root, 'sock'), { hook });
    const target = persistent.lastIndexOf(home);
    assert.deepEqual(persistent.slice(target - 2, target), ['--bind', path.join(root, 'components/sample/sandbox-home')]);
    assert.ok(!persistent.includes(notice));
  }
});

test('services and hooks mount the private component share after temporary filesystems', t => {
  const root = fs.realpathSync(fixture(t));
  for (const dir of ['.claude/skills/sample', 'components/sample', '.zylos/staging/sample-test']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const { profile } = previewComponentProfile(root, 'sample', root);
  const socket = path.join(root, 'sock');
  const share = path.join(root, 'workspace/share/sample');
  const staged = componentMountArgs(root, { name: 'sample' }, socket, { staging: 'sample-test' });
  assert.ok(!staged.includes(share));
  assert.ok(!staged.includes('ZYLOS_EXEC_CWD'));
  assert.equal(fs.existsSync(share), false);

  profile.mount.extraReadOnly = [];
  const extra = fs.realpathSync('/etc/hosts');
  profile.mount.extraReadOnly = [extra];
  for (const hook of [false, true]) {
    const args = componentMountArgs(root, profile, socket, { hook });
    const bind = args.indexOf(share) - 1;
    assert.deepEqual(args.slice(bind, bind + 6), ['--bind', share, share, '--setenv', 'ZYLOS_EXEC_CWD', share]);
    assert.equal(args.filter(arg => arg === share).length, 3);
    assert.ok(bind > args.indexOf('/tmp'));
    assert.ok(bind > args.lastIndexOf('/home/component'));
    assert.ok(bind + 5 < args.indexOf(extra));
  }
  for (const dir of [path.dirname(share), share]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.chmodSync(share, 0o750);
  assert.equal(componentShareDirectory(root, 'sample'), share);
  assert.equal(fs.statSync(share).mode & 0o777, 0o750);
});

test('component shares reject invalid names, symlinks and non-directories', t => {
  const root = fs.realpathSync(fixture(t));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  const parent = path.join(workspace, 'share');
  const target = path.join(parent, 'sample');
  assert.throws(() => componentShareDirectory(root, '../outside'), { code: 'INVALID_SANDBOX_PROFILE' });
  fs.symlinkSync(outside, parent);
  assert.throws(() => componentShareDirectory(root, 'sample'), error => error.message.includes(parent));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(parent);
  fs.mkdirSync(parent);
  fs.symlinkSync(outside, target);
  assert.throws(() => componentShareDirectory(root, 'sample'), error => error.message.includes(target));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(target);
  fs.writeFileSync(target, '');
  assert.throws(() => componentShareDirectory(root, 'sample'), error => error.message.includes(target));

  const linkedRoot = fs.realpathSync(fixture(t));
  fs.symlinkSync(outside, path.join(linkedRoot, 'workspace'));
  const linkedShare = path.join(outside, 'share/sample');
  assert.equal(componentShareDirectory(linkedRoot, 'sample'), linkedShare);
  assert.ok(fs.lstatSync(linkedShare).isDirectory());
});

test('extra mounts cannot equal, contain or descend from a component share', t => {
  const root = fs.realpathSync(fixture(t));
  for (const dir of ['.claude/skills/sample', 'components/sample']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const share = componentShareDirectory(root, 'sample');
  const child = path.join(share, 'child');
  fs.mkdirSync(child);
  const { profile } = previewComponentProfile(root, 'sample', root);
  for (const field of ['extraReadOnly', 'extraReadWrite']) {
    for (const mount of [share, path.dirname(share), child]) {
      profile.mount[field] = [mount];
      assert.throws(() => componentMountArgs(root, profile, path.join(root, 'sock')), /overlaps the component share directory/);
    }
    profile.mount[field] = [];
  }
});

test('ordinary runtime checks component mount boundaries', t => {
  const root = fs.realpathSync(fixture(t));
  const code = path.join(root, '.claude/skills/sample');
  const data = path.join(root, 'components/sample');
  for (const dir of [code, data]) fs.mkdirSync(dir, { recursive: true });
  const { profile } = previewComponentProfile(root, 'sample', root);
  const mount = path.join(root, 'sock');
  profile.mount.extraReadWrite = [code];
  assert.throws(() => componentMountArgs(root, profile, mount), { code: 'INVALID_SANDBOX_PROFILE' });
  profile.mount.extraReadWrite = [];
  assert.doesNotThrow(() => componentMountArgs(root, profile, mount));
});

test('runner refuses registered code outside the Zylos directory before gateway admission', { skip: process.platform !== 'linux' }, t => {
  const parent = fs.realpathSync(fixture(t));
  const root = path.join(parent, 'instance');
  const code = path.join(parent, 'external-skill');
  const profiles = path.join(root, 'sandbox/profiles/components');
  for (const dir of [code, profiles, path.join(root, '.zylos'), path.join(root, 'components/sample')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ sample: { skillDir: code } }));
  const { profile } = previewComponentProfile(root, 'sample', code);
  fs.writeFileSync(path.join(profiles, 'sample.json'), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const runner = new URL('../sandbox/runner.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runComponentSandbox } from ${JSON.stringify(runner)};
    await assert.rejects(runComponentSandbox({
      root: process.argv[1], id: 'external-code', name: 'sample', command: 'unused',
    }, {
      probe: () => ({ ok: true }),
      gateway: () => assert.fail('Runner reached gateway admission'),
      alert: () => {},
    }), /code directory must be inside the Zylos directory/);
  `, root], { detached: true, encoding: 'utf8', timeout: 5000, env: { ...process.env, ZYLOS_DIR: root } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(path.join(root, 'sandbox/run/external-code.json')), false);
});

test('runner passes its stop signal to registration and propagates the stop reason', { skip: process.platform !== 'linux' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'register-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos/staging/sample-test'), { recursive: true });
  const runner = new URL('../sandbox/runner.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runComponentSandbox } from ${JSON.stringify(runner)};
    let signal;
    const gatewayError = new Error('Registration ended during shutdown');
    const running = runComponentSandbox({
      root: process.argv[1], id: 'stop-run', name: 'sample', staging: 'sample-test', command: 'unused',
    }, {
      probe: () => ({ ok: true }),
      alert: () => {},
      gateway: async (_root, action, _id, options) => {
        if (action !== 'register') return;
        signal = options?.signal;
        process.emit('SIGTERM');
        throw gatewayError;
      },
    });
    await assert.rejects(running, error => {
      assert.ok(signal instanceof AbortSignal, 'registration receives an AbortSignal');
      assert.equal(signal.aborted, true);
      assert.equal(error, signal.reason);
      return true;
    });
  `, root], { detached: true, encoding: 'utf8', timeout: 5000, env: { ...process.env, ZYLOS_DIR: root } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

function runFixture(root) {
  return {
    id: 'sample-one', state: 'admitted', kind: 'component', target: 'component:sample',
    bootId: 'current', pgid: 100, runnerPid: 100, runnerPidStartTime: '500',
    childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
    socketDir: prepareSandboxSocketDir(root, 'sample-one'), profileHash: 'a'.repeat(64),
    startedAt: new Date().toISOString(), lastError: null,
  };
}

test('admitted records are atomic and an existing ID cannot be reused', async t => {
  const root = fixture(t);
  const run = runFixture(root);
  writeSandboxRun(root, run, { create: true });
  assert.throws(() => writeSandboxRun(root, run, { create: true }), { code: 'EEXIST' });
  assert.deepEqual(await readSandboxRun(root, run.id), run);
  assert.throws(() => writeSandboxRun(root, { ...run, state: 'running' }));
});

test('run records accept legacy and recognized roles and reject malformed roles', async t => {
  const root = fixture(t);
  const run = runFixture(root);
  const file = path.join(root, 'sandbox/run', run.id + '.json');
  for (const record of [run, { ...run, role: 'service' }, { ...run, role: 'helper' }]) {
    writeSandboxRun(root, record);
    assert.deepEqual(await readSandboxRun(root, run.id), record);
  }
  for (const role of ['x', 1, null]) {
    const record = { ...run, role };
    assert.throws(() => writeSandboxRun(root, record), /Invalid sandbox run role/);
    fs.writeFileSync(file, JSON.stringify(record));
    await assert.rejects(readSandboxRun(root, run.id), /Invalid sandbox run role/);
  }
});

test('only startup boundary changes affect profileHash', t => {
  const root = fixture(t);
  const { profile } = previewComponentProfile(root, 'sample', root);
  assert.equal(hashComponentProfile(profile), hashComponentProfile({
    ...profile, autoUpgrade: true, network: { allowDomains: ['example.com'] },
    control: { allowActions: ['batch.run'] }, messaging: { outboundChannels: ['openmax'] },
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'openmax' } }],
  }));
  assert.notEqual(hashComponentProfile(profile), hashComponentProfile({ ...profile, enabled: true }));
});

test('proc stat handles comm containing a closing parenthesis and whitespace', () => {
  assert.deepEqual(parseProcStat('65 (x ) y) S 21 65 ' + '0 '.repeat(16) + '98765 0'),
    { state: 'S', ppid: 21, pgid: 65, startTime: '98765' });
});

test('boot ID short-circuits all recorded PID reads', async t => {
  const run = runFixture(fixture(t));
  const result = await verifySandboxRunIdentity(run, { boot: async () => 'previous', stat: assert.fail });
  assert.equal(result.status, 'exited');
  assert.equal(result.pgid, null);
});

test('a missing admitted runner prevents drain and group signaling even with zero matching PIDs', async t => {
  const run = runFixture(fixture(t));
  const result = await verifySandboxRunIdentity(run, {
    boot: async () => run.bootId,
    stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); },
  });
  assert.equal(result.status, 'unverifiable');
  assert.equal(result.pgid, null);
});

test('verified children remain live without authorizing a numeric process group', async t => {
  const run = {
    ...runFixture(fixture(t)), state: 'running', childPid: 101, childPidStartTime: '501',
    innerPid: 102, innerPidStartTime: '502',
  };
  const result = await verifySandboxRunIdentity(run, {
    boot: async () => run.bootId,
    stat: async pid => ({ startTime: String(pid + 400), pgid: 900, ppid: pid - 1 }),
    read: async () => ['/usr/bin/bwrap', '--ro-bind', run.socketDir, '/zylos/sock'].join('\0'),
  });
  assert.deepEqual(result, { status: 'live', pgid: null, runner: 'unverifiable', child: 'verified', inner: 'verified' });
});

test('clean exit removes the run record when the gateway already removed its socket directory', async t => {
  const root = fixture(t);
  const run = runFixture(root);
  writeSandboxRun(root, run, { create: true });
  fs.rmdirSync(run.socketDir);

  removeSandboxRun(root, run);
  await assert.rejects(readSandboxRun(root, run.id), { code: 'ENOENT' });
  assert.doesNotThrow(() => removeSandboxRun(root, run));
});

test('failed exec settles the child wait without a close event', async () => {
  const child = new EventEmitter();
  const exited = waitForSandboxChild(child);
  const error = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });

  child.emit('error', error);
  assert.deepEqual(await exited, { error });
});

test('a child with a PID must close before its wait settles', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 101 });
  let settled = false;
  const exited = waitForSandboxChild(child).then(result => {
    settled = true;
    return result;
  });

  child.emit('error', new Error('signal delivery failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
});

for (const [label, options, expected] of [
  ['process exits with status 2', { code: 2 }, { exitCode: 2, stderr: 'Component sample exited with status 2' }],
  ['command exits with the reserved upgrade code', { code: UPGRADE_BLOCKED_EXIT }, { exitCode: 1, stderr: 'Component sample exited with status 75' }],
  ['command is killed by a signal', { code: null, signal: 'SIGKILL' }, { exitCode: 1, stderr: 'Component sample exited with status SIGKILL' }],
  ['process exits successfully', { code: 0 }, { exitCode: 0 }],
  ['runner stops the process', { code: null, signal: 'SIGKILL', stopped: true }, { exitCode: 1 }],
]) test(`running sandbox outcome when ${label}`, () => {
  assert.deepEqual(classifySandboxExit('sample', options), expected);
});

test('the detached runner serializes only supported options', async t => {
  const root = fixture(t);
  const child = spawnComponentSandbox({ root, name: 'sample', service: true, command: 'unused' }, { stdio: 'ignore' });
  const exited = waitForSandboxChild(child);
  assert.equal(Object.hasOwn(JSON.parse(child.spawnargs[2]), 'service'), false);
  await exited;
});

test('the detached runner serializes an explicit role', async t => {
  const root = fixture(t);
  const child = spawnComponentSandbox({ root, name: 'sample', role: 'helper', command: 'unused' }, { stdio: 'ignore' });
  const exited = waitForSandboxChild(child);
  assert.equal(JSON.parse(child.spawnargs[2]).role, 'helper');
  await exited;
});

test('component commands keep the host fallback when no sandbox is selected', t => {
  const root = fixture(t);
  assert.equal(componentSandboxCommand(root, 'sample', root, 'send.js'), null);
});

test('runner roles control public ingress and preserve PM2 compatibility', { skip: process.platform !== 'linux' }, async t => {
  const root = fixture(t);
  const component = path.join(root, '.claude/skills/sample');
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(component, { recursive: true });
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, 'components/sample'), { recursive: true });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ sample: { skillDir: component } }));
  fs.writeFileSync(path.join(component, 'SKILL.md'),
    '---\nname: sample\nlifecycle:\n  service:\n    entry: service.js\nhttp_routes:\n  - path: /sample/*\n    type: reverse_proxy\n    target: 127.0.0.1:18081\n---\n');
  const { profile } = previewComponentProfile(root, 'sample', component);
  const publicWeb = { enabled: true, routes: ['/sample'] };
  fs.writeFileSync(path.join(profiles, 'sample.json'), JSON.stringify({ ...profile, enabled: true, publicWeb }), { mode: 0o600 });

  fs.mkdirSync(path.join(root, '.zylos/staging/sample-test'), { recursive: true, mode: 0o700 });
  const application = loadSamplePm2Service(root);
  const [nodeFlag, runner, pm2Json] = application.args;
  const pm2Options = JSON.parse(pm2Json);
  const legacyOptions = { ...pm2Options };
  delete legacyOptions.role;
  const fakeBwrap = path.join(root, 'bwrap.mjs');
  fs.writeFileSync(fakeBwrap, `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const socketDir = process.argv[process.argv.indexOf('/zylos/sock') - 1];
    const mountedAt = process.argv.indexOf('/zylos/component');
    if (mountedAt !== -1) assert.equal(process.argv[mountedAt - 1], ${JSON.stringify(component)});
    const ingress = process.argv.indexOf('ZYLOS_INGRESS_PORT');
    const hasIngressFd = ingress !== -1 && fs.fstatSync(8).isSocket();
    fs.writeFileSync(socketDir + '.child.json', JSON.stringify({
      port: ingress === -1 ? null : process.argv[ingress + 1],
      socket: fs.existsSync(socketDir + '/ingress.sock'),
      hasIngressFd,
      execSocket: fs.existsSync(socketDir + '/exec.sock'),
      execFd: fs.existsSync('/proc/self/fd/9') && fs.fstatSync(9).isSocket(),
    }));
    const end = process.argv.indexOf('--');
    assert.deepEqual(process.argv.slice(end - 8, end), [
      '--ro-bind-data', '5', '/zylos/environment.json', '--ro-bind-data', '7', '/zylos/.env',
      '--remount-ro', '/',
    ]);
    fs.writeFileSync(3, JSON.stringify({ 'child-pid': process.pid }));
    fs.closeSync(3);
    for (const fd of [5, 7]) fs.readFileSync(fd);
    fs.writeFileSync(4, 'R');
    fs.closeSync(4);
    process.exitCode = fs.readFileSync(6, 'utf8') === 'A' ? 2 : 99;
  `);

  const mocks = {
    [new URL('../sandbox/probe.js', import.meta.url).href]: `
      export const namespaceArgs = [${JSON.stringify(fakeBwrap)}];
      export const systemMountArgs = [];
      export const probeSandboxSupport = () => ({ ok: true, executable: process.execPath });
    `,
    [new URL('../sandbox/gateway.js', import.meta.url).href]: `
      import fs from 'node:fs';
      import net from 'node:net';
      import path from 'node:path';
      import { once } from 'node:events';
      import { prepareSandboxSocketDir, readSandboxRun, socketNames } from ${JSON.stringify(new URL('../sandbox/run-record.js', import.meta.url).href)};
      const servers = [];
      export async function sandboxGatewayRequest(root, action, id) {
        if (action === 'unregister') {
          await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
          return;
        }
        const dir = prepareSandboxSocketDir(root, id);
        fs.writeFileSync(dir + '.admitted.json', JSON.stringify(await readSandboxRun(root, id)));
        for (const name of socketNames) {
          const socket = path.join(dir, name);
          const server = net.createServer().listen(socket);
          servers.push(server);
          await once(server, 'listening');
          fs.chmodSync(socket, 0o600);
        }
      }
    `,
    [new URL('../../../skills/comm-bridge/scripts/c4-owner-alert.js', import.meta.url).href]: `
      export const OPS_NOTICE_OFF = 'OPS_NOTICE_OFF';
      export const OWNER_NOTICE_SEND_UNKNOWN = 'OWNER_NOTICE_SEND_UNKNOWN';
      export function notifyOwner() { console.error('Unexpected owner alert'); }
    `,
  };
  const loader = path.join(root, 'mock-sandbox-dependencies.mjs');
  fs.writeFileSync(loader, `
    const mocks = ${JSON.stringify(mocks)};
    export function load(url, context, nextLoad) {
      if (Object.hasOwn(mocks, url)) return { format: 'module', source: mocks[url], shortCircuit: true };
      return nextLoad(url, context);
    }
  `);
  const preload = path.join(root, 'register-mocks.mjs');
  fs.writeFileSync(preload, `
    import childProcess from 'node:child_process';
    import { register, syncBuiltinESMExports } from 'node:module';
    register('./mock-sandbox-dependencies.mjs', import.meta.url);
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      // The fixture inherits an isolated path so the test runner guard can validate it.
      if (args[0] === ${JSON.stringify(fakeBwrap)}) {
        options.env.ZYLOS_DIR = process.env.ZYLOS_DIR;
      }
      return spawn(command, args, options);
    };
    syncBuiltinESMExports();
  `);
  const commandOptions = (script, options) =>
    JSON.parse(componentSandboxCommand(root, 'sample', component, script, [], options).args[1]);
  const hook = componentHookProcess(root, { component: 'sample', directory: component, entry: 'hook.js' });
  const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_SYSTEM_SEND: '0',
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ') };
  const launch = (id, options, leadingArgs = []) => spawnSync(process.execPath,
    [...leadingArgs, runner, JSON.stringify({ ...options, id })], { encoding: 'utf8', timeout: 15000, env });
  const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));

  function launchAndReadAdmission(id, options, leadingArgs) {
    const result = launch(id, options, leadingArgs);
    assert.equal(result.status, 2, result.stderr || result.error?.message);
    assert.equal(result.stderr, 'Component sample exited with status 2\n');
    const dir = path.join(root, 'sandbox/sockets', id);
    return readJson(dir + '.admitted.json');
  }

  async function checkRun(record, role, hasExec = role === 'service', port = role === 'service' ? '18081' : null) {
    assert.equal(record.role, role);
    assert.deepEqual(readJson(record.socketDir + '.child.json'), {
      port,
      socket: port !== null,
      hasIngressFd: port !== null,
      execSocket: hasExec, execFd: hasExec,
    });
    if (port !== null) assert.deepEqual(record.publicWebRoutes, ['/sample']);
    else assert.equal(Object.hasOwn(record, 'publicWebRoutes'), false);
    await assert.rejects(readSandboxRun(root, record.id), { code: 'ENOENT' });
    assert.equal(fs.existsSync(path.join(record.socketDir, 'exec.sock')), false);
  }

  let serviceRecord, helperRecord;
  await t.test('generated PM2 service binds and records public ingress', async () => {
    assert.equal(pm2Options.role, 'service');
    serviceRecord = launchAndReadAdmission('pm2-sample', pm2Options, [nodeFlag]);
    await checkRun(serviceRecord, 'service');
  });
  await t.test('legacy PM2 service without a role binds public ingress', async () => {
    await checkRun(launchAndReadAdmission('legacy-sample', legacyOptions), 'service');
  });
  await t.test('default component command has no routes, ingress socket or ingress environment', async () => {
    helperRecord = launchAndReadAdmission('helper-sample', commandOptions('send.js'));
    await checkRun(helperRecord, 'helper');
  });
  await t.test('hook and staging runs infer helper', async () => {
    assert.equal(hook.sandboxed, true);
    await checkRun(launchAndReadAdmission('hook-sample', JSON.parse(hook.args[1])), 'helper');
    await checkRun(launchAndReadAdmission('stage-sample', { ...legacyOptions, staging: 'sample-test' }), 'helper');
  });
  await t.test('upgrade probe command binds ingress and lifecycle commands are helpers', async () => {
    const id = 'probe-sample';
    const opId = 'upgrade-test';
    const transactions = path.join(root, 'sandbox/upgrades');
    fs.mkdirSync(transactions);
    const marker = path.join(transactions, 'sample.json');
    fs.writeFileSync(marker, JSON.stringify({
      phase: 'probing', runId: id, opId, bootId: readBootId(),
      ownerPid: process.pid, ownerPidStartTime: readProcStat(process.pid).startTime,
    }));
    try {
      const options = commandOptions('service.js', { role: 'service', opId });
      const result = spawnSync(process.execPath, [runner, JSON.stringify({ ...options, id })],
        { detached: true, encoding: 'utf8', timeout: 15000, env });
      assert.equal(result.status, 2, result.stderr || result.error?.message);
      const record = readJson(path.join(root, 'sandbox/sockets', id) + '.admitted.json');
      await checkRun(record, 'service', false);
    } finally { fs.unlinkSync(marker); }
    await checkRun(launchAndReadAdmission('pre-sample', commandOptions('before.js')), 'helper');
    await checkRun(launchAndReadAdmission('post-sample', commandOptions('after.js')), 'helper');
  });
  await t.test('runner rejects invalid role before it creates a record', () => {
    const result = launch('invalid-sample', { ...legacyOptions, role: 'admin' });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, 'Invalid sandbox run role\n');
    assert.deepEqual(fs.readdirSync(path.join(root, 'sandbox/run')), []);
    assert.equal(fs.existsSync(path.join(root, 'sandbox/sockets/invalid-sample')), false);
  });
  await t.test('public gateway keeps serving from the service after registering a helper', async t => {
    assert.ok(serviceRecord && helperRecord, 'Both runner admissions must be captured');
    const gateway = await startSandboxGateway({ root, verify: async () => ({ status: 'live', runner: 'verified' }) });
    t.after(() => gateway.close());
    for (const record of [serviceRecord, helperRecord]) {
      prepareSandboxSocketDir(root, record.id);
      writeSandboxRun(root, record);
      assert.equal((await gatewayRequest(root, 'POST', '/admin/register', { id: record.id })).status, 200);
      writeSandboxRun(root, {
        ...record, state: 'running', childPid: 2, childPidStartTime: '1', innerPid: 3, innerPidStartTime: '1',
      });
    }
    const upstream = http.createServer((_req, res) => res.end('sample service'));
    await listen(upstream, path.join(serviceRecord.socketDir, 'ingress.sock'));
    t.after(() => upstream.close());
    const response = await new Promise((resolve, reject) => {
      http.get({
        socketPath: path.join(root, 'sandbox/web/sample.sock'), path: '/',
        headers: { 'x-zylos-public-route': '/sample' }, agent: false,
      }, async res => {
        try {
          res.setEncoding('utf8');
          let body = '';
          for await (const chunk of res) body += chunk;
          resolve({ status: res.statusCode, body });
        } catch (error) { reject(error); }
      }).on('error', reject);
    });
    assert.deepEqual(response, { status: 200, body: 'sample service' });
  });
  const caddyfile = path.join(root, 'http/Caddyfile');
  fs.mkdirSync(path.dirname(caddyfile), { recursive: true });
  const writeHostPorts = ports => fs.writeFileSync(caddyfile,
    'localhost {\n# BEGIN zylos-component:sample\n# zylos-host-ports ' + JSON.stringify(ports) +
    '\n# END zylos-component:sample\n}\n');
  await t.test('PM2 service binds ingress on its recorded Host port', async () => {
    writeHostPorts({ '/sample/*': 9090 });
    await checkRun(launchAndReadAdmission('custom-port-sample', pm2Options, [nodeFlag]), 'service', true, '9090');
  });
  await t.test('PM2 service still starts when different recorded ports prevent ingress', async () => {
    const skillFile = path.join(component, 'SKILL.md');
    const skill = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(skillFile, skill.replace(/---\n$/, '  - path: /sample/alternate/*\n    type: reverse_proxy\n    target: 127.0.0.1:18081\n---\n'));
    writeHostPorts({ '/sample/*': 9090, '/sample/alternate/*': 9091 });
    await checkRun(launchAndReadAdmission('mixed-port-sample', pm2Options, [nodeFlag]), 'service', true, null);
  });
});

function loadSamplePm2Service(root) {
  const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
    const config = require('./templates/pm2/ecosystem.config.cjs');
    console.log(JSON.stringify(config.apps.find(app => app.name === 'zylos-sample')));
  `], { cwd: new URL('../../../', import.meta.url), env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('PM2 builds a Core runner service for an assigned component without evaluating its ecosystem', async t => {
  const root = fixture(t);
  const component = path.join(root, '.claude/skills/sample');
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(component, { recursive: true });
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ sample: {} }));
  fs.writeFileSync(path.join(component, 'SKILL.md'), '---\nlifecycle:\n  service:\n    entry: service.js\n---\n');
  fs.writeFileSync(path.join(component, 'ecosystem.config.cjs'),
    "module.exports = { apps: [{ name: 'zylos-sample', script: 'legacy.js' }] };");
  const load = () => loadSamplePm2Service(root);
  const host = load();
  assert.equal(host.script, 'legacy.js');
  assert.equal(host.env.ZYLOS_COMPONENT, 'sample');
  const { profile } = previewComponentProfile(root, 'sample', component);
  const file = path.join(profiles, 'sample.json');
  fs.writeFileSync(file, JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const assigned = load();
  assert.equal(assigned.script, process.execPath);
  assert.equal(assigned.args[0], '--disable-sigusr1');
  assert.match(assigned.args[1], /sandbox\/runner\.js$/);
  assert.equal(Object.hasOwn(assigned.env, 'ZYLOS_COMPONENT'), false);
  assert.deepEqual(JSON.parse(assigned.args[2]), {
    root, name: 'sample', role: 'service', command: '/zylos/runtime/bin/node', args: ['--disable-sigusr1', '/zylos/component/service.js'],
  });
  fs.writeFileSync(file, '{"enabled":false}');
  assert.match(load().args[1], /sandbox\/runner\.js$/);
  fs.writeFileSync(file, JSON.stringify({ ...profile, enabled: false }));
  assert.equal(load().script, 'legacy.js');

  const service = { name: assigned.name, pm2_env: { args: assigned.args }, pid: 123 };
  const find = rows => findService(root, service.name, 'sample', async (pm2Root, command) => {
    assert.equal(pm2Root, root);
    assert.equal(command, 'jlist');
    return { stdout: JSON.stringify(rows) };
  });
  const [nodeOption, runner, options] = assigned.args;
  const withArgs = args => ({ ...service, pm2_env: { args } });
  await t.test('upgrade recognizes the runner arguments generated by the template', async () => {
    assert.deepEqual(await find([service]), service);
  });
  await t.test('upgrade recognizes existing services without a leading Node option', async () => {
    const legacy = withArgs([runner, options]);
    assert.deepEqual(await find([legacy]), legacy);
  });
  const withOptions = overrides => withArgs([nodeOption, runner, JSON.stringify({
    ...JSON.parse(options), ...overrides,
  })]);
  for (const [reason, rows] of [
    ['unknown Node option', [withArgs(['--unknown', runner, options])]],
    ['wrong script', [withArgs([nodeOption, '/other/service.js', options])]],
    ['wrong component name', [withOptions({ name: 'other' })]],
    ['wrong root', [withOptions({ root: path.join(root, 'other') })]],
    ['upgrade operation ID', [withOptions({ opId: 'test-operation' })]],
    ['duplicate service names', [service, service]],
  ]) {
    await t.test('upgrade rejects ' + reason, async () => {
      await assert.rejects(find(rows), /^Error: PM2 service name belongs to another process: zylos-sample$/);
    });
  }
});
