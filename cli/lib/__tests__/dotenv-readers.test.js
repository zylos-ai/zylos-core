import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { ZYLOS_DIR } from '../config.js';
import { readEnvFile, writeEnvEntries } from '../env.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dotenv-readers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function assertIsolatedEnvironment() {
  const home = fs.realpathSync(process.env.HOME);
  const runnerRoot = path.dirname(home);
  assert.match(path.basename(runnerRoot), /^zylos-tests-[^/]+$/);
  const expected = { HOME: home, ZYLOS_DIR: path.join(home, 'zylos'), PM2_HOME: path.join(home, '.pm2'), TMPDIR: path.join(runnerRoot, 'tmp') };
  for (const [key, target] of Object.entries(expected)) {
    const actual = fs.existsSync(process.env[key]) ? fs.realpathSync(process.env[key]) : path.resolve(process.env[key]);
    assert.equal(actual, target, key);
  }
}

const envFile = path.join(ZYLOS_DIR, '.env');

function envFixture(t, content) {
  assertIsolatedEnvironment();
  assert.equal(fs.existsSync(envFile), false);
  t.after(() => fs.rmSync(envFile, { force: true }));
  if (content !== undefined) fs.writeFileSync(envFile, content);
}

test('new entries are appended under the component heading', t => {
  envFixture(t, '# original\nOTHER=one\n');
  assert.deepEqual(writeEnvEntries({ ADDED: 'now' }, 'fixture'), {
    written: ['ADDED'], updated: [], unchanged: [],
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), '# original\nOTHER=one\n\n# fixture\nADDED=now\n');
});

test('an equal value preserves file content and mtime', t => {
  const before = '# original\nexport KNOWN="same" # keep\n';
  envFixture(t, before);
  const oldTime = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(envFile, oldTime, oldTime);
  assert.deepEqual(writeEnvEntries({ KNOWN: 'same' }, 'fixture'), {
    written: [], updated: [], unchanged: ['KNOWN'],
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), before);
  assert.equal(fs.statSync(envFile).mtimeMs, oldTime.getTime());
});

test('an empty value keeps the existing one, also next to a changed key', t => {
  envFixture(t, 'KEY=old\nCHANGED=previous\n');
  assert.deepEqual(writeEnvEntries({ KEY: '', CHANGED: 'next' }, 'fixture'), {
    written: [], updated: ['CHANGED'], unchanged: ['KEY'],
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'KEY=old\nCHANGED=next\n');
});

test('a mixed batch appends new keys, replaces changed keys and preserves other bytes', t => {
  const before = '\uFEFFexport CHANGED="previous" # old note\r\n# keep this adjacent comment\r\nUNCHANGED=same\nOTHER=value';
  envFixture(t, before);
  fs.chmodSync(envFile, 0o644);
  assert.deepEqual(writeEnvEntries({ NEW: 'added', CHANGED: 'next', UNCHANGED: 'same' }, 'fixture'), {
    written: ['NEW'], updated: ['CHANGED'], unchanged: ['UNCHANGED'],
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'),
    before.replace('export CHANGED="previous" # old note', 'CHANGED=next') + '\n# fixture\nNEW=added\n');
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
});

test('duplicates are removed and a multiline colon assignment is replaced at the last definition', t => {
  envFixture(t, '# start\r\nDUP=first\r\n# keep one\r\nexport DUP=second\n# keep two\n\nDUP: "third\r\nEMBEDDED=within the value"\r\nAFTER=unrelated\r\n');
  assert.equal(readEnvFile().get('DUP'), 'third\nEMBEDDED=within the value');
  assert.deepEqual(writeEnvEntries({ DUP: 'replacement' }, 'fixture'), {
    written: [], updated: ['DUP'], unchanged: [],
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'),
    '# start\r\n# keep one\r\n# keep two\n\nDUP=replacement\r\nAFTER=unrelated\r\n');
  assert.deepEqual(Object.fromEntries(readEnvFile()), { DUP: 'replacement', AFTER: 'unrelated' });
});

test('dotenv reads back trimmed values and literal special characters', t => {
  envFixture(t);
  const values = {
    DOLLAR: 'p$ss', DOUBLE_QUOTE: 'a"b', BACKSLASH: 'back\\slash', APOSTROPHE: "it's",
    HASH: 'x#y', PADDED: '  trimmed  ', BOTH_QUOTES: `it's "quoted"`,
    HASH_AND_APOSTROPHE: "it's # quoted", EMPTY: '',
  };
  assert.deepEqual(writeEnvEntries(values, 'fixture'), { written: Object.keys(values), updated: [], unchanged: [] });
  assert.deepEqual(Object.fromEntries(readEnvFile()), { ...values, PADDED: 'trimmed' });
});

test('one unrepresentable value rejects the entire batch without exposing values', t => {
  const before = 'EXISTING=previous\n';
  envFixture(t, before);
  const values = {
    EXISTING: 'now', MULTILINE: 'sensitive\nmultiline', CONTROL: 'sensitive\tcontrol',
    UNENCODABLE: `has # ' " \x5cn`,
  };
  assert.deepEqual(writeEnvEntries(values, 'fixture'), {
    written: [], updated: [], unchanged: [],
    error: { code: 'ENV_VALUE_UNREPRESENTABLE', keys: ['MULTILINE', 'CONTROL', 'UNENCODABLE'] },
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), before);
});

test('a rewrite that fails dotenv readback leaves the whole batch unwritten', t => {
  const before = 'EXISTING=previous\n';
  envFixture(t, before);
  assert.deepEqual(writeEnvEntries({ EXISTING: 'now', 'INVALID KEY': 'new' }, 'fixture'), {
    written: [], updated: [], unchanged: [],
    error: { code: 'ENV_REWRITE_UNSAFE', keys: ['EXISTING', 'INVALID KEY'] },
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), before);
  assert.deepEqual(writeEnvEntries({ EXISTING: '\uD800' }, 'fixture'), {
    written: [], updated: [], unchanged: [],
    error: { code: 'ENV_REWRITE_UNSAFE', keys: ['EXISTING'] },
  });
  assert.equal(fs.readFileSync(envFile, 'utf8'), before);
});

test('replacing an existing value rejects invalid UTF-8 in an unrelated comment', t => {
  const before = Buffer.concat([Buffer.from('# keep '), Buffer.from([0xff]), Buffer.from('\nEXISTING=previous\n')]);
  envFixture(t, before);
  assert.deepEqual(writeEnvEntries({ EXISTING: 'replacement' }, 'fixture'), {
    written: [], updated: [], unchanged: [],
    error: { code: 'ENV_REWRITE_UNSAFE', keys: ['EXISTING'] },
  });
  assert.deepEqual(fs.readFileSync(envFile), before);
});

// Integration boundary: load the real PM2 template with a fixture instance and
// installed Core on PATH; no PM2, tmux, runtime or database is started. Run when
// template dotenv reads or Core dependency resolution changes; skip otherwise.
// The runner isolates HOME, ZYLOS_DIR, PM2_HOME and TMPDIR before module loading.
for (const deployed of [false, true]) test(`PM2 template reads dotenv from an isolated instance with deployed layout ${deployed}`, t => {
  const root = fixture(t), bin = path.join(root, 'bin');
  const packageRoot = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
  fs.mkdirSync(bin);
  fs.symlinkSync(fileURLToPath(new URL('../../zylos.js', import.meta.url)), path.join(bin, 'zylos'));
  fs.writeFileSync(path.join(root, '.env'), [
    'SYSTEM_PATH=/obsolete', `export SYSTEM_PATH="${bin}:/fixture/saved" # comment`,
    "export CODEX_BYPASS_PERMISSIONS='false' # comment",
  ].join('\n'));
  const before = { ZYLOS_DIR: process.env.ZYLOS_DIR, PATH: process.env.PATH, ZYLOS_PACKAGE_ROOT: process.env.ZYLOS_PACKAGE_ROOT };
  const require = createRequire(import.meta.url);
  let template = path.join(packageRoot, 'templates/pm2/ecosystem.config.cjs');
  if (deployed) {
    const skill = path.join(root, '.claude/skills/comm-bridge');
    fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skill, '.zylos'));
    fs.copyFileSync(path.join(packageRoot, 'skills/comm-bridge/scripts/tool-paths.js'), path.join(skill, 'scripts/tool-paths.js'));
    fs.copyFileSync(path.join(packageRoot, 'skills/comm-bridge/scripts/core-config-loader.js'), path.join(skill, 'scripts/core-config-loader.js'));
    fs.copyFileSync(path.join(packageRoot, 'skills/comm-bridge/package.json'), path.join(skill, 'package.json'));
    fs.writeFileSync(path.join(skill, '.zylos/core-package.json'), JSON.stringify({ v: 1, packageRoot }));
    fs.mkdirSync(path.join(root, 'pm2'));
    fs.copyFileSync(template, path.join(root, 'pm2/ecosystem.config.cjs'));
    template = path.join(root, 'pm2/ecosystem.config.cjs');
  }
  try {
    assertIsolatedEnvironment();
    console.log('isolated PM2 template', JSON.stringify({ template, root, home: process.env.HOME, pm2: process.env.PM2_HOME, tmp: process.env.TMPDIR, tmux: 'not used', database: 'not used' }));
    process.env.ZYLOS_DIR = root;
    process.env.PATH = '/bin';
    delete process.env.ZYLOS_PACKAGE_ROOT;
    delete require.cache[template];
    const { apps } = require(template);
    const monitor = apps.find(app => app.name === 'activity-monitor');
    assert.equal(monitor.env.CODEX_BYPASS_PERMISSIONS, 'false');
    assert.equal(monitor.env.PATH.split(':').includes('/fixture/saved'), true);
    assert.equal(monitor.env.PATH.includes('/obsolete'), false);
    assert.equal(monitor.env.ZYLOS_PACKAGE_ROOT, packageRoot);
  } finally {
    delete require.cache[template];
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
