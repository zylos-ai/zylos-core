import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';

const CLI = path.join(import.meta.dirname, '..', '..', 'zylos.js');
const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function makeFixture(name, frontmatter) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-add-next-steps-'));
  tmpDirs.push(root);
  const zylosDir = path.join(root, 'zylos-home');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'components.json'), '{}\n', 'utf8');
  const sourceDir = path.join(root, name);
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, 'SKILL.md'),
    `---\nname: ${name}\nversion: 1.0.0\ndescription: next-steps fixture\n${frontmatter}---\n\n# Fixture\n`,
    'utf8'
  );
  return { root, zylosDir, target: `./${name}` };
}

function runAddJson({ root, zylosDir, target }, expectedStatus = 0) {
  const result = spawnSync(process.execPath, ['--import', new URL('./helpers/mock-sandbox-probe.js', import.meta.url).href, CLI, 'add', target, '--json'], {
    cwd: root,
    env: { ...process.env, ZYLOS_DIR: zylosDir },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, expectedStatus, `add failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

describe('zylos add next-steps', () => {
  // Run only in an isolated environment: the real `zylos add --json` installs
  // into a temporary ZYLOS_DIR, and the fixture declares no npm install,
  // service, hooks, bin links or HTTP routes. Covers the boundary from a
  // SKILL.md `next-steps` to `skill.nextSteps` and the `Next:` line of `reply`,
  // which the install flow hands to the agent. Run it when the add output in
  // cli/commands/add.js or SKILL.md parsing in cli/lib/skill.js changes; it can
  // be skipped otherwise.
  it('reports top-level next-steps in skill.nextSteps and the reply', () => {
    const fixture = makeFixture('top-level-steps', 'next-steps: "Ask the user for the verification token, then pm2 restart zylos-top"\n');
    const output = runAddJson(fixture);

    assert.equal(output.success, true);
    assert.equal(output.skill.nextSteps, 'Ask the user for the verification token, then pm2 restart zylos-top');
    assert.equal(output.reply, 'top-level-steps installed (v1.0.0)\nNext: Ask the user for the verification token, then pm2 restart zylos-top');
  });
  function checkSetupHandoff(required) {
    const frontmatter = required ? ['config:', '  required: [EXAMPLE_VALUE]'] : [];
    const fixture = makeFixture('host-setup', [
      ...frontmatter, 'lifecycle:', '  hooks:', '    configure: configure.mjs', '    post-install: post.mjs', '',
    ].join('\n'));
    for (const hook of ['configure', 'post']) {
      fs.writeFileSync(path.join(fixture.root, fixture.target, hook + '.mjs'),
        `import fs from 'node:fs'; fs.writeFileSync('${hook}.ran', 'yes');`);
    }
    const output = runAddJson(fixture);
    assert.equal(output.awaitingConfiguration, required);
    assert.equal(output.setupRequired, true);
    assert.equal(output.next, 'zylos component setup host-setup');
    assert.equal(output.skill.configureResult, null);
    for (const hook of ['configure', 'post']) {
      assert.equal(fs.existsSync(path.join(output.skillDir, hook + '.ran')), false);
    }
    return output;
  }

  it('hands off required configuration without running setup hooks', () => {
    const output = checkSetupHandoff(true);
    assert.match(output.reply, /stdin JSON to zylos component setup host-setup/);
  });

  it('hands off setup hooks after direct Host JSON install without required configuration', () => {
    checkSetupHandoff(false);
  });
});

// Uses a temporary ZYLOS_DIR and starts no services. Add can write to
// $HOME/.codex/config.toml while syncing runtime hooks. Run this file through
// scripts/run-node-tests.js, which gives each test file its own HOME.
// Covers the JSON and exit status when entry publication fails after commit,
// and entry publication when an installed component is missing its SKILL.md.
// Run for changes to add, registry publication or entry rebuilding. Skip otherwise.
describe('zylos add command entry publication', () => {
  it('exits nonzero and keeps the installation when command entries cannot be written', () => {
    const fixture = makeFixture('entry-failure', 'bin: {fixture-cli: command.sh}\n');
    fs.writeFileSync(path.join(fixture.root, fixture.target, 'command.sh'), '#!/bin/sh\nexit 0\n');
    const bin = path.join(fixture.zylosDir, 'bin');
    fs.writeFileSync(bin, 'user file');
    const output = runAddJson(fixture, 1);
    assert.equal(output.success, false);
    assert.equal(output.code, 'BIN_ENTRY_UPDATE_FAILED');
    assert.equal(output.componentCommitted, true);
    assert.match(output.error, /fixture-cli.*zylos doctor.*next component operation/);
    assert.equal(fs.readFileSync(bin, 'utf8'), 'user file');
    const registry = JSON.parse(fs.readFileSync(path.join(fixture.zylosDir, '.zylos/components.json'), 'utf8'));
    assert.deepEqual(registry['entry-failure'].commandBins, { 'fixture-cli': 'command.sh' });
    assert.ok(fs.existsSync(path.join(output.skillDir, 'command.sh')));
  });

  it('publishes a new component command when an installed skill is missing', () => {
    const fixture = makeFixture('broken-skill', 'bin: {broken-cli: command.sh}\n');
    fs.writeFileSync(path.join(fixture.root, fixture.target, 'command.sh'), '#!/bin/sh\nexit 0\n');
    const installed = runAddJson(fixture);
    assert.equal(installed.success, true);
    assert.equal(fs.lstatSync(path.join(fixture.zylosDir, 'bin/broken-cli')).isFile(), true);
    fs.unlinkSync(path.join(installed.skillDir, 'SKILL.md'));

    const next = { ...fixture, target: './healthy-skill' };
    const source = path.join(next.root, next.target);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'SKILL.md'),
      '---\nname: healthy-skill\nversion: 1.0.0\ndescription: regression fixture\nbin: {healthy-cli: command.sh}\n---\n');
    fs.writeFileSync(path.join(source, 'command.sh'), '#!/bin/sh\nexit 0\n');

    const output = runAddJson(next);
    assert.equal(output.success, true);
    const entry = path.join(next.zylosDir, 'bin/healthy-cli');
    assert.match(fs.readFileSync(entry, 'utf8'), /--declared healthy-skill -- healthy-cli/);
  });
});

it('creates declared schedules after approved installation and not during preview', async () => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const fixture = makeFixture('scheduled-skill', [
    'bin:', '  scheduled-rollup: run.sh', 'schedules:', '  - id: daily',
    '    every: 1h', '    run: scheduled-rollup', '',
  ].join('\n'));
  fs.writeFileSync(path.join(fixture.root, fixture.target, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const add = (...args) => {
    const response = spawnSync(process.execPath, ['--import',
      new URL('./helpers/mock-sandbox-probe.js', import.meta.url).href, CLI,
      'add', fixture.target, '--json', ...args], {
      cwd: fixture.root, env: { ...process.env, ZYLOS_DIR: fixture.zylosDir }, encoding: 'utf8', timeout: 8000,
    });
    assert.equal(response.status, 0, response.stderr || response.stdout);
    return JSON.parse(response.stdout);
  };
  const preview = add('--check');
  assert.equal(preview.schedules[0].id, 'daily');
  assert.equal(withScheduleDatabase(fixture.zylosDir, db => db), null);
  assert.equal(add('--approve', preview.approvalDigest).success, true);
  const owned = withScheduleDatabase(fixture.zylosDir, db => db.prepare(
    'SELECT owner_component, owner_schedule_id, command FROM tasks',
  ).all());
  assert.deepEqual(owned, [{
    owner_component: 'scheduled-skill', owner_schedule_id: 'daily',
    command: 'zylos component schedule-run scheduled-skill daily',
  }]);
});
