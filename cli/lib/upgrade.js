import { readProvides, registerProvider } from './providers.js';
import { hostRegistrationCommands } from './bin-entries.js';
import { toolPath, shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
/**
 * Core upgrade logic for components.
 * Uses staged component sources and filesystem-based backup/rollback.
 * Git is required only for Git repository sources.
 */

import { componentNodeCommand, componentSandboxSelected } from './sandbox/component-command.js';
import {
  componentEcosystemServices, createPm2Helpers, filteredComponentServices, getCoreEcosystemPath,
  hostComponentPm2Environment, serviceEnvironmentSnapshot, serviceStartEnvironment,
} from './pm2.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { ZYLOS_DIR, SKILLS_DIR, COMPONENTS_DIR } from './config.js';
import { formatComponentSourceError, loadComponents } from './components.js';
import { loadLocalRegistry } from './registry.js';
import { parseSkillMd } from './skill.js';
import {
  saveMergeBaseline,
} from './manifest.js';
import { acquireSource, inspectLocalSource, readComponentVersion } from './download.js';
import { fetchLatestGitTag } from './git-source.js';
import { parseSemver, compareSemver } from './semver.js';
import { fetchLatestTag, compareSemverDesc, sanitizeError } from './github.js';
import { UpstreamPrivateRepoError } from './github-http.js';
import { copyTree, syncTree } from './fs-utils.js';
import { applyCaddyRoutes, checkCaddyRouteMarkers, isCaddyAvailable, removeCaddyRoutes } from './caddy.js';
import { readCaddySandboxProfile } from './sandbox/profile.js';
import { smartSync, formatMergeResult } from './smart-merge.js';
import { savePm2ProcessList } from './pm2-save.js';
import { resolvePm2Home } from './pm2-logrotate.js';

// ---------------------------------------------------------------------------
// Version helpers
// ---------------------------------------------------------------------------

export function isLocalComponentSource(source) {
  return source?.type === 'local-dir' || source?.type === 'local-tarball';
}

/**
 * Get the repo for a component from components.json or registry.
 */
export function getRepo(component, installed = loadComponents()[component]) {
  if (isLocalComponentSource(installed?.source) || installed?.source?.type === 'git') return null;
  if (installed?.source?.repo || installed?.repo) return installed.source?.repo || installed.repo;
  const registry = loadLocalRegistry();
  if (registry[component]?.repo) return registry[component].repo;
  return null;
}

function checkLocalSource(component, skillDir, sourcePath, batch) {
  if (!sourcePath) {
    return { success: false, error: 'invalid_local_source', message: `No local source path recorded for '${component}'.` };
  }
  let candidate;
  try {
    candidate = inspectLocalSource(sourcePath);
  } catch (err) {
    return { success: false, error: 'invalid_local_source', message: err.message };
  }
  if (candidate.name !== component) {
    return { success: false, error: 'invalid_local_source',
      message: `Local source declares '${candidate.name}', expected '${component}': ${sourcePath}` };
  }

  const current = readComponentVersion(skillDir);
  const latest = candidate.version;
  const installedVersion = current && parseSemver(current.replace(/^v/, ''));
  const targetVersion = latest && parseSemver(latest.replace(/^v/, ''));
  if (!installedVersion || !targetVersion) {
    return { success: false, error: 'version_not_found', ...(batch ? { skipped: true } : {}),
      message: !installedVersion ? 'Cannot read a comparable installed version.' : `No comparable version in local source: ${sourcePath}` };
  }

  const comparison = compareSemver(targetVersion, installedVersion);
  if (comparison < 0) {
    return { success: false, error: 'downgrade_refused',
      message: `Cannot downgrade '${component}' from ${current} to ${latest}.` };
  }
  return { success: true, hasUpdate: comparison > 0, current, latest, repo: null, source: candidate.source };
}

async function checkGitSource(installed, skillDir, { url, branch, beta, batch }) {
  const source = installed?.source;
  const current = source?.type === 'git' && source.refType === 'tag'
    ? source.ref?.replace(/^v/, '') : readComponentVersion(skillDir);
  if (branch) {
    return {
      success: true, hasUpdate: true, current, latest: null,
      source: { type: 'git', url, ref: branch, refType: 'branch' },
    };
  }

  const version = current && parseSemver(current.replace(/^v/, ''));
  if (!version) {
    return { success: false, error: 'version_not_found', ...(batch ? { skipped: true } : {}),
      message: 'Cannot read a comparable installed version.' };
  }

  let tag;
  try {
    tag = await fetchLatestGitTag(url, { includePrerelease: beta });
  } catch (err) {
    return { success: false, error: 'remote_version_failed', message: err.message };
  }
  if (!tag) {
    return { success: false, error: 'remote_version_failed', ...(batch ? { skipped: true } : {}),
      message: 'No release tags found. Use --branch to upgrade from a branch explicitly.' };
  }

  return {
    success: true, hasUpdate: compareSemver(parseSemver(tag.version), version) > 0, current, latest: tag.version,
    source: { type: 'git', url, ref: tag.ref, refType: 'tag' },
  };
}

/**
 * Get the latest matching release tag from GitHub.
 *
 * @param {string} repo
 * @param {object} [opts]
 * @param {boolean} [opts.beta=false] - Include prerelease (beta) tags
 */
function getLatestVersion(repo, { beta = false } = {}) {
  if (!repo) return { success: false, error: 'No repo configured for component' };

  try {
    const version = fetchLatestTag(repo, { includePrerelease: beta });
    if (version) return { success: true, version };
    return { success: false, skipped: true, error: 'No release tags found' };
  } catch (err) {
    return remoteVersionFailure(err);
  }
}

function remoteVersionFailure(err) {
  return {
    success: false,
    ...(err instanceof UpstreamPrivateRepoError ? { errorCode: err.code } : {}),
    error: `Cannot fetch remote: ${formatComponentSourceError(sanitizeError(err.message), err.code)}`,
  };
}

// ---------------------------------------------------------------------------
// Public: checkForUpdates
// ---------------------------------------------------------------------------

/**
 * Check if a component has updates available.
 * Resolves the installed component’s GitHub repo or the selected local source.
 *
 * @param {string} component
 * @param {object} [opts]
 * @param {boolean} [opts.beta=false] - Include prerelease (beta) versions
 * @returns {object} { success, hasUpdate, current, latest, repo }
 */
export async function checkForUpdates(component, { beta = false, localPath, gitUrl, branch, batch = false } = {}) {
  const installed = loadComponents()[component];
  const skillDir = path.join(SKILLS_DIR, component);

  if (!fs.existsSync(skillDir)) {
    return {
      success: false,
      error: 'component_not_found',
      message: `Component '${component}' is not installed`,
    };
  }

  const repo = getRepo(component, installed);
  const local = isLocalComponentSource(installed?.source);
  if (localPath && !local && (installed?.isThirdParty === false || /^zylos-ai\//i.test(repo || ''))) {
    return { success: false, error: 'local_source_upgrade_unsupported',
      message: `Cannot switch official component '${component}' to a local source. It would stop receiving official updates.` };
  }
  if (localPath || (local && !gitUrl)) {
    if (branch) {
      return { success: false, error: 'invalid_args', message: '--branch requires a GitHub or Git component source.' };
    }
    return checkLocalSource(component, skillDir, localPath || installed.source.path, batch);
  }

  if (gitUrl && (installed?.isThirdParty === false || /^zylos-ai\//i.test(repo || ''))) {
    return { success: false, error: 'invalid_args',
      message: 'An official component must keep its official GitHub source.' };
  }
  if (gitUrl || installed?.source?.type === 'git') {
    return checkGitSource(installed, skillDir, { url: gitUrl || installed.source.url, branch, beta, batch });
  }

  const current = readComponentVersion(skillDir);
  if (!current) {
    return {
      success: false,
      ...(batch ? { skipped: true } : {}),
      error: 'version_not_found',
      message: 'Cannot read current version from SKILL.md, VERSION or package.json.',
    };
  }

  const latest = getLatestVersion(repo, { beta });
  if (!latest.success) {
    return {
      success: false,
      ...(batch && latest.skipped ? { skipped: true } : {}),
      error: latest.errorCode || 'remote_version_failed',
      message: `Cannot determine latest version: ${latest.error}`,
    };
  }

  // Use semver comparison (not string inequality) to avoid suggesting downgrades.
  // compareSemverDesc(a, b) > 0 means b is higher than a.
  const hasUpdate = compareSemverDesc(current, latest.version) > 0;

  return {
    success: true,
    hasUpdate,
    current,
    latest: latest.version,
    repo,
  };
}

// ---------------------------------------------------------------------------
// Internal: allowed temp roots for safety checks
// ---------------------------------------------------------------------------

function safeResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * Return the list of directory roots under which temp dirs are allowed.
 * Used by cleanupTemp in both component and self-upgrade flows.
 * Order: system tmpdir first, ~/tmp as fallback.
 */
export function getAllowedTmpRoots() {
  const roots = [];
  try { roots.push(safeResolve(os.tmpdir())); } catch { /* skip */ }
  const userTmp = path.join(os.homedir(), 'tmp');
  roots.push(safeResolve(userTmp));
  return roots;
}

// ---------------------------------------------------------------------------
// Public: downloadToTemp
// ---------------------------------------------------------------------------

/**
 * Acquire the target into a temp directory shared by check and upgrade.
 */
export async function downloadToTemp(repo, version, branch, selectedSource) {
  let base = os.tmpdir();
  try {
    base = fs.realpathSync(base);
    const probe = fs.mkdtempSync(path.join(base, 'zylos-upgrade-probe-'));
    removeOwnedTree(base, probe);
  } catch {
    base = path.join(os.homedir(), 'tmp');
    fs.mkdirSync(base, { recursive: true });
    base = fs.realpathSync(base);
  }
  const tempDir = fs.mkdtempSync(path.join(base, 'zylos-upgrade-'));

  let staged = false;
  try {
    const source = selectedSource || {
      type: 'github-release', repo, ref: branch || version, refType: branch ? 'branch' : 'tag',
    };
    const result = await acquireSource(source, tempDir);
    if (!result.success) return result;

    staged = true;
    const { ref, refType, commit = null } = result;
    return { success: true, tempDir, source: { ref, refType, commit } };
  } finally {
    if (!staged) removeOwnedTree(base, tempDir);
  }
}

// ---------------------------------------------------------------------------
// Public: readChangelog
// ---------------------------------------------------------------------------

/**
 * Read CHANGELOG.md from a directory.
 *
 * @param {string} dir - Directory containing CHANGELOG.md
 * @returns {string|null}
 */
export function readChangelog(dir) {
  const changelogPath = path.join(dir, 'CHANGELOG.md');
  if (!fs.existsSync(changelogPath)) return null;
  try {
    return fs.readFileSync(changelogPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Filter changelog to only show entries between two versions.
 * Expects standard format: ## [version] or ## version headers.
 *
 * @param {string} changelog - Full changelog text
 * @param {string} fromVersion - Current installed version (excluded)
 * @returns {string|null} Filtered changelog or null if parsing fails
 */
export function filterChangelog(changelog, fromVersion) {
  if (!changelog || !fromVersion) return changelog;

  const lines = changelog.split('\n');
  const result = [];
  let capturing = false;
  let foundHeaders = false;
  let done = false;

  // Match ## headers containing version numbers: "## [1.0.0]", "## 1.0.0", "## v1.0.0 - date"
  const versionHeaderRe = /^##\s+\[?v?(\d+\.\d+[^\]\s]*)\]?/;

  for (const line of lines) {
    if (done) break;

    const match = line.match(versionHeaderRe);
    if (match) {
      foundHeaders = true;
      const headerVersion = match[1].replace(/^v/, '');
      // Stop when we reach the installed version (already known)
      if (headerVersion === fromVersion) {
        done = true;
        continue;
      }
      // Capture everything from the newest version down to (but not including) fromVersion
      capturing = true;
    }

    if (capturing) {
      result.push(line);
    }
  }

  if (!foundHeaders) return changelog; // Couldn't parse headers, return full text
  return result.join('\n').trim() || null;
}

// ---------------------------------------------------------------------------
// Public: cleanupTemp
// ---------------------------------------------------------------------------

/**
 * Remove a temp directory.
 *
 * @param {string} tempDir
 */
export function cleanupTemp(tempDir) {
  if (!tempDir || !fs.existsSync(tempDir)) return;

  let resolved;
  try { resolved = fs.realpathSync(tempDir); } catch { resolved = path.resolve(tempDir); }

  // Safety: only delete directories under allowed temp roots
  const allowedRoots = getAllowedTmpRoots();
  if (!allowedRoots.some(root => resolved.startsWith(root + '/'))) {
    console.error(`SAFETY: refusing to delete ${resolved} (not under any allowed temp root)`);
    return;
  }

  const parent = fs.realpathSync(path.dirname(path.resolve(tempDir)));
  removeOwnedTree(parent, path.join(parent, path.basename(tempDir)));
}

// ---------------------------------------------------------------------------
// Internal: create upgrade context
// ---------------------------------------------------------------------------

function createContext(component, { tempDir, newVersion, mode, jsonOutput } = {}) {
  const skillDir = path.join(SKILLS_DIR, component);
  const dataDir = path.join(COMPONENTS_DIR, component);

  return {
    component,
    skillDir,
    dataDir,
    tempDir: tempDir || null,
    newVersion: newVersion || null,
    mode: mode || 'merge',
    jsonOutput: Boolean(jsonOutput),
    // State tracking
    backupDir: null,
    serviceStopped: false,
    serviceExists: true,
    serviceWasRunning: false,
    mergeConflicts: [],
    mergedFiles: [],
    // Results
    steps: [],
    from: null,
    to: null,
    success: false,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// 7-step upgrade pipeline
// ---------------------------------------------------------------------------

function stopPm2Service(serviceName, execFile = execFileSync) {
  try {
    execFile(toolPath('pm2'), ['stop', serviceName], { stdio: 'pipe' });
  } catch {
    const output = execFile(toolPath('pm2'), ['jlist'], { encoding: 'utf8' });
    const services = JSON.parse(output);
    if (services.some(service => service.name === serviceName && service.pm2_env?.status !== 'stopped')) {
      throw new Error(`Could not verify PM2 service is stopped: ${serviceName}`);
    }
  }
}

function readSavedProcessList(file) {
  try {
    const apps = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(apps)) throw new Error('not a PM2 process list');
    return apps;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Could not read ${path.basename(file)}: ${err.message}`);
  }
}

function runPm2Save(args = ['save']) {
  try {
    execFileSync(toolPath('pm2'), args, { stdio: 'pipe' });
  } catch (err) {
    const detail = String(err.stderr ?? '').split('\n').find(line => line.trim()) || err.message.split('\n')[0];
    throw new Error(`pm2 ${args.join(' ')} failed: ${detail.trim()}`);
  }
}

// Start a component service from its current files. With an ecosystem file the
// process is deleted and started again: `pm2 start --only` keeps an existing
// process's old script and cwd. PM2 exits 0 when --only matches no app, so the
// process list is checked afterwards. Saving is left to the caller.
function startComponentService(ctx, service, deps = {}) {
  const serviceName = service?.name || `zylos-${ctx.component}`;
  const sandboxed = componentSandboxSelected(ZYLOS_DIR, ctx.component);
  const componentEcosystem = path.join(ctx.skillDir, 'ecosystem.config.cjs');
  const coreEcosystem = getCoreEcosystemPath();
  const exec = deps.execSync ?? execSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const { deletePm2Process, readPm2List, restartFromEcosystem } = createPm2Helpers({ exec, exists });
  const snapshots = ctx.serviceSnapshot ? new Map([[serviceName, ctx.serviceSnapshot]]) : undefined;
  const replaceOptions = { replace: true, snapshots };
  // The Core ecosystem gives host component apps their ZYLOS_COMPONENT identity.
  if (sandboxed || componentEcosystemServices(coreEcosystem, ctx.component).includes(serviceName)) {
    restartFromEcosystem([serviceName], { ecosystemPath: coreEcosystem, ...replaceOptions, host: !sandboxed });
  } else if (exists(componentEcosystem)) {
    restartFromEcosystem([serviceName], {
      ecosystemPath: componentEcosystem, ...replaceOptions, host: true,
      overrides: { ZYLOS_COMPONENT: ctx.component }, env: hostComponentPm2Environment(ctx.component),
    });
  } else if (filteredComponentServices(coreEcosystem).includes(serviceName)) {
    // A Core ecosystem that predates the injection: the app does not set the identity itself.
    restartFromEcosystem([serviceName], {
      ecosystemPath: coreEcosystem, ...replaceOptions, host: true,
      overrides: { ZYLOS_COMPONENT: ctx.component }, env: hostComponentPm2Environment(ctx.component),
    });
  } else if (service?.entry) {
    const script = path.resolve(ctx.skillDir, service.entry);
    if (!exists(script)) throw new Error('Component service entry not found');
    const snapshot = ctx.serviceSnapshot ?? serviceEnvironmentSnapshot(readPm2List(), serviceName);
    const env = serviceStartEnvironment(snapshot, {
      fallback: hostComponentPm2Environment(ctx.component),
      overrides: { ZYLOS_COMPONENT: ctx.component }, host: true,
    });
    deletePm2Process(serviceName);
    const execFile = deps.execFileSync ?? execFileSync;
    execFile(toolPath('pm2'), ['start', script, '--name', serviceName], {
      stdio: 'pipe', env, cwd: ctx.skillDir,
    });
  } else {
    // Older service declarations lack an entry and rely on a saved PM2 definition.
    exec(`${shellTool('pm2')} restart "${serviceName}" 2>/dev/null`, { stdio: 'pipe' });
  }
}

// After a failed rollback hook the old version must not start against data the
// hook did not restore, including from PM2's saved startup list dump.pm2.
function keepServicesStopped(serviceNames) {
  const dump = path.join(resolvePm2Home(), 'dump.pm2');
  try {
    for (const name of serviceNames) stopPm2Service(name);
    // Plain `pm2 save` leaves dump.pm2 untouched when PM2 has no process left,
    // e.g. after step 8 deleted the only service. Force the save only when
    // dump.pm2 holds no other service, so a PM2 daemon that has lost unrelated
    // services cannot erase them from the saved list.
    let onlyAffected = false;
    try {
      onlyAffected = readSavedProcessList(dump).every(app => serviceNames.includes(app?.name));
    } catch {}
    const args = onlyAffected ? ['save', '--force'] : ['save'];
    if (!savePm2ProcessList({ save: () => runPm2Save(args) })) {
      throw new Error('PM2 save was skipped because Core upgrade recovery is active');
    }
    const started = readSavedProcessList(dump).find(app => serviceNames.includes(app?.name) && app.status !== 'stopped');
    if (started) throw new Error(`dump.pm2 would still start ${started.name}`);
    return { action: 'keep_service_stopped', success: true };
  } catch (err) {
    return {
      action: 'keep_service_stopped', success: false,
      error: `${err.message}; pm2 resurrect may start the old version of ${serviceNames.join(', ')}`,
    };
  }
}

// Step 8 does not save, so a failed upgrade never leaves the new version in
// PM2's saved startup list. Once the baseline is committed the upgrade stands,
// so a failed save is returned as a warning instead of being rolled back.
function saveUpgradedService(serviceName) {
  let reason;
  try {
    if (savePm2ProcessList({ save: () => runPm2Save(), log: () => {} })) return null;
    reason = 'skipped because Core upgrade recovery is active';
  } catch (err) {
    reason = err.message;
  }
  return `Could not save the PM2 process list (${reason}). The saved startup list still has the previous definition of ${serviceName}; run "pm2 save" so a PM2 restart starts the upgraded service.`;
}

/**
 * Step 1: stop PM2 service
 */
export function step1_stopService(ctx, deps = {}) {
  const startTime = Date.now();
  const pm2 = createPm2Helpers({ exec: deps.execSync });
  const parsed = parseSkillMd(ctx.skillDir);
  const serviceName = parsed?.frontmatter?.lifecycle?.service?.name || `zylos-${ctx.component}`;

  let processes;
  try {
    processes = pm2.readPm2List();
    const service = processes.find(p => p.name === serviceName);

    if (!service) {
      ctx.serviceExists = false;
      return { step: 1, name: 'stop_service', status: 'skipped', message: 'no service', duration: Date.now() - startTime };
    }

    ctx.serviceExists = true;
    // An errored service (PM2 gave up after repeated crashes) counts as running:
    // the upgrade is often what fixes it, so step 8 and rollback restart it.
    // A service the user stopped stays stopped.
    const status = service.pm2_env?.status;
    ctx.serviceWasRunning = status === 'online' || status === 'errored';

    if (!ctx.serviceWasRunning) {
      return { step: 1, name: 'stop_service', status: 'skipped', message: 'not running', duration: Date.now() - startTime };
    }

  } catch (err) {
    const hooks = ctx.tempDir && parseSkillMd(ctx.tempDir)?.frontmatter?.lifecycle?.hooks;
    if (hooks?.['pre-upgrade'] || hooks?.rollback) {
      return { step: 1, name: 'stop_service', status: 'failed', error: `Could not check PM2 service status: ${err.message}`, duration: Date.now() - startTime };
    }
    return { step: 1, name: 'stop_service', status: 'skipped', message: 'pm2 not available', duration: Date.now() - startTime };
  }

  try {
    ctx.serviceSnapshot = serviceEnvironmentSnapshot(processes, serviceName);
    stopPm2Service(serviceName, deps.execFileSync);
    ctx.serviceStopped = true;

    return { step: 1, name: 'stop_service', status: 'done', message: serviceName, duration: Date.now() - startTime };
  } catch (err) {
    return { step: 1, name: 'stop_service', status: 'failed', error: `Could not stop ${serviceName}: ${err.message}`, duration: Date.now() - startTime };
  }
}

/**
 * Step 2: filesystem backup to .backup/<timestamp>/
 */
function step2_backup(ctx) {
  const startTime = Date.now();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ctx.skillDir, '.backup', timestamp);

  try {
    copyTree(ctx.skillDir, backupDir, { excludes: ['node_modules', '.backup', '.zylos'] });

    ctx.backupDir = backupDir;
    return { step: 2, name: 'backup', status: 'done', message: path.basename(backupDir), duration: Date.now() - startTime };
  } catch (err) {
    return { step: 2, name: 'backup', status: 'failed', error: `Backup failed: ${err.message}`, duration: Date.now() - startTime };
  }
}

/**
 * Step 3: smart merge new files into skill dir
 *
 * Uses three-way merge when possible:
 * - Local unmodified → overwrite
 * - Local modified + new unchanged → keep local
 * - Both changed → diff3 merge or overwrite + backup local
 */
function step3_smartMerge(ctx) {
  const startTime = Date.now();

  if (!ctx.tempDir || !fs.existsSync(ctx.tempDir)) {
    return { step: 3, name: 'smart_merge', status: 'failed', error: 'Temp directory not available', duration: Date.now() - startTime };
  }

  try {
    const conflictBackupDir = ctx.backupDir ? path.join(ctx.backupDir, 'conflicts') : null;
    const mergeResult = smartSync(ctx.tempDir, ctx.skillDir, {
      backupDir: conflictBackupDir,
      mode: ctx.mode,
    });

    // Store merge info on context for final result
    ctx.mergeConflicts = mergeResult.conflicts;
    ctx.mergedFiles = mergeResult.merged;

    const msg = formatMergeResult(mergeResult);

    if (mergeResult.errors.length > 0) {
      return { step: 3, name: 'smart_merge', status: 'failed', error: mergeResult.errors.join('; '), duration: Date.now() - startTime };
    }

    readProvides(ctx.skillDir);
    ctx.commandBins = hostRegistrationCommands(ctx.skillDir) ?? {};
    ctx.nextManifest = mergeResult.nextManifest;

    return { step: 3, name: 'smart_merge', status: 'done', message: msg, duration: Date.now() - startTime };
  } catch (err) {
    return { step: 3, name: 'smart_merge', status: 'failed', error: `Merge failed: ${err.message}`, duration: Date.now() - startTime };
  }
}

/**
 * Step 4: npm install
 */
function step4_npmInstall(ctx) {
  const startTime = Date.now();
  const packageJson = path.join(ctx.skillDir, 'package.json');

  if (!fs.existsSync(packageJson)) {
    return { step: 4, name: 'npm_install', status: 'skipped', message: 'no package.json', duration: Date.now() - startTime };
  }

  try {
    // Dependency staging is separate. The legacy host install must not run
    // npm lifecycle scripts for an assigned component.
    const args = ['install', '--omit=dev'];
    if (componentSandboxSelected(ZYLOS_DIR, ctx.component)) args.push('--ignore-scripts');
    execFileSync(toolPath('npm'), args, {
      cwd: ctx.skillDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { step: 4, name: 'npm_install', status: 'done', duration: Date.now() - startTime };
  } catch (err) {
    return { step: 4, name: 'npm_install', status: 'failed', error: err.stderr?.trim() || err.message, duration: Date.now() - startTime };
  }
}

/**
 * Step 5: verify that smart merge produced an authoritative baseline
 * candidate. It remains uncommitted until the outer transaction succeeds.
 */
function step5_generateManifest(ctx) {
  const startTime = Date.now();

  if (ctx.nextManifest) {
    return { step: 5, name: 'generate_manifest', status: 'skipped', message: 'authoritative baseline pending outer commit', duration: Date.now() - startTime };
  }
  return { step: 5, name: 'generate_manifest', status: 'failed', error: 'baseline candidate missing after smart merge', duration: Date.now() - startTime };
}

/**
 * Final step: commit manifest + originals only after every rollback-triggering
 * operation has succeeded. A pre-commit failure leaves the previous baseline
 * intact, so ordinary business-file rollback is sufficient.
 */
function step9_commitBaseline(ctx) {
  const startTime = Date.now();
  try {
    registerProvider(ctx.component, readProvides(ctx.skillDir),
      () => saveMergeBaseline(ctx.skillDir, ctx.tempDir, ctx.nextManifest));
    return { step: 9, name: 'commit_baseline', status: 'done', message: 'authoritative source baseline committed', duration: Date.now() - startTime };
  } catch (err) {
    return { step: 9, name: 'commit_baseline', status: 'failed', error: `Baseline commit failed: ${err.message}`, duration: Date.now() - startTime };
  }
}

/**
 * Step 6: reconcile Caddy routes with the new SKILL.md declaration.
 */
export function step6_updateCaddyRoutes(ctx, deps = {}) {
  const startTime = Date.now();
  try {
    const parsed = (deps.parseSkillMd || parseSkillMd)(ctx.skillDir);
    if (!parsed?.frontmatter) {
      return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'SKILL.md metadata unavailable', duration: Date.now() - startTime };
    }
    const httpRoutes = parsed?.frontmatter?.http_routes;
    const profile = (deps.readCaddySandboxProfile || readCaddySandboxProfile)(ZYLOS_DIR, ctx.component);
    if (!profile?.enabled && httpRoutes != null && !Array.isArray(httpRoutes)) {
      const notice = `Could not reconcile Caddy routes for ${ctx.component}: http_routes must be an array.`;
      return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'invalid http_routes', notice, caddy: { action: 'skipped', notice }, duration: Date.now() - startTime };
    }

    if (!profile?.enabled && (!httpRoutes || httpRoutes.length === 0)) {
      const inspection = (deps.checkCaddyRouteMarkers || checkCaddyRouteMarkers)(ctx.component);
      if (inspection.readError) {
        const notice = `Could not inspect Caddyfile (${inspection.readError}); remove any old managed routes for ${ctx.component} manually.`;
        return { step: 6, name: 'caddy_routes', status: 'skipped', message: inspection.readError, notice, caddy: { action: 'skipped', notice }, duration: Date.now() - startTime };
      }
      if (!inspection.success) {
        return { step: 6, name: 'caddy_routes', status: 'skipped', message: inspection.error, caddy: { action: 'skipped', error: inspection.error }, duration: Date.now() - startTime };
      }
      if (!inspection.blocks.length) {
        return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'no http_routes', duration: Date.now() - startTime };
      }

      if (!(deps.isCaddyAvailable || isCaddyAvailable)()) {
        const notice = `Zylos-managed Caddy is unavailable; remove the old managed routes for ${ctx.component} from the Caddyfile manually.`;
        return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'manual route removal required', caddy: { action: 'skipped', error: 'caddy_not_available', notice }, notice, duration: Date.now() - startTime };
      }
      const removed = (deps.removeCaddyRoutes || removeCaddyRoutes)(ctx.component);
      if (removed.success && removed.action === 'removed') {
        const notice = ['New version declares no HTTP routes; removed old managed Caddy route blocks.', removed.notice].filter(Boolean).join(' ');
        const caddy = { ...removed, notice };
        return { step: 6, name: 'caddy_routes', status: 'done', message: 'removed', caddy, notice, duration: Date.now() - startTime };
      }
      if (removed.success && removed.action === 'not_found') {
        return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'old managed routes already absent', duration: Date.now() - startTime };
      }
      const notice = `Could not remove old managed Caddy routes for ${ctx.component}: ${removed.error}`;
      return { step: 6, name: 'caddy_routes', status: 'skipped', message: removed.error, caddy: { ...removed, action: 'skipped', notice }, notice, duration: Date.now() - startTime };
    }

    const apply = deps.applyCaddyRoutes || applyCaddyRoutes;
    const result = profile?.enabled ? apply(ctx.component, httpRoutes, { profile }) : apply(ctx.component, httpRoutes);
    if (result.success) {
      return { step: 6, name: 'caddy_routes', status: 'done', message: result.action, caddy: result, notice: result.notice, duration: Date.now() - startTime };
    }
    if (result.action === 'manual_required') {
      return {
        step: 6, name: 'caddy_routes', status: 'skipped',
        message: 'manual configuration required', caddy: result,
        notice: result.notice, duration: Date.now() - startTime,
      };
    }
    // Caddy failures are non-fatal for upgrades.
    return { step: 6, name: 'caddy_routes', status: 'skipped', message: result.error, caddy: result, notice: result.notice, duration: Date.now() - startTime };
  } catch (err) {
    return { step: 6, name: 'caddy_routes', status: 'skipped', message: `Caddy route step skipped: ${err.message}`, caddy: { action: 'skipped', error: err.message, portSource: 'default' }, duration: Date.now() - startTime };
  }
}

/**
 * Run a lifecycle hook declared in the selected tree's SKILL.md as a node child
 * process in the skill directory. Each caller decides whether a problem is fatal.
 *
 * Returns null when the hook is not declared. Otherwise returns
 * { hookRel, ran, error, output }: `error` is null on exit 0; `ran` tells
 * whether a child process was attempted (path problems are reported before).
 */
function runLifecycleHook(ctx, hookName, deps = {}, directory = ctx.skillDir) {
  if (!directory) return null;
  const spawn = deps.spawnSync ?? spawnSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  const parsed = parseSkillMd(directory);
  const hookRel = parsed?.frontmatter?.lifecycle?.hooks?.[hookName];
  if (!hookRel) return null;

  const hookPath = path.resolve(directory, hookRel);
  const hookRelativePath = path.relative(directory, hookPath);
  if (hookRelativePath.startsWith('..') || path.isAbsolute(hookRelativePath)) {
    return { hookRel, ran: false, error: `hook path escapes skill directory: ${hookRel}` };
  }
  if (!exists(hookPath)) {
    return { hookRel, ran: false, error: `hook not found: ${hookRel}` };
  }

  const realSkillDir = fs.realpathSync(directory);
  const realHookPath = fs.realpathSync(hookPath);
  const realHookRelativePath = path.relative(realSkillDir, realHookPath);
  if (realHookRelativePath.startsWith('..') || path.isAbsolute(realHookRelativePath)) {
    return { hookRel, ran: false, error: `hook path escapes skill directory: ${hookRel}` };
  }

  let command;
  try { command = componentNodeCommand(ZYLOS_DIR, ctx.component, directory, hookPath); }
  catch (error) { return { hookRel, ran: false, error: error.message }; }
  const child = spawn(command.file, command.args, {
    detached: command.args[0] !== hookPath,
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const hookStdout = child.stdout || '';
  const hookStderr = child.stderr || '';
  if (!ctx.jsonOutput) {
    if (hookStdout) stdout.write(hookStdout);
    if (hookStderr) stderr.write(hookStderr);
  }

  const output = {
    stdout: truncateHookOutput(hookStdout),
    stderr: truncateHookOutput(hookStderr),
  };

  if (child.error) {
    return { hookRel, ran: true, error: child.error.message, output };
  }
  if (child.status !== 0) {
    const detail = hookStderr.trim() || hookStdout.trim() || `exit code ${child.status}`;
    return { hookRel, ran: true, error: truncateHookOutput(detail), output };
  }
  return { hookRel, ran: true, error: null, output };
}

/**
 * Step 0: run the staged version's pre-upgrade hook (fatal).
 *
 * Runs after step 1 stops the service and before the filesystem backup.
 * Returns null when no hook is declared.
 */
function step0_runPreUpgradeHook(ctx, deps = {}) {
  const startTime = Date.now();
  const hook = runLifecycleHook(ctx, 'pre-upgrade', deps, ctx.tempDir ?? null);
  if (!hook) return null;
  if (hook.error) {
    return { step: 0, name: 'pre_upgrade_hook', status: 'failed', message: hook.hookRel, error: `pre-upgrade hook failed: ${hook.error}`, output: hook.output, duration: Date.now() - startTime };
  }
  return { step: 0, name: 'pre_upgrade_hook', status: 'done', message: hook.hookRel, output: hook.output, duration: Date.now() - startTime };
}

/**
 * Step 7: run post-upgrade hook (non-fatal).
 *
 * A hook warning lets subsequent upgrade steps run without triggering rollback.
 */
export function step7_runPostUpgradeHook(ctx, deps = {}) {
  const startTime = Date.now();
  const hook = runLifecycleHook(ctx, 'post-upgrade', deps);
  if (!hook) {
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: 'no post-upgrade hook', duration: Date.now() - startTime };
  }
  if (hook.error !== null) {
    return {
      step: 7, name: 'post_upgrade_hook', status: 'warning', message: hook.hookRel,
      ran: hook.ran, hookPath: hook.hookRel, error: truncateHookOutput(hook.error).slice(0, 1000),
      ...(hook.output && { output: hook.output }), duration: Date.now() - startTime,
    };
  }
  return { step: 7, name: 'post_upgrade_hook', status: 'done', message: hook.hookRel, output: hook.output, duration: Date.now() - startTime };
}

function truncateHookOutput(value, maxLength = 1000) {
  if (!value) return '';
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

/**
 * Step 8: restart PM2 service (if it was running before upgrade)
 */
export function step8_startService(ctx, deps = {}) {
  const startTime = Date.now();

  if (!ctx.serviceWasRunning) {
    return { step: 8, name: 'start_service', status: 'skipped', message: 'was not running', duration: Date.now() - startTime };
  }

  const parsed = parseSkillMd(ctx.skillDir);
  const service = parsed?.frontmatter?.lifecycle?.service;
  const serviceName = service?.name || `zylos-${ctx.component}`;
  ctx.serviceRestartAttempt = serviceName;

  try {
    startComponentService(ctx, service, deps);
    ctx.serviceStarted = serviceName;
    return { step: 8, name: 'start_service', status: 'done', message: serviceName, duration: Date.now() - startTime };
  } catch (err) {
    // A failed pm2 command (stderr discarded) has an exit status and no useful message.
    const reason = err.status === undefined ? `: ${err.message}` : '';
    return { step: 8, name: 'start_service', status: 'failed', error: `Failed to restart ${serviceName}${reason}`, duration: Date.now() - startTime };
  }
}

// ---------------------------------------------------------------------------
// Public: rollback
// ---------------------------------------------------------------------------

/**
 * Rollback from .backup/ directory.
 *
 * @param {object} ctx - Upgrade context
 * @param {object} [deps] - Injectable dependencies (testing seam)
 * @returns {object[]} Array of rollback action results
 */
export function rollback(ctx, deps = {}) {
  const results = [];

  if (ctx.backupDir && fs.existsSync(ctx.backupDir)) {
    const oldLifecycle = parseSkillMd(ctx.backupDir)?.frontmatter?.lifecycle;
    const oldService = oldLifecycle?.service?.name || `zylos-${ctx.component}`;
    const serviceNames = [...new Set([oldService, ctx.serviceRestartAttempt].filter(Boolean))];
    if (ctx.serviceRestartAttempt) {
      try {
        stopPm2Service(ctx.serviceRestartAttempt, deps.execFileSync);
      } catch (err) {
        results.push({ action: 'stop_upgraded_service', success: false, error: `Recovery blocked: ${err.message}` });
        results.push(keepServicesStopped(serviceNames));
        return results;
      }
    }

    try {
      const hook = runLifecycleHook(ctx, 'rollback', deps, ctx.tempDir ?? null);
      if (hook?.error) throw new Error(hook.error);
      if (hook) results.push({ action: 'rollback_hook', success: true });
    } catch (err) {
      results.push({ action: 'rollback_hook', success: false, error: err.message });
    }

    // Restore files from backup, including removing files added by the failed upgrade.
    try {
      syncTree(ctx.backupDir, ctx.skillDir, { excludes: ['node_modules', '.backup', '.zylos'] });
      results.push({ action: 'restore_files', success: true });
    } catch (err) {
      results.push({ action: 'restore_files', success: false, error: err.message });
    }

    // Restore dependencies
    const packageJson = path.join(ctx.skillDir, 'package.json');
    if (fs.existsSync(packageJson)) {
      try {
        const args = ['install', '--omit=dev'];
        if (componentSandboxSelected(ZYLOS_DIR, ctx.component)) args.push('--ignore-scripts');
        execFileSync(toolPath('npm'), args, {
          cwd: ctx.skillDir,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        results.push({ action: 'restore_dependencies', success: true });
      } catch (err) {
        results.push({ action: 'restore_dependencies', success: false, error: err.message });
      }
    }

    if (results.some(result => !result.success)) {
      results.push(keepServicesStopped(serviceNames));
      return results;
    }
  }

  // Restart service if it was running
  if (ctx.serviceWasRunning) {
    const parsed = parseSkillMd(ctx.skillDir);
    try {
      // Recreating the process drops the definition step 8 loaded from the new
      // version. Saving keeps the recreated process across `pm2 resurrect`.
      startComponentService(ctx, parsed?.frontmatter?.lifecycle?.service, deps);
      savePm2ProcessList({ save: () => runPm2Save() });
      results.push({ action: 'restart_service', success: true });
    } catch (err) {
      results.push({ action: 'restart_service', success: false, error: err.message });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Public: runUpgrade
// ---------------------------------------------------------------------------

/**
 * Run the 9-step upgrade pipeline (mechanical operations only).
 * Lock must be acquired by caller (component.js).
 *
 * @param {string} component
 * @param {{ tempDir: string, newVersion: string }} opts
 * @returns {object} Upgrade result
 */
export function runUpgrade(component, { tempDir, newVersion, mode, jsonOutput, onStep } = {}) {
  const ctx = createContext(component, { tempDir, newVersion, mode, jsonOutput });

  if (!fs.existsSync(ctx.skillDir)) {
    return {
      action: 'upgrade',
      component,
      success: false,
      error: `Component directory not found: ${ctx.skillDir}`,
      steps: [],
    };
  }

  // This is the only new fatal Caddy condition. Check before step 1 stops the
  // service or any installed file is changed, regardless of new http_routes.
  const markerCheck = checkCaddyRouteMarkers(component);
  if (!markerCheck.success) {
    return {
      action: 'upgrade', component, success: false, failedStep: 0,
      error: markerCheck.error, steps: [], rollback: { performed: false, steps: [] },
    };
  }

  try {
    readProvides(ctx.tempDir);
  } catch (error) {
    return { action: 'upgrade', component, success: false, failedStep: 0, error: error.message, steps: [] };
  }

  // Record current version
  ctx.from = readComponentVersion(ctx.skillDir);
  ctx.to = newVersion || null;

  const steps = [
    step1_stopService,
    step0_runPreUpgradeHook,
    step2_backup,
    step3_smartMerge,
    step4_npmInstall,
    step5_generateManifest,
    step6_updateCaddyRoutes,
    step7_runPostUpgradeHook,
    step8_startService,
    step9_commitBaseline,
  ];

  const total = steps.length - 1; // The optional pre-upgrade hook is step 0.

  let failedStep = null;

  for (const stepFn of steps) {
    const result = stepFn(ctx);
    if (!result) continue;
    result.total = total;
    ctx.steps.push(result);
    if (onStep) onStep(result);

    if (result.status === 'failed') {
      failedStep = result;
      ctx.error = result.error;
      break;
    }
  }

  // If failed, rollback
  if (failedStep) {
    const performed = failedStep.step > 1 || ctx.serviceStopped;
    const rollbackResults = performed ? rollback(ctx) : [];
    return {
      action: 'upgrade',
      component,
      success: false,
      from: ctx.from,
      to: null,
      failedStep: failedStep.step,
      error: failedStep.error,
      steps: ctx.steps,
      rollback: { performed, steps: rollbackResults },
    };
  }

  // Success — persist the started service, then read the new version and SKILL.md metadata
  const warnings = [];
  if (ctx.serviceStarted) {
    const warning = saveUpgradedService(ctx.serviceStarted);
    if (warning) warnings.push(warning);
  }
  if (ctx.steps.some(step => step.name === 'post_upgrade_hook' && step.status === 'warning')) {
    warnings.push('Post-upgrade hook did not complete successfully (see the post_upgrade_hook step). ' +
      'The new version is installed, but the component may need attention, such as configuration the hook should have migrated.');
  }
  ctx.to = readComponentVersion(ctx.skillDir) || ctx.to;

  // Include SKILL.md metadata for Claude (hooks, config, service info)
  const skillMeta = parseSkillMd(ctx.skillDir);
  const fm = skillMeta?.frontmatter || {};
  const lifecycle = fm.lifecycle || {};
  const hooks = lifecycle.hooks || {};
  const config = fm.config || {};

  // Extract Caddy result from steps
  const caddyStep = ctx.steps.find(s => s.name === 'caddy_routes');
  const caddyResult = caddyStep?.caddy
    ? { ...caddyStep.caddy, status: caddyStep.status }
    : (caddyStep ? { action: caddyStep.message, status: caddyStep.status } : null);

  return {
    action: 'upgrade',
    component,
    success: true,
    from: ctx.from,
    to: ctx.to,
    steps: ctx.steps,
    backupDir: ctx.backupDir,
    commandBins: ctx.commandBins,
    skill: {
      hooks: Object.keys(hooks).length > 0 ? hooks : null,
      config: Object.keys(config).length > 0 ? config : null,
      service: lifecycle.service || null,
      caddy: caddyResult,
    },
    mergeConflicts: ctx.mergeConflicts.length > 0 ? ctx.mergeConflicts : null,
    mergedFiles: ctx.mergedFiles.length > 0 ? ctx.mergedFiles : null,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
