// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME
// and a short TMPDIR, using TZ=Asia/Singapore. Each fixture uses its own
// directories and stub tools, so the CLI never touches the live instance.
// Run for changes to local source staging and upgrades or to install/upgrade inference quota hints.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { test } from 'node:test';

const cli = path.resolve(import.meta.dirname, '../cli/zylos.js');
const offline = { ZYLOS_UPSTREAM_CONFIG: 'https://offline.example.test/profile.json' };
const originalPayload = 'top\nline 2\nline 3\nline 4\nline 5\nline 6\nbottom\n';

function fixture(t, { stubSandboxProbe = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loc-up-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const zylosDir = path.join(root, 'zylos');
  const configDir = path.join(zylosDir, '.zylos');
  const pm2Home = path.join(root, 'pm2');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  for (const dir of [home, configDir, pm2Home, tmp, bin]) fs.mkdirSync(dir, { recursive: true });
  const componentsFile = path.join(configDir, 'components.json');
  fs.writeFileSync(componentsFile, '{}');
  fs.writeFileSync(path.join(bin, 'pm2'), '#!/bin/sh\n[ "$1" = jlist ] && { echo "[]"; exit 0; }\nexit 97\n', { mode: 0o755 });
  for (const tool of ['curl', 'gh', 'npm', 'tmux']) {
    fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  }

  const env = {
    HOME: home, ZYLOS_DIR: zylosDir, PM2_HOME: pm2Home, TMPDIR: tmp, TMUX_TMPDIR: tmp,
    TZ: 'Asia/Singapore', PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    ZYLOS_GH_RETRY_DELAY_MS: '',
  };
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR', 'TMUX_TMPDIR']) {
    assert.ok(fs.realpathSync(env[key]).startsWith(fs.realpathSync(root) + path.sep));
  }

  function run(args, expectedStatus = 0, extraEnv = {}) {
    const preload = stubSandboxProbe
      ? ['--import', new URL('../cli/lib/__tests__/helpers/mock-sandbox-probe.js', import.meta.url).href]
      : [];
    const result = spawnSync(process.execPath, [...preload, cli, ...args], {
      cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 12000, killSignal: 'SIGKILL',
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, expectedStatus, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  }
  const add = source => run(['add', source, '--yes', '--json']);
  const upgrade = (target, status = 0) => run(['upgrade', target, '--yes', '--skip-eval', '--json'], status);
  const check = (target, status = 0) => run(['upgrade', target, '--check', '--skip-eval', '--json'], status);
  const records = () => JSON.parse(fs.readFileSync(componentsFile, 'utf8'));
  const installed = (name, file = 'payload.txt') => path.join(zylosDir, '.claude', 'skills', name, file);

  function source(dir, name, version, content = originalPayload) {
    const target = path.join(root, dir);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), `---\nname: ${name}\n${version ? `version: ${version}\n` : ''}---\n`);
    fs.writeFileSync(path.join(target, 'payload.txt'), content);
    return target;
  }
  const archive = (dir, filename = 'package.tar.gz') => {
    const file = path.join(root, filename);
    execFileSync('tar', ['-czf', file, '-C', root, dir], { timeout: 3000 });
    return file;
  };
  function asGitHub(name, repo) {
    const entries = records();
    entries[name] = {
      ...entries[name], repo, isThirdParty: !repo.startsWith('zylos-ai/'),
      source: { type: 'github-release', repo, ref: 'v1.0.0', refType: 'tag' },
    };
    fs.writeFileSync(componentsFile, JSON.stringify(entries));
  }

  return { add, upgrade, check, run, records, installed, source, archive, asGitHub };
}

// Boundary: local directory staging and the three-way merge pipeline. Run when
// local source resolution, staging or component merge changes. Skip for unrelated services.
test('updates a directory source in place and merges edits against its install baseline', t => {
  const f = fixture(t);
  const source = f.source('source', 'demo', '1.0.0');
  f.add(source);
  fs.writeFileSync(f.installed('demo'), originalPayload.replace('top', 'local edit'));
  f.source('source', 'demo', '1.1.0', originalPayload.replace('bottom', 'upstream edit'));

  const preview = f.check('demo');
  assert.equal(preview.hasUpdate, true);
  assert.equal(preview.latest, '1.1.0');
  assert.equal(f.records().demo.version, '1.0.0');
  assert.equal(f.upgrade('demo').success, true);
  assert.equal(f.records().demo.version, '1.1.0');
  assert.deepEqual(f.records().demo.source, { type: 'local-dir', path: source, commit: null });
  assert.equal(fs.readFileSync(f.installed('demo'), 'utf8'), originalPayload.replace('top', 'local edit').replace('bottom', 'upstream edit'));
});

// Boundary: single local upgrade with a failing upstream and a fresh cache directory.
// Run when upstream preparation or local-source routing changes. Skip for unrelated services.
test('upgrades a local component when the upstream profile is unreachable and uncached', t => {
  const f = fixture(t);
  f.add(f.source('source', 'demo', '1.0.0'));
  f.source('source', 'demo', '1.1.0');

  // The fixture's curl stub fails every request and the fixture has no cached profile.
  const result = f.run(['upgrade', 'demo', '--yes', '--skip-eval', '--json'], 0, offline);
  assert.equal(result.success, true);
  assert.equal(result.to, '1.1.0');
  assert.equal(f.records().demo.version, '1.1.0');
});

// Boundary: archive metadata and provenance on disk, including path replacement.
// Run when local archive acquisition or source recording changes. Skip for unrelated services.
test('uses a replaced archive at the recorded path and records a new path after upgrade', t => {
  const f = fixture(t);
  f.source('archive-content', 'demo', '1.0.0');
  const archive = f.archive('archive-content');
  f.add(archive);
  f.source('archive-content', 'demo', '1.1.0');
  f.archive('archive-content');
  assert.equal(f.check('demo').latest, '1.1.0');
  assert.equal(f.upgrade('demo').to, '1.1.0');
  assert.deepEqual(f.records().demo.source, { type: 'local-tarball', path: archive, commit: null });

  const newPath = f.source('new directory', 'demo', '1.2.0');
  const preview = f.check('./new directory');
  assert.equal(preview.source.path, newPath);
  assert.equal(preview.hasUpdate, true);
  assert.equal(f.upgrade('./new directory').to, '1.2.0');
  assert.deepEqual(f.records().demo.source, { type: 'local-dir', path: newPath, commit: null });

  f.source('archive-content', 'demo', '1.3.0');
  const movedArchive = f.archive('archive-content', 'moved.tar.gz');
  assert.equal(f.upgrade('./moved.tar.gz').to, '1.3.0');
  assert.deepEqual(f.records().demo.source, { type: 'local-tarball', path: movedArchive, commit: null });
});

// Boundary: target validation before any installed component or record changes.
// Run when identity, version or missing-path guards change. Skip for unrelated services.
test('refuses missing, mismatched and older local packages before changing the installation', t => {
  const f = fixture(t);
  const source = f.source('source', 'demo', '1.1.0');
  f.add(source);
  const before = f.records().demo;
  const installed = fs.readFileSync(f.installed('demo'), 'utf8');

  const unregistered = f.source('unregistered', 'other', '1.2.0');
  const failure = f.upgrade(unregistered, 1);
  assert.equal(failure.error, 'component_not_registered');
  const older = f.source('older', 'demo', '1.0.0');
  assert.equal(f.upgrade(older, 1).error, 'downgrade_refused');
  const same = f.source('same', 'demo', '1.1.0');
  assert.equal(f.upgrade(same).hasUpdate, false);
  f.source('source', 'other', '1.2.0');
  assert.equal(f.upgrade('demo', 1).error, 'invalid_local_source');
  fs.renameSync(source, source + '.moved');
  const missing = f.upgrade('demo', 1);
  assert.equal(missing.error, 'invalid_local_source');
  assert.ok(missing.message.includes(source));
  assert.deepEqual(f.records().demo, before);
  assert.equal(fs.readFileSync(f.installed('demo'), 'utf8'), installed);
});

// Boundary: official GitHub provenance protection. Run when source-switch rules
// or installed GitHub identity changes. Skip for unrelated services.
test('preserves the official source when a local package has the same name', t => {
  const f = fixture(t);
  f.add(f.source('original', 'demo', '1.0.0'));
  f.asGitHub('demo', 'zylos-ai/zylos-demo');
  const before = f.records().demo;
  const local = f.source('local', 'demo', '1.1.0');
  const failure = f.upgrade(local, 1);
  assert.equal(failure.error, 'local_source_upgrade_unsupported');
  assert.deepEqual(f.records().demo, before);
});

// Boundary: mixed-source batch admission and execution in both output modes.
// Run when batch output, source selection or failure handling changes. Skip for unrelated services.
test('batch upgrades continue after check and execution failures and report skips separately', t => {
  const f = fixture(t);
  const missing = f.source('missing', 'missing', '1.0.0');
  f.add(missing);
  f.add(f.source('remote', 'remote', '1.0.0'));
  f.asGitHub('remote', 'example/zylos-remote');
  f.add(f.source('unversioned', 'unversioned', '1.0.0'));
  f.add(f.source('rollback', 'rollback', '1.0.0'));
  f.add(f.source('good', 'good', '1.0.0'));

  fs.renameSync(missing, missing + '.moved');
  f.source('unversioned', 'unversioned');
  const rollback = f.source('rollback', 'rollback', '1.1.0');
  fs.writeFileSync(path.join(rollback, 'package.json'), '{"name":"rollback","version":"1.1.0"}');
  f.source('good', 'good', '1.1.0');
  const preview = f.run(['upgrade', '--all', '--check', '--json'], 1, offline);
  const byName = output => Object.fromEntries(output.components.map(entry => [entry.component, entry]));
  assert.equal(byName(preview).good.status, 'available');
  assert.equal(f.records().good.version, '1.0.0');

  const upgrade = f.run(['upgrade', '--all', '--yes', '--json', '--skip-eval'], 1, offline);
  assert.equal(upgrade.success, false);
  assert.equal(upgrade.skipped, 1);
  assert.equal(upgrade.failed, 3);
  const results = byName(upgrade);
  assert.equal(results.missing.status, 'failed');
  assert.equal(results.remote.status, 'failed');
  assert.equal(results.unversioned.status, 'skipped');
  assert.equal(results.rollback.status, 'failed');
  assert.equal(results.rollback.rollback.performed, true);
  assert.equal(results.good.status, 'upgraded');
  assert.equal(f.records().rollback.version, '1.0.0');
  assert.equal(f.records().good.version, '1.1.0');

  f.source('good', 'good', '1.2.0');
  f.run(['upgrade', '--all', '--yes', '--skip-eval'], 1, offline);
  assert.equal(f.records().good.version, '1.2.0');
});

test('component install and host upgrade include advisory quota in JSON only above the effective limit', t => {
  const f = fixture(t);
  function source(version, rpm) {
    const dir = f.source('source', 'demo', version);
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, `---
name: demo
version: ${version}
sandbox:
  dashboard_api:
    - action: infer.use
      quota: { rpm: ${rpm}, concurrency: 2 }
---
`);
    return dir;
  }
  const hint = rpm => ({
    requested: { rpm, concurrency: 2 },
    effective: { rpm: 30, concurrency: 2 },
    command: 'zylos component access demo grant infer.use --rpm ' + rpm + ' --concurrency 2',
  });
  const install = f.add(source('1.0.0', 60));
  assert.equal(install.success, true);
  assert.deepEqual(install.inferQuotaHint, hint(60));
  source('1.1.0', 90);
  const upgrade = f.upgrade('demo');
  assert.equal(upgrade.success, true);
  assert.deepEqual(upgrade.inferQuotaHint, hint(90));
  source('1.2.0', 30);
  const noHint = f.upgrade('demo');
  assert.equal(noHint.success, true);
  assert.equal(Object.hasOwn(noHint, 'inferQuotaHint'), false);
});

// Boundary: Host add publishes command entries before running post-install.
// Run for changes to Host install PATH, entry publication or hook dispatch.
// Skip for documentation-only changes or changes restricted to Sandbox execution.
test('Host post-install resolves the declared command through the newly published entry', t => {
  const f = fixture(t, { stubSandboxProbe: false });
  const source = f.source('source', 'demo', '1.0.0');
  fs.writeFileSync(path.join(source, 'SKILL.md'), [
    '---', 'name: demo', 'version: 1.0.0', 'bin: {install-fixture-command: command.sh}',
    'lifecycle:', '  hooks:', '    post-install: post-install.mjs', '---', '',
  ].join('\n'));
  fs.writeFileSync(path.join(source, 'command.sh'), '#!/bin/sh\nprintf "component"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(source, 'post-install.mjs'), [
    'import { execFileSync } from "node:child_process";',
    'import fs from "node:fs";',
    'const output = execFileSync("install-fixture-command", { timeout: 5000, encoding: "utf8" });',
    'fs.writeFileSync(new URL("hook-output", import.meta.url), output);',
  ].join('\n'));
  const bin = path.join(path.dirname(source), 'bin');
  fs.writeFileSync(path.join(bin, 'zylos'),
    '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'install-fixture-command'),
    '#!/bin/sh\nprintf "downstream"\n', { mode: 0o755 });
  f.run(['add', source, '--host', '--yes']);
  assert.equal(fs.readFileSync(f.installed('demo', 'hook-output'), 'utf8'), 'component');
});
