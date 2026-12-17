// Installed store boundary for the Origin action fixture. The C4 store and schema are real.
import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { createStore } from '../../../comm-bridge/scripts/c4-v2-store.js';
import { guardDatabase } from '../../../comm-bridge/scripts/sqlite-schema.js';
import * as owner from '../../../comm-bridge/scripts/c4-schema.js';

function openStore() {
  const root = process.env.ZYLOS_DIR;
  const db = new Database(path.join(root, 'controls.db'));
  try {
    guardDatabase(db, owner);
    const store = createStore(db, {
      readConfig: () => ({ state: 'ok', config: JSON.parse(fs.readFileSync(path.join(root, '.zylos/config.json'))) }),
      resolveTarget: async ({ sessionGroup }) => ({
        runId: 'observed-run', runtime: 'claude', sessionGroup,
        currentSession: { runId: 'observed-run', sessionId: 'observed-session' },
        tmuxTarget: { serverGeneration: 'test', sessionId: '$1', paneId: '%1' },
      }),
    });
    return { db, store };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function observeCurrentInterruptTarget(sessionGroup) {
  const { db, store } = openStore();
  try { return await store.observeCurrentInterruptTarget(sessionGroup); }
  finally { db.close(); }
}

export function queueBoundInterrupt(group, options) {
  const { db, store } = openStore();
  try { return store.queueBoundInterrupt(group, options); }
  finally { db.close(); }
}
