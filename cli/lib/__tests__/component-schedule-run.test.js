import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { begin } from '../sandbox/component-operation.js';

const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prepare = (name, { bin = true, exit = 0 } = {}) => {
    const directory = path.join(root, '.claude/skills', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), [
      '---', 'name: ' + name, ...(bin ? ['bin:', '  rollup: run.sh'] : []),
      'schedules:', '  - id: daily', '    every: 1h', '    run: rollup', '    args: ["one two"]', '---', '',
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'run.sh'), '#!/bin/sh\nprintf "%s\\n" "$1"\nexit ' + exit + '\n', { mode: 0o755 });
  };
  const register = (...names) => {
    fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zylos/components.json'),
      JSON.stringify(Object.fromEntries(names.map(name => [name, { commandBins: { rollup: 'run.sh' } }]))));
  };
  const run = (id = 'daily') => {
    const result = spawnSync(process.execPath, [cli, 'component', 'schedule-run', 'demo', id], {
      env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8', timeout: 4000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, prepare, register, run };
}

test('runs current declared argv and distinguishes job exits from infrastructure refusals', t => {
  const f = fixture(t);
  f.register('demo');
  f.prepare('demo');
  assert.equal(f.run().stdout, 'one two\n');
  for (const exit of [69, 75]) {
    f.prepare('demo', { exit });
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /COMMAND_FAILED/);
  }
  assert.match(f.run('gone').stderr, /EXEC_UNAVAILABLE/);
  f.prepare('demo', { bin: false });
  assert.match(f.run().stderr, /EXEC_UNAVAILABLE/);
  f.register('demo', 'other');
  f.prepare('demo');
  assert.match(f.run().stderr, /EXEC_UNAVAILABLE/);
  f.prepare('other');
  assert.match(f.run().stderr, /EXEC_UNAVAILABLE/);
});

test('refuses a schedule while the component is switching', t => {
  const f = fixture(t);
  f.register('demo');
  f.prepare('demo');
  begin(f.root, 'demo', { kind: 'switch', opId: 'switch-test', phase: 'preparing' });
  const result = f.run();
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /UPGRADE_IN_PROGRESS/);
});

test('refuses a declared schedule during a Host upgrade before calling exec', async t => {
  const { acquireLock, releaseLock } = await import('../lock.js');
  const { runComponentSchedule } = await import('../component-schedule-run.js');
  const f = fixture(t);
  f.register('demo');
  f.prepare('demo');
  assert.equal(acquireLock('demo').success, true);
  t.after(() => releaseLock('demo'));
  const labels = [];
  const code = await runComponentSchedule(f.root, ['demo', 'daily'], {
    spawnChild: () => assert.fail('An active upgrade must block exec'),
    report: label => labels.push(label),
  });
  assert.equal(code, 1);
  assert.deepEqual(labels, ['UPGRADE_IN_PROGRESS']);
});
