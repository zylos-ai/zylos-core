// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
// The fixture rewrites its Git URL to a temporary bare repository for real Git
// transport. No live Zylos instance, Git server or SSH configuration is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const cli = path.resolve(import.meta.dirname, '../cli/zylos.js');
const name = 'demo';
const url = 'https://gitlab.example.test/group/zylos-demo.git';
const payload = 'top\nline 2\nline 3\nline 4\nline 5\nline 6\nbottom\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zgit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const zylosDir = path.join(root, 'zylos');
  const config = path.join(zylosDir, '.zylos');
  const pm2Home = path.join(root, 'pm2');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare.git');
  for (const dir of [home, config, pm2Home, bin, tmp, repo]) fs.mkdirSync(dir, { recursive: true });

  const recordFile = path.join(config, 'components.json');
  fs.writeFileSync(recordFile, '{}');
  fs.writeFileSync(path.join(bin, 'pm2'), '#!/bin/sh\n[ "$1" = jlist ] && { echo "[]"; exit 0; }\nexit 97\n', { mode: 0o755 });
  for (const tool of ['curl', 'gh', 'npm', 'tmux']) {
    fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  }

  const env = {
    HOME: home, ZYLOS_DIR: zylosDir, PM2_HOME: pm2Home, TMPDIR: tmp, TMUX_TMPDIR: tmp, TZ: 'Asia/Singapore',
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
    ZYLOS_UPSTREAM_CONFIG: 'https://offline.example.test/profile.json',
  };
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR', 'TMUX_TMPDIR']) {
    assert.ok(fs.realpathSync(env[key]).startsWith(fs.realpathSync(root) + path.sep));
  }
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, env, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-q', '-b', 'main');
  git('init', '-q', '--bare', bare);
  git('config', '--global', 'url.' + pathToFileURL(bare).href + '.insteadOf', url);

  function publish(version, contents = payload, tag = true) {
    fs.writeFileSync(path.join(repo, 'SKILL.md'), '---\nname: ' + name + '\nversion: ' + version + '\n---\n');
    fs.writeFileSync(path.join(repo, 'payload.txt'), contents);
    git('add', '-A');
    git('commit', '-qm', version);
    if (tag) git('tag', 'v' + version);
    git('push', '-q', '--tags', bare, 'main');
    return git('rev-parse', 'HEAD');
  }

  function run(args, status = 0, extraEnv = {}) {
    const result = spawnSync(process.execPath, ['--import', new URL('../cli/lib/__tests__/helpers/mock-sandbox-probe.js', import.meta.url).href, cli, ...args], {
      cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 80000, killSignal: 'SIGKILL',
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, status, args.join(' ') + '\n' + result.stdout + '\n' + result.stderr);
    return JSON.parse(result.stdout);
  }

  const installed = path.join(zylosDir, '.claude', 'skills', name);
  const readRecord = () => JSON.parse(fs.readFileSync(recordFile, 'utf8'))[name];
  return { publish, run, repo, installed, readRecord };
}

// Boundary: Git tags drive component installation, upgrade and durable source
// provenance. Run for acquisition, upgrade merge or records; skip for unrelated services.
test('installs and upgrades a Git release while preserving local edits and provenance', t => {
  const f = fixture(t);
  f.publish('1.0.0');
  const initial = f.publish('1.1.0');
  f.publish('1.2.0-beta.1');
  assert.equal(f.run(['add', url, '--yes', '--json']).success, true);
  assert.deepEqual(f.readRecord().source, { type: 'git', url, ref: 'v1.1.0', refType: 'tag', commit: initial });
  assert.equal(fs.existsSync(path.join(f.installed, '.git')), false);

  const installedPayload = path.join(f.installed, 'payload.txt');
  fs.writeFileSync(installedPayload, payload.replace('top', 'local edit'));
  const next = f.publish('1.2.0', payload.replace('bottom', 'release edit'));
  const preview = f.run(['upgrade', url, '--check', '--json', '--skip-eval']);
  assert.equal(preview.latest, '1.2.0');
  assert.equal(preview.hasUpdate, true);
  const upgrade = f.run(['upgrade', name, '--yes', '--json', '--skip-eval']);
  assert.equal(upgrade.success, true);
  assert.equal(upgrade.to, '1.2.0');
  assert.equal(fs.readFileSync(installedPayload, 'utf8'), payload.replace('top', 'local edit').replace('bottom', 'release edit'));
  assert.deepEqual(f.readRecord().source, { type: 'git', url, ref: 'v1.2.0', refType: 'tag', commit: next });
});

// Boundary: branch access is explicit for Git repositories without release tags.
// Run for Git release selection or batch classification; skip for unrelated services.
test('skips a Git component without release tags during batch upgrade', t => {
  const f = fixture(t);
  const commit = f.publish('1.0.0', payload, false);
  const refused = f.run(['add', url, '--yes', '--json'], 1);
  assert.equal(refused.error, 'no_release');
  assert.equal(f.run(['add', url, '--branch', 'main', '--yes', '--json']).success, true);
  const batch = f.run(['upgrade', '--all', '--yes', '--json', '--skip-eval']);
  assert.equal(batch.components[0].status, 'skipped');
  assert.deepEqual(f.readRecord().source, { type: 'git', url, ref: 'main', refType: 'branch', commit });
});

test('preserves relative symbolic links when installing a Git component', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.repo, 'links'));
  fs.symlinkSync('../payload.txt', path.join(f.repo, 'links', 'payload.txt'));
  f.publish('1.0.0');

  assert.equal(f.run(['add', url, '--yes', '--json']).success, true);
  const installedLink = path.join(f.installed, 'links', 'payload.txt');
  assert.equal(fs.readlinkSync(installedLink), '../payload.txt');
  assert.equal(fs.readFileSync(installedLink, 'utf8'), payload);
});

// Boundary: Git branch checks compare installed and downloaded commits even
// when the version matches and fail when the requested branch is unavailable.
// Run for changes to handleCheckOnly, branch downloads, or upgrade version discovery. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
test('checks Git branch commits without requiring a version change', t => {
  const f = fixture(t);
  const current = f.publish('1.0.0', payload, false);
  assert.equal(f.run(['add', url, '--branch', 'main', '--yes', '--json']).success, true);
  const latest = f.publish('1.0.0', 'new branch payload\n', false);

  const args = ['upgrade', name, '--check', '--skip-eval', '--json', '--branch'];
  const preview = f.run([...args, 'main']);
  assert.equal(preview.current, '1.0.0');
  assert.equal(preview.latest, '1.0.0');
  assert.equal(preview.hasUpdate, true);
  assert.equal(preview.currentCommit, current);
  assert.equal(preview.latestCommit, latest);

  const missing = f.run([...args, 'missing'], 1);
  assert.equal(missing.success, false);
  assert.equal(missing.error, 'download_failed');
});
