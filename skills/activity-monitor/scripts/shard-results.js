import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_POLL_INTERVAL_MS, defaultFreshAfterMs, flagRoot, sessionFlagDir } from './shard-sequencer.js';

function atomicWrite(file, content) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function shardResultDirectory(sessionId, options) {
  const root = flagRoot(options);
  const session = sessionFlagDir(sessionId, options);
  if (path.dirname(session) !== root) throw new Error('Invalid shard result session directory');
  for (const dir of [root, session, path.join(session, 'results')]) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022)) {
      throw new Error('Untrusted shard result directory');
    }
  }
  return path.join(session, 'results');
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
      fs.rmSync(request, { force: true });
    }
    fs.rmSync(result, { force: true });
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
