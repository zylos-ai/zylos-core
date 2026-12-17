import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hostTest = fileURLToPath(new URL('./host-component-start.test.js', import.meta.url));

for (const scenario of ['without the runner', 'with HOME outside the run', 'with ZYLOS_DIR outside the run',
  'with a ZYLOS_DIR symlink escaping the run']) {
  test(`direct host component test rejects an unsafe environment ${scenario}`, t => {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-home-guard-')));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    const fakeHome = path.join(fixture, 'installed-home');
    const fakeInstall = path.join(fakeHome, 'zylos');
    const runRoot = path.join(fixture, 'run');
    const isolatedHome = path.join(runRoot, 'home');
    const isolatedInstall = path.join(isolatedHome, 'zylos');
    const tmp = path.join(runRoot, 'tmp');
    for (const directory of [isolatedInstall, tmp]) fs.mkdirSync(directory, { recursive: true });
    const protectedFiles = ['.claude', '.zylos', 'pm2'].map(directory => {
      fs.mkdirSync(path.join(fakeInstall, directory), { recursive: true });
      const file = path.join(fakeInstall, directory, 'sentinel');
      fs.writeFileSync(file, directory);
      return [file, directory];
    });
    if (scenario.endsWith('symlink escaping the run')) {
      fs.symlinkSync(fakeInstall, path.join(isolatedHome, 'linked-install'), 'dir');
    }

    const env = {
      PATH: process.env.PATH,
      TMPDIR: tmp,
      PM2_HOME: path.join(isolatedHome, '.pm2'),
      HOME: isolatedHome,
      ZYLOS_DIR: isolatedInstall,
      ZYLOS_TEST_RUN_ROOT: runRoot,
    };
    if (scenario === 'without the runner') {
      delete env.ZYLOS_TEST_RUN_ROOT;
      env.HOME = fakeHome;
      env.ZYLOS_DIR = fakeInstall;
    } else if (scenario === 'with HOME outside the run') {
      env.HOME = fakeHome;
    } else if (scenario === 'with ZYLOS_DIR outside the run') {
      env.ZYLOS_DIR = fakeInstall;
    } else {
      env.ZYLOS_DIR = path.join(isolatedHome, 'linked-install');
    }

    // Remove the preload that the outer runner adds to children so Node starts
    // the exact test entry point with only the synthetic paths above.
    const result = spawnSync('env', ['-u', 'NODE_OPTIONS', process.execPath, '--test', hostTest], {
      encoding: 'utf8', env, timeout: 10000,
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.deepEqual(protectedFiles.map(([file]) => fs.existsSync(file) && fs.readFileSync(file, 'utf8')),
      protectedFiles.map(([, contents]) => contents), output);
    assert.deepEqual(fs.readdirSync(isolatedInstall), [], output);
    assert.deepEqual(fs.readdirSync(tmp), [], output);
    assert.equal(result.status, 1, output);
    assert.match(output, /Unsafe Node test environment.*scripts\/run-node-tests\.js/);
    assert.doesNotMatch(output, /zylos add starts every app/);
  });
}
