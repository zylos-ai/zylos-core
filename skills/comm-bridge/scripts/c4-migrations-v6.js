/** Existing occupancy rows keep their values and are not exempt from capacity eviction. */
export function migrateToV6(db) {
  db.exec('ALTER TABLE slot_occupancy ADD COLUMN evict_exempt INTEGER NOT NULL DEFAULT 0 CHECK (evict_exempt IN (0,1))');
}
