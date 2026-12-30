import { notifyOwner } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { migrateCommandEntries } from './migrate-command-entries.js';
import { toolPath, shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { sandboxGatewayNeeded, sandboxGatewayHealth, stopSandboxGatewayIfIdle } from './sandbox/gateway-lifecycle.js';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { writeCorePackageLocation } from './core-package-location.js';
import { migrateModelThresholds } from './model-rotation-thresholds.js';
/**
 * Self-upgrade logic for zylos-core itself.
 * Downloads new version via GitHub tarball, syncs Core Skills with
 * manifest-based preservation, and runs npm install -g from local path.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { readZylosConfigOrThrow, SKILLS_DIR, ZYLOS_DIR } from './config.js';
import { downloadArchive, downloadBranch } from './download.js';
import { generateManifest, saveMergeBaseline } from './manifest.js';
import { fetchRawFile, fetchLatestTag, fetchExactTag, compareSemverDesc, sanitizeError } from './github.js';
import { copyTree } from './fs-utils.js';
import { smartSync, formatMergeResult } from './smart-merge.js';
import { parseSemver, compareSemver } from './semver.js';
import { getAllowedTmpRoots } from './upgrade.js';
import { getCoreEcosystemPath, createPm2Helpers, deletePm2Process, ecosystemServiceGroups } from './pm2.js';
import { collectPm2Snapshot } from './pm2-snapshot.js';
import { ensurePm2LogRotate, describeLogRotateDefaults, logRotateFailureWarning } from './pm2-logrotate.js';
import { assertDashboardUninstalled as assertIndependentDashboardUninstalled, probeCoreDbVersions, inspectCoreManagesDashboardDb } from './core-db-backup.js';
import { recovery, protectedDataReady, protectedSuccess, maintenance, maintenanceFor } from './upgrade-protection.js';
import { loadSnapshotManifest } from './upgrade-snapshot-manifest.js';
import { updateZylosConfigLocked } from './config.js';
import { createMigration } from './memory-migration.js';
import { archiveRetiredRuntimeFiles, archiveLegacyInbox, archiveLegacyState } from './archive-legacy-memory.js';
import { requestRuntimeRestart } from './request-runtime-restart.js';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { classifyCutoff, commitCutoff } from './upgrade-cutoff.js';
import { loadPostUpgradeSync, preparePostCutoff, publishPostCutoff,
  finishUpgradeUserInstructions } from './upgrade-post-cutoff.js';
import { relocateLegacyUserInstructions } from './runtime/shared/instruction-paths.js';
import { prepareUpgradeRuntime, prepareUpgradeRuntimeClis } from './upgrade-runtime-preparation.js';
import { upgradeFailureCode } from './upgrade-admission.js';
import { finalizeWebConsoleRemoval, webConsoleRemovalNotice } from './web-console-finalize.js';
import { installationModes } from './installation-modes.js';
import { getCurrentVersion } from './core-version.js';

export { getCurrentVersion } from './core-version.js';

const REPO = 'zylos-ai/zylos-core';
const SANDBOX_GATEWAY = 'sandbox-gateway';
const { waitForSandboxGateway } = maintenance;

// ---------------------------------------------------------------------------
// Version helpers
// ---------------------------------------------------------------------------

/** Local explicit-target guard; safe to call before recovery or remote access. */
export function checkCoreTargetVersion(version) {
  const target = parseSemver(version);
  if (!target) {
    return { success: false, error: 'invalid_version', message: 'Invalid --version: use a full SemVer without a v prefix, for example --version 1.0.0.' };
  }
  const current = getCurrentVersion();
  const installed = current.success && parseSemver(current.version);
  if (!installed) {
    return { success: false, error: 'version_not_found', message: current.error || 'Installed version is not valid SemVer.' };
  }
  const comparison = compareSemver(target, installed);
  if (comparison < 0) {
    return { success: false, error: 'downgrade_refused', message: `Cannot downgrade zylos-core from ${current.version} to ${version}.` };
  }
  return { success: true, current: current.version, latest: version, hasUpdate: comparison > 0 };
}

/**
 * Get latest zylos-core version from GitHub.
 * Uses tag-based detection within the installed major version.
 * Falls back to package.json on a branch when --branch is specified.
 *
 * @param {object} [opts]
 * @param {string} [opts.branch] - Branch to read from (reads package.json from branch)
 * @param {boolean} [opts.beta=false] - Include prerelease (beta) tags
 */
function getLatestVersion({ branch, beta = false, currentVersion } = {}) {
  // When --branch is specified, read package.json from that branch
  if (branch) {
    try {
      const content = fetchRawFile(REPO, 'package.json', branch);
      const pkg = JSON.parse(content);
      return { success: true, version: pkg.version };
    } catch (err) {
      return { success: false, error: `Cannot fetch latest version: ${sanitizeError(err.message)}` };
    }
  }

  // Default: select across tags within the installed major version.
  try {
    const tagVersion = fetchLatestTag(REPO, { includePrerelease: beta, major: currentVersion.replace(/^v/, '').split('.')[0] });
    if (tagVersion) {
      return { success: true, version: tagVersion };
    }
    if (beta) return { success: false, error: 'No release tags found' };
    return { success: true, version: currentVersion };
  } catch (err) {
    return { success: false, error: `Cannot fetch latest version: ${sanitizeError(err.message)}` };
  }
}

// ---------------------------------------------------------------------------
// Public: checkForCoreUpdates
// ---------------------------------------------------------------------------

/**
 * Check if zylos-core has updates available.
 *
 * @param {object} [opts]
 * @param {string} [opts.branch] - Branch to compare against
 * @param {boolean} [opts.beta=false] - Include prerelease (beta) versions
 * @param {string} [opts.version] - Explicit SemVer target with an exact v-prefixed tag
 * @returns {object} { success, hasUpdate, current, latest }
 */
export function checkForCoreUpdates({ branch, beta = false, version } = {}) {
  if (version !== undefined) {
    if (branch || beta) {
      return { success: false, error: 'invalid_args', message: '--version cannot be combined with --branch or --beta.' };
    }
    const target = checkCoreTargetVersion(version);
    if (!target.success || !target.hasUpdate) return target;
    try {
      if (!fetchExactTag(REPO, `v${version}`)) {
        return { success: false, error: 'tag_not_found', message: `Release tag v${version} does not exist.` };
      }
    } catch (err) {
      return { success: false, error: 'remote_version_failed', message: sanitizeError(err.message) };
    }
    return target;
  }
  const current = getCurrentVersion();
  if (!current.success) {
    return { success: false, error: 'version_not_found', message: current.error };
  }

  const latest = getLatestVersion({ branch, beta, currentVersion: current.version });
  if (!latest.success) {
    return { success: false, error: 'remote_version_failed', message: latest.error };
  }

  // Use semver comparison (not string inequality) to avoid suggesting downgrades.
  // compareSemverDesc(a, b) > 0 means b is higher than a.
  const hasUpdate = compareSemverDesc(current.version, latest.version) > 0;

  return {
    success: true,
    hasUpdate,
    current: current.version,
    latest: latest.version,
  };
}

// ---------------------------------------------------------------------------
// Public: downloadCoreToTemp
// ---------------------------------------------------------------------------

/**
 * Download a zylos-core version to temp directory.
 *
 * @param {string} version
 * @returns {{ success: boolean, tempDir?: string, error?: string }}
 */
function getWritableTmpBase(prefix = 'zylos-self-upgrade-probe-') {
  let base = os.tmpdir();
  try {
    base = fs.realpathSync(base);
    const probe = fs.mkdtempSync(path.join(base, prefix));
    removeOwnedTree(base, probe);
  } catch {
    // System tmp unavailable — fallback to ~/tmp
    base = path.join(os.homedir(), 'tmp');
    fs.mkdirSync(base, { recursive: true });
    base = fs.realpathSync(base);
  }
  return base;
}

export function downloadCoreToTemp(version, branch) {
  const base = getWritableTmpBase('zylos-self-upgrade-probe-');
  const tempDir = fs.mkdtempSync(path.join(base, 'zylos-self-upgrade-'));

  if (branch) {
    const branchResult = downloadBranch(REPO, branch, tempDir);
    if (!branchResult.success) {
      removeOwnedTree(base, tempDir);
      return { success: false, error: branchResult.error };
    }
    return { success: true, tempDir, commit: branchResult.commit ?? null };
  }

  const result = downloadArchive(REPO, version, tempDir);
  if (!result.success) {
    // A selected release must not silently turn into a different main-branch version.
    removeOwnedTree(base, tempDir);
    return { success: false, error: result.error };
  }

  return { success: true, tempDir };
}

// Ordinary opens never migrate, so an installation already at the latest
// version can still hold older databases. Probe them the way the upgrade entry
// does, against the installed package's schemas. A missing database is not
// pending: its owner's normal creation path builds it at the current layout.
export function pendingDatabaseMigrations({ zylosDir, installedRoot }) {
  const root = fs.realpathSync(zylosDir);
  const driverRoot = path.join(root, '.claude', 'skills');
  const installed = fs.realpathSync(installedRoot);
  const dashboardOwnerManaged = inspectCoreManagesDashboardDb(root, installed, { driverRoot });
  const versions = probeCoreDbVersions(root, installed, { driverRoot, dashboardOwnerManaged });
  if (!Array.isArray(versions?.databases)) throw new Error('Invalid database version probe result');
  return versions.databases.filter(row => row.status === 'present' && row.needsMigration === true);
}

// A same-version upgrade uses the installed package itself as its target, so
// the protected transaction migrates the databases without changing code.
// npm pack ignores node_modules, so they are not copied.
export function copyInstalledCoreToTemp(installedRoot) {
  const base = getWritableTmpBase('zylos-self-upgrade-probe-');
  const tempDir = fs.mkdtempSync(path.join(base, 'zylos-self-upgrade-'));
  try {
    const source = fs.realpathSync(installedRoot);
    fs.cpSync(source, tempDir, { recursive: true, force: true, verbatimSymlinks: true,
      filter: file => !path.relative(source, file).split(path.sep).includes('node_modules') });
    return { success: true, tempDir };
  } catch (error) {
    removeOwnedTree(base, tempDir);
    return { success: false, error: `Installed Core package copy failed: ${error.message}` };
  }
}

// ---------------------------------------------------------------------------
// Public: readChangelog
// ---------------------------------------------------------------------------

/**
 * Read CHANGELOG.md from a directory.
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

// ---------------------------------------------------------------------------
// Core Skills sync
// ---------------------------------------------------------------------------

/**
 * Sync Core Skills from new version to SKILLS_DIR using smart merge.
 *
 * Strategy (per file):
 * - Local unmodified → overwrite with new version
 * - Local modified, new unchanged → keep local
 * - Both changed → try diff3 three-way merge; if conflict → overwrite + backup local
 * - New skill (not installed) → copy fresh
 *
 * No "preserve" — every file gets a definitive outcome.
 * Backup serves as safety net for conflict files.
 *
 * @param {string} newSkillsSrc - Path to skills/ in downloaded temp dir
 * @param {string} [backupBase] - Base directory for conflict backups
 * @param {object} [opts]
 * @param {string} [opts.mode] - 'merge' (default) or 'overwrite'
 * @returns {{ synced: string[], added: string[], merged: string[], deleted: string[], preserved: string[], conflicts: { skill: string, file: string, backupPath: string }[], errors: string[], pendingBaselines: { destDir: string, srcDir: string, manifest: object }[] }}
 */
export function syncCoreSkills(newSkillsSrc, backupBase, opts = {}) {
  const result = { synced: [], added: [], merged: [], deleted: [], preserved: [], conflicts: [], errors: [], pendingBaselines: [] };

  if (!fs.existsSync(newSkillsSrc)) {
    return result;
  }

  if (!fs.existsSync(SKILLS_DIR)) {
    fs.mkdirSync(SKILLS_DIR, { recursive: true });
  }

  const entries = fs.readdirSync(newSkillsSrc, { withFileTypes: true });
  // Publish shared modules before any of their consumers.
  entries.sort((a, b) => Number(b.name === 'comm-bridge') - Number(a.name === 'comm-bridge'));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const skillName = entry.name;
    const srcDir = path.join(newSkillsSrc, skillName);
    const destDir = path.join(SKILLS_DIR, skillName);

    if (!fs.existsSync(destDir)) {
      // New skill — copy entirely and defer its baseline to the outer commit.
      // Manifest is generated from the SOURCE (authoritative package), never
      // from a destDir scan, so pre-existing local files are not absorbed
      // into the ownership record (issue #715).
      try {
        if (opts.transactionId) {
          if(!opts.transactionDir)throw Error('protected new core deployment requires transaction directory');
          const journal=maintenance.read(path.join(opts.transactionDir,'journal.json'));
          const staging=path.join(opts.transactionDir,'new-core',skillName);
          journal.coreCreation ||= {};
          journal.coreCreation[skillName]={staging,target:destDir,published:false};
          maintenance.update(opts.transactionDir,journal);
          if(fs.existsSync(staging))throw Error('new core staging already exists');
          fs.cpSync(srcDir,staging,{recursive:true,verbatimSymlinks:true});
          const metadata=path.join(staging,'.zylos');
          let metadataStat;try{metadataStat=fs.lstatSync(metadata);}catch(error){if(error.code!=='ENOENT')throw error;}
          if(metadataStat)maintenance.privatePath(metadata,{directory:true});
          maintenance.durable(path.join(metadata,'upgrade-owner.json'),{transactionId:opts.transactionId});
          maintenance.fsyncTree(staging);
          fs.renameSync(staging,destDir);
          maintenance.fsyncDir(path.dirname(staging));maintenance.fsyncDir(path.dirname(destDir));
          journal.coreCreation[skillName].published=true;maintenance.update(opts.transactionDir,journal);
        } else copyTree(srcDir, destDir);
        result.pendingBaselines.push({ destDir, srcDir, manifest: generateManifest(srcDir) });
        result.added.push(skillName);
      } catch (err) {
        result.errors.push(`${skillName}: ${err.message}`);
      }
      continue;
    }

    // Existing skill — smart merge
    try {
      const skillBackupDir = backupBase ? path.join(backupBase, skillName) : null;
      const mergeResult = smartSync(srcDir, destDir, {
        backupDir: skillBackupDir,
        mode: opts.mode,
      });

      // Aggregate results
      if (mergeResult.overwritten.length || mergeResult.added.length || mergeResult.deleted.length
          || mergeResult.preserved.length) {
        result.synced.push(skillName);
      }
      if (mergeResult.merged.length) {
        result.merged.push(...mergeResult.merged.map(f => `${skillName}/${f}`));
      }
      if (mergeResult.deleted.length) {
        result.deleted.push(...mergeResult.deleted.map(f => `${skillName}/${f}`));
      }
      if (mergeResult.preserved.length) {
        result.preserved.push(...mergeResult.preserved.map(f => `${skillName}/${f}`));
      }
      if (mergeResult.conflicts.length) {
        for (const c of mergeResult.conflicts) {
          result.conflicts.push({ skill: skillName, file: c.file, backupPath: c.backupPath });
        }
      }
      if (mergeResult.errors.length) {
        result.errors.push(...mergeResult.errors.map(e => `${skillName}: ${e}`));
      } else {
        result.pendingBaselines.push({ destDir, srcDir, manifest: mergeResult.nextManifest });
      }

    } catch (err) {
      result.errors.push(`${skillName}: ${err.message}`);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Template helpers
// ---------------------------------------------------------------------------

/**
 * List all files in templates/ directory recursively.
 * Returns relative paths for Claude to compare with local structure.
 */
function listTemplateFiles(templatesDir) {
  const files = [];
  if (!templatesDir) return files;
  if (!fs.existsSync(templatesDir)) return files;

  function walk(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else {
        files.push(rel);
      }
    }
  }

  walk(templatesDir);
  return files;
}


// ---------------------------------------------------------------------------
// 11-step self-upgrade pipeline
// ---------------------------------------------------------------------------

/**
 * Create self-upgrade context.
 */
function createContext({ tempDir, newVersion, mode } = {}) {
  const coreDir = path.join(import.meta.dirname, '..', '..');

  return {
    coreDir,
    tempDir: tempDir && fs.existsSync(tempDir) ? fs.realpathSync(tempDir) : tempDir || null,
    newVersion: newVersion || null,
    mode: mode || 'merge',
    // State tracking
    backupDir: null,
    servicesStopped: [],
    servicesWereRunning: [],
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

/**
 * Step 5: sync Core Skills (smart merge — no preserve)
 */
export function step5_syncCoreSkills(ctx, deps = {}) {
  const startTime = Date.now();
  const fsApi = deps.fs ?? fs;
  const zylosDir = deps.zylosDir ?? ctx.zylosDir ?? ZYLOS_DIR;
  const syncCoreSkillsFn = deps.syncCoreSkills ?? syncCoreSkills;

  for (const { file } of installationModes(zylosDir, { fix: true })) {
    console.warn(`Check permissions on ${file}`);
  }

  const newSkillsSrc = path.join(ctx.tempDir, 'skills');
  if (!fsApi.existsSync(newSkillsSrc)) {
    return { step: 5, name: 'sync_core_skills', status: 'skipped', message: 'no skills in new version', duration: Date.now() - startTime };
  }

  try {
    // Conflict backups are durable user-recovery artifacts. Keep them outside
    // the temporary transaction snapshot, which the non-JSON success path
    // removes after the upgrade commits.
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const conflictBackupDir = path.join(zylosDir, '.backup', timestamp, 'conflicts');
    const syncResult = syncCoreSkillsFn(newSkillsSrc, conflictBackupDir, { mode: ctx.mode, transactionId: ctx.transactionId, transactionDir:ctx.transactionDir });

    const parts = [];
    if (syncResult.synced.length) parts.push(`${syncResult.synced.length} synced`);
    if (syncResult.added.length) parts.push(`${syncResult.added.length} added`);
    if (syncResult.merged.length) parts.push(`${syncResult.merged.length} merged`);
    if (syncResult.deleted.length) parts.push(`${syncResult.deleted.length} deleted`);
    if (syncResult.preserved.length) parts.push(`${syncResult.preserved.length} preserved`);
    if (syncResult.conflicts.length) parts.push(`${syncResult.conflicts.length} conflicts`);
    if (syncResult.errors.length) parts.push(`${syncResult.errors.length} errors`);
    const summary = parts.join(', ') || 'no changes';
    const conflictPaths = syncResult.conflicts.map(({ skill, file, backupPath }) =>
      `${skill}/${file} -> ${backupPath}`
    );
    const msg = conflictPaths.length > 0
      ? `${summary}; backups: ${conflictPaths.join('; ')}`
      : summary;

    // Store conflicts on ctx for the final result
    ctx.mergeConflicts = syncResult.conflicts;
    ctx.mergedFiles = syncResult.merged;
    ctx.pendingBaselines = syncResult.pendingBaselines;

    if (syncResult.errors.length > 0) {
      return { step: 5, name: 'sync_core_skills', status: 'failed', error: syncResult.errors.join('; '), duration: Date.now() - startTime };
    }

    try {
      (deps.writeCorePackageLocation ?? writeCorePackageLocation)({
        skillDir: path.join(zylosDir, '.claude/skills/comm-bridge'),
        packageRoot: ctx.packageRoot || ctx.coreDir,
      });
    } catch (error) {
      (ctx.corePackageWarnings ||= []).push({ code: 'CORE_PACKAGE_LOCATION_WRITE_FAILED',
        message: `Core package location record was not updated: ${error.message}. Set ZYLOS_PACKAGE_ROOT to the installed zylos package root for minimal-PATH callers, or rerun zylos init to repair the record.` });
    }
    return { step: 5, name: 'sync_core_skills', status: 'done', message: msg, duration: Date.now() - startTime };
  } catch (err) {
    return { step: 5, name: 'sync_core_skills', status: 'failed', error: err.message, duration: Date.now() - startTime };
  }
}

/**
 * Step 6: install/update skill dependencies
 */
export function step6_installSkillDeps(ctx, deps = {}) {
  const startTime = Date.now();
  const skillsRoot=deps.skillsDir || ctx.journal?.skillsDir || SKILLS_DIR;
  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  const allowed=new Set(ctx.coreManifest.map(entry=>entry.name));
  let installed = 0;
  const failed = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !allowed.has(entry.name)) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const pkgPath = path.join(skillDir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (!pkg.dependencies || Object.keys(pkg.dependencies).length === 0) continue;

      if (!ctx.transactionDir || !ctx.journal) throw Error('skill dependencies require a protected transaction');
      const modules=path.join(skillDir,'node_modules');
      let moduleStat;
      try {moduleStat=fs.lstatSync(modules);} catch(error) {if(error.code!=='ENOENT')throw error;}
      if(moduleStat && (!moduleStat.isDirectory() || moduleStat.isSymbolicLink())) throw Error('skill node_modules must be a real directory');
      const npmCli=ctx.protectedNpmCli;
      maintenanceFor(ctx).runInstaller(ctx.transactionDir,ctx.journal,{
        stage:'skill-deps:'+entry.name,npmCli,args:['install','--omit=dev'],cwd:skillDir,timeout:180000,
      });
      installed++;
    } catch(error) {
      failed.push(entry.name+': '+error.message);
      // Preserve the failed installer's durable identity until recovery has
      // confirmed its descendants exited; another launch must not replace it.
      break;
    }
  }

  const msg = `${installed} installed${failed.length ? `, ${failed.length} failed: ${failed.join(', ')}` : ''}`;
  if (failed.length > 0) {
    return { step: 6, name: 'install_skill_deps', status: 'failed', error: msg, duration: Date.now() - startTime };
  }
  return { step: 6, name: 'install_skill_deps', status: 'done', message: msg, duration: Date.now() - startTime };
}


/**
 * Step 11: start core services
 */
export async function step11_startCoreServices(ctx, deps = {}) {
  const startTime = Date.now();
  const maintenance = maintenanceFor(ctx);
  const fsApi = deps.fs ?? fs;
  const execute = deps.execSync ?? execSync;
  const exec = (command, options = {}) => {
    return execute(command, {...options,timeout:30000});
  };
  const restartFn = deps.restartManagedProcess ?? createPm2Helpers({exec}).restartManagedProcess;
  const zylosDir = deps.zylosDir ?? ZYLOS_DIR;

  // Deploy the new ecosystem.config.cjs from the upgraded package so PM2
  // re-evaluates env vars (e.g. ZYLOS_PACKAGE_ROOT) when services restart.
  // `pm2 restart <name>` reuses PM2's cached config and never picks up new env.
  let ecosystemPath = null;
  const packageRoot=ctx.packageRoot || (ctx.journal?.initialIdentity?.packageJson
    ? path.dirname(ctx.journal.initialIdentity.packageJson) : null);
  const ecosystemTemplateSrc = packageRoot
    ? path.join(packageRoot, 'templates', 'pm2', 'ecosystem.config.cjs')
    : ctx.tempDir ? path.join(ctx.tempDir, 'templates', 'pm2', 'ecosystem.config.cjs') : null;
  const pm2Dir = path.join(zylosDir, 'pm2');
  const ecosystemDest = deps.ecosystemPath ?? getCoreEcosystemPath();
  if (ecosystemTemplateSrc && fsApi.existsSync(ecosystemTemplateSrc)) {
    try {
      if(packageRoot){
        const metadata=JSON.parse(fsApi.readFileSync(path.join(packageRoot,'package.json'),'utf8'));
        if(metadata.version!==(ctx.to || ctx.journal?.to))throw Error('installed target package version changed');
        const installed=ctx.journal?.initialIdentity?.packageJson;
        if(installed && fsApi.realpathSync(packageRoot)!==fsApi.realpathSync(path.dirname(installed)))throw Error('installed target package location changed');
      }
      fsApi.mkdirSync(pm2Dir, { recursive: true });
      ctx.journal=maintenance.read(path.join(ctx.transactionDir,'journal.json'));
      if(!ctx.journal.initialIdentity.ecosystemHash){
        const staging=path.join(ctx.transactionDir,'new-ecosystem.cjs'),intendedHash=maintenance.hash(ecosystemTemplateSrc);
        const stat = file => {
          try { return fsApi.lstatSync(file); }
          catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        };
        let intent=ctx.journal.ecosystemCreationIntent;
        const destinationStat=stat(ecosystemDest);
        let stagingStat=stat(staging);
        if(!intent){
          if(destinationStat||stagingStat)throw Error('originally missing ecosystem appeared without provenance');
          intent={target:ecosystemDest,originalMissing:true,intendedHash,staging};
          maintenance.update(ctx.transactionDir,ctx.journal,{ecosystemCreationIntent:intent});
        }
        if(intent.target!==ecosystemDest||intent.originalMissing!==true||intent.intendedHash!==intendedHash||intent.staging!==staging){
          throw Error('ecosystem creation intent changed');
        }
        if(!destinationStat&&stagingStat?.isFile()&&maintenance.hash(staging)!==intendedHash){
          // A copy interrupted before publication can leave incomplete private staging.
          fsApi.unlinkSync(staging);
          maintenance.fsyncDir(ctx.transactionDir);
          stagingStat=null;
        }
        if(!stagingStat){
          if(destinationStat)throw Error('ecosystem creation staging provenance missing');
          fsApi.copyFileSync(ecosystemTemplateSrc,staging,fs.constants.COPYFILE_EXCL);
          const fd=fsApi.openSync(staging,'r');try{maintenance.fsyncFd(fd);}finally{fsApi.closeSync(fd);}
          maintenance.fsyncDir(ctx.transactionDir);
          stagingStat=stat(staging);
        }
        if(!stagingStat.isFile()||maintenance.hash(staging)!==intendedHash)throw Error('ecosystem creation staging changed');
        if(destinationStat){
          // Only the hard link published by this transaction can be resumed.
          if(!destinationStat.isFile()||destinationStat.dev!==stagingStat.dev||destinationStat.ino!==stagingStat.ino||maintenance.hash(ecosystemDest)!==intendedHash){
            throw Error('ecosystem creation destination provenance changed');
          }
        }else{
          // Exclusive publication also rejects a file appearing after validation.
          fsApi.linkSync(staging,ecosystemDest);
        }
        maintenance.fsyncDir(path.dirname(ecosystemDest));
      }else fsApi.copyFileSync(ecosystemTemplateSrc, ecosystemDest);
      ecosystemPath = ecosystemDest;
    } catch(error) {
      return {step:11,name:'start_core_services',status:'failed',error:error.message,duration:Date.now()-startTime};
    }
  } else if (fsApi.existsSync(ecosystemDest)) {
    // No new template available; use the existing ecosystem file
    ecosystemPath = ecosystemDest;
  }
  ecosystemPath = ecosystemPath ?? ecosystemDest;

  const started = [];
  const failed = [];
  const namesToStart = ctx.servicesWereRunning.filter(name => name !== SANDBOX_GATEWAY);
  ctx.serviceNamesToVerify = namesToStart.slice();
  let ecosystemNames, componentNames, externalNames = new Set();
  let hasSandbox, needsGateway;
  try {
    // Forward startup has already admitted/published its configuration above.
    // Preserve its routing and concise loading errors independently of recovery.
    const groups = ecosystemServiceGroups(ecosystemPath, zylosDir);
    ecosystemNames = groups.names;
    componentNames = groups.components;
    const saved = ctx.journal?.originalServices;
    const selected = ctx.serviceNamesToVerify.map(name => {
      if (!saved || ecosystemNames.has(name)) return {name};
      const records = saved.filter(service => service.name === name);
      if (records.length !== 1) throw Error('original PM2 service record missing or changed: ' + name);
      return records[0];
    });
    const outside = selected.filter(service => !ecosystemNames.has(service.name));
    hasSandbox = namesToStart.some(name => groups.sandbox.has(name)) ||
      outside.some(service => service.sandboxComponent);
    needsGateway = hasSandbox || await sandboxGatewayNeeded(zylosDir);
    ctx.gatewayNeeded = needsGateway;
    if (outside.length) {
      if (!saved) throw Error('original PM2 service record missing or changed: ' + outside[0].name);
      maintenance.validateSavedServices(ctx.journal, outside);
    }
    // Without original ecosystem identity, every original service remains fatal;
    // newly generated members still need their new env/args/script applied.
    if (ctx.journal?.initialIdentity?.ecosystemHash != null) {
      const requirements = maintenance.serviceRequirements({...ctx.journal, originalServices:selected}, {
        ecosystemPath, ecosystemNames, allowUpdatedEcosystem:true,
      });
      externalNames = new Set(requirements.external.map(service => service.name));
    }
    ctx.serviceEcosystemPath = ecosystemPath;
    if (needsGateway) {
      if (!ecosystemNames.has(SANDBOX_GATEWAY)) throw Error('Required sandbox gateway is missing from the ecosystem');
      if (ctx.transactionDir && ctx.journal && ctx.journal.startNewSandboxGateway === undefined) {
        const newlyRegistered = !collectPm2Snapshot().services.some(service => service.name === SANDBOX_GATEWAY);
        maintenance.update(ctx.transactionDir, ctx.journal, {startNewSandboxGateway: newlyRegistered});
      }
      namesToStart.unshift(SANDBOX_GATEWAY);
    }
  } catch (error) {
    return {step:11,name:'start_core_services',status:'failed',error:error.message,duration:Date.now()-startTime};
  }

  for (const name of namesToStart) {
    try {
      if (!ecosystemNames.has(name)) maintenance.restartService(name);
      else restartFn(name, {
        ecosystemPath,
        stdio: 'pipe',
        fallbackToPlainRestartOnError: false,
        ...(componentNames.has(name) ? { replace: true } : {}),
      });
      started.push(name);
    } catch {
      if (!ecosystemNames.has(name)) {
        if (!externalNames.has(name)) failed.push(name);
        continue;
      }
      if (componentNames.has(name)) {
        failed.push(name);
        continue;
      }
      // A timed-out PM2 command may have committed its start before it died.
      try {
        const processes=JSON.parse(exec(`${shellTool('pm2')} jlist 2>/dev/null`,{encoding:'utf8',stdio:'pipe'}));
        if(processes.some(item=>item.name===name && item.pm2_env?.status==='online')) started.push(name);
        else failed.push(name);
      } catch { failed.push(name); }
    }
    if (name === SANDBOX_GATEWAY && hasSandbox) {
      try {
        if (failed.includes(name)) throw Error('Failed to restart: ' + name);
        await waitForSandboxGateway(zylosDir, deps.gatewayHealth ?? sandboxGatewayHealth, deps.gatewayWait);
      } catch (error) {
        return {step:11,name:'start_core_services',status:'failed',error:error.message,duration:Date.now()-startTime};
      }
    }
  }

  if (failed.length > 0) {
    return { step: 11, name: 'start_core_services', status: 'failed', error: `Failed to restart: ${failed.join(', ')}`, duration: Date.now() - startTime };
  }

  if (started.includes('activity-monitor')) {
    const verifyActivityMonitorEnv = deps.verifyActivityMonitorEnv ?? (() => {
      const output = exec(`${shellTool('pm2')} jlist 2>/dev/null`, {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      const processes = JSON.parse(String(output));
      const activityMonitor = processes.find(process => process.name === 'activity-monitor');
      return Boolean(activityMonitor?.pm2_env?.ZYLOS_PACKAGE_ROOT);
    });

    try {
      if (!verifyActivityMonitorEnv()) {
        return { step: 11, name: 'start_core_services', status: 'failed', error: 'activity-monitor PM2 env missing ZYLOS_PACKAGE_ROOT after restart', duration: Date.now() - startTime };
      }
    } catch (err) {
      const detail = err?.message ? `: ${err.message}` : '';
      return { step: 11, name: 'start_core_services', status: 'failed', error: `failed to verify activity-monitor PM2 env after restart${detail}`, duration: Date.now() - startTime };
    }
  }

  try {
    if (!needsGateway) {
      const stopIfIdle = deps.stopSandboxGatewayIfIdle ?? stopSandboxGatewayIfIdle;
      const removed = await stopIfIdle(zylosDir, {
        persist: false,
        duringCoreUpgrade: true,
        runPm2: (_command, args) => ({ stdout: exec(`${shellTool('pm2')} ` + args.join(' ') + ' 2>/dev/null', { encoding: 'utf8', stdio: 'pipe' }) }),
      });
      if (!started.length && !removed) {
        return { step: 11, name: 'start_core_services', status: 'skipped', message: 'no services to restart', duration: Date.now() - startTime };
      }
      exec(`${shellTool('pm2')} save${removed ? ' --force' : ''} 2>/dev/null`, { stdio: 'pipe' });
    }
  } catch {
    return { step: 11, name: 'start_core_services', status: 'failed', error: 'failed to save PM2 process list after core restart', duration: Date.now() - startTime };
  }

  return { step: 11, name: 'start_core_services', status: 'done', message: started.join(', '), duration: Date.now() - startTime };
}

/**
 * Step 12: verify services
 *
 * Polls up to 30 seconds (every 2 s) for all services to come online.
 * Some services (e.g. component bots) take longer than 2 s to start after
 * PM2 restarts them — a one-shot check caused spurious rollbacks.
 */
export async function step12_verifyServices(ctx, deps = {}) {
  const startTime = Date.now();

  const names = ctx.serviceNamesToVerify ?? ctx.servicesWereRunning;
  if (names.length === 0 && !ctx.gatewayNeeded) {
    return { step: 12, name: 'verify_services', status: 'skipped', message: 'no services to verify', duration: Date.now() - startTime };
  }

  const maintenance = maintenanceFor(ctx);
  let required = names, external = [];
  try {
    if (ctx.journal?.initialIdentity?.ecosystemHash !== undefined) {
      const selected = names.map(name => {
        return ctx.journal.originalServices.find(service => service.name === name) || {name};
      });
      const requirements = maintenance.serviceRequirements({...ctx.journal, originalServices:selected}, {
        ecosystemPath:ctx.serviceEcosystemPath, allowUpdatedEcosystem:true,
      });
      required = requirements.required.map(service => service.name);
      external = requirements.external;
      if (external.length) maintenance.validateSavedServices(ctx.journal, external);
    }
  } catch (error) { return {step:12,name:'verify_services',status:'failed',error:error.message,duration:Date.now()-startTime}; }
  if (ctx.gatewayNeeded) required = [...required, SANDBOX_GATEWAY];
  const POLL_INTERVAL_MS = 2000;
  const execute = deps.execSync ?? execSync;
  const TIMEOUT_MS = 30000;

  while (Date.now() - startTime < TIMEOUT_MS) {
    try {
      const remaining = Math.max(1,TIMEOUT_MS-(Date.now()-startTime));
      execute(`sleep ${Math.min(POLL_INTERVAL_MS,remaining)/1000}`, { stdio: 'pipe',timeout:remaining });
    } catch (error) { return {step:12,name:'verify_services',status:'failed',error:error.message,duration:Date.now()-startTime}; }

    try {
      const output = execute(`${shellTool('pm2')} jlist 2>/dev/null`, { encoding: 'utf8',timeout:30000 });
      const processes = JSON.parse(output);

      const notOnline = required.filter(name => {
        const proc = processes.find(p => p.name === name);
        return !proc || proc.pm2_env?.status !== 'online';
      });

      if (ctx.gatewayNeeded && !notOnline.includes(SANDBOX_GATEWAY) &&
          (await (deps.gatewayHealth ?? sandboxGatewayHealth)(ctx.zylosDir ?? ZYLOS_DIR)).status !== 200) {
        notOnline.push(SANDBOX_GATEWAY);
      }

      if (notOnline.length === 0) {
        const warnings = [...new Set(external.filter(service => !processes.some(item => item.name === service.name && item.pm2_env?.status === 'online' && item.pid > 0)).map(service => service.name))]
          .map(name => `Service ${name} is not online; restart it manually.`);
        ctx.serviceWarnings = warnings;
        if (ctx.journal) {
          ctx.journal.serviceWarnings = warnings;
          if (ctx.transactionDir) maintenance.update(ctx.transactionDir, ctx.journal, {serviceWarnings:warnings});
        }
        if (ctx.gatewayNeeded) execute(`${shellTool('pm2')} save 2>/dev/null`, { stdio: 'pipe', timeout: 30000 });
        return { step: 12, name: 'verify_services', status: 'done', duration: Date.now() - startTime };
      }

      // If we still have time, keep polling
      if (Date.now() - startTime + POLL_INTERVAL_MS >= TIMEOUT_MS) {
        return { step: 12, name: 'verify_services', status: 'failed', error: `Not online after ${TIMEOUT_MS / 1000}s: ${notOnline.join(', ')}`, duration: Date.now() - startTime };
      }
    } catch (err) {
      return { step: 12, name: 'verify_services', status: 'failed', error: err.message, duration: Date.now() - startTime };
    }
  }

  // Timed out
  return { step: 12, name: 'verify_services', status: 'failed', error: `Timed out after ${TIMEOUT_MS / 1000}s`, duration: Date.now() - startTime };
}

/**
 * Restart Core services that had exited on an older database before a
 * migrating upgrade. They were not running, so they are not part of the
 * original service set: a service that still does not come online only adds a
 * warning and never fails the completed upgrade. Dashboard is restored by its
 * owner; Web Console is being removed.
 */
export function restartErroredServices(ctx, deps = {}) {
  const startTime = Date.now();
  const result = (status, message) => ({step:7, name:'restart_errored_services', status, ...(message ? {message} : {}), duration:Date.now()-startTime});
  const running = new Set(ctx.servicesWereRunning || []);
  const pending = (ctx.journal?.databaseMode === 'migrate' && Array.isArray(ctx.journal.erroredServices) ? ctx.journal.erroredServices : [])
    .filter(name => typeof name === 'string' && !running.has(name) && !['zylos-dashboard', 'web-console'].includes(name));
  if (!pending.length) return result('skipped', 'no errored services');
  const maintenance = maintenanceFor(ctx);
  const execute = deps.execSync ?? execSync;
  const restartFn = deps.restartManagedProcess ?? createPm2Helpers({exec:(command, options = {}) => execute(command, {...options, timeout:30000})}).restartManagedProcess;
  const zylosDir = deps.zylosDir ?? ctx.zylosDir ?? ZYLOS_DIR;
  const ecosystemPath = ctx.serviceEcosystemPath || path.join(zylosDir, 'pm2', 'ecosystem.config.cjs');
  const warning = name => `Service ${name} is not online; restart it manually.`;
  const warnings = [], started = [];
  // Only Core ecosystem members are restarted; other errored services belong
  // to components and keep their state. Without a readable ecosystem the
  // Core members are unknown, so every candidate is reported instead.
  let groups;
  try { groups = ecosystemServiceGroups(ecosystemPath, zylosDir); }
  catch { return finish(pending.map(warning), [], pending); }
  const skipped = [];
  for (const name of pending) {
    if (!groups.names.has(name)) continue;
    try {
      restartFn(name, {
        ecosystemPath, stdio:'pipe', fallbackToPlainRestartOnError:false,
        ...(groups.sandbox.has(name) ? { replace: true } : {}),
      });
      started.push(name);
    } catch { warnings.push(warning(name)); skipped.push(name); }
  }
  const online = new Set();
  const timeoutMs = deps.timeoutMs ?? 30000;
  while (started.length) {
    try {
      for (const service of maintenance.services(ctx.journal)) if (service.status === 'online' && service.pid > 0) online.add(service.name);
    } catch {}
    if (started.every(name => online.has(name)) || Date.now() - startTime >= timeoutMs) break;
    try { execute('sleep 1', {stdio:'pipe', timeout:5000}); } catch { break; }
  }
  for (const name of started) if (!online.has(name)) warnings.push(warning(name));
  const restored = started.filter(name => online.has(name));
  if (restored.length) {
    try { execute(`${shellTool('pm2')} save 2>/dev/null`, {stdio:'pipe', timeout:30000}); } catch {}
  }
  return finish(warnings, restored, [...skipped, ...started.filter(name => !online.has(name))]);
  function finish(added, restoredNames, missed) {
    if (added.length) {
      ctx.serviceWarnings = [...new Set([...(ctx.serviceWarnings || []), ...added])];
      if (ctx.journal) {
        ctx.journal.serviceWarnings = ctx.serviceWarnings;
        if (ctx.transactionDir) maintenance.update(ctx.transactionDir, ctx.journal, {serviceWarnings:ctx.serviceWarnings});
      }
    }
    const parts = [...(restoredNames.length ? [restoredNames.join(', ')] : []), ...(missed.length ? ['not restarted: ' + missed.join(', ')] : [])];
    return result('done', parts.length ? parts.join('; ') : 'none restarted');
  }
}

function commitSkillBaselines(ctx) {
  for (const baseline of ctx.pendingBaselines || []) {
    if (JSON.stringify(generateManifest(baseline.srcDir).files) !== JSON.stringify(baseline.manifest.files)) {
      throw Error('skill baseline source changed before commit');
    }
    saveMergeBaseline(baseline.destDir, baseline.srcDir, baseline.manifest);
    maintenanceFor(ctx).fsyncTree(path.join(baseline.destDir, '.zylos'));
    maintenanceFor(ctx).fsyncDir(baseline.destDir);
  }
}

// ---------------------------------------------------------------------------
// Protected upgrade results and finalization
// ---------------------------------------------------------------------------

function protectionResult(ctx) {
  // The finalizer sets dbManifest only after the persisted manifest matches the cutoff hash.
  return {compensationSupported:true, automaticResume:maintenanceFor(ctx).canRecognizeProcesses(),
    databaseMode:ctx.journal?.databaseMode==='unchanged' ? 'unchanged' : 'migrate',
    dbSnapshotVerified:Boolean(ctx.dbManifest),
    databases:ctx.databases || ctx.databasePreflight?.databases || null};
}
function buildSelfUpgradeResult(ctx, failedStep, rollbackResults = null, rollbackPerformed = Boolean(rollbackResults)) {
  if (failedStep) {
    return {
      action: 'self_upgrade',
      success: false,
      ...protectionResult(ctx),
      warnings: ctx.runtimeWarnings || [],
      ...(ctx.serviceWarnings?.length ? {serviceWarnings:ctx.serviceWarnings} : {}),
      corePackageWarnings: ctx.corePackageWarnings || [],
      dashboard: ctx.dashboard || {state:'degraded',errors:[]},
      upgradeProtected:true,
      from: ctx.from,
      to: null,
      failedStep: failedStep.step,
      error: failedStep.error,
      steps: ctx.steps,
      rollback: { performed: rollbackPerformed, steps: rollbackResults || [] },
    };
  }

  // List template files for Claude to compare with local structure
  const templatesDir = ctx.tempDir ? path.join(ctx.tempDir, 'templates') : null;
  const templates = listTemplateFiles(templatesDir);

  const settingsChanged = ctx.settingsChanged ?? false;

  return {
    action: 'self_upgrade',
    success: true,
    ...protectionResult(ctx),
    warnings: ctx.runtimeWarnings || [],
    ...(ctx.serviceWarnings?.length ? {serviceWarnings:ctx.serviceWarnings} : {}),
    corePackageWarnings: ctx.corePackageWarnings || [],
    from: ctx.from,
    to: ctx.to,
    steps: ctx.steps,
    backupDir: ctx.backupDir,
    dbBackupDir: ctx.dbBackupDir || null,
    databases: ctx.databases || ctx.databasePreflight?.databases || ctx.dbManifest?.databases || null,
    upgradeProtected: true,
    transactionDir: ctx.transactionDir || null,
    cleanupWarnings: ctx.cleanupWarnings || [],
    templates,
    settingsChanged,
    mergeConflicts: ctx.mergeConflicts.length > 0 ? ctx.mergeConflicts : null,
    mergedFiles: ctx.mergedFiles.length > 0 ? ctx.mergedFiles : null,
  };
}

export function assertDashboardUninstalled(zylosDir = ZYLOS_DIR) {
  return assertIndependentDashboardUninstalled(zylosDir);
}

async function installedDashboardOwner(ctx) {
  const root=ctx.packageRoot || path.join(import.meta.dirname,'../..');
  return import(pathToFileURL(path.join(root,'cli/lib/dashboard-install.js')).href);
}

function verifyPublicationForServices(ctx) {
  const m=maintenanceFor(ctx), j=m.transaction(ctx.zylosDir,ctx.transactionDir);
  if(!['compensation_closed','recovery_required'].includes(j.phase) || classifyCutoff(j)!=='closed' || j.postCutoff?.items?.hooks?.state!=='done') throw Error('Core publication is not ready for service access');
  ctx.journal=j;
}

export function readUpgradeModeStatus(zylosDir, {execute=execFileSync} = {}) {
  try {
    const output=execute(process.execPath,[path.join(import.meta.dirname,'../zylos.js'),'session-mode','status','--json'],{
      encoding:'utf8',stdio:'pipe',env:{...process.env,ZYLOS_DIR:zylosDir},
      timeout:5000
    });
    const result=JSON.parse(output);
    if(result?.ok!==true) throw Error('session-mode status command did not succeed');
    return result;
  } catch(cause) {
    throw Object.assign(Error('session-mode status is unavailable or could not be read.',{cause}),{code:'SESSION_MODE_STATUS_UNAVAILABLE'});
  }
}

function finalizationNext(ctx) {
  return maintenanceFor(ctx).canRecognizeProcesses?.()===false
    ? 'This platform cannot reliably recognize upgrade processes. Arrange manual recovery; do not replay database snapshots.'
    : 'Repair the reported failure, then run zylos upgrade --resume-finalize.';
}

function dashboardNext(dashboard) {
  if(dashboard.state!=='degraded') return null;
  const reasons=(dashboard.errors || []).map(error=>error.message).filter(Boolean).join('; ');
  return dashboard.restoreFailed
    ? `Dashboard restore failed: ${reasons}. Fix the cause, then restart zylos-dashboard with PM2.`
    : 'Dashboard is not ready. Fix the cause reported in dashboard.errors, run zylos init to reapply Dashboard configuration and routing and start ecosystem services, then report what you fixed.';
}

/** Shared by initial finalization and forward repair after publication is done. */
export async function completeUpgradeFinalization(ctx, deps = {}) {
  const root=ctx.zylosDir || ZYLOS_DIR;
  const completion={install:'pending',dashboard:'degraded',sessionRestart:'manual_required',modeTransition:'unknown'};
  const steps=ctx.steps ||= [];
  const run=async (step,name,fn)=>{
    try {
      const value=await fn();
      if(value?.status==='failed' || value?.ok===false) throw Object.assign(Error(value.error?.message || value.error || `${name} failed`), {code:value.code || value.error?.code});
      steps.push({step,name,status:value?.status || 'done',...(value?.message ? {message:value.message} : {})});
      return value;
    } catch(error) {error.step=step;error.finalizeStepName=name;throw error;}
  };
  const fail=error=>{
    ctx.error=error.message;
    const failed={step:error.step ?? null,name:error.finalizeStepName || 'finalize',status:'failed',error:error.message};
    steps.push(failed);
    recordClosedFinalizationFailure(ctx,error,{stopServices:deps.stopServices,requireClosed:true});
    return {...buildSelfUpgradeResult(ctx,failed,null,false),code:upgradeFailureCode(error),completion,...(ctx.isolationError ? {isolationError:ctx.isolationError} : {}),
      recovery_required:true,next:finalizationNext(ctx)};
  };
  let commandMigrationWarning;
  try {
    await run(4,'session_threshold_defaults',()=> migrateModelThresholds({
      zylosDir:root,updateConfig:deps.updateConfig || updateZylosConfigLocked}));
    await run(5,'memory_migration_ensure',()=> (deps.ensureMemoryMigration || (()=>createMigration({env:{...process.env,ZYLOS_DIR:root}}).ensure({createdBy:'upgrade'})))());
    await run(5, 'archive_health_check_skill', () => {
      const source = path.join(root, '.claude', 'skills', 'health-check');
      try {
        try { fs.lstatSync(source); } catch (error) {
          if (error.code === 'ENOENT') return { status: 'skipped' };
          throw error;
        }
        const parent = path.join(root, '.backup');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = path.join(parent, `health-check-skill-${timestamp}`);
        fs.mkdirSync(parent, { recursive: true });
        fs.renameSync(source, target);
        (ctx.runtimeWarnings ||= []).push(`Moved the retired health-check skill to ${target}.`);
      } catch (error) {
        (ctx.runtimeWarnings ||= []).push(`Could not back up the retired health-check skill: ${error.message}`);
      }
    });
    try { migrateCommandEntries(root); }
    catch (error) {
      commandMigrationWarning = 'Core upgraded with component command migration errors. ' + error.message;
      (ctx.runtimeWarnings ||= []).push(commandMigrationWarning);
    }
    const inboxArchive=await run(5,'archive_legacy_inbox',()=>archiveLegacyInbox(root));
    const stateArchive=await run(5,'archive_legacy_state',()=>archiveLegacyState(root));
    const runtimeArchive=await run(5,'archive_retired_runtime_files',()=>archiveRetiredRuntimeFiles(root));
    const archiveFailures=[...inboxArchive.failures,...stateArchive.failures,...runtimeArchive.failures];
    if (archiveFailures.length) {
      (ctx.runtimeWarnings ||= []).push(`Upgrade archival is incomplete. Remaining files will be retried on the next upgrade (${archiveFailures.join(', ')}).`);
    }
    await run(5,'rotate_legacy_session',()=>{
      const current=path.join(root,'memory/sessions/current.md');
      if(!fs.existsSync(current))return {status:'skipped',message:'legacy session already absent'};
      const script=path.join(root,'.claude/skills/zylos-memory/scripts/rotate-session.js');
      return (deps.rotateSession || (()=>execFileSync(process.execPath,[script],{encoding:'utf8',stdio:'pipe',env:{...process.env,ZYLOS_DIR:root}})))();
    });
    await run(7,'verify_publication_for_services',()=> (deps.verifyPublicationForServices || verifyPublicationForServices)(ctx));
    await run(7,'repair_component_profiles',async()=>{
      const repair = deps.repairComponentProfiles || (await import('./sandbox/profile-upgrade.js')).repairComponentProfiles;
      return repair(root);
    });
    // Dashboard availability is independent of Core publication.
    const coreCtx={...ctx,servicesWereRunning:(ctx.servicesWereRunning || []).filter(name=>!['zylos-dashboard','web-console'].includes(name)),
      dashboardWasRunning:ctx.servicesWereRunning?.includes('zylos-dashboard')};
    try {
      await run(7,'start_core_services',()=> (deps.startServices || (c=>step11_startCoreServices(c,{zylosDir:root})))(coreCtx));
      await run(7,'verify_core_services',()=> (deps.verifyServices || step12_verifyServices)(coreCtx));
      await run(7,'restart_errored_services',()=> (deps.restartErroredServices || (c=>restartErroredServices(c,{zylosDir:root})))(coreCtx));
    } finally {
      ctx.journal=coreCtx.journal;
      ctx.serviceWarnings=coreCtx.serviceWarnings || [];
    }
  } catch(error) {return fail(error);}

  let pm2SavePending = ctx.journal?.webConsolePm2SavePending === true;
  const setPm2SavePending = pending => {
    if (ctx.transactionDir && ctx.journal) {
      const owner = maintenanceFor(ctx);
      ctx.journal = owner.read(path.join(ctx.transactionDir,'journal.json'));
      owner.update(ctx.transactionDir,ctx.journal,{webConsolePm2SavePending:pending});
    }
    pm2SavePending = pending;
  };
  let removal;
  try {
    removal = await (deps.finalizeWebConsoleRemoval || finalizeWebConsoleRemoval)({zylosDir:root,
      deferNotice:true, beforePm2Delete:()=>setPm2SavePending(true)});
    if (removal.pm2Changed && !pm2SavePending) setPm2SavePending(true);
    ctx.runtimeWarnings = [...(ctx.runtimeWarnings || []), ...removal.warnings];
  } catch {
    (ctx.runtimeWarnings ||= []).push('Web Console removal needs attention. Rerun zylos init to finish cleanup.');
  }

  let dashboard;
  let dashboardRouted = false;
  const dashboardErrors=[];
  const dashboardFailure=(item,error)=>dashboardErrors.push({item,code:error.code || 'DASHBOARD_UNAVAILABLE',
    message:error.message,location:error.location || error.message});
  if(ctx.journal?.dashboardInstall?.dbCopy?.ok===false) {
    const error=ctx.journal.dashboardInstall.dbCopy.error;
    dashboardFailure('dbCopy',{code:error?.code || 'COPY_FAILED',message:error?.message || 'Legacy Dashboard database was not copied.'});
  }
  try {
    const owner=deps.dashboardOwner || await installedDashboardOwner(ctx);
    if(ctx.firstDashboardTakeover){
      for(const [item,name] of [['registration','applyDashboardRegistration'],['route','applyDashboardRoute']]) {
        const saved=ctx.journal?.dashboardInstall?.items?.[item];
        if (item==='registration' && saved?.state==='done') continue;
        const persistItem = changes => {
          if (!saved) return;
          const dashboardInstall=structuredClone(ctx.journal.dashboardInstall);
          Object.assign(dashboardInstall.items[item], changes);
          maintenanceFor(ctx).update(ctx.transactionDir,ctx.journal,{dashboardInstall});
        };
        try {
          persistItem({state:'pending',attempts:(saved?.attempts || 0)+1,lastError:null});
          const result=await owner[name]({zylosDir:root,transactionDir:ctx.transactionDir});
          const accepted = result.state==='done' || item==='route' && result.state==='skipped';
          if(!accepted)throw Object.assign(Error(result.error?.message || result.message || `${name}: ${result.state}`),
            {code:result.error?.code || result.code,location:result.error?.location || result.location});
          if (item==='route') dashboardRouted = result.state==='done';
          if (item==='registration' && pm2SavePending) setPm2SavePending(false);
          persistItem({state:result.state,lastError:null});
        } catch(error) {
          persistItem({state:'failed',lastError:{code:error.code || 'DASHBOARD_INSTALL_FAILED',message:error.message}});
          dashboardFailure(item,error);
        }
      }
    }
    let restoreFailed=false;
    // A Dashboard that exited on its older database is restored like a running one.
    const dashboardErrored=ctx.journal?.databaseMode==='migrate' && (ctx.journal.erroredServices || []).includes('zylos-dashboard');
    if(!ctx.firstDashboardTakeover && ((ctx.servicesWereRunning || []).includes('zylos-dashboard') || dashboardErrored)) {
      try {
        const restored=await owner.restoreDashboardService({zylosDir:root});
        if(restored?.state!=='done') throw Object.assign(Error(restored?.error?.message || 'Dashboard restore failed'),{code:'registration_failed'});
        if (pm2SavePending) setPm2SavePending(false);
      } catch(error) {restoreFailed=true;dashboardFailure('registration',{code:'registration_failed',message:error.message});}
    }
    const originallyStopped=!ctx.firstDashboardTakeover && ctx.journal?.dashboardWasStopped===true && !(ctx.servicesWereRunning || []).includes('zylos-dashboard') && !dashboardErrored;
    if(originallyStopped) dashboard={state:'stopped',message:'Dashboard was already stopped before the upgrade and remains stopped.',errors:[]};
    else if(!restoreFailed) dashboard=await owner.verifyDashboard({zylosDir:root});
    if(restoreFailed) dashboard={restoreFailed:true};
  } catch(error) {dashboardFailure('dashboard',error);}
  if (removal?.residue) (ctx.runtimeWarnings ||= []).push(webConsoleRemovalNotice({zylosDir:root,
    routed:ctx.firstDashboardTakeover ? dashboardRouted : dashboard?.checks?.route === true}));
  dashboard={...dashboard,state:dashboardErrors.length?'degraded':dashboard?.state || 'degraded',errors:[...(dashboard?.errors || []),...dashboardErrors]};
  completion.dashboard=dashboard.state;
  ctx.dashboard=dashboard;
  // Log rotation is optional: a failure becomes a warning and the upgrade continues.
  let rotation;
  try { rotation=await (deps.ensureLogRotation || ensurePm2LogRotate)(); }
  catch(error) { rotation={state:'failed',warning:logRotateFailureWarning(error.message)}; }
  steps.push({step:7,name:'pm2_log_rotation',status:rotation.state==='installed' ? 'done' : 'skipped',
    message:rotation.state==='installed' ? `pm2-logrotate installed (${describeLogRotateDefaults()})`
      : rotation.state==='present' ? 'pm2-logrotate already present; settings kept' : 'pm2-logrotate not installed; see the upgrade warning'});
  if (rotation.state==='failed') (ctx.runtimeWarnings ||= []).push(rotation.warning);
  try {
    const status=await (deps.readModeStatus || (()=>readUpgradeModeStatus(root)))();
    const data=status?.ok===true ? status.data : status;
    if(!data || !Object.hasOwn(data,'sessionMode') || ![null,'single','multi'].includes(data.sessionMode) ||
        !Object.hasOwn(data,'transition') || data.transition!==null && typeof data.transition!=='object') throw Error('Invalid session-mode status');
    ctx.modeStatus={state:'observed',sessionMode:data.sessionMode,transition:data.transition};
    completion.modeTransition=data.transition ? 'in_progress' : data.sessionMode===null ? 'pending_auto' : 'none';
  } catch(error) {
    ctx.modeStatus={state:'unavailable',error:{code:error.code || 'SESSION_MODE_STATUS_UNAVAILABLE',message:error.message}};
  }
  if (ctx.publication?.state === 'done') finishUpgradeUserInstructions(ctx);
  completion.install='done';
  ctx.completion=completion;
  if (pm2SavePending) try {
    await (deps.savePm2ProcessList || (()=>execFileSync(toolPath('pm2'),['save'],{stdio:'pipe',timeout:10000})))();
    setPm2SavePending(false);
  } catch {
    (ctx.runtimeWarnings ||= []).push('Could not save the PM2 startup list. Run pm2 save so Web Console is not resurrected.');
  }
  await (deps.protectedSuccess || protectedSuccess)(ctx);
  try {
    const restart=await (deps.restart || requestRuntimeRestart)({afterServiceRestart:true});
    completion.sessionRestart=restart.ok ? (restart.data?.result || 'accepted') : 'manual_required';
    ctx.restart=restart;
  } catch(error) {ctx.restart={ok:false,error:{code:error.code || 'RESTART_UNAVAILABLE',message:error.message}};}
  if (commandMigrationWarning) {
    try {
      const notify = deps.notifyCommandMigration || (message => notifyOwner(message, { readConfig: readZylosConfigOrThrow }));
      await notify(commandMigrationWarning);
    } catch (error) {
      (ctx.runtimeWarnings ||= []).push('Could not send the component command migration notice. ' + error.message);
    }
  }
  return {...buildSelfUpgradeResult(ctx,null),completion,dashboard,sessionRestart:ctx.restart,
    modeStatus:ctx.modeStatus,publication:ctx.publication,preparationWarnings:ctx.preparationWarnings || [],next:dashboardNext(dashboard)};
}

export function runSelfUpgradeFinalize(state = {}, deps = {}) {
  const ctx = createContext({
    tempDir: state.tempDir,
    newVersion: state.to,
    mode: 'merge',
  });
  ctx.databaseMode = 'migrate';
  ctx.zylosDir = deps.zylosDir || state.zylosDir || ZYLOS_DIR;
  ctx.maintenance = deps.maintenance;
  ctx.now = deps.now;
  ctx.packageRoot = state.packageRoot;
  ctx.transactionDir=state.transactionDir;
  ctx.transactionId=state.transactionId;
  ctx.protectedNpmCli=state.protectedNpmCli;
  ctx.backupDir = ctx.transactionDir ? path.join(ctx.transactionDir,'code') : null;
  ctx.from = state.from || null;
  ctx.to = state.to || null;

  return finalizeInstalledUpgrade(ctx, deps);
}

function recordClosedFinalizationFailure(ctx, error, {stopServices, requireClosed=false} = {}) {
  const m = maintenanceFor(ctx);
  const journal = m.transaction(ctx.zylosDir || ZYLOS_DIR, ctx.transactionDir);
  const closed = m.classifyCutoff(journal) === 'closed';
  if (requireClosed && !closed) throw error;
  if (closed) {
    if (requireClosed) {
      if (journal.startNewSandboxGateway === true) {
        // This package-backed process is outside the recovery runner's skill
        // paths. Its registration belongs to this forward upgrade attempt.
        try { deletePm2Process(SANDBOX_GATEWAY); }
        catch (isolationError) { ctx.isolationError = isolationError.message; }
      }
      try { (stopServices || m.stop)(journal); }
      catch (isolationError) {
        ctx.isolationError = [ctx.isolationError, isolationError.message].filter(Boolean).join('; ');
      }
    }
    m.update(ctx.transactionDir, journal, {phase:'recovery_required', resumePhase:'compensation_closed', lastError:error.message});
  }
  ctx.journal = journal;
  return closed;
}

function finalizationFailure(ctx, error, step = null) {
  const failed = {step, name:error.finalizeStepName || 'finalize', status:'failed', error:error.message};
  ctx.steps.push(failed);
  let closed = false;
  let recoveryError;
  try {
    if (ctx.journal) closed = recordClosedFinalizationFailure(ctx,error);
  } catch (failure) {
    recoveryError = failure.message;
  }
  const guidance = recoveryError ? {recovery_required:true, recoveryError,
      next:'Repair the upgrade transaction journal before attempting recovery or resuming finalization.'} :
      closed ? {recovery_required:true, next:finalizationNext(ctx)} : {};
  return {...buildSelfUpgradeResult(ctx, failed, null, false), code:upgradeFailureCode(error), ...guidance,
    ...((error.next || guidance.next) ? {next:[error.next,guidance.next].filter(Boolean).join(' ')} : {})};
}

async function finalizeInstalledUpgrade(ctx, deps) {
  try {
    (deps.assertDashboardUninstalled || assertDashboardUninstalled)(ctx.zylosDir);
    let manifest;
    {
      const m = maintenanceFor(ctx);
      const j = m.transaction(ctx.zylosDir, ctx.transactionDir);
      const cutoff=classifyCutoff(j);
      if(cutoff!=='none') throw Error(cutoff==='closed' ? 'compensation is closed; use forward finalization' : 'untrusted cutoff requires manual recovery');
      if (j.transactionId !== ctx.transactionId || j.installationIntent !== true || j.phase !== 'installing') throw Error('invalid initial finalizer transaction');
      m.validateOriginalJournal(j, {completeBackups:true});
      manifest = loadSnapshotManifest(j, m);
      ctx.journal=j;
      ctx.coreManifest=j.coreManifest;
      ctx.dbBackupDir=j.dbBackupDir;
      ctx.dbManifest=manifest;
      ctx.databaseMode=j.databaseMode || ctx.databaseMode;
      ctx.firstTakeover=j.firstTakeover===true;
      ctx.firstDashboardTakeover=ctx.firstTakeover && fs.existsSync(path.join(ctx.tempDir,'skills/dashboard'));
      ctx.servicesWereRunning=j.originalServices.map(service=>service.name);
    }
    for (const [fn, options] of [[deps.syncSkills || step5_syncCoreSkills, deps.step5], [deps.installDependencies || step6_installSkillDeps, deps.step6]]) {
      const result=await fn(ctx,options);
      ctx.steps.push(result);
      if(result.status==='failed') throw Object.assign(Error(result.error), {step:result.step});
      if(result.step===5) {
        try { (deps.commitBaselines || commitSkillBaselines)(ctx); }
        catch(error) {
          error.step=result.step;
          error.finalizeStepName=result.name || 'sync_core_skills';
          throw error;
        }
      }
    }
    const runtimeClis=await (deps.prepareRuntimeClis || prepareUpgradeRuntimeClis)(ctx);
    ctx.runtimeWarnings=runtimeClis?.warnings || [];
    maintenanceFor(ctx).update(ctx.transactionDir,ctx.journal,{runtimeWarnings:ctx.runtimeWarnings, corePackageWarnings:ctx.corePackageWarnings || []});
    (deps.dataReady || protectedDataReady)(ctx);
      let dashboardInstall=null;
      if (ctx.firstDashboardTakeover) {
        let owner;
        try {owner=deps.dashboardOwner || await installedDashboardOwner(ctx);} catch {}
        let dbCopy={ok:false,error:{code:'DASHBOARD_UNAVAILABLE',message:'Dashboard owner is unavailable; legacy database was not copied.'}};
        if(owner) {
          try {dbCopy=await owner.copyDashboardDb(ctx.zylosDir,ctx.transactionDir);}
          catch(error){dbCopy={ok:false,error:{code:error.code || 'COPY_FAILED',message:error.message}};}
        }
        dashboardInstall={formatVersion:1,classification:fs.existsSync(path.join(ctx.zylosDir,'components/dashboard/dashboard.db'))?'data_only':'absent',dbCopy,
          items:Object.fromEntries(['registration','route'].map(key=>[key,{state:'pending',attempts:0,lastError:null}]))};
      }
    const workDir=ctx.transactionDir;
    if (!workDir) throw Error('finalizer preparation directory is unavailable');
    const sync = await loadPostUpgradeSync();
    const prepare = deps.prepareRuntime || prepareUpgradeRuntime;
    const stage = deps.stage || preparePostCutoff;
    const relocate = () => relocateLegacyUserInstructions(ctx.zylosDir, { retainLegacy: true });
    relocate();
    let prepared = await prepare(ctx);
    let preparation = stage({ transactionDir: workDir, zylosDir: ctx.zylosDir, ...prepared, sync });
    // Pick up an edit made while preparing or staging the upgrade.
    if (relocate()) {
      prepared = await prepare(ctx);
      preparation = stage({ transactionDir: workDir, zylosDir: ctx.zylosDir, ...prepared, sync });
    }
    ctx.preparationWarnings = prepared.warnings || [];
    (deps.commitCutoff || commitCutoff)(ctx,{postCutoff:preparation,dashboardInstall});
    return await resumeUpgradeFinalization(ctx,deps);
  } catch(error) {return finalizationFailure(ctx,error,error.step ?? null);}
}

function publishedSettingsChanged(preparation) {
  return (preparation?.items?.hooks?.targets || []).some(target =>
    target.kind === 'claude_settings' && target.rule === 'replace' &&
    (!target.beforeExists || target.beforeSha256 !== target.stagedSha256));
}

/** Forward repair consumes only durable publication inputs, never migrations. */
export async function resumeUpgradeFinalization(ctx, deps = {}) {
  ctx.steps ||= [];
  ctx.runtimeWarnings ||= ctx.journal.runtimeWarnings || [];
  ctx.serviceWarnings = ctx.journal.serviceWarnings || [];
  ctx.corePackageWarnings ||= ctx.journal.corePackageWarnings || [];
  ctx.from ||= ctx.journal.from;
  ctx.to ||= ctx.journal.to;
  ctx.servicesWereRunning ||= ctx.journal.originalServices.map(service=>service.name);
  ctx.mergeConflicts ||= [];
  ctx.mergedFiles ||= [];
  try {
    const m=maintenanceFor(ctx), j=ctx.journal;
    const manifest=ctx.dbManifest || loadSnapshotManifest(j, m);
    ctx.dbManifest=manifest;
    ctx.firstDashboardTakeover=Boolean(j.dashboardInstall);
    const publication=await (deps.publish || publishPostCutoff)(ctx,deps.publication);
    if(!publication.ok) throw Object.assign(Error(publication.lastError?.reason || 'Core publication incomplete'),{code:publication.lastError?.code});
    ctx.publication=publication;
    ctx.settingsChanged=publishedSettingsChanged(ctx.journal.postCutoff);
    return await completeUpgradeFinalization(ctx,deps);
  } catch(error) {return finalizationFailure(ctx,error,null);}
}


// ---------------------------------------------------------------------------
// Public: cleanupTemp
// ---------------------------------------------------------------------------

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
