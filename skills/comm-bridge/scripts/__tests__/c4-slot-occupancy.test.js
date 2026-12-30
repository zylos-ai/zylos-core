import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { fixture } from './c4-v2-test-helpers.js';
import { migrateDatabase } from '../sqlite-schema.js';
// Existing layouts are migrated only by the explicit upgrade path, with the
// options ordinary openers used before they became check-only.
const migrateExisting = (db, candidate) => migrateDatabase(db, candidate, { allowNew: candidate.supportsNewDatabase === true, strict: false });

import * as owner from '../c4-schema.js';
import * as historicalOwner from './helpers/c4-v2-owner.js';
import { seedV1, oldRows, snapshot } from './helpers/c4-v2-fixtures.js';
import { migrateToV2 } from '../c4-migrations-v2.js';

const start = 1800000000;
const take = (store, group = 'test:a', runId = 'first', k = 2) => store.takeSlot(group, { runId, k });
const rows = db => db.prepare('SELECT session_group,run_id,state,held_until,created_at,evict_exempt,ttl_exempt FROM slot_occupancy ORDER BY session_group').all();

test('whole restart preserves either resident mark after the held slot expires', t => {
  let now = start * 1000;
  const { store } = fixture(t, { now: () => now });
  for (const [group, option, mark] of [
    ['test:ttl', 'markSlotTtlExempt', 'ttlExempt'],
    ['test:evict', 'markSlotEvictExempt', 'evictExempt'],
  ]) {
    const runId = group + '-old';
    assert.equal(take(store, group, runId).taken, true);
    assert.equal(store[option](group, { runId }).marked, true);
    store.recordRunEnd(group, { runId, reason: 'upgrade', skipContinuation: true });
    assert.equal(store.listRunEndings([group])[0].continuationPending, 1);
    now += 121000;
    assert.equal(take(store, group, group + '-new').taken, true);
    assert.equal(store.listSlotOccupancy().find(row => row.sessionGroup === group)[mark], true);
  }
});

test('recordRunEnd rejects skipContinuation for Origin and non-upgrade endings', t => {
  const { store } = fixture(t);
  for (const [group, reason] of [['origin', 'upgrade'], ['test:a', 'auth']]) {
    assert.throws(() => store.recordRunEnd(group, { runId: 'first', reason, skipContinuation: true }),
      { code: 'INVALID_ARGS' });
  }
});

test('slot creation uses the transaction clock and blocks an existing running identity', t => {
  let db, samples = 0;
  const f = fixture(t, { now: () => { assert.equal(db.inTransaction, true); samples++; return start * 1000 + 999; } });
  db = f.db;
  assert.deepEqual(take(f.store), { taken: true, prior: null });
  assert.equal(samples, 1);
  assert.deepEqual(rows(db), [{ session_group: 'test:a', run_id: 'first', state: 'running', held_until: null, created_at: start, evict_exempt: 0, ttl_exempt: 0 }]);
  const before = rows(db);
  assert.deepEqual(take(f.store, 'test:a', 'second'), { taken: false, reason: 'own_running' });
  assert.deepEqual(rows(db), before);
  assert.deepEqual(take(f.store, 'test:b', 'second', 1), { taken: false, reason: 'full' });
  assert.deepEqual(rows(db), before);
});

test('release deletes only its own new running slot and cannot rewrite a newer or ended run', t => {
  const { db, store } = fixture(t, { now: () => start * 1000 });
  take(store);
  assert.deepEqual(store.releaseSlot('test:a', { runId: 'stale', prior: null }), { released: false });
  assert.deepEqual(store.releaseSlot('test:a', { runId: 'first', prior: null }), { released: true });
  assert.equal(rows(db).length, 0);
  take(store); store.recordRunEnd('test:a', { runId: 'first', reason: 'auth' });
  assert.deepEqual(store.releaseSlot('test:a', { runId: 'first', prior: null }), { released: false });
  const prior = take(store, 'test:a', 'new').prior;
  assert.deepEqual(store.releaseSlot('test:a', { runId: 'first', prior }), { released: false });
  assert.equal(rows(db)[0].run_id, 'new');
  assert.equal(rows(db)[0].state, 'running');
});

test('record, continuation, slot and fence changes roll back together after slot update or fence mismatch', t => {
  const { db, store } = fixture(t, { now: () => start * 1000 });
  take(store); store.setDrainFence('test:a', { reason: 'upgrade', runId: 'first' });
  const before = snapshot(db);
  assert.throws(() => store.recordRunEnd('test:a', { runId: 'first', reason: 'upgrade', clearFence: { expectedReason: 'auth', expectedRunId: 'first' } }), { code: 'FENCE_MISMATCH' });
  assert.deepEqual(snapshot(db), before);
  // A private database trigger exercises a real failure after the held update,
  // before transaction commit; product source and production databases are untouched.
  db.exec("CREATE TRIGGER refuse_fence_delete BEFORE DELETE ON drain_fences BEGIN SELECT RAISE(ABORT,'fixture refuses fence deletion'); END");
  const withTrigger = snapshot(db);
  assert.throws(() => store.recordRunEnd('test:a', { runId: 'first', reason: 'upgrade', clearFence: true }), { code: 'DB_WRITE_FAILED' });
  assert.deepEqual(snapshot(db), withTrigger);
});

test('take and prune expire reservations at 120 seconds but keep them at 119 seconds', t => {
  for (const method of ['take', 'prune']) {
    let now = start;
    const { db, store } = fixture(t, { now: () => now * 1000 });
    take(store, 'test:a', 'first', 1); store.recordRunEnd('test:a', { runId: 'first', reason: 'upgrade' });
    now += 119;
    assert.equal(store.listSlotOccupancy().length, 1);
    if (method === 'take') assert.deepEqual(take(store, 'test:b', 'second', 1), { taken: false, reason: 'full' });
    else assert.deepEqual(store.pruneSlots({ orphans: [], minAgeSeconds: 30 }), { deletedHeld: 0, deletedOrphans: [] });
    now++;
    assert.equal(store.listSlotOccupancy().length, 0, 'reader excludes exact-expiry held rows');
    if (method === 'take') assert.deepEqual(take(store, 'test:b', 'second', 1), { taken: true, prior: null });
    else assert.deepEqual(store.pruneSlots({ orphans: [], minAgeSeconds: 30 }), { deletedHeld: 1, deletedOrphans: [] });
    assert.equal(rows(db).some(row => row.session_group === 'test:a'), false);
  }
});

// Integration boundary: real store and two concurrent SQLite connections against
// one private WAL database. Run for slot transaction changes; skip unrelated UI.
// Official runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR. No tmux, runtime
// accounts, network or live database. Children have bounded IPC and are reaped.
test('two concurrent connections competing for the last slot yield exactly one winner', { timeout: 15000 }, async t => {
  const { filename, store } = fixture(t, {}, true);
  const children = [];
  try {
    for (const group of ['test:left', 'test:right']) {
      const child = fork(new URL('./helpers/slot-contention-worker.js', import.meta.url), [filename, group], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], signal: t.signal, killSignal: 'SIGKILL' });
      child.on('error', () => {}); // Readiness/reply promises report abort errors.
      const closed = new Promise(resolve => child.once('close', (code, signal) => resolve([code, signal])));
      const ready = once(child, 'message');
      children.push({ child, closed, ready });
    }
    await Promise.all(children.map(async entry => { const [message] = await entry.ready; assert.equal(message.ready, true); }));
    const replies = children.map(entry => once(entry.child, 'message'));
    for (const entry of children) entry.child.send({ go: true });
    const results = (await Promise.all(replies)).map(([message]) => message);
    assert.ok(results.every(message => !message.error));
    assert.equal(results.filter(message => message.result.taken).length, 1);
    assert.equal(results.filter(message => message.result.reason === 'full').length, 1);
    for (const entry of children) { const [code] = await entry.closed; assert.equal(code, 0); }
    assert.equal(store.listSlotOccupancy().length, 1);
  } finally {
    for (const entry of children) if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGKILL');
    await Promise.allSettled(children.map(entry => entry.closed));
  }
});

test('migration adds empty occupancy with exact constraints and preserves historical rows', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); seedV1(db, { extensions: true });
  const before = oldRows(db); migrateExisting(db, historicalOwner);
  assert.equal(db.pragma('user_version', { simple: true }), 2); assert.deepEqual(oldRows(db), before);
  assert.equal(db.prepare('SELECT count(*) AS count FROM slot_occupancy').get().count, 0);
  const insert = db.prepare('INSERT INTO slot_occupancy(session_group,run_id,state,held_until,created_at) VALUES(?,?,?,?,?)');
  for (const values of [['origin','r','running',null,1], ['*','r','running',null,1], ['','r','running',null,1], ['a','','running',null,1], ['a','r','unknown',null,1], ['a','r','running',2,1], ['a','r','held',null,1]]) assert.throws(() => insert.run(...values), { code: 'SQLITE_CONSTRAINT_CHECK' });
});

test('the capacity-eviction exemption follows the occupancy row across run handovers and ends with the row', t => {
  let now = start * 1000;
  const { store } = fixture(t, { now: () => now });
  const exempt = group => store.listSlotOccupancy().find(row => row.sessionGroup === group)?.evictExempt;
  take(store);
  assert.deepEqual(store.markSlotEvictExempt('test:a', { runId: 'stale' }), { marked: false });
  assert.deepEqual(store.markSlotEvictExempt('test:a', { runId: 'first' }), { marked: true });
  // A restart holds the row; the next run takes it over, and a later observed run adopts it.
  store.recordRunEnd('test:a', { runId: 'first', reason: 'unexpected' });
  assert.equal(take(store, 'test:a', 'second').taken, true);
  assert.equal(exempt('test:a'), true);
  assert.deepEqual(store.adoptSlot('test:a', { runId: 'third' }), { adopted: true });
  assert.equal(exempt('test:a'), true);
  // Reclaim deletes the row; the next ordinary start is not exempt.
  store.recordRunEnd('test:a', { runId: 'third', reason: 'ttl' });
  assert.equal(take(store, 'test:a', 'fourth').taken, true);
  assert.equal(exempt('test:a'), false);
  // A held row that nobody takes over expires with its exemption.
  store.markSlotEvictExempt('test:a', { runId: 'fourth' });
  store.recordRunEnd('test:a', { runId: 'fourth', reason: 'unexpected' });
  now += 121000;
  assert.equal(take(store, 'test:b', 'other').taken, true);
  assert.equal(take(store, 'test:a', 'fifth').taken, true);
  assert.equal(exempt('test:a'), false);
});

test('upgrading an existing database adds a non-exempt column and keeps occupancy rows', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  seedV1(db, { extensions: true }); migrateToV2(db); db.pragma('user_version=2');
  db.exec("INSERT INTO slot_occupancy(session_group,run_id,state,held_until,created_at) VALUES('test:a','run','held',100,1),('test:b','run','running',NULL,2)");
  const before = db.prepare('SELECT * FROM slot_occupancy ORDER BY session_group').all();
  migrateExisting(db, owner);
  assert.equal(db.pragma('user_version', { simple: true }), owner.SUPPORTED_SCHEMA_VERSION);
  assert.deepEqual(rows(db), before.map(row => ({ ...row, evict_exempt: 0, ttl_exempt: 0 })));
  assert.throws(() => db.prepare("UPDATE slot_occupancy SET evict_exempt=2 WHERE session_group='test:a'").run(), { code: 'SQLITE_CONSTRAINT_CHECK' });
});

test('migration from version 6 preserves pending endings and defaults them to non-exempt', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  seedV1(db, { extensions: true });
  for (let from = 1; from < 6; from++) {
    const step = owner.MIGRATIONS[from];
    step.migrate(db, { isNew: false, from, to: step.to });
    db.pragma(`user_version=${step.to}`);
  }
  db.exec("INSERT INTO run_endings(session_group,run_id,reason,ended_at,continuation_pending) VALUES('test:a','request','start',1,1)");
  const before = db.prepare('SELECT * FROM run_endings').get();
  migrateExisting(db, owner);
  assert.equal(db.pragma('user_version', { simple: true }), owner.SUPPORTED_SCHEMA_VERSION);
  assert.deepEqual(db.prepare('SELECT * FROM run_endings').get(), { ...before, evict_exempt: 0, ttl_exempt: 0 });
  assert.throws(() => db.exec('UPDATE run_endings SET evict_exempt=2'), { code: 'SQLITE_CONSTRAINT_CHECK' });
});

test('a pending exemption survives a repeated start and a failed held-slot takeover', t => {
  const { store, db } = fixture(t);
  const group = 'test:a';
  take(store);
  store.recordRunEnd(group, { runId: 'first', reason: 'auth' });
  store.markGroupStart(group, { requestId: 'exempt', evictExempt: true });
  store.markGroupStart(group, { requestId: 'ordinary' });
  const pending = () => db.prepare('SELECT evict_exempt FROM run_endings WHERE session_group=?').get(group).evict_exempt;
  assert.equal(pending(), 1);
  const acquired = take(store, group, 'retry');
  assert.equal(acquired.taken, true);
  assert.equal(rows(db)[0].evict_exempt, 1);
  assert.deepEqual(store.releaseSlot(group, { runId: 'retry', prior: acquired.prior }), { released: true });
  assert.equal(rows(db)[0].evict_exempt, 0);
  assert.equal(pending(), 1);
  assert.equal(take(store, group, 'success').taken, true);
  assert.equal(store.clearContinuation(group, { runId: 'success' }).cleared, true);
  assert.equal(rows(db)[0].evict_exempt, 1);
  assert.equal(pending(), 0);
});

test('clearing a continuation applies an exemption admitted after slot acquisition', t => {
  const { store, db } = fixture(t);
  take(store);
  store.markGroupStart('test:a', { requestId: 'late-start', evictExempt: true });
  assert.equal(rows(db)[0].evict_exempt, 0);
  assert.equal(store.clearContinuation('test:a', { runId: 'first' }).cleared, true);
  assert.equal(rows(db)[0].evict_exempt, 1);
  assert.equal(db.prepare('SELECT evict_exempt FROM run_endings').get().evict_exempt, 0);
});

test('the idle-TTL exemption follows the occupancy row like the eviction exemption and stays independent of it', t => {
  let now = start * 1000;
  const { store, db } = fixture(t, { now: () => now });
  const marks = group => {
    const row = store.listSlotOccupancy().find(item => item.sessionGroup === group);
    return row && { evictExempt: row.evictExempt, ttlExempt: row.ttlExempt };
  };
  take(store);
  assert.deepEqual(store.markSlotTtlExempt('test:a', { runId: 'stale' }), { marked: false });
  assert.deepEqual(store.markSlotTtlExempt('test:a', { runId: 'first' }), { marked: true });
  assert.deepEqual(marks('test:a'), { evictExempt: false, ttlExempt: true });
  // A restart holds the row and the continuation run that takes it over keeps the mark.
  store.recordRunEnd('test:a', { runId: 'first', reason: 'unexpected' });
  assert.equal(take(store, 'test:a', 'second').taken, true);
  assert.deepEqual(marks('test:a'), { evictExempt: false, ttlExempt: true });
  // Each ending that deletes the row ends the mark; the next unrelated start is not exempt.
  let run = 'second';
  for (const [reason, next] of [['evict', 'third'], ['release', 'fourth']]) {
    store.recordRunEnd('test:a', { runId: run, reason });
    assert.equal(take(store, 'test:a', next).taken, true);
    assert.deepEqual(marks('test:a'), { evictExempt: false, ttlExempt: false }, reason);
    store.markSlotTtlExempt('test:a', { runId: next });
    run = next;
  }
  // A held row that nobody takes over expires with its mark.
  store.recordRunEnd('test:a', { runId: run, reason: 'unexpected' });
  now += 121000;
  assert.equal(take(store, 'test:b', 'other').taken, true);
  assert.equal(take(store, 'test:a', 'fifth').taken, true);
  assert.deepEqual(marks('test:a'), { evictExempt: false, ttlExempt: false });
  // Clearing one mark leaves the other.
  store.markSlotTtlExempt('test:a', { runId: 'fifth' }); store.markSlotEvictExempt('test:a', { runId: 'fifth' });
  assert.deepEqual(store.clearSlotTtlExempt('test:a'), { runId: 'fifth' });
  assert.deepEqual(marks('test:a'), { evictExempt: true, ttlExempt: false });
  assert.equal(store.clearSlotTtlExempt('test:missing'), null);
  assert.throws(() => db.exec('UPDATE slot_occupancy SET ttl_exempt=2'), { code: 'SQLITE_CONSTRAINT_CHECK' });
});

test('a pending idle-TTL exemption reaches the started run, survives a failed takeover and is not inherited', t => {
  const { store, db } = fixture(t);
  const group = 'test:a';
  const pending = () => db.prepare('SELECT evict_exempt,ttl_exempt FROM run_endings WHERE session_group=?').get(group);
  assert.throws(() => store.markGroupStart(group, { requestId: 'bad', ttlExempt: 'true' }), { code: 'INVALID_ARGS' });
  take(store);
  store.recordRunEnd(group, { runId: 'first', reason: 'auth' });
  store.markGroupStart(group, { requestId: 'exempt', ttlExempt: true });
  store.markGroupStart(group, { requestId: 'ordinary' });
  assert.deepEqual(pending(), { evict_exempt: 0, ttl_exempt: 1 });
  const acquired = take(store, group, 'retry');
  assert.equal(rows(db)[0].ttl_exempt, 1);
  assert.deepEqual(store.releaseSlot(group, { runId: 'retry', prior: acquired.prior }), { released: true });
  assert.equal(rows(db)[0].ttl_exempt, 0);
  assert.equal(take(store, group, 'success').taken, true);
  assert.equal(store.clearContinuation(group, { runId: 'success' }).cleared, true);
  assert.deepEqual([rows(db)[0].evict_exempt, rows(db)[0].ttl_exempt], [0, 1]);
  assert.deepEqual(pending(), { evict_exempt: 0, ttl_exempt: 0 });
  // An exemption admitted after the Router took the slot is applied when the continuation clears.
  store.recordRunEnd(group, { runId: 'success', reason: 'release' });
  take(store, group, 'late');
  store.markGroupStart(group, { requestId: 'late-start', ttlExempt: true });
  assert.equal(rows(db)[0].ttl_exempt, 0);
  assert.equal(store.clearContinuation(group, { runId: 'late' }).cleared, true);
  assert.equal(rows(db)[0].ttl_exempt, 1);
  // The run ends; a fresh ordinary start of the same group is not exempt.
  store.recordRunEnd(group, { runId: 'late', reason: 'evict' });
  store.markGroupStart(group, { requestId: 'plain' });
  assert.equal(pending().ttl_exempt, 0);
  assert.equal(take(store, group, 'plain-run').taken, true);
  assert.equal(rows(db)[0].ttl_exempt, 0);
});

test('recording a new run ending clears both pending slot exemptions before an ordinary start', t => {
  const { store, db } = fixture(t);
  const group = 'test:a';
  const ending = db.prepare('SELECT run_id, evict_exempt, ttl_exempt FROM run_endings WHERE session_group=?');
  const slot = db.prepare('SELECT run_id, evict_exempt, ttl_exempt FROM slot_occupancy WHERE session_group=?');

  assert.equal(take(store, group, 'active-run').taken, true);
  store.markGroupStart(group, { requestId: 'exempt-start', evictExempt: true, ttlExempt: true });
  assert.deepEqual(ending.get(group), { run_id: 'exempt-start', evict_exempt: 1, ttl_exempt: 1 });

  assert.deepEqual(store.recordRunEnd(group, { runId: 'active-run', reason: 'unexpected' }), { recorded: true });
  assert.deepEqual(ending.get(group), { run_id: 'active-run', evict_exempt: 0, ttl_exempt: 0 });

  store.markGroupStart(group, { requestId: 'ordinary-start' });
  assert.equal(take(store, group, 'next-run').taken, true);
  assert.deepEqual(slot.get(group), { run_id: 'next-run', evict_exempt: 0, ttl_exempt: 0 });
});

test('migration from version 8 adds non-exempt idle-TTL columns and keeps occupancy and endings', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  seedV1(db, { extensions: true });
  for (let from = 1; from < 8; from++) {
    const step = owner.MIGRATIONS[from];
    step.migrate(db, { isNew: false, from, to: step.to });
    db.pragma(`user_version=${step.to}`);
  }
  db.exec(`INSERT INTO run_endings(session_group,run_id,reason,ended_at,continuation_pending,evict_exempt) VALUES('test:a','request','start',1,1,1);
    INSERT INTO slot_occupancy(session_group,run_id,state,held_until,created_at,evict_exempt) VALUES('test:b','run','running',NULL,2,1)`);
  const endings = db.prepare('SELECT * FROM run_endings').all();
  const slots = db.prepare('SELECT * FROM slot_occupancy').all();
  migrateExisting(db, owner);
  assert.equal(db.pragma('user_version', { simple: true }), owner.SUPPORTED_SCHEMA_VERSION);
  assert.deepEqual(db.prepare('SELECT * FROM run_endings').all(), endings.map(row => ({ ...row, ttl_exempt: 0 })));
  assert.deepEqual(rows(db), slots.map(row => ({ ...row, ttl_exempt: 0 })));
  for (const table of ['run_endings', 'slot_occupancy']) {
    assert.throws(() => db.exec(`UPDATE ${table} SET ttl_exempt=2`), { code: 'SQLITE_CONSTRAINT_CHECK' });
  }
});
