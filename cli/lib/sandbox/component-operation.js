import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertNoUpgrade } from '../upgrade-block.js';
import { assertComponentAdmission, upgradeOwnerIsLive, upgradeTransactionPath, withComponentAdmission } from './admission.js';
import { readComponentProfile, validateSandboxName } from './profile-storage.js';
import { ensurePrivateDirectory, readBootId, readProcStat } from './run-record.js';

const finished = new Set(['switched', 'restart_pending', 'failed']);
const pendingLifetimeMs = 30_000;

export function recordPath(root, name) {
  return path.join(root, 'sandbox/operations', validateSandboxName(name) + '.json');
}

export function readRecord(root, name) {
  try { return JSON.parse(fs.readFileSync(recordPath(root, name), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function write(root, name, record) {
  const file = recordPath(root, name);
  ensurePrivateDirectory(path.dirname(file));
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Cleanup is best effort so the original rename error reaches the caller.
    }
    throw error;
  }
  return record;
}

function owner() {
  return { bootId: readBootId(), ownerPid: process.pid, ownerPidStartTime: readProcStat(process.pid).startTime };
}

function enabled(root, name) {
  try { return readComponentProfile(root, name).enabled === true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function matchesOperation(file, opId) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8'))?.opId === opId; }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

function pendingExpired({ phase, startedAt }) {
  return phase === 'pending' && Date.now() - Date.parse(startedAt) > pendingLifetimeMs;
}

export function recordIsActive(record) {
  return !!record && !finished.has(record.phase) && !pendingExpired(record) && upgradeOwnerIsLive(record);
}

export function read(root, name) {
  const record = readRecord(root, name);
  if (!record) return null;
  const { bootId, ownerPid, ownerPidStartTime, request, ...operation } = record;
  const { opId, phase, rollback } = operation;
  let status;
  if (finished.has(phase)) {
    const rollbackFailed = phase === 'failed' && rollback === 'failed';
    if (!rollbackFailed && enabled(root, name) !== (phase !== 'failed')) return null;
    status = phase;
  } else if (pendingExpired(record)) {
    status = 'interrupted';
  } else if (recordIsActive(record)) {
    status = 'running';
  } else {
    const transaction = upgradeTransactionPath(root, name);
    status = matchesOperation(transaction, opId) || matchesOperation(transaction.slice(0, -5) + '.restart', opId)
      ? 'recovering' : enabled(root, name) ? 'switched' : 'interrupted';
  }
  return { ...operation, status };
}

export function operationIsInProgress(operation) {
  return operation?.status === 'running' || operation?.status === 'recovering';
}

export function begin(root, name, { kind, opId, initiator, phase, request }, check = () => {}) {
  return withComponentAdmission(root, name, () => {
    assertNoUpgrade({ zylosDir: root });
    assertComponentAdmission(root, name);
    check();
    const now = new Date().toISOString();
    return write(root, name, { kind, opId, initiator, phase, request, ...owner(), startedAt: now,
      updatedAt: now, finishedAt: null, failure: null, rollback: null });
  });
}

function update(root, name, opId, patch, { pending = false, admission = withComponentAdmission } = {}) {
  return admission(root, name, () => {
    const record = readRecord(root, name);
    if (record?.opId !== opId || (pending && record.phase !== 'pending')) return null;
    const updatedAt = new Date().toISOString();
    const finishedAt = finished.has(patch.phase) ? updatedAt : record.finishedAt;
    return write(root, name, { ...record, ...patch, updatedAt, finishedAt });
  });
}

export function claim(root, name, opId) {
  return update(root, name, opId, { phase: 'preparing', ...owner() }, { pending: true });
}

export function expire(root, name, opId) {
  return update(root, name, opId, { phase: 'failed', failure: 'SWITCH_START_FAILED', rollback: 'none' }, { pending: true });
}

export function advance(root, name, opId, patch, admission) {
  return update(root, name, opId, patch, { admission });
}
