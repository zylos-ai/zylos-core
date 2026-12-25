import fs from 'node:fs/promises';
import path from 'node:path';
import { loadCoreModule as defaultLoadCoreModule } from '../core-modules.js';

/** Hook pointers identify transcript ownership, never whether a session is alive.
 * Keeping this file-only lets background ingestion retain Origin messages before
 * any Dashboard viewer has requested a live session observation. */
export function createTranscriptSnapshot({ zylosDir = process.env.ZYLOS_DIR || process.cwd(),
  loadCoreModule = defaultLoadCoreModule, getObservedBatch = () => null, now = Date.now } = {}) {
  const env = { ...process.env, ZYLOS_DIR: zylosDir };
  const pointers = new Map();
  return async function getSnapshot() {
    // An existing complete observation can identify absent runs as well as
    // live ones. Background inventory never starts a tmux observation.
    const batch = getObservedBatch();
    const age = now() - batch?.sampledAt;
    if (age >= 0 && age <= 5_000 && ![...batch.observations.values()].some(row => row.observationError)) {
      const rows = [...batch.observations].filter(([, row]) => row.identity.present)
        .map(([sessionGroup, { identity }]) => ({ sessionGroup, presence: 'running', live: identity }));
      return { listKnown: true, rows };
    }
    const { sessionGroupRunRoot, groupRunDir } = await loadCoreModule('session-group-paths.js');
    let groups;
    try { groups = await fs.readdir(sessionGroupRunRoot(env), { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      groups = [];
    }
    const rows = [];
    const seen = new Set();
    for (const group of groups) {
      if (!group.isDirectory()) continue;
      try {
        const file = path.join(groupRunDir(group.name, env), 'current-session.json');
        seen.add(file);
        const stat = await fs.stat(file);
        const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const saved = pointers.get(file);
        const pointer = saved?.key === key ? saved.pointer : JSON.parse(await fs.readFile(file, 'utf8'));
        if (typeof pointer.runId !== 'string' || !pointer.runId || typeof pointer.sessionId !== 'string' || !pointer.sessionId ||
            !Number.isInteger(pointer.ts) || !Array.isArray(pointer.startupControlIds) || !pointer.startupControlIds.every(Number.isInteger)) continue;
        pointers.set(file, { key, pointer });
        rows.push({ sessionGroup: group.name, presence: 'unknown',
          live: { runId: pointer.runId, sessionId: pointer.sessionId } });
      } catch { /* A missing or unreadable pointer supplies no transcript authority. */ }
    }
    for (const file of pointers.keys()) {
      if (!seen.has(file)) pointers.delete(file);
    }
    return { listKnown: true, transcriptIdentityOnly: true, rows };
  };
}
