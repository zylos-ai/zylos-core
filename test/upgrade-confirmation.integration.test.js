import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { generateManifest, saveManifest } from '../cli/lib/manifest.js';

async function runChild(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', failure;
  const stop = error => {
    failure ??= error;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
  };
  const timer = setTimeout(() => stop(new Error('Upgrade fixture timed out')), 15000);
  try {
    for (const [stream, append] of [[child.stdout, s => { stdout += s; }], [child.stderr, s => { stderr += s; }]]) {
      stream.on('data', chunk => {
        if (failure) return;
        append(chunk.toString());
        if (stdout.length + stderr.length > 128 * 1024) stop(new Error('Upgrade fixture output limit exceeded'));
      });
    }
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(error); });
    child.stdin.end(options.input ?? '');
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (failure) throw failure;
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

// Boundary: real upgrade command dispatch, confirmation and prompt. Native module
// mocks replace remote checks/downloads/installers; no service, tmux or DB starts.
// Run when upgrade admission or prompt behavior changes; skip unrelated changes.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['home', 'tmp', 'deployment/.zylos', 'deployment/.claude/skills/sample', 'target/cli/lib']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'deployment/.zylos/components.json'), JSON.stringify({ sample: { version: '1.0.0', repo: 'fixture/component' } }));
  fs.writeFileSync(path.join(root, 'deployment/.claude/skills/sample/SKILL.md'), '---\nname: sample\nversion: 1.0.0\n---\n');
  fs.writeFileSync(path.join(root, 'target/package.json'), '{"type":"module","version":"1.0.1"}');
  fs.writeFileSync(path.join(root, 'target/cli/lib/upgrade-entry.js'),
    'import fs from "node:fs"; import path from "node:path"; fs.appendFileSync(path.join(process.env.UPGRADE_CONFIRMATION_ROOT, "calls"), "upgrade\\n");\n');
  const env = { ...process.env, HOME: path.join(root, 'home'), ZYLOS_DIR: path.join(root, 'deployment'),
    PM2_HOME: path.join(root, 'home/.pm2'), TMPDIR: path.join(root, 'tmp'), TMUX_TMPDIR: path.join(root, 'tmp'),
    UPGRADE_CONFIRMATION_ROOT: root, UPGRADE_MIGRATIONS: '0' };
  for (const name of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR', 'TMUX_TMPDIR']) {
    assert.ok(env[name].startsWith(root + path.sep));
  }
  t.diagnostic(JSON.stringify({ root, HOME: env.HOME, ZYLOS_DIR: env.ZYLOS_DIR, PM2_HOME: env.PM2_HOME,
    TMPDIR: env.TMPDIR, TMUX_TMPDIR: env.TMUX_TMPDIR, services: false, databases: false }));
  const calls = () => fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8') : '';
  async function run(args, { tty = false, migrations = false, downloadFails = false } = {}) {
    const argv = ['--experimental-test-module-mocks', path.resolve('test/helpers/run-upgrade-confirmation.js'), ...args];
    const options = { env: { ...env, UPGRADE_MIGRATIONS: migrations ? '1' : '0', UPGRADE_DOWNLOAD_FAIL: downloadFails ? '1' : '0' },
      encoding: 'utf8', timeout: 15000, maxBuffer: 128 * 1024 };
    const result = tty
      ? await runChild('script', ['-qec', [process.execPath, ...argv].map(s => "'" + s.replaceAll("'", "'\\''") + "'").join(' '), '/dev/null'], { ...options, input: 'n\n' })
      : await runChild(process.execPath, argv, options);
    t.diagnostic(`args=${JSON.stringify(args)} tty=${tty} exit=${result.status} calls=${JSON.stringify(calls())}`);
    return result;
  }
  return { run, calls, env };
}

test('Host check omits approval metadata when a release update cannot be downloaded', async t => {
  const f = fixture(t);
  const result = await f.run(['sample', '--check', '--json'], { downloadFails: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().includes('download\n'));
  const output = JSON.parse(result.stdout);
  assert.equal(output.hasUpdate, true);
  for (const key of ['items', 'approvalRequired', 'approvalDigest']) assert.equal(Object.hasOwn(output, key), false);
});

test('Host branch check reports download failure without update or approval metadata', async t => {
  const f = fixture(t);
  const result = await f.run(['sample', '--check', '--json', '--branch', 'fixture'], { downloadFails: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().includes('download\n'));
  const output = JSON.parse(result.stdout);
  assert.equal(output.success, false);
  assert.equal(output.error, 'download_failed');
  for (const key of ['hasUpdate', 'items', 'approvalRequired', 'approvalDigest']) {
    assert.equal(Object.hasOwn(output, key), false);
  }
});

// These two names come from the package containing the CLI under test.
const sharedSkill = 'activity-monitor';
const installedOnly = 'comm-bridge';
const targetOnly = 'fixture-new-core-skill';
const expectedCoreSkills = [sharedSkill, installedOnly, targetOnly];

function selfPreviewFixture(t, { targetSkills = true } = {}) {
  const f = fixture(t);
  for (const name of [...expectedCoreSkills, 'fixture-retired-skill', 'sample']) {
    const dir = path.join(f.env.ZYLOS_DIR, '.claude', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'local.md');
    fs.writeFileSync(file, 'original\n');
    saveManifest(dir, generateManifest(dir));
    fs.writeFileSync(file, 'edited\n');
  }
  if (targetSkills) {
    for (const name of [sharedSkill, targetOnly]) {
      fs.mkdirSync(path.join(f.env.UPGRADE_CONFIRMATION_ROOT, 'target', 'skills', name), { recursive: true });
    }
  }
  return f;
}

function modificationLines(text) {
  return stripVTControlCharacters(text).split(/\r?\n/)
    .map(line => line.trim()).filter(line => /^[MA] /.test(line)).sort();
}

function assertSelfCheck(result, skills) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { localChanges, reply } = JSON.parse(result.stdout);
  assert.deepEqual(
    localChanges?.slice().sort((a, b) => a.skill.localeCompare(b.skill)),
    skills.map(skill => ({ skill, modified: ['local.md'], added: [] })),
    'JSON localChanges must list each expected Core skill once',
  );
  assert.match(reply, /Local skill modifications:/);
  assert.deepEqual(modificationLines(reply), skills.map(skill => `M ${skill}/local.md`), 'C4 reply modification lines');
}

// These four cases cover the local modification lists in Core self-upgrade
// previews: localChanges and reply in --self --check --json, and the list
// shown before interactive confirmation. Run them for changes to
// detectCoreSkillChanges, either call site, or declared in upgrade-protection.js.
// Skip them for changes unrelated to these preview paths.
test('Core check lists only declared Core skill changes in JSON and the C4 reply', async t => {
  const f = selfPreviewFixture(t);
  assertSelfCheck(await f.run(['--self', '--check', '--json']), expectedCoreSkills);
});

test('interactive Core upgrade lists declared Core skill changes before confirmation', async t => {
  const f = selfPreviewFixture(t);
  const result = await f.run(['--self'], { tty: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Local modifications:/);
  assert.deepEqual(
    modificationLines(result.stdout),
    expectedCoreSkills.map(skill => `M ${skill}/local.md`),
    'terminal modification lines',
  );
  assert.match(result.stdout, /Proceed with zylos-core upgrade\?/);
  assert.match(result.stdout, /Upgrade cancelled\./);
  assert.equal(f.calls(), 'download\ncleanup\n');
});

for (const downloadFails of [true, false]) {
  const scenario = downloadFails ? 'download fails' : 'download has no skills directory';
  test(`Core check lists installed Core skill changes when the ${scenario}`, async t => {
    const f = selfPreviewFixture(t, { targetSkills: downloadFails });
    const result = await f.run(['--self', '--check', '--json'], { downloadFails });
    assertSelfCheck(result, [sharedSkill, installedOnly]);
    assert.match(f.calls(), /^download\n/);
  });
}

for (const target of ['--self', 'sample', '--all']) {
  for (const json of [false, true]) {
    test(`${target} refuses non-interactive upgrade ${json ? 'JSON' : 'text'} before download`, async t => {
      const f = fixture(t);
      const result = await f.run([target, ...(json ? ['--json'] : [])]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.equal(f.calls(), '');
      if (json) {
        const output = JSON.parse(result.stdout);
        assert.equal(output.success, false);
        assert.equal(output.error, 'confirmation_required');
        assert.equal(output.requiresConfirmation, true);
        assert.match(output.message, /--yes/);
      } else assert.match(result.stderr, /--yes/);
    });
  }
}
