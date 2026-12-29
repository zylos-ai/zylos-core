import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { guardDatabase } from '../../comm-bridge/scripts/sqlite-schema.js';
import * as schema from '../../comm-bridge/scripts/c4-schema.js';
import { createStore } from '../../comm-bridge/scripts/c4-v2-store.js';
import { createCoreReads } from '../src/lib/workbench/core-reads.js';
import { C4Reader, groupSortMessagesSql } from '../src/lib/c4-reader.js';

const loadCoreModule = name => import(new URL(`../../../cli/lib/${name}`, import.meta.url));
const runtime = 'fixture-runtime';

// Read-only integration on a private C4 database under the runner's temporary root; no tmux, PM2, network or child
// process. Run when the snapshot's Core reads, Core's read-only store or the group/queue/override queries change;
// skip for presentation-only edits. Each fixture removes only its own root.
function fixture(t, { runtimeOverrides = 0, models = [], credentials = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-reads-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  const file = path.join(root, 'comm-bridge', 'c4.db');
  const db = new Database(file); guardDatabase(db, schema);
  const message = db.prepare("INSERT INTO conversations(direction,channel,content,status,session_group,timestamp) VALUES('in','telegram',?,?,?,'2026-11-20 00:00:00')");
  const head = db.prepare('INSERT INTO group_heads VALUES(?,?)');
  const override = db.prepare('INSERT INTO group_runtime_overrides(session_group,runtime) VALUES(?,?)');
  const model = db.prepare('INSERT INTO group_model_overrides(session_group,runtime,model,effort) VALUES(?,?,?,?)');
  const credential = db.prepare('INSERT INTO group_credential_overrides(session_group,runtime,credential_id) VALUES(?,?,?)');
  db.transaction(() => {
    for (const [group, status] of [['telegram:a', 'pending'], ['telegram:b', 'running'], ['origin', 'delivered']]) {
      head.run(group, message.run(`[Bot] hello ${group}`, status, group).lastInsertRowid);
    }
    for (let i = 0; i < runtimeOverrides; i++) override.run(`telegram:o${String(i).padStart(3, '0')}`, runtime);
    for (const group of models) model.run(group, runtime, 'fixture-model', 'high');
    for (const group of credentials) credential.run(group, runtime, 'aaaaaaaaaaaa');
  })();
  const store = createStore(db);
  const expected = { groups: store.queries.listGroups(), queues: store.listGroupQueues(),
    raw: store.queries.listGroups({ keyMatch: 'telegram:a', limit: 1, raw: true }) };
  db.close();
  return { root, file, expected };
}

test('snapshot Core reads return Core\'s own results in process without changing the database', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.file);
  const reads = createCoreReads({ zylosDir: f.root, loadCoreModule, now: () => 5 });
  assert.deepEqual(await reads.groups(), { ok: true, data: f.expected.groups, readAt: 5 });
  assert.deepEqual(await reads.groupQueues(), { ok: true, data: f.expected.queues, readAt: 5 });
  assert.deepEqual(await reads.groups({ keyMatch: 'telegram:a', limit: 1, raw: true }), { ok: true, data: f.expected.raw, readAt: 5 });
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['c4.db'], 'a read-only connection leaves no journal files');
});

test('override reads cover every runtime override page and every requested group batch', async t => {
  // Two catalog pages, and more keys than one group batch holds: listed keys first, then catalog groups, then Origin.
  const listed = Array.from({ length: 500 }, (_, i) => `telegram:k${String(i).padStart(3, '0')}`);
  const f = fixture(t, { runtimeOverrides: 150, models: ['telegram:k000', 'telegram:o149', 'origin'],
    credentials: ['telegram:k000', 'telegram:o149'] });
  const result = await createCoreReads({ zylosDir: f.root, loadCoreModule }).readOverrides([...listed, null, 'origin']);
  assert.equal(result.ok, true);
  assert.equal(result.data.runtime.length, 150);
  assert.equal(result.data.runtime.at(-1).sessionGroup, 'telegram:o149');
  assert.deepEqual(result.data.model.map(row => row.sessionGroup), ['telegram:k000', 'origin', 'telegram:o149']);
  // Credential rows from every batch, and the default credentials, reach the snapshot.
  assert.deepEqual(result.data.credential.map(row => [row.sessionGroup, row.credentialId]),
    [['telegram:k000', 'aaaaaaaaaaaa'], ['telegram:o149', 'aaaaaaaaaaaa']]);
  assert.equal(typeof result.data.defaultCredentials, 'object');
  assert.notEqual(result.data.defaultCredentials, null);
  assert.equal(typeof result.data.baseline.runtime, 'string');
});

test('a failed Core read reports its own reason and creates nothing', async t => {
  const root = path.join(fixture(t).root, 'missing');
  const reads = createCoreReads({ zylosDir: root, loadCoreModule, now: () => 7 });
  for (const [result, reason] of [[await reads.groups(), 'c4_groups_failed'], [await reads.groupQueues(), 'queue_summary_failed'],
    [await reads.readOverrides(['telegram:a']), 'override_list_failed']]) {
    assert.equal(result.ok, false); assert.equal(result.reason, reason); assert.equal(result.readAt, 7);
    assert.equal(typeof result.detail, 'string');
  }
  assert.equal(fs.existsSync(root), false);
});

test('a snapshot shares its Core connection across group, queue and override reads', async t => {
  const f = fixture(t);
  let opened = 0, closed = 0;
  const { openReadStore } = await loadCoreModule('c4-read-store.js');
  const reads = createCoreReads({ zylosDir: f.root, loadCoreModule: async () => ({
    async openReadStore(root) {
      opened++;
      const handle = await openReadStore(root);
      return { store: handle.store, close: () => { closed++; handle.close(); } };
    },
  }) });
  await reads.withConnection(async shared => {
    assert.deepEqual((await shared.groups()).data, f.expected.groups);
    assert.deepEqual((await shared.groupQueues()).data, f.expected.queues);
    assert.equal((await shared.readOverrides([])).ok, true);
    assert.equal(closed, 0);
  });
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test('batched message order keeps latest input and first-visible fallback', t => {
  const f = fixture(t);
  const db = new Database(f.file);
  const insert = db.prepare(`INSERT INTO conversations(direction,channel,content,status,session_group,timestamp)
    VALUES (?,?,'sample','delivered',?,?)`);
  insert.run('in', 'telegram', 'telegram:a', '2026-11-20 00:00:01');
  insert.run('in', 'control', 'telegram:a', '2026-11-20 00:00:02');
  insert.run('out', 'internal', 'telegram:out-only', '2026-11-20 00:00:03');
  insert.run('out', 'telegram', 'telegram:out-only', '2026-11-20 00:00:04');
  insert.run('out', 'telegram', 'telegram:out-only', '2026-11-20 00:00:05');
  db.close();
  const reader = new C4Reader(f.root);
  t.after(() => reader.close());
  const batch = reader.getGroupSortMessages();
  for (const group of ['telegram:a', 'telegram:out-only', 'origin']) {
    const { id, timestamp } = batch.get(group);
    assert.deepEqual({ id, timestamp }, reader.getGroupSortMessage(group));
  }
  assert.equal(batch.get('telegram:a').timestamp, '2026-11-20 00:00:01');
  assert.equal(batch.get('telegram:out-only').timestamp, '2026-11-20 00:00:04');
  assert.equal(batch.has('telegram:absent'), false);
});

test('group sort scans a covering index and seeks each group before reading message rows', t => {
  const f = fixture(t);
  const db = new Database(f.file, { readonly: true });
  t.after(() => db.close());
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + groupSortMessagesSql).all().map(row => row.detail);
  assert.ok(plan.some(detail => detail.includes('SCAN conversations USING COVERING INDEX idx_conv_group_id')), plan.join('\n'));
  assert.equal(plan.filter(detail => detail.includes('SEARCH c USING INDEX idx_conv_group_id')).length, 2, plan.join('\n'));
  assert.ok(!plan.some(detail => /SCAN c USING INDEX/.test(detail)), plan.join('\n'));
});
