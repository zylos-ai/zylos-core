import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from '../../../comm-bridge/scripts/sqlite-driver.js';
import * as owner from '../schema.js';
import { guardDatabase, migrateDatabase } from '../../../comm-bridge/scripts/sqlite-schema.js';

const fixtures = new URL('../../../comm-bridge/scripts/__tests__/fixtures/migration-history/', import.meta.url);
function seed(t, name) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(fs.readFileSync(new URL(name, fixtures), 'utf8'));
  db.exec("INSERT INTO tasks(id,name,prompt,type,next_run_at,created_at,updated_at,reply_channel,reply_endpoint) VALUES('route','kept','content','one-time',2,1,1,'telegram','-1'),('plain','no route','other','one-time',3,1,1,NULL,NULL)");
  return db;
}
const snapshot = db => ({ layout: db.prepare('SELECT * FROM sqlite_master ORDER BY name').all(), rows: db.prepare('SELECT * FROM tasks ORDER BY id').all(), version: db.pragma('user_version', { simple: true }) });
function verify(db, before) {
  assert.equal(db.pragma('user_version', { simple: true }), owner.SUPPORTED_SCHEMA_VERSION);
  const rows = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  assert.deepEqual(rows.map(({ session_component, session_group_name, command, timeout_seconds, owner_component, owner_schedule_id, ...row }) => row), before.rows);
  assert.ok(rows.every(row => row.session_component === null && row.session_group_name === null));
  assert.ok(rows.every(row => row.owner_component === null && row.owner_schedule_id === null));
}
for (const name of ['scheduler-v0.1.0.sql', 'scheduler-v0.9.0-v1.sql']) test(`${name} preserves bytes, no inferred group, repeat entry is inert`, t => {
  const db = seed(t, name);
  db.exec('CREATE TABLE user_data(id INTEGER); ALTER TABLE tasks ADD COLUMN user_extra TEXT');
  const before = snapshot(db); let calls = 0;
  const counted = { ...owner, MIGRATIONS: { ...owner.MIGRATIONS, 1: { ...owner.MIGRATIONS[1], migrate(connection) { calls++; owner.MIGRATIONS[1].migrate(connection); } } } };
  migrateDatabase(db, counted, { strict: false }); verify(db, before);
  const done = snapshot(db); guardDatabase(db, counted); guardDatabase(db, counted);
  assert.equal(calls, 1); assert.deepEqual(snapshot(db), done);
});

test('new database enforces uniqueness only for declared schedules', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  guardDatabase(db, owner);
  const insert = db.prepare(`INSERT INTO tasks(id,name,prompt,type,next_run_at,created_at,updated_at,owner_component,owner_schedule_id)
    VALUES(?,'task','','one-time',1,1,1,?,?)`);
  insert.run('user-one', null, null);
  insert.run('user-two', null, null);
  insert.run('declared-one', 'demo', 'daily');
  insert.run('declared-other', 'other', 'daily');
  assert.throws(() => insert.run('declared-two', 'demo', 'daily'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
});
