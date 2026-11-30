export function migrateToV4(db) {
  db.exec(`
    ALTER TABLE tasks ADD COLUMN command TEXT;
    ALTER TABLE tasks ADD COLUMN timeout_seconds INTEGER;
  `);
}
