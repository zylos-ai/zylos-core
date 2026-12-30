import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/lib/store.js';
import { inspectDatabase } from '../src/lib/schema.js';
import { dashboardSchemaOwner } from '../src/lib/schema-owner.js';
import { EVENT_AGENT_ID } from '../src/lib/runtime-event-agent.js';
import { activityLookbackLimit, readSnapshotEvents } from '../src/lib/workbench/snapshot-events.js';

const indexName = 'idx_events_group_run_type_agent';
const wrongIndex = `CREATE INDEX ${indexName} ON runtime_events
  (session_group, run_id, event_type, ${EVENT_AGENT_ID.replace('metadata, 2', 'metadata, 1')}, timestamp, event_seq)`;
const at = Date.parse('2026-12-30T12:00:00Z');
const timestamp = offset => new Date(at + offset).toISOString();

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

function insertRaw(db, id, seq, metadata, time = timestamp(seq * 1000)) {
  db.prepare(`INSERT INTO runtime_events (id, ingest_id, event_seq, timestamp, event_type, category,
    session_group, run_id, metadata) VALUES (?, ?, ?, ?, 'pre_tool_use', 'tool', 'g', 'r', ?)`)
    .run(id, id, seq, time, metadata);
}

function captureQuery(options) {
  let source, params;
  const db = { prepare(sql) {
    source = sql;
    return { all(bindings) { params = bindings; return []; } };
  } };
  Store.prototype.queryEvents.call({ db, _parseEventRow: assert.fail }, options);
  return { source, params };
}

test('main filter uses the indexed expression', () => {
  const { source } = captureQuery({ agentScope: 'main' });
  assert.ok(source.includes(` AND ${EVENT_AGENT_ID} = ''\n`), 'main filter matches the indexed expression');
});

test('child filter uses the indexed expression', () => {
  const { source } = captureQuery({ agentScope: 'child' });
  assert.ok(source.includes(` AND ${EVENT_AGENT_ID} != ''\n`), 'child filter matches the indexed expression');
  const latest = captureQuery({ agentScope: 'child', latestPerAgent: true }).source;
  assert.ok(latest.includes(` AND ${EVENT_AGENT_ID} != ''\n`), 'latest child filter matches the indexed expression');
});

test('child window partitions by the indexed expression', () => {
  const { source } = captureQuery({ agentScope: 'child', latestPerAgent: true });
  assert.ok(source.replace(/\s+/g, ' ').includes(`PARTITION BY ${EVENT_AGENT_ID} ORDER BY`),
    'child partition matches the indexed expression');
});

test('scoped queries only extract agent IDs through the indexed expression', () => {
  for (const options of [
    { agentScope: 'main' },
    { agentScope: 'child' },
    { agentScope: 'child', latestPerAgent: true },
  ]) {
    const { source } = captureQuery(options);
    assert.doesNotMatch(source.replaceAll(EVENT_AGENT_ID, ''), /json_extract\s*\(\s*metadata\s*,\s*'\$\.agent_id'\s*\)/i,
      JSON.stringify(options));
  }
});

test('the planner covers child candidates and constrains the main agent expression', t => {
  const { db } = fixture(t);
  const insert = db.prepare(`INSERT INTO runtime_events (id, ingest_id, event_seq, timestamp,
    event_type, category, session_group, run_id, metadata) VALUES (?, ?, ?, ?, ?, 'tool', ?, ?, ?)`);
  db.transaction(() => {
    let seq = 0;
    for (let group = 0; group < 6; group++) {
      for (let run = 0; run < 5; run++) {
        for (let row = 0; row < 40; row++) {
          const id = String(++seq);
          insert.run(id, id, seq, timestamp(seq * 1000), row % 2 ? 'pre_tool_use' : 'post_tool_use',
            `group-${group}`, `run-${run}`, row % 5 ? '{}' : JSON.stringify({ agent_id: row % 3 }));
        }
      }
    }
  })();
  db.exec('ANALYZE');
  function plan(agentScope, latestPerAgent) {
    const { source, params } = captureQuery({
      agentScope, latestPerAgent, sourceTime: true, order: 'desc',
      sessionGroup: 'group-1', runId: 'run-1', types: ['pre_tool_use', 'post_tool_use'],
    });
    return db.prepare(`EXPLAIN QUERY PLAN ${source}`).all(params).map(row => row.detail).join('\n');
  }
  assert.match(plan('child', true), /USING COVERING INDEX idx_events_group_run_type_agent\b/);
  assert.match(plan('main', false), /USING INDEX idx_events_group_run_type_agent \([^\n]*<expr>=\?/);
});

test('snapshot selects each child winner across both Origin keys in the current run', t => {
  const store = fixture(t);
  function tool(id, agent_id, offset, session_group = 'origin', run_id = 'active') {
    store.insertEvent({ id, ingest_id: id, event_type: 'pre_tool_use', category: 'tool',
      timestamp: timestamp(offset), session_group, run_id, metadata: { agent_id } });
  }
  tool('quiet-origin', 'quiet', -4000);
  tool('quiet-legacy', 'quiet', -3000, null);
  tool('quiet-late-insert', 'quiet', -5000);
  tool('quiet-other-run', 'quiet', -100, null, 'old');
  tool('numeric', 1, -2500);
  tool('text', '1', -2000);
  tool('noisy-first-at-time', 'noisy', -1000);
  for (let row = 0; row < activityLookbackLimit; row++) tool(`noisy-${row}`, 'noisy', -1900 + row);
  tool('noisy-last-at-time', 'noisy', -1000);
  const { groups, counts } = readSnapshotEvents(store, { at, requests: [
    { sessionGroup: null, runId: 'active', includeLegacyOrigin: true, working: true },
  ] });
  assert.deepEqual(groups.get(null).workingEvents.map(event => event.id),
    ['noisy-last-at-time', 'text', 'numeric', 'quiet-legacy']);
  assert.deepEqual({ ...counts, elapsedMs: undefined }, {
    requests: 1,
    fullReads: { baseline: 1 },
    incrementalHits: 0,
    rows: { working: 4, incremental: 0, pending: 0, nudge: 0, duration: 0, restarts: 0 },
    elapsedMs: undefined,
  });
  assert.ok(Number.isFinite(counts.elapsedMs) && counts.elapsedMs >= 0);
});

test('query scopes preserve JSON5 classification and final parsing behavior', t => {
  const store = fixture(t);
  insertRaw(store.db, 'json5-child', 1, "{agent_id:'child'}");
  insertRaw(store.db, 'json5-main', 2, '{tool:1}');
  const old = "COALESCE(json_extract(metadata, '$.agent_id'), '')";
  const scopes = store.db.prepare(`SELECT id, ${old} AS old_id, ${EVENT_AGENT_ID} AS new_id
    FROM runtime_events ORDER BY event_seq`).all();
  assert.deepEqual(scopes, [
    { id: 'json5-child', old_id: 'child', new_id: 'child' },
    { id: 'json5-main', old_id: '', new_id: '' },
  ]);
  assert.throws(() => store.queryEvents({ agentScope: 'child', latestPerAgent: true }), SyntaxError);
  assert.throws(() => store.queryEvents({ agentScope: 'main' }), SyntaxError);
});

test('malformed, empty and binary metadata follow the scoped query policy', t => {
  const store = fixture(t);
  insertRaw(store.db, 'bad', 1, '{broken');
  insertRaw(store.db, 'empty', 2, '');
  const jsonb = store.db.prepare('SELECT jsonb(?)').pluck().get('{"agent_id":"binary"}');
  insertRaw(store.db, 'binary', 3, jsonb);
  insertRaw(store.db, 'child', 4, '{"agent_id":"text"}');

  const ids = options => store.queryEvents(options).map(event => event.id);
  assert.deepEqual(ids({ agentScope: 'child' }), ['child']);
  assert.deepEqual(ids({ agentScope: 'child', latestPerAgent: true }), ['child']);
  assert.deepEqual(ids({ agentScope: 'main', afterSeq: 1, limit: 1 }), ['empty']);
  assert.equal(store.queryEvents({ agentScope: 'main', afterSeq: 1, limit: 1 })[0].metadata, null);
  assert.throws(() => ids({ agentScope: 'main', limit: 1 }), SyntaxError);
  assert.throws(() => ids({ agentScope: 'main', afterSeq: 2, limit: 1 }), SyntaxError);
  assert.throws(() => ids({ limit: 1 }), SyntaxError);
  assert.equal(store.queryEvents({ afterSeq: 1, limit: 1 })[0].metadata, null);
  assert.throws(() => ids({ afterSeq: 2, limit: 1 }), SyntaxError);
});

test('a newer main agent event wins over an older malformed row', t => {
  const store = fixture(t);
  insertRaw(store.db, 'older-malformed', 1, '{broken');
  insertRaw(store.db, 'newer-main', 2, '{}');

  // Sorting by source time makes SQLite evaluate both candidates before applying LIMIT.
  const rows = store.queryEvents({ agentScope: 'main', sourceTime: true, order: 'desc', limit: 1 });
  assert.deepEqual(rows.map(row => row.id), ['newer-main']);
});

function v34Fixture(t) {
  const { db } = fixture(t);
  db.exec(`DROP INDEX ${indexName}; DELETE FROM schema_migrations WHERE version = 35`);
  assert.equal(inspectDatabase(db).currentVersion, 34);
  return db;
}

function indexSql(db) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").pluck().get(indexName);
}

test('v35 indexes v34 rows with malformed metadata and literal now timestamps', t => {
  const db = v34Fixture(t);
  insertRaw(db, 'bad', 1, '{broken');
  insertRaw(db, 'empty', 2, '');
  insertRaw(db, 'old-now', 3, '{}', 'now');
  assert.equal(dashboardSchemaOwner.migrate(db).currentVersion, 35);
  assert.ok(indexSql(db).includes(`(session_group, run_id, event_type, ${EVENT_AGENT_ID}, timestamp, event_seq)`));
  insertRaw(db, 'new-now', 4, '{}', 'now');
  assert.equal(db.prepare("SELECT count(*) FROM runtime_events WHERE timestamp = 'now'").pluck().get(), 2);
});

test('a new store validates its index and rejects missing or incorrect definitions', t => {
  const { db } = fixture(t);
  assert.equal(inspectDatabase(db).currentVersion, 35);
  db.exec(`DROP INDEX ${indexName}`);
  assert.throws(() => inspectDatabase(db), /event agent index/);
  db.exec(wrongIndex);
  assert.throws(() => inspectDatabase(db), /event agent index/);
});

test('migration rejects a same-name index with a different expression before recording v35', t => {
  const db = v34Fixture(t);
  db.exec(wrongIndex);
  const original = indexSql(db);
  assert.throws(() => dashboardSchemaOwner.migrate(db), /event agent index/);
  assert.equal(inspectDatabase(db).currentVersion, 34);
  assert.equal(indexSql(db), original);
});

test('the index rolls back if recording v35 fails, then migration can retry', t => {
  const db = v34Fixture(t);
  db.exec(`CREATE TRIGGER fail_v35 BEFORE INSERT ON schema_migrations WHEN NEW.version = 35
    BEGIN SELECT RAISE(ABORT, 'injected v35 failure'); END`);
  assert.throws(() => dashboardSchemaOwner.migrate(db), /injected v35 failure/);
  assert.equal(inspectDatabase(db).currentVersion, 34);
  assert.equal(indexSql(db), undefined);
  db.exec('DROP TRIGGER fail_v35');
  assert.equal(dashboardSchemaOwner.migrate(db).currentVersion, 35);
  assert.ok(indexSql(db));
});
