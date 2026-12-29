// covers: cli/commands/add.js cli/commands/component.js cli/lib/component-core-version.js cli/lib/__tests__/helpers/mock-sandbox-probe.js cli/lib/__tests__/helpers/sandbox-probe-loader.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
const probe = new URL('./helpers/mock-sandbox-probe.js', import.meta.url).href;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-engine-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const instance = path.join(root, 'instance');
  const bin = path.join(root, 'tools');
  const effects = path.join(root, 'effects');
  for (const dir of [path.join(instance, '.zylos'), bin]) fs.mkdirSync(dir, { recursive: true });
  const registry = path.join(instance, '.zylos/components.json');
  fs.writeFileSync(registry, '{}');
  for (const tool of ['npm', 'pm2']) {
    fs.writeFileSync(path.join(bin, tool),
      `#!/bin/sh\nprintf '%s\\n' '${tool}' >> "$COMPONENT_ENGINE_TEST_EFFECTS"\n[ "${tool}" != pm2 ] || echo '[]'\n`,
      { mode: 0o755 });
  }

  function write(name, version, min, { hooks = false, npm = false } = {}) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), [
      '---', `name: ${name}`, `version: ${version}`, `engines: { zylos: ">=${min}" }`,
      'lifecycle:', `  npm: ${npm}`, ...(hooks
        ? ['  hooks:', '    pre-upgrade: marker.mjs', '    post-install: marker.mjs'] : []), '---', '',
    ].join('\n'));
    if (npm) fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    if (hooks) fs.writeFileSync(path.join(dir, 'marker.mjs'),
      "import fs from 'node:fs'; fs.appendFileSync(process.env.COMPONENT_ENGINE_TEST_EFFECTS, 'hook\\n');");
    return dir;
  }
  function run(...args) {
    const child = spawnSync(process.execPath, ['--import', probe, cli, ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { PATH: bin + path.delimiter + process.env.PATH, HOME: root, ZYLOS_DIR: instance,
        TMPDIR: root, PM2_HOME: path.join(root, 'pm2'), TZ: 'Asia/Singapore', COMPONENT_ENGINE_TEST_EFFECTS: effects },
    });
    assert.ifError(child.error);
    assert.ok(child.stdout, child.stderr);
    return { status: child.status, body: JSON.parse(child.stdout) };
  }
  const getRegistry = () => JSON.parse(fs.readFileSync(registry));
  const getEffects = () => fs.existsSync(effects) ? fs.readFileSync(effects, 'utf8') : '';
  return { instance, write, run, getRegistry, getEffects };
}

for (const staged of [false, true]) {
  test(`the ${staged ? 'staged' : 'direct'} Host add checks before npm or registration`, t => {
    const f = fixture(t);
    const dir = f.write('demo', '1.0.0', '999.0.0', { hooks: true, npm: true });
    const args = staged ? ['--host', '--check'] : ['--host', '--yes'];
    const denied = f.run('add', dir, ...args);
    assert.equal(denied.status, 1);
    assert.equal(denied.body.error, 'CORE_VERSION_TOO_OLD');
    assert.equal(denied.body.required, '999.0.0');
    assert.deepEqual(f.getRegistry(), {});
    assert.equal(fs.existsSync(path.join(f.instance, '.claude/skills/demo')), false);
    assert.equal(f.getEffects(), '');
    const staging = path.join(f.instance, '.zylos/staging');
    if (fs.existsSync(staging)) assert.deepEqual(fs.readdirSync(staging), []);
    f.write('demo', '1.0.0', '0.0.1', { hooks: true, npm: true });
    if (staged) {
      const preview = f.run('add', dir, ...args);
      assert.equal(preview.status, 0);
      assert.equal(f.run('add', dir, '--host', '--yes', '--approve', preview.body.approvalDigest).status, 0);
    } else {
      assert.equal(f.run('add', dir, ...args).status, 0);
    }
    assert.equal(f.getRegistry().demo.version, '1.0.0');
    assert.match(f.getEffects(), /npm/);
  });
}

test('Host upgrade rechecks fresh code after the preview and rejects before hooks or PM2', t => {
  const f = fixture(t);
  const dir = f.write('demo', '1.0.0', '0.0.1');
  assert.equal(f.run('add', dir, '--host', '--yes').status, 0);
  const before = f.getEffects();
  f.write('demo', '2.0.0', '0.0.1', { hooks: true });
  const preview = f.run('upgrade', 'demo', '--check');
  assert.equal(preview.status, 0);
  assert.ok(preview.body.approvalDigest);
  f.write('demo', '2.0.0', '999.0.0', { hooks: true });
  const blocked = f.run('upgrade', 'demo', '--check');
  assert.equal(blocked.status, 1);
  assert.equal(blocked.body.success, false);
  assert.equal(blocked.body.error, 'CORE_VERSION_TOO_OLD');
  assert.equal(blocked.body.compatibility?.code, 'CORE_VERSION_TOO_OLD');
  assert.equal(blocked.body.approvalDigest, undefined);
  const denied = f.run('upgrade', 'demo', '--yes', '--approve', preview.body.approvalDigest);
  assert.equal(denied.status, 1);
  assert.equal(denied.body.error, 'CORE_VERSION_TOO_OLD');
  assert.equal(f.getRegistry().demo.version, '1.0.0');
  assert.match(fs.readFileSync(path.join(f.instance, '.claude/skills/demo/SKILL.md'), 'utf8'), /version: 1\.0\.0/);
  assert.equal(f.getEffects(), before);
  f.write('demo', '2.0.0', '0.0.1', { hooks: true });
  assert.equal(f.run('upgrade', 'demo', '--yes').status, 0);
  assert.equal(f.getRegistry().demo.version, '2.0.0');
  assert.match(f.getEffects(), /hook/);
});

test('upgrade --all reports an incompatible component and upgrades the next one', t => {
  const f = fixture(t);
  for (const name of ['blocked', 'compatible']) {
    const dir = f.write(name, '1.0.0', '0.0.1');
    assert.equal(f.run('add', dir, '--host', '--yes').status, 0);
  }
  f.write('blocked', '2.0.0', '999.0.0');
  f.write('compatible', '2.0.0', '0.0.1');
  const result = f.run('upgrade', '--all', '--yes');
  assert.equal(result.body.components.find(row => row.component === 'blocked').error, 'CORE_VERSION_TOO_OLD');
  assert.equal(result.body.components.find(row => row.component === 'compatible').status, 'upgraded');
  assert.equal(f.getRegistry().blocked.version, '1.0.0');
  assert.equal(f.getRegistry().compatible.version, '2.0.0');
});
