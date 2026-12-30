import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { configLockArgs, detectConfigLockCapability } from '../config-lock.js';
import { validateSandboxName } from './profile-storage.js';
import { ensurePrivateDirectory, readBootId, readProcStat } from './run-record.js';
import { operationIsInProgress, read as readComponentOperation } from './component-operation.js';

export const UPGRADE_IN_PROGRESS = 'UPGRADE_IN_PROGRESS';
export { UPGRADE_BLOCKED_EXIT } from './exit-codes.js';

export function isComponentBusy(code) {
  return code === UPGRADE_IN_PROGRESS || code === 'operation_in_progress';
}

export function upgradeInProgress() {
  return Object.assign(new Error('Component upgrade in progress (UPGRADE_IN_PROGRESS)'), {
    code: UPGRADE_IN_PROGRESS, status: 409,
  });
}

export function upgradeTransactionPath(root, name) {
  return path.join(root, 'sandbox/upgrades', validateSandboxName(name) + '.json');
}

export function upgradeOwnerIsLive(transaction, { boot = readBootId, stat = readProcStat } = {}) {
  if (transaction.bootId !== boot() || !Number.isSafeInteger(transaction.ownerPid) || transaction.ownerPid <= 1) return false;
  try {
    const owner = stat(transaction.ownerPid);
    return owner.startTime === transaction.ownerPidStartTime && !['Z', 'X'].includes(owner.state);
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return false;
    throw error;
  }
}

export function assertComponentAdmission(root, name, opId, { operationId = opId, ...runner } = {}) {
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(name)) return;
  const operation = readComponentOperation(root, name);
  const ownsOperation = operation?.opId === operationId && typeof operationId === 'string';
  if (operationIsInProgress(operation) && !ownsOperation) {
    throw Object.assign(new Error('Component operation in progress'), { code: 'operation_in_progress', status: 409 });
  }
  return assertTransactionAdmission(root, name, opId, runner);
}

// Runtime launches use transaction admission so the coordinator can restart the committed service.
export function assertTransactionAdmission(root, name, opId, { parentPid = process.ppid, id } = {}) {
  const transaction = transactionFor(root, name, opId);
  if (!transaction) return;
  if (transaction.runId === id && typeof id === 'string' && transaction.ownerPid === parentPid &&
      ['pre_upgrade', 'post_upgrade', 'probing', 'rollback'].includes(transaction.phase)) return transaction;
  throw upgradeInProgress();
}

export function assertProfileReloadAdmission(root, name, opId) {
  const transaction = transactionFor(root, name, opId);
  if (transaction && !['switching', 'restoring'].includes(transaction.phase)) throw upgradeInProgress();
}

function transactionFor(root, name, opId) {
  // Legacy component names outside the sandbox namespace cannot own a transaction.
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(name)) return;
  const file = upgradeTransactionPath(root, name);
  let info;
  try { info = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT' && opId === undefined) return; throw error; }
  if (typeof opId === 'string' && info.isFile()) {
    const transaction = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (transaction.opId === opId && upgradeOwnerIsLive(transaction)) return transaction;
  }
  throw upgradeInProgress();
}

/**
 * flock locks the inherited open file description. Closing the parent's fd
 * releases it even on a crash. Callbacks are synchronous and cannot launch
 * or await a runner that needs admission.
 */
export function withComponentAdmission(root, name, operation, { platform = process.platform, spawn = spawnSync } = {}) {
  validateSandboxName(name);
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new Error(`Component admission locking is unsupported on ${platform}`);
  }
  ensurePrivateDirectory(path.join(root, 'sandbox'));
  const dir = ensurePrivateDirectory(path.join(root, 'sandbox/admission'));
  const fd = fs.openSync(path.join(dir, name + '.lock'),
    fs.constants.O_CREAT | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
      throw new Error('Invalid component admission lock');
    }
    if (platform === 'linux') {
      execFileSync('/usr/bin/flock', ['-x', '-w', '2', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd], timeout: 3000 });
    } else {
      lockMacAdmission(fd, spawn);
    }
    return operation();
  } finally {
    fs.closeSync(fd);
  }
}

function lockMacAdmission(fd, spawn) {
  const deadline = { timeout: 5000, killSignal: 'SIGKILL' };
  const capability = detectConfigLockCapability({
    platform: 'darwin',
    spawn: (command, args, options) => spawn(command, args, { ...options, ...deadline }),
  });
  if (!capability) throw new Error('Component admission lock unavailable on macOS');

  const args = configLockArgs(capability, 2000, ['/usr/bin/true']);
  const result = spawn(capability.executable, args, { stdio: ['ignore', 'ignore', 'pipe', fd], ...deadline });
  if (result.status === 75) throw new Error('Timed out waiting for the component admission lock');
  if (result.error?.code === 'ETIMEDOUT') throw new Error('Component admission lock helper timed out');
  if (result.error || result.status !== 0) {
    throw new Error('Component admission lock helper failed', { cause: result.error });
  }
}
