// What components.json records as a component's source after `zylos add` and `zylos upgrade`.
//
// Coverage: the real CLI (`cli/zylos.js add|upgrade`) installing and upgrading a component from a fake GitHub. A
// stub `curl` serves the tag list and archives made with real `git archive` from a throwaway repository, so the
// commit ids the record must name are real ones. Run it when the download, install or upgrade code changes, or the
// record written to components.json does; it can be skipped for changes that touch none of cli/commands/add.js,
// cli/commands/component.js (upgrade), cli/lib/download.js, cli/lib/upgrade.js or cli/lib/components.js.
// AI-mode installs (no SKILL.md) are covered too: they only write the record and print the setup task, so no agent
// starts. It reaches no network and no live install: every run gets its own HOME,
// ZYLOS_DIR, PM2_HOME and TMPDIR under a fresh temporary directory, PATH starts with stubs for curl, gh, pm2, npm
// and tmux, and the whole directory is removed after each test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { after, afterEach, before, describe, it } from 'node:test';

const CLI = path.join(import.meta.dirname, '..', 'cli', 'zylos.js');
const NAME = 'src-record';
const REPO = `example/zylos-${NAME}`;
const CLI_TIMEOUT_MS = 60000;
const BRANCH_PERMISSION = 'sandbox:\n  domains: [fixture.example.test]\n';

let upstream;
const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function skillMd(version, extra = '') {
  return `---\nname: ${NAME}\nversion: ${version}\ndescription: Source record E2E fixture\n${extra}---\n\n# Fixture\n`;
}

// A throwaway repository with release tags, a feature branch and a main branch that has moved past the releases.
// Every ref gets a GitHub-style archive made by `git archive`, which names its commit in the pax header.
function buildUpstream() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-source-record-upstream-'));
  const repo = path.join(root, 'repo');
  const archives = path.join(root, 'archives');
  fs.mkdirSync(repo);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const commit = (version, files = {}, skill = skillMd(version)) => {
    fs.writeFileSync(path.join(repo, 'SKILL.md'), skill);
    fs.writeFileSync(path.join(repo, 'payload.txt'), `payload ${version}\n`);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), content);
    git('add', '-A');
    git('commit', '-q', '-m', version);
  };

  git('init', '-q', '-b', 'main');
  commit('1.0.0');
  git('tag', 'v1.0.0');
  commit('2.0.0');
  git('tag', 'v2.0.0');
  git('checkout', '-q', '-b', 'feat/x');
  commit('2.0.1');
  git('checkout', '-q', '-b', 'same-version-start', 'v2.0.0');
  commit('2.0.0', { 'payload.txt': 'first branch payload\n' }, skillMd('2.0.0', BRANCH_PERMISSION));
  git('checkout', '-q', '-b', 'same-version');
  commit('2.0.0', { 'payload.txt': 'new branch payload\n' }, skillMd('2.0.0', BRANCH_PERMISSION));
  git('checkout', '-q', 'main');
  commit('2.1.0-beta.1');
  git('tag', 'v2.1.0-beta.1');
  commit('2.2.0');
  git('checkout', '-q', '-b', 'release-2.3', 'v2.0.0');
  commit('2.3.0');
  git('tag', 'v2.3.0');
  // A release that cannot install: npm (stubbed) fails, so the upgrade rolls back.
  git('checkout', '-q', '-b', 'release-3', 'v2.0.0');
  commit('3.0.0', { 'package.json': `${JSON.stringify({ name: NAME, version: '3.0.0' })}\n` });
  git('tag', 'v3.0.0');
  // An AI-mode component: no SKILL.md, so `zylos add` writes the record and hands setup to the agent.
  git('checkout', '-q', '-b', 'ai-mode', 'v2.0.0');
  fs.rmSync(path.join(repo, 'SKILL.md'));
  fs.writeFileSync(path.join(repo, 'README.md'), '# AI-mode fixture\n');
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({ name: NAME, version: '4.0.0' })}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', '4.0.0');
  git('tag', 'v4.0.0');
  git('checkout', '-q', 'main');

  const refs = {
    tags: ['v1.0.0', 'v2.0.0', 'v2.1.0-beta.1', 'v2.3.0', 'v3.0.0', 'v4.0.0'],
    heads: ['main', 'feat/x', 'ai-mode', 'same-version-start', 'same-version'],
  };
  const commits = {};
  for (const [kind, names] of Object.entries(refs)) {
    for (const name of names) {
      const file = path.join(archives, kind, `${name}.tar.gz`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      git('archive', '--format=tar.gz', `--prefix=zylos-${NAME}-${name.replace(/^v/, '').replace('/', '-')}/`, '-o', file, name);
      commits[name] = git('rev-parse', `${name}^{commit}`);
    }
  }
  // Archiving a tree instead of a commit gives the same files without a pax commit header.
  git('archive', '--format=tar.gz', '--prefix=zylos-src-record-no-commit/',
    '-o', path.join(archives, 'heads', 'no-commit.tar.gz'), 'same-version^{tree}');
  return { root, archives, commits };
}

before(() => { upstream = buildUpstream(); });
after(() => { if (upstream) fs.rmSync(upstream.root, { recursive: true, force: true }); });

function makeHost() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-source-record-e2e-'));
  tmpDirs.push(root);
  const home = path.join(root, 'home');
  const zylosDir = path.join(home, 'zylos');
  const bin = path.join(root, 'bin');
  const pm2Home = path.join(root, 'pm2');
  const tmp = path.join(root, 'tmp');
  const curlLog = path.join(root, 'curl.log');
  for (const dir of [path.join(zylosDir, '.zylos'), bin, pm2Home, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'components.json'), '{}\n');

  // GitHub: tag list, raw main SKILL.md and fixture archives; anything else is a 404.
  fs.writeFileSync(path.join(bin, 'curl.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const url = new URL(args.at(-1));
fs.appendFileSync(process.env.FAKE_CURL_LOG, url.href + '\\n');
const output = args.indexOf('-o') === -1 ? null : args[args.indexOf('-o') + 1];
const prefix = '/' + process.env.FAKE_REPO;
const hi = args.indexOf('-D');
const responseStatus = status => {
  if (hi >= 0) fs.writeFileSync(args[hi + 1], 'HTTP/1.1 ' + status + ' Fixture\\r\\n\\r\\n');
};
if (process.env.FAKE_GITHUB_ERROR && (url.pathname.includes(prefix + '/'))) {
  const status = url.pathname.endsWith('/tags') ? process.env.FAKE_GITHUB_ERROR : '404';
  responseStatus(status);
  process.stderr.write('curl: (22) The requested URL returned error: ' + status);
  process.exit(22);
}
if (url.pathname === '/repos' + prefix + '/tags') {
  responseStatus(200);
  const page = Number(url.searchParams.get('page') || 1);
  const tags = page === 1 ? process.env.FAKE_TAGS.split(',').filter(Boolean).map(name => ({ name })) : [];
  process.stdout.write(JSON.stringify(tags));
  process.exit(0);
}
if (url.pathname === prefix + '/main/SKILL.md') {
  responseStatus(200);
  process.stdout.write(process.env.FAKE_MAIN_SKILL);
  process.exit(0);
}
const archive = url.pathname.startsWith(prefix + '/archive/refs/') && url.pathname.endsWith('.tar.gz')
  ? url.pathname.slice((prefix + '/archive/refs/').length, -'.tar.gz'.length).split('/').map(decodeURIComponent).join('/')
  : null;
const file = archive && path.join(process.env.FAKE_ARCHIVES, archive + '.tar.gz');
if (file && output && !process.env.FAKE_MISSING.split(',').includes(archive) && fs.existsSync(file)) {
  responseStatus(200);
  fs.copyFileSync(file, output);
  process.exit(0);
}
responseStatus(404);
process.stderr.write('curl: (22) The requested URL returned error: 404\\n');
process.exit(22);
`);
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/curl.mjs" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pm2'), '#!/bin/sh\n[ "$1" = jlist ] && { echo "[]"; exit 0; }\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho "npm stub refuses" >&2\nexit 97\n', { mode: 0o755 });
  for (const tool of ['gh', 'tmux']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const env = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: home,
    ZYLOS_DIR: zylosDir,
    PM2_HOME: pm2Home,
    TMPDIR: tmp,
    TMUX_TMPDIR: tmp,
    TZ: 'Asia/Singapore',
    GITHUB_TOKEN: '',
    GH_TOKEN: '',
    FAKE_REPO: REPO,
    FAKE_ARCHIVES: upstream.archives,
    FAKE_CURL_LOG: curlLog,
    FAKE_TAGS: '',
    FAKE_MAIN_SKILL: skillMd('2.2.0'),
    FAKE_MISSING: '',
  };
  // Read back what the CLI will be given: every place it may write is inside this fresh directory.
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR', 'TMUX_TMPDIR']) {
    assert.ok(env[key].startsWith(root + path.sep), `${key} must be inside the test directory: ${env[key]}`);
  }

  const run = (args, { tags = [], missing = [], extraEnv = {} } = {}) => {
    const result = spawnSync(process.execPath, ['--import', new URL('../cli/lib/__tests__/helpers/mock-sandbox-probe.js', import.meta.url).href, CLI, ...args], {
      cwd: root,
      env: { ...env, FAKE_TAGS: tags.join(','), FAKE_MISSING: missing.join(','), ...extraEnv },
      encoding: 'utf8',
      timeout: CLI_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    assert.equal(result.error, undefined, `zylos ${args.join(' ')} did not finish: ${result.error?.message}`);
    return result;
  };
  const ok = (args, options) => {
    const result = run(args, options);
    assert.equal(result.status, 0, `zylos ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    return result;
  };
  const record = () => JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos', 'components.json'), 'utf8'))[NAME];
  const writeRecord = (entry) => {
    const file = path.join(zylosDir, '.zylos', 'components.json');
    const components = JSON.parse(fs.readFileSync(file, 'utf8'));
    components[NAME] = entry;
    fs.writeFileSync(file, `${JSON.stringify(components, null, 2)}\n`);
  };
  const installed = (file) => fs.readFileSync(path.join(zylosDir, '.claude', 'skills', NAME, file), 'utf8');
  const fetched = () => (fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8') : '');
  return { root, zylosDir, run, ok, record, writeRecord, installed, fetched };
}

const githubSource = (ref, refType, commit) => ({ type: 'github-release', repo: REPO, ref, refType, commit });

describe('components.json records where the installed code came from', () => {
  it('a release install and each later upgrade record the tag and commit actually installed', () => {
    const host = makeHost();
    host.ok(['add', `${REPO}@1.0.0`, '--json'], { tags: ['v1.0.0'] });
    const first = host.record();
    assert.equal(first.version, '1.0.0');
    assert.deepEqual(first.source, githubSource('v1.0.0', 'tag', upstream.commits['v1.0.0']));

    host.ok(['upgrade', NAME, '--yes', '--json'], { tags: ['v2.0.0', 'v1.0.0'] });
    const upgraded = host.record();
    assert.equal(upgraded.version, '2.0.0');
    assert.equal(host.installed('payload.txt'), 'payload 2.0.0\n');
    assert.deepEqual(upgraded.source, githubSource('v2.0.0', 'tag', upstream.commits['v2.0.0']));
    assert.equal(upgraded.installedAt, first.installedAt, 'the first install time stays the only record of the first install');

    host.ok(['upgrade', NAME, '--beta', '--yes', '--json'], { tags: ['v2.1.0-beta.1', 'v2.0.0', 'v1.0.0'] });
    assert.deepEqual(host.record().source, githubSource('v2.1.0-beta.1', 'tag', upstream.commits['v2.1.0-beta.1']));
  });

  it('a failed upgrade that rolls back leaves the record of the code still installed', () => {
    const host = makeHost();
    host.ok(['add', `${REPO}@2.0.0`, '--json'], { tags: ['v2.0.0'] });
    const before = host.record();

    const result = host.run(['upgrade', NAME, '--yes', '--json'], { tags: ['v3.0.0', 'v2.0.0'] });
    assert.notEqual(result.status, 0, `the upgrade must fail\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout, /npm stub refuses/);
    assert.equal(host.installed('payload.txt'), 'payload 2.0.0\n', 'the upgrade was rolled back');
    assert.deepEqual(host.record(), before);
  });

  it('a record written before commits were recorded still upgrades and gains the commit', () => {
    const host = makeHost();
    host.ok(['add', `${REPO}@1.0.0`, '--json'], { tags: ['v1.0.0'] });
    const { source, ...rest } = host.record();
    host.writeRecord({ ...rest, source: { type: 'github-release', repo: REPO, ref: '1.0.0', refType: 'tag' } });

    const check = JSON.parse(host.ok(['upgrade', NAME, '--check', '--json'], { tags: ['v2.0.0', 'v1.0.0'] }).stdout);
    assert.equal(check.current, '1.0.0');
    assert.equal(check.latest, '2.0.0');

    host.ok(['upgrade', NAME, '--yes', '--json'], { tags: ['v2.0.0', 'v1.0.0'] });
    assert.deepEqual(host.record().source, githubSource('v2.0.0', 'tag', upstream.commits['v2.0.0']));
  });

});

// Boundary: GitHub branch checks compare installed and downloaded commits when
// versions match and only prompt for approval when an update is available.
// Run for changes to handleCheckOnly, branch downloads, or upgrade version discovery. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('compares GitHub branch commits even when SKILL.md has the same version', () => {
  const host = makeHost();
  host.ok(['add', REPO, '--branch', 'same-version-start', '--yes', '--json']);
  const installedSkill = path.join(host.zylosDir, '.claude', 'skills', NAME, 'SKILL.md');
  fs.writeFileSync(installedSkill, skillMd('2.0.0'));

  const args = ['upgrade', NAME, '--check', '--skip-eval', '--branch'];
  const options = { tags: ['v2.0.0'] };
  const preview = branch => JSON.parse(host.ok([...args, branch, '--json'], options).stdout);
  const next = preview('same-version');
  const currentCommit = upstream.commits['same-version-start'];
  const latestCommit = upstream.commits['same-version'];
  assert.equal(next.current, '2.0.0');
  assert.equal(next.latest, '2.0.0');
  assert.equal(next.currentCommit, currentCommit);
  assert.equal(next.latestCommit, latestCommit);
  assert.equal(next.hasUpdate, true);
  const from = `2.0.0 (${currentCommit.slice(0, 7)})`;
  const to = `2.0.0 (${latestCommit.slice(0, 7)})`;
  assert.ok(next.reply.includes(`${from} -> ${to}`));
  assert.ok(host.ok([...args, 'same-version'], options).stdout.includes(`${from} → ${to}`));

  // Both downloads declare the locally removed permission. Only an available
  // update should ask for approval.
  assert.ok(next.items.some(item => item.id === 'domain:fixture.example.test'));
  assert.match(next.reply, /--approve/);
  const same = preview('same-version-start');
  assert.ok(same.items.some(item => item.id === 'domain:fixture.example.test'));
  assert.equal(same.hasUpdate, false);
  assert.doesNotMatch(same.reply, /--approve/);

  // Simulate a local version edit so the version and commit comparisons disagree.
  fs.writeFileSync(installedSkill, skillMd('2.0.1'));
  const different = preview('same-version-start');
  assert.equal(different.current, '2.0.1');
  assert.equal(different.latest, '2.0.0');
  assert.equal(different.currentCommit, different.latestCommit);
  assert.equal(different.hasUpdate, true);
});

// Boundary: GitHub branch checks handle unknown commits and use the downloaded
// branch when release lookup fails.
// Run for changes to handleCheckOnly, branch downloads, or upgrade version discovery. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('explains unrecorded or unavailable commits and recovers from a failed release lookup', () => {
  const host = makeHost();
  host.ok(['add', REPO, '--branch', 'same-version', '--yes', '--json']);
  const args = ['upgrade', NAME, '--check', '--skip-eval', '--json', '--branch'];
  const record = host.record();

  const withoutArchiveCommit = JSON.parse(host.ok([...args, 'no-commit'], { tags: ['v2.0.0'] }).stdout);
  assert.equal(withoutArchiveCommit.currentCommit, upstream.commits['same-version']);
  assert.equal(withoutArchiveCommit.latestCommit, null);
  assert.equal(withoutArchiveCommit.hasUpdate, true);
  assert.match(withoutArchiveCommit.reply, /Cannot confirm whether the installed and branch commits match/);

  const { commit, ...source } = record.source;
  host.writeRecord({ ...record, source });
  const withoutInstalledCommit = JSON.parse(host.ok([...args, 'same-version'], { tags: ['v2.0.0'] }).stdout);
  assert.equal(withoutInstalledCommit.currentCommit, null);
  assert.equal(withoutInstalledCommit.latestCommit, upstream.commits['same-version']);
  assert.equal(withoutInstalledCommit.hasUpdate, true);
  assert.match(withoutInstalledCommit.reply, /Cannot confirm whether the installed and branch commits match/);

  // An empty release tag list makes the release check fail while leaving the branch archive reachable.
  const branchOnly = JSON.parse(host.ok([...args, 'same-version']).stdout);
  assert.equal(branchOnly.success, true);
  assert.equal(branchOnly.current, '2.0.0');
  assert.equal(branchOnly.latest, '2.0.0');
  assert.equal(Object.hasOwn(branchOnly, 'error'), false);
  assert.equal(Object.hasOwn(branchOnly, 'message'), false);
});

// Boundary: GitHub branch checks report failures without an update verdict when
// the branch download fails or no repository is configured.
// Run for changes to handleCheckOnly, branch downloads, or upgrade version discovery. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('reports the branch download failure after a successful GitHub release lookup', () => {
  const host = makeHost();
  host.ok(['add', REPO + '@1.0.0', '--json']);
  const args = ['upgrade', NAME, '--check', '--skip-eval', '--branch', 'missing'];
  const options = { tags: ['v2.0.0'] };
  const result = JSON.parse(host.ok([...args, '--json'], options).stdout);
  assert.equal(result.success, false);
  assert.equal(result.error, 'download_failed');
  assert.equal(Object.hasOwn(result, 'hasUpdate'), false);
  assert.equal(Object.hasOwn(result, 'latest'), false);
  const diagnostic = /Cannot download branch missing: .*404.*Cannot determine whether an update is available/s;
  assert.match(result.reply, diagnostic);
  assert.match(host.ok(args, options).stderr, diagnostic);

  const { repo, source, ...record } = host.record();
  host.writeRecord(record);
  const noRepo = JSON.parse(host.ok([...args, '--json'], options).stdout);
  assert.equal(noRepo.success, false);
  assert.equal(Object.hasOwn(noRepo, 'hasUpdate'), false);
  assert.equal(Object.hasOwn(noRepo, 'latest'), false);
  assert.match(noRepo.reply, /Cannot download branch missing: No repo configured for component/);
});

// Boundary: GitHub upgrade candidates come from release tags in both single and
// batch checks. Run when upgrade version discovery changes. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('skips a beta-only repository when checking for stable component upgrades', () => {
  const host = makeHost();
  host.ok(['add', REPO + '@1.0.0', '--json']);
  const options = { tags: ['v2.1.0-beta.1'] };

  const single = host.run(['upgrade', NAME, '--check', '--json'], options);
  assert.equal(single.status, 1);
  assert.equal(JSON.parse(single.stdout).error, 'remote_version_failed');

  const batch = host.ok(['upgrade', '--all', '--check', '--json'], options);
  assert.equal(JSON.parse(batch.stdout).components[0].status, 'skipped');
});

// Boundary: a missing release archive must leave the installed component and
// its record intact. Run when upgrade acquisition changes. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('preserves the installation when the selected release archive is unavailable', () => {
  const host = makeHost();
  host.ok(['add', REPO + '@1.0.0', '--json']);
  const record = host.record();
  const payload = host.installed('payload.txt');

  const result = host.run(['upgrade', NAME, '--yes', '--skip-eval', '--json'], {
    tags: ['v2.0.0'],
    missing: ['tags/v2.0.0'],
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).success, false);
  assert.equal(host.installed('payload.txt'), payload);
  assert.deepEqual(host.record(), record);
});

// Boundary: GitHub diagnostics, advice scope and exit status through the real
// component commands and Core self-check. Run for changes to those contracts,
// GitHub transport or routing precedence. Skip for unrelated services.
// Run as a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR, private tmux socket and test database, and TZ=Asia/Singapore.
it('GitHub diagnostics preserve command exit status and scope installation advice to components', () => {
  const host = makeHost();
  host.ok(['add', `${REPO}@1.0.0`, '--json']);
  const profile = path.join(host.root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    schemaVersion: 1, revision: 'fixture', providers: { github: {
      apiBase: 'https://mirror.example.test/', rawBase: 'https://mirror.example.test/',
      downloadBase: 'https://mirror.example.test/',
    } },
  }));
  const installedComponents = path.join(host.zylosDir, '.zylos');
  fs.writeFileSync(path.join(installedComponents, 'upstreams.json'), JSON.stringify({
    schemaVersion: 1, source: { type: 'local', path: profile },
  }));
  const run = (args, expectedStatus, options = {}) => {
    const result = host.run([...args, '--json'], {
      ...options, extraEnv: { FAKE_GITHUB_ERROR: '404', ZYLOS_GH_RETRY_DELAY_MS: '', ...options.extraEnv },
    });
    assert.equal(result.status, expectedStatus, result.stderr);
    return JSON.parse(result.stdout);
  };
  const failure = (args, extraEnv) => run(args, 1, { extraEnv });
  const privateRepoCode = 'upstream_private_repo_unreachable';
  const componentAdvice = /--upstream-config direct.*local directory or archive/;

  // Resolve an uninstalled name so add reaches release lookup and download paths.
  const add = ['add', 'other/zylos-private-fixture'];
  const privateEnv = { FAKE_REPO: 'other/zylos-private-fixture' };
  const direct = failure([...add, '--upstream-config', 'direct'], privateEnv);
  assert.equal(direct.error, 'fetch_failed');
  assert.doesNotMatch(direct.reply, /--branch/);
  for (const [args, env, selectedBy] of [
    [[...add, '--upstream-config', profile], { ZYLOS_UPSTREAM_CONFIG: 'direct' }, /selected by --upstream-config/],
    [add, { ZYLOS_UPSTREAM_CONFIG: profile }, /selected by ZYLOS_UPSTREAM_CONFIG/],
    [[...add, '--branch', 'main'], {}, /saved upstream set/],
  ]) {
    const result = failure(args, { ...privateEnv, ...env });
    assert.equal(result.error, privateRepoCode);
    assert.match(result.message, selectedBy);
    assert.match(result.message, /https:\/\/mirror\.example\.test/);
    assert.match(result.message, componentAdvice);
    assert.doesNotMatch(result.reply, /--branch/);
  }

  const addPreview = run([...add, '--check'], 0, { extraEnv: privateEnv });
  assert.equal(addPreview.error, privateRepoCode);
  assert.match(addPreview.message, componentAdvice);
  assert.equal(run([...add, '--check', '--upstream-config', 'direct'], 0, { extraEnv: privateEnv }).error, 'fetch_failed');

  const upgrade = ['upgrade', NAME];
  for (const flags of [['--check'], ['--yes'], ['--yes', '--branch', 'missing']]) {
    const result = failure([...upgrade, ...flags]);
    assert.equal(result.error, privateRepoCode);
    assert.match(result.message, componentAdvice);
  }
  const branchPreview = run([...upgrade, '--check', '--branch', 'missing'], 0);
  assert.equal(branchPreview.success, false);
  assert.equal(branchPreview.error, privateRepoCode);
  assert.equal(Object.hasOwn(branchPreview, 'hasUpdate'), false);
  assert.equal(Object.hasOwn(branchPreview, 'latest'), false);
  assert.match(branchPreview.reply, /Cannot download branch missing: Failed to download example\/zylos-src-record@missing/);
  assert.match(branchPreview.message, componentAdvice);
  const releasePreview = run([...upgrade, '--check'], 0, {
    tags: ['v2.0.0'], missing: ['tags/v2.0.0'], extraEnv: { FAKE_GITHUB_ERROR: '' },
  });
  assert.equal(releasePreview.hasUpdate, true);

  const core = failure(['upgrade', '--self', '--check', '--branch', 'missing', '--upstream-config', profile], {
    FAKE_REPO: 'zylos-ai/zylos-core',
  });
  assert.match(core.message, /--upstream-config direct/);
  assert.doesNotMatch(core.message, /local directory or archive/);
  const tagFailure = failure([...upgrade, '--check'], { FAKE_GITHUB_ERROR: '503' });
  assert.equal(tagFailure.error, 'remote_version_failed');
  assert.match(tagFailure.message, /503/);
});
