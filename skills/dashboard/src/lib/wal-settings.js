import Database from '../../../comm-bridge/scripts/sqlite-driver.js';

export const DEFAULT_AUTO_CHECKPOINT = 1000;
export const WAL_SIZE_BUDGET_BYTES = 64 * 1024 ** 2;

export function supportsCheckpointWorker(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3)));
}

export function configureWalWriter(db) {
  const version = db.prepare('SELECT sqlite_version()').pluck().get();
  const enabled = supportsCheckpointWorker(version);
  if (enabled) db.pragma('journal_size_limit = ' + WAL_SIZE_BUDGET_BYTES);
  db.pragma('wal_autocheckpoint = ' + (enabled ? 0 : DEFAULT_AUTO_CHECKPOINT));
  return enabled;
}

export function openDashboardDatabase(file, options) {
  const db = new Database(file, options);
  try {
    if (!options?.readonly) configureWalWriter(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
