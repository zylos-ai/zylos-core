const runFields = {
  phase: "TEXT CHECK (phase IN ('launching','settled'))",
  launcher_boot_id: 'TEXT',
  launcher_pid: 'INTEGER',
  launcher_started_at: 'TEXT',
  launch_runtime: 'TEXT',
  launch_runtime_source: 'TEXT',
  launch_mode: 'TEXT',
  launch_model: 'TEXT',
  launch_effort: 'TEXT',
};

export const RUN_COLUMNS = Object.fromEntries(Object.entries(runFields)
  .map(([name, definition]) => [name, { type: definition.split(' ')[0], pk: false }]));

export function migrateToV10(db) {
  const definitions = Object.entries(runFields).map(([name, definition]) => name + ' ' + definition);
  for (const definition of definitions) db.exec('ALTER TABLE slot_occupancy ADD COLUMN ' + definition);
  db.exec(`CREATE TABLE origin_run (
    session_group TEXT PRIMARY KEY CHECK (session_group='origin'),
    run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ${definitions.join(', ')}
  )`);
}
