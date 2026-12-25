import { parentPort, workerData } from 'node:worker_threads';
import { openDashboardDatabase } from './wal-settings.js';

const db = openDashboardDatabase(workerData.dbPath, { fileMustExist: true });
// Open the WAL before sampling it, including when the worker's first request
// arrives before the first application write.
db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();

parentPort.on('message', ({ id }) => {
  const started = performance.now();
  const [checkpoint] = db.pragma('wal_checkpoint(PASSIVE)');
  parentPort.postMessage({ id, result: { ...checkpoint, duration_ms: performance.now() - started } });
});
