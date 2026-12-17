export function migrateToV8(db) {
  db.exec(`
    ALTER TABLE control_queue ADD COLUMN escape_input_followed INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE queue_cancel_cutoffs (
      session_group TEXT PRIMARY KEY NOT NULL,
      cutoff_id INTEGER NOT NULL,
      global_cutoff_id INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE queue_cancel_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      session_group TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      result TEXT NOT NULL
    );
    CREATE INDEX idx_queue_cancel_requests_age ON queue_cancel_requests(created_at);
  `);
}
