import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const packageRoot = path.resolve(import.meta.dirname, '../../../..');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-loader-paths-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const npmCount = path.join(root, 'npm-count');
  const npmRoot = path.join(root, 'global');
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nprintf "call\\n" >> "$NPM_COUNT"\nprintf "%s\\n" "$NPM_ROOT"\n', { mode: 0o755 });
  const deployed = path.join(root, 'deployed');
  const loader = path.join(deployed, 'skills/comm-bridge/scripts/core-config-loader.js');
  fs.mkdirSync(path.dirname(loader), { recursive: true });
  fs.copyFileSync(new URL('../core-config-loader.js', import.meta.url), loader);
  fs.copyFileSync(new URL('../tool-paths.js', import.meta.url), path.join(path.dirname(loader), 'tool-paths.js'));
  fs.writeFileSync(path.join(deployed, 'package.json'), '{"type":"module"}');
  const env = { ...process.env, HOME: root, ZYLOS_DIR: path.join(root, 'data'), TMPDIR: root,
    PATH: bin, NPM_COUNT: npmCount, NPM_ROOT: npmRoot };
  delete env.ZYLOS_PACKAGE_ROOT;
  return {
    root, bin, deployed, loader, env, npmRoot,
    count: () => fs.existsSync(npmCount) ? fs.readFileSync(npmCount, 'utf8').trim().split('\n').length : 0,
  };
}

function copyCore(root) {
  fs.mkdirSync(path.join(root, 'cli/lib'), { recursive: true });
  fs.copyFileSync(path.join(packageRoot, 'package.json'), path.join(root, 'package.json'));
  fs.copyFileSync(path.join(packageRoot, 'cli/zylos.js'), path.join(root, 'cli/zylos.js'));
  fs.chmodSync(path.join(root, 'cli/zylos.js'), 0o755);
  for (const file of ['config.js', 'config-store.js', 'config-lock.js', 'test-home-guard.js']) {
    fs.copyFileSync(path.join(packageRoot, 'cli/lib', file), path.join(root, 'cli/lib', file));
  }
  return root;
}

function writeRecord(fx, record) {
  const file = path.resolve(path.dirname(fx.loader), '../.zylos/core-package.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record));
  return file;
}

function run(fx, source, env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    const { loadCoreConfig, resolveCoreConfigModule } = await import(${JSON.stringify(pathToFileURL(fx.loader).href)});
    ${source}
  `], { cwd: fx.root, env: { ...fx.env, ...env }, encoding: 'utf8', timeout: 10000 });
}

function assertLoaded(fx, expectedRoot, env) {
  const result = run(fx, `
    assert.equal(resolveCoreConfigModule(), ${JSON.stringify(path.join(expectedRoot, 'cli/lib/config.js'))});
    const modules = await Promise.all(Array.from({ length: 5 }, () => loadCoreConfig()));
    assert.equal(modules[0].CONFIG_FILE, ${JSON.stringify(path.join(fx.env.ZYLOS_DIR, '.zylos/config.json'))});
    assert.equal(modules[0].readZylosConfigStrict().state, 'missing');
    for (const module of modules) assert.equal(module, modules[0]);
  `, env);
  assert.equal(result.status, 0, result.stderr);
}

for (const { title, development, explicit, expected } of [
  { title: 'explicit Core root wins over development and PATH without npm', development: true, explicit: true, expected: 'explicit' },
  { title: 'validated development tree wins over PATH without npm', development: true, expected: 'deployed' },
  { title: 'installed loader resolves a PATH symlink to real Core without npm', expected: 'installed' },
  { title: 'development package identity must match before PATH is selected', development: 'unrelated', expected: 'installed' },
]) test(title, t => {
  const fx = fixture(t);
  const roots = { deployed: fx.deployed, installed: copyCore(path.join(fx.root, 'installed')) };
  if (development) copyCore(roots.deployed);
  if (development === 'unrelated') fs.writeFileSync(path.join(roots.deployed, 'package.json'), '{"type":"module","name":"unrelated"}');
  if (explicit) roots.explicit = copyCore(path.join(fx.root, 'explicit'));
  fs.symlinkSync(path.join(roots.installed, 'cli/zylos.js'), path.join(fx.bin, 'zylos'));
  assertLoaded(fx, roots[expected], explicit ? { ZYLOS_PACKAGE_ROOT: roots.explicit } : undefined);
  assert.equal(fx.count(), 0);
});

test('invalid explicit root rejects without trying valid alternatives', t => {
  const fx = fixture(t);
  copyCore(fx.deployed);
  copyCore(path.join(fx.npmRoot, 'zylos'));
  writeRecord(fx, { v: 1, packageRoot: copyCore(path.join(fx.root, 'recorded')) });
  const result = run(fx, `await assert.rejects(loadCoreConfig(), error => {
    assert.match(error.message, /Cannot locate.*ZYLOS_PACKAGE_ROOT/);
    assert.match(error.message, /Correct or unset ZYLOS_PACKAGE_ROOT/);
    assert.doesNotMatch(error.message, /refresh|cli\\/zylos.js init/);
    return true;
  });`,
    { ZYLOS_PACKAGE_ROOT: path.join(fx.root, 'absent') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fx.count(), 0);
});

for (const [title, development, explicit, expected] of [
  ['explicit root wins over the installation record', false, true, 'explicit'],
  ['development tree wins over the installation record', true, false, 'deployed'],
  ['installation record wins over PATH and npm roots', false, false, 'recorded'],
]) test(title, t => {
  const fx = fixture(t);
  const roots = { recorded: copyCore(path.join(fx.root, 'recorded')),
    installed: copyCore(path.join(fx.root, 'installed')), deployed: fx.deployed };
  writeRecord(fx, { v: 1, packageRoot: roots.recorded });
  if (development) copyCore(roots.deployed);
  if (explicit) roots.explicit = copyCore(path.join(fx.root, 'explicit'));
  fs.symlinkSync(path.join(roots.installed, 'cli/zylos.js'), path.join(fx.bin, 'zylos'));
  copyCore(path.join(fx.npmRoot, 'zylos'));
  assertLoaded(fx, roots[expected], explicit ? { ZYLOS_PACKAGE_ROOT: roots.explicit } : undefined);
  assert.equal(fx.count(), 0);
});
