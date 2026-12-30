import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
function fixture(t, { configure = true, failConfigure = false, missingPostInstall = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skill = path.join(root, '.claude/skills/example');
  const data = path.join(root, 'components/example');
  for (const directory of [skill, data, path.join(root, '.zylos')]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(root, '.zylos/components.json'), '{"example":{"version":"1.0.0"}}');
  fs.writeFileSync(path.join(skill, 'SKILL.md'), [
    '---', 'name: example', 'config:', '  required: [EXAMPLE_VALUE]', 'lifecycle:', '  hooks:',
    ...(configure ? ['    configure: configure.mjs'] : []), '    post-install: post.mjs', '---', '',
  ].join('\n'));
  fs.writeFileSync(path.join(skill, 'configure.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(process.env.ZYLOS_DATA_DIR + '/configure', fs.readFileSync(0, 'utf8'));
    process.exit(${failConfigure ? 7 : 0});
  `);
  if (!missingPostInstall) fs.writeFileSync(path.join(skill, 'post.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(process.env.ZYLOS_DATA_DIR + '/post', process.env.ZYLOS_DIR);
  `);
  function run(input, name = 'example') {
    const result = spawnSync(process.execPath, [cli, 'component', 'setup', name, '--json'], {
      env: { ...process.env, ZYLOS_DIR: root }, input, encoding: 'utf8', timeout: 10000,
    });
    return { ...result, output: JSON.parse(result.stdout) };
  }
  return { root, data, run };
}

test('setup delivers JSON to configure and runs post-install on the Host', t => {
  const { root, data, run } = fixture(t);
  const result = run('{"EXAMPLE_VALUE":"value"}');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.mode, 'host');
  assert.equal(result.output.configureResult.success, true);
  assert.equal(result.output.postInstallResult.success, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'configure'))), { EXAMPLE_VALUE: 'value' });
  assert.equal(fs.readFileSync(path.join(data, 'post'), 'utf8'), root);
});

test('configure failure still runs post-install and sets a failing exit code', t => {
  const { data, run } = fixture(t, { failConfigure: true });
  const result = run('{}');
  assert.equal(result.status, 1);
  assert.equal(result.output.configureResult.status, 7);
  assert.equal(result.output.postInstallResult.success, true);
  assert.equal(fs.existsSync(path.join(data, 'post')), true);
});

test('a missing declared post-install hook reports failure and sets a failing exit code', t => {
  const { run } = fixture(t, { missingPostInstall: true });
  const result = run('{}');
  assert.equal(result.status, 1);
  assert.equal(result.output.configureResult.success, true);
  assert.equal(result.output.postInstallResult.success, false);
});

test('setup rejects an undeclared configuration key before running hooks', t => {
  const { data, run } = fixture(t);
  const result = run('{"EXAMPLE_VALUE":"allowed","UNDECLARED_VALUE":"unexpected"}');
  assert.equal(result.status, 1);
  assert.equal(result.output.error, 'setup_failed');
  assert.deepEqual(fs.readdirSync(data), []);
});

test('setup keeps the legacy .env fallback and reports only the variable names', t => {
  const { root, run } = fixture(t, { configure: false });
  const result = run('{"EXAMPLE_VALUE":"sample"}');
  assert.equal(result.status, 0);
  assert.deepEqual(result.output.env, { written: ['EXAMPLE_VALUE'], updated: [], unchanged: [] });
  assert.equal(result.output.configureResult, null);
  assert.match(fs.readFileSync(path.join(root, '.env'), 'utf8'), /^EXAMPLE_VALUE=sample$/m);
  assert.doesNotMatch(result.stdout, /sample/);
});

test('setup updates an existing .env value and skips equal and empty inputs', t => {
  const { root, run } = fixture(t, { configure: false });
  const file = path.join(root, '.env');
  fs.writeFileSync(file, 'EXAMPLE_VALUE=old-sample\nOTHER=keep\n');
  const input = JSON.stringify({ EXAMPLE_VALUE: 'new-sample' });
  const updated = run(input);
  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(updated.output.env, { written: [], updated: ['EXAMPLE_VALUE'], unchanged: [] });
  const expected = 'EXAMPLE_VALUE=new-sample\nOTHER=keep\n';
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.doesNotMatch(updated.stdout, /old-sample|new-sample/);

  const unchanged = run(input);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(unchanged.output.env, { written: [], updated: [], unchanged: ['EXAMPLE_VALUE'] });
  assert.doesNotMatch(unchanged.stdout, /old-sample|new-sample/);

  const empty = run(JSON.stringify({ EXAMPLE_VALUE: '' }));
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(empty.output.env, { written: [], updated: [], unchanged: ['EXAMPLE_VALUE'] });
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
});

test('an unrepresentable .env value fails setup while post-install still runs', t => {
  const { root, data, run } = fixture(t, { configure: false });
  const file = path.join(root, '.env');
  fs.writeFileSync(file, 'EXAMPLE_VALUE=old-sample\n');
  const result = run(JSON.stringify({ EXAMPLE_VALUE: 'new-sample\nsecond line' }));
  assert.equal(result.status, 1);
  assert.deepEqual(result.output.env, {
    written: [], updated: [], unchanged: [],
    error: { code: 'ENV_VALUE_UNREPRESENTABLE', keys: ['EXAMPLE_VALUE'] },
  });
  assert.equal(result.output.postInstallResult.success, true);
  assert.equal(fs.readFileSync(path.join(data, 'post'), 'utf8'), root);
  assert.equal(fs.readFileSync(file, 'utf8'), 'EXAMPLE_VALUE=old-sample\n');
  assert.doesNotMatch(result.stdout + result.stderr, /old-sample|new-sample|second line/);
});

test('invalid input, missing registration, and active upgrades do not run hooks', t => {
  const { root, data, run } = fixture(t);
  assert.equal(run('[]').status, 1);
  assert.equal(run('{}', 'missing').status, 1);
  for (const [file, phase] of [
    ['sandbox/upgrades/example.json', undefined],
    ['.zylos/upgrade/active.json', 'install'],
  ]) {
    const marker = path.join(root, file);
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, '{}', { mode: 0o600 });
    const result = run('{}');
    assert.equal(result.status, 1);
    assert.equal(result.output.error, 'UPGRADE_IN_PROGRESS');
    assert.equal(result.output.phase, phase);
    fs.unlinkSync(marker);
  }
  assert.deepEqual(fs.readdirSync(data), []);
});

test('pending Core restarts block setup and report restart details in JSON', t => {
  const { root, data, run } = fixture(t);
  const clear = upgradeRestartState(root);
  const setup = () => run('{"EXAMPLE_VALUE":"value"}');
  const result = setup();
  assert.equal(result.status, 1);
  assert.deepEqual(result.output, {
    action: 'setup', component: 'example', success: false, error: 'UPGRADE_IN_PROGRESS',
    message: 'Core upgrade is waiting for 2 session(s) to restart. Retry after it finishes.',
    phase: 'restart', waiting: 2,
  });
  assert.deepEqual(fs.readdirSync(data), []);
  clear();
  assert.equal(setup().status, 0);
  assert.deepEqual(fs.readdirSync(data).sort(), ['configure', 'post']);
});
