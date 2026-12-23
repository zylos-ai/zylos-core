import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertComponentCoreVersion } from '../component-core-version.js';

function check(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'core-version-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return (frontmatter, version = '1.3.0', newline = '\n') => {
    fs.writeFileSync(path.join(directory, 'SKILL.md'), ['---', frontmatter, '---', ''].join(newline));
    assertComponentCoreVersion(directory, {
      readVersion: () => version ? { success: true, version } : { success: false },
    });
  };
}

test('absent Core engine declarations require no version lookup', t => {
  const run = check(t);
  run('name: demo', null);
  run('engines: { node: ">=22" }', null);
});

test('Core engine versions are inclusive SemVer lower bounds', t => {
  const run = check(t);
  run('engines: { zylos: ">= 1.3.0" }');
  run('engines: { zylos: ">=1.2.0" }');
  run('engines: { zylos: ">=1.3.0+other" }', '1.3.0+local');
  run('engines: { zylos: ">=1.3.0-beta.2" }', '1.3.0-beta.10');
  assert.throws(() => run('engines: { zylos: ">=1.3.0" }', '1.3.0-beta.1'), {
    code: 'CORE_VERSION_TOO_OLD', details: { required: '1.3.0', current: '1.3.0-beta.1' },
  });
  assert.throws(() => run('engines: { zylos: ">=1.4.0" }', '1.3.0', '\r\n'), {
    code: 'CORE_VERSION_TOO_OLD', details: { required: '1.4.0', current: '1.3.0' },
  });
});

test('invalid YAML, engine mappings and unsupported ranges are refused', t => {
  const run = check(t);
  for (const invalid of ['engines: null', 'engines: []', 'engines: value', 'engines: {']) {
    assert.throws(() => run(invalid), { code: 'INVALID_ENGINES_ZYLOS' });
  }
  for (const value of ['"^1.3.0"', '"~1.3.0"', '">1.3.0"', '"1.3.0"', '">=1.3"', 'latest', '1.3', 'null', '""', '[]', '{}']) {
    assert.throws(() => run(`engines: { zylos: ${value} }`), { code: 'INVALID_ENGINES_ZYLOS' });
  }
});

test('unreadable or invalid installed version rejects a declared requirement', t => {
  const run = check(t);
  for (const version of [null, 'unknown']) {
    assert.throws(() => run('engines: { zylos: ">=1.3.0" }', version), { code: 'CORE_VERSION_UNREADABLE' });
  }
});
