import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeBinExecutable, resolveBinTarget, validBinEntry } from '../bin.js';

test('bin names and targets must stay inside the component', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-bin-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skill = path.join(root, 'skill');
  const script = path.join(skill, 'command');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(skill);
  fs.writeFileSync(script, '');
  fs.writeFileSync(outside, '');
  fs.symlinkSync(outside, path.join(skill, 'alias'));
  for (const name of ['../x', 'A', '.hidden', 'pm2', 'tmux', 'git', 'npm', 'ps', 'node', 'zylos', 'bwrap']) {
    assert.equal(validBinEntry(name, 'command'), false, name);
  }
  assert.equal(validBinEntry('sample-1', 'command'), true);
  assert.equal(resolveBinTarget(skill, 'command'), script);
  assert.equal(resolveBinTarget(skill, '../outside'), null);
  assert.equal(resolveBinTarget(skill, 'alias'), null);
  fs.chmodSync(script, 0o700);
  makeBinExecutable(script);
  assert.equal(fs.statSync(script).mode & 0o777, 0o700);
});
