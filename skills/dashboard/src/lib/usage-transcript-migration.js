const quote = value => `"${value.replaceAll('"', '""')}"`;
const legacyConstraint = /\bCHECK\s*\(\s*runtime\s+IN\s*\(\s*'(?:[^']|'')*'(?:\s*,\s*'(?:[^']|'')*')*\s*\)\s*\)/gi;
export const runtimeConstraint = 'CHECK (length(trim(runtime)) > 0)';

export function migrateUsageTranscriptRuntime(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_transcripts'").get()?.sql;
  const matches = sql ? [...sql.matchAll(legacyConstraint)].length : 0;
  if (matches === 0 && sql?.includes(runtimeConstraint)) return;
  if (matches !== 1) throw new Error('Dashboard usage transcript runtime constraint is unavailable or ambiguous');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
    if (db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all()
      .some(key => key.table.toLowerCase() === 'usage_transcripts')) {
      throw new Error('Cannot rebuild usage_transcripts with a foreign key referencing it');
    }
  }
  const next = sql.replace(legacyConstraint, runtimeConstraint)
    .replace(/^CREATE TABLE (?:usage_transcripts|"usage_transcripts")/i, 'CREATE TABLE usage_transcripts_runtime_migration');
  const columns = db.pragma('table_xinfo(usage_transcripts)').filter(column => column.hidden === 0)
    .map(column => quote(column.name)).join(',');
  const objects = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name='usage_transcripts'
    AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name`).all();
  const legacy = db.pragma('legacy_alter_table', { simple: true });
  db.pragma('legacy_alter_table = ON');
  try {
    db.exec(next);
    db.exec(`INSERT INTO usage_transcripts_runtime_migration (rowid, ${columns})
      SELECT rowid, ${columns} FROM usage_transcripts`);
    db.exec('DROP TABLE usage_transcripts; ALTER TABLE usage_transcripts_runtime_migration RENAME TO usage_transcripts');
    for (const object of objects) db.exec(object.sql);
  } finally {
    db.pragma(`legacy_alter_table = ${legacy ? 'ON' : 'OFF'}`);
  }
}
