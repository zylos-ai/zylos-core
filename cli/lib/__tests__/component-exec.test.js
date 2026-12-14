import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { resolveDeclaredCommand } from '../sandbox/declared-command.js';

const name = 'sample';
const command = 'bin/status';
const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-exec-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const code = path.join(root, '.claude/skills', name);
  const profiles = path.join(root, 'sandbox/profiles/components');
  for (const dir of ['bin', 'lib']) fs.mkdirSync(path.join(code, dir), { recursive: true });
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ [name]: {} }));
  const declare = (commands = [command]) => fs.writeFileSync(path.join(code, 'SKILL.md'),
    '---\nname: sample\nsandbox:\n  commands: ' + JSON.stringify(commands) + '\n---\n');
  const save = changes => fs.writeFileSync(path.join(profiles, name + '.json'),
    JSON.stringify({ ...defaultProfile(name), ...changes }), { mode: 0o600 });
  fs.writeFileSync(path.join(code, 'lib/status.mjs'), '#!/usr/bin/env node\n' +
    'import fs from "node:fs";\n' +
    'console.log(JSON.stringify({ args: process.argv.slice(2), input: fs.readFileSync(0, "utf8"), tty: !!process.stdout.isTTY }));\n' +
    'console.error("diagnostic");\nprocess.exitCode = 75;\n', { mode: 0o700 });
  fs.symlinkSync('../lib/status.mjs', path.join(code, command));
  declare();
  save();
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'component', 'exec', name, '--', ...args], {
    env: { ...process.env, ZYLOS_DIR: root, HOME: root }, input: 'piped input', encoding: 'utf8', timeout: 10000,
  });
  return { root, code, declare, save, invoke };
}

test('exec on the host preserves literal arguments, piped input, output and exit status', t => {
  const { save, invoke } = fixture(t);
  save({ commands: [command] });
  const result = invoke(command, '--help', '--upstream-config', 'literal argument', '--');
  assert.equal(result.status, 75, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ['--help', '--upstream-config', 'literal argument', '--'], input: 'piped input', tty: false,
  });
  assert.equal(result.stderr, 'diagnostic\n');
});

test('exec requires both the live declaration and the saved approval', t => {
  const { declare, save, invoke } = fixture(t);
  for (const [declared, approved] of [[true, false], [false, true]]) {
    declare(declared ? [command] : []);
    save(approved ? { commands: [command] } : {});
    const result = invoke(command);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must be declared and approved/);
    assert.equal(result.stdout, '');
  }
});

test('a command resolves to the package-local executable used for the sandbox mount', t => {
  const { code } = fixture(t);
  assert.equal(resolveDeclaredCommand(code, { name, commands: [command] }, command).relative, 'lib/status.mjs');
  assert.throws(() => resolveDeclaredCommand(code, { name, commands: [command] }, '../status'), /declared and approved/);
});

test('a declared and approved executable symlink must remain inside the package', t => {
  const { root, code, declare } = fixture(t);
  const command = 'bin/external';
  const external = path.join(root, 'external');
  fs.writeFileSync(external, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.symlinkSync(external, path.join(code, command));
  declare([command]);
  assert.throws(() => resolveDeclaredCommand(code, { name, commands: [command] }, command),
    /regular file inside its package/);
});

test('the runner rejects a declared-command launch mixed with a staging request', async t => {
  const { root } = fixture(t);
  const runner = fileURLToPath(new URL('../sandbox/runner.js', import.meta.url));
  const source = `
    import assert from 'node:assert/strict';
    import { runComponentSandbox } from ${JSON.stringify(runner)};
    await assert.rejects(runComponentSandbox({
      root: process.argv[1], name: 'sample', id: 'test-run', staging: 'fixture', declaredCommand: 'bin/status'
    }, { probe: () => ({ ok: true }), alert: () => assert.fail('unexpected owner alert') }),
    /requires normal component admission/);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
