// Run only under a dedicated test system user with isolated HOME, ZYLOS_DIR,
// PM2_HOME and a short TMPDIR, using TZ=Asia/Singapore. Each fixture uses
// isolated directories and stub tools to avoid touching live resources.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { startSandboxGateway } from '../cli/lib/sandbox/host-gateway.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';

const cli = new URL('../cli/zylos.js', import.meta.url).pathname;
const sandboxProbe = new URL('../cli/lib/__tests__/helpers/mock-sandbox-probe.js', import.meta.url);
const supportedProbe = new URL('?supported', sandboxProbe);
const provides = 'provides:\n  protocol: 1\n  target: localhost:3110\n  capabilities: [stt, tts]\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'providers-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const instance = path.join(root, 'instance');
  const home = path.join(root, 'home');
  const pm2Home = path.join(root, 'pm2');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  for (const dir of [home, path.join(instance, '.zylos'), pm2Home, tmp, bin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    HOME: home, ZYLOS_DIR: instance, PM2_HOME: pm2Home, TMPDIR: tmp, TMUX_TMPDIR: tmp,
    TZ: 'Asia/Singapore', PATH: process.env.PATH,
  };
  const pm2 = path.join(bin, 'pm2');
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
  const run = (...args) => spawnSync(process.execPath, [
    '--import', (args.includes('--sandbox') ? supportedProbe : sandboxProbe).href, cli, ...args,
  ], {
    cwd: root, env, encoding: 'utf8', timeout: 15000,
  });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const order = () => Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(registry))).map(
    ([cap, entries]) => [cap, entries.map(entry => entry.component)]));
  return { root, instance, registry, env, write, run, ok, order };
}

// Exercise actual CLI lifecycle and registry integration using a temporary instance,
// a stub PM2 executable, and an in-process gateway. Run for provider registration,
// lifecycle, or sandbox admission changes. Skip for unrelated changes.
test('install, default, list status, capability-changing upgrade and uninstall preserve independent order', t => {
  const f = fixture(t);
  const a = f.write('a', provides);
  const b = f.write('b', provides);
  f.ok('add', a, '--yes', '--json');
  f.ok('add', b, '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['a', 'b'], tts: ['a', 'b'], infer: [] });
  f.ok('provider', 'default', 'stt', 'b');
  assert.deepEqual(f.order(), { stt: ['b', 'a'], tts: ['a', 'b'], infer: [] });
  f.ok('provider', 'default', 'tts', 'b');
  assert.deepEqual(f.order(), { stt: ['b', 'a'], tts: ['b', 'a'], infer: [] });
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
  assert.deepEqual(f.order(), { stt: ['b', 'a', 'c'], tts: ['b', 'c'], infer: [] });
  f.write('a', provides, '1.0.2');
  f.ok('upgrade', a, '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['b', 'a', 'c'], tts: ['b', 'c', 'a'], infer: [] });
  f.ok('uninstall', 'b', '--force', '--yes', '--json');
  assert.deepEqual(f.order(), { stt: ['a', 'c'], tts: ['c', 'a'], infer: [] });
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
  const a = f.write('a', provides + 'sandbox:\n');
  const skill = path.join(a, 'SKILL.md');
  fs.writeFileSync(skill, fs.readFileSync(skill, 'utf8').replace('    name: custom-a\n', '    name: custom-a\n    entry: service.js\n'));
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
  assert.equal(JSON.parse(enabled.stdout).error, 'PROVIDER_HOST_REQUIRED');
  assert.equal(fs.readFileSync(f.registry, 'utf8'), before);
  assert.equal(fs.existsSync(profile), false);
});

for (const [description, profileContent] of [
  ['enabled', JSON.stringify({ ...defaultProfile('a'), enabled: true })],
  ['malformed', '{invalid json'],
]) {
  test(`ordinary add rejects provider with an existing ${description} sandbox profile`, t => {
    const f = fixture(t);
    const source = f.write('a', provides);
    const profile = path.join(f.instance, 'sandbox/profiles/components/a.json');
    fs.mkdirSync(path.dirname(profile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(profile, profileContent, { mode: 0o600 });

    const result = f.run('add', source, '--yes', '--json');
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout);
    assert.equal(output.success, false);
    assert.equal(output.error, 'PROVIDER_HOST_REQUIRED');
    assert.equal(fs.existsSync(f.registry), false);
    assert.equal(fs.existsSync(path.join(f.instance, '.claude/skills/a')), false);
    assert.equal(fs.readFileSync(profile, 'utf8'), profileContent);
  });
}

test('ordinary components successfully complete approved sandbox add', async t => {
  const f = fixture(t);
  const source = f.write('ordinary', 'lifecycle:\n  service:\n    entry: service.js\nsandbox:\n');
  const preview = JSON.parse(f.ok('add', source, '--sandbox', '--json'));
  const gateway = await startSandboxGateway({ root: f.instance });
  try {
    const result = await promisify(execFile)(process.execPath, ['--import', supportedProbe.href, cli, 'add', source, '--sandbox',
      '--approve-sandbox', preview.approvalDigest, '--json'], {
      cwd: f.root, env: f.env, timeout: 15000,
    });
    assert.equal(JSON.parse(result.stdout).success, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.instance, 'sandbox/profiles/components/ordinary.json'))).enabled, true);
    assert.equal(fs.existsSync(f.registry), false);
  } finally {
    await gateway.close();
  }
});

test('registry serializes concurrent writers through the commit callback', t => {
  const f = fixture(t);
  const module = new URL('../cli/lib/providers.js', import.meta.url).href;
  const childCode = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import { registerProvider } from ${JSON.stringify(module)};
    const declaration = { protocol: 1, target: 'localhost:3110', capabilities: ['stt'] };
    const contender = "import { registerProvider } from " + JSON.stringify(${JSON.stringify(module)}) +
      "; registerProvider('b', " + JSON.stringify(declaration) + ");";
    const write = () => spawnSync(process.execPath, ['--input-type=module', '-e', contender],
      { env: process.env, encoding: 'utf8', timeout: 10000 });
    registerProvider('a', declaration, () => {
      const start = performance.now();
      const result = write();
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0);
      assert.ok(performance.now() - start >= 4500);
      assert.deepEqual(JSON.parse(fs.readFileSync(process.argv[1])).stt, [{ component: 'a' }]);
    });
    const result = write();
    assert.equal(result.status, 0, result.stderr);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', childCode, f.registry],
    { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.order(), { stt: ['a', 'b'], tts: [], infer: [] });
});

test('uninstall finishes when provider registry is unreadable', t => {
  const f = fixture(t);
  f.ok('add', f.write('ordinary', ''), '--yes', '--json');
  fs.writeFileSync(f.registry, '{');
  const result = JSON.parse(f.ok('uninstall', 'ordinary', '--force', '--yes', '--json'));
  assert.equal(result.success, true);
  assert.ok(result.steps.some(step => step.action === 'Provider registration removal failed' && !step.success));
  assert.equal(fs.existsSync(path.join(f.instance, '.claude/skills/ordinary')), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(f.instance, '.zylos/components.json'))), 'ordinary'), false);
});
