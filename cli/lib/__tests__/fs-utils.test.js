import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const tmpDirs = [];
const origHome = process.env.HOME;
const origTmpdir = process.env.TMPDIR;

const { copyTree, syncTree } = await import('../fs-utils.js');

afterEach(() => {
  if (origHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = origHome;
  }
  if (origTmpdir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = origTmpdir;
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function makeTmpDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-fs-utils-test-'));
  tmpDirs.push(tmpDir);
  return tmpDir;
}

describe('syncTree', () => {

  it('restores from a nested backup while preserving excluded directories', () => {
    const tmpDir = makeTmpDir();
    const destDir = path.join(tmpDir, 'skills', 'demo');
    const srcDir = path.join(destDir, '.backup', 'run-1');

    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(path.join(destDir, '.backup'), { recursive: true });
    fs.mkdirSync(path.join(destDir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(destDir, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'SKILL.md'), 'old', 'utf8');
    fs.writeFileSync(path.join(destDir, 'SKILL.md'), 'broken', 'utf8');
    fs.writeFileSync(path.join(destDir, 'new-file.txt'), 'remove me', 'utf8');
    fs.writeFileSync(path.join(destDir, 'node_modules', 'keep.txt'), 'deps', 'utf8');
    fs.writeFileSync(path.join(destDir, '.zylos', 'manifest.json'), '{}', 'utf8');

    syncTree(srcDir, destDir, { excludes: ['node_modules', '.backup', '.zylos'] });

    assert.equal(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8'), 'old');
    assert.equal(fs.existsSync(path.join(destDir, 'new-file.txt')), false);
    assert.equal(fs.existsSync(path.join(destDir, '.backup', 'run-1', 'SKILL.md')), true);
    assert.equal(fs.readFileSync(path.join(destDir, 'node_modules', 'keep.txt'), 'utf8'), 'deps');
    assert.equal(fs.readFileSync(path.join(destDir, '.zylos', 'manifest.json'), 'utf8'), '{}');
  });
});

it('syncTree removes a top-level directory link and preserves its external target', () => {
  const root = makeTmpDir();
  const src = path.join(root, 'source'), dest = path.join(root, 'destination'), outside = path.join(root, 'outside');
  for (const directory of [src, dest, outside]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(src, 'SKILL.md'), 'backup contents');
  fs.writeFileSync(path.join(dest, 'SKILL.md'), 'new contents');
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside contents');
  fs.symlinkSync(outside, path.join(dest, 'linked'));

  syncTree(src, dest);

  assert.deepEqual(fs.readdirSync(dest), ['SKILL.md']);
  assert.equal(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), 'backup contents');
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside contents');
});

it('syncTree preserves all destination entries if a top-level lstat fails', (t) => {
  const root = makeTmpDir();
  const src = path.join(root, 'source');
  const dest = path.join(fs.realpathSync(root), 'destination');
  fs.mkdirSync(src);
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(src, 'a.txt'), 'backup');
  fs.writeFileSync(path.join(dest, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dest, 'b.txt'), 'b');
  const entries = fs.readdirSync(dest);
  const lastEntry = path.join(dest, entries.at(-1));
  const stat = fs.lstatSync;
  const failure = Object.assign(new Error('Cannot inspect destination entry'), { code: 'EIO' });
  const fault = t.mock.method(fs, 'lstatSync', (file, ...options) => {
    if (file === lastEntry) throw failure;
    return stat(file, ...options);
  });

  try {
    assert.throws(() => syncTree(src, dest), error => error === failure);
  } finally {
    fault.mock.restore();
  }

  assert.deepEqual(fs.readdirSync(dest).sort(), ['a.txt', 'b.txt']);
  assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(dest, 'b.txt'), 'utf8'), 'b');
});

it('syncTree preserves a top-level link when the destination is not writable', (t) => {
  const root = makeTmpDir();
  const src = makeLinkedTree(root);
  const dest = path.join(fs.realpathSync(root), 'destination');
  fs.mkdirSync(dest);
  fs.symlinkSync('../source/AGENTS.md', path.join(dest, 'CLAUDE.md'));
  const access = fs.accessSync;
  const failure = Object.assign(new Error('Cannot write to destination'), { code: 'EACCES' });
  t.mock.method(fs, 'accessSync', (file, mode) => {
    if (file === dest && (mode & fs.constants.W_OK)) throw failure;
    return access(file, mode);
  });

  assert.throws(() => syncTree(src, dest), error => error === failure);
  assert.deepEqual(fs.readdirSync(dest), ['CLAUDE.md']);
  assert.equal(fs.readlinkSync(path.join(dest, 'CLAUDE.md')), '../source/AGENTS.md');
  assert.equal(fs.readFileSync(path.join(src, 'AGENTS.md'), 'utf8'), 'agents');
});

function makeLinkedTree(root) {
  const src = path.join(root, 'source');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'AGENTS.md'), 'agents');
  fs.symlinkSync('AGENTS.md', path.join(src, 'CLAUDE.md'));
  return src;
}

it('copyTree keeps a relative symlink relative', () => {
  const root = makeTmpDir();
  const src = makeLinkedTree(root);
  const dest = path.join(root, 'destination');
  copyTree(src, dest);
  assert.equal(fs.readlinkSync(path.join(dest, 'CLAUDE.md')), 'AGENTS.md');
});

it('copyTree into a directory inside the source keeps a relative symlink relative', () => {
  const root = makeTmpDir();
  const src = makeLinkedTree(root);
  const dest = path.join(src, '.backup', 'run-1');
  copyTree(src, dest, { excludes: ['.backup'] });
  assert.equal(fs.readlinkSync(path.join(dest, 'CLAUDE.md')), 'AGENTS.md');
});

it('syncTree restores a top-level relative symlink and its file target', () => {
  const root = makeTmpDir();
  const src = makeLinkedTree(root);
  const dest = path.join(root, 'destination');
  copyTree(src, dest);
  fs.writeFileSync(path.join(dest, 'AGENTS.md'), 'new agents');
  fs.writeFileSync(path.join(dest, 'new.txt'), 'new file');

  syncTree(src, dest);

  assert.deepEqual(fs.readdirSync(dest).sort(), ['AGENTS.md', 'CLAUDE.md']);
  assert.equal(fs.readlinkSync(path.join(dest, 'CLAUDE.md')), 'AGENTS.md');
  assert.equal(fs.readFileSync(path.join(dest, 'CLAUDE.md'), 'utf8'), 'agents');
});
