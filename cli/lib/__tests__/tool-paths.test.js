import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-tools-')));
process.env.HOME = home;
const root = path.join(home, 'zylos');
process.env.ZYLOS_DIR = root;
const bin = path.join(root, 'bin');
const skill = path.join(root, '.claude/skills/sample');
const data = path.join(root, 'components/sample');
const system = path.join(home, 'system');
const config = path.join(root, '.zylos/config.json');
const dirs = [bin, skill, data, system];
for (const dir of [...dirs, path.dirname(config)]) fs.mkdirSync(dir, { recursive: true });
for (const dir of dirs) fs.writeFileSync(path.join(dir, 'pm2'), '', { mode: 0o755 });
process.env.PATH = dirs.join(path.delimiter);
const { toolPath, validateToolPath } = await import('../../../skills/comm-bridge/scripts/tool-paths.js');
assert.equal((await import('../config.js')).BIN_DIR, bin);
const file = path.join(system, 'pm2');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('selects the first supported directory once', () => {
  assert.equal(toolPath('pm2'), file);
  process.env.PATH = bin;
  assert.equal(toolPath('pm2'), file);
  process.env.PATH = dirs.join(path.delimiter);
});

test('retries missing helpers after installation and keeps the selected path', () => {
  const selected = path.join(system, 'tmux');
  assert.equal(fs.existsSync(selected), false);
  assert.throws(() => toolPath('tmux'), { code: 'ENOENT' });
  fs.writeFileSync(selected, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(toolPath('tmux'), selected);

  const earlier = path.join(home, 'earlier');
  fs.mkdirSync(earlier);
  fs.writeFileSync(path.join(earlier, 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
  const original = process.env.PATH;
  try {
    process.env.PATH = [earlier, original].join(path.delimiter);
    assert.equal(toolPath('tmux'), selected);
  } finally {
    process.env.PATH = original;
  }
});

test('checks configured executable', t => {
  const check = value => validateToolPath('tool_path_pm2', value);
  assert.equal(check(file), file);
  assert.throws(() => check('pm2'), /absolute/);
  assert.throws(() => check(file + '-missing'), /ENOENT/);
  for (const mode of [0o775, 0o757]) {
    fs.chmodSync(file, mode);
    assert.throws(() => check(file), /writable/);
  }
  fs.chmodSync(file, 0o755);
  const stat = fs.statSync(file);
  t.mock.method(fs, 'statSync', () => ({ ...stat, isFile: () => true, uid: process.getuid() + 1 }));
  assert.throws(() => check(file), /owner/);
});

test('explicit setting takes precedence and errors stay visible', async () => {
  fs.writeFileSync(config, JSON.stringify({ tool_path_pm2: file + '-missing' }));
  const bad = await import('../../../skills/comm-bridge/scripts/tool-paths.js?bad');
  assert.throws(() => bad.toolPath('pm2'), /tool_path_pm2/);
  fs.writeFileSync(config, JSON.stringify({ tool_path_git: file }));
  const good = await import('../../../skills/comm-bridge/scripts/tool-paths.js?good');
  assert.equal(good.toolPath('git'), file);
});

test('checks directory and file aliases independently and preserves launcher paths', async () => {
  fs.writeFileSync(config, '{}');
  const alias = path.join(home, 'alias');
  fs.symlinkSync(bin, alias);
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(path.join(bin, 'pm2'), path.join(other, 'pm2'));
  fs.symlinkSync(file, path.join(bin, 'ps'));
  fs.symlinkSync(file, path.join(system, 'ps'));
  process.env.PATH = [alias, other, system].join(path.delimiter);
  const tools = await import('../../../skills/comm-bridge/scripts/tool-paths.js?aliases');
  assert.equal(tools.toolPath('ps'), path.join(system, 'ps'));
  assert.equal(tools.toolPath('pm2'), file);
  assert.equal(validateToolPath('tool_path_ps', path.join(system, 'ps')), path.join(system, 'ps'));
});

test('configuration CLI validates, sets and restores automatic selection', async () => {
  const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'config', ...args], { encoding: 'utf8' });
  assert.notEqual(run('set', 'tool_path_pm2', 'relative').status, 0);
  assert.notEqual(run('set', 'tool_path_foo', file).status, 0);
  const custom = path.join(system, 'custom');
  fs.symlinkSync(file, custom);
  assert.equal(run('set', 'tool_path_pm2', custom).status, 0);
  assert.equal((await import('../../../skills/comm-bridge/scripts/tool-paths.js?set')).toolPath('pm2'), custom);
  assert.equal(run('unset', 'tool_path_pm2').status, 0);
  assert.equal((await import('../../../skills/comm-bridge/scripts/tool-paths.js?unset')).toolPath('pm2'), file);
});

test('copied workers use journal commands even with same-name programs on PATH', () => {
  const require = createRequire(import.meta.url);
  const toolPaths = {};
  const log = path.join(home, 'calls');
  for (const name of ['ps', 'pm2']) {
    toolPaths[name] = path.join(home, name);
    fs.writeFileSync(toolPaths[name], '#!/bin/sh\necho ' + name + ' >> "' + log + '"\necho "[]"\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(home, 'journal.json'), JSON.stringify({ toolPaths }));
  for (const name of ['maintenance', 'installer']) {
    fs.copyFileSync(new URL('../upgrade-' + name + '.cjs', import.meta.url), path.join(home, name + '.cjs'));
  }
  const maintenance = require(path.join(home, 'maintenance.cjs'));
  maintenance.services({ skillsDir: skill });
  require(path.join(home, 'installer.cjs')).members(123, { toolPaths });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['pm2', 'ps']);
});

test('bad configuration is reported at use', async () => {
  fs.writeFileSync(config, '{');
  const tools = await import('../../../skills/comm-bridge/scripts/tool-paths.js?broken');
  assert.throws(() => tools.toolPath('pm2'), { code: 'CONFIG_UNREADABLE' });
});
