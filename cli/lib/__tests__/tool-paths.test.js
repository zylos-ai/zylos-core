import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
const { linkBins, binWarnings } = await import('../bin.js');
assert.equal((await import('../config.js')).BIN_DIR, bin);
const file = path.join(system, 'pm2');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('selects the first supported directory once', () => {
  assert.equal(toolPath('pm2'), file);
  process.env.PATH = bin;
  assert.equal(toolPath('pm2'), file);
  process.env.PATH = dirs.join(path.delimiter);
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

test('bin names, local files and existing records', () => {
  for (const name of ['../x', 'A', '.hidden', 'pm2', 'tmux', 'git', 'npm', 'ps', 'node', 'zylos', 'bwrap']) {
    assert.equal(linkBins(skill, { [name]: 'pm2' }), null);
  }
  assert.equal(fs.existsSync(path.join(root, 'x')), false);
  fs.symlinkSync(file, path.join(skill, 'alias'));
  assert.equal(linkBins(skill, { outside: 'alias' }), null);
  assert.equal(linkBins(skill, { outside: path.relative(skill, file) }), null);
  assert.equal(fs.existsSync(path.join(bin, 'outside')), false);
  const links = linkBins(skill, { 'sample-1': 'pm2' });
  assert.equal(fs.realpathSync(links['sample-1']), path.join(skill, 'pm2'));
  assert.deepEqual(binWarnings({ sample: { bin: links } }), []);
  assert.equal(binWarnings({ sample: { bin: { pm2: path.join(bin, 'pm2') } } }).length, 1);
});
