import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { isLocalPathSpecifier } from './fs-utils.js';
import { shellQuote } from './runtime/session-command.js';
import { compareSemver, parseSemver } from './semver.js';

const TAG_TIMEOUT_MS = 15_000;
const CLONE_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;

function gitSourceKind(value) {
  if (/^(?:ssh:\/\/|git@)/i.test(value)) return 'git';
  if (/^https:\/\//i.test(value)) {
    try { return new URL(value).hostname === 'github.com' ? null : 'git'; }
    catch { return 'git'; }
  }
  if (isLocalPathSpecifier(value)) return null;
  if (/^http:\/\//i.test(value)) return 'incomplete';
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return null;

  const slash = value.indexOf('/');
  const host = slash === -1 ? '' : value.slice(0, slash);
  if (host.includes('.') && !host.includes('@') && host.toLowerCase() !== 'github.com') {
    return 'incomplete';
  }
  return null;
}

export function isGitSourceSpecifier(value) {
  return gitSourceKind(value) !== null;
}

export function parseGitSource(value) {
  const kind = gitSourceKind(value);
  if (kind === 'incomplete') {
    throw new Error('Use a full Git repository address such as https://<host>/<path>, ssh://git@<host>/<path>, or git@<host>:<path>.');
  }
  if (!kind || /\s|[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Invalid Git repository address.');
  }
  let repositoryPath;
  if (value.startsWith('git@')) {
    const match = /^git@(?:\[[a-f0-9:]+\]|[a-z0-9._-]+):(.+)$/i.exec(value);
    repositoryPath = match?.[1];
  } else {
    const url = new URL(value);
    if (url.password || (url.protocol === 'https:' && url.username)) {
      throw new Error('Use a Git credential helper or SSH key instead of credentials in the repository address.');
    }
    repositoryPath = url.hostname && !url.search && !url.hash ? url.pathname : null;
  }
  const name = repositoryPath && path.posix.basename(repositoryPath).replace(/\.git$/i, '').replace(/^zylos-/, '');
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
    throw new Error('The Git repository address must end with a valid component repository name.');
  }
  return { name, url: value };
}

function gitEnvironment() {
  const configuredSsh = process.env.GIT_SSH_COMMAND || (process.env.GIT_SSH && shellQuote(process.env.GIT_SSH))
    || spawnSync(toolPath('git'), ['config', '--get', 'core.sshCommand'], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    }).stdout?.trim();
  const env = { ...process.env };
  // Repository-local variables inherited from Git hooks must not redirect staging.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_QUARANTINE_PATH']) {
    delete env[name];
  }
  const ssh = `${configuredSsh || 'ssh'} -o BatchMode=yes -o StrictHostKeyChecking=accept-new`;
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS_REQUIRE: 'never',
    GIT_SSH_COMMAND: ssh,
    LC_ALL: 'C',
  };
}

function gitFailure(stderr) {
  if (/host identification has changed|host key verification failed/i.test(stderr)) {
    return new Error('Git SSH host key verification failed. Verify the server fingerprint before updating known_hosts.');
  }
  if (/authentication failed|permission denied|publickey|could not read (username|password)|terminal prompts disabled|403|401/i.test(stderr)) {
    return new Error('Git authentication failed. Check repository access and configure the host SSH key or credential helper.');
  }
  return new Error('Could not access the Git repository or ref. Check the repository address, access and connectivity.');
}

function runGit(args, env, deadline) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - performance.now();
    const timeoutError = () => new Error('Git operation timed out. Check connectivity and retry.');
    if (remaining <= 0) {
      reject(timeoutError());
      return;
    }
    const child = spawn(toolPath('git'), args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let failure;
    const stop = err => {
      if (failure) return;
      failure = err;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const timeout = setTimeout(() => stop(timeoutError()), remaining);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (stdout.length + chunk.length > OUTPUT_LIMIT) stop(new Error('Git returned too much output.'));
      else if (!failure) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-16 * 1024);
    });
    child.on('error', err => {
      failure = err.code === 'ENOENT'
        ? new Error('Git is not installed. Install Git and ensure it is on PATH.')
        : new Error('Could not start Git. Check that it is executable.');
    });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (code !== 0) reject(gitFailure(stderr));
      else resolve(stdout);
    });
  });
}

export async function fetchLatestGitTag(url, { includePrerelease = false } = {}) {
  const deadline = performance.now() + TAG_TIMEOUT_MS;
  parseGitSource(url);
  const output = await runGit(['ls-remote', '--tags', '--refs', '--', url], gitEnvironment(), deadline);
  let latest = null;
  for (const line of output.split('\n')) {
    const tag = /^[a-f0-9]+\trefs\/tags\/(v[^\s]+)$/.exec(line)?.[1];
    if (!tag || tag.includes('+')) continue;
    const version = tag.slice(1);
    const semver = parseSemver(version);
    if (!semver || (semver.pre && !includePrerelease)) continue;
    if (!latest || compareSemver(semver, latest.semver) > 0) {
      latest = { ref: tag, version, semver };
    }
  }
  return latest && { ref: latest.ref, version: latest.version };
}

export async function acquireGitSource(source, destDir) {
  const deadline = performance.now() + CLONE_TIMEOUT_MS;
  parseGitSource(source.url);
  const env = gitEnvironment();
  const ref = (source.refType === 'branch' ? 'refs/heads/' : 'refs/tags/') + source.ref;
  // Fetch the fully qualified ref to depth one. A same-name branch must never
  // take precedence over the selected tag.
  await runGit(['init', '--quiet', '--template=', '--', destDir], env, deadline);
  const git = (...args) => runGit(['-C', destDir, '-c', 'core.hooksPath=/dev/null', ...args], env, deadline);
  await git('check-ref-format', ref);
  await git('fetch', '--quiet', '--depth=1', '--no-tags', '--', source.url, ref);
  await git('checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const commit = (await git('rev-parse', '--verify', 'HEAD')).trim();
  removeOwnedTree(destDir, path.join(destDir, '.git'));
  return { success: true, extractedDir: destDir, ref: source.ref, refType: source.refType, commit };
}
