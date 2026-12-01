import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { instructionAssetPaths, legacyUserInstructionPath, relocateLegacyUserInstructions } from '../shared/instruction-paths.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-location-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { userPath } = instructionAssetPaths({ zylosDir: root });
  const legacyPath = legacyUserInstructionPath(root);
  const backups = () => fs.readdirSync(path.dirname(userPath)).filter(name => name.includes('.bak-')).sort();
  return { root, userPath, legacyPath, backups };
}

test('relocation creates a missing memory directory and copies the legacy bytes', t => {
  const f = fixture(t);
  const bytes = Buffer.from('old rules\r\n  with trailing spaces  \r\n');
  fs.writeFileSync(f.legacyPath, bytes);
  relocateLegacyUserInstructions(f.root);
  assert.deepEqual(fs.readFileSync(f.userPath), bytes);
  assert.equal(fs.existsSync(f.legacyPath), false);
  assert.deepEqual(f.backups(), []);
});

test('legacy rules replace differing memory rules and each backup retains its original bytes', t => {
  const f = fixture(t);
  const initial = Buffer.from('memory rules\r\n');
  const first = Buffer.from('first legacy version\r\n');
  const second = Buffer.from('later legacy edit\r\n');
  fs.mkdirSync(path.dirname(f.userPath));
  fs.writeFileSync(f.userPath, initial);
  fs.writeFileSync(f.legacyPath, first);
  relocateLegacyUserInstructions(f.root, { retainLegacy: true });
  assert.deepEqual(fs.readFileSync(f.legacyPath), first);
  assert.deepEqual(fs.readFileSync(f.userPath), first);

  fs.writeFileSync(f.legacyPath, second);
  relocateLegacyUserInstructions(f.root);
  assert.equal(fs.existsSync(f.legacyPath), false);
  assert.deepEqual(fs.readFileSync(f.userPath), second);
  const backups = f.backups();
  assert.equal(backups.length, 2);
  assert.match(backups[0], /^ZYLOS\.md\.bak-\d{8}-\d{6}$/);
  assert.match(backups[1], /^ZYLOS\.md\.bak-\d{8}-\d{6}$/);
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(f.userPath), backups[0])), initial);
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(f.userPath), backups[1])), first);
});

test('identical rules only remove the legacy file', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.userPath));
  fs.writeFileSync(f.userPath, 'same rules\r\n');
  fs.copyFileSync(f.userPath, f.legacyPath);
  relocateLegacyUserInstructions(f.root);
  assert.equal(fs.existsSync(f.legacyPath), false);
  assert.equal(fs.readFileSync(f.userPath, 'utf8'), 'same rules\r\n');
  assert.deepEqual(f.backups(), []);
});
