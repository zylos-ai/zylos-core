export function migrateToV7(db) {
  db.exec('ALTER TABLE run_endings ADD COLUMN evict_exempt INTEGER NOT NULL DEFAULT 0 CHECK (evict_exempt IN (0,1))');
}
