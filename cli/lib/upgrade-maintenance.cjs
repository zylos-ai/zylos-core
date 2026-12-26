'use strict';

// Copied to .zylos/upgrade before protection is enabled. Node builtins only;
// Linux uses util-linux flock; macOS retains exclusive admission until release.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let retainedRemoval;
// Bind while the transaction still has its staging path; keep the authenticated
// function after publication renames the directory or npm replaces the package.
function retainRemoval(expectedHash) {
  const helper = path.join(__dirname, 'remove-owned-tree.mjs');
  privatePath(helper);
  if (!/^[a-f0-9]{64}$/.test(expectedHash || '') || hash(helper) !== expectedHash) throw Error('transaction recovery material changed: remove-owned-tree.mjs');
  retainedRemoval = require('node:module').createRequire(__filename)(helper).removeOwnedTree;
}
function removeOwnedTree(root, target) {
  if (!retainedRemoval) {
    const source = path.basename(__filename) === 'upgrade-maintenance.cjs';
    // Stable bootstrap files are ordinary adjacent deployment dependencies,
    // just like maintenance.cjs itself; this directory has no transaction journal.
    const stable = path.basename(__dirname) === 'upgrade' && path.basename(path.dirname(__dirname)) === '.zylos';
    if (source || stable) {
      const helper = source ? path.resolve(__dirname, '../../skills/comm-bridge/scripts/remove-owned-tree.js')
        : path.join(__dirname, 'remove-owned-tree.mjs');
      privatePath(helper);
      retainedRemoval = require('node:module').createRequire(__filename)(helper).removeOwnedTree;
    } else {
      retainRemoval(read(path.join(__dirname, 'journal.json')).recoveryHashes?.['remove-owned-tree.mjs']);
    }
  }
  return retainedRemoval(root, target);
}
const crypto = require('node:crypto');
const cp = require('node:child_process');
const {isDeepStrictEqual} = require('node:util');
const SELF_HASH = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
const READY = new Set(['restored_data_ready', 'restored_verifying']);
const TERMINAL = new Set(['upgrade_complete', 'restored_complete', 'aborted_before_install']);
const DB_PATHS = ['comm-bridge/c4.db', 'scheduler/scheduler.db', 'web-console/web-console.db'];
const DASHBOARD_DB = 'components/dashboard/dashboard.db';
const ORIGINAL_DEPLOYMENT_FORMAT_VERSION = 2;
function databasePaths(formatVersion) {
  if (formatVersion === 1) return DB_PATHS;
  if (formatVersion === 2) return [...DB_PATHS, DASHBOARD_DB];
  if (formatVersion === 3) return [DB_PATHS[0], DB_PATHS[1], DASHBOARD_DB];
  throw Error('unsupported snapshot manifest format');
}
function databaseFormatForRows(rows, formatVersion) {
  if (!Array.isArray(rows)) throw Error('invalid database collection');
  for (const format of formatVersion === undefined ? [1, 2, 3] : [formatVersion]) {
    const expected = databasePaths(format);
    if (rows.length === expected.length && expected.every(source => rows.filter(row => row?.source === source).length === 1)) return format;
  }
  throw Error('invalid database collection for snapshot format');
}
function legacyUpgradeHistory(j) {
  const paths = j.initialIdentity?.databases?.map(d => d?.source);
  return j.formatVersion === 1 && j.phase === 'upgrade_complete' &&
    !Object.hasOwn(j, 'compensationCutoff') && !Object.hasOwn(j, 'recoveryHashes') &&
    paths?.length === DB_PATHS.length && paths.every((p, i) => p === DB_PATHS[i]);
}
function completedLegacyCutoffHistory(j) {
  // Released three-database records are history only, never recovery authority.
  const c = j.compensationCutoff;
  const fields = ['formatVersion', 'closed', 'transactionId', 'from', 'to', 'snapshotManifestHash'];
  return j.formatVersion === 1 && j.phase === 'upgrade_complete' && j.installationIntent === true &&
    !['recoveryHashes', 'postCutoff', 'dashboardInstall'].some(key => Object.hasOwn(j, key)) &&
    j.cleanup?.complete === true && j.cleanup.codeRemoved === true && j.cleanup.servicesRestored === true &&
    j.terminalEvidence?.verified === true && j.terminalEvidence.kind === 'code_data_services' && !j.terminalServicesStopped &&
    j.installerStarted === true && j.finalizerStarted === true &&
    j.installerExitConfirmed === true && j.finalizerExitConfirmed === true &&
    j.installerExitUnconfirmed === false && j.finalizerExitUnconfirmed === false &&
    c && !Array.isArray(c) && Object.keys(c).length === fields.length && fields.every(key => Object.hasOwn(c, key)) &&
    c.formatVersion === 1 && c.closed === true && c.transactionId === j.transactionId &&
    typeof j.from === 'string' && j.from.length > 0 && c.from === j.from &&
    typeof j.to === 'string' && j.to.length > 0 && c.to === j.to &&
    typeof j.snapshotManifestHash === 'string' && /^[a-f0-9]{64}$/.test(j.snapshotManifestHash) && c.snapshotManifestHash === j.snapshotManifestHash;
}
function originalDatabasePaths(j, {completedHistory = false} = {}) {
  const paths = j.initialIdentity?.databases?.map(d => d?.source);
  const legacyComplete = completedHistory && (legacyUpgradeHistory(j) || completedLegacyCutoffHistory(j) || TERMINAL.has(j.phase) && j.cleanup?.complete === true &&
    j.cleanup.servicesRestored === true && !Object.hasOwn(j, 'compensationCutoff') && !Object.hasOwn(j, 'recoveryHashes') && paths?.length === DB_PATHS.length && paths.every((p, i) => p === DB_PATHS[i]));
  const expected = databasePaths(legacyComplete ? 1 : 2);
  if (!paths || paths.length !== expected.length || paths.some((p,i) => p !== expected[i])) throw Error('invalid data-ready original database collection');
  return expected;
}
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const SANDBOX_COMPONENT = /^[a-z0-9][a-z0-9._-]{0,95}$/;
function classifyCutoff(j) {
  const present = Object.prototype.hasOwnProperty.call(j, 'compensationCutoff');
  const closedPhase = j.phase === 'compensation_closed' || j.phase === 'recovery_required' && j.resumePhase === 'compensation_closed';
  if (!present) return closedPhase ? 'untrusted' : 'none';
  if (!closedPhase && j.phase !== 'upgrade_complete') return 'untrusted';
  const c = j.compensationCutoff;
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!c || c.formatVersion !== 1 || c.closed !== true || c.transactionId !== j.transactionId ||
      !digest(c.snapshotManifestHash) || c.snapshotManifestHash !== j.snapshotManifestHash ||
      c.writer !== 'finalizer' || typeof c.closedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(c.closedAt) ||
      !Number.isFinite(Date.parse(c.closedAt))) return 'untrusted';
  return 'closed';
}
// Hash in fixed-size chunks: rollback hashes databases, and readFileSync rejects
// files over 2 GiB. The digest is identical to a whole-file read.
const HASH_CHUNK_BYTES = 1024 * 1024;
function hash(file) {
  const digest = crypto.createHash('sha256'),
    buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES),
    fd = fs.openSync(file, 'r');
  try {
    for (let bytes; (bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) digest.update(buffer.subarray(0, bytes));
  } finally {
    fs.closeSync(fd);
  }
  return digest.digest('hex');
}
function fsyncFd(fd) {
  // Use Node's platform synchronization contract. On macOS libuv attempts
  // F_FULLFSYNC but may fall back; success does not identify the sync level.
  return fs.fsyncSync(fd);
}
function assertProcessView() {
  const own = identity(), parent = process.ppid === 0 ? null : identity(process.ppid);
  // A parent outside this PID namespace is reported as PID 0 and has no /proc entry.
  if (own.unsupported || own.absent || parent && (parent.unsupported || parent.absent)) throw Error('process view incomplete; writer exit cannot be confirmed');
  const mounts = fs.readFileSync('/proc/mounts', 'utf8');
  if (mounts.split('\n').some(line => /\sproc\s/.test(line) && /(?:^|,)hidepid=(?!0(?:,|$))/.test(line.split(' ')[3] || ''))) throw Error('restricted process view; writer exit cannot be confirmed');
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try { fs.readFileSync('/proc/' + pid + '/stat'); fs.readFileSync('/proc/' + pid + '/cmdline'); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw Error('process view incomplete; writer exit cannot be confirmed'); }
  }
}
function canRecognizeProcesses(platform = process.platform) {
  try {
    if (platform !== process.platform || platform !== 'linux') return false;
    const owner = identity();
    if (owner.unsupported || owner.absent || !owner.boot || !owner.start) return false;
    assertProcessView();
    controllerFlock();
    return true;
  } catch { return false; }
}
function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fsyncFd(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function durable(file, value) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
    mode: 0o700
  });
  const tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fsyncFd(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}
function privatePath(file, {directory = false} = {}) {
  const s = fs.lstatSync(file);
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile())) throw Error('unsafe recovery path: ' + file);
  return s;
}
function read(file) {
  const s = privatePath(file);
  if (s.size > 1024 * 1024) throw Error('recovery JSON exceeds budget: ' + file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function transaction(root, dir) {
  root = fs.realpathSync(root);
  const active = path.join(root, '.backup', 'self-upgrade');
  privatePath(path.join(root, '.backup'), {directory: true});
  if (path.dirname(path.resolve(dir)) !== path.resolve(active) || !ID.test(path.basename(dir))) throw Error('invalid transaction directory');
  privatePath(active, {
    directory: true
  });
  privatePath(dir, {
    directory: true
  });
  const j = read(path.join(dir, 'journal.json'));
  if (j.formatVersion !== 1 || j.transactionId !== path.basename(dir) || j.zylosDir !== path.resolve(root) || !j.phase || !j.initialIdentity) throw Error('invalid journal identity');
  if (READY.has(j.phase)) validateReadyJournal(j);
  return j;
}
function validateOriginalJournal(j, {
  completeBackups = false, completedHistory = false
} = {}) {
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
  const i = j.initialIdentity;
  if (!i || typeof i !== 'object' || Array.isArray(i) || !absolute(j.nodePath) || i.nodePath !== j.nodePath || j.skillsDir !== path.join(j.zylosDir, '.claude', 'skills')) throw Error('invalid data-ready original deployment identity');
  const databases = originalDatabasePaths(j, {completedHistory});
  if (!absolute(i.packageJson) || !digest(i.packageHash) || !absolute(i.cliRoot) || !digest(i.cliHash) || !absolute(i.workerPath) || !digest(i.workerHash) || i.ecosystemHash !== null && !digest(i.ecosystemHash) || !Array.isArray(i.databases) || i.databases.length !== databases.length || i.databases.some((d, index) => !d || d.source !== databases[index] || typeof d.exists !== 'boolean')) throw Error('incomplete data-ready original identity');
  if (!Array.isArray(j.coreManifest) || !j.coreManifest.length || j.coreManifest.length > 256) throw Error('incomplete data-ready core manifest');
  const members = new Set();
  for (const e of j.coreManifest) {
    if (!e || !ID.test(e.name) || members.has(e.name) || typeof e.existedBefore !== 'boolean' || typeof e.backedUp !== 'boolean' || (e.existedBefore ? completeBackups && !e.backedUp || !digest(e.originalHash) : e.originalHash !== null)) throw Error('invalid data-ready core manifest');
    members.add(e.name);
  }
  if (!Array.isArray(j.originalServices) || j.originalServices.some(s => !s || typeof s.name !== 'string' || !s.name || typeof s.script !== 'string' || !path.isAbsolute(s.script))) throw Error('invalid data-ready original service set');
  if (j.originalServices.some(s => s.sandboxComponent !== undefined &&
      (typeof s.sandboxComponent !== 'string' || !SANDBOX_COMPONENT.test(s.sandboxComponent)))) {
    throw Error('invalid sandbox component in original service set');
  }
}
function validateReadyJournal(j, {completedHistory = false} = {}) {
  // data_ready releases normal business writers. Check durable records, never
  // current DB hashes: legitimate writes after data_ready must remain valid.
  if (j.installationIntent !== true) throw Error('invalid data-ready installation identity');
  if (j.dbBackupDir !== path.join(j.zylosDir, '.backup', 'db', j.transactionId) || typeof j.snapshotManifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(j.snapshotManifestHash)) throw Error('invalid data-ready installation/material identity');
  validateOriginalJournal(j, {
    completeBackups: true, completedHistory
  });
}
function terminalValid(j) {
  // A verified success awaiting code cleanup must never authorize compensation.
  // Historical upgrades retained their runner and maintenance after success;
  // their cleanup progress does not make the deployment unfinished again.
  const cleanupPending = legacyUpgradeHistory(j) || j.phase === 'upgrade_complete' && j.cleanup?.complete === false && j.cleanup.codeRemoved === false;
  if (!TERMINAL.has(j.phase) || !cleanupPending && j.cleanup?.complete !== true || j.cleanup?.servicesRestored !== true || j.terminalEvidence?.verified !== true) return false;
  try {
    if (j.phase === 'aborted_before_install') validateOriginalJournal(j, {completedHistory:true});else validateReadyJournal(j, {completedHistory:true});
  } catch {
    return false;
  }
  return j.phase === 'aborted_before_install' ? j.installationIntent === false && j.terminalEvidence.kind === 'original_deployment_and_readonly_data' : j.installationIntent === true && j.terminalEvidence.kind === 'code_data_services';
}
function provisionalAbortValid(j) {
  try {
    validateOriginalJournal(j);
    return j.phase === 'aborted_before_install' && j.installationIntent === false && j.terminalEvidence?.kind === 'original_deployment_and_readonly_data' && j.terminalEvidence?.verified === true;
  } catch {
    return false;
  }
}
// Ordinary entrypoints only consult the explicit active marker. Historical
// transactions are inspected by upgrade admission and explicit recovery tools.
function hasRecoveryMaterials(root) {
  const present = file => {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  try {
    for (const relative of ['.zylos', '.zylos/upgrade']) {
      const file = path.join(root, relative), stat = present(file);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        if (relative !== '.zylos' || !fs.statSync(file).isDirectory()) return true;
      } else if (!stat.isDirectory()) return true;
    }
    return !!present(path.join(root, '.zylos/upgrade/active.json'));
  } catch { return true; }
}

function hasRecoveryHistory(root) {
  const present = file => {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  // Unmarked clean terminals are history, not authority to execute recovery.
  // Inspect only bounded JSON/structure here, without owner/mode checks or code.
  const cleanTerminal = (j, id) => {
    const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
    let dbs;
    try { dbs = originalDatabasePaths(j, {completedHistory:true}); } catch { return false; }
    if (!j || j.formatVersion !== 1 || j.transactionId !== id || j.zylosDir !== fs.realpathSync(root) ||
        !['upgrade_complete', 'restored_complete', 'aborted_before_install'].includes(j.phase) ||
        !legacyUpgradeHistory(j) && j.cleanup?.complete !== true || j.cleanup?.servicesRestored !== true || j.terminalEvidence?.verified !== true ||
        j.terminalServicesStopped || j.installerExitUnconfirmed || j.finalizerExitUnconfirmed ||
        j.installerStarted && !j.installerExitConfirmed || j.finalizerStarted && !j.finalizerExitConfirmed) return false;
    const aborted = j.phase === 'aborted_before_install', i = j.initialIdentity;
    if (j.installationIntent !== !aborted || j.terminalEvidence.kind !== (aborted ? 'original_deployment_and_readonly_data' : 'code_data_services') ||
        !i || Array.isArray(i) || !absolute(j.nodePath) || i.nodePath !== j.nodePath || j.skillsDir !== path.join(j.zylosDir, '.claude', 'skills') ||
        !absolute(i.packageJson) || !digest(i.packageHash) || !absolute(i.cliRoot) || !digest(i.cliHash) ||
        !absolute(i.workerPath) || !digest(i.workerHash) || i.ecosystemHash !== null && !digest(i.ecosystemHash) ||
        !Array.isArray(i.databases) || i.databases.length !== dbs.length || i.databases.some((d, index) => !d || d.source !== dbs[index] || typeof d.exists !== 'boolean') ||
        !Array.isArray(j.coreManifest) || !j.coreManifest.length || j.coreManifest.length > 256 ||
        !Array.isArray(j.originalServices) || j.originalServices.some(s => !s || typeof s.name !== 'string' || !s.name || !absolute(s.script))) return false;
    const members = new Set();
    for (const e of j.coreManifest) {
      if (!e || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(e.name) || members.has(e.name) || typeof e.existedBefore !== 'boolean' ||
          typeof e.backedUp !== 'boolean' || (e.existedBefore ? !aborted && !e.backedUp || !digest(e.originalHash) : e.originalHash !== null)) return false;
      members.add(e.name);
    }
    return aborted || j.dbBackupDir === path.join(j.zylosDir, '.backup', 'db', id) && digest(j.snapshotManifestHash);
  };
  try {
    if (present(path.join(root, '.zylos/upgrade/active.json'))) return true;
    for (const relative of ['.zylos', '.zylos/upgrade', '.backup', '.backup/self-upgrade']) {
      const file = path.join(root, relative), stat = present(file);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        if (relative !== '.zylos' && relative !== '.backup' || !fs.statSync(file).isDirectory()) return true;
      } else if (!stat.isDirectory()) return true;
    }
    const active = path.join(root, '.backup/self-upgrade');
    if (!present(active)) return false;
    const entries = fs.readdirSync(active, {withFileTypes:true});
    if (entries.length > 10000) return true;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(entry.name)) return true;
      const file = path.join(active, entry.name, 'journal.json'), stat = present(file);
      if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024 ||
          !cleanTerminal(JSON.parse(fs.readFileSync(file, 'utf8')), entry.name)) return true;
    }
    // A marker published during the scan takes precedence over clean history.
    return !!present(path.join(root, '.zylos/upgrade/active.json'));
  } catch {
    return true;
  }
}
function discover(root, {
  budget = 10000
} = {}) {
  root = fs.realpathSync(root);
  if (!hasRecoveryHistory(root)) return {marker:null, candidates:[], diagnostics:[], blocked:false};
  const active = path.join(root, '.backup', 'self-upgrade');
  const markerFile = path.join(root, '.zylos', 'upgrade', 'active.json');
  let marker = null,
    activeCount = 0;
  const candidates = [],
    diagnostics = [];
  const addCandidate = candidate => {
    activeCount++;
    if (candidates.length < 8) candidates.push(candidate);
  };
  // lstat distinguishes genuinely absent materials from dangling links. Check
  // fixed parents too: a dangling parent makes every nested existsSync false.
  const present = file => {
    try {
      fs.lstatSync(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  // These pre-existing parents also hold ordinary runtime data.
  for (const relative of ['.zylos', '.zylos/upgrade', '.backup']) {
    const directory = path.join(root, relative);
    try {
      if (present(directory)) privatePath(directory, {directory: true});
    } catch (error) {
      diagnostics.push(error.message);
    }
  }
  try {
    if (present(markerFile)) {
      marker = read(markerFile);
      if (marker.formatVersion !== 1 || !ID.test(marker.transactionId) || marker.transactionDir !== path.join(active, marker.transactionId)) throw Error('invalid marker');
    }
  } catch (error) {
    marker = null;
    diagnostics.push(error.message);
  }
  let hasActive = false;
  try {
    hasActive = present(active);
  } catch (error) {
    diagnostics.push(error.message);
  }
  if (hasActive) {
    try {
      privatePath(active, {
        directory: true
      });
      const entries = fs.readdirSync(active, {
        withFileTypes: true
      });
      if (entries.length > budget) throw Error('transaction scan budget exhausted');
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.isSymbolicLink() || !ID.test(ent.name)) {
          diagnostics.push('unsafe transaction entry: ' + ent.name);
          continue;
        }
        const dir = path.join(active, ent.name);
        try {
          const j = transaction(root, dir);
          if (!terminalValid(j) || !legacyUpgradeHistory(j) && j.cleanup.complete !== true || j.installerExitUnconfirmed || j.finalizerExitUnconfirmed || j.finalizerStarted && !j.finalizerExitConfirmed || j.installerStarted && !j.installerExitConfirmed || j.terminalServicesStopped || marker?.transactionId === j.transactionId) addCandidate({
            dir,
            journal: j
          });
        } catch (e) {
          diagnostics.push(e.message);
        }
      }
    } catch (e) {
      diagnostics.push(e.message);
    }
  }
  if (marker && !candidates.some(c => c.journal.transactionId === marker.transactionId)) diagnostics.push('marker has no valid transaction');
  if (activeCount > 8) diagnostics.push('active transaction limit exceeded');
  return {
    marker,
    candidates,
    diagnostics,
    // Verified terminal data is available even while its final marker remains.
    // Unconfirmed children still isolate it; invalid terminal labels never do.
    blocked: diagnostics.length > 0 || candidates.some(c => c.journal.installerExitUnconfirmed || c.journal.finalizerExitUnconfirmed || TERMINAL.has(c.journal.phase) && (c.journal.finalizerStarted && !c.journal.finalizerExitConfirmed || c.journal.installerStarted && !c.journal.installerExitConfirmed) || !READY.has(c.journal.phase) && !terminalValid(c.journal) && !provisionalAbortValid(c.journal))
  };
}
// The active marker is published before stopping writers and retained until
// terminal cleanup. Daily checks read only its one referenced journal; old
// backups and unrelated transaction damage cannot change availability.
function discoverActive(root) {
  if (!hasRecoveryMaterials(root)) return {marker:null, candidates:[], diagnostics:[], blocked:false};
  const candidates = [], diagnostics = [];
  let marker = null;
  try {
    root = fs.realpathSync(root);
    for (const relative of ['.zylos', '.zylos/upgrade']) privatePath(path.join(root, relative), {directory:true});
    marker = read(path.join(root, '.zylos/upgrade/active.json'));
    const dir = path.join(root, '.backup/self-upgrade', marker.transactionId || '');
    if (marker.formatVersion !== 1 || !ID.test(marker.transactionId) || marker.transactionDir !== dir) throw Error('invalid active marker');
    candidates.push({dir, journal:transaction(root, dir)});
  } catch (error) { diagnostics.push(error.message); }
  return {marker, candidates, diagnostics,
    blocked: diagnostics.length > 0 || candidates.some(({journal:j}) =>
      j.installerExitUnconfirmed || j.finalizerExitUnconfirmed ||
      TERMINAL.has(j.phase) && (j.finalizerStarted && !j.finalizerExitConfirmed || j.installerStarted && !j.installerExitConfirmed) ||
      !READY.has(j.phase) && !((j.phase === 'compensation_closed' || j.phase === 'recovery_required' && j.resumePhase === 'compensation_closed') && classifyCutoff(j) === 'closed' && j.postCutoff?.items?.hooks?.state === 'done') && !terminalValid(j) && !provisionalAbortValid(j))};
}
function assertCoreDatabaseAvailable(root) {
  const d = discoverActive(root);
  if (d.blocked) {
    const e = Error('core database maintenance: ' + (d.diagnostics.join('; ') || d.candidates.map(c => `${c.journal.transactionId}:${c.journal.phase}`).join('; ')));
    e.code = 'ZYLOS_MAINTENANCE';
    throw e;
  }
}
function identity(pid = process.pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return {pid, unsupported:true};
  try {
    if (process.platform === 'darwin') return {pid, unsupported:true};
    let stat;
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' && process.platform === 'linux') return {pid, absent:true};
      throw error;
    }
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!/^\d+$/.test(start) || !boot) throw Error('invalid process identity');
    return {pid, boot, start};
  } catch {
    return {pid, unsupported:true};
  }
}
function alive(owner) {
  if (!owner || owner.unsupported || !owner.boot || !owner.start) throw Error('controller process identity unavailable');
  const now = identity(owner.pid);
  if (now.unsupported) throw Error('controller process identity query failed');
  return !now.absent && now.boot === owner.boot && now.start === owner.start;
}
// The guard inode is retained for the lifetime of the transaction. Kernel flock
// serializes the entire read/check/replace operation and releases on process
// death. An unlinkable PID/mkdir guard would repeat the stale-lock TOCTOU.
function controllerOperation(dir, operation, value) {
  const lock = path.join(dir, 'controller.json');
  if (operation === 'acquire') {
    if (!alive(value)) throw Error('transaction controller identity is not alive');
    if (fs.existsSync(lock) && alive(read(lock))) throw Error('transaction controller is still alive');
    durable(lock, value);
  } else if (operation === 'release') {
    if (fs.existsSync(lock)) {
      const current = read(lock);
      if (current.pid === value.pid && current.boot === value.boot && current.start === value.start && current.token === value.token) {
        fs.unlinkSync(lock);
        fsyncDir(dir);
      }
    }
  } else throw Error('invalid controller lock operation');
}
function controllerFlock() {
  for (const candidate of ['/usr/bin/flock', '/bin/flock']) {
    try {
      const executable = fs.realpathSync(candidate),
        s = fs.statSync(executable);
      if (s.isFile() && s.mode & 0o111) return executable;
    } catch {}
  }
  throw Error('trusted Linux flock executable unavailable');
}
function serializedController(dir, operation, value) {
  if (operation === 'release' && !fs.existsSync(dir)) return;
  privatePath(dir, {
    directory: true
  });
  const guard = path.join(dir, 'controller.guard');
  const fd = fs.openSync(guard, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile()) throw Error('unsafe controller guard');
    fsyncFd(fd);
    fsyncDir(dir);
    // /proc/self/fd/3 refers to the already validated inode, not a path that can
    // be swapped between validation and flock. The child has no runtime deps.
    const savedHelper = path.join(dir, 'maintenance.cjs');
    const helper = fs.existsSync(savedHelper) && hash(savedHelper) === SELF_HASH ? savedHelper : __filename;
    if (!fs.existsSync(helper) || hash(helper) !== SELF_HASH) throw Error('serialized controller helper unavailable or changed');
    const binary = controllerFlock();
    const args = ['--exclusive', '--no-fork', '--timeout', '5', '/proc/self/fd/3', process.execPath, helper];
    const r = cp.spawnSync(binary, [...args, '--controller-lock', operation, path.resolve(dir)], {
      input: JSON.stringify(value),
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe', fd]
    });
    if (r.error || r.status !== 0) throw Error(r.error?.message || r.stderr?.trim() || 'controller guard unavailable');
  } finally {
    fs.closeSync(fd);
  }
}
// Mac admission is never reclaimed by PID, age, or parseability. The live
// closure is the only ordinary-failure continuation capability; disk/CLI input
// cannot reconstruct it after interruption.
function acquireMac(dir, {publishedDir} = {}) {
  dir = path.resolve(dir);
  privatePath(dir, {directory:true});
  if (publishedDir !== undefined) {
    const j = read(path.join(dir, 'journal.json'));
    if (!ID.test(j.transactionId) || dir !== path.join(j.zylosDir, '.backup', 'self-upgrade-staging', j.transactionId) || publishedDir !== path.join(j.zylosDir, '.backup', 'self-upgrade', j.transactionId)) throw Error('invalid controller publication path');
  }
  const value = {mode:'live-owner', pid:process.pid, token:crypto.randomBytes(16).toString('hex')};
  const file = path.join(dir, 'controller.json');
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw Error('controller admission retained; interrupted macOS upgrade requires manual recovery');
    throw error;
  }
  try { fs.writeFileSync(fd, JSON.stringify(value)); fsyncFd(fd); fsyncDir(dir); }
  finally { fs.closeSync(fd); }
  let held = true, active = false;
  function location() { return fs.existsSync(dir) ? dir : publishedDir || dir; }
  function verify(expectedDir) {
    if (!held) throw Error('controller ownership already released');
    const currentDir = location();
    if (expectedDir !== undefined && fs.realpathSync(expectedDir) !== fs.realpathSync(currentDir)) throw Error('controller ownership belongs to another transaction');
    privatePath(currentDir, {directory:true});
    const current = read(path.join(currentDir, 'controller.json'));
    if (current.token !== value.token || current.pid !== value.pid || current.mode !== value.mode) throw Error('controller ownership changed');
    return currentDir;
  }
  function release() {
    if (!held) return;
    if (active) throw Error('cannot release controller during recovery');
    const currentDir = verify();
    fs.unlinkSync(path.join(currentDir, 'controller.json'));
    held = false;
    fsyncDir(currentDir);
  }
  release.withOwnership = (expectedDir, run) => {
    verify(expectedDir);
    if (active) throw Error('recovery already active');
    active = true;
    try { return run(); } finally { active = false; }
  };
  return release;
}
function acquire(dir, {
  publishedDir
} = {}) {
  if (!canRecognizeProcesses()) return acquireMac(dir, {publishedDir});
  const value = {
    ...identity(),
    token: crypto.randomBytes(16).toString('hex')
  };
  if (value.unsupported) throw Error('process identity verification unsupported');
  dir = path.resolve(dir);
  let publicationIdentity = null;
  if (fs.existsSync(path.join(dir, 'journal.json'))) {
    const j = read(path.join(dir, 'journal.json'));
    const valid = j.formatVersion === 1 && ID.test(j.transactionId) && j.transactionId === path.basename(dir) && typeof j.zylosDir === 'string' && path.isAbsolute(j.zylosDir) && fs.realpathSync(j.zylosDir) === j.zylosDir;
    if (publishedDir !== undefined) {
      if (!valid || dir !== path.join(j.zylosDir, '.backup', 'self-upgrade-staging', j.transactionId) || publishedDir !== path.join(j.zylosDir, '.backup', 'self-upgrade', j.transactionId)) throw Error('invalid controller publication path');
      privatePath(path.join(j.zylosDir, '.backup'), {directory: true});
      privatePath(path.dirname(dir), {
        directory: true
      });
      privatePath(path.dirname(publishedDir), {
        directory: true
      });
      publicationIdentity = {
        root: j.zylosDir,
        id: j.transactionId
      };
    }
  } else if (publishedDir !== undefined) throw Error('publication requires trusted initial journal');
  serializedController(dir, 'acquire', value);
  return () => {
    let location = dir;
    if (!fs.existsSync(dir) && publishedDir !== undefined) {
      try {
        privatePath(publishedDir, {
          directory: true
        });
        const saved = read(path.join(publishedDir, 'journal.json'));
        if (saved.transactionId !== publicationIdentity.id || saved.zylosDir !== publicationIdentity.root) throw Error('cannot release unverified published controller');
        location = publishedDir;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    serializedController(location, 'release', value);
  };
}
function update(dir, j, changes = {}) {
  const savedFile = path.join(dir, 'journal.json');
  if (fs.existsSync(savedFile)) {
    const saved = read(savedFile);
    const cutoff = classifyCutoff(saved);
    const next = {...j, ...changes};
    if (cutoff !== 'none') {
      if (JSON.stringify(saved.compensationCutoff) !== JSON.stringify(next.compensationCutoff)) throw Error('cutoff facts are immutable');
      if (cutoff === 'closed' && classifyCutoff(next) !== 'closed') throw Error('cannot reopen compensation after cutoff');
      if (cutoff === 'closed') {
        const inputs = value => {
          const copy = structuredClone(value);
          for (const item of Object.values(copy?.items || {})) {
            for (const field of ['state','attempts','lastError','warnings']) delete item[field];
          }
          return copy;
        };
        if (!isDeepStrictEqual(inputs(saved.postCutoff),inputs(next.postCutoff)) ||
            !isDeepStrictEqual(inputs(saved.dashboardInstall),inputs(next.dashboardInstall))) throw Error('cutoff publication inputs are immutable');
      }
      if (cutoff === 'untrusted' && (next.phase !== saved.phase || next.resumePhase !== saved.resumePhase)) throw Error('untrusted cutoff requires manual recovery');
    } else if (Object.prototype.hasOwnProperty.call(next, 'compensationCutoff') &&
        (classifyCutoff(next) !== 'closed' || next.phase !== 'compensation_closed' ||
         next.postCutoff?.items?.hooks?.state !== 'pending' || !Object.prototype.hasOwnProperty.call(next, 'dashboardInstall'))) {
      throw Error('cutoff must atomically publish phase and publication inputs');
    }
  }
  Object.assign(j, changes, {
    updatedAt: new Date().toISOString()
  });
  durable(path.join(dir, 'journal.json'), j);
  return j;
}
function marker(root, dir, j) {
  const active = path.join(root, '.backup', 'self-upgrade', j.transactionId);
  if (!ID.test(j.transactionId) || dir !== active) throw Error('invalid maintenance marker transaction path');
  durable(path.join(root, '.zylos', 'upgrade', 'active.json'), {
    formatVersion: 1,
    transactionId: j.transactionId,
    transactionDir: active
  });
}
function unmark(root, j) {
  const p = path.join(root, '.zylos', 'upgrade', 'active.json');
  if (fs.existsSync(p)) {
    const m = read(p);
    if (m.transactionId !== j.transactionId) throw Error('marker belongs to another transaction');
    fs.unlinkSync(p);
    fsyncDir(path.dirname(p));
  }
}
let retainedTools;
function retainTools(paths) {
  retainedTools = Object.freeze({ pm2: paths.pm2, ps: paths.ps });
}

function workerTool(name) {
  if (path.basename(__filename) === 'upgrade-maintenance.cjs') {
    return require('../../skills/comm-bridge/scripts/tool-paths.js').toolPath(name);
  }
  if (!retainedTools) retainTools(read(path.join(__dirname, 'journal.json')).toolPaths);
  const file = retainedTools[name];
  if (!path.isAbsolute(file)) throw Error('Invalid upgrade tool: ' + name);
  return file;
}

function command(bin, args, options = {}) {
  const executable = bin === 'pm2' || bin === 'ps' ? workerTool(bin) : bin;
  const r = cp.spawnSync(executable, args, {
    encoding: 'utf8',
    timeout: 30000,
    ...options
  });
  if (bin === 'ps' && r.error?.code === 'ENOENT') {
    const error = Error('Cannot confirm that write processes exited because the ps command is unavailable. Install procps, then retry the upgrade.');
    error.next = 'Install procps so the ps command is available, then retry the upgrade.';
    throw error;
  }
  if (r.error || r.status !== 0) throw Error(r.error?.message || String(r.stderr) || `${bin} exited ${r.status}`);
  return r.stdout;
}
// Processes other than this one that hold a database file open. Linux reads
// /proc/<pid>/fd; macOS asks lsof. Descriptors this user cannot read are not
// visible. checked is false when nothing could be observed: macOS without a
// working lsof, or another platform.
function databaseHolders(files) {
  const wanted = new Map();
  for (const file of files) {
    wanted.set(path.resolve(file), file);
    wanted.set(path.join(realOrRaw(path.dirname(file)), path.basename(file)), file);
  }
  const holders = new Map();
  const add = (pid, file) => holders.set(pid + '\0' + file, {pid, file});
  if (process.platform === 'linux') {
    for (const name of fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry))) {
      const pid = Number(name);
      if (pid === process.pid) continue;
      let fds;
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let link;
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        if (!wanted.has(link)) continue;
        add(pid, wanted.get(link));
      }
    }
  } else if (process.platform === 'darwin') {
    const present = files.filter(file => fs.existsSync(file));
    if (!present.length) return {holders: [], checked: true};
    // lsof also exits 1 when some listed file is not open; its output still
    // lists the holders. Without lsof nothing can be observed.
    const r = cp.spawnSync('lsof', ['-nP', '-Fpn', '--', ...present], {encoding:'utf8', timeout:30000});
    if (r.error) return {holders: [], checked: false};
    let pid;
    for (const line of r.stdout.split('\n')) {
      if (line[0] === 'p') pid = Number(line.slice(1));
      else if (line[0] === 'n' && pid !== process.pid && wanted.has(line.slice(1))) add(pid, wanted.get(line.slice(1)));
    }
  } else return {holders: [], checked: false};
  return {holders: [...holders.values()], checked: true};
}
// Rollback moves database files; a connection that closes meanwhile can merge
// and delete its -wal/-shm under it. Before anything is captured or moved,
// wait briefly for other processes to close the files, then stop untouched.
// When the platform offers no way to look, the journal says so.
function waitForDatabaseRelease(dir, j, {timeoutMs = 10000, intervalMs = 500} = {}) {
  const files = originalDatabasePaths(j).flatMap(source => ['', '-wal', '-shm'].map(suffix => path.join(j.zylosDir, source + suffix)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const {holders, checked} = databaseHolders(files);
    if (!checked) {
      if (j.databaseHolderCheck !== 'unavailable') update(dir, j, {databaseHolderCheck: 'unavailable'});
      return;
    }
    if (!holders.length) return;
    if (Date.now() >= deadline) {
      const pids = [...new Set(holders.map(holder => holder.pid))].sort((a, b) => a - b);
      throw Error(`Core databases are still open in another process (pid ${pids.join(', ')}). Stop the related services, then run zylos recovery resume.`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs);
  }
}
function realOrRaw(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}
function underRoot(file, roots) {
  return roots.some(root => file.startsWith(root + path.sep));
}
const KNOWN_WRITERS = /^(?:c4-(?:send|db|control|enqueue|queue)|scheduler|database|usage-monitor|core-db-backup-worker)\.(?:js|mjs)$/;
function installWriter(j, [executable, script]) {
  if (path.basename(executable || '') !== 'node' || !script || !path.isAbsolute(script) ||
      !KNOWN_WRITERS.test(path.basename(script))) return false;
  const roots = [j.skillsDir, j.zylosDir];
  return underRoot(path.normalize(script), roots) || underRoot(realOrRaw(script), roots.map(realOrRaw));
}
function linuxProcessArgv(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return [];
    throw error;
  }
}
function observedWriters(j) {
  // Linux preserves argument boundaries, including spaces in paths. On
  // other platforms ps provides a flattened command line.
  const linux = process.platform === 'linux';
  const columns = linux ? ['-eo', 'pid='] : ['-ww', '-eo', 'pid=,args='];
  const writers = [];
  for (const row of command('ps', columns).split('\n')) {
    const match = row.trim().match(/^(\d+)(?:\s+(.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || pid === process.ppid) continue;
    const args = match[2] || '';
    const argv = linux ? linuxProcessArgv(pid) : args.split(/\s+/, 2);
    if (installWriter(j, argv)) writers.push({pid, args: linux ? argv.join(' ').trimEnd() : args});
  }
  return writers;
}
function writerExitTimeout(writers) {
  const details = writers.map(({pid, args}) => {
    if (args === undefined) {
      try { args = linuxProcessArgv(pid).join(' ').trimEnd(); } catch {}
    }
    const commandLine = args?.replace(/[\x00-\x1f\x7f]/g, ' ') || 'command line unavailable';
    const abbreviated = commandLine.length > 300 ? commandLine.slice(0, 297) + '...' : commandLine;
    return `pid ${pid}: ${abbreviated}`;
  });
  return Error(`known CLI/worker exit grace exhausted (${details.join(', ')})`);
}
function pm2Processes() {
  const output = command('pm2', ['jlist']);
  // A cold PM2 daemon prints startup banners before the JSON array.
  const arrayStart = output.search(/(?:^|\n)\s*\[(?:\s*\{|\s*\])/);
  if (arrayStart < 0) throw Error('invalid PM2 list');
  const list = JSON.parse(output.slice(arrayStart).trim());
  if (!Array.isArray(list)) throw Error('invalid PM2 list');
  return list;
}
function sandboxRunnerComponent(args, root) {
  if (!Array.isArray(args)) return;
  const [runner, input] = args[0] === '--disable-sigusr1' ? args.slice(1) : args;
  if (typeof runner !== 'string' || !path.isAbsolute(runner) || !runner.endsWith('/cli/lib/sandbox/runner.js') ||
      typeof input !== 'string') return;
  let options;
  try { options = JSON.parse(input); } catch { return; }
  if (typeof options?.name !== 'string' || !SANDBOX_COMPONENT.test(options.name) ||
      typeof options.root !== 'string' || !path.isAbsolute(options.root) ||
      (root && realOrRaw(options.root) !== realOrRaw(root)) ||
      (options.role !== undefined && options.role !== 'service') ||
      options.staging || options.hook || options.opId !== undefined) return;
  return options.name;
}

function sandboxServiceComponent({script, interpreter, args}, root) {
  if (typeof script !== 'string' || interpreter !== 'none' ||
      !['node', 'nodejs'].includes(path.basename(script))) return;
  return sandboxRunnerComponent(args, root);
}

function pm2SandboxServiceComponent(process, root) {
  const env = process.pm2_env || {};
  return sandboxServiceComponent({script: env.pm_exec_path, interpreter: env.exec_interpreter, args: env.args}, root);
}

function services(j, list = pm2Processes()) {
  const roots = [j.skillsDir, path.resolve(j.skillsDir)];
  try {
    roots.push(fs.realpathSync(j.skillsDir));
  } catch {}
  // PM2 keeps the script path it was launched with, which may go through a
  // symlinked HOME or ZYLOS_DIR while the journal records the real path. Only
  // absolute paths are resolved: a missing or relative path would otherwise
  // resolve against the current directory of the upgrade command.
  const managed = [];
  for (const p of list) {
    const script = String(p.pm2_env?.pm_exec_path || '');
    if (p.name === 'sandbox-gateway') continue;
    const sandboxComponent = j.zylosDir && pm2SandboxServiceComponent(p, j.zylosDir);
    if (sandboxComponent || underRoot(script, roots) || (path.isAbsolute(script) && underRoot(realOrRaw(script), roots))) {
      managed.push({
        name: p.name,
        status: p.pm2_env?.status,
        pid: p.pid,
        script,
        ...(sandboxComponent ? {sandboxComponent} : {}),
      });
    }
  }
  return managed;
}

function tcpListenerInodes(port) {
  const inodes = new Set();
  for (const table of ['tcp', 'tcp6']) {
    let rows;
    try {
      rows = fs.readFileSync(`/proc/net/${table}`, 'utf8').trim().split('\n').slice(1);
    } catch (error) {
      if (table === 'tcp6' && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      if (fields[3] === '0A' && parseInt(fields[1]?.split(':')[1], 16) === port
          && /^[1-9]\d*$/.test(fields[9] || '')) inodes.add(fields[9]);
    }
  }
  return inodes;
}

function untrackedDashboardListener(j, list, managed) {
  if (process.platform !== 'linux') return null;
  const expected = path.join(j.skillsDir, 'dashboard/src/index.js');
  const dashboard = managed.find(p => p.name === 'zylos-dashboard' && path.isAbsolute(p.script)
    && realOrRaw(p.script) === realOrRaw(expected));
  if (!dashboard) return null;

  try {
    // Mirror Dashboard loadConfig's port fallback for missing or malformed JSON
    // and falsy ports, while keeping the maintenance worker's safe read checks.
    let configuredPort;
    try {
      configuredPort = read(path.join(j.zylosDir, 'components/dashboard/config.json')).port;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const port = Number(configuredPort || 3470);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const inodes = tcpListenerInodes(port);
    if (!inodes.size) return null;

    const pm2Home = process.env.PM2_HOME || path.join(os.homedir(), '.pm2');
    const daemonPid = Number(fs.readFileSync(path.join(pm2Home, 'pm2.pid'), 'utf8').trim());
    const daemon = identity(daemonPid);
    if (!daemon.start || fs.statSync(`/proc/${daemonPid}`).uid !== process.getuid()) return null;
    const [title] = linuxProcessArgv(daemonPid);
    const daemonHome = /^PM2 v[^ ]+: God Daemon \((.*)\)$/.exec(title)?.[1];
    if (!daemonHome || realOrRaw(daemonHome) !== realOrRaw(pm2Home)) return null;

    const registeredPids = new Set(list.map(p => p.pid));
    for (const entry of fs.readdirSync('/proc')) {
      const pid = Number(entry);
      if (!/^\d+$/.test(entry) || !pid || registeredPids.has(pid)) continue;
      const proc = `/proc/${pid}`;
      try {
        const [commandLine] = linuxProcessArgv(pid);
        // PM2's Node fork container sets the process title to its script path.
        if (commandLine !== `node ${dashboard.script}` && commandLine !== `node ${expected}`) continue;
        if (fs.statSync(proc).uid !== process.getuid()) continue;
        const stat = fs.readFileSync(path.join(proc, 'stat'), 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(fields[1]) !== daemonPid) continue;
        const fdDir = path.join(proc, 'fd');
        for (const fd of fs.readdirSync(fdDir)) {
          let target;
          try { target = fs.readlinkSync(path.join(fdDir, fd)); }
          catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
            throw error;
          }
          const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
          if (inodes.has(inode) && tcpListenerInodes(port).has(inode)
              && !pm2Processes().some(p => p.pid === pid)
              && identity(pid).start === fields[19] && alive(daemon)) return {pid, port};
        }
      } catch {
        // Processes may disappear or be unreadable during inspection.
      }
    }
  } catch {
    // Partial or inaccessible process information leaves the PM2 check in charge.
  }
  return null;
}

function confirmServicesStopped(j) {
  const list = pm2Processes();
  const managed = services(j, list);
  const listener = untrackedDashboardListener(j, list, managed);
  if (listener) {
    const error = Error(`Dashboard port ${listener.port} is still held by PID ${listener.pid}, an untracked child of the PM2 daemon.`);
    const ecosystem = path.join(j.zylosDir, 'pm2', 'ecosystem.config.cjs').replaceAll("'", "'\\''");
    error.next = [
      'The PM2 registration for zylos-dashboard may be damaged. Restarting it can leave another untracked Dashboard process.',
      'In a regular shell for this instance, run pm2 stop zylos-dashboard.',
      `Verify that PID ${listener.pid} is an old Dashboard process before stopping it. Verify and stop any other untracked Dashboard listener on port ${listener.port}, then confirm the port is free.`,
      'Run pm2 delete zylos-dashboard.',
      `Run pm2 start '${ecosystem}' --only zylos-dashboard.`,
      `Confirm that the PID PM2 lists for zylos-dashboard owns the listener on port ${listener.port}, then retry the upgrade.`,
    ].join(' ');
    throw error;
  }
  const running = managed.filter(p => !['stopped', 'errored'].includes(p.status) || p.pid > 0);
  if (running.length) throw Error('managed services not confirmed stopped: ' + running.map(p => `${p.name} (status=${p.status}, pid=${p.pid})`).join('; '));
}
function stop(j) {
  if (!canRecognizeProcesses()) return stopObserved(j);
  for (const p of services(j)) if (!['stopped', 'errored'].includes(p.status)) command('pm2', ['stop', p.name]);
  confirmServicesStopped(j);
  const found = observedWriters(j).map(({pid, args}) => ({...identity(pid), args})).filter(p => !p.absent);
  const known = [...(j.knownProcesses || []), ...found];
  const deadline = Date.now() + 10000;
  for (;;) {
    const waiting = known.filter(p => p.pid !== process.pid && alive(p));
    if (!waiting.length) return;
    if (Date.now() >= deadline) throw writerExitTimeout(waiting);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}
// Live ownership never reclaims a controller or kills observed writers. PM2
// stops managed services and ps drains known one-shot writers; an incomplete
// Linux process view cannot establish writer quiescence.
function stopObserved(j) {
  // A successful but incomplete Linux ps view cannot prove writer quiescence.
  if (process.platform === 'linux') {
    assertProcessView();
  }
  for (const p of services(j)) if (!['stopped', 'errored'].includes(p.status)) command('pm2', ['stop', p.name]);
  confirmServicesStopped(j);
  const deadline = Date.now() + 10000;
  for (;;) {
    const writers = observedWriters(j);
    if (!writers.length) return;
    if (Date.now() >= deadline) throw writerExitTimeout(writers);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}
function ecosystemServiceNames(ecosystem) {
  try {
    const output = command(process.execPath, ['-e', `
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    try {
      const config = require(process.argv[1]);
      if (!Array.isArray(config?.apps)) throw Error('invalid ecosystem apps');
      const names = config.apps.map(app => app?.name).filter(name => typeof name === 'string');
      write(JSON.stringify([...new Set(names)]));
    } catch (error) {
      process.stderr.write(String(error?.message ?? error));
      process.exitCode = 1;
    }
    `, path.resolve(ecosystem)]);
    return JSON.parse(output);
  } catch (error) {
    throw Error('failed to load ecosystem: ' + error.message);
  }
}
function validateSavedServices(j, saved) {
  const current = services(j), names = new Set();
  for (const service of saved) {
    const matching = current.filter(item => item.name === service?.name);
    if (!service?.name || names.has(service.name) || matching.length !== 1 || matching[0].script !== service.script ||
        matching[0].sandboxComponent !== service.sandboxComponent) {
      throw Error('original PM2 service record missing or changed: ' + service?.name);
    }
    names.add(service.name);
  }
}
// Frozen copy of the PM2 registration keys in pm2.js.
const PM2_APP_ENV_KEYS = [
  'pm_id', 'name', 'namespace', 'status', 'pm_exec_path', 'cwd', 'pm_cwd', 'pm_pid_path',
  'pm_out_log_path', 'pm_err_log_path', 'pm_log_path', 'exec_interpreter',
  'exec_mode', 'args', 'node_args', 'env', 'pid', 'command', 'username',
  'created_at', 'pm_uptime', 'restart_time', 'unstable_restarts', 'exit_code',
  'restart_delay', 'exp_backoff_restart_delay', 'prev_restart_delay',
  'kill_timeout', 'kill_retry_time', 'listen_timeout', 'wait_ready',
  'min_uptime', 'max_restarts', 'autorestart', 'autostart', 'stop_exit_codes',
  'cron_restart', 'watch', 'ignore_watch', 'treekill', 'shutdown_with_message',
  'windowsHide', 'merge_logs', 'log_type', 'log_date_format', 'instances',
  'instance_var', 'NODE_APP_INSTANCE', 'filter_env', 'automation', 'pmx',
  'pmx_module', 'axm_actions', 'axm_monitor', 'axm_options', 'axm_dynamic',
  'versioning', 'vizion', 'vizion_running', 'unique_id', 'PROCESS_TITLE',
  'km_link', 'PM2_INTERACTOR_PROCESSING',
];

function systemSendEnvironment() {
  // Strip session routing variables and inherited PM2 registration fields.
  const env = {...process.env};
  delete env.ZYLOS_RUN_ID;
  delete env.ZYLOS_SESSION_GROUP;
  delete env.ZYLOS_COMPONENT;
  if (Object.hasOwn(env, 'pm_id')) {
    for (const key of PM2_APP_ENV_KEYS) delete env[key];
  }
  return env;
}
function restartService(name) {
  command('pm2', ['restart', name, '--update-env'], {env: systemSendEnvironment()});
}
function serviceRequirements(j, {ecosystemPath, allowUpdatedEcosystem = false} = {}) {
  const original = j.originalServices || [];
  let ecosystem = ecosystemPath || path.join(j.zylosDir, 'pm2', 'ecosystem.config.cjs');
  const originalHash = j.initialIdentity?.ecosystemHash;
  if (originalHash === null) return {required: original, external: []};
  if (typeof originalHash !== 'string' || !/^[a-f0-9]{64}$/.test(originalHash)) throw Error('original ecosystem evidence missing');
  // Forward startup follows the deployment's existing symlink, as PM2 does.
  // Recovery still requires the original nonsymlink path and verified bytes.
  if (allowUpdatedEcosystem) ecosystem = fs.realpathSync(ecosystem);
  else privatePath(ecosystem);
  // Finalization has already verified publication and intentionally deploys the
  // new template. Recovery must instead retain the verified original bytes.
  const published = allowUpdatedEcosystem && classifyCutoff(j) === 'closed' && j.postCutoff?.items?.hooks?.state === 'done';
  if (!published && j.phase !== 'upgrade_complete' && hash(ecosystem) !== originalHash) throw Error('original ecosystem identity changed');
  const names = new Set(ecosystemServiceNames(ecosystem));
  return {required: original.filter(service => names.has(service.name)), external: original.filter(service => !names.has(service.name))};
}
async function waitForSandboxGateway(root, health, {now = () => performance.now(), sleep = require('node:timers/promises').setTimeout} = {}) {
  const deadline = now() + 10000;
  do {
    if ((await health(root)).status === 200) return;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(250, remaining));
  } while (now() < deadline);
  throw Error('Sandbox gateway did not become ready');
}

// The frozen recovery worker is synchronous and can run with Core absent.
// Probe the same Unix-socket HTTP endpoint and response as Step 12 in a child.
function waitForRecoveryGateway(j) {
  command(j.nodePath, ['-e', `
    const http = require('node:http');
    const socketPath = require('node:path').join(process.argv[1], 'sandbox/admin.sock');
    const health = () => new Promise(resolve => {
      const request = http.get({socketPath, path:'/admin/health', agent:false, signal:AbortSignal.timeout(500)}, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          body += chunk;
          if (body.length > 4096) request.destroy();
        });
        response.on('error', () => resolve({}));
        response.on('end', () => {
          try { resolve({status:JSON.parse(body)?.ok === true ? response.statusCode : 503}); }
          catch { resolve({}); }
        });
      });
      request.on('error', () => resolve({}));
      request.on('close', () => resolve({}));
    });
    (${waitForSandboxGateway.toString()})(process.argv[1], health).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  `, j.zylosDir], {timeout:12000});
}

function start(j) {
  const original = j.originalServices || [];
  if (!original.length) return;
  const {external} = serviceRequirements(j);
  if (external.length) validateSavedServices(j, external);
  const optional = new Set(external.map(service => service.name));
  if (j.initialIdentity?.ecosystemHash === null) validateSavedServices(j, original);
  const ecosystem = path.join(j.zylosDir, 'pm2', 'ecosystem.config.cjs');
  if (original.some(service => service.sandboxComponent)) {
    if (!j.initialIdentity?.ecosystemHash || hash(ecosystem) !== j.initialIdentity.ecosystemHash) {
      throw Error('Cannot restore the sandbox gateway without the verified original ecosystem');
    }
    command('pm2', ['startOrRestart', ecosystem, '--only', 'sandbox-gateway', '--update-env'], {
      env: systemSendEnvironment(),
    });
    waitForRecoveryGateway(j);
  }
  for (const saved of original) {
    if (optional.has(saved.name)) {
      try { restartService(saved.name); } catch { /* Final verification decides whether to warn. */ }
    } else if (j.initialIdentity?.ecosystemHash === null) restartService(saved.name);
    else command('pm2', ['startOrRestart', ecosystem, '--only', saved.name, '--update-env'], {env: systemSendEnvironment()});
  }
}
function verifyServices(j) {
  if (!(j.originalServices || []).length) { j.serviceWarnings = []; return; }
  const {required, external} = serviceRequirements(j);
  if (external.length) validateSavedServices(j, external);
  const deadline = Date.now() + 30000;
  do {
    const all = services(j);
    const online = service => all.some(item => item.name === service.name && item.status === 'online' && item.pid > 0);
    if (required.every(online)) {
      j.serviceWarnings = [...new Set(external.filter(service => !online(service)).map(service => service.name))]
        .map(name => `Service ${name} is not online; restart it manually.`);
      if ((j.originalServices || []).length) command('pm2', ['save']);
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  } while (Date.now() < deadline);
  throw Error('original services did not become online');
}
function treeHash(dir, {excludeNodeModules = true, includeModes = false} = {}) {
  const h = crypto.createHash('sha256');
  if (includeModes) h.update('root-mode:' + (fs.statSync(dir).mode & 0o7777) + '\0');
  function walk(current, prefix = '') {
    for (const n of fs.readdirSync(current).sort()) {
      if (excludeNodeModules && !prefix && n === 'node_modules') continue;
      const p = path.join(current, n),
        rel = prefix + n,
        s = fs.lstatSync(p);
      h.update(rel + '\0');
      if (includeModes && !s.isSymbolicLink()) h.update('mode:' + (s.mode & 0o7777) + '\0');
      if (s.isSymbolicLink()) h.update('link:' + fs.readlinkSync(p));else if (s.isDirectory()) {
        h.update('dir');
        walk(p, rel + '/');
      } else if (s.isFile()) h.update(fs.readFileSync(p));else throw Error('unsupported deployment file');
    }
  }
  walk(dir);
  return h.digest('hex');
}
function fsyncTree(dir) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name),
      st = fs.lstatSync(file);
    if (st.isDirectory()) fsyncTree(file);else if (st.isFile()) {
      const fd = fs.openSync(file, 'r');
      try {
        fsyncFd(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else if (!st.isSymbolicLink()) throw Error('unsupported durable deployment file');
  }
  fsyncDir(dir);
}
function copyTreePreservingModes(src, dest) {
  fs.cpSync(src, dest, {recursive:true, verbatimSymlinks:true});
  function apply(source, target) {
    const sourceStat = fs.lstatSync(source);
    if (sourceStat.isSymbolicLink()) return;
    if (sourceStat.isDirectory()) {
      for (const name of fs.readdirSync(source)) apply(path.join(source, name), path.join(target, name));
    } else if (!sourceStat.isFile()) throw Error('unsupported deployment file');
    fs.chmodSync(target, sourceStat.mode & 0o7777);
  }
  apply(src, dest);
}
function target(j, name) {
  if (!ID.test(name) || !j.coreManifest.some(e => e.name === name)) throw Error('invalid core member');
  const root = fs.realpathSync(j.skillsDir),
    p = path.join(root, name);
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (st?.isSymbolicLink()) throw Error('individual core skill symlink rejected');
  return p;
}
function sync(src, dest) {
  removeOwnedTree(fs.realpathSync(path.dirname(dest)), dest);
  copyTreePreservingModes(src, dest);
  fsyncTree(dest);
  fsyncDir(path.dirname(dest));
}
function worker(dir, j, payload) {
  const d = read(path.join(dir, 'descriptor.json'));
  validateDescriptor(dir, j, d);
  const result=cp.spawnSync(d.nodePath, [d.workerPath, JSON.stringify({
    ...payload,
    driverPath: d.driverPath
  })], {
    encoding:'utf8'
  });
  let response;
  try {response=JSON.parse(result.stdout);} catch {}
  if(result.error || result.status!==0) {
    const error=Object.assign(Error(response?.error?.message || result.error?.message || 'SQLite worker failed'), {
      code:typeof response?.error?.code === 'string' && response.error.code.length > 0
        ? response.error.code
        : 'UPGRADE_FAILED'
    });
    if (response?.error?.databaseTimings) error.databaseTimings=response.error.databaseTimings;
    throw error;
  }
  if(!response)throw Error('Invalid SQLite worker response');
  return response;
}
function validateDescriptor(dir, j, d) {
  dir = path.resolve(dir);
  privatePath(dir, {
    directory: true
  });
  if (d.formatVersion !== 1 || d.transactionId !== j.transactionId || d.nodePath !== j.nodePath || d.nodePath !== j.initialIdentity?.nodePath || typeof d.nodePath !== 'string' || !path.isAbsolute(d.nodePath)) throw Error('invalid recovery descriptor');
  const node = fs.realpathSync(d.nodePath),
    ns = fs.statSync(node);
  if (node !== fs.realpathSync(process.execPath) || !ns.isFile() || !(ns.mode & 0o111)) throw Error('untrusted recovery Node executable');
  const closure = path.join(dir, 'sqlite-runtime');
  const fixed = {
    runnerPath: path.join(dir, 'runner.cjs'),
    workerPath: path.join(closure, 'core-db-backup-worker.js'),
    driverPath: path.join(closure, 'node_modules', 'better-sqlite3', 'lib', 'index.js'),
    driverClosureRoot: closure
  };
  for (const [key, value] of Object.entries(fixed)) if (d[key] !== value) throw Error('recovery material outside fixed layout: ' + key);
  const names = ['installer.cjs', 'maintenance.cjs', 'runner.cjs'];
  if (j.recoveryHashes?.['remove-owned-tree.mjs'] || d.hashes?.['remove-owned-tree.mjs']) names.push('remove-owned-tree.mjs');
  if (!d.hashes || Array.isArray(d.hashes) || Object.keys(d.hashes).length !== names.length || names.some(name => !Object.hasOwn(d.hashes, name))) throw Error('missing required recovery material hashes');
  for (const name of names) {
    privatePath(path.join(dir, name));
    if (!/^[a-f0-9]{64}$/.test(d.hashes[name]) || hash(path.join(dir, name)) !== d.hashes[name]) throw Error('recovery material hash mismatch: ' + name);
  }
  // The independent closure is copied and probe-loaded before installation.
  // Its fixed entry paths must remain real files; runner hashes above protect
  // the three recovery controllers without re-hashing the native dependency tree.
  for (const file of [fixed.workerPath, fixed.driverPath, path.join(closure, 'package.json')]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file) throw Error('invalid driver closure entry: ' + file);
  }

}
function preflight(dir, j, expected, {originalDeployment = false, reportTimings = false} = {}) {
  const snapshotFormatVersion = expected ? databaseFormatForRows(expected.databases, expected.formatVersion) : 3;
  const restored = expected?.status === 'complete' && expected.databases.every(database =>
    database.status === 'missing' || j.dbRestore?.[database.source]?.complete === true);
  const originalPresence = originalDeployment && expected && (!restored || snapshotFormatVersion === 3);
  const presence = originalPresence ? j.initialIdentity.databases.map(database => ({
    source: database.source, status: database.exists ? 'complete' : 'missing'
  })) : expected && !restored ? expected.databases.map(database => ({
    source: database.source, status: database.status === 'missing' ? 'missing' : 'complete'
  })) : undefined;
  return worker(dir, j, {
    action: 'offline-preflight',
    zylosDir: j.zylosDir,
    schemaRoot: j.skillsDir,
    dashboardOwnerManaged: j.dashboardOwnerManaged === true && !(originalDeployment && j.firstTakeover === true),
    manifest: restored ? expected : undefined,
    expectedDatabases: presence,
    reportTimings,
    formatVersion: originalDeployment ? ORIGINAL_DEPLOYMENT_FORMAT_VERSION : snapshotFormatVersion
  });
}
function renameIntent(dir, j, key, source, dest, expectedHash) {
  j.actions ||= {};
  let a = j.actions[key];
  if (!a) {
    a = j.actions[key] = {
      source,
      dest,
      expectedHash,
      done: false
    };
    update(dir, j);
  }
  if (a.source !== source || a.dest !== dest || a.expectedHash !== expectedHash) throw Error('rename intent conflict: ' + key);
  const src = fs.existsSync(source),
    dst = fs.existsSync(dest);
  if (dst && !src) {
    if (hash(dest) !== expectedHash) throw Error('renamed material hash mismatch');
  } else if (src && !dst) {
    if (a.done || hash(source) !== expectedHash) throw Error('rename source changed');
    fs.renameSync(source, dest);
    const fd = fs.openSync(dest, 'r');
    try {
      fsyncFd(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDir(path.dirname(dest));
    if (path.dirname(dest) !== path.dirname(source)) fsyncDir(path.dirname(source));
  } else throw Error('ambiguous rename state: ' + key);
  a.done = true;
  update(dir, j);
}
function finishTerminal(dir, j) {
  if (!terminalValid(j)) throw Error('cannot finish unverified terminal');
  // Re-read durable authority: the caller may still hold the child's old state.
  const saved = transaction(j.zylosDir, dir);
  if (!terminalValid(saved)) throw Error('terminal journal is not durable');
  if (saved.terminalServicesStopped || saved.installerExitUnconfirmed || saved.finalizerExitUnconfirmed || saved.installerStarted && !saved.installerExitConfirmed || saved.finalizerStarted && !saved.finalizerExitConfirmed) return {complete:false, warnings:[]};
  if (saved.phase === 'upgrade_complete') {
    // Only the transaction's fixed code copy is disposable. Recovery programs,
    // snapshots, rescue files, logs and journals retain their original paths.
    const code = path.join(dir, 'code');
    try {
      if (fs.realpathSync(dir) !== path.resolve(dir)) throw Error('noncanonical transaction cleanup path');
      if (saved.cleanup.codeRemoved !== false || saved.cleanup.complete !== false) {
        update(dir, saved, {cleanup:{...saved.cleanup, complete:false, codeRemoved:false}});
      }
      let stat;
      try { stat = fs.lstatSync(code); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (stat) {
        privatePath(code, {directory:true});
        // Preflight all entries before unlinking nested links or owned files.
        removeOwnedTree(dir, code);
      }
      // Also sync on ENOENT: a prior attempt may have removed code but failed
      // before syncing the directory or recording completion.
      fsyncDir(dir);
      update(dir, saved, {cleanup:{...saved.cleanup, codeRemoved:true, complete:true}});
    } catch (error) {
      return {complete:false, warnings:[`Code cleanup pending at ${code}: ${error.message}`]};
    }
  }
  // Terminal evidence stays durable before removing the final active pointer.
  unmark(j.zylosDir, saved);
  return {complete:true, warnings:[]};
}

function validateRecoveryFiles(dir, j, names = ['runner.cjs', 'maintenance.cjs', 'installer.cjs']) {
  if (j.recoveryHashes?.['remove-owned-tree.mjs']) names = [...new Set([...names, 'remove-owned-tree.mjs'])];
  for (const name of names) {
    const file = path.join(dir, name);
    privatePath(file);
    if (!/^[a-f0-9]{64}$/.test(j.recoveryHashes?.[name] || '') || hash(file) !== j.recoveryHashes[name]) throw Error('transaction recovery material changed: ' + name);
  }
}
function runInstaller(dir, j, {stage, npmCli, args, cwd, timeout = 180000}) {
  validateRecoveryFiles(dir, j);
  privatePath(npmCli);
  if (path.basename(npmCli) !== 'npm-cli.js' || !path.isAbsolute(npmCli)) throw Error('untrusted npm CLI');
  update(dir, j, {installerStarted:true, installerStage:stage, installerPid:null, installerIdentity:null, installerExitConfirmed:false, installerExitUnconfirmed:false});
  const env={...process.env, ZYLOS_PROTECTED_INSTALL:'1'};
  delete env.ZYLOS_SKIP_POSTINSTALL;
  delete env.ZYLOS_UPGRADE_FROM_VERSION;
  const result = cp.spawnSync(j.nodePath, [path.join(dir, 'installer.cjs'), 'installer', dir], {cwd,
    input:JSON.stringify({npmCli,args,timeout}), env,
    encoding:'utf8', stdio:['pipe','pipe','pipe'], detached:true, timeout:timeout+10000, killSignal:'SIGKILL', maxBuffer:4*1024*1024});
  Object.assign(j, read(path.join(dir, 'journal.json')));
  const confirmed = require(path.join(dir, 'installer.cjs')).quiesce(dir, j, {terminate:true, kind:'installer'});
  update(dir, j, {installerExitConfirmed:confirmed.confirmed, installerExitUnconfirmed:!confirmed.confirmed});
  if (!confirmed.confirmed) throw Error(confirmed.error || 'installer exit unconfirmed');
  if (result.error || result.status !== 0) throw Error(result.error?.message || result.stderr?.trim() || 'npm ' + stage + ' failed');
  return result.stdout;
}
function packageBins(metadata) {
  const result = new Map();
  const declared = typeof metadata?.bin === 'string'
    ? {[String(metadata.name || '').split('/').pop()]:metadata.bin}
    : metadata?.bin;
  if (declared === undefined) return result;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw Error('invalid installed package bin mapping');
  for (const [name, target] of Object.entries(declared)) {
    if (!name || path.basename(name) !== name || typeof target !== 'string' || !target) throw Error('invalid installed package bin mapping');
    result.set(name, target);
  }
  return result;
}
function globalPackageLayout(sourceRoot) {
  sourceRoot = path.resolve(sourceRoot);
  const suffix = path.join('lib', 'node_modules', 'zylos');
  const prefix = path.dirname(path.dirname(path.dirname(sourceRoot)));
  if (path.join(prefix, suffix) !== sourceRoot) throw Error('installed package root is outside the supported global npm layout');
  return {sourceRoot, prefix, binDir:path.join(prefix, 'bin')};
}
function validateSupportedGlobalLayout(sourceRoot, metadata, {recovery = false} = {}) {
  const unsupported = message => Object.assign(Error(message), {code:'UNSUPPORTED_INSTALL_LAYOUT'});
  let layout;
  try { layout = globalPackageLayout(sourceRoot); }
  catch { throw unsupported('Installed Core is outside the supported global npm layout.'); }
  sourceRoot = layout.sourceRoot;
  let rootStat;
  try { rootStat = fs.lstatSync(sourceRoot); } catch (error) {
    if (recovery && error.code === 'ENOENT') return layout;
    throw unsupported('Installed Core must use the supported global npm layout.');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw unsupported('Installed Core must be a real global package directory.');
  }
  if (recovery) return layout;
  const {binDir} = layout;
  let binStat;
  try { binStat = fs.lstatSync(binDir); } catch { throw unsupported('The global npm bin directory is unavailable.'); }
  if (!binStat.isDirectory() || binStat.isSymbolicLink()) throw unsupported('The global npm bin path must be a real directory.');
  for (const [name, target] of packageBins(metadata)) {
    const expected = path.resolve(sourceRoot, target);
    if (expected === sourceRoot || !expected.startsWith(sourceRoot + path.sep)) throw unsupported('Installed Core declares an unsafe bin target.');
    let targetStat;
    try { targetStat = fs.statSync(expected); } catch { throw unsupported('Installed Core bin targets are unavailable.'); }
    if (!targetStat.isFile()) throw unsupported('Installed Core bin targets must be files.');
    const link = path.join(binDir, name);
    let stat;
    try { stat = fs.lstatSync(link); } catch { throw unsupported('Installed Core bin links do not match package metadata.'); }
    if (!stat.isSymbolicLink()) {
      throw unsupported('Installed Core bin links do not match package metadata.');
    }
    const resolved = path.resolve(binDir, fs.readlinkSync(link));
    if (resolved === sourceRoot || !resolved.startsWith(sourceRoot + path.sep)) throw unsupported('Installed Core bin links do not resolve into the package.');
  }
  return layout;
}
function reconcilePackageBins(sourceRoot, originalMetadata) {
  const desired = packageBins(originalMetadata);
  const {binDir} = globalPackageLayout(sourceRoot);
  for (const [name, target] of desired) {
    const link = path.join(binDir, name), expected = path.resolve(sourceRoot, target);
    if (expected === sourceRoot || !expected.startsWith(sourceRoot + path.sep)) throw Error('installed package bin target escapes package root');
    if (!fs.statSync(expected).isFile()) throw Error('installed package bin target is not a file: ' + name);
    let stat;
    try { stat = fs.lstatSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) {
      const current = path.resolve(binDir, fs.readlinkSync(link));
      if (current === expected) continue;
      if (current === sourceRoot || current.startsWith(sourceRoot + path.sep)) fs.unlinkSync(link);
      else throw Error('global package bin link is not owned by the package: ' + name);
    }
    else if (stat) throw Error('global package bin path is not a symlink: ' + name);
    fs.symlinkSync(path.relative(binDir, expected), link);
  }
  fsyncDir(binDir);
}
function restoreOriginalPackage(dir, j) {
  verifyFinalizerExit(dir, j);
  if (j.installationIntent !== true) return false;
  const original = j.originalPackage;
  const sourceRoot = original?.sourceRoot;
  const snapshot = path.join(path.resolve(dir), 'code', 'original-package');
  if (!original || original.path !== snapshot || sourceRoot !== path.dirname(j.initialIdentity.packageJson) || original.sourceVersion !== j.from ||
      typeof original.treeHash !== 'string' || !/^[a-f0-9]{64}$/.test(original.treeHash)) throw Error('original package preservation evidence missing');
  privatePath(snapshot, {directory:true});
  if (fs.realpathSync(snapshot) !== snapshot || treeHash(snapshot, {excludeNodeModules:false, includeModes:true}) !== original.treeHash) {
    throw Error('original package snapshot changed');
  }
  const metadata = read(path.join(snapshot, 'package.json'));
  if (metadata.version !== original.sourceVersion) throw Error('original package snapshot version changed');
  let currentHash = null;
  try {
    validateSupportedGlobalLayout(sourceRoot, metadata, {recovery:true});
    currentHash = treeHash(sourceRoot, {excludeNodeModules:false, includeModes:true});
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (j.originalPackageRestored && currentHash !== original.treeHash) {
    throw Error('completed original package restore changed; manual recovery required');
  }
  if (currentHash !== original.treeHash) {
    validateSupportedGlobalLayout(sourceRoot, metadata, {recovery:true});
    removeOwnedTree(fs.realpathSync(path.dirname(sourceRoot)), sourceRoot);
    copyTreePreservingModes(snapshot, sourceRoot);
    fsyncTree(sourceRoot);
    fsyncDir(path.dirname(sourceRoot));
    if (treeHash(sourceRoot, {excludeNodeModules:false, includeModes:true}) !== original.treeHash) throw Error('original package restore verification failed');
  }
  reconcilePackageBins(sourceRoot, metadata);
  if (!j.originalPackageRestored) update(dir, j, {originalPackageRestored:true});
  if (hash(j.initialIdentity.packageJson) !== j.initialIdentity.packageHash || treeHash(j.initialIdentity.cliRoot) !== j.initialIdentity.cliHash) throw Error('restored installed package identity mismatch');
}
// npm moves the installed package aside to one fixed sibling before replacing
// it and deletes that copy after a successful install (@npmcli/arborist
// retire-path.js). An installer killed in between leaves the copy behind, and
// the next install fails with ENOTEMPTY when it moves the package aside again.
function npmRetiredPath(packageRoot) {
  const hash = crypto.createHash('sha1').update(packageRoot).digest('base64').replace(/[^a-zA-Z0-9]+/g, '').slice(0, 8);
  return path.join(path.dirname(packageRoot), '.' + path.basename(packageRoot) + '-' + hash);
}
// Returns the first entry of `candidate` that is not identical in `reference`
// (same type, file bytes or link text), or null when every entry matches.
function firstDifference(candidate, reference) {
  const pending = [''];
  while (pending.length) {
    const rel = pending.pop(), name = rel || '.';
    const a = path.join(candidate, rel), b = path.join(reference, rel);
    const left = fs.lstatSync(a);
    let right;
    try { right = fs.lstatSync(b); } catch (error) { if (error.code === 'ENOENT') return name; throw error; }
    if (left.isSymbolicLink()) {
      if (!right.isSymbolicLink() || fs.readlinkSync(a) !== fs.readlinkSync(b)) return name;
    } else if (left.isDirectory()) {
      if (!right.isDirectory() || right.isSymbolicLink()) return name;
      for (const child of fs.readdirSync(a)) pending.push(path.join(rel, child));
    } else if (left.isFile()) {
      if (!right.isFile() || left.size !== right.size || !fs.readFileSync(a).equals(fs.readFileSync(b))) return name;
    } else return name;
  }
  return null;
}
// Runs after the original package has been restored, so the installer exit is
// confirmed. Only npm's fixed sibling for this transaction's recorded install
// target is examined, and it is removed only when every entry in it is
// identical to this transaction's saved original package. Failure never fails
// recovery: the directory stays and the caller reports the warning.
function removeInterruptedInstallStaging(dir, j) {
  if (j.installationIntent !== true) return {};
  const original = j.originalPackage;
  let sourceRoot, candidate;
  try {
    sourceRoot = globalPackageLayout(original.sourceRoot).sourceRoot;
    if (sourceRoot !== original.sourceRoot) return {};
    candidate = npmRetiredPath(sourceRoot);
  } catch { return {}; }
  try {
    let stat;
    try { stat = fs.lstatSync(candidate); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    if (!stat.isDirectory()) throw Error('it is not a directory');
    const snapshot = path.join(path.resolve(dir), 'code', 'original-package');
    if (original.path !== snapshot || sourceRoot !== path.dirname(j.initialIdentity?.packageJson || '') ||
        typeof original.treeHash !== 'string' || !/^[a-f0-9]{64}$/.test(original.treeHash)) throw Error('the saved original package is not recorded');
    privatePath(snapshot, {directory:true});
    if (treeHash(snapshot, {excludeNodeModules:false, includeModes:true}) !== original.treeHash) throw Error('the saved original package changed');
    const different = firstDifference(candidate, snapshot);
    if (different !== null) throw Error(different + ' is not identical to the saved original package');
    const parent = fs.realpathSync(path.dirname(sourceRoot));
    removeOwnedTree(parent, path.join(parent, path.basename(candidate)));
    fsyncDir(parent);
    return {removed:candidate};
  } catch (error) {
    return {warning:`npm staging directory ${candidate} was left in place: ${error.message}. ` +
      'The next upgrade fails with ENOTEMPTY until it is removed; confirm that no npm process is running, inspect it, then remove it manually.'};
  }
}
function verifyFinalizerExit(dir, j) {
  // Legacy detached-finalizer records require manual recovery; new transactions
  // never launch a finalizer child and cannot safely interpret its ownership.
  if (j.finalizerExitUnconfirmed || j.finalizerStarted && !j.finalizerExitConfirmed) throw Error('legacy finalizer requires manual recovery');
  if (j.installerExitUnconfirmed || j.installerStarted && !j.installerExitConfirmed) {
    const descriptorFile = path.join(dir, 'descriptor.json');
    if (fs.existsSync(descriptorFile)) validateDescriptor(dir, j, read(descriptorFile));
    validateRecoveryFiles(dir, j);
    const result = require(path.join(dir, 'installer.cjs')).quiesce(dir, j, {terminate:true, kind:'installer'});
    if (!result.confirmed) throw Error(result.error || 'installer exit requires verification before resume');
    update(dir, j, {installerExitUnconfirmed:false, installerExitConfirmed:true});
  }
}
// Both upgrade admission and the stable bootstrap execute this same boundary.
// The helper belongs to the caller's maintenance generation, never the frozen runner's.
const DEFAULT_RECOVERY_NEXT = 'Run zylos recovery status, then zylos recovery resume; preserve ambiguous materials for inspection.';
const CLOSED_RECOVERY_NEXT = 'Run zylos upgrade --resume-finalize to finish the closed transaction; use zylos upgrade --resume-finalize --status first to inspect it.';
function isClosedRecovery(found, m = module.exports) {
  if (found?.diagnostics?.length || found?.candidates?.length !== 1) return false;
  const journal = found.candidates[0].journal;
  try {
    if (journal?.phase !== 'upgrade_complete' && m.canRecognizeProcesses?.() === false) return false;
    return m.classifyCutoff(journal) === 'closed';
  } catch { return false; }
}
function recoveryNext(found, m = module.exports, fallback = DEFAULT_RECOVERY_NEXT) {
  return isClosedRecovery(found, m) ? CLOSED_RECOVERY_NEXT : fallback;
}
function recoveryFailureDetails(error, {next = DEFAULT_RECOVERY_NEXT} = {}) {
  return {
    recovery_required:true,
    code:typeof error?.code === 'string' && error.code ? error.code.slice(0,128) : 'UPGRADE_RECOVERY_REQUIRED',
    error:String(error?.message || error || 'Upgrade discovery failed.').slice(0,8192),
    next:String(error?.next || next).slice(0,2048)
  };
}
function recoverBeforeUpgrade(root, deps = {}) {
  const m = deps.maintenance ?? module.exports;
  let found;
  try {
    found = m.discover(root);
    if (!found.candidates.length && !found.diagnostics.length && !found.marker) return {active:false};
    const reject = (message, code = 'UPGRADE_RECOVERY_REQUIRED') => {
      throw Object.assign(new Error(message), {code, recovery_required:true, persisted:[], next:recoveryNext(found,m)});
    };
    if (found.diagnostics.length || found.candidates.length !== 1) {
      reject(['Upgrade recovery materials are ambiguous; preserve them for inspection.', ...found.diagnostics].join(' '));
    }
    if (!m.canRecognizeProcesses()) reject('Process identity cannot be verified; interrupted upgrade requires manual recovery.', 'MANUAL_RECOVERY_REQUIRED');
    const {dir,journal} = found.candidates[0];
    const controller = path.join(dir,'controller.json');
    if (fs.existsSync(controller) && m.alive(m.read(controller))) reject('An upgrade controller is still running.');
    try {m.validateRecoveryFiles(dir,journal);}
    catch (error) {reject(error.message);}
    const child = (deps.spawn ?? cp.spawnSync)(process.execPath,[path.join(dir,'runner.cjs'),'resume','--transaction-dir',dir],
      {encoding:'utf8',env:{...process.env},maxBuffer:4*1024*1024});
    if (child.error) reject(child.error.message);
    const exit = child.signal ? 'signal '+child.signal : 'status '+child.status;
    let result;
    try {result=JSON.parse(child.stdout);}
    catch {
      reject('Transaction recovery returned an invalid result ('+exit+').'+(child.stderr ? ' '+String(child.stderr).slice(0,8192) : ''));
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) reject('Transaction recovery returned an invalid result ('+exit+').');
    const reasons = [result.error,result.reason,...(Array.isArray(result.warnings) ? result.warnings : [])]
      .filter(value=>typeof value==='string' && value.trim()).join('; ');
    if (child.status !== 0 || result.recovery_required) reject(reasons || 'Transaction recovery did not complete ('+exit+').');
    const after = m.discover(root);
    if (after.candidates.length || after.diagnostics.length || after.marker) {
      reject([reasons,...after.diagnostics,'Transaction recovery still requires attention.'].filter(Boolean).join('; '));
    }
    return {active:true,result};
  } catch (error) {
    const details=recoveryFailureDetails(error,{next:recoveryNext(found,m)});
    throw Object.assign(new Error(details.error),details,{persisted:error?.persisted || []});
  }
}
module.exports = {
  retainTools,
  removeOwnedTree,
  retainRemoval,
  recoverBeforeUpgrade,
  recoveryFailureDetails,
  recoveryNext,
  isClosedRecovery,
  validateRecoveryFiles,
  runInstaller,
  restoreOriginalPackage,
  removeInterruptedInstallStaging,
  npmRetiredPath,
  validateSupportedGlobalLayout,
  copyTreePreservingModes,
  verifyFinalizerExit,
  classifyCutoff,
  fsyncFd,
  canRecognizeProcesses,
  transaction,
  validateOriginalJournal,
  DB_PATHS,
  databasePaths,
  ORIGINAL_DEPLOYMENT_FORMAT_VERSION,
  databaseFormatForRows,
  originalDatabasePaths,
  databaseHolders,
  waitForDatabaseRelease,
  legacyUpgradeHistory,
  READY,
  TERMINAL,
  hash,
  treeHash,
  fsyncTree,
  durable,
  fsyncDir,
  read,
  privatePath,
  discover,
  discoverActive,
  hasRecoveryMaterials,
  assertCoreDatabaseAvailable,
  identity,
  alive,
  acquire,
  update,
  marker,
  unmark,
  services,
  sandboxServiceComponent,
  sandboxRunnerComponent,
  waitForSandboxGateway,
  stop,
  stopObserved,
  installWriter,
  ecosystemServiceNames,
  serviceRequirements,
  validateSavedServices,
  restartService,
  start,
  verifyServices,
  target,
  sync,
  worker,
  preflight,
  validateDescriptor,
  renameIntent,
  terminalValid,
  finishTerminal
};
if (require.main === module && process.argv[2] === '--controller-lock') {
  try {
    controllerOperation(process.argv[4], process.argv[3], JSON.parse(fs.readFileSync(0, 'utf8')));
  } catch (e) {
    process.stderr.write(e.message + '\n');
    process.exitCode = 1;
  }
}
