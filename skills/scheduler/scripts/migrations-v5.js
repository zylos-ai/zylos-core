export function migrateToV5(db) {
  db.exec(`
    ALTER TABLE tasks ADD COLUMN owner_component TEXT;
    ALTER TABLE tasks ADD COLUMN owner_schedule_id TEXT;
    CREATE UNIQUE INDEX scheduler_owned_schedule ON tasks (owner_component, owner_schedule_id);
  `);
}
