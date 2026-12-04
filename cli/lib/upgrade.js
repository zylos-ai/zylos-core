import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
/**
 * Core upgrade logic for components.
 * Uses staged component sources and filesystem-based backup/rollback.
 * Git is required only for Git repository sources.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { SKILLS_DIR, COMPONENTS_DIR } from './config.js';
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
import { smartSync, formatMergeResult } from './smart-merge.js';
import { restartFromEcosystem, restartManagedProcess } from './pm2.js';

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
  const dataDir = path.resolve(COMPONENTS_DIR, component);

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

/**
 * Step 1: stop PM2 service
 */
function step1_stopService(ctx) {
  const startTime = Date.now();
  const parsed = parseSkillMd(ctx.skillDir);
  const serviceName = parsed?.frontmatter?.lifecycle?.service?.name || `zylos-${ctx.component}`;

  try {
    const output = execSync('pm2 jlist 2>/dev/null', { encoding: 'utf8' });
    const processes = JSON.parse(output);
    const service = processes.find(p => p.name === serviceName);

    if (!service) {
      ctx.serviceExists = false;
      return { step: 1, name: 'stop_service', status: 'skipped', message: 'no service', duration: Date.now() - startTime };
    }

    ctx.serviceExists = true;
    ctx.serviceWasRunning = service.pm2_env?.status === 'online';

    if (!ctx.serviceWasRunning) {
      return { step: 1, name: 'stop_service', status: 'skipped', message: 'not running', duration: Date.now() - startTime };
    }

    execFileSync('pm2', ['stop', serviceName], { stdio: 'pipe' });
    ctx.serviceStopped = true;

    return { step: 1, name: 'stop_service', status: 'done', message: serviceName, duration: Date.now() - startTime };
  } catch {
    return { step: 1, name: 'stop_service', status: 'skipped', message: 'pm2 not available', duration: Date.now() - startTime };
  }
}

const DATA_PREFIX = 'data://';
const SQLITE_SIDECARS = ['-wal', '-shm'];

function dataEntryStat(filename) {
  try {
    return fs.lstatSync(filename, { throwIfNoEntry: false });
  } catch (err) {
    if (err.code === 'ENOTDIR' || err.code === 'ENAMETOOLONG') return undefined;
    throw err;
  }
}

// Check every parent without following links, including dangling links.
function hasSafeDataParents(dataDir, relative) {
  let parent = dataDir;
  const segments = relative.split(path.sep);
  for (const segment of segments) {
    const stat = dataEntryStat(parent);
    if (stat && !stat.isDirectory()) return false;
    parent = path.join(parent, segment);
  }
  return true;
}

function backupComponentData(ctx, backupDir) {
  const files = new Set();
  const absentSidecars = new Set();
  for (const dir of [ctx.skillDir, ctx.tempDir]) {
    if (!dir) continue;
    const preserve = parseSkillMd(dir)?.frontmatter?.lifecycle?.preserve;
    if (!Array.isArray(preserve)) continue;
    for (const entry of preserve) {
      if (typeof entry !== 'string' || !entry.startsWith(DATA_PREFIX)) continue;
      const declared = entry.slice(DATA_PREFIX.length);
      if (!declared || declared.includes('\0') || path.isAbsolute(declared)) continue;
      const relative = path.relative(ctx.dataDir, path.resolve(ctx.dataDir, declared));
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      if (!hasSafeDataParents(ctx.dataDir, relative) ||
          !dataEntryStat(path.join(ctx.dataDir, relative))?.isFile()) continue;

      files.add(relative);
      for (const suffix of SQLITE_SIDECARS) {
        const sidecar = relative + suffix;
        const stat = dataEntryStat(path.join(ctx.dataDir, sidecar));
        if (stat?.isFile()) files.add(sidecar);
        if (!stat) absentSidecars.add(sidecar);
      }
    }
  }

  if (!files.size) return null;
  if (ctx.serviceWasRunning && !ctx.serviceStopped) {
    throw new Error('Could not stop the component service for data backup');
  }

  // Keep any component-owned entry with the same name in the code backup.
  let directory = '_datadir';
  while (dataEntryStat(path.join(backupDir, directory))) directory += '_';
  const dataBackupDir = path.join(backupDir, directory);
  fs.mkdirSync(dataBackupDir, { mode: 0o700 });
  for (const file of files) {
    const destination = path.join(dataBackupDir, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(ctx.dataDir, file), destination, fs.constants.COPYFILE_EXCL);
  }
  return { directory, files, absentSidecars };
}

function restoreComponentData(ctx) {
  const { directory, files, absentSidecars } = ctx.dataBackup;
  const dataBackupDir = path.join(ctx.backupDir, directory);
  const restorePaths = new Set([...files, ...absentSidecars]);
  for (const file of restorePaths) {
    if (!hasSafeDataParents(ctx.dataDir, file)) {
      throw new Error(`Unsafe component data path during rollback: ${file}`);
    }
    const destination = path.join(ctx.dataDir, file);
    if (files.has(file)) {
      const parent = path.dirname(destination);
      fs.mkdirSync(parent, { recursive: true });
      const realParent = fs.realpathSync(parent);
      const staging = fs.mkdtempSync(path.join(realParent, '.restore-'));
      try {
        const stagedFile = path.join(staging, 'file');
        fs.copyFileSync(path.join(dataBackupDir, file), stagedFile);
        // Replace the entry itself, including any link created by the upgrade.
        fs.renameSync(stagedFile, destination);
      } finally {
        removeOwnedTree(realParent, staging);
      }
    } else if (dataEntryStat(destination)) {
      fs.unlinkSync(destination);
    }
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
    ctx.dataBackup = backupComponentData(ctx, backupDir);

    ctx.backupDir = backupDir;
    const message = ctx.dataBackup
      ? `${timestamp} (${ctx.dataBackup.files.size} data files)`
      : timestamp;
    return { step: 2, name: 'backup', status: 'done', message, duration: Date.now() - startTime };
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
    execSync('npm install --omit=dev', {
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
    saveMergeBaseline(ctx.skillDir, ctx.tempDir, ctx.nextManifest);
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
    if (httpRoutes != null && !Array.isArray(httpRoutes)) {
      const notice = `Could not reconcile Caddy routes for ${ctx.component}: http_routes must be an array.`;
      return { step: 6, name: 'caddy_routes', status: 'skipped', message: 'invalid http_routes', notice, caddy: { action: 'skipped', notice }, duration: Date.now() - startTime };
    }

    if (!httpRoutes || httpRoutes.length === 0) {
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

    const result = (deps.applyCaddyRoutes || applyCaddyRoutes)(ctx.component, httpRoutes);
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
 * Step 7: run post-upgrade hook (non-fatal).
 *
 * Mirrors the post-install soft-failure pattern in cli/commands/add.js: hook
 * problems are reported as 'skipped' (not 'failed') so they never trigger a
 * rollback of an otherwise-successful upgrade.
 */
export function step7_runPostUpgradeHook(ctx, deps = {}) {
  const startTime = Date.now();
  const spawn = deps.spawnSync ?? spawnSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  const parsed = parseSkillMd(ctx.skillDir);
  const hookRel = parsed?.frontmatter?.lifecycle?.hooks?.['post-upgrade'];
  if (!hookRel) {
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: 'no post-upgrade hook', duration: Date.now() - startTime };
  }

  const hookPath = path.resolve(ctx.skillDir, hookRel);
  const hookRelativePath = path.relative(ctx.skillDir, hookPath);
  if (hookRelativePath.startsWith('..') || path.isAbsolute(hookRelativePath)) {
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: `hook path escapes skill directory: ${hookRel}`, duration: Date.now() - startTime };
  }
  if (!exists(hookPath)) {
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: `hook not found: ${hookRel}`, duration: Date.now() - startTime };
  }

  const realSkillDir = fs.realpathSync(ctx.skillDir);
  const realHookPath = fs.realpathSync(hookPath);
  const realHookRelativePath = path.relative(realSkillDir, realHookPath);
  if (realHookRelativePath.startsWith('..') || path.isAbsolute(realHookRelativePath)) {
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: `hook path escapes skill directory: ${hookRel}`, duration: Date.now() - startTime };
  }

  const child = spawn(process.execPath, [hookPath], {
    cwd: ctx.skillDir,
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
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: `hook had issues (non-fatal): ${child.error.message}`, output, duration: Date.now() - startTime };
  }
  if (child.status !== 0) {
    const detail = hookStderr.trim() || hookStdout.trim() || `exit code ${child.status}`;
    return { step: 7, name: 'post_upgrade_hook', status: 'skipped', message: `hook had issues (non-fatal): ${truncateHookOutput(detail)}`, output, duration: Date.now() - startTime };
  }
  return { step: 7, name: 'post_upgrade_hook', status: 'done', message: hookRel, output, duration: Date.now() - startTime };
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
  const exec = deps.execSync ?? execSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const restartManaged = deps.restartManagedProcess ?? restartManagedProcess;
  const restartViaEcosystem = deps.restartFromEcosystem ?? restartFromEcosystem;

  if (!ctx.serviceWasRunning) {
    return { step: 8, name: 'start_service', status: 'skipped', message: 'was not running', duration: Date.now() - startTime };
  }

  const parsed = parseSkillMd(ctx.skillDir);
  const serviceName = parsed?.frontmatter?.lifecycle?.service?.name || `zylos-${ctx.component}`;
  const ecosystemPath = path.join(ctx.skillDir, 'ecosystem.config.cjs');
  // A restart may start the service and then fail while saving the PM2 list.
  ctx.serviceRestartAttempt = serviceName;

  try {
    restartManaged(serviceName, { ecosystemPath, stdio: 'pipe', save: true });
    return { step: 8, name: 'start_service', status: 'done', message: serviceName, duration: Date.now() - startTime };
  } catch {
    // If the process disappeared from PM2 between step1 and step8, retry via
    // the component ecosystem so PM2 reloads the current service definition.
    try {
      if (!exists(ecosystemPath)) {
        throw new Error(`ecosystem config not found: ${ecosystemPath}`);
      }
      try { exec(`pm2 delete "${serviceName}" 2>/dev/null`, { stdio: 'pipe' }); } catch {}
      restartViaEcosystem([serviceName], { ecosystemPath, stdio: 'pipe', save: true });
      return { step: 8, name: 'start_service', status: 'done', message: `${serviceName} (restarted from ecosystem)`, duration: Date.now() - startTime };
    } catch {
      return { step: 8, name: 'start_service', status: 'failed', error: `Failed to restart ${serviceName}`, duration: Date.now() - startTime };
    }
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
  if (ctx.dataBackup && ctx.serviceRestartAttempt) {
    try {
      const execFile = deps.execFileSync ?? execFileSync;
      execFile('pm2', ['stop', ctx.serviceRestartAttempt], { stdio: 'pipe' });
      results.push({ action: 'stop_service', success: true });
    } catch (err) {
      results.push({ action: 'stop_service', success: false, error: err.message });
      return results;
    }
  }
  let dataRestored = !ctx.dataBackup;

  // Restore files from backup (--delete removes files added by the failed upgrade)
  if (ctx.backupDir && fs.existsSync(ctx.backupDir)) {
    try {
      syncTree(ctx.backupDir, ctx.skillDir, {
        excludes: ['node_modules', '.backup', '.zylos'],
        sourceExcludes: ctx.dataBackup ? [ctx.dataBackup.directory] : [],
      });
      results.push({ action: 'restore_files', success: true });
    } catch (err) {
      results.push({ action: 'restore_files', success: false, error: err.message });
    }

    if (ctx.dataBackup) {
      try {
        restoreComponentData(ctx);
        dataRestored = true;
        results.push({ action: 'restore_data', success: true });
      } catch (err) {
        results.push({ action: 'restore_data', success: false, error: err.message });
      }
    }

    // Restore dependencies
    const packageJson = path.join(ctx.skillDir, 'package.json');
    if (fs.existsSync(packageJson)) {
      try {
        execSync('npm install --omit=dev', {
          cwd: ctx.skillDir,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        results.push({ action: 'restore_dependencies', success: true });
      } catch (err) {
        results.push({ action: 'restore_dependencies', success: false, error: err.message });
      }
    }
  }

  // Restart service if it was running
  if (ctx.serviceWasRunning && dataRestored) {
    const restartManaged = deps.restartManagedProcess ?? restartManagedProcess;
    const parsed = parseSkillMd(ctx.skillDir);
    const serviceName = parsed?.frontmatter?.lifecycle?.service?.name || `zylos-${ctx.component}`;
    const ecosystemPath = path.join(ctx.skillDir, 'ecosystem.config.cjs');
    try {
      // save: true persists the PM2 dump so the rolled-back service survives a
      // reboot. Without it, a recreated process (pm2 delete + start) lives only
      // in memory and is lost on the next `pm2 resurrect`.
      restartManaged(serviceName, { ecosystemPath, stdio: 'pipe', save: true });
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

  // Record current version
  ctx.from = readComponentVersion(ctx.skillDir);
  ctx.to = newVersion || null;

  const steps = [
    step1_stopService,
    step2_backup,
    step3_smartMerge,
    step4_npmInstall,
    step5_generateManifest,
    step6_updateCaddyRoutes,
    step7_runPostUpgradeHook,
    step8_startService,
    step9_commitBaseline,
  ];

  const total = steps.length;
  let failedStep = null;

  for (const stepFn of steps) {
    const result = stepFn(ctx);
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
    const rollbackResults = rollback(ctx);
    return {
      action: 'upgrade',
      component,
      success: false,
      from: ctx.from,
      to: null,
      failedStep: failedStep.step,
      error: failedStep.error,
      steps: ctx.steps,
      rollback: { performed: true, steps: rollbackResults },
    };
  }

  // Success — read the new version and SKILL.md metadata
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
    skill: {
      hooks: Object.keys(hooks).length > 0 ? hooks : null,
      config: Object.keys(config).length > 0 ? config : null,
      service: lifecycle.service || null,
      caddy: caddyResult,
    },
    mergeConflicts: ctx.mergeConflicts.length > 0 ? ctx.mergeConflicts : null,
    mergedFiles: ctx.mergedFiles.length > 0 ? ctx.mergedFiles : null,
  };
}
