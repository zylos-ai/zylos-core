import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const cli = new URL('../../zylos.js', import.meta.url).pathname;

function fixture(t, { sandbox = false, bins = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'component-exec-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({
    sample: { bin: bins }, other: { bin: { 'other-fixture-command': process.execPath } },
  }));
  if (sandbox) {
    const profiles = path.join(root, 'sandbox/profiles/components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(profiles, 'sample.json'),
      JSON.stringify({ ...defaultProfile('sample'), enabled: true }), { mode: 0o600 });
  }
  return { share: path.join(root, 'workspace/share/sample'), env: { ...process.env, ZYLOS_DIR: root } };
}

function run(f, args, input) {
  const result = spawnSync(process.execPath, [cli, 'component', 'exec', ...args], {
    env: f.env, input, timeout: 5000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('Host exec uses the share as cwd and PWD and passes argv unchanged', t => {
  const f = fixture(t);
  const extra = ['--help', '--upstream-config=sentinel', '--', 'literal ; argument'];
  const result = run(f, ['sample', '--', process.execPath, '-e',
    'console.log(JSON.stringify([process.cwd(), process.env.PWD, process.argv.slice(1)]))', '--', ...extra]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), [f.share, f.share, extra]);
});

test('Host exec preserves streams, EOF and a nonzero child exit', t => {
  const f = fixture(t);
  const args = ['sample', '--', process.execPath, '--input-type=module', '-e', `
    let bytes = 0;
    for await (const chunk of process.stdin) bytes += chunk.length;
    console.log(bytes);
    console.error('child stderr');
    process.exitCode = 3;
  `];
  for (const length of [0, 1024 * 1024]) {
    const result = run(f, args, Buffer.alloc(length));
    assert.equal(result.status, 3);
    assert.equal(result.stdout, length + '\n');
    assert.equal(result.stderr, 'child stderr\n');
  }
});

test('Host exec resolves the selected component bin and distinguishes spawn failures', t => {
  const f = fixture(t, { bins: { 'sample-fixture-command': process.execPath } });
  const result = run(f, ['sample', '--', 'sample-fixture-command', '-e', 'console.log("own bin")']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'own bin\n');
  assert.equal(run(f, ['sample', '--', 'other-fixture-command']).status, 127);
  fs.writeFileSync(path.join(f.share, 'unexecutable'), '', { mode: 0o600 });
  const denied = run(f, ['sample', '--', './unexecutable']);
  assert.equal(denied.status, 126);
  assert.match(denied.stderr, /^zylos-exec: /);
});

test('exec rejects missing components, malformed arguments and sandbox mode before launch', t => {
  const f = fixture(t, { sandbox: true });
  for (const args of [
    ['missing', '--', process.execPath], ['sample', process.execPath],
    ['sample', '--'], ['sample', '--', process.execPath, '-e', 'console.log("ran")'],
  ]) {
    const result = run(f, args);
    assert.equal(result.status, 125, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^zylos-exec: /);
  }
  assert.equal(fs.existsSync(f.share), false);
});

test('Host exec requires the command separator before creating the share or spawning', t => {
  const f = fixture(t);
  const result = run(f, ['sample', process.execPath, '-e', 'console.log("ran")']);
  assert.equal(result.status, 125, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^zylos-exec: Usage: zylos component exec/);
  assert.equal(fs.existsSync(f.share), false);
});

test('Host exec forwards SIGTERM and waits for the child to exit', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, [cli, 'component', 'exec', 'sample', '--', process.execPath, '-e', `
    const timer = setTimeout(() => { process.exitCode = 99; }, 3500);
    process.once('SIGTERM', () => {
      clearTimeout(timer);
      setImmediate(() => { console.log('received'); process.exitCode = 42; });
    });
    console.log('ready');
  `], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const done = once(child, 'close');
  t.after(() => child.kill('SIGTERM'));
  const ready = await Promise.race([once(child.stdout, 'data'), done.then(() => [])]);
  assert.equal(ready[0]?.trim(), 'ready');
  child.kill('SIGTERM');
  assert.deepEqual(await done, [42, null]);
  assert.equal(output, 'ready\nreceived\n');
  const signaled = run(f, ['sample', '--', process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")']);
  assert.equal(signaled.status, 128 + os.constants.signals.SIGTERM);
  assert.equal(signaled.stderr, '');
});
