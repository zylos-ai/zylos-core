import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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

function requestPath(directory, source, name) {
  const trigger = ['startup', 'clear', 'compact', 'resume'].includes(source) ? source : 'other';
  return path.join(directory, `${trigger}-${name}.request`);
}

// Each consumer registers a new receipt even when the runtime reuses its
// session ID and source. A stopped producer's earlier results cannot satisfy it.
export async function consumeShardResult({ directory, source, name, cutoff }) {
  const receipt = randomUUID();
  const request = requestPath(directory, source, name);
  const result = path.join(directory, `${receipt}.json`);
  try {
    atomicWrite(request, `${process.pid}:${receipt}`);
    for (;;) {
      try {
        if (fs.statSync(result).mtimeMs <= cutoff) return JSON.parse(fs.readFileSync(result, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const remaining = cutoff - Date.now();
      if (remaining <= 0) return null;
      await sleep(Math.min(DEFAULT_POLL_INTERVAL_MS, remaining));
    }
  } finally {
    if (fs.existsSync(request) && fs.readFileSync(request, 'utf8') === `${process.pid}:${receipt}`) {
      unlinkIfPresent(request);
    }
    unlinkIfPresent(result);
  }
}

export function publishShardResult({ directory, source, name, result, cutoff }) {
  if (Date.now() >= cutoff) return true;
  const request = requestPath(directory, source, name);
  try {
    if (fs.statSync(request).mtimeMs < defaultFreshAfterMs()) return false;
    const [pid, receipt] = fs.readFileSync(request, 'utf8').split(':');
    if (!/^[1-9][0-9]*$/.test(pid) || !/^[a-f0-9-]{36}$/.test(receipt)) return false;
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
    atomicWrite(path.join(directory, `${receipt}.json`), JSON.stringify(result));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
