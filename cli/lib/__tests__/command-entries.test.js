import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commandEntryWarnings, migrateCommandEntries, rebuildCommandEntries } from '../bin-entries.js';

const cli = new URL('../../zylos.js', import.meta.url).pathname;

function fixture(t, { pathPrefix = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'command-entries-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const bin = path.join(root, 'bin');
  const globalBin = path.join(root, 'global');
  const registryFile = path.join(root, '.zylos/components.json');
  const marker = path.join(root, 'executed');
  for (const dir of [bin, globalBin, path.dirname(registryFile)]) fs.mkdirSync(dir);
  const launcher = path.join(globalBin, 'zylos');
  fs.writeFileSync(launcher, '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  const global = path.join(globalBin, 'demo-cli');
  fs.writeFileSync(global, '#!/bin/sh\nprintf global > "' + marker + '"\n', { mode: 0o755 });
  const env = { ...process.env, ZYLOS_DIR: root, PATH: [...pathPrefix.map(name => path.join(root, name)), bin, globalBin, '/usr/bin', '/bin'].join(':') };

  function install(name, commands = { 'demo-cli': 'command' }) {
    const dir = path.join(root, '.claude/skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nbin: ' + JSON.stringify(commands) + '\n---\n');
    fs.writeFileSync(path.join(dir, 'command'),
      '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "' + marker + '"\n', { mode: 0o755 });
    return { skillDir: dir, commandBins: commands };
  }

  function run(executable, args = []) {
    const result = spawnSync(executable, args, { cwd: root, env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return result;
  }

  return { root, bin, marker, global, entry: path.join(bin, 'demo-cli'), install, run, registryFile,
    commit: registry => fs.writeFileSync(registryFile, JSON.stringify(registry)),
    explicit: args => run(process.execPath, [cli, 'component', 'exec', ...args]),
  };
}

test('entries aggregate three providers, preserve arguments and leave other commands independent', t => {
  const f = fixture(t);
  const a = f.install('alpha', { 'demo-cli': 'command', 'other-cli': 'command' });
  const b = f.install('beta');
  const c = f.install('gamma');
  f.commit({ alpha: a, beta: b, gamma: c });
  rebuildCommandEntries(f.root);
  let result = f.run(f.entry, ['private argument']);
  assert.equal(result.status, 125, result.stderr);
  for (const provider of ['alpha', 'beta', 'gamma']) {
    assert.ok(result.stderr.includes('zylos component exec ' + provider + ' -- demo-cli <original arguments>'));
  }
  assert.doesNotMatch(result.stderr, /private argument/);
  assert.equal(fs.existsSync(f.marker), false);

  f.commit({ alpha: a, beta: b });
  rebuildCommandEntries(f.root);
  result = f.run(f.entry);
  assert.equal(result.status, 125, result.stderr);
  assert.doesNotMatch(result.stderr, /gamma/);
  assert.equal(fs.existsSync(f.marker), false);

  result = f.run(path.join(f.bin, 'other-cli'), ['', "a 'b'"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), path.join(f.root, 'workspace/share/alpha') + '\n\na \'b\'\n');
  f.commit({ beta: b });
  rebuildCommandEntries(f.root);
  assert.equal(fs.existsSync(path.join(f.bin, 'other-cli')), false);
  result = f.run(f.entry);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), path.join(f.root, 'workspace/share/beta') + '\n');
});

test('a stale single entry never dispatches on a conflict, switched provider, withdrawn declaration or read failure', t => {
  const f = fixture(t);
  const a = f.install('alpha');
  const b = f.install('beta');
  f.commit({ alpha: a });
  rebuildCommandEntries(f.root);
  const original = fs.readFileSync(f.entry);
  for (const [registry, expected] of [
    [{ alpha: a, beta: b }, /Multiple components/],
    [{ beta: b }, /No current component bin entry/],
    [{}, /No current component bin entry/],
  ]) {
    f.commit(registry);
    const result = f.run(f.entry);
    assert.equal(result.status, 125, result.stderr);
    assert.match(result.stderr, expected);
    assert.equal(fs.existsSync(f.marker), false);
  }

  f.commit({ alpha: a });
  const skill = path.join(a.skillDir, 'SKILL.md');
  for (const declaration of ['---\nbin: {}\n---\n', '---\nbin: {"demo-cli": "../missing"}\n---\n']) {
    fs.writeFileSync(skill, declaration);
    assert.equal(f.run(f.entry).status, 125);
    assert.equal(fs.existsSync(f.marker), false);
  }
  fs.unlinkSync(skill);
  const missing = f.run(f.entry);
  assert.equal(missing.status, 125, missing.stderr);
  assert.match(missing.stderr, /SKILL.md/);
  fs.writeFileSync(f.registryFile, '{');
  assert.throws(() => rebuildCommandEntries(f.root), { code: 'BIN_ENTRY_UPDATE_FAILED' });
  assert.deepEqual(fs.readFileSync(f.entry), original);
  assert.equal(f.run(f.entry).status, 125);
  assert.equal(fs.existsSync(f.marker), false);
});

test('explicit Host lookup skips the entry and keeps the child PATH and foreign files', t => {
  const f = fixture(t);
  const a = f.install('alpha');
  const b = f.install('beta', {});
  f.commit({ alpha: a, beta: b });
  rebuildCommandEntries(f.root);
  const args = ['beta', '--', 'demo-cli'];
  let result = f.explicit(args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'global');
  fs.unlinkSync(f.marker);
  fs.unlinkSync(f.global);
  result = f.explicit(args);
  assert.equal(result.status, 127, result.stderr);
  assert.match(result.stderr, /command not found/);
  assert.equal(fs.existsSync(f.marker), false);
  fs.writeFileSync(f.entry, '#!/bin/sh\nprintf "%s" "$PATH"\n', { mode: 0o755 });
  result = f.explicit(args);
  assert.equal(result.status, 0, result.stderr);
  const childPath = result.stdout.split(path.delimiter);
  assert.deepEqual(childPath.slice(childPath.indexOf(f.bin) + 1), [path.dirname(f.global), '/usr/bin', '/bin']);
  assert.ok(childPath.includes(f.bin));
});

test('explicit Host lookup continues past a cyclic PATH directory', t => {
  const f = fixture(t, { pathPrefix: ['loop'] });
  fs.symlinkSync('loop', path.join(f.root, 'loop'));
  f.commit({ alpha: f.install('alpha', {}) });
  const result = f.explicit(['alpha', '--', 'demo-cli']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'global');
});

test('migration uses the actual symlink target and protects reserved and foreign files', t => {
  const f = fixture(t);
  const commands = { 'demo-cli': 'command', 'outside-cli': 'command', caddy: 'command', npx: 'command' };
  const { skillDir } = f.install('beta', commands);
  const { skillDir: alphaDir } = f.install('alpha', commands);
  const outside = path.join(f.bin, 'outside-cli');
  const caddy = path.join(f.bin, 'caddy');
  fs.writeFileSync(caddy, 'Core caddy');
  fs.symlinkSync(path.join(skillDir, 'command'), f.entry);
  fs.symlinkSync(f.global, outside);
  f.commit({ alpha: { skillDir: alphaDir, bin: { 'demo-cli': f.entry, 'outside-cli': outside } },
    beta: { skillDir, bin: { 'demo-cli': f.entry } } });
  migrateCommandEntries(f.root);
  assert.equal(fs.lstatSync(f.entry).isFile(), true);
  assert.equal(fs.readlinkSync(outside), f.global);
  assert.equal(fs.readFileSync(caddy, 'utf8'), 'Core caddy');
  assert.equal(fs.existsSync(path.join(f.bin, 'npx')), false);
  assert.deepEqual(commandEntryWarnings(f.root), ['Component command entry is blocked by an existing file: outside-cli']);
});

test('a failed entry write preserves committed declarations and doctor reports stale and missing files', t => {
  const f = fixture(t);
  const a = f.install('alpha');
  f.commit({ alpha: a });
  rebuildCommandEntries(f.root);
  const original = fs.readFileSync(f.entry);
  const b = f.install('beta', { 'demo-cli': 'command', 'next-cli': 'command' });
  f.commit({ alpha: a, beta: b });
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('fixture full'), { code: 'ENOSPC' }); });
  assert.throws(() => rebuildCommandEntries(f.root), error => {
    assert.equal(error.code, 'BIN_ENTRY_UPDATE_FAILED');
    assert.deepEqual(error.commands, ['demo-cli', 'next-cli']);
    assert.match(error.message, /zylos doctor/);
    return true;
  });
  rename.mock.restore();
  assert.deepEqual(fs.readFileSync(f.entry), original);
  assert.deepEqual(commandEntryWarnings(f.root), [
    'Stale component command entry: demo-cli', 'Missing component command entry: next-cli',
  ]);
  assert.equal(f.run(f.entry).status, 125);
  assert.equal(fs.existsSync(f.marker), false);
  rebuildCommandEntries(f.root);
  assert.deepEqual(commandEntryWarnings(f.root), []);
});

test('rebuilding after interleaved commits publishes the latest complete provider set', t => {
  const f = fixture(t);
  const a = f.install('alpha');
  const b = f.install('beta');
  f.commit({ alpha: a });
  const renameSync = fs.renameSync;
  let committed = false;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!committed && to === f.entry) {
      committed = true;
      f.commit({ alpha: a, beta: b });
    }
    return renameSync(from, to);
  });
  rebuildCommandEntries(f.root);
  rename.mock.restore();
  assert.equal(committed, true);
  assert.deepEqual(commandEntryWarnings(f.root), []);
  const result = f.run(f.entry);
  assert.equal(result.status, 125, result.stderr);
  assert.match(result.stderr, /alpha -- demo-cli/);
  assert.match(result.stderr, /beta -- demo-cli/);
  assert.equal(fs.existsSync(f.marker), false);
});

test('declared dispatch and rebuilding require a matching committed command', t => {
  const f = fixture(t);
  const record = f.install('alpha');
  f.commit({ alpha: record });
  rebuildCommandEntries(f.root);
  assert.equal(fs.lstatSync(f.entry).isFile(), true);
  for (const commandBins of [{}, { 'demo-cli': 'previous' }]) {
    f.commit({ alpha: { ...record, commandBins } });
    const result = f.explicit(['--declared', 'alpha', '--', 'demo-cli']);
    assert.equal(result.status, 125, result.stderr);
    assert.equal(fs.existsSync(f.marker), false);
    rebuildCommandEntries(f.root);
    assert.equal(fs.existsSync(f.entry), false);
  }
});

test('legacy component names leave old links alone and allow other commands to run', t => {
  const f = fixture(t);
  const normal = f.install('alpha');
  const { skillDir } = f.install('MyTool', { 'old-cli': 'command', 'demo-cli': 'command' });
  const legacyTarget = path.join(skillDir, 'command');
  const legacyLink = path.join(f.bin, 'old-cli');
  fs.symlinkSync(legacyTarget, legacyLink);
  f.commit({ MyTool: { skillDir, bin: { 'old-cli': legacyLink } }, alpha: normal });

  migrateCommandEntries(f.root);
  assert.equal(fs.readlinkSync(legacyLink), legacyTarget);
  assert.equal(fs.lstatSync(f.entry).isFile(), true);
  const result = f.run(f.entry);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), path.join(f.root, 'workspace/share/alpha') + '\n');
  assert.deepEqual(commandEntryWarnings(f.root), [
    'Unsupported component name "MyTool". Core command entries and explicit component exec are unavailable.',
  ]);
});
