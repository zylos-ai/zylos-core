import Database from 'better-sqlite3';
import { createStore } from '../../skills/comm-bridge/scripts/c4-v2-store.js';
import { launcherProcess } from '../../cli/lib/launcher-process.js';

const [filename, runId] = process.argv.slice(2);
const database = new Database(filename, { timeout: 3000 });
const store = createStore(database);
process.once('message', () => {
  try {
    const { taken } = store.claimOriginRun({
      runId, launcher: launcherProcess.identity(),
      launchConfig: { runtime: 'claude', mode: 'default' }, runtimeSource: 'default',
    });
    process.send({ runId, taken }, () => process.disconnect());
  } finally {
    database.close();
  }
});
process.send('ready');
