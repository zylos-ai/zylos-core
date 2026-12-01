import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const packageRoot = path.resolve(import.meta.dirname, '../../../..');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-f1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const skills = path.join(data, '.claude/skills');
  fs.mkdirSync(skills, { recursive: true });
  fs.writeFileSync(path.join(data, 'package.json'), '{"type":"module"}');
  for (const name of ['comm-bridge', 'activity-monitor', 'http']) {
    fs.cpSync(path.join(packageRoot, 'skills', name, 'scripts'), path.join(skills, name, 'scripts'), {
      recursive: true, filter: source => path.basename(source) !== '__tests__',
    });
  }
  const scripts = path.join(skills, 'comm-bridge/scripts');
  // Any accidental Core loader import must fail even when npm is present.
  fs.writeFileSync(path.join(scripts, 'core-config-loader.js'), 'throw new Error("Read-only consumer loaded Core");');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const count = path.join(root, 'npm-count');
  fs.writeFileSync(count, '');
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nprintf "call\\n" >> "$NPM_COUNT"\nexit 99\n', { mode: 0o755 });
  const flag = path.join(root, 'enqueue.json');
  fs.writeFileSync(path.join(scripts, 'c4-control.js'),
    'import fs from "node:fs";fs.writeFileSync(process.env.ENQUEUE_FLAG, JSON.stringify(process.argv.slice(2)));');
  const env = { ...process.env, HOME: root, ZYLOS_DIR: data, PATH: bin, TMPDIR: root,
    NPM_COUNT: count, ENQUEUE_FLAG: flag };
  delete env.ZYLOS_PACKAGE_ROOT;
  delete env.ZYLOS_RUNTIME;
  fs.mkdirSync(path.join(data, '.zylos'), { recursive: true });
  const file = path.join(data, '.zylos/config.json');
  return { root, data, scripts, skills, bin, count, flag, file, env };
}

function evaluate(fx, source) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: fx.env, encoding: 'utf8', timeout: 10000,
  });
}

test('installed read-only consumers work without Core, never invoke npm, and retain strict action boundaries', t => {
  const fx = fixture(t);
  const urls = Object.fromEntries(['runtime-delivery', 'status-notice-templates']
    .map(name => [name, pathToFileURL(path.join(fx.scripts, name + '.js')).href]));
  const source = [
    'const d = await import(' + JSON.stringify(urls['runtime-delivery']) + ');',
    'const s = await import(' + JSON.stringify(urls['status-notice-templates']) + ');',
    'd.readDeliveryIdentity();',
    'console.log(s.messageForStatus({health:"auth_failed"}));',
  ].join('\n');
  for (const npmAvailable of [true, false]) {
    if (!npmAvailable) fs.unlinkSync(path.join(fx.bin, 'npm'));
    fs.writeFileSync(fx.file, '{"runtime":"codex","statusNotices":{"brand":"Product"}}');
    const valid = evaluate(fx, source);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /\[Product\]/);
    fs.unlinkSync(fx.file);
    const missing = evaluate(fx, source);
    assert.equal(missing.status, 0, missing.stderr);
    fs.writeFileSync(fx.file, '{ broken');
    const corruptDelivery = evaluate(fx, 'const m=await import(' + JSON.stringify(urls['runtime-delivery']) + ');m.readDeliveryIdentity();');
    assert.notEqual(corruptDelivery.status, 0);
    assert.match(corruptDelivery.stderr, /CONFIG_UNREADABLE/);
    const corruptNotice = evaluate(fx, 'const s=await import(' + JSON.stringify(urls['status-notice-templates']) + ');console.log(s.messageForStatus({health:"auth_failed"}));');
    assert.equal(corruptNotice.status, 0, corruptNotice.stderr);
    assert.match(corruptNotice.stdout, /当前认证不可用/);
    assert.match(corruptNotice.stdout, /Authentication is currently unavailable/);
    assert.equal(fs.readFileSync(fx.count, 'utf8'), '');
  }
});

test('Docker F1 fallback executes local reader without Core or npm and preserves environment priority', t => {
  const fx = fixture(t);
  fs.unlinkSync(path.join(fx.bin, 'npm'));
  const source = fs.readFileSync(path.join(packageRoot, 'docker/entrypoint.sh'), 'utf8');
  const branch = source.match(/if \[ -z "\$\{ZYLOS_RUNTIME:-\}" \]; then\n  export ZYLOS_DIR\n[\s\S]*?\nfi/);
  assert.ok(branch, 'actual runtime fallback branch must be present');
  const run = env => spawnSync('/bin/bash', ['-c', 'set -e\n' + branch[0] + '\nprintf "%s" "$ZYLOS_RUNTIME"'], {
    env: { ...fx.env, ...env }, encoding: 'utf8', timeout: 10000,
  });
  for (const [config, runtime] of [[null, 'claude'], [{}, 'claude'], [{ runtime: 'codex' }, 'codex']]) {
    fs.rmSync(fx.file, { force: true });
    if (config !== null) fs.writeFileSync(fx.file, JSON.stringify(config));
    const result = run({});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, runtime);
  }
  fs.writeFileSync(fx.file, '{');
  const bad = run({});
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /CONFIG_UNREADABLE/);
  const override = run({ ZYLOS_RUNTIME: 'codex' });
  assert.equal(override.status, 0, override.stderr);
  assert.equal(override.stdout, 'codex');
  assert.equal(fs.readFileSync(fx.count, 'utf8'), '');
});
