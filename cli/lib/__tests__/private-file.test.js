import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  PRIVATE_FILE_MODE,
  writePrivateFile,
  copyPrivateFile
} from '../private-file.js';

const tmpDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-private-file-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe('private file permissions', () => {
  it('creates files with owner-only permissions', () => {
    const file = path.join(makeTmpDir(), '.env');
    writePrivateFile(file, 'SECRET=value\n');

    assert.equal(fs.statSync(file).mode & 0o777, PRIVATE_FILE_MODE);
    assert.equal(fs.readFileSync(file, 'utf8'), 'SECRET=value\n');
  });

  it('tightens permissions when updating an existing file', () => {
    const file = path.join(makeTmpDir(), '.env');
    fs.writeFileSync(file, 'OLD=value\n', { mode: 0o666 });

    writePrivateFile(file, 'NEW=value\n');

    assert.equal(fs.statSync(file).mode & 0o777, PRIVATE_FILE_MODE);
    assert.equal(fs.readFileSync(file, 'utf8'), 'NEW=value\n');
  });

  it('preserves private permissions when appending', () => {
    const file = path.join(makeTmpDir(), '.env');
    writePrivateFile(file, 'FIRST=value\n');
    writePrivateFile(file, 'SECOND=value\n', { flag: 'a' });

    assert.equal(fs.statSync(file).mode & 0o777, PRIVATE_FILE_MODE);
    assert.equal(fs.readFileSync(file, 'utf8'), 'FIRST=value\nSECOND=value\n');
  });

  it('copies files with owner-only permissions', () => {
    const dir = makeTmpDir();
    const source = path.join(dir, 'source');
    const target = path.join(dir, '.env');

    fs.writeFileSync(source, 'TOKEN=secret\n');
    copyPrivateFile(source, target);

    assert.equal(fs.statSync(target).mode & 0o777, PRIVATE_FILE_MODE);
    assert.equal(fs.readFileSync(target, 'utf8'), 'TOKEN=secret\n');
  });
});
