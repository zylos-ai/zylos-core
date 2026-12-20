import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseProcStat } from './claude-pid.js';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DEFAULT_POLL_INTERVAL_MS, defaultFreshAfterMs, ensureOwnedFlagDirectory, ensureSessionFlagDirectory,
} from './shard-sequencer.js';

function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function atomicWrite(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } finally {
    unlinkIfPresent(temp);
  }
}

export function shardResultDirectory(sessionId, options) {
  const session = ensureSessionFlagDirectory(sessionId, options);
  const results = path.join(session, 'results');
  ensureOwnedFlagDirectory(results);
  return results;
}

function shardStatePath(directory, source, name, state) {
  const trigger = ['startup', 'clear', 'compact', 'resume'].includes(source) ? source : 'other';
  return path.join(directory, `${trigger}-${name}.${state}`);
}

function readStartTime(pid) {
  if (process.platform !== 'linux') return null;
  try {
    return parseProcStat(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))?.start ?? null;
  } catch {
    return null;
  }
}

export function shardProcessExited({ pid, start }, {
  kill = process.kill,
  readStart = readStartTime,
} = {}) {
  try {
    kill(pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  if (start === null) return false;
  const currentStart = readStart(pid);
  return currentStart !== null && currentStart !== start;
}

// Each consumer registers a new receipt even when the runtime reuses its
// session ID and source. A stopped producer's earlier results cannot satisfy it.
export async function consumeShardResult({ directory, source, name, cutoff }) {
  const receipt = randomUUID();
  const request = shardStatePath(directory, source, name, 'request');
  const result = path.join(directory, `${receipt}.json`);
  const registration = JSON.stringify({ pid: process.pid, start: readStartTime(process.pid), receipt });
  try {
    atomicWrite(request, registration);
    for (;;) {
      try {
        if (fs.statSync(result).mtimeMs <= cutoff) return { result: JSON.parse(fs.readFileSync(result, 'utf8')), receipt };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const remaining = cutoff - Date.now();
      if (remaining <= 0) return { result: null, receipt };
      await sleep(Math.min(DEFAULT_POLL_INTERVAL_MS, remaining));
    }
  } finally {
    // The successor still needs this PID after the result has been read.
    // The session-directory sweep removes expired registrations.
    unlinkIfPresent(result);
  }
}

export function readShardRequest({ directory, source, name }) {
  const request = shardStatePath(directory, source, name, 'request');
  try {
    if (fs.statSync(request).mtimeMs < defaultFreshAfterMs()) return null;
    const { pid, start, receipt } = JSON.parse(fs.readFileSync(request, 'utf8')) ?? {};
    if (!Number.isSafeInteger(pid) || pid <= 0 ||
        (start !== null && (typeof start !== 'string' || !/^\d+$/.test(start))) ||
        typeof receipt !== 'string' || !/^[a-f0-9-]{36}$/.test(receipt)) return null;
    return { pid, start, receipt };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function publishShardResult(directory, request, result) {
  atomicWrite(path.join(directory, `${request.receipt}.json`), JSON.stringify(result));
}

export function markShardEmitted({ directory, source, name, receipt }) {
  atomicWrite(shardStatePath(directory, source, name, 'emitted'), receipt);
}

export function shardHasEmitted({ directory, source, name, receipt }) {
  try {
    return fs.readFileSync(shardStatePath(directory, source, name, 'emitted'), 'utf8') === receipt;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
