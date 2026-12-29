import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateSandboxName } from './profile-storage.js';

export const socketNames = ['egress.sock', 'dashboard.sock', 'host.sock'];
export const ingressSocketName = 'ingress.sock';
export const ingressBindName = '.in.sock';
export const execSocketName = 'exec.sock';
export const execBindName = '.ex.sock';
export const runSocketNames = [...socketNames, ingressSocketName, ingressBindName, execSocketName, execBindName];

export function sandboxSocketDir(root, id) {
  return path.join(root, 'sandbox/sockets', validateSandboxName(id));
}

export function ensurePrivateDirectory(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error('Expected an owner-only sandbox directory at ' + directory);
  }
  return directory;
}

export function prepareSandboxSocketDir(root, id) {
  ensurePrivateDirectory(path.join(root, 'sandbox'));
  ensurePrivateDirectory(path.join(root, 'sandbox/sockets'));
  return ensurePrivateDirectory(sandboxSocketDir(root, id));
}

export function readBootId() {
  return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}

export function parseProcStat(text) {
  // comm can contain spaces, parentheses and newlines.
  const end = text.lastIndexOf(') ');
  const fields = text.slice(end + 2).trim().split(/\s+/);
  if (end < 0 || !/^\d+$/.test(fields[19] ?? '') || !/^\d+$/.test(fields[1] ?? '') ||
      !/^\d+$/.test(fields[2] ?? '')) throw new Error('Malformed /proc stat');
  return { state: fields[0], ppid: Number(fields[1]), pgid: Number(fields[2]), startTime: fields[19] };
}

export function readProcStat(pid) {
  return parseProcStat(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'));
}

function runFile(root, id) {
  return path.join(root, 'sandbox/run', validateSandboxName(id) + '.json');
}

const validPid = value => Number.isSafeInteger(value) && value > 0;
const validStartTime = value => typeof value === 'string' && /^\d+$/.test(value);

function validateRecord(root, id, record) {
  if (!record || record.id !== id || record.kind !== 'component' ||
      typeof record.target !== 'string' || !record.target.startsWith('component:') ||
      !['admitted', 'running', 'failed'].includes(record.state) ||
      !validPid(record.runnerPid) || record.pgid !== record.runnerPid ||
      !validStartTime(record.runnerPidStartTime) ||
      typeof record.bootId !== 'string' || !record.bootId ||
      record.socketDir !== sandboxSocketDir(root, id) ||
      !/^[a-f0-9]{64}$/.test(record.profileHash) ||
      typeof record.startedAt !== 'string' ||
      !(record.lastError === null || typeof record.lastError === 'string')) {
    throw new Error('Invalid sandbox run record for ' + id);
  }
  validateSandboxName(record.target.slice('component:'.length));
  if (record.role !== undefined && record.role !== 'service' && record.role !== 'helper') {
    throw new Error('Invalid sandbox run role for ' + id);
  }
  if (record.opId !== undefined) validateSandboxName(record.opId);
  if (record.publicWebRoutes !== undefined &&
      (record.staging || !Array.isArray(record.publicWebRoutes) ||
       record.publicWebRoutes.some(route => typeof route !== 'string'))) {
    throw new Error('Invalid public web routes in sandbox run record for ' + id);
  }
  if (record.staging !== undefined &&
      (typeof record.staging !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(record.staging) ||
       !record.staging.startsWith(record.target.slice('component:'.length) + '-') || record.opId !== undefined)) {
    throw new Error('Invalid sandbox staging record for ' + id);
  }
  for (const role of ['child', 'inner']) {
    const pid = record[role + 'Pid'];
    const start = record[role + 'PidStartTime'];
    if (!(validPid(pid) && validStartTime(start)) &&
        !(pid === null && start === null && record.state !== 'running')) {
      throw new Error('Invalid sandbox process identity for ' + id);
    }
  }
  return record;
}

export async function readSandboxRun(root, id) {
  const data = await fs.promises.readFile(runFile(root, id), 'utf8');
  return validateRecord(root, id, JSON.parse(data));
}

export function writeSandboxRun(root, record, { create = false } = {}) {
  validateRecord(root, record.id, record);
  ensurePrivateDirectory(path.join(root, 'sandbox'));
  ensurePrivateDirectory(path.join(root, 'sandbox/run'));
  const dest = runFile(root, record.id);
  const temporary = dest + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
    // A run ID has one author. The first write must never replace a record.
    if (create) fs.linkSync(temporary, dest);
    else fs.renameSync(temporary, dest);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export function removeSandboxRun(root, record) {
  for (const name of runSocketNames) {
    const file = path.join(record.socketDir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isSocket()) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  try {
    fs.rmdirSync(record.socketDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    fs.unlinkSync(runFile(root, record.id));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function gone(error) {
  return error.code === 'ENOENT' || error.code === 'ESRCH';
}

async function matchProcess(pid, start, marker, stat) {
  if (pid === null) return 'exited';
  try {
    const before = await stat(pid);
    if (before.startTime !== start || ['Z', 'X'].includes(before.state)) return 'exited';
    let marked = false;
    try { marked = await marker(before); }
    catch { /* Recheck the process before treating missing metadata as exit. */ }
    const after = await stat(pid);
    if (after.startTime !== start || ['Z', 'X'].includes(after.state)) return 'exited';
    return marked ? 'verified' : 'unverifiable';
  } catch (error) {
    return gone(error) ? 'exited' : 'unverifiable';
  }
}

/**
 * Verify a record from readSandboxRun. pgid is exposed only while the runner
 * anchors it. Consumers must verify again immediately before using a PID.
 */
export async function verifySandboxRunIdentity(record, {
  read = fs.promises.readFile,
  boot = async () => (await read('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
  stat = async pid => parseProcStat(await read('/proc/' + pid + '/stat', 'utf8')),
} = {}) {
  const result = { status: 'unverifiable', pgid: null, runner: null, child: null, inner: null };
  let bootId;
  try { bootId = await boot(); } catch { return result; }
  if (bootId !== record.bootId) return { ...result, status: 'exited' };
  const runner = await matchProcess(record.runnerPid, record.runnerPidStartTime,
    info => info.pgid === record.pgid && record.pgid === record.runnerPid, stat);
  const child = await matchProcess(record.childPid, record.childPidStartTime, async () => {
    const args = (await read('/proc/' + record.childPid + '/cmdline', 'utf8')).split('\0');
    return path.basename(args[0]) === 'bwrap' && args.includes(record.socketDir);
  }, stat);
  const inner = await matchProcess(record.innerPid, record.innerPidStartTime, async info => {
    if (child === 'verified' && info.ppid === record.childPid) return true;
    const mounts = await read('/proc/' + record.innerPid + '/mountinfo', 'utf8');
    return mounts.split('\n').some(line => {
      const [, , , root, dest] = line.split(' ');
      return dest === '/zylos/sock' && root?.replace(/\\([0-7]{3})/g,
        (_, octal) => String.fromCharCode(Number.parseInt(octal, 8))) === record.socketDir;
    });
  }, stat);

  const anchored = runner === 'verified' && await matchProcess(record.runnerPid, record.runnerPidStartTime,
    info => info.pgid === record.pgid, stat) === 'verified';
  let status = 'unverifiable';
  if (record.state !== 'admitted' || anchored) {
    if (anchored || child === 'verified' || inner === 'verified') status = 'live';
    else if ([runner, child, inner].every(value => value === 'exited')) status = 'exited';
  }
  return { status, pgid: anchored ? record.pgid : null, runner, child, inner };
}
