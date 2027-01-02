import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseSkillMd } from '../skill.js';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { DEFAULT_GATEWAY_RPC_LIMIT } from '../sandbox/limits.js';
import { componentMountArgs } from '../sandbox/mounts.js';
import * as staging from '../sandbox/staging.js';

const { assertStagedSourceHash, readHostSkill, sandboxSourceProblem,
  hashComponentSourceTree, installStagedDependencies, prepareComponentStaging, removeComponentStaging } = staging;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zst-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runComponentAdd(t, sandbox, probeResult = { ok: true }, {
  host = false, json = true, npm = !host, blockedDomain,
  mode = host ? '--host' : '--sandbox', service = '  service:\n    entry: service.js\n', setupHooks = false,
  interactive = false, stagedSkillTarget, beforeAdmission, config,
} = {}) {
  const root = fixture(t);
  const source = path.join(root, 'preview-test');
  const home = path.join(root, 'home');
  const zylos = path.join(root, 'instance');
  for (const dir of [source, home, zylos, path.join(zylos, '.zylos')]) fs.mkdirSync(dir);
  if (config) fs.writeFileSync(path.join(zylos, '.zylos/config.json'), JSON.stringify(config));
  const hooks = setupHooks ? '  hooks:\n    configure: configure.mjs\n    post-install: post.mjs\n' : '';
  const lifecycle = service || npm || hooks ? 'lifecycle:\n' + service + (npm ? '  npm: true\n' : '') + hooks : '';
  if (sandbox !== null) fs.writeFileSync(path.join(source, 'SKILL.md'),
    '---\nname: preview-test\n' + lifecycle + sandbox + '---\nDescription\n');
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ scripts: { postinstall: 'exit 9' } }));
  if (setupHooks) {
    fs.writeFileSync(path.join(source, 'configure.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync('configure.ran', fs.readFileSync(0, 'utf8'));
    `);
    fs.writeFileSync(path.join(source, 'post.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync('post.ran', 'yes');
    `);
  }
  const at = relative => new URL(relative, import.meta.url).href;
  const makeScript = () => `
    import { mock } from 'node:test';
    import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import path from 'node:path';
    const idle = () => {};
    mock.module(${JSON.stringify(at('../sandbox/probe.js'))}, { namedExports: {
      ...await import(${JSON.stringify(at('../sandbox/probe.js'))}),
      probeSandboxSupport: () => (${JSON.stringify(probeResult)}),
    } });
    const download = await import(${JSON.stringify(at('../download.js'))});
    mock.module(${JSON.stringify(at('../download.js'))}, { namedExports: {
      ...download,
      acquireSource: async (...args) => {
        appendFileSync(${JSON.stringify(path.join(root, 'acquisitions'))}, 'acquired\\n');
        const acquired = await download.acquireSource(...args);
        const stagedTarget = ${JSON.stringify(stagedSkillTarget)};
        if (acquired.success && stagedTarget) {
          const shared = path.join(path.dirname(args[1]), 'shared');
          mkdirSync(shared);
          writeFileSync(path.join(shared, 'SKILL.md'), stagedTarget);
        }
        return acquired;
      },
    } });
    const staging = await import(${JSON.stringify(at('../sandbox/staging.js'))});
    mock.module(${JSON.stringify(at('../sandbox/staging.js'))}, { namedExports: {
      ...staging, installStagedDependencies: options => {
        writeFileSync(${JSON.stringify(path.join(root, 'install-called'))}, JSON.stringify({ domains: options.domains, sourceHash: staging.hashComponentSourceTree(staging.componentStagingPath(options.root, options.name, options.staging)) }));
        const blockedDomain = ${JSON.stringify(blockedDomain)};
        if (!blockedDomain) return;
        return staging.installStagedDependencies(options, {
          run() {
            const child = new EventEmitter();
            child.stderr = new PassThrough();
            process.nextTick(() => {
              const sandboxDir = path.join(options.root, 'sandbox');
              mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
              const row = { source: 'component:' + options.name, reasonCode: 'STAGING_NOT_ALLOWED',
                action: 'network.connect', grantable: false, target: blockedDomain, lastSeen: new Date().toISOString() };
              writeFileSync(path.join(sandboxDir, 'denied.json'), JSON.stringify({ schemaVersion: 1, entries: [
                row, row,
                { ...row, target: 'stale.example.org', lastSeen: new Date(0).toISOString() },
                { ...row, target: 'other-component.example.org', source: 'component:other' },
                { ...row, target: 'unrelated.example.org', reasonCode: 'NON_PUBLIC_ADDRESS' },
              ] }));
              child.stderr.end('npm diagnostic for denied download');
              child.emit('close', 1, null);
            });
            return child;
          },
        });
      },
    } });
    mock.module(${JSON.stringify(at('../sandbox/gateway-lifecycle.js'))}, { namedExports: {
      ...await import(${JSON.stringify(at('../sandbox/gateway-lifecycle.js'))}),
      acquireSandboxGatewayUse: () => idle, ensureSandboxGateway: idle, stopSandboxGatewayIfIdle: idle,
    } });
    mock.module(${JSON.stringify(at('../sandbox/gateway-client.js'))}, { namedExports: {
      ...await import(${JSON.stringify(at('../sandbox/gateway-client.js'))}),
      reloadSandboxGateway: () => ({ status: 200 }),
    } });
    if (${setupHooks}) {
      mock.module(${JSON.stringify(at('../sandbox/component-command.js'))}, { namedExports: {
        ...await import(${JSON.stringify(at('../sandbox/component-command.js'))}),
        componentNodeCommand: (_root, _name, _skillDir, hook) => ({ file: process.execPath, args: [hook] }),
      } });
    }
    if (${interactive}) {
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      mock.module(${JSON.stringify(at('../prompts.js'))}, { namedExports: {
        ...await import(${JSON.stringify(at('../prompts.js'))}),
        promptYesNo: question => {
          console.log(question.trim());
          return true;
        },
      } });
    }
    const beforeAdmission = ${JSON.stringify(beforeAdmission)};
    if (beforeAdmission) {
      const admission = await import(${JSON.stringify(at('../sandbox/admission.js'))});
      mock.module(${JSON.stringify(at('../sandbox/admission.js'))}, { namedExports: {
        ...admission,
        assertComponentAdmission: (...args) => {
          admission.assertComponentAdmission(...args);
          if (beforeAdmission.content === null) unlinkSync(beforeAdmission.file);
          else writeFileSync(beforeAdmission.file, beforeAdmission.content);
        },
      } });
    }
    const args = process.argv.slice(1);
    if (args.includes('--inspect-doctor')) {
      const { collectDiagnostics, buildDiagnosticJson } = await import(${JSON.stringify(at('../../commands/doctor.js'))});
      const missing = () => ({ installed: false });
      const diagnostics = await collectDiagnostics(new Map(), {
        resolve: () => ({ runtime: 'unknown', sessionGroup: 'fixture' }),
        pm2Check: missing, tmuxCheck: missing, psCheck: missing,
      });
      console.log(JSON.stringify(buildDiagnosticJson(diagnostics, { success: false })));
    } else if (args.includes('--inspect-host-grants')) {
      const { hostComponentGrants, resolveHostComponent } = await import(${JSON.stringify(at('../sandbox/host-component.js'))});
      console.log(JSON.stringify(hostComponentGrants(resolveHostComponent('preview-test'))));
    } else {
      const { addComponent } = await import(${JSON.stringify(at('../../commands/add.js'))});
      await addComponent(args, undefined, { syncRuntimeHooks: () => ({}) });
    }
  `;
  const env = {
    ...process.env, ZYLOS_DIR: zylos, HOME: home,
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_ignore_scripts: 'false',
    npm_config_cache: path.join(home, '.npm'),
  };
  const runSource = (localSource, ...extra) => spawnSync(process.execPath,
    ['--experimental-test-module-mocks', '--input-type=module', '-e', makeScript(), localSource, ...(mode ? [mode] : []), ...(json ? ['--json'] : []), ...extra],
    { env, encoding: 'utf8', timeout: 10000 });
  return {
    run: (...extra) => runSource(source, ...extra), runSource, zylos, home, source,
    installedDependencies: () => fs.existsSync(path.join(root, 'install-called')),
    stagedDomains: () => JSON.parse(fs.readFileSync(path.join(root, 'install-called'), 'utf8')).domains,
    stagedSourceHash: () => JSON.parse(fs.readFileSync(path.join(root, 'install-called'), 'utf8')).sourceHash,
    acquisitions: () => fs.readFileSync(path.join(root, 'acquisitions'), 'utf8').trim().split('\n').length,
  };
}

test('sandbox add stages only approved domains and reports new dependency denials on failure', t => {
  const blockedDomain = 'declined.example.org';
  const { run, zylos, stagedDomains } = runComponentAdd(t,
    'sandbox:\n  domains: [approved.example.org, declined.example.org]\n',
    undefined, { blockedDomain });
  const decline = ['--decline', 'domain:' + blockedDomain];
  const preview = output(run('--check', ...decline));
  const failure = output(run('--approve', preview.approvalDigest, ...decline), 1);
  assert.deepEqual(stagedDomains(), ['approved.example.org']);
  assert.equal(failure.error, 'npm_install_failed');
  assert.deepEqual(failure.blockedDomains, [blockedDomain]);
  assert.ok(failure.message.includes(blockedDomain));
  assert.match(failure.message, /Blocked domains[^\n]+\nnpm output \(last 4 KB\):\nnpm diagnostic for denied download/);
  assert.doesNotMatch(failure.message, /stale|unrelated|other-component/);
  assert.ok(failure.reply.includes(blockedDomain));
  assert.equal(fs.existsSync(path.join(zylos, installedSkill)), false);
  assert.equal(fs.existsSync(path.join(zylos, profilePath)), false);
  assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
});

for (const persistentHome of [true, false]) {
  test(`sandbox add sets persistent HOME to ${persistentHome} in the preview and saved profile`, t => {
    const sandbox = persistentHome ? 'sandbox:\n  persistent_home: true\n' : 'sandbox:\n';
    const { run, zylos, home, installedDependencies } = runComponentAdd(t, sandbox);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const preview = JSON.parse(result.stdout);
    assert.equal(preview.approvalRequired, true);
    assert.deepEqual(preview.install, { sandboxAllowed: true, reason: null });
    assert.equal(preview.profile.enabled, true);
    assert.equal(preview.profile.autoUpgrade, false);
    assert.equal(preview.profile.mount.persistentHome, persistentHome);
    assert.match(preview.approvalDigest, /^[a-f0-9]{64}$/);
    assert.equal(installedDependencies(), false);
    assert.equal(fs.existsSync(path.join(zylos, '.claude')), false);
    assert.equal(fs.existsSync(path.join(home, '.npm')), false);
    assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);

    const install = run('--approve-sandbox', preview.approvalDigest);
    assert.equal(install.status, 0, install.stderr + install.stdout);
    assert.equal(JSON.parse(install.stdout).success, true);
    assert.equal(installedDependencies(), true);
    const profile = JSON.parse(fs.readFileSync(path.join(zylos, 'sandbox/profiles/components/preview-test.json')));
    assert.equal(profile.mount.persistentHome, persistentHome);
  });
}

const sandboxDeclaration = 'sandbox:\n';
test('staged Sandbox JSON installation runs and reports both hooks without required configuration', t => {
  const { run, zylos } = runComponentAdd(t, sandboxDeclaration, undefined, { npm: false, setupHooks: true });
  const result = output(run('--yes'));
  assert.equal(result.success, true);
  assert.equal(result.awaitingConfiguration, false);
  assert.equal(result.setupRequired, undefined);
  assert.equal(result.skill.configureResult.success, true);
  assert.equal(result.skill.postInstallResult.success, true);
  const skillDir = path.join(zylos, installedSkill);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(skillDir, 'configure.ran'), 'utf8')), {});
  assert.equal(fs.readFileSync(path.join(skillDir, 'post.ran'), 'utf8'), 'yes');
});

const packageDeclaration = '  system_packages:\n    apt: [example]\n    pip: [example-python]\n';
for (const [label, manifest, probe, reason, service] of [
  ['missing service', sandboxDeclaration, undefined, 'NOT_A_SERVICE', ''],
  ['service without entry', sandboxDeclaration, undefined, 'NOT_A_SERVICE', '  service:\n    type: pm2\n'],
  ['unsupported service type', sandboxDeclaration, undefined, 'NOT_A_SERVICE', '  service:\n    entry: service.js\n    type: other\n'],
  ['unavailable sandbox', sandboxDeclaration, { ok: false, code: 'BWRAP_NOT_FOUND' }, 'BWRAP_NOT_FOUND'],
]) {
  test('sandbox add rejects ' + label + ' before installing', t => {
    const { run, zylos, installedDependencies } = runComponentAdd(t, manifest, probe, { service });
    const result = run('--approve-sandbox', 'a'.repeat(64));
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.success, false);
    assert.equal(output.reason, reason);
    assert.equal(installedDependencies(), false);
    assert.equal(fs.existsSync(path.join(zylos, 'sandbox/profiles/components/preview-test.json')), false);
    assert.equal(fs.existsSync(path.join(zylos, '.claude')), false);
    assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
  });
}

const permissionDeclaration = sandboxDeclaration + [
  '  env: [TEST_KEY]',
  '  domains: [a.com, b.com, "*"]',
  '  public_web:',
  '    routes: [/preview]',
  '  dashboard_api:',
  '    - groups.counts',
  '    - action: groups.read',
  '      scope: own_channel',
  '',
].join('\n');

const installedSkill = '.claude/skills/preview-test';
const profilePath = 'sandbox/profiles/components/preview-test.json';

function output(result, status = 0) {
  assert.equal(result.status, status, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

function assertNoInstallation(root) {
  for (const file of [installedSkill, profilePath, '.zylos/components.json']) {
    assert.equal(fs.existsSync(path.join(root, file)), false, file);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, '.zylos/staging')), []);
}

test('default Host preview and digest use the same source and host layout', t => {
  const { run, zylos, acquisitions, installedDependencies } = runComponentAdd(t, sandboxDeclaration, undefined, { mode: null, npm: false });
  const preview = output(run('--check'));
  assert.equal(preview.defaultMode, 'host');
  assert.equal(preview.mode, 'host');
  assert.deepEqual(preview.install, { sandboxAllowed: true, reason: null });
  assertNoInstallation(zylos);
  assert.equal(acquisitions(), 1);

  assert.equal(output(run('--approve', preview.approvalDigest)).success, true);
  assert.equal(acquisitions(), 2);
  assert.equal(installedDependencies(), false);
  assert.equal(fs.existsSync(path.join(zylos, profilePath)), false);
  assert.ok(fs.existsSync(path.join(zylos, installedSkill, 'SKILL.md')));
  assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
});

test('service without sandbox section allows Sandbox with notice and honors default or --host override', t => {
  const explicit = runComponentAdd(t, '', undefined, { mode: '--sandbox', npm: false });
  const explicitPreview = output(explicit.run('--check'));
  assert.equal(explicitPreview.defaultMode, 'host');
  assert.equal(explicitPreview.mode, 'sandbox');
  assert.deepEqual(explicitPreview.install, { sandboxAllowed: true, reason: null });
  assert.equal(explicitPreview.sandboxNotice, 'NO_SANDBOX_SECTION');
  assert.equal(output(explicit.run('--yes')).success, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(explicit.zylos, profilePath))).enabled, true);

  const byDefault = runComponentAdd(t, '', undefined, { mode: null, npm: false, config: { sandbox_new_components_default: true } });
  const defaultPreview = output(byDefault.run('--check'));
  assert.equal(defaultPreview.defaultMode, 'sandbox');
  assert.equal(defaultPreview.mode, 'sandbox');
  assert.deepEqual(defaultPreview.install, { sandboxAllowed: true, reason: null });
  assert.equal(defaultPreview.sandboxNotice, 'NO_SANDBOX_SECTION');

  const hostOverride = runComponentAdd(t, '', undefined, { host: true, npm: false, config: { sandbox_new_components_default: true } });
  const hostPreview = output(hostOverride.run('--check'));
  assert.equal(hostPreview.defaultMode, 'sandbox');
  assert.equal(hostPreview.mode, 'host');
  assert.equal(output(hostOverride.run('--yes')).success, true);
  assert.equal(fs.existsSync(path.join(hostOverride.zylos, profilePath)), false);
});

test('default add fails closed when config.json is unreadable or sandbox_new_components_default is not boolean', t => {
  const corrupt = runComponentAdd(t, sandboxDeclaration, undefined, { mode: null, npm: false });
  fs.writeFileSync(path.join(corrupt.zylos, '.zylos/config.json'), '{not-json');
  assert.equal(output(corrupt.run('--check'), 1).success, false);
  assertNoInstallation(corrupt.zylos);

  const nonBool = runComponentAdd(t, sandboxDeclaration, undefined, { mode: null, npm: false, config: { sandbox_new_components_default: 'true' } });
  assert.equal(output(nonBool.run('--check'), 1).success, false);
  assertNoInstallation(nonBool.zylos);
});

for (const [label, manifest, expectedPackages] of [
  ['non-empty system_packages', sandboxDeclaration + packageDeclaration, { apt: ['example'], pip: ['example-python'] }],
  ['empty system_packages', sandboxDeclaration + '  system_packages:\n    apt: []\n    pip: []\n', { apt: [], pip: [] }],
]) {
  test('service with ' + label + ' allows Sandbox installation with notice', t => {
    const { run, zylos } = runComponentAdd(t, manifest, undefined, { mode: '--sandbox', npm: false });
    const preview = output(run('--check'));
    assert.deepEqual(preview.install, { sandboxAllowed: true, reason: null });
    assert.equal(preview.sandboxNotice, 'SYSTEM_PACKAGES_DECLARED');
    assert.deepEqual(preview.manifest.systemPackages, expectedPackages);
    assert.equal(output(run('--yes')).success, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(zylos, profilePath))).enabled, true);
  });
}

for (const [label, manifest, probe, service, reason] of [
  ['no service', sandboxDeclaration, undefined, '', 'NOT_A_SERVICE'],
  ['no sandbox support', sandboxDeclaration, { ok: false, code: 'BWRAP_NOT_FOUND' }, undefined, 'BWRAP_NOT_FOUND'],
]) {
  test('default installation previews Host with ' + label, t => {
    const { run, zylos } = runComponentAdd(t, manifest, probe, { mode: null, service });
    const preview = output(run('--check'));
    assert.equal(preview.defaultMode, 'host');
    assert.equal(preview.mode, 'host');
    assert.deepEqual(preview.install, { sandboxAllowed: false, reason });
    assertNoInstallation(zylos);
  });
}

test('explicit Host overrides the sandbox default and rejects conflicting flags', t => {
  const { run, zylos, installedDependencies } = runComponentAdd(t, sandboxDeclaration, undefined, { host: true, config: { sandbox_new_components_default: true } });
  assert.equal(output(run('--sandbox'), 1).error, 'invalid_args');
  const preview = output(run('--check'));
  assert.equal(preview.defaultMode, 'sandbox');
  assert.equal(preview.mode, 'host');
  assert.equal(output(run('--yes')).success, true);
  assert.ok(fs.existsSync(path.join(zylos, installedSkill, 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(zylos, profilePath)), false);
  assert.equal(installedDependencies(), false);
});

test('explicit Host reinstall resets an enabled profile retained by uninstall', t => {
  const { run, zylos } = runComponentAdd(t, sandboxDeclaration, undefined, { host: true });
  const file = path.join(zylos, profilePath);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...defaultProfile('preview-test'), enabled: true }), { mode: 0o600 });
  assert.equal(output(run('--yes')).success, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).enabled, false);
});

test('default add keeps a declared provider in Host mode', t => {
  const manifest = 'provides:\n  protocol: 1\n  target: 127.0.0.1:4600\n  capabilities: [stt]\n' + sandboxDeclaration;
  const { run, zylos } = runComponentAdd(t, manifest, undefined, { mode: null, npm: false });
  const preview = output(run('--check'));
  assert.equal(preview.mode, 'host');
  assert.equal(preview.defaultMode, 'host');
  assert.equal(preview.install.reason, 'PROVIDER_HOST_REQUIRED');
  assert.equal(output(run('--sandbox', '--check'), 1).error, 'PROVIDER_HOST_REQUIRED');
  assertNoInstallation(zylos);
});

for (const mode of [null, '--sandbox']) {
  test('sandbox add ' + (mode ? 'with an explicit flag' : 'by default') + ' installs the selected preview permissions with --yes', t => {
    const { run, zylos, acquisitions, stagedSourceHash } = runComponentAdd(t, permissionDeclaration, undefined, { mode, config: mode === null ? { sandbox_new_components_default: true } : undefined });
    const decline = mode ? ['--decline', 'domain:b.com'] : [];
    assert.equal(output(run()).mode, 'sandbox');
    const preview = output(run('--check', '--yes', ...decline));
    assertNoInstallation(zylos);
    assert.ok(preview.profile.network.allowDomains.includes('a.com'));
    assert.equal(preview.profile.network.allowDomains.includes('b.com'), mode === null);
    assert.equal(output(run('--yes', ...decline)).success, true);
    assert.equal(acquisitions(), 3);
    assert.equal(stagedSourceHash(), preview.sourceTreeSha256);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(zylos, profilePath))), preview.profile);
    assert.ok(JSON.parse(fs.readFileSync(path.join(zylos, '.zylos/components.json')))['preview-test']);
  });
}

for (const support of [true, false]) {
  test('non-interactive Host install ' + (support ? 'uses staging on a sandbox-capable machine' : 'uses the direct path without sandbox support'), t => {
    const probe = support ? { ok: true } : { ok: false, code: 'BWRAP_NOT_FOUND' };
    const { run, zylos, acquisitions } = runComponentAdd(t, '', probe, { mode: null, npm: false });
    assert.equal(output(run('--yes')).success, true);
    assert.ok(fs.existsSync(path.join(zylos, installedSkill, 'SKILL.md')));
    assert.equal(acquisitions(), 1);
    const staging = path.join(zylos, '.zylos/staging');
    assert.equal(fs.existsSync(staging), support);
    if (support) assert.deepEqual(fs.readdirSync(staging), []);
  });
}

test('non-interactive Host install with only --json stages and installs immediately', t => {
  const { run, zylos, acquisitions } = runComponentAdd(t, '', { ok: true }, { mode: null, npm: false });
  const result = output(run());
  assert.equal(result.success, true);
  assert.equal(result.approvalRequired, undefined);
  assert.ok(JSON.parse(fs.readFileSync(path.join(zylos, '.zylos/components.json')))['preview-test']);
  assert.equal(acquisitions(), 1);
  assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
});

test('sandbox install binds the reduced permission profile to its approval digest', t => {
  const { run, zylos, installedDependencies } = runComponentAdd(t, permissionDeclaration);
  const full = output(run('--check'));
  const decline = ['--decline', 'domain:b.com'];
  const reduced = output(run('--check', ...decline));
  assert.deepEqual(full.profile.network.allowDomains, ['a.com', 'b.com', '*']);
  assert.notEqual(reduced.approvalDigest, full.approvalDigest);
  assert.equal(reduced.artifactSha256, full.artifactSha256);
  assert.equal(reduced.sourceTreeSha256, full.sourceTreeSha256);
  assert.equal(full.items.find(item => item.id === 'domain:*').wildcard, true);
  assert.match(output(run('--approve', full.approvalDigest, ...decline), 1).message, /new preview/i);
  assertNoInstallation(zylos);
  assert.equal(installedDependencies(), false);

  assert.equal(output(run('--approve', reduced.approvalDigest, ...decline)).success, true);
  const saved = JSON.parse(fs.readFileSync(path.join(zylos, profilePath), 'utf8'));
  assert.deepEqual(saved, reduced.profile);
  assert.deepEqual(saved.network.allowDomains, ['a.com', '*']);
  assert.deepEqual(saved.env.allowNames, ['TEST_KEY']);
  assert.deepEqual(saved.publicWeb, { enabled: true, routes: ['/preview'] });
  assert.deepEqual(saved.dashboardApi, [
    { action: 'instance.read' }, { action: 'groups.counts' },
    { action: 'groups.read', scope: { channel: 'preview-test' } },
  ]);
});

for (const [id, host] of [
  ['domain:undeclared.example', false],
  ['dashboard:groups.counts', true],
  ['domain:a.com', true],
]) {
  test(`add rejects --decline ${id} in ${host ? 'host' : 'sandbox'} mode without installing`, t => {
    const { run, zylos, installedDependencies } = runComponentAdd(t, permissionDeclaration, undefined, { host });
    const preview = output(run('--check'));
    const result = output(run('--yes', '--approve', preview.approvalDigest, '--decline', id), 1);
    assert.equal(result.error, 'invalid_decline');
    assertNoInstallation(zylos);
    assert.equal(installedDependencies(), false);
  });
}

test('host preview distinguishes default, selectable and unenforced permissions', t => {
  const { run, zylos, acquisitions, installedDependencies } =
    runComponentAdd(t, permissionDeclaration, { ok: false, code: 'BWRAP_NOT_FOUND' }, { host: true });
  const preview = output(run('--check'));
  assert.equal(preview.mode, 'host');
  assert.match(preview.reply, /Warning: Third-party component/);
  assert.match(preview.reply, /dashboard:groups\.counts \(enabled by default\)/);
  assert.match(preview.reply, /domain:\* \(all public domains, unrestricted on Host\)/);
  assert.match(preview.reply, /--approve/);
  assert.deepEqual(preview.items, [
    { id: 'env:TEST_KEY', kind: 'env', value: 'TEST_KEY', sensitive: false, enforced: false },
    { id: 'domain:a.com', kind: 'domain', value: 'a.com', sensitive: false, enforced: false },
    { id: 'domain:b.com', kind: 'domain', value: 'b.com', sensitive: false, enforced: false },
    { id: 'domain:*', kind: 'domain', value: '*', sensitive: false, wildcard: true, enforced: false },
    { id: 'route:/preview', kind: 'route', value: '/preview', sensitive: false, enforced: false },
    { id: 'dashboard:groups.counts', kind: 'dashboard', value: { action: 'groups.counts' },
      sensitive: false, hostDefault: true },
    { id: 'dashboard:groups.read@preview-test', kind: 'dashboard',
      value: { action: 'groups.read', scope: { channel: 'preview-test' } }, sensitive: true },
  ]);
  assertNoInstallation(zylos);
  assert.equal(installedDependencies(), false);
  assert.equal(acquisitions(), 1);
});

const defaultHostGrants = [{ action: 'instance.read' }, { action: 'groups.counts' }];
const sensitiveHostGrant = { action: 'groups.read', scope: { channel: 'preview-test' } };

for (const mode of ['approve', 'decline', 'yes', 'legacy JSON']) {
  test(`host add with ${mode} uses one acquisition per invocation and applies only approved extra grants`, t => {
    const { run, zylos, acquisitions } = runComponentAdd(t, permissionDeclaration, undefined, { host: true });
    let args = mode === 'yes' ? ['--yes'] : [];
    let previews = 0;
    if (mode === 'approve' || mode === 'decline') {
      const decline = mode === 'decline' ? ['--decline', 'dashboard:groups.read@preview-test'] : [];
      const preview = output(run('--check', ...decline));
      const scoped = preview.dashboardApi.find(item => item.action === 'groups.read');
      assert.deepEqual(scoped.scope, { channel: 'preview-test' });
      assert.equal(scoped.selected, mode === 'approve');
      previews++;
      args = ['--approve', preview.approvalDigest, ...decline];
    }
    assert.equal(output(run(...args)).success, true);
    assert.equal(acquisitions(), previews + 1);
    const installed = fs.statSync(path.join(zylos, installedSkill));
    assert.equal(installed.mode & 0o777, 0o777 & ~process.umask());
    if (mode === 'approve') {
      const profile = JSON.parse(fs.readFileSync(path.join(zylos, profilePath), 'utf8'));
      assert.equal(profile.enabled, false);
      assert.deepEqual(profile.dashboardApi, [{ action: 'instance.read' }, sensitiveHostGrant]);
      assert.deepEqual(profile.env.allowNames, []);
      assert.deepEqual(profile.network.allowDomains, []);
    } else {
      assert.equal(fs.existsSync(path.join(zylos, profilePath)), false);
    }
    const grants = output(run('--inspect-host-grants')).dashboardApi;
    assert.deepEqual(grants, mode === 'approve'
      ? [defaultHostGrants[0], sensitiveHostGrant, defaultHostGrants[1]] : defaultHostGrants);
    if (previews) assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
  });
}

for (const [mode, host, decline] of [
  ['Host with default grants', true, ['--decline', 'dashboard:groups.read@preview-test']],
  ['Host with a sensitive grant', true, []],
  ['sandbox', false, []],
]) {
  test(`staged reinstall replaces the retained uninstall profile in ${mode} mode`, t => {
    const { run, zylos } = runComponentAdd(t, permissionDeclaration + (host ? '  persistent_home: true\n' : ''), undefined, { host });
    const file = path.join(zylos, profilePath);
    for (const directory of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
      fs.mkdirSync(path.join(zylos, directory), { mode: 0o700 });
    }
    const leftover = { ...defaultProfile('preview-test'), enabled: true, autoUpgrade: true };
    leftover.mount.persistentHome = true;
    fs.writeFileSync(file, JSON.stringify(leftover), { mode: 0o600 });
    const preview = output(run('--check', ...decline));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), leftover);
    assert.equal(output(run('--approve', preview.approvalDigest, ...decline)).success, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), preview.profile);
    assert.equal(preview.profile.enabled, !host);
    assert.equal(preview.profile.autoUpgrade, false);
    assert.equal(preview.profile.mount.persistentHome, false);
    if (host) {
      const grants = output(run('--inspect-host-grants')).dashboardApi;
      assert.deepEqual(grants, decline.length
        ? defaultHostGrants : [defaultHostGrants[0], sensitiveHostGrant, defaultHostGrants[1]]);
    }
  });
}

test('failed staged host npm install restores the retained profile byte for byte', t => {
  const { run, zylos } = runComponentAdd(t, permissionDeclaration, undefined, { host: true, npm: true });
  const file = path.join(zylos, profilePath);
  for (const directory of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
    fs.mkdirSync(path.join(zylos, directory), { mode: 0o700 });
  }
  const leftover = { ...defaultProfile('preview-test'), enabled: true, autoUpgrade: true };
  leftover.mount.persistentHome = true;
  const original = Buffer.from(JSON.stringify(leftover, null, '\t') + '\r\n');
  fs.writeFileSync(file, original, { mode: 0o600 });
  const registry = path.join(zylos, '.zylos/components.json');
  fs.writeFileSync(registry, '{}\n');

  const preview = output(run('--check'));
  const failure = output(run('--approve', preview.approvalDigest), 1);
  assert.equal(failure.error, 'npm_install_failed');
  assert.match(failure.message, /exit 9/);
  assert.equal(fs.existsSync(path.join(zylos, installedSkill)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
});

test('explicit Host add installs directly when stdin is not a TTY', t => {
  const { run, zylos, acquisitions } =
    runComponentAdd(t, permissionDeclaration, undefined, { host: true, json: false, service: '' });
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const components = JSON.parse(fs.readFileSync(path.join(zylos, '.zylos/components.json'), 'utf8'));
  assert.equal(components['preview-test'].type, 'declarative');
  assert.equal(fs.existsSync(path.join(zylos, installedSkill, 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(zylos, profilePath)), false);
  assert.equal(acquisitions(), 1);
});

test('component list shows sandbox selection and handles unreadable profiles', t => {
  const root = fixture(t);
  const profileDir = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({
    'sandbox-test': { version: '1.0.0' }, 'host-test': { version: '1.0.0' },
    'disabled-test': { version: '1.0.0' }, 'invalid-test': { version: '1.0.0' },
  }));
  const profileModule = new URL('../../../skills/dashboard/public/js/wb/sandbox-profile.js', import.meta.url).href;
  const componentModule = new URL('../../commands/component.js', import.meta.url).href;
  const script = `
    import { writeFileSync } from 'node:fs';
    import { defaultProfile } from ${JSON.stringify(profileModule)};
    for (const [name, enabled] of [['sandbox-test', true], ['disabled-test', false]]) {
      writeFileSync(${JSON.stringify(profileDir)} + '/' + name + '.json',
        JSON.stringify({ ...defaultProfile(name), enabled }), { mode: 0o600 });
    }
    writeFileSync(${JSON.stringify(path.join(profileDir, 'invalid-test.json'))}, '{broken', { mode: 0o600 });
    await (await import(${JSON.stringify(componentModule)})).listComponents();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { env: { ...process.env, HOME: root, ZYLOS_DIR: root, NO_COLOR: '1' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  for (const [name, mode] of [['sandbox-test', 'Sandbox'], ['host-test', 'Host'],
    ['disabled-test', 'Host'], ['invalid-test', 'Sandbox']]) {
    const block = result.stdout.split('\n\n').find(item => item.includes(name));
    assert.ok(block, name);
    assert.ok(block.includes('Installation: ' + mode), block);
  }
});

test('staging runs npm ci for a lockfile and rejects source changes while ignoring installed dependencies', async t => {
  const root = fixture(t);
  const staged = await prepareComponentStaging({ root, name: 'test', opId: 'install' }, {
    acquire(_, directory) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: test\n---\n');
      fs.writeFileSync(path.join(directory, 'package.json'), '{}');
      fs.writeFileSync(path.join(directory, 'package-lock.json'), '{}');
      return { success: true };
    },
  });
  const update = skill => fs.writeFileSync(path.join(staged.directory, 'SKILL.md'), skill);
  const domains = ['api.example.org', '*.cdn.example.org'];
  await installStagedDependencies({ root, name: 'test', ...staged, domains }, {
    run(options) {
      assert.equal(options.staging, 'test-install');
      assert.deepEqual(options.stagingDomains, domains);
      assert.equal(options.command, '/zylos/runtime/bin/npm');
      assert.equal(options.args[0], 'ci');
      const child = new EventEmitter();
      child.pid = 12;
      process.nextTick(() => {
        fs.mkdirSync(path.join(staged.directory, 'node_modules'));
        fs.writeFileSync(path.join(staged.directory, 'node_modules/dep.js'), 'dependency');
        assert.equal(hashComponentSourceTree(staged.directory), staged.sourceTreeSha256);
        update('---\nname: test\n---\nModified');
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.throws(() => assertStagedSourceHash(staged.directory, staged.sourceTreeSha256), { code: 'SANDBOX_SOURCE_CHANGED' });
  removeComponentStaging(root, 'test', staged.staging);
  assert.equal(fs.existsSync(staged.directory), false);
});

test('staging caps npm connections below the default gateway limit with or without a lockfile', async t => {
  const root = fixture(t);
  const directory = path.join(root, '.zylos/staging/test-install');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');

  for (const command of ['install', 'ci']) {
    if (command === 'ci') fs.writeFileSync(path.join(directory, 'package-lock.json'), '{}');
    await installStagedDependencies({ root, name: 'test', staging: 'test-install' }, {
      run({ args }) {
        assert.equal(args[0], command);
        const maxSockets = Number(args.find(arg => arg.startsWith('--maxsockets='))?.split('=')[1]);
        assert.ok(Number.isInteger(maxSockets) && maxSockets > 0 && maxSockets < DEFAULT_GATEWAY_RPC_LIMIT,
          `npm ${command} must set --maxsockets below ${DEFAULT_GATEWAY_RPC_LIMIT}`);
        const child = new EventEmitter();
        process.nextTick(() => child.emit('close', 0, null));
        return child;
      },
    });
  }
});

function npmFixture(t) {
  const root = fixture(t);
  const staging = 'test-install';
  const directory = path.join(root, '.zylos/staging', staging);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');
  return { root, name: 'test', staging };
}

function npmOutput({ stdout = '', stderr = '', code = 1 } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code, null);
    });
    return child;
  };
}

test('staging drains both npm pipes continuously and retains at most 4096 output bytes', async t => {
  const npm = npmFixture(t);
  const script = `
    process.exitCode = 1;
    process.stdout.write('stdout-start\\n' + 'a'.repeat(160 * 1024) + '\\n', () => {
      process.stderr.write('stderr-start\\n' + ('stderr line\\n').repeat(16 * 1024) + 'last npm line');
    });
  `;
  await assert.rejects(installStagedDependencies(npm, {
    timeout: 5000,
    run(_options, { stdio }) {
      const child = spawn(process.execPath, ['-e', script], { stdio });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      return child;
    },
  }), error => {
    assert.equal(error.code, 'npm_install_failed');
    assert.match(error.message, /^Staged npm install failed \(1\)\nnpm output \(last 4 KB\):\n…\(truncated\)\n/);
    const output = error.message.split('…(truncated)\n')[1];
    assert.ok(Buffer.byteLength(output) <= 4096);
    assert.doesNotMatch(output, /stdout-start|stderr-start/);
    assert.ok(output.includes('last npm line'));
    return true;
  });
});

test('staging preserves the exact npm tail across many small writes to both pipes', async t => {
  const lines = Array.from({ length: 300 }, (_, index) => {
    const stream = index % 2 === 0 ? 'stdout' : 'stderr';
    return { stream, text: `npm ${stream} line ${index} with diagnostic details\n` };
  });
  const tail = Buffer.from(lines.map(line => line.text).join('')).subarray(-4096);
  const expected = tail.subarray(tail.indexOf(0x0a) + 1).toString('utf8');
  await assert.rejects(installStagedDependencies(npmFixture(t), {
    run() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      let index = 0;
      function writeLine() {
        const { stream, text } = lines[index++];
        child[stream].write(text);
        if (index < lines.length) {
          setImmediate(writeLine);
        } else {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 1, null);
        }
      }
      setImmediate(writeLine);
      return child;
    },
  }), {
    code: 'npm_install_failed',
    message: 'Staged npm install failed (1)\nnpm output (last 4 KB):\n…(truncated)\n' + expected,
  });
});

test('staging includes the npm stderr diagnostic in quiet CLI failures', async t => {
  const stdio = ['ignore', 'ignore', 'ignore'];
  const run = npmOutput({ stderr: 'curl: (56) Proxy CONNECT aborted' });
  await assert.rejects(installStagedDependencies(npmFixture(t), {
    stdio,
    run(options, spawnOptions) {
      assert.deepEqual(spawnOptions.stdio, ['ignore', 'pipe', 'pipe']);
      return run(options);
    },
  }), {
    code: 'npm_install_failed',
    message: 'Staged npm install failed (1)\nnpm output (last 4 KB):\ncurl: (56) Proxy CONNECT aborted',
  });
  assert.deepEqual(stdio, ['ignore', 'ignore', 'ignore']);
});

test('staging removes npm output controls and redacts URL userinfo and query strings', async t => {
  const run = npmOutput({
    stdout: '\x1b[31mnpm warning\x1b[0m\n',
    stderr: '\x00\x7f\x1b]0;hidden title\x07npm notice \x1b]0;unfinished title\nnpm\tERR https://user:secret@h/p?token=abc\r\n',
  });
  await assert.rejects(installStagedDependencies(npmFixture(t), { run }), {
    code: 'npm_install_failed',
    message: 'Staged npm install failed (1)\nnpm output (last 4 KB):\nnpm warning\nnpm notice \nnpm\tERR https://***@h/p?***\n',
  });
});

test('staging preserves the final diagnostic when URL redaction expands the npm output tail', async t => {
  const urls = '\nhttps://a@h/p?b\nhttps://c@h/p\n';
  const lastLine = '\nnpm error dependency download failed';
  const prefix = '😀😀';
  const filler = 'x'.repeat(4096 - Buffer.byteLength(prefix + urls + lastLine));
  const stderr = prefix + filler + urls + lastLine;
  const sanitizedTail = filler + '\nhttps://***@h/p?***\nhttps://***@h/p\n' + lastLine;
  // Redaction adds six bytes. The new boundary falls inside the second emoji.
  assert.equal(Buffer.byteLength(stderr), 4096);
  assert.equal(Buffer.byteLength(sanitizedTail), 4094);
  await assert.rejects(installStagedDependencies(npmFixture(t), { run: npmOutput({ stderr }) }), error => {
    assert.equal(error.code, 'npm_install_failed');
    const header = 'Staged npm install failed (1)\nnpm output (last 4 KB):\n…(truncated)\n';
    assert.ok(error.message.startsWith(header));
    const diagnostic = error.message.slice(header.length);
    assert.ok(diagnostic.endsWith(lastLine));
    assert.ok(Buffer.byteLength(diagnostic) <= 4096);
    assert.doesNotMatch(diagnostic, /\uFFFD/);
    assert.equal(diagnostic, sanitizedTail);
    return true;
  });
});

test('staging discards a truncated URL line before sanitizing the captured output', async t => {
  const url = 'https://user:secret@h/p?token=abc';
  for (const fragment of ['er:secret@h/p?token=abc', 'bc']) {
    const diagnostic = '\nnpm error proxy disconnected\nnpm error download failed\n';
    const filler = 'x'.repeat(4096 - Buffer.byteLength(fragment + diagnostic));
    const stderr = 'npm error ' + url + diagnostic + filler;
    const expected = 'Staged npm install failed (1)\nnpm output (last 4 KB):\n…(truncated)\n' +
      diagnostic.slice(1) + filler;
    await assert.rejects(installStagedDependencies(npmFixture(t), { run: npmOutput({ stderr }) }), {
      code: 'npm_install_failed', message: expected,
    });
  }
});

test('staging reports only the truncation marker when the npm output tail contains no newline', async t => {
  const stderr = 'a'.repeat(5000);
  await assert.rejects(installStagedDependencies(npmFixture(t), { run: npmOutput({ stderr }) }), {
    code: 'npm_install_failed',
    message: 'Staged npm install failed (1)\nnpm output (last 4 KB):\n…(truncated)',
  });
});

test('staging discards buffered npm output on success', async t => {
  const result = await installStagedDependencies(npmFixture(t), {
    run: npmOutput({ stdout: 'npm progress', stderr: 'npm warning', code: 0 }),
  });
  assert.equal(result, undefined);
});

test('staging terminates a timed out npm child and includes captured output', async t => {
  await assert.rejects(installStagedDependencies(npmFixture(t), {
    timeout: 1,
    run() {
      const child = new EventEmitter();
      child.stderr = new PassThrough();
      process.nextTick(() => child.stderr.write('npm retrying'));
      child.kill = signal => {
        assert.equal(signal, 'SIGTERM');
        child.stderr.end();
        child.emit('close', null, signal);
      };
      return child;
    },
  }), {
    code: 'npm_install_failed',
    message: 'Staged npm install timed out\nnpm output (last 4 KB):\nnpm retrying',
  });
});

test('staging passes inherited npm output through without capturing it', async t => {
  await assert.rejects(installStagedDependencies(npmFixture(t), {
    stdio: 'inherit',
    run(_options, { stdio }) {
      assert.equal(stdio, 'inherit');
      const child = new EventEmitter();
      Object.defineProperty(child, 'stdout', { get() { assert.fail('Inherited output cannot be captured'); } });
      process.nextTick(() => child.emit('close', 1, null));
      return child;
    },
  }), { code: 'npm_install_failed', message: 'Staged npm install failed (1)' });
});

test('staging exposes only its candidate as a writable host mount and uses a disposable npm cache', async t => {
  const root = fixture(t);
  const staged = await prepareComponentStaging({ root, name: 'test', opId: 'install' }, {
    acquire(_, directory) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: test\n---\n');
      return { success: true };
    },
  });
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ npm_registry: 'https://packages.example/' }));
  const socketDir = path.join(root, 'only-install-socket');
  const args = componentMountArgs(root, { name: 'test' }, socketDir, { staging: staged.staging });
  const values = flag => args.flatMap((arg, index) => arg === flag ? [args.slice(index + 1, index + 3)] : []);
  assert.deepEqual(values('--bind'), [[staged.directory, '/zylos/staging']]);
  assert.ok(values('--setenv').some(pair => pair.join('=') === 'npm_config_cache=/tmp/npm-cache'));
  assert.ok(values('--setenv').some(pair => pair.join('=') === 'npm_config_registry=https://packages.example/'));
  const userConfig = values('--setenv').find(pair => pair[0] === 'npm_config_userconfig')?.[1];
  const globalConfig = values('--setenv').find(pair => pair[0] === 'npm_config_globalconfig')?.[1];
  assert.equal(userConfig, '/tmp/npm-userconfig');
  assert.equal(globalConfig, '/tmp/npm-globalconfig');
  assert.notEqual(userConfig, globalConfig);
  assert.ok(values('--ro-bind').some(pair => pair[0] === socketDir && pair[1] === '/zylos/sock'));
  assert.ok(args.includes('/tmp'));
  assert.equal(args.some(arg => arg.includes('/.npm')), false);
  assert.equal(args.includes('/zylos/component'), false);
});

test('staging egress is scoped to the registry and disappears on unregister', async t => {
  const root = fixture(t);
  const { createConnection } = await import('node:net');
  const { once } = await import('node:events');
  const { startSandboxGateway } = await import('../sandbox/host-gateway.js');
  const { sandboxGatewayRequest } = await import('../sandbox/gateway.js');
  const { prepareSandboxSocketDir, writeSandboxRun } = await import('../sandbox/run-record.js');
  const { stagingProfileHash } = await import('../sandbox/staging.js');
  const name = 'test';
  const staging = 'test-install';
  const id = 'npm';
  const socketDir = prepareSandboxSocketDir(root, id);
  const resolved = [];
  const gateway = await startSandboxGateway({
    root,
    verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async domain => { resolved.push(domain); return ['9.9.9.9']; },
    dial: async () => { throw new Error('Injected dial failure'); },
  });
  t.after(gateway.close);
  writeSandboxRun(root, {
    id, kind: 'component', target: 'component:' + name, state: 'running', staging,
    runnerPid: 1, runnerPidStartTime: '1', pgid: 1, bootId: 'test',
    childPid: 2, childPidStartTime: '2', innerPid: 3, innerPidStartTime: '3',
    socketDir, profileHash: stagingProfileHash(root, staging), startedAt: new Date().toISOString(), lastError: null,
  }, { create: true });
  await sandboxGatewayRequest(root, 'register', id);
  assert.deepEqual(fs.readdirSync(socketDir), ['egress.sock']);
  async function connect(authority) {
    const socket = createConnection(path.join(socketDir, 'egress.sock'));
    try {
      await once(socket, 'connect');
      socket.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n');
      const [response] = await once(socket, 'data');
      return response.toString();
    } finally {
      socket.destroy();
    }
  }
  assert.match(await connect('example.org:443'), /403 Forbidden/);
  assert.match(await connect('registry.npmjs.org:444'), /403 Forbidden/);
  assert.deepEqual(resolved, []);
  assert.match(await connect('registry.npmjs.org:443'), /502 Bad Gateway/);
  assert.deepEqual(resolved, ['registry.npmjs.org']);
  await sandboxGatewayRequest(root, 'unregister', id);
  assert.deepEqual(fs.readdirSync(socketDir), []);
});

const hostManifest = body => '---\nname: preview-test\n' + body + '---\n';

test('Host interactive add accepts an in-package SKILL.md link', t => {
  const { run, source, zylos } = runComponentAdd(t, null, undefined, { host: true, json: false, interactive: true });
  fs.writeFileSync(path.join(source, 'guide.md'), hostManifest(''));
  fs.symlinkSync('guide.md', path.join(source, 'SKILL.md'));
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Proceed with installation/);
  assert.equal(fs.readlinkSync(path.join(zylos, installedSkill, 'SKILL.md')), 'guide.md');
});

function linkExtraFiles(source) {
  const target = path.join(path.dirname(source), 'extra.md');
  fs.writeFileSync(target, 'external content\n');
  fs.symlinkSync('../extra.md', path.join(source, 'relative.md'));
  fs.symlinkSync(target, path.join(source, 'absolute.md'));
  return target;
}

for (const interactive of [true, false]) {
  test('Host add preserves external links with ' + (interactive ? 'terminal confirmation' : 'digest approval'), t => {
    const { run, source, zylos } = runComponentAdd(t, '', undefined, {
      host: true, service: '', json: !interactive, interactive,
    });
    const target = linkExtraFiles(source);
    const result = interactive ? run() : run('--approve', output(run('--check')).approvalDigest);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.readlinkSync(path.join(zylos, installedSkill, 'relative.md')), '../extra.md');
    assert.equal(fs.readlinkSync(path.join(zylos, installedSkill, 'absolute.md')), target);
  });
}

test('Host interactive add falls back for malformed frontmatter', t => {
  const { run, runSource, source, zylos } = runComponentAdd(t, null, undefined, { host: true, json: false, interactive: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), hostManifest('description: [\n'));
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Proceed with installation/);
  assert.ok(fs.existsSync(path.join(zylos, installedSkill, 'SKILL.md')));
  const registry = JSON.parse(fs.readFileSync(path.join(zylos, '.zylos/components.json'), 'utf8'));
  assert.deepEqual(registry['preview-test'].commandBins, {});

  const second = path.join(path.dirname(source), 'command-fixture');
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second, 'SKILL.md'), '---\nname: command-fixture\nbin:\n  example-cli: command\n---\n');
  fs.writeFileSync(path.join(second, 'command'), '#!/bin/sh\n', { mode: 0o755 });
  const installed = runSource(second, '--yes');
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  assert.match(fs.readFileSync(path.join(zylos, 'bin', 'example-cli'), 'utf8'), /--declared command-fixture -- example-cli/);
  const doctor = output(run('--inspect-doctor'));
  assert.ok(doctor.issues.some(issue => issue.id === 'component_command_entry' &&
    /Could not read SKILL.md for preview-test/.test(issue.label)));
});

test('Host add rejects a bin declaration that is not a mapping', t => {
  const { run, source, zylos } = runComponentAdd(t, null, undefined, { host: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), hostManifest('bin: [command]\n'));
  const rejected = output(run('--approve', output(run('--check')).approvalDigest), 1);
  assert.match(rejected.message, /Invalid SKILL.md bin declarations/);
  assertNoInstallation(zylos);
});

test('default add rejects a sandbox declaration with invalid sources until Host is selected', t => {
  const { run, source, zylos } = runComponentAdd(t, sandboxDeclaration, undefined, { mode: null, npm: false, config: { sandbox_new_components_default: true } });
  linkExtraFiles(source);
  const rejected = output(run('--yes'), 1);
  assert.equal(rejected.error, 'SANDBOX_SOURCE_INVALID');
  assert.match(rejected.message, /--host/);
  assertNoInstallation(zylos);
  const preview = output(run('--host', '--check'));
  assert.equal(preview.mode, 'host');
  assert.equal(output(run('--host', '--approve', preview.approvalDigest)).success, true);
});

for (const kind of ['external link', 'missing manifest', 'dangling manifest link']) {
  test('explicit Sandbox reports invalid source before eligibility for ' + kind, t => {
    const { run, source, zylos } = runComponentAdd(t, kind === 'external link' ? '' : null, undefined,
      { npm: false, service: '' });
    if (kind === 'external link') linkExtraFiles(source);
    if (kind === 'dangling manifest link') fs.symlinkSync('missing.md', path.join(source, 'SKILL.md'));
    assert.equal(output(run('--yes'), 1).error, 'SANDBOX_SOURCE_INVALID');
    assertNoInstallation(zylos);
  });
}

test('terminal Host add shows permissions and prints a digest when it stops for review', t => {
  const { run } = runComponentAdd(t, permissionDeclaration, undefined,
    { host: true, service: '', json: false, interactive: true });
  const preview = output(run('--check', '--json'));
  const check = run('--check');
  const install = run();
  for (const result of [check, install]) {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Component:.*preview-test/);
    assert.match(result.stdout, /Installation mode: Host/);
    assert.match(result.stdout, /env:TEST_KEY/);
    assert.doesNotMatch(result.stdout, /"sourceTreeSha256"/);
  }
  assert.ok(check.stdout.includes('Approval digest: ' + preview.approvalDigest));
  assert.doesNotMatch(install.stdout, /Approval digest:/);
});

test('non-interactive Host preview prints the digest and how to approve', t => {
  const { run, zylos } = runComponentAdd(t, permissionDeclaration, undefined,
    { host: true, service: '', json: false });
  const decline = ['--decline', 'dashboard:groups.read@preview-test'];
  const preview = output(run('--check', '--json', ...decline));
  const terminal = run(...decline);
  assert.equal(terminal.status, 0, terminal.stderr + terminal.stdout);
  assert.match(terminal.stdout, /Installation mode: Host/);
  assert.ok(terminal.stdout.includes('Approval digest: ' + preview.approvalDigest));
  assert.ok(terminal.stdout.includes('--approve ' + preview.approvalDigest));
  assert.doesNotMatch(terminal.stdout, /Proceed with installation|"sourceTreeSha256"/);
  assertNoInstallation(zylos);
});

const stageManifest = hostManifest('sandbox:\n  env: [STAGED_ENV]\n  dashboard_api:\n    - action: schedules.read\n      scope: own_channel\n');
const finalManifest = hostManifest('sandbox:\n  env: [FINAL_ENV]\n  dashboard_api:\n    - action: groups.read\n      scope: own_channel\n');

function externalManifest(t, { link = 'direct', content = finalManifest, ...options } = {}) {
  const f = runComponentAdd(t, null, undefined, { host: true, stagedSkillTarget: stageManifest, ...options });
  const file = path.join(f.zylos, '.claude/skills/shared/SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const skill = path.join(f.source, 'SKILL.md');
  if (link === 'direct') {
    fs.symlinkSync('../shared/SKILL.md', skill);
  } else {
    fs.symlinkSync('docs/SKILL.md', skill);
    const docs = path.join(f.source, 'docs');
    if (link === 'directory') fs.symlinkSync('../shared', docs);
    else {
      fs.mkdirSync(docs);
      fs.symlinkSync('../../shared/SKILL.md', path.join(docs, 'SKILL.md'));
    }
  }
  return { ...f, file };
}

for (const link of ['direct', 'indirect', 'directory']) {
  test('Host terminal preview resolves the final manifest through a ' + (link === 'indirect' ? 'nested file' : link) + ' link', t => {
    const { run, zylos } = externalManifest(t, { link, json: false, interactive: true });
    const preview = run('--check');
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /env:FINAL_ENV/);
    assert.doesNotMatch(preview.stdout, /STAGED_ENV/);
    if (link === 'directory') {
      const installed = run();
      assert.equal(installed.status, 0, installed.stdout + installed.stderr);
      assert.deepEqual(parseSkillMd(path.join(zylos, installedSkill)).frontmatter.sandbox.env, ['FINAL_ENV']);
    }
  });
}

test('Host approval grants only the final external manifest permissions', t => {
  const { run, zylos } = externalManifest(t);
  const preview = output(run('--check'));
  assert.equal(preview.type, 'declarative');
  assert.equal(output(run('--approve', preview.approvalDigest)).success, true);
  const grants = JSON.parse(fs.readFileSync(path.join(zylos, profilePath), 'utf8')).dashboardApi;
  assert.ok(grants.some(grant => grant.action === 'groups.read'));
  assert.ok(!grants.some(grant => grant.action === 'schedules.read'));
});

test('Host compatibility checks the final external manifest', t => {
  const { run, zylos } = externalManifest(t, { content: hostManifest('engines:\n  zylos: ">=999.0.0"\n') });
  assert.equal(output(run('--check'), 1).error, 'CORE_VERSION_TOO_OLD');
  assertNoInstallation(zylos);
});

test('Host approval binds the external env declaration even with unchanged profile', t => {
  const { run, zylos, file } = externalManifest(t);
  const preview = output(run('--check'));
  fs.writeFileSync(file, finalManifest.replace('FINAL_ENV', 'CHANGED_ENV'));
  assert.equal(output(run('--check')).targetProfileHash, preview.targetProfileHash);
  assert.equal(output(run('--approve', preview.approvalDigest), 1).error, 'approval_mismatch');
  assertNoInstallation(zylos);
});

for (const content of [hostManifest('sandbox:\n  env: [CHANGED_ENV]\n'), null]) {
  test('Host publication refuses an external manifest ' + (content ? 'changed' : 'removed') + ' after approval', t => {
    // Inject the change inside the command's admission callback, after digest comparison.
    const beforeAdmission = { file: '', content };
    const { run, zylos, file } = externalManifest(t, { beforeAdmission });
    beforeAdmission.file = file;
    const preview = output(run('--check'));
    assert.equal(output(run('--approve', preview.approvalDigest), 1).error, 'approval_mismatch');
    assertNoInstallation(zylos);
  });
}

test('Host source hashing retains the strict hash for an eligible tree', t => {
  const directory = fs.realpathSync(fixture(t));
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, 'SKILL.md');
  fs.writeFileSync(file, '---\nname: test\n---\n');
  fs.chmodSync(file, 0o644);
  fs.symlinkSync('SKILL.md', path.join(directory, 'guide.md'));
  const expected = 'd70b7a1548574204bdd8fd06102a10e9510ab1fa7bf9332923fa88e701cda005';
  assert.equal(hashComponentSourceTree(directory), expected);
  assert.equal(hashComponentSourceTree(directory, { hostRules: true }), expected);
});

test('sandbox source validation identifies manifest and link problems without capturing read errors', t => {
  const directory = fs.realpathSync(fixture(t));
  const file = path.join(directory, 'SKILL.md');
  fs.symlinkSync('guide.md', file);
  assert.match(sandboxSourceProblem(directory).message, /regular SKILL.md/);
  fs.unlinkSync(file);
  fs.writeFileSync(file, '---\ndescription: [\n---\n');
  assert.equal(sandboxSourceProblem(directory).code, 'SANDBOX_SOURCE_INVALID');
  fs.writeFileSync(file, hostManifest(''));
  assert.equal(sandboxSourceProblem(directory), null);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (filename, ...args) => {
    if (filename === file) throw Object.assign(new Error('fixture read failed'), { code: 'EACCES' });
    return read(filename, ...args);
  });
  assert.throws(() => sandboxSourceProblem(directory), { code: 'EACCES' });
  t.mock.restoreAll();
  fs.symlinkSync('../external', path.join(directory, 'extra'));
  assert.match(sandboxSourceProblem(directory).message, /leaves source tree/);
});

test('Host staging rejects dangling or non-regular SKILL.md targets', t => {
  const directory = fs.realpathSync(fixture(t));
  fs.symlinkSync('guide', path.join(directory, 'SKILL.md'));
  assert.throws(() => readHostSkill(directory), { code: 'INVALID_SKILL_MD' });
  fs.mkdirSync(path.join(directory, 'guide'));
  assert.throws(() => readHostSkill(directory), { code: 'INVALID_SKILL_MD' });
});

test('Host and strict tree hashing both reject special entries', t => {
  const directory = fs.realpathSync(fixture(t));
  const made = spawnSync('mkfifo', [path.join(directory, 'pipe')]);
  assert.equal(made.status, 0, String(made.stderr));
  for (const hostRules of [true, false]) {
    assert.throws(() => hashComponentSourceTree(directory, { hostRules }), /Unsupported staged component entry/);
  }
});
