import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { rehearseCoreDbUpgrade, createCoreDbSnapshot, retirePreviousCoreDbSnapshots, prepareRecoveryDependencies, runCoreDbWorker, SNAPSHOT_FORMAT_VERSION, ORIGINAL_DEPLOYMENT_FORMAT_VERSION } from './core-db-backup.js';
const require = createRequire(import.meta.url);
export const maintenance = require('./upgrade-maintenance.cjs');
// A live updater must survive replacement of its own installed package too.
export function maintenanceFor(ctx) { return ctx.maintenance || maintenance; }
const library = import.meta.dirname;
function recoveryFiles(runnerName = 'runner.cjs') {
  const files = [['upgrade-maintenance.cjs', 'maintenance.cjs'], ['upgrade-recovery.cjs', runnerName], ['upgrade-installer.cjs', 'installer.cjs'], ['../../skills/comm-bridge/scripts/remove-owned-tree.js', 'remove-owned-tree.mjs']];

  return files;
}
export function deployUpgradeBootstrap(root, {transactionDir} = {}) {
  const prior = maintenance.discover(root);
  const own = transactionDir && prior.candidates.length === 1 && prior.candidates[0].dir === transactionDir && !prior.marker;
  if (prior.diagnostics.length || !own && (prior.candidates.length || prior.marker)) throw Error('cannot replace stable bootstrap during an unresolved upgrade');
  root = fs.realpathSync(root);
  const meta = path.join(root, '.zylos');
  if (!fs.existsSync(meta)) fs.mkdirSync(meta, {
    mode: 0o700
  });
  const metaStat = fs.lstatSync(meta);
  if (!metaStat.isDirectory() || metaStat.isSymbolicLink()) throw Error('unsafe deployment metadata directory');
  maintenance.fsyncDir(root);
  const dest = path.join(meta, 'upgrade');
  fs.mkdirSync(dest, {
    recursive: true,
    mode: 0o700
  });
  maintenance.privatePath(dest, {
    directory: true
  });
  maintenance.fsyncDir(meta);
  for (const [src, name] of [...recoveryFiles('recovery.cjs'), ['upgrade-bootstrap.cjs', 'bootstrap.cjs']]) {
    const target = path.join(dest, name),
      staging = target + '.' + crypto.randomBytes(8).toString('hex') + '.staging';
    fs.copyFileSync(path.join(library, src), staging, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(staging, 0o600);
    const fd = fs.openSync(staging, 'r');
    try {
      maintenance.fsyncFd(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staging, target);
    maintenance.fsyncDir(dest);
  }
  // Stable paths are reused by later attempts in a long-lived process. Drop
  // the previous generation only after every replacement is durable.
  for (const name of ['maintenance.cjs', 'recovery.cjs', 'installer.cjs', 'bootstrap.cjs', 'remove-owned-tree.mjs']) {
    delete require.cache[path.join(dest, name)];
  }
  return path.join(dest, 'bootstrap.cjs');
}
export function declared(dir, { allowMissing = false } = {}) {
  const root = path.join(dir, 'skills');
  if (!fs.existsSync(root)) {
    if (allowMissing) return [];
    throw Error('package core declaration missing');
  }
  return fs.readdirSync(root, {
    withFileTypes: true
  }).filter(e => e.isDirectory()).map(e => e.name);
}
export function beginUpgrade(ctx, {
  zylosDir,
  skillsDir
}) {
  if (typeof ctx.firstTakeover !== 'boolean' || typeof ctx.dashboardOwnerManaged !== 'boolean') throw Error('upgrade source decisions must be inspected before beginning');
  zylosDir = fs.realpathSync(zylosDir);
  // Canonical deployment roots make recovery identities independent of aliases.
  const expectedSkills = path.join(zylosDir, ".claude", "skills");
  if (fs.realpathSync(skillsDir) !== fs.realpathSync(expectedSkills)) throw Error("skills directory is outside deployment layout");
  skillsDir = expectedSkills;
  const found = maintenance.discover(zylosDir);
  if (found.candidates.length || found.diagnostics.length || found.marker) throw Error('unresolved prior upgrade transaction');
  const id = 'upgrade-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex'),
    dir = path.join(zylosDir, '.backup', 'self-upgrade', id);
  const manifest = [...new Set([...declared(ctx.coreDir), ...declared(ctx.tempDir)])].sort().map(name => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(name)) throw Error('invalid core declaration');
    const p = path.join(fs.realpathSync(skillsDir), name);
    let existing;
    try {
      existing = fs.lstatSync(p);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw Error('core skill target must be an individual real directory: ' + name);
    return {
      name,
      existedBefore: fs.existsSync(p),
      backedUp: false,
      originalHash: fs.existsSync(p) ? maintenance.treeHash(p, {excludeNodeModules:false}) : null
    };
  });
  const packageJson = path.join(ctx.coreDir, 'package.json'),
    ecosystem = path.join(zylosDir, 'pm2', 'ecosystem.config.cjs');
  const databaseMode = ctx.databaseMode === 'unchanged' ? 'unchanged' : 'migrate';
  const managedServices = maintenance.services({
    skillsDir, zylosDir
  });
  const j = {
    formatVersion: 1,
    transactionId: id,
    toolPaths: { pm2: toolPath('pm2'), ps: toolPath('ps') },
    zylosDir: path.resolve(zylosDir),
    skillsDir: path.resolve(skillsDir),
    nodePath: process.execPath,
    from: ctx.from,
    to: ctx.to,
    firstTakeover: ctx.firstTakeover,
    dashboardOwnerManaged: ctx.dashboardOwnerManaged,
    phase: 'preparing',
    databaseMode,
    installationIntent: false,
    automaticResume: maintenance.canRecognizeProcesses(),
    coreManifest: manifest,
    originalServices: managedServices.filter(s => s.status === 'online'),
    dashboardWasStopped: managedServices.some(s => s.name === 'zylos-dashboard' && s.status === 'stopped'),
    // Services refuse to start on a database older than their code, so PM2
    // leaves them errored (or still cycling) until the migration has run.
    // Forward completion restarts them; recovery never does.
    erroredServices: databaseMode === 'migrate' ?
      [...new Set(managedServices.filter(s => ['errored', 'waiting restart', 'launching'].includes(s.status)).map(s => s.name))] : [],
    knownProcesses: [],
    initialIdentity: {
      cliRoot: path.join(ctx.coreDir, 'cli'),
      cliHash: maintenance.treeHash(path.join(ctx.coreDir, 'cli')),
      packageJson,
      packageHash: maintenance.hash(packageJson),
      nodePath: process.execPath,
      workerPath: path.join(ctx.coreDir, 'cli', 'lib', 'core-db-backup-worker.js'),
      workerHash: maintenance.hash(path.join(ctx.coreDir, 'cli', 'lib', 'core-db-backup-worker.js')),
      ecosystemHash: fs.existsSync(ecosystem) ? maintenance.hash(ecosystem) : null,
      databases: maintenance.databasePaths(ORIGINAL_DEPLOYMENT_FORMAT_VERSION).map(source => ({
        source,
        exists: fs.existsSync(path.join(zylosDir, source))
      }))
    },
    cleanup: {
      complete: false
    }
  };
  // The existing machine startup chain launches the runtime; this entry only
  // supplies durable file discovery before normal C4/session imports.
  let controllerMaintenance = maintenance;
  const activeRoot = path.dirname(dir);
  const stagingRoot = path.join(zylosDir, '.backup', 'self-upgrade-staging');
  for (const base of [activeRoot, stagingRoot]) {
    fs.mkdirSync(base, {
      recursive: true,
      mode: 0o700
    });
    maintenance.privatePath(base, {
      directory: true
    });
    maintenance.fsyncDir(path.dirname(base));
  }
  // Recursive creation may also publish .backup in the deployment root.
  maintenance.fsyncDir(zylosDir);
  const staging = path.join(stagingRoot, id);
  fs.mkdirSync(staging, {
    mode: 0o700
  });
  // Publish only after a complete durable journal and live controller exist.
  let release;
  try {
    for (const [src, name] of recoveryFiles()) {
      const file = path.join(staging, name);
      fs.copyFileSync(path.join(library, src), file, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(file, 0o600);
      const fd = fs.openSync(file, 'r');
      try { maintenance.fsyncFd(fd); } finally { fs.closeSync(fd); }
    }
    maintenance.fsyncDir(staging);
    j.recoveryHashes = Object.fromEntries(recoveryFiles().map(([, name]) => [name, maintenance.hash(path.join(staging, name))]));
    controllerMaintenance = require(path.join(staging, 'maintenance.cjs'));
    controllerMaintenance.retainTools(j.toolPaths);
    controllerMaintenance.retainRemoval(j.recoveryHashes['remove-owned-tree.mjs']);
    ctx.maintenance = controllerMaintenance;
    maintenance.update(staging, j);
    release = controllerMaintenance.acquire(staging, {publishedDir: dir});
    fs.renameSync(staging, dir);
    maintenance.fsyncDir(activeRoot);
    maintenance.fsyncDir(stagingRoot);
  } catch (error) {
    try { release?.(); } catch (cleanupError) { error.controllerReleaseError = cleanupError.message; }
    // Only our unpublished attempt is disposable. If rename succeeded, retain
    // the active journal for file-only recovery even when directory fsync fails.
    try {
      if (fs.existsSync(staging)) {
        removeOwnedTree(stagingRoot, staging);
        maintenance.fsyncDir(stagingRoot);
      }
    } catch (cleanupError) { error.stagingCleanupError = cleanupError.message; }
    throw error;
  }
  ctx.releaseControl = release;
  ctx.transactionDir = dir;
  ctx.transactionId = id;
  ctx.journal = j;
  ctx.coreManifest = manifest;
  ctx.backupDir = path.join(dir, 'code');
  ctx.servicesWereRunning = j.originalServices.map(s => s.name);
  ctx.upgradeProtected = true;
  ctx.frozenRecoveryPath = path.join(dir, 'runner.cjs');
  ctx.frozenRecoveryHash = maintenance.hash(ctx.frozenRecoveryPath);
  deployUpgradeBootstrap(zylosDir, {transactionDir:dir});
  return j;
}
export function saveProtectedCode(ctx) {
  const maintenance = maintenanceFor(ctx);
  const j = ctx.journal,
    dir = ctx.transactionDir;
  fs.mkdirSync(ctx.backupDir, {
    recursive: true,
    mode: 0o700
  });
  for (const e of j.coreManifest) {
    if (!e.existedBefore) continue;
    const p = maintenance.target(j, e.name),
      dest = path.join(ctx.backupDir, 'skills', e.name);
    maintenance.copyTreePreservingModes(p, dest);
    if (maintenance.treeHash(dest, {excludeNodeModules:false}) !== e.originalHash) throw Error('core backup changed during copy');
    maintenance.fsyncTree(dest);
    maintenance.fsyncDir(path.dirname(dest));
    e.backedUp = true;
    maintenance.update(dir, j);
  }
  const ecosystem = path.join(j.zylosDir, 'pm2', 'ecosystem.config.cjs');
  if (j.initialIdentity.ecosystemHash) {
    const dest = path.join(ctx.backupDir, 'pm2', 'ecosystem.config.cjs');
    fs.mkdirSync(path.dirname(dest), {
      recursive: true
    });
    fs.copyFileSync(ecosystem, dest);
  }
  maintenance.fsyncTree(ctx.backupDir);
  maintenance.fsyncDir(dir);
  maintenance.update(dir, j, {
    phase: 'code_saved'
  });
}
export function timeUpgradeStep(ctx, name, work) {
  const m = maintenanceFor(ctx), j = ctx.journal, dir = ctx.transactionDir;
  const timestamp = () => new Date((ctx.now ?? Date.now)()).toISOString();
  const startedAt = timestamp();
  m.update(dir, j, {stepTimings:{...j.stepTimings,[name]:{startedAt}}});
  let report, failure;
  try {
    report = work();
    return report;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const databaseTimings = (failure ?? report)?.databaseTimings;
    const timing = {startedAt,finishedAt:timestamp(),...(databaseTimings && {databases:databaseTimings})};
    try {
      m.update(dir, j, {stepTimings:{...j.stepTimings,[name]:timing}});
    } catch (error) {
      if (!failure) throw error;
      failure.message += `; could not record ${name} timing: ${error.message}`;
    }
  }
}

export function prepareProtectedInstall(ctx, overrides = {}) {
  const maintenance = maintenanceFor(ctx);
  const j = ctx.journal,
    dir = ctx.transactionDir;
  const deps = prepareRecoveryDependencies(dir, j.zylosDir, {driverRoot:ctx.coreDir});
  maintenance.marker(j.zylosDir, dir, j);
  maintenance.update(dir, j, {
    phase: 'stopping'
  });
  maintenance.stop(j);
  maintenance.update(dir, j, {
    phase: 'offline'
  });
  if (j.databaseMode !== 'unchanged') {
    timeUpgradeStep(ctx, 'rehearsal', ()=>(overrides.rehearse ?? rehearseCoreDbUpgrade)(j.zylosDir, ctx.tempDir, {
      driverRoot:j.skillsDir, dashboardOwnerManaged:j.dashboardOwnerManaged, reportTimings:true
    }));
  }
  const snapshot = (overrides.snapshot ?? createCoreDbSnapshot)({
    zylosDir: j.zylosDir,
    transactionId: j.transactionId,
    fromVersion: j.from,
    toVersion: j.to,
    formatVersion: ctx.snapshotFormatVersion ?? SNAPSHOT_FORMAT_VERSION,
    verifySnapshot: overrides.verifySnapshot,
    timeStep: (name, work)=>timeUpgradeStep(ctx, name, work)
  });
  ctx.dbBackupDir = snapshot.dbBackupDir;
  ctx.dbManifest = snapshot.manifest;
  ctx.dbSnapshotVerified = true;
  maintenance.update(dir, j, {
    phase: 'snapshot_saved',
    dbBackupDir: snapshot.dbBackupDir,
    snapshotManifestHash: maintenance.hash(path.join(snapshot.dbBackupDir, 'manifest.json'))
  });
  const descriptor = {
    formatVersion: 1,
    transactionId: j.transactionId,
    nodePath: deps.nodePath,
    workerPath: deps.workerPath,
    driverPath: deps.driverPath,
    runnerPath: path.join(dir, 'runner.cjs'),
    driverClosureRoot: deps.driverClosureRoot,
    hashes: {
      'installer.cjs': maintenance.hash(path.join(dir, 'installer.cjs')),
      'maintenance.cjs': maintenance.hash(path.join(dir, 'maintenance.cjs')),
      'runner.cjs': maintenance.hash(path.join(dir, 'runner.cjs')),
      'remove-owned-tree.mjs': maintenance.hash(path.join(dir, 'remove-owned-tree.mjs'))
    }
  };
  maintenance.durable(path.join(dir, 'descriptor.json'), descriptor);
  maintenance.update(dir, j, {
    phase: 'runner_saved'
  });
  maintenance.validateDescriptor(dir, j, descriptor);
  if (j.databaseMode !== 'unchanged') {
    timeUpgradeStep(ctx, 'original_database_check', ()=>{
      const checked = maintenance.preflight(dir, j, snapshot.manifest, {originalDeployment:true,reportTimings:true});
      if (checked.success === false) throw Error(checked.error || 'saved readonly worker self-check failed');
      return checked;
    });
  }
  maintenance.update(dir, j, {
    phase: 'prepared',
  });
}
export function markInstallationIntent(ctx) {
  const maintenance = maintenanceFor(ctx);
  maintenance.update(ctx.transactionDir, ctx.journal, {
    phase: 'installing',
    installationIntent: true
  });
}
export function recovery(ctx) {
  const maintenance = maintenanceFor(ctx);
  const release = () => {
    try {
      ctx.releaseControl?.();
    } finally {
      ctx.releaseControl = null;
    }
  };
  let saved = ctx.journal;
  try {
    const root = path.resolve(ctx.journal.zylosDir),
      id = ctx.transactionId || ctx.journal.transactionId;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id)) throw Error('invalid recovery transaction identity');
    const dir = path.join(root, '.backup', 'self-upgrade', id);
    saved = maintenance.transaction(root, dir);
    ctx.journal = saved;
    ctx.transactionDir = dir;
    const cutoff = maintenance.classifyCutoff(saved);
    if (cutoff === 'untrusted') throw Object.assign(Error('untrusted cutoff requires manual recovery'), {code:'CUTOFF_UNTRUSTED'});
    if (cutoff === 'closed' && saved.phase !== 'upgrade_complete') {
      maintenance.marker(root,dir,saved);
      const guidance = 'compensation is closed; use zylos upgrade --resume-finalize';
      let error = typeof saved.lastError === 'string' && saved.lastError.trim()
        ? saved.lastError.includes(guidance) ? saved.lastError : `${saved.lastError}; ${guidance}`
        : guidance;
      try { maintenance.stop(saved); } catch (cause) { error += '; isolation: ' + cause.message; }
      maintenance.update(dir,saved,{phase:'recovery_required',resumePhase:'compensation_closed',lastError:error});
      if (maintenance.canRecognizeProcesses()) release();
      return {attempted:false,completed:false,stage:'compensation_closed',error,recovery_required:true};
    }
    if (maintenance.terminalValid(saved)) {
      const cleanup = maintenance.finishTerminal(dir, saved);
      release();
      return {attempted:saved.phase === 'restored_complete', completed:saved.phase === 'restored_complete', stage:saved.phase, recovery_required:false, ...cleanup};
    }
    if (maintenance.canRecognizeProcesses()) release();
    // Resume only the frozen runner after checking its retained identity.
    let runner = path.join(dir, 'runner.cjs');
    if (maintenance.hash(runner) !== saved.recoveryHashes?.['runner.cjs']) throw Error('transaction recovery runner changed');
    if (saved.installationIntent && !maintenance.terminalValid(saved)) {
      const descriptor = maintenance.read(path.join(dir, 'descriptor.json'));
      maintenance.validateDescriptor(dir, saved, descriptor);
      runner = descriptor.runnerPath;
    }
    if (!maintenance.canRecognizeProcesses()) {
      if (typeof ctx.releaseControl?.withOwnership !== 'function') throw Error('live controller ownership unavailable; manual recovery required');
      maintenance.privatePath(runner);
      if (runner !== ctx.frozenRecoveryPath || maintenance.hash(runner) !== ctx.frozenRecoveryHash) throw Error('transaction recovery runner changed');
      // Frozen runner/maintenance are loaded from retained recovery material,
      // never the npm-replaced package. No parent/child ownership gap exists.
      const result = require(runner).resume(dir, {ownership: ctx.releaseControl.withOwnership});
      if (!result.recovery_required) release();
      return result;
    }
    const child = spawnSync(process.execPath, [runner, 'resume', '--transaction-dir', dir, '--json'], {
      encoding: 'utf8',
      timeout: 1800000
    });
    if (child.error) return {
      attempted: !!saved.installationIntent && !maintenance.terminalValid(saved),
      completed: false,
      stage: saved.phase,
      error: child.error.message,
      recovery_required: true
    };
    try {
      return JSON.parse(child.stdout);
    } catch {
      return {
        attempted: !!saved.installationIntent && !maintenance.terminalValid(saved),
        completed: false,
        stage: saved.phase,
        error: child.stderr || 'invalid recovery output',
        recovery_required: true
      };
    }
  } catch (error) {
    try {
      if (maintenance.canRecognizeProcesses()) release();
    } catch {}
    return {
      attempted: false,
      completed: false,
      stage: saved?.phase,
      error: error.message,
      recovery_required: true
    };
  }
}
export function protectedDataReady(ctx, overrides = {}) {
  const maintenance = maintenanceFor(ctx);
  const dir = ctx.transactionDir,
    j = maintenance.read(path.join(dir, 'journal.json'));
  if(j.phase!=='installing' || j.installationIntent!==true || j.transactionId!==ctx.transactionId) throw Error('data-ready requires own installing transaction');
  ctx.journal = j;
  // This function runs in the newly installed finalizer. Use its worker, not
  // the frozen snapshot worker whose code predates the installed migrations.
  if (j.databaseMode !== 'unchanged') {
    const manifest = maintenance.read(path.join(j.dbBackupDir,'manifest.json'));
    timeUpgradeStep(ctx, 'migration', ()=>(overrides.migrate ?? runCoreDbWorker)({
      action:'upgrade-migrate',zylosDir:j.zylosDir,schemaRoot:j.skillsDir,transactionDir:dir,transactionId:j.transactionId,manifest,reportTimings:true
    }));
    const verified=timeUpgradeStep(ctx, 'post_migration_check', ()=>(overrides.verify ?? runCoreDbWorker)({
      action:'offline-preflight',zylosDir:j.zylosDir,schemaRoot:j.skillsDir,requireCurrent:true,dashboardOwnerManaged:j.dashboardOwnerManaged===true,manifest,reportTimings:true
    }));
    ctx.databases=verified?.databases || null;
  }
  const current=maintenance.transaction(j.zylosDir,dir);
  const marker=maintenance.read(path.join(j.zylosDir,'.zylos/upgrade/active.json'));
  if(current.phase!=='installing' || current.installationIntent!==true || current.transactionId!==j.transactionId || marker.transactionId!==j.transactionId || marker.transactionDir!==dir) throw Error('active migration transaction changed before data-ready');
  ctx.journal = current;
}
export function protectedSuccess(ctx) {
  const maintenance = maintenanceFor(ctx);
  const dir = ctx.transactionDir,
    j = maintenance.read(path.join(dir, 'journal.json'));
  maintenance.update(dir, j, {
    phase: 'upgrade_complete',
    terminalEvidence: {
      verified: true,
      kind: 'code_data_services'
    },
    cleanup: {
      complete: false,
      codeRemoved: false,
      servicesRestored: true
    }
  });
  // Older transactions already handled retention during snapshot creation.
  // This transaction still holds the controller while retiring old snapshots.
  if (j.stepTimings?.verify_new_backup?.finishedAt && ctx.dbManifest) {
    ctx.journal = j;
    const warnings = [];
    try {
      timeUpgradeStep(ctx, 'verify_old_backups', ()=>{
        const result = retirePreviousCoreDbSnapshots({zylosDir:j.zylosDir,manifest:ctx.dbManifest});
        warnings.push(...result.warnings);
        return result;
      });
    } catch (error) {
      warnings.push(`Old database snapshot cleanup incomplete: ${error.message}`);
    }
    if (warnings.length) {
      ctx.runtimeWarnings = [...(ctx.runtimeWarnings || j.runtimeWarnings || []), ...warnings];
      try {
        maintenance.update(dir, j, {runtimeWarnings:ctx.runtimeWarnings});
      } catch (error) {
        ctx.runtimeWarnings.push(`Could not record database snapshot cleanup warnings: ${error.message}`);
      }
    }
  }
  // Finalization retains controller ownership through terminal cleanup.
  return maintenance.finishTerminal(dir,j);
}
