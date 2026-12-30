import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';

import { dashboardSchemaOwner as owner } from '../src/lib/schema-owner.js';
import { TARGET_SCHEMA_VERSION } from '../src/lib/schema.js';
import { Store } from '../src/lib/store.js';
import { legacy } from './fixtures/dashboard-history.js';
import { SCHEMA_V1 } from './fixtures/schema13.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'dashboard.db');
}
// Existing data is migrated only through the explicit owner path (upgrade
// worker or first takeover); ordinary Store opens refuse it unchanged.
function migrateFile(file) {
  const db = new Database(file);
  try { return owner.migrate(db); } finally { db.close(); }
}
function assertStoreRefuses(file) {
  const before = fs.readFileSync(file);
  assert.throws(() => new Store(file), { code: 'SCHEMA_UPGRADE_REQUIRED' });
  assert.ok(fs.readFileSync(file).equals(before), `${file} changed`);
}
test('migration 20 DDL failure rolls back all its changes and version', t => {
  const file=fixture(t);legacy(file);
  let db=new Database(file);db.exec('ALTER TABLE runtime_events ADD COLUMN run_id TEXT');db.close();
  assertStoreRefuses(file);
  assert.throws(()=>migrateFile(file),/duplicate column/);
  db=new Database(file);t.after(()=>db.close());
  assert.equal(db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v,13);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='core_log_cursors'").get(),undefined);
  assert.equal(db.pragma('table_info(runtime_events)').some(c=>c.name==='session_group'),false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM runtime_events').get().n,1);
});

// Private SQLite only. Run for empty Store initialization or schema changes;
// skip UI-only edits. No services or child processes.
test('a failed empty Dashboard initialization rolls back and can be retried', t => {
  const file = fixture(t);
  const failure = new Error('conversation high-water lookup failed');
  assert.throws(() => new Store(file, {
    conversationHighwater() { throw failure; },
  }), error => error === failure);

  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'").get().count, 0);
  } finally {
    db.close();
  }

  const store = new Store(file);
  try {
    const { currentVersion, needsMigration } = owner.inspectSchema(store.db);
    assert.equal(currentVersion, TARGET_SCHEMA_VERSION);
    assert.equal(needsMigration, false);
  } finally {
    store.close();
  }
});

test('supported version missing Store required column is rejected', t => {
  const file=fixture(t);const store=new Store(file);store.close();
  const db=new Database(file);db.exec('ALTER TABLE activity_facts DROP COLUMN project');db.close();
  const handle=new Database(file,{readonly:true,fileMustExist:true});t.after(()=>handle.close());
  assert.throws(()=>owner.inspectSchema(handle),/no such column/);
});

// Migration integration: owned historical SQLite only; run for schema/owner
// changes, skip UI-only edits. No network/children/PM2/tmux; handles close before
// fixture cleanup. Historical DDL is data, not re-evaluated product source.

// Current-layout admission: private SQLite only. Run for schema inspection
// changes; skip UI-only edits. No children/services; handles close before cleanup.

// Migration integration: owned historical SQLite only. Run for run-index or
// schema-owner changes; skip UI-only edits. No network/children/PM2/tmux; owned
// handles close before fixture cleanup. Historical DDL is a frozen data fixture.

// Current-index admission: private SQLite only. Run for run-index/schema checks,
// skip UI-only edits. Readonly owner calls must leave the database unchanged.

// Migration boundary: real historical Dashboard SQLite only. Run for draft
// schema changes; skip unrelated UI edits. No C4, child, network, tmux or PM2;
// every handle closes before the fixture's own directory is removed.

test('draft migration can be replayed without replacing registrations or names', t => {
  const file = fixture(t); const store = new Store(file); store.close();
  const db = new Database(file); t.after(() => db.close());
  db.exec(`INSERT INTO chat_conversations(local_id,display_name,created_at,updated_at) VALUES('saved','Saved draft',1,1);
    INSERT INTO group_display_names(session_group,display_name,source) VALUES('dashboard:old','Human name','human');
    ALTER TABLE api_keys DROP COLUMN last_component;
    DROP INDEX idx_events_group_run_type_agent;
    DELETE FROM schema_migrations WHERE version>=24;`);
  assert.deepEqual(owner.migrate(db), { currentVersion: TARGET_SCHEMA_VERSION, targetVersion: TARGET_SCHEMA_VERSION, needsMigration: false });
  assert.equal(db.prepare('SELECT display_name FROM chat_conversations WHERE local_id=?').get('saved').display_name, 'Saved draft');
  assert.equal(db.prepare('SELECT display_name FROM group_display_names').get().display_name, 'Human name');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations WHERE version=24').get().n, 1);
});

// Admission-only fixture mutations exercise schema inspection, never runtime
// source rewriting. A readonly probe must reject these shapes without writes.

// Store opening only checks: an empty file is built at the current layout; any
// existing older or newer layout is refused with the file and sidecars untouched.
test('Store builds an empty database but refuses older or newer data unchanged', t => {
  const file = fixture(t);
  const sidecars = () => ['-wal', '-shm'].filter(suffix => fs.existsSync(file + suffix));
  fs.writeFileSync(file, '');
  const created = new Store(file);
  try {
    assert.equal(created.db.pragma('journal_mode', { simple: true }), 'wal');
    assert.deepEqual(owner.inspectSchema(created.db), { currentVersion: TARGET_SCHEMA_VERSION, targetVersion: TARGET_SCHEMA_VERSION, needsMigration: false });
  } finally { created.close(); }
  new Store(file).close();
  fs.rmSync(file);
  legacy(file);
  const before = fs.readFileSync(file);
  assert.throws(() => new Store(file), error => error.code === 'SCHEMA_UPGRADE_REQUIRED' && error.schemaVersion === 13
    && error.supportedVersion === TARGET_SCHEMA_VERSION
    && error.message === `${file}: schema version 13 is older than supported ${TARGET_SCHEMA_VERSION} and was not migrated; run "zylos upgrade --self" to migrate it.`);
  assert.ok(fs.readFileSync(file).equals(before), `${file} changed`);
  assert.deepEqual(sidecars(), []);
  migrateFile(file);
  const newer = new Database(file);
  newer.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(TARGET_SCHEMA_VERSION + 1);
  newer.pragma('journal_mode = DELETE');
  newer.close();
  const newerBytes = fs.readFileSync(file);
  assert.throws(() => new Store(file), { code: 'SCHEMA_TOO_NEW' });
  assert.ok(fs.readFileSync(file).equals(newerBytes), `${file} changed`);
  assert.deepEqual(sidecars(), []);
});

test('schema 28 migration adds an empty pin order and preserves conversations, drafts and names', t => {
  const file = fixture(t);
  const store = new Store(file);
  store.db.exec(`
    DROP TABLE chat_pins;
    ALTER TABLE api_keys DROP COLUMN last_component;
    DROP INDEX idx_events_group_run_type_agent;
    DELETE FROM schema_migrations WHERE version >= 29;
    INSERT INTO chat_conversations(local_id,namespace,state,created_at,updated_at,first_content)
      VALUES ('active','dashboard','active',1,2,'first message');
    INSERT INTO chat_conversations(local_id,display_name,created_at,updated_at,pending_content)
      VALUES ('draft','Draft name',3,4,'draft content');
    CREATE TABLE user_items(value TEXT);
    INSERT INTO user_items VALUES('keep');
  `);
  store.writeGroupDisplayName('dashboard:active', 'Active name', 'human');
  const readExisting = db => [
    db.prepare('SELECT * FROM chat_conversations ORDER BY local_id').all(),
    db.prepare('SELECT * FROM group_display_names').all(),
    db.prepare('SELECT * FROM user_items').all(),
  ];
  const before = readExisting(store.db);
  assert.equal(owner.inspectSchema(store.db).currentVersion, 28);
  store.close();
  assertStoreRefuses(file);
  assert.equal(migrateFile(file).currentVersion, TARGET_SCHEMA_VERSION);
  const upgraded = new Store(file);
  t.after(() => upgraded.close());
  assert.deepEqual(readExisting(upgraded.db), before);
  assert.deepEqual(upgraded.db.pragma('table_info(chat_pins)').map(column => column.name), ['tab', 'conversation_id', 'position']);
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM chat_pins').all(), []);
});

test('the Dashboard migration chain preserves custom objects and columns from schema 1', t => {
  const db = new Database(fixture(t));
  t.after(() => db.close());
  db.exec(SCHEMA_V1);
  db.exec(`
    INSERT INTO schema_migrations(version) VALUES (1);
    ALTER TABLE runtime_events ADD COLUMN user_note TEXT;
    INSERT INTO runtime_events(id,ingest_id,event_seq,timestamp,event_type,category,user_note)
      VALUES ('old','old',1,'2026-01-01','sample','test','keep note');
    CREATE TABLE user_items(value TEXT);
    INSERT INTO user_items VALUES ('keep row');
  `);
  assert.equal(owner.migrate(db).currentVersion, TARGET_SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT user_note FROM runtime_events WHERE id=?').pluck().get('old'), 'keep note');
  assert.equal(db.prepare('SELECT value FROM user_items').pluck().get(), 'keep row');
  assert.deepEqual(db.prepare('SELECT * FROM chat_pins').all(), []);
  assert.deepEqual(db.prepare('SELECT * FROM push_targets').all(), []);
});

test('schema 31 creates push targets both on empty databases and when upgrading schema 30', t => {
  const file = fixture(t);
  const fresh = new Store(file);
  assert.equal(owner.inspectSchema(fresh.db).currentVersion, TARGET_SCHEMA_VERSION);
  assert.deepEqual(fresh.db.pragma('table_info(push_targets)').map(column => column.name),
    ['token', 'relay', 'session_hash', 'created_at']);

  // Version 31 adds only this table. Revert it to the v30 layout before upgrading.
  fresh.db.exec(`DROP TABLE push_targets;
    ALTER TABLE api_keys DROP COLUMN last_component;
    DROP INDEX idx_events_group_run_type_agent;
    DELETE FROM schema_migrations WHERE version>=31;
    INSERT INTO auth_sessions VALUES ('kept-login',1,2,1);
    INSERT INTO chat_read_positions VALUES ('kept-conversation',42);
    CREATE TABLE user_push_migration_note(value TEXT);
    INSERT INTO user_push_migration_note VALUES ('keep');`);
  assert.equal(owner.inspectSchema(fresh.db).currentVersion, 30);
  fresh.close();
  assertStoreRefuses(file);

  assert.equal(migrateFile(file).currentVersion, TARGET_SCHEMA_VERSION);
  const upgraded = new Store(file);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.getSession('kept-login'),
    { token_hash: 'kept-login', created_at: 1, last_activity_at: 2, remember: 1 });
  assert.equal(upgraded.db.prepare("SELECT last_read FROM chat_read_positions WHERE conversation_id='kept-conversation'").pluck().get(), 42);
  assert.equal(upgraded.db.prepare('SELECT value FROM user_push_migration_note').pluck().get(), 'keep');
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM push_targets').all(), []);
});

// Private historical SQLite fixtures. Run for usage schema/owner changes;
// skip UI-only changes. No services and no external databases.
test('usage transcript migration preserves old mappings and admits any nonempty runtime', t => {
  const file = fixture(t);
  const store = new Store(file);
  const db = store.db;
  t.after(() => store.close());
  db.exec(`
    DROP TABLE usage_transcripts;
    CREATE TABLE usage_transcripts (
      transcript_path TEXT PRIMARY KEY, parent_path TEXT,
      runtime TEXT NOT NULL CHECK (runtime IN ('claude','codex')),
      session_group TEXT, run_id TEXT, session_id TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (byte_offset >= 0),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','missing')),
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      kind TEXT NOT NULL DEFAULT 'session' CHECK(kind IN ('session','child')),
      operator_note TEXT DEFAULT 'kept'
    );
    CREATE INDEX idx_usage_transcripts_status_updated ON usage_transcripts(status, updated_at);
    CREATE INDEX operator_note_idx ON usage_transcripts(operator_note);
    INSERT INTO usage_transcripts(transcript_path,runtime,session_id,byte_offset,kind)
      VALUES('/old/one.jsonl','claude','one',75,'session'),('/old/two.jsonl','codex','two',99,'child');
    ALTER TABLE api_keys DROP COLUMN last_component;
    DROP INDEX idx_events_group_run_type_agent;
    DELETE FROM schema_migrations WHERE version>31;
  `);
  const before = db.prepare('SELECT rowid, * FROM usage_transcripts ORDER BY rowid').all();
  assert.equal(owner.migrate(db).currentVersion, TARGET_SCHEMA_VERSION);
  assert.deepEqual(db.prepare('SELECT rowid, * FROM usage_transcripts ORDER BY rowid').all(), before);
  const indexed = db.prepare(`SELECT byte_offset FROM usage_transcripts
    INDEXED BY idx_usage_transcripts_status_updated WHERE status='active' ORDER BY updated_at, byte_offset`).pluck();
  assert.deepEqual(indexed.all(), [75, 99]);
  assert.ok(db.pragma('index_list(usage_transcripts)').some(index => index.name === 'operator_note_idx'));

  const insert = db.prepare('INSERT INTO usage_transcripts(transcript_path,runtime,session_id) VALUES(?,?,?)');
  for (const runtime of ['agy', 'future-runtime']) assert.equal(insert.run(runtime, runtime, runtime).changes, 1);
  for (const runtime of ['', ' ']) assert.throws(() => insert.run('blank', runtime, 'blank'), { code: 'SQLITE_CONSTRAINT_CHECK' });
  assert.throws(() => insert.run('null', null, 'null'), { code: 'SQLITE_CONSTRAINT_NOTNULL' });
});

test('upgrade from the first Dashboard schema retains operator-owned columns and tables', t => {
  const db = new Database(fixture(t));
  t.after(() => db.close());
  db.exec(SCHEMA_V1);
  db.exec(`
    INSERT INTO schema_migrations(version) VALUES (1);
    ALTER TABLE runtime_events ADD COLUMN operator_note TEXT;
    INSERT INTO runtime_events(id,ingest_id,event_seq,timestamp,event_type,category,operator_note)
      VALUES('old','old',1,'2026-01-01','prompt','activity','retained');
    CREATE TABLE operator_notes(body TEXT);
    INSERT INTO operator_notes VALUES('retained');
  `);
  assert.equal(owner.migrate(db).currentVersion, TARGET_SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT operator_note FROM runtime_events').pluck().get(), 'retained');
  assert.equal(db.prepare('SELECT body FROM operator_notes').pluck().get(), 'retained');
});
