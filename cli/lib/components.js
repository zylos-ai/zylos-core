/**
 * Component management utilities
 */

import fs from 'node:fs';
import { updateConfigWithLock } from './config-lock.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { COMPONENTS_FILE } from './config.js';
import { loadRegistry, loadRegistryWithStatus, loadLocalRegistry } from './registry.js';
import { fetchLatestTag } from './github.js';
import { fetchLatestGitTag, isGitSourceSpecifier, parseGitSource } from './git-source.js';
import { UPSTREAM_PRIVATE_REPO_UNREACHABLE, UpstreamPrivateRepoError } from './github-http.js';
import { inspectLocalSource, releaseTag, resolveLocalPath } from './download.js';
import { isLocalPathSpecifier } from './fs-utils.js';

export { isLocalPathSpecifier };

/**
 * Load installed components from components.json
 */
export function loadComponents(file = COMPONENTS_FILE) {
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

export function componentSkillDirectory(root, name, record) {
  return record?.skillDir || path.join(root, '.claude/skills', name);
}

/**
 * The `source` to record in components.json after an install or upgrade succeeded: where the code now on this
 * machine came from, not where the component was first installed from.
 *
 * `source` is what was asked for; `acquired` is what the download reports it actually fetched (`ref`, `refType`,
 * `commit`). A GitHub record names the release tag or explicitly selected branch actually downloaded and the full
 * commit id of the installed code. `commit` is null when the download cannot determine it.
 *
 * @param {object} source
 * @param {{ ref?: string, refType?: 'tag'|'branch', commit?: string|null }} [acquired]
 * @returns {object}
 */
export function recordedSource(source, acquired = {}) {
  const commit = acquired.commit ?? null;
  if (source?.type !== 'github-release') return { ...source, commit };
  const refType = acquired.refType ?? source.refType;
  const ref = acquired.ref ?? (source.refType === 'tag' ? releaseTag(source.ref) : source.ref);
  return { type: source.type, repo: source.repo, ref, refType, commit };
}

/**
 * Apply a registration change without overwriting concurrent changes to other components.
 */
export function updateComponentRegistry(update, configFile = COMPONENTS_FILE) {
  return updateConfigWithLock({ configFile, lockFile: configFile + '.lock', update });
}

export function formatComponentSourceError(message, code) {
  if (code !== UPSTREAM_PRIVATE_REPO_UNREACHABLE) return message;
  return `${message} You can also install the component from a local directory or archive.`;
}

/**
 * Resolve a registry name, GitHub reference, Git repository, or local path.
 *
 * The returned `source` descriptor is intentionally independent from `add` so
 * the same descriptor can be persisted and consumed by a future upgrade flow.
 *
 * @param {string} nameOrUrl
 * @param {{ branch?: string | null, file?: string | null }} [options]
 * @returns {Promise<object>}
 */
export async function resolveTarget(nameOrUrl, { branch = null, file = null } = {}) {
  if (file) {
    return resolveFileTarget(nameOrUrl, file);
  }

  if (isGitSourceSpecifier(nameOrUrl)) return resolveGitTarget(nameOrUrl, branch);

  if (isLocalPathSpecifier(nameOrUrl)) {
    try {
      const inspected = inspectLocalSource(nameOrUrl);
      return {
        name: inspected.name,
        repo: null,
        version: inspected.version,
        fetchError: null,
        isThirdParty: true,
        source: inspected.source,
        sourceLabel: inspected.source.path,
        sourceHeading: 'Source:',
        sourceReplyLabel: 'Source',
        installTarget: inspected.source.path,
      };
    } catch (err) {
      return {
        name: localFallbackName(nameOrUrl),
        repo: null,
        version: null,
        fetchError: null,
        isThirdParty: true,
        source: null,
        sourceLabel: resolveLocalPath(nameOrUrl),
        installTarget: nameOrUrl,
        resolutionError: err.message,
      };
    }
  }

  // Extract version if present (name@version or org/repo@version)
  let version = null;
  let target = nameOrUrl;
  if (nameOrUrl.includes('@') && !nameOrUrl.startsWith('http')) {
    const atIndex = nameOrUrl.lastIndexOf('@');
    target = nameOrUrl.substring(0, atIndex);
    version = nameOrUrl.substring(atIndex + 1);
  }

  // Helper: try fetchLatestTag, capture network errors separately
  function tryFetchLatestTag(repo) {
    try {
      return { version: fetchLatestTag(repo) || null, fetchError: null };
    } catch (err) {
      return {
        version: null,
        fetchError: formatComponentSourceError(err.message, err.code),
        ...(err instanceof UpstreamPrivateRepoError ? { fetchErrorCode: err.code } : {}),
      };
    }
  }

  // Check if it's a GitHub URL
  const githubMatch = target.match(/github\.com\/([^/]+\/[^/]+)/);
  if (githubMatch) {
    const repo = githubMatch[1].replace(/\.git$/, '');
    const name = repo.split('/')[1].replace(/^zylos-/, '');
    return resolveGitHubTarget({ name, repo, version, branch, tryFetchLatestTag, installTarget: nameOrUrl });
  }

  // Check if it's in format org/repo
  if (target.includes('/')) {
    const name = target.split('/')[1].replace(/^zylos-/, '');
    return resolveGitHubTarget({ name, repo: target, version, branch, tryFetchLatestTag, installTarget: nameOrUrl });
  }

  // Look up in registry
  const { components: registry, remoteError } = await loadRegistryWithStatus();
  if (registry[target]) {
    return resolveGitHubTarget({
      name: target,
      repo: registry[target].repo,
      version,
      branch,
      tryFetchLatestTag,
      installTarget: nameOrUrl,
      isThirdParty: false,
    });
  }

  // The short name was absent from the selected registry.
  return {
    name: target,
    registryMiss: true,
    registryError: remoteError,
    repo: null,
    version,
    fetchError: null,
    isThirdParty: true,
    source: null,
    sourceLabel: null,
    installTarget: nameOrUrl,
  };
}

/**
 * Registry metadata is presentation-only. Local sources must remain fully
 * offline, so they never trigger the remote registry fallback chain.
 * File-delivered targets keep their repo identity but are equally offline,
 * so they read the built-in/local registry only.
 */
export async function loadTargetRegistryInfo(resolved) {
  if (!resolved.repo) return {};
  if (resolved.acquisition) {
    return loadLocalRegistry()[resolved.name] || {};
  }
  const registry = await loadRegistry();
  return registry[resolved.name] || {};
}

async function resolveGitTarget(value, branch) {
  let repository;
  try {
    repository = parseGitSource(value);
  } catch (err) {
    return { name: 'Git repository', resolutionError: err.message };
  }
  const { name, url } = repository;
  let release;
  let fetchError = null;
  if (!branch) {
    try {
      release = await fetchLatestGitTag(url);
    } catch (err) {
      fetchError = err.message;
    }
  }
  const ref = branch || release?.ref;
  return {
    name,
    repo: null,
    version: release?.version ?? null,
    fetchError,
    isThirdParty: true,
    source: ref ? { type: 'git', url, ref, refType: branch ? 'branch' : 'tag' } : null,
    sourceLabel: url,
    sourceHeading: 'Repository:',
    sourceReplyLabel: 'Repo',
    installTarget: url,
  };
}

function resolveGitHubTarget({
  name,
  repo,
  version,
  branch,
  tryFetchLatestTag,
  installTarget,
  isThirdParty = !repo.startsWith('zylos-ai/'),
}) {
  const tag = branch
    ? { version: null, fetchError: null }
    : (version ? { version, fetchError: null } : tryFetchLatestTag(repo));
  const resolvedVersion = tag.version;
  const ref = branch || resolvedVersion;
  return {
    name,
    repo,
    version: resolvedVersion,
    fetchError: tag.fetchError,
    ...(tag.fetchErrorCode ? { fetchErrorCode: tag.fetchErrorCode } : {}),
    isThirdParty,
    source: ref ? {
      type: 'github-release',
      repo,
      ref,
      refType: branch ? 'branch' : 'tag',
    } : null,
    sourceLabel: `https://github.com/${repo}`,
    sourceHeading: 'Repository:',
    sourceReplyLabel: 'Repo',
    installTarget,
  };
}

/**
 * Resolve a file-delivered official component (`zylos add <name>[@<ver>] --file <tar.gz>`).
 *
 * Identity and transport are deliberately split: the persisted `source` records
 * the official github-release identity (so upgrades work unchanged), while the
 * one-shot `acquisition` descriptor points at the local tarball used for this
 * install. Resolution is fully offline — only the built-in/local registry is
 * consulted, and version/name checks fail closed.
 */
function resolveFileTarget(nameOrUrl, file) {
  let version = null;
  let name = nameOrUrl;
  if (nameOrUrl.includes('@')) {
    const atIndex = nameOrUrl.lastIndexOf('@');
    name = nameOrUrl.substring(0, atIndex);
    version = nameOrUrl.substring(atIndex + 1);
  }

  const fail = (message) => ({
    name,
    repo: null,
    version: null,
    fetchError: null,
    isThirdParty: false,
    source: null,
    sourceLabel: resolveLocalPath(file),
    installTarget: nameOrUrl,
    resolutionError: message,
  });

  if (isLocalPathSpecifier(name)) {
    return fail(`--file requires a component name, not a path: ${name}`);
  }

  const registry = loadLocalRegistry();
  const repo = registry[name]?.repo;
  if (!repo) {
    return fail(`Component "${name}" is not in the offline registry. --file installs are limited to known official components.`);
  }

  let inspected;
  try {
    inspected = inspectLocalSource(file);
  } catch (err) {
    return fail(err.message);
  }
  if (inspected.source.type !== 'local-tarball') {
    return fail(`--file requires a .tar.gz archive: ${resolveLocalPath(file)}`);
  }

  if (inspected.name !== name) {
    return fail(`Component name mismatch: command says "${name}" but the archive says "${inspected.name}".`);
  }

  const explicitVersion = normalizeVersion(version);
  const metadataVersion = normalizeVersion(inspected.version);
  if (explicitVersion && metadataVersion && explicitVersion !== metadataVersion) {
    return fail(`Version mismatch: command says "${explicitVersion}" but the archive metadata says "${metadataVersion}".`);
  }
  const resolvedVersion = explicitVersion || metadataVersion;
  if (!resolvedVersion) {
    return fail(`The archive has no version metadata (SKILL.md, VERSION, or package.json). Specify one explicitly: zylos add ${name}@<version> --file ...`);
  }

  return {
    ...resolveGitHubTarget({
      name,
      repo,
      version: resolvedVersion,
      branch: null,
      tryFetchLatestTag: null,
      installTarget: nameOrUrl,
      isThirdParty: false,
    }),
    acquisition: { type: 'local-tarball', path: resolveLocalPath(file) },
  };
}

function normalizeVersion(value) {
  if (value == null) return null;
  const version = String(value).trim().replace(/^v/, '');
  return version || null;
}

function localFallbackName(value) {
  return path.basename(value).replace(/\.(?:tar\.gz|tgz)$/i, '').replace(/^zylos-/, '') || 'local-component';
}

/**
 * Output task for Claude to execute via C4
 * In Scene B (terminal), also queues to C4 for delivery
 */
export function outputTask(action, data) {
  const task = {
    type: `component_${action}`,
    ...data,
    timestamp: new Date().toISOString(),
    reply_channel: 'telegram',  // Default reply channel
  };

  // Display task info for user
  console.log('\n[ZYLOS_TASK]');
  console.log(JSON.stringify(task, null, 2));
  console.log('[/ZYLOS_TASK]\n');

  // Queue task via C4 for Scene B (terminal execution)
  // C4 dispatcher will deliver to Claude via tmux
  const c4ReceivePath = path.join(import.meta.dirname, '..', '..', 'skills', 'comm-bridge', 'scripts', 'c4-receive.js');

  try {
    const taskMessage = `[COMPONENT_TASK] ${JSON.stringify(task)}`;
    // Use spawnSync with args array to avoid shell escaping issues
    // Use --no-reply since CLI tasks don't need a reply channel (zylos-cli has no send.js)
    const result = spawnSync('node', [c4ReceivePath, '--no-reply', '--content', taskMessage], {
      stdio: 'pipe',
      encoding: 'utf8'
    });
    if (result.status === 0) {
      console.log('Task queued via C4. Claude will execute when idle.');
      console.log('You will be notified via Telegram/Lark when complete.');
    } else {
      throw new Error(result.stderr || 'C4 queue failed');
    }
  } catch (err) {
    // C4 not available - that's OK, user might be in Claude session
    console.log('Note: C4 not available. If in Claude session, Claude will execute directly.');
  }
}
