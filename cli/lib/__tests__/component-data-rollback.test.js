import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('failed component upgrade restores backed-up files and their SQLite sidecars', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-data-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const component = 'data-fixture';
  const skillDir = path.join(root, '.claude', 'skills', component);
  const dataDir = path.join(root, 'components', component);
  const source = path.join(root, 'source');
  const bin = path.join(root, 'bin');
  for (const dir of [skillDir, dataDir, source, bin]) fs.mkdirSync(dir, { recursive: true });
  const env = { ZYLOS_DIR: root, PATH: bin };
  for (const [name, value] of Object.entries(env)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }

  fs.writeFileSync(path.join(bin, 'pm2'), '#!/bin/sh\n[ "$1" = jlist ] || exit 99\necho "[]"\n', { mode: 0o700 });
  const preserve = 'lifecycle:\n  preserve:\n    - data://app.db\n    - data://other.db\n';
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${component}\nversion: 1.0.0\n${preserve}---\n`);
  fs.writeFileSync(path.join(source, 'SKILL.md'), `---\nname: ${component}\nversion: 2.0.0\n---\n`);
  const original = new Map([
    ['app.db', Buffer.from([0, 1, 255])],
    ['app.db-wal', Buffer.from([1, 2, 0])],
    ['app.db-shm', Buffer.from([2, 0, 3])],
    ['other.db', Buffer.from([255, 3, 0])],
  ]);
  for (const [file, bytes] of original) fs.writeFileSync(path.join(dataDir, file), bytes);

  const { runUpgrade } = await import('../upgrade.js');
  const result = runUpgrade(component, {
    tempDir: source,
    newVersion: '2.0.0',
    onStep(step) {
      if (step.name !== 'start_service') return;
      for (const file of original.keys()) fs.writeFileSync(path.join(dataDir, file), 'migrated');
      fs.writeFileSync(path.join(dataDir, 'other.db-wal'), 'new sidecar');
      // A file in place of the baseline directory makes the real commit fail.
      fs.writeFileSync(path.join(skillDir, '.zylos'), 'blocked');
    },
  });

  assert.equal(result.success, false);
  assert.equal(result.failedStep, 9);
  assert.ok(result.rollback.steps.some(step => step.action === 'restore_data' && step.success));
  for (const [file, bytes] of original) assert.deepEqual(fs.readFileSync(path.join(dataDir, file)), bytes);
  assert.equal(fs.existsSync(path.join(dataDir, 'other.db-wal')), false);
  assert.equal(fs.existsSync(path.join(skillDir, '_datadir')), false);
});
