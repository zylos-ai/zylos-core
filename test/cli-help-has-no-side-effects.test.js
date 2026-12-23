import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_RUNTIMES } from '../cli/lib/runtime/descriptors.js';

const cli = fileURLToPath(new URL('../cli/zylos.js', import.meta.url));

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) return [relative, 'directory'];
    assert.ok(stat.isFile(), `Unexpected entry: ${file}`);
    return [relative, createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

// Run on CLI help/dispatch changes. Skip for changes within individual command
// actions. Run under the isolated test runner with a dedicated user. PM2 and
// tmux are recording stubs, and any database paths are inside the fixture.
test('CLI help prints usage without dispatching command actions', t => {
  // The test runner's TMPDIR can be on a noexec mount.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'linux' ? '/tmp' : os.tmpdir(), 'cli-h-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: path.join(root, 'h'),
    ZYLOS_DIR: path.join(root, 'z'),
    PM2_HOME: path.join(root, 'p'),
    TMPDIR: path.join(root, 't'),
    TMUX_TMPDIR: path.join(root, 't'),
    PATH: path.join(root, 'bin'),
    TZ: 'Asia/Singapore',
  };
  for (const dir of [env.HOME, env.PM2_HOME, env.TMPDIR, env.PATH]) fs.mkdirSync(dir, { mode: 0o700 });
  const configDir = path.join(env.ZYLOS_DIR, '.zylos');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const log = path.join(root, 'tool-calls');
  const recorder = path.join(root, 'record-tool.mjs');
  fs.writeFileSync(recorder, `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(1)) + '\\n');
if (process.argv[2] === 'jlist') console.log('[]');
`, { mode: 0o755 });
  const config = {};
  for (const tool of ['pm2', 'tmux']) {
    const stub = path.join(env.PATH, tool);
    fs.symlinkSync(recorder, stub);
    config[`tool_path_${tool}`] = stub;
  }
  const configFile = path.join(configDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));

  assert.equal(fs.existsSync(path.join(env.HOME, '.local', 'bin')), false);
  assert.deepEqual(fs.readdirSync(env.PATH).sort(), ['pm2', 'tmux']);
  for (const [key, stub] of Object.entries(JSON.parse(fs.readFileSync(configFile, 'utf8')))) {
    assert.equal(stub, path.join(env.PATH, key.slice('tool_path_'.length)));
    assert.equal(fs.realpathSync(stub), recorder);
    fs.accessSync(stub, fs.constants.X_OK);
  }

  const generalUsage = /Usage: zylos <command>/;
  const cases = [
    [['restart', '--help'], generalUsage],
    [['start', '-h'], generalUsage],
    [['stop', '--help'], generalUsage],
    [['doctor', '--help'], generalUsage],
    [['runtime', SUPPORTED_RUNTIMES[0], '--help'], /^  zylos runtime <name>/m],
  ];
  const before = snapshot(env.ZYLOS_DIR);
  for (const [args, usage] of cases) {
    const label = args.join(' ');
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    assert.equal(fs.existsSync(log), false, `${label} called an external tool`);
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    assert.match(result.stdout, usage, label);
    assert.deepEqual(snapshot(env.ZYLOS_DIR), before, label);
  }
});
