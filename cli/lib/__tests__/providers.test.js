import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { startSandboxGateway } from '../sandbox/host-gateway.js';
import { validateProvides } from '../providers.js';

const cli = new URL('../../zylos.js', import.meta.url).pathname;
const provides = 'provides:\n  protocol: 1\n  target: localhost:3110\n  capabilities: [stt, tts]\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'providers-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const instance = path.join(root, 'instance');
  fs.mkdirSync(path.join(instance, '.zylos'), { recursive: true });
  const pm2 = path.join(root, 'pm2');
  fs.writeFileSync(pm2, '#!/bin/sh\nif [ "$1" = jlist ]; then echo \'[{"name":"custom-a","pm2_env":{"status":"online"}},{"name":"zylos-b","pm2_env":{"status":"stopped"}}]\'; fi\n', { mode: 0o700 });
  fs.writeFileSync(path.join(instance, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: pm2 }));
  const registry = path.join(instance, '.zylos/providers.json');
  const write = (name, declaration, version = '1.0.0') => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: ' + name + '\nversion: ' + version + '\n' +
      (name === 'a' ? 'lifecycle:\n  service:\n    name: custom-a\n' : '') + declaration + '---\n');
    return directory;
  };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env: { ...process.env, ZYLOS_DIR: instance }, encoding: 'utf8', timeout: 15000,
  });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const order = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(registry))).map(
    ([cap, entries]) => [cap, entries.map(entry => entry.component)]));
  return { root, instance, registry, write, run, ok, order };
}

test('provides validates the supported protocol, loopback ports and capabilities', () => {
  const valid = { protocol: 1, target: '127.0.0.1:65535', capabilities: ['stt', 'tts'] };
  assert.deepEqual(validateProvides({ provides: valid }), valid);
  assert.equal(validateProvides({ type: 'provider' }), null);
  for (const patch of [{ protocol: '1' }, { protocol: 2 }, { target: 'localhost:0' },
    { target: 'localhost:65536' }, { target: 'localhost:123/path' }, { target: 'example.com:80' },
    { capabilities: ['invalid'] }, { capabilities: [] }, { capabilities: ['stt', 'stt'] }]) {
    assert.throws(() => validateProvides({ provides: { ...valid, ...patch } }), { code: 'INVALID_PROVIDES' });
  }
});

test('install, default, list status, capability-changing upgrade and uninstall preserve independent order', t => {
  const f = fixture(t);
  const a = f.write('a', provides);
  const b = f.write('b', provides);
  f.ok('add', a, '--yes', '--json');
  f.ok('add', b, '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['a', 'b'], tts: ['a', 'b'] });
  f.ok('provider', 'default', 'stt', 'b');
  assert.deepEqual(f.order(), { stt: ['b', 'a'], tts: ['a', 'b'] });
  f.ok('provider', 'default', 'tts', 'b');
  assert.deepEqual(f.order(), { stt: ['b', 'a'], tts: ['b', 'a'] });
  f.ok('provider', 'default', 'tts', 'a');
  const c = f.write('c', provides);
  f.ok('add', c, '--yes', '--json');
  const list = f.ok('provider', 'list');
  assert.match(list, /1\. b \(stopped\) \[default\]/);
  assert.match(list, /2\. a \(online\)/);
  assert.match(list, /3\. c \(no process\)/);
  assert.notEqual(f.run('provider', 'default', 'stt', 'missing').status, 0);
  f.write('a', provides.replace('[stt, tts]', '[stt]'), '1.0.1');
  f.ok('upgrade', a, '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['b', 'a', 'c'], tts: ['b', 'c'] });
  f.write('a', provides, '1.0.2');
  f.ok('upgrade', a, '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['b', 'a', 'c'], tts: ['b', 'c', 'a'] });
  f.ok('uninstall', 'b', '--force', '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['a', 'c'], tts: ['c', 'a'] });
});

test('invalid install and upgrade leave registration unchanged', t => {
  const f = fixture(t);
  const a = f.write('a', provides);
  for (const bad of [provides.replace('stt, tts', 'bad'), provides.replace('localhost', 'example.com'), provides.replace('protocol: 1', 'protocol: 2')]) {
    const invalid = f.write('invalid', bad);
    const result = f.run('add', invalid, '--yes', '--json');
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /Invalid provides declaration/);
    assert.equal(fs.existsSync(f.registry), false);
    assert.equal(fs.existsSync(path.join(f.instance, '.claude/skills/invalid')), false);
  }
  f.ok('add', a, '--yes', '--json');
  const before = fs.readFileSync(f.registry, 'utf8');
  f.write('a', provides.replace('protocol: 1', 'protocol: 2'), '1.0.1');
  assert.notEqual(f.run('upgrade', a, '--yes', '--json').status, 0);
  assert.equal(fs.readFileSync(f.registry, 'utf8'), before);
  assert.match(fs.readFileSync(path.join(f.instance, '.claude/skills/a/SKILL.md'), 'utf8'), /version: 1.0.0/);
});

test('sandbox add and enable reject provider without changing registry or profile', t => {
  const f = fixture(t);
  const a = f.write('a', provides);
  const result = f.run('add', a, '--sandbox', '--json');
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Install without --sandbox/);
  assert.equal(fs.existsSync(f.registry), false);
  const profile = path.join(f.instance, 'sandbox/profiles/components/a.json');
  assert.equal(fs.existsSync(profile), false);
  f.ok('add', a, '--yes', '--json');
  const before = fs.readFileSync(f.registry, 'utf8');
  const enabled = f.run('sandbox', 'enable', 'a');
  assert.notEqual(enabled.status, 0);
  assert.match(enabled.stderr, /Install without --sandbox/);
  assert.equal(fs.readFileSync(f.registry, 'utf8'), before);
  assert.equal(fs.existsSync(profile), false);
});

test('ordinary components successfully complete approved sandbox add', async t => {
  const f = fixture(t);
  const source = f.write('ordinary', '');
  const preview = JSON.parse(f.ok('add', source, '--sandbox', '--json'));
  const gateway = await startSandboxGateway({ root: f.instance });
  try {
    const result = await promisify(execFile)(process.execPath, [cli, 'add', source, '--sandbox',
      '--approve-sandbox', preview.approvalDigest, '--json'], {
      cwd: f.root, env: { ...process.env, ZYLOS_DIR: f.instance }, timeout: 15000,
    });
    assert.equal(JSON.parse(result.stdout).success, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.instance, 'sandbox/profiles/components/ordinary.json'))).enabled, true);
    assert.equal(fs.existsSync(f.registry), false);
  } finally {
    await gateway.close();
  }
});
