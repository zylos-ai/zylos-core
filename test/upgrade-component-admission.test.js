import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBootId, readProcStat } from '../cli/lib/sandbox/run-record.js';

test('a downloaded Core upgrade checks live component records before installing dependencies', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = { schemaVersion: 1, fromVersion: '0.9.3', installedRoot: path.join(root, 'installed'),
    tempDir: path.join(root, 'target'), zylosDir: path.join(root, 'deployment') };
  fs.mkdirSync(input.tempDir);
  fs.writeFileSync(path.join(input.tempDir, 'package.json'), '{"type":"module"}');
  for (const relative of ['cli/lib', 'skills/comm-bridge/scripts', 'skills/dashboard/public/js/wb']) {
    fs.cpSync(path.resolve(relative), path.join(input.tempDir, relative), {
      recursive: true,
      filter: file => !file.split(path.sep).some(part => part === '__tests__' || part === 'node_modules'),
    });
  }

  const operations = path.join(input.zylosDir, 'sandbox/operations');
  fs.mkdirSync(operations, { recursive: true });
  fs.writeFileSync(path.join(operations, 'demo.json'), JSON.stringify({
    phase: 'preparing', bootId: readBootId(), ownerPid: process.pid, ownerPidStartTime: readProcStat(process.pid).startTime,
  }));

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runUpgradeEntry } from './cli/lib/upgrade-entry.js';
    import fs from 'node:fs';
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const result = await runUpgradeEntry(input, {
      maintenance: { discover: () => ({ candidates: [], diagnostics: [], marker: null }) },
      inspect: () => ({ zylosDir: input.zylosDir }),
      resolveNpm: () => process.execPath,
      validateNpmPrefix() {},
      begin() { throw new Error('Upgrade transaction must not begin'); },
    });
    console.log(JSON.stringify(result));
  `], { cwd: input.tempDir, input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.code, 'COMPONENT_OPERATION_IN_PROGRESS');
  assert.match(result.error, /demo/);
  assert.equal(fs.existsSync(path.join(input.tempDir, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(input.zylosDir, '.backup')), false);
  assert.equal(fs.existsSync(path.join(input.zylosDir, '.zylos/upgrade/active.json')), false);
});
