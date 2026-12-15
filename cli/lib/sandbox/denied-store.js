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

export async function openDeniedStore(file, { now = Date.now, read = readFile, write = atomicJson,
  reportFailure = () => console.error('Could not persist sandbox denied entries'),
  onReadFailure,
  onInvalidContent,
} = {}) {
  const sources = new Map();
  let timer;
  let tail = Promise.resolve();
  let lastNewWrite = -Infinity;
  let needsCleanup = false;
  let closed = false;
  let writable = true;
  let migrationId;

  function sourceEntries(source) {
    if (!sources.has(source)) sources.set(source, new Map());
    return sources.get(source);
  }

  const content = await read(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    if (!onReadFailure) throw error;
    writable = false;
    onReadFailure();
    return null;
  });

  function load() {
    if (content === null) return;
    const { schemaVersion, entries, migrationId: persistedMigration } = JSON.parse(content);
    if (schemaVersion !== 1 || !Array.isArray(entries)) throw new Error('Invalid sandbox denied store');
    migrationId = persistedMigration;
    for (const row of entries) {
      if (!/^component:[a-z0-9][a-z0-9._-]{0,95}$/.test(row.source) ||
          !/^[a-f0-9]{16}$/.test(row.id) || !Number.isFinite(Date.parse(row.lastSeen))) {
        throw new Error('Invalid sandbox denied entry');
      }
      const rows = sourceEntries(row.source);
      if (rows.size >= maxPerSource) throw new Error('Invalid sandbox denied entry count');
      rows.set(row.id, { live: row, persisted: row, persistedAt: Date.parse(row.lastSeen) });
    }
  }

  try {
    load();
  } catch (error) {
    if (!onInvalidContent) throw error;
    sources.clear();
    migrationId = undefined;
    needsCleanup = true;
    onInvalidContent();
  }

  function dueAt(entry) {
    if (entry.live === entry.persisted) return Infinity;
    return entry.persisted ? entry.persistedAt + 60_000 : lastNewWrite + 1000;
  }

  async function flush({ final = false, pending = false, cleanup = false } = {}) {
    if (!writable) return;
    const timestamp = now();
    const snapshot = [];
    const updates = [];
    let hasNew = false;
    for (const rows of sources.values()) {
      for (const entry of rows.values()) {
        if (dueAt(entry) <= timestamp || (final && !entry.persisted) || (pending && entry.live !== entry.persisted)) {
          updates.push([entry, entry.live]);
          snapshot.push(entry.live);
          hasNew ||= !entry.persisted;
        } else if (entry.persisted) snapshot.push(entry.persisted);
      }
    }
    if (!updates.length && !cleanup) return;
    const payload = { schemaVersion: 1, entries: snapshot };
    if (migrationId) payload.migrationId = migrationId;
    await write(file, payload);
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
    if (!writable || closed || timer) return;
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
    writable,
    get migrationId() { return migrationId; },
    entries() {
      return Array.from(sources.values()).flatMap(rows => Array.from(rows.values(), entry => entry.live));
    },
    components() {
      return [...sources.keys()].map(source => source.slice('component:'.length));
    },
    record(component, { action, target, reasonCode = 'PERMISSION_DENIED', grantable = true, errorCode }, history) {
      if (closed) return;
      const source = 'component:' + component;
      const key = [source, action, target, reasonCode];
      if (errorCode !== undefined) key.push(errorCode);
      const id = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
      const rows = sourceEntries(source);
      const entry = rows.get(id);
      const lastSeen = history?.lastSeen ?? new Date(now()).toISOString();
      if (entry) {
        const { live } = entry;
        entry.live = {
          ...live,
          firstSeen: history && Date.parse(history.firstSeen) < Date.parse(live.firstSeen) ? history.firstSeen : live.firstSeen,
          lastSeen: history && Date.parse(lastSeen) < Date.parse(live.lastSeen) ? live.lastSeen : lastSeen,
          count: live.count + (history?.count ?? 1),
        };
      } else {
        if (rows.size === maxPerSource) {
          let oldest;
          for (const candidate of rows.values()) {
            if (!oldest || candidate.live.lastSeen < oldest.live.lastSeen) oldest = candidate;
          }
          needsCleanup ||= Boolean(oldest.persisted);
          rows.delete(oldest.live.id);
        }
        const classification = errorCode === undefined ? { grantable } : { errorCode };
        rows.set(id, { live: {
          id, source, action, target, reasonCode, ...classification,
          firstSeen: history?.firstSeen ?? lastSeen, lastSeen, count: history?.count ?? 1,
        } });
        // A new key can become due before a duplicate's 60-second timer.
        clearTimeout(timer);
        timer = undefined;
      }
      schedule();
      return id;
    },
    flush(options = {}) {
      return enqueue(() => {
        if (Object.hasOwn(options, 'migrationId')) {
          migrationId = options.migrationId;
          needsCleanup = true;
        }
        return runFlush({ pending: true });
      });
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
    async close({ pending = false } = {}) {
      closed = true;
      clearTimeout(timer);
      await enqueue(() => runFlush({ final: true, pending }));
    },
  };
}
