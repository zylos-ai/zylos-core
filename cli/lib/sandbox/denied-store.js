import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const maxPerSource = 100;

export async function atomicJson(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    try {
      await unlink(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export async function openDeniedStore(file, { now = Date.now, write = atomicJson,
  reportFailure = () => console.error('Could not persist sandbox denied entries'),
} = {}) {
  const sources = new Map();
  let timer;
  let tail = Promise.resolve();
  let lastNewWrite = -Infinity;
  let needsCleanup = false;
  let closed = false;

  function sourceEntries(source) {
    if (!sources.has(source)) sources.set(source, new Map());
    return sources.get(source);
  }

  try {
    const { schemaVersion, entries } = JSON.parse(await readFile(file, 'utf8'));
    if (schemaVersion !== 1 || !Array.isArray(entries)) throw new Error('Invalid sandbox denied store');
    for (const row of entries) {
      if (!/^component:[a-z0-9][a-z0-9._-]{0,95}$/.test(row.source) ||
          !/^[a-f0-9]{16}$/.test(row.id) || !Number.isFinite(Date.parse(row.lastSeen))) {
        throw new Error('Invalid sandbox denied entry');
      }
      const rows = sourceEntries(row.source);
      if (rows.size >= maxPerSource) throw new Error('Invalid sandbox denied entry count');
      rows.set(row.id, { live: row, persisted: row, persistedAt: Date.parse(row.lastSeen) });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  function dueAt(entry) {
    if (entry.live === entry.persisted) return Infinity;
    return entry.persisted ? entry.persistedAt + 60_000 : lastNewWrite + 1000;
  }

  async function flush({ final = false, cleanup = false } = {}) {
    const timestamp = now();
    const snapshot = [];
    const updates = [];
    let hasNew = false;
    for (const rows of sources.values()) {
      for (const entry of rows.values()) {
        if (dueAt(entry) <= timestamp || (final && !entry.persisted)) {
          updates.push([entry, entry.live]);
          snapshot.push(entry.live);
          hasNew ||= !entry.persisted;
        } else if (entry.persisted) snapshot.push(entry.persisted);
      }
    }
    if (!updates.length && !cleanup) return;
    await write(file, { schemaVersion: 1, entries: snapshot });
    const writtenAt = now();
    for (const [entry, row] of updates) {
      entry.persisted = row;
      entry.persistedAt = writtenAt;
      if (!sources.get(row.source)?.has(row.id)) needsCleanup = true;
    }
    if (hasNew) lastNewWrite = writtenAt;
  }

  function enqueue(operation) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  }

  function schedule(delay) {
    if (closed || timer) return;
    if (delay === undefined) {
      let next = needsCleanup ? now() : Infinity;
      for (const rows of sources.values()) {
        for (const entry of rows.values()) next = Math.min(next, dueAt(entry));
      }
      if (next === Infinity) return;
      delay = Math.max(1, next - now());
    }
    timer = setTimeout(async () => {
      let retry;
      try { await enqueue(runFlush); }
      catch { reportFailure(); retry = 1000; }
      finally {
        timer = undefined;
        schedule(retry);
      }
    }, delay);
    timer.unref();
  }

  async function runFlush(options) {
    const cleanup = needsCleanup;
    needsCleanup = false;
    try { await flush({ ...options, cleanup }); }
    catch (error) { needsCleanup ||= cleanup; throw error; }
  }

  return {
    components() {
      return [...sources.keys()].map(source => source.slice('component:'.length));
    },
    record(component, { action, target, reasonCode = 'PERMISSION_DENIED', grantable = true }) {
      if (closed) return;
      const source = 'component:' + component;
      const id = createHash('sha256').update(JSON.stringify([source, action, target, reasonCode])).digest('hex').slice(0, 16);
      const rows = sourceEntries(source);
      const entry = rows.get(id);
      const lastSeen = new Date(now()).toISOString();
      if (entry) {
        entry.live = { ...entry.live, lastSeen, count: entry.live.count + 1 };
      } else {
        if (rows.size === maxPerSource) {
          let oldest;
          for (const candidate of rows.values()) {
            if (!oldest || candidate.live.lastSeen < oldest.live.lastSeen) oldest = candidate;
          }
          needsCleanup ||= Boolean(oldest.persisted);
          rows.delete(oldest.live.id);
        }
        rows.set(id, { live: { id, source, action, target, reasonCode, grantable, firstSeen: lastSeen, lastSeen, count: 1 } });
        // A new key can become due before a duplicate's 60-second timer.
        clearTimeout(timer);
        timer = undefined;
      }
      schedule();
    },
    prune(allowed) {
      return enqueue(async () => {
        for (const [source, rows] of sources) {
          for (const [id, entry] of rows) {
            if (!allowed(entry.live)) continue;
            rows.delete(id);
            needsCleanup ||= Boolean(entry.persisted);
          }
          if (!rows.size) sources.delete(source);
        }
        await runFlush();
      }).finally(() => schedule());
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await enqueue(() => runFlush({ final: true }));
    },
  };
}
