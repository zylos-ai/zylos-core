import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach, after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// We need to set ZYLOS_DIR before importing bin.js (it reads BIN_DIR from config at import time)
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-bin-test-'));
process.env.ZYLOS_DIR = tmpRoot;

const { linkBins, makeBinExecutable, unlinkBins, applyBinLinkChanges, binWarnings } = await import('../bin.js');
const { BIN_DIR } = await import('../config.js');
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe('linkBins', () => {
  let skillDir;

  beforeEach(() => {
    skillDir = path.join(tmpRoot, 'skills', `test-${Date.now()}`);
    fs.mkdirSync(path.join(skillDir, 'src'), { recursive: true });
    // Create a dummy CLI script
    fs.writeFileSync(path.join(skillDir, 'src', 'cli.js'), '#!/usr/bin/env node\nconsole.log("hello");\n');
  });

  afterEach(() => {
    // Clean up bin dir symlinks
    if (fs.existsSync(BIN_DIR)) {
      for (const entry of fs.readdirSync(BIN_DIR)) {
        try { fs.unlinkSync(path.join(BIN_DIR, entry)); } catch { /* ignore */ }
      }
    }
  });

  it('creates symlink for valid bin entry', () => {
    const target = path.join(skillDir, 'src', 'cli.js');
    fs.chmodSync(target, 0o700);
    const result = linkBins(skillDir, { 'test-cmd': 'src/cli.js' });

    assert.ok(result);
    assert.ok(result['test-cmd']);
    assert.equal(result['test-cmd'], path.join(BIN_DIR, 'test-cmd'));

    // Verify symlink exists and points to correct target
    const linkTarget = fs.readlinkSync(path.join(BIN_DIR, 'test-cmd'));
    assert.equal(linkTarget, target);
    assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  });

  it('preserves existing permissions when exec prepares an owner-executable bin', () => {
    const target = path.join(skillDir, 'src', 'cli.js');
    fs.chmodSync(target, 0o700);
    makeBinExecutable(target);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  });

});

describe('unlinkBins', () => {
  let binDir;

  beforeEach(() => {
    binDir = BIN_DIR;
    fs.mkdirSync(binDir, { recursive: true });
  });

  it('does not remove regular files (safety check)', () => {
    const filePath = path.join(binDir, 'regular-file');
    fs.writeFileSync(filePath, 'not a symlink');

    unlinkBins({ 'regular-file': filePath }, tmpRoot);

    // Regular file should still exist
    assert.ok(fs.existsSync(filePath));

    // Cleanup
    fs.unlinkSync(filePath);
  });

});

describe('shared Host command names', () => {
  it('removes only owned links, including links whose old executable is gone', () => {
    const first = path.join(tmpRoot, 'first');
    const second = path.join(tmpRoot, 'second');
    for (const dir of [first, second]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'cli'), '');
    }
    const a = linkBins(first, { shared: 'cli', obsolete: 'cli' });
    const b = linkBins(second, { shared: 'cli' });
    assert.deepEqual(binWarnings({ first: { skillDir: first, bin: a }, second: { skillDir: second, bin: b } }), []);
    fs.unlinkSync(path.join(first, 'cli'));
    unlinkBins(a, first);
    assert.equal(fs.readlinkSync(b.shared), path.join(second, 'cli'));
    assert.equal(fs.lstatSync(a.obsolete, { throwIfNoEntry: false }), undefined);
    unlinkBins(b, second);
    assert.equal(fs.lstatSync(b.shared, { throwIfNoEntry: false }), undefined);
  });

  it('exclusive linking preserves another registered owner and rejects unrelated links', () => {
    const first = path.join(tmpRoot, 'owner');
    const second = path.join(tmpRoot, 'restored');
    for (const dir of [first, second]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'cli'), '');
    }
    const bin = linkBins(first, { command: 'cli' });
    const created = [];
    assert.throws(() => linkBins(second, { command: 'cli' }, { exclusive: true, created }), { code: 'bin_conflict' });
    assert.equal(fs.readlinkSync(bin.command), path.join(first, 'cli'));
    const unregistered = { owner: { skillDir: first }, restored: { skillDir: second, bin } };
    assert.throws(() => linkBins(second, { command: 'cli' }, {
      exclusive: true, created, components: unregistered,
    }), { code: 'bin_conflict' });
    assert.equal(fs.readlinkSync(bin.command), path.join(first, 'cli'));
    assert.equal(binWarnings(unregistered).length, 1);

    const components = { owner: { skillDir: first, bin } };
    assert.deepEqual(linkBins(second, { command: 'cli' }, { exclusive: true, created, components }), bin);
    assert.deepEqual(created, []);
    applyBinLinkChanges(tmpRoot, second, created);
    assert.equal(fs.readlinkSync(bin.command), path.join(first, 'cli'));
    fs.unlinkSync(bin.command);
  });

  it('rollback leaves a link replaced by another owner untouched', () => {
    const first = path.join(tmpRoot, 'rollback');
    fs.mkdirSync(first);
    const target = path.join(first, 'cli');
    fs.writeFileSync(target, '');
    const created = [];
    const bin = linkBins(first, { rollback: 'cli' }, { exclusive: true, created });
    fs.unlinkSync(bin.rollback);
    fs.symlinkSync('/unrelated-command', bin.rollback);
    applyBinLinkChanges(tmpRoot, first, created);
    assert.equal(fs.readlinkSync(bin.rollback), '/unrelated-command');
    fs.unlinkSync(bin.rollback);
  });
});
