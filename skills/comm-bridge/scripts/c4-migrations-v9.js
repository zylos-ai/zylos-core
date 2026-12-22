/** Existing occupancy rows and pending endings keep their values and are not exempt from idle TTL reclaim. */
export function migrateToV9(db) {
  db.exec('ALTER TABLE slot_occupancy ADD COLUMN ttl_exempt INTEGER NOT NULL DEFAULT 0 CHECK (ttl_exempt IN (0,1))');
  db.exec('ALTER TABLE run_endings ADD COLUMN ttl_exempt INTEGER NOT NULL DEFAULT 0 CHECK (ttl_exempt IN (0,1))');
}
